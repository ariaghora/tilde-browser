import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  FloatingPaneSnapshot,
  TildeShellBridge,
  TopPopoverState,
  WorkspaceSnapshot,
} from '../bridge-types';
import { getShellBridge, tagDocumentRuntime } from '../bridge';
import { syncDocumentTheme } from '../shared/theme';
import { FloatingPaneIsland } from './FloatingPaneIsland';

const FLOATING_CHROME_OUTSET = 6;

function readFloatingPaneIdFromHash(): string {
  const raw = window.location.hash.replace(/^#floating-pane=/, '');
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Document of a floating pane's dedicated chrome/rim WebContentsView
 * (`index.html#floating-pane=<paneId>`).
 *
 * Mounted above tiled pane WebContentsViews and directly beneath this floating
 * pane's own live web WebContentsView. Translates view-local drag coordinates
 * into window coordinates for docking drags via the overlay.
 */
export function FloatingPaneChromeApp() {
  const bridge = getShellBridge();
  const paneId = useMemo(() => readFloatingPaneIdFromHash(), []);
  const [state, setState] = useState<WorkspaceSnapshot | null>(null);
  const [editingUrl, setEditingUrl] = useState(false);
  const originRef = useRef({ x: 0, y: 0 });
  const seenFocusRequest = useRef<string | number | undefined>(undefined);
  const lastPaneRef = useRef<FloatingPaneSnapshot | null>(null);

  useLayoutEffect(() => {
    tagDocumentRuntime();
    document.documentElement.dataset.surface = 'floating-pane';
  }, []);

  useEffect(() => {
    let alive = true;
    bridge
      .getState()
      .then((next) => {
        if (alive) setState(next);
      })
      .catch((error) => {
        console.error('[tilde] failed to read workspace state for floating chrome', error);
      });
    const unsubscribe = bridge.onStateChange((next) => {
      if (alive) setState(next);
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

  const livePane =
    (state?.floatingPanes ?? []).find((candidate) => candidate.id === paneId) ?? null;
  if (livePane) {
    lastPaneRef.current = livePane;
    originRef.current = {
      x: Math.round(livePane.rect.x) - FLOATING_CHROME_OUTSET,
      y: Math.round(livePane.rect.y) - FLOATING_CHROME_OUTSET,
    };
  }
  const pane = livePane ?? lastPaneRef.current;

  const urlFocusRequestId = state?.urlFocusRequestId;
  const activePaneId = state?.activePaneId;

  useEffect(() => {
    if (urlFocusRequestId === undefined || urlFocusRequestId === seenFocusRequest.current) {
      return;
    }
    seenFocusRequest.current = urlFocusRequestId;
    if (activePaneId === paneId) {
      setEditingUrl(true);
    }
  }, [urlFocusRequestId, activePaneId, paneId]);

  // Translate view-local coordinates into window coordinates for overlay docking drags
  // and `#top-popover` anchors.
  const windowBridge = useMemo<TildeShellBridge>(
    () => ({
      ...bridge,
      startPaneDrag: (id, x, y) =>
        bridge.startPaneDrag(id, x + originRef.current.x, y + originRef.current.y),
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

  if (!pane) {
    return null;
  }

  return (
    <div
      className="floating-chrome-root"
      data-focused={state?.windowFocused === false ? 'false' : 'true'}
    >
      <FloatingPaneIsland
        pane={pane}
        bridge={windowBridge}
        workspace={state}
        editingUrl={editingUrl}
        onStartUrlEdit={() => setEditingUrl(true)}
        onStopUrlEdit={() => setEditingUrl(false)}
        mockMode={false}
        chromeSurface
      />
    </div>
  );
}
