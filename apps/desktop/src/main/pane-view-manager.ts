/**
 * Multi-WebContentsView pane manager.
 *
 * One WebContentsView per pane, mounted above the full-window chrome
 * WebContentsView only for the panes of the active tab. Inactive tab panes
 * keep their live webContents (history, media, login state) but are detached
 * from the view hierarchy so they consume no compositing or pointer events.
 *
 * Islands are 12 pt rounded (design token `radius.island`). Each pane view
 * covers the pane's `contentRect`, kept 1 px inside the island so the chrome
 * view's 1 px rim is never covered. `setBorderRadius(11)` is the radius
 * concentric with the island's 12 pt corners at that inset.
 *
 * With auto-hide titlebars `contentRect` is the whole pane, so all four
 * rounded corners line up with the island. With pinned titlebars the view
 * starts below the header. Electron rounds all four corners of a view with one
 * radius, and on macOS a parent view does not clip a child WebContentsView, so
 * the top corners cannot be made square natively. Instead the page background
 * colour is sampled and the chrome view paints it behind the view, which makes
 * those corners read as square.
 */

import { clipboard, Menu, WebContentsView } from 'electron';
import type {
  BaseWindow,
  ContextMenuParams,
  MenuItemConstructorOptions,
  WebContents,
} from 'electron';
import type { DockDirection, Rect, WorkspaceSnapshot } from '../shared/contract';
import { LAYOUT, type PaneMetadataPatch } from './engine-adapter';
import { hostnameOf, isWebUrl } from './url';

type ContentView = BaseWindow['contentView'];

/** Standard browser zoom factors (1.0 = 100%). */
export const ZOOM_FACTORS: readonly number[] = [
  0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0,
];

export const MIN_ZOOM_FACTOR = ZOOM_FACTORS[0]!;
export const MAX_ZOOM_FACTOR = ZOOM_FACTORS[ZOOM_FACTORS.length - 1]!;

export function clampZoomFactor(factor: number): number {
  if (!Number.isFinite(factor) || factor <= 0) return 1.0;
  const clamped = Math.min(MAX_ZOOM_FACTOR, Math.max(MIN_ZOOM_FACTOR, factor));
  return Math.round(clamped * 100) / 100;
}

export function stepZoomFactor(current: number, direction: 'in' | 'out'): number {
  const normalized = clampZoomFactor(current);
  if (direction === 'in') {
    for (const step of ZOOM_FACTORS) {
      if (step > normalized + 0.005) return step;
    }
    return MAX_ZOOM_FACTOR;
  }
  for (let i = ZOOM_FACTORS.length - 1; i >= 0; i -= 1) {
    const step = ZOOM_FACTORS[i]!;
    if (step < normalized - 0.005) return step;
  }
  return MIN_ZOOM_FACTOR;
}

/** Converts a linear zoom factor (1.0 = 100%) to Chromium's logarithmic zoom level (`1.2 ^ level = factor`). */
export function zoomFactorToLevel(factor: number): number {
  const clamped = clampZoomFactor(factor);
  if (Math.abs(clamped - 1.0) < 0.001) return 0;
  return Math.log(clamped) / Math.log(1.2);
}

export type LinkOpenDefaultMode = 'split' | 'tab';

export type WindowOpenDecision =
  | { kind: 'block' }
  | { kind: 'allow-popup'; width: number; height: number }
  | { kind: 'route'; target: 'split' | 'tab'; url: string };

const OAUTH_HOST_PATTERNS = [
  /^accounts\.google\.com$/i,
  /^appleid\.apple\.com$/i,
  /^login\.microsoftonline\.com$/i,
  /^login\.live\.com$/i,
  /(?:^|\.)auth0\.com$/i,
  /(?:^|\.)okta\.com$/i,
  /^id\.atlassian\.com$/i,
];

const OAUTH_PATH_PATTERN = /\/(?:oauth2?|authorize|auth\/|login\/oauth|openid|sso|saml|signin)/i;

function parsePopupFeatures(features: string | undefined): {
  width?: number;
  height?: number;
  isPopupFlag: boolean;
} {
  if (!features) return { isPopupFlag: false };
  let width: number | undefined;
  let height: number | undefined;
  let isPopupFlag = false;
  for (const part of features.split(',')) {
    const [rawKey, rawVal] = part.split('=').map((s) => s.trim().toLowerCase());
    if (!rawKey) continue;
    if (rawKey === 'width' || rawKey === 'innerwidth') {
      const parsed = Number(rawVal);
      if (Number.isFinite(parsed) && parsed > 0) width = parsed;
    } else if (rawKey === 'height' || rawKey === 'innerheight') {
      const parsed = Number(rawVal);
      if (Number.isFinite(parsed) && parsed > 0) height = parsed;
    } else if (
      (rawKey === 'popup' || rawKey === 'dialog' || rawKey === 'menubar' || rawKey === 'toolbar') &&
      (rawVal === undefined || rawVal === 'yes' || rawVal === '1' || rawVal === 'true' || rawVal === 'no' || rawVal === '0')
    ) {
      if (rawKey === 'popup' || rawKey === 'dialog') {
        if (rawVal !== 'no' && rawVal !== '0') isPopupFlag = true;
      } else if (rawVal === 'no' || rawVal === '0') {
        isPopupFlag = true;
      }
    }
  }
  return { width, height, isPopupFlag };
}

function isLikelyAuthPopupUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (OAUTH_HOST_PATTERNS.some((pattern) => pattern.test(parsed.hostname))) return true;
    return OAUTH_PATH_PATTERN.test(parsed.pathname);
  } catch {
    return false;
  }
}

/**
 * Classifies an Electron `setWindowOpenHandler` request:
 * - Non-web / unsafe URLs are blocked.
 * - True OAuth / small modal auth popups (`width`/`height` <= 900 or popup features) are allowed
 *   so `window.opener` auth flows work natively.
 * - `background-tab` (`⌘`-click) opens in a new tab.
 * - Regular `target="_blank"` links route into an adjacent split pane (or new tab if user default is `'tab'`).
 */
export function classifyWindowOpenAction(
  details: { url?: string; disposition?: string; features?: string },
  options: { defaultMode?: LinkOpenDefaultMode } = {},
): WindowOpenDecision {
  const targetUrl = typeof details.url === 'string' ? details.url.trim() : '';
  if (!targetUrl || (!isWebUrl(targetUrl) && !targetUrl.startsWith('about:'))) {
    return { kind: 'block' };
  }

  const parsedFeatures = parsePopupFeatures(details.features);
  const hasSmallModalBounds =
    parsedFeatures.width !== undefined &&
    parsedFeatures.height !== undefined &&
    parsedFeatures.width <= 900 &&
    parsedFeatures.height <= 900;
  const looksLikeModalPopup =
    hasSmallModalBounds ||
    (parsedFeatures.isPopupFlag && (details.disposition === 'new-window' || isLikelyAuthPopupUrl(targetUrl))) ||
    (details.disposition === 'new-window' && isLikelyAuthPopupUrl(targetUrl));

  if (looksLikeModalPopup && !targetUrl.startsWith('about:')) {
    return {
      kind: 'allow-popup',
      width: Math.max(360, Math.min(900, Math.round(parsedFeatures.width ?? 520))),
      height: Math.max(420, Math.min(900, Math.round(parsedFeatures.height ?? 680))),
    };
  }

  // `⌘`-click in Chromium/Electron emits `background-tab`.
  if (details.disposition === 'background-tab') {
    return { kind: 'route', target: 'tab', url: targetUrl };
  }

  const defaultMode: LinkOpenDefaultMode =
    options.defaultMode ??
    (process.env.TILDE_LINK_OPEN_MODE === 'tab' ? 'tab' : 'split');

  return { kind: 'route', target: defaultMode, url: targetUrl };
}

export interface PaneContextMenuActions {
  canGoBack: boolean;
  canGoForward: boolean;
  openLinkInSplitRight(url: string): void;
  openLinkInSplitBelow(url: string): void;
  openLinkInNewTab(url: string): void;
  copyText(text: string): void;
  saveImage(srcUrl: string): void;
  copyImageAt(x: number, y: number): void;
  goBack(): void;
  goForward(): void;
  reload(): void;
  inspectElement(x: number, y: number): void;
}

export function buildPaneContextMenuTemplate(
  params: Pick<
    ContextMenuParams,
    'linkURL' | 'mediaType' | 'srcURL' | 'isEditable' | 'selectionText' | 'x' | 'y'
  >,
  actions: PaneContextMenuActions,
): MenuItemConstructorOptions[] {
  const items: MenuItemConstructorOptions[] = [];

  if (params.linkURL && (isWebUrl(params.linkURL) || params.linkURL.startsWith('mailto:'))) {
    const linkUrl = params.linkURL;
    if (isWebUrl(linkUrl)) {
      items.push(
        {
          label: 'Open Link in Split Right',
          click: () => actions.openLinkInSplitRight(linkUrl),
        },
        {
          label: 'Open Link in Split Below',
          click: () => actions.openLinkInSplitBelow(linkUrl),
        },
        {
          label: 'Open Link in New Tab',
          click: () => actions.openLinkInNewTab(linkUrl),
        },
      );
    }
    items.push(
      {
        label: 'Copy Link',
        click: () => actions.copyText(linkUrl),
      },
      { type: 'separator' },
    );
  }

  if (params.mediaType === 'image' && params.srcURL) {
    const srcUrl = params.srcURL;
    items.push(
      {
        label: 'Save Image',
        click: () => actions.saveImage(srcUrl),
      },
      {
        label: 'Copy Image',
        click: () => actions.copyImageAt(params.x, params.y),
      },
      {
        label: 'Copy Image Address',
        click: () => actions.copyText(srcUrl),
      },
      { type: 'separator' },
    );
  }

  if (params.isEditable) {
    items.push(
      { role: 'cut' },
      { role: 'copy' },
      { role: 'paste' },
      { role: 'selectAll' },
      { type: 'separator' },
    );
  } else if (params.selectionText && params.selectionText.trim().length > 0) {
    items.push({ role: 'copy' }, { type: 'separator' });
  }

  items.push(
    { label: 'Back', enabled: actions.canGoBack, click: () => actions.goBack() },
    { label: 'Forward', enabled: actions.canGoForward, click: () => actions.goForward() },
    { label: 'Reload', click: () => actions.reload() },
    { type: 'separator' },
    {
      label: 'Inspect Element',
      click: () => actions.inspectElement(params.x, params.y),
    },
  );

  return items;
}

function safeWebContentsUrl(wc: WebContents): string {
  try {
    return wc.getURL() || '';
  } catch {
    return '';
  }
}

function safeWebContentsTitle(wc: WebContents): string {
  try {
    return wc.getTitle() || '';
  } catch {
    return '';
  }
}

export interface PaneNavigationEvent {
  paneId: string;
  type: 'navigate' | 'title' | 'favicon';
  url: string;
  title?: string;
  faviconUrl?: string;
}

export interface PaneFoundInPageResult {
  requestId: number;
  activeMatchOrdinal: number;
  matches: number;
  finalUpdate: boolean;
}

export interface PaneViewCallbacks {
  onMetadata(paneId: string, patch: PaneMetadataPatch): void;
  onRequestNewTab(url: string): void;
  onRequestSplit?(paneId: string, direction: DockDirection, url: string): void;
  onFocus(paneId: string): void;
  onWebContentsCreated?(paneId: string, webContents: WebContents): void;
  /** The sampled background colour of a pane's page changed. */
  onPageBackground?(paneId: string): void;
  /** Navigation, title, or favicon event for persistent browsing history. */
  onNavigationEvent?(event: PaneNavigationEvent): void;
  /** Chromium `found-in-page` result update for active Find in Page sessions. */
  onFoundInPage?(paneId: string, result: PaneFoundInPageResult): void;
  /** Per-pane zoom factor changed (1.0 = 100%). */
  onZoomChange?(paneId: string, zoomFactor: number): void;
}

export interface PaneViewManagerOptions {
  contentView: ContentView;
  userAgent: string;
  panePreloadPath?: string;
  callbacks: PaneViewCallbacks;
  log?: (message: string) => void;
}

export interface PaneViewSyncOptions {
  /** Every pane id still open across all tabs (used to dispose closed panes). */
  openPaneIds: Set<string>;
}

export interface PaneViewCapabilities {
  borderRadiusSupported: boolean;
  borderRadiusApplied: boolean;
  borderRadiusRadius: number;
  setVisibleSupported: boolean;
  viewCount: number;
}

interface PaneViewRecord {
  paneId: string;
  view: WebContentsView;
  requestedUrl: string | null;
  appliedBounds: Rect | null;
  mounted: boolean;
  pageBackground: string | null;
  zoomFactor: number;
}

/** Reads the colour a page paints behind its content. Runs in the page. */
const PAGE_BACKGROUND_SCRIPT = `(() => {
  const clear = (c) => !c || c === 'transparent' || /,\\s*0\\)$/.test(c) || /\\/\\s*0\\)$/.test(c);
  const read = (el) => (el ? getComputedStyle(el).backgroundColor : '');
  const body = read(document.body);
  if (!clear(body)) return body;
  const root = read(document.documentElement);
  if (!clear(root)) return root;
  const dark = matchMedia('(prefers-color-scheme: dark)').matches &&
    /dark/.test(getComputedStyle(document.documentElement).colorScheme || '');
  return dark ? '#121212' : '#ffffff';
})()`;

/** Only plain CSS colour values are passed on to the shell stylesheet. */
const CSS_COLOR_PATTERN =
  /^(?:#[0-9a-f]{3,8}|(?:rgba?|hsla?|oklch|oklab|lab|lch|color)\([\w\s.,%/+-]+\))$/i;

interface GuardedView {
  setBorderRadius?: (radius: number) => void;
  setBackgroundColor?: (color: string) => void;
  setVisible?: (visible: boolean) => void;
}

/** Margin kept free on the left, right and bottom of a pane view for the island rim. */
export const PANE_VIEW_RIM_INSET = 1;

/** Corner radius of a pane view, concentric with the island corners. */
export const PANE_VIEW_RADIUS = Math.max(0, LAYOUT.islandRadius - PANE_VIEW_RIM_INSET);

/**
 * Integral bounds of a pane's page view: the pane's content rect, kept
 * `PANE_VIEW_RIM_INSET` inside the island on every side that touches the rim.
 */
export function paneViewBoundsFor(pane: { rect: Rect; contentRect: Rect }): Rect {
  // Integral bounds: avoid subpixel seams between adjacent pane views.
  const left = Math.round(pane.rect.x) + PANE_VIEW_RIM_INSET;
  const right = Math.round(pane.rect.x + pane.rect.width) - PANE_VIEW_RIM_INSET;
  const top = Math.max(
    Math.round(pane.rect.y) + PANE_VIEW_RIM_INSET,
    Math.round(pane.contentRect.y),
  );
  const bottom = Math.round(pane.rect.y + pane.rect.height) - PANE_VIEW_RIM_INSET;
  return {
    x: left,
    y: top,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  };
}

export class PaneViewManager {
  private readonly contentView: ContentView;
  private readonly userAgent: string;
  private readonly panePreloadPath?: string;
  private readonly callbacks: PaneViewCallbacks;
  private readonly log: (message: string) => void;
  private readonly records = new Map<string, PaneViewRecord>();
  private readonly hostWindow?: BaseWindow;

  private borderRadiusSupported = false;
  private borderRadiusApplied = false;
  private borderRadiusRadius: number = PANE_VIEW_RADIUS;
  private borderRadiusChecked = false;
  private setVisibleSupported = false;

  constructor(options: PaneViewManagerOptions & { window?: BaseWindow }) {
    this.contentView = options.contentView;
    this.userAgent = options.userAgent;
    this.panePreloadPath = options.panePreloadPath;
    this.callbacks = options.callbacks;
    this.hostWindow = options.window;
    this.log = options.log ?? ((message) => console.log(`[tilde:panes] ${message}`));
  }

  getCapabilities(): PaneViewCapabilities {
    return {
      borderRadiusSupported: this.borderRadiusSupported,
      borderRadiusApplied: this.borderRadiusApplied,
      borderRadiusRadius: this.borderRadiusRadius,
      setVisibleSupported: this.setVisibleSupported,
      viewCount: this.records.size,
    };
  }

  /** Bounds last applied to a pane's view, or null when it has none. */
  getAppliedBounds(paneId: string): Rect | null {
    const applied = this.records.get(paneId)?.appliedBounds;
    return applied ? { ...applied } : null;
  }

  /** True when the pane's WebContentsView is currently attached to contentView. */
  isMounted(paneId: string): boolean {
    return this.records.get(paneId)?.mounted === true;
  }

  /** Returns the mounted WebContentsView for a pane, or null if not mounted. */
  getView(paneId: string): WebContentsView | null {
    const record = this.records.get(paneId);
    if (!record || !record.mounted) return null;
    return record.view;
  }

  getWebContents(paneId: string): WebContents | null {
    const record = this.records.get(paneId);
    if (!record) return null;
    const wc = record.view.webContents;
    return wc.isDestroyed() ? null : wc;
  }

  /** Resolves the owning pane id for a pane WebContents, or null if untrusted/unknown. */
  getPaneIdForWebContents(wc: WebContents): string | null {
    for (const [paneId, record] of this.records.entries()) {
      if (record.view.webContents === wc) return paneId;
    }
    return null;
  }

  focusPaneView(paneId: string): void {
    const record = this.records.get(paneId);
    if (!record || !record.mounted) return;
    const wc = record.view.webContents;
    if (wc.isDestroyed()) return;
    try {
      wc.focus();
    } catch (error) {
      this.log(`could not focus pane ${paneId}: ${String(error)}`);
    }
  }

  reload(paneId: string): void {
    const wc = this.getWebContents(paneId);
    if (!wc) return;
    try {
      wc.reload();
    } catch (error) {
      this.log(`reload failed for pane ${paneId}: ${String(error)}`);
    }
  }

  goBack(paneId: string): void {
    const wc = this.getWebContents(paneId);
    if (!wc) return;
    try {
      const history = (wc as unknown as { navigationHistory?: { canGoBack?(): boolean; goBack?(): void } })
        .navigationHistory;
      if (history && typeof history.canGoBack === 'function' && history.canGoBack()) {
        history.goBack?.();
      } else if (typeof (wc as unknown as { goBack?: () => void }).goBack === 'function') {
        (wc as unknown as { goBack: () => void }).goBack();
      }
    } catch (error) {
      this.log(`goBack failed for pane ${paneId}: ${String(error)}`);
    }
  }

  goForward(paneId: string): void {
    const wc = this.getWebContents(paneId);
    if (!wc) return;
    try {
      const history = (wc as unknown as { navigationHistory?: { canGoForward?(): boolean; goForward?(): void } })
        .navigationHistory;
      if (history && typeof history.canGoForward === 'function' && history.canGoForward()) {
        history.goForward?.();
      } else if (typeof (wc as unknown as { goForward?: () => void }).goForward === 'function') {
        (wc as unknown as { goForward: () => void }).goForward();
      }
    } catch (error) {
      this.log(`goForward failed for pane ${paneId}: ${String(error)}`);
    }
  }

  // --------------------------------------------------- find, zoom, audio mute

  findInPage(
    paneId: string,
    query: string,
    options: { forward?: boolean; findNext?: boolean; matchCase?: boolean } = {},
  ): number | null {
    const wc = this.getWebContents(paneId);
    if (!wc) return null;
    const trimmed = query;
    if (!trimmed) {
      this.stopFindInPage(paneId, true);
      return null;
    }
    try {
      return wc.findInPage(trimmed, {
        forward: options.forward !== false,
        findNext: options.findNext === true,
        matchCase: options.matchCase === true,
      });
    } catch (error) {
      this.log(`findInPage failed for pane ${paneId}: ${String(error)}`);
      return null;
    }
  }

  stopFindInPage(paneId: string, clearSelection = true): void {
    const wc = this.getWebContents(paneId);
    if (!wc) return;
    try {
      wc.stopFindInPage(clearSelection ? 'clearSelection' : 'keepSelection');
    } catch (error) {
      this.log(`stopFindInPage failed for pane ${paneId}: ${String(error)}`);
    }
  }

  getZoomFactor(paneId: string): number {
    return this.records.get(paneId)?.zoomFactor ?? 1.0;
  }

  setZoomFactor(paneId: string, factor: number): number {
    const clamped = clampZoomFactor(factor);
    const record = this.records.get(paneId);
    if (record) {
      record.zoomFactor = clamped;
      const wc = record.view.webContents;
      if (!wc.isDestroyed()) {
        try {
          wc.setZoomLevel(zoomFactorToLevel(clamped));
        } catch (error) {
          this.log(`setZoomLevel failed for pane ${paneId}: ${String(error)}`);
        }
      }
    }
    this.callbacks.onZoomChange?.(paneId, clamped);
    return clamped;
  }

  zoomIn(paneId: string): number {
    return this.setZoomFactor(paneId, stepZoomFactor(this.getZoomFactor(paneId), 'in'));
  }

  zoomOut(paneId: string): number {
    return this.setZoomFactor(paneId, stepZoomFactor(this.getZoomFactor(paneId), 'out'));
  }

  resetZoom(paneId: string): number {
    return this.setZoomFactor(paneId, 1.0);
  }

  setAudioMuted(paneId: string, muted: boolean): boolean {
    const wc = this.getWebContents(paneId);
    if (!wc) {
      this.callbacks.onMetadata(paneId, { isMuted: muted });
      return muted;
    }
    try {
      wc.setAudioMuted(muted);
    } catch (error) {
      this.log(`setAudioMuted failed for pane ${paneId}: ${String(error)}`);
    }
    const actualMuted = this.isMuted(wc);
    this.callbacks.onMetadata(paneId, {
      isMuted: actualMuted,
      isAudible: this.isAudible(wc),
    });
    return actualMuted;
  }

  toggleAudioMuted(paneId: string): boolean {
    const wc = this.getWebContents(paneId);
    const currentlyMuted = wc ? this.isMuted(wc) : false;
    return this.setAudioMuted(paneId, !currentlyMuted);
  }

  /**
   * Reconcile mounted WebContentsViews with both tiled and floating panes of
   * the active workspace snapshot. Returns true when any view was newly
   * attached.
   */
  sync(snapshot: WorkspaceSnapshot | null, options: PaneViewSyncOptions): boolean {
    for (const [paneId, record] of [...this.records.entries()]) {
      if (!options.openPaneIds.has(paneId)) {
        this.disposeRecord(record);
        this.records.delete(paneId);
      }
    }

    if (!snapshot) return false;

    let attached = false;
    const activeIds = new Set<string>();
    const orderedPanes = [
      ...snapshot.panes,
      ...[...(snapshot.floatingPanes ?? [])].sort((a, b) => a.zIndex - b.zIndex),
    ];

    for (const pane of orderedPanes) {
      activeIds.add(pane.id);
      const record = this.ensureRecord(pane.id, pane.url, pane.isMuted);
      if (pane.url && pane.url !== record.requestedUrl) {
        this.loadUrl(record, pane.url);
      }
      this.applyBounds(record, pane);
      if (this.mount(record)) attached = true;
    }

    for (const record of this.records.values()) {
      if (!activeIds.has(record.paneId)) {
        this.unmount(record);
      }
    }
    return attached;
  }

  /** Background colour last sampled from a pane's page, or null. */
  getPageBackground(paneId: string): string | null {
    return this.records.get(paneId)?.pageBackground ?? null;
  }

  disposeAll(): void {
    for (const record of [...this.records.values()]) {
      this.disposeRecord(record);
    }
    this.records.clear();
  }

  // ---------------------------------------------------------------- internals

  private ensureRecord(paneId: string, initialUrl: string, initialMuted = false): PaneViewRecord {
    const existing = this.records.get(paneId);
    if (existing) return existing;

    const view = new WebContentsView({
      webPreferences: {
        ...(this.panePreloadPath ? { preload: this.panePreloadPath } : {}),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        // castLabs ECS: keep the legacy plugin/CDM path enabled for Widevine.
        plugins: true,
        spellcheck: true,
        backgroundThrottling: false,
      },
    });

    const guarded = view as unknown as GuardedView;
    try {
      guarded.setBackgroundColor?.('#101114');
    } catch {
      // optional on this Electron version
    }

    if (typeof guarded.setVisible === 'function') {
      this.setVisibleSupported = true;
    }

    if (typeof guarded.setBorderRadius === 'function') {
      this.borderRadiusSupported = true;
      try {
        guarded.setBorderRadius(this.borderRadiusRadius);
        this.borderRadiusApplied = true;
        if (!this.borderRadiusChecked) {
          this.log(`WebContentsView.setBorderRadius(${this.borderRadiusRadius}) applied`);
        }
      } catch (error) {
        this.log(`setBorderRadius(${this.borderRadiusRadius}) failed: ${String(error)}`);
      }
    } else if (!this.borderRadiusChecked) {
      this.log('WebContentsView.setBorderRadius is not available on this Electron build');
    }
    this.borderRadiusChecked = true;

    const wc = view.webContents;
    try {
      wc.setUserAgent(this.userAgent);
    } catch (error) {
      this.log(`could not set pane user agent: ${String(error)}`);
    }
    if (initialMuted) {
      try {
        wc.setAudioMuted(true);
      } catch {
        // ignore
      }
    }

    const record: PaneViewRecord = {
      paneId,
      view,
      requestedUrl: null,
      appliedBounds: null,
      mounted: false,
      pageBackground: null,
      zoomFactor: 1.0,
    };
    this.records.set(paneId, record);
    this.attachWebContentsEvents(record);
    this.watchPageBackground(record);
    this.callbacks.onWebContentsCreated?.(paneId, wc);

    // Load immediately if the controller URL is already known.
    if (initialUrl) {
      this.loadUrl(record, initialUrl);
    }
    return record;
  }

  private loadUrl(record: PaneViewRecord, url: string): void {
    record.requestedUrl = url;
    const wc = record.view.webContents;
    if (wc.isDestroyed()) return;
    try {
      const promise = wc.loadURL(url);
      if (promise && typeof promise.catch === 'function') {
        promise.catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          if (message.includes('ERR_ABORTED')) return; // superseded navigation
          this.log(`pane ${record.paneId} failed to load ${url}: ${message}`);
          this.callbacks.onMetadata(record.paneId, { isLoading: false });
        });
      }
    } catch (error) {
      this.log(`pane ${record.paneId} loadURL threw for ${url}: ${String(error)}`);
      this.callbacks.onMetadata(record.paneId, { isLoading: false });
    }
  }

  private attachWebContentsEvents(record: PaneViewRecord): void {
    const wc = record.view.webContents;
    const paneId = record.paneId;

    wc.setWindowOpenHandler((details) => {
      const decision = classifyWindowOpenAction({
        url: details.url,
        disposition: details.disposition,
        features: details.features,
      });
      if (decision.kind === 'allow-popup') {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            width: decision.width,
            height: decision.height,
            autoHideMenuBar: true,
            webPreferences: {
              contextIsolation: true,
              sandbox: true,
              nodeIntegration: false,
            },
          },
        };
      }
      if (decision.kind === 'route') {
        if (decision.target === 'split' && this.callbacks.onRequestSplit) {
          this.callbacks.onRequestSplit(paneId, 'right', decision.url);
        } else {
          this.callbacks.onRequestNewTab(decision.url);
        }
      } else if (details.url) {
        this.log(`blocked popup for non-web URL: ${details.url}`);
      }
      return { action: 'deny' };
    });

    wc.on('context-menu', (_event, params) => {
      this.showContextMenu(record, params);
    });

    wc.on('did-navigate', (_event, url) => {
      record.requestedUrl = url;
      this.callbacks.onMetadata(paneId, { ...this.navigationPatch(record), url });
      const currentTitle = safeWebContentsTitle(wc) || hostnameOf(url) || url;
      this.callbacks.onNavigationEvent?.({
        paneId,
        type: 'navigate',
        url,
        title: currentTitle,
      });
      if (Math.abs(record.zoomFactor - 1.0) > 0.005) {
        try {
          wc.setZoomLevel(zoomFactorToLevel(record.zoomFactor));
        } catch {
          // ignore
        }
      }
    });

    wc.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (!isMainFrame) return;
      record.requestedUrl = url;
      this.callbacks.onMetadata(paneId, { ...this.navigationPatch(record), url });
      const currentTitle = safeWebContentsTitle(wc) || hostnameOf(url) || url;
      this.callbacks.onNavigationEvent?.({
        paneId,
        type: 'navigate',
        url,
        title: currentTitle,
      });
    });

    wc.on('page-title-updated', (_event, title) => {
      const currentUrl = safeWebContentsUrl(wc);
      const fallback = hostnameOf(currentUrl) || 'New Tab';
      const cleanTitle = title.trim() ? title : fallback;
      this.callbacks.onMetadata(paneId, { title: cleanTitle });
      if (currentUrl) {
        this.callbacks.onNavigationEvent?.({
          paneId,
          type: 'title',
          url: currentUrl,
          title: cleanTitle,
        });
      }
    });

    wc.on('page-favicon-updated', (_event, favicons) => {
      const faviconUrl = favicons.find((icon) => typeof icon === 'string' && icon.length > 0);
      if (faviconUrl) {
        this.callbacks.onMetadata(paneId, { faviconUrl });
        const currentUrl = safeWebContentsUrl(wc);
        if (currentUrl) {
          this.callbacks.onNavigationEvent?.({
            paneId,
            type: 'favicon',
            url: currentUrl,
            faviconUrl,
          });
        }
      }
    });

    wc.on('found-in-page', (_event, result) => {
      this.callbacks.onFoundInPage?.(paneId, {
        requestId: result.requestId,
        activeMatchOrdinal: result.activeMatchOrdinal,
        matches: result.matches,
        finalUpdate: result.finalUpdate,
      });
    });

    wc.on('did-start-loading', () => {
      this.callbacks.onMetadata(paneId, { isLoading: true });
    });

    wc.on('did-stop-loading', () => {
      this.callbacks.onMetadata(paneId, { isLoading: false, ...this.navigationPatch(record) });
    });

    wc.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return; // -3 = ERR_ABORTED
      this.log(`pane ${paneId} did-fail-load (${errorCode} ${errorDescription}) ${validatedURL}`);
      this.callbacks.onMetadata(paneId, { isLoading: false });
    });

    wc.on('media-started-playing', () => {
      this.callbacks.onMetadata(paneId, {
        isAudible: this.isAudible(wc),
        isMuted: this.isMuted(wc),
      });
    });

    wc.on('media-paused', () => {
      this.callbacks.onMetadata(paneId, {
        isAudible: this.isAudible(wc),
        isMuted: this.isMuted(wc),
      });
    });

    (wc as unknown as { on(event: string, listener: () => void): void }).on(
      'audio-state-changed',
      () => {
        this.callbacks.onMetadata(paneId, {
          isAudible: this.isAudible(wc),
          isMuted: this.isMuted(wc),
        });
      },
    );

    wc.on('focus', () => {
      this.callbacks.onFocus(paneId);
    });

    wc.on('render-process-gone', (_event, details) => {
      this.log(`pane ${paneId} renderer gone: ${details.reason} (exitCode ${details.exitCode})`);
    });
  }

  private showContextMenu(record: PaneViewRecord, params: ContextMenuParams): void {
    const wc = record.view.webContents;
    if (wc.isDestroyed()) return;
    const paneId = record.paneId;
    const nav = this.navigationPatch(record);
    const template = buildPaneContextMenuTemplate(params, {
      canGoBack: Boolean(nav.canGoBack),
      canGoForward: Boolean(nav.canGoForward),
      openLinkInSplitRight: (url) => {
        if (this.callbacks.onRequestSplit) {
          this.callbacks.onRequestSplit(paneId, 'right', url);
        } else {
          this.callbacks.onRequestNewTab(url);
        }
      },
      openLinkInSplitBelow: (url) => {
        if (this.callbacks.onRequestSplit) {
          this.callbacks.onRequestSplit(paneId, 'bottom', url);
        } else {
          this.callbacks.onRequestNewTab(url);
        }
      },
      openLinkInNewTab: (url) => this.callbacks.onRequestNewTab(url),
      copyText: (text) => clipboard.writeText(text),
      saveImage: (srcUrl) => {
        try {
          wc.downloadURL(srcUrl);
        } catch (error) {
          this.log(`save image failed for ${srcUrl}: ${String(error)}`);
        }
      },
      copyImageAt: (x, y) => {
        try {
          wc.copyImageAt(x, y);
        } catch {
          // ignore
        }
      },
      goBack: () => this.goBack(paneId),
      goForward: () => this.goForward(paneId),
      reload: () => this.reload(paneId),
      inspectElement: (x, y) => {
        try {
          wc.inspectElement(x, y);
        } catch (error) {
          this.log(`inspectElement failed for pane ${paneId}: ${String(error)}`);
        }
      },
    });

    try {
      const menu = Menu.buildFromTemplate(template);
      if (this.hostWindow && !this.hostWindow.isDestroyed()) {
        try {
          menu.popup({ window: this.hostWindow });
          return;
        } catch {
          // Fall through to default popup target.
        }
      }
      menu.popup();
    } catch (error) {
      this.log(`context menu popup failed: ${String(error)}`);
    }
  }

  private navigationPatch(record: PaneViewRecord): PaneMetadataPatch {
    const wc = record.view.webContents;
    const history = (wc as unknown as {
      navigationHistory?: { canGoBack?(): boolean; canGoForward?(): boolean };
    }).navigationHistory;
    let canGoBack = false;
    let canGoForward = false;
    try {
      if (history && typeof history.canGoBack === 'function' && typeof history.canGoForward === 'function') {
        canGoBack = history.canGoBack();
        canGoForward = history.canGoForward();
      } else {
        const legacy = wc as unknown as { canGoBack?: () => boolean; canGoForward?: () => boolean };
        canGoBack = typeof legacy.canGoBack === 'function' ? legacy.canGoBack() : false;
        canGoForward = typeof legacy.canGoForward === 'function' ? legacy.canGoForward() : false;
      }
    } catch {
      // ignore
    }
    return {
      isLoading: wc.isLoading(),
      canGoBack,
      canGoForward,
      isAudible: this.isAudible(wc),
      isMuted: this.isMuted(wc),
    };
  }

  private isAudible(wc: WebContents): boolean {
    try {
      return typeof wc.isCurrentlyAudible === 'function' ? wc.isCurrentlyAudible() : false;
    } catch {
      return false;
    }
  }

  private isMuted(wc: WebContents): boolean {
    try {
      return typeof wc.isAudioMuted === 'function' ? wc.isAudioMuted() : false;
    } catch {
      return false;
    }
  }

  private applyBounds(record: PaneViewRecord, pane: { rect: Rect; contentRect: Rect }): void {
    const { x, y, width, height } = paneViewBoundsFor(pane);
    const previous = record.appliedBounds;
    if (previous && previous.x === x && previous.y === y && previous.width === width && previous.height === height) {
      return;
    }
    record.appliedBounds = { x, y, width, height };
    try {
      record.view.setBounds({ x, y, width, height });
    } catch (error) {
      this.log(`setBounds failed for pane ${record.paneId}: ${String(error)}`);
    }
  }

  private watchPageBackground(record: PaneViewRecord): void {
    const wc = record.view.webContents;
    const sample = (): void => this.samplePageBackground(record);
    wc.on('dom-ready', sample);
    wc.on('did-finish-load', sample);
    wc.on('did-navigate-in-page', sample);
  }

  private samplePageBackground(record: PaneViewRecord): void {
    const wc = record.view.webContents;
    if (wc.isDestroyed()) return;
    wc.executeJavaScript(PAGE_BACKGROUND_SCRIPT, false)
      .then((value: unknown) => {
        const text = typeof value === 'string' ? value.trim() : '';
        const color = CSS_COLOR_PATTERN.test(text) ? text : null;
        if (color === record.pageBackground) return;
        record.pageBackground = color;
        if (this.records.get(record.paneId) === record) {
          this.callbacks.onPageBackground?.(record.paneId);
        }
      })
      .catch(() => undefined);
  }

  /** Returns true when the view was newly attached. */
  private mount(record: PaneViewRecord): boolean {
    if (record.mounted) {
      return false;
    }
    try {
      this.contentView.addChildView(record.view);
      record.mounted = true;
      this.setVisible(record.view, true);
      return true;
    } catch (error) {
      this.log(`mount failed for pane ${record.paneId}: ${String(error)}`);
      return false;
    }
  }

  private unmount(record: PaneViewRecord): void {
    if (!record.mounted) return;
    this.setVisible(record.view, false);
    try {
      this.contentView.removeChildView(record.view);
    } catch (error) {
      this.log(`unmount failed for pane ${record.paneId}: ${String(error)}`);
    }
    record.mounted = false;
  }

  private setVisible(view: WebContentsView, visible: boolean): void {
    const guarded = view as unknown as GuardedView;
    if (typeof guarded.setVisible === 'function') {
      try {
        guarded.setVisible(visible);
      } catch {
        // ignore
      }
    }
  }

  private disposeRecord(record: PaneViewRecord): void {
    this.unmount(record);
    const wc = record.view.webContents;
    if (!wc.isDestroyed()) {
      try {
        wc.close();
      } catch {
        // ignore
      }
    }
  }
}
