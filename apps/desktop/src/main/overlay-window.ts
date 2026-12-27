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
import { IPC_CHANNELS, type DragOverlaySnapshot, type ResolvedTheme } from '../shared/contract';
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
  #root { position: fixed; inset: 0; pointer-events: none; background: transparent; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", sans-serif; color: #ededf0; user-select: none; -webkit-font-smoothing: antialiased; }
  #root.is-active { background: rgba(8, 9, 11, 0.24); pointer-events: auto; cursor: grabbing; }
  #root > * { pointer-events: none; }
  .source-slot { position: absolute; border-radius: 12px; border: 1px dashed rgba(255, 255, 255, 0.24); background: rgba(8, 9, 11, 0.38); }
  .ghost { position: absolute; display: flex; align-items: center; gap: 8px; height: 32px; padding: 0 12px; border-radius: 10px; background: rgba(28, 29, 33, 0.96); box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.12), 0 10px 28px rgba(0, 0, 0, 0.46), 0 1px 3px rgba(0, 0, 0, 0.34); -webkit-backdrop-filter: blur(24px) saturate(1.3); backdrop-filter: blur(24px) saturate(1.3); color: #ededf0; font-size: 12px; font-weight: 500; white-space: nowrap; }
  .ghost .title { overflow: hidden; text-overflow: ellipsis; max-width: 240px; }
  .link-pill { position: absolute; display: flex; align-items: center; gap: 8px; max-width: 320px; height: 32px; padding: 0 10px 0 12px; border-radius: 999px; background: rgba(28, 29, 33, 0.96); box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.12), 0 10px 28px rgba(0, 0, 0, 0.46), 0 1px 3px rgba(0, 0, 0, 0.34); -webkit-backdrop-filter: blur(24px) saturate(1.3); backdrop-filter: blur(24px) saturate(1.3); color: #ededf0; font-size: 12px; font-weight: 500; white-space: nowrap; }
  .link-pill .title { overflow: hidden; text-overflow: ellipsis; max-width: 180px; }
  .link-pill .badge { padding: 2px 8px; border-radius: 999px; background: #0a84ff; color: #ffffff; font-size: 11px; font-weight: 500; flex: none; }
  .preview { position: absolute; border-radius: 12px; background: rgba(10, 132, 255, 0.18); box-shadow: inset 0 0 0 1.5px #0a84ff, 0 0 0 2px rgba(10, 132, 255, 0.40); }
  .remainder { position: absolute; border-radius: 12px; border: 1px dashed rgba(255, 255, 255, 0.24); background: rgba(8, 9, 11, 0.36); }
  .label { position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); padding: 5px 10px; border-radius: 10px; background: rgba(28, 29, 33, 0.96); box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.12), 0 10px 28px rgba(0, 0, 0, 0.46), 0 1px 3px rgba(0, 0, 0, 0.34); -webkit-backdrop-filter: blur(24px) saturate(1.3); backdrop-filter: blur(24px) saturate(1.3); font-size: 12px; font-weight: 500; color: #ededf0; white-space: nowrap; }
  .edge-hint { position: absolute; border-radius: 10px; background: rgba(28, 29, 33, 0.96); box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.12); }
  .edge-hint.active { background: #0a84ff; color: #ffffff; box-shadow: inset 0 0 0 1px #0a84ff, 0 0 0 2px rgba(10, 132, 255, 0.40); }
  html[data-theme="light"] #root { color: #1d1d1f; }
  html[data-theme="light"] #root.is-active { background: rgba(0, 0, 0, 0.14); }
  html[data-theme="light"] .source-slot,
  html[data-theme="light"] .remainder { border-color: rgba(0, 0, 0, 0.22); background: rgba(227, 228, 232, 0.45); }
  html[data-theme="light"] .ghost,
  html[data-theme="light"] .link-pill,
  html[data-theme="light"] .label { background: rgba(249, 249, 251, 0.96); box-shadow: inset 0 0 0 1px rgba(0, 0, 0, 0.12), 0 8px 24px rgba(0, 0, 0, 0.12), 0 1px 3px rgba(0, 0, 0, 0.08); color: #1d1d1f; }
  html[data-theme="light"] .link-pill .badge { background: #007aff; color: #ffffff; }
  html[data-theme="light"] .preview { background: rgba(0, 122, 255, 0.14); box-shadow: inset 0 0 0 1.5px #007aff, 0 0 0 2px rgba(0, 122, 255, 0.40); }
  html[data-theme="light"] .edge-hint { background: rgba(249, 249, 251, 0.96); box-shadow: inset 0 0 0 1px rgba(0, 0, 0, 0.12); }
  html[data-theme="light"] .edge-hint.active { background: #007aff; color: #ffffff; box-shadow: inset 0 0 0 1px #007aff, 0 0 0 2px rgba(0, 122, 255, 0.40); }
</style>
</head>
<body>
<div id="root">
  <div id="edge-targets"></div>
  <div id="source" class="source-slot" style="display:none"></div>
  <div id="remainder" class="remainder" style="display:none"></div>
  <div id="preview" class="preview" style="display:none"><div id="label" class="label"></div></div>
  <div id="ghost" class="ghost" style="display:none"><span id="ghost-title" class="title"></span></div>
  <div id="link-pill" class="link-pill" style="display:none"><span id="link-pill-title" class="title"></span><span id="link-pill-badge" class="badge"></span></div>
</div>
<script>
  var root = document.getElementById('root');
  var source = document.getElementById('source');
  var ghost = document.getElementById('ghost');
  var ghostTitle = document.getElementById('ghost-title');
  var linkPill = document.getElementById('link-pill');
  var linkPillTitle = document.getElementById('link-pill-title');
  var linkPillBadge = document.getElementById('link-pill-badge');
  var preview = document.getElementById('preview');
  var remainder = document.getElementById('remainder');
  var label = document.getElementById('label');
  var edgeTargets = document.getElementById('edge-targets');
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

  function clearEdgeTargets() {
    while (edgeTargets.firstChild) edgeTargets.removeChild(edgeTargets.firstChild);
  }

  function cleanDropLabel(drop) {
    if (!drop) return '';
    switch (drop.kind) {
      case 'pane-left': return 'Split Left';
      case 'pane-right': return 'Split Right';
      case 'pane-top': return 'Split Top';
      case 'pane-bottom': return 'Split Bottom';
      case 'pane-swap': return 'Swap Pane';
      case 'pane-navigate': return 'Open Here';
      case 'edge-left': return 'Dock Left';
      case 'edge-right': return 'Dock Right';
      case 'edge-top': return 'Dock Top';
      case 'edge-bottom': return 'Dock Bottom';
      case 'float-detach': return 'Float Pane';
      case 'tab-bar': return 'New Tab';
      case 'window-detach': return 'New Window';
      default:
        return String(drop.label || '')
          .replace(/\\s*[\\u00b7\\u2014]\\s*.*$/, '')
          .replace(/\\s*\\d+\\s*[\\u00d7x]\\s*\\d+\\s*/gi, '')
          .trim();
    }
  }

  function actionBadgeFor(drop) {
    if (!drop) return '';
    switch (drop.kind) {
      case 'pane-left': case 'edge-left': return 'Split Left';
      case 'pane-right': case 'edge-right': return 'Split Right';
      case 'pane-top': case 'edge-top': return 'Split Top';
      case 'pane-bottom': case 'edge-bottom': return 'Split Bottom';
      case 'pane-navigate': return 'Open Here';
      case 'float-detach': return 'Float Pane';
      case 'tab-bar': return 'New Tab';
      case 'window-detach': return 'New Window';
      default: return cleanDropLabel(drop);
    }
  }

  function render(state) {
    if (state && (state.resolvedTheme === 'light' || state.resolvedTheme === 'dark')) {
      document.documentElement.dataset.theme = state.resolvedTheme;
    }
    var wasActive = Boolean(currentState && currentState.active);
    var isActive = Boolean(state && state.active);
    var prevKey = currentState ? (currentState.dragKind || 'pane') + ':' + (currentState.draggedPaneId || '') + ':' + (currentState.draggedUrl || '') : '';
    var nextKey = state ? (state.dragKind || 'pane') + ':' + (state.draggedPaneId || '') + ':' + (state.draggedUrl || '') : '';
    if (isActive && (!wasActive || prevKey !== nextKey)) {
      finished = false;
    }
    currentState = state;
    clearEdgeTargets();
    if (!isActive) {
      clearDragLeaveTimer();
      root.className = '';
      source.style.display = 'none';
      ghost.style.display = 'none';
      linkPill.style.display = 'none';
      preview.style.display = 'none';
      remainder.style.display = 'none';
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
      edgeTargets.appendChild(hint);
    });

    var drop = state.activeDrop;
    if (drop) {
      preview.style.display = 'block';
      rectStyle(preview, drop.previewRect);
      label.textContent = cleanDropLabel(drop);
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
    } else {
      linkPill.style.display = 'none';
      ghost.style.display = 'flex';
      ghostTitle.textContent = state.draggedTitle || 'Pane';
      var gw = ghost.offsetWidth || 160;
      var gh = ghost.offsetHeight || 32;
      var gx = Math.min(window.innerWidth - gw - 8, Math.max(8, state.pointer.x + 18));
      var gy = Math.min(window.innerHeight - gh - 8, Math.max(8, state.pointer.y + 18));
      ghost.style.left = gx + 'px';
      ghost.style.top = gy + 'px';
    }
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
  private resolvedTheme: ResolvedTheme = 'dark';

  constructor(
    mainWindow: BaseWindow,
    preloadPath: string,
    log?: (message: string) => void,
    onWebContentsCreated?: (webContents: WebContents) => void,
    resolvedTheme: ResolvedTheme = 'dark',
  ) {
    this.mainWindow = mainWindow;
    this.preloadPath = preloadPath;
    this.log = log ?? ((message) => console.log(`[tilde:overlay] ${message}`));
    this.onWebContentsCreated = onWebContentsCreated;
    this.resolvedTheme = resolvedTheme;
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

  /** Updates the resolved theme (`'dark' | 'light'`) for the drag overlay. */
  setTheme(theme: ResolvedTheme): void {
    if (this.destroyed || this.resolvedTheme === theme) return;
    this.resolvedTheme = theme;
    if (this.pendingState) {
      this.pendingState = {
        ...this.pendingState,
        resolvedTheme: theme,
      };
      this.push(this.pendingState);
      return;
    }
    if (this.loaded) {
      this.applyDocumentTheme(theme);
    }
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
        this.applyDocumentTheme(this.resolvedTheme);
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
    const themedState: DragOverlaySnapshot = {
      ...state,
      resolvedTheme: state.resolvedTheme ?? this.resolvedTheme,
    };
    const win = this.ensureWindow();
    this.pendingState = themedState;
    this.setClickThrough(win, false);
    this.syncWindowSpaceBehaviorIfNeeded(win, this.isHostFullScreen());
    if (!win.isVisible()) {
      this.syncBoundsTo(win);
      const hostVisible =
        typeof (this.mainWindow as unknown as { isVisible?: () => boolean }).isVisible ===
        'function'
          ? (this.mainWindow as unknown as { isVisible: () => boolean }).isVisible()
          : true;
      if (hostVisible) {
        try {
          win.showInactive();
          (win as unknown as { moveTop?: () => void }).moveTop?.();
        } catch (error) {
          this.log(`showInactive failed: ${String(error)}`);
        }
      }
    }
    this.push(themedState);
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

  private applyDocumentTheme(theme: ResolvedTheme): void {
    const win = this.overlayWindow;
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
    try {
      const result = win.webContents.executeJavaScript(
        `document.documentElement.dataset.theme = ${JSON.stringify(theme)};`,
        false,
      );
      if (result && typeof result.catch === 'function') result.catch(() => undefined);
    } catch {
      // ignore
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
