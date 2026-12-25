import type { CSSProperties, DragEvent as ReactDragEvent } from 'react';
import type { TabSummary } from '../bridge-types';
import { Favicon } from '../shared/Favicon';
import { Columns2Icon, Volume2Icon, VolumeXIcon, XIcon } from '../shared/icons';
import { LiquidGlassLensFilter, trackGlassPointer, useLiquidGlassLens } from './LiquidGlass';

export interface TabItemProps {
  tab: TabSummary;
  variant: 'top' | 'side';
  onSelect: (tabId: string) => void;
  onClose: (tabId: string) => void;
  onToggleMute?: (tabId: string) => void;
  draggable?: boolean;
  isDragging?: boolean;
  isDropBefore?: boolean;
  onDragStart?: (tabId: string, event: ReactDragEvent<HTMLDivElement>) => void;
  onDragOver?: (tabId: string, event: ReactDragEvent<HTMLDivElement>) => void;
  onDragLeave?: (tabId: string, event: ReactDragEvent<HTMLDivElement>) => void;
  onDrop?: (tabId: string, event: ReactDragEvent<HTMLDivElement>) => void;
  onDragEnd?: (event: ReactDragEvent<HTMLDivElement>) => void;
}

export function TabItem({
  tab,
  variant,
  onSelect,
  onClose,
  onToggleMute,
  draggable,
  isDragging,
  isDropBefore,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDrop,
  onDragEnd,
}: TabItemProps) {
  const isTiled = tab.paneCount > 1;
  const title = tab.title.trim() || 'Untitled';
  const showAudioBadge = tab.isAudible || Boolean(tab.isMuted);
  const [lensRef, lens] = useLiquidGlassLens();

  return (
    <div
      ref={lensRef}
      role="tab"
      aria-selected={tab.isActive}
      tabIndex={0}
      draggable={draggable}
      className={`tab-pill${variant === 'side' ? ' tab-pill--side' : ''}${tab.isActive ? ' is-active' : ''}${lens ? ' has-lens' : ''}${isDragging ? ' is-dragging' : ''}${isDropBefore ? ' is-drop-before' : ''}`}
      style={lens ? ({ '--lens': `url(#${lens.filterId})` } as CSSProperties) : undefined}
      title={title}
      onClick={() => onSelect(tab.id)}
      onPointerMove={trackGlassPointer}
      onDragStart={onDragStart ? (event) => onDragStart(tab.id, event) : undefined}
      onDragOver={onDragOver ? (event) => onDragOver(tab.id, event) : undefined}
      onDragLeave={onDragLeave ? (event) => onDragLeave(tab.id, event) : undefined}
      onDrop={onDrop ? (event) => onDrop(tab.id, event) : undefined}
      onDragEnd={onDragEnd}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onSelect(tab.id);
        }
      }}
      onAuxClick={(event) => {
        if (event.button === 1) {
          event.preventDefault();
          onClose(tab.id);
        }
      }}
    >
      {lens ? <LiquidGlassLensFilter lens={lens} /> : null}
      <span className="tab-pill__glint" aria-hidden="true" />
      <span className="tab-pill__icon">
        {isTiled ? (
          <Columns2Icon size={16} />
        ) : (
          <Favicon faviconUrl={tab.faviconUrl} title={title} size={16} />
        )}
      </span>
      <span className="tab-pill__title">{title}</span>
      {tab.paneCount > 1 ? (
        <span className="pane-count" aria-label={`${tab.paneCount} panes`}>
          {tab.paneCount}
        </span>
      ) : null}
      {showAudioBadge ? (
        <button
          type="button"
          className={`tab-audio-btn${tab.isMuted ? ' is-muted' : ''}`}
          aria-label={tab.isMuted ? `Unmute ${title}` : `Mute ${title}`}
          title={tab.isMuted ? 'Unmute tab' : 'Mute tab'}
          aria-pressed={Boolean(tab.isMuted)}
          onClick={(event) => {
            event.stopPropagation();
            onToggleMute?.(tab.id);
          }}
          onKeyDown={(event) => {
            event.stopPropagation();
          }}
        >
          {tab.isMuted ? <VolumeXIcon size={12} /> : <Volume2Icon size={12} />}
        </button>
      ) : null}
      <button
        type="button"
        className="tab-close"
        aria-label={`Close ${title}`}
        title="Close tab"
        onClick={(event) => {
          event.stopPropagation();
          onClose(tab.id);
        }}
        onKeyDown={(event) => {
          event.stopPropagation();
        }}
      >
        <XIcon size={12} />
      </button>
    </div>
  );
}
