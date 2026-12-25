import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import type * as AtomicFsModule from '../src/main/storage/atomic-fs';
import type * as BrowsingStoreModule from '../src/main/storage/browsing-store';

const require = createRequire(import.meta.url);
const atomicFs = require('../dist/main/storage/atomic-fs.js') as typeof AtomicFsModule;
const browsingMod = require('../dist/main/storage/browsing-store.js') as typeof BrowsingStoreModule;

const { TILDE_DATA_DIR_ENV } = atomicFs;
const {
  BrowsingStore,
  DEFAULT_MAX_HISTORY_ENTRIES,
  HISTORY_FILE_NAME,
  BOOKMARKS_FILE_NAME,
  isTrackableHistoryUrl,
  computeFrecencyScore,
} = browsingMod;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

function makeTempDir(prefix = 'tilde-browsing-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('isTrackableHistoryUrl ignores internal schemes (about:, data:, javascript:, etc.)', () => {
  assert.equal(DEFAULT_MAX_HISTORY_ENTRIES, 5_000);

  const ignored = [
    '',
    '   ',
    'about:blank',
    'about:srcdoc',
    'ABOUT:BLANK',
    'data:text/html,<h1>Hi</h1>',
    'DATA:image/png;base64,AAAA',
    'javascript:alert(1)',
    'blob:https://example.com/123',
    'devtools://devtools/bundled/inspector.html',
    'chrome://settings',
    'view-source:https://example.com',
    'not-a-url',
  ];
  for (const url of ignored) {
    assert.equal(isTrackableHistoryUrl(url), false, `expected ignored: ${url}`);
  }

  const allowed = [
    'https://github.com/electron/electron',
    'http://localhost:5173/command.html',
    'file:///Users/demo/notes.html',
  ];
  for (const url of allowed) {
    assert.equal(isTrackableHistoryUrl(url), true, `expected allowed: ${url}`);
  }
});

test('BrowsingStore tracks history, enforces cap, debounces writes, and flushes on before-quit', async () => {
  const dir = makeTempDir();
  try {
    let now = 1_700_000_000_000;
    const fakeApp = new EventEmitter();
    const store = new BrowsingStore({
      env: { [TILDE_DATA_DIR_ENV]: dir },
      maxHistoryEntries: 3,
      historySaveDebounceMs: 80,
      beforeQuitHost: fakeApp,
      now: () => now,
    });

    // Ignored URLs never create history entries.
    assert.equal(store.recordVisit({ url: 'about:blank', title: 'Blank' }), null);
    assert.equal(store.recordVisit({ url: 'data:text/plain,hello', title: 'Data' }), null);
    assert.equal(store.getHistoryCount(), 0);

    // Record visits and increment visitCount on normalized duplicate URL.
    const first = store.recordVisit({
      url: 'https://github.com/',
      title: 'GitHub',
      faviconUrl: 'https://github.com/favicon.ico',
    });
    assert.ok(first);
    assert.equal(first.visitCount, 1);

    now += 1000;
    const second = store.recordVisit({
      url: 'https://GitHub.com',
      title: 'GitHub · Dashboard',
    });
    assert.ok(second);
    assert.equal(second.visitCount, 2);
    assert.equal(second.title, 'GitHub · Dashboard');
    assert.equal(second.faviconUrl, 'https://github.com/favicon.ico');
    assert.equal(store.getHistoryCount(), 1);

    // updateHistoryMetadata updates title/favicon without bumping visitCount.
    const metaUpdated = store.updateHistoryMetadata('https://github.com', {
      title: 'GitHub Home',
    });
    assert.ok(metaUpdated);
    assert.equal(metaUpdated.visitCount, 2);
    assert.equal(metaUpdated.title, 'GitHub Home');

    // Exceed maxHistoryEntries=3 -> oldest entry gets evicted.
    now += 1000;
    store.recordVisit({ url: 'https://site-2.example', title: 'Site 2' });
    now += 1000;
    store.recordVisit({ url: 'https://site-3.example', title: 'Site 3' });
    now += 1000;
    store.recordVisit({ url: 'https://site-4.example', title: 'Site 4' });

    assert.equal(store.getHistoryCount(), 3);
    assert.equal(store.getHistoryEntry('https://github.com'), null);
    assert.ok(store.getHistoryEntry('https://site-4.example'));

    // Still debounced (not flushed yet).
    assert.equal(store.hasPendingSave(), true);
    assert.equal(fs.existsSync(store.historyFilePath), false);

    // Synchronous flush on before-quit writes atomically without leftover temp files.
    fakeApp.emit('before-quit');
    assert.equal(store.hasPendingSave(), false);
    assert.equal(fs.existsSync(store.historyFilePath), true);
    assert.equal(
      fs.readdirSync(dir).some((f) => f.endsWith('.tmp')),
      false,
    );

    // Reload into fresh store instance.
    const reloaded = new BrowsingStore({
      dataDir: dir,
      maxHistoryEntries: 3,
      autoBindBeforeQuit: false,
    });
    assert.equal(reloaded.getHistoryCount(), 3);
    assert.deepEqual(
      reloaded.getHistory().map((e) => e.url),
      ['https://site-4.example', 'https://site-3.example', 'https://site-2.example'],
    );

    // Explicit delete and clearHistory persist immediately.
    assert.equal(reloaded.deleteHistoryEntry('https://site-3.example'), true);
    assert.equal(reloaded.getHistoryCount(), 2);

    const afterDelete = new BrowsingStore({ dataDir: dir, autoBindBeforeQuit: false });
    assert.equal(afterDelete.getHistoryCount(), 2);

    // clearHistory({ since }) removes only entries visited at or after `since`.
    const newestTs = afterDelete.getHistory()[0]!.lastVisitedAt;
    const clearedCount = afterDelete.clearHistory({ since: newestTs });
    assert.equal(clearedCount, 1);
    assert.equal(afterDelete.getHistoryCount(), 1);

    const afterPartialClear = new BrowsingStore({ dataDir: dir, autoBindBeforeQuit: false });
    assert.equal(afterPartialClear.getHistoryCount(), 1);

    // Verify debounce timer auto-writes too.
    now += 1000;
    store.recordVisit({ url: 'https://site-5.example', title: 'Site 5' });
    await delay(140);
    assert.equal(store.hasPendingSave(), false);

    store.dispose();
    reloaded.dispose();
    afterDelete.dispose();
    afterPartialClear.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('BrowsingStore supports full atomic bookmark CRUD and survives reloads', () => {
  const dir = makeTempDir();
  try {
    let now = 1_700_000_000_000;
    const store = new BrowsingStore({
      dataDir: dir,
      autoBindBeforeQuit: false,
      now: () => now,
    });

    // Create
    const bm1 = store.addBookmark({
      url: 'https://developer.mozilla.org/en-US/docs/Web/API',
      title: 'MDN Web APIs',
      folder: 'Docs',
      faviconUrl: 'https://developer.mozilla.org/favicon.ico',
    });
    now += 500;
    const bm2 = store.addBookmark({
      url: 'https://news.ycombinator.com',
      title: 'Hacker News',
      folder: 'Reading',
    });

    assert.ok(bm1.id);
    assert.equal(bm1.folder, 'Docs');
    assert.equal(bm1.createdAt, 1_700_000_000_000);
    assert.equal(store.getBookmarkCount(), 2);
    assert.equal(store.isBookmarked('https://NEWS.YCOMBINATOR.COM/'), true);
    assert.deepEqual(store.listBookmarkFolders(), ['Docs', 'Reading']);
    assert.equal(store.listBookmarks({ folder: 'Docs' }).length, 1);

    // Bookmarks flush immediately and atomically with no temp files left behind.
    assert.equal(fs.existsSync(path.join(dir, BOOKMARKS_FILE_NAME)), true);
    assert.equal(
      fs.readdirSync(dir).some((f) => f.endsWith('.tmp')),
      false,
    );

    // Update (including URL change re-indexing and favicon clearing)
    const updated = store.updateBookmark(bm1.id, {
      url: 'https://developer.mozilla.org/en-US/docs/Web/CSS',
      title: 'MDN CSS Reference',
      folder: 'Reference',
      faviconUrl: null,
    });
    assert.ok(updated);
    assert.equal(updated.title, 'MDN CSS Reference');
    assert.equal(updated.folder, 'Reference');
    assert.equal(updated.faviconUrl, undefined);
    assert.equal(store.isBookmarked('https://developer.mozilla.org/en-US/docs/Web/API'), false);
    assert.equal(store.isBookmarked('https://developer.mozilla.org/en-US/docs/Web/CSS'), true);

    // Reload from disk in a brand-new store
    const reloaded = new BrowsingStore({ dataDir: dir, autoBindBeforeQuit: false });
    assert.equal(reloaded.getBookmarkCount(), 2);
    assert.equal(reloaded.getBookmark(bm1.id)?.title, 'MDN CSS Reference');
    assert.equal(reloaded.findBookmarkByUrl('https://news.ycombinator.com')?.id, bm2.id);

    // Toggle off & back on
    const toggledOff = reloaded.toggleBookmark({ url: 'https://news.ycombinator.com' });
    assert.equal(toggledOff.bookmarked, false);
    assert.equal(reloaded.isBookmarked('https://news.ycombinator.com'), false);

    const toggledOn = reloaded.toggleBookmark({
      url: 'https://news.ycombinator.com',
      title: 'HN',
      folder: 'Daily',
    });
    assert.equal(toggledOn.bookmarked, true);
    assert.equal(toggledOn.bookmark?.folder, 'Daily');

    // Delete
    assert.equal(reloaded.removeBookmark(bm1.id), true);
    assert.equal(reloaded.removeBookmark(bm1.id), false);
    assert.equal(reloaded.getBookmark(bm1.id), null);

    store.dispose();
    reloaded.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('BrowsingStore isolates corruption fallback between history.json and bookmarks.json', () => {
  const dir = makeTempDir();
  try {
    const store = new BrowsingStore({ dataDir: dir, autoBindBeforeQuit: false });
    store.addBookmark({ url: 'https://example.com', title: 'Example', folder: 'Saved' });
    store.recordVisit({ url: 'https://docs.example.com', title: 'Docs' });
    store.flush();
    store.dispose();

    // Corrupt only history.json; bookmarks must still load intact.
    fs.writeFileSync(path.join(dir, HISTORY_FILE_NAME), '{corrupt json', 'utf8');
    const recovered1 = new BrowsingStore({ dataDir: dir, autoBindBeforeQuit: false });
    assert.equal(recovered1.getHistoryCount(), 0);
    assert.equal(recovered1.getBookmarkCount(), 1);
    assert.equal(recovered1.isBookmarked('https://example.com'), true);
    assert.equal(
      fs.readdirSync(dir).some((f) => f.startsWith(`${HISTORY_FILE_NAME}.corrupt.`)),
      true,
    );

    // Re-save history, then corrupt only bookmarks.json; history must load intact.
    recovered1.recordVisit({ url: 'https://recovered.example', title: 'Recovered' });
    recovered1.flush();
    recovered1.dispose();

    fs.writeFileSync(path.join(dir, BOOKMARKS_FILE_NAME), '{"version": 999}', 'utf8');
    const recovered2 = new BrowsingStore({ dataDir: dir, autoBindBeforeQuit: false });
    assert.equal(recovered2.getBookmarkCount(), 0);
    assert.equal(recovered2.getHistoryCount(), 1);
    assert.ok(recovered2.getHistoryEntry('https://recovered.example'));
    assert.equal(
      fs.readdirSync(dir).some((f) => f.startsWith(`${BOOKMARKS_FILE_NAME}.corrupt.`)),
      true,
    );
    recovered2.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('frecency scoring and querySuggestions rank open targets, bookmarks, and history accurately', () => {
  const dir = makeTempDir();
  try {
    const now = 1_700_000_000_000;

    // 1. Direct frecency invariants.
    const frequentRecent = computeFrecencyScore(20, now - 2 * HOUR_MS, now);
    const singleJustNow = computeFrecencyScore(1, now - 60_000, now);
    const singleWeekOld = computeFrecencyScore(1, now - 7 * DAY_MS, now);
    const heavyMonthOld = computeFrecencyScore(50, now - 30 * DAY_MS, now);
    const singleMonthOld = computeFrecencyScore(1, now - 30 * DAY_MS, now);

    assert.ok(frequentRecent > singleJustNow, 'frequent recent beats 1-off recent');
    assert.ok(singleJustNow > singleWeekOld, 'recent beats week-old with equal visits');
    assert.ok(singleJustNow > heavyMonthOld, 'stale 30-day site decays below recent visit');
    assert.ok(heavyMonthOld > singleMonthOld, 'more visits beats fewer visits at equal age');

    // 2. End-to-end querySuggestions combining open panes, bookmarks, and history.
    const store = new BrowsingStore({
      dataDir: dir,
      autoBindBeforeQuit: false,
      now: () => now,
    });

    // Populate history with varied frequencies and recencies.
    for (let i = 0; i < 15; i += 1) {
      store.recordVisit({
        url: 'https://github.com/electron/electron',
        title: 'Electron Repository',
        visitedAt: now - 2 * HOUR_MS,
      });
    }
    store.recordVisit({
      url: 'https://gitlab.com/org/project',
      title: 'GitLab Project',
      visitedAt: now - 10 * DAY_MS,
    });
    for (let i = 0; i < 20; i += 1) {
      store.recordVisit({
        url: 'https://example.com/digital-archive',
        title: 'Digital Archive',
        visitedAt: now - HOUR_MS,
      });
    }
    store.recordVisit({
      url: 'https://developer.mozilla.org/en-US/docs/Web/API/Pointer_events',
      title: 'Pointer events - MDN',
      visitedAt: now - 4 * HOUR_MS,
    });
    store.recordVisit({
      url: 'https://docs.python.org/3/',
      title: 'Python Docs',
      visitedAt: now - 5 * DAY_MS,
    });

    // Add bookmarks (one overlapping with history, one standalone).
    const mdnBookmark = store.addBookmark({
      url: 'https://developer.mozilla.org/en-US/docs/Web/API/Pointer_events',
      title: 'Pointer events - MDN',
      folder: 'Frontend',
      createdAt: now - DAY_MS,
    });
    store.addBookmark({
      url: 'https://docs.rs/',
      title: 'Docs.rs Rust Crates',
      folder: 'Rust',
      createdAt: now - DAY_MS,
    });

    // Open target overlapping with high-frecency GitHub history entry.
    const openTargets = [
      {
        kind: 'open-pane' as const,
        paneId: 'pane-gh',
        tabId: 'tab-1',
        url: 'https://github.com/electron/electron',
        title: 'Electron Repository',
        isActive: false,
      },
    ];

    // Query "git": host prefix github.com (open + high frecency) > gitlab.com (host prefix) > example.com/digital-archive (interior substring).
    const gitResults = store.querySuggestions('git', openTargets, 10, { now });
    assert.ok(gitResults.length >= 3);
    assert.equal(gitResults[0]!.url, 'https://github.com/electron/electron');
    assert.equal(gitResults[0]!.kind, 'open-pane');
    assert.equal(gitResults[0]!.paneId, 'pane-gh');
    assert.equal(gitResults[0]!.visitCount, 15);
    assert.equal(gitResults[1]!.url, 'https://gitlab.com/org/project');
    assert.equal(gitResults[2]!.url, 'https://example.com/digital-archive');
    // Deduplication: github.com must appear only once (not duplicated as history).
    assert.equal(
      gitResults.filter((r) => r.url === 'https://github.com/electron/electron').length,
      1,
    );

    // Query "docs": bookmarked docs.rs beats older unbookmarked docs.python.org at same host-prefix tier.
    const docsResults = store.querySuggestions('docs', openTargets, 10, { now });
    const docsUrls = docsResults.map((r) => r.url);
    assert.ok(docsUrls.indexOf('https://docs.rs/') !== -1);
    assert.ok(docsUrls.indexOf('https://docs.python.org/3/') !== -1);
    assert.ok(
      docsUrls.indexOf('https://docs.rs/') < docsUrls.indexOf('https://docs.python.org/3/'),
      'bookmarked host-prefix beats older unbookmarked host-prefix',
    );

    // Multi-token query across bookmark folder + title ("frontend pointer").
    const mdnResults = store.querySuggestions('frontend pointer', openTargets, 5, { now });
    assert.equal(mdnResults.length, 1);
    assert.equal(mdnResults[0]!.kind, 'bookmark');
    assert.equal(mdnResults[0]!.bookmarkId, mdnBookmark.id);
    assert.equal(mdnResults[0]!.isBookmarked, true);
    assert.equal(mdnResults[0]!.visitCount, 1);
    assert.ok(mdnResults[0]!.titleMatchIndices.length > 0);

    // Empty query returns top frecency items capped by limit.
    const emptyResults = store.querySuggestions('', openTargets, 3, { now });
    assert.equal(emptyResults.length, 3);
    assert.equal(emptyResults[0]!.kind, 'open-pane');

    // limit=0 returns empty array; fuzzy subsequence matches and returns sorted highlight indices.
    assert.deepEqual(store.querySuggestions('git', openTargets, 0, { now }), []);
    const fuzzyHits = store.querySuggestions('elrep', openTargets, 5, { now });
    assert.ok(fuzzyHits.some((item) => item.url === 'https://github.com/electron/electron'));
    const fuzzyGh = fuzzyHits.find((item) => item.url === 'https://github.com/electron/electron')!;
    assert.ok(fuzzyGh.titleMatchIndices.length === 5);
    for (let i = 1; i < fuzzyGh.titleMatchIndices.length; i += 1) {
      assert.ok(fuzzyGh.titleMatchIndices[i]! > fuzzyGh.titleMatchIndices[i - 1]!);
    }

    // Open-tab targets rank inactive switch targets above currently active target at equal match.
    const tabTargets = [
      {
        kind: 'open-tab' as const,
        tabId: 'tab-active',
        url: 'https://alpha.example.org/workspace',
        title: 'Alpha Workspace',
        isActive: true,
      },
      {
        kind: 'open-tab' as const,
        tabId: 'tab-other',
        url: 'https://alpha-docs.example.org/workspace',
        title: 'Alpha Workspace',
        isActive: false,
      },
    ];
    const tabSwitchHits = store.querySuggestions('alpha workspace', tabTargets, 5, { now });
    assert.equal(tabSwitchHits.length, 2);
    assert.equal(tabSwitchHits[0]!.tabId, 'tab-other');
    assert.equal(tabSwitchHits[1]!.tabId, 'tab-active');

    // Performance check on 5,000 history entries.
    for (let i = 0; i < 4_995; i += 1) {
      store.recordVisit({
        url: `https://bench-${i}.example.org/path/${i}`,
        title: `Benchmark Page ${i}`,
        visitedAt: now - (i % 720) * HOUR_MS,
      });
    }
    assert.equal(store.getHistoryCount(), 5_000);
    const t0 = performance.now();
    const benchHits = store.querySuggestions('bench-42', openTargets, 10, { now });
    const elapsedMs = performance.now() - t0;
    assert.ok(benchHits.length > 0);
    assert.equal(benchHits[0]!.url, 'https://bench-42.example.org/path/42');
    assert.ok(elapsedMs < 250, `expected fast query over 5k entries, got ${elapsedMs.toFixed(1)}ms`);

    store.dispose({ flush: false });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
