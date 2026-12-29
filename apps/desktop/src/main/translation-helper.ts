/**
 * Node NDJSON client and lifecycle manager for Tilde's native macOS
 * Translation.framework + NaturalLanguage helper (`tilde-translate-helper`).
 *
 * Pure Node.js module (zero top-level Electron imports) with injectable
 * spawn/transport adapters for deterministic unit testing alongside real
 * helper `--self-test` execution.
 */

import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Readable, Writable } from 'node:stream';

// ---------------------------------------------------------------------------
// Protocol & Domain Types
// ---------------------------------------------------------------------------

export type TranslationHelperErrorCode =
  | 'helper_missing'
  | 'helper_spawn_failed'
  | 'helper_crashed'
  | 'helper_timeout'
  | 'helper_disposed'
  | 'helper_restart_throttled'
  | 'invalid_json'
  | 'invalid_request'
  | 'unknown_command'
  | 'unsupported_os'
  | 'unsupported_source_language'
  | 'unsupported_target_language'
  | 'unsupported_language_pairing'
  | 'unable_to_identify_language'
  | 'not_installed'
  | 'nothing_to_translate'
  | 'cancelled'
  | 'translation_failed'
  | 'internal_error';

export class TranslationHelperError extends Error {
  readonly code: TranslationHelperErrorCode;
  readonly details?: string;

  constructor(
    code: TranslationHelperErrorCode,
    message: string,
    options?: { readonly cause?: unknown; readonly details?: string },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'TranslationHelperError';
    this.code = code;
    if (options?.details !== undefined) {
      this.details = options.details;
    }
  }
}

export function isTranslationHelperError(error: unknown): error is TranslationHelperError {
  return error instanceof TranslationHelperError;
}

export interface TranslationHelperCapabilities {
  readonly naturalLanguage: boolean;
  readonly translationFramework: boolean;
  readonly headlessInstalled: boolean;
  readonly macosVersion: string;
}

export type TranslationAvailabilityStatus = 'installed' | 'supported' | 'unsupported';

export interface PingResult {
  readonly pong: boolean;
  readonly capabilities: TranslationHelperCapabilities;
}

export interface DetectedLanguageHypothesis {
  readonly language: string;
  readonly confidence: number;
}

export interface DetectLanguageOptions {
  readonly text: string;
  readonly maxHypotheses?: number;
  readonly languageConstraints?: readonly string[];
}

export interface DetectLanguageResult {
  readonly language: string | null;
  readonly confidence: number;
  readonly hypotheses: readonly DetectedLanguageHypothesis[];
}

export interface SupportedLanguageInfo {
  readonly identifier: string;
  readonly languageCode: string;
  readonly script: string | null;
  readonly region: string | null;
  readonly displayName: string;
  readonly nativeName: string;
  readonly statusToTarget?: TranslationAvailabilityStatus;
}

export interface ListLanguagesOptions {
  readonly target?: string;
}

export interface ListLanguagesResult {
  readonly languages: readonly SupportedLanguageInfo[];
}

export interface CheckAvailabilityOptions {
  readonly source?: string;
  readonly text?: string;
  readonly target: string;
}

export interface AvailabilityResult {
  readonly source: string | null;
  readonly target: string;
  readonly status: TranslationAvailabilityStatus;
}

export interface PrepareLanguageOptions {
  readonly source: string;
  readonly target: string;
  readonly allowDownloadUI?: boolean;
}

export interface PrepareLanguageResult {
  readonly source: string;
  readonly target: string;
  readonly status: TranslationAvailabilityStatus;
  readonly prepared: boolean;
}

export interface TranslateItemInput {
  readonly id?: string;
  readonly text: string;
}

export interface TranslateItemOutput {
  readonly id: string;
  readonly text: string;
}

export interface TranslateBatchOptions {
  readonly source?: string | null;
  readonly target: string;
  readonly items: readonly TranslateItemInput[];
  readonly allowDownloadUI?: boolean;
}

export interface TranslateBatchResult {
  readonly source: string;
  readonly target: string;
  readonly usedHeadless: boolean;
  readonly translations: readonly TranslateItemOutput[];
}

export interface TranslationRequestControl {
  /** Standard AbortSignal to cancel this individual request. */
  readonly signal?: AbortSignal;
  /**
   * Logical scope identifier (e.g. pane ID or pane navigation key).
   * Calling `client.cancelScope(scopeId)` immediately cancels all in-flight
   * requests belonging to that scope when a pane navigates or closes.
   */
  readonly scopeId?: string;
  /** Optional per-request timeout override in milliseconds. */
  readonly timeoutMs?: number;
}

export interface TranslationHelperSelfTestResult {
  readonly ok: boolean;
  readonly binaryPath: string | null;
  readonly protocolVersion?: number;
  readonly capabilities?: TranslationHelperCapabilities;
  readonly detectedLanguage?: string | null;
  readonly error?: string;
}

// ---------------------------------------------------------------------------
// Wire Line Parsing
// ---------------------------------------------------------------------------

export type ParsedHelperMessage =
  | {
      readonly kind: 'ready';
      readonly selfTest: boolean;
      readonly protocolVersion: number;
      readonly capabilities: TranslationHelperCapabilities;
      readonly detectedLanguage: string | null;
    }
  | {
      readonly kind: 'response';
      readonly id: string;
      readonly ok: true;
      readonly result: unknown;
    }
  | {
      readonly kind: 'response';
      readonly id: string;
      readonly ok: false;
      readonly error: {
        readonly code: TranslationHelperErrorCode;
        readonly message: string;
      };
    };

const KNOWN_ERROR_CODES = new Set<TranslationHelperErrorCode>([
  'helper_missing',
  'helper_spawn_failed',
  'helper_crashed',
  'helper_timeout',
  'helper_disposed',
  'helper_restart_throttled',
  'invalid_json',
  'invalid_request',
  'unknown_command',
  'unsupported_os',
  'unsupported_source_language',
  'unsupported_target_language',
  'unsupported_language_pairing',
  'unable_to_identify_language',
  'not_installed',
  'nothing_to_translate',
  'cancelled',
  'translation_failed',
  'internal_error',
]);

function normalizeErrorCode(raw: unknown): TranslationHelperErrorCode {
  if (typeof raw === 'string' && KNOWN_ERROR_CODES.has(raw as TranslationHelperErrorCode)) {
    return raw as TranslationHelperErrorCode;
  }
  return 'internal_error';
}

function parseCapabilities(raw: unknown): TranslationHelperCapabilities {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    naturalLanguage: Boolean(obj.naturalLanguage),
    translationFramework: Boolean(obj.translationFramework),
    headlessInstalled: Boolean(obj.headlessInstalled),
    macosVersion: typeof obj.macosVersion === 'string' ? obj.macosVersion : '',
  };
}

/**
 * Parses one NDJSON line emitted by `tilde-translate-helper`.
 */
export function parseTranslationHelperLine(line: string): ParsedHelperMessage | null {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith('{')) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;

  if (obj.type === 'ready') {
    const checkObj =
      obj.selfTestCheck && typeof obj.selfTestCheck === 'object'
        ? (obj.selfTestCheck as Record<string, unknown>)
        : null;
    const detectedLanguage =
      checkObj && typeof checkObj.detectedLanguage === 'string'
        ? checkObj.detectedLanguage
        : null;
    return {
      kind: 'ready',
      selfTest: Boolean(obj.selfTest),
      protocolVersion: typeof obj.protocolVersion === 'number' ? obj.protocolVersion : 1,
      capabilities: parseCapabilities(obj.capabilities),
      detectedLanguage,
    };
  }

  if (typeof obj.id === 'string' && typeof obj.ok === 'boolean') {
    if (obj.ok) {
      return {
        kind: 'response',
        id: obj.id,
        ok: true,
        result: obj.result,
      };
    }

    const errObj =
      obj.error && typeof obj.error === 'object'
        ? (obj.error as Record<string, unknown>)
        : {};
    return {
      kind: 'response',
      id: obj.id,
      ok: false,
      error: {
        code: normalizeErrorCode(errObj.code),
        message:
          typeof errObj.message === 'string' && errObj.message.length > 0
            ? errObj.message
            : 'Translation helper returned an error',
      },
    };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Binary Path Resolution
// ---------------------------------------------------------------------------

export interface ResolveTranslationHelperOptions {
  readonly helperBinaryPath?: string;
  readonly resourcesPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fileExists?: (filePath: string) => boolean;
}

/**
 * Resolves the native macOS translation helper binary across dev
 * (`apps/desktop/dist/native/tilde-translate-helper`) and packaged `Tilde.app`
 * (`Contents/Resources/...`) layouts.
 */
export function resolveTranslationHelperBinaryPath(
  options: ResolveTranslationHelperOptions = {},
): string | null {
  const fileExists = options.fileExists ?? ((p: string) => fs.existsSync(p));
  const env = options.env ?? process.env;
  const resourcesPath =
    options.resourcesPath ??
    (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;

  const candidates: string[] = [];
  if (options.helperBinaryPath) {
    candidates.push(options.helperBinaryPath);
  }
  if (env.TILDE_TRANSLATE_HELPER_PATH) {
    candidates.push(env.TILDE_TRANSLATE_HELPER_PATH);
  }
  if (resourcesPath) {
    candidates.push(
      path.join(resourcesPath, 'app', 'dist', 'native', 'tilde-translate-helper'),
      path.join(resourcesPath, 'native', 'tilde-translate-helper'),
      path.join(resourcesPath, 'tilde-translate-helper'),
      path.join(resourcesPath, 'app.asar.unpacked', 'dist', 'native', 'tilde-translate-helper'),
    );
  }

  const currentDir = typeof __dirname === 'string' ? __dirname : null;
  if (currentDir) {
    candidates.push(
      path.resolve(currentDir, '../native/tilde-translate-helper'),
      path.resolve(currentDir, '../../dist/native/tilde-translate-helper'),
    );
  }
  candidates.push(
    path.resolve(process.cwd(), 'apps/desktop/dist/native/tilde-translate-helper'),
    path.resolve(process.cwd(), 'dist/native/tilde-translate-helper'),
  );

  for (const candidate of candidates) {
    if (candidate && fileExists(candidate)) {
      return candidate;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Injectable Child Process & NDJSON Transport Abstraction
// ---------------------------------------------------------------------------

export interface TranslationHelperChildProcess {
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  readonly killed?: boolean;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: 'error', listener: (error: Error) => void): this;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: string, listener: (...args: any[]) => void): this;
}

export type TranslationHelperSpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => TranslationHelperChildProcess;

export interface TranslationHelperTransport {
  writeLine(line: string): void;
  onLine(listener: (line: string) => void): () => void;
  onStderr?(listener: (chunk: string) => void): () => void;
  onError(listener: (error: Error) => void): () => void;
  onExit(listener: (code: number | null, signal: NodeJS.Signals | null) => void): () => void;
  close(graceful?: boolean): void;
}

export type TranslationHelperTransportFactory = () => TranslationHelperTransport;

export interface CreateProcessTransportOptions extends ResolveTranslationHelperOptions {
  readonly spawnProcess?: TranslationHelperSpawnFn;
  readonly extraArgs?: readonly string[];
  readonly killGraceMs?: number;
}

/**
 * Wraps a spawned `tilde-translate-helper` child process into a line-buffered
 * NDJSON transport with deterministic EOF -> SIGTERM -> unref'd SIGKILL teardown.
 */
export function createProcessTransport(
  options: CreateProcessTransportOptions = {},
): TranslationHelperTransport {
  const binaryPath = resolveTranslationHelperBinaryPath(options);
  if (!binaryPath) {
    throw new TranslationHelperError(
      'helper_missing',
      'macOS translation helper (tilde-translate-helper) is not built or missing.',
    );
  }

  const spawner: TranslationHelperSpawnFn =
    options.spawnProcess ??
    ((command, args, spawnOpts) => spawn(command, [...args], spawnOpts) as ChildProcess);

  let proc: TranslationHelperChildProcess;
  try {
    proc = spawner(binaryPath, options.extraArgs ?? [], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    throw new TranslationHelperError(
      'helper_spawn_failed',
      `Failed to spawn tilde-translate-helper: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  const lineListeners = new Set<(line: string) => void>();
  const stderrListeners = new Set<(chunk: string) => void>();
  const errorListeners = new Set<(error: Error) => void>();
  const exitListeners = new Set<(code: number | null, signal: NodeJS.Signals | null) => void>();

  let closed = false;
  let exited = false;
  let lineBuffer = '';
  let killTimer: ReturnType<typeof setTimeout> | null = null;
  const killGraceMs = Math.max(50, options.killGraceMs ?? 500);

  const emitLine = (line: string) => {
    for (const listener of [...lineListeners]) {
      try {
        listener(line);
      } catch {
        // Isolate listener failures
      }
    }
  };

  proc.stdout?.on('data', (chunk: Buffer | string) => {
    lineBuffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let newlineIdx: number;
    while ((newlineIdx = lineBuffer.indexOf('\n')) !== -1) {
      let line = lineBuffer.slice(0, newlineIdx);
      lineBuffer = lineBuffer.slice(newlineIdx + 1);
      if (line.endsWith('\r')) {
        line = line.slice(0, -1);
      }
      if (line.length > 0) {
        emitLine(line);
      }
    }
  });

  proc.stderr?.on('data', (chunk: Buffer | string) => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    for (const listener of [...stderrListeners]) {
      try {
        listener(text);
      } catch {
        // Isolate listener failures
      }
    }
  });

  proc.stdin?.on('error', () => {
    // Ignore EPIPE when the helper exits concurrently with a write
  });

  proc.on('error', (error: Error) => {
    for (const listener of [...errorListeners]) {
      try {
        listener(error);
      } catch {
        // Isolate listener failures
      }
    }
  });

  proc.on('exit', (code, signal) => {
    exited = true;
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = null;
    }
    if (lineBuffer.trim().length > 0) {
      const trailing = lineBuffer.endsWith('\r') ? lineBuffer.slice(0, -1) : lineBuffer;
      lineBuffer = '';
      emitLine(trailing);
    }
    for (const listener of [...exitListeners]) {
      try {
        listener(code, signal);
      } catch {
        // Isolate listener failures
      }
    }
  });

  return {
    writeLine(line: string) {
      if (closed || exited) {
        throw new TranslationHelperError(
          'helper_crashed',
          'Cannot write to closed translation helper transport',
        );
      }
      if (!proc.stdin || proc.stdin.destroyed || !proc.stdin.writable) {
        throw new TranslationHelperError(
          'helper_crashed',
          'Translation helper stdin is not writable',
        );
      }
      proc.stdin.write(`${line}\n`);
    },

    onLine(listener) {
      lineListeners.add(listener);
      return () => {
        lineListeners.delete(listener);
      };
    },

    onStderr(listener) {
      stderrListeners.add(listener);
      return () => {
        stderrListeners.delete(listener);
      };
    },

    onError(listener) {
      errorListeners.add(listener);
      return () => {
        errorListeners.delete(listener);
      };
    },

    onExit(listener) {
      exitListeners.add(listener);
      return () => {
        exitListeners.delete(listener);
      };
    },

    close(graceful = true) {
      if (closed) return;
      closed = true;

      try {
        proc.stdin?.end();
      } catch {
        // ignore
      }

      if (exited || proc.exitCode !== null || proc.signalCode !== null) {
        return;
      }

      if (!graceful) {
        try {
          proc.kill('SIGTERM');
        } catch {
          // ignore
        }
      }

      killTimer = setTimeout(() => {
        killTimer = null;
        if (exited || proc.exitCode !== null || proc.signalCode !== null) {
          return;
        }
        try {
          proc.kill('SIGTERM');
        } catch {
          // ignore
        }
        const hardTimer = setTimeout(() => {
          if (exited || proc.exitCode !== null || proc.signalCode !== null) {
            return;
          }
          try {
            proc.kill('SIGKILL');
          } catch {
            // ignore
          }
        }, 250);
        hardTimer.unref?.();
      }, graceful ? killGraceMs : 250);
      killTimer.unref?.();
    },
  };
}

// ---------------------------------------------------------------------------
// TranslationHelperClient
// ---------------------------------------------------------------------------

export interface TranslationHelperClientOptions extends ResolveTranslationHelperOptions {
  /** Custom child_process.spawn adapter (used when `transportFactory` is not set). */
  readonly spawnProcess?: TranslationHelperSpawnFn;
  /** Pure transport factory for in-memory unit tests without spawning a process. */
  readonly transportFactory?: TranslationHelperTransportFactory;
  /** Max time to wait for the helper's startup `ready` banner (default: 10_000 ms). */
  readonly startupTimeoutMs?: number;
  /** Default timeout for standard commands like detect/languages/availability (default: 30_000 ms). */
  readonly defaultTimeoutMs?: number;
  /** Default timeout for prepare/translate requests that may show a download sheet (default: 300_000 ms). */
  readonly downloadTimeoutMs?: number;
  /**
   * Idle timeout before shutting down the warm helper process when no requests
   * are in flight (default: 120_000 ms). Pass `0` to keep the helper warm until `dispose()`.
   */
  readonly idleTimeoutMs?: number;
  /**
   * Maximum consecutive crashes with zero intervening successful requests before
   * temporarily throttling restarts (default: 5). Set to `0` to disable throttling.
   */
  readonly maxConsecutiveCrashes?: number;
  /** Window in milliseconds for crash-throttle recovery (default: 10_000 ms). */
  readonly crashThrottleWindowMs?: number;
  /** Optional clock override for deterministic tests. */
  readonly now?: () => number;
  /** Optional diagnostic logger for malformed lines / helper stderr. */
  readonly onDiagnostic?: (message: string) => void;
}

interface PendingRequest {
  readonly id: string;
  readonly scopeId?: string;
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: TranslationHelperError) => void;
  timer: ReturnType<typeof setTimeout> | null;
  abortCleanup: (() => void) | null;
  sentToHelper: boolean;
  settled: boolean;
}

const DEFAULT_STARTUP_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 300_000;
const DEFAULT_IDLE_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_CONSECUTIVE_CRASHES = 5;
const DEFAULT_CRASH_THROTTLE_WINDOW_MS = 10_000;
const MAX_STDERR_CAPTURE_BYTES = 4096;

export class TranslationHelperClient {
  private readonly options: TranslationHelperClientOptions;
  private readonly startupTimeoutMs: number;
  private readonly defaultTimeoutMs: number;
  private readonly downloadTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly maxConsecutiveCrashes: number;
  private readonly crashThrottleWindowMs: number;
  private readonly now: () => number;

  private disposed = false;
  private nextRequestSeq = 0;

  private transport: TranslationHelperTransport | null = null;
  private transportUnsubscribers: Array<() => void> = [];
  private ready = false;
  private startPromise: Promise<void> | null = null;
  private startWaiter: {
    resolve: () => void;
    reject: (error: TranslationHelperError) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;

  private cachedCapabilities: TranslationHelperCapabilities | null = null;
  private stderrTail = '';
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private closingGracefully = false;

  private consecutiveCrashes = 0;
  private lastCrashAt = 0;

  private readonly pending = new Map<string, PendingRequest>();

  constructor(options: TranslationHelperClientOptions = {}) {
    this.options = options;
    this.startupTimeoutMs = Math.max(100, options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS);
    this.defaultTimeoutMs = Math.max(50, options.defaultTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    this.downloadTimeoutMs = Math.max(
      50,
      options.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS,
    );
    this.idleTimeoutMs = Math.max(0, options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS);
    this.maxConsecutiveCrashes = Math.max(
      0,
      options.maxConsecutiveCrashes ?? DEFAULT_MAX_CONSECUTIVE_CRASHES,
    );
    this.crashThrottleWindowMs = Math.max(
      100,
      options.crashThrottleWindowMs ?? DEFAULT_CRASH_THROTTLE_WINDOW_MS,
    );
    this.now = options.now ?? (() => Date.now());
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  get isRunning(): boolean {
    return this.transport !== null;
  }

  get isReady(): boolean {
    return this.ready && this.transport !== null;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  get capabilities(): TranslationHelperCapabilities | null {
    return this.cachedCapabilities;
  }

  /**
   * Resets consecutive crash throttling (e.g. after user retries manually).
   */
  resetCrashThrottle(): void {
    this.consecutiveCrashes = 0;
    this.lastCrashAt = 0;
  }

  async ping(control?: TranslationRequestControl): Promise<PingResult> {
    const raw = await this.sendCommand('ping', {}, control, this.defaultTimeoutMs);
    const obj = (raw ?? {}) as Record<string, unknown>;
    return {
      pong: Boolean(obj.pong),
      capabilities: parseCapabilities(obj.capabilities),
    };
  }

  async detect(
    options: DetectLanguageOptions,
    control?: TranslationRequestControl,
  ): Promise<DetectLanguageResult> {
    const payload: Record<string, unknown> = {
      text: options.text,
    };
    if (options.maxHypotheses !== undefined) {
      payload.maxHypotheses = options.maxHypotheses;
    }
    if (options.languageConstraints && options.languageConstraints.length > 0) {
      payload.languageConstraints = [...options.languageConstraints];
    }

    const raw = await this.sendCommand('detect', payload, control, this.defaultTimeoutMs);
    const obj = (raw ?? {}) as Record<string, unknown>;
    const rawHyps = Array.isArray(obj.hypotheses) ? obj.hypotheses : [];
    const hypotheses: DetectedLanguageHypothesis[] = rawHyps
      .filter((h): h is Record<string, unknown> => Boolean(h && typeof h === 'object'))
      .map((h) => ({
        language: typeof h.language === 'string' ? h.language : '',
        confidence: typeof h.confidence === 'number' ? h.confidence : 0,
      }))
      .filter((h) => h.language.length > 0);

    return {
      language: typeof obj.language === 'string' ? obj.language : null,
      confidence: typeof obj.confidence === 'number' ? obj.confidence : 0,
      hypotheses,
    };
  }

  async listLanguages(
    options: ListLanguagesOptions = {},
    control?: TranslationRequestControl,
  ): Promise<ListLanguagesResult> {
    const payload: Record<string, unknown> = {};
    if (options.target !== undefined && options.target.trim().length > 0) {
      payload.target = options.target.trim();
    }

    const raw = await this.sendCommand('languages', payload, control, this.defaultTimeoutMs);
    const obj = (raw ?? {}) as Record<string, unknown>;
    const rawList = Array.isArray(obj.languages) ? obj.languages : [];
    const languages: SupportedLanguageInfo[] = rawList
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      .map((item) => {
        const status: TranslationAvailabilityStatus | undefined =
          item.statusToTarget === 'installed' ||
          item.statusToTarget === 'supported' ||
          item.statusToTarget === 'unsupported'
            ? item.statusToTarget
            : undefined;
        return {
          identifier: typeof item.identifier === 'string' ? item.identifier : '',
          languageCode: typeof item.languageCode === 'string' ? item.languageCode : '',
          script: typeof item.script === 'string' ? item.script : null,
          region: typeof item.region === 'string' ? item.region : null,
          displayName: typeof item.displayName === 'string' ? item.displayName : '',
          nativeName: typeof item.nativeName === 'string' ? item.nativeName : '',
          ...(status !== undefined ? { statusToTarget: status } : {}),
        };
      })
      .filter((lang) => lang.identifier.length > 0);

    return { languages };
  }

  async checkAvailability(
    options: CheckAvailabilityOptions,
    control?: TranslationRequestControl,
  ): Promise<AvailabilityResult> {
    const payload: Record<string, unknown> = {
      target: options.target,
    };
    if (options.source !== undefined) {
      payload.source = options.source;
    }
    if (options.text !== undefined) {
      payload.text = options.text;
    }

    const raw = await this.sendCommand('availability', payload, control, this.defaultTimeoutMs);
    const obj = (raw ?? {}) as Record<string, unknown>;
    const status: TranslationAvailabilityStatus =
      obj.status === 'installed' || obj.status === 'supported' || obj.status === 'unsupported'
        ? obj.status
        : 'unsupported';

    return {
      source: typeof obj.source === 'string' ? obj.source : null,
      target: typeof obj.target === 'string' ? obj.target : options.target,
      status,
    };
  }

  async prepare(
    options: PrepareLanguageOptions,
    control?: TranslationRequestControl,
  ): Promise<PrepareLanguageResult> {
    const allowDownloadUI = options.allowDownloadUI ?? true;
    const defaultTimeout = allowDownloadUI ? this.downloadTimeoutMs : this.defaultTimeoutMs;
    const raw = await this.sendCommand(
      'prepare',
      {
        source: options.source,
        target: options.target,
        allowDownloadUI,
      },
      control,
      defaultTimeout,
    );
    const obj = (raw ?? {}) as Record<string, unknown>;
    const status: TranslationAvailabilityStatus =
      obj.status === 'installed' || obj.status === 'supported' || obj.status === 'unsupported'
        ? obj.status
        : 'unsupported';

    return {
      source: typeof obj.source === 'string' ? obj.source : options.source,
      target: typeof obj.target === 'string' ? obj.target : options.target,
      status,
      prepared: Boolean(obj.prepared),
    };
  }

  async translate(
    options: TranslateBatchOptions,
    control?: TranslationRequestControl,
  ): Promise<TranslateBatchResult> {
    const allowDownloadUI = options.allowDownloadUI ?? true;
    const defaultTimeout = allowDownloadUI ? this.downloadTimeoutMs : this.defaultTimeoutMs;
    const normalizedItems = options.items.map((item, index) => ({
      id: item.id !== undefined && item.id.length > 0 ? item.id : String(index),
      text: item.text,
    }));

    const payload: Record<string, unknown> = {
      target: options.target,
      items: normalizedItems,
      allowDownloadUI,
    };
    if (options.source !== undefined && options.source !== null && options.source.trim().length > 0) {
      payload.source = options.source.trim();
    }

    const raw = await this.sendCommand('translate', payload, control, defaultTimeout);
    const obj = (raw ?? {}) as Record<string, unknown>;
    const rawTranslations = Array.isArray(obj.translations) ? obj.translations : [];
    const translations: TranslateItemOutput[] = rawTranslations
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      .map((item, index) => ({
        id: typeof item.id === 'string' ? item.id : String(index),
        text: typeof item.text === 'string' ? item.text : '',
      }));

    return {
      source: typeof obj.source === 'string' ? obj.source : options.source ?? '',
      target: typeof obj.target === 'string' ? obj.target : options.target,
      usedHeadless: Boolean(obj.usedHeadless),
      translations,
    };
  }

  /**
   * Cancels one specific in-flight request by ID.
   */
  cancelRequest(requestId: string, reason = 'Translation request cancelled'): boolean {
    const entry = this.pending.get(requestId);
    if (!entry || entry.settled) {
      return false;
    }
    this.settlePendingError(
      entry,
      new TranslationHelperError('cancelled', reason),
      true,
    );
    return true;
  }

  /**
   * Cancels all in-flight requests tagged with `scopeId` (e.g. when a pane
   * navigates to a different page or closes).
   */
  cancelScope(scopeId: string, reason = `Translation scope '${scopeId}' cancelled`): number {
    let count = 0;
    for (const entry of [...this.pending.values()]) {
      if (entry.scopeId === scopeId && !entry.settled) {
        this.settlePendingError(
          entry,
          new TranslationHelperError('cancelled', reason),
          true,
        );
        count += 1;
      }
    }
    return count;
  }

  /**
   * Cancels all in-flight requests across all scopes.
   */
  cancelAll(reason = 'All translation requests cancelled'): number {
    let count = 0;
    for (const entry of [...this.pending.values()]) {
      if (!entry.settled) {
        this.settlePendingError(
          entry,
          new TranslationHelperError('cancelled', reason),
          true,
        );
        count += 1;
      }
    }
    return count;
  }

  /**
   * Cleanly shuts down the helper process, clears timers, and rejects all
   * pending requests. Idempotent.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearIdleTimer();

    const disposedError = new TranslationHelperError(
      'helper_disposed',
      'Translation helper client has been disposed',
    );
    this.rejectAllPending(disposedError, false);
    this.shutdownTransport(true);
  }

  // -------------------------------------------------------------------------
  // Internal Request & Lifecycle Machinery
  // -------------------------------------------------------------------------

  private allocateRequestId(prefix = 'req'): string {
    this.nextRequestSeq += 1;
    return `${prefix}-${this.nextRequestSeq}`;
  }

  private async sendCommand(
    cmd: string,
    payload: Record<string, unknown>,
    control: TranslationRequestControl | undefined,
    fallbackTimeoutMs: number,
  ): Promise<unknown> {
    if (this.disposed) {
      throw new TranslationHelperError(
        'helper_disposed',
        'Translation helper client has been disposed',
      );
    }

    if (control?.signal?.aborted) {
      throw new TranslationHelperError('cancelled', 'Translation request aborted');
    }

    this.clearIdleTimer();

    const id = this.allocateRequestId('req');
    const timeoutMs = Math.max(50, control?.timeoutMs ?? fallbackTimeoutMs);

    return await new Promise<unknown>((resolve, reject) => {
      const entry: PendingRequest = {
        id,
        scopeId: control?.scopeId,
        resolve,
        reject,
        timer: null,
        abortCleanup: null,
        sentToHelper: false,
        settled: false,
      };

      this.pending.set(id, entry);

      entry.timer = setTimeout(() => {
        this.settlePendingError(
          entry,
          new TranslationHelperError(
            'helper_timeout',
            `Translation helper command '${cmd}' timed out after ${timeoutMs}ms`,
          ),
          true,
        );
      }, timeoutMs);
      entry.timer.unref?.();

      if (control?.signal) {
        const onAbort = () => {
          this.settlePendingError(
            entry,
            new TranslationHelperError('cancelled', 'Translation request aborted'),
            true,
          );
        };
        control.signal.addEventListener('abort', onAbort, { once: true });
        entry.abortCleanup = () => {
          control.signal?.removeEventListener('abort', onAbort);
        };
      }

      void this.ensureStarted().then(
        () => {
          if (entry.settled) return;
          if (this.disposed) {
            this.settlePendingError(
              entry,
              new TranslationHelperError(
                'helper_disposed',
                'Translation helper client has been disposed',
              ),
              false,
            );
            return;
          }
          const activeTransport = this.transport;
          if (!activeTransport || !this.ready) {
            this.settlePendingError(
              entry,
              new TranslationHelperError(
                'helper_crashed',
                'Translation helper stopped before request could be dispatched',
              ),
              false,
            );
            return;
          }

          try {
            const wire = JSON.stringify({ id, cmd, ...payload });
            entry.sentToHelper = true;
            activeTransport.writeLine(wire);
          } catch (error) {
            const wrapped = isTranslationHelperError(error)
              ? error
              : new TranslationHelperError(
                  'helper_crashed',
                  `Failed to write request to translation helper: ${error instanceof Error ? error.message : String(error)}`,
                  { cause: error },
                );
            this.settlePendingError(entry, wrapped, false);
          }
        },
        (error) => {
          if (entry.settled) return;
          const wrapped = isTranslationHelperError(error)
            ? error
            : new TranslationHelperError(
                'helper_spawn_failed',
                `Failed to start translation helper: ${error instanceof Error ? error.message : String(error)}`,
                { cause: error },
              );
          this.settlePendingError(entry, wrapped, false);
        },
      );
    });
  }

  private ensureStarted(): Promise<void> {
    if (this.disposed) {
      return Promise.reject(
        new TranslationHelperError(
          'helper_disposed',
          'Translation helper client has been disposed',
        ),
      );
    }

    if (this.ready && this.transport) {
      return Promise.resolve();
    }

    if (this.startPromise) {
      return this.startPromise;
    }

    // Check rapid-crash circuit breaker
    if (this.maxConsecutiveCrashes > 0 && this.consecutiveCrashes >= this.maxConsecutiveCrashes) {
      const elapsed = this.now() - this.lastCrashAt;
      if (elapsed < this.crashThrottleWindowMs) {
        return Promise.reject(
          new TranslationHelperError(
            'helper_restart_throttled',
            `Translation helper crashed ${this.consecutiveCrashes} times consecutively; retry after ${this.crashThrottleWindowMs - elapsed}ms`,
          ),
        );
      }
      this.consecutiveCrashes = 0;
    }

    this.closingGracefully = false;
    this.stderrTail = '';

    let createdTransport: TranslationHelperTransport;
    try {
      createdTransport = this.options.transportFactory
        ? this.options.transportFactory()
        : createProcessTransport({
            helperBinaryPath: this.options.helperBinaryPath,
            resourcesPath: this.options.resourcesPath,
            env: this.options.env,
            fileExists: this.options.fileExists,
            spawnProcess: this.options.spawnProcess,
          });
    } catch (error) {
      const wrapped = isTranslationHelperError(error)
        ? error
        : new TranslationHelperError(
            'helper_spawn_failed',
            `Failed to create translation helper transport: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          );
      return Promise.reject(wrapped);
    }

    this.transport = createdTransport;
    this.ready = false;

    const unsubs: Array<() => void> = [];
    unsubs.push(
      createdTransport.onLine((line) => {
        if (this.transport !== createdTransport) return;
        this.handleTransportLine(line);
      }),
    );
    if (createdTransport.onStderr) {
      unsubs.push(
        createdTransport.onStderr((chunk) => {
          if (this.transport !== createdTransport) return;
          if (this.stderrTail.length < MAX_STDERR_CAPTURE_BYTES) {
            this.stderrTail += chunk.slice(0, MAX_STDERR_CAPTURE_BYTES - this.stderrTail.length);
          }
          this.options.onDiagnostic?.(`[stderr] ${chunk.trim()}`);
        }),
      );
    }
    unsubs.push(
      createdTransport.onError((error) => {
        if (this.transport !== createdTransport) return;
        this.handleTransportFailure(
          new TranslationHelperError(
            this.ready ? 'helper_crashed' : 'helper_spawn_failed',
            `Translation helper transport error: ${error.message}`,
            { cause: error, details: this.stderrTail.trim() || undefined },
          ),
        );
      }),
    );
    unsubs.push(
      createdTransport.onExit((code, signal) => {
        if (this.transport !== createdTransport) return;
        if (this.closingGracefully || this.disposed) {
          this.detachTransport();
          return;
        }
        const detail = this.stderrTail.trim();
        const reason =
          signal !== null
            ? `terminated by signal ${signal}`
            : `exited unexpectedly with code ${code ?? 'unknown'}`;
        this.handleTransportFailure(
          new TranslationHelperError(
            'helper_crashed',
            detail ? `Translation helper ${reason}: ${detail}` : `Translation helper ${reason}`,
            { details: detail || undefined },
          ),
        );
      }),
    );
    this.transportUnsubscribers = unsubs;

    this.startPromise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.transport !== createdTransport || this.ready) return;
        this.handleTransportFailure(
          new TranslationHelperError(
            'helper_timeout',
            `Translation helper did not become ready within ${this.startupTimeoutMs}ms`,
            { details: this.stderrTail.trim() || undefined },
          ),
        );
      }, this.startupTimeoutMs);
      timer.unref?.();

      this.startWaiter = { resolve, reject, timer };
    });

    return this.startPromise;
  }

  private handleTransportLine(line: string): void {
    const parsed = parseTranslationHelperLine(line);
    if (!parsed) {
      this.options.onDiagnostic?.(`Ignored non-protocol helper line: ${line.slice(0, 200)}`);
      return;
    }

    if (parsed.kind === 'ready') {
      this.ready = true;
      this.cachedCapabilities = parsed.capabilities;
      if (this.startWaiter) {
        const waiter = this.startWaiter;
        this.startWaiter = null;
        clearTimeout(waiter.timer);
        waiter.resolve();
      }
      return;
    }

    const entry = this.pending.get(parsed.id);
    if (!entry || entry.settled) {
      // Response for an already-cancelled/timed-out request or internal cancel/shutdown ack
      return;
    }

    this.consecutiveCrashes = 0;

    if (parsed.ok) {
      this.settlePendingSuccess(entry, parsed.result);
    } else {
      this.settlePendingError(
        entry,
        new TranslationHelperError(parsed.error.code, parsed.error.message),
        false,
      );
    }
  }

  private handleTransportFailure(error: TranslationHelperError): void {
    this.consecutiveCrashes += 1;
    this.lastCrashAt = this.now();

    const oldTransport = this.transport;
    this.detachTransport();
    try {
      oldTransport?.close(false);
    } catch {
      // ignore
    }

    if (this.startWaiter) {
      const waiter = this.startWaiter;
      this.startWaiter = null;
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.startPromise = null;

    this.rejectAllPending(error, false);
  }

  private settlePendingSuccess(entry: PendingRequest, result: unknown): void {
    if (entry.settled) return;
    entry.settled = true;
    this.cleanupPending(entry);
    entry.resolve(result);
    this.armIdleTimerIfNeeded();
  }

  private settlePendingError(
    entry: PendingRequest,
    error: TranslationHelperError,
    notifyHelperCancel: boolean,
  ): void {
    if (entry.settled) return;
    entry.settled = true;
    this.cleanupPending(entry);

    if (notifyHelperCancel && entry.sentToHelper) {
      this.sendBestEffortCancel(entry.id);
    }

    entry.reject(error);
    this.armIdleTimerIfNeeded();
  }

  private cleanupPending(entry: PendingRequest): void {
    this.pending.delete(entry.id);
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (entry.abortCleanup) {
      entry.abortCleanup();
      entry.abortCleanup = null;
    }
  }

  private rejectAllPending(error: TranslationHelperError, notifyHelperCancel: boolean): void {
    for (const entry of [...this.pending.values()]) {
      this.settlePendingError(entry, error, notifyHelperCancel);
    }
  }

  private sendBestEffortCancel(targetId: string): void {
    if (!this.transport || !this.ready || this.closingGracefully || this.disposed) {
      return;
    }
    try {
      const cancelId = this.allocateRequestId('cancel');
      this.transport.writeLine(
        JSON.stringify({ id: cancelId, cmd: 'cancel', targetId }),
      );
    } catch {
      // Best-effort cancellation; ignore write failures on dying helper
    }
  }

  private armIdleTimerIfNeeded(): void {
    if (this.idleTimeoutMs <= 0 || this.disposed || !this.transport || this.pending.size > 0) {
      return;
    }
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.pending.size === 0 && this.transport && !this.disposed) {
        this.shutdownTransport(true);
      }
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private shutdownTransport(graceful: boolean): void {
    this.clearIdleTimer();
    const activeTransport = this.transport;
    if (!activeTransport) {
      return;
    }

    this.closingGracefully = true;

    if (graceful && this.ready) {
      try {
        const shutdownId = this.allocateRequestId('shutdown');
        activeTransport.writeLine(JSON.stringify({ id: shutdownId, cmd: 'shutdown' }));
      } catch {
        // Ignore write errors during shutdown
      }
    }

    if (this.startWaiter) {
      const waiter = this.startWaiter;
      this.startWaiter = null;
      clearTimeout(waiter.timer);
      waiter.reject(
        new TranslationHelperError(
          this.disposed ? 'helper_disposed' : 'cancelled',
          'Translation helper shut down before ready',
        ),
      );
    }

    this.detachTransport();

    try {
      activeTransport.close(graceful);
    } catch {
      // ignore
    }
  }

  private detachTransport(): void {
    for (const unsub of this.transportUnsubscribers) {
      try {
        unsub();
      } catch {
        // ignore
      }
    }
    this.transportUnsubscribers = [];
    this.transport = null;
    this.ready = false;
    this.startPromise = null;
  }
}

export function createTranslationHelperClient(
  options: TranslationHelperClientOptions = {},
): TranslationHelperClient {
  return new TranslationHelperClient(options);
}

// ---------------------------------------------------------------------------
// Standalone `--self-test` Runner
// ---------------------------------------------------------------------------

export interface RunTranslationHelperSelfTestOptions extends ResolveTranslationHelperOptions {
  readonly timeoutMs?: number;
  readonly spawnProcess?: TranslationHelperSpawnFn;
}

/**
 * Executes `tilde-translate-helper --self-test` and validates its JSON ready
 * banner without starting AppKit UI or popping any windows.
 */
export async function runTranslationHelperSelfTest(
  options: RunTranslationHelperSelfTestOptions = {},
): Promise<TranslationHelperSelfTestResult> {
  const binaryPath = resolveTranslationHelperBinaryPath(options);
  if (!binaryPath) {
    return {
      ok: false,
      binaryPath: null,
      error: 'tilde-translate-helper binary not found',
    };
  }

  const spawner: TranslationHelperSpawnFn =
    options.spawnProcess ??
    ((command, args, spawnOpts) => spawn(command, [...args], spawnOpts) as ChildProcess);
  const timeoutMs = Math.max(100, options.timeoutMs ?? 5_000);

  return await new Promise<TranslationHelperSelfTestResult>((resolve) => {
    let settled = false;
    let stdoutBuf = '';
    let stderrBuf = '';

    const finish = (result: TranslationHelperSelfTestResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    let proc: TranslationHelperChildProcess;
    try {
      proc = spawner(binaryPath, ['--self-test'], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({
        ok: false,
        binaryPath,
        error: `Failed to spawn helper: ${error instanceof Error ? error.message : String(error)}`,
      });
      return;
    }

    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      finish({
        ok: false,
        binaryPath,
        error: `tilde-translate-helper --self-test timed out after ${timeoutMs}ms`,
      });
    }, timeoutMs);
    timer.unref?.();

    proc.stdout?.on('data', (chunk: Buffer | string) => {
      stdoutBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    });

    proc.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderrBuf.length < MAX_STDERR_CAPTURE_BYTES) {
        stderrBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      }
    });

    proc.on('error', (error: Error) => {
      finish({
        ok: false,
        binaryPath,
        error: `Helper spawn error: ${error.message}`,
      });
    });

    proc.on('exit', (code, signal) => {
      if (code !== 0) {
        finish({
          ok: false,
          binaryPath,
          error:
            stderrBuf.trim() ||
            `tilde-translate-helper --self-test exited with code=${code} signal=${signal}`,
        });
        return;
      }

      const firstLine = stdoutBuf
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.length > 0);
      if (!firstLine) {
        finish({
          ok: false,
          binaryPath,
          error: 'tilde-translate-helper --self-test produced empty stdout',
        });
        return;
      }

      const parsed = parseTranslationHelperLine(firstLine);
      if (!parsed || parsed.kind !== 'ready' || !parsed.selfTest) {
        finish({
          ok: false,
          binaryPath,
          error: `Unexpected --self-test output: ${firstLine}`,
        });
        return;
      }

      finish({
        ok: true,
        binaryPath,
        protocolVersion: parsed.protocolVersion,
        capabilities: parsed.capabilities,
        detectedLanguage: parsed.detectedLanguage,
      });
    });
  });
}
