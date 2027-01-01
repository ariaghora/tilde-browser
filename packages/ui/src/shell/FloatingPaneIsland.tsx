import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
} from 'react';
import type {
  FloatingPaneSnapshot,
  PaneErrorSnapshot as BridgePaneErrorSnapshot,
  Rect,
  TildeShellBridge,
  WorkspaceSnapshot,
} from '../bridge-types';
import { invoke } from '../bridge';
import { displayTitle, formatZoomPercent } from '../shared/format';
import { Favicon } from '../shared/Favicon';
import {
  buildTranslateTooltip,
  isTranslationActiveState,
  isTranslationBusyState,
  shouldShowPaneTranslateTrigger,
} from '../shared/translation';
import {
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  LanguagesIcon,
  LockIcon,
  MoreHorizontalIcon,
  PuzzleIcon,
  ReloadIcon,
  StarIcon,
  Volume2Icon,
  VolumeXIcon,
} from '../shared/icons';
import { MockPage } from './MockPage';
import {
  PaneErrorCard,
  type PaneErrorKind as CardPaneErrorKind,
  type PaneErrorSnapshot as CardPaneErrorSnapshot,
} from './PaneErrorCard';
import { PaneSleepCard } from './PaneSleepCard';
import {
  extractChromeWebStoreIdFromUrl,
} from './PaneHeader';
import {
  UrlAutocompletePopover,
  useOmniboxInput,
} from './UrlAutocompletePopover';

export interface FloatingPaneIslandProps {
  pane: FloatingPaneSnapshot;
  bridge: TildeShellBridge;
  workspace?: WorkspaceSnapshot | null;
  editingUrl: boolean;
  onStartUrlEdit: (paneId: string) => void;
  onStopUrlEdit: () => void;
  mockMode: boolean;
  /** True when hosted inside a dedicated per-floating-pane Electron WebContentsView. */
  chromeSurface?: boolean;
}

type ResizeDirection = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

const MIN_WIDTH = 320;
const MIN_HEIGHT = 200;

const RESIZE_HANDLES: Array<{ dir: ResizeDirection; label: string }> = [
  { dir: 'n', label: 'Resize top edge' },
  { dir: 's', label: 'Resize bottom edge' },
  { dir: 'e', label: 'Resize right edge' },
  { dir: 'w', label: 'Resize left edge' },
  { dir: 'nw', label: 'Resize top-left corner' },
  { dir: 'ne', label: 'Resize top-right corner' },
  { dir: 'sw', label: 'Resize bottom-left corner' },
  { dir: 'se', label: 'Resize bottom-right corner' },
];

export function FloatingPaneIsland({
  pane,
  bridge,
  workspace,
  editingUrl,
  onStartUrlEdit,
  onStopUrlEdit,
  mockMode,
  chromeSurface = false,
}: FloatingPaneIslandProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const urlFieldRef = useRef<HTMLDivElement | null>(null);
  const suppressClickRef = useRef(false);
  const cleanupRef = useRef<(() => void) | null>(null);
  const rafRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const blurTimerRef = useRef<number | null>(null);
  const [isMoving, setIsMoving] = useState(false);
  const [resizingDir, setResizingDir] = useState<ResizeDirection | null>(null);
  const [busyAction, setBusyAction] = useState<'reload' | 'clear-site-data' | null>(null);
  const useTopLayerAutocomplete = typeof bridge.openTopPopover === 'function';
  const overflowMenuOpen =
    workspace?.topPopover?.kind === 'pane-overflow-menu' &&
    workspace.topPopover.paneId === pane.id;
  const translationPopoverOpen =
    workspace?.topPopover?.kind === 'translation' &&
    (workspace.topPopover.translationTargetPaneId === pane.id ||
      workspace.topPopover.paneId === pane.id);

  const clearBlurTimer = useCallback((): void => {
    if (blurTimerRef.current !== null) {
      window.clearTimeout(blurTimerRef.current);
      blurTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setBusyAction(null);
  }, [pane.error?.occurredAt, pane.error?.url, pane.error?.code]);

  const closeTopAutocompleteImmediately = useCallback((): void => {
    if (!useTopLayerAutocomplete) {
      return;
    }
    if (workspace?.topPopover?.kind === 'url-autocomplete') {
      invoke(bridge.closeTopPopover?.());
    }
  }, [useTopLayerAutocomplete, workspace?.topPopover?.kind, bridge]);

  const {
    typedQuery,
    inputValue,
    suggestions,
    selectedSuggestionIndex,
    handleExternalSelectIndex,
    handleInputChange,
    handleInputKeyDown,
    handleCompositionStart,
    handleCompositionEnd,
    activateSuggestion,
    cancelUrl,
  } = useOmniboxInput({
    paneId: pane.id,
    paneUrl: pane.url,
    editingUrl,
    bridge,
    workspace,
    inputRef,
    clearBlurTimer,
    closeTopAutocompleteImmediately,
    onStopUrlEdit,
  });

  useEffect(() => {
    if (editingUrl && (overflowMenuOpen || translationPopoverOpen)) {
      invoke(bridge.closeTopPopover?.());
    }
  }, [editingUrl, overflowMenuOpen, translationPopoverOpen, bridge]);

  const cancelScheduledFrame = (): void => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      clearBlurTimer();
      cancelScheduledFrame();
      if (cleanupRef.current) {
        cleanupRef.current();
        cleanupRef.current = null;
      }
      document.body.classList.remove(
        'is-moving-floating',
        'is-resizing-floating',
        'is-dragging-pane',
      );
    };
  }, []);

  const clearListeners = (): void => {
    cancelScheduledFrame();
    if (cleanupRef.current) {
      cleanupRef.current();
      cleanupRef.current = null;
    }
  };

  const focusThisFloatingPane = (): void => {
    if (!pane.isActive) {
      invoke(bridge.focusFloatingPane(pane.id));
    }
  };

  const handleInputBlur = (): void => {
    if (!useTopLayerAutocomplete) {
      cancelUrl(false);
      return;
    }
    clearBlurTimer();
    blurTimerRef.current = window.setTimeout(() => {
      blurTimerRef.current = null;
      cancelUrl(false);
    }, 180);
  };

  /**
   * Starts a docking drag session for this floating pane so the user can drop
   * it into any tiled split zone, swap target, or workspace edge via the drag
   * overlay.
   */
  const beginDockingDrag = (
    pointerId: number,
    captureEl: HTMLElement,
    initialClientX: number,
    initialClientY: number,
  ): void => {
    clearListeners();
    setIsMoving(false);
    document.body.classList.remove('is-moving-floating');
    document.body.classList.add('is-dragging-pane');

    let finished = false;
    let lastX = initialClientX;
    let lastY = initialClientY;

    invoke(bridge.startPaneDrag(pane.id, initialClientX, initialClientY));

    const finishDockDrag = (commit: boolean): void => {
      if (finished) return;
      finished = true;
      document.body.classList.remove('is-dragging-pane');
      clearListeners();
      if (captureEl.hasPointerCapture?.(pointerId)) {
        try {
          captureEl.releasePointerCapture(pointerId);
        } catch {
          // Ignore if already released.
        }
      }
      invoke(bridge.endPaneDrag(commit));
    };

    const handleMove = (moveEvent: PointerEvent): void => {
      if (moveEvent.pointerId !== pointerId || finished) return;
      lastX = moveEvent.clientX;
      lastY = moveEvent.clientY;
      invoke(
        bridge.updatePaneDrag(
          moveEvent.clientX,
          moveEvent.clientY,
          moveEvent.shiftKey,
          moveEvent.altKey,
        ),
      );
    };

    const handleUp = (upEvent: PointerEvent): void => {
      if (upEvent.pointerId === pointerId) {
        finishDockDrag(true);
      }
    };

    const handleCancel = (cancelEvent: PointerEvent): void => {
      if (cancelEvent.pointerId === pointerId) {
        finishDockDrag(false);
      }
    };

    const handleKey = (keyEvent: KeyboardEvent): void => {
      if (finished) return;
      if (keyEvent.type === 'keydown' && keyEvent.key === 'Escape') {
        keyEvent.preventDefault();
        keyEvent.stopPropagation();
        finishDockDrag(false);
        return;
      }
      if (keyEvent.key === 'Shift' || keyEvent.key === 'Alt') {
        invoke(bridge.updatePaneDrag(lastX, lastY, keyEvent.shiftKey, keyEvent.altKey));
      }
    };

    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    window.addEventListener('pointercancel', handleCancel);
    window.addEventListener('keydown', handleKey, true);
    window.addEventListener('keyup', handleKey, true);
    cleanupRef.current = () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
      window.removeEventListener('pointercancel', handleCancel);
      window.removeEventListener('keydown', handleKey, true);
      window.removeEventListener('keyup', handleKey, true);
    };
  };

  const handleHeaderPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0 || editingUrl) {
      return;
    }
    const target = event.target as Element | null;
    if (target && target.closest('button, input, textarea, [data-no-drag]')) {
      return;
    }
    event.stopPropagation();
    suppressClickRef.current = false;
    focusThisFloatingPane();

    clearListeners();

    const pointerId = event.pointerId;
    const startScreenX = event.screenX;
    const startScreenY = event.screenY;
    const startX = pane.rect.x;
    const startY = pane.rect.y;
    let moved = false;
    let pendingPos: { x: number; y: number } | null = null;

    const headerEl = event.currentTarget;
    try {
      headerEl.setPointerCapture(pointerId);
    } catch {
      // Best-effort capture; window listeners handle movement.
    }

    const flushPendingMove = (): void => {
      rafRef.current = null;
      if (!pendingPos) return;
      const { x, y } = pendingPos;
      pendingPos = null;
      invoke(bridge.moveFloatingPane(pane.id, x, y));
    };

    const handleMove = (moveEvent: PointerEvent): void => {
      if (moveEvent.pointerId !== pointerId) {
        return;
      }
      const dx = moveEvent.screenX - startScreenX;
      const dy = moveEvent.screenY - startScreenY;
      if (!moved && Math.hypot(dx, dy) <= 3) {
        return;
      }
      if (moveEvent.shiftKey) {
        suppressClickRef.current = true;
        beginDockingDrag(pointerId, headerEl, moveEvent.clientX, moveEvent.clientY);
        return;
      }
      if (!moved) {
        moved = true;
        suppressClickRef.current = true;
        setIsMoving(true);
        document.body.classList.add('is-moving-floating');
      }
      pendingPos = { x: Math.round(startX + dx), y: Math.round(startY + dy) };
      if (rafRef.current === null) {
        rafRef.current = window.requestAnimationFrame(flushPendingMove);
      }
    };

    const finishMove = (): void => {
      cancelScheduledFrame();
      if (pendingPos) {
        const { x, y } = pendingPos;
        pendingPos = null;
        invoke(bridge.moveFloatingPane(pane.id, x, y));
      }
      setIsMoving(false);
      document.body.classList.remove('is-moving-floating');
      clearListeners();
      if (headerEl.hasPointerCapture?.(pointerId)) {
        try {
          headerEl.releasePointerCapture(pointerId);
        } catch {
          // Ignore if already released.
        }
      }
    };

    const handleUp = (upEvent: PointerEvent): void => {
      if (upEvent.pointerId === pointerId) {
        finishMove();
      }
    };

    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    window.addEventListener('pointercancel', handleUp);
    window.addEventListener('blur', finishMove);
    cleanupRef.current = () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
      window.removeEventListener('pointercancel', handleUp);
      window.removeEventListener('blur', finishMove);
    };
  };

  const handleOverflowButtonClick = (event: ReactMouseEvent<HTMLButtonElement>): void => {
    event.stopPropagation();
    if (overflowMenuOpen) {
      invoke(bridge.closeTopPopover?.());
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    invoke(
      bridge.openTopPopover?.({
        kind: 'pane-overflow-menu',
        paneId: pane.id,
        anchorRect: {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
        placement: 'below',
      }),
    );
  };

  const handleTranslateButtonClick = (event: ReactMouseEvent<HTMLButtonElement>): void => {
    event.stopPropagation();
    if (translationPopoverOpen) {
      invoke(bridge.closeTopPopover?.());
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    invoke(
      bridge.openTopPopover?.({
        kind: 'translation',
        paneId: pane.id,
        translationTargetPaneId: pane.id,
        anchorRect: {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
        placement: 'below',
      }),
    );
  };

  const handleResizePointerDown =
    (dir: ResizeDirection) =>
    (event: ReactPointerEvent<HTMLDivElement>): void => {
      if (event.button !== 0) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      focusThisFloatingPane();

      clearListeners();

      const pointerId = event.pointerId;
      const startScreenX = event.screenX;
      const startScreenY = event.screenY;
      const startRect: Rect = { ...pane.rect };
      const handleEl = event.currentTarget;
      let pendingRect: Rect | null = null;

      setResizingDir(dir);
      document.body.classList.add('is-resizing-floating');
      try {
        handleEl.setPointerCapture(pointerId);
      } catch {
        // Best-effort capture; window listeners handle movement.
      }

      const flushPendingResize = (): void => {
        rafRef.current = null;
        if (!pendingRect) return;
        const next = pendingRect;
        pendingRect = null;
        invoke(bridge.resizeFloatingPane(pane.id, next));
      };

      const handleMove = (moveEvent: PointerEvent): void => {
        if (moveEvent.pointerId !== pointerId) {
          return;
        }
        const dx = moveEvent.screenX - startScreenX;
        const dy = moveEvent.screenY - startScreenY;

        let nextX = startRect.x;
        let nextY = startRect.y;
        let nextWidth = startRect.width;
        let nextHeight = startRect.height;

        if (dir.includes('e')) {
          nextWidth = Math.max(MIN_WIDTH, startRect.width + dx);
        }
        if (dir.includes('w')) {
          const maxDelta = startRect.width - MIN_WIDTH;
          const clampedDx = Math.min(dx, maxDelta);
          nextX = startRect.x + clampedDx;
          nextWidth = startRect.width - clampedDx;
        }
        if (dir.includes('s')) {
          nextHeight = Math.max(MIN_HEIGHT, startRect.height + dy);
        }
        if (dir.includes('n')) {
          const maxDelta = startRect.height - MIN_HEIGHT;
          const clampedDy = Math.min(dy, maxDelta);
          nextY = startRect.y + clampedDy;
          nextHeight = startRect.height - clampedDy;
        }

        pendingRect = {
          x: Math.round(nextX),
          y: Math.round(nextY),
          width: Math.round(nextWidth),
          height: Math.round(nextHeight),
        };
        if (rafRef.current === null) {
          rafRef.current = window.requestAnimationFrame(flushPendingResize);
        }
      };

      const finishResize = (): void => {
        cancelScheduledFrame();
        if (pendingRect) {
          const next = pendingRect;
          pendingRect = null;
          invoke(bridge.resizeFloatingPane(pane.id, next));
        }
        setResizingDir(null);
        document.body.classList.remove('is-resizing-floating');
        clearListeners();
        if (handleEl.hasPointerCapture?.(pointerId)) {
          try {
            handleEl.releasePointerCapture(pointerId);
          } catch {
            // Ignore if already released.
          }
        }
      };

      const handleUp = (upEvent: PointerEvent): void => {
        if (upEvent.pointerId === pointerId) {
          finishResize();
        }
      };

      window.addEventListener('pointermove', handleMove);
      window.addEventListener('pointerup', handleUp);
      window.addEventListener('pointercancel', handleUp);
      window.addEventListener('blur', finishResize);
      cleanupRef.current = () => {
        window.removeEventListener('pointermove', handleMove);
        window.removeEventListener('pointerup', handleUp);
        window.removeEventListener('pointercancel', handleUp);
        window.removeEventListener('blur', finishResize);
      };
    };

  const title = displayTitle(pane);
  const headerHeight = pane.headerRect.height || 28;
  const showZoomPill =
    !editingUrl && pane.zoomLevel !== undefined && Math.abs(pane.zoomLevel - 1) > 0.005;
  const translationState = pane.translation ?? null;
  const showTranslateTrigger =
    !editingUrl &&
    (shouldShowPaneTranslateTrigger(pane, workspace?.settings) || translationPopoverOpen);
  const isTranslationActive = isTranslationActiveState(translationState?.status);
  const isTranslationBusy = isTranslationBusyState(translationState?.status);
  const isTranslationError = translationState?.status === 'error';
  const translateLabel = buildTranslateTooltip(translationState, workspace?.settings);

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

  return (
    <section
      className={`floating-pane${chromeSurface ? ' is-chrome-surface' : ''}${pane.isActive ? ' is-active' : ''}${pane.alwaysOnTop ? ' is-pinned' : ''}${isZoomed ? ' is-zoomed' : ''}${isMoving ? ' is-moving' : ''}${resizingDir ? ' is-resizing' : ''}`}
      data-zoomed={isZoomed ? 'true' : undefined}
      style={
        chromeSurface
          ? undefined
          : {
              left: pane.rect.x,
              top: pane.rect.y,
              width: pane.rect.width,
              height: pane.rect.height,
              zIndex: 40 + pane.zIndex,
            }
      }
      aria-label={`${title} floating pane`}
      onPointerDown={() => {
        focusThisFloatingPane();
      }}
    >
      <div
        className={`floating-pane__header${isMoving ? ' is-dragging' : ''}`}
        style={{ height: headerHeight }}
        onPointerDown={handleHeaderPointerDown}
      >
        <Favicon faviconUrl={pane.faviconUrl} title={title} url={pane.url} size={16} />

        {editingUrl ? (
          <div ref={urlFieldRef} className="pane-url-field" data-no-drag>
            <LockIcon size={12} className="pane-url-field__icon" />
            <input
              ref={inputRef}
              className="pane-url-input"
              type="text"
              value={inputValue}
              spellCheck={false}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              aria-label="Floating pane URL"
              aria-autocomplete="list"
              aria-expanded={suggestions.length > 0}
              onChange={handleInputChange}
              onFocus={clearBlurTimer}
              onKeyDown={handleInputKeyDown}
              onCompositionStart={handleCompositionStart}
              onCompositionEnd={handleCompositionEnd}
              onBlur={handleInputBlur}
              onPointerDown={(event) => event.stopPropagation()}
            />
            <button
              type="button"
              className={`pane-url-star${pane.isBookmarked ? ' is-bookmarked' : ''}`}
              title={pane.isBookmarked ? 'Remove bookmark' : 'Bookmark this page'}
              aria-label={pane.isBookmarked ? 'Remove bookmark' : 'Bookmark this page'}
              aria-pressed={Boolean(pane.isBookmarked)}
              onPointerDown={(event) => {
                event.preventDefault();
                event.stopPropagation();
              }}
              onClick={() => invoke(bridge.toggleBookmark?.(pane.id))}
            >
              <StarIcon size={12} filled={Boolean(pane.isBookmarked)} />
            </button>
          </div>
        ) : (
          <>
            <div
              className="floating-pane__title"
              role="button"
              tabIndex={0}
              title={pane.url || title}
              onClick={() => {
                if (suppressClickRef.current) {
                  suppressClickRef.current = false;
                  return;
                }
                onStartUrlEdit(pane.id);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  onStartUrlEdit(pane.id);
                }
              }}
            >
              {title}
            </div>
            {showZoomPill ? (
              <button
                type="button"
                className="pane-zoom-pill"
                data-no-drag
                title="Reset zoom to 100% (⌘0)"
                aria-label={`Zoom ${formatZoomPercent(pane.zoomLevel ?? 1)}, click to reset`}
                onClick={() => invoke(bridge.resetPaneZoom?.(pane.id))}
              >
                {formatZoomPercent(pane.zoomLevel ?? 1)}
              </button>
            ) : null}
          </>
        )}

        <UrlAutocompletePopover
          open={editingUrl}
          anchorRef={urlFieldRef}
          query={typedQuery}
          currentUrl={pane.url}
          suggestions={suggestions}
          selectedIndex={selectedSuggestionIndex}
          onSelectIndex={handleExternalSelectIndex}
          onActivate={activateSuggestion}
          paneId={pane.id}
          bridge={bridge}
          mockMode={mockMode}
          activeTopPopover={workspace?.topPopover}
          onExternalClose={() => cancelUrl(false)}
        />

        {!editingUrl ? (
          <div className="floating-pane__actions" data-no-drag>
            {pane.isAudible || pane.isMuted ? (
              <button
                type="button"
                className={`floating-pane__audio${pane.isMuted ? ' is-muted' : ''}`}
                title={pane.isMuted ? 'Unmute pane' : 'Mute pane'}
                aria-label={pane.isMuted ? 'Unmute pane' : 'Mute pane'}
                aria-pressed={pane.isMuted}
                onClick={() => invoke(bridge.togglePaneMute?.(pane.id))}
              >
                {pane.isMuted ? <VolumeXIcon size={14} /> : <Volume2Icon size={14} />}
              </button>
            ) : null}
            <button
              type="button"
              className="pane-action"
              title="Back"
              aria-label="Back"
              disabled={!pane.canGoBack}
              onClick={() => invoke(bridge.goBack(pane.id))}
            >
              <ChevronLeftIcon />
            </button>
            <button
              type="button"
              className="pane-action"
              title="Forward"
              aria-label="Forward"
              disabled={!pane.canGoForward}
              onClick={() => invoke(bridge.goForward(pane.id))}
            >
              <ChevronRightIcon />
            </button>
            <button
              type="button"
              className="pane-action"
              title="Reload (⇧-click for Hard Reload)"
              aria-label="Reload"
              onClick={(e) =>
                invoke(bridge.reloadPane(pane.id, e.shiftKey ? { ignoreCache: true } : undefined))
              }
            >
              <ReloadIcon />
            </button>
            {(() => {
              const cwsExtensionId = extractChromeWebStoreIdFromUrl(pane.url ?? '');
              if (!cwsExtensionId) {
                return null;
              }
              const activePending = workspace?.pendingExtensionInstall ?? null;
              const isCwsInstalling = Boolean(
                activePending &&
                  activePending.extensionId.toLowerCase() === cwsExtensionId &&
                  activePending.stage !== 'error',
              );
              const isCwsInstalled = Boolean(
                workspace?.extensions?.some((ext) => ext.id.toLowerCase() === cwsExtensionId),
              );
              if (isCwsInstalling) {
                return (
                  <button
                    type="button"
                    className="pane-cws-pill pane-cws-pill--installing"
                    disabled
                    title="Installing extension from Chrome Web Store"
                    aria-label="Installing extension"
                  >
                    <span className="pane-cws-pill__spinner" aria-hidden="true" />
                    <span>Installing…</span>
                  </button>
                );
              }
              if (isCwsInstalled) {
                return (
                  <button
                    type="button"
                    className="pane-cws-pill pane-cws-pill--installed"
                    disabled={!bridge.toggleExtensionsManager}
                    title="Extension installed. Click to manage extensions."
                    aria-label="Extension installed"
                    onClick={() => invoke(bridge.toggleExtensionsManager?.(undefined, 'top'))}
                  >
                    <CheckIcon size={12} className="pane-cws-pill__check" />
                    <span>Installed</span>
                  </button>
                );
              }
              return (
                <button
                  type="button"
                  className="pane-cws-pill pane-cws-pill--install"
                  disabled={!bridge.installExtensionFromWebStore}
                  title="Add this extension from the Chrome Web Store"
                  aria-label="Add Extension"
                  onClick={() =>
                    void bridge
                      .installExtensionFromWebStore?.(pane.url, {
                        paneId: pane.id,
                        source: 'pane-header',
                      })
                      ?.catch((error) => {
                        console.error('[tilde] installExtensionFromWebStore failed', error);
                      })
                  }
                >
                  <PuzzleIcon size={13} />
                  <span>Add Extension</span>
                </button>
              );
            })()}
            {showTranslateTrigger ? (
              <button
                type="button"
                className={`pane-action pane-translate-btn${isTranslationActive ? ' is-active' : ''}${isTranslationBusy ? ' is-translating' : ''}${isTranslationError ? ' is-error' : ''}${translationPopoverOpen ? ' is-open' : ''}`}
                title={translateLabel}
                aria-label={translateLabel}
                aria-expanded={translationPopoverOpen}
                aria-haspopup="dialog"
                aria-pressed={isTranslationActive}
                onClick={handleTranslateButtonClick}
              >
                <LanguagesIcon size={14} />
              </button>
            ) : null}
            <button
              type="button"
              className={`pane-action${overflowMenuOpen ? ' is-on' : ''}`}
              title="More Pane Actions"
              aria-label="More Pane Actions"
              aria-expanded={overflowMenuOpen}
              aria-haspopup="menu"
              onClick={handleOverflowButtonClick}
            >
              <MoreHorizontalIcon size={14} />
            </button>
          </div>
        ) : null}

        {pane.isLoading ? <div className="pane-loading-bar" aria-hidden="true" /> : null}
      </div>

      <div
        className="floating-pane__content"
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

      {RESIZE_HANDLES.map(({ dir, label }) => (
        <div
          key={dir}
          className={`floating-resize floating-resize--${dir}${resizingDir === dir ? ' is-active' : ''}`}
          role="separator"
          aria-label={label}
          data-no-drag
          onPointerDown={handleResizePointerDown(dir)}
        />
      ))}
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
