/**
 * Origin-locked Chrome Web Store IPC verification & unified per-window
 * extension install coordinator.
 *
 * Pure-Node testable (zero top-level `electron` value imports):
 * - Enforces strict top-level `https://chromewebstore.google.com` origin and
 *   main-frame verification on every `IPC_CHANNELS.webstore.*` request.
 * - Coordinates `WorkspaceSnapshot.pendingExtensionInstall` across BOTH:
 *   1. Shell triggers (`pane-header` pill / `extensions-manager` input):
 *      `fetching` -> `confirm` -> `installing` -> clear + toast (or `error`).
 *   2. Web Store shim triggers (`beginInstallWithManifest3` + `completeInstall`):
 *      `confirm` -> resolves `beginInstallWithManifest3` (`''` or `'user_cancelled'`) ->
 *      `completeInstall` downloads/verifies CRX (`installing`) -> installs into the
 *      owning profile's `ExtensionManager` -> clear + toast (or `error`).
 * - Guarantees deterministic cleanup of temporary staging directories and active
 *   fetch `AbortController`s across confirm, cancel, error, timeout, and window close.
 */

import type {
  ExtensionItemSnapshot,
  ExtensionPermissionSummary,
  WebStoreInstallPromptSnapshot,
  WebStoreInstallResult,
  WebStoreInstallSource,
} from '../../shared/contract';
import type { ChromeManagementExtensionInfo, ExtensionLifecycleEvent, ExtensionManager } from './extension-manager';
import {
  downloadChromeWebStoreCrx,
  inspectWebStoreCrx,
  inspectWebStoreManifestInput,
  normalizeChromeExtensionId,
  parseChromeWebStoreTarget,
  WebStoreError,
  type DownloadChromeWebStoreCrxOptions,
  type DownloadChromeWebStoreCrxResult,
  type WebStoreCrxInspection,
} from './webstore';

export const CHROME_WEBSTORE_ORIGIN = 'https://chromewebstore.google.com';

const DEFAULT_API_APPROVAL_TTL_MS = 60_000;

export interface WebStoreIpcFrameLike {
  url?: string;
}

export interface WebStoreIpcSenderLike {
  mainFrame?: WebStoreIpcFrameLike | null;
  getURL?: () => string;
}

export interface WebStoreIpcEventLike {
  sender?: WebStoreIpcSenderLike | null;
  senderFrame?: WebStoreIpcFrameLike | null;
}

export type WebStoreSenderRejectionReason =
  | 'missing-sender'
  | 'subframe'
  | 'invalid-url'
  | 'disallowed-origin';

export interface WebStoreSenderVerificationResult {
  ok: boolean;
  reason?: WebStoreSenderRejectionReason;
  origin?: string;
}

/**
 * Returns true strictly when `rawUrl` parses to the exact origin
 * `https://chromewebstore.google.com` (default HTTPS port only).
 */
export function isChromeWebStoreOrigin(rawUrl: string | null | undefined): boolean {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      parsed.protocol === 'https:' &&
      parsed.hostname === 'chromewebstore.google.com' &&
      parsed.port === '' &&
      parsed.origin === CHROME_WEBSTORE_ORIGIN
    );
  } catch {
    return false;
  }
}

/**
 * Verifies that an Electron `IpcMainInvokeEvent` originated strictly from the
 * top-level main frame (`event.senderFrame === event.sender.mainFrame`) loaded
 * at `https://chromewebstore.google.com`.
 */
export function verifyChromeWebStoreIpcEvent(
  event: WebStoreIpcEventLike | null | undefined,
): WebStoreSenderVerificationResult {
  if (!event || !event.sender || !event.senderFrame) {
    return { ok: false, reason: 'missing-sender' };
  }
  const mainFrame = event.sender.mainFrame;
  if (!mainFrame || event.senderFrame !== mainFrame) {
    return { ok: false, reason: 'subframe' };
  }
  const frameUrl = typeof event.senderFrame.url === 'string' ? event.senderFrame.url.trim() : '';
  if (!frameUrl) {
    return { ok: false, reason: 'invalid-url' };
  }
  let parsedFrameUrl: URL;
  try {
    parsedFrameUrl = new URL(frameUrl);
  } catch {
    return { ok: false, reason: 'invalid-url' };
  }
  if (
    parsedFrameUrl.protocol !== 'https:' ||
    parsedFrameUrl.hostname !== 'chromewebstore.google.com' ||
    parsedFrameUrl.port !== '' ||
    parsedFrameUrl.origin !== CHROME_WEBSTORE_ORIGIN
  ) {
    return { ok: false, reason: 'disallowed-origin', origin: parsedFrameUrl.origin };
  }

  if (typeof event.sender.getURL === 'function') {
    const senderUrl = event.sender.getURL();
    if (typeof senderUrl === 'string' && senderUrl.trim().length > 0) {
      if (!isChromeWebStoreOrigin(senderUrl)) {
        return { ok: false, reason: 'disallowed-origin', origin: senderUrl };
      }
    }
  }

  return { ok: true, origin: CHROME_WEBSTORE_ORIGIN };
}

/**
 * Throws a descriptive error if `event` is not from a top-level
 * `https://chromewebstore.google.com` main frame.
 */
export function assertChromeWebStoreIpcEvent(
  event: WebStoreIpcEventLike | null | undefined,
): void {
  const result = verifyChromeWebStoreIpcEvent(event);
  if (!result.ok) {
    throw new Error(`Rejected Chrome Web Store IPC (${result.reason ?? 'unauthorized'})`);
  }
}

export interface WebStoreManagementEventPayload {
  kind: ExtensionLifecycleEvent['kind'];
  extensionId: string;
  info: ChromeManagementExtensionInfo;
}

export function toWebStoreManagementEventPayload(
  event: ExtensionLifecycleEvent,
): WebStoreManagementEventPayload {
  return {
    kind: event.kind,
    extensionId: event.extensionId,
    info: event.managementInfo,
  };
}

export type WebStoreInjectableDownloadOptions = Omit<
  DownloadChromeWebStoreCrxOptions,
  'signal' | 'onProgress'
>;

export interface WebStoreInstallCoordinatorOptions {
  extensionManager?: Pick<
    ExtensionManager,
    'getExtensionById' | 'installFromStagedCrx' | 'getWebStoreStatus'
  > | null;
  getProfileName?: () => string;
  onPromptChange: (prompt: WebStoreInstallPromptSnapshot | null) => void;
  onToast?: (message: string, tone: 'neutral' | 'success' | 'warning' | 'error') => void;
  downloadOptions?: WebStoreInjectableDownloadOptions | null;
  stagingParentDir?: string;
  approvalTtlMs?: number;
  now?: () => number;
  downloadCrx?: (
    extensionIdOrUrl: string,
    options?: DownloadChromeWebStoreCrxOptions,
  ) => Promise<DownloadChromeWebStoreCrxResult>;
  inspectCrx?: typeof inspectWebStoreCrx;
  log?: (message: string) => void;
}

export interface StartShellWebStoreInstallOptions {
  source?: WebStoreInstallSource;
  paneId?: string | null;
}

export interface BeginWebStoreApiInstallInput {
  id: string;
  manifest: string | Record<string, unknown>;
  localizedName?: string;
  iconUrl?: string;
  paneId?: string | null;
}

interface ApprovedApiInstallEntry {
  requestId: string;
  extensionId: string;
  name: string;
  version?: string;
  description?: string;
  iconDataUrl?: string | null;
  permissions: ExtensionPermissionSummary[];
  hostPermissions: string[];
  paneId?: string | null;
  approvedAt: number;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout> | null;
}

interface ActiveInstallSession {
  requestId: string;
  mode: 'shell' | 'webstore-api';
  prompt: WebStoreInstallPromptSnapshot;
  abortController: AbortController | null;
  stagedDir: string | null;
  cleanupStaged: (() => void) | null;
  committing: boolean;
  cancelled: boolean;
  /** Resolves the top-level `startShellInstall` call once the flow finishes or cancels. */
  resolveShell?: (result: WebStoreInstallResult) => void;
  /** Resolves the pending `beginInstallWithManifest3` call (`''` or `'user_cancelled'`). */
  resolveApiBegin?: (code: string) => void;
}

function sanitizePromptIconUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512_000) return null;
  if (trimmed.startsWith('data:image/')) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {
    return null;
  }
  return null;
}

function humanizeSlug(slug: string | undefined): string | null {
  if (!slug) return null;
  const words = slug
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!words) return null;
  return words.replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function errorMessageOf(error: unknown, fallback: string): string {
  if (error instanceof WebStoreError && error.message.trim()) {
    return error.message.trim();
  }
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }
  const text = typeof error === 'string' ? error.trim() : '';
  return text || fallback;
}

function isAbortedError(error: unknown, controller: AbortController | null): boolean {
  if (controller?.signal.aborted) return true;
  if (error instanceof WebStoreError && error.code === 'ABORTED') return true;
  if (error instanceof Error && error.name === 'AbortError') return true;
  return false;
}

export class WebStoreInstallCoordinator {
  private readonly extensionManager?: Pick<
    ExtensionManager,
    'getExtensionById' | 'installFromStagedCrx' | 'getWebStoreStatus'
  > | null;
  private readonly getProfileName: () => string;
  private readonly onPromptChange: (prompt: WebStoreInstallPromptSnapshot | null) => void;
  private readonly onToast?: (
    message: string,
    tone: 'neutral' | 'success' | 'warning' | 'error',
  ) => void;
  private readonly stagingParentDir?: string;
  private readonly approvalTtlMs: number;
  private readonly now: () => number;
  private readonly downloadCrx: (
    extensionIdOrUrl: string,
    options?: DownloadChromeWebStoreCrxOptions,
  ) => Promise<DownloadChromeWebStoreCrxResult>;
  private readonly inspectCrx: typeof inspectWebStoreCrx;
  private readonly log: (message: string) => void;

  private downloadOptions: WebStoreInjectableDownloadOptions | null;
  private activeSession: ActiveInstallSession | null = null;
  private readonly approvedApiInstalls = new Map<string, ApprovedApiInstallEntry>();
  private requestSeq = 0;
  private disposed = false;

  constructor(options: WebStoreInstallCoordinatorOptions) {
    this.extensionManager = options.extensionManager;
    this.getProfileName = options.getProfileName ?? (() => 'Personal');
    this.onPromptChange = options.onPromptChange;
    this.onToast = options.onToast;
    this.downloadOptions = options.downloadOptions ? { ...options.downloadOptions } : null;
    this.stagingParentDir = options.stagingParentDir;
    this.approvalTtlMs = options.approvalTtlMs ?? DEFAULT_API_APPROVAL_TTL_MS;
    this.now = options.now ?? (() => Date.now());
    this.downloadCrx = options.downloadCrx ?? downloadChromeWebStoreCrx;
    this.inspectCrx = options.inspectCrx ?? inspectWebStoreCrx;
    this.log = options.log ?? (() => undefined);
  }

  /** Overrides Omaha CRX download options (e.g. injectable `fetchImpl` for offline tests). */
  setDownloadOptions(options: WebStoreInjectableDownloadOptions | null): void {
    this.downloadOptions = options ? { ...options } : null;
  }

  getPrompt(): WebStoreInstallPromptSnapshot | null {
    return this.activeSession ? this.clonePrompt(this.activeSession.prompt) : null;
  }

  hasPendingPrompt(): boolean {
    return this.activeSession !== null;
  }

  isActiveCancellable(): boolean {
    const session = this.activeSession;
    if (!session) return false;
    if (session.prompt.stage !== 'installing') return true;
    return !session.committing && session.abortController !== null;
  }

  /**
   * Shell-triggered Chrome Web Store install (`pane-header` pill or
   * `extensions-manager` input). Streams CRX with live progress, verifies ID,
   * presents native confirmation sheet, and commits on user approval.
   */
  async startShellInstall(
    input: string,
    options: StartShellWebStoreInstallOptions = {},
  ): Promise<WebStoreInstallResult> {
    if (this.disposed) {
      return { ok: false, error: 'Window is closed.' };
    }
    if (!this.extensionManager) {
      return { ok: false, error: 'Extension manager is not initialized.' };
    }

    const parsed = parseChromeWebStoreTarget(input);
    if (!parsed) {
      return {
        ok: false,
        error: 'Enter a valid Chrome Web Store URL or 32-character extension ID.',
      };
    }

    const existing = this.extensionManager.getExtensionById(parsed.extensionId);
    if (existing) {
      return {
        ok: false,
        error: `"${existing.name}" is already installed.`,
      };
    }

    if (this.activeSession && this.activeSession.prompt.stage !== 'error') {
      return {
        ok: false,
        error: 'Another extension installation is already in progress.',
      };
    }
    if (this.activeSession?.prompt.stage === 'error') {
      this.clearSession(this.activeSession);
    }

    const requestId = this.nextRequestId();
    const source: WebStoreInstallSource =
      options.source === 'pane-header' || options.source === 'webstore-api'
        ? options.source
        : 'extensions-manager';
    const abortController = new AbortController();

    let resolveShell!: (result: WebStoreInstallResult) => void;
    const completionPromise = new Promise<WebStoreInstallResult>((resolve) => {
      resolveShell = resolve;
    });

    const session: ActiveInstallSession = {
      requestId,
      mode: 'shell',
      prompt: {
        requestId,
        extensionId: parsed.extensionId,
        source,
        stage: 'fetching',
        name: humanizeSlug(parsed.slug) ?? 'Chrome Extension',
        profileName: this.getProfileName(),
        permissions: [],
        hostPermissions: [],
        downloadedBytes: 0,
        totalBytes: null,
        percent: null,
        errorMessage: null,
        paneId: options.paneId ?? null,
      },
      abortController,
      stagedDir: null,
      cleanupStaged: null,
      committing: false,
      cancelled: false,
      resolveShell,
    };

    this.activeSession = session;
    this.emitPrompt();

    void this.runShellFetchAndInspect(session, parsed.extensionId, abortController);
    return completionPromise;
  }

  /**
   * Web Store shim step 1 (`chrome.webstorePrivate.beginInstallWithManifest3`):
   * immediately parses the provided manifest and opens the native confirmation
   * sheet. Resolves with `''` on user confirm, `'user_cancelled'` on cancel, or
   * a Chromium Web Store error code on validation/busy failure.
   */
  async beginWebStoreApiInstall(input: BeginWebStoreApiInstallInput): Promise<string> {
    if (this.disposed) return 'user_cancelled';
    if (!this.extensionManager) return 'unknown_error';

    const normalizedId = normalizeChromeExtensionId(input.id);
    if (!normalizedId) return 'invalid_id';

    if (this.activeSession && this.activeSession.prompt.stage !== 'error') {
      return 'install_in_progress';
    }
    if (this.activeSession?.prompt.stage === 'error') {
      this.clearSession(this.activeSession);
    }

    let inspection;
    try {
      inspection = inspectWebStoreManifestInput({
        id: normalizedId,
        manifest: input.manifest,
        localizedName: input.localizedName,
        iconUrl: input.iconUrl,
      });
    } catch (error) {
      if (error instanceof WebStoreError) {
        if (error.code === 'INVALID_TARGET') return 'invalid_id';
        if (error.code === 'INVALID_MANIFEST') return 'invalid_manifest';
      }
      return 'invalid_manifest';
    }

    const requestId = this.nextRequestId();

    return new Promise<string>((resolveApiBegin) => {
      const session: ActiveInstallSession = {
        requestId,
        mode: 'webstore-api',
        prompt: {
          requestId,
          extensionId: inspection.extensionId,
          source: 'webstore-api',
          stage: 'confirm',
          name: inspection.name,
          version: inspection.version || undefined,
          description: inspection.description || undefined,
          iconDataUrl: sanitizePromptIconUrl(inspection.iconUrl),
          profileName: this.getProfileName(),
          permissions: inspection.permissionSummaries,
          hostPermissions: inspection.hostPermissions,
          errorMessage: null,
          paneId: input.paneId ?? null,
        },
        abortController: null,
        stagedDir: null,
        cleanupStaged: null,
        committing: false,
        cancelled: false,
        resolveApiBegin,
      };

      this.activeSession = session;
      this.emitPrompt();
    });
  }

  /**
   * Web Store shim step 2 (`chrome.webstorePrivate.completeInstall`):
   * requires a prior user confirmation from `beginWebStoreApiInstall` for the
   * exact `expectedId`, then downloads, verifies, and installs the CRX into the
   * profile's `ExtensionManager`.
   */
  async completeWebStoreApiInstall(expectedId: string): Promise<WebStoreInstallResult> {
    if (this.disposed) {
      return { ok: false, cancelled: true, error: 'Window is closed.' };
    }
    if (!this.extensionManager) {
      return { ok: false, error: 'Extension manager is not initialized.' };
    }

    const normalizedId = normalizeChromeExtensionId(expectedId);
    if (!normalizedId) {
      return { ok: false, error: `Invalid Chrome Web Store extension ID: "${expectedId}"` };
    }

    const approval = this.consumeApprovedApiInstall(normalizedId);
    if (!approval) {
      return {
        ok: false,
        error: 'Extension installation was not confirmed by the user.',
      };
    }

    const abortController = new AbortController();
    let session = this.activeSession;
    if (
      !session ||
      session.mode !== 'webstore-api' ||
      session.prompt.extensionId !== normalizedId
    ) {
      session = {
        requestId: approval.requestId,
        mode: 'webstore-api',
        prompt: {
          requestId: approval.requestId,
          extensionId: normalizedId,
          source: 'webstore-api',
          stage: 'installing',
          name: approval.name,
          version: approval.version,
          description: approval.description,
          iconDataUrl: approval.iconDataUrl ?? null,
          profileName: this.getProfileName(),
          permissions: approval.permissions,
          hostPermissions: approval.hostPermissions,
          downloadedBytes: 0,
          totalBytes: null,
          percent: null,
          errorMessage: null,
          paneId: approval.paneId ?? null,
        },
        abortController,
        stagedDir: null,
        cleanupStaged: null,
        committing: false,
        cancelled: false,
      };
      this.activeSession = session;
    } else {
      session.abortController = abortController;
      session.prompt = {
        ...session.prompt,
        stage: 'installing',
        downloadedBytes: 0,
        totalBytes: null,
        percent: null,
        errorMessage: null,
      };
    }
    this.emitPrompt();

    let inspection: WebStoreCrxInspection | null = null;
    try {
      const downloaded = await this.downloadCrx(normalizedId, {
        ...(this.downloadOptions ?? {}),
        signal: abortController.signal,
        onProgress: (progress) => {
          if (this.activeSession !== session || session.cancelled) return;
          session.prompt = {
            ...session.prompt,
            downloadedBytes: progress.downloadedBytes,
            totalBytes: progress.totalBytes,
            percent: progress.percent,
          };
          this.emitPrompt();
        },
      });

      if (this.disposed || session.cancelled || this.activeSession !== session) {
        return { ok: false, cancelled: true, error: 'Installation cancelled.' };
      }

      inspection = this.inspectCrx(downloaded.buffer, {
        expectedId: normalizedId,
        ...(this.stagingParentDir ? { stagingParentDir: this.stagingParentDir } : {}),
      });
      session.stagedDir = inspection.stagedDir ?? null;
      session.cleanupStaged = inspection.cleanup;

      if (this.disposed || session.cancelled || this.activeSession !== session) {
        inspection.cleanup();
        return { ok: false, cancelled: true, error: 'Installation cancelled.' };
      }

      if (!inspection.stagedDir) {
        throw new WebStoreError('INVALID_CRX', 'Verified CRX staging directory is missing.');
      }

      session.committing = true;
      session.abortController = null;
      session.prompt = {
        ...session.prompt,
        name: inspection.name || session.prompt.name,
        version: inspection.version || session.prompt.version,
        iconDataUrl: inspection.iconDataUrl ?? session.prompt.iconDataUrl ?? null,
        downloadedBytes: undefined,
        totalBytes: undefined,
        percent: undefined,
      };
      this.emitPrompt();

      const installed = await this.extensionManager.installFromStagedCrx(inspection.stagedDir, {
        extensionId: normalizedId,
        source: 'webstore',
        enabled: true,
        pinned: true,
      });

      this.clearSession(session);
      this.onToast?.(`Installed "${installed.name}"`, 'success');
      return { ok: true, extension: installed };
    } catch (error) {
      if (inspection) {
        try {
          inspection.cleanup();
        } catch {
          // ignore
        }
      }
      if (session.cancelled || isAbortedError(error, abortController) || this.disposed) {
        if (this.activeSession === session) {
          this.clearSession(session);
        }
        return { ok: false, cancelled: true, error: 'Installation cancelled.' };
      }
      const message = errorMessageOf(error, 'Could not install extension from Chrome Web Store.');
      this.log(`completeInstall(${normalizedId}) failed: ${message}`);
      if (this.activeSession === session) {
        session.committing = false;
        session.abortController = null;
        this.runSessionCleanup(session);
        session.prompt = {
          ...session.prompt,
          stage: 'error',
          downloadedBytes: undefined,
          totalBytes: undefined,
          percent: undefined,
          errorMessage: message,
        };
        this.emitPrompt();
      }
      return { ok: false, error: message };
    } finally {
      if (inspection) {
        try {
          inspection.cleanup();
        } catch {
          // ignore
        }
      }
    }
  }

  /** Called from `#top-popover` when the user clicks "Add Extension". */
  async confirmInstall(requestId: string): Promise<WebStoreInstallResult> {
    const session = this.activeSession;
    if (this.disposed || !session || session.requestId !== requestId) {
      return { ok: false, error: 'Install request is no longer active.' };
    }
    if (session.prompt.stage !== 'confirm') {
      return { ok: false, error: 'Install request is not awaiting confirmation.' };
    }

    if (session.mode === 'webstore-api') {
      const extensionId = session.prompt.extensionId;
      const now = this.now();
      this.clearApprovedApiInstall(extensionId);
      const timer = setTimeout(() => {
        const entry = this.approvedApiInstalls.get(extensionId);
        if (entry && entry.requestId === requestId) {
          this.approvedApiInstalls.delete(extensionId);
          if (
            this.activeSession &&
            this.activeSession.requestId === requestId &&
            this.activeSession.mode === 'webstore-api' &&
            !this.activeSession.abortController &&
            !this.activeSession.committing
          ) {
            this.clearSession(this.activeSession);
          }
        }
      }, this.approvalTtlMs);
      if (typeof timer.unref === 'function') timer.unref();

      this.approvedApiInstalls.set(extensionId, {
        requestId,
        extensionId,
        name: session.prompt.name,
        version: session.prompt.version,
        description: session.prompt.description,
        iconDataUrl: session.prompt.iconDataUrl ?? null,
        permissions: [...session.prompt.permissions],
        hostPermissions: [...session.prompt.hostPermissions],
        paneId: session.prompt.paneId ?? null,
        approvedAt: now,
        expiresAt: now + this.approvalTtlMs,
        timer,
      });

      session.prompt = {
        ...session.prompt,
        stage: 'installing',
        downloadedBytes: 0,
        totalBytes: null,
        percent: null,
        errorMessage: null,
      };
      this.emitPrompt();

      const resolveApiBegin = session.resolveApiBegin;
      session.resolveApiBegin = undefined;
      resolveApiBegin?.('');
      return { ok: true };
    }

    // Shell trigger flow: commit the already-verified staged CRX directory.
    if (!this.extensionManager || !session.stagedDir) {
      const error = 'Extension package is no longer staged.';
      this.failShellSession(session, error);
      return { ok: false, error };
    }

    session.committing = true;
    session.prompt = {
      ...session.prompt,
      stage: 'installing',
      downloadedBytes: undefined,
      totalBytes: undefined,
      percent: undefined,
      errorMessage: null,
    };
    this.emitPrompt();

    let installed: ExtensionItemSnapshot;
    try {
      installed = await this.extensionManager.installFromStagedCrx(session.stagedDir, {
        extensionId: session.prompt.extensionId,
        source: 'webstore',
        enabled: true,
        pinned: true,
      });
    } catch (error) {
      const message = errorMessageOf(error, 'Could not install extension.');
      this.log(`confirmInstall(${session.prompt.extensionId}) failed: ${message}`);
      this.failShellSession(session, message);
      return { ok: false, error: message };
    }

    const resolveShell = session.resolveShell;
    session.resolveShell = undefined;
    this.clearSession(session);
    this.onToast?.(`Installed "${installed.name}"`, 'success');
    const result: WebStoreInstallResult = { ok: true, extension: installed };
    resolveShell?.(result);
    return result;
  }

  /** Called from `#top-popover` (or Escape) when the user cancels or closes the sheet. */
  cancelInstall(requestId: string): boolean {
    const session = this.activeSession;
    if (!session || session.requestId !== requestId) {
      return false;
    }
    if (session.committing) {
      return false;
    }

    session.cancelled = true;
    if (session.abortController) {
      try {
        session.abortController.abort();
      } catch {
        // ignore
      }
      session.abortController = null;
    }

    if (session.mode === 'webstore-api') {
      this.clearApprovedApiInstall(session.prompt.extensionId);
    }

    const resolveApiBegin = session.resolveApiBegin;
    session.resolveApiBegin = undefined;
    const resolveShell = session.resolveShell;
    session.resolveShell = undefined;

    this.clearSession(session);

    resolveApiBegin?.('user_cancelled');
    resolveShell?.({ ok: false, cancelled: true });
    return true;
  }

  /** Aborts active fetches, cleans up staged temp directories, and resolves pending callers. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    for (const entry of this.approvedApiInstalls.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    this.approvedApiInstalls.clear();

    const session = this.activeSession;
    if (!session) return;

    session.cancelled = true;
    if (session.abortController) {
      try {
        session.abortController.abort();
      } catch {
        // ignore
      }
      session.abortController = null;
    }

    const resolveApiBegin = session.resolveApiBegin;
    session.resolveApiBegin = undefined;
    const resolveShell = session.resolveShell;
    session.resolveShell = undefined;

    this.runSessionCleanup(session);
    this.activeSession = null;

    resolveApiBegin?.('user_cancelled');
    resolveShell?.({ ok: false, cancelled: true });
  }

  // --------------------------------------------------------------- internals

  private async runShellFetchAndInspect(
    session: ActiveInstallSession,
    extensionId: string,
    abortController: AbortController,
  ): Promise<void> {
    try {
      const downloaded = await this.downloadCrx(extensionId, {
        ...(this.downloadOptions ?? {}),
        signal: abortController.signal,
        onProgress: (progress) => {
          if (this.activeSession !== session || session.cancelled) return;
          session.prompt = {
            ...session.prompt,
            downloadedBytes: progress.downloadedBytes,
            totalBytes: progress.totalBytes,
            percent: progress.percent,
          };
          this.emitPrompt();
        },
      });

      if (this.disposed || session.cancelled || this.activeSession !== session) {
        return;
      }

      const inspection = this.inspectCrx(downloaded.buffer, {
        expectedId: extensionId,
        ...(this.stagingParentDir ? { stagingParentDir: this.stagingParentDir } : {}),
      });
      session.stagedDir = inspection.stagedDir ?? null;
      session.cleanupStaged = inspection.cleanup;
      session.abortController = null;

      if (this.disposed || session.cancelled || this.activeSession !== session) {
        this.runSessionCleanup(session);
        return;
      }

      session.prompt = {
        ...session.prompt,
        stage: 'confirm',
        name: inspection.name || session.prompt.name,
        version: inspection.version || undefined,
        description: inspection.description || undefined,
        iconDataUrl: inspection.iconDataUrl ?? null,
        permissions: inspection.permissionSummaries,
        hostPermissions: inspection.hostPermissions,
        downloadedBytes: undefined,
        totalBytes: undefined,
        percent: undefined,
        errorMessage: null,
      };
      this.emitPrompt();
    } catch (error) {
      if (session.cancelled || isAbortedError(error, abortController) || this.disposed) {
        if (this.activeSession === session) {
          const resolveShell = session.resolveShell;
          session.resolveShell = undefined;
          this.clearSession(session);
          resolveShell?.({ ok: false, cancelled: true });
        }
        return;
      }
      const message = errorMessageOf(error, 'Could not download extension from Chrome Web Store.');
      this.log(`startShellInstall(${extensionId}) failed: ${message}`);
      this.failShellSession(session, message);
    }
  }

  private failShellSession(session: ActiveInstallSession, message: string): void {
    session.committing = false;
    session.abortController = null;
    this.runSessionCleanup(session);
    const resolveShell = session.resolveShell;
    session.resolveShell = undefined;

    if (this.activeSession === session && !this.disposed) {
      session.prompt = {
        ...session.prompt,
        stage: 'error',
        downloadedBytes: undefined,
        totalBytes: undefined,
        percent: undefined,
        errorMessage: message,
      };
      this.emitPrompt();
    }
    resolveShell?.({ ok: false, error: message });
  }

  private clearSession(session: ActiveInstallSession): void {
    this.runSessionCleanup(session);
    if (this.activeSession === session) {
      this.activeSession = null;
      this.emitPrompt();
    }
  }

  private runSessionCleanup(session: ActiveInstallSession): void {
    const cleanup = session.cleanupStaged;
    session.cleanupStaged = null;
    session.stagedDir = null;
    if (cleanup) {
      try {
        cleanup();
      } catch {
        // Best-effort temp cleanup.
      }
    }
  }

  private consumeApprovedApiInstall(extensionId: string): ApprovedApiInstallEntry | null {
    const entry = this.approvedApiInstalls.get(extensionId);
    if (!entry) return null;
    this.approvedApiInstalls.delete(extensionId);
    if (entry.timer) clearTimeout(entry.timer);
    if (this.now() > entry.expiresAt) {
      return null;
    }
    return entry;
  }

  private clearApprovedApiInstall(extensionId: string): void {
    const entry = this.approvedApiInstalls.get(extensionId);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    this.approvedApiInstalls.delete(extensionId);
  }

  private nextRequestId(): string {
    this.requestSeq += 1;
    return `ws-install-${this.requestSeq}`;
  }

  private emitPrompt(): void {
    if (this.disposed) return;
    this.onPromptChange(this.getPrompt());
  }

  private clonePrompt(prompt: WebStoreInstallPromptSnapshot): WebStoreInstallPromptSnapshot {
    return {
      ...prompt,
      permissions: prompt.permissions.map((perm) => ({ ...perm })),
      hostPermissions: [...prompt.hostPermissions],
    };
  }
}
