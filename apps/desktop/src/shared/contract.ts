/**
 * Shared IPC contract for the Tilde desktop shell.
 *
 * This file is the single source of truth for the snapshot shapes, bridge
 * interfaces (`window.tilde` / `window.tildeOverlay`) and IPC channel names
 * shared between the Electron main process, the sandboxed preload scripts and
 * the renderer UI. The tiling core adapter plugs in behind the same snapshots.
 */

export type TabBarMode = 'hidden' | 'top' | 'side';

export type ThemePreference = 'system' | 'light' | 'dark';

export type ResolvedTheme = 'dark' | 'light';

/**
 * `horizontal` arranges panes side-by-side (left | right).
 * `vertical` stacks panes (top / bottom).
 */
export type SplitDirection = 'horizontal' | 'vertical';

export type DockDirection = 'left' | 'right' | 'top' | 'bottom';

export type DropZoneKind =
  | 'pane-left'
  | 'pane-right'
  | 'pane-top'
  | 'pane-bottom'
  | 'pane-swap'
  | 'pane-navigate'
  | 'edge-left'
  | 'edge-right'
  | 'edge-top'
  | 'edge-bottom'
  | 'float-detach'
  | 'tab-bar'
  | 'window-detach';

export type DragKind = 'pane' | 'link';

export type SwipeGestureDirection = 'back' | 'forward';

export type SwipeGesturePhase = 'active' | 'committing' | 'cancelling';

export interface SwipeGestureSnapshot {
  paneId: string;
  direction: SwipeGestureDirection;
  /** Normalized swipe progress toward the commit threshold (0..1.25). */
  progress: number;
  /** True once progress crossed 1.0 and releasing will trigger navigation. */
  ready: boolean;
  phase: SwipeGesturePhase;
  /** Resolved shell color scheme (`'dark'` | `'light'`) for the swipe overlay. */
  resolvedTheme?: ResolvedTheme;
}

export interface Point {
  x: number;
  y: number;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PaneSnapshot {
  id: string;
  url: string;
  title: string;
  faviconUrl?: string;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  isAudible: boolean;
  isMuted: boolean;
  isActive: boolean;
  rect: Rect;
  headerRect: Rect;
  contentRect: Rect;
  /** True when the pane header sits under the macOS traffic lights (top-left pane with the tab bar hidden). */
  reservesTrafficLights: boolean;
  /**
   * Background colour of the loaded page, sent while titlebars are pinned. The
   * shell paints it behind the page view, whose rounded top corners would
   * otherwise show the island fill under the straight edge of the titlebar.
   */
  pageBackground?: string;
  /** True when the pane's current URL is saved in bookmarks. */
  isBookmarked?: boolean;
  /** Page zoom factor (1.0 = 100%). Absent or 1 means default zoom. */
  zoomLevel?: number;
  /** True when DevTools is currently inspecting this pane. */
  devToolsOpen?: boolean;
  /** Active DevTools presentation mode for this pane, when open. */
  devToolsMode?: DevToolsMode | null;
  /** True when this pane hosts a docked companion DevTools view for another pane. */
  isDevToolsPane?: boolean;
  /** Page load progress (0..1) while `isLoading` is true. */
  loadingProgress?: number;
  /** Transport security classification of the pane's current URL. */
  securityState?: SiteSecurityState;
  /** Latest load, TLS, or renderer crash error for this pane, if any. */
  error?: PaneErrorSnapshot | null;
  /** True when the pane's backing view has been discarded by Memory Saver. */
  isSleeping?: boolean;
  /** Epoch timestamp (ms) when the pane was put to sleep by Memory Saver. */
  sleptAt?: number;
  /** True when this pane is currently zoomed to fill the workspace. */
  isZoomed?: boolean;
  /** Native on-device page translation state for this pane, if available or active. */
  translation?: PaneTranslationState | null;
}

export interface FloatingPaneSnapshot extends PaneSnapshot {
  /** Marks this pane as floating above the tiled workspace. */
  isFloating: true;
  /** Stacking order among floating panes (higher renders on top). */
  zIndex: number;
  /** True when the floating pane stays pinned above regular floating panes and across tabs. */
  alwaysOnTop: boolean;
  /** Mirrors `isActive`: true when this floating pane is currently focused. */
  focused?: boolean;
  /** True when this floating pane can be closed. */
  canClose?: boolean;
}

export interface GutterSnapshot {
  /** Stable identifier of the split node owning this gutter (unique within the active tab layout). */
  splitPath: string;
  direction: SplitDirection;
  /** Visual gutter slot between the two child areas. */
  rect: Rect;
  /** Enlarged pointer hit target around `rect` for comfortable resizing. */
  hitRect: Rect;
  ratio: number;
}

export interface TabSummary {
  id: string;
  title: string;
  /** True when the tab has an explicit user-assigned custom title. */
  hasCustomTitle?: boolean;
  faviconUrl?: string;
  paneCount: number;
  isActive: boolean;
  isAudible: boolean;
  /** True when the tab's audio output is muted. */
  isMuted?: boolean;
  /** True when the tab is pinned to the start of the tab bar. */
  pinned?: boolean;
  /** Number of sleeping (discarded) panes currently inside this tab. */
  sleepingPaneCount?: number;
}

export interface FindInPageSnapshot {
  paneId: string;
  open: boolean;
  query: string;
  activeMatchOrdinal: number;
  totalMatches: number;
  matchCase?: boolean;
  /** Monotonic token bumped on ⌘F to refocus and select the find input. */
  focusRequestId?: string | number;
}

export interface BookmarkEntry {
  id: string;
  url: string;
  title: string;
  faviconUrl?: string;
  folder?: string;
  createdAt?: number;
}

export type UrlSuggestionKind = 'pane' | 'tab' | 'bookmark' | 'history' | 'url' | 'search';

export interface UrlSuggestion {
  id: string;
  kind: UrlSuggestionKind;
  title: string;
  url: string;
  faviconUrl?: string;
  badge?: string;
  paneId?: string;
  tabId?: string;
  score?: number;
}

export type DownloadState = 'in_progress' | 'paused' | 'completed' | 'cancelled' | 'interrupted';

export interface DownloadItemSnapshot {
  id: string;
  filename: string;
  url: string;
  savePath?: string;
  receivedBytes: number;
  totalBytes: number;
  state: DownloadState;
  startedAt: number;
  completedAt?: number;
  speedBytesPerSec?: number;
  canResume?: boolean;
}

export type DevToolsMode = 'companion-split' | 'detached';

export interface ExtensionActionBadge {
  text?: string;
  backgroundColor?: string;
  textColor?: string;
}

export type ExtensionSource = 'unpacked' | 'crx' | 'webstore';

export interface ExtensionSnapshot {
  /** Chromium extension ID (runtime ID when loaded, or derived/persisted ID when disabled). */
  id: string;
  /** Extension display name from manifest.json (with _locales __MSG_*__ resolution). */
  name: string;
  /** Extension version string from manifest.json. */
  version: string;
  /** Short extension description from manifest.json. */
  description: string;
  /** Manifest format version (2 or 3). */
  manifestVersion?: number;
  /** Resolved `data:image/...;base64,...` icon URL from manifest icons, if present. */
  iconDataUrl?: string;
  /** Alias of `iconDataUrl` for UI toolbar consumers. */
  iconUrl?: string;
  /** Relative popup page path declared in MV3 `action.default_popup` or MV2 `browser_action.default_popup`. */
  defaultPopup?: string;
  /** Full `chrome-extension://<id>/<defaultPopup>` URL when `defaultPopup` is declared. */
  popupUrl?: string;
  /** True when the extension declares a browser action popup. */
  hasPopup?: boolean;
  /** Action tooltip title (`action.default_title` / `browser_action.default_title`). */
  actionTitle?: string;
  /** Optional toolbar action badge (text and colors). */
  badge?: ExtensionActionBadge;
  /** Relative options page path declared in `options_ui.page` or `options_page`. */
  optionsPage?: string;
  /** True when the extension declares an options page. */
  hasOptionsPage?: boolean;
  /** Full `chrome-extension://<id>/<optionsPage>` URL when `optionsPage` is declared. */
  optionsUrl?: string;
  /** True when enabled in Tilde's extension registry. */
  enabled: boolean;
  /** True when pinned to the browser chrome toolbar. */
  pinned: boolean;
  /** True when currently loaded in the active Chromium browsing session. */
  loaded?: boolean;
  /** Resolved directory path of the unpacked (or extracted `.crx`) extension. */
  path: string;
  /** How this extension was registered (`unpacked` folder or extracted `crx` package). */
  source?: ExtensionSource;
  /** Base `chrome-extension://<id>/` URL when loaded. */
  url?: string;
  /** Last load or validation error message if loading failed. */
  error?: string;
}

/** Alias kept in sync with `packages/ui/src/bridge-types.ts`. */
export type ExtensionItemSnapshot = ExtensionSnapshot;

export interface ExtensionsManagerSnapshot {
  open: boolean;
  anchorRect?: Rect;
  placement: 'top' | 'side';
}

export interface ExtensionLoadResult {
  canceled?: boolean;
  extension?: ExtensionSnapshot;
  error?: string;
}

export interface ExtensionPermissionSummary {
  id: string;
  label: string;
  detail?: string;
  highImpact?: boolean;
}

export type WebStoreInstallStage = 'fetching' | 'confirm' | 'installing' | 'error';

export type WebStoreInstallSource = 'webstore-api' | 'pane-header' | 'extensions-manager';

export interface WebStoreInstallPromptSnapshot {
  requestId: string;
  extensionId: string;
  source: WebStoreInstallSource;
  stage: WebStoreInstallStage;
  name: string;
  version?: string;
  description?: string;
  iconDataUrl?: string | null;
  profileName?: string;
  permissions: ExtensionPermissionSummary[];
  hostPermissions: string[];
  downloadedBytes?: number;
  totalBytes?: number | null;
  percent?: number | null;
  errorMessage?: string | null;
  paneId?: string | null;
}

export interface WebStoreInstallResult {
  ok: boolean;
  cancelled?: boolean;
  extension?: ExtensionItemSnapshot;
  error?: string;
}

export type SearchEnginePreset =
  | 'google'
  | 'duckduckgo'
  | 'kagi'
  | 'brave'
  | 'perplexity'
  | 'custom';

export type BlankLinkTarget = 'split' | 'tab';

export interface TildeSettings {
  /** User-selected theme preference (defaults to `'system'`). */
  theme?: ThemePreference;
  searchEngine: SearchEnginePreset;
  customSearchUrl: string;
  restoreSessionOnStartup: boolean;
  newPaneUrl: string;
  blankLinkTarget: BlankLinkTarget;
  downloadDir: string;
  askWhereToSave: boolean;
  /** Automatically check for application updates in the background (defaults to `true`). */
  autoCheckUpdates?: boolean;
  defaultTabBarMode: TabBarMode;
  paneHeaderAutoHide: boolean;
  defaultZoomLevel: number;
  reducedMotion: boolean;
  memorySaverEnabled: boolean;
  memorySaverIdleMinutes: number;
  memorySaverNeverSleepHosts: string[];
  /** Master toggle for Tilde's built-in password manager (defaults to `true`; disable when using an extension). */
  passwordManagerEnabled?: boolean;
  /** Automatically offer to save or update credentials on form submission (defaults to `true`). */
  passwordManagerAutoOfferSave?: boolean;
  /** Require macOS Touch ID / user presence before revealing or copying stored passwords (defaults to `true`). */
  passwordManagerRequireTouchId?: boolean;
  /** Preferred target language BCP-47 tag for native page translation (defaults to macOS/system locale, e.g. `'en'`). */
  translationPreferredLanguage?: string;
  /** Default display mode when translating a page (`'replace'` or `'bilingual'`, defaults to `'replace'`). */
  translationDefaultMode?: TranslationDisplayMode;
  /** Normalized hostnames that should never offer or run automatic page translation. */
  translationNeverTranslateSites?: string[];
  /** Normalized BCP-47 base language tags that should never offer page translation. */
  translationNeverTranslateLanguages?: string[];
}

export type TildeSettingsPatch = Partial<TildeSettings>;

export type ClearDataTimeRange = 'hour' | 'day' | 'week' | 'fourWeeks' | 'all';

export interface ClearDataCategories {
  history?: boolean;
  cookiesAndSiteData?: boolean;
  cache?: boolean;
  downloads?: boolean;
  permissions?: boolean;
}

export interface ClearBrowsingDataRequest {
  range: ClearDataTimeRange;
  categories: ClearDataCategories;
  host?: string;
}

export interface ClearBrowsingDataResult {
  ok: boolean;
  clearedHistoryCount: number;
  clearedDownloadsCount: number;
  clearedOrigins: string[];
  error?: string;
}

export type SiteSecurityState = 'secure' | 'insecure' | 'internal' | 'cert-error';

export type SitePermissionKind =
  | 'camera'
  | 'microphone'
  | 'notifications'
  | 'geolocation'
  | 'clipboard'
  | 'media';

export type PermissionDecision = 'allow' | 'deny' | 'ask';

export interface SitePermissionEntry {
  origin: string;
  permission: SitePermissionKind;
  decision: PermissionDecision;
  updatedAt: number;
}

export interface PendingPermissionPrompt {
  id: string;
  paneId: string;
  origin: string;
  host: string;
  permission: SitePermissionKind;
  createdAt: number;
}

export interface SiteInfoSnapshot {
  origin: string;
  host: string;
  url: string;
  securityState: SiteSecurityState;
  certificateIssuer?: string;
  certificateSubject?: string;
  certificateValidTo?: number;
  certificateError?: string;
  cookieCount: number;
  permissions: SitePermissionEntry[];
}

export type PaneErrorKind = 'network' | 'dns' | 'tls' | 'crash' | 'http' | 'unknown';

export interface PaneErrorSnapshot {
  kind: PaneErrorKind;
  code: number;
  description: string;
  url: string;
  canGoBack: boolean;
  occurredAt: number;
}

export interface HttpAuthPromptSnapshot {
  id: string;
  paneId: string;
  url: string;
  host: string;
  realm: string;
  isProxy: boolean;
}

export interface WebAuthnAccountOption {
  readonly credentialId: string;
  readonly name: string;
  readonly displayName?: string;
  readonly userHandle?: string;
}

export interface WebAuthnAccountPromptSnapshot {
  readonly requestId: string;
  readonly paneId: string | null;
  readonly relyingPartyId: string;
  readonly accounts: readonly WebAuthnAccountOption[];
}

export interface WebAuthnCapabilityStatus {
  readonly touchIdConfigured: boolean;
  readonly keychainAccessGroup: string | null;
  readonly reason:
    | 'configured'
    | 'missing-provisioning-profile'
    | 'missing-entitlement'
    | 'unsupported-platform'
    | 'not-packaged';
  readonly nativeAddonLoaded?: boolean;
  readonly icloudKeychainEntitled?: boolean;
  readonly icloudKeychainAuthorizationState?:
    | 'authorized'
    | 'denied'
    | 'notDetermined'
    | 'unsupported';
}

export type WebAuthnOperationKind = 'get' | 'create';

export type WebAuthnMethodChoice = 'touch-id' | 'hybrid-qr';

export type WebAuthnHybridStage =
  | 'choose-method'
  | 'qr-ready'
  | 'ble-connecting'
  | 'tunnel-connected'
  | 'waiting-device'
  | 'bluetooth-permission'
  | 'bluetooth-off'
  | 'bluetooth-unavailable'
  | 'error';

export interface WebAuthnHybridPromptSnapshot {
  requestId: string;
  paneId: string | null;
  operation: WebAuthnOperationKind;
  relyingPartyId: string;
  origin: string;
  stage: WebAuthnHybridStage;
  /** FIDO:/... CTAP 2.2 hybrid QR code URI (present when stage is qr-ready / ble-connecting / tunnel-connected / waiting-device). */
  qrUri: string | null;
  /** True when local macOS Touch ID is provisioned and allowed by the request's attachment constraints. */
  touchIdAvailable: boolean;
  /** Optional user display hint for create() (e.g. username / displayName). */
  userDisplayName?: string;
  /** Optional human-readable error message when stage === 'error'. */
  errorMessage?: string;
  /** True when the user can retry generating a fresh QR code / rescanning Bluetooth. */
  canRetry?: boolean;
}

/** Metadata-only summary of a stored password entry. NEVER includes plaintext password values. */
export interface PasswordEntrySummary {
  id: string;
  origin: string;
  hostname: string;
  username: string;
  displayName?: string;
  createdAt: number;
  updatedAt: number;
  lastUsedAt?: number;
  usedCount: number;
}

export type PasswordAutofillFieldKind = 'username' | 'current-password' | 'new-password';

export interface PasswordAutofillOption {
  id: string;
  origin: string;
  hostname: string;
  username: string;
  displayName?: string;
}

export interface PasswordAutofillPopoverData {
  paneId: string;
  origin: string;
  hostname: string;
  fieldKind: PasswordAutofillFieldKind;
  canGeneratePassword: boolean;
  options: PasswordAutofillOption[];
}

/** Metadata-only snapshot of a pending credential save/update prompt. NEVER includes plaintext password values. */
export interface PasswordSavePromptSnapshot {
  promptId: string;
  paneId: string;
  origin: string;
  hostname: string;
  username: string;
  mode: 'save' | 'update';
  existingEntryId?: string;
  passwordLength: number;
  createdAt: number;
}

export type PasswordSavePromptDecision = 'save' | 'update' | 'never' | 'dismiss';

export interface SavePasswordInput {
  origin: string;
  username: string;
  password: string;
  displayName?: string;
}

export interface UpdatePasswordInput {
  origin?: string;
  username?: string;
  password?: string;
  displayName?: string;
}

export interface PasswordRevealResult {
  ok: boolean;
  password?: string;
  cancelled?: boolean;
  error?: string;
}

export interface PasswordCopyResult {
  ok: boolean;
  cancelled?: boolean;
  error?: string;
}

export interface GeneratePasswordOptions {
  length?: number;
  uppercase?: boolean;
  lowercase?: boolean;
  digits?: boolean;
  symbols?: boolean;
}

export interface GeneratedPasswordResult {
  password: string;
  length: number;
}

export interface PasswordImportResult {
  ok: boolean;
  cancelled?: boolean;
  importedCount: number;
  updatedCount: number;
  skippedCount: number;
  error?: string;
}

export interface PasswordExportResult {
  ok: boolean;
  cancelled?: boolean;
  exportedCount: number;
  filePath?: string;
  error?: string;
}

export interface NeverSaveOriginEntry {
  origin: string;
  hostname: string;
  createdAt: number;
}

export type TranslationDisplayMode = 'replace' | 'bilingual';

export type TranslationStatus =
  | 'idle'
  | 'detecting'
  | 'downloading-pack'
  | 'translating'
  | 'translated'
  | 'error';

export interface TranslationLanguageOption {
  /** Normalized BCP-47 language code (e.g. `'en'`, `'ko'`, `'ja'`, `'zh-Hans'`). */
  code: string;
  /** Localized display name in the UI language (e.g. `'Korean'`). */
  label: string;
  /** Endonym / native display name (e.g. `'한국어'`). */
  nativeLabel?: string;
  /** True when the on-device translation language pack is already installed locally. */
  installed?: boolean;
}

export interface PaneTranslationState {
  paneId: string;
  /** Detected page language BCP-47 tag, or `null` if unknown / not yet detected. */
  detectedLanguage: string | null;
  /** Active source language BCP-47 tag used for translation (defaults to `detectedLanguage`), or `null`. */
  sourceLanguage: string | null;
  /** Target language BCP-47 tag (e.g. user's preferred language or manual selection). */
  targetLanguage: string;
  /** Active display mode (`'replace'` or `'bilingual'`). */
  mode: TranslationDisplayMode;
  /** Current lifecycle status for this pane's translation. */
  status: TranslationStatus;
  /** Human-readable error message when `status === 'error'`. */
  error?: string | null;
  /** True when on-device translation is supported and available for this pane/language pair. */
  available: boolean;
  /** Number of DOM text blocks translated so far during progressive translation. */
  translatedBlockCount?: number;
  /** Total number of translatable DOM text blocks discovered in the page. */
  totalBlockCount?: number;
  /** True when the pane's current hostname is in `translationNeverTranslateSites`. */
  siteNeverTranslate: boolean;
  /** True when `detectedLanguage` is in `translationNeverTranslateLanguages`. */
  languageNeverTranslate: boolean;
}

export interface TranslatePaneOptions {
  sourceLanguage?: string | null;
  targetLanguage?: string;
  mode?: TranslationDisplayMode;
}

export interface ToastSnapshot {
  id: string;
  message: string;
  tone?: 'neutral' | 'success' | 'warning' | 'error';
  createdAt: number;
}

export type SwapDirection = 'left' | 'right' | 'up' | 'down';

export type ProfileAvatarIcon = 'user' | 'briefcase' | 'code' | 'book' | 'globe' | 'sparkles';

export interface ProfileSummary {
  id: string;
  name: string;
  icon: ProfileAvatarIcon;
  isDefault: boolean;
  openWindowCount: number;
  tabCount: number;
  lastUsedAt: number;
}

export interface CreateProfileInput {
  name: string;
  icon?: ProfileAvatarIcon;
  openWindow?: boolean;
}

export interface UpdateProfileInput {
  name?: string;
  icon?: ProfileAvatarIcon;
}

export type UpdateStateKind =
  | 'disabled'
  | 'idle'
  | 'checking'
  | 'available'
  | 'verifying'
  | 'downloaded'
  | 'up-to-date'
  | 'error';

export interface UpdateDownloadProgress {
  phase: 'downloading' | 'verifying';
  downloadedBytes: number;
  totalBytes: number | null;
  /** 0..100 when totalBytes is known, null for indeterminate. */
  percent: number | null;
  bytesPerSecond: number | null;
  etaSeconds: number | null;
  startedAt: number;
}

export interface UpdateStatusSnapshot {
  state: UpdateStateKind;
  currentVersion: string;
  availableVersion: string | null;
  releaseName: string | null;
  releaseNotes: string | null;
  releaseDate: string | null;
  checkedAt: number | null;
  errorMessage: string | null;
  feedUrl: string | null;
  supported: boolean;
  downloadProgress?: UpdateDownloadProgress | null;
}

export type TopPopoverKind =
  | 'none'
  | 'downloads'
  | 'url-autocomplete'
  | 'site-info'
  | 'tab-context-menu'
  | 'pane-devtools-menu'
  | 'pane-overflow-menu'
  | 'tabbar-overflow-menu'
  | 'profile-switcher'
  | 'password-autofill'
  | 'translation';

export interface TopPopoverState {
  kind: TopPopoverKind;
  paneId?: string;
  tabId?: string;
  anchorRect?: Rect;
  placement?: 'top' | 'side' | 'below';
  query?: string;
  /** Highlighted suggestion index for `url-autocomplete` (`-1` means none). */
  selectedIndex?: number;
  /** Authoritative suggestion list synced from the URL bar editor. */
  suggestions?: UrlSuggestion[];
  siteInfo?: SiteInfoSnapshot | null;
  passwordAutofill?: PasswordAutofillPopoverData | null;
  /** Target pane id for `'translation'` popover (mirrors `paneId` when opened for a pane). */
  translationTargetPaneId?: string | null;
}

export interface WorkspaceSnapshot {
  tabBarMode: TabBarMode;
  sidebarWidth: number;
  windowFocused: boolean;
  /** Resolved active color scheme (`'dark'` | `'light'`) derived from user preference and macOS system appearance. */
  resolvedTheme?: ResolvedTheme;
  /** Stable numeric Electron window identifier for multi-window drag/routing. */
  windowId?: number;
  /** True while the native macOS window is in full-screen mode (traffic lights live in the auto-hiding menu bar). */
  isFullScreen?: boolean;
  /** Pane currently occupying full-bleed HTML5 fullscreen (`Element.requestFullscreen()`), if any. */
  htmlFullScreenPaneId?: string | null;
  windowSize: { width: number; height: number };
  workspaceRect: Rect;
  topBarRect: Rect;
  sidebarRect: Rect;
  activeTabId: string;
  tabs: TabSummary[];
  /** Panes of the active tab, in layout order. */
  panes: PaneSnapshot[];
  /** Floating pane islands visible in the active workspace, sorted by ascending `zIndex`. */
  floatingPanes: FloatingPaneSnapshot[];
  gutters: GutterSnapshot[];
  activePaneId: string;
  /** Monotonic request id that asks the UI to focus the inline URL bar for the active pane. */
  urlFocusRequestId?: string | number;
  /** Monotonic request id that asks the UI to start inline tab renaming. */
  tabRenameRequestId?: string | number;
  /** Target tab id for `tabRenameRequestId` (defaults to `activeTabId` when omitted). */
  tabRenameTargetId?: string;
  /**
   * True when pane titlebars hide and float over the page, which then fills
   * the whole pane. Set by the window layer; absent means pinned.
   */
  paneHeaderAutoHide?: boolean;
  /** The floating titlebar currently mounted above the page views, if any. */
  floatingHeader?: FloatingHeaderSnapshot | null;
  /** True while a pane drag session is active in the window. */
  dragActive?: boolean;
  /** True while the command bar overlay is open. */
  commandBarOpen?: boolean;
  /** Per-pane Find in Page state for the active find session, if open. */
  findInPage?: FindInPageSnapshot | null;
  /** Active and recent downloads shown by the tab-bar Downloads status pill. */
  downloads?: DownloadItemSnapshot[];
  /** Saved bookmarks used for star state and inline URL autocomplete. */
  bookmarks?: BookmarkEntry[];
  /** Recent navigation history used for inline URL autocomplete. */
  history?: CommandHistoryEntry[];
  /** True when at least one closed tab or pane can be reopened with ⇧⌘T. */
  canReopenClosed?: boolean;
  /** Registered Chrome extensions (enabled and disabled) in Tilde's registry. */
  extensions?: ExtensionSnapshot[];
  /** Top-layer Extensions Manager popover state (mounted above native pane views). */
  extensionsManager?: ExtensionsManagerSnapshot | null;
  /** Pending Chrome Web Store extension install prompt awaiting confirmation or in progress. */
  pendingExtensionInstall?: WebStoreInstallPromptSnapshot | null;
  /** Current persisted user settings for Tilde. */
  settings?: TildeSettings;
  /** Identifier of the currently zoomed pane, or `null` when no pane is zoomed. */
  zoomedPaneId?: string | null;
  /** True while the Settings view / overlay is open. */
  settingsOpen?: boolean;
  /** Currently selected section within Settings. */
  settingsSection?: string;
  /** Active top-layer popover mounted above native pane views, if any. */
  topPopover?: TopPopoverState;
  /** Currently hovered link URL in the active pane for the status bubble, or `null`. */
  hoveredLinkUrl?: string | null;
  /** Pending site permission prompt awaiting user decision, if any. */
  pendingPermission?: PendingPermissionPrompt | null;
  /** Pending HTTP Basic/Digest/Proxy authentication prompt, if any. */
  pendingHttpAuth?: HttpAuthPromptSnapshot | null;
  /** Pending WebAuthn / Passkey account selection prompt, if any. */
  pendingWebAuthnAccountPrompt?: WebAuthnAccountPromptSnapshot | null;
  /** Pending WebAuthn CTAP 2.2 hybrid passkey (Phone QR / caBLEv2) or unified method picker prompt, if any. */
  pendingWebAuthnHybridPrompt?: WebAuthnHybridPromptSnapshot | null;
  /** Platform WebAuthn / Touch ID Passkey capability status, if available. */
  webAuthnStatus?: WebAuthnCapabilityStatus;
  /** Pending built-in password manager save/update prompt (metadata only, never plaintext), if any. */
  pendingPasswordSavePrompt?: PasswordSavePromptSnapshot | null;
  /** Active transient toast notifications. */
  toasts?: ToastSnapshot[];
  /** Active browser profile owning this window (defaults to the `'default'` Personal profile). */
  activeProfile?: ProfileSummary;
  /** All registered browser profiles available in the Profile Switcher. */
  profiles?: ProfileSummary[];
  /** Current application auto-update status snapshot, if available. */
  updateStatus?: UpdateStatusSnapshot;
}

/** Where the floating pane titlebar view sits, in window content coordinates. */
export interface FloatingHeaderSnapshot {
  paneId: string;
  rect: Rect;
  /** False while the titlebar fades out before its view is detached or is hidden during a drag. */
  visible: boolean;
  /** True while a pane drag is active and this view stays mounted only to preserve pointer capture. */
  dragging?: boolean;
}

export interface DockTargetOption {
  kind: DropZoneKind;
  targetPaneId?: string;
  rect: Rect;
  active: boolean;
}

export interface DragActiveDrop {
  kind: DropZoneKind;
  targetPaneId?: string;
  previewRect: Rect;
  remainderRect?: Rect;
  label: string;
}

export interface DragOverlaySnapshot {
  active: boolean;
  /** Distinguishes pane-header drags from link/URL drags. Absent or `'pane'` means pane drag. */
  dragKind?: DragKind;
  draggedPaneId: string;
  draggedTitle: string;
  draggedFaviconUrl?: string;
  /** Normalized `http:` / `https:` URL when `dragKind === 'link'` (empty during protected external dragover). */
  draggedUrl?: string;
  /** Source pane id for in-app link drags, or `null` for external drags from another app. */
  sourcePaneId?: string | null;
  sourceRect: Rect;
  sourceReflowLabel: string;
  pointer: Point;
  hoveredPaneId: string | null;
  targets: DockTargetOption[];
  activeDrop: DragActiveDrop | null;
  shiftPressed: boolean;
  /** True while Option (⌥) is held to detach the dragged pane or float a dropped link. */
  altPressed?: boolean;
  /** Resolved shell color scheme (`'dark'` | `'light'`) for the drag overlay. */
  resolvedTheme?: ResolvedTheme;
}

export interface LinkDragStartPayload {
  url?: string;
  uriList?: string;
  plainText?: string;
  title?: string;
  pointerX: number;
  pointerY: number;
  altPressed?: boolean;
  isExternal?: boolean;
}

export interface LinkDropPayload {
  url?: string;
  uriList?: string;
  plainText?: string;
  title?: string;
  pointerX?: number;
  pointerY?: number;
  altPressed?: boolean;
}

export interface CommandHistoryEntry {
  url: string;
  title: string;
  faviconUrl?: string;
}

export interface CommandBarSnapshot {
  open: boolean;
  initialQuery?: string;
  commandsOnly?: boolean;
  workspace: WorkspaceSnapshot;
  history?: CommandHistoryEntry[];
  bookmarks?: BookmarkEntry[];
  /** Resolved shell color scheme (`'dark'` | `'light'`) for the command bar overlay. */
  resolvedTheme?: ResolvedTheme;
}

export type CommandOpenTarget = 'current' | 'split' | 'floating';

export interface CommandExecutionRequest {
  kind: 'pane' | 'tab' | 'action' | 'navigate' | 'search';
  paneId?: string;
  tabId?: string;
  actionId?: string;
  input?: string;
  target?: CommandOpenTarget;
}

/**
 * Bridge exposed as `window.tilde` in the chrome (shell) renderer.
 */
export interface TildeShellBridge {
  getState(): Promise<WorkspaceSnapshot>;
  onStateChange(listener: (state: WorkspaceSnapshot) => void): () => void;
  createTab(options?: { url?: string }): Promise<void>;
  selectTab(tabId: string): Promise<void>;
  closeTab(tabId: string): Promise<void>;
  toggleTabBar(): Promise<void>;
  toggleTabBarOrientation(): Promise<void>;
  setTabBarMode(mode: TabBarMode): Promise<void>;
  resizeSidebar(width: number): Promise<void>;
  focusPane(paneId: string): Promise<void>;
  navigatePane(paneId: string, input: string): Promise<void>;
  reloadPane(paneId: string, options?: { ignoreCache?: boolean }): Promise<void>;
  goBack(paneId: string): Promise<void>;
  goForward(paneId: string): Promise<void>;
  splitPane(paneId: string, direction: DockDirection, url?: string): Promise<void>;
  closePane(paneId: string): Promise<void>;
  resizeGutter(splitPath: string, deltaPx: number): Promise<void>;
  startPaneDrag(paneId: string, pointerX: number, pointerY: number): Promise<void>;
  updatePaneDrag(
    pointerX: number,
    pointerY: number,
    shiftPressed: boolean,
    altPressed?: boolean,
  ): Promise<void>;
  endPaneDrag(commit: boolean): Promise<void>;
  startLinkDrag(payload: LinkDragStartPayload): Promise<void>;
  endLinkDrag?(commit: boolean, payload?: LinkDropPayload): Promise<void>;
  togglePaneHeaderAutoHide(): Promise<void>;
  setPaneHeaderAutoHide(enabled: boolean): Promise<void>;
  /** Keeps the floating titlebar open while `hold` is true (URL field being edited). */
  holdPaneHeader(hold: boolean): Promise<void>;
  floatPane(paneId: string, rect?: Rect): Promise<void>;
  dockFloatingPane(paneId: string, targetPaneId?: string, direction?: DockDirection): Promise<void>;
  moveFloatingPane(paneId: string, x: number, y: number): Promise<void>;
  resizeFloatingPane(paneId: string, rect: Rect): Promise<void>;
  focusFloatingPane(paneId: string): Promise<void>;
  setFloatingPaneAlwaysOnTop(paneId: string, alwaysOnTop: boolean): Promise<void>;
  openCommandBar(initialQuery?: string): Promise<void>;
  closeCommandBar(): Promise<void>;
  /** Reopens the most recently closed tab or pane (⇧⌘T). */
  reopenLastClosed?(): Promise<void>;
  /** Per-pane Find in Page (⌘F). */
  openFindInPage?(paneId?: string): Promise<void>;
  findInPage?(
    paneId: string,
    query: string,
    options?: { forward?: boolean; findNext?: boolean; matchCase?: boolean },
  ): Promise<void>;
  stopFindInPage?(paneId: string, clearSelection?: boolean): Promise<void>;
  /** Inline ⌘L URL autocomplete, bookmarks, and zoom controls. */
  queryUrlSuggestions?(query: string, paneId?: string): Promise<UrlSuggestion[]>;
  toggleBookmark?(paneId: string): Promise<void>;
  setPaneZoom?(paneId: string, zoomLevel: number): Promise<void>;
  resetPaneZoom?(paneId: string): Promise<void>;
  /** Audio mute controls for panes and tabs. */
  togglePaneMute?(paneId: string): Promise<void>;
  toggleTabMute?(tabId: string): Promise<void>;
  /** Downloads status pill and popover actions. */
  pauseDownload?(downloadId: string): Promise<void>;
  resumeDownload?(downloadId: string): Promise<void>;
  cancelDownload?(downloadId: string): Promise<void>;
  openDownload?(downloadId: string): Promise<void>;
  revealDownload?(downloadId: string): Promise<void>;
  clearCompletedDownloads?(): Promise<void>;
  removeDownload?(downloadId: string): Promise<void>;
  /** Reorders a tab within the flat tab list (before `beforeTabId`, or to the end of its section). */
  reorderTab?(tabId: string, beforeTabId?: string): Promise<void>;
  /** Chrome extension registry and lifecycle actions. */
  listExtensions?(): Promise<ExtensionSnapshot[]>;
  pickAndLoadExtension?(): Promise<ExtensionLoadResult>;
  loadExtension?(targetPath: string): Promise<ExtensionLoadResult>;
  installUnpackedExtension?(directoryPath?: string): Promise<ExtensionSnapshot | null>;
  toggleExtensionEnabled?(extensionId: string, enabled?: boolean): Promise<ExtensionSnapshot | null>;
  setExtensionEnabled?(extensionId: string, enabled: boolean): Promise<ExtensionSnapshot | null>;
  toggleExtensionPinned?(extensionId: string, pinned?: boolean): Promise<ExtensionSnapshot | null>;
  setExtensionPinned?(extensionId: string, pinned: boolean): Promise<ExtensionSnapshot | null>;
  reloadExtension?(extensionId: string): Promise<ExtensionSnapshot | null>;
  openExtensionOptions?(extensionId: string): Promise<void>;
  removeExtension?(extensionId: string): Promise<boolean>;
  openExtensionPopup?(extensionId: string, anchorRect?: Rect): Promise<void>;
  closeExtensionPopup?(): Promise<void>;
  toggleExtensionsManager?(anchorRect?: Rect, placement?: 'top' | 'side'): Promise<void>;
  closeExtensionsManager?(): Promise<void>;
  installExtensionFromWebStore?(
    input: string,
    options?: { paneId?: string; source?: WebStoreInstallSource },
  ): Promise<WebStoreInstallResult>;
  confirmWebStoreInstall?(requestId: string): Promise<WebStoreInstallResult>;
  cancelWebStoreInstall?(requestId: string): Promise<boolean>;
  /** Per-pane DevTools controls (companion split ⌥⌘I or detached window). */
  openDevTools?(paneId: string, mode?: DevToolsMode): Promise<void>;
  toggleDevTools?(paneId: string, mode?: DevToolsMode): Promise<void>;
  closeDevTools?(paneId: string): Promise<void>;
  /** Multi-window lifecycle and cross-window tab/pane drag & detach. */
  newWindow?(): Promise<void>;
  closeWindow?(): Promise<void>;
  startTabDrag?(tabId: string): Promise<void>;
  endTabDrag?(
    tabId: string,
    screenX: number,
    screenY: number,
    droppedOutside?: boolean,
  ): Promise<void>;
  acceptCrossWindowTabDrop?(sourceWindowId: number, tabId: string, beforeTabId?: string): Promise<void>;
  detachTabToNewWindow?(tabId: string, screenX?: number, screenY?: number): Promise<void>;
  detachPaneToNewWindow?(paneId: string, screenX?: number, screenY?: number): Promise<void>;
  /** Two-finger trackpad back/forward swipe indicator state (used by the edge-chevron overlay view). */
  getSwipeGestureState?(): Promise<SwipeGestureSnapshot | null>;
  onSwipeGestureChange?(listener: (state: SwipeGestureSnapshot | null) => void): () => void;
  /** Persisted settings management and Settings overlay navigation. */
  getSettings?(): Promise<TildeSettings>;
  updateSettings?(patch: TildeSettingsPatch): Promise<TildeSettings>;
  resetSettings?(): Promise<TildeSettings>;
  openSettings?(section?: string): Promise<void>;
  closeSettings?(): Promise<void>;
  pickDownloadDirectory?(): Promise<string | null>;
  /** Browsing data clean-up and per-site security/data inspection. */
  clearBrowsingData?(req: ClearBrowsingDataRequest): Promise<ClearBrowsingDataResult>;
  clearSiteData?(originOrUrl: string, reloadPaneId?: string): Promise<ClearBrowsingDataResult>;
  getSiteInfo?(paneId: string): Promise<SiteInfoSnapshot | null>;
  /** Per-origin site permission policies and live permission prompts. */
  listSitePermissions?(): Promise<SitePermissionEntry[]>;
  setSitePermission?(
    origin: string,
    permission: SitePermissionKind,
    decision: PermissionDecision,
  ): Promise<void>;
  clearSitePermissions?(origin?: string): Promise<void>;
  respondPermissionPrompt?(
    promptId: string,
    decision: PermissionDecision,
    remember: boolean,
  ): Promise<void>;
  /** Web-platform resilience, printing, source view, HTTP auth, and toast feedback. */
  retryPane?(paneId: string): Promise<void>;
  printPane?(paneId: string): Promise<void>;
  viewPaneSource?(paneId: string): Promise<void>;
  copyPaneUrl?(paneId: string): Promise<void>;
  respondHttpAuth?(
    promptId: string,
    username: string,
    password: string,
    cancelled?: boolean,
  ): Promise<void>;
  dismissToast?(toastId: string): Promise<void>;
  /** Tiling ergonomics, tab pinning/duplication, and Memory Saver controls. */
  toggleZoomPane?(paneId?: string): Promise<void>;
  equalizeSplits?(): Promise<void>;
  rotateSplit?(paneId?: string): Promise<void>;
  swapPane?(direction: SwapDirection, paneId?: string): Promise<void>;
  focusPaneInDirection?(direction: SwapDirection | DockDirection): Promise<void>;
  cycleTab?(delta: 1 | -1): Promise<void>;
  selectTabByIndex?(index: number): Promise<void>;
  setTabPinned?(tabId: string, pinned: boolean): Promise<void>;
  renameTab?(tabId: string, title: string): Promise<void>;
  /** Requests inline rename mode in chromeView for a tab (defaults to active tab). */
  requestTabRename?(tabId?: string): Promise<void>;
  duplicateTab?(tabId?: string): Promise<void>;
  duplicatePane?(paneId?: string): Promise<void>;
  sleepPane?(paneId: string): Promise<void>;
  wakePane?(paneId: string): Promise<void>;
  sleepInactivePanesNow?(): Promise<void>;
  /** Top-layer popovers rendered above native pane views. */
  openTopPopover?(state: TopPopoverState): Promise<void>;
  closeTopPopover?(): Promise<void>;
  /** Browser profile management and cross-profile window switching. */
  listProfiles?(): Promise<ProfileSummary[]>;
  createProfile?(input: CreateProfileInput): Promise<ProfileSummary>;
  updateProfile?(profileId: string, patch: UpdateProfileInput): Promise<ProfileSummary>;
  deleteProfile?(profileId: string): Promise<boolean>;
  switchProfile?(profileId: string): Promise<void>;
  openProfileWindow?(profileId: string): Promise<void>;
  /** Application auto-update status queries and actions. */
  getUpdateStatus?(): Promise<UpdateStatusSnapshot>;
  checkForUpdates?(): Promise<UpdateStatusSnapshot>;
  quitAndInstallUpdate?(): Promise<boolean>;
  cancelUpdateDownload?(): Promise<boolean>;
  /** WebAuthn / Passkey account picker response and Touch ID capability status. */
  respondWebAuthnAccount?(requestId: string, credentialId: string | null): Promise<boolean>;
  getWebAuthnStatus?(): Promise<WebAuthnCapabilityStatus>;
  chooseWebAuthnMethod?(requestId: string, method: WebAuthnMethodChoice): Promise<boolean>;
  cancelWebAuthnHybrid?(requestId: string): Promise<boolean>;
  retryWebAuthnHybrid?(requestId: string): Promise<boolean>;
  /** Built-in password manager vault, CSV import/export, autofill, and save prompt controls. */
  listPasswords?(query?: string): Promise<PasswordEntrySummary[]>;
  savePassword?(input: SavePasswordInput): Promise<PasswordEntrySummary>;
  updatePassword?(id: string, patch: UpdatePasswordInput): Promise<PasswordEntrySummary | null>;
  deletePassword?(id: string): Promise<boolean>;
  revealPassword?(id: string): Promise<PasswordRevealResult>;
  copyPassword?(id: string): Promise<PasswordCopyResult>;
  generatePassword?(options?: GeneratePasswordOptions): Promise<GeneratedPasswordResult>;
  listNeverSavePasswordOrigins?(): Promise<NeverSaveOriginEntry[]>;
  removeNeverSavePasswordOrigin?(origin: string): Promise<boolean>;
  importPasswordsCsv?(filePath?: string): Promise<PasswordImportResult>;
  exportPasswordsCsv?(filePath?: string): Promise<PasswordExportResult>;
  selectPasswordAutofill?(paneId: string, entryId: string): Promise<boolean>;
  fillGeneratedPassword?(paneId: string, options?: GeneratePasswordOptions): Promise<boolean>;
  respondPasswordSavePrompt?(
    promptId: string,
    decision: PasswordSavePromptDecision,
    options?: { username?: string },
  ): Promise<boolean>;
  /** Native on-device page translation controls and language pack discovery. */
  getPaneTranslationState?(paneId: string): Promise<PaneTranslationState | null>;
  translatePane?(
    paneId: string,
    options?: TranslatePaneOptions,
  ): Promise<PaneTranslationState | null>;
  setPaneTranslationTargetLanguage?(
    paneId: string,
    targetLanguage: string,
  ): Promise<PaneTranslationState | null>;
  setPaneTranslationMode?(
    paneId: string,
    mode: TranslationDisplayMode,
  ): Promise<PaneTranslationState | null>;
  revertPaneTranslation?(paneId: string): Promise<PaneTranslationState | null>;
  setNeverTranslateSite?(
    hostOrUrl: string,
    neverTranslate: boolean,
    paneId?: string,
  ): Promise<boolean>;
  setNeverTranslateLanguage?(
    languageCode: string,
    neverTranslate: boolean,
    paneId?: string,
  ): Promise<boolean>;
  listTranslationLanguages?(): Promise<TranslationLanguageOption[]>;
  detectPaneLanguage?(paneId: string): Promise<PaneTranslationState | null>;
}

/** Bridge exposed as `window.tildeOverlay` in the transparent drag-overlay renderer. */
export interface TildeOverlayBridge {
  getDragState(): Promise<DragOverlaySnapshot | null>;
  onDragStateChange(listener: (state: DragOverlaySnapshot | null) => void): () => void;
  updatePaneDrag(
    pointerX: number,
    pointerY: number,
    shiftPressed: boolean,
    altPressed?: boolean,
  ): Promise<void>;
  endPaneDrag(commit: boolean): Promise<void>;
  updateLinkDrag(pointerX: number, pointerY: number, altPressed?: boolean): Promise<void>;
  endLinkDrag(commit: boolean, payload?: LinkDropPayload): Promise<void>;
}

/** Bridge exposed as `window.tildeCommand` in the transparent command bar overlay. */
export interface TildeCommandBridge {
  getState(): Promise<CommandBarSnapshot>;
  onStateChange(listener: (state: CommandBarSnapshot) => void): () => void;
  close(): Promise<void>;
  execute(request: CommandExecutionRequest): Promise<void>;
  queryUrlSuggestions?(query: string, paneId?: string): Promise<UrlSuggestion[]>;
  toggleBookmark?(paneId?: string): Promise<void>;
}

export const IPC_CHANNELS = {
  shell: {
    getState: 'tilde:get-state',
    stateChanged: 'tilde:state-changed',
    createTab: 'tilde:create-tab',
    selectTab: 'tilde:select-tab',
    closeTab: 'tilde:close-tab',
    toggleTabBar: 'tilde:toggle-tab-bar',
    toggleTabBarOrientation: 'tilde:toggle-tab-bar-orientation',
    setTabBarMode: 'tilde:set-tab-bar-mode',
    resizeSidebar: 'tilde:resize-sidebar',
    focusPane: 'tilde:focus-pane',
    navigatePane: 'tilde:navigate-pane',
    reloadPane: 'tilde:reload-pane',
    goBack: 'tilde:go-back',
    goForward: 'tilde:go-forward',
    splitPane: 'tilde:split-pane',
    closePane: 'tilde:close-pane',
    resizeGutter: 'tilde:resize-gutter',
    startPaneDrag: 'tilde:start-pane-drag',
    updatePaneDrag: 'tilde:update-pane-drag',
    endPaneDrag: 'tilde:end-pane-drag',
    startLinkDrag: 'tilde:start-link-drag',
    endLinkDrag: 'tilde:end-link-drag',
    togglePaneHeaderAutoHide: 'tilde:toggle-pane-header-auto-hide',
    setPaneHeaderAutoHide: 'tilde:set-pane-header-auto-hide',
    holdPaneHeader: 'tilde:hold-pane-header',
    floatPane: 'tilde:float-pane',
    dockFloatingPane: 'tilde:dock-floating-pane',
    moveFloatingPane: 'tilde:move-floating-pane',
    resizeFloatingPane: 'tilde:resize-floating-pane',
    focusFloatingPane: 'tilde:focus-floating-pane',
    setFloatingPaneAlwaysOnTop: 'tilde:set-floating-pane-always-on-top',
    openCommandBar: 'tilde:open-command-bar',
    closeCommandBar: 'tilde:close-command-bar',
    reopenLastClosed: 'tilde:reopen-last-closed',
    openFindInPage: 'tilde:open-find-in-page',
    findInPage: 'tilde:find-in-page',
    stopFindInPage: 'tilde:stop-find-in-page',
    queryUrlSuggestions: 'tilde:query-url-suggestions',
    toggleBookmark: 'tilde:toggle-bookmark',
    setPaneZoom: 'tilde:set-pane-zoom',
    resetPaneZoom: 'tilde:reset-pane-zoom',
    togglePaneMute: 'tilde:toggle-pane-mute',
    toggleTabMute: 'tilde:toggle-tab-mute',
    pauseDownload: 'tilde:pause-download',
    resumeDownload: 'tilde:resume-download',
    cancelDownload: 'tilde:cancel-download',
    openDownload: 'tilde:open-download',
    revealDownload: 'tilde:reveal-download',
    clearCompletedDownloads: 'tilde:clear-completed-downloads',
    removeDownload: 'tilde:remove-download',
    reorderTab: 'tilde:reorder-tab',
    listExtensions: 'tilde:list-extensions',
    pickAndLoadExtension: 'tilde:pick-and-load-extension',
    loadExtension: 'tilde:load-extension',
    toggleExtensionEnabled: 'tilde:toggle-extension-enabled',
    toggleExtensionPinned: 'tilde:toggle-extension-pinned',
    reloadExtension: 'tilde:reload-extension',
    openExtensionOptions: 'tilde:open-extension-options',
    removeExtension: 'tilde:remove-extension',
    openExtensionPopup: 'tilde:open-extension-popup',
    closeExtensionPopup: 'tilde:close-extension-popup',
    toggleExtensionsManager: 'tilde:toggle-extensions-manager',
    closeExtensionsManager: 'tilde:close-extensions-manager',
    installExtensionFromWebStore: 'tilde:install-extension-from-webstore',
    confirmWebStoreInstall: 'tilde:confirm-webstore-install',
    cancelWebStoreInstall: 'tilde:cancel-webstore-install',
    openDevTools: 'tilde:open-devtools',
    toggleDevTools: 'tilde:toggle-devtools',
    closeDevTools: 'tilde:close-devtools',
    newWindow: 'tilde:new-window',
    closeWindow: 'tilde:close-window',
    startTabDrag: 'tilde:start-tab-drag',
    endTabDrag: 'tilde:end-tab-drag',
    acceptCrossWindowTabDrop: 'tilde:accept-cross-window-tab-drop',
    detachTabToNewWindow: 'tilde:detach-tab-to-new-window',
    detachPaneToNewWindow: 'tilde:detach-pane-to-new-window',
    getSwipeGestureState: 'tilde:get-swipe-gesture-state',
    swipeGestureChanged: 'tilde:swipe-gesture-changed',
    getSettings: 'tilde:get-settings',
    updateSettings: 'tilde:update-settings',
    resetSettings: 'tilde:reset-settings',
    openSettings: 'tilde:open-settings',
    closeSettings: 'tilde:close-settings',
    pickDownloadDirectory: 'tilde:pick-download-directory',
    clearBrowsingData: 'tilde:clear-browsing-data',
    clearSiteData: 'tilde:clear-site-data',
    getSiteInfo: 'tilde:get-site-info',
    listSitePermissions: 'tilde:list-site-permissions',
    setSitePermission: 'tilde:set-site-permission',
    clearSitePermissions: 'tilde:clear-site-permissions',
    respondPermissionPrompt: 'tilde:respond-permission-prompt',
    retryPane: 'tilde:retry-pane',
    printPane: 'tilde:print-pane',
    viewPaneSource: 'tilde:view-pane-source',
    copyPaneUrl: 'tilde:copy-pane-url',
    respondHttpAuth: 'tilde:respond-http-auth',
    dismissToast: 'tilde:dismiss-toast',
    toggleZoomPane: 'tilde:toggle-zoom-pane',
    equalizeSplits: 'tilde:equalize-splits',
    rotateSplit: 'tilde:rotate-split',
    swapPane: 'tilde:swap-pane',
    focusPaneInDirection: 'tilde:focus-pane-in-direction',
    cycleTab: 'tilde:cycle-tab',
    selectTabByIndex: 'tilde:select-tab-by-index',
    setTabPinned: 'tilde:set-tab-pinned',
    renameTab: 'tilde:rename-tab',
    requestTabRename: 'tilde:request-tab-rename',
    duplicateTab: 'tilde:duplicate-tab',
    duplicatePane: 'tilde:duplicate-pane',
    sleepPane: 'tilde:sleep-pane',
    wakePane: 'tilde:wake-pane',
    sleepInactivePanesNow: 'tilde:sleep-inactive-panes-now',
    openTopPopover: 'tilde:open-top-popover',
    closeTopPopover: 'tilde:close-top-popover',
    listProfiles: 'tilde:list-profiles',
    createProfile: 'tilde:create-profile',
    updateProfile: 'tilde:update-profile',
    deleteProfile: 'tilde:delete-profile',
    switchProfile: 'tilde:switch-profile',
    openProfileWindow: 'tilde:open-profile-window',
    getUpdateStatus: 'tilde:get-update-status',
    checkForUpdates: 'tilde:check-for-updates',
    quitAndInstallUpdate: 'tilde:quit-and-install-update',
    cancelUpdateDownload: 'tilde:cancel-update-download',
    respondWebAuthnAccount: 'tilde:respond-webauthn-account',
    getWebAuthnStatus: 'tilde:get-webauthn-status',
    chooseWebAuthnMethod: 'tilde:choose-webauthn-method',
    cancelWebAuthnHybrid: 'tilde:cancel-webauthn-hybrid',
    retryWebAuthnHybrid: 'tilde:retry-webauthn-hybrid',
    listPasswords: 'tilde:list-passwords',
    savePassword: 'tilde:save-password',
    updatePassword: 'tilde:update-password',
    deletePassword: 'tilde:delete-password',
    revealPassword: 'tilde:reveal-password',
    copyPassword: 'tilde:copy-password',
    generatePassword: 'tilde:generate-password',
    listNeverSavePasswordOrigins: 'tilde:list-never-save-password-origins',
    removeNeverSavePasswordOrigin: 'tilde:remove-never-save-password-origin',
    importPasswordsCsv: 'tilde:import-passwords-csv',
    exportPasswordsCsv: 'tilde:export-passwords-csv',
    selectPasswordAutofill: 'tilde:select-password-autofill',
    fillGeneratedPassword: 'tilde:fill-generated-password',
    respondPasswordSavePrompt: 'tilde:respond-password-save-prompt',
  },
  overlay: {
    getDragState: 'tilde:overlay-get-state',
    dragStateChanged: 'tilde:overlay-state',
    updatePaneDrag: 'tilde:overlay-update-pane-drag',
    endPaneDrag: 'tilde:overlay-end-pane-drag',
    updateLinkDrag: 'tilde:overlay-update-link-drag',
    endLinkDrag: 'tilde:overlay-end-link-drag',
  },
  command: {
    getState: 'tilde:command-get-state',
    stateChanged: 'tilde:command-state-changed',
    close: 'tilde:command-close',
    execute: 'tilde:command-execute',
    queryUrlSuggestions: 'tilde:command-query-url-suggestions',
    toggleBookmark: 'tilde:command-toggle-bookmark',
  },
  pane: {
    linkDragStart: 'tilde:pane-link-drag-start',
    linkDragMove: 'tilde:pane-link-drag-move',
    linkDragEnd: 'tilde:pane-link-drag-end',
    linkDragDrop: 'tilde:pane-link-drag-drop',
    linkDragOverlayActive: 'tilde:pane-link-drag-overlay-active',
    externalDragEnter: 'tilde:pane-external-drag-enter',
    linkClick: 'tilde:pane-link-click',
    navState: 'tilde:pane-nav-state',
    scrollTouchPhase: 'tilde:pane-scroll-touch-phase',
    swipeGesture: 'tilde:pane-swipe-gesture',
    pointerDown: 'tilde:pane-pointer-down',
    passwordFieldFocus: 'tilde:pane-password-field-focus',
    passwordFieldBlur: 'tilde:pane-password-field-blur',
    passwordFieldAnchorUpdate: 'tilde:pane-password-field-anchor-update',
    passwordFormSubmitted: 'tilde:pane-password-form-submitted',
    passwordApplyFill: 'tilde:pane-password-apply-fill',
    passwordSetEnabled: 'tilde:pane-password-set-enabled',
    translationExtractSample: 'tilde:pane-translation-extract-sample',
    translationSampleReport: 'tilde:pane-translation-sample-report',
    translationStart: 'tilde:pane-translation-start',
    translationApplyBatch: 'tilde:pane-translation-apply-batch',
    translationSetMode: 'tilde:pane-translation-set-mode',
    translationRevert: 'tilde:pane-translation-revert',
    translationBlocksExtracted: 'tilde:pane-translation-blocks-extracted',
    translationStatusUpdate: 'tilde:pane-translation-status-update',
  },
  webstore: {
    getExtensionStatus: 'tilde:webstore:get-extension-status',
    beginInstall: 'tilde:webstore:begin-install',
    completeInstall: 'tilde:webstore:complete-install',
    managementGetAll: 'tilde:webstore:management-get-all',
    managementGet: 'tilde:webstore:management-get',
    managementSetEnabled: 'tilde:webstore:management-set-enabled',
    managementUninstall: 'tilde:webstore:management-uninstall',
    managementEvent: 'tilde:webstore:management-event',
  },
  webauthn: {
    startHybridCeremony: 'tilde:webauthn:start-hybrid-ceremony',
    cancelHybridCeremony: 'tilde:webauthn:cancel-hybrid-ceremony',
    getCapability: 'tilde:webauthn:get-capability',
    performNativePlatformGet: 'tilde:webauthn:perform-native-platform-get',
    performNativePlatformCreate: 'tilde:webauthn:perform-native-platform-create',
    cancelNativePlatformCeremony: 'tilde:webauthn:cancel-native-platform-ceremony',
  },
  translation: {
    getPaneState: 'tilde:translation:get-pane-state',
    translatePane: 'tilde:translation:translate-pane',
    setTargetLanguage: 'tilde:translation:set-target-language',
    setDisplayMode: 'tilde:translation:set-display-mode',
    revertPane: 'tilde:translation:revert-pane',
    setNeverTranslateSite: 'tilde:translation:set-never-translate-site',
    setNeverTranslateLanguage: 'tilde:translation:set-never-translate-language',
    listLanguages: 'tilde:translation:list-languages',
    detectPaneLanguage: 'tilde:translation:detect-pane-language',
  },
} as const;
