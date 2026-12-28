/**
 * Per-profile Chrome Extension Runtime API Bridge for Tilde.
 *
 * Bridges Electron 45's missing/incomplete browser-shell Chrome Extension APIs
 * (`chrome.tabs`, `chrome.windows`, `chrome.extension.isAllowedFileSchemeAccess`,
 * `chrome.commands`, `chrome.fontSettings`) to Tilde's `Window > Tab > Pane`
 * multi-pane, multi-profile architecture:
 *
 * - **Pure-Node testable core:** URL pattern matching, `chrome.tabs.query`
 *   filtering, manifest command extraction, and RPC dispatching have zero
 *   top-level Electron value imports.
 * - **Strict per-profile isolation:** Every profile's Electron `Session` gets
 *   its own isolated bridge registration. RPCs from a profile's service workers
 *   or `chrome-extension://` frames ONLY see and control windows & browsing panes
 *   belonging to that exact `Session` / `profileId`.
 * - **Strict shell isolation:** `SHELL_SESSION_PARTITION` (`'tilde-shell'`) is
 *   explicitly rejected; shell chrome views and DevTools companion panes are
 *   never exposed as Chrome tabs.
 * - **MV3 Service Worker sandbox bootstrap:** Registers `extension-api-preload.js`
 *   for both `service-worker` and `frame` contexts scoped via
 *   `includeGlobs: ['chrome-extension://*']`, and provides a silent offscreen
 *   `WebContentsView` bootstrap so MV3 service workers run sandboxed preloads
 *   even when `--no-sandbox` is active (e.g. headless smoke checks).
 */

import type {
  BaseWindow,
  IpcMainInvokeEvent,
  Session,
  ServiceWorkerMain,
  WebContents,
} from 'electron';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  ChromeActionStateStore,
  colorStringToChromeRgba,
  type ChromeActionBadgeColorDetails,
  type ChromeActionBadgeTextDetails,
  type ChromeActionIconDetails,
  type ChromeActionPopupDetails,
  type ChromeActionTabDetails,
  type ChromeActionTitleDetails,
} from './chrome-action-store';
import {
  ChromeContextMenusRegistry,
  type ChromeContextMenuCreateProperties,
  type ChromeContextMenuId,
  type ChromeContextMenuOnClickData,
  type ChromeContextMenuUpdateProperties,
} from './chrome-context-menus';
import {
  ChromeCookiesBridge,
  type ChromeCookieGetAllDetails,
  type ChromeCookieGetDetails,
  type ChromeCookieRemoveDetails,
  type ChromeCookieSetDetails,
  type ElectronCookieSessionLike,
  type ElectronCookiesLike,
} from './chrome-cookies-bridge';
import {
  ChromeNotificationsBridge,
  type ChromeNotificationOptions,
  type ElectronNotificationConstructor,
} from './chrome-notifications';
import {
  ChromeNativeMessagingManager,
  type NativeMessagingOwnerKey,
} from './chrome-native-messaging';
import { ChromeWebNavigationTracker } from './chrome-web-navigation';
import { resolvePathInsideExtension } from './manifest';

export const CHROME_EXT_RPC_CHANNEL = 'tilde:ext-api:rpc';
export const CHROME_EXT_EVENT_CHANNEL = 'tilde:ext-api:event';
export const CHROME_WINDOW_ID_NONE = -1;
export const CHROME_WINDOW_ID_CURRENT = -2;

const SHELL_PARTITION_NAME = 'tilde-shell';
const EXTENSION_ORIGIN_PREFIX = 'chrome-extension://';

export interface ChromeMutedInfo {
  muted: boolean;
  reason?: 'user' | 'capture' | 'extension';
}

export interface ChromeTabInfo {
  id: number;
  index: number;
  windowId: number;
  active: boolean;
  highlighted: boolean;
  selected: boolean;
  pinned: boolean;
  audible: boolean;
  discarded: boolean;
  autoDiscardable: boolean;
  mutedInfo: ChromeMutedInfo;
  incognito: boolean;
  status: 'loading' | 'complete';
  url: string;
  pendingUrl?: string;
  title: string;
  favIconUrl?: string;
  width?: number;
  height?: number;
  groupId: number;
}

export interface ChromeTabsQueryInfo {
  active?: boolean;
  pinned?: boolean;
  audible?: boolean;
  muted?: boolean;
  highlighted?: boolean;
  discarded?: boolean;
  autoDiscardable?: boolean;
  currentWindow?: boolean;
  lastFocusedWindow?: boolean;
  status?: 'loading' | 'complete';
  title?: string;
  url?: string | string[];
  windowId?: number;
  windowType?: 'normal' | 'popup' | 'panel' | 'app' | 'devtools';
  index?: number;
}

export interface ChromeTabsCreateProperties {
  windowId?: number;
  index?: number;
  url?: string;
  active?: boolean;
  selected?: boolean;
  pinned?: boolean;
  openerTabId?: number;
}

export interface ChromeTabsUpdateProperties {
  url?: string;
  active?: boolean;
  highlighted?: boolean;
  selected?: boolean;
  pinned?: boolean;
  muted?: boolean;
  autoDiscardable?: boolean;
}

export interface ChromeTabsCaptureVisibleTabOptions {
  format?: 'jpeg' | 'png';
  quality?: number;
}

export interface ChromeTabsMoveProperties {
  windowId?: number;
  index: number;
}

export interface ChromeTabsHighlightInfo {
  windowId?: number;
  tabs: number | number[];
}

export interface ChromeTabsInjectDetails {
  code?: string;
  file?: string;
  allFrames?: boolean;
  frameId?: number;
  matchAboutBlank?: boolean;
  runAt?: 'document_start' | 'document_end' | 'document_idle';
  cssOrigin?: 'author' | 'user';
}

export interface ChromePlatformInfo {
  os: 'mac' | 'win' | 'android' | 'cros' | 'linux' | 'openbsd' | 'fuchsia';
  arch: 'arm' | 'arm64' | 'x86-32' | 'x86-64' | 'mips' | 'mips64';
  nacl_arch: 'arm' | 'arm64' | 'x86-32' | 'x86-64' | 'mips' | 'mips64';
}

export interface ChromeWindowInfo {
  id: number;
  focused: boolean;
  top?: number;
  left?: number;
  width?: number;
  height?: number;
  tabs?: ChromeTabInfo[];
  incognito: boolean;
  type: 'normal' | 'popup' | 'panel' | 'app' | 'devtools';
  state: 'normal' | 'minimized' | 'maximized' | 'fullscreen' | 'locked-fullscreen';
  alwaysOnTop: boolean;
}

export interface ChromeWindowsQueryOptions {
  populate?: boolean;
  windowTypes?: Array<'normal' | 'popup' | 'panel' | 'app' | 'devtools'>;
}

export interface ChromeWindowsCreateData {
  url?: string | string[];
  tabId?: number;
  left?: number;
  top?: number;
  width?: number;
  height?: number;
  focused?: boolean;
  incognito?: boolean;
  type?: 'normal' | 'popup' | 'panel';
  state?: 'normal' | 'minimized' | 'maximized' | 'fullscreen';
}

export interface ChromeWindowsUpdateInfo {
  left?: number;
  top?: number;
  width?: number;
  height?: number;
  focused?: boolean;
  drawAttention?: boolean;
  state?: 'normal' | 'minimized' | 'maximized' | 'fullscreen';
}

export interface ChromeCommandInfo {
  name: string;
  description?: string;
  shortcut?: string;
}

export interface ChromeFontName {
  fontId: string;
  displayName: string;
}

export interface ChromeExtensionBridgeEvent {
  event: string;
  args: unknown[];
}

export interface ChromeBridgeExtensionMetadata {
  id: string;
  name: string;
  path?: string;
  iconDataUrl?: string;
  actionTitle?: string;
  defaultPopup?: string;
  optionsPage?: string;
  optionsUrl?: string;
  permissions?: string[];
  hostPermissions?: string[];
  commands?: ChromeCommandInfo[];
  allowFileAccess?: boolean;
}

export interface ChromeExtensionWindowHost {
  readonly windowId: number;
  readonly profileId: string;
  isDestroyed(): boolean;
  getBrowsingSession(): unknown;
  getHostBaseWindow?(): BaseWindow | null;
  getChromeTabs(): ChromeTabInfo[];
  getChromeWindowInfo(populate: boolean, focused: boolean): ChromeWindowInfo;
  createChromeTab(props: ChromeTabsCreateProperties): ChromeTabInfo | null;
  updateChromeTab(tabId: number, props: ChromeTabsUpdateProperties): ChromeTabInfo | null;
  removeChromeTab(tabId: number): boolean;
  reloadChromeTab(tabId: number, bypassCache?: boolean): boolean;
  focusChromeWindow(): void;
  updateChromeWindow(updateInfo: ChromeWindowsUpdateInfo): ChromeWindowInfo;
  closeChromeWindow(): void;
  // Optional expanded Chrome Extension runtime callbacks (all have clean fallbacks).
  getTabWebContents?(tabId: number): WebContents | null;
  goBackChromeTab?(tabId: number): boolean;
  goForwardChromeTab?(tabId: number): boolean;
  duplicateChromeTab?(tabId: number): ChromeTabInfo | null;
  moveChromeTab?(tabId: number, moveProps: ChromeTabsMoveProperties): ChromeTabInfo | null;
  highlightChromeTabs?(tabIndices: number[]): ChromeWindowInfo | null;
  discardChromeTab?(tabId: number): ChromeTabInfo | null;
  getChromeTabZoom?(tabId: number): number | null;
  setChromeTabZoom?(tabId: number, zoomFactor: number): boolean;
  captureVisibleChromeTab?(options?: ChromeTabsCaptureVisibleTabOptions): Promise<string> | string;
  insertChromeTabCss?(
    tabId: number,
    css: string,
    details?: ChromeTabsInjectDetails,
  ): Promise<string | void> | string | void;
  removeChromeTabCss?(
    tabId: number,
    css: string,
    details?: ChromeTabsInjectDetails,
  ): Promise<void> | void;
  executeChromeTabScript?(
    tabId: number,
    code: string,
    details?: ChromeTabsInjectDetails,
  ): Promise<unknown[]> | unknown[];
  openExtensionActionPopup?(extensionId: string, windowId?: number): Promise<boolean> | boolean;
  openExtensionOptionsPage?(
    extensionId: string,
    optionsUrl: string,
  ): Promise<ChromeTabInfo | null> | ChromeTabInfo | null;
}

/** Canonical host adapter type alias for MainWindow / test adapters. */
export type ChromeExtensionHostAdapter = ChromeExtensionWindowHost;

export interface ChromeWebNavigationBridgeInput {
  kind:
    | 'will-navigate'
    | 'did-start-navigation'
    | 'did-navigate'
    | 'dom-ready'
    | 'did-finish-load'
    | 'did-fail-load'
    | 'did-navigate-in-page';
  tabId: number;
  url: string;
  isMainFrame?: boolean;
  isInPlace?: boolean;
  frameProcessId?: number;
  frameRoutingId?: number;
  processId?: number;
  errorCode?: number;
  errorDescription?: string;
  timeStamp?: number;
}

export interface ChromeExtensionRpcCaller {
  extensionId: string | null;
  currentWindowId: number | null;
  profileId?: string;
  senderTabId?: number | null;
  senderWebContentsId?: number | null;
  senderWebContents?: WebContents | null;
  senderServiceWorkerVersionId?: number | null;
}

export interface AttachExtensionBridgeSessionOptions {
  profileId?: string;
  preloadPath?: string;
  getExtensionCommands?: (extensionId: string) => ChromeCommandInfo[];
  getExtensionInfo?: (extensionId: string) => ChromeBridgeExtensionMetadata | null | undefined;
  actionStore?: ChromeActionStateStore;
  contextMenus?: ChromeContextMenusRegistry;
  cookiesBridge?: ChromeCookiesBridge | null;
  cookies?: ElectronCookiesLike;
  webNavigation?: ChromeWebNavigationTracker;
  notifications?: ChromeNotificationsBridge;
  NotificationCtor?: ElectronNotificationConstructor | null;
  nativeMessaging?: ChromeNativeMessagingManager;
  log?: (message: string) => void;
}

export const MACOS_SYSTEM_FONTS: readonly ChromeFontName[] = Object.freeze([
  { fontId: 'American Typewriter', displayName: 'American Typewriter' },
  { fontId: 'Arial', displayName: 'Arial' },
  { fontId: 'Avenir', displayName: 'Avenir' },
  { fontId: 'Avenir Next', displayName: 'Avenir Next' },
  { fontId: 'Baskerville', displayName: 'Baskerville' },
  { fontId: 'Charter', displayName: 'Charter' },
  { fontId: 'Courier New', displayName: 'Courier New' },
  { fontId: 'Futura', displayName: 'Futura' },
  { fontId: 'Geneva', displayName: 'Geneva' },
  { fontId: 'Georgia', displayName: 'Georgia' },
  { fontId: 'Gill Sans', displayName: 'Gill Sans' },
  { fontId: 'Helvetica', displayName: 'Helvetica' },
  { fontId: 'Helvetica Neue', displayName: 'Helvetica Neue' },
  { fontId: 'Hiragino Sans', displayName: 'Hiragino Sans' },
  { fontId: 'Inter', displayName: 'Inter' },
  { fontId: 'Lucida Grande', displayName: 'Lucida Grande' },
  { fontId: 'Menlo', displayName: 'Menlo' },
  { fontId: 'Monaco', displayName: 'Monaco' },
  { fontId: 'New York', displayName: 'New York' },
  { fontId: 'Open Sans', displayName: 'Open Sans' },
  { fontId: 'Optima', displayName: 'Optima' },
  { fontId: 'Palatino', displayName: 'Palatino' },
  { fontId: 'PingFang SC', displayName: 'PingFang SC' },
  { fontId: 'SF Mono', displayName: 'SF Mono' },
  { fontId: 'SF Pro', displayName: 'SF Pro' },
  { fontId: 'San Francisco', displayName: 'San Francisco' },
  { fontId: 'Times New Roman', displayName: 'Times New Roman' },
  { fontId: 'Trebuchet MS', displayName: 'Trebuchet MS' },
  { fontId: 'Verdana', displayName: 'Verdana' },
]);

// ---------------------------------------------------------------------------
// Pure, testable Chrome extension helpers
// ---------------------------------------------------------------------------

/** Extracts the 32-char extension ID from a `chrome-extension://<id>/...` URL. */
export function extractExtensionIdFromUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  if (!rawUrl.toLowerCase().startsWith(EXTENSION_ORIGIN_PREFIX)) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'chrome-extension:') return null;
    const host = parsed.hostname.trim().toLowerCase();
    return host.length > 0 ? host : null;
  } catch {
    return null;
  }
}

/** Normalizes a `chrome.tabs.remove` argument (`number | number[]`) into unique valid tab IDs. */
export function normalizeTabIds(input: unknown): number[] {
  const raw = Array.isArray(input) ? input : [input];
  const seen = new Set<number>();
  const out: number[] = [];
  for (const item of raw) {
    if (typeof item === 'number' && Number.isInteger(item) && item > 0 && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

/** Escapes a string literal for safe inclusion inside a RegExp. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Matches a URL against a Chromium match pattern (`<all_urls>`, `*://*.example.com/*`,
 * `https://example.com/path*`, or exact URLs).
 */
export function matchesChromeUrlPattern(url: string, pattern: string): boolean {
  if (!url || !pattern) return false;
  const trimmed = pattern.trim();
  if (!trimmed) return false;
  if (trimmed === '<all_urls>' || trimmed === '*') return true;

  const schemeSep = trimmed.indexOf('://');
  if (schemeSep === -1) {
    // Simple glob match fallback for non-hierarchical schemes (e.g. `about:*`).
    const re = new RegExp(`^${trimmed.split('*').map(escapeRegExp).join('.*')}$`, 'i');
    return re.test(url);
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return false;
  }

  const patternScheme = trimmed.slice(0, schemeSep).toLowerCase();
  const urlScheme = parsedUrl.protocol.replace(/:$/, '').toLowerCase();
  if (patternScheme === '*') {
    if (urlScheme !== 'http' && urlScheme !== 'https') return false;
  } else if (patternScheme !== urlScheme) {
    return false;
  }

  const rest = trimmed.slice(schemeSep + 3);
  const slashIdx = rest.indexOf('/');
  const patternHost = (slashIdx === -1 ? rest : rest.slice(0, slashIdx)).toLowerCase();
  const patternPath = slashIdx === -1 ? '/*' : rest.slice(slashIdx);

  const urlHost = parsedUrl.hostname.toLowerCase();
  if (patternHost && patternHost !== '*') {
    if (patternHost.startsWith('*.')) {
      const baseDomain = patternHost.slice(2);
      if (urlHost !== baseDomain && !urlHost.endsWith(`.${baseDomain}`)) {
        return false;
      }
    } else {
      const hostWithoutPort = patternHost.includes(':')
        ? patternHost.split(':', 1)[0]
        : patternHost;
      if (urlHost !== hostWithoutPort) {
        return false;
      }
    }
  }

  const fullPath = `${parsedUrl.pathname}${parsedUrl.search}`;
  const pathRegex = new RegExp(`^${patternPath.split('*').map(escapeRegExp).join('.*')}$`);
  return pathRegex.test(fullPath);
}

/**
 * Evaluates a `chrome.tabs.query(queryInfo)` filter against a `ChromeTabInfo`
 * snapshot, respecting `active`, `currentWindow`, `lastFocusedWindow`,
 * `windowId`, `windowType`, `url`, `title`, `status`, `pinned`, `audible`,
 * `muted`, `highlighted`, `discarded`, `autoDiscardable`, and `index`.
 */
export function matchesChromeTabQuery(
  tab: ChromeTabInfo,
  query: ChromeTabsQueryInfo | null | undefined,
  context: {
    currentWindowId: number | null;
    lastFocusedWindowId: number | null;
    windowType?: 'normal' | 'popup' | 'panel' | 'app' | 'devtools';
  },
): boolean {
  if (!query || typeof query !== 'object') return true;

  if (typeof query.active === 'boolean' && tab.active !== query.active) return false;
  if (typeof query.pinned === 'boolean' && tab.pinned !== query.pinned) return false;
  if (typeof query.audible === 'boolean' && tab.audible !== query.audible) return false;
  if (typeof query.muted === 'boolean' && tab.mutedInfo.muted !== query.muted) return false;
  if (typeof query.highlighted === 'boolean' && tab.highlighted !== query.highlighted) {
    return false;
  }
  if (typeof query.discarded === 'boolean' && tab.discarded !== query.discarded) return false;
  if (
    typeof query.autoDiscardable === 'boolean' &&
    tab.autoDiscardable !== query.autoDiscardable
  ) {
    return false;
  }
  if (typeof query.status === 'string' && tab.status !== query.status) return false;
  if (typeof query.index === 'number' && tab.index !== query.index) return false;

  const effectiveWindowType = context.windowType ?? 'normal';
  if (typeof query.windowType === 'string' && query.windowType !== effectiveWindowType) {
    return false;
  }

  if (typeof query.windowId === 'number') {
    const targetWindowId =
      query.windowId === CHROME_WINDOW_ID_CURRENT
        ? (context.currentWindowId ?? context.lastFocusedWindowId)
        : query.windowId;
    if (targetWindowId === null || tab.windowId !== targetWindowId) return false;
  }

  if (query.currentWindow === true) {
    const targetWindowId = context.currentWindowId ?? context.lastFocusedWindowId;
    if (targetWindowId === null || tab.windowId !== targetWindowId) return false;
  } else if (query.currentWindow === false) {
    const targetWindowId = context.currentWindowId ?? context.lastFocusedWindowId;
    if (targetWindowId !== null && tab.windowId === targetWindowId) return false;
  }

  if (query.lastFocusedWindow === true) {
    if (context.lastFocusedWindowId === null || tab.windowId !== context.lastFocusedWindowId) {
      return false;
    }
  } else if (query.lastFocusedWindow === false) {
    if (context.lastFocusedWindowId !== null && tab.windowId === context.lastFocusedWindowId) {
      return false;
    }
  }

  if (typeof query.title === 'string' && query.title.length > 0) {
    const titleRe = new RegExp(
      `^${query.title.split('*').map(escapeRegExp).join('.*')}$`,
      'i',
    );
    if (!titleRe.test(tab.title)) return false;
  }

  if (query.url !== undefined) {
    const patterns = Array.isArray(query.url) ? query.url : [query.url];
    const nonEmpty = patterns.filter((p): p is string => typeof p === 'string' && p.length > 0);
    if (nonEmpty.length > 0 && !nonEmpty.some((pattern) => matchesChromeUrlPattern(tab.url, pattern))) {
      return false;
    }
  }

  return true;
}

/** Extracts `chrome.commands.Command[]` entries from a parsed `manifest.json` object. */
export function extractManifestCommands(
  rawManifest: Record<string, unknown>,
  resolveLocalized?: (value: string) => string,
): ChromeCommandInfo[] {
  const rawCommands = rawManifest.commands;
  if (!rawCommands || typeof rawCommands !== 'object' || Array.isArray(rawCommands)) {
    return [];
  }
  const commands: ChromeCommandInfo[] = [];
  for (const [name, entry] of Object.entries(rawCommands as Record<string, unknown>)) {
    if (!name || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const rawDesc = typeof rec.description === 'string' ? rec.description : '';
    const description = rawDesc && resolveLocalized ? resolveLocalized(rawDesc) : rawDesc;
    let shortcut = '';
    if (rec.suggested_key && typeof rec.suggested_key === 'object' && !Array.isArray(rec.suggested_key)) {
      const sk = rec.suggested_key as Record<string, unknown>;
      const macKey = typeof sk.mac === 'string' ? sk.mac.trim() : '';
      const defaultKey = typeof sk.default === 'string' ? sk.default.trim() : '';
      shortcut = macKey || defaultKey;
    } else if (typeof rec.suggested_key === 'string') {
      shortcut = rec.suggested_key.trim();
    }
    commands.push({
      name,
      description,
      shortcut,
    });
  }
  return commands;
}

/** Checks whether a manifest declares an MV3 background service worker. */
export function manifestHasServiceWorker(rawManifest: Record<string, unknown>): boolean {
  const bg = rawManifest.background;
  if (!bg || typeof bg !== 'object' || Array.isArray(bg)) return false;
  const sw = (bg as Record<string, unknown>).service_worker;
  return typeof sw === 'string' && sw.trim().length > 0;
}

/** Default compiled path of `extension-api-preload.js` relative to `dist/main/extensions/`. */
export function resolveDefaultExtensionApiPreloadPath(): string {
  return path.resolve(__dirname, '../../preload/extension-api-preload.js');
}

/** Returns Chrome `runtime.getPlatformInfo()` metadata for the current macOS process. */
export function getChromePlatformInfo(): ChromePlatformInfo {
  const arch: ChromePlatformInfo['arch'] = process.arch === 'arm64' ? 'arm64' : 'x86-64';
  return {
    os: 'mac',
    arch,
    nacl_arch: arch,
  };
}

const RESTRICTED_INJECTION_SCHEMES = new Set([
  'chrome:',
  'chrome-extension:',
  'devtools:',
  'tilde:',
  'javascript:',
  'view-source:',
  'data:',
  'about:',
]);

/**
 * Enforces Chrome-spec host / `activeTab` / `file://` permission checks before
 * `tabs.executeScript`, `tabs.insertCSS`, or `tabs.removeCSS` runs against a tab.
 */
export function canExtensionInjectIntoUrl(
  rawUrl: string | null | undefined,
  meta: ChromeBridgeExtensionMetadata | null | undefined,
  options: { isActiveTab?: boolean } = {},
): { allowed: boolean; reason?: string } {
  if (!rawUrl || typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { allowed: false, reason: 'Cannot access a tab with an empty URL.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { allowed: false, reason: `Cannot access invalid URL: "${rawUrl}".` };
  }

  const protocol = parsed.protocol.toLowerCase();
  if (RESTRICTED_INJECTION_SCHEMES.has(protocol)) {
    return { allowed: false, reason: `Cannot access a ${protocol}// URL.` };
  }

  const perms = new Set(meta?.permissions ?? []);
  const hostPatterns: string[] = [];
  for (const pattern of meta?.hostPermissions ?? []) {
    if (typeof pattern === 'string' && pattern.trim()) hostPatterns.push(pattern.trim());
  }
  // MV2 manifests may list host patterns inside `permissions`.
  for (const entry of meta?.permissions ?? []) {
    if (typeof entry === 'string' && (entry === '<all_urls>' || entry.includes('://'))) {
      hostPatterns.push(entry.trim());
    }
  }

  if (protocol === 'file:') {
    if (meta?.allowFileAccess !== true) {
      return {
        allowed: false,
        reason: 'Cannot access a file:// URL without explicit file scheme permission.',
      };
    }
    const matchesFilePattern = hostPatterns.some((pattern) => {
      const lower = pattern.toLowerCase();
      if (lower === '<all_urls>') return true;
      if (!lower.startsWith('file://')) return false;
      return matchesChromeUrlPattern(parsed.toString(), pattern);
    });
    if (!matchesFilePattern) {
      return {
        allowed: false,
        reason: `Extension lacks host permission for file URL "${parsed.toString()}".`,
      };
    }
    return { allowed: true };
  }

  if (protocol !== 'http:' && protocol !== 'https:') {
    return { allowed: false, reason: `Cannot access unsupported URL scheme "${protocol}".` };
  }

  const hasMatchingHost = hostPatterns.some((pattern) =>
    matchesChromeUrlPattern(parsed.toString(), pattern),
  );
  if (hasMatchingHost) {
    return { allowed: true };
  }
  if (perms.has('activeTab') && options.isActiveTab === true) {
    return { allowed: true };
  }
  return {
    allowed: false,
    reason: `Cannot access contents of url "${parsed.toString()}". Extension manifest must request permission to access this host.`,
  };
}

// ---------------------------------------------------------------------------
// Electron runtime helpers (lazy require so this module stays pure-Node testable)
// ---------------------------------------------------------------------------

interface ElectronBridgeRuntime {
  ipcMain: {
    handle(
      channel: string,
      listener: (event: IpcMainInvokeEvent, method: string, args: unknown[]) => unknown,
    ): void;
    removeHandler?(channel: string): void;
  };
  BrowserWindow?: {
    fromWebContents(wc: WebContents): { getParentWindow?: () => BaseWindow | null } | null;
  };
  WebContentsView?: new (options: {
    webPreferences?: Record<string, unknown>;
  }) => {
    webContents: WebContents;
  };
  session?: {
    fromPartition(partition: string): Session;
  };
}

function loadElectronBridgeRuntime(): ElectronBridgeRuntime | null {
  if (!process.versions?.electron) return null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require('electron') as Partial<ElectronBridgeRuntime>;
    if (!electron.ipcMain) return null;
    return electron as ElectronBridgeRuntime;
  } catch {
    return null;
  }
}

function isShellSessionObject(targetSession: unknown): boolean {
  if (!targetSession || typeof targetSession !== 'object') return false;
  const ses = targetSession as { getStoragePath?: () => string | null };
  if (typeof ses.getStoragePath === 'function') {
    try {
      const storagePath = ses.getStoragePath();
      if (storagePath) {
        const segments = path
          .normalize(storagePath)
          .split(/[\\/]+/)
          .filter(Boolean)
          .map((s) => s.toLowerCase());
        if (
          segments.length >= 2 &&
          segments[segments.length - 2] === 'partitions' &&
          segments[segments.length - 1] === SHELL_PARTITION_NAME
        ) {
          return true;
        }
      }
    } catch {
      // ignore
    }
  }
  const electron = loadElectronBridgeRuntime();
  if (electron?.session) {
    try {
      const shellSes = electron.session.fromPartition(SHELL_PARTITION_NAME);
      if (shellSes === targetSession) return true;
    } catch {
      // ignore
    }
  }
  return false;
}

/** Returns true when `targetSession` belongs to Tilde's isolated shell partition. */
export function isIsolatedShellSession(targetSession: unknown): boolean {
  if (!targetSession || typeof targetSession !== 'object') return false;
  const candidate = targetSession as { partition?: unknown };
  if (typeof candidate.partition === 'string') {
    const normalized = candidate.partition.trim().toLowerCase();
    if (normalized === SHELL_PARTITION_NAME || normalized === `persist:${SHELL_PARTITION_NAME}`) {
      return true;
    }
  }
  return isShellSessionObject(targetSession);
}

// ---------------------------------------------------------------------------
// Per-session & multi-window Chrome Extension API Bridge Registry
// ---------------------------------------------------------------------------

interface TrackedNativePort {
  readonly portId: string;
  readonly hostName: string;
  readonly extensionId: string;
  readonly ownerKey?: NativeMessagingOwnerKey;
  readonly senderWebContentsId: number | null;
  readonly senderWebContents: WebContents | null;
  readonly senderServiceWorkerVersionId: number | null;
}

interface SessionBridgeAttachment {
  readonly session: unknown;
  profileId?: string;
  readonly preloadIds: string[];
  readonly commandProviders: Set<(extensionId: string) => ChromeCommandInfo[]>;
  readonly extensionInfoProviders: Set<
    (extensionId: string) => ChromeBridgeExtensionMetadata | null | undefined
  >;
  readonly extensionFrames: Set<WebContents>;
  readonly boundServiceWorkers: WeakSet<object>;
  readonly activeServiceWorkers: Map<number, ServiceWorkerMain>;
  actionStore: ChromeActionStateStore;
  ownsActionStore: boolean;
  contextMenus: ChromeContextMenusRegistry;
  ownsContextMenus: boolean;
  cookiesBridge: ChromeCookiesBridge | null;
  ownsCookiesBridge: boolean;
  webNavigation: ChromeWebNavigationTracker;
  ownsWebNavigation: boolean;
  notifications: ChromeNotificationsBridge;
  ownsNotifications: boolean;
  nativeMessaging: ChromeNativeMessagingManager;
  ownsNativeMessaging: boolean;
  readonly nativePorts: Map<string, TrackedNativePort>;
  readonly trackedDestroySenders: WeakSet<object>;
  unsubCookiesChanged: (() => void) | null;
  unsubWebNavigation: (() => void) | null;
  unsubNotifications: (() => void) | null;
  /** Tracks Electron `insertCSS` keys per extensionId -> tabId -> cssContent -> keys[]. */
  readonly insertedCssKeys: Map<string, Map<number, Map<string, string[]>>>;
  detachServiceWorkerListener: (() => void) | null;
  refCount: number;
  log: (message: string) => void;
}

export class ChromeExtensionBridgeRegistry {
  private readonly hosts = new Map<number, ChromeExtensionWindowHost>();
  private focusOrder: number[] = [];
  private readonly sessions = new Map<unknown, SessionBridgeAttachment>();
  private readonly frameParentWindowIds = new WeakMap<object, number>();
  private ipcRegistered = false;

  /** Registers a live `MainWindow` host so extensions in its profile session can query/control its panes. */
  registerWindowHost(host: ChromeExtensionWindowHost): () => void {
    this.hosts.set(host.windowId, host);
    this.promoteFocus(host.windowId);
    const ses = host.getBrowsingSession();
    if (ses) {
      this.broadcastEvent(ses, 'windows.onCreated', [host.getChromeWindowInfo(false, true)]);
    }
    return () => {
      this.unregisterWindowHost(host.windowId);
    };
  }

  unregisterWindowHost(windowId: number): void {
    const existing = this.hosts.get(windowId);
    if (!existing) return;
    this.hosts.delete(windowId);
    this.focusOrder = this.focusOrder.filter((id) => id !== windowId);
    const ses = existing.getBrowsingSession();
    if (ses) {
      this.broadcastEvent(ses, 'windows.onRemoved', [windowId]);
    }
  }

  /** Marks `windowId` as the most recently focused window for its profile session. */
  setWindowFocused(windowId: number): void {
    const host = this.hosts.get(windowId);
    if (!host || host.isDestroyed()) return;
    this.promoteFocus(windowId);
    const ses = host.getBrowsingSession();
    if (ses) {
      this.broadcastEvent(ses, 'windows.onFocusChanged', [windowId]);
    }
  }

  /**
   * Associates a `chrome-extension://` frame (e.g., an action popup `WebContents`)
   * with its owning profile session and parent `MainWindow` ID so `currentWindow: true`
   * targets the parent window accurately and live tab events reach the popup.
   */
  registerExtensionFrame(
    targetSession: unknown,
    webContents: WebContents,
    parentWindowId?: number | null,
  ): () => void {
    if (typeof parentWindowId === 'number' && Number.isInteger(parentWindowId)) {
      this.frameParentWindowIds.set(webContents, parentWindowId);
    }
    const attachment = targetSession ? this.sessions.get(targetSession) : undefined;
    if (attachment) {
      attachment.extensionFrames.add(webContents);
    }
    let cleaned = false;
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      if (attachment) {
        attachment.extensionFrames.delete(webContents);
        this.cleanupNativePortsForWebContents(attachment, webContents);
      }
    };
    try {
      webContents.once('destroyed', cleanup);
    } catch {
      // ignore in mock environments
    }
    return cleanup;
  }

  /**
   * Attaches the Chrome Extension API preload scripts (`service-worker` + `frame`)
   * and IPC handlers to a profile browsing `Session`.
   *
   * Strictly refuses `SHELL_SESSION_PARTITION` so shell views stay isolated.
   * Reference-counted per session so multiple callers share one registration cleanly.
   */
  attachSession(
    targetSession: unknown,
    options: AttachExtensionBridgeSessionOptions = {},
  ): () => void {
    if (!targetSession || typeof targetSession !== 'object') {
      return () => undefined;
    }
    const log = options.log ?? ((msg: string) => console.log(`[tilde:ext-bridge] ${msg}`));
    if (isIsolatedShellSession(targetSession)) {
      log('refusing to attach Chrome extension API bridge to isolated shell session');
      return () => undefined;
    }

    let attachment = this.sessions.get(targetSession);
    if (!attachment) {
      const resolveExtInfo = (extId: string): ChromeBridgeExtensionMetadata | null => {
        const current = this.sessions.get(targetSession);
        if (!current) return null;
        return this.resolveExtensionMetadata(current, extId);
      };

      const actionStore =
        options.actionStore ??
        new ChromeActionStateStore({
          profileId: options.profileId,
          resolveExtensionDir: (extId) => resolveExtInfo(extId)?.path,
          getExtensionDefaults: (extId) => {
            const info = resolveExtInfo(extId);
            if (!info) return null;
            return {
              extensionDir: info.path,
              actionTitle: info.actionTitle,
              defaultPopup: info.defaultPopup,
              iconDataUrl: info.iconDataUrl,
            };
          },
        });
      const contextMenus =
        options.contextMenus ??
        new ChromeContextMenusRegistry({
          profileId: options.profileId,
          getExtensionInfo: (extId) => {
            const info = resolveExtInfo(extId);
            if (!info) return null;
            return {
              name: info.name,
              ...(info.iconDataUrl ? { iconDataUrl: info.iconDataUrl } : {}),
            };
          },
        });
      const webNavigation =
        options.webNavigation ??
        new ChromeWebNavigationTracker({
          profileId: options.profileId,
        });
      const notifications =
        options.notifications ??
        new ChromeNotificationsBridge({
          profileId: options.profileId,
          NotificationCtor: options.NotificationCtor,
          resolveExtensionDir: (extId) => resolveExtInfo(extId)?.path,
        });
      const nativeMessaging =
        options.nativeMessaging ??
        new ChromeNativeMessagingManager({
          log,
        });

      let cookiesBridge: ChromeCookiesBridge | null = null;
      let ownsCookiesBridge = false;
      if (options.cookiesBridge !== undefined) {
        cookiesBridge = options.cookiesBridge;
      } else {
        const cookiesAdapter =
          options.cookies ?? (targetSession as Partial<ElectronCookieSessionLike>).cookies;
        if (
          cookiesAdapter &&
          typeof cookiesAdapter.get === 'function' &&
          typeof cookiesAdapter.set === 'function' &&
          typeof cookiesAdapter.remove === 'function'
        ) {
          cookiesBridge = new ChromeCookiesBridge({
            session: options.cookies ? undefined : (targetSession as ElectronCookieSessionLike),
            cookies: cookiesAdapter as ElectronCookiesLike,
            profileId: options.profileId,
            getTabIds: () =>
              this.getHostsForSession(targetSession).flatMap((h) =>
                h.getChromeTabs().map((t) => t.id),
              ),
          });
          ownsCookiesBridge = true;
        }
      }

      attachment = {
        session: targetSession,
        profileId: options.profileId,
        preloadIds: [],
        commandProviders: new Set(),
        extensionInfoProviders: new Set(),
        extensionFrames: new Set(),
        boundServiceWorkers: new WeakSet(),
        activeServiceWorkers: new Map(),
        actionStore,
        ownsActionStore: !options.actionStore,
        contextMenus,
        ownsContextMenus: !options.contextMenus,
        cookiesBridge,
        ownsCookiesBridge,
        webNavigation,
        ownsWebNavigation: !options.webNavigation,
        notifications,
        ownsNotifications: !options.notifications,
        nativeMessaging,
        ownsNativeMessaging: !options.nativeMessaging,
        nativePorts: new Map(),
        trackedDestroySenders: new WeakSet(),
        unsubCookiesChanged: null,
        unsubWebNavigation: null,
        unsubNotifications: null,
        insertedCssKeys: new Map(),
        detachServiceWorkerListener: null,
        refCount: 0,
        log,
      };
      this.bindCoreRuntimeEventForwarders(attachment);
      this.sessions.set(targetSession, attachment);
      this.installSessionHooks(attachment, options.preloadPath);
    } else {
      if (options.profileId && !attachment.profileId) {
        attachment.profileId = options.profileId;
      }
      if (options.actionStore && attachment.actionStore !== options.actionStore) {
        if (attachment.ownsActionStore) {
          attachment.actionStore.dispose();
        }
        attachment.actionStore = options.actionStore;
        attachment.ownsActionStore = false;
      }
      if (options.contextMenus && attachment.contextMenus !== options.contextMenus) {
        if (attachment.ownsContextMenus) {
          attachment.contextMenus.dispose();
        }
        attachment.contextMenus = options.contextMenus;
        attachment.ownsContextMenus = false;
      }
      if (options.webNavigation && attachment.webNavigation !== options.webNavigation) {
        attachment.unsubWebNavigation?.();
        if (attachment.ownsWebNavigation) {
          attachment.webNavigation.dispose();
        }
        attachment.webNavigation = options.webNavigation;
        attachment.ownsWebNavigation = false;
        attachment.unsubWebNavigation = attachment.webNavigation.subscribe((ev) => {
          this.broadcastEvent(attachment!.session, ev.event, [ev.details]);
        });
      }
      if (options.notifications && attachment.notifications !== options.notifications) {
        attachment.unsubNotifications?.();
        if (attachment.ownsNotifications) {
          attachment.notifications.dispose();
        }
        attachment.notifications = options.notifications;
        attachment.ownsNotifications = false;
        attachment.unsubNotifications = attachment.notifications.subscribe((ev) => {
          this.sendEventToExtension(attachment!.session, ev.extensionId, ev.event, ev.args);
        });
      }
      if (options.cookiesBridge && attachment.cookiesBridge !== options.cookiesBridge) {
        attachment.unsubCookiesChanged?.();
        if (attachment.ownsCookiesBridge) {
          attachment.cookiesBridge?.dispose();
        }
        attachment.cookiesBridge = options.cookiesBridge;
        attachment.ownsCookiesBridge = false;
        attachment.unsubCookiesChanged = attachment.cookiesBridge.subscribeChanged((changeInfo) => {
          this.broadcastEvent(attachment!.session, 'cookies.onChanged', [changeInfo]);
        });
      }
      if (options.nativeMessaging && attachment.nativeMessaging !== options.nativeMessaging) {
        for (const portId of Array.from(attachment.nativePorts.keys())) {
          try {
            attachment.nativeMessaging.disconnectPort(portId, { notify: false });
          } catch {
            // ignore
          }
        }
        attachment.nativePorts.clear();
        if (attachment.ownsNativeMessaging) {
          void attachment.nativeMessaging.dispose().catch(() => undefined);
        }
        attachment.nativeMessaging = options.nativeMessaging;
        attachment.ownsNativeMessaging = false;
      }
    }

    attachment.refCount += 1;
    if (options.getExtensionCommands) {
      attachment.commandProviders.add(options.getExtensionCommands);
    }
    if (options.getExtensionInfo) {
      attachment.extensionInfoProviders.add(options.getExtensionInfo);
    }

    this.ensureGlobalFrameIpcHandler();

    let detached = false;
    return () => {
      if (detached) return;
      detached = true;
      if (options.getExtensionCommands) {
        attachment!.commandProviders.delete(options.getExtensionCommands);
      }
      if (options.getExtensionInfo) {
        attachment!.extensionInfoProviders.delete(options.getExtensionInfo);
      }
      attachment!.refCount = Math.max(0, attachment!.refCount - 1);
      if (attachment!.refCount === 0) {
        this.teardownSessionHooks(attachment!);
        this.sessions.delete(targetSession);
      }
    };
  }

  /** Returns the per-session `ChromeActionStateStore`, or `null` if session is not attached. */
  getActionStore(targetSession: unknown): ChromeActionStateStore | null {
    return this.sessions.get(targetSession)?.actionStore ?? null;
  }

  /** Returns the per-session `ChromeContextMenusRegistry`, or `null` if session is not attached. */
  getContextMenusRegistry(targetSession: unknown): ChromeContextMenusRegistry | null {
    return this.sessions.get(targetSession)?.contextMenus ?? null;
  }

  /** Returns the per-session `ChromeCookiesBridge`, or `null` if unavailable. */
  getCookiesBridge(targetSession: unknown): ChromeCookiesBridge | null {
    return this.sessions.get(targetSession)?.cookiesBridge ?? null;
  }

  /** Returns the per-session `ChromeWebNavigationTracker`, or `null` if session is not attached. */
  getWebNavigationTracker(targetSession: unknown): ChromeWebNavigationTracker | null {
    return this.sessions.get(targetSession)?.webNavigation ?? null;
  }

  /** Returns the per-session `ChromeNotificationsBridge`, or `null` if session is not attached. */
  getNotificationsBridge(targetSession: unknown): ChromeNotificationsBridge | null {
    return this.sessions.get(targetSession)?.notifications ?? null;
  }

  /** Returns the per-session `ChromeNativeMessagingManager`, or `null` if session is not attached. */
  getNativeMessagingManager(targetSession: unknown): ChromeNativeMessagingManager | null {
    return this.sessions.get(targetSession)?.nativeMessaging ?? null;
  }

  /** Looks up a live `ChromeTabInfo` by numeric tab/WebContents ID within `targetSession`. */
  findTabById(targetSession: unknown, tabId: number): ChromeTabInfo | null {
    if (!targetSession || typeof tabId !== 'number' || !Number.isInteger(tabId) || tabId <= 0) {
      return null;
    }
    for (const host of this.getHostsForSession(targetSession)) {
      const found = host.getChromeTabs().find((t) => t.id === tabId);
      if (found) return found;
    }
    return null;
  }

  /** Clears per-extension dynamic runtime state (action, contextMenus, notifications, CSS keys) on unload/disable. */
  clearExtensionState(targetSession: unknown, extensionId: string): void {
    if (!targetSession || !extensionId) return;
    const attachment = this.sessions.get(targetSession);
    if (!attachment) return;
    const normalized = extensionId.trim().toLowerCase();
    if (!normalized) return;
    try {
      attachment.actionStore.clearExtension(normalized);
    } catch {
      // ignore
    }
    try {
      attachment.contextMenus.clearExtension(normalized);
    } catch {
      // ignore
    }
    try {
      attachment.notifications.clearExtension(normalized);
    } catch {
      // ignore
    }
    for (const [portId, tracked] of Array.from(attachment.nativePorts.entries())) {
      if (tracked.extensionId === normalized) {
        attachment.nativePorts.delete(portId);
      }
    }
    try {
      attachment.nativeMessaging.disconnectForExtension(normalized);
    } catch {
      // ignore
    }
    attachment.insertedCssKeys.delete(normalized);
  }

  /** Clears per-tab runtime state (action tab overrides, webNavigation frames, CSS keys) when a tab/pane closes. */
  clearTabState(targetSession: unknown, tabId: number): void {
    if (!targetSession || typeof tabId !== 'number' || !Number.isInteger(tabId) || tabId <= 0) {
      return;
    }
    const attachment = this.sessions.get(targetSession);
    if (!attachment) return;
    try {
      attachment.actionStore.clearTab(tabId);
    } catch {
      // ignore
    }
    try {
      attachment.webNavigation.removeTab(tabId);
    } catch {
      // ignore
    }
    for (const byTab of attachment.insertedCssKeys.values()) {
      byTab.delete(tabId);
    }
  }

  /**
   * Dispatches `chrome.action.onClicked` (plus MV2 `browserAction.onClicked` &
   * `pageAction.onClicked`) strictly to `extensionId` within `targetSession`.
   */
  dispatchActionClicked(
    targetSession: unknown,
    extensionId: string,
    tabInfo?: ChromeTabInfo | null,
  ): void {
    if (!targetSession || !extensionId) return;
    const resolvedTab = tabInfo ?? this.resolveActiveTabForSession(targetSession);
    const args = resolvedTab ? [resolvedTab] : [];
    this.sendEventToExtension(targetSession, extensionId, 'action.onClicked', args);
    this.sendEventToExtension(targetSession, extensionId, 'browserAction.onClicked', args);
    this.sendEventToExtension(targetSession, extensionId, 'pageAction.onClicked', args);
  }

  /**
   * Dispatches `chrome.contextMenus.onClicked(info, tab)` strictly to `extensionId`
   * within `targetSession`.
   */
  dispatchContextMenuClicked(
    targetSession: unknown,
    extensionId: string,
    info: ChromeContextMenuOnClickData,
    tabInfo?: ChromeTabInfo | null,
  ): void {
    if (!targetSession || !extensionId) return;
    const args = tabInfo ? [info, tabInfo] : [info];
    this.sendEventToExtension(targetSession, extensionId, 'contextMenus.onClicked', args);
  }

  /**
   * Routes a `PaneViewManager` navigation event into the session's
   * `ChromeWebNavigationTracker` without touching `SHELL_SESSION_PARTITION`.
   */
  handleWebNavigationEvent(targetSession: unknown, input: ChromeWebNavigationBridgeInput): void {
    if (!targetSession || isShellSessionObject(targetSession)) return;
    const attachment = this.sessions.get(targetSession);
    if (!attachment) return;
    if (typeof input.tabId !== 'number' || !Number.isInteger(input.tabId) || input.tabId <= 0) {
      return;
    }
    const hookInput = {
      tabId: input.tabId,
      url: input.url,
      processId: input.processId,
      isMainFrame: input.isMainFrame,
      isInPlace: input.isInPlace,
      frameProcessId: input.frameProcessId,
      frameRoutingId: input.frameRoutingId,
      errorCode: input.errorCode,
      error: input.errorDescription,
      timeStamp: input.timeStamp,
    };
    try {
      switch (input.kind) {
        case 'will-navigate':
          attachment.webNavigation.onWillNavigate(hookInput);
          break;
        case 'did-start-navigation':
          attachment.webNavigation.onDidStartNavigation(hookInput);
          break;
        case 'did-navigate':
          attachment.webNavigation.onDidNavigate(hookInput);
          break;
        case 'dom-ready':
          attachment.webNavigation.onDomReady(hookInput);
          break;
        case 'did-finish-load':
          attachment.webNavigation.onDidFinishLoad(hookInput);
          break;
        case 'did-fail-load':
          attachment.webNavigation.onDidFailLoad(hookInput);
          break;
        case 'did-navigate-in-page':
          attachment.webNavigation.onDidNavigateInPage(hookInput);
          break;
      }
    } catch {
      // Never let webNavigation bookkeeping disrupt pane navigation.
    }
  }

  /**
   * Bootstraps a short-lived, invisible sandboxed `WebContentsView` for an MV3
   * extension's `manifest.json` when running without global `app.enableSandbox()`
   * (such as `--no-sandbox` smoke checks). This guarantees Chromium allocates a
   * sandboxed extension renderer process so Electron executes the session's
   * `type: 'service-worker'` preload script inside the extension's service worker.
   *
   * Strictly creates ZERO windows and never steals focus.
   */
  async bootstrapServiceWorkerSandbox(
    targetSession: unknown,
    extensionId: string,
    log?: (message: string) => void,
  ): Promise<void> {
    if (!targetSession || !extensionId) return;
    if (isShellSessionObject(targetSession)) return;
    const electron = loadElectronBridgeRuntime();
    if (!electron?.WebContentsView) return;

    const ses = targetSession as Session;
    const scopePrefix = `${EXTENSION_ORIGIN_PREFIX}${extensionId.toLowerCase()}/`;

    // If a service worker for this extension is already bound with our preload IPC, skip bootstrap.
    const attachment = this.sessions.get(targetSession);
    if (attachment) {
      for (const sw of attachment.activeServiceWorkers.values()) {
        try {
          if (!sw.isDestroyed() && sw.scope.toLowerCase().startsWith(scopePrefix)) {
            return;
          }
        } catch {
          // ignore
        }
      }
    }

    let wcv: { webContents: WebContents } | null = null;
    try {
      wcv = new electron.WebContentsView({
        webPreferences: {
          session: ses,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
        },
      });
      const manifestUrl = `${EXTENSION_ORIGIN_PREFIX}${extensionId}/manifest.json`;
      await wcv.webContents.loadURL(manifestUrl).catch(() => undefined);

      // Give Chromium a brief window to bind the service worker into this sandboxed process.
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try {
            ses.serviceWorkers?.off?.('running-status-changed', onStatus);
          } catch {
            // ignore
          }
          resolve();
        };
        const onStatus = (details: { versionId: number; runningStatus: string }): void => {
          if (details.runningStatus !== 'running') return;
          try {
            const sw = ses.serviceWorkers?.getWorkerFromVersionID?.(details.versionId);
            if (sw && sw.scope.toLowerCase().startsWith(scopePrefix)) {
              finish();
            }
          } catch {
            // ignore
          }
        };
        const timer = setTimeout(finish, 900);
        if (typeof timer.unref === 'function') timer.unref();
        try {
          ses.serviceWorkers?.on?.('running-status-changed', onStatus);
        } catch {
          // ignore
        }
        // Check if already running by the time loadURL resolved.
        try {
          const running = ses.serviceWorkers?.getAllRunning?.() ?? {};
          for (const info of Object.values(running)) {
            if (info.scope?.toLowerCase().startsWith(scopePrefix)) {
              finish();
              return;
            }
          }
        } catch {
          // ignore
        }
      });
    } catch (error) {
      log?.(`service-worker sandbox bootstrap failed for ${extensionId}: ${String(error)}`);
    } finally {
      if (wcv) {
        try {
          if (!wcv.webContents.isDestroyed()) {
            wcv.webContents.close();
          }
        } catch {
          // ignore
        }
      }
    }
  }

  /**
   * Broadcasts a Chrome extension event (e.g. `tabs.onActivated`, `tabs.onUpdated`,
   * `tabs.onCreated`, `tabs.onRemoved`, `windows.onFocusChanged`) strictly to
   * running extension service workers and extension frames belonging to `targetSession`.
   */
  broadcastEvent(targetSession: unknown, event: string, args: unknown[]): void {
    if (!targetSession) return;
    const attachment = this.sessions.get(targetSession);
    if (!attachment) return;
    const payload: ChromeExtensionBridgeEvent = { event, args };

    for (const [versionId, sw] of attachment.activeServiceWorkers.entries()) {
      try {
        if (sw.isDestroyed()) {
          attachment.activeServiceWorkers.delete(versionId);
          continue;
        }
        sw.send(CHROME_EXT_EVENT_CHANNEL, payload);
      } catch {
        attachment.activeServiceWorkers.delete(versionId);
      }
    }

    for (const wc of Array.from(attachment.extensionFrames)) {
      try {
        if (wc.isDestroyed()) {
          attachment.extensionFrames.delete(wc);
          continue;
        }
        wc.send(CHROME_EXT_EVENT_CHANNEL, payload);
      } catch {
        attachment.extensionFrames.delete(wc);
      }
    }
  }

  /**
   * Sends a Chrome extension event strictly to running service workers and frames
   * belonging to `extensionId` within `targetSession`.
   */
  sendEventToExtension(
    targetSession: unknown,
    extensionId: string,
    event: string,
    args: unknown[],
  ): void {
    if (!targetSession || !extensionId) return;
    const attachment = this.sessions.get(targetSession);
    if (!attachment) return;
    const targetExtId = extensionId.trim().toLowerCase();
    if (!targetExtId) return;
    const payload: ChromeExtensionBridgeEvent = { event, args };

    for (const [versionId, sw] of attachment.activeServiceWorkers.entries()) {
      try {
        if (sw.isDestroyed()) {
          attachment.activeServiceWorkers.delete(versionId);
          continue;
        }
        if (extractExtensionIdFromUrl(sw.scope) !== targetExtId) continue;
        sw.send(CHROME_EXT_EVENT_CHANNEL, payload);
      } catch {
        attachment.activeServiceWorkers.delete(versionId);
      }
    }

    for (const wc of Array.from(attachment.extensionFrames)) {
      try {
        if (wc.isDestroyed()) {
          attachment.extensionFrames.delete(wc);
          continue;
        }
        if (extractExtensionIdFromUrl(wc.getURL()) !== targetExtId) continue;
        wc.send(CHROME_EXT_EVENT_CHANNEL, payload);
      } catch {
        attachment.extensionFrames.delete(wc);
      }
    }
  }

  /**
   * Dispatches a Chrome Extension API RPC scoped strictly to `targetSession`.
   * Exported as a public method so pure-Node unit tests can exercise every RPC
   * method and multi-profile isolation invariant directly with mock hosts.
   */
  dispatchRpc(
    targetSession: unknown,
    caller: ChromeExtensionRpcCaller,
    method: string,
    rawArgs: unknown[],
  ): unknown {
    const args = Array.isArray(rawArgs) ? rawArgs : [];
    const sessionHosts = this.getHostsForSession(targetSession);
    const attachment = this.sessions.get(targetSession);
    const lastFocusedHost = sessionHosts[0] ?? null;
    const lastFocusedWindowId = lastFocusedHost?.windowId ?? null;
    const currentWindowHost =
      (caller.currentWindowId !== null
        ? sessionHosts.find((h) => h.windowId === caller.currentWindowId)
        : undefined) ?? lastFocusedHost;
    const currentWindowId = currentWindowHost?.windowId ?? lastFocusedWindowId;

    // Normalize MV2 browserAction / pageAction method prefixes onto action.*
    const normalizedMethod = method.startsWith('browserAction.')
      ? `action.${method.slice('browserAction.'.length)}`
      : method === 'pageAction.show'
        ? 'action.enable'
        : method === 'pageAction.hide'
          ? 'action.disable'
          : method === 'pageAction.isShown'
            ? 'action.isEnabled'
            : method.startsWith('pageAction.')
              ? `action.${method.slice('pageAction.'.length)}`
              : method;

    const requireExtensionId = (): string => {
      if (!caller.extensionId) {
        throw new Error(`RPC "${method}" requires an extension caller context.`);
      }
      return caller.extensionId.trim().toLowerCase();
    };

    const requireAttachment = (): SessionBridgeAttachment => {
      if (!attachment) {
        throw new Error(`Session is not attached to ChromeExtensionBridgeRegistry for "${method}".`);
      }
      return attachment;
    };

    switch (normalizedMethod) {
      case 'extension.isAllowedFileSchemeAccess':
        return true;

      case 'extension.isAllowedIncognitoAccess':
        return false;

      case 'runtime.getPlatformInfo':
        return getChromePlatformInfo();

      case 'runtime.sendNativeMessage': {
        const extId = requireExtensionId();
        const att = requireAttachment();
        this.assertNativeMessagingPermission(att, extId);
        const application = args[0] as string;
        const message = args[1];
        const { ownerKey, senderWebContents } = this.resolveNativePortSenderContext(att, caller);
        if (senderWebContents) {
          this.trackSenderDestroy(att, senderWebContents);
        }
        return att.nativeMessaging.sendNativeMessage({
          extensionId: extId,
          hostName: application,
          message,
          ...(ownerKey !== undefined ? { ownerKey } : {}),
        });
      }

      case 'runtime.connectNative': {
        const extId = requireExtensionId();
        const att = requireAttachment();
        this.assertNativeMessagingPermission(att, extId);
        const application = args[0] as string;
        const {
          ownerKey,
          senderWebContentsId,
          senderWebContents,
          senderServiceWorkerVersionId,
        } = this.resolveNativePortSenderContext(att, caller);
        if (senderWebContents) {
          this.trackSenderDestroy(att, senderWebContents);
        }
        let portId = '';
        let tracked: TrackedNativePort | null = null;
        const handle = att.nativeMessaging.connectNative({
          extensionId: extId,
          hostName: application,
          ...(ownerKey !== undefined ? { ownerKey } : {}),
          onMessage: (message) => {
            if (!portId) return;
            this.sendNativePortEvent(att, extId, tracked, 'runtime.nativePort.onMessage', [
              { portId, message },
            ]);
          },
          onDisconnect: (error) => {
            if (!portId) return;
            att.nativePorts.delete(portId);
            this.sendNativePortEvent(att, extId, tracked, 'runtime.nativePort.onDisconnect', [
              { portId, ...(error ? { error } : {}) },
            ]);
          },
        });
        portId = handle.portId;
        tracked = {
          portId: handle.portId,
          hostName: handle.hostName,
          extensionId: extId,
          ...(ownerKey !== undefined ? { ownerKey } : {}),
          senderWebContentsId,
          senderWebContents,
          senderServiceWorkerVersionId,
        };
        att.nativePorts.set(handle.portId, tracked);
        return {
          portId: handle.portId,
          name: handle.hostName,
        };
      }

      case 'runtime.nativePort.postMessage': {
        const extId = requireExtensionId();
        const att = requireAttachment();
        const portId = typeof args[0] === 'string' ? args[0] : '';
        const tracked = att.nativePorts.get(portId);
        if (!tracked) {
          throw new Error('Attempting to use a disconnected port object.');
        }
        if (tracked.extensionId !== extId) {
          throw new Error(
            `Native messaging port "${portId}" does not belong to extension "${extId}".`,
          );
        }
        const callerWcId = this.resolveCallerWebContentsId(caller);
        if (
          tracked.senderWebContentsId !== null &&
          callerWcId !== null &&
          tracked.senderWebContentsId !== callerWcId
        ) {
          throw new Error(`Native messaging port "${portId}" does not belong to this sender.`);
        }
        att.nativeMessaging.postMessage(portId, args[1]);
        return undefined;
      }

      case 'runtime.nativePort.disconnect': {
        const extId = requireExtensionId();
        const att = requireAttachment();
        const portId = typeof args[0] === 'string' ? args[0] : '';
        const tracked = att.nativePorts.get(portId);
        if (!tracked) {
          return undefined;
        }
        if (tracked.extensionId !== extId) {
          throw new Error(
            `Native messaging port "${portId}" does not belong to extension "${extId}".`,
          );
        }
        const callerWcId = this.resolveCallerWebContentsId(caller);
        if (
          tracked.senderWebContentsId !== null &&
          callerWcId !== null &&
          tracked.senderWebContentsId !== callerWcId
        ) {
          throw new Error(`Native messaging port "${portId}" does not belong to this sender.`);
        }
        att.nativePorts.delete(portId);
        att.nativeMessaging.disconnectPort(portId, { notify: false });
        return undefined;
      }

      case 'runtime.openOptionsPage': {
        const extId = requireExtensionId();
        const meta = attachment ? this.resolveExtensionMetadata(attachment, extId) : null;
        const optionsUrl =
          meta?.optionsUrl ||
          (meta?.optionsPage
            ? `chrome-extension://${extId}/${meta.optionsPage.replace(/^\/+/, '')}`
            : undefined);
        if (!optionsUrl) {
          throw new Error(`Extension "${extId}" does not declare an options page.`);
        }
        const host = currentWindowHost ?? lastFocusedHost;
        if (!host) {
          throw new Error('No open browser window available for this profile.');
        }
        if (host.openExtensionOptionsPage) {
          return host.openExtensionOptionsPage(extId, optionsUrl);
        }
        // Focus existing options tab if already open in this profile; otherwise open a new tab.
        for (const candidate of sessionHosts) {
          const existing = candidate.getChromeTabs().find((t) => t.url === optionsUrl);
          if (existing) {
            candidate.updateChromeTab(existing.id, { active: true });
            candidate.focusChromeWindow();
            return undefined;
          }
        }
        host.createChromeTab({ url: optionsUrl, active: true });
        return undefined;
      }

      // ------------------------------------------------------------------
      // chrome.action / chrome.browserAction / chrome.pageAction
      // ------------------------------------------------------------------
      case 'action.setBadgeText': {
        const extId = requireExtensionId();
        const details = (args[0] && typeof args[0] === 'object'
          ? args[0]
          : {}) as ChromeActionBadgeTextDetails;
        requireAttachment().actionStore.setBadgeText(extId, details);
        return undefined;
      }

      case 'action.getBadgeText': {
        const extId = requireExtensionId();
        const details = (args[0] && typeof args[0] === 'object'
          ? args[0]
          : undefined) as ChromeActionTabDetails | undefined;
        return requireAttachment().actionStore.getBadgeText(extId, details);
      }

      case 'action.setBadgeBackgroundColor': {
        const extId = requireExtensionId();
        const details = (args[0] && typeof args[0] === 'object'
          ? args[0]
          : {}) as ChromeActionBadgeColorDetails;
        requireAttachment().actionStore.setBadgeBackgroundColor(extId, details);
        return undefined;
      }

      case 'action.getBadgeBackgroundColor': {
        const extId = requireExtensionId();
        const details = (args[0] && typeof args[0] === 'object'
          ? args[0]
          : undefined) as ChromeActionTabDetails | undefined;
        const color = requireAttachment().actionStore.getBadgeBackgroundColor(extId, details);
        return colorStringToChromeRgba(color);
      }

      case 'action.setBadgeTextColor': {
        const extId = requireExtensionId();
        const details = (args[0] && typeof args[0] === 'object'
          ? args[0]
          : {}) as ChromeActionBadgeColorDetails;
        requireAttachment().actionStore.setBadgeTextColor(extId, details);
        return undefined;
      }

      case 'action.getBadgeTextColor': {
        const extId = requireExtensionId();
        const details = (args[0] && typeof args[0] === 'object'
          ? args[0]
          : undefined) as ChromeActionTabDetails | undefined;
        const color = requireAttachment().actionStore.getBadgeTextColor(extId, details);
        return colorStringToChromeRgba(color);
      }

      case 'action.setTitle': {
        const extId = requireExtensionId();
        const details = (args[0] && typeof args[0] === 'object'
          ? args[0]
          : {}) as ChromeActionTitleDetails;
        requireAttachment().actionStore.setTitle(extId, details);
        return undefined;
      }

      case 'action.getTitle': {
        const extId = requireExtensionId();
        const details = (args[0] && typeof args[0] === 'object'
          ? args[0]
          : undefined) as ChromeActionTabDetails | undefined;
        return requireAttachment().actionStore.getTitle(extId, details);
      }

      case 'action.setPopup': {
        const extId = requireExtensionId();
        const details = (args[0] && typeof args[0] === 'object'
          ? args[0]
          : {}) as ChromeActionPopupDetails;
        requireAttachment().actionStore.setPopup(extId, details);
        return undefined;
      }

      case 'action.getPopup': {
        const extId = requireExtensionId();
        const details = (args[0] && typeof args[0] === 'object'
          ? args[0]
          : undefined) as ChromeActionTabDetails | undefined;
        return requireAttachment().actionStore.getPopup(extId, details);
      }

      case 'action.setIcon': {
        const extId = requireExtensionId();
        const details = (args[0] && typeof args[0] === 'object'
          ? args[0]
          : {}) as ChromeActionIconDetails;
        const att = requireAttachment();
        const meta = this.resolveExtensionMetadata(att, extId);
        att.actionStore.setIcon(extId, details, meta?.path ? { extensionDir: meta.path } : {});
        return undefined;
      }

      case 'action.enable': {
        const extId = requireExtensionId();
        const tabId = typeof args[0] === 'number' ? args[0] : undefined;
        requireAttachment().actionStore.enable(extId, tabId);
        return undefined;
      }

      case 'action.disable': {
        const extId = requireExtensionId();
        const tabId = typeof args[0] === 'number' ? args[0] : undefined;
        requireAttachment().actionStore.disable(extId, tabId);
        return undefined;
      }

      case 'action.isEnabled': {
        const extId = requireExtensionId();
        const tabId =
          typeof args[0] === 'number'
            ? args[0]
            : args[0] && typeof args[0] === 'object' && typeof (args[0] as { tabId?: unknown }).tabId === 'number'
              ? (args[0] as { tabId: number }).tabId
              : undefined;
        return requireAttachment().actionStore.isEnabled(extId, tabId);
      }

      case 'action.openPopup': {
        const extId = requireExtensionId();
        const opts = (args[0] && typeof args[0] === 'object'
          ? args[0]
          : {}) as { windowId?: number };
        const targetHost = this.resolveTargetWindowHost(
          sessionHosts,
          opts.windowId,
          currentWindowHost,
        );
        if (!targetHost) {
          throw new Error('No open browser window available to open extension popup.');
        }
        if (!targetHost.openExtensionActionPopup) {
          throw new Error('Could not open extension popup in this window.');
        }
        const result = targetHost.openExtensionActionPopup(extId, targetHost.windowId);
        if (result && typeof (result as Promise<boolean>).then === 'function') {
          return (result as Promise<boolean>).then((opened) => {
            if (!opened) {
              throw new Error(`Extension "${extId}" does not have an active popup to open.`);
            }
            return undefined;
          });
        }
        if (!result) {
          throw new Error(`Extension "${extId}" does not have an active popup to open.`);
        }
        return undefined;
      }

      case 'tabs.query': {
        const queryInfo = (args[0] && typeof args[0] === 'object' ? args[0] : {}) as ChromeTabsQueryInfo;
        const matched: ChromeTabInfo[] = [];
        for (const host of sessionHosts) {
          const tabs = host.getChromeTabs();
          for (const tab of tabs) {
            if (
              matchesChromeTabQuery(tab, queryInfo, {
                currentWindowId,
                lastFocusedWindowId,
                windowType: 'normal',
              })
            ) {
              matched.push(tab);
            }
          }
        }
        return matched;
      }

      case 'tabs.get': {
        const tabId = typeof args[0] === 'number' ? args[0] : -1;
        for (const host of sessionHosts) {
          const found = host.getChromeTabs().find((t) => t.id === tabId);
          if (found) return found;
        }
        throw new Error(`No tab with id: ${tabId}.`);
      }

      case 'tabs.create': {
        const props = (args[0] && typeof args[0] === 'object'
          ? args[0]
          : {}) as ChromeTabsCreateProperties;
        const targetHost = this.resolveTargetWindowHost(
          sessionHosts,
          props.windowId,
          currentWindowHost,
        );
        if (!targetHost) {
          throw new Error('No open browser window available for this profile.');
        }
        const created = targetHost.createChromeTab(props);
        if (!created) {
          throw new Error('Failed to create tab in target window.');
        }
        return created;
      }

      case 'tabs.update': {
        const rawTabId = typeof args[0] === 'number' ? args[0] : null;
        const props = (args[1] && typeof args[1] === 'object'
          ? args[1]
          : {}) as ChromeTabsUpdateProperties;
        if (rawTabId !== null) {
          for (const host of sessionHosts) {
            if (host.getChromeTabs().some((t) => t.id === rawTabId)) {
              const updated = host.updateChromeTab(rawTabId, props);
              if (updated) return updated;
            }
          }
          throw new Error(`No tab with id: ${rawTabId}.`);
        }
        // When tabId is omitted, Chrome targets the active tab in the current window.
        if (!currentWindowHost) {
          throw new Error('No active tab available.');
        }
        const activeTab = currentWindowHost.getChromeTabs().find((t) => t.active);
        if (!activeTab) {
          throw new Error('No active tab available.');
        }
        const updated = currentWindowHost.updateChromeTab(activeTab.id, props);
        if (!updated) {
          throw new Error(`Failed to update tab ${activeTab.id}.`);
        }
        return updated;
      }

      case 'tabs.remove': {
        const tabIds = normalizeTabIds(args[0]);
        for (const tabId of tabIds) {
          for (const host of sessionHosts) {
            if (host.removeChromeTab(tabId)) {
              break;
            }
          }
        }
        return undefined;
      }

      case 'tabs.reload': {
        const rawTabId = typeof args[0] === 'number' ? args[0] : null;
        const reloadProps = (args[1] && typeof args[1] === 'object'
          ? args[1]
          : {}) as { bypassCache?: boolean };
        const bypassCache = reloadProps.bypassCache === true;
        if (rawTabId !== null) {
          for (const host of sessionHosts) {
            if (host.reloadChromeTab(rawTabId, bypassCache)) {
              return undefined;
            }
          }
          throw new Error(`No tab with id: ${rawTabId}.`);
        }
        const activeTab = currentWindowHost?.getChromeTabs().find((t) => t.active);
        if (activeTab && currentWindowHost) {
          currentWindowHost.reloadChromeTab(activeTab.id, bypassCache);
        }
        return undefined;
      }

      case 'tabs.goBack': {
        const rawTabId = typeof args[0] === 'number' ? args[0] : null;
        const located = this.resolveTabAndHost(sessionHosts, currentWindowHost, rawTabId);
        if (!located) {
          throw new Error(rawTabId !== null ? `No tab with id: ${rawTabId}.` : 'No active tab available.');
        }
        if (located.host.goBackChromeTab) {
          located.host.goBackChromeTab(located.tab.id);
          return undefined;
        }
        const wc = located.host.getTabWebContents?.(located.tab.id);
        if (wc && !wc.isDestroyed()) {
          const navHistory = (wc as unknown as { navigationHistory?: { canGoBack(): boolean; goBack(): void } }).navigationHistory;
          if (navHistory && typeof navHistory.goBack === 'function') {
            if (navHistory.canGoBack()) navHistory.goBack();
          } else if (typeof (wc as unknown as { canGoBack?: () => boolean }).canGoBack === 'function') {
            const legacy = wc as unknown as { canGoBack(): boolean; goBack(): void };
            if (legacy.canGoBack()) legacy.goBack();
          }
        }
        return undefined;
      }

      case 'tabs.goForward': {
        const rawTabId = typeof args[0] === 'number' ? args[0] : null;
        const located = this.resolveTabAndHost(sessionHosts, currentWindowHost, rawTabId);
        if (!located) {
          throw new Error(rawTabId !== null ? `No tab with id: ${rawTabId}.` : 'No active tab available.');
        }
        if (located.host.goForwardChromeTab) {
          located.host.goForwardChromeTab(located.tab.id);
          return undefined;
        }
        const wc = located.host.getTabWebContents?.(located.tab.id);
        if (wc && !wc.isDestroyed()) {
          const navHistory = (wc as unknown as { navigationHistory?: { canGoForward(): boolean; goForward(): void } }).navigationHistory;
          if (navHistory && typeof navHistory.goForward === 'function') {
            if (navHistory.canGoForward()) navHistory.goForward();
          } else if (typeof (wc as unknown as { canGoForward?: () => boolean }).canGoForward === 'function') {
            const legacy = wc as unknown as { canGoForward(): boolean; goForward(): void };
            if (legacy.canGoForward()) legacy.goForward();
          }
        }
        return undefined;
      }

      case 'tabs.duplicate': {
        const tabId = typeof args[0] === 'number' ? args[0] : -1;
        const located = this.resolveTabAndHost(sessionHosts, currentWindowHost, tabId);
        if (!located) {
          throw new Error(`No tab with id: ${tabId}.`);
        }
        if (located.host.duplicateChromeTab) {
          const duplicated = located.host.duplicateChromeTab(tabId);
          if (!duplicated) throw new Error(`Failed to duplicate tab: ${tabId}.`);
          return duplicated;
        }
        const created = located.host.createChromeTab({
          url: located.tab.url,
          active: true,
          index: located.tab.index + 1,
        });
        if (!created) throw new Error(`Failed to duplicate tab: ${tabId}.`);
        return created;
      }

      case 'tabs.move': {
        const isArrayInput = Array.isArray(args[0]);
        const tabIds = normalizeTabIds(args[0]);
        if (tabIds.length === 0) {
          throw new Error('chrome.tabs.move requires at least one valid tabId.');
        }
        const moveProps = (args[1] && typeof args[1] === 'object'
          ? args[1]
          : { index: -1 }) as ChromeTabsMoveProperties;
        const targetWindowId = moveProps.windowId;
        const moved: ChromeTabInfo[] = [];
        for (let i = 0; i < tabIds.length; i += 1) {
          const tabId = tabIds[i]!;
          const located = this.resolveTabAndHost(sessionHosts, currentWindowHost, tabId);
          if (!located) {
            throw new Error(`No tab with id: ${tabId}.`);
          }
          const stepMove: ChromeTabsMoveProperties = {
            ...(targetWindowId !== undefined ? { windowId: targetWindowId } : {}),
            index: moveProps.index >= 0 ? moveProps.index + i : moveProps.index,
          };
          if (located.host.moveChromeTab) {
            const res = located.host.moveChromeTab(tabId, stepMove);
            if (res) {
              moved.push(res);
              continue;
            }
          }
          if (
            typeof targetWindowId === 'number' &&
            targetWindowId !== CHROME_WINDOW_ID_CURRENT &&
            targetWindowId !== located.host.windowId
          ) {
            const destHost = sessionHosts.find((h) => h.windowId === targetWindowId);
            if (!destHost) {
              throw new Error(`No window with id: ${targetWindowId}.`);
            }
            const created = destHost.createChromeTab({
              url: located.tab.url,
              active: located.tab.active,
              index: stepMove.index >= 0 ? stepMove.index : undefined,
            });
            if (created) {
              located.host.removeChromeTab(tabId);
              moved.push(created);
              continue;
            }
          }
          moved.push(located.tab);
        }
        return isArrayInput ? moved : moved[0];
      }

      case 'tabs.getCurrent': {
        if (typeof caller.senderTabId !== 'number' || !Number.isInteger(caller.senderTabId)) {
          return undefined;
        }
        return this.findTabById(targetSession, caller.senderTabId) ?? undefined;
      }

      case 'tabs.highlight': {
        const info = (args[0] && typeof args[0] === 'object'
          ? args[0]
          : {}) as ChromeTabsHighlightInfo;
        const targetHost = this.resolveTargetWindowHost(
          sessionHosts,
          info.windowId,
          currentWindowHost,
        );
        if (!targetHost) {
          throw new Error(`No window with id: ${String(info.windowId ?? CHROME_WINDOW_ID_CURRENT)}.`);
        }
        const rawIndices = Array.isArray(info.tabs) ? info.tabs : [info.tabs];
        const indices = rawIndices.filter(
          (n): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0,
        );
        if (indices.length === 0) {
          throw new Error('chrome.tabs.highlight requires at least one valid tab index.');
        }
        if (targetHost.highlightChromeTabs) {
          const win = targetHost.highlightChromeTabs(indices);
          if (win) return win;
        }
        const tabs = targetHost.getChromeTabs();
        const firstMatch = tabs.find((t) => t.index === indices[0]) ?? tabs[indices[0]];
        if (!firstMatch) {
          throw new Error(`No tab at index: ${indices[0]}.`);
        }
        targetHost.updateChromeTab(firstMatch.id, { active: true, highlighted: true });
        return targetHost.getChromeWindowInfo(true, targetHost.windowId === lastFocusedWindowId);
      }

      case 'tabs.discard': {
        const rawTabId = typeof args[0] === 'number' ? args[0] : null;
        const located = this.resolveTabAndHost(sessionHosts, currentWindowHost, rawTabId);
        if (!located) {
          throw new Error(rawTabId !== null ? `No tab with id: ${rawTabId}.` : 'No tab available to discard.');
        }
        if (located.host.discardChromeTab) {
          const discarded = located.host.discardChromeTab(located.tab.id);
          if (discarded) return discarded;
        }
        return { ...located.tab, discarded: true };
      }

      case 'tabs.getZoom': {
        const rawTabId = typeof args[0] === 'number' ? args[0] : null;
        const located = this.resolveTabAndHost(sessionHosts, currentWindowHost, rawTabId);
        if (!located) {
          throw new Error(rawTabId !== null ? `No tab with id: ${rawTabId}.` : 'No active tab available.');
        }
        if (located.host.getChromeTabZoom) {
          const zoom = located.host.getChromeTabZoom(located.tab.id);
          if (typeof zoom === 'number' && Number.isFinite(zoom) && zoom > 0) return zoom;
        }
        const wc = located.host.getTabWebContents?.(located.tab.id);
        if (wc && !wc.isDestroyed() && typeof wc.getZoomFactor === 'function') {
          const factor = wc.getZoomFactor();
          if (typeof factor === 'number' && Number.isFinite(factor) && factor > 0) return factor;
        }
        return 1.0;
      }

      case 'tabs.setZoom': {
        const rawTabId = typeof args[0] === 'number' ? args[0] : null;
        const rawFactor = typeof args[1] === 'number' ? args[1] : Number.NaN;
        if (!Number.isFinite(rawFactor) || rawFactor < 0) {
          throw new Error('chrome.tabs.setZoom requires a non-negative numeric zoomFactor.');
        }
        const zoomFactor = rawFactor === 0 ? 1.0 : Math.min(5.0, Math.max(0.25, rawFactor));
        const located = this.resolveTabAndHost(sessionHosts, currentWindowHost, rawTabId);
        if (!located) {
          throw new Error(rawTabId !== null ? `No tab with id: ${rawTabId}.` : 'No active tab available.');
        }
        if (located.host.setChromeTabZoom) {
          located.host.setChromeTabZoom(located.tab.id, zoomFactor);
          return undefined;
        }
        const wc = located.host.getTabWebContents?.(located.tab.id);
        if (wc && !wc.isDestroyed() && typeof wc.setZoomFactor === 'function') {
          wc.setZoomFactor(zoomFactor);
        }
        return undefined;
      }

      case 'tabs.captureVisibleTab': {
        const rawWindowId = typeof args[0] === 'number' ? args[0] : undefined;
        const opts = (args[1] && typeof args[1] === 'object'
          ? args[1]
          : {}) as ChromeTabsCaptureVisibleTabOptions;
        const targetHost = this.resolveTargetWindowHost(
          sessionHosts,
          rawWindowId,
          currentWindowHost,
        );
        if (!targetHost) {
          throw new Error('No open browser window available to capture.');
        }
        if (targetHost.captureVisibleChromeTab) {
          return targetHost.captureVisibleChromeTab(opts);
        }
        const activeTab = targetHost.getChromeTabs().find((t) => t.active);
        if (!activeTab) {
          throw new Error('No active tab available to capture.');
        }
        const wc = targetHost.getTabWebContents?.(activeTab.id);
        if (!wc || wc.isDestroyed() || typeof wc.capturePage !== 'function') {
          throw new Error('Active tab WebContents is unavailable for captureVisibleTab.');
        }
        const format = opts.format === 'jpeg' ? 'jpeg' : 'png';
        const quality =
          typeof opts.quality === 'number' && Number.isFinite(opts.quality)
            ? Math.max(0, Math.min(100, Math.round(opts.quality)))
            : 92;
        return wc.capturePage().then((image) => {
          if (format === 'jpeg') {
            return `data:image/jpeg;base64,${image.toJPEG(quality).toString('base64')}`;
          }
          return `data:image/png;base64,${image.toPNG().toString('base64')}`;
        });
      }

      case 'tabs.insertCSS': {
        const extId = requireExtensionId();
        const { tabId, details } = this.parseInjectArgs(args);
        return this.executeTabCssInjection(
          targetSession,
          sessionHosts,
          currentWindowHost,
          extId,
          tabId,
          details,
          'insert',
        );
      }

      case 'tabs.removeCSS': {
        const extId = requireExtensionId();
        const { tabId, details } = this.parseInjectArgs(args);
        return this.executeTabCssInjection(
          targetSession,
          sessionHosts,
          currentWindowHost,
          extId,
          tabId,
          details,
          'remove',
        );
      }

      case 'tabs.executeScript': {
        const extId = requireExtensionId();
        const { tabId, details } = this.parseInjectArgs(args);
        return this.executeTabScriptInjection(
          targetSession,
          sessionHosts,
          currentWindowHost,
          extId,
          tabId,
          details,
        );
      }

      // ------------------------------------------------------------------
      // chrome.contextMenus
      // ------------------------------------------------------------------
      case 'contextMenus.create': {
        const extId = requireExtensionId();
        const props = (args[0] && typeof args[0] === 'object'
          ? args[0]
          : {}) as ChromeContextMenuCreateProperties;
        return requireAttachment().contextMenus.create(extId, props);
      }

      case 'contextMenus.update': {
        const extId = requireExtensionId();
        const id = args[0] as ChromeContextMenuId;
        const props = (args[1] && typeof args[1] === 'object'
          ? args[1]
          : {}) as ChromeContextMenuUpdateProperties;
        requireAttachment().contextMenus.update(extId, id, props);
        return undefined;
      }

      case 'contextMenus.remove': {
        const extId = requireExtensionId();
        const id = args[0] as ChromeContextMenuId;
        requireAttachment().contextMenus.remove(extId, id);
        return undefined;
      }

      case 'contextMenus.removeAll': {
        const extId = requireExtensionId();
        requireAttachment().contextMenus.removeAll(extId);
        return undefined;
      }

      // ------------------------------------------------------------------
      // chrome.cookies
      // ------------------------------------------------------------------
      case 'cookies.get': {
        const bridge = requireAttachment().cookiesBridge;
        if (!bridge) throw new Error('chrome.cookies API is unavailable for this session.');
        return bridge.get((args[0] ?? {}) as ChromeCookieGetDetails);
      }

      case 'cookies.getAll': {
        const bridge = requireAttachment().cookiesBridge;
        if (!bridge) throw new Error('chrome.cookies API is unavailable for this session.');
        return bridge.getAll((args[0] ?? {}) as ChromeCookieGetAllDetails);
      }

      case 'cookies.set': {
        const bridge = requireAttachment().cookiesBridge;
        if (!bridge) throw new Error('chrome.cookies API is unavailable for this session.');
        return bridge.set((args[0] ?? {}) as ChromeCookieSetDetails);
      }

      case 'cookies.remove': {
        const bridge = requireAttachment().cookiesBridge;
        if (!bridge) throw new Error('chrome.cookies API is unavailable for this session.');
        return bridge.remove((args[0] ?? {}) as ChromeCookieRemoveDetails);
      }

      case 'cookies.getAllCookieStores': {
        const bridge = requireAttachment().cookiesBridge;
        if (!bridge) throw new Error('chrome.cookies API is unavailable for this session.');
        return bridge.getAllCookieStores();
      }

      // ------------------------------------------------------------------
      // chrome.webNavigation
      // ------------------------------------------------------------------
      case 'webNavigation.getFrame': {
        const details = (args[0] && typeof args[0] === 'object'
          ? args[0]
          : {}) as { tabId: number; frameId: number };
        return requireAttachment().webNavigation.getFrame(details);
      }

      case 'webNavigation.getAllFrames': {
        const details = (args[0] && typeof args[0] === 'object'
          ? args[0]
          : {}) as { tabId: number };
        return requireAttachment().webNavigation.getAllFrames(details);
      }

      // ------------------------------------------------------------------
      // chrome.notifications
      // ------------------------------------------------------------------
      case 'notifications.create': {
        const extId = requireExtensionId();
        const first = args[0] as string | ChromeNotificationOptions | undefined;
        const second = args[1] as ChromeNotificationOptions | undefined;
        return requireAttachment().notifications.create(extId, first, second);
      }

      case 'notifications.update': {
        const extId = requireExtensionId();
        const id = typeof args[0] === 'string' ? args[0] : '';
        const opts = (args[1] && typeof args[1] === 'object'
          ? args[1]
          : {}) as ChromeNotificationOptions;
        return requireAttachment().notifications.update(extId, id, opts);
      }

      case 'notifications.clear': {
        const extId = requireExtensionId();
        const id = typeof args[0] === 'string' ? args[0] : '';
        return requireAttachment().notifications.clear(extId, id);
      }

      case 'notifications.getAll': {
        const extId = requireExtensionId();
        return requireAttachment().notifications.getAll(extId);
      }

      case 'windows.getAll': {
        const opts = (args[0] && typeof args[0] === 'object'
          ? args[0]
          : {}) as ChromeWindowsQueryOptions;
        const populate = opts.populate === true;
        const allowedTypes =
          Array.isArray(opts.windowTypes) && opts.windowTypes.length > 0
            ? new Set(opts.windowTypes)
            : null;
        const result: ChromeWindowInfo[] = [];
        for (const host of sessionHosts) {
          const info = host.getChromeWindowInfo(populate, host.windowId === lastFocusedWindowId);
          if (!allowedTypes || allowedTypes.has(info.type)) {
            result.push(info);
          }
        }
        return result;
      }

      case 'windows.getCurrent': {
        const opts = (args[0] && typeof args[0] === 'object'
          ? args[0]
          : {}) as ChromeWindowsQueryOptions;
        const host = currentWindowHost ?? lastFocusedHost;
        if (!host) {
          throw new Error('No current window available.');
        }
        return host.getChromeWindowInfo(opts.populate === true, host.windowId === lastFocusedWindowId);
      }

      case 'windows.getLastFocused': {
        const opts = (args[0] && typeof args[0] === 'object'
          ? args[0]
          : {}) as ChromeWindowsQueryOptions;
        if (!lastFocusedHost) {
          throw new Error('No focused window available.');
        }
        return lastFocusedHost.getChromeWindowInfo(opts.populate === true, true);
      }

      case 'windows.get': {
        const windowId = typeof args[0] === 'number' ? args[0] : CHROME_WINDOW_ID_CURRENT;
        const opts = (args[1] && typeof args[1] === 'object'
          ? args[1]
          : {}) as ChromeWindowsQueryOptions;
        const host = this.resolveTargetWindowHost(sessionHosts, windowId, currentWindowHost);
        if (!host) {
          throw new Error(`No window with id: ${windowId}.`);
        }
        return host.getChromeWindowInfo(opts.populate === true, host.windowId === lastFocusedWindowId);
      }

      case 'windows.create': {
        const createData = (args[0] && typeof args[0] === 'object'
          ? args[0]
          : {}) as ChromeWindowsCreateData;
        const urls = Array.isArray(createData.url)
          ? createData.url.filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
          : typeof createData.url === 'string' && createData.url.trim().length > 0
            ? [createData.url.trim()]
            : [];
        const host = currentWindowHost ?? lastFocusedHost;
        if (!host) {
          throw new Error('No open browser window available for this profile.');
        }
        for (const url of urls) {
          host.createChromeTab({ url, active: true });
        }
        if (createData.focused !== false) {
          host.focusChromeWindow();
        }
        return host.getChromeWindowInfo(true, true);
      }

      case 'windows.update': {
        const windowId = typeof args[0] === 'number' ? args[0] : CHROME_WINDOW_ID_CURRENT;
        const updateInfo = (args[1] && typeof args[1] === 'object'
          ? args[1]
          : {}) as ChromeWindowsUpdateInfo;
        const host = this.resolveTargetWindowHost(sessionHosts, windowId, currentWindowHost);
        if (!host) {
          throw new Error(`No window with id: ${windowId}.`);
        }
        return host.updateChromeWindow(updateInfo);
      }

      case 'windows.remove': {
        const windowId = typeof args[0] === 'number' ? args[0] : CHROME_WINDOW_ID_CURRENT;
        const host = this.resolveTargetWindowHost(sessionHosts, windowId, currentWindowHost);
        if (!host) {
          throw new Error(`No window with id: ${windowId}.`);
        }
        host.closeChromeWindow();
        return undefined;
      }

      case 'commands.getAll': {
        if (!caller.extensionId) return [];
        if (!attachment) return [];
        for (const provider of attachment.commandProviders) {
          const list = provider(caller.extensionId);
          if (list.length > 0) return list;
        }
        const meta = this.resolveExtensionMetadata(attachment, caller.extensionId);
        if (meta?.commands && meta.commands.length > 0) {
          return meta.commands.map((c) => ({ ...c }));
        }
        return [];
      }

      case 'fontSettings.getFontList': {
        return MACOS_SYSTEM_FONTS.map((f) => ({ ...f }));
      }

      default:
        throw new Error(`Unsupported Chrome extension RPC method: ${method}`);
    }
  }

  // ---------------------------------------------------------------- internals

  private bindCoreRuntimeEventForwarders(attachment: SessionBridgeAttachment): void {
    if (attachment.cookiesBridge) {
      attachment.unsubCookiesChanged = attachment.cookiesBridge.subscribeChanged((changeInfo) => {
        this.broadcastEvent(attachment.session, 'cookies.onChanged', [changeInfo]);
      });
    }
    attachment.unsubWebNavigation = attachment.webNavigation.subscribe((ev) => {
      this.broadcastEvent(attachment.session, ev.event, [ev.details]);
    });
    attachment.unsubNotifications = attachment.notifications.subscribe((ev) => {
      this.sendEventToExtension(attachment.session, ev.extensionId, ev.event, ev.args);
    });
  }

  private resolveExtensionMetadata(
    attachment: SessionBridgeAttachment,
    extensionId: string,
  ): ChromeBridgeExtensionMetadata | null {
    for (const provider of attachment.extensionInfoProviders) {
      try {
        const info = provider(extensionId);
        if (info) return info;
      } catch {
        // ignore provider errors
      }
    }
    return null;
  }

  private assertNativeMessagingPermission(
    attachment: SessionBridgeAttachment,
    extId: string,
  ): void {
    const meta = this.resolveExtensionMetadata(attachment, extId);
    let permissions: string[] | null = null;
    if (meta) {
      permissions = Array.isArray(meta.permissions) ? meta.permissions : [];
    } else {
      const ses = attachment.session as {
        extensions?: {
          getExtension?: (id: string) => { manifest?: { permissions?: unknown } } | null | undefined;
        };
      };
      try {
        const loaded = ses.extensions?.getExtension?.(extId);
        const rawPerms = loaded?.manifest?.permissions;
        if (Array.isArray(rawPerms)) {
          permissions = rawPerms.filter((p): p is string => typeof p === 'string');
        }
      } catch {
        // ignore
      }
    }
    if (!permissions || !permissions.includes('nativeMessaging')) {
      throw new Error(
        `Extension "${extId}" does not have permission to use native messaging ("nativeMessaging" permission is required in manifest).`,
      );
    }
  }

  private resolveCallerWebContentsId(caller: ChromeExtensionRpcCaller): number | null {
    if (typeof caller.senderWebContentsId === 'number' && Number.isInteger(caller.senderWebContentsId)) {
      return caller.senderWebContentsId;
    }
    if (
      caller.senderWebContents &&
      typeof caller.senderWebContents.id === 'number' &&
      Number.isInteger(caller.senderWebContents.id)
    ) {
      return caller.senderWebContents.id;
    }
    if (typeof caller.senderTabId === 'number' && Number.isInteger(caller.senderTabId)) {
      return caller.senderTabId;
    }
    return null;
  }

  private resolveNativePortSenderContext(
    attachment: SessionBridgeAttachment,
    caller: ChromeExtensionRpcCaller,
  ): {
    ownerKey?: NativeMessagingOwnerKey;
    senderWebContentsId: number | null;
    senderWebContents: WebContents | null;
    senderServiceWorkerVersionId: number | null;
  } {
    const senderServiceWorkerVersionId =
      typeof caller.senderServiceWorkerVersionId === 'number' &&
      Number.isInteger(caller.senderServiceWorkerVersionId)
        ? caller.senderServiceWorkerVersionId
        : null;
    const senderWebContentsId = this.resolveCallerWebContentsId(caller);
    let senderWebContents: WebContents | null = caller.senderWebContents ?? null;
    if (!senderWebContents && senderWebContentsId !== null) {
      for (const wc of attachment.extensionFrames) {
        if (typeof wc.id === 'number' && wc.id === senderWebContentsId) {
          senderWebContents = wc;
          break;
        }
      }
    }
    const ownerKey: NativeMessagingOwnerKey | undefined =
      senderWebContentsId !== null
        ? `wc:${senderWebContentsId}`
        : senderServiceWorkerVersionId !== null
          ? `sw:${senderServiceWorkerVersionId}`
          : undefined;
    return {
      ...(ownerKey !== undefined ? { ownerKey } : {}),
      senderWebContentsId,
      senderWebContents,
      senderServiceWorkerVersionId,
    };
  }

  private trackSenderDestroy(attachment: SessionBridgeAttachment, sender: WebContents): void {
    if (attachment.trackedDestroySenders.has(sender)) return;
    attachment.trackedDestroySenders.add(sender);
    try {
      sender.once('destroyed', () => {
        attachment.extensionFrames.delete(sender);
        this.cleanupNativePortsForWebContents(attachment, sender);
      });
    } catch {
      // ignore in mock environments
    }
  }

  private cleanupNativePortsForOwner(
    attachment: SessionBridgeAttachment,
    ownerKey: NativeMessagingOwnerKey,
  ): void {
    for (const [portId, tracked] of Array.from(attachment.nativePorts.entries())) {
      if (tracked.ownerKey === ownerKey) {
        attachment.nativePorts.delete(portId);
      }
    }
    try {
      attachment.nativeMessaging.disconnectForOwner(ownerKey);
    } catch {
      // ignore
    }
  }

  private cleanupNativePortsForWebContents(
    attachment: SessionBridgeAttachment,
    webContents: WebContents,
  ): void {
    const wcId =
      typeof webContents.id === 'number' && Number.isInteger(webContents.id)
        ? webContents.id
        : null;
    const portIdsToClose = new Set<string>();
    for (const [portId, tracked] of Array.from(attachment.nativePorts.entries())) {
      if (
        tracked.senderWebContents === webContents ||
        (wcId !== null && tracked.senderWebContentsId === wcId)
      ) {
        portIdsToClose.add(portId);
        attachment.nativePorts.delete(portId);
      }
    }
    if (wcId !== null) {
      try {
        attachment.nativeMessaging.disconnectForOwner(`wc:${wcId}`);
      } catch {
        // ignore
      }
    }
    for (const portId of portIdsToClose) {
      try {
        attachment.nativeMessaging.disconnectPort(portId, { notify: false });
      } catch {
        // ignore
      }
    }
  }

  private sendNativePortEvent(
    attachment: SessionBridgeAttachment,
    extensionId: string,
    tracked: TrackedNativePort | null,
    event: string,
    args: unknown[],
  ): void {
    const payload: ChromeExtensionBridgeEvent = { event, args };

    if (tracked && typeof tracked.senderServiceWorkerVersionId === 'number') {
      const sw = attachment.activeServiceWorkers.get(tracked.senderServiceWorkerVersionId);
      if (sw) {
        try {
          if (!sw.isDestroyed()) {
            sw.send(CHROME_EXT_EVENT_CHANNEL, payload);
            return;
          }
          return;
        } catch {
          attachment.activeServiceWorkers.delete(tracked.senderServiceWorkerVersionId);
          return;
        }
      }
    }

    let targetWc: WebContents | null = tracked?.senderWebContents ?? null;
    if (!targetWc && tracked && typeof tracked.senderWebContentsId === 'number') {
      for (const wc of attachment.extensionFrames) {
        if (typeof wc.id === 'number' && wc.id === tracked.senderWebContentsId) {
          targetWc = wc;
          break;
        }
      }
    }
    if (targetWc) {
      try {
        if (!targetWc.isDestroyed()) {
          targetWc.send(CHROME_EXT_EVENT_CHANNEL, payload);
          return;
        }
        return;
      } catch {
        attachment.extensionFrames.delete(targetWc);
        return;
      }
    }

    this.sendEventToExtension(attachment.session, extensionId, event, args);
  }

  private resolveActiveTabForSession(targetSession: unknown): ChromeTabInfo | null {
    const sessionHosts = this.getHostsForSession(targetSession);
    for (const host of sessionHosts) {
      const active = host.getChromeTabs().find((t) => t.active);
      if (active) return active;
    }
    return sessionHosts[0]?.getChromeTabs()[0] ?? null;
  }

  private resolveTabAndHost(
    sessionHosts: ChromeExtensionWindowHost[],
    currentWindowHost: ChromeExtensionWindowHost | null,
    tabId: number | null,
  ): { host: ChromeExtensionWindowHost; tab: ChromeTabInfo } | null {
    if (tabId !== null) {
      for (const host of sessionHosts) {
        const tab = host.getChromeTabs().find((t) => t.id === tabId);
        if (tab) return { host, tab };
      }
      return null;
    }
    const host = currentWindowHost ?? sessionHosts[0] ?? null;
    if (!host) return null;
    const active = host.getChromeTabs().find((t) => t.active);
    return active ? { host, tab: active } : null;
  }

  private parseInjectArgs(args: unknown[]): {
    tabId: number | null;
    details: ChromeTabsInjectDetails;
  } {
    if (typeof args[0] === 'number') {
      return {
        tabId: args[0],
        details: (args[1] && typeof args[1] === 'object' ? args[1] : {}) as ChromeTabsInjectDetails,
      };
    }
    if (args[0] === null || args[0] === undefined) {
      return {
        tabId: null,
        details: (args[1] && typeof args[1] === 'object' ? args[1] : {}) as ChromeTabsInjectDetails,
      };
    }
    return {
      tabId: null,
      details: (args[0] && typeof args[0] === 'object' ? args[0] : {}) as ChromeTabsInjectDetails,
    };
  }

  private resolveInjectSource(
    extId: string,
    details: ChromeTabsInjectDetails,
    meta: ChromeBridgeExtensionMetadata | null,
    kind: 'script' | 'css',
  ): string {
    if (typeof details.code === 'string') {
      return details.code;
    }
    if (typeof details.file === 'string' && details.file.trim()) {
      if (!meta?.path) {
        throw new Error(
          `Cannot resolve ${kind} file "${details.file}" without extension directory for "${extId}".`,
        );
      }
      const resolved = resolvePathInsideExtension(meta.path, details.file.trim());
      if (!resolved || !fs.existsSync(resolved)) {
        throw new Error(`Extension ${kind} file not found: "${details.file}".`);
      }
      return fs.readFileSync(resolved, 'utf8');
    }
    throw new Error(`chrome.tabs.${kind === 'css' ? 'insertCSS' : 'executeScript'} requires "code" or "file".`);
  }

  private executeTabCssInjection(
    targetSession: unknown,
    sessionHosts: ChromeExtensionWindowHost[],
    currentWindowHost: ChromeExtensionWindowHost | null,
    extId: string,
    tabId: number | null,
    details: ChromeTabsInjectDetails,
    mode: 'insert' | 'remove',
  ): unknown {
    const located = this.resolveTabAndHost(sessionHosts, currentWindowHost, tabId);
    if (!located) {
      throw new Error(tabId !== null ? `No tab with id: ${tabId}.` : 'No active tab available.');
    }
    const attachment = this.sessions.get(targetSession);
    const meta = attachment ? this.resolveExtensionMetadata(attachment, extId) : null;
    const check = canExtensionInjectIntoUrl(located.tab.url, meta, {
      isActiveTab: located.tab.active,
    });
    if (!check.allowed) {
      throw new Error(check.reason ?? 'Extension does not have permission to inject CSS into this tab.');
    }
    const css = this.resolveInjectSource(extId, details, meta, 'css');

    if (mode === 'insert') {
      if (located.host.insertChromeTabCss) {
        const res = located.host.insertChromeTabCss(located.tab.id, css, details);
        if (res && typeof (res as Promise<unknown>).then === 'function') {
          return (res as Promise<string | void>).then(() => undefined);
        }
        return undefined;
      }
      const wc = located.host.getTabWebContents?.(located.tab.id);
      if (!wc || wc.isDestroyed() || typeof wc.insertCSS !== 'function') {
        throw new Error(`Tab ${located.tab.id} WebContents is unavailable for insertCSS.`);
      }
      const cssOrigin = details.cssOrigin === 'user' ? 'user' : 'author';
      return wc.insertCSS(css, { cssOrigin }).then((key) => {
        if (attachment && typeof key === 'string' && key) {
          let byTab = attachment.insertedCssKeys.get(extId);
          if (!byTab) {
            byTab = new Map();
            attachment.insertedCssKeys.set(extId, byTab);
          }
          let byCss = byTab.get(located.tab.id);
          if (!byCss) {
            byCss = new Map();
            byTab.set(located.tab.id, byCss);
          }
          const existing = byCss.get(css) ?? [];
          existing.push(key);
          byCss.set(css, existing);
        }
        return undefined;
      });
    }

    if (located.host.removeChromeTabCss) {
      return located.host.removeChromeTabCss(located.tab.id, css, details);
    }
    const wc = located.host.getTabWebContents?.(located.tab.id);
    if (!wc || wc.isDestroyed() || typeof wc.removeInsertedCSS !== 'function') {
      return undefined;
    }
    const keys = attachment?.insertedCssKeys.get(extId)?.get(located.tab.id)?.get(css);
    if (!keys || keys.length === 0) {
      return undefined;
    }
    attachment?.insertedCssKeys.get(extId)?.get(located.tab.id)?.delete(css);
    return Promise.all(keys.map((key) => wc.removeInsertedCSS(key).catch(() => undefined))).then(
      () => undefined,
    );
  }

  private executeTabScriptInjection(
    targetSession: unknown,
    sessionHosts: ChromeExtensionWindowHost[],
    currentWindowHost: ChromeExtensionWindowHost | null,
    extId: string,
    tabId: number | null,
    details: ChromeTabsInjectDetails,
  ): unknown {
    const located = this.resolveTabAndHost(sessionHosts, currentWindowHost, tabId);
    if (!located) {
      throw new Error(tabId !== null ? `No tab with id: ${tabId}.` : 'No active tab available.');
    }
    const attachment = this.sessions.get(targetSession);
    const meta = attachment ? this.resolveExtensionMetadata(attachment, extId) : null;
    const check = canExtensionInjectIntoUrl(located.tab.url, meta, {
      isActiveTab: located.tab.active,
    });
    if (!check.allowed) {
      throw new Error(
        check.reason ?? 'Extension does not have permission to execute script in this tab.',
      );
    }
    const code = this.resolveInjectSource(extId, details, meta, 'script');
    if (located.host.executeChromeTabScript) {
      return located.host.executeChromeTabScript(located.tab.id, code, details);
    }
    const wc = located.host.getTabWebContents?.(located.tab.id);
    if (!wc || wc.isDestroyed() || typeof wc.executeJavaScript !== 'function') {
      throw new Error(`Tab ${located.tab.id} WebContents is unavailable for executeScript.`);
    }
    return wc.executeJavaScript(code, false).then((result) => [result]);
  }

  private promoteFocus(windowId: number): void {
    this.focusOrder = [windowId, ...this.focusOrder.filter((id) => id !== windowId)];
  }

  private getHostsForSession(targetSession: unknown): ChromeExtensionWindowHost[] {
    const out: ChromeExtensionWindowHost[] = [];
    const seen = new Set<number>();
    const matchesSession = (host: ChromeExtensionWindowHost): boolean =>
      !host.isDestroyed() && host.getBrowsingSession() === targetSession;

    for (const id of this.focusOrder) {
      const host = this.hosts.get(id);
      if (host && matchesSession(host)) {
        out.push(host);
        seen.add(id);
      }
    }
    for (const host of this.hosts.values()) {
      if (!seen.has(host.windowId) && matchesSession(host)) {
        out.push(host);
      }
    }
    return out;
  }

  private resolveTargetWindowHost(
    sessionHosts: ChromeExtensionWindowHost[],
    windowId: number | undefined,
    currentWindowHost: ChromeExtensionWindowHost | null,
  ): ChromeExtensionWindowHost | null {
    if (windowId === undefined || windowId === CHROME_WINDOW_ID_CURRENT) {
      return currentWindowHost ?? sessionHosts[0] ?? null;
    }
    return sessionHosts.find((h) => h.windowId === windowId) ?? null;
  }

  private resolveParentWindowIdForFrame(webContents: WebContents): number | null {
    const explicit = this.frameParentWindowIds.get(webContents);
    if (typeof explicit === 'number' && this.hosts.has(explicit)) {
      return explicit;
    }
    const electron = loadElectronBridgeRuntime();
    if (electron?.BrowserWindow) {
      try {
        const bw = electron.BrowserWindow.fromWebContents(webContents);
        const parent = bw?.getParentWindow?.();
        if (parent) {
          for (const host of this.hosts.values()) {
            if (!host.isDestroyed() && host.getHostBaseWindow?.() === parent) {
              return host.windowId;
            }
          }
        }
      } catch {
        // ignore
      }
    }
    return null;
  }

  private installSessionHooks(
    attachment: SessionBridgeAttachment,
    explicitPreloadPath?: string,
  ): void {
    const ses = attachment.session as Partial<Session>;
    const preloadPath = explicitPreloadPath ?? resolveDefaultExtensionApiPreloadPath();

    if (typeof ses.registerPreloadScript === 'function' && fs.existsSync(preloadPath)) {
      try {
        const swId = ses.registerPreloadScript({
          type: 'service-worker',
          filePath: preloadPath,
          includeGlobs: ['chrome-extension://*'],
        });
        attachment.preloadIds.push(swId);
      } catch (error) {
        attachment.log(`failed registering service-worker extension preload: ${String(error)}`);
      }
      try {
        const frameId = ses.registerPreloadScript({
          type: 'frame',
          filePath: preloadPath,
          includeGlobs: ['chrome-extension://*'],
        });
        attachment.preloadIds.push(frameId);
      } catch (error) {
        attachment.log(`failed registering frame extension preload: ${String(error)}`);
      }
    }

    const serviceWorkers = ses.serviceWorkers;
    if (serviceWorkers && typeof serviceWorkers.on === 'function') {
      const bindWorker = (versionId: number): void => {
        if (typeof serviceWorkers.getWorkerFromVersionID !== 'function') return;
        let sw: ServiceWorkerMain | undefined;
        try {
          sw = serviceWorkers.getWorkerFromVersionID(versionId);
        } catch {
          return;
        }
        if (!sw || sw.isDestroyed()) return;
        const extId = extractExtensionIdFromUrl(sw.scope);
        if (!extId) return;
        attachment.activeServiceWorkers.set(versionId, sw);
        if (attachment.boundServiceWorkers.has(sw)) return;
        attachment.boundServiceWorkers.add(sw);
        try {
          sw.ipc.handle(CHROME_EXT_RPC_CHANNEL, (_event, method: string, args: unknown[]) => {
            return this.dispatchRpc(
              attachment.session,
              {
                extensionId: extId,
                currentWindowId: null,
                profileId: attachment.profileId,
                senderServiceWorkerVersionId: versionId,
              },
              method,
              args,
            );
          });
        } catch (error) {
          attachment.log(`failed binding SW IPC for ${extId}: ${String(error)}`);
        }
      };

      const onStatusChanged = (details: { versionId: number; runningStatus: string }): void => {
        if (details.runningStatus === 'stopped') {
          attachment.activeServiceWorkers.delete(details.versionId);
          this.cleanupNativePortsForOwner(attachment, `sw:${details.versionId}`);
          return;
        }
        bindWorker(details.versionId);
      };

      serviceWorkers.on('running-status-changed', onStatusChanged);
      attachment.detachServiceWorkerListener = () => {
        try {
          serviceWorkers.off?.('running-status-changed', onStatusChanged);
        } catch {
          // ignore
        }
      };

      // Bind any already-running extension service workers in this session.
      try {
        const running = serviceWorkers.getAllRunning?.() ?? {};
        for (const versionKey of Object.keys(running)) {
          const versionId = Number(versionKey);
          if (Number.isInteger(versionId)) {
            bindWorker(versionId);
          }
        }
      } catch {
        // ignore
      }
    }
  }

  private teardownSessionHooks(attachment: SessionBridgeAttachment): void {
    try {
      attachment.detachServiceWorkerListener?.();
    } catch {
      // ignore
    }
    attachment.detachServiceWorkerListener = null;
    attachment.activeServiceWorkers.clear();
    attachment.extensionFrames.clear();
    attachment.extensionInfoProviders.clear();
    attachment.insertedCssKeys.clear();

    try {
      attachment.unsubCookiesChanged?.();
    } catch {
      // ignore
    }
    attachment.unsubCookiesChanged = null;
    try {
      attachment.unsubWebNavigation?.();
    } catch {
      // ignore
    }
    attachment.unsubWebNavigation = null;
    try {
      attachment.unsubNotifications?.();
    } catch {
      // ignore
    }
    attachment.unsubNotifications = null;

    if (attachment.ownsActionStore) {
      try {
        attachment.actionStore.dispose();
      } catch {
        // ignore
      }
    }
    if (attachment.ownsContextMenus) {
      try {
        attachment.contextMenus.dispose();
      } catch {
        // ignore
      }
    }
    if (attachment.ownsCookiesBridge) {
      try {
        attachment.cookiesBridge?.dispose();
      } catch {
        // ignore
      }
    }
    if (attachment.ownsWebNavigation) {
      try {
        attachment.webNavigation.dispose();
      } catch {
        // ignore
      }
    }
    if (attachment.ownsNotifications) {
      try {
        attachment.notifications.dispose();
      } catch {
        // ignore
      }
    }
    for (const portId of Array.from(attachment.nativePorts.keys())) {
      try {
        attachment.nativeMessaging.disconnectPort(portId, { notify: false });
      } catch {
        // ignore
      }
    }
    attachment.nativePorts.clear();
    if (attachment.ownsNativeMessaging) {
      try {
        void attachment.nativeMessaging.dispose().catch(() => undefined);
      } catch {
        // ignore
      }
    }

    const ses = attachment.session as Partial<Session>;
    if (typeof ses.unregisterPreloadScript === 'function') {
      for (const id of attachment.preloadIds) {
        try {
          ses.unregisterPreloadScript(id);
        } catch {
          // ignore
        }
      }
    }
    attachment.preloadIds.length = 0;
  }

  private ensureGlobalFrameIpcHandler(): void {
    if (this.ipcRegistered) return;
    const electron = loadElectronBridgeRuntime();
    if (!electron?.ipcMain) return;
    this.ipcRegistered = true;

    electron.ipcMain.handle(
      CHROME_EXT_RPC_CHANNEL,
      (event: IpcMainInvokeEvent, method: string, args: unknown[]) => {
        const sender = event.sender;
        if (!sender || sender.isDestroyed()) {
          throw new Error('Extension RPC sender is no longer available.');
        }
        const senderUrl = sender.getURL();
        const extId = extractExtensionIdFromUrl(senderUrl);
        if (!extId) {
          throw new Error('Extension API bridge is restricted to chrome-extension:// origins.');
        }
        const senderSession = sender.session;
        if (!senderSession || isIsolatedShellSession(senderSession)) {
          throw new Error('Extension API bridge is unavailable for this session.');
        }
        const attachment = this.sessions.get(senderSession);
        if (attachment) {
          attachment.extensionFrames.add(sender);
          this.trackSenderDestroy(attachment, sender);
        }
        const currentWindowId = this.resolveParentWindowIdForFrame(sender);
        return this.dispatchRpc(
          senderSession,
          {
            extensionId: extId,
            currentWindowId,
            profileId: attachment?.profileId,
            senderTabId: typeof sender.id === 'number' ? sender.id : null,
            senderWebContentsId: typeof sender.id === 'number' ? sender.id : null,
            senderWebContents: sender,
          },
          method,
          args,
        );
      },
    );
  }
}

/** Process-wide registry mapping profile browsing sessions & `MainWindow` hosts for Chrome extension APIs. */
export const chromeExtensionBridgeRegistry = new ChromeExtensionBridgeRegistry();
