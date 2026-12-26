import { useEffect, useRef, useState } from 'react';
import type {
  DragEvent as ReactDragEvent,
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
} from 'react';
import type {
  TabGroupSummary,
  TabSummary,
  TildeShellBridge,
  WorkspaceSnapshot,
} from '../bridge-types';
import { invoke } from '../bridge';
import { clamp } from '../shared/format';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CircleUserIcon,
  CommandIcon,
  FolderPlusIcon,
  MoreHorizontalIcon,
  PanelLeftCloseIcon,
  PanelTopIcon,
  PencilIcon,
  PlusIcon,
  SettingsIcon,
  Trash2Icon,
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

interface TabSection {
  key: string;
  name: string;
  label: string;
  collapsed: boolean;
  tabs: TabSummary[];
}

function buildTabSections(
  tabs: TabSummary[],
  tabGroups: TabGroupSummary[] | undefined,
  localCollapsed: Record<string, boolean>,
): TabSection[] {
  const preferredOrder = ['work', 'reading', 'media'];
  const groupOrder: string[] = [];
  const grouped = new Map<
    string,
    { name: string; collapsed: boolean; tabs: TabSummary[] }
  >();
  const ungrouped: TabSummary[] = [];

  for (const group of tabGroups ?? []) {
    const rawName = group.name.trim();
    if (!rawName) {
      continue;
    }
    const key = rawName.toLowerCase();
    if (!grouped.has(key)) {
      groupOrder.push(key);
      grouped.set(key, {
        name: rawName,
        collapsed: group.collapsed ?? Boolean(localCollapsed[key]),
        tabs: [],
      });
    }
  }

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
      groupOrder.push(key);
      grouped.set(key, {
        name: rawGroup,
        collapsed: Boolean(localCollapsed[key]),
        tabs: [tab],
      });
    }
  }

  const keys =
    tabGroups && tabGroups.length > 0
      ? groupOrder
      : [...grouped.keys()].sort((a, b) => {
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
    const name = group ? group.name : key;
    return {
      key,
      name,
      label: name.toUpperCase(),
      collapsed: group ? group.collapsed : false,
      tabs: group ? group.tabs : [],
    };
  });

  if (ungrouped.length > 0) {
    sections.push({
      key: '__ungrouped',
      name: '',
      label: '',
      collapsed: false,
      tabs: ungrouped,
    });
  }

  return sections;
}

export function SideTabBar({
  state,
  bridge,
  renamingTabId,
  onClearRenamingTab,
}: SideTabBarProps) {
  const { sidebarRect } = state;
  const width = sidebarRect.width || state.sidebarWidth;
  const [localCollapsed, setLocalCollapsed] = useState<Record<string, boolean>>({});
  const sections = buildTabSections(state.tabs, state.tabGroups, localCollapsed);
  const [resizing, setResizing] = useState(false);

  // Inline group creation, renaming, and context menu state.
  const [addingGroup, setAddingGroup] = useState(false);
  const [newGroupName, setNewGroupName] = useState('');
  const [renamingGroupKey, setRenamingGroupKey] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [openMenuKey, setOpenMenuKey] = useState<string | null>(null);

  // Drag-and-drop reorder / cross-group move state.
  const [draggingTabId, setDraggingTabId] = useState<string | null>(null);
  const [dropTargetGroupKey, setDropTargetGroupKey] = useState<string | null>(null);
  const [dropBeforeTabId, setDropBeforeTabId] = useState<string | null>(null);

  const addInputRef = useRef<HTMLInputElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const resizeRef = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
    latestWidth: number;
  } | null>(null);

  useEffect(() => {
    if (addingGroup) {
      addInputRef.current?.focus();
    }
  }, [addingGroup]);

  useEffect(() => {
    if (renamingGroupKey) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [renamingGroupKey]);

  useEffect(() => {
    if (!openMenuKey) {
      return;
    }
    const handlePointerDown = (event: PointerEvent): void => {
      if (menuRef.current?.contains(event.target as Node)) {
        return;
      }
      setOpenMenuKey(null);
    };
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        setOpenMenuKey(null);
      }
    };
    window.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [openMenuKey]);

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

  const commitNewGroup = (): void => {
    const trimmed = newGroupName.trim();
    if (trimmed) {
      invoke(bridge.createTabGroup?.(trimmed));
    }
    setNewGroupName('');
    setAddingGroup(false);
  };

  const cancelNewGroup = (): void => {
    setNewGroupName('');
    setAddingGroup(false);
  };

  const handleAddKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter') {
      event.preventDefault();
      commitNewGroup();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      cancelNewGroup();
    }
  };

  const startRename = (section: TabSection): void => {
    setOpenMenuKey(null);
    setRenamingGroupKey(section.key);
    setRenameDraft(section.name);
  };

  const commitRename = (section: TabSection): void => {
    const trimmed = renameDraft.trim();
    if (trimmed && trimmed !== section.name) {
      invoke(bridge.renameTabGroup?.(section.name, trimmed));
    }
    setRenamingGroupKey(null);
    setRenameDraft('');
  };

  const cancelRename = (): void => {
    setRenamingGroupKey(null);
    setRenameDraft('');
  };

  const toggleGroupCollapse = (section: TabSection): void => {
    const nextCollapsed = !section.collapsed;
    setLocalCollapsed((prev) => ({ ...prev, [section.key]: nextCollapsed }));
    invoke(bridge.toggleTabGroupCollapsed?.(section.name, nextCollapsed));
  };

  const clearDragState = (): void => {
    setDraggingTabId(null);
    setDropTargetGroupKey(null);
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

  const handleGroupDragOver = (sectionKey: string, event: ReactDragEvent): void => {
    if (!isTildeTabDrag(event)) {
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    if (dropTargetGroupKey !== sectionKey) {
      setDropTargetGroupKey(sectionKey);
    }
  };

  const handleTabDragOver = (
    sectionKey: string,
    tabId: string,
    event: ReactDragEvent<HTMLDivElement>,
  ): void => {
    if (!isTildeTabDrag(event) || draggingTabId === tabId) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'move';
    setDropTargetGroupKey(sectionKey);
    setDropBeforeTabId(tabId);
  };

  const handleDropIntoGroup = (
    targetGroupName: string,
    beforeTabId: string | undefined,
    event: ReactDragEvent,
  ): void => {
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
      invoke(bridge.acceptCrossWindowTabDrop?.(sourceWindowId, tabId, targetGroupName, beforeTabId));
      return;
    }
    if (tabId === beforeTabId) {
      return;
    }
    invoke(bridge.moveTabToGroup?.(tabId, targetGroupName, beforeTabId));
  };

  const handleTabDragEnd = (tabId: string, event: ReactDragEvent<HTMLDivElement>): void => {
    clearDragState();
    const droppedOutside = !event.dataTransfer || event.dataTransfer.dropEffect === 'none';
    invoke(
      bridge.endTabDrag?.(tabId, event.screenX, event.screenY, droppedOutside),
    );
  };

  const hasUngroupedSection = sections.some((section) => section.key === '__ungrouped');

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
          className={`icon-button${addingGroup ? ' is-active' : ''}`}
          title="New tab group"
          aria-label="New tab group"
          onClick={() => setAddingGroup((prev) => !prev)}
        >
          <FolderPlusIcon />
        </button>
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
        {addingGroup ? (
          <div className="side-group-new">
            <input
              ref={addInputRef}
              type="text"
              className="side-group-input"
              placeholder="Group name…"
              aria-label="New group name"
              value={newGroupName}
              onChange={(event) => setNewGroupName(event.target.value)}
              onKeyDown={handleAddKeyDown}
              onBlur={commitNewGroup}
            />
          </div>
        ) : null}

        {sections.map((section) => {
          const isNamed = Boolean(section.name);
          const isRenaming = renamingGroupKey === section.key;
          const isDropTarget = dropTargetGroupKey === section.key && !dropBeforeTabId;
          const isMenuOpen = openMenuKey === section.key;

          return (
            <section
              key={section.key}
              className={`side-group${section.collapsed ? ' is-collapsed' : ''}${isDropTarget ? ' is-drop-target' : ''}`}
              onDragOver={(event) => handleGroupDragOver(section.key, event)}
              onDragLeave={(event) => {
                if (
                  event.currentTarget.contains(event.relatedTarget as Node | null)
                ) {
                  return;
                }
                if (dropTargetGroupKey === section.key) {
                  setDropTargetGroupKey(null);
                  setDropBeforeTabId(null);
                }
              }}
              onDrop={(event) => handleDropIntoGroup(section.name, undefined, event)}
            >
              {isNamed ? (
                <div className="side-group__header">
                  <button
                    type="button"
                    className="side-group__collapse"
                    aria-label={
                      section.collapsed
                        ? `Expand ${section.name} group`
                        : `Collapse ${section.name} group`
                    }
                    aria-expanded={!section.collapsed}
                    onClick={() => toggleGroupCollapse(section)}
                  >
                    {section.collapsed ? (
                      <ChevronRightIcon size={12} />
                    ) : (
                      <ChevronDownIcon size={12} />
                    )}
                  </button>

                  {isRenaming ? (
                    <input
                      ref={renameInputRef}
                      type="text"
                      className="side-group__rename-input"
                      aria-label={`Rename ${section.name} group`}
                      value={renameDraft}
                      onChange={(event) => setRenameDraft(event.target.value)}
                      onBlur={() => commitRename(section)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault();
                          commitRename(section);
                        } else if (event.key === 'Escape') {
                          event.preventDefault();
                          cancelRename();
                        }
                      }}
                    />
                  ) : (
                    <span
                      className="side-group__label"
                      title="Double-click to rename group"
                      onDoubleClick={() => startRename(section)}
                    >
                      {section.label}
                    </span>
                  )}

                  {section.collapsed && section.tabs.length > 0 ? (
                    <span className="side-group__count">{section.tabs.length}</span>
                  ) : null}

                  <div className="side-group__actions">
                    <button
                      type="button"
                      className="side-group__action"
                      title={`New tab in ${section.name}`}
                      aria-label={`New tab in ${section.name}`}
                      onClick={() => invoke(bridge.createTab({ group: section.name }))}
                    >
                      <PlusIcon size={12} />
                    </button>
                    <button
                      type="button"
                      className="side-group__action"
                      title={`${section.name} group actions`}
                      aria-label={`${section.name} group actions`}
                      aria-expanded={isMenuOpen}
                      aria-haspopup="menu"
                      onClick={(event) => {
                        event.stopPropagation();
                        setOpenMenuKey(isMenuOpen ? null : section.key);
                      }}
                    >
                      <MoreHorizontalIcon size={12} />
                    </button>
                  </div>

                  {isMenuOpen ? (
                    <div
                      ref={menuRef}
                      className="side-group__menu"
                      role="menu"
                      aria-label={`${section.name} group menu`}
                    >
                      <button
                        type="button"
                        role="menuitem"
                        className="side-group__menu-item"
                        onClick={() => startRename(section)}
                      >
                        <PencilIcon size={12} />
                        <span>Rename group</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="side-group__menu-item"
                        onClick={() => {
                          setOpenMenuKey(null);
                          invoke(bridge.createTab({ group: section.name }));
                        }}
                      >
                        <PlusIcon size={12} />
                        <span>New tab in group</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="side-group__menu-item"
                        onClick={() => {
                          setOpenMenuKey(null);
                          toggleGroupCollapse(section);
                        }}
                      >
                        {section.collapsed ? (
                          <ChevronDownIcon size={12} />
                        ) : (
                          <ChevronRightIcon size={12} />
                        )}
                        <span>{section.collapsed ? 'Expand group' : 'Collapse group'}</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="side-group__menu-item side-group__menu-item--danger"
                        onClick={() => {
                          setOpenMenuKey(null);
                          invoke(bridge.deleteTabGroup?.(section.name));
                        }}
                      >
                        <Trash2Icon size={12} />
                        <span>Delete group</span>
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {!section.collapsed ? (
                <div
                  className="side-group__tabs"
                  role="tablist"
                  aria-label={section.label ? `${section.label} tabs` : 'Tabs'}
                >
                  {section.tabs.length > 0 ? (
                    section.tabs.map((tab) => (
                      <TabItem
                        key={tab.id}
                        tab={tab}
                        variant="side"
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
                        onDragOver={(tabId, event) =>
                          handleTabDragOver(section.key, tabId, event)
                        }
                        onDragLeave={(tabId) => {
                          if (dropBeforeTabId === tabId) {
                            setDropBeforeTabId(null);
                          }
                        }}
                        onDrop={(tabId, event) =>
                          handleDropIntoGroup(section.name, tabId, event)
                        }
                        onDragEnd={(event) => handleTabDragEnd(tab.id, event)}
                      />
                    ))
                  ) : (
                    <div className="side-group__empty">Drop tabs here</div>
                  )}
                </div>
              ) : null}
            </section>
          );
        })}

        {draggingTabId && !hasUngroupedSection ? (
          <div
            className={`side-group__ungroup-drop${dropTargetGroupKey === '__ungrouped' ? ' is-active' : ''}`}
            onDragOver={(event) => handleGroupDragOver('__ungrouped', event)}
            onDrop={(event) => handleDropIntoGroup('', undefined, event)}
          >
            Drop to ungroup
          </div>
        ) : null}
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
        <div className="side-footer__profile">
          <CircleUserIcon size={16} />
          <span className="side-footer__label">Personal</span>
          <span className="side-footer__sync" title="Synced" aria-label="Synced" />
        </div>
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
          title="Command bar (⌘K)"
          aria-label="Open command bar"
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
