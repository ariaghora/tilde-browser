import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_CLOSED_HISTORY,
  WorkspaceEngine,
  closePane,
  closeTab,
  collectLeafIds,
  computeWorkspaceSnapshot,
  createInitialWorkspace,
  createTab,
  deleteGroup,
  floatPane,
  focusPane,
  reopenLastClosed,
  resizeGutter,
  selectTab,
  setFloatingPaneAlwaysOnTop,
  updatePaneMeta,
} from '../src/index.ts';

const WINDOW = { width: 1440, height: 900 };

test('reopenLastClosed is a no-op when closedHistory is empty', () => {
  const initial = createInitialWorkspace();
  assert.equal(initial.closedHistory?.length, 0);
  assert.equal(computeWorkspaceSnapshot(initial, WINDOW, true).canReopenClosed, false);
  assert.equal(reopenLastClosed(initial), initial);
});

test('closing and reopening a tiled pane restores URL, title, split direction, ratio, and sibling side', () => {
  let state = createInitialWorkspace();
  state = updatePaneMeta(state, 'pane-docs', {
    url: 'https://developer.apple.com/documentation/appkit/nssplitview#overview',
    title: 'NSSplitView Overview',
    faviconUrl: 'https://developer.apple.com/favicon.ico',
    isMuted: true,
  });
  const closed = closePane(state, 'pane-docs');
  assert.equal(closed.closedHistory?.length, 1);
  assert.equal(closed.closedHistory?.[0]?.kind, 'pane');
  assert.equal(computeWorkspaceSnapshot(closed, WINDOW, true).canReopenClosed, true);
  assert.deepEqual(collectLeafIds(closed.tabs[0]!.root), ['pane-article', 'pane-video']);

  const reopened = reopenLastClosed(closed, WINDOW);
  assert.equal(reopened.closedHistory?.length, 0);
  assert.equal(reopened.activeTabId, 'tab-work-split-tree');
  const restoredId = reopened.activePaneId;
  assert.ok(restoredId);

  const restoredPane = reopened.panes[restoredId]!;
  assert.equal(restoredPane.url, 'https://developer.apple.com/documentation/appkit/nssplitview#overview');
  assert.equal(restoredPane.title, 'NSSplitView Overview');
  assert.equal(restoredPane.faviconUrl, 'https://developer.apple.com/favicon.ico');
  assert.equal(restoredPane.isMuted, true);

  // Restored in its exact original vertical split above pane-article with ratio 0.635
  const root = reopened.tabs[0]!.root;
  assert.equal(root?.type, 'split');
  if (root?.type === 'split') {
    const firstChild = root.children[0]!;
    assert.equal(firstChild.type, 'split');
    if (firstChild.type === 'split') {
      assert.equal(firstChild.direction, 'vertical');
      assert.ok(Math.abs(firstChild.weights[0]! - 0.635) < 1e-12);
      assert.deepEqual(firstChild.children[0], { type: 'leaf', paneId: restoredId });
      assert.deepEqual(firstChild.children[1], { type: 'leaf', paneId: 'pane-article' });
    }
  }
});

test('closing and reopening a floating pane restores its floating bounds and alwaysOnTop state', () => {
  let state = createInitialWorkspace();
  const rect = { x: 240, y: 150, width: 510, height: 330 };
  state = floatPane(state, 'pane-video', rect, WINDOW);
  state = setFloatingPaneAlwaysOnTop(state, 'pane-video', true);
  state = updatePaneMeta(state, 'pane-video', { title: 'Pinned Video' });

  const closed = closePane(state, 'pane-video');
  assert.equal(closed.floatingPanes.length, 0);
  assert.equal(closed.closedHistory?.[0]?.kind, 'pane');

  const reopened = reopenLastClosed(closed, WINDOW);
  assert.equal(reopened.floatingPanes.length, 1);
  const fp = reopened.floatingPanes[0]!;
  assert.equal(fp.alwaysOnTop, true);
  assert.deepEqual(fp.rect, rect);
  assert.equal(reopened.activePaneId, fp.paneId);
  assert.equal(reopened.panes[fp.paneId]?.title, 'Pinned Video');
});

test('closing the sole floating pane of a floating-only tab records a single ClosedTabEntry and restores cleanly', () => {
  let state = selectTab(createInitialWorkspace(), 'tab-work-pr-review');
  const rect = { x: 300, y: 180, width: 480, height: 320 };
  state = floatPane(state, 'pane-pr', rect, WINDOW);

  const closed = closePane(state, 'pane-pr');
  assert.equal(closed.tabs.some((t) => t.id === 'tab-work-pr-review'), false);
  assert.equal(closed.closedHistory?.length, 1);
  assert.equal(closed.closedHistory?.[0]?.kind, 'tab');

  const reopened = reopenLastClosed(closed, WINDOW);
  assert.equal(reopened.tabs.length, 5);
  assert.equal(reopened.floatingPanes.length, 1);
  const restoredTab = reopened.tabs.find((t) => t.id === reopened.activeTabId)!;
  assert.equal(restoredTab.title, 'PR review');
  assert.equal(restoredTab.root, null);
  assert.deepEqual(reopened.floatingPanes[0]!.rect, rect);
  assert.equal(reopened.floatingPanes[0]!.tabId, restoredTab.id);
  assert.equal(
    reopened.panes[reopened.floatingPanes[0]!.paneId]?.url,
    'https://github.com/electron/electron/pulls',
  );
});

test('closing and reopening a multi-pane tab preserves split tree, ratios, floating panes, index, and group fallback', () => {
  let state = createInitialWorkspace();
  state = resizeGutter(state, '', 90, WINDOW);
  const originalRatio =
    state.tabs[0]!.root?.type === 'split' ? state.tabs[0]!.root.weights[0]! : 0;
  // Float one pane (non-pinned so it belongs to the tab and closes with it)
  state = floatPane(state, 'pane-video', { x: 400, y: 200, width: 440, height: 300 }, WINDOW);
  state = focusPane(state, 'pane-article');

  const closed = closeTab(state, 'tab-work-split-tree');
  assert.equal(closed.tabs.length, 4);
  assert.equal(closed.floatingPanes.length, 0);
  assert.equal(closed.closedHistory?.length, 1);
  assert.equal(closed.closedHistory?.[0]?.kind, 'tab');

  // Even if original group WORK was deleted before reopening, fallback group works
  const withoutWork = deleteGroup(closed, 'WORK');
  const reopened = reopenLastClosed(withoutWork, WINDOW);
  assert.equal(reopened.tabs.length, 5);
  assert.equal(reopened.tabs[0]!.id, reopened.activeTabId);
  assert.equal(reopened.tabs[0]!.title, 'Split tree work');
  assert.equal(reopened.tabs[0]!.group, 'READING');

  // Tiled split tree & ratio preserved (pane-docs / pane-article vertical split)
  const restoredRoot = reopened.tabs[0]!.root;
  assert.equal(restoredRoot?.type, 'split');
  if (restoredRoot?.type === 'split') {
    assert.equal(restoredRoot.direction, 'vertical');
    assert.ok(Math.abs(restoredRoot.weights[0]! - 0.635) < 1e-12);
    const leaves = collectLeafIds(restoredRoot);
    assert.equal(leaves.length, 2);
    assert.equal(
      reopened.panes[leaves[0]!]?.url,
      'https://developer.apple.com/documentation/appkit/nssplitview',
    );
    assert.equal(
      reopened.panes[leaves[1]!]?.url,
      'https://en.wikipedia.org/wiki/Tiling_window_manager',
    );
    assert.equal(reopened.activePaneId, leaves[1]!);
  }
  // Tab-scoped floating pane also restored!
  assert.equal(reopened.floatingPanes.length, 1);
  assert.equal(reopened.floatingPanes[0]!.tabId, reopened.activeTabId);
  assert.equal(
    reopened.panes[reopened.floatingPanes[0]!.paneId]?.url,
    'https://www.youtube.com/watch?v=aqz-KE-bpKQ',
  );
  assert.ok(originalRatio > 0.565);
});

test('closing a pane then its tab restores in strict LIFO order, and orphaned pane restores as a new tab', () => {
  let state = createInitialWorkspace();
  // Close pane-docs (pushed #1), then close tab-reading-return (pushed #2)
  state = closePane(state, 'pane-docs');
  state = closeTab(state, 'tab-reading-return');
  assert.equal(state.closedHistory?.length, 2);

  // First reopen restores tab-reading-return
  const step1 = WorkspaceEngine.reopenLastClosed(state, WINDOW);
  assert.equal(step1.tabs.find((t) => t.id === step1.activeTabId)?.title, 'Return of Tiling');
  assert.equal(step1.closedHistory?.length, 1);

  // Second reopen restores pane-docs back into tab-work-split-tree
  const step2 = WorkspaceEngine.reopenLastClosed(step1, WINDOW);
  assert.equal(step2.activeTabId, 'tab-work-split-tree');
  assert.equal(collectLeafIds(step2.tabs[0]!.root).length, 3);
  assert.equal(step2.closedHistory?.length, 0);

  // If a closed pane's originating tab no longer exists when reopened, it opens in a new tab
  let orphanScenario = closePane(createInitialWorkspace(), 'pane-docs');
  // Remove tab-work-split-tree manually from tabs to simulate missing originating tab
  const paneEntry = orphanScenario.closedHistory![0]!;
  orphanScenario = {
    ...closeTab(orphanScenario, 'tab-work-split-tree'),
    closedHistory: [paneEntry],
  };
  const restoredAsTab = reopenLastClosed(orphanScenario, WINDOW);
  assert.equal(restoredAsTab.tabs.at(-1)?.id, restoredAsTab.activeTabId);
  assert.equal(restoredAsTab.tabs.at(-1)?.group, 'WORK');
  assert.equal(
    restoredAsTab.panes[restoredAsTab.activePaneId]?.title,
    'NSSplitView',
  );
});

test('closing the last tab still records it in closedHistory so reopenLastClosed restores it', () => {
  let state = createInitialWorkspace();
  for (const tab of [...state.tabs]) {
    state = closeTab(state, tab.id);
  }
  assert.equal(state.tabs.length, 1);
  assert.equal(state.closedHistory?.length, 5);

  const reopened = reopenLastClosed(state, WINDOW);
  assert.equal(reopened.tabs.length, 2);
  assert.equal(reopened.tabs.find((t) => t.id === reopened.activeTabId)?.title, 'Lo-fi radio');
});

test('closedHistory is bounded to MAX_CLOSED_HISTORY (25) entries and drops oldest beyond capacity', () => {
  assert.equal(MAX_CLOSED_HISTORY, 25);
  let state = createInitialWorkspace();
  for (let i = 1; i <= 30; i += 1) {
    state = createTab(state, {
      url: `https://tab-${i}.example`,
      title: `Tab ${i}`,
      group: 'WORK',
    });
    state = closeTab(state, state.activeTabId);
  }
  assert.equal(state.closedHistory?.length, 25);

  const restoredTitles: string[] = [];
  for (let i = 0; i < 25; i += 1) {
    state = reopenLastClosed(state, WINDOW);
    const activeTab = state.tabs.find((t) => t.id === state.activeTabId)!;
    restoredTitles.push(activeTab.title);
  }
  assert.equal(state.closedHistory?.length, 0);
  // LIFO: Tab 30 down to Tab 6 (Tabs 1..5 were evicted)
  assert.equal(restoredTitles[0], 'Tab 30');
  assert.equal(restoredTitles[24], 'Tab 6');
  assert.equal(reopenLastClosed(state, WINDOW), state);
});
