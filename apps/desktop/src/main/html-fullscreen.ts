/**
 * Pure HTML5 fullscreen state machine & geometry helpers for Tilde panes.
 *
 * Tracks per-pane HTML5 fullscreen (`Element.requestFullscreen()`) separately
 * from macOS native window fullscreen (`BaseWindow.isFullScreen()`), computes
 * full-bleed `{ x: 0, y: 0, width, height }` takeover geometry with 0 pt corner
 * radius, and reconciles workspace mutations (pane close, tab switch, or
 * webContents destruction) without requiring Electron runtime bindings.
 */

import type { Rect } from '../shared/contract';

export interface HtmlFullScreenState {
  /** Whether the macOS host window itself is in native fullscreen. */
  nativeFullScreen: boolean;
  /** Pane currently occupying full-bleed HTML5 fullscreen, or null. */
  htmlFullScreenPaneId: string | null;
  /** Active tab ID when the pane entered HTML5 fullscreen, or null. */
  htmlFullScreenTabId: string | null;
}

export interface HtmlFullScreenReconcileResult {
  state: HtmlFullScreenState;
  /** Non-null when an active HTML5 fullscreen pane was cleared due to close/tab switch. */
  clearedPaneId: string | null;
  /** True when the caller should also ask Chromium to exit document fullscreen. */
  needsExitHtmlFullScreen: boolean;
}

export interface PanePresentationPlan {
  /** Whether this pane's WebContentsView should remain mounted in `contentView`. */
  mounted: boolean;
  /** Bounds to apply when mounted (or normal tiled/floating bounds otherwise). */
  bounds: Rect;
  /** Corner radius to apply (0 during HTML5 fullscreen takeover; default radius otherwise). */
  borderRadius: number;
}

export function createHtmlFullScreenState(
  initialNativeFullScreen = false,
): HtmlFullScreenState {
  return {
    nativeFullScreen: initialNativeFullScreen,
    htmlFullScreenPaneId: null,
    htmlFullScreenTabId: null,
  };
}

/**
 * Updates macOS native window fullscreen state without clobbering per-pane
 * HTML5 fullscreen tracking.
 */
export function applyNativeFullScreenChange(
  state: HtmlFullScreenState,
  nativeFullScreen: boolean,
): HtmlFullScreenState {
  if (state.nativeFullScreen === nativeFullScreen) return state;
  return {
    ...state,
    nativeFullScreen,
  };
}

/**
 * Transitions per-pane HTML5 fullscreen state when a pane's `WebContents` emits
 * `enter-html-full-screen` or `leave-html-full-screen`.
 *
 * Leaving HTML5 fullscreen re-syncs `nativeFullScreen` from the live host
 * window (`window.isFullScreen()`) so exiting HTML5 fullscreen while the window
 * was already in native macOS fullscreen preserves native fullscreen state.
 */
export function applyPaneHtmlFullScreenChange(
  state: HtmlFullScreenState,
  paneId: string,
  entering: boolean,
  options: {
    activeTabId?: string | null;
    windowNativeFullScreen?: boolean;
  } = {},
): HtmlFullScreenState {
  if (entering) {
    return {
      nativeFullScreen: state.nativeFullScreen,
      htmlFullScreenPaneId: paneId,
      htmlFullScreenTabId:
        options.activeTabId !== undefined ? options.activeTabId : state.htmlFullScreenTabId,
    };
  }

  // Ignore stale leave events from panes that are no longer the active fullscreen pane.
  if (state.htmlFullScreenPaneId !== null && state.htmlFullScreenPaneId !== paneId) {
    return state;
  }

  return {
    nativeFullScreen:
      options.windowNativeFullScreen !== undefined
        ? options.windowNativeFullScreen
        : state.nativeFullScreen,
    htmlFullScreenPaneId: null,
    htmlFullScreenTabId: null,
  };
}

/**
 * Clears HTML5 fullscreen state when the host `BaseWindow` emits
 * `leave-html-full-screen`, re-syncing `nativeFullScreen` from the window.
 */
export function applyWindowHtmlFullScreenLeave(
  state: HtmlFullScreenState,
  windowNativeFullScreen: boolean,
): HtmlFullScreenState {
  return {
    nativeFullScreen: windowNativeFullScreen,
    htmlFullScreenPaneId: null,
    htmlFullScreenTabId: null,
  };
}

/**
 * Reconciles active HTML5 fullscreen against the current workspace snapshot.
 * If the fullscreen pane was closed or hidden by a tab switch, clears the state
 * and signals the caller to exit HTML fullscreen cleanly.
 */
export function reconcileHtmlFullScreenWithWorkspace(
  state: HtmlFullScreenState,
  visiblePaneIds: ReadonlySet<string>,
  activeTabId: string | null,
  windowNativeFullScreen: boolean,
): HtmlFullScreenReconcileResult {
  const paneId = state.htmlFullScreenPaneId;
  if (!paneId) {
    return { state, clearedPaneId: null, needsExitHtmlFullScreen: false };
  }

  const paneStillVisible = visiblePaneIds.has(paneId);
  const tabChanged =
    state.htmlFullScreenTabId !== null &&
    activeTabId !== null &&
    state.htmlFullScreenTabId !== activeTabId;

  if (paneStillVisible && !tabChanged) {
    return { state, clearedPaneId: null, needsExitHtmlFullScreen: false };
  }

  return {
    state: {
      nativeFullScreen: windowNativeFullScreen,
      htmlFullScreenPaneId: null,
      htmlFullScreenTabId: null,
    },
    clearedPaneId: paneId,
    needsExitHtmlFullScreen: true,
  };
}

/** Full-bleed edge-to-edge window content rect for an HTML5 fullscreen pane. */
export function computeFullBleedBounds(windowContentSize: {
  width: number;
  height: number;
}): Rect {
  return {
    x: 0,
    y: 0,
    width: Math.max(0, Math.round(windowContentSize.width)),
    height: Math.max(0, Math.round(windowContentSize.height)),
  };
}

/**
 * Resolves how a pane's `WebContentsView` should be presented (mounted/unmounted,
 * bounds, and corner radius) given the active HTML5 fullscreen state.
 */
export function resolvePanePresentation(options: {
  paneId: string;
  normalBounds: Rect;
  htmlFullScreenPaneId: string | null;
  windowContentSize: { width: number; height: number };
  defaultBorderRadius: number;
}): PanePresentationPlan {
  if (!options.htmlFullScreenPaneId) {
    return {
      mounted: true,
      bounds: { ...options.normalBounds },
      borderRadius: options.defaultBorderRadius,
    };
  }

  if (options.paneId === options.htmlFullScreenPaneId) {
    return {
      mounted: true,
      bounds: computeFullBleedBounds(options.windowContentSize),
      borderRadius: 0,
    };
  }

  return {
    mounted: false,
    bounds: { ...options.normalBounds },
    borderRadius: options.defaultBorderRadius,
  };
}

/** True when all competing shell overlays and chrome must be suppressed. */
export function shouldSuppressChromeForHtmlFullScreen(
  htmlFullScreenPaneId: string | null,
): boolean {
  return htmlFullScreenPaneId !== null;
}

/**
 * True when MainWindow's global keyboard handler is allowed to consume `Esc`.
 * Returns false while HTML5 fullscreen is active so `Esc` always reaches
 * Chromium's fullscreen exit controller untouched.
 */
export function shouldConsumeEscapeInMainWindow(
  htmlFullScreenPaneId: string | null,
): boolean {
  return htmlFullScreenPaneId === null;
}
