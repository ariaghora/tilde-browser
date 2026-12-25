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

export function DragOverlay() {
  const [dragState, setDragState] = useState<DragOverlaySnapshot | null>(null);
  const stateRef = useRef<DragOverlaySnapshot | null>(null);
  const finishedRef = useRef(false);
  const sessionKeyRef = useRef<string | null>(null);

  useEffect(() => {
    let alive = true;
    const bridge = getOverlayBridge();
    bridge
      .getDragState()
      .then((next) => {
        if (alive) {
          setDragState(next);
        }
      })
      .catch((error) => {
        console.error('[tilde] failed to read drag state', error);
      });
    const unsubscribe = bridge.onDragStateChange((next) => {
      if (alive) {
        setDragState(next);
      }
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, []);

  const isActive = Boolean(dragState && dragState.active);
  const draggedPaneId = dragState?.draggedPaneId ?? null;
  stateRef.current = dragState;
  if (isActive) {
    if (sessionKeyRef.current !== draggedPaneId) {
      sessionKeyRef.current = draggedPaneId;
      finishedRef.current = false;
    }
  } else {
    sessionKeyRef.current = null;
    finishedRef.current = false;
  }

  useEffect(() => {
    if (!isActive) {
      return;
    }
    const bridge = getOverlayBridge();

    const finishOnce = (commit: boolean): void => {
      const current = stateRef.current;
      if (!current || !current.active || finishedRef.current) {
        return;
      }
      finishedRef.current = true;
      invoke(bridge.endPaneDrag(commit));
    };

    const handlePointerMove = (event: PointerEvent): void => {
      const current = stateRef.current;
      if (!current || !current.active || finishedRef.current) {
        return;
      }
      invoke(bridge.updatePaneDrag(event.clientX, event.clientY, event.shiftKey, event.altKey));
    };

    const handlePointerUp = (): void => {
      finishOnce(true);
    };

    const handlePointerCancel = (): void => {
      finishOnce(false);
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
        invoke(
          bridge.updatePaneDrag(
            current.pointer.x,
            current.pointer.y,
            event.shiftKey,
            event.altKey,
          ),
        );
      }
    };

    const handleKeyUp = (event: KeyboardEvent): void => {
      const current = stateRef.current;
      if (!current || !current.active || finishedRef.current) {
        return;
      }
      if (event.key === 'Shift' || event.key === 'Alt') {
        invoke(
          bridge.updatePaneDrag(
            current.pointer.x,
            current.pointer.y,
            event.shiftKey,
            event.altKey,
          ),
        );
      }
    };

    const handleContextMenu = (event: MouseEvent): void => {
      event.preventDefault();
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerCancel);
    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('keyup', handleKeyUp, true);
    window.addEventListener('contextmenu', handleContextMenu);
    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerCancel);
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('keyup', handleKeyUp, true);
      window.removeEventListener('contextmenu', handleContextMenu);
    };
  }, [isActive]);

  if (!dragState || !dragState.active) {
    return null;
  }

  return <OverlayContent state={dragState} />;
}

function OverlayContent({ state }: { state: DragOverlaySnapshot }) {
  const { activeDrop, sourceRect, pointer } = state;
  const isFloatDetach = Boolean(state.altPressed || activeDrop?.kind === 'float-detach');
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

  return (
    <div className="overlay-root">
      <div className="source-slot" style={rectStyle(sourceRect)}>
        {state.sourceReflowLabel ? (
          <div className="slot-label">{state.sourceReflowLabel}</div>
        ) : null}
      </div>

      {activeDrop?.remainderRect ? (
        <div className="remainder-outline" style={rectStyle(activeDrop.remainderRect)}>
          <div className="slot-label">{formatDimensions(activeDrop.remainderRect)}</div>
        </div>
      ) : null}

      {activeDrop ? (
        <div
          className={`drop-preview${isFloatDetach ? ' drop-preview--float' : ''}`}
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

      <div
        className={`modifier-hints${state.shiftPressed ? ' is-shift' : ''}${isFloatDetach ? ' is-alt' : ''}`}
      >
        <span className="hint hint--shift">
          <kbd className="hint-key hint-key--shift">⇧</kbd>
          <span className="hint-label">Swap</span>
        </span>
        <span className="hint-sep" aria-hidden="true">
          ·
        </span>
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
