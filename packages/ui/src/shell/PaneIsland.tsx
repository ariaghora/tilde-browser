import type { PaneSnapshot, TildeShellBridge } from '../bridge-types';
import { PaneHeader } from './PaneHeader';
import { MockPage } from './MockPage';

export interface PaneIslandProps {
  pane: PaneSnapshot;
  bridge: TildeShellBridge;
  editingUrl: boolean;
  onStartUrlEdit: (paneId: string) => void;
  onStopUrlEdit: () => void;
  mockMode: boolean;
}

export function PaneIsland({
  pane,
  bridge,
  editingUrl,
  onStartUrlEdit,
  onStopUrlEdit,
  mockMode,
}: PaneIslandProps) {
  const headerHeight = pane.headerRect.height || 28;

  return (
    <section
      className={`pane-island${pane.isActive ? ' is-active' : ''}`}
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
      <PaneHeader
        pane={pane}
        bridge={bridge}
        editingUrl={editingUrl}
        onStartUrlEdit={onStartUrlEdit}
        onStopUrlEdit={onStopUrlEdit}
        headerHeight={headerHeight}
      />
      <div className="pane-content">{mockMode ? <MockPage pane={pane} /> : null}</div>
    </section>
  );
}

function invokeFocus(bridge: TildeShellBridge, paneId: string): void {
  bridge.focusPane(paneId).catch((error) => {
    console.error('[tilde] focusPane failed', error);
  });
}
