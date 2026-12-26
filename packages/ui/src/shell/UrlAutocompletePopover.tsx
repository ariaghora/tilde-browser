import { useEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import type {
  Rect,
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
      const score = scoreItem(tab.title, tab.group, 36);
      if (score === null) {
        continue;
      }
      seenIds.add(id);
      results.push({
        id,
        kind: 'tab',
        title: tab.title || 'Untitled',
        url: tab.group
          ? `${tab.group}, ${tab.paneCount} ${tab.paneCount === 1 ? 'pane' : 'panes'}`
          : `${tab.paneCount} ${tab.paneCount === 1 ? 'pane' : 'panes'}`,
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
  const top = results.slice(0, 7);

  if (effectiveQuery) {
    top.push({
      id: `search:${effectiveQuery}`,
      kind: 'search',
      title: `Search the web for “${effectiveQuery}”`,
      url: `https://duckduckgo.com/?q=${encodeURIComponent(effectiveQuery)}`,
      badge: 'Search',
      score: -10,
    });
  }

  return top;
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

    const syncTopPopover = (): void => {
      const anchor = anchorRef.current;
      const currentBridge = bridgeRef.current;
      if (!anchor || !currentBridge?.openTopPopover) {
        return;
      }
      const rect = anchor.getBoundingClientRect();
      const anchorRect: Rect = {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      };
      const currentSuggestions = suggestionsRef.current;
      const currentSuggestionSig = suggestionListSignature(currentSuggestions);
      const baseSig = `${paneId}|${anchorRect.x},${anchorRect.y},${anchorRect.width},${anchorRect.height}|${query}|${currentSuggestionSig}`;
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
          anchorRect,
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
