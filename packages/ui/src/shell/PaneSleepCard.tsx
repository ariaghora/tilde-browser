import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from 'react';
import { Favicon } from '../shared/Favicon';
import { compactDomain, displayTitle } from '../shared/format';
import { PlayIcon, XIcon } from '../shared/icons';
import { trackGlassPointer } from './LiquidGlass';
import './pane-cards.css';

export interface PaneSleepCardProps {
  title: string;
  url: string;
  faviconUrl?: string;
  sleptAt?: number;
  onWake: () => void;
  onClose?: () => void;
  className?: string;
}

function formatSleepElapsed(sleptAt: number | undefined, now: number): string | null {
  if (sleptAt === undefined || !Number.isFinite(sleptAt) || sleptAt <= 0) {
    return null;
  }
  const diffMs = Math.max(0, now - sleptAt);
  const totalMinutes = Math.floor(diffMs / 60_000);
  if (totalMinutes < 1) {
    return 'just now';
  }
  if (totalMinutes < 60) {
    return `${totalMinutes}m`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) {
    return remMinutes > 0 && totalHours < 6 ? `${totalHours}h ${remMinutes}m` : `${totalHours}h`;
  }
  const totalDays = Math.floor(totalHours / 24);
  return `${totalDays}d`;
}

function MoonSleepIcon({ size = 12, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.85}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      <path d="M12 3a6.5 6.5 0 0 0 9 9 9 9 0 1 1-9-9Z" />
    </svg>
  );
}

export function PaneSleepCard({
  title,
  url,
  faviconUrl,
  sleptAt,
  onWake,
  onClose,
  className = '',
}: PaneSleepCardProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [compactMode, setCompactMode] = useState<'default' | 'narrow' | 'micro'>('default');
  const [now, setNow] = useState(() => Date.now());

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
    if (sleptAt === undefined || !Number.isFinite(sleptAt) || sleptAt <= 0) {
      return undefined;
    }
    setNow(Date.now());
    const timer = window.setInterval(() => {
      setNow(Date.now());
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [sleptAt]);

  const resolvedTitle = useMemo(() => displayTitle({ title, url }), [title, url]);
  const hostname = useMemo(() => compactDomain(url), [url]);
  const elapsed = useMemo(() => formatSleepElapsed(sleptAt, now), [sleptAt, now]);

  const showHostname = Boolean(hostname && hostname !== resolvedTitle);

  const handleCardKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) {
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onWake();
    }
  };

  const handleWakeClick = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    onWake();
  };

  const handleCloseClick = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    onClose?.();
  };

  return (
    <div
      ref={stageRef}
      className={`tilde-pane-sleep-stage ${className}`.trim()}
      data-compact={compactMode === 'default' ? undefined : compactMode}
    >
      <div
        className="tilde-pane-sleep-card"
        role="button"
        tabIndex={0}
        aria-label={`Wake sleeping pane: ${resolvedTitle}`}
        onClick={onWake}
        onKeyDown={handleCardKeyDown}
        onPointerMove={trackGlassPointer}
      >
        {onClose ? (
          <button
            type="button"
            className="tilde-pane-sleep-close"
            aria-label={`Close sleeping pane ${resolvedTitle}`}
            title="Close pane"
            onClick={handleCloseClick}
          >
            <XIcon size={13} strokeWidth={1.75} />
          </button>
        ) : null}

        <div className="tilde-pane-sleep-emblem" aria-hidden="true">
          <Favicon
            faviconUrl={faviconUrl}
            title={resolvedTitle}
            url={url}
            size={24}
            className="tilde-pane-sleep-favicon"
          />
          <span className="tilde-pane-sleep-moon-dot">
            <MoonSleepIcon size={10} />
          </span>
        </div>

        <div className="tilde-pane-sleep-identity">
          <h2 className="tilde-pane-sleep-title" title={resolvedTitle}>
            {resolvedTitle}
          </h2>
          {showHostname ? (
            <p className="tilde-pane-sleep-host" title={url}>
              {hostname}
            </p>
          ) : null}
        </div>

        <div className="tilde-pane-sleep-badge">
          <MoonSleepIcon size={11} className="tilde-pane-sleep-badge-icon" />
          <span>Sleeping to save memory</span>
          {elapsed ? (
            <span className="tilde-pane-sleep-elapsed" aria-label={`Sleeping for ${elapsed}`}>
              &middot; {elapsed}
            </span>
          ) : null}
        </div>

        <button
          type="button"
          className="tilde-pane-sleep-wake-btn"
          onClick={handleWakeClick}
        >
          <PlayIcon size={12} strokeWidth={1.85} />
          <span>Wake Pane</span>
        </button>

        <p className="tilde-pane-sleep-hint">Click anywhere on card or press Enter to resume</p>
      </div>
    </div>
  );
}
