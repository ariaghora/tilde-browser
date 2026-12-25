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

const EXTERNAL_EDGE_MARGIN = 44;
const MOVE_THROTTLE_MS = 16;
const EXTERNAL_THROTTLE_MS = 32;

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

// Pane views enable `nodeIntegrationInSubFrames` so the session-level browser
// identity preload aligns subframes too. Keep Tilde's link-drag and option-click
// listeners strictly scoped to the top-level frame so iframe coordinates never collide.
if (window === window.top) {
  let activeLocalLinkDrag = false;
  let overlayActive = false;
  let canceledByEscape = false;
  let lastMoveSentAt = 0;
  let lastExternalSentAt = 0;

// Main notifies mounted panes when Tilde's docking overlay is awake so that if
// macOS AppKit keeps routing a mid-drag NSDraggingSession to a pane view instead
// of the newly shown overlay window, the pane can still accept and commit the drop.
// At rest (overlayActive === false), in-page drag-and-drop is completely untouched.
ipcRenderer.on(CH_LINK_DRAG_OVERLAY_ACTIVE, (_event, active: unknown) => {
  overlayActive = active === true;
});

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
}
