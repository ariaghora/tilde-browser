import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_TAB_GROUPS,
  WorkspaceEngine,
  closeTab,
  computeWorkspaceSnapshot,
  createGroup,
  createInitialWorkspace,
  createTab,
  deleteGroup,
  renameGroup,
  reopenLastClosed,
  reorderGroups,
  setPaneHeaderAutoHide,
  setTabGroup,
  toggleGroupCollapsed,
  togglePaneHeaderAutoHide,
} from '../src/index.ts';

const WINDOW = { width: 1440, height: 900 };

test('initial workspace defines ordered default groups WORK, READING, MEDIA with accurate snapshot counts', () => {
  const state = createInitialWorkspace();
  assert.deepEqual(DEFAULT_TAB_GROUPS, ['WORK', 'READING', 'MEDIA']);
  assert.deepEqual(
    state.groups?.map((g) => ({ id: g.id, name: g.name, collapsed: g.collapsed })),
    [
      { id: 'WORK', name: 'WORK', collapsed: false },
      { id: 'READING', name: 'READING', collapsed: false },
      { id: 'MEDIA', name: 'MEDIA', collapsed: false },
    ],
  );

  const snap = computeWorkspaceSnapshot(state, WINDOW, true);
  assert.deepEqual(snap.groups, [
    { id: 'WORK', name: 'WORK', collapsed: false, tabCount: 2 },
    { id: 'READING', name: 'READING', collapsed: false, tabCount: 2 },
    { id: 'MEDIA', name: 'MEDIA', collapsed: false, tabCount: 1 },
  ]);
  assert.deepEqual(snap.tabGroups, snap.groups);
});

test('createGroup appends user-defined groups and rejects empty or duplicate names', () => {
  const initial = createInitialWorkspace();
  assert.equal(createGroup(initial, ''), initial);
  assert.equal(createGroup(initial, '   '), initial);
  assert.equal(createGroup(initial, 'work'), initial);
  assert.equal(createGroup(initial, 'WORK'), initial);

  const withResearch = createGroup(initial, '  Research  ');
  assert.equal(withResearch.groups?.length, 4);
  assert.deepEqual(withResearch.groups?.at(-1), {
    id: 'Research',
    name: 'Research',
    collapsed: false,
  });
  // Immutable
  assert.equal(initial.groups?.length, 3);

  const withCollapsed = createGroup(withResearch, 'Archive', { collapsed: true });
  assert.deepEqual(withCollapsed.groups?.at(-1), {
    id: 'Archive',
    name: 'Archive',
    collapsed: true,
  });

  // Duplicate case-insensitive rejected
  assert.equal(createGroup(withCollapsed, 'research'), withCollapsed);
});

test('renameGroup updates group label, tab references, and closed-history references', () => {
  let state = createInitialWorkspace();
  state = closeTab(state, 'tab-reading-docking');

  const renamed = renameGroup(state, 'READING', 'Docs');
  assert.deepEqual(
    renamed.groups?.map((g) => g.name),
    ['WORK', 'Docs', 'MEDIA'],
  );
  // Existing tabs in READING moved to Docs
  assert.equal(
    renamed.tabs.find((t) => t.id === 'tab-reading-return')?.group,
    'Docs',
  );
  // Reopening a closed tab from the renamed group places it in Docs
  const reopened = reopenLastClosed(renamed);
  assert.equal(
    reopened.tabs.find((t) => t.id === reopened.activeTabId)?.group,
    'Docs',
  );

  // Case-only rename on the same group succeeds
  const recased = renameGroup(renamed, 'WORK', 'Work');
  assert.equal(recased.groups?.[0]?.name, 'Work');
  assert.equal(recased.tabs[0]?.group, 'Work');

  // Invalid renames no-op
  assert.equal(renameGroup(renamed, 'MISSING', 'Other'), renamed);
  assert.equal(renameGroup(renamed, 'WORK', '   '), renamed);
  assert.equal(renameGroup(renamed, 'WORK', 'WORK'), renamed);
  assert.equal(renameGroup(renamed, 'WORK', 'docs'), renamed);
});

test('deleteGroup removes group, reassigns tabs to fallback, and preserves the last group', () => {
  let state = createInitialWorkspace();
  // Delete READING -> defaults to first remaining group (WORK)
  const withoutReading = deleteGroup(state, 'READING');
  assert.deepEqual(
    withoutReading.groups?.map((g) => g.id),
    ['WORK', 'MEDIA'],
  );
  assert.equal(withoutReading.tabs.filter((t) => t.group === 'WORK').length, 4);
  assert.equal(withoutReading.tabs.some((t) => t.group === 'READING'), false);

  // Explicit fallbackGroupId
  const movedToMedia = deleteGroup(state, 'WORK', 'MEDIA');
  assert.deepEqual(
    movedToMedia.groups?.map((g) => g.id),
    ['READING', 'MEDIA'],
  );
  assert.equal(movedToMedia.tabs.filter((t) => t.group === 'MEDIA').length, 3);

  // Cannot delete the final remaining group
  let singleGroup = deleteGroup(withoutReading, 'MEDIA');
  assert.deepEqual(
    singleGroup.groups?.map((g) => g.id),
    ['WORK'],
  );
  assert.equal(deleteGroup(singleGroup, 'WORK'), singleGroup);
  assert.equal(deleteGroup(state, 'DOES_NOT_EXIST'), state);
});

test('reorderGroups reorders groups defensively and appends omitted groups', () => {
  const initial = createInitialWorkspace();
  assert.equal(reorderGroups(initial, ['WORK', 'READING', 'MEDIA']), initial);

  const reordered = reorderGroups(initial, ['MEDIA', 'WORK', 'READING']);
  assert.deepEqual(
    reordered.groups?.map((g) => g.id),
    ['MEDIA', 'WORK', 'READING'],
  );

  // Partial list + unknown/duplicate IDs keeps omitted groups at the end
  const partial = reorderGroups(initial, ['reading', 'UNKNOWN', 'READING']);
  assert.deepEqual(
    partial.groups?.map((g) => g.id),
    ['READING', 'WORK', 'MEDIA'],
  );
});

test('setTabGroup and toggleGroupCollapsed update tabs, groups, and snapshots', () => {
  let state = createGroup(createInitialWorkspace(), 'Design');
  const moved = setTabGroup(state, 'tab-work-pr-review', 'Design');
  assert.equal(
    moved.tabs.find((t) => t.id === 'tab-work-pr-review')?.group,
    'Design',
  );
  assert.equal(setTabGroup(moved, 'tab-work-pr-review', 'Design'), moved);
  assert.equal(setTabGroup(moved, 'missing-tab', 'Design'), moved);
  assert.equal(setTabGroup(moved, 'tab-work-pr-review', 'missing-group'), moved);

  const collapsed = toggleGroupCollapsed(moved, 'Design');
  assert.equal(collapsed.groups?.find((g) => g.id === 'Design')?.collapsed, true);
  assert.equal(toggleGroupCollapsed(collapsed, 'Design', true), collapsed);
  const expanded = toggleGroupCollapsed(collapsed, 'Design', false);
  assert.equal(expanded.groups?.find((g) => g.id === 'Design')?.collapsed, false);
  assert.equal(toggleGroupCollapsed(expanded, 'missing-group'), expanded);

  const snap = computeWorkspaceSnapshot(collapsed, WINDOW, true);
  const designSummary = snap.groups.find((g) => g.id === 'Design');
  assert.deepEqual(designSummary, {
    id: 'Design',
    name: 'Design',
    collapsed: true,
    tabCount: 1,
  });
});

test('createTab with an unregistered group auto-creates the group entry', () => {
  const next = createTab(createInitialWorkspace(), {
    url: 'https://ops.example',
    title: 'Ops Dashboard',
    group: 'OPS',
  });
  assert.equal(next.groups?.some((g) => g.id === 'OPS'), true);
  assert.equal(next.tabs.at(-1)?.group, 'OPS');
});

test('paneHeaderAutoHide toggles cleanly and WorkspaceEngine exposes all Slice 3 operations', () => {
  const initial = createInitialWorkspace();
  assert.equal(initial.paneHeaderAutoHide, true);
  assert.equal(setPaneHeaderAutoHide(initial, true), initial);

  const pinned = setPaneHeaderAutoHide(initial, false);
  assert.equal(pinned.paneHeaderAutoHide, false);
  assert.equal(computeWorkspaceSnapshot(pinned, WINDOW, true).paneHeaderAutoHide, false);
  assert.equal(togglePaneHeaderAutoHide(pinned).paneHeaderAutoHide, true);

  assert.equal(typeof WorkspaceEngine.createGroup, 'function');
  assert.equal(typeof WorkspaceEngine.renameGroup, 'function');
  assert.equal(typeof WorkspaceEngine.deleteGroup, 'function');
  assert.equal(typeof WorkspaceEngine.reorderGroups, 'function');
  assert.equal(typeof WorkspaceEngine.setTabGroup, 'function');
  assert.equal(typeof WorkspaceEngine.toggleGroupCollapsed, 'function');
  assert.equal(typeof WorkspaceEngine.setPaneHeaderAutoHide, 'function');
  assert.equal(typeof WorkspaceEngine.togglePaneHeaderAutoHide, 'function');
  assert.equal(typeof WorkspaceEngine.reopenLastClosed, 'function');
});
