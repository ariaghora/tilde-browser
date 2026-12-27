/**
 * Native click-through passive HUD child BrowserWindow.
 *
 * Hosts non-blocking HUD surfaces — the bottom-left link hover URL pill and
 * bottom-right transient toast notifications — in a dedicated frameless,
 * transparent, non-focusable child `BrowserWindow` with
 * `setIgnoreMouseEvents(true, { forward: false })` permanently enabled.
 *
 * Why a click-through child `BrowserWindow` instead of `#top-popover`:
 * On macOS Electron, a sibling `WebContentsView` inside `BaseWindow.contentView`
 * is a native `NSView` that intercepts ALL mouse hover/click/cursor hit-testing
 * across its entire bounds regardless of CSS `pointer-events: none`. Mounting a
 * full-window `WebContentsView` on link hover or toast steals mouse events from
 * web panes underneath, triggering a `MouseLeave` -> `update-target-url('')` ->
 * unmount -> `MouseEnter` cursor flicker loop and swallowing clicks.
 *
 * A click-through child `BrowserWindow` floats cleanly above all tiled and
 * floating web panes while passing 100% of pointer, hover, cursor, scroll, and
 * click events directly through to the live web pages underneath.
 */

import { BrowserWindow } from 'electron';
import type { BaseWindow, BrowserWindowConstructorOptions, WebContents } from 'electron';
import type { Rect, ResolvedTheme, ToastSnapshot } from '../shared/contract';
import { SHELL_SESSION_PARTITION } from './extensions';
import { applyMacSpacesBehavior } from './swipe-gesture';

export interface PassiveHudState {
  hoveredLinkUrl: string | null;
  toasts: ToastSnapshot[];
  workspaceLeftOffset: number;
  suppressed: boolean;
  resolvedTheme?: ResolvedTheme;
}

export interface PassiveHudWebContentsLike {
  isDestroyed(): boolean;
  once(event: 'did-finish-load' | 'did-fail-load', listener: () => void): void;
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
}

export interface PassiveHudWindowLike {
  readonly webContents: PassiveHudWebContentsLike;
  isDestroyed(): boolean;
  isVisible(): boolean;
  showInactive(): void;
  hide(): void;
  destroy(): void;
  setBounds(bounds: Rect): void;
  setIgnoreMouseEvents(ignore: boolean, options?: { forward?: boolean }): void;
  setVisibleOnAllWorkspaces?: (
    visible: boolean,
    options?: { visibleOnFullScreen?: boolean; skipTransformProcessType?: boolean },
  ) => void;
  setAlwaysOnTop?: (flag: boolean, level?: string) => void;
  moveTop?: () => void;
  loadURL(url: string): Promise<void>;
  on(event: 'closed', listener: () => void): void;
}

export interface PassiveHudHostWindowLike {
  isDestroyed(): boolean;
  getContentBounds(): Rect;
  isFullScreen(): boolean;
  isFocused?: () => boolean;
}

export interface PassiveHudControllerOptions {
  window: BaseWindow | PassiveHudHostWindowLike;
  log?: (message: string) => void;
  fadeOutHideDelayMs?: number;
  createWindow?: (options: BrowserWindowConstructorOptions) => PassiveHudWindowLike;
  resolvedTheme?: ResolvedTheme;
}

const DEFAULT_FADE_OUT_HIDE_DELAY_MS = 95;

export const PASSIVE_HUD_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    background: transparent;
    overflow: hidden;
    pointer-events: none;
    user-select: none;
    -webkit-user-select: none;
  }
  * {
    box-sizing: border-box;
    pointer-events: none;
  }
  #hud-root {
    position: fixed;
    inset: 0;
    overflow: hidden;
  }
  #hover-pill {
    position: fixed;
    left: 10px;
    bottom: 10px;
    display: inline-flex;
    align-items: center;
    max-width: min(520px, 60vw);
    min-width: 0;
    height: 26px;
    padding: 0 10px;
    border-radius: 10px;
    background: rgba(28, 29, 33, 0.96);
    box-shadow:
      inset 0 0 0 1px rgba(255, 255, 255, 0.12),
      0 10px 28px rgba(0, 0, 0, 0.46),
      0 1px 3px rgba(0, 0, 0, 0.34);
    -webkit-backdrop-filter: blur(24px) saturate(1.3);
    backdrop-filter: blur(24px) saturate(1.3);
    color: #ededf0;
    font-family: "SF Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 11px;
    font-weight: 400;
    line-height: 1;
    font-variant-numeric: tabular-nums;
    letter-spacing: -0.01em;
    -webkit-font-smoothing: antialiased;
    opacity: 0;
    transform: translate3d(0, 2px, 0);
    transition: opacity 70ms cubic-bezier(0.4, 0, 1, 1), transform 70ms cubic-bezier(0.4, 0, 1, 1);
    visibility: hidden;
  }
  #hover-pill.is-visible {
    opacity: 1;
    transform: translate3d(0, 0, 0);
    visibility: visible;
    transition: opacity 100ms cubic-bezier(0.2, 0, 0, 1), transform 100ms cubic-bezier(0.2, 0, 0, 1);
  }
  #hover-pill.is-fading {
    visibility: visible;
  }
  .hover-url {
    display: inline-flex;
    align-items: baseline;
    min-width: 0;
    max-width: 100%;
    overflow: hidden;
  }
  .hover-head {
    flex: 0 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .hover-tail {
    flex: 0 0 auto;
    white-space: pre;
    color: #a0a2ab;
  }
  #toast-stack {
    position: fixed;
    right: 14px;
    bottom: 14px;
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 6px;
    max-width: min(360px, calc(100vw - 28px));
  }
  .toast-pill {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    max-width: 100%;
    min-height: 34px;
    padding: 7px 14px;
    border-radius: 17px;
    background: rgba(28, 29, 33, 0.96);
    box-shadow:
      inset 0 0 0 1px rgba(255, 255, 255, 0.12),
      0 10px 28px rgba(0, 0, 0, 0.46),
      0 1px 3px rgba(0, 0, 0, 0.34);
    -webkit-backdrop-filter: blur(24px) saturate(1.3);
    backdrop-filter: blur(24px) saturate(1.3);
    color: #ededf0;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", sans-serif;
    font-size: 13px;
    font-weight: 500;
    letter-spacing: -0.005em;
    line-height: 1.3;
    -webkit-font-smoothing: antialiased;
    animation: toast-in 100ms cubic-bezier(0.2, 0, 0, 1) both;
  }
  .toast-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: 0 0 auto;
    width: 14px;
    height: 14px;
    color: #a0a2ab;
  }
  .toast-pill--success .toast-icon {
    color: #30d158;
  }
  .toast-pill--warning .toast-icon {
    color: #f5b951;
  }
  .toast-pill--error {
    box-shadow:
      inset 0 0 0 1px rgba(255, 69, 58, 0.30),
      0 10px 28px rgba(0, 0, 0, 0.46),
      0 1px 3px rgba(0, 0, 0, 0.34);
  }
  .toast-pill--error .toast-icon {
    color: #ff453a;
  }
  .toast-icon svg {
    display: block;
    width: 14px;
    height: 14px;
  }
  .toast-msg {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  html[data-theme="light"] #hover-pill,
  html[data-theme="light"] .toast-pill {
    background: rgba(249, 249, 251, 0.96);
    box-shadow:
      inset 0 0 0 1px rgba(0, 0, 0, 0.12),
      0 8px 24px rgba(0, 0, 0, 0.12),
      0 1px 3px rgba(0, 0, 0, 0.08);
    color: #1d1d1f;
  }
  html[data-theme="light"] .hover-tail,
  html[data-theme="light"] .toast-icon {
    color: rgba(29, 29, 31, 0.68);
  }
  html[data-theme="light"] .toast-pill--success .toast-icon {
    color: #248a3d;
  }
  html[data-theme="light"] .toast-pill--warning .toast-icon {
    color: #b25000;
  }
  html[data-theme="light"] .toast-pill--error {
    box-shadow:
      inset 0 0 0 1px rgba(215, 0, 21, 0.28),
      0 8px 24px rgba(0, 0, 0, 0.12),
      0 1px 3px rgba(0, 0, 0, 0.08);
  }
  html[data-theme="light"] .toast-pill--error .toast-icon {
    color: #d70015;
  }
  @media (prefers-color-scheme: light) {
    html:not([data-theme="dark"]) #hover-pill,
    html:not([data-theme="dark"]) .toast-pill {
      background: rgba(249, 249, 251, 0.96);
      color: #1d1d1f;
    }
  }
  @keyframes toast-in {
    from { opacity: 0; transform: translate3d(0, 3px, 0); }
    to { opacity: 1; transform: translate3d(0, 0, 0); }
  }
  @media (prefers-reduced-motion: reduce) {
    #hover-pill, .toast-pill {
      transition: none !important;
      animation: none !important;
    }
  }
</style>
</head>
<body>
<div id="hud-root">
  <div id="hover-pill" role="status" aria-live="off">
    <span class="hover-url"><span id="hover-head" class="hover-head"></span><span id="hover-tail" class="hover-tail"></span></span>
  </div>
  <div id="toast-stack" role="region" aria-label="Notifications" aria-live="polite"></div>
</div>
<script>
  (function () {
    var SVG_NS = 'http://www.w3.org/2000/svg';
    var hoverPill = document.getElementById('hover-pill');
    var hoverHead = document.getElementById('hover-head');
    var hoverTail = document.getElementById('hover-tail');
    var toastStack = document.getElementById('toast-stack');
    var fadeTimer = null;
    var renderedToastsKey = '';

    function createSvgPath(d) {
      var p = document.createElementNS(SVG_NS, 'path');
      p.setAttribute('d', d);
      return p;
    }

    function createToastGlyph(tone) {
      if (tone !== 'success' && tone !== 'warning' && tone !== 'error') return null;
      var wrap = document.createElement('span');
      wrap.className = 'toast-icon';
      wrap.setAttribute('aria-hidden', 'true');
      var svg = document.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('width', '14');
      svg.setAttribute('height', '14');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
      svg.setAttribute('aria-hidden', 'true');
      if (tone === 'success') {
        svg.setAttribute('stroke-width', '2');
        svg.appendChild(createSvgPath('M20 6 9 17l-5-5'));
      } else if (tone === 'error') {
        svg.setAttribute('stroke-width', '1.85');
        svg.appendChild(createSvgPath('M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Z'));
        svg.appendChild(createSvgPath('m15 9-6 6'));
        svg.appendChild(createSvgPath('m9 9 6 6'));
      } else {
        svg.setAttribute('stroke-width', '1.85');
        svg.appendChild(createSvgPath('m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3'));
        svg.appendChild(createSvgPath('M12 9v4'));
        svg.appendChild(createSvgPath('M12 17h.01'));
      }
      wrap.appendChild(svg);
      return wrap;
    }

    function applyHover(url, leftOffset, suppressed) {
      if (fadeTimer !== null) {
        clearTimeout(fadeTimer);
        fadeTimer = null;
      }
      var leftPx = Math.max(10, Math.round((typeof leftOffset === 'number' ? leftOffset : 0) + 10));
      hoverPill.style.left = leftPx + 'px';
      var normalized = !suppressed && typeof url === 'string' ? url.trim() : '';
      if (normalized.length > 0) {
        if (normalized.length > 64) {
          hoverHead.textContent = normalized.slice(0, normalized.length - 18);
          hoverTail.textContent = normalized.slice(normalized.length - 18);
        } else {
          hoverHead.textContent = normalized;
          hoverTail.textContent = '';
        }
        hoverPill.classList.remove('is-fading');
        hoverPill.classList.add('is-visible');
      } else {
        if (hoverPill.classList.contains('is-visible')) {
          hoverPill.classList.remove('is-visible');
          hoverPill.classList.add('is-fading');
          fadeTimer = setTimeout(function () {
            fadeTimer = null;
            hoverPill.classList.remove('is-fading');
            hoverHead.textContent = '';
            hoverTail.textContent = '';
          }, 75);
        }
      }
    }

    function applyToasts(toasts, suppressed) {
      var list = !suppressed && Array.isArray(toasts) ? toasts.slice(-3) : [];
      var key = list.map(function (t) { return t.id + ':' + (t.tone || '') + ':' + t.message; }).join('|');
      if (key === renderedToastsKey) return;
      renderedToastsKey = key;
      while (toastStack.firstChild) {
        toastStack.removeChild(toastStack.firstChild);
      }
      for (var i = 0; i < list.length; i += 1) {
        var t = list[i];
        var pill = document.createElement('div');
        var tone =
          t.tone === 'success'
            ? 'success'
            : t.tone === 'error'
              ? 'error'
              : t.tone === 'warning'
                ? 'warning'
                : 'info';
        pill.className = 'toast-pill toast-pill--' + tone;
        pill.setAttribute('role', tone === 'error' ? 'alert' : 'status');
        var glyph = createToastGlyph(tone);
        if (glyph) {
          pill.appendChild(glyph);
        }
        var msg = document.createElement('span');
        msg.className = 'toast-msg';
        msg.textContent = String(t.message || '');
        pill.appendChild(msg);
        toastStack.appendChild(pill);
      }
    }

    window.__tildePassiveHudUpdate = function (state) {
      if (!state || typeof state !== 'object') return;
      if (state.resolvedTheme === 'light' || state.resolvedTheme === 'dark') {
        document.documentElement.dataset.theme = state.resolvedTheme;
      }
      var suppressed = Boolean(state.suppressed);
      applyHover(state.hoveredLinkUrl || null, state.workspaceLeftOffset || 0, suppressed);
      applyToasts(state.toasts || [], suppressed);
    };
  })();
</script>
</body>
</html>`;

export function createPassiveHudWindowOptions(
  parentWindow: BaseWindow | PassiveHudHostWindowLike,
): BrowserWindowConstructorOptions {
  return {
    parent: parentWindow as BaseWindow,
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
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
      backgroundThrottling: false,
    },
  };
}

function normalizeUrl(url: string | null | undefined): string | null {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function toastsSignature(toasts: readonly ToastSnapshot[]): string {
  if (toasts.length === 0) return '';
  return toasts.map((t) => `${t.id}:${t.tone ?? ''}:${t.message}`).join('|');
}

export class PassiveHudController {
  private readonly hostWindow: BaseWindow | PassiveHudHostWindowLike;
  private readonly log: (message: string) => void;
  private readonly fadeOutHideDelayMs: number;
  private readonly createWindowFn: (
    options: BrowserWindowConstructorOptions,
  ) => PassiveHudWindowLike;

  private hudWindow: PassiveHudWindowLike | null = null;
  private loaded = false;
  private destroyed = false;
  private hostFullScreen = false;
  private hostFocused = true;
  private appliedSpaceFullScreen = false;
  private hideTimer: NodeJS.Timeout | null = null;
  private lastPushedSignature = '';
  private state: PassiveHudState = {
    hoveredLinkUrl: null,
    toasts: [],
    workspaceLeftOffset: 0,
    suppressed: false,
    resolvedTheme: 'dark',
  };

  constructor(options: PassiveHudControllerOptions) {
    this.hostWindow = options.window;
    this.log = options.log ?? ((message) => console.log(`[tilde:passive-hud] ${message}`));
    this.fadeOutHideDelayMs = options.fadeOutHideDelayMs ?? DEFAULT_FADE_OUT_HIDE_DELAY_MS;
    this.createWindowFn =
      options.createWindow ??
      ((winOptions) => new BrowserWindow(winOptions) as unknown as PassiveHudWindowLike);
    this.state = {
      ...this.state,
      resolvedTheme: options.resolvedTheme ?? 'dark',
    };
    this.hostFocused = this.readHostWindowFocused();
  }

  getWindow(): PassiveHudWindowLike | null {
    return this.hudWindow && !this.hudWindow.isDestroyed() ? this.hudWindow : null;
  }

  getState(): PassiveHudState {
    return {
      ...this.state,
      toasts: [...this.state.toasts],
    };
  }

  isVisible(): boolean {
    const win = this.getWindow();
    return Boolean(win && win.isVisible());
  }

  isClickThrough(): boolean {
    return true;
  }

  isSender(sender: WebContents): boolean {
    const win = this.getWindow();
    return Boolean(win && (win.webContents as unknown) === sender);
  }

  /** Updates the resolved theme (`'dark' | 'light'`) and pushes it to the HUD if mounted. */
  setTheme(theme: ResolvedTheme): void {
    if (this.destroyed) return;
    if (this.state.resolvedTheme === theme) return;
    this.state = {
      ...this.state,
      resolvedTheme: theme,
    };
    const win = this.getWindow();
    if (win) {
      this.pushStateToWindow(win);
    }
  }

  /**
   * Tracks whether the parent window is focused. On macOS AppKit, calling
   * `showInactive()` / ordering a child `BrowserWindow` attached via `parent`
   * pulls an unfocused parent window forward over the active window/app, so
   * the passive HUD MUST stay hidden whenever the host window is unfocused.
   */
  setHostFocused(focused: boolean): void {
    if (this.destroyed) return;
    const next = Boolean(focused);
    if (next === this.hostFocused) {
      if (!next) {
        this.hideImmediate();
      }
      return;
    }
    this.hostFocused = next;
    if (!next) {
      this.hideImmediate();
      return;
    }
    this.syncPresentation(false);
  }

  /**
   * Direct fast-path update for link hover changes from `onHoverUrlChange`.
   * Avoids triggering `MainWindow.refresh()`, `syncPanes()`, `reconcileViewStack()`,
   * or mounting `#top-popover`.
   */
  setHoveredLinkUrl(url: string | null, workspaceLeftOffset?: number): void {
    if (this.destroyed) return;
    const normalized = normalizeUrl(url);
    const nextLeft =
      typeof workspaceLeftOffset === 'number' && Number.isFinite(workspaceLeftOffset)
        ? Math.max(0, Math.round(workspaceLeftOffset))
        : this.state.workspaceLeftOffset;
    if (
      normalized === this.state.hoveredLinkUrl &&
      nextLeft === this.state.workspaceLeftOffset
    ) {
      return;
    }
    this.state = {
      ...this.state,
      hoveredLinkUrl: normalized,
      workspaceLeftOffset: nextLeft,
    };
    this.syncPresentation(false);
  }

  /**
   * Synchronizes passive HUD state (toasts, workspace left offset, and
   * suppression while modals/drags/HTML fullscreen are active).
   */
  syncState(patch: Partial<PassiveHudState>, immediateHide = false): void {
    if (this.destroyed) return;
    const nextHover =
      patch.hoveredLinkUrl !== undefined
        ? normalizeUrl(patch.hoveredLinkUrl)
        : this.state.hoveredLinkUrl;
    const nextToasts =
      patch.toasts !== undefined ? [...patch.toasts] : this.state.toasts;
    const nextLeft =
      patch.workspaceLeftOffset !== undefined && Number.isFinite(patch.workspaceLeftOffset)
        ? Math.max(0, Math.round(patch.workspaceLeftOffset))
        : this.state.workspaceLeftOffset;
    const nextSuppressed =
      patch.suppressed !== undefined ? Boolean(patch.suppressed) : this.state.suppressed;
    const nextTheme: ResolvedTheme =
      patch.resolvedTheme === 'light' || patch.resolvedTheme === 'dark'
        ? patch.resolvedTheme
        : (this.state.resolvedTheme ?? 'dark');

    const changed =
      nextHover !== this.state.hoveredLinkUrl ||
      nextLeft !== this.state.workspaceLeftOffset ||
      nextSuppressed !== this.state.suppressed ||
      nextTheme !== this.state.resolvedTheme ||
      toastsSignature(nextToasts) !== toastsSignature(this.state.toasts);

    if (!changed) return;

    this.state = {
      hoveredLinkUrl: nextHover,
      toasts: nextToasts,
      workspaceLeftOffset: nextLeft,
      suppressed: nextSuppressed,
      resolvedTheme: nextTheme,
    };
    this.syncPresentation(immediateHide || nextSuppressed);
  }

  /** Immediately clears hover URL and hides if nothing else is visible. */
  clearHover(immediate = false): void {
    if (this.destroyed) return;
    if (this.state.hoveredLinkUrl === null) return;
    this.state = {
      ...this.state,
      hoveredLinkUrl: null,
    };
    this.syncPresentation(immediate);
  }

  /** Keeps the passive HUD window 1:1 with the parent window content bounds while shown. */
  syncBounds(): void {
    const win = this.getWindow();
    if (!win || !win.isVisible()) return;
    this.syncBoundsTo(win);
  }

  /** Keeps the passive HUD window on the parent window's active macOS Space. */
  syncSpaceBehavior(isFullScreen: boolean): void {
    this.hostFullScreen = isFullScreen;
    const win = this.getWindow();
    if (win) {
      this.syncWindowSpaceBehaviorIfNeeded(win, isFullScreen);
    }
  }

  hideImmediate(): void {
    this.clearHideTimer();
    const win = this.getWindow();
    if (win && win.isVisible()) {
      try {
        win.hide();
      } catch (error) {
        this.log(`passive HUD hide failed: ${String(error)}`);
      }
    }
  }

  /**
   * Ensures the backing hidden child BrowserWindow exists and receives the
   * current theme/state without revealing any OS window or calling `showInactive()`.
   */
  prepareHiddenWindow(): PassiveHudWindowLike | null {
    if (this.destroyed || this.hostWindow.isDestroyed()) return null;
    const win = this.ensureWindow();
    this.enforceClickThrough(win);
    this.syncBoundsTo(win);
    this.pushStateToWindow(win);
    return win;
  }

  dispose(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.clearHideTimer();
    const win = this.hudWindow;
    this.hudWindow = null;
    this.loaded = false;
    if (win && !win.isDestroyed()) {
      try {
        win.destroy();
      } catch {
        // ignore
      }
    }
  }

  // ---------------------------------------------------------------- internals

  private readHostWindowFocused(): boolean {
    try {
      if (this.hostWindow.isDestroyed()) return false;
      if (typeof this.hostWindow.isFocused === 'function') {
        return Boolean(this.hostWindow.isFocused());
      }
      return true;
    } catch {
      return false;
    }
  }

  private isHostFocused(): boolean {
    if (this.hostWindow.isDestroyed()) return false;
    if (typeof this.hostWindow.isFocused === 'function') {
      try {
        return Boolean(this.hostWindow.isFocused());
      } catch {
        return false;
      }
    }
    return this.hostFocused;
  }

  private hasVisibleContent(): boolean {
    if (this.state.suppressed) return false;
    if (!this.isHostFocused()) return false;
    return Boolean(this.state.hoveredLinkUrl) || this.state.toasts.length > 0;
  }

  private syncPresentation(immediateHide: boolean): void {
    if (this.destroyed || this.hostWindow.isDestroyed()) return;

    const hostFocused = this.isHostFocused();
    const shouldShow = this.hasVisibleContent();
    if (!shouldShow || !hostFocused) {
      const existing = this.getWindow();
      if (!existing) return;
      this.pushStateToWindow(existing);
      if (!hostFocused || immediateHide || this.fadeOutHideDelayMs <= 0) {
        this.hideImmediate();
      } else {
        this.scheduleHide();
      }
      return;
    }

    this.clearHideTimer();
    const win = this.ensureWindow();
    // Always enforce click-through so mouse events NEVER get intercepted.
    this.enforceClickThrough(win);
    this.syncWindowSpaceBehaviorIfNeeded(win, this.isHostFullScreen());
    this.syncBoundsTo(win);
    const hostVisible =
      typeof (this.hostWindow as unknown as { isVisible?: () => boolean }).isVisible === 'function'
        ? (this.hostWindow as unknown as { isVisible: () => boolean }).isVisible()
        : true;
    if (hostVisible && !win.isVisible() && this.isHostFocused()) {
      try {
        // Never call `moveTop()` here: `parent: hostWindow` already orders
        // this child window directly above the focused parent on macOS, while
        // `moveTop()` risks aggressive z-order promotion during focus shifts.
        win.showInactive();
      } catch (error) {
        this.log(`passive HUD showInactive failed: ${String(error)}`);
      }
    }
    this.pushStateToWindow(win);
  }

  private ensureWindow(): PassiveHudWindowLike {
    const existing = this.getWindow();
    if (existing) return existing;

    const options = createPassiveHudWindowOptions(this.hostWindow);
    const win = this.createWindowFn(options);
    this.enforceClickThrough(win);
    this.syncWindowSpaceBehaviorIfNeeded(win, this.isHostFullScreen());
    this.syncBoundsTo(win);

    win.webContents.once('did-finish-load', () => {
      this.loaded = true;
      if (!this.destroyed && this.hudWindow === win && !win.isDestroyed()) {
        this.lastPushedSignature = '';
        this.pushStateToWindow(win);
      }
    });

    win.on('closed', () => {
      if (this.hudWindow === win) {
        this.hudWindow = null;
        this.loaded = false;
        this.lastPushedSignature = '';
      }
    });

    this.hudWindow = win;
    const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(PASSIVE_HUD_HTML)}`;
    const loadPromise = win.loadURL(dataUrl);
    if (loadPromise && typeof loadPromise.catch === 'function') {
      loadPromise.catch((error: unknown) => {
        this.log(`passive HUD loadURL failed: ${String(error)}`);
      });
    }
    return win;
  }

  private enforceClickThrough(win: PassiveHudWindowLike): void {
    if (win.isDestroyed()) return;
    try {
      win.setIgnoreMouseEvents(true, { forward: false });
    } catch (error) {
      this.log(`passive HUD setIgnoreMouseEvents failed: ${String(error)}`);
    }
  }

  private syncBoundsTo(win: PassiveHudWindowLike): void {
    if (win.isDestroyed() || this.hostWindow.isDestroyed()) return;
    try {
      const bounds = this.hostWindow.getContentBounds();
      win.setBounds({
        x: Math.round(bounds.x),
        y: Math.round(bounds.y),
        width: Math.max(0, Math.round(bounds.width)),
        height: Math.max(0, Math.round(bounds.height)),
      });
    } catch (error) {
      this.log(`passive HUD setBounds failed: ${String(error)}`);
    }
  }

  private isHostFullScreen(): boolean {
    try {
      return this.hostFullScreen || this.hostWindow.isFullScreen();
    } catch {
      return this.hostFullScreen;
    }
  }

  private syncWindowSpaceBehaviorIfNeeded(
    win: PassiveHudWindowLike,
    isFullScreen: boolean,
  ): void {
    if (!isFullScreen && !this.appliedSpaceFullScreen) return;
    applyMacSpacesBehavior(win, isFullScreen, 'overlay');
    this.appliedSpaceFullScreen = isFullScreen;
  }

  private pushStateToWindow(win: PassiveHudWindowLike): void {
    if (!this.loaded || win.isDestroyed() || win.webContents.isDestroyed()) return;
    const signature = JSON.stringify(this.state);
    if (signature === this.lastPushedSignature) return;
    this.lastPushedSignature = signature;
    try {
      const result = win.webContents.executeJavaScript(
        `window.__tildePassiveHudUpdate && window.__tildePassiveHudUpdate(${signature});`,
        false,
      );
      if (result && typeof result.catch === 'function') {
        result.catch(() => undefined);
      }
    } catch {
      // ignore
    }
  }

  private scheduleHide(): void {
    this.clearHideTimer();
    this.hideTimer = setTimeout(() => {
      this.hideTimer = null;
      if (!this.destroyed && !this.hasVisibleContent()) {
        this.hideImmediate();
      }
    }, this.fadeOutHideDelayMs);
    if (typeof this.hideTimer.unref === 'function') {
      this.hideTimer.unref();
    }
  }

  private clearHideTimer(): void {
    if (this.hideTimer) {
      clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
  }
}
