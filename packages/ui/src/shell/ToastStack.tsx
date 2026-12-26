import { useEffect, useMemo } from 'react';
import type { CSSProperties } from 'react';
import { XIcon } from '../shared/icons';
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

/**
 * Ephemeral Liquid Glass notification stack anchored bottom-right.
 * Displays up to 3 stacked compact pills with a non-blocking wrapper container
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
              <span className="tilde-toast-indicator" aria-hidden="true" />
              <span className="tilde-toast-message">{toast.message}</span>
              <span className="tilde-toast-dismiss" aria-hidden="true">
                <XIcon size={12} />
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
            <span className="tilde-toast-indicator" aria-hidden="true" />
            <span className="tilde-toast-message">{toast.message}</span>
          </div>
        );
      })}
    </div>
  );
}
