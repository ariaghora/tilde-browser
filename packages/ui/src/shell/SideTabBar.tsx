import { useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import type { TabSummary, TildeShellBridge, WorkspaceSnapshot } from '../bridge-types';
import { invoke } from '../bridge';
import { clamp } from '../shared/format';
import {
  CircleUserIcon,
  CommandIcon,
  PanelLeftCloseIcon,
  PanelTopIcon,
  PlusIcon,
} from '../shared/icons';
import { TabItem } from './TabItem';

export interface SideTabBarProps {
  state: WorkspaceSnapshot;
  bridge: TildeShellBridge;
}

interface TabSection {
  key: string;
  label: string;
  tabs: TabSummary[];
}

function buildTabSections(tabs: TabSummary[]): TabSection[] {
  const preferredOrder = ['work', 'reading', 'media'];
  const grouped = new Map<string, { label: string; tabs: TabSummary[] }>();
  const ungrouped: TabSummary[] = [];

  for (const tab of tabs) {
    const rawGroup = tab.group.trim();
    if (!rawGroup) {
      ungrouped.push(tab);
      continue;
    }
    const key = rawGroup.toLowerCase();
    const existing = grouped.get(key);
    if (existing) {
      existing.tabs.push(tab);
    } else {
      grouped.set(key, { label: rawGroup.toUpperCase(), tabs: [tab] });
    }
  }

  const keys = [...grouped.keys()].sort((a, b) => {
    const orderA = preferredOrder.indexOf(a);
    const orderB = preferredOrder.indexOf(b);
    if (orderA !== -1 || orderB !== -1) {
      return (
        (orderA === -1 ? Number.MAX_SAFE_INTEGER : orderA) -
        (orderB === -1 ? Number.MAX_SAFE_INTEGER : orderB)
      );
    }
    return a.localeCompare(b);
  });

  const sections: TabSection[] = keys.map((key) => {
    const group = grouped.get(key);
    return {
      key,
      label: group ? group.label : key.toUpperCase(),
      tabs: group ? group.tabs : [],
    };
  });

  if (ungrouped.length > 0) {
    sections.push({ key: '__ungrouped', label: '', tabs: ungrouped });
  }

  return sections;
}

export function SideTabBar({ state, bridge }: SideTabBarProps) {
  const { sidebarRect } = state;
  const width = sidebarRect.width || state.sidebarWidth;
  const sections = buildTabSections(state.tabs);
  const [resizing, setResizing] = useState(false);
  const resizeRef = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
    latestWidth: number;
  } | null>(null);

  const handleResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    resizeRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: width,
      latestWidth: width,
    };
    setResizing(true);
  };

  const handleResizePointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = resizeRef.current;
    if (!drag || drag.pointerId !== event.pointerId) {
      return;
    }
    const next = clamp(Math.round(drag.startWidth + (event.clientX - drag.startX)), 180, 280);
    if (next !== drag.latestWidth) {
      drag.latestWidth = next;
      invoke(bridge.resizeSidebar(next));
    }
  };

  const finishResize = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (resizeRef.current?.pointerId === event.pointerId) {
      resizeRef.current = null;
      setResizing(false);
    }
  };

  return (
    <aside
      className="side-tab-bar"
      style={{
        left: sidebarRect.x,
        top: sidebarRect.y,
        width,
        height: sidebarRect.height,
      }}
    >
      <div className="side-top">
        <div className="side-top__clearance" aria-hidden="true" />
        <div className="side-top__spacer" />
        <button
          type="button"
          className="icon-button"
          title="New tab (⌘T)"
          aria-label="New tab"
          onClick={() => invoke(bridge.createTab())}
        >
          <PlusIcon />
        </button>
      </div>

      <div className="side-tabs">
        {sections.map((section) => (
          <section key={section.key} className="side-group">
            {section.label ? <div className="side-group__header">{section.label}</div> : null}
            <div
              className="side-group__tabs"
              role="tablist"
              aria-label={section.label ? `${section.label} tabs` : 'Tabs'}
            >
              {section.tabs.map((tab) => (
                <TabItem
                  key={tab.id}
                  tab={tab}
                  variant="side"
                  onSelect={(tabId) => invoke(bridge.selectTab(tabId))}
                  onClose={(tabId) => invoke(bridge.closeTab(tabId))}
                />
              ))}
            </div>
          </section>
        ))}
      </div>

      <div className="side-footer">
        <div className="side-footer__profile">
          <CircleUserIcon size={16} />
          <span className="side-footer__label">Personal</span>
          <span className="side-footer__sync" title="Synced" aria-label="Synced" />
        </div>
        <div className="side-footer__spacer" />
        <button
          type="button"
          className="icon-button"
          title="Command bar (⌘K)"
          aria-label="Open command bar"
          onClick={() => invoke(bridge.openCommandBar())}
        >
          <CommandIcon />
        </button>
        <button
          type="button"
          className="icon-button"
          title="Move tab bar to top (⌥⌘/)"
          aria-label="Move tab bar to top"
          onClick={() => invoke(bridge.toggleTabBarOrientation())}
        >
          <PanelTopIcon />
        </button>
        <button
          type="button"
          className="icon-button"
          title="Hide tab bar (⌘/)"
          aria-label="Hide tab bar"
          onClick={() => invoke(bridge.toggleTabBar())}
        >
          <PanelLeftCloseIcon />
        </button>
      </div>

      <div
        className={`sidebar-resize-handle${resizing ? ' is-dragging' : ''}`}
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize sidebar"
        aria-valuemin={180}
        aria-valuemax={280}
        aria-valuenow={Math.round(width)}
        onPointerDown={handleResizePointerDown}
        onPointerMove={handleResizePointerMove}
        onPointerUp={finishResize}
        onPointerCancel={finishResize}
        onLostPointerCapture={finishResize}
      />
    </aside>
  );
}
