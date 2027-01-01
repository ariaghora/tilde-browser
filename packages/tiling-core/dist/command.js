"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.fuzzyMatch = void 0;
exports.scoreFuzzyMatch = scoreFuzzyMatch;
exports.splitHighlightSegments = splitHighlightSegments;
exports.looksLikeNavigableUrl = looksLikeNavigableUrl;
exports.rankCommandItems = rankCommandItems;
const layout_ts_1 = require("./layout.js");
const WORD_SEPARATORS = new Set([' ', '-', '_', '·', ':']);
const PATH_SEPARATORS = new Set(['/', '.']);
function isUpperAscii(ch) {
    const code = ch.charCodeAt(0);
    return code >= 65 && code <= 90;
}
function isLowerAscii(ch) {
    const code = ch.charCodeAt(0);
    return code >= 97 && code <= 122;
}
function boundaryBonus(original, index) {
    if (index === 0)
        return 22;
    const prev = original[index - 1] ?? '';
    const curr = original[index] ?? '';
    if (PATH_SEPARATORS.has(prev))
        return 16;
    if (WORD_SEPARATORS.has(prev))
        return 14;
    if (isLowerAscii(prev) && isUpperAscii(curr))
        return 12;
    return 0;
}
function isSubsequence(needle, haystack) {
    let cursor = 0;
    for (let i = 0; i < needle.length; i += 1) {
        const found = haystack.indexOf(needle[i], cursor);
        if (found === -1)
            return false;
        cursor = found + 1;
    }
    return true;
}
function greedyFuzzyMatch(needle, original, haystack) {
    const indices = [];
    let score = 0;
    let searchFrom = 0;
    let consecutive = 0;
    for (let i = 0; i < needle.length; i += 1) {
        const ch = needle[i];
        const found = haystack.indexOf(ch, searchFrom);
        if (found === searchFrom && i > 0) {
            consecutive += 1;
            score += 14 + consecutive * 6;
        }
        else {
            consecutive = 0;
            score += 4;
            if (i > 0) {
                score -= Math.min(8, found - searchFrom);
            }
        }
        score += boundaryBonus(original, found);
        indices.push(found);
        searchFrom = found + 1;
    }
    const span = indices.length > 1 ? indices[indices.length - 1] - indices[0] + 1 : 1;
    score += Math.max(0, 20 - (span - needle.length));
    score -= haystack.length * 0.05;
    return { score, indices };
}
/**
 * Pure, dependency-free fuzzy subsequence scorer tuned for command palettes.
 *
 * Favors prefix matches, word/path/camelCase boundaries, consecutive runs,
 * tighter spans, and shorter labels. Returns `null` if `query` is not a
 * case-insensitive subsequence of `text`.
 */
function scoreFuzzyMatch(query, text) {
    const needle = query.trim().toLowerCase();
    if (!needle) {
        return { score: 0, indices: [] };
    }
    const haystack = text.toLowerCase();
    if (needle.length > haystack.length || !isSubsequence(needle, haystack)) {
        return null;
    }
    const m = needle.length;
    const n = haystack.length;
    if (m > 64 || n > 256) {
        return greedyFuzzyMatch(needle, text, haystack);
    }
    const NEG_INF = -1e9;
    const stride = n;
    // dpScore[i * n + j]: best score matching needle[0..i] ending at haystack[j]
    const dpScore = new Float64Array(m * stride);
    const dpConsec = new Int16Array(m * stride);
    const dpPrev = new Int16Array(m * stride);
    dpScore.fill(NEG_INF);
    dpPrev.fill(-1);
    for (let j = 0; j < n; j += 1) {
        if (haystack[j] === needle[0]) {
            dpScore[j] = 4 + boundaryBonus(text, j) - j * 0.1;
            dpConsec[j] = 1;
        }
    }
    for (let i = 1; i < m; i += 1) {
        const ch = needle[i];
        const prevRow = (i - 1) * stride;
        const currRow = i * stride;
        for (let j = i; j < n; j += 1) {
            if (haystack[j] !== ch)
                continue;
            const bBonus = boundaryBonus(text, j);
            let best = NEG_INF;
            let bestPrev = -1;
            let bestConsec = 1;
            for (let p = i - 1; p < j; p += 1) {
                const prevScore = dpScore[prevRow + p];
                if (prevScore <= NEG_INF / 2)
                    continue;
                let candidate;
                let consec;
                if (p === j - 1) {
                    consec = dpConsec[prevRow + p] + 1;
                    candidate = prevScore + 14 + (consec - 1) * 6 + bBonus;
                }
                else {
                    consec = 1;
                    const gap = j - p - 1;
                    candidate = prevScore + 4 - Math.min(8, gap) + bBonus;
                }
                if (candidate > best) {
                    best = candidate;
                    bestPrev = p;
                    bestConsec = consec;
                }
            }
            if (bestPrev !== -1) {
                dpScore[currRow + j] = best;
                dpPrev[currRow + j] = bestPrev;
                dpConsec[currRow + j] = bestConsec;
            }
        }
    }
    const lastRow = (m - 1) * stride;
    let bestEnd = -1;
    let bestTotal = NEG_INF;
    for (let j = m - 1; j < n; j += 1) {
        const s = dpScore[lastRow + j];
        if (s <= NEG_INF / 2)
            continue;
        // Reconstruct start index to reward tighter spans.
        let start = j;
        for (let i = m - 1; i > 0; i -= 1) {
            start = dpPrev[i * stride + start];
        }
        const span = j - start + 1;
        const total = s + Math.max(0, 20 - (span - m)) - n * 0.05;
        if (total > bestTotal) {
            bestTotal = total;
            bestEnd = j;
        }
    }
    if (bestEnd === -1)
        return null;
    const indices = new Array(m);
    let cursor = bestEnd;
    for (let i = m - 1; i >= 0; i -= 1) {
        indices[i] = cursor;
        cursor = dpPrev[i * stride + cursor];
    }
    // Exact full-string match bonus so exact titles beat longer prefix matches.
    let finalScore = bestTotal;
    if (haystack === needle) {
        finalScore += 30;
    }
    else if (haystack.startsWith(needle)) {
        finalScore += 12;
    }
    return { score: Math.round(finalScore * 100) / 100, indices };
}
/** Alias for `scoreFuzzyMatch` matching the UI command palette API. */
exports.fuzzyMatch = scoreFuzzyMatch;
/** Splits `text` into highlighted and plain segments using matched character indices. */
function splitHighlightSegments(text, indices) {
    if (indices.length === 0) {
        return [{ text, highlighted: false }];
    }
    const matched = new Set(indices);
    const segments = [];
    let buffer = '';
    let current = matched.has(0);
    for (let i = 0; i < text.length; i += 1) {
        const flag = matched.has(i);
        if (flag !== current) {
            if (buffer) {
                segments.push({ text: buffer, highlighted: current });
            }
            buffer = text[i];
            current = flag;
        }
        else {
            buffer += text[i];
        }
    }
    if (buffer) {
        segments.push({ text: buffer, highlighted: current });
    }
    return segments;
}
/**
 * Classifies whether a user query looks like a directly navigable URL/host
 * rather than a free-form web search query.
 */
function looksLikeNavigableUrl(input) {
    const trimmed = input.trim();
    if (!trimmed || /\s/.test(trimmed)) {
        return false;
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) || /^about:[a-z0-9_-]+$/i.test(trimmed)) {
        return true;
    }
    if (/^localhost(?::\d+)?(?:[/?#].*)?$/i.test(trimmed)) {
        return true;
    }
    if (/^(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?(?:[/?#].*)?$/.test(trimmed)) {
        return true;
    }
    if (trimmed.startsWith('.') || trimmed.includes('..')) {
        return false;
    }
    return /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?::\d+)?(?:[/?#].*)?$/i.test(trimmed);
}
function compactDomain(url) {
    const trimmed = url.trim();
    if (!trimmed || trimmed === 'about:blank')
        return '';
    if (/^about:/i.test(trimmed))
        return trimmed;
    const withoutScheme = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    const authority = withoutScheme.split(/[/?#]/, 1)[0] ?? '';
    const withoutUserInfo = authority.includes('@') ? (authority.split('@').pop() ?? '') : authority;
    const hostOnly = withoutUserInfo.replace(/:\d+$/, '');
    return hostOnly.replace(/^www\./i, '');
}
function paneDisplayTitle(title, url) {
    const trimmed = title.trim();
    if (trimmed)
        return trimmed;
    return compactDomain(url) || 'New Tab';
}
function buildActionDefinitions(state, activeIsFloating, paneHeaderAutoHide) {
    const activeTab = state.tabs.find((tab) => tab.id === state.activeTabId);
    const activeTabPinned = activeTab?.isPinned === true;
    const isZoomed = Boolean(state.zoomedPaneId);
    return [
        {
            actionId: 'toggle-tab-bar',
            title: state.tabBarMode === 'hidden' ? 'Show tab bar' : 'Hide tab bar',
            keywords: 'tabs sidebar top bar view toggle',
            shortcut: '⌘/',
        },
        {
            actionId: 'toggle-tab-bar-orientation',
            title: state.tabBarMode === 'top' ? 'Move tab bar to side' : 'Move tab bar to top',
            keywords: 'sidebar top orientation tabs layout',
            shortcut: '⌥⌘/',
        },
        {
            actionId: activeIsFloating ? 'dock-active-pane' : 'float-active-pane',
            title: activeIsFloating ? 'Dock floating pane into grid' : 'Float active pane',
            keywords: 'float detach island dock tile picture in picture',
            shortcut: '⌘⇧F',
        },
        {
            actionId: 'split-right',
            title: 'Split pane right',
            keywords: 'split horizontal column new pane',
            shortcut: '⌘D',
        },
        {
            actionId: 'split-down',
            title: 'Split pane down',
            keywords: 'split vertical row below new pane',
            shortcut: '⇧⌘D',
        },
        {
            actionId: 'toggle-zoom-pane',
            title: isZoomed ? 'Unzoom pane' : 'Zoom active pane',
            keywords: 'zoom maximize fullscreen focus expand pane',
            shortcut: '⇧⌘Z',
        },
        {
            actionId: 'equalize-splits',
            title: 'Equalize splits',
            keywords: 'equalize balance reset ratios evenly layout',
            shortcut: '⌥⌘=',
        },
        {
            actionId: 'rotate-split',
            title: 'Rotate split orientation',
            keywords: 'rotate flip horizontal vertical split layout',
            shortcut: '⌥⌘R',
        },
        {
            actionId: 'toggle-pin-tab',
            title: activeTabPinned ? 'Unpin active tab' : 'Pin active tab',
            keywords: 'pin unpin lock tab protect',
            shortcut: '',
        },
        {
            actionId: 'rename-tab',
            title: 'Rename active tab',
            keywords: 'rename title label custom name tab',
            shortcut: '',
        },
        {
            actionId: 'duplicate-tab',
            title: 'Duplicate active tab',
            keywords: 'duplicate clone copy tab layout',
            shortcut: '',
        },
        {
            actionId: 'duplicate-pane',
            title: 'Duplicate active pane',
            keywords: 'duplicate clone copy split pane url',
            shortcut: '',
        },
        {
            actionId: 'toggle-pane-header-autohide',
            title: paneHeaderAutoHide ? 'Pin pane titlebars' : 'Auto-hide pane titlebars',
            keywords: 'header titlebar chrome pin autohide',
            shortcut: '⇧⌘H',
        },
        {
            actionId: 'new-tab',
            title: 'New tab',
            keywords: 'create open blank tab',
            shortcut: '⌘T',
        },
        {
            actionId: 'focus-url',
            title: 'Edit active pane URL',
            keywords: 'address location bar navigate url',
            shortcut: '⌘L',
        },
        {
            actionId: 'reload-pane',
            title: 'Reload active pane',
            keywords: 'refresh page reload',
            shortcut: '⌘R',
        },
        {
            actionId: 'hard-reload-pane',
            title: 'Hard Reload Pane',
            keywords: 'hard force reload refresh cache bypass',
            shortcut: '⇧⌘R',
        },
        {
            actionId: 'close-pane',
            title: 'Close active pane',
            keywords: 'remove dismiss close',
            shortcut: '⌘W',
        },
    ];
}
/**
 * Ranks and groups command palette items across open panes & tabs, workspace
 * actions, history entries, and fallback navigate/search items.
 *
 * Leading `>` switches into actions-only mode.
 */
function rankCommandItems(state, query, history = [], options = {}) {
    const trimmedStart = query.trimStart();
    const commandsOnly = options.commandsOnly === true || trimmedStart.startsWith('>');
    const normalizedQuery = commandsOnly
        ? trimmedStart.replace(/^>\s*/, '').trim()
        : query.trim();
    const activeIsFloating = state.floatingPanes.some((entry) => entry.paneId === state.activePaneId);
    const paneHeaderAutoHide = options.paneHeaderAutoHide ?? state.paneHeaderAutoHide !== false;
    const maxOpenItems = options.maxOpenItems ?? (normalizedQuery ? 6 : 5);
    const maxHistoryItems = options.maxHistoryItems ?? (normalizedQuery ? 4 : 2);
    // 1. Open Panes & Tabs
    const openItems = [];
    if (!commandsOnly) {
        const visibleFloating = [...state.floatingPanes]
            .filter((entry) => entry.tabId === state.activeTabId || entry.alwaysOnTop)
            .sort((a, b) => b.zIndex - a.zIndex);
        for (const entry of visibleFloating) {
            const pane = state.panes[entry.paneId];
            if (!pane)
                continue;
            const title = paneDisplayTitle(pane.title, pane.url);
            const host = compactDomain(pane.url);
            const titleMatch = scoreFuzzyMatch(normalizedQuery, title);
            const hostMatch = !titleMatch && host ? scoreFuzzyMatch(normalizedQuery, host) : null;
            if (normalizedQuery && !titleMatch && !hostMatch)
                continue;
            const score = titleMatch
                ? titleMatch.score + 4
                : hostMatch
                    ? hostMatch.score * 0.85 + 2
                    : entry.paneId === state.activePaneId
                        ? 2
                        : 1;
            openItems.push({
                id: `floating-pane-${pane.id}`,
                group: 'open',
                title,
                ...(host ? { subtitle: host } : {}),
                badge: 'Floating',
                ...(pane.id === state.activePaneId ? { meta: 'Active' } : {}),
                ...(pane.faviconUrl !== undefined ? { faviconUrl: pane.faviconUrl } : {}),
                matchIndices: titleMatch?.indices ?? [],
                score,
                request: { kind: 'pane', paneId: pane.id },
            });
        }
        const activeTab = state.tabs.find((tab) => tab.id === state.activeTabId);
        if (activeTab) {
            for (const paneId of (0, layout_ts_1.collectLeafIds)(activeTab.root)) {
                const pane = state.panes[paneId];
                if (!pane)
                    continue;
                const title = paneDisplayTitle(pane.title, pane.url);
                const host = compactDomain(pane.url);
                const titleMatch = scoreFuzzyMatch(normalizedQuery, title);
                const hostMatch = !titleMatch && host ? scoreFuzzyMatch(normalizedQuery, host) : null;
                if (normalizedQuery && !titleMatch && !hostMatch)
                    continue;
                const score = titleMatch
                    ? titleMatch.score + 3
                    : hostMatch
                        ? hostMatch.score * 0.85 + 1.5
                        : pane.id === state.activePaneId
                            ? 1.5
                            : 0.5;
                openItems.push({
                    id: `pane-${pane.id}`,
                    group: 'open',
                    title,
                    ...(host ? { subtitle: host } : {}),
                    ...(pane.id === state.activePaneId ? { meta: 'Active' } : {}),
                    ...(pane.faviconUrl !== undefined ? { faviconUrl: pane.faviconUrl } : {}),
                    matchIndices: titleMatch?.indices ?? [],
                    score,
                    request: { kind: 'pane', paneId: pane.id },
                });
            }
        }
        for (const tab of state.tabs) {
            if (tab.id === state.activeTabId)
                continue;
            const tiledIds = (0, layout_ts_1.collectLeafIds)(tab.root);
            const floatingIds = state.floatingPanes
                .filter((entry) => entry.tabId === tab.id)
                .map((entry) => entry.paneId);
            const paneCount = tiledIds.length + floatingIds.length;
            const activeTabPane = state.panes[tab.activePaneId];
            const host = activeTabPane ? compactDomain(activeTabPane.url) : '';
            const titleMatch = scoreFuzzyMatch(normalizedQuery, tab.title);
            const hostMatch = !titleMatch && host ? scoreFuzzyMatch(normalizedQuery, host) : null;
            if (normalizedQuery && !titleMatch && !hostMatch)
                continue;
            const faviconUrl = tab.faviconUrl ?? activeTabPane?.faviconUrl;
            openItems.push({
                id: `tab-${tab.id}`,
                group: 'open',
                title: tab.title,
                ...(host ? { subtitle: host } : {}),
                meta: paneCount > 1 ? `Tab · ${paneCount} panes` : 'Tab',
                ...(faviconUrl !== undefined ? { faviconUrl } : {}),
                matchIndices: titleMatch?.indices ?? [],
                score: (titleMatch?.score ?? (hostMatch ? hostMatch.score * 0.75 : 0)) + 1,
                request: { kind: 'tab', tabId: tab.id },
            });
        }
        if (normalizedQuery) {
            openItems.sort((a, b) => b.score - a.score);
        }
    }
    // 2. Actions
    const actionDefs = buildActionDefinitions(state, activeIsFloating, paneHeaderAutoHide);
    const actionItems = [];
    for (const def of actionDefs) {
        const titleMatch = scoreFuzzyMatch(normalizedQuery, def.title);
        const keywordMatch = !titleMatch ? scoreFuzzyMatch(normalizedQuery, def.keywords) : null;
        if (normalizedQuery && !titleMatch && !keywordMatch)
            continue;
        actionItems.push({
            id: `action-${def.actionId}`,
            group: 'actions',
            title: def.title,
            shortcut: def.shortcut,
            matchIndices: titleMatch?.indices ?? [],
            score: titleMatch?.score ?? (keywordMatch ? keywordMatch.score * 0.65 : 0),
            request: { kind: 'action', actionId: def.actionId },
        });
    }
    if (normalizedQuery) {
        actionItems.sort((a, b) => b.score - a.score);
    }
    // 3. Navigate / Search & History
    const navItems = [];
    if (!commandsOnly) {
        if (normalizedQuery) {
            if (looksLikeNavigableUrl(normalizedQuery)) {
                navItems.push({
                    id: `nav-url-${normalizedQuery}`,
                    group: 'navigate',
                    title: `Open ${normalizedQuery}`,
                    meta: 'Navigate',
                    matchIndices: [],
                    score: 100,
                    supportsOpenTargets: true,
                    request: { kind: 'navigate', input: normalizedQuery },
                });
            }
            navItems.push({
                id: `nav-search-${normalizedQuery}`,
                group: 'navigate',
                title: `Search the web for “${normalizedQuery}”`,
                meta: 'Search',
                matchIndices: [],
                score: 80,
                supportsOpenTargets: true,
                request: { kind: 'search', input: normalizedQuery },
            });
        }
        const seenUrls = new Set();
        const historyMatches = [];
        for (const entry of history) {
            if (!entry.url || seenUrls.has(entry.url))
                continue;
            seenUrls.add(entry.url);
            const host = compactDomain(entry.url);
            const titleMatch = scoreFuzzyMatch(normalizedQuery, entry.title);
            const urlMatch = !titleMatch ? scoreFuzzyMatch(normalizedQuery, entry.url) : null;
            if (normalizedQuery && !titleMatch && !urlMatch)
                continue;
            if (!normalizedQuery && historyMatches.length >= maxHistoryItems)
                break;
            historyMatches.push({
                id: `history-${entry.url}`,
                group: 'navigate',
                title: entry.title || host || entry.url,
                ...(host ? { subtitle: host } : {}),
                meta: 'History',
                ...(entry.faviconUrl !== undefined ? { faviconUrl: entry.faviconUrl } : {}),
                matchIndices: titleMatch?.indices ?? [],
                score: titleMatch?.score ?? (urlMatch ? urlMatch.score * 0.85 : 0),
                supportsOpenTargets: true,
                request: { kind: 'navigate', input: entry.url },
            });
        }
        if (normalizedQuery) {
            historyMatches.sort((a, b) => b.score - a.score);
        }
        navItems.push(...historyMatches.slice(0, maxHistoryItems));
    }
    const groups = [];
    if (openItems.length > 0) {
        groups.push({
            key: 'open',
            label: 'Open Panes & Tabs',
            items: openItems.slice(0, maxOpenItems),
        });
    }
    if (navItems.length > 0 && normalizedQuery) {
        groups.push({
            key: 'navigate',
            label: 'Navigate & Search',
            items: navItems,
        });
    }
    if (actionItems.length > 0) {
        groups.push({
            key: 'actions',
            label: 'Actions',
            items: commandsOnly || normalizedQuery ? actionItems : actionItems.slice(0, 5),
        });
    }
    if (navItems.length > 0 && !normalizedQuery) {
        groups.push({
            key: 'navigate',
            label: 'Recent History',
            items: navItems,
        });
    }
    return {
        query,
        normalizedQuery,
        commandsOnly,
        groups,
        items: groups.flatMap((group) => group.items),
    };
}
