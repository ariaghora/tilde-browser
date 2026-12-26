import { useRef, useState } from 'react';
import type {
  DragEvent as ReactDragEvent,
  PointerEvent as ReactPointerEvent,
} from 'react';
import type {
  TabSummary,
  TildeShellBridge,
  WorkspaceSnapshot,
} from '../bridge-types';
import { invoke } from '../bridge';
import { clamp } from '../shared/format';
import {
  CommandIcon,
  PanelLeftCloseIcon,
  PanelTopIcon,
  PlusIcon,
  SettingsIcon,
} from '../shared/icons';
import { DownloadsControl } from './DownloadsControl';
import { ExtensionsControl } from './ExtensionsControl';
import { TabItem } from './TabItem';
import './tabbar-milestone.css';

export interface SideTabBarProps {
  state: WorkspaceSnapshot;
  bridge: TildeShellBridge;
  renamingTabId?: string | null;
  onClearRenamingTab?: () => void;
}

export function SideTabBar({
  state,
  bridge,
  renamingTabId,
  onClearRenamingTab,
}: SideTabBarProps) {
  const { sidebarRect } = state;
  const width = sidebarRect.width || state.sidebarWidth;
  const [resizing, setResizing] = useState(false);

  // Drag-and-drop reorder and cross-window detach state.
  const [draggingTabId, setDraggingTabId] = useState<string | null>(null);
  const [dropBeforeTabId, setDropBeforeTabId] = useState<string | null>(null);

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

  const clearDragState = (): void => {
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
      // Ignore synthetic drag environments without full dataTransfer support.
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

  const readDraggedTabId = (event: ReactDragEvent): string | null => {
    if (draggingTabId) {
      return draggingTabId;
    }
    try {
      return (
        event.dataTransfer.getData('text/tilde-tab-id') ||
        event.dataTransfer.getData('text/plain') ||
        null
      );
    } catch {
      return null;
    }
  };

  const readDraggedSourceWindowId = (event: ReactDragEvent): number | null => {
    try {
      const raw = event.dataTransfer.getData('text/tilde-window-id');
      if (!raw) return null;
      const parsed = Number.parseInt(raw, 10);
      return Number.isFinite(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };

  const handleListDragOver = (event: ReactDragEvent<HTMLDivElement>): void => {
    if (!isTildeTabDrag(event)) {
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
  };

  const handleTabDragOver = (
    targetTab: TabSummary,
    event: ReactDragEvent<HTMLDivElement>,
  ): void => {
    if (!isTildeTabDrag(event) || draggingTabId === targetTab.id) {
      return;
    }
    if (draggingTabId) {
      const draggedTab = state.tabs.find((candidate) => candidate.id === draggingTabId);
      if (draggedTab && Boolean(draggedTab.pinned) !== Boolean(targetTab.pinned)) {
        return;
      }
    }
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'move';
    if (dropBeforeTabId !== targetTab.id) {
      setDropBeforeTabId(targetTab.id);
    }
  };

  const handleTabDrop = (
    beforeTabId: string | undefined,
    event: ReactDragEvent,
  ): void => {
    if (!isTildeTabDrag(event)) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const tabId = readDraggedTabId(event);
    const sourceWindowId = readDraggedSourceWindowId(event);
    clearDragState();
    if (!tabId) {
      return;
    }
    if (
      sourceWindowId !== null &&
      typeof state.windowId === 'number' &&
      sourceWindowId !== state.windowId
    ) {
      invoke(bridge.acceptCrossWindowTabDrop?.(sourceWindowId, tabId, undefined, beforeTabId));
      return;
    }
    if (tabId === beforeTabId) {
      return;
    }
    invoke(bridge.moveTabToGroup?.(tabId, '', beforeTabId));
  };

  const handleTabDragEnd = (tabId: string, event: ReactDragEvent<HTMLDivElement>): void => {
    clearDragState();
    const droppedOutside = !event.dataTransfer || event.dataTransfer.dropEffect === 'none';
    invoke(
      bridge.endTabDrag?.(tabId, event.screenX, event.screenY, droppedOutside),
    );
  };

  const pinnedTabs = state.tabs.filter((tab) => Boolean(tab.pinned));
  const regularTabs = state.tabs.filter((tab) => !tab.pinned);

  const renderTabItem = (tab: TabSummary) => (
    <TabItem
      key={tab.id}
      tab={tab}
      variant="side"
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
      onDragOver={(_tabId, event) => handleTabDragOver(tab, event)}
      onDragLeave={(tabId) => {
        if (dropBeforeTabId === tabId) {
          setDropBeforeTabId(null);
        }
      }}
      onDrop={(tabId, event) => handleTabDrop(tabId, event)}
      onDragEnd={(event) => handleTabDragEnd(tab.id, event)}
    />
  );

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
          title="New Tab (⌘T)"
          aria-label="New Tab"
          onClick={() => invoke(bridge.createTab())}
        >
          <PlusIcon />
        </button>
      </div>

      <div
        className="side-tabs"
        role="tablist"
        aria-label="Window tabs"
        aria-orientation="vertical"
        onDragOver={handleListDragOver}
        onDragLeave={(event) => {
          if (event.currentTarget.contains(event.relatedTarget as Node | null)) {
            return;
          }
          setDropBeforeTabId(null);
        }}
        onDrop={(event) => handleTabDrop(undefined, event)}
      >
        {pinnedTabs.map(renderTabItem)}
        {pinnedTabs.length > 0 && regularTabs.length > 0 ? (
          <div className="side-tabs__divider" role="separator" aria-hidden="true" />
        ) : null}
        {regularTabs.map(renderTabItem)}
      </div>

      <div className="side-extensions-bar">
        <ExtensionsControl
          extensions={state.extensions}
          bridge={bridge}
          placement="side"
          managerOpen={Boolean(state.extensionsManager?.open)}
        />
      </div>

      <div className="side-footer">
        <div className="side-footer__spacer" />
        <DownloadsControl
          downloads={state.downloads}
          bridge={bridge}
          placement="side"
          topPopover={state.topPopover}
        />
        <button
          type="button"
          className="icon-button"
          title="Command Bar (⌘K)"
          aria-label="Open Command Bar"
          onClick={() => invoke(bridge.openCommandBar())}
        >
          <CommandIcon />
        </button>
        <button
          type="button"
          className={`icon-button settings-trigger-btn${state.settingsOpen ? ' is-active' : ''}`}
          title="Settings (⌘,)"
          aria-label="Settings"
          aria-pressed={Boolean(state.settingsOpen)}
          onClick={() => invoke(bridge.openSettings?.())}
        >
          <SettingsIcon size={14} />
        </button>
        <button
          type="button"
          className="icon-button"
          title="Move Tab Bar to Top (⌥⌘/)"
          aria-label="Move Tab Bar to Top"
          onClick={() => invoke(bridge.toggleTabBarOrientation())}
        >
          <PanelTopIcon />
        </button>
        <button
          type="button"
          className="icon-button"
          title="Hide Tab Bar (⌘/)"
          aria-label="Hide Tab Bar"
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
