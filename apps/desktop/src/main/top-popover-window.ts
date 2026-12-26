/**
 * Top-layer floating popover & HUD overlay host.
 *
 * Hosts `packages/ui/dist/index.html#top-popover` inside a dedicated full-window
 * transparent `WebContentsView` stacked ABOVE all tiled and floating pane
 * `WebContentsView`s so popovers (Downloads, URL autocomplete, Site Info),
 * permission prompts, HTTP auth dialogs, hovered-link status bubbles, and
 * toast notifications render with zero occlusion from live Chromium web views.
 *
 * When no top-layer surface is active, the view is detached cleanly from
 * `window.contentView` so it consumes zero compositing, GPU, or hit-testing
 * overhead while idle.
 */

import * as path from 'node:path';
import { WebContentsView } from 'electron';
import type { BaseWindow, WebContents } from 'electron';
import {
  IPC_CHANNELS,
  type Rect,
  type WorkspaceSnapshot,
} from '../shared/contract';
import { SHELL_SESSION_PARTITION } from './extensions';
import { resolveUiEntryPath } from './paths';
import {
  attachRendererDiagnostics,
  createRendererDiagnostics,
  type RendererDiagnostics,
} from './renderer-diagnostics';

export interface TopPopoverControllerOptions {
  window: BaseWindow;
  preloadPath?: string;
  userAgent?: string;
  log?: (message: string) => void;
  onWebContentsCreated?: (webContents: WebContents) => void;
}

interface GuardedView {
  setBackgroundColor?: (color: string) => void;
}

function defaultShellPreloadPath(): string {
  return path.join(__dirname, '../preload/shell-preload.js');
}

function normalizeRect(rect: Rect): Rect {
  return {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.max(0, Math.round(rect.width)),
    height: Math.max(0, Math.round(rect.height)),
  };
}

function rectsEqual(a: Rect | null, b: Rect): boolean {
  return (
    a !== null &&
    a.x === b.x &&
    a.y === b.y &&
    a.width === b.width &&
    a.height === b.height
  );
}

/**
 * Returns true when at least one top-layer popover or HUD surface is active
 * in `snapshot` and requires the `#top-popover` overlay view to be mounted.
 */
export function hasActiveTopLayerSurface(snapshot: WorkspaceSnapshot): boolean {
  if (snapshot.topPopover && snapshot.topPopover.kind !== 'none') {
    return true;
  }
  if (snapshot.pendingPermission) {
    return true;
  }
  if (snapshot.pendingHttpAuth) {
    return true;
  }
  if (typeof snapshot.hoveredLinkUrl === 'string' && snapshot.hoveredLinkUrl.trim().length > 0) {
    return true;
  }
  if (Array.isArray(snapshot.toasts) && snapshot.toasts.length > 0) {
    return true;
  }
  return false;
}

export class TopPopoverController {
  readonly diagnostics: RendererDiagnostics = createRendererDiagnostics();

  private readonly window: BaseWindow;
  private readonly log: (message: string) => void;
  private readonly view: WebContentsView;

  private loaded = false;
  private mounted = false;
  private active = false;
  private disposed = false;
  private explicitBounds: Rect | null = null;
  private appliedBounds: Rect | null = null;
  private pendingSnapshot: WorkspaceSnapshot | null = null;

  constructor(options: TopPopoverControllerOptions) {
    this.window = options.window;
    this.log = options.log ?? ((message) => console.log(`[tilde:top-popover] ${message}`));

    this.view = new WebContentsView({
      webPreferences: {
        partition: SHELL_SESSION_PARTITION,
        preload: options.preloadPath ?? defaultShellPreloadPath(),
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
    if (options.userAgent) {
      try {
        wc.setUserAgent(options.userAgent);
      } catch {
        // ignore
      }
    }

    attachRendererDiagnostics(wc, 'top-popover', this.diagnostics);
    options.onWebContentsCreated?.(wc);

    wc.once('did-finish-load', () => {
      this.loaded = true;
      if (!this.disposed && this.pendingSnapshot) {
        this.push(this.pendingSnapshot);
      }
    });

    this.loadDocument();
  }

  /**
   * Synchronizes mount/detach state with the active top-layer surfaces in
   * `snapshot` and pushes the latest state to the renderer when loaded.
   * Returns true if the overlay view is currently visible/mounted.
   */
  syncActiveState(snapshot: WorkspaceSnapshot): boolean {
    if (this.disposed || this.window.isDestroyed()) return false;
    this.pendingSnapshot = snapshot;

    const shouldBeVisible =
      !snapshot.dragActive &&
      !snapshot.htmlFullScreenPaneId &&
      hasActiveTopLayerSurface(snapshot);

    if (!shouldBeVisible) {
      this.active = false;
      this.unmount();
      if (this.loaded) {
        this.push(snapshot);
      }
      return false;
    }

    this.active = true;
    const bounds = this.resolveTargetBounds();
    if (bounds.width <= 0 || bounds.height <= 0) {
      this.unmount();
      return false;
    }

    this.applyBounds(bounds);
    this.mount();
    if (this.loaded) {
      this.push(snapshot);
    }
    return this.mounted;
  }

  setBounds(rect: Rect): void {
    if (this.disposed) return;

    const normalized = normalizeRect(rect);
    this.explicitBounds = normalized;

    if (normalized.width <= 0 || normalized.height <= 0) {
      this.unmount();
      return;
    }

    this.applyBounds(normalized);
    if (this.active && !this.mounted && !this.window.isDestroyed()) {
      this.mount();
    }
  }

  syncBounds(): void {
    if (!this.mounted || this.disposed || this.window.isDestroyed()) return;
    const bounds = this.window.getContentBounds();
    this.setBounds({
      x: 0,
      y: 0,
      width: Math.max(0, bounds.width),
      height: Math.max(0, bounds.height),
    });
  }

  getView(): WebContentsView | null {
    return this.mounted ? this.view : null;
  }

  isVisible(): boolean {
    return this.mounted && !this.disposed;
  }

  isMounted(): boolean {
    return this.mounted;
  }

  getWebContents(): WebContents | null {
    if (this.disposed) return null;
    const wc = this.view.webContents;
    return wc.isDestroyed() ? null : wc;
  }

  isSender(sender: WebContents): boolean {
    return !this.disposed && sender === this.view.webContents;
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

  pushState(snapshot: WorkspaceSnapshot): void {
    if (this.disposed) return;
    this.pendingSnapshot = snapshot;
    if (this.loaded) {
      this.push(snapshot);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.active = false;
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

  private resolveTargetBounds(): Rect {
    if (this.explicitBounds) {
      return this.explicitBounds;
    }
    const bounds = this.window.getContentBounds();
    return normalizeRect({
      x: 0,
      y: 0,
      width: Math.max(0, bounds.width),
      height: Math.max(0, bounds.height),
    });
  }

  private loadDocument(): void {
    const wc = this.view.webContents;
    const devUrl = process.env.TILDE_UI_URL?.trim();
    if (devUrl) {
      const target = `${devUrl.replace(/#.*$/, '')}#top-popover`;
      void wc.loadURL(target).catch((error: unknown) => {
        this.log(`TILDE_UI_URL top-popover load failed: ${String(error)}`);
      });
      return;
    }
    const uiDist = resolveUiEntryPath('index.html');
    if (uiDist) {
      void wc.loadFile(uiDist, { hash: 'top-popover' }).catch((error: unknown) => {
        this.log(`top-popover loadFile failed: ${String(error)}`);
      });
    }
  }

  private applyBounds(rect: Rect): void {
    if (rectsEqual(this.appliedBounds, rect)) return;
    this.appliedBounds = rect;
    try {
      this.view.setBounds(rect);
    } catch (error) {
      this.log(`top-popover setBounds failed: ${String(error)}`);
    }
  }

  private mount(): void {
    if (this.mounted || this.disposed || this.window.isDestroyed()) return;
    try {
      this.window.contentView.addChildView(this.view);
      this.mounted = true;
    } catch (error) {
      this.log(`top-popover mount failed: ${String(error)}`);
    }
  }

  private unmount(): void {
    if (!this.mounted) return;
    this.mounted = false;
    if (this.window.isDestroyed()) return;
    try {
      this.window.contentView.removeChildView(this.view);
    } catch {
      // ignore
    }
  }

  private push(snapshot: WorkspaceSnapshot): void {
    const wc = this.view.webContents;
    if (wc.isDestroyed()) return;
    try {
      wc.send(IPC_CHANNELS.shell.stateChanged, snapshot);
    } catch {
      // ignore
    }
  }
}
