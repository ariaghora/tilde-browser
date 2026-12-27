import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import type * as WindowRegistryMod from '../src/main/window-registry';
import type * as SwipeGestureMod from '../src/main/swipe-gesture';
import type * as WorkspaceStoreMod from '../src/main/storage/workspace-store';
import type * as TilingControllerMod from '../src/main/tiling-core-controller';
import type * as WindowGlassMod from '../src/main/window-glass';
import type * as BrowsingHelpersMod from '../src/main/browsing-helpers';

const require = createRequire(import.meta.url);
const registryMod = require('../dist/main/window-registry.js') as typeof WindowRegistryMod;
const swipeMod = require('../dist/main/swipe-gesture.js') as typeof SwipeGestureMod;
const storeMod = require('../dist/main/storage/workspace-store.js') as typeof WorkspaceStoreMod;
const controllerMod = require('../dist/main/tiling-core-controller.js') as typeof TilingControllerMod;
const windowGlassMod = require('../dist/main/window-glass.js') as typeof WindowGlassMod;
const browsingHelpersMod = require('../dist/main/browsing-helpers.js') as typeof BrowsingHelpersMod;

const {
  WindowRegistry,
  computeCascadedWindowBounds,
  computeDetachedWindowBounds,
  shouldDetachAtScreenPoint,
  WINDOW_DETACH_MARGIN_PX,
} = registryMod;

const {
  SwipeGestureRecognizer,
  SWIPE_DEADZONE_PX,
  SWIPE_COMMIT_THRESHOLD_PX,
  SWIPE_COOLDOWN_MS,
  VISUAL_ZOOM_SWIPE_SUPPRESS_SCALE,
  isVisualViewportZoomed,
  swipeIndicatorBoundsFor,
  planMacSpacesBehavior,
  applyMacSpacesBehavior,
} = swipeMod;

const {
  WEB_PANE_VISUAL_ZOOM_MIN,
  WEB_PANE_VISUAL_ZOOM_MAX,
  LOCKED_VISUAL_ZOOM_MIN,
  LOCKED_VISUAL_ZOOM_MAX,
  resolveVisualZoomLevelLimits,
  applyPaneVisualZoomLimits,
  resetPaneVisualZoom,
} = browsingHelpersMod;

const { WorkspaceStore } = storeMod;
const {
  createTilingCoreWorkspaceController,
  createWorkspaceStateFromTabTransfer,
  createWorkspaceStateFromPaneTransfer,
} = controllerMod;

const {
  createTrafficLightState,
  resetTrafficLightState,
  syncWindowTrafficLights,
  applyWindowGlass,
} = windowGlassMod;

interface FakeSender {
  id: string;
}

interface FakeWindow extends WindowRegistryMod.RegistrableWindow<FakeSender> {
  destroyed: boolean;
  visible: boolean;
  bounds: { x: number; y: number; width: number; height: number };
  shellSenders: Set<FakeSender>;
  overlaySender: FakeSender;
  commandSender: FakeSender;
  swipeSender: FakeSender;
  paneSenders: Map<FakeSender, string>;
}

function makeFakeWindow(
  windowId: number,
  bounds: { x: number; y: number; width: number; height: number },
  profileId = 'default',
): FakeWindow {
  const chrome: FakeSender = { id: `win-${windowId}:chrome` };
  const overlay: FakeSender = { id: `win-${windowId}:overlay` };
  const command: FakeSender = { id: `win-${windowId}:command` };
  const swipe: FakeSender = { id: `win-${windowId}:swipe` };
  const pane1: FakeSender = { id: `win-${windowId}:pane-1` };
  const shellSenders = new Set<FakeSender>([chrome, swipe]);
  const paneSenders = new Map<FakeSender, string>([[pane1, 'pane-1']]);

  return {
    windowId,
    profileId,
    destroyed: false,
    visible: true,
    bounds,
    shellSenders,
    overlaySender: overlay,
    commandSender: command,
    swipeSender: swipe,
    paneSenders,
    isDestroyed() {
      return this.destroyed;
    },
    isVisible() {
      return this.visible;
    },
    getWindowBounds() {
      return { ...this.bounds };
    },
    getContentBounds() {
      return { ...this.bounds };
    },
    isShellSender(sender: FakeSender) {
      return this.shellSenders.has(sender);
    },
    isOverlaySender(sender: FakeSender) {
      return sender === this.overlaySender;
    },
    isCommandBarSender(sender: FakeSender) {
      return sender === this.commandSender;
    },
    isSwipeIndicatorSender(sender: FakeSender) {
      return sender === this.swipeSender;
    },
    getPaneIdForSender(sender: FakeSender) {
      return this.paneSenders.get(sender) ?? null;
    },
  };
}

test('WindowRegistry routes IPC senders to their exact owning window and rejects untrusted senders', () => {
  const registry = new WindowRegistry<FakeWindow, FakeSender>();
  const win1 = makeFakeWindow(1, { x: 0, y: 0, width: 1200, height: 800 });
  const win2 = makeFakeWindow(2, { x: 400, y: 100, width: 1200, height: 800 });
  const untrusted: FakeSender = { id: 'evil-web-sender' };

  registry.register(win1);
  registry.register(win2);

  assert.equal(registry.size, 2);
  assert.equal(registry.getFocusedWindow(), win2);

  const [win1Chrome] = [...win1.shellSenders];
  const [win2Chrome] = [...win2.shellSenders];
  const [win1Pane] = [...win1.paneSenders.keys()];
  const [win2Pane] = [...win2.paneSenders.keys()];

  assert.equal(registry.resolveShellWindow(win1Chrome!), win1);
  assert.equal(registry.resolveShellWindow(win2Chrome!), win2);
  assert.equal(registry.resolveShellWindow(win1Pane!), null);
  assert.equal(registry.resolveShellWindow(untrusted), null);

  assert.equal(registry.resolveOverlayWindow(win1.overlaySender), win1);
  assert.equal(registry.resolveOverlayWindow(win2.overlaySender), win2);
  assert.equal(registry.resolveOverlayWindow(win1Chrome!), null);

  assert.equal(registry.resolveCommandBarWindow(win1.commandSender), win1);
  assert.equal(registry.resolveCommandBarWindow(win2.commandSender), win2);

  assert.deepEqual(registry.resolvePaneForSender(win1Pane!), { window: win1, paneId: 'pane-1' });
  assert.deepEqual(registry.resolvePaneForSender(win2Pane!), { window: win2, paneId: 'pane-1' });
  assert.equal(registry.resolvePaneForSender(untrusted), null);

  // Focus promotion updates topmost hit-test order on overlapping region.
  assert.equal(registry.findWindowAtScreenPoint({ x: 500, y: 200 }), win2);
  registry.setFocused(win1);
  assert.equal(registry.getFocusedWindow(), win1);
  assert.equal(registry.findWindowAtScreenPoint({ x: 500, y: 200 }), win1);
  assert.equal(registry.findWindowAtScreenPoint({ x: 500, y: 200 }, win1.windowId), win2);

  registry.unregister(win1);
  assert.equal(registry.size, 1);
  assert.equal(registry.getFocusedWindow(), win2);
});

test('Multi-window bounds cascade, detach threshold, and detached bounds clamping work cleanly', () => {
  const workArea = { x: 0, y: 25, width: 1920, height: 1055 };
  const cascaded = computeCascadedWindowBounds(
    { x: 100, y: 80, width: 1200, height: 800 },
    workArea,
  );
  assert.deepEqual(cascaded, { x: 128, y: 108, width: 1200, height: 800 });

  const sourceBounds = { x: 100, y: 100, width: 1000, height: 700 };
  assert.equal(shouldDetachAtScreenPoint({ x: 500, y: 400 }, sourceBounds), false);
  assert.equal(
    shouldDetachAtScreenPoint({ x: 100 - WINDOW_DETACH_MARGIN_PX, y: 400 }, sourceBounds),
    false,
  );
  assert.equal(
    shouldDetachAtScreenPoint({ x: 100 - WINDOW_DETACH_MARGIN_PX - 1, y: 400 }, sourceBounds),
    true,
  );

  const detached = computeDetachedWindowBounds(
    { x: 1850, y: 950 },
    { width: 1200, height: 800 },
    workArea,
  );
  assert.ok(detached.x + detached.width <= workArea.x + workArea.width);
  assert.ok(detached.y + detached.height <= workArea.y + workArea.height);
});

test('WorkspaceStore persists and restores multi-window arrays while remaining v1 backwards-compatible', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tilde-multiwin-store-'));
  try {
    const store = new WorkspaceStore({ dataDir: dir, autoBindBeforeQuit: false });

    const c1 = createTilingCoreWorkspaceController({ initialUrl: 'https://example.com/win1' });
    c1.setTabBarMode('top');
    const c2 = createTilingCoreWorkspaceController({ initialUrl: 'https://example.com/win2' });
    const initialC2Tabs = c2.getSnapshot().tabs.length;
    c2.setTabBarMode('side');
    c2.createTab({ url: 'https://example.com/win2-tab2' });

    const saved = store.saveWindowsNow([
      {
        state: c1.getWorkspaceState!(),
        extras: { windowBounds: { x: 50, y: 60, width: 1200, height: 800 }, paneHeaderAutoHide: true },
      },
      {
        state: c2.getWorkspaceState!(),
        extras: { windowBounds: { x: 200, y: 120, width: 1400, height: 900 }, paneHeaderAutoHide: false },
      },
    ]);
    assert.equal(saved, true);

    const restored = store.loadWindows();
    assert.equal(restored.length, 2);
    assert.equal(restored[0]!.state.tabBarMode, 'top');
    assert.deepEqual(restored[0]!.windowBounds, { x: 50, y: 60, width: 1200, height: 800 });
    assert.equal(restored[0]!.paneHeaderAutoHide, true);

    assert.equal(restored[1]!.state.tabBarMode, 'side');
    assert.equal(restored[1]!.state.tabs.length, initialC2Tabs + 1);
    assert.deepEqual(restored[1]!.windowBounds, { x: 200, y: 120, width: 1400, height: 900 });
    assert.equal(restored[1]!.paneHeaderAutoHide, false);

    // Single-window `load()` returns the primary window cleanly.
    const primary = store.load();
    assert.ok(primary);
    assert.equal(primary.state.tabBarMode, 'top');

    store.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Cross-window tab and pane transfers preserve split layouts without ID collisions', () => {
  const source = createTilingCoreWorkspaceController({ initialUrl: 'https://alpha.example/' });
  const tab1Id = source.getSnapshot().activeTabId;
  const initialTabCount = source.getSnapshot().tabs.length;
  const initialPaneCount = source.getSnapshot().panes.length;
  const pane1Id = source.getSnapshot().activePaneId;
  const splitPaneId = source.splitPane(pane1Id, 'right', 'https://beta.example/');
  assert.ok(splitPaneId);
  source.createTab({ url: 'https://gamma.example/' });

  const tabPayload = source.exportTabTransfer!(tab1Id);
  assert.ok(tabPayload);
  assert.equal(Object.keys(tabPayload.panes).length, initialPaneCount + 1);

  // Import into a target window and verify zero ID collisions with existing tabs or panes.
  const target = createTilingCoreWorkspaceController({ initialUrl: 'https://target.example/' });
  const targetBeforeTabIds = new Set(target.getSnapshot().tabs.map((t) => t.id));
  const importedTabId = target.importTabTransfer!(tabPayload);
  assert.ok(importedTabId);
  assert.equal(targetBeforeTabIds.has(importedTabId), false);
  const targetSnap = target.getSnapshot();
  assert.equal(targetSnap.activeTabId, importedTabId);
  assert.equal(targetSnap.panes.length, initialPaneCount + 1);
  const targetUrls = new Set(targetSnap.panes.map((p) => p.url));
  assert.equal(targetUrls.has('https://alpha.example/'), true);
  assert.equal(targetUrls.has('https://beta.example/'), true);

  // Removing transferred tab leaves source with remaining tab (`emptyWindow === false`).
  const removed = source.removeTabForTransfer!(tab1Id);
  assert.deepEqual(removed, { removed: true, emptyWindow: false });
  assert.equal(source.getSnapshot().tabs.length, initialTabCount);

  // Detaching into a standalone WorkspaceState produces a clean self-contained window.
  const detachedState = createWorkspaceStateFromTabTransfer(tabPayload, { tabBarMode: 'top' });
  assert.equal(detachedState.tabs.length, 1);
  assert.equal(Object.keys(detachedState.panes).length, initialPaneCount + 1);
  assert.equal(detachedState.tabBarMode, 'top');

  // Pane transfer into target window via external drop preview + commit.
  const panePayload = source.exportPaneTransfer!(source.getSnapshot().activePaneId);
  assert.ok(panePayload);
  const detachedPaneState = createWorkspaceStateFromPaneTransfer(panePayload);
  assert.equal(Object.keys(detachedPaneState.panes).length, 1);
  const droppedPaneId = target.commitExternalPaneDrop!(panePayload, 900, 450, false);
  assert.ok(droppedPaneId);
  assert.ok(target.getAllPaneIds().includes(droppedPaneId));
});

test('macOS Spaces planner keeps overlays/popovers on active Space and handles full-screen cleanly', () => {
  const windowedOverlay = planMacSpacesBehavior(false, 'overlay');
  assert.equal(windowedOverlay.visibleOnAllWorkspaces, false);
  assert.equal(windowedOverlay.alwaysOnTop, false);

  const fsOverlay = planMacSpacesBehavior(true, 'overlay');
  assert.equal(fsOverlay.visibleOnAllWorkspaces, true);
  assert.equal(fsOverlay.visibleOnFullScreen, true);
  assert.equal(fsOverlay.skipTransformProcessType, true);
  assert.equal(fsOverlay.alwaysOnTop, true);
  assert.equal(fsOverlay.alwaysOnTopLevel, 'floating');

  const fsPopup = planMacSpacesBehavior(true, 'popup');
  assert.equal(fsPopup.alwaysOnTopLevel, 'pop-up-menu');

  const calls: string[] = [];
  const mockWin = {
    isDestroyed: () => false,
    setVisibleOnAllWorkspaces(visible: boolean, opts?: { visibleOnFullScreen?: boolean }) {
      calls.push(`spaces:${visible}:${Boolean(opts?.visibleOnFullScreen)}`);
    },
    setAlwaysOnTop(flag: boolean, level?: string) {
      calls.push(`top:${flag}:${level}`);
    },
  };
  applyMacSpacesBehavior(mockWin, true, 'popup', 'darwin');
  applyMacSpacesBehavior(mockWin, false, 'popup', 'darwin');
  assert.deepEqual(calls, [
    'spaces:true:true',
    'top:true:pop-up-menu',
    'spaces:false:false',
    'top:false:normal',
  ]);
  // No-op on non-macOS platforms.
  assert.equal(applyMacSpacesBehavior(mockWin, true, 'overlay', 'linux'), null);
});

test('SwipeGestureRecognizer tracks horizontal overscroll, respects scroll containers, commits on release, and suppresses inertia', () => {
  const rec = new SwipeGestureRecognizer();
  let t = 1000;

  // 1. Ignored when canGoBack is false.
  assert.deepEqual(
    rec.onWheel({
      deltaX: -40,
      deltaY: 0,
      canGoBack: false,
      canGoForward: false,
      canScrollLeft: false,
      canScrollRight: false,
      now: t,
    }),
    { action: 'none' },
  );

  // 2. Ignored when page element can still scroll horizontally left.
  assert.deepEqual(
    rec.onWheel({
      deltaX: -40,
      deltaY: 0,
      canGoBack: true,
      canGoForward: false,
      canScrollLeft: true,
      canScrollRight: false,
      now: t,
    }),
    { action: 'none' },
  );

  // 3. Ignored for pinch-zoom (ctrlKey) or vertical scroll.
  assert.deepEqual(
    rec.onWheel({
      deltaX: -50,
      deltaY: 0,
      canGoBack: true,
      canGoForward: false,
      canScrollLeft: false,
      canScrollRight: false,
      ctrlKey: true,
      now: t,
    }),
    { action: 'none' },
  );
  assert.deepEqual(
    rec.onWheel({
      deltaX: -10,
      deltaY: 30,
      canGoBack: true,
      canGoForward: false,
      canScrollLeft: false,
      canScrollRight: false,
      now: t,
    }),
    { action: 'none' },
  );

  // 4. Two-finger right swipe (deltaX < 0) ramps progress past deadzone -> ready -> commit on touch end.
  rec.onScrollTouchBegin();
  const underDeadzone = rec.onWheel({
    deltaX: -(SWIPE_DEADZONE_PX - 4),
    deltaY: 0,
    canGoBack: true,
    canGoForward: false,
    canScrollLeft: false,
    canScrollRight: false,
    now: (t += 16),
  });
  assert.equal(underDeadzone.action, 'none');

  const mid = rec.onWheel({
    deltaX: -40,
    deltaY: 2,
    canGoBack: true,
    canGoForward: false,
    canScrollLeft: false,
    canScrollRight: false,
    now: (t += 16),
  });
  assert.equal(mid.action, 'update');
  if (mid.action === 'update') {
    assert.equal(mid.direction, 'back');
    assert.equal(mid.ready, false);
    assert.ok(mid.progress > 0 && mid.progress < 1);
  }

  const pastThreshold = rec.onWheel({
    deltaX: -SWIPE_COMMIT_THRESHOLD_PX,
    deltaY: 0,
    canGoBack: true,
    canGoForward: false,
    canScrollLeft: false,
    canScrollRight: false,
    now: (t += 16),
  });
  assert.equal(pastThreshold.action, 'update');
  if (pastThreshold.action === 'update') {
    assert.equal(pastThreshold.ready, true);
    assert.ok(pastThreshold.progress >= 1);
  }

  const committed = rec.onScrollTouchEnd((t += 16));
  assert.deepEqual(committed, { action: 'commit', direction: 'back' });

  // 5. Post-lift inertia tail is suppressed both by suppressUntilNextTouch and cooldown.
  const inertia = rec.onWheel({
    deltaX: -80,
    deltaY: 0,
    canGoBack: true,
    canGoForward: false,
    canScrollLeft: false,
    canScrollRight: false,
    now: (t += 16),
  });
  assert.deepEqual(inertia, { action: 'none' });

  // 6. Forward swipe (deltaX > 0) after cooldown cancels cleanly if released before threshold.
  t += SWIPE_COOLDOWN_MS + 20;
  rec.onScrollTouchBegin();
  const fwdMid = rec.onWheel({
    deltaX: 45,
    deltaY: 0,
    canGoBack: false,
    canGoForward: true,
    canScrollLeft: false,
    canScrollRight: false,
    now: t,
  });
  assert.equal(fwdMid.action, 'update');
  if (fwdMid.action === 'update') {
    assert.equal(fwdMid.direction, 'forward');
    assert.equal(fwdMid.ready, false);
  }
  const cancelled = rec.onScrollTouchEnd((t += 16));
  assert.deepEqual(cancelled, { action: 'cancel', direction: 'forward' });

  // 7. Edge-chevron overlay bounds pin cleanly to left ('back') or right ('forward') edge.
  const paneRect = { x: 100, y: 50, width: 600, height: 400 };
  const backBounds = swipeIndicatorBoundsFor(paneRect, 'back');
  assert.equal(backBounds.x, 100);
  assert.equal(backBounds.y, 50 + (400 - backBounds.height) / 2);
  const fwdBounds = swipeIndicatorBoundsFor(paneRect, 'forward');
  assert.equal(fwdBounds.x + fwdBounds.width, 700);
  assert.equal(fwdBounds.y, backBounds.y);
});

test('Native traffic lights hide in hidden tab-bar mode, show+position in top/side, skip resize churn, and restore after fullscreen', () => {
  const calls: string[] = [];
  const mockWin = {
    isDestroyed: () => false,
    setWindowButtonVisibility(visible: boolean) {
      calls.push(`vis:${visible}`);
    },
    setWindowButtonPosition(pos: { x: number; y: number } | null) {
      calls.push(`pos:${pos ? `${pos.x},${pos.y}` : 'null'}`);
    },
  };

  // 1. Hidden mode hides native traffic lights and leaves position null without calling setWindowButtonPosition.
  let state = createTrafficLightState();
  state = syncWindowTrafficLights(mockWin, 'hidden', state, {
    isFullScreen: false,
    platform: 'darwin',
  });
  assert.deepEqual(calls, ['vis:false']);
  assert.deepEqual(state, { mode: 'hidden', visible: false, position: null });

  // 2. Redundant syncs in hidden mode (e.g. window resize) make zero native calls.
  calls.length = 0;
  state = syncWindowTrafficLights(mockWin, 'hidden', state, {
    isFullScreen: false,
    platform: 'darwin',
  });
  assert.deepEqual(calls, []);

  // 3. Switching to top mode shows traffic lights first, then applies top-bar position.
  state = syncWindowTrafficLights(mockWin, 'top', state, {
    isFullScreen: false,
    platform: 'darwin',
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0], 'vis:true');
  assert.ok(calls[1]!.startsWith('pos:'));
  assert.equal(state.mode, 'top');
  assert.equal(state.visible, true);
  assert.ok(state.position !== null);

  // 4. Redundant syncs in top mode (resize) make zero native calls.
  calls.length = 0;
  state = syncWindowTrafficLights(mockWin, 'top', state, {
    isFullScreen: false,
    platform: 'darwin',
  });
  assert.deepEqual(calls, []);

  // 5. Switching to side mode shows traffic lights and applies side-bar position.
  state = syncWindowTrafficLights(mockWin, 'side', state, {
    isFullScreen: false,
    platform: 'darwin',
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0], 'vis:true');
  assert.ok(calls[1]!.startsWith('pos:'));
  assert.equal(state.mode, 'side');
  assert.equal(state.visible, true);
  assert.ok(state.position !== null);

  // 6. Switching back to hidden mode hides traffic lights and clears position to null.
  calls.length = 0;
  state = syncWindowTrafficLights(mockWin, 'hidden', state, {
    isFullScreen: false,
    platform: 'darwin',
  });
  assert.deepEqual(calls, ['vis:false']);
  assert.deepEqual(state, { mode: 'hidden', visible: false, position: null });

  // 7. Entering native or HTML5 fullscreen resets cached state without touching native buttons;
  //    exiting fullscreen restores exact visibility for hidden or top mode.
  calls.length = 0;
  state = syncWindowTrafficLights(mockWin, 'hidden', state, {
    isFullScreen: true,
    platform: 'darwin',
  });
  assert.deepEqual(calls, []);
  assert.deepEqual(state, resetTrafficLightState());

  state = syncWindowTrafficLights(mockWin, 'hidden', state, {
    isFullScreen: false,
    platform: 'darwin',
  });
  assert.deepEqual(calls, ['vis:false']);
  assert.deepEqual(state, { mode: 'hidden', visible: false, position: null });

  // Fullscreen exit back into top mode restores visible traffic lights + origin.
  calls.length = 0;
  state = resetTrafficLightState();
  state = syncWindowTrafficLights(mockWin, 'top', state, {
    isFullScreen: false,
    platform: 'darwin',
  });
  assert.equal(calls[0], 'vis:true');
  assert.ok(calls[1]!.startsWith('pos:'));
  assert.equal(state.visible, true);
  assert.ok(state.position !== null);

  // 8. Non-macOS platform and missing APIs are guarded cleanly without throwing.
  calls.length = 0;
  const linuxState = syncWindowTrafficLights(mockWin, 'hidden', createTrafficLightState(), {
    isFullScreen: false,
    platform: 'linux',
  });
  assert.deepEqual(calls, []);
  assert.deepEqual(linuxState, { mode: 'hidden', visible: null, position: null });

  const warnings: string[] = [];
  const stubWin = { isDestroyed: () => false };
  const stubHidden = syncWindowTrafficLights(stubWin, 'hidden', createTrafficLightState(), {
    isFullScreen: false,
    platform: 'darwin',
    onWarn: (msg) => warnings.push(msg),
  });
  assert.deepEqual(stubHidden, { mode: 'hidden', visible: null, position: null });
  assert.equal(warnings.length, 1);

  // 9. Initial window glass setup respects showTrafficLights=false for hidden-mode launches.
  if (process.platform === 'darwin') {
    calls.length = 0;
    applyWindowGlass(
      mockWin as unknown as Electron.BaseWindow,
      { backend: 'vibrancy', windowOptions: {}, liquidGlass: null },
      () => undefined,
      { showTrafficLights: false },
    );
    assert.deepEqual(calls, ['vis:false']);
  }
});

test('WindowRegistry enforces strict profile filtering for window lookups and cross-window drag hit-testing', () => {
  const registry = new WindowRegistry<FakeWindow, FakeSender>();
  const personalA = makeFakeWindow(10, { x: 0, y: 0, width: 1000, height: 700 }, 'default');
  const personalB = makeFakeWindow(11, { x: 200, y: 100, width: 1000, height: 700 }, 'default');
  const workA = makeFakeWindow(12, { x: 200, y: 100, width: 1000, height: 700 }, 'work');

  registry.register(personalA);
  registry.register(personalB);
  registry.register(workA);

  assert.deepEqual(
    registry.getWindowsByProfile('default').map((w) => w.windowId),
    [11, 10],
  );
  assert.deepEqual(
    registry.getWindowsByProfile('work').map((w) => w.windowId),
    [12],
  );
  assert.equal(registry.getFocusedWindowForProfile('default'), personalB);
  assert.equal(registry.getFocusedWindowForProfile('work'), workA);
  assert.equal(registry.getFocusedWindowForProfile('missing'), null);

  // When workA sits on top of personalB at (300, 200):
  // - A 'default' drag must NOT drop into workA AND must NOT drop through workA into hidden personalB.
  assert.equal(registry.findWindowAtScreenPoint({ x: 300, y: 200 }, personalA.windowId, 'default'), null);
  // - A 'work' drag from outside sees workA as a valid same-profile target.
  assert.equal(registry.findWindowAtScreenPoint({ x: 300, y: 200 }, personalA.windowId, 'work'), workA);

  // Promote personalB above workA: now a 'default' drag from personalA hits personalB cleanly.
  registry.setFocused(personalB);
  assert.equal(
    registry.findWindowAtScreenPoint({ x: 300, y: 200 }, personalA.windowId, 'default'),
    personalB,
  );
  // And a 'work' drag cannot drop into personalB.
  assert.equal(
    registry.findWindowAtScreenPoint({ x: 300, y: 200 }, workA.windowId, 'work'),
    null,
  );
});

test('Visual pinch-to-zoom limits enable (1, 5) on live web panes, lock DevTools/shell to (1, 1), and reset visual scale cleanly', async () => {
  assert.equal(WEB_PANE_VISUAL_ZOOM_MIN, 1);
  assert.equal(WEB_PANE_VISUAL_ZOOM_MAX, 5);
  assert.equal(LOCKED_VISUAL_ZOOM_MIN, 1);
  assert.equal(LOCKED_VISUAL_ZOOM_MAX, 1);

  assert.deepEqual(resolveVisualZoomLevelLimits(false), { min: 1, max: 5 });
  assert.deepEqual(resolveVisualZoomLevelLimits(true), { min: 1, max: 1 });

  const webCalls: Array<[number, number]> = [];
  const webWc = {
    isDestroyed: () => false,
    setVisualZoomLevelLimits(min: number, max: number) {
      webCalls.push([min, max]);
      return Promise.resolve();
    },
  };
  assert.deepEqual(applyPaneVisualZoomLimits(webWc, false), { min: 1, max: 5 });
  assert.deepEqual(webCalls, [[1, 5]]);

  // DevTools / shell chrome is strictly locked to (1, 1).
  const lockedCalls: Array<[number, number]> = [];
  const lockedWc = {
    isDestroyed: () => false,
    setVisualZoomLevelLimits(min: number, max: number) {
      lockedCalls.push([min, max]);
      return Promise.resolve();
    },
  };
  assert.deepEqual(applyPaneVisualZoomLimits(lockedWc, true), { min: 1, max: 1 });
  assert.deepEqual(lockedCalls, [[1, 1]]);

  // Destroyed WebContents is a safe no-op.
  const destroyedCalls: Array<[number, number]> = [];
  const destroyedWc = {
    isDestroyed: () => true,
    setVisualZoomLevelLimits(min: number, max: number) {
      destroyedCalls.push([min, max]);
      return Promise.resolve();
    },
  };
  applyPaneVisualZoomLimits(destroyedWc, false);
  resetPaneVisualZoom(destroyedWc, false);
  assert.deepEqual(destroyedCalls, []);

  // Pre-navigation / disposed-frame Promise rejections are swallowed without unhandled rejection.
  const rejectingWc = {
    isDestroyed: () => false,
    setVisualZoomLevelLimits() {
      return Promise.reject(new Error('Render frame was disposed before WebFrameMain could be accessed'));
    },
  };
  assert.deepEqual(applyPaneVisualZoomLimits(rejectingWc, false), { min: 1, max: 5 });

  // resetPaneVisualZoom clamps a web pane to (1, 1) and then restores (1, 5).
  webCalls.length = 0;
  resetPaneVisualZoom(webWc, false);
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(webCalls, [
    [1, 1],
    [1, 5],
  ]);

  // resetPaneVisualZoom keeps DevTools/shell locked at (1, 1).
  lockedCalls.length = 0;
  resetPaneVisualZoom(lockedWc, true);
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(lockedCalls, [[1, 1]]);
});

test('SwipeGestureRecognizer suppresses horizontal back/forward navigation while visually pinched in or panned', () => {
  assert.equal(VISUAL_ZOOM_SWIPE_SUPPRESS_SCALE, 1.01);
  assert.equal(isVisualViewportZoomed(undefined), false);
  assert.equal(isVisualViewportZoomed(1), false);
  assert.equal(isVisualViewportZoomed(1.01), false);
  assert.equal(isVisualViewportZoomed(1.02), true);
  assert.equal(isVisualViewportZoomed(2.5), true);

  const rec = new SwipeGestureRecognizer();
  let t = 5000;
  rec.onScrollTouchBegin();

  // 1. Visually zoomed page (visualViewportScale > 1.01) suppresses horizontal back swipe even with large deltaX.
  for (let i = 0; i < 4; i += 1) {
    const res = rec.onWheel({
      deltaX: -60,
      deltaY: 0,
      canGoBack: true,
      canGoForward: true,
      canScrollLeft: false,
      canScrollRight: false,
      visualViewportScale: 1.5,
      now: (t += 16),
    });
    assert.deepEqual(res, { action: 'none' });
  }
  assert.deepEqual(rec.onScrollTouchEnd((t += 16)), { action: 'none' });

  // 2. Horizontal pan offset (visualViewportOffsetLeft > 1) suppresses back swipe.
  rec.onScrollTouchBegin();
  assert.deepEqual(
    rec.onWheel({
      deltaX: -60,
      deltaY: 0,
      canGoBack: true,
      canGoForward: false,
      canScrollLeft: false,
      canScrollRight: false,
      visualViewportScale: 1.0,
      visualViewportOffsetLeft: 48,
      now: (t += 16),
    }),
    { action: 'none' },
  );
  rec.onScrollTouchEnd((t += 16));

  // 3. Pinching mid-swipe (ctrlKey OR visualViewportScale > 1.01) cancels an active swipe cleanly.
  rec.onScrollTouchBegin();
  const started = rec.onWheel({
    deltaX: -40,
    deltaY: 0,
    canGoBack: true,
    canGoForward: false,
    canScrollLeft: false,
    canScrollRight: false,
    visualViewportScale: 1.0,
    visualViewportOffsetLeft: 0,
    now: (t += 16),
  });
  assert.equal(started.action, 'update');

  const cancelledByPinchScale = rec.onWheel({
    deltaX: -40,
    deltaY: 0,
    canGoBack: true,
    canGoForward: false,
    canScrollLeft: false,
    canScrollRight: false,
    visualViewportScale: 1.25,
    now: (t += 16),
  });
  assert.deepEqual(cancelledByPinchScale, { action: 'cancel', direction: 'back' });
  rec.onScrollTouchEnd((t += 16));

  // 4. Unzoomed (scale = 1, offsetLeft = 0) still commits back swipe normally.
  rec.onScrollTouchBegin();
  const active = rec.onWheel({
    deltaX: -(SWIPE_COMMIT_THRESHOLD_PX + 20),
    deltaY: 0,
    canGoBack: true,
    canGoForward: false,
    canScrollLeft: false,
    canScrollRight: false,
    visualViewportScale: 1.0,
    visualViewportOffsetLeft: 0,
    now: (t += 16),
  });
  assert.equal(active.action, 'update');
  assert.deepEqual(rec.onScrollTouchEnd((t += 16)), { action: 'commit', direction: 'back' });
});
