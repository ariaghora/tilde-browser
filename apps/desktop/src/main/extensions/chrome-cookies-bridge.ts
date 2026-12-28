/**
 * Per-profile `chrome.cookies` runtime bridge for Tilde.
 *
 * Wraps an Electron `Session.cookies`-compatible interface to implement
 * Chromium's `chrome.cookies` API (`get`, `getAll`, `set`, `remove`,
 * `getAllCookieStores`, and `onChanged`) with:
 * - Zero top-level `electron` value imports (type-only + injectable session/cookies).
 * - Strict per-profile isolation & explicit rejection of `SHELL_SESSION_PARTITION`.
 * - Full Electron <-> Chrome normalization of `sameSite`, `session`, `hostOnly`,
 *   `storeId`, and `onChanged` cause (`'expired-overwrite'` -> `'expired_overwrite'`).
 * - Clean `dispose()` that detaches all listeners.
 */

import type { Cookie as ElectronCookie, Cookies as ElectronCookies, Session } from 'electron';
import * as path from 'node:path';
import { SHELL_SESSION_PARTITION } from './extension-manager';

export const DEFAULT_CHROME_COOKIE_STORE_ID = '0';

export type ChromeCookieSameSiteStatus =
  | 'no_restriction'
  | 'lax'
  | 'strict'
  | 'unspecified';

export type ChromeCookieChangeCause =
  | 'evicted'
  | 'expired'
  | 'explicit'
  | 'expired_overwrite'
  | 'overwrite';

export interface ChromeCookie {
  name: string;
  value: string;
  domain: string;
  hostOnly: boolean;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite: ChromeCookieSameSiteStatus;
  session: boolean;
  expirationDate?: number;
  storeId: string;
}

export interface ChromeCookieGetDetails {
  url: string;
  name: string;
  storeId?: string;
}

export interface ChromeCookieGetAllDetails {
  url?: string;
  name?: string;
  domain?: string;
  path?: string;
  secure?: boolean;
  session?: boolean;
  storeId?: string;
}

export interface ChromeCookieSetDetails {
  url: string;
  name?: string;
  value?: string;
  domain?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: ChromeCookieSameSiteStatus;
  expirationDate?: number;
  storeId?: string;
}

export interface ChromeCookieRemoveDetails {
  url: string;
  name: string;
  storeId?: string;
}

export interface ChromeCookieRemoveResult {
  url: string;
  name: string;
  storeId: string;
}

export interface ChromeCookieStore {
  id: string;
  tabIds: number[];
}

export interface ChromeCookieChangeInfo {
  removed: boolean;
  cookie: ChromeCookie;
  cause: ChromeCookieChangeCause;
}

/** Minimal Electron `Cookie`-compatible record for pure-Node testability. */
export interface ElectronCookieLike {
  name: string;
  value: string;
  domain?: string;
  hostOnly?: boolean;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  session?: boolean;
  expirationDate?: number;
  sameSite?: string;
}

export interface ElectronCookiesFilterLike {
  url?: string;
  name?: string;
  domain?: string;
  path?: string;
  secure?: boolean;
  session?: boolean;
}

export interface ElectronCookiesSetDetailsLike {
  url: string;
  name?: string;
  value?: string;
  domain?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  expirationDate?: number;
  sameSite?: 'unspecified' | 'no_restriction' | 'lax' | 'strict';
}

export type ElectronCookiesChangedListener = (
  event: unknown,
  cookie: ElectronCookieLike,
  cause: string,
  removed: boolean,
) => void;

/** Minimal Electron `Session.cookies`-compatible adapter interface. */
export interface ElectronCookiesLike {
  get(filter: ElectronCookiesFilterLike): Promise<ElectronCookieLike[]>;
  set(details: ElectronCookiesSetDetailsLike): Promise<void>;
  remove(url: string, name: string): Promise<void>;
  on?(event: 'changed', listener: ElectronCookiesChangedListener): unknown;
  off?(event: 'changed', listener: ElectronCookiesChangedListener): unknown;
  removeListener?(event: 'changed', listener: ElectronCookiesChangedListener): unknown;
}

/** Minimal Electron `Session`-compatible wrapper for pure-Node testability. */
export interface ElectronCookieSessionLike {
  cookies: ElectronCookiesLike | ElectronCookies;
  partition?: string;
  getStoragePath?: () => string | null;
}

export interface ChromeCookiesBridgeOptions {
  /** Profile browsing session whose `.cookies` store this bridge wraps. */
  session?: ElectronCookieSessionLike | Session;
  /** Direct `Session.cookies` adapter (convenient for pure-Node unit tests). */
  cookies?: ElectronCookiesLike;
  /** Owning profile identifier; `'tilde-shell'` is strictly rejected. */
  profileId?: string;
  /** Chrome cookie store identifier (defaults to `'0'`). */
  storeId?: string;
  /** Returns active tab IDs belonging to this profile session for `getAllCookieStores()`. */
  getTabIds?: () => number[];
  /** Optional listener invoked whenever `chrome.cookies.onChanged` should fire. */
  onChanged?: (changeInfo: ChromeCookieChangeInfo) => void;
}

// ---------------------------------------------------------------------------
// Shell session guard & Chrome <-> Electron normalization helpers
// ---------------------------------------------------------------------------

function isShellSessionLike(session: unknown): boolean {
  if (!session || typeof session !== 'object') return false;
  const candidate = session as {
    partition?: unknown;
    getStoragePath?: () => string | null;
  };
  if (typeof candidate.partition === 'string') {
    const normalizedPartition = candidate.partition.trim().toLowerCase();
    if (
      normalizedPartition === SHELL_SESSION_PARTITION ||
      normalizedPartition === `persist:${SHELL_SESSION_PARTITION}`
    ) {
      return true;
    }
  }
  if (typeof candidate.getStoragePath === 'function') {
    try {
      const storagePath = candidate.getStoragePath();
      if (storagePath) {
        const segments = path
          .normalize(storagePath)
          .split(/[\\/]+/)
          .filter(Boolean)
          .map((s) => s.toLowerCase());
        if (
          segments.length >= 2 &&
          segments[segments.length - 2] === 'partitions' &&
          segments[segments.length - 1] === SHELL_SESSION_PARTITION
        ) {
          return true;
        }
      }
    } catch {
      // ignore
    }
  }
  if (process.versions?.electron) {
    try {
      // Lazy require keeps this module 100% pure-Node testable.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const electron = require('electron') as {
        session?: { fromPartition?: (partition: string) => unknown };
      };
      const shellSes = electron.session?.fromPartition?.(SHELL_SESSION_PARTITION);
      if (shellSes && shellSes === session) {
        return true;
      }
    } catch {
      // ignore
    }
  }
  return false;
}

/** Normalizes Electron's `Cookie.sameSite` into Chrome's `SameSiteStatus`. */
export function normalizeElectronSameSiteToChrome(
  sameSite: string | undefined,
): ChromeCookieSameSiteStatus {
  if (!sameSite || typeof sameSite !== 'string') return 'unspecified';
  switch (sameSite.trim().toLowerCase()) {
    case 'no_restriction':
    case 'none':
      return 'no_restriction';
    case 'lax':
      return 'lax';
    case 'strict':
      return 'strict';
    default:
      return 'unspecified';
  }
}

/** Normalizes Chrome's `SameSiteStatus` into Electron's `CookiesSetDetails.sameSite`. */
export function normalizeChromeSameSiteToElectron(
  sameSite: string | undefined,
): 'unspecified' | 'no_restriction' | 'lax' | 'strict' | undefined {
  if (sameSite === undefined) return undefined;
  switch (sameSite.trim().toLowerCase()) {
    case 'no_restriction':
    case 'none':
      return 'no_restriction';
    case 'lax':
      return 'lax';
    case 'strict':
      return 'strict';
    case 'unspecified':
      return 'unspecified';
    default:
      throw new Error(`Invalid cookie sameSite value: "${sameSite}"`);
  }
}

/**
 * Normalizes Electron's `cookies.on('changed')` cause into Chrome's
 * `chrome.cookies.OnChangedCause` (notably mapping `'expired-overwrite'` ->
 * `'expired_overwrite'`).
 */
export function normalizeElectronCookieChangeCause(cause: string): ChromeCookieChangeCause {
  switch (cause) {
    case 'evicted':
      return 'evicted';
    case 'expired':
      return 'expired';
    case 'overwrite':
      return 'overwrite';
    case 'expired-overwrite':
    case 'expired_overwrite':
      return 'expired_overwrite';
    case 'explicit':
    default:
      return 'explicit';
  }
}

/** Converts an Electron `Cookie` into a spec-compliant `ChromeCookie`. */
export function electronCookieToChromeCookie(
  cookie: ElectronCookieLike | ElectronCookie,
  storeId: string = DEFAULT_CHROME_COOKIE_STORE_ID,
): ChromeCookie {
  const domain = typeof cookie.domain === 'string' ? cookie.domain : '';
  const hostOnly =
    typeof cookie.hostOnly === 'boolean' ? cookie.hostOnly : !domain.startsWith('.');
  const isSession =
    typeof cookie.session === 'boolean'
      ? cookie.session
      : typeof cookie.expirationDate !== 'number';
  const normalized: ChromeCookie = {
    name: cookie.name,
    value: cookie.value,
    domain,
    hostOnly,
    path: typeof cookie.path === 'string' && cookie.path.length > 0 ? cookie.path : '/',
    secure: Boolean(cookie.secure),
    httpOnly: Boolean(cookie.httpOnly),
    sameSite: normalizeElectronSameSiteToChrome(cookie.sameSite),
    session: isSession,
    storeId,
  };
  if (!isSession && typeof cookie.expirationDate === 'number' && Number.isFinite(cookie.expirationDate)) {
    normalized.expirationDate = cookie.expirationDate;
  }
  return normalized;
}

function parseValidCookieUrl(rawUrl: string): URL {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('Cookie operation requires a valid "url"');
  }
  try {
    return new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid cookie URL: "${rawUrl}"`);
  }
}

function normalizeUniqueTabIds(tabIds: number[]): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const id of tabIds) {
    if (typeof id === 'number' && Number.isInteger(id) && id > 0 && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// ChromeCookiesBridge
// ---------------------------------------------------------------------------

export class ChromeCookiesBridge {
  readonly profileId?: string;
  readonly storeId: string;
  private readonly cookies: ElectronCookiesLike;
  private readonly getTabIds?: () => number[];
  private readonly changeListeners = new Set<(changeInfo: ChromeCookieChangeInfo) => void>();
  private disposed = false;

  private readonly handleElectronCookieChanged: ElectronCookiesChangedListener = (
    _event,
    cookie,
    cause,
    removed,
  ) => {
    if (this.disposed || !cookie) return;
    const changeInfo: ChromeCookieChangeInfo = {
      removed: Boolean(removed),
      cookie: electronCookieToChromeCookie(cookie, this.storeId),
      cause: normalizeElectronCookieChangeCause(cause),
    };
    for (const listener of Array.from(this.changeListeners)) {
      try {
        listener(changeInfo);
      } catch {
        // Isolate listener failures.
      }
    }
  };

  constructor(options: ChromeCookiesBridgeOptions) {
    if (options.profileId === SHELL_SESSION_PARTITION) {
      throw new Error(
        `Refusing to attach ChromeCookiesBridge to isolated shell partition "${SHELL_SESSION_PARTITION}".`,
      );
    }
    if (options.session && isShellSessionLike(options.session)) {
      throw new Error(
        `Refusing to attach ChromeCookiesBridge to isolated shell session "${SHELL_SESSION_PARTITION}".`,
      );
    }

    const cookiesAdapter = (options.cookies ??
      options.session?.cookies) as ElectronCookiesLike | undefined;
    if (
      !cookiesAdapter ||
      typeof cookiesAdapter.get !== 'function' ||
      typeof cookiesAdapter.set !== 'function' ||
      typeof cookiesAdapter.remove !== 'function'
    ) {
      throw new Error('ChromeCookiesBridge requires a valid Electron Session.cookies adapter.');
    }

    this.profileId = options.profileId;
    this.storeId = options.storeId?.trim() || DEFAULT_CHROME_COOKIE_STORE_ID;
    this.cookies = cookiesAdapter;
    this.getTabIds = options.getTabIds;

    if (options.onChanged) {
      this.changeListeners.add(options.onChanged);
    }

    if (typeof this.cookies.on === 'function') {
      this.cookies.on('changed', this.handleElectronCookieChanged);
    }
  }

  async get(details: ChromeCookieGetDetails): Promise<ChromeCookie | null> {
    this.assertNotDisposed();
    const parsedUrl = parseValidCookieUrl(details?.url);
    if (typeof details?.name !== 'string') {
      throw new Error('chrome.cookies.get requires a string "name"');
    }
    if (details.storeId !== undefined && details.storeId !== this.storeId) {
      return null;
    }

    const matches = await this.cookies.get({
      url: parsedUrl.toString(),
      name: details.name,
    });
    if (!Array.isArray(matches) || matches.length === 0) {
      return null;
    }

    // Chromium returns the cookie with the longest matching path first.
    const sorted = [...matches].sort((a, b) => (b.path?.length ?? 0) - (a.path?.length ?? 0));
    return electronCookieToChromeCookie(sorted[0], this.storeId);
  }

  async getAll(details: ChromeCookieGetAllDetails = {}): Promise<ChromeCookie[]> {
    this.assertNotDisposed();
    if (details.storeId !== undefined && details.storeId !== this.storeId) {
      return [];
    }

    const filter: ElectronCookiesFilterLike = {};
    if (typeof details.url === 'string' && details.url.trim()) {
      filter.url = parseValidCookieUrl(details.url).toString();
    }
    if (typeof details.name === 'string') filter.name = details.name;
    if (typeof details.domain === 'string') filter.domain = details.domain;
    if (typeof details.path === 'string') filter.path = details.path;
    if (typeof details.secure === 'boolean') filter.secure = details.secure;
    if (typeof details.session === 'boolean') filter.session = details.session;

    const raw = await this.cookies.get(filter);
    if (!Array.isArray(raw)) return [];

    return raw
      .map((entry) => electronCookieToChromeCookie(entry, this.storeId))
      .filter((cookie) => {
        if (typeof details.name === 'string' && cookie.name !== details.name) return false;
        if (typeof details.path === 'string' && cookie.path !== details.path) return false;
        if (typeof details.secure === 'boolean' && cookie.secure !== details.secure) return false;
        if (typeof details.session === 'boolean' && cookie.session !== details.session) return false;
        return true;
      });
  }

  async set(details: ChromeCookieSetDetails): Promise<ChromeCookie> {
    this.assertNotDisposed();
    const parsedUrl = parseValidCookieUrl(details?.url);
    if (details.storeId !== undefined && details.storeId !== this.storeId) {
      throw new Error(`Invalid cookie storeId: "${details.storeId}"`);
    }

    const name = details.name ?? '';
    const value = details.value ?? '';
    const electronSameSite = normalizeChromeSameSiteToElectron(details.sameSite);

    const setPayload: ElectronCookiesSetDetailsLike = {
      url: parsedUrl.toString(),
      name,
      value,
      ...(details.domain !== undefined ? { domain: details.domain } : {}),
      ...(details.path !== undefined ? { path: details.path } : {}),
      ...(typeof details.secure === 'boolean' ? { secure: details.secure } : {}),
      ...(typeof details.httpOnly === 'boolean' ? { httpOnly: details.httpOnly } : {}),
      ...(electronSameSite !== undefined ? { sameSite: electronSameSite } : {}),
      ...(typeof details.expirationDate === 'number'
        ? { expirationDate: details.expirationDate }
        : {}),
    };

    await this.cookies.set(setPayload);

    const stored = await this.get({
      url: parsedUrl.toString(),
      name,
      storeId: this.storeId,
    });
    if (stored) {
      return stored;
    }

    // Fallback when a cookie was written with a past expirationDate or under a mock adapter.
    const domain = details.domain ?? parsedUrl.hostname;
    const isSession = typeof details.expirationDate !== 'number';
    return {
      name,
      value,
      domain,
      hostOnly: details.domain === undefined,
      path: details.path || parsedUrl.pathname || '/',
      secure: Boolean(details.secure),
      httpOnly: Boolean(details.httpOnly),
      sameSite: normalizeElectronSameSiteToChrome(details.sameSite),
      session: isSession,
      ...(!isSession ? { expirationDate: details.expirationDate } : {}),
      storeId: this.storeId,
    };
  }

  async remove(details: ChromeCookieRemoveDetails): Promise<ChromeCookieRemoveResult | null> {
    this.assertNotDisposed();
    const parsedUrl = parseValidCookieUrl(details?.url);
    if (typeof details?.name !== 'string') {
      throw new Error('chrome.cookies.remove requires a string "name"');
    }
    if (details.storeId !== undefined && details.storeId !== this.storeId) {
      return null;
    }

    const existing = await this.cookies.get({
      url: parsedUrl.toString(),
      name: details.name,
    });
    if (!Array.isArray(existing) || existing.length === 0) {
      return null;
    }

    await this.cookies.remove(parsedUrl.toString(), details.name);
    return {
      url: parsedUrl.toString(),
      name: details.name,
      storeId: this.storeId,
    };
  }

  async getAllCookieStores(): Promise<ChromeCookieStore[]> {
    this.assertNotDisposed();
    const rawIds = this.getTabIds ? this.getTabIds() : [];
    return [
      {
        id: this.storeId,
        tabIds: normalizeUniqueTabIds(rawIds),
      },
    ];
  }

  subscribeChanged(listener: (changeInfo: ChromeCookieChangeInfo) => void): () => void {
    if (this.disposed) return () => undefined;
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (typeof this.cookies.off === 'function') {
      this.cookies.off('changed', this.handleElectronCookieChanged);
    } else if (typeof this.cookies.removeListener === 'function') {
      this.cookies.removeListener('changed', this.handleElectronCookieChanged);
    }
    this.changeListeners.clear();
  }

  // ---------------------------------------------------------------- internals

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error('ChromeCookiesBridge has been disposed.');
    }
  }
}
