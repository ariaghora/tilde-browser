import { useEffect, useRef } from 'react';
import type {
  DownloadItemSnapshot,
  TildeShellBridge,
  TopPopoverState,
} from '../bridge-types';
import { invoke } from '../bridge';
import { DownloadIcon } from '../shared/icons';
import './top-popover-host.css';

export interface DownloadsControlProps {
  downloads?: DownloadItemSnapshot[];
  bridge: TildeShellBridge;
  placement: 'top' | 'side';
  topPopover?: TopPopoverState;
  mockMode?: boolean;
}

function computeAggregateProgress(items: DownloadItemSnapshot[]): {
  activeCount: number;
  pausedCount: number;
  completedCount: number;
  ratio: number;
  indeterminate: boolean;
} {
  let activeCount = 0;
  let pausedCount = 0;
  let completedCount = 0;
  let totalBytes = 0;
  let receivedBytes = 0;
  let hasUnknownTotal = false;

  for (const item of items) {
    if (item.state === 'in_progress') {
      activeCount += 1;
      if (item.totalBytes > 0) {
        totalBytes += item.totalBytes;
        receivedBytes += Math.min(item.receivedBytes, item.totalBytes);
      } else {
        hasUnknownTotal = true;
      }
    } else if (item.state === 'paused') {
      pausedCount += 1;
    } else if (item.state === 'completed') {
      completedCount += 1;
    }
  }

  const ratio =
    totalBytes > 0 ? Math.max(0, Math.min(1, receivedBytes / totalBytes)) : 0;
  return {
    activeCount,
    pausedCount,
    completedCount,
    ratio,
    indeterminate: activeCount > 0 && totalBytes === 0 && hasUnknownTotal,
  };
}

export function DownloadsControl({
  downloads,
  bridge,
  placement,
  topPopover,
}: DownloadsControlProps) {
  const items = downloads ?? [];
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const open = topPopover?.kind === 'downloads';

  useEffect(() => {
    if (items.length === 0 && open) {
      invoke(bridge.closeTopPopover?.());
    }
  }, [items.length, open, bridge]);

  // Appear only when active or recent downloads exist.
  if (items.length === 0) {
    return null;
  }

  const summary = computeAggregateProgress(items);

  const ringRadius = 7.5;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const ringOffset = ringCircumference * (1 - summary.ratio);
  const percentText = `${Math.round(summary.ratio * 100)}%`;

  const triggerTitle =
    summary.activeCount > 0
      ? `Downloads (${summary.activeCount} active, ${percentText})`
      : `Downloads (${items.length} recent)`;

  const handleToggle = (): void => {
    if (open) {
      invoke(bridge.closeTopPopover?.());
      return;
    }
    const rect = triggerRef.current?.getBoundingClientRect();
    invoke(
      bridge.openTopPopover?.({
        kind: 'downloads',
        anchorRect: rect
          ? {
              x: Math.round(rect.left),
              y: Math.round(rect.top),
              width: Math.round(rect.width),
              height: Math.round(rect.height),
            }
          : undefined,
        placement,
      }),
    );
  };

  return (
    <button
      ref={triggerRef}
      type="button"
      className={`tilde-downloads-pill${placement === 'side' ? ' tilde-downloads-pill--side' : ''}${summary.activeCount > 0 ? ' is-active' : ''}${open ? ' is-open' : ''}`}
      title={triggerTitle}
      aria-label={triggerTitle}
      aria-expanded={open}
      aria-haspopup="dialog"
      onClick={handleToggle}
    >
      <span className="tilde-downloads-pill__ring" aria-hidden="true">
        {summary.activeCount > 0 ? (
          <svg
            className={`tilde-downloads-ring-svg${summary.indeterminate ? ' is-indeterminate' : ''}`}
            width="20"
            height="20"
            viewBox="0 0 20 20"
          >
            <circle
              className="tilde-downloads-ring-svg__track"
              cx="10"
              cy="10"
              r={ringRadius}
            />
            <circle
              className="tilde-downloads-ring-svg__fill"
              cx="10"
              cy="10"
              r={ringRadius}
              strokeDasharray={ringCircumference}
              strokeDashoffset={summary.indeterminate ? ringCircumference * 0.65 : ringOffset}
            />
          </svg>
        ) : null}
        <DownloadIcon size={14} className="tilde-downloads-pill__icon" />
        {summary.activeCount === 0 && summary.completedCount > 0 ? (
          <span className="tilde-downloads-pill__done-dot" />
        ) : null}
      </span>
      {placement === 'top' && summary.activeCount > 0 && !summary.indeterminate ? (
        <span className="tilde-downloads-pill__pct">{percentText}</span>
      ) : null}
    </button>
  );
}
