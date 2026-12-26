import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type {
  CSSProperties,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import type {
  DevToolsMode,
  PaneSnapshot,
  Rect,
  SiteSecurityState,
  TildeShellBridge,
  UrlSuggestion,
  WorkspaceSnapshot,
} from '../bridge-types';
import { hasInjectedShellBridge, invoke } from '../bridge';
import { compactDomain, displayTitle, formatZoomPercent } from '../shared/format';
import { Favicon } from '../shared/Favicon';
import {
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  Code2Icon,
  Columns2Icon,
  ExternalLinkIcon,
  InfoIcon,
  Minimize2Icon,
  MoonIcon,
  PictureInPicture2Icon,
  PinIcon,
  PinOffIcon,
  ReloadIcon,
  Rows2Icon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  StarIcon,
  Volume2Icon,
  VolumeXIcon,
  XIcon,
} from '../shared/icons';
import { LiquidGlassLensFilter, trackGlassPointer, useLiquidGlassLens } from './LiquidGlass';
import {
  UrlAutocompletePopover,
  useUrlSuggestions,
} from './UrlAutocompletePopover';
import './pane-header-milestone.css';

export interface PaneHeaderProps {
  pane: PaneSnapshot;
  bridge: TildeShellBridge;
  workspace?: WorkspaceSnapshot | null;
  editingUrl: boolean;
  onStartUrlEdit: (paneId: string) => void;
  onStopUrlEdit: () => void;
  headerHeight: number;
  /** Current titlebar mode, shown and switched by the pin button. */
  autoHide: boolean;
  /** True while main reports an active pane drag session. */
  dragActive?: boolean;
  /** Optional mock-mode override (defaults to `!hasInjectedShellBridge()`). */
  mockMode?: boolean;
}

interface ProgressBarState {
  visible: boolean;
  fading: boolean;
  /** Determinate progress in `[0, 1]`, or `null` for indeterminate shimmer. */
  progress: number | null;
}

function resolveSecurityState(pane: PaneSnapshot): SiteSecurityState {
  if (pane.securityState) {
    return pane.securityState;
  }
  const url = (pane.url ?? '').trim().toLowerCase();
  if (
    !url ||
    url.startsWith('about:') ||
    url.startsWith('tilde:') ||
    url.startsWith('chrome:') ||
    url.startsWith('chrome-extension:') ||
    url.startsWith('file:')
  ) {
    return 'internal';
  }
  if (url.startsWith('http://')) {
    return 'insecure';
  }
  return 'secure';
}

function securityTooltip(state: SiteSecurityState): string {
  switch (state) {
    case 'cert-error':
      return 'Certificate error — view site info';
    case 'insecure':
      return 'Connection is not secure — view site info';
    case 'internal':
      return 'Internal page — view site info';
    case 'secure':
    default:
      return 'Connection is secure — view site info';
  }
}

function renderSecurityIcon(state: SiteSecurityState, size: number) {
  switch (state) {
    case 'cert-error':
    case 'insecure':
      return <ShieldAlertIcon size={size} />;
    case 'internal':
      return <InfoIcon size={size} />;
    case 'secure':
    default:
      return <ShieldCheckIcon size={size} />;
  }
}

function useLoadingProgressBar(
  paneId: string,
  isLoading: boolean,
  loadingProgress?: number,
): ProgressBarState {
  const hasDeterminate =
    typeof loadingProgress === 'number' && Number.isFinite(loadingProgress) && loadingProgress > 0;
  const isActivelyLoading = Boolean(isLoading) || (hasDeterminate && loadingProgress < 1);

  const [bar, setBar] = useState<ProgressBarState>(() => ({
    visible: isActivelyLoading,
    fading: false,
    progress: isActivelyLoading
      ? hasDeterminate
        ? Math.max(0.06, Math.min(0.98, loadingProgress))
        : null
      : null,
  }));
  const wasLoadingRef = useRef(isActivelyLoading);
  const lastPaneIdRef = useRef(paneId);
  const fadeTimerRef = useRef<number | null>(null);
  const hideTimerRef = useRef<number | null>(null);

  const clearTimers = (): void => {
    if (fadeTimerRef.current !== null) {
      window.clearTimeout(fadeTimerRef.current);
      fadeTimerRef.current = null;
    }
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  };

  useEffect(() => {
    const paneChanged = lastPaneIdRef.current !== paneId;
    lastPaneIdRef.current = paneId;

    if (paneChanged) {
      clearTimers();
      wasLoadingRef.current = isActivelyLoading;
      setBar({
        visible: isActivelyLoading,
        fading: false,
        progress: isActivelyLoading
          ? hasDeterminate
            ? Math.max(0.06, Math.min(0.98, loadingProgress))
            : null
          : null,
      });
      return;
    }

    if (isActivelyLoading) {
      clearTimers();
      wasLoadingRef.current = true;
      setBar({
        visible: true,
        fading: false,
        progress: hasDeterminate ? Math.max(0.06, Math.min(0.98, loadingProgress)) : null,
      });
      return;
    }

    if (wasLoadingRef.current) {
      wasLoadingRef.current = false;
      clearTimers();
      setBar({ visible: true, fading: false, progress: 1 });
      fadeTimerRef.current = window.setTimeout(() => {
        fadeTimerRef.current = null;
        setBar((prev) => (prev.visible ? { ...prev, fading: true } : prev));
      }, 120);
      hideTimerRef.current = window.setTimeout(() => {
        hideTimerRef.current = null;
        setBar({ visible: false, fading: false, progress: null });
      }, 400);
    }
  }, [paneId, isActivelyLoading, hasDeterminate, loadingProgress]);

  useEffect(() => {
    return () => {
      clearTimers();
    };
  }, []);

  return bar;
}

interface DragSession {
  pointerId: number;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  active: boolean;
  confirmedByMain: boolean;
}

export function PaneHeader({
  pane,
  bridge,
  workspace,
  editingUrl,
  onStartUrlEdit,
  onStopUrlEdit,
  headerHeight,
  autoHide,
  dragActive,
  mockMode,
}: PaneHeaderProps) {
  const headerRef = useRef<HTMLDivElement | null>(null);
  const urlFieldRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const devToolsTriggerRef = useRef<HTMLButtonElement | null>(null);
  const devToolsMenuNodeRef = useRef<HTMLDivElement | null>(null);
  const sessionRef = useRef<DragSession | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const suppressClickRef = useRef(false);
  const [draft, setDraft] = useState(pane.url);
  const [selectedSuggestionIndex, setSelectedSuggestionIndex] = useState(-1);
  const [isDragging, setIsDragging] = useState(false);
  const [devToolsMenuOpen, setDevToolsMenuOpen] = useState(false);
  const [devToolsMenuStyle, setDevToolsMenuStyle] = useState<CSSProperties | null>(null);
  const [devToolsLensRef, devToolsLens] = useLiquidGlassLens();

  const isMock = mockMode ?? (typeof window === 'undefined' || !hasInjectedShellBridge());
  const useTopLayerAutocomplete = !isMock && typeof bridge.openTopPopover === 'function';
  const progressBar = useLoadingProgressBar(pane.id, pane.isLoading, pane.loadingProgress);

  const suggestions = useUrlSuggestions({
    open: editingUrl,
    query: draft,
    currentUrl: pane.url,
    paneId: pane.id,
    workspace,
    bridge,
  });

  useEffect(() => {
    if (!editingUrl) {
      setSelectedSuggestionIndex(-1);
      return;
    }
    setDraft(pane.url);
    setSelectedSuggestionIndex(-1);
    const input = inputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
  }, [editingUrl, pane.url]);

  useEffect(() => {
    if (selectedSuggestionIndex >= suggestions.length) {
      setSelectedSuggestionIndex(suggestions.length > 0 ? suggestions.length - 1 : -1);
    }
  }, [selectedSuggestionIndex, suggestions.length]);

  useEffect(() => {
    if (editingUrl) {
      setDevToolsMenuOpen(false);
    }
  }, [editingUrl, pane.id]);

  useLayoutEffect(() => {
    if (!devToolsMenuOpen) {
      setDevToolsMenuStyle(null);
      return;
    }
    const updateMenuPosition = (): void => {
      const trigger = devToolsTriggerRef.current;
      if (!trigger) {
        return;
      }
      const rect = trigger.getBoundingClientRect();
      const viewportWidth = window.innerWidth || 1200;
      const viewportHeight = window.innerHeight || 800;
      const width = Math.min(248, viewportWidth - 16);
      const estimatedHeight = pane.devToolsOpen ? 124 : 88;
      const left = Math.max(8, Math.min(rect.right - width, viewportWidth - width - 8));
      const spaceBelow = viewportHeight - rect.bottom - 8;
      if (spaceBelow < estimatedHeight && rect.top > estimatedHeight + 12) {
        setDevToolsMenuStyle({
          position: 'fixed',
          left: Math.round(left),
          bottom: Math.round(Math.max(8, viewportHeight - rect.top + 6)),
          width: Math.round(width),
        });
      } else {
        setDevToolsMenuStyle({
          position: 'fixed',
          left: Math.round(left),
          top: Math.round(rect.bottom + 6),
          width: Math.round(width),
        });
      }
    };
    updateMenuPosition();
    window.addEventListener('resize', updateMenuPosition);
    return () => {
      window.removeEventListener('resize', updateMenuPosition);
    };
  }, [devToolsMenuOpen, pane.devToolsOpen]);

  useEffect(() => {
    if (!devToolsMenuOpen) {
      return;
    }
    const handlePointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      if (!target) {
        return;
      }
      if (
        devToolsTriggerRef.current?.contains(target) ||
        devToolsMenuNodeRef.current?.contains(target)
      ) {
        return;
      }
      setDevToolsMenuOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setDevToolsMenuOpen(false);
      }
    };
    window.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [devToolsMenuOpen]);

  const launchDevTools = (mode: DevToolsMode): void => {
    setDevToolsMenuOpen(false);
    if (mode === 'companion-split') {
      invoke(
        bridge.toggleDevTools
          ? bridge.toggleDevTools(pane.id, 'companion-split')
          : bridge.openDevTools?.(pane.id, 'companion-split'),
      );
      return;
    }
    invoke(
      bridge.openDevTools
        ? bridge.openDevTools(pane.id, 'detached')
        : bridge.toggleDevTools?.(pane.id, 'detached'),
    );
  };

  const handleDevToolsButtonClick = (event: ReactMouseEvent<HTMLButtonElement>): void => {
    const compactSurface =
      typeof window !== 'undefined' &&
      document.documentElement.dataset.surface === 'pane-header' &&
      (window.innerHeight || 0) < 120;
    if (event.altKey) {
      launchDevTools('detached');
      return;
    }
    if (compactSurface) {
      launchDevTools('companion-split');
      return;
    }
    setDevToolsMenuOpen((prev) => !prev);
  };

  const setDevToolsMenuNode = (node: HTMLDivElement | null): void => {
    devToolsMenuNodeRef.current = node;
    devToolsLensRef(node);
  };

  const removeWindowListeners = (): void => {
    if (cleanupRef.current) {
      cleanupRef.current();
      cleanupRef.current = null;
    }
  };

  const resetDragUi = (pointerId?: number): void => {
    sessionRef.current = null;
    setIsDragging(false);
    document.body.classList.remove('is-dragging-pane');
    removeWindowListeners();
    const headerEl = headerRef.current;
    if (pointerId !== undefined && headerEl && headerEl.hasPointerCapture?.(pointerId)) {
      try {
        headerEl.releasePointerCapture(pointerId);
      } catch {
        // The capture may already have been released by the browser.
      }
    }
  };

  useEffect(() => {
    const session = sessionRef.current;
    if (!session || !session.active) {
      return;
    }
    if (dragActive) {
      session.confirmedByMain = true;
    } else if (session.confirmedByMain) {
      // Drag ended externally (e.g. Escape via before-input-event or overlay fallback).
      resetDragUi(session.pointerId);
    }
  }, [dragActive]);

  useEffect(() => {
    return () => {
      const session = sessionRef.current;
      if (session && session.active) {
        session.active = false;
        bridge.endPaneDrag(false).catch((error) => {
          console.error('[tilde] endPaneDrag failed', error);
        });
      }
      sessionRef.current = null;
      document.body.classList.remove('is-dragging-pane');
      if (cleanupRef.current) {
        cleanupRef.current();
        cleanupRef.current = null;
      }
    };
  }, [bridge]);

  const closeTopAutocompleteImmediately = (): void => {
    if (!useTopLayerAutocomplete) {
      return;
    }
    const top = workspace?.topPopover;
    if (top && top.kind !== 'none' && top.kind !== 'url-autocomplete') {
      return;
    }
    invoke(bridge.closeTopPopover?.());
  };

  const commitUrl = (): void => {
    const value = draft.trim();
    if (value) {
      invoke(bridge.navigatePane(pane.id, value));
    }
    closeTopAutocompleteImmediately();
    onStopUrlEdit();
  };

  const activateSuggestion = (suggestion: UrlSuggestion): void => {
    if (suggestion.kind === 'pane' && suggestion.paneId) {
      invoke(bridge.focusPane(suggestion.paneId));
    } else if (suggestion.kind === 'tab' && suggestion.tabId) {
      invoke(bridge.selectTab(suggestion.tabId));
    } else if (suggestion.url) {
      invoke(bridge.navigatePane(pane.id, suggestion.url));
    }
    closeTopAutocompleteImmediately();
    onStopUrlEdit();
  };

  const cancelUrl = (immediateClose = false): void => {
    setDraft(pane.url);
    setSelectedSuggestionIndex(-1);
    if (immediateClose) {
      closeTopAutocompleteImmediately();
    }
    onStopUrlEdit();
  };

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      event.stopPropagation();
      if (suggestions.length > 0) {
        setSelectedSuggestionIndex((prev) => (prev + 1) % suggestions.length);
      }
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      if (suggestions.length > 0) {
        setSelectedSuggestionIndex((prev) =>
          prev <= 0 ? suggestions.length - 1 : prev - 1,
        );
      }
      return;
    }
    if (event.key === 'Tab' && suggestions.length > 0) {
      const target =
        selectedSuggestionIndex >= 0 ? suggestions[selectedSuggestionIndex] : suggestions[0];
      if (target && target.kind !== 'tab') {
        event.preventDefault();
        event.stopPropagation();
        setDraft(target.url);
      }
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      if (selectedSuggestionIndex >= 0 && suggestions[selectedSuggestionIndex]) {
        activateSuggestion(suggestions[selectedSuggestionIndex]);
        return;
      }
      commitUrl();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancelUrl(true);
    }
  };

  const handleHeaderPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) {
      return;
    }
    suppressClickRef.current = false;
    if (editingUrl) {
      return;
    }
    const target = event.target as Element | null;
    if (target && target.closest('button, input, textarea, [data-no-drag]')) {
      return;
    }
    if (sessionRef.current) {
      resetDragUi(sessionRef.current.pointerId);
    }

    removeWindowListeners();

    const session: DragSession = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      active: false,
      confirmedByMain: false,
    };
    sessionRef.current = session;

    const finishDrag = (): void => {
      resetDragUi(session.pointerId);
    };

    const cancelDrag = (): void => {
      if (session.active) {
        session.active = false;
        invoke(bridge.endPaneDrag(false));
      }
      finishDrag();
    };

    const handlePointerMove = (moveEvent: PointerEvent): void => {
      if (moveEvent.pointerId !== session.pointerId) {
        return;
      }
      session.lastX = moveEvent.clientX;
      session.lastY = moveEvent.clientY;
      if (!session.active) {
        const distance = Math.hypot(
          moveEvent.clientX - session.startX,
          moveEvent.clientY - session.startY,
        );
        if (distance <= 4) {
          return;
        }
        session.active = true;
        suppressClickRef.current = true;
        setIsDragging(true);
        document.body.classList.add('is-dragging-pane');
        try {
          headerRef.current?.setPointerCapture(session.pointerId);
        } catch {
          // Pointer capture is best effort; window listeners still track drag.
        }
        invoke(bridge.startPaneDrag(pane.id, moveEvent.clientX, moveEvent.clientY));
        invoke(
          bridge.updatePaneDrag(
            moveEvent.clientX,
            moveEvent.clientY,
            moveEvent.shiftKey,
            moveEvent.altKey,
          ),
        );
        return;
      }
      invoke(
        bridge.updatePaneDrag(
          moveEvent.clientX,
          moveEvent.clientY,
          moveEvent.shiftKey,
          moveEvent.altKey,
        ),
      );
    };

    const handlePointerUp = (upEvent: PointerEvent): void => {
      if (upEvent.pointerId !== session.pointerId) {
        return;
      }
      if (session.active) {
        session.active = false;
        invoke(bridge.endPaneDrag(true));
      }
      finishDrag();
    };

    const handlePointerCancel = (cancelEvent: PointerEvent): void => {
      if (cancelEvent.pointerId !== session.pointerId) {
        return;
      }
      cancelDrag();
    };

    const handleKeyDown = (keyEvent: KeyboardEvent): void => {
      if (!session.active) {
        return;
      }
      if (keyEvent.key === 'Escape') {
        keyEvent.preventDefault();
        keyEvent.stopPropagation();
        cancelDrag();
        return;
      }
      if (keyEvent.key === 'Shift' || keyEvent.key === 'Alt') {
        invoke(
          bridge.updatePaneDrag(session.lastX, session.lastY, keyEvent.shiftKey, keyEvent.altKey),
        );
      }
    };

    const handleKeyUp = (keyEvent: KeyboardEvent): void => {
      if (!session.active) {
        return;
      }
      if (keyEvent.key === 'Shift' || keyEvent.key === 'Alt') {
        invoke(
          bridge.updatePaneDrag(session.lastX, session.lastY, keyEvent.shiftKey, keyEvent.altKey),
        );
      }
    };

    const handleWindowBlur = (): void => {
      cancelDrag();
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerCancel);
    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('keyup', handleKeyUp, true);
    window.addEventListener('blur', handleWindowBlur);
    cleanupRef.current = () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerCancel);
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('keyup', handleKeyUp, true);
      window.removeEventListener('blur', handleWindowBlur);
    };
  };

  const handleSiteInfoClick = (event: ReactMouseEvent<HTMLButtonElement>): void => {
    event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    const anchorRect: Rect = {
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    };
    if (
      workspace?.topPopover?.kind === 'site-info' &&
      workspace.topPopover.paneId === pane.id
    ) {
      invoke(bridge.closeTopPopover?.());
      return;
    }
    invoke(
      bridge.openTopPopover?.({
        kind: 'site-info',
        paneId: pane.id,
        anchorRect,
        placement: 'below',
      }),
    );
  };

  const title = displayTitle(pane);
  const host = compactDomain(pane.url);
  const securityState = resolveSecurityState(pane);
  const securityLabel = securityTooltip(securityState);
  const isSiteInfoOpen =
    workspace?.topPopover?.kind === 'site-info' && workspace.topPopover.paneId === pane.id;
  const showDomainPill = !editingUrl && pane.isActive && Boolean(host) && pane.rect.width >= 380;
  const showAudioBadge = !editingUrl && (pane.isAudible || pane.isMuted);
  const isPaneZoomed =
    pane.isZoomed !== undefined ? pane.isZoomed : workspace?.zoomedPaneId === pane.id;
  const showWorkspaceZoomPill = !editingUrl && Boolean(isPaneZoomed);
  const showSleepBadge = !editingUrl && Boolean(pane.isSleeping);
  const showZoomPill =
    !editingUrl && pane.zoomLevel !== undefined && Math.abs(pane.zoomLevel - 1) > 0.005;

  return (
    <div
      ref={headerRef}
      className={`pane-header${pane.reservesTrafficLights ? ' reserves-traffic-lights' : ''}${isDragging ? ' is-dragging' : ''}${pane.isSleeping ? ' is-sleeping' : ''}`}
      style={{ height: headerHeight }}
      onPointerDown={handleHeaderPointerDown}
    >
      <Favicon faviconUrl={pane.faviconUrl} title={title} url={pane.url} size={16} />

      {editingUrl ? (
        <>
          <div ref={urlFieldRef} className="pane-url-field" data-no-drag>
            <button
              type="button"
              className={`pane-security-btn pane-security-btn--field is-${securityState}${isSiteInfoOpen ? ' is-open' : ''}`}
              title={securityLabel}
              aria-label={securityLabel}
              aria-expanded={isSiteInfoOpen}
              aria-haspopup="dialog"
              data-no-drag
              onPointerDown={(event) => {
                event.preventDefault();
                event.stopPropagation();
              }}
              onClick={handleSiteInfoClick}
            >
              {renderSecurityIcon(securityState, 12)}
            </button>
            <input
              ref={inputRef}
              className="pane-url-input"
              type="text"
              value={draft}
              spellCheck={false}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              aria-label="Pane URL"
              aria-autocomplete="list"
              aria-expanded={suggestions.length > 0}
              onChange={(event) => {
                setDraft(event.target.value);
                setSelectedSuggestionIndex(-1);
              }}
              onKeyDown={handleInputKeyDown}
              onBlur={() => cancelUrl(false)}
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
          <UrlAutocompletePopover
            open={editingUrl}
            anchorRef={urlFieldRef}
            query={draft}
            currentUrl={pane.url}
            suggestions={suggestions}
            selectedIndex={selectedSuggestionIndex}
            onSelectIndex={setSelectedSuggestionIndex}
            onActivate={activateSuggestion}
            paneId={pane.id}
            bridge={bridge}
            mockMode={mockMode}
            activeTopPopover={workspace?.topPopover}
          />
        </>
      ) : (
        <>
          <button
            type="button"
            className={`pane-security-btn pane-security-btn--header is-${securityState}${isSiteInfoOpen ? ' is-open' : ''}`}
            data-no-drag
            title={securityLabel}
            aria-label={securityLabel}
            aria-expanded={isSiteInfoOpen}
            aria-haspopup="dialog"
            onClick={handleSiteInfoClick}
          >
            {renderSecurityIcon(securityState, 12)}
          </button>
          <div
            className="pane-title"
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
          {showDomainPill ? (
            <button
              type="button"
              className="pane-domain-pill"
              data-no-drag
              title={`Edit ${pane.url}`}
              onClick={() => onStartUrlEdit(pane.id)}
            >
              <span>{host}</span>
            </button>
          ) : null}
          {showAudioBadge ? (
            <button
              type="button"
              className={`pane-audio-badge${pane.isMuted ? ' is-muted' : ''}`}
              data-no-drag
              title={pane.isMuted ? 'Unmute pane' : 'Mute pane'}
              aria-label={pane.isMuted ? 'Unmute pane' : 'Mute pane'}
              aria-pressed={pane.isMuted}
              onClick={() => invoke(bridge.togglePaneMute?.(pane.id))}
            >
              {pane.isMuted ? <VolumeXIcon size={13} /> : <Volume2Icon size={13} />}
            </button>
          ) : null}
          {showWorkspaceZoomPill ? (
            <button
              type="button"
              className="pane-workspace-zoom-pill"
              data-no-drag
              title="Pane zoomed — click to restore splits"
              aria-label="Pane zoomed — click to restore splits"
              aria-pressed={true}
              onClick={() => invoke(bridge.toggleZoomPane?.(pane.id))}
            >
              <Minimize2Icon size={11} />
              <span>Zoomed</span>
            </button>
          ) : null}
          {showSleepBadge ? (
            <button
              type="button"
              className="pane-sleep-badge"
              data-no-drag
              title="Pane sleeping to save memory — click to wake"
              aria-label="Sleeping pane — click to wake"
              onClick={() => invoke(bridge.wakePane?.(pane.id) ?? bridge.focusPane(pane.id))}
            >
              <MoonIcon size={11} />
            </button>
          ) : null}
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

      {!editingUrl ? (
        <div className={`pane-actions${devToolsMenuOpen ? ' is-menu-open' : ''}`} data-no-drag>
          <button
            type="button"
            className={`pane-action pane-action--star${pane.isBookmarked ? ' is-bookmarked' : ''}`}
            title={pane.isBookmarked ? 'Remove bookmark' : 'Bookmark this page'}
            aria-label={pane.isBookmarked ? 'Remove bookmark' : 'Bookmark this page'}
            aria-pressed={Boolean(pane.isBookmarked)}
            onClick={() => invoke(bridge.toggleBookmark?.(pane.id))}
          >
            <StarIcon size={14} filled={Boolean(pane.isBookmarked)} />
          </button>
          <button
            type="button"
            className={`pane-action${autoHide ? '' : ' is-on'}`}
            title={autoHide ? 'Pin pane titlebars (⇧⌘H)' : 'Auto-hide pane titlebars (⇧⌘H)'}
            aria-label={autoHide ? 'Pin pane titlebars' : 'Auto-hide pane titlebars'}
            aria-pressed={!autoHide}
            onClick={() => invoke(bridge.togglePaneHeaderAutoHide())}
          >
            {autoHide ? <PinIcon /> : <PinOffIcon />}
          </button>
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
            title="Reload"
            aria-label="Reload"
            onClick={() => invoke(bridge.reloadPane(pane.id))}
          >
            <ReloadIcon />
          </button>
          <button
            ref={devToolsTriggerRef}
            type="button"
            className={`pane-action pane-action--devtools${pane.devToolsOpen || devToolsMenuOpen ? ' is-on' : ''}`}
            title={
              pane.devToolsOpen
                ? `DevTools (${pane.devToolsMode === 'detached' ? 'Detached' : 'Companion Split'}) · ⌥⌘I`
                : 'DevTools — Inspect in Companion Split (⌥⌘I) or Detached'
            }
            aria-label="DevTools"
            aria-expanded={devToolsMenuOpen}
            aria-haspopup="menu"
            aria-pressed={Boolean(pane.devToolsOpen)}
            onClick={handleDevToolsButtonClick}
          >
            <Code2Icon size={14} />
          </button>
          <button
            type="button"
            className="pane-action"
            title="Split right (⌘D)"
            aria-label="Split right"
            onClick={() => invoke(bridge.splitPane(pane.id, 'right'))}
          >
            <Columns2Icon />
          </button>
          <button
            type="button"
            className="pane-action"
            title="Split down"
            aria-label="Split down"
            onClick={() => invoke(bridge.splitPane(pane.id, 'bottom'))}
          >
            <Rows2Icon />
          </button>
          <button
            type="button"
            className="pane-action"
            title="Float pane (⌘⇧F)"
            aria-label="Float pane"
            onClick={() => invoke(bridge.floatPane(pane.id))}
          >
            <PictureInPicture2Icon />
          </button>
          <button
            type="button"
            className="pane-action pane-action--close"
            title="Close pane"
            aria-label="Close pane"
            onClick={() => invoke(bridge.closePane(pane.id))}
          >
            <XIcon />
          </button>
        </div>
      ) : null}

      {progressBar.visible ? (
        <div
          className={`pane-progress-bar${progressBar.fading ? ' is-fading' : ''}`}
          role="progressbar"
          aria-hidden="true"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={
            progressBar.progress !== null ? Math.round(progressBar.progress * 100) : undefined
          }
        >
          <div
            className={`pane-progress-bar__fill${progressBar.progress === null ? ' is-indeterminate' : ''}`}
            style={
              progressBar.progress !== null
                ? { transform: `scaleX(${progressBar.progress})` }
                : undefined
            }
          />
        </div>
      ) : null}

      {devToolsMenuOpen && devToolsMenuStyle && typeof document !== 'undefined'
        ? createPortal(
            <div
              ref={setDevToolsMenuNode}
              className={`devtools-popover${devToolsLens ? ' has-lens' : ''}`}
              style={{
                ...devToolsMenuStyle,
                ...(devToolsLens
                  ? ({ '--lens': `url(#${devToolsLens.filterId})` } as CSSProperties)
                  : undefined),
              }}
              role="menu"
              aria-label="DevTools options"
              data-no-drag
              onPointerMove={trackGlassPointer}
            >
              {devToolsLens ? <LiquidGlassLensFilter lens={devToolsLens} /> : null}
              <div className="devtools-popover__list">
                <button
                  type="button"
                  role="menuitem"
                  className={`devtools-popover__item${pane.devToolsOpen && pane.devToolsMode === 'companion-split' ? ' is-active' : ''}`}
                  onClick={() => launchDevTools('companion-split')}
                >
                  <Columns2Icon size={13} className="devtools-popover__icon" />
                  <span className="devtools-popover__label">Inspect in Companion Split</span>
                  {pane.devToolsOpen && pane.devToolsMode === 'companion-split' ? (
                    <CheckIcon size={12} className="devtools-popover__check" />
                  ) : null}
                  <kbd className="devtools-popover__kbd">⌥⌘I</kbd>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className={`devtools-popover__item${pane.devToolsOpen && pane.devToolsMode === 'detached' ? ' is-active' : ''}`}
                  onClick={() => launchDevTools('detached')}
                >
                  <ExternalLinkIcon size={13} className="devtools-popover__icon" />
                  <span className="devtools-popover__label">Detached DevTools</span>
                  {pane.devToolsOpen && pane.devToolsMode === 'detached' ? (
                    <CheckIcon size={12} className="devtools-popover__check" />
                  ) : null}
                </button>
                {pane.devToolsOpen ? (
                  <>
                    <div className="devtools-popover__divider" role="separator" />
                    <button
                      type="button"
                      role="menuitem"
                      className="devtools-popover__item devtools-popover__item--danger"
                      onClick={() => {
                        setDevToolsMenuOpen(false);
                        invoke(bridge.closeDevTools?.(pane.id));
                      }}
                    >
                      <XIcon size={13} className="devtools-popover__icon" />
                      <span className="devtools-popover__label">Close DevTools</span>
                    </button>
                  </>
                ) : null}
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
