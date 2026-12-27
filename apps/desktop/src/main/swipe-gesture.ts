/**
 * Pure two-finger trackpad back/forward swipe recognizer & macOS Spaces helpers.
 *
 * Kept free of Electron imports so every threshold, momentum/cooldown edge case,
 * and macOS full-screen Spaces rule can be deterministically unit-tested in Node.
 */

import type { Rect, SwipeGestureDirection } from '../shared/contract';

export const SWIPE_DEADZONE_PX = 14;
export const SWIPE_COMMIT_THRESHOLD_PX = 110;
export const SWIPE_MAX_PROGRESS = 1.25;
export const SWIPE_IDLE_TIMEOUT_MS = 140;
export const SWIPE_COOLDOWN_MS = 420;
export const SWIPE_HORIZONTAL_DOMINANCE_RATIO = 1.35;
/** Visual viewport scale above which horizontal panning suppresses back/forward swipe navigation. */
export const VISUAL_ZOOM_SWIPE_SUPPRESS_SCALE = 1.01;

/** Returns true when the page is visually pinched in (`visualViewport.scale > 1.01`). */
export function isVisualViewportZoomed(scale: number | undefined): boolean {
  return typeof scale === 'number' && Number.isFinite(scale) && scale > VISUAL_ZOOM_SWIPE_SUPPRESS_SCALE;
}

export interface WheelOverscrollInput {
  deltaX: number;
  deltaY: number;
  canGoBack: boolean;
  canGoForward: boolean;
  /** True when the hovered element (or page) can still scroll horizontally to the left. */
  canScrollLeft: boolean;
  /** True when the hovered element (or page) can still scroll horizontally to the right. */
  canScrollRight: boolean;
  /** Pinch-to-zoom on macOS sets ctrlKey=true; always ignored. */
  ctrlKey?: boolean;
  metaKey?: boolean;
  /** Current `window.visualViewport.scale`; values > 1.01 suppress back/forward swipes. */
  visualViewportScale?: number;
  /** Current `window.visualViewport.offsetLeft` in CSS px; > 1 means viewport can still pan left. */
  visualViewportOffsetLeft?: number;
  now: number;
}

export type SwipeTransition =
  | { action: 'none' }
  | {
      action: 'update';
      direction: SwipeGestureDirection;
      progress: number;
      ready: boolean;
    }
  | {
      action: 'commit';
      direction: SwipeGestureDirection;
    }
  | {
      action: 'cancel';
      direction: SwipeGestureDirection;
    };

/**
 * Stateful per-pane horizontal overscroll gesture recognizer.
 *
 * On macOS natural trackpad scrolling:
 * - Two-finger swipe RIGHT produces negative `deltaX` -> navigate BACK (`'back'`).
 * - Two-finger swipe LEFT produces positive `deltaX` -> navigate FORWARD (`'forward'`).
 */
export class SwipeGestureRecognizer {
  private direction: SwipeGestureDirection | null = null;
  private accumulatedPx = 0;
  private active = false;
  private ready = false;
  private cooldownUntil = 0;
  private touchActive = false;
  private suppressUntilNextTouch = false;

  getState(): {
    active: boolean;
    direction: SwipeGestureDirection | null;
    progress: number;
    ready: boolean;
  } {
    const progress = this.computeProgress();
    return {
      active: this.active,
      direction: this.direction,
      progress,
      ready: this.ready,
    };
  }

  onScrollTouchBegin(): void {
    this.touchActive = true;
    this.suppressUntilNextTouch = false;
  }

  onScrollTouchEnd(now: number): SwipeTransition {
    this.touchActive = false;
    // Ignore macOS trackpad momentum tail emitted after fingers lift.
    this.suppressUntilNextTouch = true;
    return this.finishGesture(now);
  }

  onIdleTimeout(now: number): SwipeTransition {
    if (!this.active && !this.direction) return { action: 'none' };
    return this.finishGesture(now);
  }

  cancel(): SwipeTransition {
    const prevDir = this.direction;
    const wasActive = this.active;
    this.direction = null;
    this.accumulatedPx = 0;
    this.active = false;
    this.ready = false;
    if (wasActive && prevDir) {
      return { action: 'cancel', direction: prevDir };
    }
    return { action: 'none' };
  }

  reset(): void {
    this.direction = null;
    this.accumulatedPx = 0;
    this.active = false;
    this.ready = false;
    this.cooldownUntil = 0;
    this.touchActive = false;
    this.suppressUntilNextTouch = false;
  }

  onWheel(input: WheelOverscrollInput): SwipeTransition {
    if (input.ctrlKey || input.metaKey || isVisualViewportZoomed(input.visualViewportScale)) {
      return this.cancel();
    }
    if (input.now < this.cooldownUntil) {
      return { action: 'none' };
    }
    if (this.suppressUntilNextTouch && !this.touchActive) {
      return { action: 'none' };
    }

    const dx = Number.isFinite(input.deltaX) ? input.deltaX : 0;
    const dy = Number.isFinite(input.deltaY) ? input.deltaY : 0;
    const absX = Math.abs(dx);
    const absY = Math.abs(dy);

    if (absX < 0.5) {
      return { action: 'none' };
    }

    // Require clear horizontal dominance before locking into a swipe.
    if (!this.active && absX <= absY * SWIPE_HORIZONTAL_DOMINANCE_RATIO) {
      if (absY > 4) {
        return this.cancel();
      }
      return { action: 'none' };
    }

    const canScrollLeft =
      input.canScrollLeft ||
      (typeof input.visualViewportOffsetLeft === 'number' &&
        Number.isFinite(input.visualViewportOffsetLeft) &&
        input.visualViewportOffsetLeft > 1);

    // Determine direction when starting a new gesture.
    if (!this.direction) {
      const candidate: SwipeGestureDirection = dx < 0 ? 'back' : 'forward';
      if (candidate === 'back' && (!input.canGoBack || canScrollLeft)) {
        return { action: 'none' };
      }
      if (candidate === 'forward' && (!input.canGoForward || input.canScrollRight)) {
        return { action: 'none' };
      }
      this.direction = candidate;
      this.accumulatedPx = 0;
    } else {
      // If the page actually started scrolling horizontally mid-gesture, abort cleanly.
      if (this.direction === 'back' && canScrollLeft) {
        return this.cancel();
      }
      if (this.direction === 'forward' && input.canScrollRight) {
        return this.cancel();
      }
    }

    // Signed progress: pushing in the active direction increases accumulatedPx,
    // pulling back reduces it (allowing the user to cancel smoothly).
    const signedDelta = this.direction === 'back' ? -dx : dx;
    this.accumulatedPx += signedDelta;

    if (this.accumulatedPx <= 0) {
      return this.cancel();
    }

    if (this.accumulatedPx < SWIPE_DEADZONE_PX) {
      return { action: 'none' };
    }

    this.active = true;
    const progress = this.computeProgress();
    this.ready = progress >= 1;
    return {
      action: 'update',
      direction: this.direction,
      progress,
      ready: this.ready,
    };
  }

  private computeProgress(): number {
    if (this.accumulatedPx <= SWIPE_DEADZONE_PX) return 0;
    const effective = this.accumulatedPx - SWIPE_DEADZONE_PX;
    const span = Math.max(1, SWIPE_COMMIT_THRESHOLD_PX - SWIPE_DEADZONE_PX);
    return Math.min(SWIPE_MAX_PROGRESS, effective / span);
  }

  private finishGesture(now: number): SwipeTransition {
    const dir = this.direction;
    const wasActive = this.active;
    const wasReady = this.ready;
    this.direction = null;
    this.accumulatedPx = 0;
    this.active = false;
    this.ready = false;

    if (!wasActive || !dir) {
      return { action: 'none' };
    }
    if (wasReady) {
      this.cooldownUntil = now + SWIPE_COOLDOWN_MS;
      return { action: 'commit', direction: dir };
    }
    return { action: 'cancel', direction: dir };
  }
}

/** Indicator overlay dimensions (px) pinned to the left or right edge of the active pane. */
export const SWIPE_INDICATOR_WIDTH = 64;
export const SWIPE_INDICATOR_HEIGHT = 88;

/**
 * Computes integer window-content bounds for the GPU-composited edge-chevron
 * overlay pinned vertically centered on the left (`back`) or right (`forward`)
 * edge of `paneContentRect`.
 */
export function swipeIndicatorBoundsFor(
  paneContentRect: Rect,
  direction: SwipeGestureDirection,
): Rect {
  const width = Math.min(SWIPE_INDICATOR_WIDTH, Math.max(0, Math.round(paneContentRect.width)));
  const height = Math.min(SWIPE_INDICATOR_HEIGHT, Math.max(0, Math.round(paneContentRect.height)));
  const x =
    direction === 'back'
      ? Math.round(paneContentRect.x)
      : Math.round(paneContentRect.x + paneContentRect.width - width);
  const y = Math.round(paneContentRect.y + (paneContentRect.height - height) / 2);
  return { x, y, width, height };
}

// ---------------------------------------------------------------------------
// macOS Full-Screen & Spaces auxiliary window helper
// ---------------------------------------------------------------------------

export interface MacSpacesPlan {
  visibleOnAllWorkspaces: boolean;
  visibleOnFullScreen: boolean;
  skipTransformProcessType: boolean;
  alwaysOnTop: boolean;
  alwaysOnTopLevel: 'normal' | 'floating' | 'pop-up-menu';
}

export interface MacSpacesWindowLike {
  isDestroyed(): boolean;
  setVisibleOnAllWorkspaces?(
    visible: boolean,
    options?: { visibleOnFullScreen?: boolean; skipTransformProcessType?: boolean },
  ): void;
  setAlwaysOnTop?(flag: boolean, level?: 'normal' | 'floating' | 'pop-up-menu'): void;
}

/**
 * Computes macOS Spaces behavior for floating child BrowserWindows (drag overlay
 * & extension popups):
 * - While the host window is in a native macOS Full-Screen Space, auxiliary
 *   windows must opt into `visibleOnFullScreen` + floating/pop-up level so
 *   showing them keeps them on the active Full-Screen Space instead of bouncing
 *   the user back to Desktop 1.
 * - While windowed, `visibleOnAllWorkspaces` is disabled so child windows stay
 *   pinned to the parent window's single macOS Space and never bleed across Spaces.
 */
export function planMacSpacesBehavior(
  isFullScreen: boolean,
  role: 'overlay' | 'popup' = 'overlay',
): MacSpacesPlan {
  if (isFullScreen) {
    return {
      visibleOnAllWorkspaces: true,
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
      alwaysOnTop: true,
      alwaysOnTopLevel: role === 'popup' ? 'pop-up-menu' : 'floating',
    };
  }
  return {
    visibleOnAllWorkspaces: false,
    visibleOnFullScreen: false,
    skipTransformProcessType: false,
    alwaysOnTop: false,
    alwaysOnTopLevel: 'normal',
  };
}

export function applyMacSpacesBehavior(
  childWin: MacSpacesWindowLike | null | undefined,
  isFullScreen: boolean,
  role: 'overlay' | 'popup' = 'overlay',
  platform: NodeJS.Platform = process.platform,
): MacSpacesPlan | null {
  if (platform !== 'darwin' || !childWin || childWin.isDestroyed()) return null;
  const plan = planMacSpacesBehavior(isFullScreen, role);
  try {
    childWin.setVisibleOnAllWorkspaces?.(plan.visibleOnAllWorkspaces, {
      visibleOnFullScreen: plan.visibleOnFullScreen,
      skipTransformProcessType: plan.skipTransformProcessType,
    });
  } catch {
    // ignore on platforms/mocks without Spaces API
  }
  try {
    childWin.setAlwaysOnTop?.(plan.alwaysOnTop, plan.alwaysOnTopLevel);
  } catch {
    // ignore
  }
  return plan;
}
