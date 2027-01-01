import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import type * as BrowsingHelpersModule from '../src/main/browsing-helpers';
import type * as DownloadManagerModule from '../src/main/download-manager';
import type * as TilingCoreControllerModule from '../src/main/tiling-core-controller';
import type * as StorageModule from '../src/main/storage';
import type * as ContractModule from '../src/shared/contract';

const require = createRequire(import.meta.url);
const helpers = require('../dist/main/browsing-helpers.js') as typeof BrowsingHelpersModule;
const downloadsMod = require('../dist/main/download-manager.js') as typeof DownloadManagerModule;
const controllerMod = require('../dist/main/tiling-core-controller.js') as typeof TilingCoreControllerModule;
const storageMod = require('../dist/main/storage/index.js') as typeof StorageModule;
const contractMod = require('../dist/shared/contract.js') as typeof ContractModule;

function makeTempDir(prefix = 'tilde-dd-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('TilingCoreWorkspaceController hydrates persisted workspace with flat tabs, reordering, floating panes, auto-hide, and reopen stack', () => {
  const dir = makeTempDir();
  try {
    const store = storageMod.createWorkspaceStore({
      dataDir: dir,
      debounceMs: 0,
      autoBindBeforeQuit: false,
    });

    const controller = controllerMod.createTilingCoreWorkspaceController({
      onStatePersist: (state) => {
        store.save(state, { paneHeaderAutoHide: state.paneHeaderAutoHide });
      },
    });

    // Mutate workspace: add tabs, split, reorder, toggle auto-hide, and mute audio.
    const newTabId = controller.createTab({ url: 'https://example.org/docs' });
    const snap1 = controller.getSnapshot();
    const activePane1 = snap1.activePaneId;
    const splitPaneId = controller.splitPane(activePane1, 'right', 'https://example.org/api');
    assert.ok(splitPaneId);

    controller.setPaneHeaderAutoHide(false);
    controller.setTabBarMode('side');
    controller.resizeSidebar(264);

    // Create another tab and verify flat reordering via reorderTab.
    const tab3Id = controller.createTab({ url: 'https://example.net' });
    controller.reorderTab(tab3Id, newTabId);
    const orderedIds = controller.getSnapshot().tabs.map((t) => t.id);
    assert.ok(
      orderedIds.indexOf(tab3Id) < orderedIds.indexOf(newTabId),
      'reorderTab should move tab3 before newTabId',
    );

    // Verify mute aggregation on TabSummary.
    controller.updatePaneMetadata(splitPaneId, { isAudible: true, isMuted: true });
    const preCloseSnap = controller.getSnapshot();
    const researchTab = preCloseSnap.tabs.find((t) => t.id === newTabId);
    assert.ok(researchTab);
    assert.equal(researchTab.isMuted, true);

    // Close split pane and reopen via ⇧⌘T (LIFO).
    controller.closePane(splitPaneId);
    assert.equal(controller.getSnapshot().canReopenClosed, true);
    assert.equal(controller.reopenLastClosed(), true);
    assert.equal(
      controller.getSnapshot().panes.some((p) => p.url === 'https://example.org/api'),
      true,
    );

    // Reload from disk into a fresh controller and assert full hydration.
    const restored = store.load();
    assert.ok(restored);
    assert.equal(restored.paneHeaderAutoHide, false);
    assert.equal(restored.state.paneHeaderAutoHide, false);
    assert.equal(restored.state.tabBarMode, 'side');
    assert.equal(restored.state.sidebarWidth, 264);
    assert.equal(restored.state.groups, undefined);

    const hydrated = controllerMod.createTilingCoreWorkspaceController({
      initialState: restored.state,
    });
    assert.equal(hydrated.isPaneHeaderAutoHide(), false);
    const hydratedSnap = hydrated.getSnapshot();
    assert.equal(hydratedSnap.tabBarMode, 'side');
    assert.equal(hydratedSnap.sidebarWidth, 264);
    assert.equal('tabGroups' in hydratedSnap, false);
    assert.equal(hydratedSnap.tabs.every((t) => !('group' in t)), true);
    assert.ok(hydratedSnap.tabs.some((t) => t.id === newTabId));
    assert.ok(hydratedSnap.tabs.some((t) => t.id === tab3Id));

    store.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('classifyWindowOpenAction routes target=_blank to split, Cmd-click to tab, OAuth modals to allow-popup, and blocks unsafe URLs', () => {
  // Normal target="_blank" link -> adjacent split pane by default.
  assert.deepEqual(
    helpers.classifyWindowOpenAction({
      url: 'https://developer.mozilla.org/en-US/',
      disposition: 'foreground-tab',
      features: '',
    }),
    { kind: 'route', target: 'split', url: 'https://developer.mozilla.org/en-US/' },
  );

  // User default = tab overrides normal target="_blank".
  assert.deepEqual(
    helpers.classifyWindowOpenAction(
      { url: 'https://example.com/a', disposition: 'foreground-tab' },
      { defaultMode: 'tab' },
    ),
    { kind: 'route', target: 'tab', url: 'https://example.com/a' },
  );

  // Cmd-click (`background-tab`) always routes to a new tab.
  assert.deepEqual(
    helpers.classifyWindowOpenAction({
      url: 'https://example.com/cmd-click',
      disposition: 'background-tab',
    }),
    { kind: 'route', target: 'tab', url: 'https://example.com/cmd-click' },
  );

  // Small modal feature popup -> allowed popup with bounded dimensions.
  assert.deepEqual(
    helpers.classifyWindowOpenAction({
      url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=abc',
      disposition: 'new-window',
      features: 'width=500,height=640,popup=yes',
    }),
    { kind: 'allow-popup', width: 500, height: 640 },
  );

  // OAuth popup URL with new-window disposition even without explicit dimensions.
  const oauthDecision = helpers.classifyWindowOpenAction({
    url: 'https://github.com/login/oauth/authorize?client_id=xyz',
    disposition: 'new-window',
    features: '',
  });
  assert.equal(oauthDecision.kind, 'allow-popup');

  // Non-web / dangerous schemes blocked.
  assert.deepEqual(
    helpers.classifyWindowOpenAction({ url: 'javascript:alert(1)', disposition: 'foreground-tab' }),
    { kind: 'block' },
  );
  assert.deepEqual(
    helpers.classifyWindowOpenAction({ url: 'file:///etc/passwd', disposition: 'foreground-tab' }),
    { kind: 'block' },
  );
  assert.deepEqual(
    helpers.classifyWindowOpenAction({ url: 'about:blank', disposition: 'foreground-tab' }),
    { kind: 'block' },
  );
});

test('buildPaneContextMenuTemplate includes link, image, navigation, and inspect actions', () => {
  const calls: string[] = [];
  const template = helpers.buildPaneContextMenuTemplate(
    {
      linkURL: 'https://tilde.browser/guide',
      mediaType: 'image',
      srcURL: 'https://tilde.browser/hero.png',
      isEditable: false,
      selectionText: 'Tilde',
      x: 42,
      y: 84,
    },
    {
      canGoBack: true,
      canGoForward: false,
      openLinkInSplitRight: (url) => calls.push(`split-right:${url}`),
      openLinkInSplitBelow: (url) => calls.push(`split-below:${url}`),
      openLinkInNewTab: (url) => calls.push(`new-tab:${url}`),
      copyText: (text) => calls.push(`copy:${text}`),
      saveImage: (url) => calls.push(`save-img:${url}`),
      copyImageAt: (x, y) => calls.push(`copy-img:${x},${y}`),
      goBack: () => calls.push('back'),
      goForward: () => calls.push('forward'),
      reload: () => calls.push('reload'),
      hardReload: () => calls.push('hard-reload'),
      inspectElement: (x, y) => calls.push(`inspect:${x},${y}`),
    },
  );

  const labels = template.map((item) => item.label).filter(Boolean);
  for (const expected of [
    'Open Link in Split Right',
    'Open Link in Split Below',
    'Open Link in New Tab',
    'Copy Link',
    'Save Image',
    'Back',
    'Forward',
    'Reload',
    'Hard Reload',
    'Inspect Element',
  ]) {
    assert.ok(labels.includes(expected), `expected context menu item: ${expected}`);
  }

  const byLabel = (label: string) => template.find((item) => item.label === label);
  assert.equal(byLabel('Back')?.enabled, true);
  assert.equal(byLabel('Forward')?.enabled, false);

  byLabel('Open Link in Split Right')?.click?.(undefined as never, undefined, undefined as never);
  byLabel('Open Link in Split Below')?.click?.(undefined as never, undefined, undefined as never);
  byLabel('Open Link in New Tab')?.click?.(undefined as never, undefined, undefined as never);
  byLabel('Copy Link')?.click?.(undefined as never, undefined, undefined as never);
  byLabel('Save Image')?.click?.(undefined as never, undefined, undefined as never);
  byLabel('Hard Reload')?.click?.(undefined as never, undefined, undefined as never);
  byLabel('Inspect Element')?.click?.(undefined as never, undefined, undefined as never);

  assert.deepEqual(calls, [
    'split-right:https://tilde.browser/guide',
    'split-below:https://tilde.browser/guide',
    'new-tab:https://tilde.browser/guide',
    'copy:https://tilde.browser/guide',
    'save-img:https://tilde.browser/hero.png',
    'hard-reload',
    'inspect:42,84',
  ]);
});

test('zoom stepping, zoom level math, and find bar overlay bounds stay accurate', () => {
  assert.equal(helpers.stepZoomFactor(1.0, 'in'), 1.1);
  assert.equal(helpers.stepZoomFactor(1.1, 'in'), 1.25);
  assert.equal(helpers.stepZoomFactor(1.0, 'out'), 0.9);
  assert.equal(helpers.clampZoomFactor(99), helpers.MAX_ZOOM_FACTOR);
  assert.equal(helpers.clampZoomFactor(0.01), helpers.MIN_ZOOM_FACTOR);
  assert.equal(helpers.zoomFactorToLevel(1.0), 0);
  assert.ok(Math.abs(Math.pow(1.2, helpers.zoomFactorToLevel(1.5)) - 1.5) < 1e-6);

  // Auto-hide anchors from pane.rect.y; pinned anchors from pane.contentRect.y.
  const pane = {
    rect: { x: 240, y: 12, width: 600, height: 700 },
    contentRect: { x: 240, y: 44, width: 600, height: 668 },
  };
  const autoHideBounds = helpers.findBarBoundsFor(pane, true, false);
  const pinnedBounds = helpers.findBarBoundsFor(pane, false, false);
  assert.equal(autoHideBounds.y, 14);
  assert.equal(pinnedBounds.y, 46);
  assert.equal(autoHideBounds.x + autoHideBounds.width <= pane.rect.x + pane.rect.width, true);
  assert.equal(pinnedBounds.x + pinnedBounds.width <= pane.rect.x + pane.rect.width, true);
});

test('DownloadManager tracks will-download lifecycle, pause/resume/cancel, open, reveal, and clear', async () => {
  const fakeSession = new EventEmitter();
  const openedPaths: string[] = [];
  const revealedPaths: string[] = [];
  const emitted: Array<Array<{ id: string; state: string; receivedBytes: number }>> = [];
  let nowMs = 1_000_000;

  const manager = new downloadsMod.DownloadManager({
    session: fakeSession as unknown as DownloadManagerModule.DownloadSessionLike,
    shell: {
      openPath: async (p) => {
        openedPaths.push(p);
        return '';
      },
      showItemInFolder: (p) => {
        revealedPaths.push(p);
      },
    },
    throttleMs: 0,
    now: () => nowMs,
    onChange: (items) => {
      emitted.push(items.map((i) => ({ id: i.id, state: i.state, receivedBytes: i.receivedBytes })));
    },
  });

  const itemEmitter = new EventEmitter();
  let received = 0;
  let paused = false;
  let cancelled = false;
  const fakeItem: DownloadManagerModule.DownloadItemLike = {
    getFilename: () => 'tilde-release.dmg',
    getURL: () => 'https://example.com/tilde-release.dmg',
    getSavePath: () => '/Users/test/Downloads/tilde-release.dmg',
    getReceivedBytes: () => received,
    getTotalBytes: () => 10_000,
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
    on: (ev, fn) => {
      itemEmitter.on(ev, fn);
    },
    once: (ev, fn) => {
      itemEmitter.once(ev, fn);
    },
  };

  fakeSession.emit('will-download', {}, fakeItem, {});
  assert.equal(manager.getSnapshots().length, 1);
  const dlId = manager.getSnapshots()[0]!.id;
  assert.equal(manager.getSnapshots()[0]!.state, 'in_progress');

  // Progress update calculates speed.
  nowMs += 500;
  received = 5_000;
  itemEmitter.emit('updated', {}, 'progressing');
  assert.equal(manager.getSnapshots()[0]!.receivedBytes, 5_000);
  assert.equal(manager.getSnapshots()[0]!.speedBytesPerSec, 10_000);

  // Pause & resume.
  assert.equal(manager.pause(dlId), true);
  assert.equal(manager.getSnapshots()[0]!.state, 'paused');
  assert.equal(manager.resume(dlId), true);
  assert.equal(manager.getSnapshots()[0]!.state, 'in_progress');

  // Completion -> open & reveal & clearCompleted.
  nowMs += 500;
  received = 10_000;
  itemEmitter.emit('done', {}, 'completed');
  assert.equal(manager.getSnapshots()[0]!.state, 'completed');
  assert.equal(await manager.open(dlId), true);
  assert.equal(manager.reveal(dlId), true);
  assert.deepEqual(openedPaths, ['/Users/test/Downloads/tilde-release.dmg']);
  assert.deepEqual(revealedPaths, ['/Users/test/Downloads/tilde-release.dmg']);

  assert.equal(manager.clearCompleted(), 1);
  assert.equal(manager.getSnapshots().length, 0);
  assert.ok(emitted.length >= 5);

  manager.dispose();
  assert.equal(fakeSession.listenerCount('will-download'), 0);
});

test('IPC_CHANNELS daily-driver shell and command channels stay in sync with sandboxed preloads', () => {
  const shellPreloadSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/preload/shell-preload.ts'),
    'utf8',
  );
  const commandPreloadSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/preload/command-preload.ts'),
    'utf8',
  );

  for (const [key, channel] of Object.entries(contractMod.IPC_CHANNELS.shell)) {
    assert.ok(
      shellPreloadSrc.includes(`'${channel}'`),
      `shell-preload.ts missing IPC channel for shell.${key} (${channel})`,
    );
  }
  for (const [key, channel] of Object.entries(contractMod.IPC_CHANNELS.command)) {
    assert.ok(
      commandPreloadSrc.includes(`'${channel}'`),
      `command-preload.ts missing IPC channel for command.${key} (${channel})`,
    );
  }
});
