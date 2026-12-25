import type {
  DockTargetOption,
  DragOverlaySnapshot,
  DropZoneKind,
  GutterSnapshot,
  PaneSnapshot,
  Rect,
  SplitDirection,
  TabBarMode,
  TabSummary,
  TildeOverlayBridge,
  TildeShellBridge,
  WorkspaceSnapshot,
} from './bridge-types';
import {
  clamp,
  displayTitle,
  formatDimensions,
  normalizeAddressInput,
} from './shared/format';

const WINDOW_INSET = 8;
const GUTTER_SIZE = 8;
const TAB_BAR_HEIGHT = 36;
const HEADER_HEIGHT = 28;
const MIN_SIDEBAR = 180;
const MAX_SIDEBAR = 280;

interface MockPaneState {
  id: string;
  url: string;
  title: string;
  isLoading: boolean;
  isAudible: boolean;
  isMuted: boolean;
  history: string[];
  historyIndex: number;
}

type MockNode =
  | { kind: 'pane'; pane: MockPaneState }
  | {
      kind: 'split';
      path: string;
      direction: SplitDirection;
      ratio: number;
      first: MockNode;
      second: MockNode;
    };

interface MockTabState {
  id: string;
  title: string;
  group: string;
  root: MockNode;
}

interface MockStore {
  tabBarMode: TabBarMode;
  sidebarWidth: number;
  windowFocused: boolean;
  activeTabId: string;
  activePaneId: string;
  tabs: MockTabState[];
  urlFocusRequestId: number | undefined;
  urlFocusCounter: number;
  paneHeaderAutoHide: boolean;
}

interface Geometry {
  windowSize: { width: number; height: number };
  workspaceRect: Rect;
  topBarRect: Rect;
  sidebarRect: Rect;
}

interface LayoutResult {
  panes: PaneSnapshot[];
  gutters: GutterSnapshot[];
}

let idCounter = 0;
let splitCounter = 0;

function nextId(prefix: string): string {
  idCounter += 1;
  return `${prefix}-${idCounter}`;
}

function nextSplitPath(): string {
  splitCounter += 1;
  return `split-${splitCounter}`;
}

function makePane(
  id: string,
  url: string,
  title: string,
  options: { isAudible?: boolean } = {},
): MockPaneState {
  return {
    id,
    url,
    title,
    isLoading: false,
    isAudible: options.isAudible ?? false,
    isMuted: false,
    history: [url],
    historyIndex: 0,
  };
}

function createTabState(group: string, url?: string): MockTabState {
  const normalized = url ? normalizeAddressInput(url) : { url: 'about:blank', title: 'New tab' };
  const pane = makePane(nextId('pane'), normalized.url, normalized.title);
  return {
    id: nextId('tab'),
    title: url ? normalized.title : 'New tab',
    group,
    root: { kind: 'pane', pane },
  };
}

function createInitialStore(): MockStore {
  const docs = makePane(
    'pane-docs',
    'https://developer.apple.com/documentation/appkit/nssplitview',
    'NSSplitView',
  );
  const pr = makePane(
    'pane-pr',
    'https://github.com/tilde/browser/pull/412',
    'Add n-ary split tree with floating layer #412',
  );
  const article = makePane(
    'pane-article',
    'https://thequietreturn.example/field-notes',
    'The Quiet Return of Tiling',
  );
  const stream = makePane(
    'pane-stream',
    'https://nightharbor.example/watch/s1e4',
    'Night Harbor · S1:E4',
    { isAudible: true },
  );
  const prReview = makePane(
    'pane-pr-review',
    'https://github.com/tilde/browser/pulls',
    'Pull requests',
  );
  const prChecks = makePane(
    'pane-pr-checks',
    'https://github.com/tilde/browser/pull/412/checks',
    'Checks — All passing',
  );
  const cefNotes = makePane(
    'pane-cef',
    'https://tilde.example/notes/cef-build',
    'CEF build notes',
  );
  const tiling = makePane(
    'pane-tiling',
    'https://thequietreturn.example/',
    'Return of Tiling',
  );
  const dockingNotes = makePane(
    'pane-docking',
    'https://tilde.example/notes/docking',
    'Docking notes',
  );
  const radio = makePane(
    'pane-radio',
    'https://lofi.example/stream',
    'Lo-fi radio',
    { isAudible: true },
  );

  const workRoot: MockNode = {
    kind: 'split',
    path: 'root-work',
    direction: 'horizontal',
    ratio: 0.562,
    first: {
      kind: 'split',
      path: 'root-work-left',
      direction: 'vertical',
      ratio: 0.635,
      first: { kind: 'pane', pane: docs },
      second: { kind: 'pane', pane: pr },
    },
    second: {
      kind: 'split',
      path: 'root-work-right',
      direction: 'vertical',
      ratio: 0.498,
      first: { kind: 'pane', pane: article },
      second: { kind: 'pane', pane: stream },
    },
  };

  const tabs: MockTabState[] = [
    { id: 'tab-work', title: 'Split tree work', group: 'Work', root: workRoot },
    {
      id: 'tab-pr',
      title: 'PR review',
      group: 'Work',
      root: {
        kind: 'split',
        path: 'root-pr',
        direction: 'horizontal',
        ratio: 0.5,
        first: { kind: 'pane', pane: prReview },
        second: { kind: 'pane', pane: prChecks },
      },
    },
    {
      id: 'tab-cef',
      title: 'CEF build notes',
      group: 'Work',
      root: { kind: 'pane', pane: cefNotes },
    },
    {
      id: 'tab-tiling',
      title: 'Return of Tiling',
      group: 'Reading',
      root: { kind: 'pane', pane: tiling },
    },
    {
      id: 'tab-docking',
      title: 'Docking notes',
      group: 'Reading',
      root: { kind: 'pane', pane: dockingNotes },
    },
    {
      id: 'tab-radio',
      title: 'Lo-fi radio',
      group: 'Media',
      root: { kind: 'pane', pane: radio },
    },
  ];

  return {
    tabBarMode: 'top',
    sidebarWidth: 216,
    windowFocused: true,
    activeTabId: 'tab-work',
    activePaneId: 'pane-docs',
    tabs,
    urlFocusRequestId: undefined,
    paneHeaderAutoHide: true,
    urlFocusCounter: 0,
  };
}

function collectPanes(node: MockNode, out: MockPaneState[] = []): MockPaneState[] {
  if (node.kind === 'pane') {
    out.push(node.pane);
  } else {
    collectPanes(node.first, out);
    collectPanes(node.second, out);
  }
  return out;
}

function findPaneInTree(node: MockNode, paneId: string): MockPaneState | null {
  if (node.kind === 'pane') {
    return node.pane.id === paneId ? node.pane : null;
  }
  return findPaneInTree(node.first, paneId) ?? findPaneInTree(node.second, paneId);
}

function findPaneLocation(
  store: MockStore,
  paneId: string,
): { tab: MockTabState; pane: MockPaneState } | null {
  for (const tab of store.tabs) {
    const pane = findPaneInTree(tab.root, paneId);
    if (pane) {
      return { tab, pane };
    }
  }
  return null;
}

function findSiblingPaneInTree(node: MockNode, paneId: string): MockPaneState | null {
  if (node.kind === 'pane') {
    return null;
  }
  if (node.first.kind === 'pane' && node.first.pane.id === paneId) {
    return collectPanes(node.second)[0] ?? null;
  }
  if (node.second.kind === 'pane' && node.second.pane.id === paneId) {
    return collectPanes(node.first)[0] ?? null;
  }
  return findSiblingPaneInTree(node.first, paneId) ?? findSiblingPaneInTree(node.second, paneId);
}

type MockSplitNode = Extract<MockNode, { kind: 'split' }>;

function splitChildRects(
  node: MockSplitNode,
  rect: Rect,
): { first: Rect; second: Rect; gap: Rect } {
  if (node.direction === 'horizontal') {
    const available = Math.max(1, rect.width - GUTTER_SIZE);
    const firstWidth = Math.round(available * node.ratio);
    const first: Rect = { x: rect.x, y: rect.y, width: firstWidth, height: rect.height };
    const gap: Rect = {
      x: rect.x + firstWidth,
      y: rect.y,
      width: GUTTER_SIZE,
      height: rect.height,
    };
    const second: Rect = {
      x: rect.x + firstWidth + GUTTER_SIZE,
      y: rect.y,
      width: Math.max(0, rect.width - firstWidth - GUTTER_SIZE),
      height: rect.height,
    };
    return { first, second, gap };
  }
  const available = Math.max(1, rect.height - GUTTER_SIZE);
  const firstHeight = Math.round(available * node.ratio);
  const first: Rect = { x: rect.x, y: rect.y, width: rect.width, height: firstHeight };
  const gap: Rect = {
    x: rect.x,
    y: rect.y + firstHeight,
    width: rect.width,
    height: GUTTER_SIZE,
  };
  const second: Rect = {
    x: rect.x,
    y: rect.y + firstHeight + GUTTER_SIZE,
    width: rect.width,
    height: Math.max(0, rect.height - firstHeight - GUTTER_SIZE),
  };
  return { first, second, gap };
}

function findPaneParentRect(node: MockNode, rect: Rect, paneId: string): Rect | null {
  if (node.kind === 'pane') {
    return null;
  }
  const childRects = splitChildRects(node, rect);
  if (node.first.kind === 'pane') {
    if (node.first.pane.id === paneId) {
      return rect;
    }
  } else {
    const deeper = findPaneParentRect(node.first, childRects.first, paneId);
    if (deeper) {
      return deeper;
    }
  }
  if (node.second.kind === 'pane') {
    if (node.second.pane.id === paneId) {
      return rect;
    }
  } else {
    const deeper = findPaneParentRect(node.second, childRects.second, paneId);
    if (deeper) {
      return deeper;
    }
  }
  return null;
}

function computeGeometry(store: MockStore): Geometry {
  const width = Math.max(640, Math.round(window.innerWidth || 1440));
  const height = Math.max(480, Math.round(window.innerHeight || 900));
  const inset = WINDOW_INSET;
  let workspaceRect: Rect;
  let topBarRect: Rect = { x: 0, y: 0, width: 0, height: 0 };
  let sidebarRect: Rect = { x: 0, y: 0, width: 0, height: 0 };

  if (store.tabBarMode === 'top') {
    topBarRect = { x: inset, y: inset, width: width - inset * 2, height: TAB_BAR_HEIGHT };
    workspaceRect = {
      x: inset,
      y: inset + TAB_BAR_HEIGHT + GUTTER_SIZE,
      width: width - inset * 2,
      height: Math.max(120, height - inset * 2 - TAB_BAR_HEIGHT - GUTTER_SIZE),
    };
  } else if (store.tabBarMode === 'side') {
    const sidebarWidth = clamp(Math.round(store.sidebarWidth), MIN_SIDEBAR, MAX_SIDEBAR);
    sidebarRect = { x: inset, y: inset, width: sidebarWidth, height: height - inset * 2 };
    workspaceRect = {
      x: inset + sidebarWidth + GUTTER_SIZE,
      y: inset,
      width: Math.max(120, width - inset * 2 - sidebarWidth - GUTTER_SIZE),
      height: height - inset * 2,
    };
  } else {
    workspaceRect = {
      x: inset,
      y: inset,
      width: width - inset * 2,
      height: height - inset * 2,
    };
  }

  return { windowSize: { width, height }, workspaceRect, topBarRect, sidebarRect };
}

function makeGutter(
  path: string,
  direction: SplitDirection,
  rect: Rect,
  ratio: number,
): GutterSnapshot {
  const hitRect: Rect =
    direction === 'horizontal'
      ? { x: rect.x - 4, y: rect.y, width: rect.width + 8, height: rect.height }
      : { x: rect.x, y: rect.y - 4, width: rect.width, height: rect.height + 8 };
  return { splitPath: path, direction, rect, hitRect, ratio };
}

function layoutTab(
  tab: MockTabState,
  geometry: Geometry,
  tabBarMode: TabBarMode,
  activePaneId: string,
): LayoutResult {
  const panes: PaneSnapshot[] = [];
  const gutters: GutterSnapshot[] = [];

  const walk = (node: MockNode, rect: Rect): void => {
    if (node.kind === 'pane') {
      const pane = node.pane;
      const headerRect: Rect = {
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: HEADER_HEIGHT,
      };
      panes.push({
        id: pane.id,
        url: pane.url,
        title: pane.title,
        isLoading: pane.isLoading,
        canGoBack: pane.historyIndex > 0,
        canGoForward: pane.historyIndex < pane.history.length - 1,
        isAudible: pane.isAudible,
        isMuted: pane.isMuted,
        isActive: pane.id === activePaneId,
        rect: { ...rect },
        headerRect,
        contentRect: {
          x: rect.x,
          y: rect.y + HEADER_HEIGHT,
          width: rect.width,
          height: Math.max(0, rect.height - HEADER_HEIGHT),
        },
        reservesTrafficLights: false,
      });
      return;
    }
    const childRects = splitChildRects(node, rect);
    gutters.push(makeGutter(node.path, node.direction, childRects.gap, node.ratio));
    walk(node.first, childRects.first);
    walk(node.second, childRects.second);
  };

  walk(tab.root, geometry.workspaceRect);

  if (tabBarMode === 'hidden') {
    let topLeft: PaneSnapshot | null = null;
    for (const pane of panes) {
      if (
        pane.rect.x <= geometry.workspaceRect.x + 1 &&
        pane.rect.y <= geometry.workspaceRect.y + 1
      ) {
        if (
          !topLeft ||
          pane.rect.x < topLeft.rect.x ||
          (pane.rect.x === topLeft.rect.x && pane.rect.y < topLeft.rect.y)
        ) {
          topLeft = pane;
        }
      }
    }
    if (topLeft) {
      topLeft.reservesTrafficLights = true;
    }
  }

  return { panes, gutters };
}

function getActiveTab(store: MockStore): MockTabState {
  const existing = store.tabs.find((tab) => tab.id === store.activeTabId);
  if (existing) {
    return existing;
  }
  const created = createTabState('');
  store.tabs.push(created);
  store.activeTabId = created.id;
  return created;
}

function ensureActivePane(store: MockStore): void {
  const tab = getActiveTab(store);
  const panes = collectPanes(tab.root);
  if (panes.length === 0) {
    const pane = makePane(nextId('pane'), 'about:blank', 'New tab');
    tab.root = { kind: 'pane', pane };
    store.activePaneId = pane.id;
    return;
  }
  if (!panes.some((pane) => pane.id === store.activePaneId)) {
    store.activePaneId = panes[0].id;
  }
}

function buildWorkspaceSnapshot(store: MockStore): WorkspaceSnapshot {
  ensureActivePane(store);
  const geometry = computeGeometry(store);
  const activeTab = getActiveTab(store);
  const layout = layoutTab(activeTab, geometry, store.tabBarMode, store.activePaneId);
  const tabs: TabSummary[] = store.tabs.map((tab) => {
    const panes = collectPanes(tab.root);
    return {
      id: tab.id,
      title: tab.title,
      group: tab.group,
      paneCount: panes.length,
      isActive: tab.id === activeTab.id,
      isAudible: panes.some((pane) => pane.isAudible),
    };
  });

  return {
    tabBarMode: store.tabBarMode,
    sidebarWidth: clamp(Math.round(store.sidebarWidth), MIN_SIDEBAR, MAX_SIDEBAR),
    windowFocused: store.windowFocused,
    windowSize: geometry.windowSize,
    workspaceRect: geometry.workspaceRect,
    topBarRect: geometry.topBarRect,
    sidebarRect: geometry.sidebarRect,
    activeTabId: activeTab.id,
    tabs,
    panes: layout.panes,
    gutters: layout.gutters,
    activePaneId: store.activePaneId,
    urlFocusRequestId: store.urlFocusRequestId,
    paneHeaderAutoHide: store.paneHeaderAutoHide,
  };
}

function removePaneFromTree(node: MockNode, paneId: string): MockNode | null {
  if (node.kind === 'pane') {
    return node.pane.id === paneId ? null : node;
  }
  const first = removePaneFromTree(node.first, paneId);
  const second = removePaneFromTree(node.second, paneId);
  if (!first) {
    return second;
  }
  if (!second) {
    return first;
  }
  if (first !== node.first || second !== node.second) {
    return { ...node, first, second };
  }
  return node;
}

function splitPaneInTree(
  node: MockNode,
  targetPaneId: string,
  newPane: MockPaneState,
  direction: SplitDirection,
  insertFirst: boolean,
): MockNode {
  if (node.kind === 'pane') {
    if (node.pane.id !== targetPaneId) {
      return node;
    }
    return {
      kind: 'split',
      path: nextSplitPath(),
      direction,
      ratio: 0.5,
      first: insertFirst ? { kind: 'pane', pane: newPane } : { kind: 'pane', pane: node.pane },
      second: insertFirst ? { kind: 'pane', pane: node.pane } : { kind: 'pane', pane: newPane },
    };
  }
  const first = splitPaneInTree(node.first, targetPaneId, newPane, direction, insertFirst);
  if (first !== node.first) {
    return { ...node, first };
  }
  const second = splitPaneInTree(node.second, targetPaneId, newPane, direction, insertFirst);
  if (second !== node.second) {
    return { ...node, second };
  }
  return node;
}

function swapPanesInTree(
  node: MockNode,
  paneA: MockPaneState,
  paneB: MockPaneState,
): MockNode {
  if (node.kind === 'pane') {
    if (node.pane === paneA) {
      return { kind: 'pane', pane: paneB };
    }
    if (node.pane === paneB) {
      return { kind: 'pane', pane: paneA };
    }
    return node;
  }
  const first = swapPanesInTree(node.first, paneA, paneB);
  const second = swapPanesInTree(node.second, paneA, paneB);
  if (first === node.first && second === node.second) {
    return node;
  }
  return { ...node, first, second };
}

function findSplitByPath(
  node: MockNode,
  path: string,
  rect: Rect,
): { node: MockSplitNode; rect: Rect } | null {
  if (node.kind === 'pane') {
    return null;
  }
  if (node.path === path) {
    return { node, rect };
  }
  const childRects = splitChildRects(node, rect);
  return (
    findSplitByPath(node.first, path, childRects.first) ??
    findSplitByPath(node.second, path, childRects.second)
  );
}

function updateSplitRatio(node: MockNode, path: string, ratio: number): MockNode {
  if (node.kind === 'pane') {
    return node;
  }
  if (node.path === path) {
    return { ...node, ratio };
  }
  const first = updateSplitRatio(node.first, path, ratio);
  const second = updateSplitRatio(node.second, path, ratio);
  if (first === node.first && second === node.second) {
    return node;
  }
  return { ...node, first, second };
}

function shortPaneLabel(title: string): string {
  const lower = title.toLowerCase();
  if (lower.includes('nssplitview')) {
    return 'Docs';
  }
  if (lower.includes('add n-ary')) {
    return 'Pull request';
  }
  if (lower.includes('quiet return')) {
    return 'Article';
  }
  if (lower.includes('night harbor')) {
    return 'Stream';
  }
  return title;
}

function pickHoveredPane(
  snapshot: WorkspaceSnapshot,
  draggedPaneId: string,
  x: number,
  y: number,
): PaneSnapshot | null {
  const candidates = snapshot.panes.filter((pane) => pane.id !== draggedPaneId);
  for (const pane of candidates) {
    const r = pane.rect;
    if (x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height) {
      return pane;
    }
  }
  let nearest: PaneSnapshot | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const pane of candidates) {
    const dx = Math.max(pane.rect.x - x, 0, x - (pane.rect.x + pane.rect.width));
    const dy = Math.max(pane.rect.y - y, 0, y - (pane.rect.y + pane.rect.height));
    const distance = Math.hypot(dx, dy);
    if (distance < bestDistance && distance <= 48) {
      bestDistance = distance;
      nearest = pane;
    }
  }
  return nearest;
}

function buildDragSnapshot(
  store: MockStore,
  draggedPaneId: string,
  x: number,
  y: number,
  shiftPressed: boolean,
): DragOverlaySnapshot | null {
  const geometry = computeGeometry(store);
  const snapshot = buildWorkspaceSnapshot(store);
  const dragged = snapshot.panes.find((pane) => pane.id === draggedPaneId);
  if (!dragged) {
    return null;
  }
  const activeTab = store.tabs.find((tab) => tab.id === snapshot.activeTabId) ?? store.tabs[0];
  const hovered = pickHoveredPane(snapshot, draggedPaneId, x, y);

  const targets: DockTargetOption[] = [];
  if (hovered) {
    const cx = hovered.rect.x + hovered.rect.width / 2;
    const cy = hovered.rect.y + hovered.rect.height / 2;
    const clusterLeft = cx - 56;
    const clusterTop = cy - 56;
    const clusterKinds: Array<{ kind: DropZoneKind; ox: number; oy: number }> = [
      { kind: 'pane-top', ox: 40, oy: 0 },
      { kind: 'pane-left', ox: 0, oy: 40 },
      { kind: 'pane-swap', ox: 40, oy: 40 },
      { kind: 'pane-right', ox: 80, oy: 40 },
      { kind: 'pane-bottom', ox: 40, oy: 80 },
    ];
    for (const entry of clusterKinds) {
      targets.push({
        kind: entry.kind,
        targetPaneId: hovered.id,
        rect: { x: clusterLeft + entry.ox, y: clusterTop + entry.oy, width: 32, height: 32 },
        active: false,
      });
    }
  }

  const { width: winWidth, height: winHeight } = geometry.windowSize;
  const edges: Array<{ kind: DropZoneKind; rect: Rect }> = [
    {
      kind: 'edge-left',
      rect: { x: 16, y: Math.round(winHeight / 2 - 16), width: 32, height: 32 },
    },
    {
      kind: 'edge-right',
      rect: { x: winWidth - 48, y: Math.round(winHeight / 2 - 16), width: 32, height: 32 },
    },
    {
      kind: 'edge-top',
      rect: { x: Math.round(winWidth / 2 - 16), y: 16, width: 32, height: 32 },
    },
    {
      kind: 'edge-bottom',
      rect: { x: Math.round(winWidth / 2 - 16), y: winHeight - 48, width: 32, height: 32 },
    },
  ];
  for (const edge of edges) {
    targets.push({ kind: edge.kind, rect: edge.rect, active: false });
  }

  let activeKind: DropZoneKind | null = null;
  let activeTargetPaneId: string | undefined;
  const EDGE_BAND = 56;

  if (x <= EDGE_BAND) {
    activeKind = 'edge-left';
  } else if (x >= winWidth - EDGE_BAND) {
    activeKind = 'edge-right';
  } else if (y <= EDGE_BAND) {
    activeKind = 'edge-top';
  } else if (y >= winHeight - EDGE_BAND) {
    activeKind = 'edge-bottom';
  } else if (hovered) {
    activeTargetPaneId = hovered.id;
    const cx = hovered.rect.x + hovered.rect.width / 2;
    const cy = hovered.rect.y + hovered.rect.height / 2;
    const dx = x - cx;
    const dy = y - cy;
    if (shiftPressed) {
      activeKind = 'pane-swap';
    } else if (Math.abs(dx) < 24 && Math.abs(dy) < 24) {
      activeKind = 'pane-swap';
    } else {
      const relX = Math.abs(dx) / Math.max(1, hovered.rect.width / 2);
      const relY = Math.abs(dy) / Math.max(1, hovered.rect.height / 2);
      if (relX >= relY) {
        activeKind = dx < 0 ? 'pane-left' : 'pane-right';
      } else {
        activeKind = dy < 0 ? 'pane-top' : 'pane-bottom';
      }
    }
  }

  for (const target of targets) {
    if (!activeKind) {
      break;
    }
    if (target.kind !== activeKind) {
      continue;
    }
    if (activeKind.startsWith('edge-') || target.targetPaneId === activeTargetPaneId) {
      target.active = true;
    }
  }

  let activeDrop: DragOverlaySnapshot['activeDrop'] = null;
  if (activeKind && activeKind.startsWith('edge-')) {
    const ws = geometry.workspaceRect;
    if (activeKind === 'edge-left' || activeKind === 'edge-right') {
      const available = Math.max(1, ws.width - GUTTER_SIZE);
      const partWidth = Math.max(120, Math.round(available * 0.33));
      const remainderWidth = Math.max(0, available - partWidth);
      const isLeft = activeKind === 'edge-left';
      const previewRect: Rect = {
        x: isLeft ? ws.x : ws.x + remainderWidth + GUTTER_SIZE,
        y: ws.y,
        width: isLeft ? partWidth : remainderWidth,
        height: ws.height,
      };
      const remainderRect: Rect = {
        x: isLeft ? ws.x + partWidth + GUTTER_SIZE : ws.x,
        y: ws.y,
        width: isLeft ? remainderWidth : partWidth,
        height: ws.height,
      };
      activeDrop = {
        kind: activeKind,
        previewRect,
        remainderRect,
        label: `Dock ${isLeft ? 'left' : 'right'} · ${formatDimensions(previewRect)}`,
      };
    } else {
      const available = Math.max(1, ws.height - GUTTER_SIZE);
      const partHeight = Math.max(100, Math.round(available * 0.33));
      const remainderHeight = Math.max(0, available - partHeight);
      const isTop = activeKind === 'edge-top';
      const previewRect: Rect = {
        x: ws.x,
        y: isTop ? ws.y : ws.y + remainderHeight + GUTTER_SIZE,
        width: ws.width,
        height: isTop ? partHeight : remainderHeight,
      };
      const remainderRect: Rect = {
        x: ws.x,
        y: isTop ? ws.y + partHeight + GUTTER_SIZE : ws.y,
        width: ws.width,
        height: isTop ? remainderHeight : partHeight,
      };
      activeDrop = {
        kind: activeKind,
        previewRect,
        remainderRect,
        label: `Dock ${isTop ? 'top' : 'bottom'} · ${formatDimensions(previewRect)}`,
      };
    }
  } else if (activeKind && hovered) {
    const targetRect = hovered.rect;
    if (activeKind === 'pane-swap') {
      activeDrop = {
        kind: activeKind,
        targetPaneId: hovered.id,
        previewRect: { ...targetRect },
        label: `Swap · ${formatDimensions(targetRect)}`,
      };
    } else if (activeKind === 'pane-left' || activeKind === 'pane-right') {
      const available = Math.max(1, targetRect.width - GUTTER_SIZE);
      const firstWidth = Math.round(available / 2);
      const secondWidth = Math.max(0, available - firstWidth);
      const isLeft = activeKind === 'pane-left';
      const previewRect: Rect = {
        x: isLeft ? targetRect.x : targetRect.x + firstWidth + GUTTER_SIZE,
        y: targetRect.y,
        width: isLeft ? firstWidth : secondWidth,
        height: targetRect.height,
      };
      const remainderRect: Rect = {
        x: isLeft ? targetRect.x + firstWidth + GUTTER_SIZE : targetRect.x,
        y: targetRect.y,
        width: isLeft ? secondWidth : firstWidth,
        height: targetRect.height,
      };
      activeDrop = {
        kind: activeKind,
        targetPaneId: hovered.id,
        previewRect,
        remainderRect,
        label: `Split ${isLeft ? 'left' : 'right'} · ${formatDimensions(previewRect)}`,
      };
    } else {
      const available = Math.max(1, targetRect.height - GUTTER_SIZE);
      const firstHeight = Math.round(available / 2);
      const secondHeight = Math.max(0, available - firstHeight);
      const isTop = activeKind === 'pane-top';
      const previewRect: Rect = {
        x: targetRect.x,
        y: isTop ? targetRect.y : targetRect.y + firstHeight + GUTTER_SIZE,
        width: targetRect.width,
        height: isTop ? firstHeight : secondHeight,
      };
      const remainderRect: Rect = {
        x: targetRect.x,
        y: isTop ? targetRect.y + firstHeight + GUTTER_SIZE : targetRect.y,
        width: targetRect.width,
        height: isTop ? secondHeight : firstHeight,
      };
      activeDrop = {
        kind: activeKind,
        targetPaneId: hovered.id,
        previewRect,
        remainderRect,
        label: `Split ${isTop ? 'top' : 'bottom'} · ${formatDimensions(previewRect)}`,
      };
    }
  }

  const parentRect = findPaneParentRect(activeTab.root, geometry.workspaceRect, dragged.id);
  const sibling = findSiblingPaneInTree(activeTab.root, dragged.id);
  const reflowRect = parentRect ?? geometry.workspaceRect;
  const reflowLabel = `Source · ${shortPaneLabel(displayTitle(sibling ?? dragged))} reflows to ${formatDimensions(reflowRect)}`;

  return {
    active: true,
    draggedPaneId: dragged.id,
    draggedTitle: displayTitle(dragged),
    draggedFaviconUrl: dragged.faviconUrl,
    sourceRect: { ...dragged.rect },
    sourceReflowLabel: reflowLabel,
    pointer: { x, y },
    hoveredPaneId: hovered ? hovered.id : null,
    targets,
    activeDrop,
    shiftPressed,
  };
}

function applyMockDrop(
  store: MockStore,
  draggedPaneId: string,
  drop: DragOverlaySnapshot['activeDrop'],
): void {
  if (!drop) {
    return;
  }
  const location = findPaneLocation(store, draggedPaneId);
  if (!location) {
    return;
  }
  const activeTab = location.tab;
  const draggedPane = location.pane;

  if (drop.kind === 'pane-swap') {
    if (!drop.targetPaneId || drop.targetPaneId === draggedPaneId) {
      return;
    }
    const targetPane = findPaneInTree(activeTab.root, drop.targetPaneId);
    if (!targetPane) {
      return;
    }
    activeTab.root = swapPanesInTree(activeTab.root, draggedPane, targetPane);
    store.activePaneId = draggedPaneId;
    return;
  }

  const withoutDragged = removePaneFromTree(activeTab.root, draggedPaneId);
  if (!withoutDragged) {
    return;
  }

  if (drop.kind.startsWith('edge-')) {
    const isHorizontal = drop.kind === 'edge-left' || drop.kind === 'edge-right';
    const insertFirst = drop.kind === 'edge-left' || drop.kind === 'edge-top';
    const direction: SplitDirection = isHorizontal ? 'horizontal' : 'vertical';
    activeTab.root = {
      kind: 'split',
      path: nextSplitPath(),
      direction,
      ratio: 0.33,
      first: insertFirst ? { kind: 'pane', pane: draggedPane } : withoutDragged,
      second: insertFirst ? withoutDragged : { kind: 'pane', pane: draggedPane },
    };
    store.activePaneId = draggedPaneId;
    return;
  }

  if (!drop.targetPaneId) {
    return;
  }
  if (!findPaneInTree(withoutDragged, drop.targetPaneId)) {
    return;
  }
  const isHorizontal = drop.kind === 'pane-left' || drop.kind === 'pane-right';
  const insertFirst = drop.kind === 'pane-left' || drop.kind === 'pane-top';
  const direction: SplitDirection = isHorizontal ? 'horizontal' : 'vertical';
  activeTab.root = splitPaneInTree(
    withoutDragged,
    drop.targetPaneId,
    draggedPane,
    direction,
    insertFirst,
  );
  store.activePaneId = draggedPaneId;
}

function deriveTitleForUrl(url: string): string {
  return normalizeAddressInput(url).title;
}

function closeTabInternal(store: MockStore, tabId: string): void {
  const index = store.tabs.findIndex((tab) => tab.id === tabId);
  if (index === -1) {
    return;
  }
  const wasActive = store.activeTabId === tabId;
  store.tabs.splice(index, 1);
  if (store.tabs.length === 0) {
    store.tabs.push(createTabState(''));
  }
  if (wasActive) {
    const nextTab = store.tabs[Math.min(index, store.tabs.length - 1)];
    store.activeTabId = nextTab.id;
    store.activePaneId = collectPanes(nextTab.root)[0]?.id ?? '';
  }
}

interface DragBroadcast {
  post(state: DragOverlaySnapshot | null): void;
  subscribe(listener: (state: DragOverlaySnapshot | null) => void): () => void;
}

function createDragBroadcast(): DragBroadcast | null {
  if (typeof BroadcastChannel === 'undefined') {
    return null;
  }
  try {
    const channel = new BroadcastChannel('tilde-mock-drag');
    const listeners = new Set<(state: DragOverlaySnapshot | null) => void>();
    channel.addEventListener('message', (event: MessageEvent) => {
      const data = event.data as { type?: string; state?: DragOverlaySnapshot | null } | null;
      if (data && data.type === 'drag') {
        listeners.forEach((listener) => listener(data.state ?? null));
      }
    });
    return {
      post(state) {
        channel.postMessage({ type: 'drag', state });
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
  } catch {
    return null;
  }
}

export function createMockShellBridge(): TildeShellBridge {
  const store = createInitialStore();
  const listeners = new Set<(state: WorkspaceSnapshot) => void>();
  const broadcast = createDragBroadcast();

  let dragState: DragOverlaySnapshot | null = null;
  let dragPaneId: string | null = null;

  const emit = (): void => {
    const snapshot = buildWorkspaceSnapshot(store);
    listeners.forEach((listener) => {
      try {
        listener(snapshot);
      } catch (error) {
        console.error('[tilde mock] state listener failed', error);
      }
    });
  };

  const publishDrag = (next: DragOverlaySnapshot | null): void => {
    dragState = next;
    broadcast?.post(next);
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('resize', emit);
    window.addEventListener('focus', () => {
      store.windowFocused = true;
      emit();
    });
    window.addEventListener('blur', () => {
      store.windowFocused = false;
      emit();
    });
    window.addEventListener('keydown', (event) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'l') {
        event.preventDefault();
        store.urlFocusCounter += 1;
        store.urlFocusRequestId = store.urlFocusCounter;
        emit();
      }
    });
  }

  const bridge: TildeShellBridge = {
    async getState() {
      return buildWorkspaceSnapshot(store);
    },

    onStateChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    async createTab(options) {
      const tab = createTabState(options?.group ?? '', options?.url);
      store.tabs.push(tab);
      store.activeTabId = tab.id;
      store.activePaneId = collectPanes(tab.root)[0]?.id ?? '';
      emit();
    },

    async selectTab(tabId) {
      const tab = store.tabs.find((candidate) => candidate.id === tabId);
      if (!tab) {
        return;
      }
      store.activeTabId = tab.id;
      const panes = collectPanes(tab.root);
      if (!panes.some((pane) => pane.id === store.activePaneId)) {
        store.activePaneId = panes[0]?.id ?? '';
      }
      emit();
    },

    async closeTab(tabId) {
      closeTabInternal(store, tabId);
      emit();
    },

    async toggleTabBar() {
      store.tabBarMode = store.tabBarMode === 'hidden' ? 'top' : 'hidden';
      emit();
    },

    async toggleTabBarOrientation() {
      store.tabBarMode = store.tabBarMode === 'top' ? 'side' : 'top';
      emit();
    },

    async setTabBarMode(mode) {
      store.tabBarMode = mode;
      emit();
    },

    async resizeSidebar(width) {
      store.sidebarWidth = clamp(Math.round(width), MIN_SIDEBAR, MAX_SIDEBAR);
      emit();
    },

    async focusPane(paneId) {
      const location = findPaneLocation(store, paneId);
      if (!location) {
        return;
      }
      store.activeTabId = location.tab.id;
      store.activePaneId = paneId;
      emit();
    },

    async navigatePane(paneId, input) {
      const location = findPaneLocation(store, paneId);
      if (!location) {
        return;
      }
      const { pane, tab } = location;
      const parsed = normalizeAddressInput(input);
      pane.history = pane.history.slice(0, pane.historyIndex + 1);
      pane.history.push(parsed.url);
      pane.historyIndex = pane.history.length - 1;
      pane.url = parsed.url;
      pane.title = parsed.title;
      pane.isLoading = true;
      if (tab.title === 'New tab') {
        tab.title = parsed.title;
      }
      emit();
      window.setTimeout(() => {
        pane.isLoading = false;
        emit();
      }, 550);
    },

    async reloadPane(paneId) {
      const location = findPaneLocation(store, paneId);
      if (!location) {
        return;
      }
      const { pane } = location;
      pane.isLoading = true;
      emit();
      window.setTimeout(() => {
        pane.isLoading = false;
        emit();
      }, 550);
    },

    async goBack(paneId) {
      const location = findPaneLocation(store, paneId);
      if (!location || location.pane.historyIndex <= 0) {
        return;
      }
      const { pane } = location;
      pane.historyIndex -= 1;
      pane.url = pane.history[pane.historyIndex];
      pane.title = deriveTitleForUrl(pane.url);
      pane.isLoading = true;
      emit();
      window.setTimeout(() => {
        pane.isLoading = false;
        emit();
      }, 350);
    },

    async goForward(paneId) {
      const location = findPaneLocation(store, paneId);
      if (!location || location.pane.historyIndex >= location.pane.history.length - 1) {
        return;
      }
      const { pane } = location;
      pane.historyIndex += 1;
      pane.url = pane.history[pane.historyIndex];
      pane.title = deriveTitleForUrl(pane.url);
      pane.isLoading = true;
      emit();
      window.setTimeout(() => {
        pane.isLoading = false;
        emit();
      }, 350);
    },

    async splitPane(paneId, direction, url) {
      const location = findPaneLocation(store, paneId);
      if (!location) {
        return;
      }
      const { tab } = location;
      const targetUrl = url ?? 'https://tilde.example/new-pane';
      const normalized = normalizeAddressInput(targetUrl);
      const newPane = makePane(nextId('pane'), normalized.url, normalized.title);
      const isHorizontal = direction === 'left' || direction === 'right';
      const insertFirst = direction === 'left' || direction === 'top';
      tab.root = splitPaneInTree(
        tab.root,
        paneId,
        newPane,
        isHorizontal ? 'horizontal' : 'vertical',
        insertFirst,
      );
      store.activeTabId = tab.id;
      store.activePaneId = newPane.id;
      emit();
    },

    async closePane(paneId) {
      const location = findPaneLocation(store, paneId);
      if (!location) {
        return;
      }
      const { tab } = location;
      const nextRoot = removePaneFromTree(tab.root, paneId);
      if (!nextRoot) {
        closeTabInternal(store, tab.id);
      } else {
        tab.root = nextRoot;
        if (store.activePaneId === paneId) {
          store.activePaneId = collectPanes(nextRoot)[0]?.id ?? '';
        }
      }
      emit();
    },

    async resizeGutter(splitPath, deltaPx) {
      const geometry = computeGeometry(store);
      const tab = getActiveTab(store);
      const found = findSplitByPath(tab.root, splitPath, geometry.workspaceRect);
      if (!found) {
        return;
      }
      const available =
        found.node.direction === 'horizontal'
          ? Math.max(1, found.rect.width - GUTTER_SIZE)
          : Math.max(1, found.rect.height - GUTTER_SIZE);
      const nextRatio = clamp(found.node.ratio + deltaPx / available, 0.12, 0.88);
      tab.root = updateSplitRatio(tab.root, splitPath, nextRatio);
      emit();
    },

    async togglePaneHeaderAutoHide() {
      store.paneHeaderAutoHide = !store.paneHeaderAutoHide;
      emit();
    },

    async setPaneHeaderAutoHide(enabled) {
      store.paneHeaderAutoHide = enabled;
      emit();
    },

    async holdPaneHeader() {
      // The browser preview reveals the titlebar with CSS; nothing to hold.
    },

    async startPaneDrag(paneId, pointerX, pointerY) {
      dragPaneId = paneId;
      dragState = buildDragSnapshot(store, paneId, pointerX, pointerY, false);
      publishDrag(dragState);
    },

    async updatePaneDrag(pointerX, pointerY, shiftPressed) {
      if (!dragState || !dragPaneId) {
        return;
      }
      dragState = buildDragSnapshot(store, dragPaneId, pointerX, pointerY, shiftPressed);
      publishDrag(dragState);
    },

    async endPaneDrag(commit) {
      const current = dragState;
      const draggedId = dragPaneId;
      dragState = null;
      dragPaneId = null;
      if (commit && current && draggedId) {
        applyMockDrop(store, draggedId, current.activeDrop);
      }
      publishDrag(null);
      emit();
    },
  };

  return bridge;
}

function buildDemoOverlaySnapshot(): DragOverlaySnapshot {
  const width = Math.max(640, Math.round(window.innerWidth || 1440));
  const height = Math.max(480, Math.round(window.innerHeight || 900));
  const inset = WINDOW_INSET;
  const workspace: Rect = {
    x: inset,
    y: inset,
    width: width - inset * 2,
    height: height - inset * 2,
  };
  const leftWidth = Math.round(workspace.width * 0.562);
  const rightX = workspace.x + leftWidth + GUTTER_SIZE;
  const rightWidth = Math.max(0, workspace.width - leftWidth - GUTTER_SIZE);
  const docsHeight = Math.round((workspace.height - GUTTER_SIZE) * 0.635);
  const articleHeight = Math.round((workspace.height - GUTTER_SIZE) * 0.498);
  const streamY = workspace.y + articleHeight + GUTTER_SIZE;
  const streamHeight = Math.max(0, workspace.height - articleHeight - GUTTER_SIZE);

  const docsRect: Rect = {
    x: workspace.x,
    y: workspace.y,
    width: leftWidth,
    height: docsHeight,
  };
  const sourceRect: Rect = {
    x: rightX,
    y: streamY,
    width: rightWidth,
    height: streamHeight,
  };
  const docsCenterX = docsRect.x + docsRect.width / 2;
  const docsCenterY = docsRect.y + docsRect.height / 2;
  const clusterLeft = docsCenterX - 56;
  const clusterTop = docsCenterY - 56;

  const halfWidth = Math.round((docsRect.width - GUTTER_SIZE) / 2);
  const previewRect: Rect = {
    x: docsRect.x + halfWidth + GUTTER_SIZE,
    y: docsRect.y,
    width: Math.max(0, docsRect.width - halfWidth - GUTTER_SIZE),
    height: docsRect.height,
  };
  const remainderRect: Rect = {
    x: docsRect.x,
    y: docsRect.y,
    width: halfWidth,
    height: docsRect.height,
  };

  const targets: DockTargetOption[] = [
    {
      kind: 'pane-top',
      targetPaneId: 'demo-docs',
      rect: { x: clusterLeft + 40, y: clusterTop, width: 32, height: 32 },
      active: false,
    },
    {
      kind: 'pane-left',
      targetPaneId: 'demo-docs',
      rect: { x: clusterLeft, y: clusterTop + 40, width: 32, height: 32 },
      active: false,
    },
    {
      kind: 'pane-swap',
      targetPaneId: 'demo-docs',
      rect: { x: clusterLeft + 40, y: clusterTop + 40, width: 32, height: 32 },
      active: false,
    },
    {
      kind: 'pane-right',
      targetPaneId: 'demo-docs',
      rect: { x: clusterLeft + 80, y: clusterTop + 40, width: 32, height: 32 },
      active: true,
    },
    {
      kind: 'pane-bottom',
      targetPaneId: 'demo-docs',
      rect: { x: clusterLeft + 40, y: clusterTop + 80, width: 32, height: 32 },
      active: false,
    },
    {
      kind: 'edge-left',
      rect: { x: 16, y: Math.round(height / 2 - 16), width: 32, height: 32 },
      active: false,
    },
    {
      kind: 'edge-right',
      rect: { x: width - 48, y: Math.round(height / 2 - 16), width: 32, height: 32 },
      active: false,
    },
    {
      kind: 'edge-top',
      rect: { x: Math.round(width / 2 - 16), y: 16, width: 32, height: 32 },
      active: false,
    },
    {
      kind: 'edge-bottom',
      rect: { x: Math.round(width / 2 - 16), y: height - 48, width: 32, height: 32 },
      active: false,
    },
  ];

  return {
    active: true,
    draggedPaneId: 'demo-stream',
    draggedTitle: 'Night Harbor · S1:E4',
    sourceRect,
    sourceReflowLabel: `Source · Article reflows to ${formatDimensions({
      width: rightWidth,
      height: workspace.height,
    })}`,
    pointer: { x: docsCenterX + 36, y: docsCenterY - 2 },
    hoveredPaneId: 'demo-docs',
    targets,
    activeDrop: {
      kind: 'pane-right',
      targetPaneId: 'demo-docs',
      previewRect,
      remainderRect,
      label: `Split right · ${formatDimensions(previewRect)}`,
    },
    shiftPressed: false,
  };
}

export function createMockOverlayBridge(): TildeOverlayBridge {
  let dragState: DragOverlaySnapshot | null = null;
  let usingDemo = true;
  const params = new URLSearchParams(window.location.search);
  if (!params.has('empty')) {
    dragState = buildDemoOverlaySnapshot();
  }
  const listeners = new Set<(state: DragOverlaySnapshot | null) => void>();
  const notify = (): void => {
    listeners.forEach((listener) => {
      try {
        listener(dragState);
      } catch (error) {
        console.error('[tilde mock] overlay listener failed', error);
      }
    });
  };

  const broadcast = createDragBroadcast();
  broadcast?.subscribe((state) => {
    usingDemo = false;
    dragState = state;
    notify();
  });

  if (typeof window !== 'undefined') {
    window.addEventListener('resize', () => {
      if (usingDemo && dragState) {
        dragState = buildDemoOverlaySnapshot();
        notify();
      }
    });
  }

  return {
    async getDragState() {
      return dragState;
    },
    onDragStateChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async updatePaneDrag(pointerX, pointerY, shiftPressed) {
      if (!dragState || !dragState.active) {
        return;
      }
      dragState = {
        ...dragState,
        pointer: { x: pointerX, y: pointerY },
        shiftPressed,
      };
      notify();
    },
    async endPaneDrag(_commit) {
      if (!dragState) {
        return;
      }
      dragState = null;
      notify();
    },
  };
}
