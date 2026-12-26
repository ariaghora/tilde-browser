import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type * as DownloadManagerModule from '../src/main/download-manager';
import type * as SettingsStoreModule from '../src/main/storage/settings-store';

const require = createRequire(import.meta.url);
const testDir = path.dirname(fileURLToPath(import.meta.url));

function isFreshDist(distRelative: string, srcRelative: string): boolean {
  const distFile = path.resolve(testDir, distRelative);
  const srcFile = path.resolve(testDir, srcRelative);
  if (!fs.existsSync(distFile) || !fs.existsSync(srcFile)) return false;
  try {
    return fs.statSync(distFile).mtimeMs >= fs.statSync(srcFile).mtimeMs;
  } catch {
    return false;
  }
}

let downloadsMod: typeof DownloadManagerModule;
let settingsMod: typeof SettingsStoreModule;

const useDist =
  isFreshDist('../dist/main/download-manager.js', '../src/main/download-manager.ts') &&
  isFreshDist('../dist/main/storage/settings-store.js', '../src/main/storage/settings-store.ts');

if (useDist) {
  downloadsMod = require('../dist/main/download-manager.js') as typeof DownloadManagerModule;
  settingsMod = require('../dist/main/storage/settings-store.js') as typeof SettingsStoreModule;
} else {
  // Support running `node --test apps/desktop/test/download-settings.test.mts` directly
  // without a prior `tsc` emit by resolving extensionless relative `.ts` imports.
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
  downloadsMod = (await import('../src/main/download-manager.ts')) as typeof DownloadManagerModule;
  settingsMod = (await import('../src/main/storage/settings-store.ts')) as typeof SettingsStoreModule;
}

const {
  DownloadManager,
  expandDownloadDir,
  sanitizeDownloadFilename,
  resolveUniqueDownloadPath,
} = downloadsMod;
const { SettingsStore } = settingsMod;

interface FakeDownloadHarness {
  item: DownloadManagerModule.DownloadItemLike;
  emitter: EventEmitter;
  setSavePathCalls: string[];
  setSaveDialogOptionsCalls: DownloadManagerModule.DownloadSaveDialogOptionsLike[];
  setSavePathExternally: (filePath: string) => void;
  finish: (state: 'completed' | 'cancelled' | 'interrupted') => void;
  update: (state: 'progressing' | 'interrupted', receivedBytes?: number) => void;
}

function createFakeDownloadItem(options: {
  filename: string;
  url?: string;
  initialSavePath?: string;
  totalBytes?: number;
  includeSaveDialogOptions?: boolean;
  includeSetSavePath?: boolean;
}): FakeDownloadHarness {
  const emitter = new EventEmitter();
  const setSavePathCalls: string[] = [];
  const setSaveDialogOptionsCalls: DownloadManagerModule.DownloadSaveDialogOptionsLike[] = [];
  let savePath = options.initialSavePath ?? '';
  let receivedBytes = 0;
  let paused = false;
  let cancelled = false;
  const totalBytes = options.totalBytes ?? 1024;

  const item: DownloadManagerModule.DownloadItemLike = {
    getFilename: () => options.filename,
    getURL: () => options.url ?? `https://example.com/${encodeURIComponent(options.filename)}`,
    getSavePath: () => savePath,
    getReceivedBytes: () => receivedBytes,
    getTotalBytes: () => totalBytes,
    isPaused: () => paused,
    canResume: () => paused && !cancelled,
    pause: () => {
      paused = true;
    },
    resume: () => {
      paused = false;
    },
    cancel: () => {
      cancelled = true;
    },
    on: (ev, listener) => {
      emitter.on(ev, listener);
    },
    once: (ev, listener) => {
      emitter.once(ev, listener);
    },
  };

  if (options.includeSetSavePath !== false) {
    item.setSavePath = (filePath: string) => {
      setSavePathCalls.push(filePath);
      savePath = filePath;
    };
  }

  if (options.includeSaveDialogOptions !== false) {
    item.setSaveDialogOptions = (dialogOptions) => {
      setSaveDialogOptionsCalls.push({ ...dialogOptions });
    };
  }

  return {
    item,
    emitter,
    setSavePathCalls,
    setSaveDialogOptionsCalls,
    setSavePathExternally: (filePath: string) => {
      savePath = filePath;
    },
    finish: (state) => {
      if (state === 'completed') {
        receivedBytes = totalBytes;
      }
      emitter.emit('done', {}, state);
    },
    update: (state, nextReceived) => {
      if (nextReceived !== undefined) {
        receivedBytes = nextReceived;
      }
      emitter.emit('updated', {}, state);
    },
  };
}

function makeTempDir(prefix = 'tilde-downloads-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('sanitizeDownloadFilename prevents path traversal, strips control chars, and preserves valid names', () => {
  assert.equal(sanitizeDownloadFilename('report.pdf'), 'report.pdf');
  assert.equal(sanitizeDownloadFilename('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeDownloadFilename('..\\..\\Windows\\System32\\evil.exe'), 'evil.exe');
  assert.equal(sanitizeDownloadFilename('/etc/hosts'), 'hosts');
  assert.equal(sanitizeDownloadFilename('nested/sub/archive.tar.gz'), 'archive.tar.gz');
  assert.equal(sanitizeDownloadFilename('..'), 'download');
  assert.equal(sanitizeDownloadFilename('.'), 'download');
  assert.equal(sanitizeDownloadFilename('...'), 'download');
  assert.equal(sanitizeDownloadFilename('../../'), 'download');
  assert.equal(sanitizeDownloadFilename('   '), 'download');
  assert.equal(sanitizeDownloadFilename(''), 'download');
  assert.equal(sanitizeDownloadFilename('\u0000\u0007\u001f'), 'download');
  assert.equal(sanitizeDownloadFilename('my:file*name?.pdf'), 'my_file_name_.pdf');
  assert.equal(sanitizeDownloadFilename('trailing-dots.pdf... '), 'trailing-dots.pdf');
  assert.equal(sanitizeDownloadFilename('.gitignore'), '.gitignore');

  const longStem = 'a'.repeat(260);
  const clamped = sanitizeDownloadFilename(`${longStem}.pdf`);
  assert.ok(clamped.length <= 200);
  assert.ok(clamped.endsWith('.pdf'));
});

test('expandDownloadDir expands home tilde and resolves absolute directories', () => {
  assert.equal(expandDownloadDir(''), '');
  assert.equal(expandDownloadDir('   '), '');
  assert.equal(expandDownloadDir('~'), os.homedir());
  assert.equal(expandDownloadDir('~/Downloads/Tilde'), path.join(os.homedir(), 'Downloads', 'Tilde'));
});

test('resolveUniqueDownloadPath generates collision-safe paths strictly inside downloadDir', () => {
  const dir = makeTempDir();
  try {
    // First save uses original sanitized name.
    const first = resolveUniqueDownloadPath(dir, 'file.pdf');
    assert.equal(first, path.join(dir, 'file.pdf'));
    fs.writeFileSync(first, 'one');

    // Second and third saves get incremental suffixes.
    const second = resolveUniqueDownloadPath(dir, 'file.pdf');
    assert.equal(second, path.join(dir, 'file (1).pdf'));
    fs.writeFileSync(second, 'two');

    const third = resolveUniqueDownloadPath(dir, 'file.pdf');
    assert.equal(third, path.join(dir, 'file (2).pdf'));

    // Extensionless and dotfile collisions.
    const readme1 = resolveUniqueDownloadPath(dir, 'README');
    assert.equal(readme1, path.join(dir, 'README'));
    fs.writeFileSync(readme1, 'r1');
    assert.equal(resolveUniqueDownloadPath(dir, 'README'), path.join(dir, 'README (1)'));

    const dot1 = resolveUniqueDownloadPath(dir, '.gitignore');
    assert.equal(dot1, path.join(dir, '.gitignore'));
    fs.writeFileSync(dot1, 'd1');
    assert.equal(resolveUniqueDownloadPath(dir, '.gitignore'), path.join(dir, '.gitignore (1)'));

    // Traversal attempts stay strictly contained inside dir.
    const traversal = resolveUniqueDownloadPath(dir, '../../../etc/passwd');
    assert.equal(path.dirname(traversal), dir);
    assert.equal(path.basename(traversal), 'passwd');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('will-download with askWhereToSave: false and configured downloadDir auto-sets collision-safe savePath', () => {
  const tempRoot = makeTempDir();
  const downloadDir = path.join(tempRoot, 'nested-downloads');
  const fakeSession = new EventEmitter();

  try {
    const manager = new DownloadManager({
      session: fakeSession as unknown as DownloadManagerModule.DownloadSessionLike,
      shell: null,
      downloadDir,
      askWhereToSave: false,
      throttleMs: 0,
      log: () => {},
    });

    // Directory is created automatically if missing.
    const first = createFakeDownloadItem({ filename: 'report.pdf' });
    fakeSession.emit('will-download', {}, first.item, {});
    const expectedFirst = path.join(downloadDir, 'report.pdf');
    assert.equal(fs.existsSync(downloadDir), true);
    assert.deepEqual(first.setSavePathCalls, [expectedFirst]);
    assert.deepEqual(first.setSaveDialogOptionsCalls, []);
    assert.equal(manager.getSnapshots()[0]!.savePath, expectedFirst);
    assert.equal(manager.getSnapshots()[0]!.filename, 'report.pdf');

    // Concurrent second download with the same filename avoids clobbering even before file exists on disk.
    const concurrent = createFakeDownloadItem({ filename: 'report.pdf' });
    fakeSession.emit('will-download', {}, concurrent.item, {});
    const expectedSecond = path.join(downloadDir, 'report (1).pdf');
    assert.deepEqual(concurrent.setSavePathCalls, [expectedSecond]);
    assert.equal(manager.getSnapshots().find((s) => s.savePath === expectedSecond)?.filename, 'report (1).pdf');

    // Once files exist on disk and prior transfers complete, subsequent download gets next suffix.
    fs.writeFileSync(expectedFirst, 'pdf-1');
    fs.writeFileSync(expectedSecond, 'pdf-2');
    first.finish('completed');
    concurrent.finish('completed');

    const third = createFakeDownloadItem({ filename: 'report.pdf' });
    fakeSession.emit('will-download', {}, third.item, {});
    assert.deepEqual(third.setSavePathCalls, [path.join(downloadDir, 'report (2).pdf')]);

    // Untrusted traversal filename is sanitized inside downloadDir.
    const evil = createFakeDownloadItem({ filename: '../../outside/secret.txt' });
    fakeSession.emit('will-download', {}, evil.item, {});
    assert.deepEqual(evil.setSavePathCalls, [path.join(downloadDir, 'secret.txt')]);

    manager.dispose();
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('will-download with askWhereToSave: true never forces setSavePath and configures Save dialog defaultPath', () => {
  const downloadDir = makeTempDir();
  const fakeSession = new EventEmitter();

  try {
    const manager = new DownloadManager({
      session: fakeSession as unknown as DownloadManagerModule.DownloadSessionLike,
      shell: null,
      downloadDir,
      askWhereToSave: true,
      throttleMs: 0,
      log: () => {},
    });

    const dl = createFakeDownloadItem({ filename: '../tricky/invoice.pdf' });
    fakeSession.emit('will-download', {}, dl.item, {});

    assert.deepEqual(dl.setSavePathCalls, []);
    assert.deepEqual(dl.setSaveDialogOptionsCalls, [
      { defaultPath: path.join(downloadDir, 'invoice.pdf') },
    ]);

    // Native Save dialog chooses a custom location later -> reflected on updated/done.
    const chosenPath = path.join(downloadDir, 'custom-renamed.pdf');
    dl.setSavePathExternally(chosenPath);
    dl.update('progressing', 512);
    assert.equal(manager.getSnapshots()[0]!.savePath, chosenPath);
    dl.finish('completed');
    assert.equal(manager.getSnapshots()[0]!.state, 'completed');

    // Without setSaveDialogOptions on item, still skips setSavePath safely.
    const minimal = createFakeDownloadItem({
      filename: 'notes.txt',
      includeSaveDialogOptions: false,
    });
    fakeSession.emit('will-download', {}, minimal.item, {});
    assert.deepEqual(minimal.setSavePathCalls, []);

    // With empty downloadDir and askWhereToSave: true, neither setSavePath nor setSaveDialogOptions is called.
    manager.updateSettings({ downloadDir: '' });
    const defaultDirDl = createFakeDownloadItem({ filename: 'plain.zip' });
    fakeSession.emit('will-download', {}, defaultDirDl.item, {});
    assert.deepEqual(defaultDirDl.setSavePathCalls, []);
    assert.deepEqual(defaultDirDl.setSaveDialogOptionsCalls, []);

    manager.dispose();
  } finally {
    fs.rmSync(downloadDir, { recursive: true, force: true });
  }
});

test('will-download with empty downloadDir and askWhereToSave: false defers to Chromium default', () => {
  const fakeSession = new EventEmitter();
  const manager = new DownloadManager({
    session: fakeSession as unknown as DownloadManagerModule.DownloadSessionLike,
    shell: null,
    downloadDir: '',
    askWhereToSave: false,
    throttleMs: 0,
    log: () => {},
  });

  const dl = createFakeDownloadItem({
    filename: 'default.dmg',
    initialSavePath: '/Users/test/Downloads/default.dmg',
  });
  fakeSession.emit('will-download', {}, dl.item, {});
  assert.deepEqual(dl.setSavePathCalls, []);
  assert.deepEqual(dl.setSaveDialogOptionsCalls, []);
  assert.equal(manager.getSnapshots()[0]!.savePath, '/Users/test/Downloads/default.dmg');

  manager.dispose();
});

test('DownloadManager honors SettingsStore initial values, live updates, updateSettings(), and unsubscribes on dispose', () => {
  const tempRoot = makeTempDir();
  const dataDir = path.join(tempRoot, 'user-data');
  const dirA = path.join(tempRoot, 'downloads-a');
  const dirB = path.join(tempRoot, 'downloads-b');
  const fakeSession = new EventEmitter();

  try {
    const settingsStore = new SettingsStore({ dataDir, log: () => {} });
    settingsStore.update({
      general: {
        downloadDirectory: dirA,
        askWhereToSave: false,
      },
    });

    const manager = new DownloadManager({
      session: fakeSession as unknown as DownloadManagerModule.DownloadSessionLike,
      shell: null,
      settingsStore,
      throttleMs: 0,
      log: () => {},
    });

    assert.deepEqual(manager.getSettings(), {
      downloadDir: dirA,
      askWhereToSave: false,
    });

    // Uses initial SettingsStore downloadDirectory.
    const dl1 = createFakeDownloadItem({ filename: 'one.txt' });
    fakeSession.emit('will-download', {}, dl1.item, {});
    assert.deepEqual(dl1.setSavePathCalls, [path.join(dirA, 'one.txt')]);

    // Live SettingsStore update switches to askWhereToSave + dirB.
    settingsStore.update({
      general: {
        downloadDirectory: dirB,
        askWhereToSave: true,
      },
    });
    assert.deepEqual(manager.getSettings(), {
      downloadDir: dirB,
      askWhereToSave: true,
    });

    const dl2 = createFakeDownloadItem({ filename: 'two.txt' });
    fakeSession.emit('will-download', {}, dl2.item, {});
    assert.deepEqual(dl2.setSavePathCalls, []);
    assert.deepEqual(dl2.setSaveDialogOptionsCalls, [{ defaultPath: path.join(dirB, 'two.txt') }]);

    // Direct updateSettings supports partial updates.
    manager.updateSettings({ askWhereToSave: false });
    assert.deepEqual(manager.getSettings(), {
      downloadDir: dirB,
      askWhereToSave: false,
    });

    const dl3 = createFakeDownloadItem({ filename: 'three.txt' });
    fakeSession.emit('will-download', {}, dl3.item, {});
    assert.deepEqual(dl3.setSavePathCalls, [path.join(dirB, 'three.txt')]);

    // Dispose unsubscribes from SettingsStore.
    manager.dispose();
    settingsStore.update({
      general: {
        downloadDirectory: dirA,
        askWhereToSave: true,
      },
    });
    assert.deepEqual(manager.getSettings(), {
      downloadDir: dirB,
      askWhereToSave: false,
    });

    settingsStore.dispose();
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('clearEntriesInRange and clearAllEntries remove finished entries by time range without deleting disk files or active downloads', () => {
  const downloadDir = makeTempDir();
  const fakeSession = new EventEmitter();
  let nowMs = 1_000_000;
  let changeNotifications = 0;

  try {
    const manager = new DownloadManager({
      session: fakeSession as unknown as DownloadManagerModule.DownloadSessionLike,
      shell: null,
      downloadDir,
      askWhereToSave: false,
      throttleMs: 0,
      now: () => nowMs,
      onChange: () => {
        changeNotifications += 1;
      },
      log: () => {},
    });

    // 1. Old completed download (started 1_000_000, completed 1_001_000).
    const oldCompleted = createFakeDownloadItem({ filename: 'old.pdf' });
    const oldId = manager.trackItem(oldCompleted.item);
    const oldFile = manager.getSnapshots().find((s) => s.id === oldId)!.savePath!;
    fs.writeFileSync(oldFile, 'old-bytes');
    nowMs = 1_001_000;
    oldCompleted.finish('completed');

    // 2. Boundary interrupted download (started 1_004_000, interrupted at exact cutoff 1_005_000).
    nowMs = 1_004_000;
    const boundaryInterrupted = createFakeDownloadItem({ filename: 'boundary.zip' });
    const boundaryId = manager.trackItem(boundaryInterrupted.item);
    const boundaryFile = manager.getSnapshots().find((s) => s.id === boundaryId)!.savePath!;
    fs.writeFileSync(boundaryFile, 'boundary-bytes');
    nowMs = 1_005_000;
    boundaryInterrupted.finish('interrupted');

    // 3. Recent completed download (started 1_008_000, completed 1_009_000).
    nowMs = 1_008_000;
    const recentCompleted = createFakeDownloadItem({ filename: 'recent.dmg' });
    const recentId = manager.trackItem(recentCompleted.item);
    const recentFile = manager.getSnapshots().find((s) => s.id === recentId)!.savePath!;
    fs.writeFileSync(recentFile, 'recent-bytes');
    nowMs = 1_009_000;
    recentCompleted.finish('completed');

    // 4. Recent cancelled download (cancelled at 1_010_000).
    nowMs = 1_009_500;
    const recentCancelled = createFakeDownloadItem({ filename: 'cancelled.iso' });
    const cancelledId = manager.trackItem(recentCancelled.item);
    nowMs = 1_010_000;
    manager.cancel(cancelledId);

    // 5. Active in_progress download (started 1_011_000).
    nowMs = 1_011_000;
    const activeDownload = createFakeDownloadItem({ filename: 'active.bin' });
    const activeId = manager.trackItem(activeDownload.item);

    // 6. Active paused download (started 1_012_000).
    nowMs = 1_012_000;
    const pausedDownload = createFakeDownloadItem({ filename: 'paused.bin' });
    const pausedId = manager.trackItem(pausedDownload.item);
    manager.pause(pausedId);

    // Invalid NaN range removes nothing and emits nothing.
    const notifiesBeforeNaN = changeNotifications;
    assert.equal(manager.clearEntriesInRange(Number.NaN), 0);
    assert.equal(changeNotifications, notifiesBeforeNaN);

    // Future range removes nothing and emits nothing.
    assert.equal(manager.clearEntriesInRange(2_000_000), 0);
    assert.equal(changeNotifications, notifiesBeforeNaN);

    // Clear finished entries at or after 1_005_000 -> removes boundaryInterrupted, recentCompleted, recentCancelled (3).
    const removedRecent = manager.clearEntriesInRange(1_005_000);
    assert.equal(removedRecent, 3);
    assert.equal(changeNotifications, notifiesBeforeNaN + 1);

    const remainingIds = new Set(manager.getSnapshots().map((s) => s.id));
    assert.equal(remainingIds.has(oldId), true);
    assert.equal(remainingIds.has(activeId), true);
    assert.equal(remainingIds.has(pausedId), true);
    assert.equal(remainingIds.has(boundaryId), false);
    assert.equal(remainingIds.has(recentId), false);
    assert.equal(remainingIds.has(cancelledId), false);

    // Files on disk must NOT be deleted.
    assert.equal(fs.existsSync(oldFile), true);
    assert.equal(fs.existsSync(boundaryFile), true);
    assert.equal(fs.existsSync(recentFile), true);

    // clearAllEntries removes remaining finished entry (oldId) while preserving active + paused.
    const removedAll = manager.clearAllEntries();
    assert.equal(removedAll, 1);
    const afterAllIds = new Set(manager.getSnapshots().map((s) => s.id));
    assert.deepEqual([...afterAllIds].sort(), [activeId, pausedId].sort());
    assert.equal(fs.existsSync(oldFile), true);

    // Repeating clearAllEntries returns 0 and does not emit.
    const notifiesBeforeNoop = changeNotifications;
    assert.equal(manager.clearAllEntries(), 0);
    assert.equal(changeNotifications, notifiesBeforeNoop);

    manager.dispose();
  } finally {
    fs.rmSync(downloadDir, { recursive: true, force: true });
  }
});

test('gracefully falls back when configured downloadDir cannot be created', () => {
  const tempRoot = makeTempDir();
  const blockingFile = path.join(tempRoot, 'not-a-directory');
  fs.writeFileSync(blockingFile, 'file');
  const fakeSession = new EventEmitter();
  const logs: string[] = [];

  try {
    const manager = new DownloadManager({
      session: fakeSession as unknown as DownloadManagerModule.DownloadSessionLike,
      shell: null,
      downloadDir: blockingFile,
      askWhereToSave: false,
      throttleMs: 0,
      log: (msg) => logs.push(msg),
    });

    const dl = createFakeDownloadItem({ filename: 'fallback.pdf' });
    fakeSession.emit('will-download', {}, dl.item, {});

    assert.deepEqual(dl.setSavePathCalls, []);
    assert.equal(manager.getSnapshots().length, 1);
    assert.ok(logs.some((line) => line.includes('failed to ensure download directory')));

    manager.dispose();
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
