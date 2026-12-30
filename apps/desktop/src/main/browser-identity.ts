/**
 * Cohesive desktop browser identity normalization with scoped Google Auth compatibility.
 *
 * Normal browsing (YouTube, Netflix/Widevine DRM, Gmail, Docs, GitHub, etc.):
 *  1. Uses modern desktop Chrome's reduced `Chrome/<major>.0.0.0` User-Agent
 *     with no `Electron/...` or app tokens.
 *  2. Normalizes low-entropy and `Accept-CH` high-entropy `Sec-CH-UA*` Client
 *     Hint headers on trustworthy HTTP(S) origins.
 *  3. Performs ZERO JS prototype tampering (`Function.prototype.toString` and
 *     `NavigatorUAData.prototype` stay native and untouched).
 *
 * Scoped Google Auth hosts (`accounts.google.*`, `accounts.youtube.com`,
 * `myaccount.google.com`):
 *  - Google's `accounts.google.com` rejects embedded Chromium/Electron (and
 *    specific browser-branded UAs like `Chrome/<ver>`, `Firefox/<ver>`, or
 *    `Version/18.4 Safari/605.1.15`, which fail BotGuard cross-engine checks
 *    against Blink's `navigator.vendor`, `window.chrome`, and
 *    `navigator.userAgentData`) with `/v3/signin/rejected?rrk=46`.
 *  - Using a generic desktop macOS WebKit/Chromium UA (`AppleWebKit/537.36
 *    (KHTML, like Gecko) Safari/537.36` — omitting both `Chrome/<ver>` and
 *    Safari `Version/<ver>` tokens) AND stripping all `Sec-CH-UA*` headers
 *    across the entire auth `WebContents` (including subresources/iframes like
 *    `gstatic.com`, `play.google.com`, and OAuth popups) avoids cross-engine
 *    BotGuard rejection, then seamlessly restores desktop Chrome identity when
 *    navigating off Google auth hosts.
 *
 * This module is kept free of top-level `electron` value imports so pure Node
 * unit tests can verify every formatting and header-rewriting rule directly.
 */

import type { Session, WebContents } from 'electron';
import * as os from 'node:os';

export interface BrandVersion {
  readonly brand: string;
  readonly version: string;
}

export interface BrowserIdentityEnv {
  chromeVersion?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  osVersion?: string;
}

export interface BrowserIdentityProfile {
  readonly chromeVersion: string;
  readonly chromeMajor: string;
  readonly userAgent: string;
  readonly brands: readonly BrandVersion[];
  readonly fullVersionList: readonly BrandVersion[];
  readonly secChUa: string;
  readonly secChUaFullVersionList: string;
  readonly secChUaFullVersion: string;
  readonly secChUaMobile: string;
  readonly platform: string;
  readonly secChUaPlatform: string;
  readonly platformVersion: string;
  readonly secChUaPlatformVersion: string;
  readonly architecture: string;
  readonly secChUaArch: string;
  readonly bitness: string;
  readonly secChUaBitness: string;
  readonly model: string;
  readonly secChUaModel: string;
  readonly wow64: boolean;
  readonly secChUaWow64: string;
  readonly formFactors: readonly string[];
  readonly secChUaFormFactors: string;
}

export interface RequestHeaderNormalizationInput {
  readonly url: string;
  readonly method?: string;
  readonly referrer?: string;
  readonly resourceType?: string;
  readonly webContentsId?: number;
  readonly requestHeaders: Record<string, string>;
}

export interface RequestHeaderNormalizationOptions {
  /** Lowercased Client Hint header names requested by this origin via `Accept-CH` / `Critical-CH`. */
  readonly requestedHints?: ReadonlySet<string> | null;
  /** Force scoped Safari identity + Client Hint stripping (e.g. for an active Google auth WebContents). */
  readonly useGoogleAuthSafari?: boolean;
}

export interface RequestHeaderNormalizationResult {
  readonly headers: Record<string, string>;
  readonly modified: boolean;
}

export interface BrowserIdentitySessionLike {
  setUserAgent?(userAgent: string, acceptLanguages?: string): void;
  registerPreloadScript?(script: { type: 'frame' | 'service-worker'; filePath: string; id?: string }): string;
  getPreloads?(): string[];
  setPreloads?(preloads: string[]): void;
  webRequest?: {
    onBeforeSendHeaders(
      listener:
        | ((
            details: {
              url: string;
              method?: string;
              referrer?: string;
              resourceType?: string;
              webContentsId?: number;
              webContents?: WebContents;
              uploadData?: ReadonlyArray<unknown>;
              requestHeaders: Record<string, string>;
            },
            callback: (response: { cancel?: boolean; requestHeaders?: Record<string, string> }) => void,
          ) => void)
        | null,
    ): void;
    onHeadersReceived(
      listener:
        | ((
            details: { url: string; responseHeaders?: Record<string, string[]> },
            callback: (response: { cancel?: boolean; responseHeaders?: Record<string, string[]> }) => void,
          ) => void)
        | null,
    ): void;
  };
}

export interface ConfigureBrowserIdentitySessionOptions {
  profile?: BrowserIdentityProfile;
  acceptLanguages?: string;
  log?: (message: string) => void;
  /** Optional custom Google auth URL matcher (used by deterministic loopback tests). */
  isGoogleAuthUrl?: (url: string | undefined | null) => boolean;
}

interface PendingGoogleAuthPopup {
  readonly url: string;
  readonly deadline: number;
}

interface SessionIdentityTracker {
  readonly profile: BrowserIdentityProfile;
  readonly googleAuthWebContentsIds: Set<number>;
  readonly webContentsById: Map<number, WebContents>;
  readonly pendingGoogleAuthPopups: PendingGoogleAuthPopup[];
  readonly isGoogleAuthUrl: (url: string | undefined | null) => boolean;
}

const GOOGLE_AUTH_POPUP_TTL_MS = 5_000;
const UA_HANDOFF_DEDUPE_WINDOW_MS = 2_000;
const UA_HANDOFF_MAX_PER_WINDOW = 4;
const UA_HANDOFF_REJECTION_GRACE_MS = 1_000;

/**
 * Generic desktop macOS WebKit/Chromium UA used strictly on Google sign-in/auth
 * flows. Matches Blink's `AppleWebKit/537.36` while omitting both `Chrome/<ver>`
 * (unbranded Chromium check) and Safari `Version/<ver>` (WebKit-vs-Blink
 * cross-engine check) so Google BotGuard does not reject sign-in with `rrk=46`.
 */
export const GOOGLE_AUTH_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36';

/** Backward-compatible alias for `GOOGLE_AUTH_USER_AGENT`. */
export const GOOGLE_AUTH_SAFARI_USER_AGENT = GOOGLE_AUTH_USER_AGENT;

const DEFAULT_CHROME_VERSION = '138.0.0.0';
const MAX_TRACKED_ACCEPT_CH_ORIGINS = 256;
const DEFAULT_ACCEPT_LANGUAGES = 'en-US,en';

// Exact Chromium GREASE tables from components/embedder_support/user_agent_utils.cc
const GREASY_CHARS = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'] as const;
const GREASED_VERSIONS = ['8', '99', '24'] as const;
const BRAND_ORDERS: readonly (readonly [number, number, number])[] = [
  [0, 1, 2],
  [0, 2, 1],
  [1, 0, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0],
];

const sessionTrackers = new WeakMap<object, SessionIdentityTracker>();
const trackedWebContents = new WeakSet<object>();
const uaHandoffStates = new WeakMap<object, WebContentsUaHandoffState>();
const recentUaHandoffUntil = new WeakMap<object, number>();
let webContentsCreatedHookInstalled = false;

function defaultLog(message: string): void {
  console.log(`[tilde:identity] ${message}`);
}

/**
 * Parses a bundled Chromium version string into normalized full, major, and
 * reduced (`<major>.0.0.0`) forms.
 */
export function parseChromeVersion(rawVersion: string | undefined): {
  full: string;
  major: string;
  majorNumber: number;
  reduced: string;
} {
  const cleaned = typeof rawVersion === 'string' ? rawVersion.trim() : '';
  const match = cleaned.match(/(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.(\d+))?/);
  if (!match) {
    const fallbackMajor = DEFAULT_CHROME_VERSION.split('.')[0]!;
    return {
      full: DEFAULT_CHROME_VERSION,
      major: fallbackMajor,
      majorNumber: Number.parseInt(fallbackMajor, 10),
      reduced: `${fallbackMajor}.0.0.0`,
    };
  }
  const major = match[1]!;
  const minor = match[2] ?? '0';
  const build = match[3] ?? '0';
  const patch = match[4] ?? '0';
  const majorNumber = Math.max(1, Number.parseInt(major, 10) || 138);
  return {
    full: `${major}.${minor}.${build}.${patch}`,
    major: String(majorNumber),
    majorNumber,
    reduced: `${majorNumber}.0.0.0`,
  };
}

/**
 * Strips `Electron/<ver>` and app tokens (e.g. `Tilde/<ver>`) from a raw
 * User-Agent string and collapses extra whitespace.
 */
export function stripElectronAndAppTokens(rawUserAgent: string, appName = 'Tilde'): string {
  const escapedApp = appName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const appRe = escapedApp ? new RegExp(`\\s+${escapedApp}(?:/[^\\s]+)?`, 'gi') : null;
  let cleaned = rawUserAgent.replace(/\s+Electron\/[^\s]+/gi, '');
  if (appRe) {
    cleaned = cleaned.replace(appRe, '');
  }
  return cleaned.replace(/\s{2,}/g, ' ').trim();
}

/**
 * Builds desktop Google Chrome's reduced User-Agent string (`Chrome/<major>.0.0.0`)
 * with no `Electron/...` or app name tokens.
 */
export function buildReducedChromeUserAgent(env: BrowserIdentityEnv = {}): string {
  const { reduced } = parseChromeVersion(env.chromeVersion ?? process.versions.chrome);
  const platform = env.platform ?? process.platform;
  let platformToken: string;
  if (platform === 'darwin') {
    platformToken = 'Macintosh; Intel Mac OS X 10_15_7';
  } else if (platform === 'win32') {
    platformToken = 'Windows NT 10.0; Win64; x64';
  } else {
    platformToken = 'X11; Linux x86_64';
  }
  return `Mozilla/5.0 (${platformToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${reduced} Safari/537.36`;
}

/**
 * Computes Chromium's deterministic GREASE + Chromium + Google Chrome brand
 * list (and order permutation) for `majorNumber`.
 */
export function computeChromeBrandLists(
  chromeVersion: string,
): {
  readonly brands: readonly BrandVersion[];
  readonly fullVersionList: readonly BrandVersion[];
} {
  const parsed = parseChromeVersion(chromeVersion);
  const seed = parsed.majorNumber;
  const c1 = GREASY_CHARS[seed % GREASY_CHARS.length]!;
  const c2 = GREASY_CHARS[(seed + 1) % GREASY_CHARS.length]!;
  const greaseBrand = `Not${c1}A${c2}Brand`;
  const greaseMajor = GREASED_VERSIONS[seed % GREASED_VERSIONS.length]!;
  const greaseFull = `${greaseMajor}.0.0.0`;

  const baseBrands: readonly [BrandVersion, BrandVersion, BrandVersion] = [
    { brand: greaseBrand, version: greaseMajor },
    { brand: 'Chromium', version: parsed.major },
    { brand: 'Google Chrome', version: parsed.major },
  ];
  const baseFull: readonly [BrandVersion, BrandVersion, BrandVersion] = [
    { brand: greaseBrand, version: greaseFull },
    { brand: 'Chromium', version: parsed.full },
    { brand: 'Google Chrome', version: parsed.full },
  ];
  const order = BRAND_ORDERS[seed % BRAND_ORDERS.length]!;

  return {
    brands: order.map((idx) => baseBrands[idx]!),
    fullVersionList: order.map((idx) => baseFull[idx]!),
  };
}

function escapeStructuredString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/** Formats a User-Agent Client Hints structured list (`"Brand";v="Version", ...`). */
export function formatBrandListHeader(list: readonly BrandVersion[]): string {
  return list
    .map((entry) => `"${escapeStructuredString(entry.brand)}";v="${escapeStructuredString(entry.version)}"`)
    .join(', ');
}

function resolveClientHintPlatform(platform: NodeJS.Platform): string {
  if (platform === 'darwin') return 'macOS';
  if (platform === 'win32') return 'Windows';
  return 'Linux';
}

function resolveClientHintArch(arch: string): { architecture: string; bitness: string } {
  const lower = arch.toLowerCase();
  if (lower === 'arm64' || lower === 'aarch64') {
    return { architecture: 'arm', bitness: '64' };
  }
  if (lower === 'arm') {
    return { architecture: 'arm', bitness: '32' };
  }
  if (lower === 'ia32' || lower === 'x86') {
    return { architecture: 'x86', bitness: '32' };
  }
  return { architecture: 'x86', bitness: '64' };
}

function resolvePlatformVersion(env: BrowserIdentityEnv): string {
  const raw =
    env.osVersion ??
    (typeof process.getSystemVersion === 'function' ? process.getSystemVersion() : os.release());
  const cleaned = typeof raw === 'string' ? raw.trim() : '';
  const match = cleaned.match(/(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!match) {
    return (env.platform ?? process.platform) === 'darwin' ? '15.0.0' : '10.0.0';
  }
  return `${match[1]}.${match[2] ?? '0'}.${match[3] ?? '0'}`;
}

/**
 * Builds a complete, internally consistent desktop Google Chrome identity
 * profile derived from the bundled Chromium version and host OS/architecture.
 */
export function buildBrowserIdentityProfile(env: BrowserIdentityEnv = {}): BrowserIdentityProfile {
  const parsed = parseChromeVersion(env.chromeVersion ?? process.versions.chrome);
  const nodePlatform = env.platform ?? process.platform;
  const nodeArch = env.arch ?? process.arch;
  const userAgent = buildReducedChromeUserAgent({
    chromeVersion: parsed.full,
    platform: nodePlatform,
  });
  const { brands, fullVersionList } = computeChromeBrandLists(parsed.full);
  const platform = resolveClientHintPlatform(nodePlatform);
  const platformVersion = resolvePlatformVersion(env);
  const { architecture, bitness } = resolveClientHintArch(nodeArch);
  const model = '';
  const wow64 = false;
  const formFactors = ['Desktop'] as const;

  return {
    chromeVersion: parsed.full,
    chromeMajor: parsed.major,
    userAgent,
    brands,
    fullVersionList,
    secChUa: formatBrandListHeader(brands),
    secChUaFullVersionList: formatBrandListHeader(fullVersionList),
    secChUaFullVersion: `"${escapeStructuredString(parsed.full)}"`,
    secChUaMobile: '?0',
    platform,
    secChUaPlatform: `"${escapeStructuredString(platform)}"`,
    platformVersion,
    secChUaPlatformVersion: `"${escapeStructuredString(platformVersion)}"`,
    architecture,
    secChUaArch: `"${escapeStructuredString(architecture)}"`,
    bitness,
    secChUaBitness: `"${escapeStructuredString(bitness)}"`,
    model,
    secChUaModel: `"${escapeStructuredString(model)}"`,
    wow64,
    secChUaWow64: wow64 ? '?1' : '?0',
    formFactors,
    secChUaFormFactors: formFactors.map((f) => `"${escapeStructuredString(f)}"`).join(', '),
  };
}

/** True when `url` is a standard `http://` or `https://` web request. */
export function isHttpOrHttpsUrl(rawUrl: string): boolean {
  return /^https?:\/\//i.test(rawUrl);
}

const REGIONAL_GOOGLE_AUTH_HOST_RE =
  /^(?:[a-z0-9-]+\.)*accounts\.google\.(?:com?\.[a-z]{2}|[a-z]{2,3})$/;

/**
 * True when `url` targets a Google interactive authentication host where
 * Chromium/Electron identity is rejected with `/v3/signin/rejected?rrk=46`.
 */
export function isGoogleAuthHost(rawUrl: string | undefined | null): boolean {
  if (typeof rawUrl !== 'string' || !isHttpOrHttpsUrl(rawUrl)) return false;
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return (
      host === 'accounts.google.com' ||
      host.endsWith('.accounts.google.com') ||
      REGIONAL_GOOGLE_AUTH_HOST_RE.test(host) ||
      host === 'accounts.youtube.com' ||
      host.endsWith('.accounts.youtube.com') ||
      host === 'myaccount.google.com'
    );
  } catch {
    return false;
  }
}

/** Returns the appropriate User-Agent for `rawUrl` (scoped Safari on Google auth, Chrome elsewhere). */
export function resolveUserAgentForUrl(
  rawUrl: string,
  profile: BrowserIdentityProfile = buildBrowserIdentityProfile(),
): string {
  return isGoogleAuthHost(rawUrl) ? GOOGLE_AUTH_SAFARI_USER_AGENT : profile.userAgent;
}

/**
 * True when `url` is a potentially trustworthy HTTP(S) origin where Chromium
 * sends User-Agent Client Hints (`https://`, `http://localhost`, `http://127.0.0.1`,
 * `http://[::1]`, or `http://*.localhost`).
 */
export function isPotentiallyTrustworthyHttpUrl(rawUrl: string): boolean {
  if (!isHttpOrHttpsUrl(rawUrl)) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'https:') return true;
    if (parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '[::1]'
    );
  } catch {
    return false;
  }
}

/**
 * Parses `Accept-CH` / `Critical-CH` response header values into a lowercased
 * set of requested Client Hint header names.
 */
export function parseAcceptChHeader(
  headerValues: string | readonly string[] | undefined,
): Set<string> {
  const hints = new Set<string>();
  if (!headerValues) return hints;
  const list = Array.isArray(headerValues) ? headerValues : [headerValues];
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    for (const part of raw.split(',')) {
      const token = part.trim().toLowerCase();
      if (token.startsWith('sec-ch-ua')) {
        hints.add(token);
      }
    }
  }
  return hints;
}

/**
 * Case-insensitively sets a header key while preserving the existing casing of
 * the first matching key and removing any duplicate case-variant keys.
 */
function setHeaderCaseInsensitive(
  headers: Record<string, string>,
  canonicalName: string,
  value: string,
): boolean {
  const targetLower = canonicalName.toLowerCase();
  let matchedKey: string | null = null;
  let changed = false;

  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== targetLower) continue;
    if (matchedKey === null) {
      matchedKey = key;
    } else {
      delete headers[key];
      changed = true;
    }
  }

  const writeKey = matchedKey ?? canonicalName;
  if (headers[writeKey] !== value) {
    headers[writeKey] = value;
    changed = true;
  }
  return changed;
}

function hasHeaderCaseInsensitive(headers: Record<string, string>, name: string): boolean {
  const targetLower = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === targetLower);
}

/**
 * Strips all `Sec-CH-UA*` Client Hint headers case-insensitively (used for
 * Safari-scoped Google auth requests, as Safari never emits UA Client Hints).
 */
export function stripClientHintHeaders(headers: Record<string, string>): boolean {
  let modified = false;
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase().startsWith('sec-ch-ua')) {
      delete headers[key];
      modified = true;
    }
  }
  return modified;
}

/**
 * Normalizes `User-Agent` and `Sec-CH-UA*` headers for an outgoing webRequest.
 *
 * Rules:
 * - Non-HTTP(S) URLs (`chrome-extension://`, `file://`, `devtools://`, etc.)
 *   are returned untouched.
 * - Google auth hosts (and subresources initiated from a Google auth WebContents
 *   or referrer) receive the scoped desktop macOS Safari UA with ALL `Sec-CH-UA*`
 *   headers stripped.
 * - All other HTTP(S) requests receive the reduced desktop Chrome UA.
 * - Low-entropy Client Hints (`Sec-CH-UA`, `Sec-CH-UA-Mobile`, `Sec-CH-UA-Platform`)
 *   are normalized on potentially trustworthy origins (`https://`, loopback `http://`),
 *   except new headers are not injected on `OPTIONS` CORS preflight requests.
 *   On insecure non-loopback `http://`, they are only normalized if already present.
 * - High-entropy Client Hints are normalized when already present on the request
 *   OR explicitly requested by the trustworthy origin via `Accept-CH` / `Critical-CH`.
 * - Header keys are matched case-insensitively so duplicate headers are never emitted.
 */
export function normalizeRequestHeaders(
  details: RequestHeaderNormalizationInput,
  profile: BrowserIdentityProfile,
  options: RequestHeaderNormalizationOptions = {},
): RequestHeaderNormalizationResult {
  if (!isHttpOrHttpsUrl(details.url)) {
    return { headers: details.requestHeaders, modified: false };
  }

  const headers: Record<string, string> = { ...details.requestHeaders };
  let modified = false;

  const isMainFrame = details.resourceType === 'mainFrame';
  const useGoogleAuthSafari = Boolean(
    options.useGoogleAuthSafari ||
      isGoogleAuthHost(details.url) ||
      (!isMainFrame && typeof details.referrer === 'string' && isGoogleAuthHost(details.referrer)),
  );
  if (useGoogleAuthSafari) {
    if (stripClientHintHeaders(headers)) {
      modified = true;
    }
    if (setHeaderCaseInsensitive(headers, 'User-Agent', GOOGLE_AUTH_SAFARI_USER_AGENT)) {
      modified = true;
    }
    return { headers, modified };
  }

  if (setHeaderCaseInsensitive(headers, 'User-Agent', profile.userAgent)) {
    modified = true;
  }

  const isPreflight = typeof details.method === 'string' && details.method.toUpperCase() === 'OPTIONS';
  const trustworthy = isPotentiallyTrustworthyHttpUrl(details.url);

  const lowEntropy: readonly [string, string][] = [
    ['Sec-CH-UA', profile.secChUa],
    ['Sec-CH-UA-Mobile', profile.secChUaMobile],
    ['Sec-CH-UA-Platform', profile.secChUaPlatform],
  ];

  for (const [headerName, headerValue] of lowEntropy) {
    const alreadyPresent = hasHeaderCaseInsensitive(headers, headerName);
    if (alreadyPresent || (trustworthy && !isPreflight)) {
      if (setHeaderCaseInsensitive(headers, headerName, headerValue)) {
        modified = true;
      }
    }
  }

  const requestedHints = trustworthy && !isPreflight ? options.requestedHints ?? null : null;
  const highEntropy: readonly [string, string][] = [
    ['Sec-CH-UA-Full-Version-List', profile.secChUaFullVersionList],
    ['Sec-CH-UA-Full-Version', profile.secChUaFullVersion],
    ['Sec-CH-UA-Platform-Version', profile.secChUaPlatformVersion],
    ['Sec-CH-UA-Arch', profile.secChUaArch],
    ['Sec-CH-UA-Bitness', profile.secChUaBitness],
    ['Sec-CH-UA-Model', profile.secChUaModel],
    ['Sec-CH-UA-WoW64', profile.secChUaWow64],
    ['Sec-CH-UA-Form-Factors', profile.secChUaFormFactors],
  ];

  for (const [headerName, headerValue] of highEntropy) {
    const alreadyPresent = hasHeaderCaseInsensitive(headers, headerName);
    const optedIn = Boolean(requestedHints && requestedHints.has(headerName.toLowerCase()));
    if (alreadyPresent || optedIn) {
      if (setHeaderCaseInsensitive(headers, headerName, headerValue)) {
        modified = true;
      }
    }
  }

  return { headers, modified };
}

function resolveAcceptLanguages(): string {
  if (!process.versions.electron) return DEFAULT_ACCEPT_LANGUAGES;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require('electron') as {
      app?: {
        getPreferredSystemLanguages?(): string[];
        getLocale?(): string;
      };
    };
    const app = electron.app;
    if (app) {
      const preferred =
        typeof app.getPreferredSystemLanguages === 'function'
          ? app.getPreferredSystemLanguages()
          : [];
      const tags: string[] = [];
      for (const raw of preferred) {
        const cleaned = typeof raw === 'string' ? raw.trim() : '';
        if (cleaned && !tags.includes(cleaned)) tags.push(cleaned);
        const base = cleaned.split('-')[0];
        if (base && !tags.includes(base)) tags.push(base);
        if (tags.length >= 4) break;
      }
      if (tags.length > 0) return tags.join(',');
      const locale = typeof app.getLocale === 'function' ? app.getLocale().trim() : '';
      if (locale) {
        const base = locale.split('-')[0];
        return base && base !== locale ? `${locale},${base}` : locale;
      }
    }
  } catch {
    // Non-Electron runtime (unit tests)
  }
  return DEFAULT_ACCEPT_LANGUAGES;
}

interface WebContentsUaHandoffState {
  lastKey: string;
  lastAt: number;
  recentTimestamps: number[];
  pendingNavigationUrl: string;
  lastDidNavigateSyncKey: string;
  lastDidNavigateSyncAt: number;
}

function getOrCreateUaHandoffState(wc: WebContents): WebContentsUaHandoffState {
  let state = uaHandoffStates.get(wc as unknown as object);
  if (!state) {
    state = {
      lastKey: '',
      lastAt: 0,
      recentTimestamps: [],
      pendingNavigationUrl: '',
      lastDidNavigateSyncKey: '',
      lastDidNavigateSyncAt: 0,
    };
    uaHandoffStates.set(wc as unknown as object, state);
  }
  return state;
}

function resolveDesiredUserAgent(
  url: string,
  tracker: SessionIdentityTracker,
): string | null {
  if (tracker.isGoogleAuthUrl(url)) {
    return GOOGLE_AUTH_SAFARI_USER_AGENT;
  }
  if (isHttpOrHttpsUrl(url)) {
    return tracker.profile.userAgent;
  }
  return null;
}

function stripUrlFragment(rawUrl: string): string {
  const hashIndex = rawUrl.indexOf('#');
  return hashIndex === -1 ? rawUrl : rawUrl.slice(0, hashIndex);
}

function resolveHandoffTargetUrl(
  requestUrl: string,
  state: WebContentsUaHandoffState,
): string {
  const pending = state.pendingNavigationUrl;
  if (pending && pending.includes('#') && stripUrlFragment(pending) === requestUrl) {
    return pending;
  }
  return requestUrl;
}

function isBodylessGetRequest(details: {
  method?: string;
  uploadData?: ReadonlyArray<unknown>;
}): boolean {
  if (typeof details.method !== 'string' || details.method.toUpperCase() !== 'GET') {
    return false;
  }
  if (Array.isArray(details.uploadData) && details.uploadData.length > 0) {
    return false;
  }
  return true;
}

/**
 * Synchronizes per-WebContents Google Auth header-scoping membership WITHOUT
 * calling `wc.setUserAgent(...)`.
 */
function syncWebContentsIdentityForUrl(
  wc: WebContents,
  url: string,
  tracker: SessionIdentityTracker,
): void {
  if (!url || wc.isDestroyed()) return;
  if (tracker.isGoogleAuthUrl(url)) {
    tracker.googleAuthWebContentsIds.add(wc.id);
    return;
  }
  if (isHttpOrHttpsUrl(url)) {
    tracker.googleAuthWebContentsIds.delete(wc.id);
  }
}

/**
 * Performs a one-shot, loop-guarded User-Agent handoff when a body-less
 * main-frame HTTP `GET` request (initial navigation or redirect hop) crosses
 * the boundary between normal browsing (desktop Chrome UA) and Google Auth
 * hosts (generic desktop macOS WebKit UA).
 *
 * WHY THIS PATTERN (Electron 45 / Chromium 156):
 * - Electron 45's `will-navigate` and `will-redirect` events do NOT expose the
 *   HTTP method, POST upload body, or redirect status code. Calling
 *   `event.preventDefault()` + `wc.loadURL(url)` in `will-navigate` or
 *   `will-redirect` silently turns POST form submissions (such as Google
 *   Workspace `/accounts/SetOSID`, `/accounts/SetSID`, OIDC `form_post`, SAML
 *   ACS, or 307/308 POST redirects) into bare `GET` requests, stripping the
 *   POST body and triggering `400 Bad Request`.
 * - `webRequest.onBeforeSendHeaders` fires for every HTTP(S) main-frame request
 *   and redirect hop BEFORE bytes hit the wire, with authoritative `method` and
 *   `uploadData`. Non-`GET` requests and requests with `uploadData` NEVER
 *   trigger a cancel/reload handoff: they proceed intact with normalized HTTP
 *   headers, and either hand off cleanly on a subsequent `302`->`GET` hop or
 *   restore `wc.setUserAgent(desiredUa)` asynchronously in `did-navigate`.
 * - Keeping `navigator.userAgent` as Chrome while sending Safari in HTTP headers
 *   causes Google BotGuard to reject sign-in with `/v3/signin/rejected?rrk=46`.
 * - Calling `wc.setUserAgent(...)` synchronously inside an in-flight navigation
 *   or `webRequest` callback aborts the navigation and reloads the prior page
 *   (or crashes Electron 45 with `SIGTRAP`).
 * - Instead, ONLY for body-less main-frame `GET` requests crossing the boundary
 *   (`wc.getUserAgent() !== desiredUa`), we defer `wc.setUserAgent(desiredUa)` +
 *   `wc.loadURL(targetUrl)` BEFORE invoking `callback({ cancel: true })` inside
 *   `setImmediate`. Starting the replacement `loadURL` first causes Chromium's
 *   NavigationController to supersede the paused request with normal
 *   `ERR_ABORTED (-3)` (zero `ERR_BLOCKED_BY_CLIENT` / zero `did-fail-load`),
 *   preserves any `#fragment` captured from `will-navigate`/`will-redirect`,
 *   completes in 1 hop with zero duplicate server hits, and keeps HTTP
 *   `User-Agent` and renderer `navigator.userAgent` 100% aligned.
 */
function handoffMainFrameGetUserAgentIfNeeded(
  wc: WebContents,
  details: {
    url: string;
    method?: string;
    uploadData?: ReadonlyArray<unknown>;
  },
  tracker: SessionIdentityTracker,
  callback: (response: { cancel?: boolean; requestHeaders?: Record<string, string> }) => void,
): boolean {
  if (!details.url || wc.isDestroyed()) return false;
  if (!isBodylessGetRequest(details)) return false;

  const desiredUa = resolveDesiredUserAgent(details.url, tracker);
  if (!desiredUa) return false;
  if (
    typeof wc.getUserAgent !== 'function' ||
    typeof wc.setUserAgent !== 'function' ||
    typeof wc.loadURL !== 'function'
  ) {
    return false;
  }
  if (wc.getUserAgent() === desiredUa) return false;

  const state = getOrCreateUaHandoffState(wc);
  const targetUrl = resolveHandoffTargetUrl(details.url, state);

  const now = Date.now();
  const key = `${desiredUa}|${targetUrl}`;
  if (key === state.lastKey && now - state.lastAt < UA_HANDOFF_DEDUPE_WINDOW_MS) {
    return false;
  }
  while (
    state.recentTimestamps.length > 0 &&
    now - state.recentTimestamps[0]! >= UA_HANDOFF_DEDUPE_WINDOW_MS
  ) {
    state.recentTimestamps.shift();
  }
  if (state.recentTimestamps.length >= UA_HANDOFF_MAX_PER_WINDOW) {
    return false;
  }
  state.lastKey = key;
  state.lastAt = now;
  state.recentTimestamps.push(now);
  state.pendingNavigationUrl = targetUrl;
  state.lastDidNavigateSyncKey = '';

  recentUaHandoffUntil.set(wc as unknown as object, now + UA_HANDOFF_REJECTION_GRACE_MS);

  setImmediate(() => {
    try {
      if (!wc.isDestroyed()) {
        if (wc.getUserAgent() !== desiredUa) {
          wc.setUserAgent(desiredUa);
        }
        const loadPromise = wc.loadURL(targetUrl);
        if (loadPromise && typeof loadPromise.catch === 'function') {
          loadPromise.catch(() => undefined);
        }
      }
    } catch {
      // ignore destroyed/malformed webContents
    } finally {
      try {
        callback({ cancel: true });
      } catch {
        // ignore if request was already aborted by Chromium
      }
    }
  });

  return true;
}

/**
 * True shortly after `browser-identity` intentionally cancelled an in-flight
 * cross-boundary redirect/navigation to perform a one-shot User-Agent handoff.
 * Callers awaiting `wc.loadURL(...)` use this to suppress the resulting
 * `ERR_FAILED (-2)` / `ERR_ABORTED (-3)` promise rejection without hiding real errors.
 */
export function hasRecentUserAgentHandoff(wc: WebContents): boolean {
  const until = recentUaHandoffUntil.get(wc as unknown as object);
  return typeof until === 'number' && Date.now() <= until;
}

function isMainFrameDocumentNavigation(
  event: unknown,
  isInPlace?: boolean,
  isMainFrame?: boolean,
): boolean {
  const details =
    event && typeof event === 'object'
      ? (event as { isMainFrame?: unknown; isSameDocument?: unknown })
      : null;
  if (details?.isMainFrame === false || isMainFrame === false) return false;
  if (details?.isSameDocument === true || isInPlace === true) return false;
  return true;
}

function attachScopedGoogleAuthListeners(
  wc: WebContents,
  tracker: SessionIdentityTracker,
): void {
  if (trackedWebContents.has(wc)) return;
  trackedWebContents.add(wc);
  if (typeof wc.id === 'number') {
    tracker.webContentsById.set(wc.id, wc);
  }
  const handoffState = getOrCreateUaHandoffState(wc);

  wc.on('will-navigate', (event, url, isInPlace, isMainFrame) => {
    if (!isMainFrameDocumentNavigation(event, isInPlace, isMainFrame)) return;
    try {
      handoffState.pendingNavigationUrl = url;
      syncWebContentsIdentityForUrl(wc, url, tracker);
    } catch {
      // ignore destroyed/malformed navigation events
    }
  });
  wc.on('will-redirect', (event, url, isInPlace, isMainFrame) => {
    if (!isMainFrameDocumentNavigation(event, isInPlace, isMainFrame)) return;
    try {
      handoffState.pendingNavigationUrl = url;
      syncWebContentsIdentityForUrl(wc, url, tracker);
    } catch {
      // ignore
    }
  });
  wc.on('did-start-navigation', (event, url, isInPlace, isMainFrame) => {
    if (!isMainFrameDocumentNavigation(event, isInPlace, isMainFrame)) return;
    try {
      handoffState.pendingNavigationUrl = url;
      syncWebContentsIdentityForUrl(wc, url, tracker);
    } catch {
      // ignore
    }
  });
  // Keep header tracking and renderer UA accurate across bfcache/back/forward
  // restores and direct `POST` -> `200 OK` responses (e.g. OIDC `form_post` or
  // SAML ACS) where no `GET` handoff occurred.
  wc.on('did-navigate', (_event, url) => {
    try {
      handoffState.pendingNavigationUrl = '';
      syncWebContentsIdentityForUrl(wc, url, tracker);
      const desiredUa = resolveDesiredUserAgent(url, tracker);
      if (
        desiredUa &&
        typeof wc.getUserAgent === 'function' &&
        typeof wc.setUserAgent === 'function'
      ) {
        if (wc.getUserAgent() !== desiredUa) {
          const now = Date.now();
          const syncKey = `${desiredUa}|${url}`;
          if (
            syncKey !== handoffState.lastDidNavigateSyncKey ||
            now - handoffState.lastDidNavigateSyncAt >= UA_HANDOFF_DEDUPE_WINDOW_MS
          ) {
            handoffState.lastDidNavigateSyncKey = syncKey;
            handoffState.lastDidNavigateSyncAt = now;
            setImmediate(() => {
              if (wc.isDestroyed()) return;
              if (wc.getUserAgent() !== desiredUa) {
                wc.setUserAgent(desiredUa);
              }
            });
          }
        } else {
          handoffState.lastDidNavigateSyncKey = '';
        }
      }
    } catch {
      // ignore
    }
  });
  // When a browsing WebContents opens a Google Auth OAuth popup via `window.open`,
  // Chromium initializes the popup's first NavigationEntry with the opener's
  // non-overridden Chrome UA even if `setUserAgent` ran during `web-contents-created`.
  // Wait for `window.open`'s renderer-initiated navigation to start (or fire
  // immediately if it already started) before re-issuing `loadURL(popupUrl)` once
  // so Chromium's initial navigation can never race after and overwrite our
  // Safari UA override, while preserving `window.opener`.
  wc.on('did-create-window', (childWindow, details) => {
    try {
      const popupUrl = typeof details?.url === 'string' ? details.url : '';
      const popupWc = childWindow?.webContents;
      if (!popupUrl || !popupWc || popupWc.isDestroyed()) return;
      if (!tracker.isGoogleAuthUrl(popupUrl)) return;
      tracker.googleAuthWebContentsIds.add(popupWc.id);
      if (typeof popupWc.setUserAgent === 'function') {
        popupWc.setUserAgent(GOOGLE_AUTH_SAFARI_USER_AGENT);
      }
      if (typeof popupWc.loadURL === 'function') {
        let handedOff = false;
        const triggerPopupReload = (targetUrl: string): void => {
          if (handedOff || popupWc.isDestroyed()) return;
          handedOff = true;
          setImmediate(() => {
            if (popupWc.isDestroyed()) return;
            if (typeof popupWc.setUserAgent === 'function') {
              popupWc.setUserAgent(GOOGLE_AUTH_SAFARI_USER_AGENT);
            }
            const p = popupWc.loadURL(targetUrl);
            if (p && typeof p.catch === 'function') {
              p.catch(() => undefined);
            }
          });
        };
        const currentPopupUrl = typeof popupWc.getURL === 'function' ? popupWc.getURL() : '';
        const alreadyLoading = typeof popupWc.isLoading === 'function' && popupWc.isLoading();
        if (alreadyLoading || (currentPopupUrl && tracker.isGoogleAuthUrl(currentPopupUrl))) {
          triggerPopupReload(currentPopupUrl && tracker.isGoogleAuthUrl(currentPopupUrl) ? currentPopupUrl : popupUrl);
        } else if (typeof popupWc.on === 'function') {
          const onFirstNav = (navEvent: unknown, navUrl: string, isInPlace?: boolean, isMainFrame?: boolean): void => {
            if (!isMainFrameDocumentNavigation(navEvent, isInPlace, isMainFrame)) return;
            if (!navUrl || !tracker.isGoogleAuthUrl(navUrl)) return;
            popupWc.removeListener?.('did-start-navigation', onFirstNav as never);
            triggerPopupReload(navUrl);
          };
          popupWc.on('did-start-navigation', onFirstNav as never);
          setTimeout(() => {
            if (!popupWc.isDestroyed()) {
              popupWc.removeListener?.('did-start-navigation', onFirstNav as never);
            }
          }, GOOGLE_AUTH_POPUP_TTL_MS).unref?.();
        }
      }
    } catch {
      // ignore destroyed/malformed popup window
    }
  });
  wc.on('destroyed', () => {
    tracker.googleAuthWebContentsIds.delete(wc.id);
    if (tracker.webContentsById.get(wc.id) === wc) {
      tracker.webContentsById.delete(wc.id);
    }
  });
}

function ensureWebContentsCreatedHook(log: (message: string) => void): void {
  if (webContentsCreatedHookInstalled || !process.versions.electron) return;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require('electron') as {
      app?: {
        on(event: 'web-contents-created', listener: (_event: unknown, wc: WebContents) => void): void;
      };
    };
    const app = electron.app;
    if (!app || typeof app.on !== 'function') return;
    webContentsCreatedHookInstalled = true;
    app.on('web-contents-created', (_event, createdWc) => {
      try {
        const tracker = sessionTrackers.get(createdWc.session as unknown as object);
        if (!tracker) return; // Never touch isolated shell/overlay partitions.
        const now = Date.now();
        while (
          tracker.pendingGoogleAuthPopups.length > 0 &&
          tracker.pendingGoogleAuthPopups[0]!.deadline < now
        ) {
          tracker.pendingGoogleAuthPopups.shift();
        }
        if (tracker.pendingGoogleAuthPopups.length > 0) {
          tracker.pendingGoogleAuthPopups.shift();
          tracker.googleAuthWebContentsIds.add(createdWc.id);
          if (typeof createdWc.setUserAgent === 'function') {
            createdWc.setUserAgent(GOOGLE_AUTH_SAFARI_USER_AGENT);
          }
        }
        attachScopedGoogleAuthListeners(createdWc, tracker);
      } catch (error) {
        log(`web-contents-created identity sync failed: ${String(error)}`);
      }
    });
  } catch {
    // Non-Electron runtime (unit tests)
  }
}

/**
 * Prepares a browsing `WebContents` before a programmatic `loadURL(url)` call so
 * both per-WebContents Google Auth header-scoping state and renderer User-Agent
 * are synced immediately before the initial network request leaves Chromium.
 */
export function prepareWebContentsForUrl(wc: WebContents, url: string): string | null {
  if (!url || wc.isDestroyed()) return null;
  const tracker = sessionTrackers.get(wc.session as unknown as object);
  if (!tracker) return null;
  attachScopedGoogleAuthListeners(wc, tracker);
  const handoffState = getOrCreateUaHandoffState(wc);
  handoffState.pendingNavigationUrl = url;
  handoffState.lastDidNavigateSyncKey = '';
  syncWebContentsIdentityForUrl(wc, url, tracker);
  const desiredUa = resolveDesiredUserAgent(url, tracker);
  if (
    desiredUa &&
    typeof wc.getUserAgent === 'function' &&
    typeof wc.setUserAgent === 'function' &&
    wc.getUserAgent() !== desiredUa
  ) {
    wc.setUserAgent(desiredUa);
  }
  return null;
}

/**
 * Signals that a `setWindowOpenHandler` OAuth popup targeting `url` is about to
 * be created on `targetSession`. When `url` is a Google auth host, the newly
 * created popup `WebContents` is placed into scoped Safari mode immediately so
 * its initial request and subresources carry zero Chrome/Client Hint leaks.
 */
export function notifyGoogleAuthPopupOpening(
  targetSession: Session | BrowserIdentitySessionLike | null | undefined,
  url: string,
): boolean {
  if (!targetSession) return false;
  const tracker = sessionTrackers.get(targetSession as object);
  if (!tracker || !tracker.isGoogleAuthUrl(url)) return false;
  const now = Date.now();
  while (
    tracker.pendingGoogleAuthPopups.length > 0 &&
    tracker.pendingGoogleAuthPopups[0]!.deadline < now
  ) {
    tracker.pendingGoogleAuthPopups.shift();
  }
  tracker.pendingGoogleAuthPopups.push({ url, deadline: now + GOOGLE_AUTH_POPUP_TTL_MS });
  return true;
}

/**
 * Applies early process-level Chrome browser identity before `app.whenReady()`.
 * Safe to call at startup in `index.ts`.
 */
export function applyEarlyBrowserIdentity(
  options: { env?: BrowserIdentityEnv; log?: (message: string) => void } = {},
): BrowserIdentityProfile {
  const log = options.log ?? defaultLog;
  const profile = buildBrowserIdentityProfile(options.env);

  if (!process.versions.electron) return profile;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require('electron') as {
      app?: {
        userAgentFallback: string;
        commandLine?: { appendSwitch(switchName: string, value?: string): void };
      };
    };
    const app = electron.app;
    if (app) {
      try {
        app.commandLine?.appendSwitch('disable-blink-features', 'AutomationControlled');
      } catch (error) {
        log(`could not append AutomationControlled switch: ${String(error)}`);
      }
      try {
        app.userAgentFallback = profile.userAgent;
      } catch (error) {
        log(`could not set app.userAgentFallback: ${String(error)}`);
      }
    }
  } catch {
    // Non-Electron runtime (e.g. unit tests)
  }

  return profile;
}

/**
 * Configures a browsing Electron `Session` (such as `session.defaultSession`)
 * with consistent desktop Chrome identity for normal browsing plus scoped
 * macOS Safari identity for Google auth hosts (`accounts.google.com`, etc.):
 * - Reduced Chrome User-Agent (`session.setUserAgent`)
 * - Case-insensitive `User-Agent` and `Sec-CH-UA*` normalization on HTTP(S)
 *   requests (including `Accept-CH` high-entropy opt-in tracking per origin)
 * - Scoped Safari UA + full `Sec-CH-UA*` stripping on Google auth hosts and
 *   all subresources/iframes emitted by any `WebContents` currently on a Google
 *   auth host (including third-party OAuth popups), seamlessly restoring Chrome
 *   identity on navigation back to normal sites.
 * - Zero JS prototype tampering (no main-world preload monkey-patching).
 *
 * Idempotent per session instance; never touches `chrome-extension://` requests
 * or isolated shell sessions (`SHELL_SESSION_PARTITION`).
 */
export function configureBrowserIdentitySession(
  targetSession: Session | BrowserIdentitySessionLike,
  options: ConfigureBrowserIdentitySessionOptions = {},
): BrowserIdentityProfile {
  const log = options.log ?? defaultLog;
  const profile = options.profile ?? buildBrowserIdentityProfile();
  const sessionObj = targetSession as BrowserIdentitySessionLike & object;
  const acceptLanguages = options.acceptLanguages ?? resolveAcceptLanguages();

  try {
    sessionObj.setUserAgent?.(profile.userAgent, acceptLanguages);
  } catch (error) {
    log(`could not set session user agent: ${String(error)}`);
  }

  if (sessionTrackers.has(sessionObj)) {
    return profile;
  }
  const isGoogleAuthUrl = options.isGoogleAuthUrl ?? isGoogleAuthHost;
  const tracker: SessionIdentityTracker = {
    profile,
    googleAuthWebContentsIds: new Set<number>(),
    webContentsById: new Map<number, WebContents>(),
    pendingGoogleAuthPopups: [],
    isGoogleAuthUrl,
  };
  sessionTrackers.set(sessionObj, tracker);
  ensureWebContentsCreatedHook(log);

  const originAcceptCh = new Map<string, Set<string>>();

  const recordOriginAcceptCh = (url: string, responseHeaders?: Record<string, string[]>): void => {
    if (!responseHeaders || !isPotentiallyTrustworthyHttpUrl(url) || tracker.isGoogleAuthUrl(url)) return;
    let origin: string;
    try {
      origin = new URL(url).origin;
    } catch {
      return;
    }

    let merged: Set<string> | null = null;
    for (const [key, values] of Object.entries(responseHeaders)) {
      const lower = key.toLowerCase();
      if (lower !== 'accept-ch' && lower !== 'critical-ch') continue;
      const parsed = parseAcceptChHeader(values);
      if (parsed.size === 0) continue;
      if (!merged) merged = new Set<string>(originAcceptCh.get(origin));
      for (const hint of parsed) merged.add(hint);
    }
    if (!merged) return;

    if (!originAcceptCh.has(origin) && originAcceptCh.size >= MAX_TRACKED_ACCEPT_CH_ORIGINS) {
      const oldestKey = originAcceptCh.keys().next().value;
      if (typeof oldestKey === 'string') originAcceptCh.delete(oldestKey);
    }
    originAcceptCh.set(origin, merged);
  };

  if (sessionObj.webRequest) {
    try {
      sessionObj.webRequest.onHeadersReceived((details, callback) => {
        try {
          recordOriginAcceptCh(details.url, details.responseHeaders);
        } catch {
          // ignore malformed response headers
        }
        // Zero-modification passthrough so Chromium preserves Set-Cookie and all headers verbatim.
        callback({});
      });
    } catch (error) {
      log(`could not attach onHeadersReceived listener: ${String(error)}`);
    }

    try {
      sessionObj.webRequest.onBeforeSendHeaders((details, callback) => {
        try {
          if (details.resourceType === 'mainFrame') {
            if (typeof details.webContentsId === 'number') {
              if (tracker.isGoogleAuthUrl(details.url)) {
                tracker.googleAuthWebContentsIds.add(details.webContentsId);
              } else if (isHttpOrHttpsUrl(details.url)) {
                tracker.googleAuthWebContentsIds.delete(details.webContentsId);
              }
            }
            const wc =
              details.webContents ??
              (typeof details.webContentsId === 'number'
                ? tracker.webContentsById.get(details.webContentsId)
                : undefined);
            if (wc) {
              if (!trackedWebContents.has(wc)) {
                attachScopedGoogleAuthListeners(wc, tracker);
              }
              if (handoffMainFrameGetUserAgentIfNeeded(wc, details, tracker, callback)) {
                return;
              }
            }
          }

          const isMainFrame = details.resourceType === 'mainFrame';
          const useGoogleAuthSafari =
            tracker.isGoogleAuthUrl(details.url) ||
            (typeof details.webContentsId === 'number' &&
              tracker.googleAuthWebContentsIds.has(details.webContentsId)) ||
            (!isMainFrame &&
              typeof details.referrer === 'string' &&
              tracker.isGoogleAuthUrl(details.referrer));

          let requestedHints: ReadonlySet<string> | null = null;
          if (!useGoogleAuthSafari && isPotentiallyTrustworthyHttpUrl(details.url)) {
            try {
              requestedHints = originAcceptCh.get(new URL(details.url).origin) ?? null;
            } catch {
              requestedHints = null;
            }
          }
          const result = normalizeRequestHeaders(details, profile, {
            requestedHints,
            useGoogleAuthSafari,
          });
          callback(result.modified ? { requestHeaders: result.headers } : {});
          return;
        } catch {
          // Fall through with original headers on unexpected input.
        }
        callback({});
      });
    } catch (error) {
      log(`could not attach onBeforeSendHeaders listener: ${String(error)}`);
    }
  }

  return profile;
}

/**
 * Detaches browser identity `webRequest` listeners and clears per-session tracking
 * state so a disposed or deleted profile session releases its hooks and can be
 * reconfigured cleanly if recreated later in the same process.
 */
export function detachBrowserIdentitySession(
  targetSession: Session | BrowserIdentitySessionLike | null | undefined,
): void {
  if (!targetSession) return;
  const sessionObj = targetSession as BrowserIdentitySessionLike & object;
  const tracker = sessionTrackers.get(sessionObj);
  tracker?.webContentsById.clear();
  sessionTrackers.delete(sessionObj);
  try {
    sessionObj.webRequest?.onBeforeSendHeaders(null);
  } catch {
    // ignore destroyed or unsupported session
  }
  try {
    sessionObj.webRequest?.onHeadersReceived(null);
  } catch {
    // ignore destroyed or unsupported session
  }
}
