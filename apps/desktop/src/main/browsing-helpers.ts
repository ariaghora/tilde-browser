/**
 * Pure, Electron-runtime-free helpers for daily-driver web browsing ergonomics:
 * - Popup / `target="_blank"` classification (split vs tab vs OAuth modal)
 * - Native macOS pane context menu template construction
 * - Per-pane zoom stepping and Chromium zoom-level conversion
 * - Top-layer Find in Page overlay bounds computation
 *
 * Kept free of top-level `electron` value imports so both Electron main and
 * pure Node unit tests can import and verify every rule directly.
 */

import type { ContextMenuParams, MenuItemConstructorOptions } from 'electron';
import type { PaneSnapshot, Rect } from '../shared/contract';
import type {
  ChromeContextMenuOnClickData,
  ResolvedChromeContextMenuItem,
} from './extensions/chrome-context-menus';
import { isWebUrl } from './url';

/** Standard browser zoom factors (1.0 = 100%). */
export const ZOOM_FACTORS: readonly number[] = [
  0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0,
];

export const MIN_ZOOM_FACTOR = ZOOM_FACTORS[0]!;
export const MAX_ZOOM_FACTOR = ZOOM_FACTORS[ZOOM_FACTORS.length - 1]!;

export function clampZoomFactor(factor: number): number {
  if (!Number.isFinite(factor) || factor <= 0) return 1.0;
  const clamped = Math.min(MAX_ZOOM_FACTOR, Math.max(MIN_ZOOM_FACTOR, factor));
  return Math.round(clamped * 100) / 100;
}

export function stepZoomFactor(current: number, direction: 'in' | 'out'): number {
  const normalized = clampZoomFactor(current);
  if (direction === 'in') {
    for (const step of ZOOM_FACTORS) {
      if (step > normalized + 0.005) return step;
    }
    return MAX_ZOOM_FACTOR;
  }
  for (let i = ZOOM_FACTORS.length - 1; i >= 0; i -= 1) {
    const step = ZOOM_FACTORS[i]!;
    if (step < normalized - 0.005) return step;
  }
  return MIN_ZOOM_FACTOR;
}

/** Converts a linear zoom factor (1.0 = 100%) to Chromium's logarithmic zoom level (`1.2 ^ level = factor`). */
export function zoomFactorToLevel(factor: number): number {
  const clamped = clampZoomFactor(factor);
  if (Math.abs(clamped - 1.0) < 0.001) return 0;
  return Math.log(clamped) / Math.log(1.2);
}

/** Smooth macOS trackpad pinch-to-zoom visual viewport limits for live web panes. */
export const WEB_PANE_VISUAL_ZOOM_MIN = 1;
export const WEB_PANE_VISUAL_ZOOM_MAX = 5;

/** Locked visual zoom limits for Tilde shell chrome, overlays, and DevTools views. */
export const LOCKED_VISUAL_ZOOM_MIN = 1;
export const LOCKED_VISUAL_ZOOM_MAX = 1;

export interface VisualZoomLevelLimits {
  readonly min: number;
  readonly max: number;
}

export interface VisualZoomWebContentsLike {
  isDestroyed?(): boolean;
  setVisualZoomLevelLimits?(minimumLevel: number, maximumLevel: number): Promise<void> | void;
}

/**
 * Resolves visual pinch-to-zoom limits:
 * - Live web panes (and web popups): `(1, 5)` for smooth compositor pinch-to-zoom.
 * - DevTools panes and Tilde shell/overlay views: `(1, 1)` strictly unzoomable.
 */
export function resolveVisualZoomLevelLimits(isDevToolsOrShell = false): VisualZoomLevelLimits {
  return isDevToolsOrShell
    ? { min: LOCKED_VISUAL_ZOOM_MIN, max: LOCKED_VISUAL_ZOOM_MAX }
    : { min: WEB_PANE_VISUAL_ZOOM_MIN, max: WEB_PANE_VISUAL_ZOOM_MAX };
}

/**
 * Safely applies Chromium's `setVisualZoomLevelLimits(min, max)` to `wc`.
 * Swallows pre-navigation / disposed-frame Promise rejections so callers can
 * apply limits eagerly on creation as well as on every `did-navigate` / `dom-ready`.
 */
export function applyPaneVisualZoomLimits(
  wc: VisualZoomWebContentsLike | null | undefined,
  isDevToolsHost = false,
): VisualZoomLevelLimits {
  const limits = resolveVisualZoomLevelLimits(isDevToolsHost);
  if (!wc || wc.isDestroyed?.() || typeof wc.setVisualZoomLevelLimits !== 'function') {
    return limits;
  }
  try {
    const result = wc.setVisualZoomLevelLimits(limits.min, limits.max);
    if (result && typeof (result as Promise<void>).catch === 'function') {
      (result as Promise<void>).catch(() => undefined);
    }
  } catch {
    // ignore if RenderFrameHost is transitioning or disposed
  }
  return limits;
}

/**
 * Resets any active compositor pinch-to-zoom (`visualViewport.scale`) back to `1.0`
 * without leaving pinch-to-zoom disabled: clamps limits to `(1, 1)` and restores
 * `(1, 5)` for live web panes once settled.
 */
export function resetPaneVisualZoom(
  wc: VisualZoomWebContentsLike | null | undefined,
  isDevToolsHost = false,
): void {
  if (!wc || wc.isDestroyed?.() || typeof wc.setVisualZoomLevelLimits !== 'function') {
    return;
  }
  if (isDevToolsHost) {
    applyPaneVisualZoomLimits(wc, true);
    return;
  }
  try {
    const clampResult = wc.setVisualZoomLevelLimits(
      LOCKED_VISUAL_ZOOM_MIN,
      LOCKED_VISUAL_ZOOM_MAX,
    );
    if (clampResult && typeof (clampResult as Promise<void>).then === 'function') {
      (clampResult as Promise<void>)
        .then(() => {
          if (!wc.isDestroyed?.()) {
            applyPaneVisualZoomLimits(wc, false);
          }
        })
        .catch(() => {
          if (!wc.isDestroyed?.()) {
            applyPaneVisualZoomLimits(wc, false);
          }
        });
    } else {
      applyPaneVisualZoomLimits(wc, false);
    }
  } catch {
    applyPaneVisualZoomLimits(wc, false);
  }
}

export type LinkOpenDefaultMode = 'split' | 'tab';

export type WindowOpenDecision =
  | { kind: 'block' }
  | { kind: 'allow-popup'; width: number; height: number }
  | { kind: 'route'; target: 'split' | 'tab'; url: string };

const OAUTH_HOST_PATTERNS = [
  /^accounts\.google\.com$/i,
  /^appleid\.apple\.com$/i,
  /^login\.microsoftonline\.com$/i,
  /^login\.live\.com$/i,
  /(?:^|\.)auth0\.com$/i,
  /(?:^|\.)okta\.com$/i,
  /^id\.atlassian\.com$/i,
];

const OAUTH_PATH_PATTERN = /\/(?:oauth2?|authorize|auth\/|login\/oauth|openid|sso|saml|signin)/i;

function parsePopupFeatures(features: string | undefined): {
  width?: number;
  height?: number;
  isPopupFlag: boolean;
} {
  if (!features) return { isPopupFlag: false };
  let width: number | undefined;
  let height: number | undefined;
  let isPopupFlag = false;
  for (const part of features.split(',')) {
    const [rawKey, rawVal] = part.split('=').map((s) => s.trim().toLowerCase());
    if (!rawKey) continue;
    if (rawKey === 'width' || rawKey === 'innerwidth') {
      const parsed = Number(rawVal);
      if (Number.isFinite(parsed) && parsed > 0) width = parsed;
    } else if (rawKey === 'height' || rawKey === 'innerheight') {
      const parsed = Number(rawVal);
      if (Number.isFinite(parsed) && parsed > 0) height = parsed;
    } else if (
      (rawKey === 'popup' || rawKey === 'dialog' || rawKey === 'menubar' || rawKey === 'toolbar') &&
      (rawVal === undefined || rawVal === 'yes' || rawVal === '1' || rawVal === 'true' || rawVal === 'no' || rawVal === '0')
    ) {
      if (rawKey === 'popup' || rawKey === 'dialog') {
        if (rawVal !== 'no' && rawVal !== '0') isPopupFlag = true;
      } else if (rawVal === 'no' || rawVal === '0') {
        isPopupFlag = true;
      }
    }
  }
  return { width, height, isPopupFlag };
}

function isLikelyAuthPopupUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (OAUTH_HOST_PATTERNS.some((pattern) => pattern.test(parsed.hostname))) return true;
    return OAUTH_PATH_PATTERN.test(parsed.pathname);
  } catch {
    return false;
  }
}

/**
 * Classifies an Electron `setWindowOpenHandler` request:
 * - Non-web / unsafe URLs are blocked.
 * - True OAuth / small modal auth popups (`width`/`height` <= 900 or popup features) are allowed
 *   so `window.opener` auth flows work natively.
 * - `background-tab` (`⌘`-click) opens in a new tab.
 * - Regular `target="_blank"` links route into an adjacent split pane (or new tab if user default is `'tab'`).
 */
export function classifyWindowOpenAction(
  details: { url?: string; disposition?: string; features?: string },
  options: { defaultMode?: LinkOpenDefaultMode } = {},
): WindowOpenDecision {
  const targetUrl = typeof details.url === 'string' ? details.url.trim() : '';
  if (!targetUrl || !isWebUrl(targetUrl)) {
    return { kind: 'block' };
  }

  const parsedFeatures = parsePopupFeatures(details.features);
  const hasSmallModalBounds =
    parsedFeatures.width !== undefined &&
    parsedFeatures.height !== undefined &&
    parsedFeatures.width <= 900 &&
    parsedFeatures.height <= 900;
  const looksLikeModalPopup =
    hasSmallModalBounds ||
    (parsedFeatures.isPopupFlag && (details.disposition === 'new-window' || isLikelyAuthPopupUrl(targetUrl))) ||
    (details.disposition === 'new-window' && isLikelyAuthPopupUrl(targetUrl));

  if (looksLikeModalPopup) {
    return {
      kind: 'allow-popup',
      width: Math.max(360, Math.min(900, Math.round(parsedFeatures.width ?? 520))),
      height: Math.max(420, Math.min(900, Math.round(parsedFeatures.height ?? 680))),
    };
  }

  // `⌘`-click in Chromium/Electron emits `background-tab`.
  if (details.disposition === 'background-tab') {
    return { kind: 'route', target: 'tab', url: targetUrl };
  }

  const defaultMode: LinkOpenDefaultMode =
    options.defaultMode ??
    (process.env.TILDE_LINK_OPEN_MODE === 'tab' ? 'tab' : 'split');

  return { kind: 'route', target: defaultMode, url: targetUrl };
}

export interface PaneContextMenuActions {
  canGoBack: boolean;
  canGoForward: boolean;
  /** True when the pane is currently zoomed to fill the workspace. */
  isZoomed?: boolean;
  /** True when native page translation is currently active on the pane. */
  isTranslated?: boolean;
  openLinkInSplitRight(url: string): void;
  openLinkInSplitBelow(url: string): void;
  openLinkInNewTab(url: string): void;
  copyText(text: string): void;
  saveImage(srcUrl: string): void;
  copyImageAt(x: number, y: number): void;
  goBack(): void;
  goForward(): void;
  reload(): void;
  hardReload?(): void;
  inspectElement(x: number, y: number): void;
  openSiteInfo?(): void;
  copyPageUrl?(): void;
  printPage?(): void;
  viewPageSource?(): void;
  toggleZoomPane?(): void;
  duplicatePane?(): void;
  sleepPane?(): void;
  translatePage?(): void;
  revertPageTranslation?(): void;
  /** Optional matching Chrome extension context menu items to append after a divider. */
  extensionMenuItems?: readonly ResolvedChromeContextMenuItem[];
  /** Optional callback invoked when a user clicks an appended extension context menu item. */
  onExtensionMenuItemClick?: (extensionId: string, info: ChromeContextMenuOnClickData) => void;
}

/**
 * Converts resolved `ChromeContextMenusRegistry` items (including nested
 * submenus, checkboxes, radios, separators, and `%s`-interpolated titles) into
 * native Electron `MenuItemConstructorOptions[]`.
 */
export function convertExtensionContextMenuItemsToElectronTemplate(
  items: readonly ResolvedChromeContextMenuItem[],
  onClick?: (extensionId: string, info: ChromeContextMenuOnClickData) => void,
): MenuItemConstructorOptions[] {
  const out: MenuItemConstructorOptions[] = [];
  for (const item of items) {
    if (item.type === 'separator') {
      out.push({ type: 'separator' });
      continue;
    }
    if (item.type === 'submenu' || (Array.isArray(item.submenu) && item.submenu.length > 0)) {
      out.push({
        label: item.label,
        enabled: item.enabled,
        submenu: convertExtensionContextMenuItemsToElectronTemplate(item.submenu ?? [], onClick),
      });
      continue;
    }
    const handleClick = (): void => {
      const info = item.click?.();
      if (info) {
        onClick?.(item.extensionId, info);
      }
    };
    if (item.type === 'checkbox') {
      out.push({
        type: 'checkbox',
        label: item.label,
        enabled: item.enabled,
        checked: Boolean(item.checked),
        click: handleClick,
      });
    } else if (item.type === 'radio') {
      out.push({
        type: 'radio',
        label: item.label,
        enabled: item.enabled,
        checked: Boolean(item.checked),
        click: handleClick,
      });
    } else {
      out.push({
        label: item.label,
        enabled: item.enabled,
        click: handleClick,
      });
    }
  }
  return out;
}

export function buildPaneContextMenuTemplate(
  params: Pick<
    ContextMenuParams,
    'linkURL' | 'mediaType' | 'srcURL' | 'isEditable' | 'selectionText' | 'x' | 'y'
  >,
  actions: PaneContextMenuActions,
): MenuItemConstructorOptions[] {
  const items: MenuItemConstructorOptions[] = [];

  if (params.linkURL && (isWebUrl(params.linkURL) || params.linkURL.startsWith('mailto:'))) {
    const linkUrl = params.linkURL;
    if (isWebUrl(linkUrl)) {
      items.push(
        {
          label: 'Open Link in Split Right',
          click: () => actions.openLinkInSplitRight(linkUrl),
        },
        {
          label: 'Open Link in Split Below',
          click: () => actions.openLinkInSplitBelow(linkUrl),
        },
        {
          label: 'Open Link in New Tab',
          click: () => actions.openLinkInNewTab(linkUrl),
        },
      );
    }
    items.push(
      {
        label: 'Copy Link',
        click: () => actions.copyText(linkUrl),
      },
      { type: 'separator' },
    );
  }

  if (params.mediaType === 'image' && params.srcURL) {
    const srcUrl = params.srcURL;
    items.push(
      {
        label: 'Save Image',
        click: () => actions.saveImage(srcUrl),
      },
      {
        label: 'Copy Image',
        click: () => actions.copyImageAt(params.x, params.y),
      },
      {
        label: 'Copy Image Address',
        click: () => actions.copyText(srcUrl),
      },
      { type: 'separator' },
    );
  }

  if (params.isEditable) {
    items.push(
      { role: 'cut' },
      { role: 'copy' },
      { role: 'paste' },
      { role: 'selectAll' },
      { type: 'separator' },
    );
  } else if (params.selectionText && params.selectionText.trim().length > 0) {
    items.push({ role: 'copy' }, { type: 'separator' });
  }

  items.push(
    { label: 'Back', enabled: actions.canGoBack, click: () => actions.goBack() },
    { label: 'Forward', enabled: actions.canGoForward, click: () => actions.goForward() },
    { label: 'Reload', click: () => actions.reload() },
    ...(actions.hardReload
      ? [{ label: 'Hard Reload', click: () => actions.hardReload?.() }]
      : []),
  );

  const pageItems: MenuItemConstructorOptions[] = [];
  if (actions.openSiteInfo) {
    pageItems.push({
      label: 'Site Info & Clear Site Data',
      click: () => actions.openSiteInfo?.(),
    });
  }
  if (actions.copyPageUrl) {
    pageItems.push({
      label: 'Copy URL',
      click: () => actions.copyPageUrl?.(),
    });
  }
  if (actions.printPage) {
    pageItems.push({
      label: 'Print…',
      click: () => actions.printPage?.(),
    });
  }
  if (actions.viewPageSource) {
    pageItems.push({
      label: 'View Page Source',
      click: () => actions.viewPageSource?.(),
    });
  }
  if (actions.isTranslated && actions.revertPageTranslation) {
    pageItems.push({
      label: 'Show Original Page',
      click: () => actions.revertPageTranslation?.(),
    });
  } else if (actions.translatePage) {
    pageItems.push({
      label: 'Translate Page',
      click: () => actions.translatePage?.(),
    });
  }
  if (pageItems.length > 0) {
    items.push({ type: 'separator' }, ...pageItems);
  }

  const paneItems: MenuItemConstructorOptions[] = [];
  if (actions.toggleZoomPane) {
    paneItems.push({
      label: 'Zoom Pane',
      type: 'checkbox',
      checked: Boolean(actions.isZoomed),
      click: () => actions.toggleZoomPane?.(),
    });
  }
  if (actions.duplicatePane) {
    paneItems.push({
      label: 'Duplicate Pane',
      click: () => actions.duplicatePane?.(),
    });
  }
  if (actions.sleepPane) {
    paneItems.push({
      label: 'Sleep Pane',
      click: () => actions.sleepPane?.(),
    });
  }
  if (paneItems.length > 0) {
    items.push({ type: 'separator' }, ...paneItems);
  }

  items.push(
    { type: 'separator' },
    {
      label: 'Inspect Element',
      click: () => actions.inspectElement(params.x, params.y),
    },
  );

  if (actions.extensionMenuItems && actions.extensionMenuItems.length > 0) {
    const extTemplate = convertExtensionContextMenuItemsToElectronTemplate(
      actions.extensionMenuItems,
      actions.onExtensionMenuItemClick,
    );
    if (extTemplate.length > 0) {
      items.push({ type: 'separator' }, ...extTemplate);
    }
  }

  return items;
}

const FIND_BAR_MAX_WIDTH = 368;
const FIND_BAR_MIN_WIDTH = 232;
const FIND_BAR_HEIGHT = 54;
const FIND_BAR_MARGIN_X = 4;
const FIND_BAR_MARGIN_Y = 2;

/**
 * Computes integral window-coordinate bounds for the floating `#find-bar`
 * `WebContentsView`, anchored top-right inside the target pane's visible area.
 */
export function findBarBoundsFor(
  pane: Pick<PaneSnapshot, 'rect' | 'contentRect'>,
  autoHide: boolean,
  isFloating: boolean,
): Rect {
  const availableWidth = Math.max(0, Math.round(pane.rect.width) - FIND_BAR_MARGIN_X * 2);
  const width = Math.min(FIND_BAR_MAX_WIDTH, Math.max(Math.min(FIND_BAR_MIN_WIDTH, availableWidth), availableWidth));
  const clampedWidth = Math.max(0, Math.min(width, availableWidth));
  const x = Math.round(pane.rect.x + pane.rect.width) - clampedWidth - FIND_BAR_MARGIN_X;
  const topAnchor = autoHide && !isFloating ? pane.rect.y : pane.contentRect.y;
  const y = Math.round(topAnchor) + FIND_BAR_MARGIN_Y;
  const maxHeight = Math.max(0, Math.round(pane.rect.y + pane.rect.height) - y);
  return {
    x: Math.max(0, x),
    y: Math.max(0, y),
    width: clampedWidth,
    height: Math.min(FIND_BAR_HEIGHT, maxHeight),
  };
}
