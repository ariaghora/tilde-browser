import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent } from 'react';
import type {
  FindInPageSnapshot,
  PaneSnapshot,
  TildeShellBridge,
  WorkspaceSnapshot,
} from '../bridge-types';
import { getShellBridge, invoke, tagDocumentRuntime } from '../bridge';
import { syncDocumentTheme } from '../shared/theme';
import {
  ChevronDownIcon,
  ChevronUpIcon,
  SearchIcon,
  XIcon,
} from '../shared/icons';

export interface FindInPageBarProps {
  find: FindInPageSnapshot;
  bridge: TildeShellBridge;
  /** Optional inline anchor style (e.g. anchored top-right over a pane rect). */
  style?: CSSProperties;
  className?: string;
}

/**
 * Compact native macOS Find-in-Page popover anchored top-right over the active pane.
 * Ready to render inside the shell overlay layer (`mockMode`), inside the
 * floating header host (`index.html#pane-header`), or standalone (`index.html#find-bar`).
 */
export function FindInPageBar({ find, bridge, style, className }: FindInPageBarProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [query, setQuery] = useState(find.query);
  const [matchCase, setMatchCase] = useState(Boolean(find.matchCase));

  useEffect(() => {
    setQuery(find.query);
  }, [find.query, find.paneId]);

  useEffect(() => {
    setMatchCase(Boolean(find.matchCase));
  }, [find.matchCase]);

  useEffect(() => {
    if (!find.open) {
      return;
    }
    const input = inputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
  }, [find.open, find.paneId, find.focusRequestId]);

  if (!find.open) {
    return null;
  }

  const hasQuery = query.trim().length > 0;
  const hasMatches = find.totalMatches > 0;

  const runSearch = (nextQuery: string, nextMatchCase = matchCase): void => {
    setQuery(nextQuery);
    invoke(
      bridge.findInPage?.(find.paneId, nextQuery, {
        forward: true,
        findNext: false,
        matchCase: nextMatchCase,
      }),
    );
  };

  const stepMatch = (forward: boolean): void => {
    if (!query.trim()) {
      return;
    }
    invoke(
      bridge.findInPage?.(find.paneId, query, {
        forward,
        findNext: true,
        matchCase,
      }),
    );
  };

  const closeFind = (): void => {
    invoke(bridge.stopFindInPage?.(find.paneId, true));
  };

  const toggleMatchCase = (): void => {
    const next = !matchCase;
    setMatchCase(next);
    if (query.trim()) {
      invoke(
        bridge.findInPage?.(find.paneId, query, {
          forward: true,
          findNext: false,
          matchCase: next,
        }),
      );
    }
    inputRef.current?.focus();
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeFind();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      stepMatch(!event.shiftKey);
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'g') {
      event.preventDefault();
      event.stopPropagation();
      stepMatch(!event.shiftKey);
    }
  };

  const statusLabel = hasQuery
    ? hasMatches
      ? `${find.activeMatchOrdinal} / ${find.totalMatches}`
      : 'No matches'
    : '';

  return (
    <div
      role="search"
      aria-label="Find in page"
      className={`find-bar tilde-popover-surface${hasQuery && !hasMatches ? ' is-empty' : ''}${className ? ` ${className}` : ''}`}
      style={style}
      data-no-drag
      onPointerDown={(event) => event.stopPropagation()}
    >
      <SearchIcon size={14} className="find-bar__icon" />
      <input
        ref={inputRef}
        type="text"
        className="find-bar__input"
        value={query}
        placeholder="Find in page…"
        spellCheck={false}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        aria-label="Find in page"
        onChange={(event) => runSearch(event.target.value)}
        onKeyDown={handleKeyDown}
      />

      {statusLabel ? (
        <span
          className={`find-bar__count${!hasMatches ? ' is-zero' : ''}`}
          aria-live="polite"
        >
          {statusLabel}
        </span>
      ) : null}

      <button
        type="button"
        className={`find-bar__case${matchCase ? ' is-active' : ''}`}
        title="Match Case"
        aria-label="Match Case"
        aria-pressed={matchCase}
        onClick={toggleMatchCase}
      >
        Aa
      </button>

      <span className="find-bar__divider" aria-hidden="true" />

      <button
        type="button"
        className="find-bar__btn"
        title="Previous Match (⇧↵)"
        aria-label="Previous Match"
        disabled={!hasQuery || !hasMatches}
        onClick={() => stepMatch(false)}
      >
        <ChevronUpIcon size={14} />
      </button>
      <button
        type="button"
        className="find-bar__btn"
        title="Next Match (↵)"
        aria-label="Next Match"
        disabled={!hasQuery || !hasMatches}
        onClick={() => stepMatch(true)}
      >
        <ChevronDownIcon size={14} />
      </button>
      <button
        type="button"
        className="find-bar__btn find-bar__btn--close"
        title="Close Find Bar (Esc)"
        aria-label="Close Find Bar"
        onClick={closeFind}
      >
        <XIcon size={14} />
      </button>
    </div>
  );
}

/**
 * Computes top-right overlay coordinates inside a pane's visible area for the
 * floating Find in Page bar.
 */
export function findBarStyleForPane(
  pane: PaneSnapshot,
  autoHide: boolean,
  windowWidth: number,
  isFloating = false,
): CSSProperties {
  const top = autoHide && !isFloating ? pane.rect.y + 10 : pane.contentRect.y + 10;
  const right = Math.max(10, windowWidth - (pane.rect.x + pane.rect.width) + 10);
  const maxWidth = Math.max(220, pane.rect.width - 20);
  return {
    position: 'fixed',
    top: Math.round(top),
    right: Math.round(right),
    maxWidth: Math.round(maxWidth),
  };
}

/**
 * Standalone transparent host (`index.html#find-bar`) so the Electron main
 * process can mount Find in Page as a dedicated top-layer WebContentsView.
 */
export function FindInPageHostApp() {
  const bridge = getShellBridge();
  const [state, setState] = useState<WorkspaceSnapshot | null>(null);

  useLayoutEffect(() => {
    tagDocumentRuntime();
    document.documentElement.dataset.surface = 'find-bar';
  }, []);

  useEffect(() => {
    let alive = true;
    bridge
      .getState()
      .then((next) => {
        if (alive) {
          setState(next);
        }
      })
      .catch((error) => {
        console.error('[tilde] failed to read workspace state for find bar', error);
      });
    const unsubscribe = bridge.onStateChange((next) => {
      if (alive) {
        setState(next);
      }
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [bridge]);

  const resolvedTheme = state?.resolvedTheme;
  useEffect(() => {
    return syncDocumentTheme(resolvedTheme);
  }, [resolvedTheme]);

  const find = state?.findInPage;
  if (!find || !find.open) {
    return null;
  }

  return (
    <div className="find-host-root">
      <FindInPageBar find={find} bridge={bridge} />
    </div>
  );
}
