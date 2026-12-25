/**
 * `--smoke-check` diagnostic run.
 *
 * Boots the real MainWindow stack hidden (BaseWindow + chrome WebContentsView +
 * pane WebContentsViews + overlay child window), verifies the ECS Widevine CDM
 * with an EME request from a file:// page, prints a concise JSON report, and
 * returns whether the critical checks passed.
 */

import { app, BaseWindow, nativeImage, WebContentsView } from 'electron';
import type { WebContents } from 'electron';
import { unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readLiveComponentsStatus, type DrmStatus } from './drm';
import { createFallbackWorkspaceController } from './engine-adapter';
import { floatingChromeBoundsFor } from './floating-pane-chrome';
import { paneViewBoundsFor } from './pane-view-manager';
import { resolveDockIconPath, resolveUiEntryPath } from './paths';
import { createTilingCoreWorkspaceController } from './tiling-core-controller';
import { MainWindow, registerShellIpcHandlers, setActiveMainWindow } from './window-manager';
import type { CommandBarSnapshot, DragOverlaySnapshot, WorkspaceSnapshot } from '../shared/contract';

export interface SmokeCheckOptions {
  drmStatus: DrmStatus;
  preloadPath: string;
  overlayPreloadPath: string;
  commandPreloadPath?: string;
  panePreloadPath?: string;
}

interface EmeResult {
  supported: boolean;
  keySystem?: string;
  error?: string;
  reason?: string;
}

interface RendererDiagnosticsSnapshot {
  consoleErrors: string[];
  pageCrashes: string[];
  loadFailures: string[];
}

const EME_SCRIPT = `(async function () {
  if (typeof navigator.requestMediaKeySystemAccess !== 'function') {
    return { supported: false, reason: 'navigator.requestMediaKeySystemAccess unavailable' };
  }
  var configs = [{
    initDataTypes: ['cenc'],
    audioCapabilities: [{ contentType: 'audio/mp4; codecs="mp4a.40.2"' }],
    videoCapabilities: [{ contentType: 'video/mp4; codecs="avc1.42E01E"' }]
  }];
  try {
    var access = await navigator.requestMediaKeySystemAccess('com.widevine.alpha', configs);
    return { supported: true, keySystem: access.keySystem };
  } catch (err) {
    return { supported: false, error: String(err && err.name ? err.name + ': ' + err.message : err) };
  }
})()`;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs: number, stepMs = 100): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      if (predicate()) return true;
    } catch {
      // keep polling
    }
    await delay(stepMs);
  }
  return false;
}

async function waitForAsync(
  predicate: () => Promise<boolean>,
  timeoutMs: number,
  stepMs = 100,
): Promise<boolean> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      if (await predicate()) return true;
    } catch {
      // keep polling
    }
    await delay(stepMs);
  }
  return false;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

async function evaluate<T>(wc: WebContents, script: string): Promise<T> {
  return (await wc.executeJavaScript(script, true)) as T;
}

async function requestWidevine(wc: WebContents): Promise<EmeResult> {
  try {
    const result = await withTimeout(
      wc.executeJavaScript(EME_SCRIPT, true) as Promise<EmeResult>,
      12000,
      { supported: false, error: 'EME request timed out' },
    );
    return result ?? { supported: false, error: 'EME returned no result' };
  } catch (error) {
    return { supported: false, error: String(error) };
  }
}

async function waitForPaneWebContents(
  mainWindow: MainWindow,
  paneId: string,
  timeoutMs: number,
): Promise<WebContents | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const wc = mainWindow.paneViews.getWebContents(paneId);
    if (wc) return wc;
    await delay(50);
  }
  return null;
}

export async function runSmokeCheck(options: SmokeCheckOptions): Promise<boolean> {
  const log = (message: string): void => {
    console.log(`[tilde:smoke] ${message}`);
  };
  const notes: string[] = [];
  const drm = options.drmStatus;
  const liveComponentsStatus = readLiveComponentsStatus();

  let mainWindow: MainWindow | null = null;
  let baseWindowCreated = false;
  let webContentsViewCreated = false;
  let chromeBridgeExposed = false;
  let windowButtonPositionAvailable = false;
  let overlayCreated = false;
  let overlayIgnoreMouseEventsAvailable = false;
  let overlayBridgeExposed = false;
  let mainContentWidth = 0;
  let mainContentHeight = 0;
  let overlayWidth = 0;
  let overlayHeight = 0;

  let controllerKind = '';
  let controllerKindTilingCore = false;
  let builtShellPath: string | null = null;
  let builtOverlayPath: string | null = null;
  let builtCommandPath: string | null = null;
  let shellExpectedUrl = '';
  let overlayExpectedUrl = '';
  let commandExpectedUrl = '';
  let shellActualUrl = '';
  let overlayActualUrl = '';
  let commandActualUrl = '';
  let shellTitle = '';
  let overlayTitle = '';
  let commandTitle = '';
  let builtShellUiLoaded = false;
  let builtOverlayUiLoaded = false;
  let builtCommandUiLoaded = false;
  let shellReactRendered = false;
  let overlayReactRendered = false;
  let commandBridgeExposed = false;
  let commandReactRendered = false;
  let shellIpc: Record<string, unknown> = {};
  let ipcGetState = false;
  let ipcToggleTabBar = false;
  let ipcToggleTabBarOrientation = false;
  let ipcSplitPane = false;
  let ipcResizeGutter = false;
  let ipcDragOverlaySnapshot = false;
  let ipcDragCancelPreserves = false;
  let ipcDragCommitMutates = false;
  let paneViewsMountedDuringDrag = false;
  let overlayInputShieldToggles = false;
  let ipcFloatPaneUpdatesAndCollapses = false;
  let floatingPaneZOrderAboveTiled = false;
  let ipcMoveFloatingPane = false;
  let ipcResizeFloatingPane = false;
  let ipcFocusFloatingPanePromotesZOrder = false;
  let ipcDockFloatingPaneSettles = false;
  let commandBarOpensAboveAllViews = false;
  let commandBarQueryAndExecuteAction = false;
  let commandBarPaneJump = false;
  let commandBarCloseLeavesZeroStrayOverlays = false;
  let linkDragProgressiveActivation = false;
  let linkDragOverlayPillAndCancel = false;
  let linkDragSplitCreatesTargetUrl = false;
  let linkDragCenterNavigatesPane = false;
  let linkDragAltFloatCreatesFloatingPane = false;
  let linkDragTabBarOpensNewTab = false;
  let linkDragUnsafeUrlsRejected = false;
  let linkOptionClickSplitsAndFloats = false;
  let linkPanePreloadIsolated = false;
  let slice2Report: Record<string, unknown> = {};
  let linkDragReport: Record<string, unknown> = {};
  let trafficLightPositions: Array<{ mode: string; position: { x: number; y: number } | null }> = [];
  let dockIconPath: string | null = null;
  let dockIconLoaded = false;
  let dockIconSize: { width: number; height: number } | null = null;
  let shellDiagnostics: RendererDiagnosticsSnapshot = {
    consoleErrors: [],
    pageCrashes: [],
    loadFailures: [],
  };
  let overlayDiagnostics: RendererDiagnosticsSnapshot = {
    consoleErrors: [],
    pageCrashes: [],
    loadFailures: [],
  };
  let commandDiagnostics: RendererDiagnosticsSnapshot = {
    consoleErrors: [],
    pageCrashes: [],
    loadFailures: [],
  };

  let paneCapabilities: {
    borderRadiusSupported: boolean;
    borderRadiusApplied: boolean;
    borderRadiusRadius: number;
    setVisibleSupported: boolean;
    viewCount: number;
  } = {
    borderRadiusSupported: false,
    borderRadiusApplied: false,
    borderRadiusRadius: 0,
    setVisibleSupported: false,
    viewCount: 0,
  };
  let paneViewInsetApplied = false;
  let paneHeaderAutoHideDefault = false;
  let paneHeaderPinnedGeometry = false;
  let paneHeaderToggleRestores = false;
  let glassBackend = 'unknown';
  let emeResult: EmeResult = { supported: false, reason: 'not run' };
  let appliedUserAgent = '';
  let gpuFeatureStatus: Record<string, unknown> | null = null;

  const tempHtml = path.join(tmpdir(), `tilde-smoke-${process.pid}.html`);

  try {
    builtShellPath = resolveUiEntryPath('index.html');
    builtOverlayPath = resolveUiEntryPath('overlay.html');
    builtCommandPath = resolveUiEntryPath('command.html');
    if (builtShellPath) shellExpectedUrl = pathToFileURL(builtShellPath).href;
    if (builtOverlayPath) overlayExpectedUrl = pathToFileURL(builtOverlayPath).href;
    if (builtCommandPath) commandExpectedUrl = pathToFileURL(builtCommandPath).href;

    const iconCandidate = resolveDockIconPath();
    dockIconPath = iconCandidate;
    if (iconCandidate) {
      const image = nativeImage.createFromPath(iconCandidate);
      if (image && !image.isEmpty()) {
        dockIconLoaded = true;
        dockIconSize = image.getSize();
      }
    }
    if (!dockIconLoaded) {
      notes.push(`Dock icon could not be loaded (candidate: ${String(dockIconPath)}).`);
    }

    const controller = createTilingCoreWorkspaceController({ initialUrl: 'about:blank' });
    controllerKind = controller.kind;
    controllerKindTilingCore = controller.kind === '@tilde/tiling-core';
    // Keep smoke deterministic: avoid external network loads in the initial panes.
    for (const pane of controller.getSnapshot().panes) {
      controller.navigatePane(pane.id, 'about:blank');
    }

    mainWindow = new MainWindow({
      controller,
      preloadPath: options.preloadPath,
      overlayPreloadPath: options.overlayPreloadPath,
      commandPreloadPath: options.commandPreloadPath,
      panePreloadPath: options.panePreloadPath,
      userAgent: drm.userAgent,
      show: false,
      animateLayout: false,
      log,
    });
    setActiveMainWindow(mainWindow);
    registerShellIpcHandlers();
    glassBackend = mainWindow.glassBackend;

    const win = mainWindow.window;
    baseWindowCreated = win instanceof BaseWindow;
    const contentBounds = win.getContentBounds();
    mainContentWidth = contentBounds.width;
    mainContentHeight = contentBounds.height;
    webContentsViewCreated = mainWindow.chromeView instanceof WebContentsView;
    windowButtonPositionAvailable =
      typeof (win as unknown as { setWindowButtonPosition?: unknown }).setWindowButtonPosition === 'function';

    await withTimeout(mainWindow.chromeReady, 8000, undefined);
    const chromeWc = mainWindow.chromeView.webContents;
    await waitForAsync(async () => {
      const bridgeType = await evaluate<string>(chromeWc, 'typeof window.tilde');
      const islands = await evaluate<number>(
        chromeWc,
        "document.querySelectorAll('.pane-island').length",
      );
      return bridgeType === 'object' && islands > 0;
    }, 6000, 100);
    await delay(100);

    shellActualUrl = chromeWc.getURL();
    try {
      shellTitle = chromeWc.getTitle();
    } catch {
      shellTitle = '';
    }
    builtShellUiLoaded = Boolean(shellExpectedUrl && shellActualUrl === shellExpectedUrl);
    try {
      chromeBridgeExposed = (await evaluate<string>(chromeWc, 'typeof window.tilde')) === 'object';
      shellReactRendered = await evaluate<boolean>(
        chromeWc,
        "Boolean(document.querySelector('.app-root') && document.querySelectorAll('.pane-island').length > 0)",
      );
    } catch (error) {
      notes.push(`shell renderer check failed: ${String(error)}`);
    }

    paneCapabilities = mainWindow.paneViews.getCapabilities();
    const insetPaneViews = mainWindow.paneViews;
    const insetSnapshot = mainWindow.getPresentedSnapshot();
    paneViewInsetApplied =
      insetSnapshot.panes.length > 0 &&
      insetSnapshot.panes.every((pane) => {
        const applied = insetPaneViews.getAppliedBounds(pane.id);
        const expected = paneViewBoundsFor(pane);
        return (
          applied !== null &&
          applied.x === expected.x &&
          applied.y === expected.y &&
          applied.width === expected.width &&
          applied.height === expected.height
        );
      });
    notes.push(
      paneCapabilities.borderRadiusSupported && paneCapabilities.borderRadiusApplied
        ? `WebContentsView.setBorderRadius(${paneCapabilities.borderRadiusRadius}) supported and applied. Auto-hide titlebars: the page view fills the island interior and all four corners follow the 12 pt island frame. Pinned titlebars: the view begins below the 28 pt header and the chrome view paints the page colour behind its top corners.`
        : 'WebContentsView.setBorderRadius support could not be confirmed on this Electron build.',
    );

    // Pre-create the overlay child window so we can verify the real built
    // overlay UI document and its preload bridge before dragging.
    mainWindow.overlay.ensureWindow();
    await withTimeout(mainWindow.overlay.waitForReady(), 8000, undefined);
    const overlayWin = mainWindow.overlay.getWindow();
    const overlayWc = overlayWin ? overlayWin.webContents : null;
    if (overlayWin && overlayWc) {
      await waitForAsync(
        async () => (await evaluate<string>(overlayWc, 'typeof window.tildeOverlay')) === 'object',
        4000,
        100,
      );
      overlayActualUrl = overlayWc.getURL();
      try {
        overlayTitle = overlayWc.getTitle();
      } catch {
        overlayTitle = '';
      }
      builtOverlayUiLoaded = Boolean(overlayExpectedUrl && overlayActualUrl === overlayExpectedUrl);
      try {
        overlayBridgeExposed =
          (await evaluate<boolean>(
            overlayWc,
            "typeof window.tildeOverlay === 'object' && typeof window.tildeOverlay.updatePaneDrag === 'function' && typeof window.tildeOverlay.endPaneDrag === 'function'",
          )) === true;
        await evaluate<boolean>(
          overlayWc,
          "window.__tildeOverlayEvents = []; window.tildeOverlay.onDragStateChange(function(state){ window.__tildeOverlayEvents.push(state); }); true;",
        );
      } catch (error) {
        notes.push(`overlay bridge check failed: ${String(error)}`);
      }
    } else {
      notes.push('Overlay child BrowserWindow was not created.');
    }

    const captureTrafficLight = (mode: string): void => {
      trafficLightPositions.push({
        mode,
        position: mainWindow?.trafficLightPosition ?? null,
      });
    };
    captureTrafficLight('initial');

    const getShellState = async (): Promise<WorkspaceSnapshot> =>
      evaluate<WorkspaceSnapshot>(chromeWc, 'window.tilde.getState()');

    const initialSnapshot = await getShellState();
    captureTrafficLight('shell-getState');
    ipcGetState = Boolean(
      initialSnapshot &&
        typeof initialSnapshot.activeTabId === 'string' &&
        Array.isArray(initialSnapshot.panes) &&
        Array.isArray(initialSnapshot.gutters) &&
        Array.isArray(initialSnapshot.tabs),
    );

    // Pane titlebar modes: auto-hide (default) fills the island interior,
    // pinned starts the page view below the header.
    const paneViewsMatch = (
      snapshot: WorkspaceSnapshot,
      topInset: (pane: WorkspaceSnapshot['panes'][number]) => number,
    ): boolean =>
      snapshot.panes.length > 0 &&
      snapshot.panes.every((pane) => {
        const applied = mainWindow?.paneViews.getAppliedBounds(pane.id) ?? null;
        const top = topInset(pane);
        return (
          applied !== null &&
          applied.x === pane.rect.x + 1 &&
          applied.y === pane.rect.y + top &&
          applied.width === pane.rect.width - 2 &&
          applied.height === pane.rect.height - top - 1
        );
      });
    paneHeaderAutoHideDefault =
      initialSnapshot.paneHeaderAutoHide === true && paneViewsMatch(initialSnapshot, () => 1);
    await evaluate<void>(chromeWc, 'window.tilde.togglePaneHeaderAutoHide()');
    const pinnedSnapshot = await getShellState();
    paneHeaderPinnedGeometry =
      pinnedSnapshot.paneHeaderAutoHide === false &&
      paneViewsMatch(pinnedSnapshot, (pane) => pane.headerRect.height);
    await evaluate<void>(chromeWc, 'window.tilde.togglePaneHeaderAutoHide()');
    const restoredSnapshot = await getShellState();
    paneHeaderToggleRestores =
      restoredSnapshot.paneHeaderAutoHide === true && paneViewsMatch(restoredSnapshot, () => 1);

    await evaluate<void>(chromeWc, 'window.tilde.toggleTabBar()');
    const hiddenState = await getShellState();
    captureTrafficLight('hidden');
    await evaluate<void>(chromeWc, 'window.tilde.toggleTabBarOrientation()');
    const hiddenFlippedState = await getShellState();
    await evaluate<void>(chromeWc, 'window.tilde.toggleTabBar()');
    const sideState = await getShellState();
    captureTrafficLight('side');
    await evaluate<void>(chromeWc, 'window.tilde.toggleTabBarOrientation()');
    const topState = await getShellState();
    captureTrafficLight('top');
    ipcToggleTabBar =
      hiddenState.tabBarMode === 'hidden' &&
      sideState.tabBarMode === 'side' &&
      topState.tabBarMode === 'top';
    ipcToggleTabBarOrientation =
      hiddenFlippedState.tabBarMode === 'hidden' && sideState.tabBarMode === 'side';

    const beforeSplit = await getShellState();
    const splitPaneId = beforeSplit.activePaneId;
    await evaluate<void>(
      chromeWc,
      `window.tilde.splitPane(${JSON.stringify(splitPaneId)}, 'right', 'about:blank')`,
    );
    const afterSplit = await getShellState();
    ipcSplitPane = Boolean(
      afterSplit.panes.length === beforeSplit.panes.length + 1 &&
        afterSplit.gutters.length === beforeSplit.gutters.length + 1 &&
        afterSplit.activePaneId !== splitPaneId,
    );

    let afterResize = afterSplit;
    const gutter = afterSplit.gutters[0];
    if (gutter) {
      await evaluate<void>(
        chromeWc,
        `window.tilde.resizeGutter(${JSON.stringify(gutter.splitPath)}, 40)`,
      );
      afterResize = await getShellState();
      const resized = afterResize.gutters.find((candidate) => candidate.splitPath === gutter.splitPath);
      ipcResizeGutter = Boolean(
        resized && resized.ratio !== gutter.ratio && resized.ratio > gutter.ratio,
      );
    }

    // Wait briefly for newly split `about:blank` pane metadata (`isLoading` /
    // `pageBackground`) to settle so drag-cancel snapshot equality is deterministic.
    await waitForAsync(async () => {
      const current = await getShellState();
      return current.panes.every((pane) => !pane.isLoading);
    }, 2000, 50);
    await delay(50);
    afterResize = await getShellState();
    const stateBeforeDrag = afterResize;
    const draggedPane =
      stateBeforeDrag.panes.find((pane) => pane.id === stateBeforeDrag.activePaneId) ??
      stateBeforeDrag.panes[0];
    const targetPane =
      draggedPane &&
      stateBeforeDrag.panes.find(
        (pane) =>
          pane.id !== draggedPane.id &&
          (pane.rect.x !== draggedPane.rect.x ||
            pane.rect.y !== draggedPane.rect.y ||
            pane.rect.width !== draggedPane.rect.width ||
            pane.rect.height !== draggedPane.rect.height),
      );

    if (draggedPane && targetPane) {
      const targetX = Math.round(targetPane.rect.x + targetPane.rect.width / 2);
      const targetY = Math.round(targetPane.rect.y + targetPane.rect.height / 2);

      await evaluate<void>(
        chromeWc,
        `window.tilde.startPaneDrag(${JSON.stringify(draggedPane.id)}, ${targetX}, ${targetY})`,
      );
      await evaluate<void>(
        chromeWc,
        `window.tilde.updatePaneDrag(${targetX}, ${targetY}, false)`,
      );
      await delay(200);

      const mountedDuringDrag =
        stateBeforeDrag.panes.every(
          (pane) =>
            mainWindow?.paneViews.isMounted(pane.id) === true &&
            mainWindow?.paneViews.getAppliedBounds(pane.id) !== null,
        ) && win.contentView.children.length >= 1 + stateBeforeDrag.panes.length;
      const shieldActiveDuringDrag = mainWindow.overlay.isClickThrough() === false;

      let overlayState: DragOverlaySnapshot | null = null;
      let overlayEvents: Array<DragOverlaySnapshot | null> = [];
      if (overlayWc) {
        try {
          overlayReactRendered = await waitForAsync(
            async () => evaluate<boolean>(overlayWc, "Boolean(document.querySelector('.overlay-root'))"),
            2000,
            50,
          );
          // Re-apply the synthetic pointer right before reading state so a live
          // host cursor over the overlay window cannot overwrite targetX/targetY.
          await evaluate<void>(
            chromeWc,
            `window.tilde.updatePaneDrag(${targetX}, ${targetY}, false)`,
          );
          overlayState = await evaluate<DragOverlaySnapshot | null>(
            overlayWc,
            'window.tildeOverlay.getDragState()',
          );
          overlayEvents = await evaluate<Array<DragOverlaySnapshot | null>>(
            overlayWc,
            'window.__tildeOverlayEvents || []',
          );
        } catch (error) {
          notes.push(`overlay drag state check failed: ${String(error)}`);
        }
      }
      const pushedActive =
        Array.isArray(overlayEvents) &&
        overlayEvents.some(
          (event) =>
            event !== null &&
            event.active === true &&
            event.draggedPaneId === draggedPane.id,
        );
      ipcDragOverlaySnapshot = Boolean(
        overlayState &&
          overlayState.active === true &&
          overlayState.draggedPaneId === draggedPane.id &&
          overlayState.activeDrop &&
          overlayState.activeDrop.kind === 'pane-swap' &&
          overlayState.activeDrop.targetPaneId === targetPane.id &&
          pushedActive,
      );
      shellIpc.overlayDragState = overlayState
        ? {
            active: overlayState.active,
            draggedPaneId: overlayState.draggedPaneId,
            label: overlayState.activeDrop ? overlayState.activeDrop.label : null,
          }
        : null;

      await evaluate<void>(chromeWc, 'window.tilde.endPaneDrag(false)');
      const afterCancel = await getShellState();
      ipcDragCancelPreserves =
        JSON.stringify(afterCancel) === JSON.stringify(stateBeforeDrag);
      if (!ipcDragCancelPreserves) {
        notes.push(
          `dragCancelPreserves diff: before=${JSON.stringify(stateBeforeDrag)} after=${JSON.stringify(afterCancel)}`,
        );
      }
      const clickThroughRestored = mainWindow.overlay.isClickThrough() === true;
      paneViewsMountedDuringDrag = mountedDuringDrag;
      overlayInputShieldToggles = shieldActiveDuringDrag && clickThroughRestored;

      await evaluate<void>(
        chromeWc,
        `window.tilde.startPaneDrag(${JSON.stringify(draggedPane.id)}, ${targetX}, ${targetY})`,
      );
      await evaluate<void>(
        chromeWc,
        `window.tilde.updatePaneDrag(${targetX}, ${targetY}, false)`,
      );
      await evaluate<void>(chromeWc, 'window.tilde.endPaneDrag(true)');
      const afterCommit = await getShellState();
      const draggedAfter = afterCommit.panes.find((pane) => pane.id === draggedPane.id);
      const targetAfter = afterCommit.panes.find((pane) => pane.id === targetPane.id);
      ipcDragCommitMutates = Boolean(
        JSON.stringify(afterCommit) !== JSON.stringify(stateBeforeDrag) &&
          draggedAfter &&
          targetAfter &&
          JSON.stringify(draggedAfter.rect) === JSON.stringify(targetPane.rect) &&
          JSON.stringify(targetAfter.rect) === JSON.stringify(draggedPane.rect),
      );
    } else {
      notes.push('Drag smoke check could not pick a dragged/target pane pair.');
    }

    // -------------------------------------------------------------------------
    // Slice 2: Floating Panes (float, split collapse, bounds/z-order, move,
    // resize, focus z-order promotion, and dock-back)
    // -------------------------------------------------------------------------
    const rectMatches = (
      a: { x: number; y: number; width: number; height: number } | null,
      b: { x: number; y: number; width: number; height: number },
    ): boolean =>
      a !== null && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

    const stateBeforeFloat = await getShellState();
    const floatTargetPane =
      stateBeforeFloat.panes.find((pane) => pane.id === stateBeforeFloat.activePaneId) ??
      stateBeforeFloat.panes[0];

    if (floatTargetPane && stateBeforeFloat.panes.length >= 2) {
      const tiledCountBefore = stateBeforeFloat.panes.length;
      const gutterCountBefore = stateBeforeFloat.gutters.length;
      const originalPaneView = mainWindow.paneViews.getView(floatTargetPane.id);
      const originalPaneWcId = mainWindow.paneViews.getWebContents(floatTargetPane.id)?.id ?? null;

      await evaluate<void>(
        chromeWc,
        `window.tilde.floatPane(${JSON.stringify(floatTargetPane.id)})`,
      );
      const afterFloat = await getShellState();
      const floated = afterFloat.floatingPanes.find((pane) => pane.id === floatTargetPane.id);
      const floatedView = mainWindow.paneViews.getView(floatTargetPane.id);
      const floatedWcId = mainWindow.paneViews.getWebContents(floatTargetPane.id)?.id ?? null;
      const floatedAppliedBounds = mainWindow.paneViews.getAppliedBounds(floatTargetPane.id);
      const floatingChromeView = mainWindow.floatingChrome.getView(floatTargetPane.id);

      const remainingTiledBoundsValid =
        afterFloat.panes.length === tiledCountBefore - 1 &&
        afterFloat.gutters.length === gutterCountBefore - 1 &&
        !afterFloat.panes.some((pane) => pane.id === floatTargetPane.id) &&
        afterFloat.panes.every((pane) => {
          const applied = mainWindow?.paneViews.getAppliedBounds(pane.id) ?? null;
          return (
            pane.rect.width > 0 &&
            pane.rect.height > 0 &&
            rectMatches(applied, paneViewBoundsFor(pane))
          );
        });

      ipcFloatPaneUpdatesAndCollapses = Boolean(
        floated &&
          floated.isFloating === true &&
          afterFloat.floatingPanes.length === 1 &&
          afterFloat.activePaneId === floatTargetPane.id &&
          remainingTiledBoundsValid &&
          originalPaneView !== null &&
          floatedView === originalPaneView &&
          originalPaneWcId !== null &&
          floatedWcId === originalPaneWcId &&
          mainWindow.paneViews.isMounted(floatTargetPane.id) &&
          rectMatches(floatedAppliedBounds, paneViewBoundsFor(floated)) &&
          floatingChromeView !== null &&
          rectMatches(floatingChromeView.getBounds(), floatingChromeBoundsFor(floated.rect)),
      );

      const childrenAfterFloat = win.contentView.children;
      const chromeIdx = childrenAfterFloat.indexOf(mainWindow.chromeView);
      const tiledIndices = afterFloat.panes.map((pane) => {
        const view = mainWindow?.paneViews.getView(pane.id) ?? null;
        return view ? childrenAfterFloat.indexOf(view) : -1;
      });
      const maxTiledIdx = tiledIndices.length > 0 ? Math.max(...tiledIndices) : -1;
      const floatChromeIdx = floatingChromeView
        ? childrenAfterFloat.indexOf(floatingChromeView)
        : -1;
      const floatWebIdx = floatedView ? childrenAfterFloat.indexOf(floatedView) : -1;
      floatingPaneZOrderAboveTiled = Boolean(
        chromeIdx === 0 &&
          tiledIndices.every((idx) => idx > chromeIdx) &&
          floatChromeIdx > maxTiledIdx &&
          floatWebIdx > floatChromeIdx,
      );

      if (floated) {
        // Verify the dedicated floating chrome view finishes loading and renders React UI.
        if (floatingChromeView && !floatingChromeView.webContents.isDestroyed()) {
          await waitForAsync(
            async () =>
              evaluate<boolean>(
                floatingChromeView.webContents,
                "Boolean(document.querySelector('.floating-chrome-root'))",
              ),
            3000,
            50,
          );
        }

        // Move floating pane
        const targetMoveX = floated.rect.x > 160 ? floated.rect.x - 60 : floated.rect.x + 60;
        const targetMoveY = floated.rect.y > 140 ? floated.rect.y - 40 : floated.rect.y + 40;
        await evaluate<void>(
          chromeWc,
          `window.tilde.moveFloatingPane(${JSON.stringify(floatTargetPane.id)}, ${targetMoveX}, ${targetMoveY})`,
        );
        const afterMove = await getShellState();
        const movedFp = afterMove.floatingPanes.find((pane) => pane.id === floatTargetPane.id);
        ipcMoveFloatingPane = Boolean(
          movedFp &&
            movedFp.rect.x === targetMoveX &&
            movedFp.rect.y === targetMoveY &&
            movedFp.rect.width === floated.rect.width &&
            movedFp.rect.height === floated.rect.height &&
            rectMatches(
              mainWindow.paneViews.getAppliedBounds(floatTargetPane.id),
              paneViewBoundsFor(movedFp),
            ),
        );

        // Resize floating pane
        const baseForResize = movedFp ?? floated;
        const targetWidth =
          baseForResize.rect.width >= 520
            ? baseForResize.rect.width - 80
            : baseForResize.rect.width + 80;
        const targetHeight =
          baseForResize.rect.height >= 360
            ? baseForResize.rect.height - 60
            : baseForResize.rect.height + 60;
        const resizeRect = {
          x: baseForResize.rect.x,
          y: baseForResize.rect.y,
          width: targetWidth,
          height: targetHeight,
        };
        await evaluate<void>(
          chromeWc,
          `window.tilde.resizeFloatingPane(${JSON.stringify(floatTargetPane.id)}, ${JSON.stringify(resizeRect)})`,
        );
        const afterResizeFp = await getShellState();
        const resizedFp = afterResizeFp.floatingPanes.find(
          (pane) => pane.id === floatTargetPane.id,
        );
        ipcResizeFloatingPane = Boolean(
          resizedFp &&
            resizedFp.rect.width === targetWidth &&
            resizedFp.rect.height === targetHeight &&
            rectMatches(
              mainWindow.paneViews.getAppliedBounds(floatTargetPane.id),
              paneViewBoundsFor(resizedFp),
            ),
        );

        // Float a second pane, then focus the first floating pane and verify z-order promotion
        const secondFloatCandidate = afterResizeFp.panes[0];
        if (secondFloatCandidate) {
          await evaluate<void>(
            chromeWc,
            `window.tilde.floatPane(${JSON.stringify(secondFloatCandidate.id)})`,
          );
          const afterSecondFloat = await getShellState();
          await evaluate<void>(
            chromeWc,
            `window.tilde.focusFloatingPane(${JSON.stringify(floatTargetPane.id)})`,
          );
          const afterFocusFp = await getShellState();
          const fp1 = afterFocusFp.floatingPanes.find((pane) => pane.id === floatTargetPane.id);
          const fp2 = afterFocusFp.floatingPanes.find(
            (pane) => pane.id === secondFloatCandidate.id,
          );
          const focusChildren = win.contentView.children;
          const fp1Chrome = mainWindow.floatingChrome.getView(floatTargetPane.id);
          const fp1Web = mainWindow.paneViews.getView(floatTargetPane.id);
          const fp2Chrome = mainWindow.floatingChrome.getView(secondFloatCandidate.id);
          if (fp2Chrome && !fp2Chrome.webContents.isDestroyed()) {
            await waitForAsync(
              async () =>
                evaluate<boolean>(
                  fp2Chrome.webContents,
                  "Boolean(document.querySelector('.floating-chrome-root'))",
                ),
              3000,
              50,
            );
          }
          const fp2Web = mainWindow.paneViews.getView(secondFloatCandidate.id);
          const maxTiledNow = Math.max(
            ...afterFocusFp.panes.map((pane) => {
              const v = mainWindow?.paneViews.getView(pane.id) ?? null;
              return v ? focusChildren.indexOf(v) : -1;
            }),
          );
          const fp2ChromeIdx = fp2Chrome ? focusChildren.indexOf(fp2Chrome) : -1;
          const fp2WebIdx = fp2Web ? focusChildren.indexOf(fp2Web) : -1;
          const fp1ChromeIdx = fp1Chrome ? focusChildren.indexOf(fp1Chrome) : -1;
          const fp1WebIdx = fp1Web ? focusChildren.indexOf(fp1Web) : -1;

          ipcFocusFloatingPanePromotesZOrder = Boolean(
            afterSecondFloat.floatingPanes.length === 2 &&
              afterSecondFloat.activePaneId === secondFloatCandidate.id &&
              afterFocusFp.activePaneId === floatTargetPane.id &&
              fp1 &&
              fp2 &&
              fp1.isActive === true &&
              fp1.zIndex > fp2.zIndex &&
              fp2ChromeIdx > maxTiledNow &&
              fp2WebIdx > fp2ChromeIdx &&
              fp1ChromeIdx > fp2WebIdx &&
              fp1WebIdx > fp1ChromeIdx,
          );

          // Dock both floating panes back into the split tree
          const dockTarget = afterFocusFp.panes[0];
          await evaluate<void>(
            chromeWc,
            `window.tilde.dockFloatingPane(${JSON.stringify(floatTargetPane.id)}, ${JSON.stringify(dockTarget?.id)}, 'right')`,
          );
          await evaluate<void>(
            chromeWc,
            `window.tilde.dockFloatingPane(${JSON.stringify(secondFloatCandidate.id)})`,
          );
          const afterDock = await getShellState();
          const dockedPrimary = afterDock.panes.find((pane) => pane.id === floatTargetPane.id);
          const dockedSecondary = afterDock.panes.find(
            (pane) => pane.id === secondFloatCandidate.id,
          );
          ipcDockFloatingPaneSettles = Boolean(
            afterDock.floatingPanes.length === 0 &&
              afterDock.panes.length === tiledCountBefore &&
              afterDock.gutters.length === gutterCountBefore &&
              dockedPrimary &&
              dockedSecondary &&
              mainWindow.floatingChrome.getView(floatTargetPane.id) === null &&
              mainWindow.floatingChrome.getView(secondFloatCandidate.id) === null &&
              mainWindow.paneViews.getView(floatTargetPane.id) === originalPaneView &&
              rectMatches(
                mainWindow.paneViews.getAppliedBounds(floatTargetPane.id),
                paneViewBoundsFor(dockedPrimary),
              ) &&
              win.contentView.children.length === 1 + afterDock.panes.length,
          );
        }
      }
    } else {
      notes.push('Floating pane smoke check required at least 2 tiled panes.');
    }

    // -------------------------------------------------------------------------
    // Slice 2: Command Bar (⌘K) — load, open on top, query & execute action,
    // pane jump, and close leaving zero stray visible overlay views
    // -------------------------------------------------------------------------
    await withTimeout(mainWindow.commandBar.waitForReady(), 8000, undefined);
    const commandWc = mainWindow.commandBar.getWebContents();
    const commandView = mainWindow.commandBar.getView();
    if (commandWc && commandView) {
      await waitForAsync(
        async () => (await evaluate<string>(commandWc, 'typeof window.tildeCommand')) === 'object',
        4000,
        100,
      );
      commandActualUrl = commandWc.getURL();
      try {
        commandTitle = commandWc.getTitle();
      } catch {
        commandTitle = '';
      }
      builtCommandUiLoaded = Boolean(commandExpectedUrl && commandActualUrl === commandExpectedUrl);
      try {
        commandBridgeExposed =
          (await evaluate<boolean>(
            commandWc,
            "typeof window.tildeCommand === 'object' && typeof window.tildeCommand.getState === 'function' && typeof window.tildeCommand.execute === 'function' && typeof window.tildeCommand.close === 'function'",
          )) === true;
      } catch (error) {
        notes.push(`command bar bridge check failed: ${String(error)}`);
      }

      const closedInitially =
        !mainWindow.commandBar.isOpen() &&
        !mainWindow.commandBar.isMounted() &&
        !win.contentView.children.includes(commandView);

      // 1. Open Command Bar with a workspace command query and execute it via the UI
      await evaluate<void>(chromeWc, "window.tilde.openCommandBar('> Hide tab bar')");
      const afterCmdOpen = await getShellState();
      const cmdChildrenOpen = win.contentView.children;
      commandBarOpensAboveAllViews = Boolean(
        closedInitially &&
          mainWindow.commandBar.isOpen() &&
          mainWindow.commandBar.isMounted() &&
          afterCmdOpen.commandBarOpen === true &&
          cmdChildrenOpen[cmdChildrenOpen.length - 1] === commandView,
      );

      commandReactRendered = await waitForAsync(
        async () =>
          evaluate<boolean>(
            commandWc,
            "Boolean(document.querySelector('.cmd-dialog') && document.querySelector('.cmd-input') && document.getElementById('action-toggle-tab-bar'))",
          ),
        3000,
        50,
      );
      const cmdStateOpen = await evaluate<CommandBarSnapshot>(
        commandWc,
        'window.tildeCommand.getState()',
      );
      const clickedAction = await evaluate<boolean>(
        commandWc,
        "(() => { const el = document.getElementById('action-toggle-tab-bar'); if (!el) return false; el.click(); return true; })()",
      );
      await delay(60);
      const afterCmdAction = await getShellState();
      commandBarQueryAndExecuteAction = Boolean(
        cmdStateOpen?.open === true &&
          clickedAction &&
          afterCmdAction.tabBarMode === 'hidden' &&
          !mainWindow.commandBar.isOpen() &&
          !mainWindow.commandBar.isMounted() &&
          !win.contentView.children.includes(commandView),
      );
      // Restore tab bar back to top mode
      await evaluate<void>(chromeWc, 'window.tilde.toggleTabBar()');

      // 2. Open Command Bar and execute a pane jump to an inactive pane
      const beforeJump = await getShellState();
      const jumpTarget = beforeJump.panes.find((pane) => pane.id !== beforeJump.activePaneId);
      if (jumpTarget) {
        await evaluate<void>(chromeWc, 'window.tilde.openCommandBar()');
        const paneItemReady = await waitForAsync(
          async () =>
            evaluate<boolean>(
              commandWc,
              `Boolean(document.getElementById(${JSON.stringify(`pane-${jumpTarget.id}`)}))`,
            ),
          3000,
          50,
        );
        const clickedJump = paneItemReady
          ? await evaluate<boolean>(
              commandWc,
              `(() => { const el = document.getElementById(${JSON.stringify(`pane-${jumpTarget.id}`)}); if (!el) return false; el.click(); return true; })()`,
            )
          : false;
        await delay(60);
        const afterJump = await getShellState();
        commandBarPaneJump = Boolean(
          clickedJump &&
            afterJump.activePaneId === jumpTarget.id &&
            !mainWindow.commandBar.isOpen() &&
            !mainWindow.commandBar.isMounted(),
        );
      }

      // 3. Open and dismiss via renderer close(), then verify zero stray visible overlay views
      await evaluate<void>(chromeWc, 'window.tilde.openCommandBar()');
      await delay(50);
      const reopened = mainWindow.commandBar.isOpen() && mainWindow.commandBar.isMounted();
      await evaluate<void>(commandWc, 'window.tildeCommand.close()');
      const detached = await waitFor(
        () =>
          !mainWindow!.commandBar.isOpen() &&
          !mainWindow!.commandBar.isMounted() &&
          !win.contentView.children.includes(commandView),
        1200,
        30,
      );
      const afterCmdClose = await getShellState();
      const finalChildren = win.contentView.children;
      commandBarCloseLeavesZeroStrayOverlays = Boolean(
        reopened &&
          detached &&
          afterCmdClose.commandBarOpen !== true &&
          afterCmdClose.floatingPanes.length === 0 &&
          mainWindow.overlay.isClickThrough() === true &&
          mainWindow.controller.getDragState() === null &&
          finalChildren.length === 1 + afterCmdClose.panes.length &&
          finalChildren[0] === mainWindow.chromeView &&
          !finalChildren.includes(commandView),
      );

      slice2Report = {
        floatingPane: {
          floatedAndCollapsed: ipcFloatPaneUpdatesAndCollapses,
          zOrderAboveTiled: floatingPaneZOrderAboveTiled,
          moved: ipcMoveFloatingPane,
          resized: ipcResizeFloatingPane,
          focusPromotesZOrder: ipcFocusFloatingPanePromotesZOrder,
          dockedAndSettled: ipcDockFloatingPaneSettles,
        },
        commandBar: {
          opensAboveAllViews: commandBarOpensAboveAllViews,
          queryAndExecuteAction: commandBarQueryAndExecuteAction,
          paneJump: commandBarPaneJump,
          closeLeavesZeroStrayOverlays: commandBarCloseLeavesZeroStrayOverlays,
          finalChildViewCount: finalChildren.length,
          expectedChildViewCount: 1 + afterCmdClose.panes.length,
        },
      };
    } else {
      notes.push('Command Bar WebContentsView was not available.');
    }

    // -------------------------------------------------------------------------
    // Link drag-to-new-split, external URL drop, ⌥-float, tab-bar drop,
    // unsafe URL rejection, and ⌥-click / ⌥⇧-click verification
    // -------------------------------------------------------------------------
    const overlayWinForLink = mainWindow.overlay.getWindow();
    const overlayWcForLink =
      overlayWinForLink && !overlayWinForLink.isDestroyed() ? overlayWinForLink.webContents : null;

    if (overlayWcForLink) {
      const baseLinkState = await getShellState();
      const srcPane = baseLinkState.panes[0];
      const otherPane = baseLinkState.panes[1] ?? baseLinkState.panes[0];

      if (srcPane && otherPane) {
        const srcBounds = mainWindow.paneViews.getAppliedBounds(srcPane.id) ?? srcPane.contentRect;
        const interiorClientX = Math.round(srcBounds.width / 2);
        const interiorClientY = Math.round(srcBounds.height / 2);

        // 1. Progressive activation: quiet in source pane interior, wakes at outer edge
        mainWindow.handlePaneLinkDragStart(srcPane.id, {
          url: 'https://example.com/progressive',
          title: 'Progressive Link',
          clientX: interiorClientX,
          clientY: interiorClientY,
          altKey: false,
        });
        await delay(40);
        const quietWhileInterior =
          mainWindow.controller.getDragState() === null &&
          mainWindow.overlay.isClickThrough() === true;

        // Move into outer edge margin (~16px from right edge of source pane)
        mainWindow.handlePaneLinkDragMove(srcPane.id, {
          clientX: Math.max(8, srcBounds.width - 16),
          clientY: interiorClientY,
          altKey: false,
        });
        await delay(60);
        const awakeDrag = mainWindow.controller.getDragState();
        const awakeActive = Boolean(
          awakeDrag &&
            awakeDrag.active &&
            awakeDrag.dragKind === 'link' &&
            awakeDrag.draggedUrl === 'https://example.com/progressive' &&
            mainWindow.overlay.isClickThrough() === false,
        );
        linkDragProgressiveActivation = quietWhileInterior && awakeActive;

        // Verify built overlay UI renders .link-pill (not .drag-ghost) and restores click-through on cancel
        const linkPillRendered = await waitForAsync(
          async () =>
            evaluate<boolean>(
              overlayWcForLink,
              "Boolean(document.querySelector('.link-pill') && !document.querySelector('.drag-ghost'))",
            ),
          2500,
          40,
        );
        await evaluate<void>(overlayWcForLink, 'window.tildeOverlay.endLinkDrag(false)');
        await delay(50);
        const afterCancel = await getShellState();
        linkDragOverlayPillAndCancel = Boolean(
          linkPillRendered &&
            mainWindow.controller.getDragState() === null &&
            mainWindow.overlay.isClickThrough() === true &&
            afterCancel.panes.length === baseLinkState.panes.length,
        );

        // 2. Link drop split creation with target URL (splitting source pane itself)
        const splitTargetX = Math.round(srcPane.rect.x + srcPane.rect.width / 2 + 40);
        const splitTargetY = Math.round(srcPane.rect.y + srcPane.rect.height / 2);
        await evaluate<void>(
          chromeWc,
          `window.tilde.startLinkDrag(${JSON.stringify({
            url: 'https://example.com/link-split',
            title: 'Split Guide',
            pointerX: splitTargetX,
            pointerY: splitTargetY,
            isExternal: false,
          })})`,
        );
        await delay(50);
        await evaluate<void>(
          overlayWcForLink,
          `window.tildeOverlay.updateLinkDrag(${splitTargetX}, ${splitTargetY}, false)`,
        );
        await delay(30);
        const splitDragState = mainWindow.controller.getDragState();
        await evaluate<void>(
          overlayWcForLink,
          `window.tildeOverlay.endLinkDrag(true, ${JSON.stringify({
            uriList: '# comment\r\nhttps://example.com/link-split\r\n',
            pointerX: splitTargetX,
            pointerY: splitTargetY,
            altPressed: false,
          })})`,
        );
        await delay(50);
        const afterSplitDrop = await getShellState();
        const splitCreatedPane = afterSplitDrop.panes.find(
          (p) => p.url === 'https://example.com/link-split',
        );
        linkDragSplitCreatesTargetUrl = Boolean(
          splitDragState?.activeDrop?.kind === 'pane-right' &&
            splitCreatedPane &&
            afterSplitDrop.panes.length === baseLinkState.panes.length + 1 &&
            mainWindow.controller.getDragState() === null &&
            mainWindow.overlay.isClickThrough() === true,
        );
        if (splitCreatedPane) {
          await evaluate<void>(
            chromeWc,
            `window.tilde.closePane(${JSON.stringify(splitCreatedPane.id)})`,
          );
          await delay(30);
        }

        // 3. Center pane-navigate ("Open here") navigates hovered pane without adding panes
        const beforeNav = await getShellState();
        const navPane = beforeNav.panes[beforeNav.panes.length - 1] ?? srcPane;
        const navCenterX = Math.round(navPane.rect.x + navPane.rect.width / 2);
        const navCenterY = Math.round(navPane.rect.y + navPane.rect.height / 2);
        await evaluate<void>(
          chromeWc,
          `window.tilde.startLinkDrag(${JSON.stringify({
            url: 'https://example.com/link-nav',
            title: 'Nav Target',
            pointerX: navCenterX,
            pointerY: navCenterY,
            isExternal: false,
          })})`,
        );
        await delay(40);
        const navDragState = mainWindow.controller.getDragState();
        await evaluate<void>(
          overlayWcForLink,
          `window.tildeOverlay.endLinkDrag(true, ${JSON.stringify({
            uriList: 'https://example.com/link-nav',
            pointerX: navCenterX,
            pointerY: navCenterY,
            altPressed: false,
          })})`,
        );
        await delay(40);
        const afterNavDrop = await getShellState();
        const navigatedPane = afterNavDrop.panes.find((p) => p.id === navPane.id);
        linkDragCenterNavigatesPane = Boolean(
          navDragState?.activeDrop?.kind === 'pane-navigate' &&
            navDragState.activeDrop.label === 'Open here' &&
            navigatedPane?.url === 'https://example.com/link-nav' &&
            afterNavDrop.panes.length === beforeNav.panes.length &&
            mainWindow.overlay.isClickThrough() === true,
        );
        mainWindow.controller.navigatePane(navPane.id, 'about:blank');

        // 4. ⌥-drop floating pane creation
        const beforeFloatLink = await getShellState();
        await evaluate<void>(
          chromeWc,
          `window.tilde.startLinkDrag(${JSON.stringify({
            url: 'https://example.com/link-float',
            title: 'Floating Peek',
            pointerX: 680,
            pointerY: 380,
            altPressed: true,
            isExternal: false,
          })})`,
        );
        await delay(40);
        const floatDragState = mainWindow.controller.getDragState();
        await evaluate<void>(
          overlayWcForLink,
          `window.tildeOverlay.endLinkDrag(true, ${JSON.stringify({
            uriList: 'https://example.com/link-float',
            pointerX: 680,
            pointerY: 380,
            altPressed: true,
          })})`,
        );
        await delay(40);
        const afterFloatLink = await getShellState();
        const createdFloat = afterFloatLink.floatingPanes.find(
          (p) => p.url === 'https://example.com/link-float',
        );
        linkDragAltFloatCreatesFloatingPane = Boolean(
          floatDragState?.activeDrop?.kind === 'float-detach' &&
            createdFloat &&
            afterFloatLink.panes.length === beforeFloatLink.panes.length &&
            mainWindow.overlay.isClickThrough() === true,
        );
        if (createdFloat) {
          await evaluate<void>(
            chromeWc,
            `window.tilde.closePane(${JSON.stringify(createdFloat.id)})`,
          );
          await delay(30);
        }

        // 5. Tab bar drop opens URL in a new tab
        const modeBeforeTabDrop = (await getShellState()).tabBarMode;
        if (modeBeforeTabDrop !== 'top') {
          await evaluate<void>(chromeWc, "window.tilde.setTabBarMode('top')");
          await delay(40);
        }
        const beforeTabDrop = await getShellState();
        const tabBarX = Math.round(beforeTabDrop.topBarRect.x + 220);
        const tabBarY = Math.round(beforeTabDrop.topBarRect.y + beforeTabDrop.topBarRect.height / 2);
        await evaluate<void>(
          chromeWc,
          `window.tilde.startLinkDrag(${JSON.stringify({
            isExternal: true,
            pointerX: tabBarX,
            pointerY: tabBarY,
          })})`,
        );
        await delay(40);
        const tabBarDragState = mainWindow.controller.getDragState();
        await evaluate<void>(
          overlayWcForLink,
          `window.tildeOverlay.endLinkDrag(true, ${JSON.stringify({
            uriList: 'https://example.com/link-tab',
            pointerX: tabBarX,
            pointerY: tabBarY,
          })})`,
        );
        await delay(40);
        const afterTabDrop = await getShellState();
        const newTabPane = afterTabDrop.panes.find((p) => p.url === 'https://example.com/link-tab');
        linkDragTabBarOpensNewTab = Boolean(
          tabBarDragState?.activeDrop?.kind === 'tab-bar' &&
            afterTabDrop.tabs.length === beforeTabDrop.tabs.length + 1 &&
            newTabPane &&
            mainWindow.overlay.isClickThrough() === true,
        );
        if (afterTabDrop.tabs.length > beforeTabDrop.tabs.length) {
          await evaluate<void>(
            chromeWc,
            `window.tilde.closeTab(${JSON.stringify(afterTabDrop.activeTabId)})`,
          );
          await delay(30);
        }
        if (modeBeforeTabDrop !== 'top') {
          await evaluate<void>(
            chromeWc,
            `window.tilde.setTabBarMode(${JSON.stringify(modeBeforeTabDrop)})`,
          );
          await delay(30);
        }

        // 6. Unsafe URL rejection (javascript:, file:, data:)
        const beforeUnsafe = await getShellState();
        await evaluate<void>(
          chromeWc,
          `window.tilde.startLinkDrag(${JSON.stringify({
            url: 'javascript:alert(1)',
            pointerX: 300,
            pointerY: 300,
            isExternal: false,
          })})`,
        );
        await delay(30);
        const jsRejected =
          mainWindow.controller.getDragState() === null &&
          mainWindow.overlay.isClickThrough() === true;

        // External drag that drops a file: / data: payload must also be rejected cleanly
        await evaluate<void>(
          chromeWc,
          `window.tilde.startLinkDrag(${JSON.stringify({
            isExternal: true,
            pointerX: splitTargetX,
            pointerY: splitTargetY,
          })})`,
        );
        await delay(30);
        await evaluate<void>(
          overlayWcForLink,
          `window.tildeOverlay.endLinkDrag(true, ${JSON.stringify({
            uriList: 'file:///etc/passwd',
            plainText: 'data:text/html,<script>alert(1)</script>',
            pointerX: splitTargetX,
            pointerY: splitTargetY,
          })})`,
        );
        await delay(40);
        const afterUnsafe = await getShellState();
        linkDragUnsafeUrlsRejected = Boolean(
          jsRejected &&
            afterUnsafe.panes.length === beforeUnsafe.panes.length &&
            afterUnsafe.floatingPanes.length === beforeUnsafe.floatingPanes.length &&
            afterUnsafe.tabs.length === beforeUnsafe.tabs.length &&
            mainWindow.controller.getDragState() === null &&
            mainWindow.overlay.isClickThrough() === true,
        );
      }
    }

    // Widevine EME capability + sandboxed pane-preload ⌥-click / ⌥⇧-click check from a file:// page.
    try {
      writeFileSync(
        tempHtml,
        '<!doctype html><html><head><meta charset="utf-8"><title>tilde-smoke</title></head><body><a id="smoke-link" href="https://example.com/opt-click">Opt Click Link</a></body></html>',
        'utf8',
      );
      const fileUrl = pathToFileURL(tempHtml).toString();
      const snapshot = await getShellState();
      const emePaneId = snapshot.activePaneId;
      await evaluate<void>(
        chromeWc,
        `window.tilde.navigatePane(${JSON.stringify(emePaneId)}, ${JSON.stringify(fileUrl)})`,
      );
      const paneWc = await waitForPaneWebContents(mainWindow, emePaneId, 4000);
      if (paneWc) {
        appliedUserAgent = paneWc.getUserAgent();
        const loaded = await waitFor(
          () => !paneWc.isLoading() && paneWc.getURL().startsWith('file:'),
          8000,
          100,
        );
        if (loaded) {
          // Verify pane-preload exposes zero globals on window
          linkPanePreloadIsolated = await evaluate<boolean>(
            paneWc,
            "typeof window.tilde === 'undefined' && typeof window.tildeOverlay === 'undefined' && typeof window.require === 'undefined' && typeof window.ipcRenderer === 'undefined'",
          );

          // Dispatch real DOM ⌥-click -> vertical split with target URL
          const beforeOpt = await getShellState();
          await evaluate<void>(
            paneWc,
            "document.getElementById('smoke-link').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, altKey: true }))",
          );
          const splitCreated = await waitForAsync(
            async () => (await getShellState()).panes.some((p) => p.url === 'https://example.com/opt-click'),
            2000,
            40,
          );
          const afterOptSplit = await getShellState();
          const optSplitPane = afterOptSplit.panes.find(
            (p) => p.url === 'https://example.com/opt-click',
          );

          // Dispatch real DOM ⌥⇧-click -> floating peek pane with target URL
          await evaluate<void>(
            paneWc,
            "document.getElementById('smoke-link').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, altKey: true, shiftKey: true }))",
          );
          const floatCreated = await waitForAsync(
            async () =>
              (await getShellState()).floatingPanes.some(
                (p) => p.url === 'https://example.com/opt-click',
              ),
            2000,
            40,
          );
          const afterOptFloat = await getShellState();
          const optFloatPane = afterOptFloat.floatingPanes.find(
            (p) => p.url === 'https://example.com/opt-click',
          );

          linkOptionClickSplitsAndFloats = Boolean(
            splitCreated &&
              optSplitPane &&
              afterOptSplit.panes.length === beforeOpt.panes.length + 1 &&
              floatCreated &&
              optFloatPane,
          );

          // Clean up panes created by ⌥-click checks
          if (optFloatPane) {
            await evaluate<void>(
              chromeWc,
              `window.tilde.closePane(${JSON.stringify(optFloatPane.id)})`,
            );
          }
          if (optSplitPane) {
            await evaluate<void>(
              chromeWc,
              `window.tilde.closePane(${JSON.stringify(optSplitPane.id)})`,
            );
          }
        }
        emeResult = loaded
          ? await requestWidevine(paneWc)
          : { supported: false, error: 'pane page did not load file:// smoke page' };
      } else {
        emeResult = { supported: false, error: 'pane webContents was not created' };
      }
    } catch (error) {
      emeResult = { supported: false, error: String(error) };
    }

    linkDragReport = {
      progressiveActivation: linkDragProgressiveActivation,
      overlayPillAndCancel: linkDragOverlayPillAndCancel,
      splitCreatesTargetUrl: linkDragSplitCreatesTargetUrl,
      centerNavigatesPane: linkDragCenterNavigatesPane,
      altFloatCreatesFloatingPane: linkDragAltFloatCreatesFloatingPane,
      tabBarOpensNewTab: linkDragTabBarOpensNewTab,
      unsafeUrlsRejected: linkDragUnsafeUrlsRejected,
      optionClickSplitsAndFloats: linkOptionClickSplitsAndFloats,
      panePreloadIsolated: linkPanePreloadIsolated,
    };

    try {
      gpuFeatureStatus = app.getGPUFeatureStatus() as unknown as Record<string, unknown>;
    } catch {
      gpuFeatureStatus = null;
    }

    await delay(200);
    const overlayWinNow = mainWindow.overlay.getWindow();
    overlayCreated = overlayWinNow !== null && !overlayWinNow.isDestroyed();
    if (overlayWinNow && overlayCreated) {
      overlayIgnoreMouseEventsAvailable =
        typeof (overlayWinNow as unknown as { setIgnoreMouseEvents?: unknown }).setIgnoreMouseEvents ===
        'function';
      const overlayBounds = overlayWinNow.getBounds();
      overlayWidth = overlayBounds.width;
      overlayHeight = overlayBounds.height;
      notes.push(
        `Overlay child BrowserWindow created (transparent, hasShadow=false, focusable=false, resizable=false, movable=false, skipTaskbar=true, click-through at rest and input shield while dragging); bounds ${overlayWidth}x${overlayHeight} vs main content ${mainContentWidth}x${mainContentHeight}.`,
      );
    }
  } finally {
    if (mainWindow) {
      shellDiagnostics = {
        consoleErrors: [...mainWindow.diagnostics.consoleErrors],
        pageCrashes: [...mainWindow.diagnostics.pageCrashes],
        loadFailures: [...mainWindow.diagnostics.loadFailures],
      };
      overlayDiagnostics = {
        consoleErrors: [...mainWindow.overlay.diagnostics.consoleErrors],
        pageCrashes: [...mainWindow.overlay.diagnostics.pageCrashes],
        loadFailures: [...mainWindow.overlay.diagnostics.loadFailures],
      };
      commandDiagnostics = {
        consoleErrors: [...mainWindow.commandBar.diagnostics.consoleErrors],
        pageCrashes: [...mainWindow.commandBar.diagnostics.pageCrashes],
        loadFailures: [...mainWindow.commandBar.diagnostics.loadFailures],
      };
    }
    setActiveMainWindow(null);
    try {
      if (mainWindow) {
        const windowToDestroy = mainWindow.window;
        if (!windowToDestroy.isDestroyed()) windowToDestroy.destroy();
      }
    } catch {
      // ignore
    }
    try {
      unlinkSync(tempHtml);
    } catch {
      // ignore
    }
  }

  const checks = {
    controllerKindTilingCore,
    builtShellUiLoaded,
    builtOverlayUiLoaded,
    builtCommandUiLoaded,
    chromeConsoleClean: shellDiagnostics.consoleErrors.length === 0,
    overlayConsoleClean: overlayDiagnostics.consoleErrors.length === 0,
    commandConsoleClean: commandDiagnostics.consoleErrors.length === 0,
    chromeNoPageCrash: shellDiagnostics.pageCrashes.length === 0,
    overlayNoPageCrash: overlayDiagnostics.pageCrashes.length === 0,
    commandNoPageCrash: commandDiagnostics.pageCrashes.length === 0,
    rendererLoadFailuresClean:
      shellDiagnostics.loadFailures.length === 0 &&
      overlayDiagnostics.loadFailures.length === 0 &&
      commandDiagnostics.loadFailures.length === 0,
    chromeBridgeExposed,
    overlayBridgeExposed,
    commandBridgeExposed,
    shellReactRendered,
    overlayReactRendered,
    commandReactRendered,
    ipcGetState,
    ipcToggleTabBar,
    ipcToggleTabBarOrientation,
    ipcSplitPane,
    ipcResizeGutter,
    ipcDragOverlaySnapshot,
    ipcDragCancelPreserves,
    ipcDragCommitMutates,
    paneViewsMountedDuringDrag,
    overlayInputShieldToggles,
    ipcFloatPaneUpdatesAndCollapses,
    floatingPaneZOrderAboveTiled,
    ipcMoveFloatingPane,
    ipcResizeFloatingPane,
    ipcFocusFloatingPanePromotesZOrder,
    ipcDockFloatingPaneSettles,
    commandBarOpensAboveAllViews,
    commandBarQueryAndExecuteAction,
    commandBarPaneJump,
    commandBarCloseLeavesZeroStrayOverlays,
    linkDragProgressiveActivation,
    linkDragOverlayPillAndCancel,
    linkDragSplitCreatesTargetUrl,
    linkDragCenterNavigatesPane,
    linkDragAltFloatCreatesFloatingPane,
    linkDragTabBarOpensNewTab,
    linkDragUnsafeUrlsRejected,
    linkOptionClickSplitsAndFloats,
    linkPanePreloadIsolated,
    dockIconResolves: dockIconLoaded,
    baseWindowCreated,
    webContentsViewCreated,
    windowButtonPositionAvailable,
    trafficLightPositionApplied: trafficLightPositions.some((entry) => entry.position !== null),
    borderRadiusSupported: paneCapabilities.borderRadiusSupported,
    borderRadiusApplied: paneCapabilities.borderRadiusApplied,
    borderRadiusRadius11: paneCapabilities.borderRadiusRadius === 11,
    paneViewInsetApplied,
    paneHeaderAutoHideDefault,
    paneHeaderPinnedGeometry,
    paneHeaderToggleRestores,
    overlayCreated,
    overlayIgnoreMouseEventsAvailable,
    componentsReady: drm.componentsReady && drm.widevine.ready,
    widevineEmeSupported: emeResult.supported === true,
  };
  const ok = Object.values(checks).every(Boolean);

  const report = {
    ok,
    checks,
    electron: drm.electronVersion,
    chrome: drm.chromeVersion,
    node: drm.nodeVersion,
    platform: drm.platform,
    arch: drm.arch,
    macOS: drm.osVersion,
    controller: {
      kind: controllerKind,
      isTilingCore: controllerKindTilingCore,
    },
    builtUi: {
      shell: {
        expectedPath: builtShellPath,
        expectedUrl: shellExpectedUrl,
        actualUrl: shellActualUrl,
        title: shellTitle,
        loadedBuilt: builtShellUiLoaded,
        reactRendered: shellReactRendered,
      },
      overlay: {
        expectedPath: builtOverlayPath,
        expectedUrl: overlayExpectedUrl,
        actualUrl: overlayActualUrl,
        title: overlayTitle,
        loadedBuilt: builtOverlayUiLoaded,
        reactRendered: overlayReactRendered,
      },
      command: {
        expectedPath: builtCommandPath,
        expectedUrl: commandExpectedUrl,
        actualUrl: commandActualUrl,
        title: commandTitle,
        loadedBuilt: builtCommandUiLoaded,
        reactRendered: commandReactRendered,
      },
    },
    rendererDiagnostics: {
      shell: shellDiagnostics,
      overlay: overlayDiagnostics,
      command: commandDiagnostics,
    },
    shellIpc: {
      getState: ipcGetState,
      toggleTabBar: ipcToggleTabBar,
      toggleTabBarOrientation: ipcToggleTabBarOrientation,
      splitPane: ipcSplitPane,
      resizeGutter: ipcResizeGutter,
      dragOverlaySnapshot: ipcDragOverlaySnapshot,
      dragCancelPreserves: ipcDragCancelPreserves,
      dragCommitMutates: ipcDragCommitMutates,
      ...shellIpc,
    },
    slice2: slice2Report,
    linkDrag: linkDragReport,
    dockIcon: {
      path: dockIconPath,
      loaded: dockIconLoaded,
      size: dockIconSize,
    },
    glass: {
      backend: glassBackend,
      paneViewInsetApplied,
    },
    trafficLightPositions,
    drm: {
      ecsAvailable: drm.ecsAvailable,
      componentsReady: drm.componentsReady,
      componentsReadyMs: drm.componentsReadyMs,
      componentsError: drm.componentsError,
      componentsStatus: drm.componentsStatus,
      liveComponentsStatus,
      widevine: drm.widevine,
      userAgent: drm.userAgent,
      userAgentApplied: appliedUserAgent,
      userAgentIsStandardChrome: !drm.userAgent.includes('Electron') && drm.userAgent.includes('Chrome/'),
    },
    baseWindow: {
      created: baseWindowCreated,
      setWindowButtonPositionAvailable: windowButtonPositionAvailable,
      contentSize: { width: mainContentWidth, height: mainContentHeight },
    },
    webContentsView: {
      created: webContentsViewCreated,
      shellBridgeExposed: chromeBridgeExposed,
      ...paneCapabilities,
    },
    overlayWindow: {
      created: overlayCreated,
      setIgnoreMouseEventsAvailable: overlayIgnoreMouseEventsAvailable,
      overlayBridgeExposed,
      bounds: { width: overlayWidth, height: overlayHeight },
    },
    widevineEme: emeResult,
    gpuFeatureStatus,
    notes,
  };

  const text = `TILDE_SMOKE_CHECK_RESULT_BEGIN\n${JSON.stringify(report, null, 2)}\nTILDE_SMOKE_CHECK_RESULT_END\n`;
  await new Promise<void>((resolve) => {
    process.stdout.write(text, () => resolve());
  });

  return ok;
}
