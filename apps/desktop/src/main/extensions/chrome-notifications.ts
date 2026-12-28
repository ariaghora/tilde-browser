/**
 * Per-profile `chrome.notifications` runtime bridge for Tilde.
 *
 * Wraps an injectable Electron `Notification`-compatible constructor (falling
 * back to lazy `require('electron').Notification` at runtime) and implements
 * `create`, `update`, `clear`, `getAll`, plus `onClicked` / `onClosed` event
 * forwarding with strict per-extension namespace isolation.
 *
 * - Zero top-level `electron` value imports (100% pure-Node testable).
 * - Strict per-profile isolation; rejects `SHELL_SESSION_PARTITION`.
 * - Path-traversal-safe icon file resolution inside extension directories.
 * - Per-extension cleanup (`clearExtension`) and full `dispose()`.
 */

import * as fs from 'node:fs';
import { SHELL_SESSION_PARTITION } from './extension-manager';
import { resolvePathInsideExtension } from './manifest';

export type ChromeNotificationTemplateType = 'basic' | 'image' | 'list' | 'progress';

export interface ChromeNotificationItem {
  title: string;
  message: string;
}

export interface ChromeNotificationButton {
  title: string;
  iconUrl?: string;
}

export interface ChromeNotificationOptions {
  type?: ChromeNotificationTemplateType;
  iconUrl?: string;
  title?: string;
  message?: string;
  contextMessage?: string;
  priority?: number;
  eventTime?: number;
  buttons?: ChromeNotificationButton[];
  imageUrl?: string;
  items?: ChromeNotificationItem[];
  progress?: number;
  isClickable?: boolean;
  requireInteraction?: boolean;
  silent?: boolean;
}

export interface ElectronNotificationConstructorOptions {
  title: string;
  body: string;
  subtitle?: string;
  silent?: boolean;
  icon?: string;
}

export interface ElectronNotificationLike {
  show(): void;
  close(): void;
  on(event: 'click' | 'close' | 'show', listener: (...args: unknown[]) => void): unknown;
  off?(event: 'click' | 'close' | 'show', listener: (...args: unknown[]) => void): unknown;
  removeListener?(
    event: 'click' | 'close' | 'show',
    listener: (...args: unknown[]) => void,
  ): unknown;
}

export interface ElectronNotificationConstructor {
  new (options: ElectronNotificationConstructorOptions): ElectronNotificationLike;
  isSupported?: () => boolean;
}

export type ChromeNotificationEventName =
  | 'notifications.onClicked'
  | 'notifications.onClosed';

export interface ChromeNotificationBridgeEvent {
  extensionId: string;
  event: ChromeNotificationEventName;
  args: [string] | [string, boolean];
}

export interface ChromeNotificationsBridgeOptions {
  /** Owning profile identifier; `'tilde-shell'` is strictly rejected. */
  profileId?: string;
  /**
   * Injectable Electron `Notification`-like constructor.
   * When omitted, lazily resolves `require('electron').Notification` under Electron.
   */
  NotificationCtor?: ElectronNotificationConstructor | null;
  /** Optional resolver returning an extension's on-disk directory for resolving `iconUrl`. */
  resolveExtensionDir?: (extensionId: string) => string | null | undefined;
  /** Optional event listener receiving `notifications.onClicked` / `notifications.onClosed`. */
  onEvent?: (event: ChromeNotificationBridgeEvent) => void;
}

interface ManagedNotificationRecord {
  extensionId: string;
  id: string;
  options: ChromeNotificationOptions;
  nativeInstance: ElectronNotificationLike | null;
  detachNativeListeners: (() => void) | null;
  /** True while replacing/clearing programmatically so close events report accurate `byUser`. */
  suppressCloseEvent: boolean;
  closedByProgram: boolean;
  closedEmitted: boolean;
}

const EXTENSION_ORIGIN_PREFIX = 'chrome-extension://';

function normalizeExtensionId(extensionId: string): string {
  const id = typeof extensionId === 'string' ? extensionId.trim().toLowerCase() : '';
  if (!id) {
    throw new Error('extensionId is required');
  }
  return id;
}

function loadDefaultElectronNotificationCtor(): ElectronNotificationConstructor | null {
  if (!process.versions?.electron) return null;
  try {
    // Lazy require keeps this module 100% pure-Node testable.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require('electron') as {
      Notification?: ElectronNotificationConstructor;
    };
    return electron.Notification ?? null;
  } catch {
    return null;
  }
}

function resolveNotificationIconPath(
  extensionId: string,
  iconUrl: string | undefined,
  resolveExtensionDir?: (extensionId: string) => string | null | undefined,
): string | undefined {
  if (!iconUrl || typeof iconUrl !== 'string') return undefined;
  const trimmed = iconUrl.trim();
  if (!trimmed) return undefined;

  const extDir = resolveExtensionDir?.(extensionId);
  if (!extDir) return undefined;

  let relative = trimmed;
  if (trimmed.toLowerCase().startsWith(EXTENSION_ORIGIN_PREFIX)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.hostname.toLowerCase() !== extensionId.toLowerCase()) {
        return undefined;
      }
      relative = parsed.pathname.replace(/^\/+/, '');
    } catch {
      return undefined;
    }
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    // Ignore non-extension remote/data URLs for native file path icons.
    return undefined;
  }

  const resolved = resolvePathInsideExtension(extDir, relative);
  if (!resolved) return undefined;
  try {
    return fs.statSync(resolved).isFile() ? resolved : undefined;
  } catch {
    return undefined;
  }
}

function buildNativeNotificationBody(options: ChromeNotificationOptions): string {
  const parts: string[] = [];
  if (typeof options.message === 'string' && options.message.trim().length > 0) {
    parts.push(options.message.trim());
  }
  if (Array.isArray(options.items) && options.items.length > 0) {
    for (const item of options.items.slice(0, 5)) {
      if (!item || typeof item !== 'object') continue;
      const line = [item.title, item.message]
        .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        .map((s) => s.trim())
        .join(': ');
      if (line) parts.push(line);
    }
  }
  if (
    options.type === 'progress' &&
    typeof options.progress === 'number' &&
    Number.isFinite(options.progress)
  ) {
    const clamped = Math.max(0, Math.min(100, Math.round(options.progress)));
    parts.push(`${clamped}%`);
  }
  return parts.join('\n');
}

// ---------------------------------------------------------------------------
// ChromeNotificationsBridge
// ---------------------------------------------------------------------------

export class ChromeNotificationsBridge {
  readonly profileId?: string;
  private readonly explicitCtor: ElectronNotificationConstructor | null | undefined;
  private readonly resolveExtensionDir?: (extensionId: string) => string | null | undefined;

  /** Map<extensionId, Map<notificationId, ManagedNotificationRecord>> */
  private readonly notificationsByExtension = new Map<
    string,
    Map<string, ManagedNotificationRecord>
  >();
  private readonly listeners = new Set<(event: ChromeNotificationBridgeEvent) => void>();
  private nextAutoId = 1;
  private disposed = false;

  constructor(options: ChromeNotificationsBridgeOptions = {}) {
    if (options.profileId === SHELL_SESSION_PARTITION) {
      throw new Error(
        `Refusing to instantiate ChromeNotificationsBridge for isolated shell partition "${SHELL_SESSION_PARTITION}".`,
      );
    }
    this.profileId = options.profileId;
    this.explicitCtor = options.NotificationCtor;
    this.resolveExtensionDir = options.resolveExtensionDir;
    if (options.onEvent) {
      this.listeners.add(options.onEvent);
    }
  }

  /**
   * Implements `chrome.notifications.create([notificationId], options)`.
   * Auto-generates an ID when `notificationId` is omitted or empty, and scopes
   * the notification strictly under `extensionId`.
   */
  create(
    extensionId: string,
    notificationIdOrOptions: string | ChromeNotificationOptions | undefined,
    maybeOptions?: ChromeNotificationOptions,
  ): string {
    this.assertNotDisposed();
    const extId = normalizeExtensionId(extensionId);

    let notificationId: string;
    let options: ChromeNotificationOptions;

    if (typeof notificationIdOrOptions === 'string') {
      notificationId =
        notificationIdOrOptions.trim() || `tilde-notif-${this.nextAutoId++}`;
      options = maybeOptions ?? {};
    } else if (notificationIdOrOptions === undefined) {
      notificationId = `tilde-notif-${this.nextAutoId++}`;
      options = maybeOptions ?? {};
    } else {
      notificationId = `tilde-notif-${this.nextAutoId++}`;
      options = notificationIdOrOptions;
    }

    const extMap = this.getOrCreateExtensionMap(extId);
    const existing = extMap.get(notificationId);
    if (existing) {
      // Replacing an existing notification for the SAME extension must not fire a spurious onClosed.
      this.teardownNativeInstance(existing, /* suppressCloseEvent */ true);
      extMap.delete(notificationId);
    }

    const record: ManagedNotificationRecord = {
      extensionId: extId,
      id: notificationId,
      options: { ...options },
      nativeInstance: null,
      detachNativeListeners: null,
      suppressCloseEvent: false,
      closedByProgram: false,
      closedEmitted: false,
    };

    extMap.set(notificationId, record);
    this.spawnNativeNotification(record);
    return notificationId;
  }

  /**
   * Implements `chrome.notifications.update(notificationId, options)`.
   * Returns `true` if the notification existed for `extensionId` and was updated;
   * returns `false` if not found (never affects another extension's notifications).
   */
  update(
    extensionId: string,
    notificationId: string,
    options: ChromeNotificationOptions,
  ): boolean {
    this.assertNotDisposed();
    const extId = normalizeExtensionId(extensionId);
    const extMap = this.notificationsByExtension.get(extId);
    const record = extMap?.get(notificationId);
    if (!record) return false;

    record.options = {
      ...record.options,
      ...options,
    };
    this.teardownNativeInstance(record, /* suppressCloseEvent */ true);
    record.suppressCloseEvent = false;
    record.closedByProgram = false;
    record.closedEmitted = false;
    this.spawnNativeNotification(record);
    return true;
  }

  /**
   * Implements `chrome.notifications.clear(notificationId)`.
   * Returns `true` if cleared, `false` if not found under `extensionId`.
   */
  clear(extensionId: string, notificationId: string): boolean {
    this.assertNotDisposed();
    const extId = normalizeExtensionId(extensionId);
    const extMap = this.notificationsByExtension.get(extId);
    const record = extMap?.get(notificationId);
    if (!extMap || !record) return false;

    record.closedByProgram = true;
    extMap.delete(notificationId);
    if (extMap.size === 0) {
      this.notificationsByExtension.delete(extId);
    }

    this.closeAndEmitProgrammaticClose(record);
    return true;
  }

  /** Implements `chrome.notifications.getAll()` scoped to `extensionId`. */
  getAll(extensionId: string): Record<string, true> {
    if (this.disposed) return {};
    const extId = normalizeExtensionId(extensionId);
    const extMap = this.notificationsByExtension.get(extId);
    const result: Record<string, true> = {};
    if (!extMap) return result;
    for (const id of extMap.keys()) {
      result[id] = true;
    }
    return result;
  }

  /** Closes and removes all notifications belonging to `extensionId` (on unload/disable). */
  clearExtension(extensionId: string): void {
    if (this.disposed) return;
    const extId = normalizeExtensionId(extensionId);
    const extMap = this.notificationsByExtension.get(extId);
    if (!extMap) return;
    for (const record of extMap.values()) {
      this.teardownNativeInstance(record, /* suppressCloseEvent */ true);
    }
    this.notificationsByExtension.delete(extId);
  }

  subscribe(listener: (event: ChromeNotificationBridgeEvent) => void): () => void {
    if (this.disposed) return () => undefined;
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const extMap of this.notificationsByExtension.values()) {
      for (const record of extMap.values()) {
        this.teardownNativeInstance(record, /* suppressCloseEvent */ true);
      }
    }
    this.notificationsByExtension.clear();
    this.listeners.clear();
  }

  // ---------------------------------------------------------------- internals

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error('ChromeNotificationsBridge has been disposed.');
    }
  }

  private getOrCreateExtensionMap(
    extensionId: string,
  ): Map<string, ManagedNotificationRecord> {
    let extMap = this.notificationsByExtension.get(extensionId);
    if (!extMap) {
      extMap = new Map();
      this.notificationsByExtension.set(extensionId, extMap);
    }
    return extMap;
  }

  private resolveNotificationCtor(): ElectronNotificationConstructor | null {
    if (this.explicitCtor !== undefined) {
      return this.explicitCtor;
    }
    return loadDefaultElectronNotificationCtor();
  }

  private spawnNativeNotification(record: ManagedNotificationRecord): void {
    const Ctor = this.resolveNotificationCtor();
    if (!Ctor) return;
    if (typeof Ctor.isSupported === 'function' && !Ctor.isSupported()) {
      return;
    }

    const icon = resolveNotificationIconPath(
      record.extensionId,
      record.options.iconUrl,
      this.resolveExtensionDir,
    );
    const nativeOptions: ElectronNotificationConstructorOptions = {
      title: typeof record.options.title === 'string' ? record.options.title : '',
      body: buildNativeNotificationBody(record.options),
      ...(typeof record.options.contextMessage === 'string' &&
      record.options.contextMessage.trim().length > 0
        ? { subtitle: record.options.contextMessage.trim() }
        : {}),
      ...(typeof record.options.silent === 'boolean' ? { silent: record.options.silent } : {}),
      ...(icon ? { icon } : {}),
    };

    const instance = new Ctor(nativeOptions);
    record.nativeInstance = instance;

    const handleClick = (): void => {
      if (this.disposed) return;
      this.emit({
        extensionId: record.extensionId,
        event: 'notifications.onClicked',
        args: [record.id],
      });
    };

    const handleClose = (): void => {
      this.detachRecordListeners(record);
      record.nativeInstance = null;

      if (record.suppressCloseEvent || this.disposed) {
        return;
      }

      const extMap = this.notificationsByExtension.get(record.extensionId);
      if (extMap?.get(record.id) === record) {
        extMap.delete(record.id);
        if (extMap.size === 0) {
          this.notificationsByExtension.delete(record.extensionId);
        }
      }

      if (!record.closedEmitted) {
        record.closedEmitted = true;
        const byUser = !record.closedByProgram;
        this.emit({
          extensionId: record.extensionId,
          event: 'notifications.onClosed',
          args: [record.id, byUser],
        });
      }
    };

    instance.on('click', handleClick);
    instance.on('close', handleClose);
    record.detachNativeListeners = () => {
      if (typeof instance.off === 'function') {
        instance.off('click', handleClick);
        instance.off('close', handleClose);
      } else if (typeof instance.removeListener === 'function') {
        instance.removeListener('click', handleClick);
        instance.removeListener('close', handleClose);
      }
    };

    instance.show();
  }

  private detachRecordListeners(record: ManagedNotificationRecord): void {
    try {
      record.detachNativeListeners?.();
    } catch {
      // ignore
    }
    record.detachNativeListeners = null;
  }

  private teardownNativeInstance(
    record: ManagedNotificationRecord,
    suppressCloseEvent: boolean,
  ): void {
    record.suppressCloseEvent = suppressCloseEvent;
    this.detachRecordListeners(record);
    const native = record.nativeInstance;
    record.nativeInstance = null;
    if (native) {
      try {
        native.close();
      } catch {
        // ignore
      }
    }
  }

  private closeAndEmitProgrammaticClose(record: ManagedNotificationRecord): void {
    const native = record.nativeInstance;
    if (native) {
      try {
        native.close();
      } catch {
        // ignore
      }
    }
    // If the native implementation didn't synchronously trigger `close`, clean up
    // and emit `onClosed(id, false)` deterministically.
    this.detachRecordListeners(record);
    record.nativeInstance = null;
    if (!record.closedEmitted) {
      record.closedEmitted = true;
      this.emit({
        extensionId: record.extensionId,
        event: 'notifications.onClosed',
        args: [record.id, false],
      });
    }
  }

  private emit(event: ChromeNotificationBridgeEvent): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }
}
