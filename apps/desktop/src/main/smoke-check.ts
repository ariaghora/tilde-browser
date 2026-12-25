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
import { resolveDockIconPath, resolveUiEntryPath } from './paths';
import { createTilingCoreWorkspaceController } from './tiling-core-controller';
import { MainWindow, registerShellIpcHandlers, setActiveMainWindow } from './window-manager';
import type { DragOverlaySnapshot, WorkspaceSnapshot } from '../shared/contract';

export interface SmokeCheckOptions {
  drmStatus: DrmStatus;
  preloadPath: string;
  overlayPreloadPath: string;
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
  let emeResult: EmeResult = { supported: false, reason: 'not run' };
  let appliedUserAgent = '';
  let gpuFeatureStatus: Record<string, unknown> | null = null;

  const tempHtml = path.join(tmpdir(), `tilde-smoke-${process.pid}.html`);

  try {
    const controller = createFallbackWorkspaceController({ initialUrl: 'about:blank' });
    mainWindow = new MainWindow({
      controller,
      preloadPath: options.preloadPath,
      overlayPreloadPath: options.overlayPreloadPath,
      userAgent: drm.userAgent,
      show: false,
      log,
    });
    setActiveMainWindow(mainWindow);
    registerShellIpcHandlers();

    const win = mainWindow.window;
    baseWindowCreated = win instanceof BaseWindow;
    const contentBounds = win.getContentBounds();
    mainContentWidth = contentBounds.width;
    mainContentHeight = contentBounds.height;
    webContentsViewCreated = mainWindow.chromeView instanceof WebContentsView;
    windowButtonPositionAvailable =
      typeof (win as unknown as { setWindowButtonPosition?: unknown }).setWindowButtonPosition === 'function';

    await withTimeout(mainWindow.chromeReady, 8000, undefined);
    await delay(200);

    try {
      const bridgeType = await mainWindow.chromeView.webContents.executeJavaScript('typeof window.tilde', true);
      chromeBridgeExposed = bridgeType === 'object';
    } catch (error) {
      notes.push(`shell bridge check failed: ${String(error)}`);
    }

    paneCapabilities = mainWindow.paneViews.getCapabilities();
    notes.push(
      paneCapabilities.borderRadiusSupported && paneCapabilities.borderRadiusApplied
        ? `WebContentsView.setBorderRadius(${paneCapabilities.borderRadiusRadius}) supported and applied. Content rect begins below the 28 pt header: bottom corners clip to the 12 pt island frame, top corners reveal the island fill painted by the chrome view behind the pane view.`
        : 'WebContentsView.setBorderRadius support could not be confirmed on this Electron build.',
    );

    // Exercise the drag overlay path (suppresses pane views, shows child window).
    const paneId = controller.getSnapshot().activePaneId;
    controller.beginPaneDrag(paneId, 420, 320);
    controller.updatePaneDrag(520, 380, false);
    mainWindow.overlay.ensureWindow();
    await withTimeout(mainWindow.overlay.waitForReady(), 8000, undefined);
    await delay(200);

    const overlayWin = mainWindow.overlay.getWindow();
    overlayCreated = overlayWin !== null && !overlayWin.isDestroyed();
    if (overlayWin && overlayCreated) {
      overlayIgnoreMouseEventsAvailable =
        typeof (overlayWin as unknown as { setIgnoreMouseEvents?: unknown }).setIgnoreMouseEvents === 'function';
      const overlayBounds = overlayWin.getBounds();
      overlayWidth = overlayBounds.width;
      overlayHeight = overlayBounds.height;
      try {
        const overlayBridgeType = await overlayWin.webContents.executeJavaScript(
          'typeof window.tildeOverlay',
          true,
        );
        overlayBridgeExposed = overlayBridgeType === 'object';
      } catch (error) {
        notes.push(`overlay bridge check failed: ${String(error)}`);
      }
      notes.push(
        `Overlay child BrowserWindow created (transparent, hasShadow=false, focusable=false, resizable=false, movable=false, skipTaskbar=true, setIgnoreMouseEvents(true)); bounds ${overlayWidth}x${overlayHeight} vs main content ${mainContentWidth}x${mainContentHeight}.`,
      );
    } else {
      notes.push('Overlay child BrowserWindow was not created.');
    }
    controller.endPaneDrag(true);
    await delay(100);

    // Widevine EME capability from a file:// page (secure context).
    try {
      writeFileSync(
        tempHtml,
        '<!doctype html><html><head><meta charset="utf-8"><title>tilde-smoke</title></head><body>smoke</body></html>',
        'utf8',
      );
      const fileUrl = pathToFileURL(tempHtml).toString();
      const snapshot = controller.getSnapshot();
      controller.navigatePane(snapshot.activePaneId, fileUrl);
      const paneWc = await waitForPaneWebContents(mainWindow, snapshot.activePaneId, 4000);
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
  } finally {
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
    baseWindowCreated,
    webContentsViewCreated,
    chromeBridgeExposed,
    overlayCreated,
    overlayBridgeExposed,
    borderRadiusSupported: paneCapabilities.borderRadiusSupported,
    borderRadiusApplied: paneCapabilities.borderRadiusApplied,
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
