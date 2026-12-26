/**
 * Per-floating-pane transparent chrome/rim WebContentsView manager.
 *
 * Each floating pane island needs its header bar, Liquid Glass rim, action
 * buttons, and 8-direction resize handles stacked ABOVE tiled pane
 * `WebContentsView`s (and below its own live web `WebContentsView`), in
 * deterministic `zIndex` order.
 *
 * Each chrome view is outset by `FLOATING_CHROME_OUTSET` (6 px) around the
 * island's `rect` so all 8 edge/corner resize strips sit outside the inner web
 * `WebContentsView` and remain 100% grabbable, while letting the elevated drop
 * shadow render cleanly without clipping.
 */

import { WebContentsView } from 'electron';
import type { BaseWindow, WebContents } from 'electron';
import {
  IPC_CHANNELS,
  type FloatingPaneSnapshot,
  type Rect,
  type WorkspaceSnapshot,
} from '../shared/contract';
import { SHELL_SESSION_PARTITION } from './extensions';
import { resolveUiEntryPath } from './paths';

/** Outward padding around a floating island's rect for resize strips and rim shadow. */
export const FLOATING_CHROME_OUTSET = 6;

export interface FloatingPaneChromeOptions {
  window: BaseWindow;
  preloadPath: string;
  userAgent: string;
  log?: (message: string) => void;
  onWebContentsCreated?: (paneId: string, webContents: WebContents) => void;
}

interface FloatingChromeRecord {
  paneId: string;
  view: WebContentsView;
  appliedBounds: Rect | null;
  mounted: boolean;
  loaded: boolean;
}

/** Bounds of a floating pane's chrome WebContentsView in window content coordinates. */
export function floatingChromeBoundsFor(rect: Rect): Rect {
  return {
    x: Math.round(rect.x) - FLOATING_CHROME_OUTSET,
    y: Math.round(rect.y) - FLOATING_CHROME_OUTSET,
    width: Math.max(0, Math.round(rect.width) + FLOATING_CHROME_OUTSET * 2),
    height: Math.max(0, Math.round(rect.height) + FLOATING_CHROME_OUTSET * 2),
  };
}

const FALLBACK_FLOATING_CHROME_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  html, body { margin: 0; height: 100%; background: transparent; overflow: hidden; }
  .frame { position: fixed; inset: 6px; border-radius: 12px; border: 1px solid rgba(255,255,255,0.22); background: #16171a; box-sizing: border-box; }
</style>
</head>
<body><div class="frame"></div></body>
</html>`;

export class FloatingPaneChromeManager {
  private readonly window: BaseWindow;
  private readonly preloadPath: string;
  private readonly userAgent: string;
  private readonly log: (message: string) => void;
  private readonly onWebContentsCreated?: (paneId: string, webContents: WebContents) => void;
  private readonly records = new Map<string, FloatingChromeRecord>();
  private lastSnapshot: WorkspaceSnapshot | null = null;
  private disposed = false;

  constructor(options: FloatingPaneChromeOptions) {
    this.window = options.window;
    this.preloadPath = options.preloadPath;
    this.userAgent = options.userAgent;
    this.log = options.log ?? ((message) => console.log(`[tilde:floating-chrome] ${message}`));
    this.onWebContentsCreated = options.onWebContentsCreated;
  }

  /**
   * Reconciles chrome views for the visible `floatingPanes` in `snapshot`.
   * Returns true when any chrome view was newly attached.
   */
  sync(
    floatingPanes: readonly FloatingPaneSnapshot[],
    options: { suppressed?: boolean } = {},
  ): boolean {
    if (this.disposed) return false;
    const suppressed = options.suppressed === true;
    const activeIds = new Set<string>();
    let attached = false;

    for (const pane of floatingPanes) {
      activeIds.add(pane.id);
      const record = this.ensureRecord(pane.id);
      this.applyBounds(record, pane.rect);
      if (suppressed) {
        this.unmount(record);
      } else if (this.mount(record)) {
        attached = true;
      }
    }

    for (const [paneId, record] of [...this.records.entries()]) {
      if (!activeIds.has(paneId)) {
        this.disposeRecord(record);
        this.records.delete(paneId);
      }
    }

    return attached;
  }

  send(snapshot: WorkspaceSnapshot): void {
    this.lastSnapshot = snapshot;
    if (this.disposed) return;
    for (const record of this.records.values()) {
      const wc = record.view.webContents;
      if (wc.isDestroyed()) continue;
      try {
        wc.send(IPC_CHANNELS.shell.stateChanged, snapshot);
      } catch {
        // ignore
      }
    }
  }

  getView(paneId: string): WebContentsView | null {
    const record = this.records.get(paneId);
    if (!record || !record.mounted) return null;
    return record.view;
  }

  isSender(sender: WebContents): boolean {
    for (const record of this.records.values()) {
      if (record.view.webContents === sender) return true;
    }
    return false;
  }

  isFocused(): boolean {
    for (const record of this.records.values()) {
      const wc = record.view.webContents;
      if (wc.isDestroyed()) continue;
      try {
        if (wc.isFocused()) return true;
      } catch {
        // ignore
      }
    }
    return false;
  }

  focusPaneChrome(paneId: string): boolean {
    const record = this.records.get(paneId);
    if (!record || !record.mounted) return false;
    try {
      if (this.window.isDestroyed() || !this.window.isFocused()) return false;
    } catch {
      return false;
    }
    const wc = record.view.webContents;
    if (wc.isDestroyed()) return false;
    try {
      wc.focus();
      return true;
    } catch {
      return false;
    }
  }

  disposeAll(): void {
    this.disposed = true;
    for (const record of [...this.records.values()]) {
      this.disposeRecord(record);
    }
    this.records.clear();
  }

  // ---------------------------------------------------------------- internals

  private ensureRecord(paneId: string): FloatingChromeRecord {
    const existing = this.records.get(paneId);
    if (existing) return existing;

    const view = new WebContentsView({
      webPreferences: {
        partition: SHELL_SESSION_PARTITION,
        preload: this.preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: false,
        backgroundThrottling: false,
      },
    });
    try {
      (view as unknown as { setBackgroundColor?: (color: string) => void }).setBackgroundColor?.(
        '#00000000',
      );
    } catch {
      // optional
    }

    const wc = view.webContents;
    try {
      wc.setUserAgent(this.userAgent);
    } catch {
      // ignore
    }

    const record: FloatingChromeRecord = {
      paneId,
      view,
      appliedBounds: null,
      mounted: false,
      loaded: false,
    };
    this.records.set(paneId, record);

    wc.on('did-finish-load', () => {
      record.loaded = true;
      if (this.lastSnapshot && !wc.isDestroyed()) {
        try {
          wc.send(IPC_CHANNELS.shell.stateChanged, this.lastSnapshot);
        } catch {
          // ignore
        }
      }
    });

    this.onWebContentsCreated?.(paneId, wc);
    this.loadChromeSurface(record);
    return record;
  }

  private loadChromeSurface(record: FloatingChromeRecord): void {
    const wc = record.view.webContents;
    const hash = `floating-pane=${encodeURIComponent(record.paneId)}`;
    const devUrl = process.env.TILDE_UI_URL?.trim();
    if (devUrl) {
      const base = devUrl.split('#', 1)[0] ?? devUrl;
      void wc.loadURL(`${base}#${hash}`).catch((error: unknown) => {
        this.log(`floating chrome dev load failed for ${record.paneId}: ${String(error)}`);
      });
      return;
    }
    const uiDist = resolveUiEntryPath('index.html');
    if (uiDist) {
      void wc.loadFile(uiDist, { hash }).catch((error: unknown) => {
        this.log(`floating chrome loadFile failed for ${record.paneId}: ${String(error)}`);
      });
      return;
    }
    const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(FALLBACK_FLOATING_CHROME_HTML)}`;
    void wc.loadURL(dataUrl).catch(() => undefined);
  }

  private applyBounds(record: FloatingChromeRecord, rect: Rect): void {
    const next = floatingChromeBoundsFor(rect);
    const prev = record.appliedBounds;
    if (
      prev &&
      prev.x === next.x &&
      prev.y === next.y &&
      prev.width === next.width &&
      prev.height === next.height
    ) {
      return;
    }
    record.appliedBounds = next;
    try {
      record.view.setBounds(next);
    } catch (error) {
      this.log(`floating chrome setBounds failed for ${record.paneId}: ${String(error)}`);
    }
  }

  private mount(record: FloatingChromeRecord): boolean {
    if (record.mounted || this.window.isDestroyed()) return false;
    try {
      this.window.contentView.addChildView(record.view);
      record.mounted = true;
      return true;
    } catch (error) {
      this.log(`floating chrome mount failed for ${record.paneId}: ${String(error)}`);
      return false;
    }
  }

  private unmount(record: FloatingChromeRecord): void {
    if (!record.mounted) return;
    if (!this.window.isDestroyed()) {
      try {
        this.window.contentView.removeChildView(record.view);
      } catch {
        // ignore
      }
    }
    record.mounted = false;
  }

  private disposeRecord(record: FloatingChromeRecord): void {
    if (record.mounted && !this.window.isDestroyed()) {
      try {
        this.window.contentView.removeChildView(record.view);
      } catch {
        // ignore
      }
    }
    record.mounted = false;
    const wc = record.view.webContents;
    if (!wc.isDestroyed()) {
      try {
        wc.close();
      } catch {
        // ignore
      }
    }
  }
}
