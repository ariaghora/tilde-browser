"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.WorkspaceEngine = exports.MAX_CLOSED_HISTORY = exports.DEFAULT_TAB_GROUPS = void 0;
exports.createDefaultTabGroups = createDefaultTabGroups;
exports.recordPaneFocus = recordPaneFocus;
exports.prunePaneFocusOrder = prunePaneFocusOrder;
exports.pickNextActivePane = pickNextActivePane;
exports.deriveTabTitle = deriveTabTitle;
exports.normalizeFloatingZOrder = normalizeFloatingZOrder;
exports.createInitialWorkspace = createInitialWorkspace;
exports.createGroup = createGroup;
exports.renameGroup = renameGroup;
exports.deleteGroup = deleteGroup;
exports.reorderGroups = reorderGroups;
exports.setTabGroup = setTabGroup;
exports.toggleGroupCollapsed = toggleGroupCollapsed;
exports.setPaneHeaderAutoHide = setPaneHeaderAutoHide;
exports.togglePaneHeaderAutoHide = togglePaneHeaderAutoHide;
exports.createTab = createTab;
exports.renameTab = renameTab;
exports.selectTab = selectTab;
exports.getVisibleTabOrder = getVisibleTabOrder;
exports.cycleTab = cycleTab;
exports.selectTabByIndex = selectTabByIndex;
exports.closeTab = closeTab;
exports.setTabBarMode = setTabBarMode;
exports.toggleTabBar = toggleTabBar;
exports.toggleTabBarOrientation = toggleTabBarOrientation;
exports.resizeSidebar = resizeSidebar;
exports.splitPane = splitPane;
exports.closePane = closePane;
exports.reopenLastClosed = reopenLastClosed;
exports.focusFloatingPane = focusFloatingPane;
exports.focusPane = focusPane;
exports.floatPane = floatPane;
exports.dockFloatingPane = dockFloatingPane;
exports.moveFloatingPane = moveFloatingPane;
exports.resizeFloatingPane = resizeFloatingPane;
exports.setFloatingPaneAlwaysOnTop = setFloatingPaneAlwaysOnTop;
exports.applyWorkspaceDrop = applyWorkspaceDrop;
exports.createFloatingPaneWithUrl = createFloatingPaneWithUrl;
exports.applyWorkspaceLinkDrop = applyWorkspaceLinkDrop;
exports.toggleZoomPane = toggleZoomPane;
exports.equalizeSplits = equalizeSplits;
exports.rotateSplit = rotateSplit;
exports.swapPaneDirection = swapPaneDirection;
exports.togglePinTab = togglePinTab;
exports.duplicateTab = duplicateTab;
exports.duplicatePane = duplicatePane;
exports.setPaneSleeping = setPaneSleeping;
exports.touchPaneActivity = touchPaneActivity;
exports.setCommandBarOpen = setCommandBarOpen;
exports.focusPaneInDirection = focusPaneInDirection;
exports.updatePaneMeta = updatePaneMeta;
exports.resizeGutter = resizeGutter;
exports.requestUrlFocus = requestUrlFocus;
exports.clearUrlFocusRequest = clearUrlFocusRequest;
exports.computeWorkspaceSnapshot = computeWorkspaceSnapshot;
exports.computeDragOverlaySnapshot = computeDragOverlaySnapshot;
exports.computeLinkDragOverlaySnapshot = computeLinkDragOverlaySnapshot;
const layout_ts_1 = require("./layout.js");
const docking_ts_1 = require("./docking.js");
exports.DEFAULT_TAB_GROUPS = ['WORK', 'READING', 'MEDIA'];
/** Maximum number of closed tab/pane entries retained for `reopenLastClosed`. */
exports.MAX_CLOSED_HISTORY = 25;
function createDefaultTabGroups() {
    return exports.DEFAULT_TAB_GROUPS.map((name) => ({ id: name, name, collapsed: false }));
}
function findTab(state, tabId) {
    return state.tabs.find((tab) => tab.id === tabId) ?? null;
}
function findTabByPane(state, paneId) {
    for (const tab of state.tabs) {
        if ((0, layout_ts_1.containsPane)(tab.root, paneId))
            return tab;
    }
    return null;
}
function findFloatingPane(state, paneId) {
    return state.floatingPanes.find((entry) => entry.paneId === paneId) ?? null;
}
function isFloatingVisibleInTab(entry, tabId) {
    return entry.tabId === tabId || entry.alwaysOnTop;
}
function visibleFloatingIdsForTab(floatingPanes, tabId) {
    return floatingPanes
        .filter((entry) => isFloatingVisibleInTab(entry, tabId))
        .map((entry) => entry.paneId);
}
/**
 * Moves or inserts `paneId` to the front (index 0, most-recent-first) of a
 * tab's MRU pane focus order, deduplicating any prior entries.
 */
function recordPaneFocus(order, paneId) {
    const result = [];
    const seen = new Set();
    if (paneId) {
        result.push(paneId);
        seen.add(paneId);
    }
    if (order) {
        for (const id of order) {
            if (!id || seen.has(id))
                continue;
            seen.add(id);
            result.push(id);
        }
    }
    return result;
}
/**
 * Drops closed, moved, or duplicate pane IDs from a tab's MRU focus order
 * while preserving relative recency.
 */
function prunePaneFocusOrder(order, validPaneIds) {
    if (!order || order.length === 0)
        return [];
    const validSet = validPaneIds instanceof Set ? validPaneIds : new Set(validPaneIds);
    const result = [];
    const seen = new Set();
    for (const id of order) {
        if (!id || seen.has(id) || !validSet.has(id))
            continue;
        seen.add(id);
        result.push(id);
    }
    return result;
}
/**
 * Picks the most recently focused remaining pane in a tab, checking
 * `tab.paneFocusOrder` (most-recent-first) across both remaining tiled panes
 * and visible floating panes. Falls back only when `paneFocusOrder` has no
 * remaining valid entry, choosing the topmost remaining floating pane or the
 * last remaining tiled pane rather than jumping blindly to the oldest first leaf.
 */
function pickNextActivePane(tab, remainingTiledIds, remainingFloatingIds = []) {
    const remainingSet = new Set();
    for (const id of remainingTiledIds)
        remainingSet.add(id);
    for (const id of remainingFloatingIds)
        remainingSet.add(id);
    if (remainingSet.size === 0)
        return '';
    if (tab.paneFocusOrder) {
        for (const id of tab.paneFocusOrder) {
            if (remainingSet.has(id))
                return id;
        }
    }
    return (remainingFloatingIds[remainingFloatingIds.length - 1] ??
        remainingTiledIds[remainingTiledIds.length - 1] ??
        '');
}
function seedTabFocusOrder(tab) {
    if (tab.paneFocusOrder && tab.paneFocusOrder.length > 0) {
        if (tab.activePaneId && !tab.paneFocusOrder.includes(tab.activePaneId)) {
            return recordPaneFocus(tab.paneFocusOrder, tab.activePaneId);
        }
        return [...tab.paneFocusOrder];
    }
    return tab.activePaneId ? [tab.activePaneId] : [];
}
function focusOrdersEqual(a, b) {
    if (!a)
        return b.length === 0;
    if (a.length !== b.length)
        return false;
    for (let i = 0; i < a.length; i += 1) {
        if (a[i] !== b[i])
            return false;
    }
    return true;
}
function prunePaneFromOtherTabs(tabs, excludedTabId, removedPaneId, floatingPanes) {
    let changed = false;
    const nextTabs = tabs.map((tab) => {
        if (tab.id === excludedTabId)
            return tab;
        const hasInOrder = Boolean(tab.paneFocusOrder?.includes(removedPaneId));
        const isTabActive = tab.activePaneId === removedPaneId;
        if (!hasInOrder && !isTabActive)
            return tab;
        const tiledIds = (0, layout_ts_1.collectLeafIds)(tab.root);
        const visFloatIds = visibleFloatingIdsForTab(floatingPanes, tab.id);
        const validIds = new Set([...tiledIds, ...visFloatIds]);
        const prunedOrder = prunePaneFocusOrder(seedTabFocusOrder(tab), validIds);
        const nextActive = isTabActive
            ? pickNextActivePane({ paneFocusOrder: prunedOrder }, tiledIds, visFloatIds)
            : tab.activePaneId;
        const nextOrder = nextActive ? recordPaneFocus(prunedOrder, nextActive) : prunedOrder;
        changed = true;
        return { ...tab, activePaneId: nextActive, paneFocusOrder: nextOrder };
    });
    return changed ? nextTabs : tabs;
}
function rectsEqual(a, b) {
    return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}
function isBlankOrPlaceholderTitle(title) {
    if (typeof title !== 'string')
        return true;
    const normalized = title.replace(/\s+/g, ' ').trim();
    if (!normalized)
        return true;
    const lower = normalized.toLowerCase();
    return lower === 'about:blank' || lower === 'new tab';
}
function hostnameFallbackFromUrl(url) {
    if (typeof url !== 'string')
        return '';
    const trimmed = url.trim();
    if (!trimmed || trimmed.toLowerCase() === 'about:blank')
        return '';
    const UrlClass = globalThis.URL;
    if (!UrlClass)
        return '';
    try {
        const parsed = new UrlClass(trimmed);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
            const host = parsed.hostname.replace(/^www\./i, '').trim();
            return host;
        }
        if (parsed.protocol === 'file:') {
            const segments = parsed.pathname.split('/').filter(Boolean);
            const last = segments[segments.length - 1];
            if (last) {
                try {
                    return decodeURIComponent(last);
                }
                catch {
                    return last;
                }
            }
            return '';
        }
        if (parsed.hostname) {
            return parsed.hostname.replace(/^www\./i, '').trim();
        }
        return '';
    }
    catch {
        return '';
    }
}
function derivePaneTitle(pane) {
    if (!pane)
        return null;
    if (!isBlankOrPlaceholderTitle(pane.title)) {
        return pane.title.replace(/\s+/g, ' ').trim();
    }
    const fallback = hostnameFallbackFromUrl(pane.url);
    return fallback || null;
}
/**
 * Computes the effective display title for a tab.
 *
 * - When `tab.customTitle` is set (non-empty trimmed string), that custom title
 *   is returned verbatim and remains locked across pane updates and focus changes.
 * - Otherwise, single-pane tabs reflect their pane's live title (or hostname
 *   fallback, else `'New Tab'`), and multi-pane tabs follow their active pane's
 *   title (falling back to the first titled pane in the tab, else `'New Tab'`).
 */
function deriveTabTitle(tab, panes, floatingPanes = []) {
    const custom = typeof tab.customTitle === 'string' ? tab.customTitle.trim() : '';
    if (custom)
        return custom;
    const tiledIds = (0, layout_ts_1.collectLeafIds)(tab.root);
    const floatingIds = floatingPanes
        .filter((entry) => entry.tabId === tab.id)
        .map((entry) => entry.paneId);
    const paneIds = [];
    for (const id of tiledIds) {
        if (!paneIds.includes(id))
            paneIds.push(id);
    }
    for (const id of floatingIds) {
        if (!paneIds.includes(id))
            paneIds.push(id);
    }
    if (paneIds.length === 1) {
        return derivePaneTitle(panes[paneIds[0]]) ?? 'New Tab';
    }
    if (paneIds.length > 1) {
        if (tab.activePaneId && paneIds.includes(tab.activePaneId)) {
            const activeTitle = derivePaneTitle(panes[tab.activePaneId]);
            if (activeTitle)
                return activeTitle;
        }
        for (const id of paneIds) {
            const candidate = derivePaneTitle(panes[id]);
            if (candidate)
                return candidate;
        }
        return 'New Tab';
    }
    if (tab.activePaneId) {
        const activeTitle = derivePaneTitle(panes[tab.activePaneId]);
        if (activeTitle)
            return activeTitle;
    }
    return 'New Tab';
}
function syncTabTitle(tab, panes, floatingPanes) {
    const nextTitle = deriveTabTitle(tab, panes, floatingPanes);
    if (tab.title === nextTitle)
        return tab;
    return { ...tab, title: nextTitle };
}
function syncAllTabTitles(tabs, panes, floatingPanes) {
    let changed = false;
    const next = tabs.map((tab) => {
        const synced = syncTabTitle(tab, panes, floatingPanes);
        if (synced !== tab)
            changed = true;
        return synced;
    });
    return changed ? next : tabs;
}
/**
 * Normalizes floating pane z-indices into strictly increasing positive integers
 * while preserving the two-layer stacking invariant: all regular floating panes
 * sit strictly below all `alwaysOnTop` floating panes.
 *
 * If `raisePaneId` is provided, that pane is moved to the top of its layer.
 */
function normalizeFloatingZOrder(floatingPanes, raisePaneId) {
    const regular = floatingPanes
        .filter((entry) => !entry.alwaysOnTop)
        .sort((a, b) => a.zIndex - b.zIndex);
    const pinned = floatingPanes
        .filter((entry) => entry.alwaysOnTop)
        .sort((a, b) => a.zIndex - b.zIndex);
    if (raisePaneId) {
        const regIdx = regular.findIndex((entry) => entry.paneId === raisePaneId);
        if (regIdx !== -1) {
            const [raised] = regular.splice(regIdx, 1);
            if (raised)
                regular.push(raised);
        }
        else {
            const pinIdx = pinned.findIndex((entry) => entry.paneId === raisePaneId);
            if (pinIdx !== -1) {
                const [raised] = pinned.splice(pinIdx, 1);
                if (raised)
                    pinned.push(raised);
            }
        }
    }
    const ordered = [...regular, ...pinned];
    return ordered.map((entry, index) => {
        const zIndex = index + 1;
        return entry.zIndex === zIndex ? entry : { ...entry, zIndex };
    });
}
function makePane(id, url, title, overrides = {}) {
    const lastActiveAt = overrides.lastActiveAt !== undefined && Number.isFinite(overrides.lastActiveAt)
        ? overrides.lastActiveAt
        : Date.now();
    return {
        id,
        url,
        title,
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        isAudible: false,
        isMuted: false,
        isSleeping: false,
        lastActiveAt,
        ...overrides,
    };
}
function wakePaneInMap(panes, paneId, now = Date.now()) {
    const pane = panes[paneId];
    if (!pane)
        return panes;
    const timestamp = Number.isFinite(now) ? now : Date.now();
    if (pane.isSleeping !== true && pane.sleptAt === undefined && pane.lastActiveAt === timestamp) {
        return panes;
    }
    const nextPane = {
        ...pane,
        isSleeping: false,
        lastActiveAt: timestamp,
    };
    delete nextPane.sleptAt;
    return { ...panes, [paneId]: nextPane };
}
function makeSplitLeaf(paneId) {
    return { type: 'leaf', paneId };
}
function groupsOf(state) {
    if (state.groups && state.groups.length > 0)
        return state.groups;
    const defaults = createDefaultTabGroups();
    const seen = new Set(defaults.map((group) => group.id.toLowerCase()));
    for (const tab of state.tabs) {
        const raw = tab.group.trim();
        if (raw && !seen.has(raw.toLowerCase())) {
            seen.add(raw.toLowerCase());
            defaults.push({ id: raw, name: raw, collapsed: false });
        }
    }
    return defaults;
}
function closedHistoryOf(state) {
    return state.closedHistory ?? [];
}
function allocatePaneId(panes, startSeq) {
    let seq = Math.max(1, Math.floor(startSeq));
    while (panes[`pane-${seq}`]) {
        seq += 1;
    }
    return { id: `pane-${seq}`, nextSeq: seq + 1 };
}
function allocateTabId(tabs, startSeq) {
    const used = new Set(tabs.map((tab) => tab.id));
    let seq = Math.max(1, Math.floor(startSeq));
    while (used.has(`tab-${seq}`)) {
        seq += 1;
    }
    return { id: `tab-${seq}`, nextSeq: seq + 1 };
}
function allocateGroupId(groups, startSeq) {
    const used = new Set(groups.map((group) => group.id));
    let seq = Math.max(1, Math.floor(startSeq));
    while (used.has(`group-${seq}`)) {
        seq += 1;
    }
    return { id: `group-${seq}`, nextSeq: seq + 1 };
}
function pushClosedHistory(history, entry) {
    return [entry, ...history].slice(0, exports.MAX_CLOSED_HISTORY);
}
function snapshotPaneForHistory(pane) {
    return {
        url: pane.url,
        title: pane.title,
        ...(pane.faviconUrl !== undefined ? { faviconUrl: pane.faviconUrl } : {}),
        isMuted: pane.isMuted,
    };
}
function findParentSplitContext(node, paneId) {
    if (!node || node.type === 'leaf')
        return null;
    const directIdx = node.children.findIndex((child) => child.type === 'leaf' && child.paneId === paneId);
    if (directIdx !== -1) {
        const siblingNode = node.children[directIdx > 0 ? directIdx - 1 : directIdx + 1];
        const siblingLeaves = siblingNode ? (0, layout_ts_1.collectLeafIds)(siblingNode) : [];
        const normWeights = (0, layout_ts_1.normalizeWeights)(node.weights, node.children.length);
        const splitRatio = node.children.length === 2 ? normWeights[0] : 0.5;
        return {
            ...(siblingLeaves[0] !== undefined ? { siblingPaneId: siblingLeaves[0] } : {}),
            splitDirection: node.direction,
            splitSide: directIdx === 0 ? 'first' : 'second',
            splitRatio,
        };
    }
    for (const child of node.children) {
        const found = findParentSplitContext(child, paneId);
        if (found)
            return found;
    }
    return null;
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
function remapSplitTree(node, idMap) {
    if (!node)
        return null;
    if (node.type === 'leaf') {
        const mapped = idMap.get(node.paneId);
        return mapped ? { type: 'leaf', paneId: mapped } : null;
    }
    const normWeights = (0, layout_ts_1.normalizeWeights)(node.weights, node.children.length);
    const mappedChildren = [];
    const mappedWeights = [];
    for (let i = 0; i < node.children.length; i += 1) {
        const mapped = remapSplitTree(node.children[i], idMap);
        if (mapped) {
            mappedChildren.push(mapped);
            mappedWeights.push(normWeights[i]);
        }
    }
    if (mappedChildren.length === 0)
        return null;
    if (mappedChildren.length === 1)
        return mappedChildren[0];
    return (0, layout_ts_1.normalizeSplitTree)({
        type: 'split',
        direction: node.direction,
        children: mappedChildren,
        weights: mappedWeights,
    });
}
function resolveExistingGroup(state, preferred) {
    const groups = groupsOf(state);
    const found = findGroupIn(groups, preferred);
    if (found)
        return found.id;
    return groups[0]?.id ?? 'WORK';
}
/** Initial Slice 1 workspace: an active 3-pane tiled tab plus tabs in all 3 groups. */
function createInitialWorkspace() {
    const docs = makePane('pane-docs', 'https://developer.apple.com/documentation/appkit/nssplitview', 'NSSplitView');
    const article = makePane('pane-article', 'https://en.wikipedia.org/wiki/Tiling_window_manager', 'The Quiet Return of the Tiling Window');
    const video = makePane('pane-video', 'https://www.youtube.com/watch?v=aqz-KE-bpKQ', 'Night Harbor · S1:E4');
    const pr = makePane('pane-pr', 'https://github.com/electron/electron/pulls', 'Add n-ary split tree with floating layer');
    const reading = makePane('pane-reading', 'https://en.wikipedia.org/wiki/Tiling_window_manager', 'The Quiet Return of the Tiling Window');
    const dockingNotes = makePane('pane-docking', 'https://developer.mozilla.org/en-US/docs/Web/API/Pointer_events', 'Docking notes');
    const radio = makePane('pane-radio', 'https://somafm.com/groovesalad/', 'Lo-fi radio', { isAudible: true });
    const tileTree = {
        type: 'split',
        direction: 'horizontal',
        weights: [0.565, 0.435],
        children: [
            {
                type: 'split',
                direction: 'vertical',
                weights: [0.635, 0.365],
                children: [makeSplitLeaf('pane-docs'), makeSplitLeaf('pane-article')],
            },
            makeSplitLeaf('pane-video'),
        ],
    };
    const tabs = [
        {
            id: 'tab-work-split-tree',
            title: 'Split tree work',
            customTitle: 'Split tree work',
            group: 'WORK',
            root: tileTree,
            activePaneId: 'pane-docs',
            paneFocusOrder: ['pane-docs', 'pane-article', 'pane-video'],
            isPinned: false,
        },
        {
            id: 'tab-work-pr-review',
            title: 'PR review',
            customTitle: 'PR review',
            group: 'WORK',
            root: makeSplitLeaf('pane-pr'),
            activePaneId: 'pane-pr',
            paneFocusOrder: ['pane-pr'],
            isPinned: false,
        },
        {
            id: 'tab-reading-return',
            title: 'Return of Tiling',
            customTitle: 'Return of Tiling',
            group: 'READING',
            root: makeSplitLeaf('pane-reading'),
            activePaneId: 'pane-reading',
            paneFocusOrder: ['pane-reading'],
            isPinned: false,
        },
        {
            id: 'tab-reading-docking',
            title: 'Docking notes',
            group: 'READING',
            root: makeSplitLeaf('pane-docking'),
            activePaneId: 'pane-docking',
            paneFocusOrder: ['pane-docking'],
            isPinned: false,
        },
        {
            id: 'tab-media-lofi',
            title: 'Lo-fi radio',
            group: 'MEDIA',
            root: makeSplitLeaf('pane-radio'),
            activePaneId: 'pane-radio',
            paneFocusOrder: ['pane-radio'],
            isPinned: false,
        },
    ];
    return {
        tabBarMode: 'top',
        lastVisibleTabBarMode: 'top',
        sidebarWidth: 216,
        paneHeaderAutoHide: true,
        groups: createDefaultTabGroups(),
        tabs,
        activeTabId: 'tab-work-split-tree',
        panes: {
            'pane-docs': docs,
            'pane-article': article,
            'pane-video': video,
            'pane-pr': pr,
            'pane-reading': reading,
            'pane-docking': dockingNotes,
            'pane-radio': radio,
        },
        floatingPanes: [],
        activePaneId: 'pane-docs',
        nextTabSeq: 1,
        nextPaneSeq: 1,
        nextGroupSeq: 1,
        closedHistory: [],
        zoomedPaneId: null,
    };
}
function findGroupIn(groups, groupIdOrName) {
    const direct = groups.find((group) => group.id === groupIdOrName);
    if (direct)
        return direct;
    const normalized = groupIdOrName.trim().toLowerCase();
    if (!normalized)
        return null;
    return (groups.find((group) => group.id.toLowerCase() === normalized || group.name.toLowerCase() === normalized) ?? null);
}
/** Creates a new ordered tab group. No-ops on empty or duplicate names/IDs. */
function createGroup(state, name, options = {}) {
    const trimmedName = name.trim();
    if (!trimmedName)
        return state;
    const currentGroups = groupsOf(state);
    const lowerName = trimmedName.toLowerCase();
    if (currentGroups.some((group) => group.name.toLowerCase() === lowerName || group.id.toLowerCase() === lowerName)) {
        return state;
    }
    let id;
    let nextGroupSeq = state.nextGroupSeq ?? 1;
    const customId = options.id?.trim();
    if (customId) {
        if (currentGroups.some((group) => group.id === customId))
            return state;
        id = customId;
        const seqMatch = /^group-(\d+)$/.exec(customId);
        if (seqMatch) {
            nextGroupSeq = Math.max(nextGroupSeq, Number(seqMatch[1]) + 1);
        }
    }
    else {
        id = trimmedName;
        if (currentGroups.some((group) => group.id === id)) {
            const allocated = allocateGroupId(currentGroups, nextGroupSeq);
            id = allocated.id;
            nextGroupSeq = allocated.nextSeq;
        }
    }
    const nextGroup = {
        id,
        name: trimmedName,
        collapsed: options.collapsed === true,
    };
    return {
        ...state,
        groups: [...currentGroups, nextGroup],
        nextGroupSeq,
    };
}
/**
 * Renames an existing tab group. When the group's ID matches its name (the
 * default for built-in and name-created groups), updates both `id` and `name`
 * along with all tab and closed-history references so `tab.group` stays in sync.
 */
function renameGroup(state, groupId, newName) {
    const currentGroups = groupsOf(state);
    const target = findGroupIn(currentGroups, groupId);
    if (!target)
        return state;
    const trimmed = newName.trim();
    if (!trimmed || trimmed === target.name)
        return state;
    const lower = trimmed.toLowerCase();
    if (currentGroups.some((group) => group.id !== target.id &&
        (group.name.toLowerCase() === lower || group.id.toLowerCase() === lower))) {
        return state;
    }
    const renameId = target.id === target.name;
    const nextId = renameId ? trimmed : target.id;
    const groups = currentGroups.map((group) => group.id === target.id ? { ...group, id: nextId, name: trimmed } : group);
    if (!renameId || nextId === target.id) {
        return { ...state, groups };
    }
    const tabs = state.tabs.map((tab) => tab.group === target.id ? { ...tab, group: nextId } : tab);
    const closedHistory = closedHistoryOf(state).map((entry) => {
        if (entry.kind === 'tab' && entry.group === target.id) {
            return { ...entry, group: nextId };
        }
        if (entry.kind === 'pane' && entry.tabGroup === target.id) {
            return { ...entry, tabGroup: nextId };
        }
        return entry;
    });
    return { ...state, groups, tabs, closedHistory };
}
/**
 * Deletes a tab group and reassigns its tabs to `fallbackGroupId` (or the first
 * remaining group). Preserves at least one group at all times.
 */
function deleteGroup(state, groupId, fallbackGroupId) {
    const currentGroups = groupsOf(state);
    if (currentGroups.length <= 1)
        return state;
    const target = findGroupIn(currentGroups, groupId);
    if (!target)
        return state;
    const remainingGroups = currentGroups.filter((group) => group.id !== target.id);
    const resolvedFallback = fallbackGroupId
        ? findGroupIn(remainingGroups, fallbackGroupId)
        : null;
    const fallback = resolvedFallback ? resolvedFallback.id : remainingGroups[0].id;
    const tabs = state.tabs.map((tab) => tab.group === target.id ? { ...tab, group: fallback } : tab);
    return { ...state, groups: remainingGroups, tabs };
}
/** Reorders tab groups according to `orderedIds`; omitted groups stay appended in order. */
function reorderGroups(state, orderedIds) {
    const currentGroups = groupsOf(state);
    const seen = new Set();
    const nextGroups = [];
    for (const id of orderedIds) {
        const found = findGroupIn(currentGroups, id);
        if (!found || seen.has(found.id))
            continue;
        seen.add(found.id);
        nextGroups.push(found);
    }
    for (const group of currentGroups) {
        if (!seen.has(group.id))
            nextGroups.push(group);
    }
    if (state.groups &&
        nextGroups.length === currentGroups.length &&
        nextGroups.every((group, index) => group === currentGroups[index])) {
        return state;
    }
    return { ...state, groups: nextGroups };
}
/** Assigns an existing tab to an existing group. */
function setTabGroup(state, tabId, groupId) {
    const tab = findTab(state, tabId);
    if (!tab)
        return state;
    const currentGroups = groupsOf(state);
    const targetGroup = findGroupIn(currentGroups, groupId);
    if (!targetGroup)
        return state;
    if (tab.group === targetGroup.id)
        return state;
    const tabs = state.tabs.map((current) => current.id === tabId ? { ...current, group: targetGroup.id } : current);
    return { ...state, tabs };
}
/** Toggles (or explicitly sets) the collapsed state of a sidebar tab group. */
function toggleGroupCollapsed(state, groupId, collapsed) {
    const currentGroups = groupsOf(state);
    const target = findGroupIn(currentGroups, groupId);
    if (!target)
        return state;
    const nextCollapsed = collapsed !== undefined ? collapsed : !target.collapsed;
    if (state.groups && target.collapsed === nextCollapsed)
        return state;
    const groups = currentGroups.map((group) => group.id === target.id ? { ...group, collapsed: nextCollapsed } : group);
    return { ...state, groups };
}
function setPaneHeaderAutoHide(state, enabled) {
    const current = state.paneHeaderAutoHide !== false;
    if (state.paneHeaderAutoHide !== undefined && current === enabled)
        return state;
    return { ...state, paneHeaderAutoHide: enabled };
}
function togglePaneHeaderAutoHide(state) {
    return { ...state, paneHeaderAutoHide: !(state.paneHeaderAutoHide !== false) };
}
function createTab(state, options = {}) {
    const { id: tabId, nextSeq: nextTabSeq } = allocateTabId(state.tabs, state.nextTabSeq);
    const { id: paneId, nextSeq: nextPaneSeq } = allocatePaneId(state.panes, state.nextPaneSeq);
    const url = options.url ?? 'about:blank';
    const initialPaneTitle = options.title ?? 'New Tab';
    const currentGroups = groupsOf(state);
    const requestedGroup = options.group?.trim();
    let group;
    let groups = currentGroups;
    if (requestedGroup) {
        const existingGroup = findGroupIn(currentGroups, requestedGroup);
        if (existingGroup) {
            group = existingGroup.id;
        }
        else {
            group = requestedGroup;
            groups = [...currentGroups, { id: requestedGroup, name: requestedGroup, collapsed: false }];
        }
    }
    else {
        group = findTab(state, state.activeTabId)?.group ?? currentGroups[0]?.id ?? 'WORK';
    }
    const pane = makePane(paneId, url, initialPaneTitle);
    const nextPanes = { ...state.panes, [paneId]: pane };
    const root = makeSplitLeaf(paneId);
    const derivedTitle = deriveTabTitle({ id: tabId, root, activePaneId: paneId }, nextPanes, state.floatingPanes);
    const tab = {
        id: tabId,
        title: derivedTitle,
        group,
        root,
        activePaneId: paneId,
        paneFocusOrder: [paneId],
        isPinned: false,
    };
    const hasActiveTab = findTab(state, state.activeTabId) !== null;
    const activate = options.activate !== false || !hasActiveTab;
    return {
        ...state,
        groups,
        tabs: [...state.tabs, tab],
        panes: nextPanes,
        nextTabSeq,
        nextPaneSeq,
        activeTabId: activate ? tabId : state.activeTabId,
        activePaneId: activate ? paneId : state.activePaneId,
        zoomedPaneId: activate ? null : (state.zoomedPaneId ?? null),
    };
}
/**
 * Assigns or clears a custom user title on a tab.
 *
 * - Non-empty trimmed `title` locks `tab.customTitle` and `tab.title` to that value.
 * - Empty or whitespace-only `title` clears `tab.customTitle` and immediately
 *   recomputes `tab.title` from the tab's live panes.
 */
function renameTab(state, tabId, title) {
    const tab = findTab(state, tabId);
    if (!tab)
        return state;
    const trimmed = typeof title === 'string' ? title.trim() : '';
    if (trimmed.length > 0) {
        if (tab.customTitle === trimmed && tab.title === trimmed)
            return state;
        const tabs = state.tabs.map((current) => current.id === tabId ? { ...current, customTitle: trimmed, title: trimmed } : current);
        return { ...state, tabs };
    }
    const cleared = { ...tab };
    delete cleared.customTitle;
    const recomputedTitle = deriveTabTitle(cleared, state.panes, state.floatingPanes);
    if (tab.customTitle === undefined && tab.title === recomputedTitle) {
        return state;
    }
    cleared.title = recomputedTitle;
    const tabs = state.tabs.map((current) => (current.id === tabId ? cleared : current));
    return { ...state, tabs };
}
function selectTab(state, tabId, now = Date.now()) {
    const tab = findTab(state, tabId);
    if (!tab)
        return state;
    const tiledIds = (0, layout_ts_1.collectLeafIds)(tab.root);
    const visibleFloatingIds = visibleFloatingIdsForTab(state.floatingPanes, tab.id);
    const validIds = new Set([...tiledIds, ...visibleFloatingIds]);
    const storedValid = Boolean(tab.activePaneId) &&
        Boolean(state.panes[tab.activePaneId]) &&
        validIds.has(tab.activePaneId);
    const prunedOrder = prunePaneFocusOrder(seedTabFocusOrder(tab), validIds);
    const activePane = storedValid
        ? tab.activePaneId
        : pickNextActivePane({ paneFocusOrder: prunedOrder }, tiledIds, visibleFloatingIds);
    const nextOrder = activePane ? recordPaneFocus(prunedOrder, activePane) : prunedOrder;
    const activeWasSleeping = Boolean(activePane && state.panes[activePane]?.isSleeping === true);
    const panes = activePane ? wakePaneInMap(state.panes, activePane, now) : state.panes;
    const orderUnchanged = focusOrdersEqual(tab.paneFocusOrder, nextOrder);
    const updatedTabBase = tab.activePaneId === activePane && orderUnchanged
        ? tab
        : {
            ...tab,
            activePaneId: activePane,
            paneFocusOrder: nextOrder,
        };
    const syncedTab = syncTabTitle(updatedTabBase, panes, state.floatingPanes);
    if (state.activeTabId === tab.id &&
        state.activePaneId === activePane &&
        tab.activePaneId === activePane &&
        orderUnchanged &&
        syncedTab === tab &&
        !activeWasSleeping) {
        return state;
    }
    const tabs = syncedTab === tab
        ? state.tabs
        : state.tabs.map((current) => current.id === tab.id ? syncedTab : current);
    const switchedTabs = state.activeTabId !== tab.id;
    return {
        ...state,
        tabs,
        panes,
        activeTabId: tab.id,
        activePaneId: activePane,
        zoomedPaneId: switchedTabs ? null : (state.zoomedPaneId ?? null),
    };
}
/**
 * Returns tab IDs ordered to match the visible tab bar:
 * - Top tab bar (or hidden remembering top): `state.tabs` order (which keeps
 *   pinned tabs ordered before unpinned tabs).
 * - Side tab bar (or hidden remembering side): grouped by `groupsOf(state)`
 *   order matching `SideTabBar.buildTabSections`, preserving `state.tabs`
 *   relative order within each group, followed by any ungrouped tabs.
 */
function getVisibleTabOrder(state) {
    const effectiveOrientation = state.tabBarMode === 'hidden' ? state.lastVisibleTabBarMode : state.tabBarMode;
    if (effectiveOrientation !== 'side') {
        return state.tabs.map((tab) => tab.id);
    }
    const currentGroups = groupsOf(state);
    const groupOrder = [];
    const buckets = new Map();
    const keyAlias = new Map();
    for (const group of currentGroups) {
        const nameKey = group.name.trim().toLowerCase();
        const idKey = group.id.trim().toLowerCase();
        const key = nameKey || idKey;
        if (!key)
            continue;
        if (!buckets.has(key)) {
            groupOrder.push(key);
            buckets.set(key, []);
        }
        if (idKey)
            keyAlias.set(idKey, key);
        if (nameKey)
            keyAlias.set(nameKey, key);
    }
    const ungrouped = [];
    for (const tab of state.tabs) {
        const raw = tab.group.trim();
        if (!raw) {
            ungrouped.push(tab.id);
            continue;
        }
        const lower = raw.toLowerCase();
        const resolvedKey = keyAlias.get(lower) ?? lower;
        const existing = buckets.get(resolvedKey);
        if (existing) {
            existing.push(tab.id);
        }
        else {
            groupOrder.push(resolvedKey);
            buckets.set(resolvedKey, [tab.id]);
            keyAlias.set(resolvedKey, resolvedKey);
        }
    }
    const ordered = [];
    for (const key of groupOrder) {
        const ids = buckets.get(key);
        if (ids && ids.length > 0)
            ordered.push(...ids);
    }
    if (ungrouped.length > 0)
        ordered.push(...ungrouped);
    return ordered;
}
function resolveNavigationTabOrder(state, orderedTabIds) {
    if (!orderedTabIds)
        return getVisibleTabOrder(state);
    const validIds = new Set(state.tabs.map((tab) => tab.id));
    const result = [];
    const seen = new Set();
    for (const id of orderedTabIds) {
        if (!validIds.has(id) || seen.has(id))
            continue;
        seen.add(id);
        result.push(id);
    }
    return result;
}
/**
 * Cycles the active tab forward (`delta = 1`, `Ctrl+Tab`) or backward
 * (`delta = -1`, `Ctrl+Shift+Tab`) in visible tab order with wrap-around.
 */
function cycleTab(state, delta, orderedTabIds, now = Date.now()) {
    const order = resolveNavigationTabOrder(state, orderedTabIds);
    if (order.length <= 1)
        return state;
    const currentIndex = order.indexOf(state.activeTabId);
    const step = delta >= 0 ? 1 : -1;
    const nextIndex = currentIndex === -1
        ? step > 0
            ? 0
            : order.length - 1
        : (currentIndex + step + order.length) % order.length;
    const targetId = order[nextIndex];
    return targetId ? selectTab(state, targetId, now) : state;
}
/**
 * Selects a tab by 1-based shortcut slot (`⌘1`–`⌘9`) in visible tab order:
 * - `1`–`8`: jumps to the 1st through 8th tab (no-op if fewer tabs exist).
 * - `9`: jumps to the last tab (standard macOS browser behavior).
 */
function selectTabByIndex(state, index, orderedTabIds, now = Date.now()) {
    if (!Number.isInteger(index) || index < 1 || index > 9)
        return state;
    const order = resolveNavigationTabOrder(state, orderedTabIds);
    if (order.length === 0)
        return state;
    const targetId = index === 9 ? order[order.length - 1] : order[index - 1];
    if (!targetId)
        return state;
    return selectTab(state, targetId, now);
}
function closeTab(state, tabId, options) {
    const index = state.tabs.findIndex((tab) => tab.id === tabId);
    if (index === -1)
        return state;
    const closed = state.tabs[index];
    if (!closed)
        return state;
    const force = typeof options === 'boolean' ? options : options?.force === true;
    if (closed.isPinned === true && !force)
        return state;
    const closedPanes = {};
    const closedFloating = [];
    const panes = { ...state.panes };
    for (const paneId of (0, layout_ts_1.collectLeafIds)(closed.root)) {
        const pane = state.panes[paneId];
        if (pane)
            closedPanes[paneId] = snapshotPaneForHistory(pane);
        delete panes[paneId];
    }
    const survivingFloating = [];
    for (const entry of state.floatingPanes) {
        if (entry.tabId === tabId && !entry.alwaysOnTop) {
            const pane = state.panes[entry.paneId];
            if (pane)
                closedPanes[entry.paneId] = snapshotPaneForHistory(pane);
            closedFloating.push({
                paneId: entry.paneId,
                rect: { ...entry.rect },
                zIndex: entry.zIndex,
                alwaysOnTop: entry.alwaysOnTop,
            });
            delete panes[entry.paneId];
        }
        else {
            survivingFloating.push(entry);
        }
    }
    const historyEntry = {
        kind: 'tab',
        tabId: closed.id,
        title: closed.title,
        ...(closed.customTitle !== undefined ? { customTitle: closed.customTitle } : {}),
        group: closed.group,
        ...(closed.faviconUrl !== undefined ? { faviconUrl: closed.faviconUrl } : {}),
        tabIndex: index,
        root: cloneSplitTree(closed.root),
        activePaneId: closed.activePaneId,
        ...(closed.paneFocusOrder && closed.paneFocusOrder.length > 0
            ? { paneFocusOrder: [...closed.paneFocusOrder] }
            : {}),
        isPinned: closed.isPinned === true,
        panes: closedPanes,
        floatingPanes: closedFloating,
    };
    const closedHistory = pushClosedHistory(closedHistoryOf(state), historyEntry);
    const tabs = state.tabs.filter((tab) => tab.id !== tabId);
    if (tabs.length === 0) {
        const base = {
            ...state,
            tabs: [],
            panes,
            floatingPanes: normalizeFloatingZOrder(survivingFloating),
            closedHistory,
            activeTabId: '',
            activePaneId: '',
            zoomedPaneId: null,
        };
        const created = createTab(base, {
            url: 'about:blank',
            title: 'New Tab',
            group: closed.group,
            activate: true,
        });
        if (created.floatingPanes.some((entry) => entry.tabId === tabId)) {
            return {
                ...created,
                floatingPanes: created.floatingPanes.map((entry) => entry.tabId === tabId ? { ...entry, tabId: created.activeTabId } : entry),
            };
        }
        return created;
    }
    let { activeTabId, activePaneId } = state;
    if (state.activeTabId === tabId) {
        const next = tabs[Math.min(index, tabs.length - 1)];
        if (next) {
            activeTabId = next.id;
            activePaneId = next.activePaneId;
        }
    }
    const rehomedFloating = normalizeFloatingZOrder(survivingFloating.map((entry) => entry.tabId === tabId ? { ...entry, tabId: activeTabId } : entry));
    if (!panes[activePaneId]) {
        const nextTab = tabs.find((tab) => tab.id === activeTabId);
        activePaneId =
            (nextTab
                ? pickNextActivePane(nextTab, (0, layout_ts_1.collectLeafIds)(nextTab.root), visibleFloatingIdsForTab(rehomedFloating, nextTab.id))
                : '') ||
                (rehomedFloating[rehomedFloating.length - 1]?.paneId ?? '');
    }
    const nextPanes = activePaneId && panes[activePaneId]?.isSleeping === true
        ? wakePaneInMap(panes, activePaneId)
        : panes;
    const clearZoom = state.activeTabId === tabId ||
        (state.zoomedPaneId != null && !nextPanes[state.zoomedPaneId]);
    return {
        ...state,
        tabs,
        panes: nextPanes,
        floatingPanes: rehomedFloating,
        closedHistory,
        activeTabId,
        activePaneId,
        zoomedPaneId: clearZoom ? null : (state.zoomedPaneId ?? null),
    };
}
function setTabBarMode(state, mode) {
    if (mode !== 'hidden' && mode !== 'top' && mode !== 'side')
        return state;
    if (state.tabBarMode === mode)
        return state;
    if (mode === 'hidden') {
        return { ...state, tabBarMode: 'hidden' };
    }
    const visible = mode;
    return { ...state, tabBarMode: visible, lastVisibleTabBarMode: visible };
}
/** `⌘/`: hidden ↔ last visible mode (top or side). */
function toggleTabBar(state) {
    if (state.tabBarMode === 'hidden') {
        return { ...state, tabBarMode: state.lastVisibleTabBarMode };
    }
    return {
        ...state,
        tabBarMode: 'hidden',
        lastVisibleTabBarMode: state.tabBarMode,
    };
}
/**
 * `⌥⌘/`: flips top ↔ side. While hidden, flips the remembered visible mode
 * without revealing the bar.
 */
function toggleTabBarOrientation(state) {
    const currentVisible = state.tabBarMode === 'hidden' ? state.lastVisibleTabBarMode : state.tabBarMode;
    const flipped = currentVisible === 'top' ? 'side' : 'top';
    if (state.tabBarMode === 'hidden') {
        if (state.lastVisibleTabBarMode === flipped)
            return state;
        return { ...state, lastVisibleTabBarMode: flipped };
    }
    if (state.tabBarMode === flipped)
        return state;
    return { ...state, tabBarMode: flipped, lastVisibleTabBarMode: flipped };
}
function resizeSidebar(state, width) {
    const nextWidth = (0, layout_ts_1.clampSidebarWidth)(width);
    if (nextWidth === state.sidebarWidth)
        return state;
    return { ...state, sidebarWidth: nextWidth };
}
function splitPane(state, paneId, direction, initialUrl) {
    const tab = findTabByPane(state, paneId);
    if (!tab) {
        const floating = findFloatingPane(state, paneId);
        if (!floating)
            return state;
        const activeTab = findTab(state, state.activeTabId) ?? findTab(state, floating.tabId);
        if (!activeTab)
            return state;
        const { id: newPaneId, nextSeq: nextPaneSeq } = allocatePaneId(state.panes, state.nextPaneSeq);
        const newPane = makePane(newPaneId, initialUrl ?? 'about:blank', 'New Tab');
        const tiledLeaves = (0, layout_ts_1.collectLeafIds)(activeTab.root);
        const targetId = tiledLeaves[tiledLeaves.length - 1];
        const nextRoot = activeTab.root && targetId
            ? (0, layout_ts_1.insertLeafNearTarget)(activeTab.root, targetId, newPaneId, direction, false)
            : makeSplitLeaf(newPaneId);
        const isActiveTab = activeTab.id === state.activeTabId;
        const nextPanes = { ...state.panes, [newPaneId]: newPane };
        const tabs = state.tabs.map((current) => current.id === activeTab.id
            ? syncTabTitle({
                ...current,
                root: nextRoot,
                activePaneId: newPaneId,
                paneFocusOrder: recordPaneFocus(seedTabFocusOrder(current), newPaneId),
            }, nextPanes, state.floatingPanes)
            : current);
        return {
            ...state,
            tabs,
            panes: nextPanes,
            nextPaneSeq,
            activePaneId: isActiveTab ? newPaneId : state.activePaneId,
            zoomedPaneId: isActiveTab ? null : (state.zoomedPaneId ?? null),
        };
    }
    const { id: newPaneId, nextSeq: nextPaneSeq } = allocatePaneId(state.panes, state.nextPaneSeq);
    const newPane = makePane(newPaneId, initialUrl ?? 'about:blank', 'New Tab');
    const root = tab.root
        ? (0, layout_ts_1.insertLeafNearTarget)(tab.root, paneId, newPaneId, direction, false)
        : makeSplitLeaf(newPaneId);
    const isActiveTab = tab.id === state.activeTabId;
    const nextPanes = { ...state.panes, [newPaneId]: newPane };
    const tabs = state.tabs.map((current) => current.id === tab.id
        ? syncTabTitle({
            ...current,
            root,
            activePaneId: newPaneId,
            paneFocusOrder: recordPaneFocus(seedTabFocusOrder(current), newPaneId),
        }, nextPanes, state.floatingPanes)
        : current);
    return {
        ...state,
        tabs,
        panes: nextPanes,
        nextPaneSeq,
        activePaneId: isActiveTab ? newPaneId : state.activePaneId,
        zoomedPaneId: isActiveTab ? null : (state.zoomedPaneId ?? null),
    };
}
function closePane(state, paneId) {
    const closingPane = state.panes[paneId];
    if (!closingPane)
        return state;
    const floating = findFloatingPane(state, paneId);
    if (floating) {
        const remainingFloating = normalizeFloatingZOrder(state.floatingPanes.filter((entry) => entry.paneId !== paneId));
        const panes = { ...state.panes };
        delete panes[paneId];
        const ownerTab = findTab(state, floating.tabId);
        const ownerHasTiled = ownerTab ? (0, layout_ts_1.countLeaves)(ownerTab.root) > 0 : false;
        const ownerHasFloating = remainingFloating.some((entry) => entry.tabId === floating.tabId);
        if (ownerTab && !ownerHasTiled && !ownerHasFloating) {
            if (ownerTab.isPinned === true)
                return state;
            const ownerIndex = state.tabs.findIndex((tab) => tab.id === ownerTab.id);
            const tabHistoryEntry = {
                kind: 'tab',
                tabId: ownerTab.id,
                title: ownerTab.title,
                ...(ownerTab.customTitle !== undefined ? { customTitle: ownerTab.customTitle } : {}),
                group: ownerTab.group,
                ...(ownerTab.faviconUrl !== undefined ? { faviconUrl: ownerTab.faviconUrl } : {}),
                tabIndex: ownerIndex >= 0 ? ownerIndex : 0,
                root: null,
                activePaneId: paneId,
                ...(ownerTab.paneFocusOrder && ownerTab.paneFocusOrder.length > 0
                    ? { paneFocusOrder: [...ownerTab.paneFocusOrder] }
                    : {}),
                isPinned: false,
                panes: { [paneId]: snapshotPaneForHistory(closingPane) },
                floatingPanes: [
                    {
                        paneId,
                        rect: { ...floating.rect },
                        zIndex: floating.zIndex,
                        alwaysOnTop: floating.alwaysOnTop,
                    },
                ],
            };
            const closedHistory = pushClosedHistory(closedHistoryOf(state), tabHistoryEntry);
            const tabs = prunePaneFromOtherTabs(state.tabs.filter((tab) => tab.id !== ownerTab.id), ownerTab.id, paneId, remainingFloating);
            if (tabs.length === 0) {
                const base = {
                    ...state,
                    tabs: [],
                    panes,
                    floatingPanes: remainingFloating,
                    closedHistory,
                    activeTabId: '',
                    activePaneId: '',
                    zoomedPaneId: null,
                };
                return createTab(base, {
                    url: 'about:blank',
                    title: 'New Tab',
                    group: ownerTab.group,
                    activate: true,
                });
            }
            let { activeTabId, activePaneId } = state;
            if (state.activeTabId === ownerTab.id) {
                const next = tabs[Math.min(Math.max(0, ownerIndex), tabs.length - 1)];
                if (next) {
                    activeTabId = next.id;
                    activePaneId = next.activePaneId;
                }
            }
            if (!panes[activePaneId]) {
                const nextTab = tabs.find((tab) => tab.id === activeTabId);
                activePaneId =
                    (nextTab
                        ? pickNextActivePane(nextTab, (0, layout_ts_1.collectLeafIds)(nextTab.root), visibleFloatingIdsForTab(remainingFloating, nextTab.id))
                        : '') ||
                        (remainingFloating[remainingFloating.length - 1]?.paneId ?? '');
            }
            const nextPanes = activePaneId && panes[activePaneId]?.isSleeping === true
                ? wakePaneInMap(panes, activePaneId)
                : panes;
            return {
                ...state,
                tabs,
                panes: nextPanes,
                floatingPanes: remainingFloating,
                closedHistory,
                activeTabId,
                activePaneId,
                zoomedPaneId: state.activeTabId === ownerTab.id || state.zoomedPaneId === paneId
                    ? null
                    : (state.zoomedPaneId ?? null),
            };
        }
        const paneHistoryEntry = {
            kind: 'pane',
            paneId,
            tabId: floating.tabId,
            tabGroup: ownerTab?.group ?? groupsOf(state)[0]?.id ?? 'WORK',
            pane: snapshotPaneForHistory(closingPane),
            wasFloating: true,
            floatingRect: { ...floating.rect },
            alwaysOnTop: floating.alwaysOnTop,
        };
        const closedHistory = pushClosedHistory(closedHistoryOf(state), paneHistoryEntry);
        const tabs = state.tabs.map((current) => {
            const tiledIds = (0, layout_ts_1.collectLeafIds)(current.root);
            const visFloatIds = visibleFloatingIdsForTab(remainingFloating, current.id);
            const validIds = new Set([...tiledIds, ...visFloatIds]);
            const prunedOrder = prunePaneFocusOrder(seedTabFocusOrder(current), validIds);
            const needsActiveReplacement = current.activePaneId === paneId || !validIds.has(current.activePaneId);
            if (!needsActiveReplacement) {
                if (focusOrdersEqual(current.paneFocusOrder, prunedOrder)) {
                    return current;
                }
                return { ...current, paneFocusOrder: prunedOrder };
            }
            const nextTabActive = pickNextActivePane({ paneFocusOrder: prunedOrder }, tiledIds, visFloatIds);
            const nextOrder = nextTabActive ? recordPaneFocus(prunedOrder, nextTabActive) : prunedOrder;
            return {
                ...current,
                activePaneId: nextTabActive,
                paneFocusOrder: nextOrder,
            };
        });
        const updatedActiveTab = tabs.find((current) => current.id === state.activeTabId);
        const nextActivePaneId = state.activePaneId !== paneId && Boolean(panes[state.activePaneId])
            ? state.activePaneId
            : (updatedActiveTab?.activePaneId ||
                remainingFloating
                    .filter((entry) => isFloatingVisibleInTab(entry, state.activeTabId))
                    .at(-1)?.paneId ||
                remainingFloating.at(-1)?.paneId ||
                '');
        const nextPanes = nextActivePaneId && panes[nextActivePaneId]?.isSleeping === true
            ? wakePaneInMap(panes, nextActivePaneId)
            : panes;
        return {
            ...state,
            tabs: syncAllTabTitles(tabs, nextPanes, remainingFloating),
            panes: nextPanes,
            floatingPanes: remainingFloating,
            closedHistory,
            activePaneId: nextActivePaneId,
            zoomedPaneId: state.zoomedPaneId === paneId ? null : (state.zoomedPaneId ?? null),
        };
    }
    const tab = findTabByPane(state, paneId);
    if (!tab || !tab.root)
        return state;
    const splitContext = findParentSplitContext(tab.root, paneId);
    const root = (0, layout_ts_1.removeLeaf)(tab.root, paneId);
    if (root === null) {
        const tabFloating = state.floatingPanes.filter((entry) => entry.tabId === tab.id);
        if (tabFloating.length === 0) {
            return closeTab(state, tab.id);
        }
        const paneHistoryEntry = {
            kind: 'pane',
            paneId,
            tabId: tab.id,
            tabGroup: tab.group,
            pane: snapshotPaneForHistory(closingPane),
            wasFloating: false,
        };
        const panes = { ...state.panes };
        delete panes[paneId];
        const visFloatIds = visibleFloatingIdsForTab(state.floatingPanes, tab.id);
        const validIds = new Set(visFloatIds);
        const prunedOrder = prunePaneFocusOrder(seedTabFocusOrder(tab), validIds);
        const stillValidTabActive = tab.activePaneId !== paneId && validIds.has(tab.activePaneId);
        const nextActive = stillValidTabActive
            ? tab.activePaneId
            : pickNextActivePane({ paneFocusOrder: prunedOrder }, [], visFloatIds);
        const nextOrder = nextActive ? recordPaneFocus(prunedOrder, nextActive) : prunedOrder;
        const tabs = state.tabs.map((current) => current.id === tab.id
            ? { ...current, root: null, activePaneId: nextActive, paneFocusOrder: nextOrder }
            : current);
        const isActiveTab = tab.id === state.activeTabId;
        const nextActiveId = isActiveTab
            ? state.activePaneId !== paneId && validIds.has(state.activePaneId)
                ? state.activePaneId
                : nextActive
            : state.activePaneId;
        const nextPanes = nextActiveId && panes[nextActiveId]?.isSleeping === true
            ? wakePaneInMap(panes, nextActiveId)
            : panes;
        return {
            ...state,
            tabs: syncAllTabTitles(tabs, nextPanes, state.floatingPanes),
            panes: nextPanes,
            closedHistory: pushClosedHistory(closedHistoryOf(state), paneHistoryEntry),
            activePaneId: nextActiveId,
            zoomedPaneId: state.zoomedPaneId === paneId ? null : (state.zoomedPaneId ?? null),
        };
    }
    const paneHistoryEntry = {
        kind: 'pane',
        paneId,
        tabId: tab.id,
        tabGroup: tab.group,
        pane: snapshotPaneForHistory(closingPane),
        wasFloating: false,
        ...(splitContext
            ? {
                ...(splitContext.siblingPaneId !== undefined ? { siblingPaneId: splitContext.siblingPaneId } : {}),
                splitDirection: splitContext.splitDirection,
                splitSide: splitContext.splitSide,
                splitRatio: splitContext.splitRatio,
            }
            : {}),
    };
    const panes = { ...state.panes };
    delete panes[paneId];
    const remaining = (0, layout_ts_1.collectLeafIds)(root);
    const visFloatIds = visibleFloatingIdsForTab(state.floatingPanes, tab.id);
    const validIds = new Set([...remaining, ...visFloatIds]);
    const prunedOrder = prunePaneFocusOrder(seedTabFocusOrder(tab), validIds);
    const stillValidTabActive = tab.activePaneId !== paneId && validIds.has(tab.activePaneId);
    const replacementActive = stillValidTabActive
        ? tab.activePaneId
        : pickNextActivePane({ paneFocusOrder: prunedOrder }, remaining, visFloatIds);
    const nextOrder = replacementActive
        ? recordPaneFocus(prunedOrder, replacementActive)
        : prunedOrder;
    const nextTab = {
        ...tab,
        root,
        activePaneId: replacementActive,
        paneFocusOrder: nextOrder,
    };
    const isActiveTab = tab.id === state.activeTabId;
    const nextActiveId = isActiveTab
        ? state.activePaneId !== paneId && validIds.has(state.activePaneId)
            ? state.activePaneId
            : replacementActive
        : state.activePaneId;
    const nextPanes = nextActiveId && panes[nextActiveId]?.isSleeping === true
        ? wakePaneInMap(panes, nextActiveId)
        : panes;
    const syncedNextTab = syncTabTitle(nextTab, nextPanes, state.floatingPanes);
    const tabs = state.tabs.map((current) => (current.id === tab.id ? syncedNextTab : current));
    return {
        ...state,
        tabs,
        panes: nextPanes,
        closedHistory: pushClosedHistory(closedHistoryOf(state), paneHistoryEntry),
        activePaneId: nextActiveId,
        zoomedPaneId: state.zoomedPaneId === paneId ? null : (state.zoomedPaneId ?? null),
    };
}
/**
 * `⇧⌘T`: Restores the most recently closed pane (back into its originating tab
 * & split sibling position, or as a floating pane) or the most recently closed
 * tab (preserving its split tree, ratios, floating panes, and URLs).
 */
function reopenLastClosed(state, windowSize = layout_ts_1.DEFAULT_WINDOW_SIZE) {
    const history = closedHistoryOf(state);
    const entry = history[0];
    if (!entry)
        return state;
    const remainingHistory = history.slice(1);
    const windowLayout = (0, layout_ts_1.computeWindowLayout)(windowSize, state.tabBarMode, state.sidebarWidth);
    const workspaceRect = windowLayout.workspaceRect;
    if (entry.kind === 'tab') {
        const { id: newTabId, nextSeq: nextTabSeq } = allocateTabId(state.tabs, state.nextTabSeq);
        const panes = { ...state.panes };
        let nextPaneSeq = state.nextPaneSeq;
        const idMap = new Map();
        const neededPaneIds = [];
        for (const leafId of (0, layout_ts_1.collectLeafIds)(entry.root)) {
            if (!neededPaneIds.includes(leafId))
                neededPaneIds.push(leafId);
        }
        for (const fp of entry.floatingPanes) {
            if (!neededPaneIds.includes(fp.paneId))
                neededPaneIds.push(fp.paneId);
        }
        for (const oldPaneId of neededPaneIds) {
            const snap = entry.panes[oldPaneId];
            if (!snap)
                continue;
            const allocated = allocatePaneId(panes, nextPaneSeq);
            nextPaneSeq = allocated.nextSeq;
            idMap.set(oldPaneId, allocated.id);
            panes[allocated.id] = makePane(allocated.id, snap.url, snap.title, {
                ...(snap.faviconUrl !== undefined ? { faviconUrl: snap.faviconUrl } : {}),
                isMuted: snap.isMuted,
            });
        }
        let restoredRoot = remapSplitTree(entry.root, idMap);
        const restoredFloating = [];
        for (const fp of entry.floatingPanes) {
            const newPaneId = idMap.get(fp.paneId);
            if (!newPaneId)
                continue;
            restoredFloating.push({
                paneId: newPaneId,
                tabId: newTabId,
                rect: (0, layout_ts_1.clampFloatingRect)(fp.rect, workspaceRect),
                zIndex: fp.zIndex,
                alwaysOnTop: fp.alwaysOnTop,
            });
        }
        if (!restoredRoot && restoredFloating.length === 0) {
            const allocated = allocatePaneId(panes, nextPaneSeq);
            nextPaneSeq = allocated.nextSeq;
            panes[allocated.id] = makePane(allocated.id, 'about:blank', entry.title || 'New Tab');
            restoredRoot = makeSplitLeaf(allocated.id);
        }
        const mappedActive = idMap.get(entry.activePaneId);
        const restoredTiledIds = (0, layout_ts_1.collectLeafIds)(restoredRoot);
        const restoredFloatingIds = restoredFloating.map((fp) => fp.paneId);
        const restoredValidIds = new Set([...restoredTiledIds, ...restoredFloatingIds]);
        const remappedFocusOrder = prunePaneFocusOrder(entry.paneFocusOrder
            ?.map((oldId) => idMap.get(oldId))
            .filter((id) => Boolean(id)), restoredValidIds);
        const restoredActivePaneId = (mappedActive && panes[mappedActive] ? mappedActive : undefined) ??
            pickNextActivePane({ paneFocusOrder: remappedFocusOrder }, restoredTiledIds, restoredFloatingIds) ??
            '';
        const restoredFocusOrder = recordPaneFocus(remappedFocusOrder, restoredActivePaneId);
        const restoredTabBase = {
            id: newTabId,
            title: entry.title,
            ...(entry.customTitle !== undefined ? { customTitle: entry.customTitle } : {}),
            group: resolveExistingGroup(state, entry.group),
            ...(entry.faviconUrl !== undefined ? { faviconUrl: entry.faviconUrl } : {}),
            root: restoredRoot,
            activePaneId: restoredActivePaneId,
            paneFocusOrder: restoredFocusOrder,
            isPinned: entry.isPinned === true,
        };
        const floatingPanes = normalizeFloatingZOrder([...state.floatingPanes, ...restoredFloating], restoredFloating.some((fp) => fp.paneId === restoredActivePaneId)
            ? restoredActivePaneId
            : undefined);
        const restoredTab = syncTabTitle(restoredTabBase, panes, floatingPanes);
        const pinnedCount = state.tabs.filter((current) => current.isPinned === true).length;
        const rawInsert = Math.min(Math.max(0, entry.tabIndex), state.tabs.length);
        const insertIndex = restoredTab.isPinned
            ? Math.min(rawInsert, pinnedCount)
            : Math.max(rawInsert, pinnedCount);
        const tabs = [
            ...state.tabs.slice(0, insertIndex),
            restoredTab,
            ...state.tabs.slice(insertIndex),
        ];
        return {
            ...state,
            tabs,
            panes,
            floatingPanes,
            activeTabId: newTabId,
            activePaneId: restoredActivePaneId,
            nextTabSeq,
            nextPaneSeq,
            closedHistory: remainingHistory,
            zoomedPaneId: null,
        };
    }
    // entry.kind === 'pane'
    const { id: newPaneId, nextSeq: nextPaneSeq } = allocatePaneId(state.panes, state.nextPaneSeq);
    const restoredPane = makePane(newPaneId, entry.pane.url, entry.pane.title, {
        ...(entry.pane.faviconUrl !== undefined ? { faviconUrl: entry.pane.faviconUrl } : {}),
        isMuted: entry.pane.isMuted,
    });
    const panes = { ...state.panes, [newPaneId]: restoredPane };
    if (entry.wasFloating) {
        const targetTab = findTab(state, entry.tabId) ?? findTab(state, state.activeTabId) ?? state.tabs[0];
        if (!targetTab) {
            const { id: newTabId, nextSeq: nextTabSeq } = allocateTabId(state.tabs, state.nextTabSeq);
            const rect = entry.floatingRect
                ? (0, layout_ts_1.clampFloatingRect)(entry.floatingRect, workspaceRect)
                : (0, layout_ts_1.defaultFloatingPaneRect)(workspaceRect, state.floatingPanes.length);
            const floatingPanes = normalizeFloatingZOrder([
                ...state.floatingPanes,
                {
                    paneId: newPaneId,
                    tabId: newTabId,
                    rect,
                    zIndex: state.floatingPanes.length + 1,
                    alwaysOnTop: entry.alwaysOnTop === true,
                },
            ], newPaneId);
            const newTabBase = {
                id: newTabId,
                title: entry.pane.title || 'New Tab',
                group: resolveExistingGroup(state, entry.tabGroup),
                root: null,
                activePaneId: newPaneId,
                paneFocusOrder: [newPaneId],
                isPinned: false,
            };
            const newTab = syncTabTitle(newTabBase, panes, floatingPanes);
            return {
                ...state,
                tabs: [...state.tabs, newTab],
                panes,
                floatingPanes,
                activeTabId: newTabId,
                activePaneId: newPaneId,
                nextTabSeq,
                nextPaneSeq,
                closedHistory: remainingHistory,
                zoomedPaneId: null,
            };
        }
        const rect = entry.floatingRect
            ? (0, layout_ts_1.clampFloatingRect)(entry.floatingRect, workspaceRect)
            : (0, layout_ts_1.defaultFloatingPaneRect)(workspaceRect, state.floatingPanes.length);
        const floatingPanes = normalizeFloatingZOrder([
            ...state.floatingPanes,
            {
                paneId: newPaneId,
                tabId: targetTab.id,
                rect,
                zIndex: state.floatingPanes.length + 1,
                alwaysOnTop: entry.alwaysOnTop === true,
            },
        ], newPaneId);
        const tabs = state.tabs.map((current) => current.id === targetTab.id
            ? syncTabTitle({
                ...current,
                activePaneId: newPaneId,
                paneFocusOrder: recordPaneFocus(seedTabFocusOrder(current), newPaneId),
            }, panes, floatingPanes)
            : current);
        return {
            ...state,
            tabs,
            panes,
            floatingPanes,
            activeTabId: targetTab.id,
            activePaneId: newPaneId,
            nextPaneSeq,
            closedHistory: remainingHistory,
            zoomedPaneId: null,
        };
    }
    const targetTab = findTab(state, entry.tabId);
    if (targetTab) {
        let nextRoot;
        if (!targetTab.root) {
            nextRoot = makeSplitLeaf(newPaneId);
        }
        else {
            const leaves = (0, layout_ts_1.collectLeafIds)(targetTab.root);
            const anchor = (entry.siblingPaneId && (0, layout_ts_1.containsPane)(targetTab.root, entry.siblingPaneId)
                ? entry.siblingPaneId
                : undefined) ??
                ((0, layout_ts_1.containsPane)(targetTab.root, targetTab.activePaneId)
                    ? targetTab.activePaneId
                    : undefined) ??
                leaves[leaves.length - 1];
            if (!anchor) {
                nextRoot = makeSplitLeaf(newPaneId);
            }
            else {
                const direction = entry.splitDirection ?? 'horizontal';
                const ratio = entry.splitRatio !== undefined && Number.isFinite(entry.splitRatio)
                    ? Math.min(0.95, Math.max(0.05, entry.splitRatio))
                    : 0.5;
                const placeFirst = entry.splitSide === 'first';
                nextRoot = (0, layout_ts_1.insertLeafNearTarget)(targetTab.root, anchor, newPaneId, direction, placeFirst, {
                    pairFirstWeight: ratio,
                });
            }
        }
        const tabs = state.tabs.map((current) => current.id === targetTab.id
            ? syncTabTitle({
                ...current,
                root: nextRoot,
                activePaneId: newPaneId,
                paneFocusOrder: recordPaneFocus(seedTabFocusOrder(current), newPaneId),
            }, panes, state.floatingPanes)
            : current);
        return {
            ...state,
            tabs,
            panes,
            activeTabId: targetTab.id,
            activePaneId: newPaneId,
            nextPaneSeq,
            closedHistory: remainingHistory,
            zoomedPaneId: null,
        };
    }
    // Originating tab no longer exists; restore the closed pane into a new tab.
    const { id: newTabId, nextSeq: nextTabSeq } = allocateTabId(state.tabs, state.nextTabSeq);
    const restoredTabBase = {
        id: newTabId,
        title: entry.pane.title || 'New Tab',
        group: resolveExistingGroup(state, entry.tabGroup),
        ...(entry.pane.faviconUrl !== undefined ? { faviconUrl: entry.pane.faviconUrl } : {}),
        root: makeSplitLeaf(newPaneId),
        activePaneId: newPaneId,
        paneFocusOrder: [newPaneId],
        isPinned: false,
    };
    const restoredTab = syncTabTitle(restoredTabBase, panes, state.floatingPanes);
    return {
        ...state,
        tabs: [...state.tabs, restoredTab],
        panes,
        activeTabId: newTabId,
        activePaneId: newPaneId,
        nextTabSeq,
        nextPaneSeq,
        closedHistory: remainingHistory,
        zoomedPaneId: null,
    };
}
/**
 * Focuses a floating pane and raises it to the top of its stacking layer
 * (regular floating panes stay below `alwaysOnTop` floating panes).
 */
function focusFloatingPane(state, paneId, now = Date.now()) {
    const pane = state.panes[paneId];
    if (!pane)
        return state;
    const floating = findFloatingPane(state, paneId);
    if (!floating)
        return state;
    const targetTabId = floating.alwaysOnTop || !findTab(state, floating.tabId) ? state.activeTabId : floating.tabId;
    const nextFloating = normalizeFloatingZOrder(state.floatingPanes, paneId);
    const zChanged = nextFloating.some((entry, index) => entry.paneId !== state.floatingPanes[index]?.paneId ||
        entry.zIndex !== state.floatingPanes[index]?.zIndex);
    const targetTab = findTab(state, targetTabId);
    const nextOrder = targetTab ? recordPaneFocus(seedTabFocusOrder(targetTab), paneId) : [paneId];
    const orderUnchanged = targetTab ? focusOrdersEqual(targetTab.paneFocusOrder, nextOrder) : true;
    if (!zChanged &&
        state.activeTabId === targetTabId &&
        state.activePaneId === paneId &&
        (!targetTab || targetTab.activePaneId === paneId) &&
        orderUnchanged &&
        pane.isSleeping !== true) {
        return state;
    }
    const tabs = state.tabs.map((current) => current.id === targetTabId
        ? syncTabTitle({ ...current, activePaneId: paneId, paneFocusOrder: nextOrder }, state.panes, nextFloating)
        : current);
    const switchedTabs = state.activeTabId !== targetTabId;
    return {
        ...state,
        tabs,
        panes: wakePaneInMap(state.panes, paneId, now),
        floatingPanes: nextFloating,
        activeTabId: targetTabId,
        activePaneId: paneId,
        zoomedPaneId: switchedTabs ? null : (state.zoomedPaneId ?? null),
    };
}
function focusPane(state, paneId, now = Date.now()) {
    const pane = state.panes[paneId];
    if (!pane)
        return state;
    if (findFloatingPane(state, paneId)) {
        return focusFloatingPane(state, paneId, now);
    }
    const tab = findTabByPane(state, paneId);
    if (!tab)
        return state;
    const nextOrder = recordPaneFocus(seedTabFocusOrder(tab), paneId);
    const orderUnchanged = focusOrdersEqual(tab.paneFocusOrder, nextOrder);
    if (state.activeTabId === tab.id &&
        state.activePaneId === paneId &&
        tab.activePaneId === paneId &&
        orderUnchanged &&
        pane.isSleeping !== true) {
        return state;
    }
    const tabs = state.tabs.map((current) => current.id === tab.id
        ? syncTabTitle({ ...current, activePaneId: paneId, paneFocusOrder: nextOrder }, state.panes, state.floatingPanes)
        : current);
    const clearZoom = state.activeTabId !== tab.id ||
        (state.zoomedPaneId != null && state.zoomedPaneId !== paneId);
    return {
        ...state,
        tabs,
        panes: wakePaneInMap(state.panes, paneId, now),
        activeTabId: tab.id,
        activePaneId: paneId,
        zoomedPaneId: clearZoom ? null : (state.zoomedPaneId ?? null),
    };
}
/**
 * Detaches a tiled pane into a floating island, collapsing its parent split
 * cleanly. Handles detaching the last tiled pane of a tab gracefully (`root: null`).
 * If `paneId` is already floating, clamps/updates its rect (when given) and raises it.
 */
function floatPane(state, paneId, rect, windowSize = layout_ts_1.DEFAULT_WINDOW_SIZE) {
    if (!state.panes[paneId])
        return state;
    const windowLayout = (0, layout_ts_1.computeWindowLayout)(windowSize, state.tabBarMode, state.sidebarWidth);
    const workspaceRect = windowLayout.workspaceRect;
    const existing = findFloatingPane(state, paneId);
    if (existing) {
        const nextRect = rect ? (0, layout_ts_1.clampFloatingRect)(rect, workspaceRect) : existing.rect;
        const updatedList = state.floatingPanes.map((entry) => entry.paneId === paneId && !rectsEqual(entry.rect, nextRect)
            ? { ...entry, rect: nextRect }
            : entry);
        const raised = normalizeFloatingZOrder(updatedList, paneId);
        const sameRect = rectsEqual(existing.rect, nextRect);
        const sameOrder = raised.every((entry, idx) => entry.paneId === state.floatingPanes[idx]?.paneId &&
            entry.zIndex === state.floatingPanes[idx]?.zIndex);
        const targetTabId = existing.alwaysOnTop || !findTab(state, existing.tabId) ? state.activeTabId : existing.tabId;
        const targetTab = findTab(state, targetTabId);
        const nextOrder = targetTab ? recordPaneFocus(seedTabFocusOrder(targetTab), paneId) : [paneId];
        const focusOrderUnchanged = targetTab
            ? targetTab.activePaneId === paneId && focusOrdersEqual(targetTab.paneFocusOrder, nextOrder)
            : true;
        if (sameRect && sameOrder && state.activePaneId === paneId && focusOrderUnchanged) {
            return state;
        }
        const tabs = targetTab
            ? state.tabs.map((current) => current.id === targetTab.id
                ? syncTabTitle({ ...current, activePaneId: paneId, paneFocusOrder: nextOrder }, state.panes, raised)
                : current)
            : state.tabs;
        return {
            ...state,
            tabs,
            floatingPanes: raised,
            activeTabId: targetTab ? targetTab.id : state.activeTabId,
            activePaneId: paneId,
        };
    }
    const tab = findTabByPane(state, paneId);
    if (!tab || !tab.root)
        return state;
    const nextRoot = (0, layout_ts_1.removeLeaf)(tab.root, paneId);
    const targetRect = rect
        ? (0, layout_ts_1.clampFloatingRect)(rect, workspaceRect)
        : (0, layout_ts_1.defaultFloatingPaneRect)(workspaceRect, state.floatingPanes.length);
    const newEntry = {
        paneId,
        tabId: tab.id,
        rect: targetRect,
        zIndex: state.floatingPanes.length + 1,
        alwaysOnTop: false,
    };
    const floatingPanes = normalizeFloatingZOrder([...state.floatingPanes, newEntry], paneId);
    const nextPanes = wakePaneInMap(state.panes, paneId);
    const tabs = state.tabs.map((current) => current.id === tab.id
        ? syncTabTitle({
            ...current,
            root: nextRoot,
            activePaneId: paneId,
            paneFocusOrder: recordPaneFocus(seedTabFocusOrder(current), paneId),
        }, nextPanes, floatingPanes)
        : current);
    return {
        ...state,
        tabs,
        panes: nextPanes,
        floatingPanes,
        activeTabId: tab.id,
        activePaneId: paneId,
        zoomedPaneId: state.activeTabId !== tab.id || state.zoomedPaneId === paneId
            ? null
            : (state.zoomedPaneId ?? null),
    };
}
/**
 * Re-docks a floating pane back into the tiled split tree (splitting
 * `targetPaneId` in `direction`, or inserting as root / right split of the
 * active tiled pane when omitted) and focuses it.
 */
function dockFloatingPane(state, paneId, targetPaneId, direction = 'right') {
    const floating = findFloatingPane(state, paneId);
    if (!floating || !state.panes[paneId])
        return state;
    const remainingFloating = normalizeFloatingZOrder(state.floatingPanes.filter((entry) => entry.paneId !== paneId));
    const targetTab = (targetPaneId ? findTabByPane(state, targetPaneId) : null) ??
        findTab(state, state.activeTabId) ??
        findTab(state, floating.tabId);
    if (!targetTab)
        return state;
    let nextRoot;
    if (!targetTab.root) {
        nextRoot = makeSplitLeaf(paneId);
    }
    else {
        const tiledIds = (0, layout_ts_1.collectLeafIds)(targetTab.root);
        const resolvedTarget = (targetPaneId && (0, layout_ts_1.containsPane)(targetTab.root, targetPaneId) ? targetPaneId : undefined) ??
            ((0, layout_ts_1.containsPane)(targetTab.root, state.activePaneId) ? state.activePaneId : undefined) ??
            ((0, layout_ts_1.containsPane)(targetTab.root, targetTab.activePaneId) ? targetTab.activePaneId : undefined) ??
            tiledIds[tiledIds.length - 1];
        if (!resolvedTarget) {
            nextRoot = makeSplitLeaf(paneId);
        }
        else {
            const splitDirection = direction === 'left' || direction === 'right' ? 'horizontal' : 'vertical';
            const insertFirst = direction === 'left' || direction === 'top';
            nextRoot = (0, layout_ts_1.insertLeafNearTarget)(targetTab.root, resolvedTarget, paneId, splitDirection, insertFirst);
        }
    }
    const nextPanes = wakePaneInMap(state.panes, paneId);
    const updatedTabs = state.tabs.map((current) => current.id === targetTab.id
        ? {
            ...current,
            root: nextRoot,
            activePaneId: paneId,
            paneFocusOrder: recordPaneFocus(seedTabFocusOrder(current), paneId),
        }
        : current);
    const prunedTabs = prunePaneFromOtherTabs(updatedTabs, targetTab.id, paneId, remainingFloating);
    return {
        ...state,
        tabs: syncAllTabTitles(prunedTabs, nextPanes, remainingFloating),
        panes: nextPanes,
        floatingPanes: remainingFloating,
        activeTabId: targetTab.id,
        activePaneId: paneId,
        zoomedPaneId: null,
    };
}
/**
 * Moves a floating pane to `(x, y)` while clamping its bounds within the
 * workspace viewport so it cannot be dragged off-screen.
 */
function moveFloatingPane(state, paneId, x, y, windowSize = layout_ts_1.DEFAULT_WINDOW_SIZE) {
    if (!Number.isFinite(x) || !Number.isFinite(y))
        return state;
    const floating = findFloatingPane(state, paneId);
    if (!floating)
        return state;
    const windowLayout = (0, layout_ts_1.computeWindowLayout)(windowSize, state.tabBarMode, state.sidebarWidth);
    const nextRect = (0, layout_ts_1.clampFloatingRect)({ ...floating.rect, x: Math.round(x), y: Math.round(y) }, windowLayout.workspaceRect);
    if (rectsEqual(floating.rect, nextRect))
        return state;
    const floatingPanes = state.floatingPanes.map((entry) => entry.paneId === paneId ? { ...entry, rect: nextRect } : entry);
    return { ...state, floatingPanes };
}
/**
 * Resizes a floating pane enforcing minimum dimensions (`320×200`) and clamping
 * to the workspace viewport.
 */
function resizeFloatingPane(state, paneId, rect, windowSize = layout_ts_1.DEFAULT_WINDOW_SIZE) {
    const floating = findFloatingPane(state, paneId);
    if (!floating)
        return state;
    const windowLayout = (0, layout_ts_1.computeWindowLayout)(windowSize, state.tabBarMode, state.sidebarWidth);
    const nextRect = (0, layout_ts_1.clampFloatingRect)(rect, windowLayout.workspaceRect);
    if (rectsEqual(floating.rect, nextRect))
        return state;
    const floatingPanes = state.floatingPanes.map((entry) => entry.paneId === paneId ? { ...entry, rect: nextRect } : entry);
    return { ...state, floatingPanes };
}
/**
 * Toggles pinned `alwaysOnTop` status for a floating pane and maintains the
 * two-layer z-order invariant (pinned panes always stay above regular floating panes).
 */
function setFloatingPaneAlwaysOnTop(state, paneId, alwaysOnTop) {
    const floating = findFloatingPane(state, paneId);
    if (!floating)
        return state;
    if (floating.alwaysOnTop === alwaysOnTop)
        return state;
    const ownerTabId = !alwaysOnTop && state.activeTabId ? state.activeTabId : floating.tabId;
    const updated = state.floatingPanes.map((entry) => entry.paneId === paneId
        ? {
            ...entry,
            alwaysOnTop,
            tabId: ownerTabId,
        }
        : entry);
    const floatingPanes = normalizeFloatingZOrder(updated, paneId);
    const tabs = !alwaysOnTop
        ? syncAllTabTitles(prunePaneFromOtherTabs(state.tabs, ownerTabId, paneId, floatingPanes), state.panes, floatingPanes)
        : state.tabs;
    return { ...state, tabs, floatingPanes };
}
/**
 * Applies any resolved drop (tiled split, edge dock, swap, `⌥`-drag float-detach,
 * or floating pane dock-back) to the workspace state.
 */
function applyWorkspaceDrop(state, draggedPaneId, activeDrop, windowSize = layout_ts_1.DEFAULT_WINDOW_SIZE) {
    if (!activeDrop || !state.panes[draggedPaneId])
        return state;
    if (activeDrop.kind === 'float-detach') {
        return floatPane(state, draggedPaneId, activeDrop.previewRect, windowSize);
    }
    const activeTab = findTab(state, state.activeTabId);
    if (!activeTab)
        return state;
    const floating = findFloatingPane(state, draggedPaneId);
    if (floating) {
        if (activeDrop.kind === 'pane-swap' && activeDrop.targetPaneId && activeTab.root) {
            const targetPaneId = activeDrop.targetPaneId;
            if (!(0, layout_ts_1.containsPane)(activeTab.root, targetPaneId))
                return state;
            const nextRoot = (0, layout_ts_1.replaceLeaf)(activeTab.root, targetPaneId, makeSplitLeaf(draggedPaneId));
            const swappedFloating = normalizeFloatingZOrder(state.floatingPanes.map((entry) => entry.paneId === draggedPaneId
                ? { ...entry, paneId: targetPaneId, tabId: activeTab.id }
                : entry));
            const tabs = state.tabs.map((current) => current.id === activeTab.id
                ? {
                    ...current,
                    root: nextRoot,
                    activePaneId: draggedPaneId,
                    paneFocusOrder: recordPaneFocus(seedTabFocusOrder(current), draggedPaneId),
                }
                : current);
            const prunedTabs = prunePaneFromOtherTabs(tabs, activeTab.id, draggedPaneId, swappedFloating);
            return {
                ...state,
                tabs: syncAllTabTitles(prunedTabs, state.panes, swappedFloating),
                floatingPanes: swappedFloating,
                activePaneId: draggedPaneId,
                zoomedPaneId: null,
            };
        }
        const nextRoot = (0, docking_ts_1.applyDrop)(activeTab.root, draggedPaneId, activeDrop, { allowExternal: true });
        if (nextRoot === activeTab.root)
            return state;
        const remainingFloating = normalizeFloatingZOrder(state.floatingPanes.filter((entry) => entry.paneId !== draggedPaneId));
        const tabs = state.tabs.map((current) => current.id === activeTab.id
            ? {
                ...current,
                root: nextRoot,
                activePaneId: draggedPaneId,
                paneFocusOrder: recordPaneFocus(seedTabFocusOrder(current), draggedPaneId),
            }
            : current);
        const prunedTabs = prunePaneFromOtherTabs(tabs, activeTab.id, draggedPaneId, remainingFloating);
        return {
            ...state,
            tabs: syncAllTabTitles(prunedTabs, state.panes, remainingFloating),
            floatingPanes: remainingFloating,
            activePaneId: draggedPaneId,
            zoomedPaneId: null,
        };
    }
    const nextRoot = (0, docking_ts_1.applyDrop)(activeTab.root, draggedPaneId, activeDrop);
    if (nextRoot === activeTab.root)
        return state;
    const tabs = state.tabs.map((current) => current.id === activeTab.id
        ? syncTabTitle({
            ...current,
            root: nextRoot,
            activePaneId: draggedPaneId,
            paneFocusOrder: recordPaneFocus(seedTabFocusOrder(current), draggedPaneId),
        }, state.panes, state.floatingPanes)
        : current);
    return { ...state, tabs, activePaneId: draggedPaneId, zoomedPaneId: null };
}
/**
 * Creates a new floating pane loaded directly with `url` without modifying the
 * active tab's tiled split tree.
 */
function createFloatingPaneWithUrl(state, url, options = {}) {
    const activeTab = findTab(state, state.activeTabId);
    if (!activeTab)
        return state;
    const windowSize = options.windowSize ?? layout_ts_1.DEFAULT_WINDOW_SIZE;
    const windowLayout = (0, layout_ts_1.computeWindowLayout)(windowSize, state.tabBarMode, state.sidebarWidth);
    const { id: newPaneId, nextSeq: nextPaneSeq } = allocatePaneId(state.panes, state.nextPaneSeq);
    const title = options.title?.trim() || (0, docking_ts_1.linkTitleFallback)(url);
    const newPane = makePane(newPaneId, url, title);
    const baseRect = options.rect ??
        (0, layout_ts_1.defaultFloatingPaneRect)(windowLayout.workspaceRect, state.floatingPanes.length);
    const rect = (0, layout_ts_1.clampFloatingRect)(baseRect, windowLayout.workspaceRect);
    const nextFloating = {
        paneId: newPaneId,
        tabId: activeTab.id,
        rect,
        zIndex: state.floatingPanes.length + 1,
        alwaysOnTop: false,
    };
    const floatingPanes = normalizeFloatingZOrder([...state.floatingPanes, nextFloating], newPaneId);
    const nextPanes = { ...state.panes, [newPaneId]: newPane };
    const updatedTabs = state.tabs.map((current) => current.id === activeTab.id
        ? {
            ...current,
            activePaneId: newPaneId,
            paneFocusOrder: recordPaneFocus(seedTabFocusOrder(current), newPaneId),
        }
        : current);
    return {
        ...state,
        tabs: syncAllTabTitles(updatedTabs, nextPanes, floatingPanes),
        panes: nextPanes,
        floatingPanes,
        activePaneId: newPaneId,
        nextPaneSeq,
    };
}
/**
 * Applies a resolved link drop to the workspace state.
 * Strictly validates `url` as `http:` or `https:` and returns `state` unchanged
 * for unsafe or malformed URLs.
 */
function applyWorkspaceLinkDrop(state, url, activeDrop, options = {}) {
    if (!activeDrop)
        return state;
    const sanitizedUrl = (0, docking_ts_1.sanitizeHttpUrl)(url);
    if (!sanitizedUrl)
        return state;
    const title = (0, docking_ts_1.linkTitleFallback)(sanitizedUrl, options.title);
    const windowSize = options.windowSize ?? layout_ts_1.DEFAULT_WINDOW_SIZE;
    if (activeDrop.kind === 'tab-bar') {
        return createTab(state, { url: sanitizedUrl, title });
    }
    if (activeDrop.kind === 'float-detach') {
        return createFloatingPaneWithUrl(state, sanitizedUrl, {
            title,
            rect: activeDrop.previewRect,
            windowSize,
        });
    }
    const activeTab = findTab(state, state.activeTabId);
    if (!activeTab)
        return state;
    if (activeDrop.kind === 'pane-navigate') {
        const targetPaneId = activeDrop.targetPaneId;
        if (!targetPaneId || !state.panes[targetPaneId])
            return state;
        let next = updatePaneMeta(state, targetPaneId, { url: sanitizedUrl, title });
        next = focusPane(next, targetPaneId);
        return next;
    }
    if (activeDrop.kind === 'pane-left' ||
        activeDrop.kind === 'pane-right' ||
        activeDrop.kind === 'pane-top' ||
        activeDrop.kind === 'pane-bottom') {
        const targetPaneId = activeDrop.targetPaneId;
        if (!targetPaneId || !activeTab.root || !(0, layout_ts_1.containsPane)(activeTab.root, targetPaneId)) {
            return state;
        }
        const { id: newPaneId, nextSeq: nextPaneSeq } = allocatePaneId(state.panes, state.nextPaneSeq);
        const newPane = makePane(newPaneId, sanitizedUrl, title);
        const direction = activeDrop.kind === 'pane-left' || activeDrop.kind === 'pane-right'
            ? 'horizontal'
            : 'vertical';
        const newFirst = activeDrop.kind === 'pane-left' || activeDrop.kind === 'pane-top';
        const nextRoot = (0, layout_ts_1.insertLeafNearTarget)(activeTab.root, targetPaneId, newPaneId, direction, newFirst);
        const nextPanes = { ...state.panes, [newPaneId]: newPane };
        const tabs = state.tabs.map((current) => current.id === activeTab.id
            ? syncTabTitle({
                ...current,
                root: nextRoot,
                activePaneId: newPaneId,
                paneFocusOrder: recordPaneFocus(seedTabFocusOrder(current), newPaneId),
            }, nextPanes, state.floatingPanes)
            : current);
        return {
            ...state,
            tabs,
            panes: nextPanes,
            activePaneId: newPaneId,
            nextPaneSeq,
            zoomedPaneId: null,
        };
    }
    if (activeDrop.kind === 'edge-left' ||
        activeDrop.kind === 'edge-right' ||
        activeDrop.kind === 'edge-top' ||
        activeDrop.kind === 'edge-bottom') {
        const { id: newPaneId, nextSeq: nextPaneSeq } = allocatePaneId(state.panes, state.nextPaneSeq);
        const newPane = makePane(newPaneId, sanitizedUrl, title);
        const direction = activeDrop.kind === 'edge-left' || activeDrop.kind === 'edge-right'
            ? 'horizontal'
            : 'vertical';
        const newFirst = activeDrop.kind === 'edge-left' || activeDrop.kind === 'edge-top';
        const nextRoot = (0, layout_ts_1.insertLeafAtEdge)(activeTab.root, newPaneId, direction, newFirst);
        const nextPanes = { ...state.panes, [newPaneId]: newPane };
        const tabs = state.tabs.map((current) => current.id === activeTab.id
            ? syncTabTitle({
                ...current,
                root: nextRoot,
                activePaneId: newPaneId,
                paneFocusOrder: recordPaneFocus(seedTabFocusOrder(current), newPaneId),
            }, nextPanes, state.floatingPanes)
            : current);
        return {
            ...state,
            tabs,
            panes: nextPanes,
            activePaneId: newPaneId,
            nextPaneSeq,
            zoomedPaneId: null,
        };
    }
    return state;
}
/**
 * Toggles temporary full-workspace zoom for a tiled pane in the active tab
 * without mutating the underlying split tree. Passing `paneId` zooms that
 * tiled pane (or unzooms if it is already zoomed); omitting `paneId` unzooms
 * when zoomed or zooms the active tiled pane otherwise.
 */
function toggleZoomPane(state, paneId, now = Date.now()) {
    const activeTab = findTab(state, state.activeTabId);
    if (!activeTab)
        return state;
    const currentZoomed = state.zoomedPaneId ?? null;
    if (paneId === undefined) {
        if (currentZoomed !== null) {
            return { ...state, zoomedPaneId: null };
        }
        const targetId = (0, layout_ts_1.containsPane)(activeTab.root, state.activePaneId)
            ? state.activePaneId
            : (0, layout_ts_1.containsPane)(activeTab.root, activeTab.activePaneId)
                ? activeTab.activePaneId
                : null;
        if (!targetId || !state.panes[targetId])
            return state;
        const nextOrder = recordPaneFocus(seedTabFocusOrder(activeTab), targetId);
        const tabs = activeTab.activePaneId === targetId && focusOrdersEqual(activeTab.paneFocusOrder, nextOrder)
            ? state.tabs
            : state.tabs.map((current) => current.id === activeTab.id
                ? { ...current, activePaneId: targetId, paneFocusOrder: nextOrder }
                : current);
        return {
            ...state,
            tabs,
            panes: wakePaneInMap(state.panes, targetId, now),
            activePaneId: targetId,
            zoomedPaneId: targetId,
        };
    }
    if (currentZoomed === paneId) {
        return { ...state, zoomedPaneId: null };
    }
    if (!(0, layout_ts_1.containsPane)(activeTab.root, paneId) || !state.panes[paneId]) {
        return state;
    }
    const nextOrder = recordPaneFocus(seedTabFocusOrder(activeTab), paneId);
    const tabs = activeTab.activePaneId === paneId && focusOrdersEqual(activeTab.paneFocusOrder, nextOrder)
        ? state.tabs
        : state.tabs.map((current) => current.id === activeTab.id
            ? { ...current, activePaneId: paneId, paneFocusOrder: nextOrder }
            : current);
    return {
        ...state,
        tabs,
        panes: wakePaneInMap(state.panes, paneId, now),
        activePaneId: paneId,
        zoomedPaneId: paneId,
    };
}
/**
 * Resets all split ratios in the active (or specified) tab's split tree
 * proportionally along each split axis so N side-by-side / stacked panes
 * receive equal width / height.
 */
function equalizeSplits(state, tabId) {
    const tab = findTab(state, tabId ?? state.activeTabId);
    if (!tab || !tab.root)
        return state;
    const nextRoot = (0, layout_ts_1.equalizeSplitTree)(tab.root);
    if (nextRoot === tab.root)
        return state;
    const tabs = state.tabs.map((current) => current.id === tab.id ? { ...current, root: nextRoot } : current);
    return { ...state, tabs };
}
/**
 * Flips the immediate parent split node of `paneId` (defaulting to the active
 * pane) between `'horizontal'` and `'vertical'`.
 */
function rotateSplit(state, paneId) {
    const targetPaneId = paneId ?? state.activePaneId;
    const tab = findTabByPane(state, targetPaneId);
    if (!tab || !tab.root)
        return state;
    const nextRoot = (0, layout_ts_1.rotateSplitForPane)(tab.root, targetPaneId);
    if (nextRoot === tab.root)
        return state;
    const tabs = state.tabs.map((current) => current.id === tab.id ? { ...current, root: nextRoot } : current);
    return { ...state, tabs };
}
/**
 * Finds the nearest adjacent tiled pane in `direction` (`left`/`right`/`up`/`down`)
 * using computed layout geometry and swaps their leaf positions in the split
 * tree without moving focus away from the moved pane.
 */
function swapPaneDirection(state, direction, paneId, windowSize = layout_ts_1.DEFAULT_WINDOW_SIZE) {
    const targetPaneId = paneId ?? state.activePaneId;
    const tab = findTabByPane(state, targetPaneId);
    if (!tab || !tab.root)
        return state;
    const windowLayout = (0, layout_ts_1.computeWindowLayout)(windowSize, state.tabBarMode, state.sidebarWidth);
    const { panes } = (0, layout_ts_1.layoutSplitTree)(tab.root, windowLayout.workspaceRect, {
        reservesTrafficLights: false,
    });
    const current = panes.find((pane) => pane.paneId === targetPaneId);
    if (!current)
        return state;
    const currentRect = current.rect;
    const currentCx = currentRect.x + currentRect.width / 2;
    const currentCy = currentRect.y + currentRect.height / 2;
    let bestId = null;
    let bestScore = Number.POSITIVE_INFINITY;
    for (const candidate of panes) {
        if (candidate.paneId === current.paneId)
            continue;
        const rect = candidate.rect;
        const cx = rect.x + rect.width / 2;
        const cy = rect.y + rect.height / 2;
        let primaryGap = -1;
        let overlap = 0;
        let orthogonal = 0;
        switch (direction) {
            case 'left': {
                const gap = currentRect.x - (rect.x + rect.width);
                if (gap < -1)
                    continue;
                overlap = intervalOverlap(currentRect.y, currentRect.y + currentRect.height, rect.y, rect.y + rect.height);
                if (overlap <= 0)
                    continue;
                primaryGap = Math.max(0, gap);
                orthogonal = Math.abs(cy - currentCy);
                break;
            }
            case 'right': {
                const gap = rect.x - (currentRect.x + currentRect.width);
                if (gap < -1)
                    continue;
                overlap = intervalOverlap(currentRect.y, currentRect.y + currentRect.height, rect.y, rect.y + rect.height);
                if (overlap <= 0)
                    continue;
                primaryGap = Math.max(0, gap);
                orthogonal = Math.abs(cy - currentCy);
                break;
            }
            case 'up': {
                const gap = currentRect.y - (rect.y + rect.height);
                if (gap < -1)
                    continue;
                overlap = intervalOverlap(currentRect.x, currentRect.x + currentRect.width, rect.x, rect.x + rect.width);
                if (overlap <= 0)
                    continue;
                primaryGap = Math.max(0, gap);
                orthogonal = Math.abs(cx - currentCx);
                break;
            }
            case 'down': {
                const gap = rect.y - (currentRect.y + currentRect.height);
                if (gap < -1)
                    continue;
                overlap = intervalOverlap(currentRect.x, currentRect.x + currentRect.width, rect.x, rect.x + rect.width);
                if (overlap <= 0)
                    continue;
                primaryGap = Math.max(0, gap);
                orthogonal = Math.abs(cx - currentCx);
                break;
            }
        }
        const score = primaryGap * 1000 + orthogonal - overlap * 0.01;
        if (score < bestScore) {
            bestScore = score;
            bestId = candidate.paneId;
        }
    }
    if (!bestId)
        return state;
    const nextRoot = (0, layout_ts_1.swapLeaves)(tab.root, targetPaneId, bestId);
    if (nextRoot === tab.root)
        return state;
    const tabs = state.tabs.map((currentTab) => currentTab.id === tab.id ? { ...currentTab, root: nextRoot } : currentTab);
    return { ...state, tabs };
}
/**
 * Pins or unpins a tab, maintaining the invariant that all pinned tabs remain
 * ordered before all unpinned tabs.
 */
function togglePinTab(state, tabId, pinned) {
    const targetTabId = tabId ?? state.activeTabId;
    const tab = findTab(state, targetTabId);
    if (!tab)
        return state;
    const currentlyPinned = tab.isPinned === true;
    const nextPinned = pinned !== undefined ? pinned : !currentlyPinned;
    const others = state.tabs.filter((current) => current.id !== targetTabId);
    const pinnedOthers = others.filter((current) => current.isPinned === true);
    const unpinnedOthers = others.filter((current) => current.isPinned !== true);
    const updatedTab = tab.isPinned === nextPinned ? tab : { ...tab, isPinned: nextPinned };
    const nextTabs = [...pinnedOthers, updatedTab, ...unpinnedOthers];
    if (currentlyPinned === nextPinned &&
        tab.isPinned !== undefined &&
        nextTabs.length === state.tabs.length &&
        nextTabs.every((entry, idx) => entry === state.tabs[idx])) {
        return state;
    }
    return { ...state, tabs: nextTabs };
}
/**
 * Clones a tab's split tree, pane URLs/metadata, and tab-scoped floating panes
 * into a new unpinned tab inserted immediately adjacent to the source tab
 * (while keeping pinned tabs ordered before unpinned tabs).
 */
function duplicateTab(state, tabId, options = {}) {
    const targetTabId = tabId ?? state.activeTabId;
    const sourceIndex = state.tabs.findIndex((current) => current.id === targetTabId);
    if (sourceIndex === -1)
        return state;
    const sourceTab = state.tabs[sourceIndex];
    const { id: newTabId, nextSeq: nextTabSeq } = allocateTabId(state.tabs, state.nextTabSeq);
    const panes = { ...state.panes };
    let nextPaneSeq = state.nextPaneSeq;
    const idMap = new Map();
    const tiledIds = (0, layout_ts_1.collectLeafIds)(sourceTab.root);
    const ownedFloating = state.floatingPanes.filter((entry) => entry.tabId === sourceTab.id && !entry.alwaysOnTop);
    const neededIds = [];
    for (const id of tiledIds) {
        if (!neededIds.includes(id))
            neededIds.push(id);
    }
    for (const fp of ownedFloating) {
        if (!neededIds.includes(fp.paneId))
            neededIds.push(fp.paneId);
    }
    const now = Date.now();
    for (const oldPaneId of neededIds) {
        const sourcePane = state.panes[oldPaneId];
        if (!sourcePane)
            continue;
        const allocated = allocatePaneId(panes, nextPaneSeq);
        nextPaneSeq = allocated.nextSeq;
        idMap.set(oldPaneId, allocated.id);
        panes[allocated.id] = makePane(allocated.id, sourcePane.url, sourcePane.title, {
            ...(sourcePane.faviconUrl !== undefined ? { faviconUrl: sourcePane.faviconUrl } : {}),
            isMuted: sourcePane.isMuted,
            isSleeping: false,
            lastActiveAt: now,
        });
    }
    let clonedRoot = remapSplitTree(sourceTab.root, idMap);
    const clonedFloating = [];
    for (const fp of ownedFloating) {
        const mappedId = idMap.get(fp.paneId);
        if (!mappedId)
            continue;
        clonedFloating.push({
            paneId: mappedId,
            tabId: newTabId,
            rect: { ...fp.rect },
            zIndex: fp.zIndex,
            alwaysOnTop: false,
        });
    }
    if (!clonedRoot && clonedFloating.length === 0) {
        const allocated = allocatePaneId(panes, nextPaneSeq);
        nextPaneSeq = allocated.nextSeq;
        panes[allocated.id] = makePane(allocated.id, 'about:blank', sourceTab.title || 'New Tab', {
            lastActiveAt: now,
        });
        clonedRoot = makeSplitLeaf(allocated.id);
    }
    const mappedActive = idMap.get(sourceTab.activePaneId);
    const clonedTiledIds = (0, layout_ts_1.collectLeafIds)(clonedRoot);
    const clonedFloatingIds = clonedFloating.map((entry) => entry.paneId);
    const clonedValidIds = new Set([...clonedTiledIds, ...clonedFloatingIds]);
    const remappedFocusOrder = prunePaneFocusOrder(sourceTab.paneFocusOrder
        ?.map((oldId) => idMap.get(oldId))
        .filter((id) => Boolean(id)), clonedValidIds);
    const clonedActivePaneId = (mappedActive && panes[mappedActive] ? mappedActive : undefined) ??
        pickNextActivePane({ paneFocusOrder: remappedFocusOrder }, clonedTiledIds, clonedFloatingIds) ??
        '';
    const clonedFocusOrder = recordPaneFocus(remappedFocusOrder, clonedActivePaneId);
    const floatingPanes = clonedFloating.length > 0
        ? normalizeFloatingZOrder([...state.floatingPanes, ...clonedFloating], clonedFloating.some((entry) => entry.paneId === clonedActivePaneId)
            ? clonedActivePaneId
            : undefined)
        : state.floatingPanes;
    const newTabBase = {
        id: newTabId,
        title: sourceTab.title,
        ...(sourceTab.customTitle !== undefined ? { customTitle: sourceTab.customTitle } : {}),
        group: sourceTab.group,
        ...(sourceTab.faviconUrl !== undefined ? { faviconUrl: sourceTab.faviconUrl } : {}),
        root: clonedRoot,
        activePaneId: clonedActivePaneId,
        paneFocusOrder: clonedFocusOrder,
        isPinned: false,
    };
    const newTab = syncTabTitle(newTabBase, panes, floatingPanes);
    const pinnedCount = state.tabs.filter((current) => current.isPinned === true).length;
    const insertIndex = Math.max(sourceIndex + 1, pinnedCount);
    const tabs = [
        ...state.tabs.slice(0, insertIndex),
        newTab,
        ...state.tabs.slice(insertIndex),
    ];
    const activate = options.activate !== false;
    return {
        ...state,
        tabs,
        panes,
        floatingPanes,
        nextTabSeq,
        nextPaneSeq,
        activeTabId: activate ? newTabId : state.activeTabId,
        activePaneId: activate ? clonedActivePaneId : state.activePaneId,
        zoomedPaneId: activate ? null : (state.zoomedPaneId ?? null),
    };
}
/**
 * Splits `paneId` (defaulting to the active pane) with a duplicate of its URL
 * and metadata (`title`, `faviconUrl`, `isMuted`).
 */
function duplicatePane(state, paneId, direction = 'horizontal') {
    const targetPaneId = paneId ?? state.activePaneId;
    const sourcePane = state.panes[targetPaneId];
    if (!sourcePane)
        return state;
    const beforeIds = new Set(Object.keys(state.panes));
    const splitState = splitPane(state, targetPaneId, direction, sourcePane.url);
    if (splitState === state)
        return state;
    const newPaneId = Object.keys(splitState.panes).find((id) => !beforeIds.has(id));
    if (!newPaneId)
        return splitState;
    const created = splitState.panes[newPaneId];
    if (!created)
        return splitState;
    const nextPane = {
        ...created,
        title: sourcePane.title,
        ...(sourcePane.faviconUrl !== undefined ? { faviconUrl: sourcePane.faviconUrl } : {}),
        isMuted: sourcePane.isMuted,
    };
    const nextPanes = { ...splitState.panes, [newPaneId]: nextPane };
    return {
        ...splitState,
        tabs: syncAllTabTitles(splitState.tabs, nextPanes, splitState.floatingPanes),
        panes: nextPanes,
    };
}
/**
 * Marks a pane sleeping or awake cleanly. Sleeping records `sleptAt`; waking
 * clears `sleptAt` and updates `lastActiveAt`.
 */
function setPaneSleeping(state, paneId, sleeping, now = Date.now()) {
    const pane = state.panes[paneId];
    if (!pane)
        return state;
    const timestamp = Number.isFinite(now) ? now : Date.now();
    if (sleeping) {
        if (pane.isSleeping === true && pane.sleptAt !== undefined)
            return state;
        const nextPane = {
            ...pane,
            isSleeping: true,
            sleptAt: timestamp,
            lastActiveAt: pane.lastActiveAt ?? timestamp,
        };
        return { ...state, panes: { ...state.panes, [paneId]: nextPane } };
    }
    if (pane.isSleeping !== true && pane.sleptAt === undefined)
        return state;
    const nextPane = {
        ...pane,
        isSleeping: false,
        lastActiveAt: timestamp,
    };
    delete nextPane.sleptAt;
    return { ...state, panes: { ...state.panes, [paneId]: nextPane } };
}
/**
 * Updates `lastActiveAt` for `paneId` and clears any sleeping state.
 */
function touchPaneActivity(state, paneId, now = Date.now()) {
    const panes = wakePaneInMap(state.panes, paneId, now);
    if (panes === state.panes)
        return state;
    return { ...state, panes };
}
function setCommandBarOpen(state, open) {
    if (Boolean(state.commandBarOpen) === open && state.commandBarOpen !== undefined) {
        return state;
    }
    return { ...state, commandBarOpen: open };
}
function intervalOverlap(aStart, aEnd, bStart, bEnd) {
    return Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
}
function normalizeFocusDirection(direction) {
    if (direction === 'up')
        return 'top';
    if (direction === 'down')
        return 'bottom';
    return direction;
}
/**
 * Moves focus to the closest and most overlapping pane in `direction` within
 * the active tab using exact edge-to-edge geometry:
 *
 * 1. Zoomed pane guard: no-op if a tiled pane is zoomed (siblings are hidden).
 * 2. In-direction filter: strictly in the requested direction along the primary
 *    axis (edge-to-edge for tiled panes; center + non-behind for floating panes).
 * 3. Positive perpendicular overlap strictly preferred over non-overlapping.
 * 4. Closest primary-axis edge gap first (grouping candidates within 2px).
 * 5. Largest perpendicular overlap length among closest candidates (within 1px).
 * 6. Tie-breakers: most recently focused (`tab.paneFocusOrder`), smallest
 *    perpendicular center distance, exact gap/overlap, then deterministic order.
 */
function focusPaneInDirection(state, direction, windowSize = layout_ts_1.DEFAULT_WINDOW_SIZE, now = Date.now()) {
    const tab = findTab(state, state.activeTabId);
    if (!tab)
        return state;
    if (state.zoomedPaneId && (0, layout_ts_1.containsPane)(tab.root, state.zoomedPaneId)) {
        return state;
    }
    const dir = normalizeFocusDirection(direction);
    const windowLayout = (0, layout_ts_1.computeWindowLayout)(windowSize, state.tabBarMode, state.sidebarWidth);
    const { panes: tiledPanes } = (0, layout_ts_1.layoutSplitTree)(tab.root, windowLayout.workspaceRect, {
        reservesTrafficLights: false,
    });
    const visibleFloating = state.floatingPanes.filter((entry) => isFloatingVisibleInTab(entry, tab.id) && Boolean(state.panes[entry.paneId]));
    const activeFloating = visibleFloating.find((entry) => entry.paneId === state.activePaneId) ?? null;
    let currentId;
    let currentRect;
    let candidateEntries;
    const isFloatingSource = activeFloating !== null;
    if (activeFloating) {
        currentId = activeFloating.paneId;
        currentRect = (0, layout_ts_1.clampFloatingRect)(activeFloating.rect, windowLayout.workspaceRect);
        candidateEntries = [
            ...tiledPanes.map((pane) => ({ paneId: pane.paneId, rect: pane.rect })),
            ...visibleFloating
                .filter((entry) => entry.paneId !== activeFloating.paneId)
                .map((entry) => ({
                paneId: entry.paneId,
                rect: (0, layout_ts_1.clampFloatingRect)(entry.rect, windowLayout.workspaceRect),
            })),
        ];
    }
    else {
        currentId = (0, layout_ts_1.containsPane)(tab.root, state.activePaneId)
            ? state.activePaneId
            : tab.activePaneId;
        const current = tiledPanes.find((pane) => pane.paneId === currentId);
        if (!current || tiledPanes.length <= 1)
            return state;
        currentRect = current.rect;
        candidateEntries = tiledPanes
            .filter((pane) => pane.paneId !== current.paneId)
            .map((pane) => ({ paneId: pane.paneId, rect: pane.rect }));
    }
    if (candidateEntries.length === 0)
        return state;
    const currentCx = currentRect.x + currentRect.width / 2;
    const currentCy = currentRect.y + currentRect.height / 2;
    const mruIndex = new Map();
    if (tab.paneFocusOrder) {
        for (let i = 0; i < tab.paneFocusOrder.length; i += 1) {
            const id = tab.paneFocusOrder[i];
            if (!mruIndex.has(id))
                mruIndex.set(id, i);
        }
    }
    const EDGE_EPSILON_PX = 1;
    const GAP_TOLERANCE_PX = 2;
    const OVERLAP_TOLERANCE_PX = 1;
    const candidates = [];
    for (let orderIndex = 0; orderIndex < candidateEntries.length; orderIndex += 1) {
        const entry = candidateEntries[orderIndex];
        if (entry.paneId === currentId)
            continue;
        const rect = entry.rect;
        const cx = rect.x + rect.width / 2;
        const cy = rect.y + rect.height / 2;
        let rawGap = 0;
        if (!isFloatingSource) {
            switch (dir) {
                case 'left':
                    rawGap = currentRect.x - (rect.x + rect.width);
                    break;
                case 'right':
                    rawGap = rect.x - (currentRect.x + currentRect.width);
                    break;
                case 'top':
                    rawGap = currentRect.y - (rect.y + rect.height);
                    break;
                case 'bottom':
                    rawGap = rect.y - (currentRect.y + currentRect.height);
                    break;
            }
            if (rawGap < -EDGE_EPSILON_PX)
                continue;
        }
        else {
            let forward = false;
            switch (dir) {
                case 'left':
                    forward =
                        cx < currentCx - 0.5 &&
                            rect.x < currentRect.x - 0.5 &&
                            rect.x + rect.width <= currentRect.x + currentRect.width + EDGE_EPSILON_PX;
                    rawGap = currentRect.x - (rect.x + rect.width);
                    break;
                case 'right':
                    forward =
                        cx > currentCx + 0.5 &&
                            rect.x + rect.width > currentRect.x + currentRect.width + 0.5 &&
                            rect.x >= currentRect.x - EDGE_EPSILON_PX;
                    rawGap = rect.x - (currentRect.x + currentRect.width);
                    break;
                case 'top':
                    forward =
                        cy < currentCy - 0.5 &&
                            rect.y < currentRect.y - 0.5 &&
                            rect.y + rect.height <= currentRect.y + currentRect.height + EDGE_EPSILON_PX;
                    rawGap = currentRect.y - (rect.y + rect.height);
                    break;
                case 'bottom':
                    forward =
                        cy > currentCy + 0.5 &&
                            rect.y + rect.height > currentRect.y + currentRect.height + 0.5 &&
                            rect.y >= currentRect.y - EDGE_EPSILON_PX;
                    rawGap = rect.y - (currentRect.y + currentRect.height);
                    break;
            }
            if (!forward)
                continue;
        }
        const isHorizontal = dir === 'left' || dir === 'right';
        const overlap = isHorizontal
            ? intervalOverlap(currentRect.y, currentRect.y + currentRect.height, rect.y, rect.y + rect.height)
            : intervalOverlap(currentRect.x, currentRect.x + currentRect.width, rect.x, rect.x + rect.width);
        const perpCenterDist = isHorizontal
            ? Math.abs(cy - currentCy)
            : Math.abs(cx - currentCx);
        candidates.push({
            paneId: entry.paneId,
            primaryGap: Math.max(0, rawGap),
            overlap,
            perpCenterDist,
            mruRank: mruIndex.get(entry.paneId) ?? Number.POSITIVE_INFINITY,
            orderIndex,
        });
    }
    if (candidates.length === 0)
        return state;
    const overlapping = candidates.filter((candidate) => candidate.overlap > 0);
    const pool = overlapping.length > 0 ? overlapping : candidates;
    let minGap = Number.POSITIVE_INFINITY;
    for (const candidate of pool) {
        if (candidate.primaryGap < minGap)
            minGap = candidate.primaryGap;
    }
    const closest = pool.filter((candidate) => candidate.primaryGap <= minGap + GAP_TOLERANCE_PX);
    let maxOverlap = -1;
    for (const candidate of closest) {
        if (candidate.overlap > maxOverlap)
            maxOverlap = candidate.overlap;
    }
    const bestOverlap = closest.filter((candidate) => candidate.overlap >= maxOverlap - OVERLAP_TOLERANCE_PX);
    bestOverlap.sort((a, b) => {
        if (overlapping.length > 0) {
            if (a.mruRank !== b.mruRank)
                return a.mruRank < b.mruRank ? -1 : 1;
            if (Math.abs(a.perpCenterDist - b.perpCenterDist) > 1e-6) {
                return a.perpCenterDist - b.perpCenterDist;
            }
        }
        else {
            if (Math.abs(a.perpCenterDist - b.perpCenterDist) > 1e-6) {
                return a.perpCenterDist - b.perpCenterDist;
            }
            if (a.mruRank !== b.mruRank)
                return a.mruRank < b.mruRank ? -1 : 1;
        }
        if (Math.abs(a.primaryGap - b.primaryGap) > 1e-6) {
            return a.primaryGap - b.primaryGap;
        }
        if (Math.abs(a.overlap - b.overlap) > 1e-6) {
            return b.overlap - a.overlap;
        }
        return a.orderIndex - b.orderIndex;
    });
    const winner = bestOverlap[0];
    return winner ? focusPane(state, winner.paneId, now) : state;
}
function updatePaneMeta(state, paneId, patch) {
    const pane = state.panes[paneId];
    if (!pane)
        return state;
    const next = { ...pane };
    let changed = false;
    if (patch.url !== undefined && patch.url !== pane.url) {
        next.url = patch.url;
        changed = true;
    }
    if (patch.title !== undefined && patch.title !== pane.title) {
        next.title = patch.title;
        changed = true;
    }
    if (patch.isLoading !== undefined && patch.isLoading !== pane.isLoading) {
        next.isLoading = patch.isLoading;
        changed = true;
    }
    if (patch.canGoBack !== undefined && patch.canGoBack !== pane.canGoBack) {
        next.canGoBack = patch.canGoBack;
        changed = true;
    }
    if (patch.canGoForward !== undefined && patch.canGoForward !== pane.canGoForward) {
        next.canGoForward = patch.canGoForward;
        changed = true;
    }
    if (patch.isAudible !== undefined && patch.isAudible !== pane.isAudible) {
        next.isAudible = patch.isAudible;
        changed = true;
    }
    if (patch.isMuted !== undefined && patch.isMuted !== pane.isMuted) {
        next.isMuted = patch.isMuted;
        changed = true;
    }
    if (patch.faviconUrl !== undefined) {
        if (patch.faviconUrl === null) {
            if (pane.faviconUrl !== undefined) {
                delete next.faviconUrl;
                changed = true;
            }
        }
        else if (pane.faviconUrl !== patch.faviconUrl) {
            next.faviconUrl = patch.faviconUrl;
            changed = true;
        }
    }
    const nextPanes = changed ? { ...state.panes, [paneId]: next } : state.panes;
    const nextTabs = syncAllTabTitles(state.tabs, nextPanes, state.floatingPanes);
    if (!changed && nextTabs === state.tabs)
        return state;
    return { ...state, tabs: nextTabs, panes: nextPanes };
}
/**
 * Resizes the split gutter at `splitPath` by `deltaPx` (positive moves it
 * right/down), modifying only the two immediate neighboring children while
 * preserving their combined weight and clamping to each subtree's minimum size.
 */
function resizeGutter(state, splitPath, deltaPx, windowSize = layout_ts_1.DEFAULT_WINDOW_SIZE) {
    if (!Number.isFinite(deltaPx) || deltaPx === 0)
        return state;
    const tab = findTab(state, state.activeTabId);
    if (!tab)
        return state;
    const windowLayout = (0, layout_ts_1.computeWindowLayout)(windowSize, state.tabBarMode, state.sidebarWidth);
    const target = (0, layout_ts_1.findSplitAtPath)(tab.root, splitPath, windowLayout.workspaceRect);
    if (!target)
        return state;
    const { node, rect, gutterIndex } = target;
    const count = node.children.length;
    if (gutterIndex < 0 || gutterIndex >= count - 1)
        return state;
    const axis = node.direction;
    const containerExtent = axis === 'horizontal' ? rect.width : rect.height;
    const available = containerExtent - (count - 1) * layout_ts_1.GUTTER_SIZE;
    if (available <= 0)
        return state;
    const normWeights = (0, layout_ts_1.normalizeWeights)(node.weights, count);
    const leftWeight = normWeights[gutterIndex];
    const rightWeight = normWeights[gutterIndex + 1];
    const pairSum = leftWeight + rightWeight;
    const minLeft = (0, layout_ts_1.minimumExtent)(node.children[gutterIndex], axis);
    const minRight = (0, layout_ts_1.minimumExtent)(node.children[gutterIndex + 1], axis);
    if (minLeft + minRight > pairSum * available + 1e-9)
        return state;
    const minLeftWeight = minLeft / available;
    const maxLeftWeight = pairSum - minRight / available;
    if (minLeftWeight > maxLeftWeight + 1e-9)
        return state;
    const clampedLeft = Math.min(maxLeftWeight, Math.max(minLeftWeight, leftWeight + deltaPx / available));
    const clampedRight = pairSum - clampedLeft;
    if (!Number.isFinite(clampedLeft) || !Number.isFinite(clampedRight))
        return state;
    if (Math.abs(clampedLeft - leftWeight) < 1e-12)
        return state;
    const nextWeights = [...normWeights];
    nextWeights[gutterIndex] = clampedLeft;
    nextWeights[gutterIndex + 1] = clampedRight;
    const root = (0, layout_ts_1.updateSplitWeightsAtPath)(tab.root, splitPath, nextWeights);
    if (!root)
        return state;
    const tabs = state.tabs.map((current) => current.id === tab.id ? { ...current, root } : current);
    return { ...state, tabs };
}
function requestUrlFocus(state) {
    return { ...state, urlFocusRequestId: (state.urlFocusRequestId ?? 0) + 1 };
}
function clearUrlFocusRequest(state) {
    if (state.urlFocusRequestId === undefined)
        return state;
    const next = { ...state };
    delete next.urlFocusRequestId;
    return next;
}
/** Builds the render-ready snapshot of the active tab and window chrome. */
function computeWorkspaceSnapshot(state, windowSize, windowFocused) {
    const windowLayout = (0, layout_ts_1.computeWindowLayout)(windowSize, state.tabBarMode, state.sidebarWidth);
    const activeTab = findTab(state, state.activeTabId);
    const activePaneId = state.activePaneId;
    const effectiveZoomedPaneId = activeTab && state.zoomedPaneId && (0, layout_ts_1.containsPane)(activeTab.root, state.zoomedPaneId)
        ? state.zoomedPaneId
        : null;
    const tabLayout = activeTab
        ? (0, layout_ts_1.layoutSplitTree)(activeTab.root, windowLayout.workspaceRect, {
            reservesTrafficLights: state.tabBarMode === 'hidden',
            zoomedPaneId: effectiveZoomedPaneId,
        })
        : { panes: [], gutters: [] };
    const panes = [];
    for (const geometry of tabLayout.panes) {
        const meta = state.panes[geometry.paneId];
        if (!meta)
            continue;
        const isSleeping = meta.isSleeping === true;
        const snapshot = {
            id: meta.id,
            url: meta.url,
            title: meta.title,
            ...(meta.faviconUrl !== undefined ? { faviconUrl: meta.faviconUrl } : {}),
            isLoading: meta.isLoading,
            canGoBack: meta.canGoBack,
            canGoForward: meta.canGoForward,
            isAudible: meta.isAudible,
            isMuted: meta.isMuted,
            isSleeping,
            ...(isSleeping && meta.sleptAt !== undefined ? { sleptAt: meta.sleptAt } : {}),
            lastActiveAt: meta.lastActiveAt ?? 0,
            isActive: geometry.paneId === activePaneId,
            rect: geometry.rect,
            headerRect: geometry.headerRect,
            contentRect: geometry.contentRect,
            reservesTrafficLights: geometry.reservesTrafficLights,
        };
        panes.push(snapshot);
    }
    const floatingPanes = [...state.floatingPanes]
        .filter((entry) => isFloatingVisibleInTab(entry, state.activeTabId))
        .sort((a, b) => a.zIndex - b.zIndex)
        .flatMap((entry) => {
        const meta = state.panes[entry.paneId];
        if (!meta)
            return [];
        const clamped = (0, layout_ts_1.clampFloatingRect)(entry.rect, windowLayout.workspaceRect);
        const geometry = (0, layout_ts_1.computeFloatingPaneGeometry)(clamped);
        const isActive = entry.paneId === activePaneId;
        const isSleeping = meta.isSleeping === true;
        const snapshot = {
            id: meta.id,
            url: meta.url,
            title: meta.title,
            ...(meta.faviconUrl !== undefined ? { faviconUrl: meta.faviconUrl } : {}),
            isLoading: meta.isLoading,
            canGoBack: meta.canGoBack,
            canGoForward: meta.canGoForward,
            isAudible: meta.isAudible,
            isMuted: meta.isMuted,
            isSleeping,
            ...(isSleeping && meta.sleptAt !== undefined ? { sleptAt: meta.sleptAt } : {}),
            lastActiveAt: meta.lastActiveAt ?? 0,
            isActive,
            focused: isActive,
            canClose: true,
            rect: geometry.rect,
            headerRect: geometry.headerRect,
            contentRect: geometry.contentRect,
            reservesTrafficLights: false,
            isFloating: true,
            zIndex: entry.zIndex,
            alwaysOnTop: entry.alwaysOnTop,
        };
        return [snapshot];
    });
    const tabs = state.tabs.map((tab) => {
        const tiledIds = (0, layout_ts_1.collectLeafIds)(tab.root);
        const floatingIds = state.floatingPanes
            .filter((entry) => entry.tabId === tab.id)
            .map((entry) => entry.paneId);
        const paneIds = [...tiledIds, ...floatingIds];
        const activePane = state.panes[tab.activePaneId];
        const faviconUrl = tab.faviconUrl ?? activePane?.faviconUrl;
        const effectiveTitle = deriveTabTitle(tab, state.panes, state.floatingPanes);
        const hasCustomTitle = typeof tab.customTitle === 'string' && tab.customTitle.trim().length > 0;
        const sleepingPaneCount = paneIds.reduce((count, paneId) => count + (state.panes[paneId]?.isSleeping === true ? 1 : 0), 0);
        return {
            id: tab.id,
            title: effectiveTitle,
            ...(hasCustomTitle ? { hasCustomTitle: true } : {}),
            group: tab.group,
            ...(faviconUrl !== undefined ? { faviconUrl } : {}),
            paneCount: paneIds.length,
            isActive: tab.id === state.activeTabId,
            isAudible: paneIds.some((paneId) => state.panes[paneId]?.isAudible === true),
            isPinned: tab.isPinned === true,
            ...(sleepingPaneCount > 0 ? { sleepingPaneCount } : {}),
        };
    });
    const currentGroups = groupsOf(state);
    const tabCountByGroup = new Map();
    for (const tab of state.tabs) {
        tabCountByGroup.set(tab.group, (tabCountByGroup.get(tab.group) ?? 0) + 1);
    }
    const groups = currentGroups.map((group) => ({
        id: group.id,
        name: group.name,
        collapsed: group.collapsed,
        tabCount: tabCountByGroup.get(group.id) ?? 0,
    }));
    const snapshot = {
        tabBarMode: state.tabBarMode,
        sidebarWidth: windowLayout.sidebarWidth,
        paneHeaderAutoHide: state.paneHeaderAutoHide !== false,
        windowFocused,
        windowSize: { width: windowSize.width, height: windowSize.height },
        workspaceRect: windowLayout.workspaceRect,
        topBarRect: windowLayout.topBarRect,
        sidebarRect: windowLayout.sidebarRect,
        activeTabId: state.activeTabId,
        groups,
        tabGroups: groups,
        tabs,
        panes,
        floatingPanes,
        gutters: tabLayout.gutters,
        activePaneId,
        zoomedPaneId: effectiveZoomedPaneId,
        canReopenClosed: closedHistoryOf(state).length > 0,
    };
    if (state.urlFocusRequestId !== undefined) {
        snapshot.urlFocusRequestId = state.urlFocusRequestId;
    }
    if (state.commandBarOpen !== undefined) {
        snapshot.commandBarOpen = state.commandBarOpen;
    }
    return snapshot;
}
/**
 * Builds the drag & docking overlay snapshot for the active tab. Returns null
 * when no drag session is provided or the dragged pane is not in the active
 * tab's layout.
 */
function computeDragOverlaySnapshot(state, windowSize, _windowFocused, drag) {
    if (!drag)
        return null;
    const activeTab = findTab(state, state.activeTabId);
    if (!activeTab)
        return null;
    const windowLayout = (0, layout_ts_1.computeWindowLayout)(windowSize, state.tabBarMode, state.sidebarWidth);
    const tabLayout = (0, layout_ts_1.layoutSplitTree)(activeTab.root, windowLayout.workspaceRect, {
        reservesTrafficLights: state.tabBarMode === 'hidden',
    });
    const draggedGeometry = tabLayout.panes.find((pane) => pane.paneId === drag.draggedPaneId);
    const draggedFloating = findFloatingPane(state, drag.draggedPaneId);
    const floatingVisible = draggedFloating !== null && isFloatingVisibleInTab(draggedFloating, activeTab.id);
    const draggedPane = state.panes[drag.draggedPaneId];
    if (!draggedPane || (!draggedGeometry && !floatingVisible))
        return null;
    const isFloatingDrag = !draggedGeometry && floatingVisible && draggedFloating !== null;
    const sourceRect = draggedGeometry
        ? draggedGeometry.rect
        : (0, layout_ts_1.clampFloatingRect)(draggedFloating.rect, windowLayout.workspaceRect);
    const paneTitles = {};
    for (const paneId of (0, layout_ts_1.collectLeafIds)(activeTab.root)) {
        paneTitles[paneId] = state.panes[paneId]?.title ?? 'Pane';
    }
    const shiftPressed = drag.shiftPressed === true;
    const altPressed = drag.altPressed === true;
    const resolution = (0, docking_ts_1.resolveDocking)({
        workspaceRect: windowLayout.workspaceRect,
        panes: tabLayout.panes,
        root: activeTab.root,
        draggedPaneId: drag.draggedPaneId,
        pointer: drag.pointer,
        shiftPressed,
        altPressed,
        isFloatingDrag,
        ...(isFloatingDrag ? { draggedRect: sourceRect } : {}),
        paneTitles,
    });
    const overlay = {
        active: true,
        draggedPaneId: drag.draggedPaneId,
        draggedTitle: draggedPane.title.trim() || 'Untitled',
        ...(draggedPane.faviconUrl !== undefined
            ? { draggedFaviconUrl: draggedPane.faviconUrl }
            : {}),
        sourceRect,
        sourceReflowLabel: resolution.sourceReflowLabel,
        pointer: { x: drag.pointer.x, y: drag.pointer.y },
        hoveredPaneId: resolution.hoveredPaneId,
        targets: resolution.targets,
        activeDrop: resolution.activeDrop,
        shiftPressed,
        ...(altPressed ? { altPressed: true } : {}),
    };
    return overlay;
}
/**
 * Builds the drag & docking overlay snapshot for an active link drag (in-app
 * or external). Returns null if a non-empty URL fails strict `http:`/`https:`
 * validation or if an empty URL is passed for a non-external drag.
 */
function computeLinkDragOverlaySnapshot(state, windowSize, _windowFocused, drag) {
    if (!drag)
        return null;
    const rawUrl = typeof drag.url === 'string' ? drag.url.trim() : '';
    let sanitizedUrl = '';
    if (rawUrl) {
        const validated = (0, docking_ts_1.sanitizeHttpUrl)(rawUrl);
        if (!validated)
            return null;
        sanitizedUrl = validated;
    }
    else if (drag.isExternal !== true) {
        return null;
    }
    const activeTab = findTab(state, state.activeTabId);
    if (!activeTab)
        return null;
    const windowLayout = (0, layout_ts_1.computeWindowLayout)(windowSize, state.tabBarMode, state.sidebarWidth);
    const tabLayout = (0, layout_ts_1.layoutSplitTree)(activeTab.root, windowLayout.workspaceRect, {
        reservesTrafficLights: state.tabBarMode === 'hidden',
    });
    const tabBarRect = state.tabBarMode === 'top'
        ? windowLayout.topBarRect
        : state.tabBarMode === 'side'
            ? windowLayout.sidebarRect
            : null;
    const sourcePaneId = drag.sourcePaneId ?? null;
    const sourceGeometry = sourcePaneId
        ? tabLayout.panes.find((pane) => pane.paneId === sourcePaneId) ?? null
        : null;
    const sourceFloating = sourcePaneId ? findFloatingPane(state, sourcePaneId) : null;
    const sourceRect = sourceGeometry
        ? sourceGeometry.rect
        : sourceFloating
            ? (0, layout_ts_1.clampFloatingRect)(sourceFloating.rect, windowLayout.workspaceRect)
            : { x: 0, y: 0, width: 0, height: 0 };
    const altPressed = drag.altPressed === true;
    const resolution = (0, docking_ts_1.resolveLinkDocking)({
        workspaceRect: windowLayout.workspaceRect,
        tabBarRect,
        panes: tabLayout.panes,
        root: activeTab.root,
        pointer: drag.pointer,
        sourcePaneId,
        altPressed,
    });
    const draggedTitle = sanitizedUrl
        ? (0, docking_ts_1.linkTitleFallback)(sanitizedUrl, drag.title)
        : drag.title?.trim() || 'External link';
    return {
        active: true,
        dragKind: 'link',
        draggedPaneId: sourcePaneId ?? '',
        draggedTitle,
        draggedUrl: sanitizedUrl,
        sourcePaneId,
        sourceRect,
        sourceReflowLabel: '',
        pointer: { x: drag.pointer.x, y: drag.pointer.y },
        hoveredPaneId: resolution.hoveredPaneId,
        targets: resolution.targets,
        activeDrop: resolution.activeDrop,
        shiftPressed: false,
        ...(altPressed ? { altPressed: true } : {}),
    };
}
/** Aggregate object for consumers that prefer a single engine namespace. */
exports.WorkspaceEngine = {
    createInitial: createInitialWorkspace,
    createTab,
    renameTab,
    selectTab,
    getVisibleTabOrder,
    cycleTab,
    selectTabByIndex,
    closeTab,
    createGroup,
    renameGroup,
    deleteGroup,
    reorderGroups,
    setTabGroup,
    toggleGroupCollapsed,
    setPaneHeaderAutoHide,
    togglePaneHeaderAutoHide,
    setTabBarMode,
    toggleTabBar,
    toggleTabBarOrientation,
    resizeSidebar,
    splitPane,
    closePane,
    reopenLastClosed,
    focusPane,
    focusFloatingPane,
    focusPaneInDirection,
    floatPane,
    dockFloatingPane,
    moveFloatingPane,
    resizeFloatingPane,
    setFloatingPaneAlwaysOnTop,
    applyWorkspaceDrop,
    createFloatingPaneWithUrl,
    applyWorkspaceLinkDrop,
    updatePaneMeta,
    resizeGutter,
    toggleZoomPane,
    equalizeSplits,
    rotateSplit,
    swapPaneDirection,
    togglePinTab,
    duplicateTab,
    duplicatePane,
    setPaneSleeping,
    touchPaneActivity,
    requestUrlFocus,
    clearUrlFocusRequest,
    setCommandBarOpen,
    computeWorkspaceSnapshot,
    computeDragOverlaySnapshot,
    computeLinkDragOverlaySnapshot,
};
