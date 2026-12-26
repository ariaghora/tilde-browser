import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from 'react';
import { Favicon } from '../shared/Favicon';
import { displayTitle } from '../shared/format';
import { Button } from '../primitives';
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

export function PaneSleepCard({
  title,
  url,
  faviconUrl,
  sleptAt,
  onWake,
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
  const elapsed = useMemo(() => formatSleepElapsed(sleptAt, now), [sleptAt, now]);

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

  const explanation = elapsed
    ? `This pane has been sleeping for ${elapsed} to save memory.`
    : 'This pane is sleeping to save memory.';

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
      >
        <Favicon
          faviconUrl={faviconUrl}
          title={resolvedTitle}
          url={url}
          size={24}
          className="tilde-pane-sleep-favicon"
        />

        <div className="tilde-pane-sleep-identity">
          <h2 className="tilde-pane-sleep-title" title={resolvedTitle}>
            {resolvedTitle}
          </h2>
          <p className="tilde-pane-sleep-explanation">{explanation}</p>
        </div>

        <Button variant="default" className="tilde-pane-sleep-wake-btn" onClick={handleWakeClick}>
          Wake Pane
        </Button>
      </div>
    </div>
  );
}
