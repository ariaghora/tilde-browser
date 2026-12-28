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
  ExtensionItemSnapshot,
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
import { extractCrxBuffer, extractCrxFile, isCrxBuffer } from './crx';
import { parseExtensionManifest, type ParsedExtensionManifest } from './manifest';
import {
  chromeExtensionBridgeRegistry,
  extractManifestCommands,
  manifestHasServiceWorker,
  type ChromeBridgeExtensionMetadata,
  type ChromeCommandInfo,
} from './chrome-api-bridge';
import { ChromeActionStateStore } from './chrome-action-store';
import { extractManifestPermissionLists, normalizeChromeExtensionId } from './webstore';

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
  webstoreId?: string;
  name?: string;
  version?: string;
  description?: string;
}

export interface PersistedExtensionsFile {
  version: number;
  extensions: PersistedExtensionRecord[];
}

export type WebStoreExtensionStatus = 'installable' | 'enabled' | 'disabled';

export interface ChromeManagementIconInfo {
  size: number;
  url: string;
}

/** Standard Chromium `chrome.management.ExtensionInfo` shape for Chrome Web Store interop. */
export interface ChromeManagementExtensionInfo {
  id: string;
  name: string;
  shortName: string;
  description: string;
  version: string;
  enabled: boolean;
  mayDisable: true;
  isApp: false;
  type: 'extension';
  installType: 'normal';
  permissions: string[];
  hostPermissions: string[];
  icons: ChromeManagementIconInfo[];
}

export type ExtensionLifecycleEventKind =
  | 'installed'
  | 'uninstalled'
  | 'enabled'
  | 'disabled'
  | 'updated';

export interface ExtensionLifecycleEvent {
  kind: ExtensionLifecycleEventKind;
  extensionId: string;
  extension: ExtensionSnapshot;
  managementInfo: ChromeManagementExtensionInfo;
}

export interface ExtensionChangeEvent {
  reason:
    | 'initialized'
    | 'installed'
    | 'uninstalled'
    | 'enabled'
    | 'disabled'
    | 'updated'
    | 'pinned'
    | 'action-state'
    | 'session-sync';
  extensionId?: string;
  extension?: ExtensionSnapshot;
  managementInfo?: ChromeManagementExtensionInfo;
}

export interface ExtensionManagerOptions extends DataDirOptions {
  /** Browsing session whose `.extensions` API loads extensions (`session.defaultSession` in Electron). */
  session?: ExtensionSessionLike | null;
  /** Native dialog module (`electron.dialog` in Electron). */
  dialog?: ExtensionDialogLike | null;
  /** Optional parent BaseWindow getter for native open dialog sheets. */
  getParentWindow?: () => unknown;
  /** Optional externally shared `ChromeActionStateStore` for dynamic `chrome.action` overrides. */
  actionStore?: ChromeActionStateStore;
  /** Optional change listener invoked whenever the extension list updates. */
  onChange?: (extensions: ExtensionSnapshot[], change?: ExtensionChangeEvent) => void;
  /** Optional lifecycle listener for `chrome.management` onInstalled/onUninstalled/onEnabled/onDisabled events. */
  onLifecycleEvent?: (event: ExtensionLifecycleEvent) => void;
  /** Clock provider for deterministic testing. */
  now?: () => number;
  log?: (message: string) => void;
}

export interface LoadExtensionOptions {
  enabled?: boolean;
  pinned?: boolean;
}

export interface InstallFromCrxBufferOptions {
  /** Optional expected 32-char Chrome Web Store ID; rejects mismatched archives. */
  expectedId?: string;
  /** Persisted installation source (defaults to `'webstore'`). */
  source?: ExtensionSource;
  enabled?: boolean;
  pinned?: boolean;
}

export interface InstallFromStagedCrxOptions {
  /** Verified 32-char Chrome Web Store extension ID for this staged directory. */
  extensionId: string;
  /** Persisted installation source (defaults to `'webstore'`). */
  source?: ExtensionSource;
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
  webstoreId?: string;
  loaded: boolean;
  name: string;
  shortName?: string;
  version: string;
  description: string;
  manifestVersion?: number;
  iconDataUrl?: string;
  defaultPopup?: string;
  actionTitle?: string;
  optionsPage?: string;
  permissions?: string[];
  hostPermissions?: string[];
  commands?: ChromeCommandInfo[];
  hasServiceWorker?: boolean;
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

function normalizeExtensionSource(value: unknown): ExtensionSource {
  if (value === 'webstore' || value === 'crx' || value === 'unpacked') {
    return value;
  }
  return 'unpacked';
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
  private readonly listeners = new Set<(extensions: ExtensionSnapshot[], change?: ExtensionChangeEvent) => void>();
  private readonly lifecycleListeners = new Set<(event: ExtensionLifecycleEvent) => void>();
  private runtimeSession: ExtensionSessionLike | null = null;
  private sessionHooksBound = false;
  private detachChromeApiBridge: (() => void) | null = null;
  private readonly actionStore: ChromeActionStateStore;
  private readonly ownsActionStore: boolean;
  private unsubscribeActionStore: (() => void) | null = null;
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
    this.emitChange({
      reason: 'session-sync',
      extensionId: entry.id,
      extension: this.toSnapshot(entry),
    });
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
    this.actionStore.clearExtension(entry.id);
    if (this.runtimeSession) {
      chromeExtensionBridgeRegistry.clearExtensionState(this.runtimeSession, entry.id);
    }
    this.emitChange({
      reason: 'session-sync',
      extensionId: entry.id,
      extension: this.toSnapshot(entry),
    });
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

    this.ownsActionStore = !options.actionStore;
    this.actionStore =
      options.actionStore ??
      new ChromeActionStateStore({
        resolveExtensionDir: (extensionId) => this.findEntryById(extensionId)?.path,
        getExtensionDefaults: (extensionId) => {
          const entry = this.findEntryById(extensionId);
          if (!entry) return null;
          return {
            extensionDir: entry.path,
            actionTitle: entry.actionTitle,
            defaultPopup: entry.defaultPopup,
            iconDataUrl: entry.iconDataUrl,
          };
        },
      });
    this.unsubscribeActionStore = this.actionStore.subscribe((event) => {
      if (this.disposed || !event.extensionId) return;
      const entry = this.findEntryById(event.extensionId);
      if (!entry) return;
      this.emitChange({
        reason: 'action-state',
        extensionId: entry.id,
        extension: this.toSnapshot(entry),
      });
    });

    if (options.onChange) {
      this.listeners.add(options.onChange);
    }
    if (options.onLifecycleEvent) {
      this.lifecycleListeners.add(options.onLifecycleEvent);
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

  /** Returns the per-profile `ChromeActionStateStore` overlaying dynamic `chrome.action` state. */
  getActionStore(): ChromeActionStateStore {
    return this.actionStore;
  }

  subscribe(
    listener: (extensions: ExtensionSnapshot[], change?: ExtensionChangeEvent) => void,
  ): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Subscribes to semantic lifecycle events (`installed`, `uninstalled`, `enabled`, `disabled`, `updated`). */
  subscribeLifecycle(listener: (event: ExtensionLifecycleEvent) => void): () => void {
    this.lifecycleListeners.add(listener);
    return () => {
      this.lifecycleListeners.delete(listener);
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
    this.emitChange({ reason: 'initialized' });
    return snapshots;
  }

  /** Returns cloned snapshots of all registered extensions in stable installation order. */
  listExtensions(tabId?: number): ExtensionSnapshot[] {
    return Array.from(this.entries.values())
      .sort((a, b) => a.addedAt - b.addedAt || a.name.localeCompare(b.name))
      .map((entry) => this.toSnapshot(entry, tabId));
  }

  getExtension(extensionId: string, tabId?: number): ExtensionSnapshot | null {
    return this.getExtensionById(extensionId, tabId);
  }

  /** Looks up an extension snapshot by runtime ID or persisted Chrome Web Store ID. */
  getExtensionById(id: string, tabId?: number): ExtensionSnapshot | null {
    const entry = this.findEntryById(id);
    return entry ? this.toSnapshot(entry, tabId) : null;
  }

  /** Returns bridge-scoped extension metadata (permissions, directory, options URL, commands). */
  getBridgeExtensionMetadata(extensionId: string): ChromeBridgeExtensionMetadata | null {
    const entry = this.findEntryById(extensionId);
    if (!entry) return null;
    const baseUrl = normalizeExtensionBaseUrl(entry.id, entry.url);
    return {
      id: entry.id,
      name: entry.name,
      path: entry.path,
      ...(entry.iconDataUrl ? { iconDataUrl: entry.iconDataUrl } : {}),
      ...(entry.actionTitle ? { actionTitle: entry.actionTitle } : {}),
      ...(entry.defaultPopup ? { defaultPopup: entry.defaultPopup } : {}),
      ...(entry.optionsPage
        ? {
            optionsPage: entry.optionsPage,
            optionsUrl: resolveExtensionPageUrl(baseUrl, entry.optionsPage),
          }
        : {}),
      permissions: entry.permissions ? [...entry.permissions] : [],
      hostPermissions: entry.hostPermissions ? [...entry.hostPermissions] : [],
      commands: entry.commands ? entry.commands.map((cmd) => ({ ...cmd })) : [],
      allowFileAccess: true,
    };
  }

  /** Returns manifest-declared `chrome.commands` for `extensionId` (used by the Chrome extension API bridge). */
  getExtensionCommands(extensionId: string): ChromeCommandInfo[] {
    const entry = this.findEntryById(extensionId);
    if (!entry?.commands || entry.commands.length === 0) return [];
    return entry.commands.map((cmd) => ({ ...cmd }));
  }

  /** Returns Chrome Web Store installation state for a given extension ID. */
  getWebStoreStatus(id: string): WebStoreExtensionStatus {
    const entry = this.findEntryById(id);
    if (!entry) return 'installable';
    return entry.enabled ? 'enabled' : 'disabled';
  }

  /** Converts a Tilde extension snapshot into Chromium's `chrome.management.ExtensionInfo` shape. */
  toChromeManagementInfo(item: ExtensionSnapshot): ChromeManagementExtensionInfo {
    const entry = this.findEntryById(item.id) ?? this.findEntryByPath(canonicalizePath(item.path));
    const iconUrl = item.iconDataUrl ?? item.iconUrl ?? entry?.iconDataUrl;
    const icons: ChromeManagementIconInfo[] = iconUrl
      ? [
          { size: 48, url: iconUrl },
          { size: 128, url: iconUrl },
        ]
      : [];
    return {
      id: item.id,
      name: item.name,
      shortName: entry?.shortName || item.name,
      description: item.description ?? '',
      version: item.version,
      enabled: entry ? entry.enabled : item.enabled,
      mayDisable: true,
      isApp: false,
      type: 'extension',
      installType: 'normal',
      permissions: entry?.permissions ? [...entry.permissions] : [],
      hostPermissions: entry?.hostPermissions ? [...entry.hostPermissions] : [],
      icons,
    };
  }

  /** Returns all registered extensions formatted as `chrome.management.ExtensionInfo`. */
  listChromeManagementInfo(): ChromeManagementExtensionInfo[] {
    return this.listExtensions().map((item) => this.toChromeManagementInfo(item));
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
    const wasExisting = existing !== null;
    const wasEnabled = existing?.enabled ?? false;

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
      ...(existing?.webstoreId ? { webstoreId: existing.webstoreId } : {}),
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
    const snapshot = this.toSnapshot(entry);
    const managementInfo = this.toChromeManagementInfo(snapshot);
    const reason = wasExisting ? 'updated' : 'installed';
    this.emitChange({ reason, extensionId: entry.id, extension: snapshot, managementInfo });
    this.emitLifecycle({ kind: reason, extensionId: entry.id, extension: snapshot, managementInfo });
    if (wasExisting && !wasEnabled && entry.enabled) {
      this.emitLifecycle({ kind: 'enabled', extensionId: entry.id, extension: snapshot, managementInfo });
    }
    return snapshot;
  }

  /**
   * Validates a `.crx` buffer (enforcing `options.expectedId` when provided), extracts it
   * atomically into `<profileDataDir>/extensions/<id>/`, persists metadata (`source: 'webstore'`
   * by default), loads it into the profile's Electron `Session`, and notifies subscribers.
   */
  async installFromCrxBuffer(
    buffer: Buffer,
    options: InstallFromCrxBufferOptions = {},
  ): Promise<ExtensionItemSnapshot> {
    if (!Buffer.isBuffer(buffer) || buffer.byteLength === 0) {
      throw new Error('CRX buffer must be a non-empty Buffer');
    }

    this.bindSessionHooks();

    const normalizedExpectedId =
      options.expectedId !== undefined ? normalizeChromeExtensionId(options.expectedId) : null;
    if (options.expectedId !== undefined && !normalizedExpectedId) {
      throw new Error(`Invalid expected Chrome extension ID: "${options.expectedId}"`);
    }

    const extracted = extractCrxBuffer(buffer, this.extractedRootDir, {
      ...(normalizedExpectedId ? { expectedId: normalizedExpectedId } : {}),
    });
    const dirPath = canonicalizePath(extracted.extractedDir);
    const source = normalizeExtensionSource(options.source ?? 'webstore');
    const webstoreId = normalizedExpectedId ?? (source === 'webstore' ? extracted.extensionId : undefined);

    return this.registerAndLoadExtractedDir(dirPath, {
      extractedId: extracted.extensionId,
      webstoreId,
      source,
      enabled: options.enabled,
      pinned: options.pinned,
    });
  }

  /**
   * Atomically commits a pre-verified staged CRX directory (e.g. from `inspectWebStoreCrx`)
   * into `<profileDataDir>/extensions/<extensionId>/`, persists metadata, and loads into session.
   */
  async installFromStagedCrx(
    stagedDir: string,
    options: InstallFromStagedCrxOptions,
  ): Promise<ExtensionItemSnapshot> {
    const normalizedId = normalizeChromeExtensionId(options.extensionId);
    if (!normalizedId) {
      throw new Error(`Invalid Chrome extension ID: "${options.extensionId}"`);
    }
    const resolvedStaged = path.resolve(stagedDir);
    if (!fs.existsSync(path.join(resolvedStaged, 'manifest.json'))) {
      throw new Error(`Staged extension directory does not contain manifest.json: ${resolvedStaged}`);
    }

    this.bindSessionHooks();
    fs.mkdirSync(this.extractedRootDir, { recursive: true });

    const existing = this.findEntryById(normalizedId);
    if (existing?.loaded) {
      this.unloadFromSession(existing.id);
    }

    const finalDir = path.join(this.extractedRootDir, normalizedId);
    fs.rmSync(finalDir, { recursive: true, force: true });
    try {
      fs.renameSync(resolvedStaged, finalDir);
    } catch (error) {
      const errCode = (error as NodeJS.ErrnoException | undefined)?.code;
      if (errCode !== 'EXDEV') {
        throw error;
      }
      // Cross-device fallback (e.g. /tmp -> /Users/...): copy into sibling temp dir then rename atomically.
      const tempTarget = path.join(
        this.extractedRootDir,
        `.stage-${normalizedId}-${process.pid}-${Date.now()}`,
      );
      try {
        fs.cpSync(resolvedStaged, tempTarget, { recursive: true });
        fs.renameSync(tempTarget, finalDir);
        fs.rmSync(resolvedStaged, { recursive: true, force: true });
      } catch (copyError) {
        try {
          fs.rmSync(tempTarget, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup.
        }
        throw copyError;
      }
    }

    const dirPath = canonicalizePath(finalDir);
    const source = normalizeExtensionSource(options.source ?? 'webstore');
    return this.registerAndLoadExtractedDir(dirPath, {
      extractedId: normalizedId,
      webstoreId: source === 'webstore' ? normalizedId : undefined,
      source,
      enabled: options.enabled,
      pinned: options.pinned,
    });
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
    const entry = this.findEntryById(extensionId);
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
      this.actionStore.clearExtension(entry.id);
      if (this.runtimeSession) {
        chromeExtensionBridgeRegistry.clearExtensionState(this.runtimeSession, entry.id);
      }
      entry.enabled = false;
      entry.loaded = false;
      entry.url = undefined;
      entry.error = undefined;
    }

    this.persistRegistry();
    const snapshot = this.toSnapshot(entry);
    const managementInfo = this.toChromeManagementInfo(snapshot);
    const reason = targetEnabled ? 'enabled' : 'disabled';
    this.emitChange({ reason, extensionId: entry.id, extension: snapshot, managementInfo });
    this.emitLifecycle({ kind: reason, extensionId: entry.id, extension: snapshot, managementInfo });
    return snapshot;
  }

  /** Pins, unpins, or toggles an extension's toolbar pin state and persists the change. */
  togglePinned(extensionId: string, pinned?: boolean): ExtensionSnapshot | null {
    const entry = this.findEntryById(extensionId);
    if (!entry) return null;

    const targetPinned = typeof pinned === 'boolean' ? pinned : !entry.pinned;
    if (targetPinned !== entry.pinned) {
      entry.pinned = targetPinned;
      this.persistRegistry();
      this.emitChange({
        reason: 'pinned',
        extensionId: entry.id,
        extension: this.toSnapshot(entry),
      });
    }
    return this.toSnapshot(entry);
  }

  /** Reloads an extension's manifest and (when enabled) its Chromium runtime instance. */
  async reloadExtension(extensionId: string): Promise<ExtensionSnapshot | null> {
    const entry = this.findEntryById(extensionId);
    if (!entry) return null;

    if (entry.loaded) {
      this.unloadFromSession(entry.id);
      entry.loaded = false;
      entry.url = undefined;
    }
    this.actionStore.clearExtension(entry.id);
    if (this.runtimeSession) {
      chromeExtensionBridgeRegistry.clearExtensionState(this.runtimeSession, entry.id);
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
    const snapshot = this.toSnapshot(entry);
    const managementInfo = this.toChromeManagementInfo(snapshot);
    this.emitChange({ reason: 'updated', extensionId: entry.id, extension: snapshot, managementInfo });
    this.emitLifecycle({ kind: 'updated', extensionId: entry.id, extension: snapshot, managementInfo });
    return snapshot;
  }

  /**
   * Unloads and removes an extension from the registry.
   * For `.crx` / Chrome Web Store extracted extensions stored inside `<userData>/extensions/`,
   * also cleans up the extracted directory (never touches user unpacked folders).
   */
  removeExtension(extensionId: string): boolean {
    const entry = this.findEntryById(extensionId);
    if (!entry) return false;

    const removedSnapshot = this.toSnapshot(entry);
    const removedManagementInfo = this.toChromeManagementInfo(removedSnapshot);

    if (entry.loaded) {
      this.unloadFromSession(entry.id);
    }
    this.actionStore.clearExtension(entry.id);
    if (this.runtimeSession) {
      chromeExtensionBridgeRegistry.clearExtensionState(this.runtimeSession, entry.id);
    }

    this.entries.delete(entry.id);
    this.persistRegistry();

    if (entry.source === 'crx' || entry.source === 'webstore') {
      this.cleanupExtractedDirectory(entry.path);
    }

    this.emitChange({
      reason: 'uninstalled',
      extensionId: entry.id,
      extension: removedSnapshot,
      managementInfo: removedManagementInfo,
    });
    this.emitLifecycle({
      kind: 'uninstalled',
      extensionId: entry.id,
      extension: removedSnapshot,
      managementInfo: removedManagementInfo,
    });
    return true;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    try {
      this.detachChromeApiBridge?.();
    } catch {
      // ignore
    }
    this.detachChromeApiBridge = null;
    try {
      this.unsubscribeActionStore?.();
    } catch {
      // ignore
    }
    this.unsubscribeActionStore = null;
    if (this.ownsActionStore) {
      try {
        this.actionStore.dispose();
      } catch {
        // ignore
      }
    }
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
    this.lifecycleListeners.clear();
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
    const sess = this.resolveSession();
    const extApi = sess?.extensions;
    if (!extApi || typeof extApi.on !== 'function') return;
    extApi.on('extension-loaded', this.handleSessionExtensionLoaded);
    extApi.on('extension-unloaded', this.handleSessionExtensionUnloaded);
    if (sess && !this.detachChromeApiBridge) {
      this.detachChromeApiBridge = chromeExtensionBridgeRegistry.attachSession(sess, {
        actionStore: this.actionStore,
        getExtensionCommands: (extensionId) => this.getExtensionCommands(extensionId),
        getExtensionInfo: (extensionId) => this.getBridgeExtensionMetadata(extensionId),
        log: this.log,
      });
    }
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

    if (entry.hasServiceWorker && this.runtimeSession) {
      // Ensure MV3 service workers spawn inside a sandboxed extension process so
      // Electron executes `extension-api-preload.js` even under `--no-sandbox`.
      await chromeExtensionBridgeRegistry.bootstrapServiceWorkerSandbox(
        this.runtimeSession,
        entry.id,
        this.log,
      );
    }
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

  private async registerAndLoadExtractedDir(
    dirPath: string,
    params: {
      extractedId: string;
      webstoreId?: string;
      source: ExtensionSource;
      enabled?: boolean;
      pinned?: boolean;
    },
  ): Promise<ExtensionItemSnapshot> {
    const parsed = parseExtensionManifest(dirPath);
    const existing =
      this.findEntryById(params.extractedId) ??
      this.findEntryByPath(dirPath) ??
      this.entries.get(parsed.derivedId) ??
      null;
    const wasExisting = existing !== null;
    const wasEnabled = existing?.enabled ?? false;

    if (existing?.loaded) {
      this.unloadFromSession(existing.id);
    }

    const enabled = params.enabled ?? true;
    const pinned = params.pinned ?? existing?.pinned ?? true;
    const addedAt = existing?.addedAt ?? this.now();

    const entry: ExtensionEntry = {
      id: existing?.id ?? params.extractedId ?? parsed.derivedId,
      path: dirPath,
      enabled,
      pinned,
      source: params.source,
      addedAt,
      ...(params.webstoreId || existing?.webstoreId
        ? { webstoreId: params.webstoreId ?? existing?.webstoreId }
        : {}),
      loaded: false,
      ...this.manifestFields(parsed),
    };

    if (existing && existing.id !== entry.id) {
      this.entries.delete(existing.id);
    }

    if (enabled) {
      await this.loadIntoSession(entry);
    }

    if (existing && existing.id !== entry.id) {
      this.entries.delete(existing.id);
    }
    this.entries.set(entry.id, entry);
    this.persistRegistry();

    const snapshot = this.toSnapshot(entry);
    const managementInfo = this.toChromeManagementInfo(snapshot);
    const reason = wasExisting ? 'updated' : 'installed';
    this.emitChange({ reason, extensionId: entry.id, extension: snapshot, managementInfo });
    this.emitLifecycle({ kind: reason, extensionId: entry.id, extension: snapshot, managementInfo });
    if (wasExisting && !wasEnabled && entry.enabled) {
      this.emitLifecycle({ kind: 'enabled', extensionId: entry.id, extension: snapshot, managementInfo });
    }
    return snapshot;
  }

  private findEntryById(id: string): ExtensionEntry | undefined {
    if (!id) return undefined;
    const direct = this.entries.get(id);
    if (direct) return direct;
    const normalized = id.trim().toLowerCase();
    if (!normalized) return undefined;
    const lower = this.entries.get(normalized);
    if (lower) return lower;
    for (const entry of this.entries.values()) {
      if (entry.webstoreId && entry.webstoreId.toLowerCase() === normalized) {
        return entry;
      }
    }
    return undefined;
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
    | 'shortName'
    | 'version'
    | 'description'
    | 'manifestVersion'
    | 'iconDataUrl'
    | 'defaultPopup'
    | 'actionTitle'
    | 'optionsPage'
    | 'permissions'
    | 'hostPermissions'
    | 'commands'
    | 'hasServiceWorker'
  > {
    const permLists = extractManifestPermissionLists(parsed.raw);
    const rawShortName =
      typeof parsed.raw.short_name === 'string' && parsed.raw.short_name.trim()
        ? parsed.raw.short_name.trim()
        : undefined;
    return {
      name: parsed.name,
      ...(rawShortName && !rawShortName.includes('__MSG_') ? { shortName: rawShortName } : {}),
      version: parsed.version,
      description: parsed.description,
      manifestVersion: parsed.manifestVersion,
      iconDataUrl: parsed.iconDataUrl,
      defaultPopup: parsed.defaultPopup,
      actionTitle: parsed.actionTitle,
      optionsPage: parsed.optionsPage,
      permissions: permLists.permissions,
      hostPermissions: permLists.hostPermissions,
      commands: extractManifestCommands(parsed.raw),
      hasServiceWorker: manifestHasServiceWorker(parsed.raw),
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
        source: normalizeExtensionSource(record.source),
        addedAt:
          typeof record.addedAt === 'number' && Number.isFinite(record.addedAt)
            ? record.addedAt
            : this.now(),
        ...(record.webstoreId ? { webstoreId: record.webstoreId } : {}),
        loaded: false,
        ...this.manifestFields(parsed),
      };
    } catch (error) {
      return {
        id: record.id,
        path: normalizedPath,
        enabled: record.enabled,
        pinned: Boolean(record.pinned),
        source: normalizeExtensionSource(record.source),
        addedAt:
          typeof record.addedAt === 'number' && Number.isFinite(record.addedAt)
            ? record.addedAt
            : this.now(),
        ...(record.webstoreId ? { webstoreId: record.webstoreId } : {}),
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
        source: normalizeExtensionSource(item.source),
        addedAt:
          typeof item.addedAt === 'number' && Number.isFinite(item.addedAt)
            ? item.addedAt
            : this.now(),
        ...(typeof item.webstoreId === 'string' && item.webstoreId.trim() ? { webstoreId: item.webstoreId.trim().toLowerCase() } : {}),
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
          ...(entry.webstoreId ? { webstoreId: entry.webstoreId } : {}),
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

  private toSnapshot(entry: ExtensionEntry, tabId?: number): ExtensionSnapshot {
    const baseUrl = normalizeExtensionBaseUrl(entry.id, entry.url);
    const effectiveAction = this.actionStore.getEffectiveState(entry.id, tabId);
    const effectiveIcon = effectiveAction.iconDataUrl || entry.iconDataUrl;
    const effectivePopup = effectiveAction.defaultPopup;
    const effectiveActionTitle = effectiveAction.actionTitle;
    const effectiveEnabled = entry.enabled && effectiveAction.actionEnabled;
    return {
      id: entry.id,
      name: entry.name,
      version: entry.version,
      description: entry.description,
      ...(entry.manifestVersion !== undefined ? { manifestVersion: entry.manifestVersion } : {}),
      ...(effectiveIcon
        ? { iconDataUrl: effectiveIcon, iconUrl: effectiveIcon }
        : {}),
      ...(effectivePopup
        ? {
            defaultPopup: effectivePopup,
            popupUrl: resolveExtensionPageUrl(baseUrl, effectivePopup),
            hasPopup: true,
          }
        : { hasPopup: false }),
      ...(effectiveActionTitle ? { actionTitle: effectiveActionTitle } : {}),
      ...(effectiveAction.badge ? { badge: { ...effectiveAction.badge } } : {}),
      ...(entry.optionsPage
        ? {
            optionsPage: entry.optionsPage,
            optionsUrl: resolveExtensionPageUrl(baseUrl, entry.optionsPage),
            hasOptionsPage: true,
          }
        : { hasOptionsPage: false }),
      enabled: effectiveEnabled,
      pinned: entry.pinned,
      loaded: entry.loaded,
      path: entry.path,
      source: entry.source,
      ...(entry.loaded ? { url: baseUrl } : {}),
      ...(entry.error ? { error: entry.error } : {}),
    };
  }

  private emitChange(change?: ExtensionChangeEvent): void {
    if (this.disposed || this.listeners.size === 0) return;
    const snapshots = this.listExtensions();
    for (const listener of this.listeners) {
      try {
        listener(snapshots, change);
      } catch (error) {
        this.log(`extension change listener threw: ${String(error)}`);
      }
    }
  }

  private emitLifecycle(event: ExtensionLifecycleEvent): void {
    if (this.disposed || this.lifecycleListeners.size === 0) return;
    for (const listener of this.lifecycleListeners) {
      try {
        listener(event);
      } catch (error) {
        this.log(`extension lifecycle listener threw: ${String(error)}`);
      }
    }
  }
}

export function createExtensionManager(options: ExtensionManagerOptions = {}): ExtensionManager {
  return new ExtensionManager(options);
}
