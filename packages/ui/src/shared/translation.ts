import type {
  PaneSnapshot,
  PaneTranslationState,
  TildeSettings,
  TranslationLanguageOption,
  TranslationStatus,
} from '../bridge-types';

export const DEFAULT_TRANSLATION_LANGUAGE = 'en';

export const FALLBACK_TRANSLATION_LANGUAGES: ReadonlyArray<TranslationLanguageOption> = [
  { code: 'en', label: 'English', nativeLabel: 'English', installed: true },
  { code: 'ko', label: 'Korean', nativeLabel: '한국어', installed: true },
  { code: 'ja', label: 'Japanese', nativeLabel: '日本語', installed: true },
  { code: 'zh-Hans', label: 'Chinese (Simplified)', nativeLabel: '简体中文', installed: true },
  { code: 'zh-Hant', label: 'Chinese (Traditional)', nativeLabel: '繁體中文', installed: false },
  { code: 'es', label: 'Spanish', nativeLabel: 'Español', installed: true },
  { code: 'fr', label: 'French', nativeLabel: 'Français', installed: false },
  { code: 'de', label: 'German', nativeLabel: 'Deutsch', installed: false },
  { code: 'it', label: 'Italian', nativeLabel: 'Italiano', installed: false },
  { code: 'pt', label: 'Portuguese', nativeLabel: 'Português', installed: false },
  { code: 'ru', label: 'Russian', nativeLabel: 'Русский', installed: false },
  { code: 'ar', label: 'Arabic', nativeLabel: 'العربية', installed: false },
  { code: 'hi', label: 'Hindi', nativeLabel: 'हिन्दी', installed: false },
  { code: 'id', label: 'Indonesian', nativeLabel: 'Bahasa Indonesia', installed: false },
  { code: 'nl', label: 'Dutch', nativeLabel: 'Nederlands', installed: false },
  { code: 'pl', label: 'Polish', nativeLabel: 'Polski', installed: false },
  { code: 'th', label: 'Thai', nativeLabel: 'ไทย', installed: false },
  { code: 'tr', label: 'Turkish', nativeLabel: 'Türkçe', installed: false },
  { code: 'uk', label: 'Ukrainian', nativeLabel: 'Українська', installed: false },
  { code: 'vi', label: 'Vietnamese', nativeLabel: 'Tiếng Việt', installed: false },
];

function parseLanguageSubtags(value?: string | null): string[] | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }
  const withoutPosix = trimmed.split(/[.@]/, 1)[0]?.trim() ?? '';
  if (!withoutPosix) {
    return null;
  }
  const subtags = withoutPosix.replace(/_/g, '-').split('-').filter(Boolean);
  if (subtags.length === 0) {
    return null;
  }
  const primary = subtags[0]?.toLowerCase() ?? '';
  if (!/^[a-z]{2,3}$/.test(primary)) {
    return null;
  }
  return [primary, ...subtags.slice(1)];
}

export function normalizeLanguageBaseTag(value?: string | null): string | null {
  const subtags = parseLanguageSubtags(value);
  return subtags ? subtags[0]! : null;
}

export function normalizePreferredLanguageTag(
  value?: string | null,
  fallback: string = DEFAULT_TRANSLATION_LANGUAGE,
): string {
  const subtags = parseLanguageSubtags(value);
  if (!subtags) {
    return fallback;
  }
  const [primary, second] = subtags;
  if (second && /^[a-z]{4}$/i.test(second)) {
    const script = second.charAt(0).toUpperCase() + second.slice(1).toLowerCase();
    return `${primary}-${script}`;
  }
  return primary!;
}

export function areSameTranslationLanguage(
  a?: string | null,
  b?: string | null,
): boolean {
  const normA = normalizePreferredLanguageTag(a, '');
  const normB = normalizePreferredLanguageTag(b, '');
  if (!normA || !normB) {
    return false;
  }
  if (normA.toLowerCase() === normB.toLowerCase()) {
    return true;
  }
  // Treat distinct scripts (e.g. zh-Hans vs zh-Hant) as different languages,
  // while matching bare primary tags like zh vs zh-Hans.
  const hasScriptA = normA.includes('-');
  const hasScriptB = normB.includes('-');
  if (hasScriptA && hasScriptB) {
    return false;
  }
  return normalizeLanguageBaseTag(normA) === normalizeLanguageBaseTag(normB);
}

let cachedDisplayNames: Intl.DisplayNames | null | undefined;

function getDisplayNames(): Intl.DisplayNames | null {
  if (cachedDisplayNames !== undefined) {
    return cachedDisplayNames;
  }
  try {
    cachedDisplayNames =
      typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function'
        ? new Intl.DisplayNames(['en'], { type: 'language' })
        : null;
  } catch {
    cachedDisplayNames = null;
  }
  return cachedDisplayNames;
}

export function formatLanguageName(
  code?: string | null,
  languages?: ReadonlyArray<TranslationLanguageOption>,
): string {
  if (!code || !code.trim()) {
    return 'Unknown';
  }
  const normalized = normalizePreferredLanguageTag(code, code.trim());
  const normalizedLower = normalized.toLowerCase();
  const baseTag = normalizeLanguageBaseTag(normalized);

  const searchPool = languages && languages.length > 0
    ? [...languages, ...FALLBACK_TRANSLATION_LANGUAGES]
    : FALLBACK_TRANSLATION_LANGUAGES;

  const exact = searchPool.find(
    (entry) => entry.code.toLowerCase() === normalizedLower,
  );
  if (exact) {
    return exact.label;
  }

  if (baseTag) {
    const byBase = searchPool.find(
      (entry) => normalizeLanguageBaseTag(entry.code) === baseTag,
    );
    if (byBase) {
      return byBase.label;
    }
  }

  const displayNames = getDisplayNames();
  if (displayNames) {
    try {
      const resolved = displayNames.of(normalized);
      if (resolved && resolved.toLowerCase() !== normalizedLower) {
        return resolved.charAt(0).toUpperCase() + resolved.slice(1);
      }
    } catch {
      // Ignore invalid tag errors and fall back to uppercase code.
    }
  }

  return normalized.toUpperCase();
}

export function formatLanguageOptionLabel(option: TranslationLanguageOption): string {
  const label = option.label.trim();
  const native = option.nativeLabel?.trim();
  if (native && native.toLowerCase() !== label.toLowerCase()) {
    return `${label} (${native})`;
  }
  return label || option.code;
}

export function mergeTranslationLanguages(
  languages?: ReadonlyArray<TranslationLanguageOption> | null,
  extraCodes?: ReadonlyArray<string | null | undefined>,
): TranslationLanguageOption[] {
  const source = languages && languages.length > 0 ? languages : FALLBACK_TRANSLATION_LANGUAGES;
  const seen = new Set<string>();
  const result: TranslationLanguageOption[] = [];

  for (const item of source) {
    const code = normalizePreferredLanguageTag(item.code, item.code.trim());
    const key = code.toLowerCase();
    if (!code || seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push({
      ...item,
      code,
    });
  }

  if (extraCodes) {
    for (const raw of extraCodes) {
      if (!raw) {
        continue;
      }
      const code = normalizePreferredLanguageTag(raw, '');
      if (!code || seen.has(code.toLowerCase())) {
        continue;
      }
      seen.add(code.toLowerCase());
      result.push({
        code,
        label: formatLanguageName(code, source),
      });
    }
  }

  return result;
}

export function isTranslationActiveState(status?: TranslationStatus | null): boolean {
  return (
    status === 'translated' ||
    status === 'translating' ||
    status === 'downloading-pack'
  );
}

export function isTranslationBusyState(status?: TranslationStatus | null): boolean {
  return status === 'translating' || status === 'downloading-pack';
}

export function shouldShowPaneTranslateTrigger(
  pane: PaneSnapshot,
  settings?: TildeSettings | null,
): boolean {
  const translation = pane.translation;
  if (!translation) {
    return false;
  }
  if (
    isTranslationActiveState(translation.status) ||
    translation.status === 'error'
  ) {
    return true;
  }
  if (
    !translation.available ||
    translation.siteNeverTranslate ||
    translation.languageNeverTranslate ||
    !translation.detectedLanguage
  ) {
    return false;
  }
  const preferred = normalizePreferredLanguageTag(
    settings?.translationPreferredLanguage || translation.targetLanguage,
    DEFAULT_TRANSLATION_LANGUAGE,
  );
  return !areSameTranslationLanguage(translation.detectedLanguage, preferred);
}

export function buildTranslateTooltip(
  translation?: PaneTranslationState | null,
  settings?: TildeSettings | null,
): string {
  if (!translation) {
    return 'Translate page';
  }
  const targetCode =
    translation.targetLanguage ||
    settings?.translationPreferredLanguage ||
    DEFAULT_TRANSLATION_LANGUAGE;
  const targetName = formatLanguageName(targetCode);
  if (translation.status === 'translated') {
    const modeLabel = translation.mode === 'bilingual' ? 'Bilingual' : 'Replace';
    return `Translated to ${targetName} (${modeLabel})`;
  }
  if (translation.status === 'downloading-pack') {
    return `Downloading ${targetName} language pack`;
  }
  if (translation.status === 'translating') {
    return `Translating to ${targetName}`;
  }
  if (translation.status === 'error') {
    return translation.error?.trim()
      ? `Translation error: ${translation.error.trim()}`
      : 'Translation error: Click to retry';
  }
  if (translation.detectedLanguage) {
    return `Translate from ${formatLanguageName(translation.detectedLanguage)}`;
  }
  return 'Translate page';
}
