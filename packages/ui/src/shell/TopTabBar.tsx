import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { DragEvent as ReactDragEvent, MouseEvent as ReactMouseEvent } from 'react';
import type { TildeShellBridge, WorkspaceSnapshot } from '../bridge-types';
import { invoke } from '../bridge';
import { MoreHorizontalIcon, PlusIcon, ProfileGlyph } from '../shared/icons';
import { DownloadsControl } from './DownloadsControl';
import { ExtensionsControl } from './ExtensionsControl';
import { TabItem } from './TabItem';
import './tabbar-milestone.css';

export interface TopTabBarProps {
  state: WorkspaceSnapshot;
  bridge: TildeShellBridge;
  renamingTabId?: string | null;
  onClearRenamingTab?: () => void;
}

export function TopTabBar({
  state,
  bridge,
  renamingTabId,
  onClearRenamingTab,
}: TopTabBarProps) {
  const { topBarRect } = state;
  const [draggingTabId, setDraggingTabId] = useState<string | null>(null);
  const [dropBeforeTabId, setDropBeforeTabId] = useState<string | null>(null);
  const tabsListRef = useRef<HTMLDivElement | null>(null);
  const [isOverflowing, setIsOverflowing] = useState(false);
  const activeTabId =
    state.activeTabId ?? state.tabs.find((tab) => tab.isActive)?.id ?? null;

  useLayoutEffect(() => {
    const el = tabsListRef.current;
    if (!el) return;
    const next = el.scrollWidth > el.clientWidth + 1;
    setIsOverflowing((prev) => (prev === next ? prev : next));
  }, [state.tabs, topBarRect.width, renamingTabId]);

  useEffect(() => {
    const el = tabsListRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const updateOverflow = (): void => {
      const next = el.scrollWidth > el.clientWidth + 1;
      setIsOverflowing((prev) => (prev === next ? prev : next));
    };
    const observer = new ResizeObserver(updateOverflow);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const el = tabsListRef.current;
    if (!el) return;
    const handleWheel = (event: WheelEvent): void => {
      if (el.scrollWidth <= el.clientWidth + 1) return;
      const absY = Math.abs(event.deltaY);
      const absX = Math.abs(event.deltaX);
      if (absY <= absX || event.deltaY === 0) {
        // Preserve native macOS horizontal trackpad scrolling and momentum.
        return;
      }
      let delta = event.deltaY;
      if (event.deltaMode === 1) {
        delta *= 16;
      } else if (event.deltaMode === 2) {
        delta *= el.clientWidth;
      }
      el.scrollLeft += delta;
      event.preventDefault();
    };
    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => {
      el.removeEventListener('wheel', handleWheel);
    };
  }, []);

  useLayoutEffect(() => {
    if (!activeTabId) return;
    const el = tabsListRef.current;
    if (!el) return;
    const activeEl = el.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    if (!activeEl) return;
    activeEl.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [activeTabId]);

  const clearDrag = (): void => {
    setDraggingTabId(null);
    setDropBeforeTabId(null);
  };

  const handleTabDragStart = (tabId: string, event: ReactDragEvent<HTMLDivElement>): void => {
    setDraggingTabId(tabId);
    event.dataTransfer.effectAllowed = 'move';
    try {
      event.dataTransfer.setData('text/tilde-tab-id', tabId);
      if (typeof state.windowId === 'number') {
        event.dataTransfer.setData('text/tilde-window-id', String(state.windowId));
      }
      event.dataTransfer.setData('text/plain', tabId);
    } catch {
      // ignore synthetic environments
    }
    invoke(bridge.startTabDrag?.(tabId));
  };

  const isTildeTabDrag = (event: ReactDragEvent): boolean => {
    if (draggingTabId) return true;
    try {
      return Array.from(event.dataTransfer.types).includes('text/tilde-tab-id');
    } catch {
      return false;
    }
  };

  const handleTabDrop = (beforeTabId: string | undefined, event: ReactDragEvent): void => {
    if (!isTildeTabDrag(event)) return;
    event.preventDefault();
    event.stopPropagation();
    let tabId = draggingTabId;
    let sourceWindowId: number | null = null;
    try {
      tabId = tabId || event.dataTransfer.getData('text/tilde-tab-id') || null;
      const rawWin = event.dataTransfer.getData('text/tilde-window-id');
      if (rawWin) {
        const parsed = Number.parseInt(rawWin, 10);
        if (Number.isFinite(parsed)) sourceWindowId = parsed;
      }
    } catch {
      // ignore
    }
    clearDrag();
    if (!tabId) return;

    if (
      sourceWindowId !== null &&
      typeof state.windowId === 'number' &&
      sourceWindowId !== state.windowId
    ) {
      invoke(bridge.acceptCrossWindowTabDrop?.(sourceWindowId, tabId, beforeTabId));
      return;
    }
    if (tabId === beforeTabId) return;
    invoke(bridge.reorderTab?.(tabId, beforeTabId));
  };

  const handleTabDragEnd = (tabId: string, event: ReactDragEvent<HTMLDivElement>): void => {
    clearDrag();
    const droppedOutside = !event.dataTransfer || event.dataTransfer.dropEffect === 'none';
    invoke(
      bridge.endTabDrag?.(
        tabId,
        event.screenX,
        event.screenY,
        droppedOutside,
      ),
    );
  };

  const profiles = state.profiles ?? [];
  const activeProfile =
    state.activeProfile ??
    profiles.find((entry) => entry.isDefault) ??
    profiles[0] ?? {
      id: 'default',
      name: 'Personal',
      icon: 'user' as const,
      isDefault: true,
      openWindowCount: 1,
      tabCount: state.tabs.length,
      lastUsedAt: 0,
    };
  const showProfileLabel = profiles.length > 1;
  const profileMenuOpen = state.topPopover?.kind === 'profile-switcher';

  const handleProfileClick = (event: ReactMouseEvent<HTMLButtonElement>): void => {
    event.stopPropagation();
    if (profileMenuOpen) {
      invoke(bridge.closeTopPopover?.());
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    invoke(
      bridge.openTopPopover?.({
        kind: 'profile-switcher',
        anchorRect: {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
        placement: 'top',
      }),
    );
  };

  const overflowMenuOpen = state.topPopover?.kind === 'tabbar-overflow-menu';

  const handleOverflowClick = (event: ReactMouseEvent<HTMLButtonElement>): void => {
    event.stopPropagation();
    if (overflowMenuOpen) {
      invoke(bridge.closeTopPopover?.());
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    invoke(
      bridge.openTopPopover?.({
        kind: 'tabbar-overflow-menu',
        anchorRect: {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
        placement: 'top',
      }),
    );
  };

  return (
    <header
      className="top-tab-bar"
      style={{
        left: topBarRect.x,
        top: topBarRect.y,
        width: topBarRect.width,
        height: topBarRect.height,
      }}
    >
      <div className="top-tab-bar__clearance" aria-hidden="true" />

      <div
        ref={tabsListRef}
        className={`top-tabs${isOverflowing ? ' is-overflowing' : ''}`}
        role="tablist"
        aria-label="Window tabs"
        onDragOver={(event) => {
          if (!isTildeTabDrag(event)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = 'move';
        }}
        onDrop={(event) => handleTabDrop(undefined, event)}
      >
        {state.tabs.map((tab) => (
          <TabItem
            key={tab.id}
            tab={tab}
            variant="top"
            bridge={bridge}
            isContextMenuOpen={
              state.topPopover?.kind === 'tab-context-menu' &&
              state.topPopover.tabId === tab.id
            }
            draggable
            isDragging={draggingTabId === tab.id}
            isDropBefore={dropBeforeTabId === tab.id}
            onSelect={(tabId) => invoke(bridge.selectTab(tabId))}
            onClose={(tabId) => invoke(bridge.closeTab(tabId))}
            onToggleMute={(tabId) => invoke(bridge.toggleTabMute?.(tabId))}
            onTogglePin={(tabId, pinned) => invoke(bridge.setTabPinned?.(tabId, pinned))}
            onDuplicate={(tabId) => invoke(bridge.duplicateTab?.(tabId))}
            onRename={(tabId, title) => invoke(bridge.renameTab?.(tabId, title))}
            isEditingExternal={renamingTabId === tab.id}
            onEditingEnd={() => {
              if (renamingTabId === tab.id) onClearRenamingTab?.();
            }}
            onDragStart={handleTabDragStart}
            onDragOver={(tabId, event) => {
              if (!isTildeTabDrag(event) || draggingTabId === tabId) return;
              event.preventDefault();
              event.stopPropagation();
              event.dataTransfer.dropEffect = 'move';
              if (dropBeforeTabId !== tabId) setDropBeforeTabId(tabId);
            }}
            onDragLeave={(tabId) => {
              if (dropBeforeTabId === tabId) setDropBeforeTabId(null);
            }}
            onDrop={(tabId, event) => handleTabDrop(tabId, event)}
            onDragEnd={(event) => handleTabDragEnd(tab.id, event)}
          />
        ))}
      </div>

      <div className="top-tab-bar__actions">
        <ExtensionsControl
          extensions={state.extensions}
          bridge={bridge}
          placement="top"
          managerOpen={Boolean(state.extensionsManager?.open)}
        />
        <DownloadsControl
          downloads={state.downloads}
          bridge={bridge}
          placement="top"
          topPopover={state.topPopover}
        />
        <button
          type="button"
          className="icon-button"
          title="New Tab (⌘T)"
          aria-label="New Tab"
          onClick={() => invoke(bridge.createTab())}
        >
          <PlusIcon />
        </button>
        <button
          type="button"
          className={`profile-trigger-btn profile-trigger-btn--top${showProfileLabel ? '' : ' is-compact'}${profileMenuOpen ? ' is-active' : ''}`}
          title={`Switch Profile (${activeProfile.name})`}
          aria-label={`Profile: ${activeProfile.name}`}
          aria-haspopup="menu"
          aria-expanded={profileMenuOpen}
          onClick={handleProfileClick}
        >
          <span className="profile-trigger-btn__icon" aria-hidden="true">
            <ProfileGlyph icon={activeProfile.icon} size={14} />
          </span>
          {showProfileLabel ? (
            <span className="profile-trigger-btn__label">{activeProfile.name}</span>
          ) : null}
        </button>
        <button
          type="button"
          className={`icon-button${overflowMenuOpen ? ' is-active' : ''}`}
          title="More Options"
          aria-label="More Options"
          aria-haspopup="menu"
          aria-expanded={overflowMenuOpen}
          onClick={handleOverflowClick}
        >
          <MoreHorizontalIcon />
        </button>
      </div>
    </header>
  );
}
