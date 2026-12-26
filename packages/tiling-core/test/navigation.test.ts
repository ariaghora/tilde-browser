import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WorkspaceEngine,
  createInitialWorkspace,
  createTab,
  cycleTab,
  floatPane,
  focusPane,
  focusPaneInDirection,
  getVisibleTabOrder,
  selectTab,
  selectTabByIndex,
  setTabBarMode,
  setTabGroup,
  splitPane,
  togglePinTab,
  toggleZoomPane,
  type Size,
  type SplitTreeNode,
  type WorkspaceState,
} from '../src/index.ts';

const WINDOW: Size = { width: 1440, height: 900 };

function makeCustomTabState(
  root: SplitTreeNode,
  paneIds: string[],
  activePaneId: string,
  paneFocusOrder: string[] = [activePaneId],
): WorkspaceState {
  const base = createInitialWorkspace();
  const panes = Object.fromEntries(
    paneIds.map((id) => [
      id,
      {
        id,
        url: `https://example.com/${id}`,
        title: id,
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        isAudible: false,
        isMuted: false,
        isSleeping: false,
        lastActiveAt: 1000,
      },
    ]),
  );
  return {
    ...base,
    tabs: [
      {
        id: 'tab-custom',
        title: 'Custom',
        group: 'WORK',
        root,
        activePaneId,
        paneFocusOrder,
        isPinned: false,
      },
    ],
    activeTabId: 'tab-custom',
    activePaneId,
    panes,
    floatingPanes: [],
    zoomedPaneId: null,
  };
}

test('focusPaneInDirection prefers larger perpendicular overlap on asymmetric splits', () => {
  // Tall left pane L bordering a 70%-height top-right pane R1 and 30%-height bottom-right pane R2.
  const root: SplitTreeNode = {
    type: 'split',
    direction: 'horizontal',
    weights: [0.5, 0.5],
    children: [
      { type: 'leaf', paneId: 'L' },
      {
        type: 'split',
        direction: 'vertical',
        weights: [0.7, 0.3],
        children: [
          { type: 'leaf', paneId: 'R1' },
          { type: 'leaf', paneId: 'R2' },
        ],
      },
    ],
  };

  // Even when R2 was focused more recently than R1, R1 has significantly more overlap.
  const state = makeCustomTabState(root, ['L', 'R1', 'R2'], 'L', ['L', 'R2', 'R1']);
  assert.equal(focusPaneInDirection(state, 'right', WINDOW).activePaneId, 'R1');

  // Flip weights to 30% top / 70% bottom -> picks R2.
  const flippedRoot: SplitTreeNode = {
    type: 'split',
    direction: 'horizontal',
    weights: [0.5, 0.5],
    children: [
      { type: 'leaf', paneId: 'L' },
      {
        type: 'split',
        direction: 'vertical',
        weights: [0.3, 0.7],
        children: [
          { type: 'leaf', paneId: 'R1' },
          { type: 'leaf', paneId: 'R2' },
        ],
      },
    ],
  };
  const flipped = makeCustomTabState(flippedRoot, ['L', 'R1', 'R2'], 'L', ['L', 'R1', 'R2']);
  assert.equal(focusPaneInDirection(flipped, 'right', WINDOW).activePaneId, 'R2');

  // Vertical equivalent: wide top pane T bordering 30% left (B1) and 70% right (B2) bottom panes.
  const verticalRoot: SplitTreeNode = {
    type: 'split',
    direction: 'vertical',
    weights: [0.5, 0.5],
    children: [
      { type: 'leaf', paneId: 'T' },
      {
        type: 'split',
        direction: 'horizontal',
        weights: [0.3, 0.7],
        children: [
          { type: 'leaf', paneId: 'B1' },
          { type: 'leaf', paneId: 'B2' },
        ],
      },
    ],
  };
  const verticalState = makeCustomTabState(verticalRoot, ['T', 'B1', 'B2'], 'T', ['T', 'B1', 'B2']);
  assert.equal(focusPaneInDirection(verticalState, 'down', WINDOW).activePaneId, 'B2');
  assert.equal(focusPaneInDirection(verticalState, 'bottom', WINDOW).activePaneId, 'B2');
});

test('focusPaneInDirection picks closer column over taller farther column in 3-column layout', () => {
  // Col 1: L (full height)
  // Col 2: M1 (60%) / M2 (40%)
  // Col 3: R (100% height — taller than M1, but farther away!)
  const root: SplitTreeNode = {
    type: 'split',
    direction: 'horizontal',
    weights: [1 / 3, 1 / 3, 1 / 3],
    children: [
      { type: 'leaf', paneId: 'L' },
      {
        type: 'split',
        direction: 'vertical',
        weights: [0.6, 0.4],
        children: [
          { type: 'leaf', paneId: 'M1' },
          { type: 'leaf', paneId: 'M2' },
        ],
      },
      { type: 'leaf', paneId: 'R' },
    ],
  };
  const state = makeCustomTabState(root, ['L', 'M1', 'M2', 'R'], 'L', ['L', 'R', 'M2', 'M1']);
  const step1 = focusPaneInDirection(state, 'right', WINDOW);
  assert.equal(step1.activePaneId, 'M1');
  const step2 = focusPaneInDirection(step1, 'right', WINDOW);
  assert.equal(step2.activePaneId, 'R');
  const back1 = focusPaneInDirection(step2, 'left', WINDOW);
  assert.equal(back1.activePaneId, 'M1');
  const back2 = focusPaneInDirection(back1, 'left', WINDOW);
  assert.equal(back2.activePaneId, 'L');
});

test('focusPaneInDirection breaks equal gap + equal overlap ties by MRU paneFocusOrder', () => {
  // Tall left pane L bordering two equal 50/50 stacked right panes R1 and R2.
  const root: SplitTreeNode = {
    type: 'split',
    direction: 'horizontal',
    weights: [0.5, 0.5],
    children: [
      { type: 'leaf', paneId: 'L' },
      {
        type: 'split',
        direction: 'vertical',
        weights: [0.5, 0.5],
        children: [
          { type: 'leaf', paneId: 'R1' },
          { type: 'leaf', paneId: 'R2' },
        ],
      },
    ],
  };
  let state = makeCustomTabState(root, ['L', 'R1', 'R2'], 'R2', ['R2', 'R1', 'L']);
  // Move left from R2 -> L, then right -> returns to R2 via MRU!
  state = focusPaneInDirection(state, 'left', WINDOW);
  assert.equal(state.activePaneId, 'L');
  state = focusPaneInDirection(state, 'right', WINDOW);
  assert.equal(state.activePaneId, 'R2');

  // Move up from R2 -> R1, left -> L, then right -> returns to R1 via MRU!
  state = focusPaneInDirection(state, 'up', WINDOW);
  assert.equal(state.activePaneId, 'R1');
  state = focusPaneInDirection(state, 'left', WINDOW);
  assert.equal(state.activePaneId, 'L');
  state = focusPaneInDirection(state, 'right', WINDOW);
  assert.equal(state.activePaneId, 'R1');
});

test('focusPaneInDirection is a no-op when zoomed, single-pane, or at edge', () => {
  const initial = createInitialWorkspace();
  const zoomed = toggleZoomPane(initial, 'pane-docs');
  assert.equal(zoomed.zoomedPaneId, 'pane-docs');
  assert.equal(focusPaneInDirection(zoomed, 'right', WINDOW), zoomed);
  assert.equal(focusPaneInDirection(zoomed, 'down', WINDOW), zoomed);

  // Single-pane tab
  const singleTab = selectTab(initial, 'tab-work-pr-review');
  assert.equal(focusPaneInDirection(singleTab, 'left', WINDOW), singleTab);
  assert.equal(focusPaneInDirection(singleTab, 'right', WINDOW), singleTab);
  assert.equal(focusPaneInDirection(singleTab, 'up', WINDOW), singleTab);
  assert.equal(focusPaneInDirection(singleTab, 'down', WINDOW), singleTab);
});

test('focusPaneInDirection handles floating panes cleanly including diagonal fallback', () => {
  // Two tiled panes (L and R) + a floating pane positioned top-left over L
  const root: SplitTreeNode = {
    type: 'split',
    direction: 'horizontal',
    weights: [0.5, 0.5],
    children: [
      { type: 'leaf', paneId: 'L' },
      { type: 'leaf', paneId: 'R' },
    ],
  };
  let state = makeCustomTabState(root, ['L', 'R'], 'L', ['L', 'R']);
  state = splitPane(state, 'R', 'vertical', 'https://example.com/r2');
  const floatId = state.activePaneId;
  // Float it to the top-left corner
  state = floatPane(state, floatId, { x: 40, y: 60, width: 320, height: 220 }, WINDOW);
  assert.equal(state.activePaneId, floatId);

  // Pressing right from the top-left floating pane navigates to R
  const movedRight = focusPaneInDirection(state, 'right', WINDOW);
  assert.equal(movedRight.activePaneId, 'R');

  // Pressing left from top-left floating pane has no pane strictly to the left -> no-op
  const movedLeft = focusPaneInDirection(state, 'left', WINDOW);
  assert.equal(movedLeft, state);

  // Non-overlapping diagonal fallback with two floating panes (top-left and bottom-right)
  let twoFloats = makeCustomTabState({ type: 'leaf', paneId: 'base' }, ['base'], 'base', ['base']);
  twoFloats = splitPane(twoFloats, 'base', 'horizontal');
  const f1 = twoFloats.activePaneId;
  twoFloats = splitPane(twoFloats, 'base', 'horizontal');
  const f2 = twoFloats.activePaneId;
  // Detach all tiled panes so only two non-overlapping diagonal floating panes exist
  twoFloats = floatPane(twoFloats, f1, { x: 40, y: 60, width: 320, height: 200 }, WINDOW);
  twoFloats = floatPane(twoFloats, f2, { x: 800, y: 500, width: 320, height: 200 }, WINDOW);
  twoFloats = floatPane(twoFloats, 'base', { x: 40, y: 500, width: 320, height: 200 }, WINDOW);
  twoFloats = focusPane(twoFloats, f1);
  // Only f2 is to the right of f1 (non-overlapping vertically -> diagonal fallback picks f2)
  assert.equal(focusPaneInDirection(twoFloats, 'right', WINDOW).activePaneId, f2);
});

test('cycleTab wraps forward and backward in visible tab order and no-ops on single tab', () => {
  const initial = createInitialWorkspace();
  const ids = initial.tabs.map((t) => t.id);
  assert.equal(ids.length, 5);
  assert.equal(initial.activeTabId, ids[0]);

  // Forward cycling through all tabs and wrapping back to first
  let s = initial;
  for (let i = 1; i < ids.length; i += 1) {
    s = cycleTab(s, 1);
    assert.equal(s.activeTabId, ids[i]);
  }
  s = cycleTab(s, 1);
  assert.equal(s.activeTabId, ids[0]);

  // Backward cycling wraps from first tab to last tab
  s = cycleTab(s, -1);
  assert.equal(s.activeTabId, ids[ids.length - 1]);
  s = cycleTab(s, -1);
  assert.equal(s.activeTabId, ids[ids.length - 2]);

  // Single-tab workspace is a clean no-op
  const single = makeCustomTabState({ type: 'leaf', paneId: 'only' }, ['only'], 'only');
  assert.equal(cycleTab(single, 1), single);
  assert.equal(cycleTab(single, -1), single);
});

test('selectTabByIndex supports Cmd+1..8, Cmd+9 last-tab, and out-of-range no-ops', () => {
  let state = createInitialWorkspace();
  const ids = state.tabs.map((t) => t.id);
  assert.equal(ids.length, 5);

  // Cmd+1..5 jump directly to 1st..5th tab
  assert.equal(selectTabByIndex(state, 3).activeTabId, ids[2]);
  assert.equal(selectTabByIndex(state, 5).activeTabId, ids[4]);
  assert.equal(selectTabByIndex(selectTabByIndex(state, 4), 1).activeTabId, ids[0]);

  // Cmd+6..8 out-of-range no-op when only 5 tabs exist
  assert.equal(selectTabByIndex(state, 6), state);
  assert.equal(selectTabByIndex(state, 8), state);

  // Cmd+9 jumps to the last tab even when fewer than 9 tabs exist
  assert.equal(selectTabByIndex(state, 9).activeTabId, ids[4]);

  // Invalid slots (0, -1, 10, NaN, 1.5) are safe no-ops
  assert.equal(selectTabByIndex(state, 0), state);
  assert.equal(selectTabByIndex(state, -1), state);
  assert.equal(selectTabByIndex(state, 10), state);
  assert.equal(selectTabByIndex(state, Number.NaN), state);
  assert.equal(selectTabByIndex(state, 1.5), state);

  // With 11 tabs, Cmd+8 selects 8th tab and Cmd+9 selects 11th (last) tab
  for (let i = 0; i < 6; i += 1) {
    state = createTab(state, { url: `https://example.com/extra-${i}` });
  }
  const elevenIds = state.tabs.map((t) => t.id);
  assert.equal(elevenIds.length, 11);
  assert.equal(selectTabByIndex(state, 8).activeTabId, elevenIds[7]);
  assert.equal(selectTabByIndex(state, 9).activeTabId, elevenIds[10]);
});

test('getVisibleTabOrder aligns with TopTabBar (pinned-first array order) and SideTabBar (group section order)', () => {
  let state = createInitialWorkspace();
  // Create a new tab in WORK: appended to end of state.tabs after MEDIA.
  state = createTab(state, { url: 'https://example.com/new-work', group: 'WORK' });
  const newWorkId = state.activeTabId;
  // Pin the last tab (or a READING tab) to verify pinned-first order in top bar
  state = togglePinTab(state, 'tab-media-lofi', true);

  // Top bar mode: matches state.tabs order directly (pinned tab is first, newWorkId is last)
  state = setTabBarMode(state, 'top');
  const topOrder = getVisibleTabOrder(state);
  assert.deepEqual(
    topOrder,
    state.tabs.map((t) => t.id),
  );
  assert.equal(topOrder[0], 'tab-media-lofi');
  assert.equal(topOrder[topOrder.length - 1], newWorkId);
  assert.equal(WorkspaceEngine.selectTabByIndex(state, 1).activeTabId, 'tab-media-lofi');
  assert.equal(WorkspaceEngine.selectTabByIndex(state, 9).activeTabId, newWorkId);

  // Side bar mode: groups render in group order (WORK, READING, MEDIA), so WORK tabs come first
  // (including newWorkId before READING tabs) and MEDIA comes last.
  state = setTabBarMode(state, 'side');
  const sideOrder = getVisibleTabOrder(state);
  assert.deepEqual(sideOrder, [
    'tab-work-split-tree',
    'tab-work-pr-review',
    newWorkId,
    'tab-reading-return',
    'tab-reading-docking',
    'tab-media-lofi',
  ]);
  assert.equal(WorkspaceEngine.selectTabByIndex(state, 3).activeTabId, newWorkId);
  assert.equal(WorkspaceEngine.selectTabByIndex(state, 9).activeTabId, 'tab-media-lofi');

  // Cycling from tab-work-pr-review forward in side mode goes to newWorkId (not reading)
  const fromPr = selectTab(state, 'tab-work-pr-review');
  assert.equal(WorkspaceEngine.cycleTab(fromPr, 1).activeTabId, newWorkId);
  // And moving a tab to ungrouped puts it at the end of side order
  const withUngrouped: WorkspaceState = {
    ...state,
    tabs: state.tabs.map((t) => (t.id === 'tab-work-pr-review' ? { ...t, group: '' } : t)),
  };
  const sideWithUngrouped = getVisibleTabOrder(withUngrouped);
  assert.equal(sideWithUngrouped[sideWithUngrouped.length - 1], 'tab-work-pr-review');
  // Explicit orderedTabIds override is respected when provided
  assert.equal(
    selectTabByIndex(state, 1, ['tab-reading-docking', 'tab-work-split-tree']).activeTabId,
    'tab-reading-docking',
  );
  // Unused import guard for setTabGroup
  assert.equal(typeof setTabGroup, 'function');
});
