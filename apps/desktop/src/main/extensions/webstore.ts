/**
 * Zero-dependency Chrome Web Store `.crx` downloader, URL/ID parser,
 * CRX header/manifest verifier, and human-readable permission formatter.
 *
 * Intentionally avoids top-level `electron` value imports so pure-Node unit
 * tests run directly without an Electron runtime.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { extractCrxBufferToDir, parseCrxBuffer } from './crx';
import { parseExtensionManifest } from './manifest';

export const CHROME_EXTENSION_ID_RE = /^[a-p]{32}$/;
export const OMAHA_CRX_UPDATE_BASE_URL = 'https://clients2.google.com/service/update2/crx';
export const DEFAULT_OMAHA_CHROME_VERSION = '130.0.0.0';
export const DEFAULT_MAX_CRX_BYTES = 100 * 1024 * 1024; // 100 MB
export const DEFAULT_PROGRESS_THROTTLE_MS = 60;
const DEFAULT_MAX_REDIRECTS = 10;

export type WebStoreErrorCode =
  | 'INVALID_TARGET'
  | 'UNAVAILABLE'
  | 'HTTP_ERROR'
  | 'SIZE_LIMIT'
  | 'ABORTED'
  | 'ID_MISMATCH'
  | 'INVALID_CRX'
  | 'INVALID_MANIFEST'
  | 'NETWORK_ERROR';

export class WebStoreError extends Error {
  readonly code: WebStoreErrorCode;
  readonly status?: number;

  constructor(code: WebStoreErrorCode, message: string, options?: { status?: number; cause?: unknown }) {
    super(message);
    this.code = code;
    this.name = code === 'ABORTED' ? 'AbortError' : 'WebStoreError';
    if (options?.status !== undefined) {
      this.status = options.status;
    }
    if (options?.cause !== undefined) {
      (this as { cause?: unknown }).cause = options.cause;
    }
  }
}

export interface ParsedChromeWebStoreTarget {
  extensionId: string;
  source: 'id' | 'url';
  slug?: string;
  canonicalUrl: string;
  inputUrl?: string;
}

export interface BuildOmahaCrxUrlOptions {
  prodVersion?: string;
}

export interface CrxDownloadProgress {
  downloadedBytes: number;
  totalBytes: number | null;
  percent: number | null;
}

export interface WebStoreHeadersLike {
  get(name: string): string | null;
}

export interface WebStoreResponseLike {
  ok: boolean;
  status: number;
  statusText?: string;
  url?: string;
  headers: WebStoreHeadersLike;
  body?: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> | null;
  arrayBuffer?: () => Promise<ArrayBuffer>;
}

export interface WebStoreFetchInit {
  method?: string;
  redirect?: 'follow' | 'manual' | 'error';
  signal?: AbortSignal;
  headers?: Record<string, string>;
}

export type WebStoreFetchLike = (
  url: string,
  init?: WebStoreFetchInit,
) => Promise<WebStoreResponseLike>;

export interface DownloadChromeWebStoreCrxOptions {
  prodVersion?: string;
  maxBytes?: number;
  signal?: AbortSignal;
  onProgress?: (progress: CrxDownloadProgress) => void;
  progressThrottleMs?: number;
  fetchImpl?: WebStoreFetchLike;
  maxRedirects?: number;
}

export interface DownloadChromeWebStoreCrxResult {
  extensionId: string;
  buffer: Buffer;
  bytes: number;
  sourceUrl: string;
  finalUrl: string;
}

export interface ExtensionPermissionSummary {
  id: string;
  label: string;
  detail?: string;
  highImpact?: boolean;
}

export interface FormatExtensionPermissionsInput {
  permissions?: readonly string[];
  optionalPermissions?: readonly string[];
  hostPermissions?: readonly string[];
  optionalHostPermissions?: readonly string[];
  contentScriptMatches?: readonly string[];
}

export interface ExtractedManifestPermissionLists {
  permissions: string[];
  optionalPermissions: string[];
  hostPermissions: string[];
  optionalHostPermissions: string[];
  contentScriptMatches: string[];
}

export interface InspectWebStoreCrxOptions {
  /** Expected 32-char Chrome Web Store extension ID (hard security invariant). */
  expectedId: string;
  /** Optional parent directory for temporary staging (defaults to `os.tmpdir()`). */
  stagingParentDir?: string;
  /**
   * When true, cleans up the temporary staging directory immediately after inspection.
   * Defaults to false so callers can atomically commit `stagedDir` on user confirmation
   * and call `cleanup()` on cancel or error.
   */
  autoCleanup?: boolean;
}

export interface WebStoreCrxInspection {
  extensionId: string;
  formatVersion: 2 | 3;
  fileCount: number;
  manifestVersion: number;
  name: string;
  version: string;
  description: string;
  iconDataUrl?: string;
  defaultPopup?: string;
  actionTitle?: string;
  optionsPage?: string;
  permissions: string[];
  optionalPermissions: string[];
  hostPermissions: string[];
  permissionSummaries: ExtensionPermissionSummary[];
  stagedDir?: string;
  cleanup: () => void;
  rawManifest: Record<string, unknown>;
}

export interface InspectWebStoreManifestInput {
  id: string;
  manifest: string | Record<string, unknown>;
  localizedName?: string;
  iconUrl?: string;
}

export interface WebStoreManifestInspection {
  extensionId: string;
  name: string;
  version: string;
  description: string;
  manifestVersion?: number;
  iconUrl?: string;
  permissions: string[];
  optionalPermissions: string[];
  hostPermissions: string[];
  permissionSummaries: ExtensionPermissionSummary[];
  rawManifest: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// CWS URL & Extension ID parsing
// ---------------------------------------------------------------------------

function containsPathTraversalOrControlChars(raw: string): boolean {
  if (/[\x00-\x1f\x7f\\]/.test(raw)) return true;
  if (raw.includes('..')) return true;
  if (/%2e/i.test(raw) || /%2f/i.test(raw) || /%5c/i.test(raw)) return true;
  return false;
}

function isValidSlugSegment(segment: string): boolean {
  if (!segment || segment.length > 256) return false;
  if (segment === '.' || segment === '..') return false;
  if (/[\\/\x00-\x1f\x7f]/.test(segment)) return false;
  return true;
}

/** Returns true when `value` is a valid 32-character Chromium extension ID (`a`–`p`). */
export function isValidChromeExtensionId(value: string): boolean {
  return CHROME_EXTENSION_ID_RE.test(value.trim().toLowerCase());
}

/** Normalizes a raw 32-char Chromium extension ID to lowercase, or returns `null`. */
export function normalizeChromeExtensionId(value: string): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return CHROME_EXTENSION_ID_RE.test(normalized) ? normalized : null;
}

/**
 * Parses either a raw 32-character Chromium extension ID (`^[a-p]{32}$`, case-insensitive)
 * or a Chrome Web Store detail URL:
 * - `https://chromewebstore.google.com/detail/<slug>/<32-char-id>`
 * - `https://chromewebstore.google.com/detail/<32-char-id>`
 * - `https://chrome.google.com/webstore/detail/<slug>/<32-char-id>`
 * - `https://chrome.google.com/webstore/detail/<32-char-id>`
 *
 * Rejects invalid IDs, non-CWS URLs, non-HTTPS schemes, and path-traversal inputs.
 */
export function parseChromeWebStoreTarget(input: string): ParsedChromeWebStoreTarget | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed || containsPathTraversalOrControlChars(trimmed)) {
    return null;
  }

  // Case 1: Raw 32-char Chromium extension ID
  if (/^[A-Za-z]{32}$/.test(trimmed)) {
    const normalizedId = normalizeChromeExtensionId(trimmed);
    if (!normalizedId) return null;
    return {
      extensionId: normalizedId,
      source: 'id',
      canonicalUrl: `https://chromewebstore.google.com/detail/${normalizedId}`,
    };
  }

  // Case 2: Chrome Web Store HTTPS URL
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.port && parsed.port !== '443') return null;

  const host = parsed.hostname.toLowerCase();
  const segments = parsed.pathname.split('/').filter((segment) => segment.length > 0);

  let slug: string | undefined;
  let rawId: string | undefined;

  if (host === 'chromewebstore.google.com') {
    if (segments[0]?.toLowerCase() !== 'detail') return null;
    if (segments.length === 2) {
      rawId = segments[1];
    } else if (segments.length === 3) {
      slug = segments[1];
      rawId = segments[2];
    } else {
      return null;
    }
  } else if (host === 'chrome.google.com') {
    if (segments[0]?.toLowerCase() !== 'webstore' || segments[1]?.toLowerCase() !== 'detail') {
      return null;
    }
    if (segments.length === 3) {
      rawId = segments[2];
    } else if (segments.length === 4) {
      slug = segments[2];
      rawId = segments[3];
    } else {
      return null;
    }
  } else {
    return null;
  }

  if (slug !== undefined && !isValidSlugSegment(slug)) {
    return null;
  }

  const extensionId = rawId ? normalizeChromeExtensionId(rawId) : null;
  if (!extensionId) return null;

  return {
    extensionId,
    source: 'url',
    ...(slug ? { slug } : {}),
    canonicalUrl: slug
      ? `https://chromewebstore.google.com/detail/${slug}/${extensionId}`
      : `https://chromewebstore.google.com/detail/${extensionId}`,
    inputUrl: parsed.toString(),
  };
}

/** Extracts a normalized 32-char Chromium extension ID from a CWS URL or raw ID. */
export function extractChromeWebStoreExtensionId(input: string): string | null {
  return parseChromeWebStoreTarget(input)?.extensionId ?? null;
}

/** Returns true when `url` is a valid Chrome Web Store extension detail URL. */
export function isChromeWebStoreDetailUrl(url: string): boolean {
  return parseChromeWebStoreTarget(url)?.source === 'url';
}

// ---------------------------------------------------------------------------
// Omaha CRX endpoint builder
// ---------------------------------------------------------------------------

function resolveChromeProdVersion(overrideVersion?: string): string {
  const candidate = overrideVersion?.trim() || process.versions?.chrome?.trim();
  if (candidate && /^\d+(?:\.\d+){1,3}$/.test(candidate)) {
    return candidate;
  }
  return DEFAULT_OMAHA_CHROME_VERSION;
}

/**
 * Builds the official Google Omaha `.crx` download redirect URL for a Chrome Web Store
 * extension ID (`^[a-p]{32}$`).
 */
export function buildOmahaCrxUrl(
  extensionId: string,
  options: BuildOmahaCrxUrlOptions = {},
): string {
  const normalizedId = normalizeChromeExtensionId(extensionId);
  if (!normalizedId) {
    throw new WebStoreError(
      'INVALID_TARGET',
      `Invalid Chrome Web Store extension ID "${extensionId}". Expected a 32-character a–p identifier.`,
    );
  }
  const prodVersion = resolveChromeProdVersion(options.prodVersion);
  return `${OMAHA_CRX_UPDATE_BASE_URL}?response=redirect&prodversion=${encodeURIComponent(prodVersion)}&acceptformat=crx2,crx3&x=id%3D${normalizedId}%26uc`;
}

// ---------------------------------------------------------------------------
// Streaming CRX downloader
// ---------------------------------------------------------------------------

function resolveDefaultFetch(): WebStoreFetchLike {
  if (process.versions?.electron) {
    try {
      // Lazy require keeps this module runnable in plain Node.js unit tests.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const electron = require('electron') as {
        net?: { fetch?: WebStoreFetchLike };
      };
      if (typeof electron.net?.fetch === 'function') {
        return electron.net.fetch.bind(electron.net);
      }
    } catch {
      // Fall back to global fetch.
    }
  }
  if (typeof globalThis.fetch === 'function') {
    return globalThis.fetch.bind(globalThis) as unknown as WebStoreFetchLike;
  }
  throw new WebStoreError('NETWORK_ERROR', 'No fetch implementation is available to download extensions.');
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { name?: unknown; code?: unknown };
  return err.name === 'AbortError' || err.code === 'ABORT_ERR' || err.code === 'ABORTED';
}

function parseContentLength(headers: WebStoreHeadersLike): number | null {
  const raw = headers.get('content-length');
  if (!raw) return null;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed < 0 || !Number.isInteger(parsed)) {
    return null;
  }
  return parsed;
}

function formatByteCapMb(maxBytes: number): string {
  const mb = maxBytes / (1024 * 1024);
  return Number.isInteger(mb) ? `${mb} MB` : `${mb.toFixed(1)} MB`;
}

function isWebReadableStream(
  body: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
): body is ReadableStream<Uint8Array> {
  return typeof (body as ReadableStream<Uint8Array>).getReader === 'function';
}

async function fetchWithRedirects(
  initialUrl: string,
  fetchImpl: WebStoreFetchLike,
  signal: AbortSignal | undefined,
  maxRedirects: number,
): Promise<{ response: WebStoreResponseLike; finalUrl: string }> {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    if (signal?.aborted) {
      throw new WebStoreError('ABORTED', 'Extension download was canceled.');
    }
    let response: WebStoreResponseLike;
    try {
      response = await fetchImpl(currentUrl, {
        method: 'GET',
        redirect: 'follow',
        ...(signal ? { signal } : {}),
        headers: {
          Accept: 'application/x-chrome-extension,application/octet-stream,*/*',
        },
      });
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        throw new WebStoreError('ABORTED', 'Extension download was canceled.', { cause: error });
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new WebStoreError(
        'NETWORK_ERROR',
        `Failed to download extension from Chrome Web Store: ${message}`,
        { cause: error },
      );
    }

    const isRedirect =
      response.status === 301 ||
      response.status === 302 ||
      response.status === 303 ||
      response.status === 307 ||
      response.status === 308;

    if (!isRedirect) {
      return {
        response,
        finalUrl: response.url?.trim() || currentUrl,
      };
    }

    const location = response.headers.get('location');
    if (!location) {
      throw new WebStoreError(
        'HTTP_ERROR',
        `Chrome Web Store returned redirect (${response.status}) without a Location header.`,
        { status: response.status },
      );
    }
    let resolvedRedirect: URL;
    try {
      resolvedRedirect = new URL(location, currentUrl);
    } catch {
      throw new WebStoreError(
        'HTTP_ERROR',
        `Chrome Web Store returned an invalid redirect URL.`,
        { status: response.status },
      );
    }
    if (resolvedRedirect.protocol !== 'https:') {
      throw new WebStoreError(
        'HTTP_ERROR',
        `Refused insecure redirect to non-HTTPS URL during extension download.`,
        { status: response.status },
      );
    }
    currentUrl = resolvedRedirect.toString();
  }

  throw new WebStoreError('HTTP_ERROR', `Too many redirects while downloading extension (max ${maxRedirects}).`);
}

/**
 * Streams a `.crx` archive from the Chrome Web Store Omaha endpoint with redirect
 * handling, size-cap enforcement, `AbortSignal` cancellation, and throttled progress.
 */
export async function downloadChromeWebStoreCrx(
  extensionIdOrUrl: string,
  options: DownloadChromeWebStoreCrxOptions = {},
): Promise<DownloadChromeWebStoreCrxResult> {
  const normalizedId = extractChromeWebStoreExtensionId(extensionIdOrUrl);
  if (!normalizedId) {
    throw new WebStoreError(
      'INVALID_TARGET',
      `Invalid Chrome Web Store extension ID or URL: "${extensionIdOrUrl}"`,
    );
  }

  const maxBytes =
    typeof options.maxBytes === 'number' && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.floor(options.maxBytes)
      : DEFAULT_MAX_CRX_BYTES;
  const progressThrottleMs =
    typeof options.progressThrottleMs === 'number' &&
    Number.isFinite(options.progressThrottleMs) &&
    options.progressThrottleMs >= 0
      ? options.progressThrottleMs
      : DEFAULT_PROGRESS_THROTTLE_MS;
  const maxRedirects =
    typeof options.maxRedirects === 'number' && Number.isInteger(options.maxRedirects) && options.maxRedirects >= 0
      ? options.maxRedirects
      : DEFAULT_MAX_REDIRECTS;

  const { signal, onProgress } = options;
  if (signal?.aborted) {
    throw new WebStoreError('ABORTED', 'Extension download was canceled.');
  }

  const sourceUrl = buildOmahaCrxUrl(normalizedId, { prodVersion: options.prodVersion });
  const fetchImpl = options.fetchImpl ?? resolveDefaultFetch();

  const { response, finalUrl } = await fetchWithRedirects(sourceUrl, fetchImpl, signal, maxRedirects);

  if (response.status === 204) {
    throw new WebStoreError(
      'UNAVAILABLE',
      `Extension "${normalizedId}" is unavailable from the Chrome Web Store (HTTP 204 No Content). It may not exist, may be unlisted, or may not be available for this browser version.`,
      { status: 204 },
    );
  }
  if (response.status === 404) {
    throw new WebStoreError(
      'UNAVAILABLE',
      `Extension "${normalizedId}" was not found on the Chrome Web Store (HTTP 404).`,
      { status: 404 },
    );
  }
  if (!response.ok || response.status !== 200) {
    const statusText = response.statusText ? ` ${response.statusText}` : '';
    throw new WebStoreError(
      'HTTP_ERROR',
      `Chrome Web Store download failed with HTTP ${response.status}${statusText}.`,
      { status: response.status },
    );
  }

  const totalBytes = parseContentLength(response.headers);
  if (totalBytes !== null && totalBytes > maxBytes) {
    if (response.body && isWebReadableStream(response.body)) {
      try {
        await response.body.cancel();
      } catch {
        // Ignore stream cancel error.
      }
    }
    throw new WebStoreError(
      'SIZE_LIMIT',
      `Extension package exceeds the maximum allowed size of ${formatByteCapMb(maxBytes)}.`,
    );
  }

  let downloadedBytes = 0;
  let lastProgressAt = -Infinity;
  const emitProgress = (force: boolean): void => {
    if (!onProgress) return;
    const now = Date.now();
    if (!force && progressThrottleMs > 0 && now - lastProgressAt < progressThrottleMs) {
      return;
    }
    lastProgressAt = now;
    const percent =
      totalBytes !== null && totalBytes > 0
        ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100))
        : null;
    onProgress({
      downloadedBytes,
      totalBytes,
      percent,
    });
  };

  const chunks: Buffer[] = [];
  const body = response.body;

  if (body && isWebReadableStream(body)) {
    const reader = body.getReader();
    const onAbort = () => {
      void reader.cancel().catch(() => undefined);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      while (true) {
        if (signal?.aborted) {
          await reader.cancel().catch(() => undefined);
          throw new WebStoreError('ABORTED', 'Extension download was canceled.');
        }
        let readResult: ReadableStreamReadResult<Uint8Array>;
        try {
          readResult = await reader.read();
        } catch (error) {
          if (signal?.aborted || isAbortError(error)) {
            throw new WebStoreError('ABORTED', 'Extension download was canceled.', { cause: error });
          }
          const message = error instanceof Error ? error.message : String(error);
          throw new WebStoreError('NETWORK_ERROR', `Interrupted while downloading extension: ${message}`, {
            cause: error,
          });
        }

        if (readResult.done) break;
        const value = readResult.value;
        if (!value || value.byteLength === 0) continue;

        downloadedBytes += value.byteLength;
        if (downloadedBytes > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new WebStoreError(
            'SIZE_LIMIT',
            `Extension package exceeds the maximum allowed size of ${formatByteCapMb(maxBytes)}.`,
          );
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        emitProgress(false);
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
      try {
        reader.releaseLock();
      } catch {
        // Reader may already be closed/canceled.
      }
    }
  } else if (body && typeof (body as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] === 'function') {
    try {
      for await (const chunk of body as AsyncIterable<Uint8Array>) {
        if (signal?.aborted) {
          throw new WebStoreError('ABORTED', 'Extension download was canceled.');
        }
        if (!chunk || chunk.byteLength === 0) continue;
        downloadedBytes += chunk.byteLength;
        if (downloadedBytes > maxBytes) {
          throw new WebStoreError(
            'SIZE_LIMIT',
            `Extension package exceeds the maximum allowed size of ${formatByteCapMb(maxBytes)}.`,
          );
        }
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        emitProgress(false);
      }
    } catch (error) {
      if (error instanceof WebStoreError) throw error;
      if (signal?.aborted || isAbortError(error)) {
        throw new WebStoreError('ABORTED', 'Extension download was canceled.', { cause: error });
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new WebStoreError('NETWORK_ERROR', `Interrupted while downloading extension: ${message}`, {
        cause: error,
      });
    }
  } else if (typeof response.arrayBuffer === 'function') {
    if (signal?.aborted) {
      throw new WebStoreError('ABORTED', 'Extension download was canceled.');
    }
    let arrayBuf: ArrayBuffer;
    try {
      arrayBuf = await response.arrayBuffer();
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        throw new WebStoreError('ABORTED', 'Extension download was canceled.', { cause: error });
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new WebStoreError('NETWORK_ERROR', `Interrupted while downloading extension: ${message}`, {
        cause: error,
      });
    }
    const buf = Buffer.from(arrayBuf);
    if (buf.byteLength > maxBytes) {
      throw new WebStoreError(
        'SIZE_LIMIT',
        `Extension package exceeds the maximum allowed size of ${formatByteCapMb(maxBytes)}.`,
      );
    }
    downloadedBytes = buf.byteLength;
    chunks.push(buf);
  } else {
    throw new WebStoreError('NETWORK_ERROR', 'Chrome Web Store response did not include a readable body.');
  }

  if (signal?.aborted) {
    throw new WebStoreError('ABORTED', 'Extension download was canceled.');
  }

  const buffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, downloadedBytes);
  if (buffer.byteLength === 0) {
    throw new WebStoreError(
      'INVALID_CRX',
      `Chrome Web Store returned an empty package for extension "${normalizedId}".`,
    );
  }

  emitProgress(true);

  return {
    extensionId: normalizedId,
    buffer,
    bytes: buffer.byteLength,
    sourceUrl,
    finalUrl,
  };
}

// ---------------------------------------------------------------------------
// Permission extraction & human-readable formatter
// ---------------------------------------------------------------------------

interface PermissionRule {
  canonicalId: string;
  label: string;
  detail?: string;
  highImpact?: boolean;
}

const NAMED_PERMISSION_RULES: Record<string, PermissionRule> = {
  tabs: {
    canonicalId: 'tabs',
    label: 'Read your browsing activity',
    detail: 'Access open tab titles and URLs',
    highImpact: true,
  },
  tabGroups: {
    canonicalId: 'tabGroups',
    label: 'View and manage your tab groups',
  },
  cookies: {
    canonicalId: 'cookies',
    label: 'Read and modify site cookies',
    highImpact: true,
  },
  storage: {
    canonicalId: 'storage',
    label: 'Store extension settings locally',
  },
  unlimitedStorage: {
    canonicalId: 'storage',
    label: 'Store extension settings locally',
  },
  scripting: {
    canonicalId: 'scripting',
    label: 'Run scripts on pages you grant access to',
  },
  activeTab: {
    canonicalId: 'activeTab',
    label: 'Access the active tab when you click the extension',
  },
  webRequest: {
    canonicalId: 'webRequest',
    label: 'Inspect and modify network requests',
    highImpact: true,
  },
  webRequestBlocking: {
    canonicalId: 'webRequest',
    label: 'Inspect and modify network requests',
    highImpact: true,
  },
  declarativeNetRequest: {
    canonicalId: 'declarativeNetRequest',
    label: 'Block or modify network requests',
  },
  declarativeNetRequestWithHostAccess: {
    canonicalId: 'declarativeNetRequest',
    label: 'Block or modify network requests',
  },
  declarativeNetRequestFeedback: {
    canonicalId: 'declarativeNetRequest',
    label: 'Block or modify network requests',
  },
  webNavigation: {
    canonicalId: 'webNavigation',
    label: 'Read your browsing activity',
    detail: 'Track page navigations across tabs',
    highImpact: true,
  },
  clipboardRead: {
    canonicalId: 'clipboardRead',
    label: 'Read data you copy and paste',
    highImpact: true,
  },
  clipboardWrite: {
    canonicalId: 'clipboardWrite',
    label: 'Modify data you copy and paste',
  },
  downloads: {
    canonicalId: 'downloads',
    label: 'Manage your downloads',
  },
  'downloads.open': {
    canonicalId: 'downloads',
    label: 'Manage your downloads',
  },
  'downloads.shelf': {
    canonicalId: 'downloads',
    label: 'Manage your downloads',
  },
  history: {
    canonicalId: 'history',
    label: 'Read and change your browsing history',
    highImpact: true,
  },
  bookmarks: {
    canonicalId: 'bookmarks',
    label: 'Read and change your bookmarks',
  },
  notifications: {
    canonicalId: 'notifications',
    label: 'Display notifications',
  },
  contextMenus: {
    canonicalId: 'contextMenus',
    label: 'Add items to the right-click context menu',
  },
  alarms: {
    canonicalId: 'alarms',
    label: 'Schedule background tasks',
  },
  offscreen: {
    canonicalId: 'offscreen',
    label: 'Run background helper pages',
  },
  sidePanel: {
    canonicalId: 'sidePanel',
    label: 'Display a side panel',
  },
  identity: {
    canonicalId: 'identity',
    label: 'Know your account identity and email address',
    highImpact: true,
  },
  'identity.email': {
    canonicalId: 'identity',
    label: 'Know your account identity and email address',
    highImpact: true,
  },
  management: {
    canonicalId: 'management',
    label: 'Manage your installed extensions',
    highImpact: true,
  },
  nativeMessaging: {
    canonicalId: 'nativeMessaging',
    label: 'Communicate with cooperating native apps',
    highImpact: true,
  },
  debugger: {
    canonicalId: 'debugger',
    label: 'Access the page debugger backend',
    highImpact: true,
  },
  proxy: {
    canonicalId: 'proxy',
    label: 'Change your proxy settings',
    highImpact: true,
  },
  privacy: {
    canonicalId: 'privacy',
    label: 'Change your privacy-related settings',
    highImpact: true,
  },
  browsingData: {
    canonicalId: 'browsingData',
    label: 'Clear your browsing data',
    highImpact: true,
  },
  topSites: {
    canonicalId: 'topSites',
    label: 'Read a list of your most frequently visited websites',
  },
  sessions: {
    canonicalId: 'sessions',
    label: 'Read your recently closed tabs',
  },
  geolocation: {
    canonicalId: 'geolocation',
    label: 'Detect your physical location',
    highImpact: true,
  },
  desktopCapture: {
    canonicalId: 'capture',
    label: 'Capture content of your screen or tabs',
    highImpact: true,
  },
  tabCapture: {
    canonicalId: 'capture',
    label: 'Capture content of your screen or tabs',
    highImpact: true,
  },
  pageCapture: {
    canonicalId: 'capture',
    label: 'Capture content of your screen or tabs',
    highImpact: true,
  },
  contentSettings: {
    canonicalId: 'contentSettings',
    label: 'Change settings that control websites’ access to features',
  },
  fontSettings: {
    canonicalId: 'fontSettings',
    label: 'Change your font settings',
  },
  tts: {
    canonicalId: 'tts',
    label: 'Read text aloud using speech synthesis',
  },
  ttsEngine: {
    canonicalId: 'tts',
    label: 'Read text aloud using speech synthesis',
  },
  search: {
    canonicalId: 'search',
    label: 'Run searches using your default search engine',
  },
  favicon: {
    canonicalId: 'favicon',
    label: 'Display website icons',
  },
  commands: {
    canonicalId: 'commands',
    label: 'Register keyboard shortcuts',
  },
  idle: {
    canonicalId: 'idle',
    label: 'Detect when your computer is idle',
  },
  power: {
    canonicalId: 'power',
    label: 'Keep your system or display awake',
  },
  'system.cpu': {
    canonicalId: 'system',
    label: 'Read system hardware information',
  },
  'system.memory': {
    canonicalId: 'system',
    label: 'Read system hardware information',
  },
  'system.storage': {
    canonicalId: 'system',
    label: 'Read system hardware information',
  },
  'system.display': {
    canonicalId: 'system',
    label: 'Read system hardware information',
  },
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

/** Returns true when a Chrome permission string is a URL match pattern rather than an API permission name. */
export function isHostMatchPattern(pattern: string): boolean {
  const trimmed = pattern.trim();
  if (!trimmed) return false;
  if (trimmed === '<all_urls>') return true;
  return /^(?:\*|https?|ftp|file|ws|wss|chrome-extension):\/\//i.test(trimmed);
}

function classifyHostPattern(pattern: string): { kind: 'all' | 'file' | 'host' | 'ignore'; host?: string } {
  const trimmed = pattern.trim();
  if (!trimmed) return { kind: 'ignore' };
  if (trimmed === '<all_urls>') return { kind: 'all' };

  const match = /^(\*|https?|ftp|file|ws|wss|chrome-extension):\/\/([^/]*)(?:\/.*)?$/i.exec(trimmed);
  if (!match) return { kind: 'ignore' };

  const scheme = match[1].toLowerCase();
  const rawHost = match[2].toLowerCase();

  if (scheme === 'file') {
    return { kind: 'file' };
  }
  if (scheme === 'chrome-extension') {
    return { kind: 'ignore' };
  }

  // Strip optional port (e.g. localhost:3000 or example.com:*)
  const hostWithoutPort = rawHost.replace(/:\d+$|:\*$/, '');
  if (!hostWithoutPort || hostWithoutPort === '*' || hostWithoutPort === '*.*') {
    return { kind: 'all' };
  }

  // Normalize leading `*.` wildcard so `github.com` and `*.github.com` deduplicate cleanly.
  const normalizedHost = hostWithoutPort.replace(/^\*\./, '');
  if (!normalizedHost || normalizedHost === '*') {
    return { kind: 'all' };
  }

  return { kind: 'host', host: normalizedHost };
}

/**
 * Extracts normalized API permission lists and host match patterns from a raw Chrome
 * `manifest.json` object, cleanly separating MV2 URL patterns inside `permissions`
 * into `hostPermissions` and collecting `content_scripts[].matches`.
 */
export function extractManifestPermissionLists(
  rawManifest: Record<string, unknown>,
): ExtractedManifestPermissionLists {
  const permissions: string[] = [];
  const hostPermissions: string[] = [];
  const optionalPermissions: string[] = [];
  const optionalHostPermissions: string[] = [];
  const contentScriptMatches: string[] = [];

  const permSet = new Set<string>();
  const hostSet = new Set<string>();
  const optPermSet = new Set<string>();
  const optHostSet = new Set<string>();
  const csMatchSet = new Set<string>();

  for (const item of readStringArray(rawManifest.permissions)) {
    if (isHostMatchPattern(item)) {
      if (!hostSet.has(item)) {
        hostSet.add(item);
        hostPermissions.push(item);
      }
    } else if (!permSet.has(item)) {
      permSet.add(item);
      permissions.push(item);
    }
  }

  for (const item of readStringArray(rawManifest.host_permissions)) {
    if (!hostSet.has(item)) {
      hostSet.add(item);
      hostPermissions.push(item);
    }
  }

  for (const item of readStringArray(rawManifest.optional_permissions)) {
    if (isHostMatchPattern(item)) {
      if (!optHostSet.has(item)) {
        optHostSet.add(item);
        optionalHostPermissions.push(item);
      }
    } else if (!optPermSet.has(item)) {
      optPermSet.add(item);
      optionalPermissions.push(item);
    }
  }

  for (const item of readStringArray(rawManifest.optional_host_permissions)) {
    if (!optHostSet.has(item)) {
      optHostSet.add(item);
      optionalHostPermissions.push(item);
    }
  }

  if (Array.isArray(rawManifest.content_scripts)) {
    for (const cs of rawManifest.content_scripts) {
      if (!isPlainRecord(cs)) continue;
      for (const pattern of readStringArray(cs.matches)) {
        if (!csMatchSet.has(pattern)) {
          csMatchSet.add(pattern);
          contentScriptMatches.push(pattern);
        }
      }
    }
  }

  return {
    permissions,
    optionalPermissions,
    hostPermissions,
    optionalHostPermissions,
    contentScriptMatches,
  };
}

/**
 * Converts raw Chrome manifest `permissions`, `host_permissions`, and content-script
 * match patterns into deduplicated, human-readable native macOS permission summaries.
 */
export function formatExtensionPermissions(
  input: FormatExtensionPermissionsInput,
): ExtensionPermissionSummary[] {
  const hostPatterns: string[] = [];
  const apiPermissions: string[] = [];

  for (const raw of input.permissions ?? []) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed) continue;
    if (isHostMatchPattern(trimmed)) {
      hostPatterns.push(trimmed);
    } else {
      apiPermissions.push(trimmed);
    }
  }

  for (const raw of input.hostPermissions ?? []) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (trimmed) hostPatterns.push(trimmed);
  }

  for (const raw of input.contentScriptMatches ?? []) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (trimmed) hostPatterns.push(trimmed);
  }

  let hasAllUrls = false;
  let hasFileAccess = false;
  const domainSet = new Set<string>();

  for (const pattern of hostPatterns) {
    const classified = classifyHostPattern(pattern);
    if (classified.kind === 'all') {
      hasAllUrls = true;
    } else if (classified.kind === 'file') {
      hasFileAccess = true;
    } else if (classified.kind === 'host' && classified.host) {
      domainSet.add(classified.host);
    }
  }

  const summaries: ExtensionPermissionSummary[] = [];

  if (hasAllUrls) {
    summaries.push({
      id: 'host:all_urls',
      label: 'Read and change all your data on all websites',
      highImpact: true,
    });
  } else if (domainSet.size > 0) {
    const domains = Array.from(domainSet).sort((a, b) => a.localeCompare(b));
    if (domains.length === 1) {
      summaries.push({
        id: `host:${domains[0]}`,
        label: `Read and change your data on ${domains[0]}`,
        detail: domains[0],
      });
    } else {
      const previewLimit = 6;
      const shown = domains.slice(0, previewLimit);
      const remaining = domains.length - shown.length;
      const detail =
        remaining > 0 ? `${shown.join(', ')} (+${remaining} more)` : shown.join(', ');
      summaries.push({
        id: 'host:sites',
        label: `Read and change your data on ${domains.length} websites`,
        detail,
      });
    }
  }

  if (hasFileAccess) {
    summaries.push({
      id: 'host:file',
      label: 'Read your local files',
      detail: 'file:///*',
      highImpact: true,
    });
  }

  const byCanonicalId = new Map<string, ExtensionPermissionSummary>();
  for (const perm of apiPermissions) {
    const rule = NAMED_PERMISSION_RULES[perm];
    if (rule) {
      const existing = byCanonicalId.get(rule.canonicalId);
      if (!existing) {
        byCanonicalId.set(rule.canonicalId, {
          id: rule.canonicalId,
          label: rule.label,
          ...(rule.detail ? { detail: rule.detail } : {}),
          ...(rule.highImpact ? { highImpact: true } : {}),
        });
      } else if (rule.highImpact) {
        existing.highImpact = true;
      }
    } else if (!byCanonicalId.has(perm)) {
      byCanonicalId.set(perm, {
        id: perm,
        label: `Use the "${perm}" browser permission`,
      });
    }
  }

  const namedSummaries = Array.from(byCanonicalId.values());
  const combined = [...summaries, ...namedSummaries];

  // Present high-impact permissions first while preserving relative order within each group.
  const highImpact = combined.filter((item) => item.highImpact === true);
  const standard = combined.filter((item) => item.highImpact !== true);
  return [...highImpact, ...standard];
}

// ---------------------------------------------------------------------------
// CRX & raw manifest inspection
// ---------------------------------------------------------------------------

function stripUtf8Bom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Inspects a raw manifest JSON string or object (such as from
 * `chrome.webstorePrivate.beginInstallWithManifest3`) so Tilde can present the
 * native permission confirmation sheet immediately while the `.crx` downloads.
 */
export function inspectWebStoreManifestInput(
  input: InspectWebStoreManifestInput,
): WebStoreManifestInspection {
  const extensionId = normalizeChromeExtensionId(input.id);
  if (!extensionId) {
    throw new WebStoreError(
      'INVALID_TARGET',
      `Invalid Chrome Web Store extension ID: "${input.id}"`,
    );
  }

  let parsedRaw: unknown;
  if (typeof input.manifest === 'string') {
    try {
      parsedRaw = JSON.parse(stripUtf8Bom(input.manifest));
    } catch (error) {
      throw new WebStoreError(
        'INVALID_MANIFEST',
        `Failed to parse Web Store manifest JSON: ${String(error)}`,
        { cause: error },
      );
    }
  } else {
    parsedRaw = input.manifest;
  }

  if (!isPlainRecord(parsedRaw)) {
    throw new WebStoreError('INVALID_MANIFEST', 'Web Store manifest must be a JSON object.');
  }

  const rawName = typeof parsedRaw.name === 'string' ? parsedRaw.name.trim() : '';
  const localizedName = typeof input.localizedName === 'string' ? input.localizedName.trim() : '';
  const name =
    localizedName && (!rawName || rawName.includes('__MSG_'))
      ? localizedName
      : rawName || localizedName || extensionId;
  const version = typeof parsedRaw.version === 'string' ? parsedRaw.version.trim() : '';
  const description =
    typeof parsedRaw.description === 'string' && !parsedRaw.description.includes('__MSG_')
      ? parsedRaw.description.trim()
      : '';
  const manifestVersion =
    typeof parsedRaw.manifest_version === 'number' && Number.isInteger(parsedRaw.manifest_version)
      ? parsedRaw.manifest_version
      : undefined;

  const lists = extractManifestPermissionLists(parsedRaw);
  const permissionSummaries = formatExtensionPermissions(lists);
  const iconUrl = typeof input.iconUrl === 'string' && input.iconUrl.trim() ? input.iconUrl.trim() : undefined;

  return {
    extensionId,
    name,
    version,
    description,
    ...(manifestVersion !== undefined ? { manifestVersion } : {}),
    ...(iconUrl ? { iconUrl } : {}),
    permissions: lists.permissions,
    optionalPermissions: lists.optionalPermissions,
    hostPermissions: lists.hostPermissions,
    permissionSummaries,
    rawManifest: parsedRaw,
  };
}

/**
 * Verifies a downloaded `.crx` archive's CRX2/CRX3 header against `options.expectedId`,
 * extracts it into a temporary staging directory, parses `manifest.json` (including
 * `_locales` and icon data URL), and returns structured metadata + permission summaries.
 *
 * Hard security invariant: rejects mismatched/tampered CRX payloads before extraction.
 * Automatically cleans up the temporary directory on any error.
 */
export function inspectWebStoreCrx(
  buffer: Buffer,
  options: InspectWebStoreCrxOptions,
): WebStoreCrxInspection {
  const expectedId = normalizeChromeExtensionId(options.expectedId);
  if (!expectedId) {
    throw new WebStoreError(
      'INVALID_TARGET',
      `Invalid expected Chrome Web Store extension ID: "${options.expectedId}"`,
    );
  }

  let parsedArchive: ReturnType<typeof parseCrxBuffer>;
  try {
    parsedArchive = parseCrxBuffer(buffer);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new WebStoreError('INVALID_CRX', message, { cause: error });
  }

  if (parsedArchive.extensionId !== expectedId) {
    throw new WebStoreError(
      'ID_MISMATCH',
      `CRX extension ID mismatch: expected "${expectedId}", but archive is signed for "${parsedArchive.extensionId}".`,
    );
  }

  const parentDir = path.resolve(options.stagingParentDir ?? os.tmpdir());
  fs.mkdirSync(parentDir, { recursive: true });
  const stagedDir = fs.mkdtempSync(path.join(parentDir, `tilde-crx-${expectedId.slice(0, 8)}-`));

  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    try {
      fs.rmSync(stagedDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup.
    }
  };

  try {
    const extracted = extractCrxBufferToDir(buffer, stagedDir, { expectedId });
    const parsedManifest = parseExtensionManifest(stagedDir);
    const lists = extractManifestPermissionLists(parsedManifest.raw);
    const permissionSummaries = formatExtensionPermissions(lists);

    if (options.autoCleanup) {
      cleanup();
    }

    return {
      extensionId: extracted.extensionId,
      formatVersion: extracted.formatVersion,
      fileCount: extracted.fileCount,
      manifestVersion: parsedManifest.manifestVersion,
      name: parsedManifest.name,
      version: parsedManifest.version,
      description: parsedManifest.description,
      ...(parsedManifest.iconDataUrl ? { iconDataUrl: parsedManifest.iconDataUrl } : {}),
      ...(parsedManifest.defaultPopup ? { defaultPopup: parsedManifest.defaultPopup } : {}),
      ...(parsedManifest.actionTitle ? { actionTitle: parsedManifest.actionTitle } : {}),
      ...(parsedManifest.optionsPage ? { optionsPage: parsedManifest.optionsPage } : {}),
      permissions: lists.permissions,
      optionalPermissions: lists.optionalPermissions,
      hostPermissions: lists.hostPermissions,
      permissionSummaries,
      ...(options.autoCleanup ? {} : { stagedDir }),
      cleanup,
      rawManifest: parsedManifest.raw,
    };
  } catch (error) {
    cleanup();
    if (error instanceof WebStoreError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new WebStoreError('INVALID_CRX', message, { cause: error });
  }
}
