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
 * and repositions them with `setWindowButtonPosition` as the tab bar moves
 * between hidden / top / side.
 */

import { app, BaseWindow, ipcMain, Menu, WebContentsView } from 'electron';
import type { IpcMainInvokeEvent, MenuItemConstructorOptions, WebContents } from 'electron';
import { getTrafficLightPosition, TRAFFIC_LIGHT_DIAMETER } from '@tilde/tiling-core';
import {
  IPC_CHANNELS,
  type DockDirection,
  type DockTargetOption,
  type DragOverlaySnapshot,
  type PaneSnapshot,
  type Point,
  type Rect,
  type TabBarMode,
  type WorkspaceSnapshot,
} from '../shared/contract';
import { LAYOUT, type PaneMetadataPatch, type WorkspaceController } from './engine-adapter';
import { OverlayWindowController } from './overlay-window';
import { FloatingHeaderController } from './floating-header';
import * as path from 'node:path';
import { FloatingPaneChromeManager } from './floating-pane-chrome';
import { CommandBarController } from './command-bar-window';
import { isWebUrl, normalizeAddressInput, searchUrl } from './url';
import { PaneViewManager } from './pane-view-manager';
import { resolveUiEntryPath } from './paths';
import { applyWindowGlass, planWindowGlass, type GlassBackend } from './window-glass';
import {
  attachRendererDiagnostics,
  createRendererDiagnostics,
  type RendererDiagnostics,
} from './renderer-diagnostics';

export interface MainWindowOptions {
  controller: WorkspaceController;
  preloadPath: string;
  overlayPreloadPath: string;
  userAgent: string;
  /** Set to false for smoke checks / headless runs. Default true. */
  show?: boolean;
  /** Ease pane rects toward a changed layout. Default true; smoke checks turn it off. */
  animateLayout?: boolean;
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

function sanitizeCreateTabOptions(value: unknown): { url?: string; group?: string } | undefined {
  if (typeof value === 'string') return value ? { url: value } : undefined;
  if (!value || typeof value !== 'object') return undefined;
  const record = value as { url?: unknown; group?: unknown };
  const options: { url?: string; group?: string } = {};
  const url = asOptionalString(record.url);
  const group = asOptionalString(record.group);
  if (url !== undefined) options.url = url;
  if (group !== undefined) options.group = group;
  return options;
}

function sanitizeDockDirection(value: unknown): DockDirection {
  return value === 'left' || value === 'right' || value === 'top' || value === 'bottom'
    ? value
    : 'right';
}

export class MainWindow {
  readonly controller: WorkspaceController;
  readonly window: BaseWindow;
  readonly chromeView: WebContentsView;
  readonly paneViews: PaneViewManager;
  readonly overlay: OverlayWindowController;
  /** Resolves when the chrome UI document (or fallback page) finished loading. */
  readonly chromeReady: Promise<void>;
  /** Diagnostics collected from the chrome renderer (console errors, crashes, load failures). */
  readonly diagnostics: RendererDiagnostics = createRendererDiagnostics();
  /** Last traffic-light top-left position applied through setWindowButtonPosition. */
  trafficLightPosition: { x: number; y: number } | null = null;
  /** Window backdrop in effect: native Liquid Glass, vibrancy, or an opaque window. */
  readonly glassBackend: GlassBackend;

  onClosed?: () => void;

  private readonly log: (message: string) => void;
  private readonly shouldShow: boolean;
  private unsubscribeState: () => void = () => undefined;
  private unsubscribeDrag: () => void = () => undefined;
  private dragActive = false;
  private disposed = false;
  private shown = false;
  private showFallbackTimer: NodeJS.Timeout | null = null;
  private trafficLightWarned = false;

  constructor(options: MainWindowOptions) {
    this.controller = options.controller;
    this.log = options.log ?? ((message) => console.log(`[tilde:window] ${message}`));
    this.shouldShow = options.show !== false;
    this.animateLayout = options.animateLayout !== false;

    const glass = planWindowGlass(this.log);
    this.window = new BaseWindow({
      width: 1440,
      height: 900,
      minWidth: 800,
      minHeight: 540,
      title: 'Tilde',
      show: false,
      ...glass.windowOptions,
    });
    this.glassBackend = applyWindowGlass(this.window, glass, this.log);

    const initialBounds = this.window.getContentBounds();

    // 1. Chrome UI view fills the whole window content area.
    this.chromeView = new WebContentsView({
      webPreferences: {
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

    // 2. Pane views, mounted above the chrome view on top of the active tab.
    this.paneViews = new PaneViewManager({
      contentView: this.window.contentView,
      userAgent: options.userAgent,
      callbacks: {
        onMetadata: (paneId: string, patch: PaneMetadataPatch) => {
          this.controller.updatePaneMetadata(paneId, patch);
        },
        onRequestNewTab: (url: string) => {
          this.controller.createTab({ url });
        },
        onFocus: (paneId: string) => {
          this.controller.focusPane(paneId);
        },
        onWebContentsCreated: (_paneId: string, webContents: WebContents) => {
          this.attachDragKeyboardHandler(webContents);
        },
        onPageBackground: () => {
          // Only pinned titlebars paint the page colour behind the page view.
          if (!this.isPaneHeaderAutoHide()) this.refresh(false);
        },
      },
      log: options.log ? options.log : undefined,
    });

    // 3. Transparent drag overlay child window (click-through at rest; input shield while dragging).
    this.overlay = new OverlayWindowController(
      this.window,
      options.overlayPreloadPath,
      options.log,
      (webContents) => this.attachDragKeyboardHandler(webContents),
    );

    // 4. Floating pane titlebar, attached above the pane views only while revealed.
    this.header = new FloatingHeaderController({
      window: this.window,
      preloadPath: options.preloadPath,
      userAgent: options.userAgent,
      log: this.log,
      onChange: () => this.refresh(false),
      onHidden: (hadFocus: boolean) => {
        if (!hadFocus || this.disposed) return;
        const activePaneId = this.controller.getSnapshot().activePaneId;
        if (activePaneId) this.paneViews.focusPaneView(activePaneId);
      },
    });
    this.header.setEnabled(this.paneHeaderAutoHide);
    const headerWebContents = this.header.getWebContents();
    if (headerWebContents) this.attachDragKeyboardHandler(headerWebContents);

    attachRendererDiagnostics(this.chromeView.webContents, 'shell', this.diagnostics);
    this.attachDragKeyboardHandler(this.chromeView.webContents);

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
    this.window.on('move', () => this.overlay.syncBounds());
    this.window.on('focus', () => {
      this.controller.setWindowFocused(true);
      this.header.setWindowActive(true);
    });
    this.window.on('blur', () => {
      this.controller.setWindowFocused(false);
      this.header.setWindowActive(false);
      if (this.controller.getDragState()?.active) {
        this.controller.cancelPaneDrag();
      }
    });
    this.window.on('enter-full-screen', () => this.handleWindowMetrics());
    this.window.on('leave-full-screen', () => this.handleWindowMetrics());
    this.window.on('closed', () => {
      this.dispose();
      this.onClosed?.();
    });

    this.controller.setWindowSize({ width: initialBounds.width, height: initialBounds.height });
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
    this.controller.createTab(url !== undefined ? { url } : undefined);
  }

  selectTab(tabId: string): void {
    this.controller.selectTab(tabId);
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

  /** ⌘L: asks the renderer to focus the inline URL bar on the active pane. */
  focusActiveUrlBar(): void {
    const snapshot = this.controller.getSnapshot();
    if (!snapshot.activePaneId) return;
    // Reveal first, so the snapshot that carries the request already has the titlebar.
    const floating =
      this.isPaneHeaderAutoHide() && this.header.reveal(snapshot.activePaneId, 900);
    this.controller.requestUrlBarFocus(snapshot.activePaneId);
    if (floating) {
      this.refresh(true);
      this.header.focus();
      return;
    }
    try {
      this.chromeView.webContents.focus();
    } catch {
      // ignore
    }
  }

  reloadActivePane(): void {
    const snapshot = this.controller.getSnapshot();
    if (snapshot.activePaneId) this.paneViews.reload(snapshot.activePaneId);
  }

  goBackActivePane(): void {
    const snapshot = this.controller.getSnapshot();
    if (snapshot.activePaneId) this.paneViews.goBack(snapshot.activePaneId);
  }

  goForwardActivePane(): void {
    const snapshot = this.controller.getSnapshot();
    if (snapshot.activePaneId) this.paneViews.goForward(snapshot.activePaneId);
  }

  splitActivePane(direction: DockDirection): void {
    const snapshot = this.controller.getSnapshot();
    if (!snapshot.activePaneId) return;
    const newPaneId = this.controller.splitPane(snapshot.activePaneId, direction);
    if (newPaneId) this.paneViews.focusPaneView(newPaneId);
  }

  toggleTabBar(): void {
    this.controller.toggleTabBar();
  }

  toggleTabBarOrientation(): void {
    this.controller.toggleTabBarOrientation();
  }

  cancelActiveDrag(): void {
    this.controller.cancelPaneDrag();
  }

  // ----------------------------------------------------------------- internals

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
      this.header.setWindowActive(this.window.isFocused());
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
    this.overlay.syncBounds();
  }

  private handleStateChange(snapshot: WorkspaceSnapshot): void {
    if (this.disposed) return;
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
  }

  private sendState(snapshot: WorkspaceSnapshot): void {
    this.header.send(snapshot);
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

  private static readonly LAYOUT_ANIMATION_MS = 220;
  private static readonly LAYOUT_FRAME_MS = 16;

  private readonly animateLayout: boolean;
  private paneHeaderAutoHide = true;
  private chromeSize: { width: number; height: number } | null = null;
  private appliedTitle: string | null = null;
  private trafficLightMode: TabBarMode | null = null;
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

  /** The snapshot the renderers and the native views currently show. */
  getPresentedSnapshot(): WorkspaceSnapshot {
    if (!this.presented) this.refresh(false);
    return this.presented ?? this.controller.getSnapshot();
  }

  /**
   * Runs a layout change that must track the pointer 1:1 (window resize,
   * gutter drag, sidebar resize): the result is presented at once, not eased.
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
   * one step and `animate` is set, pane rects ease from where they are shown
   * now to the new layout.
   */
  private refresh(animate: boolean): void {
    if (this.disposed) return;
    const target = this.controller.getSnapshot();
    const signature = JSON.stringify(target.panes.map((pane) => [pane.id, pane.rect]));
    if (signature !== this.layoutSignature) {
      const first = this.layoutSignature === null;
      this.layoutSignature = signature;
      this.stopLayoutAnimation();
      const instant = this.instantDepth > 0 || Date.now() < this.instantUntil;
      if (animate && this.animateLayout && !instant && !first) {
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
   * it to the native views and the renderers in the same step.
   */
  private present(target: WorkspaceSnapshot): void {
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
      const headerHeight = Math.min(pane.headerRect.height, rect.height);
      const next: PaneSnapshot = {
        ...pane,
        rect,
        headerRect: { x: rect.x, y: rect.y, width: rect.width, height: headerHeight },
        contentRect: autoHide
          ? { ...rect }
          : {
              x: rect.x,
              y: rect.y + headerHeight,
              width: rect.width,
              height: Math.max(0, rect.height - headerHeight),
            },
      };
      if (!autoHide) {
        const pageBackground = this.paneViews.getPageBackground(pane.id);
        if (pageBackground) next.pageBackground = pageBackground;
      }
      return next;
    });
    this.presentedRects = rects;

    const floatingHeader = this.header.layout(panes, this.dragActive);
    const snapshot: WorkspaceSnapshot = {
      ...target,
      panes,
      paneHeaderAutoHide: autoHide,
      floatingHeader,
      dragActive: this.dragActive,
    };
    // A newly attached page view lands above the titlebar view; put it back on top.
    if (this.syncPanes(snapshot)) this.header.raise();
    this.presented = snapshot;
    this.sendState(snapshot);
  }

  /** Applies a presented snapshot to the page views; true when one was newly attached. */
  private syncPanes(snapshot: WorkspaceSnapshot): boolean {
    return this.paneViews.sync(snapshot, {
      openPaneIds: new Set(this.controller.getAllPaneIds()),
    });
  }

  private handleDragChange(state: DragOverlaySnapshot | null): void {
    if (this.disposed) return;
    const active = state !== null && state.active;
    if (!active) {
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

  private syncTrafficLightPosition(mode: TabBarMode): void {
    // Only the tab bar mode moves the traffic lights; do not touch the native
    // window buttons on every state change of a resize.
    if (mode === this.trafficLightMode) return;
    const win = this.window as unknown as {
      setWindowButtonPosition?: (position: { x: number; y: number } | null) => void;
    };
    if (typeof win.setWindowButtonPosition !== 'function') {
      if (!this.trafficLightWarned) {
        this.trafficLightWarned = true;
        this.log('BaseWindow.setWindowButtonPosition is unavailable; keeping default traffic light position');
      }
      return;
    }
    // getTrafficLightPosition returns the close-button centre; Electron expects
    // the top-left origin of the traffic light controls.
    const center = getTrafficLightPosition(mode);
    const position = {
      x: Math.round(center.x - TRAFFIC_LIGHT_DIAMETER / 2),
      y: Math.round(center.y - TRAFFIC_LIGHT_DIAMETER / 2),
    };
    try {
      win.setWindowButtonPosition(position);
      this.trafficLightPosition = position;
      this.trafficLightMode = mode;
    } catch (error) {
      if (!this.trafficLightWarned) {
        this.trafficLightWarned = true;
        this.log(`setWindowButtonPosition failed: ${String(error)}`);
      }
    }
  }

  private attachDragKeyboardHandler(wc: WebContents): void {
    wc.on('before-input-event', (event, input) => {
      const drag = this.controller.getDragState();
      if (!drag || !drag.active) return;

      if (input.type === 'keyDown' && (input.key === 'Escape' || input.key === 'Esc')) {
        event.preventDefault();
        this.controller.cancelPaneDrag();
        return;
      }

      if (input.key === 'Shift') {
        if (input.type === 'keyDown' && !drag.shiftPressed) {
          this.controller.updatePaneDrag(drag.pointer.x, drag.pointer.y, true);
        } else if (input.type === 'keyUp' && drag.shiftPressed) {
          this.controller.updatePaneDrag(drag.pointer.x, drag.pointer.y, Boolean(input.shift));
        }
      }
    });
  }

  private dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.showFallbackTimer) {
      clearTimeout(this.showFallbackTimer);
      this.showFallbackTimer = null;
    }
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
    this.overlay.destroy();
    this.header.dispose();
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

// ---------------------------------------------------------------------------
// Shell IPC registration
// ---------------------------------------------------------------------------

let activeMainWindow: MainWindow | null = null;
let ipcRegistered = false;

export function setActiveMainWindow(win: MainWindow | null): void {
  activeMainWindow = win;
}

export function getActiveMainWindow(): MainWindow | null {
  return activeMainWindow;
}

function shellHandler<Args extends unknown[], Result>(
  handler: (win: MainWindow, ...args: Args) => Result,
): (event: IpcMainInvokeEvent, ...args: Args) => Result {
  return (event, ...args) => {
    const win = activeMainWindow;
    if (!win) throw new Error('Tilde main window is not open');
    if (event.sender !== win.chromeView.webContents && !win.isPaneHeaderSender(event.sender)) {
      throw new Error('Rejected shell IPC from untrusted sender');
    }
    return handler(win, ...args);
  };
}

export function registerShellIpcHandlers(): void {
  if (ipcRegistered) return;
  ipcRegistered = true;

  const S = IPC_CHANNELS.shell;

  ipcMain.handle(
    S.getState,
    shellHandler((win) => win.getPresentedSnapshot()),
  );

  ipcMain.handle(
    S.createTab,
    shellHandler((win, options?: unknown) => {
      win.controller.createTab(sanitizeCreateTabOptions(options));
    }),
  );

  ipcMain.handle(
    S.selectTab,
    shellHandler((win, tabId: unknown) => {
      win.controller.selectTab(asString(tabId));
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
      win.controller.focusPane(id);
      // A click in the floating titlebar must keep keyboard focus there.
      if (!win.isPaneHeaderFocused()) win.paneViews.focusPaneView(id);
    }),
  );

  ipcMain.handle(
    S.navigatePane,
    shellHandler((win, paneId: unknown, input: unknown) => {
      win.controller.navigatePane(asString(paneId), asString(input));
    }),
  );

  ipcMain.handle(
    S.reloadPane,
    shellHandler((win, paneId: unknown) => {
      win.paneViews.reload(asString(paneId));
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
      const newPaneId = win.controller.splitPane(
        asString(paneId),
        sanitizeDockDirection(direction),
        asOptionalString(url),
      );
      if (newPaneId) win.paneViews.focusPaneView(newPaneId);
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
    shellHandler((win, pointerX: unknown, pointerY: unknown, shiftPressed?: unknown) => {
      win.controller.updatePaneDrag(
        asFiniteNumber(pointerX, 0),
        asFiniteNumber(pointerY, 0),
        shiftPressed === true,
      );
    }),
  );

  ipcMain.handle(
    S.endPaneDrag,
    shellHandler((win, commit?: unknown) => {
      win.controller.endPaneDrag(commit === true);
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

  ipcMain.handle(IPC_CHANNELS.overlay.getDragState, (event) => {
    const win = activeMainWindow;
    if (!win) return null;
    const overlayWin = win.overlay.getWindow();
    if (overlayWin && event.sender !== overlayWin.webContents) {
      throw new Error('Rejected overlay IPC from untrusted sender');
    }
    return win.controller.getDragState();
  });

  ipcMain.handle(
    IPC_CHANNELS.overlay.updatePaneDrag,
    (event, pointerX: unknown, pointerY: unknown, shiftPressed?: unknown) => {
      const win = activeMainWindow;
      if (!win) return;
      const overlayWin = win.overlay.getWindow();
      if (!overlayWin || event.sender !== overlayWin.webContents) {
        throw new Error('Rejected overlay IPC from untrusted sender');
      }
      if (!win.controller.getDragState()?.active) return;
      win.controller.updatePaneDrag(
        asFiniteNumber(pointerX, 0),
        asFiniteNumber(pointerY, 0),
        shiftPressed === true,
      );
    },
  );

  ipcMain.handle(IPC_CHANNELS.overlay.endPaneDrag, (event, commit?: unknown) => {
    const win = activeMainWindow;
    if (!win) return;
    const overlayWin = win.overlay.getWindow();
    if (!overlayWin || event.sender !== overlayWin.webContents) {
      throw new Error('Rejected overlay IPC from untrusted sender');
    }
    if (!win.controller.getDragState()?.active) return;
    win.controller.endPaneDrag(commit === true);
  });
}

// ---------------------------------------------------------------------------
// macOS application menu & accelerators
// ---------------------------------------------------------------------------

export function buildApplicationMenu(getWindow: () => MainWindow | null): void {
  const isMac = process.platform === 'darwin';
  const withWindow = (action: (win: MainWindow) => void) => (): void => {
    const win = getWindow();
    if (win) action(win);
  };

  const appMenu: MenuItemConstructorOptions[] = isMac
    ? [
        {
          label: app.name,
          submenu: [
            { role: 'about' },
            { type: 'separator' },
            { role: 'services' },
            { type: 'separator' },
            { role: 'hide' },
            { role: 'hideOthers' },
            { role: 'unhide' },
            { type: 'separator' },
            { role: 'quit' },
          ],
        },
      ]
    : [];

  const template: MenuItemConstructorOptions[] = [
    ...appMenu,
    {
      label: 'File',
      submenu: [
        { label: 'New Tab', accelerator: 'CommandOrControl+T', click: withWindow((win) => win.createTab()) },
        {
          label: 'Close Pane or Tab',
          accelerator: 'CommandOrControl+W',
          click: withWindow((win) => win.closeActivePaneOrTab()),
        },
        ...(isMac
          ? []
          : ([{ type: 'separator' }, { role: 'quit' }] as MenuItemConstructorOptions[])),
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'pasteAndMatchStyle' },
        { role: 'delete' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        {
          label: 'Focus URL Bar',
          accelerator: 'CommandOrControl+L',
          click: withWindow((win) => win.focusActiveUrlBar()),
        },
        {
          label: 'Reload Pane',
          accelerator: 'CommandOrControl+R',
          click: withWindow((win) => win.reloadActivePane()),
        },
        { type: 'separator' },
        {
          label: 'Split Right',
          accelerator: 'CommandOrControl+D',
          click: withWindow((win) => win.splitActivePane('right')),
        },
        {
          label: 'Split Down',
          accelerator: 'CommandOrControl+Shift+D',
          click: withWindow((win) => win.splitActivePane('bottom')),
        },
        { type: 'separator' },
        {
          label: 'Toggle Tab Bar',
          accelerator: 'CommandOrControl+/',
          click: withWindow((win) => win.toggleTabBar()),
        },
        {
          label: 'Flip Tab Bar Top/Side',
          accelerator: 'CommandOrControl+Alt+/',
          click: withWindow((win) => win.toggleTabBarOrientation()),
        },
        {
          label: 'Auto-hide Pane Titlebars',
          accelerator: 'CommandOrControl+Shift+H',
          click: withWindow((win) => win.togglePaneHeaderAutoHide()),
        },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        { role: 'toggleDevTools' },
      ],
    },
    {
      label: 'History',
      submenu: [
        {
          label: 'Back',
          accelerator: 'CommandOrControl+[',
          click: withWindow((win) => win.goBackActivePane()),
        },
        {
          label: 'Forward',
          accelerator: 'CommandOrControl+]',
          click: withWindow((win) => win.goForwardActivePane()),
        },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        { type: 'separator' },
        { role: 'front' },
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// Keep type-only references so isolated TS builds do not warn about unused exports.
export type WindowManagerSnapshotTypes = DockTargetOption | DragOverlaySnapshot;
