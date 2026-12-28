/**
 * FIDO2 CTAP 2.2 Hybrid Transport (caBLEv2 QR Code) Protocol Engine for Tilde.
 *
 * Implements the full cross-device WebAuthn / Passkey protocol per FIDO CTAP 2.2
 * §11.4 and Chromium's `device/fido/cable/` reference implementation:
 *   - QR code `FIDO:/...` URI generation & chunked base-10 decoding
 *   - HKDF-SHA256 caBLEv2 key derivation (`EIDKey`, `TunnelID`, `PSK`)
 *   - Constant-time BLE advert trial decryption (HMAC-SHA256 + AES-256-ECB)
 *   - Assigned & SHA-256 hashed tunnel server domain decoding
 *   - Noise `Noise_KNpsk0_P256_AESGCM_SHA256` handshake (initiator & responder)
 *   - Padded AES-256-GCM traffic framing (`CableCrypter`)
 *   - Post-handshake `getInfo` + CTAP2 `makeCredential` / `getAssertion` /
 *     `getNextAssertion` ceremony encoding & response parsing (including COSE
 *     public key -> SPKI DER conversion)
 *   - Native macOS CoreBluetooth scanner subprocess driver (`tilde-ble-scanner`)
 *   - High-level `HybridWebAuthnSession` with deterministic teardown & injectable
 *     WebSocket / BLE factories for pure-Node testing.
 *
 * Pure Node.js / TypeScript: ZERO external npm dependencies and ZERO top-level
 * Electron imports.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  WebAuthnHybridStage,
  WebAuthnOperationKind,
} from '../shared/contract';
import {
  cborDecode,
  cborDecodeFirst,
  cborEncode,
  type CborMap,
  type CborValue,
} from './webauthn-cbor';

// ---------------------------------------------------------------------------
// Protocol Constants (CTAP 2.2 §11.4 / Chromium device/fido/cable)
// ---------------------------------------------------------------------------

export const FIDO_QR_PREFIX = 'FIDO:/';
export const FIDO_QR_CHUNK_SIZE = 7;
export const FIDO_QR_CHUNK_DIGITS = 17;
export const FIDO_QR_PARTIAL_CHUNK_DIGITS = [0, 3, 5, 8, 10, 13, 15] as const;

export const CABLE_ASSIGNED_DOMAINS = [
  'cable.ua5v.com', // 0: Google
  'cable.auth.com', // 1: Apple
] as const;

export const CABLE_KEY_PURPOSE_EID_KEY = 1;
export const CABLE_KEY_PURPOSE_TUNNEL_ID = 2;
export const CABLE_KEY_PURPOSE_PSK = 3;

export const CABLE_ADVERT_SIZE = 20;
export const CABLE_EID_SIZE = 16;
export const CABLE_NONCE_SIZE = 10;
export const CABLE_ROUTING_ID_SIZE = 3;
export const CABLE_TUNNEL_ID_SIZE = 16;
export const CABLE_QR_SECRET_SIZE = 16;
export const CABLE_PSK_SIZE = 32;
export const CABLE_EID_KEY_SIZE = 64;

export const CABLE_WEBSOCKET_SUBPROTOCOL = 'fido.cable';

export const NOISE_KNPSK0_PROTOCOL_NAME = 'Noise_KNpsk0_P256_AESGCM_SHA256';
/**
 * Prologue byte for `kKNpsk0` (QR-initiated) per Chromium `v2_handshake.cc`
 * (`HandshakeInitiator::BuildInitialMessage`: `prologue[0] = 1`).
 */
export const NOISE_PROLOGUE_QR = Buffer.from([0x01]);
export const P256_UNCOMPRESSED_PUBLIC_KEY_SIZE = 65;
export const P256_COMPRESSED_PUBLIC_KEY_SIZE = 33;
export const NOISE_HANDSHAKE_MESSAGE_SIZE = P256_UNCOMPRESSED_PUBLIC_KEY_SIZE + 16; // 81 bytes

export const CABLE_PADDING_GRANULARITY = 32;
export const CABLE_MAX_SEQUENCE = 0x00ff_ffff;

export const DEFAULT_HYBRID_TIMEOUT_MS = 180_000;

export const CablePayloadType = {
  Shutdown: 0,
  CTAP: 1,
  Update: 2,
  JSON: 3,
} as const;

export type CablePayloadTypeValue =
  (typeof CablePayloadType)[keyof typeof CablePayloadType];

export const CtapCommand = {
  MakeCredential: 0x01,
  GetAssertion: 0x02,
  GetNextAssertion: 0x03,
  GetInfo: 0x04,
} as const;

export const CtapStatus = {
  OK: 0x00,
  ERR_INVALID_COMMAND: 0x01,
  ERR_INVALID_PARAMETER: 0x02,
  ERR_INVALID_CBOR: 0x12,
  ERR_CREDENTIAL_EXCLUDED: 0x19,
  ERR_UNSUPPORTED_ALGORITHM: 0x26,
  ERR_KEEPALIVE_CANCEL: 0x27,
  ERR_OPERATION_DENIED: 0x2d,
  ERR_NO_CREDENTIALS: 0x2e,
  ERR_USER_ACTION_TIMEOUT: 0x2f,
  ERR_PIN_INVALID: 0x31,
  ERR_PIN_BLOCKED: 0x32,
  ERR_PIN_REQUIRED: 0x36,
  ERR_UV_BLOCKED: 0x3c,
  ERR_UV_INVALID: 0x3f,
} as const;

// ---------------------------------------------------------------------------
// Error Types
// ---------------------------------------------------------------------------

export type HybridDomExceptionName =
  | 'NotAllowedError'
  | 'InvalidStateError'
  | 'AbortError'
  | 'NotSupportedError'
  | 'UnknownError';

export type HybridWebAuthnErrorCode =
  | 'cancelled'
  | 'timeout'
  | 'bluetooth-permission'
  | 'bluetooth-off'
  | 'bluetooth-unavailable'
  | 'scanner-error'
  | 'tunnel-error'
  | 'handshake-failed'
  | 'protocol-error'
  | 'peer-shutdown'
  | 'ctap-error';

export class HybridWebAuthnError extends Error {
  readonly code: HybridWebAuthnErrorCode;
  readonly domExceptionName: HybridDomExceptionName;
  readonly ctapStatus?: number;

  constructor(
    message: string,
    options: {
      readonly code: HybridWebAuthnErrorCode;
      readonly domExceptionName?: HybridDomExceptionName;
      readonly ctapStatus?: number;
      readonly cause?: unknown;
    },
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'HybridWebAuthnError';
    this.code = options.code;
    this.domExceptionName = options.domExceptionName ?? 'NotAllowedError';
    if (options.ctapStatus !== undefined) {
      this.ctapStatus = options.ctapStatus;
    }
  }
}

export function mapCtapStatusToError(status: number): HybridWebAuthnError {
  const hex = `0x${status.toString(16).padStart(2, '0')}`;
  switch (status) {
    case CtapStatus.ERR_CREDENTIAL_EXCLUDED:
      return new HybridWebAuthnError(
        `Authenticator already has a matching credential (${hex})`,
        {
          code: 'ctap-error',
          domExceptionName: 'InvalidStateError',
          ctapStatus: status,
        },
      );
    case CtapStatus.ERR_OPERATION_DENIED:
    case CtapStatus.ERR_KEEPALIVE_CANCEL:
      return new HybridWebAuthnError(
        `Passkey operation was cancelled on the device (${hex})`,
        {
          code: 'ctap-error',
          domExceptionName: 'NotAllowedError',
          ctapStatus: status,
        },
      );
    case CtapStatus.ERR_NO_CREDENTIALS:
      return new HybridWebAuthnError(
        `No matching passkey found on the device (${hex})`,
        {
          code: 'ctap-error',
          domExceptionName: 'NotAllowedError',
          ctapStatus: status,
        },
      );
    case CtapStatus.ERR_USER_ACTION_TIMEOUT:
      return new HybridWebAuthnError(
        `Passkey confirmation timed out on the device (${hex})`,
        {
          code: 'ctap-error',
          domExceptionName: 'NotAllowedError',
          ctapStatus: status,
        },
      );
    case CtapStatus.ERR_UNSUPPORTED_ALGORITHM:
      return new HybridWebAuthnError(
        `Authenticator does not support any requested algorithm (${hex})`,
        {
          code: 'ctap-error',
          domExceptionName: 'NotSupportedError',
          ctapStatus: status,
        },
      );
    default:
      return new HybridWebAuthnError(`Authenticator returned CTAP2 error ${hex}`, {
        code: 'ctap-error',
        domExceptionName: 'NotAllowedError',
        ctapStatus: status,
      });
  }
}

// ---------------------------------------------------------------------------
// Binary / Encoding Utilities
// ---------------------------------------------------------------------------

export type BinaryInput = Uint8Array | ArrayBuffer | string;

export function toBuffer(input: Uint8Array | ArrayBuffer): Buffer {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  return Buffer.from(new Uint8Array(input));
}

export function toBase64Url(input: BinaryInput): string {
  if (typeof input === 'string') {
    return input.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }
  return toBuffer(input).toString('base64url');
}

export function fromBase64Url(input: BinaryInput): Buffer {
  if (typeof input === 'string') {
    const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (normalized.length % 4)) % 4;
    return Buffer.from(normalized + '='.repeat(padLen), 'base64');
  }
  return Buffer.from(toBuffer(input));
}

export function normalizeP256PrivateKey(raw: Uint8Array): Buffer {
  const buf = toBuffer(raw);
  if (buf.length === 0 || buf.length > 32) {
    throw new Error(`Invalid P-256 private key length: ${buf.length}`);
  }
  if (buf.length === 32) return Buffer.from(buf);
  const padded = Buffer.alloc(32, 0);
  buf.copy(padded, 32 - buf.length);
  return padded;
}

export function decompressP256PublicKey(key: Uint8Array): Buffer {
  const buf = toBuffer(key);
  if (buf.length === P256_UNCOMPRESSED_PUBLIC_KEY_SIZE && buf[0] === 0x04) {
    return Buffer.from(buf);
  }
  if (
    buf.length === P256_COMPRESSED_PUBLIC_KEY_SIZE &&
    (buf[0] === 0x02 || buf[0] === 0x03)
  ) {
    const converted = crypto.ECDH.convertKey(
      buf,
      'prime256v1',
      undefined,
      undefined,
      'uncompressed',
    );
    return toBuffer(converted as Buffer);
  }
  throw new Error(`Invalid P-256 public key format (${buf.length} bytes)`);
}

function generateP256Keypair(privateKeyOverride?: Uint8Array): {
  privateKey: Buffer;
  publicKeyCompressed: Buffer;
  publicKeyUncompressed: Buffer;
} {
  const ecdh = crypto.createECDH('prime256v1');
  if (privateKeyOverride) {
    ecdh.setPrivateKey(normalizeP256PrivateKey(privateKeyOverride));
  } else {
    ecdh.generateKeys();
  }
  const privateKey = normalizeP256PrivateKey(ecdh.getPrivateKey());
  const publicKeyCompressed = Buffer.from(ecdh.getPublicKey(undefined, 'compressed'));
  const publicKeyUncompressed = Buffer.from(ecdh.getPublicKey(undefined, 'uncompressed'));
  return { privateKey, publicKeyCompressed, publicKeyUncompressed };
}

function computeP256EcdhSecret(
  privateKey: Uint8Array,
  peerPublicKeyUncompressed: Uint8Array,
): Buffer {
  const peerBuf = toBuffer(peerPublicKeyUncompressed);
  if (peerBuf.length !== P256_UNCOMPRESSED_PUBLIC_KEY_SIZE || peerBuf[0] !== 0x04) {
    throw new HybridWebAuthnError('Peer P-256 public key must be 65-byte uncompressed X9.62', {
      code: 'handshake-failed',
      domExceptionName: 'NotAllowedError',
    });
  }
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(normalizeP256PrivateKey(privateKey));
  let secret: Buffer;
  try {
    secret = ecdh.computeSecret(peerBuf);
  } catch (error) {
    throw new HybridWebAuthnError('Peer P-256 point is not valid on curve', {
      code: 'handshake-failed',
      domExceptionName: 'NotAllowedError',
      cause: error,
    });
  }
  if (secret.length !== 32) {
    const padded = Buffer.alloc(32, 0);
    secret.copy(padded, 32 - secret.length);
    return padded;
  }
  return secret;
}

// ---------------------------------------------------------------------------
// QR Code URI Generation & Decoding (CTAP 2.2 §11.4.2)
// ---------------------------------------------------------------------------

/**
 * Encodes raw CBOR bytes into a `FIDO:/...` QR URI using FIDO CTAP 2.2 §11.4.2
 * chunked little-endian base-10 encoding (`CHUNK_SIZE = 7`, `CHUNK_DIGITS = 17`,
 * `PARTIAL_CHUNK_DIGITS = [0, 3, 5, 8, 10, 13, 15]`).
 */
export function encodeFidoQrUri(cborBytes: Uint8Array): string {
  const bytes = toBuffer(cborBytes);
  let digits = '';
  for (let offset = 0; offset < bytes.length; offset += FIDO_QR_CHUNK_SIZE) {
    const chunkLen = Math.min(FIDO_QR_CHUNK_SIZE, bytes.length - offset);
    let value = 0n;
    for (let i = chunkLen - 1; i >= 0; i--) {
      value = (value << 8n) | BigInt(bytes[offset + i]!);
    }
    const width =
      chunkLen === FIDO_QR_CHUNK_SIZE
        ? FIDO_QR_CHUNK_DIGITS
        : FIDO_QR_PARTIAL_CHUNK_DIGITS[chunkLen]!;
    digits += value.toString(10).padStart(width, '0');
  }
  return `${FIDO_QR_PREFIX}${digits}`;
}

/**
 * Decodes a `FIDO:/...` QR URI back into its raw CBOR bytes.
 */
export function decodeFidoQrUri(uri: string): Buffer {
  if (typeof uri !== 'string' || !uri.toUpperCase().startsWith(FIDO_QR_PREFIX)) {
    throw new HybridWebAuthnError('Invalid FIDO QR URI: missing FIDO:/ prefix', {
      code: 'protocol-error',
    });
  }
  const digits = uri.slice(FIDO_QR_PREFIX.length);
  if (digits.length === 0 || !/^\d+$/.test(digits)) {
    throw new HybridWebAuthnError('Invalid FIDO QR URI: payload must contain only digits', {
      code: 'protocol-error',
    });
  }

  const fullChunks = Math.floor(digits.length / FIDO_QR_CHUNK_DIGITS);
  const remDigits = digits.length % FIDO_QR_CHUNK_DIGITS;
  const remBytes = FIDO_QR_PARTIAL_CHUNK_DIGITS.indexOf(
    remDigits as (typeof FIDO_QR_PARTIAL_CHUNK_DIGITS)[number],
  );
  if (remBytes === -1) {
    throw new HybridWebAuthnError(
      `Invalid FIDO QR URI: trailing digit count ${remDigits} does not match CTAP 2.2 partial chunk table`,
      { code: 'protocol-error' },
    );
  }

  const totalBytes = fullChunks * FIDO_QR_CHUNK_SIZE + remBytes;
  const out = Buffer.alloc(totalBytes);
  let byteOffset = 0;

  for (let c = 0; c < fullChunks; c++) {
    const start = c * FIDO_QR_CHUNK_DIGITS;
    let val = BigInt(digits.slice(start, start + FIDO_QR_CHUNK_DIGITS));
    if (val >= 1n << 56n) {
      throw new HybridWebAuthnError('Invalid FIDO QR URI: 7-byte chunk overflow', {
        code: 'protocol-error',
      });
    }
    for (let i = 0; i < FIDO_QR_CHUNK_SIZE; i++) {
      out[byteOffset + i] = Number(val & 0xffn);
      val >>= 8n;
    }
    byteOffset += FIDO_QR_CHUNK_SIZE;
  }

  if (remBytes > 0) {
    let val = BigInt(digits.slice(fullChunks * FIDO_QR_CHUNK_DIGITS));
    if (val >= 1n << BigInt(remBytes * 8)) {
      throw new HybridWebAuthnError('Invalid FIDO QR URI: partial chunk overflow', {
        code: 'protocol-error',
      });
    }
    for (let i = 0; i < remBytes; i++) {
      out[byteOffset + i] = Number(val & 0xffn);
      val >>= 8n;
    }
  }

  return out;
}

export interface GenerateHybridQrOptions {
  readonly operation?: WebAuthnOperationKind;
  readonly nowSeconds?: number;
  readonly numAssignedDomains?: number;
  readonly supportsStateAssisted?: boolean;
  readonly privateKey?: Uint8Array;
  readonly qrSecret?: Uint8Array;
}

export interface HybridQrData {
  readonly uri: string;
  readonly cborPayload: Buffer;
  readonly qrSecret: Buffer;
  readonly privateKey: Buffer;
  readonly publicKeyCompressed: Buffer;
  readonly publicKeyUncompressed: Buffer;
  readonly tunnelId: Buffer;
  readonly eidKey: Buffer;
  readonly operation: WebAuthnOperationKind;
  readonly createdAtSeconds: number;
}

/**
 * Generates an ephemeral CTAP 2.2 caBLEv2 QR keypair, secret, CBOR map, and
 * `FIDO:/...` QR URI.
 */
export function generateHybridQrData(
  options: GenerateHybridQrOptions = {},
): HybridQrData {
  const operation: WebAuthnOperationKind = options.operation ?? 'get';
  const createdAtSeconds =
    options.nowSeconds !== undefined
      ? Math.floor(options.nowSeconds)
      : Math.floor(Date.now() / 1000);
  const numAssignedDomains = options.numAssignedDomains ?? CABLE_ASSIGNED_DOMAINS.length;
  const supportsStateAssisted = options.supportsStateAssisted ?? false;

  const { privateKey, publicKeyCompressed, publicKeyUncompressed } = generateP256Keypair(
    options.privateKey,
  );
  const qrSecret = options.qrSecret
    ? Buffer.from(toBuffer(options.qrSecret))
    : crypto.randomBytes(CABLE_QR_SECRET_SIZE);
  if (qrSecret.length !== CABLE_QR_SECRET_SIZE) {
    throw new Error(`qrSecret must be ${CABLE_QR_SECRET_SIZE} bytes, got ${qrSecret.length}`);
  }

  const qrMap = new Map<number, CborValue>([
    [0, publicKeyCompressed],
    [1, qrSecret],
    [2, numAssignedDomains],
    [3, createdAtSeconds],
    [4, supportsStateAssisted],
    [5, operation === 'create' ? 'mc' : 'ga'],
  ]);

  const cborPayload = cborEncode(qrMap);
  const uri = encodeFidoQrUri(cborPayload);
  const eidKey = deriveCableKey(qrSecret, null, CABLE_KEY_PURPOSE_EID_KEY, CABLE_EID_KEY_SIZE);
  const tunnelId = deriveCableKey(
    qrSecret,
    null,
    CABLE_KEY_PURPOSE_TUNNEL_ID,
    CABLE_TUNNEL_ID_SIZE,
  );

  return {
    uri,
    cborPayload,
    qrSecret,
    privateKey,
    publicKeyCompressed,
    publicKeyUncompressed,
    tunnelId,
    eidKey,
    operation,
    createdAtSeconds,
  };
}

// ---------------------------------------------------------------------------
// HKDF-SHA256 Key Derivation, Tunnel Domain Decoding & BLE Advert Crypto
// ---------------------------------------------------------------------------

/**
 * Derives a caBLEv2 key using HKDF-SHA256 per Chromium `v2_handshake.cc` (`Derive`)
 * and CTAP 2.2 §11.4:
 * `HKDF-SHA256(ikm = secret, salt = salt ?? empty, info = uint32_le(purpose), len = length)`.
 */
export function deriveCableKey(
  secret: Uint8Array,
  salt: Uint8Array | null | undefined,
  purpose: number,
  length: number,
): Buffer {
  const info = Buffer.alloc(4);
  info.writeUInt32LE(purpose >>> 0, 0);
  const derived = crypto.hkdfSync(
    'sha256',
    toBuffer(secret),
    salt ? toBuffer(salt) : Buffer.alloc(0),
    info,
    length,
  );
  return Buffer.from(derived);
}

const TUNNEL_DOMAIN_HASH_PREFIX = Buffer.from('caBLEv2 tunnel server domain', 'ascii');
const TUNNEL_DOMAIN_BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const TUNNEL_DOMAIN_TLDS = ['.com', '.org', '.net', '.info'] as const;

/**
 * Decodes a 16-bit encoded tunnel server domain ID per CTAP 2.2 §11.4.4 and
 * Chromium `tunnelserver::DecodeDomain`:
 * - `0` -> `'cable.ua5v.com'`
 * - `1` -> `'cable.auth.com'`
 * - `2..255` -> `null` (unknown assigned domain)
 * - `>= 256` -> SHA-256(`"caBLEv2 tunnel server domain"` || uint16_le(encoded) || 0x00)
 *               -> uint64_le -> bottom 2 bits TLD + base32 label -> `cable.<label><tld>`.
 */
export function decodeTunnelServerDomain(encoded: number): string | null {
  if (!Number.isInteger(encoded) || encoded < 0 || encoded > 0xffff) {
    return null;
  }
  if (encoded < 256) {
    return CABLE_ASSIGNED_DOMAINS[encoded] ?? null;
  }

  // Exact Chromium v2_handshake.cc 31-byte input:
  // [28-byte ASCII prefix][2-byte LE uint16][1 trailing 0x00 byte]
  const templ = Buffer.alloc(TUNNEL_DOMAIN_HASH_PREFIX.length + 3, 0);
  TUNNEL_DOMAIN_HASH_PREFIX.copy(templ, 0);
  templ.writeUInt16LE(encoded, TUNNEL_DOMAIN_HASH_PREFIX.length);
  // templ[30] is already 0x00

  const digest = crypto.createHash('sha256').update(templ).digest();
  let val = digest.readBigUInt64LE(0);
  const tld = TUNNEL_DOMAIN_TLDS[Number(val & 3n)]!;
  val >>= 2n;

  let label = '';
  while (val !== 0n) {
    label += TUNNEL_DOMAIN_BASE32_ALPHABET[Number(val & 31n)]!;
    val >>= 5n;
  }
  return `cable.${label}${tld}`;
}

export function buildCableTunnelUrl(
  domain: string,
  routingId: Uint8Array,
  tunnelId: Uint8Array,
): string {
  const routingHex = toBuffer(routingId).toString('hex').toUpperCase();
  const tunnelHex = toBuffer(tunnelId).toString('hex').toUpperCase();
  return `wss://${domain}/cable/connect/${routingHex}/${tunnelHex}`;
}

export interface BleAdvertComponents {
  readonly nonce: Uint8Array;
  readonly routingId: Uint8Array;
  readonly encodedDomain: number;
  readonly flags?: number;
}

/**
 * Encrypts a 16-byte caBLEv2 EID into a 20-byte BLE advert (`ciphertext16 || tag4`)
 * using `deriveCableKey(qrSecret, null, 1, 64)`. Useful for mock authenticators & tests.
 */
export function encryptBleAdvert(
  qrSecret: Uint8Array,
  components: BleAdvertComponents,
): { readonly advert: Buffer; readonly decryptedEid: Buffer } {
  const nonce = toBuffer(components.nonce);
  const routingId = toBuffer(components.routingId);
  if (nonce.length !== CABLE_NONCE_SIZE) {
    throw new Error(`BLE advert nonce must be ${CABLE_NONCE_SIZE} bytes`);
  }
  if (routingId.length !== CABLE_ROUTING_ID_SIZE) {
    throw new Error(`BLE advert routingId must be ${CABLE_ROUTING_ID_SIZE} bytes`);
  }
  if (
    !Number.isInteger(components.encodedDomain) ||
    components.encodedDomain < 0 ||
    components.encodedDomain > 0xffff
  ) {
    throw new Error(`Invalid encoded tunnel domain: ${components.encodedDomain}`);
  }

  const decryptedEid = Buffer.alloc(CABLE_EID_SIZE, 0);
  decryptedEid[0] = (components.flags ?? 0x00) & 0xff;
  nonce.copy(decryptedEid, 1);
  routingId.copy(decryptedEid, 11);
  decryptedEid.writeUInt16LE(components.encodedDomain, 14);

  const eidKey = deriveCableKey(qrSecret, null, CABLE_KEY_PURPOSE_EID_KEY, CABLE_EID_KEY_SIZE);
  const aesKey = eidKey.subarray(0, 32);
  const hmacKey = eidKey.subarray(32, 64);

  const cipher = crypto.createCipheriv('aes-256-ecb', aesKey, null);
  cipher.setAutoPadding(false);
  const ciphertext = Buffer.concat([cipher.update(decryptedEid), cipher.final()]);
  const tag = crypto.createHmac('sha256', hmacKey).update(ciphertext).digest().subarray(0, 4);

  return {
    advert: Buffer.concat([ciphertext, tag]),
    decryptedEid,
  };
}

export interface DecryptedBleAdvert {
  readonly decryptedEid: Buffer;
  readonly nonce: Buffer;
  readonly routingId: Buffer;
  readonly encodedDomain: number;
  readonly tunnelDomain: string;
  readonly tunnelId: Buffer;
  readonly tunnelUrl: string;
  readonly psk: Buffer;
}

/**
 * Trial-decrypts a 20-byte BLE service-data advert against `qrSecret`.
 * Returns `null` if HMAC verification fails, reserved byte != 0x00, or domain is unknown.
 */
export function trialDecryptBleAdvert(
  qrSecret: Uint8Array,
  advertBytes: Uint8Array,
): DecryptedBleAdvert | null {
  const advert = toBuffer(advertBytes);
  if (advert.length !== CABLE_ADVERT_SIZE) {
    return null;
  }

  const eidKey = deriveCableKey(qrSecret, null, CABLE_KEY_PURPOSE_EID_KEY, CABLE_EID_KEY_SIZE);
  const aesKey = eidKey.subarray(0, 32);
  const hmacKey = eidKey.subarray(32, 64);

  const ciphertext = advert.subarray(0, 16);
  const tag = advert.subarray(16, 20);
  const expectedTag = crypto
    .createHmac('sha256', hmacKey)
    .update(ciphertext)
    .digest()
    .subarray(0, 4);

  if (!crypto.timingSafeEqual(expectedTag, tag)) {
    return null;
  }

  const decipher = crypto.createDecipheriv('aes-256-ecb', aesKey, null);
  decipher.setAutoPadding(false);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  if (plaintext.length !== CABLE_EID_SIZE || plaintext[0] !== 0x00) {
    return null;
  }

  const nonce = Buffer.from(plaintext.subarray(1, 11));
  const routingId = Buffer.from(plaintext.subarray(11, 14));
  const encodedDomain = plaintext.readUInt16LE(14);
  const tunnelDomain = decodeTunnelServerDomain(encodedDomain);
  if (!tunnelDomain) {
    return null;
  }

  const tunnelId = deriveCableKey(
    qrSecret,
    null,
    CABLE_KEY_PURPOSE_TUNNEL_ID,
    CABLE_TUNNEL_ID_SIZE,
  );
  // Per Chromium fido_tunnel_device.cc: PSK salt is the full 16-byte decrypted EID plaintext.
  const psk = deriveCableKey(qrSecret, plaintext, CABLE_KEY_PURPOSE_PSK, CABLE_PSK_SIZE);
  const tunnelUrl = buildCableTunnelUrl(tunnelDomain, routingId, tunnelId);

  return {
    decryptedEid: plaintext,
    nonce,
    routingId,
    encodedDomain,
    tunnelDomain,
    tunnelId,
    tunnelUrl,
    psk,
  };
}

// ---------------------------------------------------------------------------
// Noise KNpsk0 Handshake & Padded Traffic Crypter (Chromium noise.cc / v2_handshake.cc)
// ---------------------------------------------------------------------------

function noiseHkdf(chainingKey: Buffer, ikm: Uint8Array, numOutputs: 2 | 3): Buffer[] {
  const raw = Buffer.from(
    crypto.hkdfSync('sha256', toBuffer(ikm), chainingKey, Buffer.alloc(0), 32 * numOutputs),
  );
  const parts: Buffer[] = [];
  for (let i = 0; i < numOutputs; i++) {
    parts.push(Buffer.from(raw.subarray(i * 32, (i + 1) * 32)));
  }
  return parts;
}

class NoiseSymmetricState {
  private chainingKey: Buffer;
  private h: Buffer;
  private symmetricKey: Buffer | null = null;
  private symmetricNonce = 0;

  constructor(protocolName: string) {
    const nameBytes = Buffer.from(protocolName, 'ascii');
    if (nameBytes.length <= 32) {
      const padded = Buffer.alloc(32, 0);
      nameBytes.copy(padded, 0);
      this.chainingKey = padded;
    } else {
      this.chainingKey = crypto.createHash('sha256').update(nameBytes).digest();
    }
    this.h = Buffer.from(this.chainingKey);
  }

  get handshakeHash(): Buffer {
    return Buffer.from(this.h);
  }

  mixHash(data: Uint8Array): void {
    this.h = crypto
      .createHash('sha256')
      .update(this.h)
      .update(toBuffer(data))
      .digest();
  }

  mixKey(ikm: Uint8Array): void {
    const [nextCk, tempK] = noiseHkdf(this.chainingKey, ikm, 2);
    this.chainingKey = nextCk!;
    this.initializeKey(tempK!);
  }

  mixKeyAndHash(ikm: Uint8Array): void {
    const [nextCk, tempH, tempK] = noiseHkdf(this.chainingKey, ikm, 3);
    this.chainingKey = nextCk!;
    this.mixHash(tempH!);
    this.initializeKey(tempK!);
  }

  private initializeKey(key: Buffer): void {
    this.symmetricKey = Buffer.from(key);
    this.symmetricNonce = 0;
  }

  private nextHandshakeNonce(): Buffer {
    // Per Chromium device/fido/cable/noise.cc: first 4 bytes are big-endian symmetric_nonce_, rest zero.
    const nonce = Buffer.alloc(12, 0);
    nonce.writeUInt32BE(this.symmetricNonce >>> 0, 0);
    this.symmetricNonce += 1;
    return nonce;
  }

  encryptAndHash(plaintext: Uint8Array): Buffer {
    if (!this.symmetricKey) {
      throw new HybridWebAuthnError('Noise symmetric key not initialized', {
        code: 'handshake-failed',
      });
    }
    const nonce = this.nextHandshakeNonce();
    const cipher = crypto.createCipheriv('aes-256-gcm', this.symmetricKey, nonce);
    cipher.setAAD(this.h);
    const enc = Buffer.concat([cipher.update(toBuffer(plaintext)), cipher.final()]);
    const tag = cipher.getAuthTag();
    const ciphertext = Buffer.concat([enc, tag]);
    this.mixHash(ciphertext);
    return ciphertext;
  }

  decryptAndHash(ciphertext: Uint8Array): Buffer {
    if (!this.symmetricKey) {
      throw new HybridWebAuthnError('Noise symmetric key not initialized', {
        code: 'handshake-failed',
      });
    }
    const ct = toBuffer(ciphertext);
    if (ct.length < 16) {
      throw new HybridWebAuthnError('Noise ciphertext shorter than 16-byte GCM tag', {
        code: 'handshake-failed',
      });
    }
    const nonce = this.nextHandshakeNonce();
    const enc = ct.subarray(0, ct.length - 16);
    const tag = ct.subarray(ct.length - 16);
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.symmetricKey, nonce);
    decipher.setAAD(this.h);
    decipher.setAuthTag(tag);
    let plaintext: Buffer;
    try {
      plaintext = Buffer.concat([decipher.update(enc), decipher.final()]);
    } catch (error) {
      throw new HybridWebAuthnError('Noise handshake AEAD authentication failed', {
        code: 'handshake-failed',
        cause: error,
      });
    }
    this.mixHash(ct);
    return plaintext;
  }

  split(): [Buffer, Buffer] {
    const [k1, k2] = noiseHkdf(this.chainingKey, Buffer.alloc(0), 2);
    return [k1!, k2!];
  }
}

/**
 * Padded AES-256-GCM traffic crypter per Chromium `cablev2::Crypter`.
 *
 * - Nonce: 12 bytes = `8 zero bytes || uint32_be(sequenceNum)`
 * - Padding: pads to a 32-byte multiple with `numZeros` zero bytes + 1-byte `numZeros`
 * - AAD: empty
 */
export class CableCrypter {
  private readonly readKey: Buffer;
  private readonly writeKey: Buffer;
  private readSeq = 0;
  private writeSeq = 0;

  constructor(readKey: Uint8Array, writeKey: Uint8Array) {
    const r = toBuffer(readKey);
    const w = toBuffer(writeKey);
    if (r.length !== 32 || w.length !== 32) {
      throw new Error(`CableCrypter keys must be 32 bytes each (got ${r.length}, ${w.length})`);
    }
    this.readKey = Buffer.from(r);
    this.writeKey = Buffer.from(w);
  }

  get readSequence(): number {
    return this.readSeq;
  }

  get writeSequence(): number {
    return this.writeSeq;
  }

  private static constructNonce(seq: number): Buffer {
    if (seq < 0 || seq > CABLE_MAX_SEQUENCE) {
      throw new HybridWebAuthnError(`caBLEv2 sequence number overflow (${seq})`, {
        code: 'protocol-error',
      });
    }
    const nonce = Buffer.alloc(12, 0);
    nonce.writeUInt32BE(seq >>> 0, 8);
    return nonce;
  }

  encrypt(payload: Uint8Array): Buffer {
    const data = toBuffer(payload);
    const paddedSize =
      (data.length + 1 + CABLE_PADDING_GRANULARITY - 1) & ~(CABLE_PADDING_GRANULARITY - 1);
    const numZeros = paddedSize - data.length - 1;
    const padded = Buffer.alloc(paddedSize, 0);
    data.copy(padded, 0);
    padded[paddedSize - 1] = numZeros;

    const nonce = CableCrypter.constructNonce(this.writeSeq);
    this.writeSeq += 1;

    const cipher = crypto.createCipheriv('aes-256-gcm', this.writeKey, nonce);
    const enc = Buffer.concat([cipher.update(padded), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([enc, tag]);
  }

  decrypt(ciphertext: Uint8Array): Buffer {
    const ct = toBuffer(ciphertext);
    if (ct.length < 16) {
      throw new HybridWebAuthnError('Encrypted caBLEv2 frame shorter than GCM tag', {
        code: 'protocol-error',
      });
    }
    const nonce = CableCrypter.constructNonce(this.readSeq);
    const enc = ct.subarray(0, ct.length - 16);
    const tag = ct.subarray(ct.length - 16);

    const decipher = crypto.createDecipheriv('aes-256-gcm', this.readKey, nonce);
    decipher.setAuthTag(tag);
    let plaintext: Buffer;
    try {
      plaintext = Buffer.concat([decipher.update(enc), decipher.final()]);
    } catch (error) {
      throw new HybridWebAuthnError('caBLEv2 traffic AEAD decryption failed', {
        code: 'protocol-error',
        cause: error,
      });
    }
    this.readSeq += 1;

    if (plaintext.length === 0) {
      throw new HybridWebAuthnError('Decrypted caBLEv2 frame is empty', {
        code: 'protocol-error',
      });
    }
    const padLen = plaintext[plaintext.length - 1]!;
    if (padLen + 1 > plaintext.length) {
      throw new HybridWebAuthnError(`Invalid caBLEv2 padding length (${padLen})`, {
        code: 'protocol-error',
      });
    }
    return Buffer.from(plaintext.subarray(0, plaintext.length - 1 - padLen));
  }
}

export interface CableNoiseHandshakeOptions {
  readonly psk: Uint8Array;
  readonly qrPrivateKey: Uint8Array;
  readonly qrPublicKeyUncompressed?: Uint8Array;
  readonly ephemeralPrivateKey?: Uint8Array;
}

export interface CableNoiseHandshakeResult {
  readonly crypter: CableCrypter;
  readonly handshakeHash: Buffer;
  readonly writeKey: Buffer;
  readonly readKey: Buffer;
}

/**
 * Initiator side of Chromium's `Noise_KNpsk0_P256_AESGCM_SHA256` QR handshake.
 */
export class CableNoiseHandshake {
  private readonly psk: Buffer;
  private readonly qrPrivateKey: Buffer;
  private readonly qrPublicKeyUncompressed: Buffer;
  private readonly ephemeralPrivateKeyOverride?: Uint8Array;

  private noise: NoiseSymmetricState | null = null;
  private ephemeralPrivateKey: Buffer | null = null;
  private completed = false;

  constructor(options: CableNoiseHandshakeOptions) {
    const psk = toBuffer(options.psk);
    if (psk.length !== CABLE_PSK_SIZE) {
      throw new Error(`Noise PSK must be ${CABLE_PSK_SIZE} bytes, got ${psk.length}`);
    }
    this.psk = Buffer.from(psk);
    this.qrPrivateKey = normalizeP256PrivateKey(options.qrPrivateKey);
    if (options.qrPublicKeyUncompressed) {
      this.qrPublicKeyUncompressed = decompressP256PublicKey(options.qrPublicKeyUncompressed);
    } else {
      this.qrPublicKeyUncompressed = generateP256Keypair(this.qrPrivateKey).publicKeyUncompressed;
    }
    this.ephemeralPrivateKeyOverride = options.ephemeralPrivateKey;
  }

  /**
   * Builds the 81-byte client handshake message (`ePub65 || ciphertext16`).
   */
  buildClientHandshakeMessage(): Buffer {
    if (this.noise) {
      throw new Error('buildClientHandshakeMessage() has already been called');
    }

    const noise = new NoiseSymmetricState(NOISE_KNPSK0_PROTOCOL_NAME);
    noise.mixHash(NOISE_PROLOGUE_QR);
    noise.mixHash(this.qrPublicKeyUncompressed);
    noise.mixKeyAndHash(this.psk);

    const eph = generateP256Keypair(this.ephemeralPrivateKeyOverride);
    this.ephemeralPrivateKey = eph.privateKey;

    // Noise `e` token with PSK modifier: both MixHash(e) AND MixKey(e)
    noise.mixHash(eph.publicKeyUncompressed);
    noise.mixKey(eph.publicKeyUncompressed);

    const ciphertext = noise.encryptAndHash(Buffer.alloc(0));
    this.noise = noise;

    return Buffer.concat([eph.publicKeyUncompressed, ciphertext]);
  }

  /**
   * Processes the 81-byte authenticator handshake response and derives the
   * bidirectional `CableCrypter`.
   */
  processAuthenticatorResponse(responseMessage: Uint8Array): CableNoiseHandshakeResult {
    if (!this.noise || !this.ephemeralPrivateKey) {
      throw new Error('Must call buildClientHandshakeMessage() before processAuthenticatorResponse()');
    }
    if (this.completed) {
      throw new Error('Noise handshake already completed');
    }

    const msg = toBuffer(responseMessage);
    if (msg.length !== NOISE_HANDSHAKE_MESSAGE_SIZE) {
      throw new HybridWebAuthnError(
        `Invalid handshake response size: expected ${NOISE_HANDSHAKE_MESSAGE_SIZE}, got ${msg.length}`,
        { code: 'handshake-failed' },
      );
    }

    const peerEPub65 = msg.subarray(0, P256_UNCOMPRESSED_PUBLIC_KEY_SIZE);
    const peerCiphertext = msg.subarray(P256_UNCOMPRESSED_PUBLIC_KEY_SIZE);

    const sharedEE = computeP256EcdhSecret(this.ephemeralPrivateKey, peerEPub65);
    const sharedSE = computeP256EcdhSecret(this.qrPrivateKey, peerEPub65);

    this.noise.mixHash(peerEPub65);
    this.noise.mixKey(peerEPub65);
    this.noise.mixKey(sharedEE);
    this.noise.mixKey(sharedSE);

    const plaintext = this.noise.decryptAndHash(peerCiphertext);
    if (plaintext.length !== 0) {
      throw new HybridWebAuthnError('Unexpected non-empty Noise handshake response payload', {
        code: 'handshake-failed',
      });
    }

    const [writeKey, readKey] = this.noise.split();
    const handshakeHash = this.noise.handshakeHash;
    this.completed = true;

    return {
      crypter: new CableCrypter(readKey, writeKey),
      handshakeHash,
      writeKey,
      readKey,
    };
  }
}

export interface RespondToCableHandshakeOptions {
  readonly psk: Uint8Array;
  readonly peerQrPublicKey: Uint8Array;
  readonly clientHandshakeMessage: Uint8Array;
  readonly ephemeralPrivateKey?: Uint8Array;
}

export interface RespondToCableHandshakeResult extends CableNoiseHandshakeResult {
  readonly responseMessage: Buffer;
}

/**
 * Responder (authenticator / phone) side of `Noise_KNpsk0_P256_AESGCM_SHA256`,
 * matching Chromium's `RespondToHandshake` in `v2_handshake.cc`.
 */
export function respondToCableNoiseHandshake(
  options: RespondToCableHandshakeOptions,
): RespondToCableHandshakeResult {
  const psk = toBuffer(options.psk);
  if (psk.length !== CABLE_PSK_SIZE) {
    throw new Error(`Noise PSK must be ${CABLE_PSK_SIZE} bytes`);
  }
  const peerQrPub65 = decompressP256PublicKey(options.peerQrPublicKey);
  const clientMsg = toBuffer(options.clientHandshakeMessage);
  if (clientMsg.length !== NOISE_HANDSHAKE_MESSAGE_SIZE) {
    throw new HybridWebAuthnError(
      `Invalid client handshake message size: expected ${NOISE_HANDSHAKE_MESSAGE_SIZE}, got ${clientMsg.length}`,
      { code: 'handshake-failed' },
    );
  }

  const clientEPub65 = clientMsg.subarray(0, P256_UNCOMPRESSED_PUBLIC_KEY_SIZE);
  const clientCiphertext = clientMsg.subarray(P256_UNCOMPRESSED_PUBLIC_KEY_SIZE);

  const noise = new NoiseSymmetricState(NOISE_KNPSK0_PROTOCOL_NAME);
  noise.mixHash(NOISE_PROLOGUE_QR);
  noise.mixHash(peerQrPub65);
  noise.mixKeyAndHash(psk);

  noise.mixHash(clientEPub65);
  noise.mixKey(clientEPub65);

  const clientPlaintext = noise.decryptAndHash(clientCiphertext);
  if (clientPlaintext.length !== 0) {
    throw new HybridWebAuthnError('Unexpected non-empty client handshake payload', {
      code: 'handshake-failed',
    });
  }

  const eph = generateP256Keypair(options.ephemeralPrivateKey);
  const sharedEE = computeP256EcdhSecret(eph.privateKey, clientEPub65);
  const sharedSE = computeP256EcdhSecret(eph.privateKey, peerQrPub65);

  noise.mixHash(eph.publicKeyUncompressed);
  noise.mixKey(eph.publicKeyUncompressed);
  noise.mixKey(sharedEE);
  noise.mixKey(sharedSE);

  const respCiphertext = noise.encryptAndHash(Buffer.alloc(0));
  const [readKey, writeKey] = noise.split();
  const handshakeHash = noise.handshakeHash;

  return {
    responseMessage: Buffer.concat([eph.publicKeyUncompressed, respCiphertext]),
    crypter: new CableCrypter(readKey, writeKey),
    handshakeHash,
    writeKey,
    readKey,
  };
}

// ---------------------------------------------------------------------------
// Post-Handshake & CTAP2 Framing Helpers
// ---------------------------------------------------------------------------

export interface ParsedCtapGetInfo {
  readonly versions: string[];
  readonly extensions: string[];
  readonly aaguid: Buffer | null;
  readonly options: Readonly<Record<string, boolean>>;
  readonly raw: CborMap;
}

export interface CablePostHandshakeInfo {
  readonly protocolRevision: 0 | 1;
  readonly getInfoBytes: Buffer | null;
  readonly getInfo: ParsedCtapGetInfo | null;
  readonly features: readonly string[];
  readonly supportsCtap: boolean;
}

function decodePaddedCborMapRevision0(data: Buffer): CborValue | null {
  if (data.length < 2) return null;
  const paddingLen = data.readUInt16BE(data.length - 2);
  if (paddingLen + 2 > data.length) return null;
  try {
    return cborDecode(data.subarray(0, data.length - 2 - paddingLen));
  } catch {
    return null;
  }
}

export function parseCtapGetInfoBytes(rawBytes: Uint8Array): ParsedCtapGetInfo | null {
  try {
    const decoded = cborDecode(toBuffer(rawBytes));
    if (!(decoded instanceof Map)) return null;
    const versionsVal = decoded.get(1);
    const extensionsVal = decoded.get(2);
    const aaguidVal = decoded.get(3);
    const optionsVal = decoded.get(4);

    const versions = Array.isArray(versionsVal)
      ? versionsVal.filter((v): v is string => typeof v === 'string')
      : [];
    const extensions = Array.isArray(extensionsVal)
      ? extensionsVal.filter((v): v is string => typeof v === 'string')
      : [];
    const aaguid = aaguidVal instanceof Uint8Array ? Buffer.from(aaguidVal) : null;
    const options: Record<string, boolean> = {};
    if (optionsVal instanceof Map) {
      for (const [k, v] of optionsVal.entries()) {
        if (typeof k === 'string' && typeof v === 'boolean') {
          options[k] = v;
        }
      }
    }
    return { versions, extensions, aaguid, options, raw: decoded };
  } catch {
    return null;
  }
}

/**
 * Decodes the first encrypted message received from the authenticator after the
 * Noise handshake (`{ 1: getInfoBytes, 2?: linkingInfo, 3?: features }`).
 */
export function decodePostHandshakeMessage(plaintext: Uint8Array): CablePostHandshakeInfo {
  const buf = toBuffer(plaintext);
  let protocolRevision: 0 | 1 = 1;
  let decoded: CborValue | null = null;
  try {
    decoded = cborDecode(buf);
  } catch {
    protocolRevision = 0;
    decoded = decodePaddedCborMapRevision0(buf);
  }

  if (!(decoded instanceof Map)) {
    throw new HybridWebAuthnError('Invalid caBLEv2 post-handshake message (expected CBOR map)', {
      code: 'protocol-error',
    });
  }

  const rawGetInfo = decoded.get(1);
  const getInfoBytes = rawGetInfo instanceof Uint8Array ? Buffer.from(rawGetInfo) : null;
  const getInfo = getInfoBytes ? parseCtapGetInfoBytes(getInfoBytes) : null;

  const rawFeatures = decoded.get(3);
  let features: string[] = ['ctap'];
  if (rawFeatures !== undefined) {
    if (!Array.isArray(rawFeatures)) {
      throw new HybridWebAuthnError('Invalid features list in post-handshake message', {
        code: 'protocol-error',
      });
    }
    features = rawFeatures.filter((item): item is string => typeof item === 'string');
  }

  return {
    protocolRevision,
    getInfoBytes,
    getInfo,
    features,
    supportsCtap: features.includes('ctap'),
  };
}

// ---------------------------------------------------------------------------
// WebAuthn Ceremony Helpers (clientDataJSON, CTAP2 Request/Response, COSE -> SPKI)
// ---------------------------------------------------------------------------

export interface BuildClientDataJsonParams {
  readonly type: 'webauthn.create' | 'webauthn.get';
  readonly challenge: BinaryInput;
  readonly origin: string;
  readonly crossOrigin?: boolean;
  readonly topOrigin?: string;
}

export interface ClientDataJsonResult {
  readonly clientDataJson: string;
  readonly clientDataJsonBytes: Buffer;
  readonly clientDataHash: Buffer;
}

export function buildClientDataJson(
  params: BuildClientDataJsonParams,
): ClientDataJsonResult {
  const payload: Record<string, unknown> = {
    type: params.type,
    challenge: toBase64Url(params.challenge),
    origin: params.origin,
    crossOrigin: Boolean(params.crossOrigin),
  };
  if (params.crossOrigin && params.topOrigin) {
    payload.topOrigin = params.topOrigin;
  }
  const clientDataJson = JSON.stringify(payload);
  const clientDataJsonBytes = Buffer.from(clientDataJson, 'utf8');
  const clientDataHash = crypto.createHash('sha256').update(clientDataJsonBytes).digest();
  return {
    clientDataJson,
    clientDataJsonBytes,
    clientDataHash,
  };
}

export interface HybridCredentialDescriptor {
  readonly type?: string;
  readonly id: BinaryInput;
  readonly transports?: readonly string[];
}

export interface HybridMakeCredentialOptions {
  readonly rp: {
    readonly id: string;
    readonly name?: string;
  };
  readonly user: {
    readonly id: BinaryInput;
    readonly name?: string;
    readonly displayName?: string;
  };
  readonly challenge: BinaryInput;
  readonly origin: string;
  readonly crossOrigin?: boolean;
  readonly topOrigin?: string;
  readonly pubKeyCredParams?: ReadonlyArray<{ readonly type?: string; readonly alg: number }>;
  readonly excludeCredentials?: readonly HybridCredentialDescriptor[];
  readonly authenticatorSelection?: {
    readonly authenticatorAttachment?: 'platform' | 'cross-platform';
    readonly residentKey?: 'discouraged' | 'preferred' | 'required';
    readonly requireResidentKey?: boolean;
    readonly userVerification?: 'required' | 'preferred' | 'discouraged';
  };
  readonly attestation?: 'none' | 'indirect' | 'direct' | 'enterprise';
  readonly extensions?: Readonly<Record<string, unknown>>;
}

export interface HybridGetAssertionOptions {
  readonly rpId: string;
  readonly challenge: BinaryInput;
  readonly origin: string;
  readonly crossOrigin?: boolean;
  readonly topOrigin?: string;
  readonly allowCredentials?: readonly HybridCredentialDescriptor[];
  readonly userVerification?: 'required' | 'preferred' | 'discouraged';
  readonly extensions?: Readonly<Record<string, unknown>>;
}

function encodeDescriptorList(
  list: readonly HybridCredentialDescriptor[],
): Array<Record<string, CborValue>> {
  const encoded: Array<Record<string, CborValue>> = [];
  for (const item of list) {
    const idBuf = fromBase64Url(item.id);
    const entry: Record<string, CborValue> = {
      type: item.type || 'public-key',
      id: idBuf,
    };
    if (Array.isArray(item.transports) && item.transports.length > 0) {
      entry.transports = [...item.transports];
    }
    encoded.push(entry);
  }
  return encoded;
}

function shouldRequestUv(
  requested: 'required' | 'preferred' | 'discouraged' | undefined,
  deviceInfo?: ParsedCtapGetInfo | null,
): boolean {
  if (requested === 'required') return true;
  if (requested === 'discouraged') return false;
  if (deviceInfo && deviceInfo.options.uv === true) return true;
  return false;
}

/**
 * Builds the CTAP2 `authenticatorMakeCredential` (`0x01`) command bytes
 * (`[0x01, ...canonicalCborPayload]`).
 */
export function buildMakeCredentialCtap(
  options: HybridMakeCredentialOptions,
  clientDataHash: Uint8Array,
  deviceInfo?: ParsedCtapGetInfo | null,
): Buffer {
  const hashBuf = toBuffer(clientDataHash);
  if (hashBuf.length !== 32) {
    throw new Error(`clientDataHash must be 32 bytes, got ${hashBuf.length}`);
  }

  const rpObj: Record<string, CborValue> = { id: options.rp.id };
  if (options.rp.name) rpObj.name = options.rp.name;

  const userObj: Record<string, CborValue> = { id: fromBase64Url(options.user.id) };
  if (options.user.name) userObj.name = options.user.name;
  if (options.user.displayName) userObj.displayName = options.user.displayName;

  const rawParams =
    options.pubKeyCredParams && options.pubKeyCredParams.length > 0
      ? options.pubKeyCredParams
      : [
          { type: 'public-key', alg: -7 },
          { type: 'public-key', alg: -257 },
        ];
  const pubKeyCredParams = rawParams.map((p) => ({
    type: p.type || 'public-key',
    alg: p.alg,
  }));

  const map = new Map<number, CborValue>([
    [1, hashBuf],
    [2, rpObj],
    [3, userObj],
    [4, pubKeyCredParams],
  ]);

  if (options.excludeCredentials && options.excludeCredentials.length > 0) {
    map.set(5, encodeDescriptorList(options.excludeCredentials));
  }

  const ctapOptions: Record<string, CborValue> = {};
  const rkWanted =
    options.authenticatorSelection?.residentKey === 'required' ||
    options.authenticatorSelection?.residentKey === 'preferred' ||
    options.authenticatorSelection?.requireResidentKey === true;
  if (rkWanted) {
    ctapOptions.rk = true;
  }
  if (shouldRequestUv(options.authenticatorSelection?.userVerification, deviceInfo)) {
    ctapOptions.uv = true;
  }
  if (Object.keys(ctapOptions).length > 0) {
    map.set(7, ctapOptions);
  }

  if (options.attestation === 'enterprise') {
    map.set(10, 1);
  }

  return Buffer.concat([Buffer.from([CtapCommand.MakeCredential]), cborEncode(map)]);
}

/**
 * Builds the CTAP2 `authenticatorGetAssertion` (`0x02`) command bytes
 * (`[0x02, ...canonicalCborPayload]`).
 */
export function buildGetAssertionCtap(
  options: HybridGetAssertionOptions,
  clientDataHash: Uint8Array,
  deviceInfo?: ParsedCtapGetInfo | null,
): Buffer {
  const hashBuf = toBuffer(clientDataHash);
  if (hashBuf.length !== 32) {
    throw new Error(`clientDataHash must be 32 bytes, got ${hashBuf.length}`);
  }

  const map = new Map<number, CborValue>([
    [1, options.rpId],
    [2, hashBuf],
  ]);

  if (options.allowCredentials && options.allowCredentials.length > 0) {
    map.set(3, encodeDescriptorList(options.allowCredentials));
  }

  const ctapOptions: Record<string, CborValue> = { up: true };
  if (shouldRequestUv(options.userVerification, deviceInfo)) {
    ctapOptions.uv = true;
  }
  map.set(5, ctapOptions);

  return Buffer.concat([Buffer.from([CtapCommand.GetAssertion]), cborEncode(map)]);
}

/**
 * Builds the CTAP2 `authenticatorGetNextAssertion` (`0x03`) command byte.
 */
export function buildGetNextAssertionCtap(): Buffer {
  return Buffer.from([CtapCommand.GetNextAssertion]);
}

/**
 * Converts a decoded COSE_Key CBOR map (EC2 P-256/P-384/P-521, RSA, or Ed25519)
 * into RFC 5280 SubjectPublicKeyInfo (SPKI) DER bytes and its COSE algorithm ID.
 */
export function cosePublicKeyToSpkiDer(coseKey: CborMap): {
  readonly spkiDer: Buffer | null;
  readonly algorithm: number;
} {
  const kty = coseKey.get(1);
  const alg = coseKey.get(3);
  if (typeof kty !== 'number' || typeof alg !== 'number') {
    throw new HybridWebAuthnError('Invalid COSE_Key: missing integer kty(1) or alg(3)', {
      code: 'protocol-error',
    });
  }

  try {
    if (kty === 2) {
      // EC2
      const crvId = coseKey.get(-1);
      const x = coseKey.get(-2);
      const y = coseKey.get(-3);
      const crvMap: Record<number, string> = { 1: 'P-256', 2: 'P-384', 3: 'P-521' };
      const crv = typeof crvId === 'number' ? crvMap[crvId] : undefined;
      if (crv && x instanceof Uint8Array && y instanceof Uint8Array) {
        const keyObj = crypto.createPublicKey({
          key: {
            kty: 'EC',
            crv,
            x: toBuffer(x).toString('base64url'),
            y: toBuffer(y).toString('base64url'),
          },
          format: 'jwk',
        });
        const spkiDer = keyObj.export({ type: 'spki', format: 'der' });
        return { spkiDer: Buffer.from(spkiDer), algorithm: alg };
      }
    } else if (kty === 3) {
      // RSA
      const n = coseKey.get(-1);
      const e = coseKey.get(-2);
      if (n instanceof Uint8Array && e instanceof Uint8Array) {
        const keyObj = crypto.createPublicKey({
          key: {
            kty: 'RSA',
            n: toBuffer(n).toString('base64url'),
            e: toBuffer(e).toString('base64url'),
          },
          format: 'jwk',
        });
        const spkiDer = keyObj.export({ type: 'spki', format: 'der' });
        return { spkiDer: Buffer.from(spkiDer), algorithm: alg };
      }
    } else if (kty === 1) {
      // OKP (Ed25519 / Ed448)
      const crvId = coseKey.get(-1);
      const x = coseKey.get(-2);
      const crv = crvId === 6 ? 'Ed25519' : crvId === 7 ? 'Ed448' : undefined;
      if (crv && x instanceof Uint8Array) {
        const keyObj = crypto.createPublicKey({
          key: {
            kty: 'OKP',
            crv,
            x: toBuffer(x).toString('base64url'),
          },
          format: 'jwk',
        });
        const spkiDer = keyObj.export({ type: 'spki', format: 'der' });
        return { spkiDer: Buffer.from(spkiDer), algorithm: alg };
      }
    }
  } catch {
    return { spkiDer: null, algorithm: alg };
  }

  return { spkiDer: null, algorithm: alg };
}

export interface HybridMakeCredentialResult {
  readonly id: string;
  readonly rawId: string;
  readonly type: 'public-key';
  readonly authenticatorAttachment: 'cross-platform';
  readonly response: {
    readonly clientDataJSON: string;
    readonly attestationObject: string;
    readonly authenticatorData: string;
    readonly publicKey: string | null;
    readonly publicKeyAlgorithm: number;
    readonly transports: readonly string[];
  };
  readonly clientExtensionResults: Readonly<Record<string, unknown>>;
}

/**
 * Parses a CTAP2 `authenticatorMakeCredential` CBOR response (`1: fmt`,
 * `2: authData`, `3: attStmt`) into a JSON-serializable WebAuthn credential
 * payload ready for IPC back to `pane-preload.ts`.
 */
export function parseMakeCredentialResponse(
  cborResponseBytes: Uint8Array,
  clientDataJsonBytes: Uint8Array,
  options: { readonly credPropsRequested?: boolean; readonly residentKey?: boolean } = {},
): HybridMakeCredentialResult {
  const decoded = cborDecode(toBuffer(cborResponseBytes));
  if (!(decoded instanceof Map)) {
    throw new HybridWebAuthnError('Invalid makeCredential CTAP2 response (expected CBOR map)', {
      code: 'protocol-error',
    });
  }

  const fmt = decoded.get(1);
  const authDataVal = decoded.get(2);
  const attStmtVal = decoded.get(3) ?? new Map<string, CborValue>();
  if (typeof fmt !== 'string' || !(authDataVal instanceof Uint8Array)) {
    throw new HybridWebAuthnError('Invalid makeCredential response: missing fmt or authData', {
      code: 'protocol-error',
    });
  }

  const authData = Buffer.from(authDataVal);
  if (authData.length < 55) {
    throw new HybridWebAuthnError(
      `makeCredential authData too short (${authData.length} bytes)`,
      { code: 'protocol-error' },
    );
  }

  const flags = authData[32]!;
  if ((flags & 0x40) === 0) {
    throw new HybridWebAuthnError(
      'makeCredential authData missing attested credential data flag (AT)',
      { code: 'protocol-error' },
    );
  }

  const credIdLen = authData.readUInt16BE(53);
  const credIdEnd = 55 + credIdLen;
  if (credIdLen === 0 || credIdEnd >= authData.length) {
    throw new HybridWebAuthnError(
      `Invalid credentialIdLength (${credIdLen}) in makeCredential authData`,
      { code: 'protocol-error' },
    );
  }

  const credentialId = Buffer.from(authData.subarray(55, credIdEnd));
  const coseResult = cborDecodeFirst(authData, credIdEnd);
  if (!(coseResult.value instanceof Map)) {
    throw new HybridWebAuthnError('Invalid COSE public key in makeCredential authData', {
      code: 'protocol-error',
    });
  }

  const { spkiDer, algorithm } = cosePublicKeyToSpkiDer(coseResult.value);

  const attestationObject = cborEncode(
    new Map<string, CborValue>([
      ['fmt', fmt],
      ['authData', authData],
      ['attStmt', attStmtVal],
    ]),
  );

  const credIdB64Url = credentialId.toString('base64url');
  const clientExtensionResults: Record<string, unknown> = {};
  if (options.credPropsRequested) {
    clientExtensionResults.credProps = { rk: Boolean(options.residentKey) };
  }

  return {
    id: credIdB64Url,
    rawId: credIdB64Url,
    type: 'public-key',
    authenticatorAttachment: 'cross-platform',
    response: {
      clientDataJSON: toBuffer(clientDataJsonBytes).toString('base64url'),
      attestationObject: attestationObject.toString('base64url'),
      authenticatorData: authData.toString('base64url'),
      publicKey: spkiDer ? spkiDer.toString('base64url') : null,
      publicKeyAlgorithm: algorithm,
      transports: ['hybrid'],
    },
    clientExtensionResults,
  };
}

export interface HybridGetAssertionResult {
  readonly id: string;
  readonly rawId: string;
  readonly type: 'public-key';
  readonly authenticatorAttachment: 'cross-platform';
  readonly response: {
    readonly clientDataJSON: string;
    readonly authenticatorData: string;
    readonly signature: string;
    readonly userHandle: string | null;
  };
  readonly clientExtensionResults: Readonly<Record<string, unknown>>;
}

export interface ParsedGetAssertion {
  readonly credential: HybridGetAssertionResult;
  readonly numberOfCredentials: number;
  readonly user?: {
    readonly id: string;
    readonly name?: string;
    readonly displayName?: string;
  };
}

/**
 * Parses a CTAP2 `authenticatorGetAssertion` / `authenticatorGetNextAssertion`
 * CBOR response (`1: credential`, `2: authData`, `3: signature`, `4?: user`,
 * `5?: numberOfCredentials`).
 */
export function parseGetAssertionResponse(
  cborResponseBytes: Uint8Array,
  clientDataJsonBytes: Uint8Array,
  fallbackCredentialId?: Uint8Array | null,
): ParsedGetAssertion {
  const decoded = cborDecode(toBuffer(cborResponseBytes));
  if (!(decoded instanceof Map)) {
    throw new HybridWebAuthnError('Invalid getAssertion CTAP2 response (expected CBOR map)', {
      code: 'protocol-error',
    });
  }

  const credMap = decoded.get(1);
  const authDataVal = decoded.get(2);
  const signatureVal = decoded.get(3);
  const userVal = decoded.get(4);
  const numCredsVal = decoded.get(5);

  if (!(authDataVal instanceof Uint8Array) || !(signatureVal instanceof Uint8Array)) {
    throw new HybridWebAuthnError('Invalid getAssertion response: missing authData or signature', {
      code: 'protocol-error',
    });
  }
  const authData = Buffer.from(authDataVal);
  if (authData.length < 37) {
    throw new HybridWebAuthnError(
      `getAssertion authData too short (${authData.length} bytes)`,
      { code: 'protocol-error' },
    );
  }
  const signature = Buffer.from(signatureVal);

  let credentialId: Buffer | null = null;
  if (credMap instanceof Map) {
    const rawId = credMap.get('id');
    if (rawId instanceof Uint8Array && rawId.byteLength > 0) {
      credentialId = Buffer.from(rawId);
    }
  }
  if (!credentialId && fallbackCredentialId && fallbackCredentialId.byteLength > 0) {
    credentialId = Buffer.from(toBuffer(fallbackCredentialId));
  }
  if (!credentialId) {
    throw new HybridWebAuthnError(
      'Invalid getAssertion response: missing credential.id and no fallback allowList credential',
      { code: 'protocol-error' },
    );
  }

  let userHandle: string | null = null;
  let userMeta: ParsedGetAssertion['user'];
  if (userVal instanceof Map) {
    const uid = userVal.get('id');
    if (uid instanceof Uint8Array && uid.byteLength > 0) {
      userHandle = Buffer.from(uid).toString('base64url');
      const name = typeof userVal.get('name') === 'string' ? (userVal.get('name') as string) : undefined;
      const displayName =
        typeof userVal.get('displayName') === 'string'
          ? (userVal.get('displayName') as string)
          : undefined;
      userMeta = {
        id: userHandle,
        ...(name ? { name } : {}),
        ...(displayName ? { displayName } : {}),
      };
    }
  }

  const numberOfCredentials =
    typeof numCredsVal === 'number' && Number.isInteger(numCredsVal) && numCredsVal >= 1
      ? numCredsVal
      : 1;

  const credIdB64Url = credentialId.toString('base64url');

  return {
    credential: {
      id: credIdB64Url,
      rawId: credIdB64Url,
      type: 'public-key',
      authenticatorAttachment: 'cross-platform',
      response: {
        clientDataJSON: toBuffer(clientDataJsonBytes).toString('base64url'),
        authenticatorData: authData.toString('base64url'),
        signature: signature.toString('base64url'),
        userHandle,
      },
      clientExtensionResults: {},
    },
    numberOfCredentials,
    ...(userMeta ? { user: userMeta } : {}),
  };
}

// ---------------------------------------------------------------------------
// BLE Scanner Subprocess Driver (macOS CoreBluetooth `tilde-ble-scanner`)
// ---------------------------------------------------------------------------

export type BleBluetoothState =
  | 'poweredOn'
  | 'poweredOff'
  | 'unauthorized'
  | 'unsupported'
  | 'resetting'
  | 'unknown';

export type BleScannerEvent =
  | { readonly type: 'state'; readonly state: BleBluetoothState }
  | { readonly type: 'advert'; readonly data: Buffer; readonly rssi?: number }
  | { readonly type: 'ready'; readonly selfTest?: boolean }
  | { readonly type: 'error'; readonly code: string; readonly message: string }
  | { readonly type: 'exit'; readonly code: number | null; readonly signal: NodeJS.Signals | null };

export interface BleScannerHandle {
  onEvent(listener: (event: BleScannerEvent) => void): () => void;
  stop(): void;
}

export interface ResolveBleScannerOptions {
  readonly scannerBinaryPath?: string;
  readonly resourcesPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fileExists?: (filePath: string) => boolean;
}

/**
 * Resolves the native macOS CoreBluetooth BLE scanner binary across dev
 * (`apps/desktop/dist/native/tilde-ble-scanner`) and packaged `Tilde.app`
 * (`Contents/Resources/native/tilde-ble-scanner` / `app.asar.unpacked/...`) layouts.
 */
export function resolveBleScannerBinaryPath(
  options: ResolveBleScannerOptions = {},
): string | null {
  const fileExists = options.fileExists ?? ((p: string) => fs.existsSync(p));
  const env = options.env ?? process.env;
  const resourcesPath =
    options.resourcesPath ??
    (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;

  const candidates: string[] = [];
  if (options.scannerBinaryPath) {
    candidates.push(options.scannerBinaryPath);
  }
  if (env.TILDE_BLE_SCANNER_PATH) {
    candidates.push(env.TILDE_BLE_SCANNER_PATH);
  }
  if (resourcesPath) {
    candidates.push(
      path.join(resourcesPath, 'native', 'tilde-ble-scanner'),
      path.join(resourcesPath, 'tilde-ble-scanner'),
      path.join(resourcesPath, 'app.asar.unpacked', 'dist', 'native', 'tilde-ble-scanner'),
    );
  }

  // Works both when compiled in `apps/desktop/dist/main/` and when loaded from `apps/desktop/src/main/`
  candidates.push(
    path.resolve(__dirname, '../native/tilde-ble-scanner'),
    path.resolve(__dirname, '../../dist/native/tilde-ble-scanner'),
    path.resolve(process.cwd(), 'apps/desktop/dist/native/tilde-ble-scanner'),
    path.resolve(process.cwd(), 'dist/native/tilde-ble-scanner'),
  );

  for (const candidate of candidates) {
    if (candidate && fileExists(candidate)) {
      return candidate;
    }
  }
  return null;
}

function decodeAdvertField(raw: unknown): Buffer | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^[0-9a-fA-F]+$/.test(trimmed) && trimmed.length % 2 === 0 && trimmed.length >= 2) {
      return Buffer.from(trimmed, 'hex');
    }
    try {
      const buf = fromBase64Url(trimmed);
      return buf.length > 0 ? buf : null;
    } catch {
      return null;
    }
  }
  if (Array.isArray(raw) && raw.every((n) => typeof n === 'number' && n >= 0 && n <= 255)) {
    return Buffer.from(raw);
  }
  return null;
}

const VALID_BLE_STATES = new Set<BleBluetoothState>([
  'poweredOn',
  'poweredOff',
  'unauthorized',
  'unsupported',
  'resetting',
  'unknown',
]);

/**
 * Parses one newline-delimited JSON event line emitted by `tilde-ble-scanner`.
 */
export function parseBleScannerLine(line: string): BleScannerEvent | null {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith('{')) return null;
  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    obj = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  const type = typeof obj.type === 'string' ? obj.type : '';
  if (type === 'state' && typeof obj.state === 'string') {
    const state = VALID_BLE_STATES.has(obj.state as BleBluetoothState)
      ? (obj.state as BleBluetoothState)
      : 'unknown';
    return { type: 'state', state };
  }

  if (type === 'advert') {
    const rawData = obj.data ?? obj.serviceData ?? obj.payload ?? obj.hex;
    const data = decodeAdvertField(rawData);
    if (!data) return null;
    const rssi = typeof obj.rssi === 'number' ? obj.rssi : undefined;
    return { type: 'advert', data, ...(rssi !== undefined ? { rssi } : {}) };
  }

  if (type === 'ready') {
    return { type: 'ready', selfTest: Boolean(obj.selfTest) };
  }

  if (type === 'error') {
    return {
      type: 'error',
      code: typeof obj.code === 'string' ? obj.code : 'scanner-error',
      message: typeof obj.message === 'string' ? obj.message : 'BLE scanner error',
    };
  }

  return null;
}

export interface BleScannerSpawnOptions extends ResolveBleScannerOptions {
  readonly timeoutMs?: number;
  readonly spawnProcess?: typeof spawn;
}

/**
 * Spawns the native macOS CoreBluetooth BLE scanner (`tilde-ble-scanner`) and
 * streams parsed JSON events. Guarantees clean child process termination on
 * `stop()` via stdin EOF + `SIGTERM` + unref'd `SIGKILL` fallback.
 */
export function spawnMacBleScanner(
  options: BleScannerSpawnOptions = {},
): BleScannerHandle {
  const listeners = new Set<(event: BleScannerEvent) => void>();
  const queuedEvents: BleScannerEvent[] = [];
  let stopped = false;
  let child: ChildProcess | null = null;
  let killTimer: ReturnType<typeof setTimeout> | null = null;

  const emit = (event: BleScannerEvent) => {
    if (listeners.size === 0) {
      queuedEvents.push(event);
      return;
    }
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        // Isolate listener failures
      }
    }
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = null;
    }
    if (!child) return;
    const proc = child;
    child = null;

    try {
      proc.stdin?.end();
    } catch {
      // ignore
    }
    try {
      if (!proc.killed && proc.exitCode === null && proc.signalCode === null) {
        proc.kill('SIGTERM');
        killTimer = setTimeout(() => {
          killTimer = null;
          try {
            if (proc.exitCode === null && proc.signalCode === null) {
              proc.kill('SIGKILL');
            }
          } catch {
            // ignore
          }
        }, 500);
        killTimer.unref?.();
      }
    } catch {
      // ignore
    }
  };

  const binaryPath = resolveBleScannerBinaryPath(options);
  if (!binaryPath) {
    queueMicrotask(() => {
      if (!stopped) {
        emit({
          type: 'error',
          code: 'scanner-missing',
          message:
            'macOS Bluetooth scanner helper (tilde-ble-scanner) is not built or missing.',
        });
      }
    });
  } else {
    const timeoutSeconds = Math.max(
      1,
      Math.ceil((options.timeoutMs ?? DEFAULT_HYBRID_TIMEOUT_MS) / 1000),
    );
    const spawner = options.spawnProcess ?? spawn;
    try {
      const proc = spawner(binaryPath, ['--timeout', String(timeoutSeconds)], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      child = proc;

      let lineBuf = '';
      proc.stdout?.on('data', (chunk: Buffer | string) => {
        if (stopped) return;
        lineBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        let newlineIdx: number;
        while ((newlineIdx = lineBuf.indexOf('\n')) !== -1) {
          const line = lineBuf.slice(0, newlineIdx);
          lineBuf = lineBuf.slice(newlineIdx + 1);
          const parsed = parseBleScannerLine(line);
          if (parsed) {
            emit(parsed);
          }
        }
      });

      let stderrBuf = '';
      proc.stderr?.on('data', (chunk: Buffer | string) => {
        if (stderrBuf.length < 4096) {
          stderrBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        }
      });

      proc.on('error', (error: NodeJS.ErrnoException) => {
        if (stopped) return;
        emit({
          type: 'error',
          code: error.code === 'ENOENT' ? 'scanner-missing' : 'scanner-spawn-failed',
          message: `Failed to start tilde-ble-scanner: ${error.message}`,
        });
      });

      proc.on('exit', (code, signal) => {
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        if (child === proc) {
          child = null;
        }
        if (stopped) return;
        if (lineBuf.trim()) {
          const parsed = parseBleScannerLine(lineBuf);
          lineBuf = '';
          if (parsed) emit(parsed);
        }
        if (code !== null && code !== 0) {
          emit({
            type: 'error',
            code: 'scanner-exit',
            message:
              stderrBuf.trim() || `tilde-ble-scanner exited unexpectedly with code ${code}`,
          });
        }
        emit({ type: 'exit', code, signal });
      });
    } catch (error) {
      queueMicrotask(() => {
        if (!stopped) {
          emit({
            type: 'error',
            code: 'scanner-spawn-failed',
            message: `Failed to spawn tilde-ble-scanner: ${String(error)}`,
          });
        }
      });
    }
  }

  return {
    onEvent(listener) {
      listeners.add(listener);
      if (queuedEvents.length > 0) {
        const pending = queuedEvents.splice(0, queuedEvents.length);
        for (const ev of pending) {
          listener(ev);
        }
      }
      return () => {
        listeners.delete(listener);
      };
    },
    stop,
  };
}

// ---------------------------------------------------------------------------
// Injectable WebSocket Abstraction & High-Level HybridWebAuthnSession
// ---------------------------------------------------------------------------

export interface HybridWebSocketMessageEvent {
  readonly data: ArrayBuffer | Uint8Array | Buffer | Blob | string;
}

export interface HybridWebSocketLike {
  binaryType?: string;
  readonly readyState?: number;
  send(data: Uint8Array | ArrayBuffer | Buffer): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: HybridWebSocketMessageEvent) => void): void;
  addEventListener(type: 'error', listener: (event: unknown) => void): void;
  addEventListener(type: 'close', listener: (event: { code?: number; reason?: string }) => void): void;
  removeEventListener?(type: string, listener: (...args: unknown[]) => void): void;
}

export type HybridWebSocketFactory = (
  url: string,
  protocols: string | string[],
) => HybridWebSocketLike;

export type HybridBleScannerFactory = (
  options: BleScannerSpawnOptions,
) => BleScannerHandle;

function defaultWebSocketFactory(
  url: string,
  protocols: string | string[],
): HybridWebSocketLike {
  const GlobalWS = globalThis.WebSocket;
  if (typeof GlobalWS !== 'function') {
    throw new HybridWebAuthnError(
      'Global WebSocket is unavailable in this Node.js runtime',
      { code: 'tunnel-error' },
    );
  }
  const ws = new GlobalWS(url, protocols);
  ws.binaryType = 'arraybuffer';
  return ws as unknown as HybridWebSocketLike;
}

async function normalizeWebSocketMessageData(
  data: HybridWebSocketMessageEvent['data'],
): Promise<Buffer> {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof Uint8Array) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(new Uint8Array(data));
  }
  if (typeof Blob !== 'undefined' && data instanceof Blob) {
    const ab = await data.arrayBuffer();
    return Buffer.from(new Uint8Array(ab));
  }
  if (typeof data === 'string') {
    return Buffer.from(data, 'utf8');
  }
  throw new HybridWebAuthnError('Unsupported WebSocket frame payload type', {
    code: 'protocol-error',
  });
}

export type HybridSessionStateStage =
  | Exclude<WebAuthnHybridStage, 'choose-method'>
  | 'completed'
  | 'cancelled';

export interface HybridSessionStateEvent {
  readonly stage: HybridSessionStateStage;
  readonly qrUri: string;
  readonly tunnelDomain?: string;
  readonly tunnelUrl?: string;
  readonly errorMessage?: string;
  readonly errorCode?: HybridWebAuthnErrorCode;
}

export interface HybridWebAuthnSessionBaseOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly scannerBinaryPath?: string;
  readonly qrOptions?: Omit<GenerateHybridQrOptions, 'operation'>;
  readonly webSocketFactory?: HybridWebSocketFactory;
  readonly bleScannerFactory?: HybridBleScannerFactory;
  readonly onStateChange?: (event: HybridSessionStateEvent) => void;
  /**
   * When true, Bluetooth `unauthorized` / `poweredOff` states immediately
   * reject the session instead of keeping the QR/Bluetooth prompt open for
   * live recovery when the user enables Bluetooth.
   */
  readonly failOnBluetoothError?: boolean;
  readonly selectAssertion?: (
    assertions: readonly ParsedGetAssertion[],
  ) => Promise<number> | number;
}

export type HybridWebAuthnSessionOptions =
  | (HybridWebAuthnSessionBaseOptions & {
      readonly operation: 'create';
      readonly request: HybridMakeCredentialOptions;
    })
  | (HybridWebAuthnSessionBaseOptions & {
      readonly operation: 'get';
      readonly request: HybridGetAssertionOptions;
    });

export type HybridWebAuthnResult = HybridMakeCredentialResult | HybridGetAssertionResult;

/**
 * High-level FIDO2 CTAP 2.2 Hybrid Passkey (caBLEv2) session controller.
 *
 * Lifecycle:
 * 1. Generates QR data (`qr-ready`) and spawns the native BLE scanner.
 * 2. Trial-decrypts incoming BLE adverts until a matching phone responds.
 * 3. Stops BLE scanning, opens the `fido.cable` WebSocket tunnel (`ble-connecting`).
 * 4. Runs the Noise `KNpsk0` handshake (`tunnel-connected`) and receives the
 *    phone's post-handshake `getInfo` message (`waiting-device`).
 * 5. Sends the encrypted CTAP2 `makeCredential` or `getAssertion` (+ optional
 *    `getNextAssertion` loop) command and parses the WebAuthn result.
 * 6. Guarantees clean teardown of BLE subprocess + WebSocket + timers on
 *    completion, error, timeout, `cancel()`, or `AbortSignal`.
 */
export class HybridWebAuthnSession {
  readonly qrData: HybridQrData;
  private readonly options: HybridWebAuthnSessionOptions;
  private readonly webSocketFactory: HybridWebSocketFactory;
  private readonly bleScannerFactory: HybridBleScannerFactory;

  private scanner: BleScannerHandle | null = null;
  private unsubscribeScanner: (() => void) | null = null;
  private ws: HybridWebSocketLike | null = null;
  private crypter: CableCrypter | null = null;
  private timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private abortCleanup: (() => void) | null = null;

  private started = false;
  private settled = false;
  private cancelled = false;
  private resolveRun: ((result: HybridWebAuthnResult) => void) | null = null;
  private rejectRun: ((error: Error) => void) | null = null;
  private runPromise: Promise<HybridWebAuthnResult> | null = null;

  private activeTunnelDomain?: string;
  private activeTunnelUrl?: string;

  constructor(options: HybridWebAuthnSessionOptions) {
    this.options = options;
    this.webSocketFactory = options.webSocketFactory ?? defaultWebSocketFactory;
    this.bleScannerFactory = options.bleScannerFactory ?? spawnMacBleScanner;
    this.qrData = generateHybridQrData({
      ...options.qrOptions,
      operation: options.operation,
    });
  }

  get qrUri(): string {
    return this.qrData.uri;
  }

  private emitState(
    stage: HybridSessionStateStage,
    extra: {
      readonly tunnelDomain?: string;
      readonly tunnelUrl?: string;
      readonly errorMessage?: string;
      readonly errorCode?: HybridWebAuthnErrorCode;
    } = {},
  ): void {
    try {
      this.options.onStateChange?.({
        stage,
        qrUri: this.qrData.uri,
        ...(extra.tunnelDomain ? { tunnelDomain: extra.tunnelDomain } : {}),
        ...(extra.tunnelUrl ? { tunnelUrl: extra.tunnelUrl } : {}),
        ...(extra.errorMessage ? { errorMessage: extra.errorMessage } : {}),
        ...(extra.errorCode ? { errorCode: extra.errorCode } : {}),
      });
    } catch {
      // Isolate callback exceptions
    }
  }

  private stopScanner(): void {
    if (this.unsubscribeScanner) {
      this.unsubscribeScanner();
      this.unsubscribeScanner = null;
    }
    if (this.scanner) {
      const s = this.scanner;
      this.scanner = null;
      try {
        s.stop();
      } catch {
        // ignore
      }
    }
  }

  private closeWebSocket(sendShutdown: boolean): void {
    const ws = this.ws;
    const crypter = this.crypter;
    this.ws = null;
    this.crypter = null;
    if (!ws) return;

    if (sendShutdown && crypter) {
      try {
        const shutdownFrame = crypter.encrypt(Buffer.from([CablePayloadType.Shutdown]));
        ws.send(shutdownFrame);
      } catch {
        // ignore closed socket
      }
    }
    try {
      ws.close(1000, 'complete');
    } catch {
      // ignore
    }
  }

  private cleanup(sendShutdown = false): void {
    if (this.timeoutTimer) {
      clearTimeout(this.timeoutTimer);
      this.timeoutTimer = null;
    }
    if (this.abortCleanup) {
      this.abortCleanup();
      this.abortCleanup = null;
    }
    this.stopScanner();
    this.closeWebSocket(sendShutdown);
  }

  private finishSuccess(result: HybridWebAuthnResult): void {
    if (this.settled) return;
    this.settled = true;
    this.cleanup(true);
    this.emitState('completed', {
      tunnelDomain: this.activeTunnelDomain,
      tunnelUrl: this.activeTunnelUrl,
    });
    this.resolveRun?.(result);
  }

  private finishError(
    error: HybridWebAuthnError,
    stageOverride?: HybridSessionStateStage,
  ): void {
    if (this.settled) return;
    this.settled = true;
    this.cleanup(this.crypter !== null);
    this.emitState(stageOverride ?? 'error', {
      tunnelDomain: this.activeTunnelDomain,
      tunnelUrl: this.activeTunnelUrl,
      errorMessage: error.message,
      errorCode: error.code,
    });
    this.rejectRun?.(error);
  }

  /**
   * Cancels the active hybrid ceremony and tears down BLE + WebSocket resources.
   */
  cancel(reason = 'Hybrid passkey request cancelled'): void {
    if (this.settled) return;
    this.cancelled = true;
    this.finishError(
      new HybridWebAuthnError(reason, {
        code: 'cancelled',
        domExceptionName: 'NotAllowedError',
      }),
      'cancelled',
    );
  }

  /**
   * Executes the full caBLEv2 hybrid passkey ceremony.
   */
  run(): Promise<HybridWebAuthnResult> {
    if (this.runPromise) return this.runPromise;
    this.started = true;

    this.runPromise = new Promise<HybridWebAuthnResult>((resolve, reject) => {
      this.resolveRun = resolve;
      this.rejectRun = reject;

      if (this.cancelled || this.options.signal?.aborted) {
        this.finishError(
          new HybridWebAuthnError('Hybrid passkey request was aborted', {
            code: 'cancelled',
            domExceptionName: 'AbortError',
          }),
          'cancelled',
        );
        return;
      }

      if (this.options.signal) {
        const onAbort = () => {
          this.finishError(
            new HybridWebAuthnError('Hybrid passkey request was aborted', {
              code: 'cancelled',
              domExceptionName: 'AbortError',
            }),
            'cancelled',
          );
        };
        this.options.signal.addEventListener('abort', onAbort, { once: true });
        this.abortCleanup = () => {
          this.options.signal?.removeEventListener('abort', onAbort);
        };
      }

      const timeoutMs = this.options.timeoutMs ?? DEFAULT_HYBRID_TIMEOUT_MS;
      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        this.timeoutTimer = setTimeout(() => {
          this.finishError(
            new HybridWebAuthnError('Hybrid passkey ceremony timed out', {
              code: 'timeout',
              domExceptionName: 'NotAllowedError',
            }),
          );
        }, timeoutMs);
        this.timeoutTimer.unref?.();
      }

      this.emitState('qr-ready');
      this.startBleScan(timeoutMs);
    });

    return this.runPromise;
  }

  private startBleScan(timeoutMs: number): void {
    if (this.settled) return;

    const scanner = this.bleScannerFactory({
      timeoutMs,
      scannerBinaryPath: this.options.scannerBinaryPath,
    });
    this.scanner = scanner;

    let advertMatched = false;

    this.unsubscribeScanner = scanner.onEvent((event) => {
      if (this.settled || advertMatched) return;

      switch (event.type) {
        case 'state': {
          if (event.state === 'poweredOn') {
            this.emitState('qr-ready');
          } else if (event.state === 'unauthorized') {
            const msg =
              'Bluetooth permission denied. Allow Bluetooth access for Tilde in System Settings -> Privacy & Security -> Bluetooth.';
            if (this.options.failOnBluetoothError) {
              this.finishError(
                new HybridWebAuthnError(msg, {
                  code: 'bluetooth-permission',
                  domExceptionName: 'NotAllowedError',
                }),
                'bluetooth-permission',
              );
            } else {
              this.emitState('bluetooth-permission', {
                errorMessage: msg,
                errorCode: 'bluetooth-permission',
              });
            }
          } else if (event.state === 'poweredOff') {
            const msg = 'Bluetooth is turned off. Turn on Bluetooth to connect with your phone.';
            if (this.options.failOnBluetoothError) {
              this.finishError(
                new HybridWebAuthnError(msg, {
                  code: 'bluetooth-off',
                  domExceptionName: 'NotAllowedError',
                }),
                'bluetooth-off',
              );
            } else {
              this.emitState('bluetooth-off', {
                errorMessage: msg,
                errorCode: 'bluetooth-off',
              });
            }
          } else if (event.state === 'unsupported') {
            this.finishError(
              new HybridWebAuthnError('Bluetooth Low Energy is not supported on this Mac.', {
                code: 'bluetooth-unavailable',
                domExceptionName: 'NotSupportedError',
              }),
              'bluetooth-unavailable',
            );
          }
          break;
        }

        case 'advert': {
          const decrypted = trialDecryptBleAdvert(this.qrData.qrSecret, event.data);
          if (!decrypted) return;
          advertMatched = true;
          this.stopScanner();
          this.connectTunnel(decrypted);
          break;
        }

        case 'error': {
          const isMissing = event.code === 'scanner-missing';
          this.finishError(
            new HybridWebAuthnError(event.message, {
              code: isMissing ? 'bluetooth-unavailable' : 'scanner-error',
              domExceptionName: isMissing ? 'NotSupportedError' : 'NotAllowedError',
            }),
            isMissing ? 'bluetooth-unavailable' : 'error',
          );
          break;
        }

        case 'exit': {
          if (!advertMatched && !this.settled) {
            this.finishError(
              new HybridWebAuthnError('BLE scanner exited before finding authenticator', {
                code: 'scanner-error',
                domExceptionName: 'NotAllowedError',
              }),
            );
          }
          break;
        }

        case 'ready':
          break;
      }
    });
  }

  private connectTunnel(advert: DecryptedBleAdvert): void {
    if (this.settled) return;

    this.activeTunnelDomain = advert.tunnelDomain;
    this.activeTunnelUrl = advert.tunnelUrl;
    this.emitState('ble-connecting', {
      tunnelDomain: advert.tunnelDomain,
      tunnelUrl: advert.tunnelUrl,
    });

    let ws: HybridWebSocketLike;
    try {
      ws = this.webSocketFactory(advert.tunnelUrl, [CABLE_WEBSOCKET_SUBPROTOCOL]);
      if ('binaryType' in ws) {
        ws.binaryType = 'arraybuffer';
      }
    } catch (error) {
      this.finishError(
        error instanceof HybridWebAuthnError
          ? error
          : new HybridWebAuthnError(
              `Failed to open caBLEv2 tunnel WebSocket: ${String(error)}`,
              { code: 'tunnel-error', cause: error },
            ),
      );
      return;
    }

    this.ws = ws;

    const handshake = new CableNoiseHandshake({
      psk: advert.psk,
      qrPrivateKey: this.qrData.privateKey,
      qrPublicKeyUncompressed: this.qrData.publicKeyUncompressed,
    });

    const clientData = buildClientDataJson({
      type: this.options.operation === 'create' ? 'webauthn.create' : 'webauthn.get',
      challenge: this.options.request.challenge,
      origin: this.options.request.origin,
      crossOrigin: this.options.request.crossOrigin,
      topOrigin: this.options.request.topOrigin,
    });

    type TunnelPhase =
      | 'connecting'
      | 'awaiting-handshake-response'
      | 'awaiting-post-handshake'
      | 'awaiting-ctap-response'
      | 'awaiting-next-assertion';

    let phase: TunnelPhase = 'connecting';
    let protocolRevision: 0 | 1 = 1;
    const collectedAssertions: ParsedGetAssertion[] = [];
    let expectedTotalAssertions = 1;

    // Serialize async message processing so frames are always decrypted in strict order.
    let messageQueue: Promise<void> = Promise.resolve();

    const sendEncryptedCtap = (ctapCmdBytes: Buffer) => {
      if (!this.crypter || !this.ws) {
        throw new HybridWebAuthnError('Tunnel crypter unavailable', { code: 'protocol-error' });
      }
      const framePayload =
        protocolRevision >= 1
          ? Buffer.concat([Buffer.from([CablePayloadType.CTAP]), ctapCmdBytes])
          : ctapCmdBytes;
      const encrypted = this.crypter.encrypt(framePayload);
      this.ws.send(encrypted);
    };

    const handleFrame = async (rawData: HybridWebSocketMessageEvent['data']) => {
      if (this.settled) return;
      const bytes = await normalizeWebSocketMessageData(rawData);
      if (this.settled) return;

      if (phase === 'awaiting-handshake-response') {
        const result = handshake.processAuthenticatorResponse(bytes);
        this.crypter = result.crypter;
        phase = 'awaiting-post-handshake';
        return;
      }

      if (!this.crypter) {
        throw new HybridWebAuthnError('Received tunnel frame before Noise handshake completed', {
          code: 'protocol-error',
        });
      }

      const plaintext = this.crypter.decrypt(bytes);

      if (phase === 'awaiting-post-handshake') {
        const postInfo = decodePostHandshakeMessage(plaintext);
        if (!postInfo.supportsCtap) {
          throw new HybridWebAuthnError('Connected hybrid authenticator does not support CTAP2', {
            code: 'protocol-error',
            domExceptionName: 'NotSupportedError',
          });
        }
        protocolRevision = postInfo.protocolRevision;
        this.emitState('waiting-device', {
          tunnelDomain: advert.tunnelDomain,
          tunnelUrl: advert.tunnelUrl,
        });

        const ctapCommand =
          this.options.operation === 'create'
            ? buildMakeCredentialCtap(
                this.options.request,
                clientData.clientDataHash,
                postInfo.getInfo,
              )
            : buildGetAssertionCtap(
                this.options.request,
                clientData.clientDataHash,
                postInfo.getInfo,
              );
        phase = 'awaiting-ctap-response';
        sendEncryptedCtap(ctapCommand);
        return;
      }

      // Established connection message framing (revision >= 1 has 1-byte MessageType prefix)
      let ctapPayload = plaintext;
      if (protocolRevision >= 1) {
        if (plaintext.length === 0) {
          throw new HybridWebAuthnError('Empty encrypted caBLEv2 message', {
            code: 'protocol-error',
          });
        }
        const msgType = plaintext[0]!;
        const body = plaintext.subarray(1);
        if (msgType === CablePayloadType.Update) {
          // Linking-info update from phone; ignore and keep waiting for CTAP reply.
          return;
        }
        if (msgType === CablePayloadType.Shutdown) {
          throw new HybridWebAuthnError('Phone closed the passkey connection', {
            code: 'peer-shutdown',
            domExceptionName: 'NotAllowedError',
          });
        }
        if (msgType !== CablePayloadType.CTAP) {
          throw new HybridWebAuthnError(`Unexpected caBLEv2 message type ${msgType}`, {
            code: 'protocol-error',
          });
        }
        ctapPayload = body;
      }

      if (ctapPayload.length === 0) {
        throw new HybridWebAuthnError('Empty CTAP2 response payload', {
          code: 'protocol-error',
        });
      }

      const ctapStatus = ctapPayload[0]!;
      if (ctapStatus !== CtapStatus.OK) {
        throw mapCtapStatusToError(ctapStatus);
      }
      const cborBody = ctapPayload.subarray(1);

      if (this.options.operation === 'create') {
        const credPropsRequested = Boolean(this.options.request.extensions?.credProps);
        const residentKey =
          this.options.request.authenticatorSelection?.residentKey === 'required' ||
          this.options.request.authenticatorSelection?.residentKey === 'preferred' ||
          this.options.request.authenticatorSelection?.requireResidentKey === true;
        const result = parseMakeCredentialResponse(cborBody, clientData.clientDataJsonBytes, {
          credPropsRequested,
          residentKey,
        });
        this.finishSuccess(result);
        return;
      }

      // operation === 'get'
      const singleFallbackCredId =
        this.options.request.allowCredentials?.length === 1
          ? fromBase64Url(this.options.request.allowCredentials[0]!.id)
          : null;
      const parsed = parseGetAssertionResponse(
        cborBody,
        clientData.clientDataJsonBytes,
        singleFallbackCredId,
      );

      if (phase === 'awaiting-ctap-response') {
        expectedTotalAssertions = parsed.numberOfCredentials;
        collectedAssertions.push(parsed);
        if (expectedTotalAssertions > 1) {
          phase = 'awaiting-next-assertion';
          sendEncryptedCtap(buildGetNextAssertionCtap());
          return;
        }
        this.finishSuccess(parsed.credential);
        return;
      }

      if (phase === 'awaiting-next-assertion') {
        collectedAssertions.push(parsed);
        if (collectedAssertions.length < expectedTotalAssertions) {
          sendEncryptedCtap(buildGetNextAssertionCtap());
          return;
        }

        let selectedIdx = 0;
        if (this.options.selectAssertion) {
          selectedIdx = await this.options.selectAssertion(collectedAssertions);
          if (
            !Number.isInteger(selectedIdx) ||
            selectedIdx < 0 ||
            selectedIdx >= collectedAssertions.length
          ) {
            throw new HybridWebAuthnError('Passkey account selection cancelled', {
              code: 'cancelled',
              domExceptionName: 'NotAllowedError',
            });
          }
        }
        this.finishSuccess(collectedAssertions[selectedIdx]!.credential);
      }
    };

    ws.addEventListener('open', () => {
      if (this.settled) return;
      try {
        const initialMessage = handshake.buildClientHandshakeMessage();
        phase = 'awaiting-handshake-response';
        ws.send(initialMessage);
        this.emitState('tunnel-connected', {
          tunnelDomain: advert.tunnelDomain,
          tunnelUrl: advert.tunnelUrl,
        });
      } catch (error) {
        this.finishError(
          error instanceof HybridWebAuthnError
            ? error
            : new HybridWebAuthnError(`Handshake initiation failed: ${String(error)}`, {
                code: 'handshake-failed',
                cause: error,
              }),
        );
      }
    });

    ws.addEventListener('message', (event) => {
      if (this.settled) return;
      messageQueue = messageQueue
        .then(() => handleFrame(event.data))
        .catch((error) => {
          if (this.settled) return;
          this.finishError(
            error instanceof HybridWebAuthnError
              ? error
              : new HybridWebAuthnError(`Hybrid protocol error: ${String(error)}`, {
                  code: 'protocol-error',
                  cause: error,
                }),
          );
        });
    });

    ws.addEventListener('error', (event) => {
      if (this.settled) return;
      const msg =
        event && typeof event === 'object' && 'message' in event
          ? String((event as { message?: unknown }).message)
          : 'caBLEv2 tunnel WebSocket error';
      this.finishError(
        new HybridWebAuthnError(msg, {
          code: 'tunnel-error',
          domExceptionName: 'NotAllowedError',
        }),
      );
    });

    ws.addEventListener('close', (event) => {
      if (this.settled) return;
      const detail = event?.reason ? ` (${event.reason})` : '';
      this.finishError(
        new HybridWebAuthnError(
          `caBLEv2 tunnel closed unexpectedly (code ${event?.code ?? 'unknown'})${detail}`,
          {
            code: 'tunnel-error',
            domExceptionName: 'NotAllowedError',
          },
        ),
      );
    });
  }

  get isStarted(): boolean {
    return this.started;
  }

  get isSettled(): boolean {
    return this.settled;
  }
}

export function createHybridWebAuthnSession(
  options: HybridWebAuthnSessionOptions,
): HybridWebAuthnSession {
  return new HybridWebAuthnSession(options);
}
