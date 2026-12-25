import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, MouseEvent as ReactMouseEvent } from 'react';
import { createPortal } from 'react-dom';
import type { ExtensionItemSnapshot, TildeShellBridge } from '../bridge-types';
import { invoke } from '../bridge';
import {
  FolderPlusIcon,
  PinIcon,
  PinOffIcon,
  PuzzleIcon,
  ReloadIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
} from '../shared/icons';
import { LiquidGlassLensFilter, trackGlassPointer, useLiquidGlassLens } from './LiquidGlass';

export interface ExtensionsControlProps {
  extensions?: ExtensionItemSnapshot[];
  bridge: TildeShellBridge;
  placement: 'top' | 'side';
}

function monogramForExtension(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    return `${words[0][0]}${words[1][0]}`.toUpperCase();
  }
  return (words[0]?.slice(0, 2) || 'EX').toUpperCase();
}

function ExtensionGlyph({
  ext,
  size,
}: {
  ext: ExtensionItemSnapshot;
  size: number;
}) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const showImage = Boolean(ext.iconUrl && failedUrl !== ext.iconUrl);

  if (showImage && ext.iconUrl) {
    return (
      <img
        className="ext-glyph__img"
        src={ext.iconUrl}
        alt=""
        width={size}
        height={size}
        draggable={false}
        onError={() => setFailedUrl(ext.iconUrl ?? null)}
      />
    );
  }

  return (
    <span
      className="ext-glyph__fallback"
      style={{ width: size, height: size, fontSize: Math.max(8, Math.round(size * 0.5)) }}
      aria-hidden="true"
    >
      {monogramForExtension(ext.name)}
    </span>
  );
}

export function ExtensionsControl({
  extensions,
  bridge,
  placement,
}: ExtensionsControlProps) {
  const [open, setOpen] = useState(false);
  const [fetchedExtensions, setFetchedExtensions] = useState<ExtensionItemSnapshot[]>([]);
  const [installing, setInstalling] = useState(false);
  const [reloadingId, setReloadingId] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverNodeRef = useRef<HTMLDivElement | null>(null);
  const reloadTimerRef = useRef<number | null>(null);
  const [lensRef, lens] = useLiquidGlassLens();
  const [popoverStyle, setPopoverStyle] = useState<CSSProperties | null>(null);

  const items = extensions ?? fetchedExtensions;

  const refreshFromBridge = async (): Promise<void> => {
    if (!bridge.listExtensions) {
      return;
    }
    try {
      const list = await bridge.listExtensions();
      if (Array.isArray(list)) {
        setFetchedExtensions(list);
      }
    } catch (error) {
      console.error('[tilde] failed to list extensions', error);
    }
  };

  useEffect(() => {
    if (extensions === undefined && bridge.listExtensions) {
      void refreshFromBridge();
    }
  }, [bridge, extensions]);

  useEffect(() => {
    if (open && bridge.listExtensions) {
      void refreshFromBridge();
    }
  }, [open, bridge]);

  useEffect(() => {
    return () => {
      if (reloadTimerRef.current !== null) {
        window.clearTimeout(reloadTimerRef.current);
      }
    };
  }, []);

  useLayoutEffect(() => {
    if (!open) {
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
      const width = Math.min(368, viewportWidth - 16);

      if (placement === 'top') {
        const left = Math.max(8, Math.min(rect.right - width, viewportWidth - width - 8));
        const top = rect.bottom + 8;
        setPopoverStyle({
          position: 'fixed',
          left: Math.round(left),
          top: Math.round(top),
          width: Math.round(width),
          maxHeight: Math.round(Math.max(220, Math.min(480, viewportHeight - top - 16))),
        });
      } else {
        const left = Math.max(8, Math.min(rect.left, viewportWidth - width - 8));
        const bottom = Math.max(8, viewportHeight - rect.top + 8);
        setPopoverStyle({
          position: 'fixed',
          left: Math.round(left),
          bottom: Math.round(bottom),
          width: Math.round(width),
          maxHeight: Math.round(Math.max(220, Math.min(480, viewportHeight - bottom - 16))),
        });
      }
    };

    updatePosition();
    window.addEventListener('resize', updatePosition);
    return () => {
      window.removeEventListener('resize', updatePosition);
    };
  }, [open, placement]);

  useEffect(() => {
    if (!open) {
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
      setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpen(false);
      }
    };
    window.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open]);

  const pinnedActions = items.filter((ext) => ext.enabled && ext.pinned);
  const enabledCount = items.reduce((count, ext) => count + (ext.enabled ? 1 : 0), 0);

  const handleOpenPopup = (
    ext: ExtensionItemSnapshot,
    event: ReactMouseEvent<HTMLButtonElement>,
  ): void => {
    const rect = event.currentTarget.getBoundingClientRect();
    invoke(
      bridge.openExtensionPopup?.(ext.id, {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      }),
    );
  };

  const runExtensionMutation = async (task: (() => Promise<unknown>) | undefined): Promise<void> => {
    if (!task) {
      return;
    }
    try {
      await task();
      if (extensions === undefined) {
        await refreshFromBridge();
      }
    } catch (error) {
      console.error('[tilde] extension action failed', error);
    }
  };

  const handleLoadUnpacked = async (): Promise<void> => {
    if (!bridge.installUnpackedExtension || installing) {
      return;
    }
    setInstalling(true);
    try {
      await bridge.installUnpackedExtension();
      if (extensions === undefined) {
        await refreshFromBridge();
      }
    } catch (error) {
      console.error('[tilde] installUnpackedExtension failed', error);
    } finally {
      setInstalling(false);
    }
  };

  const handleReload = (ext: ExtensionItemSnapshot): void => {
    setReloadingId(ext.id);
    if (reloadTimerRef.current !== null) {
      window.clearTimeout(reloadTimerRef.current);
    }
    reloadTimerRef.current = window.setTimeout(() => {
      reloadTimerRef.current = null;
      setReloadingId((current) => (current === ext.id ? null : current));
    }, 520);
    void runExtensionMutation(
      bridge.reloadExtension ? () => bridge.reloadExtension!(ext.id) : undefined,
    );
  };

  const setPopoverNode = (node: HTMLDivElement | null): void => {
    popoverNodeRef.current = node;
    lensRef(node);
  };

  const iconSize = placement === 'top' ? 16 : 14;

  return (
    <>
      <div
        className={`extensions-toolbar extensions-toolbar--${placement}`}
        role="group"
        aria-label="Extensions toolbar"
      >
        {pinnedActions.length > 0 ? (
          <div className="extensions-toolbar__pinned">
            {pinnedActions.map((ext) => {
              const badgeText = ext.badge?.text?.trim();
              const label = ext.actionTitle || ext.name;
              return (
                <button
                  key={ext.id}
                  type="button"
                  className="icon-button ext-action-btn"
                  title={label}
                  aria-label={label}
                  onPointerMove={trackGlassPointer}
                  onClick={(event) => handleOpenPopup(ext, event)}
                >
                  <span className="ext-action-btn__icon">
                    <ExtensionGlyph ext={ext} size={iconSize} />
                  </span>
                  {badgeText ? (
                    <span
                      className="ext-action-btn__badge"
                      style={{
                        backgroundColor: ext.badge?.backgroundColor || 'var(--color-accent)',
                        color: ext.badge?.textColor || '#ffffff',
                      }}
                    >
                      {badgeText.slice(0, 4)}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        ) : placement === 'side' ? (
          <span className="extensions-toolbar__empty-label">Extensions</span>
        ) : null}

        {placement === 'side' ? <div className="extensions-toolbar__spacer" /> : null}

        <button
          ref={triggerRef}
          type="button"
          className={`icon-button ext-overflow-btn${open ? ' is-open is-active' : ''}`}
          title={
            items.length > 0
              ? `Extensions (${enabledCount} enabled)`
              : 'Extensions'
          }
          aria-label="Extensions"
          aria-expanded={open}
          aria-haspopup="dialog"
          onPointerMove={trackGlassPointer}
          onClick={() => setOpen((prev) => !prev)}
        >
          <PuzzleIcon size={placement === 'top' ? 15 : 14} />
        </button>

        {placement === 'top' ? (
          <span className="extensions-toolbar__divider" aria-hidden="true" />
        ) : null}
      </div>

      {open && popoverStyle && typeof document !== 'undefined'
        ? createPortal(
            <div
              ref={setPopoverNode}
              className={`ext-popover${lens ? ' has-lens' : ''}`}
              style={{
                ...popoverStyle,
                ...(lens ? ({ '--lens': `url(#${lens.filterId})` } as CSSProperties) : undefined),
              }}
              role="dialog"
              aria-label="Extensions manager"
              onPointerMove={trackGlassPointer}
            >
              {lens ? <LiquidGlassLensFilter lens={lens} /> : null}

              <div className="ext-popover__header">
                <div className="ext-popover__title-group">
                  <PuzzleIcon size={14} className="ext-popover__title-icon" />
                  <span className="ext-popover__title">Extensions</span>
                  <span className="ext-popover__subtitle">
                    {items.length > 0
                      ? `${enabledCount} of ${items.length} enabled`
                      : 'None installed'}
                  </span>
                </div>
                <button
                  type="button"
                  className="ext-popover__load-btn"
                  disabled={installing || !bridge.installUnpackedExtension}
                  onClick={() => void handleLoadUnpacked()}
                >
                  <FolderPlusIcon size={13} />
                  <span>{installing ? 'Loading…' : 'Load Unpacked…'}</span>
                </button>
              </div>

              <div className="ext-popover__list">
                {items.length === 0 ? (
                  <div className="ext-popover__empty">
                    <div className="ext-popover__empty-icon">
                      <PuzzleIcon size={20} />
                    </div>
                    <div className="ext-popover__empty-title">No extensions installed</div>
                    <div className="ext-popover__empty-hint">
                      Load an unpacked Chrome extension folder to pin actions to your toolbar.
                    </div>
                  </div>
                ) : (
                  items.map((ext) => {
                    const badgeText = ext.badge?.text?.trim();
                    const optionsDisabled = ext.hasOptionsPage === false || !ext.enabled;
                    return (
                      <div
                        key={ext.id}
                        className={`ext-row${ext.enabled ? '' : ' ext-row--disabled'}`}
                      >
                        <div className="ext-row__top">
                          <div className="ext-row__icon-wrap">
                            <ExtensionGlyph ext={ext} size={22} />
                            {ext.enabled && badgeText ? (
                              <span
                                className="ext-row__badge"
                                style={{
                                  backgroundColor:
                                    ext.badge?.backgroundColor || 'var(--color-accent)',
                                  color: ext.badge?.textColor || '#ffffff',
                                }}
                              >
                                {badgeText.slice(0, 4)}
                              </span>
                            ) : null}
                          </div>

                          <div className="ext-row__info">
                            <div className="ext-row__name-line">
                              <span className="ext-row__name" title={ext.name}>
                                {ext.name}
                              </span>
                              <span className="ext-row__version">v{ext.version}</span>
                            </div>
                            {ext.description ? (
                              <div className="ext-row__desc" title={ext.description}>
                                {ext.description}
                              </div>
                            ) : null}
                          </div>

                          <button
                            type="button"
                            role="switch"
                            aria-checked={ext.enabled}
                            aria-label={`${ext.enabled ? 'Disable' : 'Enable'} ${ext.name}`}
                            title={ext.enabled ? 'Disable extension' : 'Enable extension'}
                            className={`ext-switch${ext.enabled ? ' is-on' : ''}`}
                            onClick={() =>
                              void runExtensionMutation(
                                bridge.setExtensionEnabled
                                  ? () => bridge.setExtensionEnabled!(ext.id, !ext.enabled)
                                  : undefined,
                              )
                            }
                          >
                            <span className="ext-switch__thumb" />
                          </button>
                        </div>

                        <div className="ext-row__actions">
                          <button
                            type="button"
                            className={`ext-row__action${ext.pinned ? ' is-pinned' : ''}`}
                            aria-pressed={ext.pinned}
                            title={ext.pinned ? 'Unpin from toolbar' : 'Pin to toolbar'}
                            aria-label={
                              ext.pinned
                                ? `Unpin ${ext.name} from toolbar`
                                : `Pin ${ext.name} to toolbar`
                            }
                            onClick={() =>
                              void runExtensionMutation(
                                bridge.setExtensionPinned
                                  ? () => bridge.setExtensionPinned!(ext.id, !ext.pinned)
                                  : undefined,
                              )
                            }
                          >
                            {ext.pinned ? <PinIcon size={12} /> : <PinOffIcon size={12} />}
                            <span>{ext.pinned ? 'Pinned' : 'Pin'}</span>
                          </button>

                          <button
                            type="button"
                            className={`ext-row__action${reloadingId === ext.id ? ' is-spinning' : ''}`}
                            title="Reload extension"
                            aria-label={`Reload ${ext.name}`}
                            onClick={() => handleReload(ext)}
                          >
                            <ReloadIcon size={12} />
                            <span>Reload</span>
                          </button>

                          <button
                            type="button"
                            className="ext-row__action"
                            disabled={optionsDisabled}
                            title={
                              ext.hasOptionsPage === false
                                ? 'No options page'
                                : !ext.enabled
                                  ? 'Enable extension to open options'
                                  : 'Open extension options'
                            }
                            aria-label={`Options for ${ext.name}`}
                            onClick={() => {
                              setOpen(false);
                              invoke(bridge.openExtensionOptions?.(ext.id));
                            }}
                          >
                            <SlidersHorizontalIcon size={12} />
                            <span>Options</span>
                          </button>

                          <button
                            type="button"
                            className="ext-row__action ext-row__action--danger"
                            title="Remove extension"
                            aria-label={`Remove ${ext.name}`}
                            onClick={() =>
                              void runExtensionMutation(
                                bridge.removeExtension
                                  ? () => bridge.removeExtension!(ext.id)
                                  : undefined,
                              )
                            }
                          >
                            <Trash2Icon size={12} />
                            <span>Remove</span>
                          </button>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
