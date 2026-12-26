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
  WebContents,
} from 'electron';
import {
  IPC_CHANNELS,
  type DevToolsMode,
  type DockDirection,
  type Point,
  type Rect,
  type WorkspaceSnapshot,
} from '../shared/contract';
import {
  buildPaneContextMenuTemplate,
  clampZoomFactor,
  classifyWindowOpenAction,
  MAX_ZOOM_FACTOR,
  MIN_ZOOM_FACTOR,
  stepZoomFactor,
  ZOOM_FACTORS,
  zoomFactorToLevel,
  type LinkOpenDefaultMode,
  type PaneContextMenuActions,
  type WindowOpenDecision,
} from './browsing-helpers';
import {
  notifyGoogleAuthPopupOpening,
  prepareWebContentsForUrl,
} from './browser-identity';
import { LAYOUT, type PaneMetadataPatch } from './engine-adapter';
import { resolvePanePresentation } from './html-fullscreen';
import { hostnameOf } from './url';

export {
  buildPaneContextMenuTemplate,
  clampZoomFactor,
  classifyWindowOpenAction,
  MAX_ZOOM_FACTOR,
  MIN_ZOOM_FACTOR,
  stepZoomFactor,
  ZOOM_FACTORS,
  zoomFactorToLevel,
  type LinkOpenDefaultMode,
  type PaneContextMenuActions,
  type WindowOpenDecision,
};

type ContentView = BaseWindow['contentView'];

export const DEVTOOLS_PANE_URL_PREFIX = 'devtools://pane/';

export function makeDevToolsPaneUrl(targetPaneId: string): string {
  return `${DEVTOOLS_PANE_URL_PREFIX}${encodeURIComponent(targetPaneId)}`;
}

export function isDevToolsPaneUrl(url: string | undefined): boolean {
  return typeof url === 'string' && url.startsWith(DEVTOOLS_PANE_URL_PREFIX);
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
  /** Context-menu "Inspect Element" requested for `paneId` at `(x, y)`. */
  onInspectElement?(paneId: string, x: number, y: number): void;
  /** DevTools open state changed for `paneId` (companion-split or detached). */
  onDevToolsStateChange?(paneId: string, open: boolean, mode: DevToolsMode | null): void;
  /** Requests closing a companion DevTools pane when its target pane or DevTools closes. */
  onRequestClosePane?(paneId: string): void;
  /** Per-pane HTML5 fullscreen (`Element.requestFullscreen()`) entered or exited. */
  onHtmlFullScreenChange?(paneId: string, entering: boolean): void;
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
  /** Pane currently occupying full-bleed HTML5 fullscreen, if any. */
  htmlFullScreenPaneId?: string | null;
  /** Current window content dimensions `{ width, height }` for full-bleed fullscreen sizing. */
  windowContentSize?: { width: number; height: number };
}

export interface PaneViewCapabilities {
  borderRadiusSupported: boolean;
  borderRadiusApplied: boolean;
  borderRadiusRadius: number;
  setVisibleSupported: boolean;
  viewCount: number;
}

export interface PaneDevToolsState {
  open: boolean;
  mode: DevToolsMode | null;
  companionPaneId?: string;
}

interface DevToolsSessionRecord {
  targetPaneId: string;
  mode: DevToolsMode;
  companionPaneId?: string;
}

interface PaneViewRecord {
  paneId: string;
  view: WebContentsView;
  requestedUrl: string | null;
  appliedBounds: Rect | null;
  appliedBorderRadius: number | null;
  mounted: boolean;
  pageBackground: string | null;
  zoomFactor: number;
  isDevToolsHost: boolean;
  isHtmlFullScreen: boolean;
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
  private readonly devToolsByTarget = new Map<string, DevToolsSessionRecord>();
  private readonly targetByCompanion = new Map<string, string>();
  private readonly closingDevToolsTargets = new Set<string>();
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

  /** Border radius last applied to a pane's view, or null if unsupported/unset. */
  getAppliedBorderRadius(paneId: string): number | null {
    return this.records.get(paneId)?.appliedBorderRadius ?? null;
  }

  /** Asks Chromium to exit HTML5 document fullscreen in `paneId` if still active. */
  exitHtmlFullScreen(paneId: string): void {
    const record = this.records.get(paneId);
    if (record) {
      record.isHtmlFullScreen = false;
    }
    const wc = this.getWebContents(paneId);
    if (!wc) return;
    try {
      const promise = wc.executeJavaScript(
        'if (document.fullscreenElement && typeof document.exitFullscreen === "function") { document.exitFullscreen().catch(() => {}); }',
        true,
      );
      if (promise && typeof promise.catch === 'function') {
        promise.catch(() => undefined);
      }
    } catch {
      // ignore
    }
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

  /** Notifies mounted pane preloads whether Tilde's link-drag overlay is currently awake. */
  broadcastLinkDragOverlayActive(active: boolean): void {
    for (const record of this.records.values()) {
      if (!record.mounted) continue;
      const wc = record.view.webContents;
      if (wc.isDestroyed()) continue;
      try {
        wc.send(IPC_CHANNELS.pane.linkDragOverlayActive, active);
      } catch {
        // ignore
      }
    }
  }

  /** Notifies mounted pane preloads of macOS trackpad scroll-touch begin/end phases. */
  broadcastScrollTouchPhase(phase: 'begin' | 'end'): void {
    for (const record of this.records.values()) {
      if (!record.mounted) continue;
      const wc = record.view.webContents;
      if (wc.isDestroyed()) continue;
      try {
        wc.send(IPC_CHANNELS.pane.scrollTouchPhase, phase);
      } catch {
        // ignore
      }
    }
  }

  /** Returns current back/forward history capabilities for `paneId`. */
  getNavigationCapabilities(paneId: string): { canGoBack: boolean; canGoForward: boolean } {
    const record = this.records.get(paneId);
    if (!record) return { canGoBack: false, canGoForward: false };
    const patch = this.navigationPatch(record);
    return {
      canGoBack: Boolean(patch.canGoBack),
      canGoForward: Boolean(patch.canGoForward),
    };
  }

  /** Resolves the topmost mounted pane containing window-content `point`, if any. */
  getPaneIdAtPoint(point: Point, snapshot: WorkspaceSnapshot): string | null {
    const floating = [...(snapshot.floatingPanes ?? [])].sort((a, b) => b.zIndex - a.zIndex);
    for (const fp of floating) {
      if (
        point.x >= fp.rect.x &&
        point.x <= fp.rect.x + fp.rect.width &&
        point.y >= fp.rect.y &&
        point.y <= fp.rect.y + fp.rect.height
      ) {
        return fp.id;
      }
    }
    for (const pane of snapshot.panes) {
      if (
        point.x >= pane.rect.x &&
        point.x <= pane.rect.x + pane.rect.width &&
        point.y >= pane.rect.y &&
        point.y <= pane.rect.y + pane.rect.height
      ) {
        return pane.id;
      }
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

  isDevToolsCompanionPane(paneId: string): boolean {
    return this.targetByCompanion.has(paneId) || this.records.get(paneId)?.isDevToolsHost === true;
  }

  getInspectedPaneIdForCompanion(companionPaneId: string): string | null {
    return this.targetByCompanion.get(companionPaneId) ?? null;
  }

  getDevToolsCompanionPaneId(targetPaneId: string): string | null {
    return this.devToolsByTarget.get(targetPaneId)?.companionPaneId ?? null;
  }

  getDevToolsState(paneId: string): PaneDevToolsState {
    const session = this.devToolsByTarget.get(paneId);
    if (!session) return { open: false, mode: null };
    return {
      open: true,
      mode: session.mode,
      ...(session.companionPaneId ? { companionPaneId: session.companionPaneId } : {}),
    };
  }

  /**
   * Attaches DevTools for `targetPaneId` into the companion split pane's
   * `WebContentsView` via `setDevToolsWebContents` + `openDevTools`.
   */
  attachCompanionDevTools(
    targetPaneId: string,
    companionPaneId: string,
    inspectPoint?: { x: number; y: number },
  ): boolean {
    const targetWc = this.getWebContents(targetPaneId);
    const devToolsWc = this.getWebContents(companionPaneId);
    if (!targetWc || !devToolsWc) return false;

    if (targetWc.isDevToolsOpened()) {
      this.closeTargetWebContentsDevTools(targetPaneId, targetWc);
    }

    this.devToolsByTarget.set(targetPaneId, {
      targetPaneId,
      mode: 'companion-split',
      companionPaneId,
    });
    this.targetByCompanion.set(companionPaneId, targetPaneId);

    try {
      targetWc.setDevToolsWebContents(devToolsWc);
      // In Electron, `setDevToolsWebContents` requires `mode: 'detach'` so
      // DevTools renders into the custom `devToolsWc` instead of trying to
      // dock inside a BrowserWindow. No separate OS window is opened.
      targetWc.openDevTools({ mode: 'detach', activate: true });
      if (inspectPoint) {
        this.scheduleInspectElement(targetWc, inspectPoint.x, inspectPoint.y);
      }
      this.callbacks.onDevToolsStateChange?.(targetPaneId, true, 'companion-split');
      return true;
    } catch (error) {
      this.log(`attachCompanionDevTools failed (${targetPaneId} -> ${companionPaneId}): ${String(error)}`);
      this.devToolsByTarget.delete(targetPaneId);
      this.targetByCompanion.delete(companionPaneId);
      return false;
    }
  }

  /** Opens standard detached DevTools for `targetPaneId`. */
  openDetachedDevTools(
    targetPaneId: string,
    inspectPoint?: { x: number; y: number },
  ): boolean {
    const targetWc = this.getWebContents(targetPaneId);
    if (!targetWc) return false;

    const existing = this.devToolsByTarget.get(targetPaneId);
    if (existing?.companionPaneId) {
      this.targetByCompanion.delete(existing.companionPaneId);
    }
    if (existing?.mode === 'companion-split' && targetWc.isDevToolsOpened()) {
      this.closeTargetWebContentsDevTools(targetPaneId, targetWc);
    }

    this.devToolsByTarget.set(targetPaneId, {
      targetPaneId,
      mode: 'detached',
    });

    try {
      targetWc.openDevTools({ mode: 'detach', activate: true });
      if (inspectPoint) {
        this.scheduleInspectElement(targetWc, inspectPoint.x, inspectPoint.y);
      }
      this.callbacks.onDevToolsStateChange?.(targetPaneId, true, 'detached');
      return true;
    } catch (error) {
      this.log(`openDetachedDevTools failed for pane ${targetPaneId}: ${String(error)}`);
      this.devToolsByTarget.delete(targetPaneId);
      return false;
    }
  }

  /**
   * Closes DevTools for `paneId` (accepting either the inspected pane ID or
   * its companion DevTools pane ID). Returns the linked companion pane ID, if
   * any, so the window manager can remove it from the tiling tree.
   */
  closeDevTools(paneId: string): { closed: boolean; targetPaneId: string; companionPaneId?: string } {
    const targetPaneId = this.targetByCompanion.get(paneId) ?? paneId;
    const session = this.devToolsByTarget.get(targetPaneId);
    this.devToolsByTarget.delete(targetPaneId);
    if (session?.companionPaneId) {
      this.targetByCompanion.delete(session.companionPaneId);
    }

    const targetWc = this.getWebContents(targetPaneId);
    const wasOpen = Boolean(session || targetWc?.isDevToolsOpened());
    if (targetWc && wasOpen) {
      this.closeTargetWebContentsDevTools(targetPaneId, targetWc);
    }

    if (wasOpen) {
      this.callbacks.onDevToolsStateChange?.(targetPaneId, false, null);
    }

    return {
      closed: wasOpen,
      targetPaneId,
      ...(session?.companionPaneId ? { companionPaneId: session.companionPaneId } : {}),
    };
  }

  /** Inspects the DOM element at `(x, y)` inside `targetPaneId` when DevTools is attached. */
  inspectElementAt(targetPaneId: string, x: number, y: number): void {
    const targetWc = this.getWebContents(targetPaneId);
    if (!targetWc) return;
    this.scheduleInspectElement(targetWc, x, y);
  }

  /** Closes every open DevTools session cleanly (used during window disposal). */
  closeAllDevTools(): void {
    for (const targetPaneId of [...this.devToolsByTarget.keys()]) {
      this.closeDevTools(targetPaneId);
    }
    this.devToolsByTarget.clear();
    this.targetByCompanion.clear();
    this.closingDevToolsTargets.clear();
  }

  /**
   * Reconcile mounted WebContentsViews with both tiled and floating panes of
   * the active workspace snapshot. Returns true when any view was newly
   * attached.
   */
  sync(snapshot: WorkspaceSnapshot | null, options: PaneViewSyncOptions): boolean {
    for (const [paneId, record] of [...this.records.entries()]) {
      if (!options.openPaneIds.has(paneId)) {
        if (record.isHtmlFullScreen) {
          record.isHtmlFullScreen = false;
          this.callbacks.onHtmlFullScreenChange?.(paneId, false);
        }
        if (this.targetByCompanion.has(paneId)) {
          this.handleCompanionPaneClosed(paneId);
        } else if (this.devToolsByTarget.has(paneId)) {
          this.handleInspectedPaneClosed(paneId, options.openPaneIds);
        }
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
    const activeHtmlFsPaneId =
      options.htmlFullScreenPaneId &&
      orderedPanes.some((pane) => pane.id === options.htmlFullScreenPaneId)
        ? options.htmlFullScreenPaneId
        : null;
    const windowContentSize = options.windowContentSize ?? snapshot.windowSize;

    for (const pane of orderedPanes) {
      activeIds.add(pane.id);
      const record = this.ensureRecord(pane.id, pane.url, pane.isMuted);
      if (!record.isDevToolsHost && pane.url && pane.url !== record.requestedUrl) {
        this.loadUrl(record, pane.url);
      }
      const presentation = resolvePanePresentation({
        paneId: pane.id,
        normalBounds: paneViewBoundsFor(pane),
        htmlFullScreenPaneId: activeHtmlFsPaneId,
        windowContentSize,
        defaultBorderRadius: this.borderRadiusRadius,
      });
      this.applyBorderRadius(record, presentation.borderRadius);
      if (presentation.mounted) {
        this.applyRawBounds(record, presentation.bounds);
        if (this.mount(record)) attached = true;
      } else {
        this.unmount(record);
      }
    }

    for (const record of this.records.values()) {
      if (!activeIds.has(record.paneId)) {
        this.applyBorderRadius(record, this.borderRadiusRadius);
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
    this.closeAllDevTools();
    for (const record of [...this.records.values()]) {
      this.disposeRecord(record);
    }
    this.records.clear();
  }

  // ---------------------------------------------------------------- internals

  private closeTargetWebContentsDevTools(targetPaneId: string, targetWc: WebContents): void {
    this.closingDevToolsTargets.add(targetPaneId);
    try {
      if (!targetWc.isDestroyed()) {
        targetWc.closeDevTools();
      }
    } catch (error) {
      this.log(`closeDevTools failed for pane ${targetPaneId}: ${String(error)}`);
    } finally {
      this.closingDevToolsTargets.delete(targetPaneId);
    }
  }

  private scheduleInspectElement(targetWc: WebContents, x: number, y: number): void {
    const rx = Math.round(x);
    const ry = Math.round(y);
    const run = (): void => {
      if (targetWc.isDestroyed()) return;
      try {
        targetWc.inspectElement(rx, ry);
      } catch {
        // ignore
      }
    };
    if (targetWc.isDevToolsOpened()) {
      run();
    } else {
      targetWc.once('devtools-opened', run);
    }
  }

  private handleCompanionPaneClosed(companionPaneId: string): void {
    const targetPaneId = this.targetByCompanion.get(companionPaneId);
    if (!targetPaneId) return;
    this.targetByCompanion.delete(companionPaneId);
    this.devToolsByTarget.delete(targetPaneId);
    const targetWc = this.getWebContents(targetPaneId);
    if (targetWc) {
      this.closeTargetWebContentsDevTools(targetPaneId, targetWc);
    }
    this.callbacks.onDevToolsStateChange?.(targetPaneId, false, null);
  }

  private handleInspectedPaneClosed(targetPaneId: string, openPaneIds: Set<string>): void {
    const session = this.devToolsByTarget.get(targetPaneId);
    if (!session) return;
    this.devToolsByTarget.delete(targetPaneId);
    if (session.companionPaneId) {
      this.targetByCompanion.delete(session.companionPaneId);
    }
    const targetWc = this.getWebContents(targetPaneId);
    if (targetWc) {
      this.closeTargetWebContentsDevTools(targetPaneId, targetWc);
    }
    if (session.companionPaneId && openPaneIds.has(session.companionPaneId)) {
      const companionId = session.companionPaneId;
      queueMicrotask(() => {
        this.callbacks.onRequestClosePane?.(companionId);
      });
    }
  }

  private ensureRecord(paneId: string, initialUrl: string, initialMuted = false): PaneViewRecord {
    const existing = this.records.get(paneId);
    if (existing) return existing;

    const isDevToolsHost = isDevToolsPaneUrl(initialUrl);
    const view = new WebContentsView({
      webPreferences: {
        ...(!isDevToolsHost && this.panePreloadPath ? { preload: this.panePreloadPath } : {}),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        // castLabs ECS: keep the legacy plugin/CDM path enabled for Widevine.
        ...(!isDevToolsHost ? { plugins: true } : {}),
        spellcheck: true,
        backgroundThrottling: false,
      },
    });

    const guarded = view as unknown as GuardedView;
    try {
      guarded.setBackgroundColor?.(isDevToolsHost ? '#1e1f22' : '#101114');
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
    if (!isDevToolsHost && initialMuted) {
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
      appliedBorderRadius: this.borderRadiusApplied ? this.borderRadiusRadius : null,
      mounted: false,
      pageBackground: null,
      zoomFactor: 1.0,
      isDevToolsHost,
      isHtmlFullScreen: false,
    };
    this.records.set(paneId, record);
    if (isDevToolsHost) {
      wc.on('focus', () => {
        this.callbacks.onFocus(paneId);
      });
      wc.on('render-process-gone', (_event, details) => {
        this.log(`devtools pane ${paneId} renderer gone: ${details.reason} (exitCode ${details.exitCode})`);
      });
    } else {
      this.attachWebContentsEvents(record);
      this.watchPageBackground(record);
    }
    this.callbacks.onWebContentsCreated?.(paneId, wc);

    // Load immediately if the controller URL is already known.
    if (!isDevToolsHost && initialUrl) {
      this.loadUrl(record, initialUrl);
    }
    return record;
  }

  private loadUrl(record: PaneViewRecord, url: string): void {
    record.requestedUrl = url;
    const wc = record.view.webContents;
    if (wc.isDestroyed()) return;
    try {
      const uaOverride = prepareWebContentsForUrl(wc, url);
      const promise = uaOverride
        ? wc.loadURL(url, { userAgent: uaOverride })
        : wc.loadURL(url);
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
        notifyGoogleAuthPopupOpening(wc.session, details.url);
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

    wc.on('dom-ready', () => {
      this.pushNavState(record);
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

    wc.on('devtools-opened', () => {
      const existing = this.devToolsByTarget.get(paneId);
      const mode: DevToolsMode = existing?.mode ?? 'detached';
      if (!existing) {
        this.devToolsByTarget.set(paneId, { targetPaneId: paneId, mode });
      }
      this.callbacks.onDevToolsStateChange?.(paneId, true, mode);
    });

    wc.on('devtools-closed', () => {
      if (this.closingDevToolsTargets.has(paneId)) return;
      const session = this.devToolsByTarget.get(paneId);
      this.devToolsByTarget.delete(paneId);
      if (session?.companionPaneId) {
        const companionId = session.companionPaneId;
        this.targetByCompanion.delete(companionId);
        queueMicrotask(() => {
          this.callbacks.onRequestClosePane?.(companionId);
        });
      }
      this.callbacks.onDevToolsStateChange?.(paneId, false, null);
    });

    wc.on('enter-html-full-screen', () => {
      record.isHtmlFullScreen = true;
      this.callbacks.onHtmlFullScreenChange?.(paneId, true);
    });

    wc.on('leave-html-full-screen', () => {
      record.isHtmlFullScreen = false;
      this.callbacks.onHtmlFullScreenChange?.(paneId, false);
    });

    wc.on('destroyed', () => {
      if (record.isHtmlFullScreen) {
        record.isHtmlFullScreen = false;
        this.callbacks.onHtmlFullScreenChange?.(paneId, false);
      }
    });

    wc.on('render-process-gone', (_event, details) => {
      this.log(`pane ${paneId} renderer gone: ${details.reason} (exitCode ${details.exitCode})`);
      if (record.isHtmlFullScreen) {
        record.isHtmlFullScreen = false;
        this.callbacks.onHtmlFullScreenChange?.(paneId, false);
      }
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
        if (this.callbacks.onInspectElement) {
          this.callbacks.onInspectElement(paneId, x, y);
          return;
        }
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
    const patch: PaneMetadataPatch = {
      isLoading: wc.isLoading(),
      canGoBack,
      canGoForward,
      isAudible: this.isAudible(wc),
      isMuted: this.isMuted(wc),
    };
    this.pushNavState(record, canGoBack, canGoForward);
    return patch;
  }

  private pushNavState(record: PaneViewRecord, canGoBack?: boolean, canGoForward?: boolean): void {
    const wc = record.view.webContents;
    if (wc.isDestroyed() || record.isDevToolsHost) return;
    let back = canGoBack;
    let forward = canGoForward;
    if (back === undefined || forward === undefined) {
      const history = (wc as unknown as {
        navigationHistory?: { canGoBack?(): boolean; canGoForward?(): boolean };
      }).navigationHistory;
      try {
        if (history && typeof history.canGoBack === 'function' && typeof history.canGoForward === 'function') {
          back = history.canGoBack();
          forward = history.canGoForward();
        } else {
          const legacy = wc as unknown as { canGoBack?: () => boolean; canGoForward?: () => boolean };
          back = typeof legacy.canGoBack === 'function' ? legacy.canGoBack() : false;
          forward = typeof legacy.canGoForward === 'function' ? legacy.canGoForward() : false;
        }
      } catch {
        back = false;
        forward = false;
      }
    }
    try {
      wc.send(IPC_CHANNELS.pane.navState, {
        canGoBack: Boolean(back),
        canGoForward: Boolean(forward),
      });
    } catch {
      // ignore
    }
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
    this.applyRawBounds(record, paneViewBoundsFor(pane));
  }

  private applyRawBounds(record: PaneViewRecord, bounds: Rect): void {
    const { x, y, width, height } = bounds;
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

  private applyBorderRadius(record: PaneViewRecord, radius: number): void {
    if (!this.borderRadiusSupported || record.appliedBorderRadius === radius) return;
    const guarded = record.view as unknown as GuardedView;
    if (typeof guarded.setBorderRadius !== 'function') return;
    try {
      guarded.setBorderRadius(radius);
      record.appliedBorderRadius = radius;
    } catch (error) {
      this.log(`setBorderRadius(${radius}) failed for pane ${record.paneId}: ${String(error)}`);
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
