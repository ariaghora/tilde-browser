/**
 * Tilde desktop entrypoint.
 *
 * Boot order: app.whenReady() -> initDrm() (castLabs ECS Widevine components +
 * standard Chrome User-Agent) -> main BaseWindow. Supports `--smoke-check` for
 * deterministic headless verification.
 */

import { app, nativeImage, nativeTheme } from 'electron';
import * as path from 'node:path';
import type { WorkspaceState } from '@tilde/tiling-core';
import { applyEarlyBrowserIdentity } from './browser-identity';
import { getDrmStatus, initDrm } from './drm';
import { runDrmVerify } from './drm-verify';
import type { WorkspaceController } from './engine-adapter';
import { createExtensionManager, type ExtensionManager } from './extensions';
import { resolveDockIconPath } from './paths';
import { runSmokeCheck } from './smoke-check';
import {
  createBrowsingStore,
  createWorkspaceStore,
  type BrowsingStore,
  type PersistedWorkspaceExtras,
  type RestoredWorkspaceResult,
  type WorkspaceStore,
} from './storage';
import { createTilingCoreWorkspaceController } from './tiling-core-controller';
import {
  buildApplicationMenu,
  MainWindow,
  registerShellIpcHandlers,
  setActiveMainWindow,
} from './window-manager';

const SMOKE_CHECK = process.argv.includes('--smoke-check');
const VERIFY_DRM = process.argv.includes('--verify-drm');

app.setName('Tilde');
// Apply reduced Chrome User-Agent fallback and Chromium flags before app.whenReady()
// so every subsequent WebContentsView and OAuth popup inherits a consistent identity.
applyEarlyBrowserIdentity({ log: (message) => console.log(`[tilde:identity] ${message}`) });

let controller: WorkspaceController | null = null;
let mainWindow: MainWindow | null = null;
let workspaceStore: WorkspaceStore | null = null;
let browsingStore: BrowsingStore | null = null;
let extensionManager: ExtensionManager | null = null;
let restoredWorkspace: RestoredWorkspaceResult | null = null;
let latestWorkspaceExtras: PersistedWorkspaceExtras = {};
let quitFlushed = false;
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
  if (!mainWindow || mainWindow.window.isDestroyed()) {
    pendingExternalUrls.push(rawUrl);
    return;
  }
  ensureController().createTab({ url: rawUrl });
  mainWindow.window.show();
  mainWindow.window.focus();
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
    restoredWorkspace = workspaceStore.load();
    if (restoredWorkspace) {
      latestWorkspaceExtras = {
        ...(typeof restoredWorkspace.paneHeaderAutoHide === 'boolean'
          ? { paneHeaderAutoHide: restoredWorkspace.paneHeaderAutoHide }
          : {}),
        ...(restoredWorkspace.windowBounds
          ? { windowBounds: restoredWorkspace.windowBounds }
          : {}),
      };
    }
  }
  if (!browsingStore) {
    browsingStore = createBrowsingStore({
      log: (message) => console.log(message),
    });
  }
  return { workspace: workspaceStore, browsing: browsingStore };
}

function scheduleWorkspaceSave(state?: WorkspaceState): void {
  if (!workspaceStore) return;
  const current = state ?? controller?.getWorkspaceState?.();
  if (!current) return;
  workspaceStore.save(current, latestWorkspaceExtras);
}

function flushPersistenceOnQuit(): void {
  if (quitFlushed) return;
  quitFlushed = true;
  try {
    const state = controller?.getWorkspaceState?.();
    if (workspaceStore && state) {
      if (mainWindow && !mainWindow.window.isDestroyed()) {
        latestWorkspaceExtras = {
          ...latestWorkspaceExtras,
          paneHeaderAutoHide: mainWindow.isPaneHeaderAutoHide(),
          windowBounds: mainWindow.getWindowBounds(),
        };
      }
      workspaceStore.saveNow(state, latestWorkspaceExtras);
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

function ensureController(): WorkspaceController {
  if (!controller) {
    ensureStores();
    controller = createTilingCoreWorkspaceController({
      initialState: restoredWorkspace?.state,
      initialUrl: restoredWorkspace ? undefined : process.env.TILDE_HOME_URL || undefined,
      onStatePersist: (state) => {
        scheduleWorkspaceSave(state);
      },
    });
  }
  return controller;
}

function createMainWindow(): MainWindow {
  const { browsing } = ensureStores();
  const win = new MainWindow({
    controller: ensureController(),
    preloadPath: shellPreloadPath(),
    overlayPreloadPath: overlayPreloadPath(),
    commandPreloadPath: commandPreloadPath(),
    panePreloadPath: panePreloadPath(),
    userAgent: getDrmStatus().userAgent,
    browsingStore: browsing,
    extensionManager: extensionManager ?? undefined,
    initialWindowBounds: latestWorkspaceExtras.windowBounds,
    onWindowBoundsChange: (bounds) => {
      latestWorkspaceExtras = { ...latestWorkspaceExtras, windowBounds: bounds };
      scheduleWorkspaceSave();
    },
    onPaneHeaderAutoHideChange: (enabled) => {
      latestWorkspaceExtras = { ...latestWorkspaceExtras, paneHeaderAutoHide: enabled };
      scheduleWorkspaceSave();
    },
    show: true,
  });
  mainWindow = win;
  setActiveMainWindow(win);
  win.onClosed = () => {
    if (mainWindow === win) mainWindow = null;
    setActiveMainWindow(null);
  };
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
    getParentWindow: () =>
      mainWindow && !mainWindow.window.isDestroyed() ? mainWindow.window : null,
    log: (message) => console.log(`[tilde:extensions] ${message}`),
  });
  try {
    await extensionManager.initialize();
  } catch (error) {
    console.error('[tilde:extensions] failed initializing extension registry:', error);
  }

  applyDockIcon();
  registerShellIpcHandlers();
  createMainWindow();
  buildApplicationMenu(() => mainWindow);

  if (pendingExternalUrls.length > 0 && mainWindow) {
    const urls = pendingExternalUrls.splice(0, pendingExternalUrls.length);
    for (const url of urls) {
      ensureController().createTab({ url });
    }
    mainWindow.window.show();
    mainWindow.window.focus();
  }

  app.on('second-instance', () => {
    if (!mainWindow) return;
    const win = mainWindow.window;
    if (!win.isDestroyed()) {
      win.show();
      win.focus();
    }
  });

  app.on('activate', () => {
    if (!mainWindow) createMainWindow();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', () => {
    flushPersistenceOnQuit();
  });

  app.on('will-quit', () => {
    flushPersistenceOnQuit();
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
