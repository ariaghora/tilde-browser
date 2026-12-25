import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type {
  DockTargetOption,
  DragOverlaySnapshot,
  DropZoneKind,
  Rect,
} from '../bridge-types';
import { getOverlayBridge, invoke } from '../bridge';
import { Favicon } from '../shared/Favicon';
import { formatDimensions } from '../shared/format';

function rectStyle(rect: Rect): CSSProperties {
  return {
    left: rect.x,
    top: rect.y,
    width: rect.width,
    height: rect.height,
  };
}

/**
 * Chooses a macOS-compatible `dropEffect`. Holding Option (⌥) during a native
 * macOS drag requests `NSDragOperationCopy`; setting `dropEffect = 'link'` when
 * `altKey` is held conflicts with the copy mask and causes AppKit to reject the
 * drop without firing `drop`.
 */
function resolveLinkDropEffect(
  dt: DataTransfer | null,
  altKey: boolean,
): 'copy' | 'link' | 'move' {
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
}

function actionBadgeForDrop(drop: DragOverlaySnapshot['activeDrop']): string {
  if (!drop) return '';
  switch (drop.kind) {
    case 'pane-left':
    case 'edge-left':
      return 'Split left';
    case 'pane-right':
    case 'edge-right':
      return 'Split right';
    case 'pane-top':
    case 'edge-top':
      return 'Split top';
    case 'pane-bottom':
    case 'edge-bottom':
      return 'Split bottom';
    case 'pane-navigate':
      return 'Open here';
    case 'float-detach':
      return 'Float pane';
    case 'tab-bar':
      return 'New tab';
    case 'window-detach':
      return 'New window';
    default:
      return drop.label;
  }
}

export function DragOverlay() {
  const [dragState, setDragState] = useState<DragOverlaySnapshot | null>(null);
  const stateRef = useRef<DragOverlaySnapshot | null>(null);
  const finishedRef = useRef(false);
  const sessionKeyRef = useRef<string | null>(null);

  useEffect(() => {
    let alive = true;
    const bridge = getOverlayBridge();
    const applyState = (next: DragOverlaySnapshot | null): void => {
      if (!alive) return;
      const nextActive = Boolean(next && next.active);
      const nextSessionKey = next
        ? `${next.dragKind ?? 'pane'}:${next.draggedPaneId}:${next.draggedUrl ?? ''}`
        : null;
      stateRef.current = next;
      if (nextActive) {
        if (sessionKeyRef.current !== nextSessionKey) {
          sessionKeyRef.current = nextSessionKey;
          finishedRef.current = false;
        }
      } else {
        sessionKeyRef.current = null;
        finishedRef.current = false;
      }
      setDragState(next);
    };
    bridge
      .getDragState()
      .then(applyState)
      .catch((error) => {
        console.error('[tilde] failed to read drag state', error);
      });
    const unsubscribe = bridge.onDragStateChange(applyState);
    return () => {
      alive = false;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    const bridge = getOverlayBridge();
    let dragLeaveTimer: number | null = null;
    const clearDragLeaveTimer = (): void => {
      if (dragLeaveTimer !== null) {
        window.clearTimeout(dragLeaveTimer);
        dragLeaveTimer = null;
      }
    };

    const finishOnce = (commit: boolean): void => {
      clearDragLeaveTimer();
      const current = stateRef.current;
      if (!current || !current.active || finishedRef.current) {
        return;
      }
      finishedRef.current = true;
      if (current.dragKind === 'link' && bridge.endLinkDrag) {
        invoke(bridge.endLinkDrag(commit));
      } else {
        invoke(bridge.endPaneDrag(commit));
      }
    };

    const handlePointerMove = (event: PointerEvent): void => {
      const current = stateRef.current;
      if (!current || !current.active || current.dragKind === 'link' || finishedRef.current) {
        return;
      }
      invoke(bridge.updatePaneDrag(event.clientX, event.clientY, event.shiftKey, event.altKey));
    };

    const handlePointerUp = (): void => {
      const current = stateRef.current;
      if (!current || current.dragKind === 'link') {
        return;
      }
      finishOnce(true);
    };

    const handlePointerCancel = (): void => {
      finishOnce(false);
    };

    const handleDragEnter = (event: DragEvent): void => {
      const current = stateRef.current;
      if (!current || !current.active || current.dragKind !== 'link' || finishedRef.current) {
        return;
      }
      clearDragLeaveTimer();
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = resolveLinkDropEffect(event.dataTransfer, event.altKey);
      }
      invoke(bridge.updateLinkDrag?.(event.clientX, event.clientY, event.altKey));
    };

    const handleDragOver = (event: DragEvent): void => {
      const current = stateRef.current;
      if (!current || !current.active || current.dragKind !== 'link' || finishedRef.current) {
        return;
      }
      clearDragLeaveTimer();
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = resolveLinkDropEffect(event.dataTransfer, event.altKey);
      }
      invoke(bridge.updateLinkDrag?.(event.clientX, event.clientY, event.altKey));
    };

    const handleDragLeave = (event: DragEvent): void => {
      const current = stateRef.current;
      if (!current || !current.active || current.dragKind !== 'link' || finishedRef.current) {
        return;
      }
      const outsideViewport =
        event.clientX <= 0 ||
        event.clientY <= 0 ||
        event.clientX >= window.innerWidth ||
        event.clientY >= window.innerHeight;
      if (outsideViewport) {
        finishOnce(false);
      } else if (event.relatedTarget === null) {
        // Defer cancellation briefly so transient `dragleave` events fired inside
        // the viewport during DOM updates or right before `drop` cannot kill the drag.
        clearDragLeaveTimer();
        dragLeaveTimer = window.setTimeout(() => {
          dragLeaveTimer = null;
          finishOnce(false);
        }, 80);
      }
    };

    const handleDrop = (event: DragEvent): void => {
      const current = stateRef.current;
      if (!current || !current.active || current.dragKind !== 'link' || finishedRef.current) {
        return;
      }
      clearDragLeaveTimer();
      event.preventDefault();
      finishedRef.current = true;
      const uriList = event.dataTransfer?.getData('text/uri-list') || '';
      const plainText = event.dataTransfer?.getData('text/plain') || '';
      if (bridge.endLinkDrag) {
        invoke(
          bridge.endLinkDrag(true, {
            uriList,
            plainText,
            pointerX: event.clientX,
            pointerY: event.clientY,
            altPressed: event.altKey || Boolean(current.altPressed),
          }),
        );
      } else {
        invoke(bridge.endPaneDrag(true));
      }
    };

    const handleKeyDown = (event: KeyboardEvent): void => {
      const current = stateRef.current;
      if (!current || !current.active || finishedRef.current) {
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        finishOnce(false);
        return;
      }
      if (event.key === 'Shift' || event.key === 'Alt') {
        if (current.dragKind === 'link') {
          invoke(bridge.updateLinkDrag?.(current.pointer.x, current.pointer.y, event.altKey));
        } else {
          invoke(
            bridge.updatePaneDrag(
              current.pointer.x,
              current.pointer.y,
              event.shiftKey,
              event.altKey,
            ),
          );
        }
      }
    };

    const handleKeyUp = (event: KeyboardEvent): void => {
      const current = stateRef.current;
      if (!current || !current.active || finishedRef.current) {
        return;
      }
      if (event.key === 'Shift' || event.key === 'Alt') {
        if (current.dragKind === 'link') {
          invoke(bridge.updateLinkDrag?.(current.pointer.x, current.pointer.y, event.altKey));
        } else {
          invoke(
            bridge.updatePaneDrag(
              current.pointer.x,
              current.pointer.y,
              event.shiftKey,
              event.altKey,
            ),
          );
        }
      }
    };

    const handleContextMenu = (event: MouseEvent): void => {
      const current = stateRef.current;
      if (!current || !current.active) return;
      event.preventDefault();
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerCancel);
    window.addEventListener('dragenter', handleDragEnter);
    window.addEventListener('dragover', handleDragOver);
    window.addEventListener('dragleave', handleDragLeave);
    window.addEventListener('drop', handleDrop);
    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('keyup', handleKeyUp, true);
    window.addEventListener('contextmenu', handleContextMenu);
    return () => {
      clearDragLeaveTimer();
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerCancel);
      window.removeEventListener('dragenter', handleDragEnter);
      window.removeEventListener('dragover', handleDragOver);
      window.removeEventListener('dragleave', handleDragLeave);
      window.removeEventListener('drop', handleDrop);
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('keyup', handleKeyUp, true);
      window.removeEventListener('contextmenu', handleContextMenu);
    };
  }, []);

  if (!dragState || !dragState.active) {
    return null;
  }

  return <OverlayContent state={dragState} />;
}

function OverlayContent({ state }: { state: DragOverlaySnapshot }) {
  const { activeDrop, sourceRect, pointer } = state;
  const isLinkDrag = state.dragKind === 'link';
  const isFloatDetach = Boolean(state.altPressed || activeDrop?.kind === 'float-detach');
  const isTabBarDrop = activeDrop?.kind === 'tab-bar';
  const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1440;
  const viewportHeight = typeof window !== 'undefined' ? window.innerHeight : 900;
  const ghostWidth = 256;
  const ghostHeight = 160;
  const ghostGap = 24;
  const ghostLeft =
    pointer.x + ghostGap + ghostWidth > viewportWidth
      ? Math.max(8, pointer.x - ghostGap - ghostWidth)
      : pointer.x + ghostGap;
  const ghostTop =
    pointer.y + ghostGap + ghostHeight > viewportHeight
      ? Math.max(8, pointer.y - ghostGap - ghostHeight)
      : pointer.y + ghostGap;

  const pillMaxWidth = 312;
  const pillHeight = 34;
  const pillGap = 18;
  const pillLeft =
    pointer.x + pillGap + pillMaxWidth > viewportWidth
      ? Math.max(8, pointer.x - pillGap - pillMaxWidth)
      : Math.max(8, pointer.x + pillGap);
  const pillTop =
    pointer.y + pillGap + pillHeight > viewportHeight
      ? Math.max(8, pointer.y - pillGap - pillHeight)
      : Math.max(8, pointer.y + pillGap);
  const actionBadge = isLinkDrag ? actionBadgeForDrop(activeDrop) : '';

  return (
    <div className={`overlay-root${isLinkDrag ? ' overlay-root--link' : ''}`}>
      {!isLinkDrag && sourceRect.width > 0 && sourceRect.height > 0 ? (
        <div className="source-slot" style={rectStyle(sourceRect)}>
          {state.sourceReflowLabel ? (
            <div className="slot-label">{state.sourceReflowLabel}</div>
          ) : null}
        </div>
      ) : null}

      {activeDrop?.remainderRect ? (
        <div className="remainder-outline" style={rectStyle(activeDrop.remainderRect)}>
          <div className="slot-label">{formatDimensions(activeDrop.remainderRect)}</div>
        </div>
      ) : null}

      {activeDrop ? (
        <div
          className={`drop-preview${isFloatDetach ? ' drop-preview--float' : ''}${isTabBarDrop ? ' drop-preview--tab' : ''}`}
          style={rectStyle(activeDrop.previewRect)}
        >
          <div className="drop-preview__label">{activeDrop.label}</div>
        </div>
      ) : null}

      {!isFloatDetach
        ? state.targets.map((target) => (
            <DockTarget
              key={`${target.kind}-${target.targetPaneId ?? 'window'}`}
              target={target}
            />
          ))
        : null}

      {isLinkDrag ? (
        <div
          className={`link-pill${isFloatDetach ? ' link-pill--float' : ''}`}
          style={{ left: pillLeft, top: pillTop }}
        >
          <svg
            className="link-pill__icon"
            width="13"
            height="13"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden="true"
          >
            <path
              d="M6.75 9.25L9.25 6.75M5.5 11.75L4.25 13a2.5 2.5 0 0 1-3.5-3.5L2 8.25m8.5-4L11.75 3a2.5 2.5 0 0 1 3.5 3.5L14 7.75"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
            />
          </svg>
          <span className="link-pill__title">{state.draggedTitle || 'Link'}</span>
          {actionBadge ? <span className="link-pill__badge">{actionBadge}</span> : null}
        </div>
      ) : (
        <div
          className={`drag-ghost${isFloatDetach ? ' drag-ghost--float' : ''}`}
          style={{
            left: ghostLeft,
            top: ghostTop,
            width: ghostWidth,
            height: ghostHeight,
          }}
        >
          <div className="drag-ghost__header">
            <Favicon faviconUrl={state.draggedFaviconUrl} title={state.draggedTitle} size={16} />
            <span className="drag-ghost__title">{state.draggedTitle || 'Untitled'}</span>
          </div>
          <div className="drag-ghost__body" />
        </div>
      )}

      <div
        className={`modifier-hints${state.shiftPressed ? ' is-shift' : ''}${isFloatDetach ? ' is-alt' : ''}`}
      >
        {!isLinkDrag ? (
          <>
            <span className="hint hint--shift">
              <kbd className="hint-key hint-key--shift">⇧</kbd>
              <span className="hint-label">Swap</span>
            </span>
            <span className="hint-sep" aria-hidden="true">
              ·
            </span>
          </>
        ) : null}
        <span className="hint hint--alt">
          <kbd className="hint-key hint-key--alt">⌥</kbd>
          <span className="hint-label">Float</span>
        </span>
        <span className="hint-sep" aria-hidden="true">
          ·
        </span>
        <span className="hint">
          <kbd className="hint-key">esc</kbd>
          <span className="hint-label">Cancel</span>
        </span>
      </div>
    </div>
  );
}

function DockTarget({ target }: { target: DockTargetOption }) {
  return (
    <div
      className={`dock-target${target.active ? ' is-active' : ''}`}
      style={rectStyle(target.rect)}
      aria-hidden="true"
    >
      <TargetGlyph kind={target.kind} />
    </div>
  );
}

function TargetGlyph({ kind }: { kind: DropZoneKind }) {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <rect
        x="0.75"
        y="0.75"
        width="14.5"
        height="14.5"
        rx="3.25"
        stroke="currentColor"
        strokeWidth="1.1"
        opacity="0.85"
      />
      {placementShape(kind)}
    </svg>
  );
}

function placementShape(kind: DropZoneKind) {
  switch (kind) {
    case 'pane-left':
      return <rect x="1.75" y="1.75" width="6" height="12.5" rx="1.75" fill="currentColor" />;
    case 'pane-right':
      return <rect x="8.25" y="1.75" width="6" height="12.5" rx="1.75" fill="currentColor" />;
    case 'pane-top':
      return <rect x="1.75" y="1.75" width="12.5" height="6" rx="1.75" fill="currentColor" />;
    case 'pane-bottom':
      return <rect x="1.75" y="8.25" width="12.5" height="6" rx="1.75" fill="currentColor" />;
    case 'pane-swap':
      return <rect x="4.5" y="4.5" width="7" height="7" rx="1.75" fill="currentColor" />;
    case 'pane-navigate':
      return (
        <path
          d="M5 11L11 5M11 5H6.5M11 5V9.5"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      );
    case 'edge-left':
      return <rect x="1.5" y="1.5" width="3" height="13" rx="1.5" fill="currentColor" />;
    case 'edge-right':
      return <rect x="11.5" y="1.5" width="3" height="13" rx="1.5" fill="currentColor" />;
    case 'edge-top':
      return <rect x="1.5" y="1.5" width="13" height="3" rx="1.5" fill="currentColor" />;
    case 'edge-bottom':
      return <rect x="1.5" y="11.5" width="13" height="3" rx="1.5" fill="currentColor" />;
    case 'float-detach':
      return <rect x="5" y="5" width="8" height="7" rx="2" fill="currentColor" />;
    default:
      return null;
  }
}
