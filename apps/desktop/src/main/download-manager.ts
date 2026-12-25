/**
 * Download lifecycle manager for Tilde.
 *
 * Hooks Electron's `session.on('will-download')` to stream live download
 * progress snapshots (`DownloadItemSnapshot[]`) to the shell UI and wire
 * Reveal in Finder (`shell.showItemInFolder`), Open (`shell.openPath`),
 * Pause/Resume, Cancel, Remove, and Clear Completed actions.
 *
 * Purely injectable session/shell interfaces keep all tracking and speed/state
 * logic testable in plain Node without launching Electron.
 */

import * as path from 'node:path';
import type { DownloadItemSnapshot, DownloadState } from '../shared/contract';

export interface DownloadItemLike {
  getFilename(): string;
  getURL(): string;
  getSavePath(): string;
  getReceivedBytes(): number;
  getTotalBytes(): number;
  isPaused(): boolean;
  canResume(): boolean;
  pause(): void;
  resume(): void;
  cancel(): void;
  on(event: 'updated', listener: (event: unknown, state: 'progressing' | 'interrupted') => void): void;
  once(
    event: 'done',
    listener: (event: unknown, state: 'completed' | 'cancelled' | 'interrupted') => void,
  ): void;
}

export interface DownloadSessionLike {
  on(event: 'will-download', listener: (event: unknown, item: DownloadItemLike, webContents: unknown) => void): void;
  removeListener?(
    event: 'will-download',
    listener: (event: unknown, item: DownloadItemLike, webContents: unknown) => void,
  ): void;
  off?(
    event: 'will-download',
    listener: (event: unknown, item: DownloadItemLike, webContents: unknown) => void,
  ): void;
}

export interface DownloadShellLike {
  openPath(filePath: string): Promise<string> | string;
  showItemInFolder(filePath: string): void;
}

export interface DownloadManagerOptions {
  /** Session to hook (`session.defaultSession` in Electron). */
  session?: DownloadSessionLike | null;
  /** Shell helper (`electron.shell` in Electron). */
  shell?: DownloadShellLike | null;
  /** Called whenever the download snapshot list changes. */
  onChange?: (downloads: DownloadItemSnapshot[]) => void;
  /** Minimum interval in ms between progress-only emissions (default: 100ms). */
  throttleMs?: number;
  /** Maximum number of downloads kept in memory (default: 50). */
  maxItems?: number;
  /** Clock provider for deterministic testing. */
  now?: () => number;
  log?: (message: string) => void;
}

interface TrackedDownload {
  id: string;
  item: DownloadItemLike | null;
  snapshot: DownloadItemSnapshot;
  lastSampleAt: number;
  lastSampleBytes: number;
}

const DEFAULT_THROTTLE_MS = 100;
const DEFAULT_MAX_ITEMS = 50;

function loadElectronDefaults(): {
  session: DownloadSessionLike | null;
  shell: DownloadShellLike | null;
} {
  try {
    // Lazy require keeps this module runnable in pure Node unit tests.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require('electron') as {
      session?: { defaultSession?: DownloadSessionLike };
      shell?: DownloadShellLike;
    };
    return {
      session: electron.session?.defaultSession ?? null,
      shell: electron.shell ?? null,
    };
  } catch {
    return { session: null, shell: null };
  }
}

export class DownloadManager {
  private readonly targetSession: DownloadSessionLike | null;
  private readonly targetShell: DownloadShellLike | null;
  private readonly onChange?: (downloads: DownloadItemSnapshot[]) => void;
  private readonly throttleMs: number;
  private readonly maxItems: number;
  private readonly now: () => number;
  private readonly log: (message: string) => void;

  private readonly records = new Map<string, TrackedDownload>();
  private readonly subscribers = new Set<(downloads: DownloadItemSnapshot[]) => void>();
  private seq = 0;
  private disposed = false;
  private lastEmitAt = 0;
  private emitTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly handleWillDownload = (
    _event: unknown,
    item: DownloadItemLike,
    _webContents: unknown,
  ): void => {
    this.trackItem(item);
  };

  constructor(options: DownloadManagerOptions = {}) {
    const defaults =
      options.session === undefined || options.shell === undefined
        ? loadElectronDefaults()
        : { session: null, shell: null };

    this.targetSession = options.session !== undefined ? options.session : defaults.session;
    this.targetShell = options.shell !== undefined ? options.shell : defaults.shell;
    this.onChange = options.onChange;
    this.throttleMs = Math.max(0, options.throttleMs ?? DEFAULT_THROTTLE_MS);
    this.maxItems = Math.max(1, options.maxItems ?? DEFAULT_MAX_ITEMS);
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((message) => console.log(`[tilde:downloads] ${message}`));

    if (this.targetSession && typeof this.targetSession.on === 'function') {
      try {
        this.targetSession.on('will-download', this.handleWillDownload);
      } catch (error) {
        this.log(`failed to attach will-download listener: ${String(error)}`);
      }
    }
  }

  /** Attaches tracking to an Electron `DownloadItem` (also callable directly in tests). */
  trackItem(item: DownloadItemLike): string {
    const id = `dl-${++this.seq}`;
    const startedAt = this.now();
    const savePath = safeString(() => item.getSavePath());
    const rawFilename = safeString(() => item.getFilename());
    const filename = rawFilename || (savePath ? path.basename(savePath) : 'download');
    const url = safeString(() => item.getURL());
    const receivedBytes = safeNumber(() => item.getReceivedBytes());
    const totalBytes = safeNumber(() => item.getTotalBytes());
    const isPaused = safeBoolean(() => item.isPaused());
    const canResume = safeBoolean(() => item.canResume());

    const snapshot: DownloadItemSnapshot = {
      id,
      filename,
      url,
      ...(savePath ? { savePath } : {}),
      receivedBytes,
      totalBytes,
      state: isPaused ? 'paused' : 'in_progress',
      startedAt,
      canResume,
    };

    const record: TrackedDownload = {
      id,
      item,
      snapshot,
      lastSampleAt: startedAt,
      lastSampleBytes: receivedBytes,
    };

    this.records.set(id, record);
    this.pruneToLimit();
    this.emitNow();

    item.on('updated', (_event, updatedState) => {
      if (this.disposed || !this.records.has(id)) return;
      const timestamp = this.now();
      const nextReceived = safeNumber(() => item.getReceivedBytes());
      const nextTotal = safeNumber(() => item.getTotalBytes());
      const nextSavePath = safeString(() => item.getSavePath());
      const paused = safeBoolean(() => item.isPaused());
      const resumable = safeBoolean(() => item.canResume());

      let nextState: DownloadState;
      if (updatedState === 'interrupted') {
        nextState = 'interrupted';
      } else if (paused) {
        nextState = 'paused';
      } else {
        nextState = 'in_progress';
      }

      const prevState = record.snapshot.state;
      let speedBytesPerSec = record.snapshot.speedBytesPerSec;
      const elapsedMs = timestamp - record.lastSampleAt;
      if (nextState === 'in_progress' && elapsedMs >= 150) {
        const deltaBytes = Math.max(0, nextReceived - record.lastSampleBytes);
        const instantSpeed = (deltaBytes * 1000) / elapsedMs;
        speedBytesPerSec =
          speedBytesPerSec !== undefined && speedBytesPerSec > 0
            ? Math.round(speedBytesPerSec * 0.6 + instantSpeed * 0.4)
            : Math.round(instantSpeed);
        record.lastSampleAt = timestamp;
        record.lastSampleBytes = nextReceived;
      } else if (nextState !== 'in_progress') {
        speedBytesPerSec = undefined;
      }

      record.snapshot = {
        ...record.snapshot,
        ...(nextSavePath ? { savePath: nextSavePath } : {}),
        receivedBytes: nextReceived,
        totalBytes: nextTotal,
        state: nextState,
        canResume: resumable,
        ...(speedBytesPerSec !== undefined ? { speedBytesPerSec } : { speedBytesPerSec: undefined }),
      };

      if (prevState !== nextState) {
        this.emitNow();
      } else {
        this.emitThrottled();
      }
    });

    item.once('done', (_event, doneState) => {
      if (this.disposed || !this.records.has(id)) return;
      const finishedAt = this.now();
      const nextReceived = safeNumber(() => item.getReceivedBytes());
      const nextTotal = safeNumber(() => item.getTotalBytes());
      const nextSavePath = safeString(() => item.getSavePath());
      const finalState: DownloadState =
        doneState === 'completed'
          ? 'completed'
          : doneState === 'cancelled'
            ? 'cancelled'
            : 'interrupted';

      record.item = null;
      record.snapshot = {
        ...record.snapshot,
        ...(nextSavePath ? { savePath: nextSavePath } : {}),
        receivedBytes: finalState === 'completed' && nextTotal > 0 ? nextTotal : nextReceived,
        totalBytes: nextTotal > 0 ? nextTotal : nextReceived,
        state: finalState,
        completedAt: finishedAt,
        speedBytesPerSec: undefined,
        canResume: false,
      };
      this.emitNow();
    });

    return id;
  }

  getSnapshots(): DownloadItemSnapshot[] {
    // Most recent downloads first.
    return [...this.records.values()]
      .sort((a, b) => b.snapshot.startedAt - a.snapshot.startedAt)
      .map((record) => ({ ...record.snapshot }));
  }

  subscribe(listener: (downloads: DownloadItemSnapshot[]) => void): () => void {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }

  pause(downloadId: string): boolean {
    const record = this.records.get(downloadId);
    if (!record || !record.item) return false;
    try {
      record.item.pause();
      record.snapshot = {
        ...record.snapshot,
        state: 'paused',
        speedBytesPerSec: undefined,
        canResume: true,
      };
      this.emitNow();
      return true;
    } catch (error) {
      this.log(`pause failed for ${downloadId}: ${String(error)}`);
      return false;
    }
  }

  resume(downloadId: string): boolean {
    const record = this.records.get(downloadId);
    if (!record || !record.item) return false;
    try {
      if (typeof record.item.canResume === 'function' && !record.item.canResume()) {
        return false;
      }
      record.item.resume();
      record.lastSampleAt = this.now();
      record.lastSampleBytes = safeNumber(() => record.item!.getReceivedBytes());
      record.snapshot = {
        ...record.snapshot,
        state: 'in_progress',
      };
      this.emitNow();
      return true;
    } catch (error) {
      this.log(`resume failed for ${downloadId}: ${String(error)}`);
      return false;
    }
  }

  cancel(downloadId: string): boolean {
    const record = this.records.get(downloadId);
    if (!record || !record.item) return false;
    try {
      record.item.cancel();
      record.snapshot = {
        ...record.snapshot,
        state: 'cancelled',
        speedBytesPerSec: undefined,
        canResume: false,
      };
      this.emitNow();
      return true;
    } catch (error) {
      this.log(`cancel failed for ${downloadId}: ${String(error)}`);
      return false;
    }
  }

  async open(downloadId: string): Promise<boolean> {
    const record = this.records.get(downloadId);
    const filePath = record?.snapshot.savePath;
    if (!filePath || !this.targetShell) return false;
    try {
      const errorMessage = await this.targetShell.openPath(filePath);
      if (errorMessage) {
        this.log(`openPath returned error for ${filePath}: ${errorMessage}`);
        return false;
      }
      return true;
    } catch (error) {
      this.log(`openPath failed for ${filePath}: ${String(error)}`);
      return false;
    }
  }

  reveal(downloadId: string): boolean {
    const record = this.records.get(downloadId);
    const filePath = record?.snapshot.savePath;
    if (!filePath || !this.targetShell) return false;
    try {
      this.targetShell.showItemInFolder(filePath);
      return true;
    } catch (error) {
      this.log(`showItemInFolder failed for ${filePath}: ${String(error)}`);
      return false;
    }
  }

  remove(downloadId: string): boolean {
    const record = this.records.get(downloadId);
    if (!record) return false;
    // Do not drop an active transfer silently; cancel first if needed.
    if (record.snapshot.state === 'in_progress' || record.snapshot.state === 'paused') {
      return false;
    }
    this.records.delete(downloadId);
    this.emitNow();
    return true;
  }

  clearCompleted(): number {
    let removed = 0;
    for (const [id, record] of this.records.entries()) {
      if (
        record.snapshot.state === 'completed' ||
        record.snapshot.state === 'cancelled' ||
        record.snapshot.state === 'interrupted'
      ) {
        this.records.delete(id);
        removed += 1;
      }
    }
    if (removed > 0) {
      this.emitNow();
    }
    return removed;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.emitTimer !== null) {
      clearTimeout(this.emitTimer);
      this.emitTimer = null;
    }
    this.subscribers.clear();
    if (this.targetSession) {
      try {
        if (typeof this.targetSession.removeListener === 'function') {
          this.targetSession.removeListener('will-download', this.handleWillDownload);
        } else if (typeof this.targetSession.off === 'function') {
          this.targetSession.off('will-download', this.handleWillDownload);
        }
      } catch {
        // ignore
      }
    }
  }

  // ---------------------------------------------------------------- internals

  private pruneToLimit(): void {
    if (this.records.size <= this.maxItems) return;
    const finished = [...this.records.values()]
      .filter((r) => r.snapshot.state !== 'in_progress' && r.snapshot.state !== 'paused')
      .sort((a, b) => a.snapshot.startedAt - b.snapshot.startedAt);
    while (this.records.size > this.maxItems && finished.length > 0) {
      const oldest = finished.shift()!;
      this.records.delete(oldest.id);
    }
  }

  private emitNow(): void {
    if (this.disposed) return;
    if (this.emitTimer !== null) {
      clearTimeout(this.emitTimer);
      this.emitTimer = null;
    }
    this.lastEmitAt = this.now();
    const snapshots = this.getSnapshots();
    this.onChange?.(snapshots);
    for (const listener of [...this.subscribers]) listener(snapshots);
  }

  private emitThrottled(): void {
    if (this.disposed) return;
    const elapsed = this.now() - this.lastEmitAt;
    if (this.throttleMs === 0 || elapsed >= this.throttleMs) {
      this.emitNow();
      return;
    }
    if (this.emitTimer !== null) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      this.emitNow();
    }, this.throttleMs - elapsed);
    this.emitTimer.unref?.();
  }
}

function safeString(fn: () => string): string {
  try {
    const value = fn();
    return typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
}

function safeNumber(fn: () => number): number {
  try {
    const value = fn();
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
  } catch {
    return 0;
  }
}

function safeBoolean(fn: () => boolean): boolean {
  try {
    return Boolean(fn());
  } catch {
    return false;
  }
}
