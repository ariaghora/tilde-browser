/**
 * Cohesive desktop Google Chrome browser identity normalization.
 *
 * castLabs Electron (Chromium) emits several signals that cause strict
 * identity/BotGuard checks (such as `accounts.google.com`) to classify panes
 * and OAuth popups as an embedded or unrecognized browser:
 *  1. Default `app.userAgentFallback` includes `Electron/<ver>` and app tokens,
 *     and unreduced `Chrome/<major>.<minor>.<build>.<patch>` strings instead of
 *     modern desktop Chrome's reduced `Chrome/<major>.0.0.0` UA.
 *  2. Browser-initiated `mainFrame` / `subFrame` navigations omit `Sec-CH-UA*`
 *     Client Hint headers entirely, and subresource `Sec-CH-UA` omits the
 *     `"Google Chrome"` brand (emitting only GREASE + `"Chromium"`).
 *  3. Electron does not persist `Accept-CH` high-entropy Client Hint opt-ins
 *     across requests to the same origin (e.g. `Sec-CH-UA-Full-Version-List`,
 *     `Sec-CH-UA-Platform-Version`, `Sec-CH-UA-Arch`, `Sec-CH-UA-Bitness`).
 *  4. Main-world `navigator.userAgentData.brands` and
 *     `getHighEntropyValues(['fullVersionList'])` omit `"Google Chrome"`,
 *     causing an HTTP-vs-JS mismatch if headers alone are rewritten.
 *
 * This module is kept free of top-level `electron` value imports so pure Node
 * unit tests can verify every formatting and header-rewriting rule directly.
 */

import type { Session } from 'electron';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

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
  readonly requestHeaders: Record<string, string>;
}

export interface RequestHeaderNormalizationOptions {
  /** Lowercased Client Hint header names requested by this origin via `Accept-CH` / `Critical-CH`. */
  readonly requestedHints?: ReadonlySet<string> | null;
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
            details: { url: string; method?: string; requestHeaders: Record<string, string> },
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
  preloadPath?: string | null;
  log?: (message: string) => void;
}

const DEFAULT_CHROME_VERSION = '138.0.0.0';
const MAX_TRACKED_ACCEPT_CH_ORIGINS = 256;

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

const configuredSessions = new WeakSet<object>();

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
 * Normalizes `User-Agent` and `Sec-CH-UA*` headers for an outgoing webRequest.
 *
 * Rules:
 * - Non-HTTP(S) URLs (`chrome-extension://`, `file://`, `devtools://`, etc.)
 *   are returned untouched.
 * - `User-Agent` is always normalized to the reduced Chrome UA on HTTP(S).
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

/**
 * Builds the main-world JavaScript snippet that aligns `navigator.userAgentData`
 * (`brands`, `getHighEntropyValues`, `toJSON`) with `profile` while preserving
 * native prototype chains, `instanceof NavigatorUAData`, and `[native code]`
 * stringification without exposing any global variables.
 */
export function buildNavigatorUserAgentDataPatchScript(profile: BrowserIdentityProfile): string {
  const payload = JSON.stringify({
    brands: profile.brands,
    fullVersionList: profile.fullVersionList,
    chromeVersion: profile.chromeVersion,
  });

  return `(() => {
  try {
    const uad = navigator.userAgentData;
    if (!uad) return;
    const uaProto = Object.getPrototypeOf(uad);
    if (!uaProto) return;

    const existingBrands = Array.isArray(uad.brands) ? uad.brands : [];
    if (existingBrands.some((entry) => entry && entry.brand === 'Google Chrome')) return;

    const cfg = ${payload};
    const cloneList = (items) => items.map((entry) => ({ brand: entry.brand, version: entry.version }));

    const origToString = Function.prototype.toString;
    const maskedFns = new WeakMap();
    const maskAsNative = (fn, label) => {
      maskedFns.set(fn, 'function ' + label + '() { [native code] }');
      return fn;
    };
    const patchedToString = function toString() {
      if (maskedFns.has(this)) return maskedFns.get(this);
      return origToString.call(this);
    };
    maskedFns.set(patchedToString, 'function toString() { [native code] }');
    Object.defineProperty(Function.prototype, 'toString', {
      value: patchedToString,
      writable: true,
      configurable: true,
    });

    const brandsGetter = maskAsNative(function brands() {
      return cloneList(cfg.brands);
    }, 'get brands');
    Object.defineProperty(uaProto, 'brands', {
      get: brandsGetter,
      configurable: true,
      enumerable: true,
    });

    const origGetHigh = uaProto.getHighEntropyValues;
    if (typeof origGetHigh === 'function') {
      const wrappedGetHigh = maskAsNative(function getHighEntropyValues(hints) {
        return origGetHigh.call(this, hints).then((res) => {
          const out = Object.assign({}, res, { brands: cloneList(cfg.brands) });
          if (Array.isArray(hints) && hints.includes('fullVersionList')) {
            out.fullVersionList = cloneList(cfg.fullVersionList);
          }
          if (Array.isArray(hints) && hints.includes('uaFullVersion')) {
            out.uaFullVersion = cfg.chromeVersion;
          }
          return out;
        });
      }, 'getHighEntropyValues');
      Object.defineProperty(uaProto, 'getHighEntropyValues', {
        value: wrappedGetHigh,
        configurable: true,
        enumerable: true,
        writable: true,
      });
    }

    const origToJSON = uaProto.toJSON;
    if (typeof origToJSON === 'function') {
      const wrappedToJSON = maskAsNative(function toJSON() {
        return {
          brands: cloneList(cfg.brands),
          mobile: this.mobile,
          platform: this.platform,
        };
      }, 'toJSON');
      Object.defineProperty(uaProto, 'toJSON', {
        value: wrappedToJSON,
        configurable: true,
        enumerable: true,
        writable: true,
      });
    }
  } catch {
    // Never break page execution if a page froze prototypes beforehand.
  }
})();`;
}

/** Resolves the compiled sandboxed identity preload script path if present on disk. */
export function resolveBrowserIdentityPreloadPath(): string | null {
  const candidate = path.join(__dirname, '../preload/browser-identity-preload.js');
  return fs.existsSync(candidate) ? candidate : null;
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
 * with consistent desktop Chrome identity:
 * - Reduced Chrome User-Agent (`session.setUserAgent`)
 * - Case-insensitive `User-Agent` and `Sec-CH-UA*` normalization on HTTP(S)
 *   requests (including `Accept-CH` high-entropy opt-in tracking per origin)
 * - Sandboxed session-wide frame preload (`browser-identity-preload.js`) so
 *   panes, subframes, and `setWindowOpenHandler` OAuth popups align
 *   `navigator.userAgentData` with the HTTP Client Hints before any page JS runs.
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

  try {
    sessionObj.setUserAgent?.(profile.userAgent);
  } catch (error) {
    log(`could not set session user agent: ${String(error)}`);
  }

  if (configuredSessions.has(sessionObj)) {
    return profile;
  }
  configuredSessions.add(sessionObj);

  const originAcceptCh = new Map<string, Set<string>>();

  const recordOriginAcceptCh = (url: string, responseHeaders?: Record<string, string[]>): void => {
    if (!responseHeaders || !isPotentiallyTrustworthyHttpUrl(url)) return;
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
        callback({ responseHeaders: details.responseHeaders });
      });
    } catch (error) {
      log(`could not attach onHeadersReceived listener: ${String(error)}`);
    }

    try {
      sessionObj.webRequest.onBeforeSendHeaders((details, callback) => {
        try {
          let requestedHints: ReadonlySet<string> | null = null;
          if (isPotentiallyTrustworthyHttpUrl(details.url)) {
            try {
              requestedHints = originAcceptCh.get(new URL(details.url).origin) ?? null;
            } catch {
              requestedHints = null;
            }
          }
          const result = normalizeRequestHeaders(details, profile, { requestedHints });
          callback({ requestHeaders: result.headers });
          return;
        } catch {
          // Fall through with original headers on unexpected input.
        }
        callback({ requestHeaders: details.requestHeaders });
      });
    } catch (error) {
      log(`could not attach onBeforeSendHeaders listener: ${String(error)}`);
    }
  }

  const preloadPath =
    options.preloadPath !== undefined ? options.preloadPath : resolveBrowserIdentityPreloadPath();
  if (preloadPath) {
    try {
      if (typeof sessionObj.registerPreloadScript === 'function') {
        sessionObj.registerPreloadScript({
          type: 'frame',
          filePath: preloadPath,
        });
      } else if (
        typeof sessionObj.getPreloads === 'function' &&
        typeof sessionObj.setPreloads === 'function'
      ) {
        const existing = sessionObj.getPreloads();
        if (!existing.includes(preloadPath)) {
          sessionObj.setPreloads([...existing, preloadPath]);
        }
      }
    } catch (error) {
      log(`could not register browser identity preload: ${String(error)}`);
    }
  }

  return profile;
}
