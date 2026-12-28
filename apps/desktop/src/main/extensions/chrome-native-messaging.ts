/**
 * Zero-dependency macOS Chrome Native Messaging host manager for Tilde.
 *
 * Implements Chrome's Native Messaging host discovery, manifest validation,
 * native-endian length-prefixed stdio JSON framing protocol, long-lived ports
 * (`connectNative`), one-shot messaging (`sendNativeMessage`), and strict
 * child-process lifecycle management with `stdin.end()` -> `SIGTERM` -> `SIGKILL`
 * escalation so native host processes are never orphaned.
 *
 * - Zero external npm dependencies and zero top-level `electron` value imports
 *   (100% pure-Node testable).
 * - Strict Chrome host-name validation (`/^[a-z0-9_]+(\.[a-z0-9_]+)*$/`).
 * - Strict manifest & `allowed_origins` enforcement (`chrome-extension://<id>/`).
 * - Spawns executables directly with `shell: false` (never invokes a shell).
 */

import { spawn, type ChildProcess } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** Chrome Native Messaging host name regex per Chromium specification. */
export const NATIVE_MESSAGING_HOST_NAME_REGEX = /^[a-z0-9_]+(\.[a-z0-9_]+)*$/;

/** Environment variable overriding macOS manifest discovery search directories. */
export const TILDE_NATIVE_MESSAGING_DIRS_ENV = 'TILDE_NATIVE_MESSAGING_DIRS';

/** Maximum incoming message size from native host to browser (1 MiB). */
export const NATIVE_MESSAGING_MAX_INCOMING_BYTES = 1024 * 1024;

/** Maximum outgoing message size from browser to native host (64 MiB). */
export const NATIVE_MESSAGING_MAX_OUTGOING_BYTES = 64 * 1024 * 1024;

/** Byte width of the native-endian uint32 message length prefix. */
export const NATIVE_MESSAGING_HEADER_BYTES = 4;

const EXTENSION_ORIGIN_PREFIX = 'chrome-extension://';
const EXTENSION_ID_REGEX = /^[a-z0-9_-]+$/;
const DEFAULT_SEND_TIMEOUT_MS = 30_000;
const DEFAULT_GRACEFUL_SHUTDOWN_MS = 250;
const DEFAULT_FORCE_KILL_MS = 500;
const MAX_STDERR_TAIL_BYTES = 2048;

export type NativeMessagingEndianness = 'LE' | 'BE';

export type NativeMessagingOwnerKey = string | number;

export type NativeMessagingErrorCode =
  | 'INVALID_HOST_NAME'
  | 'INVALID_EXTENSION_ID'
  | 'HOST_NOT_FOUND'
  | 'INVALID_MANIFEST'
  | 'HOST_BINARY_INVALID'
  | 'ACCESS_FORBIDDEN'
  | 'SPAWN_FAILED'
  | 'INVALID_MESSAGE'
  | 'MESSAGE_TOO_LARGE'
  | 'MALFORMED_MESSAGE'
  | 'PORT_DISCONNECTED'
  | 'HOST_EXITED'
  | 'TIMEOUT'
  | 'MANAGER_DISPOSED';

export class NativeMessagingError extends Error {
  readonly code: NativeMessagingErrorCode;

  constructor(code: NativeMessagingErrorCode, message: string) {
    super(message);
    this.name = 'NativeMessagingError';
    this.code = code;
  }
}

export interface NativeMessagingHostManifest {
  name: string;
  description: string;
  path: string;
  type: 'stdio';
  allowed_origins: string[];
}

export interface ResolvedNativeMessagingHost {
  hostName: string;
  extensionId: string;
  origin: string;
  manifestPath: string;
  manifest: NativeMessagingHostManifest;
}

export interface NativeMessagingSearchDirOptions {
  /** Explicit search directories (highest precedence; overrides env and macOS defaults). */
  searchDirs?: readonly string[];
  /** Optional home directory override for resolving `~/Library/...` defaults. */
  homeDir?: string;
  /** Optional environment map override (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
}

export interface EncodeNativeMessageOptions {
  maxOutgoingBytes?: number;
  endianness?: NativeMessagingEndianness;
}

export interface NativeMessageFrameDecoderOptions {
  maxIncomingBytes?: number;
  endianness?: NativeMessagingEndianness;
}

export interface ChromeNativeMessagingManagerOptions extends NativeMessagingSearchDirOptions {
  /** Maximum allowed incoming host->browser payload size in bytes (default: 1 MiB). */
  maxIncomingBytes?: number;
  /** Maximum allowed outgoing browser->host payload size in bytes (default: 64 MiB). */
  maxOutgoingBytes?: number;
  /** Default timeout in ms for `sendNativeMessage` when `timeoutMs` is omitted (default: 30_000). */
  defaultSendTimeoutMs?: number;
  /** Wait time after closing stdin before sending `SIGTERM` (default: 250ms). */
  gracefulShutdownMs?: number;
  /** Wait time after `SIGTERM` before escalating to `SIGKILL` (default: 500ms). */
  forceKillMs?: number;
  /** Optional endianness override for wire framing (defaults to `os.endianness()`). */
  endianness?: NativeMessagingEndianness;
  /** Optional diagnostic logger. */
  log?: (message: string) => void;
}

export interface ConnectNativeOptions {
  extensionId: string;
  hostName: string;
  ownerKey?: NativeMessagingOwnerKey;
  onMessage: (message: unknown) => void;
  onDisconnect?: (error?: string) => void;
}

export interface NativeMessagingPortHandle {
  readonly portId: string;
  readonly hostName: string;
  readonly extensionId: string;
  readonly ownerKey?: NativeMessagingOwnerKey;
  readonly pid: number | undefined;
  postMessage(message: unknown): void;
  disconnect(): void;
  isDisconnected(): boolean;
}

export interface SendNativeMessageOptions {
  extensionId: string;
  hostName: string;
  message: unknown;
  ownerKey?: NativeMessagingOwnerKey;
  timeoutMs?: number;
}

export interface DisconnectPortOptions {
  /** Whether to invoke the port's `onDisconnect` callback (default: `false` for explicit caller disconnect). */
  notify?: boolean;
  /** Optional disconnect error message delivered when `notify` is true. */
  error?: string;
}

// ---------------------------------------------------------------------------
// Module-level orphan safety net for parent process exit
// ---------------------------------------------------------------------------

const liveNativeHostChildren = new Set<ChildProcess>();
let processExitHookInstalled = false;

function registerLiveChild(child: ChildProcess): void {
  liveNativeHostChildren.add(child);
  if (!processExitHookInstalled) {
    processExitHookInstalled = true;
    process.once('exit', () => {
      for (const proc of liveNativeHostChildren) {
        try {
          if (proc.exitCode === null && proc.signalCode === null && proc.pid) {
            proc.kill('SIGKILL');
          }
        } catch {
          // ignore cleanup failures during process exit
        }
      }
      liveNativeHostChildren.clear();
    });
  }
}

function unregisterLiveChild(child: ChildProcess): void {
  liveNativeHostChildren.delete(child);
}

// ---------------------------------------------------------------------------
// Host name, extension ID, and macOS manifest directory helpers
// ---------------------------------------------------------------------------

/** Returns true when `hostName` matches Chrome's strict native messaging host name grammar. */
export function isValidNativeHostName(hostName: unknown): hostName is string {
  return typeof hostName === 'string' && NATIVE_MESSAGING_HOST_NAME_REGEX.test(hostName);
}

/** Validates `hostName` against Chrome's spec or throws `NativeMessagingError('INVALID_HOST_NAME')`. */
export function validateNativeHostName(hostName: unknown): string {
  if (!isValidNativeHostName(hostName)) {
    throw new NativeMessagingError(
      'INVALID_HOST_NAME',
      `Invalid native messaging host name "${String(hostName)}". Host names must match ${NATIVE_MESSAGING_HOST_NAME_REGEX.source}.`,
    );
  }
  return hostName;
}

/** Normalizes and validates an extension ID, returning its lowercase ID and canonical origin. */
export function normalizeNativeExtensionOrigin(extensionId: unknown): {
  extensionId: string;
  origin: string;
} {
  const normalized =
    typeof extensionId === 'string' ? extensionId.trim().toLowerCase() : '';
  if (!normalized || !EXTENSION_ID_REGEX.test(normalized)) {
    throw new NativeMessagingError(
      'INVALID_EXTENSION_ID',
      `Invalid extension ID "${String(extensionId)}" for native messaging.`,
    );
  }
  return {
    extensionId: normalized,
    origin: `${EXTENSION_ORIGIN_PREFIX}${normalized}/`,
  };
}

/**
 * Returns macOS native messaging manifest search directories in exact precedence order:
 * 1. `~/Library/Application Support/Tilde/NativeMessagingHosts`
 * 2. `~/Library/Application Support/Google/Chrome/NativeMessagingHosts`
 * 3. `~/Library/Application Support/Chromium/NativeMessagingHosts`
 * 4. `/Library/Application Support/Tilde/NativeMessagingHosts`
 * 5. `/Library/Application Support/Google/Chrome/NativeMessagingHosts`
 * 6. `/Library/Application Support/Chromium/NativeMessagingHosts`
 */
export function getDefaultMacOsNativeMessagingDirs(homeDir?: string): string[] {
  const resolvedHome = homeDir ?? os.homedir();
  const userSupport = path.join(resolvedHome, 'Library', 'Application Support');
  const systemSupport = path.join('/Library', 'Application Support');
  return [
    path.join(userSupport, 'Tilde', 'NativeMessagingHosts'),
    path.join(userSupport, 'Google', 'Chrome', 'NativeMessagingHosts'),
    path.join(userSupport, 'Chromium', 'NativeMessagingHosts'),
    path.join(systemSupport, 'Tilde', 'NativeMessagingHosts'),
    path.join(systemSupport, 'Google', 'Chrome', 'NativeMessagingHosts'),
    path.join(systemSupport, 'Chromium', 'NativeMessagingHosts'),
  ];
}

/**
 * Resolves the ordered list of native messaging manifest search directories.
 * Precedence: explicit `searchDirs` > `TILDE_NATIVE_MESSAGING_DIRS` env var > macOS defaults.
 */
export function resolveNativeMessagingSearchDirs(
  options: NativeMessagingSearchDirOptions = {},
): string[] {
  if (options.searchDirs !== undefined) {
    return options.searchDirs
      .map((dir) => (typeof dir === 'string' ? dir.trim() : ''))
      .filter((dir) => dir.length > 0);
  }
  const env = options.env ?? process.env;
  const rawOverride = env[TILDE_NATIVE_MESSAGING_DIRS_ENV];
  if (typeof rawOverride === 'string' && rawOverride.trim().length > 0) {
    return rawOverride
      .split(path.delimiter)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }
  return getDefaultMacOsNativeMessagingDirs(options.homeDir);
}

/**
 * Discovers, parses, and strictly validates a native messaging host manifest
 * for `(hostName, extensionId)` across the configured search directories.
 */
export function resolveAndValidateNativeHostManifest(
  hostName: string,
  extensionId: string,
  options: NativeMessagingSearchDirOptions = {},
): ResolvedNativeMessagingHost {
  const validHostName = validateNativeHostName(hostName);
  const { extensionId: normalizedExtId, origin } = normalizeNativeExtensionOrigin(extensionId);
  const searchDirs = resolveNativeMessagingSearchDirs(options);

  let foundManifestPath: string | null = null;
  for (const dir of searchDirs) {
    const candidate = path.join(dir, `${validHostName}.json`);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(candidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        continue;
      }
      throw new NativeMessagingError(
        'INVALID_MANIFEST',
        `Unable to access native messaging manifest at "${candidate}": ${formatErrorMessage(err)}`,
      );
    }
    if (!stat.isFile()) {
      throw new NativeMessagingError(
        'INVALID_MANIFEST',
        `Native messaging manifest path "${candidate}" is not a regular file.`,
      );
    }
    foundManifestPath = candidate;
    break;
  }

  if (!foundManifestPath) {
    throw new NativeMessagingError(
      'HOST_NOT_FOUND',
      'Specified native messaging host not found.',
    );
  }

  let rawText: string;
  try {
    rawText = fs.readFileSync(foundManifestPath, 'utf8');
  } catch (err) {
    throw new NativeMessagingError(
      'INVALID_MANIFEST',
      `Failed to read native messaging manifest "${foundManifestPath}": ${formatErrorMessage(err)}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new NativeMessagingError(
      'INVALID_MANIFEST',
      `Native messaging manifest "${foundManifestPath}" contains invalid JSON: ${formatErrorMessage(err)}`,
    );
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new NativeMessagingError(
      'INVALID_MANIFEST',
      `Native messaging manifest "${foundManifestPath}" must be a JSON object.`,
    );
  }

  const record = parsed as Record<string, unknown>;

  if (record.name !== validHostName) {
    throw new NativeMessagingError(
      'INVALID_MANIFEST',
      `Native messaging manifest "name" (${String(record.name)}) does not match requested host "${validHostName}".`,
    );
  }

  if (record.type !== 'stdio') {
    throw new NativeMessagingError(
      'INVALID_MANIFEST',
      `Unsupported native messaging host type "${String(record.type)}"; only "stdio" is supported.`,
    );
  }

  if (record.description !== undefined && typeof record.description !== 'string') {
    throw new NativeMessagingError(
      'INVALID_MANIFEST',
      'Native messaging manifest "description" must be a string when present.',
    );
  }

  if (typeof record.path !== 'string' || record.path.length === 0 || record.path.includes('\0')) {
    throw new NativeMessagingError(
      'INVALID_MANIFEST',
      'Native messaging manifest "path" must be a non-empty absolute path string.',
    );
  }

  if (!path.isAbsolute(record.path)) {
    throw new NativeMessagingError(
      'INVALID_MANIFEST',
      `Native messaging manifest "path" must be an absolute path: "${record.path}".`,
    );
  }

  let binaryStat: fs.Stats;
  try {
    binaryStat = fs.statSync(record.path);
  } catch (err) {
    throw new NativeMessagingError(
      'HOST_BINARY_INVALID',
      `Native messaging host binary "${record.path}" does not exist or cannot be inspected: ${formatErrorMessage(err)}`,
    );
  }

  if (!binaryStat.isFile()) {
    throw new NativeMessagingError(
      'HOST_BINARY_INVALID',
      `Native messaging host path "${record.path}" is not an executable file.`,
    );
  }

  try {
    fs.accessSync(record.path, fs.constants.X_OK);
  } catch {
    throw new NativeMessagingError(
      'HOST_BINARY_INVALID',
      `Native messaging host binary "${record.path}" is not executable.`,
    );
  }

  if (!Array.isArray(record.allowed_origins)) {
    throw new NativeMessagingError(
      'INVALID_MANIFEST',
      'Native messaging manifest "allowed_origins" must be an array of extension origin strings.',
    );
  }

  const allowedOrigins: string[] = [];
  for (const entry of record.allowed_origins) {
    if (typeof entry !== 'string') {
      throw new NativeMessagingError(
        'INVALID_MANIFEST',
        'Native messaging manifest "allowed_origins" must contain only strings.',
      );
    }
    allowedOrigins.push(entry);
  }

  if (!allowedOrigins.includes(origin)) {
    throw new NativeMessagingError(
      'ACCESS_FORBIDDEN',
      'Access to the specified native messaging host is forbidden.',
    );
  }

  return {
    hostName: validHostName,
    extensionId: normalizedExtId,
    origin,
    manifestPath: foundManifestPath,
    manifest: {
      name: validHostName,
      description: typeof record.description === 'string' ? record.description : '',
      path: record.path,
      type: 'stdio',
      allowed_origins: allowedOrigins,
    },
  };
}

// ---------------------------------------------------------------------------
// Chrome Native Messaging length-prefixed stdio framing protocol
// ---------------------------------------------------------------------------

function resolveEndianness(override?: NativeMessagingEndianness): NativeMessagingEndianness {
  if (override === 'LE' || override === 'BE') return override;
  return os.endianness() === 'BE' ? 'BE' : 'LE';
}

function writeLengthHeader(length: number, endianness: NativeMessagingEndianness): Buffer {
  const header = Buffer.alloc(NATIVE_MESSAGING_HEADER_BYTES);
  if (endianness === 'BE') {
    header.writeUInt32BE(length, 0);
  } else {
    header.writeUInt32LE(length, 0);
  }
  return header;
}

function readLengthHeader(header: Buffer, endianness: NativeMessagingEndianness): number {
  return endianness === 'BE' ? header.readUInt32BE(0) : header.readUInt32LE(0);
}

/**
 * Encodes a JS value into a Chrome Native Messaging wire frame:
 * native-endian 4-byte uint32 byte-length header + UTF-8 JSON payload.
 */
export function encodeNativeMessage(
  message: unknown,
  options: EncodeNativeMessageOptions = {},
): Buffer {
  const maxOutgoingBytes = options.maxOutgoingBytes ?? NATIVE_MESSAGING_MAX_OUTGOING_BYTES;
  const endianness = resolveEndianness(options.endianness);

  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(message);
  } catch (err) {
    throw new NativeMessagingError(
      'INVALID_MESSAGE',
      `Native messaging payload is not JSON-serializable: ${formatErrorMessage(err)}`,
    );
  }

  if (typeof serialized !== 'string') {
    throw new NativeMessagingError(
      'INVALID_MESSAGE',
      'Native messaging payload must serialize to a JSON value.',
    );
  }

  const payload = Buffer.from(serialized, 'utf8');
  if (payload.byteLength > maxOutgoingBytes) {
    throw new NativeMessagingError(
      'MESSAGE_TOO_LARGE',
      `Outgoing native message size (${payload.byteLength} bytes) exceeds maximum allowed size (${maxOutgoingBytes} bytes).`,
    );
  }

  const header = writeLengthHeader(payload.byteLength, endianness);
  return Buffer.concat([header, payload]);
}

/**
 * Incremental streaming decoder for Chrome Native Messaging stdio frames.
 *
 * Safely handles arbitrary chunk boundaries (split 4-byte headers, partial
 * multi-byte UTF-8 payloads, multiple messages coalesced in one chunk) and
 * rejects oversized frames immediately upon reading the 4-byte length prefix
 * without buffering unbounded data in memory.
 */
export class NativeMessageFrameDecoder {
  private readonly maxIncomingBytes: number;
  private readonly endianness: NativeMessagingEndianness;
  private readonly utf8Decoder = new TextDecoder('utf-8', { fatal: true });
  private chunks: Buffer[] = [];
  private bufferedBytes = 0;
  private expectedBodyLength: number | null = null;
  private failed = false;

  constructor(options: NativeMessageFrameDecoderOptions = {}) {
    this.maxIncomingBytes = options.maxIncomingBytes ?? NATIVE_MESSAGING_MAX_INCOMING_BYTES;
    this.endianness = resolveEndianness(options.endianness);
  }

  /** Appends an incoming raw stdout chunk to the decoder buffer. */
  push(chunk: Buffer | Uint8Array): void {
    if (this.failed) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    if (buf.byteLength === 0) return;
    this.chunks.push(buf);
    this.bufferedBytes += buf.byteLength;
  }

  /**
   * Attempts to decode the next complete message frame.
   * Throws `NativeMessagingError('MESSAGE_TOO_LARGE' | 'MALFORMED_MESSAGE')` on protocol violations.
   */
  decodeNext(): { hasMessage: true; message: unknown } | { hasMessage: false } {
    if (this.failed) {
      return { hasMessage: false };
    }

    if (this.expectedBodyLength === null) {
      if (this.bufferedBytes < NATIVE_MESSAGING_HEADER_BYTES) {
        return { hasMessage: false };
      }
      const header = this.consumeBytes(NATIVE_MESSAGING_HEADER_BYTES);
      const declaredLength = readLengthHeader(header, this.endianness);

      if (declaredLength > this.maxIncomingBytes) {
        this.failAndReset();
        throw new NativeMessagingError(
          'MESSAGE_TOO_LARGE',
          `Incoming native message size (${declaredLength} bytes) exceeds maximum allowed size (${this.maxIncomingBytes} bytes).`,
        );
      }

      if (declaredLength === 0) {
        this.failAndReset();
        throw new NativeMessagingError(
          'MALFORMED_MESSAGE',
          'Native messaging host sent an empty (0-byte) message frame.',
        );
      }

      this.expectedBodyLength = declaredLength;
    }

    if (this.bufferedBytes < this.expectedBodyLength) {
      return { hasMessage: false };
    }

    const bodyBuf = this.consumeBytes(this.expectedBodyLength);
    this.expectedBodyLength = null;

    let jsonText: string;
    try {
      jsonText = this.utf8Decoder.decode(bodyBuf);
    } catch (err) {
      this.failAndReset();
      throw new NativeMessagingError(
        'MALFORMED_MESSAGE',
        `Native messaging host sent invalid UTF-8 payload: ${formatErrorMessage(err)}`,
      );
    }

    try {
      const parsed: unknown = JSON.parse(jsonText);
      return { hasMessage: true, message: parsed };
    } catch (err) {
      this.failAndReset();
      throw new NativeMessagingError(
        'MALFORMED_MESSAGE',
        `Native messaging host sent malformed JSON payload: ${formatErrorMessage(err)}`,
      );
    }
  }

  /** Convenience method: optionally pushes `chunk` and returns all currently complete messages. */
  decodeAll(chunk?: Buffer | Uint8Array): unknown[] {
    if (chunk !== undefined) {
      this.push(chunk);
    }
    const results: unknown[] = [];
    while (true) {
      const next = this.decodeNext();
      if (!next.hasMessage) break;
      results.push(next.message);
    }
    return results;
  }

  /** Returns true when partial unread header or body bytes remain buffered (e.g. truncated stream on EOF). */
  hasPartialFrame(): boolean {
    return this.expectedBodyLength !== null || this.bufferedBytes > 0;
  }

  private consumeBytes(count: number): Buffer {
    if (count === 0) return Buffer.alloc(0);
    const first = this.chunks[0]!;
    if (first.byteLength === count) {
      this.chunks.shift();
      this.bufferedBytes -= count;
      return first;
    }
    if (first.byteLength > count) {
      const slice = first.subarray(0, count);
      this.chunks[0] = first.subarray(count);
      this.bufferedBytes -= count;
      return slice;
    }

    const combined = Buffer.allocUnsafe(count);
    let offset = 0;
    while (offset < count) {
      const head = this.chunks[0]!;
      const needed = count - offset;
      if (head.byteLength <= needed) {
        head.copy(combined, offset);
        offset += head.byteLength;
        this.chunks.shift();
      } else {
        head.copy(combined, offset, 0, needed);
        this.chunks[0] = head.subarray(needed);
        offset += needed;
      }
    }
    this.bufferedBytes -= count;
    return combined;
  }

  private failAndReset(): void {
    this.failed = true;
    this.chunks = [];
    this.bufferedBytes = 0;
    this.expectedBodyLength = null;
  }
}

// ---------------------------------------------------------------------------
// Active native messaging port & host process manager
// ---------------------------------------------------------------------------

interface InternalNativePort {
  readonly portId: string;
  readonly hostName: string;
  readonly extensionId: string;
  readonly ownerKey?: NativeMessagingOwnerKey;
  readonly child: ChildProcess;
  readonly decoder: NativeMessageFrameDecoder;
  readonly onMessage: (message: unknown) => void;
  readonly onDisconnect?: (error?: string) => void;
  readonly exitPromise: Promise<void>;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  stderrTail: string;
  closed: boolean;
  disconnectNotified: boolean;
  shutdownStarted: boolean;
  graceTimer: ReturnType<typeof setTimeout> | null;
  killTimer: ReturnType<typeof setTimeout> | null;
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function isProcessExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

export class ChromeNativeMessagingManager {
  private readonly searchDirsOption?: readonly string[];
  private readonly homeDir?: string;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly maxIncomingBytes: number;
  private readonly maxOutgoingBytes: number;
  private readonly defaultSendTimeoutMs: number;
  private readonly gracefulShutdownMs: number;
  private readonly forceKillMs: number;
  private readonly endianness?: NativeMessagingEndianness;
  private readonly log: (message: string) => void;

  private readonly portsById = new Map<string, InternalNativePort>();
  private readonly portIdsByOwner = new Map<NativeMessagingOwnerKey, Set<string>>();
  private readonly portIdsByExtension = new Map<string, Set<string>>();
  private readonly pendingShutdownExits = new Set<Promise<void>>();
  private disposed = false;

  constructor(options: ChromeNativeMessagingManagerOptions = {}) {
    this.searchDirsOption = options.searchDirs;
    this.homeDir = options.homeDir;
    this.env = options.env;
    this.maxIncomingBytes = options.maxIncomingBytes ?? NATIVE_MESSAGING_MAX_INCOMING_BYTES;
    this.maxOutgoingBytes = options.maxOutgoingBytes ?? NATIVE_MESSAGING_MAX_OUTGOING_BYTES;
    this.defaultSendTimeoutMs = options.defaultSendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
    this.gracefulShutdownMs = Math.max(0, options.gracefulShutdownMs ?? DEFAULT_GRACEFUL_SHUTDOWN_MS);
    this.forceKillMs = Math.max(0, options.forceKillMs ?? DEFAULT_FORCE_KILL_MS);
    this.endianness = options.endianness;
    this.log = options.log ?? (() => undefined);
  }

  /** Returns the effective ordered manifest search directories for this manager. */
  getSearchDirs(): string[] {
    return resolveNativeMessagingSearchDirs({
      searchDirs: this.searchDirsOption,
      homeDir: this.homeDir,
      env: this.env,
    });
  }

  /** Discovers and validates the native messaging host manifest for `(hostName, extensionId)`. */
  resolveHostManifest(hostName: string, extensionId: string): ResolvedNativeMessagingHost {
    return resolveAndValidateNativeHostManifest(hostName, extensionId, {
      searchDirs: this.searchDirsOption,
      homeDir: this.homeDir,
      env: this.env,
    });
  }

  /**
   * Opens a long-lived Chrome Native Messaging port (`chrome.runtime.connectNative`).
   *
   * Validates the host name, manifest, binary executability, and `allowed_origins`
   * synchronously before spawning the native host with `shell: false`.
   */
  connectNative(options: ConnectNativeOptions): NativeMessagingPortHandle {
    if (this.disposed) {
      throw new NativeMessagingError(
        'MANAGER_DISPOSED',
        'Native messaging manager has been disposed.',
      );
    }

    const resolved = this.resolveHostManifest(options.hostName, options.extensionId);
    const portId = `nm-${crypto.randomUUID()}`;

    let child: ChildProcess;
    try {
      child = spawn(resolved.manifest.path, [resolved.origin], {
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
      });
    } catch (err) {
      throw new NativeMessagingError(
        'SPAWN_FAILED',
        `Failed to spawn native messaging host "${resolved.hostName}": ${formatErrorMessage(err)}`,
      );
    }

    registerLiveChild(child);

    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });

    const decoder = new NativeMessageFrameDecoder({
      maxIncomingBytes: this.maxIncomingBytes,
      endianness: this.endianness,
    });

    const port: InternalNativePort = {
      portId,
      hostName: resolved.hostName,
      extensionId: resolved.extensionId,
      ownerKey: options.ownerKey,
      child,
      decoder,
      onMessage: options.onMessage,
      onDisconnect: options.onDisconnect,
      exitPromise,
      exitCode: null,
      exitSignal: null,
      stderrTail: '',
      closed: false,
      disconnectNotified: false,
      shutdownStarted: false,
      graceTimer: null,
      killTimer: null,
    };

    this.trackPort(port);

    const markExited = (): void => {
      this.clearShutdownTimers(port);
      unregisterLiveChild(child);
      resolveExit();
    };

    // Always drain stderr (keeping a bounded tail) so hosts cannot deadlock on a full pipe buffer.
    child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (!text) return;
      const combined = port.stderrTail + text;
      port.stderrTail =
        combined.length > MAX_STDERR_TAIL_BYTES
          ? combined.slice(combined.length - MAX_STDERR_TAIL_BYTES)
          : combined;
    });
    child.stderr?.on('error', () => {
      // ignore stream errors during shutdown
    });

    child.stdin?.on('error', (err) => {
      if (port.closed) return;
      this.closePortInternal(port, {
        notify: true,
        error: `Error writing to native messaging host: ${formatErrorMessage(err)}`,
      });
    });

    child.stdout?.on('error', (err) => {
      if (port.closed) return;
      this.closePortInternal(port, {
        notify: true,
        error: `Error reading from native messaging host: ${formatErrorMessage(err)}`,
      });
    });

    child.stdout?.on('data', (chunk: Buffer) => {
      if (port.closed) return;
      port.decoder.push(chunk);
      while (!port.closed) {
        let next: { hasMessage: true; message: unknown } | { hasMessage: false };
        try {
          next = port.decoder.decodeNext();
        } catch (err) {
          this.closePortInternal(port, {
            notify: true,
            error: formatErrorMessage(err),
          });
          return;
        }
        if (!next.hasMessage) break;
        try {
          port.onMessage(next.message);
        } catch (err) {
          this.log(
            `onMessage handler threw for port ${port.portId} (${port.hostName}): ${formatErrorMessage(err)}`,
          );
        }
      }
    });

    child.stdout?.on('end', () => {
      if (port.closed) return;
      if (port.decoder.hasPartialFrame()) {
        this.closePortInternal(port, {
          notify: true,
          error: 'Error when communicating with the native messaging host: truncated message frame.',
        });
      }
    });

    child.on('error', (err) => {
      markExited();
      if (port.closed) return;
      this.closePortInternal(port, {
        notify: true,
        error: `Failed to communicate with native messaging host: ${formatErrorMessage(err)}`,
      });
    });

    child.on('exit', (code, signal) => {
      port.exitCode = code;
      port.exitSignal = signal;
      markExited();
    });

    // Wait for 'close' (after stdout/stderr have completely drained) before notifying
    // disconnect so fast hosts that write a reply and immediately exit never lose their last frame.
    child.on('close', (code, signal) => {
      markExited();
      if (port.closed) return;
      const finalCode = code ?? port.exitCode;
      const finalSignal = signal ?? port.exitSignal;
      let reason: string;
      if (port.decoder.hasPartialFrame()) {
        reason = 'Error when communicating with the native messaging host: truncated message frame.';
      } else if (finalSignal) {
        reason = `Native host has exited due to signal ${finalSignal}.`;
      } else if (typeof finalCode === 'number' && finalCode !== 0) {
        reason = `Native host has exited with status ${finalCode}.`;
      } else {
        reason = 'Native host has exited.';
      }
      this.closePortInternal(port, { notify: true, error: reason });
    });

    return {
      portId: port.portId,
      hostName: port.hostName,
      extensionId: port.extensionId,
      ...(port.ownerKey !== undefined ? { ownerKey: port.ownerKey } : {}),
      get pid(): number | undefined {
        return port.child.pid;
      },
      postMessage: (message: unknown): void => {
        this.postMessageToInternalPort(port, message);
      },
      disconnect: (): void => {
        this.closePortInternal(port, { notify: false });
      },
      isDisconnected: (): boolean => port.closed,
    };
  }

  /** Sends a framed JSON message to an active port by `portId`. */
  postMessage(portId: string, message: unknown): void {
    const port = this.portsById.get(portId);
    if (!port || port.closed) {
      throw new NativeMessagingError(
        'PORT_DISCONNECTED',
        'Attempting to use a disconnected port object.',
      );
    }
    this.postMessageToInternalPort(port, message);
  }

  /**
   * Executes a one-shot native messaging exchange (`chrome.runtime.sendNativeMessage`).
   *
   * Spawns the host, writes the single framed request, waits for the first reply
   * message, then gracefully terminates the host process (`stdin.end()` -> `SIGTERM`
   * -> `SIGKILL`) so no child process is left running.
   */
  sendNativeMessage(options: SendNativeMessageOptions): Promise<unknown> {
    if (this.disposed) {
      return Promise.reject(
        new NativeMessagingError('MANAGER_DISPOSED', 'Native messaging manager has been disposed.'),
      );
    }

    // Validate & encode message upfront before spawning so invalid/oversized payloads fail fast.
    let encodedFrame: Buffer;
    try {
      encodedFrame = encodeNativeMessage(options.message, {
        maxOutgoingBytes: this.maxOutgoingBytes,
        endianness: this.endianness,
      });
    } catch (err) {
      return Promise.reject(err);
    }

    const timeoutMs =
      options.timeoutMs === undefined ? this.defaultSendTimeoutMs : options.timeoutMs;

    return new Promise<unknown>((resolve, reject) => {
      let settled = false;
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      let portHandle: NativeMessagingPortHandle | null = null;

      const clearTimer = (): void => {
        if (timeoutHandle !== null) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
      };

      const finishResolve = (reply: unknown): void => {
        if (settled) return;
        settled = true;
        clearTimer();
        portHandle?.disconnect();
        resolve(reply);
      };

      const finishReject = (err: unknown): void => {
        if (settled) return;
        settled = true;
        clearTimer();
        portHandle?.disconnect();
        reject(err);
      };

      try {
        portHandle = this.connectNative({
          extensionId: options.extensionId,
          hostName: options.hostName,
          ownerKey: options.ownerKey,
          onMessage: (reply) => {
            finishResolve(reply);
          },
          onDisconnect: (errorMessage) => {
            if (settled) return;
            const msg = errorMessage || 'Native host has exited.';
            const code: NativeMessagingErrorCode = msg.includes('exceeds maximum allowed size')
              ? 'MESSAGE_TOO_LARGE'
              : msg.includes('malformed JSON') ||
                  msg.includes('invalid UTF-8') ||
                  msg.includes('truncated message') ||
                  msg.includes('0-byte')
                ? 'MALFORMED_MESSAGE'
                : 'HOST_EXITED';
            finishReject(new NativeMessagingError(code, msg));
          },
        });
      } catch (err) {
        finishReject(err);
        return;
      }

      if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timeoutHandle = setTimeout(() => {
          finishReject(
            new NativeMessagingError(
              'TIMEOUT',
              `Native messaging host "${options.hostName}" timed out after ${timeoutMs}ms.`,
            ),
          );
        }, timeoutMs);
        if (typeof timeoutHandle.unref === 'function') {
          timeoutHandle.unref();
        }
      }

      const internalPort = this.portsById.get(portHandle.portId);
      if (!internalPort || internalPort.closed) {
        finishReject(
          new NativeMessagingError('PORT_DISCONNECTED', 'Native messaging port closed before send.'),
        );
        return;
      }

      try {
        this.writeFrameToInternalPort(internalPort, encodedFrame);
      } catch (err) {
        finishReject(err);
      }
    });
  }

  /** Disconnects and terminates a specific active port by `portId`. */
  disconnectPort(portId: string, options: DisconnectPortOptions = {}): boolean {
    const port = this.portsById.get(portId);
    if (!port) return false;
    this.closePortInternal(port, {
      notify: options.notify === true,
      error: options.error,
    });
    return true;
  }

  /** Disconnects and terminates all active ports belonging to `ownerKey` (e.g. a closed `WebContents`). */
  disconnectForOwner(ownerKey: NativeMessagingOwnerKey): number {
    const ids = this.portIdsByOwner.get(ownerKey);
    if (!ids || ids.size === 0) return 0;
    const snapshot = Array.from(ids);
    for (const portId of snapshot) {
      const port = this.portsById.get(portId);
      if (port) {
        this.closePortInternal(port, {
          notify: true,
          error: 'Native messaging port owner closed.',
        });
      }
    }
    return snapshot.length;
  }

  /** Disconnects and terminates all active ports belonging to `extensionId` (e.g. on extension unload/disable). */
  disconnectForExtension(extensionId: string): number {
    const normalized = typeof extensionId === 'string' ? extensionId.trim().toLowerCase() : '';
    if (!normalized) return 0;
    const ids = this.portIdsByExtension.get(normalized);
    if (!ids || ids.size === 0) return 0;
    const snapshot = Array.from(ids);
    for (const portId of snapshot) {
      const port = this.portsById.get(portId);
      if (port) {
        this.closePortInternal(port, {
          notify: true,
          error: 'Extension disconnected.',
        });
      }
    }
    return snapshot.length;
  }

  /** Returns the count of currently active native messaging ports. */
  getActivePortCount(): number {
    return this.portsById.size;
  }

  /** Returns all currently active port IDs. */
  getActivePortIds(): string[] {
    return Array.from(this.portsById.keys());
  }

  /** Returns active port IDs owned by `ownerKey`. */
  getActivePortsForOwner(ownerKey: NativeMessagingOwnerKey): string[] {
    const set = this.portIdsByOwner.get(ownerKey);
    return set ? Array.from(set) : [];
  }

  /** Returns active port IDs associated with `extensionId`. */
  getActivePortsForExtension(extensionId: string): string[] {
    const normalized = typeof extensionId === 'string' ? extensionId.trim().toLowerCase() : '';
    const set = normalized ? this.portIdsByExtension.get(normalized) : undefined;
    return set ? Array.from(set) : [];
  }

  /**
   * Waits for all child processes that are currently shutting down to exit.
   * Useful in tests and orderly app shutdown.
   */
  async waitForPendingExits(): Promise<void> {
    if (this.pendingShutdownExits.size === 0) return;
    await Promise.allSettled(Array.from(this.pendingShutdownExits));
  }

  /**
   * Disconnects and terminates all active ports (with `stdin.end()` -> `SIGTERM` ->
   * `SIGKILL` escalation) and resolves once every managed host process has exited.
   */
  async dispose(): Promise<void> {
    this.disposed = true;
    const ports = Array.from(this.portsById.values());
    for (const port of ports) {
      this.closePortInternal(port, {
        notify: true,
        error: 'Native messaging manager disposed.',
      });
    }
    await this.waitForPendingExits();
  }

  // -------------------------------------------------------------------------
  // Internal tracking & graceful process shutdown
  // -------------------------------------------------------------------------

  private trackPort(port: InternalNativePort): void {
    this.portsById.set(port.portId, port);

    let extSet = this.portIdsByExtension.get(port.extensionId);
    if (!extSet) {
      extSet = new Set();
      this.portIdsByExtension.set(port.extensionId, extSet);
    }
    extSet.add(port.portId);

    if (port.ownerKey !== undefined) {
      let ownerSet = this.portIdsByOwner.get(port.ownerKey);
      if (!ownerSet) {
        ownerSet = new Set();
        this.portIdsByOwner.set(port.ownerKey, ownerSet);
      }
      ownerSet.add(port.portId);
    }
  }

  private untrackPort(port: InternalNativePort): void {
    this.portsById.delete(port.portId);

    const extSet = this.portIdsByExtension.get(port.extensionId);
    if (extSet) {
      extSet.delete(port.portId);
      if (extSet.size === 0) {
        this.portIdsByExtension.delete(port.extensionId);
      }
    }

    if (port.ownerKey !== undefined) {
      const ownerSet = this.portIdsByOwner.get(port.ownerKey);
      if (ownerSet) {
        ownerSet.delete(port.portId);
        if (ownerSet.size === 0) {
          this.portIdsByOwner.delete(port.ownerKey);
        }
      }
    }
  }

  private postMessageToInternalPort(port: InternalNativePort, message: unknown): void {
    if (port.closed) {
      throw new NativeMessagingError(
        'PORT_DISCONNECTED',
        'Attempting to use a disconnected port object.',
      );
    }
    const frame = encodeNativeMessage(message, {
      maxOutgoingBytes: this.maxOutgoingBytes,
      endianness: this.endianness,
    });
    this.writeFrameToInternalPort(port, frame);
  }

  private writeFrameToInternalPort(port: InternalNativePort, frame: Buffer): void {
    if (port.closed || !port.child.stdin || port.child.stdin.destroyed || !port.child.stdin.writable) {
      throw new NativeMessagingError(
        'PORT_DISCONNECTED',
        'Attempting to use a disconnected port object.',
      );
    }
    try {
      port.child.stdin.write(frame, (err) => {
        if (err && !port.closed) {
          this.closePortInternal(port, {
            notify: true,
            error: `Error writing to native messaging host: ${formatErrorMessage(err)}`,
          });
        }
      });
    } catch (err) {
      throw new NativeMessagingError(
        'PORT_DISCONNECTED',
        `Failed to write to native messaging host: ${formatErrorMessage(err)}`,
      );
    }
  }

  private closePortInternal(
    port: InternalNativePort,
    options: { notify: boolean; error?: string },
  ): void {
    const wasClosed = port.closed;
    port.closed = true;
    if (!wasClosed) {
      this.untrackPort(port);
    }

    this.beginGracefulShutdown(port);

    if (options.notify && !port.disconnectNotified) {
      port.disconnectNotified = true;
      if (port.onDisconnect) {
        try {
          port.onDisconnect(options.error);
        } catch (err) {
          this.log(
            `onDisconnect handler threw for port ${port.portId} (${port.hostName}): ${formatErrorMessage(err)}`,
          );
        }
      }
    }
  }

  private beginGracefulShutdown(port: InternalNativePort): void {
    if (port.shutdownStarted) return;
    port.shutdownStarted = true;

    const trackedExit = port.exitPromise.finally(() => {
      this.pendingShutdownExits.delete(trackedExit);
    });
    this.pendingShutdownExits.add(trackedExit);

    // 1. Gracefully close stdin so well-behaved hosts observe EOF and exit cleanly.
    try {
      if (port.child.stdin && !port.child.stdin.destroyed) {
        port.child.stdin.end();
      }
    } catch {
      // ignore
    }

    // Release stdout/stderr readers so host cannot block on pipe buffers.
    try {
      port.child.stdout?.destroy();
    } catch {
      // ignore
    }
    try {
      port.child.stderr?.destroy();
    } catch {
      // ignore
    }

    if (isProcessExited(port.child)) {
      return;
    }

    const escalateToSigKill = (): void => {
      port.killTimer = null;
      if (isProcessExited(port.child)) return;
      try {
        port.child.kill('SIGKILL');
      } catch {
        // ignore ESRCH
      }
    };

    const escalateToSigTerm = (): void => {
      port.graceTimer = null;
      if (isProcessExited(port.child)) return;
      try {
        port.child.kill('SIGTERM');
      } catch {
        // ignore ESRCH
      }
      if (!isProcessExited(port.child)) {
        port.killTimer = setTimeout(escalateToSigKill, this.forceKillMs);
        if (typeof port.killTimer.unref === 'function') {
          port.killTimer.unref();
        }
      }
    };

    // 2. Escalate to SIGTERM if stdin EOF didn't terminate the host within grace period.
    port.graceTimer = setTimeout(escalateToSigTerm, this.gracefulShutdownMs);
    if (typeof port.graceTimer.unref === 'function') {
      port.graceTimer.unref();
    }
  }

  private clearShutdownTimers(port: InternalNativePort): void {
    if (port.graceTimer !== null) {
      clearTimeout(port.graceTimer);
      port.graceTimer = null;
    }
    if (port.killTimer !== null) {
      clearTimeout(port.killTimer);
      port.killTimer = null;
    }
  }
}

export function createChromeNativeMessagingManager(
  options?: ChromeNativeMessagingManagerOptions,
): ChromeNativeMessagingManager {
  return new ChromeNativeMessagingManager(options);
}
