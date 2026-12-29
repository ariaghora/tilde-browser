import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  PaneSnapshot,
  TildeShellBridge,
  TopPopoverState,
  WorkspaceSnapshot,
} from '../bridge-types';
import { getShellBridge, invoke, tagDocumentRuntime } from '../bridge';
import { syncDocumentTheme } from '../shared/theme';
import { PaneHeader } from './PaneHeader';

export interface FloatingPaneHeaderProps {
  /** Optional mock-mode override forwarded to `PaneHeader`. */
  mockMode?: boolean;
}

/**
 * Document of the floating pane titlebar view (`index.html#pane-header`).
 *
 * With auto-hide titlebars the page view covers its whole pane, so the main
 * process attaches this small view above it, sized to the titlebar of the one
 * pane named in `floatingHeader`. The document fills its view with that pane's
 * header.
 */
export function FloatingPaneHeaderApp({ mockMode }: FloatingPaneHeaderProps = {}) {
  const bridge = getShellBridge();
  const [state, setState] = useState<WorkspaceSnapshot | null>(null);
  const [editing, setEditing] = useState(false);
  const lastPaneRef = useRef<PaneSnapshot | null>(null);
  const originRef = useRef({ x: 0, y: 0 });
  const seenFocusRequest = useRef<string | number | undefined>(undefined);

  useLayoutEffect(() => {
    tagDocumentRuntime();
    document.documentElement.dataset.surface = 'pane-header';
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
        console.error('[tilde] failed to read workspace state', error);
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

  // Pointer positions and popover anchor rects in this document are relative to
  // the titlebar view; the drag protocol and `#top-popover` speak window coordinates.
  const dragBridge = useMemo<TildeShellBridge>(
    () => ({
      ...bridge,
      startPaneDrag: (paneId, x, y) =>
        bridge.startPaneDrag(paneId, x + originRef.current.x, y + originRef.current.y),
      updatePaneDrag: (x, y, shiftPressed, altPressed) =>
        bridge.updatePaneDrag(
          x + originRef.current.x,
          y + originRef.current.y,
          shiftPressed,
          altPressed,
        ),
      ...(typeof bridge.openTopPopover === 'function'
        ? {
            openTopPopover: (popoverState: TopPopoverState) =>
              bridge.openTopPopover!({
                ...popoverState,
                anchorRect:
                  popoverState.anchorRect &&
                  popoverState.anchorRect.width > 0 &&
                  popoverState.anchorRect.height > 0
                    ? {
                        x: Math.round(popoverState.anchorRect.x + originRef.current.x),
                        y: Math.round(popoverState.anchorRect.y + originRef.current.y),
                        width: Math.round(popoverState.anchorRect.width),
                        height: Math.round(popoverState.anchorRect.height),
                      }
                    : undefined,
              }),
          }
        : {}),
    }),
    [bridge],
  );

  const floating = state?.floatingHeader ?? null;
  const livePane = floating
    ? (state?.panes.find((candidate) => candidate.id === floating.paneId) ?? null)
    : null;
  if (livePane) {
    lastPaneRef.current = livePane;
  }
  if (floating) {
    originRef.current = { x: floating.rect.x, y: floating.rect.y };
  }
  // Keep the last pane while the titlebar fades out.
  const pane = livePane ?? lastPaneRef.current;
  const dragging = Boolean(floating?.dragging || state?.dragActive);
  const visible = Boolean(floating?.visible && livePane && !dragging);
  const floatingPaneId = floating?.paneId ?? null;
  const urlFocusRequestId = state?.urlFocusRequestId;

  useEffect(() => {
    if (!visible) {
      setEditing(false);
    }
  }, [visible]);

  // ⌘L: the main process reveals the titlebar and bumps the request id.
  // Only enter editing once the floating header is visible for the active tiled pane
  // so animated splits (0px frame 0) never drop the focus request.
  useEffect(() => {
    if (urlFocusRequestId === undefined || urlFocusRequestId === seenFocusRequest.current) {
      return;
    }
    const autoHide = state?.paneHeaderAutoHide !== false;
    const activePaneId = state?.activePaneId;
    const activeIsTiled = Boolean(
      activePaneId && state?.panes.some((candidate) => candidate.id === activePaneId),
    );
    if (!autoHide || !activeIsTiled) {
      seenFocusRequest.current = urlFocusRequestId;
      return;
    }
    if (!floatingPaneId || !visible || floatingPaneId !== activePaneId) {
      return;
    }
    seenFocusRequest.current = urlFocusRequestId;
    setEditing(true);
  }, [urlFocusRequestId, floatingPaneId, visible, state?.paneHeaderAutoHide, state?.activePaneId, state?.panes]);

  const topPopoverForPane = Boolean(
    pane &&
      state?.topPopover &&
      (state.topPopover.kind === 'site-info' ||
        state.topPopover.kind === 'url-autocomplete' ||
        state.topPopover.kind === 'pane-devtools-menu' ||
        state.topPopover.kind === 'pane-overflow-menu' ||
        state.topPopover.kind === 'translation') &&
      (state.topPopover.paneId === pane.id ||
        state.topPopover.translationTargetPaneId === pane.id),
  );

  // Keep the floating titlebar mounted while editing the URL or while a
  // top-layer popover (site info, translation, or URL autocomplete) is anchored to it.
  useEffect(() => {
    invoke(bridge.holdPaneHeader(editing || topPopoverForPane));
  }, [bridge, editing, topPopoverForPane]);

  return (
    <div className="floating-header-stack">
      <div
        className={`floating-header${visible ? ' is-visible' : ''}${dragging ? ' is-drag-hidden' : ''}${pane?.isActive ? ' is-active' : ''}`}
        onPointerDown={() => {
          if (pane && !pane.isActive) {
            invoke(bridge.focusPane(pane.id));
          }
        }}
      >
        {pane ? (
          <PaneHeader
            key={pane.id}
            pane={pane}
            bridge={dragBridge}
            workspace={state}
            extensions={state?.extensions}
            pendingExtensionInstall={state?.pendingExtensionInstall}
            editingUrl={editing && visible}
            onStartUrlEdit={() => setEditing(true)}
            onStopUrlEdit={() => setEditing(false)}
            headerHeight={floating?.rect.height ?? pane.headerRect.height}
            autoHide
            dragActive={dragging}
            mockMode={mockMode}
          />
        ) : null}
      </div>
    </div>
  );
}
