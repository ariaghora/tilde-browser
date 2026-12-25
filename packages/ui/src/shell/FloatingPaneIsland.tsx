import { useEffect, useRef, useState } from 'react';
import type {
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
} from 'react';
import type { FloatingPaneSnapshot, Rect, TildeShellBridge } from '../bridge-types';
import { invoke } from '../bridge';
import { compactDomain, displayTitle } from '../shared/format';
import { Favicon } from '../shared/Favicon';
import {
  LockIcon,
  PanelBottomCloseIcon,
  PinIcon,
  PinOffIcon,
  Volume2Icon,
  XIcon,
} from '../shared/icons';
import { MockPage } from './MockPage';

export interface FloatingPaneIslandProps {
  pane: FloatingPaneSnapshot;
  bridge: TildeShellBridge;
  editingUrl: boolean;
  onStartUrlEdit: (paneId: string) => void;
  onStopUrlEdit: () => void;
  mockMode: boolean;
}

type ResizeDirection = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

const MIN_WIDTH = 320;
const MIN_HEIGHT = 200;

const RESIZE_HANDLES: Array<{ dir: ResizeDirection; label: string }> = [
  { dir: 'n', label: 'Resize top edge' },
  { dir: 's', label: 'Resize bottom edge' },
  { dir: 'e', label: 'Resize right edge' },
  { dir: 'w', label: 'Resize left edge' },
  { dir: 'nw', label: 'Resize top-left corner' },
  { dir: 'ne', label: 'Resize top-right corner' },
  { dir: 'sw', label: 'Resize bottom-left corner' },
  { dir: 'se', label: 'Resize bottom-right corner' },
];

export function FloatingPaneIsland({
  pane,
  bridge,
  editingUrl,
  onStartUrlEdit,
  onStopUrlEdit,
  mockMode,
}: FloatingPaneIslandProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const suppressClickRef = useRef(false);
  const cleanupRef = useRef<(() => void) | null>(null);
  const [draft, setDraft] = useState(pane.url);
  const [isMoving, setIsMoving] = useState(false);
  const [resizingDir, setResizingDir] = useState<ResizeDirection | null>(null);

  useEffect(() => {
    if (!editingUrl) {
      return;
    }
    setDraft(pane.url);
    const input = inputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
  }, [editingUrl, pane.url]);

  useEffect(() => {
    return () => {
      if (cleanupRef.current) {
        cleanupRef.current();
        cleanupRef.current = null;
      }
      document.body.classList.remove('is-moving-floating', 'is-resizing-floating');
    };
  }, []);

  const clearListeners = (): void => {
    if (cleanupRef.current) {
      cleanupRef.current();
      cleanupRef.current = null;
    }
  };

  const commitUrl = (): void => {
    const value = draft.trim();
    if (value) {
      invoke(bridge.navigatePane(pane.id, value));
    }
    onStopUrlEdit();
  };

  const cancelUrl = (): void => {
    setDraft(pane.url);
    onStopUrlEdit();
  };

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      commitUrl();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancelUrl();
    }
  };

  const handleHeaderPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0 || editingUrl) {
      return;
    }
    const target = event.target as Element | null;
    if (target && target.closest('button, input, textarea, [data-no-drag]')) {
      return;
    }
    event.stopPropagation();
    suppressClickRef.current = false;
    if (!pane.isActive) {
      invoke(bridge.focusPane(pane.id));
    }

    clearListeners();

    const pointerId = event.pointerId;
    const startClientX = event.clientX;
    const startClientY = event.clientY;
    const startX = pane.rect.x;
    const startY = pane.rect.y;
    let moved = false;

    const headerEl = event.currentTarget;
    try {
      headerEl.setPointerCapture(pointerId);
    } catch {
      // Best-effort capture; window listeners handle movement.
    }

    const handleMove = (moveEvent: PointerEvent): void => {
      if (moveEvent.pointerId !== pointerId) {
        return;
      }
      const dx = moveEvent.clientX - startClientX;
      const dy = moveEvent.clientY - startClientY;
      if (!moved && Math.hypot(dx, dy) <= 3) {
        return;
      }
      if (!moved) {
        moved = true;
        suppressClickRef.current = true;
        setIsMoving(true);
        document.body.classList.add('is-moving-floating');
      }
      invoke(bridge.moveFloatingPane(pane.id, Math.round(startX + dx), Math.round(startY + dy)));
    };

    const finishMove = (): void => {
      setIsMoving(false);
      document.body.classList.remove('is-moving-floating');
      clearListeners();
      if (headerEl.hasPointerCapture?.(pointerId)) {
        try {
          headerEl.releasePointerCapture(pointerId);
        } catch {
          // Ignore if already released.
        }
      }
    };

    const handleUp = (upEvent: PointerEvent): void => {
      if (upEvent.pointerId === pointerId) {
        finishMove();
      }
    };

    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    window.addEventListener('pointercancel', handleUp);
    window.addEventListener('blur', finishMove);
    cleanupRef.current = () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
      window.removeEventListener('pointercancel', handleUp);
      window.removeEventListener('blur', finishMove);
    };
  };

  const handleResizePointerDown =
    (dir: ResizeDirection) =>
    (event: ReactPointerEvent<HTMLDivElement>): void => {
      if (event.button !== 0) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (!pane.isActive) {
        invoke(bridge.focusPane(pane.id));
      }

      clearListeners();

      const pointerId = event.pointerId;
      const startClientX = event.clientX;
      const startClientY = event.clientY;
      const startRect: Rect = { ...pane.rect };
      const handleEl = event.currentTarget;

      setResizingDir(dir);
      document.body.classList.add('is-resizing-floating');
      try {
        handleEl.setPointerCapture(pointerId);
      } catch {
        // Best-effort capture; window listeners handle movement.
      }

      const handleMove = (moveEvent: PointerEvent): void => {
        if (moveEvent.pointerId !== pointerId) {
          return;
        }
        const dx = moveEvent.clientX - startClientX;
        const dy = moveEvent.clientY - startClientY;

        let nextX = startRect.x;
        let nextY = startRect.y;
        let nextWidth = startRect.width;
        let nextHeight = startRect.height;

        if (dir.includes('e')) {
          nextWidth = Math.max(MIN_WIDTH, startRect.width + dx);
        }
        if (dir.includes('w')) {
          const maxDelta = startRect.width - MIN_WIDTH;
          const clampedDx = Math.min(dx, maxDelta);
          nextX = startRect.x + clampedDx;
          nextWidth = startRect.width - clampedDx;
        }
        if (dir.includes('s')) {
          nextHeight = Math.max(MIN_HEIGHT, startRect.height + dy);
        }
        if (dir.includes('n')) {
          const maxDelta = startRect.height - MIN_HEIGHT;
          const clampedDy = Math.min(dy, maxDelta);
          nextY = startRect.y + clampedDy;
          nextHeight = startRect.height - clampedDy;
        }

        invoke(
          bridge.resizeFloatingPane(pane.id, {
            x: Math.round(nextX),
            y: Math.round(nextY),
            width: Math.round(nextWidth),
            height: Math.round(nextHeight),
          }),
        );
      };

      const finishResize = (): void => {
        setResizingDir(null);
        document.body.classList.remove('is-resizing-floating');
        clearListeners();
        if (handleEl.hasPointerCapture?.(pointerId)) {
          try {
            handleEl.releasePointerCapture(pointerId);
          } catch {
            // Ignore if already released.
          }
        }
      };

      const handleUp = (upEvent: PointerEvent): void => {
        if (upEvent.pointerId === pointerId) {
          finishResize();
        }
      };

      window.addEventListener('pointermove', handleMove);
      window.addEventListener('pointerup', handleUp);
      window.addEventListener('pointercancel', handleUp);
      window.addEventListener('blur', finishResize);
      cleanupRef.current = () => {
        window.removeEventListener('pointermove', handleMove);
        window.removeEventListener('pointerup', handleUp);
        window.removeEventListener('pointercancel', handleUp);
        window.removeEventListener('blur', finishResize);
      };
    };

  const title = displayTitle(pane);
  const host = compactDomain(pane.url);
  const headerHeight = pane.headerRect.height || 28;
  const showDomainPill = !editingUrl && Boolean(host) && pane.rect.width >= 380;

  return (
    <section
      className={`floating-pane${pane.isActive ? ' is-active' : ''}${pane.alwaysOnTop ? ' is-pinned' : ''}${isMoving ? ' is-moving' : ''}${resizingDir ? ' is-resizing' : ''}`}
      style={{
        left: pane.rect.x,
        top: pane.rect.y,
        width: pane.rect.width,
        height: pane.rect.height,
        zIndex: 40 + pane.zIndex,
      }}
      aria-label={`${title} floating pane`}
      onPointerDown={() => {
        if (!pane.isActive) {
          invoke(bridge.focusPane(pane.id));
        }
      }}
    >
      <div
        className={`floating-pane__header${isMoving ? ' is-dragging' : ''}`}
        style={{ height: headerHeight }}
        onPointerDown={handleHeaderPointerDown}
      >
        <Favicon faviconUrl={pane.faviconUrl} title={title} url={pane.url} size={16} />

        {editingUrl ? (
          <div className="pane-url-field" data-no-drag>
            <LockIcon size={12} className="pane-url-field__icon" />
            <input
              ref={inputRef}
              className="pane-url-input"
              type="text"
              value={draft}
              spellCheck={false}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              aria-label="Floating pane URL"
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={handleInputKeyDown}
              onBlur={cancelUrl}
              onPointerDown={(event) => event.stopPropagation()}
            />
          </div>
        ) : (
          <>
            <div
              className="floating-pane__title"
              role="button"
              tabIndex={0}
              title={pane.url || title}
              onClick={() => {
                if (suppressClickRef.current) {
                  suppressClickRef.current = false;
                  return;
                }
                onStartUrlEdit(pane.id);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  onStartUrlEdit(pane.id);
                }
              }}
            >
              {title}
            </div>
            {showDomainPill ? (
              <button
                type="button"
                className="pane-domain-pill"
                data-no-drag
                title={`Edit ${pane.url}`}
                onClick={() => onStartUrlEdit(pane.id)}
              >
                <span>{host}</span>
              </button>
            ) : null}
          </>
        )}

        {!editingUrl ? (
          <div className="floating-pane__actions" data-no-drag>
            {pane.isAudible ? (
              <span
                className="floating-pane__audio"
                title={pane.isMuted ? 'Muted' : 'Audio playing'}
                aria-label={pane.isMuted ? 'Muted' : 'Audio playing'}
              >
                <Volume2Icon size={14} />
              </span>
            ) : null}
            <button
              type="button"
              className={`pane-action${pane.alwaysOnTop ? ' is-on' : ''}`}
              title={pane.alwaysOnTop ? 'Always on top (click to unpin)' : 'Keep on top'}
              aria-label={pane.alwaysOnTop ? 'Disable always on top' : 'Keep floating pane on top'}
              aria-pressed={pane.alwaysOnTop}
              onClick={() => invoke(bridge.setFloatingPaneAlwaysOnTop(pane.id, !pane.alwaysOnTop))}
            >
              {pane.alwaysOnTop ? <PinIcon size={14} /> : <PinOffIcon size={14} />}
            </button>
            <button
              type="button"
              className="pane-action"
              title="Dock back into grid (⌘⇧F)"
              aria-label="Dock back into grid"
              onClick={() => invoke(bridge.dockFloatingPane(pane.id))}
            >
              <PanelBottomCloseIcon size={14} />
            </button>
            <button
              type="button"
              className="pane-action pane-action--close"
              title="Close floating pane"
              aria-label="Close floating pane"
              onClick={() => invoke(bridge.closePane(pane.id))}
            >
              <XIcon size={14} />
            </button>
          </div>
        ) : null}

        {pane.isLoading ? <div className="pane-loading-bar" aria-hidden="true" /> : null}
      </div>

      <div
        className="floating-pane__content"
        style={!mockMode && pane.pageBackground ? { background: pane.pageBackground } : undefined}
      >
        {mockMode ? <MockPage pane={pane} /> : null}
      </div>

      {RESIZE_HANDLES.map(({ dir, label }) => (
        <div
          key={dir}
          className={`floating-resize floating-resize--${dir}${resizingDir === dir ? ' is-active' : ''}`}
          role="separator"
          aria-label={label}
          data-no-drag
          onPointerDown={handleResizePointerDown(dir)}
        />
      ))}
    </section>
  );
}
