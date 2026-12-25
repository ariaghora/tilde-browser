export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function safeParseUrl(url: string, base?: string): URL | null {
  try {
    return new URL(url, base);
  } catch {
    return null;
  }
}

export function safeHostname(url: string): string {
  const parsed = safeParseUrl(url);
  if (!parsed || !parsed.hostname) {
    return '';
  }
  return parsed.hostname.replace(/^www\./i, '');
}

export function displayTitle(pane: { title: string; url: string }): string {
  const title = pane.title.trim();
  if (title) {
    return title;
  }
  const host = safeHostname(pane.url);
  if (host) {
    return host;
  }
  return 'New tab';
}

export function compactDomain(url: string): string {
  const host = safeHostname(url);
  if (host) {
    return host;
  }
  if (!url) {
    return '';
  }
  const parsed = safeParseUrl(url);
  if (parsed && parsed.protocol === 'about:') {
    return url;
  }
  return url.replace(/^https?:\/\//i, '').replace(/\/$/, '');
}

export function formatDimensions(rect: { width: number; height: number }): string {
  const width = Math.max(0, Math.round(rect.width));
  const height = Math.max(0, Math.round(rect.height));
  return `${width} × ${height}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B';
  }
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const decimals = unitIndex === 0 ? 0 : value >= 100 ? 0 : 1;
  return `${value.toFixed(decimals)} ${units[unitIndex]}`;
}

export function formatZoomPercent(zoomLevel: number): string {
  if (!Number.isFinite(zoomLevel) || zoomLevel <= 0) {
    return '100%';
  }
  return `${Math.round(zoomLevel * 100)}%`;
}

/**
 * Normalises an address-bar input into a URL plus a display title. Full URLs
 * are kept, bare hostnames get `https://`, and everything else becomes a web
 * search.
 */
export function normalizeAddressInput(input: string): { url: string; title: string } {
  const trimmed = input.trim();
  if (!trimmed) {
    return { url: 'about:blank', title: 'New tab' };
  }

  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    const parsed = safeParseUrl(trimmed);
    const title = parsed && parsed.hostname ? parsed.hostname.replace(/^www\./i, '') : 'New tab';
    return { url: trimmed, title };
  }

  const looksLikeHost =
    !/\s/.test(trimmed) &&
    (/^localhost(?::\d+)?(?:\/.*)?$/i.test(trimmed) ||
      /^[^\s/]+\.[a-z]{2,}(?::\d+)?(?:[/?#].*)?$/i.test(trimmed));

  if (looksLikeHost) {
    const url = `https://${trimmed}`;
    return { url, title: safeHostname(url) || trimmed };
  }

  return {
    url: `https://duckduckgo.com/?q=${encodeURIComponent(trimmed)}`,
    title: `Search the web for “${trimmed}”`,
  };
}
