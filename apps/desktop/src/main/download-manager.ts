/**
 * Download lifecycle manager for Tilde.
 *
 * Hooks Electron's `session.on('will-download')` to stream live download
 * progress snapshots (`DownloadItemSnapshot[]`) to the shell UI and wire
 * Reveal in Finder (`shell.showItemInFolder`), Open (`shell.openPath`),
 * Pause/Resume, Cancel, Remove, and Clear Completed actions.
 *
 * Also honors persisted Tilde download settings (`downloadDir` and
 * `askWhereToSave`), resolving sanitized collision-safe save paths inside
 * `downloadDir` or configuring native Save dialog defaults, and provides
 * time-ranged download list cleanup for Clear Browsing Data.
 *
 * Purely injectable session/shell interfaces keep all tracking and speed/state
 * logic testable in plain Node without launching Electron.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { DownloadItem as ElectronDownloadItem } from 'electron';
import type { DownloadItemSnapshot, DownloadState } from '../shared/contract';
import type { SettingsStore } from './storage/settings-store';

export interface DownloadSaveDialogOptionsLike {
  defaultPath?: string;
}

export interface DownloadItemLike {
  getFilename(): string;
  getURL(): string;
  getSavePath(): string;
  setSavePath?(filePath: string): void;
  setSaveDialogOptions?(options: DownloadSaveDialogOptionsLike): void;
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

export interface DownloadSettings {
  downloadDir: string;
  askWhereToSave: boolean;
}

export interface DownloadSettingsPatch {
  downloadDir?: string;
  /** Alias matching `SettingsStore` (`general.downloadDirectory`). */
  downloadDirectory?: string;
  askWhereToSave?: boolean;
}

export interface DownloadSettingsSourceSnapshot {
  downloadDir?: string;
  downloadDirectory?: string;
  askWhereToSave?: boolean;
  general?: {
    downloadDir?: string;
    downloadDirectory?: string;
    askWhereToSave?: boolean;
  };
}

export interface DownloadSettingsStoreLike {
  get(): DownloadSettingsSourceSnapshot;
  onChange?(listener: (next: DownloadSettingsSourceSnapshot) => void): () => void;
}

export interface DownloadManagerOptions {
  /** Session to hook (`session.defaultSession` in Electron). */
  session?: DownloadSessionLike | null;
  /** Shell helper (`electron.shell` in Electron). */
  shell?: DownloadShellLike | null;
  /** Optional `SettingsStore` for initial download settings and live updates. */
  settingsStore?: DownloadSettingsStoreLike | null;
  /** Optional initial download settings object. */
  settings?: DownloadSettingsPatch;
  /** Initial default download directory override (empty defers to Chromium). */
  downloadDir?: string;
  /** When true, let Chromium show the native Save dialog instead of auto-saving. */
  askWhereToSave?: boolean;
  /** Called whenever the download snapshot list changes. */
  onChange?: (downloads: DownloadItemSnapshot[]) => void;
  /** Minimum interval in ms between progress-only emissions (default: 100ms). */
  throttleMs?: number;
  /** Maximum number of downloads kept in memory (default: 50). */
  maxItems?: number;
  /** Clock provider for deterministic testing. */
  now?: () => number;
  /** Optional filesystem existence check override for deterministic testing. */
  pathExists?: (filePath: string) => boolean;
  /** Optional directory creation override (defaults to `fs.mkdirSync(..., { recursive: true })`). */
  ensureDir?: (dirPath: string) => void;
  log?: (message: string) => void;
}

// Compile-time checks: real Electron `DownloadItem` and `SettingsStore` remain directly assignable.
type AssertAssignable<To, _From extends To> = true;
type _VerifyElectronDownloadItemAssignable = AssertAssignable<
  DownloadItemLike,
  ElectronDownloadItem
>;
type _VerifySettingsStoreAssignable = AssertAssignable<
  DownloadSettingsStoreLike,
  SettingsStore
>;

interface TrackedDownload {
  id: string;
  item: DownloadItemLike | null;
  snapshot: DownloadItemSnapshot;
  lastSampleAt: number;
  lastSampleBytes: number;
}

const DEFAULT_THROTTLE_MS = 100;
const DEFAULT_MAX_ITEMS = 50;
const MAX_FILENAME_LENGTH = 200;
const MAX_COLLISION_ATTEMPTS = 10_000;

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

/**
 * Expands a configured download directory path (`~` / `~/...` -> `os.homedir()`)
 * and resolves it to an absolute path, returning `''` when unset/blank.
 */
export function expandDownloadDir(dir: string): string {
  if (typeof dir !== 'string') return '';
  const trimmed = dir.trim();
  if (!trimmed) return '';
  if (trimmed === '~') {
    return os.homedir();
  }
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.resolve(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

function splitFilenameExtension(filename: string): { stem: string; ext: string } {
  const rawExt = path.extname(filename);
  // Ignore lone trailing dot or implausibly long pseudo-extensions when splitting.
  if (!rawExt || rawExt === '.' || rawExt.length > 32 || rawExt.length >= filename.length) {
    return { stem: filename, ext: '' };
  }
  return {
    stem: filename.slice(0, -rawExt.length),
    ext: rawExt,
  };
}

/**
 * Sanitizes an untrusted download filename to a single safe basename that cannot
 * traverse outside the target download directory or contain control/reserved chars.
 */
export function sanitizeDownloadFilename(rawFilename: string, fallback = 'download'): string {
  if (typeof rawFilename !== 'string') return fallback;

  // Strip ASCII control characters (including NUL).
  const withoutControl = rawFilename.replace(/[\u0000-\u001f\u007f]/g, '');
  // Split on both POSIX and Windows separators and take only the final segment.
  const segments = withoutControl.split(/[/\\]/);
  const lastSegment = segments[segments.length - 1] ?? '';

  // Replace filesystem-reserved characters and trim whitespace / trailing dots.
  let cleaned = lastSegment
    .replace(/[<>:"|?*]/g, '_')
    .trim()
    .replace(/[. ]+$/, '');

  if (!cleaned || cleaned === '.' || cleaned === '..' || /^\.+$/.test(cleaned)) {
    return fallback;
  }

  if (cleaned.length > MAX_FILENAME_LENGTH) {
    const { stem, ext } = splitFilenameExtension(cleaned);
    const maxStemLength = Math.max(1, MAX_FILENAME_LENGTH - ext.length);
    const truncatedStem = stem.slice(0, maxStemLength).replace(/[. ]+$/, '');
    cleaned = truncatedStem ? `${truncatedStem}${ext}` : fallback;
  }

  return cleaned;
}

/**
 * Resolves a collision-safe absolute path strictly inside `downloadDir`
 * (e.g. `file.pdf`, `file (1).pdf`, `file (2).pdf`).
 */
export function resolveUniqueDownloadPath(
  downloadDir: string,
  rawFilename: string,
  exists: (filePath: string) => boolean = fs.existsSync,
): string {
  const resolvedDir = expandDownloadDir(downloadDir);
  if (!resolvedDir) {
    throw new Error('downloadDir must be a non-empty path');
  }

  const safeName = sanitizeDownloadFilename(rawFilename);
  const { stem, ext } = splitFilenameExtension(safeName);

  const buildContainedPath = (candidateName: string): string => {
    const candidatePath = path.resolve(resolvedDir, candidateName);
    const rel = path.relative(resolvedDir, candidatePath);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      return path.resolve(resolvedDir, 'download');
    }
    return candidatePath;
  };

  const initialPath = buildContainedPath(safeName);
  if (!exists(initialPath)) {
    return initialPath;
  }

  for (let index = 1; index <= MAX_COLLISION_ATTEMPTS; index += 1) {
    const candidatePath = buildContainedPath(`${stem} (${index})${ext}`);
    if (!exists(candidatePath)) {
      return candidatePath;
    }
  }

  return buildContainedPath(`${stem} (${Date.now()})${ext}`);
}

export class DownloadManager {
  private readonly targetSession: DownloadSessionLike | null;
  private readonly targetShell: DownloadShellLike | null;
  private readonly onChange?: (downloads: DownloadItemSnapshot[]) => void;
  private readonly throttleMs: number;
  private readonly maxItems: number;
  private readonly now: () => number;
  private readonly pathExists: (filePath: string) => boolean;
  private readonly ensureDir: (dirPath: string) => void;
  private readonly log: (message: string) => void;

  private readonly records = new Map<string, TrackedDownload>();
  private readonly subscribers = new Set<(downloads: DownloadItemSnapshot[]) => void>();
  private downloadDir = '';
  private askWhereToSave = false;
  private unsubscribeSettings: (() => void) | null = null;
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
    this.pathExists = options.pathExists ?? ((filePath) => fs.existsSync(filePath));
    this.ensureDir =
      options.ensureDir ?? ((dirPath) => fs.mkdirSync(dirPath, { recursive: true }));
    this.log = options.log ?? ((message) => console.log(`[tilde:downloads] ${message}`));

    if (options.settingsStore) {
      try {
        this.updateSettings(extractDownloadSettings(options.settingsStore.get()));
      } catch (error) {
        this.log(`failed to read initial download settings: ${String(error)}`);
      }
      if (typeof options.settingsStore.onChange === 'function') {
        try {
          this.unsubscribeSettings = options.settingsStore.onChange((next) => {
            if (this.disposed) return;
            this.updateSettings(extractDownloadSettings(next));
          });
        } catch (error) {
          this.log(`failed to subscribe to settings updates: ${String(error)}`);
        }
      }
    }

    if (options.settings) {
      this.updateSettings(options.settings);
    }
    if (options.downloadDir !== undefined || options.askWhereToSave !== undefined) {
      this.updateSettings({
        ...(options.downloadDir !== undefined ? { downloadDir: options.downloadDir } : {}),
        ...(options.askWhereToSave !== undefined
          ? { askWhereToSave: options.askWhereToSave }
          : {}),
      });
    }

    if (this.targetSession && typeof this.targetSession.on === 'function') {
      try {
        this.targetSession.on('will-download', this.handleWillDownload);
      } catch (error) {
        this.log(`failed to attach will-download listener: ${String(error)}`);
      }
    }
  }

  /** Returns a defensive copy of the active download settings. */
  getSettings(): DownloadSettings {
    return {
      downloadDir: this.downloadDir,
      askWhereToSave: this.askWhereToSave,
    };
  }

  /** Updates live download destination and Save-dialog behavior for future downloads. */
  updateSettings(settings: DownloadSettingsPatch): void {
    if (!settings || typeof settings !== 'object') return;
    if (typeof settings.downloadDir === 'string') {
      this.downloadDir = settings.downloadDir.trim();
    } else if (typeof settings.downloadDirectory === 'string') {
      this.downloadDir = settings.downloadDirectory.trim();
    }
    if (typeof settings.askWhereToSave === 'boolean') {
      this.askWhereToSave = settings.askWhereToSave;
    }
  }

  /** Attaches tracking to an Electron `DownloadItem` (also callable directly in tests). */
  trackItem(item: DownloadItemLike): string {
    const id = `dl-${++this.seq}`;
    const startedAt = this.now();
    const rawFilename = safeString(() => item.getFilename());
    const appliedSavePath = this.applyDownloadDestinationSettings(item, rawFilename);
    const itemSavePath = safeString(() => item.getSavePath());
    const savePath = appliedSavePath || itemSavePath;
    const filename = appliedSavePath
      ? path.basename(appliedSavePath)
      : rawFilename || (savePath ? path.basename(savePath) : 'download');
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
        completedAt: record.snapshot.completedAt ?? this.now(),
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

  /**
   * Removes finished (`completed`, `cancelled`, `interrupted`) download records
   * whose timestamp is at or after `sinceTimestampMs`, without deleting files on disk.
   *
   * Passing `sinceTimestampMs <= 0` removes all finished download records.
   * Active (`in_progress` and `paused`) downloads are preserved.
   */
  clearEntriesInRange(sinceTimestampMs: number): number {
    if (typeof sinceTimestampMs !== 'number' || Number.isNaN(sinceTimestampMs)) {
      return 0;
    }

    const clearAll = sinceTimestampMs <= 0;
    let removed = 0;
    for (const [id, record] of this.records.entries()) {
      if (!isFinishedDownloadState(record.snapshot.state)) {
        continue;
      }
      const entryTimestamp = Math.max(
        record.snapshot.startedAt,
        record.snapshot.completedAt ?? record.snapshot.startedAt,
      );
      if (clearAll || entryTimestamp >= sinceTimestampMs) {
        this.records.delete(id);
        removed += 1;
      }
    }
    if (removed > 0) {
      this.emitNow();
    }
    return removed;
  }

  /**
   * Removes all finished download records from the in-memory list without
   * deleting any files on disk. Active downloads are preserved.
   */
  clearAllEntries(): number {
    return this.clearEntriesInRange(0);
  }

  clearCompleted(): number {
    return this.clearAllEntries();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.emitTimer !== null) {
      clearTimeout(this.emitTimer);
      this.emitTimer = null;
    }
    if (this.unsubscribeSettings) {
      try {
        this.unsubscribeSettings();
      } catch {
        // ignore
      }
      this.unsubscribeSettings = null;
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

  private applyDownloadDestinationSettings(item: DownloadItemLike, rawFilename: string): string {
    const resolvedDir = expandDownloadDir(this.downloadDir);

    if (this.askWhereToSave) {
      // Let Chromium show the native macOS Save panel without forcing `setSavePath`.
      if (resolvedDir && typeof item.setSaveDialogOptions === 'function') {
        const safeName = sanitizeDownloadFilename(rawFilename);
        const defaultPath = path.join(resolvedDir, safeName);
        try {
          item.setSaveDialogOptions({ defaultPath });
        } catch (error) {
          this.log(`setSaveDialogOptions failed for ${defaultPath}: ${String(error)}`);
        }
      }
      return '';
    }

    if (!resolvedDir) {
      return '';
    }

    if (typeof item.setSavePath !== 'function') {
      return '';
    }

    try {
      this.ensureDir(resolvedDir);
    } catch (error) {
      this.log(`failed to ensure download directory ${resolvedDir}: ${String(error)}`);
      return '';
    }

    const reservedActivePaths = new Set<string>();
    for (const existing of this.records.values()) {
      if (
        (existing.snapshot.state === 'in_progress' || existing.snapshot.state === 'paused') &&
        existing.snapshot.savePath
      ) {
        reservedActivePaths.add(path.resolve(existing.snapshot.savePath));
      }
    }

    const targetPath = resolveUniqueDownloadPath(
      resolvedDir,
      rawFilename,
      (candidate) => reservedActivePaths.has(path.resolve(candidate)) || this.pathExists(candidate),
    );

    try {
      item.setSavePath(targetPath);
      return targetPath;
    } catch (error) {
      this.log(`setSavePath failed for ${targetPath}: ${String(error)}`);
      return '';
    }
  }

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

function isFinishedDownloadState(state: DownloadState): boolean {
  return state === 'completed' || state === 'cancelled' || state === 'interrupted';
}

function extractDownloadSettings(raw: unknown): DownloadSettingsPatch {
  if (!raw || typeof raw !== 'object') return {};
  const obj = raw as Record<string, unknown>;
  const general =
    obj.general && typeof obj.general === 'object'
      ? (obj.general as Record<string, unknown>)
      : null;

  const patch: DownloadSettingsPatch = {};
  if (typeof obj.downloadDir === 'string') {
    patch.downloadDir = obj.downloadDir;
  } else if (typeof obj.downloadDirectory === 'string') {
    patch.downloadDir = obj.downloadDirectory;
  } else if (general && typeof general.downloadDir === 'string') {
    patch.downloadDir = general.downloadDir;
  } else if (general && typeof general.downloadDirectory === 'string') {
    patch.downloadDir = general.downloadDirectory;
  }

  if (typeof obj.askWhereToSave === 'boolean') {
    patch.askWhereToSave = obj.askWhereToSave;
  } else if (general && typeof general.askWhereToSave === 'boolean') {
    patch.askWhereToSave = general.askWhereToSave;
  }

  return patch;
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
