import { useEffect } from 'react';
import type { CSSProperties } from 'react';
import { AlertTriangleIcon, CheckIcon, ShieldAlertIcon, XIcon } from '../shared/icons';
import './hud-overlays.css';

export type ToastTone = 'info' | 'success' | 'warning' | 'error';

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

function renderToastGlyph(tone: ToastTone) {
  if (tone === 'success') {
    return (
      <span className="tilde-toast-icon tilde-toast-icon--success" aria-hidden="true">
        <CheckIcon size={14} strokeWidth={1.75} />
      </span>
    );
  }
  if (tone === 'warning') {
    return (
      <span className="tilde-toast-icon tilde-toast-icon--warning" aria-hidden="true">
        <AlertTriangleIcon size={14} strokeWidth={1.75} />
      </span>
    );
  }
  if (tone === 'error') {
    return (
      <span className="tilde-toast-icon tilde-toast-icon--error" aria-hidden="true">
        <ShieldAlertIcon size={14} strokeWidth={1.75} />
      </span>
    );
  }
  return null;
}

/**
 * Quiet native macOS transient HUD notification stack anchored bottom-right.
 * Renders all queued toast pills cleanly with restrained semantic iconography,
 * reserved dismiss slot width (zero hover shift), and duration auto-dismiss.
 */
export function ToastStack({
  toasts,
  onDismiss,
  className,
  style,
}: ToastStackProps) {
  useEffect(() => {
    if (!onDismiss || toasts.length === 0) {
      return undefined;
    }
    const now = Date.now();
    const timers: number[] = [];

    for (const toast of toasts) {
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
  }, [toasts, onDismiss]);

  if (toasts.length === 0) {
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
      {toasts.map((toast) => {
        const tone: ToastTone = toast.tone ?? 'info';
        const pillClassName = `tilde-hud-pill tilde-toast-pill tilde-toast-pill--${tone}${
          onDismiss ? ' is-dismissible' : ''
        }`;
        const glyph = renderToastGlyph(tone);

        if (onDismiss) {
          return (
            <button
              key={toast.id}
              type="button"
              role="status"
              data-tone={tone}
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
                <XIcon size={12} strokeWidth={1.75} />
              </span>
            </button>
          );
        }

        return (
          <div
            key={toast.id}
            role="status"
            data-tone={tone}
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
