import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyWorkspaceDrop,
  applyWorkspaceLinkDrop,
  closePane,
  collectLeafIds,
  createFloatingPaneWithUrl,
  createInitialWorkspace,
  createTab,
  deserializeWorkspace,
  dockFloatingPane,
  duplicatePane,
  floatPane,
  focusFloatingPane,
  focusPane,
  pickNextActivePane,
  prunePaneFocusOrder,
  recordPaneFocus,
  reopenLastClosed,
  selectTab,
  serializeWorkspace,
  splitPane,
  type WorkspaceState,
} from '../src/index.ts';

const WINDOW = { width: 1440, height: 900 };

function createSinglePaneWorkspace(): { state: WorkspaceState; tabId: string; paneA: string } {
  let state = createInitialWorkspace();
  state = createTab(state, { url: 'https://a.example', title: 'Pane A' });
  const tabId = state.activeTabId;
  const paneA = state.activePaneId;
  return { state, tabId, paneA };
}

test('pure MRU helpers recordPaneFocus, prunePaneFocusOrder, and pickNextActivePane preserve recency', () => {
  assert.deepEqual(recordPaneFocus(undefined, 'a'), ['a']);
  assert.deepEqual(recordPaneFocus(['a', 'b', 'c'], 'b'), ['b', 'a', 'c']);
  assert.deepEqual(recordPaneFocus(['a', 'b', 'a', 'c'], 'c'), ['c', 'a', 'b']);

  assert.deepEqual(prunePaneFocusOrder(['c', 'b', 'a', 'b'], ['a', 'c']), ['c', 'a']);
  assert.deepEqual(prunePaneFocusOrder(undefined, ['a']), []);

  assert.equal(
    pickNextActivePane({ paneFocusOrder: ['c', 'b', 'a'] }, ['a', 'b'], ['f1']),
    'b',
  );
  assert.equal(
    pickNextActivePane({ paneFocusOrder: ['f1', 'b', 'a'] }, ['a', 'b'], ['f1']),
    'f1',
  );
  // Fallback when paneFocusOrder has no remaining valid entry picks last/topmost remaining pane, never blindly index 0
  assert.equal(pickNextActivePane({ paneFocusOrder: ['gone'] }, ['a', 'b', 'c'], []), 'c');
  assert.equal(pickNextActivePane({}, ['a', 'b'], ['f1', 'f2']), 'f2');
});

test('sequential splits A -> B -> C closed repeatedly via activePaneId close strictly C -> B -> A and then close the tab', () => {
  const { state: base, tabId, paneA } = createSinglePaneWorkspace();
  let state = splitPane(base, paneA, 'horizontal', 'https://b.example');
  const paneB = state.activePaneId;
  state = splitPane(state, paneB, 'horizontal', 'https://c.example');
  const paneC = state.activePaneId;

  const tabBeforeClose = state.tabs.find((t) => t.id === tabId)!;
  assert.deepEqual(tabBeforeClose.paneFocusOrder, [paneC, paneB, paneA]);
  assert.equal(state.activePaneId, paneC);

  const closedOrder: string[] = [];

  // 1st Cmd+W closes C -> focus moves to B (not A!)
  closedOrder.push(state.activePaneId);
  state = closePane(state, state.activePaneId);
  assert.equal(state.activeTabId, tabId);
  assert.equal(state.activePaneId, paneB);
  assert.deepEqual(state.tabs.find((t) => t.id === tabId)!.paneFocusOrder, [paneB, paneA]);

  // 2nd Cmd+W closes B -> focus moves to A
  closedOrder.push(state.activePaneId);
  state = closePane(state, state.activePaneId);
  assert.equal(state.activeTabId, tabId);
  assert.equal(state.activePaneId, paneA);
  assert.deepEqual(state.tabs.find((t) => t.id === tabId)!.paneFocusOrder, [paneA]);

  // 3rd Cmd+W closes A -> closes the tab
  closedOrder.push(state.activePaneId);
  state = closePane(state, state.activePaneId);
  assert.deepEqual(closedOrder, [paneC, paneB, paneA]);
  assert.equal(state.tabs.some((t) => t.id === tabId), false);
});

test('custom focus sequence A -> B -> C -> focus A -> focus B closes strictly B -> A -> C', () => {
  const { state: base, tabId, paneA } = createSinglePaneWorkspace();
  let state = splitPane(base, paneA, 'horizontal', 'https://b.example');
  const paneB = state.activePaneId;
  state = splitPane(state, paneB, 'vertical', 'https://c.example');
  const paneC = state.activePaneId;

  state = focusPane(state, paneA);
  state = focusPane(state, paneB);
  assert.deepEqual(state.tabs.find((t) => t.id === tabId)!.paneFocusOrder, [paneB, paneA, paneC]);

  const closedOrder: string[] = [];
  for (let i = 0; i < 3; i += 1) {
    closedOrder.push(state.activePaneId);
    state = closePane(state, state.activePaneId);
  }
  assert.deepEqual(closedOrder, [paneB, paneA, paneC]);
  assert.equal(state.tabs.some((t) => t.id === tabId), false);
});

test('floating panes created with createFloatingPaneWithUrl close in strict MRU order C -> B -> A', () => {
  const { state: base, tabId, paneA } = createSinglePaneWorkspace();
  let state = createFloatingPaneWithUrl(base, 'https://b.example', {
    title: 'Float B',
    windowSize: WINDOW,
  });
  const paneB = state.activePaneId;
  state = createFloatingPaneWithUrl(state, 'https://c.example', {
    title: 'Float C',
    windowSize: WINDOW,
  });
  const paneC = state.activePaneId;

  const tab = state.tabs.find((t) => t.id === tabId)!;
  assert.equal(tab.activePaneId, paneC);
  assert.deepEqual(tab.paneFocusOrder, [paneC, paneB, paneA]);

  const closedOrder: string[] = [];
  closedOrder.push(state.activePaneId);
  state = closePane(state, state.activePaneId);
  assert.equal(state.activePaneId, paneB);

  closedOrder.push(state.activePaneId);
  state = closePane(state, state.activePaneId);
  assert.equal(state.activePaneId, paneA);

  closedOrder.push(state.activePaneId);
  state = closePane(state, state.activePaneId);
  assert.deepEqual(closedOrder, [paneC, paneB, paneA]);
  assert.equal(state.tabs.some((t) => t.id === tabId), false);
});

test('interleaved tiled and floating panes follow MRU order across focus, float, dock, and close', () => {
  const { state: base, tabId, paneA } = createSinglePaneWorkspace();
  let state = splitPane(base, paneA, 'horizontal', 'https://b.example');
  const paneB = state.activePaneId;
  state = splitPane(state, paneB, 'horizontal', 'https://c.example');
  const paneC = state.activePaneId;

  // Focus A, then float C -> MRU is [C, A, B]
  state = focusPane(state, paneA);
  state = floatPane(state, paneC, undefined, WINDOW);
  assert.equal(state.activePaneId, paneC);
  assert.deepEqual(state.tabs.find((t) => t.id === tabId)!.paneFocusOrder, [paneC, paneA, paneB]);

  // Close floated C -> focus returns to A (most recently focused before C), NOT B
  state = closePane(state, paneC);
  assert.equal(state.activePaneId, paneA);
  assert.deepEqual(state.tabs.find((t) => t.id === tabId)!.paneFocusOrder, [paneA, paneB]);

  // Open floating D, focus B (tiled), focus D (floating) -> MRU is [D, B, A]
  state = createFloatingPaneWithUrl(state, 'https://d.example', { title: 'Float D', windowSize: WINDOW });
  const paneD = state.activePaneId;
  state = focusPane(state, paneB);
  state = focusFloatingPane(state, paneD);
  assert.deepEqual(state.tabs.find((t) => t.id === tabId)!.paneFocusOrder, [paneD, paneB, paneA]);

  // Focus A (tiled) -> MRU is [A, D, B]; closing tiled A returns focus to floating D!
  state = focusPane(state, paneA);
  state = closePane(state, paneA);
  assert.equal(state.activePaneId, paneD);
  assert.deepEqual(state.tabs.find((t) => t.id === tabId)!.paneFocusOrder, [paneD, paneB]);

  // Dock D back into B -> MRU stays [D, B]; closing D returns focus to B
  state = dockFloatingPane(state, paneD, paneB, 'right');
  assert.equal(state.activePaneId, paneD);
  state = closePane(state, paneD);
  assert.equal(state.activePaneId, paneB);
});

test('open A -> split B -> float B -> close B returns focus to A', () => {
  const { state: base, tabId, paneA } = createSinglePaneWorkspace();
  let state = splitPane(base, paneA, 'horizontal', 'https://b.example');
  const paneB = state.activePaneId;
  state = floatPane(state, paneB, undefined, WINDOW);
  assert.equal(state.activePaneId, paneB);

  state = closePane(state, paneB);
  assert.equal(state.activeTabId, tabId);
  assert.equal(state.activePaneId, paneA);
  assert.deepEqual(state.tabs.find((t) => t.id === tabId)!.paneFocusOrder, [paneA]);
});

test('closing an inactive tiled or floating pane preserves current active pane and removes closed pane from MRU', () => {
  const { state: base, tabId, paneA } = createSinglePaneWorkspace();
  let state = splitPane(base, paneA, 'horizontal', 'https://b.example');
  const paneB = state.activePaneId;
  state = splitPane(state, paneB, 'horizontal', 'https://c.example');
  const paneC = state.activePaneId;
  state = createFloatingPaneWithUrl(state, 'https://f.example', { title: 'Float F', windowSize: WINDOW });
  const paneF = state.activePaneId;

  // Focus C -> MRU is [C, F, B, A]
  state = focusPane(state, paneC);
  assert.equal(state.activePaneId, paneC);

  // Close inactive tiled pane B -> active stays C, MRU becomes [C, F, A]
  state = closePane(state, paneB);
  assert.equal(state.activePaneId, paneC);
  assert.deepEqual(state.tabs.find((t) => t.id === tabId)!.paneFocusOrder, [paneC, paneF, paneA]);

  // Close inactive floating pane F -> active stays C, MRU becomes [C, A]
  state = closePane(state, paneF);
  assert.equal(state.activePaneId, paneC);
  assert.deepEqual(state.tabs.find((t) => t.id === tabId)!.paneFocusOrder, [paneC, paneA]);

  // Now focus floating pane G, then close inactive tiled pane A -> active stays G!
  state = createFloatingPaneWithUrl(state, 'https://g.example', { title: 'Float G', windowSize: WINDOW });
  const paneG = state.activePaneId;
  state = closePane(state, paneA);
  assert.equal(state.activePaneId, paneG);
  assert.deepEqual(state.tabs.find((t) => t.id === tabId)!.paneFocusOrder, [paneG, paneC]);
});

test('all pane-opening operations focus the new pane at MRU head so immediate closePane returns to prior active pane', () => {
  const { state: base, tabId, paneA } = createSinglePaneWorkspace();

  // 1. duplicatePane
  let state = duplicatePane(base, paneA, 'horizontal');
  const dupId = state.activePaneId;
  assert.notEqual(dupId, paneA);
  assert.equal(state.tabs.find((t) => t.id === tabId)!.paneFocusOrder?.[0], dupId);
  state = closePane(state, state.activePaneId);
  assert.equal(state.activePaneId, paneA);

  // 2. applyWorkspaceLinkDrop (pane-right)
  state = applyWorkspaceLinkDrop(
    state,
    'https://link1.example',
    {
      kind: 'pane-right',
      targetPaneId: paneA,
      previewRect: { x: 0, y: 0, width: 400, height: 400 },
      label: 'Split Right',
    },
    { windowSize: WINDOW },
  );
  const linkSplitId = state.activePaneId;
  assert.notEqual(linkSplitId, paneA);
  assert.equal(state.tabs.find((t) => t.id === tabId)!.paneFocusOrder?.[0], linkSplitId);

  // 3. applyWorkspaceLinkDrop (edge-bottom)
  state = applyWorkspaceLinkDrop(
    state,
    'https://link2.example',
    {
      kind: 'edge-bottom',
      previewRect: { x: 0, y: 0, width: 400, height: 200 },
      label: 'Dock Bottom',
    },
    { windowSize: WINDOW },
  );
  const linkEdgeId = state.activePaneId;
  assert.deepEqual(
    state.tabs.find((t) => t.id === tabId)!.paneFocusOrder,
    [linkEdgeId, linkSplitId, paneA],
  );

  // 4. close linkEdgeId, then reopenLastClosed puts restored pane at MRU head
  state = closePane(state, linkEdgeId);
  assert.equal(state.activePaneId, linkSplitId);
  state = reopenLastClosed(state, WINDOW);
  const reopenedId = state.activePaneId;
  assert.equal(state.tabs.find((t) => t.id === tabId)!.paneFocusOrder?.[0], reopenedId);
  state = closePane(state, reopenedId);
  assert.equal(state.activePaneId, linkSplitId);

  // 5. applyWorkspaceDrop (pane-swap) keeps dragged pane at MRU head
  state = focusPane(state, paneA);
  state = applyWorkspaceDrop(
    state,
    paneA,
    {
      kind: 'pane-swap',
      targetPaneId: linkSplitId,
      previewRect: { x: 0, y: 0, width: 400, height: 400 },
      label: 'Swap',
    },
    WINDOW,
  );
  assert.equal(state.activePaneId, paneA);
  assert.deepEqual(state.tabs.find((t) => t.id === tabId)!.paneFocusOrder, [paneA, linkSplitId]);

  // Switching tabs and returning via selectTab preserves MRU order
  const otherTabId = state.tabs.find((t) => t.id !== tabId)!.id;
  state = selectTab(state, otherTabId);
  state = selectTab(state, tabId);
  assert.equal(state.activePaneId, paneA);
  assert.deepEqual(state.tabs.find((t) => t.id === tabId)!.paneFocusOrder, [paneA, linkSplitId]);
});

test('persistence round-trip preserves paneFocusOrder, prunes stale IDs, and handles legacy snapshots without paneFocusOrder', () => {
  const { state: base, tabId, paneA } = createSinglePaneWorkspace();
  let state = splitPane(base, paneA, 'horizontal', 'https://b.example');
  const paneB = state.activePaneId;
  state = splitPane(state, paneB, 'horizontal', 'https://c.example');
  const paneC = state.activePaneId;
  state = focusPane(state, paneA);
  state = focusPane(state, paneB);
  // MRU is [paneB, paneA, paneC]

  const serialized = serializeWorkspace(state);
  const serializedTab = serialized.tabs.find((t) => t.id === tabId)!;
  assert.deepEqual(serializedTab.paneFocusOrder, [paneB, paneA, paneC]);

  // Round-trip restores exact MRU closing order: B -> A -> C
  let restored = deserializeWorkspace(JSON.stringify(serialized));
  assert.deepEqual(
    restored.tabs.find((t) => t.id === tabId)!.paneFocusOrder,
    [paneB, paneA, paneC],
  );
  const closedOrder: string[] = [];
  for (let i = 0; i < 3; i += 1) {
    closedOrder.push(restored.activePaneId);
    restored = closePane(restored, restored.activePaneId);
  }
  assert.deepEqual(closedOrder, [paneB, paneA, paneC]);

  // Stale/duplicate IDs in serialized paneFocusOrder are pruned cleanly
  const withStale = structuredClone(serialized);
  const staleTab = withStale.tabs.find((t) => t.id === tabId)!;
  staleTab.paneFocusOrder = ['pane-ghost', paneB, paneA, 'pane-gone', paneA, paneC];
  const cleaned = deserializeWorkspace(withStale);
  assert.deepEqual(
    cleaned.tabs.find((t) => t.id === tabId)!.paneFocusOrder,
    [paneB, paneA, paneC],
  );

  // Legacy schemaVersion 1 payload WITHOUT paneFocusOrder deserializes cleanly
  const legacyPayload = {
    schemaVersion: 1,
    tabBarMode: 'top',
    lastVisibleTabBarMode: 'top',
    sidebarWidth: 216,
    tabs: [
      {
        id: 'tab-legacy',
        title: 'Legacy',
        group: 'WORK',
        root: {
          type: 'split',
          direction: 'horizontal',
          weights: [1 / 3, 1 / 3, 1 / 3],
          children: [
            { type: 'leaf', paneId: 'pane-1' },
            { type: 'leaf', paneId: 'pane-2' },
            { type: 'leaf', paneId: 'pane-3' },
          ],
        },
        activePaneId: 'pane-3',
      },
    ],
    panes: {
      'pane-1': { id: 'pane-1', url: 'https://1.example', title: '1', isMuted: false },
      'pane-2': { id: 'pane-2', url: 'https://2.example', title: '2', isMuted: false },
      'pane-3': { id: 'pane-3', url: 'https://3.example', title: '3', isMuted: false },
    },
    floatingPanes: [],
    activeTabId: 'tab-legacy',
    activePaneId: 'pane-3',
  };

  let legacyRestored = deserializeWorkspace(legacyPayload);
  assert.equal(legacyRestored.activePaneId, 'pane-3');
  assert.deepEqual(legacyRestored.tabs[0]!.paneFocusOrder, ['pane-3']);
  assert.deepEqual(collectLeafIds(legacyRestored.tabs[0]!.root), ['pane-1', 'pane-2', 'pane-3']);

  // Closing active pane-3 falls back to last remaining pane-2 (not oldest pane-1), then pane-1
  legacyRestored = closePane(legacyRestored, 'pane-3');
  assert.equal(legacyRestored.activePaneId, 'pane-2');
  legacyRestored = closePane(legacyRestored, 'pane-2');
  assert.equal(legacyRestored.activePaneId, 'pane-1');
});
