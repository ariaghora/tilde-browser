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
import type * as TilingCoreControllerModule from '../src/main/tiling-core-controller';

const require = createRequire(import.meta.url);
const atomicFs = require('../dist/main/storage/atomic-fs.js') as typeof AtomicFsModule;
const workspaceMod = require('../dist/main/storage/workspace-store.js') as typeof WorkspaceStoreModule;
const controllerMod = require('../dist/main/tiling-core-controller.js') as typeof TilingCoreControllerModule;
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

function makeCompatTab(
  tab: Omit<WorkspaceState['tabs'][number], 'group'>,
): WorkspaceState['tabs'][number] {
  return Object.assign({ group: '' }, tab) as WorkspaceState['tabs'][number];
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
      makeCompatTab({
        id: 'tab-1',
        title: 'Engineering',
        faviconUrl: 'https://github.com/favicon.ico',
        activePaneId: 'pane-2',
        root: {
          type: 'split',
          direction: 'horizontal',
          weights: [0.6, 0.4],
          children: [
            { type: 'leaf', paneId: 'pane-1' },
            {
              type: 'split',
              direction: 'vertical',
              weights: [0.45, 0.55],
              children: [
                { type: 'leaf', paneId: 'pane-2' },
                { type: 'leaf', paneId: 'pane-3' },
              ],
            },
          ],
        },
      }),
      makeCompatTab({
        id: 'tab-2',
        title: 'Media',
        activePaneId: 'pane-4',
        root: null,
      }),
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
    assert.equal(raw.workspace.groups, undefined);
    assert.equal(raw.workspace.nextGroupSeq, undefined);
    assert.equal(raw.workspace.tabs[0].group, undefined);
    assert.equal(raw.workspace.tabs[1].group, undefined);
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
    const badRatio = structuredClone(valid) as unknown as Record<string, unknown>;
    (badRatio.tabs as Array<Record<string, unknown>>)[0]!.root = {
      type: 'split',
      direction: 'horizontal',
      ratio: 1.5,
      first: { type: 'leaf', paneId: 'pane-1' },
      second: { type: 'leaf', paneId: 'pane-2' },
    };
    assert.equal(deserializeWorkspacePayload(badRatio), null);

    const badWeights = structuredClone(valid) as unknown as Record<string, unknown>;
    (badWeights.tabs as Array<Record<string, unknown>>)[0]!.root = {
      type: 'split',
      direction: 'horizontal',
      weights: [0.5, -0.5],
      children: [
        { type: 'leaf', paneId: 'pane-1' },
        { type: 'leaf', paneId: 'pane-2' },
      ],
    };
    assert.equal(deserializeWorkspacePayload(badWeights), null);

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

test('WorkspaceStore round-trips pinned tabs, sleeping pane metadata, and zoomedPaneId while preserving legacy v1 compatibility', () => {
  const dir = makeTempDir();
  try {
    const store = new WorkspaceStore({
      dataDir: dir,
      autoBindBeforeQuit: false,
    });

    // 1. Legacy v1 payload lacking isPinned / isSleeping / sleptAt / lastActiveAt / zoomedPaneId.
    const legacyPayload = {
      tabBarMode: 'top',
      lastVisibleTabBarMode: 'top',
      sidebarWidth: 220,
      tabs: [
        {
          id: 'tab-1',
          title: 'Legacy',
          group: 'WORK',
          root: { type: 'leaf', paneId: 'pane-1' },
          activePaneId: 'pane-1',
        },
      ],
      activeTabId: 'tab-1',
      panes: {
        'pane-1': {
          id: 'pane-1',
          url: 'https://example.com',
          title: 'Example',
        },
      },
      floatingPanes: [],
      activePaneId: 'pane-1',
      nextTabSeq: 2,
      nextPaneSeq: 2,
    };
    writeJsonAtomicSync(store.filePath, {
      version: WORKSPACE_SCHEMA_VERSION,
      savedAt: 1_700_000_000_000,
      workspace: legacyPayload,
    });
    const restoredLegacy = store.load();
    assert.ok(restoredLegacy);
    assert.equal(restoredLegacy.state.tabs[0]!.isPinned, false);
    assert.equal(restoredLegacy.state.panes['pane-1']!.isSleeping, false);
    assert.equal(restoredLegacy.state.panes['pane-1']!.sleptAt, undefined);
    assert.equal(restoredLegacy.state.zoomedPaneId, null);

    // 2. Round-trip new core fields (pinned tab ordering, sleeping pane metadata, zoomedPaneId).
    const state = makeSampleWorkspaceState();
    const enrichedState: WorkspaceState = {
      ...state,
      zoomedPaneId: 'pane-2',
      tabs: state.tabs.map((tab) =>
        tab.id === 'tab-2' ? { ...tab, isPinned: true } : { ...tab, isPinned: false },
      ),
      panes: {
        ...state.panes,
        'pane-3': {
          ...state.panes['pane-3']!,
          isSleeping: true,
          sleptAt: 1_700_000_123_456,
          lastActiveAt: 1_700_000_000_111,
        },
        'pane-1': {
          ...state.panes['pane-1']!,
          isSleeping: false,
          lastActiveAt: 1_700_000_120_000,
        },
      },
    };

    assert.equal(store.saveNow(enrichedState), true);
    const reloaded = store.load();
    assert.ok(reloaded);
    // Pinned tab-2 is ordered before unpinned tab-1 while preserving activeTabId.
    assert.equal(reloaded.state.tabs[0]!.id, 'tab-2');
    assert.equal(reloaded.state.tabs[0]!.isPinned, true);
    assert.equal(reloaded.state.tabs[1]!.id, 'tab-1');
    assert.equal(reloaded.state.tabs[1]!.isPinned, false);
    assert.equal(reloaded.state.activeTabId, 'tab-1');
    // Zoomed pane in active tab round-trips cleanly.
    assert.equal(reloaded.state.zoomedPaneId, 'pane-2');
    // Sleeping metadata & lastActiveAt round-trip cleanly.
    assert.equal(reloaded.state.panes['pane-3']!.isSleeping, true);
    assert.equal(reloaded.state.panes['pane-3']!.sleptAt, 1_700_000_123_456);
    assert.equal(reloaded.state.panes['pane-3']!.lastActiveAt, 1_700_000_000_111);
    assert.equal(reloaded.state.panes['pane-1']!.isSleeping, false);
    assert.equal(reloaded.state.panes['pane-1']!.sleptAt, undefined);
    assert.equal(reloaded.state.panes['pane-1']!.lastActiveAt, 1_700_000_120_000);

    // 3. Stale zoomedPaneId not in active tab sanitizes to null; malformed types are rejected.
    const staleZoom = serializeWorkspaceState(enrichedState);
    staleZoom.zoomedPaneId = 'pane-4'; // floating pane in tab-2, not tiled in tab-1
    const restoredStaleZoom = deserializeWorkspacePayload(staleZoom);
    assert.ok(restoredStaleZoom);
    assert.equal(restoredStaleZoom.state.zoomedPaneId, null);

    const badSleep = serializeWorkspaceState(enrichedState) as unknown as Record<string, unknown>;
    (badSleep.panes as Record<string, Record<string, unknown>>)['pane-3']!.sleptAt = -5;
    assert.equal(deserializeWorkspacePayload(badSleep), null);

    store.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TilingCoreWorkspaceController delegates ergonomics, sleep state, snapshot fields, and configurable search settings', () => {
  const dir = makeTempDir();
  try {
    const store = new WorkspaceStore({
      dataDir: dir,
      debounceMs: 0,
      autoBindBeforeQuit: false,
    });

    const controller = controllerMod.createTilingCoreWorkspaceController({
      onStatePersist: (state) => store.save(state),
    });
    controller.setWindowSize({ width: 1440, height: 900 });

    // 1. Search settings: built-in engine, custom search template, newPaneUrl, blankLinkTarget.
    controller.setSearchSettings({
      searchEngine: 'duckduckgo',
      customSearchUrl: 'https://search.example.org/?q=%s',
      newPaneUrl: 'https://start.tilde.dev',
      blankLinkTarget: 'tab',
    });
    assert.deepEqual(controller.getSearchSettings?.(), {
      searchEngine: 'duckduckgo',
      customSearchUrl: 'https://search.example.org/?q=%s',
      newPaneUrl: 'https://start.tilde.dev',
      blankLinkTarget: 'tab',
    });

    const newTabId = controller.createTab();
    const tabSnap = controller.getSnapshot();
    const paneA = tabSnap.activePaneId;
    assert.equal(tabSnap.panes.find((p) => p.id === paneA)?.url, 'https://start.tilde.dev');

    controller.navigatePane(paneA, 'tilde browser');
    assert.equal(
      controller.getSnapshot().panes.find((p) => p.id === paneA)?.url,
      'https://duckduckgo.com/?q=tilde%20browser',
    );

    controller.setSearchSettings({ searchEngine: 'custom' });
    controller.navigatePane(paneA, 'custom query');
    assert.equal(
      controller.getSnapshot().panes.find((p) => p.id === paneA)?.url,
      'https://search.example.org/?q=custom%20query',
    );

    // splitPane without explicit url uses configured newPaneUrl.
    const paneB = controller.splitPane(paneA, 'right');
    assert.ok(paneB);
    assert.equal(
      controller.getSnapshot().panes.find((p) => p.id === paneB)?.url,
      'https://start.tilde.dev',
    );

    // 2. Ergonomics: resize -> equalize, rotate, swap, zoom, duplicatePane, duplicateTab, pin.
    const beforeResize = controller.getSnapshot();
    assert.equal(beforeResize.gutters.length, 1);
    assert.equal(beforeResize.gutters[0]!.direction, 'horizontal');
    controller.resizeGutter(beforeResize.gutters[0]!.splitPath, 180);
    assert.ok(controller.getSnapshot().gutters[0]!.ratio > 0.55);

    controller.equalizeSplits();
    assert.ok(Math.abs(controller.getSnapshot().gutters[0]!.ratio - 0.5) < 0.01);

    controller.rotateSplit(paneA);
    assert.equal(controller.getSnapshot().gutters[0]!.direction, 'vertical');
    controller.rotateSplit(paneA);
    assert.equal(controller.getSnapshot().gutters[0]!.direction, 'horizontal');

    const paneABeforeSwap = controller.getSnapshot().panes.find((p) => p.id === paneA)!.rect;
    const paneBBeforeSwap = controller.getSnapshot().panes.find((p) => p.id === paneB)!.rect;
    assert.ok(paneABeforeSwap.x < paneBBeforeSwap.x);
    controller.swapPane('right', paneA);
    const paneAAfterSwap = controller.getSnapshot().panes.find((p) => p.id === paneA)!.rect;
    const paneBAfterSwap = controller.getSnapshot().panes.find((p) => p.id === paneB)!.rect;
    assert.ok(paneAAfterSwap.x > paneBAfterSwap.x);

    // Directional pane navigation & tab cycling / index selection delegate cleanly.
    controller.focusPane(paneB);
    assert.equal(controller.getSnapshot().activePaneId, paneB);
    controller.focusPaneInDirection('right');
    assert.equal(controller.getSnapshot().activePaneId, paneA);
    controller.focusPaneInDirection('left');
    assert.equal(controller.getSnapshot().activePaneId, paneB);

    const tabsBeforeCycle = controller.getSnapshot().tabs.map((t) => t.id);
    assert.ok(tabsBeforeCycle.length >= 2);
    controller.selectTabByIndex(1);
    assert.equal(controller.getSnapshot().activeTabId, tabsBeforeCycle[0]);
    controller.cycleTab(1);
    assert.equal(controller.getSnapshot().activeTabId, tabsBeforeCycle[1]);
    controller.selectTabByIndex(9);
    assert.equal(
      controller.getSnapshot().activeTabId,
      tabsBeforeCycle[tabsBeforeCycle.length - 1],
    );
    controller.selectTab(newTabId);

    // Zoom pane -> zoomedPaneId & pane.isZoomed surfaced, gutters hidden.
    controller.toggleZoomPane(paneA);
    const zoomedSnap = controller.getSnapshot();
    assert.equal(zoomedSnap.zoomedPaneId, paneA);
    assert.equal(zoomedSnap.gutters.length, 0);
    assert.equal(zoomedSnap.panes.length, 1);
    assert.equal(zoomedSnap.panes[0]!.id, paneA);
    assert.equal(zoomedSnap.panes[0]!.isZoomed, true);

    controller.toggleZoomPane();
    const unzoomedSnap = controller.getSnapshot();
    assert.equal(unzoomedSnap.zoomedPaneId, null);
    assert.equal(unzoomedSnap.panes.length, 2);
    assert.equal(unzoomedSnap.panes.every((p) => p.isZoomed === false), true);

    // Duplicate pane & duplicate tab.
    const dupPaneId = controller.duplicatePane(paneA);
    assert.ok(dupPaneId);
    assert.equal(
      controller.getSnapshot().panes.find((p) => p.id === dupPaneId)?.url,
      'https://search.example.org/?q=custom%20query',
    );

    // Pin tab -> pinned surfaced in TabSummary & ordered first.
    controller.setTabPinned(newTabId, true);
    const pinnedSnap = controller.getSnapshot();
    assert.equal(pinnedSnap.tabs[0]!.id, newTabId);
    assert.equal(pinnedSnap.tabs[0]!.pinned, true);

    const dupTabId = controller.duplicateTab(newTabId);
    assert.ok(dupTabId);
    assert.notEqual(dupTabId, newTabId);
    assert.equal(
      controller.getSnapshot().tabs.find((t) => t.id === dupTabId)?.pinned,
      false,
    );

    // 3. Sleep & wake pane -> isSleeping, sleptAt, sleepingPaneCount surfaced and persisted.
    controller.selectTab(newTabId);
    controller.sleepPane(paneB);
    const sleepingSnap = controller.getSnapshot();
    const sleepingPaneSnap = sleepingSnap.panes.find((p) => p.id === paneB);
    assert.ok(sleepingPaneSnap);
    assert.equal(sleepingPaneSnap.isSleeping, true);
    assert.equal(typeof sleepingPaneSnap.sleptAt, 'number');
    assert.equal(
      sleepingSnap.tabs.find((t) => t.id === newTabId)?.sleepingPaneCount,
      1,
    );

    // Persist & hydrate into a fresh controller to verify quit/relaunch fidelity.
    const restored = store.load();
    assert.ok(restored);
    const hydrated = controllerMod.createTilingCoreWorkspaceController({
      initialState: restored.state,
    });
    const hydratedSnap = hydrated.getSnapshot();
    assert.equal(hydratedSnap.tabs[0]!.id, newTabId);
    assert.equal(hydratedSnap.tabs[0]!.pinned, true);
    assert.equal(hydratedSnap.tabs[0]!.sleepingPaneCount, 1);
    const hydratedSleepingPane = hydratedSnap.panes.find((p) => p.id === paneB);
    assert.ok(hydratedSleepingPane);
    assert.equal(hydratedSleepingPane.isSleeping, true);
    assert.equal(hydratedSleepingPane.sleptAt, sleepingPaneSnap.sleptAt);

    // Wake clears sleeping state.
    hydrated.wakePane(paneB);
    const awakeSnap = hydrated.getSnapshot();
    const awakePane = awakeSnap.panes.find((p) => p.id === paneB);
    assert.ok(awakePane);
    assert.equal(awakePane.isSleeping, false);
    assert.equal(awakePane.sleptAt, undefined);
    assert.equal(awakeSnap.tabs[0]!.sleepingPaneCount, 0);

    store.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TilingCoreWorkspaceController and WorkspaceStore support auto tab naming, renameTab, persistence, transfer, and reset', () => {
  const dir = makeTempDir('tilde-tab-rename-');
  try {
    const store = new WorkspaceStore({
      dataDir: dir,
      debounceMs: 10,
      autoBindBeforeQuit: false,
    });
    const controller = controllerMod.createTilingCoreWorkspaceController({
      onStatePersist: (state) => {
        store.saveNow(state);
      },
    });

    // 1. Fresh blank tab starts as 'New Tab' and updates automatically as page loads
    const tabId = controller.createTab({});
    let snap = controller.getSnapshot();
    const paneA = snap.activePaneId;
    assert.equal(snap.tabs.find((t) => t.id === tabId)?.title, 'New Tab');
    assert.equal(snap.tabs.find((t) => t.id === tabId)?.hasCustomTitle, undefined);

    controller.navigatePane(paneA, 'https://developer.mozilla.org/en-US/docs/Web');
    snap = controller.getSnapshot();
    assert.equal(snap.tabs.find((t) => t.id === tabId)?.title, 'developer.mozilla.org');

    controller.updatePaneMetadata(paneA, { title: 'MDN Web Docs' });
    snap = controller.getSnapshot();
    assert.equal(snap.tabs.find((t) => t.id === tabId)?.title, 'MDN Web Docs');

    // 2. Multi-pane unrenamed tab follows active pane title
    const paneB = controller.splitPane(paneA, 'right', 'https://react.dev');
    assert.ok(paneB);
    controller.updatePaneMetadata(paneB, { title: 'React Docs' });
    snap = controller.getSnapshot();
    assert.equal(snap.tabs.find((t) => t.id === tabId)?.title, 'React Docs');

    controller.focusPane(paneA);
    snap = controller.getSnapshot();
    assert.equal(snap.tabs.find((t) => t.id === tabId)?.title, 'MDN Web Docs');

    // 3. renameTab locks custom title across updates, focus changes, and splits
    controller.renameTab(tabId, '  Frontend Research  ');
    snap = controller.getSnapshot();
    assert.equal(snap.tabs.find((t) => t.id === tabId)?.title, 'Frontend Research');
    assert.equal(snap.tabs.find((t) => t.id === tabId)?.hasCustomTitle, true);

    controller.focusPane(paneB);
    controller.updatePaneMetadata(paneB, { title: 'React 19 Release' });
    snap = controller.getSnapshot();
    assert.equal(snap.tabs.find((t) => t.id === tabId)?.title, 'Frontend Research');

    // 4. Cross-window export/import preserves customTitle
    const transferred = controller.exportTabTransfer?.(tabId);
    assert.ok(transferred);
    assert.equal(transferred.customTitle, 'Frontend Research');
    const detachedState = controllerMod.createWorkspaceStateFromTabTransfer(transferred);
    assert.equal(detachedState.tabs[0]?.customTitle, 'Frontend Research');
    assert.equal(detachedState.tabs[0]?.title, 'Frontend Research');

    // 5. WorkspaceStore persists and restores customTitle cleanly
    const restored = store.load();
    assert.ok(restored);
    const restoredTab = restored.state.tabs.find((t) => t.id === tabId);
    assert.ok(restoredTab);
    assert.equal(restoredTab.customTitle, 'Frontend Research');
    assert.equal(restoredTab.title, 'Frontend Research');

    const hydrated = controllerMod.createTilingCoreWorkspaceController({
      initialState: restored.state,
    });
    assert.equal(hydrated.getSnapshot().tabs.find((t) => t.id === tabId)?.title, 'Frontend Research');
    assert.equal(hydrated.getSnapshot().tabs.find((t) => t.id === tabId)?.hasCustomTitle, true);

    // 6. Empty rename clears customTitle and immediately restores automatic pane-title tracking
    hydrated.renameTab(tabId, '   ');
    const resetSnap = hydrated.getSnapshot();
    assert.equal(resetSnap.tabs.find((t) => t.id === tabId)?.title, 'React 19 Release');
    assert.equal(resetSnap.tabs.find((t) => t.id === tabId)?.hasCustomTitle, undefined);

    hydrated.focusPane(paneA);
    assert.equal(hydrated.getSnapshot().tabs.find((t) => t.id === tabId)?.title, 'MDN Web Docs');

    store.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('WorkspaceStore migrates legacy binary workspace.json (first/second/ratio) into normalized n-ary containers preserving proportions', () => {
  const dir = makeTempDir();
  try {
    const store = new WorkspaceStore({
      dataDir: dir,
      autoBindBeforeQuit: false,
    });

    const legacyBinaryPayload = {
      tabBarMode: 'top',
      lastVisibleTabBarMode: 'top',
      sidebarWidth: 216,
      tabs: [
        {
          id: 'tab-1',
          title: 'Three Cols',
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
      activeTabId: 'tab-1',
      panes: {
        'pane-1': { id: 'pane-1', url: 'https://a.example', title: 'A' },
        'pane-2': { id: 'pane-2', url: 'https://b.example', title: 'B' },
        'pane-3': { id: 'pane-3', url: 'https://c.example', title: 'C' },
      },
      floatingPanes: [],
      activePaneId: 'pane-1',
      nextTabSeq: 2,
      nextPaneSeq: 4,
    };

    writeJsonAtomicSync(store.filePath, {
      version: WORKSPACE_SCHEMA_VERSION,
      savedAt: 1_700_000_000_000,
      workspace: legacyBinaryPayload,
    });

    const restored = store.load();
    assert.ok(restored);
    const root = restored.state.tabs[0]!.root;
    assert.ok(root && root.type === 'split');
    assert.equal(root.direction, 'horizontal');
    assert.equal(root.children.length, 3);
    assert.deepEqual(root.children, [
      { type: 'leaf', paneId: 'pane-1' },
      { type: 'leaf', paneId: 'pane-2' },
      { type: 'leaf', paneId: 'pane-3' },
    ]);
    assert.ok(Math.abs(root.weights[0]! - 0.4) < 1e-12);
    assert.ok(Math.abs(root.weights[1]! - 0.3) < 1e-12);
    assert.ok(Math.abs(root.weights[2]! - 0.3) < 1e-12);

    store.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('WorkspaceStore loads legacy workspace.json containing groups, nextGroupSeq, and tab.group into a flat tab list', () => {
  const dir = makeTempDir();
  try {
    const store = new WorkspaceStore({
      dataDir: dir,
      autoBindBeforeQuit: false,
    });

    const legacyGroupedPayload = {
      tabBarMode: 'side',
      lastVisibleTabBarMode: 'side',
      sidebarWidth: 244,
      groups: [
        { id: 'WORK', name: 'Work', collapsed: false },
        { id: 'group-4', name: 'Deep Research', collapsed: true },
      ],
      nextGroupSeq: 5,
      tabs: [
        {
          id: 'tab-1',
          title: 'Work Docs',
          group: 'WORK',
          activePaneId: 'pane-1',
          root: { type: 'leaf', paneId: 'pane-1' },
        },
        {
          id: 'tab-2',
          title: 'Pinned Spec',
          group: 'Deep Research',
          isPinned: true,
          activePaneId: 'pane-2',
          root: { type: 'leaf', paneId: 'pane-2' },
        },
        {
          id: 'tab-3',
          title: 'Reading Notes',
          group: 'Deep Research',
          activePaneId: 'pane-3',
          root: { type: 'leaf', paneId: 'pane-3' },
        },
      ],
      activeTabId: 'tab-3',
      panes: {
        'pane-1': { id: 'pane-1', url: 'https://docs.example.com', title: 'Work Docs' },
        'pane-2': { id: 'pane-2', url: 'https://spec.example.com', title: 'Pinned Spec' },
        'pane-3': { id: 'pane-3', url: 'https://notes.example.com', title: 'Reading Notes' },
      },
      floatingPanes: [],
      activePaneId: 'pane-3',
      nextTabSeq: 4,
      nextPaneSeq: 4,
    };

    writeJsonAtomicSync(store.filePath, {
      version: WORKSPACE_SCHEMA_VERSION,
      savedAt: 1_700_000_000_000,
      workspace: legacyGroupedPayload,
    });

    const restored = store.load();
    assert.ok(restored, 'legacy workspace.json with groups/tab.group must load cleanly');
    assert.equal(restored.state.groups, undefined);
    assert.equal(restored.state.nextGroupSeq, undefined);
    assert.equal(restored.state.tabs.length, 3, 'no tabs should be dropped');
    // Pinned tab-2 stays first, followed by tab-1 and tab-3 in flat order.
    assert.deepEqual(
      restored.state.tabs.map((t) => t.id),
      ['tab-2', 'tab-1', 'tab-3'],
    );
    assert.equal(restored.state.activeTabId, 'tab-3');
    assert.equal(restored.state.activePaneId, 'pane-3');

    // Hydrating into TilingCoreWorkspaceController exposes a flat snapshot with no tabGroups or tab.group.
    const controller = controllerMod.createTilingCoreWorkspaceController({
      initialState: restored.state,
    });
    const snap = controller.getSnapshot();
    assert.equal('tabGroups' in snap, false);
    assert.deepEqual(
      snap.tabs.map((t) => t.id),
      ['tab-2', 'tab-1', 'tab-3'],
    );
    assert.equal(snap.tabs.every((t) => !('group' in t)), true);

    // Re-saving strips legacy group fields from disk.
    assert.equal(store.saveNow(restored.state), true);
    const rewritten = JSON.parse(fs.readFileSync(store.filePath, 'utf8'));
    assert.equal(rewritten.workspace.groups, undefined);
    assert.equal(rewritten.workspace.nextGroupSeq, undefined);
    assert.equal(
      rewritten.workspace.tabs.every((t: Record<string, unknown>) => !('group' in t)),
      true,
    );

    store.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fresh single-tab workspace state opens a clean blank tab with zero demo tabs and respects startup behaviors', () => {
  // 1. resolveInitialWindowUrl covers blank, homepage, restore, explicitUrl, and TILDE_HOME_URL.
  assert.equal(
    controllerMod.resolveInitialWindowUrl({
      startupBehavior: 'restore',
      homepageUrl: 'about:blank',
    }),
    'about:blank',
  );
  assert.equal(
    controllerMod.resolveInitialWindowUrl({
      startupBehavior: 'blank',
      homepageUrl: 'https://kagi.com',
    }),
    'about:blank',
    'startupBehavior=blank must always open about:blank even when a custom homepageUrl is configured',
  );
  assert.equal(
    controllerMod.resolveInitialWindowUrl({
      startupBehavior: 'homepage',
      homepageUrl: 'https://kagi.com',
    }),
    'https://kagi.com',
  );
  assert.equal(
    controllerMod.resolveInitialWindowUrl({
      startupBehavior: 'homepage',
      homepageUrl: '   ',
    }),
    'about:blank',
  );
  assert.equal(
    controllerMod.resolveInitialWindowUrl({
      startupBehavior: 'restore',
      homepageUrl: 'https://start.tilde.dev',
    }),
    'https://start.tilde.dev',
  );
  assert.equal(
    controllerMod.resolveInitialWindowUrl({
      envHomeUrl: 'https://env.example.org',
      startupBehavior: 'blank',
      homepageUrl: 'https://kagi.com',
    }),
    'https://env.example.org',
  );
  assert.equal(
    controllerMod.resolveInitialWindowUrl({
      explicitUrl: 'https://explicit.example.org',
      envHomeUrl: 'https://env.example.org',
      startupBehavior: 'blank',
    }),
    'https://explicit.example.org',
  );

  // 2. Fresh blank window/profile produces 1 tab ("New Tab", no customTitle), 1 pane ("about:blank"), 0 floating panes, 0 demo tabs.
  const blankController = controllerMod.createTilingCoreWorkspaceController({
    initialUrl: 'about:blank',
  });
  blankController.setTabBarMode('side');
  blankController.setPaneHeaderAutoHide(false);
  const blankSnap = blankController.getSnapshot();
  const blankState = blankController.getWorkspaceState!();

  assert.equal(blankSnap.tabs.length, 1);
  assert.equal(blankSnap.tabs[0]!.title, 'New Tab');
  assert.equal(blankSnap.tabs[0]!.hasCustomTitle, undefined);
  assert.equal(blankState.tabs[0]!.customTitle, undefined);
  assert.equal(blankSnap.panes.length, 1);
  assert.equal(blankSnap.panes[0]!.url, 'about:blank');
  assert.equal(blankSnap.panes[0]!.title, 'New Tab');
  assert.equal(blankSnap.floatingPanes.length, 0);
  assert.equal(blankSnap.tabBarMode, 'side');
  assert.equal(blankController.isPaneHeaderAutoHide(), false);
  assert.equal(
    blankSnap.tabs.some((tab) =>
      ['Split tree work', 'PR review', 'Return of Tiling', 'Docking notes', 'Lo-fi radio'].includes(
        tab.title,
      ),
    ),
    false,
    'fresh window must never contain Slice 1 demo tabs',
  );

  // Navigating the initial blank pane automatically updates the tab title (no customTitle lock).
  const blankPaneId = blankSnap.panes[0]!.id;
  blankController.navigatePane(blankPaneId, 'https://docs.example.com');
  blankController.updatePaneMetadata(blankPaneId, {
    url: 'https://docs.example.com',
    title: 'Example Docs',
  });
  assert.equal(blankController.getSnapshot().tabs[0]!.title, 'Example Docs');
  assert.equal(blankController.getWorkspaceState!().tabs[0]!.customTitle, undefined);

  // 3. Homepage startup behavior produces 1 tab + 1 pane loaded at the configured homepage URL.
  const homepageUrl = controllerMod.resolveInitialWindowUrl({
    startupBehavior: 'homepage',
    homepageUrl: 'https://kagi.com',
  });
  const homepageController = controllerMod.createTilingCoreWorkspaceController({
    initialUrl: homepageUrl,
  });
  const homepageSnap = homepageController.getSnapshot();
  assert.equal(homepageSnap.tabs.length, 1);
  assert.equal(homepageSnap.panes.length, 1);
  assert.equal(homepageSnap.panes[0]!.url, 'https://kagi.com');
  assert.equal(homepageSnap.panes[0]!.title, 'kagi.com');
  assert.equal(homepageSnap.tabs[0]!.title, 'kagi.com');
  assert.equal(homepageController.getWorkspaceState!().tabs[0]!.customTitle, undefined);
  assert.equal(homepageSnap.floatingPanes.length, 0);

  // 4. Existing saved workspace.json restores all saved tabs/panes intact under restore mode.
  const dir = makeTempDir('tilde-restore-clean-');
  try {
    const store = new WorkspaceStore({
      dataDir: dir,
      debounceMs: 0,
      autoBindBeforeQuit: false,
    });
    const savedState = makeSampleWorkspaceState();
    assert.equal(store.saveWindowsNow([{ state: savedState }]), true);

    const restoredEntries = store.loadWindows();
    assert.equal(restoredEntries.length, 1);
    const restoredController = controllerMod.createTilingCoreWorkspaceController({
      initialState: restoredEntries[0]!.state,
    });
    const restoredSnap = restoredController.getSnapshot();
    assert.equal(restoredSnap.tabs.length, savedState.tabs.length);
    assert.deepEqual(
      restoredSnap.tabs.map((t) => t.id),
      savedState.tabs.map((t) => t.id),
    );
    assert.equal(restoredSnap.activeTabId, savedState.activeTabId);
    assert.equal(restoredSnap.activePaneId, savedState.activePaneId);
    store.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 5. Parameterless controller construction preserves multi-pane initial state for existing tests.
  const defaultController = controllerMod.createTilingCoreWorkspaceController();
  assert.ok(defaultController.getSnapshot().tabs.length > 1);
  assert.ok(defaultController.getSnapshot().panes.length > 1);
});
