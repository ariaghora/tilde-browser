/**
 * Chrome extension loader, registry, and persistence manager for Tilde.
 *
 * Leverages castLabs Electron 45's `session.extensions` API
 * (`session.defaultSession.extensions.loadExtension(dirPath, { allowFileAccess: true })`)
 * so extensions run in the same persistent browsing session as web panes and
 * Widevine CDM without interfering with sandboxed shell/preload views (which
 * live in the isolated `SHELL_SESSION_PARTITION`).
 *
 * Persists registered extension paths, enabled/disabled state, and pinned state
 * atomically in `<userData>/extensions.json` (respecting `TILDE_DATA_DIR`), and
 * extracts `.crx` packages into `<userData>/extensions/<id>/`.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  ExtensionLoadResult,
  ExtensionSnapshot,
  ExtensionSource,
} from '../../shared/contract';
import {
  readJsonFileSync,
  resolveDataDir,
  writeJsonAtomicSync,
  type DataDirOptions,
} from '../storage/atomic-fs';
import { extractCrxFile, isCrxBuffer } from './crx';
import { parseExtensionManifest, type ParsedExtensionManifest } from './manifest';

/**
 * Isolated non-browsing Electron session partition used by Tilde's sandboxed
 * shell/chrome/overlay views so browsing extensions loaded with
 * `allowFileAccess: true` on `session.defaultSession` cannot inject content
 * scripts into or interfere with shell views.
 */
export const SHELL_SESSION_PARTITION = 'tilde-shell';

export const EXTENSIONS_REGISTRY_FILENAME = 'extensions.json';
export const EXTRACTED_EXTENSIONS_DIRNAME = 'extensions';
export const EXTENSIONS_SCHEMA_VERSION = 1;

export interface ElectronExtensionLike {
  id: string;
  dynamicId?: string;
  name: string;
  version: string;
  path: string;
  url?: string;
  manifest?: unknown;
}

export interface SessionExtensionsLike {
  loadExtension(
    extensionPath: string,
    options?: { allowFileAccess: boolean },
  ): Promise<ElectronExtensionLike>;
  removeExtension(extensionId: string): void;
  getAllExtensions(): ElectronExtensionLike[];
  getExtension?(extensionId: string): ElectronExtensionLike | null;
  on?(
    event: 'extension-loaded' | 'extension-ready' | 'extension-unloaded',
    listener: (...args: unknown[]) => void,
  ): unknown;
  off?(
    event: 'extension-loaded' | 'extension-ready' | 'extension-unloaded',
    listener: (...args: unknown[]) => void,
  ): unknown;
  removeListener?(
    event: 'extension-loaded' | 'extension-ready' | 'extension-unloaded',
    listener: (...args: unknown[]) => void,
  ): unknown;
}

export interface ExtensionSessionLike {
  extensions?: SessionExtensionsLike;
}

export interface ExtensionDialogOptions {
  title?: string;
  buttonLabel?: string;
  properties?: Array<
    | 'openFile'
    | 'openDirectory'
    | 'multiSelections'
    | 'showHiddenFiles'
    | 'createDirectory'
    | 'dontAddToRecent'
  >;
  filters?: Array<{ name: string; extensions: string[] }>;
}

export interface ExtensionDialogLike {
  showOpenDialog(
    browserWindowOrOptions: unknown,
    maybeOptions?: ExtensionDialogOptions,
  ): Promise<{ canceled: boolean; filePaths: string[] }>;
}

export interface PersistedExtensionRecord {
  id: string;
  path: string;
  enabled: boolean;
  pinned: boolean;
  source: ExtensionSource;
  addedAt: number;
  name?: string;
  version?: string;
  description?: string;
}

export interface PersistedExtensionsFile {
  version: number;
  extensions: PersistedExtensionRecord[];
}

export interface ExtensionManagerOptions extends DataDirOptions {
  /** Browsing session whose `.extensions` API loads extensions (`session.defaultSession` in Electron). */
  session?: ExtensionSessionLike | null;
  /** Native dialog module (`electron.dialog` in Electron). */
  dialog?: ExtensionDialogLike | null;
  /** Optional parent BaseWindow getter for native open dialog sheets. */
  getParentWindow?: () => unknown;
  /** Optional change listener invoked whenever the extension list updates. */
  onChange?: (extensions: ExtensionSnapshot[]) => void;
  /** Clock provider for deterministic testing. */
  now?: () => number;
  log?: (message: string) => void;
}

export interface LoadExtensionOptions {
  enabled?: boolean;
  pinned?: boolean;
}

interface ExtensionEntry {
  id: string;
  path: string;
  enabled: boolean;
  pinned: boolean;
  source: ExtensionSource;
  addedAt: number;
  loaded: boolean;
  name: string;
  version: string;
  description: string;
  manifestVersion?: number;
  iconDataUrl?: string;
  defaultPopup?: string;
  actionTitle?: string;
  optionsPage?: string;
  url?: string;
  error?: string;
}

function defaultLog(message: string): void {
  console.log(`[tilde:extensions] ${message}`);
}

function loadElectronDefaults(): {
  session: ExtensionSessionLike | null;
  dialog: ExtensionDialogLike | null;
} {
  if (!process.versions?.electron) {
    return { session: null, dialog: null };
  }
  try {
    // Lazy require keeps this module runnable in plain Node.js unit tests.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require('electron') as {
      session?: { defaultSession?: ExtensionSessionLike };
      dialog?: ExtensionDialogLike;
    };
    return {
      session: electron.session?.defaultSession ?? null,
      dialog: electron.dialog ?? null,
    };
  } catch {
    return { session: null, dialog: null };
  }
}

function canonicalizePath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function normalizeExtensionBaseUrl(id: string, url?: string): string {
  const trimmed = url?.trim();
  if (trimmed) {
    return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
  }
  return `chrome-extension://${id}/`;
}

function resolveExtensionPageUrl(baseUrl: string, relativePage?: string): string | undefined {
  if (!relativePage) return undefined;
  try {
    return new URL(relativePage.replace(/^\/+/, ''), baseUrl).toString();
  } catch {
    return `${baseUrl}${relativePage.replace(/^\/+/, '')}`;
  }
}

function looksLikeCrxFile(filePath: string): boolean {
  if (path.extname(filePath).toLowerCase() === '.crx') return true;
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const head = Buffer.alloc(12);
    const read = fs.readSync(fd, head, 0, 12, 0);
    return read >= 12 && isCrxBuffer(head);
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function isPersistedRecord(value: unknown): value is PersistedExtensionRecord {
  if (!value || typeof value !== 'object') return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.id === 'string' &&
    r.id.trim().length > 0 &&
    typeof r.path === 'string' &&
    r.path.trim().length > 0 &&
    typeof r.enabled === 'boolean'
  );
}

export class ExtensionManager {
  private readonly dataDir: string;
  private readonly registryPath: string;
  private readonly extractedRootDir: string;
  private readonly explicitSession: ExtensionSessionLike | null | undefined;
  private readonly explicitDialog: ExtensionDialogLike | null | undefined;
  private readonly getParentWindow?: () => unknown;
  private readonly now: () => number;
  private readonly log: (message: string) => void;

  private readonly entries = new Map<string, ExtensionEntry>();
  private readonly listeners = new Set<(extensions: ExtensionSnapshot[]) => void>();
  private runtimeSession: ExtensionSessionLike | null = null;
  private sessionHooksBound = false;
  private initialized = false;
  private disposed = false;

  private readonly handleSessionExtensionLoaded = (
    _event: unknown,
    ext?: unknown,
  ): void => {
    if (!ext || typeof ext !== 'object') return;
    const runtimeExt = ext as Partial<ElectronExtensionLike>;
    const extId = typeof runtimeExt.id === 'string' ? runtimeExt.id : '';
    const extPath = typeof runtimeExt.path === 'string' ? canonicalizePath(runtimeExt.path) : '';
    const entry =
      (extId ? this.entries.get(extId) : undefined) ??
      (extPath ? this.findEntryByPath(extPath) : undefined);
    if (!entry) return;
    entry.loaded = true;
    entry.error = undefined;
    if (runtimeExt.url) entry.url = normalizeExtensionBaseUrl(entry.id, runtimeExt.url);
    this.emitChange();
  };

  private readonly handleSessionExtensionUnloaded = (
    _event: unknown,
    ext?: unknown,
  ): void => {
    if (!ext || typeof ext !== 'object') return;
    const runtimeExt = ext as Partial<ElectronExtensionLike>;
    const extId = typeof runtimeExt.id === 'string' ? runtimeExt.id : '';
    const entry = extId ? this.entries.get(extId) : undefined;
    if (!entry || !entry.loaded) return;
    entry.loaded = false;
    entry.url = undefined;
    this.emitChange();
  };

  constructor(options: ExtensionManagerOptions = {}) {
    this.dataDir = resolveDataDir(options);
    this.registryPath = path.join(this.dataDir, EXTENSIONS_REGISTRY_FILENAME);
    this.extractedRootDir = path.join(this.dataDir, EXTRACTED_EXTENSIONS_DIRNAME);
    this.explicitSession = options.session;
    this.explicitDialog = options.dialog;
    this.getParentWindow = options.getParentWindow;
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? defaultLog;

    if (options.onChange) {
      this.listeners.add(options.onChange);
    }
  }

  getDataDir(): string {
    return this.dataDir;
  }

  getRegistryPath(): string {
    return this.registryPath;
  }

  getExtractedRootDir(): string {
    return this.extractedRootDir;
  }

  subscribe(listener: (extensions: ExtensionSnapshot[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Loads persisted records from `userData/extensions.json` and auto-loads all
   * enabled extensions into the browsing session via `session.extensions.loadExtension`.
   * Must be called after `app.whenReady()` (and after `initDrm()` in Electron).
   */
  async initialize(): Promise<ExtensionSnapshot[]> {
    if (this.initialized) {
      return this.listExtensions();
    }
    this.initialized = true;
    this.bindSessionHooks();

    const persisted = this.readPersistedRecords();
    let registryDirty = false;

    for (const record of persisted) {
      const normalizedPath = canonicalizePath(record.path);
      const entry = this.buildEntryFromPersisted(record, normalizedPath);
      this.entries.set(entry.id, entry);

      if (!entry.enabled) {
        continue;
      }

      if (entry.error) {
        this.log(`skipping auto-load for ${entry.id} (${entry.path}): ${entry.error}`);
        continue;
      }

      try {
        const previousId = entry.id;
        await this.loadIntoSession(entry);
        if (entry.id !== previousId) {
          this.entries.delete(previousId);
          this.entries.set(entry.id, entry);
          registryDirty = true;
        }
      } catch (error) {
        entry.loaded = false;
        entry.url = undefined;
        entry.error = error instanceof Error ? error.message : String(error);
        this.log(`failed auto-loading extension ${entry.id} (${entry.path}): ${entry.error}`);
      }
    }

    if (registryDirty) {
      this.persistRegistry();
    }

    const snapshots = this.listExtensions();
    this.emitChange();
    return snapshots;
  }

  /** Returns cloned snapshots of all registered extensions in stable installation order. */
  listExtensions(): ExtensionSnapshot[] {
    return Array.from(this.entries.values())
      .sort((a, b) => a.addedAt - b.addedAt || a.name.localeCompare(b.name))
      .map((entry) => this.toSnapshot(entry));
  }

  getExtension(extensionId: string): ExtensionSnapshot | null {
    const entry = this.entries.get(extensionId);
    return entry ? this.toSnapshot(entry) : null;
  }

  /**
   * Registers and loads an unpacked extension directory, a `manifest.json` path,
   * or a packed `.crx` file (extracted into `<userData>/extensions/<id>/`).
   */
  async loadExtension(
    inputPath: string,
    options: LoadExtensionOptions = {},
  ): Promise<ExtensionSnapshot> {
    const trimmed = inputPath.trim();
    if (!trimmed) {
      throw new Error('Extension path is required');
    }

    this.bindSessionHooks();

    const resolvedInput = path.resolve(trimmed);
    if (!fs.existsSync(resolvedInput)) {
      throw new Error(`Extension path does not exist: ${resolvedInput}`);
    }

    const stat = fs.statSync(resolvedInput);
    let dirPath: string;
    let source: ExtensionSource = 'unpacked';

    if (stat.isDirectory()) {
      dirPath = canonicalizePath(resolvedInput);
      source = 'unpacked';
    } else if (stat.isFile() && path.basename(resolvedInput).toLowerCase() === 'manifest.json') {
      dirPath = canonicalizePath(path.dirname(resolvedInput));
      source = 'unpacked';
    } else if (stat.isFile() && looksLikeCrxFile(resolvedInput)) {
      const extracted = extractCrxFile(resolvedInput, this.extractedRootDir);
      dirPath = canonicalizePath(extracted.extractedDir);
      source = 'crx';
    } else {
      throw new Error(
        `Unsupported extension path "${resolvedInput}": select an unpacked extension folder or a .crx file`,
      );
    }

    const parsed = parseExtensionManifest(dirPath);
    const existing =
      this.findEntryByPath(dirPath) ?? this.entries.get(parsed.derivedId) ?? null;

    if (existing?.loaded) {
      this.unloadFromSession(existing.id);
    }

    const enabled = options.enabled ?? true;
    const pinned = options.pinned ?? existing?.pinned ?? true;
    const addedAt = existing?.addedAt ?? this.now();

    const entry: ExtensionEntry = {
      id: existing?.id ?? parsed.derivedId,
      path: dirPath,
      enabled,
      pinned,
      source,
      addedAt,
      loaded: false,
      ...this.manifestFields(parsed),
    };

    if (existing && existing.id !== entry.id) {
      this.entries.delete(existing.id);
    }

    if (enabled) {
      await this.loadIntoSession(entry);
    }

    // Reconcile if another entry already held the runtime ID Chromium assigned.
    if (existing && existing.id !== entry.id) {
      this.entries.delete(existing.id);
    }
    this.entries.set(entry.id, entry);
    this.persistRegistry();
    this.emitChange();
    return this.toSnapshot(entry);
  }

  /**
   * Opens a native OS picker (`dialog.showOpenDialog`) allowing the user to pick
   * an unpacked extension directory or `.crx` archive, then registers & loads it.
   */
  async pickAndLoadExtension(parentWindow?: unknown): Promise<ExtensionLoadResult> {
    const dialog = this.resolveDialog();
    if (!dialog) {
      return { canceled: false, error: 'Native file dialog is unavailable' };
    }

    const dialogOptions: ExtensionDialogOptions = {
      title: 'Load Chrome Extension',
      buttonLabel: 'Load Extension',
      properties: ['openDirectory', 'openFile'],
      filters: [{ name: 'Chrome Extension (.crx)', extensions: ['crx'] }],
    };

    const owner = parentWindow ?? this.getParentWindow?.();
    const result = owner
      ? await dialog.showOpenDialog(owner, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions);

    if (result.canceled || !Array.isArray(result.filePaths) || result.filePaths.length === 0) {
      return { canceled: true };
    }

    try {
      const extension = await this.loadExtension(result.filePaths[0]);
      return { canceled: false, extension };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log(`failed loading picked extension: ${message}`);
      return { canceled: false, error: message };
    }
  }

  /** Enables, disables, or toggles an extension by ID and persists the change. */
  async toggleEnabled(
    extensionId: string,
    enabled?: boolean,
  ): Promise<ExtensionSnapshot | null> {
    const entry = this.entries.get(extensionId);
    if (!entry) return null;

    const targetEnabled = typeof enabled === 'boolean' ? enabled : !entry.enabled;
    if (targetEnabled === entry.enabled && (targetEnabled ? entry.loaded : !entry.loaded)) {
      return this.toSnapshot(entry);
    }

    if (targetEnabled) {
      this.bindSessionHooks();
      const parsed = parseExtensionManifest(entry.path);
      Object.assign(entry, this.manifestFields(parsed));
      entry.enabled = true;
      entry.error = undefined;

      const previousId = entry.id;
      try {
        await this.loadIntoSession(entry);
        if (entry.id !== previousId) {
          this.entries.delete(previousId);
          this.entries.set(entry.id, entry);
        }
      } catch (error) {
        entry.loaded = false;
        entry.url = undefined;
        entry.error = error instanceof Error ? error.message : String(error);
        this.persistRegistry();
        this.emitChange();
        throw error;
      }
    } else {
      if (entry.loaded) {
        this.unloadFromSession(entry.id);
      }
      entry.enabled = false;
      entry.loaded = false;
      entry.url = undefined;
      entry.error = undefined;
    }

    this.persistRegistry();
    this.emitChange();
    return this.toSnapshot(entry);
  }

  /** Pins, unpins, or toggles an extension's toolbar pin state and persists the change. */
  togglePinned(extensionId: string, pinned?: boolean): ExtensionSnapshot | null {
    const entry = this.entries.get(extensionId);
    if (!entry) return null;

    const targetPinned = typeof pinned === 'boolean' ? pinned : !entry.pinned;
    if (targetPinned !== entry.pinned) {
      entry.pinned = targetPinned;
      this.persistRegistry();
      this.emitChange();
    }
    return this.toSnapshot(entry);
  }

  /** Reloads an extension's manifest and (when enabled) its Chromium runtime instance. */
  async reloadExtension(extensionId: string): Promise<ExtensionSnapshot | null> {
    const entry = this.entries.get(extensionId);
    if (!entry) return null;

    if (entry.loaded) {
      this.unloadFromSession(entry.id);
      entry.loaded = false;
      entry.url = undefined;
    }

    const parsed = parseExtensionManifest(entry.path);
    Object.assign(entry, this.manifestFields(parsed));
    entry.error = undefined;

    if (entry.enabled) {
      const previousId = entry.id;
      try {
        await this.loadIntoSession(entry);
        if (entry.id !== previousId) {
          this.entries.delete(previousId);
          this.entries.set(entry.id, entry);
        }
      } catch (error) {
        entry.loaded = false;
        entry.url = undefined;
        entry.error = error instanceof Error ? error.message : String(error);
        this.persistRegistry();
        this.emitChange();
        throw error;
      }
    }

    this.persistRegistry();
    this.emitChange();
    return this.toSnapshot(entry);
  }

  /**
   * Unloads and removes an extension from the registry.
   * For `.crx`-extracted extensions stored inside `<userData>/extensions/`,
   * also cleans up the extracted directory (never touches user unpacked folders).
   */
  removeExtension(extensionId: string): boolean {
    const entry = this.entries.get(extensionId);
    if (!entry) return false;

    if (entry.loaded) {
      this.unloadFromSession(entry.id);
    }

    this.entries.delete(extensionId);
    this.persistRegistry();

    if (entry.source === 'crx') {
      this.cleanupExtractedDirectory(entry.path);
    }

    this.emitChange();
    return true;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const extApi = this.runtimeSession?.extensions;
    if (this.sessionHooksBound && extApi) {
      if (typeof extApi.off === 'function') {
        extApi.off('extension-loaded', this.handleSessionExtensionLoaded);
        extApi.off('extension-unloaded', this.handleSessionExtensionUnloaded);
      } else if (typeof extApi.removeListener === 'function') {
        extApi.removeListener('extension-loaded', this.handleSessionExtensionLoaded);
        extApi.removeListener('extension-unloaded', this.handleSessionExtensionUnloaded);
      }
    }
    this.sessionHooksBound = false;
    this.listeners.clear();
  }

  // ---------------------------------------------------------------- internals

  private resolveSession(): ExtensionSessionLike | null {
    if (this.explicitSession !== undefined) {
      this.runtimeSession = this.explicitSession;
      return this.runtimeSession;
    }
    if (!this.runtimeSession) {
      this.runtimeSession = loadElectronDefaults().session;
    }
    return this.runtimeSession;
  }

  private resolveDialog(): ExtensionDialogLike | null {
    if (this.explicitDialog !== undefined) {
      return this.explicitDialog;
    }
    return loadElectronDefaults().dialog;
  }

  private getSessionExtensionsApi(): SessionExtensionsLike {
    const sess = this.resolveSession();
    const extApi = sess?.extensions;
    if (!extApi || typeof extApi.loadExtension !== 'function') {
      throw new Error('Electron session.extensions API is unavailable');
    }
    return extApi;
  }

  private bindSessionHooks(): void {
    if (this.sessionHooksBound || this.disposed) return;
    const extApi = this.resolveSession()?.extensions;
    if (!extApi || typeof extApi.on !== 'function') return;
    extApi.on('extension-loaded', this.handleSessionExtensionLoaded);
    extApi.on('extension-unloaded', this.handleSessionExtensionUnloaded);
    this.sessionHooksBound = true;
  }

  private async loadIntoSession(entry: ExtensionEntry): Promise<void> {
    const extApi = this.getSessionExtensionsApi();
    const loaded = await extApi.loadExtension(entry.path, { allowFileAccess: true });
    if (loaded.id && typeof loaded.id === 'string') {
      entry.id = loaded.id;
    }
    if (loaded.name && !entry.name) {
      entry.name = loaded.name;
    }
    if (loaded.version && !entry.version) {
      entry.version = loaded.version;
    }
    entry.url = normalizeExtensionBaseUrl(entry.id, loaded.url);
    entry.loaded = true;
    entry.error = undefined;
    this.log(`loaded extension "${entry.name}" (${entry.id}) from ${entry.path}`);
  }

  private unloadFromSession(extensionId: string): void {
    try {
      const extApi = this.resolveSession()?.extensions;
      if (!extApi || typeof extApi.removeExtension !== 'function') return;
      extApi.removeExtension(extensionId);
    } catch (error) {
      this.log(`failed removing extension ${extensionId} from session: ${String(error)}`);
    }
  }

  private findEntryByPath(normalizedPath: string): ExtensionEntry | undefined {
    for (const entry of this.entries.values()) {
      if (canonicalizePath(entry.path) === normalizedPath) {
        return entry;
      }
    }
    return undefined;
  }

  private manifestFields(
    parsed: ParsedExtensionManifest,
  ): Pick<
    ExtensionEntry,
    | 'name'
    | 'version'
    | 'description'
    | 'manifestVersion'
    | 'iconDataUrl'
    | 'defaultPopup'
    | 'actionTitle'
    | 'optionsPage'
  > {
    return {
      name: parsed.name,
      version: parsed.version,
      description: parsed.description,
      manifestVersion: parsed.manifestVersion,
      iconDataUrl: parsed.iconDataUrl,
      defaultPopup: parsed.defaultPopup,
      actionTitle: parsed.actionTitle,
      optionsPage: parsed.optionsPage,
    };
  }

  private buildEntryFromPersisted(
    record: PersistedExtensionRecord,
    normalizedPath: string,
  ): ExtensionEntry {
    try {
      const parsed = parseExtensionManifest(normalizedPath);
      return {
        id: record.id,
        path: normalizedPath,
        enabled: record.enabled,
        pinned: Boolean(record.pinned),
        source: record.source === 'crx' ? 'crx' : 'unpacked',
        addedAt:
          typeof record.addedAt === 'number' && Number.isFinite(record.addedAt)
            ? record.addedAt
            : this.now(),
        loaded: false,
        ...this.manifestFields(parsed),
      };
    } catch (error) {
      return {
        id: record.id,
        path: normalizedPath,
        enabled: record.enabled,
        pinned: Boolean(record.pinned),
        source: record.source === 'crx' ? 'crx' : 'unpacked',
        addedAt:
          typeof record.addedAt === 'number' && Number.isFinite(record.addedAt)
            ? record.addedAt
            : this.now(),
        loaded: false,
        name: record.name || path.basename(normalizedPath) || record.id,
        version: record.version || '0.0.0',
        description: record.description || '',
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private readPersistedRecords(): PersistedExtensionRecord[] {
    const res = readJsonFileSync<unknown>(this.registryPath, {
      quarantineCorrupt: true,
      log: this.log,
    });
    if (!res.ok) return [];

    const data = res.data;
    if (!data || typeof data !== 'object') return [];
    const file = data as Partial<PersistedExtensionsFile>;
    if (!Array.isArray(file.extensions)) return [];

    const seenIds = new Set<string>();
    const valid: PersistedExtensionRecord[] = [];
    for (const item of file.extensions) {
      if (!isPersistedRecord(item)) continue;
      if (seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      valid.push({
        id: item.id,
        path: item.path,
        enabled: item.enabled,
        pinned: Boolean(item.pinned),
        source: item.source === 'crx' ? 'crx' : 'unpacked',
        addedAt:
          typeof item.addedAt === 'number' && Number.isFinite(item.addedAt)
            ? item.addedAt
            : this.now(),
        ...(typeof item.name === 'string' ? { name: item.name } : {}),
        ...(typeof item.version === 'string' ? { version: item.version } : {}),
        ...(typeof item.description === 'string' ? { description: item.description } : {}),
      });
    }
    return valid;
  }

  private persistRegistry(): void {
    const payload: PersistedExtensionsFile = {
      version: EXTENSIONS_SCHEMA_VERSION,
      extensions: Array.from(this.entries.values())
        .sort((a, b) => a.addedAt - b.addedAt || a.id.localeCompare(b.id))
        .map((entry) => ({
          id: entry.id,
          path: entry.path,
          enabled: entry.enabled,
          pinned: entry.pinned,
          source: entry.source,
          addedAt: entry.addedAt,
          name: entry.name,
          version: entry.version,
          description: entry.description,
        })),
    };
    try {
      writeJsonAtomicSync(this.registryPath, payload);
    } catch (error) {
      this.log(`failed persisting ${this.registryPath}: ${String(error)}`);
    }
  }

  private cleanupExtractedDirectory(extPath: string): void {
    const resolvedRoot = canonicalizePath(this.extractedRootDir);
    const resolvedExt = canonicalizePath(extPath);
    const rel = path.relative(resolvedRoot, resolvedExt);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return;
    }
    try {
      fs.rmSync(resolvedExt, { recursive: true, force: true });
    } catch (error) {
      this.log(`failed cleaning up extracted CRX directory ${resolvedExt}: ${String(error)}`);
    }
  }

  private toSnapshot(entry: ExtensionEntry): ExtensionSnapshot {
    const baseUrl = normalizeExtensionBaseUrl(entry.id, entry.url);
    return {
      id: entry.id,
      name: entry.name,
      version: entry.version,
      description: entry.description,
      ...(entry.manifestVersion !== undefined ? { manifestVersion: entry.manifestVersion } : {}),
      ...(entry.iconDataUrl
        ? { iconDataUrl: entry.iconDataUrl, iconUrl: entry.iconDataUrl }
        : {}),
      ...(entry.defaultPopup
        ? {
            defaultPopup: entry.defaultPopup,
            popupUrl: resolveExtensionPageUrl(baseUrl, entry.defaultPopup),
            hasPopup: true,
          }
        : { hasPopup: false }),
      ...(entry.actionTitle ? { actionTitle: entry.actionTitle } : {}),
      ...(entry.optionsPage
        ? {
            optionsPage: entry.optionsPage,
            optionsUrl: resolveExtensionPageUrl(baseUrl, entry.optionsPage),
            hasOptionsPage: true,
          }
        : { hasOptionsPage: false }),
      enabled: entry.enabled,
      pinned: entry.pinned,
      loaded: entry.loaded,
      path: entry.path,
      source: entry.source,
      ...(entry.loaded ? { url: baseUrl } : {}),
      ...(entry.error ? { error: entry.error } : {}),
    };
  }

  private emitChange(): void {
    if (this.disposed || this.listeners.size === 0) return;
    const snapshots = this.listExtensions();
    for (const listener of this.listeners) {
      try {
        listener(snapshots);
      } catch (error) {
        this.log(`extension change listener threw: ${String(error)}`);
      }
    }
  }
}

export function createExtensionManager(options: ExtensionManagerOptions = {}): ExtensionManager {
  return new ExtensionManager(options);
}
