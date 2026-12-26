import type { MouseEvent as ReactMouseEvent } from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  PaneErrorSnapshot as BridgePaneErrorSnapshot,
  PaneSnapshot,
  TildeShellBridge,
  WorkspaceSnapshot,
} from '../bridge-types';
import { invoke } from '../bridge';
import { PaneHeader } from './PaneHeader';
import { MockPage } from './MockPage';
import {
  PaneErrorCard,
  type PaneErrorKind as CardPaneErrorKind,
  type PaneErrorSnapshot as CardPaneErrorSnapshot,
} from './PaneErrorCard';
import { PaneSleepCard } from './PaneSleepCard';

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
  const [busyAction, setBusyAction] = useState<'reload' | 'clear-site-data' | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setBusyAction(null);
  }, [pane.error?.occurredAt, pane.error?.url, pane.error?.code]);

  const isZoomed = Boolean(
    pane.isZoomed || (workspace?.zoomedPaneId && workspace.zoomedPaneId === pane.id),
  );
  const errorCardSnapshot = useMemo(
    () => (pane.error ? toErrorCardSnapshot(pane.error, pane.url) : null),
    [pane.error, pane.url],
  );
  const hasError = Boolean(errorCardSnapshot);
  const isSleeping = Boolean(pane.isSleeping && !hasError);

  const handleRetry = async (): Promise<void> => {
    setBusyAction('reload');
    try {
      await (bridge.retryPane ? bridge.retryPane(pane.id) : bridge.reloadPane(pane.id));
    } catch (error) {
      console.error('[tilde] retryPane failed', error);
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  };

  const handleGoBack = (): void => {
    invoke(bridge.goBack(pane.id));
  };

  const handleClearSiteData = async (origin: string): Promise<void> => {
    if (!bridge.clearSiteData) {
      return;
    }
    const targetUrl = pane.error?.url || origin;
    setBusyAction('clear-site-data');
    try {
      await bridge.clearSiteData(targetUrl, pane.id);
    } catch (error) {
      console.error('[tilde] clearSiteData failed', error);
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  };

  const handleWake = (): void => {
    invoke(bridge.wakePane?.(pane.id));
  };

  const handleClose = (): void => {
    invoke(bridge.closePane(pane.id));
  };

  const handleSleepingStageClick = (event: ReactMouseEvent<HTMLDivElement>): void => {
    if (!isSleeping) {
      return;
    }
    const target = event.target as Element | null;
    if (target?.closest('.tilde-pane-sleep-card, button')) {
      return;
    }
    handleWake();
  };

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
      mockMode={mockMode}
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
      className={`pane-island${pane.isActive ? ' is-active' : ''}${autoHide ? ' is-autohide' : ''}${isZoomed ? ' is-zoomed' : ''}`}
      data-zoomed={isZoomed ? 'true' : undefined}
      style={{
        left: pane.rect.x,
        top: pane.rect.y,
        width: pane.rect.width,
        height: pane.rect.height,
        ...(isZoomed
          ? {
              boxShadow:
                '0 0 0 2px var(--color-accent-soft), 0 0 18px rgba(122, 162, 255, 0.22)',
            }
          : undefined),
      }}
      aria-label={`${pane.title || 'Untitled'} pane`}
      onPointerDown={(event) => {
        const target = event.target as Element | null;
        if (target?.closest('.pane-title, .pane-domain-pill, .pane-url-field')) {
          return;
        }
        if (!pane.isActive) {
          invokeFocus(bridge, pane.id);
        }
      }}
    >
      {titlebar}
      <div
        className="pane-content"
        style={
          !mockMode && pane.pageBackground && !hasError && !isSleeping
            ? { background: pane.pageBackground }
            : undefined
        }
        onClick={isSleeping ? handleSleepingStageClick : undefined}
      >
        {errorCardSnapshot ? (
          <PaneErrorCard
            error={errorCardSnapshot}
            onReload={handleRetry}
            onGoBack={handleGoBack}
            onClearSiteData={bridge.clearSiteData ? handleClearSiteData : undefined}
            busyAction={busyAction}
          />
        ) : isSleeping ? (
          <PaneSleepCard
            title={pane.title}
            url={pane.url}
            faviconUrl={pane.faviconUrl}
            sleptAt={pane.sleptAt}
            onWake={handleWake}
            onClose={handleClose}
          />
        ) : mockMode ? (
          <MockPage pane={pane} />
        ) : null}
      </div>
      {isZoomed ? (
        <div
          className="pane-zoom-rim"
          aria-hidden="true"
          style={{
            position: 'absolute',
            inset: 0,
            borderRadius: 'inherit',
            pointerEvents: 'none',
            zIndex: 6,
            boxShadow:
              'inset 0 0 0 1.5px var(--color-accent), inset 0 1px 0 rgba(214, 232, 255, 0.45)',
          }}
        />
      ) : null}
    </section>
  );
}

function mapPaneErrorKind(error: BridgePaneErrorSnapshot): CardPaneErrorKind {
  const desc = error.description.toLowerCase();
  switch (error.kind) {
    case 'dns':
      return 'dns';
    case 'tls':
      return 'ssl';
    case 'crash':
      return desc.includes('oom') || desc.includes('out of memory') ? 'oom' : 'crashed';
    case 'network':
      return error.code === -7 || desc.includes('timed_out') || desc.includes('timeout')
        ? 'timeout'
        : 'network';
    case 'http':
    case 'unknown':
    default:
      return 'unknown';
  }
}

function toErrorCardSnapshot(
  error: BridgePaneErrorSnapshot,
  fallbackUrl: string,
): CardPaneErrorSnapshot {
  const kind = mapPaneErrorKind(error);
  const isHttp = error.kind === 'http';
  const hasCode = Number.isFinite(error.code) && error.code !== 0;
  return {
    kind,
    errorCode: hasCode ? error.code : undefined,
    errorDescription: error.description || '',
    title: isHttp && hasCode ? `Page returned error ${error.code}` : '',
    message: isHttp
      ? error.description
        ? `The server responded with ${error.description}.`
        : 'The server returned an error response while loading this page.'
      : '',
    failedUrl: error.url || fallbackUrl || '',
    occurredAt: error.occurredAt,
    canGoBack: Boolean(error.canGoBack),
  };
}

function invokeFocus(bridge: TildeShellBridge, paneId: string): void {
  bridge.focusPane(paneId).catch((error) => {
    console.error('[tilde] focusPane failed', error);
  });
}
