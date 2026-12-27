/**
 * Frameless floating popover host for Chrome extension browser action popups
 * (`chrome-extension://<id>/<default_popup>`).
 *
 * Design:
 * - Hosts the popup in a clean, frameless child `BrowserWindow` attached to the
 *   main `BaseWindow` inside the default browsing session (`session.defaultSession`)
 *   so MV3/MV2 extension APIs (`chrome.runtime`, `chrome.storage`, etc.) and
 *   content-script messaging work natively against Tilde's web panes.
 * - Anchors to the toolbar button's screen rect (converted from window content
 *   coordinates), clamps inside the active display's work area, and flips above
 *   the button when near the bottom edge (e.g., side tab bar footer).
 * - Auto-sizes smoothly to the popup document's rendered dimensions via
 *   `enablePreferredSizeMode` (`preferred-size-changed`) plus initial DOM
 *   measurement on `dom-ready` / `did-finish-load`.
 * - Dismisses cleanly on `blur`, `Esc`, `window.close()`, parent window move /
 *   resize, or extension disable/unload, with a short toggle guard so clicking
 *   the same toolbar icon closes rather than immediately reopens.
 * - Tracks the active browsing pane's `WebContents` (excluding shell chrome and
 *   DevTools companion panes) and restores focus back to that pane on dismiss
 *   so password managers and content blockers target the focused pane cleanly.
 */

import type { BaseWindow, BrowserWindow, Session, WebContents } from 'electron';
import type { ExtensionSnapshot, Rect, ResolvedTheme } from '../../shared/contract';
import {
  attachRendererDiagnostics,
  createRendererDiagnostics,
  type RendererDiagnostics,
} from '../renderer-diagnostics';
import { applyMacSpacesBehavior } from '../swipe-gesture';
import { chromeExtensionBridgeRegistry } from './chrome-api-bridge';

export const POPUP_MIN_WIDTH = 180;
export const POPUP_MIN_HEIGHT = 80;
export const POPUP_MAX_WIDTH = 800;
export const POPUP_MAX_HEIGHT = 600;
export const POPUP_DEFAULT_WIDTH = 360;
export const POPUP_DEFAULT_HEIGHT = 420;
export const POPUP_ANCHOR_GAP = 6;
export const POPUP_SCREEN_MARGIN = 8;
/**
 * Standard white base canvas for Chrome extension popups (`chrome-extension://`),
 * preventing dark margins on unthemed extension HTML documents in dark mode
 * while still allowing dark-themed extensions to paint their own CSS background.
 */
export const EXTENSION_POPUP_BACKGROUND_COLOR = '#ffffff';

const OPEN_BLUR_GUARD_MS = 140;
const TOGGLE_REOPEN_GUARD_MS = 220;
const SHOW_FALLBACK_MS = 450;

/**
 * Measures the natural rendered content bounds of an extension popup document.
 * Runs inside the popup page after `dom-ready` / `did-finish-load`.
 */
const POPUP_MEASURE_SCRIPT = `(() => {
  const docEl = document.documentElement;
  const body = document.body;
  if (!docEl) return null;
  const docRect = docEl.getBoundingClientRect();
  const bodyRect = body ? body.getBoundingClientRect() : null;
  let maxRight = 0;
  let maxBottom = 0;
  if (body) {
    for (const child of Array.from(body.children)) {
      const r = child.getBoundingClientRect();
      if (r.width > 0 || r.height > 0) {
        maxRight = Math.max(maxRight, r.right);
        maxBottom = Math.max(maxBottom, r.bottom);
      }
    }
  }
  const width = Math.ceil(Math.max(
    docRect && docRect.width > 0 ? docRect.width : 0,
    bodyRect && bodyRect.width > 0 ? bodyRect.width : 0,
    body ? body.scrollWidth : 0,
    maxRight
  ));
  const height = Math.ceil(Math.max(
    docRect && docRect.height > 0 ? docRect.height : 0,
    bodyRect && bodyRect.height > 0 ? bodyRect.height : 0,
    body ? body.scrollHeight : 0,
    maxBottom
  ));
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  return { width, height };
})()`;

export interface PopupSize {
  width: number;
  height: number;
}

export interface ComputePopupBoundsOptions {
  anchorScreenRect: Rect;
  popupSize: PopupSize;
  workArea: Rect;
  gap?: number;
  margin?: number;
}

/** Clamps a desired extension popup size to Chromium's popup bounds and display work area. */
export function clampExtensionPopupSize(
  width: number,
  height: number,
  workArea?: Rect,
  margin = POPUP_SCREEN_MARGIN,
): PopupSize {
  const maxW = workArea
    ? Math.max(POPUP_MIN_WIDTH, Math.min(POPUP_MAX_WIDTH, Math.floor(workArea.width - margin * 2)))
    : POPUP_MAX_WIDTH;
  const maxH = workArea
    ? Math.max(POPUP_MIN_HEIGHT, Math.min(POPUP_MAX_HEIGHT, Math.floor(workArea.height - margin * 2)))
    : POPUP_MAX_HEIGHT;

  const rawW = Number.isFinite(width) && width > 0 ? Math.ceil(width) : POPUP_DEFAULT_WIDTH;
  const rawH = Number.isFinite(height) && height > 0 ? Math.ceil(height) : POPUP_DEFAULT_HEIGHT;

  return {
    width: Math.max(POPUP_MIN_WIDTH, Math.min(maxW, rawW)),
    height: Math.max(POPUP_MIN_HEIGHT, Math.min(maxH, rawH)),
  };
}

/** Converts a toolbar button rect in window-content coordinates into screen coordinates. */
export function anchorRectToScreenRect(
  anchorRect: Rect | undefined,
  windowContentBounds: Rect,
): Rect {
  if (
    anchorRect &&
    Number.isFinite(anchorRect.x) &&
    Number.isFinite(anchorRect.y) &&
    Number.isFinite(anchorRect.width) &&
    Number.isFinite(anchorRect.height)
  ) {
    return {
      x: Math.round(windowContentBounds.x + anchorRect.x),
      y: Math.round(windowContentBounds.y + anchorRect.y),
      width: Math.max(1, Math.round(anchorRect.width)),
      height: Math.max(1, Math.round(anchorRect.height)),
    };
  }
  // Fallback anchor: top-right of the window content area.
  return {
    x: Math.round(windowContentBounds.x + Math.max(16, windowContentBounds.width - 48)),
    y: Math.round(windowContentBounds.y + 8),
    width: 28,
    height: 28,
  };
}

/**
 * Computes integral screen coordinates for an extension action popover anchored
 * to `anchorScreenRect`, clamping within `workArea` and flipping above the
 * anchor when there is not enough room below.
 */
export function computeExtensionPopupBounds(options: ComputePopupBoundsOptions): Rect {
  const gap = options.gap ?? POPUP_ANCHOR_GAP;
  const margin = options.margin ?? POPUP_SCREEN_MARGIN;
  const { anchorScreenRect: anchor, workArea } = options;
  const { width, height } = clampExtensionPopupSize(
    options.popupSize.width,
    options.popupSize.height,
    workArea,
    margin,
  );

  const workLeft = Math.round(workArea.x) + margin;
  const workTop = Math.round(workArea.y) + margin;
  const workRight = Math.round(workArea.x + workArea.width) - margin;
  const workBottom = Math.round(workArea.y + workArea.height) - margin;

  // Left-align when anchored near the left edge (e.g., side tab bar); right-align otherwise.
  const anchorCenterX = anchor.x + anchor.width / 2;
  const workCenterX = workArea.x + workArea.width / 2;
  const preferredX =
    anchorCenterX < workCenterX
      ? Math.round(anchor.x)
      : Math.round(anchor.x + anchor.width - width);

  const maxX = Math.max(workLeft, workRight - width);
  const x = Math.max(workLeft, Math.min(maxX, preferredX));

  const belowY = Math.round(anchor.y + anchor.height + gap);
  const aboveY = Math.round(anchor.y - height - gap);
  const spaceBelow = workBottom - belowY;
  const spaceAbove = Math.round(anchor.y - gap) - workTop;

  let preferredY: number;
  if (belowY + height <= workBottom) {
    preferredY = belowY;
  } else if (aboveY >= workTop || spaceAbove > spaceBelow) {
    preferredY = aboveY;
  } else {
    preferredY = belowY;
  }

  const maxY = Math.max(workTop, workBottom - height);
  const y = Math.max(workTop, Math.min(maxY, preferredY));

  return { x, y, width, height };
}

/** Validates that a popup URL belongs strictly to `chrome-extension://<extensionId>/`. */
export function isValidExtensionPopupUrl(extensionId: string, popupUrl: string | undefined): boolean {
  if (!extensionId || !popupUrl) return false;
  try {
    const parsed = new URL(popupUrl);
    return parsed.protocol === 'chrome-extension:' && parsed.hostname.toLowerCase() === extensionId.toLowerCase();
  } catch {
    return false;
  }
}

export interface ActiveTabTarget {
  paneId: string;
  tabId?: string;
  webContents: WebContents;
  url: string;
  title: string;
}

export interface ActiveTabSummary {
  paneId: string;
  tabId?: string;
  webContentsId: number;
  url: string;
  title: string;
}

export interface ExtensionPopupState {
  extensionId: string;
  extensionName: string;
  popupUrl: string;
  anchorScreenRect: Rect;
  bounds: Rect;
  targetPaneId: string | null;
  targetWebContentsId: number | null;
  openedAt: number;
}

export interface ExtensionPopupHostOptions {
  hostWindow: BaseWindow;
  /** Profile browsing Electron session so extension popups run inside the window's profile session. */
  session?: Session;
  getExtension: (extensionId: string) => ExtensionSnapshot | null;
  /** Returns the active browsing pane target (excluding shell views and DevTools companion panes). */
  getActiveTabTarget?: () => ActiveTabTarget | null;
  /** Called when the popup requests opening a new tab/link (e.g. `window.open`). */
  onOpenUrl?: (url: string) => void;
  /** Called whenever popup open/closed state changes. */
  onOpenChange?: (state: ExtensionPopupState | null) => void;
  /** Set to false in headless smoke checks so popups stay hidden on screen. Default true. */
  show?: boolean;
  log?: (message: string) => void;
  /** Initial resolved window theme (`'dark' | 'light'`). */
  resolvedTheme?: ResolvedTheme;
}

interface ElectronRuntime {
  BrowserWindow: typeof BrowserWindow;
  screen: {
    getDisplayMatching(rect: Rect): { workArea: Rect };
    getPrimaryDisplay(): { workArea: Rect };
  };
}

function loadElectronRuntime(): ElectronRuntime | null {
  if (!process.versions?.electron) return null;
  try {
    // Lazy require keeps pure helpers testable in Node without Electron.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require('electron') as Partial<ElectronRuntime>;
    if (!electron.BrowserWindow || !electron.screen) return null;
    return electron as ElectronRuntime;
  } catch {
    return null;
  }
}

export class ExtensionPopupHost {
  readonly diagnostics: RendererDiagnostics = createRendererDiagnostics();

  private readonly hostWindow: BaseWindow;
  private readonly browsingSession?: Session;
  private readonly getExtension: (extensionId: string) => ExtensionSnapshot | null;
  private readonly getActiveTabTarget?: () => ActiveTabTarget | null;
  private readonly onOpenUrl?: (url: string) => void;
  private readonly onOpenChange?: (state: ExtensionPopupState | null) => void;
  private readonly shouldShow: boolean;
  private readonly log: (message: string) => void;

  private popupWindow: BrowserWindow | null = null;
  private state: ExtensionPopupState | null = null;
  private activeTabSummary: ActiveTabSummary | null = null;
  private targetWebContents: WebContents | null = null;
  private showTimer: NodeJS.Timeout | null = null;
  private postLoadResizeTimers: NodeJS.Timeout[] = [];
  private detachExtensionFrame: (() => void) | null = null;
  private lastClosedExtensionId: string | null = null;
  private lastClosedAt = 0;
  private disposed = false;
  private hostFullScreen = false;
  private resolvedTheme: ResolvedTheme;

  private readonly handleParentGeometryChange = (): void => {
    if (this.isOpen()) {
      this.close({ restoreFocus: false });
    }
  };

  constructor(options: ExtensionPopupHostOptions) {
    this.hostWindow = options.hostWindow;
    this.browsingSession = options.session;
    this.getExtension = options.getExtension;
    this.getActiveTabTarget = options.getActiveTabTarget;
    this.onOpenUrl = options.onOpenUrl;
    this.onOpenChange = options.onOpenChange;
    this.shouldShow = options.show !== false;
    this.log = options.log ?? ((message) => console.log(`[tilde:ext-popup] ${message}`));
    this.resolvedTheme = options.resolvedTheme ?? 'dark';

    this.hostWindow.on('move', this.handleParentGeometryChange);
    this.hostWindow.on('resize', this.handleParentGeometryChange);
    this.hostWindow.on('hide', this.handleParentGeometryChange);
  }

  /** Updates the tracked resolved theme (`'dark' | 'light'`). */
  setTheme(theme: ResolvedTheme): void {
    this.resolvedTheme = theme;
  }

  /** Updates the tracked active browsing pane so extension popups and `activeTab` target it. */
  syncActiveTabTarget(target: ActiveTabTarget | null): void {
    if (!target || target.webContents.isDestroyed()) {
      this.activeTabSummary = null;
      return;
    }
    this.activeTabSummary = {
      paneId: target.paneId,
      ...(target.tabId ? { tabId: target.tabId } : {}),
      webContentsId: target.webContents.id,
      url: target.url,
      title: target.title,
    };
  }

  getActiveTabSummary(): ActiveTabSummary | null {
    return this.activeTabSummary ? { ...this.activeTabSummary } : null;
  }

  isOpen(): boolean {
    return (
      this.state !== null &&
      this.popupWindow !== null &&
      !this.popupWindow.isDestroyed()
    );
  }

  getState(): ExtensionPopupState | null {
    return this.state
      ? {
          ...this.state,
          anchorScreenRect: { ...this.state.anchorScreenRect },
          bounds: { ...this.state.bounds },
        }
      : null;
  }

  getWindow(): BrowserWindow | null {
    if (!this.popupWindow || this.popupWindow.isDestroyed()) return null;
    return this.popupWindow;
  }

  getWebContents(): WebContents | null {
    const win = this.getWindow();
    if (!win) return null;
    return win.webContents.isDestroyed() ? null : win.webContents;
  }

  /**
   * Opens (or toggles closed) the action popup for `extensionId`, anchored to
   * `anchorRect` (in host window content coordinates).
   */
  async open(extensionId: string, anchorRect?: Rect): Promise<boolean> {
    if (this.disposed || !extensionId) return false;

    const now = Date.now();
    // Clicking the same toolbar button while already open (or right after blur closed it) toggles closed.
    if (this.isOpen() && this.state?.extensionId === extensionId) {
      this.close({ restoreFocus: true });
      return false;
    }
    if (
      this.lastClosedExtensionId === extensionId &&
      now - this.lastClosedAt <= TOGGLE_REOPEN_GUARD_MS
    ) {
      this.lastClosedExtensionId = null;
      this.lastClosedAt = 0;
      return false;
    }

    const ext = this.getExtension(extensionId);
    if (!ext || !ext.enabled) {
      this.log(`ignoring popup request for unavailable/disabled extension: ${extensionId}`);
      return false;
    }
    if (!ext.popupUrl || !isValidExtensionPopupUrl(ext.id, ext.popupUrl)) {
      this.log(`extension ${ext.id} does not declare a valid action popup URL`);
      return false;
    }

    const electron = loadElectronRuntime();
    if (!electron) {
      this.log('Electron runtime unavailable; cannot open extension popup');
      return false;
    }

    if (this.isOpen()) {
      this.close({ restoreFocus: false });
    }

    // Capture the active browsing pane target before opening the popup window so
    // focus restoration and active-tab targeting stay pinned to the focused web pane.
    const activeTarget = this.getActiveTabTarget?.() ?? null;
    this.syncActiveTabTarget(activeTarget);
    this.targetWebContents =
      activeTarget && !activeTarget.webContents.isDestroyed() ? activeTarget.webContents : null;

    // Ensure Chromium considers the active browsing pane the most recently focused
    // browsing WebContents in `defaultSession` right before the popup opens.
    if (this.targetWebContents && !this.targetWebContents.isDestroyed() && this.shouldShow) {
      try {
        this.targetWebContents.focus();
      } catch {
        // ignore focus errors on unmounted/headless views
      }
    }

    const contentBounds = this.getHostContentBounds();
    const anchorScreenRect = anchorRectToScreenRect(anchorRect, contentBounds);
    const workArea = this.getWorkAreaFor(electron, anchorScreenRect);
    const initialBounds = computeExtensionPopupBounds({
      anchorScreenRect,
      popupSize: { width: POPUP_MIN_WIDTH, height: POPUP_MIN_HEIGHT },
      workArea,
    });

    const popupWin = new electron.BrowserWindow({
      parent: this.hostWindow,
      x: initialBounds.x,
      y: initialBounds.y,
      width: initialBounds.width,
      height: initialBounds.height,
      minWidth: POPUP_MIN_WIDTH,
      minHeight: POPUP_MIN_HEIGHT,
      maxWidth: POPUP_MAX_WIDTH,
      maxHeight: POPUP_MAX_HEIGHT,
      frame: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: true,
      roundedCorners: true,
      backgroundColor: EXTENSION_POPUP_BACKGROUND_COLOR,
      show: false,
      webPreferences: {
        // Profile browsing session (never SHELL_SESSION_PARTITION) so the loaded
        // `chrome-extension://` page receives its profile's extension runtime & storage APIs.
        ...(this.browsingSession ? { session: this.browsingSession } : {}),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        enablePreferredSizeMode: true,
        spellcheck: true,
      },
    });

    const isFullScreen = (() => {
      try {
        return this.hostFullScreen || this.hostWindow.isFullScreen();
      } catch {
        return this.hostFullScreen;
      }
    })();
    if (isFullScreen) {
      applyMacSpacesBehavior(popupWin, true, 'popup');
    }
    this.popupWindow = popupWin;
    const openedAt = Date.now();
    this.state = {
      extensionId: ext.id,
      extensionName: ext.name,
      popupUrl: ext.popupUrl,
      anchorScreenRect,
      bounds: initialBounds,
      targetPaneId: activeTarget?.paneId ?? null,
      targetWebContentsId: this.targetWebContents?.id ?? null,
      openedAt,
    };

    const wc = popupWin.webContents;
    attachRendererDiagnostics(wc, `ext-popup:${ext.id}`, this.diagnostics);
    this.detachExtensionFrame = chromeExtensionBridgeRegistry.registerExtensionFrame(
      this.browsingSession ?? wc.session,
      wc,
      this.hostWindow.id,
    );

    let revealed = false;
    const reveal = (): void => {
      if (revealed || this.disposed || this.popupWindow !== popupWin || popupWin.isDestroyed()) {
        return;
      }
      revealed = true;
      this.clearShowTimer();
      if (this.shouldShow) {
        try {
          popupWin.show();
          popupWin.focus();
        } catch (error) {
          this.log(`popup show failed: ${String(error)}`);
        }
      }
    };

    const applySize = (width: number, height: number): void => {
      if (this.disposed || this.popupWindow !== popupWin || popupWin.isDestroyed() || !this.state) {
        return;
      }
      const nextWorkArea = this.getWorkAreaFor(electron, this.state.anchorScreenRect);
      const nextBounds = computeExtensionPopupBounds({
        anchorScreenRect: this.state.anchorScreenRect,
        popupSize: { width, height },
        workArea: nextWorkArea,
      });
      const prev = this.state.bounds;
      if (
        prev.x === nextBounds.x &&
        prev.y === nextBounds.y &&
        prev.width === nextBounds.width &&
        prev.height === nextBounds.height
      ) {
        return;
      }
      this.state = { ...this.state, bounds: nextBounds };
      try {
        popupWin.setBounds(nextBounds, false);
      } catch (error) {
        this.log(`popup setBounds failed: ${String(error)}`);
      }
    };

    const measureAndResize = async (): Promise<void> => {
      if (this.disposed || this.popupWindow !== popupWin || popupWin.isDestroyed() || wc.isDestroyed()) {
        return;
      }
      try {
        const measured = (await wc.executeJavaScript(POPUP_MEASURE_SCRIPT, false)) as PopupSize | null;
        if (measured && measured.width > 0 && measured.height > 0) {
          applySize(measured.width, measured.height);
        }
      } catch {
        // Best-effort measurement; preferred-size-changed remains active.
      }
    };

    wc.on('preferred-size-changed', (_event, preferredSize) => {
      if (preferredSize && preferredSize.width > 0 && preferredSize.height > 0) {
        applySize(preferredSize.width, preferredSize.height);
      }
    });

    wc.on('dom-ready', () => {
      void measureAndResize().finally(reveal);
    });

    wc.on('did-finish-load', () => {
      void measureAndResize().finally(reveal);
      // Follow-up measurements catch async popup UIs (e.g. Dark Reader replacing
      // its initial loader with full controls) if Chromium coalesces preferred-size.
      for (const delayMs of [120, 350, 800]) {
        const timer = setTimeout(() => void measureAndResize(), delayMs);
        if (typeof timer.unref === 'function') timer.unref();
        this.postLoadResizeTimers.push(timer);
      }
    });

    wc.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && (input.key === 'Escape' || input.key === 'Esc')) {
        event.preventDefault();
        this.close({ restoreFocus: true });
      }
    });

    wc.setWindowOpenHandler((details) => {
      const targetUrl = typeof details.url === 'string' ? details.url.trim() : '';
      if (targetUrl && /^(https?|chrome-extension):/i.test(targetUrl)) {
        this.onOpenUrl?.(targetUrl);
        this.close({ restoreFocus: false });
      }
      return { action: 'deny' };
    });

    popupWin.on('blur', () => {
      if (this.popupWindow !== popupWin || !this.state) return;
      if (Date.now() - this.state.openedAt < OPEN_BLUR_GUARD_MS) return;
      this.close({ restoreFocus: false });
    });

    popupWin.on('closed', () => {
      if (this.popupWindow !== popupWin) return;
      this.finishClose(true);
    });

    this.onOpenChange?.(this.getState());

    this.showTimer = setTimeout(reveal, SHOW_FALLBACK_MS);
    if (typeof this.showTimer.unref === 'function') this.showTimer.unref();

    try {
      await wc.loadURL(ext.popupUrl);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.includes('ERR_ABORTED')) {
        this.log(`failed loading extension popup ${ext.popupUrl}: ${message}`);
        this.close({ restoreFocus: false });
        return false;
      }
      return this.isOpen();
    }
  }

  /** Closes the active extension popup popover cleanly. */
  close(options: { restoreFocus?: boolean } = {}): void {
    const restoreFocus = options.restoreFocus === true;
    const win = this.popupWindow;
    if (!win) {
      this.finishClose(restoreFocus);
      return;
    }
    this.clearShowTimer();
    try {
      this.detachExtensionFrame?.();
    } catch {
      // ignore
    }
    this.detachExtensionFrame = null;
    const closedExtId = this.state?.extensionId ?? null;
    this.popupWindow = null;
    this.state = null;
    if (closedExtId) {
      this.lastClosedExtensionId = closedExtId;
      this.lastClosedAt = Date.now();
    }
    try {
      if (!win.isDestroyed()) {
        win.destroy();
      }
    } catch {
      // ignore
    }
    this.restoreFocusIfNeeded(restoreFocus);
    this.onOpenChange?.(null);
  }

  /** Closes the popup if it currently hosts an extension that was disabled or removed. */
  handleExtensionsChanged(extensions: ExtensionSnapshot[]): void {
    if (!this.state) return;
    const match = extensions.find((ext) => ext.id === this.state?.extensionId);
    if (!match || !match.enabled || !match.loaded) {
      this.close({ restoreFocus: false });
    }
  }

  /** Keeps any open popup anchored to the active macOS Space (and dismisses across full-screen transitions). */
  syncSpaceBehavior(isFullScreen: boolean): void {
    this.hostFullScreen = isFullScreen;
    if (this.isOpen()) {
      this.close({ restoreFocus: false });
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    try {
      this.hostWindow.off('move', this.handleParentGeometryChange);
      this.hostWindow.off('resize', this.handleParentGeometryChange);
      this.hostWindow.off('hide', this.handleParentGeometryChange);
    } catch {
      // ignore
    }
    this.close({ restoreFocus: false });
    this.targetWebContents = null;
  }

  // ---------------------------------------------------------------- internals

  private clearShowTimer(): void {
    if (this.showTimer) {
      clearTimeout(this.showTimer);
      this.showTimer = null;
    }
    for (const timer of this.postLoadResizeTimers) {
      clearTimeout(timer);
    }
    this.postLoadResizeTimers = [];
  }

  private finishClose(restoreFocus: boolean): void {
    this.clearShowTimer();
    try {
      this.detachExtensionFrame?.();
    } catch {
      // ignore
    }
    this.detachExtensionFrame = null;
    const closedExtId = this.state?.extensionId ?? null;
    const hadState = this.state !== null;
    this.popupWindow = null;
    this.state = null;
    if (closedExtId) {
      this.lastClosedExtensionId = closedExtId;
      this.lastClosedAt = Date.now();
    }
    if (hadState) {
      this.restoreFocusIfNeeded(restoreFocus);
      this.onOpenChange?.(null);
    }
  }

  private restoreFocusIfNeeded(restoreFocus: boolean): void {
    const target = this.targetWebContents;
    this.targetWebContents = null;
    if (!restoreFocus || this.disposed || this.hostWindow.isDestroyed()) return;
    if (target && !target.isDestroyed()) {
      try {
        target.focus();
      } catch {
        // ignore
      }
    }
  }

  private getHostContentBounds(): Rect {
    try {
      const bounds = this.hostWindow.getContentBounds();
      return {
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
      };
    } catch {
      return { x: 0, y: 0, width: 1440, height: 900 };
    }
  }

  private getWorkAreaFor(electron: ElectronRuntime, anchorScreenRect: Rect): Rect {
    try {
      const display = electron.screen.getDisplayMatching(anchorScreenRect);
      if (display?.workArea) return display.workArea;
    } catch {
      // fall through
    }
    try {
      return electron.screen.getPrimaryDisplay().workArea;
    } catch {
      return { x: 0, y: 0, width: 1440, height: 900 };
    }
  }
}
