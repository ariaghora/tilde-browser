import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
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
  compareSemver,
  isVersionNewer,
  parseRemoteFeedMetadata,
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

// ---------------------------------------------------------------------------
// Streaming prefetch, SemVer comparison, loopback handoff, and Cancel tests
// ---------------------------------------------------------------------------

function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3_000,
  intervalMs = 10,
): Promise<void> {
  if (predicate()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() >= deadline) {
        clearInterval(timer);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for condition`));
      }
    }, intervalMs);
  });
}

function createJsonResponse(
  payload: unknown,
  status = 200,
  statusText = 'OK',
): UpdaterModule.UpdaterFetchResponseLike {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

test('compareSemver, isVersionNewer, and parseRemoteFeedMetadata handle SemVer 2.0.0 and both feed schemas', () => {
  assert.equal(compareSemver('0.3.0', '0.2.0'), 1);
  assert.equal(compareSemver('0.2.0', '0.2.0'), 0);
  assert.equal(compareSemver('0.1.9', '0.2.0'), -1);
  assert.equal(compareSemver('v1.0.0', '1.0.0'), 0);
  assert.equal(compareSemver('1.0.0', '1.0.0-beta.1'), 1);
  assert.equal(compareSemver('1.0.0-beta.1', '1.0.0'), -1);
  assert.equal(compareSemver('1.0.0-beta.10', '1.0.0-beta.2'), 1);
  assert.equal(compareSemver('1.0.0-alpha.1', '1.0.0-alpha'), 1);
  assert.equal(compareSemver('1.0.0-1', '1.0.0-alpha'), -1);
  assert.equal(compareSemver('not-a-version', '0.2.0'), null);

  assert.equal(isVersionNewer('0.3.0', '0.2.0'), true);
  assert.equal(isVersionNewer('0.2.0', '0.2.0'), false);
  assert.equal(isVersionNewer('0.1.5', '0.2.0'), false);
  assert.equal(isVersionNewer('0.3.0-beta.1', '0.3.0'), false);
  assert.equal(isVersionNewer('0.3.0', '0.3.0-beta.1'), true);

  // Static JSON feed format (`serverType: 'json'`).
  const staticParsed = parseRemoteFeedMetadata({
    currentRelease: '0.3.0',
    releases: [
      {
        version: '0.3.0',
        updateTo: {
          version: '0.3.0',
          pub_date: '2026-04-12T10:00:00Z',
          notes: 'Faster tiling',
          name: 'Tilde 0.3.0',
          url: 'https://github.com/ariaghora/tilde-browser/releases/download/v0.3.0/Tilde-0.3.0-arm64.zip',
        },
      },
    ],
  });
  assert.deepEqual(staticParsed, {
    url: 'https://github.com/ariaghora/tilde-browser/releases/download/v0.3.0/Tilde-0.3.0-arm64.zip',
    version: '0.3.0',
    releaseName: 'Tilde 0.3.0',
    releaseNotes: 'Faster tiling',
    releaseDate: '2026-04-12T10:00:00Z',
  });

  // Flat Squirrel.Mac JSON feed format (`{ url, name, notes, pub_date }`).
  const flatParsed = parseRemoteFeedMetadata({
    url: 'https://github.com/ariaghora/tilde-browser/releases/download/v0.4.0/Tilde-0.4.0-arm64.zip',
    name: 'Tilde 0.4.0',
    notes: 'Flat release notes',
    pub_date: '2026-05-01T12:00:00Z',
  });
  assert.deepEqual(flatParsed, {
    url: 'https://github.com/ariaghora/tilde-browser/releases/download/v0.4.0/Tilde-0.4.0-arm64.zip',
    version: '0.4.0',
    releaseName: 'Tilde 0.4.0',
    releaseNotes: 'Flat release notes',
    releaseDate: '2026-05-01T12:00:00Z',
  });

  // Malformed feeds return null.
  assert.equal(parseRemoteFeedMetadata(null), null);
  assert.equal(parseRemoteFeedMetadata({}), null);
  assert.equal(parseRemoteFeedMetadata({ url: 'file:///etc/passwd', name: 'Tilde 1.0.0' }), null);
  assert.equal(
    parseRemoteFeedMetadata({ url: 'https://example.com/latest.zip', name: 'No Version' }),
    null,
  );
});

test('AppUpdaterManager prefetch transitions directly to up-to-date when remote SemVer is equal or older', async () => {
  for (const remoteVersion of ['0.2.0', '0.1.9']) {
    const mock = new MockAutoUpdater();
    let clock = 1_700_000_000_000;
    const fetchedUrls: string[] = [];

    const manager = createAppUpdaterManager({
      currentVersion: '0.2.0',
      isPackaged: true,
      platform: 'darwin',
      arch: 'arm64',
      autoUpdater: mock,
      now: () => clock,
      fetchImpl: async (url) => {
        fetchedUrls.push(url);
        clock += 150;
        return createJsonResponse({
          url: `https://github.com/ariaghora/tilde-browser/releases/download/v${remoteVersion}/Tilde-${remoteVersion}-arm64.zip`,
          name: `Tilde ${remoteVersion}`,
          notes: 'Already installed or older',
          pub_date: '2026-04-01T00:00:00Z',
        });
      },
    });

    const initial = await manager.checkForUpdates();
    assert.equal(initial.state, 'checking');
    await waitForCondition(() => manager.getStatus().state === 'up-to-date');

    const finalStatus = manager.getStatus();
    assert.equal(finalStatus.state, 'up-to-date');
    assert.equal(finalStatus.checkedAt, 1_700_000_000_150);
    assert.equal(finalStatus.availableVersion, null);
    assert.equal(finalStatus.downloadProgress, undefined);
    // Only the feed JSON was fetched; no zip download and no Squirrel checkForUpdates call.
    assert.equal(fetchedUrls.length, 1);
    assert.equal(mock.checkCalls, 0);
    assert.equal(manager.cancelUpdateDownload(), false);

    manager.dispose();
  }
});

test('AppUpdaterManager streams known-length archive with speed/ETA progress, hands off via real 127.0.0.1 loopback server, and cleans up on update-downloaded', async () => {
  const tempBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tilde-updater-test-known-'));
  try {
    const mock = new MockAutoUpdater();
    let clock = 1_700_000_000_000;
    const chunkSize = 25_000;
    const chunks = [
      Buffer.alloc(chunkSize, 0x41),
      Buffer.alloc(chunkSize, 0x42),
      Buffer.alloc(chunkSize, 0x43),
      Buffer.alloc(chunkSize, 0x44),
    ];
    const expectedArchive = Buffer.concat(chunks);
    const zipRemoteUrl =
      'https://github.com/ariaghora/tilde-browser/releases/download/v0.3.0/Tilde-0.3.0-arm64.zip';

    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const zipStream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
      },
    });

    const manager = createAppUpdaterManager({
      currentVersion: '0.2.0',
      isPackaged: true,
      platform: 'darwin',
      arch: 'arm64',
      autoUpdater: mock,
      tempBaseDir,
      progressThrottleMs: 100,
      now: () => clock,
      fetchImpl: async (url) => {
        if (url.endsWith('.json')) {
          return createJsonResponse({
            currentRelease: '0.3.0',
            releases: [
              {
                version: '0.3.0',
                updateTo: {
                  version: '0.3.0',
                  pub_date: '2026-04-15T12:00:00Z',
                  notes: 'Live byte progress release',
                  name: 'Tilde 0.3.0',
                  url: zipRemoteUrl,
                },
              },
            ],
          });
        }
        assert.equal(url, zipRemoteUrl);
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-length': String(expectedArchive.byteLength) }),
          body: zipStream,
        };
      },
    });

    const history: UpdateStatusSnapshot[] = [];
    manager.onChange((snap) => history.push(snap));

    await manager.checkForUpdates();
    await waitForCondition(
      () =>
        manager.getStatus().state === 'available' &&
        manager.getStatus().downloadProgress?.totalBytes === expectedArchive.byteLength,
    );

    const availableSnap = manager.getStatus();
    assert.equal(availableSnap.availableVersion, '0.3.0');
    assert.equal(availableSnap.releaseName, 'Tilde 0.3.0');
    assert.equal(availableSnap.releaseNotes, 'Live byte progress release');
    assert.equal(availableSnap.downloadProgress?.phase, 'downloading');
    assert.equal(availableSnap.downloadProgress?.totalBytes, 100_000);
    assert.equal(availableSnap.downloadProgress?.percent, 0);

    // Push 4 chunks spaced 1 second apart to observe real progress, speed, and ETA.
    for (let i = 0; i < chunks.length; i += 1) {
      clock += 1_000;
      streamController.enqueue(chunks[i]);
      const expectedBytes = (i + 1) * chunkSize;
      await waitForCondition(
        () => (manager.getStatus().downloadProgress?.downloadedBytes ?? 0) >= expectedBytes,
      );
      const snap = manager.getStatus();
      assert.equal(snap.state, 'available');
      assert.equal(snap.downloadProgress?.downloadedBytes, expectedBytes);
      assert.equal(snap.downloadProgress?.totalBytes, 100_000);
      assert.equal(snap.downloadProgress?.percent, (i + 1) * 25);
      assert.ok((snap.downloadProgress?.bytesPerSecond ?? 0) > 0);
      if (i < chunks.length - 1) {
        assert.ok((snap.downloadProgress?.etaSeconds ?? 0) > 0);
      } else {
        assert.equal(snap.downloadProgress?.etaSeconds, 0);
      }
    }

    // Closing the stream transitions into 'verifying' and starts the real loopback server.
    streamController.close();
    await waitForCondition(
      () => manager.getStatus().state === 'verifying' && mock.checkCalls === 1,
    );

    const verifyingSnap = manager.getStatus();
    assert.equal(verifyingSnap.state, 'verifying');
    assert.deepEqual(verifyingSnap.downloadProgress, {
      phase: 'verifying',
      downloadedBytes: 100_000,
      totalBytes: 100_000,
      percent: 100,
      bytesPerSecond: null,
      etaSeconds: 0,
      startedAt: 1_700_000_000_000,
    });

    // Cancel is disallowed once verifying has begun.
    assert.equal(manager.cancelUpdateDownload(), false);
    // Overlapping checkForUpdates while verifying is deduplicated.
    await manager.checkForUpdates();
    assert.equal(mock.checkCalls, 1);

    // Verify temp directory exists right now.
    assert.equal(fs.readdirSync(tempBaseDir).length, 1);

    // Verify Squirrel.Mac was handed a real 127.0.0.1 loopback URL with a random token.
    const handoffFeedCall = mock.feedCalls[mock.feedCalls.length - 1];
    assert.equal(handoffFeedCall.serverType, 'json');
    assert.match(
      handoffFeedCall.url,
      /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{48}\/feed\.json$/,
    );

    // Squirrel.Mac events during handoff must not flicker back to checking/available.
    mock.emit('checking-for-update');
    mock.emit('update-available');
    assert.equal(manager.getStatus().state, 'verifying');

    // Fetch the real loopback feed.json and update.zip over 127.0.0.1.
    const localFeedResp = await globalThis.fetch(handoffFeedCall.url);
    assert.equal(localFeedResp.status, 200);
    const localFeedJson = (await localFeedResp.json()) as {
      currentRelease: string;
      releases: Array<{ version: string; updateTo: { url: string; name: string; notes: string } }>;
    };
    assert.equal(localFeedJson.currentRelease, '0.3.0');
    assert.equal(localFeedJson.releases[0].updateTo.name, 'Tilde 0.3.0');
    assert.equal(localFeedJson.releases[0].updateTo.notes, 'Live byte progress release');
    const localZipUrl = localFeedJson.releases[0].updateTo.url;
    assert.match(localZipUrl, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{48}\/update\.zip$/);

    // Wrong token path is rejected with 404.
    const wrongTokenUrl = new URL('/wrong-token/feed.json', handoffFeedCall.url).href;
    const wrongResp = await globalThis.fetch(wrongTokenUrl);
    assert.equal(wrongResp.status, 404);

    // Loopback update.zip streams exact Content-Length and exact bytes.
    const localZipResp = await globalThis.fetch(localZipUrl);
    assert.equal(localZipResp.status, 200);
    assert.equal(localZipResp.headers.get('content-length'), String(expectedArchive.byteLength));
    const servedZip = Buffer.from(await localZipResp.arrayBuffer());
    assert.equal(servedZip.equals(expectedArchive), true);

    // Simulate Squirrel.Mac finishing native code-signature verification.
    clock += 200;
    mock.emit(
      'update-downloaded',
      {},
      'Live byte progress release',
      'Tilde 0.3.0',
      '2026-04-15T12:00:00Z',
      localZipUrl,
    );

    const downloadedSnap = manager.getStatus();
    assert.equal(downloadedSnap.state, 'downloaded');
    assert.equal(downloadedSnap.availableVersion, '0.3.0');
    assert.equal(downloadedSnap.downloadProgress, undefined);
    assert.equal(downloadedSnap.checkedAt, clock);
    assert.equal(manager.cancelUpdateDownload(), false);

    // Temp dir must be deleted and loopback server must refuse further connections.
    assert.equal(fs.readdirSync(tempBaseDir).length, 0);
    await assert.rejects(() => globalThis.fetch(handoffFeedCall.url));

    // Verify phase progression observed by listeners included checking -> available -> verifying -> downloaded.
    const states = history.map((s) => s.state);
    assert.equal(states[0], 'checking');
    assert.ok(states.includes('available'));
    assert.ok(states.includes('verifying'));
    assert.equal(states[states.length - 1], 'downloaded');

    manager.dispose();
  } finally {
    fs.rmSync(tempBaseDir, { recursive: true, force: true });
  }
});

test('AppUpdaterManager supports unknown Content-Length indeterminate progress and cleans up loopback + temp dir on Squirrel error', async () => {
  const tempBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tilde-updater-test-indet-'));
  try {
    const mock = new MockAutoUpdater();
    let clock = 2_000_000_000_000;
    const zipRemoteUrl = 'https://updates.example.com/Tilde-0.5.0-arm64.zip';

    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const zipStream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
      },
    });

    const manager = createAppUpdaterManager({
      currentVersion: '0.2.0',
      isPackaged: true,
      platform: 'darwin',
      arch: 'arm64',
      autoUpdater: mock,
      tempBaseDir,
      progressThrottleMs: 100,
      now: () => clock,
      fetchImpl: async (url) => {
        if (url.endsWith('.json')) {
          return createJsonResponse({
            url: zipRemoteUrl,
            name: 'Tilde 0.5.0',
            notes: 'Indeterminate stream test',
            pub_date: '2026-06-01T00:00:00Z',
          });
        }
        return {
          ok: true,
          status: 200,
          // No Content-Length header -> indeterminate progress.
          headers: new Headers(),
          body: zipStream,
        };
      },
    });

    const progressEvents: UpdateStatusSnapshot[] = [];
    manager.onChange((snap) => {
      if (snap.state === 'available' && snap.downloadProgress) {
        progressEvents.push(snap);
      }
    });

    await manager.checkForUpdates();
    await waitForCondition(() => manager.getStatus().state === 'available');

    // Chunk 1 emits immediately (first chunk).
    clock += 200;
    streamController.enqueue(Buffer.alloc(4_096, 1));
    await waitForCondition(
      () => (manager.getStatus().downloadProgress?.downloadedBytes ?? 0) === 4_096,
    );
    const firstProgress = manager.getStatus().downloadProgress!;
    assert.equal(firstProgress.totalBytes, null);
    assert.equal(firstProgress.percent, null);
    assert.equal(firstProgress.etaSeconds, null);
    assert.ok((firstProgress.bytesPerSecond ?? 0) > 0);

    // Chunk 2 arrives only 20ms later -> throttled (no percent jump, < 100ms).
    const countAfterFirst = progressEvents.length;
    clock += 20;
    streamController.enqueue(Buffer.alloc(2_048, 2));
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(progressEvents.length, countAfterFirst);

    // Chunk 3 arrives 150ms later -> passes 100ms throttle.
    clock += 150;
    streamController.enqueue(Buffer.alloc(2_048, 3));
    await waitForCondition(
      () => (manager.getStatus().downloadProgress?.downloadedBytes ?? 0) === 8_192,
    );
    assert.equal(manager.getStatus().downloadProgress?.totalBytes, null);
    assert.equal(manager.getStatus().downloadProgress?.percent, null);

    // Finish stream -> transitions to 'verifying' with resolved final totalBytes = 8192 & percent = 100.
    streamController.close();
    await waitForCondition(
      () => manager.getStatus().state === 'verifying' && mock.checkCalls === 1,
    );
    assert.equal(manager.getStatus().downloadProgress?.downloadedBytes, 8_192);
    assert.equal(manager.getStatus().downloadProgress?.totalBytes, 8_192);
    assert.equal(manager.getStatus().downloadProgress?.percent, 100);

    const handoffUrl = mock.feedCalls[mock.feedCalls.length - 1].url;
    assert.equal(fs.readdirSync(tempBaseDir).length, 1);

    // Simulate Squirrel.Mac rejecting signature during verification.
    mock.emit('error', new Error('Code signature at URL failed verification'));
    assert.equal(manager.getStatus().state, 'error');
    assert.equal(manager.getStatus().downloadProgress, undefined);
    assert.match(manager.getStatus().errorMessage ?? '', /Code signature/);

    // Temp dir and loopback server must both be cleaned up cleanly.
    assert.equal(fs.readdirSync(tempBaseDir).length, 0);
    await assert.rejects(() => globalThis.fetch(handoffUrl));

    manager.dispose();
  } finally {
    fs.rmSync(tempBaseDir, { recursive: true, force: true });
  }
});

test('AppUpdaterManager cancelUpdateDownload aborts mid-stream download, cleans up temp files, and returns cleanly to idle', async () => {
  const tempBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tilde-updater-test-cancel-'));
  try {
    const mock = new MockAutoUpdater();
    let clock = 1_700_100_000_000;
    let observedSignal: AbortSignal | undefined;
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    let checkNumber = 0;

    const manager = createAppUpdaterManager({
      currentVersion: '0.2.0',
      isPackaged: true,
      platform: 'darwin',
      arch: 'arm64',
      autoUpdater: mock,
      tempBaseDir,
      now: () => clock,
      fetchImpl: async (url, init) => {
        observedSignal = init?.signal;
        if (url.endsWith('.json')) {
          checkNumber += 1;
          if (checkNumber === 1) {
            // First check establishes a prior checkedAt timestamp.
            return createJsonResponse({
              url: 'https://updates.example.com/Tilde-0.2.0-arm64.zip',
              name: 'Tilde 0.2.0',
            });
          }
          return createJsonResponse({
            url: 'https://updates.example.com/Tilde-0.6.0-arm64.zip',
            name: 'Tilde 0.6.0',
            notes: 'Cancellable release',
          });
        }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
          },
        });
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-length': '100000' }),
          body: stream,
        };
      },
    });

    // 1. Run an initial up-to-date check so checkedAt is populated.
    await manager.checkForUpdates();
    await waitForCondition(() => manager.getStatus().state === 'up-to-date');
    const priorCheckedAt = manager.getStatus().checkedAt;
    assert.equal(priorCheckedAt, 1_700_100_000_000);

    // 2. Start a second check that begins streaming 0.6.0.
    clock += 5_000;
    await manager.checkForUpdates();
    await waitForCondition(
      () =>
        manager.getStatus().state === 'available' &&
        manager.getStatus().downloadProgress?.totalBytes === 100_000,
    );
    clock += 500;
    streamController.enqueue(Buffer.alloc(10_000, 0x55));
    await waitForCondition(
      () => (manager.getStatus().downloadProgress?.downloadedBytes ?? 0) === 10_000,
    );
    assert.equal(fs.readdirSync(tempBaseDir).length, 1);

    // 3. Cancel mid-stream!
    assert.equal(manager.cancelUpdateDownload(), true);
    assert.equal(observedSignal?.aborted, true);

    // Allow async finally cleanup to settle and verify no error transition happens.
    await new Promise((r) => setTimeout(r, 30));

    const afterCancel = manager.getStatus();
    assert.equal(afterCancel.state, 'idle');
    assert.equal(afterCancel.errorMessage, null);
    assert.equal(afterCancel.availableVersion, null);
    assert.equal(afterCancel.downloadProgress, undefined);
    assert.equal(afterCancel.checkedAt, priorCheckedAt);
    assert.equal(fs.readdirSync(tempBaseDir).length, 0);
    assert.equal(mock.checkCalls, 0);

    // Calling cancel again while idle returns false.
    assert.equal(manager.cancelUpdateDownload(), false);

    manager.dispose();
  } finally {
    fs.rmSync(tempBaseDir, { recursive: true, force: true });
  }
});

test('AppUpdaterManager falls back safely to direct Squirrel.Mac on malformed remote feed JSON and populates indeterminate progress on update-available', async () => {
  const mock = new MockAutoUpdater();
  const clock = 1_700_200_000_000;
  const manager = createAppUpdaterManager({
    currentVersion: '0.2.0',
    isPackaged: true,
    platform: 'darwin',
    arch: 'arm64',
    autoUpdater: mock,
    now: () => clock,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected token < in JSON');
      },
    }),
  });

  await manager.checkForUpdates();
  await waitForCondition(() => mock.checkCalls === 1);

  // Direct Squirrel.Mac update-available without prefetch surfaces indeterminate progress.
  mock.emit('update-available');
  const snap = manager.getStatus();
  assert.equal(snap.state, 'available');
  assert.deepEqual(snap.downloadProgress, {
    phase: 'downloading',
    downloadedBytes: 0,
    totalBytes: null,
    percent: null,
    bytesPerSecond: null,
    etaSeconds: null,
    startedAt: clock,
  });
  // Direct Squirrel.Mac download has no AbortController hook, so cancel returns false.
  assert.equal(manager.cancelUpdateDownload(), false);

  manager.dispose();
});

test('AppUpdaterManager dispose aborts active download and closes active loopback server + temp files', async () => {
  // 1. Dispose mid-stream download.
  const tempDir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'tilde-updater-test-dispose1-'));
  const tempDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'tilde-updater-test-dispose2-'));
  try {
    const mock1 = new MockAutoUpdater();
    let signal1: AbortSignal | undefined;
    let ctrl1!: ReadableStreamDefaultController<Uint8Array>;
    const manager1 = createAppUpdaterManager({
      currentVersion: '0.2.0',
      isPackaged: true,
      platform: 'darwin',
      autoUpdater: mock1,
      tempBaseDir: tempDir1,
      fetchImpl: async (url, init) => {
        signal1 = init?.signal;
        if (url.endsWith('.json')) {
          return createJsonResponse({
            url: 'https://updates.example.com/Tilde-0.7.0-arm64.zip',
            name: 'Tilde 0.7.0',
          });
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-length': '50000' }),
          body: new ReadableStream<Uint8Array>({
            start(c) {
              ctrl1 = c;
            },
          }),
        };
      },
    });

    await manager1.checkForUpdates();
    await waitForCondition(
      () => manager1.getStatus().downloadProgress?.totalBytes === 50_000,
    );
    ctrl1.enqueue(Buffer.alloc(4_096, 7));
    await waitForCondition(
      () => (manager1.getStatus().downloadProgress?.downloadedBytes ?? 0) === 4_096,
    );
    assert.equal(fs.readdirSync(tempDir1).length, 1);

    manager1.dispose();
    assert.equal(signal1?.aborted, true);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(fs.readdirSync(tempDir1).length, 0);

    // 2. Dispose during 'verifying' closes real loopback server and cleans up temp dir.
    const mock2 = new MockAutoUpdater();
    const manager2 = createAppUpdaterManager({
      currentVersion: '0.2.0',
      isPackaged: true,
      platform: 'darwin',
      autoUpdater: mock2,
      tempBaseDir: tempDir2,
      fetchImpl: async (url) => {
        if (url.endsWith('.json')) {
          return createJsonResponse({
            url: 'https://updates.example.com/Tilde-0.8.0-arm64.zip',
            name: 'Tilde 0.8.0',
          });
        }
        const payload = Buffer.alloc(1_024, 9);
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-length': String(payload.byteLength) }),
          arrayBuffer: async () => payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength),
        };
      },
    });

    await manager2.checkForUpdates();
    await waitForCondition(
      () => manager2.getStatus().state === 'verifying' && mock2.checkCalls === 1,
    );
    const loopbackUrl = mock2.feedCalls[mock2.feedCalls.length - 1].url;
    assert.equal(fs.readdirSync(tempDir2).length, 1);

    manager2.dispose();
    assert.equal(fs.readdirSync(tempDir2).length, 0);
    await assert.rejects(() => globalThis.fetch(loopbackUrl));
  } finally {
    fs.rmSync(tempDir1, { recursive: true, force: true });
    fs.rmSync(tempDir2, { recursive: true, force: true });
  }
});
