import test from 'node:test';
import assert from 'node:assert/strict';
import {
  WORKSPACE_SCHEMA_VERSION,
  collectLeafIds,
  computeWorkspaceSnapshot,
  createInitialWorkspace,
  createTab,
  deserializeWorkspace,
  floatPane,
  resizeGutter,
  resizeSidebar,
  selectTab,
  serializeWorkspace,
  setFloatingPaneAlwaysOnTop,
  setPaneHeaderAutoHide,
  setPaneSleeping,
  setTabBarMode,
  splitPane,
  togglePinTab,
  toggleZoomPane,
  updatePaneMeta,
} from '../src/index.ts';
import type { WorkspaceState } from '../src/index.ts';

const WINDOW = { width: 1440, height: 900 };

test('serializeWorkspace / deserializeWorkspace round-trips full workspace state with schemaVersion 1', () => {
  let state = createInitialWorkspace();
  state = setTabBarMode(state, 'side');
  state = resizeSidebar(state, 248);
  state = setPaneHeaderAutoHide(state, false);

  state = createTab(state, {
    url: 'https://tilde.browser/research',
    title: 'Research Workspace',
  });
  const researchTabId = state.activeTabId;
  const firstPaneId = state.activePaneId;
  state = updatePaneMeta(state, firstPaneId, {
    faviconUrl: 'https://tilde.browser/icon.png',
    isMuted: true,
    isLoading: true,
    isAudible: true,
    canGoBack: true,
  });
  state = splitPane(state, firstPaneId, 'vertical', 'https://tilde.browser/notes');
  const secondPaneId = state.activePaneId;
  state = updatePaneMeta(state, secondPaneId, { title: 'Notes' });
  state = resizeGutter(state, '', 80, WINDOW);

  // Add a floating pane (pinned) and a regular tab-scoped floating pane
  state = selectTab(state, 'tab-work-split-tree');
  state = floatPane(state, 'pane-video', { x: 320, y: 120, width: 520, height: 340 }, WINDOW);
  state = setFloatingPaneAlwaysOnTop(state, 'pane-video', true);
  state = floatPane(state, 'pane-article', { x: 260, y: 180, width: 460, height: 300 }, WINDOW);
  state = selectTab(state, researchTabId);

  const serialized = serializeWorkspace(state);
  assert.equal(serialized.schemaVersion, WORKSPACE_SCHEMA_VERSION);
  assert.equal(serialized.schemaVersion, 1);
  assert.equal(serialized.tabBarMode, 'side');
  assert.equal(serialized.lastVisibleTabBarMode, 'side');
  assert.equal(serialized.sidebarWidth, 248);
  assert.equal(serialized.paneHeaderAutoHide, false);
  assert.equal('groups' in serialized, false);
  assert.equal('nextGroupSeq' in serialized, false);
  assert.equal(serialized.tabs.every((t) => !('group' in t)), true);

  // Round-trip both as parsed object and as JSON string
  for (const input of [serialized, JSON.stringify(serialized)]) {
    const restored = deserializeWorkspace(input);
    assert.equal(restored.tabBarMode, 'side');
    assert.equal(restored.lastVisibleTabBarMode, 'side');
    assert.equal(restored.sidebarWidth, 248);
    assert.equal(restored.paneHeaderAutoHide, false);
    assert.equal(restored.activeTabId, researchTabId);
    assert.equal(restored.activePaneId, secondPaneId);
    assert.equal('groups' in restored, false);
    assert.equal(restored.tabs.length, state.tabs.length);

    const restoredResearch = restored.tabs.find((t) => t.id === researchTabId);
    const originalResearch = state.tabs.find((t) => t.id === researchTabId);
    assert.ok(restoredResearch && originalResearch);
    assert.deepEqual(restoredResearch.root, originalResearch.root);

    // Persistent pane fields kept, transient runtime fields reset
    const restoredFirst = restored.panes[firstPaneId]!;
    assert.equal(restoredFirst.url, 'https://tilde.browser/research');
    assert.equal(restoredFirst.title, 'Research Workspace');
    assert.equal(restoredFirst.faviconUrl, 'https://tilde.browser/icon.png');
    assert.equal(restoredFirst.isMuted, true);
    assert.equal(restoredFirst.isLoading, false);
    assert.equal(restoredFirst.isAudible, false);
    assert.equal(restoredFirst.canGoBack, false);
    assert.equal(restoredFirst.canGoForward, false);

    // Floating panes preserved with stacking invariant (regular below alwaysOnTop)
    assert.equal(restored.floatingPanes.length, 2);
    const restoredArticle = restored.floatingPanes.find((f) => f.paneId === 'pane-article')!;
    const restoredVideo = restored.floatingPanes.find((f) => f.paneId === 'pane-video')!;
    assert.equal(restoredArticle.alwaysOnTop, false);
    assert.equal(restoredVideo.alwaysOnTop, true);
    assert.ok(restoredArticle.zIndex < restoredVideo.zIndex);
    assert.deepEqual(restoredVideo.rect, { x: 320, y: 120, width: 520, height: 340 });

    // Snapshot builds cleanly from restored state
    const snap = computeWorkspaceSnapshot(restored, WINDOW, true);
    assert.equal(snap.paneHeaderAutoHide, false);
    assert.equal('groups' in snap, false);
    assert.equal('tabGroups' in snap, false);
    assert.equal(snap.activeTabId, researchTabId);

    // Subsequent mutations never collide with restored IDs
    const nextTab = createTab(restored, { url: 'https://after-restore.example' });
    assert.equal(nextTab.tabs.length, restored.tabs.length + 1);
    assert.equal(new Set(nextTab.tabs.map((t) => t.id)).size, nextTab.tabs.length);
  }
});

test('serializeWorkspace preserves hidden mode with remembered lastVisibleTabBarMode and prunes orphan panes', () => {
  let state = setTabBarMode(createInitialWorkspace(), 'side');
  state = setTabBarMode(state, 'hidden');
  state = {
    ...state,
    panes: {
      ...state.panes,
      'pane-orphan': {
        id: 'pane-orphan',
        url: 'https://orphan.example',
        title: 'Orphan',
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        isAudible: false,
        isMuted: false,
      },
    },
  };

  const payload = serializeWorkspace(state);
  assert.equal(payload.tabBarMode, 'hidden');
  assert.equal(payload.lastVisibleTabBarMode, 'side');
  assert.equal(payload.panes['pane-orphan'], undefined);

  const restored = deserializeWorkspace(payload);
  assert.equal(restored.tabBarMode, 'hidden');
  assert.equal(restored.lastVisibleTabBarMode, 'side');
  assert.equal(restored.panes['pane-orphan'], undefined);
});

test('deserializeWorkspace gracefully falls back on invalid JSON, primitives, empty objects, and unknown schemaVersion', () => {
  const baseline = createInitialWorkspace();
  const invalidInputs: unknown[] = [
    null,
    undefined,
    42,
    true,
    'not valid json {{{',
    '',
    '[]',
    'null',
    [],
    {},
    { schemaVersion: 0, tabs: [] },
    { schemaVersion: 2, tabs: [] },
    { schemaVersion: 99, tabBarMode: 'side' },
    { schemaVersion: '1', tabBarMode: 'side' },
    { schemaVersion: null, tabBarMode: 'side' },
  ];

  for (const raw of invalidInputs) {
    const recovered = deserializeWorkspace(raw);
    assert.equal(recovered.tabs.length, baseline.tabs.length);
    assert.equal(recovered.activeTabId, baseline.activeTabId);
    assert.equal(recovered.activePaneId, baseline.activePaneId);
    assert.equal(recovered.tabBarMode, 'top');
    assert.equal(recovered.paneHeaderAutoHide, true);
  }
});

test('deserializeWorkspace recovers valid settings from partial v1 and unversioned payloads', () => {
  const partialV1 = deserializeWorkspace({
    schemaVersion: 1,
    tabBarMode: 'side',
    sidebarWidth: 999,
    paneHeaderAutoHide: false,
    groups: [{ id: 'CUSTOM', name: 'Custom Group', collapsed: true }],
  });
  assert.equal(partialV1.tabBarMode, 'side');
  assert.equal(partialV1.lastVisibleTabBarMode, 'side');
  assert.equal(partialV1.sidebarWidth, 280);
  assert.equal(partialV1.paneHeaderAutoHide, false);
  assert.equal('groups' in partialV1, false);
  assert.equal(partialV1.tabs.length, 1);
  assert.ok(partialV1.panes[partialV1.activePaneId]);

  const unversioned = deserializeWorkspace({
    tabBarMode: 'hidden',
    lastVisibleTabBarMode: 'side',
    sidebarWidth: 200,
    paneHeaderAutoHide: false,
    panes: {
      'pane-5': { id: 'pane-5', url: 'https://legacy.example', title: 'Legacy' },
    },
    tabs: [
      {
        id: 'tab-9',
        title: 'Legacy Tab',
        group: 'WORK',
        root: { type: 'leaf', paneId: 'pane-5' },
        activePaneId: 'pane-5',
      },
    ],
    activeTabId: 'tab-9',
    activePaneId: 'pane-5',
  });
  assert.equal(unversioned.tabBarMode, 'hidden');
  assert.equal(unversioned.lastVisibleTabBarMode, 'side');
  assert.equal(unversioned.sidebarWidth, 200);
  assert.equal(unversioned.paneHeaderAutoHide, false);
  assert.equal(unversioned.tabs.length, 1);
  assert.equal(unversioned.activeTabId, 'tab-9');
  assert.equal(unversioned.activePaneId, 'pane-5');
  assert.equal(unversioned.nextTabSeq, 10);
  assert.equal(unversioned.nextPaneSeq, 6);
});

test('deserializeWorkspace sanitizes corrupt split trees, duplicate panes, bad rects, and dangling IDs without throwing', () => {
  const corrupt = {
    schemaVersion: 1,
    tabBarMode: 'bogus-mode',
    sidebarWidth: Number.NaN,
    paneHeaderAutoHide: 'nope',
    groups: [
      null,
      { id: '', name: '' },
      { id: 'WORK', name: 'WORK', collapsed: false },
      { id: 'WORK', name: 'Duplicate', collapsed: true },
    ],
    panes: {
      'pane-a': { id: 'pane-a', url: 'https://a.example', title: 'A' },
      'pane-b': { id: 'pane-b', url: '', title: '' },
      'pane-float': { id: 'pane-float', url: 'https://float.example', title: 'Float' },
      'pane-unused': { id: 'pane-unused', url: 'https://unused.example', title: 'Unused' },
      'pane-broken': 'not-an-object',
    },
    tabs: [
      null,
      {
        id: 'tab-valid',
        title: 'Valid Tab',
        group: 'UNLISTED',
        root: {
          type: 'split',
          direction: 'diagonal',
          ratio: 99,
          first: {
            type: 'split',
            direction: 'vertical',
            ratio: Number.NaN,
            first: { type: 'leaf', paneId: 'pane-a' },
            second: { type: 'leaf', paneId: 'pane-missing' },
          },
          second: { type: 'leaf', paneId: 'pane-b' },
        },
        activePaneId: 'pane-missing',
      },
      {
        // Duplicate pane-a should be pruned, leaving this tab empty -> dropped
        id: 'tab-dup',
        title: 'Duplicate Leaf Tab',
        group: 'WORK',
        root: { type: 'leaf', paneId: 'pane-a' },
        activePaneId: 'pane-a',
      },
      {
        // Floating-only tab should survive because pane-float belongs to it
        id: 'tab-float-only',
        title: 'Float Only',
        group: 'WORK',
        root: null,
        activePaneId: 'pane-float',
      },
    ],
    floatingPanes: [
      // Duplicate of already-tiled pane-a must be dropped
      { paneId: 'pane-a', tabId: 'tab-valid', rect: { x: 10, y: 10, width: 400, height: 300 }, zIndex: 1, alwaysOnTop: false },
      // Valid floating pane with corrupt rect
      { paneId: 'pane-float', tabId: 'tab-float-only', rect: { x: Number.NaN, y: -999, width: 10, height: 10 }, zIndex: -5, alwaysOnTop: true },
    ],
    activeTabId: 'tab-nonexistent',
    activePaneId: 'pane-nonexistent',
    nextTabSeq: -10,
    nextPaneSeq: 0,
  };

  const state = deserializeWorkspace(corrupt);
  assert.equal(state.tabBarMode, 'top');
  assert.equal(state.sidebarWidth, 216);
  assert.equal(state.paneHeaderAutoHide, true);
  assert.equal(state.tabs.length, 2);
  assert.deepEqual(
    state.tabs.map((t) => t.id),
    ['tab-valid', 'tab-float-only'],
  );

  // Legacy group metadata is ignored
  assert.equal('groups' in state, false);

  // Corrupt nested split collapsed to (pane-a | pane-b) with clamped ratio 0.95
  const validTab = state.tabs[0]!;
  assert.equal(validTab.root?.type, 'split');
  if (validTab.root?.type === 'split') {
    assert.equal(validTab.root.direction, 'horizontal');
    assert.ok(Math.abs(validTab.root.weights[0]! - 0.95) < 1e-12);
    assert.ok(Math.abs(validTab.root.weights[1]! - 0.05) < 1e-12);
    assert.deepEqual(collectLeafIds(validTab.root), ['pane-a', 'pane-b']);
  }
  assert.equal(validTab.activePaneId, 'pane-a');
  assert.equal(state.panes['pane-b']?.url, 'about:blank');
  assert.equal(state.panes['pane-b']?.title, 'New Tab');
  assert.equal(state.panes['pane-unused'], undefined);

  // Floating pane recovered with valid geometry and zIndex
  assert.equal(state.floatingPanes.length, 1);
  assert.equal(state.floatingPanes[0]!.paneId, 'pane-float');
  assert.equal(state.floatingPanes[0]!.zIndex, 1);
  assert.ok(state.floatingPanes[0]!.rect.width >= 320);
  assert.ok(state.floatingPanes[0]!.rect.height >= 200);

  // Active pointers repaired
  assert.equal(state.activeTabId, 'tab-valid');
  assert.equal(state.activePaneId, 'pane-a');
  assert.equal(state.nextTabSeq, 1);
  assert.equal(state.nextPaneSeq, 1);
});

test('serializeWorkspace tolerates legacy WorkspaceState objects missing optional fields', () => {
  const initial = createInitialWorkspace();
  const legacy: WorkspaceState = {
    tabBarMode: initial.tabBarMode,
    lastVisibleTabBarMode: initial.lastVisibleTabBarMode,
    sidebarWidth: initial.sidebarWidth,
    tabs: initial.tabs,
    activeTabId: initial.activeTabId,
    panes: initial.panes,
    floatingPanes: initial.floatingPanes,
    activePaneId: initial.activePaneId,
    nextTabSeq: initial.nextTabSeq,
    nextPaneSeq: initial.nextPaneSeq,
  };
  const payload = serializeWorkspace(legacy);
  assert.equal(payload.schemaVersion, 1);
  assert.equal(payload.paneHeaderAutoHide, true);
  assert.equal('groups' in payload, false);
  const restored = deserializeWorkspace(payload);
  assert.equal(restored.tabs.length, initial.tabs.length);
  assert.equal(restored.paneHeaderAutoHide, true);
});

test('serializeWorkspace / deserializeWorkspace persists isPinned under schemaVersion 1, resets transient zoom/sleep, and stays backward-compatible', () => {
  let state = createInitialWorkspace();
  state = togglePinTab(state, 'tab-media-lofi');
  state = togglePinTab(state, 'tab-work-pr-review');
  state = toggleZoomPane(state, 'pane-docs');
  state = setPaneSleeping(state, 'pane-article', true, 123456);

  const serialized = serializeWorkspace(state);
  assert.equal(serialized.schemaVersion, 1);
  assert.equal(serialized.tabs[0]?.id, 'tab-media-lofi');
  assert.equal(serialized.tabs[0]?.isPinned, true);
  assert.equal(serialized.tabs[1]?.id, 'tab-work-pr-review');
  assert.equal(serialized.tabs[1]?.isPinned, true);
  assert.equal(serialized.tabs[2]?.isPinned, false);
  // Transient zoom & sleep are not persisted in v1 schema
  assert.equal('zoomedPaneId' in serialized, false);
  assert.equal('isSleeping' in serialized.panes['pane-article']!, false);

  const restored = deserializeWorkspace(JSON.stringify(serialized));
  assert.equal(restored.zoomedPaneId, null);
  assert.equal(restored.tabs[0]?.id, 'tab-media-lofi');
  assert.equal(restored.tabs[0]?.isPinned, true);
  assert.equal(restored.tabs[1]?.id, 'tab-work-pr-review');
  assert.equal(restored.tabs[1]?.isPinned, true);
  assert.equal(restored.tabs[2]?.isPinned, false);
  // Panes wake up cleanly on cold deserialize with valid lastActiveAt
  assert.equal(restored.panes['pane-article']?.isSleeping, false);
  assert.equal(restored.panes['pane-article']?.sleptAt, undefined);
  assert.equal(typeof restored.panes['pane-article']?.lastActiveAt, 'number');

  // Backward compatibility: v1 payload without isPinned defaults to false,
  // and out-of-order pinned tabs are normalized before unpinned tabs.
  const legacyV1 = {
    schemaVersion: 1,
    tabBarMode: 'top',
    lastVisibleTabBarMode: 'top',
    sidebarWidth: 216,
    tabs: [
      {
        id: 'tab-u',
        title: 'Unpinned',
        group: 'WORK',
        root: { type: 'leaf', paneId: 'pane-u' },
        activePaneId: 'pane-u',
      },
      {
        id: 'tab-p',
        title: 'Pinned Later In Payload',
        group: 'WORK',
        root: { type: 'leaf', paneId: 'pane-p' },
        activePaneId: 'pane-p',
        isPinned: true,
      },
    ],
    panes: {
      'pane-u': { id: 'pane-u', url: 'https://u.example', title: 'U', isMuted: false },
      'pane-p': { id: 'pane-p', url: 'https://p.example', title: 'P', isMuted: false },
    },
    floatingPanes: [],
    activeTabId: 'tab-u',
    activePaneId: 'pane-u',
  };
  const normalized = deserializeWorkspace(legacyV1);
  assert.equal(normalized.zoomedPaneId, null);
  assert.deepEqual(
    normalized.tabs.map((t) => ({ id: t.id, isPinned: t.isPinned })),
    [
      { id: 'tab-p', isPinned: true },
      { id: 'tab-u', isPinned: false },
    ],
  );
});

test('deserializeWorkspace migrates legacy binary split trees (first/second/ratio) into normalized n-ary containers preserving proportions', () => {
  const legacyBinary = {
    schemaVersion: 1,
    tabBarMode: 'top',
    lastVisibleTabBarMode: 'top',
    sidebarWidth: 216,
    tabs: [
      {
        id: 'tab-legacy',
        title: 'Legacy Binary 3-Col',
        group: 'WORK',
        activePaneId: 'pane-1',
        root: {
          type: 'split',
          direction: 'horizontal',
          ratio: 0.4,
          first: { type: 'leaf', paneId: 'pane-1' },
          second: {
            type: 'split',
            direction: 'horizontal',
            ratio: 0.5,
            first: { type: 'leaf', paneId: 'pane-2' },
            second: { type: 'leaf', paneId: 'pane-3' },
          },
        },
      },
    ],
    panes: {
      'pane-1': { id: 'pane-1', url: 'https://1.example', title: 'One', isMuted: false },
      'pane-2': { id: 'pane-2', url: 'https://2.example', title: 'Two', isMuted: false },
      'pane-3': { id: 'pane-3', url: 'https://3.example', title: 'Three', isMuted: false },
    },
    floatingPanes: [],
    activeTabId: 'tab-legacy',
    activePaneId: 'pane-1',
    nextTabSeq: 2,
    nextPaneSeq: 4,
  };

  const migrated = deserializeWorkspace(legacyBinary);
  const root = migrated.tabs[0]!.root;
  assert.ok(root && root.type === 'split');
  assert.equal(root.direction, 'horizontal');
  assert.equal(root.children.length, 3);
  assert.deepEqual(collectLeafIds(root), ['pane-1', 'pane-2', 'pane-3']);
  // Exact proportions preserved: 0.4, 0.6 * 0.5 = 0.3, 0.6 * 0.5 = 0.3
  assert.ok(Math.abs(root.weights[0]! - 0.4) < 1e-12);
  assert.ok(Math.abs(root.weights[1]! - 0.3) < 1e-12);
  assert.ok(Math.abs(root.weights[2]! - 0.3) < 1e-12);

  // Re-serializing outputs the n-ary children/weights schema under schemaVersion 1
  const reserialized = serializeWorkspace(migrated);
  assert.equal(reserialized.schemaVersion, 1);
  assert.deepEqual(reserialized.tabs[0]!.root, root);
});

test('deserializeWorkspace gracefully ignores legacy workspace.json groups, nextGroupSeq, and tab.group into a flat tab list', () => {
  const legacyWorkspaceJson = JSON.stringify({
    schemaVersion: 1,
    tabBarMode: 'side',
    lastVisibleTabBarMode: 'side',
    sidebarWidth: 232,
    paneHeaderAutoHide: false,
    groups: [
      { id: 'WORK', name: 'WORK', collapsed: false },
      { id: 'READING', name: 'READING', collapsed: true },
      { id: 'Research', name: 'Research', collapsed: false },
    ],
    nextGroupSeq: 4,
    tabs: [
      {
        id: 'tab-1',
        title: 'Pinned Docs',
        customTitle: 'Pinned Docs',
        group: 'WORK',
        root: { type: 'leaf', paneId: 'pane-1' },
        activePaneId: 'pane-1',
        isPinned: true,
      },
      {
        id: 'tab-2',
        title: 'Collapsed Group Tab',
        group: 'READING',
        root: {
          type: 'split',
          direction: 'horizontal',
          weights: [0.6, 0.4],
          children: [
            { type: 'leaf', paneId: 'pane-2' },
            { type: 'leaf', paneId: 'pane-3' },
          ],
        },
        activePaneId: 'pane-2',
        isPinned: false,
      },
      {
        id: 'tab-3',
        title: 'Custom Group Tab',
        group: 'Research',
        root: { type: 'leaf', paneId: 'pane-4' },
        activePaneId: 'pane-4',
        isPinned: false,
      },
    ],
    panes: {
      'pane-1': { id: 'pane-1', url: 'https://docs.example', title: 'Docs', isMuted: false },
      'pane-2': { id: 'pane-2', url: 'https://a.example', title: 'A', isMuted: false },
      'pane-3': { id: 'pane-3', url: 'https://b.example', title: 'B', isMuted: true },
      'pane-4': { id: 'pane-4', url: 'https://research.example', title: 'Research', isMuted: false },
    },
    floatingPanes: [],
    activeTabId: 'tab-2',
    activePaneId: 'pane-2',
    nextTabSeq: 4,
    nextPaneSeq: 5,
  });

  const restored = deserializeWorkspace(legacyWorkspaceJson);
  assert.equal(restored.tabBarMode, 'side');
  assert.equal(restored.sidebarWidth, 232);
  assert.equal(restored.paneHeaderAutoHide, false);
  assert.equal(restored.activeTabId, 'tab-2');
  assert.equal(restored.activePaneId, 'pane-2');
  assert.deepEqual(
    restored.tabs.map((t) => ({ id: t.id, isPinned: t.isPinned })),
    [
      { id: 'tab-1', isPinned: true },
      { id: 'tab-2', isPinned: false },
      { id: 'tab-3', isPinned: false },
    ],
  );
  assert.equal('groups' in restored, false);
  assert.equal('nextGroupSeq' in restored, false);
  assert.equal(restored.tabs.every((t) => !('group' in t)), true);

  const reserialized = serializeWorkspace(restored);
  assert.equal('groups' in reserialized, false);
  assert.equal('nextGroupSeq' in reserialized, false);
  assert.equal(reserialized.tabs.every((t) => !('group' in t)), true);
  assert.equal(reserialized.tabs.length, 3);
});
