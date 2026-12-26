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
