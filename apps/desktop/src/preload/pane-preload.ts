/**
 * Minimal sandboxed preload for live web pane WebContentsViews.
 *
 * Security invariants:
 * - Runs with `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`.
 * - Exposes ZERO globals, Node APIs, or privileged methods to web pages
 *   (does NOT call `contextBridge.exposeInMainWorld`).
 * - Only emits tightly scoped one-way `ipcRenderer.send` telemetry for:
 *   1. `<a>` link drags (`dragstart` / `drag` / `dragend`), staying quiet inside
 *      the page interior while letting main evaluate progressive activation.
 *   2. External URL drags entering the pane's outer edge margin (`dragenter` /
 *      `dragover` when `text/uri-list` or `URL` is present).
 *   3. `⌥`-click (vertical split) and `⌥⇧`-click (floating peek pane) on links,
 *      while leaving normal click, `⌘`-click, middle-click, and `target="_blank"`
 *      completely untouched.
 *
 * Main validates every sender against registered pane WebContents and strictly
 * sanitizes all URLs and coordinates before mutating workspace state.
 */

import { ipcRenderer } from 'electron';

const CH_LINK_DRAG_START = 'tilde:pane-link-drag-start';
const CH_LINK_DRAG_MOVE = 'tilde:pane-link-drag-move';
const CH_LINK_DRAG_END = 'tilde:pane-link-drag-end';
const CH_LINK_DRAG_DROP = 'tilde:pane-link-drag-drop';
const CH_LINK_DRAG_OVERLAY_ACTIVE = 'tilde:pane-link-drag-overlay-active';
const CH_EXTERNAL_DRAG_ENTER = 'tilde:pane-external-drag-enter';
const CH_LINK_CLICK = 'tilde:pane-link-click';
const CH_NAV_STATE = 'tilde:pane-nav-state';
const CH_SCROLL_TOUCH_PHASE = 'tilde:pane-scroll-touch-phase';
const CH_SWIPE_GESTURE = 'tilde:pane-swipe-gesture';
const CH_PANE_POINTER_DOWN = 'tilde:pane-pointer-down';

const EXTERNAL_EDGE_MARGIN = 44;
const MOVE_THROTTLE_MS = 16;
const EXTERNAL_THROTTLE_MS = 32;
const SWIPE_DEADZONE_PX = 14;
const SWIPE_COMMIT_THRESHOLD_PX = 110;
const SWIPE_MAX_PROGRESS = 1.25;
const SWIPE_IDLE_TIMEOUT_MS = 140;
const SWIPE_COOLDOWN_MS = 420;
const SWIPE_HORIZONTAL_DOMINANCE_RATIO = 1.35;

function sanitizeHttpHref(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 8192) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function findAnchor(target: EventTarget | null): HTMLAnchorElement | null {
  if (!target) return null;
  let node: Node | null = target as Node;
  if (node.nodeType !== Node.ELEMENT_NODE) {
    node = node.parentElement;
  }
  if (!(node instanceof Element)) return null;
  const anchor = node.closest('a[href]');
  return anchor instanceof HTMLAnchorElement ? anchor : null;
}

function extractAnchorTitle(anchor: HTMLAnchorElement): string {
  const candidates = [
    anchor.textContent,
    anchor.getAttribute('aria-label'),
    anchor.getAttribute('title'),
  ];
  for (const raw of candidates) {
    if (typeof raw === 'string') {
      const cleaned = raw.replace(/\s+/g, ' ').trim();
      if (cleaned) return cleaned.slice(0, 200);
    }
  }
  return '';
}

function isRangeSelectionOutsideAnchor(anchor: HTMLAnchorElement): boolean {
  const selection = window.getSelection();
  if (!selection || selection.type !== 'Range' || selection.isCollapsed) return false;
  const anchorNode = selection.anchorNode;
  const focusNode = selection.focusNode;
  if (!anchorNode || !focusNode) return false;
  return !anchor.contains(anchorNode) || !anchor.contains(focusNode);
}

function hasUriTransferType(dt: DataTransfer | null): boolean {
  if (!dt || !dt.types) return false;
  for (let i = 0; i < dt.types.length; i += 1) {
    const t = dt.types[i];
    if (t === 'text/uri-list' || t === 'URL' || t === 'text/x-moz-url') {
      return true;
    }
  }
  return false;
}

/**
 * Chooses a macOS-compatible `dropEffect`. Holding Option (⌥) forces macOS's
 * `NSDragOperationCopy` mask, so requesting `'link'` while `altKey` is held
 * would intersect to `NSDragOperationNone` and cause AppKit to cancel the drop.
 */
function resolveLinkDropEffect(
  dt: DataTransfer | null,
  altKey: boolean,
): 'copy' | 'link' | 'move' {
  const allowed = dt?.effectAllowed ?? 'all';
  const unrestricted =
    !allowed || allowed === 'all' || allowed === 'uninitialized' || allowed === 'none';
  const allowsCopy =
    unrestricted ||
    allowed === 'copy' ||
    allowed === 'copyLink' ||
    allowed === 'copyMove';
  const allowsLink =
    unrestricted ||
    allowed === 'link' ||
    allowed === 'copyLink' ||
    allowed === 'linkMove';
  if (altKey && allowsCopy) return 'copy';
  if (allowsLink) return 'link';
  if (allowsCopy) return 'copy';
  return 'move';
}

function isInEdgeMargin(clientX: number, clientY: number): boolean {
  const w = window.innerWidth;
  const h = window.innerHeight;
  if (w <= 0 || h <= 0) return false;
  const margin = Math.min(EXTERNAL_EDGE_MARGIN, Math.floor(Math.min(w, h) / 3));
  return (
    clientX <= margin ||
    clientX >= w - margin ||
    clientY <= margin ||
    clientY >= h - margin
  );
}

/**
 * Inspects `target` and its ancestors up to `document.documentElement` to see
 * whether any horizontal scroll container still has room to scroll in the
 * requested direction. Prevents two-finger back/forward swipe from hijacking
 * wide tables, code blocks, carousels, or canvases.
 */
function canAncestorsScrollHorizontally(target: EventTarget | null, dir: 'left' | 'right'): boolean {
  let node: Element | null =
    target instanceof Element ? target : target instanceof Node ? target.parentElement : null;

  while (node && node !== document.documentElement) {
    const maxScroll = node.scrollWidth - node.clientWidth;
    if (maxScroll > 1) {
      const style = window.getComputedStyle(node);
      const overflowX = style.overflowX;
      if (overflowX === 'auto' || overflowX === 'scroll' || overflowX === 'overlay') {
        if (dir === 'left' && node.scrollLeft > 1) return true;
        if (dir === 'right' && node.scrollLeft < maxScroll - 1) return true;
      }
    }
    node = node.parentElement;
  }

  const root = document.scrollingElement || document.documentElement;
  if (root) {
    const maxRootScroll = root.scrollWidth - root.clientWidth;
    if (maxRootScroll > 1) {
      const rootStyle = window.getComputedStyle(root);
      if (rootStyle.overflowX !== 'hidden' && rootStyle.overflowX !== 'clip') {
        const left = root.scrollLeft || window.scrollX || 0;
        if (dir === 'left' && left > 1) return true;
        if (dir === 'right' && left < maxRootScroll - 1) return true;
      }
    }
  }

  return false;
}

// Keep Tilde's link-drag and option-click listeners strictly scoped to the
// top-level frame so iframe coordinates never collide.
if (window === window.top) {
  let activeLocalLinkDrag = false;
  let overlayActive = false;
  let canceledByEscape = false;
  let lastMoveSentAt = 0;
  let lastExternalSentAt = 0;
  let lastPointerDownSentAt = 0;

// Main notifies mounted panes when Tilde's docking overlay is awake so that if
// macOS AppKit keeps routing a mid-drag NSDraggingSession to a pane view instead
// of the newly shown overlay window, the pane can still accept and commit the drop.
// At rest (overlayActive === false), in-page drag-and-drop is completely untouched.
ipcRenderer.on(CH_LINK_DRAG_OVERLAY_ACTIVE, (_event, active: unknown) => {
  overlayActive = active === true;
});

// 0. Capture-phase pointer/mouse down notification so clicking anywhere inside
// a web pane reliably gives that pane focus in main even when Electron's
// `wc.on('focus')` does not re-fire (e.g. newly opened pages, about:blank,
// non-focusable page regions, or stale Chromium focus state).
const notifyPanePointerDown = (event: Event): void => {
  if (overlayActive) return;
  const now = performance.now();
  if (now - lastPointerDownSentAt < 25) return;
  lastPointerDownSentAt = now;
  const button =
    'button' in event && typeof (event as MouseEvent).button === 'number'
      ? (event as MouseEvent).button
      : 0;
  ipcRenderer.send(CH_PANE_POINTER_DOWN, { button });
};
window.addEventListener('pointerdown', notifyPanePointerDown, true);
window.addEventListener('mousedown', notifyPanePointerDown, true);

// 1. ⌥-click (new vertical split) and ⌥⇧-click (new floating peek pane) on links.
// Preserves normal click, ⌘-click, middle-click, right-click, and target="_blank".
window.addEventListener(
  'click',
  (event: MouseEvent) => {
    if (event.defaultPrevented) return;
    if (event.button !== 0) return;
    if (!event.altKey || event.metaKey || event.ctrlKey) return;

    const anchor = findAnchor(event.target);
    if (!anchor) return;
    const url = sanitizeHttpHref(anchor.href);
    if (!url) return;

    event.preventDefault();
    event.stopPropagation();
    ipcRenderer.send(CH_LINK_CLICK, {
      url,
      title: extractAnchorTitle(anchor),
      mode: event.shiftKey ? 'floating' : 'split',
    });
  },
  true,
);

// 2. Progressive in-app link drag detection (bubble phase so web apps that
// preventDefault on dragstart remain respected).
window.addEventListener(
  'dragstart',
  (event: DragEvent) => {
    if (event.defaultPrevented) return;
    const anchor = findAnchor(event.target);
    if (!anchor) return;
    if (isRangeSelectionOutsideAnchor(anchor)) return;

    const url = sanitizeHttpHref(anchor.href);
    if (!url) return;

    activeLocalLinkDrag = true;
    canceledByEscape = false;
    lastMoveSentAt = 0;
    ipcRenderer.send(CH_LINK_DRAG_START, {
      url,
      title: extractAnchorTitle(anchor),
      clientX: event.clientX,
      clientY: event.clientY,
      screenX: event.screenX,
      screenY: event.screenY,
      altKey: event.altKey,
    });
  },
  false,
);

window.addEventListener(
  'drag',
  (event: DragEvent) => {
    if (!activeLocalLinkDrag) return;
    // Chromium emits a synthetic (0, 0) drag frame immediately before dragend.
    if (event.clientX === 0 && event.clientY === 0 && event.screenX === 0 && event.screenY === 0) {
      return;
    }
    const now = performance.now();
    if (now - lastMoveSentAt < MOVE_THROTTLE_MS) return;
    lastMoveSentAt = now;
    ipcRenderer.send(CH_LINK_DRAG_MOVE, {
      clientX: event.clientX,
      clientY: event.clientY,
      screenX: event.screenX,
      screenY: event.screenY,
      altKey: event.altKey,
      source: 'drag',
    });
  },
  true,
);

window.addEventListener(
  'keydown',
  (event: KeyboardEvent) => {
    if (!activeLocalLinkDrag) return;
    if (event.key === 'Escape') {
      canceledByEscape = true;
      ipcRenderer.send(CH_LINK_DRAG_END, { canceled: true });
    }
  },
  true,
);

window.addEventListener(
  'dragend',
  (event: DragEvent) => {
    if (!activeLocalLinkDrag) return;
    const wasCanceled = canceledByEscape;
    activeLocalLinkDrag = false;
    canceledByEscape = false;
    ipcRenderer.send(CH_LINK_DRAG_END, {
      dropEffect: event.dataTransfer?.dropEffect ?? 'none',
      clientX: event.clientX,
      clientY: event.clientY,
      screenX: event.screenX,
      screenY: event.screenY,
      altKey: event.altKey,
      canceled: wasCanceled,
    });
  },
  true,
);

// Capture-phase fallback drop target ONLY while Tilde's link-drag overlay is awake.
// When the overlay is inactive, this handler returns immediately so web apps'
// in-page drag-and-drop remains completely untouched.
const handleActiveOverlayPaneDrag = (event: DragEvent): void => {
  if (!overlayActive) return;
  if (!activeLocalLinkDrag && !hasUriTransferType(event.dataTransfer)) return;
  event.preventDefault();
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = resolveLinkDropEffect(event.dataTransfer, event.altKey);
  }
  const now = performance.now();
  if (now - lastMoveSentAt < MOVE_THROTTLE_MS) return;
  lastMoveSentAt = now;
  ipcRenderer.send(CH_LINK_DRAG_MOVE, {
    clientX: event.clientX,
    clientY: event.clientY,
    screenX: event.screenX,
    screenY: event.screenY,
    altKey: event.altKey,
    source: 'dragover',
  });
};

const handleActiveOverlayPaneDrop = (event: DragEvent): void => {
  if (!overlayActive) return;
  if (!activeLocalLinkDrag && !hasUriTransferType(event.dataTransfer)) return;
  event.preventDefault();
  event.stopPropagation();
  activeLocalLinkDrag = false;
  canceledByEscape = false;
  const uriList = event.dataTransfer?.getData('text/uri-list') || '';
  const plainText = event.dataTransfer?.getData('text/plain') || '';
  ipcRenderer.send(CH_LINK_DRAG_DROP, {
    uriList,
    plainText,
    clientX: event.clientX,
    clientY: event.clientY,
    screenX: event.screenX,
    screenY: event.screenY,
    altKey: event.altKey,
  });
};

window.addEventListener('dragenter', handleActiveOverlayPaneDrag, true);
window.addEventListener('dragover', handleActiveOverlayPaneDrag, true);
window.addEventListener('drop', handleActiveOverlayPaneDrop, true);

// 3. External URL drags entering the pane's outer edge margin (or with ⌥ held).
const handleExternalDrag = (event: DragEvent): void => {
  if (activeLocalLinkDrag) return;
  if (!hasUriTransferType(event.dataTransfer)) return;
  if (!event.altKey && !isInEdgeMargin(event.clientX, event.clientY)) return;

  event.preventDefault();
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = resolveLinkDropEffect(event.dataTransfer, event.altKey);
  }
  const now = performance.now();
  if (now - lastExternalSentAt < EXTERNAL_THROTTLE_MS) return;
  lastExternalSentAt = now;
  ipcRenderer.send(CH_EXTERNAL_DRAG_ENTER, {
    clientX: event.clientX,
    clientY: event.clientY,
    screenX: event.screenX,
    screenY: event.screenY,
    altKey: event.altKey,
  });
};

window.addEventListener('dragenter', handleExternalDrag, false);
window.addEventListener('dragover', handleExternalDrag, false);

// 4. Two-finger trackpad back/forward overscroll gesture detection (passive wheel).
let navCanGoBack = false;
let navCanGoForward = false;
let swipeDirection: 'back' | 'forward' | null = null;
let swipeAccumulatedPx = 0;
let swipeActive = false;
let swipeReady = false;
let swipeCooldownUntil = 0;
let swipeTouchActive = false;
let swipeSuppressUntilNextTouch = false;
let swipeLastEmitAt = 0;
let swipeIdleTimer: number | null = null;

const clearSwipeIdleTimer = (): void => {
  if (swipeIdleTimer !== null) {
    window.clearTimeout(swipeIdleTimer);
    swipeIdleTimer = null;
  }
};

const cancelSwipe = (): void => {
  clearSwipeIdleTimer();
  const prevDir = swipeDirection;
  const wasActive = swipeActive;
  swipeDirection = null;
  swipeAccumulatedPx = 0;
  swipeActive = false;
  swipeReady = false;
  if (wasActive && prevDir) {
    ipcRenderer.send(CH_SWIPE_GESTURE, {
      phase: 'cancel',
      direction: prevDir,
      progress: 0,
      ready: false,
    });
  }
};

const finishSwipe = (): void => {
  clearSwipeIdleTimer();
  const dir = swipeDirection;
  const wasActive = swipeActive;
  const wasReady = swipeReady;
  swipeDirection = null;
  swipeAccumulatedPx = 0;
  swipeActive = false;
  swipeReady = false;
  if (!wasActive || !dir) return;
  if (wasReady) {
    swipeCooldownUntil = performance.now() + SWIPE_COOLDOWN_MS;
    ipcRenderer.send(CH_SWIPE_GESTURE, {
      phase: 'commit',
      direction: dir,
      progress: 1,
      ready: true,
    });
  } else {
    ipcRenderer.send(CH_SWIPE_GESTURE, {
      phase: 'cancel',
      direction: dir,
      progress: 0,
      ready: false,
    });
  }
};

ipcRenderer.on(CH_NAV_STATE, (_event, raw: unknown) => {
  if (!raw || typeof raw !== 'object') return;
  const record = raw as { canGoBack?: unknown; canGoForward?: unknown };
  navCanGoBack = record.canGoBack === true;
  navCanGoForward = record.canGoForward === true;
});

ipcRenderer.on(CH_SCROLL_TOUCH_PHASE, (_event, phase: unknown) => {
  if (phase === 'begin') {
    swipeTouchActive = true;
    swipeSuppressUntilNextTouch = false;
  } else if (phase === 'end') {
    swipeTouchActive = false;
    swipeSuppressUntilNextTouch = true;
    finishSwipe();
  }
});

window.addEventListener(
  'wheel',
  (event: WheelEvent) => {
    if (event.ctrlKey || event.metaKey) {
      cancelSwipe();
      return;
    }
    const now = performance.now();
    if (now < swipeCooldownUntil) return;
    if (swipeSuppressUntilNextTouch && !swipeTouchActive) return;

    const dx = event.deltaX;
    const dy = event.deltaY;
    const absX = Math.abs(dx);
    const absY = Math.abs(dy);
    if (absX < 0.5) return;

    if (!swipeActive && absX <= absY * SWIPE_HORIZONTAL_DOMINANCE_RATIO) {
      if (absY > 4) cancelSwipe();
      return;
    }

    if (!swipeDirection) {
      const candidate: 'back' | 'forward' = dx < 0 ? 'back' : 'forward';
      if (candidate === 'back') {
        if (!navCanGoBack || canAncestorsScrollHorizontally(event.target, 'left')) return;
      } else {
        if (!navCanGoForward || canAncestorsScrollHorizontally(event.target, 'right')) return;
      }
      swipeDirection = candidate;
      swipeAccumulatedPx = 0;
    } else {
      if (swipeDirection === 'back' && canAncestorsScrollHorizontally(event.target, 'left')) {
        cancelSwipe();
        return;
      }
      if (swipeDirection === 'forward' && canAncestorsScrollHorizontally(event.target, 'right')) {
        cancelSwipe();
        return;
      }
    }

    const signedDelta = swipeDirection === 'back' ? -dx : dx;
    swipeAccumulatedPx += signedDelta;
    if (swipeAccumulatedPx <= 0) {
      cancelSwipe();
      return;
    }

    clearSwipeIdleTimer();
    swipeIdleTimer = window.setTimeout(() => {
      swipeIdleTimer = null;
      finishSwipe();
    }, SWIPE_IDLE_TIMEOUT_MS);

    if (swipeAccumulatedPx < SWIPE_DEADZONE_PX) return;

    swipeActive = true;
    const span = Math.max(1, SWIPE_COMMIT_THRESHOLD_PX - SWIPE_DEADZONE_PX);
    const progress = Math.min(SWIPE_MAX_PROGRESS, (swipeAccumulatedPx - SWIPE_DEADZONE_PX) / span);
    const prevReady = swipeReady;
    swipeReady = progress >= 1;
    if (swipeReady !== prevReady || now - swipeLastEmitAt >= MOVE_THROTTLE_MS) {
      swipeLastEmitAt = now;
      ipcRenderer.send(CH_SWIPE_GESTURE, {
        phase: 'update',
        direction: swipeDirection,
        progress,
        ready: swipeReady,
      });
    }
  },
  { passive: true, capture: true },
);

window.addEventListener('pointerdown', () => {
  if (swipeActive || swipeDirection) cancelSwipe();
}, true);

window.addEventListener('keydown', () => {
  if (swipeActive || swipeDirection) cancelSwipe();
}, true);
}
