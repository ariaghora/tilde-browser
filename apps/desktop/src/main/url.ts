/**
 * Address-bar input normalization for pane navigation.
 */

import type { SearchEngineId } from './storage/settings-store';

export type BuiltInSearchEngineId = Exclude<SearchEngineId, 'custom'>;

export const SEARCH_ENGINE_TEMPLATES: Readonly<Record<BuiltInSearchEngineId, string>> = Object.freeze({
  google: 'https://www.google.com/search?q=%s',
  duckduckgo: 'https://duckduckgo.com/?q=%s',
  kagi: 'https://kagi.com/search?q=%s',
  brave: 'https://search.brave.com/search?q=%s',
  perplexity: 'https://www.perplexity.ai/search?q=%s',
});

export interface SearchUrlOptions {
  searchEngine?: SearchEngineId;
  customSearchUrl?: string;
}

export type NormalizeAddressOptions = SearchUrlOptions;

/**
 * Validates a custom search template URL:
 * - must use `http://` or `https://`,
 * - must contain `%s` as the query placeholder,
 * - must parse as a valid HTTP(S) URL with a real host (not `%s` as the entire hostname).
 */
export function isValidCustomSearchUrl(template: unknown): template is string {
  if (typeof template !== 'string') return false;
  const trimmed = template.trim();
  if (!trimmed || !trimmed.includes('%s')) return false;
  if (!/^https?:\/\//i.test(trimmed)) return false;
  if (/[\s\u0000-\u001f\u007f]/.test(trimmed)) return false;

  const probe = trimmed.split('%s').join('tilde-search-probe');
  try {
    const parsed = new URL(probe);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (!parsed.hostname || parsed.hostname === 'tilde-search-probe') return false;
    return true;
  } catch {
    return false;
  }
}

function resolveSearchTemplate(options?: SearchUrlOptions): string {
  const engine = options?.searchEngine;
  if (engine === 'custom') {
    return isValidCustomSearchUrl(options?.customSearchUrl)
      ? options!.customSearchUrl!.trim()
      : SEARCH_ENGINE_TEMPLATES.google;
  }
  if (engine && Object.prototype.hasOwnProperty.call(SEARCH_ENGINE_TEMPLATES, engine)) {
    return SEARCH_ENGINE_TEMPLATES[engine as BuiltInSearchEngineId];
  }
  if (
    engine === undefined &&
    typeof options?.customSearchUrl === 'string' &&
    options.customSearchUrl.trim().length > 0
  ) {
    return isValidCustomSearchUrl(options.customSearchUrl)
      ? options.customSearchUrl.trim()
      : SEARCH_ENGINE_TEMPLATES.google;
  }
  return SEARCH_ENGINE_TEMPLATES.google;
}

export function searchUrl(query: string, options?: SearchUrlOptions): string {
  const encoded = encodeURIComponent(query);
  const template = resolveSearchTemplate(options);
  const candidate = template.split('%s').join(encoded);
  if (template !== SEARCH_ENGINE_TEMPLATES.google) {
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return candidate;
      }
    } catch {
      // Fall back to Google when substitution produces a malformed URL.
    }
    return SEARCH_ENGINE_TEMPLATES.google.split('%s').join(encoded);
  }
  return candidate;
}

function isLocalhostLike(input: string): boolean {
  return /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?([/?#]|$)/i.test(input);
}

function looksLikeHost(input: string): boolean {
  if (/\s/.test(input)) return false;
  const hostPart = input.split(/[/?#]/, 1)[0] ?? '';
  if (!hostPart) return false;
  if (/^(\d{1,3}\.){3}\d{1,3}(:\d+)?$/.test(hostPart)) return true;
  return /^[^.]+(\.[^.]+)+(:\d+)?$/.test(hostPart);
}

/**
 * Turns raw address bar input into a URL:
 * - keeps valid URLs/schemes as-is,
 * - adds `https://` to bare domains (and `http://` for localhost/IP),
 * - falls back to a web search for plain queries.
 */
export function normalizeAddressInput(raw: string, options?: NormalizeAddressOptions): string {
  const input = raw.trim();
  if (!input) return 'about:blank';

  if (/^(https?|about|file|view-source|data|chrome-extension|devtools):/i.test(input)) {
    return input;
  }

  if (isLocalhostLike(input)) {
    return `http://${input}`;
  }

  if (looksLikeHost(input)) {
    return `https://${input}`;
  }

  return searchUrl(input, options);
}

export function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

export function isWebUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

/** Human-readable search engine label for omnibox opt-in search rows. */
export function formatSearchEngineLabel(engine?: SearchEngineId): string {
  switch (engine) {
    case 'duckduckgo':
      return 'DuckDuckGo Search';
    case 'kagi':
      return 'Kagi Search';
    case 'brave':
      return 'Brave Search';
    case 'perplexity':
      return 'Perplexity Search';
    case 'custom':
      return 'Web Search';
    case 'google':
    default:
      return 'Google Search';
  }
}

/**
 * Recommendation-first omnibox ordering:
 * - When `searchSuggestion` is present and >= 1 recommendation matches:
 *   index 0 = top recommendation, index 1 = opt-in search, index 2+ = remaining recommendations.
 * - When `searchSuggestion` is present and 0 recommendations match:
 *   index 0 = search suggestion.
 * - When `searchSuggestion` is null (empty/untouched query):
 *   returns ranked recommendations capped at `limit`.
 */
export function placeOptInSearchSuggestion<T>(
  recommendations: readonly T[],
  searchSuggestion: T | null,
  limit = 8,
): T[] {
  if (limit <= 0) return [];
  if (!searchSuggestion) {
    return recommendations.slice(0, limit);
  }
  if (recommendations.length === 0) {
    return [searchSuggestion];
  }
  return [recommendations[0]!, searchSuggestion, ...recommendations.slice(1, Math.max(1, limit - 1))];
}

/**
 * Computes an inline prefix completion for the URL input (e.g. `youtu` -> `youtube.com`)
 * when the top recommendation has a host or host+path prefix matching `typedQuery`.
 * Returns null if no strict prefix match exists or if `typedQuery` contains whitespace.
 */
export function computeInlineUrlCompletion(
  typedQuery: string,
  topUrl: string | undefined,
  topKind?: string,
): string | null {
  if (!typedQuery || !topUrl || topKind === 'search' || /\s/.test(typedQuery)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(topUrl);
  } catch {
    return null;
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== 'http:' && protocol !== 'https:') {
    return null;
  }
  const rawHost = parsed.host.toLowerCase();
  const bareHost = rawHost.replace(/^www\./, '');
  const pathAndRest =
    parsed.pathname === '/' && !parsed.search && !parsed.hash
      ? ''
      : `${parsed.pathname}${parsed.search}${parsed.hash}`;
  const typedLower = typedQuery.toLowerCase();
  const hasScheme = /^https?:\/\//i.test(typedQuery);
  const hasSlashAfterHost = hasScheme
    ? typedLower.replace(/^https?:\/\//, '').includes('/')
    : typedLower.includes('/');

  const candidates: string[] = [];
  if (hasScheme) {
    if (hasSlashAfterHost) {
      candidates.push(`${protocol}//${rawHost}${pathAndRest}`);
      if (bareHost !== rawHost) {
        candidates.push(`${protocol}//${bareHost}${pathAndRest}`);
      }
    } else {
      candidates.push(`${protocol}//${rawHost}`);
      if (bareHost !== rawHost) {
        candidates.push(`${protocol}//${bareHost}`);
      }
    }
  } else if (typedLower.startsWith('www.')) {
    if (hasSlashAfterHost) {
      candidates.push(`${rawHost}${pathAndRest}`);
    } else {
      candidates.push(rawHost);
    }
  } else if (hasSlashAfterHost) {
    candidates.push(`${bareHost}${pathAndRest}`);
  } else {
    candidates.push(bareHost);
  }

  for (const candidate of candidates) {
    if (candidate.length > typedQuery.length && candidate.toLowerCase().startsWith(typedLower)) {
      return typedQuery + candidate.slice(typedQuery.length);
    }
  }
  return null;
}
