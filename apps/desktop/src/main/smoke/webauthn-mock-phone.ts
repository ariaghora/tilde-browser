/**
 * Pure-Node loopback RFC 6455 WebSocket server & caBLEv2 mock phone authenticator
 * for silent live castLabs Electron E2E tests (`--suite=webauthn`).
 *
 * Strictly zero `electron` imports and zero external npm dependencies.
 * Speaks the exact CTAP 2.2 caBLEv2 protocol over real loopback TCP WebSockets:
 *   - Encrypted 20-byte BLE advert (`encryptBleAdvert`)
 *   - Real RFC 6455 HTTP 101 WebSocket upgrade (`Sec-WebSocket-Protocol: fido.cable`)
 *   - Noise `KNpsk0` responder handshake (`respondToCableNoiseHandshake`)
 *   - Padded AES-256-GCM framing (`CableCrypter`)
 *   - Post-handshake CBOR `getInfo` + CTAP2 `0x01` (MakeCredential) & `0x02` (GetAssertion)
 */

import * as crypto from 'node:crypto';
import * as http from 'node:http';
import * as net from 'node:net';
import { spawn } from 'node:child_process';
import { cborDecode, cborEncode, type CborValue } from '../webauthn-cbor';
import {
  CABLE_KEY_PURPOSE_PSK,
  CABLE_KEY_PURPOSE_TUNNEL_ID,
  CABLE_WEBSOCKET_SUBPROTOCOL,
  CablePayloadType,
  CtapCommand,
  CtapStatus,
  buildCableTunnelUrl,
  createHybridWebAuthnSession,
  decodeFidoQrUri,
  decodeTunnelServerDomain,
  deriveCableKey,
  encryptBleAdvert,
  respondToCableNoiseHandshake,
  type BleScannerEvent,
  type BleScannerHandle,
  type CableCrypter,
  type HybridWebAuthnSession,
  type HybridWebAuthnSessionOptions,
  type HybridWebSocketLike,
} from '../webauthn-hybrid';
import type { HybridSessionFactory } from '../webauthn';

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export class MockBleScanner implements BleScannerHandle {
  private readonly listeners = new Set<(event: BleScannerEvent) => void>();
  private readonly queuedEvents: BleScannerEvent[] = [];
  stopped = false;

  onEvent(listener: (event: BleScannerEvent) => void): () => void {
    this.listeners.add(listener);
    if (this.queuedEvents.length > 0) {
      const pending = this.queuedEvents.splice(0, this.queuedEvents.length);
      for (const ev of pending) {
        if (!this.stopped) listener(ev);
      }
    }
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: BleScannerEvent): void {
    if (this.stopped) return;
    if (this.listeners.size === 0) {
      this.queuedEvents.push(event);
      return;
    }
    for (const listener of [...this.listeners]) {
      listener(event);
    }
  }

  stop(): void {
    this.stopped = true;
  }
}

export interface MockPasskeyCredential {
  readonly credentialId: Buffer;
  readonly rpId: string;
  readonly userId: Buffer;
  readonly userName: string;
  readonly userDisplayName: string;
  readonly keyPair: crypto.KeyPairKeyObjectResult;
  readonly cosePublicKey: Map<number, CborValue>;
  signCount: number;
}

export function createMockP256Credential(
  rpId: string,
  userName: string,
  userDisplayName: string,
): MockPasskeyCredential {
  const keyPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = keyPair.publicKey.export({ format: 'jwk' });
  const x = Buffer.from(jwk.x!, 'base64url');
  const y = Buffer.from(jwk.y!, 'base64url');
  const cosePublicKey = new Map<number, CborValue>([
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

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function decodeWsFrames(
  buffer: Buffer,
): { frames: Array<{ opcode: number; payload: Buffer }>; remaining: Buffer } {
  const frames: Array<{ opcode: number; payload: Buffer }> = [];
  let offset = 0;

  while (offset + 2 <= buffer.length) {
    const b0 = buffer[offset]!;
    const b1 = buffer[offset + 1]!;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let payloadLen = b1 & 0x7f;
    let cursor = offset + 2;

    if (payloadLen === 126) {
      if (cursor + 2 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (payloadLen === 127) {
      if (cursor + 8 > buffer.length) break;
      const bigLen = buffer.readBigUInt64BE(cursor);
      payloadLen = Number(bigLen);
      cursor += 8;
    }

    const maskLen = masked ? 4 : 0;
    if (cursor + maskLen + payloadLen > buffer.length) break;

    let payload = Buffer.from(buffer.subarray(cursor + maskLen, cursor + maskLen + payloadLen));
    if (masked) {
      const mask = buffer.subarray(cursor, cursor + 4);
      for (let i = 0; i < payload.length; i += 1) {
        payload[i] = payload[i]! ^ mask[i & 3]!;
      }
    }

    frames.push({ opcode, payload });
    offset = cursor + maskLen + payloadLen;
  }

  return {
    frames,
    remaining: offset > 0 ? buffer.subarray(offset) : buffer,
  };
}

export interface TrackedMockHybridSession {
  readonly session: HybridWebAuthnSession;
  readonly qrUri: string;
  readonly scanner: MockBleScanner;
  readonly expectedTunnelUrl: string;
  readonly advert: Uint8Array;
  triggerBleAdvert: () => void;
  wsConnected: boolean;
  receivedTunnelUrl: string;
  receivedSubprotocol: string;
  noiseHandshakeCompleted: boolean;
  receivedCtapCommands: number[];
  receivedShutdown: boolean;
  lastCreatedCredential: MockPasskeyCredential | null;
}

interface RegisteredTunnelRoute {
  readonly psk: Uint8Array;
  readonly peerQrPub33: Uint8Array;
  readonly tracked: TrackedMockHybridSession;
}

export interface LoopbackCablePhoneServer {
  readonly port: number;
  readonly credentials: MockPasskeyCredential[];
  readonly sessions: TrackedMockHybridSession[];
  getLatestSession: () => TrackedMockHybridSession | null;
  sessionFactory: HybridSessionFactory;
  close: () => Promise<void>;
}

export async function startLoopbackCablePhoneServer(options: {
  readonly credentials?: MockPasskeyCredential[];
  readonly encodedDomain?: number;
} = {}): Promise<LoopbackCablePhoneServer> {
  const credentials: MockPasskeyCredential[] = [...(options.credentials ?? [])];
  const encodedDomain = options.encodedDomain ?? 1; // 1 = cable.auth.com
  const routes = new Map<string, RegisteredTunnelRoute>();
  const sockets = new Set<net.Socket>();
  const sessions: TrackedMockHybridSession[] = [];

  const server = http.createServer((_req, res) => {
    res.writeHead(426, { 'Content-Type': 'text/plain' });
    res.end('WebSocket upgrade required');
  });

  server.on('upgrade', (req, socket: net.Socket, head: Buffer) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));

    const wsKey = req.headers['sec-websocket-key'];
    const reqPath = (req.url ?? '/').split('?', 1)[0];
    const route = routes.get(reqPath);
    if (typeof wsKey !== 'string' || !wsKey || !route) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const acceptKey = crypto
      .createHash('sha1')
      .update(`${wsKey}${WS_MAGIC_GUID}`, 'ascii')
      .digest('base64');
    const requestedProto =
      typeof req.headers['sec-websocket-protocol'] === 'string'
        ? req.headers['sec-websocket-protocol']
        : '';
    const negotiatedProto = requestedProto
      .split(',')
      .map((item) => item.trim())
      .includes(CABLE_WEBSOCKET_SUBPROTOCOL)
      ? CABLE_WEBSOCKET_SUBPROTOCOL
      : '';

    route.tracked.wsConnected = true;
    route.tracked.receivedSubprotocol = negotiatedProto;

    const responseHeaders = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey}`,
      ...(negotiatedProto ? [`Sec-WebSocket-Protocol: ${negotiatedProto}`] : []),
      '',
      '',
    ].join('\r\n');
    socket.write(responseHeaders);

    let rxBuf: Buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
    let crypter: CableCrypter | null = null;
    let pendingNextAssertions: Array<Map<number, CborValue>> = [];

    const sendBinary = (data: Buffer): void => {
      if (socket.destroyed) return;
      socket.write(encodeWsFrame(0x02, data));
    };

    const handleBinaryMessage = (frame: Buffer): void => {
      if (!crypter) {
        const res = respondToCableNoiseHandshake({
          psk: route.psk,
          peerQrPublicKey: route.peerQrPub33,
          clientHandshakeMessage: frame,
        });
        crypter = res.crypter;
        route.tracked.noiseHandshakeCompleted = true;
        sendBinary(res.responseMessage);

        const getInfo = cborEncode(
          new Map<number, CborValue>([
            [1, ['FIDO_2_0', 'FIDO_2_1']],
            [2, ['credProtect']],
            [3, Buffer.alloc(16, 0xaa)],
            [4, { rk: true, up: true, uv: true }],
          ]),
        );
        const postHandshake = cborEncode(
          new Map<number, CborValue>([
            [1, getInfo],
            [3, ['ctap']],
          ]),
        );
        sendBinary(crypter.encrypt(postHandshake));
        return;
      }

      const plaintext = crypter.decrypt(frame);
      if (plaintext.length === 0) return;
      const msgType = plaintext[0]!;
      const body = plaintext.subarray(1);

      if (msgType === CablePayloadType.Shutdown) {
        route.tracked.receivedShutdown = true;
        return;
      }
      if (msgType !== CablePayloadType.CTAP || body.length === 0) {
        return;
      }

      const ctapCmd = body[0]!;
      route.tracked.receivedCtapCommands.push(ctapCmd);

      if (ctapCmd === CtapCommand.MakeCredential) {
        const ctapReq = cborDecode(body.subarray(1)) as Map<number, CborValue>;
        const rpMap = ctapReq.get(2) as Map<string, CborValue>;
        const userMap = ctapReq.get(3) as Map<string, CborValue>;
        const rpId = rpMap.get('id') as string;
        const cred = createMockP256Credential(
          rpId,
          (userMap.get('name') as string) || 'user@tilde.dev',
          (userMap.get('displayName') as string) || 'User',
        );
        credentials.push(cred);
        route.tracked.lastCreatedCredential = cred;

        const rpIdHash = crypto.createHash('sha256').update(rpId, 'utf8').digest();
        const flags = Buffer.from([0x45]); // UP (0x01) | UV (0x04) | AT (0x40)
        const signCount = Buffer.alloc(4);
        signCount.writeUInt32BE(cred.signCount, 0);
        const aaguid = Buffer.alloc(16, 0x11);
        const credIdLen = Buffer.alloc(2);
        credIdLen.writeUInt16BE(cred.credentialId.length, 0);
        const coseBytes = cborEncode(cred.cosePublicKey);
        const authData = Buffer.concat([
          rpIdHash,
          flags,
          signCount,
          aaguid,
          credIdLen,
          cred.credentialId,
          coseBytes,
        ]);

        const respCbor = cborEncode(
          new Map<number, CborValue>([
            [1, 'none'],
            [2, authData],
            [3, new Map()],
          ]),
        );
        sendBinary(
          crypter.encrypt(
            Buffer.concat([
              Buffer.from([CablePayloadType.CTAP, CtapStatus.OK]),
              respCbor,
            ]),
          ),
        );
        return;
      }

      if (ctapCmd === CtapCommand.GetAssertion) {
        const ctapReq = cborDecode(body.subarray(1)) as Map<number, CborValue>;
        const rpId = ctapReq.get(1) as string;
        const clientDataHash = ctapReq.get(2) as Buffer;
        const matching = credentials.filter((c) => c.rpId === rpId);
        if (matching.length === 0) {
          sendBinary(
            crypter.encrypt(
              Buffer.from([CablePayloadType.CTAP, CtapStatus.ERR_NO_CREDENTIALS]),
            ),
          );
          return;
        }

        const buildAssertionMap = (
          cred: MockPasskeyCredential,
          includeCount: number | null,
        ): Map<number, CborValue> => {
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

          const respMap = new Map<number, CborValue>([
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
        const respCbor = cborEncode(firstMap);
        sendBinary(
          crypter.encrypt(
            Buffer.concat([
              Buffer.from([CablePayloadType.CTAP, CtapStatus.OK]),
              respCbor,
            ]),
          ),
        );
        return;
      }

      if (ctapCmd === CtapCommand.GetNextAssertion) {
        const nextMap = pendingNextAssertions.shift();
        if (!nextMap) {
          sendBinary(
            crypter.encrypt(
              Buffer.from([CablePayloadType.CTAP, CtapStatus.ERR_NO_CREDENTIALS]),
            ),
          );
          return;
        }
        const respCbor = cborEncode(nextMap);
        sendBinary(
          crypter.encrypt(
            Buffer.concat([
              Buffer.from([CablePayloadType.CTAP, CtapStatus.OK]),
              respCbor,
            ]),
          ),
        );
      }
    };

    const processRxBuffer = (): void => {
      const { frames, remaining } = decodeWsFrames(rxBuf);
      rxBuf = remaining;
      for (const frame of frames) {
        if (frame.opcode === 0x08) {
          if (!socket.destroyed) {
            socket.write(encodeWsFrame(0x08, Buffer.alloc(0)));
            socket.end();
          }
          return;
        }
        if (frame.opcode === 0x09) {
          if (!socket.destroyed) {
            socket.write(encodeWsFrame(0x0a, frame.payload));
          }
          continue;
        }
        if (frame.opcode === 0x02) {
          try {
            handleBinaryMessage(frame.payload);
          } catch {
            if (!socket.destroyed) {
              socket.write(encodeWsFrame(0x08, Buffer.alloc(0)));
              socket.destroy();
            }
            return;
          }
        }
      }
    };

    socket.on('data', (chunk: Buffer) => {
      rxBuf = Buffer.concat([rxBuf, chunk]);
      processRxBuffer();
    });
    if (rxBuf.length > 0) {
      processRxBuffer();
    }
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as net.AddressInfo | null;
      if (!addr || typeof addr.port !== 'number') {
        reject(new Error('Failed to bind loopback caBLEv2 WebSocket server'));
        return;
      }
      resolve(addr.port);
    });
  });

  const sessionFactory: HybridSessionFactory = (sessionOptions: HybridWebAuthnSessionOptions) => {
    const scanner = new MockBleScanner();
    let trackedRef: TrackedMockHybridSession | null = null;

    const webSocketFactory = (url: string, protocols: string | string[]): HybridWebSocketLike => {
      const parsed = new URL(url);
      if (trackedRef) {
        trackedRef.receivedTunnelUrl = url;
      }
      const localUrl = `ws://127.0.0.1:${port}${parsed.pathname}${parsed.search}`;
      const ws = new globalThis.WebSocket(localUrl, protocols);
      ws.binaryType = 'arraybuffer';
      return ws as unknown as HybridWebSocketLike;
    };

    const session = createHybridWebAuthnSession({
      ...sessionOptions,
      bleScannerFactory: () => scanner,
      webSocketFactory,
    });

    // Decode the real FIDO:/ QR URI exactly as an iPhone/Android camera would.
    const qrCborBytes = decodeFidoQrUri(session.qrUri);
    const qrMap = cborDecode(qrCborBytes) as Map<number, CborValue>;
    const peerQrPub33 = qrMap.get(0) as Buffer;
    const qrSecret = qrMap.get(1) as Buffer;

    const nonce = crypto.randomBytes(10);
    const routingId = crypto.randomBytes(3);
    const { advert, decryptedEid } = encryptBleAdvert(qrSecret, {
      nonce,
      routingId,
      encodedDomain,
    });
    const derivedPsk = deriveCableKey(qrSecret, decryptedEid, CABLE_KEY_PURPOSE_PSK, 32);
    const tunnelId = deriveCableKey(qrSecret, null, CABLE_KEY_PURPOSE_TUNNEL_ID, 16);
    const domain = decodeTunnelServerDomain(encodedDomain) ?? 'cable.auth.com';
    const expectedTunnelUrl = buildCableTunnelUrl(domain, routingId, tunnelId);
    const routePath = new URL(expectedTunnelUrl).pathname;

    const tracked: TrackedMockHybridSession = {
      session,
      qrUri: session.qrUri,
      scanner,
      expectedTunnelUrl,
      advert,
      triggerBleAdvert: () => {
        scanner.emit({ type: 'state', state: 'poweredOn' });
        scanner.emit({ type: 'advert', data: Buffer.from(advert), rssi: -42 });
      },
      wsConnected: false,
      receivedTunnelUrl: '',
      receivedSubprotocol: '',
      noiseHandshakeCompleted: false,
      receivedCtapCommands: [],
      receivedShutdown: false,
      lastCreatedCredential: null,
    };
    trackedRef = tracked;

    routes.set(routePath, {
      psk: derivedPsk,
      peerQrPub33,
      tracked,
    });
    sessions.push(tracked);

    return session;
  };

  return {
    port,
    credentials,
    sessions,
    getLatestSession: () => (sessions.length > 0 ? sessions[sessions.length - 1]! : null),
    sessionFactory,
    close: async () => {
      for (const s of sessions) {
        s.scanner.stop();
      }
      for (const sock of [...sockets]) {
        try {
          sock.destroy();
        } catch {
          // ignore
        }
      }
      sockets.clear();
      routes.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

export async function runBleScannerSelfTest(binaryPath: string): Promise<{
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly parsed: Record<string, unknown> | null;
  readonly stdout: string;
  readonly stderr: string;
}> {
  return new Promise((resolve) => {
    const child = spawn(binaryPath, ['--self-test'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      let parsed: Record<string, unknown> | null = null;
      const firstLine = stdout.trim().split('\n')[0]?.trim() ?? '';
      if (firstLine) {
        try {
          const obj = JSON.parse(firstLine) as unknown;
          if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
            parsed = obj as Record<string, unknown>;
          }
        } catch {
          parsed = null;
        }
      }
      const ok =
        exitCode === 0 &&
        parsed !== null &&
        parsed.type === 'ready' &&
        parsed.selfTest === true;
      resolve({ ok, exitCode, parsed, stdout: stdout.trim(), stderr: stderr.trim() });
    };

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      finish(null);
    }, 8000);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.once('error', () => finish(null));
    child.once('close', (code) => finish(code));
  });
}
