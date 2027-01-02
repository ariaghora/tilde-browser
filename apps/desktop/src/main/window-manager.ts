/**
 * Main BaseWindow orchestration.
 *
 * Layer stack inside one BaseWindow:
 *   1. Full-bounds chrome WebContentsView (renderer UI; window.tilde bridge)
 *   2. Active tab pane WebContentsViews, mounted above chrome at contentRect
 *   3. Floating pane titlebar WebContentsView, attached above the pane views
 *      only while an auto-hidden titlebar is revealed
 *   4. Transparent drag overlay child BrowserWindow (click-through at rest;
 *      shields pointer hit-testing over mounted pane views while a drag is
 *      active so live pages stay visible underneath)
 *
 * This class also owns what the renderers are shown: the controller's layout
 * is the target, and pane rects are eased toward it when the layout changes
 * in one step (split, close, drop, tab bar toggle). The same eased rects go to
 * the renderers and to the native views, so the two never drift apart.
 *
 * The main window keeps its own native traffic lights (`titleBarStyle: hidden`)
 * and hides them when `tabBarMode === 'hidden'` or repositions them with
 * `setWindowButtonPosition` when the tab bar is in `top` / `side` mode.
 */

import { app, BaseWindow, clipboard, dialog, ipcMain, nativeTheme, screen, session, View, WebContentsView } from 'electron';
import type { IpcMainInvokeEvent, Session, WebContents } from 'electron';
import {
  linkTitleFallback,
  sanitizeHttpUrl,
  shouldActivateLinkDragOverlay,
} from '@tilde/tiling-core';
import {
  IPC_CHANNELS,
  type BookmarkEntry,
  type ClearBrowsingDataRequest,
  type ClearBrowsingDataResult,
  type CommandBarSnapshot,
  type CommandExecutionRequest,
  type CommandHistoryEntry,
  type CreateProfileInput,
  type DevToolsMode,
  type DockDirection,
  type DockTargetOption,
  type DownloadItemSnapshot,
  type DragOverlaySnapshot,
  type ExtensionLoadResult,
  type ExtensionSnapshot,
  type ExtensionsManagerSnapshot,
  type FindInPageSnapshot,
  type FloatingPaneSnapshot,
  type GeneratePasswordOptions,
  type GeneratedPasswordResult,
  type HttpAuthPromptSnapshot,
  type LinkDragStartPayload,
  type LinkDropPayload,
  type NeverSaveOriginEntry,
  type PaneSnapshot,
  type PasswordAutofillFieldKind,
  type PasswordAutofillOption,
  type PasswordAutofillPopoverData,
  type PasswordCopyResult,
  type PasswordEntrySummary,
  type PasswordExportResult,
  type PasswordImportResult,
  type PasswordRevealResult,
  type PasswordSavePromptDecision,
  type PasswordSavePromptSnapshot,
  type PendingPermissionPrompt,
  type PermissionDecision,
  type Point,
  type Rect,
  type ResolvedTheme,
  type ProfileAvatarIcon,
  type ProfileSummary,
  type SavePasswordInput,
  type SiteInfoSnapshot,
  type SitePermissionEntry,
  type SitePermissionKind,
  type SwapDirection,
  type SwipeGestureDirection,
  type SwipeGestureSnapshot,
  type TabBarMode,
  type TildeSettings as ContractTildeSettings,
  type TildeSettingsPatch as ContractTildeSettingsPatch,
  type ToastSnapshot,
  type TopPopoverKind,
  type TopPopoverState,
  type PaneTranslationState,
  type TranslatePaneOptions,
  type TranslationDisplayMode,
  type TranslationLanguageOption,
  type UpdatePasswordInput,
  type UpdateProfileInput,
  type UpdateStatusSnapshot,
  type UrlSuggestion,
  type WebAuthnAccountPromptSnapshot,
  type WebAuthnCapabilityStatus,
  type WebAuthnHybridPromptSnapshot,
  type WebAuthnMethodChoice,
  type WebStoreInstallPromptSnapshot,
  type WebStoreInstallResult,
  type WebStoreInstallSource,
  type WorkspaceSnapshot,
} from '../shared/contract';
import {
  LAYOUT,
  type PaneMetadataPatch,
  type TransferredPanePayload,
  type TransferredTabPayload,
  type WorkspaceController,
} from './engine-adapter';
import { OverlayWindowController } from './overlay-window';
import { FloatingHeaderController } from './floating-header';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { FloatingPaneChromeManager } from './floating-pane-chrome';
import { CommandBarController, executeCommandBarAction } from './command-bar-window';
import { FindBarController } from './find-bar-window';
import { ExtensionsManagerController } from './extensions-manager-window';
import { SettingsOverlayController } from './settings-window';
import { TopPopoverController } from './top-popover-window';
import { PassiveHudController } from './passive-hud-window';
import { DownloadManager } from './download-manager';
import { SwipeIndicatorController } from './swipe-indicator-window';
import { installAppMenu } from './app-menu';
import {
  resolveHostClearTargets,
  type ClearDataRange,
  type SiteDataManager,
} from './site-data-manager';
import type { PermissionManager } from './permission-manager';
import type { PasswordManager } from './password-manager';
import type { TranslationService } from './translation-service';
import type { MemorySaverConfig, MemorySaverScheduler, SleepCandidatePane } from './memory-saver';
import {
  assertChromeWebStoreIpcEvent,
  CHROME_WEBSTORE_ORIGIN,
  CHROME_WINDOW_ID_CURRENT,
  chromeExtensionBridgeRegistry,
  ExtensionPopupHost,
  isChromeWebStoreOrigin,
  normalizeChromeExtensionId,
  SHELL_SESSION_PARTITION,
  toWebStoreManagementEventPayload,
  verifyChromeWebStoreIpcEvent,
  WebStoreInstallCoordinator,
  type ActiveTabTarget,
  type BeginWebStoreApiInstallInput,
  type ChromeActionStateStore,
  type ChromeCommandInfo,
  type ChromeContextMenusRegistry,
  type ChromeTabInfo,
  type ChromeTabsCaptureVisibleTabOptions,
  type ChromeTabsCreateProperties,
  type ChromeTabsMoveProperties,
  type ChromeTabsUpdateProperties,
  type ChromeWebNavigationTracker,
  type ChromeWindowInfo,
  type ChromeWindowsUpdateInfo,
  type ExtensionLifecycleEvent,
  type ExtensionManager,
  type StartShellWebStoreInstallOptions,
  type WebStoreInjectableDownloadOptions,
} from './extensions';
import {
  formatSearchEngineLabel,
  hostnameOf,
  isWebUrl,
  normalizeAddressInput,
  placeOptInSearchSuggestion,
  searchUrl,
  type SearchUrlOptions,
} from './url';
import {
  applyPaneVisualZoomLimits,
  isDevToolsPaneUrl,
  makeDevToolsPaneUrl,
  mapHttpAuthPromptToContract,
  matchesWebContentsFrame,
  PaneViewManager,
  type PaneWebNavigationEvent,
} from './pane-view-manager';
import {
  applyNativeFullScreenChange,
  applyPaneHtmlFullScreenChange,
  applyWindowHtmlFullScreenLeave,
  createHtmlFullScreenState,
  reconcileHtmlFullScreenWithWorkspace,
  shouldConsumeEscapeInMainWindow,
  shouldSuppressChromeForHtmlFullScreen,
  type HtmlFullScreenState,
} from './html-fullscreen';
import { resolveUiEntryPath } from './paths';
import {
  applyWindowGlass,
  createTrafficLightState,
  planWindowGlass,
  resetTrafficLightState,
  syncWindowGlassTheme,
  syncWindowTrafficLights,
  type GlassBackend,
  type TrafficLightState,
  type TrafficLightWindowLike,
} from './window-glass';
import {
  DEFAULT_PROFILE_ID,
  DEFAULT_PROFILE_NAME,
  DEFAULT_TILDE_SETTINGS,
  generateStrongPassword,
  matchesHostOrSubdomain,
  normalizeOrigin,
  normalizeUrlKey,
  type BrowsingStore,
  type OpenSuggestionTarget,
  type SettingsStore,
  type SitePermissionType,
  type TildeSettings as StoreTildeSettings,
  type TildeSettingsPatch as StoreTildeSettingsPatch,
} from './storage';
import {
  validateHybridOriginAndRpId,
  type WebAuthnFrameLike,
  type WebAuthnManager,
} from './webauthn';
import type {
  HybridCredentialDescriptor,
  HybridGetAssertionOptions,
  HybridMakeCredentialOptions,
} from './webauthn-hybrid';
import {
  attachRendererDiagnostics,
  createRendererDiagnostics,
  type RendererDiagnostics,
} from './renderer-diagnostics';
import {
  computeDetachedWindowBounds,
  rectContainsPoint,
  shouldDetachAtScreenPoint,
  WindowRegistry,
  type RegistrableWindow,
} from './window-registry';

export interface MainWindowUpdateCallbacks {
  getUpdateStatus?: () => UpdateStatusSnapshot;
  checkForUpdates?: () => Promise<UpdateStatusSnapshot> | UpdateStatusSnapshot;
  quitAndInstallUpdate?: () => Promise<boolean> | boolean;
  cancelUpdateDownload?: () => Promise<boolean> | boolean;
}

export interface MainWindowOptions {
  controller: WorkspaceController;
  preloadPath: string;
  overlayPreloadPath: string;
  commandPreloadPath?: string;
  panePreloadPath?: string;
  userAgent: string;
  /** Browser profile ID owning this window (defaults to `'default'`). */
  profileId?: string;
  /** Profile browsing Electron session (`session.defaultSession` or `session.fromPartition('persist:profile-' + id)`). */
  browsingSession?: Session;
  /** Set to false for smoke checks / headless runs. Default true. */
  show?: boolean;
  /** Ease pane rects toward a changed layout. Default true; smoke checks turn it off. */
  animateLayout?: boolean;
  /** Optional persistent browsing store (history, bookmarks, frecency suggestions). */
  browsingStore?: BrowsingStore;
  /** Optional Chrome extension registry & loader (shared across windows). */
  extensionManager?: ExtensionManager;
  /** Optional per-profile `ChromeActionStateStore` for dynamic `chrome.action` state. */
  extensionActionStore?: ChromeActionStateStore;
  /** Optional per-profile `ChromeContextMenusRegistry` isolated to this window's profile. */
  extensionContextMenus?: ChromeContextMenusRegistry;
  /** Optional per-profile `ChromeWebNavigationTracker` isolated to this window's profile. */
  extensionWebNavigation?: ChromeWebNavigationTracker;
  /** Optional injectable Omaha CRX downloader options (for deterministic offline tests). */
  webStoreDownloadOptions?: WebStoreInjectableDownloadOptions | null;
  /** Optional shared download manager (when omitted, window creates its own). */
  downloadManager?: DownloadManager;
  /** Optional shared persistent settings store. */
  settingsStore?: SettingsStore;
  /** Optional shared browsing-session site data cleaner. */
  siteDataManager?: SiteDataManager;
  /** Optional shared per-origin site permission manager. */
  permissionManager?: PermissionManager;
  /** Optional per-profile built-in password manager coordinator. */
  passwordManager?: PasswordManager;
  /** Optional shared Memory Saver scheduler across windows. */
  memorySaver?: MemorySaverScheduler;
  /** Optional shared WebAuthn / Passkey manager across windows. */
  webAuthnManager?: WebAuthnManager;
  /** Optional shared native page translation service across windows. */
  translationService?: TranslationService;
  /** Optional persisted outer window bounds to restore on launch. */
  initialWindowBounds?: Rect;
  /** Returns live profile summaries (including open window & tab counts) for snapshot broadcast. */
  getProfilesSnapshot?: () => ProfileSummary[];
  /** Optional auto-update status and action callbacks. */
  updateCallbacks?: MainWindowUpdateCallbacks;
  /** Called whenever window bounds change (drives debounced workspace persistence). */
  onWindowBoundsChange?: (bounds: Rect) => void;
  /** Called whenever pane header auto-hide toggles. */
  onPaneHeaderAutoHideChange?: (enabled: boolean) => void;
  /** Called whenever this window's open tab count changes so other windows update profile badges. */
  onTabCountChange?: (window: MainWindow) => void;
  /** Called when this window gains OS focus so profile activity & native menu stay in sync. */
  onWindowFocused?: (window: MainWindow) => void;
  /** Called when the user triggers ⌘N / New Window from this window. */
  onRequestNewWindow?: (sourceWindow: MainWindow) => void;
  /** Called when a tab is dragged outside all windows to spawn a detached window. */
  onDetachTabToNewWindow?: (
    payload: TransferredTabPayload,
    bounds: Rect,
    sourceWindow: MainWindow,
  ) => void;
  /** Called when a pane is dragged outside all windows to spawn a detached window. */
  onDetachPaneToNewWindow?: (
    payload: TransferredPanePayload,
    bounds: Rect,
    sourceWindow: MainWindow,
  ) => void;
  log?: (message: string) => void;
}

/** Minimal built-in shell page used when `packages/ui/dist/index.html` is not built yet. */
export const FALLBACK_SHELL_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>Tilde</title>
<style>
  html, body { margin: 0; height: 100%; background: #08090b; color: #ededf0; font-family: -apple-system, BlinkMacSystemFont, "Inter", "Helvetica Neue", sans-serif; overflow: hidden; }
  #shell { position: fixed; inset: 8px; border-radius: 16px; border: 1px solid rgba(255, 255, 255, 0.2); background: #0c0d10; box-sizing: border-box; padding: 48px 24px 24px; }
  h1 { font-size: 15px; font-weight: 600; margin: 0 0 8px; letter-spacing: -0.01em; }
  p { font-size: 12px; color: #a0a2ab; margin: 0 0 16px; line-height: 1.5; max-width: 560px; }
  pre { font-family: ui-monospace, "JetBrains Mono", Menlo, monospace; font-size: 11px; color: #858790; white-space: pre-wrap; margin: 0; max-height: 60vh; overflow: auto; }
</style>
</head>
<body>
<div id="shell">
  <h1>Tilde UI bundle not built yet</h1>
  <p>Build packages/ui or set TILDE_UI_URL to load the shell renderer. The window.tilde bridge is active; live workspace state is shown below.</p>
  <pre id="state">Waiting for workspace state...</pre>
</div>
<script>
  var stateEl = document.getElementById('state');
  function render(state) {
    if (!state) return;
    stateEl.textContent = JSON.stringify({
      tabBarMode: state.tabBarMode,
      activeTabId: state.activeTabId,
      activePaneId: state.activePaneId,
      windowFocused: state.windowFocused,
      windowSize: state.windowSize,
      tabs: state.tabs,
      panes: state.panes.map(function (p) {
        return { id: p.id, title: p.title, url: p.url, rect: p.rect, contentRect: p.contentRect, reservesTrafficLights: p.reservesTrafficLights };
      }),
      gutters: state.gutters
    }, null, 2);
  }
  if (window.tilde) {
    window.tilde.getState().then(render);
    window.tilde.onStateChange(render);
  }
</script>
</body>
</html>`;

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asFiniteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function sanitizePoint(value: unknown): Point {
  const record = (value ?? {}) as Partial<Point>;
  return { x: asFiniteNumber(record.x, 0), y: asFiniteNumber(record.y, 0) };
}

function sanitizeCreateTabOptions(value: unknown): { url?: string } | undefined {
  if (typeof value === 'string') return value ? { url: value } : undefined;
  if (!value || typeof value !== 'object') return undefined;
  const record = value as { url?: unknown };
  const options: { url?: string } = {};
  const url = asOptionalString(record.url);
  if (url !== undefined) options.url = url;
  return options;
}

function sanitizeDockDirection(value: unknown): DockDirection {
  return value === 'left' || value === 'right' || value === 'top' || value === 'bottom'
    ? value
    : 'right';
}

function sanitizeDevToolsMode(value: unknown): DevToolsMode {
  return value === 'detached' ? 'detached' : 'companion-split';
}

function sanitizeSwapDirection(value: unknown): SwapDirection {
  return value === 'left' || value === 'right' || value === 'up' || value === 'down'
    ? value
    : 'right';
}

const CONTRACT_PERMISSION_KINDS = new Set<SitePermissionKind>([
  'camera',
  'microphone',
  'notifications',
  'geolocation',
  'clipboard',
  'media',
]);

function toContractPermissionKind(
  permission: SitePermissionType | string,
): SitePermissionKind | null {
  return CONTRACT_PERMISSION_KINDS.has(permission as SitePermissionKind)
    ? (permission as SitePermissionKind)
    : null;
}

function sanitizePermissionKind(value: unknown): SitePermissionKind | null {
  return typeof value === 'string' ? toContractPermissionKind(value) : null;
}

function sanitizePermissionDecision(value: unknown): PermissionDecision {
  return value === 'allow' || value === 'deny' || value === 'ask' ? value : 'ask';
}

function sanitizeTopPopoverKind(value: unknown): TopPopoverKind {
  return value === 'downloads' ||
    value === 'url-autocomplete' ||
    value === 'site-info' ||
    value === 'tab-context-menu' ||
    value === 'pane-devtools-menu' ||
    value === 'pane-overflow-menu' ||
    value === 'tabbar-overflow-menu' ||
    value === 'profile-switcher' ||
    value === 'password-autofill' ||
    value === 'translation'
    ? value
    : 'none';
}

function sanitizeWebStoreInstallSource(value: unknown): WebStoreInstallSource | undefined {
  return value === 'webstore-api' ||
    value === 'pane-header' ||
    value === 'extensions-manager'
    ? value
    : undefined;
}

const VALID_PROFILE_AVATAR_ICONS = new Set<ProfileAvatarIcon>([
  'user',
  'briefcase',
  'code',
  'book',
  'globe',
  'sparkles',
]);

export function sanitizeProfileAvatarIcon(value: unknown): ProfileAvatarIcon | undefined {
  return typeof value === 'string' && VALID_PROFILE_AVATAR_ICONS.has(value as ProfileAvatarIcon)
    ? (value as ProfileAvatarIcon)
    : undefined;
}

export function normalizeProfileAvatarIcon(value: unknown): ProfileAvatarIcon {
  return sanitizeProfileAvatarIcon(value) ?? 'user';
}

export function storeSettingsToContract(stored: StoreTildeSettings): ContractTildeSettings {
  return {
    searchEngine: stored.general.searchEngine,
    customSearchUrl: stored.general.customSearchUrl,
    restoreSessionOnStartup: stored.general.startupBehavior === 'restore',
    newPaneUrl: stored.general.homepageUrl,
    blankLinkTarget: stored.general.newLinkBehavior,
    downloadDir: stored.general.downloadDirectory,
    askWhereToSave: stored.general.askWhereToSave,
    autoCheckUpdates: stored.general.autoCheckUpdates,
    theme: stored.appearance.theme,
    defaultTabBarMode: stored.appearance.defaultTabBarMode,
    paneHeaderAutoHide: stored.appearance.paneHeaderAutoHide,
    defaultZoomLevel: stored.appearance.defaultZoomFactor,
    reducedMotion: stored.appearance.reducedMotion,
    memorySaverEnabled: stored.memorySaver.enabled,
    memorySaverIdleMinutes: stored.memorySaver.idleTimeoutMinutes,
    memorySaverNeverSleepHosts: [...stored.memorySaver.excludedDomains],
    passwordManagerEnabled: stored.passwords.enabled,
    passwordManagerAutoOfferSave: stored.passwords.autoOfferSave,
    passwordManagerRequireTouchId: stored.passwords.requireTouchId,
    translationPreferredLanguage: stored.translation.preferredLanguage,
    translationDefaultMode: stored.translation.defaultMode,
    translationNeverTranslateSites: [...stored.translation.neverTranslateSites],
    translationNeverTranslateLanguages: [...stored.translation.neverTranslateLanguages],
  };
}

export function contractSettingsPatchToStore(
  patch: ContractTildeSettingsPatch,
): StoreTildeSettingsPatch {
  const result: StoreTildeSettingsPatch = {};

  const general: NonNullable<StoreTildeSettingsPatch['general']> = {};
  if (patch.searchEngine !== undefined) general.searchEngine = patch.searchEngine;
  if (patch.customSearchUrl !== undefined) general.customSearchUrl = patch.customSearchUrl;
  if (patch.restoreSessionOnStartup !== undefined) {
    general.startupBehavior = patch.restoreSessionOnStartup ? 'restore' : 'blank';
  }
  if (patch.newPaneUrl !== undefined) general.homepageUrl = patch.newPaneUrl;
  if (patch.blankLinkTarget !== undefined) general.newLinkBehavior = patch.blankLinkTarget;
  if (patch.downloadDir !== undefined) general.downloadDirectory = patch.downloadDir;
  if (patch.askWhereToSave !== undefined) general.askWhereToSave = patch.askWhereToSave;
  if (patch.autoCheckUpdates !== undefined) general.autoCheckUpdates = patch.autoCheckUpdates;
  if (Object.keys(general).length > 0) result.general = general;

  const appearance: NonNullable<StoreTildeSettingsPatch['appearance']> = {};
  if (patch.theme !== undefined) {
    appearance.theme = patch.theme;
  }
  if (patch.defaultTabBarMode !== undefined) {
    appearance.defaultTabBarMode = patch.defaultTabBarMode;
  }
  if (patch.paneHeaderAutoHide !== undefined) {
    appearance.paneHeaderAutoHide = patch.paneHeaderAutoHide;
  }
  if (patch.defaultZoomLevel !== undefined) {
    appearance.defaultZoomFactor = patch.defaultZoomLevel;
  }
  if (patch.reducedMotion !== undefined) {
    appearance.reducedMotion = patch.reducedMotion;
  }
  if (Object.keys(appearance).length > 0) result.appearance = appearance;

  const memorySaver: NonNullable<StoreTildeSettingsPatch['memorySaver']> = {};
  if (patch.memorySaverEnabled !== undefined) {
    memorySaver.enabled = patch.memorySaverEnabled;
  }
  if (patch.memorySaverIdleMinutes !== undefined) {
    memorySaver.idleTimeoutMinutes = patch.memorySaverIdleMinutes;
  }
  if (patch.memorySaverNeverSleepHosts !== undefined) {
    memorySaver.excludedDomains = [...patch.memorySaverNeverSleepHosts];
  }
  if (Object.keys(memorySaver).length > 0) result.memorySaver = memorySaver;

  const passwords: NonNullable<StoreTildeSettingsPatch['passwords']> = {};
  if (patch.passwordManagerEnabled !== undefined) {
    passwords.enabled = patch.passwordManagerEnabled;
  }
  if (patch.passwordManagerAutoOfferSave !== undefined) {
    passwords.autoOfferSave = patch.passwordManagerAutoOfferSave;
  }
  if (patch.passwordManagerRequireTouchId !== undefined) {
    passwords.requireTouchId = patch.passwordManagerRequireTouchId;
  }
  if (Object.keys(passwords).length > 0) result.passwords = passwords;

  const translation: NonNullable<StoreTildeSettingsPatch['translation']> = {};
  if (patch.translationPreferredLanguage !== undefined) {
    translation.preferredLanguage = patch.translationPreferredLanguage;
  }
  if (patch.translationDefaultMode !== undefined) {
    translation.defaultMode = patch.translationDefaultMode;
  }
  if (patch.translationNeverTranslateSites !== undefined) {
    translation.neverTranslateSites = [...patch.translationNeverTranslateSites];
  }
  if (patch.translationNeverTranslateLanguages !== undefined) {
    translation.neverTranslateLanguages = [...patch.translationNeverTranslateLanguages];
  }
  if (Object.keys(translation).length > 0) result.translation = translation;

  return result;
}

function storeSettingsToMemorySaverConfig(stored: StoreTildeSettings): MemorySaverConfig {
  return {
    enabled: stored.memorySaver.enabled,
    idleTimeoutMinutes: stored.memorySaver.idleTimeoutMinutes,
    excludedDomains: [...stored.memorySaver.excludedDomains],
    neverSleepPinned: stored.memorySaver.neverSleepPinned,
    neverSleepAudible: stored.memorySaver.neverSleepAudible,
  };
}

function mapContractRangeToSiteDataRange(range: ClearBrowsingDataRequest['range']): ClearDataRange {
  switch (range) {
    case 'hour':
      return '1h';
    case 'day':
      return '24h';
    case 'week':
      return '7d';
    case 'fourWeeks':
    case 'all':
    default:
      return 'all';
  }
}

function contractRangeToSinceMs(
  range: ClearBrowsingDataRequest['range'],
  nowMs: number = Date.now(),
): number {
  const hourMs = 60 * 60 * 1000;
  const dayMs = 24 * hourMs;
  switch (range) {
    case 'hour':
      return Math.max(0, nowMs - hourMs);
    case 'day':
      return Math.max(0, nowMs - dayMs);
    case 'week':
      return Math.max(0, nowMs - 7 * dayMs);
    case 'fourWeeks':
      return Math.max(0, nowMs - 28 * dayMs);
    case 'all':
    default:
      return 0;
  }
}

function sanitizeSettingsPatch(raw: unknown): ContractTildeSettingsPatch {
  if (!raw || typeof raw !== 'object') return {};
  const record = raw as Record<string, unknown>;
  const patch: ContractTildeSettingsPatch = {};
  if (
    record.searchEngine === 'google' ||
    record.searchEngine === 'duckduckgo' ||
    record.searchEngine === 'kagi' ||
    record.searchEngine === 'brave' ||
    record.searchEngine === 'perplexity' ||
    record.searchEngine === 'custom'
  ) {
    patch.searchEngine = record.searchEngine;
  }
  if (typeof record.customSearchUrl === 'string') patch.customSearchUrl = record.customSearchUrl;
  if (typeof record.restoreSessionOnStartup === 'boolean') {
    patch.restoreSessionOnStartup = record.restoreSessionOnStartup;
  }
  if (typeof record.newPaneUrl === 'string') patch.newPaneUrl = record.newPaneUrl;
  if (record.blankLinkTarget === 'split' || record.blankLinkTarget === 'tab') {
    patch.blankLinkTarget = record.blankLinkTarget;
  }
  if (typeof record.downloadDir === 'string') patch.downloadDir = record.downloadDir;
  if (typeof record.askWhereToSave === 'boolean') patch.askWhereToSave = record.askWhereToSave;
  if (typeof record.autoCheckUpdates === 'boolean') {
    patch.autoCheckUpdates = record.autoCheckUpdates;
  }
  if (
    record.theme === 'system' ||
    record.theme === 'light' ||
    record.theme === 'dark'
  ) {
    patch.theme = record.theme;
  }
  if (
    record.defaultTabBarMode === 'hidden' ||
    record.defaultTabBarMode === 'top' ||
    record.defaultTabBarMode === 'side'
  ) {
    patch.defaultTabBarMode = record.defaultTabBarMode;
  }
  if (typeof record.paneHeaderAutoHide === 'boolean') {
    patch.paneHeaderAutoHide = record.paneHeaderAutoHide;
  }
  if (typeof record.defaultZoomLevel === 'number' && Number.isFinite(record.defaultZoomLevel)) {
    patch.defaultZoomLevel = record.defaultZoomLevel;
  }
  if (typeof record.reducedMotion === 'boolean') patch.reducedMotion = record.reducedMotion;
  if (typeof record.memorySaverEnabled === 'boolean') {
    patch.memorySaverEnabled = record.memorySaverEnabled;
  }
  if (
    typeof record.memorySaverIdleMinutes === 'number' &&
    Number.isFinite(record.memorySaverIdleMinutes)
  ) {
    patch.memorySaverIdleMinutes = record.memorySaverIdleMinutes;
  }
  if (Array.isArray(record.memorySaverNeverSleepHosts)) {
    patch.memorySaverNeverSleepHosts = record.memorySaverNeverSleepHosts.filter(
      (item): item is string => typeof item === 'string',
    );
  }
  if (typeof record.passwordManagerEnabled === 'boolean') {
    patch.passwordManagerEnabled = record.passwordManagerEnabled;
  }
  if (typeof record.passwordManagerAutoOfferSave === 'boolean') {
    patch.passwordManagerAutoOfferSave = record.passwordManagerAutoOfferSave;
  }
  if (typeof record.passwordManagerRequireTouchId === 'boolean') {
    patch.passwordManagerRequireTouchId = record.passwordManagerRequireTouchId;
  }
  if (typeof record.translationPreferredLanguage === 'string') {
    patch.translationPreferredLanguage = record.translationPreferredLanguage;
  }
  if (
    record.translationDefaultMode === 'replace' ||
    record.translationDefaultMode === 'bilingual'
  ) {
    patch.translationDefaultMode = record.translationDefaultMode;
  }
  if (Array.isArray(record.translationNeverTranslateSites)) {
    patch.translationNeverTranslateSites = record.translationNeverTranslateSites.filter(
      (item): item is string => typeof item === 'string',
    );
  }
  if (Array.isArray(record.translationNeverTranslateLanguages)) {
    patch.translationNeverTranslateLanguages = record.translationNeverTranslateLanguages.filter(
      (item): item is string => typeof item === 'string',
    );
  }
  return patch;
}

function sanitizeOptionalRectValue(value: unknown): Rect | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Partial<Rect>;
  if (
    typeof record.x !== 'number' || !Number.isFinite(record.x) ||
    typeof record.y !== 'number' || !Number.isFinite(record.y) ||
    typeof record.width !== 'number' || !Number.isFinite(record.width) ||
    typeof record.height !== 'number' || !Number.isFinite(record.height)
  ) {
    return undefined;
  }
  return { x: record.x, y: record.y, width: Math.max(0, record.width), height: Math.max(0, record.height) };
}

function sanitizePasswordFieldKind(value: unknown): PasswordAutofillFieldKind | null {
  return value === 'username' || value === 'current-password' || value === 'new-password'
    ? value
    : null;
}

function sanitizeSavePasswordInput(raw: unknown): SavePasswordInput {
  const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const displayName = asOptionalString(record.displayName);
  return {
    origin: asString(record.origin),
    username: asString(record.username),
    password: asString(record.password),
    ...(displayName !== undefined ? { displayName } : {}),
  };
}

function sanitizeUpdatePasswordInput(raw: unknown): UpdatePasswordInput {
  const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const patch: UpdatePasswordInput = {};
  if (typeof record.origin === 'string') patch.origin = record.origin;
  if (typeof record.username === 'string') patch.username = record.username;
  if (typeof record.password === 'string') patch.password = record.password;
  if (typeof record.displayName === 'string') patch.displayName = record.displayName;
  return patch;
}

function sanitizeGeneratePasswordOptions(raw: unknown): GeneratePasswordOptions | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const record = raw as Record<string, unknown>;
  const options: GeneratePasswordOptions = {};
  if (typeof record.length === 'number' && Number.isFinite(record.length)) {
    options.length = Math.trunc(record.length);
  }
  if (typeof record.uppercase === 'boolean') options.uppercase = record.uppercase;
  if (typeof record.lowercase === 'boolean') options.lowercase = record.lowercase;
  if (typeof record.digits === 'boolean') options.digits = record.digits;
  if (typeof record.symbols === 'boolean') options.symbols = record.symbols;
  return Object.keys(options).length > 0 ? options : undefined;
}

function sanitizePasswordSavePromptDecision(raw: unknown): PasswordSavePromptDecision {
  return raw === 'save' || raw === 'update' || raw === 'never' || raw === 'dismiss'
    ? raw
    : 'dismiss';
}

function sanitizeRespondSavePromptOptions(raw: unknown): { username?: string } | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const record = raw as Record<string, unknown>;
  return typeof record.username === 'string' ? { username: record.username } : undefined;
}

function sanitizeTranslationDisplayMode(value: unknown): TranslationDisplayMode {
  return value === 'bilingual' ? 'bilingual' : 'replace';
}

function sanitizeTranslatePaneOptions(raw: unknown): TranslatePaneOptions | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const record = raw as Record<string, unknown>;
  const options: TranslatePaneOptions = {};
  if (typeof record.sourceLanguage === 'string') {
    options.sourceLanguage = record.sourceLanguage;
  } else if (record.sourceLanguage === null) {
    options.sourceLanguage = null;
  }
  if (typeof record.targetLanguage === 'string' && record.targetLanguage.trim()) {
    options.targetLanguage = record.targetLanguage.trim();
  }
  if (record.mode === 'replace' || record.mode === 'bilingual') {
    options.mode = record.mode;
  }
  return Object.keys(options).length > 0 ? options : undefined;
}

function sanitizeOptionalPasswordAutofillData(
  raw: unknown,
): PasswordAutofillPopoverData | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const paneId = asString(record.paneId).trim();
  const origin = asString(record.origin).trim();
  const hostname = asString(record.hostname).trim();
  const fieldKind = sanitizePasswordFieldKind(record.fieldKind);
  if (!paneId || !origin || !fieldKind) return null;
  const rawOptions = Array.isArray(record.options) ? record.options : [];
  const options: PasswordAutofillOption[] = [];
  for (const item of rawOptions) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    const id = asString(entry.id).trim();
    const entryOrigin = asString(entry.origin).trim();
    if (!id || !entryOrigin) continue;
    const displayName = asOptionalString(entry.displayName);
    options.push({
      id,
      origin: entryOrigin,
      hostname: asString(entry.hostname).trim() || hostnameOf(entryOrigin) || entryOrigin,
      username: asString(entry.username),
      ...(displayName ? { displayName } : {}),
    });
  }
  return {
    paneId,
    origin,
    hostname: hostname || hostnameOf(origin) || origin,
    fieldKind,
    canGeneratePassword: record.canGeneratePassword === true,
    options,
  };
}

function passwordAutofillDataEqual(
  a: PasswordAutofillPopoverData | null | undefined,
  b: PasswordAutofillPopoverData | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.paneId !== b.paneId ||
    a.origin !== b.origin ||
    a.hostname !== b.hostname ||
    a.fieldKind !== b.fieldKind ||
    a.canGeneratePassword !== b.canGeneratePassword ||
    a.options.length !== b.options.length
  ) {
    return false;
  }
  for (let i = 0; i < a.options.length; i += 1) {
    const left = a.options[i]!;
    const right = b.options[i]!;
    if (
      left.id !== right.id ||
      left.origin !== right.origin ||
      left.hostname !== right.hostname ||
      left.username !== right.username ||
      left.displayName !== right.displayName
    ) {
      return false;
    }
  }
  return true;
}

const MAX_PASSWORD_CSV_IMPORT_BYTES = 16 * 1024 * 1024;
const PASSWORD_AUTOFILL_BLUR_DISMISS_MS = 180;

function sanitizeClearBrowsingDataRequest(raw: unknown): ClearBrowsingDataRequest {
  const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const rawRange = record.range;
  const range: ClearBrowsingDataRequest['range'] =
    rawRange === 'hour' ||
    rawRange === 'day' ||
    rawRange === 'week' ||
    rawRange === 'fourWeeks' ||
    rawRange === 'all'
      ? rawRange
      : 'all';
  const rawCats =
    record.categories && typeof record.categories === 'object'
      ? (record.categories as Record<string, unknown>)
      : {};
  return {
    range,
    categories: {
      ...(typeof rawCats.history === 'boolean' ? { history: rawCats.history } : {}),
      ...(typeof rawCats.cookiesAndSiteData === 'boolean'
        ? { cookiesAndSiteData: rawCats.cookiesAndSiteData }
        : {}),
      ...(typeof rawCats.cache === 'boolean' ? { cache: rawCats.cache } : {}),
      ...(typeof rawCats.downloads === 'boolean' ? { downloads: rawCats.downloads } : {}),
      ...(typeof rawCats.permissions === 'boolean' ? { permissions: rawCats.permissions } : {}),
    },
    ...(typeof record.host === 'string' && record.host.trim() ? { host: record.host.trim() } : {}),
  };
}

export interface ChromeCommandKeyboardInput {
  type: string;
  key: string;
  code?: string;
  meta?: boolean;
  control?: boolean;
  alt?: boolean;
  shift?: boolean;
  isAutoRepeat?: boolean;
}

export interface ParsedChromeCommandShortcut {
  meta: boolean;
  control: boolean;
  alt: boolean;
  shift: boolean;
  key: string;
  code?: string;
}

const CHROME_COMMAND_SPECIAL_KEYS: Readonly<Record<string, { key: string; code?: string }>> =
  Object.freeze({
    comma: { key: ',', code: 'Comma' },
    ',': { key: ',', code: 'Comma' },
    period: { key: '.', code: 'Period' },
    '.': { key: '.', code: 'Period' },
    slash: { key: '/', code: 'Slash' },
    '/': { key: '/', code: 'Slash' },
    backslash: { key: '\\', code: 'Backslash' },
    '\\': { key: '\\', code: 'Backslash' },
    minus: { key: '-', code: 'Minus' },
    '-': { key: '-', code: 'Minus' },
    equal: { key: '=', code: 'Equal' },
    '=': { key: '=', code: 'Equal' },
    plus: { key: '+', code: 'Equal' },
    bracketleft: { key: '[', code: 'BracketLeft' },
    '[': { key: '[', code: 'BracketLeft' },
    bracketright: { key: ']', code: 'BracketRight' },
    ']': { key: ']', code: 'BracketRight' },
    semicolon: { key: ';', code: 'Semicolon' },
    ';': { key: ';', code: 'Semicolon' },
    quote: { key: "'", code: 'Quote' },
    "'": { key: "'", code: 'Quote' },
    backquote: { key: '`', code: 'Backquote' },
    '`': { key: '`', code: 'Backquote' },
    space: { key: ' ', code: 'Space' },
    tab: { key: 'tab', code: 'Tab' },
    enter: { key: 'enter', code: 'Enter' },
    return: { key: 'enter', code: 'Enter' },
    escape: { key: 'escape', code: 'Escape' },
    esc: { key: 'escape', code: 'Escape' },
    backspace: { key: 'backspace', code: 'Backspace' },
    delete: { key: 'delete', code: 'Delete' },
    insert: { key: 'insert', code: 'Insert' },
    home: { key: 'home', code: 'Home' },
    end: { key: 'end', code: 'End' },
    pageup: { key: 'pageup', code: 'PageUp' },
    pagedown: { key: 'pagedown', code: 'PageDown' },
    up: { key: 'arrowup', code: 'ArrowUp' },
    arrowup: { key: 'arrowup', code: 'ArrowUp' },
    down: { key: 'arrowdown', code: 'ArrowDown' },
    arrowdown: { key: 'arrowdown', code: 'ArrowDown' },
    left: { key: 'arrowleft', code: 'ArrowLeft' },
    arrowleft: { key: 'arrowleft', code: 'ArrowLeft' },
    right: { key: 'arrowright', code: 'ArrowRight' },
    arrowright: { key: 'arrowright', code: 'ArrowRight' },
    medianexttrack: { key: 'mediatracknext', code: 'MediaTrackNext' },
    mediaprevtrack: { key: 'mediatrackprevious', code: 'MediaTrackPrevious' },
    mediaplaypause: { key: 'mediaplaypause', code: 'MediaPlayPause' },
    mediastop: { key: 'mediastop', code: 'MediaStop' },
  });

/**
 * Parses a Chrome manifest `commands` shortcut string (e.g. `"Command+Shift+Y"`,
 * `"Ctrl+Shift+U"`, `"MacCtrl+Shift+L"`, `"Alt+Shift+P"`) into modifier flags +
 * normalized key/code matcher. Follows Chrome's macOS convention where `"Ctrl"`
 * maps to Command (`meta`) and `"MacCtrl"` maps to physical Control (`control`).
 */
export function parseChromeCommandAccelerator(
  shortcut: string,
  platform: NodeJS.Platform = process.platform,
): ParsedChromeCommandShortcut | null {
  if (typeof shortcut !== 'string') return null;
  const trimmed = shortcut.trim();
  if (!trimmed) return null;
  const parts = trimmed
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;

  const isMac = platform === 'darwin';
  let meta = false;
  let control = false;
  let alt = false;
  let shift = false;
  let keyToken: string | null = null;

  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === 'command' || lower === 'cmd' || lower === 'meta') {
      meta = true;
    } else if (lower === 'commandorcontrol' || lower === 'cmdorctrl') {
      if (isMac) meta = true;
      else control = true;
    } else if (lower === 'ctrl' || lower === 'control') {
      if (isMac) meta = true;
      else control = true;
    } else if (lower === 'macctrl') {
      control = true;
    } else if (lower === 'alt' || lower === 'option' || lower === 'opt') {
      alt = true;
    } else if (lower === 'shift') {
      shift = true;
    } else if (keyToken === null) {
      keyToken = part;
    } else {
      return null;
    }
  }

  if (!keyToken) return null;
  const lowerKey = keyToken.toLowerCase();
  const isFunctionOrMedia =
    /^f([1-9]|1\d|2[0-4])$/.test(lowerKey) || lowerKey.startsWith('media');
  if (!isFunctionOrMedia && !meta && !control && !alt) {
    return null;
  }

  if (/^[a-z]$/i.test(keyToken)) {
    const upper = keyToken.toUpperCase();
    return { meta, control, alt, shift, key: lowerKey, code: `Key${upper}` };
  }
  if (/^[0-9]$/.test(keyToken)) {
    return { meta, control, alt, shift, key: keyToken, code: `Digit${keyToken}` };
  }
  if (/^f([1-9]|1\d|2[0-4])$/.test(lowerKey)) {
    return { meta, control, alt, shift, key: lowerKey, code: keyToken.toUpperCase() };
  }
  const special = CHROME_COMMAND_SPECIAL_KEYS[lowerKey];
  if (special) {
    return { meta, control, alt, shift, key: special.key, code: special.code };
  }
  return { meta, control, alt, shift, key: lowerKey };
}

export function matchesChromeCommandShortcut(
  input: ChromeCommandKeyboardInput,
  shortcut: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (input.type !== 'keyDown' || input.isAutoRepeat) return false;
  const parsed = parseChromeCommandAccelerator(shortcut, platform);
  if (!parsed) return false;
  if (
    Boolean(input.meta) !== parsed.meta ||
    Boolean(input.control) !== parsed.control ||
    Boolean(input.alt) !== parsed.alt ||
    Boolean(input.shift) !== parsed.shift
  ) {
    return false;
  }
  if (parsed.code && input.code && input.code === parsed.code) {
    return true;
  }
  return (input.key || '').toLowerCase() === parsed.key;
}

const RESERVED_TILDE_CORE_SHORTCUTS: readonly string[] = Object.freeze([
  // Standard macOS / app / editing shortcuts
  'CommandOrControl+Q',
  'CommandOrControl+H',
  'CommandOrControl+Alt+H',
  'CommandOrControl+M',
  'CommandOrControl+W',
  'CommandOrControl+A',
  'CommandOrControl+C',
  'CommandOrControl+V',
  'CommandOrControl+X',
  'CommandOrControl+Z',
  'CommandOrControl+Shift+Z',
  // Tilde core window, tab, pane, navigation, and DevTools shortcuts
  'CommandOrControl+N',
  'CommandOrControl+T',
  'CommandOrControl+Shift+T',
  'CommandOrControl+D',
  'CommandOrControl+Shift+D',
  'CommandOrControl+L',
  'CommandOrControl+Shift+W',
  'CommandOrControl+K',
  'CommandOrControl+,',
  'CommandOrControl+Shift+Backspace',
  'CommandOrControl+P',
  'CommandOrControl+Alt+U',
  'CommandOrControl+Shift+C',
  'CommandOrControl+Shift+Enter',
  'CommandOrControl+Shift+=',
  'CommandOrControl+R',
  'CommandOrControl+Alt+R',
  'CommandOrControl+Alt+M',
  'CommandOrControl+/',
  'CommandOrControl+Alt+/',
  'CommandOrControl+Shift+H',
  'CommandOrControl+[',
  'CommandOrControl+]',
  'CommandOrControl+B',
  'CommandOrControl+F',
  'CommandOrControl+Shift+F',
  'CommandOrControl+G',
  'CommandOrControl+Shift+G',
  'CommandOrControl+Alt+I',
  'CommandOrControl+Shift+Alt+I',
  'CommandOrControl+=',
  'CommandOrControl+-',
  'CommandOrControl+0',
  'CommandOrControl+1',
  'CommandOrControl+2',
  'CommandOrControl+3',
  'CommandOrControl+4',
  'CommandOrControl+5',
  'CommandOrControl+6',
  'CommandOrControl+7',
  'CommandOrControl+8',
  'CommandOrControl+9',
  'MacCtrl+Tab',
  'MacCtrl+Shift+Tab',
  'CommandOrControl+Alt+Left',
  'CommandOrControl+Alt+Right',
  'CommandOrControl+Alt+Up',
  'CommandOrControl+Alt+Down',
  'CommandOrControl+Shift+Alt+Left',
  'CommandOrControl+Shift+Alt+Right',
  'CommandOrControl+Shift+Alt+Up',
  'CommandOrControl+Shift+Alt+Down',
]);

export function isReservedTildeCoreShortcut(
  input: ChromeCommandKeyboardInput,
  platform: NodeJS.Platform = process.platform,
): boolean {
  for (const reserved of RESERVED_TILDE_CORE_SHORTCUTS) {
    if (matchesChromeCommandShortcut(input, reserved, platform)) {
      return true;
    }
  }
  return false;
}

export interface ExtensionCommandCandidate {
  id: string;
  enabled: boolean;
  commands: readonly ChromeCommandInfo[];
}

export function findMatchingExtensionCommand(
  input: ChromeCommandKeyboardInput,
  extensions: readonly ExtensionCommandCandidate[],
  platform: NodeJS.Platform = process.platform,
): { extensionId: string; commandName: string } | null {
  if (input.type !== 'keyDown' || input.isAutoRepeat) return null;
  if (isReservedTildeCoreShortcut(input, platform)) return null;
  for (const ext of extensions) {
    if (!ext.enabled || !ext.commands || ext.commands.length === 0) continue;
    for (const cmd of ext.commands) {
      if (!cmd.name || !cmd.shortcut) continue;
      if (matchesChromeCommandShortcut(input, cmd.shortcut, platform)) {
        return { extensionId: ext.id, commandName: cmd.name };
      }
    }
  }
  return null;
}

export type ExtensionToolbarClickOutcome = 'ignore' | 'open-popup' | 'dispatch-on-clicked';

/**
 * Resolves what happens when a user clicks an extension toolbar button (or invokes
 * `_execute_action` / `_execute_browser_action`):
 * - Disabled extension or `chrome.action.disable(tabId)` -> `'ignore'`
 * - Effective `defaultPopup` + `popupUrl` present -> `'open-popup'`
 * - No popup (manifest omitted or cleared via `chrome.action.setPopup({ popup: '' })`) -> `'dispatch-on-clicked'`
 */
export function resolveExtensionToolbarClick(input: {
  extension: Pick<ExtensionSnapshot, 'id' | 'enabled' | 'defaultPopup' | 'popupUrl'> | null;
  actionEnabled?: boolean;
}): ExtensionToolbarClickOutcome {
  const { extension, actionEnabled = true } = input;
  if (!extension || !extension.enabled || !actionEnabled) {
    return 'ignore';
  }
  if (extension.defaultPopup && extension.popupUrl) {
    return 'open-popup';
  }
  return 'dispatch-on-clicked';
}

export class MainWindow implements RegistrableWindow<WebContents> {
  private static readonly MAX_COMMAND_HISTORY = 50;

  readonly controller: WorkspaceController;
  readonly window: BaseWindow;
  readonly windowId: number;
  readonly profileId: string;
  readonly chromeView: WebContentsView;
  readonly paneViews: PaneViewManager;
  readonly floatingChrome: FloatingPaneChromeManager;
  readonly commandBar: CommandBarController;
  readonly findBar: FindBarController;
  readonly extensionsManagerOverlay: ExtensionsManagerController;
  readonly settingsOverlay: SettingsOverlayController;
  readonly topPopoverOverlay: TopPopoverController;
  readonly passiveHud: PassiveHudController;
  readonly downloads: DownloadManager;
  readonly swipeIndicator: SwipeIndicatorController;
  readonly overlay: OverlayWindowController;
  readonly extensionPopup: ExtensionPopupHost;
  /** Resolves when the chrome UI document (or fallback page) finished loading. */
  readonly chromeReady: Promise<void>;
  /** Diagnostics collected from the chrome renderer (console errors, crashes, load failures). */
  readonly diagnostics: RendererDiagnostics = createRendererDiagnostics();
  /** Last traffic-light visibility applied through setWindowButtonVisibility. */
  trafficLightVisible: boolean | null = null;
  /** Last traffic-light top-left position applied through setWindowButtonPosition (null when hidden). */
  trafficLightPosition: { x: number; y: number } | null = null;
  /** Window backdrop in effect: native Liquid Glass, vibrancy, or an opaque window. */
  readonly glassBackend: GlassBackend;

  onClosed?: () => void;

  private readonly log: (message: string) => void;
  private readonly shouldShow: boolean;
  private unsubscribeState: () => void = () => undefined;
  private unsubscribeDrag: () => void = () => undefined;
  private unsubscribeExtensions: () => void = () => undefined;
  private unsubscribeExtensionLifecycle: () => void = () => undefined;
  private unsubscribeDownloads: () => void = () => undefined;
  private unsubscribeSettings: () => void = () => undefined;
  private unsubscribePermissions: () => void = () => undefined;
  private unsubscribePasswords: () => void = () => undefined;
  private unsubscribeWebAuthn: () => void = () => undefined;
  private unsubscribeWebAuthnHybrid: () => void = () => undefined;
  private unsubscribeTranslation: () => void = () => undefined;
  private readonly ownsDownloadManager: boolean;
  private dragActive = false;
  private fullScreenState: HtmlFullScreenState = createHtmlFullScreenState(false);
  private disposed = false;
  private shown = false;
  private showFallbackTimer: NodeJS.Timeout | null = null;
  private trafficLightWarned = false;
  private history: CommandHistoryEntry[] = [];
  private readonly browsingSession?: Session;
  private readonly browsingStore?: BrowsingStore;
  private readonly extensionManager?: ExtensionManager;
  private readonly extensionActionStore?: ChromeActionStateStore;
  private readonly extensionContextMenus?: ChromeContextMenusRegistry;
  private readonly extensionWebNavigation?: ChromeWebNavigationTracker;
  private readonly webStoreCoordinator: WebStoreInstallCoordinator;
  private readonly settingsStore?: SettingsStore;
  private unregisterExtensionHost: () => void = () => undefined;
  private readonly siteDataManager?: SiteDataManager;
  private readonly permissionManager?: PermissionManager;
  private readonly passwordManager?: PasswordManager;
  private readonly memorySaver?: MemorySaverScheduler;
  private readonly webAuthnManager?: WebAuthnManager;
  private readonly translationService?: TranslationService;
  private activeWebAuthnPromptId: string | null = null;
  private activeWebAuthnHybridPromptId: string | null = null;
  private readonly getProfilesSnapshot?: () => ProfileSummary[];
  private readonly updateCallbacks?: MainWindowUpdateCallbacks;
  private readonly onWindowBoundsChange?: (bounds: Rect) => void;
  private readonly onPaneHeaderAutoHideChange?: (enabled: boolean) => void;
  private readonly onTabCountChange?: (window: MainWindow) => void;
  private readonly onWindowFocused?: (window: MainWindow) => void;
  private readonly onRequestNewWindow?: (sourceWindow: MainWindow) => void;
  private readonly onDetachTabToNewWindow?: (
    payload: TransferredTabPayload,
    bounds: Rect,
    sourceWindow: MainWindow,
  ) => void;
  private readonly onDetachPaneToNewWindow?: (
    payload: TransferredPanePayload,
    bounds: Rect,
    sourceWindow: MainWindow,
  ) => void;
  private findState: FindInPageSnapshot | null = null;
  private findFocusCounter = 0;
  private tabRenameRequestSeq = 0;
  private tabRenameRequestId: number | undefined;
  private tabRenameTargetId: string | undefined;
  private downloadSnapshots: DownloadItemSnapshot[] = [];
  private extensionSnapshots: ExtensionSnapshot[] = [];
  private extensionsManagerState: ExtensionsManagerSnapshot | null = null;
  private pendingExtensionInstall: WebStoreInstallPromptSnapshot | null = null;
  private fallbackSettings: ContractTildeSettings = storeSettingsToContract(DEFAULT_TILDE_SETTINGS);
  private reducedMotion = false;
  private resolvedTheme: ResolvedTheme = 'dark';
  private topPopoverState: TopPopoverState = { kind: 'none' };
  private passwordBlurDismissTimer: NodeJS.Timeout | null = null;
  private passwordAutofillKeyboardFocused = false;
  private lastActiveTabIdForPasswords: string | null = null;
  private hoveredLinkUrl: string | null = null;
  private toasts: ToastSnapshot[] = [];
  private toastSeq = 0;
  private readonly toastTimers = new Map<string, NodeJS.Timeout>();
  private readonly syncingSleepPaneIds = new Set<string>();
  private siteInfoRequestSeq = 0;
  private lastFocusedBrowsingPaneId: string | null = null;
  private lastChromeActiveTabId: number | null = null;
  private readonly knownChromeTabIds = new Set<number>();
  private knownPaneIds = new Set<string>();
  private lastUrlFocusRequestId: string | number | undefined;
  private suppressAutoFocusNewPane = false;
  private lastReportedTabCount = -1;
  private armedLinkDrag: {
    sourcePaneId: string;
    url: string;
    title: string;
    altPressed: boolean;
    lastPointer: Point;
    initialScreenCursor: Point | null;
  } | null = null;
  private linkDragPollTimer: NodeJS.Timeout | null = null;
  private pendingLinkDragEndTimer: NodeJS.Timeout | null = null;
  private lastOverlayLinkDragAt = 0;
  private altKeyHeldFromKeyboard: boolean | null = null;
  private linkDragCanceledByEscape = false;

  constructor(options: MainWindowOptions) {
    this.controller = options.controller;
    this.profileId = options.profileId?.trim() || DEFAULT_PROFILE_ID;
    this.log = options.log ?? ((message) => console.log(`[tilde:window] ${message}`));
    this.shouldShow = options.show !== false;
    this.animateLayout = options.animateLayout !== false;
    this.browsingSession = options.browsingSession;
    this.browsingStore = options.browsingStore;
    this.extensionManager = options.extensionManager;
    this.extensionActionStore = options.extensionActionStore;
    this.extensionContextMenus = options.extensionContextMenus;
    this.extensionWebNavigation = options.extensionWebNavigation;
    this.settingsStore = options.settingsStore;
    this.siteDataManager = options.siteDataManager;
    this.permissionManager = options.permissionManager;
    this.passwordManager = options.passwordManager;
    this.memorySaver = options.memorySaver;
    this.webAuthnManager = options.webAuthnManager;
    this.translationService = options.translationService;
    this.getProfilesSnapshot = options.getProfilesSnapshot;
    this.updateCallbacks = options.updateCallbacks;
    this.onWindowBoundsChange = options.onWindowBoundsChange;
    this.onPaneHeaderAutoHideChange = options.onPaneHeaderAutoHideChange;
    this.onTabCountChange = options.onTabCountChange;
    this.onWindowFocused = options.onWindowFocused;
    this.onRequestNewWindow = options.onRequestNewWindow;
    this.onDetachTabToNewWindow = options.onDetachTabToNewWindow;
    this.onDetachPaneToNewWindow = options.onDetachPaneToNewWindow;
    this.paneHeaderAutoHide = this.controller.isPaneHeaderAutoHide();

    const initialStoredSettings = this.settingsStore?.get() ?? DEFAULT_TILDE_SETTINGS;
    const initialThemePref = initialStoredSettings.appearance.theme;
    const initialThemeSource =
      initialThemePref === 'light' || initialThemePref === 'dark' ? initialThemePref : 'system';
    if (nativeTheme && nativeTheme.themeSource !== initialThemeSource) {
      nativeTheme.themeSource = initialThemeSource;
    }
    this.reducedMotion = initialStoredSettings.appearance.reducedMotion;
    this.resolvedTheme =
      initialThemeSource === 'light'
        ? 'light'
        : initialThemeSource === 'dark'
          ? 'dark'
          : typeof nativeTheme?.shouldUseDarkColors === 'boolean'
            ? (nativeTheme.shouldUseDarkColors ? 'dark' : 'light')
        : 'dark';
    this.controller.setSearchSettings({
      searchEngine: initialStoredSettings.general.searchEngine,
      customSearchUrl: initialStoredSettings.general.customSearchUrl,
      newPaneUrl: initialStoredSettings.general.homepageUrl,
      blankLinkTarget: initialStoredSettings.general.newLinkBehavior,
    });

    const glass = planWindowGlass(this.log, this.resolvedTheme);
    const initialRect = options.initialWindowBounds;
    const restoredWidth =
      initialRect && initialRect.width >= 800 ? Math.round(initialRect.width) : 1440;
    const restoredHeight =
      initialRect && initialRect.height >= 540 ? Math.round(initialRect.height) : 900;
    this.window = new BaseWindow({
      ...(initialRect
        ? { x: Math.round(initialRect.x), y: Math.round(initialRect.y) }
        : {}),
      width: restoredWidth,
      height: restoredHeight,
      minWidth: 800,
      minHeight: 540,
      title: 'Tilde',
      show: false,
      ...glass.windowOptions,
    });
    this.windowId = this.window.id;
    try {
      this.fullScreenState = createHtmlFullScreenState(this.window.isFullScreen());
    } catch {
      this.fullScreenState = createHtmlFullScreenState(false);
    }
    const initialTabBarMode = this.controller.getSnapshot().tabBarMode;
    this.glassBackend = applyWindowGlass(this.window, glass, this.log, {
      showTrafficLights: initialTabBarMode !== 'hidden',
    });

    const initialBounds = this.window.getContentBounds();

    // 1. Chrome UI view fills the whole window content area.
    this.chromeView = new WebContentsView({
      webPreferences: {
        partition: SHELL_SESSION_PARTITION,
        preload: options.preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: true,
        backgroundThrottling: false,
      },
    });
    // Clear, so the window backdrop shows through the shell chrome.
    try {
      (this.chromeView as unknown as { setBackgroundColor?: (color: string) => void }).setBackgroundColor?.(
        '#00000000',
      );
    } catch {
      // optional
    }
    applyPaneVisualZoomLimits(this.chromeView.webContents, true);
    this.chromeView.webContents.on('dom-ready', () => {
      applyPaneVisualZoomLimits(this.chromeView.webContents, true);
    });
    try {
      this.chromeView.webContents.setUserAgent(options.userAgent);
    } catch (error) {
      this.log(`could not set chrome user agent: ${String(error)}`);
    }
    this.chromeView.setBounds({
      x: 0,
      y: 0,
      width: Math.max(0, initialBounds.width),
      height: Math.max(0, initialBounds.height),
    });
    this.chromeSize = {
      width: Math.max(0, initialBounds.width),
      height: Math.max(0, initialBounds.height),
    };
    this.window.contentView.addChildView(this.chromeView);

    // 2. Pane views (both tiled and floating), stacked above the chrome view.
    const panePreloadPath =
      options.panePreloadPath ?? path.join(path.dirname(options.preloadPath), 'pane-preload.js');
    this.paneViews = new PaneViewManager({
      contentView: this.window.contentView,
      window: this.window,
      userAgent: options.userAgent,
      ...(options.browsingSession ? { session: options.browsingSession } : {}),
      panePreloadPath,
      memorySaver: this.memorySaver,
      ...(options.webAuthnManager ? { webAuthnManager: options.webAuthnManager } : {}),
      ...(this.passwordManager ? { passwordManager: this.passwordManager } : {}),
      ...(this.translationService ? { translationService: this.translationService } : {}),
      passwordManagerEnabled: initialStoredSettings.passwords.enabled,
      memorySaverConfig: storeSettingsToMemorySaverConfig(initialStoredSettings),
      resolvedTheme: this.resolvedTheme,
      defaultZoomFactor: initialStoredSettings.appearance.defaultZoomFactor,
      callbacks: {
        onMetadata: (paneId: string, patch: PaneMetadataPatch) => {
          this.controller.updatePaneMetadata(paneId, patch);
          this.recordPaneHistory(paneId);
          this.notifyChromeTabUpdated(paneId, patch);
        },
        onRequestNewTab: (url: string) => {
          this.controller.createTab({ url });
          const activePaneId = this.controller.getSnapshot().activePaneId;
          if (activePaneId) this.paneViews.focusPaneView(activePaneId);
        },
        onRequestSplit: (paneId: string, direction: DockDirection, url: string) => {
          const snap = this.controller.getSnapshot();
          const isFloating = (snap.floatingPanes ?? []).some((p) => p.id === paneId);
          const splitTarget = isFloating ? snap.panes[0]?.id : paneId;
          if (splitTarget) {
            const newPaneId = this.controller.splitPane(splitTarget, direction, url);
            if (newPaneId) {
              this.paneViews.focusPaneView(newPaneId);
              return;
            }
          }
          this.controller.createTab({ url });
          const activePaneId = this.controller.getSnapshot().activePaneId;
          if (activePaneId) this.paneViews.focusPaneView(activePaneId);
        },
        onFocus: (paneId: string) => {
          this.controller.focusPane(paneId);
        },
        onPointerDown: (paneId: string) => {
          this.handlePanePointerDown(paneId);
        },
        onWebContentsCreated: (paneId: string, webContents: WebContents) => {
          this.attachGlobalKeyboardHandler(webContents);
          this.notifyChromeTabCreatedOrDestroyed(paneId, webContents);
        },
        onPageBackground: () => {
          this.refresh(false);
        },
        onNavigationEvent: (event) => {
          this.handlePaneNavigationEvent(event);
        },
        onFoundInPage: (paneId, result) => {
          this.handleFoundInPage(paneId, result);
        },
        onZoomChange: () => {
          this.refresh(false);
        },
        onInspectElement: (paneId, x, y) => {
          this.openDevTools(paneId, 'companion-split', { x, y });
        },
        onDevToolsStateChange: () => {
          this.refresh(false);
        },
        onRequestClosePane: (companionPaneId) => {
          if (this.disposed) return;
          const openIds = this.controller.getAllPaneIds();
          if (!openIds.includes(companionPaneId)) return;
          const inspectedId = this.paneViews.getInspectedPaneIdForCompanion(companionPaneId);
          this.controller.closePane(companionPaneId);
          if (inspectedId && this.controller.getAllPaneIds().includes(inspectedId)) {
            this.paneViews.focusPaneView(inspectedId);
          }
        },
        onHtmlFullScreenChange: (paneId, entering) => {
          this.handlePaneHtmlFullScreenChange(paneId, entering);
        },
        onHoverUrlChange: (_paneId, url) => {
          this.setHoveredLinkUrl(url);
        },
        onLoadProgress: () => {
          this.refresh(false);
        },
        onLoadError: () => {
          this.refresh(false);
        },
        onRenderProcessGone: () => {
          this.refresh(false);
        },
        onSecurityStateChange: () => {
          this.refresh(false);
        },
        onHttpAuthRequest: () => {
          this.refresh(false);
        },
        onResilienceChange: (event) => {
          if (
            event.reason === 'auth-enqueued' ||
            event.reason === 'auth-responded' ||
            event.reason === 'auth-cancelled'
          ) {
            this.refresh(false);
          }
        },
        onPaneSleepChange: (paneId, isSleeping) => {
          this.handlePaneSleepChange(paneId, isSleeping);
        },
        onOpenSiteInfo: (paneId) => {
          void this.openSiteInfoPopover(paneId);
        },
        onCopyPaneUrl: (paneId) => {
          this.copyPaneUrl(paneId);
        },
        onPrintPane: (paneId) => {
          void this.printPane(paneId);
        },
        onToggleZoomPane: (paneId) => {
          this.toggleZoomPane(paneId);
        },
        onDuplicatePane: (paneId) => {
          this.duplicatePane(paneId);
        },
        onSleepPane: (paneId) => {
          this.sleepPane(paneId);
        },
        onTranslatePane: (paneId) => {
          void this.translatePane(paneId);
        },
        onRevertPaneTranslation: (paneId) => {
          this.revertPaneTranslation(paneId);
        },
        getChromeTabInfo: (paneId) => this.getChromeTabInfoForPane(paneId),
        onWebNavigationEvent: (_paneId, event) => {
          this.handlePaneWebNavigationEvent(event);
        },
      },
      log: options.log ? options.log : undefined,
    });

    // 3. Per-floating-pane transparent chrome/rim views stacked above tiled panes.
    this.floatingChrome = new FloatingPaneChromeManager({
      window: this.window,
      preloadPath: options.preloadPath,
      userAgent: options.userAgent,
      log: options.log,
      onWebContentsCreated: (_paneId: string, webContents: WebContents) => {
        this.attachGlobalKeyboardHandler(webContents);
      },
    });

    // 4. Transparent drag overlay child window (click-through at rest; input shield while dragging).
    this.overlay = new OverlayWindowController(
      this.window,
      options.overlayPreloadPath,
      options.log,
      (webContents) => this.attachGlobalKeyboardHandler(webContents),
      this.resolvedTheme,
    );

    // 5. Auto-hide tiled pane titlebar, attached above tiled panes only while revealed.
    this.header = new FloatingHeaderController({
      window: this.window,
      preloadPath: options.preloadPath,
      userAgent: options.userAgent,
      log: this.log,
      onChange: () => this.refresh(false),
      onHidden: (hadFocus: boolean) => {
        if (!hadFocus || this.disposed || this.commandBar.isOpen() || !this.isWindowFocused()) return;
        const activePaneId = this.controller.getSnapshot().activePaneId;
        if (activePaneId) this.paneViews.focusPaneView(activePaneId);
      },
    });
    this.header.setEnabled(this.paneHeaderAutoHide);
    const headerWebContents = this.header.getWebContents();
    if (headerWebContents) this.attachGlobalKeyboardHandler(headerWebContents);

    // 6. Top-layer Command Bar (`⌘K`) host, stacked above all tiled and floating panes only while open.
    const commandPreloadPath =
      options.commandPreloadPath ?? path.join(path.dirname(options.preloadPath), 'command-preload.js');
    this.commandBar = new CommandBarController({
      window: this.window,
      preloadPath: commandPreloadPath,
      userAgent: options.userAgent,
      log: options.log,
      resolvedTheme: this.resolvedTheme,
      onWebContentsCreated: (webContents) => this.attachGlobalKeyboardHandler(webContents),
      onOpenChange: (open) => {
        this.controller.setCommandBarOpen(open);
        this.refresh(false);
      },
      onClosed: (restoreFocus) => {
        if (!restoreFocus || this.disposed || !this.isWindowFocused()) return;
        const activePaneId = this.controller.getSnapshot().activePaneId;
        if (activePaneId) this.paneViews.focusPaneView(activePaneId);
      },
    });

    // 7. Dedicated top-layer Find in Page (`⌘F`) host, stacked above all pane views.
    this.findBar = new FindBarController({
      window: this.window,
      preloadPath: options.preloadPath,
      userAgent: options.userAgent,
      log: options.log,
      onWebContentsCreated: (webContents) => this.attachGlobalKeyboardHandler(webContents),
    });

    // 7b. Dedicated top-layer Extensions Manager popover host, stacked above all pane views.
    this.extensionsManagerOverlay = new ExtensionsManagerController({
      window: this.window,
      preloadPath: options.preloadPath,
      userAgent: options.userAgent,
      log: options.log,
      onWebContentsCreated: (webContents) => this.attachGlobalKeyboardHandler(webContents),
    });

    // 7b2. Dedicated top-layer popover & HUD overlay host (#top-popover), stacked above pane views & find bar.
    this.topPopoverOverlay = new TopPopoverController({
      window: this.window,
      preloadPath: options.preloadPath,
      userAgent: options.userAgent,
      log: options.log,
      onWebContentsCreated: (webContents) => this.attachGlobalKeyboardHandler(webContents),
    });

    // 7b2b. Native click-through passive HUD child window (link hover pill & toasts).
    this.passiveHud = new PassiveHudController({
      window: this.window,
      log: options.log,
      resolvedTheme: this.resolvedTheme,
    });

    // 7b3. Dedicated top-layer Settings overlay host (#settings), stacked above popovers & extensions manager.
    this.settingsOverlay = new SettingsOverlayController({
      window: this.window,
      preloadPath: options.preloadPath,
      userAgent: options.userAgent,
      log: options.log,
      onWebContentsCreated: (webContents) => this.attachGlobalKeyboardHandler(webContents),
      onOpenChange: () => {
        this.refresh(false);
      },
    });

    // 7c. Top-layer GPU-composited edge-chevron overlay for two-finger trackpad back/forward swipes.
    this.swipeIndicator = new SwipeIndicatorController({
      window: this.window,
      preloadPath: options.preloadPath,
      userAgent: options.userAgent,
      log: options.log,
      resolvedTheme: this.resolvedTheme,
    });

    // 8. Session download manager streaming live progress snapshots to the shell UI.
    if (options.downloadManager) {
      this.ownsDownloadManager = false;
      this.downloads = options.downloadManager;
      this.unsubscribeDownloads = this.downloads.subscribe((downloads) => {
        this.downloadSnapshots = downloads;
        this.refresh(false);
      });
    } else {
      this.ownsDownloadManager = true;
      this.downloads = new DownloadManager({
        ...(options.browsingSession ? { session: options.browsingSession } : {}),
        onChange: (downloads) => {
          this.downloadSnapshots = downloads;
          this.refresh(false);
        },
        log: options.log,
      });
    }
    this.downloadSnapshots = this.downloads.getSnapshots();

    // 9. Extension browser-action popover host (anchored floating window in browsing session).
    this.extensionPopup = new ExtensionPopupHost({
      hostWindow: this.window,
      ...(options.browsingSession ? { session: options.browsingSession } : {}),
      getExtension: (extensionId) =>
        this.extensionManager?.getExtension(
          extensionId,
          this.getActiveChromeTabId() ?? undefined,
        ) ?? null,
      getActiveTabTarget: () => this.resolveActiveBrowsingTarget(),
      onOpenUrl: (url) => {
        const snap = this.controller.getSnapshot();
        const target = this.resolveActiveBrowsingPaneId(snap);
        if (target && snap.panes.some((pane) => pane.id === target)) {
          const newPaneId = this.controller.splitPane(target, 'right', url);
          if (newPaneId) {
            this.paneViews.focusPaneView(newPaneId);
            return;
          }
        }
        this.controller.createTab({ url });
        const activePaneId = this.controller.getSnapshot().activePaneId;
        if (activePaneId) this.paneViews.focusPaneView(activePaneId);
      },
      show: this.shouldShow,
      log: options.log,
      resolvedTheme: this.resolvedTheme,
    });

    this.webStoreCoordinator = new WebStoreInstallCoordinator({
      extensionManager: this.extensionManager,
      getProfileName: () => this.resolveActiveProfileName(),
      downloadOptions: options.webStoreDownloadOptions ?? null,
      onPromptChange: (prompt) => {
        this.handlePendingExtensionInstallChange(prompt);
      },
      onToast: (message, tone) => {
        this.pushToast(message, tone);
      },
      log: (message) => this.log(`[webstore] ${message}`),
    });

    if (this.extensionManager) {
      this.extensionSnapshots = this.extensionManager.listExtensions(
        this.getActiveChromeTabId() ?? undefined,
      );
      this.unsubscribeExtensions = this.extensionManager.subscribe(() => {
        if (this.disposed) return;
        this.extensionSnapshots = this.extensionManager!.listExtensions(
          this.getActiveChromeTabId() ?? undefined,
        );
        this.extensionPopup.handleExtensionsChanged(this.extensionSnapshots);
        this.refresh(false);
      });
      this.unsubscribeExtensionLifecycle = this.extensionManager.subscribeLifecycle((event) => {
        if (this.disposed) return;
        this.paneViews.broadcastWebStoreManagementEvent(
          toWebStoreManagementEventPayload(event),
        );
      });
    }

    if (this.settingsStore) {
      this.unsubscribeSettings = this.settingsStore.onChange((next, previous) => {
        this.applySettingsChange(next, previous);
      });
    }

    if (this.permissionManager) {
      this.unsubscribePermissions = this.permissionManager.onPromptsChange(() => {
        if (this.disposed) return;
        this.refresh(false);
      });
    }

    if (this.passwordManager) {
      this.passwordManager.updateConfig(initialStoredSettings.passwords);
      this.unsubscribePasswords = this.passwordManager.onChange(() => {
        this.handlePasswordManagerStateChange();
      });
    }

    if (this.webAuthnManager) {
      this.unsubscribeWebAuthn = this.webAuthnManager.onPromptsChange(() => {
        this.handleWebAuthnPromptsChange();
      });
      this.unsubscribeWebAuthnHybrid = this.webAuthnManager.onHybridPromptsChange(() => {
        this.handleWebAuthnHybridPromptsChange();
      });
    }

    if (this.translationService) {
      this.unsubscribeTranslation = this.translationService.onChange((changedPaneId) => {
        if (this.disposed) return;
        if (
          changedPaneId === null ||
          this.knownPaneIds.has(changedPaneId) ||
          this.controller.getAllPaneIds().includes(changedPaneId)
        ) {
          this.refresh(false);
        }
      });
    }

    attachRendererDiagnostics(this.chromeView.webContents, 'shell', this.diagnostics);
    this.attachGlobalKeyboardHandler(this.chromeView.webContents);

    this.chromeReady = new Promise<void>((resolve) => {
      let resolved = false;
      const done = (): void => {
        if (resolved) return;
        resolved = true;
        resolve();
      };
      const timer = setTimeout(done, 6000);
      if (typeof timer.unref === 'function') timer.unref();
      this.chromeView.webContents.once('did-finish-load', () => {
        clearTimeout(timer);
        done();
      });
      this.chromeView.webContents.once('did-fail-load', () => {
        clearTimeout(timer);
        done();
      });
    });

    this.chromeView.webContents.on('did-finish-load', () => {
      this.sendState(this.getPresentedSnapshot());
      this.revealWindow();
    });

    this.window.on('resize', () => this.handleWindowMetrics());
    this.window.on('move', () => {
      this.overlay.syncBounds();
      this.passiveHud.syncBounds();
      this.notifyWindowBounds();
    });
    this.window.on('focus', () => {
      this.passiveHud.setHostFocused(true);
      this.controller.setWindowFocused(true);
      this.header.setWindowActive(true);
      mainWindowRegistry.setFocused(this);
      chromeExtensionBridgeRegistry.setWindowFocused(this.windowId);
      this.onWindowFocused?.(this);
    });
    this.window.on('blur', () => {
      this.controller.setWindowFocused(false);
      this.header.setWindowActive(false);
      this.paneViews.handleWindowBlur();
      this.setHoveredLinkUrl(null);
      this.passiveHud.setHostFocused(false);
      if (this.commandBar.isOpen()) {
        this.commandBar.close({ immediate: true, restoreFocus: false });
      }
      if (this.extensionsManagerState?.open) {
        this.closeExtensionsManager();
      }
      if (this.topPopoverState.kind !== 'none') {
        this.closeTopPopover();
      }
      this.clearArmedLinkDrag();
      const crossDrag = mainWindowRegistry.getCrossWindowPaneDrag();
      if (
        this.controller.getDragState()?.active &&
        crossDrag?.sourceWindowId !== this.windowId
      ) {
        this.controller.cancelPaneDrag();
      }
    });
    this.window.on('enter-full-screen', () => this.handleFullScreenChange(true));
    this.window.on('leave-full-screen', () => this.handleFullScreenChange(false));

    // Two-finger trackpad scroll-touch lifecycle & native macOS swipe / app-command hooks.
    const winEmitter = this.window as unknown as {
      on(event: string, listener: (...args: unknown[]) => void): void;
    };
    winEmitter.on('enter-html-full-screen', () => this.handleWindowHtmlFullScreenChange(true));
    winEmitter.on('leave-html-full-screen', () => this.handleWindowHtmlFullScreenChange(false));
    winEmitter.on('scroll-touch-begin', () => {
      this.paneViews.broadcastScrollTouchPhase('begin');
    });
    winEmitter.on('scroll-touch-end', () => {
      this.paneViews.broadcastScrollTouchPhase('end');
    });
    winEmitter.on('swipe', (_event: unknown, direction: unknown) => {
      if (direction === 'right') {
        this.triggerDiscreteHistorySwipe('back');
      } else if (direction === 'left') {
        this.triggerDiscreteHistorySwipe('forward');
      }
    });
    winEmitter.on('app-command', (_event: unknown, command: unknown) => {
      if (command === 'browser-backward') {
        this.triggerDiscreteHistorySwipe('back');
      } else if (command === 'browser-forward') {
        this.triggerDiscreteHistorySwipe('forward');
      }
    });

    this.window.on('closed', () => {
      this.dispose();
      this.onClosed?.();
    });

    mainWindowRegistry.register(this);
    this.unregisterExtensionHost = chromeExtensionBridgeRegistry.registerWindowHost({
      windowId: this.windowId,
      profileId: this.profileId,
      isDestroyed: () => this.isDestroyed(),
      getBrowsingSession: () => this.getBrowsingSession(),
      getHostBaseWindow: () => (this.window.isDestroyed() ? null : this.window),
      getChromeTabs: () => this.getChromeTabs(),
      getChromeWindowInfo: (populate, focused) => this.getChromeWindowInfo(populate, focused),
      createChromeTab: (props) => this.createChromeTab(props),
      updateChromeTab: (tabId, props) => this.updateChromeTab(tabId, props),
      removeChromeTab: (tabId) => this.removeChromeTab(tabId),
      reloadChromeTab: (tabId, bypassCache) => this.reloadChromeTab(tabId, bypassCache),
      focusChromeWindow: () => this.focusChromeWindow(),
      updateChromeWindow: (updateInfo) => this.updateChromeWindow(updateInfo),
      closeChromeWindow: () => this.closeWindow(),
      getTabWebContents: (tabId) => this.getTabWebContents(tabId),
      goBackChromeTab: (tabId) => this.goBackChromeTab(tabId),
      goForwardChromeTab: (tabId) => this.goForwardChromeTab(tabId),
      duplicateChromeTab: (tabId) => this.duplicateChromeTab(tabId),
      moveChromeTab: (tabId, moveProps) => this.moveChromeTab(tabId, moveProps),
      highlightChromeTabs: (tabIndices) => this.highlightChromeTabs(tabIndices),
      discardChromeTab: (tabId) => this.discardChromeTab(tabId),
      getChromeTabZoom: (tabId) => this.getChromeTabZoom(tabId),
      setChromeTabZoom: (tabId, zoomFactor) => this.setChromeTabZoom(tabId, zoomFactor),
      captureVisibleChromeTab: (captureOptions) => this.captureVisibleChromeTab(captureOptions),
      openExtensionActionPopup: (extensionId) => this.openExtensionActionPopup(extensionId),
      openExtensionOptionsPage: (extensionId, optionsUrl) =>
        this.openExtensionOptionsPage(extensionId, optionsUrl),
    });
    if (this.isFullScreen) {
      this.overlay.syncSpaceBehavior(true);
      this.passiveHud.syncSpaceBehavior(true);
      this.extensionPopup.syncSpaceBehavior(true);
    }

    this.controller.setWindowSize({ width: initialBounds.width, height: initialBounds.height });
    this.seedInitialHistory();
    this.unsubscribeState = this.controller.subscribe((snapshot) => this.handleStateChange(snapshot));
    this.unsubscribeDrag = this.controller.subscribeDrag((state) => this.handleDragChange(state));

    this.loadChromeUi();
    this.handleStateChange(this.controller.getSnapshot());

    if (this.shouldShow) {
      this.showFallbackTimer = setTimeout(() => this.revealWindow(), 1200);
      if (typeof this.showFallbackTimer.unref === 'function') this.showFallbackTimer.unref();
    }
  }

  // ----------------------------------------------------------- public actions

  createTab(url?: string): void {
    const trimmedUrl = url?.trim();
    const shouldFocusAddressBar = !trimmedUrl;
    if (shouldFocusAddressBar && this.topPopoverState.kind !== 'none') {
      this.topPopoverState = { kind: 'none' };
    }
    if (shouldFocusAddressBar) {
      this.suppressAutoFocusNewPane = true;
      try {
        this.controller.createTab(undefined);
      } finally {
        this.suppressAutoFocusNewPane = false;
      }
      this.focusActiveUrlBar();
      return;
    }
    this.controller.createTab({ url: trimmedUrl });
    const activePaneId = this.controller.getSnapshot().activePaneId;
    if (activePaneId) this.paneViews.focusPaneView(activePaneId);
  }

  requestNewWindow(): void {
    if (this.disposed) return;
    this.onRequestNewWindow?.(this);
  }

  closeWindow(): void {
    if (this.disposed || this.window.isDestroyed()) return;
    try {
      this.window.close();
    } catch (error) {
      this.log(`closeWindow failed: ${String(error)}`);
    }
  }

  isFullScreenActive(): boolean {
    return this.isFullScreen || this.htmlFullScreenPaneId !== null;
  }

  getHtmlFullScreenPaneId(): string | null {
    return this.fullScreenState.htmlFullScreenPaneId;
  }

  private get isFullScreen(): boolean {
    return this.fullScreenState.nativeFullScreen;
  }

  private get htmlFullScreenPaneId(): string | null {
    return this.fullScreenState.htmlFullScreenPaneId;
  }

  private readWindowNativeFullScreen(): boolean {
    if (this.disposed || this.window.isDestroyed()) return false;
    try {
      return this.window.isFullScreen();
    } catch {
      return false;
    }
  }

  selectTab(tabId: string): void {
    if (this.htmlFullScreenPaneId && tabId !== this.controller.getSnapshot().activeTabId) {
      this.clearHtmlFullScreenAndExit(this.htmlFullScreenPaneId);
    }
    this.controller.selectTab(tabId);
    const nextActive = this.controller.getSnapshot().activePaneId;
    if (nextActive && this.window.isFocused()) {
      this.paneViews.focusPaneView(nextActive);
    }
  }

  /** ⌃⇥ / ⌃⇧⇥: cycles to the next or previous tab in visible tab order and transfers focus. */
  cycleTab(delta: 1 | -1): void {
    const beforeSnap = this.controller.getSnapshot();
    this.controller.cycleTab(delta);
    const afterSnap = this.controller.getSnapshot();
    if (afterSnap.activeTabId === beforeSnap.activeTabId) return;
    if (this.htmlFullScreenPaneId) {
      this.clearHtmlFullScreenAndExit(this.htmlFullScreenPaneId);
      this.refresh(false);
    }
    if (this.topPopoverState.kind !== 'none') {
      this.closeTopPopover();
    }
    if (afterSnap.activePaneId) {
      this.paneViews.focusPaneView(afterSnap.activePaneId);
    }
  }

  /** ⌘1–⌘9: jumps to the 1st–8th tab (or last tab for 9) in visible tab order and transfers focus. */
  selectTabByIndex(index: number): void {
    const beforeSnap = this.controller.getSnapshot();
    this.controller.selectTabByIndex(index);
    const afterSnap = this.controller.getSnapshot();
    if (afterSnap.activeTabId === beforeSnap.activeTabId) return;
    if (this.htmlFullScreenPaneId) {
      this.clearHtmlFullScreenAndExit(this.htmlFullScreenPaneId);
      this.refresh(false);
    }
    if (this.topPopoverState.kind !== 'none') {
      this.closeTopPopover();
    }
    if (afterSnap.activePaneId) {
      this.paneViews.focusPaneView(afterSnap.activePaneId);
    }
  }

  /** ⌥⌘←/→/↑/↓: focuses the closest and most overlapping pane in direction within the active tab. */
  focusPaneInDirection(direction: SwapDirection | DockDirection): void {
    const beforeSnap = this.controller.getSnapshot();
    this.controller.focusPaneInDirection(direction);
    const afterSnap = this.controller.getSnapshot();
    if (!afterSnap.activePaneId || afterSnap.activePaneId === beforeSnap.activePaneId) return;
    if (this.topPopoverState.kind !== 'none') {
      this.closeTopPopover();
    }
    this.paneViews.focusPaneView(afterSnap.activePaneId);
  }

  navigatePane(paneId: string, input: string): void {
    if (this.disposed) return;
    const wasAutocomplete = this.topPopoverState.kind === 'url-autocomplete';
    if (wasAutocomplete) {
      this.topPopoverState = { kind: 'none' };
    }
    this.controller.navigatePane(paneId, input);
    if (wasAutocomplete) {
      this.refresh(false);
    }
    if (
      this.controller.getSnapshot().activePaneId === paneId &&
      !this.commandBar.isOpen() &&
      !this.settingsOverlay.isOpen() &&
      !this.extensionsManagerState?.open
    ) {
      this.paneViews.focusPaneView(paneId);
    }
  }

  closeTab(tabId?: string): void {
    this.controller.closeTab(tabId);
  }

  /** ⌘W: closes the active pane; closing a tab's last pane closes the tab. */
  closeActivePaneOrTab(): void {
    const snapshot = this.controller.getSnapshot();
    if (snapshot.activePaneId) {
      this.controller.closePane(snapshot.activePaneId);
    }
  }

  /** ⇧⌘T: reopens the most recently closed tab or pane and focuses it. */
  reopenLastClosed(): void {
    const reopened = this.controller.reopenLastClosed();
    if (!reopened) return;
    const nextActive = this.controller.getSnapshot().activePaneId;
    if (nextActive) {
      this.paneViews.focusPaneView(nextActive);
    }
  }

  /** ⌘L: asks the renderer to focus the inline URL bar on the active pane. */
  focusActiveUrlBar(): void {
    const snapshot = this.controller.getSnapshot();
    if (!snapshot.activePaneId) return;
    this.paneViews.clearPendingFocus();
    const activeIsFloating = (snapshot.floatingPanes ?? []).some(
      (pane) => pane.id === snapshot.activePaneId,
    );
    if (activeIsFloating) {
      this.controller.requestUrlBarFocus(snapshot.activePaneId);
      this.refresh(false);
      if (this.isWindowFocused()) {
        this.floatingChrome.focusPaneChrome(snapshot.activePaneId);
      }
      return;
    }
    // Reveal first, so the snapshot that carries the request already has the titlebar.
    const floating =
      this.isPaneHeaderAutoHide() && this.header.reveal(snapshot.activePaneId, 1500);
    if (floating && this.isWindowFocused()) {
      this.header.requestFocus();
    }
    this.controller.requestUrlBarFocus(snapshot.activePaneId);
    if (floating) {
      this.refresh(false);
      if (this.header.consumePendingFocus()) {
        this.header.focus();
      }
      return;
    }
    if (this.isWindowFocused()) {
      try {
        this.chromeView.webContents.focus();
      } catch {
        // ignore
      }
    }
  }

  reloadActivePane(): void {
    const snapshot = this.controller.getSnapshot();
    if (snapshot.activePaneId) this.paneViews.reload(snapshot.activePaneId);
  }

  hardReloadActivePane(): void {
    const snapshot = this.controller.getSnapshot();
    if (snapshot.activePaneId) this.paneViews.reload(snapshot.activePaneId, { ignoreCache: true });
  }

  goBackActivePane(): void {
    const snapshot = this.controller.getSnapshot();
    if (snapshot.activePaneId) this.paneViews.goBack(snapshot.activePaneId);
  }

  goForwardActivePane(): void {
    const snapshot = this.controller.getSnapshot();
    if (snapshot.activePaneId) this.paneViews.goForward(snapshot.activePaneId);
  }

  splitPane(paneId: string, direction: DockDirection, url?: string): string | null {
    const trimmedUrl = url?.trim();
    const shouldFocusAddressBar = !trimmedUrl;
    if (shouldFocusAddressBar && this.topPopoverState.kind !== 'none') {
      this.topPopoverState = { kind: 'none' };
    }
    let newPaneId: string | null = null;
    if (shouldFocusAddressBar) {
      this.suppressAutoFocusNewPane = true;
      try {
        newPaneId = this.controller.splitPane(paneId, direction, undefined);
      } finally {
        this.suppressAutoFocusNewPane = false;
      }
    } else {
      newPaneId = this.controller.splitPane(paneId, direction, trimmedUrl);
    }
    if (!newPaneId) return null;
    if (shouldFocusAddressBar) {
      this.focusActiveUrlBar();
    } else {
      this.paneViews.focusPaneView(newPaneId);
    }
    return newPaneId;
  }

  splitActivePane(direction: DockDirection): void {
    const snapshot = this.controller.getSnapshot();
    if (!snapshot.activePaneId) return;
    this.splitPane(snapshot.activePaneId, direction);
  }

  toggleTabBar(): void {
    this.controller.toggleTabBar();
  }

  toggleTabBarOrientation(): void {
    this.controller.toggleTabBarOrientation();
  }

  /** ⌘⇧F: floats the active tiled pane, or docks the active floating pane back into the grid. */
  toggleFloatActivePane(): void {
    const snapshot = this.controller.getSnapshot();
    const activeId = snapshot.activePaneId;
    if (!activeId) return;
    const isFloating = (snapshot.floatingPanes ?? []).some((pane) => pane.id === activeId);
    if (isFloating) {
      this.controller.dockFloatingPane(activeId);
    } else {
      this.controller.floatPane(activeId);
    }
    this.paneViews.focusPaneView(activeId);
  }

  // --------------------------------------------------- find, zoom, mute, etc.

  openFindInPage(paneId?: string): void {
    if (this.disposed || this.htmlFullScreenPaneId) return;
    const snapshot = this.controller.getSnapshot();
    const targetPaneId = paneId || snapshot.activePaneId;
    if (!targetPaneId) return;
    const isSamePane = this.findState?.open && this.findState.paneId === targetPaneId;
    if (this.findState?.open && this.findState.paneId !== targetPaneId) {
      this.paneViews.stopFindInPage(this.findState.paneId, true);
    }
    this.findFocusCounter += 1;
    this.findState = {
      paneId: targetPaneId,
      open: true,
      query: isSamePane ? this.findState!.query : '',
      activeMatchOrdinal: isSamePane ? this.findState!.activeMatchOrdinal : 0,
      totalMatches: isSamePane ? this.findState!.totalMatches : 0,
      matchCase: isSamePane ? this.findState!.matchCase : false,
      focusRequestId: this.findFocusCounter,
    };
    this.paneViews.clearPendingFocus();
    this.refresh(false);
    this.findBar.focus();
  }

  findInPage(
    paneId: string,
    query: string,
    options: { forward?: boolean; findNext?: boolean; matchCase?: boolean } = {},
  ): void {
    if (this.disposed || !paneId) return;
    const matchCase = options.matchCase ?? this.findState?.matchCase ?? false;
    this.findState = {
      paneId,
      open: true,
      query,
      activeMatchOrdinal: query ? (this.findState?.paneId === paneId ? this.findState.activeMatchOrdinal : 0) : 0,
      totalMatches: query ? (this.findState?.paneId === paneId ? this.findState.totalMatches : 0) : 0,
      matchCase,
      focusRequestId: this.findState?.focusRequestId,
    };
    if (!query) {
      this.paneViews.stopFindInPage(paneId, true);
      this.refresh(false);
      return;
    }
    this.paneViews.findInPage(paneId, query, {
      forward: options.forward !== false,
      findNext: options.findNext === true,
      matchCase,
    });
    this.refresh(false);
  }

  stepFindInPage(forward: boolean): void {
    if (!this.findState?.open || !this.findState.query) return;
    this.findInPage(this.findState.paneId, this.findState.query, {
      forward,
      findNext: true,
      matchCase: this.findState.matchCase,
    });
  }

  stopFindInPage(paneId?: string, clearSelection = true): void {
    const targetPaneId = paneId || this.findState?.paneId;
    if (targetPaneId) {
      this.paneViews.stopFindInPage(targetPaneId, clearSelection);
    }
    if (!this.findState) return;
    const wasFocused = this.findBar.isFocused();
    this.findState = null;
    this.refresh(false);
    if (wasFocused && targetPaneId) {
      this.paneViews.focusPaneView(targetPaneId);
    }
  }

  isFindBarOpen(): boolean {
    return Boolean(this.findState?.open);
  }

  isFindBarSender(sender: WebContents): boolean {
    return this.findBar.isSender(sender);
  }

  isFindBarFocused(): boolean {
    return this.findBar.isFocused();
  }

  setPaneZoom(paneId: string, zoomFactor: number): void {
    if (!paneId) return;
    this.paneViews.setZoomFactor(paneId, zoomFactor);
  }

  resetPaneZoom(paneId: string): void {
    if (!paneId) return;
    this.paneViews.resetZoom(paneId);
  }

  zoomInActivePane(): void {
    const activeId = this.controller.getSnapshot().activePaneId;
    if (activeId) this.paneViews.zoomIn(activeId);
  }

  zoomOutActivePane(): void {
    const activeId = this.controller.getSnapshot().activePaneId;
    if (activeId) this.paneViews.zoomOut(activeId);
  }

  resetZoomActivePane(): void {
    const activeId = this.controller.getSnapshot().activePaneId;
    if (activeId) this.paneViews.resetZoom(activeId);
  }

  togglePaneMute(paneId: string): void {
    if (!paneId) return;
    this.paneViews.toggleAudioMuted(paneId);
  }

  toggleActivePaneMute(): void {
    const activeId = this.controller.getSnapshot().activePaneId;
    if (activeId) this.togglePaneMute(activeId);
  }

  toggleTabMute(tabId: string): void {
    if (!tabId) return;
    const paneIds = this.controller.getPaneIdsForTab?.(tabId) ?? [];
    if (paneIds.length === 0) return;
    const snapshot = this.controller.getSnapshot();
    const tabSummary = snapshot.tabs.find((t) => t.id === tabId);
    const nextMuted = !(tabSummary?.isMuted === true);
    for (const id of paneIds) {
      this.paneViews.setAudioMuted(id, nextMuted);
    }
  }

  toggleBookmark(paneId?: string): void {
    if (!this.browsingStore) return;
    const snapshot = this.controller.getSnapshot();
    const targetId = paneId || snapshot.activePaneId;
    if (!targetId) return;
    const pane =
      snapshot.panes.find((candidate) => candidate.id === targetId) ??
      (snapshot.floatingPanes ?? []).find((candidate) => candidate.id === targetId);
    if (!pane || !pane.url || !isWebUrl(pane.url)) return;
    this.browsingStore.toggleBookmark({
      url: pane.url,
      title: pane.title || hostnameOf(pane.url) || pane.url,
      ...(pane.faviconUrl ? { faviconUrl: pane.faviconUrl } : {}),
    });
    this.refresh(false);
  }

  queryUrlSuggestions(query: string, excludePaneId?: string): UrlSuggestion[] {
    const trimmed = query.trim();
    const results: UrlSuggestion[] = [];
    const seenUrls = new Set<string>();
    const seenIds = new Set<string>();
    const seenTitleHosts = new Set<string>();
    const searchOpts = this.getSearchUrlOptions();

    const canonicalUrlKey = (rawUrl: string): string => {
      const normalized = normalizeUrlKey(rawUrl) || rawUrl.trim().toLowerCase();
      return normalized.replace(/^(https?:\/\/)www\./, '$1');
    };
    const titleHostKey = (title: string, rawUrl: string): string => {
      const normTitle = title.trim().toLowerCase();
      if (!normTitle) return '';
      try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
        const bareHost = parsed.hostname.toLowerCase().replace(/^www\./, '');
        return bareHost ? `${normTitle}\0${bareHost}` : '';
      } catch {
        return '';
      }
    };

    if (trimmed && looksLikeNavigableInput(trimmed)) {
      const normalized = normalizeAddressInput(trimmed, searchOpts);
      const urlKey = canonicalUrlKey(normalized);
      const id = `url:${normalized}`;
      seenUrls.add(urlKey);
      seenIds.add(id);
      results.push({
        id,
        kind: 'url',
        title: normalized,
        url: normalized,
        badge: 'Go',
        score: 10_000,
      });
    }

    if (this.browsingStore) {
      const rawOpen = this.controller.getAllOpenTargets?.() ?? [];
      const openTargets: OpenSuggestionTarget[] = rawOpen
        .filter((target) => !excludePaneId || target.paneId !== excludePaneId)
        .map((target) => ({
          kind: target.kind,
          paneId: target.paneId,
          tabId: target.tabId,
          url: target.url,
          title: target.title,
          faviconUrl: target.faviconUrl,
          isFloating: target.isFloating,
          isActive: target.isActive,
        }));

      const ranked = this.browsingStore.querySuggestions(trimmed, openTargets, 16);
      for (const item of ranked) {
        const urlKey = canonicalUrlKey(item.url);
        if (seenUrls.has(urlKey) || seenIds.has(item.id)) continue;
        const thKey = titleHostKey(item.title, item.url);
        if (item.kind === 'history' && thKey && seenTitleHosts.has(thKey)) {
          continue;
        }
        seenUrls.add(urlKey);
        seenIds.add(item.id);
        if (thKey) {
          seenTitleHosts.add(thKey);
        }
        if (item.kind === 'open-pane') {
          results.push({
            id: item.id,
            kind: 'pane',
            title: item.title,
            url: item.url,
            faviconUrl: item.faviconUrl,
            badge: item.isFloating ? 'Floating' : 'Open pane',
            paneId: item.paneId,
            score: item.score,
          });
        } else if (item.kind === 'open-tab') {
          results.push({
            id: item.id,
            kind: 'tab',
            title: item.title,
            url: item.url,
            faviconUrl: item.faviconUrl,
            badge: 'Switch tab',
            tabId: item.tabId,
            score: item.score,
          });
        } else if (item.kind === 'bookmark') {
          results.push({
            id: item.id,
            kind: 'bookmark',
            title: item.title,
            url: item.url,
            faviconUrl: item.faviconUrl,
            badge: item.folder ? item.folder : 'Bookmark',
            score: item.score,
          });
        } else {
          results.push({
            id: item.id,
            kind: 'history',
            title: item.title,
            url: item.url,
            faviconUrl: item.faviconUrl,
            badge: 'History',
            score: item.score,
          });
        }
      }
    }

    results.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
    const searchSuggestion: UrlSuggestion | null = trimmed
      ? {
          id: `search:${trimmed}`,
          kind: 'search',
          title: trimmed,
          url: searchUrl(trimmed, searchOpts),
          badge: formatSearchEngineLabel(searchOpts.searchEngine),
          score: -10,
        }
      : null;
    return placeOptInSearchSuggestion(results, searchSuggestion, 8);
  }

  getWindowBounds(): Rect {
    try {
      const b = this.window.getBounds();
      return { x: b.x, y: b.y, width: b.width, height: b.height };
    } catch {
      return { x: 0, y: 0, width: 1440, height: 900 };
    }
  }

  getContentBounds(): Rect {
    try {
      const b = this.window.getContentBounds();
      return { x: b.x, y: b.y, width: b.width, height: b.height };
    } catch {
      return { x: 0, y: 0, width: 1440, height: 900 };
    }
  }

  isDestroyed(): boolean {
    return this.disposed || this.window.isDestroyed();
  }

  isVisible(): boolean {
    if (this.isDestroyed()) return false;
    try {
      return this.window.isVisible();
    } catch {
      return false;
    }
  }

  isShellSender(sender: WebContents): boolean {
    return (
      sender === this.chromeView.webContents ||
      this.isPaneHeaderSender(sender) ||
      this.isFloatingChromeSender(sender) ||
      this.isFindBarSender(sender) ||
      this.isExtensionsManagerSender(sender) ||
      this.isTopPopoverSender(sender) ||
      this.isSettingsOverlaySender(sender) ||
      this.isSwipeIndicatorSender(sender)
    );
  }

  isSettingsOverlaySender(sender: WebContents): boolean {
    return this.settingsOverlay.isSender(sender);
  }

  isTopPopoverSender(sender: WebContents): boolean {
    return this.topPopoverOverlay.isSender(sender);
  }

  isOverlaySender(sender: WebContents): boolean {
    const overlayWin = this.overlay.getWindow();
    return Boolean(overlayWin && sender === overlayWin.webContents);
  }

  isSwipeIndicatorSender(sender: WebContents): boolean {
    return this.swipeIndicator.isSender(sender);
  }

  getPaneIdForSender(sender: WebContents): string | null {
    return this.paneViews.getPaneIdForWebContents(sender);
  }

  getWebAuthnPaneIdForSender(sender: WebContents): string | null {
    if (this.disposed) return null;
    return this.paneViews.getWebAuthnPaneIdForWebContents(sender);
  }

  getWebAuthnManager(): WebAuthnManager | undefined {
    return this.webAuthnManager;
  }

  /** Returns the native macOS window handle buffer for anchoring native sheets, or `null` when destroyed. */
  getNativeWindowHandle(): Buffer | null {
    if (this.disposed || this.window.isDestroyed()) return null;
    try {
      return this.window.getNativeWindowHandle();
    } catch {
      return null;
    }
  }

  /** Returns true when `frame` belongs to any non-browsing shell / overlay view of this window. */
  isShellFrame(frame: WebAuthnFrameLike | null | undefined): boolean {
    if (!frame || this.disposed) return false;
    const candidates: Array<WebContents | null | undefined> = [
      this.chromeView.webContents,
      this.header.getWebContents(),
      this.findBar.getWebContents(),
      this.extensionsManagerOverlay.getWebContents(),
      this.topPopoverOverlay.getWebContents(),
      this.settingsOverlay.getWebContents(),
      this.commandBar.getWebContents(),
      this.swipeIndicator.getView()?.webContents,
      this.overlay.getWindow()?.webContents,
    ];
    if (candidates.some((wc) => matchesWebContentsFrame(wc, frame))) {
      return true;
    }
    return false;
  }

  /** Resolves the owning browsing `paneId` for a WebFrameMain in this window (or null). */
  getPaneIdForFrame(frame: WebAuthnFrameLike | null | undefined): string | null {
    if (!frame || this.disposed) return null;
    return this.paneViews.getPaneIdForWebFrame(frame);
  }

  cancelActiveDrag(): void {
    this.clearArmedLinkDrag();
    this.clearPendingLinkDragEnd();
    this.clearCrossWindowPaneDragPreview();
    this.controller.cancelPaneDrag();
  }

  // ------------------ settings, top popover, site data, permissions, ergonomics

  private getSearchUrlOptions(): SearchUrlOptions {
    const current = this.getSettings();
    return {
      searchEngine: current.searchEngine,
      customSearchUrl: current.customSearchUrl,
    };
  }

  private applySettingsChange(next: StoreTildeSettings, previous?: StoreTildeSettings): void {
    if (this.disposed) return;
    this.reducedMotion = next.appearance.reducedMotion;
    this.controller.setSearchSettings({
      searchEngine: next.general.searchEngine,
      customSearchUrl: next.general.customSearchUrl,
      newPaneUrl: next.general.homepageUrl,
      blankLinkTarget: next.general.newLinkBehavior,
    });
    this.paneViews.updateMemorySaverConfig(storeSettingsToMemorySaverConfig(next));
    if (!next.memorySaver.enabled) {
      this.paneViews.stopMemorySaver();
    }
    this.downloads.updateSettings({
      downloadDir: next.general.downloadDirectory,
      askWhereToSave: next.general.askWhereToSave,
    });
    if (!previous || previous.appearance.theme !== next.appearance.theme) {
      const pref = next.appearance.theme;
      const nextSource = pref === 'light' || pref === 'dark' ? pref : 'system';
      if (nativeTheme && nativeTheme.themeSource !== nextSource) {
        nativeTheme.themeSource = nextSource;
      }
      const nextResolved: ResolvedTheme =
        nextSource === 'light'
          ? 'light'
          : nextSource === 'dark'
            ? 'dark'
            : typeof nativeTheme?.shouldUseDarkColors === 'boolean'
              ? (nativeTheme.shouldUseDarkColors ? 'dark' : 'light')
              : 'dark';
      this.setResolvedTheme(nextResolved);
    }
    if (!previous || previous.appearance.defaultZoomFactor !== next.appearance.defaultZoomFactor) {
      this.paneViews.setDefaultZoomFactor(next.appearance.defaultZoomFactor);
    }
    if (
      (!previous || previous.appearance.defaultTabBarMode !== next.appearance.defaultTabBarMode) &&
      this.controller.getSnapshot().tabBarMode !== next.appearance.defaultTabBarMode
    ) {
      this.controller.setTabBarMode(next.appearance.defaultTabBarMode);
    }
    if (
      (!previous || previous.appearance.paneHeaderAutoHide !== next.appearance.paneHeaderAutoHide) &&
      this.paneHeaderAutoHide !== next.appearance.paneHeaderAutoHide
    ) {
      this.setPaneHeaderAutoHide(next.appearance.paneHeaderAutoHide);
    }
    if (this.passwordManager) {
      this.passwordManager.updateConfig(next.passwords);
    }
    if (!previous || previous.passwords.enabled !== next.passwords.enabled) {
      this.paneViews.setPasswordManagerEnabled(next.passwords.enabled);
      if (!next.passwords.enabled && this.topPopoverState.kind === 'password-autofill') {
        this.topPopoverState = { kind: 'none' };
      }
    }
    if (this.translationService) {
      this.translationService.updateConfig(next.translation);
    }
    this.refresh(false);
  }

  /** Returns the current resolved theme (`'dark' | 'light'`) applied to this window. */
  getResolvedTheme(): ResolvedTheme {
    return this.resolvedTheme;
  }

  /**
   * Applies a live Dark/Light theme change across the window backdrop, blank/DevTools
   * pane canvases, inline Electron overlays, extension popup host, and all shell views.
   */
  setResolvedTheme(theme: ResolvedTheme): void {
    if (this.disposed) return;
    if (this.resolvedTheme === theme) return;
    this.resolvedTheme = theme;
    syncWindowGlassTheme(this.window, this.glassBackend, theme, this.log);
    this.paneViews.setTheme(theme);
    this.passiveHud.setTheme(theme);
    this.overlay.setTheme(theme);
    this.swipeIndicator.setTheme(theme);
    this.commandBar.setTheme(theme);
    this.extensionPopup.setTheme(theme);
    this.refresh(false);
  }

  getSettings(): ContractTildeSettings {
    if (this.settingsStore) {
      return storeSettingsToContract(this.settingsStore.get());
    }
    return {
      ...this.fallbackSettings,
      memorySaverNeverSleepHosts: [...this.fallbackSettings.memorySaverNeverSleepHosts],
      translationNeverTranslateSites: [
        ...(this.fallbackSettings.translationNeverTranslateSites ?? []),
      ],
      translationNeverTranslateLanguages: [
        ...(this.fallbackSettings.translationNeverTranslateLanguages ?? []),
      ],
    };
  }

  updateSettings(patch: ContractTildeSettingsPatch): ContractTildeSettings {
    if (this.settingsStore) {
      const updated = this.settingsStore.update(contractSettingsPatchToStore(patch));
      // Handle divergence when this window's live state differs from the
      // already-stored setting (e.g. after toggling via ⌘/, ⌥⌘/, ⇧⌘H, or
      // setTabBarMode), where SettingsStore.update() does not emit onChange.
      if (
        patch.defaultTabBarMode !== undefined &&
        this.controller.getSnapshot().tabBarMode !== updated.appearance.defaultTabBarMode
      ) {
        this.controller.setTabBarMode(updated.appearance.defaultTabBarMode);
      }
      if (
        patch.paneHeaderAutoHide !== undefined &&
        this.paneHeaderAutoHide !== updated.appearance.paneHeaderAutoHide
      ) {
        this.setPaneHeaderAutoHide(updated.appearance.paneHeaderAutoHide);
      }
      if (patch.defaultZoomLevel !== undefined) {
        if (this.paneViews.setDefaultZoomFactor(updated.appearance.defaultZoomFactor)) {
          this.refresh(false);
        }
      }
      return storeSettingsToContract(updated);
    }
    this.fallbackSettings = {
      ...this.fallbackSettings,
      ...patch,
      memorySaverNeverSleepHosts: patch.memorySaverNeverSleepHosts
        ? [...patch.memorySaverNeverSleepHosts]
        : [...this.fallbackSettings.memorySaverNeverSleepHosts],
      translationNeverTranslateSites: patch.translationNeverTranslateSites
        ? [...patch.translationNeverTranslateSites]
        : [...(this.fallbackSettings.translationNeverTranslateSites ?? [])],
      translationNeverTranslateLanguages: patch.translationNeverTranslateLanguages
        ? [...patch.translationNeverTranslateLanguages]
        : [...(this.fallbackSettings.translationNeverTranslateLanguages ?? [])],
    };
    this.reducedMotion = this.fallbackSettings.reducedMotion;
    this.controller.setSearchSettings({
      searchEngine: this.fallbackSettings.searchEngine,
      customSearchUrl: this.fallbackSettings.customSearchUrl,
      newPaneUrl: this.fallbackSettings.newPaneUrl,
      blankLinkTarget: this.fallbackSettings.blankLinkTarget,
    });
    this.paneViews.updateMemorySaverConfig({
      enabled: this.fallbackSettings.memorySaverEnabled,
      idleTimeoutMinutes: this.fallbackSettings.memorySaverIdleMinutes,
      excludedDomains: [...this.fallbackSettings.memorySaverNeverSleepHosts],
      neverSleepPinned: true,
      neverSleepAudible: true,
    });
    if (!this.fallbackSettings.memorySaverEnabled) {
      this.paneViews.stopMemorySaver();
    }
    this.downloads.updateSettings({
      downloadDir: this.fallbackSettings.downloadDir,
      askWhereToSave: this.fallbackSettings.askWhereToSave,
    });
    if (patch.theme !== undefined) {
      const nextSource =
        patch.theme === 'light' || patch.theme === 'dark' ? patch.theme : 'system';
      if (nativeTheme && nativeTheme.themeSource !== nextSource) {
        nativeTheme.themeSource = nextSource;
      }
      const nextResolved: ResolvedTheme =
        nextSource === 'light'
          ? 'light'
          : nextSource === 'dark'
            ? 'dark'
            : typeof nativeTheme?.shouldUseDarkColors === 'boolean'
              ? (nativeTheme.shouldUseDarkColors ? 'dark' : 'light')
              : 'dark';
      this.setResolvedTheme(nextResolved);
    }
    if (patch.defaultZoomLevel !== undefined) {
      this.paneViews.setDefaultZoomFactor(this.fallbackSettings.defaultZoomLevel);
    }
    if (
      patch.defaultTabBarMode !== undefined &&
      this.controller.getSnapshot().tabBarMode !== this.fallbackSettings.defaultTabBarMode
    ) {
      this.controller.setTabBarMode(this.fallbackSettings.defaultTabBarMode);
    }
    if (
      patch.paneHeaderAutoHide !== undefined &&
      this.paneHeaderAutoHide !== this.fallbackSettings.paneHeaderAutoHide
    ) {
      this.setPaneHeaderAutoHide(this.fallbackSettings.paneHeaderAutoHide);
    }
    if (
      patch.passwordManagerEnabled !== undefined ||
      patch.passwordManagerAutoOfferSave !== undefined ||
      patch.passwordManagerRequireTouchId !== undefined
    ) {
      const pwEnabled = this.fallbackSettings.passwordManagerEnabled !== false;
      this.passwordManager?.updateConfig({
        enabled: pwEnabled,
        autoOfferSave: this.fallbackSettings.passwordManagerAutoOfferSave !== false,
        requireTouchId: this.fallbackSettings.passwordManagerRequireTouchId !== false,
      });
      this.paneViews.setPasswordManagerEnabled(pwEnabled);
      if (!pwEnabled && this.topPopoverState.kind === 'password-autofill') {
        this.topPopoverState = { kind: 'none' };
      }
    }
    if (
      patch.translationPreferredLanguage !== undefined ||
      patch.translationDefaultMode !== undefined ||
      patch.translationNeverTranslateSites !== undefined ||
      patch.translationNeverTranslateLanguages !== undefined
    ) {
      this.translationService?.updateConfig({
        translationPreferredLanguage: this.fallbackSettings.translationPreferredLanguage,
        translationDefaultMode: this.fallbackSettings.translationDefaultMode,
        translationNeverTranslateSites: this.fallbackSettings.translationNeverTranslateSites,
        translationNeverTranslateLanguages: this.fallbackSettings.translationNeverTranslateLanguages,
      });
    }
    this.refresh(false);
    return this.getSettings();
  }

  resetSettings(): ContractTildeSettings {
    if (this.settingsStore) {
      const reset = this.settingsStore.reset();
      if (this.controller.getSnapshot().tabBarMode !== reset.appearance.defaultTabBarMode) {
        this.controller.setTabBarMode(reset.appearance.defaultTabBarMode);
      }
      if (this.paneHeaderAutoHide !== reset.appearance.paneHeaderAutoHide) {
        this.setPaneHeaderAutoHide(reset.appearance.paneHeaderAutoHide);
      }
      if (this.paneViews.setDefaultZoomFactor(reset.appearance.defaultZoomFactor)) {
        this.refresh(false);
      }
      return storeSettingsToContract(reset);
    }
    this.fallbackSettings = storeSettingsToContract(DEFAULT_TILDE_SETTINGS);
    this.applySettingsChange(DEFAULT_TILDE_SETTINGS);
    return this.getSettings();
  }

  openSettings(section?: string): void {
    if (this.disposed || this.htmlFullScreenPaneId) return;
    this.paneViews.clearPendingFocus();
    this.setHoveredLinkUrl(null);
    if (this.commandBar.isOpen()) {
      this.commandBar.close({ immediate: true, restoreFocus: false });
    }
    if (this.extensionPopup.isOpen()) {
      this.extensionPopup.close({ restoreFocus: false });
    }
    if (this.extensionsManagerState?.open) {
      this.extensionsManagerState = null;
    }
    if (this.topPopoverState.kind !== 'none') {
      this.topPopoverState = { kind: 'none' };
    }
    this.settingsOverlay.open(section);
    this.refresh(false);
  }

  closeSettings(): void {
    if (this.disposed || !this.settingsOverlay.isOpen()) return;
    this.settingsOverlay.close();
    this.refresh(false);
    const activePaneId = this.controller.getSnapshot().activePaneId;
    if (activePaneId) {
      this.paneViews.focusPaneView(activePaneId);
    }
  }

  isSettingsOpen(): boolean {
    return this.settingsOverlay.isOpen();
  }

  getSettingsSection(): string {
    return this.settingsOverlay.getSection();
  }

  async pickDownloadDirectory(): Promise<string | null> {
    if (this.disposed || this.window.isDestroyed()) return null;
    try {
      const currentDir = this.getSettings().downloadDir;
      const result = await dialog.showOpenDialog(this.window, {
        title: 'Choose Download Folder',
        properties: ['openDirectory', 'createDirectory'],
        ...(currentDir ? { defaultPath: currentDir } : {}),
      });
      if (result.canceled || !result.filePaths[0]) {
        return null;
      }
      const selected = result.filePaths[0];
      this.updateSettings({ downloadDir: selected });
      return selected;
    } catch (error) {
      this.log(`pickDownloadDirectory failed: ${String(error)}`);
      return null;
    }
  }

  getTopPopoverState(): TopPopoverState {
    return { ...this.topPopoverState };
  }

  private static urlSuggestionsEqual(
    a: readonly UrlSuggestion[] | undefined,
    b: readonly UrlSuggestion[] | undefined,
  ): boolean {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      const left = a[i]!;
      const right = b[i]!;
      if (
        left.id !== right.id ||
        left.kind !== right.kind ||
        left.title !== right.title ||
        left.url !== right.url ||
        left.faviconUrl !== right.faviconUrl ||
        left.badge !== right.badge ||
        left.paneId !== right.paneId ||
        left.tabId !== right.tabId
      ) {
        return false;
      }
    }
    return true;
  }

  private static topPopoverStatesEqual(a: TopPopoverState, b: TopPopoverState): boolean {
    if (a.kind !== b.kind) return false;
    if (a.kind === 'none') return true;
    const rectA = a.anchorRect;
    const rectB = b.anchorRect;
    const rectsMatch =
      rectA === rectB ||
      (Boolean(rectA) &&
        Boolean(rectB) &&
        rectA!.x === rectB!.x &&
        rectA!.y === rectB!.y &&
        rectA!.width === rectB!.width &&
        rectA!.height === rectB!.height);
    return (
      rectsMatch &&
      a.paneId === b.paneId &&
      a.tabId === b.tabId &&
      a.translationTargetPaneId === b.translationTargetPaneId &&
      a.placement === b.placement &&
      a.query === b.query &&
      a.selectedIndex === b.selectedIndex &&
      a.siteInfo === b.siteInfo &&
      MainWindow.urlSuggestionsEqual(a.suggestions, b.suggestions) &&
      passwordAutofillDataEqual(a.passwordAutofill, b.passwordAutofill)
    );
  }

  openTopPopover(state: TopPopoverState): void {
  if (this.disposed || this.htmlFullScreenPaneId) return;
  if (!state || state.kind === 'none') {
    this.closeTopPopover();
    return;
  }
  let nextState: TopPopoverState = { ...state };
  if (
    state.kind === 'url-autocomplete' &&
    state.anchorRect === undefined &&
    state.suggestions === undefined
  ) {
    // Selection-only hover sync from `#top-popover`: preserve authoritative query,
    // anchorRect, and suggestions, and drop stale-query hover messages.
    if (this.topPopoverState.kind !== 'url-autocomplete') return;
    if (state.paneId && this.topPopoverState.paneId && state.paneId !== this.topPopoverState.paneId) {
      return;
    }
    if (state.query !== undefined && state.query !== this.topPopoverState.query) {
      return;
    }
    nextState = {
      ...this.topPopoverState,
      ...(state.selectedIndex !== undefined ? { selectedIndex: state.selectedIndex } : {}),
    };
  } else if (
    nextState.kind === 'url-autocomplete' &&
    nextState.anchorRect &&
    (nextState.anchorRect.width <= 0 || nextState.anchorRect.height <= 0)
  ) {
    const { anchorRect: _discarded, ...rest } = nextState;
    nextState = rest;
  }
  if (nextState.kind === 'translation') {
    const resolvedTargetPaneId =
      nextState.translationTargetPaneId ||
      nextState.paneId ||
      this.controller.getSnapshot().activePaneId ||
      undefined;
    if (resolvedTargetPaneId) {
      nextState.paneId = resolvedTargetPaneId;
      nextState.translationTargetPaneId = resolvedTargetPaneId;
    }
  }
  if (MainWindow.topPopoverStatesEqual(this.topPopoverState, nextState)) {
    return;
  }
  this.clearPasswordBlurDismissTimer();
  this.passwordAutofillKeyboardFocused = false;
  this.paneViews.clearPendingFocus();
  this.setHoveredLinkUrl(null);
  if (this.extensionPopup.isOpen()) {
    this.extensionPopup.close({ restoreFocus: false });
  }
  if (this.extensionsManagerState?.open) {
    this.extensionsManagerState = null;
  }
  if (
    nextState.kind === 'url-autocomplete' &&
    nextState.paneId &&
    this.controller.getSnapshot().activePaneId !== nextState.paneId
  ) {
    // Keep active pane metadata aligned without stealing native focus from the URL input.
    this.controller.focusPane(nextState.paneId);
  }
  this.topPopoverState = nextState;
  this.refresh(false);

  if (
    state.kind === 'tab-context-menu' ||
    state.kind === 'pane-devtools-menu' ||
    state.kind === 'pane-overflow-menu' ||
    state.kind === 'tabbar-overflow-menu' ||
    state.kind === 'profile-switcher' ||
    state.kind === 'translation'
  ) {
    this.topPopoverOverlay.focus();
  }

  if (state.kind === 'site-info' && !state.siteInfo) {
    const reqId = ++this.siteInfoRequestSeq;
    const targetPaneId = state.paneId || this.controller.getSnapshot().activePaneId;
    if (targetPaneId) {
      void this.getSiteInfo(targetPaneId).then((siteInfo) => {
        if (
          this.disposed ||
          reqId !== this.siteInfoRequestSeq ||
          this.topPopoverState.kind !== 'site-info'
        ) {
          return;
        }
        this.topPopoverState = {
          ...this.topPopoverState,
          paneId: targetPaneId,
          siteInfo,
        };
        this.refresh(false);
      });
    }
  }

  if (nextState.kind === 'translation' && this.translationService) {
    const targetPaneId = nextState.translationTargetPaneId || nextState.paneId;
    const current = targetPaneId ? this.translationService.getPaneState(targetPaneId) : null;
    if (targetPaneId && (!current || (!current.detectedLanguage && current.status === 'idle'))) {
      void this.detectPaneLanguage(targetPaneId);
    }
  }
}

  closeTopPopover(): void {
    this.clearPasswordBlurDismissTimer();
    if (this.disposed || this.topPopoverState.kind === 'none') return;
    const closingKind = this.topPopoverState.kind;
    const closingPaneId = this.topPopoverState.paneId;
    const wasAutofillKeyboardFocused = this.passwordAutofillKeyboardFocused;
    this.passwordAutofillKeyboardFocused = false;
    this.siteInfoRequestSeq += 1;
    this.topPopoverState = { kind: 'none' };
    this.refresh(false);
    if (closingKind === 'password-autofill' && wasAutofillKeyboardFocused && this.isWindowFocused()) {
      const targetPaneId = closingPaneId || this.controller.getSnapshot().activePaneId;
      if (targetPaneId) {
        this.paneViews.focusPaneView(targetPaneId);
      }
    }
  }

  // --------------------------------------------------- native page translation

  getPaneTranslationState(paneId?: string): PaneTranslationState | null {
    if (this.disposed || !this.translationService) return null;
    const targetPaneId = paneId || this.controller.getSnapshot().activePaneId;
    if (!targetPaneId) return null;
    return this.translationService.getPaneState(targetPaneId);
  }

  async translatePane(
    paneId?: string,
    options?: TranslatePaneOptions,
  ): Promise<PaneTranslationState | null> {
    if (this.disposed || !this.translationService) return null;
    const targetPaneId = paneId || this.controller.getSnapshot().activePaneId;
    if (!targetPaneId) return null;
    return await this.translationService.translatePane(targetPaneId, options);
  }

  async setPaneTranslationTargetLanguage(
    paneId: string,
    targetLanguage: string,
  ): Promise<PaneTranslationState | null> {
    if (this.disposed || !this.translationService) return null;
    const targetPaneId = paneId || this.controller.getSnapshot().activePaneId;
    if (!targetPaneId || !targetLanguage.trim()) return null;
    return await this.translationService.setTargetLanguage(targetPaneId, targetLanguage.trim());
  }

  setPaneTranslationMode(
    paneId: string,
    mode: TranslationDisplayMode,
  ): PaneTranslationState | null {
    if (this.disposed || !this.translationService) return null;
    const targetPaneId = paneId || this.controller.getSnapshot().activePaneId;
    if (!targetPaneId) return null;
    return this.translationService.setDisplayMode(targetPaneId, mode);
  }

  revertPaneTranslation(paneId?: string): PaneTranslationState | null {
    if (this.disposed || !this.translationService) return null;
    const targetPaneId = paneId || this.controller.getSnapshot().activePaneId;
    if (!targetPaneId) return null;
    return this.translationService.revertPane(targetPaneId);
  }

  async toggleBilingualTranslation(paneId?: string): Promise<PaneTranslationState | null> {
    if (this.disposed || !this.translationService) return null;
    const targetPaneId = paneId || this.controller.getSnapshot().activePaneId;
    if (!targetPaneId) return null;
    const current = this.translationService.getPaneState(targetPaneId);
    const isActive =
      current?.status === 'translated' ||
      current?.status === 'translating' ||
      current?.status === 'downloading-pack';
    if (!isActive) {
      return await this.translationService.translatePane(targetPaneId, { mode: 'bilingual' });
    }
    const nextMode: TranslationDisplayMode = current.mode === 'bilingual' ? 'replace' : 'bilingual';
    return this.translationService.setDisplayMode(targetPaneId, nextMode);
  }

  setNeverTranslateSite(
    hostOrUrl: string,
    neverTranslate: boolean,
    paneId?: string,
  ): boolean {
    if (this.disposed || !this.translationService) return false;
    const changed = this.translationService.setNeverTranslateSite(
      hostOrUrl,
      neverTranslate,
      paneId,
    );
    this.refresh(false);
    return changed;
  }

  setNeverTranslateLanguage(
    languageCode: string,
    neverTranslate: boolean,
    paneId?: string,
  ): boolean {
    if (this.disposed || !this.translationService) return false;
    const changed = this.translationService.setNeverTranslateLanguage(
      languageCode,
      neverTranslate,
      paneId,
    );
    this.refresh(false);
    return changed;
  }

  async listTranslationLanguages(): Promise<TranslationLanguageOption[]> {
    if (this.disposed || !this.translationService) return [];
    return await this.translationService.listLanguages();
  }

  async detectPaneLanguage(paneId?: string): Promise<PaneTranslationState | null> {
    if (this.disposed || !this.translationService) return null;
    const targetPaneId = paneId || this.controller.getSnapshot().activePaneId;
    if (!targetPaneId) return null;
    return await this.translationService.detectPaneLanguage(targetPaneId);
  }

  async openSiteInfoPopover(paneId?: string, anchorRect?: Rect): Promise<void> {
    if (this.disposed || this.htmlFullScreenPaneId) return;
    const snapshot = this.controller.getSnapshot();
    const targetPaneId = paneId || this.resolveActiveBrowsingPaneId(snapshot) || snapshot.activePaneId;
    if (!targetPaneId) return;
    const pane =
      snapshot.panes.find((candidate) => candidate.id === targetPaneId) ??
      (snapshot.floatingPanes ?? []).find((candidate) => candidate.id === targetPaneId);
    const resolvedAnchor: Rect | undefined =
      anchorRect ??
      (pane
        ? {
            x: pane.headerRect.x + 12,
            y: pane.headerRect.y + Math.max(24, pane.headerRect.height),
            width: 24,
            height: 24,
          }
        : undefined);
    const siteInfo = await this.getSiteInfo(targetPaneId);
    if (this.disposed) return;
    this.openTopPopover({
      kind: 'site-info',
      paneId: targetPaneId,
      ...(resolvedAnchor ? { anchorRect: resolvedAnchor } : {}),
      placement: 'below',
      siteInfo,
    });
  }

  async getSiteInfo(paneId?: string): Promise<SiteInfoSnapshot | null> {
    if (this.disposed) return null;
    const snapshot = this.controller.getSnapshot();
    const targetId = paneId || this.resolveActiveBrowsingPaneId(snapshot) || snapshot.activePaneId;
    if (!targetId) return null;

    const pane =
      snapshot.panes.find((candidate) => candidate.id === targetId) ??
      (snapshot.floatingPanes ?? []).find((candidate) => candidate.id === targetId);
    const summary = this.paneViews.getPaneSecuritySummary(targetId);
    const url = summary.url || pane?.url || '';
    const origin = summary.origin || normalizeOrigin(url) || '';
    const host = summary.host || hostnameOf(url) || origin;

    let cookieCount = 0;
    if (this.siteDataManager && origin && isWebUrl(origin)) {
      try {
        cookieCount = await this.siteDataManager.getCookieCountForOrigin(origin);
      } catch {
        cookieCount = 0;
      }
    }

    const permissions: SitePermissionEntry[] = [];
    if (this.permissionManager && origin) {
      for (const rule of this.permissionManager.store.listForOrigin(origin)) {
        const kind = toContractPermissionKind(rule.permission);
        if (!kind) continue;
        permissions.push({
          origin: rule.origin,
          permission: kind,
          decision: rule.decision,
          updatedAt: rule.updatedAt,
        });
      }
    }

    return {
      origin,
      host,
      url,
      securityState: summary.securityState,
      ...(summary.certificateIssuer ? { certificateIssuer: summary.certificateIssuer } : {}),
      ...(summary.certificateSubject ? { certificateSubject: summary.certificateSubject } : {}),
      ...(summary.certificateValidTo !== undefined
        ? { certificateValidTo: summary.certificateValidTo }
        : {}),
      ...(summary.certificateError ? { certificateError: summary.certificateError } : {}),
      cookieCount,
      permissions,
    };
  }

  async clearBrowsingData(request: ClearBrowsingDataRequest): Promise<ClearBrowsingDataResult> {
    if (this.disposed) {
      return {
        ok: false,
        clearedHistoryCount: 0,
        clearedDownloadsCount: 0,
        clearedOrigins: [],
        error: 'Window is disposed',
      };
    }

    try {
      const cats = request.categories ?? {};
      const nowMs = Date.now();
      const sinceMs = contractRangeToSinceMs(request.range, nowMs);
      const hostTargets = resolveHostClearTargets(request.host);
      const targetOrigins = hostTargets.origins;
      const targetHostname = hostTargets.hostname;

      let clearedHistoryCount = 0;
      let clearedDownloadsCount = 0;
      const clearedOrigins: string[] = [];

      const handleFourWeeksHistoryDirectly =
        request.range === 'fourWeeks' && Boolean(cats.history) && Boolean(this.browsingStore);

      if (this.siteDataManager) {
        if (targetOrigins.length > 0) {
          for (let i = 0; i < targetOrigins.length; i += 1) {
            const origin = targetOrigins[i]!;
            const isFirst = i === 0;
            if (!isFirst && !cats.cookiesAndSiteData && !cats.cache) {
              continue;
            }
            const res = await this.siteDataManager.clearBrowsingData({
              range: mapContractRangeToSiteDataRange(request.range),
              origin,
              categories: {
                cookies: Boolean(cats.cookiesAndSiteData),
                storage: Boolean(cats.cookiesAndSiteData),
                cache: Boolean(cats.cache),
                history: isFirst && Boolean(cats.history) && !handleFourWeeksHistoryDirectly,
                downloads: isFirst && Boolean(cats.downloads),
              },
            });
            clearedHistoryCount += res.counts.historyRemoved;
            clearedDownloadsCount += res.counts.downloadsCleared;
            if (res.origin && !clearedOrigins.includes(res.origin)) {
              clearedOrigins.push(res.origin);
            }
          }
        } else {
          const res = await this.siteDataManager.clearBrowsingData({
            range: mapContractRangeToSiteDataRange(request.range),
            categories: {
              cookies: Boolean(cats.cookiesAndSiteData),
              storage: Boolean(cats.cookiesAndSiteData),
              cache: Boolean(cats.cache),
              history: Boolean(cats.history) && !handleFourWeeksHistoryDirectly,
              downloads: Boolean(cats.downloads),
            },
          });
          clearedHistoryCount += res.counts.historyRemoved;
          clearedDownloadsCount += res.counts.downloadsCleared;
          if (res.origin) clearedOrigins.push(res.origin);
        }
      } else if (cats.history && this.browsingStore) {
        if (targetHostname) {
          clearedHistoryCount +=
            sinceMs > 0
              ? this.browsingStore.clearHistoryForHost(targetHostname, { sinceMs })
              : this.browsingStore.clearHistoryForHost(targetHostname);
        } else {
          clearedHistoryCount += this.browsingStore.clearHistorySince(sinceMs);
        }
      }

      if (handleFourWeeksHistoryDirectly && this.browsingStore) {
        if (targetHostname) {
          clearedHistoryCount += this.browsingStore.clearHistoryForHost(targetHostname, { sinceMs });
        } else {
          clearedHistoryCount += this.browsingStore.clearHistorySince(sinceMs);
        }
      }

      if (cats.history) {
        if (targetHostname) {
          this.history = this.history.filter(
            (entry) => !matchesHostOrSubdomain(hostnameOf(entry.url), targetHostname),
          );
        } else {
          this.history = [];
        }
      }

      if (cats.downloads && clearedDownloadsCount === 0) {
        clearedDownloadsCount =
          sinceMs > 0
            ? this.downloads.clearEntriesInRange(sinceMs)
            : this.downloads.clearAllEntries();
      }

      if (cats.permissions && this.permissionManager) {
        if (targetOrigins.length > 0) {
          for (const origin of targetOrigins) {
            this.permissionManager.store.clearOrigin(origin);
          }
        } else {
          this.permissionManager.store.clearAll();
        }
      }

      this.pushToast('Browsing data cleared', 'success');
      this.refresh(false);
      return {
        ok: true,
        clearedHistoryCount,
        clearedDownloadsCount,
        clearedOrigins,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.pushToast(`Could not clear browsing data: ${message}`, 'error');
      return {
        ok: false,
        clearedHistoryCount: 0,
        clearedDownloadsCount: 0,
        clearedOrigins: [],
        error: message,
      };
    }
  }

  async clearSiteData(
    originOrUrl: string,
    reloadPaneId?: string,
  ): Promise<ClearBrowsingDataResult> {
    if (this.disposed) {
      return {
        ok: false,
        clearedHistoryCount: 0,
        clearedDownloadsCount: 0,
        clearedOrigins: [],
        error: 'Window is disposed',
      };
    }
    try {
      const normalized = normalizeOrigin(originOrUrl) ?? originOrUrl.trim();
      if (!normalized || !isWebUrl(normalized)) {
        return {
          ok: false,
          clearedHistoryCount: 0,
          clearedDownloadsCount: 0,
          clearedOrigins: [],
          error: 'No valid web origin to clear',
        };
      }
      let clearedHistoryCount = 0;
      let clearedDownloadsCount = 0;
      const clearedOrigins: string[] = [normalized];
      if (this.siteDataManager) {
        const res = await this.siteDataManager.clearSiteDataForOrigin(normalized, {
          includeCache: true,
          includeHistory: false,
        });
        clearedHistoryCount = res.counts.historyRemoved;
        clearedDownloadsCount = res.counts.downloadsCleared;
      }
      if (reloadPaneId && this.controller.getAllPaneIds().includes(reloadPaneId)) {
        this.paneViews.reload(reloadPaneId, { ignoreCache: true });
      }
      const displayHost = hostnameOf(normalized) || normalized;
      this.pushToast(`Cleared site data for ${displayHost}`, 'success');
      if (this.topPopoverState.kind === 'site-info' && this.topPopoverState.paneId) {
        const updatedInfo = await this.getSiteInfo(this.topPopoverState.paneId);
        if (!this.disposed && this.topPopoverState.kind === 'site-info') {
          this.topPopoverState = { ...this.topPopoverState, siteInfo: updatedInfo };
        }
      }
      this.refresh(false);
      return {
        ok: true,
        clearedHistoryCount,
        clearedDownloadsCount,
        clearedOrigins,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.pushToast(`Could not clear site data: ${message}`, 'error');
      return {
        ok: false,
        clearedHistoryCount: 0,
        clearedDownloadsCount: 0,
        clearedOrigins: [],
        error: message,
      };
    }
  }

  async clearCurrentSiteData(paneId?: string): Promise<ClearBrowsingDataResult> {
    const snapshot = this.controller.getSnapshot();
    const targetId = paneId || this.resolveActiveBrowsingPaneId(snapshot) || snapshot.activePaneId;
    if (!targetId) {
      return {
        ok: false,
        clearedHistoryCount: 0,
        clearedDownloadsCount: 0,
        clearedOrigins: [],
        error: 'No active pane',
      };
    }
    const pane =
      snapshot.panes.find((candidate) => candidate.id === targetId) ??
      (snapshot.floatingPanes ?? []).find((candidate) => candidate.id === targetId);
    const url = pane?.url || this.paneViews.getPaneSecuritySummary(targetId).url;
    if (!url || !isWebUrl(url)) {
      this.pushToast('No web site data to clear for this pane', 'warning');
      return {
        ok: false,
        clearedHistoryCount: 0,
        clearedDownloadsCount: 0,
        clearedOrigins: [],
        error: 'Pane is not showing a web origin',
      };
    }
    return this.clearSiteData(url, targetId);
  }

  async clearCacheNow(): Promise<ClearBrowsingDataResult> {
    return this.clearBrowsingData({
      range: 'all',
      categories: { cache: true },
    });
  }

  listSitePermissions(): SitePermissionEntry[] {
    if (!this.permissionManager) return [];
    const result: SitePermissionEntry[] = [];
    for (const rule of this.permissionManager.store.listRules()) {
      const kind = toContractPermissionKind(rule.permission);
      if (!kind) continue;
      result.push({
        origin: rule.origin,
        permission: kind,
        decision: rule.decision,
        updatedAt: rule.updatedAt,
      });
    }
    return result;
  }

  setSitePermission(
    origin: string,
    permission: SitePermissionKind,
    decision: PermissionDecision,
  ): void {
    if (!this.permissionManager || !origin) return;
    this.permissionManager.store.setDecision(origin, permission, decision);
    if (this.topPopoverState.kind === 'site-info' && this.topPopoverState.paneId) {
      const targetPaneId = this.topPopoverState.paneId;
      void this.getSiteInfo(targetPaneId).then((siteInfo) => {
        if (!this.disposed && this.topPopoverState.kind === 'site-info') {
          this.topPopoverState = { ...this.topPopoverState, siteInfo };
          this.refresh(false);
        }
      });
    }
    this.refresh(false);
  }

  clearSitePermissions(origin?: string): void {
    if (!this.permissionManager) return;
    if (origin) {
      this.permissionManager.store.clearOrigin(origin);
    } else {
      this.permissionManager.store.clearAll();
    }
    if (this.topPopoverState.kind === 'site-info' && this.topPopoverState.paneId) {
      const targetPaneId = this.topPopoverState.paneId;
      void this.getSiteInfo(targetPaneId).then((siteInfo) => {
        if (!this.disposed && this.topPopoverState.kind === 'site-info') {
          this.topPopoverState = { ...this.topPopoverState, siteInfo };
          this.refresh(false);
        }
      });
    }
    this.refresh(false);
  }

  respondPermissionPrompt(
    promptId: string,
    decision: PermissionDecision,
    remember: boolean,
  ): boolean {
    if (!this.permissionManager || !promptId) return false;
    let handled = false;
    if (decision === 'allow') {
      handled = this.permissionManager.respond(promptId, remember ? 'allow' : 'allow-once');
    } else if (decision === 'deny') {
      handled = remember
        ? this.permissionManager.respond(promptId, 'deny')
        : this.permissionManager.cancelRequest(promptId);
    } else {
      handled = this.permissionManager.cancelRequest(promptId);
    }
    this.refresh(false);
    return handled;
  }

  retryPane(paneId?: string): boolean {
    const targetId = paneId || this.controller.getSnapshot().activePaneId;
    if (!targetId) return false;
    const ok = this.paneViews.retryPane(targetId);
    this.refresh(false);
    return ok;
  }

  printPane(paneId?: string): Promise<boolean> {
    const snapshot = this.controller.getSnapshot();
    const targetId = paneId || this.resolveActiveBrowsingPaneId(snapshot) || snapshot.activePaneId;
    if (!targetId) return Promise.resolve(false);
    return this.paneViews.printPane(targetId);
  }

  viewPaneSource(paneId?: string): string | null {
    const snapshot = this.controller.getSnapshot();
    const targetId = paneId || this.resolveActiveBrowsingPaneId(snapshot) || snapshot.activePaneId;
    if (!targetId) return null;
    return this.paneViews.viewPaneSource(targetId);
  }

  copyPaneUrl(paneId?: string): boolean {
    const snapshot = this.controller.getSnapshot();
    const targetId = paneId || this.resolveActiveBrowsingPaneId(snapshot) || snapshot.activePaneId;
    if (!targetId) return false;
    const pane =
      snapshot.panes.find((candidate) => candidate.id === targetId) ??
      (snapshot.floatingPanes ?? []).find((candidate) => candidate.id === targetId);
    const url = this.paneViews.getPaneSecuritySummary(targetId).url || pane?.url || '';
    if (!url) return false;
    try {
      clipboard.writeText(url);
      this.pushToast('URL copied to clipboard', 'success');
      return true;
    } catch (error) {
      this.log(`copyPaneUrl failed: ${String(error)}`);
      return false;
    }
  }

  respondHttpAuth(
    promptId: string,
    username: string,
    password: string,
    cancelled = false,
  ): boolean {
    if (!promptId) return false;
    const handled = this.paneViews.respondHttpAuth(
      promptId,
      cancelled ? null : { username, password },
    );
    this.refresh(false);
    return handled;
  }

  getWebAuthnStatus(): WebAuthnCapabilityStatus {
    if (this.webAuthnManager) {
      return this.webAuthnManager.getCapabilityStatus();
    }
    return {
      touchIdConfigured: false,
      keychainAccessGroup: null,
      reason: process.platform === 'darwin' ? 'not-packaged' : 'unsupported-platform',
    };
  }

  respondWebAuthnAccount(requestId: string, credentialId: string | null): boolean {
    if (this.disposed || !this.webAuthnManager || !requestId) {
      return false;
    }
    const activePrompt = this.getActiveWebAuthnAccountPrompt();
    const belongsToWindow =
      this.webAuthnManager
        .getPendingPrompts({ windowId: this.windowId })
        .some((prompt) => prompt.requestId === requestId) ||
      activePrompt?.requestId === requestId;
    if (!belongsToWindow) return false;
    return this.webAuthnManager.respondAccountSelection(requestId, credentialId);
  }

  private hybridPromptBelongsToWindow(requestId: string): boolean {
    if (!this.webAuthnManager || !requestId) return false;
    const activePrompt = this.getActiveWebAuthnHybridPrompt();
    return (
      this.webAuthnManager
        .getPendingHybridPrompts({ windowId: this.windowId })
        .some((prompt) => prompt.requestId === requestId) ||
      activePrompt?.requestId === requestId
    );
  }

  chooseWebAuthnMethod(requestId: string, choice: WebAuthnMethodChoice): boolean {
    if (this.disposed || !this.webAuthnManager || !requestId) return false;
    if (!this.hybridPromptBelongsToWindow(requestId)) return false;
    return this.webAuthnManager.chooseMethod(requestId, choice);
  }

  cancelWebAuthnHybrid(requestId: string): boolean {
    if (this.disposed || !this.webAuthnManager || !requestId) return false;
    if (!this.hybridPromptBelongsToWindow(requestId)) return false;
    return this.webAuthnManager.cancelHybrid(requestId, {
      reason: 'The user cancelled the passkey request.',
    });
  }

  retryWebAuthnHybrid(requestId: string): boolean {
    if (this.disposed || !this.webAuthnManager || !requestId) return false;
    if (!this.hybridPromptBelongsToWindow(requestId)) return false;
    return this.webAuthnManager.retryHybrid(requestId);
  }

  // ------------------------------------------------ built-in password manager

  listPasswords(query?: string): PasswordEntrySummary[] {
    if (this.disposed || !this.passwordManager) return [];
    return this.passwordManager.listPasswords(query);
  }

  savePassword(input: SavePasswordInput): PasswordEntrySummary {
    if (this.disposed || !this.passwordManager) {
      throw new Error('Password manager is unavailable for this window.');
    }
    return this.passwordManager.savePassword(input);
  }

  updatePassword(id: string, patch: UpdatePasswordInput): PasswordEntrySummary | null {
    if (this.disposed || !this.passwordManager) return null;
    return this.passwordManager.updatePassword(id, patch);
  }

  deletePassword(id: string): boolean {
    if (this.disposed || !this.passwordManager) return false;
    return this.passwordManager.deletePassword(id);
  }

  async revealPassword(id: string): Promise<PasswordRevealResult> {
    if (this.disposed || !this.passwordManager) {
      return { ok: false, error: 'Password manager is unavailable.' };
    }
    return await this.passwordManager.revealPassword(id);
  }

  async copyPassword(id: string): Promise<PasswordCopyResult> {
    if (this.disposed || !this.passwordManager) {
      return { ok: false, error: 'Password manager is unavailable.' };
    }
    const result = await this.passwordManager.copyPassword(id);
    if (result.ok) {
      this.pushToast('Password copied to clipboard', 'success', 2600);
    }
    return result;
  }

  generatePassword(options?: GeneratePasswordOptions): GeneratedPasswordResult {
    if (this.passwordManager) {
      return this.passwordManager.generatePassword(options);
    }
    const password = generateStrongPassword(options);
    return { password, length: password.length };
  }

  generateAndCopyPassword(options?: GeneratePasswordOptions): GeneratedPasswordResult {
    const result = this.generatePassword(options);
    try {
      clipboard.writeText(result.password);
      this.pushToast('Strong password copied to clipboard', 'success', 2600);
    } catch (error) {
      this.log(`generateAndCopyPassword clipboard failed: ${String(error)}`);
      this.pushToast('Could not copy generated password', 'error', 3200);
    }
    return result;
  }

  listNeverSavePasswordOrigins(): NeverSaveOriginEntry[] {
    if (this.disposed || !this.passwordManager) return [];
    return this.passwordManager.listNeverSaveOrigins();
  }

  removeNeverSavePasswordOrigin(origin: string): boolean {
    if (this.disposed || !this.passwordManager) return false;
    return this.passwordManager.removeNeverSaveOrigin(origin);
  }

  async importPasswordsCsv(explicitFilePath?: string): Promise<PasswordImportResult> {
    if (this.disposed || !this.passwordManager) {
      return {
        ok: false,
        importedCount: 0,
        updatedCount: 0,
        skippedCount: 0,
        error: 'Password manager is unavailable.',
      };
    }
    let targetPath = explicitFilePath?.trim() || '';
    if (!targetPath) {
      try {
        const picked = await dialog.showOpenDialog(this.window, {
          title: 'Import Passwords from CSV',
          buttonLabel: 'Import',
          properties: ['openFile'],
          filters: [
            { name: 'CSV Files', extensions: ['csv'] },
            { name: 'All Files', extensions: ['*'] },
          ],
        });
        if (picked.canceled || picked.filePaths.length === 0) {
          return {
            ok: false,
            cancelled: true,
            importedCount: 0,
            updatedCount: 0,
            skippedCount: 0,
          };
        }
        targetPath = picked.filePaths[0] ?? '';
      } catch (error) {
        return {
          ok: false,
          importedCount: 0,
          updatedCount: 0,
          skippedCount: 0,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    if (!targetPath) {
      return {
        ok: false,
        cancelled: true,
        importedCount: 0,
        updatedCount: 0,
        skippedCount: 0,
      };
    }
    try {
      const stat = fs.statSync(targetPath);
      if (stat.size > MAX_PASSWORD_CSV_IMPORT_BYTES) {
        return {
          ok: false,
          importedCount: 0,
          updatedCount: 0,
          skippedCount: 0,
          error: 'CSV file exceeds maximum supported size (16 MB).',
        };
      }
      const csvText = fs.readFileSync(targetPath, 'utf8');
      return this.passwordManager.importCsvText(csvText);
    } catch (error) {
      return {
        ok: false,
        importedCount: 0,
        updatedCount: 0,
        skippedCount: 0,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async exportPasswordsCsv(explicitFilePath?: string): Promise<PasswordExportResult> {
    if (this.disposed || !this.passwordManager) {
      return {
        ok: false,
        exportedCount: 0,
        error: 'Password manager is unavailable.',
      };
    }
    let targetPath = explicitFilePath?.trim() || '';
    if (!targetPath) {
      try {
        const picked = await dialog.showSaveDialog(this.window, {
          title: 'Export Passwords as CSV',
          buttonLabel: 'Export',
          defaultPath: `tilde-passwords-${this.profileId}.csv`,
          filters: [{ name: 'CSV Files', extensions: ['csv'] }],
        });
        if (picked.canceled || !picked.filePath) {
          return { ok: false, cancelled: true, exportedCount: 0 };
        }
        targetPath = picked.filePath;
      } catch (error) {
        return {
          ok: false,
          exportedCount: 0,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    const exported = await this.passwordManager.exportCsvText({ bypassTouchIdCache: true });
    if (!exported.ok || exported.csvText === undefined) {
      return {
        ok: false,
        ...(exported.cancelled ? { cancelled: true } : {}),
        exportedCount: 0,
        ...(exported.error ? { error: exported.error } : {}),
      };
    }
    try {
      fs.writeFileSync(targetPath, exported.csvText, { encoding: 'utf8', mode: 0o600 });
      return {
        ok: true,
        exportedCount: exported.exportedCount,
        filePath: targetPath,
      };
    } catch (error) {
      return {
        ok: false,
        exportedCount: 0,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async selectPasswordAutofill(paneId: string, entryId: string): Promise<boolean> {
    if (this.disposed || !this.passwordManager || !paneId || !entryId) return false;
    this.clearPasswordBlurDismissTimer();
    this.passwordAutofillKeyboardFocused = false;
    if (this.topPopoverState.kind === 'password-autofill' && this.topPopoverState.paneId === paneId) {
      this.topPopoverState = { kind: 'none' };
      this.refresh(false);
    }
    const activeAutofill = this.passwordManager.getActiveAutofill();
    const frameId = activeAutofill?.paneId === paneId ? activeAutofill.frameId : undefined;
    const currentOrigin = this.paneViews.getPaneCurrentOrigin(paneId, frameId);
    if (!currentOrigin) return false;
    const resolution = await this.passwordManager.resolveFillForSelection(
      paneId,
      entryId,
      currentOrigin,
    );
    if (!resolution.ok || !resolution.fill) {
      return false;
    }
    if (this.disposed) return false;
    // Re-verify live frame origin after async Touch ID verification.
    const postAuthOrigin = this.paneViews.getPaneCurrentOrigin(paneId, resolution.fill.frameId);
    if (!postAuthOrigin || postAuthOrigin !== resolution.fill.origin) {
      return false;
    }
    const applied = this.paneViews.applyPasswordFill(paneId, resolution.fill);
    if (applied && this.isWindowFocused()) {
      this.paneViews.focusPaneView(paneId);
    }
    return applied;
  }

  fillGeneratedPassword(paneId: string, options?: GeneratePasswordOptions): boolean {
    if (this.disposed || !this.passwordManager || !paneId) return false;
    this.clearPasswordBlurDismissTimer();
    this.passwordAutofillKeyboardFocused = false;
    if (this.topPopoverState.kind === 'password-autofill' && this.topPopoverState.paneId === paneId) {
      this.topPopoverState = { kind: 'none' };
      this.refresh(false);
    }
    const activeAutofill = this.passwordManager.getActiveAutofill();
    const frameId = activeAutofill?.paneId === paneId ? activeAutofill.frameId : undefined;
    const currentOrigin = this.paneViews.getPaneCurrentOrigin(paneId, frameId);
    if (!currentOrigin) return false;
    const resolution = this.passwordManager.resolveGeneratedPasswordFill(
      paneId,
      currentOrigin,
      options,
    );
    if (!resolution.ok || !resolution.fill) {
      return false;
    }
    const applied = this.paneViews.applyPasswordFill(paneId, resolution.fill);
    if (applied && this.isWindowFocused()) {
      this.paneViews.focusPaneView(paneId);
    }
    return applied;
  }

  respondPasswordSavePrompt(
    promptId: string,
    decision: PasswordSavePromptDecision,
    options?: { username?: string },
  ): boolean {
    if (this.disposed || !this.passwordManager || !promptId) return false;
    const activePrompt = this.getActivePasswordSavePrompt();
    if (!activePrompt || activePrompt.promptId !== promptId) {
      return false;
    }
    const res = this.passwordManager.respondSavePrompt(promptId, decision, options);
    this.refresh(false);
    return res.ok;
  }

  handlePanePasswordFieldFocus(
    paneId: string,
    payload: Record<string, unknown>,
    senderFrame?: { url?: string; frameTreeNodeId?: number; routingId?: number } | null,
  ): void {
    if (this.disposed || this.htmlFullScreenPaneId || !this.passwordManager) return;
    if (!this.passwordManager.isEnabled()) return;
    if (this.dragActive || this.commandBar.isOpen() || this.settingsOverlay.isOpen()) return;
    const fieldKind = sanitizePasswordFieldKind(payload.fieldKind);
    const rawAnchor = sanitizeOptionalRectValue(payload.anchorRect);
    if (!fieldKind || !rawAnchor) return;
    const frameId =
      typeof senderFrame?.frameTreeNodeId === 'number'
        ? senderFrame.frameTreeNodeId
        : typeof senderFrame?.routingId === 'number'
          ? senderFrame.routingId
          : undefined;
    const authoritativeOrigin =
      (senderFrame?.url ? senderFrame.url : '') ||
      this.paneViews.getPaneCurrentOrigin(paneId, frameId) ||
      asString(payload.origin);
    if (!authoritativeOrigin) return;

    this.clearPasswordBlurDismissTimer();
    this.passwordAutofillKeyboardFocused = false;
    const fieldToken = asOptionalString(payload.fieldToken);
    const popover = this.passwordManager.handleFieldFocus({
      paneId,
      origin: authoritativeOrigin,
      url: senderFrame?.url || asOptionalString(payload.url),
      fieldKind,
      anchorRect: rawAnchor,
      canGeneratePassword: payload.canGeneratePassword === true,
      ...(frameId !== undefined ? { frameId } : {}),
      ...(fieldToken ? { fieldToken } : {}),
    });
    if (!popover) {
      if (this.topPopoverState.kind === 'password-autofill' && this.topPopoverState.paneId === paneId) {
        this.closeTopPopover();
      }
      return;
    }
    const windowAnchorRect = this.paneClientRectToWindowRect(paneId, rawAnchor);
    this.openTopPopover({
      kind: 'password-autofill',
      paneId,
      anchorRect: windowAnchorRect,
      placement: 'below',
      passwordAutofill: popover,
    });
  }

  handlePanePasswordFieldAnchorUpdate(
    paneId: string,
    payload: Record<string, unknown>,
    senderFrame?: { url?: string } | null,
  ): void {
    if (this.disposed || !this.passwordManager) return;
    const rawAnchor = sanitizeOptionalRectValue(payload.anchorRect);
    if (!rawAnchor) return;
    const fieldToken = asOptionalString(payload.fieldToken);
    const origin = (senderFrame?.url ? senderFrame.url : '') || asOptionalString(payload.origin);
    const updated = this.passwordManager.handleFieldAnchorUpdate({
      paneId,
      ...(origin ? { origin } : {}),
      anchorRect: rawAnchor,
      ...(fieldToken ? { fieldToken } : {}),
    });
    if (
      updated &&
      this.topPopoverState.kind === 'password-autofill' &&
      this.topPopoverState.paneId === paneId
    ) {
      this.topPopoverState = {
        ...this.topPopoverState,
        anchorRect: this.paneClientRectToWindowRect(paneId, rawAnchor),
      };
      this.refresh(false);
    }
  }

  handlePanePasswordFieldBlur(
    paneId: string,
    payload: Record<string, unknown>,
    senderFrame?: { url?: string } | null,
  ): void {
    if (this.disposed || !this.passwordManager) return;
    const origin = (senderFrame?.url ? senderFrame.url : '') || asOptionalString(payload.origin);
    const fieldToken = asOptionalString(payload.fieldToken);
    const usernameCandidate = asOptionalString(payload.usernameCandidate);
    this.passwordManager.handleFieldBlur({
      paneId,
      ...(origin ? { origin } : {}),
      ...(fieldToken ? { fieldToken } : {}),
      ...(usernameCandidate ? { usernameCandidate } : {}),
    });
    if (
      this.topPopoverState.kind === 'password-autofill' &&
      this.topPopoverState.paneId === paneId &&
      !this.passwordAutofillKeyboardFocused
    ) {
      this.clearPasswordBlurDismissTimer();
      this.passwordBlurDismissTimer = setTimeout(() => {
        this.passwordBlurDismissTimer = null;
        if (
          this.disposed ||
          this.passwordAutofillKeyboardFocused ||
          this.topPopoverState.kind !== 'password-autofill' ||
          this.topPopoverState.paneId !== paneId
        ) {
          return;
        }
        if (!this.passwordManager?.getActiveAutofill()) {
          this.closeTopPopover();
        }
      }, PASSWORD_AUTOFILL_BLUR_DISMISS_MS);
      if (typeof this.passwordBlurDismissTimer.unref === 'function') {
        this.passwordBlurDismissTimer.unref();
      }
    }
  }

  handlePanePasswordFormSubmitted(
    paneId: string,
    payload: Record<string, unknown>,
    senderFrame?: { url?: string } | null,
  ): void {
    if (this.disposed || !this.passwordManager || !this.passwordManager.isEnabled()) return;
    const authoritativeOrigin =
      (senderFrame?.url ? senderFrame.url : '') ||
      this.paneViews.getPaneCurrentOrigin(paneId) ||
      asString(payload.origin);
    if (!authoritativeOrigin) return;
    if (this.topPopoverState.kind === 'password-autofill' && this.topPopoverState.paneId === paneId) {
      this.closeTopPopover();
    }
    this.passwordManager.handleFormSubmitted({
      paneId,
      origin: authoritativeOrigin,
      url: senderFrame?.url || asOptionalString(payload.url),
      title: asOptionalString(payload.title),
      username: asOptionalString(payload.username),
      password: asOptionalString(payload.password),
      usernameOnly: payload.usernameOnly === true,
    });
  }

  private clearPasswordBlurDismissTimer(): void {
    if (this.passwordBlurDismissTimer) {
      clearTimeout(this.passwordBlurDismissTimer);
      this.passwordBlurDismissTimer = null;
    }
  }

  private getActivePasswordSavePrompt(
    snapshot?: WorkspaceSnapshot,
  ): PasswordSavePromptSnapshot | null {
    if (!this.passwordManager) return null;
    const pending = this.passwordManager.getPendingSavePrompt();
    if (!pending) return null;
    const snap = snapshot ?? this.controller.getSnapshot();
    const visible =
      snap.panes.some((pane) => pane.id === pending.paneId) ||
      (snap.floatingPanes ?? []).some((pane) => pane.id === pending.paneId);
    return visible ? pending : null;
  }

  private handlePasswordManagerStateChange(): void {
    if (this.disposed) return;
    if (
      this.topPopoverState.kind === 'password-autofill' &&
      !this.passwordManager?.isEnabled()
    ) {
      this.topPopoverState = { kind: 'none' };
    }
    this.refresh(false);
  }

  getHoveredLinkUrl(): string | null {
    return this.hoveredLinkUrl;
  }

  setHoveredLinkUrl(url: string | null): void {
    const rawNormalized =
      typeof url === 'string' && url.trim().length > 0 ? url.trim() : null;
    // Never accept link hover URLs or wake the passive HUD child window while
    // this window is unfocused: on macOS AppKit, ordering a child NSWindow
    // pulls the unfocused parent window forward over the active window/app.
    const normalized = rawNormalized && this.isWindowFocused() ? rawNormalized : null;
    if (normalized === this.hoveredLinkUrl) return;
    this.hoveredLinkUrl = normalized;
    const htmlFsActive = shouldSuppressChromeForHtmlFullScreen(this.htmlFullScreenPaneId);
    const effectiveUrl = htmlFsActive ? null : normalized;
    if (this.presented) {
      this.presented = {
        ...this.presented,
        hoveredLinkUrl: effectiveUrl,
      };
    }
    // Update the native click-through HUD directly — NEVER call refresh(),
    // syncPanes(), reconcileViewStack(), or mount #top-popover on link hover.
    const workspaceLeft = this.presented?.workspaceRect?.x ?? 0;
    this.passiveHud.setHoveredLinkUrl(
      this.isPassiveHudSuppressed() ? null : effectiveUrl,
      workspaceLeft,
    );
  }

  pushToast(
    message: string,
    tone: ToastSnapshot['tone'] = 'neutral',
    durationMs = 3200,
  ): string {
    const id = `toast-${++this.toastSeq}`;
    const toast: ToastSnapshot = {
      id,
      message,
      tone,
      createdAt: Date.now(),
    };
    this.toasts = [...this.toasts.slice(-3), toast];
    if (durationMs > 0) {
      const timer = setTimeout(() => {
        this.toastTimers.delete(id);
        this.dismissToast(id);
      }, durationMs);
      if (typeof timer.unref === 'function') timer.unref();
      this.toastTimers.set(id, timer);
    }
    this.refresh(false);
    return id;
  }

  dismissToast(toastId: string): void {
    const timer = this.toastTimers.get(toastId);
    if (timer) {
      clearTimeout(timer);
      this.toastTimers.delete(toastId);
    }
    const next = this.toasts.filter((item) => item.id !== toastId);
    if (next.length === this.toasts.length) return;
    this.toasts = next;
    this.refresh(false);
  }

  toggleZoomPane(paneId?: string): void {
    this.controller.toggleZoomPane(paneId);
    const zoomedId = this.controller.getSnapshot().zoomedPaneId;
    if (zoomedId) {
      this.paneViews.focusPaneView(zoomedId);
    }
  }

  equalizeSplits(tabId?: string): void {
    this.controller.equalizeSplits(tabId);
  }

  rotateSplit(paneId?: string): void {
    this.controller.rotateSplit(paneId);
  }

  swapPane(direction: SwapDirection, paneId?: string): void {
    this.controller.swapPane(direction, paneId);
  }

  setTabPinned(tabId: string, pinned: boolean): void {
    if (!tabId) return;
    this.controller.setTabPinned(tabId, pinned);
    this.paneViews.setTabPinned(tabId, pinned);
  }

  renameTab(tabId: string, title: string): void {
    if (!tabId) return;
    this.controller.renameTab(tabId, title);
  }

  beginRenameActiveTab(): void {
    this.requestTabRename();
  }

  requestTabRename(tabId?: string): void {
    if (this.disposed) return;
    const snapshot = this.controller.getSnapshot();
    const targetTabId = tabId?.trim() || snapshot.activeTabId;
    if (!targetTabId) return;
    if (!snapshot.tabs.some((tab) => tab.id === targetTabId)) return;
    if (this.topPopoverState.kind !== 'none') {
      this.topPopoverState = { kind: 'none' };
    }
    this.paneViews.clearPendingFocus();
    if (snapshot.tabBarMode === 'hidden') {
      this.controller.toggleTabBar();
    }
    this.tabRenameRequestSeq += 1;
    this.tabRenameRequestId = this.tabRenameRequestSeq;
    this.tabRenameTargetId = targetTabId;
    this.refresh(false);
    try {
      this.chromeView.webContents.focus();
    } catch {
      // ignore
    }
  }

  togglePinActiveTab(): void {
    const snapshot = this.controller.getSnapshot();
    const activeTab = snapshot.tabs.find((tab) => tab.id === snapshot.activeTabId);
    if (!activeTab) return;
    this.setTabPinned(activeTab.id, !activeTab.pinned);
  }

  duplicateTab(tabId?: string): string | null {
    const created = this.controller.duplicateTab(tabId);
    const nextActive = this.controller.getSnapshot().activePaneId;
    if (created && nextActive) {
      this.paneViews.focusPaneView(nextActive);
    }
    return created;
  }

  duplicatePane(paneId?: string): string | null {
    const created = this.controller.duplicatePane(paneId);
    if (created) {
      this.paneViews.focusPaneView(created);
    }
    return created;
  }

  sleepPane(paneId?: string): boolean {
    const targetId = paneId || this.controller.getSnapshot().activePaneId;
    if (!targetId) return false;
    this.syncingSleepPaneIds.add(targetId);
    try {
      const discarded = this.paneViews.discardPaneView(targetId);
      this.controller.sleepPane(targetId);
      if (discarded) {
        this.pushToast('Pane put to sleep', 'neutral', 2400);
      }
      this.refresh(false);
      return discarded || this.paneViews.isSleeping(targetId);
    } finally {
      this.syncingSleepPaneIds.delete(targetId);
    }
  }

  wakePane(paneId?: string): boolean {
    const targetId = paneId || this.controller.getSnapshot().activePaneId;
    if (!targetId) return false;
    this.syncingSleepPaneIds.add(targetId);
    try {
      this.controller.wakePane(targetId);
      const woke = this.paneViews.wakePaneView(targetId);
      this.refresh(false);
      return woke;
    } finally {
      this.syncingSleepPaneIds.delete(targetId);
    }
  }

  sleepInactivePanesNow(): string[] {
    const sleptIds = this.paneViews.sweepMemorySaverNow({ force: true });
    for (const id of sleptIds) {
      if (this.controller.getAllPaneIds().includes(id)) {
        this.controller.sleepPane(id);
      }
    }
    this.pushToast(
      sleptIds.length > 0
        ? `Put ${sleptIds.length} inactive ${sleptIds.length === 1 ? 'pane' : 'panes'} to sleep`
        : 'No eligible inactive panes to sleep',
      'neutral',
      2800,
    );
    this.refresh(false);
    return sleptIds;
  }

  getMemorySaverCandidates(): SleepCandidatePane[] {
    return this.paneViews.getMemorySaverCandidates();
  }

  private handlePaneSleepChange(paneId: string, isSleeping: boolean): void {
    if (this.disposed || this.syncingSleepPaneIds.has(paneId)) return;
    if (!this.controller.getAllPaneIds().includes(paneId)) return;
    this.syncingSleepPaneIds.add(paneId);
    try {
      if (isSleeping) {
        this.controller.sleepPane(paneId);
      } else {
        this.controller.wakePane(paneId);
      }
    } finally {
      this.syncingSleepPaneIds.delete(paneId);
    }
    this.refresh(false);
  }

  private getActivePermissionPrompt(snapshot?: WorkspaceSnapshot): PendingPermissionPrompt | null {
    if (!this.permissionManager) return null;
    const prompts = this.permissionManager.getPendingPrompts();
    if (prompts.length === 0) return null;
    const openIds = new Set(this.controller.getAllPaneIds());
    const snap = snapshot ?? this.controller.getSnapshot();
    const isFocusedWin = mainWindowRegistry.getFocusedWindow() === this;
    const match = prompts.find((prompt) =>
      prompt.paneId ? openIds.has(prompt.paneId) : isFocusedWin,
    );
    if (!match) return null;
    const kind = toContractPermissionKind(match.permission) ?? 'media';
    return {
      id: match.requestId,
      paneId: match.paneId ?? snap.activePaneId,
      origin: match.origin,
      host: hostnameOf(match.origin) || match.origin,
      permission: kind,
      createdAt: match.requestedAt,
    };
  }

  private getActiveHttpAuthPrompt(snapshot?: WorkspaceSnapshot): HttpAuthPromptSnapshot | null {
    const activeAuth = this.paneViews.getResilienceManager().getActiveAuthPrompt();
    if (!activeAuth) return null;
    const snap = snapshot ?? this.controller.getSnapshot();
    const openIds = new Set(this.controller.getAllPaneIds());
    if (activeAuth.paneId && !openIds.has(activeAuth.paneId)) {
      return null;
    }
    const mapped = mapHttpAuthPromptToContract(activeAuth);
    return {
      ...mapped,
      paneId: mapped.paneId || snap.activePaneId,
    };
  }

  private getActiveWebAuthnAccountPrompt(
    snapshot?: WorkspaceSnapshot,
  ): WebAuthnAccountPromptSnapshot | null {
    if (!this.webAuthnManager) return null;
    const openIds = new Set(this.controller.getAllPaneIds());
    const windowPrompts = this.webAuthnManager.getPendingPrompts({
      windowId: this.windowId,
    });
    const windowPrompt = windowPrompts.find(
      (prompt) => !prompt.paneId || openIds.has(prompt.paneId),
    );
    if (windowPrompt) {
      return windowPrompt;
    }
    const unattributed = this.webAuthnManager.getPendingPrompts({ windowId: null });
    if (unattributed.length === 0) return null;
    const isFocusedWin = mainWindowRegistry.getFocusedWindow() === this;
    const match = unattributed.find((prompt) =>
      prompt.paneId ? openIds.has(prompt.paneId) : isFocusedWin,
    );
    if (!match) return null;
    const snap = snapshot ?? this.controller.getSnapshot();
    return {
      ...match,
      paneId: match.paneId ?? snap.activePaneId ?? null,
    };
  }

  private handleWebAuthnPromptsChange(): void {
    if (this.disposed) return;
    const prevRequestId = this.activeWebAuthnPromptId;
    const nextPrompt = this.getActiveWebAuthnAccountPrompt();
    const nextRequestId = nextPrompt?.requestId ?? null;
    this.activeWebAuthnPromptId = nextRequestId;

    const openedNewPrompt = nextRequestId !== null && nextRequestId !== prevRequestId;
    const closedPrompt = prevRequestId !== null && nextRequestId === null;

    if (openedNewPrompt) {
      if (this.commandBar.isOpen()) {
        this.commandBar.close({ immediate: true, restoreFocus: false });
      }
      if (this.extensionsManagerState?.open) {
        this.extensionsManagerState = null;
      }
      if (this.extensionPopup.isOpen()) {
        this.extensionPopup.close({ restoreFocus: false });
      }
      if (this.topPopoverState.kind !== 'none') {
        this.topPopoverState = { kind: 'none' };
      }
      this.paneViews.clearPendingFocus();
      this.setHoveredLinkUrl(null);
    }

    this.refresh(false);

    if (openedNewPrompt) {
      this.topPopoverOverlay.focus();
    } else if (
      closedPrompt &&
      this.isWindowFocused() &&
      !this.isModalOverlayBlockingNavigation() &&
      this.topPopoverState.kind === 'none'
    ) {
      const targetPaneId = this.controller.getSnapshot().activePaneId;
      if (targetPaneId) {
        this.paneViews.focusPaneView(targetPaneId);
      }
    }
  }

  private getActiveWebAuthnHybridPrompt(
    snapshot?: WorkspaceSnapshot,
  ): WebAuthnHybridPromptSnapshot | null {
    if (!this.webAuthnManager) return null;
    const openIds = new Set(this.controller.getAllPaneIds());
    const windowPrompts = this.webAuthnManager.getPendingHybridPrompts({
      windowId: this.windowId,
    });
    const windowPrompt = windowPrompts.find(
      (prompt) => !prompt.paneId || openIds.has(prompt.paneId),
    );
    if (windowPrompt) {
      return windowPrompt;
    }
    const unattributed = this.webAuthnManager.getPendingHybridPrompts({ windowId: null });
    if (unattributed.length === 0) return null;
    const isFocusedWin = mainWindowRegistry.getFocusedWindow() === this;
    const match = unattributed.find((prompt) =>
      prompt.paneId ? openIds.has(prompt.paneId) : isFocusedWin,
    );
    if (!match) return null;
    const snap = snapshot ?? this.controller.getSnapshot();
    return {
      ...match,
      paneId: match.paneId ?? snap.activePaneId ?? null,
    };
  }

  private handleWebAuthnHybridPromptsChange(): void {
    if (this.disposed) return;
    const prevRequestId = this.activeWebAuthnHybridPromptId;
    const nextPrompt = this.getActiveWebAuthnHybridPrompt();
    const nextRequestId = nextPrompt?.requestId ?? null;
    this.activeWebAuthnHybridPromptId = nextRequestId;

    const openedNewPrompt = nextRequestId !== null && nextRequestId !== prevRequestId;
    const closedPrompt = prevRequestId !== null && nextRequestId === null;

    if (openedNewPrompt) {
      if (this.commandBar.isOpen()) {
        this.commandBar.close({ immediate: true, restoreFocus: false });
      }
      if (this.extensionsManagerState?.open) {
        this.extensionsManagerState = null;
      }
      if (this.extensionPopup.isOpen()) {
        this.extensionPopup.close({ restoreFocus: false });
      }
      if (this.topPopoverState.kind !== 'none') {
        this.topPopoverState = { kind: 'none' };
      }
      this.paneViews.clearPendingFocus();
      this.setHoveredLinkUrl(null);
    }

    this.refresh(false);

    if (openedNewPrompt) {
      this.topPopoverOverlay.focus();
    } else if (
      closedPrompt &&
      this.isWindowFocused() &&
      !this.isModalOverlayBlockingNavigation() &&
      this.topPopoverState.kind === 'none'
    ) {
      const targetPaneId = this.controller.getSnapshot().activePaneId;
      if (targetPaneId) {
        this.paneViews.focusPaneView(targetPaneId);
      }
    }
  }

  // ----------------------------------------- cross-window pane & tab drag flow

  private resolveScreenPointForWindowDrag(pointerX: number, pointerY: number): Point {
    const content = this.getContentBounds();
    const projected: Point = {
      x: Math.round(content.x + pointerX),
      y: Math.round(content.y + pointerY),
    };
    try {
      const cursor = screen.getCursorScreenPoint();
      // Use the live OS cursor when it is reasonably consistent with the pointer
      // event (or when dragging outside the source window); fall back to projected
      // coordinates for synthetic/headless pointer tests.
      const outsideSource = !rectContainsPoint(this.getWindowBounds(), cursor, 0);
      const closeToProjected =
        Math.hypot(cursor.x - projected.x, cursor.y - projected.y) <= 120;
      if (outsideSource || closeToProjected) {
        return { x: Math.round(cursor.x), y: Math.round(cursor.y) };
      }
    } catch {
      // headless fallback
    }
    return projected;
  }

  private clearCrossWindowPaneDragPreview(): void {
    const cross = mainWindowRegistry.getCrossWindowPaneDrag();
    if (!cross || cross.sourceWindowId !== this.windowId) return;
    if (cross.targetWindowId !== null) {
      const target = mainWindowRegistry.getWindowById(cross.targetWindowId);
      target?.controller.clearExternalPaneDrop?.();
    }
    mainWindowRegistry.setCrossWindowPaneDrag(null);
  }

  handlePaneDragUpdate(
    pointerX: number,
    pointerY: number,
    shiftPressed: boolean,
    altPressed: boolean,
  ): void {
    const drag = this.controller.getDragState();
    if (!drag || !drag.active || drag.dragKind === 'link') return;

    const screenPoint = this.resolveScreenPointForWindowDrag(pointerX, pointerY);
    const previousCross = mainWindowRegistry.getCrossWindowPaneDrag();
    const targetWin = mainWindowRegistry.findWindowAtScreenPoint(
      screenPoint,
      this.windowId,
      this.profileId,
    );

    if (targetWin && !targetWin.isDestroyed() && targetWin.profileId === this.profileId) {
      if (
        previousCross &&
        previousCross.targetWindowId !== null &&
        previousCross.targetWindowId !== targetWin.windowId
      ) {
        mainWindowRegistry
          .getWindowById(previousCross.targetWindowId)
          ?.controller.clearExternalPaneDrop?.();
      }
      const payload = this.controller.exportPaneTransfer?.(drag.draggedPaneId);
      if (payload) {
        const targetContent = targetWin.getContentBounds();
        const targetLocalX = Math.round(screenPoint.x - targetContent.x);
        const targetLocalY = Math.round(screenPoint.y - targetContent.y);
        targetWin.controller.previewExternalPaneDrop?.({
          paneId: payload.id,
          title: payload.title,
          url: payload.url,
          faviconUrl: payload.faviconUrl,
          pointerX: targetLocalX,
          pointerY: targetLocalY,
          altPressed,
        });
        mainWindowRegistry.setCrossWindowPaneDrag({
          sourceWindowId: this.windowId,
          draggedPaneId: drag.draggedPaneId,
          targetWindowId: targetWin.windowId,
          detachedOutside: false,
        });
        // Suppress local drop highlight in source window while hovering another window.
        this.overlay.update({
          ...drag,
          pointer: { x: pointerX, y: pointerY },
          shiftPressed,
          altPressed,
          activeDrop: null,
          hoveredPaneId: null,
        });
        return;
      }
    }

    if (previousCross && previousCross.sourceWindowId === this.windowId && previousCross.targetWindowId !== null) {
      mainWindowRegistry
        .getWindowById(previousCross.targetWindowId)
        ?.controller.clearExternalPaneDrop?.();
    }

    const outsideSource = shouldDetachAtScreenPoint(screenPoint, this.getWindowBounds());
    if (outsideSource && this.onDetachPaneToNewWindow) {
      mainWindowRegistry.setCrossWindowPaneDrag({
        sourceWindowId: this.windowId,
        draggedPaneId: drag.draggedPaneId,
        targetWindowId: null,
        detachedOutside: true,
      });
      this.overlay.update({
        ...drag,
        pointer: { x: pointerX, y: pointerY },
        shiftPressed,
        altPressed,
        hoveredPaneId: null,
        activeDrop: {
          kind: 'window-detach',
          previewRect: drag.sourceRect,
          label: 'New Window',
        },
      });
      return;
    }

    if (previousCross && previousCross.sourceWindowId === this.windowId) {
      mainWindowRegistry.setCrossWindowPaneDrag(null);
    }
    this.controller.updatePaneDrag(pointerX, pointerY, shiftPressed, altPressed);
  }

  handlePaneDragEnd(commit: boolean): void {
    const drag = this.controller.getDragState();
    const cross = mainWindowRegistry.getCrossWindowPaneDrag();
    const isOwnCross = Boolean(cross && cross.sourceWindowId === this.windowId);

    if (!commit || !isOwnCross || !cross) {
      this.clearCrossWindowPaneDragPreview();
      this.controller.endPaneDrag(commit);
      return;
    }

    const paneId = cross.draggedPaneId;
    const altPressed = Boolean(drag?.altPressed);
    const screenPoint = drag
      ? this.resolveScreenPointForWindowDrag(drag.pointer.x, drag.pointer.y)
      : (() => {
          try {
            return screen.getCursorScreenPoint();
          } catch {
            return { x: 140, y: 120 };
          }
        })();

    if (cross.targetWindowId !== null) {
      const targetWin = mainWindowRegistry.getWindowById(cross.targetWindowId);
      this.clearCrossWindowPaneDragPreview();
      this.controller.cancelPaneDrag();
      if (targetWin && !targetWin.isDestroyed() && targetWin.profileId === this.profileId) {
        const payload = this.controller.exportPaneTransfer?.(paneId);
        if (payload) {
          const targetContent = targetWin.getContentBounds();
          const newPaneId = targetWin.controller.commitExternalPaneDrop?.(
            payload,
            Math.round(screenPoint.x - targetContent.x),
            Math.round(screenPoint.y - targetContent.y),
            altPressed,
          );
          if (newPaneId) {
            const removed = this.controller.removePaneForTransfer?.(paneId);
            if (removed?.emptyWindow) {
              this.closeWindow();
            }
            if (targetWin.shouldShow) {
              targetWin.window.show();
              targetWin.window.focus();
            }
            targetWin.paneViews.focusPaneView(newPaneId);
            return;
          }
        }
      }
      return;
    }

    if (cross.detachedOutside) {
      this.clearCrossWindowPaneDragPreview();
      this.controller.cancelPaneDrag();
      this.detachPaneToNewWindow(paneId, screenPoint);
      return;
    }

    this.clearCrossWindowPaneDragPreview();
    this.controller.endPaneDrag(commit);
  }

  startTabDrag(tabId: string): void {
    if (this.disposed || !tabId) return;
    mainWindowRegistry.startTabDrag(this.windowId, tabId);
  }

  endTabDrag(tabId: string, screenX: number, screenY: number, droppedOutside: boolean): void {
    const active = mainWindowRegistry.getActiveTabDrag();
    mainWindowRegistry.clearTabDrag(tabId);
    if (this.disposed || !tabId) return;
    // If already accepted by another window via `acceptCrossWindowTabDrop`, active was cleared.
    if (!active || active.sourceWindowId !== this.windowId || active.tabId !== tabId) return;

    let point: Point = { x: Math.round(screenX), y: Math.round(screenY) };
    try {
      const cursor = screen.getCursorScreenPoint();
      point = { x: Math.round(cursor.x), y: Math.round(cursor.y) };
    } catch {
      // use supplied screen coordinates in headless tests
    }

    // 1. Dropped onto another Tilde window in the SAME profile -> transfer tab into that window.
    const targetWin = mainWindowRegistry.findWindowAtScreenPoint(
      point,
      this.windowId,
      this.profileId,
    );
    if (targetWin && !targetWin.isDestroyed() && targetWin.profileId === this.profileId) {
      targetWin.acceptCrossWindowTabDrop(this.windowId, tabId);
      return;
    }

    // 2. Dropped outside the source window -> detach tab into a new window (when >1 tab).
    const outsideSource =
      droppedOutside && shouldDetachAtScreenPoint(point, this.getWindowBounds());
    if (outsideSource && this.controller.getSnapshot().tabs.length > 1) {
      this.detachTabToNewWindow(tabId, point);
    }
  }

  acceptCrossWindowTabDrop(
    sourceWindowId: number,
    tabId: string,
    beforeTabId?: string,
  ): boolean {
    if (this.disposed || sourceWindowId === this.windowId || !tabId) return false;
    const sourceWin = mainWindowRegistry.getWindowById(sourceWindowId);
    // Strict profile isolation boundary: never allow tab drops across different profiles.
    if (!sourceWin || sourceWin.isDestroyed() || sourceWin.profileId !== this.profileId) return false;
    const payload = sourceWin.controller.exportTabTransfer?.(tabId);
    if (!payload) return false;
    const importedId = this.controller.importTabTransfer?.(payload, {
      ...(beforeTabId !== undefined ? { beforeTabId } : {}),
    });
    if (!importedId) return false;
    mainWindowRegistry.clearTabDrag(tabId);
    const removed = sourceWin.controller.removeTabForTransfer?.(tabId);
    if (removed?.emptyWindow) {
      sourceWin.closeWindow();
    }
    if (this.shouldShow) {
      try {
        this.window.show();
        this.window.focus();
      } catch {
        // ignore
      }
    }
    const nextActivePane = this.controller.getSnapshot().activePaneId;
    if (nextActivePane) {
      this.paneViews.focusPaneView(nextActivePane);
    }
    return true;
  }

  detachTabToNewWindow(tabId: string, screenPoint?: Point): boolean {
    if (this.disposed || !tabId || !this.onDetachTabToNewWindow) return false;
    const payload = this.controller.exportTabTransfer?.(tabId);
    if (!payload) return false;
    const currentBounds = this.getWindowBounds();
    const dropPoint = screenPoint ?? {
      x: currentBounds.x + 80,
      y: currentBounds.y + 60,
    };
    const workArea = this.getDisplayWorkAreaForPoint(dropPoint);
    const nextBounds = computeDetachedWindowBounds(
      dropPoint,
      { width: currentBounds.width, height: currentBounds.height },
      workArea,
    );
    const removed = this.controller.removeTabForTransfer?.(tabId);
    this.onDetachTabToNewWindow(payload, nextBounds, this);
    if (removed?.emptyWindow) {
      this.closeWindow();
    }
    return true;
  }

  detachPaneToNewWindow(paneId: string, screenPoint?: Point): boolean {
    if (this.disposed || !paneId || !this.onDetachPaneToNewWindow) return false;
    const payload = this.controller.exportPaneTransfer?.(paneId);
    if (!payload) return false;
    const currentBounds = this.getWindowBounds();
    const dropPoint = screenPoint ?? {
      x: currentBounds.x + 80,
      y: currentBounds.y + 60,
    };
    const workArea = this.getDisplayWorkAreaForPoint(dropPoint);
    const nextBounds = computeDetachedWindowBounds(
      dropPoint,
      { width: currentBounds.width, height: currentBounds.height },
      workArea,
    );
    const removed = this.controller.removePaneForTransfer?.(paneId);
    this.onDetachPaneToNewWindow(payload, nextBounds, this);
    if (removed?.emptyWindow) {
      this.closeWindow();
    }
    return true;
  }

  private getDisplayWorkAreaForPoint(point: Point): Rect | null {
    try {
      const display = screen.getDisplayNearestPoint(point);
      const wa = display.workArea;
      return { x: wa.x, y: wa.y, width: wa.width, height: wa.height };
    } catch {
      return null;
    }
  }

  // ----------------------------------------- two-finger trackpad swipe flow

  getSwipeGestureState(): SwipeGestureSnapshot | null {
    return this.swipeIndicator.getState();
  }

  handlePaneSwipeGesture(
    paneId: string,
    payload: { phase?: unknown; direction?: unknown; progress?: unknown; ready?: unknown },
  ): void {
    if (this.disposed || this.htmlFullScreenPaneId) return;
    const direction: SwipeGestureDirection | null =
      payload.direction === 'back' || payload.direction === 'forward' ? payload.direction : null;
    if (!direction) return;
    const phase = asOptionalString(payload.phase);
    const paneRect = this.getPaneContentRect(paneId);

    if (phase === 'update') {
      if (!paneRect) return;
      const caps = this.paneViews.getNavigationCapabilities(paneId);
      if (direction === 'back' && !caps.canGoBack) return;
      if (direction === 'forward' && !caps.canGoForward) return;
      const progress = Math.max(0, Math.min(1.25, asFiniteNumber(payload.progress, 0)));
      const ready = payload.ready === true || progress >= 1;
      this.swipeIndicator.show(
        {
          paneId,
          direction,
          progress,
          ready,
          phase: 'active',
        },
        paneRect,
      );
      this.reconcileViewStack(this.getPresentedSnapshot());
      return;
    }

    if (phase === 'commit') {
      const caps = this.paneViews.getNavigationCapabilities(paneId);
      const canNav = direction === 'back' ? caps.canGoBack : caps.canGoForward;
      if (canNav) {
        if (direction === 'back') this.paneViews.goBack(paneId);
        else this.paneViews.goForward(paneId);
        this.swipeIndicator.finish('committing', paneRect ?? undefined);
      } else {
        this.swipeIndicator.finish('cancelling', paneRect ?? undefined);
      }
      return;
    }

    if (phase === 'cancel') {
      this.swipeIndicator.finish('cancelling', paneRect ?? undefined);
    }
  }

  private triggerDiscreteHistorySwipe(direction: SwipeGestureDirection): void {
    if (this.disposed || this.htmlFullScreenPaneId) return;
    const snap = this.getPresentedSnapshot();
    let targetPaneId: string | null = null;
    try {
      const cursor = screen.getCursorScreenPoint();
      const content = this.getContentBounds();
      const localPoint: Point = {
        x: Math.round(cursor.x - content.x),
        y: Math.round(cursor.y - content.y),
      };
      targetPaneId = this.paneViews.getPaneIdAtPoint(localPoint, snap);
    } catch {
      targetPaneId = null;
    }
    const paneId = targetPaneId || snap.activePaneId;
    if (!paneId) return;
    const caps = this.paneViews.getNavigationCapabilities(paneId);
    const canNav = direction === 'back' ? caps.canGoBack : caps.canGoForward;
    if (!canNav) return;

    const paneRect = this.getPaneContentRect(paneId);
    if (paneRect) {
      this.swipeIndicator.show(
        {
          paneId,
          direction,
          progress: 1,
          ready: true,
          phase: 'active',
        },
        paneRect,
      );
      this.reconcileViewStack(snap);
    }
    if (direction === 'back') this.paneViews.goBack(paneId);
    else this.paneViews.goForward(paneId);
    this.swipeIndicator.finish('committing', paneRect ?? undefined);
  }

  private getPaneContentRect(paneId: string): Rect | null {
    const applied = this.paneViews.getAppliedBounds(paneId);
    if (applied) return applied;
    const snap = this.getPresentedSnapshot();
    const pane =
      snap.panes.find((candidate) => candidate.id === paneId) ??
      (snap.floatingPanes ?? []).find((candidate) => candidate.id === paneId);
    return pane ? pane.contentRect : null;
  }

  // --------------------------------------------------- link drag & click flow

  private getTabBarRect(snapshot: WorkspaceSnapshot): Rect | null {
    if (snapshot.tabBarMode === 'top' && snapshot.topBarRect.width > 0 && snapshot.topBarRect.height > 0) {
      return snapshot.topBarRect;
    }
    if (snapshot.tabBarMode === 'side' && snapshot.sidebarRect.width > 0 && snapshot.sidebarRect.height > 0) {
      return snapshot.sidebarRect;
    }
    return null;
  }

  private paneClientToWindowPoint(paneId: string, clientX: number, clientY: number): Point {
    const applied = this.paneViews.getAppliedBounds(paneId);
    if (applied) {
      return { x: Math.round(applied.x + clientX), y: Math.round(applied.y + clientY) };
    }
    const snap = this.controller.getSnapshot();
    const pane =
      snap.panes.find((p) => p.id === paneId) ??
      (snap.floatingPanes ?? []).find((p) => p.id === paneId);
    if (pane) {
      return {
        x: Math.round(pane.contentRect.x + clientX),
        y: Math.round(pane.contentRect.y + clientY),
      };
    }
    return { x: Math.round(clientX), y: Math.round(clientY) };
  }

  private paneClientRectToWindowRect(paneId: string, rect: Rect): Rect {
    const origin = this.paneClientToWindowPoint(paneId, rect.x, rect.y);
    return {
      x: origin.x,
      y: origin.y,
      width: Math.max(0, Math.round(rect.width)),
      height: Math.max(0, Math.round(rect.height)),
    };
  }

  private clearArmedLinkDrag(): void {
    this.armedLinkDrag = null;
    if (this.linkDragPollTimer) {
      clearInterval(this.linkDragPollTimer);
      this.linkDragPollTimer = null;
    }
  }

  private clearPendingLinkDragEnd(): void {
    if (this.pendingLinkDragEndTimer) {
      clearTimeout(this.pendingLinkDragEndTimer);
      this.pendingLinkDragEndTimer = null;
    }
  }

  private isCursorInsideWindow(): boolean {
    if (this.disposed || this.window.isDestroyed()) return false;
    try {
      const cursor = screen.getCursorScreenPoint();
      const bounds = this.window.getContentBounds();
      return (
        cursor.x >= bounds.x &&
        cursor.x <= bounds.x + bounds.width &&
        cursor.y >= bounds.y &&
        cursor.y <= bounds.y + bounds.height
      );
    } catch {
      return true;
    }
  }

  recordOverlayLinkDragUpdate(pointerX: number, pointerY: number, altPressed: boolean): void {
    this.lastOverlayLinkDragAt = Date.now();
    this.controller.updateLinkDrag(pointerX, pointerY, altPressed);
  }

  handleEndLinkDrag(commit: boolean, payload?: LinkDropPayload): void {
    this.clearArmedLinkDrag();
    this.clearPendingLinkDragEnd();
    if (!commit) {
      this.linkDragCanceledByEscape = true;
    }
    const changed = this.controller.endLinkDrag(commit, payload);
    if (commit && changed) {
      const activePaneId = this.controller.getSnapshot().activePaneId;
      if (activePaneId) this.paneViews.focusPaneView(activePaneId);
    }
  }

  private startLinkDragPolling(): void {
    if (this.linkDragPollTimer) return;
    this.linkDragPollTimer = setInterval(() => {
      if (this.disposed || !this.armedLinkDrag || this.window.isDestroyed()) {
        this.clearArmedLinkDrag();
        return;
      }
      let cursor: Point;
      try {
        cursor = screen.getCursorScreenPoint();
      } catch {
        return;
      }
      const initial = this.armedLinkDrag.initialScreenCursor;
      if (initial && cursor.x === initial.x && cursor.y === initial.y) {
        return;
      }
      this.armedLinkDrag.initialScreenCursor = null;
      const bounds = this.window.getContentBounds();
      const pointer: Point = {
        x: Math.round(cursor.x - bounds.x),
        y: Math.round(cursor.y - bounds.y),
      };
      this.armedLinkDrag.lastPointer = pointer;
      this.maybeActivateArmedLinkDrag(pointer, this.armedLinkDrag.altPressed);
    }, 24);
    if (typeof this.linkDragPollTimer.unref === 'function') {
      this.linkDragPollTimer.unref();
    }
  }

  private maybeActivateArmedLinkDrag(pointer: Point, altPressed: boolean): boolean {
    const armed = this.armedLinkDrag;
    if (!armed) return false;
    const snapshot = this.controller.getSnapshot();
    const sourcePane =
      snapshot.panes.find((pane) => pane.id === armed.sourcePaneId) ??
      (snapshot.floatingPanes ?? []).find((pane) => pane.id === armed.sourcePaneId) ??
      null;
    const shouldWake = shouldActivateLinkDragOverlay({
      pointer,
      sourcePaneRect: sourcePane ? sourcePane.rect : null,
      tabBarRect: this.getTabBarRect(snapshot),
      workspaceRect: snapshot.workspaceRect,
      altPressed,
    });
    if (!shouldWake) return false;

    this.clearArmedLinkDrag();
    this.controller.beginLinkDrag({
      url: armed.url,
      title: armed.title,
      sourcePaneId: armed.sourcePaneId,
      isExternal: false,
      pointerX: pointer.x,
      pointerY: pointer.y,
      altPressed,
    });
    return true;
  }

  handlePaneLinkDragStart(
    paneId: string,
    payload: { url?: unknown; title?: unknown; clientX?: unknown; clientY?: unknown; altKey?: unknown },
  ): void {
    if (this.disposed) return;
    const url = sanitizeHttpUrl(payload.url);
    if (!url) return;
    const title = linkTitleFallback(url, asOptionalString(payload.title));
    const pointer = this.paneClientToWindowPoint(
      paneId,
      asFiniteNumber(payload.clientX, 0),
      asFiniteNumber(payload.clientY, 0),
    );
    const altPressed = payload.altKey === true;
    this.linkDragCanceledByEscape = false;
    this.altKeyHeldFromKeyboard = altPressed ? true : null;
    this.lastOverlayLinkDragAt = 0;
    this.clearPendingLinkDragEnd();
    let initialScreenCursor: Point | null = null;
    try {
      initialScreenCursor = screen.getCursorScreenPoint();
    } catch {
      initialScreenCursor = null;
    }
    this.clearArmedLinkDrag();
    this.armedLinkDrag = {
      sourcePaneId: paneId,
      url,
      title,
      altPressed,
      lastPointer: pointer,
      initialScreenCursor,
    };
    if (!this.maybeActivateArmedLinkDrag(pointer, altPressed)) {
      this.startLinkDragPolling();
    }
  }

  handlePaneLinkDragMove(
    paneId: string,
    payload: { clientX?: unknown; clientY?: unknown; altKey?: unknown; source?: unknown },
  ): void {
    if (this.disposed) return;
    const source = asOptionalString(payload.source);
    const pointer = this.paneClientToWindowPoint(
      paneId,
      asFiniteNumber(payload.clientX, 0),
      asFiniteNumber(payload.clientY, 0),
    );
    // On macOS Chromium, `drag` events on the source element may lag or report
    // stale `altKey: false` while `before-input-event` knows Option is held.
    const altPressed =
      payload.altKey === true
        ? true
        : source === 'drag' && this.altKeyHeldFromKeyboard === true
          ? true
          : false;
    const activeDrag = this.controller.getDragState();
    if (activeDrag?.active && activeDrag.dragKind === 'link') {
      // When the overlay window is actively receiving native `dragover` frames,
      // ignore redundant source-pane `drag` frames so coordinates and modifier
      // state never fight across processes.
      if (source === 'drag' && Date.now() - this.lastOverlayLinkDragAt < 120) {
        return;
      }
      this.controller.updateLinkDrag(pointer.x, pointer.y, altPressed);
      return;
    }
    if (!this.armedLinkDrag || this.armedLinkDrag.sourcePaneId !== paneId) return;
    this.armedLinkDrag.lastPointer = pointer;
    this.armedLinkDrag.altPressed = altPressed;
    this.maybeActivateArmedLinkDrag(pointer, altPressed);
  }

  handlePaneLinkDragDrop(
    paneId: string,
    payload: {
      uriList?: unknown;
      plainText?: unknown;
      clientX?: unknown;
      clientY?: unknown;
      altKey?: unknown;
    },
  ): void {
    if (this.disposed) return;
    this.clearArmedLinkDrag();
    this.clearPendingLinkDragEnd();
    const activeDrag = this.controller.getDragState();
    if (!activeDrag?.active || activeDrag.dragKind !== 'link') return;
    const rawX = asFiniteNumber(payload.clientX, 0);
    const rawY = asFiniteNumber(payload.clientY, 0);
    const pointer =
      rawX === 0 && rawY === 0
        ? activeDrag.pointer
        : this.paneClientToWindowPoint(paneId, rawX, rawY);
    const altPressed =
      payload.altKey === true ||
      Boolean(activeDrag.altPressed) ||
      this.altKeyHeldFromKeyboard === true;
    const changed = this.controller.endLinkDrag(true, {
      uriList: asOptionalString(payload.uriList),
      plainText: asOptionalString(payload.plainText),
      pointerX: pointer.x,
      pointerY: pointer.y,
      altPressed,
    });
    if (changed) {
      const activePaneId = this.controller.getSnapshot().activePaneId;
      if (activePaneId) this.paneViews.focusPaneView(activePaneId);
    }
  }

  handlePaneLinkDragEnd(
    paneId: string,
    payload: { dropEffect?: unknown; canceled?: unknown; altKey?: unknown } = {},
  ): void {
    if (this.armedLinkDrag && this.armedLinkDrag.sourcePaneId === paneId) {
      this.clearArmedLinkDrag();
    }
    if (payload.canceled === true) {
      this.linkDragCanceledByEscape = true;
      this.clearPendingLinkDragEnd();
      const activeDrag = this.controller.getDragState();
      if (activeDrag?.active && activeDrag.dragKind === 'link' && activeDrag.sourcePaneId === paneId) {
        this.controller.cancelLinkDrag();
      }
      return;
    }
    const activeDrag = this.controller.getDragState();
    if (activeDrag?.active && activeDrag.dragKind === 'link' && activeDrag.sourcePaneId === paneId) {
      const dropEffect = asOptionalString(payload.dropEffect) ?? 'none';
      // Defer cleanup briefly so an in-flight `drop` IPC from the separate
      // overlay/pane/shell renderer process always commits before `dragend`
      // cleans up. Also handles mid-drag macOS `⌥`-to-float releases where the
      // preview rect was already shown but AppKit did not dispatch `drop` to
      // the newly shown child overlay window.
      this.clearPendingLinkDragEnd();
      this.pendingLinkDragEndTimer = setTimeout(() => {
        this.pendingLinkDragEndTimer = null;
        if (this.disposed) return;
        const current = this.controller.getDragState();
        if (!current?.active || current.dragKind !== 'link' || current.sourcePaneId !== paneId) {
          return;
        }
        const shouldCommitFallback =
          !this.linkDragCanceledByEscape &&
          current.activeDrop !== null &&
          (current.activeDrop.kind === 'float-detach' || dropEffect !== 'none') &&
          this.isCursorInsideWindow();
        if (shouldCommitFallback) {
          const changed = this.controller.endLinkDrag(true, {
            pointerX: current.pointer.x,
            pointerY: current.pointer.y,
            altPressed:
              Boolean(current.altPressed) ||
              payload.altKey === true ||
              this.altKeyHeldFromKeyboard === true,
          });
          if (changed) {
            const activePaneId = this.controller.getSnapshot().activePaneId;
            if (activePaneId) this.paneViews.focusPaneView(activePaneId);
          }
        } else {
          this.controller.cancelLinkDrag();
        }
      }, 75);
      if (typeof this.pendingLinkDragEndTimer.unref === 'function') {
        this.pendingLinkDragEndTimer.unref();
      }
    }
  }

  handlePaneExternalDragEnter(
    paneId: string,
    payload: { clientX?: unknown; clientY?: unknown; altKey?: unknown },
  ): void {
    if (this.disposed) return;
    const pointer = this.paneClientToWindowPoint(
      paneId,
      asFiniteNumber(payload.clientX, 0),
      asFiniteNumber(payload.clientY, 0),
    );
    const altPressed = payload.altKey === true;
    const activeDrag = this.controller.getDragState();
    if (activeDrag?.active && activeDrag.dragKind === 'link') {
      this.controller.updateLinkDrag(pointer.x, pointer.y, altPressed);
      return;
    }
    this.clearArmedLinkDrag();
    this.controller.beginLinkDrag({
      isExternal: true,
      sourcePaneId: null,
      pointerX: pointer.x,
      pointerY: pointer.y,
      altPressed,
    });
  }

  handlePaneLinkClick(
    paneId: string,
    payload: { url?: unknown; title?: unknown; mode?: unknown },
  ): void {
    if (this.disposed) return;
    const url = sanitizeHttpUrl(payload.url);
    if (!url) return;
    const title = linkTitleFallback(url, asOptionalString(payload.title));
    if (payload.mode === 'floating') {
      const newPaneId = this.controller.createFloatingPane(url, undefined, title);
      if (newPaneId) this.paneViews.focusPaneView(newPaneId);
      return;
    }
    const newPaneId = this.controller.splitPane(paneId, 'right', url);
    if (newPaneId) {
      this.controller.updatePaneMetadata(newPaneId, { title });
      this.paneViews.focusPaneView(newPaneId);
    }
  }

  /**
   * Handles capture-phase `pointerdown` / `mousedown` notifications from live
   * web pane preloads so clicking anywhere inside a pane reliably updates
   * `activePaneId` AND transfers native focus even when Electron's
   * `wc.on('focus')` does not fire (e.g. newly opened pages, about:blank, or
   * stale Chromium focus state).
   */
  handlePanePointerDown(paneId: string): void {
    if (this.disposed) return;
    if (
      this.dragActive ||
      this.commandBar.isOpen() ||
      this.settingsOverlay.isOpen() ||
      this.extensionsManagerState?.open
    ) {
      return;
    }
    this.paneViews.recordUserInteraction(paneId);
    if (this.topPopoverState.kind !== 'none') {
      this.closeTopPopover();
    }
    const snapshot = this.controller.getSnapshot();
    const isVisiblePane =
      snapshot.panes.some((pane) => pane.id === paneId) ||
      (snapshot.floatingPanes ?? []).some((pane) => pane.id === paneId);
    if (!isVisiblePane) return;

    const needsActiveSwitch = snapshot.activePaneId !== paneId;
    if (needsActiveSwitch) {
      this.controller.focusPane(paneId);
    }
    if (!this.armedLinkDrag && (needsActiveSwitch || !this.paneViews.isPaneFocused(paneId))) {
      this.paneViews.focusPaneView(paneId, { allowUnfocusedWindow: true });
    }
  }

  handleShellStartLinkDrag(payload: LinkDragStartPayload): void {
    if (this.disposed) return;
    const activeDrag = this.controller.getDragState();
    if (activeDrag?.active && activeDrag.dragKind === 'link') {
      this.controller.updateLinkDrag(payload.pointerX, payload.pointerY, payload.altPressed);
      return;
    }
    this.clearArmedLinkDrag();
    this.controller.beginLinkDrag({
      url: payload.url,
      uriList: payload.uriList,
      plainText: payload.plainText,
      title: payload.title,
      sourcePaneId: null,
      isExternal: payload.isExternal !== false,
      pointerX: payload.pointerX,
      pointerY: payload.pointerY,
      altPressed: payload.altPressed === true,
    });
  }

  // -------------------------------------------------------------- command bar

  openCommandBar(initialQuery?: string, commandsOnly = false): void {
    if (this.disposed || this.htmlFullScreenPaneId) return;
    this.paneViews.clearPendingFocus();
    this.setHoveredLinkUrl(null);
    if (this.controller.getDragState()?.active) {
      this.controller.cancelPaneDrag();
    }
    const workspace = this.getPresentedSnapshot();
    this.commandBar.open(workspace, this.getRecentHistory(), {
      initialQuery,
      commandsOnly,
      bookmarks: this.getBookmarks(),
    });
    this.reconcileViewStack(this.getPresentedSnapshot());
  }

  closeCommandBar(options?: { immediate?: boolean; restoreFocus?: boolean }): void {
    if (this.disposed) return;
    this.commandBar.close(options);
  }

  toggleCommandBar(initialQuery?: string): void {
    if (this.commandBar.isOpen()) {
      this.closeCommandBar();
    } else {
      this.openCommandBar(initialQuery);
    }
  }

  getCommandBarSnapshot(): CommandBarSnapshot {
    return this.commandBar.getState(
      this.getPresentedSnapshot(),
      this.getRecentHistory(),
      this.getBookmarks(),
    );
  }

  isCommandBarSender(sender: WebContents): boolean {
    return this.commandBar.isSender(sender);
  }

  executeCommand(request: CommandExecutionRequest): void {
    if (this.disposed || !request || typeof request !== 'object') return;
    const target = request.target ?? 'current';
    const snapshot = this.controller.getSnapshot();
    const activeId = snapshot.activePaneId;

    // Close immediately on execute so focus/scroll lands on the resulting surface without delay.
    this.commandBar.close({ immediate: true, restoreFocus: false });

    if (request.kind === 'pane' && request.paneId) {
      if (target === 'floating') {
        this.controller.floatPane(request.paneId);
      } else if (
        target === 'split' &&
        (snapshot.floatingPanes ?? []).some((pane) => pane.id === request.paneId)
      ) {
        this.controller.dockFloatingPane(request.paneId);
      } else {
        this.controller.focusPane(request.paneId);
      }
      this.paneViews.focusPaneView(request.paneId);
      return;
    }

    if (request.kind === 'tab' && request.tabId) {
      this.controller.selectTab(request.tabId);
      const nextActive = this.controller.getSnapshot().activePaneId;
      if (nextActive) this.paneViews.focusPaneView(nextActive);
      return;
    }

    if ((request.kind === 'navigate' || request.kind === 'search') && request.input) {
      const trimmed = request.input.trim();
      if (!trimmed) return;
      const searchOpts = this.getSearchUrlOptions();
      const resolvedUrl =
        request.kind === 'search'
          ? searchUrl(trimmed, searchOpts)
          : normalizeAddressInput(trimmed, searchOpts);

      if (target === 'floating') {
        const newPaneId = this.controller.createFloatingPane(resolvedUrl);
        if (newPaneId) this.paneViews.focusPaneView(newPaneId);
        return;
      }

      if (target === 'split') {
        const tiledTarget =
          snapshot.panes.find((pane) => pane.id === activeId)?.id ?? snapshot.panes[0]?.id;
        if (tiledTarget) {
          const newPaneId = this.controller.splitPane(tiledTarget, 'right', resolvedUrl);
          if (newPaneId) this.paneViews.focusPaneView(newPaneId);
          return;
        }
      }

      if (activeId) {
        this.controller.navigatePane(activeId, resolvedUrl);
        this.paneViews.focusPaneView(activeId);
      } else {
        this.controller.createTab({ url: resolvedUrl });
        const nextActive = this.controller.getSnapshot().activePaneId;
        if (nextActive) this.paneViews.focusPaneView(nextActive);
      }
      return;
    }

    if (request.kind === 'action' && request.actionId) {
      const result = executeCommandBarAction(request.actionId, {
        toggleTabBar: () => this.toggleTabBar(),
        toggleTabBarOrientation: () => this.toggleTabBarOrientation(),
        togglePaneHeaderAutoHide: () => this.togglePaneHeaderAutoHide(),
        floatActivePane: () => {
          if (activeId) this.controller.floatPane(activeId);
        },
        dockActivePane: () => {
          if (activeId) this.controller.dockFloatingPane(activeId);
        },
        splitRight: () => this.splitActivePane('right'),
        splitDown: () => this.splitActivePane('bottom'),
        newTab: () => this.createTab(),
        newWindow: () => this.requestNewWindow(),
        closeWindow: () => this.closeWindow(),
        focusUrl: () => this.focusActiveUrlBar(),
        reloadPane: () => this.reloadActivePane(),
        hardReloadPane: () => this.hardReloadActivePane(),
        devToolsCompanionSplit: () => this.toggleDevToolsActivePane('companion-split'),
        devToolsDetached: () => this.openDevTools(activeId, 'detached'),
        toggleBookmark: () => this.toggleBookmark(),
        reopenClosed: () => this.reopenLastClosed(),
        closePane: () => this.closeActivePaneOrTab(),
        openSettings: (section) => this.openSettings(section ?? 'general'),
        clearCurrentSiteData: () => {
          void this.clearCurrentSiteData(activeId || undefined);
        },
        clearBrowsingData: () => this.openSettings('privacy'),
        toggleZoomPane: () => this.toggleZoomPane(activeId || undefined),
        equalizeSplits: () => this.equalizeSplits(),
        rotateSplit: () => this.rotateSplit(activeId || undefined),
        swapPane: (direction) => this.swapPane(direction, activeId || undefined),
        duplicatePane: () => {
          this.duplicatePane(activeId || undefined);
        },
        duplicateTab: () => {
          this.duplicateTab(snapshot.activeTabId || undefined);
        },
        renameTab: () => {
          this.beginRenameActiveTab();
        },
        togglePinTab: () => this.togglePinActiveTab(),
        printPane: () => {
          void this.printPane(activeId || undefined);
        },
        viewSource: () => {
          this.viewPaneSource(activeId || undefined);
        },
        copyUrl: () => {
          this.copyPaneUrl(activeId || undefined);
        },
        sleepPane: () => {
          this.sleepPane(activeId || undefined);
        },
        wakePane: () => {
          this.wakePane(activeId || undefined);
        },
        sleepInactivePanes: () => {
          this.sleepInactivePanesNow();
        },
        switchProfile: () => {
          const targetProfileId = request.input?.trim();
          if (targetProfileId && profileIpcHandlers) {
            void Promise.resolve(profileIpcHandlers.switchProfile(targetProfileId)).catch((error) => {
              this.log(`command switch-profile failed: ${String(error)}`);
            });
          } else {
            this.openSettings('profiles');
          }
        },
        newProfileWindow: () => {
          const targetProfileId = request.input?.trim() || this.profileId;
          if (profileIpcHandlers) {
            void Promise.resolve(profileIpcHandlers.openProfileWindow(targetProfileId)).catch((error) => {
              this.log(`command new-profile-window failed: ${String(error)}`);
            });
          } else {
            this.requestNewWindow();
          }
        },
        manageProfiles: () => {
          this.openSettings('profiles');
        },
        checkForUpdates: () => {
          this.openSettings('about');
          const check =
            this.updateCallbacks?.checkForUpdates ??
            (updateIpcHandlers ? () => updateIpcHandlers!.checkForUpdates() : undefined);
          if (check) {
            void Promise.resolve(check()).catch((error) => {
              this.log(`command check-for-updates failed: ${String(error)}`);
            });
          }
        },
        installUpdate: () => {
          const install =
            this.updateCallbacks?.quitAndInstallUpdate ??
            (updateIpcHandlers ? () => updateIpcHandlers!.quitAndInstallUpdate() : undefined);
          if (install) {
            void Promise.resolve(install()).catch((error) => {
              this.log(`command install-update failed: ${String(error)}`);
            });
          }
        },
        openPasswordsSettings: () => {
          this.openSettings('passwords');
        },
        generatePassword: () => {
          this.generateAndCopyPassword();
        },
        translatePage: () => {
          if (!activeId) return;
          void this.translatePane(activeId).catch((error) => {
            this.log(`command translate-page failed: ${String(error)}`);
          });
        },
        toggleBilingualTranslation: () => {
          if (!activeId) return;
          void this.toggleBilingualTranslation(activeId).catch((error) => {
            this.log(`command toggle-bilingual-translation failed: ${String(error)}`);
          });
        },
        showOriginalPage: () => {
          if (!activeId) return;
          this.revertPaneTranslation(activeId);
        },
      });
      if (result.restoreFocus) {
        const nextActive = this.controller.getSnapshot().activePaneId;
        if (nextActive) this.paneViews.focusPaneView(nextActive);
      }
    }
  }

  // ----------------------------------------------------------------- internals

  private seedInitialHistory(): void {
    const snap = this.controller.getSnapshot();
    for (const pane of [...snap.panes, ...(snap.floatingPanes ?? [])]) {
      this.upsertHistoryEntry(pane.url, pane.title, pane.faviconUrl);
    }
  }

  private recordPaneHistory(paneId: string): void {
    const snap = this.controller.getSnapshot();
    const pane =
      snap.panes.find((candidate) => candidate.id === paneId) ??
      (snap.floatingPanes ?? []).find((candidate) => candidate.id === paneId);
    if (!pane) return;
    this.upsertHistoryEntry(pane.url, pane.title, pane.faviconUrl);
  }

  private upsertHistoryEntry(url: string, title: string, faviconUrl?: string): void {
    if (!url || !isWebUrl(url)) return;
    const cleanTitle = title.trim() || url;
    const existingIdx = this.history.findIndex((entry) => entry.url === url);
    if (existingIdx !== -1) {
      const existing = this.history[existingIdx]!;
      const updated: CommandHistoryEntry = {
        url,
        title: cleanTitle,
        ...(faviconUrl ?? existing.faviconUrl ? { faviconUrl: faviconUrl ?? existing.faviconUrl } : {}),
      };
      this.history = [
        updated,
        ...this.history.slice(0, existingIdx),
        ...this.history.slice(existingIdx + 1),
      ];
      return;
    }
    const entry: CommandHistoryEntry = {
      url,
      title: cleanTitle,
      ...(faviconUrl ? { faviconUrl } : {}),
    };
    this.history = [entry, ...this.history].slice(0, MainWindow.MAX_COMMAND_HISTORY);
  }

  private handlePaneNavigationEvent(event: {
    paneId: string;
    type: 'navigate' | 'title' | 'favicon';
    url: string;
    title?: string;
    faviconUrl?: string;
  }): void {
    if (!event.url || !isWebUrl(event.url)) return;
    if (event.type === 'navigate' && this.permissionManager) {
      this.permissionManager.cancelForPane(event.paneId, { keepOrigin: event.url });
    }
    if (this.browsingStore) {
      if (event.type === 'navigate') {
        this.browsingStore.recordVisit({
          url: event.url,
          title: event.title,
          faviconUrl: event.faviconUrl,
        });
      } else if (event.type === 'title') {
        const updated = this.browsingStore.updateHistoryMetadata(event.url, {
          title: event.title,
        });
        if (!updated) {
          this.browsingStore.recordVisit({ url: event.url, title: event.title });
        }
      } else if (event.type === 'favicon') {
        this.browsingStore.updateHistoryMetadata(event.url, {
          faviconUrl: event.faviconUrl,
        });
      }
    }
    this.upsertHistoryEntry(event.url, event.title ?? hostnameOf(event.url) ?? event.url, event.faviconUrl);
  }

  private handleFoundInPage(
    paneId: string,
    result: { activeMatchOrdinal: number; matches: number },
  ): void {
    if (!this.findState || !this.findState.open || this.findState.paneId !== paneId) return;
    this.findState = {
      ...this.findState,
      activeMatchOrdinal: result.activeMatchOrdinal,
      totalMatches: result.matches,
    };
    this.refresh(false);
  }

  private getRecentHistory(): CommandHistoryEntry[] {
    if (this.browsingStore) {
      return this.browsingStore
        .getHistory({ limit: MainWindow.MAX_COMMAND_HISTORY })
        .map((entry) => ({
          url: entry.url,
          title: entry.title,
          ...(entry.faviconUrl ? { faviconUrl: entry.faviconUrl } : {}),
        }));
    }
    return this.history;
  }

  private getBookmarks(): BookmarkEntry[] {
    if (!this.browsingStore) return [];
    return this.browsingStore.listBookmarks().map((bm) => ({
      id: bm.id,
      url: bm.url,
      title: bm.title,
      ...(bm.faviconUrl ? { faviconUrl: bm.faviconUrl } : {}),
      ...(bm.folder ? { folder: bm.folder } : {}),
      createdAt: bm.createdAt,
    }));
  }

  private isUrlBookmarked(url: string): boolean {
    if (!this.browsingStore || !url || !isWebUrl(url)) return false;
    return this.browsingStore.isBookmarked(url);
  }

  private notifyWindowBounds(): void {
    if (!this.onWindowBoundsChange || this.disposed || this.window.isDestroyed()) return;
    this.onWindowBoundsChange(this.getWindowBounds());
  }

  private loadChromeUi(): void {
    const wc = this.chromeView.webContents;
    const devUrl = process.env.TILDE_UI_URL;
    if (devUrl) {
      this.log(`loading shell UI from TILDE_UI_URL: ${devUrl}`);
      void wc.loadURL(devUrl).catch((error: unknown) => this.log(`TILDE_UI_URL load failed: ${String(error)}`));
      return;
    }
    const uiDist = resolveUiEntryPath('index.html');
    if (uiDist) {
      this.log(`loading built shell UI: ${uiDist}`);
      void wc.loadFile(uiDist).catch((error: unknown) => this.log(`shell UI loadFile failed: ${String(error)}`));
      return;
    }
    this.log('packages/ui/dist/index.html not found; loading built-in fallback shell page');
    const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(FALLBACK_SHELL_HTML)}`;
    void wc.loadURL(dataUrl).catch((error: unknown) => this.log(`fallback shell load failed: ${String(error)}`));
  }

  private revealWindow(): void {
    if (!this.shouldShow || this.shown || this.disposed) return;
    this.shown = true;
    if (this.showFallbackTimer) {
      clearTimeout(this.showFallbackTimer);
      this.showFallbackTimer = null;
    }
    try {
      this.window.show();
      this.window.focus();
      const focused = this.isWindowFocused();
      this.header.setWindowActive(focused);
      this.passiveHud.setHostFocused(focused);
      const activePaneId = this.controller.getSnapshot().activePaneId;
      if (
        activePaneId &&
        !this.commandBar.isOpen() &&
        !this.settingsOverlay.isOpen() &&
        !this.extensionsManagerState?.open &&
        this.topPopoverState.kind === 'none'
      ) {
        this.paneViews.focusPaneView(activePaneId);
      }
    } catch (error) {
      this.log(`show failed: ${String(error)}`);
    }
  }

  private handleWindowMetrics(): void {
    if (this.disposed) return;
    const bounds = this.window.getContentBounds();
    const width = Math.max(0, bounds.width);
    const height = Math.max(0, bounds.height);
    const previous = this.chromeSize;
    if (!previous || previous.width !== width || previous.height !== height) {
      try {
        this.chromeView.setBounds({ x: 0, y: 0, width, height });
        this.chromeSize = { width, height };
      } catch (error) {
        this.log(`chrome view setBounds failed: ${String(error)}`);
      }
    }
    // The controller emits the new layout, which is presented once, unanimated.
    this.runInstantLayout(() => this.controller.setWindowSize({ width, height }));
    if (this.htmlFullScreenPaneId) {
      // Keep full-bleed HTML5 fullscreen bounds locked 1:1 with window content
      // bounds during and after macOS fullscreen transitions even if controller
      // size was unchanged.
      this.runInstantLayout(() => this.refresh(false));
    }
    this.commandBar.syncBounds();
    this.extensionsManagerOverlay.syncBounds();
    this.topPopoverOverlay.syncBounds();
    this.settingsOverlay.syncBounds();
    this.overlay.syncBounds();
    this.passiveHud.syncBounds();
    this.notifyWindowBounds();
  }

  private handleFullScreenChange(fullScreen: boolean): void {
    if (this.disposed) return;
    this.fullScreenState = applyNativeFullScreenChange(this.fullScreenState, fullScreen);
    // In macOS full screen, native traffic lights move into the auto-hiding menu bar.
    // Reset cached state so exiting full screen immediately restores Tilde's traffic-light visibility & origin.
    this.resetTrafficLightState();
    const effectiveFullScreen = this.isFullScreen || this.htmlFullScreenPaneId !== null;
    this.overlay.syncSpaceBehavior(effectiveFullScreen);
    this.passiveHud.syncSpaceBehavior(effectiveFullScreen);
    this.extensionPopup.syncSpaceBehavior(effectiveFullScreen);
    if (!effectiveFullScreen) {
      this.syncTrafficLightPosition(this.controller.getSnapshot().tabBarMode);
    }
    this.handleWindowMetrics();
    this.refresh(false);
  }

  private handlePaneHtmlFullScreenChange(paneId: string, entering: boolean): void {
    if (this.disposed) return;
    const snapshot = this.controller.getSnapshot();
    if (entering) {
      const paneVisible =
        snapshot.panes.some((pane) => pane.id === paneId) ||
        (snapshot.floatingPanes ?? []).some((pane) => pane.id === paneId);
      if (!paneVisible) return;
      this.fullScreenState = applyPaneHtmlFullScreenChange(
        this.fullScreenState,
        paneId,
        true,
        { activeTabId: snapshot.activeTabId },
      );
      this.suppressOverlaysForHtmlFullScreen();
      this.stopLayoutAnimation();
      this.resetTrafficLightState();
      this.overlay.syncSpaceBehavior(true);
      this.passiveHud.syncSpaceBehavior(true);
      this.extensionPopup.syncSpaceBehavior(true);
      this.runInstantLayout(() => {
        this.handleWindowMetrics();
        this.refresh(false);
      });
      this.paneViews.focusPaneView(paneId);
      return;
    }

    if (this.htmlFullScreenPaneId !== null && this.htmlFullScreenPaneId !== paneId) {
      return;
    }
    const wasActive = this.htmlFullScreenPaneId !== null;
    this.fullScreenState = applyPaneHtmlFullScreenChange(
      this.fullScreenState,
      paneId,
      false,
      { windowNativeFullScreen: this.readWindowNativeFullScreen() },
    );
    if (wasActive) {
      this.restoreAfterHtmlFullScreen();
    }
  }

  private handleWindowHtmlFullScreenChange(entering: boolean): void {
    if (this.disposed) return;
    if (entering) {
      this.resetTrafficLightState();
      this.overlay.syncSpaceBehavior(true);
      this.passiveHud.syncSpaceBehavior(true);
      this.extensionPopup.syncSpaceBehavior(true);
      this.stopLayoutAnimation();
      this.runInstantLayout(() => {
        this.handleWindowMetrics();
        this.refresh(false);
      });
      return;
    }

    this.fullScreenState = applyWindowHtmlFullScreenLeave(
      this.fullScreenState,
      this.readWindowNativeFullScreen(),
    );
    this.restoreAfterHtmlFullScreen();
  }

  private suppressOverlaysForHtmlFullScreen(): void {
    this.clearArmedLinkDrag();
    if (this.controller.getDragState()?.active) {
      this.controller.cancelPaneDrag();
    }
    if (this.commandBar.isOpen()) {
      this.commandBar.close({ immediate: true, restoreFocus: false });
    }
    if (this.extensionPopup.isOpen()) {
      this.extensionPopup.close({ restoreFocus: false });
    }
    if (this.extensionsManagerState?.open) {
      this.extensionsManagerState = null;
    }
    if (this.settingsOverlay.isOpen()) {
      this.settingsOverlay.close();
    }
    if (this.topPopoverState.kind !== 'none') {
      this.topPopoverState = { kind: 'none' };
    }
    this.hoveredLinkUrl = null;
    this.passiveHud.syncState({ hoveredLinkUrl: null, toasts: [], suppressed: true }, true);
    if (this.findState?.open) {
      this.paneViews.stopFindInPage(this.findState.paneId, true);
      this.findState = null;
    }
    this.swipeIndicator.hideImmediate();
  }

  private clearHtmlFullScreenAndExit(paneId: string): void {
    this.fullScreenState = applyPaneHtmlFullScreenChange(
      this.fullScreenState,
      paneId,
      false,
      { windowNativeFullScreen: this.readWindowNativeFullScreen() },
    );
    this.paneViews.exitHtmlFullScreen(paneId);
    this.stopLayoutAnimation();
    this.resetTrafficLightState();
    this.overlay.syncSpaceBehavior(this.isFullScreen);
    this.passiveHud.syncSpaceBehavior(this.isFullScreen);
    this.extensionPopup.syncSpaceBehavior(this.isFullScreen);
    if (!this.isFullScreen) {
      this.syncTrafficLightPosition(this.controller.getSnapshot().tabBarMode);
    }
  }

  private restoreAfterHtmlFullScreen(): void {
    this.stopLayoutAnimation();
    this.resetTrafficLightState();
    this.overlay.syncSpaceBehavior(this.isFullScreen);
    this.passiveHud.syncSpaceBehavior(this.isFullScreen);
    this.extensionPopup.syncSpaceBehavior(this.isFullScreen);
    if (!this.isFullScreen) {
      this.syncTrafficLightPosition(this.controller.getSnapshot().tabBarMode);
    }
    this.runInstantLayout(() => {
      this.handleWindowMetrics();
      this.refresh(false);
    });
  }

  private handleStateChange(snapshot: WorkspaceSnapshot): void {
    if (this.disposed) return;
    const nextTabCount = snapshot.tabs.length;
    const tabCountChanged =
      this.lastReportedTabCount !== -1 && nextTabCount !== this.lastReportedTabCount;
    this.lastReportedTabCount = nextTabCount;
    if (this.htmlFullScreenPaneId) {
      const visibleIds = new Set<string>([
        ...snapshot.panes.map((pane) => pane.id),
        ...(snapshot.floatingPanes ?? []).map((pane) => pane.id),
      ]);
      const reconciled = reconcileHtmlFullScreenWithWorkspace(
        this.fullScreenState,
        visibleIds,
        snapshot.activeTabId,
        this.readWindowNativeFullScreen(),
      );
      if (reconciled.clearedPaneId) {
        this.fullScreenState = reconciled.state;
        if (reconciled.needsExitHtmlFullScreen) {
          this.paneViews.exitHtmlFullScreen(reconciled.clearedPaneId);
        }
        this.stopLayoutAnimation();
        this.resetTrafficLightState();
        this.overlay.syncSpaceBehavior(this.isFullScreen);
        this.passiveHud.syncSpaceBehavior(this.isFullScreen);
        this.extensionPopup.syncSpaceBehavior(this.isFullScreen);
        if (!this.isFullScreen) {
          this.syncTrafficLightPosition(snapshot.tabBarMode);
        }
        const activeTab = snapshot.tabs.find((tab) => tab.id === snapshot.activeTabId);
        const title = activeTab?.title ? `${activeTab.title} — Tilde` : 'Tilde';
        if (title !== this.appliedTitle) {
          try {
            this.window.setTitle(title);
            this.appliedTitle = title;
          } catch {
            // ignore
          }
        }
        this.runInstantLayout(() => this.refresh(false));
        if (tabCountChanged) {
          this.onTabCountChange?.(this);
        }
        return;
      }
    }
    this.syncTrafficLightPosition(snapshot.tabBarMode);
    const activeTab = snapshot.tabs.find((tab) => tab.id === snapshot.activeTabId);
    const title = activeTab?.title ? `${activeTab.title} — Tilde` : 'Tilde';
    if (title !== this.appliedTitle) {
      try {
        this.window.setTitle(title);
        this.appliedTitle = title;
      } catch {
        // ignore
      }
    }
    this.refresh(true);
    if (tabCountChanged) {
      this.onTabCountChange?.(this);
    }
  }

  private sendState(snapshot: WorkspaceSnapshot): void {
    this.header.send(snapshot);
    this.floatingChrome.send(snapshot);
    this.settingsOverlay.pushState(snapshot);
    this.topPopoverOverlay.pushState(snapshot);
    this.commandBar.syncWorkspace(
      snapshot,
      this.getRecentHistory(),
      this.getBookmarks(),
    );
    const wc = this.chromeView.webContents;
    if (wc.isDestroyed()) return;
    try {
      wc.send(IPC_CHANNELS.shell.stateChanged, snapshot);
    } catch (error) {
      this.log(`state IPC send failed: ${String(error)}`);
    }
  }

  // ------------------------------------------- titlebar mode and presentation

  /** Floating pane titlebar shown above the page views while auto-hide is on. */
  readonly header: FloatingHeaderController;

  private static readonly LAYOUT_ANIMATION_MS = 130;
  private static readonly LAYOUT_FRAME_MS = 16;

  private readonly animateLayout: boolean;
  private paneHeaderAutoHide = true;
  private chromeSize: { width: number; height: number } | null = null;
  private appliedTitle: string | null = null;
  private trafficLightMode: TabBarMode | null = null;
  private trafficLightState: TrafficLightState = createTrafficLightState();
  /** The snapshot last sent to the renderers and applied to the native views. */
  private presented: WorkspaceSnapshot | null = null;
  private presentedRects = new Map<string, Rect>();
  private layoutSignature: string | null = null;
  private layoutAnimation: {
    from: Map<string, Rect>;
    startedAt: number;
    timer: NodeJS.Timeout;
  } | null = null;
  private instantDepth = 0;
  private instantUntil = 0;

  /** True when pane titlebars hide and float over the page, which fills the pane. */
  isPaneHeaderAutoHide(): boolean {
    return this.paneHeaderAutoHide && this.header.available;
  }

  setPaneHeaderAutoHide(enabled: boolean): void {
    if (enabled === this.paneHeaderAutoHide) return;
    const hadFocus = this.header.isFocused();
    this.paneHeaderAutoHide = enabled;
    this.controller.setPaneHeaderAutoHide(enabled);
    this.onPaneHeaderAutoHideChange?.(enabled);
    this.header.setEnabled(this.isPaneHeaderAutoHide());
    this.refresh(false);
    if (hadFocus && !this.header.isFocused()) {
      const activePaneId = this.controller.getSnapshot().activePaneId;
      if (activePaneId) this.paneViews.focusPaneView(activePaneId);
    }
  }

  /** ⇧⌘H: switches pane titlebars between auto-hide and pinned. */
  togglePaneHeaderAutoHide(): void {
    this.setPaneHeaderAutoHide(!this.paneHeaderAutoHide);
  }

  /** Keeps the floating titlebar open, for example while its URL field is edited. */
  holdPaneHeader(hold: boolean): void {
    this.header.setHold(hold);
  }

  isPaneHeaderSender(sender: WebContents): boolean {
    return this.header.isSender(sender);
  }

  isPaneHeaderFocused(): boolean {
    return this.header.isFocused();
  }

  isFloatingChromeSender(sender: WebContents): boolean {
    return this.floatingChrome.isSender(sender);
  }

  isFloatingChromeFocused(): boolean {
    return this.floatingChrome.isFocused();
  }

  getExtensionManager(): ExtensionManager | undefined {
    return this.extensionManager;
  }

  listExtensions(): ExtensionSnapshot[] {
    return this.extensionManager ? this.extensionManager.listExtensions() : [];
  }

  async pickAndLoadExtension(): Promise<ExtensionLoadResult> {
    if (!this.extensionManager) {
      return { canceled: false, error: 'Extension manager is not initialized' };
    }
    return this.extensionManager.pickAndLoadExtension(this.window);
  }

  async loadExtension(targetPath: string): Promise<ExtensionLoadResult> {
    if (!this.extensionManager) {
      return { canceled: false, error: 'Extension manager is not initialized' };
    }
    try {
      const extension = await this.extensionManager.loadExtension(targetPath);
      return { canceled: false, extension };
    } catch (error) {
      return {
        canceled: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async toggleExtensionEnabled(
    extensionId: string,
    enabled?: boolean,
  ): Promise<ExtensionSnapshot | null> {
    if (!this.extensionManager) return null;
    return this.extensionManager.toggleEnabled(extensionId, enabled);
  }

  toggleExtensionPinned(extensionId: string, pinned?: boolean): ExtensionSnapshot | null {
    if (!this.extensionManager) return null;
    return this.extensionManager.togglePinned(extensionId, pinned);
  }

  async reloadExtension(extensionId: string): Promise<ExtensionSnapshot | null> {
    if (!this.extensionManager) return null;
    return this.extensionManager.reloadExtension(extensionId);
  }

  removeExtension(extensionId: string): boolean {
    if (!this.extensionManager) return false;
    return this.extensionManager.removeExtension(extensionId);
  }

  private getExtensionActionStore(): ChromeActionStateStore | null {
    if (this.extensionActionStore) return this.extensionActionStore;
    if (this.extensionManager) return this.extensionManager.getActionStore();
    const ses = this.getBrowsingSession();
    return ses ? chromeExtensionBridgeRegistry.getActionStore(ses) : null;
  }

  private getDefaultExtensionToolbarAnchorRect(): Rect {
    const snapshot = this.controller.getSnapshot();
    const { width, height } = snapshot.windowSize;
    if (snapshot.tabBarMode === 'side') {
      const sidebarWidth = Math.max(120, Math.round(snapshot.sidebarWidth || LAYOUT.sidebarWidth));
      return {
        x: Math.max(12, Math.min(sidebarWidth - 40, 18)),
        y: Math.max(12, Math.round(height - 44)),
        width: 28,
        height: 28,
      };
    }
    return {
      x: Math.max(16, Math.round(width - 52)),
      y: 8,
      width: 28,
      height: 28,
    };
  }

  openExtensionPopup(extensionId: string, anchorRect?: Rect): Promise<boolean> {
    if (this.disposed || this.htmlFullScreenPaneId || !extensionId) return Promise.resolve(false);
    if (this.extensionsManagerState?.open) {
      this.closeExtensionsManager();
    }
    const activeTabInfo = this.getActiveChromeTabInfo();
    const activeTabId = activeTabInfo?.id;
    const ext = this.extensionManager?.getExtension(extensionId, activeTabId) ?? null;
    const actionStore = this.getExtensionActionStore();
    const actionEnabled = actionStore
      ? actionStore.isEnabled(ext?.id ?? extensionId, activeTabId)
      : true;
    const outcome = resolveExtensionToolbarClick({ extension: ext, actionEnabled });
    if (outcome === 'ignore') {
      return Promise.resolve(false);
    }
    if (outcome === 'dispatch-on-clicked') {
      const ses = this.getBrowsingSession();
      if (!ses || !ext) return Promise.resolve(false);
      chromeExtensionBridgeRegistry.dispatchActionClicked(ses, ext.id, activeTabInfo);
      return Promise.resolve(true);
    }
    return this.extensionPopup.open(
      ext!.id,
      anchorRect ?? this.getDefaultExtensionToolbarAnchorRect(),
    );
  }

  /** Programmatic `chrome.action.openPopup()` handler anchored near the toolbar. */
  openExtensionActionPopup(extensionId: string, anchorRect?: Rect): Promise<boolean> {
    if (this.disposed || this.htmlFullScreenPaneId || !extensionId) return Promise.resolve(false);
    const activeTabId = this.getActiveChromeTabId() ?? undefined;
    const ext = this.extensionManager?.getExtension(extensionId, activeTabId) ?? null;
    const actionStore = this.getExtensionActionStore();
    const actionEnabled = actionStore
      ? actionStore.isEnabled(ext?.id ?? extensionId, activeTabId)
      : true;
    if (!ext || !ext.enabled || !actionEnabled || !ext.defaultPopup || !ext.popupUrl) {
      return Promise.resolve(false);
    }
    if (this.extensionPopup.isOpen() && this.extensionPopup.getState()?.extensionId === ext.id) {
      return Promise.resolve(true);
    }
    if (this.extensionsManagerState?.open) {
      this.closeExtensionsManager();
    }
    return this.extensionPopup.open(
      ext.id,
      anchorRect ?? this.getDefaultExtensionToolbarAnchorRect(),
    );
  }

  closeExtensionPopup(restoreFocus = false): void {
    this.extensionPopup.close({ restoreFocus });
  }

  isExtensionsManagerSender(sender: WebContents): boolean {
    return this.extensionsManagerOverlay.isSender(sender);
  }

  toggleExtensionsManager(anchorRect?: Rect, placement: 'top' | 'side' = 'top'): void {
    if (this.disposed || this.htmlFullScreenPaneId) return;
    if (this.extensionsManagerState?.open) {
      this.closeExtensionsManager();
      return;
    }
    if (this.extensionPopup.isOpen()) {
      this.extensionPopup.close({ restoreFocus: false });
    }
    if (this.topPopoverState.kind !== 'none') {
      this.topPopoverState = { kind: 'none' };
    }
    this.extensionsManagerState = { open: true, anchorRect, placement };
    this.paneViews.clearPendingFocus();
    this.setHoveredLinkUrl(null);
    this.refresh(false);
    this.extensionsManagerOverlay.focus();
  }

  closeExtensionsManager(): void {
    if (!this.extensionsManagerState) return;
    this.extensionsManagerState = null;
    this.refresh(false);
  }

  /** Overrides Omaha CRX download options for deterministic offline tests. */
  setWebStoreDownloadOptions(options: WebStoreInjectableDownloadOptions | null): void {
    this.webStoreCoordinator.setDownloadOptions(options);
  }

  getPendingExtensionInstall(): WebStoreInstallPromptSnapshot | null {
    return this.pendingExtensionInstall;
  }

  installExtensionFromWebStore(
    input: string,
    options: StartShellWebStoreInstallOptions = {},
  ): Promise<WebStoreInstallResult> {
    return this.webStoreCoordinator.startShellInstall(input, options);
  }

  confirmWebStoreInstall(requestId: string): Promise<WebStoreInstallResult> {
    return this.webStoreCoordinator.confirmInstall(requestId);
  }

  cancelWebStoreInstall(requestId: string): boolean {
    return this.webStoreCoordinator.cancelInstall(requestId);
  }

  beginWebStoreApiInstall(input: BeginWebStoreApiInstallInput): Promise<string> {
    return this.webStoreCoordinator.beginWebStoreApiInstall(input);
  }

  completeWebStoreApiInstall(expectedId: string): Promise<WebStoreInstallResult> {
    return this.webStoreCoordinator.completeWebStoreApiInstall(expectedId);
  }

  broadcastWebStoreManagementEvent(event: ExtensionLifecycleEvent): number {
    if (this.disposed) return 0;
    return this.paneViews.broadcastWebStoreManagementEvent(
      toWebStoreManagementEventPayload(event),
    );
  }

  private resolveActiveProfileName(): string {
    const provided = this.getProfilesSnapshot?.();
    if (provided && provided.length > 0) {
      const match =
        provided.find((entry) => entry.id === this.profileId) ??
        provided.find((entry) => entry.isDefault) ??
        provided[0];
      if (match?.name?.trim()) {
        return match.name.trim();
      }
    }
    return this.profileId === DEFAULT_PROFILE_ID ? DEFAULT_PROFILE_NAME : this.profileId;
  }

  private handlePendingExtensionInstallChange(
    prompt: WebStoreInstallPromptSnapshot | null,
  ): void {
    if (this.disposed) return;
    const prev = this.pendingExtensionInstall;
    const wasOpen = prev !== null;
    const isOpen = prompt !== null;
    const stageChanged = prev?.stage !== prompt?.stage || prev?.requestId !== prompt?.requestId;
    this.pendingExtensionInstall = prompt;

    if (prompt && (!wasOpen || prompt.stage === 'confirm')) {
      if (this.extensionsManagerState?.open) {
        this.extensionsManagerState = null;
      }
      if (this.extensionPopup.isOpen()) {
        this.extensionPopup.close({ restoreFocus: false });
      }
      if (this.topPopoverState.kind !== 'none') {
        this.topPopoverState = { kind: 'none' };
      }
      this.paneViews.clearPendingFocus();
      this.setHoveredLinkUrl(null);
    }

    if (!wasOpen || !isOpen || stageChanged || !this.presented) {
      this.refresh(false);
      if (prompt && (!wasOpen || prompt.stage === 'confirm')) {
        this.topPopoverOverlay.focus();
      }
      return;
    }

    // Lightweight live progress tick: update presented snapshot and push to
    // `#top-popover` + chrome without re-running pane layout or view-stack sync.
    const nextSnapshot: WorkspaceSnapshot = {
      ...this.presented,
      pendingExtensionInstall: this.htmlFullScreenPaneId ? null : prompt,
    };
    this.presented = nextSnapshot;
    this.topPopoverOverlay.pushState(nextSnapshot);
    const wc = this.chromeView.webContents;
    if (!wc.isDestroyed()) {
      try {
        wc.send(IPC_CHANNELS.shell.stateChanged, nextSnapshot);
      } catch {
        // ignore
      }
    }
  }

  openExtensionOptionsPage(extensionId: string, optionsUrl: string): ChromeTabInfo | null {
    if (this.disposed || this.window.isDestroyed() || !optionsUrl) return null;
    if (this.extensionsManagerState?.open) {
      this.closeExtensionsManager();
    }
    const profileWindows = mainWindowRegistry.getWindowsByProfile(this.profileId);
    const searchWindows = profileWindows.includes(this)
      ? [this, ...profileWindows.filter((win) => win !== this)]
      : [this, ...profileWindows];
    for (const candidate of searchWindows) {
      if (candidate.isDestroyed()) continue;
      const existing = candidate.getChromeTabs().find((tab) => tab.url === optionsUrl);
      if (existing) {
        const activated = candidate.updateChromeTab(existing.id, { active: true });
        candidate.focusChromeWindow();
        return activated ?? existing;
      }
    }
    const ext = this.extensionManager?.getExtension(extensionId);
    const title = ext ? `${ext.name} — Options` : undefined;
    const snap = this.controller.getSnapshot();
    const target = this.resolveActiveBrowsingPaneId(snap);
    if (target && snap.panes.some((pane) => pane.id === target)) {
      const newPaneId = this.controller.splitPane(target, 'right', optionsUrl);
      if (newPaneId) {
        if (title) {
          this.controller.updatePaneMetadata(newPaneId, { title });
        }
        this.paneViews.focusPaneView(newPaneId);
        return this.getChromeTabInfoForPane(newPaneId);
      }
    }
    const tabId = this.controller.createTab({ url: optionsUrl });
    const nextSnap = this.controller.getSnapshot();
    if (tabId && nextSnap.activePaneId) {
      if (title) {
        this.controller.updatePaneMetadata(nextSnap.activePaneId, { title });
      }
      this.paneViews.focusPaneView(nextSnap.activePaneId);
      return this.getChromeTabInfoForPane(nextSnap.activePaneId);
    }
    return null;
  }

  openExtensionOptions(extensionId: string): void {
    if (this.disposed || !extensionId) return;
    const ext = this.extensionManager?.getExtension(extensionId);
    if (!ext || !ext.enabled || !ext.optionsUrl) return;
    this.openExtensionOptionsPage(ext.id, ext.optionsUrl);
  }

  openDevTools(
    paneId?: string,
    mode: DevToolsMode = 'companion-split',
    inspectPoint?: { x: number; y: number },
  ): boolean {
    if (this.disposed) return false;
    const snapshot = this.controller.getSnapshot();
    const requestedId = paneId || snapshot.activePaneId;
    if (!requestedId) return false;
    const targetPaneId =
      this.paneViews.getInspectedPaneIdForCompanion(requestedId) ?? requestedId;

    const tiledPane = snapshot.panes.find((pane) => pane.id === targetPaneId) ?? null;
    const floatingPane =
      (snapshot.floatingPanes ?? []).find((pane) => pane.id === targetPaneId) ?? null;
    const targetPane = tiledPane ?? floatingPane;
    if (!targetPane) return false;

    const effectiveMode: DevToolsMode =
      mode === 'companion-split' && tiledPane ? 'companion-split' : 'detached';

    const existing = this.paneViews.getDevToolsState(targetPaneId);
    if (existing.open) {
      if (existing.mode === effectiveMode) {
        if (effectiveMode === 'companion-split' && existing.companionPaneId) {
          this.controller.focusPane(existing.companionPaneId);
          this.paneViews.focusPaneView(existing.companionPaneId);
          if (inspectPoint) {
            this.paneViews.inspectElementAt(targetPaneId, inspectPoint.x, inspectPoint.y);
          }
          return true;
        }
        return this.paneViews.openDetachedDevTools(targetPaneId, inspectPoint);
      }
      this.closeDevTools(targetPaneId);
    }

    if (!this.paneViews.getWebContents(targetPaneId)) {
      this.refresh(false);
    }
    if (!this.paneViews.getWebContents(targetPaneId)) return false;

    if (effectiveMode === 'companion-split') {
      const companionUrl = makeDevToolsPaneUrl(targetPaneId);
      const companionPaneId = this.controller.splitPane(targetPaneId, 'right', companionUrl);
      if (!companionPaneId) {
        const detachedOk = this.paneViews.openDetachedDevTools(targetPaneId, inspectPoint);
        this.refresh(false);
        return detachedOk;
      }
      const displayTitle = targetPane.title?.trim() || hostnameOf(targetPane.url) || 'Pane';
      this.controller.updatePaneMetadata(companionPaneId, {
        title: `DevTools — ${displayTitle}`,
        isLoading: false,
      });
      this.refresh(false);
      const attached = this.paneViews.attachCompanionDevTools(
        targetPaneId,
        companionPaneId,
        inspectPoint,
      );
      if (!attached) {
        this.controller.closePane(companionPaneId);
        return false;
      }
      this.paneViews.focusPaneView(companionPaneId);
      this.refresh(false);
      return true;
    }

    const opened = this.paneViews.openDetachedDevTools(targetPaneId, inspectPoint);
    this.refresh(false);
    return opened;
  }

  toggleDevTools(paneId?: string, mode: DevToolsMode = 'companion-split'): boolean {
    if (this.disposed) return false;
    const snapshot = this.controller.getSnapshot();
    const requestedId = paneId || snapshot.activePaneId;
    if (!requestedId) return false;
    const targetPaneId =
      this.paneViews.getInspectedPaneIdForCompanion(requestedId) ?? requestedId;
    const existing = this.paneViews.getDevToolsState(targetPaneId);
    if (existing.open && existing.mode === mode) {
      this.closeDevTools(targetPaneId);
      return false;
    }
    return this.openDevTools(targetPaneId, mode);
  }

  toggleDevToolsActivePane(mode: DevToolsMode = 'companion-split'): boolean {
    const activeId = this.controller.getSnapshot().activePaneId;
    if (!activeId) return false;
    return this.toggleDevTools(activeId, mode);
  }

  closeDevTools(paneId?: string): boolean {
    if (this.disposed) return false;
    const snapshot = this.controller.getSnapshot();
    const requestedId = paneId || snapshot.activePaneId;
    if (!requestedId) return false;
    const result = this.paneViews.closeDevTools(requestedId);
    if (result.companionPaneId && this.controller.getAllPaneIds().includes(result.companionPaneId)) {
      this.controller.closePane(result.companionPaneId);
    }
    this.refresh(false);
    if (result.targetPaneId && this.controller.getAllPaneIds().includes(result.targetPaneId)) {
      this.paneViews.focusPaneView(result.targetPaneId);
    }
    return result.closed;
  }

  private resolveActiveBrowsingPaneId(snapshot: WorkspaceSnapshot): string | null {
    const allActive = [...snapshot.panes, ...(snapshot.floatingPanes ?? [])];
    const isBrowsingPane = (id: string): boolean =>
      !this.paneViews.isDevToolsCompanionPane(id) &&
      !isDevToolsPaneUrl(allActive.find((pane) => pane.id === id)?.url);

    if (snapshot.activePaneId) {
      if (isBrowsingPane(snapshot.activePaneId)) {
        return snapshot.activePaneId;
      }
      const inspected = this.paneViews.getInspectedPaneIdForCompanion(snapshot.activePaneId);
      if (inspected && allActive.some((pane) => pane.id === inspected)) {
        return inspected;
      }
    }
    if (
      this.lastFocusedBrowsingPaneId &&
      allActive.some((pane) => pane.id === this.lastFocusedBrowsingPaneId) &&
      isBrowsingPane(this.lastFocusedBrowsingPaneId)
    ) {
      return this.lastFocusedBrowsingPaneId;
    }
    const firstWeb = allActive.find((pane) => isBrowsingPane(pane.id));
    return firstWeb?.id ?? null;
  }

  private resolveActiveBrowsingTarget(): ActiveTabTarget | null {
    const snapshot = this.controller.getSnapshot();
    const paneId = this.resolveActiveBrowsingPaneId(snapshot);
    if (!paneId) return null;
    const wc = this.paneViews.getWebContents(paneId);
    if (!wc) return null;
    const pane =
      snapshot.panes.find((candidate) => candidate.id === paneId) ??
      (snapshot.floatingPanes ?? []).find((candidate) => candidate.id === paneId);
    if (!pane) return null;
    return {
      paneId,
      tabId: snapshot.activeTabId,
      webContents: wc,
      url: pane.url,
      title: pane.title,
    };
  }

  /** Returns the Electron browsing session backing this window's web panes. */
  getBrowsingSession(): Session | null {
    return this.browsingSession ?? session.defaultSession ?? null;
  }

  private getActiveChromeTabId(): number | null {
    const target = this.resolveActiveBrowsingTarget();
    if (!target || target.webContents.isDestroyed()) return null;
    return typeof target.webContents.id === 'number' && Number.isInteger(target.webContents.id)
      ? target.webContents.id
      : null;
  }

  private getActiveChromeTabInfo(): ChromeTabInfo | null {
    const activeTabId = this.getActiveChromeTabId();
    if (activeTabId === null) return null;
    return this.getChromeTabs().find((t) => t.id === activeTabId) ?? null;
  }

  private getChromeTabInfoForPane(paneId: string): ChromeTabInfo | null {
    const wc = this.paneViews.getWebContents(paneId);
    if (!wc || wc.isDestroyed()) return null;
    return this.getChromeTabs().find((t) => t.id === wc.id) ?? null;
  }

  /**
   * Returns Chrome-compatible `Tab` objects for every live browsing pane in
   * this window (strictly excluding shell views and DevTools companion panes).
   */
  getChromeTabs(): ChromeTabInfo[] {
    if (this.disposed || this.window.isDestroyed()) return [];
    const snapshot = this.controller.getSnapshot();
    const activeBrowsingPaneId = this.resolveActiveBrowsingPaneId(snapshot);
    const tabIndexById = new Map<string, number>();
    const tabPinnedById = new Map<string, boolean>();
    snapshot.tabs.forEach((tab, idx) => {
      tabIndexById.set(tab.id, idx);
      tabPinnedById.set(tab.id, Boolean(tab.pinned));
    });

    const paneMetaById = new Map<
      string,
      { url: string; title: string; tabId?: string; width?: number; height?: number }
    >();
    for (const target of this.controller.getAllOpenTargets?.() ?? []) {
      if (target.paneId) {
        paneMetaById.set(target.paneId, {
          url: target.url,
          title: target.title,
          tabId: target.tabId,
        });
      }
    }
    for (const pane of [...snapshot.panes, ...(snapshot.floatingPanes ?? [])]) {
      const prev = paneMetaById.get(pane.id);
      paneMetaById.set(pane.id, {
        url: pane.url || prev?.url || 'about:blank',
        title: pane.title || prev?.title || '',
        tabId: prev?.tabId ?? snapshot.activeTabId,
        width: Math.round(pane.contentRect.width),
        height: Math.round(pane.contentRect.height),
      });
    }

    const allPaneIds = this.controller.getAllPaneIds();
    const tabs: ChromeTabInfo[] = [];
    let fallbackIndex = 0;
    for (const paneId of allPaneIds) {
      if (this.paneViews.isDevToolsCompanionPane(paneId)) continue;
      const meta = paneMetaById.get(paneId);
      if (meta && isDevToolsPaneUrl(meta.url)) continue;
      const wc = this.paneViews.getWebContents(paneId);
      if (!wc || wc.isDestroyed()) continue;

      let liveUrl = meta?.url ?? 'about:blank';
      let liveTitle = meta?.title ?? '';
      let isLoading = false;
      let audible = false;
      let muted = false;
      try {
        const wcUrl = wc.getURL();
        if (wcUrl) liveUrl = wcUrl;
      } catch {
        // keep metadata fallback
      }
      if (isDevToolsPaneUrl(liveUrl)) continue;
      try {
        const wcTitle = wc.getTitle();
        if (wcTitle) liveTitle = wcTitle;
      } catch {
        // keep metadata fallback
      }
      try {
        isLoading = wc.isLoading();
        audible = wc.isCurrentlyAudible();
        muted = wc.isAudioMuted();
      } catch {
        // keep defaults
      }

      const tabId = meta?.tabId ?? this.controller.getTabIdForPane?.(paneId) ?? undefined;
      const index =
        tabId !== undefined && tabIndexById.has(tabId)
          ? tabIndexById.get(tabId)!
          : fallbackIndex;
      fallbackIndex += 1;
      const active = paneId === activeBrowsingPaneId;
      const pinned = tabId !== undefined ? (tabPinnedById.get(tabId) ?? false) : false;
      tabs.push({
        id: wc.id,
        index,
        windowId: this.windowId,
        active,
        highlighted: active,
        selected: active,
        pinned,
        audible,
        discarded: false,
        autoDiscardable: true,
        mutedInfo: { muted, reason: 'user' },
        incognito: false,
        status: isLoading ? 'loading' : 'complete',
        url: liveUrl,
        title: liveTitle,
        ...(meta?.width !== undefined ? { width: meta.width } : {}),
        ...(meta?.height !== undefined ? { height: meta.height } : {}),
        groupId: -1,
      });
    }
    return tabs;
  }

  getChromeWindowInfo(populate: boolean, focused: boolean): ChromeWindowInfo {
    const bounds = this.getWindowBounds();
    const state: ChromeWindowInfo['state'] = this.isFullScreenActive()
      ? 'fullscreen'
      : this.window.isMinimized()
        ? 'minimized'
        : this.window.isMaximized()
          ? 'maximized'
          : 'normal';
    return {
      id: this.windowId,
      focused,
      left: bounds.x,
      top: bounds.y,
      width: bounds.width,
      height: bounds.height,
      ...(populate ? { tabs: this.getChromeTabs() } : {}),
      incognito: false,
      type: 'normal',
      state,
      alwaysOnTop: false,
    };
  }

  private findPaneIdByWebContentsId(webContentsId: number): string | null {
    for (const paneId of this.controller.getAllPaneIds()) {
      if (this.paneViews.isDevToolsCompanionPane(paneId)) continue;
      const wc = this.paneViews.getWebContents(paneId);
      if (wc && !wc.isDestroyed() && wc.id === webContentsId) {
        return paneId;
      }
    }
    return null;
  }

  createChromeTab(props: ChromeTabsCreateProperties): ChromeTabInfo | null {
    if (this.disposed || this.window.isDestroyed()) return null;
    const rawUrl = typeof props.url === 'string' ? props.url.trim() : '';
    const url = rawUrl ? normalizeAddressInput(rawUrl) : undefined;
    this.controller.createTab(url ? { url } : undefined);
    const snap = this.controller.getSnapshot();
    const newPaneId = snap.activePaneId;
    if (newPaneId && props.active !== false) {
      this.paneViews.focusPaneView(newPaneId);
    }
    if (!newPaneId) return null;
    const wc = this.paneViews.getWebContents(newPaneId);
    if (!wc || wc.isDestroyed()) return null;
    return this.getChromeTabs().find((t) => t.id === wc.id) ?? null;
  }

  updateChromeTab(tabId: number, props: ChromeTabsUpdateProperties): ChromeTabInfo | null {
    if (this.disposed || this.window.isDestroyed()) return null;
    const paneId = this.findPaneIdByWebContentsId(tabId);
    if (!paneId) return null;
    if (typeof props.url === 'string' && props.url.trim()) {
      this.navigatePane(paneId, props.url.trim());
    }
    if (props.active === true || props.highlighted === true || props.selected === true) {
      const ownerTabId = this.controller.getTabIdForPane?.(paneId);
      if (ownerTabId && ownerTabId !== this.controller.getSnapshot().activeTabId) {
        this.selectTab(ownerTabId);
      }
      this.controller.focusPane(paneId);
      this.paneViews.focusPaneView(paneId);
    }
    if (typeof props.muted === 'boolean') {
      this.paneViews.setAudioMuted(paneId, props.muted);
    }
    return this.getChromeTabs().find((t) => t.id === tabId) ?? null;
  }

  removeChromeTab(tabId: number): boolean {
    if (this.disposed || this.window.isDestroyed()) return false;
    const paneId = this.findPaneIdByWebContentsId(tabId);
    if (!paneId) return false;
    this.controller.closePane(paneId);
    return true;
  }

  reloadChromeTab(tabId: number, bypassCache = false): boolean {
    if (this.disposed || this.window.isDestroyed()) return false;
    const paneId = this.findPaneIdByWebContentsId(tabId);
    if (!paneId) return false;
    this.paneViews.reload(paneId, { ignoreCache: bypassCache });
    return true;
  }

  getTabWebContents(tabId: number): WebContents | null {
    if (this.disposed || this.window.isDestroyed()) return null;
    const paneId = this.findPaneIdByWebContentsId(tabId);
    if (!paneId) return null;
    const wc = this.paneViews.getWebContents(paneId);
    return wc && !wc.isDestroyed() ? wc : null;
  }

  goBackChromeTab(tabId: number): boolean {
    if (this.disposed || this.window.isDestroyed()) return false;
    const paneId = this.findPaneIdByWebContentsId(tabId);
    if (!paneId) return false;
    this.paneViews.goBack(paneId);
    return true;
  }

  goForwardChromeTab(tabId: number): boolean {
    if (this.disposed || this.window.isDestroyed()) return false;
    const paneId = this.findPaneIdByWebContentsId(tabId);
    if (!paneId) return false;
    this.paneViews.goForward(paneId);
    return true;
  }

  duplicateChromeTab(tabId: number): ChromeTabInfo | null {
    if (this.disposed || this.window.isDestroyed()) return null;
    const paneId = this.findPaneIdByWebContentsId(tabId);
    if (!paneId) return null;
    const existingTab = this.getChromeTabs().find((t) => t.id === tabId) ?? null;
    const ownerTabId = this.controller.getTabIdForPane?.(paneId);
    const paneIdsInTab = ownerTabId ? (this.controller.getPaneIdsForTab?.(ownerTabId) ?? []) : [];
    if (ownerTabId && paneIdsInTab.length <= 1) {
      const newTabId = this.duplicateTab(ownerTabId);
      if (newTabId) {
        const nextPaneId = this.controller.getSnapshot().activePaneId;
        if (nextPaneId) {
          const dupInfo = this.getChromeTabInfoForPane(nextPaneId);
          if (dupInfo) return dupInfo;
        }
      }
    }
    const newPaneId = this.duplicatePane(paneId);
    if (newPaneId) {
      const dupInfo = this.getChromeTabInfoForPane(newPaneId);
      if (dupInfo) return dupInfo;
    }
    if (existingTab?.url) {
      return this.createChromeTab({ url: existingTab.url, active: true });
    }
    return null;
  }

  moveChromeTab(tabId: number, moveProps: ChromeTabsMoveProperties): ChromeTabInfo | null {
    if (this.disposed || this.window.isDestroyed()) return null;
    const paneId = this.findPaneIdByWebContentsId(tabId);
    if (!paneId) return null;
    if (
      typeof moveProps.windowId === 'number' &&
      moveProps.windowId !== CHROME_WINDOW_ID_CURRENT &&
      moveProps.windowId !== this.windowId
    ) {
      // Delegate cross-window moves to ChromeExtensionBridgeRegistry.
      return null;
    }
    const ownerTabId = this.controller.getTabIdForPane?.(paneId);
    if (!ownerTabId) {
      return this.getChromeTabs().find((t) => t.id === tabId) ?? null;
    }
    const tabs = this.controller.getSnapshot().tabs;
    const others = tabs.filter((t) => t.id !== ownerTabId);
    const targetIndex =
      moveProps.index < 0 || moveProps.index >= others.length
        ? others.length
        : Math.max(0, Math.floor(moveProps.index));
    const beforeTabId = targetIndex < others.length ? others[targetIndex]?.id : undefined;
    this.controller.reorderTab(ownerTabId, beforeTabId);
    return this.getChromeTabs().find((t) => t.id === tabId) ?? null;
  }

  highlightChromeTabs(tabIndices: number[]): ChromeWindowInfo | null {
    if (this.disposed || this.window.isDestroyed() || tabIndices.length === 0) return null;
    const tabs = this.getChromeTabs();
    const firstMatch = tabs.find((t) => t.index === tabIndices[0]) ?? tabs[tabIndices[0]!];
    if (!firstMatch) return null;
    this.updateChromeTab(firstMatch.id, { active: true, highlighted: true });
    const focused = mainWindowRegistry.getFocusedWindowForProfile(this.profileId) === this;
    return this.getChromeWindowInfo(true, focused);
  }

  discardChromeTab(tabId: number): ChromeTabInfo | null {
    if (this.disposed || this.window.isDestroyed()) return null;
    const paneId = this.findPaneIdByWebContentsId(tabId);
    if (!paneId) return null;
    const before = this.getChromeTabs().find((t) => t.id === tabId) ?? null;
    if (!before) return null;
    const slept = this.sleepPane(paneId);
    if (!slept) return null;
    return {
      ...before,
      discarded: true,
    };
  }

  getChromeTabZoom(tabId: number): number | null {
    if (this.disposed || this.window.isDestroyed()) return null;
    const paneId = this.findPaneIdByWebContentsId(tabId);
    if (!paneId) return null;
    const factor = this.paneViews.getZoomFactor(paneId);
    return typeof factor === 'number' && Number.isFinite(factor) && factor > 0 ? factor : 1.0;
  }

  setChromeTabZoom(tabId: number, zoomFactor: number): boolean {
    if (this.disposed || this.window.isDestroyed()) return false;
    const paneId = this.findPaneIdByWebContentsId(tabId);
    if (!paneId) return false;
    this.setPaneZoom(paneId, zoomFactor);
    return true;
  }

  async captureVisibleChromeTab(
    options?: ChromeTabsCaptureVisibleTabOptions,
  ): Promise<string> {
    if (this.disposed || this.window.isDestroyed()) {
      throw new Error('Window is closed.');
    }
    const target = this.resolveActiveBrowsingTarget();
    const wc = target?.webContents ?? null;
    if (!wc || wc.isDestroyed() || typeof wc.capturePage !== 'function') {
      throw new Error('No active visible browsing pane available to capture.');
    }
    let image: Electron.NativeImage;
    try {
      image = await wc.capturePage();
    } catch (firstError) {
      // Retry once after nudging Chromium's Viz compositor (handles hidden or freshly painted panes).
      if (wc.isDestroyed()) throw firstError;
      try {
        wc.invalidate();
      } catch {
        // ignore
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 90));
      if (wc.isDestroyed()) throw firstError;
      image = await wc.capturePage();
    }
    if (image.isEmpty()) {
      throw new Error('Captured pane frame was empty.');
    }
    const format = options?.format === 'jpeg' ? 'jpeg' : 'png';
    const quality =
      typeof options?.quality === 'number' && Number.isFinite(options.quality)
        ? Math.max(0, Math.min(100, Math.round(options.quality)))
        : 92;
    if (format === 'jpeg') {
      return `data:image/jpeg;base64,${image.toJPEG(quality).toString('base64')}`;
    }
    return `data:image/png;base64,${image.toPNG().toString('base64')}`;
  }

  private handlePaneWebNavigationEvent(event: PaneWebNavigationEvent): void {
    if (this.disposed) return;
    const ses = this.getBrowsingSession();
    if (ses && chromeExtensionBridgeRegistry.getWebNavigationTracker(ses)) {
      chromeExtensionBridgeRegistry.handleWebNavigationEvent(ses, event);
      return;
    }
    if (this.extensionWebNavigation) {
      const hookInput = {
        tabId: event.tabId,
        url: event.url,
        processId: event.processId,
        isMainFrame: event.isMainFrame,
        isInPlace: event.isInPlace,
        frameProcessId: event.frameProcessId,
        frameRoutingId: event.frameRoutingId,
        errorCode: event.errorCode,
        error: event.errorDescription,
        timeStamp: event.timeStamp,
      };
      switch (event.kind) {
        case 'will-navigate':
          this.extensionWebNavigation.onWillNavigate(hookInput);
          break;
        case 'did-start-navigation':
          this.extensionWebNavigation.onDidStartNavigation(hookInput);
          break;
        case 'did-navigate':
          this.extensionWebNavigation.onDidNavigate(hookInput);
          break;
        case 'dom-ready':
          this.extensionWebNavigation.onDomReady(hookInput);
          break;
        case 'did-finish-load':
          this.extensionWebNavigation.onDidFinishLoad(hookInput);
          break;
        case 'did-fail-load':
          this.extensionWebNavigation.onDidFailLoad(hookInput);
          break;
        case 'did-navigate-in-page':
          this.extensionWebNavigation.onDidNavigateInPage(hookInput);
          break;
      }
    }
    if (ses) {
      chromeExtensionBridgeRegistry.handleWebNavigationEvent(ses, event);
    }
  }

  focusChromeWindow(): void {
    if (this.disposed || this.window.isDestroyed()) return;
    try {
      if (this.shouldShow) {
        this.window.focus();
      }
    } catch {
      // ignore
    }
  }

  updateChromeWindow(updateInfo: ChromeWindowsUpdateInfo): ChromeWindowInfo {
    if (!this.disposed && !this.window.isDestroyed()) {
      if (updateInfo.focused === true) {
        this.focusChromeWindow();
      }
      if (
        typeof updateInfo.left === 'number' ||
        typeof updateInfo.top === 'number' ||
        typeof updateInfo.width === 'number' ||
        typeof updateInfo.height === 'number'
      ) {
        const current = this.getWindowBounds();
        try {
          this.window.setBounds({
            x: typeof updateInfo.left === 'number' ? Math.round(updateInfo.left) : current.x,
            y: typeof updateInfo.top === 'number' ? Math.round(updateInfo.top) : current.y,
            width: typeof updateInfo.width === 'number' ? Math.round(updateInfo.width) : current.width,
            height: typeof updateInfo.height === 'number' ? Math.round(updateInfo.height) : current.height,
          });
        } catch {
          // ignore
        }
      }
    }
    const focused = mainWindowRegistry.getFocusedWindowForProfile(this.profileId) === this;
    return this.getChromeWindowInfo(false, focused);
  }

  private notifyChromeTabCreatedOrDestroyed(paneId: string, webContents: WebContents): void {
    if (this.paneViews.isDevToolsCompanionPane(paneId)) return;
    const ses = this.getBrowsingSession();
    if (!ses) return;
    const tabId = webContents.id;
    if (!this.knownChromeTabIds.has(tabId)) {
      this.knownChromeTabIds.add(tabId);
      const tabInfo = this.getChromeTabs().find((t) => t.id === tabId);
      if (tabInfo) {
        chromeExtensionBridgeRegistry.broadcastEvent(ses, 'tabs.onCreated', [tabInfo]);
      }
    }
    webContents.once('destroyed', () => {
      if (this.knownChromeTabIds.delete(tabId)) {
        chromeExtensionBridgeRegistry.clearTabState(ses, tabId);
        chromeExtensionBridgeRegistry.broadcastEvent(ses, 'tabs.onRemoved', [
          tabId,
          { windowId: this.windowId, isWindowClosing: this.disposed },
        ]);
      }
    });
  }

  private notifyChromeTabUpdated(paneId: string, patch: PaneMetadataPatch): void {
    if (this.disposed || this.paneViews.isDevToolsCompanionPane(paneId)) return;
    const ses = this.getBrowsingSession();
    if (!ses) return;
    const wc = this.paneViews.getWebContents(paneId);
    if (!wc || wc.isDestroyed()) return;
    const tabInfo = this.getChromeTabs().find((t) => t.id === wc.id);
    if (!tabInfo) return;
    const changeInfo: Record<string, unknown> = {};
    if (typeof patch.url === 'string') changeInfo.url = tabInfo.url;
    if (typeof patch.title === 'string') changeInfo.title = tabInfo.title;
    if (typeof patch.isLoading === 'boolean') {
      changeInfo.status = patch.isLoading ? 'loading' : 'complete';
    }
    if (Object.keys(changeInfo).length > 0) {
      chromeExtensionBridgeRegistry.broadcastEvent(ses, 'tabs.onUpdated', [
        tabInfo.id,
        changeInfo,
        tabInfo,
      ]);
    }
  }

  /** The snapshot the renderers and the native views currently show. */
  getPresentedSnapshot(): WorkspaceSnapshot {
    if (!this.presented) this.refresh(false);
    return this.presented ?? this.controller.getSnapshot();
  }

  /** Returns the current auto-update status snapshot for this window, if wired. */
  getUpdateStatusSnapshot(): UpdateStatusSnapshot | undefined {
    if (this.updateCallbacks?.getUpdateStatus) {
      return this.updateCallbacks.getUpdateStatus();
    }
    return updateIpcHandlers?.getUpdateStatus();
  }

  /** Returns this window's optional per-window update callbacks. */
  getUpdateCallbacks(): MainWindowUpdateCallbacks | undefined {
    return this.updateCallbacks;
  }

  /** Re-presents the current workspace snapshot so updated profile summaries reach shell renderers. */
  refreshProfileSnapshot(): void {
    if (this.disposed) return;
    this.refresh(false);
  }

  /** Re-presents the current workspace snapshot so updated auto-update status reaches shell & Settings views. */
  pushUpdateStatus(nextStatus?: UpdateStatusSnapshot): void {
    if (this.disposed) return;
    const updateStatus = nextStatus ?? this.getUpdateStatusSnapshot();
    if (!this.presented) {
      this.refresh(false);
      return;
    }
    const snapshot: WorkspaceSnapshot = {
      ...this.presented,
      ...(updateStatus ? { updateStatus } : {}),
    };
    this.presented = snapshot;
    this.settingsOverlay.pushState(snapshot);
    const wc = this.chromeView.webContents;
    if (!wc.isDestroyed()) {
      try {
        wc.send(IPC_CHANNELS.shell.stateChanged, snapshot);
      } catch (error) {
        this.log(`update status IPC send failed: ${String(error)}`);
      }
    }
  }

  private resolveProfilesForSnapshot(target: WorkspaceSnapshot): {
    activeProfile: ProfileSummary;
    profiles: ProfileSummary[];
  } {
    const provided = this.getProfilesSnapshot?.();
    if (provided && provided.length > 0) {
      const active =
        provided.find((entry) => entry.id === this.profileId) ??
        provided.find((entry) => entry.isDefault) ??
        provided[0]!;
      return { activeProfile: active, profiles: provided };
    }

    const sameProfileWindows = mainWindowRegistry.getWindowsByProfile(this.profileId);
    const includesSelf = sameProfileWindows.some((win) => win.windowId === this.windowId);
    const openWindowCount = sameProfileWindows.length + (includesSelf ? 0 : 1);
    let tabCount = includesSelf ? 0 : target.tabs.length;
    for (const win of sameProfileWindows) {
      tabCount +=
        win.windowId === this.windowId
          ? target.tabs.length
          : win.controller.getSnapshot().tabs.length;
    }
    const fallbackProfile: ProfileSummary = {
      id: this.profileId,
      name: this.profileId === DEFAULT_PROFILE_ID ? DEFAULT_PROFILE_NAME : this.profileId,
      icon: 'user',
      isDefault: this.profileId === DEFAULT_PROFILE_ID,
      openWindowCount,
      tabCount,
      lastUsedAt: 0,
    };
    return { activeProfile: fallbackProfile, profiles: [fallbackProfile] };
  }

  /**
   * Runs a layout change that must track the pointer 1:1 (window resize,
   * gutter drag, sidebar resize, floating pane move/resize): the result is
   * presented at once, not eased.
   */
  runInstantLayout(action: () => void): void {
    this.instantDepth += 1;
    this.instantUntil = Date.now() + 50;
    try {
      action();
    } finally {
      this.instantDepth -= 1;
    }
  }

  /**
   * Presents the controller's current state. When the pane layout changed in
   * one step (split, close, float, dock, drop, tab bar toggle) and `animate`
   * is set, tiled and floating pane rects ease in lockstep from where they are
   * shown now to the new layout.
   */
  private refresh(animate: boolean): void {
    if (this.disposed) return;
    const target = this.controller.getSnapshot();
    const signature = JSON.stringify({
      panes: target.panes.map((pane) => [pane.id, pane.rect]),
      floating: (target.floatingPanes ?? []).map((pane) => [pane.id, pane.rect]),
    });
    if (signature !== this.layoutSignature) {
      const first = this.layoutSignature === null;
      this.layoutSignature = signature;
      this.stopLayoutAnimation();
      const instant = this.instantDepth > 0 || Date.now() < this.instantUntil;
      if (animate && this.animateLayout && !this.reducedMotion && !instant && !first) {
        this.startLayoutAnimation(target);
      }
    }
    this.present(target);
  }

  private startLayoutAnimation(target: WorkspaceSnapshot): void {
    const previous = this.presentedRects;
    const from = new Map<string, Rect>();
    let moves = false;
    for (const pane of target.panes) {
      const start = previous.get(pane.id) ?? this.entryRectFor(pane.rect, target.panes, previous);
      from.set(pane.id, start);
      if (
        start.x !== pane.rect.x ||
        start.y !== pane.rect.y ||
        start.width !== pane.rect.width ||
        start.height !== pane.rect.height
      ) {
        moves = true;
      }
    }
    for (const pane of target.floatingPanes ?? []) {
      const start = previous.get(pane.id) ?? pane.rect;
      from.set(pane.id, start);
      if (
        start.x !== pane.rect.x ||
        start.y !== pane.rect.y ||
        start.width !== pane.rect.width ||
        start.height !== pane.rect.height
      ) {
        moves = true;
      }
    }
    if (!moves) return;
    const timer = setInterval(() => this.stepLayoutAnimation(), MainWindow.LAYOUT_FRAME_MS);
    this.layoutAnimation = { from, startedAt: Date.now(), timer };
  }

  /**
   * Where a pane that did not exist before starts its animation: collapsed on
   * the outer edge of the pane it was split from, so it grows into its slot
   * while that pane shrinks. Without such a pane it appears in place.
   */
  private entryRectFor(rect: Rect, panes: PaneSnapshot[], previous: Map<string, Rect>): Rect {
    const centerX = rect.x + rect.width / 2;
    const centerY = rect.y + rect.height / 2;
    for (const pane of panes) {
      const old = previous.get(pane.id);
      if (!old) continue;
      if (
        centerX < old.x ||
        centerX >= old.x + old.width ||
        centerY < old.y ||
        centerY >= old.y + old.height
      ) {
        continue;
      }
      if (rect.width < old.width) {
        const fromRight = centerX > old.x + old.width / 2;
        return { x: fromRight ? old.x + old.width : old.x, y: rect.y, width: 0, height: rect.height };
      }
      if (rect.height < old.height) {
        const fromBottom = centerY > old.y + old.height / 2;
        return { x: rect.x, y: fromBottom ? old.y + old.height : old.y, width: rect.width, height: 0 };
      }
    }
    return rect;
  }

  private stepLayoutAnimation(): void {
    const animation = this.layoutAnimation;
    if (!animation || this.disposed) {
      this.stopLayoutAnimation();
      return;
    }
    if (Date.now() - animation.startedAt >= MainWindow.LAYOUT_ANIMATION_MS) {
      this.stopLayoutAnimation();
    }
    this.present(this.controller.getSnapshot());
  }

  private stopLayoutAnimation(): void {
    const animation = this.layoutAnimation;
    if (!animation) return;
    clearInterval(animation.timer);
    this.layoutAnimation = null;
  }

  private static mixRect(from: Rect, to: Rect, progress: number): Rect {
    // Edges are eased and rounded one by one, so neighbouring panes keep their gap.
    const mix = (a: number, b: number): number => Math.round(a + (b - a) * progress);
    const x = mix(from.x, to.x);
    const y = mix(from.y, to.y);
    const right = mix(from.x + from.width, to.x + to.width);
    const bottom = mix(from.y + from.height, to.y + to.height);
    return { x, y, width: Math.max(0, right - x), height: Math.max(0, bottom - y) };
  }

  /**
   * Builds the snapshot to show for the controller state `target` and applies
   * it to the native views and the renderers in the same lockstep pass.
   */
  private present(target: WorkspaceSnapshot): void {
    if (this.htmlFullScreenPaneId) {
      const visibleIds = new Set<string>([
        ...target.panes.map((pane) => pane.id),
        ...(target.floatingPanes ?? []).map((pane) => pane.id),
      ]);
      const reconciled = reconcileHtmlFullScreenWithWorkspace(
        this.fullScreenState,
        visibleIds,
        target.activeTabId,
        this.readWindowNativeFullScreen(),
      );
      if (reconciled.clearedPaneId) {
        this.fullScreenState = reconciled.state;
        if (reconciled.needsExitHtmlFullScreen) {
          this.paneViews.exitHtmlFullScreen(reconciled.clearedPaneId);
        }
        this.stopLayoutAnimation();
      }
    }
    const htmlFsActive = shouldSuppressChromeForHtmlFullScreen(this.htmlFullScreenPaneId);
    if (htmlFsActive) this.stopLayoutAnimation();
    const animation = this.layoutAnimation;
    let progress = 1;
    if (animation) {
      const elapsed = (Date.now() - animation.startedAt) / MainWindow.LAYOUT_ANIMATION_MS;
      const t = Math.min(1, Math.max(0, elapsed));
      progress = 1 - Math.pow(1 - t, 3);
    }
    const autoHide = this.isPaneHeaderAutoHide();
    const rects = new Map<string, Rect>();

    const panes = target.panes.map((pane): PaneSnapshot => {
      const start = animation ? animation.from.get(pane.id) : undefined;
      const rect = start && progress < 1 ? MainWindow.mixRect(start, pane.rect, progress) : pane.rect;
      rects.set(pane.id, rect);
      const devTools = this.paneViews.getDevToolsState(pane.id);
      const isDevToolsPane =
        this.paneViews.isDevToolsCompanionPane(pane.id) || isDevToolsPaneUrl(pane.url);
      const secSummary = this.paneViews.getPaneSecuritySummary(pane.id);
      const sleepingSnapshot = this.paneViews.getSleepingPane(pane.id);
      const isSleeping = pane.isSleeping === true || secSummary.isSleeping;
      const sleptAt = pane.sleptAt ?? sleepingSnapshot?.sleptAt;
      const isZoomed = pane.isZoomed === true || (Boolean(target.zoomedPaneId) && target.zoomedPaneId === pane.id);
      const translation = this.translationService?.getPaneState(pane.id) ?? null;
      const headerHeight = Math.min(pane.headerRect.height, rect.height);
      const next: PaneSnapshot = {
        ...pane,
        rect,
        // In native full-screen, traffic lights move into macOS's auto-hiding menu bar.
        reservesTrafficLights: this.isFullScreen ? false : pane.reservesTrafficLights,
        headerRect: { x: rect.x, y: rect.y, width: rect.width, height: headerHeight },
        contentRect: autoHide
          ? { ...rect }
          : {
              x: rect.x,
              y: rect.y + headerHeight,
              width: rect.width,
              height: Math.max(0, rect.height - headerHeight),
            },
        isBookmarked: this.isUrlBookmarked(pane.url),
        zoomLevel: this.paneViews.getZoomFactor(pane.id),
        devToolsOpen: devTools.open,
        devToolsMode: devTools.mode,
        ...(isDevToolsPane ? { isDevToolsPane: true } : {}),
        ...(pane.isLoading || (secSummary.loadProgress > 0 && secSummary.loadProgress < 1)
          ? { loadingProgress: secSummary.loadProgress }
          : {}),
        securityState: secSummary.securityState,
        error: secSummary.error,
        ...(isSleeping ? { isSleeping: true } : { isSleeping: false }),
        ...(sleptAt !== undefined ? { sleptAt } : {}),
        ...(isZoomed ? { isZoomed: true } : {}),
        ...(translation ? { translation } : {}),
      };
      return next;
    });

    const floatingPanes = [...(target.floatingPanes ?? [])]
      .sort((a, b) => a.zIndex - b.zIndex)
      .map((pane): FloatingPaneSnapshot => {
        const start = animation ? animation.from.get(pane.id) : undefined;
        const rect =
          start && progress < 1 ? MainWindow.mixRect(start, pane.rect, progress) : pane.rect;
        rects.set(pane.id, rect);
        const devTools = this.paneViews.getDevToolsState(pane.id);
        const secSummary = this.paneViews.getPaneSecuritySummary(pane.id);
        const sleepingSnapshot = this.paneViews.getSleepingPane(pane.id);
        const isSleeping = pane.isSleeping === true || secSummary.isSleeping;
        const sleptAt = pane.sleptAt ?? sleepingSnapshot?.sleptAt;
        const translation = this.translationService?.getPaneState(pane.id) ?? null;
        const headerHeight = Math.min(pane.headerRect.height, rect.height);
        const next: FloatingPaneSnapshot = {
          ...pane,
          rect,
          headerRect: { x: rect.x, y: rect.y, width: rect.width, height: headerHeight },
          contentRect: {
            x: rect.x,
            y: rect.y + headerHeight,
            width: rect.width,
            height: Math.max(0, rect.height - headerHeight),
          },
          isBookmarked: this.isUrlBookmarked(pane.url),
          zoomLevel: this.paneViews.getZoomFactor(pane.id),
          devToolsOpen: devTools.open,
          devToolsMode: devTools.mode,
          ...(pane.isLoading || (secSummary.loadProgress > 0 && secSummary.loadProgress < 1)
            ? { loadingProgress: secSummary.loadProgress }
            : {}),
          securityState: secSummary.securityState,
          error: secSummary.error,
          ...(isSleeping ? { isSleeping: true } : { isSleeping: false }),
          ...(sleptAt !== undefined ? { sleptAt } : {}),
          ...(translation ? { translation } : {}),
        };
        return next;
      });

    this.presentedRects = rects;

    const floatingOccluders = floatingPanes.map((pane) => pane.rect);
    const floatingHeader = this.header.layout(
      panes,
      this.dragActive,
      floatingOccluders,
      this.commandBar.isOpen() || htmlFsActive,
    );

    // Clear an active Find session if its target pane was closed or hidden by a tab switch.
    if (
      this.findState?.open &&
      !panes.some((p) => p.id === this.findState!.paneId) &&
      !floatingPanes.some((p) => p.id === this.findState!.paneId)
    ) {
      this.paneViews.stopFindInPage(this.findState.paneId, true);
      this.findState = null;
    }

    // Cancel pending password autofill/save prompts when switching tabs or when their
    // owning pane is no longer visible in the active tab.
    const visiblePaneIds = new Set<string>([
      ...panes.map((pane) => pane.id),
      ...floatingPanes.map((pane) => pane.id),
    ]);
    if (
      this.lastActiveTabIdForPasswords !== null &&
      this.lastActiveTabIdForPasswords !== target.activeTabId &&
      this.passwordManager
    ) {
      const activeAutofill = this.passwordManager.getActiveAutofill();
      if (activeAutofill && !visiblePaneIds.has(activeAutofill.paneId)) {
        this.passwordManager.cancelForPane(activeAutofill.paneId);
      }
      const pendingSave = this.passwordManager.getPendingSavePrompt();
      if (pendingSave && !visiblePaneIds.has(pendingSave.paneId)) {
        this.passwordManager.cancelForPane(pendingSave.paneId);
      }
    }
    this.lastActiveTabIdForPasswords = target.activeTabId;
    if (
      this.topPopoverState.kind === 'password-autofill' &&
      this.topPopoverState.paneId &&
      !visiblePaneIds.has(this.topPopoverState.paneId)
    ) {
      this.clearPasswordBlurDismissTimer();
      this.passwordAutofillKeyboardFocused = false;
      this.topPopoverState = { kind: 'none' };
    }
    if (this.topPopoverState.kind === 'translation') {
      const targetTranslationPaneId =
        this.topPopoverState.translationTargetPaneId || this.topPopoverState.paneId;
      if (targetTranslationPaneId && !visiblePaneIds.has(targetTranslationPaneId)) {
        this.topPopoverState = { kind: 'none' };
      }
    }

    const { activeProfile, profiles } = this.resolveProfilesForSnapshot(target);
    const updateStatus = this.getUpdateStatusSnapshot();

    const pendingWebAuthnAccountPrompt = htmlFsActive
      ? null
      : this.getActiveWebAuthnAccountPrompt(target);
    const pendingWebAuthnHybridPrompt = htmlFsActive
      ? null
      : this.getActiveWebAuthnHybridPrompt(target);
    const pendingPasswordSavePrompt = htmlFsActive
      ? null
      : this.getActivePasswordSavePrompt(target);
    const snapshot: WorkspaceSnapshot = {
      ...target,
      windowId: this.windowId,
      resolvedTheme: this.resolvedTheme,
      ...(this.tabRenameRequestId !== undefined
        ? {
            tabRenameRequestId: this.tabRenameRequestId,
            ...(this.tabRenameTargetId ? { tabRenameTargetId: this.tabRenameTargetId } : {}),
          }
        : {}),
      isFullScreen: this.isFullScreen,
      ...(this.htmlFullScreenPaneId ? { htmlFullScreenPaneId: this.htmlFullScreenPaneId } : {}),
      panes,
      floatingPanes,
      paneHeaderAutoHide: autoHide,
      floatingHeader,
      dragActive: this.dragActive,
      commandBarOpen: this.commandBar.isOpen(),
      findInPage: htmlFsActive ? null : this.findState,
      downloads: this.downloadSnapshots,
      bookmarks: this.getBookmarks(),
      history: this.getRecentHistory(),
      extensions: this.extensionManager
        ? this.extensionManager.listExtensions(this.getActiveChromeTabId() ?? undefined)
        : this.extensionSnapshots,
      extensionsManager: htmlFsActive ? null : this.extensionsManagerState,
      pendingExtensionInstall: htmlFsActive ? null : this.pendingExtensionInstall,
      settings: this.getSettings(),
      zoomedPaneId: target.zoomedPaneId ?? null,
      settingsOpen: htmlFsActive ? false : this.settingsOverlay.isOpen(),
      settingsSection: this.settingsOverlay.getSection(),
      topPopover: htmlFsActive ? { kind: 'none' } : this.topPopoverState,
      hoveredLinkUrl: htmlFsActive ? null : this.hoveredLinkUrl,
      pendingPermission: htmlFsActive ? null : this.getActivePermissionPrompt(target),
      pendingHttpAuth: htmlFsActive ? null : this.getActiveHttpAuthPrompt(target),
      pendingWebAuthnAccountPrompt,
      pendingWebAuthnHybridPrompt,
      webAuthnStatus: this.getWebAuthnStatus(),
      pendingPasswordSavePrompt,
      toasts: htmlFsActive ? [] : [...this.toasts],
      activeProfile,
      profiles,
      ...(updateStatus ? { updateStatus } : {}),
    };

    const currentAllPaneIds = this.controller.getAllPaneIds();
    const activePaneId = snapshot.activePaneId;
    const isNewlyCreatedActivePane =
      Boolean(activePaneId) &&
      this.knownPaneIds.size > 0 &&
      !this.knownPaneIds.has(activePaneId);
    this.knownPaneIds = new Set(currentAllPaneIds);

    this.floatingChrome.sync(floatingPanes, { suppressed: htmlFsActive });
    this.syncPanes(snapshot);
    // Disposing a closed pane inside `syncPanes` can cancel a pending WebAuthn
    // prompt synchronously; re-read before syncing `#top-popover` so a stale
    // prompt can never re-mount the overlay.
    snapshot.pendingWebAuthnAccountPrompt = htmlFsActive
      ? null
      : this.getActiveWebAuthnAccountPrompt(target);
    snapshot.pendingWebAuthnHybridPrompt = htmlFsActive
      ? null
      : this.getActiveWebAuthnHybridPrompt(target);
    snapshot.pendingPasswordSavePrompt = htmlFsActive
      ? null
      : this.getActivePasswordSavePrompt(target);
    this.findBar.sync(snapshot);
    this.topPopoverOverlay.syncActiveState(snapshot);
    this.extensionsManagerOverlay.sync(snapshot);
    this.settingsOverlay.pushState(snapshot);
    if (htmlFsActive && this.swipeIndicator.isMounted()) {
      this.swipeIndicator.hideImmediate();
    }
    this.reconcileViewStack(snapshot);
    if (this.header.consumePendingFocus()) {
      this.header.focus();
    }

    this.passiveHud.syncState({
      hoveredLinkUrl: htmlFsActive ? null : this.hoveredLinkUrl,
      toasts: htmlFsActive ? [] : this.toasts,
      workspaceLeftOffset: snapshot.workspaceRect.x,
      suppressed: this.isPassiveHudSuppressed(),
    });

    const urlFocusJustRequested =
      snapshot.urlFocusRequestId !== undefined &&
      snapshot.urlFocusRequestId !== this.lastUrlFocusRequestId;
    this.lastUrlFocusRequestId = snapshot.urlFocusRequestId;

    if (
      isNewlyCreatedActivePane &&
      !this.suppressAutoFocusNewPane &&
      !this.header.isPendingFocus() &&
      !this.header.isHeld() &&
      activePaneId &&
      this.isWindowFocused() &&
      !this.dragActive &&
      !this.commandBar.isOpen() &&
      !this.settingsOverlay.isOpen() &&
      !this.extensionsManagerState?.open &&
      this.topPopoverState.kind === 'none' &&
      !this.pendingExtensionInstall &&
      !pendingWebAuthnAccountPrompt &&
      !pendingWebAuthnHybridPrompt &&
      !urlFocusJustRequested
    ) {
      this.paneViews.focusPaneView(activePaneId);
    }

    const activeBrowsingId = this.resolveActiveBrowsingPaneId(snapshot);
    if (activeBrowsingId) {
      this.lastFocusedBrowsingPaneId = activeBrowsingId;
    }
    const activeBrowsingTarget = this.resolveActiveBrowsingTarget();
    this.extensionPopup.syncActiveTabTarget(activeBrowsingTarget);
    const nextChromeActiveTabId = activeBrowsingTarget?.webContents.id ?? null;
    if (nextChromeActiveTabId !== null && nextChromeActiveTabId !== this.lastChromeActiveTabId) {
      this.lastChromeActiveTabId = nextChromeActiveTabId;
      const ses = this.getBrowsingSession();
      if (ses) {
        chromeExtensionBridgeRegistry.broadcastEvent(ses, 'tabs.onActivated', [
          { tabId: nextChromeActiveTabId, windowId: this.windowId },
        ]);
      }
    }
    this.presented = snapshot;
    this.sendState(snapshot);
  }

  private isWindowFocused(): boolean {
    if (this.disposed || this.window.isDestroyed()) return false;
    try {
      return this.window.isFocused();
    } catch {
      return false;
    }
  }

  private isPassiveHudSuppressed(): boolean {
    return Boolean(
      !this.isWindowFocused() ||
        this.dragActive ||
        this.htmlFullScreenPaneId ||
        this.commandBar.isOpen() ||
        this.settingsOverlay.isOpen() ||
        this.extensionsManagerState?.open ||
        this.topPopoverState.kind !== 'none' ||
        Boolean(this.pendingExtensionInstall) ||
        Boolean(this.getActiveWebAuthnAccountPrompt()) ||
        Boolean(this.getActiveWebAuthnHybridPrompt()) ||
        this.topPopoverOverlay.isMounted(),
    );
  }

  /** Applies a presented snapshot to the page views; true when one was newly attached. */
  private syncPanes(snapshot: WorkspaceSnapshot): boolean {
    const contentBounds = this.getContentBounds();
    const openPaneIds = new Set(this.controller.getAllPaneIds());
    const pinnedTabIds = new Set(
      snapshot.tabs.filter((tab) => tab.pinned === true).map((tab) => tab.id),
    );
    const paneTabMap = new Map<string, string>();
    if (this.controller.getTabIdForPane) {
      for (const paneId of openPaneIds) {
        const tabId = this.controller.getTabIdForPane(paneId);
        if (tabId) paneTabMap.set(paneId, tabId);
      }
    }
    return this.paneViews.sync(snapshot, {
      openPaneIds,
      htmlFullScreenPaneId: this.htmlFullScreenPaneId,
      windowContentSize: {
        width: Math.max(0, contentBounds.width),
        height: Math.max(0, contentBounds.height),
      },
      pinnedTabIds,
      paneTabMap,
    });
  }

  /**
   * Enforces deterministic bottom-to-top WebContentsView stacking inside
   * `window.contentView`:
   *   1. chromeView (base shell)
   *   2. tiled pane WebContentsViews
   *   3. auto-hide tiled pane titlebar view (if mounted)
   *   4. for each floating pane in ascending zIndex order:
   *        a. floating chrome/rim WebContentsView
   *        b. floating pane live WebContentsView
   *   5. swipe indicator (if mounted)
   *   6. find bar (if mounted)
   *   7. #top-popover (if mounted)
   *   8. #extensions-manager (if mounted)
   *   9. #settings (if mounted)
   *  10. top-layer Command Bar WebContentsView (if mounted)
   *  (Drag overlay child BrowserWindow floats above all contentView layers.)
   *
   * Only re-raises views from the first mismatched index onward so steady-state
   * frames perform zero native view churn.
   */
  private reconcileViewStack(snapshot: WorkspaceSnapshot): void {
    if (this.disposed || this.window.isDestroyed()) return;

    if (this.htmlFullScreenPaneId) {
      const fsView = this.paneViews.getHostView(this.htmlFullScreenPaneId);
      if (fsView) {
        const desiredFs: View[] = [this.chromeView, fsView];
        const contentView = this.window.contentView;
        const current = contentView.children;
        let mismatch = -1;
        const limit = Math.min(current.length, desiredFs.length);
        for (let i = 0; i < limit; i += 1) {
          if (current[i] !== desiredFs[i]) {
            mismatch = i;
            break;
          }
        }
        if (mismatch === -1 && current.length !== desiredFs.length) {
          mismatch = limit;
        }
        if (mismatch !== -1) {
          for (let i = mismatch; i < desiredFs.length; i += 1) {
            const view = desiredFs[i];
            if (!view) continue;
            try {
              contentView.addChildView(view);
            } catch {
              // ignore
            }
          }
        }
        return;
      }
    }

    const desired: View[] = [this.chromeView];
    for (const pane of snapshot.panes) {
      const view = this.paneViews.getHostView(pane.id);
      if (view) desired.push(view);
    }
    const headerView = this.header.getView();
    if (headerView) desired.push(headerView);

    const sortedFloating = [...(snapshot.floatingPanes ?? [])].sort((a, b) => a.zIndex - b.zIndex);
    for (const fp of sortedFloating) {
      const chrome = this.floatingChrome.getView(fp.id);
      if (chrome) desired.push(chrome);
      const web = this.paneViews.getHostView(fp.id);
      if (web) desired.push(web);
    }

    if (this.swipeIndicator.isMounted()) {
      const swipeView = this.swipeIndicator.getView();
      if (swipeView) desired.push(swipeView);
    }

    if (this.findBar.isMounted()) {
      const findView = this.findBar.getView();
      if (findView) desired.push(findView);
    }

    if (this.topPopoverOverlay.isMounted()) {
      const popoverView = this.topPopoverOverlay.getView();
      if (popoverView) desired.push(popoverView);
    }

    if (this.extensionsManagerOverlay.isMounted()) {
      const extMgrView = this.extensionsManagerOverlay.getView();
      if (extMgrView) desired.push(extMgrView);
    }

    if (this.settingsOverlay.isMounted()) {
      const settingsView = this.settingsOverlay.getView();
      if (settingsView) desired.push(settingsView);
    }

    if (this.commandBar.isMounted()) {
      const cmdView = this.commandBar.getView();
      if (cmdView) desired.push(cmdView);
    }

    const contentView = this.window.contentView;
    const current = contentView.children;
    let mismatch = -1;
    const limit = Math.min(current.length, desired.length);
    for (let i = 0; i < limit; i += 1) {
      if (current[i] !== desired[i]) {
        mismatch = i;
        break;
      }
    }
    if (mismatch === -1 && current.length !== desired.length) {
      mismatch = limit;
    }
    if (mismatch === -1) return;

    const activePaneId = snapshot.activePaneId;
    const wasActivePaneFocused = Boolean(
      activePaneId && this.paneViews.isPaneFocused(activePaneId),
    );
    for (let i = mismatch; i < desired.length; i += 1) {
      const view = desired[i];
      if (!view) continue;
      try {
        contentView.addChildView(view);
      } catch {
        // ignore
      }
    }
    // Re-adding an attached WebContentsView on macOS can drop AppKit firstResponder.
    // Restore native focus if the active pane held focus immediately before reordering.
    if (
      wasActivePaneFocused &&
      activePaneId &&
      this.isWindowFocused() &&
      !this.paneViews.isPaneFocused(activePaneId) &&
      !this.commandBar.isOpen() &&
      !this.settingsOverlay.isOpen() &&
      !this.extensionsManagerState?.open &&
      !this.pendingExtensionInstall &&
      !snapshot.pendingWebAuthnAccountPrompt &&
      !snapshot.pendingWebAuthnHybridPrompt &&
      !this.isPaneHeaderFocused() &&
      !this.isFloatingChromeFocused()
    ) {
      this.paneViews.focusPaneView(activePaneId);
    }
  }

  private handleDragChange(state: DragOverlaySnapshot | null): void {
    if (this.disposed) return;
    const active = state !== null && state.active;
    const isLinkDragActive = Boolean(active && state?.dragKind === 'link');
    this.paneViews.broadcastLinkDragOverlayActive(isLinkDragActive);
    if (active && this.commandBar.isOpen()) {
      this.commandBar.close({ immediate: true, restoreFocus: false });
    }
    if (active) {
      this.setHoveredLinkUrl(null);
    }
    if (!active) {
      this.clearPendingLinkDragEnd();
      this.lastOverlayLinkDragAt = 0;
      this.altKeyHeldFromKeyboard = null;
      this.overlay.update(null);
    }
    if (active !== this.dragActive) {
      this.dragActive = active;
      // Keep live pane WebContentsViews mounted and visible underneath the
      // semi-transparent drag overlay; only hide/detach the floating header.
      this.header.setDragActive(active);
      this.refresh(false);
    }
    if (active && state) {
      this.overlay.update(state);
    }
  }

  private resetTrafficLightState(): void {
    this.trafficLightState = resetTrafficLightState();
    this.trafficLightMode = null;
    this.trafficLightVisible = null;
    this.trafficLightPosition = null;
  }

  private syncTrafficLightPosition(mode: TabBarMode): void {
    const next = syncWindowTrafficLights(
      this.window as unknown as TrafficLightWindowLike,
      mode,
      this.trafficLightState,
      {
        isFullScreen: this.isFullScreen || this.htmlFullScreenPaneId !== null,
        onWarn: (message) => {
          if (!this.trafficLightWarned) {
            this.trafficLightWarned = true;
            this.log(message);
          }
        },
      },
    );
    this.trafficLightState = next;
    this.trafficLightMode = next.mode;
    this.trafficLightVisible = next.visible;
    this.trafficLightPosition = next.position;
  }

  private isModalOverlayBlockingNavigation(): boolean {
    return Boolean(
      this.dragActive ||
        this.commandBar.isOpen() ||
        this.settingsOverlay.isOpen() ||
        this.extensionsManagerState?.open ||
        this.extensionPopup.isOpen() ||
        Boolean(this.pendingExtensionInstall) ||
        this.getActiveHttpAuthPrompt() ||
        this.getActiveWebAuthnAccountPrompt() ||
        this.getActiveWebAuthnHybridPrompt(),
    );
  }

  private attachGlobalKeyboardHandler(wc: WebContents): void {
    wc.on('before-input-event', (event, input) => {
      // Belt-and-suspenders pane focus sync: if keyboard input arrives inside a
      // live web pane whose `activePaneId` drifted out of sync (and no modal
      // overlay is open), immediately bring `WorkspaceController.activePaneId`
      // in sync with the pane receiving input.
      if (
        input.type === 'keyDown' &&
        !this.dragActive &&
        !this.commandBar.isOpen() &&
        !this.settingsOverlay.isOpen() &&
        !this.extensionsManagerState?.open &&
        this.topPopoverState.kind === 'none'
      ) {
        const inputPaneId = this.paneViews.getPaneIdForWebContents(wc);
        if (inputPaneId) {
          this.paneViews.recordUserInteraction(inputPaneId);
          if (this.controller.getSnapshot().activePaneId !== inputPaneId) {
            this.controller.focusPane(inputPaneId);
          }
        }
      }
      const mod = input.meta || input.control;
      const isEscape =
        input.type === 'keyDown' && (input.key === 'Escape' || input.key === 'Esc');

      // Never swallow Escape while HTML5 fullscreen is active so Chromium exits
      // fullscreen video reliably.
      if (isEscape && !shouldConsumeEscapeInMainWindow(this.htmlFullScreenPaneId)) {
        return;
      }

      // When `#top-popover` is showing `password-autofill` without stealing typing
      // focus from the web page `<input>`, pressing ArrowDown/ArrowUp hands keyboard
      // control to `#top-popover` so Arrow/Enter/Escape navigate & fill seamlessly.
      if (
        input.type === 'keyDown' &&
        !mod &&
        !input.alt &&
        !input.shift &&
        (input.key === 'ArrowDown' || input.key === 'ArrowUp') &&
        this.topPopoverState.kind === 'password-autofill' &&
        !this.isModalOverlayBlockingNavigation() &&
        !this.topPopoverOverlay.isSender(wc)
      ) {
        event.preventDefault();
        this.passwordAutofillKeyboardFocused = true;
        this.topPopoverOverlay.focus();
        return;
      }

      // ⌘N: open a new Tilde window from anywhere (including focused web panes).
      if (
        input.type === 'keyDown' &&
        mod &&
        !input.alt &&
        !input.shift &&
        input.key.toLowerCase() === 'n'
      ) {
        event.preventDefault();
        this.requestNewWindow();
        return;
      }

      // ⌘T: open a new blank/default tab and focus its address bar.
      if (
        input.type === 'keyDown' &&
        mod &&
        !input.alt &&
        !input.shift &&
        (input.code === 'KeyT' || input.key.toLowerCase() === 't') &&
        !this.isModalOverlayBlockingNavigation()
      ) {
        event.preventDefault();
        this.createTab();
        return;
      }

      // ⌘D / ⇧⌘D: open a new split pane (right / down) and focus its address bar.
      if (
        input.type === 'keyDown' &&
        mod &&
        !input.alt &&
        (input.code === 'KeyD' || input.key.toLowerCase() === 'd') &&
        !this.isModalOverlayBlockingNavigation()
      ) {
        event.preventDefault();
        this.splitActivePane(input.shift ? 'bottom' : 'right');
        return;
      }

      // ⌘L: focus the inline URL bar on the active pane.
      if (
        input.type === 'keyDown' &&
        mod &&
        !input.alt &&
        !input.shift &&
        (input.code === 'KeyL' || input.key.toLowerCase() === 'l') &&
        !this.isModalOverlayBlockingNavigation()
      ) {
        event.preventDefault();
        this.focusActiveUrlBar();
        return;
      }

      // ⇧⌘W: close the current window.
      if (
        input.type === 'keyDown' &&
        mod &&
        !input.alt &&
        input.shift &&
        input.key.toLowerCase() === 'w'
      ) {
        event.preventDefault();
        this.closeWindow();
        return;
      }

      // ⌘K: toggle Command Bar from anywhere (even inside web pane inputs).
      if (
        input.type === 'keyDown' &&
        mod &&
        !input.alt &&
        !input.shift &&
        input.key.toLowerCase() === 'k'
      ) {
        event.preventDefault();
        this.toggleCommandBar();
        return;
      }

      // ⌘,: open Settings overlay.
      if (
        input.type === 'keyDown' &&
        mod &&
        !input.alt &&
        !input.shift &&
        (input.key === ',' || input.code === 'Comma')
      ) {
        event.preventDefault();
        this.openSettings();
        return;
      }

      // ⇧⌘⌫: open Clear Browsing Data (Privacy section in Settings).
      if (
        input.type === 'keyDown' &&
        mod &&
        !input.alt &&
        input.shift &&
        (input.key === 'Backspace' || input.code === 'Backspace')
      ) {
        event.preventDefault();
        this.openSettings('privacy');
        return;
      }

      // ⌘P: print active pane.
      if (
        input.type === 'keyDown' &&
        mod &&
        !input.alt &&
        !input.shift &&
        (input.code === 'KeyP' || input.key.toLowerCase() === 'p')
      ) {
        event.preventDefault();
        void this.printPane();
        return;
      }

      // ⌥⌘U: view page source of active pane.
      if (
        input.type === 'keyDown' &&
        mod &&
        input.alt &&
        !input.shift &&
        (input.code === 'KeyU' || input.key.toLowerCase() === 'u')
      ) {
        event.preventDefault();
        this.viewPaneSource();
        return;
      }

      // ⇧⌘C: copy current pane URL.
      if (
        input.type === 'keyDown' &&
        mod &&
        !input.alt &&
        input.shift &&
        (input.code === 'KeyC' || input.key.toLowerCase() === 'c')
      ) {
        event.preventDefault();
        this.copyPaneUrl();
        return;
      }

      // ⇧⌘↵: toggle zoom on active pane.
      if (
        input.type === 'keyDown' &&
        mod &&
        !input.alt &&
        input.shift &&
        (input.key === 'Enter' || input.code === 'Enter' || input.code === 'NumpadEnter')
      ) {
        event.preventDefault();
        this.toggleZoomPane();
        return;
      }

      // ⇧⌘=: equalize split sizes in active tab.
      if (
        input.type === 'keyDown' &&
        mod &&
        !input.alt &&
        input.shift &&
        (input.code === 'Equal' || input.key === '=' || input.key === '+')
      ) {
        event.preventDefault();
        this.equalizeSplits();
        return;
      }

      // ⌘R: reload active pane (handled in before-input-event so web pages
      // cannot swallow it and real Meta+R input matches macOS Cmd+R).
      if (
        input.type === 'keyDown' &&
        mod &&
        !input.alt &&
        !input.shift &&
        (input.code === 'KeyR' || input.key.toLowerCase() === 'r')
      ) {
        event.preventDefault();
        this.reloadActivePane();
        return;
      }

      // ⇧⌘R: hard reload active pane ignoring HTTP cache (handled in
      // before-input-event so web pages cannot swallow it and real
      // Shift+Meta+R input matches macOS Shift+Cmd+R).
      if (
        input.type === 'keyDown' &&
        mod &&
        !input.alt &&
        input.shift &&
        (input.code === 'KeyR' || input.key.toLowerCase() === 'r')
      ) {
        event.preventDefault();
        this.hardReloadActivePane();
        return;
      }

      // ⌥⌘R: rotate split orientation of active pane.
      if (
        input.type === 'keyDown' &&
        mod &&
        input.alt &&
        !input.shift &&
        (input.code === 'KeyR' || input.key.toLowerCase() === 'r')
      ) {
        event.preventDefault();
        this.rotateSplit();
        return;
      }

      // ⇧⌥⌘←/→/↑/↓: swap active pane with directional neighbor.
      if (input.type === 'keyDown' && mod && input.alt && input.shift) {
        if (input.key === 'ArrowLeft') {
          event.preventDefault();
          this.swapPane('left');
          return;
        }
        if (input.key === 'ArrowRight') {
          event.preventDefault();
          this.swapPane('right');
          return;
        }
        if (input.key === 'ArrowUp') {
          event.preventDefault();
          this.swapPane('up');
          return;
        }
        if (input.key === 'ArrowDown') {
          event.preventDefault();
          this.swapPane('down');
          return;
        }
      }

      // ⌥⌘←/→/↑/↓: focus closest and most overlapping pane in direction within active tab.
      if (
        input.type === 'keyDown' &&
        mod &&
        input.alt &&
        !input.shift &&
        !input.control &&
        !this.isModalOverlayBlockingNavigation()
      ) {
        if (input.key === 'ArrowLeft' || input.code === 'ArrowLeft') {
          event.preventDefault();
          this.focusPaneInDirection('left');
          return;
        }
        if (input.key === 'ArrowRight' || input.code === 'ArrowRight') {
          event.preventDefault();
          this.focusPaneInDirection('right');
          return;
        }
        if (input.key === 'ArrowUp' || input.code === 'ArrowUp') {
          event.preventDefault();
          this.focusPaneInDirection('up');
          return;
        }
        if (input.key === 'ArrowDown' || input.code === 'ArrowDown') {
          event.preventDefault();
          this.focusPaneInDirection('down');
          return;
        }
      }

      // ⌃⇥ / ⌃⇧⇥: cycle to next / previous tab in visible tab order.
      if (
        input.type === 'keyDown' &&
        input.control &&
        !input.meta &&
        !input.alt &&
        (input.key === 'Tab' || input.code === 'Tab') &&
        !this.isModalOverlayBlockingNavigation()
      ) {
        event.preventDefault();
        this.cycleTab(input.shift ? -1 : 1);
        return;
      }

      // ⌘1–⌘9: jump to 1st–8th tab in visible tab order (⌘9 jumps to last tab).
      if (
        input.type === 'keyDown' &&
        mod &&
        !input.alt &&
        !input.shift &&
        !input.control &&
        !this.isModalOverlayBlockingNavigation()
      ) {
        const digitMatch = /^Digit([1-9])$/.exec(input.code) ?? /^([1-9])$/.exec(input.key);
        if (digitMatch) {
          event.preventDefault();
          this.selectTabByIndex(Number(digitMatch[1]));
          return;
        }
      }

      // ⌘⇧F: float active tiled pane or dock active floating pane.
      if (
        input.type === 'keyDown' &&
        mod &&
        !input.alt &&
        input.shift &&
        input.key.toLowerCase() === 'f'
      ) {
        event.preventDefault();
        this.toggleFloatActivePane();
        return;
      }

      // ⌘F: open per-pane Find in Page.
      if (
        input.type === 'keyDown' &&
        mod &&
        !input.alt &&
        !input.shift &&
        input.key.toLowerCase() === 'f'
      ) {
        event.preventDefault();
        this.openFindInPage();
        return;
      }

      // ⌘G / ⇧⌘G: next / previous Find in Page match when find bar is open.
      if (
        input.type === 'keyDown' &&
        mod &&
        !input.alt &&
        input.key.toLowerCase() === 'g' &&
        this.findState?.open
      ) {
        event.preventDefault();
        this.stepFindInPage(!input.shift);
        return;
      }

      // ⌥⌘I: toggle companion-split DevTools for the active pane; ⇧⌥⌘I toggles detached DevTools.
      if (
        input.type === 'keyDown' &&
        mod &&
        input.alt &&
        (input.code === 'KeyI' || input.key.toLowerCase() === 'i')
      ) {
        event.preventDefault();
        this.toggleDevToolsActivePane(input.shift ? 'detached' : 'companion-split');
        return;
      }

      // ⇧⌘T: reopen last closed tab or pane.
      if (
        input.type === 'keyDown' &&
        mod &&
        !input.alt &&
        input.shift &&
        input.key.toLowerCase() === 't'
      ) {
        event.preventDefault();
        this.reopenLastClosed();
        return;
      }

      // ⌘B: toggle bookmark on active pane.
      if (
        input.type === 'keyDown' &&
        mod &&
        !input.alt &&
        !input.shift &&
        input.key.toLowerCase() === 'b'
      ) {
        event.preventDefault();
        this.toggleBookmark();
        return;
      }

      // ⌘= / ⌘+ / ⌘- / ⌘0: per-pane zoom.
      if (input.type === 'keyDown' && mod && !input.alt && !input.shift) {
        if (input.key === '=' || input.key === '+' || input.code === 'Equal') {
          event.preventDefault();
          this.zoomInActivePane();
          return;
        }
        if (input.key === '-' || input.key === '_') {
          event.preventDefault();
          this.zoomOutActivePane();
          return;
        }
        if (input.key === '0') {
          event.preventDefault();
          this.resetZoomActivePane();
          return;
        }
      }

      // Esc dismisses top-layer overlays in strict top-to-bottom z-order.
      if (isEscape) {
        if (this.commandBar.isOpen()) {
          event.preventDefault();
          this.closeCommandBar();
          return;
        }
        if (this.settingsOverlay.isOpen()) {
          event.preventDefault();
          this.closeSettings();
          return;
        }
        if (this.extensionPopup.isOpen()) {
          event.preventDefault();
          this.closeExtensionPopup(true);
          return;
        }
        if (this.extensionsManagerState?.open) {
          event.preventDefault();
          this.closeExtensionsManager();
          return;
        }
        if (this.pendingExtensionInstall) {
          event.preventDefault();
          if (this.webStoreCoordinator.isActiveCancellable()) {
            this.cancelWebStoreInstall(this.pendingExtensionInstall.requestId);
          }
          return;
        }
        const activeWebAuthnHybridPrompt = this.getActiveWebAuthnHybridPrompt();
        if (activeWebAuthnHybridPrompt) {
          event.preventDefault();
          this.cancelWebAuthnHybrid(activeWebAuthnHybridPrompt.requestId);
          return;
        }
        const activeWebAuthnPrompt = this.getActiveWebAuthnAccountPrompt();
        if (activeWebAuthnPrompt) {
          event.preventDefault();
          this.respondWebAuthnAccount(activeWebAuthnPrompt.requestId, null);
          return;
        }
        const activeHttpAuth = this.getActiveHttpAuthPrompt();
        if (activeHttpAuth) {
          event.preventDefault();
          this.respondHttpAuth(activeHttpAuth.id, '', '', true);
          return;
        }
        const activePermission = this.getActivePermissionPrompt();
        if (activePermission) {
          event.preventDefault();
          this.respondPermissionPrompt(activePermission.id, 'deny', false);
          return;
        }
        if (this.topPopoverState.kind !== 'none') {
          event.preventDefault();
          const closingKind = this.topPopoverState.kind;
          const closingPaneId = this.topPopoverState.paneId;
          this.closeTopPopover();
          if (closingKind === 'url-autocomplete' || closingKind === 'password-autofill') {
            const targetPaneId = closingPaneId || this.controller.getSnapshot().activePaneId;
            if (targetPaneId) {
              this.paneViews.focusPaneView(targetPaneId);
            }
          }
          return;
        }
        const activePasswordSave = this.getActivePasswordSavePrompt();
        if (activePasswordSave) {
          event.preventDefault();
          this.respondPasswordSavePrompt(activePasswordSave.promptId, 'dismiss');
          return;
        }
        if (this.findState?.open) {
          event.preventDefault();
          this.stopFindInPage(undefined, true);
          return;
        }
      }

      // Armed in-app link drag: Esc cancels, Alt immediately wakes overlay anywhere.
      if (this.armedLinkDrag) {
        if (input.type === 'keyDown' && (input.key === 'Escape' || input.key === 'Esc')) {
          event.preventDefault();
          this.linkDragCanceledByEscape = true;
          this.clearArmedLinkDrag();
          return;
        }
        if (input.key === 'Alt') {
          const nextAlt = input.type === 'keyDown' ? true : Boolean(input.alt);
          this.altKeyHeldFromKeyboard = nextAlt;
          this.armedLinkDrag.altPressed = nextAlt;
          if (nextAlt) {
            this.maybeActivateArmedLinkDrag(this.armedLinkDrag.lastPointer, true);
          }
          return;
        }
      }

      // Manifest-declared Chrome extension commands (only when no Tilde core shortcut matched
      // and no drag / modal overlay / HTML fullscreen is active).
      if (
        !this.dragActive &&
        !this.isModalOverlayBlockingNavigation() &&
        !this.htmlFullScreenPaneId &&
        this.tryDispatchExtensionCommand(input)
      ) {
        event.preventDefault();
        return;
      }

      const drag = this.controller.getDragState();
      if (!drag || !drag.active) return;

      if (input.type === 'keyDown' && (input.key === 'Escape' || input.key === 'Esc')) {
        event.preventDefault();
        this.linkDragCanceledByEscape = true;
        this.clearPendingLinkDragEnd();
        this.controller.cancelPaneDrag();
        return;
      }

      if (drag.dragKind === 'link') {
        if (input.key === 'Alt') {
          const nextAlt = input.type === 'keyDown' ? true : Boolean(input.alt);
          this.altKeyHeldFromKeyboard = nextAlt;
          if (nextAlt !== Boolean(drag.altPressed)) {
            this.controller.updateLinkDrag(drag.pointer.x, drag.pointer.y, nextAlt);
          }
        }
        return;
      }

      if (input.key === 'Shift') {
        const nextShift = input.type === 'keyDown' ? true : Boolean(input.shift);
        if (nextShift !== drag.shiftPressed) {
          this.controller.updatePaneDrag(
            drag.pointer.x,
            drag.pointer.y,
            nextShift,
            Boolean(drag.altPressed),
          );
        }
        return;
      }

      if (input.key === 'Alt') {
        const nextAlt = input.type === 'keyDown' ? true : Boolean(input.alt);
        if (nextAlt !== Boolean(drag.altPressed)) {
          this.controller.updatePaneDrag(
            drag.pointer.x,
            drag.pointer.y,
            drag.shiftPressed,
            nextAlt,
          );
        }
      }
    });
  }

  private tryDispatchExtensionCommand(input: ChromeCommandKeyboardInput): boolean {
    if (this.disposed || !this.extensionManager) return false;
    const ses = this.getBrowsingSession();
    if (!ses) return false;
    const candidates: ExtensionCommandCandidate[] = [];
    for (const ext of this.extensionManager.listExtensions()) {
      if (this.extensionManager.getWebStoreStatus(ext.id) !== 'enabled') continue;
      const commands = this.extensionManager.getExtensionCommands(ext.id);
      if (commands.length === 0) continue;
      candidates.push({ id: ext.id, enabled: true, commands });
    }
    if (candidates.length === 0) return false;
    const matched = findMatchingExtensionCommand(input, candidates);
    if (!matched) return false;

    if (
      matched.commandName === '_execute_action' ||
      matched.commandName === '_execute_browser_action' ||
      matched.commandName === '_execute_page_action'
    ) {
      void this.openExtensionPopup(matched.extensionId);
      return true;
    }

    const activeTabInfo = this.getActiveChromeTabInfo();
    chromeExtensionBridgeRegistry.sendEventToExtension(ses, matched.extensionId, 'commands.onCommand', [
      matched.commandName,
      ...(activeTabInfo ? [activeTabInfo] : []),
    ]);
    return true;
  }

  private dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearCrossWindowPaneDragPreview();
    mainWindowRegistry.unregister(this);
    try {
      this.unregisterExtensionHost();
    } catch {
      // ignore
    }
    this.clearArmedLinkDrag();
    this.clearPendingLinkDragEnd();
    this.clearPasswordBlurDismissTimer();
    if (this.showFallbackTimer) {
      clearTimeout(this.showFallbackTimer);
      this.showFallbackTimer = null;
    }
    for (const timer of this.toastTimers.values()) {
      clearTimeout(timer);
    }
    this.toastTimers.clear();
    this.stopLayoutAnimation();
    try {
      this.unsubscribeState();
    } catch {
      // ignore
    }
    try {
      this.unsubscribeDrag();
    } catch {
      // ignore
    }
    try {
      this.unsubscribeExtensions();
    } catch {
      // ignore
    }
    try {
      this.unsubscribeExtensionLifecycle();
    } catch {
      // ignore
    }
    this.webStoreCoordinator.dispose();
    try {
      this.unsubscribeDownloads();
    } catch {
      // ignore
    }
    try {
      this.unsubscribeSettings();
    } catch {
      // ignore
    }
    try {
      this.unsubscribePermissions();
    } catch {
      // ignore
    }
    try {
      this.unsubscribePasswords();
    } catch {
      // ignore
    }
    if (this.passwordManager) {
      for (const paneId of this.controller.getAllPaneIds()) {
        try {
          this.passwordManager.cancelForPane(paneId);
        } catch {
          // ignore
        }
      }
    }
    try {
      this.unsubscribeWebAuthn();
    } catch {
      // ignore
    }
    try {
      this.unsubscribeWebAuthnHybrid();
    } catch {
      // ignore
    }
    try {
      this.webAuthnManager?.cancelForWindow(this.windowId);
    } catch {
      // ignore
    }
    try {
      this.unsubscribeTranslation();
    } catch {
      // ignore
    }
    if (this.translationService) {
      for (const paneId of this.controller.getAllPaneIds()) {
        try {
          this.translationService.handlePaneClosed(paneId);
        } catch {
          // ignore
        }
      }
    }
    this.extensionPopup.dispose();
    this.commandBar.dispose();
    this.findBar.dispose();
    this.extensionsManagerOverlay.dispose();
    this.settingsOverlay.dispose();
    this.topPopoverOverlay.dispose();
    this.passiveHud.dispose();
    this.swipeIndicator.dispose();
    if (this.ownsDownloadManager) {
      this.downloads.dispose();
    }
    this.overlay.destroy();
    this.header.dispose();
    this.floatingChrome.disposeAll();
    this.paneViews.disposeAll();
    const wc = this.chromeView.webContents;
    if (!wc.isDestroyed()) {
      try {
        wc.close();
      } catch {
        // ignore
      }
    }
  }
}

/** Canonical alias for multi-window architecture consumers. */
export { MainWindow as MainWindowController };

/** Re-export origin verification helpers for tests and IPC consumers. */
export {
  assertChromeWebStoreIpcEvent,
  CHROME_WEBSTORE_ORIGIN,
  isChromeWebStoreOrigin,
  verifyChromeWebStoreIpcEvent,
};

// ---------------------------------------------------------------------------
// Multi-window registry & per-sender IPC registration
// ---------------------------------------------------------------------------

export interface ProfileIpcHandlers {
  listProfiles(): Promise<ProfileSummary[]> | ProfileSummary[];
  createProfile(input: CreateProfileInput): Promise<ProfileSummary> | ProfileSummary;
  updateProfile(
    profileId: string,
    patch: UpdateProfileInput,
  ): Promise<ProfileSummary> | ProfileSummary;
  deleteProfile(profileId: string): Promise<boolean> | boolean;
  switchProfile(profileId: string): Promise<void> | void;
  openProfileWindow(profileId: string): Promise<void> | void;
}

export interface UpdateIpcHandlers {
  getUpdateStatus(): UpdateStatusSnapshot;
  checkForUpdates(): Promise<UpdateStatusSnapshot> | UpdateStatusSnapshot;
  quitAndInstallUpdate(): Promise<boolean> | boolean;
  cancelUpdateDownload?(): Promise<boolean> | boolean;
}

export const mainWindowRegistry = new WindowRegistry<MainWindow, WebContents>();
let ipcRegistered = false;
let profileIpcHandlers: ProfileIpcHandlers | null = null;
let updateIpcHandlers: UpdateIpcHandlers | null = null;

export function setProfileIpcHandlers(handlers: ProfileIpcHandlers | null): void {
  profileIpcHandlers = handlers;
}

export function setUpdateIpcHandlers(handlers: UpdateIpcHandlers | null): void {
  updateIpcHandlers = handlers;
}

export function setActiveMainWindow(win: MainWindow | null): void {
  if (!win) return;
  if (!mainWindowRegistry.getWindowById(win.windowId)) {
    mainWindowRegistry.register(win);
  } else {
    mainWindowRegistry.setFocused(win);
  }
}

export function getActiveMainWindow(): MainWindow | null {
  return mainWindowRegistry.getFocusedWindow();
}

function shellHandler<Args extends unknown[], Result>(
  handler: (win: MainWindow, ...args: Args) => Result,
): (event: IpcMainInvokeEvent, ...args: Args) => Result {
  return (event, ...args) => {
    if (mainWindowRegistry.size === 0) {
      throw new Error('Tilde main window is not open');
    }
    const win = mainWindowRegistry.resolveShellWindow(event.sender);
    if (!win) {
      throw new Error('Rejected shell IPC from untrusted sender');
    }
    return handler(win, ...args);
  };
}

export function registerShellIpcHandlers(): void {
  if (ipcRegistered) return;
  ipcRegistered = true;

  const sanitizeOptionalDockDirection = (value: unknown): DockDirection | undefined =>
    value === 'left' || value === 'right' || value === 'top' || value === 'bottom'
      ? value
      : undefined;

  const sanitizeOptionalRect = (value: unknown): Rect | undefined => {
    if (!value || typeof value !== 'object') return undefined;
    const record = value as Partial<Rect>;
    if (
      typeof record.x !== 'number' ||
      typeof record.y !== 'number' ||
      typeof record.width !== 'number' ||
      typeof record.height !== 'number' ||
      !Number.isFinite(record.x) ||
      !Number.isFinite(record.y) ||
      !Number.isFinite(record.width) ||
      !Number.isFinite(record.height)
    ) {
      return undefined;
    }
    return { x: record.x, y: record.y, width: record.width, height: record.height };
  };

  const sanitizeOptionalUrlSuggestions = (value: unknown): UrlSuggestion[] | undefined => {
    if (!Array.isArray(value)) return undefined;
    const validKinds = new Set<UrlSuggestion['kind']>([
      'pane',
      'tab',
      'bookmark',
      'history',
      'url',
      'search',
    ]);
    const out: UrlSuggestion[] = [];
    const seenIds = new Set<string>();
    for (const raw of value) {
      if (out.length >= 8) break;
      if (!raw || typeof raw !== 'object') continue;
      const rec = raw as Record<string, unknown>;
      const id = asOptionalString(rec.id);
      const kind = rec.kind as UrlSuggestion['kind'];
      const title = asOptionalString(rec.title);
      const url = asOptionalString(rec.url);
      if (!id || seenIds.has(id) || !validKinds.has(kind) || title === undefined || url === undefined) continue;
      seenIds.add(id);
      out.push({
        id,
        kind,
        title,
        url,
        ...(asOptionalString(rec.faviconUrl) ? { faviconUrl: asOptionalString(rec.faviconUrl) } : {}),
        ...(asOptionalString(rec.badge) ? { badge: asOptionalString(rec.badge) } : {}),
        ...(asOptionalString(rec.paneId) ? { paneId: asOptionalString(rec.paneId) } : {}),
        ...(asOptionalString(rec.tabId) ? { tabId: asOptionalString(rec.tabId) } : {}),
        ...(typeof rec.score === 'number' && Number.isFinite(rec.score) ? { score: rec.score } : {}),
      });
    }
    return out;
  };

  const S = IPC_CHANNELS.shell;

  ipcMain.handle(
    S.getState,
    shellHandler((win) => win.getPresentedSnapshot()),
  );

  ipcMain.handle(
    S.createTab,
    shellHandler((win, options?: unknown) => {
      win.createTab(sanitizeCreateTabOptions(options)?.url);
    }),
  );

  ipcMain.handle(
    S.selectTab,
    shellHandler((win, tabId: unknown) => {
      if (win.getTopPopoverState().kind === 'url-autocomplete') {
        win.closeTopPopover();
      }
      win.selectTab(asString(tabId));
    }),
  );

  ipcMain.handle(
    S.closeTab,
    shellHandler((win, tabId: unknown) => {
      win.controller.closeTab(asOptionalString(tabId));
    }),
  );

  ipcMain.handle(
    S.toggleTabBar,
    shellHandler((win) => {
      win.controller.toggleTabBar();
    }),
  );

  ipcMain.handle(
    S.toggleTabBarOrientation,
    shellHandler((win) => {
      win.controller.toggleTabBarOrientation();
    }),
  );

  ipcMain.handle(
    S.setTabBarMode,
    shellHandler((win, mode: unknown) => {
      if (mode === 'hidden' || mode === 'top' || mode === 'side') {
        win.controller.setTabBarMode(mode);
      }
    }),
  );

  ipcMain.handle(
    S.resizeSidebar,
    shellHandler((win, width: unknown) => {
      win.runInstantLayout(() => {
        win.controller.resizeSidebar(asFiniteNumber(width, LAYOUT.sidebarWidth));
      });
    }),
  );

  ipcMain.handle(
    S.focusPane,
    shellHandler((win, paneId: unknown) => {
      const id = asString(paneId);
      const topPopover = win.getTopPopoverState();
      const editingSamePaneUrl =
        topPopover.kind === 'url-autocomplete' && topPopover.paneId === id;
      const closingAutocomplete =
        topPopover.kind === 'url-autocomplete' && !editingSamePaneUrl;
      if (closingAutocomplete) {
        win.closeTopPopover();
      }
      win.controller.focusPane(id);
      // A click in the floating titlebar, floating chrome, or while editing this
      // pane's URL must keep keyboard focus in the shell view; activating a
      // suggestion to jump to another pane focuses that pane's web view.
      if (
        closingAutocomplete ||
        (!editingSamePaneUrl && !win.isPaneHeaderFocused() && !win.isFloatingChromeFocused())
      ) {
        win.paneViews.focusPaneView(id);
      }
    }),
  );

  ipcMain.handle(
    S.navigatePane,
    shellHandler((win, paneId: unknown, input: unknown) => {
      win.navigatePane(asString(paneId), asString(input));
    }),
  );

  ipcMain.handle(
    S.reloadPane,
    shellHandler((win, paneId: unknown, options?: unknown) => {
      const ignoreCache =
        typeof options === 'object' &&
        options !== null &&
        (options as { ignoreCache?: unknown }).ignoreCache === true;
      win.paneViews.reload(asString(paneId), ignoreCache ? { ignoreCache: true } : undefined);
    }),
  );

  ipcMain.handle(
    S.goBack,
    shellHandler((win, paneId: unknown) => {
      win.paneViews.goBack(asString(paneId));
    }),
  );

  ipcMain.handle(
    S.goForward,
    shellHandler((win, paneId: unknown) => {
      win.paneViews.goForward(asString(paneId));
    }),
  );

  ipcMain.handle(
    S.splitPane,
    shellHandler((win, paneId: unknown, direction: unknown, url?: unknown) => {
      win.splitPane(
        asString(paneId),
        sanitizeDockDirection(direction),
        asOptionalString(url),
      );
    }),
  );

  ipcMain.handle(
    S.closePane,
    shellHandler((win, paneId: unknown) => {
      win.controller.closePane(asString(paneId));
    }),
  );

  ipcMain.handle(
    S.resizeGutter,
    shellHandler((win, splitPath: unknown, deltaPx: unknown) => {
      win.runInstantLayout(() => {
        win.controller.resizeGutter(asString(splitPath), asFiniteNumber(deltaPx, 0));
      });
    }),
  );

  ipcMain.handle(
    S.startPaneDrag,
    shellHandler((win, paneId: unknown, pointerX: unknown, pointerY: unknown) => {
      win.controller.beginPaneDrag(
        asString(paneId),
        asFiniteNumber(pointerX, 0),
        asFiniteNumber(pointerY, 0),
      );
    }),
  );

  ipcMain.handle(
    S.updatePaneDrag,
    shellHandler(
      (
        win,
        pointerX: unknown,
        pointerY: unknown,
        shiftPressed?: unknown,
        altPressed?: unknown,
      ) => {
        win.handlePaneDragUpdate(
          asFiniteNumber(pointerX, 0),
          asFiniteNumber(pointerY, 0),
          shiftPressed === true,
          altPressed === true,
        );
      },
    ),
  );

  ipcMain.handle(
    S.endPaneDrag,
    shellHandler((win, commit?: unknown) => {
      win.handlePaneDragEnd(commit === true);
    }),
  );

  ipcMain.handle(
    S.startLinkDrag,
    shellHandler((win, rawPayload?: unknown) => {
      if (!rawPayload || typeof rawPayload !== 'object') return;
      const record = rawPayload as Record<string, unknown>;
      win.handleShellStartLinkDrag({
        url: asOptionalString(record.url),
        uriList: asOptionalString(record.uriList),
        plainText: asOptionalString(record.plainText),
        title: asOptionalString(record.title),
        pointerX: asFiniteNumber(record.pointerX, 0),
        pointerY: asFiniteNumber(record.pointerY, 0),
        altPressed: record.altPressed === true,
        isExternal: record.isExternal !== false,
      });
    }),
  );

  ipcMain.handle(
    S.endLinkDrag,
    shellHandler((win, commit?: unknown, rawPayload?: unknown) => {
      const drag = win.controller.getDragState();
      if (!drag?.active || drag.dragKind !== 'link') return;
      let payload: LinkDropPayload | undefined;
      if (rawPayload && typeof rawPayload === 'object') {
        const record = rawPayload as Record<string, unknown>;
        payload = {
          url: asOptionalString(record.url),
          uriList: asOptionalString(record.uriList),
          plainText: asOptionalString(record.plainText),
          title: asOptionalString(record.title),
          pointerX:
            typeof record.pointerX === 'number' && Number.isFinite(record.pointerX)
              ? record.pointerX
              : undefined,
          pointerY:
            typeof record.pointerY === 'number' && Number.isFinite(record.pointerY)
              ? record.pointerY
              : undefined,
          altPressed: typeof record.altPressed === 'boolean' ? record.altPressed : undefined,
        };
      }
      win.handleEndLinkDrag(commit === true, payload);
    }),
  );

  ipcMain.handle(
    S.togglePaneHeaderAutoHide,
    shellHandler((win) => {
      win.togglePaneHeaderAutoHide();
    }),
  );

  ipcMain.handle(
    S.setPaneHeaderAutoHide,
    shellHandler((win, enabled: unknown) => {
      win.setPaneHeaderAutoHide(enabled === true);
    }),
  );

  ipcMain.handle(
    S.holdPaneHeader,
    shellHandler((win, hold: unknown) => {
      win.holdPaneHeader(hold === true);
    }),
  );

  ipcMain.handle(
    S.floatPane,
    shellHandler((win, paneId: unknown, rect?: unknown) => {
      win.controller.floatPane(asString(paneId), sanitizeOptionalRect(rect));
    }),
  );

  ipcMain.handle(
    S.dockFloatingPane,
    shellHandler((win, paneId: unknown, targetPaneId?: unknown, direction?: unknown) => {
      win.controller.dockFloatingPane(
        asString(paneId),
        asOptionalString(targetPaneId),
        sanitizeOptionalDockDirection(direction),
      );
    }),
  );

  ipcMain.handle(
    S.moveFloatingPane,
    shellHandler((win, paneId: unknown, x: unknown, y: unknown) => {
      win.runInstantLayout(() => {
        win.controller.moveFloatingPane(
          asString(paneId),
          asFiniteNumber(x, 0),
          asFiniteNumber(y, 0),
        );
      });
    }),
  );

  ipcMain.handle(
    S.resizeFloatingPane,
    shellHandler((win, paneId: unknown, rect: unknown) => {
      const sanitized = sanitizeOptionalRect(rect);
      if (!sanitized) return;
      win.runInstantLayout(() => {
        win.controller.resizeFloatingPane(asString(paneId), sanitized);
      });
    }),
  );

  ipcMain.handle(
    S.focusFloatingPane,
    shellHandler((win, paneId: unknown) => {
      const id = asString(paneId);
      win.controller.focusFloatingPane(id);
      if (!win.isFloatingChromeFocused()) {
        win.paneViews.focusPaneView(id);
      }
    }),
  );

  ipcMain.handle(
    S.setFloatingPaneAlwaysOnTop,
    shellHandler((win, paneId: unknown, alwaysOnTop: unknown) => {
      win.controller.setFloatingPaneAlwaysOnTop(asString(paneId), alwaysOnTop === true);
    }),
  );

  ipcMain.handle(
    S.openCommandBar,
    shellHandler((win, initialQuery?: unknown) => {
      win.openCommandBar(asOptionalString(initialQuery));
    }),
  );

  ipcMain.handle(
    S.closeCommandBar,
    shellHandler((win) => {
      win.closeCommandBar();
    }),
  );

  ipcMain.handle(
    S.reopenLastClosed,
    shellHandler((win) => {
      win.reopenLastClosed();
    }),
  );

  ipcMain.handle(
    S.openFindInPage,
    shellHandler((win, paneId?: unknown) => {
      win.openFindInPage(asOptionalString(paneId));
    }),
  );

  ipcMain.handle(
    S.findInPage,
    shellHandler((win, paneId: unknown, query: unknown, options?: unknown) => {
      const record = options && typeof options === 'object' ? (options as Record<string, unknown>) : {};
      win.findInPage(asString(paneId), asString(query), {
        forward: record.forward !== false,
        findNext: record.findNext === true,
        matchCase: record.matchCase === true,
      });
    }),
  );

  ipcMain.handle(
    S.stopFindInPage,
    shellHandler((win, paneId?: unknown, clearSelection?: unknown) => {
      win.stopFindInPage(asOptionalString(paneId), clearSelection !== false);
    }),
  );

  ipcMain.handle(
    S.queryUrlSuggestions,
    shellHandler((win, query: unknown, paneId?: unknown) => {
      return win.queryUrlSuggestions(asString(query), asOptionalString(paneId));
    }),
  );

  ipcMain.handle(
    S.toggleBookmark,
    shellHandler((win, paneId?: unknown) => {
      win.toggleBookmark(asOptionalString(paneId));
    }),
  );

  ipcMain.handle(
    S.setPaneZoom,
    shellHandler((win, paneId: unknown, zoomLevel: unknown) => {
      win.setPaneZoom(asString(paneId), asFiniteNumber(zoomLevel, 1.0));
    }),
  );

  ipcMain.handle(
    S.resetPaneZoom,
    shellHandler((win, paneId: unknown) => {
      win.resetPaneZoom(asString(paneId));
    }),
  );

  ipcMain.handle(
    S.togglePaneMute,
    shellHandler((win, paneId: unknown) => {
      win.togglePaneMute(asString(paneId));
    }),
  );

  ipcMain.handle(
    S.toggleTabMute,
    shellHandler((win, tabId: unknown) => {
      win.toggleTabMute(asString(tabId));
    }),
  );

  ipcMain.handle(
    S.pauseDownload,
    shellHandler((win, downloadId: unknown) => {
      win.downloads.pause(asString(downloadId));
    }),
  );

  ipcMain.handle(
    S.resumeDownload,
    shellHandler((win, downloadId: unknown) => {
      win.downloads.resume(asString(downloadId));
    }),
  );

  ipcMain.handle(
    S.cancelDownload,
    shellHandler((win, downloadId: unknown) => {
      win.downloads.cancel(asString(downloadId));
    }),
  );

  ipcMain.handle(
    S.openDownload,
    shellHandler(async (win, downloadId: unknown) => {
      await win.downloads.open(asString(downloadId));
    }),
  );

  ipcMain.handle(
    S.revealDownload,
    shellHandler((win, downloadId: unknown) => {
      win.downloads.reveal(asString(downloadId));
    }),
  );

  ipcMain.handle(
    S.clearCompletedDownloads,
    shellHandler((win) => {
      win.downloads.clearCompleted();
    }),
  );

  ipcMain.handle(
    S.removeDownload,
    shellHandler((win, downloadId: unknown) => {
      win.downloads.remove(asString(downloadId));
    }),
  );

  ipcMain.handle(
    S.reorderTab,
    shellHandler((win, tabId: unknown, beforeTabId?: unknown) => {
      win.controller.reorderTab(asString(tabId), asOptionalString(beforeTabId));
    }),
  );

  // Chrome extension registry & lifecycle IPC handlers.
  ipcMain.handle(
    S.listExtensions,
    shellHandler((win) => win.listExtensions()),
  );

  ipcMain.handle(
    S.pickAndLoadExtension,
    shellHandler(async (win) => win.pickAndLoadExtension()),
  );

  ipcMain.handle(
    S.loadExtension,
    shellHandler(async (win, targetPath: unknown) => win.loadExtension(asString(targetPath))),
  );

  ipcMain.handle(
    S.toggleExtensionEnabled,
    shellHandler(async (win, extensionId: unknown, enabled?: unknown) =>
      win.toggleExtensionEnabled(
        asString(extensionId),
        typeof enabled === 'boolean' ? enabled : undefined,
      ),
    ),
  );

  ipcMain.handle(
    S.toggleExtensionPinned,
    shellHandler((win, extensionId: unknown, pinned?: unknown) =>
      win.toggleExtensionPinned(
        asString(extensionId),
        typeof pinned === 'boolean' ? pinned : undefined,
      ),
    ),
  );

  ipcMain.handle(
    S.reloadExtension,
    shellHandler(async (win, extensionId: unknown) =>
      win.reloadExtension(asString(extensionId)),
    ),
  );

  ipcMain.handle(
    S.openExtensionOptions,
    shellHandler((win, extensionId: unknown) => {
      win.openExtensionOptions(asString(extensionId));
    }),
  );

  ipcMain.handle(
    S.removeExtension,
    shellHandler((win, extensionId: unknown) =>
      win.removeExtension(asString(extensionId)),
    ),
  );

  ipcMain.handle(
    S.openExtensionPopup,
    shellHandler(async (win, extensionId: unknown, anchorRect?: unknown) => {
      await win.openExtensionPopup(asString(extensionId), sanitizeOptionalRect(anchorRect));
    }),
  );

  ipcMain.handle(
    S.closeExtensionPopup,
    shellHandler((win) => {
      win.closeExtensionPopup(false);
    }),
  );

  ipcMain.handle(
    S.toggleExtensionsManager,
    shellHandler((win, anchorRect?: unknown, placement?: unknown) => {
      win.toggleExtensionsManager(
        sanitizeOptionalRect(anchorRect),
        placement === 'side' ? 'side' : 'top',
      );
    }),
  );

  ipcMain.handle(
    S.closeExtensionsManager,
    shellHandler((win) => {
      win.closeExtensionsManager();
    }),
  );

  ipcMain.handle(
    S.installExtensionFromWebStore,
    shellHandler(async (win, input: unknown, rawOptions?: unknown) => {
      const record =
        rawOptions && typeof rawOptions === 'object'
          ? (rawOptions as Record<string, unknown>)
          : {};
      const source = sanitizeWebStoreInstallSource(record.source);
      const paneId = asOptionalString(record.paneId);
      return await win.installExtensionFromWebStore(asString(input), {
        ...(source ? { source } : {}),
        ...(paneId ? { paneId } : {}),
      });
    }),
  );

  ipcMain.handle(
    S.confirmWebStoreInstall,
    shellHandler(async (win, requestId: unknown) => {
      return await win.confirmWebStoreInstall(asString(requestId));
    }),
  );

  ipcMain.handle(
    S.cancelWebStoreInstall,
    shellHandler((win, requestId: unknown) => {
      return win.cancelWebStoreInstall(asString(requestId));
    }),
  );

  // Pane-aware DevTools IPC handlers.
  ipcMain.handle(
    S.openDevTools,
    shellHandler((win, paneId?: unknown, mode?: unknown) => {
      win.openDevTools(asOptionalString(paneId), sanitizeDevToolsMode(mode));
    }),
  );

  ipcMain.handle(
    S.toggleDevTools,
    shellHandler((win, paneId?: unknown, mode?: unknown) => {
      win.toggleDevTools(asOptionalString(paneId), sanitizeDevToolsMode(mode));
    }),
  );

  ipcMain.handle(
    S.closeDevTools,
    shellHandler((win, paneId?: unknown) => {
      win.closeDevTools(asOptionalString(paneId));
    }),
  );

  // Multi-window lifecycle & cross-window tab/pane drag IPC handlers.
  ipcMain.handle(
    S.newWindow,
    shellHandler((win) => {
      win.requestNewWindow();
    }),
  );

  ipcMain.handle(
    S.closeWindow,
    shellHandler((win) => {
      win.closeWindow();
    }),
  );

  ipcMain.handle(
    S.startTabDrag,
    shellHandler((win, tabId: unknown) => {
      win.startTabDrag(asString(tabId));
    }),
  );

  ipcMain.handle(
    S.endTabDrag,
    shellHandler((win, tabId: unknown, screenX: unknown, screenY: unknown, droppedOutside?: unknown) => {
      win.endTabDrag(
        asString(tabId),
        asFiniteNumber(screenX, 0),
        asFiniteNumber(screenY, 0),
        droppedOutside === true,
      );
    }),
  );

  ipcMain.handle(
    S.acceptCrossWindowTabDrop,
    shellHandler(
      (win, sourceWindowId: unknown, tabId: unknown, beforeTabId?: unknown) => {
        win.acceptCrossWindowTabDrop(
          asFiniteNumber(sourceWindowId, -1),
          asString(tabId),
          asOptionalString(beforeTabId),
        );
      },
    ),
  );

  ipcMain.handle(
    S.detachTabToNewWindow,
    shellHandler((win, tabId: unknown, screenX?: unknown, screenY?: unknown) => {
      const point =
        typeof screenX === 'number' && typeof screenY === 'number'
          ? { x: screenX, y: screenY }
          : undefined;
      win.detachTabToNewWindow(asString(tabId), point);
    }),
  );

  ipcMain.handle(
    S.detachPaneToNewWindow,
    shellHandler((win, paneId: unknown, screenX?: unknown, screenY?: unknown) => {
      const point =
        typeof screenX === 'number' && typeof screenY === 'number'
          ? { x: screenX, y: screenY }
          : undefined;
      win.detachPaneToNewWindow(asString(paneId), point);
    }),
  );

  ipcMain.handle(
    S.getSwipeGestureState,
    shellHandler((win) => win.getSwipeGestureState()),
  );

  // Settings, browsing data cleanup, permissions, resilience, ergonomics & top-layer popovers.
  ipcMain.handle(
    S.getSettings,
    shellHandler((win) => win.getSettings()),
  );

  ipcMain.handle(
    S.updateSettings,
    shellHandler((win, patch: unknown) => win.updateSettings(sanitizeSettingsPatch(patch))),
  );

  ipcMain.handle(
    S.resetSettings,
    shellHandler((win) => win.resetSettings()),
  );

  ipcMain.handle(
    S.openSettings,
    shellHandler((win, section?: unknown) => {
      win.openSettings(asOptionalString(section));
    }),
  );

  ipcMain.handle(
    S.closeSettings,
    shellHandler((win) => {
      win.closeSettings();
    }),
  );

  ipcMain.handle(
    S.pickDownloadDirectory,
    shellHandler(async (win) => win.pickDownloadDirectory()),
  );

  ipcMain.handle(
    S.clearBrowsingData,
    shellHandler(async (win, request: unknown) =>
      win.clearBrowsingData(sanitizeClearBrowsingDataRequest(request)),
    ),
  );

  ipcMain.handle(
    S.clearSiteData,
    shellHandler(async (win, originOrUrl: unknown, reloadPaneId?: unknown) =>
      win.clearSiteData(asString(originOrUrl), asOptionalString(reloadPaneId)),
    ),
  );

  ipcMain.handle(
    S.getSiteInfo,
    shellHandler(async (win, paneId?: unknown) => win.getSiteInfo(asOptionalString(paneId))),
  );

  ipcMain.handle(
    S.listSitePermissions,
    shellHandler((win) => win.listSitePermissions()),
  );

  ipcMain.handle(
    S.setSitePermission,
    shellHandler((win, origin: unknown, permission: unknown, decision: unknown) => {
      const kind = sanitizePermissionKind(permission);
      if (!kind) return;
      win.setSitePermission(asString(origin), kind, sanitizePermissionDecision(decision));
    }),
  );

  ipcMain.handle(
    S.clearSitePermissions,
    shellHandler((win, origin?: unknown) => {
      win.clearSitePermissions(asOptionalString(origin));
    }),
  );

  ipcMain.handle(
    S.respondPermissionPrompt,
    shellHandler((win, promptId: unknown, decision: unknown, remember?: unknown) => {
      win.respondPermissionPrompt(
        asString(promptId),
        sanitizePermissionDecision(decision),
        remember === true,
      );
    }),
  );

  ipcMain.handle(
    S.retryPane,
    shellHandler((win, paneId?: unknown) => {
      win.retryPane(asOptionalString(paneId));
    }),
  );

  ipcMain.handle(
    S.printPane,
    shellHandler(async (win, paneId?: unknown) => {
      await win.printPane(asOptionalString(paneId));
    }),
  );

  ipcMain.handle(
    S.viewPaneSource,
    shellHandler((win, paneId?: unknown) => {
      win.viewPaneSource(asOptionalString(paneId));
    }),
  );

  ipcMain.handle(
    S.copyPaneUrl,
    shellHandler((win, paneId?: unknown) => {
      win.copyPaneUrl(asOptionalString(paneId));
    }),
  );

  ipcMain.handle(
    S.respondHttpAuth,
    shellHandler(
      (win, promptId: unknown, username: unknown, password: unknown, cancelled?: unknown) => {
        win.respondHttpAuth(
          asString(promptId),
          asString(username),
          asString(password),
          cancelled === true,
        );
      },
    ),
  );

  ipcMain.handle(
    S.dismissToast,
    shellHandler((win, toastId: unknown) => {
      win.dismissToast(asString(toastId));
    }),
  );

  ipcMain.handle(
    S.toggleZoomPane,
    shellHandler((win, paneId?: unknown) => {
      win.toggleZoomPane(asOptionalString(paneId));
    }),
  );

  ipcMain.handle(
    S.equalizeSplits,
    shellHandler((win) => {
      win.equalizeSplits();
    }),
  );

  ipcMain.handle(
    S.rotateSplit,
    shellHandler((win, paneId?: unknown) => {
      win.rotateSplit(asOptionalString(paneId));
    }),
  );

  ipcMain.handle(
    S.swapPane,
    shellHandler((win, direction: unknown, paneId?: unknown) => {
      win.swapPane(sanitizeSwapDirection(direction), asOptionalString(paneId));
    }),
  );

  ipcMain.handle(
    S.focusPaneInDirection,
    shellHandler((win, direction: unknown) => {
      const normalized =
        direction === 'top' ? 'up' : direction === 'bottom' ? 'down' : direction;
      win.focusPaneInDirection(sanitizeSwapDirection(normalized));
    }),
  );

  ipcMain.handle(
    S.cycleTab,
    shellHandler((win, delta: unknown) => {
      win.cycleTab(delta === -1 ? -1 : 1);
    }),
  );

  ipcMain.handle(
    S.selectTabByIndex,
    shellHandler((win, index: unknown) => {
      if (typeof index === 'number') win.selectTabByIndex(index);
    }),
  );

  ipcMain.handle(
    S.setTabPinned,
    shellHandler((win, tabId: unknown, pinned: unknown) => {
      win.setTabPinned(asString(tabId), pinned === true);
    }),
  );

  ipcMain.handle(
    S.renameTab,
    shellHandler((win, tabId: unknown, title: unknown) => {
      win.renameTab(asString(tabId), asString(title));
    }),
  );

  ipcMain.handle(
    S.requestTabRename,
    shellHandler((win, tabId?: unknown) => {
      win.requestTabRename(asOptionalString(tabId));
    }),
  );

  ipcMain.handle(
    S.duplicateTab,
    shellHandler((win, tabId?: unknown) => {
      win.duplicateTab(asOptionalString(tabId));
    }),
  );

  ipcMain.handle(
    S.duplicatePane,
    shellHandler((win, paneId?: unknown) => {
      win.duplicatePane(asOptionalString(paneId));
    }),
  );

  ipcMain.handle(
    S.sleepPane,
    shellHandler((win, paneId?: unknown) => {
      win.sleepPane(asOptionalString(paneId));
    }),
  );

  ipcMain.handle(
    S.wakePane,
    shellHandler((win, paneId?: unknown) => {
      win.wakePane(asOptionalString(paneId));
    }),
  );

  ipcMain.handle(
    S.sleepInactivePanesNow,
    shellHandler((win) => {
      win.sleepInactivePanesNow();
    }),
  );

  ipcMain.handle(
    S.openTopPopover,
    shellHandler((win, rawState: unknown) => {
      const record =
        rawState && typeof rawState === 'object' ? (rawState as Record<string, unknown>) : {};
      const kind = sanitizeTopPopoverKind(record.kind);
      const paneId = asOptionalString(record.paneId);
      const tabId = asOptionalString(record.tabId);
      const translationTargetPaneId = asOptionalString(record.translationTargetPaneId);
      const anchorRect = sanitizeOptionalRect(record.anchorRect);
      const placement =
        record.placement === 'top' || record.placement === 'side' || record.placement === 'below'
          ? record.placement
          : undefined;
      const query = asOptionalString(record.query);
      const selectedIndex =
        typeof record.selectedIndex === 'number' && Number.isFinite(record.selectedIndex)
          ? Math.trunc(record.selectedIndex)
          : undefined;
      const suggestions = sanitizeOptionalUrlSuggestions(record.suggestions);
      const passwordAutofill = sanitizeOptionalPasswordAutofillData(record.passwordAutofill);
      win.openTopPopover({
        kind,
        ...(paneId ? { paneId } : {}),
        ...(tabId ? { tabId } : {}),
        ...(translationTargetPaneId ? { translationTargetPaneId } : {}),
        ...(anchorRect ? { anchorRect } : {}),
        ...(placement ? { placement } : {}),
        ...(query !== undefined ? { query } : {}),
        ...(selectedIndex !== undefined ? { selectedIndex } : {}),
        ...(suggestions !== undefined ? { suggestions } : {}),
        ...(passwordAutofill !== undefined ? { passwordAutofill } : {}),
      });
    }),
  );

  ipcMain.handle(
    S.closeTopPopover,
    shellHandler((win) => {
      win.closeTopPopover();
    }),
  );

  ipcMain.handle(
    S.listProfiles,
    shellHandler(async (win) => {
      if (profileIpcHandlers) {
        return await profileIpcHandlers.listProfiles();
      }
      return win.getPresentedSnapshot().profiles ?? [];
    }),
  );

  ipcMain.handle(
    S.createProfile,
    shellHandler(async (win, rawInput: unknown) => {
      if (!profileIpcHandlers) {
        throw new Error('Profile management is unavailable.');
      }
      const record =
        rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {};
      const icon = sanitizeProfileAvatarIcon(record.icon);
      const input: CreateProfileInput = {
        name: asString(record.name),
        ...(icon ? { icon } : {}),
        ...(typeof record.openWindow === 'boolean' ? { openWindow: record.openWindow } : {}),
      };
      const created = await profileIpcHandlers.createProfile(input);
      if (input.openWindow && win.getTopPopoverState().kind === 'profile-switcher') {
        win.closeTopPopover();
      }
      return created;
    }),
  );

  ipcMain.handle(
    S.updateProfile,
    shellHandler(async (_win, rawProfileId: unknown, rawPatch: unknown) => {
      if (!profileIpcHandlers) {
        throw new Error('Profile management is unavailable.');
      }
      const profileId = asString(rawProfileId);
      const record =
        rawPatch && typeof rawPatch === 'object' ? (rawPatch as Record<string, unknown>) : {};
      const icon = sanitizeProfileAvatarIcon(record.icon);
      const patch: UpdateProfileInput = {
        ...(typeof record.name === 'string' ? { name: record.name } : {}),
        ...(icon ? { icon } : {}),
      };
      return await profileIpcHandlers.updateProfile(profileId, patch);
    }),
  );

  ipcMain.handle(
    S.deleteProfile,
    shellHandler(async (win, rawProfileId: unknown) => {
      if (!profileIpcHandlers) {
        throw new Error('Profile management is unavailable.');
      }
      const profileId = asString(rawProfileId);
      if (win.getTopPopoverState().kind === 'profile-switcher') {
        win.closeTopPopover();
      }
      return await profileIpcHandlers.deleteProfile(profileId);
    }),
  );

  ipcMain.handle(
    S.switchProfile,
    shellHandler(async (win, rawProfileId: unknown) => {
      if (!profileIpcHandlers) {
        throw new Error('Profile management is unavailable.');
      }
      const profileId = asString(rawProfileId);
      if (win.getTopPopoverState().kind === 'profile-switcher') {
        win.closeTopPopover();
      }
      await profileIpcHandlers.switchProfile(profileId);
    }),
  );

  ipcMain.handle(
    S.openProfileWindow,
    shellHandler(async (win, rawProfileId: unknown) => {
      if (!profileIpcHandlers) {
        throw new Error('Profile management is unavailable.');
      }
      const profileId = asString(rawProfileId);
      if (win.getTopPopoverState().kind === 'profile-switcher') {
        win.closeTopPopover();
      }
      await profileIpcHandlers.openProfileWindow(profileId);
    }),
  );

  const fallbackDisabledUpdateStatus = (): UpdateStatusSnapshot => ({
    state: 'disabled',
    currentVersion: typeof app?.getVersion === 'function' ? app.getVersion() : '0.0.0',
    availableVersion: null,
    releaseName: null,
    releaseNotes: null,
    releaseDate: null,
    checkedAt: null,
    errorMessage: null,
    feedUrl: null,
    supported: false,
  });

  ipcMain.handle(
    S.getUpdateStatus,
    shellHandler((win) => {
      const status = win.getUpdateStatusSnapshot();
      return status ?? fallbackDisabledUpdateStatus();
    }),
  );

  ipcMain.handle(
    S.checkForUpdates,
    shellHandler(async (win) => {
      const callbacks = win.getUpdateCallbacks();
      if (callbacks?.checkForUpdates) {
        return await callbacks.checkForUpdates();
      }
      if (updateIpcHandlers) {
        return await updateIpcHandlers.checkForUpdates();
      }
      return fallbackDisabledUpdateStatus();
    }),
  );

  ipcMain.handle(
    S.quitAndInstallUpdate,
    shellHandler(async (win) => {
      const callbacks = win.getUpdateCallbacks();
      if (callbacks?.quitAndInstallUpdate) {
        return await callbacks.quitAndInstallUpdate();
      }
      if (updateIpcHandlers) {
        return await updateIpcHandlers.quitAndInstallUpdate();
      }
      return false;
    }),
  );

  ipcMain.handle(
    S.cancelUpdateDownload,
    shellHandler(async (win) => {
      const callbacks = win.getUpdateCallbacks();
      if (callbacks?.cancelUpdateDownload) {
        return await callbacks.cancelUpdateDownload();
      }
      if (updateIpcHandlers?.cancelUpdateDownload) {
        return await updateIpcHandlers.cancelUpdateDownload();
      }
      return false;
    }),
  );

  ipcMain.handle(
    S.respondWebAuthnAccount,
    shellHandler((win, requestId: unknown, credentialId?: unknown) => {
      const normalizedCredentialId =
        typeof credentialId === 'string' && credentialId.trim().length > 0
          ? credentialId.trim()
          : null;
      return win.respondWebAuthnAccount(asString(requestId), normalizedCredentialId);
    }),
  );

  ipcMain.handle(
    S.getWebAuthnStatus,
    shellHandler((win) => {
      return win.getWebAuthnStatus();
    }),
  );

  ipcMain.handle(
    S.chooseWebAuthnMethod,
    shellHandler((win, requestId: unknown, choice: unknown) => {
      if (choice !== 'touch-id' && choice !== 'hybrid-qr') {
        return false;
      }
      return win.chooseWebAuthnMethod(asString(requestId), choice);
    }),
  );

  ipcMain.handle(
    S.cancelWebAuthnHybrid,
    shellHandler((win, requestId: unknown) => {
      return win.cancelWebAuthnHybrid(asString(requestId));
    }),
  );

  ipcMain.handle(
    S.retryWebAuthnHybrid,
    shellHandler((win, requestId: unknown) => {
      return win.retryWebAuthnHybrid(asString(requestId));
    }),
  );

  // Built-in per-profile password manager IPC handlers (strictly routed to sender window's profile).
  ipcMain.handle(
    S.listPasswords,
    shellHandler((win, query?: unknown) => {
      return win.listPasswords(asOptionalString(query));
    }),
  );

  ipcMain.handle(
    S.savePassword,
    shellHandler((win, rawInput: unknown) => {
      return win.savePassword(sanitizeSavePasswordInput(rawInput));
    }),
  );

  ipcMain.handle(
    S.updatePassword,
    shellHandler((win, id: unknown, rawPatch: unknown) => {
      return win.updatePassword(asString(id), sanitizeUpdatePasswordInput(rawPatch));
    }),
  );

  ipcMain.handle(
    S.deletePassword,
    shellHandler((win, id: unknown) => {
      return win.deletePassword(asString(id));
    }),
  );

  ipcMain.handle(
    S.revealPassword,
    shellHandler(async (win, id: unknown) => {
      return await win.revealPassword(asString(id));
    }),
  );

  ipcMain.handle(
    S.copyPassword,
    shellHandler(async (win, id: unknown) => {
      return await win.copyPassword(asString(id));
    }),
  );

  ipcMain.handle(
    S.generatePassword,
    shellHandler((win, rawOptions?: unknown) => {
      return win.generatePassword(sanitizeGeneratePasswordOptions(rawOptions));
    }),
  );

  ipcMain.handle(
    S.listNeverSavePasswordOrigins,
    shellHandler((win) => {
      return win.listNeverSavePasswordOrigins();
    }),
  );

  ipcMain.handle(
    S.removeNeverSavePasswordOrigin,
    shellHandler((win, origin: unknown) => {
      return win.removeNeverSavePasswordOrigin(asString(origin));
    }),
  );

  ipcMain.handle(
    S.importPasswordsCsv,
    shellHandler(async (win, filePath?: unknown) => {
      return await win.importPasswordsCsv(asOptionalString(filePath));
    }),
  );

  ipcMain.handle(
    S.exportPasswordsCsv,
    shellHandler(async (win, filePath?: unknown) => {
      return await win.exportPasswordsCsv(asOptionalString(filePath));
    }),
  );

  ipcMain.handle(
    S.selectPasswordAutofill,
    shellHandler(async (win, paneId: unknown, entryId: unknown) => {
      return await win.selectPasswordAutofill(asString(paneId), asString(entryId));
    }),
  );

  ipcMain.handle(
    S.fillGeneratedPassword,
    shellHandler((win, paneId: unknown, rawOptions?: unknown) => {
      return win.fillGeneratedPassword(asString(paneId), sanitizeGeneratePasswordOptions(rawOptions));
    }),
  );

  ipcMain.handle(
    S.respondPasswordSavePrompt,
    shellHandler((win, promptId: unknown, decision: unknown, rawOptions?: unknown) => {
      return win.respondPasswordSavePrompt(
        asString(promptId),
        sanitizePasswordSavePromptDecision(decision),
        sanitizeRespondSavePromptOptions(rawOptions),
      );
    }),
  );

  // Native on-device page translation shell IPC handlers.
  const T = IPC_CHANNELS.translation;
  ipcMain.handle(
    T.getPaneState,
    shellHandler((win, paneId: unknown) => {
      return win.getPaneTranslationState(asString(paneId));
    }),
  );

  ipcMain.handle(
    T.translatePane,
    shellHandler(async (win, paneId: unknown, rawOptions?: unknown) => {
      return await win.translatePane(
        asString(paneId),
        sanitizeTranslatePaneOptions(rawOptions),
      );
    }),
  );

  ipcMain.handle(
    T.setTargetLanguage,
    shellHandler(async (win, paneId: unknown, targetLanguage: unknown) => {
      return await win.setPaneTranslationTargetLanguage(
        asString(paneId),
        asString(targetLanguage),
      );
    }),
  );

  ipcMain.handle(
    T.setDisplayMode,
    shellHandler((win, paneId: unknown, mode: unknown) => {
      return win.setPaneTranslationMode(
        asString(paneId),
        sanitizeTranslationDisplayMode(mode),
      );
    }),
  );

  ipcMain.handle(
    T.revertPane,
    shellHandler((win, paneId: unknown) => {
      return win.revertPaneTranslation(asString(paneId));
    }),
  );

  ipcMain.handle(
    T.setNeverTranslateSite,
    shellHandler((win, hostOrUrl: unknown, neverTranslate: unknown, paneId?: unknown) => {
      return win.setNeverTranslateSite(
        asString(hostOrUrl),
        neverTranslate === true,
        asOptionalString(paneId),
      );
    }),
  );

  ipcMain.handle(
    T.setNeverTranslateLanguage,
    shellHandler((win, languageCode: unknown, neverTranslate: unknown, paneId?: unknown) => {
      return win.setNeverTranslateLanguage(
        asString(languageCode),
        neverTranslate === true,
        asOptionalString(paneId),
      );
    }),
  );

  ipcMain.handle(
    T.listLanguages,
    shellHandler(async (win) => {
      return await win.listTranslationLanguages();
    }),
  );

  ipcMain.handle(
    T.detectPaneLanguage,
    shellHandler(async (win, paneId: unknown) => {
      return await win.detectPaneLanguage(asString(paneId));
    }),
  );

  ipcMain.handle(IPC_CHANNELS.overlay.getDragState, (event) => {
    if (mainWindowRegistry.size === 0) return null;
    const win = mainWindowRegistry.resolveOverlayWindow(event.sender);
    if (!win) {
      throw new Error('Rejected overlay IPC from untrusted sender');
    }
    return win.controller.getDragState();
  });

  ipcMain.handle(
    IPC_CHANNELS.overlay.updatePaneDrag,
    (
      event,
      pointerX: unknown,
      pointerY: unknown,
      shiftPressed?: unknown,
      altPressed?: unknown,
    ) => {
      if (mainWindowRegistry.size === 0) return;
      const win = mainWindowRegistry.resolveOverlayWindow(event.sender);
      if (!win) {
        throw new Error('Rejected overlay IPC from untrusted sender');
      }
      if (!win.controller.getDragState()?.active) return;
      win.handlePaneDragUpdate(
        asFiniteNumber(pointerX, 0),
        asFiniteNumber(pointerY, 0),
        shiftPressed === true,
        altPressed === true,
      );
    },
  );

  ipcMain.handle(IPC_CHANNELS.overlay.endPaneDrag, (event, commit?: unknown) => {
    if (mainWindowRegistry.size === 0) return;
    const win = mainWindowRegistry.resolveOverlayWindow(event.sender);
    if (!win) {
      throw new Error('Rejected overlay IPC from untrusted sender');
    }
    if (!win.controller.getDragState()?.active) return;
    win.handlePaneDragEnd(commit === true);
  });

  ipcMain.handle(
    IPC_CHANNELS.overlay.updateLinkDrag,
    (event, pointerX: unknown, pointerY: unknown, altPressed?: unknown) => {
      if (mainWindowRegistry.size === 0) return;
      const win = mainWindowRegistry.resolveOverlayWindow(event.sender);
      if (!win) {
        throw new Error('Rejected overlay IPC from untrusted sender');
      }
      const drag = win.controller.getDragState();
      if (!drag?.active || drag.dragKind !== 'link') return;
      win.recordOverlayLinkDragUpdate(
        asFiniteNumber(pointerX, 0),
        asFiniteNumber(pointerY, 0),
        altPressed === true,
      );
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.overlay.endLinkDrag,
    (event, commit?: unknown, rawPayload?: unknown) => {
      if (mainWindowRegistry.size === 0) return;
      const win = mainWindowRegistry.resolveOverlayWindow(event.sender);
      if (!win) {
        throw new Error('Rejected overlay IPC from untrusted sender');
      }
      const drag = win.controller.getDragState();
      if (!drag?.active || drag.dragKind !== 'link') return;
      let payload: LinkDropPayload | undefined;
      if (rawPayload && typeof rawPayload === 'object') {
        const record = rawPayload as Record<string, unknown>;
        payload = {
          url: asOptionalString(record.url),
          uriList: asOptionalString(record.uriList),
          plainText: asOptionalString(record.plainText),
          title: asOptionalString(record.title),
          pointerX:
            typeof record.pointerX === 'number' && Number.isFinite(record.pointerX)
              ? record.pointerX
              : undefined,
          pointerY:
            typeof record.pointerY === 'number' && Number.isFinite(record.pointerY)
              ? record.pointerY
              : undefined,
          altPressed: typeof record.altPressed === 'boolean' ? record.altPressed : undefined,
        };
      }
      win.handleEndLinkDrag(commit === true, payload);
    },
  );

  // Live web pane link drag & ⌥-click IPC listeners (strictly validated against registered pane WebContents).
  const P = IPC_CHANNELS.pane;
  const paneListener = (
    channel: string,
    handler: (win: MainWindow, paneId: string, payload: Record<string, unknown>) => void,
  ): void => {
    ipcMain.on(channel, (event, rawPayload?: unknown) => {
      const match = mainWindowRegistry.resolvePaneForSender(event.sender);
      if (!match) return;
      const payload =
        rawPayload && typeof rawPayload === 'object'
          ? (rawPayload as Record<string, unknown>)
          : {};
      handler(match.window, match.paneId, payload);
    });
  };

  paneListener(P.linkDragStart, (win, paneId, payload) => {
    win.handlePaneLinkDragStart(paneId, payload);
  });
  paneListener(P.linkDragMove, (win, paneId, payload) => {
    win.handlePaneLinkDragMove(paneId, payload);
  });
  paneListener(P.linkDragEnd, (win, paneId, payload) => {
    win.handlePaneLinkDragEnd(paneId, payload);
  });
  paneListener(P.linkDragDrop, (win, paneId, payload) => {
    win.handlePaneLinkDragDrop(paneId, payload);
  });
  paneListener(P.externalDragEnter, (win, paneId, payload) => {
    win.handlePaneExternalDragEnter(paneId, payload);
  });
  paneListener(P.linkClick, (win, paneId, payload) => {
    win.handlePaneLinkClick(paneId, payload);
  });
  paneListener(P.swipeGesture, (win, paneId, payload) => {
    win.handlePaneSwipeGesture(paneId, payload);
  });
  paneListener(P.pointerDown, (win, paneId) => {
    win.handlePanePointerDown(paneId);
  });

  // Isolated-world built-in password manager pane events (strictly bound to sender pane & frame).
  const panePasswordListener = (
    channel: string,
    handler: (
      win: MainWindow,
      paneId: string,
      payload: Record<string, unknown>,
      senderFrame: Electron.WebFrameMain | null,
    ) => void,
  ): void => {
    ipcMain.on(channel, (event, rawPayload?: unknown) => {
      const match = mainWindowRegistry.resolvePaneForSender(event.sender);
      if (!match) return;
      const payload =
        rawPayload && typeof rawPayload === 'object'
          ? (rawPayload as Record<string, unknown>)
          : {};
      handler(match.window, match.paneId, payload, event.senderFrame ?? null);
    });
  };
  panePasswordListener(P.passwordFieldFocus, (win, paneId, payload, senderFrame) => {
    win.handlePanePasswordFieldFocus(paneId, payload, senderFrame);
  });
  panePasswordListener(P.passwordFieldAnchorUpdate, (win, paneId, payload, senderFrame) => {
    win.handlePanePasswordFieldAnchorUpdate(paneId, payload, senderFrame);
  });
  panePasswordListener(P.passwordFieldBlur, (win, paneId, payload, senderFrame) => {
    win.handlePanePasswordFieldBlur(paneId, payload, senderFrame);
  });
  panePasswordListener(P.passwordFormSubmitted, (win, paneId, payload, senderFrame) => {
    win.handlePanePasswordFormSubmitted(paneId, payload, senderFrame);
  });

  // Isolated-world native page translation pane events (top-level frame only).
  const paneTranslationListener = (
    channel: string,
    handler: (win: MainWindow, paneId: string, payload: Record<string, unknown>) => void,
  ): void => {
    ipcMain.on(channel, (event, rawPayload?: unknown) => {
      if (event.senderFrame && event.senderFrame !== event.sender.mainFrame) {
        return;
      }
      const match = mainWindowRegistry.resolvePaneForSender(event.sender);
      if (!match) return;
      const payload =
        rawPayload && typeof rawPayload === 'object'
          ? (rawPayload as Record<string, unknown>)
          : {};
      handler(match.window, match.paneId, payload);
    });
  };
  paneTranslationListener(P.translationSampleReport, (win, paneId, payload) => {
    win.paneViews.handleTranslationSampleReport(paneId, payload);
  });
  paneTranslationListener(P.translationBlocksExtracted, (win, paneId, payload) => {
    win.paneViews.handleTranslationBlocksExtracted(paneId, payload);
  });
  paneTranslationListener(P.translationStatusUpdate, (win, paneId, payload) => {
    win.paneViews.handleTranslationStatusUpdate(paneId, payload);
  });

  // Origin-locked Chrome Web Store (`chrome.webstorePrivate` & `chrome.management`) IPC handlers.
  const WS = IPC_CHANNELS.webstore;
  const webstoreHandler = <Args extends unknown[], Result>(
    handler: (
      win: MainWindow,
      paneId: string,
      extensionManager: ExtensionManager,
      ...args: Args
    ) => Result,
  ): ((event: IpcMainInvokeEvent, ...args: Args) => Result) => {
    return (event, ...args) => {
      assertChromeWebStoreIpcEvent(event);
      const match = mainWindowRegistry.resolvePaneForSender(event.sender);
      if (!match) {
        throw new Error('Rejected Chrome Web Store IPC from unregistered pane sender');
      }
      const extMgr = match.window.getExtensionManager();
      if (!extMgr) {
        throw new Error('Extension manager is not initialized for this profile');
      }
      return handler(match.window, match.paneId, extMgr, ...args);
    };
  };

  ipcMain.handle(
    WS.getExtensionStatus,
    webstoreHandler((_win, _paneId, extMgr, rawId: unknown) => {
      const id = normalizeChromeExtensionId(asString(rawId));
      if (!id) {
        throw new Error('Invalid Chrome Web Store extension ID.');
      }
      return extMgr.getWebStoreStatus(id);
    }),
  );

  ipcMain.handle(
    WS.beginInstall,
    webstoreHandler(async (win, paneId, _extMgr, rawDetails: unknown) => {
      const record =
        rawDetails && typeof rawDetails === 'object'
          ? (rawDetails as Record<string, unknown>)
          : {};
      const id = asString(record.id);
      const manifest =
        typeof record.manifest === 'string' ||
        (record.manifest && typeof record.manifest === 'object')
          ? (record.manifest as string | Record<string, unknown>)
          : '';
      return await win.beginWebStoreApiInstall({
        id,
        manifest,
        localizedName: asOptionalString(record.localizedName),
        iconUrl: asOptionalString(record.iconUrl),
        paneId,
      });
    }),
  );

  ipcMain.handle(
    WS.completeInstall,
    webstoreHandler(async (win, _paneId, _extMgr, rawExpectedId: unknown) => {
      const expectedId =
        typeof rawExpectedId === 'string'
          ? rawExpectedId
          : rawExpectedId && typeof rawExpectedId === 'object'
            ? asString((rawExpectedId as Record<string, unknown>).expectedId)
            : '';
      return await win.completeWebStoreApiInstall(expectedId);
    }),
  );

  ipcMain.handle(
    WS.managementGetAll,
    webstoreHandler((_win, _paneId, extMgr) => {
      return extMgr.listChromeManagementInfo();
    }),
  );

  ipcMain.handle(
    WS.managementGet,
    webstoreHandler((_win, _paneId, extMgr, rawId: unknown) => {
      const id = normalizeChromeExtensionId(asString(rawId));
      if (!id) {
        return { ok: false, error: 'Invalid extension ID.' };
      }
      const ext = extMgr.getExtensionById(id);
      if (!ext) {
        return { ok: false, error: `Failed to find extension with id ${id}.` };
      }
      return { ok: true, info: extMgr.toChromeManagementInfo(ext) };
    }),
  );

  ipcMain.handle(
    WS.managementSetEnabled,
    webstoreHandler(async (_win, _paneId, extMgr, rawPayload: unknown) => {
      const record =
        rawPayload && typeof rawPayload === 'object'
          ? (rawPayload as Record<string, unknown>)
          : {};
      const id = normalizeChromeExtensionId(asString(record.id));
      if (!id) {
        return { ok: false, error: 'Invalid extension ID.' };
      }
      const existing = extMgr.getExtensionById(id);
      if (!existing) {
        return { ok: false, error: `Failed to find extension with id ${id}.` };
      }
      await extMgr.toggleEnabled(id, record.enabled === true);
      return { ok: true };
    }),
  );

  ipcMain.handle(
    WS.managementUninstall,
    webstoreHandler((_win, _paneId, extMgr, rawPayload: unknown) => {
      const record =
        rawPayload && typeof rawPayload === 'object'
          ? (rawPayload as Record<string, unknown>)
          : {};
      const id = normalizeChromeExtensionId(asString(record.id));
      if (!id) {
        return { ok: false, error: 'Invalid extension ID.' };
      }
      const existing = extMgr.getExtensionById(id);
      if (!existing) {
        return { ok: false, error: `Failed to find extension with id ${id}.` };
      }
      extMgr.removeExtension(id);
      return { ok: true };
    }),
  );

  // Live web pane WebAuthn Hybrid Passkey (QR / caBLEv2) + Touch ID IPC handlers.
  // Strictly validates sender is a registered browsing pane/popup and rejects SHELL_SESSION_PARTITION.
  const WA = IPC_CHANNELS.webauthn;
  const resolveTrustedWebAuthnPane = (
    event: IpcMainInvokeEvent,
  ): { win: MainWindow; paneId: string; manager: WebAuthnManager } => {
    const sender = event.sender;
    if (!sender || sender.isDestroyed()) {
      throw new Error('Rejected WebAuthn IPC from destroyed sender');
    }
    const shellSession = session.fromPartition(SHELL_SESSION_PARTITION);
    if (sender.session === shellSession) {
      throw new Error('Rejected WebAuthn IPC from isolated shell partition');
    }
    for (const win of mainWindowRegistry.getAllWindows()) {
      if (win.isDestroyed()) continue;
      if (win.isShellSender(sender) || win.isShellFrame(event.senderFrame)) {
        throw new Error('Rejected WebAuthn IPC from shell view');
      }
    }
    for (const win of mainWindowRegistry.getAllWindows()) {
      if (win.isDestroyed()) continue;
      const paneId = win.getWebAuthnPaneIdForSender(sender);
      if (paneId) {
        const manager = win.getWebAuthnManager();
        if (!manager) {
          throw new Error('WebAuthn manager is not initialized');
        }
        return { win, paneId, manager };
      }
    }
    throw new Error('Rejected WebAuthn IPC from unregistered browsing sender');
  };

  const sanitizeHybridDescriptors = (raw: unknown): HybridCredentialDescriptor[] | undefined => {
    if (!Array.isArray(raw)) return undefined;
    const out: HybridCredentialDescriptor[] = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const id = asString(rec.id);
      if (!id) continue;
      const transports = Array.isArray(rec.transports)
        ? rec.transports.filter((t): t is string => typeof t === 'string' && t.length > 0)
        : undefined;
      out.push({
        type: asOptionalString(rec.type) || 'public-key',
        id,
        ...(transports && transports.length > 0 ? { transports } : {}),
      });
    }
    return out.length > 0 ? out : undefined;
  };

  ipcMain.handle(WA.getCapability, (event) => {
    const { paneId, manager } = resolveTrustedWebAuthnPane(event);
    return manager.getRendererCapability(paneId);
  });

  ipcMain.handle(WA.startHybridCeremony, async (event, rawPayload: unknown) => {
    const { win, paneId, manager } = resolveTrustedWebAuthnPane(event);
    const record =
      rawPayload && typeof rawPayload === 'object'
        ? (rawPayload as Record<string, unknown>)
        : {};
    const operation = record.operation === 'create' ? 'create' : record.operation === 'get' ? 'get' : null;
    if (!operation) {
      return {
        ok: false,
        errorName: 'TypeError',
        errorMessage: 'Invalid WebAuthn hybrid operation.',
      };
    }

    const pkRaw =
      record.publicKey && typeof record.publicKey === 'object'
        ? (record.publicKey as Record<string, unknown>)
        : null;
    if (!pkRaw) {
      return {
        ok: false,
        errorName: 'TypeError',
        errorMessage: 'Missing publicKey options.',
      };
    }

    const challenge = asString(pkRaw.challenge);
    if (!challenge) {
      return {
        ok: false,
        errorName: 'TypeError',
        errorMessage: 'Missing publicKey.challenge.',
      };
    }

    const rawOrigin = asString(record.origin);
    const senderFrameUrl =
      (typeof event.senderFrame?.url === 'string' && event.senderFrame.url) ||
      (!event.sender.isDestroyed() ? event.sender.getURL() : '');
    const rawRpId =
      operation === 'create'
        ? asString((pkRaw.rp as Record<string, unknown> | undefined)?.id)
        : asString(pkRaw.rpId);
    const validated = validateHybridOriginAndRpId(rawOrigin, rawRpId, senderFrameUrl);
    if (!validated.ok) {
      return validated;
    }

    const crossOrigin = record.crossOrigin === true;
    const topOrigin = asOptionalString(record.topOrigin);
    const clientRequestId = asOptionalString(record.clientRequestId);
    const allowMethodChoice = record.allowMethodChoice === true;
    const attachment =
      record.authenticatorAttachment === 'platform' ||
      record.authenticatorAttachment === 'cross-platform'
        ? record.authenticatorAttachment
        : undefined;
    const touchIdAllowed = record.touchIdAllowed !== false && attachment !== 'cross-platform';
    const timeoutMs =
      typeof record.timeoutMs === 'number' && Number.isFinite(record.timeoutMs) && record.timeoutMs > 0
        ? Math.min(Math.max(Math.floor(record.timeoutMs), 5_000), 600_000)
        : undefined;
    const extensions =
      pkRaw.extensions && typeof pkRaw.extensions === 'object'
        ? (pkRaw.extensions as Record<string, unknown>)
        : undefined;

    if (operation === 'create') {
      const rpObj =
        pkRaw.rp && typeof pkRaw.rp === 'object' ? (pkRaw.rp as Record<string, unknown>) : {};
      const userObj =
        pkRaw.user && typeof pkRaw.user === 'object' ? (pkRaw.user as Record<string, unknown>) : null;
      const userId = userObj ? asString(userObj.id) : '';
      if (!userId) {
        return {
          ok: false,
          errorName: 'TypeError',
          errorMessage: 'Missing publicKey.user.id.',
        };
      }
      const pubKeyCredParams = Array.isArray(pkRaw.pubKeyCredParams)
        ? pkRaw.pubKeyCredParams
            .filter(
              (item): item is Record<string, unknown> =>
                Boolean(item && typeof item === 'object' && typeof (item as Record<string, unknown>).alg === 'number'),
            )
            .map((item) => ({
              type: asOptionalString(item.type) || 'public-key',
              alg: item.alg as number,
            }))
        : undefined;
      const selRaw =
        pkRaw.authenticatorSelection && typeof pkRaw.authenticatorSelection === 'object'
          ? (pkRaw.authenticatorSelection as Record<string, unknown>)
          : undefined;
      const authenticatorSelection: HybridMakeCredentialOptions['authenticatorSelection'] = selRaw
        ? {
            ...(selRaw.authenticatorAttachment === 'platform' ||
            selRaw.authenticatorAttachment === 'cross-platform'
              ? { authenticatorAttachment: selRaw.authenticatorAttachment as 'platform' | 'cross-platform' }
              : {}),
            ...(selRaw.residentKey === 'discouraged' ||
            selRaw.residentKey === 'preferred' ||
            selRaw.residentKey === 'required'
              ? { residentKey: selRaw.residentKey as 'discouraged' | 'preferred' | 'required' }
              : {}),
            ...(typeof selRaw.requireResidentKey === 'boolean'
              ? { requireResidentKey: selRaw.requireResidentKey }
              : {}),
            ...(selRaw.userVerification === 'required' ||
            selRaw.userVerification === 'preferred' ||
            selRaw.userVerification === 'discouraged'
              ? { userVerification: selRaw.userVerification as 'required' | 'preferred' | 'discouraged' }
              : {}),
          }
        : undefined;
      const attestation =
        pkRaw.attestation === 'none' ||
        pkRaw.attestation === 'indirect' ||
        pkRaw.attestation === 'direct' ||
        pkRaw.attestation === 'enterprise'
          ? pkRaw.attestation
          : undefined;
      const request: HybridMakeCredentialOptions = {
        rp: { id: validated.rpId, ...(asOptionalString(rpObj.name) ? { name: asOptionalString(rpObj.name) } : {}) },
        user: {
          id: userId,
          ...(asOptionalString(userObj?.name) ? { name: asOptionalString(userObj?.name) } : {}),
          ...(asOptionalString(userObj?.displayName) ? { displayName: asOptionalString(userObj?.displayName) } : {}),
        },
        challenge,
        origin: validated.origin,
        crossOrigin,
        ...(topOrigin ? { topOrigin } : {}),
        ...(pubKeyCredParams && pubKeyCredParams.length > 0 ? { pubKeyCredParams } : {}),
        ...(sanitizeHybridDescriptors(pkRaw.excludeCredentials)
          ? { excludeCredentials: sanitizeHybridDescriptors(pkRaw.excludeCredentials) }
          : {}),
        ...(authenticatorSelection ? { authenticatorSelection } : {}),
        ...(attestation ? { attestation } : {}),
        ...(extensions ? { extensions } : {}),
      };
      return await manager.startHybridCeremony({
        clientRequestId,
        windowId: win.windowId,
        paneId,
        senderWebContentsId: event.sender.id,
        operation: 'create',
        allowMethodChoice,
        touchIdAllowed,
        origin: validated.origin,
        crossOrigin,
        ...(topOrigin ? { topOrigin } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        request,
      });
    }

    const userVerification =
      pkRaw.userVerification === 'required' ||
      pkRaw.userVerification === 'preferred' ||
      pkRaw.userVerification === 'discouraged'
        ? pkRaw.userVerification
        : undefined;
    const request: HybridGetAssertionOptions = {
      rpId: validated.rpId,
      challenge,
      origin: validated.origin,
      crossOrigin,
      ...(topOrigin ? { topOrigin } : {}),
      ...(sanitizeHybridDescriptors(pkRaw.allowCredentials)
        ? { allowCredentials: sanitizeHybridDescriptors(pkRaw.allowCredentials) }
        : {}),
      ...(userVerification ? { userVerification } : {}),
      ...(extensions ? { extensions } : {}),
    };
    return await manager.startHybridCeremony({
      clientRequestId,
      windowId: win.windowId,
      paneId,
      senderWebContentsId: event.sender.id,
      operation: 'get',
      allowMethodChoice: false,
      touchIdAllowed,
      origin: validated.origin,
      crossOrigin,
      ...(topOrigin ? { topOrigin } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      request,
    });
  });

  ipcMain.handle(WA.cancelHybridCeremony, (event, rawClientRequestId: unknown) => {
    const { win, paneId, manager } = resolveTrustedWebAuthnPane(event);
    const clientRequestId =
      typeof rawClientRequestId === 'string'
        ? rawClientRequestId
        : rawClientRequestId && typeof rawClientRequestId === 'object'
          ? asString((rawClientRequestId as Record<string, unknown>).clientRequestId)
          : '';
    if (!clientRequestId) return false;
    return manager.cancelHybridByClientRequestId(clientRequestId, {
      windowId: win.windowId,
      paneId,
    });
  });

  ipcMain.handle(WA.performNativePlatformGet, async (event, rawPayload: unknown) => {
    const { win, paneId, manager } = resolveTrustedWebAuthnPane(event);
    const senderUrl =
      (typeof event.senderFrame?.url === 'string' && event.senderFrame.url) ||
      (!event.sender.isDestroyed() ? event.sender.getURL() : '');
    return await manager.performNativePlatformGet(
      {
        windowId: win.windowId,
        paneId,
        senderWebContentsId: event.sender.id,
        senderUrl,
        nativeWindowHandle: win.getNativeWindowHandle(),
      },
      rawPayload,
    );
  });

  ipcMain.handle(WA.performNativePlatformCreate, async (event, rawPayload: unknown) => {
    const { win, paneId, manager } = resolveTrustedWebAuthnPane(event);
    const senderUrl =
      (typeof event.senderFrame?.url === 'string' && event.senderFrame.url) ||
      (!event.sender.isDestroyed() ? event.sender.getURL() : '');
    return await manager.performNativePlatformCreate(
      {
        windowId: win.windowId,
        paneId,
        senderWebContentsId: event.sender.id,
        senderUrl,
        nativeWindowHandle: win.getNativeWindowHandle(),
      },
      rawPayload,
    );
  });

  ipcMain.handle(WA.cancelNativePlatformCeremony, (event, rawRequestId: unknown) => {
    const { win, paneId, manager } = resolveTrustedWebAuthnPane(event);
    const requestId =
      typeof rawRequestId === 'string'
        ? rawRequestId
        : rawRequestId && typeof rawRequestId === 'object'
          ? asString(
              (rawRequestId as Record<string, unknown>).requestId ??
                (rawRequestId as Record<string, unknown>).clientRequestId,
            )
          : '';
    if (!requestId) return false;
    return manager.cancelNativePlatformCeremony(requestId, {
      windowId: win.windowId,
      paneId,
    });
  });

  // Command Bar (`⌘K`) IPC handlers.
  ipcMain.handle(IPC_CHANNELS.command.getState, (event) => {
    if (mainWindowRegistry.size === 0) throw new Error('Tilde main window is not open');
    const win = mainWindowRegistry.resolveCommandBarWindow(event.sender);
    if (!win) {
      throw new Error('Rejected command bar IPC from untrusted sender');
    }
    return win.getCommandBarSnapshot();
  });

  ipcMain.handle(IPC_CHANNELS.command.close, (event) => {
    if (mainWindowRegistry.size === 0) return;
    const win = mainWindowRegistry.resolveCommandBarWindow(event.sender);
    if (!win) {
      throw new Error('Rejected command bar IPC from untrusted sender');
    }
    win.closeCommandBar();
  });

  ipcMain.handle(IPC_CHANNELS.command.execute, (event, request: unknown) => {
    if (mainWindowRegistry.size === 0) return;
    const win = mainWindowRegistry.resolveCommandBarWindow(event.sender);
    if (!win) {
      throw new Error('Rejected command bar IPC from untrusted sender');
    }
    if (!request || typeof request !== 'object') return;
    win.executeCommand(request as CommandExecutionRequest);
  });

  ipcMain.handle(
    IPC_CHANNELS.command.queryUrlSuggestions,
    (event, query: unknown, paneId?: unknown) => {
      if (mainWindowRegistry.size === 0) return [];
      const win = mainWindowRegistry.resolveCommandBarWindow(event.sender);
      if (!win) {
        throw new Error('Rejected command bar IPC from untrusted sender');
      }
      return win.queryUrlSuggestions(asString(query), asOptionalString(paneId));
    },
  );

  ipcMain.handle(IPC_CHANNELS.command.toggleBookmark, (event, paneId?: unknown) => {
    if (mainWindowRegistry.size === 0) return;
    const win = mainWindowRegistry.resolveCommandBarWindow(event.sender);
    if (!win) {
      throw new Error('Rejected command bar IPC from untrusted sender');
    }
    win.toggleBookmark(asOptionalString(paneId));
  });
}

// ---------------------------------------------------------------------------
// macOS application menu & accelerators
// ---------------------------------------------------------------------------

export interface ApplicationMenuOptions {
  onNewWindow?: () => void;
}

export function buildApplicationMenu(
  getWindow: () => MainWindow | null,
  options: ApplicationMenuOptions = {},
): void {
  const withWindow = (action: (win: MainWindow) => void) => (): void => {
    const win = getWindow() ?? mainWindowRegistry.getFocusedWindow();
    if (win) action(win);
  };

  installAppMenu(
    {
      openSettings: (section) => withWindow((win) => win.openSettings(section))(),
      newWindow: () => {
        if (options.onNewWindow) {
          options.onNewWindow();
        } else {
          const win = getWindow() ?? mainWindowRegistry.getFocusedWindow();
          win?.requestNewWindow();
        }
      },
      newTab: withWindow((win) => win.createTab()),
      duplicateTab: withWindow((win) => {
        win.duplicateTab();
      }),
      renameTab: withWindow((win) => {
        win.beginRenameActiveTab();
      }),
      duplicatePane: withWindow((win) => {
        win.duplicatePane();
      }),
      toggleCommandBar: withWindow((win) => win.toggleCommandBar()),
      printPane: withWindow((win) => {
        void win.printPane();
      }),
      closeActivePaneOrTab: withWindow((win) => win.closeActivePaneOrTab()),
      closeWindow: withWindow((win) => win.closeWindow()),
      copyCurrentUrl: withWindow((win) => {
        win.copyPaneUrl();
      }),
      openFindInPage: withWindow((win) => win.openFindInPage()),
      stepFindInPage: (forward) => withWindow((win) => win.stepFindInPage(forward))(),
      focusUrlBar: withWindow((win) => win.focusActiveUrlBar()),
      reloadPane: withWindow((win) => win.reloadActivePane()),
      hardReloadPane: withWindow((win) => win.hardReloadActivePane()),
      zoomIn: withWindow((win) => win.zoomInActivePane()),
      zoomOut: withWindow((win) => win.zoomOutActivePane()),
      resetZoom: withWindow((win) => win.resetZoomActivePane()),
      togglePaneMute: withWindow((win) => win.toggleActivePaneMute()),
      splitPane: (direction) => withWindow((win) => win.splitActivePane(direction))(),
      toggleFloatPane: withWindow((win) => win.toggleFloatActivePane()),
      toggleZoomPane: withWindow((win) => win.toggleZoomPane()),
      equalizeSplits: withWindow((win) => win.equalizeSplits()),
      rotateSplit: withWindow((win) => win.rotateSplit()),
      swapPane: (direction) => withWindow((win) => win.swapPane(direction))(),
      focusPaneInDirection: (direction) => withWindow((win) => win.focusPaneInDirection(direction))(),
      toggleTabBar: withWindow((win) => win.toggleTabBar()),
      toggleTabBarOrientation: withWindow((win) => win.toggleTabBarOrientation()),
      togglePaneHeaderAutoHide: withWindow((win) => win.togglePaneHeaderAutoHide()),
      sleepInactivePanesNow: withWindow((win) => {
        win.sleepInactivePanesNow();
      }),
      viewPageSource: withWindow((win) => {
        win.viewPaneSource();
      }),
      toggleDevTools: (mode) => withWindow((win) => win.toggleDevToolsActivePane(mode))(),
      goBack: withWindow((win) => win.goBackActivePane()),
      goForward: withWindow((win) => win.goForwardActivePane()),
      toggleBookmark: withWindow((win) => win.toggleBookmark()),
      reopenLastClosed: withWindow((win) => win.reopenLastClosed()),
      clearCurrentSiteData: withWindow((win) => {
        void win.clearCurrentSiteData();
      }),
      clearBrowsingData: withWindow((win) => win.openSettings('privacy')),
      clearCache: withWindow((win) => {
        void win.clearCacheNow();
      }),
      selectNextTab: withWindow((win) => win.cycleTab(1)),
      selectPreviousTab: withWindow((win) => win.cycleTab(-1)),
      togglePinActiveTab: withWindow((win) => win.togglePinActiveTab()),
    },
    { appName: app.name },
  );
}

function looksLikeNavigableInput(input: string): boolean {
  const trimmed = input.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return true;
  return /^localhost(?::\d+)?(?:\/.*)?$/i.test(trimmed) ||
    /^[^\s/]+\.[a-z]{2,}(?::\d+)?(?:[/?#].*)?$/i.test(trimmed);
}

// Keep type-only references so isolated TS builds do not warn about unused exports.
export type WindowManagerSnapshotTypes = DockTargetOption | DragOverlaySnapshot;
