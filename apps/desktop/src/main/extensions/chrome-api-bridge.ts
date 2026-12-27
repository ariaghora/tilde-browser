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
}

export interface ChromeExtensionRpcCaller {
  extensionId: string | null;
  currentWindowId: number | null;
  profileId?: string;
}

export interface AttachExtensionBridgeSessionOptions {
  profileId?: string;
  preloadPath?: string;
  getExtensionCommands?: (extensionId: string) => ChromeCommandInfo[];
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

// ---------------------------------------------------------------------------
// Per-session & multi-window Chrome Extension API Bridge Registry
// ---------------------------------------------------------------------------

interface SessionBridgeAttachment {
  readonly session: unknown;
  profileId?: string;
  readonly preloadIds: string[];
  readonly commandProviders: Set<(extensionId: string) => ChromeCommandInfo[]>;
  readonly extensionFrames: Set<WebContents>;
  readonly boundServiceWorkers: WeakSet<object>;
  readonly activeServiceWorkers: Map<number, ServiceWorkerMain>;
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
    const cleanup = (): void => {
      if (attachment) {
        attachment.extensionFrames.delete(webContents);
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
    if (isShellSessionObject(targetSession)) {
      log('refusing to attach Chrome extension API bridge to isolated shell session');
      return () => undefined;
    }

    let attachment = this.sessions.get(targetSession);
    if (!attachment) {
      attachment = {
        session: targetSession,
        profileId: options.profileId,
        preloadIds: [],
        commandProviders: new Set(),
        extensionFrames: new Set(),
        boundServiceWorkers: new WeakSet(),
        activeServiceWorkers: new Map(),
        detachServiceWorkerListener: null,
        refCount: 0,
        log,
      };
      this.sessions.set(targetSession, attachment);
      this.installSessionHooks(attachment, options.preloadPath);
    } else if (options.profileId && !attachment.profileId) {
      attachment.profileId = options.profileId;
    }

    attachment.refCount += 1;
    if (options.getExtensionCommands) {
      attachment.commandProviders.add(options.getExtensionCommands);
    }

    this.ensureGlobalFrameIpcHandler();

    let detached = false;
    return () => {
      if (detached) return;
      detached = true;
      if (options.getExtensionCommands) {
        attachment!.commandProviders.delete(options.getExtensionCommands);
      }
      attachment!.refCount = Math.max(0, attachment!.refCount - 1);
      if (attachment!.refCount === 0) {
        this.teardownSessionHooks(attachment!);
        this.sessions.delete(targetSession);
      }
    };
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
    const lastFocusedHost = sessionHosts[0] ?? null;
    const lastFocusedWindowId = lastFocusedHost?.windowId ?? null;
    const currentWindowHost =
      (caller.currentWindowId !== null
        ? sessionHosts.find((h) => h.windowId === caller.currentWindowId)
        : undefined) ?? lastFocusedHost;
    const currentWindowId = currentWindowHost?.windowId ?? lastFocusedWindowId;

    switch (method) {
      case 'extension.isAllowedFileSchemeAccess':
        return true;

      case 'extension.isAllowedIncognitoAccess':
        return false;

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
        const attachment = this.sessions.get(targetSession);
        if (!attachment) return [];
        for (const provider of attachment.commandProviders) {
          const list = provider(caller.extensionId);
          if (list.length > 0) return list;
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
        if (!senderSession || isShellSessionObject(senderSession)) {
          throw new Error('Extension API bridge is unavailable for this session.');
        }
        const attachment = this.sessions.get(senderSession);
        if (attachment) {
          attachment.extensionFrames.add(sender);
          sender.once('destroyed', () => {
            attachment.extensionFrames.delete(sender);
          });
        }
        const currentWindowId = this.resolveParentWindowIdForFrame(sender);
        return this.dispatchRpc(
          senderSession,
          {
            extensionId: extId,
            currentWindowId,
            profileId: attachment?.profileId,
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
