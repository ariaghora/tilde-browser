/**
 * Floating pane titlebar.
 *
 * With auto-hide on, every page view fills its whole pane, so a titlebar drawn
 * by the chrome view (which sits behind the page views) would be covered. The
 * titlebar is therefore its own small transparent WebContentsView, stacked
 * above the page views and sized exactly to the titlebar strip of the one pane
 * it is revealed for. While nothing is revealed the view is detached, so it
 * never takes clicks or scrolls meant for a page.
 *
 * A page view swallows pointer events, so hover is detected here by polling
 * the cursor position against a thin hot zone along the top of each pane.
 */

import { screen, WebContentsView } from 'electron';
import type { BaseWindow, WebContents } from 'electron';
import {
  IPC_CHANNELS,
  type FloatingHeaderSnapshot,
  type PaneSnapshot,
  type Point,
  type Rect,
  type WorkspaceSnapshot,
} from '../shared/contract';
import { SHELL_SESSION_PARTITION } from './extensions';
import {
  applyWebContentsViewBorderRadius,
  PANE_VIEW_RADIUS,
  PANE_VIEW_RIM_INSET,
} from './pane-view-manager';
import { resolveUiEntryPath } from './paths';

/** Height of the strip along a pane's top edge that reveals the titlebar. */
const HOT_ZONE_HEIGHT = 10;
const POLL_MS = 40;
/** The cursor must rest in the hot zone this long, so crossing it does not flash the titlebar. */
const REVEAL_DWELL_MS = 55;
/** Time the cursor may be away before the titlebar hides. */
const HIDE_GRACE_MS = 140;
/** Matches the fade-out (`--dur-exit: 70ms`) of `.floating-header` in shell.css + 15ms buffer. */
const FADE_OUT_MS = 85;
/** Slack around the titlebar that still counts as hovering it. */
const KEEP_MARGIN = 6;

export interface FloatingHeaderOptions {
  window: BaseWindow;
  preloadPath: string;
  userAgent: string;
  log: (message: string) => void;
  /** The revealed pane or its visibility changed: the snapshot must be presented again. */
  onChange: () => void;
  /** The titlebar finished hiding; `hadFocus` tells whether keyboard focus was in it. */
  onHidden: (hadFocus: boolean) => void;
}

interface GuardedView {
  setBackgroundColor?: (color: string) => void;
}

function contains(rect: Rect, point: Point): boolean {
  return (
    point.x >= rect.x &&
    point.x < rect.x + rect.width &&
    point.y >= rect.y &&
    point.y < rect.y + rect.height
  );
}

/** Bounds of the floating titlebar of a pane, inside the island rim. */
export function floatingHeaderBoundsFor(pane: Pick<PaneSnapshot, 'rect' | 'headerRect'>): Rect {
  const left = Math.round(pane.rect.x) + PANE_VIEW_RIM_INSET;
  const right = Math.round(pane.rect.x + pane.rect.width) - PANE_VIEW_RIM_INSET;
  const top = Math.round(pane.rect.y) + PANE_VIEW_RIM_INSET;
  const available = Math.round(pane.rect.height) - PANE_VIEW_RIM_INSET * 2;
  return {
    x: left,
    y: top,
    width: Math.max(0, right - left),
    height: Math.max(0, Math.min(Math.round(pane.headerRect.height), available)),
  };
}

export class FloatingHeaderController {
  /** False when no shell UI bundle exists to render the titlebar. */
  readonly available: boolean;

  private readonly window: BaseWindow;
  private readonly log: (message: string) => void;
  private readonly onChange: () => void;
  private readonly onHidden: (hadFocus: boolean) => void;
  private readonly view: WebContentsView | null = null;

  private loaded = false;
  private enabled = false;
  private windowActive = false;
  private hold = false;
  private dragActive = false;
  private suppressed = false;
  private disposed = false;
  private mounted = false;
  private pendingFocus = false;
  private panes: PaneSnapshot[] = [];
  private occluders: readonly Rect[] = [];
  private current: { paneId: string; visible: boolean } | null = null;
  private candidate: { paneId: string; since: number } | null = null;
  private appliedBounds: Rect | null = null;
  private lastInsideAt = 0;
  private graceUntil = 0;
  private pollTimer: NodeJS.Timeout | null = null;
  private detachTimer: NodeJS.Timeout | null = null;

  constructor(options: FloatingHeaderOptions) {
    this.window = options.window;
    this.log = options.log;
    this.onChange = options.onChange;
    this.onHidden = options.onHidden;

    const devUrl = process.env.TILDE_UI_URL;
    const uiDist = devUrl ? null : resolveUiEntryPath('index.html');
    this.available = Boolean(devUrl || uiDist);
    if (!this.available) {
      this.log('shell UI bundle not found; pane titlebars stay pinned');
      return;
    }

    const view = new WebContentsView({
      webPreferences: {
        partition: SHELL_SESSION_PARTITION,
        preload: options.preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: false,
        backgroundThrottling: false,
      },
    });
    const guarded = view as unknown as GuardedView;
    try {
      guarded.setBackgroundColor?.('#00000000');
      applyWebContentsViewBorderRadius(view, PANE_VIEW_RADIUS);
    } catch {
      // optional on this Electron version
    }
    const wc = view.webContents;
    try {
      wc.setUserAgent(options.userAgent);
    } catch {
      // ignore
    }
    wc.once('did-finish-load', () => {
      this.loaded = true;
      if (!this.disposed) this.onChange();
    });
    const load = devUrl
      ? wc.loadURL(`${devUrl.split('#')[0]}#pane-header`)
      : wc.loadFile(uiDist as string, { hash: 'pane-header' });
    load.catch((error: unknown) => this.log(`floating titlebar load failed: ${String(error)}`));
    this.view = view;
  }

  getView(): WebContentsView | null {
    return this.mounted ? this.view : null;
  }

  getWebContents(): WebContents | null {
    const wc = this.view?.webContents;
    return wc && !wc.isDestroyed() ? wc : null;
  }

  isSender(sender: WebContents): boolean {
    return this.view !== null && sender === this.view.webContents;
  }

  isFocused(): boolean {
    const wc = this.getWebContents();
    try {
      return Boolean(wc && this.mounted && wc.isFocused());
    } catch {
      return false;
    }
  }

  isHeld(): boolean {
    return this.hold;
  }

  isPendingFocus(): boolean {
    return this.pendingFocus;
  }

  requestFocus(): void {
    try {
      if (this.window.isDestroyed() || !this.window.isFocused()) return;
    } catch {
      return;
    }
    this.pendingFocus = true;
  }

  consumePendingFocus(): boolean {
    if (!this.pendingFocus || !this.mounted || !this.current?.visible) return false;
    try {
      if (this.window.isDestroyed() || !this.window.isFocused()) return false;
    } catch {
      return false;
    }
    this.pendingFocus = false;
    return true;
  }

  focus(): void {
    const wc = this.getWebContents();
    if (!wc || !this.mounted) return;
    try {
      if (this.window.isDestroyed() || !this.window.isFocused()) return;
    } catch {
      return;
    }
    this.pendingFocus = false;
    try {
      wc.focus();
    } catch {
      // ignore
    }
  }

  send(snapshot: WorkspaceSnapshot): void {
    const wc = this.getWebContents();
    if (!wc || !this.loaded) return;
    try {
      wc.send(IPC_CHANNELS.shell.stateChanged, snapshot);
    } catch (error) {
      this.log(`floating titlebar state send failed: ${String(error)}`);
    }
  }

  /** Turns auto-hide on or off. Off detaches the titlebar at once. */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled && this.available;
    if (!this.enabled) {
      this.clearDetachTimer();
      this.current = null;
      this.candidate = null;
      this.hold = false;
      this.pendingFocus = false;
      this.unmount();
    }
    this.updatePolling();
  }

  /** Hover only reveals the titlebar while the window is focused. */
  setWindowActive(active: boolean): void {
    this.windowActive = active;
    this.updatePolling();
    if (!active && this.current?.visible && !this.hold && !this.dragActive) {
      this.beginHide();
    }
  }

  /** Keeps the titlebar open, for example while its URL field is being edited. */
  setHold(hold: boolean): void {
    const wasHeld = this.hold;
    this.hold = hold;
    if (hold) {
      this.lastInsideAt = Date.now();
    } else if (wasHeld) {
      this.graceUntil = 0;
    }
  }

  /**
   * Tracks whether a pane drag is active. When a drag starts while this
   * titlebar is mounted, keep the view attached (hiding only its visual
   * appearance) so its pointerdown / pointer capture stream stays intact, then
   * detach cleanly once the drag ends.
   */
  setDragActive(active: boolean): void {
    if (active === this.dragActive) return;
    this.dragActive = active;
    this.candidate = null;
    if (active) {
      this.clearDetachTimer();
      this.pendingFocus = false;
      return;
    }
    if (this.current) {
      this.clearDetachTimer();
      const hadFocus = this.isFocused();
      this.current = null;
      this.unmount();
      this.onHidden(hadFocus);
    }
  }

  /**
   * Reveals the titlebar of a pane without hover, for example for ⌘L. The
   * caller presents the snapshot afterwards. `graceMs` keeps it open until the
   * renderer had time to take the hold.
   */
  reveal(paneId: string, graceMs: number): boolean {
    if (!this.enabled || !this.view || this.dragActive || this.suppressed) return false;
    this.clearDetachTimer();
    this.current = { paneId, visible: true };
    this.candidate = null;
    const now = Date.now();
    this.lastInsideAt = now;
    this.graceUntil = now + graceMs;
    return true;
  }

  /**
   * Places the titlebar view for the panes about to be presented and returns
   * what the renderers need to know about it.
   */
  layout(
    panes: PaneSnapshot[],
    dragActive: boolean,
    occluders: readonly Rect[] = [],
    suppressed = false,
  ): FloatingHeaderSnapshot | null {
    this.panes = panes;
    this.dragActive = dragActive;
    this.occluders = occluders;
    this.suppressed = suppressed;
    const view = this.view;
    const current = this.current;
    if (!view || !this.enabled || !current || (suppressed && !dragActive)) {
      if (suppressed && !dragActive && this.current) {
        this.clearDetachTimer();
        this.current = null;
      }
      this.unmount();
      return null;
    }
    const pane = panes.find((candidate) => candidate.id === current.paneId);
    if (!pane) {
      this.clearDetachTimer();
      this.current = null;
      this.unmount();
      return null;
    }
    const rect = floatingHeaderBoundsFor(pane);
    if (rect.width <= 0 || rect.height <= 0) {
      this.unmount();
      return null;
    }
    const previous = this.appliedBounds;
    if (
      !previous ||
      previous.x !== rect.x ||
      previous.y !== rect.y ||
      previous.width !== rect.width ||
      previous.height !== rect.height
    ) {
      try {
        view.setBounds(rect);
        this.appliedBounds = rect;
      } catch (error) {
        this.log(`floating titlebar setBounds failed: ${String(error)}`);
      }
    }
    if (!this.mounted) {
      try {
        this.window.contentView.addChildView(view);
        this.mounted = true;
      } catch (error) {
        this.log(`floating titlebar mount failed: ${String(error)}`);
      }
    }
    return {
      paneId: pane.id,
      rect,
      visible: current.visible && !dragActive,
      dragging: dragActive,
    };
  }

  /** Moves the titlebar back above page views that were mounted after it. */
  raise(): void {
    if (!this.view || !this.mounted) return;
    try {
      this.window.contentView.addChildView(this.view);
    } catch {
      // ignore
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clearDetachTimer();
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    const wc = this.view?.webContents;
    if (wc && !wc.isDestroyed()) {
      try {
        wc.close();
      } catch {
        // ignore
      }
    }
  }

  // ---------------------------------------------------------------- internals

  private updatePolling(): void {
    const needed = this.enabled && this.windowActive && !this.disposed;
    if (needed && !this.pollTimer) {
      this.pollTimer = setInterval(() => this.tick(), POLL_MS);
      if (typeof this.pollTimer.unref === 'function') this.pollTimer.unref();
    } else if (!needed && this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
      this.candidate = null;
    }
  }

  private cursorInContent(): Point | null {
    try {
      if (this.window.isDestroyed()) return null;
      const cursor = screen.getCursorScreenPoint();
      const bounds = this.window.getContentBounds();
      const x = cursor.x - bounds.x;
      const y = cursor.y - bounds.y;
      if (x < 0 || y < 0 || x >= bounds.width || y >= bounds.height) return null;
      return { x, y };
    } catch {
      return null;
    }
  }

  private isOccluded(point: Point): boolean {
    for (const rect of this.occluders) {
      if (contains(rect, point)) return true;
    }
    return false;
  }

  private tick(): void {
    if (!this.enabled || !this.view || this.disposed) return;
    let windowFocused = false;
    try {
      windowFocused = !this.window.isDestroyed() && this.window.isFocused();
    } catch {
      windowFocused = false;
    }
    if (!this.windowActive || !windowFocused) {
      this.candidate = null;
      if (this.current?.visible && !this.hold && !this.dragActive) {
        this.beginHide();
      }
      return;
    }
    if (this.dragActive || this.suppressed) {
      this.candidate = null;
      return;
    }
    const now = Date.now();
    const cursor = this.cursorInContent();
    const occluded = cursor ? this.isOccluded(cursor) : false;
    const current = this.current;

    if (current) {
      const pane = this.panes.find((candidate) => candidate.id === current.paneId);
      let inside = false;
      if (pane && cursor && !occluded) {
        const rect = floatingHeaderBoundsFor(pane);
        inside = contains(
          {
            x: rect.x - KEEP_MARGIN,
            y: rect.y - KEEP_MARGIN,
            width: rect.width + KEEP_MARGIN * 2,
            height: rect.height + KEEP_MARGIN * 2,
          },
          cursor,
        );
      }
      if (this.hold || this.dragActive || inside || now < this.graceUntil) {
        this.lastInsideAt = now;
        if (!current.visible) {
          this.clearDetachTimer();
          current.visible = true;
          this.onChange();
        }
        return;
      }
      if (current.visible && now - this.lastInsideAt >= HIDE_GRACE_MS) {
        this.beginHide();
      }
      return;
    }

    if (this.dragActive || !cursor || occluded) {
      this.candidate = null;
      return;
    }
    const hit = this.panes.find((pane) => {
      const rect = floatingHeaderBoundsFor(pane);
      return contains(
        { x: rect.x, y: Math.round(pane.rect.y), width: rect.width, height: HOT_ZONE_HEIGHT },
        cursor,
      );
    });
    if (!hit) {
      this.candidate = null;
      return;
    }
    if (!this.candidate || this.candidate.paneId !== hit.id) {
      this.candidate = { paneId: hit.id, since: now };
      return;
    }
    if (now - this.candidate.since >= REVEAL_DWELL_MS) {
      this.candidate = null;
      this.current = { paneId: hit.id, visible: true };
      this.lastInsideAt = now;
      this.onChange();
    }
  }

  private beginHide(): void {
    const current = this.current;
    if (!current || !current.visible) return;
    this.pendingFocus = false;
    current.visible = false;
    this.onChange();
    this.clearDetachTimer();
    this.detachTimer = setTimeout(() => {
      this.detachTimer = null;
      if (this.disposed || !this.current || this.current.visible) return;
      let windowStillFocused = false;
      try {
        windowStillFocused = !this.window.isDestroyed() && this.window.isFocused();
      } catch {
        windowStillFocused = false;
      }
      const hadFocus = windowStillFocused && this.isFocused();
      this.current = null;
      this.unmount();
      this.onChange();
      this.onHidden(hadFocus);
    }, FADE_OUT_MS);
  }

  private clearDetachTimer(): void {
    if (this.detachTimer) {
      clearTimeout(this.detachTimer);
      this.detachTimer = null;
    }
  }

  private unmount(): void {
    if (!this.view || !this.mounted) return;
    try {
      this.window.contentView.removeChildView(this.view);
    } catch {
      // ignore
    }
    this.mounted = false;
  }
}
