import { useEffect, useMemo } from 'react';
import type { CSSProperties } from 'react';
import { AlertTriangleIcon, CheckIcon, XIcon } from '../shared/icons';
import './hud-overlays.css';

export type ToastTone = 'info' | 'success' | 'warning';

export interface ToastItem {
  id: string;
  message: string;
  tone?: ToastTone;
  createdAt: number;
  durationMs?: number;
}

export interface ToastStackProps {
  toasts: readonly ToastItem[];
  onDismiss?: (id: string) => void;
  className?: string;
  style?: CSSProperties;
}

const MAX_VISIBLE_TOASTS = 3;

function renderToastGlyph(tone: ToastTone) {
  if (tone === 'success') {
    return (
      <span className="tilde-toast-icon" aria-hidden="true">
        <CheckIcon size={13} strokeWidth={2} />
      </span>
    );
  }
  if (tone === 'warning') {
    return (
      <span className="tilde-toast-icon" aria-hidden="true">
        <AlertTriangleIcon size={13} strokeWidth={1.85} />
      </span>
    );
  }
  return null;
}

/**
 * Quiet native macOS transient HUD notification stack anchored bottom-right.
 * Displays up to 3 stacked pills with monochrome iconography where meaningful
 * and optional click-to-dismiss + duration auto-dismiss.
 */
export function ToastStack({
  toasts,
  onDismiss,
  className,
  style,
}: ToastStackProps) {
  const visibleToasts = useMemo(
    () => toasts.slice(-MAX_VISIBLE_TOASTS),
    [toasts],
  );

  useEffect(() => {
    if (!onDismiss || visibleToasts.length === 0) {
      return undefined;
    }
    const now = Date.now();
    const timers: number[] = [];

    for (const toast of visibleToasts) {
      if (typeof toast.durationMs !== 'number' || !Number.isFinite(toast.durationMs) || toast.durationMs <= 0) {
        continue;
      }
      const remaining = Math.max(0, toast.createdAt + toast.durationMs - now);
      const timer = window.setTimeout(() => {
        onDismiss(toast.id);
      }, remaining);
      timers.push(timer);
    }

    if (timers.length === 0) {
      return undefined;
    }
    return () => {
      for (const timer of timers) {
        window.clearTimeout(timer);
      }
    };
  }, [visibleToasts, onDismiss]);

  if (visibleToasts.length === 0) {
    return null;
  }

  return (
    <div
      role="region"
      aria-label="Notifications"
      aria-live="polite"
      aria-relevant="additions text"
      className={`tilde-toast-stack${className ? ` ${className}` : ''}`}
      style={style}
    >
      {visibleToasts.map((toast) => {
        const tone: ToastTone = toast.tone ?? 'info';
        const pillClassName = `tilde-toast-pill tilde-toast-pill--${tone}${
          onDismiss ? ' is-dismissible' : ''
        }`;
        const glyph = renderToastGlyph(tone);

        if (onDismiss) {
          return (
            <button
              key={toast.id}
              type="button"
              role="status"
              className={pillClassName}
              data-no-drag
              title="Click to dismiss"
              aria-label={`${toast.message} (dismiss)`}
              onClick={() => onDismiss(toast.id)}
              onPointerDown={(event) => event.stopPropagation()}
            >
              {glyph}
              <span className="tilde-toast-message">{toast.message}</span>
              <span className="tilde-toast-dismiss" aria-hidden="true">
                <XIcon size={11} strokeWidth={1.85} />
              </span>
            </button>
          );
        }

        return (
          <div
            key={toast.id}
            role="status"
            className={pillClassName}
            data-no-drag
            onPointerDown={(event) => event.stopPropagation()}
          >
            {glyph}
            <span className="tilde-toast-message">{toast.message}</span>
          </div>
        );
      })}
    </div>
  );
}
