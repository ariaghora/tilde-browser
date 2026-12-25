import { useEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import type { GutterSnapshot, TildeShellBridge } from '../bridge-types';
import '../bridge';

export interface GutterProps {
  gutter: GutterSnapshot;
  bridge: TildeShellBridge;
}

export function Gutter({ gutter, bridge }: GutterProps) {
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  // Pointer moves arrive faster than the display refreshes. Their deltas are
  // summed and sent at most once per frame, and never while the previous
  // resize is still on its way to the main process.
  const pendingRef = useRef(0);
  const frameRef = useRef<number | null>(null);
  const inFlightRef = useRef(false);
  const splitPathRef = useRef(gutter.splitPath);
  splitPathRef.current = gutter.splitPath;
  const bridgeRef = useRef(bridge);
  bridgeRef.current = bridge;
  const isVerticalBar = gutter.direction === 'horizontal';

  const flushRef = useRef<() => void>(() => undefined);
  flushRef.current = (): void => {
    frameRef.current = null;
    if (inFlightRef.current) {
      return;
    }
    const delta = pendingRef.current;
    if (delta === 0) {
      return;
    }
    pendingRef.current = 0;
    inFlightRef.current = true;
    const settle = (): void => {
      inFlightRef.current = false;
      if (pendingRef.current !== 0 && frameRef.current === null) {
        frameRef.current = requestAnimationFrame(() => flushRef.current());
      }
    };
    bridgeRef.current.resizeGutter(splitPathRef.current, delta).then(settle, (error) => {
      console.error('[tilde] resizeGutter failed', error);
      settle();
    });
  };

  useEffect(() => {
    return () => {
      if (frameRef.current !== null) {
        cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
    };
  }, []);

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
    pendingRef.current += delta;
    if (frameRef.current === null) {
      frameRef.current = requestAnimationFrame(() => flushRef.current());
    }
  };

  const finishDrag = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (dragRef.current?.pointerId === event.pointerId) {
      dragRef.current = null;
      setDragging(false);
      // Send what is left now instead of waiting for the next frame.
      if (frameRef.current !== null) {
        cancelAnimationFrame(frameRef.current);
      }
      flushRef.current();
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
