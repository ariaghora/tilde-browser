import type { TabSummary } from '../bridge-types';
import { Favicon } from '../shared/Favicon';
import { Columns2Icon, XIcon } from '../shared/icons';

export interface TabItemProps {
  tab: TabSummary;
  variant: 'top' | 'side';
  onSelect: (tabId: string) => void;
  onClose: (tabId: string) => void;
}

export function TabItem({ tab, variant, onSelect, onClose }: TabItemProps) {
  const isTiled = tab.paneCount > 1;
  const title = tab.title.trim() || 'Untitled';

  return (
    <div
      role="tab"
      aria-selected={tab.isActive}
      tabIndex={0}
      className={`tab-pill${variant === 'side' ? ' tab-pill--side' : ''}${tab.isActive ? ' is-active' : ''}`}
      title={title}
      onClick={() => onSelect(tab.id)}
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
      {tab.isAudible ? (
        <span className="audio-dot" role="img" aria-label="Audio playing" title="Audio playing" />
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
