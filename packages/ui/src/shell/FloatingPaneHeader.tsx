import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PaneSnapshot, TildeShellBridge, WorkspaceSnapshot } from '../bridge-types';
import { getShellBridge, invoke, tagDocumentRuntime } from '../bridge';
import { FindInPageBar } from './FindInPageBar';
import { PaneHeader } from './PaneHeader';

/**
 * Document of the floating pane titlebar view (`index.html#pane-header`).
 *
 * With auto-hide titlebars the page view covers its whole pane, so the main
 * process attaches this small view above it, sized to the titlebar of the one
 * pane named in `floatingHeader`. The document fills its view with that pane's
 * header.
 */
export function FloatingPaneHeaderApp() {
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

  // Pointer positions in this document are relative to the titlebar view; the
  // drag protocol speaks window coordinates.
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
  const findState = state?.findInPage ?? null;
  const showFindBar = Boolean(
    findState?.open && pane && findState.paneId === pane.id && !dragging,
  );

  useEffect(() => {
    if (!visible) {
      setEditing(false);
    }
  }, [visible]);

  // ⌘L: the main process reveals the titlebar and bumps the request id.
  useEffect(() => {
    if (urlFocusRequestId === undefined || urlFocusRequestId === seenFocusRequest.current) {
      return;
    }
    seenFocusRequest.current = urlFocusRequestId;
    if (floatingPaneId) {
      setEditing(true);
    }
  }, [urlFocusRequestId, floatingPaneId]);

  // Keep the floating titlebar mounted while editing the URL or searching in page.
  useEffect(() => {
    invoke(bridge.holdPaneHeader(editing || showFindBar));
  }, [bridge, editing, showFindBar]);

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
            editingUrl={editing && visible}
            onStartUrlEdit={() => setEditing(true)}
            onStopUrlEdit={() => setEditing(false)}
            headerHeight={floating?.rect.height ?? pane.headerRect.height}
            autoHide
            dragActive={dragging}
          />
        ) : null}
      </div>
      {showFindBar && findState ? (
        <div className="floating-header-find">
          <FindInPageBar find={findState} bridge={dragBridge} />
        </div>
      ) : null}
    </div>
  );
}
