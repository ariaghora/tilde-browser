/**
 * Main BaseWindow orchestration.
 *
 * Layer stack inside one BaseWindow:
 *   1. Full-bounds chrome WebContentsView (renderer UI; window.tilde bridge)
 *   2. Active tab pane WebContentsViews, mounted above chrome at contentRect
 *   3. Transparent, click-through drag overlay child BrowserWindow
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
  type Point,
  type TabBarMode,
  type WorkspaceSnapshot,
} from '../shared/contract';
import { LAYOUT, type PaneMetadataPatch, type WorkspaceController } from './engine-adapter';
import { OverlayWindowController } from './overlay-window';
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
  private paneViewsSuppressed = false;
  private disposed = false;
  private shown = false;
  private showFallbackTimer: NodeJS.Timeout | null = null;
  private trafficLightWarned = false;

  constructor(options: MainWindowOptions) {
    this.controller = options.controller;
    this.log = options.log ?? ((message) => console.log(`[tilde:window] ${message}`));
    this.shouldShow = options.show !== false;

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
          this.attachEscapeHandler(webContents);
        },
      },
      log: options.log ? options.log : undefined,
    });

    // 3. Transparent, click-through drag overlay child window.
    this.overlay = new OverlayWindowController(this.window, options.overlayPreloadPath, options.log);

    attachRendererDiagnostics(this.chromeView.webContents, 'shell', this.diagnostics);
    this.attachEscapeHandler(this.chromeView.webContents);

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
      this.sendState(this.controller.getSnapshot());
      this.revealWindow();
    });

    this.window.on('resize', () => this.handleWindowMetrics());
    this.window.on('move', () => this.overlay.syncBounds());
    this.window.on('focus', () => this.controller.setWindowFocused(true));
    this.window.on('blur', () => this.controller.setWindowFocused(false));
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
    if (snapshot.activePaneId) {
      this.controller.requestUrlBarFocus(snapshot.activePaneId);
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
    } catch (error) {
      this.log(`show failed: ${String(error)}`);
    }
  }

  private handleWindowMetrics(): void {
    if (this.disposed) return;
    const bounds = this.window.getContentBounds();
    const width = Math.max(0, bounds.width);
    const height = Math.max(0, bounds.height);
    try {
      this.chromeView.setBounds({ x: 0, y: 0, width, height });
    } catch (error) {
      this.log(`chrome view setBounds failed: ${String(error)}`);
    }
    this.controller.setWindowSize({ width, height });
    this.syncPanes();
    this.overlay.syncBounds();
  }

  private handleStateChange(snapshot: WorkspaceSnapshot): void {
    if (this.disposed) return;
    this.sendState(snapshot);
    this.syncTrafficLightPosition(snapshot.tabBarMode);
    const activeTab = snapshot.tabs.find((tab) => tab.id === snapshot.activeTabId);
    const title = activeTab?.title ? `${activeTab.title} — Tilde` : 'Tilde';
    try {
      this.window.setTitle(title);
    } catch {
      // ignore
    }
    this.syncPanes();
  }

  private sendState(snapshot: WorkspaceSnapshot): void {
    const wc = this.chromeView.webContents;
    if (wc.isDestroyed()) return;
    try {
      wc.send(IPC_CHANNELS.shell.stateChanged, snapshot);
    } catch (error) {
      this.log(`state IPC send failed: ${String(error)}`);
    }
  }

  private syncPanes(): void {
    if (this.disposed) return;
    const snapshot = this.controller.getSnapshot();
    this.paneViews.sync(snapshot, {
      suppress: this.paneViewsSuppressed,
      openPaneIds: new Set(this.controller.getAllPaneIds()),
    });
  }

  private handleDragChange(state: DragOverlaySnapshot | null): void {
    if (this.disposed) return;
    const active = state !== null && state.active;
    if (active !== this.paneViewsSuppressed) {
      this.paneViewsSuppressed = active;
      // While dragging, pane views are unmounted so pointer events (and the
      // renderer's pointer capture on the drag grip) stay on the chrome view.
      this.syncPanes();
    }
    this.overlay.update(active && state ? state : null);
  }

  private syncTrafficLightPosition(mode: TabBarMode): void {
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
    } catch (error) {
      if (!this.trafficLightWarned) {
        this.trafficLightWarned = true;
        this.log(`setWindowButtonPosition failed: ${String(error)}`);
      }
    }
  }

  private attachEscapeHandler(wc: WebContents): void {
    wc.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      if (input.key !== 'Escape' && input.key !== 'Esc') return;
      if (!this.controller.getDragState()) return;
      event.preventDefault();
      this.controller.cancelPaneDrag();
    });
  }

  private dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.showFallbackTimer) {
      clearTimeout(this.showFallbackTimer);
      this.showFallbackTimer = null;
    }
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
    if (event.sender !== win.chromeView.webContents) {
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
    shellHandler((win) => win.controller.getSnapshot()),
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
      win.controller.resizeSidebar(asFiniteNumber(width, LAYOUT.sidebarWidth));
    }),
  );

  ipcMain.handle(
    S.focusPane,
    shellHandler((win, paneId: unknown) => {
      const id = asString(paneId);
      win.controller.focusPane(id);
      win.paneViews.focusPaneView(id);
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
      win.controller.resizeGutter(asString(splitPath), asFiniteNumber(deltaPx, 0));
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

  ipcMain.handle(IPC_CHANNELS.overlay.getDragState, (event) => {
    const win = activeMainWindow;
    if (!win) return null;
    const overlayWin = win.overlay.getWindow();
    if (overlayWin && event.sender !== overlayWin.webContents) {
      throw new Error('Rejected overlay IPC from untrusted sender');
    }
    return win.controller.getDragState();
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
