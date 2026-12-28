/**
 * Per-profile `chrome.webNavigation` lifecycle tracker and frame registry
 * for Tilde.
 *
 * Tracks per-tab/per-pane navigation events and frame metadata (`frameId: 0`
 * for main frame, positive integer IDs for subframes, `parentFrameId: -1` for
 * main frame), translates Electron `WebContents` navigation callbacks into
 * spec-compliant Chrome `webNavigation` events, and serves `getFrame` /
 * `getAllFrames`.
 *
 * - Zero top-level `electron` value imports (100% pure-Node testable).
 * - Strict per-profile isolation; rejects `SHELL_SESSION_PARTITION`.
 * - Automatic pruning on tab/pane removal and clean `dispose()`.
 */

import { SHELL_SESSION_PARTITION } from './extension-manager';

export type ChromeWebNavigationEventName =
  | 'webNavigation.onBeforeNavigate'
  | 'webNavigation.onCommitted'
  | 'webNavigation.onDOMContentLoaded'
  | 'webNavigation.onCompleted'
  | 'webNavigation.onErrorOccurred'
  | 'webNavigation.onHistoryStateUpdated'
  | 'webNavigation.onReferenceFragmentUpdated';

export type ChromeWebNavigationTransitionType =
  | 'link'
  | 'typed'
  | 'auto_bookmark'
  | 'auto_subframe'
  | 'manual_subframe'
  | 'generated'
  | 'start_page'
  | 'form_submit'
  | 'reload'
  | 'keyword'
  | 'keyword_generated';

export type ChromeWebNavigationFrameType = 'outermost_frame' | 'sub_frame';

export interface ChromeWebNavigationEventDetails {
  tabId: number;
  url: string;
  processId: number;
  frameId: number;
  parentFrameId: number;
  timeStamp: number;
  documentLifecycle: 'active';
  frameType: ChromeWebNavigationFrameType;
  transitionType?: ChromeWebNavigationTransitionType;
  transitionQualifiers?: string[];
  error?: string;
}

export interface ChromeWebNavigationFrameDetails {
  errorOccurred: boolean;
  processId: number;
  frameId: number;
  parentFrameId: number;
  url: string;
  documentLifecycle: 'active';
  frameType: ChromeWebNavigationFrameType;
}

export interface ChromeWebNavigationEvent {
  event: ChromeWebNavigationEventName;
  details: ChromeWebNavigationEventDetails;
}

export interface ChromeWebNavigationHookInput {
  tabId: number;
  url: string;
  processId?: number;
  /** Explicit Chrome frameId (`0` for main frame, `>= 1` for subframe). */
  frameId?: number;
  /** Explicit Chrome parentFrameId (`-1` for main frame, `>= 0` for subframe). */
  parentFrameId?: number;
  /** Electron navigation flags (used when explicit `frameId` is not supplied). */
  isMainFrame?: boolean;
  frameProcessId?: number;
  frameRoutingId?: number;
  parentProcessId?: number;
  parentRoutingId?: number;
  isInPlace?: boolean;
  transitionType?: ChromeWebNavigationTransitionType;
  transitionQualifiers?: string[];
  error?: string;
  errorCode?: number;
  isReferenceFragment?: boolean;
  timeStamp?: number;
}

export interface WebNavigationWebContentsLike {
  getURL?: () => string;
  getOSProcessId?: () => number;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface ChromeWebNavigationTrackerOptions {
  /** Owning profile identifier; `'tilde-shell'` is strictly rejected. */
  profileId?: string;
  /** Clock provider for deterministic testing (defaults to `Date.now`). */
  now?: () => number;
  /** Optional listener receiving every emitted `webNavigation.*` event. */
  onEvent?: (event: ChromeWebNavigationEvent) => void;
}

interface TrackedFrameState {
  frameId: number;
  parentFrameId: number;
  processId: number;
  url: string;
  errorOccurred: boolean;
  frameType: ChromeWebNavigationFrameType;
}

interface TabNavigationState {
  frames: Map<number, TrackedFrameState>;
  /** Maps Electron `(frameProcessId:frameRoutingId)` to stable Chrome subframe IDs. */
  routingToFrameId: Map<string, number>;
  nextSubFrameId: number;
  /** Deduplicates back-to-back `will-navigate` + `did-start-navigation` for the same frame & URL. */
  lastBeforeNavigateByFrame: Map<number, { url: string; timeStamp: number }>;
}

const BEFORE_NAVIGATE_DEDUPE_WINDOW_MS = 250;

function normalizeTabId(tabId: number): number {
  if (typeof tabId !== 'number' || !Number.isInteger(tabId) || tabId <= 0) {
    throw new Error(`Invalid tabId: ${String(tabId)}`);
  }
  return tabId;
}

function isReferenceFragmentChange(previousUrl: string | undefined, nextUrl: string): boolean {
  if (!previousUrl) return false;
  try {
    const prev = new URL(previousUrl);
    const next = new URL(nextUrl);
    return (
      prev.origin === next.origin &&
      prev.pathname === next.pathname &&
      prev.search === next.search &&
      prev.hash !== next.hash
    );
  } catch {
    const [prevBase, prevHash = ''] = previousUrl.split('#', 2);
    const [nextBase, nextHash = ''] = nextUrl.split('#', 2);
    return prevBase === nextBase && prevHash !== nextHash;
  }
}

function routingKey(processId: number | undefined, routingId: number | undefined): string | null {
  if (typeof routingId !== 'number' || !Number.isInteger(routingId) || routingId < 0) {
    return null;
  }
  const proc = typeof processId === 'number' && Number.isInteger(processId) ? processId : 0;
  return `${proc}:${routingId}`;
}

function toFrameSnapshot(frame: TrackedFrameState): ChromeWebNavigationFrameDetails {
  return {
    errorOccurred: frame.errorOccurred,
    processId: frame.processId,
    frameId: frame.frameId,
    parentFrameId: frame.parentFrameId,
    url: frame.url,
    documentLifecycle: 'active',
    frameType: frame.frameType,
  };
}

// ---------------------------------------------------------------------------
// ChromeWebNavigationTracker
// ---------------------------------------------------------------------------

export class ChromeWebNavigationTracker {
  readonly profileId?: string;
  private readonly now: () => number;
  private readonly tabs = new Map<number, TabNavigationState>();
  private readonly listeners = new Set<(event: ChromeWebNavigationEvent) => void>();
  private readonly attachedDetachers = new Map<number, Set<() => void>>();
  private disposed = false;

  constructor(options: ChromeWebNavigationTrackerOptions = {}) {
    if (options.profileId === SHELL_SESSION_PARTITION) {
      throw new Error(
        `Refusing to instantiate ChromeWebNavigationTracker for isolated shell partition "${SHELL_SESSION_PARTITION}".`,
      );
    }
    this.profileId = options.profileId;
    this.now = options.now ?? (() => Date.now());
    if (options.onEvent) {
      this.listeners.add(options.onEvent);
    }
  }

  /**
   * Hook called from Electron `will-navigate` -> emits `webNavigation.onBeforeNavigate`.
   */
  onWillNavigate(input: ChromeWebNavigationHookInput): ChromeWebNavigationEventDetails | null {
    return this.handleBeforeNavigate(input);
  }

  /**
   * Hook called from Electron `did-start-navigation` -> emits `webNavigation.onBeforeNavigate`.
   * Ignores in-place navigations (which emit via `onDidNavigateInPage`) and deduplicates
   * against an immediately preceding `onWillNavigate` for the same frame & URL.
   */
  onDidStartNavigation(input: ChromeWebNavigationHookInput): ChromeWebNavigationEventDetails | null {
    if (input.isInPlace) return null;
    return this.handleBeforeNavigate(input);
  }

  /**
   * Hook called from Electron `did-navigate` / `did-frame-navigate` -> emits
   * `webNavigation.onCommitted`. When the main frame commits a new document,
   * stale subframes from the previous document are pruned automatically.
   */
  onDidNavigate(input: ChromeWebNavigationHookInput): ChromeWebNavigationEventDetails {
    this.assertNotDisposed();
    const tabId = normalizeTabId(input.tabId);
    const tab = this.getOrCreateTab(tabId);
    const { frameId, parentFrameId, processId, frameType } = this.resolveFrameIdentity(tab, input);
    const timeStamp = input.timeStamp ?? this.now();

    if (frameId === 0) {
      // Main frame committed a new document: prune previous document's subframes.
      for (const existingFrameId of Array.from(tab.frames.keys())) {
        if (existingFrameId !== 0) {
          tab.frames.delete(existingFrameId);
        }
      }
      tab.routingToFrameId.clear();
    }

    tab.frames.set(frameId, {
      frameId,
      parentFrameId,
      processId,
      url: input.url,
      errorOccurred: false,
      frameType,
    });
    tab.lastBeforeNavigateByFrame.delete(frameId);

    const transitionType: ChromeWebNavigationTransitionType =
      input.transitionType ?? (frameId === 0 ? 'link' : 'auto_subframe');
    const details: ChromeWebNavigationEventDetails = {
      tabId,
      url: input.url,
      processId,
      frameId,
      parentFrameId,
      timeStamp,
      documentLifecycle: 'active',
      frameType,
      transitionType,
      transitionQualifiers: input.transitionQualifiers ? [...input.transitionQualifiers] : [],
    };
    this.emit('webNavigation.onCommitted', details);
    return details;
  }

  /**
   * Hook called from Electron `dom-ready` -> emits `webNavigation.onDOMContentLoaded`.
   */
  onDomReady(input: ChromeWebNavigationHookInput): ChromeWebNavigationEventDetails {
    this.assertNotDisposed();
    const tabId = normalizeTabId(input.tabId);
    const tab = this.getOrCreateTab(tabId);
    const { frameId, parentFrameId, processId, frameType } = this.resolveFrameIdentity(tab, input);
    const existing = tab.frames.get(frameId);
    const url = input.url || existing?.url || '';
    const timeStamp = input.timeStamp ?? this.now();

    tab.frames.set(frameId, {
      frameId,
      parentFrameId,
      processId: existing?.processId ?? processId,
      url,
      errorOccurred: existing?.errorOccurred ?? false,
      frameType,
    });

    const details: ChromeWebNavigationEventDetails = {
      tabId,
      url,
      processId: existing?.processId ?? processId,
      frameId,
      parentFrameId,
      timeStamp,
      documentLifecycle: 'active',
      frameType,
    };
    this.emit('webNavigation.onDOMContentLoaded', details);
    return details;
  }

  /**
   * Hook called from Electron `did-finish-load` / `did-frame-finish-load` ->
   * emits `webNavigation.onCompleted`.
   */
  onDidFinishLoad(input: ChromeWebNavigationHookInput): ChromeWebNavigationEventDetails {
    this.assertNotDisposed();
    const tabId = normalizeTabId(input.tabId);
    const tab = this.getOrCreateTab(tabId);
    const { frameId, parentFrameId, processId, frameType } = this.resolveFrameIdentity(tab, input);
    const existing = tab.frames.get(frameId);
    const url = input.url || existing?.url || '';
    const timeStamp = input.timeStamp ?? this.now();

    tab.frames.set(frameId, {
      frameId,
      parentFrameId,
      processId: existing?.processId ?? processId,
      url,
      errorOccurred: false,
      frameType,
    });

    const details: ChromeWebNavigationEventDetails = {
      tabId,
      url,
      processId: existing?.processId ?? processId,
      frameId,
      parentFrameId,
      timeStamp,
      documentLifecycle: 'active',
      frameType,
    };
    this.emit('webNavigation.onCompleted', details);
    return details;
  }

  /**
   * Hook called from Electron `did-fail-load` -> marks frame `errorOccurred = true`
   * and emits `webNavigation.onErrorOccurred`.
   */
  onDidFailLoad(input: ChromeWebNavigationHookInput): ChromeWebNavigationEventDetails {
    this.assertNotDisposed();
    const tabId = normalizeTabId(input.tabId);
    const tab = this.getOrCreateTab(tabId);
    const { frameId, parentFrameId, processId, frameType } = this.resolveFrameIdentity(tab, input);
    const existing = tab.frames.get(frameId);
    const url = input.url || existing?.url || '';
    const timeStamp = input.timeStamp ?? this.now();

    tab.frames.set(frameId, {
      frameId,
      parentFrameId,
      processId: existing?.processId ?? processId,
      url,
      errorOccurred: true,
      frameType,
    });
    tab.lastBeforeNavigateByFrame.delete(frameId);

    const errorString =
      input.error && input.error.trim().length > 0
        ? input.error.trim()
        : typeof input.errorCode === 'number'
          ? `net::ERR_FAILED (${input.errorCode})`
          : 'net::ERR_FAILED';

    const details: ChromeWebNavigationEventDetails = {
      tabId,
      url,
      processId: existing?.processId ?? processId,
      frameId,
      parentFrameId,
      timeStamp,
      documentLifecycle: 'active',
      frameType,
      error: errorString,
    };
    this.emit('webNavigation.onErrorOccurred', details);
    return details;
  }

  /**
   * Hook called from Electron `did-navigate-in-page` -> classifies hash-only
   * fragment updates (`onReferenceFragmentUpdated`) vs History API updates
   * (`onHistoryStateUpdated`).
   */
  onDidNavigateInPage(input: ChromeWebNavigationHookInput): ChromeWebNavigationEventDetails {
    this.assertNotDisposed();
    const tabId = normalizeTabId(input.tabId);
    const tab = this.getOrCreateTab(tabId);
    const { frameId, parentFrameId, processId, frameType } = this.resolveFrameIdentity(tab, input);
    const existing = tab.frames.get(frameId);
    const previousUrl = existing?.url;
    const timeStamp = input.timeStamp ?? this.now();

    const isFragment =
      typeof input.isReferenceFragment === 'boolean'
        ? input.isReferenceFragment
        : isReferenceFragmentChange(previousUrl, input.url);

    tab.frames.set(frameId, {
      frameId,
      parentFrameId,
      processId: existing?.processId ?? processId,
      url: input.url,
      errorOccurred: false,
      frameType,
    });

    const transitionType: ChromeWebNavigationTransitionType =
      input.transitionType ?? (frameId === 0 ? 'link' : 'auto_subframe');
    const details: ChromeWebNavigationEventDetails = {
      tabId,
      url: input.url,
      processId: existing?.processId ?? processId,
      frameId,
      parentFrameId,
      timeStamp,
      documentLifecycle: 'active',
      frameType,
      transitionType,
      transitionQualifiers: input.transitionQualifiers ? [...input.transitionQualifiers] : [],
    };
    const eventName: ChromeWebNavigationEventName = isFragment
      ? 'webNavigation.onReferenceFragmentUpdated'
      : 'webNavigation.onHistoryStateUpdated';
    this.emit(eventName, details);
    return details;
  }

  /**
   * Attaches directly to an Electron `WebContents`-like emitter for `tabId`,
   * forwarding all navigation lifecycle events and cleaning up on `destroyed`.
   */
  attachWebContents(tabId: number, webContents: WebNavigationWebContentsLike): () => void {
    this.assertNotDisposed();
    const normalizedTabId = normalizeTabId(tabId);
    const getProcId = (): number => {
      try {
        const pid = webContents.getOSProcessId?.();
        return typeof pid === 'number' && Number.isFinite(pid) ? pid : -1;
      } catch {
        return -1;
      }
    };
    const getUrl = (): string => {
      try {
        return webContents.getURL?.() ?? '';
      } catch {
        return '';
      }
    };

    const handleWillNavigate = (_event: unknown, url: unknown): void => {
      if (typeof url !== 'string') return;
      this.onWillNavigate({
        tabId: normalizedTabId,
        url,
        isMainFrame: true,
        processId: getProcId(),
      });
    };

    const handleDidStartNavigation = (
      _event: unknown,
      url: unknown,
      isInPlace: unknown,
      isMainFrame: unknown,
      frameProcessId: unknown,
      frameRoutingId: unknown,
    ): void => {
      if (typeof url !== 'string') return;
      this.onDidStartNavigation({
        tabId: normalizedTabId,
        url,
        isInPlace: Boolean(isInPlace),
        isMainFrame: isMainFrame !== false,
        processId: typeof frameProcessId === 'number' ? frameProcessId : getProcId(),
        frameProcessId: typeof frameProcessId === 'number' ? frameProcessId : undefined,
        frameRoutingId: typeof frameRoutingId === 'number' ? frameRoutingId : undefined,
      });
    };

    const handleDidNavigate = (_event: unknown, url: unknown): void => {
      if (typeof url !== 'string') return;
      this.onDidNavigate({
        tabId: normalizedTabId,
        url,
        isMainFrame: true,
        processId: getProcId(),
      });
    };

    const handleDidFrameNavigate = (
      _event: unknown,
      url: unknown,
      _httpResponseCode: unknown,
      _httpStatusText: unknown,
      isMainFrame: unknown,
      frameProcessId: unknown,
      frameRoutingId: unknown,
    ): void => {
      if (typeof url !== 'string' || isMainFrame === true) return;
      this.onDidNavigate({
        tabId: normalizedTabId,
        url,
        isMainFrame: false,
        processId: typeof frameProcessId === 'number' ? frameProcessId : getProcId(),
        frameProcessId: typeof frameProcessId === 'number' ? frameProcessId : undefined,
        frameRoutingId: typeof frameRoutingId === 'number' ? frameRoutingId : undefined,
      });
    };

    const handleDomReady = (): void => {
      this.onDomReady({
        tabId: normalizedTabId,
        url: getUrl(),
        isMainFrame: true,
        processId: getProcId(),
      });
    };

    const handleDidFinishLoad = (): void => {
      this.onDidFinishLoad({
        tabId: normalizedTabId,
        url: getUrl(),
        isMainFrame: true,
        processId: getProcId(),
      });
    };

    const handleDidFrameFinishLoad = (
      _event: unknown,
      isMainFrame: unknown,
      frameProcessId: unknown,
      frameRoutingId: unknown,
    ): void => {
      if (isMainFrame === true) return;
      this.onDidFinishLoad({
        tabId: normalizedTabId,
        url: '',
        isMainFrame: false,
        processId: typeof frameProcessId === 'number' ? frameProcessId : getProcId(),
        frameProcessId: typeof frameProcessId === 'number' ? frameProcessId : undefined,
        frameRoutingId: typeof frameRoutingId === 'number' ? frameRoutingId : undefined,
      });
    };

    const handleDidFailLoad = (
      _event: unknown,
      errorCode: unknown,
      errorDescription: unknown,
      validatedURL: unknown,
      isMainFrame: unknown,
      frameProcessId: unknown,
      frameRoutingId: unknown,
    ): void => {
      this.onDidFailLoad({
        tabId: normalizedTabId,
        url: typeof validatedURL === 'string' ? validatedURL : getUrl(),
        isMainFrame: isMainFrame !== false,
        processId: typeof frameProcessId === 'number' ? frameProcessId : getProcId(),
        frameProcessId: typeof frameProcessId === 'number' ? frameProcessId : undefined,
        frameRoutingId: typeof frameRoutingId === 'number' ? frameRoutingId : undefined,
        errorCode: typeof errorCode === 'number' ? errorCode : undefined,
        error: typeof errorDescription === 'string' ? errorDescription : undefined,
      });
    };

    const handleDidNavigateInPage = (
      _event: unknown,
      url: unknown,
      isMainFrame: unknown,
      frameProcessId: unknown,
      frameRoutingId: unknown,
    ): void => {
      if (typeof url !== 'string') return;
      this.onDidNavigateInPage({
        tabId: normalizedTabId,
        url,
        isMainFrame: isMainFrame !== false,
        processId: typeof frameProcessId === 'number' ? frameProcessId : getProcId(),
        frameProcessId: typeof frameProcessId === 'number' ? frameProcessId : undefined,
        frameRoutingId: typeof frameRoutingId === 'number' ? frameRoutingId : undefined,
      });
    };

    const handleDestroyed = (): void => {
      this.removeTab(normalizedTabId);
    };

    const bindings: Array<[string, (...args: unknown[]) => void]> = [
      ['will-navigate', handleWillNavigate],
      ['did-start-navigation', handleDidStartNavigation],
      ['did-navigate', handleDidNavigate],
      ['did-frame-navigate', handleDidFrameNavigate],
      ['dom-ready', handleDomReady],
      ['did-finish-load', handleDidFinishLoad],
      ['did-frame-finish-load', handleDidFrameFinishLoad],
      ['did-fail-load', handleDidFailLoad],
      ['did-navigate-in-page', handleDidNavigateInPage],
      ['destroyed', handleDestroyed],
    ];

    for (const [event, handler] of bindings) {
      webContents.on(event, handler);
    }

    let detached = false;
    const detach = (): void => {
      if (detached) return;
      detached = true;
      for (const [event, handler] of bindings) {
        if (typeof webContents.off === 'function') {
          webContents.off(event, handler);
        } else if (typeof webContents.removeListener === 'function') {
          webContents.removeListener(event, handler);
        }
      }
      this.attachedDetachers.get(normalizedTabId)?.delete(detach);
    };

    let detachers = this.attachedDetachers.get(normalizedTabId);
    if (!detachers) {
      detachers = new Set();
      this.attachedDetachers.set(normalizedTabId, detachers);
    }
    detachers.add(detach);
    return detach;
  }

  /** Implements `chrome.webNavigation.getFrame({ tabId, frameId })`. */
  getFrame(details: { tabId: number; frameId: number }): ChromeWebNavigationFrameDetails | null {
    if (this.disposed) return null;
    if (typeof details?.tabId !== 'number' || typeof details?.frameId !== 'number') {
      return null;
    }
    const tab = this.tabs.get(details.tabId);
    if (!tab) return null;
    const frame = tab.frames.get(details.frameId);
    return frame ? toFrameSnapshot(frame) : null;
  }

  /** Implements `chrome.webNavigation.getAllFrames({ tabId })`. */
  getAllFrames(details: { tabId: number }): ChromeWebNavigationFrameDetails[] | null {
    if (this.disposed) return null;
    if (typeof details?.tabId !== 'number') return null;
    const tab = this.tabs.get(details.tabId);
    if (!tab) return null;
    return Array.from(tab.frames.values())
      .sort((a, b) => a.frameId - b.frameId)
      .map(toFrameSnapshot);
  }

  /** Prunes all tracked navigation and frame state when a tab/pane closes. */
  removeTab(tabId: number): boolean {
    const detachers = this.attachedDetachers.get(tabId);
    if (detachers) {
      for (const detach of Array.from(detachers)) {
        try {
          detach();
        } catch {
          // ignore
        }
      }
      this.attachedDetachers.delete(tabId);
    }
    return this.tabs.delete(tabId);
  }

  /** Alias of `removeTab(tabId)` for consistency across runtime stores. */
  clearTab(tabId: number): boolean {
    return this.removeTab(tabId);
  }

  subscribe(listener: (event: ChromeWebNavigationEvent) => void): () => void {
    if (this.disposed) return () => undefined;
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const detachers of this.attachedDetachers.values()) {
      for (const detach of Array.from(detachers)) {
        try {
          detach();
        } catch {
          // ignore
        }
      }
    }
    this.attachedDetachers.clear();
    this.tabs.clear();
    this.listeners.clear();
  }

  // ---------------------------------------------------------------- internals

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error('ChromeWebNavigationTracker has been disposed.');
    }
  }

  private getOrCreateTab(tabId: number): TabNavigationState {
    let tab = this.tabs.get(tabId);
    if (!tab) {
      tab = {
        frames: new Map(),
        routingToFrameId: new Map(),
        nextSubFrameId: 1,
        lastBeforeNavigateByFrame: new Map(),
      };
      this.tabs.set(tabId, tab);
    }
    return tab;
  }

  private handleBeforeNavigate(
    input: ChromeWebNavigationHookInput,
  ): ChromeWebNavigationEventDetails | null {
    this.assertNotDisposed();
    const tabId = normalizeTabId(input.tabId);
    const tab = this.getOrCreateTab(tabId);
    const { frameId, parentFrameId, processId, frameType } = this.resolveFrameIdentity(tab, input);
    const timeStamp = input.timeStamp ?? this.now();

    const prev = tab.lastBeforeNavigateByFrame.get(frameId);
    if (
      prev &&
      prev.url === input.url &&
      Math.abs(timeStamp - prev.timeStamp) <= BEFORE_NAVIGATE_DEDUPE_WINDOW_MS
    ) {
      return null;
    }
    tab.lastBeforeNavigateByFrame.set(frameId, { url: input.url, timeStamp });

    if (!tab.frames.has(frameId)) {
      tab.frames.set(frameId, {
        frameId,
        parentFrameId,
        processId,
        url: input.url,
        errorOccurred: false,
        frameType,
      });
    }

    const details: ChromeWebNavigationEventDetails = {
      tabId,
      url: input.url,
      processId,
      frameId,
      parentFrameId,
      timeStamp,
      documentLifecycle: 'active',
      frameType,
    };
    this.emit('webNavigation.onBeforeNavigate', details);
    return details;
  }

  private resolveFrameIdentity(
    tab: TabNavigationState,
    input: ChromeWebNavigationHookInput,
  ): {
    frameId: number;
    parentFrameId: number;
    processId: number;
    frameType: ChromeWebNavigationFrameType;
  } {
    const processId =
      typeof input.processId === 'number' && Number.isInteger(input.processId)
        ? input.processId
        : typeof input.frameProcessId === 'number' && Number.isInteger(input.frameProcessId)
          ? input.frameProcessId
          : -1;

    const isMain =
      input.frameId === 0 ||
      (input.frameId === undefined && input.isMainFrame !== false);

    if (isMain) {
      return {
        frameId: 0,
        parentFrameId: -1,
        processId,
        frameType: 'outermost_frame',
      };
    }

    let frameId: number;
    if (typeof input.frameId === 'number' && Number.isInteger(input.frameId) && input.frameId > 0) {
      frameId = input.frameId;
      if (frameId >= tab.nextSubFrameId) {
        tab.nextSubFrameId = frameId + 1;
      }
      const key = routingKey(input.frameProcessId ?? processId, input.frameRoutingId);
      if (key) tab.routingToFrameId.set(key, frameId);
    } else {
      const key = routingKey(input.frameProcessId ?? processId, input.frameRoutingId);
      if (key && tab.routingToFrameId.has(key)) {
        frameId = tab.routingToFrameId.get(key)!;
      } else {
        frameId = tab.nextSubFrameId++;
        if (key) tab.routingToFrameId.set(key, frameId);
      }
    }

    let parentFrameId = 0;
    if (
      typeof input.parentFrameId === 'number' &&
      Number.isInteger(input.parentFrameId) &&
      input.parentFrameId >= 0
    ) {
      parentFrameId = input.parentFrameId;
    } else {
      const parentKey = routingKey(input.parentProcessId ?? processId, input.parentRoutingId);
      if (parentKey && tab.routingToFrameId.has(parentKey)) {
        parentFrameId = tab.routingToFrameId.get(parentKey)!;
      }
    }

    return {
      frameId,
      parentFrameId,
      processId,
      frameType: 'sub_frame',
    };
  }

  private emit(
    event: ChromeWebNavigationEventName,
    details: ChromeWebNavigationEventDetails,
  ): void {
    const payload: ChromeWebNavigationEvent = { event, details };
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(payload);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }
}
