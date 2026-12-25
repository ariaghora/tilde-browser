import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import type { WorkspaceState } from '@tilde/tiling-core';
import type * as AtomicFsModule from '../src/main/storage/atomic-fs';
import type * as WorkspaceStoreModule from '../src/main/storage/workspace-store';

const require = createRequire(import.meta.url);
const atomicFs = require('../dist/main/storage/atomic-fs.js') as typeof AtomicFsModule;
const workspaceMod = require('../dist/main/storage/workspace-store.js') as typeof WorkspaceStoreModule;
const storageBarrel = require('../dist/main/storage/index.js') as Record<string, unknown>;

const { resolveDataDir, writeFileAtomicSync, writeJsonAtomicSync, TILDE_DATA_DIR_ENV } = atomicFs;
const {
  WorkspaceStore,
  WORKSPACE_FILE_NAME,
  WORKSPACE_SCHEMA_VERSION,
  serializeWorkspaceState,
  deserializeWorkspacePayload,
} = workspaceMod;

function makeTempDir(prefix = 'tilde-ws-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSampleWorkspaceState(): WorkspaceState {
  return {
    tabBarMode: 'side',
    lastVisibleTabBarMode: 'side',
    sidebarWidth: 240,
    activeTabId: 'tab-1',
    activePaneId: 'pane-2',
    nextTabSeq: 3,
    nextPaneSeq: 5,
    urlFocusRequestId: 7,
    commandBarOpen: true,
    tabs: [
      {
        id: 'tab-1',
        title: 'Engineering',
        group: 'WORK',
        faviconUrl: 'https://github.com/favicon.ico',
        activePaneId: 'pane-2',
        root: {
          type: 'split',
          direction: 'horizontal',
          ratio: 0.6,
          first: { type: 'leaf', paneId: 'pane-1' },
          second: {
            type: 'split',
            direction: 'vertical',
            ratio: 0.45,
            first: { type: 'leaf', paneId: 'pane-2' },
            second: { type: 'leaf', paneId: 'pane-3' },
          },
        },
      },
      {
        id: 'tab-2',
        title: 'Media',
        group: 'MEDIA',
        activePaneId: 'pane-4',
        root: null,
      },
    ],
    panes: {
      'pane-1': {
        id: 'pane-1',
        url: 'https://developer.apple.com/documentation/appkit/nssplitview',
        title: 'NSSplitView',
        faviconUrl: 'https://developer.apple.com/favicon.ico',
        isLoading: true,
        canGoBack: true,
        canGoForward: true,
        isAudible: false,
        isMuted: false,
      },
      'pane-2': {
        id: 'pane-2',
        url: 'https://github.com/electron/electron/pulls',
        title: 'Electron PRs',
        isLoading: false,
        canGoBack: true,
        canGoForward: false,
        isAudible: false,
        isMuted: false,
      },
      'pane-3': {
        id: 'pane-3',
        url: 'https://developer.mozilla.org/en-US/docs/Web/API/Pointer_events',
        title: 'Pointer events',
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        isAudible: false,
        isMuted: false,
      },
      'pane-4': {
        id: 'pane-4',
        url: 'https://somafm.com/groovesalad/',
        title: 'Groove Salad',
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        isAudible: true,
        isMuted: true,
      },
    },
    floatingPanes: [
      {
        paneId: 'pane-4',
        tabId: 'tab-2',
        rect: { x: 120, y: 80, width: 520, height: 340 },
        zIndex: 1,
        alwaysOnTop: true,
      },
    ],
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('resolveDataDir respects explicit dataDir > TILDE_DATA_DIR > getUserDataPath', () => {
  const dirA = '/tmp/tilde-explicit-dir';
  const dirB = '/tmp/tilde-env-dir';
  const dirC = '/tmp/tilde-fallback-dir';

  assert.equal(
    resolveDataDir({
      dataDir: dirA,
      env: { [TILDE_DATA_DIR_ENV]: dirB },
      getUserDataPath: () => dirC,
    }),
    path.resolve(dirA),
  );

  assert.equal(
    resolveDataDir({
      env: { [TILDE_DATA_DIR_ENV]: dirB },
      getUserDataPath: () => dirC,
    }),
    path.resolve(dirB),
  );

  assert.equal(
    resolveDataDir({
      env: {},
      getUserDataPath: () => dirC,
    }),
    path.resolve(dirC),
  );

  assert.throws(
    () => resolveDataDir({ env: {} }),
    /Unable to resolve Tilde data directory/,
  );
});

test('WorkspaceStore performs atomic write/read round-trip via TILDE_DATA_DIR with no leftover temp files', () => {
  const dir = makeTempDir();
  try {
    let clock = 1_700_000_000_000;
    const store = new WorkspaceStore({
      env: { [TILDE_DATA_DIR_ENV]: dir },
      autoBindBeforeQuit: false,
      now: () => clock,
    });

    assert.equal(store.filePath, path.join(dir, WORKSPACE_FILE_NAME));
    assert.equal(store.load(), null);

    const state = makeSampleWorkspaceState();
    const ok = store.saveNow(state, {
      paneHeaderAutoHide: true,
      windowBounds: { x: 40, y: 50, width: 1440, height: 900 },
    });
    assert.equal(ok, true);

    // No temp files remain after atomic rename.
    const entries = fs.readdirSync(dir);
    assert.deepEqual(entries, [WORKSPACE_FILE_NAME]);

    // Verify raw file envelope and stripped transient fields.
    const raw = JSON.parse(fs.readFileSync(store.filePath, 'utf8'));
    assert.equal(raw.version, WORKSPACE_SCHEMA_VERSION);
    assert.equal(raw.savedAt, clock);
    assert.equal(raw.workspace.urlFocusRequestId, undefined);
    assert.equal(raw.workspace.commandBarOpen, undefined);
    assert.equal(raw.workspace.panes['pane-1'].isLoading, undefined);
    assert.equal(raw.workspace.panes['pane-4'].isAudible, undefined);
    assert.equal(raw.workspace.panes['pane-4'].isMuted, true);

    // Reload via fresh store instance.
    const store2 = new WorkspaceStore({
      env: { [TILDE_DATA_DIR_ENV]: dir },
      autoBindBeforeQuit: false,
    });
    const restored = store2.load();
    assert.ok(restored);
    assert.equal(restored.savedAt, clock);
    assert.equal(restored.paneHeaderAutoHide, true);
    assert.deepEqual(restored.windowBounds, { x: 40, y: 50, width: 1440, height: 900 });
    assert.equal(restored.state.tabBarMode, 'side');
    assert.equal(restored.state.sidebarWidth, 240);
    assert.equal(restored.state.activeTabId, 'tab-1');
    assert.equal(restored.state.activePaneId, 'pane-2');
    assert.equal(restored.state.tabs.length, 2);
    assert.equal(restored.state.floatingPanes.length, 1);
    assert.deepEqual(restored.state.floatingPanes[0], {
      paneId: 'pane-4',
      tabId: 'tab-2',
      rect: { x: 120, y: 80, width: 520, height: 340 },
      zIndex: 1,
      alwaysOnTop: true,
    });
    // Transient runtime flags reset cleanly.
    assert.equal(restored.state.panes['pane-1']!.isLoading, false);
    assert.equal(restored.state.panes['pane-1']!.canGoBack, false);
    assert.equal(restored.state.panes['pane-4']!.isAudible, false);
    assert.equal(restored.state.panes['pane-4']!.isMuted, true);
    // Sequence counters never collide with restored numeric suffixes.
    assert.ok(restored.state.nextTabSeq >= 3);
    assert.ok(restored.state.nextPaneSeq >= 5);

    store.dispose();
    store2.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('WorkspaceStore debounces rapid saves and flushes synchronously on before-quit', async () => {
  const dir = makeTempDir();
  try {
    const fakeApp = new EventEmitter();
    const store = new WorkspaceStore({
      dataDir: dir,
      debounceMs: 80,
      beforeQuitHost: fakeApp,
    });

    const state1 = makeSampleWorkspaceState();
    const state2: WorkspaceState = { ...state1, sidebarWidth: 280 };
    const state3: WorkspaceState = { ...state1, sidebarWidth: 312 };

    // Burst of saves should coalesce and not hit disk immediately.
    store.save(state1);
    store.save(state2);
    store.save(state3);

    assert.equal(store.hasPendingSave(), true);
    assert.equal(fs.existsSync(store.filePath), false);

    // Triggering before-quit synchronously flushes the latest state immediately.
    fakeApp.emit('before-quit');
    assert.equal(store.hasPendingSave(), false);
    assert.equal(fs.existsSync(store.filePath), true);
    const afterQuitFlush = store.load();
    assert.ok(afterQuitFlush);
    assert.equal(afterQuitFlush.state.sidebarWidth, 312);

    // Subsequent flush is a no-op.
    assert.equal(store.flush(), false);

    // Debounced save fires automatically after debounceMs.
    const state4: WorkspaceState = { ...state1, sidebarWidth: 333 };
    store.save(state4);
    assert.equal(store.hasPendingSave(), true);
    await delay(140);
    assert.equal(store.hasPendingSave(), false);
    const afterTimer = store.load();
    assert.ok(afterTimer);
    assert.equal(afterTimer.state.sidebarWidth, 333);

    // dispose() unbinds before-quit listener cleanly.
    const state5: WorkspaceState = { ...state1, sidebarWidth: 350 };
    store.save(state5);
    store.dispose({ flush: false });
    assert.equal(store.hasPendingSave(), false);
    assert.equal(fakeApp.listenerCount('before-quit'), 0);
    const afterCancel = store.load();
    assert.ok(afterCancel);
    assert.equal(afterCancel.state.sidebarWidth, 333);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('WorkspaceStore falls back to null and quarantines corrupt or structurally invalid files', () => {
  const dir = makeTempDir();
  try {
    const logs: string[] = [];
    const store = new WorkspaceStore({
      dataDir: dir,
      autoBindBeforeQuit: false,
      log: (m) => logs.push(m),
    });

    // 1. Truncated / corrupt JSON syntax.
    fs.writeFileSync(store.filePath, '{"version": 1, "workspace": {', 'utf8');
    assert.equal(store.load(), null);
    assert.equal(fs.existsSync(store.filePath), false);
    const quarantined1 = fs.readdirSync(dir).filter((f) => f.includes('.corrupt.'));
    assert.equal(quarantined1.length, 1);

    // Subsequent save recovers cleanly.
    assert.equal(store.saveNow(makeSampleWorkspaceState()), true);
    assert.ok(store.load());

    // 2. Unsupported schema version.
    writeJsonAtomicSync(store.filePath, {
      version: 99,
      savedAt: Date.now(),
      workspace: serializeWorkspaceState(makeSampleWorkspaceState()),
    });
    assert.equal(store.load(), null);
    const quarantined2 = fs.readdirSync(dir).filter((f) => f.includes('.corrupt.'));
    assert.equal(quarantined2.length, 2);

    // 3. Valid JSON envelope but dangling paneId reference in split tree.
    const broken = serializeWorkspaceState(makeSampleWorkspaceState());
    broken.tabs[0]!.root = { type: 'leaf', paneId: 'pane-does-not-exist' };
    writeJsonAtomicSync(store.filePath, {
      version: WORKSPACE_SCHEMA_VERSION,
      savedAt: Date.now(),
      workspace: broken,
    });
    assert.equal(store.load(), null);
    assert.ok(logs.length >= 3);

    // 4. Direct deserializer rejects invalid ratios and colliding tiled/floating paneIds.
    const valid = serializeWorkspaceState(makeSampleWorkspaceState());
    const badRatio = structuredClone(valid);
    badRatio.tabs[0]!.root = {
      type: 'split',
      direction: 'horizontal',
      ratio: 1.5,
      first: { type: 'leaf', paneId: 'pane-1' },
      second: { type: 'leaf', paneId: 'pane-2' },
    };
    assert.equal(deserializeWorkspacePayload(badRatio), null);

    const colliding = structuredClone(valid);
    colliding.floatingPanes.push({
      paneId: 'pane-1',
      tabId: 'tab-1',
      rect: { x: 10, y: 10, width: 300, height: 200 },
      zIndex: 2,
      alwaysOnTop: false,
    });
    assert.equal(deserializeWorkspacePayload(colliding), null);

    store.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeFileAtomicSync cleans up sibling temp file when rename fails and barrel re-exports APIs', () => {
  const dir = makeTempDir();
  try {
    // Target path is an existing directory -> fs.renameSync throws EISDIR/EPERM.
    const blockerDir = path.join(dir, 'occupied');
    fs.mkdirSync(blockerDir);

    assert.throws(() => writeFileAtomicSync(blockerDir, '{"ok":true}'));

    // No stray .tmp files left behind after failed atomic write.
    const leftover = fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));
    assert.deepEqual(leftover, []);

    // Storage barrel exposes all primary constructors and helpers.
    for (const key of [
      'WorkspaceStore',
      'createWorkspaceStore',
      'BrowsingStore',
      'createBrowsingStore',
      'resolveDataDir',
      'writeJsonAtomicSync',
    ]) {
      assert.equal(typeof storageBarrel[key], 'function', `expected barrel export: ${key}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
