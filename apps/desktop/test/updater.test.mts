import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type * as UpdaterModule from '../src/main/updater';
import type { UpdateStatusSnapshot } from '../src/shared/contract';

const require = createRequire(import.meta.url);
const testDir = path.dirname(fileURLToPath(import.meta.url));
const distUpdaterPath = path.resolve(testDir, '../dist/main/updater.js');

let updaterMod: typeof UpdaterModule;

if (fs.existsSync(distUpdaterPath)) {
  updaterMod = require('../dist/main/updater.js') as typeof UpdaterModule;
} else {
  if (typeof registerHooks === 'function') {
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (
          (specifier.startsWith('./') || specifier.startsWith('../')) &&
          !path.extname(specifier) &&
          context.parentURL?.startsWith('file:')
        ) {
          const parentDir = path.dirname(fileURLToPath(context.parentURL));
          const tsCandidate = path.resolve(parentDir, `${specifier}.ts`);
          if (fs.existsSync(tsCandidate)) {
            return {
              url: pathToFileURL(tsCandidate).href,
              shortCircuit: true,
            };
          }
        }
        return nextResolve(specifier, context);
      },
    });
  }
  updaterMod = (await import('../src/main/updater.ts')) as typeof UpdaterModule;
}

const {
  DEFAULT_UPDATE_REPO,
  DEFAULT_UPDATE_CHECK_DELAY_MS,
  DEFAULT_UPDATE_CHECK_INTERVAL_MS,
  UPDATE_FEED_URL_ENV,
  resolveUpdateFeedUrl,
  parseVersionFromUpdateMetadata,
  AppUpdaterManager,
  createAppUpdaterManager,
} = updaterMod;

class MockAutoUpdater extends EventEmitter implements UpdaterModule.AutoUpdaterLike {
  feedCalls: UpdaterModule.AutoUpdaterFeedOptions[] = [];
  checkCalls = 0;
  quitAndInstallCalls = 0;
  setFeedError: Error | null = null;
  checkError: Error | null = null;
  quitError: Error | null = null;

  setFeedURL(options: UpdaterModule.AutoUpdaterFeedOptions): void {
    this.feedCalls.push(options);
    if (this.setFeedError) {
      throw this.setFeedError;
    }
  }

  checkForUpdates(): void {
    this.checkCalls += 1;
    if (this.checkError) {
      throw this.checkError;
    }
  }

  quitAndInstall(): void {
    this.quitAndInstallCalls += 1;
    if (this.quitError) {
      throw this.quitError;
    }
  }
}

interface ScheduledTimer {
  id: number;
  kind: 'timeout' | 'interval';
  delayMs: number;
  callback: () => void;
  cleared: boolean;
}

class FakeTimers implements UpdaterModule.AppUpdaterTimers {
  private nextId = 1;
  readonly entries = new Map<number, ScheduledTimer>();
  timeoutCalls: number[] = [];
  intervalCalls: number[] = [];
  clearTimeoutCalls = 0;
  clearIntervalCalls = 0;

  setTimeout(callback: () => void, delayMs: number): UpdaterModule.UpdaterTimerHandle {
    const id = this.nextId++;
    this.timeoutCalls.push(delayMs);
    this.entries.set(id, { id, kind: 'timeout', delayMs, callback, cleared: false });
    return id;
  }

  clearTimeout(handle: UpdaterModule.UpdaterTimerHandle): void {
    this.clearTimeoutCalls += 1;
    const entry = this.entries.get(handle as number);
    if (entry) {
      entry.cleared = true;
      this.entries.delete(entry.id);
    }
  }

  setInterval(callback: () => void, intervalMs: number): UpdaterModule.UpdaterTimerHandle {
    const id = this.nextId++;
    this.intervalCalls.push(intervalMs);
    this.entries.set(id, { id, kind: 'interval', delayMs: intervalMs, callback, cleared: false });
    return id;
  }

  clearInterval(handle: UpdaterModule.UpdaterTimerHandle): void {
    this.clearIntervalCalls += 1;
    const entry = this.entries.get(handle as number);
    if (entry) {
      entry.cleared = true;
      this.entries.delete(entry.id);
    }
  }

  activeTimeouts(): ScheduledTimer[] {
    return Array.from(this.entries.values()).filter((e) => e.kind === 'timeout' && !e.cleared);
  }

  activeIntervals(): ScheduledTimer[] {
    return Array.from(this.entries.values()).filter((e) => e.kind === 'interval' && !e.cleared);
  }

  fireNextTimeout(): boolean {
    const next = this.activeTimeouts()[0];
    if (!next) return false;
    this.entries.delete(next.id);
    next.callback();
    return true;
  }

  fireAllIntervals(): number {
    const intervals = this.activeIntervals();
    for (const entry of intervals) {
      if (this.entries.has(entry.id)) {
        entry.callback();
      }
    }
    return intervals.length;
  }
}

test('resolveUpdateFeedUrl resolves arm64, x64, fallback arch, custom repo, and env/override URLs', () => {
  assert.equal(DEFAULT_UPDATE_REPO, 'ariaghora/tilde-browser');
  assert.equal(DEFAULT_UPDATE_CHECK_DELAY_MS, 30_000);
  assert.equal(DEFAULT_UPDATE_CHECK_INTERVAL_MS, 4 * 60 * 60 * 1000);

  assert.equal(
    resolveUpdateFeedUrl({ arch: 'arm64', env: {} }),
    'https://github.com/ariaghora/tilde-browser/releases/latest/download/releases-arm64.json',
  );
  assert.equal(
    resolveUpdateFeedUrl({ arch: 'x64', env: {} }),
    'https://github.com/ariaghora/tilde-browser/releases/latest/download/releases-x64.json',
  );
  // Unknown architectures fall back to arm64.
  assert.equal(
    resolveUpdateFeedUrl({ arch: 'ia32', env: {} }),
    'https://github.com/ariaghora/tilde-browser/releases/latest/download/releases-arm64.json',
  );
  assert.equal(
    resolveUpdateFeedUrl({ arch: 'universal', env: {} }),
    'https://github.com/ariaghora/tilde-browser/releases/latest/download/releases-arm64.json',
  );

  // Custom repo trims accidental leading/trailing slashes.
  assert.equal(
    resolveUpdateFeedUrl({ arch: 'x64', repo: '/acme/tilde-fork/', env: {} }),
    'https://github.com/acme/tilde-fork/releases/latest/download/releases-x64.json',
  );

  // Explicit overrideUrl wins over environment variable.
  assert.equal(
    resolveUpdateFeedUrl({
      arch: 'arm64',
      overrideUrl: '  https://updates.example.com/custom.json  ',
      env: { [UPDATE_FEED_URL_ENV]: 'https://env.example.com/feed.json' },
    }),
    'https://updates.example.com/custom.json',
  );

  // Environment variable applies when overrideUrl is empty or null.
  const prevEnv = process.env[UPDATE_FEED_URL_ENV];
  try {
    process.env[UPDATE_FEED_URL_ENV] = 'https://staging.example.com/releases-arm64.json';
    assert.equal(
      resolveUpdateFeedUrl({ arch: 'arm64', overrideUrl: null }),
      'https://staging.example.com/releases-arm64.json',
    );
    assert.equal(
      resolveUpdateFeedUrl({ arch: 'arm64', overrideUrl: '   ' }),
      'https://staging.example.com/releases-arm64.json',
    );
  } finally {
    if (prevEnv === undefined) {
      delete process.env[UPDATE_FEED_URL_ENV];
    } else {
      process.env[UPDATE_FEED_URL_ENV] = prevEnv;
    }
  }
});

test('parseVersionFromUpdateMetadata extracts semver from release names, tags, and zip URLs', () => {
  assert.equal(parseVersionFromUpdateMetadata('Tilde 0.3.0', null), '0.3.0');
  assert.equal(parseVersionFromUpdateMetadata('v0.3.0', null), '0.3.0');
  assert.equal(parseVersionFromUpdateMetadata('Tilde v0.3.0-beta.1', null), '0.3.0-beta.1');
  assert.equal(parseVersionFromUpdateMetadata('0.4.0-rc.2', null), '0.4.0-rc.2');

  // Falls back to updateURL when releaseName is missing or unversioned.
  assert.equal(
    parseVersionFromUpdateMetadata(
      null,
      'https://github.com/ariaghora/tilde-browser/releases/download/v0.3.0/Tilde-0.3.0-arm64.zip',
    ),
    '0.3.0',
  );
  assert.equal(
    parseVersionFromUpdateMetadata(
      'Latest Nightly',
      'https://github.com/ariaghora/tilde-browser/releases/download/v0.3.0-beta.1/Tilde-0.3.0-beta.1-x64.zip',
    ),
    '0.3.0-beta.1',
  );
  assert.equal(
    parseVersionFromUpdateMetadata(
      '',
      'https://updates.example.com/releases/v1.2.3/Tilde-darwin-arm64.zip?token=abc',
    ),
    '1.2.3',
  );

  // Prefers releaseName when both releaseName and updateURL include versions.
  assert.equal(
    parseVersionFromUpdateMetadata(
      'Tilde 0.5.0',
      'https://github.com/ariaghora/tilde-browser/releases/download/v0.4.9/Tilde-0.4.9-arm64.zip',
    ),
    '0.5.0',
  );

  // Rejects null, empty, garbage, and non-semver IP addresses.
  assert.equal(parseVersionFromUpdateMetadata(null, null), null);
  assert.equal(parseVersionFromUpdateMetadata(undefined, undefined), null);
  assert.equal(parseVersionFromUpdateMetadata('', ''), null);
  assert.equal(parseVersionFromUpdateMetadata('Tilde Stable', 'https://example.com/latest.zip'), null);
  assert.equal(parseVersionFromUpdateMetadata('build 42', 'https://127.0.0.1:8080/download.zip'), null);
});

test('AppUpdaterManager enters disabled mode when unpackaged or non-macOS and never touches autoUpdater or timers', async () => {
  const cases: Array<{ label: string; isPackaged: boolean; platform: NodeJS.Platform }> = [
    { label: 'unpackaged on macOS', isPackaged: false, platform: 'darwin' },
    { label: 'packaged on linux', isPackaged: true, platform: 'linux' },
    { label: 'packaged on win32', isPackaged: true, platform: 'win32' },
  ];

  for (const scenario of cases) {
    const mock = new MockAutoUpdater();
    const timers = new FakeTimers();
    const manager = createAppUpdaterManager({
      currentVersion: '0.2.0',
      isPackaged: scenario.isPackaged,
      platform: scenario.platform,
      arch: 'arm64',
      autoUpdater: mock,
      timers,
      autoCheckEnabled: true,
    });

    assert.equal(manager.supported, false, scenario.label);
    assert.equal(manager.feedUrl, null, scenario.label);
    assert.deepEqual(
      manager.getStatus(),
      {
        state: 'disabled',
        currentVersion: '0.2.0',
        availableVersion: null,
        releaseName: null,
        releaseNotes: null,
        releaseDate: null,
        checkedAt: null,
        errorMessage: null,
        feedUrl: null,
        supported: false,
      },
      scenario.label,
    );

    manager.start();
    manager.setAutoCheckEnabled(false);
    manager.setAutoCheckEnabled(true);

    const checkSnapshot = await manager.checkForUpdates();
    assert.equal(checkSnapshot.state, 'disabled', scenario.label);
    assert.equal(checkSnapshot.supported, false, scenario.label);
    assert.equal(manager.quitAndInstall(), false, scenario.label);

    assert.equal(mock.feedCalls.length, 0, `${scenario.label}: setFeedURL not called`);
    assert.equal(mock.checkCalls, 0, `${scenario.label}: checkForUpdates not called`);
    assert.equal(mock.quitAndInstallCalls, 0, `${scenario.label}: quitAndInstall not called`);
    assert.equal(mock.eventNames().length, 0, `${scenario.label}: no listeners attached`);
    assert.equal(timers.timeoutCalls.length, 0, `${scenario.label}: no timeout scheduled`);
    assert.equal(timers.intervalCalls.length, 0, `${scenario.label}: no interval scheduled`);

    manager.dispose();
  }
});

test('AppUpdaterManager executes full Squirrel.Mac lifecycle (idle -> checking -> available -> downloaded -> quitAndInstall)', async () => {
  const mock = new MockAutoUpdater();
  let clock = 1_700_000_000_000;
  const manager = new AppUpdaterManager({
    currentVersion: '0.2.0',
    isPackaged: true,
    platform: 'darwin',
    arch: 'arm64',
    autoUpdater: mock,
    now: () => clock,
  });

  assert.equal(manager.supported, true);
  assert.equal(mock.feedCalls.length, 1);
  assert.deepEqual(mock.feedCalls[0], {
    url: 'https://github.com/ariaghora/tilde-browser/releases/latest/download/releases-arm64.json',
    serverType: 'json',
  });
  assert.equal(manager.getStatus().state, 'idle');
  assert.equal(manager.quitAndInstall(), false);

  const seenStates: UpdateStatusSnapshot['state'][] = [];
  const unsubscribeBroken = manager.onChange(() => {
    throw new Error('boom from subscriber');
  });
  const unsubscribe = manager.onChange((snapshot) => {
    seenStates.push(snapshot.state);
    // Mutating delivered snapshot must not corrupt manager state.
    // eslint-disable-next-line no-param-reassign
    snapshot.state = 'error';
  });

  const checkingSnap = await manager.checkForUpdates();
  assert.equal(checkingSnap.state, 'checking');
  assert.equal(manager.lastCheckWasManual, true);
  assert.equal(mock.checkCalls, 1);
  assert.equal(manager.quitAndInstall(), false);

  // Squirrel.Mac emits checking-for-update -> update-available -> update-downloaded.
  mock.emit('checking-for-update');
  mock.emit('update-available');
  assert.equal(manager.getStatus().state, 'available');
  assert.equal(manager.quitAndInstall(), false);

  clock += 5_000;
  const releaseDate = new Date('2026-04-10T18:30:00.000Z');
  mock.emit(
    'update-downloaded',
    {},
    'Bug fixes and performance improvements.',
    'Tilde 0.3.0',
    releaseDate,
    'https://github.com/ariaghora/tilde-browser/releases/download/v0.3.0/Tilde-0.3.0-arm64.zip',
  );

  const downloaded = manager.getStatus();
  assert.deepEqual(downloaded, {
    state: 'downloaded',
    currentVersion: '0.2.0',
    availableVersion: '0.3.0',
    releaseName: 'Tilde 0.3.0',
    releaseNotes: 'Bug fixes and performance improvements.',
    releaseDate: '2026-04-10T18:30:00.000Z',
    checkedAt: 1_700_000_005_000,
    errorMessage: null,
    feedUrl:
      'https://github.com/ariaghora/tilde-browser/releases/latest/download/releases-arm64.json',
    supported: true,
  });

  // Error isolation: healthy subscriber still observed every distinct transition.
  assert.deepEqual(seenStates, ['checking', 'available', 'downloaded']);
  assert.equal(seenStates.length, 3);

  // Unsubscribe is idempotent and stops further notifications.
  unsubscribeBroken();
  unsubscribe();
  unsubscribe();

  assert.equal(manager.quitAndInstall(), true);
  assert.equal(mock.quitAndInstallCalls, 1);

  manager.dispose();
});

test('createAppUpdaterManager defaults safely to disabled mode in pure Node without Electron', async () => {
  const manager = createAppUpdaterManager();
  assert.equal(manager.supported, false);
  assert.equal(manager.getStatus().state, 'disabled');
  assert.equal((await manager.checkForUpdates()).state, 'disabled');
  assert.equal(manager.quitAndInstall(), false);
  manager.dispose();
});

test('AppUpdaterManager handles string releaseDate and URL-only version fallback on update-downloaded', () => {
  const mock = new MockAutoUpdater();
  const manager = createAppUpdaterManager({
    currentVersion: '0.2.0',
    isPackaged: true,
    platform: 'darwin',
    arch: 'x64',
    autoUpdater: mock,
    now: () => 42_000,
  });

  mock.emit(
    'update-downloaded',
    {},
    null,
    '',
    '2026-05-01T00:00:00Z',
    'https://github.com/ariaghora/tilde-browser/releases/download/v0.3.1-beta.2/Tilde-0.3.1-beta.2-x64.zip',
  );

  const status = manager.getStatus();
  assert.equal(status.state, 'downloaded');
  assert.equal(status.availableVersion, '0.3.1-beta.2');
  assert.equal(status.releaseName, null);
  assert.equal(status.releaseNotes, null);
  assert.equal(status.releaseDate, '2026-05-01T00:00:00Z');
  assert.equal(status.checkedAt, 42_000);

  // Invalid Date object normalizes cleanly to null.
  mock.emit('update-downloaded', {}, 'notes', 'Tilde 0.3.2', new Date('invalid'), null);
  assert.equal(manager.getStatus().releaseDate, null);
  assert.equal(manager.getStatus().availableVersion, '0.3.2');

  manager.dispose();
});

test('AppUpdaterManager handles up-to-date lifecycle and clears transient fields', async () => {
  const mock = new MockAutoUpdater();
  let clock = 100_000;
  const manager = createAppUpdaterManager({
    currentVersion: '0.2.0',
    isPackaged: true,
    platform: 'darwin',
    arch: 'arm64',
    autoUpdater: mock,
    now: () => clock,
  });

  await manager.checkForUpdates();
  clock += 250;
  mock.emit('update-not-available');

  assert.deepEqual(manager.getStatus(), {
    state: 'up-to-date',
    currentVersion: '0.2.0',
    availableVersion: null,
    releaseName: null,
    releaseNotes: null,
    releaseDate: null,
    checkedAt: 100_250,
    errorMessage: null,
    feedUrl:
      'https://github.com/ariaghora/tilde-browser/releases/latest/download/releases-arm64.json',
    supported: true,
  });
  assert.equal(manager.quitAndInstall(), false);

  manager.dispose();
});

test('AppUpdaterManager handles errors safely, redacts stack traces, and recovers on retry', async () => {
  // 1. Synchronous setFeedURL error is caught cleanly into error state without throwing.
  const failingFeedMock = new MockAutoUpdater();
  failingFeedMock.setFeedError = new Error(
    'Invalid feed URL\n    at Object.setFeedURL (/app/dist/main/updater.js:42:10)\n    at internal',
  );
  const failingFeedManager = createAppUpdaterManager({
    currentVersion: '0.2.0',
    isPackaged: true,
    platform: 'darwin',
    autoUpdater: failingFeedMock,
    now: () => 1_000,
  });
  assert.equal(failingFeedManager.getStatus().state, 'error');
  assert.equal(failingFeedManager.getStatus().errorMessage, 'Invalid feed URL');
  assert.equal(failingFeedManager.getStatus().checkedAt, 1_000);

  // Subsequent retry re-attempts feed configuration and recovers once setFeedURL succeeds.
  failingFeedMock.setFeedError = null;
  await failingFeedManager.checkForUpdates();
  assert.equal(failingFeedMock.feedCalls.length, 2);
  assert.equal(failingFeedMock.checkCalls, 1);
  assert.equal(failingFeedManager.getStatus().state, 'checking');
  assert.equal(failingFeedManager.getStatus().errorMessage, null);
  failingFeedMock.emit('update-not-available');
  assert.equal(failingFeedManager.getStatus().state, 'up-to-date');
  failingFeedManager.dispose();

  // 2. Runtime error event with multiline stack trace + huge message is redacted & capped.
  const mock = new MockAutoUpdater();
  let clock = 5_000;
  const manager = createAppUpdaterManager({
    currentVersion: '0.2.0',
    isPackaged: true,
    platform: 'darwin',
    autoUpdater: mock,
    now: () => clock,
  });

  await manager.checkForUpdates();
  clock += 100;
  const hugeMessage = `${'Network timeout '.repeat(30)}\n    at TLSWrap.onStreamRead (node:internal/stream_base_commons:217:20)`;
  mock.emit('error', new Error(hugeMessage));

  const errStatus = manager.getStatus();
  assert.equal(errStatus.state, 'error');
  assert.equal(errStatus.checkedAt, 5_100);
  assert.ok(errStatus.errorMessage);
  assert.ok(!errStatus.errorMessage!.includes('TLSWrap.onStreamRead'));
  assert.ok(errStatus.errorMessage!.length <= 200);
  assert.equal(manager.quitAndInstall(), false);

  // Retry after error clears errorMessage and recovers cleanly.
  clock += 500;
  const retrySnap = await manager.checkForUpdates();
  assert.equal(retrySnap.state, 'checking');
  assert.equal(retrySnap.errorMessage, null);
  assert.equal(mock.checkCalls, 2);

  mock.emit('update-not-available');
  assert.equal(manager.getStatus().state, 'up-to-date');
  assert.equal(manager.getStatus().errorMessage, null);
  assert.equal(manager.getStatus().checkedAt, 5_600);

  // 3. Synchronous checkForUpdates() throw is caught cleanly.
  mock.checkError = new Error('Squirrel helper unavailable');
  clock += 500;
  const syncErrSnap = await manager.checkForUpdates();
  assert.equal(syncErrSnap.state, 'error');
  assert.equal(syncErrSnap.errorMessage, 'Squirrel helper unavailable');

  manager.dispose();
});

test('AppUpdaterManager deduplicates overlapping checks during checking, available, and downloaded', async () => {
  const mock = new MockAutoUpdater();
  const manager = createAppUpdaterManager({
    currentVersion: '0.2.0',
    isPackaged: true,
    platform: 'darwin',
    autoUpdater: mock,
  });

  // Start background check.
  await manager.checkForUpdates({ manual: false });
  assert.equal(mock.checkCalls, 1);
  assert.equal(manager.lastCheckWasManual, false);

  // Overlapping background check is deduplicated.
  await manager.checkForUpdates({ manual: false });
  assert.equal(mock.checkCalls, 1);

  // Manual check while already checking is deduplicated but promotes lastCheckWasManual.
  await manager.checkForUpdates({ manual: true });
  assert.equal(mock.checkCalls, 1);
  assert.equal(manager.lastCheckWasManual, true);

  // While available, overlapping checks are deduplicated.
  mock.emit('update-available');
  await manager.checkForUpdates();
  assert.equal(mock.checkCalls, 1);

  // Background check while manual check is in flight does not downgrade lastCheckWasManual.
  await manager.checkForUpdates({ manual: false });
  assert.equal(mock.checkCalls, 1);
  assert.equal(manager.lastCheckWasManual, true);

  // Once downloaded, further checkForUpdates calls are deduplicated.
  mock.emit('update-downloaded', {}, 'notes', 'Tilde 0.3.0', new Date(), null);
  const downloadedSnap = await manager.checkForUpdates();
  assert.equal(downloadedSnap.state, 'downloaded');
  assert.equal(mock.checkCalls, 1);

  manager.dispose();
});

test('AppUpdaterManager schedules initial delay + periodic checks, toggles autoCheck live, and cleans up on dispose', () => {
  const mock = new MockAutoUpdater();
  const timers = new FakeTimers();
  const manager = createAppUpdaterManager({
    currentVersion: '0.2.0',
    isPackaged: true,
    platform: 'darwin',
    autoUpdater: mock,
    timers,
    autoCheckEnabled: true,
    initialDelayMs: 15_000,
    checkIntervalMs: 60_000,
  });

  // Before start(), no timers are scheduled.
  assert.equal(timers.activeTimeouts().length, 0);
  assert.equal(timers.activeIntervals().length, 0);

  manager.start();
  // Calling start() twice is idempotent and does not duplicate timers.
  manager.start();

  assert.deepEqual(timers.timeoutCalls, [15_000]);
  assert.deepEqual(timers.intervalCalls, [60_000]);
  assert.equal(timers.activeTimeouts().length, 1);
  assert.equal(timers.activeIntervals().length, 1);

  // Initial delay timer fires a non-manual check.
  assert.equal(timers.fireNextTimeout(), true);
  assert.equal(mock.checkCalls, 1);
  assert.equal(manager.lastCheckWasManual, false);
  mock.emit('update-not-available');

  // Periodic interval fires another non-manual check.
  assert.equal(timers.fireAllIntervals(), 1);
  assert.equal(mock.checkCalls, 2);
  assert.equal(manager.lastCheckWasManual, false);
  mock.emit('update-not-available');

  // Disabling autoCheck live clears active timers.
  manager.setAutoCheckEnabled(false);
  assert.equal(manager.isAutoCheckEnabled(), false);
  assert.equal(timers.activeTimeouts().length, 0);
  assert.equal(timers.activeIntervals().length, 0);
  assert.equal(timers.fireAllIntervals(), 0);
  assert.equal(mock.checkCalls, 2);

  // Re-enabling autoCheck live resumes periodic checks without re-firing the one-shot initial timeout.
  manager.setAutoCheckEnabled(true);
  assert.equal(manager.isAutoCheckEnabled(), true);
  assert.equal(timers.activeTimeouts().length, 0);
  assert.equal(timers.activeIntervals().length, 1);

  assert.equal(timers.fireAllIntervals(), 1);
  assert.equal(mock.checkCalls, 3);
  mock.emit('update-not-available');

  // Verify listeners are registered before dispose().
  let subscriberCalls = 0;
  manager.onChange(() => {
    subscriberCalls += 1;
  });
  assert.equal(mock.listenerCount('checking-for-update'), 1);
  assert.equal(mock.listenerCount('update-available'), 1);
  assert.equal(mock.listenerCount('update-not-available'), 1);
  assert.equal(mock.listenerCount('update-downloaded'), 1);
  assert.equal(mock.listenerCount('error'), 1);

  // dispose() clears all timers, unregisters all autoUpdater listeners, and clears subscribers.
  manager.dispose();
  assert.equal(manager.isDisposed(), true);
  assert.equal(timers.activeTimeouts().length, 0);
  assert.equal(timers.activeIntervals().length, 0);
  assert.equal(mock.listenerCount('checking-for-update'), 0);
  assert.equal(mock.listenerCount('update-available'), 0);
  assert.equal(mock.listenerCount('update-not-available'), 0);
  assert.equal(mock.listenerCount('update-downloaded'), 0);
  assert.equal(mock.listenerCount('error'), 0);

  // Late events or post-dispose calls do not trigger updates or timers.
  mock.emit('update-available');
  manager.start();
  manager.setAutoCheckEnabled(true);
  assert.equal(subscriberCalls, 0);
  assert.equal(timers.activeTimeouts().length, 0);
  assert.equal(timers.activeIntervals().length, 0);
});

test('AppUpdaterManager starting with autoCheckEnabled: false schedules timers only once enabled live', () => {
  const mock = new MockAutoUpdater();
  const timers = new FakeTimers();
  const manager = createAppUpdaterManager({
    currentVersion: '0.2.0',
    isPackaged: true,
    platform: 'darwin',
    autoUpdater: mock,
    timers,
    autoCheckEnabled: false,
    initialDelayMs: 5_000,
    checkIntervalMs: 30_000,
  });

  manager.start();
  assert.equal(timers.activeTimeouts().length, 0);
  assert.equal(timers.activeIntervals().length, 0);

  manager.setAutoCheckEnabled(true);
  assert.equal(timers.activeTimeouts().length, 1);
  assert.equal(timers.activeIntervals().length, 1);

  assert.equal(timers.fireNextTimeout(), true);
  assert.equal(mock.checkCalls, 1);

  manager.dispose();
});
