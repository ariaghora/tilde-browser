/**
 * Top-layer Command Bar (`⌘K`) host.
 *
 * Hosts `packages/ui/dist/command.html` in a dedicated transparent
 * `WebContentsView` stacked above all tiled pane views, auto-hide titlebars,
 * and floating pane islands. When closed, the view is detached from
 * `window.contentView` so it never intercepts pointer or scroll events on
 * underlying web content.
 *
 * Keeping the Command Bar as a top-layer `WebContentsView` inside the main
 * `BaseWindow` (rather than a separate focusable child `BrowserWindow`) keeps
 * native macOS window focus intact (no traffic-light dimming or fullscreen
 * child-window quirks) while supporting instant auto-focus, `Esc` / blur /
 * outside-click dismissal, and live workspace snapshot pushes.
 */

import { WebContentsView } from 'electron';
import type { BaseWindow, WebContents } from 'electron';
import {
  IPC_CHANNELS,
  type BookmarkEntry,
  type CommandBarSnapshot,
  type CommandHistoryEntry,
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

export interface CommandBarControllerOptions {
  window: BaseWindow;
  preloadPath: string;
  userAgent: string;
  log?: (message: string) => void;
  onWebContentsCreated?: (webContents: WebContents) => void;
  onOpenChange?: (open: boolean) => void;
  onClosed?: (restoreFocus: boolean) => void;
}

/** Matches `EXIT_DURATION_MS` in `packages/ui/src/command/CommandBar.tsx` + 15ms buffer. */
const DETACH_DELAY_MS = 135;
/** Brief guard after opening so focus handoff blur events do not immediately re-close. */
const OPEN_BLUR_GUARD_MS = 160;

/** Minimal built-in fallback page used only when `packages/ui/dist/command.html` is not built. */
export const FALLBACK_COMMAND_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  html, body { margin: 0; height: 100%; background: transparent; font-family: -apple-system, BlinkMacSystemFont, "Inter", sans-serif; color: #ededf0; }
  #backdrop { position: fixed; inset: 0; display: none; align-items: flex-start; justify-content: center; padding-top: 14vh; background: rgba(6, 7, 10, 0.36); }
  #backdrop.open { display: flex; }
  #box { width: 560px; max-width: calc(100vw - 32px); border-radius: 14px; background: rgba(20, 22, 28, 0.96); border: 1px solid rgba(255, 255, 255, 0.18); box-shadow: 0 24px 64px rgba(0, 0, 0, 0.6); padding: 12px; }
  input { width: 100%; box-sizing: border-box; background: transparent; border: 0; outline: 0; color: #ededf0; font-size: 15px; }
</style>
</head>
<body>
<div id="backdrop">
  <div id="box">
    <input id="input" type="text" placeholder="Search or enter URL..." />
  </div>
</div>
<script>
  var backdrop = document.getElementById('backdrop');
  var input = document.getElementById('input');
  var state = null;
  function render(next) {
    state = next;
    var open = Boolean(next && next.open);
    backdrop.className = open ? 'open' : '';
    if (open) {
      input.value = (next && next.initialQuery) || '';
      setTimeout(function () { input.focus(); input.select(); }, 0);
    }
  }
  backdrop.addEventListener('pointerdown', function (e) {
    if (e.target === backdrop && window.tildeCommand) window.tildeCommand.close().catch(function () {});
  });
  input.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && window.tildeCommand) {
      e.preventDefault();
      window.tildeCommand.close().catch(function () {});
    } else if (e.key === 'Enter' && window.tildeCommand && input.value.trim()) {
      e.preventDefault();
      window.tildeCommand.execute({ kind: 'navigate', input: input.value.trim(), target: e.altKey ? 'floating' : (e.metaKey || e.ctrlKey) ? 'split' : 'current' }).catch(function () {});
    }
  });
  if (window.tildeCommand) {
    window.tildeCommand.getState().then(render).catch(function () {});
    window.tildeCommand.onStateChange(render);
  }
</script>
</body>
</html>`;

function resolveDevCommandUrl(): string | null {
  const devUrl = process.env.TILDE_UI_URL?.trim();
  if (!devUrl) return null;
  try {
    return new URL('command.html', devUrl.endsWith('/') ? devUrl : `${devUrl}/`).toString();
  } catch {
    return null;
  }
}

export class CommandBarController {
  readonly diagnostics: RendererDiagnostics = createRendererDiagnostics();

  private readonly window: BaseWindow;
  private readonly log: (message: string) => void;
  private readonly onOpenChange?: (open: boolean) => void;
  private readonly onClosed?: (restoreFocus: boolean) => void;

  private readonly view: WebContentsView;
  private readonly readyPromise: Promise<void>;
  private loaded = false;
  private mounted = false;
  private openState = false;
  private disposed = false;
  private openedAt = 0;
  private appliedBounds: Rect | null = null;
  private detachTimer: NodeJS.Timeout | null = null;
  private currentState: CommandBarSnapshot | null = null;

  constructor(options: CommandBarControllerOptions) {
    this.window = options.window;
    this.log = options.log ?? ((message) => console.log(`[tilde:command] ${message}`));
    this.onOpenChange = options.onOpenChange;
    this.onClosed = options.onClosed;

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

    try {
      (this.view as unknown as { setBackgroundColor?: (color: string) => void }).setBackgroundColor?.(
        '#00000000',
      );
    } catch {
      // optional
    }

    const wc = this.view.webContents;
    try {
      wc.setUserAgent(options.userAgent);
    } catch (error) {
      this.log(`could not set command bar user agent: ${String(error)}`);
    }

    attachRendererDiagnostics(wc, 'command', this.diagnostics);
    options.onWebContentsCreated?.(wc);

    wc.on('blur', () => {
      if (!this.openState || this.disposed) return;
      if (Date.now() - this.openedAt < OPEN_BLUR_GUARD_MS) return;
      this.close({ restoreFocus: false });
    });

    this.readyPromise = new Promise<void>((resolve) => {
      let resolved = false;
      const done = (): void => {
        if (resolved) return;
        resolved = true;
        resolve();
      };
      const timer = setTimeout(done, 5000);
      if (typeof timer.unref === 'function') timer.unref();
      wc.once('did-finish-load', () => {
        clearTimeout(timer);
        this.loaded = true;
        done();
        if (this.currentState) this.push(this.currentState);
        if (this.openState) this.focusView();
      });
      wc.once('did-fail-load', () => {
        clearTimeout(timer);
        done();
      });
    });

    this.loadDocument();
  }

  getView(): WebContentsView | null {
    return this.disposed ? null : this.view;
  }

  getWebContents(): WebContents | null {
    if (this.disposed) return null;
    const wc = this.view.webContents;
    return wc.isDestroyed() ? null : wc;
  }

  isSender(sender: WebContents): boolean {
    return !this.disposed && sender === this.view.webContents;
  }

  isOpen(): boolean {
    return this.openState;
  }

  isMounted(): boolean {
    return this.mounted;
  }

  isLoaded(): boolean {
    return this.loaded;
  }

  waitForReady(): Promise<void> {
    return this.readyPromise;
  }

  getState(
    fallbackWorkspace: WorkspaceSnapshot,
    history: CommandHistoryEntry[],
    bookmarks?: BookmarkEntry[],
  ): CommandBarSnapshot {
    if (this.currentState) {
      return {
        ...this.currentState,
        workspace: fallbackWorkspace,
        history,
        ...(bookmarks ? { bookmarks } : {}),
      };
    }
    return {
      open: false,
      workspace: fallbackWorkspace,
      history,
      ...(bookmarks ? { bookmarks } : {}),
    };
  }

  open(
    workspace: WorkspaceSnapshot,
    history: CommandHistoryEntry[],
    options: { initialQuery?: string; commandsOnly?: boolean; bookmarks?: BookmarkEntry[] } = {},
  ): void {
    if (this.disposed) return;
    this.clearDetachTimer();
    const wasOpen = this.openState;
    this.openState = true;
    this.openedAt = Date.now();

    const next: CommandBarSnapshot = {
      open: true,
      workspace,
      history,
      ...(options.bookmarks ? { bookmarks: options.bookmarks } : {}),
      ...(options.initialQuery !== undefined ? { initialQuery: options.initialQuery } : {}),
      ...(options.commandsOnly === true ? { commandsOnly: true } : {}),
    };
    this.currentState = next;

    this.syncBoundsToWindow();
    this.mount();
    this.push(next);
    this.focusView();

    if (!wasOpen) {
      this.onOpenChange?.(true);
    }
  }

  close(options: { immediate?: boolean; restoreFocus?: boolean } = {}): void {
    if (this.disposed) return;
    const wasOpen = this.openState;
    const immediate = options.immediate === true;
    const restoreFocus = options.restoreFocus !== false;

    this.openState = false;
    if (this.currentState) {
      this.currentState = {
        open: false,
        workspace: this.currentState.workspace,
        history: this.currentState.history,
      };
      this.push(this.currentState);
    }

    if (wasOpen) {
      this.onOpenChange?.(false);
    }

    if (!this.mounted) {
      if (wasOpen) this.onClosed?.(restoreFocus);
      return;
    }

    this.clearDetachTimer();
    if (immediate) {
      this.unmount();
      if (wasOpen) this.onClosed?.(restoreFocus);
      return;
    }

    if (wasOpen) {
      this.onClosed?.(restoreFocus);
    }
    this.detachTimer = setTimeout(() => {
      this.detachTimer = null;
      if (this.disposed || this.openState) return;
      this.unmount();
    }, DETACH_DELAY_MS);
    if (typeof this.detachTimer.unref === 'function') this.detachTimer.unref();
  }

  syncWorkspace(
    workspace: WorkspaceSnapshot,
    history: CommandHistoryEntry[],
    bookmarks?: BookmarkEntry[],
  ): void {
    if (this.disposed) return;
    const next: CommandBarSnapshot = {
      ...(this.currentState ?? { open: this.openState }),
      open: this.openState,
      workspace,
      history,
      ...(bookmarks ? { bookmarks } : {}),
    };
    this.currentState = next;
    if (this.openState || this.mounted) {
      this.push(next);
    }
  }

  syncBounds(): void {
    if (this.disposed || !this.mounted) return;
    this.syncBoundsToWindow();
  }

  raise(): void {
    if (this.disposed || !this.mounted) return;
    try {
      this.window.contentView.addChildView(this.view);
    } catch {
      // ignore
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.openState = false;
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

  // ---------------------------------------------------------------- internals

  private loadDocument(): void {
    const wc = this.view.webContents;
    const devCommandUrl = resolveDevCommandUrl();
    if (devCommandUrl) {
      this.log(`loading command bar UI from dev URL: ${devCommandUrl}`);
      void wc.loadURL(devCommandUrl).catch((error: unknown) => {
        this.log(`command bar dev URL load failed: ${String(error)}`);
      });
      return;
    }
    const builtCommand = resolveUiEntryPath('command.html');
    if (builtCommand) {
      this.log(`loading built command bar UI: ${builtCommand}`);
      void wc.loadFile(builtCommand).catch((error: unknown) => {
        this.log(`command bar loadFile failed: ${String(error)}`);
      });
      return;
    }
    this.log('packages/ui/dist/command.html not found; loading built-in fallback command bar');
    const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(FALLBACK_COMMAND_HTML)}`;
    void wc.loadURL(dataUrl).catch((error: unknown) => {
      this.log(`fallback command bar load failed: ${String(error)}`);
    });
  }

  private syncBoundsToWindow(): void {
    if (this.window.isDestroyed()) return;
    const bounds = this.window.getContentBounds();
    const next: Rect = {
      x: 0,
      y: 0,
      width: Math.max(0, Math.round(bounds.width)),
      height: Math.max(0, Math.round(bounds.height)),
    };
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
      this.log(`command bar setBounds failed: ${String(error)}`);
    }
  }

  private mount(): void {
    if (this.window.isDestroyed()) return;
    try {
      this.window.contentView.addChildView(this.view);
      this.mounted = true;
    } catch (error) {
      this.log(`command bar mount failed: ${String(error)}`);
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

  private focusView(): void {
    const wc = this.view.webContents;
    if (wc.isDestroyed()) return;
    try {
      wc.focus();
    } catch {
      // ignore
    }
  }

  private push(snapshot: CommandBarSnapshot): void {
    const wc = this.view.webContents;
    if (wc.isDestroyed()) return;
    try {
      wc.send(IPC_CHANNELS.command.stateChanged, snapshot);
    } catch (error) {
      this.log(`command bar state send failed: ${String(error)}`);
    }
  }

  private clearDetachTimer(): void {
    if (this.detachTimer) {
      clearTimeout(this.detachTimer);
      this.detachTimer = null;
    }
  }
}
