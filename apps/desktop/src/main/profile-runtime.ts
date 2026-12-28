/**
 * Lazy, isolated per-profile Electron session & browsing service runtime manager.
 *
 * Manages per-profile lifecycle across Tilde's Personal (`'default'`) and custom
 * profiles (`'work'`, etc.) with strict isolation invariants:
 *
 * - **Default profile (`'default'`):** Uses `session.defaultSession` and
 *   `<rootDataDir>` so existing logins (Netflix, Google, etc.), Widevine CDM
 *   state, cookies, bookmarks, history, permissions, and extensions remain
 *   untouched with zero migration loss.
 * - **Additional profiles:** Uses `session.fromPartition('persist:profile-' + id)`
 *   and `<rootDataDir>/profiles/<id>/` with full browser identity normalization
 *   (`configureBrowserIdentitySession`) so Google sign-in and desktop Chrome
 *   headers work identically across every profile.
 * - **Shell partition safety:** `SHELL_SESSION_PARTITION` (`'tilde-shell'`) is
 *   strictly read-only UI chrome and is never mutated, configured, hooked, or
 *   cleared by `ProfileRuntimeManager`. Every profile's `SiteDataManager` passes
 *   `forbiddenSessions: [shellSession]`.
 * - **Pure-Node testability:** Zero top-level `electron` value imports; Electron
 *   `session` is resolved lazily and can be injected via `sessionProvider`.
 */

import type { Session as ElectronSession } from 'electron';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ExtensionSnapshot } from '../shared/contract';
import {
  configureBrowserIdentitySession,
  detachBrowserIdentitySession,
  type BrowserIdentityProfile,
  type BrowserIdentitySessionLike,
  type ConfigureBrowserIdentitySessionOptions,
} from './browser-identity';
import {
  DownloadManager,
  type DownloadSessionLike,
  type DownloadSettingsStoreLike,
  type DownloadShellLike,
} from './download-manager';
import {
  ChromeActionStateStore,
  ChromeContextMenusRegistry,
  ChromeCookiesBridge,
  chromeExtensionBridgeRegistry,
  createChromeNativeMessagingManager,
  ChromeNotificationsBridge,
  ChromeWebNavigationTracker,
  createExtensionManager,
  SHELL_SESSION_PARTITION,
  type ChromeNativeMessagingManager,
  type ChromeNativeMessagingManagerOptions,
  type ChromeExtensionBridgeRegistry,
  type ElectronCookieSessionLike,
  type ElectronNotificationConstructor,
  type ExtensionDialogLike,
  type ExtensionManager,
  type ExtensionSessionLike,
} from './extensions';
import {
  createPasswordManager,
  type ClipboardWriter,
  type PasswordManager,
  type PasswordManagerConfig,
  type TouchIdPrompter,
} from './password-manager';
import {
  createPermissionManager,
  type PermissionManager,
  type PermissionSessionLike,
  type PermissionWebContentsLike,
} from './permission-manager';
import {
  createSiteDataManager,
  isShellPartitionName,
  type SiteDataManager,
  type SiteDataSessionLike,
} from './site-data-manager';
import {
  assertSafeProfileId,
  createBrowsingStore,
  createPermissionsStore,
  createPasswordStore,
  createWorkspaceStore,
  DEFAULT_PROFILE_ID,
  PASSWORDS_FILE_NAME,
  PROFILES_DIR_NAME,
  resolveDataDir,
  resolveProfileDataDir,
  resolveProfilePartition,
  type BeforeQuitHost,
  type BrowsingStore,
  type DataDirOptions,
  type PasswordStore,
  type PermissionsStore,
  type SettingsStore,
  type VaultKeyProtector,
  type WorkspaceStore,
} from './storage';
import type {
  WebAuthnFrameLike,
  WebAuthnManager,
  WebAuthnResolvedTarget,
  WebAuthnSessionLike,
} from './webauthn';

/**
 * Injectable Electron `Session` shape covering all per-profile browsing service
 * hooks (browser identity, permissions, site data, downloads, extensions, and
 * deletion cleanup). Real `Electron.Session` instances are directly compatible.
 */
export interface ProfileSessionLike
  extends BrowserIdentitySessionLike,
    PermissionSessionLike,
    SiteDataSessionLike,
    DownloadSessionLike,
    ExtensionSessionLike {
  /** Optional Electron `session.flushStorageData()` hook. */
  flushStorageData?(): void;
}

/**
 * Injectable session factory mirroring Electron's `session` module.
 */
export interface ProfileSessionProvider {
  readonly defaultSession: ElectronSession | ProfileSessionLike;
  fromPartition(partition: string): ElectronSession | ProfileSessionLike;
}

/**
 * Isolated per-profile browsing runtime containing the profile's Electron
 * session, browser identity configuration, persistent stores, and service
 * managers.
 */
export interface ProfileRuntime {
  /** Validated profile ID (`'default'` or custom slug). */
  readonly profileId: string;
  /** `true` only for the default `'default'` (Personal) profile. */
  readonly isDefault: boolean;
  /** Electron session partition: `null` for `'default'`, `'persist:profile-<id>'` otherwise. */
  readonly partition: string | null;
  /** On-disk data directory: `<rootDataDir>` for `'default'`, `<rootDataDir>/profiles/<id>` otherwise. */
  readonly dataDir: string;
  /** Profile-scoped Electron session (`session.defaultSession` or `session.fromPartition(partition)`). */
  readonly session: ProfileSessionLike;
  /** Applied desktop Chrome + scoped Google Auth identity profile for `session`. */
  readonly browserIdentity: BrowserIdentityProfile;
  /** Profile-scoped workspace layout store (`<dataDir>/workspace.json`). */
  readonly workspaceStore: WorkspaceStore;
  /** Profile-scoped history & bookmarks store (`<dataDir>/history.json`, `<dataDir>/bookmarks.json`). */
  readonly browsingStore: BrowsingStore;
  /** Profile-scoped site permissions store (`<dataDir>/permissions.json`). */
  readonly permissionsStore: PermissionsStore;
  /** Profile-scoped encrypted password vault store (`<dataDir>/passwords.json`). */
  readonly passwordStore: PasswordStore;
  /** Profile-scoped built-in password manager coordinator. */
  readonly passwordManager: PasswordManager;
  /** Profile-scoped permission manager attached to `session`. */
  readonly permissionManager: PermissionManager;
  /** Profile-scoped site data manager guarded against `SHELL_SESSION_PARTITION`. */
  readonly siteDataManager: SiteDataManager;
  /** Profile-scoped download manager hooked to `session` and wired to shared global `SettingsStore`. */
  readonly downloadManager: DownloadManager;
  /** Profile-scoped Chrome extension manager (`<dataDir>/extensions.json` & `<dataDir>/extensions/`). */
  readonly extensionManager: ExtensionManager;
  /** Profile-scoped dynamic `chrome.action` badge/title/icon/popup/enabled state store. */
  readonly extensionActionStore: ChromeActionStateStore;
  /** Profile-scoped `chrome.contextMenus` registry isolated to this profile. */
  readonly extensionContextMenus: ChromeContextMenusRegistry;
  /** Profile-scoped `chrome.cookies` bridge wrapping `session.cookies` when available. */
  readonly extensionCookiesBridge: ChromeCookiesBridge | null;
  /** Profile-scoped `chrome.webNavigation` frame & lifecycle tracker. */
  readonly extensionWebNavigation: ChromeWebNavigationTracker;
  /** Profile-scoped `chrome.notifications` bridge isolated to this profile. */
  readonly extensionNotifications: ChromeNotificationsBridge;
  /** Profile-scoped Chrome Native Messaging host manager attached to `session`. */
  readonly nativeMessagingManager: ChromeNativeMessagingManager;
  /** Idempotently initializes persisted Chrome extensions for this profile's session. */
  initializeExtensions(): Promise<ExtensionSnapshot[]>;
}

export interface ProfileRuntimeManagerOptions extends DataDirOptions {
  /** Shared global settings store wired into every profile's `DownloadManager`. */
  settingsStore: SettingsStore | DownloadSettingsStoreLike;
  /** Optional injectable Electron `session` provider (defaults to lazy `require('electron').session`). */
  sessionProvider?: ProfileSessionProvider | null;
  /**
   * Optional explicit reference to the isolated shell session (`SHELL_SESSION_PARTITION`)
   * passed to `SiteDataManager.forbiddenSessions` and asserted disjoint from every profile
   * session. Never mutated, configured, hooked, or cleared by `ProfileRuntimeManager`.
   */
  shellSession?: ElectronSession | SiteDataSessionLike | null;
  /** Optional callback mapping a browsing `WebContents` to its Tilde `paneId` for permission prompts. */
  resolvePaneId?: (
    webContents: PermissionWebContentsLike | null,
    profileId: string,
  ) => string | null | undefined;
  /** Optional parent `BaseWindow` getter forwarded to each profile's `ExtensionManager`. */
  getParentWindow?: (profileId: string) => unknown;
  /** Optional `before-quit` host forwarded to `WorkspaceStore` and `BrowsingStore`. */
  beforeQuitHost?: BeforeQuitHost | null;
  /** Optional shell helper forwarded to each profile's `DownloadManager`. */
  downloadShell?: DownloadShellLike | null;
  /** Optional native dialog module forwarded to each profile's `ExtensionManager`. */
  extensionDialog?: ExtensionDialogLike | null;
  /** Optional override for `configureBrowserIdentitySession` (for deterministic testing). */
  configureBrowserIdentity?: (
    targetSession: ProfileSessionLike,
    options: ConfigureBrowserIdentitySessionOptions,
  ) => BrowserIdentityProfile;
  /** Optional override for `detachBrowserIdentitySession` (for deterministic testing). */
  detachBrowserIdentity?: (targetSession: ProfileSessionLike) => void;
  /** Optional base options forwarded to `configureBrowserIdentitySession`. */
  browserIdentityOptions?: ConfigureBrowserIdentitySessionOptions;
  /** Clock provider forwarded to profile services for deterministic testing. */
  now?: () => number;
  /** Optional diagnostic logger. */
  log?: (message: string) => void;
  /** Optional shared `WebAuthnManager` attached to every profile browsing session (never `SHELL_SESSION_PARTITION`). */
  webAuthnManager?: WebAuthnManager | null;
  /** Optional callback mapping a WebAuthn `WebFrameMain` to its owning `{ windowId, paneId }`. */
  resolveWebAuthnTarget?: (
    frame: WebAuthnFrameLike | null | undefined,
    profileId: string,
  ) => WebAuthnResolvedTarget | null | undefined;
  /** Optional `ChromeExtensionBridgeRegistry` override (defaults to singleton `chromeExtensionBridgeRegistry`). */
  extensionBridgeRegistry?: ChromeExtensionBridgeRegistry;
  /** Optional callback returning live Chrome tab IDs for a profile (used by `chrome.cookies.getAllCookieStores`). */
  resolveProfileTabIds?: (profileId: string) => number[];
  /** Optional Electron `Notification` constructor override forwarded to each profile's `ChromeNotificationsBridge`. */
  extensionNotificationCtor?: ElectronNotificationConstructor | null;
  /** Optional injectable vault key protector forwarded to each profile's `PasswordStore`. */
  passwordKeyProtector?: VaultKeyProtector;
  /** Optional injectable Touch ID prompter forwarded to each profile's `PasswordManager`. */
  passwordTouchIdPrompter?: TouchIdPrompter;
  /** Optional injectable clipboard writer forwarded to each profile's `PasswordManager`. */
  passwordClipboard?: ClipboardWriter;
  /** Optional options forwarded to each profile's `ChromeNativeMessagingManager`. */
  nativeMessagingOptions?: ChromeNativeMessagingManagerOptions;
}

export interface DeleteProfileRuntimeResult {
  readonly profileId: string;
  readonly partition: string;
  readonly dataDir: string;
  readonly wasLoaded: boolean;
  readonly storageCleared: boolean;
  readonly cacheCleared: boolean;
  readonly dataDirRemoved: boolean;
}

interface InternalProfileRuntimeEntry {
  readonly runtime: ProfileRuntime;
  readonly detachPermissions: () => void;
  readonly detachWebAuthn: (() => void) | null;
  readonly detachChromeExtensionBridge: () => void;
  readonly detachBrowserIdentity: () => void;
  extensionsInitPromise: Promise<ExtensionSnapshot[]> | null;
  disposed: boolean;
}

// Compile-time structural check ensuring real Electron `Session` satisfies our
// session provider contract without top-level Electron value imports.
type _VerifyElectronProvider = {
  readonly defaultSession: ElectronSession;
  fromPartition(partition: string): ElectronSession;
} extends ProfileSessionProvider
  ? true
  : never;
const _verifyElectronProvider: _VerifyElectronProvider = true;
void _verifyElectronProvider;

function defaultLog(message: string): void {
  console.log(`[tilde:profiles] ${message}`);
}

function isShellStoragePath(storagePath: string | null | undefined): boolean {
  if (!storagePath) return false;
  const normalized = path.normalize(storagePath.trim());
  if (!normalized) return false;
  const segments = normalized
    .split(/[\\/]+/)
    .filter(Boolean)
    .map((segment) => segment.toLowerCase());
  if (segments.length < 2) return false;
  const last = segments[segments.length - 1];
  const parent = segments[segments.length - 2];
  return parent === 'partitions' && last === SHELL_SESSION_PARTITION.toLowerCase();
}

function loadElectronSessionProvider(): ProfileSessionProvider | null {
  if (!process.versions?.electron) {
    return null;
  }
  try {
    // Lazy require keeps this module runnable in pure Node.js unit tests.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require('electron') as {
      session?: Partial<ProfileSessionProvider>;
    };
    if (
      electron.session &&
      electron.session.defaultSession &&
      typeof electron.session.fromPartition === 'function'
    ) {
      return electron.session as ProfileSessionProvider;
    }
  } catch {
    // Running outside Electron runtime.
  }
  return null;
}

function assertSafeRemovableProfileDir(rootDataDir: string, targetDir: string, profileId: string): void {
  const resolvedRoot = path.resolve(rootDataDir);
  const profilesRoot = path.resolve(path.join(resolvedRoot, PROFILES_DIR_NAME));
  const resolvedTarget = path.resolve(targetDir);

  if (resolvedTarget === resolvedRoot || resolvedTarget === profilesRoot) {
    throw new Error(
      `Refusing to remove root or profiles container directory "${resolvedTarget}" for profile "${profileId}".`,
    );
  }

  const relative = path.relative(profilesRoot, resolvedTarget);
  if (
    !relative ||
    relative === '.' ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error(
      `Refusing to remove profile directory "${resolvedTarget}" outside "${profilesRoot}".`,
    );
  }
}

export class ProfileRuntimeManager {
  readonly rootDataDir: string;

  private readonly settingsStore: SettingsStore | DownloadSettingsStoreLike;
  private readonly explicitSessionProvider: ProfileSessionProvider | null | undefined;
  private readonly explicitShellSession: SiteDataSessionLike | null | undefined;
  private readonly resolvePaneId?: (
    webContents: PermissionWebContentsLike | null,
    profileId: string,
  ) => string | null | undefined;
  private readonly getParentWindow?: (profileId: string) => unknown;
  private readonly beforeQuitHost: BeforeQuitHost | null | undefined;
  private readonly downloadShell: DownloadShellLike | null | undefined;
  private readonly extensionDialog: ExtensionDialogLike | null | undefined;
  private readonly configureBrowserIdentity: (
    targetSession: ProfileSessionLike,
    options: ConfigureBrowserIdentitySessionOptions,
  ) => BrowserIdentityProfile;
  private readonly detachBrowserIdentity: (targetSession: ProfileSessionLike) => void;
  private readonly browserIdentityOptions?: ConfigureBrowserIdentitySessionOptions;
  private readonly now?: () => number;
  private readonly log: (message: string) => void;
  private readonly webAuthnManager: WebAuthnManager | null;
  private readonly resolveWebAuthnTarget?: (
    frame: WebAuthnFrameLike | null | undefined,
    profileId: string,
  ) => WebAuthnResolvedTarget | null | undefined;
  private readonly extensionBridgeRegistry: ChromeExtensionBridgeRegistry;
  private readonly resolveProfileTabIds?: (profileId: string) => number[];
  private readonly extensionNotificationCtor: ElectronNotificationConstructor | null | undefined;
  private readonly passwordKeyProtector?: VaultKeyProtector;
  private readonly passwordTouchIdPrompter?: TouchIdPrompter;
  private readonly passwordClipboard?: ClipboardWriter;
  private readonly nativeMessagingOptions?: ChromeNativeMessagingManagerOptions;

  private readonly runtimes = new Map<string, InternalProfileRuntimeEntry>();
  private cachedShellSession: SiteDataSessionLike | null | undefined;
  private disposed = false;

  constructor(options: ProfileRuntimeManagerOptions) {
    if (!options || !options.settingsStore) {
      throw new Error('ProfileRuntimeManager requires a shared settingsStore.');
    }

    this.rootDataDir = resolveDataDir(options);
    this.settingsStore = options.settingsStore;
    this.explicitSessionProvider = options.sessionProvider;
    this.explicitShellSession =
      options.shellSession === undefined
        ? undefined
        : (options.shellSession as SiteDataSessionLike | null);
    this.resolvePaneId = options.resolvePaneId;
    this.getParentWindow = options.getParentWindow;
    this.beforeQuitHost = options.beforeQuitHost;
    this.downloadShell = options.downloadShell;
    this.extensionDialog = options.extensionDialog;
    this.configureBrowserIdentity =
      options.configureBrowserIdentity ??
      ((targetSession, identityOpts) => configureBrowserIdentitySession(targetSession, identityOpts));
    this.detachBrowserIdentity =
      options.detachBrowserIdentity ??
      ((targetSession) => detachBrowserIdentitySession(targetSession));
    this.browserIdentityOptions = options.browserIdentityOptions;
    this.now = options.now;
    this.log = options.log ?? defaultLog;
    this.webAuthnManager = options.webAuthnManager ?? null;
    this.resolveWebAuthnTarget = options.resolveWebAuthnTarget;
    this.extensionBridgeRegistry = options.extensionBridgeRegistry ?? chromeExtensionBridgeRegistry;
    this.resolveProfileTabIds = options.resolveProfileTabIds;
    this.extensionNotificationCtor = options.extensionNotificationCtor;
    this.passwordKeyProtector = options.passwordKeyProtector;
    this.passwordTouchIdPrompter = options.passwordTouchIdPrompter;
    this.passwordClipboard = options.passwordClipboard;
    this.nativeMessagingOptions = options.nativeMessagingOptions;
  }

  /** Returns `true` when `profileId` has an instantiated runtime currently cached. */
  hasRuntime(profileId: string): boolean {
    const safeId = assertSafeProfileId(profileId);
    return this.runtimes.has(safeId);
  }

  /** Returns the cached `ProfileRuntime` for `profileId`, or `null` if not yet instantiated. */
  getRuntime(profileId: string): ProfileRuntime | null {
    const safeId = assertSafeProfileId(profileId);
    return this.runtimes.get(safeId)?.runtime ?? null;
  }

  /** Returns IDs of all profiles whose runtimes are currently instantiated. */
  listLoadedProfileIds(): string[] {
    return Array.from(this.runtimes.keys());
  }

  /** Returns all currently instantiated `ProfileRuntime` instances. */
  getLoadedRuntimes(): ProfileRuntime[] {
    return Array.from(this.runtimes.values(), (entry) => entry.runtime);
  }

  /**
   * Lazily instantiates, configures, and caches the isolated `ProfileRuntime`
   * for `profileId`. Calling again for the same `profileId` returns the cached
   * runtime without re-creating sessions or stores.
   */
  getOrCreateRuntime(profileId: string): ProfileRuntime {
    if (this.disposed) {
      throw new Error('ProfileRuntimeManager has been disposed.');
    }

    const safeId = assertSafeProfileId(profileId);
    const existing = this.runtimes.get(safeId);
    if (existing && !existing.disposed) {
      return existing.runtime;
    }

    const isDefault = safeId === DEFAULT_PROFILE_ID;
    const partition = resolveProfilePartition(safeId);
    const dataDir = resolveProfileDataDir(this.rootDataDir, safeId);

    if (isShellPartitionName(partition)) {
      throw new Error(`Refusing to instantiate profile runtime on shell partition "${partition}".`);
    }

    const provider = this.requireSessionProvider();
    const shellSession = this.resolveShellSession(provider);
    const profileSession = (
      isDefault ? provider.defaultSession : provider.fromPartition(partition!)
    ) as ProfileSessionLike;

    this.assertSafeProfileSession(profileSession, {
      profileId: safeId,
      isDefault,
      partition,
      defaultSession: provider.defaultSession as ProfileSessionLike,
      shellSession,
    });

    const scopedLog = (prefix: string) => (message: string) => {
      this.log(`[profile:${safeId}][${prefix}] ${message}`);
    };

    // Rollback handles ensure partial initialization failures never leak hooks or timers.
    let browserIdentityConfigured = false;
    let workspaceStore: WorkspaceStore | null = null;
    let browsingStore: BrowsingStore | null = null;
    let permissionsStore: PermissionsStore | null = null;
    let passwordStore: PasswordStore | null = null;
    let passwordManager: PasswordManager | null = null;
    let permissionManager: PermissionManager | null = null;
    let detachPermissions: (() => void) | null = null;
    let detachWebAuthn: (() => void) | null = null;
    let downloadManager: DownloadManager | null = null;
    let extensionManager: ExtensionManager | null = null;
    let extensionActionStore: ChromeActionStateStore | null = null;
    let extensionContextMenus: ChromeContextMenusRegistry | null = null;
    let extensionCookiesBridge: ChromeCookiesBridge | null = null;
    let extensionWebNavigation: ChromeWebNavigationTracker | null = null;
    let extensionNotifications: ChromeNotificationsBridge | null = null;
    let nativeMessagingManager: ChromeNativeMessagingManager | null = null;
    let detachChromeExtensionBridge: (() => void) | null = null;

    try {
      const browserIdentity = this.configureBrowserIdentity(profileSession, {
        ...this.browserIdentityOptions,
        log: this.browserIdentityOptions?.log ?? scopedLog('identity'),
      });
      browserIdentityConfigured = true;

      workspaceStore = createWorkspaceStore({
        dataDir,
        ...(this.beforeQuitHost !== undefined ? { beforeQuitHost: this.beforeQuitHost } : {}),
        ...(this.now ? { now: this.now } : {}),
        log: scopedLog('workspace'),
      });

      browsingStore = createBrowsingStore({
        dataDir,
        ...(this.beforeQuitHost !== undefined ? { beforeQuitHost: this.beforeQuitHost } : {}),
        ...(this.now ? { now: this.now } : {}),
        log: scopedLog('browsing'),
      });

      permissionsStore = createPermissionsStore({
        dataDir,
        ...(this.now ? { now: this.now } : {}),
        log: scopedLog('permissions-store'),
      });

      passwordStore = createPasswordStore({
        dataDir,
        ...(this.passwordKeyProtector ? { keyProtector: this.passwordKeyProtector } : {}),
        ...(this.now ? { now: this.now } : {}),
        log: scopedLog('password-store'),
      });

      const initialPasswordConfig = this.readInitialPasswordConfig();
      passwordManager = createPasswordManager({
        store: passwordStore,
        disposeStore: false,
        ...(initialPasswordConfig ? { config: initialPasswordConfig } : {}),
        ...(this.passwordTouchIdPrompter ? { touchIdPrompter: this.passwordTouchIdPrompter } : {}),
        ...(this.passwordClipboard ? { clipboard: this.passwordClipboard } : {}),
        ...(this.now ? { now: this.now } : {}),
        log: scopedLog('passwords'),
      });

      permissionManager = createPermissionManager({
        store: permissionsStore,
        ...(this.now ? { now: this.now } : {}),
        log: scopedLog('permissions'),
      });
      detachPermissions = permissionManager.attachToSession(profileSession, (webContents) => {
        return this.resolvePaneId?.(webContents, safeId) ?? null;
      });

      if (this.webAuthnManager) {
        detachWebAuthn = this.webAuthnManager.attachToSession(
          profileSession as unknown as WebAuthnSessionLike,
          {
            ...(partition ? { partition } : {}),
            resolveTarget: (frame) =>
              this.resolveWebAuthnTarget?.(frame, safeId) ?? null,
          },
        );
      }

      downloadManager = new DownloadManager({
        session: profileSession,
        ...(this.downloadShell !== undefined ? { shell: this.downloadShell } : {}),
        settingsStore: this.settingsStore,
        ...(this.now ? { now: this.now } : {}),
        log: scopedLog('downloads'),
      });

      const siteDataManager = createSiteDataManager({
        session: profileSession,
        ...(partition ? { partition } : {}),
        forbiddenSessions: shellSession ? [shellSession] : [],
        browsingStore,
        clearCompletedDownloads: () => downloadManager!.clearCompleted(),
        ...(this.now ? { now: this.now } : {}),
        log: scopedLog('site-data'),
      });

      extensionActionStore = new ChromeActionStateStore({
        profileId: safeId,
        resolveExtensionDir: (extId) => extensionManager?.getBridgeExtensionMetadata(extId)?.path,
        getExtensionDefaults: (extId) => {
          const info = extensionManager?.getBridgeExtensionMetadata(extId);
          if (!info) return null;
          return {
            extensionDir: info.path,
            actionTitle: info.actionTitle,
            defaultPopup: info.defaultPopup,
            iconDataUrl: info.iconDataUrl,
          };
        },
      });

      extensionContextMenus = new ChromeContextMenusRegistry({
        profileId: safeId,
        getExtensionInfo: (extId) => {
          const info = extensionManager?.getBridgeExtensionMetadata(extId);
          if (!info) return null;
          return {
            name: info.name,
            ...(info.iconDataUrl ? { iconDataUrl: info.iconDataUrl } : {}),
          };
        },
      });

      extensionWebNavigation = new ChromeWebNavigationTracker({
        profileId: safeId,
        ...(this.now ? { now: this.now } : {}),
      });

      extensionNotifications = new ChromeNotificationsBridge({
        profileId: safeId,
        ...(this.extensionNotificationCtor !== undefined
          ? { NotificationCtor: this.extensionNotificationCtor }
          : {}),
        resolveExtensionDir: (extId) => extensionManager?.getBridgeExtensionMetadata(extId)?.path,
      });

      nativeMessagingManager = createChromeNativeMessagingManager({
        ...this.nativeMessagingOptions,
        log: this.nativeMessagingOptions?.log ?? scopedLog('native-messaging'),
      });

      const cookiesCandidate = (profileSession as unknown as Partial<ElectronCookieSessionLike>).cookies;
      if (
        cookiesCandidate &&
        typeof cookiesCandidate.get === 'function' &&
        typeof cookiesCandidate.set === 'function' &&
        typeof cookiesCandidate.remove === 'function'
      ) {
        extensionCookiesBridge = new ChromeCookiesBridge({
          session: profileSession as unknown as ElectronCookieSessionLike,
          profileId: safeId,
          getTabIds: () => this.resolveProfileTabIds?.(safeId) ?? [],
        });
      }

      extensionManager = createExtensionManager({
        dataDir,
        session: profileSession,
        actionStore: extensionActionStore,
        ...(this.extensionDialog !== undefined ? { dialog: this.extensionDialog } : {}),
        ...(this.getParentWindow
          ? { getParentWindow: () => this.getParentWindow?.(safeId) }
          : {}),
        ...(this.now ? { now: this.now } : {}),
        log: scopedLog('extensions'),
      });

      detachChromeExtensionBridge = this.extensionBridgeRegistry.attachSession(profileSession, {
        profileId: safeId,
        actionStore: extensionActionStore,
        contextMenus: extensionContextMenus,
        cookiesBridge: extensionCookiesBridge,
        webNavigation: extensionWebNavigation,
        notifications: extensionNotifications,
        nativeMessaging: nativeMessagingManager,
        getExtensionCommands: (extensionId) => extensionManager!.getExtensionCommands(extensionId),
        getExtensionInfo: (extensionId) => extensionManager!.getBridgeExtensionMetadata(extensionId),
        log: scopedLog('ext-bridge'),
      });

      const entryRef: { current: InternalProfileRuntimeEntry | null } = { current: null };

      const runtime: ProfileRuntime = {
        profileId: safeId,
        isDefault,
        partition,
        dataDir,
        session: profileSession,
        browserIdentity,
        workspaceStore,
        browsingStore,
        permissionsStore,
        passwordStore,
        passwordManager,
        permissionManager,
        siteDataManager,
        downloadManager,
        extensionManager,
        extensionActionStore,
        extensionContextMenus,
        extensionCookiesBridge,
        extensionWebNavigation,
        extensionNotifications,
        nativeMessagingManager,
        initializeExtensions: () => {
          const activeEntry = entryRef.current;
          if (!activeEntry || activeEntry.disposed) {
            return Promise.resolve([]);
          }
          if (!activeEntry.extensionsInitPromise) {
            activeEntry.extensionsInitPromise = extensionManager!.initialize();
          }
          return activeEntry.extensionsInitPromise;
        },
      };

      const entry: InternalProfileRuntimeEntry = {
        runtime,
        detachPermissions,
        detachWebAuthn,
        detachChromeExtensionBridge,
        detachBrowserIdentity: () => {
          this.detachBrowserIdentity(profileSession);
        },
        extensionsInitPromise: null,
        disposed: false,
      };
      entryRef.current = entry;

      this.runtimes.set(safeId, entry);
      this.log(
        `initialized profile runtime "${safeId}" (partition=${partition ?? 'defaultSession'}, dataDir=${dataDir})`,
      );
      return runtime;
    } catch (error) {
      this.safeRun('rollback extensionManager.dispose', () => extensionManager?.dispose());
      this.safeRun('rollback detachChromeExtensionBridge', () => detachChromeExtensionBridge?.());
      this.safeRun('rollback nativeMessagingManager.dispose', () => {
        void nativeMessagingManager?.dispose().catch(() => {
          // ignore rollback error
        });
      });
      this.safeRun('rollback extensionNotifications.dispose', () =>
        extensionNotifications?.dispose(),
      );
      this.safeRun('rollback extensionWebNavigation.dispose', () =>
        extensionWebNavigation?.dispose(),
      );
      this.safeRun('rollback extensionCookiesBridge.dispose', () =>
        extensionCookiesBridge?.dispose(),
      );
      this.safeRun('rollback extensionContextMenus.dispose', () => extensionContextMenus?.dispose());
      this.safeRun('rollback extensionActionStore.dispose', () => extensionActionStore?.dispose());
      this.safeRun('rollback downloadManager.dispose', () => downloadManager?.dispose());
      this.safeRun('rollback detachWebAuthn', () => detachWebAuthn?.());
      this.safeRun('rollback detachPermissions', () => detachPermissions?.());
      this.safeRun('rollback permissionManager.dispose', () => permissionManager?.dispose());
      this.safeRun('rollback passwordManager.dispose', () => passwordManager?.dispose());
      this.safeRun('rollback passwordStore.dispose', () => passwordStore?.dispose());
      this.safeRun('rollback permissionsStore.dispose', () => permissionsStore?.dispose());
      this.safeRun('rollback browsingStore.dispose', () => browsingStore?.dispose({ flush: false }));
      this.safeRun('rollback workspaceStore.dispose', () =>
        workspaceStore?.dispose({ flush: false }),
      );
      if (browserIdentityConfigured) {
        this.safeRun('rollback detachBrowserIdentity', () =>
          this.detachBrowserIdentity(profileSession),
        );
      }
      throw error;
    }
  }

  /**
   * Lazily gets or creates the profile runtime and awaits idempotent Chrome
   * extension initialization on its session.
   */
  async ensureProfileInitialized(profileId: string): Promise<ProfileRuntime> {
    const runtime = this.getOrCreateRuntime(profileId);
    await runtime.initializeExtensions();
    return runtime;
  }

  /** Flushes pending debounced writes for one loaded profile runtime. */
  flushProfile(profileId: string): boolean {
    const safeId = assertSafeProfileId(profileId);
    const entry = this.runtimes.get(safeId);
    if (!entry || entry.disposed) {
      return false;
    }
    this.safeRun(`flush workspaceStore (${safeId})`, () => entry.runtime.workspaceStore.flush());
    this.safeRun(`flush browsingStore (${safeId})`, () => entry.runtime.browsingStore.flush());
    return true;
  }

  /** Flushes pending debounced writes across all loaded profile runtimes. */
  flushAll(): void {
    for (const profileId of Array.from(this.runtimes.keys())) {
      this.flushProfile(profileId);
    }
  }

  /**
   * Detaches hooks and flushes/disposes stores for one loaded profile runtime
   * without clearing Electron session storage or removing on-disk profile data.
   */
  disposeProfileRuntime(profileId: string, options: { flush?: boolean } = {}): boolean {
    const safeId = assertSafeProfileId(profileId);
    const entry = this.runtimes.get(safeId);
    if (!entry) {
      return false;
    }
    this.runtimes.delete(safeId);
    this.teardownRuntimeEntry(entry, { flush: options.flush !== false });
    return true;
  }

  /**
   * Completely removes a non-default profile runtime and its isolated state:
   * 1. Strictly refuses `'default'` (and any unsafe/traversal profile IDs).
   * 2. Detaches all session hooks (permissions, downloads, extensions, browser identity).
   * 3. Flushes and disposes profile stores so no debounced timer can write afterward.
   * 4. Clears Electron session storage (`clearStorageData`) and HTTP cache (`clearCache`)
   *    even if the profile runtime was not yet lazily instantiated in this process.
   * 5. Safely removes `<rootDataDir>/profiles/<id>/` from disk.
   */
  async deleteProfileRuntime(profileId: string): Promise<DeleteProfileRuntimeResult> {
    const safeId = assertSafeProfileId(profileId);
    if (safeId === DEFAULT_PROFILE_ID) {
      throw new Error('Cannot delete the default profile runtime.');
    }

    const partition = resolveProfilePartition(safeId);
    if (!partition || isShellPartitionName(partition)) {
      throw new Error(`Invalid non-default partition "${String(partition)}" for profile "${safeId}".`);
    }

    const dataDir = resolveProfileDataDir(this.rootDataDir, safeId);
    assertSafeRemovableProfileDir(this.rootDataDir, dataDir, safeId);

    const entry = this.runtimes.get(safeId) ?? null;
    const wasLoaded = entry !== null;
    if (entry) {
      this.runtimes.delete(safeId);
      this.teardownRuntimeEntry(entry, { flush: true });
      try {
        await entry.runtime.nativeMessagingManager.waitForPendingExits();
      } catch (error) {
        this.log(`waitForPendingExits (${safeId}) failed: ${String(error)}`);
      }
    }

    const provider = this.resolveSessionProvider();
    const shellSession = provider ? this.resolveShellSession(provider) : (this.explicitShellSession ?? null);
    const targetSession: ProfileSessionLike | null = entry
      ? entry.runtime.session
      : provider
        ? (provider.fromPartition(partition) as ProfileSessionLike)
        : null;

    let storageCleared = false;
    let cacheCleared = false;

    if (targetSession) {
      this.assertSafeProfileSession(targetSession, {
        profileId: safeId,
        isDefault: false,
        partition,
        defaultSession: provider ? (provider.defaultSession as ProfileSessionLike) : null,
        shellSession,
      });

      // Ensure identity webRequest listeners are also detached if session existed without a loaded runtime.
      if (!entry) {
        this.safeRun(`detachBrowserIdentity (${safeId})`, () =>
          this.detachBrowserIdentity(targetSession),
        );
      }

      await targetSession.clearStorageData();
      storageCleared = true;
      await targetSession.clearCache();
      cacheCleared = true;
    }

    let dataDirRemoved = false;
    assertSafeRemovableProfileDir(this.rootDataDir, dataDir, safeId);
    const passwordsFilePath = path.join(dataDir, PASSWORDS_FILE_NAME);
    if (fs.existsSync(passwordsFilePath)) {
      try {
        fs.rmSync(passwordsFilePath, { force: true });
      } catch (error) {
        this.log(`failed removing passwords file for "${safeId}": ${String(error)}`);
      }
    }
    if (fs.existsSync(dataDir)) {
      fs.rmSync(dataDir, { recursive: true, force: true });
      dataDirRemoved = !fs.existsSync(dataDir);
    }

    this.log(
      `deleted profile runtime "${safeId}" (wasLoaded=${wasLoaded}, storageCleared=${storageCleared}, cacheCleared=${cacheCleared}, dataDirRemoved=${dataDirRemoved})`,
    );

    return {
      profileId: safeId,
      partition,
      dataDir,
      wasLoaded,
      storageCleared,
      cacheCleared,
      dataDirRemoved,
    };
  }

  /**
   * Flushes and disposes all loaded profile runtimes (for application quit).
   * Preserves all on-disk profile data and Electron session storage.
   */
  dispose(options: { flush?: boolean } = {}): void {
    if (this.disposed) return;
    this.disposed = true;

    const entries = Array.from(this.runtimes.values());
    this.runtimes.clear();
    for (const entry of entries) {
      this.teardownRuntimeEntry(entry, { flush: options.flush !== false });
    }
  }

  // ---------------------------------------------------------------- internals

  private teardownRuntimeEntry(
    entry: InternalProfileRuntimeEntry,
    options: { flush: boolean },
  ): void {
    if (entry.disposed) return;
    entry.disposed = true;
    const { profileId } = entry.runtime;

    // 1. Detach session hooks and dispose service managers.
    this.safeRun(`detachWebAuthn (${profileId})`, () => entry.detachWebAuthn?.());
    this.safeRun(`detachPermissions (${profileId})`, () => entry.detachPermissions());
    this.safeRun(`passwordManager.dispose (${profileId})`, () =>
      entry.runtime.passwordManager.dispose(),
    );
    this.safeRun(`permissionManager.dispose (${profileId})`, () =>
      entry.runtime.permissionManager.dispose(),
    );
    this.safeRun(`downloadManager.dispose (${profileId})`, () =>
      entry.runtime.downloadManager.dispose(),
    );
    this.safeRun(`extensionManager.dispose (${profileId})`, () =>
      entry.runtime.extensionManager.dispose(),
    );
    this.safeRun(`detachChromeExtensionBridge (${profileId})`, () =>
      entry.detachChromeExtensionBridge(),
    );
    this.safeRun(`nativeMessagingManager.dispose (${profileId})`, () => {
      void entry.runtime.nativeMessagingManager.dispose().catch((error) => {
        this.log(`nativeMessagingManager.dispose (${profileId}) failed: ${String(error)}`);
      });
    });
    this.safeRun(`extensionNotifications.dispose (${profileId})`, () =>
      entry.runtime.extensionNotifications.dispose(),
    );
    this.safeRun(`extensionWebNavigation.dispose (${profileId})`, () =>
      entry.runtime.extensionWebNavigation.dispose(),
    );
    this.safeRun(`extensionCookiesBridge.dispose (${profileId})`, () =>
      entry.runtime.extensionCookiesBridge?.dispose(),
    );
    this.safeRun(`extensionContextMenus.dispose (${profileId})`, () =>
      entry.runtime.extensionContextMenus.dispose(),
    );
    this.safeRun(`extensionActionStore.dispose (${profileId})`, () =>
      entry.runtime.extensionActionStore.dispose(),
    );
    this.safeRun(`detachBrowserIdentity (${profileId})`, () => entry.detachBrowserIdentity());

    // 2. Flush and dispose persistent stores.
    this.safeRun(`workspaceStore.dispose (${profileId})`, () =>
      entry.runtime.workspaceStore.dispose({ flush: options.flush }),
    );
    this.safeRun(`browsingStore.dispose (${profileId})`, () =>
      entry.runtime.browsingStore.dispose({ flush: options.flush }),
    );
    this.safeRun(`permissionsStore.dispose (${profileId})`, () =>
      entry.runtime.permissionsStore.dispose(),
    );
    this.safeRun(`passwordStore.dispose (${profileId})`, () =>
      entry.runtime.passwordStore.dispose(),
    );
  }

  private readInitialPasswordConfig(): Partial<PasswordManagerConfig> | undefined {
    const maybeStore = this.settingsStore as Partial<SettingsStore>;
    const stored = typeof maybeStore.get === 'function' ? maybeStore.get() : null;
    const pw = stored?.passwords;
    if (!pw || typeof pw !== 'object') {
      return undefined;
    }
    const config: Partial<PasswordManagerConfig> = {};
    if (typeof pw.enabled === 'boolean') config.enabled = pw.enabled;
    if (typeof pw.autoOfferSave === 'boolean') config.autoOfferSave = pw.autoOfferSave;
    if (typeof pw.requireTouchId === 'boolean') config.requireTouchId = pw.requireTouchId;
    return config;
  }

  private resolveSessionProvider(): ProfileSessionProvider | null {
    if (this.explicitSessionProvider !== undefined) {
      return this.explicitSessionProvider;
    }
    return loadElectronSessionProvider();
  }

  private requireSessionProvider(): ProfileSessionProvider {
    const provider = this.resolveSessionProvider();
    if (!provider) {
      throw new Error(
        'No Electron session provider is available. Pass sessionProvider in options or run inside Electron.',
      );
    }
    return provider;
  }

  private resolveShellSession(provider: ProfileSessionProvider): SiteDataSessionLike | null {
    if (this.explicitShellSession !== undefined) {
      return this.explicitShellSession;
    }
    if (this.cachedShellSession !== undefined) {
      return this.cachedShellSession;
    }
    try {
      // Read-only reference lookup strictly for `SiteDataManager.forbiddenSessions`
      // and disjointness assertions; no mutating methods are ever called on it.
      this.cachedShellSession = provider.fromPartition(
        SHELL_SESSION_PARTITION,
      ) as SiteDataSessionLike;
    } catch (error) {
      this.log(`could not resolve shell session reference for guardrails: ${String(error)}`);
      this.cachedShellSession = null;
    }
    return this.cachedShellSession;
  }

  private assertSafeProfileSession(
    candidate: ProfileSessionLike | null | undefined,
    context: {
      profileId: string;
      isDefault: boolean;
      partition: string | null;
      defaultSession: ProfileSessionLike | null;
      shellSession: SiteDataSessionLike | null;
    },
  ): void {
    if (!candidate) {
      throw new Error(`Session provider returned no session for profile "${context.profileId}".`);
    }
    if (isShellPartitionName(context.partition) || isShellPartitionName(candidate.partition)) {
      throw new Error(
        `Refusing to bind profile "${context.profileId}" to isolated shell partition "${SHELL_SESSION_PARTITION}".`,
      );
    }
    if (context.shellSession && candidate === context.shellSession) {
      throw new Error(
        `Refusing to bind profile "${context.profileId}" to the isolated shell session instance.`,
      );
    }
    const storagePath = candidate.getStoragePath?.();
    if (isShellStoragePath(storagePath)) {
      throw new Error(
        `Refusing to bind profile "${context.profileId}" to isolated shell storage path "${storagePath}".`,
      );
    }
    if (!context.isDefault && context.defaultSession && candidate === context.defaultSession) {
      throw new Error(
        `Profile "${context.profileId}" resolved to defaultSession instead of isolated partition "${context.partition}".`,
      );
    }
  }

  private safeRun(label: string, fn: () => void): void {
    try {
      fn();
    } catch (error) {
      this.log(`${label} failed: ${String(error)}`);
    }
  }
}

export function createProfileRuntimeManager(
  options: ProfileRuntimeManagerOptions,
): ProfileRuntimeManager {
  return new ProfileRuntimeManager(options);
}
