import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FLOATING_HEADER_HEIGHT,
  FLOATING_MIN_HEIGHT,
  FLOATING_MIN_WIDTH,
  FLOATING_PANE_TOKENS,
  WorkspaceEngine,
  clampFloatingRect,
  closePane,
  closeTab,
  collectLeafIds,
  computeFloatingPaneGeometry,
  computeWindowLayout,
  computeWorkspaceSnapshot,
  createInitialWorkspace,
  createTab,
  defaultFloatingPaneRect,
  dockFloatingPane,
  floatPane,
  focusFloatingPane,
  focusPane,
  moveFloatingPane,
  resizeFloatingPane,
  selectTab,
  setCommandBarOpen,
  setFloatingPaneAlwaysOnTop,
  setTabBarMode,
  splitPane,
  updatePaneMeta,
} from '../src/index.ts';

const WINDOW = { width: 1440, height: 900 };

test('FLOATING_PANE_TOKENS and layout constants expose expected Slice 2 values', () => {
  assert.equal(FLOATING_PANE_TOKENS.headerHeight, 28);
  assert.equal(FLOATING_PANE_TOKENS.minWidth, 320);
  assert.equal(FLOATING_PANE_TOKENS.minHeight, 200);
  assert.equal(FLOATING_HEADER_HEIGHT, 28);
  assert.equal(FLOATING_MIN_WIDTH, 320);
  assert.equal(FLOATING_MIN_HEIGHT, 200);
});

test('clampFloatingRect enforces min size 320x200 and viewport bounds', () => {
  const ws = computeWindowLayout(WINDOW, 'top', 216).workspaceRect;
  const tooSmall = clampFloatingRect({ x: 100, y: 100, width: 120, height: 80 }, ws);
  assert.deepEqual(tooSmall, { x: 100, y: 100, width: 320, height: 200 });

  const offTopLeft = clampFloatingRect({ x: -200, y: -50, width: 400, height: 300 }, ws);
  assert.deepEqual(offTopLeft, { x: ws.x, y: ws.y, width: 400, height: 300 });

  const offBottomRight = clampFloatingRect({ x: 3000, y: 3000, width: 400, height: 300 }, ws);
  assert.deepEqual(offBottomRight, {
    x: ws.x + ws.width - 400,
    y: ws.y + ws.height - 300,
    width: 400,
    height: 300,
  });

  const oversized = clampFloatingRect({ x: 0, y: 0, width: 4000, height: 2000 }, ws);
  assert.deepEqual(oversized, { x: ws.x, y: ws.y, width: ws.width, height: ws.height });

  const withWindowSize = clampFloatingRect({ x: -10, y: -10, width: 100, height: 100 }, WINDOW);
  assert.deepEqual(withWindowSize, { x: 8, y: 8, width: 320, height: 200 });
});

test('computeFloatingPaneGeometry computes 28px header and remaining content rect', () => {
  const geom = computeFloatingPaneGeometry({ x: 120.4, y: 80.6, width: 500, height: 340 });
  assert.deepEqual(geom.rect, { x: 120, y: 81, width: 500, height: 340 });
  assert.deepEqual(geom.headerRect, { x: 120, y: 81, width: 500, height: 28 });
  assert.deepEqual(geom.contentRect, { x: 120, y: 109, width: 500, height: 312 });
});

test('defaultFloatingPaneRect centers and cascades within workspace bounds', () => {
  const ws = computeWindowLayout(WINDOW, 'top', 216).workspaceRect;
  const first = defaultFloatingPaneRect(ws, 0);
  const second = defaultFloatingPaneRect(ws, 1);
  assert.ok(first.width >= FLOATING_MIN_WIDTH);
  assert.ok(first.height >= FLOATING_MIN_HEIGHT);
  assert.equal(second.x - first.x, FLOATING_PANE_TOKENS.cascadeOffset);
  assert.equal(second.y - first.y, FLOATING_PANE_TOKENS.cascadeOffset);
});

test('floatPane detaches a tiled pane, collapses its parent split, and snapshots cleanly', () => {
  const initial = createInitialWorkspace();
  const floated = floatPane(initial, 'pane-docs', { x: 200, y: 140, width: 520, height: 360 }, WINDOW);

  assert.equal(floated.activePaneId, 'pane-docs');
  assert.equal(floated.floatingPanes.length, 1);
  assert.deepEqual(collectLeafIds(floated.tabs[0]!.root), ['pane-article', 'pane-video']);

  const snap = computeWorkspaceSnapshot(floated, WINDOW, true);
  assert.deepEqual(snap.panes.map((p) => p.id), ['pane-article', 'pane-video']);
  assert.equal(snap.floatingPanes.length, 1);
  const fp = snap.floatingPanes[0]!;
  assert.equal(fp.id, 'pane-docs');
  assert.equal(fp.isFloating, true);
  assert.equal(fp.zIndex, 1);
  assert.equal(fp.alwaysOnTop, false);
  assert.equal(fp.isActive, true);
  assert.equal(fp.focused, true);
  assert.equal(fp.canClose, true);
  assert.equal(fp.reservesTrafficLights, false);
  assert.deepEqual(fp.rect, { x: 200, y: 140, width: 520, height: 360 });
  assert.deepEqual(fp.headerRect, { x: 200, y: 140, width: 520, height: 28 });
  assert.deepEqual(fp.contentRect, { x: 200, y: 168, width: 520, height: 332 });
  assert.equal(snap.tabs[0]!.paneCount, 3);

  assert.equal(floatPane(initial, 'does-not-exist'), initial);
});

test('floatPane gracefully detaches the last tiled pane in a single-pane tab and dockFloatingPane restores it as root', () => {
  let state = createInitialWorkspace();
  state = selectTab(state, 'tab-work-pr-review');
  state = floatPane(state, 'pane-pr', undefined, WINDOW);

  const prTab = state.tabs.find((t) => t.id === 'tab-work-pr-review');
  assert.ok(prTab);
  assert.equal(prTab.root, null);
  assert.equal(state.activePaneId, 'pane-pr');

  const floatedSnap = computeWorkspaceSnapshot(state, WINDOW, true);
  assert.deepEqual(floatedSnap.panes, []);
  assert.deepEqual(floatedSnap.gutters, []);
  assert.equal(floatedSnap.floatingPanes.length, 1);
  assert.equal(floatedSnap.floatingPanes[0]!.id, 'pane-pr');
  assert.equal(floatedSnap.tabs.find((t) => t.id === 'tab-work-pr-review')?.paneCount, 1);

  const docked = dockFloatingPane(state, 'pane-pr');
  assert.equal(docked.floatingPanes.length, 0);
  const dockedTab = docked.tabs.find((t) => t.id === 'tab-work-pr-review');
  assert.deepEqual(dockedTab?.root, { type: 'leaf', paneId: 'pane-pr' });
  assert.equal(docked.activePaneId, 'pane-pr');
  const dockedSnap = computeWorkspaceSnapshot(docked, WINDOW, true);
  assert.deepEqual(dockedSnap.panes.map((p) => p.id), ['pane-pr']);
  assert.equal(dockedSnap.floatingPanes.length, 0);
});

test('dockFloatingPane splits targetPaneId in all directions and defaults to active/last tiled pane', () => {
  const initial = createInitialWorkspace();
  const floated = floatPane(initial, 'pane-docs', undefined, WINDOW);

  const leftDocked = dockFloatingPane(floated, 'pane-docs', 'pane-video', 'left');
  assert.equal(leftDocked.floatingPanes.length, 0);
  assert.equal(leftDocked.activePaneId, 'pane-docs');
  assert.deepEqual(collectLeafIds(leftDocked.tabs[0]!.root), ['pane-article', 'pane-docs', 'pane-video']);

  const topDocked = dockFloatingPane(floated, 'pane-docs', 'pane-article', 'top');
  assert.deepEqual(collectLeafIds(topDocked.tabs[0]!.root), ['pane-docs', 'pane-article', 'pane-video']);

  const bottomDocked = dockFloatingPane(floated, 'pane-docs', 'pane-article', 'bottom');
  assert.deepEqual(collectLeafIds(bottomDocked.tabs[0]!.root), ['pane-article', 'pane-docs', 'pane-video']);

  const focusedArticle = focusPane(floated, 'pane-article');
  const defaultDocked = dockFloatingPane(focusedArticle, 'pane-docs');
  assert.equal(defaultDocked.floatingPanes.length, 0);
  assert.equal(defaultDocked.activePaneId, 'pane-docs');
  assert.deepEqual(collectLeafIds(defaultDocked.tabs[0]!.root), ['pane-article', 'pane-docs', 'pane-video']);

  assert.equal(dockFloatingPane(initial, 'pane-docs'), initial);
});

test('moveFloatingPane and resizeFloatingPane clamp to workspace viewport and minimum size', () => {
  let state = setTabBarMode(createInitialWorkspace(), 'side');
  const ws = computeWindowLayout(WINDOW, 'side', state.sidebarWidth).workspaceRect;
  state = floatPane(state, 'pane-docs', { x: 400, y: 150, width: 480, height: 320 }, WINDOW);

  const movedTopLeft = moveFloatingPane(state, 'pane-docs', 0, -40, WINDOW);
  assert.deepEqual(movedTopLeft.floatingPanes[0]!.rect, {
    x: ws.x,
    y: ws.y,
    width: 480,
    height: 320,
  });

  const movedBottomRight = moveFloatingPane(state, 'pane-docs', 9999, 9999, WINDOW);
  assert.deepEqual(movedBottomRight.floatingPanes[0]!.rect, {
    x: ws.x + ws.width - 480,
    y: ws.y + ws.height - 320,
    width: 480,
    height: 320,
  });

  assert.equal(moveFloatingPane(state, 'pane-docs', Number.NaN, 100, WINDOW), state);

  const resizedSmall = resizeFloatingPane(
    state,
    'pane-docs',
    { x: 500, y: 200, width: 100, height: 50 },
    WINDOW,
  );
  assert.deepEqual(resizedSmall.floatingPanes[0]!.rect, {
    x: 500,
    y: 200,
    width: 320,
    height: 200,
  });

  assert.equal(
    resizeFloatingPane(resizedSmall, 'pane-docs', { x: 500, y: 200, width: 320, height: 200 }, WINDOW),
    resizedSmall,
  );
});

test('z-order and alwaysOnTop stacking layers stay invariant across focus and pin toggles', () => {
  let state = createInitialWorkspace();
  state = floatPane(state, 'pane-docs', { x: 100, y: 100, width: 400, height: 280 }, WINDOW);
  state = floatPane(state, 'pane-article', { x: 140, y: 140, width: 400, height: 280 }, WINDOW);
  state = floatPane(state, 'pane-video', { x: 180, y: 180, width: 400, height: 280 }, WINDOW);

  const zOf = (s: typeof state, id: string) => s.floatingPanes.find((f) => f.paneId === id)!.zIndex;
  assert.ok(zOf(state, 'pane-docs') < zOf(state, 'pane-article'));
  assert.ok(zOf(state, 'pane-article') < zOf(state, 'pane-video'));

  state = focusPane(state, 'pane-docs');
  assert.equal(state.activePaneId, 'pane-docs');
  assert.ok(zOf(state, 'pane-docs') > zOf(state, 'pane-video'));
  assert.ok(zOf(state, 'pane-docs') > zOf(state, 'pane-article'));

  state = setFloatingPaneAlwaysOnTop(state, 'pane-article', true);
  assert.ok(zOf(state, 'pane-article') > zOf(state, 'pane-docs'));
  assert.ok(zOf(state, 'pane-article') > zOf(state, 'pane-video'));

  state = focusFloatingPane(state, 'pane-video');
  assert.equal(state.activePaneId, 'pane-video');
  assert.ok(zOf(state, 'pane-video') > zOf(state, 'pane-docs'));
  assert.ok(zOf(state, 'pane-video') < zOf(state, 'pane-article'));

  state = setFloatingPaneAlwaysOnTop(state, 'pane-docs', true);
  assert.ok(zOf(state, 'pane-docs') > zOf(state, 'pane-article'));
  assert.ok(zOf(state, 'pane-article') > zOf(state, 'pane-video'));

  state = focusPane(state, 'pane-article');
  assert.ok(zOf(state, 'pane-article') > zOf(state, 'pane-docs'));
  assert.ok(zOf(state, 'pane-docs') > zOf(state, 'pane-video'));

  const snap = computeWorkspaceSnapshot(state, WINDOW, true);
  assert.deepEqual(
    snap.floatingPanes.map((fp) => fp.id),
    ['pane-video', 'pane-docs', 'pane-article'],
  );
  assert.deepEqual(
    snap.floatingPanes.map((fp) => fp.zIndex),
    [1, 2, 3],
  );

  state = setFloatingPaneAlwaysOnTop(state, 'pane-article', false);
  assert.ok(zOf(state, 'pane-article') > zOf(state, 'pane-video'));
  assert.ok(zOf(state, 'pane-article') < zOf(state, 'pane-docs'));
});

test('alwaysOnTop floating panes persist across tab switches while regular floating panes are tab-scoped', () => {
  let state = createInitialWorkspace();
  state = floatPane(state, 'pane-docs', undefined, WINDOW);
  state = floatPane(state, 'pane-video', undefined, WINDOW);
  state = setFloatingPaneAlwaysOnTop(state, 'pane-video', true);

  const onOtherTab = selectTab(state, 'tab-work-pr-review');
  const otherSnap = computeWorkspaceSnapshot(onOtherTab, WINDOW, true);
  assert.deepEqual(
    otherSnap.floatingPanes.map((fp) => fp.id),
    ['pane-video'],
  );

  const back = selectTab(onOtherTab, 'tab-work-split-tree');
  const backSnap = computeWorkspaceSnapshot(back, WINDOW, true);
  assert.deepEqual(
    backSnap.floatingPanes.map((fp) => fp.id),
    ['pane-docs', 'pane-video'],
  );
});

test('closePane, closeTab, splitPane, and updatePaneMeta work seamlessly with floating panes', () => {
  let state = createInitialWorkspace();
  state = floatPane(state, 'pane-docs', undefined, WINDOW);

  state = updatePaneMeta(state, 'pane-docs', {
    title: 'Updated Floating Docs',
    isAudible: true,
    faviconUrl: 'https://example.com/icon.png',
  });
  const updatedSnap = computeWorkspaceSnapshot(state, WINDOW, true);
  assert.equal(updatedSnap.floatingPanes[0]!.title, 'Updated Floating Docs');
  assert.equal(updatedSnap.floatingPanes[0]!.isAudible, true);
  assert.equal(updatedSnap.floatingPanes[0]!.faviconUrl, 'https://example.com/icon.png');
  assert.equal(updatedSnap.tabs[0]!.isAudible, true);

  const afterSplit = splitPane(state, 'pane-docs', 'horizontal', 'https://split.example');
  assert.equal(afterSplit.floatingPanes.length, 1);
  assert.equal(collectLeafIds(afterSplit.tabs[0]!.root).length, 3);

  const afterCloseFloating = closePane(state, 'pane-docs');
  assert.equal(afterCloseFloating.floatingPanes.length, 0);
  assert.equal(afterCloseFloating.panes['pane-docs'], undefined);
  assert.ok(afterCloseFloating.panes[afterCloseFloating.activePaneId]);

  let solo = selectTab(createInitialWorkspace(), 'tab-work-pr-review');
  solo = floatPane(solo, 'pane-pr', undefined, WINDOW);
  const afterCloseSolo = closePane(solo, 'pane-pr');
  assert.equal(afterCloseSolo.tabs.some((t) => t.id === 'tab-work-pr-review'), false);
  assert.equal(afterCloseSolo.panes['pane-pr'], undefined);

  let pinned = createInitialWorkspace();
  pinned = floatPane(pinned, 'pane-video', undefined, WINDOW);
  pinned = setFloatingPaneAlwaysOnTop(pinned, 'pane-video', true);
  const afterCloseTab = closeTab(pinned, 'tab-work-split-tree');
  assert.equal(afterCloseTab.floatingPanes.length, 1);
  assert.equal(afterCloseTab.floatingPanes[0]!.paneId, 'pane-video');
  assert.equal(afterCloseTab.floatingPanes[0]!.tabId, afterCloseTab.activeTabId);
});

test('setCommandBarOpen flows through WorkspaceSnapshot and WorkspaceEngine exposes Slice 2 API', () => {
  let state = WorkspaceEngine.createInitial();
  assert.equal(WorkspaceEngine.computeWorkspaceSnapshot(state, WINDOW, true).commandBarOpen, undefined);
  state = setCommandBarOpen(state, true);
  assert.equal(WorkspaceEngine.computeWorkspaceSnapshot(state, WINDOW, true).commandBarOpen, true);
  state = WorkspaceEngine.setCommandBarOpen(state, false);
  assert.equal(WorkspaceEngine.computeWorkspaceSnapshot(state, WINDOW, true).commandBarOpen, false);

  assert.equal(typeof WorkspaceEngine.floatPane, 'function');
  assert.equal(typeof WorkspaceEngine.dockFloatingPane, 'function');
  assert.equal(typeof WorkspaceEngine.moveFloatingPane, 'function');
  assert.equal(typeof WorkspaceEngine.resizeFloatingPane, 'function');
  assert.equal(typeof WorkspaceEngine.focusFloatingPane, 'function');
  assert.equal(typeof WorkspaceEngine.setFloatingPaneAlwaysOnTop, 'function');
  assert.equal(typeof WorkspaceEngine.applyWorkspaceDrop, 'function');
});
