import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { WorkspaceSnapshot } from '../bridge-types';
import { getShellBridge, hasInjectedShellBridge, invoke, tagDocumentRuntime } from '../bridge';
import '../command/command.css';
import { CommandBar } from '../command/CommandBar';
import { TopTabBar } from './TopTabBar';
import { SideTabBar } from './SideTabBar';
import { PaneIsland } from './PaneIsland';
import { FloatingPaneIsland } from './FloatingPaneIsland';
import { Gutter } from './Gutter';
import { FindInPageBar, findBarStyleForPane } from './FindInPageBar';

export function App() {
  const bridge = getShellBridge();
  const [state, setState] = useState<WorkspaceSnapshot | null>(null);
  const [editingPaneId, setEditingPaneId] = useState<string | null>(null);
  const lastFocusRequest = useRef<string | number | undefined>(undefined);
  const focusRequestSeen = useRef(false);
  const mockMode = !hasInjectedShellBridge();

  useLayoutEffect(() => {
    tagDocumentRuntime();
  }, []);

  useEffect(() => {
    let alive = true;
    const shellBridge = getShellBridge();
    shellBridge
      .getState()
      .then((next) => {
        if (alive) {
          setState(next);
        }
      })
      .catch((error) => {
        console.error('[tilde] failed to read workspace state', error);
      });
    const unsubscribe = shellBridge.onStateChange((next) => {
      if (alive) {
        setState(next);
      }
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, []);

  const urlFocusRequestId = state?.urlFocusRequestId;
  const activePaneId = state?.activePaneId;

  useEffect(() => {
    if (urlFocusRequestId === undefined) {
      return;
    }
    if (!focusRequestSeen.current) {
      focusRequestSeen.current = true;
      lastFocusRequest.current = urlFocusRequestId;
      if (activePaneId) {
        setEditingPaneId(activePaneId);
      }
      return;
    }
    if (urlFocusRequestId !== lastFocusRequest.current) {
      lastFocusRequest.current = urlFocusRequestId;
      if (activePaneId) {
        setEditingPaneId(activePaneId);
      }
    }
  }, [urlFocusRequestId, activePaneId]);

  useEffect(() => {
    if (!editingPaneId || !state) {
      return;
    }
    const exists =
      state.panes.some((pane) => pane.id === editingPaneId) ||
      (state.floatingPanes ?? []).some((pane) => pane.id === editingPaneId);
    if (!exists) {
      setEditingPaneId(null);
    }
  }, [editingPaneId, state]);

  // Wake Tilde's docking overlay when an external URL is dragged onto shell chrome
  // (tab bar, pane headers, gutters, or window edge insets). Ignores internal tab drags.
  useEffect(() => {
    const isExternalUrlDrag = (dt: DataTransfer | null): boolean => {
      if (!dt || !dt.types) return false;
      const types = Array.from(dt.types);
      if (types.includes('text/tilde-tab-id')) return false;
      return types.includes('text/uri-list') || types.includes('URL') || types.includes('text/x-moz-url');
    };
    const resolveDropEffect = (dt: DataTransfer | null, altKey: boolean): 'copy' | 'link' | 'move' => {
      const allowed = dt?.effectAllowed ?? 'all';
      const unrestricted =
        !allowed || allowed === 'all' || allowed === 'uninitialized' || allowed === 'none';
      const allowsCopy =
        unrestricted ||
        allowed === 'copy' ||
        allowed === 'copyLink' ||
        allowed === 'copyMove';
      const allowsLink =
        unrestricted ||
        allowed === 'link' ||
        allowed === 'copyLink' ||
        allowed === 'linkMove';
      if (altKey && allowsCopy) return 'copy';
      if (allowsLink) return 'link';
      if (allowsCopy) return 'copy';
      return 'move';
    };
    const handleShellDrag = (event: DragEvent): void => {
      if (!isExternalUrlDrag(event.dataTransfer)) return;
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = resolveDropEffect(event.dataTransfer, event.altKey);
      }
      invoke(
        bridge.startLinkDrag?.({
          pointerX: event.clientX,
          pointerY: event.clientY,
          altPressed: event.altKey,
          isExternal: true,
        }),
      );
    };
    const handleShellDrop = (event: DragEvent): void => {
      if (!isExternalUrlDrag(event.dataTransfer)) return;
      event.preventDefault();
      const uriList = event.dataTransfer?.getData('text/uri-list') || '';
      const plainText = event.dataTransfer?.getData('text/plain') || '';
      invoke(
        bridge.endLinkDrag?.(true, {
          uriList,
          plainText,
          pointerX: event.clientX,
          pointerY: event.clientY,
          altPressed: event.altKey,
        }),
      );
    };
    window.addEventListener('dragenter', handleShellDrag, false);
    window.addEventListener('dragover', handleShellDrag, false);
    window.addEventListener('drop', handleShellDrop, false);
    return () => {
      window.removeEventListener('dragenter', handleShellDrag, false);
      window.removeEventListener('dragover', handleShellDrag, false);
      window.removeEventListener('drop', handleShellDrop, false);
    };
  }, [bridge]);

  const handleStartUrlEdit = (paneId: string): void => {
    setEditingPaneId(paneId);
    if (state && state.activePaneId !== paneId) {
      invoke(bridge.focusPane(paneId));
    }
  };

  const handleStopUrlEdit = (): void => {
    setEditingPaneId(null);
  };

  if (!state) {
    return <div className="app-root" data-focused="true" aria-busy="true" />;
  }

  const floatingPanes = state.floatingPanes ?? [];
  const findState = state.findInPage?.open ? state.findInPage : null;
  const findTargetTiled = findState
    ? state.panes.find((pane) => pane.id === findState.paneId) ?? null
    : null;
  const findTargetFloating = findState
    ? floatingPanes.find((pane) => pane.id === findState.paneId) ?? null
    : null;
  const findTargetPane = findTargetTiled ?? findTargetFloating;
  // In Electron (`!mockMode`), the main process hosts `index.html#find-bar` in a
  // dedicated top-layer WebContentsView above all pane views so it is never occluded.
  const showShellFindBar = Boolean(findState && findTargetPane && mockMode);

  return (
    <div
      className="app-root"
      data-focused={state.windowFocused ? 'true' : 'false'}
      data-fullscreen={state.isFullScreen ? 'true' : 'false'}
      data-tab-bar={state.tabBarMode}
    >
      {state.tabBarMode === 'top' ? <TopTabBar state={state} bridge={bridge} /> : null}
      {state.tabBarMode === 'side' ? <SideTabBar state={state} bridge={bridge} /> : null}
      <div className="workspace-layer">
        {state.panes.map((pane) => (
          <PaneIsland
            key={pane.id}
            pane={pane}
            bridge={bridge}
            workspace={state}
            editingUrl={editingPaneId === pane.id}
            onStartUrlEdit={handleStartUrlEdit}
            onStopUrlEdit={handleStopUrlEdit}
            mockMode={mockMode}
            autoHide={state.paneHeaderAutoHide}
            dragActive={Boolean(state.dragActive)}
          />
        ))}
        {state.gutters.map((gutter) => (
          <Gutter key={gutter.splitPath} gutter={gutter} bridge={bridge} />
        ))}
      </div>
      {mockMode && floatingPanes.length > 0 ? (
        <div className="floating-layer">
          {floatingPanes.map((pane) => (
            <FloatingPaneIsland
              key={pane.id}
              pane={pane}
              bridge={bridge}
              workspace={state}
              editingUrl={editingPaneId === pane.id}
              onStartUrlEdit={handleStartUrlEdit}
              onStopUrlEdit={handleStopUrlEdit}
              mockMode={mockMode}
            />
          ))}
        </div>
      ) : null}
      {showShellFindBar && findState && findTargetPane ? (
        <FindInPageBar
          find={findState}
          bridge={bridge}
          style={findBarStyleForPane(
            findTargetPane,
            state.paneHeaderAutoHide,
            state.windowSize.width,
            Boolean(findTargetFloating),
          )}
        />
      ) : null}
      {mockMode ? <CommandBar /> : null}
    </div>
  );
}
