import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
} from 'react';
import type {
  ExtensionItemSnapshot,
  PaneSnapshot,
  Rect,
  SiteSecurityState,
  TildeShellBridge,
  WebStoreInstallPromptSnapshot,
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
  InfoIcon,
  LanguagesIcon,
  Minimize2Icon,
  MoonIcon,
  MoreHorizontalIcon,
  PuzzleIcon,
  ReloadIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  StarIcon,
  Volume2Icon,
  VolumeXIcon,
} from '../shared/icons';
import {
  UrlAutocompletePopover,
  useOmniboxInput,
} from './UrlAutocompletePopover';
import './pane-header-milestone.css';

export interface PaneHeaderProps {
  pane: PaneSnapshot;
  bridge: TildeShellBridge;
  workspace?: WorkspaceSnapshot | null;
  /** Optional extensions override (defaults to `workspace?.extensions`). */
  extensions?: ExtensionItemSnapshot[];
  /** Optional pending CWS install override (defaults to `workspace?.pendingExtensionInstall`). */
  pendingExtensionInstall?: WebStoreInstallPromptSnapshot | null;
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

const CHROME_EXTENSION_ID_RE = /^[a-p]{32}$/i;

/**
 * Extracts a 32-character Chrome Web Store extension ID from a Chrome Web Store
 * detail page URL (`chromewebstore.google.com/detail/.../<id>` or legacy
 * `chrome.google.com/webstore/detail/.../<id>`).
 */
export function extractChromeWebStoreIdFromUrl(url: string): string | null {
  const trimmed = url.trim();
  if (!trimmed) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  const segments = parsed.pathname.split('/').filter(Boolean);

  let detailIndex = -1;
  if (host === 'chromewebstore.google.com') {
    detailIndex = segments.findIndex((seg) => seg.toLowerCase() === 'detail');
  } else if (host === 'chrome.google.com') {
    const webstoreIndex = segments.findIndex((seg) => seg.toLowerCase() === 'webstore');
    if (webstoreIndex >= 0 && segments[webstoreIndex + 1]?.toLowerCase() === 'detail') {
      detailIndex = webstoreIndex + 1;
    }
  } else {
    return null;
  }

  if (detailIndex < 0) {
    return null;
  }

  for (const offset of [1, 2]) {
    const candidate = segments[detailIndex + offset];
    if (candidate && CHROME_EXTENSION_ID_RE.test(candidate)) {
      return candidate.toLowerCase();
    }
  }
  return null;
}

/**
 * Extracts a 32-character Chrome Web Store extension ID from either a Chrome
 * Web Store detail URL or a bare 32-character extension ID.
 */
export function extractChromeWebStoreIdFromInput(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) {
    return null;
  }
  if (CHROME_EXTENSION_ID_RE.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  if (/^(?:chromewebstore\.google\.com|chrome\.google\.com)\//i.test(trimmed)) {
    return extractChromeWebStoreIdFromUrl(`https://${trimmed}`);
  }
  return extractChromeWebStoreIdFromUrl(trimmed);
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
      return 'Certificate error: View site info';
    case 'insecure':
      return 'Connection is not secure: View site info';
    case 'internal':
      return 'Internal page: View site info';
    case 'secure':
    default:
      return 'Connection is secure: View site info';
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
      }, 80);
      hideTimerRef.current = window.setTimeout(() => {
        hideTimerRef.current = null;
        setBar({ visible: false, fading: false, progress: null });
      }, 160);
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
  extensions,
  pendingExtensionInstall,
  editingUrl,
  onStartUrlEdit,
  onStopUrlEdit,
  headerHeight,
  autoHide: _autoHide,
  dragActive,
  mockMode,
}: PaneHeaderProps) {
  const headerRef = useRef<HTMLDivElement | null>(null);
  const urlFieldRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const sessionRef = useRef<DragSession | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const suppressClickRef = useRef(false);
  const blurTimerRef = useRef<number | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const useTopLayerAutocomplete = typeof bridge.openTopPopover === 'function';
  const overflowMenuOpen =
    workspace?.topPopover?.kind === 'pane-overflow-menu' &&
    workspace.topPopover.paneId === pane.id;
  const translationPopoverOpen =
    workspace?.topPopover?.kind === 'translation' &&
    (workspace.topPopover.translationTargetPaneId === pane.id ||
      workspace.topPopover.paneId === pane.id);
  const progressBar = useLoadingProgressBar(pane.id, pane.isLoading, pane.loadingProgress);

  const clearBlurTimer = useCallback((): void => {
    if (blurTimerRef.current !== null) {
      window.clearTimeout(blurTimerRef.current);
      blurTimerRef.current = null;
    }
  }, []);

  const closeTopAutocompleteImmediately = useCallback((): void => {
    if (!useTopLayerAutocomplete) {
      return;
    }
    const top = workspace?.topPopover;
    if (top && top.kind !== 'none' && top.kind !== 'url-autocomplete') {
      return;
    }
    invoke(bridge.closeTopPopover?.());
  }, [useTopLayerAutocomplete, workspace?.topPopover, bridge]);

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
      clearBlurTimer();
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
  

  const handleInputBlur = (): void => {
    if (!useTopLayerAutocomplete) {
      cancelUrl(false);
      return;
    }
    // Clicking a suggestion in `#top-popover` blurs this input on `mousedown`
    // before `#top-popover` handles `pointerdown`. Defer local edit exit so
    // `#top-popover` activates the suggestion or dismisses cleanly first.
    clearBlurTimer();
    blurTimerRef.current = window.setTimeout(() => {
      blurTimerRef.current = null;
      cancelUrl(false);
    }, 180);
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
  const securityState = resolveSecurityState(pane);
  const securityLabel = securityTooltip(securityState);
  const isSiteInfoOpen =
    workspace?.topPopover?.kind === 'site-info' && workspace.topPopover.paneId === pane.id;
  const showAudioBadge = !editingUrl && (pane.isAudible || pane.isMuted);
  const isPaneZoomed =
    pane.isZoomed !== undefined ? pane.isZoomed : workspace?.zoomedPaneId === pane.id;
  const showWorkspaceZoomPill = !editingUrl && Boolean(isPaneZoomed);
  const showSleepBadge = !editingUrl && Boolean(pane.isSleeping);
  const showZoomPill =
    !editingUrl && pane.zoomLevel !== undefined && Math.abs(pane.zoomLevel - 1) > 0.005;
  const reservesTrafficLights =
    pane.reservesTrafficLights && workspace?.tabBarMode !== 'hidden';
  const resolvedExtensions = extensions ?? workspace?.extensions;
  const activePendingInstall =
    pendingExtensionInstall !== undefined
      ? pendingExtensionInstall
      : (workspace?.pendingExtensionInstall ?? null);
  const cwsExtensionId = !editingUrl ? extractChromeWebStoreIdFromUrl(pane.url ?? '') : null;
  const isCwsInstalled = Boolean(
    cwsExtensionId &&
      resolvedExtensions?.some((ext) => ext.id.toLowerCase() === cwsExtensionId),
  );
  const isCwsInstalling = Boolean(
    cwsExtensionId &&
      activePendingInstall &&
      activePendingInstall.extensionId.toLowerCase() === cwsExtensionId &&
      activePendingInstall.stage !== 'error',
  );
  const translationState = pane.translation ?? null;
  const showTranslateTrigger =
    !editingUrl &&
    (shouldShowPaneTranslateTrigger(pane, workspace?.settings) || translationPopoverOpen);
  const isTranslationActive = isTranslationActiveState(translationState?.status);
  const isTranslationBusy = isTranslationBusyState(translationState?.status);
  const isTranslationError = translationState?.status === 'error';
  const translateLabel = buildTranslateTooltip(translationState, workspace?.settings);

  return (
    <div
      ref={headerRef}
      className={`pane-header${reservesTrafficLights ? ' reserves-traffic-lights' : ''}${isDragging ? ' is-dragging' : ''}${pane.isSleeping ? ' is-sleeping' : ''}`}
      style={{ height: headerHeight }}
      onPointerDown={handleHeaderPointerDown}
    >
      <Favicon faviconUrl={pane.faviconUrl} title={title} url={pane.url} size={16} />

      {editingUrl ? (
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
            value={inputValue}
            spellCheck={false}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            aria-label="Pane URL"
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
              title="Pane zoomed. Click to restore splits."
              aria-label="Restore zoomed pane"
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
              title="Pane sleeping to save memory. Click to wake."
              aria-label="Wake sleeping pane"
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
        <div
          className={`pane-actions${overflowMenuOpen || translationPopoverOpen ? ' is-menu-open' : ''}`}
          data-no-drag
        >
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
          {cwsExtensionId ? (
            isCwsInstalling ? (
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
            ) : isCwsInstalled ? (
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
            ) : (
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
            )
          ) : null}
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

    </div>
  );
}
