/**
 * Zero-dependency atomic JSON file I/O and userData path resolution for Tilde.
 *
 * Uses sibling temp-file + fsync + atomic rename so a crash or power loss mid-write
 * can never leave a half-written JSON file on disk. Works identically inside Electron
 * main and in pure Node.js unit tests (Electron is resolved lazily and never imported
 * at module evaluation time).
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export const TILDE_DATA_DIR_ENV = 'TILDE_DATA_DIR';

export interface BeforeQuitHost {
  on(event: 'before-quit', listener: () => void): unknown;
  off?(event: 'before-quit', listener: () => void): unknown;
  removeListener?(event: 'before-quit', listener: () => void): unknown;
}

export interface ElectronAppLike extends BeforeQuitHost {
  getPath(name: string): string;
}

export interface DataDirOptions {
  /** Explicit override directory (highest precedence). */
  dataDir?: string;
  /** Environment map checked for `TILDE_DATA_DIR` (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Custom fallback resolver (used in tests or non-Electron hosts). */
  getUserDataPath?: () => string;
}

export interface WriteJsonOptions {
  /** Pretty-print with 2-space indentation (default: true). */
  pretty?: boolean;
}

export interface ReadJsonOptions {
  /** Move corrupt/unparseable files aside to `*.corrupt.<ts>` so future saves recover cleanly. */
  quarantineCorrupt?: boolean;
  /** Optional logger for diagnostics. */
  log?: (message: string) => void;
}

export type ReadJsonResult<T> =
  | { ok: true; data: T }
  | { ok: false; reason: 'missing' }
  | { ok: false; reason: 'corrupt'; error: unknown; backupPath?: string }
  | { ok: false; reason: 'io_error'; error: unknown };

/**
 * Lazily returns Electron's `app` module when running inside an Electron process.
 * Returns `null` in plain Node.js (e.g. unit tests) without throwing.
 */
export function getElectronApp(): ElectronAppLike | null {
  if (!process.versions?.electron) {
    return null;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electronMod = require('electron') as { app?: Partial<ElectronAppLike> } | string;
    if (
      electronMod &&
      typeof electronMod === 'object' &&
      electronMod.app &&
      typeof electronMod.app.getPath === 'function' &&
      typeof electronMod.app.on === 'function'
    ) {
      return electronMod.app as ElectronAppLike;
    }
  } catch {
    // Running outside Electron runtime.
  }
  return null;
}

/**
 * Resolves the Tilde data directory with deterministic precedence:
 * 1. Explicit `options.dataDir`
 * 2. `TILDE_DATA_DIR` environment variable
 * 3. `options.getUserDataPath()` callback
 * 4. Electron `app.getPath('userData')`
 */
export function resolveDataDir(options: DataDirOptions = {}): string {
  const explicit = options.dataDir?.trim();
  if (explicit) {
    return path.resolve(explicit);
  }

  const env = options.env ?? process.env;
  const fromEnv = env[TILDE_DATA_DIR_ENV]?.trim();
  if (fromEnv) {
    return path.resolve(fromEnv);
  }

  const fromCallback = options.getUserDataPath?.()?.trim();
  if (fromCallback) {
    return path.resolve(fromCallback);
  }

  const electronApp = getElectronApp();
  if (electronApp) {
    const userData = electronApp.getPath('userData')?.trim();
    if (userData) {
      return path.resolve(userData);
    }
  }

  throw new Error(
    `Unable to resolve Tilde data directory: pass dataDir, set ${TILDE_DATA_DIR_ENV}, or run inside Electron.`,
  );
}

/**
 * Atomically writes UTF-8 text to `filePath` via a sibling temp file, fsync, and rename.
 * Cleans up the temp file if any step fails.
 */
export function writeFileAtomicSync(filePath: string, data: string): void {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  fs.mkdirSync(dir, { recursive: true });

  const suffix = `${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}`;
  const tmpPath = path.join(dir, `.${base}.${suffix}.tmp`);

  let fd: number | null = null;
  let renamed = false;
  try {
    fd = fs.openSync(tmpPath, 'wx', 0o600);
    fs.writeFileSync(fd, data, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, filePath);
    renamed = true;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort close on failure path.
      }
    }
    if (!renamed) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Ignore if temp file was never created or already removed.
      }
    }
  }
}

/**
 * Serializes `value` as JSON and writes it atomically to `filePath`.
 */
export function writeJsonAtomicSync(
  filePath: string,
  value: unknown,
  options: WriteJsonOptions = {},
): void {
  const pretty = options.pretty ?? true;
  const serialized = pretty ? `${JSON.stringify(value, null, 2)}\n` : JSON.stringify(value);
  writeFileAtomicSync(filePath, serialized);
}

/**
 * Renames a corrupt file aside to `<filePath>.corrupt.<timestamp>` (best-effort).
 */
export function quarantineCorruptFileSync(
  filePath: string,
  log?: (message: string) => void,
): string | undefined {
  const stamp = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const backupPath = `${filePath}.corrupt.${stamp}`;
  try {
    fs.renameSync(filePath, backupPath);
    log?.(`[tilde:storage] quarantined corrupt file ${filePath} -> ${backupPath}`);
    return backupPath;
  } catch (error) {
    log?.(`[tilde:storage] failed to quarantine corrupt file ${filePath}: ${String(error)}`);
    return undefined;
  }
}

/**
 * Reads and parses a JSON file from disk, distinguishing missing files from
 * corrupt/truncated JSON and other I/O errors.
 */
export function readJsonFileSync<T = unknown>(
  filePath: string,
  options: ReadJsonOptions = {},
): ReadJsonResult<T> {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') {
      return { ok: false, reason: 'missing' };
    }
    options.log?.(`[tilde:storage] failed reading ${filePath}: ${String(error)}`);
    return { ok: false, reason: 'io_error', error };
  }

  try {
    const data = JSON.parse(raw) as T;
    return { ok: true, data };
  } catch (error) {
    options.log?.(`[tilde:storage] corrupt JSON in ${filePath}: ${String(error)}`);
    const backupPath =
      options.quarantineCorrupt !== false
        ? quarantineCorruptFileSync(filePath, options.log)
        : undefined;
    return { ok: false, reason: 'corrupt', error, backupPath };
  }
}

/**
 * Subscribes `listener` to Electron's (or a custom host's) `before-quit` event.
 * Returns an idempotent unsubscribe callback.
 */
export function bindBeforeQuit(
  listener: () => void,
  host?: BeforeQuitHost | null,
): () => void {
  const target = host === undefined ? getElectronApp() : host;
  if (!target || typeof target.on !== 'function') {
    return () => undefined;
  }

  target.on('before-quit', listener);
  let unbound = false;
  return () => {
    if (unbound) return;
    unbound = true;
    if (typeof target.off === 'function') {
      target.off('before-quit', listener);
    } else if (typeof target.removeListener === 'function') {
      target.removeListener('before-quit', listener);
    }
  };
}
