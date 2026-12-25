/**
 * Pure/immutable workspace state model and snapshot builders.
 */
import type {
  ActiveDrop,
  DockDirection,
  DragOverlaySnapshot,
  FloatingPaneSnapshot,
  FloatingPaneState,
  GutterSnapshot,
  PaneMetaPatch,
  PaneSnapshot,
  PaneState,
  Point,
  Rect,
  Size,
  SplitDirection,
  SplitTreeNode,
  TabBarMode,
  TabGroup,
  TabState,
  TabSummary,
  VisibleTabBarMode,
  WorkspaceSnapshot,
  WorkspaceState,
} from './types.ts';
import {
  DEFAULT_WINDOW_SIZE,
  GUTTER_SIZE,
  clampFloatingRect,
  clampSidebarWidth,
  collectLeafIds,
  computeFloatingPaneGeometry,
  computeWindowLayout,
  containsPane,
  countLeaves,
  defaultFloatingPaneRect,
  findSplitAtPath,
  layoutSplitTree,
  minimumExtent,
  removeLeaf,
  replaceLeaf,
  updateSplitRatioAtPath,
} from './layout.ts';
import { applyDrop, resolveDocking } from './docking.ts';

export interface CreateTabOptions {
  url?: string;
  title?: string;
  group?: TabGroup;
  /** Defaults to true. */
  activate?: boolean;
}

export interface DragInput {
  draggedPaneId: string;
  pointer: Point;
  shiftPressed?: boolean;
  /** True while Option (⌥) is held to detach a dragged pane into a floating island. */
  altPressed?: boolean;
}

function findTab(state: WorkspaceState, tabId: string): TabState | null {
  return state.tabs.find((tab) => tab.id === tabId) ?? null;
}

function findTabByPane(state: WorkspaceState, paneId: string): TabState | null {
  for (const tab of state.tabs) {
    if (containsPane(tab.root, paneId)) return tab;
  }
  return null;
}

function findFloatingPane(state: WorkspaceState, paneId: string): FloatingPaneState | null {
  return state.floatingPanes.find((entry) => entry.paneId === paneId) ?? null;
}

function isFloatingVisibleInTab(entry: FloatingPaneState, tabId: string): boolean {
  return entry.tabId === tabId || entry.alwaysOnTop;
}

function rectsEqual(a: Rect, b: Rect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/**
 * Normalizes floating pane z-indices into strictly increasing positive integers
 * while preserving the two-layer stacking invariant: all regular floating panes
 * sit strictly below all `alwaysOnTop` floating panes.
 *
 * If `raisePaneId` is provided, that pane is moved to the top of its layer.
 */
function normalizeFloatingZOrder(
  floatingPanes: readonly FloatingPaneState[],
  raisePaneId?: string,
): FloatingPaneState[] {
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
      if (raised) regular.push(raised);
    } else {
      const pinIdx = pinned.findIndex((entry) => entry.paneId === raisePaneId);
      if (pinIdx !== -1) {
        const [raised] = pinned.splice(pinIdx, 1);
        if (raised) pinned.push(raised);
      }
    }
  }

  const ordered = [...regular, ...pinned];
  return ordered.map((entry, index) => {
    const zIndex = index + 1;
    return entry.zIndex === zIndex ? entry : { ...entry, zIndex };
  });
}

function makePane(
  id: string,
  url: string,
  title: string,
  overrides: Partial<Omit<PaneState, 'id' | 'url' | 'title'>> = {},
): PaneState {
  return {
    id,
    url,
    title,
    isLoading: false,
    canGoBack: false,
    canGoForward: false,
    isAudible: false,
    isMuted: false,
    ...overrides,
  };
}

function makeSplitLeaf(paneId: string): SplitTreeNode {
  return { type: 'leaf', paneId };
}

/** Initial Slice 1 workspace: an active 3-pane tiled tab plus tabs in all 3 groups. */
export function createInitialWorkspace(): WorkspaceState {
  const docs = makePane(
    'pane-docs',
    'https://developer.apple.com/documentation/appkit/nssplitview',
    'NSSplitView',
  );
  const article = makePane(
    'pane-article',
    'https://en.wikipedia.org/wiki/Tiling_window_manager',
    'The Quiet Return of the Tiling Window',
  );
  const video = makePane(
    'pane-video',
    'https://www.youtube.com/watch?v=aqz-KE-bpKQ',
    'Night Harbor · S1:E4',
  );
  const pr = makePane(
    'pane-pr',
    'https://github.com/electron/electron/pulls',
    'Add n-ary split tree with floating layer',
  );
  const reading = makePane(
    'pane-reading',
    'https://en.wikipedia.org/wiki/Tiling_window_manager',
    'The Quiet Return of the Tiling Window',
  );
  const dockingNotes = makePane(
    'pane-docking',
    'https://developer.mozilla.org/en-US/docs/Web/API/Pointer_events',
    'Docking notes',
  );
  const radio = makePane(
    'pane-radio',
    'https://somafm.com/groovesalad/',
    'Lo-fi radio',
    { isAudible: true },
  );

  const tileTree: SplitTreeNode = {
    type: 'split',
    direction: 'horizontal',
    ratio: 0.565,
    first: {
      type: 'split',
      direction: 'vertical',
      ratio: 0.635,
      first: makeSplitLeaf('pane-docs'),
      second: makeSplitLeaf('pane-article'),
    },
    second: makeSplitLeaf('pane-video'),
  };

  const tabs: TabState[] = [
    {
      id: 'tab-work-split-tree',
      title: 'Split tree work',
      group: 'WORK',
      root: tileTree,
      activePaneId: 'pane-docs',
    },
    {
      id: 'tab-work-pr-review',
      title: 'PR review',
      group: 'WORK',
      root: makeSplitLeaf('pane-pr'),
      activePaneId: 'pane-pr',
    },
    {
      id: 'tab-reading-return',
      title: 'Return of Tiling',
      group: 'READING',
      root: makeSplitLeaf('pane-reading'),
      activePaneId: 'pane-reading',
    },
    {
      id: 'tab-reading-docking',
      title: 'Docking notes',
      group: 'READING',
      root: makeSplitLeaf('pane-docking'),
      activePaneId: 'pane-docking',
    },
    {
      id: 'tab-media-lofi',
      title: 'Lo-fi radio',
      group: 'MEDIA',
      root: makeSplitLeaf('pane-radio'),
      activePaneId: 'pane-radio',
    },
  ];

  return {
    tabBarMode: 'top',
    lastVisibleTabBarMode: 'top',
    sidebarWidth: 216,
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
  };
}

export function createTab(state: WorkspaceState, options: CreateTabOptions = {}): WorkspaceState {
  const tabSeq = state.nextTabSeq;
  const paneSeq = state.nextPaneSeq;
  const tabId = `tab-${tabSeq}`;
  const paneId = `pane-${paneSeq}`;
  const url = options.url ?? 'about:blank';
  const title = options.title ?? 'New Tab';
  const group = options.group ?? findTab(state, state.activeTabId)?.group ?? 'WORK';
  const pane = makePane(paneId, url, title);
  const tab: TabState = {
    id: tabId,
    title,
    group,
    root: makeSplitLeaf(paneId),
    activePaneId: paneId,
  };
  const hasActiveTab = findTab(state, state.activeTabId) !== null;
  const activate = options.activate !== false || !hasActiveTab;
  return {
    ...state,
    tabs: [...state.tabs, tab],
    panes: { ...state.panes, [paneId]: pane },
    nextTabSeq: tabSeq + 1,
    nextPaneSeq: paneSeq + 1,
    activeTabId: activate ? tabId : state.activeTabId,
    activePaneId: activate ? paneId : state.activePaneId,
  };
}

export function selectTab(state: WorkspaceState, tabId: string): WorkspaceState {
  const tab = findTab(state, tabId);
  if (!tab) return state;
  const firstLeafId = collectLeafIds(tab.root)[0] ?? '';
  const topTabFloating =
    [...state.floatingPanes]
      .filter((entry) => entry.tabId === tab.id)
      .sort((a, b) => b.zIndex - a.zIndex)[0]?.paneId ?? '';
  const storedValid =
    Boolean(tab.activePaneId) &&
    Boolean(state.panes[tab.activePaneId]) &&
    (containsPane(tab.root, tab.activePaneId) ||
      state.floatingPanes.some(
        (entry) => entry.paneId === tab.activePaneId && isFloatingVisibleInTab(entry, tab.id),
      ));
  const activePane =
    storedValid ? tab.activePaneId : firstLeafId || topTabFloating;
  if (
    state.activeTabId === tab.id &&
    state.activePaneId === activePane &&
    tab.activePaneId === activePane
  ) {
    return state;
  }
  const tabs =
    tab.activePaneId === activePane
      ? state.tabs
      : state.tabs.map((current) =>
          current.id === tab.id ? { ...current, activePaneId: activePane } : current,
        );
  return { ...state, tabs, activeTabId: tab.id, activePaneId: activePane };
}

export function closeTab(state: WorkspaceState, tabId: string): WorkspaceState {
  const index = state.tabs.findIndex((tab) => tab.id === tabId);
  if (index === -1) return state;
  const closed = state.tabs[index];
  if (!closed) return state;
  const panes: Record<string, PaneState> = { ...state.panes };
  for (const paneId of collectLeafIds(closed.root)) {
    delete panes[paneId];
  }
  const survivingFloating: FloatingPaneState[] = [];
  for (const entry of state.floatingPanes) {
    if (entry.tabId === tabId && !entry.alwaysOnTop) {
      delete panes[entry.paneId];
    } else {
      survivingFloating.push(entry);
    }
  }
  const tabs = state.tabs.filter((tab) => tab.id !== tabId);

  if (tabs.length === 0) {
    const base: WorkspaceState = {
      ...state,
      tabs: [],
      panes,
      floatingPanes: normalizeFloatingZOrder(survivingFloating),
      activeTabId: '',
      activePaneId: '',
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
        floatingPanes: created.floatingPanes.map((entry) =>
          entry.tabId === tabId ? { ...entry, tabId: created.activeTabId } : entry,
        ),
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
  const rehomedFloating = normalizeFloatingZOrder(
    survivingFloating.map((entry) =>
      entry.tabId === tabId ? { ...entry, tabId: activeTabId } : entry,
    ),
  );
  if (!panes[activePaneId]) {
    const nextTab = tabs.find((tab) => tab.id === activeTabId);
    activePaneId =
      (nextTab ? collectLeafIds(nextTab.root)[0] : undefined) ??
      rehomedFloating[rehomedFloating.length - 1]?.paneId ??
      '';
  }
  return { ...state, tabs, panes, floatingPanes: rehomedFloating, activeTabId, activePaneId };
}

export function setTabBarMode(state: WorkspaceState, mode: TabBarMode): WorkspaceState {
  if (mode !== 'hidden' && mode !== 'top' && mode !== 'side') return state;
  if (state.tabBarMode === mode) return state;
  if (mode === 'hidden') {
    return { ...state, tabBarMode: 'hidden' };
  }
  const visible: VisibleTabBarMode = mode;
  return { ...state, tabBarMode: visible, lastVisibleTabBarMode: visible };
}

/** `⌘/`: hidden ↔ last visible mode (top or side). */
export function toggleTabBar(state: WorkspaceState): WorkspaceState {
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
export function toggleTabBarOrientation(state: WorkspaceState): WorkspaceState {
  const currentVisible: VisibleTabBarMode =
    state.tabBarMode === 'hidden' ? state.lastVisibleTabBarMode : state.tabBarMode;
  const flipped: VisibleTabBarMode = currentVisible === 'top' ? 'side' : 'top';
  if (state.tabBarMode === 'hidden') {
    if (state.lastVisibleTabBarMode === flipped) return state;
    return { ...state, lastVisibleTabBarMode: flipped };
  }
  if (state.tabBarMode === flipped) return state;
  return { ...state, tabBarMode: flipped, lastVisibleTabBarMode: flipped };
}

export function resizeSidebar(state: WorkspaceState, width: number): WorkspaceState {
  const nextWidth = clampSidebarWidth(width);
  if (nextWidth === state.sidebarWidth) return state;
  return { ...state, sidebarWidth: nextWidth };
}

export function splitPane(
  state: WorkspaceState,
  paneId: string,
  direction: SplitDirection,
  initialUrl?: string,
): WorkspaceState {
  const tab = findTabByPane(state, paneId);
  if (!tab) {
    const floating = findFloatingPane(state, paneId);
    if (!floating) return state;
    const activeTab = findTab(state, state.activeTabId) ?? findTab(state, floating.tabId);
    if (!activeTab) return state;
    const newPaneId = `pane-${state.nextPaneSeq}`;
    const newPane = makePane(newPaneId, initialUrl ?? 'about:blank', 'New Tab');
    const tiledLeaves = collectLeafIds(activeTab.root);
    const targetId = tiledLeaves[tiledLeaves.length - 1];
    const nextRoot: SplitTreeNode =
      activeTab.root && targetId
        ? replaceLeaf(activeTab.root, targetId, {
            type: 'split',
            direction,
            ratio: 0.5,
            first: makeSplitLeaf(targetId),
            second: makeSplitLeaf(newPaneId),
          })
        : makeSplitLeaf(newPaneId);
    const isActiveTab = activeTab.id === state.activeTabId;
    const tabs = state.tabs.map((current) =>
      current.id === activeTab.id ? { ...current, root: nextRoot, activePaneId: newPaneId } : current,
    );
    return {
      ...state,
      tabs,
      panes: { ...state.panes, [newPaneId]: newPane },
      nextPaneSeq: state.nextPaneSeq + 1,
      activePaneId: isActiveTab ? newPaneId : state.activePaneId,
    };
  }
  const newPaneId = `pane-${state.nextPaneSeq}`;
  const newPane = makePane(newPaneId, initialUrl ?? 'about:blank', 'New Tab');
  const replacement: SplitTreeNode = {
    type: 'split',
    direction,
    ratio: 0.5,
    first: makeSplitLeaf(paneId),
    second: makeSplitLeaf(newPaneId),
  };
  const root = tab.root ? replaceLeaf(tab.root, paneId, replacement) : makeSplitLeaf(newPaneId);
  const isActiveTab = tab.id === state.activeTabId;
  const tabs = state.tabs.map((current) =>
    current.id === tab.id ? { ...current, root, activePaneId: newPaneId } : current,
  );
  return {
    ...state,
    tabs,
    panes: { ...state.panes, [newPaneId]: newPane },
    nextPaneSeq: state.nextPaneSeq + 1,
    activePaneId: isActiveTab ? newPaneId : state.activePaneId,
  };
}

export function closePane(state: WorkspaceState, paneId: string): WorkspaceState {
  if (!state.panes[paneId]) return state;
  const floating = findFloatingPane(state, paneId);
  if (floating) {
    const remainingFloating = normalizeFloatingZOrder(
      state.floatingPanes.filter((entry) => entry.paneId !== paneId),
    );
    const panes: Record<string, PaneState> = { ...state.panes };
    delete panes[paneId];
    const ownerTab = findTab(state, floating.tabId);
    const ownerHasTiled = ownerTab ? countLeaves(ownerTab.root) > 0 : false;
    const ownerHasFloating = remainingFloating.some((entry) => entry.tabId === floating.tabId);
    if (ownerTab && !ownerHasTiled && !ownerHasFloating) {
      return closeTab(
        { ...state, panes, floatingPanes: remainingFloating },
        ownerTab.id,
      );
    }
    const activeTab = findTab(state, state.activeTabId);
    const nextActivePaneId =
      state.activePaneId !== paneId
        ? state.activePaneId
        : (remainingFloating
            .filter((entry) => isFloatingVisibleInTab(entry, state.activeTabId))
            .at(-1)?.paneId ??
          (activeTab && activeTab.activePaneId !== paneId && containsPane(activeTab.root, activeTab.activePaneId)
            ? activeTab.activePaneId
            : (activeTab ? collectLeafIds(activeTab.root)[0] : undefined)) ??
          remainingFloating.at(-1)?.paneId ??
          '');
    const tabs = state.tabs.map((current) =>
      current.activePaneId === paneId
        ? {
            ...current,
            activePaneId:
              collectLeafIds(current.root)[0] ??
              remainingFloating.filter((entry) => entry.tabId === current.id).at(-1)?.paneId ??
              '',
          }
        : current,
    );
    return { ...state, tabs, panes, floatingPanes: remainingFloating, activePaneId: nextActivePaneId };
  }
  const tab = findTabByPane(state, paneId);
  if (!tab || !tab.root) return state;
  const root = removeLeaf(tab.root, paneId);
  if (root === null) {
    const tabFloating = state.floatingPanes.filter((entry) => entry.tabId === tab.id);
    if (tabFloating.length === 0) {
      return closeTab(state, tab.id);
    }
    const panes: Record<string, PaneState> = { ...state.panes };
    delete panes[paneId];
    const nextActive = tabFloating[tabFloating.length - 1]?.paneId ?? '';
    const tabs = state.tabs.map((current) =>
      current.id === tab.id ? { ...current, root: null, activePaneId: nextActive } : current,
    );
    const isActiveTab = tab.id === state.activeTabId;
    return {
      ...state,
      tabs,
      panes,
      activePaneId: isActiveTab ? nextActive : state.activePaneId,
    };
  }
  const panes: Record<string, PaneState> = { ...state.panes };
  delete panes[paneId];
  const remaining = collectLeafIds(root);
  const replacementActive =
    tab.activePaneId !== paneId && containsPane(root, tab.activePaneId)
      ? tab.activePaneId
      : (remaining[0] ?? '');
  const nextTab: TabState = { ...tab, root, activePaneId: replacementActive };
  const tabs = state.tabs.map((current) => (current.id === tab.id ? nextTab : current));
  const isActiveTab = tab.id === state.activeTabId;
  return {
    ...state,
    tabs,
    panes,
    activePaneId: isActiveTab ? replacementActive : state.activePaneId,
  };
}

/**
 * Focuses a floating pane and raises it to the top of its stacking layer
 * (regular floating panes stay below `alwaysOnTop` floating panes).
 */
export function focusFloatingPane(state: WorkspaceState, paneId: string): WorkspaceState {
  if (!state.panes[paneId]) return state;
  const floating = findFloatingPane(state, paneId);
  if (!floating) return state;
  const targetTabId =
    floating.alwaysOnTop || !findTab(state, floating.tabId) ? state.activeTabId : floating.tabId;
  const nextFloating = normalizeFloatingZOrder(state.floatingPanes, paneId);
  const zChanged = nextFloating.some(
    (entry, index) =>
      entry.paneId !== state.floatingPanes[index]?.paneId ||
      entry.zIndex !== state.floatingPanes[index]?.zIndex,
  );
  const targetTab = findTab(state, targetTabId);
  if (
    !zChanged &&
    state.activeTabId === targetTabId &&
    state.activePaneId === paneId &&
    (!targetTab || targetTab.activePaneId === paneId)
  ) {
    return state;
  }
  const tabs = state.tabs.map((current) =>
    current.id === targetTabId ? { ...current, activePaneId: paneId } : current,
  );
  return {
    ...state,
    tabs,
    floatingPanes: nextFloating,
    activeTabId: targetTabId,
    activePaneId: paneId,
  };
}

export function focusPane(state: WorkspaceState, paneId: string): WorkspaceState {
  if (!state.panes[paneId]) return state;
  if (findFloatingPane(state, paneId)) {
    return focusFloatingPane(state, paneId);
  }
  const tab = findTabByPane(state, paneId);
  if (!tab) return state;
  if (
    state.activeTabId === tab.id &&
    state.activePaneId === paneId &&
    tab.activePaneId === paneId
  ) {
    return state;
  }
  const tabs = state.tabs.map((current) =>
    current.id === tab.id ? { ...current, activePaneId: paneId } : current,
  );
  return { ...state, tabs, activeTabId: tab.id, activePaneId: paneId };
}

/**
 * Detaches a tiled pane into a floating island, collapsing its parent split
 * cleanly. Handles detaching the last tiled pane of a tab gracefully (`root: null`).
 * If `paneId` is already floating, clamps/updates its rect (when given) and raises it.
 */
export function floatPane(
  state: WorkspaceState,
  paneId: string,
  rect?: Rect,
  windowSize: Size = DEFAULT_WINDOW_SIZE,
): WorkspaceState {
  if (!state.panes[paneId]) return state;
  const windowLayout = computeWindowLayout(windowSize, state.tabBarMode, state.sidebarWidth);
  const workspaceRect = windowLayout.workspaceRect;

  const existing = findFloatingPane(state, paneId);
  if (existing) {
    const nextRect = rect ? clampFloatingRect(rect, workspaceRect) : existing.rect;
    const updatedList = state.floatingPanes.map((entry) =>
      entry.paneId === paneId && !rectsEqual(entry.rect, nextRect)
        ? { ...entry, rect: nextRect }
        : entry,
    );
    const raised = normalizeFloatingZOrder(updatedList, paneId);
    const sameRect = rectsEqual(existing.rect, nextRect);
    const sameOrder = raised.every(
      (entry, idx) =>
        entry.paneId === state.floatingPanes[idx]?.paneId &&
        entry.zIndex === state.floatingPanes[idx]?.zIndex,
    );
    if (sameRect && sameOrder && state.activePaneId === paneId) {
      return state;
    }
    return {
      ...state,
      floatingPanes: raised,
      activePaneId: paneId,
    };
  }

  const tab = findTabByPane(state, paneId);
  if (!tab || !tab.root) return state;
  const nextRoot = removeLeaf(tab.root, paneId);
  const targetRect = rect
    ? clampFloatingRect(rect, workspaceRect)
    : defaultFloatingPaneRect(workspaceRect, state.floatingPanes.length);

  const newEntry: FloatingPaneState = {
    paneId,
    tabId: tab.id,
    rect: targetRect,
    zIndex: state.floatingPanes.length + 1,
    alwaysOnTop: false,
  };
  const floatingPanes = normalizeFloatingZOrder([...state.floatingPanes, newEntry], paneId);
  const tabs = state.tabs.map((current) =>
    current.id === tab.id ? { ...current, root: nextRoot, activePaneId: paneId } : current,
  );
  return {
    ...state,
    tabs,
    floatingPanes,
    activeTabId: tab.id,
    activePaneId: paneId,
  };
}

/**
 * Re-docks a floating pane back into the tiled split tree (splitting
 * `targetPaneId` in `direction`, or inserting as root / right split of the
 * active tiled pane when omitted) and focuses it.
 */
export function dockFloatingPane(
  state: WorkspaceState,
  paneId: string,
  targetPaneId?: string,
  direction: DockDirection = 'right',
): WorkspaceState {
  const floating = findFloatingPane(state, paneId);
  if (!floating || !state.panes[paneId]) return state;

  const remainingFloating = normalizeFloatingZOrder(
    state.floatingPanes.filter((entry) => entry.paneId !== paneId),
  );

  const targetTab =
    (targetPaneId ? findTabByPane(state, targetPaneId) : null) ??
    findTab(state, state.activeTabId) ??
    findTab(state, floating.tabId);
  if (!targetTab) return state;

  let nextRoot: SplitTreeNode;
  if (!targetTab.root) {
    nextRoot = makeSplitLeaf(paneId);
  } else {
    const tiledIds = collectLeafIds(targetTab.root);
    const resolvedTarget =
      (targetPaneId && containsPane(targetTab.root, targetPaneId) ? targetPaneId : undefined) ??
      (containsPane(targetTab.root, state.activePaneId) ? state.activePaneId : undefined) ??
      (containsPane(targetTab.root, targetTab.activePaneId) ? targetTab.activePaneId : undefined) ??
      tiledIds[tiledIds.length - 1];
    if (!resolvedTarget) {
      nextRoot = makeSplitLeaf(paneId);
    } else {
      const splitDirection: SplitDirection =
        direction === 'left' || direction === 'right' ? 'horizontal' : 'vertical';
      const insertFirst = direction === 'left' || direction === 'top';
      const replacement: SplitTreeNode = {
        type: 'split',
        direction: splitDirection,
        ratio: 0.5,
        first: insertFirst ? makeSplitLeaf(paneId) : makeSplitLeaf(resolvedTarget),
        second: insertFirst ? makeSplitLeaf(resolvedTarget) : makeSplitLeaf(paneId),
      };
      nextRoot = replaceLeaf(targetTab.root, resolvedTarget, replacement);
    }
  }

  const tabs = state.tabs.map((current) =>
    current.id === targetTab.id ? { ...current, root: nextRoot, activePaneId: paneId } : current,
  );
  return {
    ...state,
    tabs,
    floatingPanes: remainingFloating,
    activeTabId: targetTab.id,
    activePaneId: paneId,
  };
}

/**
 * Moves a floating pane to `(x, y)` while clamping its bounds within the
 * workspace viewport so it cannot be dragged off-screen.
 */
export function moveFloatingPane(
  state: WorkspaceState,
  paneId: string,
  x: number,
  y: number,
  windowSize: Size = DEFAULT_WINDOW_SIZE,
): WorkspaceState {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return state;
  const floating = findFloatingPane(state, paneId);
  if (!floating) return state;
  const windowLayout = computeWindowLayout(windowSize, state.tabBarMode, state.sidebarWidth);
  const nextRect = clampFloatingRect(
    { ...floating.rect, x: Math.round(x), y: Math.round(y) },
    windowLayout.workspaceRect,
  );
  if (rectsEqual(floating.rect, nextRect)) return state;
  const floatingPanes = state.floatingPanes.map((entry) =>
    entry.paneId === paneId ? { ...entry, rect: nextRect } : entry,
  );
  return { ...state, floatingPanes };
}

/**
 * Resizes a floating pane enforcing minimum dimensions (`320×200`) and clamping
 * to the workspace viewport.
 */
export function resizeFloatingPane(
  state: WorkspaceState,
  paneId: string,
  rect: Rect,
  windowSize: Size = DEFAULT_WINDOW_SIZE,
): WorkspaceState {
  const floating = findFloatingPane(state, paneId);
  if (!floating) return state;
  const windowLayout = computeWindowLayout(windowSize, state.tabBarMode, state.sidebarWidth);
  const nextRect = clampFloatingRect(rect, windowLayout.workspaceRect);
  if (rectsEqual(floating.rect, nextRect)) return state;
  const floatingPanes = state.floatingPanes.map((entry) =>
    entry.paneId === paneId ? { ...entry, rect: nextRect } : entry,
  );
  return { ...state, floatingPanes };
}

/**
 * Toggles pinned `alwaysOnTop` status for a floating pane and maintains the
 * two-layer z-order invariant (pinned panes always stay above regular floating panes).
 */
export function setFloatingPaneAlwaysOnTop(
  state: WorkspaceState,
  paneId: string,
  alwaysOnTop: boolean,
): WorkspaceState {
  const floating = findFloatingPane(state, paneId);
  if (!floating) return state;
  if (floating.alwaysOnTop === alwaysOnTop) return state;
  const updated = state.floatingPanes.map((entry) =>
    entry.paneId === paneId
      ? {
          ...entry,
          alwaysOnTop,
          tabId: !alwaysOnTop && state.activeTabId ? state.activeTabId : entry.tabId,
        }
      : entry,
  );
  const floatingPanes = normalizeFloatingZOrder(updated, paneId);
  return { ...state, floatingPanes };
}

/**
 * Applies any resolved drop (tiled split, edge dock, swap, `⌥`-drag float-detach,
 * or floating pane dock-back) to the workspace state.
 */
export function applyWorkspaceDrop(
  state: WorkspaceState,
  draggedPaneId: string,
  activeDrop: ActiveDrop | null,
  windowSize: Size = DEFAULT_WINDOW_SIZE,
): WorkspaceState {
  if (!activeDrop || !state.panes[draggedPaneId]) return state;
  if (activeDrop.kind === 'float-detach') {
    return floatPane(state, draggedPaneId, activeDrop.previewRect, windowSize);
  }

  const activeTab = findTab(state, state.activeTabId);
  if (!activeTab) return state;

  const floating = findFloatingPane(state, draggedPaneId);
  if (floating) {
    if (activeDrop.kind === 'pane-swap' && activeDrop.targetPaneId && activeTab.root) {
      const targetPaneId = activeDrop.targetPaneId;
      if (!containsPane(activeTab.root, targetPaneId)) return state;
      const nextRoot = replaceLeaf(activeTab.root, targetPaneId, makeSplitLeaf(draggedPaneId));
      const swappedFloating = normalizeFloatingZOrder(
        state.floatingPanes.map((entry) =>
          entry.paneId === draggedPaneId
            ? { ...entry, paneId: targetPaneId, tabId: activeTab.id }
            : entry,
        ),
      );
      const tabs = state.tabs.map((current) =>
        current.id === activeTab.id
          ? { ...current, root: nextRoot, activePaneId: draggedPaneId }
          : current,
      );
      return {
        ...state,
        tabs,
        floatingPanes: swappedFloating,
        activePaneId: draggedPaneId,
      };
    }

    const nextRoot = applyDrop(activeTab.root, draggedPaneId, activeDrop, { allowExternal: true });
    if (nextRoot === activeTab.root) return state;
    const remainingFloating = normalizeFloatingZOrder(
      state.floatingPanes.filter((entry) => entry.paneId !== draggedPaneId),
    );
    const tabs = state.tabs.map((current) =>
      current.id === activeTab.id
        ? { ...current, root: nextRoot, activePaneId: draggedPaneId }
        : current,
    );
    return {
      ...state,
      tabs,
      floatingPanes: remainingFloating,
      activePaneId: draggedPaneId,
    };
  }

  const nextRoot = applyDrop(activeTab.root, draggedPaneId, activeDrop);
  if (nextRoot === activeTab.root) return state;
  const tabs = state.tabs.map((current) =>
    current.id === activeTab.id
      ? { ...current, root: nextRoot, activePaneId: draggedPaneId }
      : current,
  );
  return { ...state, tabs, activePaneId: draggedPaneId };
}

export function setCommandBarOpen(state: WorkspaceState, open: boolean): WorkspaceState {
  if (Boolean(state.commandBarOpen) === open && state.commandBarOpen !== undefined) {
    return state;
  }
  return { ...state, commandBarOpen: open };
}

function intervalOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): number {
  return Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
}

/** Moves focus to the geometrically nearest pane in a direction. */
export function focusPaneInDirection(
  state: WorkspaceState,
  direction: DockDirection,
  windowSize: Size = DEFAULT_WINDOW_SIZE,
): WorkspaceState {
  const tab = findTab(state, state.activeTabId);
  if (!tab) return state;
  const windowLayout = computeWindowLayout(windowSize, state.tabBarMode, state.sidebarWidth);
  const { panes } = layoutSplitTree(tab.root, windowLayout.workspaceRect, {
    reservesTrafficLights: false,
  });
  const currentId = containsPane(tab.root, state.activePaneId)
    ? state.activePaneId
    : tab.activePaneId;
  const current = panes.find((pane) => pane.paneId === currentId);
  if (!current) return state;
  const currentRect = current.rect;
  const currentCx = currentRect.x + currentRect.width / 2;
  const currentCy = currentRect.y + currentRect.height / 2;

  let bestId: string | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const candidate of panes) {
    if (candidate.paneId === current.paneId) continue;
    const rect = candidate.rect;
    const cx = rect.x + rect.width / 2;
    const cy = rect.y + rect.height / 2;
    let forward = false;
    switch (direction) {
      case 'left':
        forward = cx < currentCx - 0.5;
        break;
      case 'right':
        forward = cx > currentCx + 0.5;
        break;
      case 'top':
        forward = cy < currentCy - 0.5;
        break;
      case 'bottom':
        forward = cy > currentCy + 0.5;
        break;
    }
    if (!forward) continue;
    let primary: number;
    let orthogonal: number;
    let overlap: number;
    if (direction === 'left' || direction === 'right') {
      primary = Math.abs(cx - currentCx);
      orthogonal = Math.abs(cy - currentCy);
      overlap = intervalOverlap(
        currentRect.y,
        currentRect.y + currentRect.height,
        rect.y,
        rect.y + rect.height,
      );
    } else {
      primary = Math.abs(cy - currentCy);
      orthogonal = Math.abs(cx - currentCx);
      overlap = intervalOverlap(
        currentRect.x,
        currentRect.x + currentRect.width,
        rect.x,
        rect.x + rect.width,
      );
    }
    const score = (overlap > 0 ? 0 : 1_000_000) + primary + orthogonal * 2;
    if (score < bestScore) {
      bestScore = score;
      bestId = candidate.paneId;
    }
  }
  return bestId ? focusPane(state, bestId) : state;
}

export function updatePaneMeta(
  state: WorkspaceState,
  paneId: string,
  patch: PaneMetaPatch,
): WorkspaceState {
  const pane = state.panes[paneId];
  if (!pane) return state;
  const next: PaneState = { ...pane };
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
    } else if (pane.faviconUrl !== patch.faviconUrl) {
      next.faviconUrl = patch.faviconUrl;
      changed = true;
    }
  }
  if (!changed) return state;
  return { ...state, panes: { ...state.panes, [paneId]: next } };
}

/**
 * Resizes the split gutter at `splitPath` by `deltaPx` (positive moves it
 * right/down), clamping the ratio so every pane keeps its minimum size.
 */
export function resizeGutter(
  state: WorkspaceState,
  splitPath: string,
  deltaPx: number,
  windowSize: Size = DEFAULT_WINDOW_SIZE,
): WorkspaceState {
  if (!Number.isFinite(deltaPx)) return state;
  const tab = findTab(state, state.activeTabId);
  if (!tab) return state;
  const windowLayout = computeWindowLayout(windowSize, state.tabBarMode, state.sidebarWidth);
  const target = findSplitAtPath(tab.root, splitPath, windowLayout.workspaceRect);
  if (!target) return state;
  const { node, rect } = target;
  const axis = node.direction;
  const containerExtent = axis === 'horizontal' ? rect.width : rect.height;
  const available = containerExtent - GUTTER_SIZE;
  if (available <= 0) return state;
  const minFirst = minimumExtent(node.first, axis);
  const minSecond = minimumExtent(node.second, axis);
  if (minFirst + minSecond > available) return state;
  const minRatio = minFirst / available;
  const maxRatio = 1 - minSecond / available;
  const rawRatio = node.ratio + deltaPx / available;
  const clamped = Math.min(maxRatio, Math.max(minRatio, rawRatio));
  if (!Number.isFinite(clamped)) return state;
  if (Math.abs(clamped - node.ratio) < 1e-12) return state;
  const root = updateSplitRatioAtPath(tab.root, splitPath, clamped);
  if (!root) return state;
  const tabs = state.tabs.map((current) =>
    current.id === tab.id ? { ...current, root } : current,
  );
  return { ...state, tabs };
}

export function requestUrlFocus(state: WorkspaceState): WorkspaceState {
  return { ...state, urlFocusRequestId: (state.urlFocusRequestId ?? 0) + 1 };
}

export function clearUrlFocusRequest(state: WorkspaceState): WorkspaceState {
  if (state.urlFocusRequestId === undefined) return state;
  const next: WorkspaceState = { ...state };
  delete next.urlFocusRequestId;
  return next;
}

/** Builds the render-ready snapshot of the active tab and window chrome. */
export function computeWorkspaceSnapshot(
  state: WorkspaceState,
  windowSize: Size,
  windowFocused: boolean,
): WorkspaceSnapshot {
  const windowLayout = computeWindowLayout(windowSize, state.tabBarMode, state.sidebarWidth);
  const activeTab = findTab(state, state.activeTabId);
  const activePaneId = state.activePaneId;
  const tabLayout = activeTab
    ? layoutSplitTree(activeTab.root, windowLayout.workspaceRect, {
        reservesTrafficLights: state.tabBarMode === 'hidden',
      })
    : { panes: [], gutters: [] as GutterSnapshot[] };

  const panes: PaneSnapshot[] = [];
  for (const geometry of tabLayout.panes) {
    const meta = state.panes[geometry.paneId];
    if (!meta) continue;
    const snapshot: PaneSnapshot = {
      id: meta.id,
      url: meta.url,
      title: meta.title,
      ...(meta.faviconUrl !== undefined ? { faviconUrl: meta.faviconUrl } : {}),
      isLoading: meta.isLoading,
      canGoBack: meta.canGoBack,
      canGoForward: meta.canGoForward,
      isAudible: meta.isAudible,
      isMuted: meta.isMuted,
      isActive: geometry.paneId === activePaneId,
      rect: geometry.rect,
      headerRect: geometry.headerRect,
      contentRect: geometry.contentRect,
      reservesTrafficLights: geometry.reservesTrafficLights,
    };
    panes.push(snapshot);
  }

  const floatingPanes: FloatingPaneSnapshot[] = [...state.floatingPanes]
    .filter((entry) => isFloatingVisibleInTab(entry, state.activeTabId))
    .sort((a, b) => a.zIndex - b.zIndex)
    .flatMap((entry) => {
      const meta = state.panes[entry.paneId];
      if (!meta) return [];
      const clamped = clampFloatingRect(entry.rect, windowLayout.workspaceRect);
      const geometry = computeFloatingPaneGeometry(clamped);
      const isActive = entry.paneId === activePaneId;
      const snapshot: FloatingPaneSnapshot = {
        id: meta.id,
        url: meta.url,
        title: meta.title,
        ...(meta.faviconUrl !== undefined ? { faviconUrl: meta.faviconUrl } : {}),
        isLoading: meta.isLoading,
        canGoBack: meta.canGoBack,
        canGoForward: meta.canGoForward,
        isAudible: meta.isAudible,
        isMuted: meta.isMuted,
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

  const tabs: TabSummary[] = state.tabs.map((tab) => {
    const tiledIds = collectLeafIds(tab.root);
    const floatingIds = state.floatingPanes
      .filter((entry) => entry.tabId === tab.id)
      .map((entry) => entry.paneId);
    const paneIds = [...tiledIds, ...floatingIds];
    const activePane = state.panes[tab.activePaneId];
    const faviconUrl = tab.faviconUrl ?? activePane?.faviconUrl;
    return {
      id: tab.id,
      title: tab.title,
      group: tab.group,
      ...(faviconUrl !== undefined ? { faviconUrl } : {}),
      paneCount: paneIds.length,
      isActive: tab.id === state.activeTabId,
      isAudible: paneIds.some((paneId) => state.panes[paneId]?.isAudible === true),
    };
  });

  const snapshot: WorkspaceSnapshot = {
    tabBarMode: state.tabBarMode,
    sidebarWidth: windowLayout.sidebarWidth,
    windowFocused,
    windowSize: { width: windowSize.width, height: windowSize.height },
    workspaceRect: windowLayout.workspaceRect,
    topBarRect: windowLayout.topBarRect,
    sidebarRect: windowLayout.sidebarRect,
    activeTabId: state.activeTabId,
    tabs,
    panes,
    floatingPanes,
    gutters: tabLayout.gutters,
    activePaneId,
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
export function computeDragOverlaySnapshot(
  state: WorkspaceState,
  windowSize: Size,
  _windowFocused: boolean,
  drag: DragInput | null,
): DragOverlaySnapshot | null {
  if (!drag) return null;
  const activeTab = findTab(state, state.activeTabId);
  if (!activeTab) return null;
  const windowLayout = computeWindowLayout(windowSize, state.tabBarMode, state.sidebarWidth);
  const tabLayout = layoutSplitTree(activeTab.root, windowLayout.workspaceRect, {
    reservesTrafficLights: state.tabBarMode === 'hidden',
  });
  const draggedGeometry = tabLayout.panes.find((pane) => pane.paneId === drag.draggedPaneId);
  const draggedFloating = findFloatingPane(state, drag.draggedPaneId);
  const floatingVisible =
    draggedFloating !== null && isFloatingVisibleInTab(draggedFloating, activeTab.id);
  const draggedPane = state.panes[drag.draggedPaneId];
  if (!draggedPane || (!draggedGeometry && !floatingVisible)) return null;

  const isFloatingDrag = !draggedGeometry && floatingVisible && draggedFloating !== null;
  const sourceRect = draggedGeometry
    ? draggedGeometry.rect
    : clampFloatingRect(draggedFloating!.rect, windowLayout.workspaceRect);

  const paneTitles: Record<string, string> = {};
  for (const paneId of collectLeafIds(activeTab.root)) {
    paneTitles[paneId] = state.panes[paneId]?.title ?? 'Pane';
  }
  const shiftPressed = drag.shiftPressed === true;
  const altPressed = drag.altPressed === true;
  const resolution = resolveDocking({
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

  const overlay: DragOverlaySnapshot = {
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

/** Aggregate object for consumers that prefer a single engine namespace. */
export const WorkspaceEngine = {
  createInitial: createInitialWorkspace,
  createTab,
  selectTab,
  closeTab,
  setTabBarMode,
  toggleTabBar,
  toggleTabBarOrientation,
  resizeSidebar,
  splitPane,
  closePane,
  focusPane,
  focusFloatingPane,
  focusPaneInDirection,
  floatPane,
  dockFloatingPane,
  moveFloatingPane,
  resizeFloatingPane,
  setFloatingPaneAlwaysOnTop,
  applyWorkspaceDrop,
  updatePaneMeta,
  resizeGutter,
  requestUrlFocus,
  clearUrlFocusRequest,
  setCommandBarOpen,
  computeWorkspaceSnapshot,
  computeDragOverlaySnapshot,
} as const;
