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
import { paneViewBoundsFor } from './pane-view-manager';
import { resolveDockIconPath, resolveUiEntryPath } from './paths';
import { createTilingCoreWorkspaceController } from './tiling-core-controller';
import { MainWindow, registerShellIpcHandlers, setActiveMainWindow } from './window-manager';
import type { DragOverlaySnapshot, WorkspaceSnapshot } from '../shared/contract';

export interface SmokeCheckOptions {
  drmStatus: DrmStatus;
  preloadPath: string;
  overlayPreloadPath: string;
  commandPreloadPath?: string;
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
  let shellExpectedUrl = '';
  let overlayExpectedUrl = '';
  let shellActualUrl = '';
  let overlayActualUrl = '';
  let shellTitle = '';
  let overlayTitle = '';
  let builtShellUiLoaded = false;
  let builtOverlayUiLoaded = false;
  let shellReactRendered = false;
  let overlayReactRendered = false;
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
    if (builtShellPath) shellExpectedUrl = pathToFileURL(builtShellPath).href;
    if (builtOverlayPath) overlayExpectedUrl = pathToFileURL(builtOverlayPath).href;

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
          overlayState = await evaluate<DragOverlaySnapshot | null>(
            overlayWc,
            'window.tildeOverlay.getDragState()',
          );
          overlayEvents = await evaluate<Array<DragOverlaySnapshot | null>>(
            overlayWc,
            'window.__tildeOverlayEvents || []',
          );
          overlayReactRendered = await waitForAsync(
            async () => evaluate<boolean>(overlayWc, "Boolean(document.querySelector('.overlay-root'))"),
            2000,
            50,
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
      await delay(80);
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

    // Widevine EME capability from a file:// page (secure context).
    try {
      writeFileSync(
        tempHtml,
        '<!doctype html><html><head><meta charset="utf-8"><title>tilde-smoke</title></head><body>smoke</body></html>',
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
        emeResult = loaded
          ? await requestWidevine(paneWc)
          : { supported: false, error: 'pane page did not load file:// smoke page' };
      } else {
        emeResult = { supported: false, error: 'pane webContents was not created' };
      }
    } catch (error) {
      emeResult = { supported: false, error: String(error) };
    }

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
    chromeConsoleClean: shellDiagnostics.consoleErrors.length === 0,
    overlayConsoleClean: overlayDiagnostics.consoleErrors.length === 0,
    chromeNoPageCrash: shellDiagnostics.pageCrashes.length === 0,
    overlayNoPageCrash: overlayDiagnostics.pageCrashes.length === 0,
    rendererLoadFailuresClean:
      shellDiagnostics.loadFailures.length === 0 && overlayDiagnostics.loadFailures.length === 0,
    chromeBridgeExposed,
    overlayBridgeExposed,
    shellReactRendered,
    overlayReactRendered,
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
    },
    rendererDiagnostics: {
      shell: shellDiagnostics,
      overlay: overlayDiagnostics,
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
