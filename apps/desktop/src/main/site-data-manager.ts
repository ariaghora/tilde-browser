/**
 * Safe, session-scoped browsing-data and per-site cleanup engine for Tilde.
 *
 * Operates exclusively on the browsing session (`session.defaultSession` in
 * production or an injectable `SiteDataSessionLike` in pure-Node unit tests).
 *
 * Safety invariants:
 * 1. Never targets the isolated shell partition (`SHELL_SESSION_PARTITION` /
 *    `persist:tilde-shell`). Both construction and every cleanup/query operation
 *    assert this invariant and fail closed.
 * 2. Never mutates bookmarks (only invokes history deletion on `BrowsingStore`)
 *    or loaded Chrome extensions (`chrome-extension://` origins are rejected and
 *    `session.extensions` is never accessed).
 * 3. Zero top-level `electron` value imports so pure-Node unit tests run cleanly.
 */

import type { Session as ElectronSession } from 'electron';
import * as path from 'node:path';
import { SHELL_SESSION_PARTITION } from './extensions/extension-manager';
import { matchesHostOrSubdomain, normalizeHostname } from './storage/browsing-store';

export type ClearDataRange = '15m' | '1h' | '24h' | '7d' | 'all';

export interface ClearDataCategories {
  cookies?: boolean;
  cache?: boolean;
  storage?: boolean;
  history?: boolean;
  downloads?: boolean;
}

export interface ClearDataRequest {
  range: ClearDataRange;
  categories: ClearDataCategories;
  /** Optional single web origin (e.g. `https://example.com`) to scope cleanup to one site. */
  origin?: string;
}

export interface ClearSiteDataOptions {
  /** Also remove matching host/subdomain history entries from `BrowsingStore` (default: false). */
  includeHistory?: boolean;
  /** Clear HTTP cache along with site storage/cookies (default: true). */
  includeCache?: boolean;
}

export interface ClearDataResult {
  range: ClearDataRange;
  sinceMs: number;
  origin?: string;
  cleared: {
    cookies: boolean;
    cache: boolean;
    storage: boolean;
    history: boolean;
    downloads: boolean;
  };
  counts: {
    cookiesRemoved: number;
    historyRemoved: number;
    downloadsCleared: number;
  };
  completedAt: number;
}

export type SiteDataStorageType =
  | 'cookies'
  | 'filesystem'
  | 'indexdb'
  | 'localstorage'
  | 'shadercache'
  | 'serviceworkers'
  | 'cachestorage';

export interface SiteDataClearStorageOptions {
  origin?: string;
  storages?: SiteDataStorageType[];
}

export interface SiteDataClearCodeCachesOptions {
  urls?: string[];
}

export interface SiteDataCookieLike {
  name: string;
  value?: string;
  domain?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  session?: boolean;
  hostOnly?: boolean;
  expirationDate?: number;
}

export interface SiteDataCookiesGetFilter {
  url?: string;
  name?: string;
  domain?: string;
  path?: string;
  secure?: boolean;
  session?: boolean;
  httpOnly?: boolean;
}

export interface SiteDataCookiesLike {
  get(filter: SiteDataCookiesGetFilter): Promise<SiteDataCookieLike[]>;
  remove(url: string, name: string): Promise<void>;
}

export interface SiteDataSessionLike {
  /** Optional partition name exposed by adapters or test doubles. */
  partition?: string;
  /** Electron `Session.getStoragePath()` used to verify non-shell storage paths. */
  getStoragePath?(): string | null;
  clearStorageData(options?: SiteDataClearStorageOptions): Promise<void>;
  clearCache(): Promise<void>;
  /** Clears V8 / WASM compiled code caches (`Session.clearCodeCaches`). */
  clearCodeCaches?(options: SiteDataClearCodeCachesOptions): Promise<void>;
  cookies: SiteDataCookiesLike;
}

/**
 * Narrow history-only slice of `BrowsingStore` so `SiteDataManager` cannot
 * accidentally invoke any bookmark mutation API.
 */
export interface SiteDataHistoryStoreLike {
  clearHistorySince(sinceMs: number): number;
  clearHistoryForHost(hostname: string, options?: { sinceMs?: number }): number;
}

export type ClearCompletedDownloadsCallback = () => number | void | Promise<number | void>;

export interface SiteDataManagerOptions {
  /** Browsing session to clean (`session.defaultSession` in Electron). */
  session?: SiteDataSessionLike | null;
  /** Optional explicit partition name associated with `session` (verified non-shell). */
  partition?: string;
  /** Optional forbidden session instances (e.g. shell session reference) that must never be targeted. */
  forbiddenSessions?: readonly (SiteDataSessionLike | null | undefined)[];
  /** History store (`BrowsingStore`) used for history deletion; bookmarks are never touched. */
  browsingStore?: SiteDataHistoryStoreLike | null;
  /** Optional callback (e.g. `() => downloadManager.clearCompleted()`) for download list cleanup. */
  clearCompletedDownloads?: ClearCompletedDownloadsCallback | null;
  /** Clock provider for deterministic timestamps (defaults to `Date.now`). */
  now?: () => number;
  /** Optional diagnostic logger. */
  log?: (message: string) => void;
}

// Compile-time check: real Electron `Session` must remain directly assignable to `SiteDataSessionLike`.
type AssertAssignable<To, _From extends To> = true;
type _VerifyElectronSessionAssignable = AssertAssignable<SiteDataSessionLike, ElectronSession>;
void (0 as unknown as _VerifyElectronSessionAssignable);

export const SITE_STORAGE_TYPES: readonly SiteDataStorageType[] = [
  'localstorage',
  'indexdb',
  'filesystem',
  'serviceworkers',
  'cachestorage',
  'shadercache',
];

export const CACHE_STORAGE_TYPES: readonly SiteDataStorageType[] = [
  'cachestorage',
  'shadercache',
];

export const FORBIDDEN_SHELL_PARTITIONS: readonly string[] = [
  SHELL_SESSION_PARTITION,
  `persist:${SHELL_SESSION_PARTITION}`,
];

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const RANGE_DURATIONS_MS: Readonly<Record<Exclude<ClearDataRange, 'all'>, number>> = {
  '15m': 15 * MINUTE_MS,
  '1h': HOUR_MS,
  '24h': DAY_MS,
  '7d': 7 * DAY_MS,
};

/**
 * Converts a `ClearDataRange` into a Unix epoch ms threshold (`sinceMs`).
 * Returns `0` for `'all'` so callers delete all entries regardless of age.
 */
export function rangeToSinceTimestamp(range: ClearDataRange, now: number = Date.now()): number {
  if (range === 'all') {
    return 0;
  }
  const duration = RANGE_DURATIONS_MS[range];
  if (duration === undefined) {
    throw new RangeError(`Unsupported clear data range: ${String(range)}`);
  }
  const baseNow = Number.isFinite(now) ? now : Date.now();
  return Math.max(0, baseNow - duration);
}

/**
 * Returns `true` when `partition` identifies Tilde's isolated shell partition
 * (`tilde-shell` or `persist:tilde-shell`).
 */
export function isShellPartitionName(partition: string | null | undefined): boolean {
  if (!partition) return false;
  const normalized = partition.trim().toLowerCase();
  if (!normalized) return false;
  const shellLower = SHELL_SESSION_PARTITION.toLowerCase();
  return normalized === shellLower || normalized === `persist:${shellLower}`;
}

function isShellStoragePath(storagePath: string | null | undefined): boolean {
  if (!storagePath) return false;
  const normalized = path.normalize(storagePath.trim());
  if (!normalized) return false;
  const segments = normalized
    .split(/[\\/]+/)
    .filter(Boolean)
    .map((segment) => segment.toLowerCase());
  if (segments.length < 2) return false;
  const last = segments[segments.length - 1];
  const parent = segments[segments.length - 2];
  return parent === 'partitions' && last === SHELL_SESSION_PARTITION.toLowerCase();
}

/**
 * Validates and normalizes a web origin (`http:` or `https:`) to `scheme://host[:port]`.
 * Rejects non-web schemes (including `chrome-extension:`, `about:`, `file:`, `data:`).
 */
export function normalizeSiteOrigin(rawOrigin: string): string {
  const trimmed = rawOrigin.trim();
  if (!trimmed) {
    throw new Error('Origin must be a non-empty http(s) URL or origin.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid site origin: ${rawOrigin}`);
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw new Error(`Unsupported origin scheme for site data cleanup: ${protocol}`);
  }
  if (!parsed.hostname || parsed.origin === 'null') {
    throw new Error(`Origin must include a valid hostname: ${rawOrigin}`);
  }
  return parsed.origin;
}

export interface HostClearTargets {
  /** Resolved `http://` and/or `https://` origins to clear (empty when unscoped). */
  origins: string[];
  /** Bare lowercased hostname (without scheme or port) for history matching. */
  hostname?: string;
}

/**
 * Resolves an optional Clear Browsing Data host filter into concrete web
 * origin(s) and a bare hostname:
 * - Explicit `http://` or `https://` URL/origin -> that exact normalized origin.
 * - Bare `host` or `host:port` (no scheme) -> both `https://<host>` and `http://<host>`.
 * - Non-http(s) schemes or malformed non-empty inputs throw to fail closed.
 */
export function resolveHostClearTargets(rawHost?: string): HostClearTargets {
  const trimmed = rawHost?.trim() ?? '';
  if (!trimmed) {
    return { origins: [] };
  }
  if (trimmed.includes('://')) {
    const origin = normalizeSiteOrigin(trimmed);
    return {
      origins: [origin],
      hostname: new URL(origin).hostname.toLowerCase(),
    };
  }
  const hostPart = trimmed.replace(/[/?#].*$/, '').trim();
  if (!hostPart) {
    throw new Error(`Invalid site host filter: ${rawHost}`);
  }
  const httpsOrigin = normalizeSiteOrigin(`https://${hostPart}`);
  const httpOrigin = normalizeSiteOrigin(`http://${hostPart}`);
  const origins = httpsOrigin === httpOrigin ? [httpsOrigin] : [httpsOrigin, httpOrigin];
  return {
    origins,
    hostname: new URL(httpsOrigin).hostname.toLowerCase(),
  };
}

function loadDefaultBrowsingSession(): SiteDataSessionLike | null {
  if (!process.versions?.electron) {
    return null;
  }
  try {
    // Lazy require keeps this module runnable in pure Node unit tests.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require('electron') as {
      session?: { defaultSession?: SiteDataSessionLike };
    };
    return electron.session?.defaultSession ?? null;
  } catch {
    return null;
  }
}

function cookieDedupKey(cookie: SiteDataCookieLike): string {
  const domain = (cookie.domain ?? '').toLowerCase();
  const cookiePath = cookie.path ?? '/';
  return `${domain}|${cookiePath}|${cookie.name}`;
}

function cookieMatchesOriginHost(cookie: SiteDataCookieLike, originHost: string): boolean {
  if (!cookie.domain) {
    return true;
  }
  const cookieHost = normalizeHostname(cookie.domain);
  if (!cookieHost) {
    return false;
  }
  if (cookieHost === originHost) {
    return true;
  }
  // Subdomain cookie under the target origin host (e.g. sub.example.com for example.com).
  if (matchesHostOrSubdomain(cookieHost, originHost)) {
    return true;
  }
  // Domain-wide parent cookie (e.g. .example.com applying to sub.example.com).
  const isDomainWide = cookie.hostOnly === false || cookie.domain.startsWith('.');
  if (isDomainWide && matchesHostOrSubdomain(originHost, cookieHost)) {
    return true;
  }
  return false;
}

function buildCookieRemovalUrl(cookie: SiteDataCookieLike, fallbackOrigin: string): string {
  const fallback = new URL(fallbackOrigin);
  const protocol = cookie.secure ? 'https:' : fallback.protocol === 'http:' ? 'http:' : 'https:';
  const rawDomain = (cookie.domain ?? fallback.hostname).replace(/^\.+|\.+$/g, '');
  const host = rawDomain || fallback.hostname;
  const port = host.toLowerCase() === fallback.hostname.toLowerCase() && fallback.port
    ? `:${fallback.port}`
    : '';
  const cookiePath = cookie.path && cookie.path.startsWith('/') ? cookie.path : '/';
  return `${protocol}//${host}${port}${cookiePath}`;
}

export class SiteDataManager {
  private readonly targetSession: SiteDataSessionLike | null;
  private readonly declaredPartition?: string;
  private readonly forbiddenSessions: readonly SiteDataSessionLike[];
  private readonly browsingStore: SiteDataHistoryStoreLike | null;
  private readonly clearCompletedDownloadsCallback: ClearCompletedDownloadsCallback | null;
  private readonly now: () => number;
  private readonly log?: (message: string) => void;

  constructor(options: SiteDataManagerOptions = {}) {
    this.declaredPartition = options.partition;
    this.forbiddenSessions = (options.forbiddenSessions ?? []).filter(
      (s): s is SiteDataSessionLike => Boolean(s),
    );
    this.targetSession =
      options.session === undefined ? loadDefaultBrowsingSession() : options.session;
    this.browsingStore = options.browsingStore ?? null;
    this.clearCompletedDownloadsCallback = options.clearCompletedDownloads ?? null;
    this.now = options.now ?? Date.now;
    this.log = options.log;

    this.assertSafeTargetSession();
  }

  /**
   * Enforces the strict partition safety invariant: the target session must never
   * be the isolated shell partition (`tilde-shell` / `persist:tilde-shell`).
   */
  private assertSafeTargetSession(): void {
    if (isShellPartitionName(this.declaredPartition)) {
      throw new Error(
        `Refusing to operate on isolated shell session partition "${this.declaredPartition}".`,
      );
    }
    if (!this.targetSession) {
      return;
    }
    if (isShellPartitionName(this.targetSession.partition)) {
      throw new Error(
        `Refusing to operate on isolated shell session partition "${this.targetSession.partition}".`,
      );
    }
    if (this.forbiddenSessions.includes(this.targetSession)) {
      throw new Error('Refusing to operate on a forbidden isolated shell session instance.');
    }
    const storagePath = this.targetSession.getStoragePath?.();
    if (isShellStoragePath(storagePath)) {
      throw new Error(
        `Refusing to operate on isolated shell session storage path "${storagePath}".`,
      );
    }
  }

  private requireSafeSession(): SiteDataSessionLike {
    this.assertSafeTargetSession();
    if (!this.targetSession) {
      throw new Error('No browsing session is configured for SiteDataManager.');
    }
    return this.targetSession;
  }

  private async getMatchingCookiesForOrigin(
    session: SiteDataSessionLike,
    normalizedOrigin: string,
  ): Promise<SiteDataCookieLike[]> {
    const hostname = new URL(normalizedOrigin).hostname.toLowerCase();
    const [byUrl, byDomain] = await Promise.all([
      session.cookies.get({ url: normalizedOrigin }),
      session.cookies.get({ domain: hostname }),
    ]);

    const seen = new Map<string, SiteDataCookieLike>();
    for (const cookie of [...byUrl, ...byDomain]) {
      if (!cookieMatchesOriginHost(cookie, hostname)) continue;
      const key = cookieDedupKey(cookie);
      if (!seen.has(key)) {
        seen.set(key, cookie);
      }
    }
    return Array.from(seen.values());
  }

  /**
   * Counts cookies in the browsing session matching the given web origin/domain.
   */
  async getCookieCountForOrigin(origin: string): Promise<number> {
    const session = this.requireSafeSession();
    const normalizedOrigin = normalizeSiteOrigin(origin);
    const matching = await this.getMatchingCookiesForOrigin(session, normalizedOrigin);
    return matching.length;
  }

  /**
   * Selectively clears requested browsing-data categories across the specified
   * time range or optional single web origin.
   *
   * Never mutates bookmarks, extensions, or the isolated shell session partition.
   */
  async clearBrowsingData(request: ClearDataRequest): Promise<ClearDataResult> {
    this.assertSafeTargetSession();

    const nowMs = this.now();
    const sinceMs = rangeToSinceTimestamp(request.range, nowMs);
    const normalizedOrigin =
      request.origin !== undefined ? normalizeSiteOrigin(request.origin) : undefined;
    const categories = request.categories ?? {};

    const wantCookies = Boolean(categories.cookies);
    const wantCache = Boolean(categories.cache);
    const wantStorage = Boolean(categories.storage);
    const wantHistory = Boolean(categories.history);
    const wantDownloads = Boolean(categories.downloads);

    const cleared = {
      cookies: false,
      cache: false,
      storage: false,
      history: false,
      downloads: false,
    };
    const counts = {
      cookiesRemoved: 0,
      historyRemoved: 0,
      downloadsCleared: 0,
    };

    const needsSession = wantCookies || wantCache || wantStorage;
    const session = needsSession ? this.requireSafeSession() : null;

    if (session) {
      const storageSet = new Set<SiteDataStorageType>();
      if (wantCookies) {
        storageSet.add('cookies');
      }
      if (wantStorage) {
        for (const storageType of SITE_STORAGE_TYPES) {
          storageSet.add(storageType);
        }
      }
      if (wantCache) {
        for (const storageType of CACHE_STORAGE_TYPES) {
          storageSet.add(storageType);
        }
      }
      const storagesToClear = Array.from(storageSet);

      if (normalizedOrigin) {
        if (wantCookies) {
          const matchingCookies = await this.getMatchingCookiesForOrigin(session, normalizedOrigin);
          for (const cookie of matchingCookies) {
            const removalUrl = buildCookieRemovalUrl(cookie, normalizedOrigin);
            await session.cookies.remove(removalUrl, cookie.name);
          }
          counts.cookiesRemoved = matchingCookies.length;
          cleared.cookies = true;
        }

        if (storagesToClear.length > 0) {
          await session.clearStorageData({
            origin: normalizedOrigin,
            storages: storagesToClear,
          });
          if (wantStorage) {
            cleared.storage = true;
          }
        }
      } else {
        if (wantCookies) {
          const allCookies = await session.cookies.get({});
          counts.cookiesRemoved = allCookies.length;
        }

        if (storagesToClear.length > 0) {
          await session.clearStorageData({ storages: storagesToClear });
          if (wantCookies) {
            cleared.cookies = true;
          }
          if (wantStorage) {
            cleared.storage = true;
          }
        }
      }

      if (wantCache) {
        await session.clearCache();
        await session.clearCodeCaches?.({});
        cleared.cache = true;
      }
    }

    if (wantHistory && this.browsingStore) {
      if (normalizedOrigin) {
        const hostname = new URL(normalizedOrigin).hostname;
        counts.historyRemoved =
          sinceMs > 0
            ? this.browsingStore.clearHistoryForHost(hostname, { sinceMs })
            : this.browsingStore.clearHistoryForHost(hostname);
      } else {
        counts.historyRemoved = this.browsingStore.clearHistorySince(sinceMs);
      }
      cleared.history = true;
    }

    if (wantDownloads && this.clearCompletedDownloadsCallback) {
      const removed = await this.clearCompletedDownloadsCallback();
      counts.downloadsCleared =
        typeof removed === 'number' && Number.isFinite(removed) ? Math.max(0, removed) : 0;
      cleared.downloads = true;
    }

    const completedAt = this.now();
    this.log?.(
      `[tilde:site-data] cleared range=${request.range}${normalizedOrigin ? ` origin=${normalizedOrigin}` : ''} cookies=${counts.cookiesRemoved} history=${counts.historyRemoved} downloads=${counts.downloadsCleared}`,
    );

    return {
      range: request.range,
      sinceMs,
      ...(normalizedOrigin ? { origin: normalizedOrigin } : {}),
      cleared,
      counts,
      completedAt,
    };
  }

  /**
   * Clears cookies, web storage (`localstorage`, `indexdb`, `filesystem`,
   * `serviceworkers`, `cachestorage`, `shadercache`), HTTP & V8/WASM code
   * caches for a single web origin, and optionally matching host/subdomain
   * browsing history.
   */
  async clearSiteDataForOrigin(
    origin: string,
    options: ClearSiteDataOptions = {},
  ): Promise<ClearDataResult> {
    const normalizedOrigin = normalizeSiteOrigin(origin);
    return this.clearBrowsingData({
      range: 'all',
      origin: normalizedOrigin,
      categories: {
        cookies: true,
        storage: true,
        cache: options.includeCache ?? true,
        history: Boolean(options.includeHistory),
        downloads: false,
      },
    });
  }
}

export function createSiteDataManager(options?: SiteDataManagerOptions): SiteDataManager {
  return new SiteDataManager(options);
}
