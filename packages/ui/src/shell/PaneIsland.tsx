import type { PaneSnapshot, TildeShellBridge, WorkspaceSnapshot } from '../bridge-types';
import { PaneHeader } from './PaneHeader';
import { MockPage } from './MockPage';

export interface PaneIslandProps {
  pane: PaneSnapshot;
  bridge: TildeShellBridge;
  workspace?: WorkspaceSnapshot | null;
  editingUrl: boolean;
  onStartUrlEdit: (paneId: string) => void;
  onStopUrlEdit: () => void;
  mockMode: boolean;
  /** Titlebars hide and float over the page, which fills the pane. */
  autoHide: boolean;
  dragActive?: boolean;
}

export function PaneIsland({
  pane,
  bridge,
  workspace,
  editingUrl,
  onStartUrlEdit,
  onStopUrlEdit,
  mockMode,
  autoHide,
  dragActive,
}: PaneIslandProps) {
  const headerHeight = pane.headerRect.height || 28;
  const header = (
    <PaneHeader
      pane={pane}
      bridge={bridge}
      workspace={workspace}
      editingUrl={editingUrl}
      onStartUrlEdit={onStartUrlEdit}
      onStopUrlEdit={onStopUrlEdit}
      headerHeight={headerHeight}
      autoHide={autoHide}
      dragActive={dragActive}
    />
  );

  // Auto-hide in Electron: the page view covers the whole island, and the
  // titlebar is a separate view above it (FloatingPaneHeader). In the browser
  // preview there is no page view, so the titlebar floats here with CSS.
  let titlebar = header;
  if (autoHide) {
    titlebar = mockMode ? (
      <>
        <div className="pane-float-hotzone" aria-hidden="true" />
        <div className={`pane-float${editingUrl ? ' is-held' : ''}`}>{header}</div>
      </>
    ) : (
      <></>
    );
  }

  return (
    <section
      className={`pane-island${pane.isActive ? ' is-active' : ''}${autoHide ? ' is-autohide' : ''}`}
      style={{
        left: pane.rect.x,
        top: pane.rect.y,
        width: pane.rect.width,
        height: pane.rect.height,
      }}
      aria-label={`${pane.title || 'Untitled'} pane`}
      onPointerDown={() => {
        if (!pane.isActive) {
          invokeFocus(bridge, pane.id);
        }
      }}
    >
      {titlebar}
      <div
        className="pane-content"
        style={!mockMode && pane.pageBackground ? { background: pane.pageBackground } : undefined}
      >
        {mockMode ? <MockPage pane={pane} /> : null}
      </div>
    </section>
  );
}

function invokeFocus(bridge: TildeShellBridge, paneId: string): void {
  bridge.focusPane(paneId).catch((error) => {
    console.error('[tilde] focusPane failed', error);
  });
}
