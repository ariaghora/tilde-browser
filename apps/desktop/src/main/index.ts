/**
 * Tilde desktop entrypoint.
 *
 * Boot order: app.whenReady() -> initDrm() (castLabs ECS Widevine components +
 * standard Chrome User-Agent) -> main BaseWindow. Supports `--smoke-check` for
 * deterministic headless verification.
 */

import {
  app,
  nativeImage,
  nativeTheme,
  screen,
  session,
  type Session as ElectronSession,
  type WebContents,
} from 'electron';
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { WorkspaceState } from '@tilde/tiling-core';
import { installAppMenu } from './app-menu';
import { applyEarlyBrowserIdentity } from './browser-identity';
import { getDrmStatus, initDrm } from './drm';
import { runDrmVerify } from './drm-verify';
import type {
  TransferredPanePayload,
  TransferredTabPayload,
} from './engine-adapter';
import { SHELL_SESSION_PARTITION } from './extensions';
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
import {
  createProfileRuntimeManager,
  type ProfileRuntimeManager,
} from './profile-runtime';
import { runSmokeCheck } from './smoke-check';
import { formatSuiteList, parseSmokeCliArgs } from './smoke/suites';
import { createAppUpdaterManager, type AppUpdaterManager } from './updater';
import {
  createTranslationService,
  type TranslationService,
} from './translation-service';
import {
  configureMacTouchIdWebAuthn,
  createWebAuthnManager,
  type WebAuthnFrameLike,
  type WebAuthnManager,
  type WebAuthnResolvedTarget,
} from './webauthn';
import { resolveBleScannerBinaryPath } from './webauthn-hybrid';
import type {
  CreateProfileInput,
  ProfileSummary,
  Rect,
  ResolvedTheme,
  ThemePreference,
  UpdateProfileInput,
  UpdateStatusSnapshot,
} from '../shared/contract';
import {
  createProfileStore,
  createSettingsStore,
  DEFAULT_PROFILE_ID,
  type PersistedWindowStateInput,
  type PersistedWorkspaceExtras,
  type ProfileStore,
  type SettingsStore,
  type TildeSettings,
} from './storage';
import {
  createTilingCoreWorkspaceController,
  createWorkspaceStateFromPaneTransfer,
  createWorkspaceStateFromTabTransfer,
  resolveInitialWindowUrl,
} from './tiling-core-controller';
import {
  MainWindow,
  mainWindowRegistry,
  normalizeProfileAvatarIcon,
  registerShellIpcHandlers,
  setProfileIpcHandlers,
  setUpdateIpcHandlers,
} from './window-manager';
import { computeCascadedWindowBounds } from './window-registry';

const SMOKE_CHECK = process.argv.includes('--smoke-check');
const VERIFY_DRM = process.argv.includes('--verify-drm');
const SMOKE_CLI = parseSmokeCliArgs(process.argv, process.env);

function hideDockForHeadlessMode(): void {
  if (process.platform !== 'darwin') return;
  try {
    const dock = (app as unknown as { dock?: { hide?: () => void } }).dock;
    dock?.hide?.();
  } catch {
    // ignore
  }
}

if (SMOKE_CLI.listSuites) {
  console.log(formatSuiteList());
  app.exit(0);
}

if (SMOKE_CHECK && !SMOKE_CLI.ok) {
  console.error(`[tilde:smoke] ${SMOKE_CLI.error}`);
  app.exit(1);
}

if (SMOKE_CHECK || VERIFY_DRM) {
  hideDockForHeadlessMode();
}

let isolatedSmokeUserDataDir: string | null = null;
if (SMOKE_CHECK) {
  const defaultUserDataDir = app.getPath('userData');
  isolatedSmokeUserDataDir = mkdtempSync(path.join(tmpdir(), 'tilde-smoke-userdata-'));
  // Seed cached Widevine CDM if present so isolated smoke runs stay fast and never
  // contend with a live Tilde profile's LevelDB/Storage locks or clear user data.
  const cachedWidevine = path.join(defaultUserDataDir, 'WidevineCdm');
  if (SMOKE_CLI.needsDrm && existsSync(cachedWidevine)) {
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

// Enable Chromium renderer sandboxing app-wide when not explicitly suppressed via
// `--no-sandbox` (or headless smoke/DRM runners) so MV3 Chrome extension service
// workers always spawn inside sandboxed renderer processes and execute session preloads.
if (!process.argv.includes('--no-sandbox') && !SMOKE_CHECK && !VERIFY_DRM) {
  app.enableSandbox();
}

app.setName('Tilde');
// Apply reduced Chrome User-Agent fallback and Chromium flags before app.whenReady()
// so every subsequent WebContentsView and OAuth popup inherits a consistent identity.
applyEarlyBrowserIdentity({ log: (message) => console.log(`[tilde:identity] ${message}`) });

let settingsStore: SettingsStore | null = null;
let profileStore: ProfileStore | null = null;
let profileRuntimeManager: ProfileRuntimeManager | null = null;
let memorySaver: MemorySaverScheduler | null = null;
let updaterManager: AppUpdaterManager | null = null;
let webAuthnManager: WebAuthnManager | null = null;
let translationService: TranslationService | null = null;
let unsubscribeSettingsSync: (() => void) | null = null;
let unsubscribeProfileStore: (() => void) | null = null;
let unsubscribeUpdater: (() => void) | null = null;
let nativeThemeListener: (() => void) | null = null;
let lastBroadcastResolvedTheme: ResolvedTheme | null = null;
const windowExtrasById = new Map<number, PersistedWorkspaceExtras>();
const lastClosedWindowEntryByProfile = new Map<string, PersistedWindowStateInput>();
const profileLastUsedAt = new Map<string, number>();
const deletingProfileIds = new Set<string>();
let lastMenuActiveProfileId: string | null = null;
let lastMenuUpdateReadyVersion: string | null = null;
let lastToastedUpdateVersion: string | null = null;
let quitFlushed = false;
let appQuitting = false;
let bootstrapReady = false;
let openingExternalUrlWindow: Promise<void> | null = null;
const pendingExternalUrls: string[] = [];
const OPENABLE_HTML_FILE_EXTENSIONS = new Set(['.html', '.htm', '.xhtml', '.xht']);

function isOpenableExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function toOpenableHtmlFileUrl(filePath: string): string | null {
  if (typeof filePath !== 'string' || filePath.length === 0) return null;
  const ext = path.extname(filePath).toLowerCase();
  if (!OPENABLE_HTML_FILE_EXTENSIONS.has(ext)) return null;
  try {
    return pathToFileURL(filePath).href;
  } catch {
    return null;
  }
}

function drainPendingExternalUrls(target: MainWindow): void {
  if (target.isDestroyed() || pendingExternalUrls.length === 0) return;
  const urls = pendingExternalUrls.splice(0, pendingExternalUrls.length);
  for (const url of urls) {
    target.controller.createTab({ url });
  }
  target.window.show();
  target.window.focus();
}

function openExternalTargetUrl(url: string): void {
  if (appQuitting) return;
  const target = mainWindowRegistry.getFocusedWindow();
  if (target && !target.isDestroyed()) {
    target.controller.createTab({ url });
    target.window.show();
    target.window.focus();
    return;
  }

  pendingExternalUrls.push(url);
  if (!bootstrapReady || openingExternalUrlWindow) {
    return;
  }

  const services = ensureStores();
  const profileId = services.profiles.getLastActiveProfileId();
  openingExternalUrlWindow = openOrRestoreProfileWindows(profileId)
    .then((win) => {
      if (appQuitting) return;
      const resolvedTarget = !win.isDestroyed() ? win : mainWindowRegistry.getFocusedWindow();
      if (resolvedTarget && !resolvedTarget.isDestroyed()) {
        drainPendingExternalUrls(resolvedTarget);
      }
    })
    .catch((error) => {
      console.error('[tilde] failed opening window for external URL:', error);
    })
    .finally(() => {
      openingExternalUrlWindow = null;
      if (!appQuitting && pendingExternalUrls.length > 0) {
        const fallbackTarget = mainWindowRegistry.getFocusedWindow();
        if (fallbackTarget && !fallbackTarget.isDestroyed()) {
          drainPendingExternalUrls(fallbackTarget);
        }
      }
    });
}

function handleExternalUrl(rawUrl: string): void {
  if (!isOpenableExternalUrl(rawUrl)) return;
  openExternalTargetUrl(rawUrl);
}

function handleExternalFile(filePath: string): void {
  const fileUrl = toOpenableHtmlFileUrl(filePath);
  if (!fileUrl) return;
  openExternalTargetUrl(fileUrl);
}

app.on('open-url', (event, url) => {
  event.preventDefault();
  handleExternalUrl(url);
});

app.on('open-file', (event, filePath) => {
  event.preventDefault();
  handleExternalFile(filePath);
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

function getResolvedTheme(): ResolvedTheme {
  return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
}

function broadcastResolvedThemeToWindows(): void {
  const resolved = getResolvedTheme();
  if (resolved === lastBroadcastResolvedTheme) return;
  lastBroadcastResolvedTheme = resolved;
  for (const win of mainWindowRegistry.getAllWindows()) {
    if (win.isDestroyed()) continue;
    win.setResolvedTheme(resolved);
  }
}

function syncNativeThemeSource(preference: ThemePreference): void {
  const nextSource: ThemePreference =
    preference === 'light' || preference === 'dark' ? preference : 'system';
  if (nativeTheme.themeSource !== nextSource) {
    nativeTheme.themeSource = nextSource;
  }
  broadcastResolvedThemeToWindows();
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
  if (!previous || previous.appearance.theme !== next.appearance.theme) {
    syncNativeThemeSource(next.appearance.theme);
  }

  if (profileRuntimeManager) {
    for (const runtime of profileRuntimeManager.getLoadedRuntimes()) {
      runtime.downloadManager.updateSettings({
        downloadDir: next.general.downloadDirectory,
        askWhereToSave: next.general.askWhereToSave,
      });
      runtime.passwordManager.updateConfig(next.passwords);
    }
  }

  if (memorySaver) {
    const memoryConfig = toMemorySaverConfig(next);
    memorySaver.updateConfig(memoryConfig);
    if (memoryConfig.enabled && !memorySaver.isStarted()) {
      memorySaver.start();
    } else if (!memoryConfig.enabled && memorySaver.isRunning()) {
      memorySaver.stop();
    }
  }

  if (updaterManager) {
    updaterManager.setAutoCheckEnabled(next.general.autoCheckUpdates);
  }

  if (translationService) {
    translationService.updateConfig(next.translation);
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
      (!previous || previous.appearance.defaultTabBarMode !== next.appearance.defaultTabBarMode) &&
      win.controller.getSnapshot().tabBarMode !== next.appearance.defaultTabBarMode
    ) {
      win.controller.setTabBarMode(next.appearance.defaultTabBarMode);
    }
    if (
      (!previous || previous.appearance.paneHeaderAutoHide !== next.appearance.paneHeaderAutoHide) &&
      win.isPaneHeaderAutoHide() !== next.appearance.paneHeaderAutoHide
    ) {
      win.setPaneHeaderAutoHide(next.appearance.paneHeaderAutoHide);
    }
    if (
      !previous ||
      previous.appearance.defaultZoomFactor !== next.appearance.defaultZoomFactor
    ) {
      win.paneViews.setDefaultZoomFactor(next.appearance.defaultZoomFactor);
    }
    if (!previous || previous.passwords.enabled !== next.passwords.enabled) {
      win.paneViews.setPasswordManagerEnabled(next.passwords.enabled);
    }
  }
}

interface SharedServices {
  settings: SettingsStore;
  profiles: ProfileStore;
  runtimes: ProfileRuntimeManager;
  memorySaver: MemorySaverScheduler;
  updater: AppUpdaterManager;
  webAuthn: WebAuthnManager;
  translation: TranslationService;
}

function initializeWebAuthnManager(): WebAuthnManager {
  if (webAuthnManager) return webAuthnManager;
  const capabilityStatus = configureMacTouchIdWebAuthn({
    app,
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    log: (message) => console.log(`[tilde:webauthn] ${message}`),
  });
  const scannerBinaryPath = resolveBleScannerBinaryPath();
  console.log(
    scannerBinaryPath
      ? `[tilde:webauthn] Hybrid passkey BLE scanner ready (${scannerBinaryPath}).`
      : '[tilde:webauthn] Hybrid passkey BLE scanner binary not found; QR Bluetooth scanning will report unavailable.',
  );
  webAuthnManager = createWebAuthnManager({
    capabilityStatus,
    ...(scannerBinaryPath ? { scannerBinaryPath } : {}),
    resolveNativeWindowHandle: (windowId) => {
      if (typeof windowId !== 'number') return null;
      const win = mainWindowRegistry.getWindowById(windowId);
      if (!win || win.isDestroyed()) return null;
      return win.getNativeWindowHandle();
    },
    log: (message) => console.log(`[tilde:webauthn] ${message}`),
  });
  const fullStatus = webAuthnManager.getCapabilityStatus();
  console.log(
    `[tilde:webauthn] Native macOS iCloud Keychain passkey addon: loaded=${Boolean(fullStatus.nativeAddonLoaded)}, entitled=${Boolean(fullStatus.icloudKeychainEntitled)}, auth=${fullStatus.icloudKeychainAuthorizationState ?? 'unsupported'}.`,
  );
  return webAuthnManager;
}

function resolveWebAuthnTarget(
  frame: WebAuthnFrameLike | null | undefined,
  profileId: string,
): WebAuthnResolvedTarget {
  const allWindows = mainWindowRegistry.getAllWindows();

  if (frame) {
    const frameUrl = typeof frame.url === 'string' ? frame.url.trim().toLowerCase() : '';
    if (frameUrl.startsWith('file:') || frameUrl.startsWith('devtools:')) {
      return { windowId: null, paneId: null, reject: true };
    }
    for (const win of allWindows) {
      if (win.isDestroyed()) continue;
      if (win.isShellFrame(frame)) {
        return { windowId: null, paneId: null, reject: true };
      }
    }
    const profileWindows = mainWindowRegistry.getWindowsByProfile(profileId);
    for (const win of profileWindows) {
      if (win.isDestroyed()) continue;
      const paneId = win.getPaneIdForFrame(frame);
      if (paneId) {
        return { windowId: win.windowId, paneId };
      }
    }
    for (const win of allWindows) {
      if (win.isDestroyed() || win.profileId !== profileId) continue;
      const paneId = win.getPaneIdForFrame(frame);
      if (paneId) {
        return { windowId: win.windowId, paneId };
      }
    }
  }

  const fallbackWin =
    mainWindowRegistry.getFocusedWindowForProfile(profileId) ??
    mainWindowRegistry.getFocusedWindow();
  if (fallbackWin && !fallbackWin.isDestroyed()) {
    const activePaneId = fallbackWin.controller.getSnapshot().activePaneId || null;
    return { windowId: fallbackWin.windowId, paneId: activePaneId };
  }
  return { windowId: null, paneId: null, reject: true };
}

function ensureStores(): SharedServices {
  const dataDir = process.env.TILDE_DATA_DIR?.trim() || undefined;
  const dataDirOptions = dataDir ? { dataDir } : {};

  if (!settingsStore) {
    settingsStore = createSettingsStore({
      ...dataDirOptions,
      log: (message) => console.log(message),
    });
  }
  if (!profileStore) {
    profileStore = createProfileStore({
      ...dataDirOptions,
      log: (message) => console.log(message),
    });
    profileLastUsedAt.set(profileStore.getLastActiveProfileId(), Date.now());
  }
  const sharedWebAuthn = initializeWebAuthnManager();
  if (!profileRuntimeManager) {
    const shellSession = session.fromPartition(SHELL_SESSION_PARTITION);
    profileRuntimeManager = createProfileRuntimeManager({
      ...dataDirOptions,
      settingsStore,
      shellSession,
      webAuthnManager: sharedWebAuthn,
      resolveWebAuthnTarget: (frame, profileId) => resolveWebAuthnTarget(frame, profileId),
      resolvePaneId: (webContents, profileId) => {
        if (!webContents) return null;
        const match = mainWindowRegistry.resolvePaneForSender(webContents as WebContents);
        if (!match || match.window.profileId !== profileId) return null;
        return match.paneId;
      },
      resolveProfileTabIds: (profileId) =>
        mainWindowRegistry
          .getWindowsByProfile(profileId)
          .filter((win) => !win.isDestroyed())
          .flatMap((win) => win.getChromeTabs().map((tab) => tab.id)),
      getParentWindow: (profileId) => {
        const focused =
          mainWindowRegistry.getFocusedWindowForProfile(profileId) ??
          mainWindowRegistry.getFocusedWindow();
        return focused && !focused.isDestroyed() ? focused.window : null;
      },
      log: (message) => console.log(`[tilde:profiles] ${message}`),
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
  if (!updaterManager) {
    updaterManager = createAppUpdaterManager({
      currentVersion: app.getVersion(),
      isPackaged: app.isPackaged,
      platform: process.platform,
      arch: process.arch,
      autoCheckEnabled: settingsStore.get().general.autoCheckUpdates,
      log: (message) => console.log(`[tilde:updater] ${message}`),
    });
  }
  if (!translationService) {
    const dispatchToPane = (
      paneId: string,
      dispatch: (win: MainWindow) => boolean,
    ): void => {
      for (const win of mainWindowRegistry.getAllWindows()) {
        if (win.isDestroyed()) continue;
        if (dispatch(win)) return;
      }
    };
    translationService = createTranslationService({
      settingsStore,
      paneMessenger: {
        sendExtractSample: (paneId, payload) => {
          dispatchToPane(paneId, (win) =>
            win.paneViews.sendTranslationExtractSample(paneId, payload),
          );
        },
        sendStart: (paneId, payload) => {
          dispatchToPane(paneId, (win) =>
            win.paneViews.sendTranslationStart(paneId, payload),
          );
        },
        sendApplyBatch: (paneId, payload) => {
          dispatchToPane(paneId, (win) =>
            win.paneViews.sendTranslationApplyBatch(paneId, payload),
          );
        },
        sendSetMode: (paneId, payload) => {
          dispatchToPane(paneId, (win) =>
            win.paneViews.sendTranslationSetMode(paneId, payload),
          );
        },
        sendRevert: (paneId, payload) => {
          dispatchToPane(paneId, (win) =>
            win.paneViews.sendTranslationRevert(paneId, payload),
          );
        },
      },
      log: (message) => console.log(message),
    });
  }
  if (!unsubscribeUpdater) {
    unsubscribeUpdater = updaterManager.onChange((status) => {
      handleUpdateStatusChange(status);
    });
  }
  if (!unsubscribeSettingsSync) {
    unsubscribeSettingsSync = settingsStore.onChange((next, previous) => {
      propagateSettingsToServices(next, previous);
    });
  }
  if (!unsubscribeProfileStore) {
    unsubscribeProfileStore = profileStore.onChange(() => {
      broadcastProfileUpdates();
      installApplicationMenu();
    });
  }

  return {
    settings: settingsStore,
    profiles: profileStore,
    runtimes: profileRuntimeManager,
    memorySaver,
    updater: updaterManager,
    webAuthn: sharedWebAuthn,
    translation: translationService,
  };
}

function getUpdateReadyVersion(status?: UpdateStatusSnapshot | null): string | null {
  if (!status || status.state !== 'downloaded') return null;
  const candidate = status.availableVersion?.trim() || status.releaseName?.trim() || '';
  return candidate.length > 0 ? candidate : null;
}

function broadcastUpdateStatus(status?: UpdateStatusSnapshot): void {
  const snapshot = status ?? updaterManager?.getStatus();
  for (const win of mainWindowRegistry.getAllWindows()) {
    if (win.isDestroyed()) continue;
    win.pushUpdateStatus(snapshot);
  }
}

function handleUpdateStatusChange(status: UpdateStatusSnapshot): void {
  broadcastUpdateStatus(status);

  const nextReadyVersion = getUpdateReadyVersion(status);
  if (nextReadyVersion !== lastMenuUpdateReadyVersion) {
    lastMenuUpdateReadyVersion = nextReadyVersion;
    installApplicationMenu();
  }

  if (status.state === 'downloaded') {
    const versionKey = status.availableVersion?.trim() || status.releaseName?.trim() || 'latest';
    if (versionKey !== lastToastedUpdateVersion) {
      lastToastedUpdateVersion = versionKey;
      const target =
        mainWindowRegistry.getFocusedWindow() ??
        mainWindowRegistry.getAllWindows().find((win) => !win.isDestroyed()) ??
        null;
      if (target && !target.isDestroyed()) {
        const cleanVersion = status.availableVersion?.trim().replace(/^v/i, '') ?? '';
        const title = cleanVersion ? `Update ready: Tilde v${cleanVersion}` : 'Update ready';
        target.pushToast(
          `${title} — Restart from Tilde menu or Settings → About`,
          'neutral',
          8000,
        );
      }
    }
  }
}

function triggerQuitAndInstallUpdate(): boolean {
  if (!updaterManager) return false;
  if (updaterManager.getStatus().state !== 'downloaded') {
    return updaterManager.quitAndInstall();
  }
  appQuitting = true;
  flushPersistenceOnQuit();
  const started = updaterManager.quitAndInstall();
  if (!started) {
    appQuitting = false;
    quitFlushed = false;
  }
  return started;
}

function triggerCancelUpdateDownload(): boolean {
  if (!updaterManager) return false;
  const cancelled = updaterManager.cancelUpdateDownload();
  if (cancelled) {
    broadcastUpdateStatus(updaterManager.getStatus());
  }
  return cancelled;
}

function buildProfileSummaries(): ProfileSummary[] {
  const { profiles } = ensureStores();
  const records = profiles.list();
  const openWindows = mainWindowRegistry.getAllWindows();
  const windowCountByProfile = new Map<string, number>();
  const tabCountByProfile = new Map<string, number>();

  for (const win of openWindows) {
    if (win.isDestroyed()) continue;
    const pid = win.profileId;
    windowCountByProfile.set(pid, (windowCountByProfile.get(pid) ?? 0) + 1);
    tabCountByProfile.set(
      pid,
      (tabCountByProfile.get(pid) ?? 0) + win.controller.getSnapshot().tabs.length,
    );
  }

  return records.map((record) => ({
    id: record.id,
    name: record.name,
    icon: normalizeProfileAvatarIcon(record.icon),
    isDefault: record.isDefault,
    openWindowCount: windowCountByProfile.get(record.id) ?? 0,
    tabCount: tabCountByProfile.get(record.id) ?? 0,
    lastUsedAt: profileLastUsedAt.get(record.id) ?? 0,
  }));
}

function broadcastProfileUpdates(excludeWindowId?: number): void {
  for (const win of mainWindowRegistry.getAllWindows()) {
    if (win.isDestroyed()) continue;
    if (excludeWindowId !== undefined && win.windowId === excludeWindowId) continue;
    win.refreshProfileSnapshot();
  }
}

function collectWindowPersistenceEntries(profileId: string): PersistedWindowStateInput[] {
  const openWindows = mainWindowRegistry.getWindowsByProfile(profileId);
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

function scheduleWorkspaceSave(profileId: string): void {
  if (deletingProfileIds.has(profileId)) return;
  const runtime = profileRuntimeManager?.getRuntime(profileId);
  if (!runtime) return;
  const entries = collectWindowPersistenceEntries(profileId);
  if (entries.length === 0) return;
  runtime.workspaceStore.saveWindows(entries);
}

function flushPersistenceOnQuit(): void {
  if (quitFlushed) return;
  quitFlushed = true;
  try {
    memorySaver?.stop();
  } catch (error) {
    console.error('[tilde] failed stopping memory saver on quit:', error);
  }
  if (profileRuntimeManager) {
    for (const runtime of profileRuntimeManager.getLoadedRuntimes()) {
      if (deletingProfileIds.has(runtime.profileId)) continue;
      try {
        const entries = collectWindowPersistenceEntries(runtime.profileId);
        if (entries.length > 0) {
          runtime.workspaceStore.saveWindowsNow(entries);
        } else {
          const lastClosed = lastClosedWindowEntryByProfile.get(runtime.profileId);
          if (lastClosed) {
            runtime.workspaceStore.saveWindowsNow([lastClosed]);
          } else {
            runtime.workspaceStore.flush();
          }
        }
      } catch (error) {
        console.error(
          `[tilde] failed flushing workspace store on quit for profile "${runtime.profileId}":`,
          error,
        );
      }
      try {
        runtime.browsingStore.flush();
      } catch (error) {
        console.error(
          `[tilde] failed flushing browsing store on quit for profile "${runtime.profileId}":`,
          error,
        );
      }
    }
  }
  // SettingsStore and PermissionsStore write atomically on every mutation;
  // invoke optional flush hooks if present to keep quit teardown symmetric.
  try {
    (settingsStore as { flush?: () => void } | null)?.flush?.();
  } catch (error) {
    console.error('[tilde] failed flushing settings store on quit:', error);
  }
}

interface CreateMainWindowOptions {
  profileId?: string;
  initialState?: WorkspaceState;
  initialUrl?: string;
  initialWindowBounds?: Rect;
  paneHeaderAutoHide?: boolean;
  cascadeFrom?: MainWindow | null;
}

function createMainWindow(options: CreateMainWindowOptions = {}): MainWindow {
  const {
    settings,
    profiles,
    runtimes,
    memorySaver: sharedMemorySaver,
    updater,
    webAuthn: sharedWebAuthn,
    translation: sharedTranslation,
  } = ensureStores();
  const requestedProfileId = options.profileId?.trim() || DEFAULT_PROFILE_ID;
  const profileId = profiles.get(requestedProfileId) ? requestedProfileId : DEFAULT_PROFILE_ID;
  const runtime = runtimes.getOrCreateRuntime(profileId);
  void runtime.initializeExtensions().catch((error) => {
    console.error(`[tilde:extensions] failed initializing extensions for profile "${profileId}":`, error);
  });
  profileLastUsedAt.set(profileId, Date.now());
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

  const resolvedInitialUrl = options.initialState
    ? undefined
    : resolveInitialWindowUrl({
        explicitUrl: options.initialUrl,
        envHomeUrl: process.env.TILDE_HOME_URL,
        startupBehavior: activeSettings.general.startupBehavior,
        homepageUrl: activeSettings.general.homepageUrl,
      });

  const controller = createTilingCoreWorkspaceController({
    initialState: options.initialState,
    initialUrl: resolvedInitialUrl,
    searchSettings: {
      searchEngine: activeSettings.general.searchEngine,
      customSearchUrl: activeSettings.general.customSearchUrl,
      newPaneUrl: activeSettings.general.homepageUrl,
      blankLinkTarget: activeSettings.general.newLinkBehavior,
    },
    onStatePersist: () => {
      scheduleWorkspaceSave(profileId);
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
    profileId,
    browsingSession: runtime.session as ElectronSession,
    browsingStore: runtime.browsingStore,
    extensionManager: runtime.extensionManager,
    extensionActionStore: runtime.extensionActionStore,
    extensionContextMenus: runtime.extensionContextMenus,
    extensionWebNavigation: runtime.extensionWebNavigation,
    downloadManager: runtime.downloadManager,
    settingsStore: settings,
    siteDataManager: runtime.siteDataManager,
    permissionManager: runtime.permissionManager,
    passwordManager: runtime.passwordManager,
    memorySaver: sharedMemorySaver,
    webAuthnManager: sharedWebAuthn,
    translationService: sharedTranslation,
    initialWindowBounds: initialBounds,
    getProfilesSnapshot: () => buildProfileSummaries(),
    updateCallbacks: {
      getUpdateStatus: () => updater.getStatus(),
      checkForUpdates: () => updater.checkForUpdates({ manual: true }),
      quitAndInstallUpdate: () => triggerQuitAndInstallUpdate(),
      cancelUpdateDownload: () => triggerCancelUpdateDownload(),
    },
    onWindowBoundsChange: (bounds) => {
      const prev = windowExtrasById.get(win.windowId) ?? {};
      windowExtrasById.set(win.windowId, { ...prev, windowBounds: bounds });
      scheduleWorkspaceSave(profileId);
    },
    onPaneHeaderAutoHideChange: (enabled) => {
      const prev = windowExtrasById.get(win.windowId) ?? {};
      windowExtrasById.set(win.windowId, { ...prev, paneHeaderAutoHide: enabled });
      scheduleWorkspaceSave(profileId);
    },
    onTabCountChange: (sourceWin) => {
      broadcastProfileUpdates(sourceWin.windowId);
    },
    onWindowFocused: (focusedWin) => {
      profileLastUsedAt.set(focusedWin.profileId, Date.now());
      if (profiles.get(focusedWin.profileId)) {
        if (profiles.getLastActiveProfileId() !== focusedWin.profileId) {
          profiles.setLastActiveProfileId(focusedWin.profileId);
        } else if (lastMenuActiveProfileId !== focusedWin.profileId) {
          installApplicationMenu();
        }
      }
    },
    onRequestNewWindow: (sourceWin) => {
      createMainWindow({
        profileId: sourceWin.profileId,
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
        profileId: sourceWin.profileId,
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
        profileId: sourceWin.profileId,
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
    if (deletingProfileIds.has(profileId)) return;
    const state = win.controller.getWorkspaceState?.();
    if (state) {
      lastClosedWindowEntryByProfile.set(profileId, {
        state,
        extras: {
          ...(windowExtrasById.get(win.windowId) ?? {}),
          paneHeaderAutoHide: win.isPaneHeaderAutoHide(),
          ...(win.isFullScreenActive() ? {} : { windowBounds: win.getWindowBounds() }),
        },
      });
    }
  });

  win.onClosed = () => {
    windowExtrasById.delete(win.windowId);
    if (!appQuitting && !deletingProfileIds.has(profileId)) {
      const remainingForProfile = mainWindowRegistry.getWindowsByProfile(profileId);
      if (remainingForProfile.length > 0) {
        scheduleWorkspaceSave(profileId);
      } else {
        const lastClosed = lastClosedWindowEntryByProfile.get(profileId);
        const activeRuntime = profileRuntimeManager?.getRuntime(profileId);
        if (lastClosed && activeRuntime) {
          activeRuntime.workspaceStore.saveWindows([lastClosed]);
        }
      }
      broadcastProfileUpdates();
      installApplicationMenu();
    }
  };

  scheduleWorkspaceSave(profileId);
  broadcastProfileUpdates(win.windowId);
  installApplicationMenu();
  return win;
}

async function openOrRestoreProfileWindows(
  profileId: string,
  options: { cascadeFrom?: MainWindow | null } = {},
): Promise<MainWindow> {
  const { settings, profiles, runtimes } = ensureStores();
  const targetProfileId = profiles.get(profileId) ? profileId : DEFAULT_PROFILE_ID;
  const runtime = await runtimes.ensureProfileInitialized(targetProfileId);
  const activeSettings = settings.get();

  if (activeSettings.general.startupBehavior === 'restore') {
    const restored = runtime.workspaceStore.loadWindows();
    if (restored.length > 0) {
      let lastWin: MainWindow | null = null;
      for (const entry of restored) {
        lastWin = createMainWindow({
          profileId: targetProfileId,
          initialState: entry.state,
          initialWindowBounds: entry.windowBounds,
          paneHeaderAutoHide: entry.paneHeaderAutoHide,
        });
      }
      if (lastWin) return lastWin;
    }
  }

  return createMainWindow({
    profileId: targetProfileId,
    cascadeFrom: options.cascadeFrom ?? mainWindowRegistry.getFocusedWindow(),
  });
}

async function openProfileWindow(profileId: string): Promise<MainWindow> {
  const { profiles, runtimes } = ensureStores();
  if (!profiles.get(profileId)) {
    throw new Error(`Profile "${profileId}" does not exist.`);
  }
  await runtimes.ensureProfileInitialized(profileId);
  profileLastUsedAt.set(profileId, Date.now());
  profiles.setLastActiveProfileId(profileId);
  const cascadeFrom =
    mainWindowRegistry.getFocusedWindowForProfile(profileId) ??
    mainWindowRegistry.getFocusedWindow();
  const win = createMainWindow({
    profileId,
    cascadeFrom,
    ...(cascadeFrom ? { paneHeaderAutoHide: cascadeFrom.isPaneHeaderAutoHide() } : {}),
  });
  win.window.show();
  win.window.focus();
  broadcastProfileUpdates();
  installApplicationMenu();
  return win;
}

async function switchProfile(profileId: string): Promise<void> {
  const { profiles } = ensureStores();
  if (!profiles.get(profileId)) {
    throw new Error(`Profile "${profileId}" does not exist.`);
  }
  profileLastUsedAt.set(profileId, Date.now());
  profiles.setLastActiveProfileId(profileId);

  const existing = mainWindowRegistry.getFocusedWindowForProfile(profileId);
  if (existing && !existing.isDestroyed()) {
    try {
      if (existing.window.isMinimized?.()) {
        existing.window.restore?.();
      }
      existing.window.show();
      existing.window.focus();
    } catch {
      // ignore focus errors on closing/headless windows
    }
    mainWindowRegistry.setFocused(existing);
    broadcastProfileUpdates();
    installApplicationMenu();
    return;
  }

  const win = await openOrRestoreProfileWindows(profileId);
  win.window.show();
  win.window.focus();
  broadcastProfileUpdates();
  installApplicationMenu();
}

async function closeWindowsForProfile(profileId: string): Promise<void> {
  const targets = mainWindowRegistry.getWindowsByProfile(profileId);
  if (targets.length === 0) return;

  await Promise.all(
    targets.map(
      (win) =>
        new Promise<void>((resolve) => {
          if (win.isDestroyed()) {
            resolve();
            return;
          }
          let settled = false;
          const finish = (): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            try {
              if (!win.window.isDestroyed()) {
                win.window.destroy();
              }
            } catch {
              // ignore
            }
            finish();
          }, 2000);
          if (typeof timer.unref === 'function') timer.unref();
          win.window.once('closed', finish);
          win.closeWindow();
        }),
    ),
  );
}

async function deleteProfile(profileId: string): Promise<boolean> {
  const { profiles, runtimes } = ensureStores();
  if (profileId === DEFAULT_PROFILE_ID) {
    throw new Error('Cannot delete the default profile.');
  }
  if (!profiles.get(profileId)) {
    return false;
  }

  deletingProfileIds.add(profileId);
  try {
    await closeWindowsForProfile(profileId);
    lastClosedWindowEntryByProfile.delete(profileId);
    profileLastUsedAt.delete(profileId);
    profiles.delete(profileId);
    await runtimes.deleteProfileRuntime(profileId);
  } finally {
    deletingProfileIds.delete(profileId);
  }

  const remaining = mainWindowRegistry.getFocusedWindow();
  if (remaining && !remaining.isDestroyed()) {
    if (profiles.get(remaining.profileId)) {
      profiles.setLastActiveProfileId(remaining.profileId);
    }
    try {
      remaining.window.show();
      remaining.window.focus();
    } catch {
      // ignore
    }
  } else {
    profiles.setLastActiveProfileId(DEFAULT_PROFILE_ID);
    const fallbackWin = await openOrRestoreProfileWindows(DEFAULT_PROFILE_ID);
    fallbackWin.window.show();
    fallbackWin.window.focus();
  }

  broadcastProfileUpdates();
  installApplicationMenu();
  return true;
}

function installApplicationMenu(): void {
  const withFocusedWindow = (action: (win: MainWindow) => void) => (): void => {
    const win = mainWindowRegistry.getFocusedWindow();
    if (win && !win.isDestroyed()) {
      action(win);
    }
  };
  const activeProfileId =
    mainWindowRegistry.getFocusedWindow()?.profileId ??
    profileStore?.getLastActiveProfileId() ??
    DEFAULT_PROFILE_ID;
  lastMenuActiveProfileId = activeProfileId;
  const updateReadyVersion = getUpdateReadyVersion(updaterManager?.getStatus());
  lastMenuUpdateReadyVersion = updateReadyVersion;
  const menuProfiles = (profileStore?.list() ?? []).map((profile) => ({
    id: profile.id,
    name: profile.name,
    isDefault: profile.isDefault,
    isActive: profile.id === activeProfileId,
  }));

  installAppMenu(
    {
      openSettings: (section) => withFocusedWindow((win) => win.openSettings(section))(),
      checkForUpdates: () => {
        const focused = mainWindowRegistry.getFocusedWindow();
        if (focused && !focused.isDestroyed()) {
          focused.openSettings('about');
        } else {
          void openProfileWindow(activeProfileId)
            .then((win) => win.openSettings('about'))
            .catch((error) => {
              console.error('[tilde:updater] openSettings("about") failed:', error);
            });
        }
        void updaterManager?.checkForUpdates({ manual: true }).catch((error) => {
          console.error('[tilde:updater] manual checkForUpdates failed:', error);
        });
      },
      quitAndInstallUpdate: () => {
        triggerQuitAndInstallUpdate();
      },
      newWindow: () => {
        const focused = mainWindowRegistry.getFocusedWindow();
        createMainWindow({
          profileId: focused?.profileId ?? activeProfileId,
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
      hardReloadPane: withFocusedWindow((win) => win.hardReloadActivePane()),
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
      switchProfile: (profileId) => {
        void switchProfile(profileId).catch((error) => {
          console.error(`[tilde:profiles] switchProfile("${profileId}") failed:`, error);
        });
      },
      newProfileWindow: (profileId) => {
        const targetProfileId = profileId ?? activeProfileId;
        void openProfileWindow(targetProfileId).catch((error) => {
          console.error(`[tilde:profiles] openProfileWindow("${targetProfileId}") failed:`, error);
        });
      },
      manageProfiles: () => {
        const focused = mainWindowRegistry.getFocusedWindow();
        if (focused && !focused.isDestroyed()) {
          focused.openSettings('profiles');
        } else {
          void openProfileWindow(activeProfileId)
            .then((win) => win.openSettings('profiles'))
            .catch((error) => {
              console.error('[tilde:profiles] manageProfiles failed:', error);
            });
        }
      },
    },
    { appName: app.name, profiles: menuProfiles, activeProfileId, updateReadyVersion },
  );
}

async function bootstrap(): Promise<void> {
  await app.whenReady();

  if (SMOKE_CHECK || VERIFY_DRM) {
    hideDockForHeadlessMode();
  }

  const staleWorkspaceBundles =
    !app.isPackaged && !VERIFY_DRM ? checkDevWorkspaceBundleFreshness() : [];
  if (staleWorkspaceBundles.length > 0) {
    console.error(formatStaleBundleWarning(staleWorkspaceBundles));
  }

  const drmStatus = await initDrm({
    skipComponents: SMOKE_CHECK && !SMOKE_CLI.needsDrm,
    log: (message) => console.log(`[tilde:drm] ${message}`),
  });

  // Configure macOS Touch ID WebAuthn capability and initialize shared WebAuthnManager
  // early before creating any browsing profile sessions or windows.
  if (!SMOKE_CHECK && !VERIFY_DRM) {
    initializeWebAuthnManager();
  }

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
        suites: SMOKE_CLI.suites,
        allowVisibleWindows: SMOKE_CLI.allowVisibleWindows,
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

  applyDockIcon();
  const services = ensureStores();
  syncNativeThemeSource(services.settings.get().appearance.theme);
  if (!nativeThemeListener) {
    nativeThemeListener = () => {
      broadcastResolvedThemeToWindows();
    };
    nativeTheme.on('updated', nativeThemeListener);
  }

  setProfileIpcHandlers({
    listProfiles: () => buildProfileSummaries(),
    createProfile: async (input: CreateProfileInput) => {
      const created = services.profiles.create({
        name: input.name,
        ...(input.icon ? { icon: input.icon } : {}),
      });
      profileLastUsedAt.set(created.id, Date.now());
      if (input.openWindow) {
        await openProfileWindow(created.id);
      } else {
        broadcastProfileUpdates();
        installApplicationMenu();
      }
      return (
        buildProfileSummaries().find((entry) => entry.id === created.id) ?? {
          id: created.id,
          name: created.name,
          icon: normalizeProfileAvatarIcon(created.icon),
          isDefault: created.isDefault,
          openWindowCount: 0,
          tabCount: 0,
          lastUsedAt: profileLastUsedAt.get(created.id) ?? 0,
        }
      );
    },
    updateProfile: (profileId: string, patch: UpdateProfileInput) => {
      const updated = services.profiles.update(profileId, patch);
      broadcastProfileUpdates();
      installApplicationMenu();
      return (
        buildProfileSummaries().find((entry) => entry.id === updated.id) ?? {
          id: updated.id,
          name: updated.name,
          icon: normalizeProfileAvatarIcon(updated.icon),
          isDefault: updated.isDefault,
          openWindowCount: 0,
          tabCount: 0,
          lastUsedAt: profileLastUsedAt.get(updated.id) ?? 0,
        }
      );
    },
    deleteProfile: (profileId: string) => deleteProfile(profileId),
    switchProfile: (profileId: string) => switchProfile(profileId),
    openProfileWindow: async (profileId: string) => {
      await openProfileWindow(profileId);
    },
  });
  setUpdateIpcHandlers({
    getUpdateStatus: () => services.updater.getStatus(),
    checkForUpdates: () => services.updater.checkForUpdates({ manual: true }),
    quitAndInstallUpdate: () => triggerQuitAndInstallUpdate(),
    cancelUpdateDownload: () => triggerCancelUpdateDownload(),
  });
  registerShellIpcHandlers();

  const startupProfileId = services.profiles.getLastActiveProfileId();
  await openOrRestoreProfileWindows(startupProfileId);

  installApplicationMenu();

  if (!SMOKE_CHECK && !VERIFY_DRM) {
    services.updater.start();
  }

  bootstrapReady = true;

  const initialWindow = mainWindowRegistry.getFocusedWindow();
  if (staleWorkspaceBundles.length > 0 && initialWindow && !initialWindow.isDestroyed()) {
    initialWindow.pushToast(
      'Stale UI/core build detected — run "pnpm build" and relaunch',
      'warning',
      8000,
    );
  }
  if (initialWindow) {
    drainPendingExternalUrls(initialWindow);
  }

  app.on('second-instance', () => {
    const focused = mainWindowRegistry.getFocusedWindow();
    if (!focused) {
      if (!openingExternalUrlWindow) {
        void openOrRestoreProfileWindows(services.profiles.getLastActiveProfileId()).catch((error) => {
          console.error('[tilde] failed opening window on second-instance:', error);
        });
      }
      return;
    }
    if (!focused.isDestroyed()) {
      focused.window.show();
      focused.window.focus();
    }
  });

  app.on('activate', () => {
    if (mainWindowRegistry.size === 0 && !openingExternalUrlWindow) {
      void openOrRestoreProfileWindows(services.profiles.getLastActiveProfileId()).catch((error) => {
        console.error('[tilde] failed opening window on activate:', error);
      });
    }
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', () => {
    appQuitting = true;
    flushPersistenceOnQuit();
    if (webAuthnManager) {
      for (const win of mainWindowRegistry.getAllWindows()) {
        try {
          webAuthnManager.cancelForWindow(win.windowId);
        } catch {
          // ignore
        }
      }
    }
  });

  app.on('will-quit', () => {
    appQuitting = true;
    flushPersistenceOnQuit();
    if (nativeThemeListener) {
      nativeTheme.removeListener('updated', nativeThemeListener);
      nativeThemeListener = null;
    }
    unsubscribeSettingsSync?.();
    unsubscribeSettingsSync = null;
    unsubscribeProfileStore?.();
    unsubscribeProfileStore = null;
    unsubscribeUpdater?.();
    unsubscribeUpdater = null;
    setProfileIpcHandlers(null);
    setUpdateIpcHandlers(null);
    updaterManager?.dispose();
    updaterManager = null;
    memorySaver?.dispose();
    webAuthnManager?.dispose();
    webAuthnManager = null;
    translationService?.dispose();
    translationService = null;
    profileRuntimeManager?.dispose({ flush: false });
    profileStore?.dispose();
    settingsStore?.dispose();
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
