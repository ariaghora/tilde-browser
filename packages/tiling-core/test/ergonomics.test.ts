import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WorkspaceEngine,
  collectLeafIds,
  computeWorkspaceSnapshot,
  createInitialWorkspace,
  createTab,
  closePane,
  closeTab,
  duplicatePane,
  duplicateTab,
  equalizeSplitTree,
  equalizeSplits,
  floatPane,
  focusFloatingPane,
  focusPane,
  focusPaneInDirection,
  reopenLastClosed,
  resizeGutter,
  rotateSplit,
  rotateSplitForPane,
  selectTab,
  setPaneSleeping,
  setTabBarMode,
  splitPane,
  swapLeaves,
  swapPaneDirection,
  togglePinTab,
  toggleZoomPane,
  touchPaneActivity,
  updatePaneMeta,
} from '../src/index.ts';

const WINDOW = { width: 1440, height: 900 };

test('toggleZoomPane gives the zoomed pane full workspaceRect without mutating the split tree and clears automatically', () => {
  const initial = createInitialWorkspace();
  const initialRoot = initial.tabs[0]!.root;

  const zoomed = toggleZoomPane(initial);
  assert.equal(zoomed.zoomedPaneId, 'pane-docs');
  assert.equal(zoomed.tabs[0]!.root, initialRoot);

  const zoomedSnap = computeWorkspaceSnapshot(zoomed, WINDOW, true);
  assert.equal(zoomedSnap.zoomedPaneId, 'pane-docs');
  assert.equal(zoomedSnap.panes.length, 1);
  assert.equal(zoomedSnap.panes[0]!.id, 'pane-docs');
  assert.deepEqual(zoomedSnap.panes[0]!.rect, zoomedSnap.workspaceRect);
  assert.deepEqual(zoomedSnap.gutters, []);

  // Hidden mode reserves traffic lights on the zoomed pane
  const hiddenZoomedSnap = computeWorkspaceSnapshot(setTabBarMode(zoomed, 'hidden'), WINDOW, true);
  assert.equal(hiddenZoomedSnap.panes[0]!.reservesTrafficLights, true);

  // Toggling again restores exact original 3-pane layout & gutters
  const unzoomed = toggleZoomPane(zoomed);
  assert.equal(unzoomed.zoomedPaneId, null);
  const unzoomedSnap = computeWorkspaceSnapshot(unzoomed, WINDOW, true);
  assert.equal(unzoomedSnap.zoomedPaneId, null);
  assert.equal(unzoomedSnap.panes.length, 3);
  assert.equal(unzoomedSnap.gutters.length, 2);

  // Explicit target pane zooms and focuses it
  const zoomedVideo = toggleZoomPane(initial, 'pane-video');
  assert.equal(zoomedVideo.zoomedPaneId, 'pane-video');
  assert.equal(zoomedVideo.activePaneId, 'pane-video');
  assert.equal(toggleZoomPane(zoomedVideo, 'pane-video').zoomedPaneId, null);

  // Auto-clears on switching tabs
  assert.equal(selectTab(zoomed, 'tab-work-pr-review').zoomedPaneId, null);

  // Auto-clears on closing zoomed pane
  const closedZoomed = closePane(zoomed, 'pane-docs');
  assert.equal(closedZoomed.zoomedPaneId, null);
  assert.deepEqual(collectLeafIds(closedZoomed.tabs[0]!.root), ['pane-article', 'pane-video']);

  // Auto-clears on splitting
  assert.equal(splitPane(zoomed, 'pane-docs', 'horizontal').zoomedPaneId, null);

  // Auto-clears on duplicating pane or floating zoomed pane
  assert.equal(duplicatePane(zoomed, 'pane-docs').zoomedPaneId, null);
  assert.equal(floatPane(zoomed, 'pane-docs', undefined, WINDOW).zoomedPaneId, null);

  // Auto-clears on creating a new active tab, but stays zoomed for background tab
  assert.equal(createTab(zoomed, { activate: false }).zoomedPaneId, 'pane-docs');
  assert.equal(createTab(zoomed, { activate: true }).zoomedPaneId, null);

  // No-op when targeting a floating pane or pane in another tab
  const withFloat = floatPane(initial, 'pane-video', undefined, WINDOW);
  assert.equal(toggleZoomPane(withFloat, 'pane-video'), withFloat);
  assert.equal(toggleZoomPane(initial, 'pane-pr'), initial);
});

test('equalizeSplits balances nested splits proportionally so N side-by-side or stacked panes get equal dimensions', () => {
  // 1. Default 3-pane T-layout resets 0.565 / 0.635 to 0.5 / 0.5
  const initial = createInitialWorkspace();
  const equalizedInitial = equalizeSplits(initial);
  const root = equalizedInitial.tabs[0]!.root;
  assert.ok(root && root.type === 'split');
  assert.deepEqual(root.weights, [0.5, 0.5]);
  assert.ok(root.children[0]!.type === 'split');
  assert.deepEqual(root.children[0]!.weights, [0.5, 0.5]);
  // Idempotent on second call
  assert.equal(equalizeSplits(equalizedInitial), equalizedInitial);

  // 2. Three side-by-side horizontal panes become equal width (1/3 each)
  let threeCols = createTab(initial, { url: 'https://a.example', title: 'A' });
  const aId = threeCols.activePaneId;
  threeCols = splitPane(threeCols, aId, 'horizontal', 'https://b.example');
  const bId = threeCols.activePaneId;
  threeCols = splitPane(threeCols, bId, 'horizontal', 'https://c.example');
  threeCols = resizeGutter(threeCols, ':0', 200, WINDOW);

  const eqThree = equalizeSplits(threeCols);
  const eqThreeRoot = eqThree.tabs.at(-1)!.root;
  assert.ok(eqThreeRoot && eqThreeRoot.type === 'split');
  assert.equal(eqThreeRoot.children.length, 3);
  assert.ok(eqThreeRoot.weights.every((w) => Math.abs(w - 1 / 3) < 1e-12));
  const eqThreeSnap = computeWorkspaceSnapshot(eqThree, WINDOW, true);
  assert.equal(eqThreeSnap.panes.length, 3);
  const widths = eqThreeSnap.panes.map((p) => p.rect.width);
  assert.ok(Math.max(...widths) - Math.min(...widths) <= 1, `expected balanced widths, got ${widths}`);

  // 3. Four vertically stacked panes become equal height (1/4 each)
  let fourRows = createTab(initial, { url: 'https://r1.example', title: 'R1' });
  for (let i = 0; i < 3; i += 1) {
    fourRows = splitPane(fourRows, fourRows.activePaneId, 'vertical', `https://r${i + 2}.example`);
  }
  const eqFour = equalizeSplits(fourRows);
  const eqFourRoot = eqFour.tabs.at(-1)!.root;
  assert.ok(eqFourRoot && eqFourRoot.type === 'split');
  assert.equal(eqFourRoot.children.length, 4);
  assert.ok(eqFourRoot.weights.every((w) => Math.abs(w - 0.25) < 1e-12));
  const eqFourSnap = computeWorkspaceSnapshot(eqFour, WINDOW, true);
  assert.equal(eqFourSnap.panes.length, 4);
  const heights = eqFourSnap.panes.map((p) => p.rect.height);
  assert.ok(
    Math.max(...heights) - Math.min(...heights) <= 1,
    `expected balanced heights, got ${heights}`,
  );

  // 4. Single-pane tab is a no-op
  const singleTab = selectTab(initial, 'tab-work-pr-review');
  assert.equal(equalizeSplits(singleTab), singleTab);
  assert.equal(equalizeSplitTree(null), null);
});

test('rotateSplit flips only the immediate parent split node between horizontal and vertical', () => {
  const initial = createInitialWorkspace();

  // Active pane is pane-docs whose immediate parent is vertical (pane-docs / pane-article).
  // Flipping it to horizontal matches the horizontal root and flattens into 3 horizontal children.
  const rotatedDocs = rotateSplit(initial);
  const rootAfterDocs = rotatedDocs.tabs[0]!.root;
  assert.ok(rootAfterDocs && rootAfterDocs.type === 'split');
  assert.equal(rootAfterDocs.direction, 'horizontal');
  assert.equal(rootAfterDocs.children.length, 3);
  assert.deepEqual(collectLeafIds(rootAfterDocs), ['pane-docs', 'pane-article', 'pane-video']);
  const weightSum = rootAfterDocs.weights.reduce((acc, w) => acc + w, 0);
  assert.ok(Math.abs(weightSum - 1) < 1e-12);
  // Original state untouched
  assert.equal(
    initial.tabs[0]!.root?.type === 'split' &&
      initial.tabs[0]!.root.children[0]!.type === 'split' &&
      initial.tabs[0]!.root.children[0]!.direction,
    'vertical',
  );

  // Rotating again flips the now-parent horizontal root to vertical
  const rotatedVertical = rotateSplit(rotatedDocs);
  assert.ok(
    rotatedVertical.tabs[0]!.root?.type === 'split' &&
      rotatedVertical.tabs[0]!.root.direction === 'vertical' &&
      rotatedVertical.tabs[0]!.root.children.length === 3,
  );

  // Rotating pane-video flips the root split (its immediate parent) from horizontal to vertical
  // and flattens the vertical child (pane-docs / pane-article) into the root.
  const rotatedVideo = rotateSplit(initial, 'pane-video');
  assert.ok(rotatedVideo.tabs[0]!.root?.type === 'split');
  assert.equal(rotatedVideo.tabs[0]!.root.direction, 'vertical');
  assert.equal(rotatedVideo.tabs[0]!.root.children.length, 3);

  // Single-pane tab or missing pane is a no-op
  const single = selectTab(initial, 'tab-work-pr-review');
  assert.equal(rotateSplit(single), single);
  assert.equal(rotateSplitForPane(null, 'pane-docs'), null);
});

test('swapPaneDirection swaps nearest adjacent tiled pane by geometry while keeping focus on the moved pane', () => {
  const initial = createInitialWorkspace();
  const initialSnap = computeWorkspaceSnapshot(initial, WINDOW, true);
  const docsRectBefore = initialSnap.panes.find((p) => p.id === 'pane-docs')!.rect;
  const articleRectBefore = initialSnap.panes.find((p) => p.id === 'pane-article')!.rect;
  const videoRectBefore = initialSnap.panes.find((p) => p.id === 'pane-video')!.rect;

  // Swap pane-docs right -> trades places with pane-video, focus stays on pane-docs
  const swappedRight = swapPaneDirection(initial, 'right', undefined, WINDOW);
  assert.equal(swappedRight.activePaneId, 'pane-docs');
  const rightSnap = computeWorkspaceSnapshot(swappedRight, WINDOW, true);
  assert.deepEqual(rightSnap.panes.find((p) => p.id === 'pane-docs')!.rect, videoRectBefore);
  assert.deepEqual(rightSnap.panes.find((p) => p.id === 'pane-video')!.rect, docsRectBefore);

  // Swap pane-docs down -> trades places with pane-article, focus stays on pane-docs
  const swappedDown = swapPaneDirection(initial, 'down', 'pane-docs', WINDOW);
  assert.equal(swappedDown.activePaneId, 'pane-docs');
  const downSnap = computeWorkspaceSnapshot(swappedDown, WINDOW, true);
  assert.deepEqual(downSnap.panes.find((p) => p.id === 'pane-docs')!.rect, articleRectBefore);
  assert.deepEqual(downSnap.panes.find((p) => p.id === 'pane-article')!.rect, docsRectBefore);

  // Swap pane-article up -> trades places with pane-docs
  const focusArticle = focusPane(initial, 'pane-article');
  const swappedUp = swapPaneDirection(focusArticle, 'up', undefined, WINDOW);
  assert.equal(swappedUp.activePaneId, 'pane-article');
  assert.deepEqual(
    computeWorkspaceSnapshot(swappedUp, WINDOW, true).panes.find((p) => p.id === 'pane-article')!.rect,
    docsRectBefore,
  );

  // Swap pane-video left -> trades places with pane-docs (higher overlap & closer center)
  const focusVideo = focusPane(initial, 'pane-video');
  const swappedLeft = swapPaneDirection(focusVideo, 'left', undefined, WINDOW);
  assert.equal(swappedLeft.activePaneId, 'pane-video');
  assert.deepEqual(
    computeWorkspaceSnapshot(swappedLeft, WINDOW, true).panes.find((p) => p.id === 'pane-video')!.rect,
    docsRectBefore,
  );

  // Boundary no-ops: left/up from pane-docs, up/down from full-height pane-video
  assert.equal(swapPaneDirection(initial, 'left', 'pane-docs', WINDOW), initial);
  assert.equal(swapPaneDirection(initial, 'up', 'pane-docs', WINDOW), initial);
  assert.equal(swapPaneDirection(focusVideo, 'up', 'pane-video', WINDOW), focusVideo);
  assert.equal(swapPaneDirection(focusVideo, 'down', 'pane-video', WINDOW), focusVideo);

  // Three side-by-side panes: swapping leftmost right swaps with middle (nearest adjacent)
  let strip = createTab(initial, { url: 'https://1.example', title: '1' });
  const p1 = strip.activePaneId;
  strip = splitPane(strip, p1, 'horizontal', 'https://2.example');
  const p2 = strip.activePaneId;
  strip = splitPane(strip, p2, 'horizontal', 'https://3.example');
  const p3 = strip.activePaneId;
  strip = focusPane(strip, p1);
  const stripSwapped = swapPaneDirection(strip, 'right', undefined, WINDOW);
  assert.equal(stripSwapped.activePaneId, p1);
  assert.deepEqual(collectLeafIds(stripSwapped.tabs.at(-1)!.root), [p2, p1, p3]);
  assert.equal(swapLeaves(null, p1, p2), null);
});

test('togglePinTab keeps pinned tabs ordered before unpinned tabs and closeTab protects pinned tabs unless forced', () => {
  const initial = createInitialWorkspace();
  const initialOrder = initial.tabs.map((t) => t.id);
  assert.deepEqual(initialOrder, [
    'tab-work-split-tree',
    'tab-work-pr-review',
    'tab-reading-return',
    'tab-reading-docking',
    'tab-media-lofi',
  ]);

  // Pinning last tab moves it to index 0
  let state = togglePinTab(initial, 'tab-media-lofi');
  assert.equal(state.tabs[0]!.id, 'tab-media-lofi');
  assert.equal(state.tabs[0]!.isPinned, true);
  assert.deepEqual(
    state.tabs.map((t) => t.id),
    [
      'tab-media-lofi',
      'tab-work-split-tree',
      'tab-work-pr-review',
      'tab-reading-return',
      'tab-reading-docking',
    ],
  );

  // Pinning a second tab places it right after existing pinned tabs
  state = togglePinTab(state, 'tab-reading-return');
  assert.deepEqual(
    state.tabs.map((t) => ({ id: t.id, pinned: t.isPinned })),
    [
      { id: 'tab-media-lofi', pinned: true },
      { id: 'tab-reading-return', pinned: true },
      { id: 'tab-work-split-tree', pinned: false },
      { id: 'tab-work-pr-review', pinned: false },
      { id: 'tab-reading-docking', pinned: false },
    ],
  );

  // Snapshot reflects isPinned
  const snap = computeWorkspaceSnapshot(state, WINDOW, true);
  assert.deepEqual(
    snap.tabs.map((t) => t.isPinned),
    [true, true, false, false, false],
  );

  // closeTab without force protects pinned tab
  assert.equal(closeTab(state, 'tab-media-lofi'), state);
  // closePane on sole pane of pinned tab also protects pinned tab
  assert.equal(closePane(state, 'pane-radio'), state);

  // closeTab with force closes pinned tab and records it in closedHistory
  const forceClosed = closeTab(state, 'tab-media-lofi', { force: true });
  assert.equal(forceClosed.tabs.length, 4);
  assert.equal(forceClosed.tabs.some((t) => t.id === 'tab-media-lofi'), false);
  assert.equal(forceClosed.closedHistory?.[0]?.kind, 'tab');
  if (forceClosed.closedHistory?.[0]?.kind === 'tab') {
    assert.equal(forceClosed.closedHistory[0].isPinned, true);
  }

  // Reopening restores it cleanly in the pinned block
  const reopened = reopenLastClosed(forceClosed, WINDOW);
  assert.equal(reopened.tabs.length, 5);
  assert.equal(reopened.tabs[0]!.isPinned, true);
  assert.equal(reopened.tabs[1]!.isPinned, true);
  assert.equal(reopened.tabs[2]!.isPinned, false);

  // Unpinning moves tab to the start of the unpinned block
  const unpinned = togglePinTab(state, 'tab-media-lofi');
  assert.deepEqual(
    unpinned.tabs.map((t) => ({ id: t.id, pinned: t.isPinned })),
    [
      { id: 'tab-reading-return', pinned: true },
      { id: 'tab-media-lofi', pinned: false },
      { id: 'tab-work-split-tree', pinned: false },
      { id: 'tab-work-pr-review', pinned: false },
      { id: 'tab-reading-docking', pinned: false },
    ],
  );

  // Boolean force shorthand also works
  assert.equal(closeTab(state, 'tab-reading-return', true).tabs.length, 4);
});

test('duplicateTab clones split layout and URLs into an adjacent new tab and respects pinned ordering', () => {
  let state = createInitialWorkspace();
  state = updatePaneMeta(state, 'pane-docs', {
    faviconUrl: 'https://developer.apple.com/favicon.ico',
    isMuted: true,
  });
  state = resizeGutter(state, '', 60, WINDOW);
  const originalRoot = state.tabs[0]!.root;

  const dup = duplicateTab(state, 'tab-work-split-tree');
  assert.equal(dup.tabs.length, 6);
  // Inserted immediately after source tab (index 1)
  const clonedTab = dup.tabs[1]!;
  assert.equal(dup.activeTabId, clonedTab.id);
  assert.notEqual(clonedTab.id, 'tab-work-split-tree');
  assert.equal(clonedTab.title, 'Split tree work');
  assert.equal(clonedTab.group, 'WORK');
  assert.equal(clonedTab.isPinned, false);

  const origLeaves = collectLeafIds(originalRoot);
  const clonedLeaves = collectLeafIds(clonedTab.root);
  assert.equal(clonedLeaves.length, 3);
  for (const id of clonedLeaves) {
    assert.equal(origLeaves.includes(id), false);
  }
  assert.deepEqual(
    clonedLeaves.map((id) => dup.panes[id]!.url),
    origLeaves.map((id) => state.panes[id]!.url),
  );
  assert.equal(dup.panes[clonedLeaves[0]!]!.faviconUrl, 'https://developer.apple.com/favicon.ico');
  assert.equal(dup.panes[clonedLeaves[0]!]!.isMuted, true);
  // Preserves split ratios
  assert.ok(originalRoot?.type === 'split' && clonedTab.root?.type === 'split');
  assert.deepEqual(clonedTab.root.weights, originalRoot.weights);
  // Active pane mapped to corresponding cloned pane
  assert.equal(dup.activePaneId, clonedLeaves[0]);

  // Duplicating a pinned tab inserts an unpinned copy right after all pinned tabs
  let withTwoPinned = togglePinTab(state, 'tab-work-split-tree');
  withTwoPinned = togglePinTab(withTwoPinned, 'tab-media-lofi');
  const dupPinned = duplicateTab(withTwoPinned, 'tab-work-split-tree');
  assert.equal(dupPinned.tabs[0]!.isPinned, true);
  assert.equal(dupPinned.tabs[1]!.isPinned, true);
  assert.equal(dupPinned.tabs[2]!.isPinned, false);
  assert.equal(dupPinned.activeTabId, dupPinned.tabs[2]!.id);

  // activate: false keeps current focus
  const bgDup = duplicateTab(state, 'tab-work-split-tree', { activate: false });
  assert.equal(bgDup.tabs.length, 6);
  assert.equal(bgDup.activeTabId, 'tab-work-split-tree');
});

test('duplicatePane splits the target pane with a duplicate of its URL and metadata', () => {
  let state = createInitialWorkspace();
  state = updatePaneMeta(state, 'pane-docs', {
    faviconUrl: 'https://developer.apple.com/favicon.ico',
    isMuted: true,
  });

  const duped = duplicatePane(state, 'pane-docs', 'vertical');
  const newPaneId = duped.activePaneId;
  assert.notEqual(newPaneId, 'pane-docs');
  assert.equal(collectLeafIds(duped.tabs[0]!.root).length, 4);
  assert.equal(duped.panes[newPaneId]!.url, state.panes['pane-docs']!.url);
  assert.equal(duped.panes[newPaneId]!.title, state.panes['pane-docs']!.title);
  assert.equal(duped.panes[newPaneId]!.faviconUrl, 'https://developer.apple.com/favicon.ico');
  assert.equal(duped.panes[newPaneId]!.isMuted, true);
  assert.equal(duped.panes[newPaneId]!.isSleeping, false);
  // Original state immutable
  assert.equal(collectLeafIds(state.tabs[0]!.root).length, 3);
});

test('setPaneSleeping and touchPaneActivity transition sleep state and focusing/activating wakes sleeping panes', () => {
  const initial = createInitialWorkspace();
  const baseTs = 1_700_000_000_000;

  let state = touchPaneActivity(initial, 'pane-article', baseTs);
  assert.equal(state.panes['pane-article']!.lastActiveAt, baseTs);
  assert.equal(state.panes['pane-article']!.isSleeping, false);
  assert.equal(state.panes['pane-article']!.sleptAt, undefined);

  // Put pane-article and pane-video to sleep
  state = setPaneSleeping(state, 'pane-article', true, baseTs + 60_000);
  state = setPaneSleeping(state, 'pane-video', true, baseTs + 120_000);
  assert.equal(state.panes['pane-article']!.isSleeping, true);
  assert.equal(state.panes['pane-article']!.sleptAt, baseTs + 60_000);
  assert.equal(state.panes['pane-article']!.lastActiveAt, baseTs);
  // Idempotent when already sleeping
  assert.equal(setPaneSleeping(state, 'pane-article', true, baseTs + 90_000), state);

  // Snapshot reflects sleeping state and tab sleepingPaneCount
  const snap = computeWorkspaceSnapshot(state, WINDOW, true);
  const articleSnap = snap.panes.find((p) => p.id === 'pane-article')!;
  assert.equal(articleSnap.isSleeping, true);
  assert.equal(articleSnap.sleptAt, baseTs + 60_000);
  assert.equal(articleSnap.lastActiveAt, baseTs);
  assert.equal(snap.tabs[0]!.sleepingPaneCount, 2);
  assert.equal(snap.tabs[1]!.sleepingPaneCount, undefined);

  // focusPane wakes sleeping pane and updates lastActiveAt
  const focusedArticle = focusPane(state, 'pane-article', baseTs + 180_000);
  assert.equal(focusedArticle.activePaneId, 'pane-article');
  assert.equal(focusedArticle.panes['pane-article']!.isSleeping, false);
  assert.equal(focusedArticle.panes['pane-article']!.sleptAt, undefined);
  assert.equal(focusedArticle.panes['pane-article']!.lastActiveAt, baseTs + 180_000);
  assert.equal(
    computeWorkspaceSnapshot(focusedArticle, WINDOW, true).tabs[0]!.sleepingPaneCount,
    1,
  );

  // focusPaneInDirection also wakes the destination pane
  const movedRight = focusPaneInDirection(focusedArticle, 'right', WINDOW);
  assert.equal(movedRight.activePaneId, 'pane-video');
  assert.equal(movedRight.panes['pane-video']!.isSleeping, false);
  assert.equal(movedRight.panes['pane-video']!.sleptAt, undefined);

  // selectTab wakes the activated tab's active pane
  const prSleeping = setPaneSleeping(initial, 'pane-pr', true, baseTs + 5000);
  const selectedPr = selectTab(prSleeping, 'tab-work-pr-review', baseTs + 10_000);
  assert.equal(selectedPr.panes['pane-pr']!.isSleeping, false);
  assert.equal(selectedPr.panes['pane-pr']!.sleptAt, undefined);
  assert.equal(selectedPr.panes['pane-pr']!.lastActiveAt, baseTs + 10_000);

  // focusFloatingPane wakes a sleeping floating pane
  let withFloat = floatPane(initial, 'pane-video', undefined, WINDOW);
  withFloat = focusPane(withFloat, 'pane-docs');
  withFloat = setPaneSleeping(withFloat, 'pane-video', true, baseTs + 5000);
  const wokeFloat = focusFloatingPane(withFloat, 'pane-video', baseTs + 20_000);
  assert.equal(wokeFloat.panes['pane-video']!.isSleeping, false);
  assert.equal(wokeFloat.panes['pane-video']!.lastActiveAt, baseTs + 20_000);

  // Explicit wake via setPaneSleeping(false) and touchPaneActivity
  const explicitWake = setPaneSleeping(state, 'pane-article', false, baseTs + 300_000);
  assert.equal(explicitWake.panes['pane-article']!.isSleeping, false);
  assert.equal(explicitWake.panes['pane-article']!.sleptAt, undefined);
  assert.equal(explicitWake.panes['pane-article']!.lastActiveAt, baseTs + 300_000);
  assert.equal(setPaneSleeping(explicitWake, 'pane-article', false, baseTs + 300_001), explicitWake);

  const touched = touchPaneActivity(state, 'pane-video', baseTs + 400_000);
  assert.equal(touched.panes['pane-video']!.isSleeping, false);
  assert.equal(touched.panes['pane-video']!.lastActiveAt, baseTs + 400_000);

  // WorkspaceEngine namespace exposes all new operations
  assert.equal(WorkspaceEngine.toggleZoomPane, toggleZoomPane);
  assert.equal(WorkspaceEngine.equalizeSplits, equalizeSplits);
  assert.equal(WorkspaceEngine.rotateSplit, rotateSplit);
  assert.equal(WorkspaceEngine.swapPaneDirection, swapPaneDirection);
  assert.equal(WorkspaceEngine.togglePinTab, togglePinTab);
  assert.equal(WorkspaceEngine.duplicateTab, duplicateTab);
  assert.equal(WorkspaceEngine.duplicatePane, duplicatePane);
  assert.equal(WorkspaceEngine.setPaneSleeping, setPaneSleeping);
  assert.equal(WorkspaceEngine.touchPaneActivity, touchPaneActivity);
});
