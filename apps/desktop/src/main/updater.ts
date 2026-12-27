/**
 * Zero-dependency macOS auto-updater service backed by Electron's built-in
 * `autoUpdater` (Squirrel.Mac) in static JSON feed mode (`serverType: 'json'`).
 *
 * Streams the remote release archive ourselves to expose real byte-level
 * progress, target version, download speed, ETA, phase transitions, and cancel
 * support, then hands the verified local `.zip` to Squirrel.Mac over a
 * short-lived random-token `127.0.0.1` loopback HTTP server for native Apple
 * Developer ID signature verification and installation.
 *
 * Kept free of top-level `electron` value imports so pure-Node unit tests can
 * exercise feed resolution, metadata parsing, SemVer comparison, streaming
 * progress, loopback handoff, cancellation, deduplication, error handling, and
 * background scheduling without launching Electron.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AutoUpdater, FeedURLOptions } from 'electron';
import type { UpdateDownloadProgress, UpdateStatusSnapshot } from '../shared/contract';

export const DEFAULT_UPDATE_REPO = 'ariaghora/tilde-browser';
export const DEFAULT_UPDATE_CHECK_DELAY_MS = 30_000;
export const DEFAULT_UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
export const UPDATE_FEED_URL_ENV = 'TILDE_UPDATE_FEED_URL';

const DEFAULT_PROGRESS_THROTTLE_MS = 100;
const SPEED_EWMA_ALPHA = 0.35;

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

export interface UpdaterFetchInit {
  signal?: AbortSignal;
  redirect?: 'follow' | 'error' | 'manual';
  headers?: Record<string, string>;
}

export interface UpdaterFetchHeadersLike {
  get(name: string): string | null;
}

export interface UpdaterReadableStreamReaderLike {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel?(reason?: unknown): Promise<unknown>;
  releaseLock?(): void;
}

export interface UpdaterFetchBodyLike {
  getReader?: () => UpdaterReadableStreamReaderLike;
  [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array | Buffer | string>;
}

export interface UpdaterFetchResponseLike {
  ok: boolean;
  status: number;
  statusText?: string;
  headers?: UpdaterFetchHeadersLike | null;
  body?: UpdaterFetchBodyLike | null;
  text?(): Promise<string>;
  json?(): Promise<unknown>;
  arrayBuffer?(): Promise<ArrayBuffer>;
}

export type UpdaterFetchLike = (
  input: string,
  init?: UpdaterFetchInit,
) => Promise<UpdaterFetchResponseLike>;

export interface ParsedRemoteFeed {
  url: string;
  version: string;
  releaseName: string | null;
  releaseNotes: string | null;
  releaseDate: string | null;
}

export interface LoopbackServerHandle {
  feedUrl: string;
  zipUrl: string;
  close(): Promise<void> | void;
}

export interface CreateLoopbackServerOptions {
  zipPath: string;
  zipSize: number;
  feed: ParsedRemoteFeed;
  now: () => number;
}

export type CreateLoopbackServerFn = (
  options: CreateLoopbackServerOptions,
) => Promise<LoopbackServerHandle>;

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
  fetchImpl?: UpdaterFetchLike | null;
  createLoopbackServer?: CreateLoopbackServerFn;
  tempBaseDir?: string;
  progressThrottleMs?: number;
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
const STRICT_SEMVER_RE =
  /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/i;
const NUMERIC_IDENTIFIER_RE = /^\d+$/;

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

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

function parseStrictSemver(raw: string): ParsedSemver | null {
  const match = STRICT_SEMVER_RE.exec(raw.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const prerelease = match[4] ? match[4].split('.') : [];
  return { major, minor, patch, prerelease };
}

/**
 * Compares two SemVer 2.0.0 strings.
 * Returns `1` if `a > b`, `-1` if `a < b`, `0` if equal, or `null` if either
 * string is not a valid SemVer string.
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 | null {
  const pa = parseStrictSemver(a);
  const pb = parseStrictSemver(b);
  if (!pa || !pb) return null;

  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;

  const aHasPre = pa.prerelease.length > 0;
  const bHasPre = pb.prerelease.length > 0;
  if (!aHasPre && !bHasPre) return 0;
  if (!aHasPre && bHasPre) return 1;
  if (aHasPre && !bHasPre) return -1;

  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const idA = pa.prerelease[i];
    const idB = pb.prerelease[i];
    if (idA === undefined) return -1;
    if (idB === undefined) return 1;
    if (idA === idB) continue;

    const numA = NUMERIC_IDENTIFIER_RE.test(idA);
    const numB = NUMERIC_IDENTIFIER_RE.test(idB);
    if (numA && numB) {
      const nA = Number(idA);
      const nB = Number(idB);
      if (nA !== nB) return nA > nB ? 1 : -1;
      continue;
    }
    // Numeric identifiers always have lower precedence than non-numeric identifiers.
    if (numA && !numB) return -1;
    if (!numA && numB) return 1;
    return idA > idB ? 1 : -1;
  }

  return 0;
}

/**
 * Returns `true` strictly when `candidate` is a valid SemVer strictly newer
 * than `current`.
 */
export function isVersionNewer(candidate: string, current: string): boolean {
  const cmp = compareSemver(candidate, current);
  return cmp !== null && cmp > 0;
}

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * Parses either Electron static JSON feed format
 * (`{ currentRelease, releases: [{ version, updateTo: { version, url, name, notes, pub_date } }] }`)
 * or flat Squirrel.Mac JSON feed format (`{ url, name, notes, pub_date }`).
 */
export function parseRemoteFeedMetadata(raw: unknown): ParsedRemoteFeed | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }

  const record = raw as Record<string, unknown>;

  // 1. Static JSON feed format (`serverType: 'json'`) generated by release-mac.sh.
  if (Array.isArray(record.releases) && record.releases.length > 0) {
    const currentRelease = normalizeOptionalString(record.currentRelease);
    const entries = record.releases.filter(
      (item): item is Record<string, unknown> =>
        Boolean(item && typeof item === 'object' && !Array.isArray(item)),
    );

    let chosen: Record<string, unknown> | null = null;
    if (currentRelease) {
      chosen =
        entries.find(
          (entry) => normalizeOptionalString(entry.version) === currentRelease,
        ) ?? null;
    }

    if (!chosen && entries.length > 0) {
      // Pick highest valid SemVer entry if currentRelease did not match directly.
      for (const entry of entries) {
        const entryUpdateTo =
          entry.updateTo && typeof entry.updateTo === 'object' && !Array.isArray(entry.updateTo)
            ? (entry.updateTo as Record<string, unknown>)
            : null;
        const entryUrl = normalizeOptionalString(entryUpdateTo?.url);
        if (!entryUrl) continue;
        if (!chosen) {
          chosen = entry;
          continue;
        }
        const entryVer =
          normalizeOptionalString(entryUpdateTo?.version) ??
          normalizeOptionalString(entry.version);
        const chosenUpdateTo =
          chosen.updateTo && typeof chosen.updateTo === 'object' && !Array.isArray(chosen.updateTo)
            ? (chosen.updateTo as Record<string, unknown>)
            : null;
        const chosenVer =
          normalizeOptionalString(chosenUpdateTo?.version) ??
          normalizeOptionalString(chosen.version);
        if (entryVer && chosenVer && isVersionNewer(entryVer, chosenVer)) {
          chosen = entry;
        }
      }
    }

    if (chosen) {
      const updateTo =
        chosen.updateTo && typeof chosen.updateTo === 'object' && !Array.isArray(chosen.updateTo)
          ? (chosen.updateTo as Record<string, unknown>)
          : null;
      const url = normalizeOptionalString(updateTo?.url);
      const releaseName = normalizeOptionalString(updateTo?.name);
      const releaseNotes = normalizeOptionalString(updateTo?.notes);
      const releaseDate = normalizeReleaseDate(updateTo?.pub_date);
      const explicitVersion =
        normalizeOptionalString(updateTo?.version) ??
        normalizeOptionalString(chosen.version) ??
        currentRelease;
      const version =
        (explicitVersion ? extractSemverFromCandidate(explicitVersion) : null) ??
        parseVersionFromUpdateMetadata(releaseName, url);

      if (url && isValidHttpUrl(url) && version && parseStrictSemver(version)) {
        return {
          url,
          version,
          releaseName,
          releaseNotes,
          releaseDate,
        };
      }
    }
    return null;
  }

  // 2. Flat Squirrel.Mac JSON feed format (`{ url, name, notes, pub_date }`).
  const url = normalizeOptionalString(record.url);
  if (!url || !isValidHttpUrl(url)) {
    return null;
  }
  const releaseName = normalizeOptionalString(record.name);
  const releaseNotes = normalizeOptionalString(record.notes);
  const releaseDate = normalizeReleaseDate(record.pub_date);
  const explicitVersion = normalizeOptionalString(record.version);
  const version =
    (explicitVersion ? extractSemverFromCandidate(explicitVersion) : null) ??
    parseVersionFromUpdateMetadata(releaseName, url);

  if (!version || !parseStrictSemver(version)) {
    return null;
  }

  return {
    url,
    version,
    releaseName,
    releaseNotes,
    releaseDate,
  };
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

function parseContentLength(headers: UpdaterFetchHeadersLike | null | undefined): number | null {
  if (!headers || typeof headers.get !== 'function') return null;
  const raw = headers.get('content-length');
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value <= 0) return null;
  return value;
}

function safeRemoveTempDir(dirPath: string): void {
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch {
    // Ignore best-effort temp cleanup errors.
  }
}

function awaitOrAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | null> {
  if (signal.aborted) {
    return Promise.resolve(null);
  }
  return new Promise<T | null>((resolve, reject) => {
    const onAbort = () => {
      resolve(null);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(signal.aborted ? null : value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted) {
          resolve(null);
        } else {
          reject(err);
        }
      },
    );
  });
}

function startDefaultLoopbackServer(
  options: CreateLoopbackServerOptions,
): Promise<LoopbackServerHandle> {
  return new Promise<LoopbackServerHandle>((resolve, reject) => {
    const token = crypto.randomBytes(24).toString('hex');
    const feedRoute = `/${token}/feed.json`;
    const zipRoute = `/${token}/update.zip`;
    const sockets = new Set<Socket>();

    let feedUrl = '';
    let zipUrl = '';

    const server = http.createServer((req, res) => {
      const method = (req.method ?? 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Method Not Allowed');
        return;
      }

      const reqPath = (req.url ?? '').split('?')[0];

      if (reqPath === feedRoute) {
        const pubDate =
          options.feed.releaseDate ??
          new Date(options.now()).toISOString().replace(/\.\d{3}Z$/, 'Z');
        const payload = {
          currentRelease: options.feed.version,
          releases: [
            {
              version: options.feed.version,
              updateTo: {
                version: options.feed.version,
                pub_date: pubDate,
                notes: options.feed.releaseNotes ?? '',
                name: options.feed.releaseName ?? `Tilde ${options.feed.version}`,
                url: zipUrl,
              },
            },
          ],
        };
        const body = Buffer.from(JSON.stringify(payload), 'utf8');
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': String(body.byteLength),
          'Cache-Control': 'no-store',
        });
        if (method === 'HEAD') {
          res.end();
        } else {
          res.end(body);
        }
        return;
      }

      if (reqPath === zipRoute) {
        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Length': String(options.zipSize),
          'Cache-Control': 'no-store',
        });
        if (method === 'HEAD') {
          res.end();
          return;
        }
        const stream = fs.createReadStream(options.zipPath);
        stream.on('error', () => {
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          }
          res.end();
        });
        res.on('close', () => {
          stream.destroy();
        });
        stream.pipe(res);
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    });

    server.on('connection', (socket: Socket) => {
      sockets.add(socket);
      socket.on('close', () => {
        sockets.delete(socket);
      });
    });

    server.once('error', (err) => {
      reject(err);
    });

    server.listen(0, '127.0.0.1', () => {
      server.unref();
      const addr = server.address() as AddressInfo | null;
      if (!addr || typeof addr.port !== 'number') {
        server.close();
        reject(new Error('Failed to resolve loopback update server port.'));
        return;
      }

      const base = `http://127.0.0.1:${addr.port}`;
      feedUrl = `${base}${feedRoute}`;
      zipUrl = `${base}${zipRoute}`;

      let closed = false;
      resolve({
        feedUrl,
        zipUrl,
        close(): Promise<void> {
          if (closed) return Promise.resolve();
          closed = true;
          return new Promise<void>((resolveClose) => {
            for (const socket of sockets) {
              try {
                socket.destroy();
              } catch {
                // Ignore socket destroy errors.
              }
            }
            sockets.clear();
            if (typeof server.closeAllConnections === 'function') {
              try {
                server.closeAllConnections();
              } catch {
                // Ignore closeAllConnections errors.
              }
            }
            server.close(() => resolveClose());
          });
        },
      });
    });
  });
}

function downloadProgressEqual(
  a: UpdateDownloadProgress | null | undefined,
  b: UpdateDownloadProgress | null | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.phase === b.phase &&
    a.downloadedBytes === b.downloadedBytes &&
    a.totalBytes === b.totalBytes &&
    a.percent === b.percent &&
    a.bytesPerSecond === b.bytesPerSecond &&
    a.etaSeconds === b.etaSeconds &&
    a.startedAt === b.startedAt
  );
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
    a.supported === b.supported &&
    downloadProgressEqual(a.downloadProgress, b.downloadProgress)
  );
}

function cloneSnapshot(snapshot: UpdateStatusSnapshot): UpdateStatusSnapshot {
  const copy: UpdateStatusSnapshot = { ...snapshot };
  if (snapshot.downloadProgress) {
    copy.downloadProgress = { ...snapshot.downloadProgress };
  } else {
    delete copy.downloadProgress;
  }
  return copy;
}

interface ElectronUpdaterDefaults {
  autoUpdater: AutoUpdaterLike | null;
  fetchImpl: UpdaterFetchLike | null;
  isPackaged?: boolean;
  appVersion?: string;
}

function loadElectronUpdaterDefaults(): ElectronUpdaterDefaults {
  // Never invoke `require('electron')` outside an Electron runtime: the npm
  // package shim resolves/returns the binary path instead of Electron APIs.
  if (!process.versions?.electron) {
    return { autoUpdater: null, fetchImpl: null };
  }

  try {
    // Lazy require keeps this module runnable in pure-Node unit tests without Electron.
    // Note: outside Electron, `require('electron')` resolves to the binary path string.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron: unknown = require('electron');
    if (!electron || typeof electron !== 'object') {
      return { autoUpdater: null, fetchImpl: null };
    }
    const mod = electron as {
      app?: { isPackaged?: boolean; getVersion?: () => string };
      autoUpdater?: AutoUpdater;
      net?: { fetch?: (input: string, init?: RequestInit) => Promise<Response> };
    };
    const appVersion =
      typeof mod.app?.getVersion === 'function' ? mod.app.getVersion() : undefined;
    const isPackaged =
      typeof mod.app?.isPackaged === 'boolean' ? mod.app.isPackaged : undefined;
    const autoUpdater: AutoUpdaterLike | null =
      mod.autoUpdater && typeof mod.autoUpdater.setFeedURL === 'function'
        ? (mod.autoUpdater as AutoUpdaterLike)
        : null;
    const fetchImpl: UpdaterFetchLike | null =
      mod.net && typeof mod.net.fetch === 'function'
        ? (input, init) => mod.net!.fetch!(input, init as RequestInit)
        : typeof globalThis.fetch === 'function'
          ? (input, init) => globalThis.fetch(input, init as RequestInit)
          : null;
    return {
      autoUpdater,
      fetchImpl,
      isPackaged,
      appVersion:
        typeof appVersion === 'string' && appVersion.trim().length > 0
          ? appVersion.trim()
          : undefined,
    };
  } catch {
    return { autoUpdater: null, fetchImpl: null };
  }
}

export class AppUpdaterManager {
  private readonly autoUpdater: AutoUpdaterLike | null;
  private readonly fetchImpl: UpdaterFetchLike | null;
  private readonly createLoopbackServer: CreateLoopbackServerFn;
  private readonly tempBaseDir: string;
  private readonly progressThrottleMs: number;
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
  private usingLoopbackFeed = false;
  private listenersAttached = false;
  private started = false;
  private disposed = false;
  private initialCheckFired = false;
  private lastCheckManual = false;

  private activeSessionId = 0;
  private activeAbortController: AbortController | null = null;
  private activeTempDir: string | null = null;
  private activeLoopbackServer: LoopbackServerHandle | null = null;
  private handoffInProgress = false;
  private prefetchedFeed: ParsedRemoteFeed | null = null;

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
      options.autoUpdater === undefined ||
      options.fetchImpl === undefined;
    const electronDefaults = needsElectron
      ? loadElectronUpdaterDefaults()
      : { autoUpdater: null, fetchImpl: null };

    const currentVersion =
      normalizeOptionalString(options.currentVersion) ??
      normalizeOptionalString(electronDefaults.appVersion) ??
      '0.0.0';

    const platform = options.platform ?? process.platform;
    const isPackaged = options.isPackaged ?? electronDefaults.isPackaged ?? false;
    const resolvedAutoUpdater =
      options.autoUpdater !== undefined ? options.autoUpdater : electronDefaults.autoUpdater;
    const resolvedFetch =
      options.fetchImpl !== undefined ? options.fetchImpl : electronDefaults.fetchImpl;

    this.now = options.now ?? (() => Date.now());
    this.timers = options.timers ?? DEFAULT_TIMERS;
    this.log = options.log;
    this.createLoopbackServer = options.createLoopbackServer ?? startDefaultLoopbackServer;
    this.tempBaseDir =
      typeof options.tempBaseDir === 'string' && options.tempBaseDir.trim().length > 0
        ? options.tempBaseDir
        : os.tmpdir();
    this.progressThrottleMs = normalizeNonNegativeMs(
      options.progressThrottleMs,
      DEFAULT_PROGRESS_THROTTLE_MS,
    );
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
    this.fetchImpl = this.supportedFlag ? resolvedFetch : null;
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
      if (this.handoffInProgress) {
        // Stay in 'verifying' while Squirrel.Mac reads our localhost loopback feed.
        return;
      }
      this.log?.('updater: checking for update');
      this.updateStatus({
        state: 'checking',
        errorMessage: null,
        downloadProgress: null,
      });
    };

    this.handleUpdateAvailable = () => {
      if (this.disposed) return;
      if (this.handoffInProgress) {
        // Stay in 'verifying' while Squirrel.Mac pulls update.zip over localhost.
        return;
      }
      this.log?.('updater: update available; downloading');
      this.updateStatus({
        state: 'available',
        errorMessage: null,
        downloadProgress: {
          phase: 'downloading',
          downloadedBytes: 0,
          totalBytes: null,
          percent: null,
          bytesPerSecond: null,
          etaSeconds: null,
          startedAt: this.now(),
        },
      });
    };

    this.handleUpdateNotAvailable = () => {
      if (this.disposed) return;
      this.cleanupActiveDownload();
      this.log?.('updater: application is up to date');
      this.updateStatus({
        state: 'up-to-date',
        checkedAt: this.now(),
        availableVersion: null,
        releaseName: null,
        releaseNotes: null,
        releaseDate: null,
        errorMessage: null,
        downloadProgress: null,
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
      const prefetched = this.prefetchedFeed;
      this.cleanupActiveDownload();

      const normalizedReleaseName =
        normalizeOptionalString(releaseName) ?? prefetched?.releaseName ?? null;
      const normalizedReleaseNotes =
        normalizeOptionalString(releaseNotes) ?? prefetched?.releaseNotes ?? null;
      const normalizedReleaseDate =
        normalizeReleaseDate(releaseDate) ?? prefetched?.releaseDate ?? null;
      const normalizedUpdateUrl = normalizeOptionalString(updateURL);
      const availableVersion =
        parseVersionFromUpdateMetadata(normalizedReleaseName, normalizedUpdateUrl) ??
        prefetched?.version ??
        null;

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
        downloadProgress: null,
      });
    };

    this.handleError = (error: unknown) => {
      if (this.disposed) return;
      this.cleanupActiveDownload();
      const errorMessage = sanitizeUpdateErrorMessage(error);
      this.log?.(`updater: error (${errorMessage})`);
      this.updateStatus({
        state: 'error',
        checkedAt: this.now(),
        errorMessage,
        downloadProgress: null,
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
    return cloneSnapshot(this.status);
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
   * Triggers an update check.
   *
   * - In disabled mode (`!supported`), resolves immediately with the current
   *   disabled snapshot without touching `autoUpdater`.
   * - Deduplicates overlapping checks while `checking`, `available`, `verifying`,
   *   or `downloaded`.
   * - When `fetchImpl` is available, streams the remote feed & `.zip` archive
   *   with live byte progress, then hands off to Squirrel.Mac over localhost.
   * - Otherwise falls back seamlessly to direct `autoUpdater.checkForUpdates()`.
   * - Never rejects; transitions to `error` state on unexpected failures.
   */
  async checkForUpdates(options: CheckForUpdatesOptions = {}): Promise<UpdateStatusSnapshot> {
    const manual = options.manual !== false;

    if (this.disposed || !this.supportedFlag || !this.autoUpdater) {
      return this.getStatus();
    }

    if (
      this.status.state === 'checking' ||
      this.status.state === 'available' ||
      this.status.state === 'verifying' ||
      this.status.state === 'downloaded'
    ) {
      if (
        manual &&
        (this.status.state === 'checking' ||
          this.status.state === 'available' ||
          this.status.state === 'verifying')
      ) {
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
      downloadProgress: null,
    });

    if (this.fetchImpl && this.resolvedFeedUrl) {
      const sessionId = ++this.activeSessionId;
      const abortController = new AbortController();
      this.activeAbortController = abortController;
      void this.runPrefetchUpdateCheck(sessionId, abortController);
      return this.getStatus();
    }

    this.triggerDirectAutoUpdaterCheck();
    return this.getStatus();
  }

  /**
   * Cancels an in-flight prefetched update check or download (`checking` or
   * `available` state), cleaning up temporary files and returning cleanly to
   * `idle` without an error message.
   *
   * Returns `false` if nothing cancellable is in flight (including during
   * `verifying` or once `downloaded`).
   */
  cancelUpdateDownload(): boolean {
    if (this.disposed || !this.supportedFlag) {
      return false;
    }

    const isCancellableState =
      this.status.state === 'checking' || this.status.state === 'available';
    if (!isCancellableState || !this.activeAbortController) {
      return false;
    }

    this.log?.('updater: update download cancelled by user');
    this.activeSessionId += 1;
    this.cleanupActiveDownload();
    this.updateStatus({
      state: 'idle',
      availableVersion: null,
      releaseName: null,
      releaseNotes: null,
      releaseDate: null,
      errorMessage: null,
      downloadProgress: null,
    });
    return true;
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
        downloadProgress: null,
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
   * Clears all timers, aborts any active download, closes any loopback server,
   * removes temporary update files, unregisters all `autoUpdater` listeners,
   * and clears subscribers.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.started = false;
    this.activeSessionId += 1;
    this.clearAllTimers();
    this.cleanupActiveDownload();
    this.detachAutoUpdaterListeners();
    this.listeners.clear();
  }

  private async runPrefetchUpdateCheck(
    sessionId: number,
    abortController: AbortController,
  ): Promise<void> {
    const fetchImpl = this.fetchImpl;
    const feedUrl = this.resolvedFeedUrl;
    const autoUpdater = this.autoUpdater;
    if (!fetchImpl || !feedUrl || !autoUpdater) return;

    const signal = abortController.signal;
    const isStale = (): boolean =>
      this.disposed || this.activeSessionId !== sessionId || signal.aborted;

    let localTempDir: string | null = null;
    let fileHandle: fs.promises.FileHandle | null = null;
    let handoffStarted = false;

    try {
      // 1. Fetch remote static JSON feed.
      const feedResponse = await awaitOrAbort(
        fetchImpl(feedUrl, {
          signal,
          redirect: 'follow',
          headers: { Accept: 'application/json' },
        }),
        signal,
      );
      if (isStale() || !feedResponse) return;

      if (feedResponse.status === 204) {
        this.activeAbortController = null;
        this.log?.('updater: feed returned 204 No Content; up to date');
        this.updateStatus({
          state: 'up-to-date',
          checkedAt: this.now(),
          availableVersion: null,
          releaseName: null,
          releaseNotes: null,
          releaseDate: null,
          errorMessage: null,
          downloadProgress: null,
        });
        return;
      }

      if (!feedResponse.ok) {
        throw new Error(
          `Update feed request failed (HTTP ${feedResponse.status}${feedResponse.statusText ? ` ${feedResponse.statusText}` : ''}).`,
        );
      }

      let rawFeed: unknown;
      let malformedFeed = false;
      try {
        if (typeof feedResponse.json === 'function') {
          rawFeed = await awaitOrAbort(feedResponse.json(), signal);
        } else if (typeof feedResponse.text === 'function') {
          const text = await awaitOrAbort(feedResponse.text(), signal);
          if (text !== null) {
            rawFeed = JSON.parse(text);
          }
        } else {
          malformedFeed = true;
        }
      } catch {
        malformedFeed = true;
      }

      if (isStale()) return;

      const parsedFeed = malformedFeed ? null : parseRemoteFeedMetadata(rawFeed);
      if (!parsedFeed) {
        // Fallback safety: malformed remote feed JSON hands back to direct Squirrel.Mac.
        this.activeAbortController = null;
        this.log?.(
          'updater: remote feed JSON malformed or unrecognized; falling back to direct Squirrel.Mac check',
        );
        this.triggerDirectAutoUpdaterCheck();
        return;
      }

      // 2. Compare SemVer against currentVersion.
      if (!isVersionNewer(parsedFeed.version, this.status.currentVersion)) {
        this.activeAbortController = null;
        this.log?.(
          `updater: application is up to date (current=${this.status.currentVersion}, feed=${parsedFeed.version})`,
        );
        this.updateStatus({
          state: 'up-to-date',
          checkedAt: this.now(),
          availableVersion: null,
          releaseName: null,
          releaseNotes: null,
          releaseDate: null,
          errorMessage: null,
          downloadProgress: null,
        });
        return;
      }

      // 3. Newer version found — immediately transition to 'available' with live progress.
      const startedAt = this.now();
      this.log?.(
        `updater: update ${parsedFeed.version} available; downloading ${parsedFeed.url}`,
      );
      this.updateStatus({
        state: 'available',
        availableVersion: parsedFeed.version,
        releaseName: parsedFeed.releaseName,
        releaseNotes: parsedFeed.releaseNotes,
        releaseDate: parsedFeed.releaseDate,
        errorMessage: null,
        downloadProgress: {
          phase: 'downloading',
          downloadedBytes: 0,
          totalBytes: null,
          percent: null,
          bytesPerSecond: null,
          etaSeconds: null,
          startedAt,
        },
      });

      // 4. Stream-download the release archive to a private temporary directory.
      const zipResponse = await awaitOrAbort(
        fetchImpl(parsedFeed.url, {
          signal,
          redirect: 'follow',
        }),
        signal,
      );
      if (isStale() || !zipResponse) return;

      if (!zipResponse.ok) {
        throw new Error(
          `Update download failed (HTTP ${zipResponse.status}${zipResponse.statusText ? ` ${zipResponse.statusText}` : ''}).`,
        );
      }

      const totalBytes = parseContentLength(zipResponse.headers);
      localTempDir = fs.mkdtempSync(path.join(this.tempBaseDir, 'tilde-update-'));
      this.activeTempDir = localTempDir;
      const zipPath = path.join(localTempDir, 'update.zip');
      fileHandle = await fs.promises.open(zipPath, 'w');
      if (isStale()) return;

      let downloadedBytes = 0;
      let lastSampleTime = startedAt;
      let lastSampleBytes = 0;
      let smoothedBps: number | null = null;
      let lastEmitTime = startedAt;
      let lastEmitPercent: number | null = null;
      let lastEmitBytes = 0;
      let chunkCount = 0;

      const computeProgress = (nowMs: number): UpdateDownloadProgress => {
        const dtMs = nowMs - lastSampleTime;
        const dBytes = downloadedBytes - lastSampleBytes;
        if (dtMs > 0 && dBytes > 0) {
          const instantBps = (dBytes * 1000) / dtMs;
          smoothedBps =
            smoothedBps === null
              ? instantBps
              : SPEED_EWMA_ALPHA * instantBps + (1 - SPEED_EWMA_ALPHA) * smoothedBps;
          lastSampleTime = nowMs;
          lastSampleBytes = downloadedBytes;
        } else if (smoothedBps === null && nowMs > startedAt && downloadedBytes > 0) {
          smoothedBps = (downloadedBytes * 1000) / (nowMs - startedAt);
        }

        const bytesPerSecond =
          smoothedBps !== null && Number.isFinite(smoothedBps) && smoothedBps > 0
            ? Math.round(smoothedBps)
            : null;

        const percent =
          totalBytes !== null && totalBytes > 0
            ? Math.min(100, Math.max(0, Math.round((downloadedBytes / totalBytes) * 100)))
            : null;

        let etaSeconds: number | null = null;
        if (totalBytes !== null && bytesPerSecond !== null && bytesPerSecond > 0) {
          const remaining = Math.max(0, totalBytes - downloadedBytes);
          etaSeconds = remaining === 0 ? 0 : Math.max(1, Math.ceil(remaining / bytesPerSecond));
        }

        return {
          phase: 'downloading',
          downloadedBytes,
          totalBytes,
          percent,
          bytesPerSecond,
          etaSeconds,
          startedAt,
        };
      };

      const emitProgress = (force: boolean): void => {
        if (isStale()) return;
        const nowMs = this.now();
        const progress = computeProgress(nowMs);
        const percentJump =
          progress.percent !== null &&
          (lastEmitPercent === null || Math.abs(progress.percent - lastEmitPercent) >= 1);
        const timeElapsed = nowMs - lastEmitTime >= this.progressThrottleMs;
        const isFinal = totalBytes !== null && downloadedBytes >= totalBytes;

        if (!force && !percentJump && !timeElapsed && !isFinal) {
          return;
        }

        lastEmitTime = nowMs;
        lastEmitPercent = progress.percent;
        lastEmitBytes = downloadedBytes;
        this.updateStatus({
          downloadProgress: progress,
        });
      };

      // If Content-Length is known right away, surface totalBytes immediately.
      if (totalBytes !== null) {
        emitProgress(true);
      }

      const handleChunk = async (rawChunk: Uint8Array | Buffer | string): Promise<void> => {
        if (isStale() || !fileHandle) return;
        const bytes =
          typeof rawChunk === 'string'
            ? Buffer.from(rawChunk, 'utf8')
            : rawChunk instanceof Uint8Array
              ? rawChunk
              : Buffer.from(rawChunk);
        if (bytes.byteLength === 0) return;

        await fileHandle.write(bytes);
        if (isStale()) return;

        downloadedBytes += bytes.byteLength;
        chunkCount += 1;
        emitProgress(chunkCount === 1);
      };

      const body = zipResponse.body;
      if (body && typeof body.getReader === 'function') {
        const reader = body.getReader();
        const onAbort = () => {
          try {
            void reader.cancel?.('Update download cancelled')?.catch?.(() => {});
          } catch {
            // Ignore cancel errors.
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
        try {
          while (!isStale()) {
            const next = await awaitOrAbort(reader.read(), signal);
            if (!next || next.done || isStale()) break;
            if (next.value && next.value.byteLength > 0) {
              await handleChunk(next.value);
            }
          }
        } finally {
          signal.removeEventListener('abort', onAbort);
          try {
            reader.releaseLock?.();
          } catch {
            // Ignore lock release errors.
          }
        }
      } else if (body && typeof body[Symbol.asyncIterator] === 'function') {
        for await (const chunk of body as AsyncIterable<Uint8Array | Buffer | string>) {
          if (isStale()) break;
          await handleChunk(chunk);
        }
      } else if (typeof zipResponse.arrayBuffer === 'function') {
        const buf = await awaitOrAbort(zipResponse.arrayBuffer(), signal);
        if (buf && !isStale()) {
          await handleChunk(new Uint8Array(buf));
        }
      } else {
        throw new Error('Update download response had no readable body.');
      }

      if (isStale()) return;

      await fileHandle.close();
      fileHandle = null;

      if (downloadedBytes === 0) {
        throw new Error('Downloaded update archive is empty.');
      }

      const contentEncoding = zipResponse.headers?.get?.('content-encoding');
      if (totalBytes !== null && downloadedBytes < totalBytes && !contentEncoding) {
        throw new Error(
          `Incomplete update download (${downloadedBytes} of ${totalBytes} bytes).`,
        );
      }

      if (downloadedBytes > lastEmitBytes) {
        emitProgress(true);
      }

      // 5. Transition to 'verifying' and spin up loopback handoff for Squirrel.Mac.
      const finalBytes = downloadedBytes;
      // Download is complete; cancel is no longer allowed once verifying begins.
      this.activeAbortController = null;
      this.updateStatus({
        state: 'verifying',
        errorMessage: null,
        downloadProgress: {
          phase: 'verifying',
          downloadedBytes: finalBytes,
          totalBytes: finalBytes,
          percent: 100,
          bytesPerSecond: null,
          etaSeconds: 0,
          startedAt,
        },
      });

      const loopback = await this.createLoopbackServer({
        zipPath,
        zipSize: finalBytes,
        feed: parsedFeed,
        now: this.now,
      });

      if (this.disposed || this.activeSessionId !== sessionId) {
        await Promise.resolve(loopback.close()).catch(() => {});
        return;
      }

      this.activeLoopbackServer = loopback;
      this.prefetchedFeed = parsedFeed;
      this.handoffInProgress = true;
      handoffStarted = true;

      this.log?.(
        `updater: handing verified archive (${finalBytes} bytes) to Squirrel.Mac via ${loopback.feedUrl}`,
      );
      autoUpdater.setFeedURL({
        url: loopback.feedUrl,
        serverType: 'json',
      });
      this.feedConfigured = true;
      this.usingLoopbackFeed = true;
      autoUpdater.checkForUpdates();
    } catch (error) {
      if (isStale()) {
        return;
      }
      this.cleanupActiveDownload();
      const errorMessage = sanitizeUpdateErrorMessage(error);
      this.log?.(`updater: update prefetch failed (${errorMessage})`);
      this.updateStatus({
        state: 'error',
        checkedAt: this.now(),
        errorMessage,
        downloadProgress: null,
      });
    } finally {
      if (fileHandle) {
        try {
          await fileHandle.close();
        } catch {
          // Ignore close errors during abort/failure cleanup.
        }
        fileHandle = null;
      }
      if (!handoffStarted && localTempDir) {
        if (this.activeTempDir === localTempDir) {
          this.activeTempDir = null;
        }
        safeRemoveTempDir(localTempDir);
      }
    }
  }

  private triggerDirectAutoUpdaterCheck(): void {
    if (!this.autoUpdater || !this.resolvedFeedUrl) return;
    try {
      if (this.usingLoopbackFeed) {
        this.autoUpdater.setFeedURL({
          url: this.resolvedFeedUrl,
          serverType: 'json',
        });
        this.feedConfigured = true;
        this.usingLoopbackFeed = false;
      }
      this.autoUpdater.checkForUpdates();
    } catch (error) {
      const errorMessage = sanitizeUpdateErrorMessage(error);
      this.log?.(`updater: checkForUpdates threw (${errorMessage})`);
      this.updateStatus({
        state: 'error',
        checkedAt: this.now(),
        errorMessage,
        downloadProgress: null,
      });
    }
  }

  private cleanupActiveDownload(): void {
    const controller = this.activeAbortController;
    this.activeAbortController = null;
    if (controller && !controller.signal.aborted) {
      try {
        controller.abort();
      } catch {
        // Ignore abort errors during cleanup.
      }
    }

    const loopback = this.activeLoopbackServer;
    this.activeLoopbackServer = null;
    if (loopback) {
      try {
        const result = loopback.close();
        if (result && typeof (result as Promise<void>).catch === 'function') {
          void (result as Promise<void>).catch(() => {});
        }
      } catch {
        // Ignore close errors during cleanup.
      }
    }

    const tempDir = this.activeTempDir;
    this.activeTempDir = null;
    if (tempDir) {
      safeRemoveTempDir(tempDir);
    }

    this.handoffInProgress = false;
    this.prefetchedFeed = null;
  }

  private configureFeedUrl(): void {
    if (!this.autoUpdater || !this.resolvedFeedUrl || this.feedConfigured) return;

    try {
      this.autoUpdater.setFeedURL({
        url: this.resolvedFeedUrl,
        serverType: 'json',
      });
      this.feedConfigured = true;
      this.usingLoopbackFeed = false;
      this.log?.(`updater: configured static JSON feed (${this.resolvedFeedUrl})`);
    } catch (error) {
      const errorMessage = sanitizeUpdateErrorMessage(error);
      this.log?.(`updater: setFeedURL failed (${errorMessage})`);
      this.feedConfigured = false;
      this.updateStatus({
        state: 'error',
        checkedAt: this.now(),
        errorMessage,
        downloadProgress: null,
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
    if (next.downloadProgress) {
      next.downloadProgress = { ...next.downloadProgress };
    } else {
      delete next.downloadProgress;
    }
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
        listener(cloneSnapshot(snapshot));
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
