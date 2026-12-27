import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  ChangeEvent as ReactChangeEvent,
  CompositionEvent as ReactCompositionEvent,
  KeyboardEvent as ReactKeyboardEvent,
  RefObject,
} from 'react';
import type {
  Rect,
  SearchEnginePreset,
  TildeShellBridge,
  TopPopoverState,
  UrlSuggestion,
  WorkspaceSnapshot,
} from '../bridge-types';
import { invoke } from '../bridge';
import { fuzzyMatch, looksLikeNavigableUrl } from '../command/fuzzy';
import { displayTitle, normalizeAddressInput } from '../shared/format';

export interface UseUrlSuggestionsOptions {
  open: boolean;
  query: string;
  currentUrl: string;
  paneId: string;
  workspace?: WorkspaceSnapshot | null;
  bridge: TildeShellBridge;
}

const EMPTY_SUGGESTIONS: UrlSuggestion[] = [];
const MAX_URL_SUGGESTIONS = 8;

/** Human-readable search engine label matching desktop SettingsStore presets. */
export function formatSearchEngineLabel(preset?: SearchEnginePreset): string {
  switch (preset) {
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

/** Builds the configured search engine URL for local instant suggestions. */
export function buildSearchUrlForSettings(
  query: string,
  settings?: WorkspaceSnapshot['settings'],
): string {
  const encoded = encodeURIComponent(query);
  const preset = settings?.searchEngine;
  switch (preset) {
    case 'duckduckgo':
      return `https://duckduckgo.com/?q=${encoded}`;
    case 'kagi':
      return `https://kagi.com/search?q=${encoded}`;
    case 'brave':
      return `https://search.brave.com/search?q=${encoded}`;
    case 'perplexity':
      return `https://www.perplexity.ai/search?q=${encoded}`;
    case 'custom': {
      const tmpl = settings?.customSearchUrl?.trim() ?? '';
      if (/^https?:\/\//i.test(tmpl) && tmpl.includes('%s')) {
        return tmpl.split('%s').join(encoded);
      }
      return `https://www.google.com/search?q=${encoded}`;
    }
    case 'google':
    default:
      return `https://www.google.com/search?q=${encoded}`;
  }
}

/**
 * Recommendation-first omnibox ordering:
 * - When `searchSuggestion` is present and >= 1 recommendation matches:
 *   index 0 = top recommendation, index 1 = opt-in search, index 2+ = remaining recommendations.
 * - When `searchSuggestion` is present and 0 recommendations match:
 *   index 0 = search suggestion.
 * - When `searchSuggestion` is null: ranked recommendations capped at `limit`.
 */
export function placeOptInSearchSuggestion<T>(
  recommendations: readonly T[],
  searchSuggestion: T | null,
  limit = MAX_URL_SUGGESTIONS,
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
 * Returns the initial draft value when entering URL edit mode:
 * empty string for blank tabs (`about:blank` / empty), otherwise the pane URL.
 */
export function initialDraftForUrl(url: string): string {
  const trimmed = (url ?? '').trim();
  if (!trimmed || trimmed.toLowerCase() === 'about:blank') {
    return '';
  }
  return url;
}

/**
 * Computes an inline prefix completion for the URL input (e.g. `youtu` -> `youtube.com`)
 * when the top recommendation has a host or host+path prefix matching `typedQuery`.
 */
export function computeInlineAutocomplete(
  typedQuery: string,
  topSuggestion?: UrlSuggestion | null,
): string | null {
  if (
    !typedQuery ||
    !topSuggestion ||
    topSuggestion.kind === 'search' ||
    !topSuggestion.url ||
    /\s/.test(typedQuery)
  ) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(topSuggestion.url);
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

function normalizeSuggestionUrlKey(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    const rawHost = parsed.host.toLowerCase();
    const host =
      protocol === 'http:' || protocol === 'https:'
        ? rawHost.replace(/^www\./, '')
        : rawHost;
    const pathname =
      parsed.pathname === '/' && !parsed.search && !parsed.hash ? '' : parsed.pathname;
    return `${protocol}//${host}${pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return trimmed.toLowerCase();
  }
}

function suggestionBareHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

/**
 * Enforces strictly unique suggestion IDs and bounds the list to `MAX_URL_SUGGESTIONS`
 * so React list reconciliation can never collide sibling keys or orphan DOM rows.
 */
export function dedupeAndCapSuggestions(
  items: readonly UrlSuggestion[],
  limit = MAX_URL_SUGGESTIONS,
): UrlSuggestion[] {
  const out: UrlSuggestion[] = [];
  const seenIds = new Set<string>();
  for (const item of items) {
    if (out.length >= limit) break;
    if (!item || !item.id || seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    out.push(item);
  }
  return out;
}

function suggestionListSignature(items: readonly UrlSuggestion[]): string {
  return items
    .map(
      (s) =>
        `${s.id}|${s.kind}|${s.title}|${s.url}|${s.faviconUrl ?? ''}|${s.badge ?? ''}|${s.paneId ?? ''}|${s.tabId ?? ''}`,
    )
    .join('\n');
}

function suggestionsEqual(
  a: readonly UrlSuggestion[] | null,
  b: readonly UrlSuggestion[] | null,
): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b || a.length !== b.length) {
    return false;
  }
  return suggestionListSignature(a) === suggestionListSignature(b);
}

/**
 * Computes ranked inline URL suggestions synchronously from the workspace
 * snapshot so typing has zero latency, then optionally refines with
 * `bridge.queryUrlSuggestions` when implemented.
 */
export function buildLocalUrlSuggestions(
  query: string,
  currentUrl: string,
  paneId: string,
  workspace?: WorkspaceSnapshot | null,
): UrlSuggestion[] {
  const raw = query.trim();
  const isUntouchedCurrent = raw === currentUrl.trim();
  const effectiveQuery = isUntouchedCurrent ? '' : raw;
  const results: UrlSuggestion[] = [];
  const seenUrls = new Set<string>();
  const seenIds = new Set<string>();
  const seenTitleHosts = new Set<string>();

  const scoreField = (needle: string, field: string, isUrl: boolean): number | null => {
    if (!field) return null;
    const lower = field.toLowerCase();
    const stripped = isUrl ? lower.replace(/^https?:\/\/(?:www\.)?/, '') : lower;
    if (stripped === needle) return isUrl ? 180 : 160;
    if (stripped.startsWith(needle)) return isUrl ? 145 : 125;
    const subIdx = stripped.indexOf(needle);
    if (subIdx !== -1) {
      const prev = subIdx > 0 ? stripped[subIdx - 1] : ' ';
      const atBoundary = /[\s\-_/.:?&#|]/.test(prev);
      return (atBoundary ? 92 : 48) - Math.min(12, subIdx * 0.2);
    }
    if (needle.length < 2) return null;
    const fuzzy = fuzzyMatch(needle, stripped);
    if (!fuzzy || fuzzy.indices.length === 0) return null;
    const span = fuzzy.indices[fuzzy.indices.length - 1] - fuzzy.indices[0] + 1;
    if (span > Math.max(needle.length * 4, needle.length + 10)) return null;
    return Math.min(34, Math.max(8, fuzzy.score * 0.35));
  };

  const scoreItem = (title: string, url: string, boost: number): number | null => {
    if (!effectiveQuery) {
      return boost;
    }
    const needle = effectiveQuery.toLowerCase().replace(/^https?:\/\/(?:www\.)?/, '');
    if (!needle) return boost;
    const titleScore = scoreField(needle, title, false);
    const urlScore = scoreField(needle, url, true);
    const best = Math.max(titleScore ?? -Infinity, urlScore ?? -Infinity);
    if (!Number.isFinite(best)) return null;
    return best * 10 + boost;
  };

  if (effectiveQuery && looksLikeNavigableUrl(effectiveQuery)) {
    const normalized = normalizeAddressInput(effectiveQuery);
    const urlKey = normalizeSuggestionUrlKey(normalized.url);
    const id = `url:${normalized.url}`;
    seenUrls.add(urlKey);
    seenIds.add(id);
    results.push({
      id,
      kind: 'url',
      title: normalized.url,
      url: normalized.url,
      badge: 'Go',
      score: 10_000,
    });
  }

  if (workspace) {
    const allOpenPanes = [
      ...workspace.panes.map((pane) => ({ pane, floating: false })),
      ...(workspace.floatingPanes ?? []).map((pane) => ({ pane, floating: true })),
    ];

    for (const { pane, floating } of allOpenPanes) {
      if (pane.id === paneId) {
        continue;
      }
      const key = normalizeSuggestionUrlKey(pane.url);
      const id = `pane:${pane.id}`;
      if (!pane.url || seenUrls.has(key) || seenIds.has(id)) {
        continue;
      }
      const title = displayTitle(pane);
      const score = scoreItem(title, pane.url, 42);
      if (score === null) {
        continue;
      }
      seenUrls.add(key);
      seenIds.add(id);
      const host = suggestionBareHost(pane.url);
      const normTitle = title.trim().toLowerCase();
      if (host && normTitle) {
        seenTitleHosts.add(`${normTitle}\0${host}`);
      }
      results.push({
        id,
        kind: 'pane',
        title,
        url: pane.url,
        faviconUrl: pane.faviconUrl,
        badge: floating ? 'Floating' : 'Open pane',
        paneId: pane.id,
        score,
      });
    }

    for (const tab of workspace.tabs) {
      if (tab.isActive) {
        continue;
      }
      const id = `tab:${tab.id}`;
      if (seenIds.has(id)) continue;
      const score = scoreItem(tab.title, '', 36);
      if (score === null) {
        continue;
      }
      seenIds.add(id);
      results.push({
        id,
        kind: 'tab',
        title: tab.title || 'Untitled',
        url: `${tab.paneCount} ${tab.paneCount === 1 ? 'pane' : 'panes'}`,
        faviconUrl: tab.faviconUrl,
        badge: 'Switch tab',
        tabId: tab.id,
        score,
      });
    }

    for (const bookmark of workspace.bookmarks ?? []) {
      const key = normalizeSuggestionUrlKey(bookmark.url);
      const id = `bm:${bookmark.id}`;
      if (seenUrls.has(key) || seenIds.has(id)) {
        continue;
      }
      const score = scoreItem(bookmark.title, bookmark.url, 32);
      if (score === null) {
        continue;
      }
      seenUrls.add(key);
      seenIds.add(id);
      const host = suggestionBareHost(bookmark.url);
      const normTitle = bookmark.title.trim().toLowerCase();
      if (host && normTitle) {
        seenTitleHosts.add(`${normTitle}\0${host}`);
      }
      results.push({
        id,
        kind: 'bookmark',
        title: bookmark.title,
        url: bookmark.url,
        faviconUrl: bookmark.faviconUrl,
        badge: 'Bookmark',
        score,
      });
    }

    for (const entry of workspace.history ?? []) {
      const key = normalizeSuggestionUrlKey(entry.url);
      const id = `hist:${key || entry.url}`;
      const host = suggestionBareHost(entry.url);
      const normTitle = entry.title.trim().toLowerCase();
      const titleHostKey = host && normTitle ? `${normTitle}\0${host}` : '';
      if (seenUrls.has(key) || seenIds.has(id) || (titleHostKey && seenTitleHosts.has(titleHostKey))) {
        continue;
      }
      const score = scoreItem(entry.title, entry.url, 18);
      if (score === null) {
        continue;
      }
      seenUrls.add(key);
      seenIds.add(id);
      if (titleHostKey) {
        seenTitleHosts.add(titleHostKey);
      }
      results.push({
        id,
        kind: 'history',
        title: entry.title,
        url: entry.url,
        faviconUrl: entry.faviconUrl,
        badge: 'History',
        score,
      });
    }
  }

  results.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  const searchSuggestion: UrlSuggestion | null = effectiveQuery
    ? {
        id: `search:${effectiveQuery}`,
        kind: 'search',
        title: effectiveQuery,
        url: buildSearchUrlForSettings(effectiveQuery, workspace?.settings),
        badge: formatSearchEngineLabel(workspace?.settings?.searchEngine),
        score: -10,
      }
    : null;

  return placeOptInSearchSuggestion(results, searchSuggestion, MAX_URL_SUGGESTIONS);
}

export function useUrlSuggestions({
  open,
  query,
  currentUrl,
  paneId,
  workspace,
  bridge,
}: UseUrlSuggestionsOptions): UrlSuggestion[] {
  const rawTrimmed = query.trim();
  const effectiveQuery = rawTrimmed === currentUrl.trim() ? '' : rawTrimmed;
  const queryKey = `${paneId}\0${effectiveQuery}`;
  const localSuggestions = useMemo(
    () =>
      open
        ? buildLocalUrlSuggestions(query, currentUrl, paneId, workspace)
        : EMPTY_SUGGESTIONS,
    [open, query, currentUrl, paneId, workspace],
  );
  const [remoteState, setRemoteState] = useState<{
    key: string;
    items: UrlSuggestion[];
  } | null>(null);
  const requestSeqRef = useRef(0);
  const queryUrlSuggestionsRef = useRef(bridge.queryUrlSuggestions);
  queryUrlSuggestionsRef.current = bridge.queryUrlSuggestions;
  const hasQueryUrlSuggestions = typeof bridge.queryUrlSuggestions === 'function';

  useEffect(() => {
    if (!open || !hasQueryUrlSuggestions) {
      setRemoteState((prev) => (prev === null ? prev : null));
      return;
    }
    const queryFn = queryUrlSuggestionsRef.current;
    if (!queryFn) {
      return;
    }
    let cancelled = false;
    const seq = ++requestSeqRef.current;
    queryFn(effectiveQuery, paneId)
      .then((items) => {
        if (cancelled || requestSeqRef.current !== seq) {
          return;
        }
        if (Array.isArray(items) && items.length > 0) {
          const cleaned = dedupeAndCapSuggestions(items);
          setRemoteState((prev) =>
            prev && prev.key === queryKey && suggestionsEqual(prev.items, cleaned)
              ? prev
              : { key: queryKey, items: cleaned },
          );
        } else {
          setRemoteState((prev) => (prev === null ? prev : null));
        }
      })
      .catch(() => {
        // Local workspace suggestions remain as an instant fallback.
      });
    return () => {
      cancelled = true;
    };
  }, [open, effectiveQuery, queryKey, paneId, hasQueryUrlSuggestions]);

  const matchedRemote = remoteState && remoteState.key === queryKey ? remoteState.items : null;
  const candidateSuggestions = !open
    ? EMPTY_SUGGESTIONS
    : matchedRemote && matchedRemote.length > 0
      ? matchedRemote
      : localSuggestions;

  const stableSuggestionsRef = useRef<UrlSuggestion[]>(EMPTY_SUGGESTIONS);
  if (!suggestionsEqual(stableSuggestionsRef.current, candidateSuggestions)) {
    stableSuggestionsRef.current = candidateSuggestions;
  }
  return stableSuggestionsRef.current;
}

export interface UseOmniboxInputOptions {
  paneId: string;
  paneUrl: string;
  editingUrl: boolean;
  bridge: TildeShellBridge;
  workspace?: WorkspaceSnapshot | null;
  inputRef: RefObject<HTMLInputElement | null>;
  clearBlurTimer: () => void;
  closeTopAutocompleteImmediately: () => void;
  onStopUrlEdit: () => void;
}

export interface UseOmniboxInputResult {
  /** Raw typed query (source of truth for suggestions & opt-in search). */
  typedQuery: string;
  /** Value rendered in the URL `<input>` (includes inline completion suffix when active). */
  inputValue: string;
  suggestions: UrlSuggestion[];
  selectedSuggestionIndex: number;
  handleExternalSelectIndex: (index: number) => void;
  handleInputChange: (event: ReactChangeEvent<HTMLInputElement>) => void;
  handleInputKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  handleCompositionStart: () => void;
  handleCompositionEnd: (event: ReactCompositionEvent<HTMLInputElement>) => void;
  activateSuggestion: (suggestion: UrlSuggestion) => void;
  cancelUrl: (immediateClose?: boolean) => void;
}

/**
 * Shared omnibox input controller used identically by `PaneHeader` (tiled &
 * auto-hide `#pane-header`) and `FloatingPaneIsland` (floating panes).
 */
export function useOmniboxInput({
  paneId,
  paneUrl,
  editingUrl,
  bridge,
  workspace,
  inputRef,
  clearBlurTimer,
  closeTopAutocompleteImmediately,
  onStopUrlEdit,
}: UseOmniboxInputOptions): UseOmniboxInputResult {
  const prevEditingRef = useRef(false);
  const pendingSelectAllRef = useRef(false);
  const allowInlineCompletionRef = useRef(false);
  const isComposingRef = useRef(false);
  const userNavigatedRef = useRef(false);
  const wasDeleteKeyRef = useRef(false);
  const lastEffectiveQueryRef = useRef('');

  const [typedQuery, setTypedQuery] = useState(() => initialDraftForUrl(paneUrl));
  const [inlineCompletion, setInlineCompletion] = useState<string | null>(null);
  const [selectedSuggestionIndex, setSelectedSuggestionIndex] = useState(-1);

  const rawTrimmed = typedQuery.trim();
  const effectiveQuery = rawTrimmed === paneUrl.trim() ? '' : rawTrimmed;

  const suggestions = useUrlSuggestions({
    open: editingUrl,
    query: typedQuery,
    currentUrl: paneUrl,
    paneId,
    workspace,
    bridge,
  });

  const inputValue = inlineCompletion ?? typedQuery;

  // Entering/exiting URL edit mode and keeping draft synced while idle so
  // `input.select()` never runs against a stale DOM value before React commits.
  useLayoutEffect(() => {
    const wasEditing = prevEditingRef.current;
    prevEditingRef.current = editingUrl;
    if (!editingUrl) {
      clearBlurTimer();
      pendingSelectAllRef.current = false;
      setTypedQuery(initialDraftForUrl(paneUrl));
      setSelectedSuggestionIndex(-1);
      setInlineCompletion(null);
      allowInlineCompletionRef.current = false;
      userNavigatedRef.current = false;
      wasDeleteKeyRef.current = false;
      lastEffectiveQueryRef.current = '';
      return;
    }
    if (!wasEditing) {
      clearBlurTimer();
      const initial = initialDraftForUrl(paneUrl);
      setTypedQuery(initial);
      setInlineCompletion(null);
      setSelectedSuggestionIndex(-1);
      allowInlineCompletionRef.current = false;
      userNavigatedRef.current = false;
      wasDeleteKeyRef.current = false;
      lastEffectiveQueryRef.current = '';
      pendingSelectAllRef.current = true;
      const input = inputRef.current;
      if (input && input.value === initial) {
        pendingSelectAllRef.current = false;
        input.focus();
        input.select();
      }
    }
  }, [editingUrl, paneUrl, clearBlurTimer, inputRef]);

  useLayoutEffect(() => {
    if (!editingUrl || !pendingSelectAllRef.current) {
      return;
    }
    const input = inputRef.current;
    if (!input) {
      return;
    }
    pendingSelectAllRef.current = false;
    input.focus();
    input.select();
  }, [editingUrl, inputValue, inputRef]);

  // Default selection to index 0 whenever the user has typed a non-empty effectiveQuery
  // and >= 1 suggestion exists; reset to 0 on every keystroke, or -1 when empty/untouched.
  useEffect(() => {
    if (!editingUrl) {
      return;
    }
    if (effectiveQuery !== lastEffectiveQueryRef.current) {
      lastEffectiveQueryRef.current = effectiveQuery;
      userNavigatedRef.current = false;
      setSelectedSuggestionIndex(effectiveQuery && suggestions.length > 0 ? 0 : -1);
      return;
    }
    if (!effectiveQuery) {
      if (!userNavigatedRef.current && selectedSuggestionIndex !== -1) {
        setSelectedSuggestionIndex(-1);
      } else if (selectedSuggestionIndex >= suggestions.length) {
        setSelectedSuggestionIndex(suggestions.length > 0 ? suggestions.length - 1 : -1);
      }
      return;
    }
    if (suggestions.length === 0) {
      if (selectedSuggestionIndex !== -1) {
        setSelectedSuggestionIndex(-1);
      }
      return;
    }
    if (!userNavigatedRef.current && selectedSuggestionIndex !== 0) {
      setSelectedSuggestionIndex(0);
    } else if (selectedSuggestionIndex >= suggestions.length) {
      setSelectedSuggestionIndex(suggestions.length - 1);
    }
  }, [editingUrl, effectiveQuery, suggestions.length, selectedSuggestionIndex]);

  // Inline prefix autocompletion (e.g. `youtu` -> `youtu[be.com]`) while forward-typing at end.
  const topSuggestion = suggestions[0];
  useEffect(() => {
    if (
      !editingUrl ||
      !effectiveQuery ||
      !allowInlineCompletionRef.current ||
      isComposingRef.current ||
      selectedSuggestionIndex !== 0
    ) {
      setInlineCompletion(null);
      return;
    }
    setInlineCompletion(computeInlineAutocomplete(typedQuery, topSuggestion));
  }, [editingUrl, effectiveQuery, typedQuery, topSuggestion, selectedSuggestionIndex]);

  // Highlight the autocompleted suffix inline so typing replaces it seamlessly.
  useLayoutEffect(() => {
    if (!editingUrl || !inlineCompletion || isComposingRef.current) {
      return;
    }
    if (inlineCompletion.length <= typedQuery.length) {
      return;
    }
    const input = inputRef.current;
    if (input && document.activeElement === input) {
      input.setSelectionRange(typedQuery.length, inlineCompletion.length);
    }
  }, [editingUrl, inlineCompletion, typedQuery, inputRef]);

  const commitUrl = useCallback((): void => {
    clearBlurTimer();
    const value = typedQuery.trim();
    if (value) {
      invoke(bridge.navigatePane(paneId, value));
    }
    closeTopAutocompleteImmediately();
    onStopUrlEdit();
  }, [clearBlurTimer, typedQuery, bridge, paneId, closeTopAutocompleteImmediately, onStopUrlEdit]);

  const activateSuggestion = useCallback(
    (suggestion: UrlSuggestion): void => {
      clearBlurTimer();
      if (suggestion.kind === 'pane' && suggestion.paneId) {
        invoke(bridge.focusPane(suggestion.paneId));
      } else if (suggestion.kind === 'tab' && suggestion.tabId) {
        invoke(bridge.selectTab(suggestion.tabId));
      } else if (suggestion.url) {
        invoke(bridge.navigatePane(paneId, suggestion.url));
      }
      closeTopAutocompleteImmediately();
      onStopUrlEdit();
    },
    [clearBlurTimer, bridge, paneId, closeTopAutocompleteImmediately, onStopUrlEdit],
  );

  const cancelUrl = useCallback(
    (immediateClose = false): void => {
      clearBlurTimer();
      setTypedQuery(initialDraftForUrl(paneUrl));
      setInlineCompletion(null);
      setSelectedSuggestionIndex(-1);
      allowInlineCompletionRef.current = false;
      userNavigatedRef.current = false;
      if (immediateClose) {
        closeTopAutocompleteImmediately();
      }
      onStopUrlEdit();
    },
    [clearBlurTimer, paneUrl, closeTopAutocompleteImmediately, onStopUrlEdit],
  );

  const handleExternalSelectIndex = useCallback((index: number): void => {
    userNavigatedRef.current = true;
    if (index !== 0) {
      allowInlineCompletionRef.current = false;
      setInlineCompletion(null);
    }
    setSelectedSuggestionIndex(index);
  }, []);

  const handleInputChange = useCallback(
    (event: ReactChangeEvent<HTMLInputElement>): void => {
      const nextValue = event.target.value;
      const native = event.nativeEvent as InputEvent | Event;
      const inputType =
        'inputType' in native && typeof native.inputType === 'string' ? native.inputType : '';
      const isDeleting = inputType
        ? inputType.startsWith('delete')
        : wasDeleteKeyRef.current || nextValue.length < typedQuery.length;
      wasDeleteKeyRef.current = false;
      const selStart = event.target.selectionStart;
      const selEnd = event.target.selectionEnd;
      const caretAtEnd =
        selStart === null || (selStart === nextValue.length && selEnd === nextValue.length);
      const canComplete =
        !isDeleting && !isComposingRef.current && caretAtEnd && nextValue.trim().length > 0;
      allowInlineCompletionRef.current = canComplete;
      if (!canComplete) {
        setInlineCompletion(null);
      }
      setTypedQuery(nextValue);
      userNavigatedRef.current = false;
      const nextTrimmed = nextValue.trim();
      const nextEffective = nextTrimmed === paneUrl.trim() ? '' : nextTrimmed;
      lastEffectiveQueryRef.current = nextEffective;
      setSelectedSuggestionIndex(nextEffective ? 0 : -1);
    },
    [typedQuery.length, paneUrl],
  );

  const handleCompositionStart = useCallback((): void => {
    isComposingRef.current = true;
    allowInlineCompletionRef.current = false;
    setInlineCompletion(null);
  }, []);

  const handleCompositionEnd = useCallback((event: ReactCompositionEvent<HTMLInputElement>): void => {
    isComposingRef.current = false;
    const nextValue = event.currentTarget.value;
    setTypedQuery(nextValue);
  }, []);

  const handleInputKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>): void => {
      if (event.key === 'Backspace' || event.key === 'Delete') {
        wasDeleteKeyRef.current = true;
        allowInlineCompletionRef.current = false;
        return;
      }
      if ((event.key === 'ArrowRight' || event.key === 'End') && inlineCompletion) {
        allowInlineCompletionRef.current = false;
        setTypedQuery(inlineCompletion);
        setInlineCompletion(null);
        return;
      }
      if (event.key === 'ArrowLeft' || event.key === 'Home') {
        allowInlineCompletionRef.current = false;
        if (inlineCompletion) {
          setInlineCompletion(null);
        }
        return;
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        event.stopPropagation();
        userNavigatedRef.current = true;
        allowInlineCompletionRef.current = false;
        setInlineCompletion(null);
        if (suggestions.length > 0) {
          setSelectedSuggestionIndex((prev) =>
            prev < 0 ? 0 : (prev + 1) % suggestions.length,
          );
        }
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        userNavigatedRef.current = true;
        allowInlineCompletionRef.current = false;
        setInlineCompletion(null);
        if (suggestions.length > 0) {
          setSelectedSuggestionIndex((prev) =>
            prev <= 0 ? suggestions.length - 1 : prev - 1,
          );
        }
        return;
      }
      if (event.key === 'Tab' && suggestions.length > 0) {
        const target =
          selectedSuggestionIndex >= 0 ? suggestions[selectedSuggestionIndex] : suggestions[0];
        if (target && target.kind !== 'tab' && target.kind !== 'search' && target.url) {
          event.preventDefault();
          event.stopPropagation();
          allowInlineCompletionRef.current = false;
          setInlineCompletion(null);
          setTypedQuery(target.url);
          userNavigatedRef.current = true;
          setSelectedSuggestionIndex(-1);
        }
        return;
      }
      if (event.key === 'Enter') {
        if (isComposingRef.current || event.nativeEvent.isComposing) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        if (selectedSuggestionIndex >= 0 && suggestions[selectedSuggestionIndex]) {
          activateSuggestion(suggestions[selectedSuggestionIndex]);
          return;
        }
        commitUrl();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancelUrl(true);
      }
    },
    [
      inlineCompletion,
      suggestions,
      selectedSuggestionIndex,
      activateSuggestion,
      commitUrl,
      cancelUrl,
    ],
  );

  return {
    typedQuery,
    inputValue,
    suggestions,
    selectedSuggestionIndex,
    handleExternalSelectIndex,
    handleInputChange,
    handleInputKeyDown,
    handleCompositionStart,
    handleCompositionEnd,
    activateSuggestion,
    cancelUrl,
  };
}

export interface UrlAutocompletePopoverProps {
  open: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  query: string;
  currentUrl: string;
  suggestions: UrlSuggestion[];
  selectedIndex: number;
  onSelectIndex: (index: number) => void;
  onActivate: (suggestion: UrlSuggestion) => void;
  /** Pane id used when routing autocomplete through the native `#top-popover` layer. */
  paneId?: string;
  /** Shell bridge used to drive `#top-popover` in Electron mode. */
  bridge?: TildeShellBridge;
  /** Explicit mock-mode override (defaults to `!hasInjectedShellBridge()`). */
  mockMode?: boolean;
  /** Current workspace top-popover state so closing autocomplete never clobbers another popover. */
  activeTopPopover?: TopPopoverState | null;
  /** Called when `#top-popover` closes externally (Escape, backdrop click, or suggestion click). */
  onExternalClose?: () => void;
}

/**
 * Headless coordinator that projects URL autocomplete state into the unified
 * top-layer `#top-popover` overlay (`TopPopoverHost.tsx`), avoiding any DOM
 * portal inside base shell chrome or `#pane-header`.
 */
export function UrlAutocompletePopover({
  open,
  anchorRef,
  query,
  suggestions,
  selectedIndex,
  onSelectIndex,
  paneId,
  bridge,
  activeTopPopover,
  onExternalClose,
}: UrlAutocompletePopoverProps) {
  const openedTopPopoverRef = useRef(false);
  const observedOpenRef = useRef(false);
  const closeTimerRef = useRef<number | null>(null);
  const activeTopPopoverRef = useRef(activeTopPopover);
  activeTopPopoverRef.current = activeTopPopover;
  const paneIdRef = useRef(paneId);
  paneIdRef.current = paneId;
  const bridgeRef = useRef(bridge);
  bridgeRef.current = bridge;
  const onExternalCloseRef = useRef(onExternalClose);
  onExternalCloseRef.current = onExternalClose;
  const onSelectIndexRef = useRef(onSelectIndex);
  onSelectIndexRef.current = onSelectIndex;
  const selectedIndexRef = useRef(selectedIndex);
  selectedIndexRef.current = selectedIndex;
  const suggestionsRef = useRef(suggestions);
  suggestionsRef.current = suggestions;
  const lastSentSelectionRef = useRef<number>(selectedIndex);
  const prevRemoteSelectionRef = useRef<number | undefined>(activeTopPopover?.selectedIndex);
  const lastPayloadSigRef = useRef<string>('');
  const lastBaseSigRef = useRef<string>('');

  const useTopLayer = Boolean(paneId) && typeof bridge?.openTopPopover === 'function';
  const suggestionSig = useMemo(() => suggestionListSignature(suggestions), [suggestions]);
  const activeTopPopoverKind = activeTopPopover?.kind;
  const activeTopPopoverPaneId = activeTopPopover?.paneId;
  const activeTopPopoverQuery = activeTopPopover?.query;
  const activeTopPopoverSelectedIndex = activeTopPopover?.selectedIndex;

  const clearPendingTopClose = (): void => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  const closeTopPopoverIfAutocomplete = (): void => {
    const current = activeTopPopoverRef.current;
    if (!current || current.kind !== 'url-autocomplete') {
      return;
    }
    if (paneIdRef.current && current.paneId && current.paneId !== paneIdRef.current) {
      return;
    }
    invoke(bridgeRef.current?.closeTopPopover?.());
  };

  // Sync hover/selection updates from `#top-popover` back to the URL input so
  // hovering a row and then pressing ArrowDown/Enter stays 100% in sync.
  // Only react when `activeTopPopover.selectedIndex` itself changes so a stale
  // snapshot from before our own `openTopPopover` round-trip never rolls back
  // keyboard navigation (`ArrowDown` / `ArrowUp`).
  useEffect(() => {
    if (!useTopLayer || !open || !paneId) {
      prevRemoteSelectionRef.current = undefined;
      return;
    }
    if (
      activeTopPopoverKind === 'url-autocomplete' &&
      activeTopPopoverPaneId === paneId &&
      (activeTopPopoverQuery ?? '') === query
    ) {
      observedOpenRef.current = true;
      const remoteIdx = activeTopPopoverSelectedIndex;
      const prevRemoteIdx = prevRemoteSelectionRef.current;
      prevRemoteSelectionRef.current = remoteIdx;
      if (
        typeof remoteIdx === 'number' &&
        remoteIdx !== prevRemoteIdx &&
        remoteIdx !== lastSentSelectionRef.current &&
        remoteIdx !== selectedIndexRef.current
      ) {
        lastSentSelectionRef.current = remoteIdx;
        // Update lastPayloadSigRef for the remote-originated selection so the
        // resulting re-render does NOT echo `openTopPopover` back to main.
        if (lastBaseSigRef.current) {
          lastPayloadSigRef.current = `${lastBaseSigRef.current}|${remoteIdx}`;
        }
        onSelectIndexRef.current(remoteIdx);
      }
    }
  }, [
    useTopLayer,
    open,
    paneId,
    query,
    activeTopPopoverKind,
    activeTopPopoverPaneId,
    activeTopPopoverQuery,
    activeTopPopoverSelectedIndex,
  ]);

  // Exit local URL edit mode whenever `#top-popover` closes externally
  // (e.g. Escape handled in main process, backdrop click, or suggestion click).
  useEffect(() => {
    if (!useTopLayer || !open) {
      observedOpenRef.current = false;
      return;
    }
    const matchesThisAutocomplete =
      activeTopPopoverKind === 'url-autocomplete' &&
      activeTopPopoverPaneId === paneId;
    if (matchesThisAutocomplete) {
      observedOpenRef.current = true;
      return;
    }
    if (observedOpenRef.current) {
      observedOpenRef.current = false;
      openedTopPopoverRef.current = false;
      lastPayloadSigRef.current = '';
      lastBaseSigRef.current = '';
      clearPendingTopClose();
      onExternalCloseRef.current?.();
    }
  }, [useTopLayer, open, paneId, activeTopPopoverKind, activeTopPopoverPaneId]);

  useEffect(() => {
    if (!useTopLayer || !paneId || !bridgeRef.current?.openTopPopover) {
      return;
    }
    if (!open) {
      observedOpenRef.current = false;
      lastPayloadSigRef.current = '';
      lastBaseSigRef.current = '';
      if (openedTopPopoverRef.current) {
        openedTopPopoverRef.current = false;
        clearPendingTopClose();
        // Defer slightly so a pointer click inside the separate `#top-popover`
        // WebContentsView (which blurs the URL input first) completes cleanly.
        closeTimerRef.current = window.setTimeout(() => {
          closeTimerRef.current = null;
          closeTopPopoverIfAutocomplete();
        }, 180);
      }
      return;
    }

    clearPendingTopClose();

    let rafId: number | null = null;

    const syncTopPopover = (): void => {
      const anchor = anchorRef.current;
      const currentBridge = bridgeRef.current;
      if (!anchor || !currentBridge?.openTopPopover) {
        return;
      }
      const rect = anchor.getBoundingClientRect();
      const hasMeasuredRect = rect.width > 0 && rect.height > 0;
      const anchorRect: Rect | undefined = hasMeasuredRect
        ? {
            x: Math.round(rect.left),
            y: Math.round(rect.top),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          }
        : undefined;
      if (!hasMeasuredRect && rafId === null) {
        rafId = window.requestAnimationFrame(() => {
          rafId = null;
          syncTopPopover();
        });
      }
      const currentSuggestions = suggestionsRef.current;
      const currentSuggestionSig = suggestionListSignature(currentSuggestions);
      const anchorSig = anchorRect
        ? `${anchorRect.x},${anchorRect.y},${anchorRect.width},${anchorRect.height}`
        : 'pane';
      const baseSig = `${paneId}|${anchorSig}|${query}|${currentSuggestionSig}`;
      const payloadSig = `${baseSig}|${selectedIndex}`;
      if (openedTopPopoverRef.current && payloadSig === lastPayloadSigRef.current) {
        return;
      }
      lastBaseSigRef.current = baseSig;
      lastPayloadSigRef.current = payloadSig;
      lastSentSelectionRef.current = selectedIndex;
      openedTopPopoverRef.current = true;
      invoke(
        currentBridge.openTopPopover({
          kind: 'url-autocomplete',
          paneId,
          ...(anchorRect ? { anchorRect } : {}),
          placement: 'below',
          query,
          selectedIndex,
          suggestions: currentSuggestions,
        }),
      );
    };

    syncTopPopover();
    window.addEventListener('resize', syncTopPopover);
    return () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      window.removeEventListener('resize', syncTopPopover);
    };
  }, [useTopLayer, open, paneId, query, selectedIndex, suggestionSig, anchorRef]);

  useEffect(() => {
    return () => {
      clearPendingTopClose();
      if (openedTopPopoverRef.current) {
        openedTopPopoverRef.current = false;
        closeTopPopoverIfAutocomplete();
      }
    };
  }, []);

  return null;
}
