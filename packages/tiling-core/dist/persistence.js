"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.WORKSPACE_SCHEMA_VERSION = void 0;
exports.serializeWorkspace = serializeWorkspace;
exports.deserializeWorkspace = deserializeWorkspace;
const layout_ts_1 = require("./layout.js");
const workspace_ts_1 = require("./workspace.js");
exports.WORKSPACE_SCHEMA_VERSION = 1;
const MAX_SPLIT_TREE_DEPTH = 64;
const MIN_SPLIT_RATIO = 0.05;
const MAX_SPLIT_RATIO = 0.95;
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function nonEmptyString(value) {
    if (typeof value !== 'string')
        return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
}
function finiteNumber(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
function positiveInt(value, fallback) {
    const num = finiteNumber(value);
    if (num === null || num < 1)
        return fallback;
    return Math.floor(num);
}
function cloneSplitTree(node) {
    if (!node)
        return null;
    if (node.type === 'leaf')
        return { type: 'leaf', paneId: node.paneId };
    return {
        type: 'split',
        direction: node.direction,
        children: node.children.map((child) => cloneSplitTree(child)),
        weights: [...node.weights],
    };
}
function maxNumericSuffix(ids, prefix) {
    let max = 0;
    for (const id of ids) {
        if (!id.startsWith(prefix))
            continue;
        const suffix = id.slice(prefix.length);
        if (!/^\d+$/.test(suffix))
            continue;
        const value = Number(suffix);
        if (Number.isSafeInteger(value) && value > max) {
            max = value;
        }
    }
    return max;
}
function sanitizeSplitTree(rawNode, validPanes, usedPaneIds, depth = 0) {
    if (depth > MAX_SPLIT_TREE_DEPTH || !isRecord(rawNode))
        return null;
    if (rawNode.type === 'leaf') {
        const paneId = nonEmptyString(rawNode.paneId);
        if (!paneId || !validPanes[paneId] || usedPaneIds.has(paneId)) {
            return null;
        }
        usedPaneIds.add(paneId);
        return { type: 'leaf', paneId };
    }
    if (rawNode.type === 'split') {
        const direction = rawNode.direction === 'vertical' ? 'vertical' : 'horizontal';
        // New n-ary format: { type: 'split', direction, children, weights }
        if (Array.isArray(rawNode.children)) {
            const rawWeights = Array.isArray(rawNode.weights) ? rawNode.weights : null;
            const hasAlignedWeights = rawWeights !== null && rawWeights.length === rawNode.children.length;
            const survivingChildren = [];
            const survivingWeights = [];
            let allWeightsPositive = hasAlignedWeights;
            for (let i = 0; i < rawNode.children.length; i += 1) {
                const child = sanitizeSplitTree(rawNode.children[i], validPanes, usedPaneIds, depth + 1);
                if (!child)
                    continue;
                survivingChildren.push(child);
                if (hasAlignedWeights) {
                    const w = finiteNumber(rawWeights[i]);
                    if (w !== null && w > 0) {
                        survivingWeights.push(w);
                    }
                    else {
                        allWeightsPositive = false;
                    }
                }
            }
            if (survivingChildren.length === 0)
                return null;
            if (survivingChildren.length === 1)
                return survivingChildren[0];
            const weights = allWeightsPositive && survivingWeights.length === survivingChildren.length
                ? survivingWeights
                : (0, layout_ts_1.uniformWeights)(survivingChildren.length);
            return (0, layout_ts_1.normalizeSplitTree)({
                type: 'split',
                direction,
                children: survivingChildren,
                weights,
            });
        }
        // Legacy binary format: { type: 'split', direction, ratio, first, second }
        const rawRatio = finiteNumber(rawNode.ratio);
        const ratio = rawRatio !== null
            ? Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, rawRatio))
            : 0.5;
        const first = sanitizeSplitTree(rawNode.first, validPanes, usedPaneIds, depth + 1);
        const second = sanitizeSplitTree(rawNode.second, validPanes, usedPaneIds, depth + 1);
        if (first && second) {
            return (0, layout_ts_1.normalizeSplitTree)({
                type: 'split',
                direction,
                children: [first, second],
                weights: [ratio, 1 - ratio],
            });
        }
        return first ?? second;
    }
    return null;
}
function sanitizeRect(rawRect, workspaceRect, cascadeIndex) {
    if (!isRecord(rawRect)) {
        return (0, layout_ts_1.defaultFloatingPaneRect)(workspaceRect, cascadeIndex);
    }
    const x = finiteNumber(rawRect.x);
    const y = finiteNumber(rawRect.y);
    const width = finiteNumber(rawRect.width);
    const height = finiteNumber(rawRect.height);
    if (x === null || y === null || width === null || height === null) {
        return (0, layout_ts_1.defaultFloatingPaneRect)(workspaceRect, cascadeIndex);
    }
    return (0, layout_ts_1.clampFloatingRect)({
        x,
        y,
        width: Math.max(layout_ts_1.FLOATING_MIN_WIDTH, width),
        height: Math.max(layout_ts_1.FLOATING_MIN_HEIGHT, height),
    }, workspaceRect);
}
function hasRecognizableWorkspaceField(record) {
    return ('tabs' in record ||
        'panes' in record ||
        'groups' in record ||
        'tabBarMode' in record ||
        'sidebarWidth' in record ||
        'paneHeaderAutoHide' in record ||
        'floatingPanes' in record);
}
/**
 * Serializes a `WorkspaceState` into a versioned (`schemaVersion: 1`),
 * JSON-safe snapshot preserving layout trees, split ratios, floating panes,
 * active IDs, chrome settings, and dynamic tab groups.
 */
function serializeWorkspace(state) {
    const tabBarMode = state.tabBarMode === 'hidden' || state.tabBarMode === 'top' || state.tabBarMode === 'side'
        ? state.tabBarMode
        : 'top';
    const lastVisibleTabBarMode = tabBarMode !== 'hidden'
        ? tabBarMode
        : state.lastVisibleTabBarMode === 'side'
            ? 'side'
            : 'top';
    const groups = state.groups && state.groups.length > 0
        ? state.groups.map((group) => ({
            id: group.id,
            name: group.name,
            collapsed: group.collapsed === true,
        }))
        : (0, workspace_ts_1.createDefaultTabGroups)();
    const livePaneIds = new Set();
    for (const tab of state.tabs) {
        for (const paneId of (0, layout_ts_1.collectLeafIds)(tab.root)) {
            livePaneIds.add(paneId);
        }
    }
    for (const fp of state.floatingPanes) {
        livePaneIds.add(fp.paneId);
    }
    const panes = {};
    for (const paneId of livePaneIds) {
        const pane = state.panes[paneId];
        if (!pane)
            continue;
        panes[paneId] = {
            id: pane.id,
            url: pane.url,
            title: pane.title,
            ...(pane.faviconUrl !== undefined ? { faviconUrl: pane.faviconUrl } : {}),
            isMuted: pane.isMuted === true,
        };
    }
    const tabs = state.tabs.map((tab) => {
        const validForTab = new Set((0, layout_ts_1.collectLeafIds)(tab.root));
        for (const fp of state.floatingPanes) {
            if (panes[fp.paneId] && (fp.tabId === tab.id || fp.alwaysOnTop)) {
                validForTab.add(fp.paneId);
            }
        }
        const prunedOrder = (0, workspace_ts_1.prunePaneFocusOrder)(tab.paneFocusOrder, validForTab);
        const paneFocusOrder = tab.activePaneId && validForTab.has(tab.activePaneId)
            ? (0, workspace_ts_1.recordPaneFocus)(prunedOrder, tab.activePaneId)
            : prunedOrder;
        return {
            id: tab.id,
            title: tab.title,
            ...(typeof tab.customTitle === 'string' && tab.customTitle.trim().length > 0
                ? { customTitle: tab.customTitle.trim() }
                : {}),
            group: tab.group,
            ...(tab.faviconUrl !== undefined ? { faviconUrl: tab.faviconUrl } : {}),
            root: cloneSplitTree(tab.root),
            activePaneId: tab.activePaneId,
            ...(paneFocusOrder.length > 0 ? { paneFocusOrder } : {}),
            isPinned: tab.isPinned === true,
        };
    });
    const floatingPanes = state.floatingPanes
        .filter((fp) => Boolean(panes[fp.paneId]))
        .map((fp) => ({
        paneId: fp.paneId,
        tabId: fp.tabId,
        rect: {
            x: Math.round(fp.rect.x),
            y: Math.round(fp.rect.y),
            width: Math.round(fp.rect.width),
            height: Math.round(fp.rect.height),
        },
        zIndex: fp.zIndex,
        alwaysOnTop: fp.alwaysOnTop === true,
    }));
    return {
        schemaVersion: exports.WORKSPACE_SCHEMA_VERSION,
        tabBarMode,
        lastVisibleTabBarMode,
        sidebarWidth: (0, layout_ts_1.clampSidebarWidth)(state.sidebarWidth),
        paneHeaderAutoHide: state.paneHeaderAutoHide !== false,
        groups,
        tabs,
        activeTabId: state.activeTabId,
        panes,
        floatingPanes,
        activePaneId: state.activePaneId,
        nextTabSeq: positiveInt(state.nextTabSeq, 1),
        nextPaneSeq: positiveInt(state.nextPaneSeq, 1),
        nextGroupSeq: positiveInt(state.nextGroupSeq, 1),
    };
}
/**
 * Deserializes a workspace payload (either a JSON string or a parsed object)
 * into a validated, invariant-preserving `WorkspaceState`.
 *
 * Never throws: corrupt, partial, unversioned, or unsupported-version payloads
 * are defensively sanitized or fall back cleanly to `createInitialWorkspace()`.
 */
function deserializeWorkspace(raw) {
    let parsed = raw;
    if (typeof raw === 'string') {
        try {
            parsed = JSON.parse(raw);
        }
        catch {
            return (0, workspace_ts_1.createInitialWorkspace)();
        }
    }
    if (!isRecord(parsed)) {
        return (0, workspace_ts_1.createInitialWorkspace)();
    }
    const rawVersion = parsed.schemaVersion;
    if (rawVersion === undefined) {
        // Allow legacy/unversioned partial objects only when they carry recognizable fields.
        if (!hasRecognizableWorkspaceField(parsed)) {
            return (0, workspace_ts_1.createInitialWorkspace)();
        }
    }
    else if (rawVersion !== exports.WORKSPACE_SCHEMA_VERSION) {
        // Unsupported future or invalid schema version -> clean fallback.
        return (0, workspace_ts_1.createInitialWorkspace)();
    }
    // 1. Chrome & layout preferences
    const tabBarMode = parsed.tabBarMode === 'hidden' || parsed.tabBarMode === 'top' || parsed.tabBarMode === 'side'
        ? parsed.tabBarMode
        : 'top';
    const lastVisibleTabBarMode = tabBarMode !== 'hidden'
        ? tabBarMode
        : parsed.lastVisibleTabBarMode === 'side'
            ? 'side'
            : 'top';
    const rawSidebarWidth = finiteNumber(parsed.sidebarWidth);
    const sidebarWidth = rawSidebarWidth !== null ? (0, layout_ts_1.clampSidebarWidth)(rawSidebarWidth) : layout_ts_1.DEFAULT_SIDEBAR_WIDTH;
    const paneHeaderAutoHide = typeof parsed.paneHeaderAutoHide === 'boolean' ? parsed.paneHeaderAutoHide : true;
    const workspaceRect = (0, layout_ts_1.computeWindowLayout)(layout_ts_1.DEFAULT_WINDOW_SIZE, tabBarMode, sidebarWidth).workspaceRect;
    // 2. Dynamic tab groups
    const groups = [];
    const seenGroupIds = new Set();
    const groupIdByLower = new Map();
    if (Array.isArray(parsed.groups)) {
        for (const rawGroup of parsed.groups) {
            if (!isRecord(rawGroup))
                continue;
            const id = nonEmptyString(rawGroup.id) ?? nonEmptyString(rawGroup.name);
            if (!id || seenGroupIds.has(id) || groupIdByLower.has(id.toLowerCase()))
                continue;
            const name = nonEmptyString(rawGroup.name) ?? id;
            seenGroupIds.add(id);
            groupIdByLower.set(id.toLowerCase(), id);
            groupIdByLower.set(name.toLowerCase(), id);
            groups.push({
                id,
                name,
                collapsed: rawGroup.collapsed === true,
            });
        }
    }
    if (groups.length === 0) {
        for (const fallbackGroup of (0, workspace_ts_1.createDefaultTabGroups)()) {
            groups.push(fallbackGroup);
            seenGroupIds.add(fallbackGroup.id);
            groupIdByLower.set(fallbackGroup.id.toLowerCase(), fallbackGroup.id);
        }
    }
    // 3. Panes map (all candidate panes; pruned to live panes at the end)
    const now = Date.now();
    const candidatePanes = {};
    if (isRecord(parsed.panes)) {
        for (const [key, rawPane] of Object.entries(parsed.panes)) {
            if (!isRecord(rawPane))
                continue;
            const id = nonEmptyString(rawPane.id) ?? nonEmptyString(key);
            if (!id || candidatePanes[id])
                continue;
            const url = nonEmptyString(rawPane.url) ?? 'about:blank';
            const title = typeof rawPane.title === 'string' && rawPane.title.length > 0 ? rawPane.title : 'New Tab';
            const faviconUrl = nonEmptyString(rawPane.faviconUrl) ?? undefined;
            candidatePanes[id] = {
                id,
                url,
                title,
                ...(faviconUrl !== undefined ? { faviconUrl } : {}),
                isLoading: false,
                canGoBack: false,
                canGoForward: false,
                isAudible: false,
                isMuted: rawPane.isMuted === true,
                isSleeping: false,
                lastActiveAt: now,
            };
        }
    }
    // 4. Tabs and their split trees
    const usedPaneIds = new Set();
    const rawValidatedTabs = [];
    const seenTabIds = new Set();
    if (Array.isArray(parsed.tabs)) {
        for (const rawTab of parsed.tabs) {
            if (!isRecord(rawTab))
                continue;
            const id = nonEmptyString(rawTab.id);
            if (!id || seenTabIds.has(id))
                continue;
            const title = typeof rawTab.title === 'string' && rawTab.title.trim().length > 0
                ? rawTab.title
                : 'New Tab';
            const rawGroup = nonEmptyString(rawTab.group);
            let group;
            if (rawGroup) {
                const matched = groupIdByLower.get(rawGroup.toLowerCase());
                if (matched) {
                    group = matched;
                }
                else {
                    group = rawGroup;
                    seenGroupIds.add(group);
                    groupIdByLower.set(group.toLowerCase(), group);
                    groups.push({ id: group, name: group, collapsed: false });
                }
            }
            else {
                group = groups[0].id;
            }
            const faviconUrl = nonEmptyString(rawTab.faviconUrl) ?? undefined;
            const customTitle = nonEmptyString(rawTab.customTitle) ?? undefined;
            const root = sanitizeSplitTree(rawTab.root, candidatePanes, usedPaneIds);
            const activePaneId = nonEmptyString(rawTab.activePaneId) ?? '';
            const rawFocusOrder = Array.isArray(rawTab.paneFocusOrder)
                ? rawTab.paneFocusOrder
                    .map((entry) => nonEmptyString(entry))
                    .filter((entry) => entry !== null)
                : undefined;
            seenTabIds.add(id);
            rawValidatedTabs.push({
                id,
                title: customTitle ?? title,
                ...(customTitle !== undefined ? { customTitle } : {}),
                group,
                ...(faviconUrl !== undefined ? { faviconUrl } : {}),
                root,
                activePaneId,
                ...(rawFocusOrder && rawFocusOrder.length > 0 ? { paneFocusOrder: rawFocusOrder } : {}),
                isPinned: rawTab.isPinned === true,
            });
        }
    }
    // 5. Floating panes
    const rawFloating = [];
    if (Array.isArray(parsed.floatingPanes)) {
        for (let i = 0; i < parsed.floatingPanes.length; i += 1) {
            const entry = parsed.floatingPanes[i];
            if (!isRecord(entry))
                continue;
            const paneId = nonEmptyString(entry.paneId);
            if (!paneId || !candidatePanes[paneId] || usedPaneIds.has(paneId))
                continue;
            usedPaneIds.add(paneId);
            const tabId = nonEmptyString(entry.tabId) ?? '';
            const rect = sanitizeRect(entry.rect, workspaceRect, rawFloating.length);
            const rawZ = finiteNumber(entry.zIndex);
            rawFloating.push({
                paneId,
                tabId,
                rect,
                zIndex: rawZ !== null && rawZ > 0 ? rawZ : rawFloating.length + 1,
                alwaysOnTop: entry.alwaysOnTop === true,
            });
        }
    }
    // Filter out empty tabs (tabs that have neither tiled leaves nor owned floating panes)
    const tabsWithContent = rawValidatedTabs.filter((tab) => tab.root !== null || rawFloating.some((entry) => entry.tabId === tab.id));
    // Build final tabs, panes, floatingPanes — synthesize a clean blank tab if none survived
    let finalTabs;
    const livePanes = {};
    if (tabsWithContent.length === 0) {
        const tabId = 'tab-1';
        const paneId = 'pane-1';
        livePanes[paneId] = {
            id: paneId,
            url: 'about:blank',
            title: 'New Tab',
            isLoading: false,
            canGoBack: false,
            canGoForward: false,
            isAudible: false,
            isMuted: false,
            isSleeping: false,
            lastActiveAt: now,
        };
        finalTabs = [
            {
                id: tabId,
                title: 'New Tab',
                group: groups[0].id,
                root: { type: 'leaf', paneId },
                activePaneId: paneId,
                paneFocusOrder: [paneId],
                isPinned: false,
            },
        ];
    }
    else {
        finalTabs = [
            ...tabsWithContent.filter((tab) => tab.isPinned === true),
            ...tabsWithContent.filter((tab) => tab.isPinned !== true),
        ];
        for (const tab of finalTabs) {
            for (const paneId of (0, layout_ts_1.collectLeafIds)(tab.root)) {
                const pane = candidatePanes[paneId];
                if (pane)
                    livePanes[paneId] = pane;
            }
        }
    }
    const validTabIds = new Set(finalTabs.map((tab) => tab.id));
    const rawActiveTabId = nonEmptyString(parsed.activeTabId);
    const activeTabId = rawActiveTabId && validTabIds.has(rawActiveTabId) ? rawActiveTabId : finalTabs[0].id;
    // Rehome floating panes whose owning tab was missing/pruned and keep their PaneState
    const floatingPanes = (0, workspace_ts_1.normalizeFloatingZOrder)(rawFloating.map((entry) => {
        const pane = candidatePanes[entry.paneId];
        if (pane)
            livePanes[entry.paneId] = pane;
        return validTabIds.has(entry.tabId) ? entry : { ...entry, tabId: activeTabId };
    }));
    // Repair per-tab activePaneId and paneFocusOrder invariants
    finalTabs = finalTabs.map((tab) => {
        const tiledIds = (0, layout_ts_1.collectLeafIds)(tab.root);
        const visibleFloatingIds = floatingPanes
            .filter((entry) => entry.tabId === tab.id || entry.alwaysOnTop)
            .map((entry) => entry.paneId);
        const validIds = new Set([...tiledIds, ...visibleFloatingIds]);
        const prunedOrder = (0, workspace_ts_1.prunePaneFocusOrder)(tab.paneFocusOrder, validIds);
        const validForTab = Boolean(tab.activePaneId) &&
            Boolean(livePanes[tab.activePaneId]) &&
            validIds.has(tab.activePaneId);
        const activePaneId = validForTab
            ? tab.activePaneId
            : (prunedOrder[0] ??
                tiledIds[0] ??
                visibleFloatingIds.at(-1) ??
                '');
        const paneFocusOrder = activePaneId
            ? (0, workspace_ts_1.recordPaneFocus)(prunedOrder, activePaneId)
            : prunedOrder;
        const repaired = {
            ...tab,
            activePaneId,
            paneFocusOrder,
        };
        const nextTitle = (0, workspace_ts_1.deriveTabTitle)(repaired, livePanes, floatingPanes);
        return repaired.title === nextTitle ? repaired : { ...repaired, title: nextTitle };
    });
    const activeTab = finalTabs.find((tab) => tab.id === activeTabId) ?? finalTabs[0];
    const rawActivePaneId = nonEmptyString(parsed.activePaneId);
    const activePaneValid = rawActivePaneId !== null &&
        Boolean(livePanes[rawActivePaneId]) &&
        ((0, layout_ts_1.containsPane)(activeTab.root, rawActivePaneId) ||
            floatingPanes.some((entry) => entry.paneId === rawActivePaneId &&
                (entry.tabId === activeTab.id || entry.alwaysOnTop)));
    const activePaneId = activePaneValid
        ? rawActivePaneId
        : activeTab.activePaneId ||
            (0, layout_ts_1.collectLeafIds)(activeTab.root)[0] ||
            floatingPanes.at(-1)?.paneId ||
            '';
    const nextTabSeq = Math.max(positiveInt(parsed.nextTabSeq, 1), maxNumericSuffix(finalTabs.map((tab) => tab.id), 'tab-') + 1);
    const nextPaneSeq = Math.max(positiveInt(parsed.nextPaneSeq, 1), maxNumericSuffix(Object.keys(livePanes), 'pane-') + 1);
    const nextGroupSeq = Math.max(positiveInt(parsed.nextGroupSeq, 1), maxNumericSuffix(groups.map((group) => group.id), 'group-') + 1);
    return {
        tabBarMode,
        lastVisibleTabBarMode,
        sidebarWidth,
        paneHeaderAutoHide,
        groups,
        tabs: finalTabs,
        activeTabId: activeTab.id,
        panes: livePanes,
        floatingPanes,
        activePaneId,
        nextTabSeq,
        nextPaneSeq,
        nextGroupSeq,
        closedHistory: [],
        zoomedPaneId: null,
    };
}
