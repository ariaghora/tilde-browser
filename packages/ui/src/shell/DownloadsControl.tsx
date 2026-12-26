import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import type {
  DownloadItemSnapshot,
  TildeShellBridge,
  TopPopoverState,
} from '../bridge-types';
import { hasInjectedShellBridge, invoke } from '../bridge';
import { formatBytes } from '../shared/format';
import {
  ArrowUpRightIcon,
  CheckIcon,
  DownloadIcon,
  FolderIcon,
  PauseIcon,
  PlayIcon,
  XIcon,
} from '../shared/icons';
import { LiquidGlassLensFilter, trackGlassPointer, useLiquidGlassLens } from './LiquidGlass';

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

function describeDownload(item: DownloadItemSnapshot): string {
  if (item.state === 'in_progress') {
    const received = formatBytes(item.receivedBytes);
    const total = item.totalBytes > 0 ? ` / ${formatBytes(item.totalBytes)}` : '';
    const speed =
      item.speedBytesPerSec && item.speedBytesPerSec > 0
        ? ` · ${formatBytes(item.speedBytesPerSec)}/s`
        : '';
    return `${received}${total}${speed}`;
  }
  if (item.state === 'paused') {
    const total = item.totalBytes > 0 ? ` / ${formatBytes(item.totalBytes)}` : '';
    return `Paused · ${formatBytes(item.receivedBytes)}${total}`;
  }
  if (item.state === 'completed') {
    const size = item.totalBytes > 0 ? item.totalBytes : item.receivedBytes;
    return size > 0 ? `Completed · ${formatBytes(size)}` : 'Completed';
  }
  if (item.state === 'cancelled') {
    return 'Cancelled';
  }
  return 'Interrupted';
}

export function DownloadsControl({
  downloads,
  bridge,
  placement,
  topPopover,
  mockMode,
}: DownloadsControlProps) {
  const items = downloads ?? [];
  const isMockMode = mockMode ?? !hasInjectedShellBridge();
  const useNativeTopLayer = !isMockMode && typeof bridge.openTopPopover === 'function';
  const [localOpen, setLocalOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverNodeRef = useRef<HTMLDivElement | null>(null);
  const [lensRef, lens] = useLiquidGlassLens();
  const [popoverStyle, setPopoverStyle] = useState<CSSProperties | null>(null);

  const topLayerOpen = useNativeTopLayer && topPopover?.kind === 'downloads';
  const open = useNativeTopLayer ? topLayerOpen : localOpen;

  useEffect(() => {
    if (items.length > 0) {
      return;
    }
    if (useNativeTopLayer && topLayerOpen) {
      invoke(bridge.closeTopPopover?.());
    } else if (!useNativeTopLayer && localOpen) {
      setLocalOpen(false);
    }
  }, [items.length, useNativeTopLayer, topLayerOpen, localOpen, bridge]);

  useLayoutEffect(() => {
    if (useNativeTopLayer || !localOpen) {
      setPopoverStyle(null);
      return;
    }
    const updatePosition = (): void => {
      const trigger = triggerRef.current;
      if (!trigger) {
        return;
      }
      const rect = trigger.getBoundingClientRect();
      const viewportWidth = window.innerWidth || 1200;
      const viewportHeight = window.innerHeight || 800;
      const width = Math.min(340, viewportWidth - 16);

      if (placement === 'top') {
        const left = Math.max(8, Math.min(rect.right - width, viewportWidth - width - 8));
        const top = rect.bottom + 8;
        setPopoverStyle({
          position: 'fixed',
          left: Math.round(left),
          top: Math.round(top),
          width: Math.round(width),
          maxHeight: Math.round(Math.max(180, Math.min(400, viewportHeight - top - 16))),
        });
      } else {
        const left = Math.max(8, Math.min(rect.left, viewportWidth - width - 8));
        const bottom = Math.max(8, viewportHeight - rect.top + 8);
        setPopoverStyle({
          position: 'fixed',
          left: Math.round(left),
          bottom: Math.round(bottom),
          width: Math.round(width),
          maxHeight: Math.round(Math.max(180, Math.min(400, viewportHeight - bottom - 16))),
        });
      }
    };

    updatePosition();
    window.addEventListener('resize', updatePosition);
    return () => {
      window.removeEventListener('resize', updatePosition);
    };
  }, [useNativeTopLayer, localOpen, placement]);

  useEffect(() => {
    if (useNativeTopLayer || !localOpen) {
      return;
    }
    const handlePointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      if (!target) {
        return;
      }
      if (triggerRef.current?.contains(target) || popoverNodeRef.current?.contains(target)) {
        return;
      }
      setLocalOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setLocalOpen(false);
      }
    };
    window.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [useNativeTopLayer, localOpen]);

  // Appear only when active or recent downloads exist.
  if (items.length === 0) {
    return null;
  }

  const summary = computeAggregateProgress(items);
  const hasClearable = items.some(
    (item) =>
      item.state === 'completed' ||
      item.state === 'cancelled' ||
      item.state === 'interrupted',
  );

  const ringRadius = 7.5;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const ringOffset = ringCircumference * (1 - summary.ratio);
  const percentText = `${Math.round(summary.ratio * 100)}%`;

  const triggerTitle =
    summary.activeCount > 0
      ? `Downloads (${summary.activeCount} active · ${percentText})`
      : `Downloads (${items.length} recent)`;

  const setPopoverNode = (node: HTMLDivElement | null): void => {
    popoverNodeRef.current = node;
    lensRef(node);
  };

  const handleToggle = (): void => {
    if (useNativeTopLayer) {
      if (topLayerOpen) {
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
      return;
    }
    setLocalOpen((prev) => !prev);
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`downloads-pill${placement === 'side' ? ' downloads-pill--side' : ''}${summary.activeCount > 0 ? ' is-active' : ''}${open ? ' is-open' : ''}`}
        title={triggerTitle}
        aria-label={triggerTitle}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={handleToggle}
      >
        <span className="downloads-pill__ring" aria-hidden="true">
          {summary.activeCount > 0 ? (
            <svg
              className={`downloads-ring-svg${summary.indeterminate ? ' is-indeterminate' : ''}`}
              width="20"
              height="20"
              viewBox="0 0 20 20"
            >
              <circle
                className="downloads-ring-svg__track"
                cx="10"
                cy="10"
                r={ringRadius}
              />
              <circle
                className="downloads-ring-svg__fill"
                cx="10"
                cy="10"
                r={ringRadius}
                strokeDasharray={ringCircumference}
                strokeDashoffset={summary.indeterminate ? ringCircumference * 0.65 : ringOffset}
              />
            </svg>
          ) : null}
          <DownloadIcon size={13} className="downloads-pill__icon" />
          {summary.activeCount === 0 && summary.completedCount > 0 ? (
            <span className="downloads-pill__done-dot" />
          ) : null}
        </span>
        {placement === 'top' && summary.activeCount > 0 && !summary.indeterminate ? (
          <span className="downloads-pill__pct">{percentText}</span>
        ) : null}
      </button>

      {!useNativeTopLayer && localOpen && popoverStyle && typeof document !== 'undefined'
        ? createPortal(
            <div
              ref={setPopoverNode}
              className={`downloads-popover${lens ? ' has-lens' : ''}`}
              style={{
                ...popoverStyle,
                ...(lens ? ({ '--lens': `url(#${lens.filterId})` } as CSSProperties) : undefined),
              }}
              role="dialog"
              aria-label="Downloads"
              onPointerMove={trackGlassPointer}
            >
              {lens ? <LiquidGlassLensFilter lens={lens} /> : null}
              <div className="downloads-popover__header">
                <div className="downloads-popover__title-group">
                  <span className="downloads-popover__title">Downloads</span>
                  <span className="downloads-popover__subtitle">
                    {summary.activeCount > 0
                      ? `${summary.activeCount} downloading`
                      : `${items.length} recent`}
                  </span>
                </div>
                <button
                  type="button"
                  className="downloads-popover__clear"
                  disabled={!hasClearable}
                  onClick={() => invoke(bridge.clearCompletedDownloads?.())}
                >
                  Clear
                </button>
              </div>

              <div className="downloads-popover__list">
                {items.map((item) => {
                  const pct =
                    item.totalBytes > 0
                      ? Math.max(0, Math.min(100, (item.receivedBytes / item.totalBytes) * 100))
                      : 0;
                  const showBar = item.state === 'in_progress' || item.state === 'paused';
                  return (
                    <div
                      key={item.id}
                      className={`download-row download-row--${item.state}`}
                    >
                      <div className="download-row__main">
                        <div className="download-row__top">
                          <span className="download-row__name" title={item.filename}>
                            {item.filename}
                          </span>
                          <div className="download-row__actions">
                            {item.state === 'in_progress' ? (
                              <>
                                <button
                                  type="button"
                                  className="download-row__btn"
                                  title="Pause download"
                                  aria-label={`Pause ${item.filename}`}
                                  onClick={() => invoke(bridge.pauseDownload?.(item.id))}
                                >
                                  <PauseIcon size={12} />
                                </button>
                                <button
                                  type="button"
                                  className="download-row__btn download-row__btn--danger"
                                  title="Cancel download"
                                  aria-label={`Cancel ${item.filename}`}
                                  onClick={() => invoke(bridge.cancelDownload?.(item.id))}
                                >
                                  <XIcon size={12} />
                                </button>
                              </>
                            ) : null}

                            {item.state === 'paused' ? (
                              <>
                                <button
                                  type="button"
                                  className="download-row__btn"
                                  title="Resume download"
                                  aria-label={`Resume ${item.filename}`}
                                  onClick={() => invoke(bridge.resumeDownload?.(item.id))}
                                >
                                  <PlayIcon size={12} />
                                </button>
                                <button
                                  type="button"
                                  className="download-row__btn download-row__btn--danger"
                                  title="Cancel download"
                                  aria-label={`Cancel ${item.filename}`}
                                  onClick={() => invoke(bridge.cancelDownload?.(item.id))}
                                >
                                  <XIcon size={12} />
                                </button>
                              </>
                            ) : null}

                            {item.state === 'completed' ? (
                              <>
                                <button
                                  type="button"
                                  className="download-row__btn"
                                  title="Open file"
                                  aria-label={`Open ${item.filename}`}
                                  onClick={() => invoke(bridge.openDownload?.(item.id))}
                                >
                                  <ArrowUpRightIcon size={13} />
                                </button>
                                <button
                                  type="button"
                                  className="download-row__btn"
                                  title="Reveal in Finder"
                                  aria-label={`Reveal ${item.filename} in Finder`}
                                  onClick={() => invoke(bridge.revealDownload?.(item.id))}
                                >
                                  <FolderIcon size={13} />
                                </button>
                              </>
                            ) : null}

                            {item.state === 'cancelled' || item.state === 'interrupted' ? (
                              <button
                                type="button"
                                className="download-row__btn"
                                title="Remove from list"
                                aria-label={`Remove ${item.filename}`}
                                onClick={() => invoke(bridge.removeDownload?.(item.id))}
                              >
                                <XIcon size={12} />
                              </button>
                            ) : null}
                          </div>
                        </div>

                        <div className="download-row__meta">
                          {item.state === 'completed' ? (
                            <CheckIcon size={11} className="download-row__check" />
                          ) : null}
                          <span>{describeDownload(item)}</span>
                        </div>

                        {showBar ? (
                          <div
                            className={`download-row__progress${item.totalBytes <= 0 ? ' is-indeterminate' : ''}`}
                            role="progressbar"
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={item.totalBytes > 0 ? Math.round(pct) : undefined}
                          >
                            <div
                              className="download-row__progress-fill"
                              style={item.totalBytes > 0 ? { width: `${pct}%` } : undefined}
                            />
                          </div>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
