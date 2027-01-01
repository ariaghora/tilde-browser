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
  type CommandExecutionRequest,
  type CommandHistoryEntry,
  type Rect,
  type ResolvedTheme,
  type SwapDirection,
  type WorkspaceSnapshot,
} from '../shared/contract';
import { SHELL_SESSION_PARTITION } from './extensions';
import { resolveUiEntryPath } from './paths';
import {
  attachRendererDiagnostics,
  createRendererDiagnostics,
  type RendererDiagnostics,
} from './renderer-diagnostics';

export type CommandBarActionId =
  | 'toggle-tab-bar'
  | 'toggle-tab-bar-orientation'
  | 'toggle-pane-header-autohide'
  | 'float-active-pane'
  | 'dock-active-pane'
  | 'split-right'
  | 'split-down'
  | 'new-tab'
  | 'new-window'
  | 'close-window'
  | 'focus-url'
  | 'reload-pane'
  | 'hard-reload-pane'
  | 'devtools-companion-split'
  | 'devtools-detached'
  | 'toggle-bookmark'
  | 'reopen-closed'
  | 'close-pane'
  | 'open-settings'
  | 'clear-current-site-data'
  | 'clear-browsing-data'
  | 'toggle-zoom-pane'
  | 'equalize-splits'
  | 'rotate-split'
  | 'swap-pane-left'
  | 'swap-pane-right'
  | 'swap-pane-up'
  | 'swap-pane-down'
  | 'duplicate-pane'
  | 'duplicate-tab'
  | 'rename-tab'
  | 'toggle-pin-tab'
  | 'print-pane'
  | 'view-source'
  | 'copy-url'
  | 'sleep-pane'
  | 'wake-pane'
  | 'sleep-inactive-panes'
  | 'switch-profile'
  | 'new-profile-window'
  | 'manage-profiles'
  | 'check-for-updates'
  | 'install-update'
  | 'open-passwords-settings'
  | 'generate-password'
  | 'translate-page'
  | 'toggle-bilingual-translation'
  | 'show-original-page';

export const COMMAND_BAR_ACTION_IDS: readonly CommandBarActionId[] = Object.freeze([
  'toggle-tab-bar',
  'toggle-tab-bar-orientation',
  'toggle-pane-header-autohide',
  'float-active-pane',
  'dock-active-pane',
  'split-right',
  'split-down',
  'new-tab',
  'new-window',
  'close-window',
  'focus-url',
  'reload-pane',
  'hard-reload-pane',
  'devtools-companion-split',
  'devtools-detached',
  'toggle-bookmark',
  'reopen-closed',
  'close-pane',
  'open-settings',
  'clear-current-site-data',
  'clear-browsing-data',
  'toggle-zoom-pane',
  'equalize-splits',
  'rotate-split',
  'swap-pane-left',
  'swap-pane-right',
  'swap-pane-up',
  'swap-pane-down',
  'duplicate-pane',
  'duplicate-tab',
  'rename-tab',
  'toggle-pin-tab',
  'print-pane',
  'view-source',
  'copy-url',
  'sleep-pane',
  'wake-pane',
  'sleep-inactive-panes',
  'switch-profile',
  'new-profile-window',
  'manage-profiles',
  'check-for-updates',
  'install-update',
  'open-passwords-settings',
  'generate-password',
  'translate-page',
  'toggle-bilingual-translation',
  'show-original-page',
]);

export interface CommandBarActionHandlers {
  toggleTabBar?: () => void;
  toggleTabBarOrientation?: () => void;
  togglePaneHeaderAutoHide?: () => void;
  floatActivePane?: () => void;
  dockActivePane?: () => void;
  splitRight?: () => void;
  splitDown?: () => void;
  newTab?: () => void;
  newWindow?: () => void;
  closeWindow?: () => void;
  focusUrl?: () => void;
  reloadPane?: () => void;
  hardReloadPane?: () => void;
  devToolsCompanionSplit?: () => void;
  devToolsDetached?: () => void;
  toggleBookmark?: () => void;
  reopenClosed?: () => void;
  closePane?: () => void;
  openSettings?: (section?: string) => void;
  clearCurrentSiteData?: () => void;
  clearBrowsingData?: () => void;
  toggleZoomPane?: () => void;
  equalizeSplits?: () => void;
  rotateSplit?: () => void;
  swapPane?: (direction: SwapDirection) => void;
  duplicatePane?: () => void;
  duplicateTab?: () => void;
  renameTab?: () => void;
  togglePinTab?: () => void;
  printPane?: () => void;
  viewSource?: () => void;
  copyUrl?: () => void;
  sleepPane?: () => void;
  wakePane?: () => void;
  sleepInactivePanes?: () => void;
  switchProfile?: () => void;
  newProfileWindow?: () => void;
  manageProfiles?: () => void;
  checkForUpdates?: () => void;
  installUpdate?: () => void;
  openPasswordsSettings?: () => void;
  generatePassword?: () => void;
  translatePage?: () => void;
  toggleBilingualTranslation?: () => void;
  showOriginalPage?: () => void;
}

export interface CommandBarActionResult {
  handled: boolean;
  /** False when the action intentionally moves focus away from the active pane. */
  restoreFocus: boolean;
}

/**
 * Dispatches a Command Bar `actionId` against `handlers`, returning whether
 * the action was recognized and whether focus should return to the active pane.
 */
export function executeCommandBarAction(
  actionId: string,
  handlers: CommandBarActionHandlers,
): CommandBarActionResult {
  switch (actionId) {
    case 'toggle-tab-bar':
      handlers.toggleTabBar?.();
      return { handled: true, restoreFocus: true };
    case 'toggle-tab-bar-orientation':
      handlers.toggleTabBarOrientation?.();
      return { handled: true, restoreFocus: true };
    case 'toggle-pane-header-autohide':
      handlers.togglePaneHeaderAutoHide?.();
      return { handled: true, restoreFocus: true };
    case 'float-active-pane':
      handlers.floatActivePane?.();
      return { handled: true, restoreFocus: true };
    case 'dock-active-pane':
      handlers.dockActivePane?.();
      return { handled: true, restoreFocus: true };
    case 'split-right':
      handlers.splitRight?.();
      return { handled: true, restoreFocus: false };
    case 'split-down':
      handlers.splitDown?.();
      return { handled: true, restoreFocus: false };
    case 'new-tab':
      handlers.newTab?.();
      return { handled: true, restoreFocus: false };
    case 'new-window':
      handlers.newWindow?.();
      return { handled: true, restoreFocus: false };
    case 'close-window':
      handlers.closeWindow?.();
      return { handled: true, restoreFocus: false };
    case 'focus-url':
      handlers.focusUrl?.();
      return { handled: true, restoreFocus: false };
    case 'reload-pane':
      handlers.reloadPane?.();
      return { handled: true, restoreFocus: true };
    case 'hard-reload-pane':
      handlers.hardReloadPane?.();
      return { handled: true, restoreFocus: true };
    case 'devtools-companion-split':
      handlers.devToolsCompanionSplit?.();
      return { handled: true, restoreFocus: false };
    case 'devtools-detached':
      handlers.devToolsDetached?.();
      return { handled: true, restoreFocus: false };
    case 'toggle-bookmark':
      handlers.toggleBookmark?.();
      return { handled: true, restoreFocus: true };
    case 'reopen-closed':
      handlers.reopenClosed?.();
      return { handled: true, restoreFocus: false };
    case 'close-pane':
      handlers.closePane?.();
      return { handled: true, restoreFocus: true };
    case 'open-settings':
      handlers.openSettings?.('general');
      return { handled: true, restoreFocus: false };
    case 'clear-current-site-data':
      handlers.clearCurrentSiteData?.();
      return { handled: true, restoreFocus: true };
    case 'clear-browsing-data':
      handlers.clearBrowsingData?.();
      return { handled: true, restoreFocus: false };
    case 'toggle-zoom-pane':
      handlers.toggleZoomPane?.();
      return { handled: true, restoreFocus: true };
    case 'equalize-splits':
      handlers.equalizeSplits?.();
      return { handled: true, restoreFocus: true };
    case 'rotate-split':
      handlers.rotateSplit?.();
      return { handled: true, restoreFocus: true };
    case 'swap-pane-left':
      handlers.swapPane?.('left');
      return { handled: true, restoreFocus: true };
    case 'swap-pane-right':
      handlers.swapPane?.('right');
      return { handled: true, restoreFocus: true };
    case 'swap-pane-up':
      handlers.swapPane?.('up');
      return { handled: true, restoreFocus: true };
    case 'swap-pane-down':
      handlers.swapPane?.('down');
      return { handled: true, restoreFocus: true };
    case 'duplicate-pane':
      handlers.duplicatePane?.();
      return { handled: true, restoreFocus: false };
    case 'duplicate-tab':
      handlers.duplicateTab?.();
      return { handled: true, restoreFocus: false };
    case 'rename-tab':
      handlers.renameTab?.();
      return { handled: true, restoreFocus: false };
    case 'toggle-pin-tab':
      handlers.togglePinTab?.();
      return { handled: true, restoreFocus: true };
    case 'print-pane':
      handlers.printPane?.();
      return { handled: true, restoreFocus: false };
    case 'view-source':
      handlers.viewSource?.();
      return { handled: true, restoreFocus: false };
    case 'copy-url':
      handlers.copyUrl?.();
      return { handled: true, restoreFocus: true };
    case 'sleep-pane':
      handlers.sleepPane?.();
      return { handled: true, restoreFocus: false };
    case 'wake-pane':
      handlers.wakePane?.();
      return { handled: true, restoreFocus: true };
    case 'sleep-inactive-panes':
      handlers.sleepInactivePanes?.();
      return { handled: true, restoreFocus: true };
    case 'switch-profile':
      handlers.switchProfile?.();
      return { handled: true, restoreFocus: false };
    case 'new-profile-window':
      handlers.newProfileWindow?.();
      return { handled: true, restoreFocus: false };
    case 'manage-profiles':
      handlers.manageProfiles?.();
      return { handled: true, restoreFocus: false };
    case 'check-for-updates':
      handlers.checkForUpdates?.();
      return { handled: true, restoreFocus: false };
    case 'install-update':
      handlers.installUpdate?.();
      return { handled: true, restoreFocus: false };
    case 'open-passwords-settings':
      handlers.openPasswordsSettings?.();
      return { handled: true, restoreFocus: false };
    case 'generate-password':
      handlers.generatePassword?.();
      return { handled: true, restoreFocus: true };
    case 'translate-page':
      handlers.translatePage?.();
      return { handled: true, restoreFocus: true };
    case 'toggle-bilingual-translation':
      handlers.toggleBilingualTranslation?.();
      return { handled: true, restoreFocus: true };
    case 'show-original-page':
      handlers.showOriginalPage?.();
      return { handled: true, restoreFocus: true };
    default:
      return { handled: false, restoreFocus: true };
  }
}

export interface CommandBarControllerOptions {
  window: BaseWindow;
  preloadPath: string;
  userAgent: string;
  log?: (message: string) => void;
  onWebContentsCreated?: (webContents: WebContents) => void;
  onOpenChange?: (open: boolean) => void;
  onClosed?: (restoreFocus: boolean) => void;
  resolvedTheme?: ResolvedTheme;
}

/** Matches `EXIT_DURATION_MS` in `packages/ui/src/command/CommandBar.tsx` + 15ms buffer. */
const DETACH_DELAY_MS = 85;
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
  html[data-theme="light"], html[data-theme="light"] body { color: #1d1d1f; }
  html[data-theme="light"] #backdrop { background: rgba(0, 0, 0, 0.28); }
  html[data-theme="light"] #box { background: rgba(249, 249, 251, 0.96); border-color: rgba(0, 0, 0, 0.12); box-shadow: 0 20px 50px rgba(0, 0, 0, 0.18), 0 2px 8px rgba(0, 0, 0, 0.10); }
  html[data-theme="light"] input { color: #1d1d1f; }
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
    var theme = next && (next.resolvedTheme || (next.workspace && next.workspace.resolvedTheme));
    if (theme === 'light' || theme === 'dark') {
      document.documentElement.dataset.theme = theme;
    }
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
  private resolvedTheme: ResolvedTheme;

  constructor(options: CommandBarControllerOptions) {
    this.window = options.window;
    this.log = options.log ?? ((message) => console.log(`[tilde:command] ${message}`));
    this.onOpenChange = options.onOpenChange;
    this.onClosed = options.onClosed;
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

  /** Updates the resolved theme (`'dark' | 'light'`) and pushes an updated snapshot. */
  setTheme(theme: ResolvedTheme): void {
    if (this.disposed || this.resolvedTheme === theme) return;
    this.resolvedTheme = theme;
    if (this.currentState) {
      this.currentState = {
        ...this.currentState,
        resolvedTheme: theme,
        workspace: {
          ...this.currentState.workspace,
          resolvedTheme: theme,
        },
      };
      if (this.loaded) {
        this.push(this.currentState);
      }
    } else if (this.loaded && !this.view.webContents.isDestroyed()) {
      const wc = this.view.webContents;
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
  }

  getState(
    fallbackWorkspace: WorkspaceSnapshot,
    history: CommandHistoryEntry[],
    bookmarks?: BookmarkEntry[],
  ): CommandBarSnapshot {
    const resolvedTheme = fallbackWorkspace.resolvedTheme ?? this.resolvedTheme;
    if (this.currentState) {
      return {
        ...this.currentState,
        resolvedTheme,
        workspace: fallbackWorkspace,
        history,
        ...(bookmarks ? { bookmarks } : {}),
      };
    }
    return {
      open: false,
      resolvedTheme,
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

    const resolvedTheme = workspace.resolvedTheme ?? this.resolvedTheme;
    const next: CommandBarSnapshot = {
      open: true,
      resolvedTheme,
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
        resolvedTheme: this.currentState.resolvedTheme ?? this.resolvedTheme,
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
    const resolvedTheme = workspace.resolvedTheme ?? this.resolvedTheme;
    const next: CommandBarSnapshot = {
      ...(this.currentState ?? { open: this.openState }),
      open: this.openState,
      resolvedTheme,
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

  /** Executes an action-kind `CommandExecutionRequest` via `executeCommandBarAction`. */
  executeAction(
    request: CommandExecutionRequest,
    handlers: CommandBarActionHandlers,
  ): CommandBarActionResult {
    if (request.kind !== 'action' || !request.actionId) {
      return { handled: false, restoreFocus: true };
    }
    return executeCommandBarAction(request.actionId, handlers);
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
