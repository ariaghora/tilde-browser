/**
 * Top-layer Settings (`⌘,`) overlay host.
 *
 * Hosts `packages/ui/dist/index.html#settings` inside a dedicated full-window
 * transparent `WebContentsView` stacked ABOVE all tiled and floating pane
 * `WebContentsView`s so Settings never suffers occlusion from live Chromium
 * web pages.
 *
 * When closed, the view is detached from `window.contentView` so it consumes
 * zero compositing, GPU, or pointer hit-testing overhead.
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

export const DEFAULT_SETTINGS_SECTION = 'general';

export interface SettingsOverlayControllerOptions {
  window: BaseWindow;
  preloadPath?: string;
  userAgent?: string;
  log?: (message: string) => void;
  onWebContentsCreated?: (webContents: WebContents) => void;
  onOpenChange?: (open: boolean, section: string) => void;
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

export class SettingsOverlayController {
  readonly diagnostics: RendererDiagnostics = createRendererDiagnostics();

  private readonly window: BaseWindow;
  private readonly log: (message: string) => void;
  private readonly onOpenChange?: (open: boolean, section: string) => void;
  private readonly view: WebContentsView;

  private loaded = false;
  private mounted = false;
  private openState = false;
  private disposed = false;
  private section: string = DEFAULT_SETTINGS_SECTION;
  private explicitBounds: Rect | null = null;
  private appliedBounds: Rect | null = null;
  private pendingSnapshot: WorkspaceSnapshot | null = null;

  constructor(options: SettingsOverlayControllerOptions) {
    this.window = options.window;
    this.log = options.log ?? ((message) => console.log(`[tilde:settings] ${message}`));
    this.onOpenChange = options.onOpenChange;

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

    attachRendererDiagnostics(wc, 'settings', this.diagnostics);
    options.onWebContentsCreated?.(wc);

    wc.once('did-finish-load', () => {
      this.loaded = true;
      if (this.disposed) return;
      if (this.pendingSnapshot) {
        this.push(this.pendingSnapshot);
      }
      if (this.openState && this.mounted) {
        this.focus();
      }
    });

    this.loadDocument();
  }

  open(section?: string): void {
    if (this.disposed || this.window.isDestroyed()) return;

    const prevSection = this.section;
    if (typeof section === 'string' && section.trim().length > 0) {
      this.section = section.trim();
    }
    const wasOpen = this.openState;
    this.openState = true;

    const bounds = this.resolveTargetBounds();
    if (bounds.width > 0 && bounds.height > 0) {
      this.applyBounds(bounds);
      this.mount();
      this.focus();
    } else {
      this.unmount();
    }

    if (this.pendingSnapshot) {
      const nextSnapshot: WorkspaceSnapshot = {
        ...this.pendingSnapshot,
        settingsOpen: true,
        settingsSection: this.section,
      };
      this.pendingSnapshot = nextSnapshot;
      if (this.loaded) {
        this.push(nextSnapshot);
      }
    }

    if (!wasOpen || prevSection !== this.section) {
      this.onOpenChange?.(true, this.section);
    }
  }

  close(): void {
    if (this.disposed) return;

    const wasOpen = this.openState;
    this.openState = false;
    this.unmount();

    if (this.pendingSnapshot) {
      const nextSnapshot: WorkspaceSnapshot = {
        ...this.pendingSnapshot,
        settingsOpen: false,
        settingsSection: this.section,
      };
      this.pendingSnapshot = nextSnapshot;
      if (this.loaded) {
        this.push(nextSnapshot);
      }
    }

    if (wasOpen) {
      this.onOpenChange?.(false, this.section);
    }
  }

  isOpen(): boolean {
    return this.openState && !this.disposed;
  }

  getSection(): string {
    return this.section;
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
    if (this.openState && !this.mounted && !this.window.isDestroyed()) {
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

  getWebContents(): WebContents | null {
    if (this.disposed) return null;
    const wc = this.view.webContents;
    return wc.isDestroyed() ? null : wc;
  }

  isSender(sender: WebContents): boolean {
    return !this.disposed && sender === this.view.webContents;
  }

  isMounted(): boolean {
    return this.mounted;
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
    this.openState = false;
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
      const target = `${devUrl.replace(/#.*$/, '')}#settings`;
      void wc.loadURL(target).catch((error: unknown) => {
        this.log(`TILDE_UI_URL settings load failed: ${String(error)}`);
      });
      return;
    }
    const uiDist = resolveUiEntryPath('index.html');
    if (uiDist) {
      void wc.loadFile(uiDist, { hash: 'settings' }).catch((error: unknown) => {
        this.log(`settings loadFile failed: ${String(error)}`);
      });
    }
  }

  private applyBounds(rect: Rect): void {
    if (rectsEqual(this.appliedBounds, rect)) return;
    this.appliedBounds = rect;
    try {
      this.view.setBounds(rect);
    } catch (error) {
      this.log(`settings setBounds failed: ${String(error)}`);
    }
  }

  private mount(): void {
    if (this.mounted || this.disposed || this.window.isDestroyed()) return;
    try {
      this.window.contentView.addChildView(this.view);
      this.mounted = true;
    } catch (error) {
      this.log(`settings mount failed: ${String(error)}`);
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
