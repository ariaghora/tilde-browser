/**
 * Tilde desktop entrypoint.
 *
 * Boot order: app.whenReady() -> initDrm() (castLabs ECS Widevine components +
 * standard Chrome User-Agent) -> main BaseWindow. Supports `--smoke-check` for
 * deterministic headless verification.
 */

import { app, nativeImage, nativeTheme, screen } from 'electron';
import * as path from 'node:path';
import type { WorkspaceState } from '@tilde/tiling-core';
import { applyEarlyBrowserIdentity } from './browser-identity';
import { DownloadManager } from './download-manager';
import { getDrmStatus, initDrm } from './drm';
import { runDrmVerify } from './drm-verify';
import type {
  TransferredPanePayload,
  TransferredTabPayload,
} from './engine-adapter';
import { createExtensionManager, type ExtensionManager } from './extensions';
import { resolveDockIconPath } from './paths';
import { runSmokeCheck } from './smoke-check';
import type { Rect } from '../shared/contract';
import {
  createBrowsingStore,
  createWorkspaceStore,
  type BrowsingStore,
  type PersistedWindowStateInput,
  type PersistedWorkspaceExtras,
  type RestoredWorkspaceResult,
  type WorkspaceStore,
} from './storage';
import {
  createTilingCoreWorkspaceController,
  createWorkspaceStateFromPaneTransfer,
  createWorkspaceStateFromTabTransfer,
} from './tiling-core-controller';
import {
  buildApplicationMenu,
  MainWindow,
  mainWindowRegistry,
  registerShellIpcHandlers,
} from './window-manager';
import { computeCascadedWindowBounds } from './window-registry';

const SMOKE_CHECK = process.argv.includes('--smoke-check');
const VERIFY_DRM = process.argv.includes('--verify-drm');

app.setName('Tilde');
// Apply reduced Chrome User-Agent fallback and Chromium flags before app.whenReady()
// so every subsequent WebContentsView and OAuth popup inherits a consistent identity.
applyEarlyBrowserIdentity({ log: (message) => console.log(`[tilde:identity] ${message}`) });

let workspaceStore: WorkspaceStore | null = null;
let browsingStore: BrowsingStore | null = null;
let extensionManager: ExtensionManager | null = null;
let downloadManager: DownloadManager | null = null;
let restoredWindows: RestoredWorkspaceResult[] = [];
const windowExtrasById = new Map<number, PersistedWorkspaceExtras>();
let lastClosedWindowEntry: PersistedWindowStateInput | null = null;
let quitFlushed = false;
let appQuitting = false;
const pendingExternalUrls: string[] = [];

function isOpenableExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function handleExternalUrl(rawUrl: string): void {
  if (!isOpenableExternalUrl(rawUrl)) return;
  const target = mainWindowRegistry.getFocusedWindow();
  if (!target || target.isDestroyed()) {
    pendingExternalUrls.push(rawUrl);
    return;
  }
  target.controller.createTab({ url: rawUrl });
  target.window.show();
  target.window.focus();
}

app.on('open-url', (event, url) => {
  event.preventDefault();
  handleExternalUrl(url);
});

function shellPreloadPath(): string {
  return path.join(__dirname, '../preload/shell-preload.js');
}

function overlayPreloadPath(): string {
  return path.join(__dirname, '../preload/overlay-preload.js');
}

function commandPreloadPath(): string {
  return path.join(__dirname, '../preload/command-preload.js');
}

function panePreloadPath(): string {
  return path.join(__dirname, '../preload/pane-preload.js');
}

function applyDockIcon(): void {
  if (process.platform !== 'darwin') return;
  try {
    const iconPath = resolveDockIconPath();
    if (!iconPath) return;
    const image = nativeImage.createFromPath(iconPath);
    if (image.isEmpty()) return;
    const dock = (app as unknown as { dock?: { setIcon?: (icon: unknown) => void } }).dock;
    dock?.setIcon?.(image);
  } catch (error) {
    console.log(`[tilde] could not set dock icon: ${String(error)}`);
  }
}

function ensureStores(): { workspace: WorkspaceStore; browsing: BrowsingStore } {
  if (!workspaceStore) {
    workspaceStore = createWorkspaceStore({
      log: (message) => console.log(message),
    });
    restoredWindows = workspaceStore.loadWindows();
  }
  if (!browsingStore) {
    browsingStore = createBrowsingStore({
      log: (message) => console.log(message),
    });
  }
  if (!downloadManager) {
    downloadManager = new DownloadManager({
      log: (message) => console.log(`[tilde:downloads] ${message}`),
    });
  }
  return { workspace: workspaceStore, browsing: browsingStore };
}

function collectWindowPersistenceEntries(): PersistedWindowStateInput[] {
  const openWindows = mainWindowRegistry.getAllWindows();
  const entries: PersistedWindowStateInput[] = [];
  for (const win of openWindows) {
    const state = win.controller.getWorkspaceState?.();
    if (!state) continue;
    const cachedExtras = windowExtrasById.get(win.windowId) ?? {};
    const extras: PersistedWorkspaceExtras = {
      ...cachedExtras,
      paneHeaderAutoHide: win.isPaneHeaderAutoHide(),
      ...(win.isFullScreenActive() ? {} : { windowBounds: win.getWindowBounds() }),
    };
    entries.push({ state, extras });
  }
  return entries;
}

function scheduleWorkspaceSave(): void {
  if (!workspaceStore) return;
  const entries = collectWindowPersistenceEntries();
  if (entries.length === 0) return;
  workspaceStore.saveWindows(entries);
}

function flushPersistenceOnQuit(): void {
  if (quitFlushed) return;
  quitFlushed = true;
  try {
    const entries = collectWindowPersistenceEntries();
    if (workspaceStore && entries.length > 0) {
      workspaceStore.saveWindowsNow(entries);
    } else if (workspaceStore && lastClosedWindowEntry) {
      workspaceStore.saveWindowsNow([lastClosedWindowEntry]);
    } else {
      workspaceStore?.flush();
    }
  } catch (error) {
    console.error('[tilde] failed flushing workspace store on quit:', error);
  }
  try {
    browsingStore?.flush();
  } catch (error) {
    console.error('[tilde] failed flushing browsing store on quit:', error);
  }
}

interface CreateMainWindowOptions {
  initialState?: WorkspaceState;
  initialUrl?: string;
  initialWindowBounds?: Rect;
  paneHeaderAutoHide?: boolean;
  cascadeFrom?: MainWindow | null;
}

function createMainWindow(options: CreateMainWindowOptions = {}): MainWindow {
  const { browsing } = ensureStores();
  let initialBounds = options.initialWindowBounds;
  if (!initialBounds && options.cascadeFrom && !options.cascadeFrom.isDestroyed()) {
    const sourceBounds = options.cascadeFrom.getWindowBounds();
    let workArea: Rect | null = null;
    try {
      const display = screen.getDisplayMatching(sourceBounds);
      workArea = {
        x: display.workArea.x,
        y: display.workArea.y,
        width: display.workArea.width,
        height: display.workArea.height,
      };
    } catch {
      workArea = null;
    }
    initialBounds = computeCascadedWindowBounds(sourceBounds, workArea);
  }

  const controller = createTilingCoreWorkspaceController({
    initialState: options.initialState,
    initialUrl:
      options.initialState ? undefined : options.initialUrl ?? (process.env.TILDE_HOME_URL || undefined),
    onStatePersist: () => {
      scheduleWorkspaceSave();
    },
  });
  if (typeof options.paneHeaderAutoHide === 'boolean') {
    controller.setPaneHeaderAutoHide(options.paneHeaderAutoHide);
  }

  const win = new MainWindow({
    controller,
    preloadPath: shellPreloadPath(),
    overlayPreloadPath: overlayPreloadPath(),
    commandPreloadPath: commandPreloadPath(),
    panePreloadPath: panePreloadPath(),
    userAgent: getDrmStatus().userAgent,
    browsingStore: browsing,
    extensionManager: extensionManager ?? undefined,
    downloadManager: downloadManager ?? undefined,
    initialWindowBounds: initialBounds,
    onWindowBoundsChange: (bounds) => {
      const prev = windowExtrasById.get(win.windowId) ?? {};
      windowExtrasById.set(win.windowId, { ...prev, windowBounds: bounds });
      scheduleWorkspaceSave();
    },
    onPaneHeaderAutoHideChange: (enabled) => {
      const prev = windowExtrasById.get(win.windowId) ?? {};
      windowExtrasById.set(win.windowId, { ...prev, paneHeaderAutoHide: enabled });
      scheduleWorkspaceSave();
    },
    onRequestNewWindow: (sourceWin) => {
      createMainWindow({
        cascadeFrom: sourceWin,
        paneHeaderAutoHide: sourceWin.isPaneHeaderAutoHide(),
      });
    },
    onDetachTabToNewWindow: (payload: TransferredTabPayload, bounds: Rect, sourceWin: MainWindow) => {
      const detachedState = createWorkspaceStateFromTabTransfer(payload, {
        tabBarMode: sourceWin.controller.getSnapshot().tabBarMode,
        paneHeaderAutoHide: sourceWin.isPaneHeaderAutoHide(),
      });
      createMainWindow({
        initialState: detachedState,
        initialWindowBounds: bounds,
        paneHeaderAutoHide: sourceWin.isPaneHeaderAutoHide(),
      });
    },
    onDetachPaneToNewWindow: (payload: TransferredPanePayload, bounds: Rect, sourceWin: MainWindow) => {
      const detachedState = createWorkspaceStateFromPaneTransfer(payload, {
        tabBarMode: sourceWin.controller.getSnapshot().tabBarMode,
        paneHeaderAutoHide: sourceWin.isPaneHeaderAutoHide(),
      });
      createMainWindow({
        initialState: detachedState,
        initialWindowBounds: bounds,
        paneHeaderAutoHide: sourceWin.isPaneHeaderAutoHide(),
      });
    },
    show: true,
  });

  windowExtrasById.set(win.windowId, {
    ...(typeof options.paneHeaderAutoHide === 'boolean'
      ? { paneHeaderAutoHide: options.paneHeaderAutoHide }
      : {}),
    ...(initialBounds ? { windowBounds: initialBounds } : {}),
  });

  win.window.on('close', () => {
    const state = win.controller.getWorkspaceState?.();
    if (state) {
      lastClosedWindowEntry = {
        state,
        extras: {
          ...(windowExtrasById.get(win.windowId) ?? {}),
          paneHeaderAutoHide: win.isPaneHeaderAutoHide(),
          ...(win.isFullScreenActive() ? {} : { windowBounds: win.getWindowBounds() }),
        },
      };
    }
  });

  win.onClosed = () => {
    windowExtrasById.delete(win.windowId);
    if (!appQuitting) {
      scheduleWorkspaceSave();
    }
  };

  scheduleWorkspaceSave();
  return win;
}

async function bootstrap(): Promise<void> {
  await app.whenReady();

  // Tilde is a dark shell: keep the window glass smoked in system Light mode too.
  nativeTheme.themeSource = 'dark';

  const drmStatus = await initDrm({ log: (message) => console.log(`[tilde:drm] ${message}`) });

  if (SMOKE_CHECK) {
    const ok = await runSmokeCheck({
      drmStatus,
      preloadPath: shellPreloadPath(),
      overlayPreloadPath: overlayPreloadPath(),
      commandPreloadPath: commandPreloadPath(),
      panePreloadPath: panePreloadPath(),
    });
    app.exit(ok ? 0 : 1);
    return;
  }

  if (VERIFY_DRM) {
    const ok = await runDrmVerify({ drmStatus });
    app.exit(ok ? 0 : 1);
    return;
  }

  // Load persisted Chrome extensions into the persistent browsing session after
  // Widevine CDM initialization so DRM and extension runtimes coexist cleanly.
  extensionManager = createExtensionManager({
    getParentWindow: () => {
      const focused = mainWindowRegistry.getFocusedWindow();
      return focused && !focused.isDestroyed() ? focused.window : null;
    },
    log: (message) => console.log(`[tilde:extensions] ${message}`),
  });
  try {
    await extensionManager.initialize();
  } catch (error) {
    console.error('[tilde:extensions] failed initializing extension registry:', error);
  }

  applyDockIcon();
  registerShellIpcHandlers();
  ensureStores();

  if (restoredWindows.length > 0) {
    for (const restored of restoredWindows) {
      createMainWindow({
        initialState: restored.state,
        initialWindowBounds: restored.windowBounds,
        paneHeaderAutoHide: restored.paneHeaderAutoHide,
      });
    }
  } else {
    createMainWindow();
  }

  buildApplicationMenu(() => mainWindowRegistry.getFocusedWindow(), {
    onNewWindow: () => {
      const focused = mainWindowRegistry.getFocusedWindow();
      createMainWindow({
        cascadeFrom: focused,
        ...(focused ? { paneHeaderAutoHide: focused.isPaneHeaderAutoHide() } : {}),
      });
    },
  });

  const initialWindow = mainWindowRegistry.getFocusedWindow();
  if (pendingExternalUrls.length > 0 && initialWindow) {
    const urls = pendingExternalUrls.splice(0, pendingExternalUrls.length);
    for (const url of urls) {
      initialWindow.controller.createTab({ url });
    }
    initialWindow.window.show();
    initialWindow.window.focus();
  }

  app.on('second-instance', () => {
    const focused = mainWindowRegistry.getFocusedWindow();
    if (!focused) {
      createMainWindow();
      return;
    }
    if (!focused.isDestroyed()) {
      focused.window.show();
      focused.window.focus();
    }
  });

  app.on('activate', () => {
    if (mainWindowRegistry.size === 0) {
      createMainWindow();
    }
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', () => {
    appQuitting = true;
    flushPersistenceOnQuit();
  });

  app.on('will-quit', () => {
    appQuitting = true;
    flushPersistenceOnQuit();
    downloadManager?.dispose();
    extensionManager?.dispose();
  });
}

const gotLock = SMOKE_CHECK || VERIFY_DRM || app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  bootstrap().catch((error: unknown) => {
    console.error('[tilde] failed to start:', error);
    app.exit(1);
  });
}
