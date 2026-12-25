/**
 * Top-layer Per-Pane Find in Page (`⌘F`) overlay host.
 *
 * Hosts `packages/ui/dist/index.html#find-bar` (`FindInPageHostApp`) inside a
 * dedicated transparent `WebContentsView` stacked above all tiled and floating
 * pane views so the Find pill is never occluded by native Chromium web views,
 * whether pane titlebars are auto-hidden, pinned, or floating.
 *
 * When closed, the view is detached from `window.contentView` so it never
 * intercepts pointer or scroll events on underlying web pages.
 */

import { WebContentsView } from 'electron';
import type { BaseWindow, WebContents } from 'electron';
import {
  IPC_CHANNELS,
  type FindInPageSnapshot,
  type PaneSnapshot,
  type Rect,
  type WorkspaceSnapshot,
} from '../shared/contract';
import { resolveUiEntryPath } from './paths';

export interface FindBarControllerOptions {
  window: BaseWindow;
  preloadPath: string;
  userAgent: string;
  log?: (message: string) => void;
  onWebContentsCreated?: (webContents: WebContents) => void;
}

interface GuardedView {
  setBackgroundColor?: (color: string) => void;
}

const FIND_BAR_MAX_WIDTH = 368;
const FIND_BAR_MIN_WIDTH = 232;
const FIND_BAR_HEIGHT = 54;
const FIND_BAR_MARGIN_X = 4;
const FIND_BAR_MARGIN_Y = 2;

const FALLBACK_FIND_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  html, body { margin: 0; height: 100%; background: transparent; font-family: -apple-system, BlinkMacSystemFont, sans-serif; color: #ededf0; }
  #root { position: fixed; inset: 0; display: flex; align-items: flex-start; justify-content: flex-end; padding: 8px; }
  #pill { display: inline-flex; align-items: center; gap: 6px; height: 36px; padding: 0 8px; border-radius: 12px; background: rgba(24,25,30,0.92); border: 1px solid rgba(255,255,255,0.18); }
  input { background: transparent; border: 0; outline: 0; color: #ededf0; font-size: 13px; width: 150px; }
  span { font-size: 11px; color: #a0a2ab; }
  button { background: transparent; border: 0; color: #ededf0; cursor: pointer; padding: 2px 5px; }
</style>
</head>
<body>
<div id="root">
  <div id="pill">
    <input id="q" placeholder="Find in page…" />
    <span id="c"></span>
    <button id="prev">↑</button>
    <button id="next">↓</button>
    <button id="close">✕</button>
  </div>
</div>
<script>
  let paneId = '';
  const q = document.getElementById('q');
  const c = document.getElementById('c');
  function apply(state) {
    const f = state && state.findInPage;
    if (!f || !f.open) return;
    paneId = f.paneId;
    if (document.activeElement !== q) q.value = f.query || '';
    c.textContent = f.query ? (f.totalMatches > 0 ? f.activeMatchOrdinal + ' / ' + f.totalMatches : 'No matches') : '';
    q.focus();
  }
  q.addEventListener('input', () => window.tilde && window.tilde.findInPage && window.tilde.findInPage(paneId, q.value, { forward: true, findNext: false }));
  q.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') window.tilde && window.tilde.stopFindInPage && window.tilde.stopFindInPage(paneId, true);
    if (e.key === 'Enter') window.tilde && window.tilde.findInPage && window.tilde.findInPage(paneId, q.value, { forward: !e.shiftKey, findNext: true });
  });
  document.getElementById('prev').addEventListener('click', () => window.tilde && window.tilde.findInPage && window.tilde.findInPage(paneId, q.value, { forward: false, findNext: true }));
  document.getElementById('next').addEventListener('click', () => window.tilde && window.tilde.findInPage && window.tilde.findInPage(paneId, q.value, { forward: true, findNext: true }));
  document.getElementById('close').addEventListener('click', () => window.tilde && window.tilde.stopFindInPage && window.tilde.stopFindInPage(paneId, true));
  if (window.tilde) {
    window.tilde.getState().then(apply);
    window.tilde.onStateChange(apply);
  }
</script>
</body>
</html>`;

/**
 * Computes integral window-coordinate bounds for the floating `#find-bar`
 * `WebContentsView`, anchored top-right inside the target pane's visible area.
 */
export function findBarBoundsFor(
  pane: Pick<PaneSnapshot, 'rect' | 'contentRect'>,
  autoHide: boolean,
  isFloating: boolean,
): Rect {
  const availableWidth = Math.max(0, Math.round(pane.rect.width) - FIND_BAR_MARGIN_X * 2);
  const width = Math.min(FIND_BAR_MAX_WIDTH, Math.max(Math.min(FIND_BAR_MIN_WIDTH, availableWidth), availableWidth));
  const clampedWidth = Math.max(0, Math.min(width, availableWidth));
  const x = Math.round(pane.rect.x + pane.rect.width) - clampedWidth - FIND_BAR_MARGIN_X;
  const topAnchor = autoHide && !isFloating ? pane.rect.y : pane.contentRect.y;
  const y = Math.round(topAnchor) + FIND_BAR_MARGIN_Y;
  const maxHeight = Math.max(0, Math.round(pane.rect.y + pane.rect.height) - y);
  return {
    x: Math.max(0, x),
    y: Math.max(0, y),
    width: clampedWidth,
    height: Math.min(FIND_BAR_HEIGHT, maxHeight),
  };
}

export class FindBarController {
  private readonly window: BaseWindow;
  private readonly log: (message: string) => void;
  private readonly view: WebContentsView;

  private loaded = false;
  private mounted = false;
  private disposed = false;
  private appliedBounds: Rect | null = null;
  private pendingSnapshot: WorkspaceSnapshot | null = null;

  constructor(options: FindBarControllerOptions) {
    this.window = options.window;
    this.log = options.log ?? ((message) => console.log(`[tilde:find] ${message}`));

    this.view = new WebContentsView({
      webPreferences: {
        preload: options.preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: false,
        backgroundThrottling: false,
      },
    });

    const guarded = this.view as unknown as GuardedView;
    try {
      guarded.setBackgroundColor?.('#00000000');
    } catch {
      // optional on this Electron build
    }

    const wc = this.view.webContents;
    try {
      wc.setUserAgent(options.userAgent);
    } catch {
      // ignore
    }

    options.onWebContentsCreated?.(wc);

    wc.once('did-finish-load', () => {
      this.loaded = true;
      if (!this.disposed && this.pendingSnapshot) {
        this.push(this.pendingSnapshot);
      }
    });

    this.loadDocument();
  }

  getView(): WebContentsView | null {
    return this.mounted ? this.view : null;
  }

  getWebContents(): WebContents | null {
    const wc = this.view.webContents;
    return wc.isDestroyed() ? null : wc;
  }

  isSender(sender: WebContents): boolean {
    return sender === this.view.webContents;
  }

  isMounted(): boolean {
    return this.mounted;
  }

  isFocused(): boolean {
    const wc = this.getWebContents();
    try {
      return Boolean(wc && this.mounted && wc.isFocused());
    } catch {
      return false;
    }
  }

  focus(): void {
    const wc = this.getWebContents();
    if (!wc || !this.mounted) return;
    try {
      wc.focus();
    } catch {
      // ignore
    }
  }

  /**
   * Synchronizes mount state, bounds, and snapshot for the active Find session.
   * Detaches the view whenever find is closed, target pane is hidden, or a drag
   * / command bar occludes the workspace.
   */
  sync(snapshot: WorkspaceSnapshot): void {
    if (this.disposed || this.window.isDestroyed()) return;
    this.pendingSnapshot = snapshot;

    const find: FindInPageSnapshot | null | undefined = snapshot.findInPage;
    if (!find || !find.open || snapshot.dragActive) {
      this.unmount();
      if (this.loaded) this.push(snapshot);
      return;
    }

    const tiledTarget = snapshot.panes.find((pane) => pane.id === find.paneId) ?? null;
    const floatingTarget =
      (snapshot.floatingPanes ?? []).find((pane) => pane.id === find.paneId) ?? null;
    const targetPane = tiledTarget ?? floatingTarget;

    if (!targetPane) {
      this.unmount();
      if (this.loaded) this.push(snapshot);
      return;
    }

    const bounds = findBarBoundsFor(
      targetPane,
      snapshot.paneHeaderAutoHide !== false,
      Boolean(floatingTarget),
    );
    if (bounds.width <= 0 || bounds.height <= 0) {
      this.unmount();
      return;
    }

    this.applyBounds(bounds);
    this.mount();
    if (this.loaded) {
      this.push(snapshot);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unmount();
    const wc = this.view.webContents;
    if (!wc.isDestroyed()) {
      try {
        wc.close();
      } catch {
        // ignore
      }
    }
  }

  // ---------------------------------------------------------------- internals

  private loadDocument(): void {
    const wc = this.view.webContents;
    const devUrl = process.env.TILDE_UI_URL;
    if (devUrl) {
      void wc
        .loadURL(`${devUrl.split('#')[0]}#find-bar`)
        .catch((error: unknown) => this.log(`find bar dev URL load failed: ${String(error)}`));
      return;
    }
    const uiDist = resolveUiEntryPath('index.html');
    if (uiDist) {
      void wc
        .loadFile(uiDist, { hash: 'find-bar' })
        .catch((error: unknown) => this.log(`find bar loadFile failed: ${String(error)}`));
      return;
    }
    const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(FALLBACK_FIND_HTML)}`;
    void wc
      .loadURL(dataUrl)
      .catch((error: unknown) => this.log(`fallback find bar load failed: ${String(error)}`));
  }

  private applyBounds(next: Rect): void {
    const prev = this.appliedBounds;
    if (
      prev &&
      prev.x === next.x &&
      prev.y === next.y &&
      prev.width === next.width &&
      prev.height === next.height
    ) {
      return;
    }
    this.appliedBounds = next;
    try {
      this.view.setBounds(next);
    } catch (error) {
      this.log(`find bar setBounds failed: ${String(error)}`);
    }
  }

  private mount(): void {
    if (this.mounted || this.window.isDestroyed()) return;
    try {
      this.window.contentView.addChildView(this.view);
      this.mounted = true;
    } catch (error) {
      this.log(`find bar mount failed: ${String(error)}`);
    }
  }

  private unmount(): void {
    if (!this.mounted) return;
    if (!this.window.isDestroyed()) {
      try {
        this.window.contentView.removeChildView(this.view);
      } catch {
        // ignore
      }
    }
    this.mounted = false;
  }

  private push(snapshot: WorkspaceSnapshot): void {
    const wc = this.getWebContents();
    if (!wc) return;
    try {
      wc.send(IPC_CHANNELS.shell.stateChanged, snapshot);
    } catch (error) {
      this.log(`find bar state send failed: ${String(error)}`);
    }
  }
}
