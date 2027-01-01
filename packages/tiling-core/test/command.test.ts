import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createInitialWorkspace,
  floatPane,
  fuzzyMatch,
  looksLikeNavigableUrl,
  rankCommandItems,
  scoreFuzzyMatch,
  splitHighlightSegments,
  togglePinTab,
  toggleZoomPane,
} from '../src/index.ts';
import type { CommandActionId, CommandHistoryEntry } from '../src/index.ts';

test('scoreFuzzyMatch / fuzzyMatch scores prefix, word, camelCase, path, and consecutive matches accurately', () => {
  assert.equal(fuzzyMatch, scoreFuzzyMatch);
  assert.deepEqual(scoreFuzzyMatch('', 'NSSplitView'), { score: 0, indices: [] });
  assert.deepEqual(scoreFuzzyMatch('   ', 'NSSplitView'), { score: 0, indices: [] });
  assert.equal(scoreFuzzyMatch('xyz', 'NSSplitView'), null);
  assert.equal(scoreFuzzyMatch('longerthan', 'short'), null);

  const exact = scoreFuzzyMatch('split', 'split');
  const prefix = scoreFuzzyMatch('split', 'Split pane right');
  const wordBoundary = scoreFuzzyMatch('split', 'Vertical split view');
  const scattered = scoreFuzzyMatch('split', 'super playlist');
  assert.ok(exact && prefix && wordBoundary && scattered);
  assert.ok(exact.score > prefix.score);
  assert.ok(prefix.score > wordBoundary.score);
  assert.ok(wordBoundary.score > scattered.score);

  // Consecutive prefix wins when the prefix itself matches; camelCase boundary beats an earlier interior letter.
  const prefixSp = scoreFuzzyMatch('sp', 'splitPane');
  assert.ok(prefixSp);
  assert.deepEqual(prefixSp.indices, [0, 1]);

  const camel = scoreFuzzyMatch('sp', 'stopPane');
  assert.ok(camel);
  assert.deepEqual(camel.indices, [0, 4]);

  const pathMatch = scoreFuzzyMatch('td', 'tabs/docking.ts');
  assert.ok(pathMatch);
  assert.deepEqual(pathMatch.indices, [0, 5]);

  const word = scoreFuzzyMatch('sr', 'Split pane right');
  assert.ok(word);
  assert.deepEqual(word.indices, [0, 11]);

  const consec = scoreFuzzyMatch('dock', 'docking notes');
  const spread = scoreFuzzyMatch('dock', 'do not click');
  assert.ok(consec && spread);
  assert.ok(consec.score > spread.score);
});

test('splitHighlightSegments partitions text losslessly', () => {
  assert.deepEqual(splitHighlightSegments('Split pane', []), [
    { text: 'Split pane', highlighted: false },
  ]);
  assert.deepEqual(splitHighlightSegments('Split pane', [0, 1, 6]), [
    { text: 'Sp', highlighted: true },
    { text: 'lit ', highlighted: false },
    { text: 'p', highlighted: true },
    { text: 'ane', highlighted: false },
  ]);
});

test('looksLikeNavigableUrl distinguishes URLs/hosts from search queries', () => {
  const urls = [
    'https://developer.apple.com/documentation/appkit/nssplitview',
    'http://example.com',
    'about:blank',
    'localhost',
    'localhost:5173/command.html',
    '127.0.0.1:8080/health',
    'example.com',
    'docs.github.com/en/actions',
  ];
  for (const input of urls) {
    assert.equal(looksLikeNavigableUrl(input), true, `expected URL: ${input}`);
  }

  const queries = [
    '',
    '   ',
    'nssplitview',
    'split pane right',
    'how to tile windows',
    '.env',
    'foo..bar',
  ];
  for (const input of queries) {
    assert.equal(looksLikeNavigableUrl(input), false, `expected search query: ${input}`);
  }
});

test('rankCommandItems exposes all Slice 2 action IDs and toggles float-active-pane vs dock-active-pane', () => {
  const initial = createInitialWorkspace();
  const tiledActions = rankCommandItems(initial, '>');
  assert.equal(tiledActions.commandsOnly, true);
  assert.equal(tiledActions.groups.length, 1);
  assert.equal(tiledActions.groups[0]!.key, 'actions');

  const tiledIds = tiledActions.items.map((item) => item.request.actionId);
  const expectedTiled: CommandActionId[] = [
    'toggle-tab-bar',
    'toggle-tab-bar-orientation',
    'float-active-pane',
    'split-right',
    'split-down',
    'toggle-zoom-pane',
    'equalize-splits',
    'rotate-split',
    'toggle-pin-tab',
    'rename-tab',
    'duplicate-tab',
    'duplicate-pane',
    'toggle-pane-header-autohide',
    'new-tab',
    'focus-url',
    'reload-pane',
    'hard-reload-pane',
    'close-pane',
  ];
  assert.deepEqual(tiledIds, expectedTiled);

  const zoomed = toggleZoomPane(initial);
  const zoomItem = rankCommandItems(zoomed, '> zoom').items.find(
    (item) => item.request.actionId === 'toggle-zoom-pane',
  );
  assert.equal(zoomItem?.title, 'Unzoom pane');

  const pinned = togglePinTab(initial);
  const pinItem = rankCommandItems(pinned, '> pin').items.find(
    (item) => item.request.actionId === 'toggle-pin-tab',
  );
  assert.equal(pinItem?.title, 'Unpin active tab');

  const hardReloadItem = rankCommandItems(initial, '> hard reload').items.find(
    (item) => item.request.actionId === 'hard-reload-pane',
  );
  assert.equal(hardReloadItem?.title, 'Hard Reload Pane');
  assert.equal(hardReloadItem?.shortcut, '⇧⌘R');
  const bypassCacheItem = rankCommandItems(initial, '> bypass cache').items.find(
    (item) => item.request.actionId === 'hard-reload-pane',
  );
  assert.equal(bypassCacheItem?.request.actionId, 'hard-reload-pane');

  const floated = floatPane(initial, initial.activePaneId);
  const floatedActions = rankCommandItems(floated, '>');
  const floatedIds = floatedActions.items.map((item) => item.request.actionId);
  assert.equal(floatedIds.includes('dock-active-pane'), true);
  assert.equal(floatedIds.includes('float-active-pane'), false);
});

test('rankCommandItems supports > actions-only mode, open panes/tabs, history, and navigate/search fallback', () => {
  const history: CommandHistoryEntry[] = [
    { url: 'https://developer.mozilla.org/en-US/docs/Web/API', title: 'MDN Web APIs' },
    { url: 'https://news.ycombinator.com', title: 'Hacker News' },
    { url: 'https://news.ycombinator.com', title: 'Hacker News Duplicate' },
  ];
  const state = floatPane(createInitialWorkspace(), 'pane-video');

  const empty = rankCommandItems(state, '', history);
  assert.equal(empty.commandsOnly, false);
  assert.deepEqual(
    empty.groups.map((g) => g.key),
    ['open', 'actions', 'navigate'],
  );
  const floatingItem = empty.groups[0]!.items.find((i) => i.request.paneId === 'pane-video');
  assert.ok(floatingItem);
  assert.equal(floatingItem.badge, 'Floating');
  assert.equal(floatingItem.meta, 'Active');

  const cmdOnly = rankCommandItems(state, '> split right', history);
  assert.equal(cmdOnly.commandsOnly, true);
  assert.equal(cmdOnly.normalizedQuery, 'split right');
  assert.deepEqual(
    cmdOnly.groups.map((g) => g.key),
    ['actions'],
  );
  assert.equal(cmdOnly.items[0]?.request.actionId, 'split-right');

  const urlQuery = rankCommandItems(state, 'developer.mozilla.org', history);
  const navGroup = urlQuery.groups.find((g) => g.key === 'navigate');
  assert.ok(navGroup);
  assert.equal(navGroup.items[0]?.request.kind, 'navigate');
  assert.equal(navGroup.items[0]?.request.input, 'developer.mozilla.org');
  assert.equal(navGroup.items[0]?.supportsOpenTargets, true);
  assert.equal(navGroup.items[1]?.request.kind, 'search');
  assert.equal(
    navGroup.items.filter((i) => i.request.input === 'https://developer.mozilla.org/en-US/docs/Web/API').length,
    1,
  );

  const searchQuery = rankCommandItems(state, 'tiling window manager', history);
  const searchNav = searchQuery.groups.find((g) => g.key === 'navigate');
  assert.ok(searchNav);
  assert.equal(searchNav.items.some((i) => i.request.kind === 'navigate' && i.meta === 'Navigate'), false);
  assert.equal(searchNav.items[0]?.request.kind, 'search');
  assert.equal(searchNav.items[0]?.supportsOpenTargets, true);
});
