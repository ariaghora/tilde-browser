/**
 * Electron session permission manager for Tilde.
 *
 * Bridges Electron's `session.setPermissionCheckHandler` and
 * `session.setPermissionRequestHandler` with Tilde's persistent
 * `PermissionsStore` and an interactive pending-prompt queue for the shell UI.
 *
 * Critical auto-allow invariants:
 * - Widevine `mediaKeySystem` is ALWAYS allowed (preserves Netflix/DRM playback).
 * - `fullscreen` is ALWAYS allowed (preserves HTML5 video fullscreen).
 *
 * Purely injectable session/webContents interfaces keep all logic testable in
 * plain Node.js without launching Electron.
 */

import type { Session, WebContents } from 'electron';
import {
  normalizeOrigin,
  type PermissionDecision,
  type PermissionsStore,
  type SitePermissionType,
} from './storage/permissions-store';

export type PermissionPromptResponse = 'allow' | 'deny' | 'allow-once';

export interface PermissionPromptSnapshot {
  requestId: string;
  paneId: string | null;
  origin: string;
  permission: SitePermissionType;
  /** Individual permissions requested when a combined `media` request asks for camera + microphone. */
  permissions?: SitePermissionType[];
  requestedAt: number;
}

export interface PermissionMediaDetailsLike {
  mediaTypes?: ReadonlyArray<'video' | 'audio' | string>;
  mediaType?: 'video' | 'audio' | 'unknown' | string;
}

export interface PermissionRequestDetailsLike extends PermissionMediaDetailsLike {
  requestingUrl?: string;
  securityOrigin?: string;
  isMainFrame?: boolean;
  externalURL?: string;
  filePath?: string;
  isDirectory?: boolean;
}

export interface PermissionCheckDetailsLike extends PermissionMediaDetailsLike {
  embeddingOrigin?: string;
  securityOrigin?: string;
  requestingUrl?: string;
  isMainFrame?: boolean;
  filePath?: string;
  isDirectory?: boolean;
}

export interface PermissionWebContentsLike {
  id?: number;
  getURL?(): string;
  isDestroyed?(): boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on?(event: string, listener: (...args: any[]) => void): unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  off?(event: string, listener: (...args: any[]) => void): unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  removeListener?(event: string, listener: (...args: any[]) => void): unknown;
}

export type PermissionRequestHandlerFn = (
  webContents: PermissionWebContentsLike,
  permission: string,
  callback: (permissionGranted: boolean) => void,
  details: PermissionRequestDetailsLike,
) => void;

export type PermissionCheckHandlerFn = (
  webContents: PermissionWebContentsLike | null,
  permission: string,
  requestingOrigin: string,
  details: PermissionCheckDetailsLike,
) => boolean;

export interface PermissionSessionLike {
  setPermissionRequestHandler(handler: PermissionRequestHandlerFn | null): void;
  setPermissionCheckHandler(handler: PermissionCheckHandlerFn | null): void;
}

export type ResolvePaneIdFn = (
  webContents: PermissionWebContentsLike | null,
) => string | null | undefined;

export type PermissionPromptsChangeListener = (prompts: PermissionPromptSnapshot[]) => void;

export interface PermissionManagerOptions {
  store: PermissionsStore;
  /** Called whenever the pending interactive prompt queue changes. */
  onPromptsChange?: PermissionPromptsChangeListener;
  /** Convenience alias for `onPromptsChange`. */
  onChange?: PermissionPromptsChangeListener;
  /** Clock provider for deterministic testing (defaults to `Date.now`). */
  now?: () => number;
  /** Optional diagnostic logger. */
  log?: (message: string) => void;
}

export interface ResolvedElectronPermission {
  readonly electronPermission: string;
  readonly autoAllow: boolean;
  readonly permissions: SitePermissionType[];
}

export interface CancelForPaneOptions {
  /**
   * When provided, keeps pending prompts whose normalized origin matches `keepOrigin`
   * (useful for same-origin navigations) while cancelling prompts from other origins.
   */
  keepOrigin?: string;
}

/**
 * Electron permissions that MUST always be allowed without prompting or blocking:
 * - `mediaKeySystem`: Widevine EME / DRM playback (Netflix, Disney+, Spotify, etc.)
 * - `fullscreen` / `automatic-fullscreen`: HTML5 video / element fullscreen
 * - `persistent-storage`: durable IndexedDB / EME / MSL playback & session storage
 * - `storage-access` / `top-level-storage-access`: Storage Access API for embedded
 *   auth / reCAPTCHA / streaming frames (e.g. Netflix reCAPTCHA Enterprise)
 * - `background-sync`: standard Chromium background sync capability checked on load
 * - `screen-wake-lock`: prevents display sleep during video playback
 */
export const AUTO_ALLOW_ELECTRON_PERMISSIONS: ReadonlySet<string> = new Set([
  'mediaKeySystem',
  'fullscreen',
  'automatic-fullscreen',
  'persistent-storage',
  'storage-access',
  'top-level-storage-access',
  'background-sync',
  'screen-wake-lock',
]);

/**
 * Static mapping from Electron permission strings to Tilde `SitePermissionType`
 * (or `'mediaKeySystem'` for DRM). Dynamic `media` requests further specialize to
 * `'camera'` / `'microphone'` via `details.mediaTypes` or `details.mediaType`.
 */
export const ELECTRON_PERMISSION_MAP: Readonly<
  Record<string, SitePermissionType | 'mediaKeySystem'>
> = Object.freeze({
  media: 'media',
  notifications: 'notifications',
  geolocation: 'geolocation',
  'geolocation-approximate': 'geolocation',
  'clipboard-read': 'clipboard',
  'clipboard-sanitized-write': 'clipboard',
  midi: 'midi',
  midiSysex: 'midi',
  pointerLock: 'pointerLock',
  fullscreen: 'fullscreen',
  mediaKeySystem: 'mediaKeySystem',
});

export function isAutoAllowedElectronPermission(electronPermission: string): boolean {
  return AUTO_ALLOW_ELECTRON_PERMISSIONS.has(electronPermission);
}

/**
 * Maps an Electron permission name + optional media details into Tilde
 * `SitePermissionType` entries.
 */
export function mapElectronPermission(
  electronPermission: string,
  details?: PermissionMediaDetailsLike,
): SitePermissionType[] {
  if (electronPermission === 'media') {
    const mapped: SitePermissionType[] = [];
    if (Array.isArray(details?.mediaTypes) && details.mediaTypes.length > 0) {
      for (const mediaType of details.mediaTypes) {
        if (mediaType === 'video' && !mapped.includes('camera')) {
          mapped.push('camera');
        } else if (mediaType === 'audio' && !mapped.includes('microphone')) {
          mapped.push('microphone');
        }
      }
      return mapped.length > 0 ? mapped : ['media'];
    }

    if (details?.mediaType === 'video') {
      return ['camera'];
    }
    if (details?.mediaType === 'audio') {
      return ['microphone'];
    }
    return ['media'];
  }

  if (electronPermission === 'mediaKeySystem') {
    return [];
  }

  const staticMapped = ELECTRON_PERMISSION_MAP[electronPermission];
  if (!staticMapped || staticMapped === 'mediaKeySystem') {
    return [];
  }
  return [staticMapped];
}

/**
 * Classifies an Electron permission request/check into auto-allow vs managed
 * `SitePermissionType[]` entries.
 */
export function resolveElectronPermission(
  electronPermission: string,
  details?: PermissionMediaDetailsLike,
): ResolvedElectronPermission {
  return {
    electronPermission,
    autoAllow: isAutoAllowedElectronPermission(electronPermission),
    permissions: mapElectronPermission(electronPermission, details),
  };
}

interface PendingPromptRecord {
  snapshot: PermissionPromptSnapshot;
  targetPermissions: SitePermissionType[];
  callback: (granted: boolean) => void;
  cleanup: () => void;
}

function cloneSnapshot(snapshot: PermissionPromptSnapshot): PermissionPromptSnapshot {
  return {
    requestId: snapshot.requestId,
    paneId: snapshot.paneId,
    origin: snapshot.origin,
    permission: snapshot.permission,
    ...(snapshot.permissions ? { permissions: [...snapshot.permissions] } : {}),
    requestedAt: snapshot.requestedAt,
  };
}

function resolveRequestOrigin(
  explicitOrigin: string | undefined,
  details: PermissionRequestDetailsLike | PermissionCheckDetailsLike | undefined,
  webContents: PermissionWebContentsLike | null | undefined,
): string | null {
  const candidates: Array<string | undefined> = [
    explicitOrigin,
    details?.securityOrigin,
    details?.requestingUrl,
  ];
  if (webContents && typeof webContents.getURL === 'function') {
    try {
      candidates.push(webContents.getURL());
    } catch {
      // Ignore destroyed webContents errors.
    }
  }

  for (const candidate of candidates) {
    if (!candidate) continue;
    const normalized = normalizeOrigin(candidate);
    if (normalized) return normalized;
  }
  return null;
}

function removeWebContentsListener(
  webContents: PermissionWebContentsLike,
  event: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  listener: (...args: any[]) => void,
): void {
  try {
    if (typeof webContents.off === 'function') {
      webContents.off(event, listener);
    } else if (typeof webContents.removeListener === 'function') {
      webContents.removeListener(event, listener);
    }
  } catch {
    // Ignore cleanup errors on destroyed webContents.
  }
}

export class PermissionManager {
  readonly store: PermissionsStore;

  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly subscribers = new Set<PermissionPromptsChangeListener>();
  private readonly pending = new Map<string, PendingPromptRecord>();
  private readonly attachedSessions = new Map<PermissionSessionLike, () => void>();
  private seq = 0;
  private disposed = false;

  constructor(options: PermissionManagerOptions) {
    this.store = options.store;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((message) => console.log(`[tilde:permissions] ${message}`));

    if (options.onPromptsChange) {
      this.subscribers.add(options.onPromptsChange);
    }
    if (options.onChange && options.onChange !== options.onPromptsChange) {
      this.subscribers.add(options.onChange);
    }
  }

  /**
   * Attaches `setPermissionRequestHandler` and `setPermissionCheckHandler` to
   * an Electron `Session` (or test double). Returns an idempotent detach function.
   */
  attachToSession(
    session: Session | PermissionSessionLike,
    resolvePaneId: ResolvePaneIdFn,
  ): () => void {
    const target = session as PermissionSessionLike;

    if (this.disposed) {
      return () => undefined;
    }

    const requestHandler: PermissionRequestHandlerFn = (
      webContents,
      permission,
      callback,
      details,
    ) => {
      this.handlePermissionRequest(webContents, permission, callback, details, resolvePaneId);
    };

    const checkHandler: PermissionCheckHandlerFn = (
      webContents,
      permission,
      requestingOrigin,
      details,
    ) => {
      return this.handlePermissionCheck(webContents, permission, requestingOrigin, details);
    };

    target.setPermissionRequestHandler(requestHandler);
    target.setPermissionCheckHandler(checkHandler);

    let detached = false;
    const detach = (): void => {
      if (detached) return;
      detached = true;
      if (this.attachedSessions.get(target) === detach) {
        this.attachedSessions.delete(target);
      }
      try {
        target.setPermissionRequestHandler(null);
      } catch (error) {
        this.log(`failed detaching permission request handler: ${String(error)}`);
      }
      try {
        target.setPermissionCheckHandler(null);
      } catch (error) {
        this.log(`failed detaching permission check handler: ${String(error)}`);
      }
    };

    this.attachedSessions.set(target, detach);
    return detach;
  }

  /** Returns defensive copies of all currently pending interactive prompts. */
  getPendingPrompts(paneId?: string): PermissionPromptSnapshot[] {
    const snapshots: PermissionPromptSnapshot[] = [];
    for (const record of this.pending.values()) {
      if (paneId === undefined || record.snapshot.paneId === paneId) {
        snapshots.push(cloneSnapshot(record.snapshot));
      }
    }
    return snapshots;
  }

  /** Subscribes to pending prompt queue changes. Returns an idempotent unsubscribe callback. */
  onPromptsChange(listener: PermissionPromptsChangeListener): () => void {
    this.subscribers.add(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.subscribers.delete(listener);
    };
  }

  /**
   * Resolves a pending interactive permission prompt:
   * - `'allow'`: persists `'allow'` to `PermissionsStore` and grants the Electron callback.
   * - `'deny'`: persists `'deny'` to `PermissionsStore` and denies the Electron callback.
   * - `'allow-once'`: grants the Electron callback without persisting any rule.
   */
  respond(requestId: string, response: PermissionPromptResponse): boolean {
    const record = this.pending.get(requestId);
    if (!record) return false;

    this.pending.delete(requestId);
    record.cleanup();

    if (response === 'allow') {
      for (const perm of record.targetPermissions) {
        this.store.setDecision(record.snapshot.origin, perm, 'allow');
      }
      record.callback(true);
    } else if (response === 'deny') {
      for (const perm of record.targetPermissions) {
        this.store.setDecision(record.snapshot.origin, perm, 'deny');
      }
      record.callback(false);
    } else {
      // 'allow-once': grant this request without writing to persistent store.
      record.callback(true);
    }

    this.emitPromptsChange();
    return true;
  }

  /**
   * Cancels (auto-denies without persisting) a single pending prompt by requestId.
   */
  cancelRequest(requestId: string): boolean {
    const record = this.pending.get(requestId);
    if (!record) return false;

    this.pending.delete(requestId);
    record.cleanup();
    record.callback(false);
    this.emitPromptsChange();
    return true;
  }

  /**
   * Auto-denies pending prompts belonging to `paneId` (without persisting `'deny'`).
   * Call this when a pane closes or navigates to a new origin.
   */
  cancelForPane(paneId: string, options?: CancelForPaneOptions): number {
    if (!paneId) return 0;

    const filterByOrigin = options?.keepOrigin !== undefined;
    const keepOrigin = filterByOrigin ? normalizeOrigin(options.keepOrigin ?? '') : null;

    const toCancel: PendingPromptRecord[] = [];
    for (const record of this.pending.values()) {
      if (record.snapshot.paneId !== paneId) continue;
      if (filterByOrigin && keepOrigin && record.snapshot.origin === keepOrigin) {
        continue;
      }
      toCancel.push(record);
    }

    if (toCancel.length === 0) return 0;

    for (const record of toCancel) {
      this.pending.delete(record.snapshot.requestId);
      record.cleanup();
      record.callback(false);
    }

    this.emitPromptsChange();
    return toCancel.length;
  }

  /**
   * Auto-denies all remaining pending prompts, detaches all session handlers,
   * and releases all listeners.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    const remaining = Array.from(this.pending.values());
    this.pending.clear();
    for (const record of remaining) {
      record.cleanup();
      record.callback(false);
    }
    if (remaining.length > 0) {
      this.emitPromptsChange();
    }

    for (const detach of Array.from(this.attachedSessions.values())) {
      detach();
    }
    this.attachedSessions.clear();
    this.subscribers.clear();
  }

  private getEffectiveDecision(origin: string, permission: SitePermissionType): PermissionDecision {
    const direct = this.store.getDecision(origin, permission);
    if (direct !== 'ask') return direct;
    if (permission === 'camera' || permission === 'microphone') {
      return this.store.getDecision(origin, 'media');
    }
    return 'ask';
  }

  private handlePermissionCheck(
    webContents: PermissionWebContentsLike | null,
    electronPermission: string,
    requestingOrigin: string,
    details: PermissionCheckDetailsLike | undefined,
  ): boolean {
    if (this.disposed) return false;

    const resolved = resolveElectronPermission(electronPermission, details);
    if (resolved.autoAllow) {
      return true;
    }
    if (resolved.permissions.length === 0) {
      return false;
    }

    const origin = resolveRequestOrigin(requestingOrigin, details, webContents);
    if (!origin) return false;

    return resolved.permissions.every(
      (permission) => this.getEffectiveDecision(origin, permission) === 'allow',
    );
  }

  private handlePermissionRequest(
    webContents: PermissionWebContentsLike,
    electronPermission: string,
    rawCallback: (permissionGranted: boolean) => void,
    details: PermissionRequestDetailsLike | undefined,
    resolvePaneId: ResolvePaneIdFn,
  ): void {
    let settled = false;
    const safeCallback = (granted: boolean): void => {
      if (settled) return;
      settled = true;
      try {
        rawCallback(granted);
      } catch (error) {
        this.log(`Electron permission callback threw: ${String(error)}`);
      }
    };

    if (this.disposed) {
      safeCallback(false);
      return;
    }

    const resolved = resolveElectronPermission(electronPermission, details);
    if (resolved.autoAllow) {
      safeCallback(true);
      return;
    }

    if (resolved.permissions.length === 0) {
      safeCallback(false);
      return;
    }

    const origin = resolveRequestOrigin(undefined, details, webContents);
    if (!origin) {
      safeCallback(false);
      return;
    }

    const askPermissions: SitePermissionType[] = [];
    for (const permission of resolved.permissions) {
      const decision = this.getEffectiveDecision(origin, permission);
      if (decision === 'deny') {
        safeCallback(false);
        return;
      }
      if (decision === 'ask') {
        askPermissions.push(permission);
      }
    }

    if (askPermissions.length === 0) {
      safeCallback(true);
      return;
    }

    if (webContents && typeof webContents.isDestroyed === 'function') {
      try {
        if (webContents.isDestroyed()) {
          safeCallback(false);
          return;
        }
      } catch {
        safeCallback(false);
        return;
      }
    }

    let paneId: string | null = null;
    try {
      paneId = resolvePaneId(webContents) ?? null;
    } catch (error) {
      this.log(`resolvePaneId threw: ${String(error)}`);
    }

    const requestId = `perm-${++this.seq}`;
    const displayPermission: SitePermissionType =
      askPermissions.length === 1 ? askPermissions[0]! : 'media';

    const snapshot: PermissionPromptSnapshot = {
      requestId,
      paneId,
      origin,
      permission: displayPermission,
      ...(askPermissions.length > 1 ? { permissions: [...askPermissions] } : {}),
      requestedAt: this.now(),
    };

    let cleanup = (): void => undefined;
    if (webContents && typeof webContents.on === 'function') {
      const onDestroyed = (): void => {
        this.cancelRequest(requestId);
      };
      const onDidNavigate = (_event: unknown, url?: unknown): void => {
        if (typeof url !== 'string') return;
        const nextOrigin = normalizeOrigin(url);
        if (nextOrigin !== origin) {
          this.cancelRequest(requestId);
        }
      };

      try {
        webContents.on('destroyed', onDestroyed);
        webContents.on('did-navigate', onDidNavigate);
        cleanup = () => {
          removeWebContentsListener(webContents, 'destroyed', onDestroyed);
          removeWebContentsListener(webContents, 'did-navigate', onDidNavigate);
        };
      } catch {
        cleanup = () => undefined;
      }
    }

    this.pending.set(requestId, {
      snapshot,
      targetPermissions: askPermissions,
      callback: safeCallback,
      cleanup,
    });

    this.emitPromptsChange();
  }

  private emitPromptsChange(): void {
    if (this.subscribers.size === 0) return;
    const snapshots = this.getPendingPrompts();
    for (const listener of Array.from(this.subscribers)) {
      try {
        listener(snapshots.map(cloneSnapshot));
      } catch (error) {
        this.log(`onPromptsChange listener threw: ${String(error)}`);
      }
    }
  }
}

export function createPermissionManager(options: PermissionManagerOptions): PermissionManager {
  return new PermissionManager(options);
}

// Compile-time structural check ensuring Electron's real `Session` and `WebContents`
// satisfy our injectable interfaces without runtime Electron imports.
type _AssertSessionAssignable = Session extends PermissionSessionLike ? true : never;
type _AssertWebContentsAssignable = WebContents extends PermissionWebContentsLike ? true : never;
const _typeCheckPassed: _AssertSessionAssignable & _AssertWebContentsAssignable = true;
void _typeCheckPassed;
