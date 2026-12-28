/**
 * Typed loader and pure-Node wrapper for Tilde's in-process macOS
 * `AuthenticationServices` Web Browser Passkey N-API addon
 * (`dist/native/tilde-passkey-macos.node`).
 *
 * Pure-Node testable: ZERO Electron imports and ZERO external npm dependencies.
 */

import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { cborDecode, cborDecodeFirst, type CborMap, type CborValue } from './webauthn-cbor';
import { cosePublicKeyToSpkiDer } from './webauthn-hybrid';

export const MACOS_PASSKEY_ADDON_FILENAME = 'tilde-passkey-macos.node';
export const MACOS_PASSKEY_ADDON_PATH_ENV = 'TILDE_PASSKEY_ADDON_PATH';

export type MacOsPasskeyAuthorizationState =
  | 'authorized'
  | 'denied'
  | 'notDetermined'
  | 'unsupported';

export type MacOsPasskeyResolvedAuthorizationState = Exclude<
  MacOsPasskeyAuthorizationState,
  'unsupported'
>;

export type MacOsPasskeyUserVerification = 'required' | 'preferred' | 'discouraged';
export type MacOsPasskeyAttestationConveyance = 'none' | 'indirect' | 'direct' | 'enterprise';
export type MacOsPasskeyAttachment = 'platform' | 'cross-platform';

export type MacOsPasskeyErrorCode =
  | 'not-supported'
  | 'cancelled'
  | 'excluded'
  | 'no-credentials'
  | 'failed'
  | 'invalid-argument';

export type MacOsPasskeyDomExceptionName =
  | 'NotSupportedError'
  | 'NotAllowedError'
  | 'InvalidStateError'
  | 'TypeError'
  | 'AbortError';

export interface MacOsPasskeyCapability {
  readonly loaded: boolean;
  readonly macosSupported: boolean;
  readonly entitled: boolean;
  readonly authorizationState: MacOsPasskeyAuthorizationState;
}

export interface MacOsPlatformCredentialSummary {
  readonly credentialId: string;
  readonly userHandle: string;
  readonly name: string;
  readonly relyingParty: string;
}

export type MacOsBinaryInput = Buffer | Uint8Array | ArrayBuffer;

export interface MacOsAssertionRequest {
  readonly requestId: string;
  readonly rpId: string;
  readonly origin: string;
  readonly topOrigin?: string;
  readonly crossOrigin?: boolean;
  readonly challenge: MacOsBinaryInput;
  readonly allowCredentialIds?: readonly MacOsBinaryInput[];
  readonly userVerification?: MacOsPasskeyUserVerification;
  readonly nativeWindowHandle: Buffer | Uint8Array;
}

export interface MacOsAssertionResult {
  readonly credentialId: Buffer;
  readonly rawClientDataJSON: Buffer;
  readonly rawAuthenticatorData: Buffer;
  readonly signature: Buffer;
  readonly userID: Buffer | null;
  readonly attachment: MacOsPasskeyAttachment;
}

export interface MacOsRegistrationRequest {
  readonly requestId: string;
  readonly rpId: string;
  readonly origin: string;
  readonly topOrigin?: string;
  readonly crossOrigin?: boolean;
  readonly challenge: MacOsBinaryInput;
  readonly userName: string;
  readonly userDisplayName?: string;
  readonly userId: MacOsBinaryInput;
  readonly excludeCredentialIds?: readonly MacOsBinaryInput[];
  readonly attestation?: MacOsPasskeyAttestationConveyance;
  readonly userVerification?: MacOsPasskeyUserVerification;
  readonly nativeWindowHandle: Buffer | Uint8Array;
}

export interface MacOsRegistrationResult {
  readonly credentialId: Buffer;
  readonly rawClientDataJSON: Buffer;
  readonly rawAttestationObject: Buffer;
  readonly attachment: MacOsPasskeyAttachment;
}

export interface RawMacOsAssertionOptions {
  readonly requestId: string;
  readonly rpId: string;
  readonly origin: string;
  readonly topOrigin?: string;
  readonly crossOrigin?: boolean;
  readonly challenge: Buffer;
  readonly allowCredentialIds?: Buffer[];
  readonly userVerification?: MacOsPasskeyUserVerification;
  readonly nativeWindowHandle: Buffer;
}

export interface RawMacOsRegistrationOptions {
  readonly requestId: string;
  readonly rpId: string;
  readonly origin: string;
  readonly topOrigin?: string;
  readonly crossOrigin?: boolean;
  readonly challenge: Buffer;
  readonly userName: string;
  readonly userDisplayName?: string;
  readonly userId: Buffer;
  readonly excludeCredentialIds?: Buffer[];
  readonly attestation?: MacOsPasskeyAttestationConveyance;
  readonly userVerification?: MacOsPasskeyUserVerification;
  readonly nativeWindowHandle: Buffer;
}

export interface RawMacOsPasskeyAddon {
  getCapability(): MacOsPasskeyCapability;
  requestAuthorization(): Promise<MacOsPasskeyResolvedAuthorizationState>;
  listPlatformCredentials(rpId: string): Promise<readonly MacOsPlatformCredentialSummary[]>;
  performAssertion(options: RawMacOsAssertionOptions): Promise<MacOsAssertionResult>;
  performRegistration(options: RawMacOsRegistrationOptions): Promise<MacOsRegistrationResult>;
  cancel(requestId: string): boolean;
}

export interface ResolveMacOsPasskeyAddonPathOptions {
  readonly addonPath?: string;
  readonly resourcesPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fileExists?: (filePath: string) => boolean;
}

export interface MacOsPasskeyNativeAdapterOptions extends ResolveMacOsPasskeyAddonPathOptions {
  readonly platform?: NodeJS.Platform;
  readonly loadAddon?: (resolvedPath: string) => RawMacOsPasskeyAddon;
}

export interface ParsedMacOsAttestationObject {
  readonly fmt: string;
  readonly authenticatorData: Buffer;
  readonly attStmt: CborValue;
  readonly rpIdHash: Buffer;
  readonly flags: number;
  readonly signCount: number;
  readonly aaguid: Buffer | null;
  readonly credentialId: Buffer | null;
  readonly cosePublicKey: CborMap | null;
  readonly publicKeySpkiDer: Buffer | null;
  readonly publicKeyAlgorithm: number | null;
  readonly backupEligible: boolean;
  readonly backupState: boolean;
}

export interface WebAuthnNativeRegistrationPayload {
  readonly id: string;
  readonly rawId: string;
  readonly type: 'public-key';
  readonly authenticatorAttachment: MacOsPasskeyAttachment;
  readonly response: {
    readonly clientDataJSON: string;
    readonly attestationObject: string;
    readonly authenticatorData: string;
    readonly publicKey: string | null;
    readonly publicKeyAlgorithm: number | null;
    readonly transports: readonly string[];
  };
  readonly clientExtensionResults: Readonly<Record<string, unknown>>;
}

export interface WebAuthnNativeAssertionPayload {
  readonly id: string;
  readonly rawId: string;
  readonly type: 'public-key';
  readonly authenticatorAttachment: MacOsPasskeyAttachment;
  readonly response: {
    readonly clientDataJSON: string;
    readonly authenticatorData: string;
    readonly signature: string;
    readonly userHandle: string | null;
  };
  readonly clientExtensionResults: Readonly<Record<string, unknown>>;
}

export class MacOsPasskeyNativeError extends Error {
  readonly code: MacOsPasskeyErrorCode;
  readonly domExceptionName: MacOsPasskeyDomExceptionName;
  readonly nativeErrorCode?: number;
  readonly nativeErrorDomain?: string;

  constructor(
    message: string,
    options: {
      readonly code: MacOsPasskeyErrorCode;
      readonly domExceptionName?: MacOsPasskeyDomExceptionName;
      readonly nativeErrorCode?: number;
      readonly nativeErrorDomain?: string;
    },
  ) {
    super(message);
    this.code = options.code;
    this.domExceptionName =
      options.domExceptionName ?? mapErrorCodeToDomExceptionName(options.code);
    this.name = this.domExceptionName;
    if (options.nativeErrorCode !== undefined) {
      this.nativeErrorCode = options.nativeErrorCode;
    }
    if (options.nativeErrorDomain !== undefined) {
      this.nativeErrorDomain = options.nativeErrorDomain;
    }
  }
}

export function mapErrorCodeToDomExceptionName(
  code: MacOsPasskeyErrorCode,
): MacOsPasskeyDomExceptionName {
  switch (code) {
    case 'not-supported':
      return 'NotSupportedError';
    case 'excluded':
      return 'InvalidStateError';
    case 'invalid-argument':
      return 'TypeError';
    case 'cancelled':
    case 'no-credentials':
    case 'failed':
    default:
      return 'NotAllowedError';
  }
}

function isKnownErrorCode(value: unknown): value is MacOsPasskeyErrorCode {
  return (
    value === 'not-supported' ||
    value === 'cancelled' ||
    value === 'excluded' ||
    value === 'no-credentials' ||
    value === 'failed' ||
    value === 'invalid-argument'
  );
}

function isKnownDomExceptionName(value: unknown): value is MacOsPasskeyDomExceptionName {
  return (
    value === 'NotSupportedError' ||
    value === 'NotAllowedError' ||
    value === 'InvalidStateError' ||
    value === 'TypeError' ||
    value === 'AbortError'
  );
}

export function normalizeMacOsPasskeyError(error: unknown): MacOsPasskeyNativeError {
  if (error instanceof MacOsPasskeyNativeError) {
    return error;
  }

  const record =
    error && typeof error === 'object' ? (error as Record<string, unknown>) : null;
  const rawCode = record?.code;
  const rawName = record?.name;
  const rawMessage =
    typeof record?.message === 'string' && record.message.trim().length > 0
      ? record.message
      : typeof error === 'string' && error.trim().length > 0
        ? error
        : 'macOS native passkey operation failed.';

  let code: MacOsPasskeyErrorCode = 'failed';
  if (isKnownErrorCode(rawCode)) {
    code = rawCode;
  } else if (rawName === 'NotSupportedError') {
    code = 'not-supported';
  } else if (rawName === 'InvalidStateError') {
    code = 'excluded';
  } else if (rawName === 'TypeError') {
    code = 'invalid-argument';
  }

  const domExceptionName = isKnownDomExceptionName(rawName)
    ? rawName
    : mapErrorCodeToDomExceptionName(code);

  const nativeErrorCode =
    typeof record?.nativeErrorCode === 'number' && Number.isFinite(record.nativeErrorCode)
      ? record.nativeErrorCode
      : undefined;
  const nativeErrorDomain =
    typeof record?.nativeErrorDomain === 'string' && record.nativeErrorDomain.length > 0
      ? record.nativeErrorDomain
      : undefined;

  return new MacOsPasskeyNativeError(rawMessage, {
    code,
    domExceptionName,
    nativeErrorCode,
    nativeErrorDomain,
  });
}

function normalizeBuffer(input: MacOsBinaryInput): Buffer {
  if (Buffer.isBuffer(input)) {
    return input;
  }
  if (input instanceof Uint8Array) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  return Buffer.from(new Uint8Array(input));
}

function normalizeAuthorizationState(value: unknown): MacOsPasskeyAuthorizationState {
  if (
    value === 'authorized' ||
    value === 'denied' ||
    value === 'notDetermined' ||
    value === 'unsupported'
  ) {
    return value;
  }
  return 'unsupported';
}

function normalizeAttachment(value: unknown): MacOsPasskeyAttachment {
  return value === 'cross-platform' ? 'cross-platform' : 'platform';
}

/**
 * Resolves `tilde-passkey-macos.node` across dev (`apps/desktop/dist/native/...`)
 * and packaged `Tilde.app` (`process.resourcesPath/app/dist/native/...`,
 * `app.asar.unpacked/dist/native/...`, `resources/native/...`) layouts.
 */
export function resolveMacOsPasskeyAddonPath(
  options: ResolveMacOsPasskeyAddonPathOptions = {},
): string | null {
  const fileExists = options.fileExists ?? ((p: string) => fs.existsSync(p));
  const env = options.env ?? process.env;
  const resourcesPath =
    options.resourcesPath ??
    (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;

  const candidates: string[] = [];
  if (options.addonPath) {
    candidates.push(options.addonPath);
  }
  if (env[MACOS_PASSKEY_ADDON_PATH_ENV]) {
    candidates.push(env[MACOS_PASSKEY_ADDON_PATH_ENV]!);
  }
  if (resourcesPath) {
    candidates.push(
      path.join(resourcesPath, 'app', 'dist', 'native', MACOS_PASSKEY_ADDON_FILENAME),
      path.join(
        resourcesPath,
        'app.asar.unpacked',
        'dist',
        'native',
        MACOS_PASSKEY_ADDON_FILENAME,
      ),
      path.join(resourcesPath, 'native', MACOS_PASSKEY_ADDON_FILENAME),
      path.join(resourcesPath, MACOS_PASSKEY_ADDON_FILENAME),
    );
  }

  const moduleDir = typeof __dirname === 'string' && __dirname.length > 0 ? __dirname : null;
  if (moduleDir) {
    candidates.push(
      path.resolve(moduleDir, '../native', MACOS_PASSKEY_ADDON_FILENAME),
      path.resolve(moduleDir, '../../dist/native', MACOS_PASSKEY_ADDON_FILENAME),
    );
  }
  candidates.push(
    path.resolve(process.cwd(), 'apps/desktop/dist/native', MACOS_PASSKEY_ADDON_FILENAME),
    path.resolve(process.cwd(), 'dist/native', MACOS_PASSKEY_ADDON_FILENAME),
  );

  for (const candidate of candidates) {
    if (candidate && fileExists(candidate)) {
      return candidate;
    }
  }
  return null;
}

function defaultLoadAddon(resolvedPath: string): RawMacOsPasskeyAddon {
  if (typeof require === 'function') {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require(resolvedPath) as RawMacOsPasskeyAddon;
  }
  const esmRequire = createRequire(resolvedPath);
  return esmRequire(resolvedPath) as RawMacOsPasskeyAddon;
}

function isValidAddonShape(candidate: unknown): candidate is RawMacOsPasskeyAddon {
  if (!candidate || typeof candidate !== 'object') {
    return false;
  }
  const obj = candidate as Record<string, unknown>;
  return (
    typeof obj.getCapability === 'function' &&
    typeof obj.requestAuthorization === 'function' &&
    typeof obj.listPlatformCredentials === 'function' &&
    typeof obj.performAssertion === 'function' &&
    typeof obj.performRegistration === 'function' &&
    typeof obj.cancel === 'function'
  );
}

/**
 * Safe typed wrapper around Tilde's macOS `AuthenticationServices` N-API addon.
 *
 * Gracefully degrades when running on non-macOS platforms, when the native
 * `.node` addon has not been built, or when the process lacks Apple's
 * `com.apple.developer.web-browser.public-key-credential` entitlement.
 */
export class MacOsPasskeyNativeAdapter {
  private readonly platform: NodeJS.Platform;
  private readonly addon: RawMacOsPasskeyAddon | null;
  readonly resolvedAddonPath: string | null;
  private readonly loadError: Error | null;

  constructor(options: MacOsPasskeyNativeAdapterOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.addon = null;
    this.resolvedAddonPath = null;
    this.loadError = null;

    if (this.platform !== 'darwin') {
      return;
    }

    const resolvedPath = resolveMacOsPasskeyAddonPath(options);
    this.resolvedAddonPath = resolvedPath;

    if (!resolvedPath) {
      return;
    }

    const loader = options.loadAddon ?? defaultLoadAddon;
    try {
      const loaded = loader(resolvedPath);
      if (isValidAddonShape(loaded)) {
        this.addon = loaded;
      } else {
        this.loadError = new Error(
          `Native passkey addon at ${resolvedPath} is missing required N-API exports.`,
        );
      }
    } catch (error) {
      this.loadError = error instanceof Error ? error : new Error(String(error));
    }
  }

  getLoadError(): Error | null {
    return this.loadError;
  }

  getCapability(): MacOsPasskeyCapability {
    if (!this.addon) {
      return {
        loaded: false,
        macosSupported: this.platform === 'darwin',
        entitled: false,
        authorizationState: 'unsupported',
      };
    }

    try {
      const raw = this.addon.getCapability();
      const macosSupported = Boolean(raw?.macosSupported);
      const entitled = Boolean(raw?.entitled);
      return {
        loaded: Boolean(raw?.loaded ?? true),
        macosSupported,
        entitled,
        authorizationState:
          macosSupported && entitled
            ? normalizeAuthorizationState(raw?.authorizationState)
            : 'unsupported',
      };
    } catch {
      return {
        loaded: false,
        macosSupported: this.platform === 'darwin',
        entitled: false,
        authorizationState: 'unsupported',
      };
    }
  }

  private requireLoadedAddon(): RawMacOsPasskeyAddon {
    if (!this.addon) {
      throw new MacOsPasskeyNativeError(
        this.platform !== 'darwin'
          ? 'Native macOS passkeys are only supported on macOS.'
          : 'Native macOS passkey addon (tilde-passkey-macos.node) is not loaded.',
        { code: 'not-supported', domExceptionName: 'NotSupportedError' },
      );
    }
    return this.addon;
  }

  async requestAuthorization(): Promise<MacOsPasskeyResolvedAuthorizationState> {
    const addon = this.requireLoadedAddon();
    try {
      const state = await addon.requestAuthorization();
      if (state === 'authorized' || state === 'denied' || state === 'notDetermined') {
        return state;
      }
      throw new MacOsPasskeyNativeError(
        `Unexpected authorization state returned by macOS native addon: "${String(state)}".`,
        { code: 'failed', domExceptionName: 'NotAllowedError' },
      );
    } catch (error) {
      throw normalizeMacOsPasskeyError(error);
    }
  }

  async listPlatformCredentials(rpId: string): Promise<MacOsPlatformCredentialSummary[]> {
    const cleanRpId = typeof rpId === 'string' ? rpId.trim() : '';
    if (!cleanRpId) {
      throw new MacOsPasskeyNativeError(
        'listPlatformCredentials requires a non-empty relying party ID.',
        { code: 'invalid-argument', domExceptionName: 'TypeError' },
      );
    }

    const addon = this.requireLoadedAddon();
    try {
      const rawItems = await addon.listPlatformCredentials(cleanRpId);
      if (!Array.isArray(rawItems)) {
        return [];
      }
      return rawItems
        .filter((item): item is MacOsPlatformCredentialSummary =>
          Boolean(item && typeof item === 'object' && typeof item.credentialId === 'string'),
        )
        .map((item) => ({
          credentialId: item.credentialId,
          userHandle: typeof item.userHandle === 'string' ? item.userHandle : '',
          name: typeof item.name === 'string' ? item.name : '',
          relyingParty:
            typeof item.relyingParty === 'string' && item.relyingParty.length > 0
              ? item.relyingParty
              : cleanRpId,
        }));
    } catch (error) {
      throw normalizeMacOsPasskeyError(error);
    }
  }

  async performAssertion(request: MacOsAssertionRequest): Promise<MacOsAssertionResult> {
    const requestId = typeof request.requestId === 'string' ? request.requestId.trim() : '';
    const rpId = typeof request.rpId === 'string' ? request.rpId.trim() : '';
    const origin = typeof request.origin === 'string' ? request.origin.trim() : '';
    const challenge = normalizeBuffer(request.challenge);

    if (!requestId || !rpId || !origin || challenge.length === 0) {
      throw new MacOsPasskeyNativeError(
        'performAssertion requires non-empty requestId, rpId, origin, and challenge.',
        { code: 'invalid-argument', domExceptionName: 'TypeError' },
      );
    }

    const addon = this.requireLoadedAddon();
    const rawOptions: RawMacOsAssertionOptions = {
      requestId,
      rpId,
      origin,
      ...(request.topOrigin !== undefined ? { topOrigin: request.topOrigin } : {}),
      ...(request.crossOrigin !== undefined ? { crossOrigin: Boolean(request.crossOrigin) } : {}),
      challenge,
      ...(request.allowCredentialIds
        ? {
            allowCredentialIds: request.allowCredentialIds
              .map((id) => normalizeBuffer(id))
              .filter((buf) => buf.length > 0),
          }
        : {}),
      ...(request.userVerification ? { userVerification: request.userVerification } : {}),
      nativeWindowHandle: normalizeBuffer(request.nativeWindowHandle),
    };

    try {
      const res = await addon.performAssertion(rawOptions);
      return {
        credentialId: normalizeBuffer(res.credentialId),
        rawClientDataJSON: normalizeBuffer(res.rawClientDataJSON),
        rawAuthenticatorData: normalizeBuffer(res.rawAuthenticatorData),
        signature: normalizeBuffer(res.signature),
        userID:
          res.userID !== null && res.userID !== undefined
            ? normalizeBuffer(res.userID)
            : null,
        attachment: normalizeAttachment(res.attachment),
      };
    } catch (error) {
      throw normalizeMacOsPasskeyError(error);
    }
  }

  async performRegistration(
    request: MacOsRegistrationRequest,
  ): Promise<MacOsRegistrationResult> {
    const requestId = typeof request.requestId === 'string' ? request.requestId.trim() : '';
    const rpId = typeof request.rpId === 'string' ? request.rpId.trim() : '';
    const origin = typeof request.origin === 'string' ? request.origin.trim() : '';
    const challenge = normalizeBuffer(request.challenge);
    const userId = normalizeBuffer(request.userId);

    if (!requestId || !rpId || !origin || challenge.length === 0 || userId.length === 0) {
      throw new MacOsPasskeyNativeError(
        'performRegistration requires non-empty requestId, rpId, origin, challenge, and userId.',
        { code: 'invalid-argument', domExceptionName: 'TypeError' },
      );
    }

    const addon = this.requireLoadedAddon();
    const rawOptions: RawMacOsRegistrationOptions = {
      requestId,
      rpId,
      origin,
      ...(request.topOrigin !== undefined ? { topOrigin: request.topOrigin } : {}),
      ...(request.crossOrigin !== undefined ? { crossOrigin: Boolean(request.crossOrigin) } : {}),
      challenge,
      userName: request.userName,
      ...(request.userDisplayName !== undefined
        ? { userDisplayName: request.userDisplayName }
        : {}),
      userId,
      ...(request.excludeCredentialIds
        ? {
            excludeCredentialIds: request.excludeCredentialIds
              .map((id) => normalizeBuffer(id))
              .filter((buf) => buf.length > 0),
          }
        : {}),
      ...(request.attestation ? { attestation: request.attestation } : {}),
      ...(request.userVerification ? { userVerification: request.userVerification } : {}),
      nativeWindowHandle: normalizeBuffer(request.nativeWindowHandle),
    };

    try {
      const res = await addon.performRegistration(rawOptions);
      return {
        credentialId: normalizeBuffer(res.credentialId),
        rawClientDataJSON: normalizeBuffer(res.rawClientDataJSON),
        rawAttestationObject: normalizeBuffer(res.rawAttestationObject),
        attachment: normalizeAttachment(res.attachment),
      };
    } catch (error) {
      throw normalizeMacOsPasskeyError(error);
    }
  }

  cancel(requestId: string): boolean {
    if (!this.addon || typeof requestId !== 'string' || !requestId.trim()) {
      return false;
    }
    try {
      return Boolean(this.addon.cancel(requestId.trim()));
    } catch {
      return false;
    }
  }
}

export function createMacOsPasskeyNativeAdapter(
  options: MacOsPasskeyNativeAdapterOptions = {},
): MacOsPasskeyNativeAdapter {
  return new MacOsPasskeyNativeAdapter(options);
}

// ---------------------------------------------------------------------------
// Attestation Object / COSE Key / AuthenticatorData / WebAuthn Helpers
// ---------------------------------------------------------------------------

/**
 * Parses a raw CBOR WebAuthn `attestationObject` returned by macOS
 * `ASAuthorizationPlatformPublicKeyCredentialRegistration.rawAttestationObject`
 * into its `authenticatorData`, credential ID, COSE public key, SPKI DER
 * public key, COSE algorithm ID, and backup flags.
 */
export function parseMacOsAttestationObject(
  rawAttestationObject: MacOsBinaryInput,
): ParsedMacOsAttestationObject {
  const rawBytes = normalizeBuffer(rawAttestationObject);
  const decoded = cborDecode(rawBytes);
  if (!(decoded instanceof Map)) {
    throw new MacOsPasskeyNativeError(
      'Invalid macOS attestationObject: expected CBOR map.',
      { code: 'failed', domExceptionName: 'NotAllowedError' },
    );
  }

  const fmtVal = decoded.get('fmt');
  const authDataVal = decoded.get('authData');
  const attStmtVal = decoded.get('attStmt') ?? new Map<string, CborValue>();

  if (typeof fmtVal !== 'string' || !(authDataVal instanceof Uint8Array)) {
    throw new MacOsPasskeyNativeError(
      'Invalid macOS attestationObject: missing fmt or authData.',
      { code: 'failed', domExceptionName: 'NotAllowedError' },
    );
  }

  const authenticatorData = Buffer.from(
    authDataVal.buffer,
    authDataVal.byteOffset,
    authDataVal.byteLength,
  );
  if (authenticatorData.length < 37) {
    throw new MacOsPasskeyNativeError(
      `Invalid macOS authenticatorData: expected at least 37 bytes, got ${authenticatorData.length}.`,
      { code: 'failed', domExceptionName: 'NotAllowedError' },
    );
  }

  const rpIdHash = Buffer.from(authenticatorData.subarray(0, 32));
  const flags = authenticatorData[32]!;
  const signCount = authenticatorData.readUInt32BE(33);
  const hasAttestedCredentialData = (flags & 0x40) !== 0;
  const backupEligible = (flags & 0x08) !== 0;
  const backupState = (flags & 0x10) !== 0;

  let aaguid: Buffer | null = null;
  let credentialId: Buffer | null = null;
  let cosePublicKey: CborMap | null = null;
  let publicKeySpkiDer: Buffer | null = null;
  let publicKeyAlgorithm: number | null = null;

  if (hasAttestedCredentialData) {
    if (authenticatorData.length < 55) {
      throw new MacOsPasskeyNativeError(
        `Invalid macOS authenticatorData: AT flag set but length is only ${authenticatorData.length}.`,
        { code: 'failed', domExceptionName: 'NotAllowedError' },
      );
    }
    aaguid = Buffer.from(authenticatorData.subarray(37, 53));
    const credIdLen = authenticatorData.readUInt16BE(53);
    const credIdEnd = 55 + credIdLen;
    if (credIdLen === 0 || credIdEnd >= authenticatorData.length) {
      throw new MacOsPasskeyNativeError(
        `Invalid macOS authenticatorData credentialIdLength (${credIdLen}).`,
        { code: 'failed', domExceptionName: 'NotAllowedError' },
      );
    }
    credentialId = Buffer.from(authenticatorData.subarray(55, credIdEnd));

    const coseDecoded = cborDecodeFirst(authenticatorData, credIdEnd);
    if (!(coseDecoded.value instanceof Map)) {
      throw new MacOsPasskeyNativeError(
        'Invalid macOS authenticatorData: attested credential public key is not a CBOR map.',
        { code: 'failed', domExceptionName: 'NotAllowedError' },
      );
    }
    cosePublicKey = coseDecoded.value;
    const spki = cosePublicKeyToSpkiDer(cosePublicKey);
    publicKeySpkiDer = spki.spkiDer;
    publicKeyAlgorithm = spki.algorithm;
  }

  return {
    fmt: fmtVal,
    authenticatorData,
    attStmt: attStmtVal,
    rpIdHash,
    flags,
    signCount,
    aaguid,
    credentialId,
    cosePublicKey,
    publicKeySpkiDer,
    publicKeyAlgorithm,
    backupEligible,
    backupState,
  };
}

/**
 * Resolves the canonical WebAuthn `response.getTransports()` list for a
 * credential created via macOS `AuthenticationServices`.
 */
export function resolveMacOsCredentialTransports(
  attachment: MacOsPasskeyAttachment,
  options: { readonly backupEligible?: boolean } = {},
): readonly string[] {
  if (attachment === 'cross-platform') {
    return ['hybrid'];
  }
  return options.backupEligible === false ? ['internal'] : ['internal', 'hybrid'];
}

/**
 * Converts a native macOS `MacOsRegistrationResult` into a JSON-serializable
 * WebAuthn `PublicKeyCredential` registration payload suitable for IPC to a
 * renderer preload script.
 */
export function buildWebAuthnRegistrationPayload(
  result: MacOsRegistrationResult,
  options: { readonly credPropsRequested?: boolean; readonly residentKey?: boolean } = {},
): WebAuthnNativeRegistrationPayload {
  const parsed = parseMacOsAttestationObject(result.rawAttestationObject);
  const credentialIdBuf =
    result.credentialId.length > 0 ? result.credentialId : (parsed.credentialId ?? Buffer.alloc(0));
  const idB64Url = credentialIdBuf.toString('base64url');
  const transports = resolveMacOsCredentialTransports(result.attachment, {
    backupEligible: parsed.backupEligible,
  });

  const clientExtensionResults: Record<string, unknown> = {};
  if (options.credPropsRequested) {
    clientExtensionResults.credProps = {
      rk: options.residentKey !== undefined ? Boolean(options.residentKey) : true,
    };
  }

  return {
    id: idB64Url,
    rawId: idB64Url,
    type: 'public-key',
    authenticatorAttachment: result.attachment,
    response: {
      clientDataJSON: result.rawClientDataJSON.toString('base64url'),
      attestationObject: result.rawAttestationObject.toString('base64url'),
      authenticatorData: parsed.authenticatorData.toString('base64url'),
      publicKey: parsed.publicKeySpkiDer ? parsed.publicKeySpkiDer.toString('base64url') : null,
      publicKeyAlgorithm: parsed.publicKeyAlgorithm,
      transports,
    },
    clientExtensionResults,
  };
}

/**
 * Converts a native macOS `MacOsAssertionResult` into a JSON-serializable
 * WebAuthn `PublicKeyCredential` assertion payload suitable for IPC to a
 * renderer preload script.
 */
export function buildWebAuthnAssertionPayload(
  result: MacOsAssertionResult,
): WebAuthnNativeAssertionPayload {
  const idB64Url = result.credentialId.toString('base64url');
  return {
    id: idB64Url,
    rawId: idB64Url,
    type: 'public-key',
    authenticatorAttachment: result.attachment,
    response: {
      clientDataJSON: result.rawClientDataJSON.toString('base64url'),
      authenticatorData: result.rawAuthenticatorData.toString('base64url'),
      signature: result.signature.toString('base64url'),
      userHandle:
        result.userID && result.userID.length > 0
          ? result.userID.toString('base64url')
          : null,
    },
    clientExtensionResults: {},
  };
}
