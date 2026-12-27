/**
 * Zero-dependency macOS auto-updater service backed by Electron's built-in
 * `autoUpdater` (Squirrel.Mac) in static JSON feed mode (`serverType: 'json'`).
 *
 * Kept free of top-level `electron` value imports so pure-Node unit tests can
 * exercise feed resolution, metadata parsing, Squirrel.Mac lifecycle transitions,
 * deduplication, error handling, and background scheduling without launching
 * Electron.
 */

import type { AutoUpdater, FeedURLOptions } from 'electron';
import type { UpdateStatusSnapshot } from '../shared/contract';

export const DEFAULT_UPDATE_REPO = 'ariaghora/tilde-browser';
export const DEFAULT_UPDATE_CHECK_DELAY_MS = 30_000;
export const DEFAULT_UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
export const UPDATE_FEED_URL_ENV = 'TILDE_UPDATE_FEED_URL';

export interface ResolveUpdateFeedUrlOptions {
  arch?: string;
  repo?: string;
  overrideUrl?: string | null;
  env?: Record<string, string | undefined>;
}

export interface AutoUpdaterFeedOptions {
  url: string;
  headers?: Record<string, string>;
  serverType?: FeedURLOptions['serverType'];
}

/**
 * Minimal EventEmitter-compatible subset of Electron's `autoUpdater` needed
 * by `AppUpdaterManager`. Compatible with both Electron's `AutoUpdater` and
 * pure-Node `EventEmitter` test doubles.
 */
export interface AutoUpdaterLike {
  setFeedURL(options: AutoUpdaterFeedOptions): void;
  checkForUpdates(): void;
  quitAndInstall(): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string, listener: (...args: any[]) => void): unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  removeListener(event: string, listener: (...args: any[]) => void): unknown;
}

export type UpdaterTimerHandle = unknown;

export interface AppUpdaterTimers {
  setTimeout(callback: () => void, delayMs: number): UpdaterTimerHandle;
  clearTimeout(handle: UpdaterTimerHandle): void;
  setInterval(callback: () => void, intervalMs: number): UpdaterTimerHandle;
  clearInterval(handle: UpdaterTimerHandle): void;
}

export type UpdateStatusListener = (snapshot: UpdateStatusSnapshot) => void;

export interface CheckForUpdatesOptions {
  /** Whether the check was initiated manually by the user (defaults to `true`). */
  manual?: boolean;
}

export interface AppUpdaterManagerOptions {
  currentVersion?: string;
  isPackaged?: boolean;
  platform?: NodeJS.Platform;
  arch?: string;
  repo?: string;
  feedUrlOverride?: string | null;
  autoCheckEnabled?: boolean;
  initialDelayMs?: number;
  checkIntervalMs?: number;
  autoUpdater?: AutoUpdaterLike | null;
  now?: () => number;
  timers?: AppUpdaterTimers;
  log?: (message: string) => void;
}

const DEFAULT_TIMERS: AppUpdaterTimers = {
  setTimeout(callback: () => void, delayMs: number): UpdaterTimerHandle {
    const handle = globalThis.setTimeout(callback, delayMs);
    if (typeof (handle as { unref?: () => void }).unref === 'function') {
      (handle as { unref: () => void }).unref();
    }
    return handle;
  },
  clearTimeout(handle: UpdaterTimerHandle): void {
    globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>);
  },
  setInterval(callback: () => void, intervalMs: number): UpdaterTimerHandle {
    const handle = globalThis.setInterval(callback, intervalMs);
    if (typeof (handle as { unref?: () => void }).unref === 'function') {
      (handle as { unref: () => void }).unref();
    }
    return handle;
  },
  clearInterval(handle: UpdaterTimerHandle): void {
    globalThis.clearInterval(handle as ReturnType<typeof globalThis.setInterval>);
  },
};

const ARCHIVE_EXTENSION_RE = /(?:\.tar\.gz|\.tgz|\.zip|\.dmg|\.pkg)$/i;
const PACKAGING_SUFFIX_RE =
  /(?:-(?:darwin|mac|macos|osx|arm64|x64|amd64|universal))+$/i;
const SEMVER_CANDIDATE_RE =
  /(?:^|[^0-9A-Za-z.])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)(?![\d.])/;

const MAX_ERROR_MESSAGE_LENGTH = 200;

function normalizeArch(arch?: string): 'arm64' | 'x64' {
  const normalized = (arch ?? process.arch).trim().toLowerCase();
  if (normalized === 'x64') return 'x64';
  if (normalized === 'arm64') return 'arm64';
  return 'arm64';
}

function normalizeRepo(repo?: string): string {
  const cleaned = (repo ?? DEFAULT_UPDATE_REPO).trim().replace(/^\/+|\/+$/g, '');
  return cleaned.length > 0 ? cleaned : DEFAULT_UPDATE_REPO;
}

/**
 * Resolves the static JSON feed URL for Squirrel.Mac updates.
 *
 * Precedence:
 * 1. Explicit non-empty `options.overrideUrl`
 * 2. Non-empty `TILDE_UPDATE_FEED_URL` environment variable
 * 3. GitHub Releases latest static JSON asset (`releases-arm64.json` / `releases-x64.json`)
 */
export function resolveUpdateFeedUrl(options: ResolveUpdateFeedUrlOptions = {}): string {
  const override = typeof options.overrideUrl === 'string' ? options.overrideUrl.trim() : '';
  if (override.length > 0) {
    return override;
  }

  const env = options.env ?? process.env;
  const envOverride =
    typeof env[UPDATE_FEED_URL_ENV] === 'string' ? env[UPDATE_FEED_URL_ENV]!.trim() : '';
  if (envOverride.length > 0) {
    return envOverride;
  }

  const repo = normalizeRepo(options.repo);
  const arch = normalizeArch(options.arch);
  return `https://github.com/${repo}/releases/latest/download/releases-${arch}.json`;
}

function extractSemverFromCandidate(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const strippedExt = trimmed.replace(ARCHIVE_EXTENSION_RE, '');
  const match = SEMVER_CANDIDATE_RE.exec(strippedExt);
  if (!match || !match[1]) return null;

  let version = match[1];
  const dashIndex = version.indexOf('-');
  if (dashIndex !== -1) {
    const core = version.slice(0, dashIndex);
    const tail = version.slice(dashIndex);
    const cleanedTail = tail.replace(PACKAGING_SUFFIX_RE, '');
    version = `${core}${cleanedTail}`;
  }

  return version;
}

function extractSemverFromUrl(updateUrl: string): string | null {
  const trimmed = updateUrl.trim();
  if (!trimmed) return null;

  let pathname = trimmed;
  try {
    const parsed = new URL(trimmed);
    pathname = decodeURIComponent(parsed.pathname);
  } catch {
    pathname = trimmed.replace(/[?#].*$/, '');
  }

  const segments = pathname.split('/').filter((segment) => segment.length > 0);
  // Check trailing filename first, then fall back to earlier path segments (e.g. `/v0.3.0/`).
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const found = extractSemverFromCandidate(segments[index]);
    if (found) return found;
  }

  return extractSemverFromCandidate(pathname);
}

/**
 * Extracts a semver version (such as `0.3.0` or `0.3.0-beta.1`) from
 * Squirrel.Mac `releaseName` or `updateURL` metadata.
 */
export function parseVersionFromUpdateMetadata(
  releaseName?: string | null,
  updateUrl?: string | null,
): string | null {
  if (typeof releaseName === 'string' && releaseName.trim().length > 0) {
    const fromName = extractSemverFromCandidate(releaseName);
    if (fromName) return fromName;
  }

  if (typeof updateUrl === 'string' && updateUrl.trim().length > 0) {
    const fromUrl = extractSemverFromUrl(updateUrl);
    if (fromUrl) return fromUrl;
  }

  return null;
}

function normalizeOptionalString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeReleaseDate(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

function sanitizeUpdateErrorMessage(error: unknown): string {
  let raw = '';
  if (error instanceof Error) {
    raw = typeof error.message === 'string' ? error.message : '';
  } else if (typeof error === 'string') {
    raw = error;
  } else if (
    error !== null &&
    typeof error === 'object' &&
    typeof (error as { message?: unknown }).message === 'string'
  ) {
    raw = (error as { message: string }).message;
  }

  const lines = raw.split(/\r?\n/);
  let firstMeaningfulLine = '';
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^at\s+/.test(trimmed)) break;
    firstMeaningfulLine = trimmed;
    break;
  }

  const compact = firstMeaningfulLine.replace(/\s+/g, ' ').trim();
  if (!compact) {
    return 'Update check failed.';
  }

  if (compact.length > MAX_ERROR_MESSAGE_LENGTH) {
    return `${compact.slice(0, MAX_ERROR_MESSAGE_LENGTH - 1).trimEnd()}…`;
  }

  return compact;
}

function normalizeNonNegativeMs(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return fallback;
  }
  return Math.floor(value);
}

function normalizePositiveMs(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.floor(value);
}

function snapshotsEqual(a: UpdateStatusSnapshot, b: UpdateStatusSnapshot): boolean {
  return (
    a.state === b.state &&
    a.currentVersion === b.currentVersion &&
    a.availableVersion === b.availableVersion &&
    a.releaseName === b.releaseName &&
    a.releaseNotes === b.releaseNotes &&
    a.releaseDate === b.releaseDate &&
    a.checkedAt === b.checkedAt &&
    a.errorMessage === b.errorMessage &&
    a.feedUrl === b.feedUrl &&
    a.supported === b.supported
  );
}

interface ElectronUpdaterDefaults {
  autoUpdater: AutoUpdaterLike | null;
  isPackaged?: boolean;
  appVersion?: string;
}

function loadElectronUpdaterDefaults(): ElectronUpdaterDefaults {
  // Never invoke `require('electron')` outside an Electron runtime: the npm
  // package shim resolves/returns the binary path instead of Electron APIs.
  if (!process.versions?.electron) {
    return { autoUpdater: null };
  }

  try {
    // Lazy require keeps this module runnable in pure-Node unit tests without Electron.
    // Note: outside Electron, `require('electron')` resolves to the binary path string.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron: unknown = require('electron');
    if (!electron || typeof electron !== 'object') {
      return { autoUpdater: null };
    }
    const mod = electron as {
      app?: { isPackaged?: boolean; getVersion?: () => string };
      autoUpdater?: AutoUpdater;
    };
    const appVersion =
      typeof mod.app?.getVersion === 'function' ? mod.app.getVersion() : undefined;
    const isPackaged =
      typeof mod.app?.isPackaged === 'boolean' ? mod.app.isPackaged : undefined;
    const autoUpdater: AutoUpdaterLike | null =
      mod.autoUpdater && typeof mod.autoUpdater.setFeedURL === 'function'
        ? (mod.autoUpdater as AutoUpdaterLike)
        : null;
    return {
      autoUpdater,
      isPackaged,
      appVersion:
        typeof appVersion === 'string' && appVersion.trim().length > 0
          ? appVersion.trim()
          : undefined,
    };
  } catch {
    return { autoUpdater: null };
  }
}

export class AppUpdaterManager {
  private readonly autoUpdater: AutoUpdaterLike | null;
  private readonly now: () => number;
  private readonly timers: AppUpdaterTimers;
  private readonly log?: (message: string) => void;
  private readonly initialDelayMs: number;
  private readonly checkIntervalMs: number;

  private readonly supportedFlag: boolean;
  private readonly resolvedFeedUrl: string | null;

  private status: UpdateStatusSnapshot;
  private autoCheckEnabled: boolean;
  private feedConfigured = false;
  private listenersAttached = false;
  private started = false;
  private disposed = false;
  private initialCheckFired = false;
  private lastCheckManual = false;

  private initialTimerHandle: UpdaterTimerHandle | null = null;
  private hasInitialTimer = false;
  private intervalTimerHandle: UpdaterTimerHandle | null = null;
  private hasIntervalTimer = false;

  private readonly listeners = new Set<UpdateStatusListener>();

  // Bound Squirrel.Mac event handlers kept as stable references for removeListener().
  private readonly handleCheckingForUpdate: () => void;
  private readonly handleUpdateAvailable: () => void;
  private readonly handleUpdateNotAvailable: () => void;
  private readonly handleUpdateDownloaded: (
    event: unknown,
    releaseNotes?: unknown,
    releaseName?: unknown,
    releaseDate?: unknown,
    updateURL?: unknown,
  ) => void;
  private readonly handleError: (error: unknown) => void;

  constructor(options: AppUpdaterManagerOptions = {}) {
    const needsElectron =
      options.currentVersion === undefined ||
      options.isPackaged === undefined ||
      options.autoUpdater === undefined;
    const electronDefaults = needsElectron
      ? loadElectronUpdaterDefaults()
      : { autoUpdater: null };

    const currentVersion =
      normalizeOptionalString(options.currentVersion) ??
      normalizeOptionalString(electronDefaults.appVersion) ??
      '0.0.0';

    const platform = options.platform ?? process.platform;
    const isPackaged = options.isPackaged ?? electronDefaults.isPackaged ?? false;
    const resolvedAutoUpdater =
      options.autoUpdater !== undefined ? options.autoUpdater : electronDefaults.autoUpdater;

    this.now = options.now ?? (() => Date.now());
    this.timers = options.timers ?? DEFAULT_TIMERS;
    this.log = options.log;
    this.autoCheckEnabled = options.autoCheckEnabled ?? true;
    this.initialDelayMs = normalizeNonNegativeMs(
      options.initialDelayMs,
      DEFAULT_UPDATE_CHECK_DELAY_MS,
    );
    this.checkIntervalMs = normalizePositiveMs(
      options.checkIntervalMs,
      DEFAULT_UPDATE_CHECK_INTERVAL_MS,
    );

    this.supportedFlag = Boolean(isPackaged && platform === 'darwin' && resolvedAutoUpdater);
    this.autoUpdater = this.supportedFlag ? resolvedAutoUpdater : null;
    this.resolvedFeedUrl = this.supportedFlag
      ? resolveUpdateFeedUrl({
          arch: options.arch,
          repo: options.repo,
          overrideUrl: options.feedUrlOverride,
        })
      : null;

    this.status = {
      state: this.supportedFlag ? 'idle' : 'disabled',
      currentVersion,
      availableVersion: null,
      releaseName: null,
      releaseNotes: null,
      releaseDate: null,
      checkedAt: null,
      errorMessage: null,
      feedUrl: this.resolvedFeedUrl,
      supported: this.supportedFlag,
    };

    this.handleCheckingForUpdate = () => {
      if (this.disposed) return;
      this.log?.('updater: checking for update');
      this.updateStatus({
        state: 'checking',
        errorMessage: null,
      });
    };

    this.handleUpdateAvailable = () => {
      if (this.disposed) return;
      this.log?.('updater: update available; downloading');
      this.updateStatus({
        state: 'available',
        errorMessage: null,
      });
    };

    this.handleUpdateNotAvailable = () => {
      if (this.disposed) return;
      this.log?.('updater: application is up to date');
      this.updateStatus({
        state: 'up-to-date',
        checkedAt: this.now(),
        availableVersion: null,
        releaseName: null,
        releaseNotes: null,
        releaseDate: null,
        errorMessage: null,
      });
    };

    this.handleUpdateDownloaded = (
      _event: unknown,
      releaseNotes?: unknown,
      releaseName?: unknown,
      releaseDate?: unknown,
      updateURL?: unknown,
    ) => {
      if (this.disposed) return;
      const normalizedReleaseName = normalizeOptionalString(releaseName);
      const normalizedReleaseNotes = normalizeOptionalString(releaseNotes);
      const normalizedReleaseDate = normalizeReleaseDate(releaseDate);
      const normalizedUpdateUrl = normalizeOptionalString(updateURL);
      const availableVersion = parseVersionFromUpdateMetadata(
        normalizedReleaseName,
        normalizedUpdateUrl,
      );

      this.log?.(
        `updater: update downloaded (${availableVersion ?? normalizedReleaseName ?? 'unknown version'})`,
      );
      this.updateStatus({
        state: 'downloaded',
        checkedAt: this.now(),
        availableVersion,
        releaseName: normalizedReleaseName,
        releaseNotes: normalizedReleaseNotes,
        releaseDate: normalizedReleaseDate,
        errorMessage: null,
      });
    };

    this.handleError = (error: unknown) => {
      if (this.disposed) return;
      const errorMessage = sanitizeUpdateErrorMessage(error);
      this.log?.(`updater: error (${errorMessage})`);
      this.updateStatus({
        state: 'error',
        checkedAt: this.now(),
        errorMessage,
      });
    };

    if (this.supportedFlag && this.autoUpdater) {
      this.attachAutoUpdaterListeners();
      this.configureFeedUrl();
    }
  }

  get supported(): boolean {
    return this.supportedFlag;
  }

  get feedUrl(): string | null {
    return this.resolvedFeedUrl;
  }

  get lastCheckWasManual(): boolean {
    return this.lastCheckManual;
  }

  isAutoCheckEnabled(): boolean {
    return this.autoCheckEnabled;
  }

  isStarted(): boolean {
    return this.started;
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  getStatus(): UpdateStatusSnapshot {
    return { ...this.status };
  }

  /**
   * Starts automatic background update checks (initial delayed check + periodic
   * interval) when updates are supported and `autoCheckEnabled` is true.
   */
  start(): void {
    if (this.disposed || !this.supportedFlag) return;
    this.started = true;
    this.syncTimers();
  }

  /**
   * Stops background update timers without tearing down Squirrel.Mac listeners.
   */
  stop(): void {
    this.started = false;
    this.clearAllTimers();
  }

  /**
   * Enables or disables automatic background update checks live.
   */
  setAutoCheckEnabled(enabled: boolean): void {
    const next = Boolean(enabled);
    if (this.autoCheckEnabled === next) return;
    this.autoCheckEnabled = next;
    if (!this.disposed && this.supportedFlag && this.started) {
      this.syncTimers();
    }
  }

  /**
   * Triggers a Squirrel.Mac update check.
   *
   * - In disabled mode (`!supported`), resolves immediately with the current
   *   disabled snapshot without touching `autoUpdater`.
   * - Deduplicates overlapping checks while `checking`, `available`, or `downloaded`.
   * - Never rejects on synchronous `autoUpdater` errors; transitions to `error` state.
   */
  async checkForUpdates(options: CheckForUpdatesOptions = {}): Promise<UpdateStatusSnapshot> {
    const manual = options.manual !== false;

    if (this.disposed || !this.supportedFlag || !this.autoUpdater) {
      return this.getStatus();
    }

    if (
      this.status.state === 'checking' ||
      this.status.state === 'available' ||
      this.status.state === 'downloaded'
    ) {
      if (manual && (this.status.state === 'checking' || this.status.state === 'available')) {
        this.lastCheckManual = true;
      }
      return this.getStatus();
    }

    if (!this.feedConfigured) {
      this.configureFeedUrl();
      if (!this.feedConfigured) {
        return this.getStatus();
      }
    }

    this.lastCheckManual = manual;
    this.updateStatus({
      state: 'checking',
      errorMessage: null,
    });

    try {
      this.autoUpdater.checkForUpdates();
    } catch (error) {
      const errorMessage = sanitizeUpdateErrorMessage(error);
      this.log?.(`updater: checkForUpdates threw (${errorMessage})`);
      this.updateStatus({
        state: 'error',
        checkedAt: this.now(),
        errorMessage,
      });
    }

    return this.getStatus();
  }

  /**
   * Invokes `autoUpdater.quitAndInstall()` strictly when an update has finished
   * downloading (`state === 'downloaded'`).
   */
  quitAndInstall(): boolean {
    if (
      this.disposed ||
      !this.supportedFlag ||
      !this.autoUpdater ||
      this.status.state !== 'downloaded'
    ) {
      return false;
    }

    try {
      this.log?.('updater: quitting and installing update');
      this.autoUpdater.quitAndInstall();
      return true;
    } catch (error) {
      const errorMessage = sanitizeUpdateErrorMessage(error);
      this.log?.(`updater: quitAndInstall threw (${errorMessage})`);
      this.updateStatus({
        state: 'error',
        checkedAt: this.now(),
        errorMessage,
      });
      return false;
    }
  }

  /**
   * Subscribes to `UpdateStatusSnapshot` changes.
   * Listener errors are isolated, and the returned unsubscribe function is idempotent.
   */
  onChange(listener: UpdateStatusListener): () => void {
    if (this.disposed) {
      return () => {};
    }
    this.listeners.add(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.listeners.delete(listener);
    };
  }

  /**
   * Clears all timers, unregisters all `autoUpdater` listeners, and clears subscribers.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.started = false;
    this.clearAllTimers();
    this.detachAutoUpdaterListeners();
    this.listeners.clear();
  }

  private configureFeedUrl(): void {
    if (!this.autoUpdater || !this.resolvedFeedUrl || this.feedConfigured) return;

    try {
      this.autoUpdater.setFeedURL({
        url: this.resolvedFeedUrl,
        serverType: 'json',
      });
      this.feedConfigured = true;
      this.log?.(`updater: configured static JSON feed (${this.resolvedFeedUrl})`);
    } catch (error) {
      const errorMessage = sanitizeUpdateErrorMessage(error);
      this.log?.(`updater: setFeedURL failed (${errorMessage})`);
      this.feedConfigured = false;
      this.updateStatus({
        state: 'error',
        checkedAt: this.now(),
        errorMessage,
      });
    }
  }

  private attachAutoUpdaterListeners(): void {
    if (!this.autoUpdater || this.listenersAttached) return;
    this.autoUpdater.on('checking-for-update', this.handleCheckingForUpdate);
    this.autoUpdater.on('update-available', this.handleUpdateAvailable);
    this.autoUpdater.on('update-not-available', this.handleUpdateNotAvailable);
    this.autoUpdater.on('update-downloaded', this.handleUpdateDownloaded);
    this.autoUpdater.on('error', this.handleError);
    this.listenersAttached = true;
  }

  private detachAutoUpdaterListeners(): void {
    if (!this.autoUpdater || !this.listenersAttached) return;
    this.autoUpdater.removeListener('checking-for-update', this.handleCheckingForUpdate);
    this.autoUpdater.removeListener('update-available', this.handleUpdateAvailable);
    this.autoUpdater.removeListener('update-not-available', this.handleUpdateNotAvailable);
    this.autoUpdater.removeListener('update-downloaded', this.handleUpdateDownloaded);
    this.autoUpdater.removeListener('error', this.handleError);
    this.listenersAttached = false;
  }

  private syncTimers(): void {
    const shouldRun = !this.disposed && this.supportedFlag && this.started && this.autoCheckEnabled;
    if (!shouldRun) {
      this.clearAllTimers();
      return;
    }

    if (!this.initialCheckFired && !this.hasInitialTimer) {
      this.initialTimerHandle = this.timers.setTimeout(() => {
        this.hasInitialTimer = false;
        this.initialTimerHandle = null;
        this.initialCheckFired = true;
        if (!this.disposed && this.started && this.autoCheckEnabled) {
          void this.checkForUpdates({ manual: false });
        }
      }, this.initialDelayMs);
      this.hasInitialTimer = true;
    }

    if (!this.hasIntervalTimer) {
      this.intervalTimerHandle = this.timers.setInterval(() => {
        if (!this.disposed && this.started && this.autoCheckEnabled) {
          void this.checkForUpdates({ manual: false });
        }
      }, this.checkIntervalMs);
      this.hasIntervalTimer = true;
    }
  }

  private clearAllTimers(): void {
    if (this.hasInitialTimer) {
      this.timers.clearTimeout(this.initialTimerHandle);
      this.initialTimerHandle = null;
      this.hasInitialTimer = false;
    }
    if (this.hasIntervalTimer) {
      this.timers.clearInterval(this.intervalTimerHandle);
      this.intervalTimerHandle = null;
      this.hasIntervalTimer = false;
    }
  }

  private updateStatus(patch: Partial<UpdateStatusSnapshot>): void {
    const next: UpdateStatusSnapshot = {
      ...this.status,
      ...patch,
    };
    if (snapshotsEqual(this.status, next)) {
      return;
    }
    this.status = next;
    this.notifyListeners();
  }

  private notifyListeners(): void {
    if (this.listeners.size === 0) return;
    const snapshot = this.getStatus();
    for (const listener of Array.from(this.listeners)) {
      try {
        listener({ ...snapshot });
      } catch (error) {
        this.log?.(
          `updater: status listener error (${sanitizeUpdateErrorMessage(error)})`,
        );
      }
    }
  }
}

export function createAppUpdaterManager(
  options: AppUpdaterManagerOptions = {},
): AppUpdaterManager {
  return new AppUpdaterManager(options);
}
