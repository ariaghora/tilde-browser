import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, RefObject } from 'react';
import { createPortal } from 'react-dom';
import type {
  Rect,
  TildeShellBridge,
  TopPopoverState,
  UrlSuggestion,
  WorkspaceSnapshot,
} from '../bridge-types';
import { hasInjectedShellBridge, invoke } from '../bridge';
import { fuzzyMatch, looksLikeNavigableUrl, splitHighlightSegments } from '../command/fuzzy';
import { Favicon } from '../shared/Favicon';
import { compactDomain, displayTitle, normalizeAddressInput } from '../shared/format';
import { GlobeIcon, HistoryIcon, SearchIcon, StarIcon } from '../shared/icons';
import { LiquidGlassLensFilter, trackGlassPointer, useLiquidGlassLens } from './LiquidGlass';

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
}

function HighlightedText({ text, query }: { text: string; query: string }) {
  const trimmed = query.trim();
  if (!trimmed) {
    return <>{text}</>;
  }
  const match = fuzzyMatch(trimmed, text);
  if (!match || match.indices.length === 0) {
    return <>{text}</>;
  }
  const segments = splitHighlightSegments(text, match.indices);
  return (
    <>
      {segments.map((segment, index) =>
        segment.highlighted ? (
          <mark key={index} className="url-ac__match">
            {segment.text}
          </mark>
        ) : (
          <span key={index}>{segment.text}</span>
        ),
      )}
    </>
  );
}

export function UrlAutocompletePopover({
  open,
  anchorRef,
  query,
  currentUrl,
  suggestions,
  selectedIndex,
  onSelectIndex,
  onActivate,
  paneId,
  bridge,
  mockMode,
  activeTopPopover,
}: UrlAutocompletePopoverProps) {
  const [boxStyle, setBoxStyle] = useState<CSSProperties | null>(null);
  const [popoverRef, lens] = useLiquidGlassLens();
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const openedTopPopoverRef = useRef(false);
  const closeTimerRef = useRef<number | null>(null);
  const activeTopPopoverRef = useRef(activeTopPopover);
  activeTopPopoverRef.current = activeTopPopover;
  const bridgeRef = useRef(bridge);
  bridgeRef.current = bridge;

  const isMock = mockMode ?? (typeof window === 'undefined' || !hasInjectedShellBridge());
  const useTopLayer =
    !isMock &&
    Boolean(paneId) &&
    typeof bridge?.openTopPopover === 'function';

  const clearPendingTopClose = (): void => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  const closeTopPopoverIfAutocomplete = (): void => {
    const current = activeTopPopoverRef.current;
    if (current && current.kind !== 'none' && current.kind !== 'url-autocomplete') {
      return;
    }
    invoke(bridgeRef.current?.closeTopPopover?.());
  };

  useLayoutEffect(() => {
    if (!useTopLayer || !paneId || !bridge?.openTopPopover) {
      return;
    }
    if (!open) {
      if (openedTopPopoverRef.current) {
        openedTopPopoverRef.current = false;
        clearPendingTopClose();
        // Defer slightly so a pointer click inside the separate `#top-popover`
        // WebContentsView (which blurs the URL input first) completes cleanly.
        closeTimerRef.current = window.setTimeout(() => {
          closeTimerRef.current = null;
          closeTopPopoverIfAutocomplete();
        }, 150);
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
      openedTopPopoverRef.current = true;
      invoke(
        bridge.openTopPopover({
          kind: 'url-autocomplete',
          paneId,
          anchorRect,
          placement: 'below',
          query,
        }),
      );
    };

    syncTopPopover();
    window.addEventListener('resize', syncTopPopover);
    return () => {
      window.removeEventListener('resize', syncTopPopover);
    };
  }, [useTopLayer, open, paneId, query, anchorRef, bridge]);

  useEffect(() => {
    return () => {
      clearPendingTopClose();
      if (openedTopPopoverRef.current) {
        openedTopPopoverRef.current = false;
        closeTopPopoverIfAutocomplete();
      }
    };
  }, []);

  useLayoutEffect(() => {
    if (!open || useTopLayer) {
      setBoxStyle(null);
      return;
    }
    const updatePosition = (): void => {
      const anchor = anchorRef.current;
      if (!anchor) {
        return;
      }
      const rect = anchor.getBoundingClientRect();
      const viewportWidth = window.innerWidth || 1200;
      const viewportHeight = window.innerHeight || 800;
      const width = Math.min(Math.max(rect.width, 280), Math.min(540, viewportWidth - 16));
      const left = Math.max(8, Math.min(rect.left, viewportWidth - width - 8));
      const top = rect.bottom + 6;
      const maxHeight = Math.max(120, Math.min(340, viewportHeight - top - 12));
      setBoxStyle({
        position: 'fixed',
        left: Math.round(left),
        top: Math.round(top),
        width: Math.round(width),
        maxHeight: Math.round(maxHeight),
      });
    };

    updatePosition();
    window.addEventListener('resize', updatePosition);
    return () => {
      window.removeEventListener('resize', updatePosition);
    };
  }, [open, useTopLayer, anchorRef, suggestions.length]);

  useEffect(() => {
    if (!open || useTopLayer || selectedIndex < 0) {
      return;
    }
    itemRefs.current[selectedIndex]?.scrollIntoView({ block: 'nearest' });
  }, [open, useTopLayer, selectedIndex]);

  if (
    useTopLayer ||
    !open ||
    suggestions.length === 0 ||
    !boxStyle ||
    typeof document === 'undefined'
  ) {
    return null;
  }

  const highlightQuery = query.trim() === currentUrl.trim() ? '' : query;

  return createPortal(
    <div
      ref={popoverRef}
      className={`url-ac${lens ? ' has-lens' : ''}`}
      style={{
        ...boxStyle,
        ...(lens ? ({ '--lens': `url(#${lens.filterId})` } as CSSProperties) : undefined),
      }}
      role="listbox"
      aria-label="URL suggestions"
      data-no-drag
      onPointerMove={trackGlassPointer}
      onPointerDown={(event) => {
        // Keep focus on the URL input while clicking suggestions.
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      {lens ? <LiquidGlassLensFilter lens={lens} /> : null}
      <div className="url-ac__list">
        {suggestions.map((item, index) => {
          const isSelected = index === selectedIndex;
          const displayUrl =
            item.kind === 'tab'
              ? item.url
              : item.kind === 'search'
                ? 'DuckDuckGo Search'
                : compactDomain(item.url) || item.url;
          return (
            <button
              key={item.id}
              ref={(node) => {
                itemRefs.current[index] = node;
              }}
              type="button"
              role="option"
              aria-selected={isSelected}
              className={`url-ac__item${isSelected ? ' is-selected' : ''}`}
              onMouseEnter={() => onSelectIndex(index)}
              onClick={() => onActivate(item)}
            >
              <span className={`url-ac__icon url-ac__icon--${item.kind}`}>
                {item.kind === 'search' ? (
                  <SearchIcon size={14} />
                ) : item.kind === 'url' ? (
                  <GlobeIcon size={14} />
                ) : item.kind === 'bookmark' ? (
                  <StarIcon size={14} filled />
                ) : item.kind === 'history' && !item.faviconUrl ? (
                  <HistoryIcon size={14} />
                ) : (
                  <Favicon
                    faviconUrl={item.faviconUrl}
                    title={item.title}
                    url={item.kind === 'tab' ? undefined : item.url}
                    size={15}
                  />
                )}
              </span>
              <span className="url-ac__body">
                <span className="url-ac__title">
                  <HighlightedText text={item.title} query={highlightQuery} />
                </span>
                <span className="url-ac__url">
                  <HighlightedText text={displayUrl} query={highlightQuery} />
                </span>
              </span>
              {item.badge ? (
                <span className={`url-ac__badge url-ac__badge--${item.kind}`}>
                  {item.badge}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
      <div className="url-ac__footer" aria-hidden="true">
        <span>↑↓ select</span>
        <span>↵ open</span>
        <span>⇥ fill</span>
        <span>esc close</span>
      </div>
    </div>,
    document.body,
  );
}
