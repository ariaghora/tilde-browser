import { useEffect, useRef, useState } from 'react';
import type {
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
} from 'react';
import type { PaneSnapshot, TildeShellBridge } from '../bridge-types';
import { invoke } from '../bridge';
import { compactDomain, displayTitle } from '../shared/format';
import { Favicon } from '../shared/Favicon';
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  Columns2Icon,
  LockIcon,
  PictureInPicture2Icon,
  PinIcon,
  PinOffIcon,
  ReloadIcon,
  Rows2Icon,
  XIcon,
} from '../shared/icons';

export interface PaneHeaderProps {
  pane: PaneSnapshot;
  bridge: TildeShellBridge;
  editingUrl: boolean;
  onStartUrlEdit: (paneId: string) => void;
  onStopUrlEdit: () => void;
  headerHeight: number;
  /** Current titlebar mode, shown and switched by the pin button. */
  autoHide: boolean;
  /** True while main reports an active pane drag session. */
  dragActive?: boolean;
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
  editingUrl,
  onStartUrlEdit,
  onStopUrlEdit,
  headerHeight,
  autoHide,
  dragActive,
}: PaneHeaderProps) {
  const headerRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const sessionRef = useRef<DragSession | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const suppressClickRef = useRef(false);
  const [draft, setDraft] = useState(pane.url);
  const [isDragging, setIsDragging] = useState(false);

  useEffect(() => {
    if (!editingUrl) {
      return;
    }
    setDraft(pane.url);
    const input = inputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
  }, [editingUrl, pane.url]);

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

  const commitUrl = (): void => {
    const value = draft.trim();
    if (value) {
      invoke(bridge.navigatePane(pane.id, value));
    }
    onStopUrlEdit();
  };

  const cancelUrl = (): void => {
    setDraft(pane.url);
    onStopUrlEdit();
  };

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      commitUrl();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancelUrl();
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

  const title = displayTitle(pane);
  const host = compactDomain(pane.url);
  const showDomainPill = !editingUrl && pane.isActive && Boolean(host) && pane.rect.width >= 380;

  return (
    <div
      ref={headerRef}
      className={`pane-header${pane.reservesTrafficLights ? ' reserves-traffic-lights' : ''}${isDragging ? ' is-dragging' : ''}`}
      style={{ height: headerHeight }}
      onPointerDown={handleHeaderPointerDown}
    >
      <Favicon faviconUrl={pane.faviconUrl} title={title} url={pane.url} size={16} />

      {editingUrl ? (
        <div className="pane-url-field" data-no-drag>
          <LockIcon size={12} className="pane-url-field__icon" />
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
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={handleInputKeyDown}
            onBlur={cancelUrl}
            onPointerDown={(event) => event.stopPropagation()}
          />
        </div>
      ) : (
        <>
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
        </>
      )}

      {!editingUrl ? (
        <div className="pane-actions" data-no-drag>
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

      {pane.isLoading ? <div className="pane-loading-bar" aria-hidden="true" /> : null}
    </div>
  );
}
