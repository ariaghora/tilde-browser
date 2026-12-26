import { useEffect, useState } from 'react';
import type { CSSProperties } from 'react';
import { HudPill } from '../primitives';
import './hud-overlays.css';

export interface LinkHoverPillProps {
  url: string | null;
  className?: string;
  style?: CSSProperties;
}

const FADE_OUT_MS = 75;
const MIDDLE_ELLIPSIS_THRESHOLD = 64;
const MIDDLE_ELLIPSIS_TAIL_CHARS = 18;

/**
 * Compact, non-interactive native macOS URL preview pill anchored bottom-left.
 * Preserves the last hovered URL during its fade-out transition when `url`
 * becomes empty or null.
 */
export function LinkHoverPill({ url, className, style }: LinkHoverPillProps) {
  const normalized = url?.trim() ?? '';
  const isVisible = normalized.length > 0;
  const [renderedUrl, setRenderedUrl] = useState(normalized);

  useEffect(() => {
    if (normalized.length > 0) {
      setRenderedUrl(normalized);
      return undefined;
    }
    if (!renderedUrl) {
      return undefined;
    }
    const timer = window.setTimeout(() => {
      setRenderedUrl('');
    }, FADE_OUT_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [normalized, renderedUrl]);

  const displayUrl = isVisible ? normalized : renderedUrl;

  if (!displayUrl) {
    return null;
  }

  const useMiddleEllipsis = displayUrl.length > MIDDLE_ELLIPSIS_THRESHOLD;
  const head = useMiddleEllipsis
    ? displayUrl.slice(0, displayUrl.length - MIDDLE_ELLIPSIS_TAIL_CHARS)
    : displayUrl;
  const tail = useMiddleEllipsis
    ? displayUrl.slice(displayUrl.length - MIDDLE_ELLIPSIS_TAIL_CHARS)
    : '';

  return (
    <HudPill
      role="status"
      aria-live="off"
      aria-hidden={!isVisible}
      className={`tilde-hover-pill${isVisible ? ' is-visible' : ''}${className ? ` ${className}` : ''}`}
      style={style}
    >
      <span className="tilde-hover-pill__url">
        {useMiddleEllipsis ? (
          <>
            <span className="tilde-hover-pill__head">{head}</span>
            <span className="tilde-hover-pill__tail">{tail}</span>
          </>
        ) : (
          <span className="tilde-hover-pill__text">{displayUrl}</span>
        )}
      </span>
    </HudPill>
  );
}
