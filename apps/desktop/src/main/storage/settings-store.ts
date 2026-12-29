/**
 * Persistent user settings store for Tilde.
 *
 * Persists normalized settings JSON to `<userData>/settings.json` using:
 * - Atomic sibling temp-file + fsync + rename writes (`atomic-fs.ts`)
 * - Clean `TILDE_DATA_DIR` override so tests and smoke checks stay isolated
 * - Defensive schema normalization, numeric clamping, enum fallbacks, and domain deduplication
 * - Corrupt-file quarantine (`*.corrupt.<stamp>`) with safe recovery to defaults
 * - Deep-merge `update(patch)`, `reset()`, and `onChange(listener)` subscriptions
 */

import * as path from 'node:path';
import type { TabBarMode, TranslationDisplayMode } from '../../shared/contract';
import {
  quarantineCorruptFileSync,
  readJsonFileSync,
  resolveDataDir,
  writeJsonAtomicSync,
  type DataDirOptions,
} from './atomic-fs';

export const SETTINGS_FILE_NAME = 'settings.json';
export const MIN_DEFAULT_ZOOM_FACTOR = 0.5;
export const MAX_DEFAULT_ZOOM_FACTOR = 3.0;
export const MIN_IDLE_TIMEOUT_MINUTES = 5;
export const MAX_IDLE_TIMEOUT_MINUTES = 240;

export type SearchEngineId =
  | 'google'
  | 'duckduckgo'
  | 'kagi'
  | 'brave'
  | 'perplexity'
  | 'custom';

export type StartupBehavior = 'restore' | 'blank' | 'homepage';

export type NewLinkBehavior = 'split' | 'tab';

export type ThemePreference = 'system' | 'light' | 'dark';

export interface GeneralSettings {
  searchEngine: SearchEngineId;
  customSearchUrl: string;
  startupBehavior: StartupBehavior;
  homepageUrl: string;
  newLinkBehavior: NewLinkBehavior;
  downloadDirectory: string;
  askWhereToSave: boolean;
  autoCheckUpdates: boolean;
}

export interface AppearanceSettings {
  theme: ThemePreference;
  defaultTabBarMode: TabBarMode;
  paneHeaderAutoHide: boolean;
  defaultZoomFactor: number;
  reducedMotion: boolean;
}

export interface PrivacySettings {
  clearCacheOnExit: boolean;
  clearCookiesOnExit: boolean;
  clearHistoryOnExit: boolean;
  sendDoNotTrack: boolean;
  blockThirdPartyCookies: boolean;
}

export interface MemorySaverSettings {
  enabled: boolean;
  idleTimeoutMinutes: number;
  excludedDomains: string[];
  neverSleepPinned: boolean;
  neverSleepAudible: boolean;
}

export interface PasswordManagerSettings {
  enabled: boolean;
  autoOfferSave: boolean;
  requireTouchId: boolean;
}

export interface TranslationSettings {
  preferredLanguage: string;
  defaultMode: TranslationDisplayMode;
  neverTranslateSites: string[];
  neverTranslateLanguages: string[];
}

export interface TildeSettings {
  general: GeneralSettings;
  appearance: AppearanceSettings;
  privacy: PrivacySettings;
  memorySaver: MemorySaverSettings;
  passwords: PasswordManagerSettings;
  translation: TranslationSettings;
}

export interface TildeSettingsPatch {
  general?: Partial<GeneralSettings>;
  appearance?: Partial<AppearanceSettings>;
  privacy?: Partial<PrivacySettings>;
  memorySaver?: Partial<MemorySaverSettings>;
  passwords?: Partial<PasswordManagerSettings>;
  translation?: Partial<TranslationSettings>;
}

export type SettingsChangeListener = (
  next: TildeSettings,
  previous: TildeSettings,
) => void;

export interface SettingsStoreOptions extends DataDirOptions {
  /** Override the exact file path instead of `<dataDir>/settings.json`. */
  filePath?: string;
  /** Move corrupt settings files aside to `*.corrupt.<ts>` on load (default: true). */
  quarantineCorrupt?: boolean;
  /** Optional diagnostic logger. */
  log?: (message: string) => void;
}

const VALID_SEARCH_ENGINES = new Set<SearchEngineId>([
  'google',
  'duckduckgo',
  'kagi',
  'brave',
  'perplexity',
  'custom',
]);

const VALID_STARTUP_BEHAVIORS = new Set<StartupBehavior>([
  'restore',
  'blank',
  'homepage',
]);

const VALID_NEW_LINK_BEHAVIORS = new Set<NewLinkBehavior>(['split', 'tab']);

const VALID_TAB_BAR_MODES = new Set<TabBarMode>(['hidden', 'top', 'side']);

export const VALID_THEME_PREFERENCES: ReadonlySet<ThemePreference> = new Set<ThemePreference>([
  'system',
  'light',
  'dark',
]);

export const VALID_TRANSLATION_DISPLAY_MODES: ReadonlySet<TranslationDisplayMode> =
  new Set<TranslationDisplayMode>(['replace', 'bilingual']);

function parseBcp47Subtags(value: unknown): string[] | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  // Strip POSIX encoding/modifier suffixes such as `.UTF-8` or `@euro`.
  const withoutPosix = trimmed.split(/[.@]/, 1)[0]?.trim() ?? '';
  if (!withoutPosix) return null;
  const normalized = withoutPosix.replace(/_/g, '-');
  const subtags = normalized.split('-');
  if (subtags.length === 0) return null;
  const primary = subtags[0]?.toLowerCase() ?? '';
  if (!/^[a-z]{2,3}$/.test(primary)) return null;
  for (let i = 1; i < subtags.length; i += 1) {
    if (!/^[a-z0-9]{1,8}$/i.test(subtags[i] ?? '')) {
      return null;
    }
  }
  return [primary, ...subtags.slice(1)];
}

/**
 * Normalizes a BCP-47 tag or POSIX locale string to its lowercase base language subtag
 * (e.g. `'en-US'` -> `'en'`, `'ko_KR.UTF-8'` -> `'ko'`, `'zh-Hans-CN'` -> `'zh'`).
 */
export function normalizeTranslationLanguageBaseTag(value: unknown): string | null {
  const subtags = parseBcp47Subtags(value);
  return subtags ? subtags[0] : null;
}

/**
 * Normalizes a preferred target language tag to a canonical BCP-47 tag.
 * Preserves a 4-letter script subtag in TitleCase when present (e.g. `'zh-Hans'`, `'zh-Hant'`)
 * and otherwise reduces to the lowercase base language subtag (e.g. `'en-US'` -> `'en'`).
 */
export function normalizeTranslationPreferredLanguage(
  value: unknown,
  fallback: string = DEFAULT_TRANSLATION_PREFERRED_LANGUAGE,
): string {
  const subtags = parseBcp47Subtags(value);
  if (!subtags) return fallback;
  const [primary, second] = subtags;
  if (second && /^[a-z]{4}$/i.test(second)) {
    const script = second.charAt(0).toUpperCase() + second.slice(1).toLowerCase();
    return `${primary}-${script}`;
  }
  return primary;
}

function readSystemLocaleCandidate(): string | undefined {
  try {
    const intlLocale = Intl.DateTimeFormat().resolvedOptions().locale;
    if (typeof intlLocale === 'string' && intlLocale.trim().length > 0) {
      return intlLocale;
    }
  } catch {
    // Fall back to environment locale below.
  }
  return process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG;
}

/**
 * Resolves the default preferred translation language from the provided locale or
 * macOS/system locale, falling back to `'en'` when unavailable or invalid.
 */
export function resolveDefaultTranslationLanguage(locale?: string): string {
  const candidate = locale !== undefined ? locale : readSystemLocaleCandidate();
  return normalizeTranslationPreferredLanguage(candidate, 'en');
}

export const DEFAULT_TRANSLATION_PREFERRED_LANGUAGE: string = resolveDefaultTranslationLanguage();

/**
 * Normalizes a site hostname or http(s) URL into a canonical lowercase hostname for
 * `translation.neverTranslateSites` (stripping scheme, port, path, and trailing dots).
 */
export function normalizeTranslationSiteHost(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;

  let candidate = trimmed;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return null;
      }
      candidate = parsed.hostname;
    } catch {
      return null;
    }
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(candidate) && !/^[^/]+:\d+/.test(candidate)) {
    return null;
  } else {
    try {
      const parsed = new URL(`https://${candidate}`);
      if (parsed.username || parsed.password) {
        return null;
      }
      candidate = parsed.hostname;
    } catch {
      return null;
    }
  }

  const host = candidate.replace(/\.+$/, '').toLowerCase();
  if (!host || /\s/.test(host)) return null;
  if (
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[[0-9a-f:]+\])$/i.test(
      host,
    )
  ) {
    return null;
  }
  return host;
}

export function normalizeNeverTranslateSites(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of value) {
    const host = normalizeTranslationSiteHost(item);
    if (!host || seen.has(host)) continue;
    seen.add(host);
    normalized.push(host);
  }
  return normalized;
}

export function normalizeNeverTranslateLanguages(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of value) {
    const tag = normalizeTranslationLanguageBaseTag(item);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    normalized.push(tag);
  }
  return normalized;
}

export const DEFAULT_TILDE_SETTINGS: Readonly<TildeSettings> = Object.freeze({
  general: Object.freeze({
    searchEngine: 'google' as SearchEngineId,
    customSearchUrl: '',
    startupBehavior: 'restore' as StartupBehavior,
    homepageUrl: 'about:blank',
    newLinkBehavior: 'split' as NewLinkBehavior,
    downloadDirectory: '',
    askWhereToSave: false,
    autoCheckUpdates: true,
  }),
  appearance: Object.freeze({
    theme: 'system' as ThemePreference,
    defaultTabBarMode: 'top' as TabBarMode,
    paneHeaderAutoHide: true,
    defaultZoomFactor: 1.0,
    reducedMotion: false,
  }),
  privacy: Object.freeze({
    clearCacheOnExit: false,
    clearCookiesOnExit: false,
    clearHistoryOnExit: false,
    sendDoNotTrack: false,
    blockThirdPartyCookies: false,
  }),
  memorySaver: Object.freeze({
    enabled: true,
    idleTimeoutMinutes: 30,
    excludedDomains: Object.freeze([]) as unknown as string[],
    neverSleepPinned: true,
    neverSleepAudible: true,
  }),
  passwords: Object.freeze({
    enabled: true,
    autoOfferSave: true,
    requireTouchId: true,
  }),
  translation: Object.freeze({
    preferredLanguage: DEFAULT_TRANSLATION_PREFERRED_LANGUAGE,
    defaultMode: 'replace' as TranslationDisplayMode,
    neverTranslateSites: Object.freeze([]) as unknown as string[],
    neverTranslateLanguages: Object.freeze([]) as unknown as string[],
  }),
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function normalizeTrimmedString(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value.trim() : fallback;
}

function normalizeNonEmptyString(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : fallback;
}

function normalizeEnum<T extends string>(
  value: unknown,
  valid: ReadonlySet<T>,
  fallback: T,
): T {
  return typeof value === 'string' && valid.has(value as T) ? (value as T) : fallback;
}

function clampZoomFactor(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const clamped = Math.min(MAX_DEFAULT_ZOOM_FACTOR, Math.max(MIN_DEFAULT_ZOOM_FACTOR, value));
  return Math.round(clamped * 100) / 100;
}

function clampIdleTimeoutMinutes(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const rounded = Math.round(value);
  return Math.min(MAX_IDLE_TIMEOUT_MINUTES, Math.max(MIN_IDLE_TIMEOUT_MINUTES, rounded));
}

function normalizeExcludedDomains(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const domain = item.trim().toLowerCase();
    if (!domain || seen.has(domain)) continue;
    seen.add(domain);
    normalized.push(domain);
  }
  return normalized;
}

export function cloneSettings(settings: TildeSettings): TildeSettings {
  return {
    general: { ...settings.general },
    appearance: { ...settings.appearance },
    privacy: { ...settings.privacy },
    memorySaver: {
      ...settings.memorySaver,
      excludedDomains: [...settings.memorySaver.excludedDomains],
    },
    passwords: { ...settings.passwords },
    translation: {
      ...settings.translation,
      neverTranslateSites: [...settings.translation.neverTranslateSites],
      neverTranslateLanguages: [...settings.translation.neverTranslateLanguages],
    },
  };
}

/**
 * Defensively normalizes an arbitrary persisted or patched object into a valid `TildeSettings`.
 */
export function normalizeSettings(raw: unknown): TildeSettings {
  const root = isRecord(raw) ? raw : {};
  const generalRaw = isRecord(root.general) ? root.general : {};
  const appearanceRaw = isRecord(root.appearance) ? root.appearance : {};
  const privacyRaw = isRecord(root.privacy) ? root.privacy : {};
  const memorySaverRaw = isRecord(root.memorySaver) ? root.memorySaver : {};
  const passwordsRaw = isRecord(root.passwords) ? root.passwords : {};
  const translationRaw = isRecord(root.translation) ? root.translation : {};

  return {
    general: {
      searchEngine: normalizeEnum(
        generalRaw.searchEngine,
        VALID_SEARCH_ENGINES,
        DEFAULT_TILDE_SETTINGS.general.searchEngine,
      ),
      customSearchUrl: normalizeTrimmedString(
        generalRaw.customSearchUrl,
        DEFAULT_TILDE_SETTINGS.general.customSearchUrl,
      ),
      startupBehavior: normalizeEnum(
        generalRaw.startupBehavior,
        VALID_STARTUP_BEHAVIORS,
        DEFAULT_TILDE_SETTINGS.general.startupBehavior,
      ),
      homepageUrl: normalizeNonEmptyString(
        generalRaw.homepageUrl,
        DEFAULT_TILDE_SETTINGS.general.homepageUrl,
      ),
      newLinkBehavior: normalizeEnum(
        generalRaw.newLinkBehavior,
        VALID_NEW_LINK_BEHAVIORS,
        DEFAULT_TILDE_SETTINGS.general.newLinkBehavior,
      ),
      downloadDirectory: normalizeTrimmedString(
        generalRaw.downloadDirectory,
        DEFAULT_TILDE_SETTINGS.general.downloadDirectory,
      ),
      askWhereToSave: normalizeBoolean(
        generalRaw.askWhereToSave,
        DEFAULT_TILDE_SETTINGS.general.askWhereToSave,
      ),
      autoCheckUpdates: normalizeBoolean(
        generalRaw.autoCheckUpdates,
        DEFAULT_TILDE_SETTINGS.general.autoCheckUpdates,
      ),
    },
    appearance: {
      theme: normalizeEnum(
        appearanceRaw.theme,
        VALID_THEME_PREFERENCES,
        DEFAULT_TILDE_SETTINGS.appearance.theme,
      ),
      defaultTabBarMode: normalizeEnum(
        appearanceRaw.defaultTabBarMode,
        VALID_TAB_BAR_MODES,
        DEFAULT_TILDE_SETTINGS.appearance.defaultTabBarMode,
      ),
      paneHeaderAutoHide: normalizeBoolean(
        appearanceRaw.paneHeaderAutoHide,
        DEFAULT_TILDE_SETTINGS.appearance.paneHeaderAutoHide,
      ),
      defaultZoomFactor: clampZoomFactor(
        appearanceRaw.defaultZoomFactor,
        DEFAULT_TILDE_SETTINGS.appearance.defaultZoomFactor,
      ),
      reducedMotion: normalizeBoolean(
        appearanceRaw.reducedMotion,
        DEFAULT_TILDE_SETTINGS.appearance.reducedMotion,
      ),
    },
    privacy: {
      clearCacheOnExit: normalizeBoolean(
        privacyRaw.clearCacheOnExit,
        DEFAULT_TILDE_SETTINGS.privacy.clearCacheOnExit,
      ),
      clearCookiesOnExit: normalizeBoolean(
        privacyRaw.clearCookiesOnExit,
        DEFAULT_TILDE_SETTINGS.privacy.clearCookiesOnExit,
      ),
      clearHistoryOnExit: normalizeBoolean(
        privacyRaw.clearHistoryOnExit,
        DEFAULT_TILDE_SETTINGS.privacy.clearHistoryOnExit,
      ),
      sendDoNotTrack: normalizeBoolean(
        privacyRaw.sendDoNotTrack,
        DEFAULT_TILDE_SETTINGS.privacy.sendDoNotTrack,
      ),
      blockThirdPartyCookies: normalizeBoolean(
        privacyRaw.blockThirdPartyCookies,
        DEFAULT_TILDE_SETTINGS.privacy.blockThirdPartyCookies,
      ),
    },
    memorySaver: {
      enabled: normalizeBoolean(
        memorySaverRaw.enabled,
        DEFAULT_TILDE_SETTINGS.memorySaver.enabled,
      ),
      idleTimeoutMinutes: clampIdleTimeoutMinutes(
        memorySaverRaw.idleTimeoutMinutes,
        DEFAULT_TILDE_SETTINGS.memorySaver.idleTimeoutMinutes,
      ),
      excludedDomains: normalizeExcludedDomains(memorySaverRaw.excludedDomains),
      neverSleepPinned: normalizeBoolean(
        memorySaverRaw.neverSleepPinned,
        DEFAULT_TILDE_SETTINGS.memorySaver.neverSleepPinned,
      ),
      neverSleepAudible: normalizeBoolean(
        memorySaverRaw.neverSleepAudible,
        DEFAULT_TILDE_SETTINGS.memorySaver.neverSleepAudible,
      ),
    },
    passwords: {
      enabled: normalizeBoolean(
        passwordsRaw.enabled,
        DEFAULT_TILDE_SETTINGS.passwords.enabled,
      ),
      autoOfferSave: normalizeBoolean(
        passwordsRaw.autoOfferSave,
        DEFAULT_TILDE_SETTINGS.passwords.autoOfferSave,
      ),
      requireTouchId: normalizeBoolean(
        passwordsRaw.requireTouchId,
        DEFAULT_TILDE_SETTINGS.passwords.requireTouchId,
      ),
    },
    translation: {
      preferredLanguage: normalizeTranslationPreferredLanguage(
        translationRaw.preferredLanguage !== undefined
          ? translationRaw.preferredLanguage
          : root.translationPreferredLanguage,
        DEFAULT_TILDE_SETTINGS.translation.preferredLanguage,
      ),
      defaultMode: normalizeEnum(
        translationRaw.defaultMode !== undefined
          ? translationRaw.defaultMode
          : root.translationDefaultMode,
        VALID_TRANSLATION_DISPLAY_MODES,
        DEFAULT_TILDE_SETTINGS.translation.defaultMode,
      ),
      neverTranslateSites: normalizeNeverTranslateSites(
        translationRaw.neverTranslateSites !== undefined
          ? translationRaw.neverTranslateSites
          : root.translationNeverTranslateSites,
      ),
      neverTranslateLanguages: normalizeNeverTranslateLanguages(
        translationRaw.neverTranslateLanguages !== undefined
          ? translationRaw.neverTranslateLanguages
          : root.translationNeverTranslateLanguages,
      ),
    },
  };
}

function mergeSection<T extends object>(
  current: T,
  patch: Partial<T> | undefined,
): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(current)) {
    merged[key] = value;
  }
  if (!isRecord(patch)) {
    return merged;
  }
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) {
      merged[key] = value;
    }
  }
  return merged;
}

function settingsEqual(a: TildeSettings, b: TildeSettings): boolean {
  if (
    a.general.searchEngine !== b.general.searchEngine ||
    a.general.customSearchUrl !== b.general.customSearchUrl ||
    a.general.startupBehavior !== b.general.startupBehavior ||
    a.general.homepageUrl !== b.general.homepageUrl ||
    a.general.newLinkBehavior !== b.general.newLinkBehavior ||
    a.general.downloadDirectory !== b.general.downloadDirectory ||
    a.general.askWhereToSave !== b.general.askWhereToSave ||
    a.general.autoCheckUpdates !== b.general.autoCheckUpdates
  ) {
    return false;
  }

  if (
    a.appearance.theme !== b.appearance.theme ||
    a.appearance.defaultTabBarMode !== b.appearance.defaultTabBarMode ||
    a.appearance.paneHeaderAutoHide !== b.appearance.paneHeaderAutoHide ||
    a.appearance.defaultZoomFactor !== b.appearance.defaultZoomFactor ||
    a.appearance.reducedMotion !== b.appearance.reducedMotion
  ) {
    return false;
  }

  if (
    a.privacy.clearCacheOnExit !== b.privacy.clearCacheOnExit ||
    a.privacy.clearCookiesOnExit !== b.privacy.clearCookiesOnExit ||
    a.privacy.clearHistoryOnExit !== b.privacy.clearHistoryOnExit ||
    a.privacy.sendDoNotTrack !== b.privacy.sendDoNotTrack ||
    a.privacy.blockThirdPartyCookies !== b.privacy.blockThirdPartyCookies
  ) {
    return false;
  }

  if (
    a.memorySaver.enabled !== b.memorySaver.enabled ||
    a.memorySaver.idleTimeoutMinutes !== b.memorySaver.idleTimeoutMinutes ||
    a.memorySaver.neverSleepPinned !== b.memorySaver.neverSleepPinned ||
    a.memorySaver.neverSleepAudible !== b.memorySaver.neverSleepAudible ||
    a.memorySaver.excludedDomains.length !== b.memorySaver.excludedDomains.length
  ) {
    return false;
  }

  for (let i = 0; i < a.memorySaver.excludedDomains.length; i += 1) {
    if (a.memorySaver.excludedDomains[i] !== b.memorySaver.excludedDomains[i]) {
      return false;
    }
  }

  if (
    a.passwords.enabled !== b.passwords.enabled ||
    a.passwords.autoOfferSave !== b.passwords.autoOfferSave ||
    a.passwords.requireTouchId !== b.passwords.requireTouchId
  ) {
    return false;
  }

  if (
    a.translation.preferredLanguage !== b.translation.preferredLanguage ||
    a.translation.defaultMode !== b.translation.defaultMode ||
    a.translation.neverTranslateSites.length !== b.translation.neverTranslateSites.length ||
    a.translation.neverTranslateLanguages.length !== b.translation.neverTranslateLanguages.length
  ) {
    return false;
  }

  for (let i = 0; i < a.translation.neverTranslateSites.length; i += 1) {
    if (a.translation.neverTranslateSites[i] !== b.translation.neverTranslateSites[i]) {
      return false;
    }
  }

  for (let i = 0; i < a.translation.neverTranslateLanguages.length; i += 1) {
    if (a.translation.neverTranslateLanguages[i] !== b.translation.neverTranslateLanguages[i]) {
      return false;
    }
  }

  return true;
}

export class SettingsStore {
  readonly dataDir: string;
  readonly filePath: string;

  private readonly quarantineCorrupt: boolean;
  private readonly log?: (message: string) => void;
  private readonly listeners = new Set<SettingsChangeListener>();
  private current: TildeSettings;

  constructor(options: SettingsStoreOptions = {}) {
    if (options.filePath?.trim()) {
      this.filePath = path.resolve(options.filePath.trim());
      this.dataDir = path.dirname(this.filePath);
    } else {
      this.dataDir = resolveDataDir(options);
      this.filePath = path.join(this.dataDir, SETTINGS_FILE_NAME);
    }

    this.quarantineCorrupt = options.quarantineCorrupt ?? true;
    this.log = options.log;
    this.current = this.readFromDisk();
  }

  /** Returns a defensive deep clone of the active settings. */
  get(): TildeSettings {
    return cloneSettings(this.current);
  }

  /**
   * Re-reads `<userData>/settings.json` from disk, quarantining corrupt files,
   * updates the in-memory settings, and notifies listeners if values changed.
   */
  load(): TildeSettings {
    const previous = this.current;
    const next = this.readFromDisk();
    this.current = next;
    if (!settingsEqual(previous, next)) {
      this.notify(next, previous);
    }
    return cloneSettings(next);
  }

  /**
   * Deep-merges `patch` into the current settings, normalizes/clamps all fields,
   * atomically writes to `<userData>/settings.json`, and notifies subscribers.
   */
  update(patch: TildeSettingsPatch): TildeSettings {
    const previous = this.current;
    const mergedRaw = {
      general: mergeSection(previous.general, patch?.general),
      appearance: mergeSection(previous.appearance, patch?.appearance),
      privacy: mergeSection(previous.privacy, patch?.privacy),
      memorySaver: mergeSection(previous.memorySaver, patch?.memorySaver),
      passwords: mergeSection(previous.passwords, patch?.passwords),
      translation: mergeSection(previous.translation, patch?.translation),
    };
    const next = normalizeSettings(mergedRaw);
    this.current = next;
    this.persistSync(next);
    if (!settingsEqual(previous, next)) {
      this.notify(next, previous);
    }
    return cloneSettings(next);
  }

  /**
   * Resets all settings to `DEFAULT_TILDE_SETTINGS`, persists atomically,
   * and notifies subscribers if values changed.
   */
  reset(): TildeSettings {
    const previous = this.current;
    const next = cloneSettings(DEFAULT_TILDE_SETTINGS);
    this.current = next;
    this.persistSync(next);
    if (!settingsEqual(previous, next)) {
      this.notify(next, previous);
    }
    return cloneSettings(next);
  }

  /**
   * Subscribes to settings changes. Returns an idempotent unsubscribe function.
   */
  onChange(listener: SettingsChangeListener): () => void {
    this.listeners.add(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.listeners.delete(listener);
    };
  }

  /** Removes all change listeners. */
  dispose(): void {
    this.listeners.clear();
  }

  private readFromDisk(): TildeSettings {
    const result = readJsonFileSync<unknown>(this.filePath, {
      quarantineCorrupt: this.quarantineCorrupt,
      log: this.log,
    });
    if (!result.ok) {
      return cloneSettings(DEFAULT_TILDE_SETTINGS);
    }

    if (!isRecord(result.data)) {
      this.log?.(
        `[tilde:storage] invalid settings root payload in ${this.filePath}; expected JSON object`,
      );
      if (this.quarantineCorrupt) {
        quarantineCorruptFileSync(this.filePath, this.log);
      }
      return cloneSettings(DEFAULT_TILDE_SETTINGS);
    }

    return normalizeSettings(result.data);
  }

  private persistSync(settings: TildeSettings): void {
    try {
      writeJsonAtomicSync(this.filePath, settings, { pretty: true });
    } catch (error) {
      this.log?.(`[tilde:storage] failed saving settings to ${this.filePath}: ${String(error)}`);
      throw error;
    }
  }

  private notify(next: TildeSettings, previous: TildeSettings): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(cloneSettings(next), cloneSettings(previous));
      } catch (error) {
        this.log?.(`[tilde:storage] settings onChange listener threw: ${String(error)}`);
      }
    }
  }
}

export function createSettingsStore(options?: SettingsStoreOptions): SettingsStore {
  return new SettingsStore(options);
}
