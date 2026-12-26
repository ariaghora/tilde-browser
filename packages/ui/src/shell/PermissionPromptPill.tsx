import { useEffect } from 'react';
import type { CSSProperties } from 'react';
import { XIcon } from '../shared/icons';
import { renderSitePermissionIcon, type SitePermissionType } from './SiteInfoPopover';
import './site-info.css';

export interface PermissionPromptSnapshot {
  requestId: string;
  paneId: string;
  origin: string;
  permission: SitePermissionType;
  requestedAt: number;
}

export interface PermissionPromptPaneRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PermissionPromptPillProps {
  prompt: PermissionPromptSnapshot | null;
  /** Optional pane rectangle to anchor the pill near the top-center of that pane. */
  paneRect?: PermissionPromptPaneRect | null;
  /** Optional inline style override. */
  style?: CSSProperties;
  className?: string;
  onAllow: (requestId: string) => void;
  onAllowOnce: (requestId: string) => void;
  onBlock: (requestId: string) => void;
  onDismiss: (requestId: string) => void;
}

function formatOriginLabel(origin: string): string {
  const trimmed = origin.trim();
  if (!trimmed) {
    return 'This site';
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.host || trimmed;
  } catch {
    return trimmed.replace(/^https?:\/\//i, '').replace(/\/+$/, '') || trimmed;
  }
}

function getPermissionPromptCopy(permission: SitePermissionType): {
  verbPhrase: string;
  noun: string;
} {
  switch (permission) {
    case 'camera':
      return { verbPhrase: 'wants to use your', noun: 'Camera' };
    case 'microphone':
      return { verbPhrase: 'wants to use your', noun: 'Microphone' };
    case 'notifications':
      return { verbPhrase: 'wants to show', noun: 'Notifications' };
    case 'location':
      return { verbPhrase: 'wants to know your', noun: 'Location' };
    case 'clipboard':
      return { verbPhrase: 'wants to access your', noun: 'Clipboard' };
    case 'media':
      return { verbPhrase: 'wants to play protected', noun: 'Media' };
  }
}

function computePaneAnchoredStyle(paneRect: PermissionPromptPaneRect): CSSProperties {
  const centerX = Math.round(paneRect.x + paneRect.width / 2);
  const top = Math.max(10, Math.round(paneRect.y + 12));
  const maxWidth = Math.max(280, Math.round(paneRect.width - 24));
  return {
    top,
    left: centerX,
    maxWidth,
  };
}

/**
 * Restrained native macOS floating permission prompt bar anchored near the top
 * of the active window or pane for per-origin requests.
 */
export function PermissionPromptPill({
  prompt,
  paneRect,
  style,
  className,
  onAllow,
  onAllowOnce,
  onBlock,
  onDismiss,
}: PermissionPromptPillProps) {
  const requestId = prompt?.requestId ?? null;

  useEffect(() => {
    if (!requestId) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onDismiss(requestId);
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [requestId, onDismiss]);

  if (!prompt) {
    return null;
  }

  const originLabel = formatOriginLabel(prompt.origin);
  const copy = getPermissionPromptCopy(prompt.permission);
  const fullLabel = `${originLabel} ${copy.verbPhrase} ${copy.noun}`;

  const mergedStyle: CSSProperties = {
    ...(paneRect ? computePaneAnchoredStyle(paneRect) : undefined),
    ...style,
  };

  return (
    <div
      role="alertdialog"
      aria-live="polite"
      aria-label={fullLabel}
      className={`tilde-permission-pill${className ? ` ${className}` : ''}`}
      style={mergedStyle}
      data-no-drag
      onPointerDown={(event) => event.stopPropagation()}
    >
      <span className="tilde-permission-pill__icon" aria-hidden="true">
        {renderSitePermissionIcon(prompt.permission, 14)}
      </span>

      <span className="tilde-permission-pill__message" title={fullLabel}>
        <span className="tilde-permission-pill__origin">{originLabel}</span>{' '}
        <span>{copy.verbPhrase}</span>{' '}
        <span className="tilde-permission-pill__permission">{copy.noun}</span>
      </span>

      <div className="tilde-permission-pill__actions">
        <button
          type="button"
          className="tilde-permission-pill__btn tilde-permission-pill__btn--block"
          onClick={() => onBlock(prompt.requestId)}
        >
          Block
        </button>
        <button
          type="button"
          className="tilde-permission-pill__btn tilde-permission-pill__btn--once"
          onClick={() => onAllowOnce(prompt.requestId)}
        >
          Allow Once
        </button>
        <button
          type="button"
          className="tilde-permission-pill__btn tilde-permission-pill__btn--allow"
          onClick={() => onAllow(prompt.requestId)}
        >
          Allow
        </button>

        <span className="tilde-permission-pill__divider" aria-hidden="true" />

        <button
          type="button"
          className="tilde-permission-pill__dismiss"
          title="Dismiss (Esc)"
          aria-label="Dismiss permission request"
          onClick={() => onDismiss(prompt.requestId)}
        >
          <XIcon size={13} />
        </button>
      </div>
    </div>
  );
}
