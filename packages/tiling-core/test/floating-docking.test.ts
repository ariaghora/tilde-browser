import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FLOATING_MIN_HEIGHT,
  FLOATING_MIN_WIDTH,
  WorkspaceEngine,
  applyDrop,
  applyWorkspaceDrop,
  collectLeafIds,
  computeDragOverlaySnapshot,
  computeEdgeTargetRects,
  computePaneTargetRects,
  computeWindowLayout,
  createInitialWorkspace,
  createTab,
  floatPane,
  layoutSplitTree,
  resolveDocking,
  selectTab,
  setTabBarMode,
} from '../src/index.ts';
import type { SplitTreeNode } from '../src/index.ts';

const WINDOW = { width: 1440, height: 900 };

test('alt-drag detach on tiled pane resolves float-detach preview and commits to floating island', () => {
  const hidden = setTabBarMode(createInitialWorkspace(), 'hidden');
  const overlay = computeDragOverlaySnapshot(hidden, WINDOW, true, {
    draggedPaneId: 'pane-video',
    pointer: { x: 700, y: 400 },
    altPressed: true,
  });

  assert.ok(overlay);
  assert.equal(overlay.altPressed, true);
  assert.equal(overlay.hoveredPaneId, null);
  assert.deepEqual(overlay.targets, []);
  assert.ok(overlay.activeDrop);
  assert.equal(overlay.activeDrop.kind, 'float-detach');
  assert.equal(overlay.activeDrop.label, 'Float pane');
  assert.ok(overlay.activeDrop.previewRect.width >= FLOATING_MIN_WIDTH);
  assert.ok(overlay.activeDrop.previewRect.height >= FLOATING_MIN_HEIGHT);

  const committed = applyWorkspaceDrop(hidden, 'pane-video', overlay.activeDrop, WINDOW);
  assert.equal(committed.floatingPanes.length, 1);
  assert.equal(committed.floatingPanes[0]!.paneId, 'pane-video');
  assert.deepEqual(committed.floatingPanes[0]!.rect, overlay.activeDrop.previewRect);
  assert.deepEqual(collectLeafIds(committed.tabs[0]!.root), ['pane-docs', 'pane-article']);
  assert.equal(committed.activePaneId, 'pane-video');

  assert.equal(applyDrop(hidden.tabs[0]!.root, 'pane-video', overlay.activeDrop), hidden.tabs[0]!.root);
});

test('alt-drag detach works even on a single-pane tab', () => {
  const single = createTab(setTabBarMode(createInitialWorkspace(), 'hidden'), {
    url: 'https://solo.example',
    title: 'Solo',
  });
  const overlay = computeDragOverlaySnapshot(single, WINDOW, true, {
    draggedPaneId: 'pane-1',
    pointer: { x: 500, y: 300 },
    altPressed: true,
  });

  assert.ok(overlay);
  assert.equal(overlay.altPressed, true);
  assert.equal(overlay.activeDrop?.kind, 'float-detach');
  assert.equal(overlay.activeDrop?.label, 'Float pane');

  const committed = applyWorkspaceDrop(single, 'pane-1', overlay.activeDrop, WINDOW);
  const tab = committed.tabs.find((t) => t.id === committed.activeTabId);
  assert.equal(tab?.root, null);
  assert.equal(committed.floatingPanes.length, 1);
  assert.equal(committed.floatingPanes[0]!.paneId, 'pane-1');
});

test('dragging a floating pane resolves pane split, swap, and edge dock targets and docks cleanly', () => {
  let state = setTabBarMode(createInitialWorkspace(), 'hidden');
  state = floatPane(state, 'pane-video', { x: 400, y: 200, width: 520, height: 360 }, WINDOW);

  const ws = computeWindowLayout(WINDOW, 'hidden', state.sidebarWidth).workspaceRect;
  const activeTab = state.tabs[0]!;
  const tiledLayout = layoutSplitTree(activeTab.root, ws, { reservesTrafficLights: true });
  const docsRect = tiledLayout.panes.find((p) => p.paneId === 'pane-docs')!.rect;
  const docsTargets = computePaneTargetRects(docsRect);

  const rightCenter = {
    x: docsTargets['pane-right'].x + 16,
    y: docsTargets['pane-right'].y + 16,
  };
  const rightOverlay = computeDragOverlaySnapshot(state, WINDOW, true, {
    draggedPaneId: 'pane-video',
    pointer: rightCenter,
  });
  assert.ok(rightOverlay);
  assert.equal(rightOverlay.hoveredPaneId, 'pane-docs');
  assert.equal(rightOverlay.targets.length, 9);
  assert.equal(rightOverlay.activeDrop?.kind, 'pane-right');
  assert.equal(rightOverlay.activeDrop?.targetPaneId, 'pane-docs');

  const dockedRight = applyWorkspaceDrop(state, 'pane-video', rightOverlay.activeDrop, WINDOW);
  assert.equal(dockedRight.floatingPanes.length, 0);
  assert.equal(dockedRight.activePaneId, 'pane-video');
  assert.deepEqual(collectLeafIds(dockedRight.tabs[0]!.root), [
    'pane-docs',
    'pane-video',
    'pane-article',
  ]);

  const swapOverlay = computeDragOverlaySnapshot(state, WINDOW, true, {
    draggedPaneId: 'pane-video',
    pointer: rightCenter,
    shiftPressed: true,
  });
  assert.ok(swapOverlay);
  assert.equal(swapOverlay.activeDrop?.kind, 'pane-swap');
  assert.equal(swapOverlay.activeDrop?.targetPaneId, 'pane-docs');

  const swapped = applyWorkspaceDrop(state, 'pane-video', swapOverlay.activeDrop, WINDOW);
  assert.deepEqual(collectLeafIds(swapped.tabs[0]!.root), ['pane-video', 'pane-article']);
  assert.equal(swapped.floatingPanes.length, 1);
  assert.equal(swapped.floatingPanes[0]!.paneId, 'pane-docs');
  assert.equal(swapped.activePaneId, 'pane-video');

  const edgeTargets = computeEdgeTargetRects(ws);
  const bottomEdgeOverlay = computeDragOverlaySnapshot(state, WINDOW, true, {
    draggedPaneId: 'pane-video',
    pointer: { x: edgeTargets['edge-bottom'].x + 16, y: edgeTargets['edge-bottom'].y + 16 },
  });
  assert.ok(bottomEdgeOverlay);
  assert.equal(bottomEdgeOverlay.activeDrop?.kind, 'edge-bottom');

  const dockedBottom = applyWorkspaceDrop(state, 'pane-video', bottomEdgeOverlay.activeDrop, WINDOW);
  assert.equal(dockedBottom.floatingPanes.length, 0);
  const root = dockedBottom.tabs[0]!.root as SplitTreeNode;
  assert.equal(root.type, 'split');
  if (root.type === 'split') {
    assert.equal(root.direction, 'vertical');
    assert.equal(root.children.length, 3);
    assert.deepEqual(root.children[2], { type: 'leaf', paneId: 'pane-video' });
    assert.ok(root.weights.every((w) => Math.abs(w - 1 / 3) < 1e-12));
  }
});

test('dragging a floating pane onto a tab with 0 tiled panes docks it as root', () => {
  let state = selectTab(setTabBarMode(createInitialWorkspace(), 'hidden'), 'tab-work-pr-review');
  state = floatPane(state, 'pane-pr', { x: 300, y: 200, width: 480, height: 320 }, WINDOW);

  const overlay = WorkspaceEngine.computeDragOverlaySnapshot(state, WINDOW, true, {
    draggedPaneId: 'pane-pr',
    pointer: { x: 600, y: 400 },
  });
  assert.ok(overlay);
  assert.ok(overlay.activeDrop);
  assert.deepEqual(overlay.activeDrop.previewRect, computeWindowLayout(WINDOW, 'hidden', 216).workspaceRect);

  const docked = WorkspaceEngine.applyWorkspaceDrop(state, 'pane-pr', overlay.activeDrop, WINDOW);
  assert.equal(docked.floatingPanes.length, 0);
  const prTab = docked.tabs.find((t) => t.id === 'tab-work-pr-review');
  assert.deepEqual(prTab?.root, { type: 'leaf', paneId: 'pane-pr' });
});

test('resolveDocking and applyDrop support external/floating pane docking directly', () => {
  const ws = computeWindowLayout(WINDOW, 'hidden', 216).workspaceRect;
  const singleRoot: SplitTreeNode = { type: 'leaf', paneId: 'a' };
  const layout = layoutSplitTree(singleRoot, ws);
  const targets = computePaneTargetRects(layout.panes[0]!.rect);

  const res = resolveDocking({
    workspaceRect: ws,
    panes: layout.panes,
    root: singleRoot,
    draggedPaneId: 'float-1',
    pointer: { x: targets['pane-left'].x + 16, y: targets['pane-left'].y + 16 },
    isFloatingDrag: true,
    draggedRect: { x: 100, y: 100, width: 400, height: 300 },
  });
  assert.equal(res.hoveredPaneId, 'a');
  assert.equal(res.activeDrop?.kind, 'pane-left');
  assert.equal(res.activeDrop?.targetPaneId, 'a');

  const nextRoot = applyDrop(singleRoot, 'float-1', res.activeDrop, { allowExternal: true });
  assert.deepEqual(collectLeafIds(nextRoot), ['float-1', 'a']);
});

test('floating a pane from a 3-pane horizontal row re-equalizes remaining 2 siblings to 1/2 each', () => {
  let state = setTabBarMode(createInitialWorkspace(), 'hidden');
  state = createTab(state, { url: 'https://a.example', title: 'A' });
  const p1 = state.activePaneId;
  state = WorkspaceEngine.splitPane(state, p1, 'horizontal', 'https://b.example');
  const p2 = state.activePaneId;
  state = WorkspaceEngine.splitPane(state, p2, 'horizontal', 'https://c.example');
  state = WorkspaceEngine.resizeGutter(state, ':0', 120, WINDOW);

  const floated = floatPane(state, p2, undefined, WINDOW);
  const tab = floated.tabs.find((t) => t.id === floated.activeTabId)!;
  assert.ok(tab.root && tab.root.type === 'split');
  assert.equal(tab.root.children.length, 2);
  assert.deepEqual(tab.root.weights, [0.5, 0.5]);

  // Re-docking back onto p1's right re-joins the horizontal container and re-equalizes to 1/3 each
  const redocked = WorkspaceEngine.dockFloatingPane(floated, p2, p1, 'right');
  const tabAfter = redocked.tabs.find((t) => t.id === redocked.activeTabId)!;
  assert.ok(tabAfter.root && tabAfter.root.type === 'split');
  assert.equal(tabAfter.root.children.length, 3);
  assert.ok(tabAfter.root.weights.every((w) => Math.abs(w - 1 / 3) < 1e-12));
});
