import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WorkspaceEngine,
  clearUrlFocusRequest,
  closePane,
  closeTab,
  collectLeafIds,
  computeDragOverlaySnapshot,
  computeWorkspaceSnapshot,
  createInitialWorkspace,
  createTab,
  deserializeWorkspace,
  dockFloatingPane,
  duplicatePane,
  duplicateTab,
  floatPane,
  focusPane,
  focusPaneInDirection,
  renameTab,
  reopenLastClosed,
  requestUrlFocus,
  resizeGutter,
  resizeSidebar,
  selectTab,
  serializeWorkspace,
  setPaneHeaderAutoHide,
  setTabBarMode,
  splitPane,
  togglePaneHeaderAutoHide,
  toggleTabBar,
  toggleTabBarOrientation,
  updatePaneMeta,
} from '../src/index.ts';
import type { WorkspaceSnapshot } from '../src/index.ts';

const WINDOW = { width: 1440, height: 900 };
const ZERO = { x: 0, y: 0, width: 0, height: 0 };

function snapshotOf(state: ReturnType<typeof createInitialWorkspace>, focused = true): WorkspaceSnapshot {
  return computeWorkspaceSnapshot(state, WINDOW, focused);
}

function paneById(snapshot: WorkspaceSnapshot, id: string) {
  const pane = snapshot.panes.find((candidate) => candidate.id === id);
  assert.ok(pane, `pane ${id} missing from snapshot`);
  return pane;
}

test('createInitialWorkspace starts with an active 3-pane tiled tab and 5 flat tabs', () => {
  const state = createInitialWorkspace();
  assert.equal(state.tabBarMode, 'top');
  assert.equal(state.lastVisibleTabBarMode, 'top');
  assert.equal(state.sidebarWidth, 216);
  assert.equal(state.tabs.length, 5);
  assert.equal(state.activeTabId, 'tab-work-split-tree');
  assert.equal(state.activePaneId, 'pane-docs');
  const activeTab = state.tabs.find((tab) => tab.id === state.activeTabId);
  assert.ok(activeTab);
  assert.equal(activeTab.root.type, 'split');
  assert.deepEqual(collectLeafIds(activeTab.root), ['pane-docs', 'pane-article', 'pane-video']);
  for (const paneId of collectLeafIds(activeTab.root)) {
    assert.ok(state.panes[paneId]);
  }
  assert.equal(state.panes['pane-radio'].isAudible, true);
});

test('default top-mode snapshot matches the initial layout and summaries', () => {
  const snapshot = snapshotOf(createInitialWorkspace(), true);
  assert.equal(snapshot.tabBarMode, 'top');
  assert.equal(snapshot.sidebarWidth, 216);
  assert.equal(snapshot.windowFocused, true);
  assert.deepEqual(snapshot.windowSize, WINDOW);
  assert.deepEqual(snapshot.topBarRect, { x: 8, y: 8, width: 1424, height: 36 });
  assert.deepEqual(snapshot.sidebarRect, ZERO);
  assert.deepEqual(snapshot.workspaceRect, { x: 8, y: 52, width: 1424, height: 840 });
  assert.equal(snapshot.activeTabId, 'tab-work-split-tree');
  assert.equal(snapshot.activePaneId, 'pane-docs');
  assert.equal(snapshot.zoomedPaneId, null);
  assert.equal(snapshot.panes.length, 3);

  const { lastActiveAt: docsLastActiveAt, ...docsRest } = snapshot.panes[0]!;
  assert.equal(typeof docsLastActiveAt, 'number');
  assert.ok(Number.isFinite(docsLastActiveAt) && docsLastActiveAt > 0);
  assert.deepEqual(docsRest, {
    id: 'pane-docs',
    url: 'https://developer.apple.com/documentation/appkit/nssplitview',
    title: 'NSSplitView',
    isLoading: false,
    canGoBack: false,
    canGoForward: false,
    isAudible: false,
    isMuted: false,
    isSleeping: false,
    isActive: true,
    rect: { x: 8, y: 52, width: 800, height: 528 },
    headerRect: { x: 8, y: 52, width: 800, height: 28 },
    contentRect: { x: 8, y: 80, width: 800, height: 500 },
    reservesTrafficLights: false,
  });
  assert.deepEqual(snapshot.panes[1].rect, { x: 8, y: 588, width: 800, height: 304 });
  assert.deepEqual(snapshot.panes[1].headerRect, { x: 8, y: 588, width: 800, height: 28 });
  assert.deepEqual(snapshot.panes[1].contentRect, { x: 8, y: 616, width: 800, height: 276 });
  assert.equal(snapshot.panes[1].isActive, false);
  assert.deepEqual(snapshot.panes[2].rect, { x: 816, y: 52, width: 616, height: 840 });
  assert.deepEqual(snapshot.panes[2].contentRect, { x: 816, y: 80, width: 616, height: 812 });
  assert.equal(snapshot.panes[2].isActive, false);
  assert.deepEqual(snapshot.panes.map((pane) => pane.reservesTrafficLights), [false, false, false]);

  assert.deepEqual(snapshot.gutters, [
    {
      splitPath: ':0',
      direction: 'horizontal',
      rect: { x: 808, y: 52, width: 8, height: 840 },
      hitRect: { x: 805, y: 52, width: 14, height: 840 },
      ratio: 0.565,
    },
    {
      splitPath: '0:0',
      direction: 'vertical',
      rect: { x: 8, y: 580, width: 800, height: 8 },
      hitRect: { x: 8, y: 577, width: 800, height: 14 },
      ratio: 0.635,
    },
  ]);

  assert.equal(snapshot.tabs.length, 5);
  const summaries = Object.fromEntries(snapshot.tabs.map((tab) => [tab.id, tab]));
  assert.deepEqual(summaries['tab-work-split-tree'], {
    id: 'tab-work-split-tree',
    title: 'Split tree work',
    hasCustomTitle: true,
    paneCount: 3,
    isActive: true,
    isAudible: false,
    isPinned: false,
  });
  assert.deepEqual(summaries['tab-work-pr-review'], {
    id: 'tab-work-pr-review',
    title: 'PR review',
    hasCustomTitle: true,
    paneCount: 1,
    isActive: false,
    isAudible: false,
    isPinned: false,
  });
  assert.deepEqual(summaries['tab-media-lofi'], {
    id: 'tab-media-lofi',
    title: 'Lo-fi radio',
    paneCount: 1,
    isActive: false,
    isAudible: true,
    isPinned: false,
  });
  assert.equal(snapshot.urlFocusRequestId, undefined);
  assert.equal('urlFocusRequestId' in snapshot, false);
  assert.equal('groups' in snapshot, false);
  assert.equal('tabGroups' in snapshot, false);
});

test('paneHeaderAutoHide toggles cleanly and reflects in snapshots', () => {
  const initial = createInitialWorkspace();
  assert.equal(initial.paneHeaderAutoHide, true);
  assert.equal(setPaneHeaderAutoHide(initial, true), initial);

  const pinned = setPaneHeaderAutoHide(initial, false);
  assert.equal(pinned.paneHeaderAutoHide, false);
  assert.equal(snapshotOf(pinned, true).paneHeaderAutoHide, false);
  assert.equal(togglePaneHeaderAutoHide(pinned).paneHeaderAutoHide, true);
});

test('hidden-mode snapshot puts traffic lights on the top-left pane header', () => {
  const hidden = setTabBarMode(createInitialWorkspace(), 'hidden');
  const snapshot = snapshotOf(hidden, false);
  assert.equal(snapshot.tabBarMode, 'hidden');
  assert.equal(snapshot.windowFocused, false);
  assert.deepEqual(snapshot.topBarRect, ZERO);
  assert.deepEqual(snapshot.sidebarRect, ZERO);
  assert.deepEqual(snapshot.workspaceRect, { x: 8, y: 8, width: 1424, height: 884 });
  assert.deepEqual(paneById(snapshot, 'pane-docs').rect, { x: 8, y: 8, width: 800, height: 556 });
  assert.deepEqual(paneById(snapshot, 'pane-article').rect, { x: 8, y: 572, width: 800, height: 320 });
  assert.deepEqual(paneById(snapshot, 'pane-video').rect, { x: 816, y: 8, width: 616, height: 884 });
  assert.deepEqual(snapshot.panes.map((pane) => pane.reservesTrafficLights), [true, false, false]);
  assert.deepEqual(snapshot.gutters[0], {
    splitPath: ':0',
    direction: 'horizontal',
    rect: { x: 808, y: 8, width: 8, height: 884 },
    hitRect: { x: 805, y: 8, width: 14, height: 884 },
    ratio: 0.565,
  });
  assert.deepEqual(snapshot.gutters[1], {
    splitPath: '0:0',
    direction: 'vertical',
    rect: { x: 8, y: 564, width: 800, height: 8 },
    hitRect: { x: 8, y: 561, width: 800, height: 14 },
    ratio: 0.635,
  });
});

test('side-mode snapshot reserves the sidebar and drops traffic-light pane insets', () => {
  const side = setTabBarMode(createInitialWorkspace(), 'side');
  const snapshot = snapshotOf(side, true);
  assert.equal(snapshot.tabBarMode, 'side');
  assert.deepEqual(snapshot.topBarRect, ZERO);
  assert.deepEqual(snapshot.sidebarRect, { x: 8, y: 8, width: 216, height: 884 });
  assert.deepEqual(snapshot.workspaceRect, { x: 232, y: 8, width: 1200, height: 884 });
  assert.deepEqual(paneById(snapshot, 'pane-docs').rect, { x: 232, y: 8, width: 673, height: 556 });
  assert.deepEqual(paneById(snapshot, 'pane-video').rect, { x: 913, y: 8, width: 519, height: 884 });
  assert.deepEqual(snapshot.panes.map((pane) => pane.reservesTrafficLights), [false, false, false]);
  assert.deepEqual(snapshot.gutters[0].rect, { x: 905, y: 8, width: 8, height: 884 });
});

test('createTab appends, activates and seeds a single-pane tab', () => {
  const initial = createInitialWorkspace();
  const next = createTab(initial, {
    url: 'https://example.com',
    title: 'Example',
  });
  assert.equal(next.tabs.length, 6);
  assert.equal(next.activeTabId, 'tab-1');
  assert.equal(next.activePaneId, 'pane-1');
  assert.equal(next.nextTabSeq, 2);
  assert.equal(next.nextPaneSeq, 2);
  assert.deepEqual(next.tabs.at(-1), {
    id: 'tab-1',
    title: 'Example',
    root: { type: 'leaf', paneId: 'pane-1' },
    activePaneId: 'pane-1',
    paneFocusOrder: ['pane-1'],
    isPinned: false,
  });
  assert.equal(next.panes['pane-1'].url, 'https://example.com');
  assert.equal(next.panes['pane-1'].title, 'Example');
  assert.equal(initial.tabs.length, 5);

  const snapshot = snapshotOf(next, true);
  assert.deepEqual(snapshot.panes.map((pane) => pane.id), ['pane-1']);
  assert.equal(snapshot.panes[0].isActive, true);
  assert.equal(snapshot.gutters.length, 0);
  assert.equal(snapshot.tabs.at(-1)?.isActive, true);
  assert.equal(snapshot.tabs.at(-1)?.paneCount, 1);

  const background = createTab(initial, { url: 'https://example.org', activate: false });
  assert.equal(background.tabs.length, 6);
  assert.equal(background.activeTabId, 'tab-work-split-tree');
  assert.equal(background.activePaneId, 'pane-docs');
  assert.equal(background.tabs.at(-1)?.id, 'tab-1');
  assert.equal(background.tabs.at(-1)?.title, 'example.org');
  assert.equal(background.panes['pane-1'].url, 'https://example.org');

  const blank = createTab(initial);
  assert.equal(blank.tabs.at(-1)?.title, 'New Tab');
});

test('selectTab switches tabs and remembers each tab active pane', () => {
  let state = focusPane(createInitialWorkspace(), 'pane-video');
  assert.equal(state.activePaneId, 'pane-video');
  state = selectTab(state, 'tab-work-pr-review');
  assert.equal(state.activeTabId, 'tab-work-pr-review');
  assert.equal(state.activePaneId, 'pane-pr');
  assert.equal(selectTab(state, 'tab-work-pr-review'), state);
  assert.equal(selectTab(state, 'missing-tab'), state);
  state = selectTab(state, 'tab-work-split-tree');
  assert.equal(state.activeTabId, 'tab-work-split-tree');
  assert.equal(state.activePaneId, 'pane-video');

  const prSnapshot = snapshotOf(selectTab(createInitialWorkspace(), 'tab-work-pr-review'), true);
  assert.deepEqual(prSnapshot.panes.map((pane) => pane.id), ['pane-pr']);
  assert.equal(prSnapshot.panes[0].isActive, true);
  assert.equal(prSnapshot.gutters.length, 0);
  assert.equal(prSnapshot.tabs.find((tab) => tab.id === 'tab-work-pr-review')?.isActive, true);
  assert.equal(prSnapshot.tabs.find((tab) => tab.id === 'tab-work-split-tree')?.isActive, false);
});

test('closeTab activates a neighbor, cleans up panes, and keeps inactive tabs unaffected', () => {
  const initial = createInitialWorkspace();
  const closed = closeTab(initial, 'tab-work-split-tree');
  assert.equal(closed.tabs.length, 4);
  assert.equal(closed.activeTabId, 'tab-work-pr-review');
  assert.equal(closed.activePaneId, 'pane-pr');
  for (const paneId of ['pane-docs', 'pane-article', 'pane-video']) {
    assert.equal(closed.panes[paneId], undefined);
  }
  assert.equal(closed.panes['pane-pr'].id, 'pane-pr');
  assert.equal(initial.panes['pane-docs'].id, 'pane-docs');
  assert.equal(closeTab(initial, 'missing-tab'), initial);

  const inactive = closeTab(initial, 'tab-reading-return');
  assert.equal(inactive.tabs.length, 4);
  assert.equal(inactive.activeTabId, 'tab-work-split-tree');
  assert.equal(inactive.activePaneId, 'pane-docs');
  assert.equal(inactive.panes['pane-reading'], undefined);
});

test('closeTab auto-creates a fresh tab when the last tab closes', () => {
  let state = createInitialWorkspace();
  for (const tab of [...state.tabs]) {
    state = closeTab(state, tab.id);
  }
  assert.equal(state.tabs.length, 1);
  assert.equal(state.tabs[0].id, 'tab-1');
  assert.equal(state.tabs[0].title, 'New Tab');
  assert.deepEqual(state.tabs[0].root, { type: 'leaf', paneId: 'pane-1' });
  assert.equal(state.activeTabId, 'tab-1');
  assert.equal(state.activePaneId, 'pane-1');
  assert.deepEqual(Object.keys(state.panes), ['pane-1']);
  assert.equal(state.nextTabSeq, 2);
  assert.equal(state.nextPaneSeq, 2);
});

test('toggleTabBar hides to the last visible mode and toggleTabBarOrientation flips top/side', () => {
  const top = createInitialWorkspace();
  const hiddenFromTop = toggleTabBar(top);
  assert.equal(hiddenFromTop.tabBarMode, 'hidden');
  assert.equal(hiddenFromTop.lastVisibleTabBarMode, 'top');
  assert.equal(toggleTabBar(hiddenFromTop).tabBarMode, 'top');

  const side = setTabBarMode(top, 'side');
  assert.equal(side.lastVisibleTabBarMode, 'side');
  const hiddenFromSide = toggleTabBar(side);
  assert.equal(hiddenFromSide.tabBarMode, 'hidden');
  assert.equal(hiddenFromSide.lastVisibleTabBarMode, 'side');
  assert.equal(toggleTabBar(hiddenFromSide).tabBarMode, 'side');
  assert.equal(setTabBarMode(side, 'side'), side);

  const topToSide = toggleTabBarOrientation(top);
  assert.equal(topToSide.tabBarMode, 'side');
  assert.equal(topToSide.lastVisibleTabBarMode, 'side');
  const sideToTop = toggleTabBarOrientation(topToSide);
  assert.equal(sideToTop.tabBarMode, 'top');
  assert.equal(sideToTop.lastVisibleTabBarMode, 'top');

  const hiddenTopFlip = toggleTabBarOrientation(hiddenFromTop);
  assert.equal(hiddenTopFlip.tabBarMode, 'hidden');
  assert.equal(hiddenTopFlip.lastVisibleTabBarMode, 'side');
  assert.equal(toggleTabBar(hiddenTopFlip).tabBarMode, 'side');

  const hiddenSideFlip = toggleTabBarOrientation(hiddenFromSide);
  assert.equal(hiddenSideFlip.tabBarMode, 'hidden');
  assert.equal(hiddenSideFlip.lastVisibleTabBarMode, 'top');
  assert.equal(toggleTabBar(hiddenSideFlip).tabBarMode, 'top');

  const hiddenViaSet = setTabBarMode(side, 'hidden');
  assert.equal(hiddenViaSet.tabBarMode, 'hidden');
  assert.equal(hiddenViaSet.lastVisibleTabBarMode, 'side');
});

test('resizeSidebar rounds and clamps to 180..280 immutably', () => {
  const initial = createInitialWorkspace();
  assert.equal(resizeSidebar(initial, 150).sidebarWidth, 180);
  assert.equal(resizeSidebar(initial, 500).sidebarWidth, 280);
  assert.equal(resizeSidebar(initial, 240.6).sidebarWidth, 241);
  assert.equal(resizeSidebar(initial, 216), initial);
  assert.equal(resizeSidebar(initial, Number.NaN), initial);
  assert.equal(initial.sidebarWidth, 216);
  const wide = resizeSidebar(setTabBarMode(initial, 'side'), 280);
  assert.deepEqual(snapshotOf(wide, true).workspaceRect, {
    x: 296,
    y: 8,
    width: 1136,
    height: 884,
  });
});

test('splitPane creates a new pane, splits at 0.5 and focuses the new pane', () => {
  const initial = createInitialWorkspace();
  const initialBefore = JSON.stringify(initial);
  const split = splitPane(initial, 'pane-docs', 'horizontal', 'https://example.com/split');
  assert.equal(split.tabs.length, 5);
  assert.equal(split.nextPaneSeq, 2);
  assert.equal(split.activePaneId, 'pane-1');
  assert.equal(split.tabs[0].activePaneId, 'pane-1');
  assert.equal(split.panes['pane-1'].url, 'https://example.com/split');
  assert.equal(split.panes['pane-1'].title, 'New Tab');
  assert.equal(JSON.stringify(initial), initialBefore);

  const snapshot = snapshotOf(split, true);
  assert.deepEqual(snapshot.panes.map((pane) => pane.id), [
    'pane-docs',
    'pane-1',
    'pane-article',
    'pane-video',
  ]);
  assert.deepEqual(paneById(snapshot, 'pane-docs').rect, { x: 8, y: 52, width: 396, height: 528 });
  assert.deepEqual(paneById(snapshot, 'pane-1').rect, { x: 412, y: 52, width: 396, height: 528 });
  assert.equal(paneById(snapshot, 'pane-1').isActive, true);
  assert.equal(paneById(snapshot, 'pane-docs').isActive, false);
  assert.deepEqual(paneById(snapshot, 'pane-article').rect, { x: 8, y: 588, width: 800, height: 304 });
  assert.deepEqual(paneById(snapshot, 'pane-video').rect, { x: 816, y: 52, width: 616, height: 840 });
  assert.deepEqual(snapshot.gutters.map((gutter) => gutter.splitPath), [':0', '0:0', '0.0:0']);
  assert.deepEqual(snapshot.gutters[2], {
    splitPath: '0.0:0',
    direction: 'horizontal',
    rect: { x: 404, y: 52, width: 8, height: 528 },
    hitRect: { x: 401, y: 52, width: 14, height: 528 },
    ratio: 0.5,
  });
  assert.equal(splitPane(initial, 'missing', 'horizontal'), initial);

  const oneTab = createTab(createInitialWorkspace());
  const vertical = splitPane(oneTab, 'pane-1', 'vertical');
  assert.equal(vertical.nextPaneSeq, 3);
  assert.equal(vertical.activePaneId, 'pane-2');
  assert.deepEqual(vertical.tabs.at(-1)?.root, {
    type: 'split',
    direction: 'vertical',
    weights: [0.5, 0.5],
    children: [{ type: 'leaf', paneId: 'pane-1' }, { type: 'leaf', paneId: 'pane-2' }],
  });
});

test('closePane collapses the parent split so the sibling reflows', () => {
  const snapshot = snapshotOf(closePane(createInitialWorkspace(), 'pane-docs'), true);
  assert.deepEqual(snapshot.panes.map((pane) => pane.id), ['pane-article', 'pane-video']);
  assert.deepEqual(snapshot.panes[0].rect, { x: 8, y: 52, width: 800, height: 840 });
  assert.deepEqual(snapshot.panes[1].rect, { x: 816, y: 52, width: 616, height: 840 });
  assert.equal(snapshot.activePaneId, 'pane-article');
  assert.equal(snapshot.panes[0].isActive, true);
  assert.deepEqual(snapshot.gutters.map((gutter) => gutter.splitPath), [':0']);

  const focused = focusPane(createInitialWorkspace(), 'pane-video');
  const closedDocs = closePane(focused, 'pane-docs');
  assert.equal(closedDocs.activePaneId, 'pane-video');
  assert.deepEqual(collectLeafIds(closedDocs.tabs[0].root), ['pane-article', 'pane-video']);

  const inactiveTabPane = closePane(createInitialWorkspace(), 'pane-pr');
  assert.equal(inactiveTabPane.tabs.length, 4);
  assert.equal(
    inactiveTabPane.tabs.some((tab) => tab.id === 'tab-work-pr-review'),
    false,
  );
  assert.equal(inactiveTabPane.panes['pane-pr'], undefined);
  assert.equal(inactiveTabPane.activeTabId, 'tab-work-split-tree');
  const base = createInitialWorkspace();
  assert.equal(closePane(base, 'missing'), base);
});

test('closing the last pane in the last tab replaces it with a fresh tab', () => {
  let state = createInitialWorkspace();
  for (const tab of [...state.tabs]) {
    if (tab.id !== 'tab-work-split-tree') state = closeTab(state, tab.id);
  }
  assert.equal(state.tabs.length, 1);
  state = closePane(state, 'pane-docs');
  assert.deepEqual(collectLeafIds(state.tabs[0].root), ['pane-article', 'pane-video']);
  state = closePane(state, 'pane-article');
  assert.deepEqual(collectLeafIds(state.tabs[0].root), ['pane-video']);
  state = closePane(state, 'pane-video');
  assert.equal(state.tabs.length, 1);
  assert.equal(state.tabs[0].id, 'tab-1');
  assert.equal(state.activeTabId, 'tab-1');
  assert.equal(state.activePaneId, 'pane-1');
  assert.deepEqual(Object.keys(state.panes), ['pane-1']);
  assert.equal(state.nextTabSeq, 2);
  assert.equal(state.nextPaneSeq, 2);
});

test('focusPane switches tabs when needed and no-ops for invalid or already active panes', () => {
  const initial = createInitialWorkspace();
  const focused = focusPane(initial, 'pane-pr');
  assert.equal(focused.activeTabId, 'tab-work-pr-review');
  assert.equal(focused.activePaneId, 'pane-pr');
  assert.equal(
    focused.tabs.find((tab) => tab.id === 'tab-work-pr-review')?.activePaneId,
    'pane-pr',
  );
  assert.equal(focusPane(initial, 'pane-docs'), initial);
  assert.equal(focusPane(initial, 'missing'), initial);
});

test('focusPaneInDirection moves geometrically across the split tree', () => {
  const initial = createInitialWorkspace();
  assert.equal(focusPaneInDirection(initial, 'right', WINDOW).activePaneId, 'pane-video');
  assert.equal(focusPaneInDirection(initial, 'bottom', WINDOW).activePaneId, 'pane-article');
  assert.equal(focusPaneInDirection(initial, 'left', WINDOW), initial);
  assert.equal(focusPaneInDirection(initial, 'top', WINDOW), initial);

  const article = focusPane(initial, 'pane-article');
  assert.equal(focusPaneInDirection(article, 'top', WINDOW).activePaneId, 'pane-docs');
  assert.equal(focusPaneInDirection(article, 'right', WINDOW).activePaneId, 'pane-video');

  const video = focusPane(initial, 'pane-video');
  assert.equal(video.activePaneId, 'pane-video');
  // pane-video spans the full right edge: left picks pane-docs (63.5% > 36.5% overlap);
  // nothing lies strictly above, below, or right of pane-video.
  assert.equal(focusPaneInDirection(video, 'left', WINDOW).activePaneId, 'pane-docs');
  assert.equal(focusPaneInDirection(video, 'top', WINDOW), video);
  assert.equal(focusPaneInDirection(video, 'up', WINDOW), video);
  assert.equal(focusPaneInDirection(video, 'bottom', WINDOW), video);
  assert.equal(focusPaneInDirection(video, 'down', WINDOW), video);
  assert.equal(focusPaneInDirection(video, 'right', WINDOW), video);
});

test('updatePaneMeta patches url, title, favicon, loading, history and audio immutably', () => {
  const initial = createInitialWorkspace();
  const updated = updatePaneMeta(initial, 'pane-docs', {
    url: 'https://example.com/docs',
    title: 'Docs Updated',
    faviconUrl: 'https://example.com/favicon.ico',
    isLoading: true,
    canGoBack: true,
    canGoForward: true,
    isAudible: true,
    isMuted: true,
  });
  const pane = updated.panes['pane-docs'];
  assert.equal(pane.url, 'https://example.com/docs');
  assert.equal(pane.title, 'Docs Updated');
  assert.equal(pane.faviconUrl, 'https://example.com/favicon.ico');
  assert.equal(pane.isLoading, true);
  assert.equal(pane.canGoBack, true);
  assert.equal(pane.canGoForward, true);
  assert.equal(pane.isAudible, true);
  assert.equal(pane.isMuted, true);
  assert.equal(initial.panes['pane-docs'].title, 'NSSplitView');

  const snapshot = snapshotOf(updated, true);
  const docs = paneById(snapshot, 'pane-docs');
  assert.equal(docs.url, 'https://example.com/docs');
  assert.equal(docs.title, 'Docs Updated');
  assert.equal(docs.faviconUrl, 'https://example.com/favicon.ico');
  assert.equal(docs.isLoading, true);
  assert.equal(docs.canGoBack, true);
  assert.equal(docs.canGoForward, true);
  assert.equal(docs.isAudible, true);
  assert.equal(docs.isMuted, true);
  assert.equal(snapshot.tabs[0].faviconUrl, 'https://example.com/favicon.ico');
  assert.equal(snapshot.tabs[0].isAudible, true);

  const cleared = updatePaneMeta(updated, 'pane-docs', { faviconUrl: null });
  assert.equal(cleared.panes['pane-docs'].faviconUrl, undefined);
  assert.equal(snapshotOf(cleared, true).panes[0].faviconUrl, undefined);
  assert.equal(snapshotOf(cleared, true).tabs[0].faviconUrl, undefined);
  assert.equal(updatePaneMeta(initial, 'pane-docs', { title: 'NSSplitView' }), initial);
  assert.equal(updatePaneMeta(initial, 'missing', { title: 'x' }), initial);
  const radioOff = updatePaneMeta(initial, 'pane-radio', { isAudible: false });
  assert.equal(
    snapshotOf(radioOff, true).tabs.find((tab) => tab.id === 'tab-media-lofi')?.isAudible,
    false,
  );
});

test('resizeGutter moves the root split by pixel delta and clamps to minimum pane widths', () => {
  const hidden = setTabBarMode(createInitialWorkspace(), 'hidden');
  const moved = resizeGutter(hidden, '', 100, WINDOW);
  assert.ok(moved.tabs[0]!.root?.type === 'split');
  assert.ok(Math.abs(moved.tabs[0]!.root.weights[0]! - (0.565 + 100 / 1416)) < 1e-9);
  assert.equal(hidden.tabs[0]!.root?.type === 'split' ? hidden.tabs[0]!.root.weights[0] : 0, 0.565);
  const movedSnap = snapshotOf(moved, true);
  assert.deepEqual(paneById(movedSnap, 'pane-docs').rect, { x: 8, y: 8, width: 900, height: 556 });
  assert.deepEqual(paneById(movedSnap, 'pane-video').rect, { x: 916, y: 8, width: 516, height: 884 });
  assert.deepEqual(movedSnap.gutters[0].rect, { x: 908, y: 8, width: 8, height: 884 });

  const minSnap = snapshotOf(resizeGutter(hidden, '', -5000, WINDOW), true);
  assert.equal(paneById(minSnap, 'pane-docs').rect.width, 220);
  assert.equal(paneById(minSnap, 'pane-article').rect.width, 220);
  assert.deepEqual(paneById(minSnap, 'pane-video').rect, { x: 236, y: 8, width: 1196, height: 884 });
  assert.ok(Math.abs(minSnap.gutters[0].ratio - 220 / 1416) < 1e-9);
  assert.equal(minSnap.gutters[0].rect.x, 228);

  const maxSnap = snapshotOf(resizeGutter(hidden, '', 5000, WINDOW), true);
  assert.equal(paneById(maxSnap, 'pane-docs').rect.width, 1196);
  assert.equal(paneById(maxSnap, 'pane-video').rect.width, 220);
  assert.ok(Math.abs(maxSnap.gutters[0].ratio - (1 - 220 / 1416)) < 1e-9);
});

test('resizeGutter clamps a vertical gutter to minimum pane heights', () => {
  const hidden = setTabBarMode(createInitialWorkspace(), 'hidden');
  const normal = snapshotOf(resizeGutter(hidden, '0', 100, WINDOW), true);
  assert.equal(paneById(normal, 'pane-docs').rect.height, 656);
  assert.equal(paneById(normal, 'pane-article').rect.height, 220);
  assert.deepEqual(paneById(normal, 'pane-article').rect, { x: 8, y: 672, width: 800, height: 220 });
  assert.deepEqual(normal.gutters[1].rect, { x: 8, y: 664, width: 800, height: 8 });

  const minSnap = snapshotOf(resizeGutter(hidden, '0', -5000, WINDOW), true);
  assert.equal(paneById(minSnap, 'pane-docs').rect.height, 140);
  assert.equal(paneById(minSnap, 'pane-article').rect.height, 736);
  assert.deepEqual(paneById(minSnap, 'pane-article').rect, { x: 8, y: 156, width: 800, height: 736 });

  const maxSnap = snapshotOf(resizeGutter(hidden, '0', 5000, WINDOW), true);
  assert.equal(paneById(maxSnap, 'pane-docs').rect.height, 736);
  assert.equal(paneById(maxSnap, 'pane-article').rect.height, 140);
});

test('chained same-axis splits create equal n-ary containers and neighbor-only gutter resize leaves other siblings untouched', () => {
  let state = setTabBarMode(createInitialWorkspace(), 'hidden');
  state = createTab(state, { url: 'https://a.example', title: 'A' });
  const p1 = state.activePaneId;
  state = splitPane(state, p1, 'horizontal', 'https://b.example');
  const p2 = state.activePaneId;
  state = splitPane(state, p2, 'horizontal', 'https://c.example');
  const p3 = state.activePaneId;

  // 3-way equal split: single flat horizontal container with weights [1/3, 1/3, 1/3]
  const tab3 = state.tabs.at(-1)!;
  assert.ok(tab3.root && tab3.root.type === 'split');
  assert.equal(tab3.root.direction, 'horizontal');
  assert.equal(tab3.root.children.length, 3);
  assert.ok(tab3.root.weights.every((w) => Math.abs(w - 1 / 3) < 1e-12));
  const snap3 = snapshotOf(state, true);
  assert.deepEqual(snap3.panes.map((p) => p.id), [p1, p2, p3]);
  assert.deepEqual(snap3.panes.map((p) => p.rect.width), [469, 470, 469]);
  assert.deepEqual(snap3.gutters.map((g) => g.splitPath), [':0', ':1']);

  // Dragging gutter ':0' between p1 and p2 modifies ONLY p1 & p2, leaving p3 pixel-identical
  const resized = resizeGutter(state, ':0', 100, WINDOW);
  const resizedRoot = resized.tabs.at(-1)!.root;
  assert.ok(resizedRoot && resizedRoot.type === 'split');
  assert.ok(Math.abs(resizedRoot.weights[2]! - 1 / 3) < 1e-12);
  assert.ok(Math.abs(resizedRoot.weights[0]! + resizedRoot.weights[1]! - 2 / 3) < 1e-12);
  const resizedSnap = snapshotOf(resized, true);
  assert.deepEqual(resizedSnap.panes[2]!.rect, snap3.panes[2]!.rect);
  assert.equal(resizedSnap.panes[0]!.rect.width, snap3.panes[0]!.rect.width + 100);
  assert.equal(resizedSnap.panes[1]!.rect.width, snap3.panes[1]!.rect.width - 100);

  // Clamping gutter ':0' left clamps p1 to MIN_PANE_WIDTH (220) while leaving p3 untouched
  const clampedLeft = snapshotOf(resizeGutter(state, ':0', -5000, WINDOW), true);
  assert.equal(clampedLeft.panes[0]!.rect.width, 220);
  assert.deepEqual(clampedLeft.panes[2]!.rect, snap3.panes[2]!.rect);

  // 4-way equal split: weights [0.25, 0.25, 0.25, 0.25] -> [350, 350, 350, 350]
  const state4 = splitPane(resized, p3, 'horizontal', 'https://d.example');
  const snap4 = snapshotOf(state4, true);
  assert.deepEqual(snap4.panes.map((p) => p.rect.width), [350, 350, 350, 350]);

  // Closing a pane from the 4-pane row re-equalizes remaining 3 siblings to 1/3 each
  const afterClose = closePane(state4, p2);
  const snapAfterClose = snapshotOf(afterClose, true);
  assert.deepEqual(snapAfterClose.panes.map((p) => p.rect.width), [469, 470, 469]);

  // Closing another re-equalizes remaining 2 siblings to 1/2 each
  const afterClose2 = closePane(afterClose, p3);
  const snapAfterClose2 = snapshotOf(afterClose2, true);
  assert.deepEqual(snapAfterClose2.panes.map((p) => p.rect.width), [708, 708]);
});

test('resizeGutter respects nested orthogonal split minimum extents', () => {
  let nested = setTabBarMode(createInitialWorkspace(), 'hidden');
  nested = createTab(nested, { url: 'https://nested.example', title: 'Nested' });
  nested = splitPane(nested, 'pane-1', 'horizontal');
  nested = splitPane(nested, 'pane-1', 'vertical');
  nested = splitPane(nested, 'pane-1', 'horizontal');
  // Left column contains V([H([pane-1, pane-4]), pane-3]) -> min width of left column is 220 + 8 + 220 = 448
  const snapshot = snapshotOf(resizeGutter(nested, ':0', -5000, WINDOW), true);
  assert.equal(paneById(snapshot, 'pane-1').rect.width, 220);
  assert.equal(paneById(snapshot, 'pane-4').rect.width, 220);
  assert.equal(paneById(snapshot, 'pane-2').rect.width, 968);
  assert.ok(Math.abs(snapshot.gutters[0]!.ratio - 448 / 1416) < 1e-9);
});

test('resizeGutter rejects invalid paths, zero delta, single panes and impossible windows', () => {
  const hidden = setTabBarMode(createInitialWorkspace(), 'hidden');
  assert.equal(resizeGutter(hidden, 'bad', 50, WINDOW), hidden);
  assert.equal(resizeGutter(hidden, '0.1', 50, WINDOW), hidden);
  assert.equal(resizeGutter(hidden, '1', 50, WINDOW), hidden);
  assert.equal(resizeGutter(hidden, '', Number.NaN, WINDOW), hidden);
  assert.equal(resizeGutter(hidden, '', 0, WINDOW), hidden);
  assert.equal(resizeGutter(hidden, '', 50, { width: 200, height: 200 }), hidden);
  const singlePane = createTab(hidden);
  assert.equal(resizeGutter(singlePane, '', 50, WINDOW), singlePane);
});

test('requestUrlFocus increments a monotonically increasing request id and can be cleared', () => {
  const initial = createInitialWorkspace();
  assert.equal(snapshotOf(initial, true).urlFocusRequestId, undefined);
  const first = requestUrlFocus(initial);
  assert.equal(first.urlFocusRequestId, 1);
  const firstSnapshot = snapshotOf(first, true);
  assert.equal(firstSnapshot.urlFocusRequestId, 1);
  assert.equal('urlFocusRequestId' in firstSnapshot, true);
  const second = requestUrlFocus(first);
  assert.equal(second.urlFocusRequestId, 2);
  assert.equal(snapshotOf(second, true).urlFocusRequestId, 2);
  const cleared = clearUrlFocusRequest(second);
  assert.equal(cleared.urlFocusRequestId, undefined);
  assert.equal('urlFocusRequestId' in snapshotOf(cleared, true), false);
  assert.equal(clearUrlFocusRequest(cleared), cleared);
});

test('computeDragOverlaySnapshot builds the design overlay with target cluster and edge targets', () => {
  const hidden = setTabBarMode(createInitialWorkspace(), 'hidden');
  assert.equal(computeDragOverlaySnapshot(hidden, WINDOW, true, null), null);

  const overlay = computeDragOverlaySnapshot(hidden, WINDOW, true, {
    draggedPaneId: 'pane-video',
    pointer: { x: 100, y: 100 },
  });
  assert.ok(overlay);
  assert.equal(overlay.active, true);
  assert.equal(overlay.draggedPaneId, 'pane-video');
  assert.equal(overlay.draggedTitle, 'Night Harbor · S1:E4');
  assert.equal(overlay.draggedFaviconUrl, undefined);
  assert.deepEqual(overlay.sourceRect, { x: 816, y: 8, width: 616, height: 884 });
  assert.equal(overlay.sourceReflowLabel, '2 panes reflow to 1424 × 884');
  assert.deepEqual(overlay.pointer, { x: 100, y: 100 });
  assert.equal(overlay.hoveredPaneId, 'pane-docs');
  assert.equal(overlay.targets.length, 9);
  assert.equal(overlay.shiftPressed, false);
  assert.deepEqual(overlay.activeDrop, {
    kind: 'pane-left',
    targetPaneId: 'pane-docs',
    previewRect: { x: 8, y: 8, width: 708, height: 556 },
    remainderRect: { x: 724, y: 8, width: 708, height: 556 },
    label: 'Split left · 708 × 556',
  });
  assert.equal(overlay.targets.filter((target) => target.active).length, 1);
  assert.equal(overlay.targets.find((target) => target.kind === 'pane-left')?.active, true);
  assert.equal(
    overlay.targets.find((target) => target.kind === 'pane-left')?.targetPaneId,
    'pane-docs',
  );

  const shifted = computeDragOverlaySnapshot(hidden, WINDOW, true, {
    draggedPaneId: 'pane-video',
    pointer: { x: 100, y: 100 },
    shiftPressed: true,
  });
  assert.ok(shifted);
  assert.equal(shifted.shiftPressed, true);
  assert.deepEqual(shifted.activeDrop, {
    kind: 'pane-swap',
    targetPaneId: 'pane-docs',
    previewRect: { x: 8, y: 8, width: 800, height: 556 },
    label: 'Swap pane',
  });
  assert.equal(shifted.activeDrop?.remainderRect, undefined);
  assert.equal(shifted.targets.find((target) => target.kind === 'pane-swap')?.active, true);
});

test('computeDragOverlaySnapshot reflects sibling reflow and single-pane safety', () => {
  const hidden = setTabBarMode(createInitialWorkspace(), 'hidden');
  const docsOverlay = computeDragOverlaySnapshot(hidden, WINDOW, true, {
    draggedPaneId: 'pane-docs',
    pointer: { x: 700, y: 800 },
  });
  assert.ok(docsOverlay);
  assert.equal(docsOverlay.draggedTitle, 'NSSplitView');
  assert.deepEqual(docsOverlay.sourceRect, { x: 8, y: 8, width: 800, height: 556 });
  assert.equal(
    docsOverlay.sourceReflowLabel,
    'The Quiet Return of the Tiling Window reflows to 800 × 884',
  );
  assert.equal(docsOverlay.hoveredPaneId, 'pane-article');
  // Removing pane-docs leaves H([pane-article, pane-video]); dropping pane-docs to pane-right
  // of pane-article joins the root horizontal container as 3 equal columns (469 / 470 / 469).
  assert.deepEqual(docsOverlay.activeDrop, {
    kind: 'pane-right',
    targetPaneId: 'pane-article',
    previewRect: { x: 485, y: 8, width: 470, height: 884 },
    remainderRect: { x: 8, y: 8, width: 469, height: 884 },
    label: 'Split right · 470 × 884',
  });

  const prActive = selectTab(hidden, 'tab-work-pr-review');
  assert.equal(
    computeDragOverlaySnapshot(prActive, WINDOW, true, {
      draggedPaneId: 'pane-docs',
      pointer: { x: 100, y: 100 },
    }),
    null,
  );
  assert.equal(
    computeDragOverlaySnapshot(hidden, WINDOW, true, {
      draggedPaneId: 'missing',
      pointer: { x: 100, y: 100 },
    }),
    null,
  );

  const single = createTab(hidden, { url: 'https://solo.example', title: 'Solo' });
  const soloOverlay = computeDragOverlaySnapshot(single, WINDOW, true, {
    draggedPaneId: 'pane-1',
    pointer: { x: 100, y: 100 },
  });
  assert.ok(soloOverlay);
  assert.equal(soloOverlay.active, true);
  assert.equal(soloOverlay.draggedTitle, 'Solo');
  assert.deepEqual(soloOverlay.targets, []);
  assert.equal(soloOverlay.activeDrop, null);
  assert.equal(soloOverlay.hoveredPaneId, null);
  assert.equal(soloOverlay.sourceReflowLabel, 'No reflow');
  assert.deepEqual(soloOverlay.sourceRect, { x: 8, y: 8, width: 1424, height: 884 });
});

test('computeDragOverlaySnapshot carries dragged pane favicon metadata', () => {
  const hidden = setTabBarMode(createInitialWorkspace(), 'hidden');
  const withFavicon = updatePaneMeta(hidden, 'pane-video', {
    faviconUrl: 'https://tilde.browser/favicon.png',
  });
  const overlay = computeDragOverlaySnapshot(withFavicon, WINDOW, true, {
    draggedPaneId: 'pane-video',
    pointer: { x: 100, y: 100 },
  });
  assert.ok(overlay);
  assert.equal(overlay.draggedFaviconUrl, 'https://tilde.browser/favicon.png');
});

test('WorkspaceEngine namespace exposes all state operations', () => {
  const state = WorkspaceEngine.createInitial();
  assert.equal(state.tabBarMode, 'top');
  assert.equal(
    WorkspaceEngine.computeWorkspaceSnapshot(state, WINDOW, true).activeTabId,
    state.activeTabId,
  );
  assert.equal(WorkspaceEngine.toggleTabBar(state).tabBarMode, 'hidden');
  assert.equal(typeof WorkspaceEngine.splitPane, 'function');
  assert.equal(typeof WorkspaceEngine.closePane, 'function');
  assert.equal(typeof WorkspaceEngine.resizeGutter, 'function');
  assert.equal(typeof WorkspaceEngine.computeDragOverlaySnapshot, 'function');
  assert.equal(typeof WorkspaceEngine.renameTab, 'function');
});

test('new single-pane tab automatically derives title from live pane metadata and URL fallback', () => {
  let state = createTab(createInitialWorkspace());
  const tabId = state.activeTabId;
  const paneId = state.activePaneId;

  assert.equal(state.tabs.find((t) => t.id === tabId)?.title, 'New Tab');
  assert.equal(state.tabs.find((t) => t.id === tabId)?.customTitle, undefined);
  assert.equal(snapshotOf(state, true).tabs.find((t) => t.id === tabId)?.hasCustomTitle, undefined);

  // Navigating sets URL -> hostname fallback before real <title> arrives
  state = updatePaneMeta(state, paneId, { url: 'https://www.github.com/electron/electron' });
  assert.equal(state.tabs.find((t) => t.id === tabId)?.title, 'github.com');
  assert.equal(snapshotOf(state, true).tabs.find((t) => t.id === tabId)?.title, 'github.com');

  // Real page title arrives -> tab title updates immediately
  state = updatePaneMeta(state, paneId, { title: 'electron/electron · GitHub' });
  assert.equal(state.tabs.find((t) => t.id === tabId)?.title, 'electron/electron · GitHub');
  assert.equal(
    snapshotOf(state, true).tabs.find((t) => t.id === tabId)?.title,
    'electron/electron · GitHub',
  );

  // Navigating back to about:blank with empty title reverts cleanly to 'New Tab'
  state = updatePaneMeta(state, paneId, { url: 'about:blank', title: '' });
  assert.equal(state.tabs.find((t) => t.id === tabId)?.title, 'New Tab');
});

test('multi-pane unrenamed tab follows active pane title across splits, focus, float, dock, and close', () => {
  let state = createTab(createInitialWorkspace());
  const tabId = state.activeTabId;
  const paneA = state.activePaneId;
  state = updatePaneMeta(state, paneA, {
    url: 'https://developer.mozilla.org/en-US/docs/Web/API',
    title: 'MDN Web APIs',
  });
  assert.equal(state.tabs.find((t) => t.id === tabId)?.title, 'MDN Web APIs');

  // Splitting into a blank pane keeps the first titled pane as fallback instead of flashing 'New Tab'
  state = splitPane(state, paneA, 'horizontal');
  const paneB = state.activePaneId;
  assert.notEqual(paneB, paneA);
  assert.equal(state.tabs.find((t) => t.id === tabId)?.title, 'MDN Web APIs');

  // Loading a real title in paneB updates the tab because paneB is active
  state = updatePaneMeta(state, paneB, {
    url: 'https://react.dev/reference/react',
    title: 'React Reference',
  });
  assert.equal(state.tabs.find((t) => t.id === tabId)?.title, 'React Reference');

  // Switching focus back to paneA updates the tab title immediately
  state = focusPane(state, paneA);
  assert.equal(state.tabs.find((t) => t.id === tabId)?.title, 'MDN Web APIs');

  // Floating and re-docking paneB keeps title tracking accurate
  state = floatPane(state, paneB, { x: 160, y: 120, width: 480, height: 320 }, WINDOW);
  assert.equal(state.tabs.find((t) => t.id === tabId)?.title, 'React Reference');
  state = dockFloatingPane(state, paneB, paneA, 'right');
  assert.equal(state.tabs.find((t) => t.id === tabId)?.title, 'React Reference');

  // Closing active paneB reverts the tab title to remaining paneA
  state = closePane(state, paneB);
  assert.equal(state.tabs.find((t) => t.id === tabId)?.title, 'MDN Web APIs');

  // Duplicating pane preserves title sync
  state = duplicatePane(state, paneA, 'vertical');
  assert.equal(state.tabs.find((t) => t.id === tabId)?.title, 'MDN Web APIs');
});

test('renameTab locks custom title across updates, splits, duplicateTab, close/reopen, serialization, and resets on empty string', () => {
  let state = createTab(createInitialWorkspace());
  const tabId = state.activeTabId;
  const paneA = state.activePaneId;
  state = updatePaneMeta(state, paneA, {
    url: 'https://example.com/a',
    title: 'Alpha Docs',
  });

  // Rename with surrounding whitespace -> trimmed & locked
  state = renameTab(state, tabId, '  Sprint Board  ');
  assert.equal(state.tabs.find((t) => t.id === tabId)?.title, 'Sprint Board');
  assert.equal(state.tabs.find((t) => t.id === tabId)?.customTitle, 'Sprint Board');
  assert.equal(snapshotOf(state, true).tabs.find((t) => t.id === tabId)?.hasCustomTitle, true);

  // Pane title updates, splits, and focus changes do not overwrite customTitle
  state = updatePaneMeta(state, paneA, { title: 'Changed Alpha' });
  state = splitPane(state, paneA, 'horizontal', 'https://example.com/b');
  const paneB = state.activePaneId;
  state = updatePaneMeta(state, paneB, { title: 'Beta Spec' });
  state = focusPane(state, paneA);
  state = focusPane(state, paneB);
  assert.equal(state.tabs.find((t) => t.id === tabId)?.title, 'Sprint Board');
  assert.equal(snapshotOf(state, true).tabs.find((t) => t.id === tabId)?.title, 'Sprint Board');

  // duplicateTab preserves customTitle
  const dupState = duplicateTab(state, tabId);
  const dupTabId = dupState.activeTabId;
  assert.notEqual(dupTabId, tabId);
  assert.equal(dupState.tabs.find((t) => t.id === dupTabId)?.customTitle, 'Sprint Board');
  assert.equal(dupState.tabs.find((t) => t.id === dupTabId)?.title, 'Sprint Board');
  assert.equal(snapshotOf(dupState, true).tabs.find((t) => t.id === dupTabId)?.hasCustomTitle, true);

  // closeTab + reopenLastClosed preserves customTitle
  const closed = closeTab(state, tabId);
  const reopened = reopenLastClosed(closed, WINDOW);
  const reopenedTab = reopened.tabs.find((t) => t.id === reopened.activeTabId)!;
  assert.equal(reopenedTab.customTitle, 'Sprint Board');
  assert.equal(reopenedTab.title, 'Sprint Board');

  // serializeWorkspace + deserializeWorkspace preserves customTitle (and auto-derives unrenamed tabs)
  const serialized = serializeWorkspace(state);
  const restored = deserializeWorkspace(JSON.stringify(serialized));
  const restoredTab = restored.tabs.find((t) => t.id === tabId)!;
  assert.equal(restoredTab.customTitle, 'Sprint Board');
  assert.equal(restoredTab.title, 'Sprint Board');

  // Empty or whitespace rename clears customTitle and immediately reverts to active pane's live title
  const reset = renameTab(state, tabId, '   ');
  const resetTab = reset.tabs.find((t) => t.id === tabId)!;
  assert.equal(resetTab.customTitle, undefined);
  assert.equal(resetTab.title, 'Beta Spec');
  assert.equal(snapshotOf(reset, true).tabs.find((t) => t.id === tabId)?.hasCustomTitle, undefined);

  // After reset, focus changes resume automatic tab title updates
  const refocused = focusPane(reset, paneA);
  assert.equal(refocused.tabs.find((t) => t.id === tabId)?.title, 'Changed Alpha');
});
