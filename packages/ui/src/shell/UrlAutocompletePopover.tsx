import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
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

  const scoreItem = (title: string, url: string, boost: number): number | null => {
    if (!effectiveQuery) {
      return boost;
    }
    const titleMatch = fuzzyMatch(effectiveQuery, title);
    const urlMatch = fuzzyMatch(effectiveQuery, url);
    const best = Math.max(
      titleMatch ? titleMatch.score + 12 : -Infinity,
      urlMatch ? urlMatch.score : -Infinity,
    );
    return Number.isFinite(best) ? best + boost : null;
  };

  if (effectiveQuery && looksLikeNavigableUrl(effectiveQuery)) {
    const normalized = normalizeAddressInput(effectiveQuery);
    seenUrls.add(normalized.url.toLowerCase());
    results.push({
      id: `url:${normalized.url}`,
      kind: 'url',
      title: normalized.url,
      url: normalized.url,
      badge: 'Go',
      score: 1000,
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
      const key = pane.url.toLowerCase();
      if (!pane.url || seenUrls.has(key)) {
        continue;
      }
      const title = displayTitle(pane);
      const score = scoreItem(title, pane.url, 42);
      if (score === null) {
        continue;
      }
      seenUrls.add(key);
      results.push({
        id: `pane:${pane.id}`,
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
      const score = scoreItem(tab.title, tab.group, 36);
      if (score === null) {
        continue;
      }
      results.push({
        id: `tab:${tab.id}`,
        kind: 'tab',
        title: tab.title || 'Untitled',
        url: tab.group ? `${tab.group} · ${tab.paneCount} ${tab.paneCount === 1 ? 'pane' : 'panes'}` : `${tab.paneCount} ${tab.paneCount === 1 ? 'pane' : 'panes'}`,
        faviconUrl: tab.faviconUrl,
        badge: 'Switch tab',
        tabId: tab.id,
        score,
      });
    }

    for (const bookmark of workspace.bookmarks ?? []) {
      const key = bookmark.url.toLowerCase();
      if (seenUrls.has(key)) {
        continue;
      }
      const score = scoreItem(bookmark.title, bookmark.url, 32);
      if (score === null) {
        continue;
      }
      seenUrls.add(key);
      results.push({
        id: `bm:${bookmark.id}`,
        kind: 'bookmark',
        title: bookmark.title,
        url: bookmark.url,
        faviconUrl: bookmark.faviconUrl,
        badge: 'Bookmark',
        score,
      });
    }

    for (const entry of workspace.history ?? []) {
      const key = entry.url.toLowerCase();
      if (seenUrls.has(key)) {
        continue;
      }
      const score = scoreItem(entry.title, entry.url, 18);
      if (score === null) {
        continue;
      }
      seenUrls.add(key);
      results.push({
        id: `hist:${entry.url}`,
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
  const localSuggestions = useMemo(
    () => (open ? buildLocalUrlSuggestions(query, currentUrl, paneId, workspace) : []),
    [open, query, currentUrl, paneId, workspace],
  );
  const [remoteSuggestions, setRemoteSuggestions] = useState<UrlSuggestion[] | null>(null);
  const requestSeqRef = useRef(0);

  useEffect(() => {
    if (!open || !bridge.queryUrlSuggestions) {
      setRemoteSuggestions(null);
      return;
    }
    const seq = ++requestSeqRef.current;
    const raw = query.trim();
    const effective = raw === currentUrl.trim() ? '' : raw;
    bridge
      .queryUrlSuggestions(effective, paneId)
      .then((items) => {
        if (requestSeqRef.current === seq && Array.isArray(items) && items.length > 0) {
          setRemoteSuggestions(items);
        }
      })
      .catch(() => {
        // Local workspace suggestions remain as an instant fallback.
      });
  }, [open, query, currentUrl, paneId, bridge]);

  if (!open) {
    return [];
  }
  return remoteSuggestions && remoteSuggestions.length > 0 ? remoteSuggestions : localSuggestions;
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
  const lastSentSelectionRef = useRef<number>(selectedIndex);
  const prevRemoteSelectionRef = useRef<number | undefined>(activeTopPopover?.selectedIndex);
  const lastPayloadSigRef = useRef<string>('');

  const useTopLayer = Boolean(paneId) && typeof bridge?.openTopPopover === 'function';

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
      activeTopPopover?.kind === 'url-autocomplete' &&
      activeTopPopover.paneId === paneId
    ) {
      observedOpenRef.current = true;
      const remoteIdx = activeTopPopover.selectedIndex;
      const prevRemoteIdx = prevRemoteSelectionRef.current;
      prevRemoteSelectionRef.current = remoteIdx;
      if (
        typeof remoteIdx === 'number' &&
        remoteIdx !== prevRemoteIdx &&
        remoteIdx !== lastSentSelectionRef.current
      ) {
        lastSentSelectionRef.current = remoteIdx;
        onSelectIndex(remoteIdx);
      }
    }
  }, [useTopLayer, open, paneId, activeTopPopover?.kind, activeTopPopover?.paneId, activeTopPopover?.selectedIndex, onSelectIndex]);

  // Exit local URL edit mode whenever `#top-popover` closes externally
  // (e.g. Escape handled in main process, backdrop click, or suggestion click).
  useEffect(() => {
    if (!useTopLayer || !open) {
      observedOpenRef.current = false;
      return;
    }
    const matchesThisAutocomplete =
      activeTopPopover?.kind === 'url-autocomplete' &&
      activeTopPopover.paneId === paneId;
    if (matchesThisAutocomplete) {
      observedOpenRef.current = true;
      return;
    }
    if (observedOpenRef.current) {
      observedOpenRef.current = false;
      openedTopPopoverRef.current = false;
      lastPayloadSigRef.current = '';
      clearPendingTopClose();
      onExternalCloseRef.current?.();
    }
  }, [useTopLayer, open, paneId, activeTopPopover?.kind, activeTopPopover?.paneId]);

  useLayoutEffect(() => {
    if (!useTopLayer || !paneId || !bridge?.openTopPopover) {
      return;
    }
    if (!open) {
      observedOpenRef.current = false;
      lastPayloadSigRef.current = '';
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
      if (!anchor || !bridge.openTopPopover) {
        return;
      }
      const rect = anchor.getBoundingClientRect();
      const anchorRect: Rect = {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      };
      const suggestionSig = suggestions
        .map((s) => `${s.id}|${s.kind}|${s.title}|${s.url}|${s.badge ?? ''}|${s.paneId ?? ''}|${s.tabId ?? ''}`)
        .join('\n');
      const payloadSig = `${paneId}|${anchorRect.x},${anchorRect.y},${anchorRect.width},${anchorRect.height}|${query}|${selectedIndex}|${suggestionSig}`;
      if (
        openedTopPopoverRef.current &&
        payloadSig === lastPayloadSigRef.current &&
        activeTopPopoverRef.current?.kind === 'url-autocomplete' &&
        activeTopPopoverRef.current?.paneId === paneId
      ) {
        return;
      }
      lastPayloadSigRef.current = payloadSig;
      lastSentSelectionRef.current = selectedIndex;
      openedTopPopoverRef.current = true;
      invoke(
        bridge.openTopPopover({
          kind: 'url-autocomplete',
          paneId,
          anchorRect,
          placement: 'below',
          query,
          selectedIndex,
          suggestions,
        }),
      );
    };

    syncTopPopover();
    window.addEventListener('resize', syncTopPopover);
    return () => {
      window.removeEventListener('resize', syncTopPopover);
    };
  }, [useTopLayer, open, paneId, query, selectedIndex, suggestions, anchorRef, bridge]);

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
