import type {
  BookmarkEntry,
  ClearBrowsingDataRequest,
  ClearBrowsingDataResult,
  CommandBarSnapshot,
  CommandExecutionRequest,
  CommandHistoryEntry,
  CreateProfileInput,
  DevToolsMode,
  DockDirection,
  DockTargetOption,
  DownloadItemSnapshot,
  DragOverlaySnapshot,
  DropZoneKind,
  ExtensionItemSnapshot,
  ExtensionPermissionSummary,
  FindInPageSnapshot,
  FloatingPaneSnapshot,
  GeneratedPasswordResult,
  GeneratePasswordOptions,
  GutterSnapshot,
  HttpAuthPromptSnapshot,
  NeverSaveOriginEntry,
  PaneErrorSnapshot,
  PaneSnapshot,
  PaneTranslationState,
  PasswordAutofillPopoverData,
  PasswordCopyResult,
  PasswordEntrySummary,
  PasswordExportResult,
  PasswordImportResult,
  PasswordRevealResult,
  PasswordSavePromptDecision,
  PasswordSavePromptSnapshot,
  PendingPermissionPrompt,
  PermissionDecision,
  ProfileAvatarIcon,
  ProfileSummary,
  Rect,
  SavePasswordInput,
  SiteInfoSnapshot,
  SitePermissionEntry,
  SitePermissionKind,
  SiteSecurityState,
  SplitDirection,
  SwapDirection,
  TabBarMode,
  TabSummary,
  TildeCommandBridge,
  TildeOverlayBridge,
  TildeSettings,
  TildeSettingsPatch,
  TildeShellBridge,
  ToastSnapshot,
  TopPopoverState,
  TranslatePaneOptions,
  TranslationDisplayMode,
  TranslationLanguageOption,
  TranslationStatus,
  UpdateDownloadProgress,
  UpdatePasswordInput,
  UpdateProfileInput,
  UpdateStatusSnapshot,
  UrlSuggestion,
  WebAuthnAccountPromptSnapshot,
  WebAuthnCapabilityStatus,
  WebAuthnHybridPromptSnapshot,
  WebAuthnMethodChoice,
  WebStoreInstallPromptSnapshot,
  WebStoreInstallResult,
  WebStoreInstallSource,
  WorkspaceSnapshot,
} from './bridge-types';
import { extractChromeWebStoreIdFromInput } from './shell/PaneHeader';
import { fuzzyMatch, looksLikeNavigableUrl } from './command/fuzzy';
import {
  detectSystemTheme,
  resolveThemePreference,
  subscribeSystemTheme,
} from './shared/theme';
import {
  clamp,
  displayTitle,
  formatDimensions,
  normalizeAddressInput,
  safeHostname,
  safeParseUrl,
} from './shared/format';
import {
  DEFAULT_TRANSLATION_LANGUAGE,
  FALLBACK_TRANSLATION_LANGUAGES,
  areSameTranslationLanguage,
  formatLanguageName,
  normalizeLanguageBaseTag,
  normalizePreferredLanguageTag,
} from './shared/translation';

const WINDOW_INSET = 8;
const GUTTER_SIZE = 8;
const TAB_BAR_HEIGHT = 36;
const HEADER_HEIGHT = 28;
const MIN_SIDEBAR = 180;
const MAX_SIDEBAR = 280;
const MIN_FLOATING_WIDTH = 320;
const MIN_FLOATING_HEIGHT = 200;
const DEFAULT_FLOATING_WIDTH = 504;
const DEFAULT_FLOATING_HEIGHT = 320;

interface MockPaneState {
  id: string;
  url: string;
  title: string;
  isLoading: boolean;
  loadingProgress?: number;
  isAudible: boolean;
  isMuted: boolean;
  zoomLevel: number;
  history: string[];
  historyIndex: number;
  devToolsMode?: DevToolsMode | null;
  devToolsCompanionPaneId?: string;
  isDevToolsForPaneId?: string;
  securityState?: SiteSecurityState;
  error?: PaneErrorSnapshot | null;
  isSleeping?: boolean;
  sleptAt?: number;
  translation?: PaneTranslationState | null;
}

type MockNode =
  | { kind: 'pane'; pane: MockPaneState }
  | {
      kind: 'split';
      path: string;
      direction: SplitDirection;
      children: MockNode[];
      weights: number[];
    };

interface MockFloatingPaneState {
  pane: MockPaneState;
  tabId: string;
  rect: Rect;
  zIndex: number;
  alwaysOnTop: boolean;
}

interface MockTabState {
  id: string;
  title: string;
  customTitle?: string;
  pinned?: boolean;
  root: MockNode | null;
  paneFocusOrder?: string[];
}

interface MockPasswordRecord extends PasswordEntrySummary {
  password: string;
}

interface MockStore {
  tabBarMode: TabBarMode;
  sidebarWidth: number;
  windowFocused: boolean;
  activeTabId: string;
  activePaneId: string;
  tabs: MockTabState[];
  floatingPanes: MockFloatingPaneState[];
  zCounter: number;
  urlFocusRequestId: number | undefined;
  urlFocusCounter: number;
  tabRenameRequestId: number | undefined;
  tabRenameTargetId: string | undefined;
  tabRenameCounter: number;
  paneHeaderAutoHide: boolean;
  commandBarOpen: boolean;
  commandBarInitialQuery: string;
  commandBarCommandsOnly: boolean;
  history: CommandHistoryEntry[];
  bookmarks: BookmarkEntry[];
  downloads: DownloadItemSnapshot[];
  findInPage: FindInPageSnapshot | null;
  findFocusCounter: number;
  extensions: ExtensionItemSnapshot[];
  pendingExtensionInstall: WebStoreInstallPromptSnapshot | null;
  pendingExtensionInstallTimers: Array<ReturnType<typeof setTimeout>>;
  pendingExtensionConfirmResolve: ((result: WebStoreInstallResult) => void) | null;
  unpackedCounter: number;
  settings: TildeSettings;
  zoomedPaneId: string | null;
  settingsOpen: boolean;
  settingsSection: string;
  topPopover: TopPopoverState;
  hoveredLinkUrl: string | null;
  sitePermissions: SitePermissionEntry[];
  siteCookieCounts: Record<string, number>;
  pendingPermission: PendingPermissionPrompt | null;
  pendingHttpAuth: HttpAuthPromptSnapshot | null;
  pendingWebAuthnAccountPrompt: WebAuthnAccountPromptSnapshot | null;
  pendingWebAuthnHybridPrompt: WebAuthnHybridPromptSnapshot | null;
  webAuthnStatus: WebAuthnCapabilityStatus;
  passwordsByProfile: Record<string, MockPasswordRecord[]>;
  neverSaveOriginsByProfile: Record<string, NeverSaveOriginEntry[]>;
  pendingPasswordSavePrompt: PasswordSavePromptSnapshot | null;
  pendingPasswordSaveSecret: string | null;
  toasts: ToastSnapshot[];
  profiles: ProfileSummary[];
  activeProfileId: string;
  updateStatus: UpdateStatusSnapshot;
  updateCheckTimer: ReturnType<typeof setTimeout> | null;
  updateDownloadTimers: Array<ReturnType<typeof setTimeout>>;
  translationLanguages: TranslationLanguageOption[];
  translationTimers: Map<string, Array<ReturnType<typeof setTimeout>>>;
}

interface Geometry {
  windowSize: { width: number; height: number };
  workspaceRect: Rect;
  topBarRect: Rect;
  sidebarRect: Rect;
}

interface LayoutResult {
  panes: PaneSnapshot[];
  gutters: GutterSnapshot[];
}

let idCounter = 0;
let splitCounter = 0;

function nextId(prefix: string): string {
  idCounter += 1;
  return `${prefix}-${idCounter}`;
}

function nextSplitPath(): string {
  splitCounter += 1;
  return `split-${splitCounter}`;
}

function makeMockExtensionIcon(bg: string, fg: string, label: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${bg}"/><stop offset="100%" stop-color="${bg}" stop-opacity="0.72"/></linearGradient></defs><rect width="32" height="32" rx="8" fill="url(#g)"/><text x="16" y="20.5" text-anchor="middle" font-family="-apple-system,BlinkMacSystemFont,Inter,sans-serif" font-size="13" font-weight="700" fill="${fg}">${label}</text></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

interface MockWebStoreCatalogEntry {
  name: string;
  version: string;
  description: string;
  iconDataUrl: string;
  permissions: ExtensionPermissionSummary[];
  hostPermissions: string[];
}

function buildMockWebStoreCatalogEntry(
  extensionId: string,
  rawInput: string,
): MockWebStoreCatalogEntry {
  const normalized = extensionId.toLowerCase();
  const known: Record<string, MockWebStoreCatalogEntry> = {
    cjpalhdlnbpafiamejdnhcphjbkeiagm: {
      name: 'uBlock Origin',
      version: '1.61.2',
      description: 'Efficient wide-spectrum content blocker for browsers.',
      iconDataUrl: makeMockExtensionIcon('#8b1e24', '#ffffff', 'uB'),
      permissions: [
        { id: 'storage', label: 'Store filter lists and extension preferences' },
        { id: 'tabs', label: 'Read browsing activity and open tabs', highImpact: true },
        { id: 'webNavigation', label: 'Inspect page navigation events' },
      ],
      hostPermissions: ['<all_urls>'],
    },
    nngceckbapebfimnlniiiahkandclblb: {
      name: 'Bitwarden Password Manager',
      version: '2025.2.0',
      description: 'Secure and free password manager for all of your devices.',
      iconDataUrl: makeMockExtensionIcon('#175ddc', '#ffffff', 'BW'),
      permissions: [
        { id: 'clipboardWrite', label: 'Modify data you copy and paste' },
        { id: 'tabs', label: 'Read browsing activity to autofill logins', highImpact: true },
        { id: 'storage', label: 'Store encrypted vault cache locally' },
      ],
      hostPermissions: ['https://*/*', 'http://*/*'],
    },
    eimadpbcbfnmbkopoojfekhnkhdbieeh: {
      name: 'Dark Reader',
      version: '4.9.103',
      description: 'Dark mode for every website with adjustable brightness and contrast.',
      iconDataUrl: makeMockExtensionIcon('#1e293b', '#f8fafc', 'DR'),
      permissions: [
        { id: 'storage', label: 'Remember per-site theme settings' },
        { id: 'activeTab', label: 'Style the active page when activated' },
      ],
      hostPermissions: ['<all_urls>'],
    },
    fmkadmapgofadopljbjfkapdkoienihi: {
      name: 'React Developer Tools',
      version: '6.0.1',
      description: 'Inspect React component hierarchies, props, and state in DevTools.',
      iconDataUrl: makeMockExtensionIcon('#087ea4', '#ffffff', 'Re'),
      permissions: [
        { id: 'scripting', label: 'Inspect React component trees on pages', highImpact: true },
        { id: 'storage', label: 'Save DevTools inspector preferences' },
      ],
      hostPermissions: [
        'https://github.com/*',
        'https://react.dev/*',
        'https://localhost/*',
        'https://vercel.com/*',
        'https://npmjs.com/*',
      ],
    },
  };
  if (known[normalized]) {
    return known[normalized];
  }
  const slugMatch = /\/detail\/([^/]+)\/[a-p]{32}/i.exec(rawInput);
  const derivedName = slugMatch?.[1]
    ? decodeURIComponent(slugMatch[1])
        .replace(/[-_]+/g, ' ')
        .replace(/\b\w/g, (ch) => ch.toUpperCase())
    : `Chrome Extension ${normalized.slice(0, 6)}`;
  const initials =
    derivedName
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((word) => word[0]?.toUpperCase() ?? '')
      .join('') || 'EX';
  return {
    name: derivedName,
    version: '1.2.4',
    description: `Extension from the Chrome Web Store (${normalized.slice(0, 8)}).`,
    iconDataUrl: makeMockExtensionIcon('#2563eb', '#ffffff', initials),
    permissions: [
      { id: 'storage', label: 'Store extension settings locally' },
      {
        id: 'tabs',
        label: 'Read your browsing history and open tabs',
        detail: 'Used to coordinate tab state across panes.',
        highImpact: true,
      },
    ],
    hostPermissions: ['https://github.com/*', 'https://developer.mozilla.org/*'],
  };
}

function createDefaultSettings(): TildeSettings {
  return {
    searchEngine: 'duckduckgo',
    customSearchUrl: 'https://kagi.com/search?q=%s',
    restoreSessionOnStartup: true,
    newPaneUrl: 'about:blank',
    blankLinkTarget: 'split',
    downloadDir: '/Users/demo/Downloads',
    askWhereToSave: false,
    defaultTabBarMode: 'top',
    paneHeaderAutoHide: true,
    theme: 'system',
    defaultZoomLevel: 1,
    reducedMotion: false,
    memorySaverEnabled: true,
    memorySaverIdleMinutes: 30,
    memorySaverNeverSleepHosts: ['lofi.example', 'nightharbor.example'],
    autoCheckUpdates: true,
    passwordManagerEnabled: true,
    passwordManagerAutoOfferSave: true,
    passwordManagerRequireTouchId: true,
    translationPreferredLanguage: DEFAULT_TRANSLATION_LANGUAGE,
    translationDefaultMode: 'replace',
    translationNeverTranslateSites: [],
    translationNeverTranslateLanguages: [],
  };
}

function cloneSettings(settings: TildeSettings): TildeSettings {
  return {
    ...settings,
    memorySaverNeverSleepHosts: [...settings.memorySaverNeverSleepHosts],
    translationNeverTranslateSites: [...(settings.translationNeverTranslateSites ?? [])],
    translationNeverTranslateLanguages: [...(settings.translationNeverTranslateLanguages ?? [])],
  };
}

function inferMockLanguageForUrl(url: string, fallback?: string | null): string | null {
  const parsed = safeParseUrl(url);
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  const full = `${host}${parsed.pathname.toLowerCase()}`;
  if (host.endsWith('.jp') || /(?:qiita|zenn|nihon|tokyo|ja\.wikipedia)/.test(full)) {
    return 'ja';
  }
  if (host.endsWith('.kr') || /(?:naver|velog|daum|seoul|ko\.wikipedia)/.test(full)) {
    return 'ko';
  }
  if (host.endsWith('.cn') || /(?:zhihu|juejin|zh\.wikipedia)/.test(full)) {
    return 'zh-Hans';
  }
  if (host.endsWith('.fr') || /(?:lemonde|fr\.wikipedia)/.test(full)) {
    return 'fr';
  }
  if (host.endsWith('.de') || /(?:heise|spiegel|de\.wikipedia)/.test(full)) {
    return 'de';
  }
  if (host.endsWith('.es') || /(?:elpais|es\.wikipedia)/.test(full)) {
    return 'es';
  }
  return fallback ?? 'en';
}

function buildMockPaneTranslation(
  pane: MockPaneState,
  settings: TildeSettings,
  detectedOverride?: string | null,
): PaneTranslationState {
  const parsed = safeParseUrl(pane.url);
  const isHttp = Boolean(parsed && (parsed.protocol === 'http:' || parsed.protocol === 'https:'));
  const host = isHttp ? parsed!.hostname.toLowerCase().replace(/\.$/, '') : '';
  const existing = pane.translation ?? null;
  const detectedLanguage = isHttp
    ? detectedOverride !== undefined
      ? detectedOverride
      : (existing?.detectedLanguage ?? inferMockLanguageForUrl(pane.url))
    : null;
  const preferredTarget = normalizePreferredLanguageTag(
    settings.translationPreferredLanguage,
    DEFAULT_TRANSLATION_LANGUAGE,
  );
  const defaultMode: TranslationDisplayMode =
    settings.translationDefaultMode === 'bilingual' ? 'bilingual' : 'replace';
  const neverSites = settings.translationNeverTranslateSites ?? [];
  const neverLangs = settings.translationNeverTranslateLanguages ?? [];
  const siteNeverTranslate = Boolean(host && neverSites.includes(host));
  const languageNeverTranslate = Boolean(
    detectedLanguage && neverLangs.some((code) => areSameTranslationLanguage(code, detectedLanguage)),
  );
  const isActive =
    existing?.status === 'translated' ||
    existing?.status === 'translating' ||
    existing?.status === 'downloading-pack';

  return {
    paneId: pane.id,
    detectedLanguage,
    sourceLanguage: existing?.sourceLanguage ?? detectedLanguage,
    targetLanguage: isActive && existing?.targetLanguage ? existing.targetLanguage : preferredTarget,
    mode: existing?.mode ?? defaultMode,
    status: isHttp ? (existing?.status ?? 'idle') : 'idle',
    error: existing?.error ?? null,
    available: isHttp,
    translatedBlockCount: existing?.translatedBlockCount,
    totalBlockCount: existing?.totalBlockCount,
    siteNeverTranslate,
    languageNeverTranslate,
  };
}

function syncMockPaneTranslationFlags(store: MockStore): void {
  for (const pane of allStorePanes(store)) {
    pane.translation = buildMockPaneTranslation(pane, store.settings);
  }
}

function buildSearchUrl(query: string, settings: TildeSettings): string {
  const encoded = encodeURIComponent(query);
  switch (settings.searchEngine) {
    case 'google':
      return `https://www.google.com/search?q=${encoded}`;
    case 'kagi':
      return `https://kagi.com/search?q=${encoded}`;
    case 'brave':
      return `https://search.brave.com/search?q=${encoded}`;
    case 'perplexity':
      return `https://www.perplexity.ai/search?q=${encoded}`;
    case 'custom': {
      const template = settings.customSearchUrl.trim();
      if (template) {
        return template.includes('%s')
          ? template.replace(/%s/g, encoded)
          : `${template}${encoded}`;
      }
      return `https://duckduckgo.com/?q=${encoded}`;
    }
    case 'duckduckgo':
    default:
      return `https://duckduckgo.com/?q=${encoded}`;
  }
}

function normalizeAddressInputWithSettings(
  input: string,
  settings: TildeSettings,
): { url: string; title: string } {
  const trimmed = input.trim();
  if (!trimmed) {
    return normalizeAddressInput(settings.newPaneUrl || 'about:blank');
  }
  if (looksLikeNavigableUrl(trimmed) || /^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    return normalizeAddressInput(trimmed);
  }
  return {
    url: buildSearchUrl(trimmed, settings),
    title: `Search the web for “${trimmed}”`,
  };
}

function classifySecurityState(url: string): SiteSecurityState {
  const parsed = safeParseUrl(url);
  if (!parsed) {
    return 'internal';
  }
  if (parsed.protocol === 'https:') {
    return 'secure';
  }
  if (parsed.protocol === 'http:') {
    return 'insecure';
  }
  return 'internal';
}

function normalizeOrigin(originOrUrl: string): string {
  const trimmed = originOrUrl.trim();
  if (!trimmed) {
    return '';
  }
  const parsed = safeParseUrl(trimmed);
  if (parsed && parsed.origin && parsed.origin !== 'null') {
    return parsed.origin;
  }
  if (!/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && /^[^\s/]+\.[a-z]{2,}(?::\d+)?$/i.test(trimmed)) {
    const withHttps = safeParseUrl(`https://${trimmed}`);
    if (withHttps && withHttps.origin !== 'null') {
      return withHttps.origin;
    }
  }
  return trimmed;
}

function hostMatchesFilter(urlOrOrigin: string, hostFilter: string): boolean {
  const host = safeHostname(urlOrOrigin).toLowerCase();
  const needle = hostFilter.trim().toLowerCase().replace(/^www\./, '');
  if (!host || !needle) {
    return false;
  }
  return host === needle || host.endsWith(`.${needle}`);
}

function defaultCookieCountForOrigin(origin: string): number {
  if (!origin.startsWith('http://') && !origin.startsWith('https://')) {
    return 0;
  }
  let hash = 0;
  for (let i = 0; i < origin.length; i += 1) {
    hash = (hash * 31 + origin.charCodeAt(i)) >>> 0;
  }
  return (hash % 7) + 1;
}

function getCookieCountForOrigin(store: MockStore, origin: string): number {
  if (!origin) {
    return 0;
  }
  if (Object.prototype.hasOwnProperty.call(store.siteCookieCounts, origin)) {
    return store.siteCookieCounts[origin];
  }
  return defaultCookieCountForOrigin(origin);
}

function buildSiteInfoForPane(store: MockStore, pane: MockPaneState): SiteInfoSnapshot {
  const parsed = safeParseUrl(pane.url);
  const origin =
    parsed && parsed.origin && parsed.origin !== 'null'
      ? parsed.origin
      : parsed
        ? parsed.protocol
        : 'about:blank';
  const host = safeHostname(pane.url) || parsed?.hostname || pane.url;
  const securityState = pane.securityState ?? classifySecurityState(pane.url);
  const permissions = store.sitePermissions
    .filter((entry) => entry.origin === origin)
    .map((entry) => ({ ...entry }));

  let certificateIssuer: string | undefined;
  let certificateSubject: string | undefined;
  let certificateValidTo: number | undefined;
  let certificateError: string | undefined;

  if (securityState === 'secure') {
    if (host.endsWith('apple.com')) {
      certificateIssuer = 'Apple Public EV Server RSA CA 2 - G1';
    } else if (host.endsWith('github.com')) {
      certificateIssuer = 'Sectigo ECC Domain Validation Secure Server CA';
    } else {
      certificateIssuer = "Let's Encrypt E6";
    }
    certificateSubject = host || origin;
    certificateValidTo = Date.now() + 86_400_000 * 180;
  } else if (securityState === 'cert-error') {
    certificateError = pane.error?.description || 'NET::ERR_CERT_AUTHORITY_INVALID';
  }

  return {
    origin,
    host,
    url: pane.url,
    securityState,
    certificateIssuer,
    certificateSubject,
    certificateValidTo,
    certificateError,
    cookieCount: getCookieCountForOrigin(store, origin),
    permissions,
  };
}

function allStorePanes(store: MockStore): MockPaneState[] {
  const panes: MockPaneState[] = [];
  for (const tab of store.tabs) {
    collectPanes(tab.root, panes);
  }
  for (const floating of store.floatingPanes) {
    panes.push(floating.pane);
  }
  return panes;
}

function makePane(
  id: string,
  url: string,
  title: string,
  options: {
    isAudible?: boolean;
    zoomLevel?: number;
    isSleeping?: boolean;
    sleptAt?: number;
    securityState?: SiteSecurityState;
    detectedLanguage?: string | null;
  } = {},
): MockPaneState {
  const pane: MockPaneState = {
    id,
    url,
    title,
    isLoading: false,
    isAudible: options.isAudible ?? false,
    isMuted: false,
    zoomLevel: options.zoomLevel ?? 1,
    history: [url],
    historyIndex: 0,
    securityState: options.securityState ?? classifySecurityState(url),
    error: null,
    isSleeping: options.isSleeping ?? false,
    sleptAt: options.sleptAt,
  };
  pane.translation = buildMockPaneTranslation(
    pane,
    createDefaultSettings(),
    options.detectedLanguage,
  );
  return pane;
}

function createTabState(url?: string, zoomLevel = 1): MockTabState {
  const normalized = url ? normalizeAddressInput(url) : { url: 'about:blank', title: 'New Tab' };
  const pane = makePane(nextId('pane'), normalized.url, normalized.title, { zoomLevel });
  return {
    id: nextId('tab'),
    title: url ? normalized.title : 'New Tab',
    pinned: false,
    root: { kind: 'pane', pane },
    paneFocusOrder: [pane.id],
  };
}

function createInitialStore(): MockStore {
  const docs = makePane(
    'pane-docs',
    'https://developer.apple.com/documentation/appkit/nssplitview',
    'NSSplitView',
  );
  const pr = makePane(
    'pane-pr',
    'https://github.com/tilde/browser/pull/412',
    'Add n-ary split tree with floating layer #412',
  );
  const article = makePane(
    'pane-article',
    'https://thequietreturn.example/field-notes',
    'The Quiet Return of Tiling',
    { detectedLanguage: 'ja' },
  );
  const stream = makePane(
    'pane-stream',
    'https://nightharbor.example/watch/s1e4',
    'Night Harbor · S1:E4',
    { isAudible: true },
  );
  const prReview = makePane(
    'pane-pr-review',
    'https://github.com/tilde/browser/pulls',
    'Pull requests',
  );
  const prChecks = makePane(
    'pane-pr-checks',
    'https://github.com/tilde/browser/pull/412/checks',
    'Checks — All passing',
  );
  const cefNotes = makePane(
    'pane-cef',
    'https://tilde.example/notes/cef-build',
    'CEF build notes',
  );
  const tiling = makePane(
    'pane-tiling',
    'https://thequietreturn.example/',
    'Return of Tiling',
  );
  const dockingNotes = makePane(
    'pane-docking',
    'https://tilde.example/notes/docking',
    'Docking notes',
    { isSleeping: true, sleptAt: Date.now() - 42 * 60_000 },
  );
  const radio = makePane(
    'pane-radio',
    'https://lofi.example/stream',
    'Lo-fi radio',
    { isAudible: true },
  );

  const workRoot: MockNode = {
    kind: 'split',
    path: 'root-work',
    direction: 'horizontal',
    weights: [0.562, 0.438],
    children: [
      {
        kind: 'split',
        path: 'root-work-left',
        direction: 'vertical',
        weights: [0.635, 0.365],
        children: [{ kind: 'pane', pane: docs }, { kind: 'pane', pane: pr }],
      },
      {
        kind: 'split',
        path: 'root-work-right',
        direction: 'vertical',
        weights: [0.498, 0.502],
        children: [{ kind: 'pane', pane: article }, { kind: 'pane', pane: stream }],
      },
    ],
  };

  const tabs: MockTabState[] = [
    {
      id: 'tab-work',
      title: 'Split tree work',
      customTitle: 'Split tree work',
      root: workRoot,
    },
    {
      id: 'tab-pr',
      title: 'PR review',
      customTitle: 'PR review',
      root: {
        kind: 'split',
        path: 'root-pr',
        direction: 'horizontal',
        weights: [0.5, 0.5],
        children: [{ kind: 'pane', pane: prReview }, { kind: 'pane', pane: prChecks }],
      },
    },
    {
      id: 'tab-cef',
      title: 'CEF build notes',
      root: { kind: 'pane', pane: cefNotes },
    },
    {
      id: 'tab-tiling',
      title: 'Return of Tiling',
      customTitle: 'Return of Tiling',
      root: { kind: 'pane', pane: tiling },
    },
    {
      id: 'tab-docking',
      title: 'Docking notes',
      root: { kind: 'pane', pane: dockingNotes },
    },
    {
      id: 'tab-radio',
      title: 'Lo-fi radio',
      root: { kind: 'pane', pane: radio },
    },
  ];

  const history: CommandHistoryEntry[] = [
    {
      url: 'https://developer.apple.com/documentation/appkit/nssplitviewcontroller',
      title: 'NSSplitViewController — Apple Developer',
    },
    {
      url: 'https://developer.apple.com/documentation/appkit/nsvisualeffectview',
      title: 'NSVisualEffectView — Apple Developer',
    },
    {
      url: 'https://github.com/tilde/browser/issues/418',
      title: 'Liquid Glass command bar & floating panes #418',
    },
    {
      url: 'https://thequietreturn.example/window-geometry',
      title: 'Notes on Window Geometry and Focus',
    },
  ];

  const bookmarks: BookmarkEntry[] = [
    {
      id: 'bm-nssplitview',
      url: 'https://developer.apple.com/documentation/appkit/nssplitview',
      title: 'NSSplitView — Apple Developer Documentation',
      folder: 'Reference',
      createdAt: Date.now() - 86_400_000 * 6,
    },
    {
      id: 'bm-tiling',
      url: 'https://thequietreturn.example/field-notes',
      title: 'The Quiet Return of Tiling',
      folder: 'Reading',
      createdAt: Date.now() - 86_400_000 * 3,
    },
    {
      id: 'bm-tilde-repo',
      url: 'https://github.com/tilde/browser',
      title: 'tilde/browser — Tiling workspace browser',
      folder: 'Work',
      createdAt: Date.now() - 86_400_000 * 1,
    },
  ];

  const downloads: DownloadItemSnapshot[] = [
    {
      id: 'dl-symbols',
      filename: 'chromium-symbols-132.0-arm64.tar.zst',
      url: 'https://releases.tilde.example/symbols/chromium-symbols-132.0-arm64.tar.zst',
      savePath: '/Users/demo/Downloads/chromium-symbols-132.0-arm64.tar.zst',
      receivedBytes: 27_400_000,
      totalBytes: 68_500_000,
      state: 'in_progress',
      startedAt: Date.now() - 12_000,
      speedBytesPerSec: 2_450_000,
      canResume: true,
    },
    {
      id: 'dl-tilde-dmg',
      filename: 'Tilde-0.4.0-arm64.dmg',
      url: 'https://releases.tilde.example/Tilde-0.4.0-arm64.dmg',
      savePath: '/Users/demo/Downloads/Tilde-0.4.0-arm64.dmg',
      receivedBytes: 64_200_000,
      totalBytes: 64_200_000,
      state: 'completed',
      startedAt: Date.now() - 320_000,
      completedAt: Date.now() - 285_000,
    },
  ];

  const extensions: ExtensionItemSnapshot[] = [
    {
      id: 'ext-ublock-lite',
      name: 'uBlock Origin Lite',
      version: '2025.2.1',
      description: 'Permission-less content blocker for faster browsing.',
      enabled: true,
      pinned: true,
      iconUrl: makeMockExtensionIcon('#b83b44', '#ffffff', 'uB'),
      actionTitle: 'uBlock Origin Lite — 14 blocked on this page',
      badge: { text: '14', backgroundColor: '#5b8def', textColor: '#ffffff' },
      hasPopup: true,
      hasOptionsPage: true,
    },
    {
      id: 'ext-1password',
      name: '1Password',
      version: '8.10.56',
      description: 'Autofill logins, passkeys, and secure notes.',
      enabled: true,
      pinned: true,
      iconUrl: makeMockExtensionIcon('#2563eb', '#ffffff', '1P'),
      actionTitle: '1Password',
      hasPopup: true,
      hasOptionsPage: true,
    },
    {
      id: 'ext-react-devtools',
      name: 'React Developer Tools',
      version: '6.0.1',
      description: 'Inspect React component hierarchies and profiler.',
      enabled: true,
      pinned: false,
      iconUrl: makeMockExtensionIcon('#0ea5e9', '#08121f', 'Re'),
      actionTitle: 'React Developer Tools',
      badge: { text: 'DEV', backgroundColor: '#2ea043', textColor: '#ffffff' },
      hasPopup: true,
      hasOptionsPage: false,
    },
    {
      id: 'ext-dark-reader',
      name: 'Dark Reader',
      version: '4.9.96',
      description: 'Adaptive dark themes for bright websites.',
      enabled: false,
      pinned: false,
      iconUrl: makeMockExtensionIcon('#475569', '#f1f5f9', 'DR'),
      actionTitle: 'Dark Reader',
      hasPopup: true,
      hasOptionsPage: true,
    },
  ];

  const now = Date.now();
  const settings = createDefaultSettings();
  const sitePermissions: SitePermissionEntry[] = [
    {
      origin: 'https://developer.apple.com',
      permission: 'clipboard',
      decision: 'allow',
      updatedAt: now - 86_400_000 * 4,
    },
    {
      origin: 'https://github.com',
      permission: 'notifications',
      decision: 'allow',
      updatedAt: now - 86_400_000 * 2,
    },
    {
      origin: 'https://nightharbor.example',
      permission: 'media',
      decision: 'allow',
      updatedAt: now - 3_600_000 * 5,
    },
    {
      origin: 'https://nightharbor.example',
      permission: 'notifications',
      decision: 'deny',
      updatedAt: now - 3_600_000 * 2,
    },
    {
      origin: 'https://thequietreturn.example',
      permission: 'geolocation',
      decision: 'deny',
      updatedAt: now - 86_400_000 * 7,
    },
    {
      origin: 'https://lofi.example',
      permission: 'media',
      decision: 'allow',
      updatedAt: now - 86_400_000 * 1,
    },
  ];
  const siteCookieCounts: Record<string, number> = {
    'https://developer.apple.com': 6,
    'https://github.com': 14,
    'https://thequietreturn.example': 2,
    'https://nightharbor.example': 9,
    'https://tilde.example': 3,
    'https://lofi.example': 4,
  };

  return {
    tabBarMode: settings.defaultTabBarMode,
    sidebarWidth: 216,
    windowFocused: true,
    activeTabId: 'tab-work',
    activePaneId: 'pane-docs',
    tabs,
    floatingPanes: [],
    zCounter: 1,
    urlFocusRequestId: undefined,
    paneHeaderAutoHide: settings.paneHeaderAutoHide,
    urlFocusCounter: 0,
    tabRenameRequestId: undefined,
    tabRenameTargetId: undefined,
    tabRenameCounter: 0,
    commandBarOpen: false,
    commandBarInitialQuery: '',
    commandBarCommandsOnly: false,
    history,
    bookmarks,
    downloads,
    findInPage: null,
    findFocusCounter: 0,
    extensions,
    pendingExtensionInstall: null,
    pendingExtensionInstallTimers: [],
    pendingExtensionConfirmResolve: null,
    unpackedCounter: 0,
    settings,
    zoomedPaneId: null,
    settingsOpen: false,
    settingsSection: 'general',
    topPopover: { kind: 'none' },
    hoveredLinkUrl: null,
    sitePermissions,
    siteCookieCounts,
    pendingPermission: null,
    pendingHttpAuth: null,
    pendingWebAuthnAccountPrompt: null,
    pendingWebAuthnHybridPrompt: null,
    webAuthnStatus: {
      touchIdConfigured: false,
      keychainAccessGroup: null,
      reason: 'not-packaged',
    },
    passwordsByProfile: {
      default: [
        {
          id: 'pw-github-personal',
          origin: 'https://github.com',
          hostname: 'github.com',
          username: 'alex@tilde.dev',
          displayName: 'GitHub',
          createdAt: now - 86_400_000 * 30,
          updatedAt: now - 86_400_000 * 4,
          lastUsedAt: now - 3_600_000 * 2,
          usedCount: 18,
          password: 'Tr9!kL2#vQ8@mP4$xW7',
        },
        {
          id: 'pw-linear-personal',
          origin: 'https://linear.app',
          hostname: 'linear.app',
          username: 'alex@tilde.dev',
          displayName: 'Linear',
          createdAt: now - 86_400_000 * 18,
          updatedAt: now - 86_400_000 * 2,
          lastUsedAt: now - 86_400_000,
          usedCount: 9,
          password: 'Zm5$nC8!pR2#tK6@hB9',
        },
        {
          id: 'pw-hn-personal',
          origin: 'https://news.ycombinator.com',
          hostname: 'news.ycombinator.com',
          username: 'alex_dev',
          displayName: 'Hacker News',
          createdAt: now - 86_400_000 * 60,
          updatedAt: now - 86_400_000 * 60,
          usedCount: 4,
          password: 'Qp4@jX7!wM3#dL8$vF2',
        },
      ],
      work: [
        {
          id: 'pw-okta-work',
          origin: 'https://okta.acme.example',
          hostname: 'okta.acme.example',
          username: 'alex.kim@acme.example',
          displayName: 'Acme Okta',
          createdAt: now - 86_400_000 * 14,
          updatedAt: now - 86_400_000 * 1,
          lastUsedAt: now - 1_800_000,
          usedCount: 27,
          password: 'Wk8#rT3!mV9@qN5$cJ4',
        },
        {
          id: 'pw-github-work',
          origin: 'https://github.com',
          hostname: 'github.com',
          username: 'alex-acme',
          displayName: 'GitHub Work',
          createdAt: now - 86_400_000 * 10,
          updatedAt: now - 86_400_000 * 10,
          usedCount: 11,
          password: 'Gy7$pB2@kH6!nD9#zS3',
        },
      ],
    },
    neverSaveOriginsByProfile: {
      default: [
        {
          origin: 'https://bank.example',
          hostname: 'bank.example',
          createdAt: now - 86_400_000 * 12,
        },
      ],
    },
    pendingPasswordSavePrompt: null,
    pendingPasswordSaveSecret: null,
    toasts: [],
    profiles: [
      {
        id: 'default',
        name: 'Personal',
        icon: 'user',
        isDefault: true,
        openWindowCount: 1,
        tabCount: tabs.length,
        lastUsedAt: Date.now(),
      },
      {
        id: 'work',
        name: 'Work',
        icon: 'briefcase',
        isDefault: false,
        openWindowCount: 0,
        tabCount: 2,
        lastUsedAt: Date.now() - 3600_000,
      },
    ],
    activeProfileId: 'default',
    updateStatus: {
      state: 'up-to-date',
      currentVersion: '0.2.0',
      availableVersion: null,
      releaseName: null,
      releaseNotes: null,
      releaseDate: null,
      checkedAt: now - 60_000 * 18,
      errorMessage: null,
      feedUrl: 'https://github.com/tilde-browser/tilde/releases/latest/download/releases.json',
      supported: true,
      downloadProgress: null,
    },
    updateCheckTimer: null,
    updateDownloadTimers: [],
    translationLanguages: FALLBACK_TRANSLATION_LANGUAGES.map((entry) => ({ ...entry })),
    translationTimers: new Map(),
  };
}

function collectPanes(node: MockNode | null, out: MockPaneState[] = []): MockPaneState[] {
  if (!node) {
    return out;
  }
  if (node.kind === 'pane') {
    out.push(node.pane);
  } else {
    for (const child of node.children) {
      collectPanes(child, out);
    }
  }
  return out;
}

function findPaneInTree(node: MockNode | null, paneId: string): MockPaneState | null {
  if (!node) {
    return null;
  }
  if (node.kind === 'pane') {
    return node.pane.id === paneId ? node.pane : null;
  }
  for (const child of node.children) {
    const found = findPaneInTree(child, paneId);
    if (found) {
      return found;
    }
  }
  return null;
}

function findPaneLocation(
  store: MockStore,
  paneId: string,
): { tab: MockTabState; pane: MockPaneState; floating?: MockFloatingPaneState } | null {
  for (const tab of store.tabs) {
    const pane = findPaneInTree(tab.root, paneId);
    if (pane) {
      return { tab, pane };
    }
  }
  const floating = store.floatingPanes.find((entry) => entry.pane.id === paneId);
  if (floating) {
    const tab =
      store.tabs.find((candidate) => candidate.id === floating.tabId) ??
      getActiveTab(store);
    return { tab, pane: floating.pane, floating };
  }
  return null;
}

function findSiblingPaneInTree(node: MockNode | null, paneId: string): MockPaneState | null {
  if (!node) {
    return null;
  }
  if (node.kind === 'pane') {
    return null;
  }
  const directIdx = node.children.findIndex(
    (child) => child.kind === 'pane' && child.pane.id === paneId,
  );
  if (directIdx !== -1) {
    const sibling = node.children[directIdx > 0 ? directIdx - 1 : directIdx + 1];
    return sibling ? collectPanes(sibling)[0] ?? null : null;
  }
  for (const child of node.children) {
    const found = findSiblingPaneInTree(child, paneId);
    if (found) {
      return found;
    }
  }
  return null;
}

type MockSplitNode = Extract<MockNode, { kind: 'split' }>;

function uniformMockWeights(count: number): number[] {
  if (count <= 0) return [];
  const w = 1 / count;
  return Array.from({ length: count }, () => w);
}

function normalizeMockWeights(weights: readonly number[], count: number): number[] {
  if (count <= 0) return [];
  if (weights.length !== count) return uniformMockWeights(count);
  let sum = 0;
  for (const w of weights) {
    if (!Number.isFinite(w) || w <= 0) return uniformMockWeights(count);
    sum += w;
  }
  if (!Number.isFinite(sum) || sum <= 0) return uniformMockWeights(count);
  return weights.map((w) => w / sum);
}

function normalizeMockNode(node: MockNode | null): MockNode | null {
  if (!node) return null;
  if (node.kind === 'pane') return node;
  const baseWeights = normalizeMockWeights(node.weights, node.children.length);
  const flatChildren: MockNode[] = [];
  const flatWeights: number[] = [];
  for (let i = 0; i < node.children.length; i += 1) {
    const child = normalizeMockNode(node.children[i]!);
    if (!child) continue;
    const slotWeight = baseWeights[i]!;
    if (child.kind === 'split' && child.direction === node.direction) {
      const childWeights = normalizeMockWeights(child.weights, child.children.length);
      for (let j = 0; j < child.children.length; j += 1) {
        flatChildren.push(child.children[j]!);
        flatWeights.push(slotWeight * childWeights[j]!);
      }
    } else {
      flatChildren.push(child);
      flatWeights.push(slotWeight);
    }
  }
  if (flatChildren.length === 0) return null;
  if (flatChildren.length === 1) return flatChildren[0]!;
  return {
    ...node,
    children: flatChildren,
    weights: normalizeMockWeights(flatWeights, flatChildren.length),
  };
}

function splitChildRects(
  node: MockSplitNode,
  rect: Rect,
): { children: Rect[]; gaps: Rect[] } {
  const count = node.children.length;
  const total = Math.max(0, Math.round(node.direction === 'horizontal' ? rect.width : rect.height));
  const usable = Math.max(0, total - (count - 1) * GUTTER_SIZE);
  const norm = normalizeMockWeights(node.weights, count);
  const children: Rect[] = [];
  const gaps: Rect[] = [];
  let prevBoundary = 0;
  let cumulative = 0;
  let cursor = node.direction === 'horizontal' ? rect.x : rect.y;
  for (let i = 0; i < count; i += 1) {
    let length: number;
    if (i === count - 1) {
      length = Math.max(0, usable - prevBoundary);
    } else {
      cumulative += norm[i]!;
      const boundary = Math.min(usable, Math.max(prevBoundary, Math.round(usable * cumulative)));
      length = boundary - prevBoundary;
      prevBoundary = boundary;
    }
    if (node.direction === 'horizontal') {
      children.push({ x: cursor, y: rect.y, width: length, height: rect.height });
      cursor += length;
      if (i < count - 1) {
        gaps.push({ x: cursor, y: rect.y, width: GUTTER_SIZE, height: rect.height });
        cursor += GUTTER_SIZE;
      }
    } else {
      children.push({ x: rect.x, y: cursor, width: rect.width, height: length });
      cursor += length;
      if (i < count - 1) {
        gaps.push({ x: rect.x, y: cursor, width: rect.width, height: GUTTER_SIZE });
        cursor += GUTTER_SIZE;
      }
    }
  }
  return { children, gaps };
}

function findPaneParentRect(node: MockNode | null, rect: Rect, paneId: string): Rect | null {
  if (!node) {
    return null;
  }
  if (node.kind === 'pane') {
    return null;
  }
  const childRects = splitChildRects(node, rect);
  for (let i = 0; i < node.children.length; i += 1) {
    const child = node.children[i]!;
    if (child.kind === 'pane') {
      if (child.pane.id === paneId) {
        return rect;
      }
    } else {
      const deeper = findPaneParentRect(child, childRects.children[i]!, paneId);
      if (deeper) {
        return deeper;
      }
    }
  }
  return null;
}

function computeGeometry(store: MockStore): Geometry {
  const width = Math.max(640, Math.round(window.innerWidth || 1440));
  const height = Math.max(480, Math.round(window.innerHeight || 900));
  const inset = WINDOW_INSET;
  let workspaceRect: Rect;
  let topBarRect: Rect = { x: 0, y: 0, width: 0, height: 0 };
  let sidebarRect: Rect = { x: 0, y: 0, width: 0, height: 0 };

  if (store.tabBarMode === 'top') {
    topBarRect = { x: inset, y: inset, width: width - inset * 2, height: TAB_BAR_HEIGHT };
    workspaceRect = {
      x: inset,
      y: inset + TAB_BAR_HEIGHT + GUTTER_SIZE,
      width: width - inset * 2,
      height: Math.max(120, height - inset * 2 - TAB_BAR_HEIGHT - GUTTER_SIZE),
    };
  } else if (store.tabBarMode === 'side') {
    const sidebarWidth = clamp(Math.round(store.sidebarWidth), MIN_SIDEBAR, MAX_SIDEBAR);
    sidebarRect = { x: inset, y: inset, width: sidebarWidth, height: height - inset * 2 };
    workspaceRect = {
      x: inset + sidebarWidth + GUTTER_SIZE,
      y: inset,
      width: Math.max(120, width - inset * 2 - sidebarWidth - GUTTER_SIZE),
      height: height - inset * 2,
    };
  } else {
    workspaceRect = {
      x: inset,
      y: inset,
      width: width - inset * 2,
      height: height - inset * 2,
    };
  }

  return { windowSize: { width, height }, workspaceRect, topBarRect, sidebarRect };
}

function makeGutter(
  path: string,
  direction: SplitDirection,
  rect: Rect,
  ratio: number,
): GutterSnapshot {
  const hitRect: Rect =
    direction === 'horizontal'
      ? { x: rect.x - 4, y: rect.y, width: rect.width + 8, height: rect.height }
      : { x: rect.x, y: rect.y - 4, width: rect.width, height: rect.height + 8 };
  return { splitPath: path, direction, rect, hitRect, ratio };
}

function layoutTab(
  tab: MockTabState,
  geometry: Geometry,
  tabBarMode: TabBarMode,
  activePaneId: string,
  bookmarkedUrls: Set<string>,
  zoomedPaneId: string | null = null,
): LayoutResult {
  const panes: PaneSnapshot[] = [];
  const gutters: GutterSnapshot[] = [];

  const toPaneSnapshot = (pane: MockPaneState, rect: Rect, isZoomed: boolean): PaneSnapshot => ({
    id: pane.id,
    url: pane.url,
    title: pane.title,
    isLoading: pane.isLoading,
    loadingProgress: pane.isLoading ? pane.loadingProgress : undefined,
    canGoBack: pane.historyIndex > 0,
    canGoForward: pane.historyIndex < pane.history.length - 1,
    isAudible: pane.isAudible,
    isMuted: pane.isMuted,
    isActive: pane.id === activePaneId,
    isBookmarked: bookmarkedUrls.has(pane.url),
    zoomLevel: pane.zoomLevel,
    devToolsOpen: Boolean(pane.devToolsMode),
    devToolsMode: pane.devToolsMode ?? null,
    isDevToolsPane: Boolean(pane.isDevToolsForPaneId),
    securityState: pane.securityState ?? classifySecurityState(pane.url),
    error: pane.error ? { ...pane.error } : null,
    isSleeping: Boolean(pane.isSleeping),
    sleptAt: pane.isSleeping ? pane.sleptAt : undefined,
    isZoomed,
    translation: pane.translation ? { ...pane.translation } : null,
    rect: { ...rect },
    headerRect: {
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: HEADER_HEIGHT,
    },
    contentRect: {
      x: rect.x,
      y: rect.y + HEADER_HEIGHT,
      width: rect.width,
      height: Math.max(0, rect.height - HEADER_HEIGHT),
    },
    reservesTrafficLights: false,
  });

  if (zoomedPaneId && tab.root) {
    const zoomedPane = findPaneInTree(tab.root, zoomedPaneId);
    if (zoomedPane) {
      const snapshot = toPaneSnapshot(zoomedPane, geometry.workspaceRect, true);
      snapshot.reservesTrafficLights = tabBarMode === 'hidden';
      return { panes: [snapshot], gutters: [] };
    }
  }

  const walk = (node: MockNode, rect: Rect): void => {
    if (node.kind === 'pane') {
      panes.push(toPaneSnapshot(node.pane, rect, false));
      return;
    }
    const norm = normalizeMockWeights(node.weights, node.children.length);
    const childRects = splitChildRects(node, rect);
    for (let i = 0; i < childRects.gaps.length; i += 1) {
      const pairSum = norm[i]! + norm[i + 1]!;
      const localRatio = pairSum > 0 ? norm[i]! / pairSum : 0.5;
      gutters.push(
        makeGutter(`${node.path}:${i}`, node.direction, childRects.gaps[i]!, localRatio),
      );
    }
    for (let i = 0; i < node.children.length; i += 1) {
      walk(node.children[i]!, childRects.children[i]!);
    }
  };

  if (tab.root) {
    walk(tab.root, geometry.workspaceRect);
  }

  if (tabBarMode === 'hidden') {
    let topLeft: PaneSnapshot | null = null;
    for (const pane of panes) {
      if (
        pane.rect.x <= geometry.workspaceRect.x + 1 &&
        pane.rect.y <= geometry.workspaceRect.y + 1
      ) {
        if (
          !topLeft ||
          pane.rect.x < topLeft.rect.x ||
          (pane.rect.x === topLeft.rect.x && pane.rect.y < topLeft.rect.y)
        ) {
          topLeft = pane;
        }
      }
    }
    if (topLeft) {
      topLeft.reservesTrafficLights = true;
    }
  }

  return { panes, gutters };
}

function getActiveTab(store: MockStore): MockTabState {
  const existing = store.tabs.find((tab) => tab.id === store.activeTabId);
  if (existing) {
    return existing;
  }
  const created = createTabState('');
  store.tabs.push(created);
  store.activeTabId = created.id;
  return created;
}

function recordMockPaneFocus(tab: MockTabState, paneId: string): void {
  if (!paneId) return;
  const prev = tab.paneFocusOrder ?? [];
  tab.paneFocusOrder = [paneId, ...prev.filter((id) => id !== paneId)];
}

function pickMockNextActivePane(store: MockStore, tab: MockTabState): string {
  const tiledIds = collectPanes(tab.root).map((pane) => pane.id);
  const floatingIds = store.floatingPanes
    .filter((entry) => entry.tabId === tab.id || entry.alwaysOnTop)
    .sort((a, b) => a.zIndex - b.zIndex)
    .map((entry) => entry.pane.id);
  const valid = new Set([...tiledIds, ...floatingIds]);
  const pruned = (tab.paneFocusOrder ?? []).filter((id) => valid.has(id));
  tab.paneFocusOrder = pruned;
  const next = pruned[0] ?? floatingIds[floatingIds.length - 1] ?? tiledIds[tiledIds.length - 1] ?? '';
  if (next) recordMockPaneFocus(tab, next);
  return next;
}

function ensureActivePane(store: MockStore): void {
  const tab = getActiveTab(store);
  const panes = collectPanes(tab.root);
  const floating = store.floatingPanes;
  if (panes.length === 0 && floating.length === 0) {
    const pane = makePane(nextId('pane'), 'about:blank', 'New tab');
    tab.root = { kind: 'pane', pane };
    store.activePaneId = pane.id;
    recordMockPaneFocus(tab, pane.id);
    return;
  }
  const matchesTiled = panes.some((pane) => pane.id === store.activePaneId);
  const matchesFloating = floating.some((entry) => entry.pane.id === store.activePaneId);
  if (!matchesTiled && !matchesFloating) {
    store.activePaneId = pickMockNextActivePane(store, tab);
  }
}

function deriveMockPaneTitle(pane: MockPaneState | undefined): string | null {
  if (!pane) return null;
  const trimmed = pane.title.replace(/\s+/g, ' ').trim();
  const lower = trimmed.toLowerCase();
  if (trimmed && lower !== 'about:blank' && lower !== 'new tab') {
    return trimmed;
  }
  if (pane.url && pane.url.toLowerCase() !== 'about:blank') {
    const fallback = deriveTitleForUrl(pane.url);
    if (fallback && fallback.toLowerCase() !== 'new tab' && fallback.toLowerCase() !== 'about:blank') {
      return fallback;
    }
  }
  return null;
}

function deriveMockTabTitle(
  tab: MockTabState,
  allTabPanes: readonly MockPaneState[],
  activePaneId: string,
): string {
  const custom = tab.customTitle?.trim() || '';
  if (custom) return custom;
  if (allTabPanes.length === 1) {
    return deriveMockPaneTitle(allTabPanes[0]) ?? 'New Tab';
  }
  if (allTabPanes.length > 1) {
    const active = allTabPanes.find((pane) => pane.id === activePaneId);
    const activeTitle = deriveMockPaneTitle(active);
    if (activeTitle) return activeTitle;
    for (const pane of allTabPanes) {
      const candidate = deriveMockPaneTitle(pane);
      if (candidate) return candidate;
    }
  }
  return 'New Tab';
}

function buildWorkspaceSnapshot(store: MockStore): WorkspaceSnapshot {
  ensureActivePane(store);
  const geometry = computeGeometry(store);
  const activeTab = getActiveTab(store);
  const bookmarkedUrls = new Set(store.bookmarks.map((entry) => entry.url));
  const activeZoomedPaneId =
    store.zoomedPaneId && findPaneInTree(activeTab.root, store.zoomedPaneId)
      ? store.zoomedPaneId
      : null;
  if (store.zoomedPaneId && !activeZoomedPaneId) {
    store.zoomedPaneId = null;
  }
  const layout = layoutTab(
    activeTab,
    geometry,
    store.tabBarMode,
    store.activePaneId,
    bookmarkedUrls,
    activeZoomedPaneId,
  );
  const tabs: TabSummary[] = store.tabs.map((tab) => {
    const panes = collectPanes(tab.root);
    const tabFloating = store.floatingPanes.filter((entry) => entry.tabId === tab.id);
    const allTabPanes = [...panes, ...tabFloating.map((entry) => entry.pane)];
    const audiblePanes = allTabPanes.filter((pane) => pane.isAudible);
    const mutedPanes = allTabPanes.filter((pane) => pane.isMuted);
    const sleepingPaneCount = allTabPanes.filter((pane) => pane.isSleeping).length;
    const effectiveTitle = deriveMockTabTitle(tab, allTabPanes, store.activePaneId);
    tab.title = effectiveTitle;
    const hasCustomTitle = Boolean(tab.customTitle?.trim());
    return {
      id: tab.id,
      title: effectiveTitle,
      ...(hasCustomTitle ? { hasCustomTitle: true } : {}),
      paneCount: panes.length + tabFloating.length,
      isActive: tab.id === activeTab.id,
      isAudible: audiblePanes.length > 0,
      isMuted:
        audiblePanes.length > 0
          ? audiblePanes.every((pane) => pane.isMuted)
          : mutedPanes.length > 0,
      pinned: Boolean(tab.pinned),
      sleepingPaneCount,
    };
  });

  const floatingPanes: FloatingPaneSnapshot[] = [...store.floatingPanes]
    .sort((a, b) => a.zIndex - b.zIndex)
    .map((entry) => {
      const rect = clampFloatingRect(entry.rect, geometry.windowSize);
      const headerRect: Rect = {
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: HEADER_HEIGHT,
      };
      return {
        id: entry.pane.id,
        url: entry.pane.url,
        title: entry.pane.title,
        isLoading: entry.pane.isLoading,
        loadingProgress: entry.pane.isLoading ? entry.pane.loadingProgress : undefined,
        canGoBack: entry.pane.historyIndex > 0,
        canGoForward: entry.pane.historyIndex < entry.pane.history.length - 1,
        isAudible: entry.pane.isAudible,
        isMuted: entry.pane.isMuted,
        isActive: entry.pane.id === store.activePaneId,
        isBookmarked: bookmarkedUrls.has(entry.pane.url),
        zoomLevel: entry.pane.zoomLevel,
        devToolsOpen: Boolean(entry.pane.devToolsMode),
        devToolsMode: entry.pane.devToolsMode ?? null,
        isDevToolsPane: Boolean(entry.pane.isDevToolsForPaneId),
        securityState: entry.pane.securityState ?? classifySecurityState(entry.pane.url),
        error: entry.pane.error ? { ...entry.pane.error } : null,
        isSleeping: Boolean(entry.pane.isSleeping),
        sleptAt: entry.pane.isSleeping ? entry.pane.sleptAt : undefined,
        isZoomed: false,
        translation: entry.pane.translation ? { ...entry.pane.translation } : null,
        rect,
        headerRect,
        contentRect: {
          x: rect.x,
          y: rect.y + HEADER_HEIGHT,
          width: rect.width,
          height: Math.max(0, rect.height - HEADER_HEIGHT),
        },
        reservesTrafficLights: false,
        isFloating: true,
        zIndex: entry.zIndex,
        alwaysOnTop: entry.alwaysOnTop,
        focused: entry.pane.id === store.activePaneId,
        canClose: true,
      };
    });

  let topPopover: TopPopoverState = {
    ...store.topPopover,
    anchorRect: store.topPopover.anchorRect ? { ...store.topPopover.anchorRect } : undefined,
    ...(store.topPopover.passwordAutofill
      ? {
          passwordAutofill: {
            ...store.topPopover.passwordAutofill,
            options: store.topPopover.passwordAutofill.options.map((opt) => ({ ...opt })),
          },
        }
      : {}),
  };
  if (topPopover.kind === 'site-info') {
    const targetPaneId = topPopover.paneId ?? store.activePaneId;
    const loc = targetPaneId ? findPaneLocation(store, targetPaneId) : null;
    topPopover = {
      ...topPopover,
      paneId: targetPaneId || undefined,
      siteInfo: loc ? buildSiteInfoForPane(store, loc.pane) : topPopover.siteInfo ?? null,
    };
  }

  return {
    tabBarMode: store.tabBarMode,
    sidebarWidth: clamp(Math.round(store.sidebarWidth), MIN_SIDEBAR, MAX_SIDEBAR),
    windowFocused: store.windowFocused,
    windowSize: geometry.windowSize,
    workspaceRect: geometry.workspaceRect,
    topBarRect: geometry.topBarRect,
    sidebarRect: geometry.sidebarRect,
    activeTabId: activeTab.id,
    tabs,
    panes: layout.panes,
    floatingPanes,
    gutters: layout.gutters,
    activePaneId: store.activePaneId,
    urlFocusRequestId: store.urlFocusRequestId,
    tabRenameRequestId: store.tabRenameRequestId,
    tabRenameTargetId: store.tabRenameTargetId,
    paneHeaderAutoHide: store.paneHeaderAutoHide,
    commandBarOpen: store.commandBarOpen,
    findInPage: store.findInPage ? { ...store.findInPage } : null,
    downloads: store.downloads.map((item) => ({ ...item })),
    bookmarks: store.bookmarks.map((entry) => ({ ...entry })),
    history: store.history.map((entry) => ({ ...entry })),
    extensions: store.extensions.map((ext) => ({
      ...ext,
      badge: ext.badge ? { ...ext.badge } : undefined,
    })),
    pendingExtensionInstall: store.pendingExtensionInstall
      ? {
          ...store.pendingExtensionInstall,
          permissions: store.pendingExtensionInstall.permissions.map((perm) => ({ ...perm })),
          hostPermissions: [...store.pendingExtensionInstall.hostPermissions],
        }
      : null,
    settings: cloneSettings(store.settings),
    resolvedTheme: resolveThemePreference(store.settings.theme),
    zoomedPaneId: activeZoomedPaneId,
    settingsOpen: store.settingsOpen,
    settingsSection: store.settingsSection,
    topPopover,
    hoveredLinkUrl: store.hoveredLinkUrl,
    pendingPermission: store.pendingPermission ? { ...store.pendingPermission } : null,
    pendingHttpAuth: store.pendingHttpAuth ? { ...store.pendingHttpAuth } : null,
    pendingWebAuthnAccountPrompt: store.pendingWebAuthnAccountPrompt
      ? {
          ...store.pendingWebAuthnAccountPrompt,
          accounts: store.pendingWebAuthnAccountPrompt.accounts.map((account) => ({ ...account })),
        }
      : null,
    pendingWebAuthnHybridPrompt: store.pendingWebAuthnHybridPrompt
      ? { ...store.pendingWebAuthnHybridPrompt }
      : null,
    webAuthnStatus: { ...store.webAuthnStatus },
    pendingPasswordSavePrompt: store.pendingPasswordSavePrompt
      ? { ...store.pendingPasswordSavePrompt }
      : null,
    toasts: store.toasts.map((toast) => ({ ...toast })),
    activeProfile: (() => {
      const found =
        store.profiles.find((entry) => entry.id === store.activeProfileId) ?? store.profiles[0];
      return found ? { ...found, tabCount: store.tabs.length } : undefined;
    })(),
    profiles: store.profiles.map((entry) =>
      entry.id === store.activeProfileId ? { ...entry, tabCount: store.tabs.length } : { ...entry },
    ),
    updateStatus: {
      ...store.updateStatus,
      downloadProgress: store.updateStatus.downloadProgress
        ? { ...store.updateStatus.downloadProgress }
        : null,
    },
  };
}

function clampFloatingRect(rect: Rect, windowSize: { width: number; height: number }): Rect {
  const maxWidth = Math.max(MIN_FLOATING_WIDTH, windowSize.width - WINDOW_INSET * 2);
  const maxHeight = Math.max(MIN_FLOATING_HEIGHT, windowSize.height - WINDOW_INSET * 2);
  const width = clamp(Math.round(rect.width), MIN_FLOATING_WIDTH, maxWidth);
  const height = clamp(Math.round(rect.height), MIN_FLOATING_HEIGHT, maxHeight);
  const minX = Math.min(WINDOW_INSET, windowSize.width - 120);
  const maxX = Math.max(minX, windowSize.width - Math.min(width, 120));
  const minY = WINDOW_INSET;
  const maxY = Math.max(minY, windowSize.height - HEADER_HEIGHT - WINDOW_INSET);
  return {
    x: clamp(Math.round(rect.x), Math.min(WINDOW_INSET - width + 120, minX), maxX),
    y: clamp(Math.round(rect.y), minY, maxY),
    width,
    height,
  };
}

function defaultFloatingRect(store: MockStore, geometry: Geometry): Rect {
  const { width: winWidth, height: winHeight } = geometry.windowSize;
  const width = Math.min(DEFAULT_FLOATING_WIDTH, Math.max(MIN_FLOATING_WIDTH, winWidth - 48));
  const height = Math.min(DEFAULT_FLOATING_HEIGHT, Math.max(MIN_FLOATING_HEIGHT, winHeight - 64));
  const offset = (store.floatingPanes.length % 5) * 28;
  const x = clamp(winWidth - width - 24 - offset, WINDOW_INSET, Math.max(WINDOW_INSET, winWidth - width - WINDOW_INSET));
  const y = clamp(winHeight - height - 24 - offset, WINDOW_INSET + 44, Math.max(WINDOW_INSET, winHeight - height - WINDOW_INSET));
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
}

function removePaneFromTree(node: MockNode, paneId: string): MockNode | null {
  if (node.kind === 'pane') {
    return node.pane.id === paneId ? null : node;
  }
  for (let i = 0; i < node.children.length; i += 1) {
    const child = node.children[i]!;
    const updated = removePaneFromTree(child, paneId);
    if (updated === child) continue;
    if (updated === null) {
      const remaining = node.children.filter((_, idx) => idx !== i);
      if (remaining.length === 0) return null;
      if (remaining.length === 1) return remaining[0]!;
      return {
        ...node,
        children: remaining,
        weights: uniformMockWeights(remaining.length),
      };
    }
    if (updated.kind === 'split' && updated.direction === node.direction) {
      const flatChildren = [
        ...node.children.slice(0, i),
        ...updated.children,
        ...node.children.slice(i + 1),
      ];
      return {
        ...node,
        children: flatChildren,
        weights: uniformMockWeights(flatChildren.length),
      };
    }
    const nextChildren = [...node.children];
    nextChildren[i] = updated;
    return { ...node, children: nextChildren };
  }
  return node;
}

function splitPaneInTree(
  node: MockNode,
  targetPaneId: string,
  newPane: MockPaneState,
  direction: SplitDirection,
  insertFirst: boolean,
): MockNode {
  if (node.kind === 'pane') {
    if (node.pane.id !== targetPaneId) {
      return node;
    }
    return {
      kind: 'split',
      path: nextSplitPath(),
      direction,
      children: insertFirst
        ? [{ kind: 'pane', pane: newPane }, { kind: 'pane', pane: node.pane }]
        : [{ kind: 'pane', pane: node.pane }, { kind: 'pane', pane: newPane }],
      weights: [0.5, 0.5],
    };
  }
  if (node.direction === direction) {
    const directIdx = node.children.findIndex(
      (child) => child.kind === 'pane' && child.pane.id === targetPaneId,
    );
    if (directIdx !== -1) {
      const insertAt = insertFirst ? directIdx : directIdx + 1;
      const nextChildren = [
        ...node.children.slice(0, insertAt),
        { kind: 'pane', pane: newPane } as MockNode,
        ...node.children.slice(insertAt),
      ];
      return {
        ...node,
        children: nextChildren,
        weights: uniformMockWeights(nextChildren.length),
      };
    }
  }
  for (let i = 0; i < node.children.length; i += 1) {
    const child = node.children[i]!;
    const updated = splitPaneInTree(child, targetPaneId, newPane, direction, insertFirst);
    if (updated !== child) {
      const nextChildren = [...node.children];
      nextChildren[i] = updated;
      return { ...node, children: nextChildren };
    }
  }
  return node;
}

function insertPaneAtEdgeInTree(
  root: MockNode,
  newPane: MockPaneState,
  direction: SplitDirection,
  insertFirst: boolean,
): MockNode {
  const newLeaf: MockNode = { kind: 'pane', pane: newPane };
  if (root.kind === 'split' && root.direction === direction) {
    const nextChildren = insertFirst ? [newLeaf, ...root.children] : [...root.children, newLeaf];
    return {
      ...root,
      children: nextChildren,
      weights: uniformMockWeights(nextChildren.length),
    };
  }
  return {
    kind: 'split',
    path: nextSplitPath(),
    direction,
    children: insertFirst ? [newLeaf, root] : [root, newLeaf],
    weights: [0.5, 0.5],
  };
}

function swapPanesInTree(
  node: MockNode,
  paneA: MockPaneState,
  paneB: MockPaneState,
): MockNode {
  if (node.kind === 'pane') {
    if (node.pane === paneA) {
      return { kind: 'pane', pane: paneB };
    }
    if (node.pane === paneB) {
      return { kind: 'pane', pane: paneA };
    }
    return node;
  }
  let changed = false;
  const nextChildren = node.children.map((child) => {
    const updated = swapPanesInTree(child, paneA, paneB);
    if (updated !== child) changed = true;
    return updated;
  });
  return changed ? { ...node, children: nextChildren } : node;
}

function parseMockGutterPath(splitPath: string): { nodePath: string; gutterIndex: number } {
  const colonIdx = splitPath.lastIndexOf(':');
  if (colonIdx !== -1) {
    const idxStr = splitPath.slice(colonIdx + 1);
    if (/^\d+$/.test(idxStr)) {
      return { nodePath: splitPath.slice(0, colonIdx), gutterIndex: Number(idxStr) };
    }
  }
  return { nodePath: splitPath, gutterIndex: 0 };
}

function findSplitByPath(
  node: MockNode | null,
  path: string,
  rect: Rect,
): { node: MockSplitNode; rect: Rect; gutterIndex: number } | null {
  if (!node) {
    return null;
  }
  if (node.kind === 'pane') {
    return null;
  }
  const { nodePath, gutterIndex } = parseMockGutterPath(path);
  if (node.path === nodePath) {
    if (gutterIndex < 0 || gutterIndex >= node.children.length - 1) return null;
    return { node, rect, gutterIndex };
  }
  const childRects = splitChildRects(node, rect);
  for (let i = 0; i < node.children.length; i += 1) {
    const found = findSplitByPath(node.children[i]!, path, childRects.children[i]!);
    if (found) {
      return found;
    }
  }
  return null;
}

function updateSplitWeights(
  node: MockNode,
  path: string,
  weights: readonly number[],
): MockNode {
  if (node.kind === 'pane') {
    return node;
  }
  const { nodePath } = parseMockGutterPath(path);
  if (node.path === nodePath) {
    return { ...node, weights: normalizeMockWeights(weights, node.children.length) };
  }
  let changed = false;
  const nextChildren = node.children.map((child) => {
    const updated = updateSplitWeights(child, path, weights);
    if (updated !== child) changed = true;
    return updated;
  });
  return changed ? { ...node, children: nextChildren } : node;
}

function equalizeSplitTree(node: MockNode): MockNode {
  if (node.kind === 'pane') {
    return node;
  }
  const normalized = normalizeMockNode(node);
  if (!normalized || normalized.kind === 'pane') {
    return normalized ?? node;
  }
  const children = normalized.children.map((child) => equalizeSplitTree(child));
  return { ...normalized, children, weights: uniformMockWeights(children.length) };
}

function rotateParentSplitInTree(
  node: MockNode,
  paneId: string,
): { node: MockNode; rotated: boolean } {
  if (node.kind === 'pane') {
    return { node, rotated: false };
  }
  const directChildMatches =
    node.children.some((child) => child.kind === 'pane' && child.pane.id === paneId);
  if (directChildMatches) {
    const flipped: MockNode = {
      ...node,
      direction: node.direction === 'horizontal' ? 'vertical' : 'horizontal',
    };
    return { node: normalizeMockNode(flipped) ?? flipped, rotated: true };
  }
  for (let i = 0; i < node.children.length; i += 1) {
    const res = rotateParentSplitInTree(node.children[i]!, paneId);
    if (res.rotated) {
      const nextChildren = [...node.children];
      nextChildren[i] = res.node;
      const updated: MockNode = { ...node, children: nextChildren };
      return { node: normalizeMockNode(updated) ?? updated, rotated: true };
    }
  }
  return { node, rotated: false };
}

function findDirectionalNeighborPane(
  panes: PaneSnapshot[],
  current: PaneSnapshot,
  direction: SwapDirection | DockDirection,
  paneFocusOrder: readonly string[] = [],
): PaneSnapshot | null {
  const dir: SwapDirection =
    direction === 'top' ? 'up' : direction === 'bottom' ? 'down' : direction;
  const cx = current.rect.x + current.rect.width / 2;
  const cy = current.rect.y + current.rect.height / 2;
  const currentLeft = current.rect.x;
  const currentRight = current.rect.x + current.rect.width;
  const currentTop = current.rect.y;
  const currentBottom = current.rect.y + current.rect.height;
  const mruIndex = new Map<string, number>();
  paneFocusOrder.forEach((id, i) => {
    if (!mruIndex.has(id)) mruIndex.set(id, i);
  });

  const candidates: Array<{
    pane: PaneSnapshot;
    primaryGap: number;
    overlap: number;
    perpCenterDist: number;
    mruRank: number;
    orderIndex: number;
  }> = [];

  for (let orderIndex = 0; orderIndex < panes.length; orderIndex += 1) {
    const candidate = panes[orderIndex]!;
    if (candidate.id === current.id) {
      continue;
    }
    const tx = candidate.rect.x + candidate.rect.width / 2;
    const ty = candidate.rect.y + candidate.rect.height / 2;
    const candLeft = candidate.rect.x;
    const candRight = candidate.rect.x + candidate.rect.width;
    const candTop = candidate.rect.y;
    const candBottom = candidate.rect.y + candidate.rect.height;

    const rawGap =
      dir === 'left'
        ? currentLeft - candRight
        : dir === 'right'
          ? candLeft - currentRight
          : dir === 'up'
            ? currentTop - candBottom
            : candTop - currentBottom;
    if (rawGap < -1) continue;

    const isHorizontal = dir === 'left' || dir === 'right';
    const overlap = isHorizontal
      ? Math.max(0, Math.min(currentBottom, candBottom) - Math.max(currentTop, candTop))
      : Math.max(0, Math.min(currentRight, candRight) - Math.max(currentLeft, candLeft));
    const perpCenterDist = isHorizontal ? Math.abs(ty - cy) : Math.abs(tx - cx);

    candidates.push({
      pane: candidate,
      primaryGap: Math.max(0, rawGap),
      overlap,
      perpCenterDist,
      mruRank: mruIndex.get(candidate.id) ?? Number.POSITIVE_INFINITY,
      orderIndex,
    });
  }
  if (candidates.length === 0) return null;
  const overlapping = candidates.filter((c) => c.overlap > 0);
  const pool = overlapping.length > 0 ? overlapping : candidates;
  const minGap = Math.min(...pool.map((c) => c.primaryGap));
  const closest = pool.filter((c) => c.primaryGap <= minGap + 2);
  const maxOverlap = Math.max(...closest.map((c) => c.overlap));
  const bestOverlap = closest.filter((c) => c.overlap >= maxOverlap - 1);
  bestOverlap.sort((a, b) => {
    if (a.mruRank !== b.mruRank) return a.mruRank < b.mruRank ? -1 : 1;
    if (Math.abs(a.perpCenterDist - b.perpCenterDist) > 1e-6) return a.perpCenterDist - b.perpCenterDist;
    return a.orderIndex - b.orderIndex;
  });
  return bestOverlap[0]?.pane ?? null;
}

function clonePaneForDuplicate(pane: MockPaneState): MockPaneState {
  return {
    id: nextId('pane'),
    url: pane.url,
    title: pane.title,
    isLoading: false,
    loadingProgress: undefined,
    isAudible: false,
    isMuted: pane.isMuted,
    zoomLevel: pane.zoomLevel,
    history: [...pane.history],
    historyIndex: pane.historyIndex,
    securityState: pane.securityState ?? classifySecurityState(pane.url),
    error: null,
    isSleeping: false,
    sleptAt: undefined,
  };
}

function cloneNodeForDuplicate(node: MockNode): MockNode {
  if (node.kind === 'pane') {
    return { kind: 'pane', pane: clonePaneForDuplicate(node.pane) };
  }
  return {
    kind: 'split',
    path: nextSplitPath(),
    direction: node.direction,
    children: node.children.map((child) => cloneNodeForDuplicate(child)),
    weights: [...node.weights],
  };
}

function shortPaneLabel(title: string): string {
  const lower = title.toLowerCase();
  if (lower.includes('nssplitview')) {
    return 'Docs';
  }
  if (lower.includes('add n-ary')) {
    return 'Pull request';
  }
  if (lower.includes('quiet return')) {
    return 'Article';
  }
  if (lower.includes('night harbor')) {
    return 'Stream';
  }
  return title;
}

function pickHoveredPane(
  snapshot: WorkspaceSnapshot,
  draggedPaneId: string,
  x: number,
  y: number,
): PaneSnapshot | null {
  const candidates = snapshot.panes.filter((pane) => pane.id !== draggedPaneId);
  for (const pane of candidates) {
    const r = pane.rect;
    if (x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height) {
      return pane;
    }
  }
  let nearest: PaneSnapshot | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const pane of candidates) {
    const dx = Math.max(pane.rect.x - x, 0, x - (pane.rect.x + pane.rect.width));
    const dy = Math.max(pane.rect.y - y, 0, y - (pane.rect.y + pane.rect.height));
    const distance = Math.hypot(dx, dy);
    if (distance < bestDistance && distance <= 48) {
      bestDistance = distance;
      nearest = pane;
    }
  }
  return nearest;
}

function buildDragSnapshot(
  store: MockStore,
  draggedPaneId: string,
  x: number,
  y: number,
  shiftPressed: boolean,
  altPressed = false,
): DragOverlaySnapshot | null {
  const geometry = computeGeometry(store);
  const snapshot = buildWorkspaceSnapshot(store);
  const dragged = snapshot.panes.find((pane) => pane.id === draggedPaneId);
  if (!dragged) {
    return null;
  }
  const activeTab = store.tabs.find((tab) => tab.id === snapshot.activeTabId) ?? store.tabs[0];
  const hovered = pickHoveredPane(snapshot, draggedPaneId, x, y);

  const parentRect = findPaneParentRect(activeTab.root, geometry.workspaceRect, dragged.id);
  const sibling = findSiblingPaneInTree(activeTab.root, dragged.id);
  const reflowRect = parentRect ?? geometry.workspaceRect;
  const reflowLabel = `Source · ${shortPaneLabel(displayTitle(sibling ?? dragged))} reflows to ${formatDimensions(reflowRect)}`;

  if (altPressed) {
    const floatW = Math.min(DEFAULT_FLOATING_WIDTH, Math.max(MIN_FLOATING_WIDTH, geometry.windowSize.width - 48));
    const floatH = Math.min(DEFAULT_FLOATING_HEIGHT, Math.max(MIN_FLOATING_HEIGHT, geometry.windowSize.height - 64));
    const previewRect: Rect = {
      x: clamp(
        Math.round(x - floatW / 2),
        WINDOW_INSET,
        Math.max(WINDOW_INSET, geometry.windowSize.width - floatW - WINDOW_INSET),
      ),
      y: clamp(
        Math.round(y - 16),
        WINDOW_INSET,
        Math.max(WINDOW_INSET, geometry.windowSize.height - floatH - WINDOW_INSET),
      ),
      width: floatW,
      height: floatH,
    };
    return {
      active: true,
      draggedPaneId: dragged.id,
      draggedTitle: displayTitle(dragged),
      draggedFaviconUrl: dragged.faviconUrl,
      sourceRect: { ...dragged.rect },
      sourceReflowLabel: reflowLabel,
      pointer: { x, y },
      hoveredPaneId: null,
      targets: [],
      activeDrop: {
        kind: 'float-detach',
        previewRect,
        label: `Release to float · ${formatDimensions(previewRect)}`,
      },
      shiftPressed,
      altPressed: true,
    };
  }

  const targets: DockTargetOption[] = [];
  if (hovered) {
    const cx = hovered.rect.x + hovered.rect.width / 2;
    const cy = hovered.rect.y + hovered.rect.height / 2;
    const clusterLeft = cx - 56;
    const clusterTop = cy - 56;
    const clusterKinds: Array<{ kind: DropZoneKind; ox: number; oy: number }> = [
      { kind: 'pane-top', ox: 40, oy: 0 },
      { kind: 'pane-left', ox: 0, oy: 40 },
      { kind: 'pane-swap', ox: 40, oy: 40 },
      { kind: 'pane-right', ox: 80, oy: 40 },
      { kind: 'pane-bottom', ox: 40, oy: 80 },
    ];
    for (const entry of clusterKinds) {
      targets.push({
        kind: entry.kind,
        targetPaneId: hovered.id,
        rect: { x: clusterLeft + entry.ox, y: clusterTop + entry.oy, width: 32, height: 32 },
        active: false,
      });
    }
  }

  const { width: winWidth, height: winHeight } = geometry.windowSize;
  const edges: Array<{ kind: DropZoneKind; rect: Rect }> = [
    {
      kind: 'edge-left',
      rect: { x: 16, y: Math.round(winHeight / 2 - 16), width: 32, height: 32 },
    },
    {
      kind: 'edge-right',
      rect: { x: winWidth - 48, y: Math.round(winHeight / 2 - 16), width: 32, height: 32 },
    },
    {
      kind: 'edge-top',
      rect: { x: Math.round(winWidth / 2 - 16), y: 16, width: 32, height: 32 },
    },
    {
      kind: 'edge-bottom',
      rect: { x: Math.round(winWidth / 2 - 16), y: winHeight - 48, width: 32, height: 32 },
    },
  ];
  for (const edge of edges) {
    targets.push({ kind: edge.kind, rect: edge.rect, active: false });
  }

  let activeKind: DropZoneKind | null = null;
  let activeTargetPaneId: string | undefined;
  const EDGE_BAND = 56;

  if (x <= EDGE_BAND) {
    activeKind = 'edge-left';
  } else if (x >= winWidth - EDGE_BAND) {
    activeKind = 'edge-right';
  } else if (y <= EDGE_BAND) {
    activeKind = 'edge-top';
  } else if (y >= winHeight - EDGE_BAND) {
    activeKind = 'edge-bottom';
  } else if (hovered) {
    activeTargetPaneId = hovered.id;
    const cx = hovered.rect.x + hovered.rect.width / 2;
    const cy = hovered.rect.y + hovered.rect.height / 2;
    const dx = x - cx;
    const dy = y - cy;
    if (shiftPressed) {
      activeKind = 'pane-swap';
    } else if (Math.abs(dx) < 24 && Math.abs(dy) < 24) {
      activeKind = 'pane-swap';
    } else {
      const relX = Math.abs(dx) / Math.max(1, hovered.rect.width / 2);
      const relY = Math.abs(dy) / Math.max(1, hovered.rect.height / 2);
      if (relX >= relY) {
        activeKind = dx < 0 ? 'pane-left' : 'pane-right';
      } else {
        activeKind = dy < 0 ? 'pane-top' : 'pane-bottom';
      }
    }
  }

  for (const target of targets) {
    if (!activeKind) {
      break;
    }
    if (target.kind !== activeKind) {
      continue;
    }
    if (activeKind.startsWith('edge-') || target.targetPaneId === activeTargetPaneId) {
      target.active = true;
    }
  }

  let activeDrop: DragOverlaySnapshot['activeDrop'] = null;
  if (activeKind && activeKind.startsWith('edge-')) {
    const ws = geometry.workspaceRect;
    if (activeKind === 'edge-left' || activeKind === 'edge-right') {
      const available = Math.max(1, ws.width - GUTTER_SIZE);
      const partWidth = Math.max(120, Math.round(available * 0.33));
      const remainderWidth = Math.max(0, available - partWidth);
      const isLeft = activeKind === 'edge-left';
      const previewRect: Rect = {
        x: isLeft ? ws.x : ws.x + remainderWidth + GUTTER_SIZE,
        y: ws.y,
        width: isLeft ? partWidth : remainderWidth,
        height: ws.height,
      };
      const remainderRect: Rect = {
        x: isLeft ? ws.x + partWidth + GUTTER_SIZE : ws.x,
        y: ws.y,
        width: isLeft ? remainderWidth : partWidth,
        height: ws.height,
      };
      activeDrop = {
        kind: activeKind,
        previewRect,
        remainderRect,
        label: `Dock ${isLeft ? 'left' : 'right'} · ${formatDimensions(previewRect)}`,
      };
    } else {
      const available = Math.max(1, ws.height - GUTTER_SIZE);
      const partHeight = Math.max(100, Math.round(available * 0.33));
      const remainderHeight = Math.max(0, available - partHeight);
      const isTop = activeKind === 'edge-top';
      const previewRect: Rect = {
        x: ws.x,
        y: isTop ? ws.y : ws.y + remainderHeight + GUTTER_SIZE,
        width: ws.width,
        height: isTop ? partHeight : remainderHeight,
      };
      const remainderRect: Rect = {
        x: ws.x,
        y: isTop ? ws.y + partHeight + GUTTER_SIZE : ws.y,
        width: ws.width,
        height: isTop ? remainderHeight : partHeight,
      };
      activeDrop = {
        kind: activeKind,
        previewRect,
        remainderRect,
        label: `Dock ${isTop ? 'top' : 'bottom'} · ${formatDimensions(previewRect)}`,
      };
    }
  } else if (activeKind && hovered) {
    const targetRect = hovered.rect;
    if (activeKind === 'pane-swap') {
      activeDrop = {
        kind: activeKind,
        targetPaneId: hovered.id,
        previewRect: { ...targetRect },
        label: `Swap · ${formatDimensions(targetRect)}`,
      };
    } else if (activeKind === 'pane-left' || activeKind === 'pane-right') {
      const available = Math.max(1, targetRect.width - GUTTER_SIZE);
      const firstWidth = Math.round(available / 2);
      const secondWidth = Math.max(0, available - firstWidth);
      const isLeft = activeKind === 'pane-left';
      const previewRect: Rect = {
        x: isLeft ? targetRect.x : targetRect.x + firstWidth + GUTTER_SIZE,
        y: targetRect.y,
        width: isLeft ? firstWidth : secondWidth,
        height: targetRect.height,
      };
      const remainderRect: Rect = {
        x: isLeft ? targetRect.x + firstWidth + GUTTER_SIZE : targetRect.x,
        y: targetRect.y,
        width: isLeft ? secondWidth : firstWidth,
        height: targetRect.height,
      };
      activeDrop = {
        kind: activeKind,
        targetPaneId: hovered.id,
        previewRect,
        remainderRect,
        label: `Split ${isLeft ? 'left' : 'right'} · ${formatDimensions(previewRect)}`,
      };
    } else {
      const available = Math.max(1, targetRect.height - GUTTER_SIZE);
      const firstHeight = Math.round(available / 2);
      const secondHeight = Math.max(0, available - firstHeight);
      const isTop = activeKind === 'pane-top';
      const previewRect: Rect = {
        x: targetRect.x,
        y: isTop ? targetRect.y : targetRect.y + firstHeight + GUTTER_SIZE,
        width: targetRect.width,
        height: isTop ? firstHeight : secondHeight,
      };
      const remainderRect: Rect = {
        x: targetRect.x,
        y: isTop ? targetRect.y + firstHeight + GUTTER_SIZE : targetRect.y,
        width: targetRect.width,
        height: isTop ? secondHeight : firstHeight,
      };
      activeDrop = {
        kind: activeKind,
        targetPaneId: hovered.id,
        previewRect,
        remainderRect,
        label: `Split ${isTop ? 'top' : 'bottom'} · ${formatDimensions(previewRect)}`,
      };
    }
  }

  return {
    active: true,
    draggedPaneId: dragged.id,
    draggedTitle: displayTitle(dragged),
    draggedFaviconUrl: dragged.faviconUrl,
    sourceRect: { ...dragged.rect },
    sourceReflowLabel: reflowLabel,
    pointer: { x, y },
    hoveredPaneId: hovered ? hovered.id : null,
    targets,
    activeDrop,
    shiftPressed,
    altPressed: false,
    resolvedTheme: resolveThemePreference(store.settings.theme),
  };
}

function applyMockDrop(
  store: MockStore,
  draggedPaneId: string,
  drop: DragOverlaySnapshot['activeDrop'],
): void {
  if (!drop) {
    return;
  }
  const location = findPaneLocation(store, draggedPaneId);
  if (!location) {
    return;
  }
  if (drop.kind === 'float-detach') {
    floatPaneInStore(store, draggedPaneId, drop.previewRect);
    return;
  }
  const activeTab = location.tab;
  const draggedPane = location.pane;
  if (!activeTab.root) {
    return;
  }

  if (drop.kind === 'pane-swap') {
    if (!drop.targetPaneId || drop.targetPaneId === draggedPaneId) {
      return;
    }
    const targetPane = findPaneInTree(activeTab.root, drop.targetPaneId);
    if (!targetPane) {
      return;
    }
    activeTab.root = swapPanesInTree(activeTab.root, draggedPane, targetPane);
    store.activePaneId = draggedPaneId;
    recordMockPaneFocus(activeTab, draggedPaneId);
    return;
  }

  const withoutDragged = removePaneFromTree(activeTab.root, draggedPaneId);
  if (!withoutDragged) {
    return;
  }

  if (drop.kind.startsWith('edge-')) {
    const isHorizontal = drop.kind === 'edge-left' || drop.kind === 'edge-right';
    const insertFirst = drop.kind === 'edge-left' || drop.kind === 'edge-top';
    const direction: SplitDirection = isHorizontal ? 'horizontal' : 'vertical';
    activeTab.root = insertPaneAtEdgeInTree(
      withoutDragged,
      draggedPane,
      direction,
      insertFirst,
    );
    store.activePaneId = draggedPaneId;
    recordMockPaneFocus(activeTab, draggedPaneId);
    return;
  }

  if (!drop.targetPaneId) {
    return;
  }
  if (!findPaneInTree(withoutDragged, drop.targetPaneId)) {
    return;
  }
  const isHorizontal = drop.kind === 'pane-left' || drop.kind === 'pane-right';
  const insertFirst = drop.kind === 'pane-left' || drop.kind === 'pane-top';
  const direction: SplitDirection = isHorizontal ? 'horizontal' : 'vertical';
  activeTab.root = splitPaneInTree(
    withoutDragged,
    drop.targetPaneId,
    draggedPane,
    direction,
    insertFirst,
  );
  store.activePaneId = draggedPaneId;
  recordMockPaneFocus(activeTab, draggedPaneId);
}

function floatPaneInStore(store: MockStore, paneId: string, rect?: Rect): void {
  const existing = store.floatingPanes.find((entry) => entry.pane.id === paneId);
  const geometry = computeGeometry(store);
  if (existing) {
    if (rect) {
      existing.rect = clampFloatingRect(rect, geometry.windowSize);
    }
    store.zCounter += 1;
    existing.zIndex = store.zCounter;
    store.activePaneId = paneId;
    recordMockPaneFocus(getActiveTab(store), paneId);
    return;
  }
  const location = findPaneLocation(store, paneId);
  if (!location || location.floating) {
    return;
  }
  const { tab, pane } = location;
  if (tab.root) {
    tab.root = removePaneFromTree(tab.root, paneId);
  }
  if (store.zoomedPaneId === paneId) {
    store.zoomedPaneId = null;
  }
  const targetRect = rect
    ? clampFloatingRect(rect, geometry.windowSize)
    : defaultFloatingRect(store, geometry);
  store.zCounter += 1;
  store.floatingPanes.push({
    pane,
    tabId: tab.id,
    rect: targetRect,
    zIndex: store.zCounter,
    alwaysOnTop: true,
  });
  store.activePaneId = paneId;
  recordMockPaneFocus(tab, paneId);
}

function dockFloatingPaneInStore(
  store: MockStore,
  paneId: string,
  targetPaneId?: string,
  direction: 'left' | 'right' | 'top' | 'bottom' = 'right',
): void {
  const index = store.floatingPanes.findIndex((entry) => entry.pane.id === paneId);
  if (index === -1) {
    return;
  }
  const [floating] = store.floatingPanes.splice(index, 1);
  const tab = getActiveTab(store);
  if (!tab.root) {
    tab.root = { kind: 'pane', pane: floating.pane };
    store.activePaneId = floating.pane.id;
    recordMockPaneFocus(tab, floating.pane.id);
    return;
  }
  const tiledPanes = collectPanes(tab.root);
  const resolvedTarget =
    (targetPaneId && tiledPanes.some((p) => p.id === targetPaneId) ? targetPaneId : undefined) ??
    (tiledPanes.some((p) => p.id === store.activePaneId) ? store.activePaneId : undefined) ??
    tiledPanes[tiledPanes.length - 1]?.id;
  if (!resolvedTarget) {
    tab.root = { kind: 'pane', pane: floating.pane };
  } else {
    const isHorizontal = direction === 'left' || direction === 'right';
    const insertFirst = direction === 'left' || direction === 'top';
    tab.root = splitPaneInTree(
      tab.root,
      resolvedTarget,
      floating.pane,
      isHorizontal ? 'horizontal' : 'vertical',
      insertFirst,
    );
  }
  store.activePaneId = floating.pane.id;
  recordMockPaneFocus(tab, floating.pane.id);
}

function recordHistory(store: MockStore, url: string, title: string): void {
  if (!url || url === 'about:blank') {
    return;
  }
  store.history = [
    { url, title },
    ...store.history.filter((entry) => entry.url !== url),
  ].slice(0, 20);
}

function deriveTitleForUrl(url: string): string {
  return normalizeAddressInput(url).title;
}

function mockCorpusForPane(pane: MockPaneState): string {
  const lower = pane.url.toLowerCase();
  if (lower.includes('developer.apple.com') || lower.includes('/documentation/')) {
    return [
      pane.title,
      pane.url,
      'VIEW MANAGEMENT NSView NSStackView NSSplitView NSSplitViewController NSSplitViewItem NSTabView NSScrollView',
      'AppKit View Management NSSplitView MainActor class NSSplitView NSView let split NSSplitView isVertical true dividerStyle thin addArrangedSubview paneView',
    ].join(' ');
  }
  if (lower.includes('github.com') && lower.includes('/pull')) {
    return [
      pane.title,
      pane.url,
      'Add n-ary split tree with floating layer #412 6 commits into main from split-tree All checks passed',
      'indirect enum SplitNode case split Axis SplitNode ratio CGFloat weights floating PaneID frame CGRect case pane',
    ].join(' ');
  }
  if (lower.includes('quietreturn')) {
    return [
      pane.title,
      pane.url,
      'ESSAY 9 MIN READ The Quiet Return of the Tiling Window Field notes on layout focus and the cost of chrome',
      'For a decade the browser grew a taller and taller forehead tabs toolbars bookmark strips Tiling flips the bargain The page takes the pixels and structure moves into the gaps between panes where a gutter says as much as a title bar ever did What makes it livable is direct manipulation you should see where a pane will land before you let go',
    ].join(' ');
  }
  if (lower.includes('nightharbor')) {
    return `${pane.title} ${pane.url} Night Harbor S1 E4 Low Tide 18:42 47:10 Protected stream video`;
  }
  return `${pane.title} ${pane.url}`;
}

function countMockFindMatches(pane: MockPaneState, query: string, matchCase: boolean): number {
  const needle = query.trim();
  if (!needle) {
    return 0;
  }
  const haystack = mockCorpusForPane(pane);
  const source = matchCase ? haystack : haystack.toLowerCase();
  const target = matchCase ? needle : needle.toLowerCase();
  let count = 0;
  let index = 0;
  while (index <= source.length - target.length) {
    const found = source.indexOf(target, index);
    if (found === -1) {
      break;
    }
    count += 1;
    index = found + Math.max(1, target.length);
  }
  return count;
}

function buildMockUrlSuggestions(
  store: MockStore,
  query: string,
  activePaneId?: string,
): UrlSuggestion[] {
  const trimmed = query.trim();
  const results: UrlSuggestion[] = [];
  const seenUrls = new Set<string>();
  const seenIds = new Set<string>();
  const scoreField = (needle: string, field: string, isUrl: boolean): number | null => {
    if (!field) return null;
    const lower = field.toLowerCase();
    const stripped = isUrl ? lower.replace(/^https?:\/\/(?:www\.)?/, '') : lower;
    if (stripped === needle) return isUrl ? 180 : 160;
    if (stripped.startsWith(needle)) return isUrl ? 145 : 125;
    const subIdx = stripped.indexOf(needle);
    if (subIdx !== -1) {
      const prev = subIdx > 0 ? stripped[subIdx - 1] : ' ';
      const atBoundary = /[\s\-_/.:?&#|]/.test(prev);
      return (atBoundary ? 92 : 48) - Math.min(12, subIdx * 0.2);
    }
    if (needle.length < 2) return null;
    const fuzzy = fuzzyMatch(needle, stripped);
    if (!fuzzy || fuzzy.indices.length === 0) return null;
    const span = fuzzy.indices[fuzzy.indices.length - 1] - fuzzy.indices[0] + 1;
    if (span > Math.max(needle.length * 4, needle.length + 10)) return null;
    return Math.min(34, Math.max(8, fuzzy.score * 0.35));
  };
  const scoreOf = (title: string, url: string, boost: number): number | null => {
    if (!trimmed) {
      return boost;
    }
    const needle = trimmed.toLowerCase().replace(/^https?:\/\/(?:www\.)?/, '');
    if (!needle) return boost;
    const t = scoreField(needle, title, false);
    const u = scoreField(needle, url, true);
    const best = Math.max(t ?? -Infinity, u ?? -Infinity);
    return Number.isFinite(best) ? best * 10 + boost : null;
  };

  if (trimmed && looksLikeNavigableUrl(trimmed)) {
    const normalized = normalizeAddressInput(trimmed);
    seenUrls.add(normalized.url.toLowerCase());
    seenIds.add(`url:${normalized.url}`);
    results.push({
      id: `url:${normalized.url}`,
      kind: 'url',
      title: normalized.url,
      url: normalized.url,
      badge: 'Go',
      score: 10_000,
    });
  }

  for (const tab of store.tabs) {
    const panes = collectPanes(tab.root);
    for (const pane of panes) {
      if (pane.id === activePaneId) {
        continue;
      }
      const score = scoreOf(pane.title, pane.url, 40);
      if (score === null) {
        continue;
      }
      const key = pane.url.toLowerCase();
      const id = tab.id === store.activeTabId ? `pane:${pane.id}` : `open-tab:${tab.id}:${pane.id}`;
      if (seenUrls.has(key) || seenIds.has(id)) {
        continue;
      }
      seenUrls.add(key);
      seenIds.add(id);
      results.push({
        id,
        kind: tab.id === store.activeTabId ? 'pane' : 'tab',
        title: pane.title || deriveTitleForUrl(pane.url),
        url: pane.url,
        badge: tab.id === store.activeTabId ? 'Open pane' : `Tab · ${tab.title}`,
        paneId: pane.id,
        tabId: tab.id,
        score,
      });
    }
  }

  for (const bookmark of store.bookmarks) {
    const key = bookmark.url.toLowerCase();
    const id = `bm:${bookmark.id}`;
    if (seenUrls.has(key) || seenIds.has(id)) {
      continue;
    }
    const score = scoreOf(bookmark.title, bookmark.url, 32);
    if (score === null) {
      continue;
    }
    seenUrls.add(key);
    seenIds.add(id);
    results.push({
      id,
      kind: 'bookmark',
      title: bookmark.title,
      url: bookmark.url,
      faviconUrl: bookmark.faviconUrl,
      badge: 'Bookmark',
      score,
    });
  }

  for (const entry of store.history) {
    const key = entry.url.toLowerCase();
    const id = `hist:${entry.url}`;
    if (seenUrls.has(key) || seenIds.has(id)) {
      continue;
    }
    const score = scoreOf(entry.title, entry.url, 18);
    if (score === null) {
      continue;
    }
    seenUrls.add(key);
    seenIds.add(id);
    results.push({
      id,
      kind: 'history',
      title: entry.title,
      url: entry.url,
      faviconUrl: entry.faviconUrl,
      badge: 'History',
      score,
    });
  }

  results.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  if (!trimmed) {
    return results.slice(0, 8);
  }

  const engineLabel =
    store.settings.searchEngine === 'duckduckgo'
      ? 'DuckDuckGo Search'
      : store.settings.searchEngine === 'kagi'
        ? 'Kagi Search'
        : store.settings.searchEngine === 'brave'
          ? 'Brave Search'
          : store.settings.searchEngine === 'perplexity'
            ? 'Perplexity Search'
            : store.settings.searchEngine === 'custom'
              ? 'Web Search'
              : 'Google Search';
  const searchSuggestion: UrlSuggestion = {
    id: `search:${trimmed}`,
    kind: 'search',
    title: trimmed,
    url: buildSearchUrl(trimmed, store.settings),
    badge: engineLabel,
    score: -10,
  };
  if (results.length === 0) {
    return [searchSuggestion];
  }
  return [results[0]!, searchSuggestion, ...results.slice(1, 7)];
}

function closeTabInternal(store: MockStore, tabId: string): void {
  const index = store.tabs.findIndex((tab) => tab.id === tabId);
  if (index === -1) {
    return;
  }
  const wasActive = store.activeTabId === tabId;
  if (wasActive) {
    store.zoomedPaneId = null;
  }
  store.tabs.splice(index, 1);
  if (store.tabs.length === 0) {
    store.tabs.push(createTabState(''));
  }
  if (wasActive) {
    const nextTab = store.tabs[Math.min(index, store.tabs.length - 1)];
    store.activeTabId = nextTab.id;
    store.activePaneId = pickMockNextActivePane(store, nextTab);
  }
}

interface DragBroadcast {
  post(state: DragOverlaySnapshot | null): void;
  subscribe(listener: (state: DragOverlaySnapshot | null) => void): () => void;
}

function createDragBroadcast(): DragBroadcast | null {
  if (typeof BroadcastChannel === 'undefined') {
    return null;
  }
  try {
    const channel = new BroadcastChannel('tilde-mock-drag');
    const listeners = new Set<(state: DragOverlaySnapshot | null) => void>();
    channel.addEventListener('message', (event: MessageEvent) => {
      const data = event.data as { type?: string; state?: DragOverlaySnapshot | null } | null;
      if (data && data.type === 'drag') {
        listeners.forEach((listener) => listener(data.state ?? null));
      }
    });
    return {
      post(state) {
        channel.postMessage({ type: 'drag', state });
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
  } catch {
    return null;
  }
}

interface MockRuntime {
  store: MockStore;
  shellListeners: Set<(state: WorkspaceSnapshot) => void>;
  commandListeners: Set<(state: CommandBarSnapshot) => void>;
  broadcast: DragBroadcast | null;
  dragState: DragOverlaySnapshot | null;
  dragPaneId: string | null;
  emit: () => void;
  publishDrag: (next: DragOverlaySnapshot | null) => void;
  buildCommandSnapshot: () => CommandBarSnapshot;
  shellBridge: TildeShellBridge | null;
}

let sharedRuntime: MockRuntime | null = null;

function getMockRuntime(): MockRuntime {
  if (sharedRuntime) {
    return sharedRuntime;
  }
  const store = createInitialStore();
  const shellListeners = new Set<(state: WorkspaceSnapshot) => void>();
  const commandListeners = new Set<(state: CommandBarSnapshot) => void>();
  const broadcast = createDragBroadcast();

  const buildCommandSnapshot = (): CommandBarSnapshot => {
    const workspace = buildWorkspaceSnapshot(store);
    return {
      open: store.commandBarOpen,
      initialQuery: store.commandBarInitialQuery || undefined,
      commandsOnly: store.commandBarCommandsOnly,
      workspace,
      history: [...store.history],
      resolvedTheme: workspace.resolvedTheme,
    };
  };

  const emit = (): void => {
    const snapshot = buildWorkspaceSnapshot(store);
    shellListeners.forEach((listener) => {
      try {
        listener(snapshot);
      } catch (error) {
        console.error('[tilde mock] state listener failed', error);
      }
    });
    const commandSnapshot = buildCommandSnapshot();
    commandListeners.forEach((listener) => {
      try {
        listener(commandSnapshot);
      } catch (error) {
        console.error('[tilde mock] command listener failed', error);
      }
    });
  };

  subscribeSystemTheme(() => {
    if ((store.settings.theme ?? 'system') === 'system') {
      emit();
    }
  });

  const runtime: MockRuntime = {
    store,
    shellListeners,
    commandListeners,
    broadcast,
    dragState: null,
    dragPaneId: null,
    emit,
    publishDrag(next) {
      runtime.dragState = next;
      broadcast?.post(next);
    },
    buildCommandSnapshot,
    shellBridge: null,
  };

  sharedRuntime = runtime;
  return runtime;
}

export function createMockShellBridge(): TildeShellBridge {
  const runtime = getMockRuntime();
  if (runtime.shellBridge) {
    return runtime.shellBridge;
  }
  const { store, shellListeners: listeners, emit, publishDrag } = runtime;

  const pushToast = (
    message: string,
    tone: ToastSnapshot['tone'] = 'neutral',
    durationMs = 3600,
  ): ToastSnapshot => {
    const toast: ToastSnapshot = {
      id: nextId('toast'),
      message,
      tone,
      createdAt: Date.now(),
    };
    store.toasts = [...store.toasts.slice(-4), toast];
    if (durationMs > 0) {
      globalThis.setTimeout(() => {
        const prevLen = store.toasts.length;
        store.toasts = store.toasts.filter((entry) => entry.id !== toast.id);
        if (store.toasts.length !== prevLen) {
          emit();
        }
      }, durationMs);
    }
    return toast;
  };

  const runMockLoad = (pane: MockPaneState, durationMs = 550): void => {
    pane.isLoading = true;
    pane.loadingProgress = 0.28;
    emit();
    globalThis.setTimeout(() => {
      if (pane.isLoading) {
        pane.loadingProgress = 0.78;
        emit();
      }
    }, Math.round(durationMs * 0.4));
    globalThis.setTimeout(() => {
      pane.isLoading = false;
      pane.loadingProgress = undefined;
      emit();
    }, durationMs);
  };

  if (typeof window !== 'undefined') {
    // Advance mock active downloads smoothly so progress pill & bar animate live.
    window.setInterval(() => {
      let changed = false;
      for (const item of store.downloads) {
        if (item.state !== 'in_progress') {
          continue;
        }
        const step = Math.max(180_000, Math.round((item.speedBytesPerSec ?? 2_000_000) * 0.5));
        item.receivedBytes = Math.min(item.totalBytes, item.receivedBytes + step);
        if (item.totalBytes > 0 && item.receivedBytes >= item.totalBytes) {
          item.state = 'completed';
          item.completedAt = Date.now();
          item.speedBytesPerSec = undefined;
        }
        changed = true;
      }
      if (changed) {
        emit();
      }
    }, 500);

    window.addEventListener('resize', emit);
    window.addEventListener('focus', () => {
      store.windowFocused = true;
      emit();
    });
    window.addEventListener('blur', () => {
      store.windowFocused = false;
      emit();
    });
    window.addEventListener('keydown', (event) => {
      const mod = event.metaKey || event.ctrlKey;
      const key = event.key.toLowerCase();
      if (mod && !event.altKey && !event.shiftKey && key === 'k') {
        event.preventDefault();
        store.commandBarOpen = !store.commandBarOpen;
        store.commandBarInitialQuery = '';
        store.commandBarCommandsOnly = false;
        emit();
        return;
      }
      if (mod && !event.altKey && !event.shiftKey && key === 'l') {
        event.preventDefault();
        store.commandBarOpen = false;
        store.urlFocusCounter += 1;
        store.urlFocusRequestId = store.urlFocusCounter;
        emit();
        return;
      }
      if (mod && !event.altKey && !event.shiftKey && key === 'f') {
        event.preventDefault();
        const activeId = store.activePaneId;
        if (activeId) {
          store.findFocusCounter += 1;
          const existing =
            store.findInPage && store.findInPage.paneId === activeId ? store.findInPage : null;
          store.findInPage = {
            paneId: activeId,
            open: true,
            query: existing?.query ?? '',
            activeMatchOrdinal: existing?.activeMatchOrdinal ?? 0,
            totalMatches: existing?.totalMatches ?? 0,
            matchCase: existing?.matchCase ?? false,
            focusRequestId: store.findFocusCounter,
          };
          emit();
        }
        return;
      }
      if (mod && !event.altKey && (event.key === '=' || event.key === '+')) {
        event.preventDefault();
        const location = findPaneLocation(store, store.activePaneId);
        if (location) {
          location.pane.zoomLevel = clamp(
            Math.round((location.pane.zoomLevel + 0.1) * 100) / 100,
            0.5,
            2.5,
          );
          emit();
        }
        return;
      }
      if (mod && !event.altKey && event.key === '-') {
        event.preventDefault();
        const location = findPaneLocation(store, store.activePaneId);
        if (location) {
          location.pane.zoomLevel = clamp(
            Math.round((location.pane.zoomLevel - 0.1) * 100) / 100,
            0.5,
            2.5,
          );
          emit();
        }
        return;
      }
      if (mod && !event.altKey && event.key === '0') {
        event.preventDefault();
        const location = findPaneLocation(store, store.activePaneId);
        if (location && location.pane.zoomLevel !== 1) {
          location.pane.zoomLevel = 1;
          emit();
        }
        return;
      }
      if (mod && !event.shiftKey && event.key === '/') {
        event.preventDefault();
        if (event.altKey) {
          store.tabBarMode = store.tabBarMode === 'top' ? 'side' : 'top';
        } else {
          store.tabBarMode = store.tabBarMode === 'hidden' ? 'top' : 'hidden';
        }
        emit();
        return;
      }
      if (mod && event.shiftKey && !event.altKey && key === 'h') {
        event.preventDefault();
        store.paneHeaderAutoHide = !store.paneHeaderAutoHide;
        emit();
        return;
      }
      if (mod && event.shiftKey && !event.altKey && key === 'f') {
        event.preventDefault();
        const activeId = store.activePaneId;
        if (activeId) {
          if (store.floatingPanes.some((entry) => entry.pane.id === activeId)) {
            dockFloatingPaneInStore(store, activeId);
          } else {
            floatPaneInStore(store, activeId);
          }
          emit();
        }
        return;
      }
      if (mod && event.altKey && !event.shiftKey && key === 'i') {
        event.preventDefault();
        const activeId = store.activePaneId;
        if (activeId) {
          void bridge.toggleDevTools?.(activeId, 'companion-split');
        }
        return;
      }
      if (mod && !event.altKey && !event.shiftKey && key === ',') {
        event.preventDefault();
        if (store.settingsOpen) {
          void bridge.closeSettings?.();
        } else {
          void bridge.openSettings?.('general');
        }
        return;
      }
      if (mod && event.shiftKey && !event.altKey && event.key === 'Backspace') {
        event.preventDefault();
        void bridge.openSettings?.('privacy');
        return;
      }
      if (mod && event.shiftKey && !event.altKey && event.key === 'Enter') {
        event.preventDefault();
        void bridge.toggleZoomPane?.();
        return;
      }
      if (mod && event.shiftKey && !event.altKey && (event.key === '=' || event.key === '+')) {
        event.preventDefault();
        void bridge.equalizeSplits?.();
        return;
      }
      if (mod && event.altKey && !event.shiftKey && key === 'r') {
        event.preventDefault();
        void bridge.rotateSplit?.();
        return;
      }
      if (mod && event.shiftKey && !event.altKey && key === 'c') {
        event.preventDefault();
        if (store.activePaneId) {
          void bridge.copyPaneUrl?.(store.activePaneId);
        }
        return;
      }
      if (mod && !event.altKey && !event.shiftKey && key === 'p') {
        event.preventDefault();
        if (store.activePaneId) {
          void bridge.printPane?.(store.activePaneId);
        }
        return;
      }
      if (mod && event.altKey && !event.shiftKey && key === 'u') {
        event.preventDefault();
        if (store.activePaneId) {
          void bridge.viewPaneSource?.(store.activePaneId);
        }
        return;
      }
      const modalBlocking =
        store.commandBarOpen ||
        store.settingsOpen ||
        Boolean(store.pendingHttpAuth) ||
        Boolean(store.pendingExtensionInstall) ||
        Boolean(store.pendingWebAuthnAccountPrompt) ||
        Boolean(store.pendingWebAuthnHybridPrompt);
      if (!modalBlocking && event.ctrlKey && !event.metaKey && !event.altKey && (event.key === 'Tab' || event.code === 'Tab')) {
        event.preventDefault();
        void bridge.cycleTab?.(event.shiftKey ? -1 : 1);
        return;
      }
      if (!modalBlocking && mod && !event.altKey && !event.shiftKey && !event.ctrlKey) {
        const digitMatch = /^Digit([1-9])$/.exec(event.code) ?? /^([1-9])$/.exec(event.key);
        if (digitMatch) {
          event.preventDefault();
          void bridge.selectTabByIndex?.(Number(digitMatch[1]));
          return;
        }
      }
      if (!modalBlocking && mod && event.altKey && !event.shiftKey && !event.ctrlKey) {
        if (event.key === 'ArrowLeft' || event.code === 'ArrowLeft') {
          event.preventDefault();
          void bridge.focusPaneInDirection?.('left');
          return;
        }
        if (event.key === 'ArrowRight' || event.code === 'ArrowRight') {
          event.preventDefault();
          void bridge.focusPaneInDirection?.('right');
          return;
        }
        if (event.key === 'ArrowUp' || event.code === 'ArrowUp') {
          event.preventDefault();
          void bridge.focusPaneInDirection?.('up');
          return;
        }
        if (event.key === 'ArrowDown' || event.code === 'ArrowDown') {
          event.preventDefault();
          void bridge.focusPaneInDirection?.('down');
          return;
        }
      }
    });
  }

  const bridge: TildeShellBridge = {
    async getState() {
      return buildWorkspaceSnapshot(store);
    },

    onStateChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    async createTab(options) {
      const explicitUrl = options?.url?.trim();
      const tab = createTabState(
        explicitUrl || (store.settings.newPaneUrl !== 'about:blank' ? store.settings.newPaneUrl : undefined),
        store.settings.defaultZoomLevel,
      );
      store.tabs.push(tab);
      store.activeTabId = tab.id;
      store.activePaneId = collectPanes(tab.root)[0]?.id ?? '';
      store.zoomedPaneId = null;
      if (!explicitUrl) {
        store.urlFocusCounter += 1;
        store.urlFocusRequestId = store.urlFocusCounter;
      }
      emit();
    },

    async selectTab(tabId) {
      const tab = store.tabs.find((candidate) => candidate.id === tabId);
      if (!tab) {
        return;
      }
      if (store.activeTabId !== tab.id) {
        store.zoomedPaneId = null;
      }
      store.activeTabId = tab.id;
      const panes = collectPanes(tab.root);
      if (!panes.some((pane) => pane.id === store.activePaneId)) {
        store.activePaneId = pickMockNextActivePane(store, tab);
      } else {
        recordMockPaneFocus(tab, store.activePaneId);
      }
      emit();
    },

    async closeTab(tabId) {
      closeTabInternal(store, tabId);
      emit();
    },

    async toggleTabBar() {
      store.tabBarMode = store.tabBarMode === 'hidden' ? 'top' : 'hidden';
      emit();
    },

    async toggleTabBarOrientation() {
      store.tabBarMode = store.tabBarMode === 'top' ? 'side' : 'top';
      emit();
    },

    async setTabBarMode(mode) {
      store.tabBarMode = mode;
      emit();
    },

    async resizeSidebar(width) {
      store.sidebarWidth = clamp(Math.round(width), MIN_SIDEBAR, MAX_SIDEBAR);
      emit();
    },

    async focusPane(paneId) {
      const location = findPaneLocation(store, paneId);
      if (!location) {
        return;
      }
      if (location.floating) {
        store.zCounter += 1;
        location.floating.zIndex = store.zCounter;
      }
      store.activeTabId = location.tab.id;
      store.activePaneId = paneId;
      recordMockPaneFocus(location.tab, paneId);
      emit();
    },

    async navigatePane(paneId, input) {
      const location = findPaneLocation(store, paneId);
      if (!location) {
        return;
      }
      const { pane } = location;
      const parsed = normalizeAddressInputWithSettings(input, store.settings);
      pane.history = pane.history.slice(0, pane.historyIndex + 1);
      pane.history.push(parsed.url);
      pane.historyIndex = pane.history.length - 1;
      pane.url = parsed.url;
      pane.title = parsed.title;
      pane.securityState = classifySecurityState(parsed.url);
      pane.error = null;
      pane.isSleeping = false;
      pane.sleptAt = undefined;
      pane.translation = buildMockPaneTranslation(
        { ...pane, translation: null },
        store.settings,
        inferMockLanguageForUrl(parsed.url),
      );
      recordHistory(store, parsed.url, parsed.title);
      runMockLoad(pane, 550);
    },

    async reloadPane(paneId, _options) {
      const location = findPaneLocation(store, paneId);
      if (!location) {
        return;
      }
      const { pane } = location;
      pane.error = null;
      pane.isSleeping = false;
      pane.sleptAt = undefined;
      runMockLoad(pane, 550);
    },

    async goBack(paneId) {
      const location = findPaneLocation(store, paneId);
      if (!location || location.pane.historyIndex <= 0) {
        return;
      }
      const { pane } = location;
      pane.historyIndex -= 1;
      pane.url = pane.history[pane.historyIndex];
      pane.title = deriveTitleForUrl(pane.url);
      pane.securityState = classifySecurityState(pane.url);
      pane.error = null;
      pane.isSleeping = false;
      pane.sleptAt = undefined;
      runMockLoad(pane, 350);
    },

    async goForward(paneId) {
      const location = findPaneLocation(store, paneId);
      if (!location || location.pane.historyIndex >= location.pane.history.length - 1) {
        return;
      }
      const { pane } = location;
      pane.historyIndex += 1;
      pane.url = pane.history[pane.historyIndex];
      pane.title = deriveTitleForUrl(pane.url);
      pane.securityState = classifySecurityState(pane.url);
      pane.error = null;
      pane.isSleeping = false;
      pane.sleptAt = undefined;
      runMockLoad(pane, 350);
    },

    async splitPane(paneId, direction, url) {
      const location = findPaneLocation(store, paneId);
      if (!location) {
        return;
      }
      const { tab } = location;
      if (!tab.root) {
        return;
      }
      const explicitUrl = url?.trim();
      const targetUrl =
        explicitUrl ||
        (store.settings.newPaneUrl && store.settings.newPaneUrl !== 'about:blank'
          ? store.settings.newPaneUrl
          : 'https://tilde.example/new-pane');
      const normalized = normalizeAddressInput(targetUrl);
      const newPane = makePane(nextId('pane'), normalized.url, normalized.title, {
        zoomLevel: store.settings.defaultZoomLevel,
      });
      const isHorizontal = direction === 'left' || direction === 'right';
      const insertFirst = direction === 'left' || direction === 'top';
      tab.root = splitPaneInTree(
        tab.root,
        paneId,
        newPane,
        isHorizontal ? 'horizontal' : 'vertical',
        insertFirst,
      );
      store.activeTabId = tab.id;
      store.activePaneId = newPane.id;
      recordMockPaneFocus(tab, newPane.id);
      store.zoomedPaneId = null;
      if (!explicitUrl) {
        store.urlFocusCounter += 1;
        store.urlFocusRequestId = store.urlFocusCounter;
      }
      emit();
    },

    async closePane(paneId) {
      const location = findPaneLocation(store, paneId);
      if (!location) {
        return;
      }
      if (store.zoomedPaneId === paneId) {
        store.zoomedPaneId = null;
      }
      if (location.pane.isDevToolsForPaneId) {
        const inspected = findPaneLocation(store, location.pane.isDevToolsForPaneId);
        if (inspected) {
          inspected.pane.devToolsMode = null;
          if (inspected.pane.devToolsCompanionPaneId === paneId) {
            inspected.pane.devToolsCompanionPaneId = undefined;
          }
        }
      }
      if (location.floating) {
        store.floatingPanes = store.floatingPanes.filter((entry) => entry.pane.id !== paneId);
        for (const tabEntry of store.tabs) {
          if (tabEntry.paneFocusOrder) {
            tabEntry.paneFocusOrder = tabEntry.paneFocusOrder.filter((id) => id !== paneId);
          }
        }
        if (store.activePaneId === paneId) {
          const activeTab = getActiveTab(store);
          store.activePaneId =
            pickMockNextActivePane(store, activeTab) ||
            store.floatingPanes[store.floatingPanes.length - 1]?.pane.id ||
            '';
        }
        emit();
        return;
      }
      const { tab } = location;
      const nextRoot = tab.root ? removePaneFromTree(tab.root, paneId) : null;
      if (!nextRoot) {
        closeTabInternal(store, tab.id);
      } else {
        tab.root = nextRoot;
        if (tab.paneFocusOrder) {
          tab.paneFocusOrder = tab.paneFocusOrder.filter((id) => id !== paneId);
        }
        if (store.activePaneId === paneId) {
          store.activePaneId =
            pickMockNextActivePane(store, tab) ||
            store.floatingPanes[store.floatingPanes.length - 1]?.pane.id ||
            '';
        }
      }
      emit();
    },

    async resizeGutter(splitPath, deltaPx) {
      const geometry = computeGeometry(store);
      const tab = getActiveTab(store);
      const found = findSplitByPath(tab.root, splitPath, geometry.workspaceRect);
      if (!found || !tab.root) {
        return;
      }
      const count = found.node.children.length;
      const norm = normalizeMockWeights(found.node.weights, count);
      const available =
        found.node.direction === 'horizontal'
          ? Math.max(1, found.rect.width - (count - 1) * GUTTER_SIZE)
          : Math.max(1, found.rect.height - (count - 1) * GUTTER_SIZE);
      const { gutterIndex } = found;
      const leftWeight = norm[gutterIndex]!;
      const rightWeight = norm[gutterIndex + 1]!;
      const pairSum = leftWeight + rightWeight;
      const minExtent = found.node.direction === 'horizontal' ? 220 : 140;
      const minLeftWeight = Math.min(pairSum * 0.88, Math.max(pairSum * 0.12, minExtent / available));
      const maxLeftWeight = Math.max(minLeftWeight, pairSum - Math.max(pairSum * 0.12, minExtent / available));
      const nextLeft = clamp(leftWeight + deltaPx / available, minLeftWeight, maxLeftWeight);
      const nextRight = pairSum - nextLeft;
      const nextWeights = [...norm];
      nextWeights[gutterIndex] = nextLeft;
      nextWeights[gutterIndex + 1] = nextRight;
      tab.root = updateSplitWeights(tab.root, splitPath, nextWeights);
      emit();
    },

    async togglePaneHeaderAutoHide() {
      store.paneHeaderAutoHide = !store.paneHeaderAutoHide;
      store.settings.paneHeaderAutoHide = store.paneHeaderAutoHide;
      emit();
    },

    async setPaneHeaderAutoHide(enabled) {
      store.paneHeaderAutoHide = enabled;
      store.settings.paneHeaderAutoHide = enabled;
      emit();
    },

    async holdPaneHeader() {
      // The browser preview reveals the titlebar with CSS; nothing to hold.
    },

    async floatPane(paneId, rect) {
      floatPaneInStore(store, paneId, rect);
      emit();
    },

    async dockFloatingPane(paneId, targetPaneId, direction) {
      dockFloatingPaneInStore(store, paneId, targetPaneId, direction);
      emit();
    },

    async moveFloatingPane(paneId, x, y) {
      const floating = store.floatingPanes.find((entry) => entry.pane.id === paneId);
      if (!floating) {
        return;
      }
      const geometry = computeGeometry(store);
      floating.rect = clampFloatingRect(
        { ...floating.rect, x, y },
        geometry.windowSize,
      );
      store.zCounter += 1;
      floating.zIndex = store.zCounter;
      store.activePaneId = paneId;
      recordMockPaneFocus(getActiveTab(store), paneId);
      emit();
    },

    async resizeFloatingPane(paneId, rect) {
      const floating = store.floatingPanes.find((entry) => entry.pane.id === paneId);
      if (!floating) {
        return;
      }
      const geometry = computeGeometry(store);
      floating.rect = clampFloatingRect(rect, geometry.windowSize);
      store.zCounter += 1;
      floating.zIndex = store.zCounter;
      store.activePaneId = paneId;
      recordMockPaneFocus(getActiveTab(store), paneId);
      emit();
    },

    async focusFloatingPane(paneId) {
      const floating = store.floatingPanes.find((entry) => entry.pane.id === paneId);
      if (!floating) {
        return;
      }
      store.zCounter += 1;
      floating.zIndex = store.zCounter;
      store.activePaneId = paneId;
      store.activeTabId = floating.alwaysOnTop ? store.activeTabId : floating.tabId;
      recordMockPaneFocus(getActiveTab(store), paneId);
      emit();
    },

    async setFloatingPaneAlwaysOnTop(paneId, alwaysOnTop) {
      const floating = store.floatingPanes.find((entry) => entry.pane.id === paneId);
      if (!floating) {
        return;
      }
      floating.alwaysOnTop = alwaysOnTop;
      emit();
    },

    async openCommandBar(initialQuery) {
      store.commandBarOpen = true;
      store.commandBarInitialQuery = initialQuery ?? '';
      store.commandBarCommandsOnly = false;
      emit();
    },

    async closeCommandBar() {
      store.commandBarOpen = false;
      store.commandBarInitialQuery = '';
      store.commandBarCommandsOnly = false;
      emit();
    },

    async startPaneDrag(paneId, pointerX, pointerY) {
      runtime.dragPaneId = paneId;
      runtime.dragState = buildDragSnapshot(store, paneId, pointerX, pointerY, false, false);
      publishDrag(runtime.dragState);
    },

    async updatePaneDrag(pointerX, pointerY, shiftPressed, altPressed = false) {
      if (!runtime.dragState || !runtime.dragPaneId) {
        return;
      }
      runtime.dragState = buildDragSnapshot(
        store,
        runtime.dragPaneId,
        pointerX,
        pointerY,
        shiftPressed,
        altPressed,
      );
      publishDrag(runtime.dragState);
    },

    async endPaneDrag(commit) {
      const current = runtime.dragState;
      const draggedId = runtime.dragPaneId;
      runtime.dragState = null;
      runtime.dragPaneId = null;
      if (commit && current && draggedId) {
        applyMockDrop(store, draggedId, current.activeDrop);
      }
      publishDrag(null);
      emit();
    },

    async startLinkDrag(payload) {
      const url = payload.url?.trim() || payload.plainText?.trim() || '';
      runtime.dragPaneId = null;
      runtime.dragState = {
        active: true,
        dragKind: 'link',
        draggedPaneId: '',
        draggedTitle: payload.title?.trim() || (url ? deriveTitleForUrl(url) : 'External link'),
        draggedUrl: url,
        sourcePaneId: null,
        sourceRect: { x: 0, y: 0, width: 0, height: 0 },
        sourceReflowLabel: '',
        pointer: { x: payload.pointerX, y: payload.pointerY },
        hoveredPaneId: null,
        targets: [],
        activeDrop: null,
        shiftPressed: false,
        altPressed: payload.altPressed === true,
      };
      publishDrag(runtime.dragState);
    },

    async endLinkDrag(_commit, _payload) {
      runtime.dragPaneId = null;
      runtime.dragState = null;
      publishDrag(null);
    },

    async openFindInPage(paneId) {
      const targetId = paneId ?? store.activePaneId;
      if (!targetId) {
        return;
      }
      store.findFocusCounter += 1;
      const existing =
        store.findInPage && store.findInPage.paneId === targetId ? store.findInPage : null;
      store.findInPage = {
        paneId: targetId,
        open: true,
        query: existing?.query ?? '',
        activeMatchOrdinal: existing?.activeMatchOrdinal ?? 0,
        totalMatches: existing?.totalMatches ?? 0,
        matchCase: existing?.matchCase ?? false,
        focusRequestId: store.findFocusCounter,
      };
      emit();
    },

    async findInPage(paneId, query, options) {
      const location = findPaneLocation(store, paneId);
      const matchCase = options?.matchCase ?? store.findInPage?.matchCase ?? false;
      const totalMatches = location
        ? countMockFindMatches(location.pane, query, matchCase)
        : 0;
      const prev =
        store.findInPage && store.findInPage.paneId === paneId ? store.findInPage : null;
      let activeMatchOrdinal = 0;
      if (totalMatches > 0) {
        if (options?.findNext && prev && prev.query === query && prev.totalMatches === totalMatches) {
          const delta = options.forward === false ? -1 : 1;
          activeMatchOrdinal =
            ((prev.activeMatchOrdinal - 1 + delta + totalMatches) % totalMatches) + 1;
        } else {
          activeMatchOrdinal = 1;
        }
      }
      store.findInPage = {
        paneId,
        open: true,
        query,
        activeMatchOrdinal,
        totalMatches,
        matchCase,
        focusRequestId: prev?.focusRequestId,
      };
      emit();
    },

    async stopFindInPage(paneId) {
      if (store.findInPage && (!paneId || store.findInPage.paneId === paneId)) {
        store.findInPage = null;
        emit();
      }
    },

    async queryUrlSuggestions(query, paneId) {
      return buildMockUrlSuggestions(store, query, paneId ?? store.activePaneId);
    },

    async toggleBookmark(paneId) {
      const location = findPaneLocation(store, paneId);
      if (!location || !location.pane.url || location.pane.url === 'about:blank') {
        return;
      }
      const { pane } = location;
      const existingIndex = store.bookmarks.findIndex((entry) => entry.url === pane.url);
      if (existingIndex !== -1) {
        store.bookmarks.splice(existingIndex, 1);
      } else {
        store.bookmarks.unshift({
          id: nextId('bm'),
          url: pane.url,
          title: displayTitle(pane),
          createdAt: Date.now(),
        });
      }
      emit();
    },

    async setPaneZoom(paneId, zoomLevel) {
      const location = findPaneLocation(store, paneId);
      if (!location) {
        return;
      }
      location.pane.zoomLevel = clamp(Math.round(zoomLevel * 100) / 100, 0.5, 2.5);
      emit();
    },

    async resetPaneZoom(paneId) {
      const location = findPaneLocation(store, paneId);
      if (!location) {
        return;
      }
      location.pane.zoomLevel = 1;
      emit();
    },

    async togglePaneMute(paneId) {
      const location = findPaneLocation(store, paneId);
      if (!location) {
        return;
      }
      location.pane.isMuted = !location.pane.isMuted;
      emit();
    },

    async toggleTabMute(tabId) {
      const tab = store.tabs.find((candidate) => candidate.id === tabId);
      if (!tab) {
        return;
      }
      const tabPanes = [
        ...collectPanes(tab.root),
        ...store.floatingPanes
          .filter((entry) => entry.tabId === tab.id)
          .map((entry) => entry.pane),
      ];
      const targets = tabPanes.filter((pane) => pane.isAudible || pane.isMuted);
      const nextMuted = !targets.every((pane) => pane.isMuted);
      for (const pane of targets.length > 0 ? targets : tabPanes) {
        pane.isMuted = nextMuted;
      }
      emit();
    },

    async pauseDownload(downloadId) {
      const item = store.downloads.find((entry) => entry.id === downloadId);
      if (!item || item.state !== 'in_progress') {
        return;
      }
      item.state = 'paused';
      item.speedBytesPerSec = undefined;
      emit();
    },

    async resumeDownload(downloadId) {
      const item = store.downloads.find((entry) => entry.id === downloadId);
      if (!item || item.state !== 'paused') {
        return;
      }
      item.state = 'in_progress';
      item.speedBytesPerSec = 2_450_000;
      emit();
    },

    async cancelDownload(downloadId) {
      const item = store.downloads.find((entry) => entry.id === downloadId);
      if (!item) {
        return;
      }
      item.state = 'cancelled';
      item.speedBytesPerSec = undefined;
      emit();
    },

    async openDownload(downloadId) {
      const item = store.downloads.find((entry) => entry.id === downloadId);
      if (item) {
        console.info('[tilde mock] open download:', item.filename);
      }
    },

    async revealDownload(downloadId) {
      const item = store.downloads.find((entry) => entry.id === downloadId);
      if (item) {
        console.info('[tilde mock] reveal in Finder:', item.savePath ?? item.filename);
      }
    },

    async clearCompletedDownloads() {
      store.downloads = store.downloads.filter(
        (item) => item.state === 'in_progress' || item.state === 'paused',
      );
      emit();
    },

    async removeDownload(downloadId) {
      store.downloads = store.downloads.filter((item) => item.id !== downloadId);
      emit();
    },

    async reorderTab(tabId, beforeTabId) {
      const fromIndex = store.tabs.findIndex((tab) => tab.id === tabId);
      if (fromIndex === -1) {
        return;
      }
      const moved = store.tabs[fromIndex];
      if (beforeTabId && beforeTabId !== tabId) {
        const target = store.tabs.find((tab) => tab.id === beforeTabId);
        if (!target || Boolean(target.pinned) !== Boolean(moved.pinned)) {
          return;
        }
      }
      store.tabs.splice(fromIndex, 1);
      if (beforeTabId) {
        const targetIndex = store.tabs.findIndex((tab) => tab.id === beforeTabId);
        if (targetIndex !== -1) {
          store.tabs.splice(targetIndex, 0, moved);
          emit();
          return;
        }
      } else if (moved.pinned) {
        const pinnedCount = store.tabs.filter((tab) => tab.pinned).length;
        store.tabs.splice(pinnedCount, 0, moved);
        emit();
        return;
      }
      store.tabs.push(moved);
      emit();
    },

    async listExtensions() {
      return store.extensions.map((ext) => ({
        ...ext,
        badge: ext.badge ? { ...ext.badge } : undefined,
      }));
    },

    async installUnpackedExtension(directoryPath) {
      store.unpackedCounter += 1;
      const samples = [
        { name: 'Page Outline', label: 'PO', bg: '#7c3aed', desc: 'Inspect heading hierarchy & landmarks.' },
        { name: 'JSON Formatter', label: '{}', bg: '#059669', desc: 'Pretty-print JSON responses inline.' },
        { name: 'Local Inspector', label: 'LI', bg: '#d97706', desc: 'Unpacked development extension.' },
      ];
      const sample = samples[(store.unpackedCounter - 1) % samples.length];
      const folderName = directoryPath?.trim().split(/[\\/]/).filter(Boolean).pop();
      const name = folderName || sample.name;
      const created: ExtensionItemSnapshot = {
        id: nextId('ext-unpacked'),
        name,
        version: `0.${store.unpackedCounter}.0`,
        description: directoryPath?.trim()
          ? `Unpacked from ${directoryPath.trim()}`
          : sample.desc,
        enabled: true,
        pinned: true,
        iconUrl: makeMockExtensionIcon(sample.bg, '#ffffff', sample.label),
        actionTitle: name,
        hasPopup: true,
        hasOptionsPage: true,
        path: directoryPath?.trim() || `/Users/demo/extensions/${name.toLowerCase().replace(/\s+/g, '-')}`,
      };
      store.extensions.unshift(created);
      emit();
      return { ...created };
    },

    async setExtensionEnabled(extensionId, enabled) {
      const ext = store.extensions.find((candidate) => candidate.id === extensionId);
      if (!ext) {
        return;
      }
      ext.enabled = enabled;
      emit();
    },

    async setExtensionPinned(extensionId, pinned) {
      const ext = store.extensions.find((candidate) => candidate.id === extensionId);
      if (!ext) {
        return;
      }
      ext.pinned = pinned;
      emit();
    },

    async reloadExtension(extensionId) {
      const ext = store.extensions.find((candidate) => candidate.id === extensionId);
      if (!ext) {
        return;
      }
      console.info('[tilde mock] reloaded extension:', ext.name);
      emit();
    },

    async openExtensionOptions(extensionId) {
      const ext = store.extensions.find((candidate) => candidate.id === extensionId);
      if (!ext) {
        return;
      }
      const optionsUrl = `chrome-extension://${ext.id}/options.html`;
      console.info('[tilde mock] open extension options:', ext.name, optionsUrl);
      const activeTab = getActiveTab(store);
      const tiled = collectPanes(activeTab.root);
      const targetId = tiled.some((pane) => pane.id === store.activePaneId)
        ? store.activePaneId
        : tiled[0]?.id;
      if (targetId && activeTab.root) {
        const pane = makePane(nextId('pane'), optionsUrl, `${ext.name} — Options`);
        activeTab.root = splitPaneInTree(activeTab.root, targetId, pane, 'horizontal', false);
        store.activePaneId = pane.id;
        recordMockPaneFocus(activeTab, pane.id);
        emit();
      }
    },

    async removeExtension(extensionId) {
      const prevLength = store.extensions.length;
      store.extensions = store.extensions.filter((candidate) => candidate.id !== extensionId);
      if (store.extensions.length !== prevLength) {
        emit();
      }
    },

    async openExtensionPopup(extensionId, anchorRect) {
      const ext = store.extensions.find((candidate) => candidate.id === extensionId);
      if (!ext || !ext.enabled) {
        return;
      }
      console.info('[tilde mock] open extension popup:', ext.name, anchorRect ?? null);
    },

    async installExtensionFromWebStore(
      input: string,
      options?: { paneId?: string; source?: WebStoreInstallSource },
    ): Promise<WebStoreInstallResult> {
      const extensionId = extractChromeWebStoreIdFromInput(input);
      if (!extensionId) {
        return {
          ok: false,
          error: 'Enter a valid Chrome Web Store URL or 32-character extension ID.',
        };
      }
      if (store.extensions.some((ext) => ext.id.toLowerCase() === extensionId)) {
        if (options?.source === 'pane-header') {
          pushToast('Extension is already installed', 'neutral');
          emit();
        }
        return {
          ok: false,
          error: 'This extension is already installed.',
        };
      }

      for (const timer of store.pendingExtensionInstallTimers) {
        globalThis.clearTimeout(timer);
      }
      store.pendingExtensionInstallTimers = [];
      if (store.pendingExtensionConfirmResolve) {
        const prevResolve = store.pendingExtensionConfirmResolve;
        store.pendingExtensionConfirmResolve = null;
        prevResolve({ ok: false, cancelled: true });
      }

      const catalog = buildMockWebStoreCatalogEntry(extensionId, input);
      const activeProfile =
        store.profiles.find((entry) => entry.id === store.activeProfileId) ?? store.profiles[0];
      const requestId = nextId('cws-install');
      const totalBytes = 2_480_000;

      store.pendingExtensionInstall = {
        requestId,
        extensionId,
        source: options?.source ?? 'extensions-manager',
        stage: 'fetching',
        name: catalog.name,
        version: catalog.version,
        description: catalog.description,
        iconDataUrl: catalog.iconDataUrl,
        profileName: activeProfile?.name ?? 'Personal',
        permissions: [],
        hostPermissions: [],
        downloadedBytes: 0,
        totalBytes,
        percent: 0,
        errorMessage: null,
        paneId: options?.paneId ?? null,
      };
      emit();

      const fetchTicks: Array<{ delayMs: number; percent: number }> = [
        { delayMs: 220, percent: 38 },
        { delayMs: 440, percent: 76 },
      ];
      for (const tick of fetchTicks) {
        const t = globalThis.setTimeout(() => {
          const current = store.pendingExtensionInstall;
          if (!current || current.requestId !== requestId || current.stage !== 'fetching') {
            return;
          }
          store.pendingExtensionInstall = {
            ...current,
            downloadedBytes: Math.round((totalBytes * tick.percent) / 100),
            percent: tick.percent,
          };
          emit();
        }, tick.delayMs);
        store.pendingExtensionInstallTimers.push(t);
      }

      const confirmTimer = globalThis.setTimeout(() => {
        const current = store.pendingExtensionInstall;
        if (!current || current.requestId !== requestId) {
          return;
        }
        store.pendingExtensionInstall = {
          ...current,
          stage: 'confirm',
          permissions: catalog.permissions.map((perm) => ({ ...perm })),
          hostPermissions: [...catalog.hostPermissions],
          downloadedBytes: totalBytes,
          percent: 100,
        };
        emit();
      }, 680);
      store.pendingExtensionInstallTimers.push(confirmTimer);

      return { ok: true };
    },

    async confirmWebStoreInstall(requestId: string): Promise<WebStoreInstallResult> {
      const prompt = store.pendingExtensionInstall;
      if (!prompt || prompt.requestId !== requestId) {
        return { ok: false, error: 'Extension install prompt is no longer active.' };
      }

      for (const timer of store.pendingExtensionInstallTimers) {
        globalThis.clearTimeout(timer);
      }
      store.pendingExtensionInstallTimers = [];

      const totalBytes = prompt.totalBytes ?? 2_480_000;
      store.pendingExtensionInstall = {
        ...prompt,
        stage: 'installing',
        downloadedBytes: Math.round(totalBytes * 0.25),
        totalBytes,
        percent: 25,
      };
      emit();

      return new Promise<WebStoreInstallResult>((resolve) => {
        store.pendingExtensionConfirmResolve = resolve;

        const midTimer = globalThis.setTimeout(() => {
          const current = store.pendingExtensionInstall;
          if (!current || current.requestId !== requestId || current.stage !== 'installing') {
            return;
          }
          store.pendingExtensionInstall = {
            ...current,
            downloadedBytes: Math.round(totalBytes * 0.78),
            percent: 78,
          };
          emit();
        }, 220);
        store.pendingExtensionInstallTimers.push(midTimer);

        const finishTimer = globalThis.setTimeout(() => {
          const current = store.pendingExtensionInstall;
          if (!current || current.requestId !== requestId) {
            return;
          }
          const created: ExtensionItemSnapshot = {
            id: current.extensionId,
            name: current.name,
            version: current.version || '1.0.0',
            description: current.description,
            enabled: true,
            pinned: true,
            loaded: true,
            iconUrl: current.iconDataUrl ?? undefined,
            iconDataUrl: current.iconDataUrl ?? undefined,
            actionTitle: current.name,
            hasPopup: true,
            hasOptionsPage: true,
            source: 'crx',
          };
          store.extensions.unshift(created);
          store.pendingExtensionInstall = null;
          store.pendingExtensionInstallTimers = [];
          store.pendingExtensionConfirmResolve = null;
          pushToast(`Installed “${created.name}”`, 'success');
          emit();
          resolve({ ok: true, extension: { ...created } });
        }, 520);
        store.pendingExtensionInstallTimers.push(finishTimer);
      });
    },

    async cancelWebStoreInstall(requestId: string): Promise<boolean> {
      const prompt = store.pendingExtensionInstall;
      if (!prompt || (requestId && prompt.requestId !== requestId)) {
        return false;
      }
      for (const timer of store.pendingExtensionInstallTimers) {
        globalThis.clearTimeout(timer);
      }
      store.pendingExtensionInstallTimers = [];
      const pendingResolve = store.pendingExtensionConfirmResolve;
      store.pendingExtensionConfirmResolve = null;
      store.pendingExtensionInstall = null;
      pushToast('Extension installation cancelled', 'neutral');
      emit();
      pendingResolve?.({ ok: false, cancelled: true });
      return true;
    },

    async openDevTools(paneId, mode = 'companion-split') {
      const location = findPaneLocation(store, paneId);
      if (!location) {
        return;
      }
      const { tab, pane } = location;
      // Close any existing companion pane if switching mode.
      if (pane.devToolsCompanionPaneId) {
        const existingLoc = findPaneLocation(store, pane.devToolsCompanionPaneId);
        if (existingLoc && pane.devToolsMode === mode) {
          store.activePaneId = existingLoc.pane.id;
          recordMockPaneFocus(existingLoc.tab, existingLoc.pane.id);
          emit();
          return;
        }
        if (existingLoc) {
          await bridge.closePane(pane.devToolsCompanionPaneId);
        }
      }
      if (mode === 'companion-split' && !location.floating && tab.root) {
        const devPane = makePane(
          nextId('pane-devtools'),
          `devtools://inspect/${pane.id}`,
          `DevTools — ${displayTitle(pane)}`,
        );
        devPane.isDevToolsForPaneId = pane.id;
        tab.root = splitPaneInTree(tab.root, pane.id, devPane, 'horizontal', false);
        pane.devToolsMode = 'companion-split';
        pane.devToolsCompanionPaneId = devPane.id;
        store.activeTabId = tab.id;
        store.activePaneId = devPane.id;
        recordMockPaneFocus(tab, devPane.id);
        emit();
        return;
      }
      const devPane = makePane(
        nextId('pane-devtools'),
        `devtools://detached/${pane.id}`,
        `DevTools (Detached) — ${displayTitle(pane)}`,
      );
      devPane.isDevToolsForPaneId = pane.id;
      const geometry = computeGeometry(store);
      store.zCounter += 1;
      store.floatingPanes.push({
        pane: devPane,
        tabId: tab.id,
        rect: defaultFloatingRect(store, geometry),
        zIndex: store.zCounter,
        alwaysOnTop: true,
      });
      pane.devToolsMode = 'detached';
      pane.devToolsCompanionPaneId = devPane.id;
      store.activePaneId = devPane.id;
      recordMockPaneFocus(tab, devPane.id);
      emit();
    },

    async toggleDevTools(paneId, mode = 'companion-split') {
      const location = findPaneLocation(store, paneId);
      if (!location) {
        return;
      }
      if (location.pane.devToolsMode === mode) {
        await bridge.closeDevTools?.(paneId);
        return;
      }
      await bridge.openDevTools?.(paneId, mode);
    },

    async closeDevTools(paneId) {
      const location = findPaneLocation(store, paneId);
      if (!location) {
        return;
      }
      const { pane } = location;
      const companionId = pane.devToolsCompanionPaneId;
      pane.devToolsMode = null;
      pane.devToolsCompanionPaneId = undefined;
      if (companionId && findPaneLocation(store, companionId)) {
        await bridge.closePane(companionId);
        return;
      }
      emit();
    },

    async getSettings() {
      return cloneSettings(store.settings);
    },

    async updateSettings(patch: TildeSettingsPatch) {
      const next: TildeSettings = {
        ...store.settings,
        ...patch,
        memorySaverNeverSleepHosts:
          patch.memorySaverNeverSleepHosts !== undefined
            ? Array.from(
                new Set(
                  patch.memorySaverNeverSleepHosts
                    .map((host) => host.trim().toLowerCase())
                    .filter(Boolean),
                ),
              )
            : [...store.settings.memorySaverNeverSleepHosts],
      };
      if (patch.defaultZoomLevel !== undefined) {
        next.defaultZoomLevel = clamp(Math.round(patch.defaultZoomLevel * 100) / 100, 0.5, 2.5);
      }
      if (patch.memorySaverIdleMinutes !== undefined) {
        next.memorySaverIdleMinutes = clamp(Math.round(patch.memorySaverIdleMinutes), 1, 1440);
      }
      if (patch.theme !== undefined) {
        next.theme =
          patch.theme === 'light' || patch.theme === 'dark' || patch.theme === 'system'
            ? patch.theme
            : 'system';
      }
      if (patch.autoCheckUpdates !== undefined) {
        next.autoCheckUpdates = Boolean(patch.autoCheckUpdates);
      }
      if (patch.passwordManagerEnabled !== undefined) {
        next.passwordManagerEnabled = Boolean(patch.passwordManagerEnabled);
      }
      if (patch.passwordManagerAutoOfferSave !== undefined) {
        next.passwordManagerAutoOfferSave = Boolean(patch.passwordManagerAutoOfferSave);
      }
      if (patch.passwordManagerRequireTouchId !== undefined) {
        next.passwordManagerRequireTouchId = Boolean(patch.passwordManagerRequireTouchId);
      }
      if (patch.translationPreferredLanguage !== undefined) {
        next.translationPreferredLanguage = normalizePreferredLanguageTag(
          patch.translationPreferredLanguage,
          DEFAULT_TRANSLATION_LANGUAGE,
        );
      }
      if (patch.translationDefaultMode !== undefined) {
        next.translationDefaultMode =
          patch.translationDefaultMode === 'bilingual' ? 'bilingual' : 'replace';
      }
      if (patch.translationNeverTranslateSites !== undefined) {
        next.translationNeverTranslateSites = Array.from(
          new Set(
            patch.translationNeverTranslateSites
              .map((site) => {
                const trimmed = site.trim().toLowerCase().replace(/\.$/, '');
                if (!trimmed) return '';
                const parsed = safeParseUrl(
                  /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`,
                );
                return parsed?.hostname?.toLowerCase().replace(/\.$/, '') ?? trimmed;
              })
              .filter(Boolean),
          ),
        );
      }
      if (patch.translationNeverTranslateLanguages !== undefined) {
        next.translationNeverTranslateLanguages = Array.from(
          new Set(
            patch.translationNeverTranslateLanguages
              .map((code) => normalizeLanguageBaseTag(code))
              .filter((code): code is string => Boolean(code)),
          ),
        );
      }
      store.settings = next;
      syncMockPaneTranslationFlags(store);
      if (patch.paneHeaderAutoHide !== undefined) {
        store.paneHeaderAutoHide = next.paneHeaderAutoHide;
      }
      if (patch.defaultTabBarMode !== undefined) {
        store.tabBarMode = next.defaultTabBarMode;
      }
      if (patch.reducedMotion !== undefined && typeof document !== 'undefined') {
        document.documentElement.dataset.reducedMotion = next.reducedMotion ? 'true' : 'false';
      }
      emit();
      return cloneSettings(store.settings);
    },

    async resetSettings() {
      store.settings = createDefaultSettings();
      syncMockPaneTranslationFlags(store);
      store.paneHeaderAutoHide = store.settings.paneHeaderAutoHide;
      store.tabBarMode = store.settings.defaultTabBarMode;
      if (typeof document !== 'undefined') {
        document.documentElement.dataset.reducedMotion = store.settings.reducedMotion
          ? 'true'
          : 'false';
      }
      pushToast('Settings reset to defaults', 'neutral');
      emit();
      return cloneSettings(store.settings);
    },

    async openSettings(section?: string) {
      store.settingsOpen = true;
      if (section && section.trim()) {
        store.settingsSection = section.trim();
      } else if (!store.settingsSection) {
        store.settingsSection = 'general';
      }
      store.commandBarOpen = false;
      store.topPopover = { kind: 'none' };
      emit();
    },

    async closeSettings() {
      store.settingsOpen = false;
      emit();
    },

    async pickDownloadDirectory() {
      const candidates = [
        '/Users/demo/Downloads',
        '/Users/demo/Desktop',
        '/Users/demo/Documents/Tilde Downloads',
      ];
      const currentIndex = candidates.indexOf(store.settings.downloadDir);
      const chosen = candidates[(currentIndex + 1) % candidates.length];
      store.settings.downloadDir = chosen;
      emit();
      return chosen;
    },

    async clearBrowsingData(req: ClearBrowsingDataRequest): Promise<ClearBrowsingDataResult> {
      const hostFilter = req.host?.trim().toLowerCase() || null;
      let clearedHistoryCount = 0;
      let clearedDownloadsCount = 0;
      const clearedOrigins = new Set<string>();

      if (req.categories.history) {
        const kept: CommandHistoryEntry[] = [];
        for (const entry of store.history) {
          const matches = !hostFilter || hostMatchesFilter(entry.url, hostFilter);
          if (matches) {
            clearedHistoryCount += 1;
            const origin = normalizeOrigin(entry.url);
            if (origin) {
              clearedOrigins.add(origin);
            }
          } else {
            kept.push(entry);
          }
        }
        store.history = kept;
      }

      if (req.categories.cookiesAndSiteData) {
        for (const origin of Object.keys(store.siteCookieCounts)) {
          if (!hostFilter || hostMatchesFilter(origin, hostFilter)) {
            store.siteCookieCounts[origin] = 0;
            clearedOrigins.add(origin);
          }
        }
        for (const pane of allStorePanes(store)) {
          const origin = normalizeOrigin(pane.url);
          if (
            origin &&
            (origin.startsWith('http://') || origin.startsWith('https://')) &&
            (!hostFilter || hostMatchesFilter(origin, hostFilter))
          ) {
            store.siteCookieCounts[origin] = 0;
            clearedOrigins.add(origin);
          }
        }
      }

      if (req.categories.cache) {
        for (const origin of Object.keys(store.siteCookieCounts)) {
          if (!hostFilter || hostMatchesFilter(origin, hostFilter)) {
            clearedOrigins.add(origin);
          }
        }
        for (const pane of allStorePanes(store)) {
          const origin = normalizeOrigin(pane.url);
          if (
            origin &&
            (origin.startsWith('http://') || origin.startsWith('https://')) &&
            (!hostFilter || hostMatchesFilter(origin, hostFilter))
          ) {
            clearedOrigins.add(origin);
          }
        }
      }

      if (req.categories.downloads) {
        const kept: DownloadItemSnapshot[] = [];
        for (const item of store.downloads) {
          const isRemovable =
            item.state !== 'in_progress' && item.state !== 'paused';
          const matches = !hostFilter || hostMatchesFilter(item.url, hostFilter);
          if (isRemovable && matches) {
            clearedDownloadsCount += 1;
          } else {
            kept.push(item);
          }
        }
        store.downloads = kept;
      }

      if (req.categories.permissions) {
        const kept: SitePermissionEntry[] = [];
        for (const entry of store.sitePermissions) {
          const matches = !hostFilter || hostMatchesFilter(entry.origin, hostFilter);
          if (matches) {
            clearedOrigins.add(entry.origin);
          } else {
            kept.push(entry);
          }
        }
        store.sitePermissions = kept;
      }

      pushToast(
        hostFilter ? `Cleared browsing data for ${hostFilter}` : 'Cleared browsing data',
        'success',
      );
      emit();
      return {
        ok: true,
        clearedHistoryCount,
        clearedDownloadsCount,
        clearedOrigins: Array.from(clearedOrigins),
      };
    },

    async clearSiteData(
      originOrUrl: string,
      reloadPaneId?: string,
    ): Promise<ClearBrowsingDataResult> {
      const origin = normalizeOrigin(originOrUrl);
      const host = safeHostname(origin || originOrUrl) || originOrUrl.trim();
      if (origin) {
        store.siteCookieCounts[origin] = 0;
      }
      for (const existingOrigin of Object.keys(store.siteCookieCounts)) {
        if (host && hostMatchesFilter(existingOrigin, host)) {
          store.siteCookieCounts[existingOrigin] = 0;
        }
      }
      pushToast(
        host ? `Cleared site data for ${host}` : 'Cleared site data',
        'success',
      );
      if (reloadPaneId) {
        await bridge.reloadPane(reloadPaneId);
      } else {
        emit();
      }
      return {
        ok: true,
        clearedHistoryCount: 0,
        clearedDownloadsCount: 0,
        clearedOrigins: origin ? [origin] : [],
      };
    },

    async getSiteInfo(paneId: string): Promise<SiteInfoSnapshot | null> {
      const location = findPaneLocation(store, paneId);
      if (!location) {
        return null;
      }
      return buildSiteInfoForPane(store, location.pane);
    },

    async listSitePermissions(): Promise<SitePermissionEntry[]> {
      return store.sitePermissions
        .map((entry) => ({ ...entry }))
        .sort((a, b) => a.origin.localeCompare(b.origin) || a.permission.localeCompare(b.permission));
    },

    async setSitePermission(
      origin: string,
      permission: SitePermissionKind,
      decision: PermissionDecision,
    ) {
      const normalized = normalizeOrigin(origin);
      if (!normalized) {
        return;
      }
      const index = store.sitePermissions.findIndex(
        (entry) => entry.origin === normalized && entry.permission === permission,
      );
      if (decision === 'ask') {
        if (index !== -1) {
          store.sitePermissions.splice(index, 1);
        }
      } else if (index !== -1) {
        store.sitePermissions[index] = {
          origin: normalized,
          permission,
          decision,
          updatedAt: Date.now(),
        };
      } else {
        store.sitePermissions.push({
          origin: normalized,
          permission,
          decision,
          updatedAt: Date.now(),
        });
      }
      emit();
    },

    async clearSitePermissions(origin?: string) {
      if (origin && origin.trim()) {
        const normalized = normalizeOrigin(origin);
        const host = safeHostname(normalized || origin);
        store.sitePermissions = store.sitePermissions.filter(
          (entry) =>
            entry.origin !== normalized &&
            !(host && hostMatchesFilter(entry.origin, host)),
        );
        pushToast(`Cleared permissions for ${host || normalized}`, 'neutral');
      } else {
        store.sitePermissions = [];
        pushToast('Cleared all site permissions', 'neutral');
      }
      emit();
    },

    async respondPermissionPrompt(
      promptId: string,
      decision: PermissionDecision,
      remember: boolean,
    ) {
      const prompt = store.pendingPermission;
      if (!prompt || prompt.id !== promptId) {
        return;
      }
      store.pendingPermission = null;
      if (remember && (decision === 'allow' || decision === 'deny')) {
        await bridge.setSitePermission?.(prompt.origin, prompt.permission, decision);
        return;
      }
      emit();
    },

    async retryPane(paneId: string) {
      const location = findPaneLocation(store, paneId);
      if (!location) {
        return;
      }
      const { pane } = location;
      pane.error = null;
      pane.isSleeping = false;
      pane.sleptAt = undefined;
      pane.securityState = classifySecurityState(pane.url);
      runMockLoad(pane, 480);
    },

    async printPane(paneId: string) {
      const location = findPaneLocation(store, paneId);
      if (!location) {
        return;
      }
      console.info('[tilde mock] print pane:', location.pane.url);
      pushToast(`Opened print dialog for “${displayTitle(location.pane)}”`, 'neutral');
      emit();
    },

    async viewPaneSource(paneId: string) {
      const location = findPaneLocation(store, paneId);
      if (!location) {
        return;
      }
      const { tab, pane } = location;
      const sourceUrl = pane.url.startsWith('view-source:')
        ? pane.url
        : `view-source:${pane.url}`;
      const sourcePane = makePane(
        nextId('pane'),
        sourceUrl,
        `Source — ${displayTitle(pane)}`,
        { securityState: 'internal', zoomLevel: store.settings.defaultZoomLevel },
      );
      if (!location.floating && tab.root) {
        tab.root = splitPaneInTree(tab.root, pane.id, sourcePane, 'horizontal', false);
        store.activeTabId = tab.id;
        store.activePaneId = sourcePane.id;
        recordMockPaneFocus(tab, sourcePane.id);
        store.zoomedPaneId = null;
      } else {
        const newTab: MockTabState = {
          id: nextId('tab'),
          title: sourcePane.title,
          pinned: false,
          root: { kind: 'pane', pane: sourcePane },
          paneFocusOrder: [sourcePane.id],
        };
        store.tabs.push(newTab);
        store.activeTabId = newTab.id;
        store.activePaneId = sourcePane.id;
        store.zoomedPaneId = null;
      }
      emit();
    },

    async copyPaneUrl(paneId: string) {
      const location = findPaneLocation(store, paneId);
      if (!location) {
        return;
      }
      const url = location.pane.url;
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url).catch(() => {});
      }
      pushToast('Link copied to clipboard', 'success');
      emit();
    },

    async respondHttpAuth(
      promptId: string,
      _username: string,
      _password: string,
      cancelled = false,
    ) {
      const prompt = store.pendingHttpAuth;
      if (!prompt || prompt.id !== promptId) {
        return;
      }
      store.pendingHttpAuth = null;
      pushToast(
        cancelled ? 'Authentication cancelled' : `Signed in to ${prompt.host}`,
        cancelled ? 'neutral' : 'success',
      );
      emit();
    },

    async dismissToast(toastId: string) {
      const prevLen = store.toasts.length;
      store.toasts = store.toasts.filter((toast) => toast.id !== toastId);
      if (store.toasts.length !== prevLen) {
        emit();
      }
    },

    async toggleZoomPane(paneId?: string) {
      const targetId = paneId ?? store.activePaneId;
      if (store.zoomedPaneId && (!paneId || store.zoomedPaneId === targetId)) {
        store.zoomedPaneId = null;
        emit();
        return;
      }
      if (!targetId) {
        return;
      }
      const location = findPaneLocation(store, targetId);
      if (!location || location.floating) {
        return;
      }
      store.activeTabId = location.tab.id;
      store.activePaneId = targetId;
      recordMockPaneFocus(location.tab, targetId);
      store.zoomedPaneId = targetId;
      emit();
    },

    async equalizeSplits() {
      const tab = getActiveTab(store);
      if (!tab.root) {
        return;
      }
      tab.root = equalizeSplitTree(tab.root);
      store.zoomedPaneId = null;
      emit();
    },

    async rotateSplit(paneId?: string) {
      const tab = getActiveTab(store);
      if (!tab.root || tab.root.kind !== 'split') {
        return;
      }
      const targetId = paneId ?? store.activePaneId;
      const result = targetId
        ? rotateParentSplitInTree(tab.root, targetId)
        : { node: tab.root, rotated: false };
      if (result.rotated) {
        tab.root = result.node;
      } else {
        tab.root = {
          ...tab.root,
          direction: tab.root.direction === 'horizontal' ? 'vertical' : 'horizontal',
        };
      }
      store.zoomedPaneId = null;
      emit();
    },

    async swapPane(direction: SwapDirection, paneId?: string) {
      const targetId = paneId ?? store.activePaneId;
      if (!targetId) {
        return;
      }
      const tab = getActiveTab(store);
      if (!tab.root) {
        return;
      }
      const geometry = computeGeometry(store);
      const bookmarkedUrls = new Set(store.bookmarks.map((entry) => entry.url));
      const unzoomedLayout = layoutTab(tab, geometry, store.tabBarMode, store.activePaneId, bookmarkedUrls, null);
      const currentSnap = unzoomedLayout.panes.find((pane) => pane.id === targetId);
      if (!currentSnap) {
        return;
      }
      const neighborSnap = findDirectionalNeighborPane(unzoomedLayout.panes, currentSnap, direction);
      if (!neighborSnap) {
        return;
      }
      const paneA = findPaneInTree(tab.root, currentSnap.id);
      const paneB = findPaneInTree(tab.root, neighborSnap.id);
      if (!paneA || !paneB) {
        return;
      }
      tab.root = swapPanesInTree(tab.root, paneA, paneB);
      store.activePaneId = paneA.id;
      store.zoomedPaneId = null;
      emit();
    },

    async focusPaneInDirection(direction: SwapDirection | DockDirection) {
      if (store.zoomedPaneId) {
        return;
      }
      const tab = getActiveTab(store);
      if (!tab.root) {
        return;
      }
      const geometry = computeGeometry(store);
      const bookmarkedUrls = new Set(store.bookmarks.map((entry) => entry.url));
      const layout = layoutTab(tab, geometry, store.tabBarMode, store.activePaneId, bookmarkedUrls, null);
      const currentSnap = layout.panes.find((pane) => pane.id === store.activePaneId);
      if (!currentSnap) {
        return;
      }
      const neighborSnap = findDirectionalNeighborPane(
        layout.panes,
        currentSnap,
        direction,
        tab.paneFocusOrder,
      );
      if (!neighborSnap) {
        return;
      }
      await bridge.focusPane(neighborSnap.id);
    },

    async cycleTab(delta: 1 | -1) {
      const order = store.tabs.map((tab) => tab.id);
      if (order.length <= 1) return;
      const idx = order.indexOf(store.activeTabId);
      const step = delta >= 0 ? 1 : -1;
      const nextIdx = idx === -1 ? (step > 0 ? 0 : order.length - 1) : (idx + step + order.length) % order.length;
      const targetId = order[nextIdx];
      if (targetId) await bridge.selectTab(targetId);
    },

    async selectTabByIndex(index: number) {
      if (!Number.isInteger(index) || index < 1 || index > 9) return;
      const order = store.tabs.map((tab) => tab.id);
      if (order.length === 0) return;
      const targetId = index === 9 ? order[order.length - 1] : order[index - 1];
      if (targetId) await bridge.selectTab(targetId);
    },

    async setTabPinned(tabId: string, pinned: boolean) {
      const tab = store.tabs.find((candidate) => candidate.id === tabId);
      if (!tab) {
        return;
      }
      tab.pinned = pinned;
      const pinnedTabs = store.tabs.filter((candidate) => candidate.pinned);
      const regularTabs = store.tabs.filter((candidate) => !candidate.pinned);
      store.tabs = [...pinnedTabs, ...regularTabs];
      emit();
    },

    async renameTab(tabId: string, title: string) {
      const tab = store.tabs.find((candidate) => candidate.id === tabId);
      if (!tab) {
        return;
      }
      const trimmed = title.trim();
      if (trimmed.length > 0) {
        tab.customTitle = trimmed;
        tab.title = trimmed;
      } else {
        delete tab.customTitle;
        const panes = collectPanes(tab.root);
        const tabFloating = store.floatingPanes.filter((entry) => entry.tabId === tab.id);
        const allTabPanes = [...panes, ...tabFloating.map((entry) => entry.pane)];
        tab.title = deriveMockTabTitle(tab, allTabPanes, store.activePaneId);
      }
      emit();
    },

    async duplicateTab(tabId?: string) {
      const sourceId = tabId ?? store.activeTabId;
      const index = store.tabs.findIndex((candidate) => candidate.id === sourceId);
      const source = index !== -1 ? store.tabs[index] : getActiveTab(store);
      const clonedRoot = source.root ? cloneNodeForDuplicate(source.root) : null;
      const duplicated: MockTabState = {
        id: nextId('tab'),
        title: source.title,
        ...(source.customTitle ? { customTitle: source.customTitle } : {}),
        pinned: false,
        root: clonedRoot,
      };
      const insertAt = source.pinned
        ? store.tabs.filter((candidate) => candidate.pinned).length
        : index !== -1
          ? index + 1
          : store.tabs.length;
      store.tabs.splice(insertAt, 0, duplicated);
      store.activeTabId = duplicated.id;
      store.activePaneId = collectPanes(duplicated.root)[0]?.id ?? '';
      if (store.activePaneId) recordMockPaneFocus(duplicated, store.activePaneId);
      store.zoomedPaneId = null;
      emit();
    },

    async duplicatePane(paneId?: string) {
      const targetId = paneId ?? store.activePaneId;
      if (!targetId) {
        return;
      }
      const location = findPaneLocation(store, targetId);
      if (!location) {
        return;
      }
      const cloned = clonePaneForDuplicate(location.pane);
      if (location.floating) {
        const geometry = computeGeometry(store);
        store.zCounter += 1;
        store.floatingPanes.push({
          pane: cloned,
          tabId: location.floating.tabId,
          rect: clampFloatingRect(
            {
              ...location.floating.rect,
              x: location.floating.rect.x + 24,
              y: location.floating.rect.y + 24,
            },
            geometry.windowSize,
          ),
          zIndex: store.zCounter,
          alwaysOnTop: location.floating.alwaysOnTop,
        });
        store.activePaneId = cloned.id;
        recordMockPaneFocus(location.tab, cloned.id);
        emit();
        return;
      }
      if (!location.tab.root) {
        return;
      }
      location.tab.root = splitPaneInTree(
        location.tab.root,
        location.pane.id,
        cloned,
        'horizontal',
        false,
      );
      store.activeTabId = location.tab.id;
      store.activePaneId = cloned.id;
      recordMockPaneFocus(location.tab, cloned.id);
      store.zoomedPaneId = null;
      emit();
    },

    async sleepPane(paneId: string) {
      const location = findPaneLocation(store, paneId);
      if (!location) {
        return;
      }
      const { pane } = location;
      pane.isSleeping = true;
      pane.sleptAt = Date.now();
      pane.isLoading = false;
      pane.loadingProgress = undefined;
      pane.isAudible = false;
      if (store.zoomedPaneId === paneId) {
        store.zoomedPaneId = null;
      }
      emit();
    },

    async wakePane(paneId: string) {
      const location = findPaneLocation(store, paneId);
      if (!location) {
        return;
      }
      const { pane } = location;
      pane.isSleeping = false;
      pane.sleptAt = undefined;
      runMockLoad(pane, 350);
    },

    async sleepInactivePanesNow() {
      const neverSleepHosts = store.settings.memorySaverNeverSleepHosts;
      const now = Date.now();
      let sleptCount = 0;
      for (const pane of allStorePanes(store)) {
        if (pane.id === store.activePaneId) {
          continue;
        }
        if (pane.isSleeping || pane.isDevToolsForPaneId) {
          continue;
        }
        if (pane.isAudible && !pane.isMuted) {
          continue;
        }
        if (neverSleepHosts.some((host) => hostMatchesFilter(pane.url, host))) {
          continue;
        }
        pane.isSleeping = true;
        pane.sleptAt = now;
        pane.isLoading = false;
        pane.loadingProgress = undefined;
        sleptCount += 1;
      }
      pushToast(
        sleptCount > 0
          ? `Put ${sleptCount} inactive ${sleptCount === 1 ? 'pane' : 'panes'} to sleep`
          : 'No eligible inactive panes to sleep',
        'neutral',
      );
      emit();
    },

    async openTopPopover(state: TopPopoverState) {
      if (state.kind === 'none') {
        store.topPopover = { kind: 'none' };
        emit();
        return;
      }
      if (
        state.kind === 'url-autocomplete' &&
        state.anchorRect === undefined &&
        state.suggestions === undefined
      ) {
        if (store.topPopover.kind !== 'url-autocomplete') return;
        if (state.paneId && store.topPopover.paneId && state.paneId !== store.topPopover.paneId) {
          return;
        }
        if (state.query !== undefined && state.query !== store.topPopover.query) {
          return;
        }
        if (state.selectedIndex === store.topPopover.selectedIndex) return;
        store.topPopover = {
          ...store.topPopover,
          ...(state.selectedIndex !== undefined ? { selectedIndex: state.selectedIndex } : {}),
        };
        emit();
        return;
      }
      const anchorRect = state.anchorRect ? { ...state.anchorRect } : undefined;
      if (state.kind === 'site-info') {
        const targetPaneId = state.paneId ?? store.activePaneId;
        const loc = targetPaneId ? findPaneLocation(store, targetPaneId) : null;
        store.topPopover = {
          ...state,
          paneId: targetPaneId || undefined,
          ...(anchorRect ? { anchorRect } : {}),
          siteInfo: state.siteInfo ?? (loc ? buildSiteInfoForPane(store, loc.pane) : null),
        };
      } else if (state.kind === 'pane-overflow-menu') {
        const targetPaneId = state.paneId ?? store.activePaneId;
        store.topPopover = {
          ...state,
          kind: 'pane-overflow-menu',
          paneId: targetPaneId || undefined,
          ...(anchorRect ? { anchorRect } : {}),
          placement: state.placement ?? 'below',
        };
      } else if (state.kind === 'tabbar-overflow-menu') {
        store.topPopover = {
          ...state,
          kind: 'tabbar-overflow-menu',
          ...(anchorRect ? { anchorRect } : {}),
          placement: state.placement ?? (store.tabBarMode === 'side' ? 'side' : 'top'),
        };
      } else if (state.kind === 'profile-switcher') {
        store.topPopover = {
          ...state,
          kind: 'profile-switcher',
          ...(anchorRect ? { anchorRect } : {}),
          placement: state.placement ?? (store.tabBarMode === 'side' ? 'side' : 'top'),
        };
      } else if (state.kind === 'password-autofill') {
        const targetPaneId = state.paneId ?? state.passwordAutofill?.paneId ?? store.activePaneId;
        const loc = targetPaneId ? findPaneLocation(store, targetPaneId) : null;
        const paneOrigin = state.passwordAutofill?.origin || (loc ? normalizeOrigin(loc.pane.url) : 'https://github.com');
        const paneHost = state.passwordAutofill?.hostname || safeHostname(paneOrigin) || 'github.com';
        const profileVault = store.passwordsByProfile[store.activeProfileId] ?? [];
        const fallbackOptions = profileVault
          .filter(
            (entry) =>
              entry.origin === paneOrigin ||
              entry.hostname.toLowerCase() === paneHost.toLowerCase(),
          )
          .map((entry) => ({
            id: entry.id,
            origin: entry.origin,
            hostname: entry.hostname,
            username: entry.username,
            displayName: entry.displayName,
          }));
        const autofillData: PasswordAutofillPopoverData = {
          paneId: targetPaneId || store.activePaneId,
          origin: paneOrigin,
          hostname: paneHost,
          fieldKind: state.passwordAutofill?.fieldKind ?? 'username',
          canGeneratePassword: state.passwordAutofill?.canGeneratePassword ?? false,
          options: state.passwordAutofill?.options ?? fallbackOptions,
        };
        store.topPopover = {
          ...state,
          kind: 'password-autofill',
          paneId: autofillData.paneId,
          ...(anchorRect ? { anchorRect } : {}),
          passwordAutofill: autofillData,
        };
      } else if (state.kind === 'translation') {
        const targetPaneId =
          state.translationTargetPaneId || state.paneId || store.activePaneId;
        store.topPopover = {
          ...state,
          kind: 'translation',
          paneId: targetPaneId || undefined,
          translationTargetPaneId: targetPaneId || null,
          ...(anchorRect ? { anchorRect } : {}),
        };
      } else {
        store.topPopover = {
          ...state,
          ...(anchorRect ? { anchorRect } : {}),
        };
      }
      emit();
    },

    async closeTopPopover() {
      if (store.topPopover.kind !== 'none') {
        store.topPopover = { kind: 'none' };
        emit();
      }
    },

    async requestTabRename(tabId?: string) {
      const targetTabId = tabId?.trim() || store.activeTabId;
      if (!targetTabId || !store.tabs.some((tab) => tab.id === targetTabId)) {
        return;
      }
      if (store.topPopover.kind !== 'none') {
        store.topPopover = { kind: 'none' };
      }
      if (store.tabBarMode === 'hidden') {
        store.tabBarMode = 'top';
      }
      store.tabRenameCounter += 1;
      store.tabRenameRequestId = store.tabRenameCounter;
      store.tabRenameTargetId = targetTabId;
      emit();
    },

    async listProfiles(): Promise<ProfileSummary[]> {
      return store.profiles.map((entry) =>
        entry.id === store.activeProfileId
          ? { ...entry, tabCount: store.tabs.length }
          : { ...entry },
      );
    },

    async createProfile(input: CreateProfileInput): Promise<ProfileSummary> {
      const trimmedName = input.name.trim();
      if (!trimmedName) {
        throw new Error('Profile name cannot be empty.');
      }
      const duplicate = store.profiles.some(
        (entry) => entry.name.trim().toLowerCase() === trimmedName.toLowerCase(),
      );
      if (duplicate) {
        throw new Error(`A profile named “${trimmedName}” already exists.`);
      }
      const validIcons: ReadonlySet<ProfileAvatarIcon> = new Set([
        'user',
        'briefcase',
        'code',
        'book',
        'globe',
        'sparkles',
      ]);
      const icon: ProfileAvatarIcon =
        input.icon && validIcons.has(input.icon) ? input.icon : 'user';
      const created: ProfileSummary = {
        id: nextId('profile'),
        name: trimmedName,
        icon,
        isDefault: false,
        openWindowCount: input.openWindow === false ? 0 : 1,
        tabCount: input.openWindow === false ? 0 : 1,
        lastUsedAt: Date.now(),
      };
      store.profiles.push(created);
      emit();
      return { ...created };
    },

    async updateProfile(profileId: string, patch: UpdateProfileInput): Promise<ProfileSummary> {
      const target = store.profiles.find((entry) => entry.id === profileId);
      if (!target) {
        throw new Error('Profile not found.');
      }
      if (patch.name !== undefined) {
        const trimmed = patch.name.trim();
        if (!trimmed) {
          throw new Error('Profile name cannot be empty.');
        }
        const duplicate = store.profiles.some(
          (entry) =>
            entry.id !== profileId && entry.name.trim().toLowerCase() === trimmed.toLowerCase(),
        );
        if (duplicate) {
          throw new Error(`A profile named “${trimmed}” already exists.`);
        }
        target.name = trimmed;
      }
      if (patch.icon !== undefined) {
        target.icon = patch.icon;
      }
      emit();
      return { ...target };
    },

    async deleteProfile(profileId: string): Promise<boolean> {
      const idx = store.profiles.findIndex((entry) => entry.id === profileId);
      if (idx < 0 || store.profiles[idx]?.isDefault) {
        return false;
      }
      store.profiles.splice(idx, 1);
      if (store.activeProfileId === profileId) {
        store.activeProfileId = store.profiles[0]?.id ?? 'default';
      }
      emit();
      return true;
    },

    async switchProfile(profileId: string): Promise<void> {
      const target = store.profiles.find((entry) => entry.id === profileId);
      if (!target) {
        return;
      }
      const prev = store.profiles.find((entry) => entry.id === store.activeProfileId);
      if (prev && prev.id !== target.id) {
        prev.tabCount = store.tabs.length;
      }
      store.activeProfileId = target.id;
      target.openWindowCount = Math.max(1, target.openWindowCount);
      target.lastUsedAt = Date.now();
      if (store.topPopover.kind === 'profile-switcher') {
        store.topPopover = { kind: 'none' };
      }
      emit();
    },

    async openProfileWindow(profileId: string): Promise<void> {
      const target = store.profiles.find((entry) => entry.id === profileId);
      if (!target) {
        return;
      }
      target.openWindowCount += 1;
      target.lastUsedAt = Date.now();
      if (store.topPopover.kind === 'profile-switcher') {
        store.topPopover = { kind: 'none' };
      }
      pushToast(`Opened “${target.name}” window`, 'neutral');
      emit();
    },

    async getUpdateStatus(): Promise<UpdateStatusSnapshot> {
      return {
        ...store.updateStatus,
        downloadProgress: store.updateStatus.downloadProgress
          ? { ...store.updateStatus.downloadProgress }
          : null,
      };
    },

    async checkForUpdates(): Promise<UpdateStatusSnapshot> {
      const cloneStatus = (): UpdateStatusSnapshot => ({
        ...store.updateStatus,
        downloadProgress: store.updateStatus.downloadProgress
          ? { ...store.updateStatus.downloadProgress }
          : null,
      });
      if (!store.updateStatus.supported || store.updateStatus.state === 'disabled') {
        return cloneStatus();
      }
      if (
        store.updateStatus.state === 'checking' ||
        store.updateStatus.state === 'available' ||
        store.updateStatus.state === 'verifying'
      ) {
        return cloneStatus();
      }
      if (store.updateCheckTimer !== null) {
        globalThis.clearTimeout(store.updateCheckTimer);
        store.updateCheckTimer = null;
      }
      for (const timer of store.updateDownloadTimers) {
        globalThis.clearTimeout(timer);
      }
      store.updateDownloadTimers = [];
      store.updateStatus = {
        ...store.updateStatus,
        state: 'checking',
        errorMessage: null,
        downloadProgress: null,
      };
      emit();

      store.updateCheckTimer = globalThis.setTimeout(() => {
        store.updateCheckTimer = null;
        const hasNextRelease = store.updateStatus.currentVersion === '0.2.0';
        if (!hasNextRelease) {
          store.updateStatus = {
            ...store.updateStatus,
            state: 'up-to-date',
            availableVersion: null,
            releaseName: null,
            releaseNotes: null,
            releaseDate: null,
            checkedAt: Date.now(),
            errorMessage: null,
            downloadProgress: null,
          };
          emit();
          return;
        }

        const totalBytes = 86_400_000;
        const startedAt = Date.now();
        const releaseDate = new Date().toISOString();
        const steps: Array<{ delayMs: number; percent: number; bps: number; eta: number }> = [
          { delayMs: 0, percent: 8, bps: 13_200_000, eta: 6 },
          { delayMs: 320, percent: 26, bps: 14_800_000, eta: 4 },
          { delayMs: 640, percent: 48, bps: 15_400_000, eta: 3 },
          { delayMs: 960, percent: 71, bps: 14_900_000, eta: 2 },
          { delayMs: 1280, percent: 92, bps: 15_100_000, eta: 1 },
          { delayMs: 1560, percent: 100, bps: 14_600_000, eta: 0 },
        ];

        const applyDownloadStep = (step: { percent: number; bps: number; eta: number }): void => {
          const progress: UpdateDownloadProgress = {
            phase: 'downloading',
            downloadedBytes: Math.round((totalBytes * step.percent) / 100),
            totalBytes,
            percent: step.percent,
            bytesPerSecond: step.bps,
            etaSeconds: step.eta,
            startedAt,
          };
          store.updateStatus = {
            ...store.updateStatus,
            state: 'available',
            availableVersion: '0.3.0',
            releaseName: 'Tilde 0.3.0',
            releaseNotes:
              'Faster split resizing, refined Dark and Light appearance, and automatic updates.',
            releaseDate,
            checkedAt: Date.now(),
            errorMessage: null,
            downloadProgress: progress,
          };
          emit();
        };

        applyDownloadStep(steps[0]);
        for (const step of steps.slice(1)) {
          const timer = globalThis.setTimeout(() => {
            if (store.updateStatus.state !== 'available') {
              return;
            }
            applyDownloadStep(step);
          }, step.delayMs);
          store.updateDownloadTimers.push(timer);
        }

        const verifyTimer = globalThis.setTimeout(() => {
          if (store.updateStatus.state !== 'available') {
            return;
          }
          store.updateStatus = {
            ...store.updateStatus,
            state: 'verifying',
            downloadProgress: {
              phase: 'verifying',
              downloadedBytes: totalBytes,
              totalBytes,
              percent: 100,
              bytesPerSecond: null,
              etaSeconds: null,
              startedAt,
            },
          };
          emit();
        }, 1840);
        store.updateDownloadTimers.push(verifyTimer);

        const doneTimer = globalThis.setTimeout(() => {
          if (store.updateStatus.state !== 'verifying') {
            return;
          }
          store.updateStatus = {
            ...store.updateStatus,
            state: 'downloaded',
            checkedAt: Date.now(),
            errorMessage: null,
            downloadProgress: null,
          };
          store.updateDownloadTimers = [];
          emit();
        }, 2380);
        store.updateDownloadTimers.push(doneTimer);
      }, 450);

      return cloneStatus();
    },

    async cancelUpdateDownload(): Promise<boolean> {
      if (store.updateCheckTimer !== null) {
        globalThis.clearTimeout(store.updateCheckTimer);
        store.updateCheckTimer = null;
      }
      for (const timer of store.updateDownloadTimers) {
        globalThis.clearTimeout(timer);
      }
      store.updateDownloadTimers = [];
      if (
        store.updateStatus.state !== 'checking' &&
        store.updateStatus.state !== 'available' &&
        store.updateStatus.state !== 'verifying'
      ) {
        return false;
      }
      store.updateStatus = {
        ...store.updateStatus,
        state: 'idle',
        availableVersion: null,
        releaseName: null,
        releaseNotes: null,
        releaseDate: null,
        errorMessage: null,
        downloadProgress: null,
      };
      pushToast('Update download cancelled', 'neutral');
      emit();
      return true;
    },

    async quitAndInstallUpdate(): Promise<boolean> {
      if (store.updateStatus.state !== 'downloaded') {
        return false;
      }
      if (store.updateCheckTimer !== null) {
        globalThis.clearTimeout(store.updateCheckTimer);
        store.updateCheckTimer = null;
      }
      for (const timer of store.updateDownloadTimers) {
        globalThis.clearTimeout(timer);
      }
      store.updateDownloadTimers = [];
      const installedVersion =
        store.updateStatus.availableVersion ?? store.updateStatus.currentVersion;
      store.updateStatus = {
        ...store.updateStatus,
        state: 'up-to-date',
        currentVersion: installedVersion,
        availableVersion: null,
        releaseName: null,
        releaseNotes: null,
        releaseDate: null,
        checkedAt: Date.now(),
        errorMessage: null,
        downloadProgress: null,
      };
      pushToast(`Tilde updated to v${installedVersion}`, 'success');
      emit();
      return true;
    },

    async respondWebAuthnAccount(
      requestId: string,
      credentialId: string | null,
    ): Promise<boolean> {
      const prompt = store.pendingWebAuthnAccountPrompt;
      if (!prompt || prompt.requestId !== requestId) {
        return false;
      }
      store.pendingWebAuthnAccountPrompt = null;
      if (credentialId) {
        const picked = prompt.accounts.find((account) => account.credentialId === credentialId);
        const label = picked?.displayName?.trim() || picked?.name || 'passkey';
        pushToast(`Signed in to ${prompt.relyingPartyId} with ${label}`, 'success');
      } else {
        pushToast('Passkey sign-in cancelled', 'neutral');
      }
      emit();
      return true;
    },

    async getWebAuthnStatus(): Promise<WebAuthnCapabilityStatus> {
      return { ...store.webAuthnStatus };
    },

    async chooseWebAuthnMethod(
      requestId: string,
      method: WebAuthnMethodChoice,
    ): Promise<boolean> {
      const prompt = store.pendingWebAuthnHybridPrompt;
      if (!prompt || prompt.requestId !== requestId) {
        return false;
      }
      if (method === 'touch-id') {
        store.pendingWebAuthnHybridPrompt = null;
        pushToast(
          prompt.operation === 'create'
            ? `Saved passkey for ${prompt.relyingPartyId} on this Mac`
            : `Signed in to ${prompt.relyingPartyId} with Touch ID`,
          'success',
        );
        emit();
        return true;
      }
      const mockDigits = String(Date.now()).padStart(16, '0').repeat(10).slice(0, 160);
      store.pendingWebAuthnHybridPrompt = {
        ...prompt,
        stage: 'qr-ready',
        qrUri: `FIDO:/${mockDigits}`,
        errorMessage: undefined,
      };
      emit();
      return true;
    },

    async cancelWebAuthnHybrid(requestId: string): Promise<boolean> {
      const prompt = store.pendingWebAuthnHybridPrompt;
      if (!prompt || prompt.requestId !== requestId) {
        return false;
      }
      store.pendingWebAuthnHybridPrompt = null;
      pushToast('Passkey verification cancelled', 'neutral');
      emit();
      return true;
    },

    async retryWebAuthnHybrid(requestId: string): Promise<boolean> {
      const prompt = store.pendingWebAuthnHybridPrompt;
      if (!prompt || prompt.requestId !== requestId) {
        return false;
      }
      const mockDigits = String(Date.now()).padStart(16, '0').repeat(10).slice(0, 160);
      store.pendingWebAuthnHybridPrompt = {
        ...prompt,
        stage: 'qr-ready',
        qrUri: `FIDO:/${mockDigits}`,
        errorMessage: undefined,
      };
      emit();
      return true;
    },

    async listPasswords(query?: string): Promise<PasswordEntrySummary[]> {
      const list = store.passwordsByProfile[store.activeProfileId] ?? [];
      const needle = (query ?? '').trim().toLowerCase();
      return list
        .filter((entry) => {
          if (!needle) return true;
          return (
            entry.hostname.toLowerCase().includes(needle) ||
            entry.origin.toLowerCase().includes(needle) ||
            entry.username.toLowerCase().includes(needle) ||
            (entry.displayName?.toLowerCase().includes(needle) ?? false)
          );
        })
        .map(({ password: _secret, ...summary }) => ({ ...summary }));
    },

    async savePassword(input: SavePasswordInput): Promise<PasswordEntrySummary> {
      const origin = normalizeOrigin(input.origin);
      const hostname = safeHostname(origin) || origin;
      const username = input.username.trim();
      const now = Date.now();
      const list = (store.passwordsByProfile[store.activeProfileId] ??= []);
      const existing = list.find(
        (entry) => entry.origin === origin && entry.username === username,
      );
      if (existing) {
        existing.password = input.password;
        existing.displayName = input.displayName ?? existing.displayName;
        existing.updatedAt = now;
        const { password: _secret, ...summary } = existing;
        pushToast(`Updated password for ${hostname}`, 'success');
        emit();
        return { ...summary };
      }
      const created: MockPasswordRecord = {
        id: nextId('pw'),
        origin,
        hostname,
        username,
        displayName: input.displayName,
        createdAt: now,
        updatedAt: now,
        usedCount: 0,
        password: input.password,
      };
      list.push(created);
      const { password: _secret, ...summary } = created;
      pushToast(`Saved password for ${hostname}`, 'success');
      emit();
      return { ...summary };
    },

    async updatePassword(
      id: string,
      patch: UpdatePasswordInput,
    ): Promise<PasswordEntrySummary | null> {
      const list = store.passwordsByProfile[store.activeProfileId] ?? [];
      const entry = list.find((candidate) => candidate.id === id);
      if (!entry) {
        return null;
      }
      if (patch.origin !== undefined) {
        const normalized = normalizeOrigin(patch.origin);
        entry.origin = normalized;
        entry.hostname = safeHostname(normalized) || normalized;
      }
      if (patch.username !== undefined) {
        entry.username = patch.username.trim();
      }
      if (patch.password !== undefined && patch.password.length > 0) {
        entry.password = patch.password;
      }
      if (patch.displayName !== undefined) {
        entry.displayName = patch.displayName;
      }
      entry.updatedAt = Date.now();
      const { password: _secret, ...summary } = entry;
      pushToast(`Updated password for ${entry.hostname}`, 'success');
      emit();
      return { ...summary };
    },

    async deletePassword(id: string): Promise<boolean> {
      const list = store.passwordsByProfile[store.activeProfileId] ?? [];
      const index = list.findIndex((candidate) => candidate.id === id);
      if (index < 0) {
        return false;
      }
      const [removed] = list.splice(index, 1);
      pushToast(`Deleted password for ${removed.hostname}`, 'neutral');
      emit();
      return true;
    },

    async revealPassword(id: string): Promise<PasswordRevealResult> {
      const list = store.passwordsByProfile[store.activeProfileId] ?? [];
      const entry = list.find((candidate) => candidate.id === id);
      if (!entry) {
        return { ok: false, error: 'Password entry not found.' };
      }
      return { ok: true, password: entry.password };
    },

    async copyPassword(id: string): Promise<PasswordCopyResult> {
      const list = store.passwordsByProfile[store.activeProfileId] ?? [];
      const entry = list.find((candidate) => candidate.id === id);
      if (!entry) {
        return { ok: false, error: 'Password entry not found.' };
      }
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(entry.password);
        } catch {
          // Ignore clipboard permission errors in headless preview
        }
      }
      pushToast(`Copied password for ${entry.hostname}`, 'success');
      emit();
      return { ok: true };
    },

    async generatePassword(options?: GeneratePasswordOptions): Promise<GeneratedPasswordResult> {
      const length = clamp(Math.round(options?.length ?? 20), 8, 64);
      const pools: string[] = [];
      if (options?.uppercase !== false) pools.push('ABCDEFGHJKLMNPQRSTUVWXYZ');
      if (options?.lowercase !== false) pools.push('abcdefghijkmnopqrstuvwxyz');
      if (options?.digits !== false) pools.push('23456789');
      if (options?.symbols !== false) pools.push('!@#$%^&*-_+=');
      const effectivePools = pools.length > 0 ? pools : ['abcdefghijkmnopqrstuvwxyz23456789'];
      const combined = effectivePools.join('');
      const chars: string[] = [];
      const randomValues = new Uint32Array(length);
      if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
        crypto.getRandomValues(randomValues);
      } else {
        for (let i = 0; i < length; i += 1) {
          randomValues[i] = Math.floor(Math.random() * 0xffffffff);
        }
      }
      for (let i = 0; i < effectivePools.length && chars.length < length; i += 1) {
        const pool = effectivePools[i];
        chars.push(pool[randomValues[i] % pool.length]);
      }
      for (let i = chars.length; i < length; i += 1) {
        chars.push(combined[randomValues[i] % combined.length]);
      }
      // Deterministic Fisher-Yates shuffle using remaining randomness
      for (let i = chars.length - 1; i > 0; i -= 1) {
        const j = randomValues[i] % (i + 1);
        const tmp = chars[i];
        chars[i] = chars[j];
        chars[j] = tmp;
      }
      const password = chars.join('');
      return { password, length: password.length };
    },

    async listNeverSavePasswordOrigins(): Promise<NeverSaveOriginEntry[]> {
      const list = store.neverSaveOriginsByProfile[store.activeProfileId] ?? [];
      return list.map((entry) => ({ ...entry }));
    },

    async removeNeverSavePasswordOrigin(origin: string): Promise<boolean> {
      const normalized = normalizeOrigin(origin);
      const list = store.neverSaveOriginsByProfile[store.activeProfileId] ?? [];
      const index = list.findIndex(
        (entry) => entry.origin === origin || entry.origin === normalized,
      );
      if (index < 0) {
        return false;
      }
      const [removed] = list.splice(index, 1);
      pushToast(`Removed ${removed.hostname} from Never Saved sites`, 'neutral');
      emit();
      return true;
    },

    async importPasswordsCsv(_filePath?: string): Promise<PasswordImportResult> {
      const list = (store.passwordsByProfile[store.activeProfileId] ??= []);
      const now = Date.now();
      const demoImports = [
        {
          origin: 'https://vercel.com',
          hostname: 'vercel.com',
          username: 'alex@tilde.dev',
          displayName: 'Vercel',
          password: 'Vc6!pM9@xK3#tL8$nR2',
        },
        {
          origin: 'https://cloudflare.com',
          hostname: 'cloudflare.com',
          username: 'alex@tilde.dev',
          displayName: 'Cloudflare',
          password: 'Cf4#jW8!qH5@bN2$vP7',
        },
      ];
      let importedCount = 0;
      let skippedCount = 0;
      for (const item of demoImports) {
        if (list.some((entry) => entry.origin === item.origin && entry.username === item.username)) {
          skippedCount += 1;
          continue;
        }
        list.push({
          id: nextId('pw'),
          ...item,
          createdAt: now,
          updatedAt: now,
          usedCount: 0,
        });
        importedCount += 1;
      }
      pushToast(
        importedCount > 0
          ? `Imported ${importedCount} ${importedCount === 1 ? 'password' : 'passwords'} from CSV`
          : 'All CSV passwords were already saved',
        importedCount > 0 ? 'success' : 'neutral',
      );
      emit();
      return { ok: true, importedCount, updatedCount: 0, skippedCount };
    },

    async exportPasswordsCsv(filePath?: string): Promise<PasswordExportResult> {
      const list = store.passwordsByProfile[store.activeProfileId] ?? [];
      const resolvedPath = filePath || '/Users/demo/Downloads/tilde-passwords.csv';
      pushToast(
        `Exported ${list.length} ${list.length === 1 ? 'password' : 'passwords'} to CSV`,
        'success',
      );
      emit();
      return { ok: true, exportedCount: list.length, filePath: resolvedPath };
    },

    async selectPasswordAutofill(_paneId: string, entryId: string): Promise<boolean> {
      const list = store.passwordsByProfile[store.activeProfileId] ?? [];
      const entry = list.find((candidate) => candidate.id === entryId);
      store.topPopover = { kind: 'none' };
      if (!entry) {
        emit();
        return false;
      }
      entry.lastUsedAt = Date.now();
      entry.usedCount += 1;
      pushToast(`Autofilled ${entry.username || entry.hostname}`, 'success');
      emit();
      return true;
    },

    async fillGeneratedPassword(
      paneId: string,
      options?: GeneratePasswordOptions,
    ): Promise<boolean> {
      const generated = await bridge.generatePassword!(options);
      const loc = findPaneLocation(store, paneId || store.activePaneId);
      const origin = loc ? normalizeOrigin(loc.pane.url) : 'https://example.com';
      const hostname = safeHostname(origin) || 'example.com';
      store.topPopover = { kind: 'none' };
      if (store.settings.passwordManagerAutoOfferSave !== false) {
        store.pendingPasswordSaveSecret = generated.password;
        store.pendingPasswordSavePrompt = {
          promptId: nextId('pw-prompt'),
          paneId: paneId || store.activePaneId,
          origin,
          hostname,
          username: 'alex@tilde.dev',
          mode: 'save',
          passwordLength: generated.length,
          createdAt: Date.now(),
        };
      }
      pushToast('Filled strong generated password', 'success');
      emit();
      return true;
    },

    async respondPasswordSavePrompt(
      promptId: string,
      decision: PasswordSavePromptDecision,
      options?: { username?: string },
    ): Promise<boolean> {
      const prompt = store.pendingPasswordSavePrompt;
      if (!prompt || prompt.promptId !== promptId) {
        return false;
      }
      const secret = store.pendingPasswordSaveSecret ?? 'Gn8!kR4@mP2#tW9$vL6';
      store.pendingPasswordSavePrompt = null;
      store.pendingPasswordSaveSecret = null;
      if (decision === 'save' || decision === 'update') {
        await bridge.savePassword!({
          origin: prompt.origin,
          username: (options?.username ?? prompt.username).trim(),
          password: secret,
        });
        return true;
      }
      if (decision === 'never') {
        const list = (store.neverSaveOriginsByProfile[store.activeProfileId] ??= []);
        if (!list.some((entry) => entry.origin === prompt.origin)) {
          list.push({
            origin: prompt.origin,
            hostname: prompt.hostname,
            createdAt: Date.now(),
          });
        }
        pushToast(`Will never save passwords for ${prompt.hostname}`, 'neutral');
      }
      emit();
      return true;
    },

    async getPaneTranslationState(paneId: string): Promise<PaneTranslationState | null> {
      const loc = findPaneLocation(store, paneId || store.activePaneId);
      if (!loc) {
        return null;
      }
      const next = buildMockPaneTranslation(loc.pane, store.settings);
      loc.pane.translation = next;
      return { ...next };
    },

    async translatePane(
      paneId: string,
      options?: TranslatePaneOptions,
    ): Promise<PaneTranslationState | null> {
      const loc = findPaneLocation(store, paneId || store.activePaneId);
      if (!loc) {
        return null;
      }
      const { pane } = loc;
      const existingTimers = store.translationTimers.get(pane.id);
      if (existingTimers) {
        for (const timer of existingTimers) {
          clearTimeout(timer);
        }
        store.translationTimers.delete(pane.id);
      }

      const base = buildMockPaneTranslation(pane, store.settings);
      const targetLanguage = normalizePreferredLanguageTag(
        options?.targetLanguage || base.targetLanguage || store.settings.translationPreferredLanguage,
        DEFAULT_TRANSLATION_LANGUAGE,
      );
      const mode: TranslationDisplayMode =
        options?.mode ?? base.mode ?? store.settings.translationDefaultMode ?? 'replace';
      const sourceLanguage =
        options?.sourceLanguage !== undefined ? options.sourceLanguage : base.sourceLanguage;
      const targetOption = store.translationLanguages.find(
        (lang) => lang.code.toLowerCase() === targetLanguage.toLowerCase(),
      );
      const needsPack = Boolean(targetOption && targetOption.installed === false);
      const totalBlockCount = 24;
      const initialStatus: TranslationStatus = needsPack ? 'downloading-pack' : 'translating';

      pane.translation = {
        ...base,
        sourceLanguage,
        targetLanguage,
        mode,
        status: initialStatus,
        error: null,
        translatedBlockCount: needsPack ? 0 : 8,
        totalBlockCount,
      };
      emit();

      const timers: Array<ReturnType<typeof setTimeout>> = [];
      const startTranslating = (): void => {
        if (targetOption) {
          targetOption.installed = true;
        }
        if (!pane.translation || pane.translation.status === 'idle') {
          return;
        }
        pane.translation = {
          ...pane.translation,
          status: 'translating',
          translatedBlockCount: 14,
          totalBlockCount,
        };
        emit();
        timers.push(
          setTimeout(() => {
            if (!pane.translation || pane.translation.status === 'idle') {
              return;
            }
            pane.translation = {
              ...pane.translation,
              status: 'translated',
              translatedBlockCount: totalBlockCount,
              totalBlockCount,
              error: null,
            };
            store.translationTimers.delete(pane.id);
            emit();
          }, 180),
        );
      };

      if (needsPack) {
        timers.push(setTimeout(startTranslating, 260));
      } else {
        timers.push(setTimeout(startTranslating, 120));
      }
      store.translationTimers.set(pane.id, timers);
      return { ...pane.translation };
    },

    async setPaneTranslationTargetLanguage(
      paneId: string,
      targetLanguage: string,
    ): Promise<PaneTranslationState | null> {
      const loc = findPaneLocation(store, paneId || store.activePaneId);
      if (!loc) {
        return null;
      }
      const normalized = normalizePreferredLanguageTag(
        targetLanguage,
        DEFAULT_TRANSLATION_LANGUAGE,
      );
      const current = buildMockPaneTranslation(loc.pane, store.settings);
      const wasActive =
        current.status === 'translated' ||
        current.status === 'translating' ||
        current.status === 'downloading-pack';
      loc.pane.translation = {
        ...current,
        targetLanguage: normalized,
      };
      emit();
      if (wasActive) {
        return bridge.translatePane!(loc.pane.id, {
          sourceLanguage: current.sourceLanguage,
          targetLanguage: normalized,
          mode: current.mode,
        });
      }
      return { ...loc.pane.translation };
    },

    async setPaneTranslationMode(
      paneId: string,
      mode: TranslationDisplayMode,
    ): Promise<PaneTranslationState | null> {
      const loc = findPaneLocation(store, paneId || store.activePaneId);
      if (!loc) {
        return null;
      }
      const nextMode: TranslationDisplayMode = mode === 'bilingual' ? 'bilingual' : 'replace';
      const current = buildMockPaneTranslation(loc.pane, store.settings);
      loc.pane.translation = {
        ...current,
        mode: nextMode,
      };
      emit();
      return { ...loc.pane.translation };
    },

    async revertPaneTranslation(paneId: string): Promise<PaneTranslationState | null> {
      const loc = findPaneLocation(store, paneId || store.activePaneId);
      if (!loc) {
        return null;
      }
      const existingTimers = store.translationTimers.get(loc.pane.id);
      if (existingTimers) {
        for (const timer of existingTimers) {
          clearTimeout(timer);
        }
        store.translationTimers.delete(loc.pane.id);
      }
      const current = buildMockPaneTranslation(loc.pane, store.settings);
      loc.pane.translation = {
        ...current,
        status: 'idle',
        error: null,
        translatedBlockCount: undefined,
        totalBlockCount: undefined,
      };
      emit();
      return { ...loc.pane.translation };
    },

    async setNeverTranslateSite(
      hostOrUrl: string,
      neverTranslate: boolean,
      paneId?: string,
    ): Promise<boolean> {
      const parsed = safeParseUrl(
        /^[a-z][a-z0-9+.-]*:\/\//i.test(hostOrUrl.trim())
          ? hostOrUrl.trim()
          : `https://${hostOrUrl.trim()}`,
      );
      const host = (parsed?.hostname || hostOrUrl.trim()).toLowerCase().replace(/\.$/, '');
      if (!host) {
        return false;
      }
      const existing = store.settings.translationNeverTranslateSites ?? [];
      const nextSites = neverTranslate
        ? Array.from(new Set([...existing, host]))
        : existing.filter((entry) => entry !== host);
      await bridge.updateSettings!({ translationNeverTranslateSites: nextSites });
      if (neverTranslate && paneId) {
        await bridge.revertPaneTranslation!(paneId);
      }
      pushToast(
        neverTranslate
          ? `Will never translate ${host}`
          : `Translation enabled for ${host}`,
        'neutral',
      );
      emit();
      return true;
    },

    async setNeverTranslateLanguage(
      languageCode: string,
      neverTranslate: boolean,
      paneId?: string,
    ): Promise<boolean> {
      const baseTag = normalizeLanguageBaseTag(languageCode);
      if (!baseTag) {
        return false;
      }
      const existing = store.settings.translationNeverTranslateLanguages ?? [];
      const nextLangs = neverTranslate
        ? Array.from(new Set([...existing, baseTag]))
        : existing.filter((entry) => entry !== baseTag);
      await bridge.updateSettings!({ translationNeverTranslateLanguages: nextLangs });
      if (neverTranslate && paneId) {
        await bridge.revertPaneTranslation!(paneId);
      }
      const label = formatLanguageName(baseTag, store.translationLanguages);
      pushToast(
        neverTranslate
          ? `Will never translate ${label}`
          : `Translation enabled for ${label}`,
        'neutral',
      );
      emit();
      return true;
    },

    async listTranslationLanguages(): Promise<TranslationLanguageOption[]> {
      return store.translationLanguages.map((entry) => ({ ...entry }));
    },

    async detectPaneLanguage(paneId: string): Promise<PaneTranslationState | null> {
      const loc = findPaneLocation(store, paneId || store.activePaneId);
      if (!loc) {
        return null;
      }
      const detected = inferMockLanguageForUrl(
        loc.pane.url,
        loc.pane.translation?.detectedLanguage,
      );
      loc.pane.translation = buildMockPaneTranslation(loc.pane, store.settings, detected);
      emit();
      return { ...loc.pane.translation };
    },
  };

  runtime.shellBridge = bridge;
  return bridge;
}

export function createMockCommandBridge(): TildeCommandBridge {
  const runtime = getMockRuntime();
  const shell = createMockShellBridge();
  const { store, commandListeners, emit, buildCommandSnapshot } = runtime;

  // When `command.html` is opened directly in a browser for standalone preview,
  // show the command bar open by default unless `?closed` is passed.
  if (typeof window !== 'undefined') {
    const isStandaloneCommandDoc =
      window.location.pathname.endsWith('/command.html') ||
      window.location.pathname.endsWith('command.html');
    const params = new URLSearchParams(window.location.search);
    if (isStandaloneCommandDoc && !params.has('closed')) {
      store.commandBarOpen = true;
    }
  }

  const executeRequest = async (request: CommandExecutionRequest): Promise<void> => {
    const target = request.target ?? 'current';

    if (request.kind === 'pane' && request.paneId) {
      if (target === 'floating') {
        await shell.floatPane(request.paneId);
      } else {
        await shell.focusPane(request.paneId);
      }
      await shell.closeCommandBar();
      return;
    }

    if (request.kind === 'tab' && request.tabId) {
      await shell.selectTab(request.tabId);
      await shell.closeCommandBar();
      return;
    }

    if ((request.kind === 'navigate' || request.kind === 'search') && request.input) {
      const parsed = normalizeAddressInput(request.input);
      if (target === 'floating') {
        const pane = makePane(nextId('pane'), parsed.url, parsed.title);
        recordHistory(store, parsed.url, parsed.title);
        const geometry = computeGeometry(store);
        store.zCounter += 1;
        store.floatingPanes.push({
          pane,
          tabId: store.activeTabId,
          rect: defaultFloatingRect(store, geometry),
          zIndex: store.zCounter,
          alwaysOnTop: true,
        });
        store.activePaneId = pane.id;
        recordMockPaneFocus(getActiveTab(store), pane.id);
        store.commandBarOpen = false;
        emit();
        return;
      }
      if (target === 'split') {
        const activeTab = getActiveTab(store);
        const tiled = collectPanes(activeTab.root);
        const targetId = tiled.some((p) => p.id === store.activePaneId)
          ? store.activePaneId
          : tiled[0]?.id;
        if (targetId) {
          recordHistory(store, parsed.url, parsed.title);
          await shell.splitPane(targetId, 'right', parsed.url);
          await shell.closeCommandBar();
          return;
        }
      }
      const activeId = store.activePaneId;
      if (activeId) {
        await shell.navigatePane(activeId, parsed.url);
      } else {
        await shell.createTab({ url: parsed.url });
      }
      await shell.closeCommandBar();
      return;
    }

    if (request.kind === 'action' && request.actionId) {
      const activeId = store.activePaneId;
      switch (request.actionId) {
        case 'toggle-tab-bar':
          await shell.toggleTabBar();
          break;
        case 'toggle-tab-bar-orientation':
          await shell.toggleTabBarOrientation();
          break;
        case 'toggle-pane-header-autohide':
          await shell.togglePaneHeaderAutoHide();
          break;
        case 'float-active-pane':
          if (activeId) {
            await shell.floatPane(activeId);
          }
          break;
        case 'dock-active-pane':
          if (activeId) {
            await shell.dockFloatingPane(activeId);
          }
          break;
        case 'split-right':
          if (activeId) {
            await shell.splitPane(activeId, 'right');
          }
          break;
        case 'split-down':
          if (activeId) {
            await shell.splitPane(activeId, 'bottom');
          }
          break;
        case 'new-tab':
          await shell.createTab();
          break;
        case 'focus-url':
          store.urlFocusCounter += 1;
          store.urlFocusRequestId = store.urlFocusCounter;
          break;
        case 'reload-pane':
          if (activeId) {
            await shell.reloadPane(activeId);
          }
          break;
        case 'hard-reload-pane':
          if (activeId) {
            await shell.reloadPane(activeId, { ignoreCache: true });
          }
          break;
        case 'toggle-bookmark':
          if (activeId) {
            await shell.toggleBookmark?.(activeId);
          }
          break;
        case 'devtools-companion-split':
          if (activeId) {
            await shell.toggleDevTools?.(activeId, 'companion-split');
          }
          break;
        case 'devtools-detached':
          if (activeId) {
            await shell.openDevTools?.(activeId, 'detached');
          }
          break;
        case 'close-pane':
          if (activeId) {
            await shell.closePane(activeId);
          }
          break;
        case 'open-settings':
          await shell.openSettings?.('general');
          break;
        case 'clear-current-site-data': {
          const location = activeId ? findPaneLocation(store, activeId) : null;
          if (location) {
            await shell.clearSiteData?.(location.pane.url, location.pane.id);
          }
          break;
        }
        case 'clear-browsing-data':
          await shell.openSettings?.('privacy');
          break;
        case 'toggle-zoom-pane':
          await shell.toggleZoomPane?.(activeId || undefined);
          break;
        case 'equalize-splits':
          await shell.equalizeSplits?.();
          break;
        case 'rotate-split':
          await shell.rotateSplit?.(activeId || undefined);
          break;
        case 'swap-pane-left':
          await shell.swapPane?.('left', activeId || undefined);
          break;
        case 'swap-pane-right':
          await shell.swapPane?.('right', activeId || undefined);
          break;
        case 'swap-pane-up':
          await shell.swapPane?.('up', activeId || undefined);
          break;
        case 'swap-pane-down':
          await shell.swapPane?.('down', activeId || undefined);
          break;
        case 'duplicate-pane':
          await shell.duplicatePane?.(activeId || undefined);
          break;
        case 'duplicate-tab':
          await shell.duplicateTab?.(store.activeTabId);
          break;
        case 'rename-tab': {
          await shell.requestTabRename?.(store.activeTabId);
          break;
        }
        case 'toggle-pin-tab': {
          const activeTab = getActiveTab(store);
          await shell.setTabPinned?.(activeTab.id, !activeTab.pinned);
          break;
        }
        case 'print-pane':
          if (activeId) {
            await shell.printPane?.(activeId);
          }
          break;
        case 'view-source':
          if (activeId) {
            await shell.viewPaneSource?.(activeId);
          }
          break;
        case 'copy-url':
          if (activeId) {
            await shell.copyPaneUrl?.(activeId);
          }
          break;
        case 'sleep-pane':
          if (activeId) {
            await shell.sleepPane?.(activeId);
          }
          break;
        case 'wake-pane':
          if (activeId) {
            await shell.wakePane?.(activeId);
          }
          break;
        case 'sleep-inactive-panes':
          await shell.sleepInactivePanesNow?.();
          break;
        case 'switch-profile':
          if (request.input) {
            await shell.switchProfile?.(request.input);
          } else {
            await shell.openTopPopover?.({
              kind: 'profile-switcher',
              placement: store.tabBarMode === 'side' ? 'side' : 'top',
            });
          }
          break;
        case 'new-profile-window':
          if (request.input) {
            await shell.openProfileWindow?.(request.input);
          } else if (store.profiles.length > 1) {
            await shell.openTopPopover?.({
              kind: 'profile-switcher',
              placement: store.tabBarMode === 'side' ? 'side' : 'top',
            });
          } else {
            await shell.openProfileWindow?.(store.activeProfileId);
          }
          break;
        case 'manage-profiles':
          await shell.openSettings?.('profiles');
          break;
        case 'open-passwords-settings':
          await shell.openSettings?.('passwords');
          break;
        case 'generate-password': {
          const generated = await shell.generatePassword?.();
          if (generated?.password) {
            if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
              try {
                await navigator.clipboard.writeText(generated.password);
              } catch {
                // Ignore clipboard errors in mock mode
              }
            }
            store.toasts = [
              ...store.toasts.slice(-3),
              {
                id: nextId('toast'),
                message: 'Strong password generated and copied',
                tone: 'success',
                createdAt: Date.now(),
              },
            ];
            emit();
          }
          break;
        }
        case 'check-for-updates':
          await shell.openSettings?.('about');
          await shell.checkForUpdates?.();
          break;
        case 'install-update':
          await shell.quitAndInstallUpdate?.();
          break;
        case 'translate-page':
          if (activeId) {
            await shell.translatePane?.(activeId);
          }
          break;
        case 'toggle-bilingual-translation':
          if (activeId) {
            const current = await shell.getPaneTranslationState?.(activeId);
            const isActive =
              current?.status === 'translated' ||
              current?.status === 'translating' ||
              current?.status === 'downloading-pack';
            if (!isActive) {
              await shell.translatePane?.(activeId, { mode: 'bilingual' });
            } else {
              const nextMode: TranslationDisplayMode =
                current?.mode === 'bilingual' ? 'replace' : 'bilingual';
              await shell.setPaneTranslationMode?.(activeId, nextMode);
            }
          }
          break;
        case 'show-original-page':
          if (activeId) {
            await shell.revertPaneTranslation?.(activeId);
          }
          break;
        default:
          break;
      }
      await shell.closeCommandBar();
    }
  };

  return {
    async getState() {
      return buildCommandSnapshot();
    },
    onStateChange(listener) {
      commandListeners.add(listener);
      return () => {
        commandListeners.delete(listener);
      };
    },
    async close() {
      await shell.closeCommandBar();
    },
    async execute(request) {
      await executeRequest(request);
    },
    async queryUrlSuggestions(query, paneId) {
      return (await shell.queryUrlSuggestions?.(query, paneId)) ?? [];
    },
    async toggleBookmark(paneId) {
      const target = paneId ?? store.activePaneId;
      if (target) {
        await shell.toggleBookmark?.(target);
      }
    },
  };
}

function buildDemoOverlaySnapshot(): DragOverlaySnapshot {
  const width = Math.max(640, Math.round(window.innerWidth || 1440));
  const height = Math.max(480, Math.round(window.innerHeight || 900));
  const inset = WINDOW_INSET;
  const workspace: Rect = {
    x: inset,
    y: inset,
    width: width - inset * 2,
    height: height - inset * 2,
  };
  const leftWidth = Math.round(workspace.width * 0.562);
  const rightX = workspace.x + leftWidth + GUTTER_SIZE;
  const rightWidth = Math.max(0, workspace.width - leftWidth - GUTTER_SIZE);
  const docsHeight = Math.round((workspace.height - GUTTER_SIZE) * 0.635);
  const articleHeight = Math.round((workspace.height - GUTTER_SIZE) * 0.498);
  const streamY = workspace.y + articleHeight + GUTTER_SIZE;
  const streamHeight = Math.max(0, workspace.height - articleHeight - GUTTER_SIZE);

  const docsRect: Rect = {
    x: workspace.x,
    y: workspace.y,
    width: leftWidth,
    height: docsHeight,
  };
  const sourceRect: Rect = {
    x: rightX,
    y: streamY,
    width: rightWidth,
    height: streamHeight,
  };
  const docsCenterX = docsRect.x + docsRect.width / 2;
  const docsCenterY = docsRect.y + docsRect.height / 2;
  const clusterLeft = docsCenterX - 56;
  const clusterTop = docsCenterY - 56;

  const halfWidth = Math.round((docsRect.width - GUTTER_SIZE) / 2);
  const previewRect: Rect = {
    x: docsRect.x + halfWidth + GUTTER_SIZE,
    y: docsRect.y,
    width: Math.max(0, docsRect.width - halfWidth - GUTTER_SIZE),
    height: docsRect.height,
  };
  const remainderRect: Rect = {
    x: docsRect.x,
    y: docsRect.y,
    width: halfWidth,
    height: docsRect.height,
  };

  const targets: DockTargetOption[] = [
    {
      kind: 'pane-top',
      targetPaneId: 'demo-docs',
      rect: { x: clusterLeft + 40, y: clusterTop, width: 32, height: 32 },
      active: false,
    },
    {
      kind: 'pane-left',
      targetPaneId: 'demo-docs',
      rect: { x: clusterLeft, y: clusterTop + 40, width: 32, height: 32 },
      active: false,
    },
    {
      kind: 'pane-swap',
      targetPaneId: 'demo-docs',
      rect: { x: clusterLeft + 40, y: clusterTop + 40, width: 32, height: 32 },
      active: false,
    },
    {
      kind: 'pane-right',
      targetPaneId: 'demo-docs',
      rect: { x: clusterLeft + 80, y: clusterTop + 40, width: 32, height: 32 },
      active: true,
    },
    {
      kind: 'pane-bottom',
      targetPaneId: 'demo-docs',
      rect: { x: clusterLeft + 40, y: clusterTop + 80, width: 32, height: 32 },
      active: false,
    },
    {
      kind: 'edge-left',
      rect: { x: 16, y: Math.round(height / 2 - 16), width: 32, height: 32 },
      active: false,
    },
    {
      kind: 'edge-right',
      rect: { x: width - 48, y: Math.round(height / 2 - 16), width: 32, height: 32 },
      active: false,
    },
    {
      kind: 'edge-top',
      rect: { x: Math.round(width / 2 - 16), y: 16, width: 32, height: 32 },
      active: false,
    },
    {
      kind: 'edge-bottom',
      rect: { x: Math.round(width / 2 - 16), y: height - 48, width: 32, height: 32 },
      active: false,
    },
  ];

  return {
    active: true,
    draggedPaneId: 'demo-stream',
    draggedTitle: 'Night Harbor · S1:E4',
    sourceRect,
    sourceReflowLabel: `Source · Article reflows to ${formatDimensions({
      width: rightWidth,
      height: workspace.height,
    })}`,
    pointer: { x: docsCenterX + 36, y: docsCenterY - 2 },
    hoveredPaneId: 'demo-docs',
    targets,
    activeDrop: {
      kind: 'pane-right',
      targetPaneId: 'demo-docs',
      previewRect,
      remainderRect,
      label: `Split right · ${formatDimensions(previewRect)}`,
    },
    shiftPressed: false,
    resolvedTheme: detectSystemTheme(),
  };
}

export function createMockOverlayBridge(): TildeOverlayBridge {
  let dragState: DragOverlaySnapshot | null = null;
  let usingDemo = true;
  const params = new URLSearchParams(window.location.search);
  if (!params.has('empty')) {
    dragState = buildDemoOverlaySnapshot();
  }
  const listeners = new Set<(state: DragOverlaySnapshot | null) => void>();
  const notify = (): void => {
    listeners.forEach((listener) => {
      try {
        listener(dragState);
      } catch (error) {
        console.error('[tilde mock] overlay listener failed', error);
      }
    });
  };

  const broadcast = createDragBroadcast();
  broadcast?.subscribe((state) => {
    usingDemo = false;
    dragState = state;
    notify();
  });

  if (typeof window !== 'undefined') {
    window.addEventListener('resize', () => {
      if (usingDemo && dragState) {
        dragState = buildDemoOverlaySnapshot();
        notify();
      }
    });
    subscribeSystemTheme((nextTheme) => {
      if (usingDemo && dragState) {
        dragState = { ...dragState, resolvedTheme: nextTheme };
        notify();
      }
    });
  }

  return {
    async getDragState() {
      return dragState;
    },
    onDragStateChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async updatePaneDrag(pointerX, pointerY, shiftPressed, altPressed = false) {
      if (!dragState || !dragState.active) {
        return;
      }
      dragState = {
        ...dragState,
        pointer: { x: pointerX, y: pointerY },
        shiftPressed,
        altPressed,
      };
      notify();
    },
    async endPaneDrag(_commit) {
      if (!dragState) {
        return;
      }
      dragState = null;
      notify();
    },
    async updateLinkDrag(pointerX, pointerY, altPressed = false) {
      if (!dragState || !dragState.active) {
        return;
      }
      dragState = {
        ...dragState,
        pointer: { x: pointerX, y: pointerY },
        altPressed,
      };
      notify();
    },
    async endLinkDrag(_commit, _payload) {
      if (!dragState) {
        return;
      }
      dragState = null;
      notify();
    },
  };
}
