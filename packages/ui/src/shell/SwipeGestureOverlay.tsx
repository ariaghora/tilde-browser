import { useEffect, useLayoutEffect, useState } from 'react';
import type { CSSProperties } from 'react';
import type { ResolvedTheme, SwipeGestureSnapshot } from '../bridge-types';
import { getShellBridge, tagDocumentRuntime } from '../bridge';
import { syncDocumentTheme } from '../shared/theme';
import { ChevronLeftIcon, ChevronRightIcon } from '../shared/icons';

export interface SwipeGestureIndicatorProps {
  state: SwipeGestureSnapshot | null;
}

/**
 * Subtle GPU-composited edge-chevron pill shown on the active pane edge during
 * macOS two-finger trackpad back/forward swipes.
 *
 * Uses strictly compositor-only properties (`transform: translate3d(...) scale(...)`
 * and `opacity`) so 60/120fps trackpad gesture tracking stays silk-smooth.
 */
export function SwipeGestureIndicator({ state }: SwipeGestureIndicatorProps) {
  if (!state) {
    return null;
  }

  const isBack = state.direction === 'back';
  const clamped = Math.max(0, Math.min(1.25, state.progress));
  const normalized = Math.min(1, clamped);
  const closing = state.phase === 'committing' || state.phase === 'cancelling';

  let translateX: number;
  let scale: number;
  let opacity: number;

  if (state.phase === 'committing') {
    translateX = isBack ? 10 : -10;
    scale = 1.12;
    opacity = 0;
  } else if (state.phase === 'cancelling') {
    translateX = isBack ? -26 : 26;
    scale = 0.84;
    opacity = 0;
  } else {
    const overscroll = Math.max(0, clamped - 1) * 8;
    translateX = isBack
      ? -22 * (1 - normalized) + overscroll
      : 22 * (1 - normalized) - overscroll;
    scale = state.ready ? 1.06 : 0.88 + normalized * 0.12;
    opacity = Math.min(1, 0.24 + normalized * 0.76);
  }

  const pillStyle: CSSProperties = {
    transform: `translate3d(${translateX.toFixed(1)}px, 0, 0) scale(${scale.toFixed(3)})`,
    opacity: Number(opacity.toFixed(3)),
  };

  return (
    <div
      className="swipe-indicator-host"
      data-direction={state.direction}
      aria-hidden="true"
    >
      <div
        className={`swipe-indicator-pill${state.ready ? ' is-ready' : ''}${closing ? ' is-closing' : ''}`}
        style={pillStyle}
      >
        <span className="swipe-indicator-pill__chevron">
          {isBack ? <ChevronLeftIcon size={18} /> : <ChevronRightIcon size={18} />}
        </span>
      </div>
    </div>
  );
}

/**
 * Standalone top-layer document (`index.html#swipe-indicator`) hosted by
 * `SwipeIndicatorController` above mounted native pane WebContentsViews.
 */
export function SwipeIndicatorHostApp() {
  const bridge = getShellBridge();
  const [gesture, setGesture] = useState<SwipeGestureSnapshot | null>(null);
  const [workspaceTheme, setWorkspaceTheme] = useState<ResolvedTheme | undefined>(undefined);

  useLayoutEffect(() => {
    tagDocumentRuntime();
    document.documentElement.dataset.surface = 'swipe-indicator';
  }, []);

  useEffect(() => {
    let alive = true;
    bridge
      .getSwipeGestureState?.()
      .then((initial) => {
        if (alive) setGesture(initial);
      })
      .catch(() => undefined);
    const unsubscribe = bridge.onSwipeGestureChange?.((next) => {
      if (alive) setGesture(next);
    });
    bridge
      .getState()
      .then((next) => {
        if (alive) setWorkspaceTheme(next.resolvedTheme);
      })
      .catch(() => undefined);
    const unsubscribeWorkspace = bridge.onStateChange((next) => {
      if (alive) setWorkspaceTheme(next.resolvedTheme);
    });
    return () => {
      alive = false;
      unsubscribe?.();
      unsubscribeWorkspace();
    };
  }, [bridge]);

  const resolvedTheme = gesture?.resolvedTheme ?? workspaceTheme;
  useEffect(() => {
    return syncDocumentTheme(resolvedTheme);
  }, [resolvedTheme]);

  return <SwipeGestureIndicator state={gesture} />;
}
