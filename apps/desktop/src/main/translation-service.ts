/**
 * Main-process native page translation coordinator for Tilde.
 *
 * Architecture & invariants:
 * - Zero top-level Electron imports so the service is fully testable in pure Node
 *   and decoupled from Electron window/WebContents lifecycles.
 * - Uses an injectable `TranslationBackend` (defaulting to `TranslationHelperClient`
 *   from `./translation-helper`) and an injectable `PaneTranslationMessenger` for
 *   sending DOM commands to live pane preloads.
 * - Tracks per-pane `PaneTranslationState` across its full lifecycle
 *   (`idle` -> `detecting` -> `downloading-pack` -> `translating` -> `translated` | `error`),
 *   clearing state and cancelling in-flight requests on cross-document navigation,
 *   revert, or pane close.
 * - Maintains an in-memory bounded LRU translation cache keyed by
 *   `(sourceLang, targetLang, normalizedText)` so re-scrolling, toggling
 *   Replace <-> Bilingual, or reloading a page is instant.
 * - Coalesces and batches viewport-first block translation requests cleanly,
 *   deduplicating identical strings within each batch.
 * - Honors `translationPreferredLanguage`, `translationDefaultMode`,
 *   `translationNeverTranslateSites`, and `translationNeverTranslateLanguages`.
 */

import type {
  PaneTranslationState,
  TranslatePaneOptions,
  TranslationDisplayMode,
  TranslationLanguageOption,
  TranslationStatus,
} from '../shared/contract';
import {
  DEFAULT_TRANSLATION_PREFERRED_LANGUAGE,
  VALID_TRANSLATION_DISPLAY_MODES,
  normalizeNeverTranslateLanguages,
  normalizeNeverTranslateSites,
  normalizeTranslationLanguageBaseTag,
  normalizeTranslationPreferredLanguage,
  normalizeTranslationSiteHost,
  type SettingsStore,
  type TildeSettings as StoreTildeSettings,
  type TranslationSettings,
} from './storage/settings-store';
import {
  createTranslationHelperClient,
  isTranslationHelperError,
  type AvailabilityResult,
  type CheckAvailabilityOptions,
  type DetectLanguageOptions,
  type DetectLanguageResult,
  type ListLanguagesOptions,
  type ListLanguagesResult,
  type PrepareLanguageOptions,
  type PrepareLanguageResult,
  type SupportedLanguageInfo,
  type TranslateBatchOptions,
  type TranslateBatchResult,
  type TranslationHelperClientOptions,
  type TranslationRequestControl,
} from './translation-helper';

// ---------------------------------------------------------------------------
// Backend & Pane Messenger Contracts
// ---------------------------------------------------------------------------

/**
 * Injectable translation engine backend. `TranslationHelperClient` satisfies
 * this interface structurally.
 */
export interface TranslationBackend {
  detect(
    options: DetectLanguageOptions,
    control?: TranslationRequestControl,
  ): Promise<DetectLanguageResult>;
  listLanguages(
    options?: ListLanguagesOptions,
    control?: TranslationRequestControl,
  ): Promise<ListLanguagesResult>;
  checkAvailability(
    options: CheckAvailabilityOptions,
    control?: TranslationRequestControl,
  ): Promise<AvailabilityResult>;
  prepare(
    options: PrepareLanguageOptions,
    control?: TranslationRequestControl,
  ): Promise<PrepareLanguageResult>;
  translate(
    options: TranslateBatchOptions,
    control?: TranslationRequestControl,
  ): Promise<TranslateBatchResult>;
  cancelScope(scopeId: string, reason?: string): number;
  cancelAll?(reason?: string): number;
  dispose(): void;
}

export interface PaneTranslationExtractSampleCommand {
  requestId?: string;
  force?: boolean;
}

export interface PaneTranslationSampleReport {
  url: string;
  htmlLang: string | null;
  sampleText: string;
  requestId?: string;
  isSpaNavigation?: boolean;
}

export interface PaneTranslationStartCommand {
  sessionId: string;
  sourceLanguage: string | null;
  targetLanguage: string;
  mode: TranslationDisplayMode;
}

export interface PaneTranslationBlockInput {
  id: string;
  text: string;
  inViewport: boolean;
}

export interface PaneTranslationBlocksExtractedPayload {
  sessionId: string;
  url?: string;
  blocks: PaneTranslationBlockInput[];
  totalDiscoveredBlocks: number;
}

export interface PaneTranslationAppliedBlock {
  id: string;
  translatedText: string;
}

export interface PaneTranslationApplyBatchCommand {
  sessionId: string;
  mode: TranslationDisplayMode;
  translations: PaneTranslationAppliedBlock[];
  sourceLanguage: string | null;
  targetLanguage: string;
}

export interface PaneTranslationSetModeCommand {
  sessionId?: string;
  mode: TranslationDisplayMode;
}

export interface PaneTranslationRevertCommand {
  sessionId?: string;
}

export interface PaneTranslationStatusUpdatePayload {
  sessionId: string;
  translatedBlockCount: number;
  totalBlockCount: number;
  done?: boolean;
  error?: string | null;
}

/**
 * Decoupled pane IPC dispatcher so `TranslationService` never imports Electron.
 */
export interface PaneTranslationMessenger {
  sendExtractSample(paneId: string, payload: PaneTranslationExtractSampleCommand): void;
  sendStart(paneId: string, payload: PaneTranslationStartCommand): void;
  sendApplyBatch(paneId: string, payload: PaneTranslationApplyBatchCommand): void;
  sendSetMode(paneId: string, payload: PaneTranslationSetModeCommand): void;
  sendRevert(paneId: string, payload: PaneTranslationRevertCommand): void;
}

// ---------------------------------------------------------------------------
// Configuration & Normalization Helpers
// ---------------------------------------------------------------------------

export interface TranslationServiceConfig {
  preferredLanguage: string;
  defaultMode: TranslationDisplayMode;
  neverTranslateSites: string[];
  neverTranslateLanguages: string[];
}

/**
 * Accepts either nested `TranslationSettings` keys or flat `TildeSettings`
 * contract keys (`translationPreferredLanguage`, etc.).
 */
export interface TranslationServiceConfigPatch {
  preferredLanguage?: string;
  defaultMode?: TranslationDisplayMode;
  neverTranslateSites?: readonly string[];
  neverTranslateLanguages?: readonly string[];
  translationPreferredLanguage?: string;
  translationDefaultMode?: TranslationDisplayMode;
  translationNeverTranslateSites?: readonly string[];
  translationNeverTranslateLanguages?: readonly string[];
}

export type TranslationStateChangeListener = (
  paneId: string | null,
  state: PaneTranslationState | null,
) => void;

export interface TranslationCacheOptions {
  /** Maximum cached entries (default: 4000). */
  maxEntries?: number;
  /** Approximate UTF-16 character budget across keys + values (default: 2_000_000). */
  maxChars?: number;
}

export interface TranslationCacheStats {
  size: number;
  maxEntries: number;
  chars: number;
  maxChars: number;
  hits: number;
  misses: number;
  evictions: number;
}

export interface TranslationServiceOptions {
  /** Injectable backend (defaults to a newly created `TranslationHelperClient`). */
  backend?: TranslationBackend;
  /** Dispose `backend` on `TranslationService.dispose()` (defaults to `true` when created internally, `false` when injected). */
  disposeBackend?: boolean;
  /** Options forwarded when creating the default `TranslationHelperClient`. */
  helperOptions?: TranslationHelperClientOptions;
  /** Optional `SettingsStore` to stay synchronized with persisted translation preferences. */
  settingsStore?: SettingsStore;
  /** Initial standalone translation preferences (used when `settingsStore` is omitted or to override defaults). */
  config?: TranslationServiceConfigPatch;
  /** Optional pane IPC messenger for driving isolated-world preload translators. */
  paneMessenger?: PaneTranslationMessenger;
  /** Optional state change listener (equivalent to calling `onChange`). */
  onStateChange?: TranslationStateChangeListener;
  /** LRU cache capacity bounds. */
  cacheOptions?: TranslationCacheOptions;
  /** Coalescing window in ms for batching extracted blocks (default: 24ms). */
  batchCoalesceMs?: number;
  /** Maximum unique text blocks per backend translate call (default: 24). */
  maxBatchItems?: number;
  /** Maximum total character count per backend translate call (default: 6000). */
  maxBatchChars?: number;
  /** Maximum concurrent translate batches per pane (default: 2). */
  maxConcurrentBatchesPerPane?: number;
  /** Timeout for explicit `detectPaneLanguage` sample requests (default: 2500ms). */
  sampleRequestTimeoutMs?: number;
  /** Cache TTL for `listLanguages` responses in ms (default: 60_000ms). */
  languagesCacheTtlMs?: number;
  /** Clock provider for deterministic tests (default: `Date.now`). */
  now?: () => number;
  /** Optional diagnostic logger. */
  log?: (message: string) => void;
}

const DEFAULT_CACHE_MAX_ENTRIES = 4_000;
const DEFAULT_CACHE_MAX_CHARS = 2_000_000;
const DEFAULT_BATCH_COALESCE_MS = 24;
const DEFAULT_MAX_BATCH_ITEMS = 24;
const DEFAULT_MAX_BATCH_CHARS = 6_000;
const DEFAULT_MAX_CONCURRENT_BATCHES_PER_PANE = 2;
const DEFAULT_SAMPLE_REQUEST_TIMEOUT_MS = 2_500;
const DEFAULT_LANGUAGES_CACHE_TTL_MS = 60_000;
const MIN_DETECT_SAMPLE_CHARS = 8;
const TEXT_DETECT_TRUST_CONFIDENCE = 0.55;

/**
 * Normalizes text for LRU cache keying by trimming and collapsing whitespace runs.
 */
export function normalizeTranslationCacheText(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

function normalizeLanguageTagOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const normalized = normalizeTranslationPreferredLanguage(trimmed, '');
  return normalized.length > 0 ? normalized : null;
}

/**
 * Builds the canonical LRU cache key for `(sourceLang, targetLang, normalizedText)`.
 */
export function buildTranslationCacheKey(
  sourceLang: string | null | undefined,
  targetLang: string,
  text: string,
): string {
  const src = normalizeLanguageTagOrNull(sourceLang) ?? 'auto';
  const tgt = normalizeLanguageTagOrNull(targetLang) ?? targetLang.trim().toLowerCase();
  const normText = normalizeTranslationCacheText(text);
  return `${src}\u0000${tgt}\u0000${normText}`;
}

/**
 * Returns true when two BCP-47 tags represent the same effective language.
 * Preserves distinction between Simplified (`zh-Hans`) and Traditional (`zh-Hant`) Chinese.
 */
export function isSameTranslationLanguage(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const normA = normalizeLanguageTagOrNull(a);
  const normB = normalizeLanguageTagOrNull(b);
  if (!normA || !normB) return false;
  if (normA === normB) return true;

  const baseA = normalizeTranslationLanguageBaseTag(normA);
  const baseB = normalizeTranslationLanguageBaseTag(normB);
  if (!baseA || !baseB || baseA !== baseB) return false;

  // Distinguish Chinese scripts when both tags explicitly declare a script.
  if (
    baseA === 'zh' &&
    normA.includes('-') &&
    normB.includes('-') &&
    normA !== normB
  ) {
    return false;
  }

  return true;
}

function isHttpOrHttpsUrl(url: string | null | undefined): boolean {
  if (typeof url !== 'string' || !url.trim()) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function isCancellationError(error: unknown): boolean {
  if (isTranslationHelperError(error)) {
    return error.code === 'cancelled' || error.code === 'helper_disposed';
  }
  if (error instanceof Error) {
    return error.name === 'AbortError';
  }
  return false;
}

function formatTranslationErrorMessage(error: unknown): string {
  if (isTranslationHelperError(error)) {
    switch (error.code) {
      case 'helper_missing':
        return 'Native translation helper is unavailable in this build.';
      case 'unsupported_os':
        return 'On-device translation requires macOS 15 or newer.';
      case 'unsupported_source_language':
      case 'unsupported_target_language':
      case 'unsupported_language_pairing':
        return 'Translation between these languages is not supported on this Mac.';
      case 'unable_to_identify_language':
        return 'Could not identify the language of this page.';
      case 'not_installed':
        return 'The language pack for this translation is not installed yet.';
      case 'helper_timeout':
        return 'Translation timed out. Please try again.';
      case 'helper_crashed':
      case 'helper_spawn_failed':
      case 'helper_restart_throttled':
        return 'Translation service stopped unexpectedly. Please try again.';
      default:
        return error.message || 'Page translation failed.';
    }
  }
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return 'Page translation failed.';
}

// ---------------------------------------------------------------------------
// Bounded In-Memory LRU Translation Cache
// ---------------------------------------------------------------------------

interface LruCacheEntry {
  value: string;
  chars: number;
}

export class TranslationLruCache {
  private readonly maxEntries: number;
  private readonly maxChars: number;
  private readonly entries = new Map<string, LruCacheEntry>();
  private totalChars = 0;
  private hitsCount = 0;
  private missesCount = 0;
  private evictionsCount = 0;

  constructor(options: TranslationCacheOptions = {}) {
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_CACHE_MAX_ENTRIES));
    this.maxChars = Math.max(128, Math.floor(options.maxChars ?? DEFAULT_CACHE_MAX_CHARS));
  }

  get size(): number {
    return this.entries.size;
  }

  get chars(): number {
    return this.totalChars;
  }

  get(sourceLang: string | null | undefined, targetLang: string, text: string): string | undefined {
    const normalized = normalizeTranslationCacheText(text);
    if (!normalized) return undefined;
    const key = buildTranslationCacheKey(sourceLang, targetLang, normalized);
    const existing = this.entries.get(key);
    if (!existing) {
      this.missesCount += 1;
      return undefined;
    }
    // Promote to most-recently-used tail.
    this.entries.delete(key);
    this.entries.set(key, existing);
    this.hitsCount += 1;
    return existing.value;
  }

  has(sourceLang: string | null | undefined, targetLang: string, text: string): boolean {
    const normalized = normalizeTranslationCacheText(text);
    if (!normalized) return false;
    const key = buildTranslationCacheKey(sourceLang, targetLang, normalized);
    return this.entries.has(key);
  }

  set(
    sourceLang: string | null | undefined,
    targetLang: string,
    text: string,
    translatedText: string,
  ): void {
    const normalized = normalizeTranslationCacheText(text);
    if (!normalized) return;
    const key = buildTranslationCacheKey(sourceLang, targetLang, normalized);
    const entryChars = key.length + translatedText.length;

    // Never store a single item larger than the entire character budget.
    if (entryChars > this.maxChars) {
      return;
    }

    const prev = this.entries.get(key);
    if (prev) {
      this.totalChars -= prev.chars;
      this.entries.delete(key);
    }

    this.entries.set(key, { value: translatedText, chars: entryChars });
    this.totalChars += entryChars;

    this.evictIfNeeded();
  }

  clear(): void {
    this.entries.clear();
    this.totalChars = 0;
  }

  stats(): TranslationCacheStats {
    return {
      size: this.entries.size,
      maxEntries: this.maxEntries,
      chars: this.totalChars,
      maxChars: this.maxChars,
      hits: this.hitsCount,
      misses: this.missesCount,
      evictions: this.evictionsCount,
    };
  }

  private evictIfNeeded(): void {
    while (this.entries.size > this.maxEntries || this.totalChars > this.maxChars) {
      const oldest = this.entries.entries().next();
      if (oldest.done) break;
      const [oldestKey, oldestEntry] = oldest.value;
      this.entries.delete(oldestKey);
      this.totalChars = Math.max(0, this.totalChars - oldestEntry.chars);
      this.evictionsCount += 1;
    }
  }
}

// ---------------------------------------------------------------------------
// Per-Pane Internal State & Pending Batch Queue
// ---------------------------------------------------------------------------

interface QueuedBlockItem {
  id: string;
  text: string;
  normalizedText: string;
  inViewport: boolean;
}

interface PendingSampleWaiter {
  requestId: string;
  resolve: (state: PaneTranslationState) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface InternalPaneRecord {
  paneId: string;
  url: string;
  host: string | null;
  detectedLanguage: string | null;
  sourceLanguage: string | null;
  targetLanguage: string;
  /** True when the user explicitly overrode the target language for this document. */
  targetLanguagePinned: boolean;
  mode: TranslationDisplayMode;
  /** True when the user explicitly toggled display mode for this document. */
  modePinned: boolean;
  status: TranslationStatus;
  error: string | null;
  available: boolean;
  translatedBlockCount: number;
  totalBlockCount: number;
  siteNeverTranslate: boolean;
  languageNeverTranslate: boolean;
  /** Bumped on cross-document navigation or close; invalidates detect & translation work. */
  navigationGeneration: number;
  /** Bumped on translatePane / revertPane / navigation; invalidates translation sessions. */
  sessionGeneration: number;
  activeSessionId: string | null;
  abortController: AbortController;
  /** Queue of cache-miss blocks awaiting coalesced batch translation. */
  pendingQueue: QueuedBlockItem[];
  pendingBlockIds: Set<string>;
  appliedBlockIds: Set<string>;
  batchTimer: ReturnType<typeof setTimeout> | null;
  inFlightBatches: number;
  pendingSampleWaiters: Map<string, PendingSampleWaiter>;
  idleWaiters: Array<() => void>;
}

interface CachedLanguagesEntry {
  target: string;
  fetchedAt: number;
  languages: TranslationLanguageOption[];
}

// ---------------------------------------------------------------------------
// TranslationService
// ---------------------------------------------------------------------------

export class TranslationService {
  private readonly backend: TranslationBackend;
  private readonly disposeBackend: boolean;
  private readonly settingsStore: SettingsStore | null;
  private readonly paneMessenger: PaneTranslationMessenger | null;
  private readonly cache: TranslationLruCache;
  private readonly batchCoalesceMs: number;
  private readonly maxBatchItems: number;
  private readonly maxBatchChars: number;
  private readonly maxConcurrentBatchesPerPane: number;
  private readonly sampleRequestTimeoutMs: number;
  private readonly languagesCacheTtlMs: number;
  private readonly now: () => number;
  private readonly log: (message: string) => void;

  private config: TranslationServiceConfig;
  private readonly panes = new Map<string, InternalPaneRecord>();
  private readonly listeners = new Set<TranslationStateChangeListener>();
  private unsubscribeSettings: (() => void) | null = null;
  private languagesCache: CachedLanguagesEntry | null = null;
  private nextSessionSeq = 0;
  private nextSampleRequestSeq = 0;
  private disposed = false;

  constructor(options: TranslationServiceOptions = {}) {
    const ownsBackend = options.backend === undefined;
    this.backend = options.backend ?? createTranslationHelperClient(options.helperOptions);
    this.disposeBackend = options.disposeBackend ?? ownsBackend;
    this.settingsStore = options.settingsStore ?? null;
    this.paneMessenger = options.paneMessenger ?? null;
    this.cache = new TranslationLruCache(options.cacheOptions);
    this.batchCoalesceMs = Math.max(0, options.batchCoalesceMs ?? DEFAULT_BATCH_COALESCE_MS);
    this.maxBatchItems = Math.max(1, Math.floor(options.maxBatchItems ?? DEFAULT_MAX_BATCH_ITEMS));
    this.maxBatchChars = Math.max(256, Math.floor(options.maxBatchChars ?? DEFAULT_MAX_BATCH_CHARS));
    this.maxConcurrentBatchesPerPane = Math.max(
      1,
      Math.floor(options.maxConcurrentBatchesPerPane ?? DEFAULT_MAX_CONCURRENT_BATCHES_PER_PANE),
    );
    this.sampleRequestTimeoutMs = Math.max(
      100,
      Math.floor(options.sampleRequestTimeoutMs ?? DEFAULT_SAMPLE_REQUEST_TIMEOUT_MS),
    );
    this.languagesCacheTtlMs = Math.max(
      0,
      Math.floor(options.languagesCacheTtlMs ?? DEFAULT_LANGUAGES_CACHE_TTL_MS),
    );
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((message) => console.log(`[tilde:translation] ${message}`));

    const baseFromStore = this.settingsStore
      ? this.extractConfigFromSettings(this.settingsStore.get())
      : {
          preferredLanguage: DEFAULT_TRANSLATION_PREFERRED_LANGUAGE,
          defaultMode: 'replace' as TranslationDisplayMode,
          neverTranslateSites: [],
          neverTranslateLanguages: [],
        };

    this.config = this.mergeConfig(baseFromStore, options.config);

    if (options.onStateChange) {
      this.listeners.add(options.onStateChange);
    }

    if (this.settingsStore) {
      this.unsubscribeSettings = this.settingsStore.onChange((nextSettings) => {
        if (this.disposed) return;
        this.applyConfig(this.extractConfigFromSettings(nextSettings));
      });
    }
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  // -------------------------------------------------------------------------
  // Configuration & Preferences
  // -------------------------------------------------------------------------

  getConfig(): TranslationServiceConfig {
    return {
      preferredLanguage: this.config.preferredLanguage,
      defaultMode: this.config.defaultMode,
      neverTranslateSites: [...this.config.neverTranslateSites],
      neverTranslateLanguages: [...this.config.neverTranslateLanguages],
    };
  }

  updateConfig(patch: TranslationServiceConfigPatch): TranslationServiceConfig {
    if (this.disposed || !patch || typeof patch !== 'object') {
      return this.getConfig();
    }
    const next = this.mergeConfig(this.config, patch);
    this.applyConfig(next);
    return this.getConfig();
  }

  isSiteNeverTranslated(hostOrUrl: string | null | undefined): boolean {
    const host = normalizeTranslationSiteHost(hostOrUrl);
    if (!host) return false;
    return this.config.neverTranslateSites.includes(host);
  }

  isLanguageNeverTranslated(languageCode: string | null | undefined): boolean {
    const baseTag = normalizeTranslationLanguageBaseTag(languageCode);
    if (!baseTag) return false;
    return this.config.neverTranslateLanguages.includes(baseTag);
  }

  /**
   * Returns true when Tilde's quiet pane-header translate affordance should be
   * offered for `paneId` (i.e. detected foreign language, translation available,
   * and neither site nor language is in never-translate lists).
   */
  shouldOfferTranslation(paneId: string): boolean {
    const pane = this.panes.get(paneId);
    if (!pane) return false;
    if (!pane.available) return false;
    if (pane.siteNeverTranslate || pane.languageNeverTranslate) return false;
    if (!pane.detectedLanguage) return false;
    if (isSameTranslationLanguage(pane.detectedLanguage, pane.targetLanguage)) return false;
    return true;
  }

  setNeverTranslateSite(hostOrUrl: string, neverTranslate: boolean, paneId?: string): boolean {
    if (this.disposed) return false;
    const host = normalizeTranslationSiteHost(hostOrUrl);
    if (!host) return false;

    const current = new Set(this.config.neverTranslateSites);
    const changed = neverTranslate ? !current.has(host) : current.has(host);
    if (neverTranslate) {
      current.add(host);
    } else {
      current.delete(host);
    }

    const nextSites = [...current];
    if (changed) {
      if (this.settingsStore) {
        this.settingsStore.update({
          translation: { neverTranslateSites: nextSites },
        });
      } else {
        this.applyConfig({
          ...this.config,
          neverTranslateSites: nextSites,
        });
      }
    }

    if (neverTranslate) {
      for (const pane of this.panes.values()) {
        const matchesHost = pane.host === host;
        const matchesPane = paneId !== undefined && pane.paneId === paneId;
        if (
          (matchesHost || matchesPane) &&
          (pane.status === 'translating' ||
            pane.status === 'translated' ||
            pane.status === 'downloading-pack')
        ) {
          this.revertPane(pane.paneId);
        }
      }
    }

    return true;
  }

  setNeverTranslateLanguage(
    languageCode: string,
    neverTranslate: boolean,
    paneId?: string,
  ): boolean {
    if (this.disposed) return false;
    const baseTag = normalizeTranslationLanguageBaseTag(languageCode);
    if (!baseTag) return false;

    const current = new Set(this.config.neverTranslateLanguages);
    const changed = neverTranslate ? !current.has(baseTag) : current.has(baseTag);
    if (neverTranslate) {
      current.add(baseTag);
    } else {
      current.delete(baseTag);
    }

    const nextLanguages = [...current];
    if (changed) {
      if (this.settingsStore) {
        this.settingsStore.update({
          translation: { neverTranslateLanguages: nextLanguages },
        });
      } else {
        this.applyConfig({
          ...this.config,
          neverTranslateLanguages: nextLanguages,
        });
      }
    }

    if (neverTranslate) {
      for (const pane of this.panes.values()) {
        const detectedBase = normalizeTranslationLanguageBaseTag(pane.detectedLanguage);
        const matchesLang = detectedBase === baseTag;
        const matchesPane = paneId !== undefined && pane.paneId === paneId;
        if (
          (matchesLang || matchesPane) &&
          (pane.status === 'translating' ||
            pane.status === 'translated' ||
            pane.status === 'downloading-pack')
        ) {
          this.revertPane(pane.paneId);
        }
      }
    }

    return true;
  }

  // -------------------------------------------------------------------------
  // Cache & Subscriptions
  // -------------------------------------------------------------------------

  getCacheStats(): TranslationCacheStats {
    return this.cache.stats();
  }

  clearCache(): void {
    this.cache.clear();
  }

  onChange(listener: TranslationStateChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // -------------------------------------------------------------------------
  // Pane Lifecycle
  // -------------------------------------------------------------------------

  registerPane(paneId: string, url?: string | null): PaneTranslationState {
    const pane = this.ensurePane(paneId, url ?? '');
    return this.snapshotPane(pane);
  }

  getPaneState(paneId: string): PaneTranslationState | null {
    const pane = this.panes.get(paneId);
    return pane ? this.snapshotPane(pane) : null;
  }

  getAllPaneStates(): ReadonlyMap<string, PaneTranslationState> {
    const result = new Map<string, PaneTranslationState>();
    for (const [paneId, pane] of this.panes.entries()) {
      result.set(paneId, this.snapshotPane(pane));
    }
    return result;
  }

  /**
   * Handles pane navigation. Cross-document navigations clear translation state
   * and cancel all in-flight backend work for the pane; in-page SPA navigations
   * preserve active translation sessions so `MutationObserver` can keep translating
   * newly rendered content.
   */
  handlePaneNavigation(
    paneId: string,
    url: string,
    options?: { isInPage?: boolean },
  ): PaneTranslationState {
    const pane = this.ensurePane(paneId, url);
    const normalizedUrl = typeof url === 'string' ? url : '';
    const nextHost = normalizeTranslationSiteHost(normalizedUrl);
    const nextSiteNever = nextHost ? this.config.neverTranslateSites.includes(nextHost) : false;

    if (options?.isInPage === true) {
      const changed =
        pane.url !== normalizedUrl ||
        pane.host !== nextHost ||
        pane.siteNeverTranslate !== nextSiteNever;
      pane.url = normalizedUrl;
      pane.host = nextHost;
      pane.siteNeverTranslate = nextSiteNever;
      if (changed) {
        this.emitStateChange(pane);
      }
      return this.snapshotPane(pane);
    }

    // Cross-document navigation: cancel all in-flight requests and reset state.
    this.cancelPaneWork(pane, `Pane '${paneId}' navigated`);
    pane.navigationGeneration += 1;
    pane.sessionGeneration += 1;
    pane.activeSessionId = null;
    pane.url = normalizedUrl;
    pane.host = nextHost;
    pane.detectedLanguage = null;
    pane.sourceLanguage = null;
    pane.targetLanguage = this.config.preferredLanguage;
    pane.targetLanguagePinned = false;
    pane.mode = this.config.defaultMode;
    pane.modePinned = false;
    pane.status = 'idle';
    pane.error = null;
    pane.available = false;
    pane.translatedBlockCount = 0;
    pane.totalBlockCount = 0;
    pane.siteNeverTranslate = nextSiteNever;
    pane.languageNeverTranslate = false;
    pane.appliedBlockIds.clear();
    this.resolveIdleWaiters(pane);

    this.emitStateChange(pane);
    return this.snapshotPane(pane);
  }

  handlePaneClosed(paneId: string): void {
    const pane = this.panes.get(paneId);
    if (!pane) return;

    this.cancelPaneWork(pane, `Pane '${paneId}' closed`);
    pane.navigationGeneration += 1;
    pane.sessionGeneration += 1;
    pane.activeSessionId = null;
    this.resolveIdleWaiters(pane);
    this.panes.delete(paneId);
    this.emitClosed(paneId);
  }

  // -------------------------------------------------------------------------
  // Language Detection & Listing
  // -------------------------------------------------------------------------

  async listLanguages(targetLanguage?: string): Promise<TranslationLanguageOption[]> {
    if (this.disposed) return [];
    const effectiveTarget = normalizeTranslationPreferredLanguage(
      targetLanguage ?? this.config.preferredLanguage,
      this.config.preferredLanguage,
    );

    if (
      this.languagesCache &&
      this.languagesCache.target === effectiveTarget &&
      this.now() - this.languagesCache.fetchedAt < this.languagesCacheTtlMs
    ) {
      return this.languagesCache.languages.map((item) => ({ ...item }));
    }

    try {
      const res = await this.backend.listLanguages({ target: effectiveTarget });
      const mapped = this.mapSupportedLanguages(res.languages);
      this.languagesCache = {
        target: effectiveTarget,
        fetchedAt: this.now(),
        languages: mapped,
      };
      return mapped.map((item) => ({ ...item }));
    } catch (error) {
      if (!isCancellationError(error)) {
        this.log(`listLanguages failed: ${formatTranslationErrorMessage(error)}`);
      }
      return [];
    }
  }

  /**
   * Triggers or processes language detection for a pane.
   * When `sampleOverride` is provided, runs detection directly against that sample;
   * otherwise asks the pane preload for a fresh sample via `paneMessenger`.
   */
  async detectPaneLanguage(
    paneId: string,
    sampleOverride?: PaneTranslationSampleReport,
  ): Promise<PaneTranslationState | null> {
    if (this.disposed) return null;
    if (sampleOverride) {
      return this.handleSampleReport(paneId, sampleOverride);
    }

    const pane = this.ensurePane(paneId);
    if (!this.paneMessenger) {
      return this.snapshotPane(pane);
    }

    const requestId = `sample-${++this.nextSampleRequestSeq}`;
    return new Promise<PaneTranslationState>((resolve) => {
      const timer = setTimeout(() => {
        pane.pendingSampleWaiters.delete(requestId);
        resolve(this.snapshotPane(pane));
      }, this.sampleRequestTimeoutMs);
      if (typeof timer.unref === 'function') {
        timer.unref();
      }
      pane.pendingSampleWaiters.set(requestId, { requestId, resolve, timer });
      try {
        this.paneMessenger?.sendExtractSample(paneId, { requestId, force: true });
      } catch {
        clearTimeout(timer);
        pane.pendingSampleWaiters.delete(requestId);
        resolve(this.snapshotPane(pane));
      }
    });
  }

  /**
   * Processes a lightweight language sample emitted by `pane-preload.ts` after
   * page load or in response to `translationExtractSample`.
   */
  async handleSampleReport(
    paneId: string,
    report: PaneTranslationSampleReport,
  ): Promise<PaneTranslationState> {
    const pane = this.ensurePane(paneId, report.url);
    const requestId = typeof report.requestId === 'string' ? report.requestId : undefined;

    if (this.disposed) {
      return this.snapshotPane(pane);
    }

    const normalizedUrl = typeof report.url === 'string' ? report.url : pane.url;
    const nextHost = normalizeTranslationSiteHost(normalizedUrl);
    pane.url = normalizedUrl;
    pane.host = nextHost;
    pane.siteNeverTranslate = nextHost
      ? this.config.neverTranslateSites.includes(nextHost)
      : false;

    // Non-HTTP(S) pages (about:blank, devtools, extensions, etc.) are not translatable.
    if (!isHttpOrHttpsUrl(normalizedUrl)) {
      pane.detectedLanguage = null;
      pane.sourceLanguage = null;
      pane.available = false;
      pane.languageNeverTranslate = false;
      if (pane.status === 'detecting') {
        pane.status = 'idle';
      }
      const snap = this.snapshotPane(pane);
      this.resolveSampleWaiter(pane, requestId, snap);
      this.emitStateChange(pane);
      return snap;
    }

    // Do not disturb an active translation session on unsolicited background reports.
    const isActivelyTranslating =
      pane.status === 'downloading-pack' ||
      pane.status === 'translating' ||
      pane.status === 'translated';
    if (isActivelyTranslating && !requestId) {
      return this.snapshotPane(pane);
    }

    const navGen = pane.navigationGeneration;
    const htmlLang = normalizeLanguageTagOrNull(report.htmlLang);
    const sampleText =
      typeof report.sampleText === 'string' ? report.sampleText.trim().slice(0, 1200) : '';

    if (sampleText.length < MIN_DETECT_SAMPLE_CHARS && !htmlLang) {
      pane.detectedLanguage = null;
      pane.sourceLanguage = null;
      pane.available = false;
      pane.languageNeverTranslate = false;
      if (pane.status === 'detecting') {
        pane.status = 'idle';
      }
      const snap = this.snapshotPane(pane);
      this.resolveSampleWaiter(pane, requestId, snap);
      this.emitStateChange(pane);
      return snap;
    }

    const shouldTransitionToDetecting = pane.status === 'idle';
    if (shouldTransitionToDetecting) {
      pane.status = 'detecting';
      pane.error = null;
      this.emitStateChange(pane);
    }

    let detectedFromText: string | null = null;
    let detectedConfidence = 0;

    if (sampleText.length >= MIN_DETECT_SAMPLE_CHARS) {
      try {
        const detection = await this.backend.detect(
          { text: sampleText, maxHypotheses: 3 },
          {
            scopeId: this.paneScopeId(paneId),
            signal: pane.abortController.signal,
          },
        );
        if (this.disposed || pane.navigationGeneration !== navGen) {
          return this.snapshotPane(pane);
        }
        detectedFromText = normalizeLanguageTagOrNull(detection.language);
        detectedConfidence = Number.isFinite(detection.confidence) ? detection.confidence : 0;
      } catch (error) {
        if (this.disposed || pane.navigationGeneration !== navGen || isCancellationError(error)) {
          return this.snapshotPane(pane);
        }
        // Background detection failure should stay quiet and non-disruptive.
        this.log(`Background language detection failed for pane '${paneId}': ${formatTranslationErrorMessage(error)}`);
      }
    }

    // Prefer text detection when confident (many sites declare inaccurate `<html lang>`).
    // Fall back to `<html lang>` when text is sparse or low-confidence.
    let resolvedLanguage: string | null = null;
    if (detectedFromText && detectedConfidence >= TEXT_DETECT_TRUST_CONFIDENCE) {
      resolvedLanguage = detectedFromText;
    } else if (detectedFromText && !htmlLang) {
      resolvedLanguage = detectedFromText;
    } else if (htmlLang) {
      resolvedLanguage = htmlLang;
    } else {
      resolvedLanguage = detectedFromText;
    }

    const languageNever = resolvedLanguage
      ? this.isLanguageNeverTranslated(resolvedLanguage)
      : false;

    let available = false;
    if (
      resolvedLanguage &&
      !isSameTranslationLanguage(resolvedLanguage, pane.targetLanguage)
    ) {
      try {
        const availability = await this.backend.checkAvailability(
          {
            source: resolvedLanguage,
            target: pane.targetLanguage,
          },
          {
            scopeId: this.paneScopeId(paneId),
            signal: pane.abortController.signal,
          },
        );
        if (this.disposed || pane.navigationGeneration !== navGen) {
          return this.snapshotPane(pane);
        }
        available = availability.status === 'installed' || availability.status === 'supported';
      } catch (error) {
        if (this.disposed || pane.navigationGeneration !== navGen || isCancellationError(error)) {
          return this.snapshotPane(pane);
        }
        available = false;
      }
    }

    pane.detectedLanguage = resolvedLanguage;
    if (!pane.activeSessionId) {
      pane.sourceLanguage = resolvedLanguage;
    }
    pane.languageNeverTranslate = languageNever;
    pane.available = available;
    if (pane.status === 'detecting') {
      pane.status = 'idle';
      pane.error = null;
    }

    const snap = this.snapshotPane(pane);
    this.resolveSampleWaiter(pane, requestId, snap);
    this.emitStateChange(pane);
    return snap;
  }

  // -------------------------------------------------------------------------
  // Translation Actions (Translate, Target Language, Display Mode, Revert)
  // -------------------------------------------------------------------------

  async translatePane(
    paneId: string,
    options: TranslatePaneOptions = {},
  ): Promise<PaneTranslationState | null> {
    if (this.disposed) return null;
    const pane = this.ensurePane(paneId);

    const requestedTarget =
      options.targetLanguage !== undefined
        ? normalizeTranslationPreferredLanguage(
            options.targetLanguage,
            this.config.preferredLanguage,
          )
        : pane.targetLanguage || this.config.preferredLanguage;

    const requestedMode: TranslationDisplayMode =
      options.mode && VALID_TRANSLATION_DISPLAY_MODES.has(options.mode)
        ? options.mode
        : pane.mode || this.config.defaultMode;

    const requestedSource =
      options.sourceLanguage !== undefined
        ? normalizeLanguageTagOrNull(options.sourceLanguage)
        : pane.sourceLanguage ?? pane.detectedLanguage;

    // Cancel any previous translation work on this pane and begin a fresh session generation.
    this.cancelPaneWork(pane, `Restarting translation for pane '${paneId}'`);
    pane.sessionGeneration += 1;
    const sessionGen = pane.sessionGeneration;
    const navGen = pane.navigationGeneration;

    pane.sourceLanguage = requestedSource;
    pane.targetLanguage = requestedTarget;
    if (options.targetLanguage !== undefined) {
      pane.targetLanguagePinned = true;
    }
    pane.mode = requestedMode;
    if (options.mode !== undefined) {
      pane.modePinned = true;
    }
    pane.error = null;
    pane.translatedBlockCount = 0;
    pane.totalBlockCount = 0;
    pane.appliedBlockIds.clear();
    pane.activeSessionId = null;

    // Verify availability and trigger language pack download if needed when source is known.
    if (requestedSource) {
      try {
        const availability = await this.backend.checkAvailability(
          {
            source: requestedSource,
            target: requestedTarget,
          },
          {
            scopeId: this.paneScopeId(paneId),
            signal: pane.abortController.signal,
          },
        );
        if (this.isStaleSession(pane, navGen, sessionGen)) {
          return this.snapshotPane(pane);
        }

        if (availability.status === 'unsupported') {
          pane.available = false;
          pane.status = 'error';
          pane.error = 'Translation between these languages is not supported on this Mac.';
          this.emitStateChange(pane);
          return this.snapshotPane(pane);
        }

        pane.available = true;

        if (availability.status === 'supported') {
          pane.status = 'downloading-pack';
          pane.error = null;
          this.emitStateChange(pane);

          const prepared = await this.backend.prepare(
            {
              source: requestedSource,
              target: requestedTarget,
              allowDownloadUI: true,
            },
            {
              scopeId: this.paneScopeId(paneId),
              signal: pane.abortController.signal,
            },
          );
          if (this.isStaleSession(pane, navGen, sessionGen)) {
            return this.snapshotPane(pane);
          }

          if (!prepared.prepared || prepared.status === 'unsupported') {
            pane.status = 'error';
            pane.error = 'Language pack download was cancelled or unavailable.';
            this.emitStateChange(pane);
            return this.snapshotPane(pane);
          }

          // Invalidate cached language list so UI reflects newly installed pack.
          this.languagesCache = null;
        }
      } catch (error) {
        if (this.isStaleSession(pane, navGen, sessionGen) || isCancellationError(error)) {
          return this.snapshotPane(pane);
        }
        pane.status = 'error';
        pane.error = formatTranslationErrorMessage(error);
        this.emitStateChange(pane);
        return this.snapshotPane(pane);
      }
    }

    const sessionId = `tr-${paneId}-${++this.nextSessionSeq}`;
    pane.activeSessionId = sessionId;
    pane.status = 'translating';
    pane.available = true;
    pane.error = null;
    this.emitStateChange(pane);

    try {
      this.paneMessenger?.sendStart(paneId, {
        sessionId,
        sourceLanguage: pane.sourceLanguage,
        targetLanguage: pane.targetLanguage,
        mode: pane.mode,
      });
    } catch (error) {
      this.log(`Failed to dispatch translationStart to pane '${paneId}': ${formatTranslationErrorMessage(error)}`);
    }

    return this.snapshotPane(pane);
  }

  async setTargetLanguage(
    paneId: string,
    targetLanguage: string,
  ): Promise<PaneTranslationState | null> {
    if (this.disposed) return null;
    const pane = this.ensurePane(paneId);
    const normalizedTarget = normalizeTranslationPreferredLanguage(
      targetLanguage,
      this.config.preferredLanguage,
    );

    pane.targetLanguage = normalizedTarget;
    pane.targetLanguagePinned = true;

    const shouldRetranslate =
      pane.status === 'translating' ||
      pane.status === 'translated' ||
      pane.status === 'downloading-pack';

    if (shouldRetranslate) {
      return this.translatePane(paneId, {
        sourceLanguage: pane.sourceLanguage ?? pane.detectedLanguage,
        targetLanguage: normalizedTarget,
        mode: pane.mode,
      });
    }

    // Idle or error pane: refresh availability for the new target language.
    if (
      pane.detectedLanguage &&
      !isSameTranslationLanguage(pane.detectedLanguage, normalizedTarget)
    ) {
      const navGen = pane.navigationGeneration;
      try {
        const availability = await this.backend.checkAvailability(
          {
            source: pane.detectedLanguage,
            target: normalizedTarget,
          },
          {
            scopeId: this.paneScopeId(paneId),
            signal: pane.abortController.signal,
          },
        );
        if (this.disposed || pane.navigationGeneration !== navGen) {
          return this.snapshotPane(pane);
        }
        pane.available =
          availability.status === 'installed' || availability.status === 'supported';
        pane.error = null;
        if (pane.status === 'error') {
          pane.status = 'idle';
        }
      } catch (error) {
        if (!isCancellationError(error)) {
          pane.available = false;
        }
      }
    } else {
      pane.available = false;
    }

    this.emitStateChange(pane);
    return this.snapshotPane(pane);
  }

  setDisplayMode(paneId: string, mode: TranslationDisplayMode): PaneTranslationState | null {
    if (this.disposed) return null;
    if (!VALID_TRANSLATION_DISPLAY_MODES.has(mode)) {
      return this.getPaneState(paneId);
    }

    const pane = this.ensurePane(paneId);
    pane.mode = mode;
    pane.modePinned = true;

    if (pane.activeSessionId) {
      try {
        this.paneMessenger?.sendSetMode(paneId, {
          sessionId: pane.activeSessionId,
          mode,
        });
      } catch (error) {
        this.log(`Failed to dispatch translationSetMode to pane '${paneId}': ${formatTranslationErrorMessage(error)}`);
      }
    }

    this.emitStateChange(pane);
    return this.snapshotPane(pane);
  }

  revertPane(paneId: string): PaneTranslationState | null {
    if (this.disposed) return null;
    const pane = this.panes.get(paneId);
    if (!pane) return null;

    const previousSessionId = pane.activeSessionId;
    this.cancelPaneWork(pane, `Translation reverted for pane '${paneId}'`);
    pane.sessionGeneration += 1;
    pane.activeSessionId = null;
    pane.status = 'idle';
    pane.error = null;
    pane.translatedBlockCount = 0;
    pane.totalBlockCount = 0;
    pane.appliedBlockIds.clear();

    try {
      this.paneMessenger?.sendRevert(paneId, {
        ...(previousSessionId ? { sessionId: previousSessionId } : {}),
      });
    } catch (error) {
      this.log(`Failed to dispatch translationRevert to pane '${paneId}': ${formatTranslationErrorMessage(error)}`);
    }

    this.resolveIdleWaiters(pane);
    this.emitStateChange(pane);
    return this.snapshotPane(pane);
  }

  // -------------------------------------------------------------------------
  // Streaming Viewport-First Block Batching & Cache Integration
  // -------------------------------------------------------------------------

  /**
   * Accepts extracted readable DOM text blocks from `pane-preload.ts`.
   * Cache hits are applied immediately without calling the backend; cache misses
   * are coalesced into viewport-first batches.
   */
  handleExtractedBlocks(paneId: string, payload: PaneTranslationBlocksExtractedPayload): void {
    if (this.disposed) return;
    const pane = this.panes.get(paneId);
    if (!pane || !pane.activeSessionId || payload.sessionId !== pane.activeSessionId) {
      return;
    }

    if (Number.isFinite(payload.totalDiscoveredBlocks) && payload.totalDiscoveredBlocks >= 0) {
      pane.totalBlockCount = Math.max(
        pane.totalBlockCount,
        Math.floor(payload.totalDiscoveredBlocks),
      );
    }

    const incoming = Array.isArray(payload.blocks) ? payload.blocks : [];
    const cacheHits: PaneTranslationAppliedBlock[] = [];
    let enqueuedMisses = 0;

    for (const block of incoming) {
      if (!block || typeof block.id !== 'string' || !block.id) continue;
      if (typeof block.text !== 'string') continue;
      const normalizedText = normalizeTranslationCacheText(block.text);
      if (!normalizedText) continue;

      if (pane.appliedBlockIds.has(block.id) || pane.pendingBlockIds.has(block.id)) {
        continue;
      }

      const cached = this.cache.get(pane.sourceLanguage, pane.targetLanguage, normalizedText);
      if (cached !== undefined) {
        pane.appliedBlockIds.add(block.id);
        cacheHits.push({ id: block.id, translatedText: cached });
        continue;
      }

      pane.pendingBlockIds.add(block.id);
      pane.pendingQueue.push({
        id: block.id,
        text: block.text,
        normalizedText,
        inViewport: block.inViewport === true,
      });
      enqueuedMisses += 1;
    }

    if (cacheHits.length > 0) {
      pane.translatedBlockCount = pane.appliedBlockIds.size;
      this.dispatchApplyBatch(pane, cacheHits);
    }

    if (enqueuedMisses > 0) {
      if (pane.status === 'translated') {
        pane.status = 'translating';
      }
      this.scheduleBatchFlush(pane);
      this.emitStateChange(pane);
      return;
    }

    // No new misses: check if the pane is now completely caught up.
    if (pane.pendingQueue.length === 0 && pane.inFlightBatches === 0) {
      if (pane.status === 'translating') {
        pane.status = 'translated';
      }
      this.resolveIdleWaiters(pane);
    }

    if (cacheHits.length > 0 || pane.status === 'translated') {
      this.emitStateChange(pane);
    }
  }

  /**
   * Optional telemetry from `pane-preload.ts` reporting completion or errors.
   */
  handlePaneStatusUpdate(paneId: string, payload: PaneTranslationStatusUpdatePayload): void {
    if (this.disposed) return;
    const pane = this.panes.get(paneId);
    if (!pane || !pane.activeSessionId || payload.sessionId !== pane.activeSessionId) {
      return;
    }

    if (Number.isFinite(payload.totalBlockCount) && payload.totalBlockCount >= 0) {
      pane.totalBlockCount = Math.max(pane.totalBlockCount, Math.floor(payload.totalBlockCount));
    }
    if (Number.isFinite(payload.translatedBlockCount) && payload.translatedBlockCount >= 0) {
      pane.translatedBlockCount = Math.max(
        pane.translatedBlockCount,
        Math.floor(payload.translatedBlockCount),
      );
    }

    if (typeof payload.error === 'string' && payload.error.trim().length > 0) {
      pane.status = 'error';
      pane.error = payload.error.trim();
      this.emitStateChange(pane);
      return;
    }

    if (
      payload.done === true &&
      pane.pendingQueue.length === 0 &&
      pane.inFlightBatches === 0 &&
      pane.status === 'translating'
    ) {
      pane.status = 'translated';
      this.resolveIdleWaiters(pane);
      this.emitStateChange(pane);
    }
  }

  /**
   * Immediately flushes any coalesced blocks waiting on the batch timer for `paneId`
   * and waits until all queued and in-flight batches for that pane settle.
   */
  async flushPendingBatches(paneId: string): Promise<void> {
    const pane = this.panes.get(paneId);
    if (!pane) return;
    if (pane.batchTimer !== null) {
      clearTimeout(pane.batchTimer);
      pane.batchTimer = null;
    }
    this.drainPendingQueue(pane);
    await this.waitForPaneIdle(paneId);
  }

  /**
   * Resolves once `paneId` has no queued or in-flight translation batches.
   */
  async waitForPaneIdle(paneId: string): Promise<PaneTranslationState | null> {
    const pane = this.panes.get(paneId);
    if (!pane) return null;
    if (pane.pendingQueue.length === 0 && pane.inFlightBatches === 0 && pane.batchTimer === null) {
      return this.snapshotPane(pane);
    }
    await new Promise<void>((resolve) => {
      pane.idleWaiters.push(resolve);
    });
    return this.getPaneState(paneId);
  }

  // -------------------------------------------------------------------------
  // Disposal
  // -------------------------------------------------------------------------

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    if (this.unsubscribeSettings) {
      try {
        this.unsubscribeSettings();
      } catch {
        // ignore unsubscribe errors
      }
      this.unsubscribeSettings = null;
    }

    for (const pane of this.panes.values()) {
      this.cancelPaneWork(pane, 'TranslationService disposed');
      pane.navigationGeneration += 1;
      pane.sessionGeneration += 1;
      pane.activeSessionId = null;
      this.resolveIdleWaiters(pane);
    }
    this.panes.clear();
    this.listeners.clear();
    this.cache.clear();
    this.languagesCache = null;

    try {
      this.backend.cancelAll?.('TranslationService disposed');
    } catch {
      // ignore backend cancel errors
    }

    if (this.disposeBackend) {
      try {
        this.backend.dispose();
      } catch {
        // ignore backend dispose errors
      }
    }
  }

  // -------------------------------------------------------------------------
  // Internal Batching Machinery
  // -------------------------------------------------------------------------

  private scheduleBatchFlush(pane: InternalPaneRecord): void {
    const queuedChars = pane.pendingQueue.reduce((sum, item) => sum + item.normalizedText.length, 0);
    if (
      pane.pendingQueue.length >= this.maxBatchItems ||
      queuedChars >= this.maxBatchChars ||
      this.batchCoalesceMs === 0
    ) {
      if (pane.batchTimer !== null) {
        clearTimeout(pane.batchTimer);
        pane.batchTimer = null;
      }
      this.drainPendingQueue(pane);
      return;
    }

    if (pane.batchTimer !== null) {
      return;
    }

    pane.batchTimer = setTimeout(() => {
      pane.batchTimer = null;
      this.drainPendingQueue(pane);
    }, this.batchCoalesceMs);
    if (typeof pane.batchTimer.unref === 'function') {
      pane.batchTimer.unref();
    }
  }

  private drainPendingQueue(pane: InternalPaneRecord): void {
    if (this.disposed || !pane.activeSessionId) return;

    while (
      pane.pendingQueue.length > 0 &&
      pane.inFlightBatches < this.maxConcurrentBatchesPerPane
    ) {
      const chunk = this.takeNextPrioritizedChunk(pane);
      if (chunk.length === 0) break;
      void this.executeBatchChunk(pane, pane.activeSessionId, pane.navigationGeneration, pane.sessionGeneration, chunk);
    }

    if (
      pane.pendingQueue.length === 0 &&
      pane.inFlightBatches === 0 &&
      pane.batchTimer === null &&
      pane.activeSessionId
    ) {
      if (pane.status === 'translating') {
        pane.status = 'translated';
        this.emitStateChange(pane);
      }
      this.resolveIdleWaiters(pane);
    }
  }

  /**
   * Pops the next bounded batch from `pane.pendingQueue`, prioritizing
   * `inViewport: true` blocks strictly ahead of offscreen blocks while preserving
   * relative document order within each priority tier.
   */
  private takeNextPrioritizedChunk(pane: InternalPaneRecord): QueuedBlockItem[] {
    if (pane.pendingQueue.length === 0) return [];

    // Stable partition: visible blocks first, then offscreen blocks.
    const visible: QueuedBlockItem[] = [];
    const offscreen: QueuedBlockItem[] = [];
    for (const item of pane.pendingQueue) {
      if (item.inViewport) {
        visible.push(item);
      } else {
        offscreen.push(item);
      }
    }
    const ordered = [...visible, ...offscreen];

    const selected: QueuedBlockItem[] = [];
    const selectedUniqueTexts = new Set<string>();
    let selectedUniqueChars = 0;
    let takeCount = 0;

    for (let i = 0; i < ordered.length; i += 1) {
      const item = ordered[i]!;
      const isNewUnique = !selectedUniqueTexts.has(item.normalizedText);
      const addedChars = isNewUnique ? item.normalizedText.length : 0;

      if (
        selected.length > 0 &&
        ((isNewUnique && selectedUniqueTexts.size >= this.maxBatchItems) ||
          (isNewUnique && selectedUniqueChars + addedChars > this.maxBatchChars))
      ) {
        break;
      }

      selected.push(item);
      if (isNewUnique) {
        selectedUniqueTexts.add(item.normalizedText);
        selectedUniqueChars += addedChars;
      }
      takeCount += 1;
    }

    pane.pendingQueue = ordered.slice(takeCount);
    for (const item of selected) {
      pane.pendingBlockIds.delete(item.id);
    }

    return selected;
  }

  private async executeBatchChunk(
    pane: InternalPaneRecord,
    sessionId: string,
    navGen: number,
    sessionGen: number,
    chunk: QueuedBlockItem[],
  ): Promise<void> {
    if (this.isStaleSession(pane, navGen, sessionGen) || pane.activeSessionId !== sessionId) {
      return;
    }

    // Re-check cache in case an earlier concurrent batch just resolved identical texts.
    const immediateHits: PaneTranslationAppliedBlock[] = [];
    const groupedMisses = new Map<string, { text: string; blocks: QueuedBlockItem[] }>();

    for (const item of chunk) {
      if (pane.appliedBlockIds.has(item.id)) continue;
      const cached = this.cache.get(pane.sourceLanguage, pane.targetLanguage, item.normalizedText);
      if (cached !== undefined) {
        pane.appliedBlockIds.add(item.id);
        immediateHits.push({ id: item.id, translatedText: cached });
        continue;
      }
      const existing = groupedMisses.get(item.normalizedText);
      if (existing) {
        existing.blocks.push(item);
      } else {
        groupedMisses.set(item.normalizedText, { text: item.text, blocks: [item] });
      }
    }

    if (immediateHits.length > 0) {
      pane.translatedBlockCount = pane.appliedBlockIds.size;
      this.dispatchApplyBatch(pane, immediateHits);
      this.emitStateChange(pane);
    }

    if (groupedMisses.size === 0) {
      this.drainPendingQueue(pane);
      return;
    }

    const requestSource = pane.sourceLanguage;
    const requestTarget = pane.targetLanguage;
    const uniqueEntries = [...groupedMisses.entries()];
    const backendItems = uniqueEntries.map(([, group], index) => ({
      id: `u${index}`,
      text: group.text,
    }));

    pane.inFlightBatches += 1;
    try {
      const result = await this.translateChunkWithOptionalPrepare(
        pane,
        sessionId,
        navGen,
        sessionGen,
        requestSource,
        requestTarget,
        backendItems,
      );

      if (
        !result ||
        this.isStaleSession(pane, navGen, sessionGen) ||
        pane.activeSessionId !== sessionId
      ) {
        return;
      }

      const resolvedSource = normalizeLanguageTagOrNull(result.source) ?? requestSource;
      if (!pane.sourceLanguage && resolvedSource) {
        pane.sourceLanguage = resolvedSource;
        if (!pane.detectedLanguage) {
          pane.detectedLanguage = resolvedSource;
          pane.languageNeverTranslate = this.isLanguageNeverTranslated(resolvedSource);
        }
      }

      const translatedByReqId = new Map<string, string>();
      for (const output of result.translations) {
        translatedByReqId.set(output.id, output.text);
      }

      const appliedBatch: PaneTranslationAppliedBlock[] = [];
      for (let i = 0; i < uniqueEntries.length; i += 1) {
        const [normalizedText, group] = uniqueEntries[i]!;
        const translatedText = translatedByReqId.get(`u${i}`);
        if (translatedText === undefined) continue;

        // Populate cache under both the requested source key and resolved source key.
        this.cache.set(requestSource, requestTarget, normalizedText, translatedText);
        if (resolvedSource && resolvedSource !== requestSource) {
          this.cache.set(resolvedSource, requestTarget, normalizedText, translatedText);
        }

        for (const block of group.blocks) {
          if (pane.appliedBlockIds.has(block.id)) continue;
          pane.appliedBlockIds.add(block.id);
          appliedBatch.push({ id: block.id, translatedText });
        }
      }

      if (appliedBatch.length > 0) {
        pane.translatedBlockCount = pane.appliedBlockIds.size;
        this.dispatchApplyBatch(pane, appliedBatch);
      }
    } catch (error) {
      if (
        this.isStaleSession(pane, navGen, sessionGen) ||
        pane.activeSessionId !== sessionId ||
        isCancellationError(error)
      ) {
        return;
      }
      pane.status = 'error';
      pane.error = formatTranslationErrorMessage(error);
      this.emitStateChange(pane);
    } finally {
      pane.inFlightBatches = Math.max(0, pane.inFlightBatches - 1);

      if (!this.isStaleSession(pane, navGen, sessionGen) && pane.activeSessionId === sessionId) {
        if (pane.status === 'error') {
          this.resolveIdleWaiters(pane);
        } else if (pane.pendingQueue.length > 0) {
          this.drainPendingQueue(pane);
        } else if (pane.inFlightBatches === 0 && pane.batchTimer === null) {
          if (pane.status === 'translating') {
            pane.status = 'translated';
          }
          this.resolveIdleWaiters(pane);
          this.emitStateChange(pane);
        } else {
          this.emitStateChange(pane);
        }
      } else {
        this.resolveIdleWaiters(pane);
      }
    }
  }

  private async translateChunkWithOptionalPrepare(
    pane: InternalPaneRecord,
    sessionId: string,
    navGen: number,
    sessionGen: number,
    source: string | null,
    target: string,
    items: Array<{ id: string; text: string }>,
  ): Promise<TranslateBatchResult | null> {
    try {
      return await this.backend.translate(
        {
          source,
          target,
          items,
          allowDownloadUI: false,
        },
        {
          scopeId: this.paneScopeId(pane.paneId),
          signal: pane.abortController.signal,
        },
      );
    } catch (error) {
      if (
        !isTranslationHelperError(error) ||
        error.code !== 'not_installed' ||
        this.isStaleSession(pane, navGen, sessionGen) ||
        pane.activeSessionId !== sessionId
      ) {
        throw error;
      }

      // If source was unknown when `translatePane` started and the pack isn't installed yet,
      // resolve source language from the first item and prompt pack preparation once.
      let resolvedSource = source;
      if (!resolvedSource && items[0]?.text) {
        const detected = await this.backend.detect(
          { text: items[0].text },
          {
            scopeId: this.paneScopeId(pane.paneId),
            signal: pane.abortController.signal,
          },
        );
        if (this.isStaleSession(pane, navGen, sessionGen) || pane.activeSessionId !== sessionId) {
          return null;
        }
        resolvedSource = normalizeLanguageTagOrNull(detected.language);
      }

      if (!resolvedSource) {
        throw error;
      }

      pane.status = 'downloading-pack';
      this.emitStateChange(pane);

      const prepared = await this.backend.prepare(
        {
          source: resolvedSource,
          target,
          allowDownloadUI: true,
        },
        {
          scopeId: this.paneScopeId(pane.paneId),
          signal: pane.abortController.signal,
        },
      );
      if (this.isStaleSession(pane, navGen, sessionGen) || pane.activeSessionId !== sessionId) {
        return null;
      }
      if (!prepared.prepared || prepared.status === 'unsupported') {
        throw error;
      }

      this.languagesCache = null;
      pane.sourceLanguage = resolvedSource;
      pane.status = 'translating';
      this.emitStateChange(pane);

      return await this.backend.translate(
        {
          source: resolvedSource,
          target,
          items,
          allowDownloadUI: false,
        },
        {
          scopeId: this.paneScopeId(pane.paneId),
          signal: pane.abortController.signal,
        },
      );
    }
  }

  private dispatchApplyBatch(
    pane: InternalPaneRecord,
    translations: PaneTranslationAppliedBlock[],
  ): void {
    if (!pane.activeSessionId || translations.length === 0) return;
    try {
      this.paneMessenger?.sendApplyBatch(pane.paneId, {
        sessionId: pane.activeSessionId,
        mode: pane.mode,
        translations,
        sourceLanguage: pane.sourceLanguage,
        targetLanguage: pane.targetLanguage,
      });
    } catch (error) {
      this.log(`Failed to dispatch translationApplyBatch to pane '${pane.paneId}': ${formatTranslationErrorMessage(error)}`);
    }
  }

  // -------------------------------------------------------------------------
  // Internal State & Settings Helpers
  // -------------------------------------------------------------------------

  private ensurePane(paneId: string, url = ''): InternalPaneRecord {
    const existing = this.panes.get(paneId);
    if (existing) {
      if (url && !existing.url) {
        existing.url = url;
        existing.host = normalizeTranslationSiteHost(url);
        existing.siteNeverTranslate = existing.host
          ? this.config.neverTranslateSites.includes(existing.host)
          : false;
      }
      return existing;
    }

    const host = normalizeTranslationSiteHost(url);
    const created: InternalPaneRecord = {
      paneId,
      url,
      host,
      detectedLanguage: null,
      sourceLanguage: null,
      targetLanguage: this.config.preferredLanguage,
      targetLanguagePinned: false,
      mode: this.config.defaultMode,
      modePinned: false,
      status: 'idle',
      error: null,
      available: false,
      translatedBlockCount: 0,
      totalBlockCount: 0,
      siteNeverTranslate: host ? this.config.neverTranslateSites.includes(host) : false,
      languageNeverTranslate: false,
      navigationGeneration: 0,
      sessionGeneration: 0,
      activeSessionId: null,
      abortController: new AbortController(),
      pendingQueue: [],
      pendingBlockIds: new Set<string>(),
      appliedBlockIds: new Set<string>(),
      batchTimer: null,
      inFlightBatches: 0,
      pendingSampleWaiters: new Map<string, PendingSampleWaiter>(),
      idleWaiters: [],
    };
    this.panes.set(paneId, created);
    return created;
  }

  private paneScopeId(paneId: string): string {
    return `pane:${paneId}`;
  }

  private isStaleSession(pane: InternalPaneRecord, navGen: number, sessionGen: number): boolean {
    return (
      this.disposed ||
      pane.navigationGeneration !== navGen ||
      pane.sessionGeneration !== sessionGen
    );
  }

  private cancelPaneWork(pane: InternalPaneRecord, reason: string): void {
    if (pane.batchTimer !== null) {
      clearTimeout(pane.batchTimer);
      pane.batchTimer = null;
    }
    pane.pendingQueue = [];
    pane.pendingBlockIds.clear();

    try {
      pane.abortController.abort();
    } catch {
      // ignore abort errors
    }
    pane.abortController = new AbortController();

    try {
      this.backend.cancelScope(this.paneScopeId(pane.paneId), reason);
    } catch {
      // ignore cancel errors
    }

    for (const waiter of pane.pendingSampleWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.resolve(this.snapshotPane(pane));
    }
    pane.pendingSampleWaiters.clear();
  }

  private resolveSampleWaiter(
    pane: InternalPaneRecord,
    requestId: string | undefined,
    snapshot: PaneTranslationState,
  ): void {
    if (requestId) {
      const waiter = pane.pendingSampleWaiters.get(requestId);
      if (waiter) {
        clearTimeout(waiter.timer);
        pane.pendingSampleWaiters.delete(requestId);
        waiter.resolve(snapshot);
      }
      return;
    }
    // If an unrequested report completes while explicit waiters exist, resolve them too.
    if (pane.pendingSampleWaiters.size > 0) {
      for (const waiter of pane.pendingSampleWaiters.values()) {
        clearTimeout(waiter.timer);
        waiter.resolve(snapshot);
      }
      pane.pendingSampleWaiters.clear();
    }
  }

  private resolveIdleWaiters(pane: InternalPaneRecord): void {
    if (pane.idleWaiters.length === 0) return;
    const waiters = pane.idleWaiters.splice(0, pane.idleWaiters.length);
    for (const resolve of waiters) {
      resolve();
    }
  }

  private extractConfigFromSettings(settings: StoreTildeSettings): TranslationServiceConfig {
    const t: TranslationSettings | undefined = settings.translation;
    return {
      preferredLanguage: normalizeTranslationPreferredLanguage(
        t?.preferredLanguage,
        DEFAULT_TRANSLATION_PREFERRED_LANGUAGE,
      ),
      defaultMode:
        t?.defaultMode && VALID_TRANSLATION_DISPLAY_MODES.has(t.defaultMode)
          ? t.defaultMode
          : 'replace',
      neverTranslateSites: normalizeNeverTranslateSites(t?.neverTranslateSites),
      neverTranslateLanguages: normalizeNeverTranslateLanguages(t?.neverTranslateLanguages),
    };
  }

  private mergeConfig(
    base: TranslationServiceConfig,
    patch?: TranslationServiceConfigPatch,
  ): TranslationServiceConfig {
    if (!patch || typeof patch !== 'object') {
      return {
        preferredLanguage: base.preferredLanguage,
        defaultMode: base.defaultMode,
        neverTranslateSites: [...base.neverTranslateSites],
        neverTranslateLanguages: [...base.neverTranslateLanguages],
      };
    }

    const rawPreferred =
      patch.preferredLanguage !== undefined
        ? patch.preferredLanguage
        : patch.translationPreferredLanguage;
    const rawMode =
      patch.defaultMode !== undefined ? patch.defaultMode : patch.translationDefaultMode;
    const rawSites =
      patch.neverTranslateSites !== undefined
        ? patch.neverTranslateSites
        : patch.translationNeverTranslateSites;
    const rawLanguages =
      patch.neverTranslateLanguages !== undefined
        ? patch.neverTranslateLanguages
        : patch.translationNeverTranslateLanguages;

    return {
      preferredLanguage:
        rawPreferred !== undefined
          ? normalizeTranslationPreferredLanguage(rawPreferred, base.preferredLanguage)
          : base.preferredLanguage,
      defaultMode:
        rawMode !== undefined && VALID_TRANSLATION_DISPLAY_MODES.has(rawMode)
          ? rawMode
          : base.defaultMode,
      neverTranslateSites:
        rawSites !== undefined
          ? normalizeNeverTranslateSites([...rawSites])
          : [...base.neverTranslateSites],
      neverTranslateLanguages:
        rawLanguages !== undefined
          ? normalizeNeverTranslateLanguages([...rawLanguages])
          : [...base.neverTranslateLanguages],
    };
  }

  private applyConfig(next: TranslationServiceConfig): void {
    const prev = this.config;
    const preferredChanged = prev.preferredLanguage !== next.preferredLanguage;
    const modeChanged = prev.defaultMode !== next.defaultMode;
    const sitesChanged =
      prev.neverTranslateSites.length !== next.neverTranslateSites.length ||
      prev.neverTranslateSites.some((host, idx) => host !== next.neverTranslateSites[idx]);
    const langsChanged =
      prev.neverTranslateLanguages.length !== next.neverTranslateLanguages.length ||
      prev.neverTranslateLanguages.some((tag, idx) => tag !== next.neverTranslateLanguages[idx]);

    if (!preferredChanged && !modeChanged && !sitesChanged && !langsChanged) {
      return;
    }

    this.config = next;
    if (preferredChanged) {
      this.languagesCache = null;
    }

    for (const pane of this.panes.values()) {
      let paneChanged = false;

      const nextSiteNever = pane.host ? next.neverTranslateSites.includes(pane.host) : false;
      if (pane.siteNeverTranslate !== nextSiteNever) {
        pane.siteNeverTranslate = nextSiteNever;
        paneChanged = true;
      }

      const nextLangNever = pane.detectedLanguage
        ? this.isLanguageNeverTranslated(pane.detectedLanguage)
        : false;
      if (pane.languageNeverTranslate !== nextLangNever) {
        pane.languageNeverTranslate = nextLangNever;
        paneChanged = true;
      }

      if (preferredChanged && !pane.targetLanguagePinned && pane.status === 'idle') {
        pane.targetLanguage = next.preferredLanguage;
        if (
          pane.detectedLanguage &&
          isSameTranslationLanguage(pane.detectedLanguage, pane.targetLanguage)
        ) {
          pane.available = false;
        }
        paneChanged = true;
      }

      if (modeChanged && !pane.modePinned && pane.status === 'idle') {
        pane.mode = next.defaultMode;
        paneChanged = true;
      }

      if (paneChanged) {
        this.emitStateChange(pane);
      }
    }
  }

  private mapSupportedLanguages(
    rawLanguages: readonly SupportedLanguageInfo[],
  ): TranslationLanguageOption[] {
    const byCode = new Map<string, TranslationLanguageOption>();
    for (const item of rawLanguages) {
      const code =
        normalizeLanguageTagOrNull(item.identifier) ??
        normalizeLanguageTagOrNull(item.languageCode);
      if (!code) continue;

      const installed = item.statusToTarget === 'installed';
      const existing = byCode.get(code);
      if (existing) {
        if (installed && !existing.installed) {
          existing.installed = true;
        }
        continue;
      }

      byCode.set(code, {
        code,
        label: item.displayName.trim() || code,
        ...(item.nativeName.trim() ? { nativeLabel: item.nativeName.trim() } : {}),
        installed,
      });
    }

    return [...byCode.values()].sort((a, b) => a.label.localeCompare(b.label));
  }

  private snapshotPane(pane: InternalPaneRecord): PaneTranslationState {
    return {
      paneId: pane.paneId,
      detectedLanguage: pane.detectedLanguage,
      sourceLanguage: pane.sourceLanguage,
      targetLanguage: pane.targetLanguage,
      mode: pane.mode,
      status: pane.status,
      error: pane.error,
      available: pane.available,
      translatedBlockCount: pane.translatedBlockCount,
      totalBlockCount: pane.totalBlockCount,
      siteNeverTranslate: pane.siteNeverTranslate,
      languageNeverTranslate: pane.languageNeverTranslate,
    };
  }

  private emitStateChange(pane: InternalPaneRecord): void {
    if (this.listeners.size === 0) return;
    const snapshot = this.snapshotPane(pane);
    for (const listener of [...this.listeners]) {
      try {
        listener(pane.paneId, snapshot);
      } catch {
        // Isolate listener failures.
      }
    }
  }

  private emitClosed(paneId: string): void {
    if (this.listeners.size === 0) return;
    for (const listener of [...this.listeners]) {
      try {
        listener(paneId, null);
      } catch {
        // Isolate listener failures.
      }
    }
  }
}

export function createTranslationService(
  options?: TranslationServiceOptions,
): TranslationService {
  return new TranslationService(options);
}
