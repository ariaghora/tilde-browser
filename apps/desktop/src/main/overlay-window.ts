/**
 * Transparent drag & docking overlay child window.
 *
 * The overlay is a frameless, transparent, non-focusable, click-through child
 * window attached to the main BaseWindow. While a drag is active, all pane
 * WebContentsViews are unmounted and this overlay renders the drop previews
 * pushed from main via `tilde:overlay-state`, without ever intercepting the
 * pointer capture that lives on the chrome WebContentsView.
 */

import { BrowserWindow } from 'electron';
import type { BaseWindow } from 'electron';
import { IPC_CHANNELS, type DragOverlaySnapshot } from '../shared/contract';
import { resolveUiEntryPath } from './paths';
import {
  attachRendererDiagnostics,
  createRendererDiagnostics,
  type RendererDiagnostics,
} from './renderer-diagnostics';

export const OVERLAY_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: transparent; overflow: hidden; }
  * { box-sizing: border-box; }
  #root { position: fixed; inset: 0; pointer-events: none; font-family: -apple-system, BlinkMacSystemFont, "Inter", "Helvetica Neue", sans-serif; color: #ededf0; }
  .ghost { position: absolute; display: flex; align-items: center; gap: 8px; height: 32px; padding: 0 12px; border-radius: 8px; background: rgba(28, 29, 33, 0.92); border: 1px solid rgba(122, 162, 255, 0.75); box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45); font-size: 12px; font-weight: 500; white-space: nowrap; }
  .ghost .dot { width: 8px; height: 8px; border-radius: 50%; background: #7aa2ff; flex: none; }
  .ghost .reflow { color: #a0a2ab; font-weight: 400; margin-left: 4px; }
  .preview { position: absolute; border-radius: 12px; border: 1px solid #7aa2ff; background: rgba(122, 162, 255, 0.15); box-shadow: 0 0 0 2px rgba(122, 162, 255, 0.25); }
  .remainder { position: absolute; border-radius: 12px; border: 1px dashed rgba(255, 255, 255, 0.2); }
  .label { position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); padding: 4px 10px; border-radius: 8px; background: rgba(22, 23, 26, 0.92); border: 1px solid rgba(255, 255, 255, 0.2); font-size: 11px; color: #ededf0; white-space: nowrap; }
  .edge-hint { position: absolute; border-radius: 8px; background: rgba(122, 162, 255, 0.10); border: 1px solid rgba(122, 162, 255, 0.30); }
  .edge-hint.active { background: rgba(122, 162, 255, 0.28); border-color: #7aa2ff; }
</style>
</head>
<body>
<div id="root">
  <div id="hints"></div>
  <div id="remainder" class="remainder" style="display:none"></div>
  <div id="preview" class="preview" style="display:none"><div id="label" class="label"></div></div>
  <div id="ghost" class="ghost" style="display:none"><span class="dot"></span><span id="ghost-title"></span><span id="ghost-reflow" class="reflow"></span></div>
</div>
<script>
  var ghost = document.getElementById('ghost');
  var ghostTitle = document.getElementById('ghost-title');
  var ghostReflow = document.getElementById('ghost-reflow');
  var preview = document.getElementById('preview');
  var remainder = document.getElementById('remainder');
  var label = document.getElementById('label');
  var hints = document.getElementById('hints');

  function rectStyle(el, r) {
    el.style.left = r.x + 'px';
    el.style.top = r.y + 'px';
    el.style.width = Math.max(0, r.width) + 'px';
    el.style.height = Math.max(0, r.height) + 'px';
  }

  function clearHints() {
    while (hints.firstChild) hints.removeChild(hints.firstChild);
  }

  function render(state) {
    clearHints();
    if (!state || !state.active) {
      ghost.style.display = 'none';
      preview.style.display = 'none';
      remainder.style.display = 'none';
      return;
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

    ghost.style.display = 'flex';
    ghostTitle.textContent = state.draggedTitle || 'Pane';
    ghostReflow.textContent = state.sourceReflowLabel || '';
    var gw = ghost.offsetWidth || 160;
    var gh = ghost.offsetHeight || 32;
    var gx = Math.min(window.innerWidth - gw - 8, Math.max(8, state.pointer.x + 18));
    var gy = Math.min(window.innerHeight - gh - 8, Math.max(8, state.pointer.y + 18));
    ghost.style.left = gx + 'px';
    ghost.style.top = gy + 'px';
  }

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

  private overlayWindow: BrowserWindow | null = null;
  readonly diagnostics: RendererDiagnostics = createRendererDiagnostics();
  private readyPromise: Promise<void> | null = null;
  private loaded = false;
  private pendingState: DragOverlaySnapshot | null = null;
  private destroyed = false;

  constructor(mainWindow: BaseWindow, preloadPath: string, log?: (message: string) => void) {
    this.mainWindow = mainWindow;
    this.preloadPath = preloadPath;
    this.log = log ?? ((message) => console.log(`[tilde:overlay] ${message}`));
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
        preload: this.preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    attachRendererDiagnostics(win.webContents, 'overlay', this.diagnostics);

    // Click-through on every platform: the pointer capture on the dragged
    // pane header in the chrome WebContentsView must never break.
    try {
      if (process.platform === 'darwin') {
        win.setIgnoreMouseEvents(true);
      } else {
        win.setIgnoreMouseEvents(true, { forward: true });
      }
    } catch (error) {
      this.log(`setIgnoreMouseEvents failed: ${String(error)}`);
    }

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
    const builtOverlay = resolveUiEntryPath('overlay.html');
    const loadPromise = builtOverlay
      ? win.loadFile(builtOverlay)
      : win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(OVERLAY_HTML)}`);
    if (builtOverlay) {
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
    if (!win.isVisible()) {
      this.syncBoundsTo(win);
      try {
        win.showInactive();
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

  destroy(): void {
    this.destroyed = true;
    this.pendingState = null;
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
