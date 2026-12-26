/**
 * Multi-window registry and per-sender IPC router for Tilde.
 *
 * Replaces singleton `activeMainWindow` globals so multiple `MainWindow`
 * (`MainWindowController`) instances coexist cleanly:
 * - Every IPC call resolves its owning window strictly from `event.sender`
 *   (chrome view, floating header, floating chrome, find bar, extensions
 *   manager overlay, command bar, drag overlay, swipe indicator, or web pane).
 * - Focus order is maintained so menu accelerators (`⌘N`, `⇧⌘W`, `⌘T`, etc.)
 *   and cross-window hit-testing (`findWindowAtScreenPoint`) always target the
 *   right window deterministically.
 * - Cross-window tab drags and pane drags coordinate cleanly across windows.
 */

import type { Point, Rect } from '../shared/contract';

/** Structural window interface so `WindowRegistry` stays 100% testable in plain Node. */
export interface RegistrableWindow<TSender = unknown> {
  readonly windowId: number;
  /** Browser profile ID owning this window (defaults to `'default'` when omitted). */
  readonly profileId?: string;
  isDestroyed(): boolean;
  isVisible?(): boolean;
  getWindowBounds(): Rect;
  getContentBounds(): Rect;
  isShellSender(sender: TSender): boolean;
  isOverlaySender(sender: TSender): boolean;
  isCommandBarSender(sender: TSender): boolean;
  isSwipeIndicatorSender(sender: TSender): boolean;
  getPaneIdForSender(sender: TSender): string | null;
}

export interface ActiveTabDragRecord {
  sourceWindowId: number;
  tabId: string;
  startedAt: number;
}

export interface CrossWindowPaneDragRecord {
  sourceWindowId: number;
  draggedPaneId: string;
  targetWindowId: number | null;
  detachedOutside: boolean;
}

/** Minimum distance outside a window's outer frame before a drag detaches into a new window. */
export const WINDOW_DETACH_MARGIN_PX = 24;

/** Default cascade step (x, y) when opening a new window via ⌘N. */
export const NEW_WINDOW_CASCADE_OFFSET_PX = 28;

export function rectContainsPoint(rect: Rect, point: Point, margin = 0): boolean {
  return (
    point.x >= rect.x - margin &&
    point.x <= rect.x + rect.width + margin &&
    point.y >= rect.y - margin &&
    point.y <= rect.y + rect.height + margin
  );
}

/**
 * Returns true when a screen pointer has moved far enough outside `sourceBounds`
 * (by at least `margin` px) to detach a dragged tab or pane into a new window.
 */
export function shouldDetachAtScreenPoint(
  point: Point,
  sourceBounds: Rect,
  margin: number = WINDOW_DETACH_MARGIN_PX,
): boolean {
  return !rectContainsPoint(sourceBounds, point, margin);
}

/**
 * Computes gently cascaded outer bounds for a new window spawned from `baseBounds`,
 * optionally clamped inside `workArea`.
 */
export function computeCascadedWindowBounds(
  baseBounds: Rect | null | undefined,
  workArea?: Rect | null,
  offset: number = NEW_WINDOW_CASCADE_OFFSET_PX,
): Rect {
  const base: Rect = baseBounds ?? { x: 100, y: 80, width: 1440, height: 900 };
  const width = Math.max(800, Math.round(base.width));
  const height = Math.max(540, Math.round(base.height));
  let x = Math.round(base.x + offset);
  let y = Math.round(base.y + offset);

  if (workArea && workArea.width > 0 && workArea.height > 0) {
    const maxX = workArea.x + Math.max(0, workArea.width - width);
    const maxY = workArea.y + Math.max(0, workArea.height - height);
    if (x > maxX) x = Math.round(workArea.x + Math.min(offset, Math.max(0, workArea.width - width)));
    if (y > maxY) y = Math.round(workArea.y + Math.min(offset, Math.max(0, workArea.height - height)));
    x = Math.max(Math.round(workArea.x), Math.min(Math.round(maxX), x));
    y = Math.max(Math.round(workArea.y), Math.min(Math.round(maxY), y));
  }

  return { x, y, width, height };
}

/**
 * Computes bounds for a newly detached window centered horizontally under the
 * drop cursor, keeping the window titlebar aligned with `screenPoint.y`.
 */
export function computeDetachedWindowBounds(
  screenPoint: Point,
  size: { width: number; height: number },
  workArea?: Rect | null,
): Rect {
  const width = Math.max(800, Math.round(size.width));
  const height = Math.max(540, Math.round(size.height));
  let x = Math.round(screenPoint.x - Math.min(240, width * 0.25));
  let y = Math.round(screenPoint.y - 24);

  if (workArea && workArea.width > 0 && workArea.height > 0) {
    const maxX = workArea.x + Math.max(0, workArea.width - width);
    const maxY = workArea.y + Math.max(0, workArea.height - height);
    x = Math.max(Math.round(workArea.x), Math.min(Math.round(maxX), x));
    y = Math.max(Math.round(workArea.y), Math.min(Math.round(maxY), y));
  }

  return { x, y, width, height };
}

export class WindowRegistry<
  TWindow extends RegistrableWindow<TSender> = RegistrableWindow<unknown>,
  TSender = unknown,
> {
  private readonly windows = new Map<number, TWindow>();
  /** Window IDs ordered most-recently-focused first. */
  private focusOrder: number[] = [];
  private activeTabDrag: ActiveTabDragRecord | null = null;
  private activeCrossWindowPaneDrag: CrossWindowPaneDragRecord | null = null;

  register(win: TWindow): void {
    this.windows.set(win.windowId, win);
    this.promoteFocus(win.windowId);
  }

  unregister(windowIdOrWindow: number | TWindow): void {
    const id = typeof windowIdOrWindow === 'number' ? windowIdOrWindow : windowIdOrWindow.windowId;
    this.windows.delete(id);
    this.focusOrder = this.focusOrder.filter((entry) => entry !== id);
    if (this.activeTabDrag?.sourceWindowId === id) {
      this.activeTabDrag = null;
    }
    if (
      this.activeCrossWindowPaneDrag?.sourceWindowId === id ||
      this.activeCrossWindowPaneDrag?.targetWindowId === id
    ) {
      this.activeCrossWindowPaneDrag = null;
    }
  }

  setFocused(windowIdOrWindow: number | TWindow): void {
    const id = typeof windowIdOrWindow === 'number' ? windowIdOrWindow : windowIdOrWindow.windowId;
    if (!this.windows.has(id)) return;
    this.promoteFocus(id);
  }

  getWindowById(windowId: number): TWindow | null {
    const win = this.windows.get(windowId);
    if (!win || win.isDestroyed()) return null;
    return win;
  }

  /** Returns the most recently focused live window, or null when no windows are open. */
  getFocusedWindow(): TWindow | null {
    for (const id of this.focusOrder) {
      const win = this.windows.get(id);
      if (win && !win.isDestroyed()) return win;
    }
    for (const win of this.windows.values()) {
      if (!win.isDestroyed()) return win;
    }
    return null;
  }

  /** Returns all live windows in most-recently-focused-first order. */
  getAllWindows(): TWindow[] {
    const result: TWindow[] = [];
    const seen = new Set<number>();
    for (const id of this.focusOrder) {
      const win = this.windows.get(id);
      if (win && !win.isDestroyed()) {
        result.push(win);
        seen.add(id);
      }
    }
    for (const win of this.windows.values()) {
      if (!seen.has(win.windowId) && !win.isDestroyed()) {
        result.push(win);
      }
    }
    return result;
  }

  /** Returns all live windows owned by `profileId` in most-recently-focused-first order. */
  getWindowsByProfile(profileId: string): TWindow[] {
    return this.getAllWindows().filter((win) => (win.profileId ?? 'default') === profileId);
  }

  /** Returns the most recently focused live window owned by `profileId`, or `null`. */
  getFocusedWindowForProfile(profileId: string): TWindow | null {
    for (const win of this.getAllWindows()) {
      if ((win.profileId ?? 'default') === profileId) {
        return win;
      }
    }
    return null;
  }

  get size(): number {
    let count = 0;
    for (const win of this.windows.values()) {
      if (!win.isDestroyed()) count += 1;
    }
    return count;
  }

  clear(): void {
    this.windows.clear();
    this.focusOrder = [];
    this.activeTabDrag = null;
    this.activeCrossWindowPaneDrag = null;
  }

  // ------------------------------------------------ per-sender IPC resolution

  resolveShellWindow(sender: TSender): TWindow | null {
    for (const win of this.getAllWindows()) {
      if (win.isShellSender(sender)) return win;
    }
    return null;
  }

  resolveOverlayWindow(sender: TSender): TWindow | null {
    for (const win of this.getAllWindows()) {
      if (win.isOverlaySender(sender)) return win;
    }
    return null;
  }

  resolveCommandBarWindow(sender: TSender): TWindow | null {
    for (const win of this.getAllWindows()) {
      if (win.isCommandBarSender(sender)) return win;
    }
    return null;
  }

  resolveSwipeIndicatorWindow(sender: TSender): TWindow | null {
    for (const win of this.getAllWindows()) {
      if (win.isSwipeIndicatorSender(sender)) return win;
    }
    return null;
  }

  resolvePaneForSender(sender: TSender): { window: TWindow; paneId: string } | null {
    for (const win of this.getAllWindows()) {
      const paneId = win.getPaneIdForSender(sender);
      if (paneId) return { window: win, paneId };
    }
    return null;
  }

  // ----------------------------------------- cross-window drag & hit-testing

  /**
   * Finds the topmost live window whose outer bounds contain `screenPoint`,
   * excluding `excludeWindowId` when supplied.
   *
   * When `requiredProfileId` is provided, only returns the topmost window if it
   * belongs to `requiredProfileId` — preventing both cross-profile drops and
   * accidental drop-throughs behind an occluding window from another profile.
   */
  findWindowAtScreenPoint(
    screenPoint: Point,
    excludeWindowId?: number,
    requiredProfileId?: string,
  ): TWindow | null {
    for (const win of this.getAllWindows()) {
      if (excludeWindowId !== undefined && win.windowId === excludeWindowId) continue;
      if (win.isVisible && !win.isVisible()) continue;
      if (rectContainsPoint(win.getWindowBounds(), screenPoint, 0)) {
        if (requiredProfileId !== undefined && (win.profileId ?? 'default') !== requiredProfileId) {
          return null;
        }
        return win;
      }
    }
    return null;
  }

  startTabDrag(sourceWindowId: number, tabId: string): void {
    this.activeTabDrag = { sourceWindowId, tabId, startedAt: Date.now() };
  }

  getActiveTabDrag(): ActiveTabDragRecord | null {
    return this.activeTabDrag ? { ...this.activeTabDrag } : null;
  }

  clearTabDrag(tabId?: string): void {
    if (!this.activeTabDrag) return;
    if (tabId && this.activeTabDrag.tabId !== tabId) return;
    this.activeTabDrag = null;
  }

  setCrossWindowPaneDrag(record: CrossWindowPaneDragRecord | null): void {
    this.activeCrossWindowPaneDrag = record ? { ...record } : null;
  }

  getCrossWindowPaneDrag(): CrossWindowPaneDragRecord | null {
    return this.activeCrossWindowPaneDrag ? { ...this.activeCrossWindowPaneDrag } : null;
  }

  private promoteFocus(windowId: number): void {
    this.focusOrder = [windowId, ...this.focusOrder.filter((entry) => entry !== windowId)];
  }
}
