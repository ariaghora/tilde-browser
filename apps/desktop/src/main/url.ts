/**
 * Address-bar input normalization for pane navigation.
 */

const SEARCH_URL_BASE = 'https://www.google.com/search?q=';

export function searchUrl(query: string): string {
  return `${SEARCH_URL_BASE}${encodeURIComponent(query)}`;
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
export function normalizeAddressInput(raw: string): string {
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

  return searchUrl(input);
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
