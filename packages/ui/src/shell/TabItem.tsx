import { useEffect, useRef, useState } from 'react';
import type {
  CSSProperties,
  DragEvent as ReactDragEvent,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
} from 'react';
import { createPortal } from 'react-dom';
import type { TabSummary } from '../bridge-types';
import { Favicon } from '../shared/Favicon';
import {
  Columns2Icon,
  CopyIcon,
  MoonIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  RefreshCwIcon,
  Volume2Icon,
  VolumeXIcon,
  XIcon,
} from '../shared/icons';
import { LiquidGlassLensFilter, trackGlassPointer, useLiquidGlassLens } from './LiquidGlass';
import './tabbar-milestone.css';

export interface TabItemProps {
  tab: TabSummary;
  variant: 'top' | 'side';
  onSelect: (tabId: string) => void;
  onClose: (tabId: string) => void;
  onToggleMute?: (tabId: string) => void;
  onTogglePin?: (tabId: string, pinned: boolean) => void;
  onDuplicate?: (tabId: string) => void;
  onRename?: (tabId: string, title: string) => void;
  /** When true, opens inline rename mode immediately (triggered from menu or Command Bar). */
  isEditingExternal?: boolean;
  onEditingEnd?: () => void;
  draggable?: boolean;
  isDragging?: boolean;
  isDropBefore?: boolean;
  onDragStart?: (tabId: string, event: ReactDragEvent<HTMLDivElement>) => void;
  onDragOver?: (tabId: string, event: ReactDragEvent<HTMLDivElement>) => void;
  onDragLeave?: (tabId: string, event: ReactDragEvent<HTMLDivElement>) => void;
  onDrop?: (tabId: string, event: ReactDragEvent<HTMLDivElement>) => void;
  onDragEnd?: (event: ReactDragEvent<HTMLDivElement>) => void;
}

interface TabMenuPosition {
  left: number;
  top: number;
}

export function TabItem({
  tab,
  variant,
  onSelect,
  onClose,
  onToggleMute,
  onTogglePin,
  onDuplicate,
  onRename,
  isEditingExternal,
  onEditingEnd,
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
  const isPinned = Boolean(tab.pinned);
  const sleepingCount = Math.max(0, tab.sleepingPaneCount ?? 0);
  const hasSleepingPanes = sleepingCount > 0;
  const isAllSleeping = hasSleepingPanes && sleepingCount >= Math.max(1, tab.paneCount);
  const showAudioBadge = tab.isAudible || Boolean(tab.isMuted);
  const [lensRef, lens] = useLiquidGlassLens();
  const tabNodeRef = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const renameDoneRef = useRef(false);
  const [menuPosition, setMenuPosition] = useState<TabMenuPosition | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');

  const menuOpen = menuPosition !== null;

  const startRename = (): void => {
    if (!onRename) return;
    setMenuPosition(null);
    renameDoneRef.current = false;
    setDraft(tab.title);
    setEditing(true);
  };

  const commitRename = (): void => {
    if (renameDoneRef.current) return;
    renameDoneRef.current = true;
    const trimmed = draft.trim();
    setEditing(false);
    onEditingEnd?.();
    if (!onRename) return;
    if (trimmed.length === 0) {
      onRename(tab.id, '');
    } else if (trimmed !== tab.title) {
      onRename(tab.id, trimmed);
    }
  };

  const cancelRename = (): void => {
    if (renameDoneRef.current) return;
    renameDoneRef.current = true;
    setEditing(false);
    setDraft('');
    onEditingEnd?.();
  };

  useEffect(() => {
    if (isEditingExternal && onRename && !editing) {
      renameDoneRef.current = false;
      setDraft(tab.title);
      setEditing(true);
    }
  }, [isEditingExternal, onRename, editing, tab.title]);

  useEffect(() => {
    if (!editing) return;
    const input = renameInputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
  }, [editing]);

  useEffect(() => {
    if (!menuOpen) {
      return;
    }
    const handlePointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      if (!target) {
        return;
      }
      if (menuRef.current?.contains(target)) {
        return;
      }
      setMenuPosition(null);
    };
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setMenuPosition(null);
      }
    };
    const handleWindowBlur = (): void => {
      setMenuPosition(null);
    };
    window.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('blur', handleWindowBlur);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, [menuOpen]);

  const setTabNode = (node: HTMLDivElement | null): void => {
    tabNodeRef.current = node;
    lensRef(node);
  };

  const computeMenuPosition = (anchorX: number, anchorY: number): TabMenuPosition => {
    const vw = window.innerWidth || 1200;
    const vh = window.innerHeight || 800;
    const menuWidth = 172;
    const extraRenameRows = (onRename ? 1 : 0) + (onRename && tab.hasCustomTitle ? 1 : 0);
    const menuHeight = (showAudioBadge && onToggleMute ? 132 : 104) + extraRenameRows * 28;
    let maxRight = vw - 8;
    if (variant === 'side') {
      const sidebar = tabNodeRef.current?.closest('.side-tab-bar');
      if (sidebar) {
        const sidebarRect = sidebar.getBoundingClientRect();
        if (sidebarRect.width > menuWidth + 8) {
          maxRight = Math.min(maxRight, sidebarRect.right - 4);
        }
      }
    }
    const left = Math.max(8, Math.min(anchorX, maxRight - menuWidth));
    const top = Math.max(8, Math.min(anchorY, vh - menuHeight - 8));
    return { left: Math.round(left), top: Math.round(top) };
  };

  const openContextMenuAt = (x: number, y: number): void => {
    setMenuPosition(computeMenuPosition(x, y));
  };

  const handleContextMenu = (event: ReactMouseEvent<HTMLDivElement>): void => {
    event.preventDefault();
    event.stopPropagation();
    openContextMenuAt(event.clientX, event.clientY);
  };

  const handleDoubleClick = (event: ReactMouseEvent<HTMLDivElement>): void => {
    if (!onRename || editing) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('button, input')) return;
    event.preventDefault();
    event.stopPropagation();
    startRename();
  };

  const handleToggleMenuButton = (event: ReactMouseEvent<HTMLButtonElement>): void => {
    event.stopPropagation();
    if (menuOpen) {
      setMenuPosition(null);
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    openContextMenuAt(rect.left, rect.bottom + 4);
  };

  const sleepLabel =
    sleepingCount === 1
      ? '1 sleeping pane'
      : `${sleepingCount} sleeping panes`;

  const tabTooltip = [
    title,
    isPinned ? 'Pinned' : null,
    hasSleepingPanes ? sleepLabel : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <>
      <div
        ref={setTabNode}
        role="tab"
        aria-selected={tab.isActive}
        tabIndex={editing ? -1 : 0}
        draggable={editing ? false : draggable}
        className={`tab-pill${variant === 'side' ? ' tab-pill--side' : ''}${tab.isActive ? ' is-active' : ''}${isPinned ? ' is-pinned' : ''}${hasSleepingPanes ? ' is-sleeping' : ''}${isAllSleeping ? ' is-all-sleeping' : ''}${menuOpen ? ' is-menu-open' : ''}${editing ? ' is-editing' : ''}${lens ? ' has-lens' : ''}${isDragging ? ' is-dragging' : ''}${isDropBefore ? ' is-drop-before' : ''}`}
        style={lens ? ({ '--lens': `url(#${lens.filterId})` } as CSSProperties) : undefined}
        title={tabTooltip}
        onClick={() => {
          if (!editing) onSelect(tab.id);
        }}
        onDoubleClick={handleDoubleClick}
        onContextMenu={handleContextMenu}
        onPointerMove={trackGlassPointer}
        onDragStart={
          editing
            ? (event) => event.preventDefault()
            : onDragStart
              ? (event) => onDragStart(tab.id, event)
              : undefined
        }
        onDragOver={onDragOver ? (event) => onDragOver(tab.id, event) : undefined}
        onDragLeave={onDragLeave ? (event) => onDragLeave(tab.id, event) : undefined}
        onDrop={onDrop ? (event) => onDrop(tab.id, event) : undefined}
        onDragEnd={onDragEnd}
        onKeyDown={(event) => {
          if (editing) return;
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            onSelect(tab.id);
          }
        }}
        onAuxClick={(event) => {
          if (!editing && event.button === 1 && !isPinned) {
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
        {editing ? (
          <input
            ref={renameInputRef}
            type="text"
            className="tab-pill__rename-input"
            value={draft}
            aria-label={`Rename tab ${title}`}
            placeholder="Auto (pane title)"
            draggable={false}
            onChange={(event) => setDraft(event.target.value)}
            onClick={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
            onDragStart={(event) => event.preventDefault()}
            onKeyDown={(event: ReactKeyboardEvent<HTMLInputElement>) => {
              event.stopPropagation();
              if (event.key === 'Enter') {
                event.preventDefault();
                commitRename();
              } else if (event.key === 'Escape') {
                event.preventDefault();
                cancelRename();
              }
            }}
            onBlur={commitRename}
          />
        ) : (
          <span className="tab-pill__title">{title}</span>
        )}
        {hasSleepingPanes ? (
          <span
            className="tab-pill__sleep-badge"
            title={sleepLabel}
            aria-label={sleepLabel}
          >
            <MoonIcon size={10} />
            {sleepingCount > 1 ? <span>{sleepingCount}</span> : null}
          </span>
        ) : null}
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
        {isPinned ? (
          <span
            className="tab-pill__pin-badge"
            title="Pinned tab"
            aria-label="Pinned tab"
          >
            <PinIcon size={11} />
          </span>
        ) : null}
        <span className="tab-pill__quick-actions">
          {onTogglePin ? (
            <button
              type="button"
              className={`tab-pill__quick-btn${isPinned ? ' is-pinned' : ''}`}
              aria-label={isPinned ? `Unpin ${title}` : `Pin ${title}`}
              title={isPinned ? 'Unpin tab' : 'Pin tab'}
              onClick={(event) => {
                event.stopPropagation();
                onTogglePin(tab.id, !isPinned);
              }}
              onKeyDown={(event) => {
                event.stopPropagation();
              }}
            >
              {isPinned ? <PinOffIcon size={11} /> : <PinIcon size={11} />}
            </button>
          ) : null}
          {onDuplicate ? (
            <button
              type="button"
              className="tab-pill__quick-btn"
              aria-label={`Duplicate ${title}`}
              title="Duplicate tab"
              onClick={(event) => {
                event.stopPropagation();
                onDuplicate(tab.id);
              }}
              onKeyDown={(event) => {
                event.stopPropagation();
              }}
            >
              <CopyIcon size={11} />
            </button>
          ) : null}
          {isPinned ? (
            <button
              type="button"
              className="tab-pill__quick-btn"
              aria-label={`More actions for ${title}`}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              title="Tab actions"
              onClick={handleToggleMenuButton}
              onKeyDown={(event) => {
                event.stopPropagation();
              }}
            >
              <MoreHorizontalIcon size={11} />
            </button>
          ) : (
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
          )}
        </span>
      </div>

      {menuPosition && typeof document !== 'undefined'
        ? createPortal(
            <div
              ref={menuRef}
              className="tab-context-menu"
              style={{ left: menuPosition.left, top: menuPosition.top }}
              role="menu"
              aria-label={`${title} tab menu`}
              onClick={(event) => event.stopPropagation()}
              onContextMenu={(event) => event.preventDefault()}
            >
              {onRename ? (
                <button
                  type="button"
                  role="menuitem"
                  className="tab-context-menu__item"
                  onClick={() => startRename()}
                >
                  <PencilIcon size={12} />
                  <span>Rename Tab…</span>
                </button>
              ) : null}
              {onRename && tab.hasCustomTitle ? (
                <button
                  type="button"
                  role="menuitem"
                  className="tab-context-menu__item"
                  onClick={() => {
                    setMenuPosition(null);
                    onRename(tab.id, '');
                  }}
                >
                  <RefreshCwIcon size={12} />
                  <span>Reset Tab Name</span>
                </button>
              ) : null}
              {onRename && (onTogglePin || onDuplicate || (showAudioBadge && onToggleMute)) ? (
                <div className="tab-context-menu__divider" role="separator" />
              ) : null}
              {onTogglePin ? (
                <button
                  type="button"
                  role="menuitem"
                  className="tab-context-menu__item"
                  onClick={() => {
                    setMenuPosition(null);
                    onTogglePin(tab.id, !isPinned);
                  }}
                >
                  {isPinned ? <PinOffIcon size={12} /> : <PinIcon size={12} />}
                  <span>{isPinned ? 'Unpin tab' : 'Pin tab'}</span>
                </button>
              ) : null}
              {onDuplicate ? (
                <button
                  type="button"
                  role="menuitem"
                  className="tab-context-menu__item"
                  onClick={() => {
                    setMenuPosition(null);
                    onDuplicate(tab.id);
                  }}
                >
                  <CopyIcon size={12} />
                  <span>Duplicate tab</span>
                </button>
              ) : null}
              {showAudioBadge && onToggleMute ? (
                <button
                  type="button"
                  role="menuitem"
                  className="tab-context-menu__item"
                  onClick={() => {
                    setMenuPosition(null);
                    onToggleMute(tab.id);
                  }}
                >
                  {tab.isMuted ? <Volume2Icon size={12} /> : <VolumeXIcon size={12} />}
                  <span>{tab.isMuted ? 'Unmute tab' : 'Mute tab'}</span>
                </button>
              ) : null}
              {onRename || onTogglePin || onDuplicate || (showAudioBadge && onToggleMute) ? (
                <div className="tab-context-menu__divider" role="separator" />
              ) : null}
              <button
                type="button"
                role="menuitem"
                className="tab-context-menu__item tab-context-menu__item--danger"
                onClick={() => {
                  setMenuPosition(null);
                  onClose(tab.id);
                }}
              >
                <XIcon size={12} />
                <span>Close tab</span>
              </button>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
