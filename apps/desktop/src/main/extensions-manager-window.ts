/**
 * Top-layer Extensions Manager popover host.
 *
 * Hosts `packages/ui/dist/index.html#extensions-manager` (`ExtensionsManagerHostApp`)
 * inside a dedicated full-window transparent `WebContentsView` stacked ABOVE all
 * tiled and floating pane `WebContentsView`s so the Extensions Manager popover
 * is never occluded by live Chromium web pages.
 *
 * When closed, the view is detached from `window.contentView` so it consumes
 * zero compositing or pointer hit-testing overhead.
 */

import { WebContentsView } from 'electron';
import type { BaseWindow, WebContents } from 'electron';
import {
  IPC_CHANNELS,
  type ExtensionsManagerSnapshot,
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

export interface ExtensionsManagerControllerOptions {
  window: BaseWindow;
  preloadPath: string;
  userAgent: string;
  log?: (message: string) => void;
  onWebContentsCreated?: (webContents: WebContents) => void;
}

interface GuardedView {
  setBackgroundColor?: (color: string) => void;
}

export class ExtensionsManagerController {
  readonly diagnostics: RendererDiagnostics = createRendererDiagnostics();

  private readonly window: BaseWindow;
  private readonly log: (message: string) => void;
  private readonly view: WebContentsView;

  private loaded = false;
  private mounted = false;
  private disposed = false;
  private appliedSize: { width: number; height: number } | null = null;
  private pendingSnapshot: WorkspaceSnapshot | null = null;

  constructor(options: ExtensionsManagerControllerOptions) {
    this.window = options.window;
    this.log = options.log ?? ((message) => console.log(`[tilde:ext-manager] ${message}`));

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
      // optional on this Electron build
    }

    const wc = this.view.webContents;
    try {
      wc.setUserAgent(options.userAgent);
    } catch {
      // ignore
    }

    attachRendererDiagnostics(wc, 'extensions-manager', this.diagnostics);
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

  focus(): void {
    const wc = this.getWebContents();
    if (!wc || !this.mounted) return;
    try {
      wc.focus();
    } catch {
      // ignore
    }
  }

  sync(snapshot: WorkspaceSnapshot): void {
    if (this.disposed || this.window.isDestroyed()) return;
    this.pendingSnapshot = snapshot;

    const manager: ExtensionsManagerSnapshot | null | undefined = snapshot.extensionsManager;
    if (!manager || !manager.open || snapshot.dragActive || snapshot.commandBarOpen) {
      this.unmount();
      if (this.loaded) this.push(snapshot);
      return;
    }

    const bounds = this.window.getContentBounds();
    const width = Math.max(0, bounds.width);
    const height = Math.max(0, bounds.height);
    if (width <= 0 || height <= 0) {
      this.unmount();
      return;
    }

    this.applySize(width, height);
    this.mount();
    if (this.loaded) {
      this.push(snapshot);
    }
  }

  syncBounds(): void {
    if (!this.mounted || this.disposed || this.window.isDestroyed()) return;
    const bounds = this.window.getContentBounds();
    this.applySize(Math.max(0, bounds.width), Math.max(0, bounds.height));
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
      const target = `${devUrl.replace(/#.*$/, '')}#extensions-manager`;
      void wc.loadURL(target).catch((error: unknown) => {
        this.log(`TILDE_UI_URL extensions-manager load failed: ${String(error)}`);
      });
      return;
    }
    const uiDist = resolveUiEntryPath('index.html');
    if (uiDist) {
      void wc.loadFile(uiDist, { hash: 'extensions-manager' }).catch((error: unknown) => {
        this.log(`extensions-manager loadFile failed: ${String(error)}`);
      });
    }
  }

  private applySize(width: number, height: number): void {
    const prev = this.appliedSize;
    if (prev && prev.width === width && prev.height === height) return;
    this.appliedSize = { width, height };
    const rect: Rect = { x: 0, y: 0, width, height };
    try {
      this.view.setBounds(rect);
    } catch (error) {
      this.log(`extensions-manager setBounds failed: ${String(error)}`);
    }
  }

  private mount(): void {
    if (this.mounted || this.disposed || this.window.isDestroyed()) return;
    try {
      this.window.contentView.addChildView(this.view);
      this.mounted = true;
    } catch (error) {
      this.log(`extensions-manager mount failed: ${String(error)}`);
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
