import type { ResolvedTheme, ThemePreference } from '../bridge-types';

const LIGHT_SCHEME_QUERY = '(prefers-color-scheme: light)';

/**
 * Detects the current OS/browser color scheme via `prefers-color-scheme`.
 * Defaults to `'dark'` when `window.matchMedia` is unavailable.
 */
export function detectSystemTheme(): ResolvedTheme {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return 'dark';
  }
  return window.matchMedia(LIGHT_SCHEME_QUERY).matches ? 'light' : 'dark';
}

/**
 * Resolves a user `ThemePreference` (`'system' | 'light' | 'dark'`) into a
 * concrete `'light' | 'dark'` theme using `detectSystemTheme()` for `'system'`.
 */
export function resolveThemePreference(preference?: ThemePreference): ResolvedTheme {
  if (preference === 'light' || preference === 'dark') {
    return preference;
  }
  return detectSystemTheme();
}

/**
 * Applies `data-theme="light" | "dark"` to `document.documentElement`.
 * Falls back to `detectSystemTheme()` when `resolvedTheme` is omitted.
 */
export function applyDocumentTheme(resolvedTheme?: ResolvedTheme): ResolvedTheme {
  const theme: ResolvedTheme =
    resolvedTheme === 'light' || resolvedTheme === 'dark'
      ? resolvedTheme
      : detectSystemTheme();
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.dataset.theme = theme;
  }
  return theme;
}

/**
 * Subscribes to live OS `prefers-color-scheme` changes for standalone browser
 * preview or fallback surfaces when an explicit `resolvedTheme` isn't pushed.
 */
export function subscribeSystemTheme(
  listener: (theme: ResolvedTheme) => void,
): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => {};
  }
  const mediaQuery = window.matchMedia(LIGHT_SCHEME_QUERY);
  const handleChange = (event: MediaQueryListEvent): void => {
    listener(event.matches ? 'light' : 'dark');
  };
  if (typeof mediaQuery.addEventListener === 'function') {
    mediaQuery.addEventListener('change', handleChange);
    return () => {
      mediaQuery.removeEventListener('change', handleChange);
    };
  }
  if (typeof mediaQuery.addListener === 'function') {
    mediaQuery.addListener(handleChange);
    return () => {
      mediaQuery.removeListener(handleChange);
    };
  }
  return () => {};
}

/**
 * Applies `resolvedTheme` immediately and, when omitted, subscribes to live OS
 * theme changes so `document.documentElement.dataset.theme` stays in sync.
 */
export function syncDocumentTheme(resolvedTheme?: ResolvedTheme): () => void {
  applyDocumentTheme(resolvedTheme);
  if (resolvedTheme === 'light' || resolvedTheme === 'dark') {
    return () => {};
  }
  return subscribeSystemTheme((next) => {
    applyDocumentTheme(next);
  });
}
