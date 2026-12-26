/**
 * Tilde desktop entrypoint.
 *
 * Boot order: app.whenReady() -> initDrm() (castLabs ECS Widevine components +
 * standard Chrome User-Agent) -> main BaseWindow. Supports `--smoke-check` for
 * deterministic headless verification.
 */

import { app, nativeImage, nativeTheme, screen, session, type WebContents } from 'electron';
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type { WorkspaceState } from '@tilde/tiling-core';
import { installAppMenu } from './app-menu';
import { applyEarlyBrowserIdentity } from './browser-identity';
import { DownloadManager } from './download-manager';
import { getDrmStatus, initDrm } from './drm';
import { runDrmVerify } from './drm-verify';
import type {
  TransferredPanePayload,
  TransferredTabPayload,
} from './engine-adapter';
import {
  createExtensionManager,
  SHELL_SESSION_PARTITION,
  type ExtensionManager,
} from './extensions';
import {
  MemorySaverScheduler,
  type MemorySaverConfig,
  type SleepCandidatePane,
} from './memory-saver';
import {
  checkDevWorkspaceBundleFreshness,
  formatStaleBundleWarning,
  resolveDockIconPath,
} from './paths';
import { createPermissionManager, type PermissionManager } from './permission-manager';
import { createSiteDataManager, type SiteDataManager } from './site-data-manager';
import { runSmokeCheck } from './smoke-check';
import type { Rect } from '../shared/contract';
import {
  createBrowsingStore,
  createPermissionsStore,
  createSettingsStore,
  createWorkspaceStore,
  type BrowsingStore,
  type PermissionsStore,
  type PersistedWindowStateInput,
  type PersistedWorkspaceExtras,
  type RestoredWorkspaceResult,
  type SettingsStore,
  type TildeSettings,
  type WorkspaceStore,
} from './storage';
import {
  createTilingCoreWorkspaceController,
  createWorkspaceStateFromPaneTransfer,
  createWorkspaceStateFromTabTransfer,
} from './tiling-core-controller';
import {
  MainWindow,
  mainWindowRegistry,
  registerShellIpcHandlers,
} from './window-manager';
import { computeCascadedWindowBounds } from './window-registry';

const SMOKE_CHECK = process.argv.includes('--smoke-check');
const VERIFY_DRM = process.argv.includes('--verify-drm');

let isolatedSmokeUserDataDir: string | null = null;
if (SMOKE_CHECK) {
  const defaultUserDataDir = app.getPath('userData');
  isolatedSmokeUserDataDir = mkdtempSync(path.join(tmpdir(), 'tilde-smoke-userdata-'));
  // Seed cached Widevine CDM if present so isolated smoke runs stay fast and never
  // contend with a live Tilde profile's LevelDB/Storage locks or clear user data.
  const cachedWidevine = path.join(defaultUserDataDir, 'WidevineCdm');
  if (existsSync(cachedWidevine)) {
    try {
      cpSync(cachedWidevine, path.join(isolatedSmokeUserDataDir, 'WidevineCdm'), {
        recursive: true,
      });
    } catch {
      // castLabs ECS will download Widevine CDM into the isolated profile if needed.
    }
  }
  app.setPath('userData', isolatedSmokeUserDataDir);
}

app.setName('Tilde');
// Apply reduced Chrome User-Agent fallback and Chromium flags before app.whenReady()
// so every subsequent WebContentsView and OAuth popup inherits a consistent identity.
applyEarlyBrowserIdentity({ log: (message) => console.log(`[tilde:identity] ${message}`) });

let workspaceStore: WorkspaceStore | null = null;
let browsingStore: BrowsingStore | null = null;
let settingsStore: SettingsStore | null = null;
let permissionsStore: PermissionsStore | null = null;
let permissionManager: PermissionManager | null = null;
let detachPermissionSession: (() => void) | null = null;
let siteDataManager: SiteDataManager | null = null;
let memorySaver: MemorySaverScheduler | null = null;
let unsubscribeSettingsSync: (() => void) | null = null;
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

function toMemorySaverConfig(settings: TildeSettings): MemorySaverConfig {
  return {
    enabled: settings.memorySaver.enabled,
    idleTimeoutMinutes: settings.memorySaver.idleTimeoutMinutes,
    excludedDomains: [...settings.memorySaver.excludedDomains],
    neverSleepPinned: settings.memorySaver.neverSleepPinned,
    neverSleepAudible: settings.memorySaver.neverSleepAudible,
  };
}

function propagateSettingsToServices(next: TildeSettings, previous?: TildeSettings): void {
  downloadManager?.updateSettings({
    downloadDir: next.general.downloadDirectory,
    askWhereToSave: next.general.askWhereToSave,
  });

  if (memorySaver) {
    const memoryConfig = toMemorySaverConfig(next);
    memorySaver.updateConfig(memoryConfig);
    if (memoryConfig.enabled && !memorySaver.isStarted()) {
      memorySaver.start();
    } else if (!memoryConfig.enabled && memorySaver.isRunning()) {
      memorySaver.stop();
    }
  }

  for (const win of mainWindowRegistry.getAllWindows()) {
    if (win.isDestroyed()) continue;
    win.controller.setSearchSettings({
      searchEngine: next.general.searchEngine,
      customSearchUrl: next.general.customSearchUrl,
      newPaneUrl: next.general.homepageUrl,
      blankLinkTarget: next.general.newLinkBehavior,
    });
    if (
      previous &&
      previous.appearance.paneHeaderAutoHide !== next.appearance.paneHeaderAutoHide &&
      win.isPaneHeaderAutoHide() !== next.appearance.paneHeaderAutoHide
    ) {
      win.setPaneHeaderAutoHide(next.appearance.paneHeaderAutoHide);
    }
  }
}

interface SharedServices {
  workspace: WorkspaceStore;
  browsing: BrowsingStore;
  settings: SettingsStore;
  permissions: PermissionsStore;
  permissionManager: PermissionManager;
  siteData: SiteDataManager;
  memorySaver: MemorySaverScheduler;
}

function ensureStores(): SharedServices {
  const dataDir = process.env.TILDE_DATA_DIR?.trim() || undefined;
  const dataDirOptions = dataDir ? { dataDir } : {};

  if (!workspaceStore) {
    workspaceStore = createWorkspaceStore({
      ...dataDirOptions,
      log: (message) => console.log(message),
    });
    restoredWindows = workspaceStore.loadWindows();
  }
  if (!browsingStore) {
    browsingStore = createBrowsingStore({
      ...dataDirOptions,
      log: (message) => console.log(message),
    });
  }
  if (!settingsStore) {
    settingsStore = createSettingsStore({
      ...dataDirOptions,
      log: (message) => console.log(message),
    });
  }
  if (!permissionsStore) {
    permissionsStore = createPermissionsStore({
      ...dataDirOptions,
      log: (message) => console.log(message),
    });
  }
  if (!downloadManager) {
    downloadManager = new DownloadManager({
      settingsStore,
      log: (message) => console.log(`[tilde:downloads] ${message}`),
    });
  }
  if (!permissionManager) {
    permissionManager = createPermissionManager({
      store: permissionsStore,
      log: (message) => console.log(`[tilde:permissions] ${message}`),
    });
    detachPermissionSession = permissionManager.attachToSession(
      session.defaultSession,
      (webContents) => {
        if (!webContents) return null;
        const match = mainWindowRegistry.resolvePaneForSender(webContents as WebContents);
        return match?.paneId ?? null;
      },
    );
  }
  if (!siteDataManager) {
    const browsingSession = session.defaultSession;
    const shellSession = session.fromPartition(SHELL_SESSION_PARTITION);
    siteDataManager = createSiteDataManager({
      session: browsingSession,
      forbiddenSessions: [shellSession],
      browsingStore,
      clearCompletedDownloads: () => downloadManager?.clearCompleted() ?? 0,
      log: (message) => console.log(`[tilde:site-data] ${message}`),
    });
  }
  if (!memorySaver) {
    memorySaver = new MemorySaverScheduler({
      config: toMemorySaverConfig(settingsStore.get()),
      getCandidatePanes: () => {
        const candidates: SleepCandidatePane[] = [];
        for (const win of mainWindowRegistry.getAllWindows()) {
          if (win.isDestroyed()) continue;
          candidates.push(...win.getMemorySaverCandidates());
        }
        return candidates;
      },
      onSleepPanes: (paneIds) => {
        const pending = new Set(paneIds);
        for (const win of mainWindowRegistry.getAllWindows()) {
          if (win.isDestroyed()) continue;
          const windowPaneIds = new Set(win.controller.getAllPaneIds());
          for (const paneId of paneIds) {
            if (!pending.has(paneId) || !windowPaneIds.has(paneId)) continue;
            win.paneViews.discardPaneView(paneId);
            pending.delete(paneId);
          }
        }
      },
    });
    memorySaver.start();
  }
  if (!unsubscribeSettingsSync) {
    unsubscribeSettingsSync = settingsStore.onChange((next, previous) => {
      propagateSettingsToServices(next, previous);
    });
  }

  return {
    workspace: workspaceStore,
    browsing: browsingStore,
    settings: settingsStore,
    permissions: permissionsStore,
    permissionManager,
    siteData: siteDataManager,
    memorySaver,
  };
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
    memorySaver?.stop();
  } catch (error) {
    console.error('[tilde] failed stopping memory saver on quit:', error);
  }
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
  // SettingsStore and PermissionsStore write atomically on every mutation;
  // invoke optional flush hooks if present to keep quit teardown symmetric.
  try {
    (settingsStore as { flush?: () => void } | null)?.flush?.();
  } catch (error) {
    console.error('[tilde] failed flushing settings store on quit:', error);
  }
  try {
    (permissionsStore as { flush?: () => void } | null)?.flush?.();
  } catch (error) {
    console.error('[tilde] failed flushing permissions store on quit:', error);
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
  const {
    browsing,
    settings,
    permissionManager: sharedPermissionManager,
    siteData,
    memorySaver: sharedMemorySaver,
  } = ensureStores();
  const activeSettings = settings.get();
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
    searchSettings: {
      searchEngine: activeSettings.general.searchEngine,
      customSearchUrl: activeSettings.general.customSearchUrl,
      newPaneUrl: activeSettings.general.homepageUrl,
      blankLinkTarget: activeSettings.general.newLinkBehavior,
    },
    onStatePersist: () => {
      scheduleWorkspaceSave();
    },
  });
  if (!options.initialState) {
    controller.setTabBarMode(activeSettings.appearance.defaultTabBarMode);
  }
  const initialPaneHeaderAutoHide =
    typeof options.paneHeaderAutoHide === 'boolean'
      ? options.paneHeaderAutoHide
      : activeSettings.appearance.paneHeaderAutoHide;
  controller.setPaneHeaderAutoHide(initialPaneHeaderAutoHide);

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
    settingsStore: settings,
    siteDataManager: siteData,
    permissionManager: sharedPermissionManager,
    memorySaver: sharedMemorySaver,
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
    paneHeaderAutoHide: initialPaneHeaderAutoHide,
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

function installApplicationMenu(): void {
  const withFocusedWindow = (action: (win: MainWindow) => void) => (): void => {
    const win = mainWindowRegistry.getFocusedWindow();
    if (win && !win.isDestroyed()) {
      action(win);
    }
  };

  installAppMenu(
    {
      openSettings: (section) => withFocusedWindow((win) => win.openSettings(section))(),
      newWindow: () => {
        const focused = mainWindowRegistry.getFocusedWindow();
        createMainWindow({
          cascadeFrom: focused,
          ...(focused ? { paneHeaderAutoHide: focused.isPaneHeaderAutoHide() } : {}),
        });
      },
      newTab: withFocusedWindow((win) => win.createTab()),
      duplicateTab: withFocusedWindow((win) => {
        win.duplicateTab();
      }),
      renameTab: withFocusedWindow((win) => {
        win.beginRenameActiveTab();
      }),
      duplicatePane: withFocusedWindow((win) => {
        win.duplicatePane();
      }),
      toggleCommandBar: withFocusedWindow((win) => win.toggleCommandBar()),
      printPane: withFocusedWindow((win) => {
        void win.printPane();
      }),
      closeActivePaneOrTab: withFocusedWindow((win) => win.closeActivePaneOrTab()),
      closeWindow: withFocusedWindow((win) => win.closeWindow()),
      copyCurrentUrl: withFocusedWindow((win) => {
        win.copyPaneUrl();
      }),
      openFindInPage: withFocusedWindow((win) => win.openFindInPage()),
      stepFindInPage: (forward) => withFocusedWindow((win) => win.stepFindInPage(forward))(),
      focusUrlBar: withFocusedWindow((win) => win.focusActiveUrlBar()),
      reloadPane: withFocusedWindow((win) => win.reloadActivePane()),
      zoomIn: withFocusedWindow((win) => win.zoomInActivePane()),
      zoomOut: withFocusedWindow((win) => win.zoomOutActivePane()),
      resetZoom: withFocusedWindow((win) => win.resetZoomActivePane()),
      togglePaneMute: withFocusedWindow((win) => win.toggleActivePaneMute()),
      splitPane: (direction) => withFocusedWindow((win) => win.splitActivePane(direction))(),
      toggleFloatPane: withFocusedWindow((win) => win.toggleFloatActivePane()),
      toggleZoomPane: withFocusedWindow((win) => win.toggleZoomPane()),
      equalizeSplits: withFocusedWindow((win) => win.equalizeSplits()),
      rotateSplit: withFocusedWindow((win) => win.rotateSplit()),
      swapPane: (direction) => withFocusedWindow((win) => win.swapPane(direction))(),
      focusPaneInDirection: (direction) => withFocusedWindow((win) => win.focusPaneInDirection(direction))(),
      toggleTabBar: withFocusedWindow((win) => win.toggleTabBar()),
      toggleTabBarOrientation: withFocusedWindow((win) => win.toggleTabBarOrientation()),
      togglePaneHeaderAutoHide: withFocusedWindow((win) => win.togglePaneHeaderAutoHide()),
      sleepInactivePanesNow: withFocusedWindow((win) => {
        win.sleepInactivePanesNow();
      }),
      viewPageSource: withFocusedWindow((win) => {
        win.viewPaneSource();
      }),
      toggleDevTools: (mode) => withFocusedWindow((win) => win.toggleDevToolsActivePane(mode))(),
      goBack: withFocusedWindow((win) => win.goBackActivePane()),
      goForward: withFocusedWindow((win) => win.goForwardActivePane()),
      toggleBookmark: withFocusedWindow((win) => win.toggleBookmark()),
      reopenLastClosed: withFocusedWindow((win) => win.reopenLastClosed()),
      clearCurrentSiteData: withFocusedWindow((win) => {
        void win.clearCurrentSiteData();
      }),
      clearBrowsingData: withFocusedWindow((win) => win.openSettings('privacy')),
      clearCache: withFocusedWindow((win) => {
        void win.clearCacheNow();
      }),
      selectNextTab: withFocusedWindow((win) => win.cycleTab(1)),
      selectPreviousTab: withFocusedWindow((win) => win.cycleTab(-1)),
      togglePinActiveTab: withFocusedWindow((win) => win.togglePinActiveTab()),
    },
    { appName: app.name },
  );
}

async function bootstrap(): Promise<void> {
  await app.whenReady();

  // Tilde is a dark shell: keep the window glass smoked in system Light mode too.
  nativeTheme.themeSource = 'dark';

  const staleWorkspaceBundles =
    !app.isPackaged && !VERIFY_DRM ? checkDevWorkspaceBundleFreshness() : [];
  if (staleWorkspaceBundles.length > 0) {
    console.error(formatStaleBundleWarning(staleWorkspaceBundles));
  }

  const drmStatus = await initDrm({ log: (message) => console.log(`[tilde:drm] ${message}`) });

  if (SMOKE_CHECK) {
    const rawTimeoutMs = Number(process.env.TILDE_SMOKE_TIMEOUT_MS);
    const smokeTimeoutMs =
      Number.isFinite(rawTimeoutMs) && rawTimeoutMs >= 10_000 ? rawTimeoutMs : 180_000;
    const cleanupSmokeDir = (): void => {
      if (isolatedSmokeUserDataDir) {
        try {
          rmSync(isolatedSmokeUserDataDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    };
    const watchdog = setTimeout(() => {
      console.error(
        `[tilde:smoke] FATAL: smoke-check exceeded ${smokeTimeoutMs}ms watchdog timeout; exiting.`,
      );
      cleanupSmokeDir();
      app.exit(124);
    }, smokeTimeoutMs);

    let ok = false;
    try {
      ok = await runSmokeCheck({
        drmStatus,
        preloadPath: shellPreloadPath(),
        overlayPreloadPath: overlayPreloadPath(),
        commandPreloadPath: commandPreloadPath(),
        panePreloadPath: panePreloadPath(),
      });
    } finally {
      clearTimeout(watchdog);
      cleanupSmokeDir();
    }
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
  const services = ensureStores();
  registerShellIpcHandlers();

  const initialSettings = services.settings.get();
  if (initialSettings.general.startupBehavior === 'restore' && restoredWindows.length > 0) {
    for (const restored of restoredWindows) {
      createMainWindow({
        initialState: restored.state,
        initialWindowBounds: restored.windowBounds,
        paneHeaderAutoHide: restored.paneHeaderAutoHide,
      });
    }
  } else {
    const startupUrl =
      initialSettings.general.startupBehavior === 'homepage'
        ? initialSettings.general.homepageUrl.trim() || undefined
        : undefined;
    createMainWindow({
      ...(startupUrl ? { initialUrl: startupUrl } : {}),
    });
  }

  installApplicationMenu();

  const initialWindow = mainWindowRegistry.getFocusedWindow();
  if (staleWorkspaceBundles.length > 0 && initialWindow && !initialWindow.isDestroyed()) {
    initialWindow.pushToast(
      'Stale UI/core build detected — run "pnpm build" and relaunch',
      'warning',
      8000,
    );
  }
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
    unsubscribeSettingsSync?.();
    unsubscribeSettingsSync = null;
    memorySaver?.dispose();
    detachPermissionSession?.();
    detachPermissionSession = null;
    permissionManager?.dispose();
    permissionsStore?.dispose();
    settingsStore?.dispose();
    downloadManager?.dispose();
    extensionManager?.dispose();
  });
}

const gotLock = SMOKE_CHECK || VERIFY_DRM || app.requestSingleInstanceLock();
if (!gotLock) {
  console.error(
    '[tilde] another Tilde instance is already running; focusing existing instance and exiting. Quit the running Tilde process (⌘Q) before relaunching to run a new build.',
  );
  app.quit();
} else {
  bootstrap().catch((error: unknown) => {
    console.error('[tilde] failed to start:', error);
    app.exit(1);
  });
}
