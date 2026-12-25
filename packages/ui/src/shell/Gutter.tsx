import { useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import type { GutterSnapshot, TildeShellBridge } from '../bridge-types';
import { invoke } from '../bridge';

export interface GutterProps {
  gutter: GutterSnapshot;
  bridge: TildeShellBridge;
}

export function Gutter({ gutter, bridge }: GutterProps) {
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  const isVerticalBar = gutter.direction === 'horizontal';

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) {
      return;
    }
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
    setDragging(true);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) {
      return;
    }
    const delta = isVerticalBar ? event.clientX - drag.x : event.clientY - drag.y;
    if (delta === 0) {
      return;
    }
    drag.x = event.clientX;
    drag.y = event.clientY;
    invoke(bridge.resizeGutter(gutter.splitPath, delta));
  };

  const finishDrag = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (dragRef.current?.pointerId === event.pointerId) {
      dragRef.current = null;
      setDragging(false);
    }
  };

  return (
    <div
      className={`gutter ${isVerticalBar ? 'gutter--vertical-bar' : 'gutter--horizontal-bar'}${dragging ? ' is-dragging' : ''}`}
      style={{
        left: gutter.hitRect.x,
        top: gutter.hitRect.y,
        width: gutter.hitRect.width,
        height: gutter.hitRect.height,
      }}
      role="separator"
      aria-orientation={isVerticalBar ? 'vertical' : 'horizontal'}
      aria-label="Resize panes"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      onLostPointerCapture={finishDrag}
    />
  );
}
