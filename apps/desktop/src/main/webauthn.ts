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
  WebAuthnHybridPromptSnapshot,
  WebAuthnHybridStage,
  WebAuthnMethodChoice,
  WebAuthnOperationKind,
} from '../shared/contract';
import { isGoogleAuthHost } from './browser-identity';
import { SHELL_SESSION_PARTITION } from './extensions/extension-manager';
import {
  createHybridWebAuthnSession,
  DEFAULT_HYBRID_TIMEOUT_MS,
  HybridWebAuthnError,
  type HybridGetAssertionOptions,
  type HybridGetAssertionResult,
  type HybridMakeCredentialOptions,
  type HybridMakeCredentialResult,
  type HybridSessionStateEvent,
  type HybridWebAuthnResult,
  type HybridWebAuthnSessionOptions,
} from './webauthn-hybrid';
import {
  buildWebAuthnAssertionPayload,
  buildWebAuthnRegistrationPayload,
  createMacOsPasskeyNativeAdapter,
  normalizeMacOsPasskeyError,
  type MacOsPasskeyAttachment,
  type MacOsPasskeyAttestationConveyance,
  type MacOsPasskeyAuthorizationState,
  type MacOsPasskeyCapability,
  type MacOsPasskeyNativeAdapter,
  type MacOsPasskeyUserVerification,
  type WebAuthnNativeAssertionPayload,
  type WebAuthnNativeRegistrationPayload,
} from './webauthn-macos-native';

const GOOGLE_PASSKEY_CHALLENGE_PATH_RE =
  /\/(?:(?:v\d+\/)?signin\/(?:v\d+\/)?)?challenge\/(?:pk|sk)(?:\/|$)/i;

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

export type WebAuthnHybridPromptsChangeListener = (
  prompts: WebAuthnHybridPromptSnapshot[],
) => void;

export interface HybridSessionLike {
  readonly qrUri: string;
  run(): Promise<HybridWebAuthnResult>;
  cancel(reason?: string): void;
}

export type HybridSessionFactory = (
  options: HybridWebAuthnSessionOptions,
) => HybridSessionLike;

export interface WebAuthnRendererCapabilitySnapshot {
  readonly touchIdConfigured: boolean;
  readonly hybridSupported: boolean;
  readonly reason: WebAuthnCapabilityStatus['reason'];
  readonly accountPromptCancelledSeq: number;
  readonly nativeAddonLoaded?: boolean;
  readonly icloudKeychainEntitled?: boolean;
  readonly icloudKeychainAuthorizationState?: MacOsPasskeyAuthorizationState;
}

export type ResolveNativeWindowHandleFn = (
  windowId: number | null,
) => Buffer | Uint8Array | null | undefined;

export interface NativePlatformCeremonyContext {
  readonly windowId: number | null;
  readonly paneId: string | null;
  readonly senderWebContentsId?: number | null;
  readonly senderUrl?: string | null;
  readonly nativeWindowHandle?: Buffer | Uint8Array | null;
}

export type NativePlatformErrorCode =
  | 'cancelled'
  | 'no-credentials'
  | 'excluded'
  | 'denied'
  | 'unsupported'
  | 'failed';

export type NativePlatformGetOutcome =
  | {
      readonly ok: true;
      readonly operation: 'get';
      readonly credential: WebAuthnNativeAssertionPayload;
      readonly rawId: string;
      readonly clientDataJSON: string;
      readonly authenticatorData: string;
      readonly signature: string;
      readonly userHandle: string | null;
      readonly attachment: MacOsPasskeyAttachment;
    }
  | {
      readonly ok: false;
      readonly code: NativePlatformErrorCode;
      readonly errorName: string;
      readonly errorMessage: string;
      readonly fallbackToHybrid?: boolean;
    };

export type NativePlatformCreateOutcome =
  | {
      readonly ok: true;
      readonly operation: 'create';
      readonly credential: WebAuthnNativeRegistrationPayload;
      readonly rawId: string;
      readonly clientDataJSON: string;
      readonly authenticatorData: string;
      readonly attestationObject: string;
      readonly publicKeyDer: string | null;
      readonly publicKeyAlgorithm: number | null;
      readonly transports: readonly string[];
      readonly attachment: MacOsPasskeyAttachment;
    }
  | {
      readonly ok: false;
      readonly code: NativePlatformErrorCode;
      readonly errorName: string;
      readonly errorMessage: string;
      readonly fallbackToHybrid?: boolean;
    };

export interface StartHybridCeremonyParams {
  readonly clientRequestId?: string;
  readonly windowId: number | null;
  readonly paneId: string | null;
  readonly senderWebContentsId?: number | null;
  readonly operation: WebAuthnOperationKind;
  readonly allowMethodChoice?: boolean;
  readonly touchIdAllowed?: boolean;
  readonly origin: string;
  readonly crossOrigin?: boolean;
  readonly topOrigin?: string;
  readonly timeoutMs?: number;
  readonly request: HybridMakeCredentialOptions | HybridGetAssertionOptions;
}

export type StartHybridCeremonyOutcome =
  | { readonly ok: true; readonly delegateToNativeTouchId: true }
  | {
      readonly ok: true;
      readonly delegateToNativeTouchId?: false;
      readonly operation: 'get';
      readonly credential: HybridGetAssertionResult;
    }
  | {
      readonly ok: true;
      readonly delegateToNativeTouchId?: false;
      readonly operation: 'create';
      readonly credential: HybridMakeCredentialResult;
    }
  | {
      readonly ok: false;
      readonly errorName: string;
      readonly errorMessage: string;
      readonly errorCode?: string;
    };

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
  readonly hybridTimeoutMs?: number;
  readonly scannerBinaryPath?: string;
  readonly hybridSessionFactory?: HybridSessionFactory;
  readonly nativePasskeyAdapter?: MacOsPasskeyNativeAdapter;
  readonly resolveNativeWindowHandle?: ResolveNativeWindowHandleFn;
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

interface PendingHybridRequest {
  snapshot: WebAuthnHybridPromptSnapshot;
  readonly windowId: number | null;
  readonly senderWebContentsId: number | null;
  readonly clientRequestId: string | null;
  readonly params: StartHybridCeremonyParams;
  activeSession: HybridSessionLike | null;
  settled: boolean;
  readonly resolve: (outcome: StartHybridCeremonyOutcome) => void;
  lastError: {
    readonly errorName: string;
    readonly errorMessage: string;
    readonly errorCode?: string;
  } | null;
  timer: ReturnType<typeof setTimeout> | null;
}

interface PendingNativePlatformRequest {
  readonly requestId: string;
  readonly clientRequestId: string | null;
  readonly windowId: number | null;
  readonly paneId: string | null;
  readonly senderWebContentsId: number | null;
  readonly operation: WebAuthnOperationKind;
  cancelled: boolean;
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
    const cfg = {
      timeoutMs: ${effectiveTimeoutMs},
      roamingSecurityKeyPresent: ${roamingPresent ? 'true' : 'false'},
      reason: ${JSON.stringify(reason)},
    };
    const proto = typeof CredentialsContainer === 'function' ? CredentialsContainer.prototype : null;
    if (!proto) return;
    if (typeof proto.get === 'function' && proto.get.name === 'tildeUnprovisionedWebAuthnGuard') {
      return;
    }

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

/**
 * True when a pathname on a Google auth host (`accounts.google.*`) represents
 * an actual passkey / security-key challenge step (post-BotGuard).
 */
export function isGooglePasskeyChallengePath(pathname: string | null | undefined): boolean {
  if (typeof pathname !== 'string' || !pathname) return false;
  return GOOGLE_PASSKEY_CHALLENGE_PATH_RE.test(pathname);
}

/**
 * True when `rawUrl` targets a Google auth host specifically on a passkey or
 * security-key challenge path (never true on identifier/password pages).
 */
export function isGooglePasskeyChallengeUrl(rawUrl: string | null | undefined): boolean {
  if (typeof rawUrl !== 'string' || !isGoogleAuthHost(rawUrl)) return false;
  try {
    const parsed = new URL(rawUrl);
    return isGooglePasskeyChallengePath(parsed.pathname);
  } catch {
    return false;
  }
}

/**
 * True when `origin` is a secure WebAuthn origin (`https:` or loopback
 * `http://localhost` / `http://127.0.0.1` for local development & E2E).
 */
export function isAllowedWebAuthnOrigin(origin: string | null | undefined): boolean {
  if (typeof origin !== 'string' || !origin.trim()) return false;
  try {
    const parsed = new URL(origin);
    if (parsed.origin !== origin) return false;
    const host = parsed.hostname.toLowerCase();
    if (!host) return false;
    if (parsed.protocol === 'https:') return true;
    if (parsed.protocol === 'http:' && (host === 'localhost' || host === '127.0.0.1')) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function isIpLiteralHost(hostname: string): boolean {
  return /^(\d{1,3}\.){3}\d{1,3}$/.test(hostname) || hostname.includes(':');
}

/**
 * Validates a WebAuthn Relying Party ID (`rpId`) against an origin's hostname
 * per W3C WebAuthn §5.4.2 (exact match or registrable domain suffix match).
 */
export function isValidRpIdForOrigin(rpId: string, origin: string): boolean {
  if (typeof rpId !== 'string') return false;
  const cleanRpId = rpId.trim().toLowerCase();
  if (
    !cleanRpId ||
    cleanRpId.length > 253 ||
    /[\s:/\\]/.test(cleanRpId) ||
    cleanRpId.startsWith('.') ||
    cleanRpId.endsWith('.') ||
    cleanRpId.includes('..')
  ) {
    return false;
  }
  if (!isAllowedWebAuthnOrigin(origin)) return false;
  try {
    const host = new URL(origin).hostname.toLowerCase();
    if (host === cleanRpId) return true;
    if (isIpLiteralHost(host) || isIpLiteralHost(cleanRpId)) return false;
    return host.endsWith(`.${cleanRpId}`);
  } catch {
    return false;
  }
}

export function validateHybridOriginAndRpId(
  origin: string,
  rpId: string,
  senderUrl?: string | null,
):
  | { readonly ok: true; readonly origin: string; readonly rpId: string }
  | { readonly ok: false; readonly errorName: string; readonly errorMessage: string } {
  const cleanOrigin = typeof origin === 'string' ? origin.trim() : '';
  if (!isAllowedWebAuthnOrigin(cleanOrigin)) {
    return {
      ok: false,
      errorName: 'SecurityError',
      errorMessage: 'WebAuthn hybrid passkeys require an HTTPS or localhost origin.',
    };
  }
  if (senderUrl && isHttpOrHttpsUrl(senderUrl)) {
    try {
      const actualOrigin = new URL(senderUrl).origin;
      if (actualOrigin !== cleanOrigin) {
        return {
          ok: false,
          errorName: 'SecurityError',
          errorMessage: 'WebAuthn request origin does not match sender frame origin.',
        };
      }
    } catch {
      return {
        ok: false,
        errorName: 'SecurityError',
        errorMessage: 'Invalid sender frame URL for WebAuthn request.',
      };
    }
  }
  const cleanRpId =
    typeof rpId === 'string' && rpId.trim()
      ? rpId.trim().toLowerCase()
      : new URL(cleanOrigin).hostname.toLowerCase();
  if (!isValidRpIdForOrigin(cleanRpId, cleanOrigin)) {
    return {
      ok: false,
      errorName: 'SecurityError',
      errorMessage: `The relying party ID "${cleanRpId}" is not valid for origin "${cleanOrigin}".`,
    };
  }
  return { ok: true, origin: cleanOrigin, rpId: cleanRpId };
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

function cloneHybridPromptSnapshot(
  snapshot: WebAuthnHybridPromptSnapshot,
): WebAuthnHybridPromptSnapshot {
  return {
    requestId: snapshot.requestId,
    paneId: snapshot.paneId,
    operation: snapshot.operation,
    relyingPartyId: snapshot.relyingPartyId,
    origin: snapshot.origin,
    stage: snapshot.stage,
    qrUri: snapshot.qrUri,
    touchIdAvailable: snapshot.touchIdAvailable,
    ...(snapshot.userDisplayName !== undefined ? { userDisplayName: snapshot.userDisplayName } : {}),
    ...(snapshot.errorMessage !== undefined ? { errorMessage: snapshot.errorMessage } : {}),
    ...(snapshot.canRetry !== undefined ? { canRetry: snapshot.canRetry } : {}),
  };
}

function decodeNativeBinaryInput(value: unknown): Buffer | null {
  if (Buffer.isBuffer(value)) {
    return value.length > 0 ? value : null;
  }
  if (value instanceof Uint8Array) {
    const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    return buf.length > 0 ? buf : null;
  }
  if (value instanceof ArrayBuffer) {
    const buf = Buffer.from(new Uint8Array(value));
    return buf.length > 0 ? buf : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const normalized = trimmed.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    if (!normalized) return null;
    try {
      const buf = Buffer.from(normalized, 'base64url');
      return buf.length > 0 ? buf : null;
    } catch {
      return null;
    }
  }
  return null;
}

function extractNativeCredentialIds(
  pk: Record<string, unknown>,
  descriptorListKey: 'allowCredentials' | 'excludeCredentials',
  rawIdsKey: 'allowCredentialIds' | 'excludeCredentialIds',
): Buffer[] | undefined {
  const out: Buffer[] = [];
  const descriptors = pk[descriptorListKey];
  if (Array.isArray(descriptors)) {
    for (const item of descriptors) {
      if (!item || typeof item !== 'object') continue;
      const buf = decodeNativeBinaryInput((item as Record<string, unknown>).id);
      if (buf) out.push(buf);
    }
  } else if (Array.isArray(pk[rawIdsKey])) {
    for (const item of pk[rawIdsKey] as unknown[]) {
      const buf = decodeNativeBinaryInput(item);
      if (buf) out.push(buf);
    }
  }
  return out.length > 0 ? out : undefined;
}

function normalizeNativeWindowHandle(
  raw: Buffer | Uint8Array | null | undefined,
): Buffer | null {
  if (!raw) return null;
  if (Buffer.isBuffer(raw)) {
    return raw.length > 0 ? raw : null;
  }
  if (raw instanceof Uint8Array) {
    const buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    return buf.length > 0 ? buf : null;
  }
  return null;
}

function mapNativePasskeyErrorToOutcome(error: unknown): {
  readonly ok: false;
  readonly code: NativePlatformErrorCode;
  readonly errorName: string;
  readonly errorMessage: string;
  readonly fallbackToHybrid?: boolean;
} {
  const normalized = normalizeMacOsPasskeyError(error);
  switch (normalized.code) {
    case 'not-supported':
      return {
        ok: false,
        code: 'unsupported',
        errorName: 'NotSupportedError',
        errorMessage: normalized.message,
      };
    case 'cancelled':
      return {
        ok: false,
        code: 'cancelled',
        errorName: 'NotAllowedError',
        errorMessage: normalized.message,
      };
    case 'no-credentials':
      return {
        ok: false,
        code: 'no-credentials',
        errorName: 'NotAllowedError',
        errorMessage: normalized.message,
        fallbackToHybrid: true,
      };
    case 'excluded':
      return {
        ok: false,
        code: 'excluded',
        errorName: 'InvalidStateError',
        errorMessage: normalized.message,
      };
    case 'invalid-argument':
      return {
        ok: false,
        code: 'failed',
        errorName: 'TypeError',
        errorMessage: normalized.message,
      };
    case 'failed':
    default:
      return {
        ok: false,
        code: 'failed',
        errorName: normalized.domExceptionName || 'NotAllowedError',
        errorMessage: normalized.message,
      };
  }
}

/**
 * Coordinates per-profile Electron `select-webauthn-account` account pickers,
 * FIDO2 CTAP 2.2 Hybrid Passkey (QR Code / caBLEv2) ceremonies,
 * and unprovisioned non-hanging fallback guards across windows and panes.
 */
export class WebAuthnManager {
  private capabilityStatus: WebAuthnCapabilityStatus;
  private readonly accountSelectionTimeoutMs: number;
  private readonly roamingFallbackTimeoutMs: number;
  private readonly hybridTimeoutMs: number;
  private readonly scannerBinaryPath?: string;
  private hybridSessionFactory: HybridSessionFactory | null;
  private readonly nativePasskeyAdapter: MacOsPasskeyNativeAdapter;
  private readonly resolveNativeWindowHandle: ResolveNativeWindowHandleFn | null;
  private nativeCapability: MacOsPasskeyCapability;
  private readonly detectRoamingSecurityKey: () => boolean;
  private readonly shouldSkipGuardUrl: (url: string) => boolean;
  private readonly log: (message: string) => void;

  private readonly pending = new Map<string, PendingAccountRequest>();
  private readonly subscribers = new Set<WebAuthnPromptsChangeListener>();
  private readonly pendingHybrid = new Map<string, PendingHybridRequest>();
  private readonly hybridSubscribers = new Set<WebAuthnHybridPromptsChangeListener>();
  private readonly pendingNative = new Map<string, PendingNativePlatformRequest>();
  private readonly accountPromptCancelledSeqByPane = new Map<string, number>();
  private accountPromptCancelledSeqGlobal = 0;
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
    this.hybridTimeoutMs = options.hybridTimeoutMs ?? DEFAULT_HYBRID_TIMEOUT_MS;
    this.scannerBinaryPath = options.scannerBinaryPath;
    this.hybridSessionFactory = options.hybridSessionFactory ?? null;
    this.nativePasskeyAdapter =
      options.nativePasskeyAdapter ?? createMacOsPasskeyNativeAdapter();
    this.resolveNativeWindowHandle = options.resolveNativeWindowHandle ?? null;
    this.detectRoamingSecurityKey =
      options.detectRoamingSecurityKey ?? (() => detectRoamingFido2SecurityKey());
    this.shouldSkipGuardUrl = options.shouldSkipGuardUrl ?? isGoogleAuthHost;
    this.log = options.log ?? defaultLog;
    this.nativeCapability = this.probeNativeCapability();
  }

  private probeNativeCapability(): MacOsPasskeyCapability {
    try {
      const cap = this.nativePasskeyAdapter.getCapability();
      this.nativeCapability = cap;
      return cap;
    } catch {
      const fallback: MacOsPasskeyCapability = {
        loaded: false,
        macosSupported: process.platform === 'darwin',
        entitled: false,
        authorizationState: 'unsupported',
      };
      this.nativeCapability = fallback;
      return fallback;
    }
  }

  private isIcloudKeychainEntitled(): boolean {
    return Boolean(
      this.nativeCapability.loaded &&
        this.nativeCapability.macosSupported &&
        this.nativeCapability.entitled,
    );
  }

  getCapabilityStatus(): WebAuthnCapabilityStatus {
    return {
      ...this.capabilityStatus,
      nativeAddonLoaded: this.nativeCapability.loaded,
      icloudKeychainEntitled: this.isIcloudKeychainEntitled(),
      icloudKeychainAuthorizationState: this.nativeCapability.authorizationState,
    };
  }

  setCapabilityStatus(status: WebAuthnCapabilityStatus): void {
    this.capabilityStatus = { ...status };
  }

  /**
   * Sets or clears a custom `HybridSessionFactory` (used by `--smoke-check`
   * and unit tests to inject a loopback mock caBLEv2 authenticator without
   * physical Bluetooth hardware).
   */
  setHybridSessionFactory(factory: HybridSessionFactory | null): void {
    this.hybridSessionFactory = factory;
  }

  getAccountPromptCancelledSeq(paneId?: string | null): number {
    if (paneId) {
      return this.accountPromptCancelledSeqByPane.get(paneId) ?? 0;
    }
    return this.accountPromptCancelledSeqGlobal;
  }

  getRendererCapability(paneId?: string | null): WebAuthnRendererCapabilitySnapshot {
    return {
      touchIdConfigured: this.capabilityStatus.touchIdConfigured,
      hybridSupported: true,
      reason: this.capabilityStatus.reason,
      accountPromptCancelledSeq: this.getAccountPromptCancelledSeq(paneId),
      nativeAddonLoaded: this.nativeCapability.loaded,
      icloudKeychainEntitled: this.isIcloudKeychainEntitled(),
      icloudKeychainAuthorizationState: this.nativeCapability.authorizationState,
    };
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
    if (this.capabilityStatus.touchIdConfigured || this.isIcloudKeychainEntitled()) {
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
    if (
      this.disposed ||
      this.capabilityStatus.touchIdConfigured ||
      this.isIcloudKeychainEntitled()
    ) {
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
      if (
        this.disposed ||
        this.capabilityStatus.touchIdConfigured ||
        this.isIcloudKeychainEntitled()
      ) return;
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

  onHybridPromptsChange(listener: WebAuthnHybridPromptsChangeListener): () => void {
    this.hybridSubscribers.add(listener);
    return () => {
      this.hybridSubscribers.delete(listener);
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

  getPendingHybridPrompts(filter?: {
    readonly windowId?: number | null;
    readonly paneId?: string | null;
  }): WebAuthnHybridPromptSnapshot[] {
    const results: WebAuthnHybridPromptSnapshot[] = [];
    for (const entry of this.pendingHybrid.values()) {
      if (entry.settled) continue;
      if (filter?.windowId !== undefined && entry.windowId !== filter.windowId) {
        continue;
      }
      if (filter?.paneId !== undefined && entry.snapshot.paneId !== filter.paneId) {
        continue;
      }
      results.push(cloneHybridPromptSnapshot(entry.snapshot));
    }
    return results;
  }

  getPendingHybridPrompt(filter?: {
    readonly windowId?: number | null;
    readonly paneId?: string | null;
  }): WebAuthnHybridPromptSnapshot | null {
    const prompts = this.getPendingHybridPrompts(filter);
    return prompts[0] ?? null;
  }

  /**
   * Starts a unified Touch ID / FIDO2 CTAP 2.2 Hybrid Passkey ceremony.
   *
   * When `allowMethodChoice` is true and Touch ID is configured & permitted,
   * opens at `stage: 'choose-method'` so the user can choose between local
   * Touch ID (`delegateToNativeTouchId: true`) or scanning a QR code on a phone.
   * Otherwise immediately starts the caBLEv2 hybrid session at `stage: 'qr-ready'`.
   */
  startHybridCeremony(
    params: StartHybridCeremonyParams,
  ): Promise<StartHybridCeremonyOutcome> {
    if (this.disposed) {
      return Promise.resolve({
        ok: false,
        errorName: 'AbortError',
        errorMessage: 'WebAuthn manager has been disposed.',
      });
    }

    // Replace any stale active hybrid ceremony for the same pane so two QR
    // sheets never stack simultaneously on one pane.
    if (params.paneId) {
      for (const existing of [...this.pendingHybrid.values()]) {
        if (existing.snapshot.paneId === params.paneId && !existing.settled) {
          this.settleHybridEntry(
            existing,
            {
              ok: false,
              errorName: 'AbortError',
              errorMessage: 'Superseded by a newer passkey request.',
            },
            false,
          );
        }
      }
    }

    const touchIdAvailable = Boolean(
      this.capabilityStatus.touchIdConfigured && params.touchIdAllowed !== false,
    );
    const initialStage: WebAuthnHybridStage =
      params.allowMethodChoice && touchIdAvailable ? 'choose-method' : 'qr-ready';

    const relyingPartyId =
      params.operation === 'create'
        ? (params.request as HybridMakeCredentialOptions).rp.id
        : (params.request as HybridGetAssertionOptions).rpId;

    const userDisplayName =
      params.operation === 'create'
        ? (
            (params.request as HybridMakeCredentialOptions).user.displayName?.trim() ||
            (params.request as HybridMakeCredentialOptions).user.name?.trim() ||
            undefined
          )
        : undefined;

    const requestId = `webauthn-hybrid-${++this.seq}`;

    return new Promise<StartHybridCeremonyOutcome>((resolve) => {
      const snapshot: WebAuthnHybridPromptSnapshot = {
        requestId,
        paneId: params.paneId,
        operation: params.operation,
        relyingPartyId,
        origin: params.origin,
        stage: initialStage,
        qrUri: null,
        touchIdAvailable,
        ...(userDisplayName ? { userDisplayName } : {}),
      };

      const entry: PendingHybridRequest = {
        snapshot,
        windowId: params.windowId,
        senderWebContentsId: params.senderWebContentsId ?? null,
        clientRequestId: params.clientRequestId ?? null,
        params,
        activeSession: null,
        settled: false,
        resolve,
        lastError: null,
        timer: null,
      };

      this.pendingHybrid.set(requestId, entry);
      this.armHybridSafetyTimer(entry);

      if (initialStage === 'choose-method') {
        this.emitHybridPromptsChange();
      } else {
        this.launchHybridSession(entry);
      }
    });
  }

  /**
   * Handles the user's method choice from the unified passkey sheet:
   * - `'touch-id'`: tears down any active hybrid session and resolves the
   *   ceremony with `{ ok: true, delegateToNativeTouchId: true }` so the
   *   renderer immediately invokes native Touch ID.
   * - `'hybrid-qr'`: transitions from `'choose-method'` to `'qr-ready'` and
   *   starts the caBLEv2 hybrid session.
   */
  chooseMethod(requestId: string, choice: WebAuthnMethodChoice): boolean {
    const entry = this.pendingHybrid.get(requestId);
    if (!entry || entry.settled) return false;

    if (choice === 'touch-id') {
      if (!entry.snapshot.touchIdAvailable) return false;
      return this.settleHybridEntry(entry, {
        ok: true,
        delegateToNativeTouchId: true,
      });
    }

    if (choice === 'hybrid-qr') {
      this.armHybridSafetyTimer(entry);
      if (entry.activeSession && entry.snapshot.stage !== 'choose-method') {
        return true;
      }
      this.launchHybridSession(entry);
      return true;
    }

    return false;
  }

  /**
   * Cancels an active hybrid passkey ceremony and cleans up BLE / WebSocket
   * resources.
   */
  cancelHybrid(
    requestId: string,
    options: { readonly aborted?: boolean; readonly reason?: string } = {},
  ): boolean {
    const entry = this.pendingHybrid.get(requestId);
    if (!entry || entry.settled) return false;
    const aborted = Boolean(options.aborted);
    const errorName = aborted
      ? 'AbortError'
      : (entry.lastError?.errorName ?? 'NotAllowedError');
    const errorMessage =
      options.reason ??
      (aborted
        ? 'The operation was aborted.'
        : (entry.lastError?.errorMessage ?? 'The passkey request was cancelled.'));
    return this.settleHybridEntry(entry, {
      ok: false,
      errorName,
      errorMessage,
      ...(entry.lastError?.errorCode ? { errorCode: entry.lastError.errorCode } : {}),
    });
  }

  /**
   * Cancels an active hybrid ceremony initiated by a renderer preload using its
   * client-generated `clientRequestId` (e.g., when `options.signal` aborts).
   */
  cancelHybridByClientRequestId(
    clientRequestId: string,
    filter?: { readonly windowId?: number | null; readonly paneId?: string | null },
  ): boolean {
    const cleanId = clientRequestId.trim();
    if (!cleanId) return false;
    for (const entry of [...this.pendingHybrid.values()]) {
      if (entry.settled || entry.clientRequestId !== cleanId) continue;
      if (filter?.windowId !== undefined && entry.windowId !== filter.windowId) {
        continue;
      }
      if (filter?.paneId !== undefined && entry.snapshot.paneId !== filter.paneId) {
        continue;
      }
      return this.cancelHybrid(entry.snapshot.requestId, {
        aborted: true,
        reason: 'The operation was aborted.',
      });
    }
    return false;
  }

  /**
   * Performs a native macOS `ASAuthorizationController` passkey assertion
   * (`navigator.credentials.get`) backed by iCloud Keychain / Apple Passwords.
   *
   * Immediately returns `{ ok: false, code: 'unsupported' }` when the build
   * lacks Apple's `com.apple.developer.web-browser.public-key-credential`
   * entitlement, leaving local Touch ID + Hybrid Phone QR flows untouched.
   */
  async performNativePlatformGet(
    context: NativePlatformCeremonyContext,
    rawPayload: unknown,
  ): Promise<NativePlatformGetOutcome> {
    if (this.disposed) {
      return {
        ok: false,
        code: 'cancelled',
        errorName: 'AbortError',
        errorMessage: 'WebAuthn manager has been disposed.',
      };
    }

    this.probeNativeCapability();
    if (!this.isIcloudKeychainEntitled()) {
      return {
        ok: false,
        code: 'unsupported',
        errorName: 'NotSupportedError',
        errorMessage: 'Native macOS iCloud Keychain passkeys are not entitled in this build.',
      };
    }

    const record =
      rawPayload && typeof rawPayload === 'object'
        ? (rawPayload as Record<string, unknown>)
        : {};
    const pk =
      record.publicKey && typeof record.publicKey === 'object'
        ? (record.publicKey as Record<string, unknown>)
        : record;

    const rawOrigin = typeof record.origin === 'string' ? record.origin : '';
    const rawRpId = typeof pk.rpId === 'string' ? pk.rpId : '';
    const validated = validateHybridOriginAndRpId(rawOrigin, rawRpId, context.senderUrl);
    if (!validated.ok) {
      return {
        ok: false,
        code: 'failed',
        errorName: validated.errorName,
        errorMessage: validated.errorMessage,
      };
    }

    const challenge = decodeNativeBinaryInput(pk.challenge);
    if (!challenge) {
      return {
        ok: false,
        code: 'failed',
        errorName: 'TypeError',
        errorMessage: 'Missing publicKey.challenge.',
      };
    }

    const rawHandle = this.resolveNativeWindowHandle
      ? this.resolveNativeWindowHandle(context.windowId)
      : context.nativeWindowHandle;
    const nativeWindowHandle = normalizeNativeWindowHandle(rawHandle);
    if (!nativeWindowHandle) {
      return {
        ok: false,
        code: 'failed',
        errorName: 'NotAllowedError',
        errorMessage: 'Unable to resolve native macOS window handle for passkey sheet.',
        fallbackToHybrid: true,
      };
    }

    const allowCredentialIds = extractNativeCredentialIds(
      pk,
      'allowCredentials',
      'allowCredentialIds',
    );
    const userVerification: MacOsPasskeyUserVerification | undefined =
      pk.userVerification === 'required' ||
      pk.userVerification === 'preferred' ||
      pk.userVerification === 'discouraged'
        ? pk.userVerification
        : undefined;
    const crossOrigin = record.crossOrigin === true;
    const topOrigin =
      typeof record.topOrigin === 'string' && record.topOrigin.trim()
        ? record.topOrigin.trim()
        : undefined;
    const clientRequestId =
      typeof record.clientRequestId === 'string' && record.clientRequestId.trim()
        ? record.clientRequestId.trim()
        : null;

    const entry = this.registerPendingNativeRequest({
      clientRequestId,
      windowId: context.windowId,
      paneId: context.paneId,
      senderWebContentsId: context.senderWebContentsId ?? null,
      operation: 'get',
    });

    try {
      const authError = await this.ensureNativeAuthorization(entry);
      if (authError) {
        return authError;
      }
      if (entry.cancelled || this.disposed) {
        return {
          ok: false,
          code: 'cancelled',
          errorName: 'AbortError',
          errorMessage: 'The operation was aborted.',
        };
      }

      const result = await this.nativePasskeyAdapter.performAssertion({
        requestId: entry.requestId,
        rpId: validated.rpId,
        origin: validated.origin,
        ...(topOrigin ? { topOrigin } : {}),
        ...(crossOrigin ? { crossOrigin: true } : {}),
        challenge,
        ...(allowCredentialIds ? { allowCredentialIds } : {}),
        ...(userVerification ? { userVerification } : {}),
        nativeWindowHandle,
      });

      if (entry.cancelled || this.disposed) {
        return {
          ok: false,
          code: 'cancelled',
          errorName: 'AbortError',
          errorMessage: 'The operation was aborted.',
        };
      }

      const credential = buildWebAuthnAssertionPayload(result);
      return {
        ok: true,
        operation: 'get',
        credential,
        rawId: credential.rawId,
        clientDataJSON: credential.response.clientDataJSON,
        authenticatorData: credential.response.authenticatorData,
        signature: credential.response.signature,
        userHandle: credential.response.userHandle,
        attachment: credential.authenticatorAttachment,
      };
    } catch (error) {
      if (entry.cancelled || this.disposed) {
        return {
          ok: false,
          code: 'cancelled',
          errorName: 'AbortError',
          errorMessage: 'The operation was aborted.',
        };
      }
      return mapNativePasskeyErrorToOutcome(error);
    } finally {
      this.pendingNative.delete(entry.requestId);
    }
  }

  /**
   * Performs a native macOS `ASAuthorizationController` passkey registration
   * (`navigator.credentials.create`) backed by iCloud Keychain / Apple Passwords.
   *
   * Immediately returns `{ ok: false, code: 'unsupported' }` when unentitled.
   */
  async performNativePlatformCreate(
    context: NativePlatformCeremonyContext,
    rawPayload: unknown,
  ): Promise<NativePlatformCreateOutcome> {
    if (this.disposed) {
      return {
        ok: false,
        code: 'cancelled',
        errorName: 'AbortError',
        errorMessage: 'WebAuthn manager has been disposed.',
      };
    }

    this.probeNativeCapability();
    if (!this.isIcloudKeychainEntitled()) {
      return {
        ok: false,
        code: 'unsupported',
        errorName: 'NotSupportedError',
        errorMessage: 'Native macOS iCloud Keychain passkeys are not entitled in this build.',
      };
    }

    const record =
      rawPayload && typeof rawPayload === 'object'
        ? (rawPayload as Record<string, unknown>)
        : {};
    const pk =
      record.publicKey && typeof record.publicKey === 'object'
        ? (record.publicKey as Record<string, unknown>)
        : record;

    const rpObj =
      pk.rp && typeof pk.rp === 'object' ? (pk.rp as Record<string, unknown>) : null;
    const userObj =
      pk.user && typeof pk.user === 'object' ? (pk.user as Record<string, unknown>) : null;

    const rawOrigin = typeof record.origin === 'string' ? record.origin : '';
    const rawRpId =
      typeof rpObj?.id === 'string'
        ? rpObj.id
        : typeof pk.rpId === 'string'
          ? pk.rpId
          : '';
    const validated = validateHybridOriginAndRpId(rawOrigin, rawRpId, context.senderUrl);
    if (!validated.ok) {
      return {
        ok: false,
        code: 'failed',
        errorName: validated.errorName,
        errorMessage: validated.errorMessage,
      };
    }

    const challenge = decodeNativeBinaryInput(pk.challenge);
    if (!challenge) {
      return {
        ok: false,
        code: 'failed',
        errorName: 'TypeError',
        errorMessage: 'Missing publicKey.challenge.',
      };
    }

    const userId = decodeNativeBinaryInput(userObj?.id ?? pk.userId);
    if (!userId) {
      return {
        ok: false,
        code: 'failed',
        errorName: 'TypeError',
        errorMessage: 'Missing publicKey.user.id.',
      };
    }

    const userName =
      (typeof userObj?.name === 'string' && userObj.name.trim()) ||
      (typeof pk.userName === 'string' && pk.userName.trim()) ||
      (typeof userObj?.displayName === 'string' && userObj.displayName.trim()) ||
      validated.rpId;
    const userDisplayName =
      (typeof userObj?.displayName === 'string' && userObj.displayName.trim()) ||
      (typeof pk.userDisplayName === 'string' && pk.userDisplayName.trim()) ||
      undefined;

    const rawHandle = this.resolveNativeWindowHandle
      ? this.resolveNativeWindowHandle(context.windowId)
      : context.nativeWindowHandle;
    const nativeWindowHandle = normalizeNativeWindowHandle(rawHandle);
    if (!nativeWindowHandle) {
      return {
        ok: false,
        code: 'failed',
        errorName: 'NotAllowedError',
        errorMessage: 'Unable to resolve native macOS window handle for passkey sheet.',
        fallbackToHybrid: true,
      };
    }

    const excludeCredentialIds = extractNativeCredentialIds(
      pk,
      'excludeCredentials',
      'excludeCredentialIds',
    );
    const selObj =
      pk.authenticatorSelection && typeof pk.authenticatorSelection === 'object'
        ? (pk.authenticatorSelection as Record<string, unknown>)
        : null;
    const rawUv = selObj?.userVerification ?? pk.userVerification;
    const userVerification: MacOsPasskeyUserVerification | undefined =
      rawUv === 'required' || rawUv === 'preferred' || rawUv === 'discouraged'
        ? rawUv
        : undefined;
    const attestation: MacOsPasskeyAttestationConveyance | undefined =
      pk.attestation === 'none' ||
      pk.attestation === 'indirect' ||
      pk.attestation === 'direct' ||
      pk.attestation === 'enterprise'
        ? pk.attestation
        : undefined;
    const extensions =
      pk.extensions && typeof pk.extensions === 'object'
        ? (pk.extensions as Record<string, unknown>)
        : undefined;
    const credPropsRequested = Boolean(extensions?.credProps);
    const crossOrigin = record.crossOrigin === true;
    const topOrigin =
      typeof record.topOrigin === 'string' && record.topOrigin.trim()
        ? record.topOrigin.trim()
        : undefined;
    const clientRequestId =
      typeof record.clientRequestId === 'string' && record.clientRequestId.trim()
        ? record.clientRequestId.trim()
        : null;

    const entry = this.registerPendingNativeRequest({
      clientRequestId,
      windowId: context.windowId,
      paneId: context.paneId,
      senderWebContentsId: context.senderWebContentsId ?? null,
      operation: 'create',
    });

    try {
      const authError = await this.ensureNativeAuthorization(entry);
      if (authError) {
        return authError;
      }
      if (entry.cancelled || this.disposed) {
        return {
          ok: false,
          code: 'cancelled',
          errorName: 'AbortError',
          errorMessage: 'The operation was aborted.',
        };
      }

      const result = await this.nativePasskeyAdapter.performRegistration({
        requestId: entry.requestId,
        rpId: validated.rpId,
        origin: validated.origin,
        ...(topOrigin ? { topOrigin } : {}),
        ...(crossOrigin ? { crossOrigin: true } : {}),
        challenge,
        userName,
        ...(userDisplayName ? { userDisplayName } : {}),
        userId,
        ...(excludeCredentialIds ? { excludeCredentialIds } : {}),
        ...(attestation ? { attestation } : {}),
        ...(userVerification ? { userVerification } : {}),
        nativeWindowHandle,
      });

      if (entry.cancelled || this.disposed) {
        return {
          ok: false,
          code: 'cancelled',
          errorName: 'AbortError',
          errorMessage: 'The operation was aborted.',
        };
      }

      const credential = buildWebAuthnRegistrationPayload(result, {
        credPropsRequested,
      });
      return {
        ok: true,
        operation: 'create',
        credential,
        rawId: credential.rawId,
        clientDataJSON: credential.response.clientDataJSON,
        authenticatorData: credential.response.authenticatorData,
        attestationObject: credential.response.attestationObject,
        publicKeyDer: credential.response.publicKey,
        publicKeyAlgorithm: credential.response.publicKeyAlgorithm,
        transports: credential.response.transports,
        attachment: credential.authenticatorAttachment,
      };
    } catch (error) {
      if (entry.cancelled || this.disposed) {
        return {
          ok: false,
          code: 'cancelled',
          errorName: 'AbortError',
          errorMessage: 'The operation was aborted.',
        };
      }
      return mapNativePasskeyErrorToOutcome(error);
    } finally {
      this.pendingNative.delete(entry.requestId);
    }
  }

  /**
   * Cancels an active native macOS `ASAuthorizationController` passkey ceremony
   * by its main-process `requestId` or renderer-generated `clientRequestId`.
   */
  cancelNativePlatformCeremony(
    requestIdOrClientId: string,
    filter?: { readonly windowId?: number | null; readonly paneId?: string | null },
  ): boolean {
    const cleanId = typeof requestIdOrClientId === 'string' ? requestIdOrClientId.trim() : '';
    if (!cleanId) return false;
    for (const entry of [...this.pendingNative.values()]) {
      if (entry.cancelled) continue;
      if (entry.requestId !== cleanId && entry.clientRequestId !== cleanId) continue;
      if (filter?.windowId !== undefined && entry.windowId !== filter.windowId) {
        continue;
      }
      if (filter?.paneId !== undefined && entry.paneId !== filter.paneId) {
        continue;
      }
      return this.cancelNativeEntry(entry);
    }
    return false;
  }

  private registerPendingNativeRequest(info: {
    readonly clientRequestId: string | null;
    readonly windowId: number | null;
    readonly paneId: string | null;
    readonly senderWebContentsId: number | null;
    readonly operation: WebAuthnOperationKind;
  }): PendingNativePlatformRequest {
    if (info.paneId) {
      for (const existing of [...this.pendingNative.values()]) {
        if (existing.paneId === info.paneId && !existing.cancelled) {
          this.cancelNativeEntry(existing);
        }
      }
    }
    const requestId = `webauthn-native-${++this.seq}`;
    const entry: PendingNativePlatformRequest = {
      requestId,
      clientRequestId: info.clientRequestId,
      windowId: info.windowId,
      paneId: info.paneId,
      senderWebContentsId: info.senderWebContentsId,
      operation: info.operation,
      cancelled: false,
    };
    this.pendingNative.set(requestId, entry);
    return entry;
  }

  private cancelNativeEntry(entry: PendingNativePlatformRequest): boolean {
    if (entry.cancelled) return false;
    entry.cancelled = true;
    this.pendingNative.delete(entry.requestId);
    try {
      this.nativePasskeyAdapter.cancel(entry.requestId);
    } catch {
      // ignore native cancel errors
    }
    return true;
  }

  private async ensureNativeAuthorization(
    entry: PendingNativePlatformRequest,
  ): Promise<{
    readonly ok: false;
    readonly code: NativePlatformErrorCode;
    readonly errorName: string;
    readonly errorMessage: string;
    readonly fallbackToHybrid?: boolean;
  } | null> {
    const state = this.nativeCapability.authorizationState;
    if (state === 'authorized') {
      return null;
    }
    if (state === 'denied') {
      return {
        ok: false,
        code: 'denied',
        errorName: 'NotAllowedError',
        errorMessage:
          'iCloud Keychain passkey access is denied in macOS Privacy & Security settings.',
        fallbackToHybrid: true,
      };
    }
    if (state === 'unsupported') {
      return {
        ok: false,
        code: 'unsupported',
        errorName: 'NotSupportedError',
        errorMessage: 'Native macOS iCloud Keychain passkeys are unsupported.',
      };
    }

    // state === 'notDetermined': automatically prompt macOS authorization first.
    const resolved = await this.nativePasskeyAdapter.requestAuthorization();
    this.nativeCapability = {
      ...this.nativeCapability,
      authorizationState: resolved,
    };
    if (entry.cancelled || this.disposed) {
      return {
        ok: false,
        code: 'cancelled',
        errorName: 'AbortError',
        errorMessage: 'The operation was aborted.',
      };
    }
    if (resolved === 'authorized') {
      return null;
    }
    if (resolved === 'denied') {
      return {
        ok: false,
        code: 'denied',
        errorName: 'NotAllowedError',
        errorMessage: 'iCloud Keychain passkey authorization was denied.',
        fallbackToHybrid: true,
      };
    }
    return {
      ok: false,
      code: 'cancelled',
      errorName: 'NotAllowedError',
      errorMessage: 'iCloud Keychain passkey authorization was not granted.',
    };
  }

  /**
   * Cancels all pending hybrid ceremonies initiated by a specific sender
   * `WebContents` ID (e.g., when an OAuth popup closes).
   */
  cancelHybridForSenderWebContents(webContentsId: number): number {
    let cancelled = 0;
    let cancelledNative = 0;
    for (const entry of [...this.pendingHybrid.values()]) {
      if (entry.senderWebContentsId === webContentsId && !entry.settled) {
        if (
          this.settleHybridEntry(
            entry,
            {
              ok: false,
              errorName: 'AbortError',
              errorMessage: 'The passkey request was cancelled because the page closed.',
            },
            false,
          )
        ) {
          cancelled += 1;
        }
      }
    }
    for (const entry of [...this.pendingNative.values()]) {
      if (entry.senderWebContentsId === webContentsId && !entry.cancelled) {
        if (this.cancelNativeEntry(entry)) {
          cancelledNative += 1;
        }
      }
    }
    if (cancelled > 0) {
      this.emitHybridPromptsChange();
    }
    return cancelled + cancelledNative;
  }

  /**
   * Retries a failed / timed-out / Bluetooth-errored hybrid ceremony by
   * tearing down any previous session and starting a fresh caBLEv2 session
   * with a freshly generated QR code.
   */
  retryHybrid(requestId: string): boolean {
    const entry = this.pendingHybrid.get(requestId);
    if (!entry || entry.settled) return false;

    const prevSession = entry.activeSession;
    entry.activeSession = null;
    if (prevSession) {
      try {
        prevSession.cancel('Retrying hybrid passkey ceremony');
      } catch {
        // ignore
      }
    }
    entry.lastError = null;
    entry.snapshot = {
      ...entry.snapshot,
      errorMessage: undefined,
      canRetry: undefined,
    };
    this.armHybridSafetyTimer(entry);
    this.launchHybridSession(entry);
    return true;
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

    if (credentialId === null) {
      this.recordExplicitAccountPromptCancel(entry.snapshot.paneId);
    }

    return this.settlePendingEntry(entry, credentialId);
  }

  cancelRequest(requestId: string): boolean {
    const entry = this.pending.get(requestId);
    if (!entry || entry.settled) return false;
    this.recordExplicitAccountPromptCancel(entry.snapshot.paneId);
    return this.settlePendingEntry(entry, null);
  }

  cancelForPane(paneId: string): number {
    let cancelled = 0;
    let cancelledHybrid = 0;
    let cancelledNative = 0;
    for (const entry of [...this.pending.values()]) {
      if (entry.snapshot.paneId === paneId && !entry.settled) {
        if (this.settlePendingEntry(entry, null, false)) {
          cancelled += 1;
        }
      }
    }
    for (const entry of [...this.pendingHybrid.values()]) {
      if (entry.snapshot.paneId === paneId && !entry.settled) {
        if (
          this.settleHybridEntry(
            entry,
            {
              ok: false,
              errorName: 'AbortError',
              errorMessage: 'The passkey request was cancelled.',
            },
            false,
          )
        ) {
          cancelledHybrid += 1;
        }
      }
    }
    for (const entry of [...this.pendingNative.values()]) {
      if (entry.paneId === paneId && !entry.cancelled) {
        if (this.cancelNativeEntry(entry)) {
          cancelledNative += 1;
        }
      }
    }
    if (cancelled > 0) {
      this.emitPromptsChange();
    }
    if (cancelledHybrid > 0) {
      this.emitHybridPromptsChange();
    }
    return cancelled + cancelledHybrid + cancelledNative;
  }

  cancelForWindow(windowId: number): number {
    let cancelled = 0;
    let cancelledHybrid = 0;
    let cancelledNative = 0;
    for (const entry of [...this.pending.values()]) {
      if (entry.windowId === windowId && !entry.settled) {
        if (this.settlePendingEntry(entry, null, false)) {
          cancelled += 1;
        }
      }
    }
    for (const entry of [...this.pendingHybrid.values()]) {
      if (entry.windowId === windowId && !entry.settled) {
        if (
          this.settleHybridEntry(
            entry,
            {
              ok: false,
              errorName: 'AbortError',
              errorMessage: 'The passkey request was cancelled because the window closed.',
            },
            false,
          )
        ) {
          cancelledHybrid += 1;
        }
      }
    }
    for (const entry of [...this.pendingNative.values()]) {
      if (entry.windowId === windowId && !entry.cancelled) {
        if (this.cancelNativeEntry(entry)) {
          cancelledNative += 1;
        }
      }
    }
    if (cancelled > 0) {
      this.emitPromptsChange();
    }
    if (cancelledHybrid > 0) {
      this.emitHybridPromptsChange();
    }
    return cancelled + cancelledHybrid + cancelledNative;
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
    let cancelledAnyHybrid = false;
    for (const entry of [...this.pendingHybrid.values()]) {
      if (!entry.settled) {
        if (
          this.settleHybridEntry(
            entry,
            {
              ok: false,
              errorName: 'AbortError',
              errorMessage: 'WebAuthn manager disposed.',
            },
            false,
          )
        ) {
          cancelledAnyHybrid = true;
        }
      }
    }
    for (const entry of [...this.pendingNative.values()]) {
      if (!entry.cancelled) {
        this.cancelNativeEntry(entry);
      }
    }
    if (cancelledAny) {
      this.emitPromptsChange();
    }
    if (cancelledAnyHybrid) {
      this.emitHybridPromptsChange();
    }
    this.subscribers.clear();
    this.hybridSubscribers.clear();
    this.accountPromptCancelledSeqByPane.clear();
  }

  private recordExplicitAccountPromptCancel(paneId: string | null): void {
    this.accountPromptCancelledSeqGlobal += 1;
    if (paneId) {
      this.accountPromptCancelledSeqByPane.set(paneId, this.accountPromptCancelledSeqGlobal);
    }
  }

  private armHybridSafetyTimer(entry: PendingHybridRequest): void {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    const requestedTimeout =
      typeof entry.params.timeoutMs === 'number' &&
      Number.isFinite(entry.params.timeoutMs) &&
      entry.params.timeoutMs > 0
        ? entry.params.timeoutMs
        : this.hybridTimeoutMs;
    // Keep safety cleanup timer slightly longer than the active caBLEv2
    // session timeout so an abandoned error/choose-method sheet still cleans up.
    const safetyMs = Math.max(requestedTimeout + 60_000, 120_000);
    if (safetyMs > 0 && Number.isFinite(safetyMs)) {
      entry.timer = setTimeout(() => {
        if (!entry.settled) {
          this.log(
            `WebAuthn hybrid ceremony ${entry.snapshot.requestId} abandoned; cleaning up.`,
          );
          this.settleHybridEntry(entry, {
            ok: false,
            errorName: 'NotAllowedError',
            errorMessage: 'The passkey request timed out.',
          });
        }
      }, safetyMs);
      entry.timer.unref?.();
    }
  }

  private launchHybridSession(entry: PendingHybridRequest): void {
    if (entry.settled || this.disposed) return;

    const prevSession = entry.activeSession;
    entry.activeSession = null;
    if (prevSession) {
      try {
        prevSession.cancel('Restarting hybrid passkey session');
      } catch {
        // ignore
      }
    }

    const effectiveTimeoutMs =
      typeof entry.params.timeoutMs === 'number' &&
      Number.isFinite(entry.params.timeoutMs) &&
      entry.params.timeoutMs > 0
        ? entry.params.timeoutMs
        : this.hybridTimeoutMs;

    const factory: HybridSessionFactory =
      this.hybridSessionFactory ?? ((opts) => createHybridWebAuthnSession(opts));

    let session: HybridSessionLike;
    try {
      const onStateChange = (event: HybridSessionStateEvent) => {
        if (entry.settled || entry.activeSession !== session) return;
        if (
          event.stage === 'completed' ||
          event.stage === 'cancelled' ||
          event.stage === 'error'
        ) {
          return;
        }
        const canRetry =
          event.stage === 'bluetooth-permission' ||
          event.stage === 'bluetooth-off' ||
          event.stage === 'bluetooth-unavailable' ||
          event.stage === 'qr-ready';
        entry.snapshot = {
          ...entry.snapshot,
          stage: event.stage,
          qrUri: event.qrUri || entry.snapshot.qrUri,
          ...(event.errorMessage ? { errorMessage: event.errorMessage } : { errorMessage: undefined }),
          canRetry,
        };
        this.emitHybridPromptsChange();
      };

      const baseOptions = {
        timeoutMs: effectiveTimeoutMs,
        ...(this.scannerBinaryPath ? { scannerBinaryPath: this.scannerBinaryPath } : {}),
        onStateChange,
      };
      const sessionOptions: HybridWebAuthnSessionOptions =
        entry.params.operation === 'create'
          ? {
              ...baseOptions,
              operation: 'create',
              request: entry.params.request as HybridMakeCredentialOptions,
            }
          : {
              ...baseOptions,
              operation: 'get',
              request: entry.params.request as HybridGetAssertionOptions,
            };
      session = factory(sessionOptions);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : `Failed to initialize hybrid passkey: ${String(error)}`;
      entry.lastError = {
        errorName: 'NotAllowedError',
        errorMessage: message,
      };
      entry.snapshot = {
        ...entry.snapshot,
        stage: 'error',
        errorMessage: message,
        canRetry: true,
      };
      this.emitHybridPromptsChange();
      return;
    }

    entry.activeSession = session;
    entry.snapshot = {
      ...entry.snapshot,
      stage: 'qr-ready',
      qrUri: session.qrUri,
      errorMessage: undefined,
      canRetry: true,
    };
    this.emitHybridPromptsChange();

    void session.run().then(
      (result) => {
        if (entry.settled || entry.activeSession !== session) return;
        if (entry.params.operation === 'create') {
          this.settleHybridEntry(entry, {
            ok: true,
            operation: 'create',
            credential: result as HybridMakeCredentialResult,
          });
        } else {
          this.settleHybridEntry(entry, {
            ok: true,
            operation: 'get',
            credential: result as HybridGetAssertionResult,
          });
        }
      },
      (error: unknown) => {
        if (entry.settled || entry.activeSession !== session) return;
        entry.activeSession = null;

        const isHybridErr = error instanceof HybridWebAuthnError;
        const errorName = isHybridErr ? error.domExceptionName : 'NotAllowedError';
        const errorCode = isHybridErr ? error.code : 'protocol-error';
        const errorMessage =
          error instanceof Error && error.message
            ? error.message
            : 'Hybrid passkey ceremony failed.';

        if (errorCode === 'cancelled' || errorName === 'AbortError') {
          this.settleHybridEntry(entry, {
            ok: false,
            errorName,
            errorMessage,
            errorCode,
          });
          return;
        }

        if (errorName === 'InvalidStateError') {
          this.settleHybridEntry(entry, {
            ok: false,
            errorName: 'InvalidStateError',
            errorMessage,
            errorCode,
          });
          return;
        }

        const failureStage: WebAuthnHybridStage =
          errorCode === 'bluetooth-permission'
            ? 'bluetooth-permission'
            : errorCode === 'bluetooth-off'
              ? 'bluetooth-off'
              : errorCode === 'bluetooth-unavailable'
                ? 'bluetooth-unavailable'
                : 'error';

        entry.lastError = { errorName, errorMessage, errorCode };
        entry.snapshot = {
          ...entry.snapshot,
          stage: failureStage,
          errorMessage,
          canRetry: true,
        };
        this.emitHybridPromptsChange();
      },
    );
  }

  private settleHybridEntry(
    entry: PendingHybridRequest,
    outcome: StartHybridCeremonyOutcome,
    emitChange = true,
  ): boolean {
    if (entry.settled) return false;
    entry.settled = true;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    const session = entry.activeSession;
    entry.activeSession = null;
    if (session) {
      try {
        session.cancel('Hybrid passkey ceremony settled');
      } catch {
        // ignore
      }
    }
    this.pendingHybrid.delete(entry.snapshot.requestId);
    try {
      entry.resolve(outcome);
    } finally {
      if (emitChange) {
        this.emitHybridPromptsChange();
      }
    }
    return true;
  }

  private emitHybridPromptsChange(): void {
    const prompts = this.getPendingHybridPrompts();
    for (const listener of [...this.hybridSubscribers]) {
      try {
        listener(prompts);
      } catch (error) {
        this.log(`WebAuthn hybrid prompt listener threw: ${String(error)}`);
      }
    }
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
