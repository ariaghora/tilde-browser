import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, FormEvent, MouseEvent as ReactMouseEvent } from 'react';
import { createPortal } from 'react-dom';
import type {
  ExtensionItemSnapshot,
  TildeShellBridge,
  WebStoreInstallPromptSnapshot,
  WorkspaceSnapshot,
} from '../bridge-types';
import { getShellBridge, invoke, tagDocumentRuntime } from '../bridge';
import { syncDocumentTheme } from '../shared/theme';
import { Button, IconButton, PopoverSurface, Switch, TextField } from '../primitives';
import {
  FolderPlusIcon,
  PinIcon,
  PinOffIcon,
  PuzzleIcon,
  ReloadIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
} from '../shared/icons';
import { extractChromeWebStoreIdFromInput } from './PaneHeader';
import './top-popover-host.css';

export interface ExtensionsControlProps {
  extensions?: ExtensionItemSnapshot[];
  bridge: TildeShellBridge;
  placement: 'top' | 'side';
  managerOpen?: boolean;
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
        className="tilde-ext-glyph__img"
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
      className="tilde-ext-glyph__fallback"
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <PuzzleIcon size={Math.min(size, 14)} />
    </span>
  );
}

function computeExtensionsPopoverStyle(
  anchorRect: { x: number; y: number; width: number; height: number } | undefined,
  placement: 'top' | 'side',
  viewportWidth: number,
  viewportHeight: number,
): CSSProperties {
  const vw = viewportWidth || 1200;
  const vh = viewportHeight || 800;
  const width = Math.min(368, vw - 16);
  const rect = anchorRect ?? {
    x: placement === 'top' ? vw - 44 : 16,
    y: placement === 'top' ? 8 : vh - 44,
    width: 28,
    height: 28,
  };
  const anchorRight = rect.x + rect.width;
  const anchorBottom = rect.y + rect.height;

  if (placement === 'top') {
    const left = Math.max(8, Math.min(anchorRight - width, vw - width - 8));
    const top = anchorBottom + 8;
    return {
      position: 'fixed',
      left: Math.round(left),
      top: Math.round(top),
      width: Math.round(width),
      maxHeight: Math.round(Math.max(220, Math.min(480, vh - top - 16))),
    };
  }

  const left = Math.max(8, Math.min(rect.x, vw - width - 8));
  const bottom = Math.max(8, vh - rect.y + 8);
  return {
    position: 'fixed',
    left: Math.round(left),
    bottom: Math.round(bottom),
    width: Math.round(width),
    maxHeight: Math.round(Math.max(220, Math.min(480, vh - bottom - 16))),
  };
}

interface ExtensionsManagerPopoverProps {
  items: ExtensionItemSnapshot[];
  bridge: TildeShellBridge;
  popoverStyle: CSSProperties;
  popoverRef?: (node: HTMLDivElement | null) => void;
  onAfterRefresh?: () => Promise<void>;
  onDismiss: () => void;
  pendingExtensionInstall?: WebStoreInstallPromptSnapshot | null;
}

function ExtensionsManagerPopover({
  items,
  bridge,
  popoverStyle,
  popoverRef,
  onAfterRefresh,
  onDismiss,
  pendingExtensionInstall,
}: ExtensionsManagerPopoverProps) {
  const [installing, setInstalling] = useState(false);
  const [reloadingId, setReloadingId] = useState<string | null>(null);
  const [cwsInput, setCwsInput] = useState('');
  const [cwsError, setCwsError] = useState<string | null>(null);
  const [cwsSubmitting, setCwsSubmitting] = useState(false);
  const cwsInputId = useId();
  const reloadTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const hadPendingInstallRef = useRef(Boolean(pendingExtensionInstall));
  const popoverRefLatest = useRef(popoverRef);
  popoverRefLatest.current = popoverRef;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (reloadTimerRef.current !== null) {
        window.clearTimeout(reloadTimerRef.current);
      }
    };
  }, []);

  // Yield to the top-layer install confirmation sheet when a Web Store install begins.
  useEffect(() => {
    const hasPending = Boolean(pendingExtensionInstall);
    if (hasPending && !hadPendingInstallRef.current) {
      onDismiss();
    }
    hadPendingInstallRef.current = hasPending;
  }, [pendingExtensionInstall, onDismiss]);

  const enabledCount = items.reduce((count, ext) => count + (ext.enabled ? 1 : 0), 0);

  const runExtensionMutation = async (task: (() => Promise<unknown>) | undefined): Promise<void> => {
    if (!task) {
      return;
    }
    try {
      await task();
      if (onAfterRefresh) {
        await onAfterRefresh();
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
      if (onAfterRefresh) {
        await onAfterRefresh();
      }
    } catch (error) {
      console.error('[tilde] installUnpackedExtension failed', error);
    } finally {
      setInstalling(false);
    }
  };

  const handleWebStoreSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const trimmed = cwsInput.trim();
    if (!trimmed || cwsSubmitting || !bridge.installExtensionFromWebStore) {
      return;
    }
    const parsedId = extractChromeWebStoreIdFromInput(trimmed);
    if (!parsedId) {
      setCwsError('Enter a Chrome Web Store URL or 32-character extension ID.');
      return;
    }
    if (items.some((ext) => ext.id.toLowerCase() === parsedId)) {
      setCwsError('This extension is already installed.');
      return;
    }
    setCwsError(null);
    setCwsSubmitting(true);
    try {
      const result = await bridge.installExtensionFromWebStore(trimmed, {
        source: 'extensions-manager',
      });
      if (!mountedRef.current) {
        return;
      }
      if (result && !result.ok) {
        if (!result.cancelled) {
          setCwsError(result.error || 'Could not install extension from Chrome Web Store.');
        }
        return;
      }
      setCwsInput('');
      setCwsError(null);
      if (onAfterRefresh) {
        await onAfterRefresh();
      }
      onDismiss();
    } catch (error) {
      if (mountedRef.current) {
        setCwsError(
          error instanceof Error ? error.message : 'Could not install extension from Chrome Web Store.',
        );
      }
    } finally {
      if (mountedRef.current) {
        setCwsSubmitting(false);
      }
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
    }, 380);
    void runExtensionMutation(
      bridge.reloadExtension ? () => bridge.reloadExtension!(ext.id) : undefined,
    );
  };

  const setNode = useCallback((node: HTMLDivElement | null): void => {
    popoverRefLatest.current?.(node);
  }, []);

  return (
    <PopoverSurface
      ref={setNode}
      className="tilde-ext-popover"
      style={popoverStyle}
      role="dialog"
      aria-label="Extensions"
      data-no-drag
      onPointerDown={(event) => event.stopPropagation()}
    >
      <div className="tilde-ext-header">
        <div className="tilde-ext-title-group">
          <span className="tilde-ext-title">Extensions</span>
          <span className="tilde-ext-subtitle">
            {items.length > 0
              ? `${enabledCount} of ${items.length} enabled`
              : 'None installed'}
          </span>
        </div>
        <Button
          variant="secondary"
          size="sm"
          leadingIcon={<FolderPlusIcon size={14} />}
          disabled={installing || !bridge.installUnpackedExtension}
          onClick={() => void handleLoadUnpacked()}
        >
          {installing ? 'Loading…' : 'Load Unpacked…'}
        </Button>
      </div>

      <form
        className="tilde-ext-cws"
        onSubmit={(event) => void handleWebStoreSubmit(event)}
      >
        <label htmlFor={cwsInputId} className="tilde-ext-cws__label">
          Install from Chrome Web Store
        </label>
        <div className="tilde-ext-cws__row">
          <TextField
            id={cwsInputId}
            className="tilde-ext-cws__input"
            value={cwsInput}
            placeholder="Paste Chrome Web Store URL or extension ID…"
            aria-label="Chrome Web Store URL or extension ID"
            invalid={Boolean(cwsError)}
            disabled={cwsSubmitting || !bridge.installExtensionFromWebStore}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            onValueChange={(value) => {
              setCwsInput(value);
              if (cwsError) {
                setCwsError(null);
              }
            }}
          />
          <Button
            variant="secondary"
            size="sm"
            type="submit"
            disabled={!cwsInput.trim() || cwsSubmitting || !bridge.installExtensionFromWebStore}
          >
            {cwsSubmitting ? 'Installing…' : 'Install'}
          </Button>
        </div>
        {cwsError ? (
          <div className="tilde-ext-cws__error" role="alert">
            {cwsError}
          </div>
        ) : null}
      </form>

      <div className="tilde-ext-list">
        {items.length === 0 ? (
          <div className="tilde-ext-empty">
            <div className="tilde-ext-empty__icon">
              <PuzzleIcon size={16} />
            </div>
            <div className="tilde-ext-empty__title">No extensions installed</div>
            <div className="tilde-ext-empty__hint">
              Load an unpacked folder or paste a Chrome Web Store link above.
            </div>
          </div>
        ) : (
          items.map((ext) => {
            const optionsDisabled = ext.hasOptionsPage === false || !ext.enabled;
            return (
              <div
                key={ext.id}
                className={`tilde-ext-row${ext.enabled ? '' : ' is-disabled'}`}
              >
                <div className="tilde-ext-row__icon">
                  <ExtensionGlyph ext={ext} size={20} />
                </div>

                <div className="tilde-ext-row__info">
                  <div className="tilde-ext-row__name-line">
                    <span className="tilde-ext-row__name" title={ext.name}>
                      {ext.name}
                    </span>
                    <span className="tilde-ext-row__version">v{ext.version}</span>
                  </div>
                  {ext.description ? (
                    <div className="tilde-ext-row__desc" title={ext.description}>
                      {ext.description}
                    </div>
                  ) : null}
                </div>

                <div className="tilde-ext-row__actions">
                  <IconButton
                    label={ext.pinned ? 'Unpin from Toolbar' : 'Pin to Toolbar'}
                    active={ext.pinned}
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
                    {ext.pinned ? <PinIcon size={14} /> : <PinOffIcon size={14} />}
                  </IconButton>

                  <IconButton
                    label="Reload Extension"
                    aria-label={`Reload ${ext.name}`}
                    className={reloadingId === ext.id ? 'tilde-ext-spin' : undefined}
                    onClick={() => handleReload(ext)}
                  >
                    <ReloadIcon size={14} />
                  </IconButton>

                  <IconButton
                    label="Extension Options"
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
                      onDismiss();
                      invoke(bridge.openExtensionOptions?.(ext.id));
                    }}
                  >
                    <SlidersHorizontalIcon size={14} />
                  </IconButton>

                  <IconButton
                    label="Remove Extension"
                    aria-label={`Remove ${ext.name}`}
                    tone="destructive"
                    onClick={() =>
                      void runExtensionMutation(
                        bridge.removeExtension
                          ? () => bridge.removeExtension!(ext.id)
                          : undefined,
                      )
                    }
                  >
                    <Trash2Icon size={14} />
                  </IconButton>

                  <Switch
                    checked={ext.enabled}
                    aria-label={`${ext.enabled ? 'Disable' : 'Enable'} ${ext.name}`}
                    title={ext.enabled ? 'Disable extension' : 'Enable extension'}
                    onCheckedChange={(checked) =>
                      void runExtensionMutation(
                        bridge.setExtensionEnabled
                          ? () => bridge.setExtensionEnabled!(ext.id, checked)
                          : undefined,
                      )
                    }
                  />
                </div>
              </div>
            );
          })
        )}
      </div>
    </PopoverSurface>
  );
}

export function ExtensionsControl({
  extensions,
  bridge,
  placement,
  managerOpen,
}: ExtensionsControlProps) {
  const useNativeTopLayer = typeof bridge.toggleExtensionsManager === 'function';
  const [localOpen, setLocalOpen] = useState(false);
  const [fetchedExtensions, setFetchedExtensions] = useState<ExtensionItemSnapshot[]>([]);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverNodeRef = useRef<HTMLDivElement | null>(null);
  const [popoverStyle, setPopoverStyle] = useState<CSSProperties | null>(null);

  const setPopoverNode = useCallback((node: HTMLDivElement | null): void => {
    popoverNodeRef.current = node;
  }, []);

  const dismissLocalPopover = useCallback((): void => {
    setLocalOpen(false);
  }, []);

  const open = useNativeTopLayer ? Boolean(managerOpen) : localOpen;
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
    if (open && !useNativeTopLayer && bridge.listExtensions) {
      void refreshFromBridge();
    }
  }, [open, useNativeTopLayer, bridge]);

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
      setPopoverStyle(
        computeExtensionsPopoverStyle(
          {
            x: Math.round(rect.left),
            y: Math.round(rect.top),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          },
          placement,
          window.innerWidth,
          window.innerHeight,
        ),
      );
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

  const handleToggleManager = (): void => {
    if (useNativeTopLayer) {
      const rect = triggerRef.current?.getBoundingClientRect();
      invoke(
        bridge.toggleExtensionsManager?.(
          rect
            ? {
                x: Math.round(rect.left),
                y: Math.round(rect.top),
                width: Math.round(rect.width),
                height: Math.round(rect.height),
              }
            : undefined,
          placement,
        ),
      );
      return;
    }
    setLocalOpen((prev) => !prev);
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
                <IconButton
                  key={ext.id}
                  className="tilde-ext-action-btn"
                  label={label}
                  title={label}
                  onClick={(event) => handleOpenPopup(ext, event)}
                >
                  <span className="tilde-ext-action-btn__icon">
                    <ExtensionGlyph ext={ext} size={iconSize} />
                  </span>
                  {badgeText ? (
                    <span className="tilde-ext-badge">
                      {badgeText.slice(0, 4)}
                    </span>
                  ) : null}
                </IconButton>
              );
            })}
          </div>
        ) : placement === 'side' ? (
          <span className="extensions-toolbar__empty-label">Extensions</span>
        ) : null}

        {placement === 'side' ? <div className="extensions-toolbar__spacer" /> : null}

        <IconButton
          ref={triggerRef}
          className="tilde-ext-overflow-btn"
          active={open}
          label="Extensions"
          title={
            items.length > 0
              ? `Extensions (${enabledCount} enabled)`
              : 'Extensions'
          }
          aria-expanded={open}
          aria-haspopup="dialog"
          onClick={handleToggleManager}
        >
          <PuzzleIcon size={16} />
        </IconButton>

        {placement === 'top' ? (
          <span className="extensions-toolbar__divider" aria-hidden="true" />
        ) : null}
      </div>

      {!useNativeTopLayer && localOpen && popoverStyle && typeof document !== 'undefined'
        ? createPortal(
            <ExtensionsManagerPopover
              items={items}
              bridge={bridge}
              popoverStyle={popoverStyle}
              popoverRef={setPopoverNode}
              onAfterRefresh={extensions === undefined ? refreshFromBridge : undefined}
              onDismiss={dismissLocalPopover}
            />,
            document.body,
          )
        : null}
    </>
  );
}

/**
 * Standalone top-layer host (`index.html#extensions-manager`) mounted above
 * all live pane WebContentsViews so the Extensions Manager popover is never
 * occluded by native Chromium web views.
 */
export function ExtensionsManagerHostApp() {
  const bridge = getShellBridge();
  const [state, setState] = useState<WorkspaceSnapshot | null>(null);
  const [viewport, setViewport] = useState(() => ({
    width: typeof window !== 'undefined' ? window.innerWidth : 1200,
    height: typeof window !== 'undefined' ? window.innerHeight : 800,
  }));

  useLayoutEffect(() => {
    tagDocumentRuntime();
    document.documentElement.dataset.surface = 'extensions-manager';
  }, []);

  useEffect(() => {
    let alive = true;
    bridge
      .getState()
      .then((next) => {
        if (alive) setState(next);
      })
      .catch(() => undefined);
    const unsubscribe = bridge.onStateChange((next) => {
      if (alive) setState(next);
    });
    const handleResize = (): void => {
      setViewport({ width: window.innerWidth, height: window.innerHeight });
    };
    window.addEventListener('resize', handleResize);
    return () => {
      alive = false;
      unsubscribe();
      window.removeEventListener('resize', handleResize);
    };
  }, [bridge]);

  const resolvedTheme = state?.resolvedTheme;
  useEffect(() => {
    return syncDocumentTheme(resolvedTheme);
  }, [resolvedTheme]);

  const manager = state?.extensionsManager;
  const open = Boolean(manager?.open);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        invoke(bridge.closeExtensionsManager?.());
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open, bridge]);

  if (!open || !manager) {
    return null;
  }

  const popoverStyle = computeExtensionsPopoverStyle(
    manager.anchorRect,
    manager.placement,
    viewport.width,
    viewport.height,
  );

  return (
    <div
      className="ext-manager-backdrop"
      onPointerDown={() => invoke(bridge.closeExtensionsManager?.())}
    >
      <ExtensionsManagerPopover
        items={state?.extensions ?? []}
        bridge={bridge}
        popoverStyle={popoverStyle}
        onDismiss={() => invoke(bridge.closeExtensionsManager?.())}
        pendingExtensionInstall={state?.pendingExtensionInstall ?? null}
      />
    </div>
  );
}
