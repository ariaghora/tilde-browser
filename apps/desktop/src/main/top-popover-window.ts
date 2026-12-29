/**
 * Top-layer floating interactive popover & modal overlay host.
 *
 * Hosts `packages/ui/dist/index.html#top-popover` inside a dedicated transparent
 * `WebContentsView` stacked ABOVE all tiled and floating pane `WebContentsView`s
 * ONLY for interactive top-layer surfaces:
 * - Full-window bounds strictly for backdrop-dismissed interactive popovers
 *   (Downloads, URL autocomplete, Site Info, Tab Context Menu, Tab Group Menu,
 *   Pane DevTools Menu, Pane Overflow Menu, Tab Bar Overflow Menu, Profile
 *   Switcher, Password Autofill, Translation), modal HTTP Basic Auth dialogs,
 *   and Chrome Web Store extension install confirmation sheets (`pendingExtensionInstall`).
 * - Tight compact top-center pill bounds when ONLY a `pendingPermission` prompt
 *   is visible, so the rest of the web page stays 100% clickable and hoverable.
 *
 * Passive non-blocking HUD surfaces (`hoveredLinkUrl`, `toasts`) NEVER mount
 * `#top-popover`; they are hosted in `PassiveHudController` (click-through child
 * `BrowserWindow`) so hovering links or displaying toasts never intercepts
 * native AppKit pointer events over live web panes.
 *
 * When no interactive top-layer surface is active, the view is detached cleanly from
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
 * Returns true ONLY when an interactive modal/backdrop-dismissed overlay
 * requires `#top-popover` to cover the full window content area.
 */
export function requiresFullWindowTopLayerSurface(snapshot: WorkspaceSnapshot): boolean {
  if (snapshot.topPopover && snapshot.topPopover.kind !== 'none') {
    return true;
  }
  if (snapshot.pendingHttpAuth) {
    return true;
  }
  if (snapshot.pendingExtensionInstall) {
    return true;
  }
  if (snapshot.pendingWebAuthnAccountPrompt) {
    return true;
  }
  if (snapshot.pendingWebAuthnHybridPrompt) {
    return true;
  }
  if (snapshot.pendingPermission && snapshot.pendingPasswordSavePrompt) {
    return true;
  }
  return false;
}

/**
 * Returns true when at least one interactive top-layer surface is active
 * in `snapshot` and requires `#top-popover` to be mounted.
 *
 * Passive surfaces (`hoveredLinkUrl`, `toasts`) intentionally return `false`
 * so hovering a link or showing a toast NEVER mounts a hit-blocking
 * `WebContentsView` over web panes.
 */
export function hasActiveTopLayerSurface(snapshot: WorkspaceSnapshot): boolean {
  if (requiresFullWindowTopLayerSurface(snapshot)) {
    return true;
  }
  if (snapshot.pendingPermission) {
    return true;
  }
  if (snapshot.pendingPasswordSavePrompt) {
    return true;
  }
  return false;
}

const PERMISSION_OVERLAY_MAX_WIDTH = 580;
const PERMISSION_OVERLAY_MIN_WIDTH = 320;
const PERMISSION_OVERLAY_HEIGHT = 96;
const PERMISSION_OVERLAY_MARGIN = 8;

const PASSWORD_SAVE_OVERLAY_MAX_WIDTH = 336;
const PASSWORD_SAVE_OVERLAY_MIN_WIDTH = 256;
const PASSWORD_SAVE_OVERLAY_PADDING = 24;
const PASSWORD_SAVE_OVERLAY_HEIGHT = 290;

/**
 * Computes tight compact bounds strictly enclosing the top-center permission
 * prompt pill for `snapshot.pendingPermission`, leaving the rest of the web
 * page completely clickable, scrollable, and hoverable.
 */
export function computePermissionOverlayBounds(
  snapshot: WorkspaceSnapshot,
  windowSize: { width: number; height: number },
): Rect {
  const winW = Math.max(0, Math.round(windowSize.width));
  const winH = Math.max(0, Math.round(windowSize.height));
  if (winW <= 0 || winH <= 0) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }

  const width = Math.min(
    PERMISSION_OVERLAY_MAX_WIDTH,
    Math.max(Math.min(PERMISSION_OVERLAY_MIN_WIDTH, winW), winW - PERMISSION_OVERLAY_MARGIN * 2),
  );
  const height = Math.min(PERMISSION_OVERLAY_HEIGHT, winH);

  const paneId = snapshot.pendingPermission?.paneId;
  const pane =
    snapshot.panes.find((candidate) => candidate.id === paneId) ??
    (snapshot.floatingPanes ?? []).find((candidate) => candidate.id === paneId) ??
    null;

  const anchorRect = pane ? (pane.contentRect ?? pane.rect) : snapshot.workspaceRect;
  const centerX = anchorRect ? anchorRect.x + anchorRect.width / 2 : winW / 2;
  const maxX = Math.max(0, winW - width);
  const minX = Math.min(PERMISSION_OVERLAY_MARGIN, maxX);
  const x = Math.max(minX, Math.min(Math.max(minX, winW - width - PERMISSION_OVERLAY_MARGIN), Math.round(centerX - width / 2)));
  const rawY = anchorRect ? Math.round(anchorRect.y) : 0;
  const y = Math.max(0, Math.min(rawY, Math.max(0, winH - height)));

  return normalizeRect({ x, y, width, height });
}

/**
 * Translates `snapshot` into the local coordinate space of a compact
 * permission-only `#top-popover` view so `TopPopoverHost`'s
 * `computePermissionPillStyle` centers the pill cleanly inside `compactBounds`
 * without clipping and without rendering passive hover/toast HUD elements.
 */
export function buildLocalizedPermissionSnapshot(
  snapshot: WorkspaceSnapshot,
  compactBounds: Rect,
): WorkspaceSnapshot {
  const localRect: Rect = {
    x: 0,
    y: 0,
    width: compactBounds.width,
    height: compactBounds.height,
  };
  const targetPaneId = snapshot.pendingPermission?.paneId;
  return {
    ...snapshot,
    hoveredLinkUrl: null,
    toasts: [],
    workspaceRect: localRect,
    panes: snapshot.panes.map((pane) =>
      pane.id === targetPaneId
        ? { ...pane, rect: localRect, contentRect: localRect }
        : pane,
    ),
    floatingPanes: (snapshot.floatingPanes ?? []).map((pane) =>
      pane.id === targetPaneId
        ? { ...pane, rect: localRect, contentRect: localRect }
        : pane,
    ),
  };
}

/**
 * Computes tight compact bounds strictly enclosing the non-blocking top-right
 * password save/update prompt card for `snapshot.pendingPasswordSavePrompt`,
 * leaving the rest of the web page clickable, scrollable, and hoverable.
 */
export function computePasswordSavePromptOverlayBounds(
  snapshot: WorkspaceSnapshot,
  windowSize: { width: number; height: number },
): Rect {
  const winW = Math.max(0, Math.round(windowSize.width));
  const winH = Math.max(0, Math.round(windowSize.height));
  if (winW <= 0 || winH <= 0) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }

  const cardWidth = Math.min(
    PASSWORD_SAVE_OVERLAY_MAX_WIDTH,
    Math.max(PASSWORD_SAVE_OVERLAY_MIN_WIDTH, winW - PERMISSION_OVERLAY_MARGIN * 2),
  );
  const width = Math.min(winW, cardWidth + PASSWORD_SAVE_OVERLAY_PADDING);
  const height = Math.min(winH, PASSWORD_SAVE_OVERLAY_HEIGHT);

  const paneId = snapshot.pendingPasswordSavePrompt?.paneId;
  const pane =
    snapshot.panes.find((candidate) => candidate.id === paneId) ??
    (snapshot.floatingPanes ?? []).find((candidate) => candidate.id === paneId) ??
    null;

  const hostRect = pane ? (pane.contentRect ?? pane.rect) : snapshot.workspaceRect;
  const preferredX = hostRect ? Math.round(hostRect.x + hostRect.width - width) : Math.round(winW - width);
  const x = Math.max(0, Math.min(preferredX, Math.max(0, winW - width)));
  const preferredY = hostRect ? Math.round(hostRect.y) : 0;
  const y = Math.max(0, Math.min(preferredY, Math.max(0, winH - height)));

  return normalizeRect({ x, y, width, height });
}

/**
 * Translates `snapshot` into the local coordinate space of a compact
 * password-save-prompt `#top-popover` view so `TopPasswordSavePrompt`
 * anchors cleanly at top-right inside `compactBounds`.
 */
export function buildLocalizedPasswordSavePromptSnapshot(
  snapshot: WorkspaceSnapshot,
  compactBounds: Rect,
): WorkspaceSnapshot {
  const localRect: Rect = {
    x: 0,
    y: 0,
    width: compactBounds.width,
    height: compactBounds.height,
  };
  const targetPaneId = snapshot.pendingPasswordSavePrompt?.paneId;
  return {
    ...snapshot,
    hoveredLinkUrl: null,
    toasts: [],
    workspaceRect: localRect,
    panes: snapshot.panes.map((pane) =>
      pane.id === targetPaneId ? { ...pane, rect: localRect, contentRect: localRect } : pane,
    ),
    floatingPanes: (snapshot.floatingPanes ?? []).map((pane) =>
      pane.id === targetPaneId ? { ...pane, rect: localRect, contentRect: localRect } : pane,
    ),
  };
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

    try {
      if (!this.window.isDestroyed()) {
        const initialBounds = this.resolveTargetBounds(null);
        if (initialBounds.width > 0 && initialBounds.height > 0) {
          this.applyBounds(initialBounds);
        }
      }
    } catch {
      // ignore
    }

    wc.once('did-finish-load', () => {
      this.loaded = true;
      if (!this.disposed && this.pendingSnapshot) {
        const bounds = this.appliedBounds ?? this.resolveTargetBounds(this.pendingSnapshot);
        this.push(this.prepareSnapshotForView(this.pendingSnapshot, bounds));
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
    const bounds = this.resolveTargetBounds(snapshot);
    if (bounds.width <= 0 || bounds.height <= 0) {
      this.unmount();
      return false;
    }

    this.applyBounds(bounds);
    this.mount();
    if (this.loaded) {
      this.push(this.prepareSnapshotForView(snapshot, bounds));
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
    const snapshot = this.pendingSnapshot;
    if (!snapshot) return;
    this.explicitBounds = null;
    const target = this.resolveTargetBounds(snapshot);
    if (target.width <= 0 || target.height <= 0) {
      this.unmount();
      return;
    }
    this.applyBounds(target);
    if (
      this.loaded &&
      !requiresFullWindowTopLayerSurface(snapshot) &&
      (snapshot.pendingPermission || snapshot.pendingPasswordSavePrompt)
    ) {
      this.push(this.prepareSnapshotForView(snapshot, target));
    }
  }

  getAppliedBounds(): Rect | null {
    return this.appliedBounds ? { ...this.appliedBounds } : null;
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
    if (this.loaded && this.mounted) {
      const bounds = this.appliedBounds ?? this.resolveTargetBounds(snapshot);
      this.push(this.prepareSnapshotForView(snapshot, bounds));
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

  private resolveTargetBounds(snapshot?: WorkspaceSnapshot | null): Rect {
    const winBounds = this.window.getContentBounds();
    const windowSize = {
      width: Math.max(0, winBounds.width),
      height: Math.max(0, winBounds.height),
    };
    if (
      snapshot &&
      !requiresFullWindowTopLayerSurface(snapshot) &&
      snapshot.pendingPermission
    ) {
      return computePermissionOverlayBounds(snapshot, windowSize);
    }
    if (
      snapshot &&
      !requiresFullWindowTopLayerSurface(snapshot) &&
      snapshot.pendingPasswordSavePrompt
    ) {
      return computePasswordSavePromptOverlayBounds(snapshot, windowSize);
    }
    if (this.explicitBounds) {
      return this.explicitBounds;
    }
    return normalizeRect({
      x: 0,
      y: 0,
      width: windowSize.width,
      height: windowSize.height,
    });
  }

  private prepareSnapshotForView(snapshot: WorkspaceSnapshot, bounds: Rect): WorkspaceSnapshot {
    if (!requiresFullWindowTopLayerSurface(snapshot) && snapshot.pendingPermission) {
      return buildLocalizedPermissionSnapshot(snapshot, bounds);
    }
    if (!requiresFullWindowTopLayerSurface(snapshot) && snapshot.pendingPasswordSavePrompt) {
      return buildLocalizedPasswordSavePromptSnapshot(snapshot, bounds);
    }
    // Passive hover pill & toasts are rendered in PassiveHudController.
    return {
      ...snapshot,
      hoveredLinkUrl: null,
    };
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
