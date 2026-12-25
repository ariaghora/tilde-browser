/**
 * Transparent drag & docking overlay child window.
 *
 * The overlay is a frameless, transparent, non-focusable child window attached
 * to the main BaseWindow above all mounted pane WebContentsViews. At rest it
 * stays hidden and click-through (`setIgnoreMouseEvents(true, { forward: false })`).
 * While a pane drag is active, live pane WebContentsViews stay mounted and
 * visible underneath while this overlay disables click-through
 * (`setIgnoreMouseEvents(false)`) to act as an input shield above them,
 * render translucent drop previews, and forward fallback pointer/keyboard
 * events cleanly back to main.
 */

import { BrowserWindow } from 'electron';
import type { BaseWindow, WebContents } from 'electron';
import { IPC_CHANNELS, type DragOverlaySnapshot } from '../shared/contract';
import { SHELL_SESSION_PARTITION } from './extensions';
import { resolveUiEntryPath } from './paths';
import {
  attachRendererDiagnostics,
  createRendererDiagnostics,
  type RendererDiagnostics,
} from './renderer-diagnostics';
import { applyMacSpacesBehavior } from './swipe-gesture';

export const OVERLAY_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: transparent; overflow: hidden; }
  * { box-sizing: border-box; }
  #root { position: fixed; inset: 0; pointer-events: none; background: transparent; font-family: -apple-system, BlinkMacSystemFont, "Inter", "Helvetica Neue", sans-serif; color: #ededf0; user-select: none; }
  #root.is-active { background: rgba(8, 9, 11, 0.24); pointer-events: auto; cursor: grabbing; }
  #root > * { pointer-events: none; }
  .source-slot { position: absolute; border-radius: 12px; border: 1px dashed rgba(255, 255, 255, 0.34); background: rgba(8, 9, 11, 0.38); box-shadow: 0 0 0 1px rgba(8, 9, 11, 0.28); }
  .ghost { position: absolute; display: flex; align-items: center; gap: 8px; height: 32px; padding: 0 12px; border-radius: 8px; background: rgba(28, 29, 33, 0.92); border: 1px solid rgba(122, 162, 255, 0.75); box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45); font-size: 12px; font-weight: 500; white-space: nowrap; }
  .ghost .dot { width: 8px; height: 8px; border-radius: 50%; background: #7aa2ff; flex: none; }
  .ghost .reflow { color: #a0a2ab; font-weight: 400; margin-left: 4px; }
  .link-pill { position: absolute; display: flex; align-items: center; gap: 8px; max-width: 320px; height: 32px; padding: 0 10px 0 12px; border-radius: 999px; background: rgba(24, 26, 32, 0.88); border: 1px solid rgba(255, 255, 255, 0.24); box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22), 0 12px 32px rgba(0, 0, 0, 0.48); backdrop-filter: blur(20px) saturate(1.6); font-size: 12px; font-weight: 500; white-space: nowrap; }
  .link-pill .title { overflow: hidden; text-overflow: ellipsis; max-width: 180px; }
  .link-pill .badge { padding: 2px 8px; border-radius: 999px; background: rgba(122, 162, 255, 0.24); border: 1px solid rgba(122, 162, 255, 0.55); color: #dce7ff; font-size: 11px; font-weight: 600; flex: none; }
  .preview { position: absolute; border-radius: 12px; border: 1.5px solid #7aa2ff; background: rgba(122, 162, 255, 0.2); box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.14), 0 0 24px rgba(122, 162, 255, 0.28), 0 2px 12px rgba(0, 0, 0, 0.24); }
  .remainder { position: absolute; border-radius: 12px; border: 1px dashed rgba(255, 255, 255, 0.32); background: rgba(8, 9, 11, 0.36); box-shadow: 0 0 0 1px rgba(8, 9, 11, 0.28); }
  .label { position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); padding: 4px 10px; border-radius: 8px; background: rgba(10, 16, 32, 0.9); border: 1px solid rgba(122, 162, 255, 0.55); font-size: 11px; font-weight: 600; color: #ededf0; white-space: nowrap; box-shadow: 0 2px 12px rgba(0, 0, 0, 0.45); }
  .edge-hint { position: absolute; border-radius: 8px; background: rgba(22, 23, 27, 0.88); border: 1px solid rgba(255, 255, 255, 0.24); }
  .edge-hint.active { background: rgba(122, 162, 255, 0.28); border-color: #7aa2ff; }
  .hints { position: absolute; left: 50%; bottom: 64px; transform: translateX(-50%); display: none; align-items: center; gap: 10px; height: 34px; padding: 0 14px; border-radius: 12px; background: rgba(22, 23, 27, 0.92); border: 1px solid rgba(255, 255, 255, 0.22); box-shadow: 0 16px 40px rgba(0, 0, 0, 0.55); font-size: 11px; color: #ededf0; white-space: nowrap; }
  .hints.is-shift .key-shift { background: #7aa2ff; color: #0a1020; }
  .hints.is-alt .key-alt { background: #7aa2ff; color: #0a1020; }
  .key { display: inline-flex; align-items: center; justify-content: center; min-width: 20px; height: 20px; padding: 0 5px; border-radius: 4px; background: #24262c; font-family: ui-monospace, Menlo, monospace; font-size: 11px; margin-right: 4px; }
</style>
</head>
<body>
<div id="root">
  <div id="hints"></div>
  <div id="source" class="source-slot" style="display:none"></div>
  <div id="remainder" class="remainder" style="display:none"></div>
  <div id="preview" class="preview" style="display:none"><div id="label" class="label"></div></div>
  <div id="ghost" class="ghost" style="display:none"><span class="dot"></span><span id="ghost-title"></span><span id="ghost-reflow" class="reflow"></span></div>
  <div id="link-pill" class="link-pill" style="display:none"><span id="link-pill-title" class="title"></span><span id="link-pill-badge" class="badge"></span></div>
  <div id="modifier-hints" class="hints"><span class="key key-shift">⇧</span>Swap · <span class="key key-alt">⌥</span>Float · <span class="key">esc</span>Cancel</div>
</div>
<script>
  var root = document.getElementById('root');
  var source = document.getElementById('source');
  var ghost = document.getElementById('ghost');
  var ghostTitle = document.getElementById('ghost-title');
  var ghostReflow = document.getElementById('ghost-reflow');
  var linkPill = document.getElementById('link-pill');
  var linkPillTitle = document.getElementById('link-pill-title');
  var linkPillBadge = document.getElementById('link-pill-badge');
  var preview = document.getElementById('preview');
  var remainder = document.getElementById('remainder');
  var label = document.getElementById('label');
  var hints = document.getElementById('hints');
  var modifierHints = document.getElementById('modifier-hints');
  var currentState = null;
  var finished = false;
  var dragLeaveTimer = null;

  function clearDragLeaveTimer() {
    if (dragLeaveTimer !== null) {
      clearTimeout(dragLeaveTimer);
      dragLeaveTimer = null;
    }
  }

  function resolveLinkDropEffect(dt, altKey) {
    var allowed = dt && dt.effectAllowed ? dt.effectAllowed : 'all';
    var unrestricted = !allowed || allowed === 'all' || allowed === 'uninitialized' || allowed === 'none';
    var allowsCopy = unrestricted || allowed === 'copy' || allowed === 'copyLink' || allowed === 'copyMove';
    var allowsLink = unrestricted || allowed === 'link' || allowed === 'copyLink' || allowed === 'linkMove';
    if (altKey && allowsCopy) return 'copy';
    if (allowsLink) return 'link';
    if (allowsCopy) return 'copy';
    return 'move';
  }

  function rectStyle(el, r) {
    el.style.left = r.x + 'px';
    el.style.top = r.y + 'px';
    el.style.width = Math.max(0, r.width) + 'px';
    el.style.height = Math.max(0, r.height) + 'px';
  }

  function clearHints() {
    while (hints.firstChild) hints.removeChild(hints.firstChild);
  }

  function actionBadgeFor(drop) {
    if (!drop) return '';
    switch (drop.kind) {
      case 'pane-left': case 'edge-left': return 'Split left';
      case 'pane-right': case 'edge-right': return 'Split right';
      case 'pane-top': case 'edge-top': return 'Split top';
      case 'pane-bottom': case 'edge-bottom': return 'Split bottom';
      case 'pane-navigate': return 'Open here';
      case 'float-detach': return 'Float pane';
      case 'tab-bar': return 'New tab';
      case 'window-detach': return 'New window';
      default: return drop.label || '';
    }
  }

  function render(state) {
    var wasActive = Boolean(currentState && currentState.active);
    var isActive = Boolean(state && state.active);
    var prevKey = currentState ? (currentState.dragKind || 'pane') + ':' + (currentState.draggedPaneId || '') + ':' + (currentState.draggedUrl || '') : '';
    var nextKey = state ? (state.dragKind || 'pane') + ':' + (state.draggedPaneId || '') + ':' + (state.draggedUrl || '') : '';
    if (isActive && (!wasActive || prevKey !== nextKey)) {
      finished = false;
    }
    currentState = state;
    clearHints();
    if (!isActive) {
      clearDragLeaveTimer();
      root.className = '';
      source.style.display = 'none';
      ghost.style.display = 'none';
      linkPill.style.display = 'none';
      preview.style.display = 'none';
      remainder.style.display = 'none';
      modifierHints.style.display = 'none';
      return;
    }
    var isLink = state.dragKind === 'link';
    root.className = 'is-active';
    if (!isLink && state.sourceRect && state.sourceRect.width > 0) {
      source.style.display = 'block';
      rectStyle(source, state.sourceRect);
    } else {
      source.style.display = 'none';
    }

    (state.targets || []).forEach(function (target) {
      if (target.kind.indexOf('edge-') !== 0) return;
      var hint = document.createElement('div');
      hint.className = 'edge-hint' + (target.active ? ' active' : '');
      rectStyle(hint, target.rect);
      hints.appendChild(hint);
    });

    var drop = state.activeDrop;
    if (drop) {
      preview.style.display = 'block';
      rectStyle(preview, drop.previewRect);
      label.textContent = drop.label || '';
      if (drop.remainderRect) {
        remainder.style.display = 'block';
        rectStyle(remainder, drop.remainderRect);
      } else {
        remainder.style.display = 'none';
      }
    } else {
      preview.style.display = 'none';
      remainder.style.display = 'none';
    }

    if (isLink) {
      ghost.style.display = 'none';
      linkPill.style.display = 'flex';
      linkPillTitle.textContent = state.draggedTitle || 'Link';
      var badge = actionBadgeFor(drop);
      linkPillBadge.textContent = badge;
      linkPillBadge.style.display = badge ? 'inline-flex' : 'none';
      var pw = linkPill.offsetWidth || 180;
      var ph = linkPill.offsetHeight || 32;
      var px = Math.min(window.innerWidth - pw - 8, Math.max(8, state.pointer.x + 18));
      var py = Math.min(window.innerHeight - ph - 8, Math.max(8, state.pointer.y + 18));
      linkPill.style.left = px + 'px';
      linkPill.style.top = py + 'px';
      modifierHints.innerHTML = '<span class="key key-alt">⌥</span>Float · <span class="key">esc</span>Cancel';
    } else {
      linkPill.style.display = 'none';
      ghost.style.display = 'flex';
      ghostTitle.textContent = state.draggedTitle || 'Pane';
      ghostReflow.textContent = state.sourceReflowLabel || '';
      var gw = ghost.offsetWidth || 160;
      var gh = ghost.offsetHeight || 32;
      var gx = Math.min(window.innerWidth - gw - 8, Math.max(8, state.pointer.x + 18));
      var gy = Math.min(window.innerHeight - gh - 8, Math.max(8, state.pointer.y + 18));
      ghost.style.left = gx + 'px';
      ghost.style.top = gy + 'px';
      modifierHints.innerHTML = '<span class="key key-shift">⇧</span>Swap · <span class="key key-alt">⌥</span>Float · <span class="key">esc</span>Cancel';
    }
    modifierHints.style.display = 'flex';
    modifierHints.className = 'hints' + (state.shiftPressed ? ' is-shift' : '') + (state.altPressed ? ' is-alt' : '');
  }

  window.addEventListener('pointermove', function (e) {
    if (!currentState || !currentState.active || currentState.dragKind === 'link' || finished || !window.tildeOverlay) return;
    window.tildeOverlay.updatePaneDrag(e.clientX, e.clientY, e.shiftKey, e.altKey).catch(function () {});
  });
  window.addEventListener('pointerup', function () {
    if (!currentState || !currentState.active || currentState.dragKind === 'link' || finished || !window.tildeOverlay) return;
    finished = true;
    window.tildeOverlay.endPaneDrag(true).catch(function () {});
  });
  window.addEventListener('pointercancel', function () {
    if (!currentState || !currentState.active || finished || !window.tildeOverlay) return;
    finished = true;
    if (currentState.dragKind === 'link') {
      window.tildeOverlay.endLinkDrag(false).catch(function () {});
    } else {
      window.tildeOverlay.endPaneDrag(false).catch(function () {});
    }
  });
  window.addEventListener('dragenter', function (e) {
    if (!currentState || !currentState.active || currentState.dragKind !== 'link' || finished || !window.tildeOverlay) return;
    clearDragLeaveTimer();
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = resolveLinkDropEffect(e.dataTransfer, e.altKey);
    window.tildeOverlay.updateLinkDrag(e.clientX, e.clientY, e.altKey).catch(function () {});
  });
  window.addEventListener('dragover', function (e) {
    if (!currentState || !currentState.active || currentState.dragKind !== 'link' || finished || !window.tildeOverlay) return;
    clearDragLeaveTimer();
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = resolveLinkDropEffect(e.dataTransfer, e.altKey);
    window.tildeOverlay.updateLinkDrag(e.clientX, e.clientY, e.altKey).catch(function () {});
  });
  window.addEventListener('dragleave', function (e) {
    if (!currentState || !currentState.active || currentState.dragKind !== 'link' || finished || !window.tildeOverlay) return;
    var outsideViewport = e.clientX <= 0 || e.clientY <= 0 || e.clientX >= window.innerWidth || e.clientY >= window.innerHeight;
    if (outsideViewport) {
      clearDragLeaveTimer();
      finished = true;
      window.tildeOverlay.endLinkDrag(false).catch(function () {});
    } else if (e.relatedTarget === null) {
      clearDragLeaveTimer();
      dragLeaveTimer = setTimeout(function () {
        dragLeaveTimer = null;
        if (!currentState || !currentState.active || currentState.dragKind !== 'link' || finished || !window.tildeOverlay) return;
        finished = true;
        window.tildeOverlay.endLinkDrag(false).catch(function () {});
      }, 80);
    }
  });
  window.addEventListener('drop', function (e) {
    if (!currentState || !currentState.active || currentState.dragKind !== 'link' || finished || !window.tildeOverlay) return;
    clearDragLeaveTimer();
    e.preventDefault();
    finished = true;
    var uriList = e.dataTransfer ? e.dataTransfer.getData('text/uri-list') : '';
    var plainText = e.dataTransfer ? e.dataTransfer.getData('text/plain') : '';
    window.tildeOverlay.endLinkDrag(true, {
      uriList: uriList,
      plainText: plainText,
      pointerX: e.clientX,
      pointerY: e.clientY,
      altPressed: e.altKey || Boolean(currentState.altPressed)
    }).catch(function () {});
  });
  window.addEventListener('keydown', function (e) {
    if (!currentState || !currentState.active || finished || !window.tildeOverlay) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      finished = true;
      if (currentState.dragKind === 'link') {
        window.tildeOverlay.endLinkDrag(false).catch(function () {});
      } else {
        window.tildeOverlay.endPaneDrag(false).catch(function () {});
      }
    } else if (e.key === 'Shift' || e.key === 'Alt') {
      if (currentState.dragKind === 'link') {
        window.tildeOverlay.updateLinkDrag(currentState.pointer.x, currentState.pointer.y, e.altKey).catch(function () {});
      } else {
        window.tildeOverlay.updatePaneDrag(currentState.pointer.x, currentState.pointer.y, e.shiftKey, e.altKey).catch(function () {});
      }
    }
  }, true);
  window.addEventListener('keyup', function (e) {
    if (!currentState || !currentState.active || finished || !window.tildeOverlay) return;
    if (e.key === 'Shift' || e.key === 'Alt') {
      if (currentState.dragKind === 'link') {
        window.tildeOverlay.updateLinkDrag(currentState.pointer.x, currentState.pointer.y, e.altKey).catch(function () {});
      } else {
        window.tildeOverlay.updatePaneDrag(currentState.pointer.x, currentState.pointer.y, e.shiftKey, e.altKey).catch(function () {});
      }
    }
  }, true);
  window.addEventListener('contextmenu', function (e) {
    if (currentState && currentState.active) e.preventDefault();
  });

  render(null);

  if (window.tildeOverlay) {
    window.tildeOverlay.getDragState().then(render).catch(function () {});
    window.tildeOverlay.onDragStateChange(render);
  }
</script>
</body>
</html>`;

export class OverlayWindowController {
  private readonly mainWindow: BaseWindow;
  private readonly preloadPath: string;
  private readonly log: (message: string) => void;
  private readonly onWebContentsCreated?: (webContents: WebContents) => void;

  private overlayWindow: BrowserWindow | null = null;
  readonly diagnostics: RendererDiagnostics = createRendererDiagnostics();
  private readyPromise: Promise<void> | null = null;
  private loaded = false;
  private pendingState: DragOverlaySnapshot | null = null;
  private clickThrough = true;
  private destroyed = false;
  private hostFullScreen = false;
  private appliedSpaceFullScreen = false;

  constructor(
    mainWindow: BaseWindow,
    preloadPath: string,
    log?: (message: string) => void,
    onWebContentsCreated?: (webContents: WebContents) => void,
  ) {
    this.mainWindow = mainWindow;
    this.preloadPath = preloadPath;
    this.log = log ?? ((message) => console.log(`[tilde:overlay] ${message}`));
    this.onWebContentsCreated = onWebContentsCreated;
  }

  getWindow(): BrowserWindow | null {
    return this.overlayWindow && !this.overlayWindow.isDestroyed() ? this.overlayWindow : null;
  }

  getState(): DragOverlaySnapshot | null {
    return this.pendingState;
  }

  isLoaded(): boolean {
    return this.loaded;
  }

  isClickThrough(): boolean {
    return this.clickThrough;
  }

  ensureWindow(): BrowserWindow {
    const existing = this.overlayWindow;
    if (existing && !existing.isDestroyed()) return existing;
    if (this.destroyed) {
      throw new Error('Overlay window controller has been destroyed');
    }

    const win = new BrowserWindow({
      parent: this.mainWindow,
      frame: false,
      transparent: true,
      hasShadow: false,
      focusable: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      show: false,
      backgroundColor: '#00000000',
      roundedCorners: false,
      webPreferences: {
        partition: SHELL_SESSION_PARTITION,
        preload: this.preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    attachRendererDiagnostics(win.webContents, 'overlay', this.diagnostics);
    this.onWebContentsCreated?.(win.webContents);

    // Click-through at rest; disabled while a drag is active so the overlay
    // shields underlying mounted pane WebContentsViews from hover/pointer hit-testing.
    this.setClickThrough(win, true);
    this.syncWindowSpaceBehaviorIfNeeded(win, this.isHostFullScreen());

    this.syncBoundsTo(win);

    this.readyPromise = new Promise<void>((resolve) => {
      let resolved = false;
      const done = (): void => {
        if (resolved) return;
        resolved = true;
        resolve();
      };
      const timer = setTimeout(done, 5000);
      if (typeof timer.unref === 'function') timer.unref();
      win.webContents.once('did-finish-load', () => {
        clearTimeout(timer);
        this.loaded = true;
        done();
        this.push(this.pendingState);
      });
      win.webContents.once('did-fail-load', () => {
        clearTimeout(timer);
        done();
      });
    });

    win.on('closed', () => {
      if (this.overlayWindow === win) {
        this.overlayWindow = null;
        this.loaded = false;
        this.readyPromise = null;
      }
    });

    this.overlayWindow = win;
    const devUrl = process.env.TILDE_UI_URL?.trim();
    let devOverlayUrl: string | null = null;
    if (devUrl) {
      try {
        devOverlayUrl = new URL('overlay.html', devUrl.endsWith('/') ? devUrl : `${devUrl}/`).toString();
      } catch {
        devOverlayUrl = null;
      }
    }
    const builtOverlay = devOverlayUrl ? null : resolveUiEntryPath('overlay.html');
    const loadPromise = devOverlayUrl
      ? win.loadURL(devOverlayUrl)
      : builtOverlay
        ? win.loadFile(builtOverlay)
        : win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(OVERLAY_HTML)}`);
    if (devOverlayUrl) {
      this.log(`loading overlay UI from dev URL: ${devOverlayUrl}`);
    } else if (builtOverlay) {
      this.log(`loading built overlay UI: ${builtOverlay}`);
    }
    if (loadPromise && typeof loadPromise.catch === 'function') {
      loadPromise.catch((error: unknown) => {
        this.log(`overlay load failed: ${String(error)}`);
      });
    }
    return win;
  }

  /** Resolves once the overlay document (and overlay preload) finished loading. */
  waitForReady(): Promise<void> {
    if (!this.overlayWindow || this.overlayWindow.isDestroyed()) {
      this.ensureWindow();
    }
    return this.readyPromise ?? Promise.resolve();
  }

  update(state: DragOverlaySnapshot | null): void {
    if (this.destroyed) return;
    if (!state || !state.active) {
      this.hide();
      return;
    }
    const win = this.ensureWindow();
    this.pendingState = state;
    this.setClickThrough(win, false);
    this.syncWindowSpaceBehaviorIfNeeded(win, this.isHostFullScreen());
    if (!win.isVisible()) {
      this.syncBoundsTo(win);
      try {
        win.showInactive();
        (win as unknown as { moveTop?: () => void }).moveTop?.();
      } catch (error) {
        this.log(`showInactive failed: ${String(error)}`);
      }
    }
    this.push(state);
  }

  hide(): void {
    const win = this.overlayWindow;
    this.pendingState = null;
    if (win && !win.isDestroyed()) {
      this.setClickThrough(win, true);
      try {
        if (win.isVisible()) win.hide();
      } catch (error) {
        this.log(`hide failed: ${String(error)}`);
      }
    }
    this.sendToOverlay(null);
  }

  /** Keep the overlay 1:1 with the parent window content bounds while it is shown. */
  syncBounds(): void {
    const win = this.overlayWindow;
    // A hidden overlay is synced right before it is shown, not on every
    // frame of a window resize or move.
    if (!win || win.isDestroyed() || !win.isVisible()) return;
    this.syncBoundsTo(win);
  }

  /** Keeps the overlay window on the parent window's active macOS Space (including full-screen Spaces). */
  syncSpaceBehavior(isFullScreen: boolean): void {
    this.hostFullScreen = isFullScreen;
    const win = this.overlayWindow;
    if (win && !win.isDestroyed()) {
      this.syncWindowSpaceBehaviorIfNeeded(win, isFullScreen);
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.pendingState = null;
    this.clickThrough = true;
    const win = this.overlayWindow;
    this.overlayWindow = null;
    this.loaded = false;
    this.readyPromise = null;
    if (win && !win.isDestroyed()) {
      try {
        win.destroy();
      } catch {
        // ignore
      }
    }
  }

  // ---------------------------------------------------------------- internals

  private isHostFullScreen(): boolean {
    try {
      return this.hostFullScreen || this.mainWindow.isFullScreen();
    } catch {
      return this.hostFullScreen;
    }
  }

  private syncWindowSpaceBehaviorIfNeeded(win: BrowserWindow, isFullScreen: boolean): void {
    // Only mutate NSWindow collectionBehavior / level when entering full-screen
    // or restoring after exiting full-screen; avoid redundant AppKit calls in normal windowed mode.
    if (!isFullScreen && !this.appliedSpaceFullScreen) return;
    applyMacSpacesBehavior(win, isFullScreen, 'overlay');
    this.appliedSpaceFullScreen = isFullScreen;
  }

  private setClickThrough(win: BrowserWindow, clickThrough: boolean): void {
    if (win.isDestroyed()) return;
    this.clickThrough = clickThrough;
    try {
      if (clickThrough) {
        win.setIgnoreMouseEvents(true, { forward: false });
      } else {
        win.setIgnoreMouseEvents(false);
      }
    } catch (error) {
      this.log(`setIgnoreMouseEvents(${String(clickThrough)}) failed: ${String(error)}`);
    }
  }

  private syncBoundsTo(win: BrowserWindow): void {
    if (win.isDestroyed()) return;
    try {
      const bounds = this.mainWindow.getContentBounds();
      win.setBounds({ x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height });
    } catch (error) {
      this.log(`sync bounds failed: ${String(error)}`);
    }
  }

  private push(state: DragOverlaySnapshot | null): void {
    this.sendToOverlay(state);
  }

  private sendToOverlay(state: DragOverlaySnapshot | null): void {
    const win = this.overlayWindow;
    if (!win || win.isDestroyed() || win.webContents.isDestroyed() || !this.loaded) return;
    try {
      win.webContents.send(IPC_CHANNELS.overlay.dragStateChanged, state);
    } catch (error) {
      this.log(`overlay IPC send failed: ${String(error)}`);
    }
  }
}
