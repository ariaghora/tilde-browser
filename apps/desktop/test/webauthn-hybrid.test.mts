import test from 'node:test';
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire, registerHooks } from 'node:module';
import type * as CborModule from '../src/main/webauthn-cbor';
import type * as HybridModule from '../src/main/webauthn-hybrid';

const require = createRequire(import.meta.url);
const testDir = path.dirname(fileURLToPath(import.meta.url));
const hasBuiltDist =
  fs.existsSync(path.resolve(testDir, '../dist/main/webauthn-cbor.js')) &&
  fs.existsSync(path.resolve(testDir, '../dist/main/webauthn-hybrid.js'));

if (!hasBuiltDist && typeof registerHooks === 'function') {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        (specifier.startsWith('./') || specifier.startsWith('../')) &&
        !path.extname(specifier) &&
        context.parentURL?.startsWith('file:')
      ) {
        const candidate = path.resolve(
          path.dirname(fileURLToPath(context.parentURL)),
          `${specifier}.ts`,
        );
        if (fs.existsSync(candidate)) {
          return { url: pathToFileURL(candidate).href, shortCircuit: true };
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

function loadDesktopModule<T>(distRel: string, srcRel: string): T {
  return require(path.resolve(testDir, hasBuiltDist ? distRel : srcRel)) as T;
}

const cbor = loadDesktopModule<typeof CborModule>(
  '../dist/main/webauthn-cbor.js',
  '../src/main/webauthn-cbor.ts',
);
const hybrid = loadDesktopModule<typeof HybridModule>(
  '../dist/main/webauthn-hybrid.js',
  '../src/main/webauthn-hybrid.ts',
);

// ---------------------------------------------------------------------------
// 0. Guardrails: Zero Electron Value Imports & Zero External Dependencies
// ---------------------------------------------------------------------------

test('webauthn-cbor.ts and webauthn-hybrid.ts have zero electron value imports and zero external deps', () => {
  for (const relPath of ['../src/main/webauthn-cbor.ts', '../src/main/webauthn-hybrid.ts']) {
    const src = fs.readFileSync(path.resolve(testDir, relPath), 'utf8');
    const importMatches = [...src.matchAll(/^\s*import\s+(type\s+)?[\s\S]*?\s+from\s+['"]([^'"]+)['"]/gm)];
    for (const match of importMatches) {
      const isTypeOnly = Boolean(match[1]);
      const specifier = match[2]!;
      assert.notEqual(
        specifier,
        'electron',
        `${relPath} must not import from 'electron'`,
      );
      if (!isTypeOnly) {
        assert.ok(
          specifier.startsWith('node:') || specifier.startsWith('./') || specifier.startsWith('../'),
          `${relPath} has disallowed runtime import: ${specifier}`,
        );
      }
    }
  }
});

// ---------------------------------------------------------------------------
// 1. Canonical CTAP2 CBOR Codec Tests
// ---------------------------------------------------------------------------

test('CBOR round-trips integers (unsigned & negative), bstr, tstr, arrays, booleans, null', () => {
  const sample = new Map<number | string, CborModule.CborValue>([
    [0, 0],
    [1, 23],
    [2, 24],
    [3, 255],
    [4, 256],
    [5, 65535],
    [6, 65536],
    [7, 0xffffffff],
    [8, 0x1_0000_0000],
    [9, Number.MAX_SAFE_INTEGER],
    [10, (1n << 64n) - 1n],
    [-1, -1],
    [-2, -7],
    [-3, -24],
    [-4, -25],
    [-5, -256],
    [-6, -257],
    [-7, -65536],
    [-8, -65537],
    [-9, -4294967296],
    [-10, -(1n << 63n)],
    ['emptyBytes', Buffer.alloc(0)],
    ['bytes', Buffer.from([0xde, 0xad, 0xbe, 0xef])],
    ['text', 'hello 世界 🔑'],
    ['bools', [true, false, null, []]],
  ]);

  const encoded = cbor.cborEncode(sample);
  const decoded = cbor.cborDecode(encoded) as Map<number | string, CborModule.CborValue>;
  assert.ok(decoded instanceof Map);
  assert.equal(decoded.get(0), 0);
  assert.equal(decoded.get(1), 23);
  assert.equal(decoded.get(2), 24);
  assert.equal(decoded.get(7), 0xffffffff);
  assert.equal(decoded.get(8), 0x1_0000_0000);
  assert.equal(decoded.get(9), Number.MAX_SAFE_INTEGER);
  assert.equal(decoded.get(10), (1n << 64n) - 1n);
  assert.equal(decoded.get(-1), -1);
  assert.equal(decoded.get(-2), -7);
  assert.equal(decoded.get(-6), -257);
  assert.equal(decoded.get(-9), -4294967296);
  assert.equal(decoded.get(-10), -(1n << 63n));
  assert.deepEqual(decoded.get('emptyBytes'), Buffer.alloc(0));
  assert.deepEqual(decoded.get('bytes'), Buffer.from([0xde, 0xad, 0xbe, 0xef]));
  assert.equal(decoded.get('text'), 'hello 世界 🔑');
  assert.deepEqual(decoded.get('bools'), [true, false, null, []]);
});

test('CBOR map enforces strict CTAP2 canonical key sorting (uint asc, neg int, tstr by byte length then lex)', () => {
  // Intentionally scrambled insertion order
  const map = new Map<number | string, CborModule.CborValue>([
    ['aaa', 1],
    ['b', 2],
    ['é', 3], // 2 UTF-8 bytes: 0xc3 0xa9
    ['aa', 4], // 2 UTF-8 bytes: 0x61 0x61 -> comes before 'é'
    ['a', 5],
    [-3, 'y'],
    [256, 'big-uint'],
    [-1, 'crv'],
    [3, -7],
    [1, 2],
    [-2, 'x'],
    [24, 'u8'],
    [0, 'zero'],
  ]);

  const encoded = cbor.cborEncode(map);
  const decoded = cbor.cborDecode(encoded) as Map<number | string, CborModule.CborValue>;
  const decodedKeys = [...decoded.keys()];

  assert.deepEqual(decodedKeys, [
    0,
    1,
    3,
    24,
    256,
    -1,
    -2,
    -3,
    'a',
    'b',
    'aa',
    'é',
    'aaa',
  ]);
});

test('CBOR cborDecodeFirst parses embedded prefix and cborDecode rejects trailing/malformed inputs', () => {
  const embedded = cbor.cborEncode(new Map([[1, 2], [3, -7]]));
  const combined = Buffer.concat([Buffer.from([0xaa, 0xbb]), embedded, Buffer.from([0xcc, 0xdd])]);

  const first = cbor.cborDecodeFirst(combined, 2);
  assert.equal(first.bytesRead, embedded.length);
  assert.ok(first.value instanceof Map);
  assert.equal(first.value.get(3), -7);

  assert.throws(() => cbor.cborDecode(combined.subarray(2)), cbor.CborError);
  // Truncated byte string
  assert.throws(() => cbor.cborDecode(Buffer.from([0x44, 0x01, 0x02])), cbor.CborError);
  // OOM-hostile 4GB length claim in 5-byte buffer
  assert.throws(() => cbor.cborDecode(Buffer.from([0x5a, 0xff, 0xff, 0xff, 0xff])), cbor.CborError);
  // Indefinite-length map (forbidden in CTAP2)
  assert.throws(() => cbor.cborDecode(Buffer.from([0xbf, 0xff])), cbor.CborError);
  // Duplicate map keys
  assert.throws(() => cbor.cborDecode(Buffer.from([0xa2, 0x01, 0x01, 0x01, 0x02])), cbor.CborError);
  // Invalid UTF-8 text string
  assert.throws(() => cbor.cborDecode(Buffer.from([0x62, 0xff, 0xfe])), cbor.CborError);
  // Recursion depth bound
  const deepArrays = Buffer.concat([Buffer.alloc(80, 0x81), Buffer.from([0x00])]);
  assert.throws(() => cbor.cborDecode(deepArrays), cbor.CborError);
});

// ---------------------------------------------------------------------------
// 2. FIDO:/ QR Encoding / Decoding & generateHybridQrData Tests
// ---------------------------------------------------------------------------

test('FIDO:/ chunked base-10 encoding round-trips all partial and full chunk lengths', () => {
  for (const len of [1, 2, 3, 4, 5, 6, 7, 8, 13, 14, 15, 20, 64, 99]) {
    const raw = crypto.randomBytes(len);
    const uri = hybrid.encodeFidoQrUri(raw);
    assert.ok(uri.startsWith('FIDO:/'));
    const digits = uri.slice('FIDO:/'.length);
    assert.match(digits, /^\d+$/);
    const expectedDigits =
      Math.floor(len / 7) * 17 + hybrid.FIDO_QR_PARTIAL_CHUNK_DIGITS[len % 7]!;
    assert.equal(digits.length, expectedDigits, `length mismatch for ${len} bytes`);
    const decoded = hybrid.decodeFidoQrUri(uri);
    assert.deepEqual(decoded, raw);
  }

  // Known deterministic vector: 1 byte [0xff] -> 255 -> "FIDO:/255"
  assert.equal(hybrid.encodeFidoQrUri(Buffer.from([0xff])), 'FIDO:/255');
  assert.deepEqual(hybrid.decodeFidoQrUri('FIDO:/255'), Buffer.from([0xff]));
  // 2 bytes little-endian [0x01, 0x02] -> 0x0201 = 513 -> "FIDO:/00513"
  assert.equal(hybrid.encodeFidoQrUri(Buffer.from([0x01, 0x02])), 'FIDO:/00513');
  assert.deepEqual(hybrid.decodeFidoQrUri('FIDO:/00513'), Buffer.from([0x01, 0x02]));

  // Invalid QR URIs
  assert.throws(() => hybrid.decodeFidoQrUri('https://example.com'));
  assert.throws(() => hybrid.decodeFidoQrUri('FIDO:/12')); // 2 digits not in partial table
  assert.throws(() => hybrid.decodeFidoQrUri('FIDO:/999')); // > 255 for 1-byte chunk
  assert.throws(() => hybrid.decodeFidoQrUri('FIDO:/abc'));
});

test('generateHybridQrData encodes exact CTAP 2.2 CBOR map for create ("mc") and get ("ga")', () => {
  const fixedTime = 1_760_000_000;
  for (const operation of ['get', 'create'] as const) {
    const qr = hybrid.generateHybridQrData({ operation, nowSeconds: fixedTime });
    assert.ok(qr.uri.startsWith('FIDO:/'));
    assert.equal(qr.publicKeyCompressed.length, 33);
    assert.equal(qr.publicKeyUncompressed.length, 65);
    assert.equal(qr.publicKeyUncompressed[0], 0x04);
    assert.equal(qr.qrSecret.length, 16);
    assert.equal(qr.tunnelId.length, 16);
    assert.equal(qr.eidKey.length, 64);

    const decodedBytes = hybrid.decodeFidoQrUri(qr.uri);
    assert.deepEqual(decodedBytes, qr.cborPayload);

    const map = cbor.cborDecode(decodedBytes) as Map<number, CborModule.CborValue>;
    assert.ok(map instanceof Map);
    assert.deepEqual(map.get(0), qr.publicKeyCompressed);
    assert.deepEqual(map.get(1), qr.qrSecret);
    assert.equal(map.get(2), 2);
    assert.equal(map.get(3), fixedTime);
    assert.equal(map.get(4), false);
    assert.equal(map.get(5), operation === 'create' ? 'mc' : 'ga');

    // Verify compressed key decompresses to exact uncompressed key
    assert.deepEqual(
      hybrid.decompressP256PublicKey(qr.publicKeyCompressed),
      qr.publicKeyUncompressed,
    );
  }
});

// ---------------------------------------------------------------------------
// 3. HKDF-SHA256, BLE Advert Trial Decryption & Tunnel Domain Decoding Tests
// ---------------------------------------------------------------------------

test('deriveCableKey matches RFC 5869 HKDF-SHA256 with uint32_le(purpose) info', () => {
  const manualHkdfSha256 = (ikm: Buffer, salt: Buffer, info: Buffer, len: number): Buffer => {
    const realSalt = salt.length > 0 ? salt : Buffer.alloc(32, 0);
    const prk = crypto.createHmac('sha256', realSalt).update(ikm).digest();
    const blocks: Buffer[] = [];
    let prev = Buffer.alloc(0);
    let counter = 1;
    while (Buffer.concat(blocks).length < len) {
      prev = crypto
        .createHmac('sha256', prk)
        .update(prev)
        .update(info)
        .update(Buffer.from([counter]))
        .digest();
      blocks.push(prev);
      counter += 1;
    }
    return Buffer.concat(blocks).subarray(0, len);
  };

  const secret = crypto.randomBytes(16);
  const eid = crypto.randomBytes(16);

  const eidKey = hybrid.deriveCableKey(secret, null, hybrid.CABLE_KEY_PURPOSE_EID_KEY, 64);
  assert.deepEqual(
    eidKey,
    manualHkdfSha256(secret, Buffer.alloc(0), Buffer.from([1, 0, 0, 0]), 64),
  );

  const tunnelId = hybrid.deriveCableKey(secret, null, hybrid.CABLE_KEY_PURPOSE_TUNNEL_ID, 16);
  assert.deepEqual(
    tunnelId,
    manualHkdfSha256(secret, Buffer.alloc(0), Buffer.from([2, 0, 0, 0]), 16),
  );

  const psk = hybrid.deriveCableKey(secret, eid, hybrid.CABLE_KEY_PURPOSE_PSK, 32);
  assert.deepEqual(psk, manualHkdfSha256(secret, eid, Buffer.from([3, 0, 0, 0]), 32));
});

test('decodeTunnelServerDomain handles assigned domains 0/1, rejects unknown <256, and hashes >=256', () => {
  assert.equal(hybrid.decodeTunnelServerDomain(0), 'cable.ua5v.com');
  assert.equal(hybrid.decodeTunnelServerDomain(1), 'cable.auth.com');
  assert.equal(hybrid.decodeTunnelServerDomain(2), null);
  assert.equal(hybrid.decodeTunnelServerDomain(255), null);
  assert.equal(hybrid.decodeTunnelServerDomain(-1), null);
  assert.equal(hybrid.decodeTunnelServerDomain(0x10000), null);

  // Verify hashed domain derivation for >= 256 against exact 31-byte SHA-256 spec
  for (const encoded of [256, 257, 1337, 65535]) {
    const domain = hybrid.decodeTunnelServerDomain(encoded);
    assert.ok(domain !== null);
    assert.match(domain, /^cable\.[a-z2-7]+\.(com|org|net|info)$/);

    const expectedInput = Buffer.concat([
      Buffer.from('caBLEv2 tunnel server domain', 'ascii'),
      Buffer.from([encoded & 0xff, (encoded >> 8) & 0xff, 0x00]),
    ]);
    assert.equal(expectedInput.length, 31);
    const digest = crypto.createHash('sha256').update(expectedInput).digest();
    let val = digest.readBigUInt64LE(0);
    const tld = ['.com', '.org', '.net', '.info'][Number(val & 3n)]!;
    val >>= 2n;
    const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
    let label = '';
    while (val !== 0n) {
      label += alphabet[Number(val & 31n)]!;
      val >>= 5n;
    }
    assert.equal(domain, `cable.${label}${tld}`);
  }
});

test('trialDecryptBleAdvert verifies HMAC, AES-256-ECB decrypt, flags, and tunnel URL (positive & negative)', () => {
  const qr = hybrid.generateHybridQrData({ operation: 'get' });
  const nonce = crypto.randomBytes(10);
  const routingId = Buffer.from([0x12, 0x34, 0x56]);

  for (const encodedDomain of [0, 1, 256]) {
    const { advert, decryptedEid } = hybrid.encryptBleAdvert(qr.qrSecret, {
      nonce,
      routingId,
      encodedDomain,
    });
    assert.equal(advert.length, 20);

    const parsed = hybrid.trialDecryptBleAdvert(qr.qrSecret, advert);
    assert.ok(parsed !== null);
    assert.deepEqual(parsed.decryptedEid, decryptedEid);
    assert.deepEqual(parsed.nonce, nonce);
    assert.deepEqual(parsed.routingId, routingId);
    assert.equal(parsed.encodedDomain, encodedDomain);
    assert.equal(parsed.tunnelDomain, hybrid.decodeTunnelServerDomain(encodedDomain));
    assert.deepEqual(parsed.tunnelId, qr.tunnelId);
    assert.equal(
      parsed.tunnelUrl,
      `wss://${parsed.tunnelDomain}/cable/connect/123456/${qr.tunnelId.toString('hex').toUpperCase()}`,
    );
    assert.deepEqual(
      parsed.psk,
      hybrid.deriveCableKey(qr.qrSecret, decryptedEid, hybrid.CABLE_KEY_PURPOSE_PSK, 32),
    );
  }

  // Negative cases:
  const { advert } = hybrid.encryptBleAdvert(qr.qrSecret, {
    nonce,
    routingId,
    encodedDomain: 1,
  });

  // Wrong secret
  assert.equal(hybrid.trialDecryptBleAdvert(crypto.randomBytes(16), advert), null);

  // Tampered HMAC tag
  const tamperedTag = Buffer.from(advert);
  tamperedTag[19]! ^= 0x01;
  assert.equal(hybrid.trialDecryptBleAdvert(qr.qrSecret, tamperedTag), null);

  // Tampered ciphertext
  const tamperedCt = Buffer.from(advert);
  tamperedCt[0]! ^= 0x80;
  assert.equal(hybrid.trialDecryptBleAdvert(qr.qrSecret, tamperedCt), null);

  // Non-zero reserved flags byte
  const badFlags = hybrid.encryptBleAdvert(qr.qrSecret, {
    nonce,
    routingId,
    encodedDomain: 1,
    flags: 0x01,
  });
  assert.equal(hybrid.trialDecryptBleAdvert(qr.qrSecret, badFlags.advert), null);

  // Unknown assigned domain (42 < 256)
  const unknownDomain = hybrid.encryptBleAdvert(qr.qrSecret, {
    nonce,
    routingId,
    encodedDomain: 42,
  });
  assert.equal(hybrid.trialDecryptBleAdvert(qr.qrSecret, unknownDomain.advert), null);

  // Wrong advert length
  assert.equal(hybrid.trialDecryptBleAdvert(qr.qrSecret, advert.subarray(0, 16)), null);
});

// ---------------------------------------------------------------------------
// 4. Noise KNpsk0 Handshake & Padded CableCrypter Tests
// ---------------------------------------------------------------------------

test('Noise KNpsk0 handshake derives matching bidirectional traffic keys and rejects tampering', () => {
  const qr = hybrid.generateHybridQrData({ operation: 'get' });
  const psk = crypto.randomBytes(32);

  const initiator = new hybrid.CableNoiseHandshake({
    psk,
    qrPrivateKey: qr.privateKey,
    qrPublicKeyUncompressed: qr.publicKeyUncompressed,
  });
  const clientMsg = initiator.buildClientHandshakeMessage();
  assert.equal(clientMsg.length, 81);

  const responder = hybrid.respondToCableNoiseHandshake({
    psk,
    peerQrPublicKey: qr.publicKeyCompressed,
    clientHandshakeMessage: clientMsg,
  });
  assert.equal(responder.responseMessage.length, 81);

  const clientRes = initiator.processAuthenticatorResponse(responder.responseMessage);
  assert.deepEqual(clientRes.handshakeHash, responder.handshakeHash);
  assert.deepEqual(clientRes.writeKey, responder.readKey);
  assert.deepEqual(clientRes.readKey, responder.writeKey);

  // Bidirectional encrypted padded traffic
  for (const len of [0, 1, 15, 31, 32, 33, 63, 64, 512]) {
    const payload = crypto.randomBytes(len);
    const encC2P = clientRes.crypter.encrypt(payload);
    // Ciphertext = 32-byte-multiple padded plaintext + 16-byte GCM auth tag
    assert.equal((encC2P.length - 16) % 32, 0);
    assert.deepEqual(responder.crypter.decrypt(encC2P), payload);

    const encP2C = responder.crypter.encrypt(payload);
    assert.equal((encP2C.length - 16) % 32, 0);
    assert.deepEqual(clientRes.crypter.decrypt(encP2C), payload);
  }

  // Tampered ciphertext fails without advancing readSequence
  const seqBefore = clientRes.crypter.readSequence;
  const goodFrame = responder.crypter.encrypt(Buffer.from('hello'));
  const badFrame = Buffer.from(goodFrame);
  badFrame[0]! ^= 0xff;
  assert.throws(() => clientRes.crypter.decrypt(badFrame), hybrid.HybridWebAuthnError);
  assert.equal(clientRes.crypter.readSequence, seqBefore);
  assert.deepEqual(clientRes.crypter.decrypt(goodFrame), Buffer.from('hello'));

  // Wrong PSK fails handshake
  const badPskInitiator = new hybrid.CableNoiseHandshake({
    psk: crypto.randomBytes(32),
    qrPrivateKey: qr.privateKey,
  });
  const badClientMsg = badPskInitiator.buildClientHandshakeMessage();
  assert.throws(
    () =>
      hybrid.respondToCableNoiseHandshake({
        psk,
        peerQrPublicKey: qr.publicKeyCompressed,
        clientHandshakeMessage: badClientMsg,
      }),
    hybrid.HybridWebAuthnError,
  );

  // Tampered responder message fails client authentication
  const initiator2 = new hybrid.CableNoiseHandshake({
    psk,
    qrPrivateKey: qr.privateKey,
  });
  const cMsg2 = initiator2.buildClientHandshakeMessage();
  const resp2 = hybrid.respondToCableNoiseHandshake({
    psk,
    peerQrPublicKey: qr.publicKeyCompressed,
    clientHandshakeMessage: cMsg2,
  });
  const tamperedResp = Buffer.from(resp2.responseMessage);
  tamperedResp[80]! ^= 0x01;
  assert.throws(
    () => initiator2.processAuthenticatorResponse(tamperedResp),
    hybrid.HybridWebAuthnError,
  );
});

// ---------------------------------------------------------------------------
// 5. Loopback Mock iPhone / Android caBLEv2 Authenticator Test Harness
// ---------------------------------------------------------------------------

class FakeBleScanner implements HybridModule.BleScannerHandle {
  private readonly listeners = new Set<(event: HybridModule.BleScannerEvent) => void>();
  stopped = false;

  onEvent(listener: (event: HybridModule.BleScannerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: HybridModule.BleScannerEvent): void {
    if (this.stopped) return;
    for (const listener of [...this.listeners]) {
      listener(event);
    }
  }

  stop(): void {
    this.stopped = true;
  }
}

class LoopbackWebSocket implements HybridModule.HybridWebSocketLike {
  binaryType = 'arraybuffer';
  readyState = 0; // CONNECTING
  closed = false;
  closeCode?: number;
  readonly sentFrames: Buffer[] = [];
  private readonly handlers = new Map<string, Set<(...args: unknown[]) => void>>();
  peer: LoopbackWebSocket | null = null;

  addEventListener(type: string, listener: (...args: unknown[]) => void): void {
    let set = this.handlers.get(type);
    if (!set) {
      set = new Set();
      this.handlers.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (...args: unknown[]) => void): void {
    this.handlers.get(type)?.delete(listener);
  }

  emitLocal(type: string, arg?: unknown): void {
    const set = this.handlers.get(type);
    if (!set) return;
    for (const fn of [...set]) {
      fn(arg);
    }
  }

  openPair(): void {
    this.readyState = 1;
    if (this.peer) this.peer.readyState = 1;
    queueMicrotask(() => {
      if (!this.closed) this.emitLocal('open');
      if (this.peer && !this.peer.closed) this.peer.emitLocal('open');
    });
  }

  send(data: Uint8Array | ArrayBuffer | Buffer): void {
    if (this.closed) return;
    const buf = Buffer.from(hybrid.toBuffer(data));
    this.sentFrames.push(buf);
    const peer = this.peer;
    if (peer && !peer.closed) {
      const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      queueMicrotask(() => {
        if (!peer.closed) {
          peer.emitLocal('message', { data: ab });
        }
      });
    }
  }

  close(code = 1000, reason = ''): void {
    if (this.closed) return;
    this.closed = true;
    this.closeCode = code;
    this.readyState = 3;
    const peer = this.peer;
    queueMicrotask(() => {
      this.emitLocal('close', { code, reason });
      if (peer && !peer.closed) {
        peer.closed = true;
        peer.readyState = 3;
        peer.emitLocal('close', { code, reason });
      }
    });
  }
}

function createLoopbackWebSocketPair(): [LoopbackWebSocket, LoopbackWebSocket] {
  const client = new LoopbackWebSocket();
  const server = new LoopbackWebSocket();
  client.peer = server;
  server.peer = client;
  return [client, server];
}

interface MockPasskeyCredential {
  readonly credentialId: Buffer;
  readonly rpId: string;
  readonly userId: Buffer;
  readonly userName: string;
  readonly userDisplayName: string;
  readonly keyPair: crypto.KeyPairKeyObjectResult;
  readonly cosePublicKey: Map<number, CborModule.CborValue>;
  signCount: number;
}

function createMockP256Credential(
  rpId: string,
  userName: string,
  userDisplayName: string,
): MockPasskeyCredential {
  const keyPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = keyPair.publicKey.export({ format: 'jwk' });
  const x = Buffer.from(jwk.x!, 'base64url');
  const y = Buffer.from(jwk.y!, 'base64url');
  const cosePublicKey = new Map<number, CborModule.CborValue>([
    [1, 2], // kty: EC2
    [3, -7], // alg: ES256
    [-1, 1], // crv: P-256
    [-2, x],
    [-3, y],
  ]);
  return {
    credentialId: crypto.randomBytes(32),
    rpId,
    userId: crypto.randomBytes(16),
    userName,
    userDisplayName,
    keyPair,
    cosePublicKey,
    signCount: 1,
  };
}

function buildMockAuthenticator(options: {
  readonly qrUri: string;
  readonly encodedDomain?: number;
  readonly credentials?: MockPasskeyCredential[];
  readonly sendUpdateBeforeCtap?: boolean;
  readonly forceCtapError?: number;
}) {
  // 1. Scan QR code just like a real iPhone/Android camera!
  const qrCborBytes = hybrid.decodeFidoQrUri(options.qrUri);
  const qrMap = cbor.cborDecode(qrCborBytes) as Map<number, CborModule.CborValue>;
  const peerQrPub33 = qrMap.get(0) as Buffer;
  const qrSecret = qrMap.get(1) as Buffer;

  const nonce = crypto.randomBytes(10);
  const routingId = crypto.randomBytes(3);
  const encodedDomain = options.encodedDomain ?? 1; // Apple cable.auth.com
  const { advert, decryptedEid } = hybrid.encryptBleAdvert(qrSecret, {
    nonce,
    routingId,
    encodedDomain,
  });
  const psk = hybrid.deriveCableKey(qrSecret, decryptedEid, hybrid.CABLE_KEY_PURPOSE_PSK, 32);
  const tunnelId = hybrid.deriveCableKey(qrSecret, null, hybrid.CABLE_KEY_PURPOSE_TUNNEL_ID, 16);
  const expectedTunnelUrl = hybrid.buildCableTunnelUrl(
    hybrid.decodeTunnelServerDomain(encodedDomain)!,
    routingId,
    tunnelId,
  );

  let receivedUrl = '';
  let receivedProtocols: string | string[] = [];
  let receivedShutdown = false;
  let lastCreatedCredential: MockPasskeyCredential | null = null;
  const receivedCtapCommands: number[] = [];

  const webSocketFactory: HybridModule.HybridWebSocketFactory = (url, protocols) => {
    receivedUrl = url;
    receivedProtocols = protocols;
    const [clientWs, phoneWs] = createLoopbackWebSocketPair();

    let crypter: HybridModule.CableCrypter | null = null;
    let pendingNextAssertions: Array<Map<number, CborModule.CborValue>> = [];

    phoneWs.addEventListener('message', (event) => {
      const frame = Buffer.from(
        new Uint8Array((event as { data: ArrayBuffer }).data),
      );

      if (!crypter) {
        // Noise KNpsk0 responder handshake
        const res = hybrid.respondToCableNoiseHandshake({
          psk,
          peerQrPublicKey: peerQrPub33,
          clientHandshakeMessage: frame,
        });
        crypter = res.crypter;
        phoneWs.send(res.responseMessage);

        // Immediately send encrypted post-handshake message with getInfo
        const getInfo = cbor.cborEncode(
          new Map<number, CborModule.CborValue>([
            [1, ['FIDO_2_0', 'FIDO_2_1']],
            [2, ['credProtect']],
            [3, Buffer.alloc(16, 0xaa)],
            [4, { rk: true, up: true, uv: true }],
          ]),
        );
        const postHandshake = cbor.cborEncode(
          new Map<number, CborModule.CborValue>([
            [1, getInfo],
            [3, ['ctap']],
          ]),
        );
        phoneWs.send(crypter.encrypt(postHandshake));
        return;
      }

      const plaintext = crypter.decrypt(frame);
      const msgType = plaintext[0]!;
      const body = plaintext.subarray(1);

      if (msgType === hybrid.CablePayloadType.Shutdown) {
        receivedShutdown = true;
        return;
      }
      if (msgType !== hybrid.CablePayloadType.CTAP) {
        return;
      }

      const ctapCmd = body[0]!;
      receivedCtapCommands.push(ctapCmd);

      if (options.sendUpdateBeforeCtap) {
        // Simulate real iOS/Android sending a kUpdate (0x02) frame before CTAP reply
        phoneWs.send(
          crypter.encrypt(
            Buffer.concat([
              Buffer.from([hybrid.CablePayloadType.Update]),
              cbor.cborEncode(new Map([[1, Buffer.from([1, 2, 3])]])),
            ]),
          ),
        );
      }

      if (options.forceCtapError !== undefined) {
        phoneWs.send(
          crypter.encrypt(
            Buffer.from([hybrid.CablePayloadType.CTAP, options.forceCtapError]),
          ),
        );
        return;
      }

      if (ctapCmd === hybrid.CtapCommand.MakeCredential) {
        const req = cbor.cborDecode(body.subarray(1)) as Map<number, CborModule.CborValue>;
        const rpMap = req.get(2) as Map<string, CborModule.CborValue>;
        const userMap = req.get(3) as Map<string, CborModule.CborValue>;
        const rpId = rpMap.get('id') as string;
        const cred = createMockP256Credential(
          rpId,
          (userMap.get('name') as string) || 'user',
          (userMap.get('displayName') as string) || 'User',
        );
        lastCreatedCredential = cred;

        const rpIdHash = crypto.createHash('sha256').update(rpId, 'utf8').digest();
        const flags = Buffer.from([0x45]); // UP (0x01) | UV (0x04) | AT (0x40)
        const signCount = Buffer.alloc(4);
        signCount.writeUInt32BE(cred.signCount, 0);
        const aaguid = Buffer.alloc(16, 0x11);
        const credIdLen = Buffer.alloc(2);
        credIdLen.writeUInt16BE(cred.credentialId.length, 0);
        const coseBytes = cbor.cborEncode(cred.cosePublicKey);
        const authData = Buffer.concat([
          rpIdHash,
          flags,
          signCount,
          aaguid,
          credIdLen,
          cred.credentialId,
          coseBytes,
        ]);

        const respCbor = cbor.cborEncode(
          new Map<number, CborModule.CborValue>([
            [1, 'none'],
            [2, authData],
            [3, new Map()],
          ]),
        );
        phoneWs.send(
          crypter.encrypt(
            Buffer.concat([
              Buffer.from([hybrid.CablePayloadType.CTAP, hybrid.CtapStatus.OK]),
              respCbor,
            ]),
          ),
        );
        return;
      }

      if (ctapCmd === hybrid.CtapCommand.GetAssertion) {
        const req = cbor.cborDecode(body.subarray(1)) as Map<number, CborModule.CborValue>;
        const rpId = req.get(1) as string;
        const clientDataHash = req.get(2) as Buffer;
        const matching = (options.credentials ?? []).filter((c) => c.rpId === rpId);
        if (matching.length === 0) {
          phoneWs.send(
            crypter.encrypt(
              Buffer.from([hybrid.CablePayloadType.CTAP, hybrid.CtapStatus.ERR_NO_CREDENTIALS]),
            ),
          );
          return;
        }

        const buildAssertionMap = (
          cred: MockPasskeyCredential,
          includeCount: number | null,
        ): Map<number, CborModule.CborValue> => {
          cred.signCount += 1;
          const rpIdHash = crypto.createHash('sha256').update(rpId, 'utf8').digest();
          const flags = Buffer.from([0x05]); // UP | UV
          const signCount = Buffer.alloc(4);
          signCount.writeUInt32BE(cred.signCount, 0);
          const authData = Buffer.concat([rpIdHash, flags, signCount]);

          const signer = crypto.createSign('sha256');
          signer.update(authData);
          signer.update(clientDataHash);
          const signature = signer.sign(cred.keyPair.privateKey);

          const respMap = new Map<number, CborModule.CborValue>([
            [1, { type: 'public-key', id: cred.credentialId }],
            [2, authData],
            [3, signature],
            [
              4,
              {
                id: cred.userId,
                name: cred.userName,
                displayName: cred.userDisplayName,
              },
            ],
          ]);
          if (includeCount !== null && includeCount > 1) {
            respMap.set(5, includeCount);
          }
          return respMap;
        };

        const firstMap = buildAssertionMap(matching[0]!, matching.length);
        pendingNextAssertions = matching
          .slice(1)
          .map((cred) => buildAssertionMap(cred, null));

        const respCbor = cbor.cborEncode(firstMap);
        phoneWs.send(
          crypter.encrypt(
            Buffer.concat([
              Buffer.from([hybrid.CablePayloadType.CTAP, hybrid.CtapStatus.OK]),
              respCbor,
            ]),
          ),
        );
        return;
      }

      if (ctapCmd === hybrid.CtapCommand.GetNextAssertion) {
        const nextMap = pendingNextAssertions.shift();
        if (!nextMap) {
          phoneWs.send(
            crypter.encrypt(
              Buffer.from([hybrid.CablePayloadType.CTAP, hybrid.CtapStatus.ERR_NO_CREDENTIALS]),
            ),
          );
          return;
        }
        const respCbor = cbor.cborEncode(nextMap);
        phoneWs.send(
          crypter.encrypt(
            Buffer.concat([
              Buffer.from([hybrid.CablePayloadType.CTAP, hybrid.CtapStatus.OK]),
              respCbor,
            ]),
          ),
        );
      }
    });

    clientWs.openPair();
    return clientWs;
  };

  return {
    advert,
    expectedTunnelUrl,
    webSocketFactory,
    getState: () => ({
      receivedUrl,
      receivedProtocols,
      receivedShutdown,
      lastCreatedCredential,
      receivedCtapCommands,
    }),
  };
}

// ---------------------------------------------------------------------------
// 6. End-to-End Loopback Mock Phone Ceremonies (get + multi-cred + create)
// ---------------------------------------------------------------------------

test('end-to-end loopback mock iPhone get() ceremony returns cryptographically valid assertion', async () => {
  const rpId = 'github.com';
  const origin = 'https://github.com';
  const challenge = crypto.randomBytes(32);
  const cred = createMockP256Credential(rpId, 'alice@example.com', 'Alice');

  const scanner = new FakeBleScanner();
  const stages: HybridModule.HybridSessionStateStage[] = [];

  let mockPhone!: ReturnType<typeof buildMockAuthenticator>;

  const session = new hybrid.HybridWebAuthnSession({
    operation: 'get',
    request: {
      rpId,
      challenge,
      origin,
      userVerification: 'preferred',
    },
    bleScannerFactory: () => scanner,
    webSocketFactory: (url, protocols) => mockPhone.webSocketFactory(url, protocols),
    onStateChange: (ev) => stages.push(ev.stage),
  });

  mockPhone = buildMockAuthenticator({
    qrUri: session.qrUri,
    encodedDomain: 1, // cable.auth.com
    credentials: [cred],
    sendUpdateBeforeCtap: true,
  });

  const runPromise = session.run();

  // Emit Bluetooth poweredOn, decoy non-matching adverts, then real phone advert
  scanner.emit({ type: 'state', state: 'poweredOn' });
  scanner.emit({ type: 'advert', data: crypto.randomBytes(20), rssi: -70 });
  scanner.emit({ type: 'advert', data: crypto.randomBytes(16), rssi: -65 });
  scanner.emit({ type: 'advert', data: mockPhone.advert, rssi: -42 });

  const result = (await runPromise) as HybridModule.HybridGetAssertionResult;

  assert.equal(scanner.stopped, true);
  assert.equal(mockPhone.getState().receivedUrl, mockPhone.expectedTunnelUrl);
  assert.deepEqual(mockPhone.getState().receivedProtocols, ['fido.cable']);
  assert.equal(mockPhone.getState().receivedShutdown, true);
  assert.deepEqual(mockPhone.getState().receivedCtapCommands, [hybrid.CtapCommand.GetAssertion]);

  assert.deepEqual(stages, [
    'qr-ready',
    'qr-ready',
    'ble-connecting',
    'tunnel-connected',
    'waiting-device',
    'completed',
  ]);

  // Verify returned WebAuthn assertion payload
  assert.equal(result.type, 'public-key');
  assert.equal(result.authenticatorAttachment, 'cross-platform');
  assert.equal(result.id, cred.credentialId.toString('base64url'));
  assert.equal(result.rawId, cred.credentialId.toString('base64url'));
  assert.equal(result.response.userHandle, cred.userId.toString('base64url'));

  const clientDataBytes = Buffer.from(result.response.clientDataJSON, 'base64url');
  const clientDataObj = JSON.parse(clientDataBytes.toString('utf8'));
  assert.deepEqual(clientDataObj, {
    type: 'webauthn.get',
    challenge: challenge.toString('base64url'),
    origin,
    crossOrigin: false,
  });

  // Cryptographically verify ECDSA P-256 signature over authData || SHA-256(clientDataJSON)
  const authData = Buffer.from(result.response.authenticatorData, 'base64url');
  const signature = Buffer.from(result.response.signature, 'base64url');
  const clientDataHash = crypto.createHash('sha256').update(clientDataBytes).digest();

  const verifier = crypto.createVerify('sha256');
  verifier.update(authData);
  verifier.update(clientDataHash);
  assert.equal(verifier.verify(cred.keyPair.publicKey, signature), true);
});

test('end-to-end loopback get() handles multi-credential authenticatorGetNextAssertion (0x03)', async () => {
  const rpId = 'google.com';
  const cred1 = createMockP256Credential(rpId, 'first@example.com', 'First User');
  const cred2 = createMockP256Credential(rpId, 'second@example.com', 'Second User');

  const scanner = new FakeBleScanner();
  let mockPhone!: ReturnType<typeof buildMockAuthenticator>;
  let seenAssertionCount = 0;

  const session = new hybrid.HybridWebAuthnSession({
    operation: 'get',
    request: {
      rpId,
      challenge: crypto.randomBytes(32),
      origin: 'https://accounts.google.com',
    },
    bleScannerFactory: () => scanner,
    webSocketFactory: (url, protocols) => mockPhone.webSocketFactory(url, protocols),
    selectAssertion: async (assertions) => {
      seenAssertionCount = assertions.length;
      return 1; // choose second passkey
    },
  });

  mockPhone = buildMockAuthenticator({
    qrUri: session.qrUri,
    encodedDomain: 0, // cable.ua5v.com
    credentials: [cred1, cred2],
  });

  const runPromise = session.run();
  scanner.emit({ type: 'advert', data: mockPhone.advert });

  const result = (await runPromise) as HybridModule.HybridGetAssertionResult;
  assert.equal(seenAssertionCount, 2);
  assert.deepEqual(mockPhone.getState().receivedCtapCommands, [
    hybrid.CtapCommand.GetAssertion,
    hybrid.CtapCommand.GetNextAssertion,
  ]);
  assert.equal(result.id, cred2.credentialId.toString('base64url'));
  assert.equal(result.response.userHandle, cred2.userId.toString('base64url'));
});

test('end-to-end loopback mock phone create() ceremony returns valid attestationObject, credentialId, and SPKI publicKey', async () => {
  const rpId = 'webauthn.io';
  const origin = 'https://webauthn.io';
  const challenge = crypto.randomBytes(32);
  const userId = crypto.randomBytes(16);

  const scanner = new FakeBleScanner();
  const stages: HybridModule.HybridSessionStateStage[] = [];
  let mockPhone!: ReturnType<typeof buildMockAuthenticator>;

  const session = new hybrid.HybridWebAuthnSession({
    operation: 'create',
    request: {
      rp: { id: rpId, name: 'WebAuthn.io' },
      user: { id: userId, name: 'bob@webauthn.io', displayName: 'Bob' },
      challenge,
      origin,
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      authenticatorSelection: {
        residentKey: 'required',
        userVerification: 'required',
      },
      extensions: { credProps: true },
    },
    bleScannerFactory: () => scanner,
    webSocketFactory: (url, protocols) => mockPhone.webSocketFactory(url, protocols),
    onStateChange: (ev) => stages.push(ev.stage),
  });

  mockPhone = buildMockAuthenticator({
    qrUri: session.qrUri,
    encodedDomain: 0,
  });

  const runPromise = session.run();
  scanner.emit({ type: 'advert', data: mockPhone.advert });

  const result = (await runPromise) as HybridModule.HybridMakeCredentialResult;
  const created = mockPhone.getState().lastCreatedCredential;
  assert.ok(created !== null);

  assert.equal(scanner.stopped, true);
  assert.equal(mockPhone.getState().receivedShutdown, true);
  assert.deepEqual(stages, [
    'qr-ready',
    'ble-connecting',
    'tunnel-connected',
    'waiting-device',
    'completed',
  ]);

  assert.equal(result.type, 'public-key');
  assert.equal(result.authenticatorAttachment, 'cross-platform');
  assert.equal(result.id, created.credentialId.toString('base64url'));
  assert.equal(result.rawId, created.credentialId.toString('base64url'));
  assert.equal(result.response.publicKeyAlgorithm, -7);
  assert.deepEqual(result.response.transports, ['hybrid']);
  assert.deepEqual(result.clientExtensionResults, { credProps: { rk: true } });

  // Verify attestationObject CBOR structure
  const attObjBytes = Buffer.from(result.response.attestationObject, 'base64url');
  const attObj = cbor.cborDecode(attObjBytes) as Map<string, CborModule.CborValue>;
  assert.equal(attObj.get('fmt'), 'none');
  assert.deepEqual(
    attObj.get('authData'),
    Buffer.from(result.response.authenticatorData, 'base64url'),
  );

  // Verify clientDataJSON
  const clientData = JSON.parse(
    Buffer.from(result.response.clientDataJSON, 'base64url').toString('utf8'),
  );
  assert.deepEqual(clientData, {
    type: 'webauthn.create',
    challenge: challenge.toString('base64url'),
    origin,
    crossOrigin: false,
  });

  // Import returned SPKI DER publicKey with node:crypto and verify a live signature from the created private key!
  assert.ok(typeof result.response.publicKey === 'string' && result.response.publicKey.length > 0);
  const spkiDer = Buffer.from(result.response.publicKey, 'base64url');
  const importedPub = crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
  const testMsg = Buffer.from('verify-spki-der-roundtrip');
  const sig = crypto.sign('sha256', testMsg, created.keyPair.privateKey);
  assert.equal(crypto.verify('sha256', testMsg, importedPub, sig), true);
});

// ---------------------------------------------------------------------------
// 7. Cancellation, BLE Subprocess Teardown & Bluetooth / CTAP Error Tests
// ---------------------------------------------------------------------------

test('session.cancel() and AbortSignal cleanly tear down BLE scanner and WebSocket', async () => {
  // 1. Cancel during BLE scan
  const scanner1 = new FakeBleScanner();
  const stages1: HybridModule.HybridSessionStateStage[] = [];
  const session1 = new hybrid.HybridWebAuthnSession({
    operation: 'get',
    request: { rpId: 'example.com', challenge: 'abc', origin: 'https://example.com' },
    bleScannerFactory: () => scanner1,
    onStateChange: (ev) => stages1.push(ev.stage),
  });
  const p1 = session1.run();
  session1.cancel('User clicked Cancel');
  await assert.rejects(
    p1,
    (err: unknown) =>
      err instanceof hybrid.HybridWebAuthnError &&
      err.code === 'cancelled' &&
      err.domExceptionName === 'NotAllowedError',
  );
  assert.equal(scanner1.stopped, true);
  assert.deepEqual(stages1, ['qr-ready', 'cancelled']);

  // 2. AbortSignal while tunnel WebSocket is open waiting for handshake reply
  const scanner2 = new FakeBleScanner();
  const [clientWs] = createLoopbackWebSocketPair();
  const ac = new AbortController();
  const session2 = new hybrid.HybridWebAuthnSession({
    operation: 'get',
    request: { rpId: 'example.com', challenge: 'abc', origin: 'https://example.com' },
    signal: ac.signal,
    bleScannerFactory: () => scanner2,
    webSocketFactory: () => {
      clientWs.openPair();
      return clientWs;
    },
  });
  const p2 = session2.run();
  const { advert } = hybrid.encryptBleAdvert(session2.qrData.qrSecret, {
    nonce: crypto.randomBytes(10),
    routingId: crypto.randomBytes(3),
    encodedDomain: 1,
  });
  scanner2.emit({ type: 'advert', data: advert });
  await new Promise((r) => setTimeout(r, 10));
  ac.abort();
  await assert.rejects(
    p2,
    (err: unknown) =>
      err instanceof hybrid.HybridWebAuthnError &&
      err.code === 'cancelled' &&
      err.domExceptionName === 'AbortError',
  );
  assert.equal(scanner2.stopped, true);
  assert.equal(clientWs.closed, true);
});

test('Bluetooth unauthorized, poweredOff, unsupported, missing binary, and CTAP2 error states', async () => {
  // 1. unauthorized -> failOnBluetoothError: true
  const scannerAuth = new FakeBleScanner();
  const stagesAuth: HybridModule.HybridSessionStateStage[] = [];
  const sAuth = new hybrid.HybridWebAuthnSession({
    operation: 'get',
    request: { rpId: 'example.com', challenge: 'abc', origin: 'https://example.com' },
    bleScannerFactory: () => scannerAuth,
    failOnBluetoothError: true,
    onStateChange: (ev) => stagesAuth.push(ev.stage),
  });
  const pAuth = sAuth.run();
  scannerAuth.emit({ type: 'state', state: 'unauthorized' });
  await assert.rejects(
    pAuth,
    (err: unknown) =>
      err instanceof hybrid.HybridWebAuthnError && err.code === 'bluetooth-permission',
  );
  assert.equal(scannerAuth.stopped, true);
  assert.deepEqual(stagesAuth, ['qr-ready', 'bluetooth-permission']);

  // 2. poweredOff -> live recovery when poweredOn arrives (default failOnBluetoothError: false)
  const scannerOff = new FakeBleScanner();
  const stagesOff: HybridModule.HybridSessionStateStage[] = [];
  const sOff = new hybrid.HybridWebAuthnSession({
    operation: 'get',
    request: { rpId: 'example.com', challenge: 'abc', origin: 'https://example.com' },
    bleScannerFactory: () => scannerOff,
    onStateChange: (ev) => stagesOff.push(ev.stage),
  });
  const pOff = sOff.run();
  scannerOff.emit({ type: 'state', state: 'poweredOff' });
  assert.equal(scannerOff.stopped, false);
  scannerOff.emit({ type: 'state', state: 'poweredOn' });
  sOff.cancel();
  await assert.rejects(pOff, hybrid.HybridWebAuthnError);
  assert.deepEqual(stagesOff, ['qr-ready', 'bluetooth-off', 'qr-ready', 'cancelled']);

  // 3. poweredOff -> failOnBluetoothError: true
  const scannerOffFail = new FakeBleScanner();
  const sOffFail = new hybrid.HybridWebAuthnSession({
    operation: 'get',
    request: { rpId: 'example.com', challenge: 'abc', origin: 'https://example.com' },
    bleScannerFactory: () => scannerOffFail,
    failOnBluetoothError: true,
  });
  const pOffFail = sOffFail.run();
  scannerOffFail.emit({ type: 'state', state: 'poweredOff' });
  await assert.rejects(
    pOffFail,
    (err: unknown) => err instanceof hybrid.HybridWebAuthnError && err.code === 'bluetooth-off',
  );

  // 4. missing scanner binary
  const sMissing = new hybrid.HybridWebAuthnSession({
    operation: 'get',
    request: { rpId: 'example.com', challenge: 'abc', origin: 'https://example.com' },
    bleScannerFactory: () =>
      hybrid.spawnMacBleScanner({
        fileExists: () => false,
      }),
  });
  await assert.rejects(
    sMissing.run(),
    (err: unknown) =>
      err instanceof hybrid.HybridWebAuthnError &&
      err.code === 'bluetooth-unavailable' &&
      err.domExceptionName === 'NotSupportedError',
  );

  // 5. CTAP2 ERR_CREDENTIAL_EXCLUDED (0x19 -> InvalidStateError)
  const scannerCtap = new FakeBleScanner();
  let mockPhone!: ReturnType<typeof buildMockAuthenticator>;
  const sCtap = new hybrid.HybridWebAuthnSession({
    operation: 'create',
    request: {
      rp: { id: 'example.com' },
      user: { id: 'user-1', name: 'u' },
      challenge: 'xyz',
      origin: 'https://example.com',
    },
    bleScannerFactory: () => scannerCtap,
    webSocketFactory: (url, protocols) => mockPhone.webSocketFactory(url, protocols),
  });
  mockPhone = buildMockAuthenticator({
    qrUri: sCtap.qrUri,
    forceCtapError: hybrid.CtapStatus.ERR_CREDENTIAL_EXCLUDED,
  });
  const pCtap = sCtap.run();
  scannerCtap.emit({ type: 'advert', data: mockPhone.advert });
  await assert.rejects(
    pCtap,
    (err: unknown) =>
      err instanceof hybrid.HybridWebAuthnError &&
      err.code === 'ctap-error' &&
      err.ctapStatus === hybrid.CtapStatus.ERR_CREDENTIAL_EXCLUDED &&
      err.domExceptionName === 'InvalidStateError',
  );
});

test('spawnMacBleScanner streams JSON lines from child process and tears down cleanly on stop()', async () => {
  const childCode = [
    'console.log(JSON.stringify({ type: "state", state: "poweredOn" }));',
    'console.log(JSON.stringify({ type: "advert", data: "00112233445566778899aabbccddeeff01020304", rssi: -48 }));',
    'process.stdin.resume();',
    'process.stdin.on("end", () => process.exit(0));',
    'process.on("SIGTERM", () => process.exit(0));',
  ].join(' ');

  let spawnedPid: number | undefined;
  let exitObserved = false;

  const scanner = hybrid.spawnMacBleScanner({
    scannerBinaryPath: process.execPath,
    fileExists: () => true,
    spawnProcess: ((bin, _args, opts) => {
      const proc = spawn(bin, ['-e', childCode], opts);
      spawnedPid = proc.pid;
      proc.on('exit', () => {
        exitObserved = true;
      });
      return proc;
    }) as typeof spawn,
  });

  const events: HybridModule.BleScannerEvent[] = [];
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for child BLE events')), 5000);
    scanner.onEvent((ev) => {
      events.push(ev);
      if (events.length >= 2) {
        clearTimeout(timer);
        resolve();
      }
    });
  });

  assert.deepEqual(events[0], { type: 'state', state: 'poweredOn' });
  assert.equal(events[1]?.type, 'advert');
  if (events[1]?.type === 'advert') {
    assert.equal(events[1].data.toString('hex'), '00112233445566778899aabbccddeeff01020304');
    assert.equal(events[1].rssi, -48);
  }

  scanner.stop();

  // Wait up to 2s for child process to terminate cleanly
  const deadline = Date.now() + 2000;
  while (!exitObserved && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(exitObserved, true, `BLE scanner child process (pid=${spawnedPid}) should exit cleanly on stop()`);
});
