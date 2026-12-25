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

import { WebContentsView } from 'electron';
import type { BaseWindow, WebContents } from 'electron';
import type { Rect, WorkspaceSnapshot } from '../shared/contract';
import { LAYOUT, type PaneMetadataPatch } from './engine-adapter';
import { hostnameOf, isWebUrl } from './url';

type ContentView = BaseWindow['contentView'];

export interface PaneViewCallbacks {
  onMetadata(paneId: string, patch: PaneMetadataPatch): void;
  onRequestNewTab(url: string): void;
  onFocus(paneId: string): void;
  onWebContentsCreated?(paneId: string, webContents: WebContents): void;
  /** The sampled background colour of a pane's page changed. */
  onPageBackground?(paneId: string): void;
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

  private borderRadiusSupported = false;
  private borderRadiusApplied = false;
  private borderRadiusRadius: number = PANE_VIEW_RADIUS;
  private borderRadiusChecked = false;
  private setVisibleSupported = false;

  constructor(options: PaneViewManagerOptions) {
    this.contentView = options.contentView;
    this.userAgent = options.userAgent;
    this.panePreloadPath = options.panePreloadPath;
    this.callbacks = options.callbacks;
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
      const record = this.ensureRecord(pane.id, pane.url);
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

  private ensureRecord(paneId: string, initialUrl: string): PaneViewRecord {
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

    const record: PaneViewRecord = {
      paneId,
      view,
      requestedUrl: null,
      appliedBounds: null,
      mounted: false,
      pageBackground: null,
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
      const targetUrl = details.url;
      if (targetUrl && (isWebUrl(targetUrl) || targetUrl.startsWith('about:'))) {
        this.callbacks.onRequestNewTab(targetUrl);
      } else if (targetUrl) {
        this.log(`blocked popup for non-web URL: ${targetUrl}`);
      }
      // Never create uncontrolled Electron windows; new-tab links become panes/tabs.
      return { action: 'deny' };
    });

    wc.on('did-navigate', (_event, url) => {
      record.requestedUrl = url;
      this.callbacks.onMetadata(paneId, { ...this.navigationPatch(record), url });
    });

    wc.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (!isMainFrame) return;
      record.requestedUrl = url;
      this.callbacks.onMetadata(paneId, { ...this.navigationPatch(record), url });
    });

    wc.on('page-title-updated', (_event, title) => {
      const fallback = hostnameOf(wc.getURL()) || 'New Tab';
      this.callbacks.onMetadata(paneId, { title: title.trim() ? title : fallback });
    });

    wc.on('page-favicon-updated', (_event, favicons) => {
      const faviconUrl = favicons.find((icon) => typeof icon === 'string' && icon.length > 0);
      if (faviconUrl) {
        this.callbacks.onMetadata(paneId, { faviconUrl });
      }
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
      this.callbacks.onMetadata(paneId, { isAudible: this.isAudible(wc) });
    });

    wc.on('media-paused', () => {
      this.callbacks.onMetadata(paneId, { isAudible: this.isAudible(wc) });
    });

    wc.on('focus', () => {
      this.callbacks.onFocus(paneId);
    });

    wc.on('render-process-gone', (_event, details) => {
      this.log(`pane ${paneId} renderer gone: ${details.reason} (exitCode ${details.exitCode})`);
    });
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
