import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { safeParseUrl } from '../shared/format';
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ReloadIcon,
  Trash2Icon,
} from '../shared/icons';
import { trackGlassPointer } from './LiquidGlass';
import './pane-cards.css';

export type PaneErrorKind =
  | 'network'
  | 'dns'
  | 'ssl'
  | 'timeout'
  | 'crashed'
  | 'oom'
  | 'unknown';

export interface PaneErrorSnapshot {
  kind: PaneErrorKind;
  errorCode?: number | string;
  errorDescription: string;
  title: string;
  message: string;
  hint?: string;
  failedUrl: string;
  occurredAt: number;
  canGoBack: boolean;
}

export interface PaneErrorCardProps {
  error: PaneErrorSnapshot;
  onReload: () => void | Promise<void>;
  onGoBack?: () => void | Promise<void>;
  onClearSiteData?: (origin: string) => void | Promise<void>;
  busyAction?: 'reload' | 'clear-site-data' | null;
  className?: string;
}

const DEFAULT_TITLES: Record<PaneErrorKind, string> = {
  network: 'No internet connection',
  dns: 'Site can\u2019t be reached',
  ssl: 'Connection isn\u2019t private',
  timeout: 'Page took too long to respond',
  crashed: 'This pane crashed',
  oom: 'Pane ran out of memory',
  unknown: 'Unable to load page',
};

const DEFAULT_MESSAGES: Record<PaneErrorKind, string> = {
  network: 'Tilde couldn\u2019t connect to the network while loading this page.',
  dns: 'The server address for this site couldn\u2019t be found.',
  ssl: 'Tilde couldn\u2019t verify a secure certificate for this site.',
  timeout: 'The server didn\u2019t respond before the request timed out.',
  crashed: 'Something went wrong inside this pane\u2019s web process.',
  oom: 'The page used more memory than available and was stopped.',
  unknown: 'An unexpected error prevented this page from loading.',
};

function extractHttpOrigin(url: string): string | null {
  const parsed = safeParseUrl(url);
  if (!parsed) {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  if (!parsed.hostname) {
    return null;
  }
  return parsed.origin;
}

function formatOccurredAt(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) {
    return '';
  }
  try {
    return new Date(timestamp).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return '';
  }
}

function ErrorKindIcon({ kind }: { kind: PaneErrorKind }) {
  const shared = {
    width: 22,
    height: 22,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.75,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
    focusable: false,
  };

  switch (kind) {
    case 'network':
      return (
        <svg {...shared}>
          <path d="M12 20h.01" />
          <path d="M8.5 16.429a5 5 0 0 1 7 0" />
          <path d="M5 12.859a10 10 0 0 1 5.17-2.69" />
          <path d="M19 12.859a10 10 0 0 0-2.007-1.523" />
          <path d="M2 8.82a15 15 0 0 1 4.177-2.643" />
          <path d="M22 8.82a15 15 0 0 0-11.288-3.764" />
          <path d="m2 2 20 20" />
        </svg>
      );
    case 'dns':
      return (
        <svg {...shared}>
          <circle cx="12" cy="12" r="9.5" />
          <path d="M2.5 12h19" />
          <path d="M12 2.5a14 14 0 0 1 3.6 9.5 14 14 0 0 1-3.6 9.5 14 14 0 0 1-3.6-9.5 14 14 0 0 1 3.6-9.5Z" />
          <path d="m4 4 16 16" />
        </svg>
      );
    case 'ssl':
      return (
        <svg {...shared}>
          <path d="M12 2.5 4.5 5.5v6c0 5 3.2 8.5 7.5 10 4.3-1.5 7.5-5 7.5-10v-6L12 2.5Z" />
          <path d="M12 8.5v4.5" />
          <path d="M12 16.5h.01" />
        </svg>
      );
    case 'timeout':
      return (
        <svg {...shared}>
          <circle cx="12" cy="13" r="8.5" />
          <path d="M12 9v4l2.5 1.5" />
          <path d="M9.5 2.5h5" />
          <path d="M12 2.5v2" />
        </svg>
      );
    case 'crashed':
      return (
        <svg {...shared}>
          <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" />
          <path d="M12 9v4" />
          <path d="M12 17h.01" />
        </svg>
      );
    case 'oom':
      return (
        <svg {...shared}>
          <rect x="6" y="6" width="12" height="12" rx="2" />
          <path d="M9 2v4" />
          <path d="M15 2v4" />
          <path d="M9 18v4" />
          <path d="M15 18v4" />
          <path d="M2 9h4" />
          <path d="M2 15h4" />
          <path d="M18 9h4" />
          <path d="M18 15h4" />
          <path d="M12 9.5v2.75" />
          <path d="M12 15h.01" />
        </svg>
      );
    case 'unknown':
    default:
      return (
        <svg {...shared}>
          <circle cx="12" cy="12" r="9.5" />
          <path d="M12 8v4.5" />
          <path d="M12 16h.01" />
        </svg>
      );
  }
}

function HintInfoIcon() {
  return (
    <svg
      width={14}
      height={14}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      className="tilde-pane-error-hint-icon"
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="12" cy="12" r="9.5" />
      <path d="M12 16v-4" />
      <path d="M12 8h.01" />
    </svg>
  );
}

function CopyIcon() {
  return (
    <svg
      width={12}
      height={12}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <rect width="13" height="13" x="9" y="9" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}

export function PaneErrorCard({
  error,
  onReload,
  onGoBack,
  onClearSiteData,
  busyAction = null,
  className = '',
}: PaneErrorCardProps) {
  const detailsId = useId();
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [compactMode, setCompactMode] = useState<'default' | 'narrow' | 'micro'>('default');
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);

  const httpOrigin = useMemo(() => extractHttpOrigin(error.failedUrl), [error.failedUrl]);
  const occurredTime = useMemo(() => formatOccurredAt(error.occurredAt), [error.occurredAt]);

  useEffect(() => {
    const node = stageRef.current;
    if (!node) {
      return undefined;
    }
    const update = (width: number) => {
      const next = width > 0 && width <= 300 ? 'micro' : width > 0 && width <= 380 ? 'narrow' : 'default';
      setCompactMode((prev) => (prev === next ? prev : next));
    };
    update(node.clientWidth);
    if (typeof ResizeObserver === 'undefined') {
      return undefined;
    }
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) {
        update(entry.contentRect.width);
      }
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    setCopiedUrl(false);
    setDetailsOpen(false);
  }, [error.failedUrl, error.occurredAt, error.errorDescription]);

  useEffect(() => {
    if (!copiedUrl) {
      return undefined;
    }
    const timer = window.setTimeout(() => setCopiedUrl(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copiedUrl]);

  const title = error.title.trim() || DEFAULT_TITLES[error.kind] || DEFAULT_TITLES.unknown;
  const message = error.message.trim() || DEFAULT_MESSAGES[error.kind] || DEFAULT_MESSAGES.unknown;
  const hint = error.hint?.trim() || '';
  const failedUrl = error.failedUrl.trim();
  const errorDescription = error.errorDescription.trim();
  const hasErrorCode = error.errorCode !== undefined && error.errorCode !== '';

  const formattedTechnicalCode =
    errorDescription && hasErrorCode
      ? `${errorDescription} (${error.errorCode})`
      : errorDescription || (hasErrorCode ? String(error.errorCode) : 'UNKNOWN_ERROR');

  const primaryLabel = error.kind === 'crashed' || error.kind === 'oom' ? 'Reload' : 'Retry';
  const showGoBack = Boolean(error.canGoBack && onGoBack);
  const showClearSiteData = Boolean(httpOrigin && onClearSiteData);
  const isBusy = busyAction !== null;

  const handleCopyUrl = () => {
    if (!failedUrl || typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      return;
    }
    navigator.clipboard
      .writeText(failedUrl)
      .then(() => setCopiedUrl(true))
      .catch(() => {
        // Clipboard permission denied or unavailable; silently ignore.
      });
  };

  return (
    <div
      ref={stageRef}
      className={`tilde-pane-error-stage ${className}`.trim()}
      data-kind={error.kind}
      data-compact={compactMode === 'default' ? undefined : compactMode}
      role="region"
      aria-label={title}
    >
      <div
        className="tilde-pane-error-card"
        data-kind={error.kind}
        role="alert"
        onPointerMove={trackGlassPointer}
      >
        <div className="tilde-pane-error-header">
          <div className="tilde-pane-error-icon" aria-hidden="true">
            <ErrorKindIcon kind={error.kind} />
          </div>
          <div className="tilde-pane-error-copy">
            <h2 className="tilde-pane-error-title">{title}</h2>
            <p className="tilde-pane-error-message">{message}</p>
          </div>
        </div>

        {hint ? (
          <div className="tilde-pane-error-hint">
            <HintInfoIcon />
            <span>{hint}</span>
          </div>
        ) : null}

        {failedUrl ? (
          <div className="tilde-pane-error-url-row">
            <code className="tilde-pane-error-url" title={failedUrl}>
              {failedUrl}
            </code>
            <button
              type="button"
              className={`tilde-pane-error-copy-btn${copiedUrl ? ' is-copied' : ''}`}
              onClick={handleCopyUrl}
              aria-label={copiedUrl ? 'Copied URL' : 'Copy failed URL'}
              title={copiedUrl ? 'Copied' : 'Copy URL'}
            >
              {copiedUrl ? <CheckIcon size={12} /> : <CopyIcon />}
              <span>{copiedUrl ? 'Copied' : 'Copy'}</span>
            </button>
          </div>
        ) : null}

        <div className="tilde-pane-error-actions">
          <button
            type="button"
            className="tilde-pane-error-btn tilde-pane-error-btn--primary"
            onClick={() => {
              void onReload();
            }}
            disabled={isBusy}
          >
            <ReloadIcon size={14} strokeWidth={1.75} />
            <span>{busyAction === 'reload' ? 'Reloading\u2026' : primaryLabel}</span>
          </button>

          {showGoBack ? (
            <button
              type="button"
              className="tilde-pane-error-btn tilde-pane-error-btn--secondary"
              onClick={() => {
                void onGoBack?.();
              }}
              disabled={isBusy}
            >
              <ChevronLeftIcon size={14} strokeWidth={1.75} />
              <span>Go Back</span>
            </button>
          ) : null}

          {showClearSiteData && httpOrigin ? (
            <button
              type="button"
              className="tilde-pane-error-btn tilde-pane-error-btn--subtle"
              onClick={() => {
                void onClearSiteData?.(httpOrigin);
              }}
              disabled={isBusy}
              title={`Clear cookies and cached data for ${httpOrigin} and retry`}
            >
              <Trash2Icon size={13} strokeWidth={1.7} />
              <span>
                {busyAction === 'clear-site-data' ? 'Clearing\u2026' : 'Clear Site Data & Retry'}
              </span>
            </button>
          ) : null}
        </div>

        <div className="tilde-pane-error-details">
          <button
            type="button"
            className="tilde-pane-error-details-toggle"
            aria-expanded={detailsOpen}
            aria-controls={detailsId}
            onClick={() => setDetailsOpen((open) => !open)}
          >
            <span className="tilde-pane-error-details-label">
              <span className="tilde-pane-error-chevron">
                <ChevronDownIcon size={13} strokeWidth={1.75} />
              </span>
              <span>Technical details</span>
            </span>
            <span className="tilde-pane-error-code-pill" title={formattedTechnicalCode}>
              {errorDescription || formattedTechnicalCode}
            </span>
          </button>

          {detailsOpen ? (
            <dl className="tilde-pane-error-details-panel" id={detailsId}>
              <dt className="tilde-pane-error-detail-key">Error</dt>
              <dd className="tilde-pane-error-detail-value">{formattedTechnicalCode}</dd>
              <dt className="tilde-pane-error-detail-key">Category</dt>
              <dd className="tilde-pane-error-detail-value">{error.kind}</dd>
              {httpOrigin ? (
                <>
                  <dt className="tilde-pane-error-detail-key">Origin</dt>
                  <dd className="tilde-pane-error-detail-value">{httpOrigin}</dd>
                </>
              ) : null}
              {occurredTime ? (
                <>
                  <dt className="tilde-pane-error-detail-key">Occurred</dt>
                  <dd className="tilde-pane-error-detail-value">{occurredTime}</dd>
                </>
              ) : null}
            </dl>
          ) : null}
        </div>
      </div>
    </div>
  );
}
