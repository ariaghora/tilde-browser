/**
 * Top-layer GPU-composited edge-chevron overlay for two-finger trackpad
 * back/forward swipe gestures.
 *
 * Hosts `packages/ui/dist/index.html#swipe-indicator` (`SwipeIndicatorHostApp`)
 * inside a tiny transparent `WebContentsView` positioned on the active pane's
 * left (`back`) or right (`forward`) edge ONLY while a swipe gesture is in
 * progress or fading out. At rest the view is detached so it consumes zero
 * compositor overhead and never intercepts pointer or wheel input.
 */

import { WebContentsView } from 'electron';
import type { BaseWindow, WebContents } from 'electron';
import {
  IPC_CHANNELS,
  type Rect,
  type ResolvedTheme,
  type SwipeGestureSnapshot,
} from '../shared/contract';
import { SHELL_SESSION_PARTITION } from './extensions';
import { resolveUiEntryPath } from './paths';
import { swipeIndicatorBoundsFor } from './swipe-gesture';

export interface SwipeIndicatorControllerOptions {
  window: BaseWindow;
  preloadPath: string;
  userAgent: string;
  log?: (message: string) => void;
  resolvedTheme?: ResolvedTheme;
}

interface GuardedView {
  setBackgroundColor?: (color: string) => void;
}

const FADE_DETACH_MS = 90;

export const FALLBACK_SWIPE_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: transparent; overflow: hidden; pointer-events: none; user-select: none; }
  #root { position: fixed; inset: 0; display: flex; align-items: center; pointer-events: none; }
  #root[data-dir="back"] { justify-content: flex-start; padding-left: 8px; }
  #root[data-dir="forward"] { justify-content: flex-end; padding-right: 8px; }
  #pill {
    width: 36px; height: 52px; border-radius: 18px;
    display: flex; align-items: center; justify-content: center;
    background: rgba(28, 29, 33, 0.96);
    box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.12), 0 10px 28px rgba(0, 0, 0, 0.46), 0 1px 3px rgba(0, 0, 0, 0.34);
    -webkit-backdrop-filter: blur(24px) saturate(1.3);
    backdrop-filter: blur(24px) saturate(1.3);
    color: #ededf0;
    will-change: transform, opacity;
    transition: background-color 60ms cubic-bezier(0.2, 0, 0, 1), color 60ms cubic-bezier(0.2, 0, 0, 1), box-shadow 60ms cubic-bezier(0.2, 0, 0, 1);
    opacity: 0;
  }
  #pill.is-ready {
    background: #0a84ff;
    color: #ffffff;
    box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.12), 0 10px 28px rgba(0, 0, 0, 0.46), 0 1px 3px rgba(0, 0, 0, 0.34);
  }
  #pill.is-closing {
    transition: transform 70ms cubic-bezier(0.4, 0, 1, 1), opacity 70ms cubic-bezier(0.4, 0, 1, 1);
    opacity: 0 !important;
  }
  html[data-theme="light"] #pill {
    background: rgba(249, 249, 251, 0.96);
    box-shadow: inset 0 0 0 1px rgba(0, 0, 0, 0.12), 0 8px 24px rgba(0, 0, 0, 0.12), 0 1px 3px rgba(0, 0, 0, 0.08);
    color: #1d1d1f;
  }
  html[data-theme="light"] #pill.is-ready {
    background: #007aff;
    color: #ffffff;
    box-shadow: inset 0 0 0 1px rgba(0, 0, 0, 0.12), 0 8px 24px rgba(0, 0, 0, 0.12), 0 1px 3px rgba(0, 0, 0, 0.08);
  }
</style>
</head>
<body>
<div id="root" data-dir="back">
  <div id="pill">
    <svg id="chev" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M15 18l-6-6 6-6"/>
    </svg>
  </div>
</div>
<script>
  const root = document.getElementById('root');
  const pill = document.getElementById('pill');
  const chev = document.getElementById('chev');
  function apply(state) {
    if (state && (state.resolvedTheme === 'light' || state.resolvedTheme === 'dark')) {
      document.documentElement.dataset.theme = state.resolvedTheme;
    }
    if (!state) {
      pill.classList.add('is-closing');
      pill.style.opacity = '0';
      return;
    }
    const dir = state.direction === 'forward' ? 'forward' : 'back';
    root.dataset.dir = dir;
    chev.innerHTML = dir === 'forward' ? '<path d="M9 18l6-6-6-6"/>' : '<path d="M15 18l-6-6 6-6"/>';
    const p = Math.max(0, Math.min(1.2, state.progress || 0));
    const offset = (1 - Math.min(1, p)) * 20 * (dir === 'back' ? -1 : 1);
    const scale = state.ready ? 1.06 : 0.9 + Math.min(1, p) * 0.1;
    pill.classList.toggle('is-ready', Boolean(state.ready));
    const closing = state.phase === 'committing' || state.phase === 'cancelling';
    pill.classList.toggle('is-closing', closing);
    if (closing) {
      const exitX = state.phase === 'committing' ? (dir === 'back' ? 10 : -10) : (dir === 'back' ? -24 : 24);
      pill.style.transform = 'translate3d(' + exitX + 'px, 0, 0) scale(' + (state.phase === 'committing' ? 1.12 : 0.84) + ')';
      pill.style.opacity = '0';
    } else {
      pill.style.transform = 'translate3d(' + offset.toFixed(1) + 'px, 0, 0) scale(' + scale.toFixed(3) + ')';
      pill.style.opacity = String(Math.min(1, 0.25 + p * 0.75));
    }
  }
  if (window.tilde && window.tilde.getSwipeGestureState) {
    window.tilde.getSwipeGestureState().then(apply);
  }
  if (window.tilde && window.tilde.onSwipeGestureChange) {
    window.tilde.onSwipeGestureChange(apply);
  }
</script>
</body>
</html>`;

export class SwipeIndicatorController {
  private readonly window: BaseWindow;
  private readonly log: (message: string) => void;
  private readonly view: WebContentsView;

  private loaded = false;
  private mounted = false;
  private disposed = false;
  private appliedBounds: Rect | null = null;
  private currentState: SwipeGestureSnapshot | null = null;
  private detachTimer: NodeJS.Timeout | null = null;
  private resolvedTheme: ResolvedTheme;

  constructor(options: SwipeIndicatorControllerOptions) {
    this.window = options.window;
    this.log = options.log ?? ((message) => console.log(`[tilde:swipe] ${message}`));
    this.resolvedTheme = options.resolvedTheme ?? 'dark';

    this.view = new WebContentsView({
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

    const guarded = this.view as unknown as GuardedView;
    try {
      guarded.setBackgroundColor?.('#00000000');
    } catch {
      // optional
    }

    const wc = this.view.webContents;
    try {
      wc.setUserAgent(options.userAgent);
    } catch {
      // ignore
    }

    wc.once('did-finish-load', () => {
      this.loaded = true;
      if (!this.disposed) {
        this.applyDocumentTheme(this.resolvedTheme);
        if (this.currentState) {
          this.push(this.currentState);
        }
      }
    });

    this.loadDocument();
  }

  getView(): WebContentsView | null {
    return this.mounted ? this.view : null;
  }

  getState(): SwipeGestureSnapshot | null {
    return this.currentState;
  }

  isSender(sender: WebContents): boolean {
    return sender === this.view.webContents;
  }

  isMounted(): boolean {
    return this.mounted;
  }

  /** Updates the resolved theme (`'dark' | 'light'`) for the swipe indicator overlay. */
  setTheme(theme: ResolvedTheme): void {
    if (this.disposed || this.resolvedTheme === theme) return;
    this.resolvedTheme = theme;
    if (this.currentState) {
      this.currentState = {
        ...this.currentState,
        resolvedTheme: theme,
      };
      if (this.loaded) {
        this.push(this.currentState);
      }
    } else if (this.loaded) {
      this.applyDocumentTheme(theme);
    }
  }

  show(state: SwipeGestureSnapshot, paneContentRect: Rect): void {
    if (this.disposed || this.window.isDestroyed()) return;
    this.clearDetachTimer();
    const bounds = swipeIndicatorBoundsFor(paneContentRect, state.direction);
    if (bounds.width <= 0 || bounds.height <= 0) {
      this.hideImmediate();
      return;
    }
    const themedState: SwipeGestureSnapshot = {
      ...state,
      resolvedTheme: state.resolvedTheme ?? this.resolvedTheme,
    };
    this.currentState = themedState;
    this.applyBounds(bounds);
    this.mount();
    if (this.loaded) {
      this.push(themedState);
    }
  }

  finish(phase: 'committing' | 'cancelling', paneContentRect?: Rect): void {
    if (this.disposed || !this.currentState) return;
    this.clearDetachTimer();
    const closingState: SwipeGestureSnapshot = {
      ...this.currentState,
      phase,
      resolvedTheme: this.currentState.resolvedTheme ?? this.resolvedTheme,
    };
    this.currentState = closingState;
    if (paneContentRect) {
      const bounds = swipeIndicatorBoundsFor(paneContentRect, closingState.direction);
      if (bounds.width > 0 && bounds.height > 0) {
        this.applyBounds(bounds);
      }
    }
    if (this.loaded) {
      this.push(closingState);
    }
    this.detachTimer = setTimeout(() => {
      this.detachTimer = null;
      this.hideImmediate();
    }, FADE_DETACH_MS);
    if (typeof this.detachTimer.unref === 'function') {
      this.detachTimer.unref();
    }
  }

  hideImmediate(): void {
    this.clearDetachTimer();
    this.currentState = null;
    if (this.loaded) {
      this.push(null);
    }
    this.unmount();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearDetachTimer();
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

  private clearDetachTimer(): void {
    if (this.detachTimer) {
      clearTimeout(this.detachTimer);
      this.detachTimer = null;
    }
  }

  private loadDocument(): void {
    const wc = this.view.webContents;
    const devUrl = process.env.TILDE_UI_URL;
    if (devUrl) {
      const target = devUrl.includes('#')
        ? devUrl.replace(/#.*$/, '#swipe-indicator')
        : `${devUrl}#swipe-indicator`;
      void wc.loadURL(target).catch((error: unknown) => {
        this.log(`TILDE_UI_URL swipe indicator load failed: ${String(error)}`);
      });
      return;
    }
    const uiDist = resolveUiEntryPath('index.html');
    if (uiDist) {
      void wc.loadFile(uiDist, { hash: 'swipe-indicator' }).catch((error: unknown) => {
        this.log(`swipe indicator loadFile failed: ${String(error)}`);
      });
      return;
    }
    const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(FALLBACK_SWIPE_HTML)}`;
    void wc.loadURL(dataUrl).catch((error: unknown) => {
      this.log(`fallback swipe indicator load failed: ${String(error)}`);
    });
  }

  private mount(): void {
    if (this.mounted || this.window.isDestroyed()) return;
    try {
      this.window.contentView.addChildView(this.view);
      this.mounted = true;
    } catch (error) {
      this.log(`swipe indicator mount failed: ${String(error)}`);
    }
  }

  private unmount(): void {
    if (!this.mounted || this.window.isDestroyed()) return;
    try {
      this.window.contentView.removeChildView(this.view);
    } catch {
      // ignore
    }
    this.mounted = false;
  }

  private applyBounds(bounds: Rect): void {
    const prev = this.appliedBounds;
    if (
      prev &&
      prev.x === bounds.x &&
      prev.y === bounds.y &&
      prev.width === bounds.width &&
      prev.height === bounds.height
    ) {
      return;
    }
    this.appliedBounds = { ...bounds };
    try {
      this.view.setBounds(bounds);
    } catch (error) {
      this.log(`swipe indicator setBounds failed: ${String(error)}`);
    }
  }

  private applyDocumentTheme(theme: ResolvedTheme): void {
    const wc = this.view.webContents;
    if (wc.isDestroyed()) return;
    try {
      const result = wc.executeJavaScript(
        `document.documentElement.dataset.theme = ${JSON.stringify(theme)};`,
        false,
      );
      if (result && typeof result.catch === 'function') result.catch(() => undefined);
    } catch {
      // ignore
    }
  }

  private push(state: SwipeGestureSnapshot | null): void {
    const wc = this.view.webContents;
    if (wc.isDestroyed()) return;
    try {
      wc.send(IPC_CHANNELS.shell.swipeGestureChanged, state);
    } catch (error) {
      this.log(`swipe indicator IPC send failed: ${String(error)}`);
    }
  }
}
