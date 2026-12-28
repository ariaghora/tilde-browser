/**
 * macOS WebAuthn / Passkey core engine for Tilde.
 *
 * Design & empirical findings (castLabs Electron v45.5.0+wvcus / Chromium 156):
 * 1. Touch ID platform authenticator (`app.configureWebAuthn({ touchID })`):
 *    - Requires a macOS `.app` bundle signed with a provisioning-profile-backed
 *      `keychain-access-groups` entitlement (`Contents/embedded.provisionprofile`
 *      authorizing `<TEAM_ID>.<BUNDLE_ID>.webauthn`).
 *    - Adding `keychain-access-groups` to `entitlements.mac.plist` WITHOUT an
 *      embedded provisioning profile causes macOS `taskgated`/AMFI to SIGKILL
 *      the process at launch (`Code Signature Invalid`).
 *    - Calling `app.configureWebAuthn({ touchID })` without a matching runtime
 *      entitlement does not throw, but Chromium's `touch_id_context.mm` logs
 *      "keychain-access-group entitlement is missing or incorrect" and leaves
 *      `isUserVerifyingPlatformAuthenticatorAvailable()` returning `false`.
 * 2. Why `platformPasskeys: true` is NOT enabled:
 *    - Electron's `platformPasskeys: true` delegates to Apple's
 *      `ASAuthorizationController`, which requires per-domain `webcredentials:`
 *      Associated Domains in the app's provisioning profile AND matching
 *      `apple-app-site-association` (AASA) files hosted on every relying party.
 *    - A general-purpose web browser cannot list arbitrary user-visited sites
 *      in Associated Domains without Apple's restricted
 *      `com.apple.developer.web-browser.public-key-credential` entitlement.
 * 3. Account selection (`session.on('select-webauthn-account')`):
 *    - Electron 45 cancels discoverable Touch ID passkey sign-ins with
 *      `NotAllowedError` — even when only a single passkey matches — unless a
 *      `select-webauthn-account` listener is registered on the browsing session.
 *    - `WebAuthnManager` attaches to per-profile browsing sessions (strictly
 *      rejecting `SHELL_SESSION_PARTITION`), maps `details.frame` to
 *      `{ windowId, paneId }`, and enforces strict exactly-once callback
 *      settling with automatic cancellation on pane/window close, timeout, or
 *      manager disposal.
 * 4. Non-hanging fallback when Touch ID is unavailable:
 *    - Empirically, in unprovisioned Electron 45 builds without Touch ID,
 *      `PublicKeyCredential.isConditionalMediationAvailable()` still resolves
 *      to `true` and `navigator.credentials.get()` / `create()` hang
 *      indefinitely (for the full RP timeout, 60–300s) waiting in Chromium's
 *      `FidoRequestHandlerBase` for a roaming USB/BLE FIDO2 key with no Chrome
 *      modal UI.
 *    - Because `browser-identity.ts` owns `session.webRequest.onHeadersReceived`
 *      (zero-modification passthrough to preserve `Set-Cookie`), `webauthn.ts`
 *      does NOT overwrite `onHeadersReceived`. Instead, when
 *      `touchIdConfigured === false`, it provides an idempotent main-world
 *      `CredentialsContainer.prototype` fallback guard that:
 *        a) Never activates when `touchIdConfigured === true`.
 *        b) Preserves `PublicKeyCredential` feature detection and fixes false
 *           `isConditionalMediationAvailable()` / `getClientCapabilities()`
 *           platform-passkey signals.
 *        c) Leaves own-property `navigator.credentials` overrides by password
 *           manager extensions (1Password, Bitwarden, etc.) completely intact.
 *        d) Immediately rejects platform-only / conditional ceremonies with
 *           standard `NotAllowedError`, and for general ceremonies either
 *           rejects immediately when no USB FIDO2 HID security key (Usage Page
 *           `0xF1D0`) is connected or bounds roaming-key discovery with an
 *           `AbortController` so `FidoRequestHandlerBase` cancels cleanly.
 *
 * Pure-Node testable: ZERO top-level Electron value imports.
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  App,
  Event as ElectronEvent,
  Session,
  WebContents,
  WebFrameMain,
} from 'electron';
import type {
  WebAuthnAccountOption,
  WebAuthnAccountPromptSnapshot,
  WebAuthnCapabilityStatus,
} from '../shared/contract';
import { isGoogleAuthHost } from './browser-identity';
import { SHELL_SESSION_PARTITION } from './extensions/extension-manager';

export const DEFAULT_WEBAUTHN_PROMPT_REASON = 'verify your identity on $1';
export const DEFAULT_WEBAUTHN_ACCOUNT_TIMEOUT_MS = 60_000;
export const DEFAULT_ROAMING_FALLBACK_TIMEOUT_MS = 15_000;
export const WEBAUTHN_KEYCHAIN_OVERRIDE_ENV = 'TILDE_WEBAUTHN_KEYCHAIN_GROUP';
export const FIDO_HID_USAGE_PAGE = 0xf1d0; // 61904 (FIDO Alliance CTAP/U2F)

const ROAMING_KEY_CACHE_TTL_MS = 2_000;
const SIGNED_ENTITLEMENTS_CACHE = new Map<string, string | null>();

export interface WebAuthnTouchIdConfig {
  readonly keychainAccessGroup: string;
  readonly promptReason?: string;
}

export interface WebAuthnConfigureOptionsLike {
  readonly touchID?: WebAuthnTouchIdConfig;
  readonly platformPasskeys?: boolean;
}

export interface WebAuthnAppLike {
  readonly isPackaged?: boolean;
  configureWebAuthn?(options: WebAuthnConfigureOptionsLike): void;
}

export interface WebAuthnFrameLike {
  readonly url?: string;
  readonly routingId?: number;
  readonly processId?: number;
  readonly frameTreeNodeId?: number;
}

export interface WebAuthnRawAccount {
  readonly credentialId: string | Uint8Array | ArrayBuffer;
  readonly name?: string;
  readonly displayName?: string;
  readonly userHandle?: string | Uint8Array | ArrayBuffer;
}

export interface WebAuthnSelectAccountDetailsLike {
  readonly relyingPartyId: string;
  readonly accounts: readonly WebAuthnRawAccount[];
  readonly frame?: WebAuthnFrameLike | null;
}

export type WebAuthnSelectAccountCallback = (credentialId?: string | null) => void;

export type WebAuthnSelectAccountListener = (
  event: ElectronEvent | unknown,
  details: WebAuthnSelectAccountDetailsLike,
  callback: WebAuthnSelectAccountCallback,
) => void;

export interface WebAuthnSessionLike {
  on(event: 'select-webauthn-account', listener: WebAuthnSelectAccountListener): unknown;
  removeListener?(
    event: 'select-webauthn-account',
    listener: WebAuthnSelectAccountListener,
  ): unknown;
  off?(event: 'select-webauthn-account', listener: WebAuthnSelectAccountListener): unknown;
  getStoragePath?(): string | null;
  readonly partition?: string;
}

export interface WebAuthnWebContentsLike {
  readonly id?: number;
  isDestroyed?(): boolean;
  getURL?(): string;
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface WebAuthnResolvedTarget {
  readonly windowId: number | null;
  readonly paneId: string | null;
  readonly reject?: boolean;
}

export type ResolveWebAuthnFrameTargetFn = (
  frame: WebAuthnFrameLike | null | undefined,
) => WebAuthnResolvedTarget | null | undefined;

export type WebAuthnPromptsChangeListener = (
  prompts: WebAuthnAccountPromptSnapshot[],
) => void;

export interface InspectMacWebAuthnCapabilityOptions {
  readonly platform?: NodeJS.Platform;
  readonly isPackaged?: boolean;
  readonly execPath?: string;
  readonly appBundlePath?: string | null;
  readonly bundleId?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly fileExists?: (filePath: string) => boolean;
  readonly readFile?: (filePath: string) => Buffer;
  readonly readSignedEntitlements?: (appBundlePath: string) => string | null;
}

export interface ConfigureMacTouchIdWebAuthnOptions
  extends InspectMacWebAuthnCapabilityOptions {
  readonly app?: WebAuthnAppLike | null;
  readonly promptReason?: string;
  readonly log?: (message: string) => void;
}

export interface DetectRoamingFido2Options {
  readonly platform?: NodeJS.Platform;
  readonly execCommand?: (file: string, args: readonly string[]) => string;
  readonly now?: () => number;
  readonly bypassCache?: boolean;
}

export interface UnprovisionedWebAuthnGuardOptions {
  readonly roamingSecurityKeyPresent?: boolean;
  readonly roamingTimeoutMs?: number;
  readonly reason?: WebAuthnCapabilityStatus['reason'];
}

export interface WebAuthnManagerOptions {
  readonly capabilityStatus?: WebAuthnCapabilityStatus;
  readonly accountSelectionTimeoutMs?: number;
  readonly roamingFallbackTimeoutMs?: number;
  readonly detectRoamingSecurityKey?: () => boolean;
  /**
   * Optional predicate for URLs where the unprovisioned main-world WebAuthn
   * prototype guard MUST NOT be injected (defaults to `isGoogleAuthHost` so
   * Google BotGuard never observes non-native `CredentialsContainer.prototype`
   * or `PublicKeyCredential` overrides).
   */
  readonly shouldSkipGuardUrl?: (url: string) => boolean;
  readonly log?: (message: string) => void;
}

export interface AttachWebAuthnSessionOptions {
  readonly partition?: string;
  readonly resolveTarget: ResolveWebAuthnFrameTargetFn;
}

interface PendingAccountRequest {
  readonly snapshot: WebAuthnAccountPromptSnapshot;
  readonly windowId: number | null;
  readonly allowedCredentialIds: ReadonlySet<string>;
  readonly callback: WebAuthnSelectAccountCallback;
  settled: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

function defaultLog(message: string): void {
  console.log(`[tilde:webauthn] ${message}`);
}

function unescapeXmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

/**
 * Derives the canonical macOS keychain access group for Touch ID WebAuthn
 * credentials: `<TEAM_ID>.<BUNDLE_ID>.webauthn`.
 */
export function deriveWebAuthnKeychainAccessGroup(
  teamId: string,
  bundleId: string,
): string {
  const cleanTeamId = teamId.trim();
  const cleanBundleId = bundleId.trim();
  if (!cleanTeamId || /\s/.test(cleanTeamId)) {
    throw new Error(`Invalid Apple Team ID for WebAuthn keychain group: "${teamId}"`);
  }
  if (!cleanBundleId || /\s/.test(cleanBundleId)) {
    throw new Error(`Invalid macOS Bundle ID for WebAuthn keychain group: "${bundleId}"`);
  }
  return `${cleanTeamId}.${cleanBundleId}.webauthn`;
}

/**
 * Resolves the enclosing `*.app` bundle directory from a macOS executable path
 * (e.g. `/Applications/Tilde.app/Contents/MacOS/Tilde` -> `/Applications/Tilde.app`).
 */
export function resolveMacAppBundlePath(execPath: string): string | null {
  if (!execPath || typeof execPath !== 'string') return null;
  const normalized = path.posix.normalize(execPath.replace(/\\/g, '/'));
  const marker = '.app/Contents/';
  const markerIndex = normalized.lastIndexOf(marker);
  if (markerIndex !== -1) {
    return normalized.slice(0, markerIndex + '.app'.length);
  }
  if (normalized.endsWith('.app')) {
    return normalized;
  }
  return null;
}

/**
 * Extracts the embedded XML plist document from raw bytes (works for both plain
 * XML plists and DER-encoded CMS/PKCS#7 `.provisionprofile` blobs).
 */
export function extractXmlPlistFromBytes(raw: Buffer | string): string | null {
  const text = typeof raw === 'string' ? raw : raw.toString('latin1');
  const plistEnd = text.indexOf('</plist>');
  if (plistEnd === -1) return null;
  const xmlStart = text.lastIndexOf('<?xml', plistEnd);
  const plistStart = xmlStart !== -1 ? xmlStart : text.lastIndexOf('<plist', plistEnd);
  if (plistStart === -1) return null;
  return text.slice(plistStart, plistEnd + '</plist>'.length);
}

/**
 * Extracts `<key>CFBundleIdentifier</key><string>...</string>` from an Info.plist XML string.
 */
export function extractBundleIdentifierFromPlist(plistXml: string): string | null {
  const match =
    /<key>\s*CFBundleIdentifier\s*<\/key>\s*<string>([^<]+)<\/string>/i.exec(plistXml);
  if (!match?.[1]) return null;
  const value = unescapeXmlEntities(match[1]).trim();
  return value || null;
}

/**
 * Extracts `<key>keychain-access-groups</key><array><string>...</string></array>`
 * entries from an entitlements XML plist or provisioning profile XML plist.
 */
export function extractKeychainAccessGroupsFromPlist(plistXml: string): string[] {
  const arrayMatch =
    /<key>\s*keychain-access-groups\s*<\/key>\s*<array>([\s\S]*?)<\/array>/i.exec(
      plistXml,
    );
  if (!arrayMatch?.[1]) return [];

  const groups: string[] = [];
  const stringRegex = /<string>([^<]*)<\/string>/gi;
  let match: RegExpExecArray | null;
  while ((match = stringRegex.exec(arrayMatch[1])) !== null) {
    const value = unescapeXmlEntities(match[1]).trim();
    if (value && !groups.includes(value)) {
      groups.push(value);
    }
  }
  return groups;
}

/**
 * Extracts the `com.apple.application-identifier` (or `application-identifier`)
 * string from an entitlements or provisioning profile XML plist.
 */
export function extractApplicationIdentifierFromPlist(plistXml: string): string | null {
  const match =
    /<key>\s*(?:com\.apple\.)?application-identifier\s*<\/key>\s*<string>([^<]+)<\/string>/i.exec(
      plistXml,
    );
  if (!match?.[1]) return null;
  const value = unescapeXmlEntities(match[1]).trim();
  return value || null;
}

/**
 * Returns true if `candidate` (a concrete keychain access group from signed app
 * entitlements) is authorized by at least one entry in `profileGroups` (from
 * `Contents/embedded.provisionprofile`, which may contain a `<TEAM_ID>.*`
 * wildcard).
 */
export function isKeychainGroupAuthorizedByProfile(
  candidate: string,
  profileGroups: readonly string[],
): boolean {
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.includes('*')) return false;
  for (const rawPattern of profileGroups) {
    const pattern = rawPattern.trim();
    if (!pattern) continue;
    if (pattern === trimmed) return true;
    if (pattern.endsWith('.*')) {
      const prefix = pattern.slice(0, -1); // keeps trailing dot, e.g. "TEAMID1234."
      if (trimmed.startsWith(prefix) && trimmed.length > prefix.length) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Selects the preferred concrete keychain access group from a list of authorized
 * groups: prefers `*.<bundleId>.webauthn`, then `*.webauthn`, then `*.<bundleId>`,
 * then the first concrete non-wildcard group.
 */
export function selectPreferredKeychainAccessGroup(
  authorizedGroups: readonly string[],
  bundleId?: string | null,
): string | null {
  const concrete = authorizedGroups
    .map((group) => group.trim())
    .filter((group) => Boolean(group) && !group.includes('*') && !/\s/.test(group));

  if (concrete.length === 0) return null;

  const cleanBundleId = bundleId?.trim() || '';
  if (cleanBundleId) {
    const exactWebAuthn = concrete.find((g) => g.endsWith(`.${cleanBundleId}.webauthn`));
    if (exactWebAuthn) return exactWebAuthn;
  }

  const anyWebAuthn = concrete.find((g) => g.endsWith('.webauthn'));
  if (anyWebAuthn) return anyWebAuthn;

  if (cleanBundleId) {
    const exactBundle = concrete.find((g) => g.endsWith(`.${cleanBundleId}`));
    if (exactBundle) return exactBundle;
  }

  return concrete[0] ?? null;
}

function defaultReadSignedEntitlements(appBundlePath: string): string | null {
  if (SIGNED_ENTITLEMENTS_CACHE.has(appBundlePath)) {
    return SIGNED_ENTITLEMENTS_CACHE.get(appBundlePath) ?? null;
  }
  try {
    const stdout = execFileSync(
      'codesign',
      ['-d', '--entitlements', ':-', appBundlePath],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5_000,
      },
    );
    const plist = extractXmlPlistFromBytes(stdout);
    SIGNED_ENTITLEMENTS_CACHE.set(appBundlePath, plist);
    return plist;
  } catch {
    SIGNED_ENTITLEMENTS_CACHE.set(appBundlePath, null);
    return null;
  }
}

/**
 * Clears the cached `codesign -d --entitlements :-` startup lookup (mainly for tests).
 */
export function clearSignedEntitlementsCache(): void {
  SIGNED_ENTITLEMENTS_CACHE.clear();
}

/**
 * Inspects whether the current macOS process is eligible to configure Electron's
 * Touch ID WebAuthn platform authenticator without triggering missing-entitlement
 * errors or AMFI crashes.
 */
export function inspectMacWebAuthnCapability(
  options: InspectMacWebAuthnCapabilityOptions = {},
): WebAuthnCapabilityStatus {
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin') {
    return {
      touchIdConfigured: false,
      keychainAccessGroup: null,
      reason: 'unsupported-platform',
    };
  }

  const env = options.env ?? process.env;
  const envOverride = env[WEBAUTHN_KEYCHAIN_OVERRIDE_ENV]?.trim();
  if (envOverride && !envOverride.includes('*') && !/\s/.test(envOverride)) {
    return {
      touchIdConfigured: true,
      keychainAccessGroup: envOverride,
      reason: 'configured',
    };
  }

  const isPackaged = Boolean(options.isPackaged);
  if (!isPackaged) {
    return {
      touchIdConfigured: false,
      keychainAccessGroup: null,
      reason: 'not-packaged',
    };
  }

  const appBundlePath =
    options.appBundlePath !== undefined
      ? options.appBundlePath
      : resolveMacAppBundlePath(options.execPath ?? process.execPath);
  if (!appBundlePath) {
    return {
      touchIdConfigured: false,
      keychainAccessGroup: null,
      reason: 'not-packaged',
    };
  }

  const fileExists = options.fileExists ?? ((p: string) => fs.existsSync(p));
  const readFile = options.readFile ?? ((p: string) => fs.readFileSync(p));
  const readSignedEntitlements =
    options.readSignedEntitlements ?? defaultReadSignedEntitlements;

  const profilePath = path.posix.join(
    appBundlePath.replace(/\\/g, '/'),
    'Contents',
    'embedded.provisionprofile',
  );
  if (!fileExists(profilePath)) {
    return {
      touchIdConfigured: false,
      keychainAccessGroup: null,
      reason: 'missing-provisioning-profile',
    };
  }

  let profilePlist: string | null = null;
  try {
    profilePlist = extractXmlPlistFromBytes(readFile(profilePath));
  } catch {
    profilePlist = null;
  }
  if (!profilePlist) {
    return {
      touchIdConfigured: false,
      keychainAccessGroup: null,
      reason: 'missing-provisioning-profile',
    };
  }

  const profileGroups = extractKeychainAccessGroupsFromPlist(profilePlist);
  if (profileGroups.length === 0) {
    return {
      touchIdConfigured: false,
      keychainAccessGroup: null,
      reason: 'missing-entitlement',
    };
  }

  let bundleId = options.bundleId ?? null;
  if (!bundleId) {
    const infoPlistPath = path.posix.join(
      appBundlePath.replace(/\\/g, '/'),
      'Contents',
      'Info.plist',
    );
    if (fileExists(infoPlistPath)) {
      try {
        const infoPlistXml = extractXmlPlistFromBytes(readFile(infoPlistPath));
        if (infoPlistXml) {
          bundleId = extractBundleIdentifierFromPlist(infoPlistXml);
        }
      } catch {
        bundleId = null;
      }
    }
  }

  const signedEntitlementsPlist = readSignedEntitlements(appBundlePath);
  if (!signedEntitlementsPlist) {
    return {
      touchIdConfigured: false,
      keychainAccessGroup: null,
      reason: 'missing-entitlement',
    };
  }

  const signedGroups = extractKeychainAccessGroupsFromPlist(signedEntitlementsPlist);
  const authorizedGroups = signedGroups.filter((group) =>
    isKeychainGroupAuthorizedByProfile(group, profileGroups),
  );
  const selectedGroup = selectPreferredKeychainAccessGroup(authorizedGroups, bundleId);
  if (!selectedGroup) {
    return {
      touchIdConfigured: false,
      keychainAccessGroup: null,
      reason: 'missing-entitlement',
    };
  }

  return {
    touchIdConfigured: true,
    keychainAccessGroup: selectedGroup,
    reason: 'configured',
  };
}

/**
 * Configures Electron's macOS Touch ID WebAuthn platform authenticator when
 * (and ONLY when) an authorized `keychain-access-groups` entitlement and
 * embedded provisioning profile are verified (or overridden via
 * `TILDE_WEBAUTHN_KEYCHAIN_GROUP` for testing).
 *
 * NOTE: `platformPasskeys: true` is intentionally NOT enabled here.
 * Apple's `ASAuthorizationController` (`platformPasskeys: true`) requires
 * per-domain `webcredentials:<domain>` Associated Domains entries in the app's
 * provisioning profile AND matching AASA files hosted on every relying party,
 * which is impossible for a general-purpose browser without Apple's restricted
 * `com.apple.developer.web-browser.public-key-credential` entitlement.
 */
export function configureMacTouchIdWebAuthn(
  options: ConfigureMacTouchIdWebAuthnOptions = {},
): WebAuthnCapabilityStatus {
  const log = options.log ?? defaultLog;
  const targetApp = options.app ?? null;
  const isPackaged =
    options.isPackaged !== undefined
      ? options.isPackaged
      : Boolean(targetApp?.isPackaged);

  const inspection = inspectMacWebAuthnCapability({
    ...options,
    isPackaged,
  });

  if (inspection.reason !== 'configured' || !inspection.keychainAccessGroup) {
    log(
      `Touch ID WebAuthn not enabled (reason=${inspection.reason}); ` +
        `non-hanging fallback guard active for unprovisioned ceremonies.`,
    );
    return {
      touchIdConfigured: false,
      keychainAccessGroup: null,
      reason: inspection.reason,
    };
  }

  if (!targetApp || typeof targetApp.configureWebAuthn !== 'function') {
    log('app.configureWebAuthn is unavailable in this Electron runtime.');
    return {
      touchIdConfigured: false,
      keychainAccessGroup: null,
      reason: 'unsupported-platform',
    };
  }

  const promptReason = options.promptReason?.trim() || DEFAULT_WEBAUTHN_PROMPT_REASON;
  try {
    // Intentionally configure ONLY `touchID` (never `platformPasskeys: true`).
    targetApp.configureWebAuthn({
      touchID: {
        keychainAccessGroup: inspection.keychainAccessGroup,
        promptReason,
      },
    });
    log(
      `Configured macOS Touch ID WebAuthn (keychainAccessGroup=${inspection.keychainAccessGroup}).`,
    );
    return {
      touchIdConfigured: true,
      keychainAccessGroup: inspection.keychainAccessGroup,
      reason: 'configured',
    };
  } catch (error) {
    log(`app.configureWebAuthn failed: ${String(error)}`);
    return {
      touchIdConfigured: false,
      keychainAccessGroup: null,
      reason: 'missing-entitlement',
    };
  }
}

let cachedRoamingKeyResult: { checkedAt: number; present: boolean } | null = null;

/**
 * Clears the short-lived roaming FIDO2 security key detection cache (mainly for tests).
 */
export function clearRoamingFido2DetectionCache(): void {
  cachedRoamingKeyResult = null;
}

/**
 * Checks whether a roaming FIDO2 / U2F USB HID security key (HID Usage Page
 * `0xF1D0` / `61904`) is currently attached on macOS.
 */
export function detectRoamingFido2SecurityKey(
  options: DetectRoamingFido2Options = {},
): boolean {
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin') return false;

  const now = options.now ?? Date.now;
  const currentTime = now();
  if (
    !options.bypassCache &&
    !options.execCommand &&
    cachedRoamingKeyResult &&
    currentTime - cachedRoamingKeyResult.checkedAt < ROAMING_KEY_CACHE_TTL_MS
  ) {
    return cachedRoamingKeyResult.present;
  }

  const execCommand =
    options.execCommand ??
    ((file: string, args: readonly string[]) =>
      execFileSync(file, [...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: 4 * 1024 * 1024,
        timeout: 1_500,
      }));

  let present = false;
  try {
    const output = execCommand('ioreg', [
      '-r',
      '-c',
      'IOHIDDevice',
      '-k',
      'PrimaryUsagePage',
    ]);
    present = new RegExp(`"PrimaryUsagePage"\\s*=\\s*${FIDO_HID_USAGE_PAGE}\\b`).test(
      output,
    );
  } catch {
    present = false;
  }

  if (!options.execCommand) {
    cachedRoamingKeyResult = { checkedAt: currentTime, present };
  }
  return present;
}

/**
 * Builds an idempotent main-world JS guard script that prevents WebAuthn
 * ceremonies from hanging indefinitely in unprovisioned builds (where Touch ID
 * is not configured and Electron has no native Chromium modal dialog).
 *
 * Key invariants:
 * - Only intended to be injected when `capabilityStatus.touchIdConfigured === false`.
 * - Preserves `PublicKeyCredential` feature detection.
 * - Fixes Chromium 156's false-positive `isConditionalMediationAvailable() -> true`
 *   and `getClientCapabilities()` platform-passkey flags when no platform
 *   authenticator is configured.
 * - Patches `CredentialsContainer.prototype.get` / `create` (NOT own properties
 *   on `navigator.credentials`), so password manager extensions (1Password,
 *   Bitwarden, etc.) that wrap `navigator.credentials` execute first and remain
 *   completely unaffected.
 * - Immediately rejects platform-only / conditional ceremonies with standard
 *   `NotAllowedError`.
 * - For general/cross-platform ceremonies: rejects immediately when no roaming
 *   FIDO2 USB security key is attached (`roamingTimeoutMs === 0`), or bounds
 *   discovery with an `AbortController` (`AbortSignal.any`) so a connected
 *   YubiKey can complete while never hanging indefinitely or leaving Chromium's
 *   `FidoRequestHandlerBase` stuck in `OperationError`.
 */
export function buildUnprovisionedWebAuthnGuardScript(
  options: UnprovisionedWebAuthnGuardOptions = {},
): string {
  const roamingPresent = Boolean(options.roamingSecurityKeyPresent);
  const rawTimeout =
    options.roamingTimeoutMs !== undefined
      ? options.roamingTimeoutMs
      : roamingPresent
        ? DEFAULT_ROAMING_FALLBACK_TIMEOUT_MS
        : 0;
  const effectiveTimeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.floor(rawTimeout) : 0;
  const reason = options.reason ?? 'missing-provisioning-profile';

  return `(() => {
  try {
    const GUARD_SYM = Symbol.for('__tilde_webauthn_guard_v1__');
    const CONFIG_SYM = Symbol.for('__tilde_webauthn_guard_config_v1__');
    const nextConfig = {
      timeoutMs: ${effectiveTimeoutMs},
      roamingSecurityKeyPresent: ${roamingPresent ? 'true' : 'false'},
      reason: ${JSON.stringify(reason)},
    };
    const proto = typeof CredentialsContainer === 'function' ? CredentialsContainer.prototype : null;
    if (!proto) return;

    Object.defineProperty(proto, CONFIG_SYM, {
      value: nextConfig,
      configurable: true,
      writable: true,
      enumerable: false,
    });

    if (proto[GUARD_SYM]) return;
    Object.defineProperty(proto, GUARD_SYM, {
      value: true,
      configurable: false,
      writable: false,
      enumerable: false,
    });

    const makeNotAllowedError = (message) =>
      new DOMException(message, 'NotAllowedError');

    const isPlatformOnlyGet = (pk) => {
      if (!pk || typeof pk !== 'object') return false;
      const allow = pk.allowCredentials;
      if (Array.isArray(allow) && allow.length > 0) {
        return allow.every(
          (entry) =>
            entry &&
            Array.isArray(entry.transports) &&
            entry.transports.length > 0 &&
            entry.transports.every((transport) => transport === 'internal'),
        );
      }
      return false;
    };

    const isPlatformOnlyCreate = (pk) =>
      Boolean(
        pk &&
          typeof pk === 'object' &&
          pk.authenticatorSelection &&
          pk.authenticatorSelection.authenticatorAttachment === 'platform',
      );

    if (typeof PublicKeyCredential === 'function') {
      if (typeof PublicKeyCredential.isConditionalMediationAvailable === 'function') {
        PublicKeyCredential.isConditionalMediationAvailable = () => Promise.resolve(false);
      }
      if (typeof PublicKeyCredential.getClientCapabilities === 'function') {
        const origCaps = PublicKeyCredential.getClientCapabilities.bind(PublicKeyCredential);
        PublicKeyCredential.getClientCapabilities = () =>
          origCaps().then((caps) => {
            if (!caps || typeof caps !== 'object') return caps;
            return Object.assign({}, caps, {
              conditionalCreate: false,
              conditionalGet: false,
              passkeyPlatformAuthenticator: false,
              userVerifyingPlatformAuthenticator: false,
            });
          });
      }
    }

    const wrapMethod = (origFn, kind) => {
      if (typeof origFn !== 'function') return origFn;
      return function tildeUnprovisionedWebAuthnGuard(options) {
        if (!options || typeof options !== 'object' || !options.publicKey) {
          return origFn.call(this, options);
        }

        const cfg = proto[CONFIG_SYM] || nextConfig;
        if (options.mediation === 'conditional') {
          return Promise.reject(
            makeNotAllowedError(
              'Conditional passkey sign-in is unavailable because Touch ID WebAuthn is not configured in this build.',
            ),
          );
        }

        const platformOnly =
          kind === 'get'
            ? isPlatformOnlyGet(options.publicKey)
            : isPlatformOnlyCreate(options.publicKey);
        if (platformOnly) {
          return Promise.reject(
            makeNotAllowedError(
              'Platform Touch ID authenticator is not available in this build.',
            ),
          );
        }

        if (!cfg.timeoutMs || cfg.timeoutMs <= 0) {
          return Promise.reject(
            makeNotAllowedError(
              'No WebAuthn passkey authenticator is available in this build. Use another sign-in method or connect a USB security key.',
            ),
          );
        }

        const ctrl = new AbortController();
        const callerSignal = options.signal;
        let combinedSignal = ctrl.signal;
        let detachCallerAbort = null;
        if (callerSignal) {
          if (callerSignal.aborted) {
            return origFn.call(this, options);
          }
          if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
            combinedSignal = AbortSignal.any([callerSignal, ctrl.signal]);
          } else {
            const onCallerAbort = () => ctrl.abort(callerSignal.reason);
            callerSignal.addEventListener('abort', onCallerAbort, { once: true });
            detachCallerAbort = () => callerSignal.removeEventListener('abort', onCallerAbort);
          }
        }

        const forwarded = Object.assign({}, options, { signal: combinedSignal });
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          ctrl.abort();
        }, cfg.timeoutMs);

        const cleanup = () => {
          clearTimeout(timer);
          if (detachCallerAbort) detachCallerAbort();
        };

        return origFn.call(this, forwarded).then(
          (result) => {
            cleanup();
            return result;
          },
          (error) => {
            cleanup();
            if (timedOut && !(callerSignal && callerSignal.aborted)) {
              throw makeNotAllowedError(
                'WebAuthn security key request timed out with no authenticator response.',
              );
            }
            throw error;
          },
        );
      };
    };

    proto.get = wrapMethod(proto.get, 'get');
    proto.create = wrapMethod(proto.create, 'create');
  } catch {
    // Never break page execution if prototype is frozen or unavailable.
  }
})();`;
}

/**
 * Encodes a WebAuthn credential ID or userHandle into the URL-safe base64 string
 * (without padding) expected by Electron's `select-webauthn-account` callback.
 */
export function normalizeWebAuthnIdentifier(
  value: string | Uint8Array | ArrayBuffer | null | undefined,
): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed || null;
  }
  if (value instanceof Uint8Array) {
    if (value.byteLength === 0) return null;
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString(
      'base64url',
    );
  }
  if (value instanceof ArrayBuffer) {
    if (value.byteLength === 0) return null;
    return Buffer.from(new Uint8Array(value)).toString('base64url');
  }
  return null;
}

/**
 * Normalizes and deduplicates Electron's `SelectWebauthnAccountDetails.accounts`
 * into serializable `WebAuthnAccountOption[]` snapshots for the top-layer picker.
 */
export function formatWebAuthnAccounts(
  rawAccounts: readonly WebAuthnRawAccount[] | null | undefined,
): WebAuthnAccountOption[] {
  if (!Array.isArray(rawAccounts) || rawAccounts.length === 0) return [];

  const seen = new Set<string>();
  const formatted: WebAuthnAccountOption[] = [];

  for (const account of rawAccounts) {
    if (!account || typeof account !== 'object') continue;
    const credentialId = normalizeWebAuthnIdentifier(account.credentialId);
    if (!credentialId || seen.has(credentialId)) continue;
    seen.add(credentialId);

    const rawName = typeof account.name === 'string' ? account.name.trim() : '';
    const rawDisplayName =
      typeof account.displayName === 'string' ? account.displayName.trim() : '';
    const userHandle = normalizeWebAuthnIdentifier(account.userHandle) ?? undefined;

    const name = rawName || rawDisplayName || `Passkey (${credentialId.slice(0, 8)})`;
    const option: WebAuthnAccountOption = {
      credentialId,
      name,
      ...(rawDisplayName ? { displayName: rawDisplayName } : {}),
      ...(userHandle ? { userHandle } : {}),
    };
    formatted.push(option);
  }

  return formatted;
}

function isShellPartitionSession(
  targetSession: WebAuthnSessionLike,
  explicitPartition?: string,
): boolean {
  const partition = explicitPartition ?? targetSession.partition;
  if (partition === SHELL_SESSION_PARTITION) return true;
  if (partition === `persist:${SHELL_SESSION_PARTITION}`) return true;

  try {
    const storagePath = targetSession.getStoragePath?.();
    if (typeof storagePath === 'string' && storagePath.length > 0) {
      const normalized = storagePath.replace(/\\/g, '/').toLowerCase();
      if (
        normalized.endsWith(`/partitions/${SHELL_SESSION_PARTITION}`) ||
        normalized.includes(`/partitions/${SHELL_SESSION_PARTITION}/`)
      ) {
        return true;
      }
    }
  } catch {
    // ignore storage path query failures on mock sessions
  }

  return false;
}

function isHttpOrHttpsUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  return rawUrl.startsWith('https://') || rawUrl.startsWith('http://');
}

function cloneAccountPromptSnapshot(
  snapshot: WebAuthnAccountPromptSnapshot,
): WebAuthnAccountPromptSnapshot {
  return {
    requestId: snapshot.requestId,
    paneId: snapshot.paneId,
    relyingPartyId: snapshot.relyingPartyId,
    accounts: snapshot.accounts.map((account) => ({ ...account })),
  };
}

/**
 * Coordinates per-profile Electron `select-webauthn-account` account pickers
 * and unprovisioned non-hanging fallback guards across windows and panes.
 */
export class WebAuthnManager {
  private capabilityStatus: WebAuthnCapabilityStatus;
  private readonly accountSelectionTimeoutMs: number;
  private readonly roamingFallbackTimeoutMs: number;
  private readonly detectRoamingSecurityKey: () => boolean;
  private readonly shouldSkipGuardUrl: (url: string) => boolean;
  private readonly log: (message: string) => void;

  private readonly pending = new Map<string, PendingAccountRequest>();
  private readonly subscribers = new Set<WebAuthnPromptsChangeListener>();
  private readonly attachedSessions = new Map<WebAuthnSessionLike, () => void>();
  private readonly attachedWebContents = new Map<WebAuthnWebContentsLike, () => void>();
  private seq = 0;
  private disposed = false;

  constructor(options: WebAuthnManagerOptions = {}) {
    this.capabilityStatus = options.capabilityStatus ?? {
      touchIdConfigured: false,
      keychainAccessGroup: null,
      reason: process.platform === 'darwin' ? 'not-packaged' : 'unsupported-platform',
    };
    this.accountSelectionTimeoutMs =
      options.accountSelectionTimeoutMs ?? DEFAULT_WEBAUTHN_ACCOUNT_TIMEOUT_MS;
    this.roamingFallbackTimeoutMs =
      options.roamingFallbackTimeoutMs ?? DEFAULT_ROAMING_FALLBACK_TIMEOUT_MS;
    this.detectRoamingSecurityKey =
      options.detectRoamingSecurityKey ?? (() => detectRoamingFido2SecurityKey());
    this.shouldSkipGuardUrl = options.shouldSkipGuardUrl ?? isGoogleAuthHost;
    this.log = options.log ?? defaultLog;
  }

  getCapabilityStatus(): WebAuthnCapabilityStatus {
    return { ...this.capabilityStatus };
  }

  setCapabilityStatus(status: WebAuthnCapabilityStatus): void {
    this.capabilityStatus = { ...status };
  }

  /**
   * Attaches a `select-webauthn-account` listener to a profile browsing session.
   * Strictly rejects `SHELL_SESSION_PARTITION` so sandboxed shell chrome views
   * never receive WebAuthn account callbacks.
   */
  attachToSession(
    targetSession: Session | WebAuthnSessionLike,
    options: AttachWebAuthnSessionOptions,
  ): () => void {
    if (this.disposed) {
      throw new Error('Cannot attach WebAuthnManager after dispose()');
    }
    const sessionObj = targetSession as WebAuthnSessionLike;
    if (isShellPartitionSession(sessionObj, options.partition)) {
      throw new Error(
        `Refusing to attach WebAuthnManager to isolated shell partition "${SHELL_SESSION_PARTITION}".`,
      );
    }

    const existingDetach = this.attachedSessions.get(sessionObj);
    if (existingDetach) {
      existingDetach();
    }

    const listener: WebAuthnSelectAccountListener = (
      _event,
      details,
      callback,
    ) => {
      this.handleSelectWebAuthnAccount(details, callback, options.resolveTarget);
    };

    sessionObj.on('select-webauthn-account', listener);

    let detached = false;
    const detach = () => {
      if (detached) return;
      detached = true;
      this.attachedSessions.delete(sessionObj);
      try {
        if (typeof sessionObj.removeListener === 'function') {
          sessionObj.removeListener('select-webauthn-account', listener);
        } else if (typeof sessionObj.off === 'function') {
          sessionObj.off('select-webauthn-account', listener);
        }
      } catch {
        // ignore destroyed session
      }
    };

    this.attachedSessions.set(sessionObj, detach);
    return detach;
  }

  /**
   * Returns the main-world non-hanging fallback guard script when Touch ID is
   * NOT configured, or `null` when Touch ID IS configured (zero interference
   * with real Touch ID passkeys).
   */
  getUnprovisionedGuardScript(options: {
    readonly roamingSecurityKeyPresent?: boolean;
    readonly roamingTimeoutMs?: number;
  } = {}): string | null {
    if (this.capabilityStatus.touchIdConfigured) {
      return null;
    }
    const roamingSecurityKeyPresent =
      options.roamingSecurityKeyPresent !== undefined
        ? options.roamingSecurityKeyPresent
        : this.detectRoamingSecurityKey();
    const roamingTimeoutMs =
      options.roamingTimeoutMs !== undefined
        ? options.roamingTimeoutMs
        : roamingSecurityKeyPresent
          ? this.roamingFallbackTimeoutMs
          : 0;
    return buildUnprovisionedWebAuthnGuardScript({
      roamingSecurityKeyPresent,
      roamingTimeoutMs,
      reason: this.capabilityStatus.reason,
    });
  }

  /**
   * Attaches the unprovisioned non-hanging WebAuthn fallback guard to a live
   * web pane `WebContents`. Returns a no-op detach function when Touch ID is
   * configured.
   */
  attachToWebContents(
    webContents: WebContents | WebAuthnWebContentsLike,
  ): () => void {
    if (this.disposed || this.capabilityStatus.touchIdConfigured) {
      return () => {};
    }

    const wc = webContents as WebAuthnWebContentsLike;
    const existingDetach = this.attachedWebContents.get(wc);
    if (existingDetach) {
      existingDetach();
    }

    const shouldSkipUrl = (url: string | undefined): boolean => {
      if (url === undefined) return false;
      if (!isHttpOrHttpsUrl(url)) return true;
      return this.shouldSkipGuardUrl(url);
    };

    const injectGuard = (navigatedUrl?: string) => {
      if (this.disposed || this.capabilityStatus.touchIdConfigured) return;
      try {
        if (wc.isDestroyed?.()) return;
        const currentUrl = wc.getURL?.();
        const effectiveUrl =
          typeof navigatedUrl === 'string' && navigatedUrl.length > 0
            ? navigatedUrl
            : currentUrl;
        if (shouldSkipUrl(effectiveUrl)) return;
        if (currentUrl !== effectiveUrl && shouldSkipUrl(currentUrl)) return;
        const script = this.getUnprovisionedGuardScript();
        if (!script) return;
        void wc.executeJavaScript(script, false).catch(() => {
          // Ignore navigation/destruction races.
        });
      } catch {
        // Ignore destroyed WebContents races.
      }
    };

    const onDomReady = () => injectGuard();
    const onDidCommitNavigation = (_event?: unknown, url?: unknown) => {
      injectGuard(typeof url === 'string' ? url : undefined);
    };
    const onDestroyed = () => detach();

    let detached = false;
    const detach = () => {
      if (detached) return;
      detached = true;
      this.attachedWebContents.delete(wc);
      const remove = (event: string, fn: (...args: unknown[]) => void) => {
        try {
          if (typeof wc.removeListener === 'function') {
            wc.removeListener(event, fn);
          } else if (typeof wc.off === 'function') {
            wc.off(event, fn);
          }
        } catch {
          // ignore
        }
      };
      remove('dom-ready', onDomReady);
      remove('did-commit-navigation', onDidCommitNavigation);
      remove('destroyed', onDestroyed);
    };

    wc.on?.('did-commit-navigation', onDidCommitNavigation);
    wc.on?.('dom-ready', onDomReady);
    wc.on?.('destroyed', onDestroyed);
    this.attachedWebContents.set(wc, detach);

    // Inject immediately if already loaded on an HTTP(S) page.
    const initialUrl = wc.getURL?.();
    if (isHttpOrHttpsUrl(initialUrl) && !this.shouldSkipGuardUrl(initialUrl!)) {
      injectGuard(initialUrl);
    }

    return detach;
  }

  onPromptsChange(listener: WebAuthnPromptsChangeListener): () => void {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }

  getPendingPrompts(filter?: {
    readonly windowId?: number | null;
    readonly paneId?: string | null;
  }): WebAuthnAccountPromptSnapshot[] {
    const results: WebAuthnAccountPromptSnapshot[] = [];
    for (const entry of this.pending.values()) {
      if (filter?.windowId !== undefined && entry.windowId !== filter.windowId) {
        continue;
      }
      if (filter?.paneId !== undefined && entry.snapshot.paneId !== filter.paneId) {
        continue;
      }
      results.push(cloneAccountPromptSnapshot(entry.snapshot));
    }
    return results;
  }

  getPendingPrompt(filter?: {
    readonly windowId?: number | null;
    readonly paneId?: string | null;
  }): WebAuthnAccountPromptSnapshot | null {
    const prompts = this.getPendingPrompts(filter);
    return prompts[0] ?? null;
  }

  /**
   * Settles a pending `select-webauthn-account` request with the selected
   * `credentialId` or `null` (cancel). Strictly enforces exactly-once callback
   * invocation.
   */
  respondAccountSelection(requestId: string, credentialId: string | null): boolean {
    const entry = this.pending.get(requestId);
    if (!entry || entry.settled) {
      return false;
    }

    if (credentialId !== null && !entry.allowedCredentialIds.has(credentialId)) {
      this.log(
        `Rejected unknown WebAuthn credentialId for request ${requestId}; cancelling ceremony.`,
      );
      this.settlePendingEntry(entry, null);
      return false;
    }

    return this.settlePendingEntry(entry, credentialId);
  }

  cancelRequest(requestId: string): boolean {
    const entry = this.pending.get(requestId);
    if (!entry || entry.settled) return false;
    return this.settlePendingEntry(entry, null);
  }

  cancelForPane(paneId: string): number {
    let cancelled = 0;
    for (const entry of [...this.pending.values()]) {
      if (entry.snapshot.paneId === paneId && !entry.settled) {
        if (this.settlePendingEntry(entry, null, false)) {
          cancelled += 1;
        }
      }
    }
    if (cancelled > 0) {
      this.emitPromptsChange();
    }
    return cancelled;
  }

  cancelForWindow(windowId: number): number {
    let cancelled = 0;
    for (const entry of [...this.pending.values()]) {
      if (entry.windowId === windowId && !entry.settled) {
        if (this.settlePendingEntry(entry, null, false)) {
          cancelled += 1;
        }
      }
    }
    if (cancelled > 0) {
      this.emitPromptsChange();
    }
    return cancelled;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    for (const detach of [...this.attachedSessions.values()]) {
      detach();
    }
    this.attachedSessions.clear();

    for (const detach of [...this.attachedWebContents.values()]) {
      detach();
    }
    this.attachedWebContents.clear();

    let cancelledAny = false;
    for (const entry of [...this.pending.values()]) {
      if (!entry.settled) {
        if (this.settlePendingEntry(entry, null, false)) {
          cancelledAny = true;
        }
      }
    }
    if (cancelledAny) {
      this.emitPromptsChange();
    }
    this.subscribers.clear();
  }

  private handleSelectWebAuthnAccount(
    details: WebAuthnSelectAccountDetailsLike,
    callback: WebAuthnSelectAccountCallback,
    resolveTarget: ResolveWebAuthnFrameTargetFn,
  ): void {
    let callbackHandled = false;
    const invokeOnce = (credentialId?: string | null) => {
      if (callbackHandled) return;
      callbackHandled = true;
      try {
        callback(credentialId ?? null);
      } catch (error) {
        this.log(`select-webauthn-account callback threw: ${String(error)}`);
      }
    };

    try {
      if (this.disposed) {
        invokeOnce(null);
        return;
      }

      const relyingPartyId =
        typeof details?.relyingPartyId === 'string' && details.relyingPartyId.trim()
          ? details.relyingPartyId.trim()
          : 'unknown';
      const accounts = formatWebAuthnAccounts(details?.accounts);
      if (accounts.length === 0) {
        invokeOnce(null);
        return;
      }

      let resolvedTarget: WebAuthnResolvedTarget | null | undefined = null;
      try {
        resolvedTarget = resolveTarget(details?.frame ?? null);
      } catch (error) {
        this.log(`resolveTarget failed for select-webauthn-account: ${String(error)}`);
        resolvedTarget = null;
      }

      if (resolvedTarget?.reject) {
        invokeOnce(null);
        return;
      }

      const requestId = `webauthn-${++this.seq}`;
      const snapshot: WebAuthnAccountPromptSnapshot = {
        requestId,
        paneId: resolvedTarget?.paneId ?? null,
        relyingPartyId,
        accounts,
      };
      const entry: PendingAccountRequest = {
        snapshot,
        windowId: resolvedTarget?.windowId ?? null,
        allowedCredentialIds: new Set(accounts.map((a) => a.credentialId)),
        callback: invokeOnce,
        settled: false,
        timer: null,
      };

      if (this.accountSelectionTimeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (!entry.settled) {
            this.log(
              `WebAuthn account selection ${requestId} timed out after ${this.accountSelectionTimeoutMs}ms; cancelling.`,
            );
            this.settlePendingEntry(entry, null);
          }
        }, this.accountSelectionTimeoutMs);
        entry.timer.unref?.();
      }

      this.pending.set(requestId, entry);
      this.emitPromptsChange();
    } catch (error) {
      this.log(`Unexpected error handling select-webauthn-account: ${String(error)}`);
      invokeOnce(null);
    }
  }

  private settlePendingEntry(
    entry: PendingAccountRequest,
    credentialId: string | null,
    emitChange = true,
  ): boolean {
    if (entry.settled) return false;
    entry.settled = true;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    this.pending.delete(entry.snapshot.requestId);

    try {
      entry.callback(credentialId);
    } finally {
      if (emitChange) {
        this.emitPromptsChange();
      }
    }
    return true;
  }

  private emitPromptsChange(): void {
    const prompts = this.getPendingPrompts();
    for (const listener of [...this.subscribers]) {
      try {
        listener(prompts);
      } catch (error) {
        this.log(`WebAuthn prompt listener threw: ${String(error)}`);
      }
    }
  }
}

export function createWebAuthnManager(
  options: WebAuthnManagerOptions = {},
): WebAuthnManager {
  return new WebAuthnManager(options);
}

// Compile-time structural compatibility assertions against Electron's real types
// (zero runtime Electron imports).
type _AssertAppAssignable = App extends WebAuthnAppLike ? true : never;
type _AssertSessionAssignable = Session extends WebAuthnSessionLike ? true : never;
type _AssertWebContentsAssignable = WebContents extends WebAuthnWebContentsLike
  ? true
  : never;
type _AssertFrameAssignable = WebFrameMain extends WebAuthnFrameLike ? true : never;
const _webAuthnTypeCheckPassed: _AssertAppAssignable &
  _AssertSessionAssignable &
  _AssertWebContentsAssignable &
  _AssertFrameAssignable = true;
void _webAuthnTypeCheckPassed;
