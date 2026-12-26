import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import type * as BrowsingStoreModule from '../src/main/storage/browsing-store';
import type * as SiteDataManagerModule from '../src/main/site-data-manager';
import type * as ExtensionsModule from '../src/main/extensions/extension-manager';

const require = createRequire(import.meta.url);
const browsingMod = require('../dist/main/storage/browsing-store.js') as typeof BrowsingStoreModule;
const siteDataMod = require('../dist/main/site-data-manager.js') as typeof SiteDataManagerModule;
const extensionsMod = require('../dist/main/extensions/extension-manager.js') as typeof ExtensionsModule;

const { BrowsingStore } = browsingMod;
const {
  SiteDataManager,
  createSiteDataManager,
  rangeToSinceTimestamp,
  SITE_STORAGE_TYPES,
  isShellPartitionName,
  normalizeSiteOrigin,
} = siteDataMod;
const { SHELL_SESSION_PARTITION } = extensionsMod;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

function makeTempDir(prefix = 'tilde-site-data-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

interface MockSessionHarness {
  session: SiteDataManagerModule.SiteDataSessionLike;
  cookies: SiteDataManagerModule.SiteDataCookieLike[];
  clearStorageCalls: Array<SiteDataManagerModule.SiteDataClearStorageOptions | undefined>;
  clearCacheCalls: number;
  cookieRemoveCalls: Array<{ url: string; name: string }>;
  cookieGetCalls: Array<SiteDataManagerModule.SiteDataCookiesGetFilter>;
}

function createMockSession(options: {
  partition?: string;
  storagePath?: string | null;
  initialCookies?: SiteDataManagerModule.SiteDataCookieLike[];
} = {}): MockSessionHarness {
  const cookies: SiteDataManagerModule.SiteDataCookieLike[] = [
    ...(options.initialCookies ?? []),
  ];
  const clearStorageCalls: Array<SiteDataManagerModule.SiteDataClearStorageOptions | undefined> = [];
  const cookieRemoveCalls: Array<{ url: string; name: string }> = [];
  const cookieGetCalls: Array<SiteDataManagerModule.SiteDataCookiesGetFilter> = [];

  const harness: MockSessionHarness = {
    cookies,
    clearStorageCalls,
    clearCacheCalls: 0,
    cookieRemoveCalls,
    cookieGetCalls,
    session: {
      ...(options.partition !== undefined ? { partition: options.partition } : {}),
      ...(options.storagePath !== undefined
        ? { getStoragePath: () => options.storagePath ?? null }
        : {}),
      async clearStorageData(opts) {
        clearStorageCalls.push(opts);
        if (!opts || opts.storages?.includes('cookies')) {
          if (opts?.origin) {
            const originHost = new URL(opts.origin).hostname.toLowerCase();
            for (let i = cookies.length - 1; i >= 0; i -= 1) {
              const domain = (cookies[i]!.domain ?? '').replace(/^\.+/, '').toLowerCase();
              if (domain === originHost) {
                cookies.splice(i, 1);
              }
            }
          } else {
            cookies.length = 0;
          }
        }
      },
      async clearCache() {
        harness.clearCacheCalls += 1;
      },
      cookies: {
        async get(filter) {
          cookieGetCalls.push(filter);
          return cookies.filter((cookie) => {
            const cookieDomain = (cookie.domain ?? '').replace(/^\.+/, '').toLowerCase();
            if (filter.url) {
              const targetHost = new URL(filter.url).hostname.toLowerCase();
              if (!cookieDomain) return true;
              const isDomainCookie = cookie.hostOnly === false || (cookie.domain?.startsWith('.') ?? false);
              if (cookieDomain === targetHost) return true;
              if (isDomainCookie && targetHost.endsWith(`.${cookieDomain}`)) return true;
              return false;
            }
            if (filter.domain) {
              const filterHost = filter.domain.replace(/^\.+/, '').toLowerCase();
              return cookieDomain === filterHost || cookieDomain.endsWith(`.${filterHost}`);
            }
            return true;
          });
        },
        async remove(url, name) {
          cookieRemoveCalls.push({ url, name });
          const targetHost = new URL(url).hostname.toLowerCase();
          for (let i = cookies.length - 1; i >= 0; i -= 1) {
            const c = cookies[i]!;
            const cookieHost = (c.domain ?? '').replace(/^\.+/, '').toLowerCase();
            if (c.name === name && (cookieHost === targetHost || !cookieHost)) {
              cookies.splice(i, 1);
            }
          }
        },
      },
    },
  };

  return harness;
}

test('rangeToSinceTimestamp computes exact cutoffs for every ClearDataRange', () => {
  const now = 1_750_000_000_000;
  assert.equal(rangeToSinceTimestamp('15m', now), now - 15 * MINUTE_MS);
  assert.equal(rangeToSinceTimestamp('1h', now), now - HOUR_MS);
  assert.equal(rangeToSinceTimestamp('24h', now), now - DAY_MS);
  assert.equal(rangeToSinceTimestamp('7d', now), now - 7 * DAY_MS);
  assert.equal(rangeToSinceTimestamp('all', now), 0);

  // Clamps at 0 for very small `now` values.
  assert.equal(rangeToSinceTimestamp('7d', 1_000), 0);

  // Rejects unknown runtime ranges.
  assert.throws(
    () => rangeToSinceTimestamp('30d' as SiteDataManagerModule.ClearDataRange, now),
    /Unsupported clear data range/,
  );
});

test('BrowsingStore.clearHistorySince deletes by cutoff or all, persists atomically, and preserves bookmarks', () => {
  const dir = makeTempDir();
  try {
    const now = 1_750_000_000_000;
    const store = new BrowsingStore({
      dataDir: dir,
      autoBindBeforeQuit: false,
      historySaveDebounceMs: 500,
      now: () => now,
    });

    // Seed bookmarks that overlap with history URLs.
    const bm1 = store.addBookmark({
      url: 'https://recent.example.com/page',
      title: 'Recent Bookmark',
      folder: 'Work',
    });
    const bm2 = store.addBookmark({
      url: 'https://old.example.com/archive',
      title: 'Old Bookmark',
      folder: 'Reference',
    });

    // Seed history entries across timestamps.
    store.recordVisit({ url: 'https://ancient.example.com/', visitedAt: now - 10 * DAY_MS });
    store.recordVisit({ url: 'https://old.example.com/archive', visitedAt: now - 2 * DAY_MS });
    store.recordVisit({ url: 'https://mid.example.com/', visitedAt: now - 30 * MINUTE_MS });
    store.recordVisit({ url: 'https://recent.example.com/page', visitedAt: now - 5 * MINUTE_MS });
    store.flush();

    // Clear last 1 hour (should remove mid & recent, keep old & ancient).
    const removed1h = store.clearHistorySince(now - HOUR_MS);
    assert.equal(removed1h, 2);
    assert.equal(store.getHistoryCount(), 2);
    assert.equal(store.getHistoryEntry('https://recent.example.com/page'), null);
    assert.equal(store.getHistoryEntry('https://mid.example.com/'), null);
    assert.ok(store.getHistoryEntry('https://old.example.com/archive'));
    assert.ok(store.getHistoryEntry('https://ancient.example.com/'));

    // Verify atomic persistence to disk (no leftover temp files) and bookmark preservation.
    assert.equal(
      fs.readdirSync(dir).some((f) => f.endsWith('.tmp')),
      false,
    );
    const reloaded1 = new BrowsingStore({ dataDir: dir, autoBindBeforeQuit: false });
    assert.equal(reloaded1.getHistoryCount(), 2);
    assert.equal(reloaded1.getBookmarkCount(), 2);
    assert.equal(reloaded1.getBookmark(bm1.id)?.url, 'https://recent.example.com/page');
    assert.equal(reloaded1.getBookmark(bm2.id)?.url, 'https://old.example.com/archive');

    // Clear all when sinceMs <= 0 (both 0 and negative).
    const removedAll = reloaded1.clearHistorySince(0);
    assert.equal(removedAll, 2);
    assert.equal(reloaded1.getHistoryCount(), 0);

    // Re-add one entry and clear with negative sinceMs.
    reloaded1.recordVisit({ url: 'https://neg.example.com/', visitedAt: now });
    assert.equal(reloaded1.clearHistorySince(-100), 1);
    assert.equal(reloaded1.getHistoryCount(), 0);

    // Reload and confirm history is empty while bookmarks remain untouched.
    const reloaded2 = new BrowsingStore({ dataDir: dir, autoBindBeforeQuit: false });
    assert.equal(reloaded2.getHistoryCount(), 0);
    assert.equal(reloaded2.getBookmarkCount(), 2);
    assert.equal(reloaded2.isBookmarked('https://recent.example.com/page'), true);
    assert.equal(reloaded2.isBookmarked('https://old.example.com/archive'), true);

    store.dispose();
    reloaded1.dispose();
    reloaded2.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('BrowsingStore.clearHistoryForHost matches exact host and subdomains only, persists atomically, and preserves bookmarks', () => {
  const dir = makeTempDir();
  try {
    const now = 1_750_000_000_000;
    const store = new BrowsingStore({
      dataDir: dir,
      autoBindBeforeQuit: false,
      now: () => now,
    });

    store.addBookmark({
      url: 'https://docs.example.com/guide',
      title: 'Example Docs Bookmark',
      folder: 'Docs',
    });

    store.recordVisit({ url: 'https://example.com/', visitedAt: now - 4000 });
    store.recordVisit({ url: 'https://www.example.com/about', visitedAt: now - 3000 });
    store.recordVisit({ url: 'https://docs.example.com/guide', visitedAt: now - 2000 });
    store.recordVisit({ url: 'https://a.b.example.com/deep', visitedAt: now - 1000 });
    // Similar-looking hosts that must NOT match `example.com`:
    store.recordVisit({ url: 'https://notexample.com/', visitedAt: now - 500 });
    store.recordVisit({ url: 'https://example.com.attacker.org/', visitedAt: now - 400 });
    store.recordVisit({ url: 'https://github.com/tilde', visitedAt: now - 300 });
    store.flush();

    // Normalized input with uppercase and leading/trailing dots.
    const removed = store.clearHistoryForHost('  .EXAMPLE.COM.  ');
    assert.equal(removed, 4);
    assert.equal(store.getHistoryCount(), 3);
    assert.equal(store.getHistoryEntry('https://example.com/'), null);
    assert.equal(store.getHistoryEntry('https://www.example.com/about'), null);
    assert.equal(store.getHistoryEntry('https://docs.example.com/guide'), null);
    assert.equal(store.getHistoryEntry('https://a.b.example.com/deep'), null);
    assert.ok(store.getHistoryEntry('https://notexample.com/'));
    assert.ok(store.getHistoryEntry('https://example.com.attacker.org/'));
    assert.ok(store.getHistoryEntry('https://github.com/tilde'));

    // Empty / invalid hostname removes nothing.
    assert.equal(store.clearHistoryForHost('   '), 0);
    assert.equal(store.clearHistoryForHost('...'), 0);

    // Reload from disk to verify atomic persistence & bookmark preservation.
    const reloaded = new BrowsingStore({ dataDir: dir, autoBindBeforeQuit: false });
    assert.equal(reloaded.getHistoryCount(), 3);
    assert.equal(reloaded.getBookmarkCount(), 1);
    assert.equal(reloaded.isBookmarked('https://docs.example.com/guide'), true);

    store.dispose();
    reloaded.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SiteDataManager.clearBrowsingData selectively clears only requested categories and preserves bookmarks', async () => {
  const dir = makeTempDir();
  try {
    let now = 1_750_000_000_000;
    const store = new BrowsingStore({
      dataDir: dir,
      autoBindBeforeQuit: false,
      now: () => now,
    });
    store.addBookmark({ url: 'https://keep.me/', title: 'Keep Me' });
    store.recordVisit({ url: 'https://old.site/', visitedAt: now - 5 * HOUR_MS });
    store.recordVisit({ url: 'https://recent.site/', visitedAt: now - 10 * MINUTE_MS });
    store.flush();

    const mock = createMockSession({
      initialCookies: [
        { name: 'sid', value: '1', domain: 'recent.site', path: '/', secure: true },
        { name: 'pref', value: 'dark', domain: '.old.site', path: '/', secure: true },
      ],
    });
    let downloadsClearedCalls = 0;

    const manager = createSiteDataManager({
      session: mock.session,
      browsingStore: store,
      clearCompletedDownloads: () => {
        downloadsClearedCalls += 1;
        return 3;
      },
      now: () => now,
    });

    // 1. History-only cleanup for last 15m -> must NOT touch cookies, storage, cache, downloads, or bookmarks.
    const res1 = await manager.clearBrowsingData({
      range: '15m',
      categories: { history: true },
    });
    assert.equal(res1.range, '15m');
    assert.equal(res1.sinceMs, now - 15 * MINUTE_MS);
    assert.deepEqual(res1.cleared, {
      cookies: false,
      cache: false,
      storage: false,
      history: true,
      downloads: false,
    });
    assert.deepEqual(res1.counts, {
      cookiesRemoved: 0,
      historyRemoved: 1,
      downloadsCleared: 0,
    });
    assert.equal(mock.clearStorageCalls.length, 0);
    assert.equal(mock.clearCacheCalls, 0);
    assert.equal(downloadsClearedCalls, 0);
    assert.equal(mock.cookies.length, 2);
    assert.equal(store.getHistoryCount(), 1);
    assert.equal(store.getBookmarkCount(), 1);

    // 2. Cache + Downloads only -> must NOT touch cookies, storage, or remaining history.
    now += 1000;
    const res2 = await manager.clearBrowsingData({
      range: '24h',
      categories: { cache: true, downloads: true },
    });
    assert.deepEqual(res2.cleared, {
      cookies: false,
      cache: true,
      storage: false,
      history: false,
      downloads: true,
    });
    assert.deepEqual(res2.counts, {
      cookiesRemoved: 0,
      historyRemoved: 0,
      downloadsCleared: 3,
    });
    assert.equal(mock.clearCacheCalls, 1);
    assert.equal(mock.clearStorageCalls.length, 0);
    assert.equal(downloadsClearedCalls, 1);
    assert.equal(store.getHistoryCount(), 1);
    assert.equal(mock.cookies.length, 2);

    // 3. Cookies + Storage across all time -> clears cookies & web storage, leaves history & bookmarks intact.
    now += 1000;
    const res3 = await manager.clearBrowsingData({
      range: 'all',
      categories: { cookies: true, storage: true },
    });
    assert.equal(res3.sinceMs, 0);
    assert.deepEqual(res3.cleared, {
      cookies: true,
      cache: false,
      storage: true,
      history: false,
      downloads: false,
    });
    assert.equal(res3.counts.cookiesRemoved, 2);
    assert.equal(mock.clearStorageCalls.length, 1);
    assert.deepEqual(mock.clearStorageCalls[0], {
      storages: ['cookies', ...SITE_STORAGE_TYPES],
    });
    assert.equal(mock.cookies.length, 0);
    assert.equal(store.getHistoryCount(), 1);
    assert.equal(store.getBookmarkCount(), 1);

    store.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SiteDataManager.clearSiteDataForOrigin and getCookieCountForOrigin scope cleanup cleanly to one origin', async () => {
  const dir = makeTempDir();
  try {
    const now = 1_750_000_000_000;
    const store = new BrowsingStore({
      dataDir: dir,
      autoBindBeforeQuit: false,
      now: () => now,
    });
    store.addBookmark({ url: 'https://example.com/saved', title: 'Saved' });
    store.recordVisit({ url: 'https://example.com/', visitedAt: now - 3000 });
    store.recordVisit({ url: 'https://app.example.com/dashboard', visitedAt: now - 2000 });
    store.recordVisit({ url: 'https://other.org/', visitedAt: now - 1000 });
    store.flush();

    const mock = createMockSession({
      initialCookies: [
        { name: 'host_cookie', value: '1', domain: 'example.com', path: '/', secure: true, hostOnly: true },
        { name: 'domain_cookie', value: '2', domain: '.example.com', path: '/app', secure: true, hostOnly: false },
        { name: 'sub_cookie', value: '3', domain: 'app.example.com', path: '/', secure: true, hostOnly: true },
        { name: 'other_cookie', value: '4', domain: 'other.org', path: '/', secure: true, hostOnly: true },
      ],
    });

    const manager = new SiteDataManager({
      session: mock.session,
      browsingStore: store,
      now: () => now,
    });

    // Cookie counts by origin/domain.
    assert.equal(await manager.getCookieCountForOrigin('https://example.com/some/path'), 3);
    assert.equal(await manager.getCookieCountForOrigin('https://app.example.com'), 2);
    assert.equal(await manager.getCookieCountForOrigin('https://other.org'), 1);
    assert.equal(await manager.getCookieCountForOrigin('https://none.test'), 0);

    // Wipe site data for example.com WITHOUT history first.
    const resNoHistory = await manager.clearSiteDataForOrigin('https://EXAMPLE.COM/settings');
    assert.equal(resNoHistory.origin, 'https://example.com');
    assert.deepEqual(resNoHistory.cleared, {
      cookies: true,
      cache: true,
      storage: true,
      history: false,
      downloads: false,
    });
    assert.equal(resNoHistory.counts.cookiesRemoved, 3);
    assert.equal(resNoHistory.counts.historyRemoved, 0);
    assert.equal(mock.clearCacheCalls, 1);
    assert.equal(mock.clearStorageCalls.length, 1);
    assert.deepEqual(mock.clearStorageCalls[0], {
      origin: 'https://example.com',
      storages: ['cookies', 'localstorage', 'indexdb', 'serviceworkers', 'cachestorage', 'websql'],
    });
    // Only example.com cookies removed; other.org cookie untouched.
    assert.equal(await manager.getCookieCountForOrigin('https://example.com'), 0);
    assert.equal(await manager.getCookieCountForOrigin('https://other.org'), 1);
    assert.equal(store.getHistoryCount(), 3);

    // Wipe site data WITH includeHistory: true -> removes example.com & subdomain history, preserves other.org and bookmarks.
    const resWithHistory = await manager.clearSiteDataForOrigin('https://example.com', {
      includeHistory: true,
    });
    assert.equal(resWithHistory.cleared.history, true);
    assert.equal(resWithHistory.counts.historyRemoved, 2);
    assert.equal(store.getHistoryCount(), 1);
    assert.ok(store.getHistoryEntry('https://other.org/'));
    assert.equal(store.getBookmarkCount(), 1);
    assert.equal(store.isBookmarked('https://example.com/saved'), true);

    // Rejects chrome-extension:// and non-http(s) origins to protect extensions and internal pages.
    assert.throws(() => normalizeSiteOrigin('chrome-extension://abcdefghijklmnop'), /Unsupported origin scheme/);
    await assert.rejects(
      () => manager.clearSiteDataForOrigin('chrome-extension://abcdefghijklmnop'),
      /Unsupported origin scheme/,
    );
    await assert.rejects(
      () => manager.getCookieCountForOrigin('about:blank'),
      /Unsupported origin scheme/,
    );

    store.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SiteDataManager enforces strict shell-session partition safety guard', async () => {
  assert.equal(isShellPartitionName(SHELL_SESSION_PARTITION), true);
  assert.equal(isShellPartitionName(`persist:${SHELL_SESSION_PARTITION}`), true);
  assert.equal(isShellPartitionName('  PERSIST:TILDE-SHELL  '), true);
  assert.equal(isShellPartitionName('persist:tilde'), false);
  assert.equal(isShellPartitionName(''), false);

  const mock = createMockSession();

  // 1. Rejects explicit SHELL_SESSION_PARTITION option (`tilde-shell`).
  assert.throws(
    () =>
      createSiteDataManager({
        session: mock.session,
        partition: SHELL_SESSION_PARTITION,
      }),
    /isolated shell session partition/,
  );

  // 2. Rejects explicit `persist:tilde-shell` option.
  assert.throws(
    () =>
      createSiteDataManager({
        session: mock.session,
        partition: `persist:${SHELL_SESSION_PARTITION}`,
      }),
    /isolated shell session partition/,
  );

  // 3. Rejects session object carrying shell partition property.
  const shellTagged = createMockSession({ partition: `persist:${SHELL_SESSION_PARTITION}` });
  assert.throws(
    () => createSiteDataManager({ session: shellTagged.session }),
    /isolated shell session partition/,
  );

  // 4. Rejects session whose Electron storage path points at Partitions/tilde-shell.
  const shellPathSession = createMockSession({
    storagePath: `/Users/tester/Library/Application Support/Tilde/Partitions/${SHELL_SESSION_PARTITION}`,
  });
  assert.throws(
    () => createSiteDataManager({ session: shellPathSession.session }),
    /isolated shell session storage path/,
  );

  // 5. Rejects explicit forbidden session reference.
  assert.throws(
    () =>
      createSiteDataManager({
        session: mock.session,
        forbiddenSessions: [mock.session],
      }),
    /forbidden isolated shell session/,
  );

  // 6. Runtime guard re-checks even if a session's partition property mutates after construction.
  const mutableMock = createMockSession({ partition: 'persist:tilde' });
  const manager = createSiteDataManager({ session: mutableMock.session });
  mutableMock.session.partition = `persist:${SHELL_SESSION_PARTITION}`;
  await assert.rejects(
    () =>
      manager.clearBrowsingData({
        range: 'all',
        categories: { cache: true, cookies: true },
      }),
    /isolated shell session partition/,
  );
  assert.equal(mutableMock.clearCacheCalls, 0);
  assert.equal(mutableMock.clearStorageCalls.length, 0);
});
