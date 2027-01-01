/**
 * Multi-WebContentsView pane manager.
 *
 * One WebContentsView per pane, mounted above the full-window chrome
 * WebContentsView only for the panes of the active tab. Inactive tab panes
 * keep their live webContents (history, media, login state) but are detached
 * from the view hierarchy so they consume no compositing or pointer events.
 *
 * Islands are 12 pt rounded (design token `radius.island`). Each pane view
 * covers the pane's `contentRect`, kept 1 px inside the island so the chrome
 * view's 1 px rim is never covered.
 *
 * Electron's `WebContentsView.setBorderRadius(r)` rounds all four corners
 * equally. Corner clipping is therefore governed by a single canonical policy
 * (`resolvePaneCornerClipPlan` / `resolvePaneViewBorderRadius`):
 * - Auto-hide tiled/zoomed panes whose `contentRect` fills the full island
 *   mount directly with `WebContentsView.setBorderRadius(PANE_VIEW_RADIUS)`
 *   (11 pt on all four corners, concentric with the 12 pt island rim).
 * - Floating panes (which always have a visible titlebar) and pinned-header
 *   tiled/zoomed panes (`paneHeaderAutoHide === false`) mount their
 *   `WebContentsView` (`borderRadius = 0`) inside a two-level native `View`
 *   bottom-clip container: an outer `View` locked to `contentRect` (zero
 *   overlap with the titlebar) containing an inner layer-backed `View` shifted
 *   up by `R = 11` with `setBorderRadius(11)`. This keeps the webpage's top
 *   corners razor-sharp 90° squares directly beneath the titlebar while
 *   clipping the bottom-left and bottom-right corners concentrically at 11 pt
 *   so the 1 px island rim is never occluded.
 * - Full-bleed HTML5 fullscreen panes mount directly with `borderRadius = 0`.
 */

import { clipboard, Menu, View, WebContentsView } from 'electron';
import type {
  BaseWindow,
  Certificate,
  ContextMenuParams,
  Session,
  WebContents,
  WebContentsPrintOptions,
} from 'electron';
import {
  IPC_CHANNELS,
  type DevToolsMode,
  type DockDirection,
  type HttpAuthPromptSnapshot as ContractHttpAuthPromptSnapshot,
  type PaneErrorKind as ContractPaneErrorKind,
  type PaneErrorSnapshot as ContractPaneErrorSnapshot,
  type PaneSnapshot,
  type Point,
  type Rect,
  type ResolvedTheme,
  type SiteSecurityState as ContractSiteSecurityState,
  type WorkspaceSnapshot,
} from '../shared/contract';
import {
  chromeExtensionBridgeRegistry,
  isChromeWebStoreOrigin,
  isIsolatedShellSession,
  type ChromeTabInfo,
  type WebStoreManagementEventPayload,
} from './extensions';
import {
  DEFAULT_MEMORY_SAVER_CONFIG,
  MemorySaverScheduler,
  type MemorySaverConfig,
  type SleepCandidatePane,
  type SleepEligibilityOptions,
} from './memory-saver';
import {
  classifySecurityState,
  isCertificateErrorCode,
  PaneResilienceManager,
  type CertificateInfo,
  type HttpAuthCredentials,
  type HttpAuthPromptSnapshot as ResilienceHttpAuthPromptSnapshot,
  type PaneErrorSnapshot as ResiliencePaneErrorSnapshot,
  type PaneResilienceChangeEvent,
  type PaneResilienceSnapshot,
  type SiteSecurityState as ResilienceSiteSecurityState,
} from './pane-resilience';
import {
  applyPaneVisualZoomLimits,
  buildPaneContextMenuTemplate,
  clampZoomFactor,
  classifyWindowOpenAction,
  convertExtensionContextMenuItemsToElectronTemplate,
  LOCKED_VISUAL_ZOOM_MAX,
  LOCKED_VISUAL_ZOOM_MIN,
  MAX_ZOOM_FACTOR,
  MIN_ZOOM_FACTOR,
  resetPaneVisualZoom,
  resolveVisualZoomLevelLimits,
  stepZoomFactor,
  WEB_PANE_VISUAL_ZOOM_MAX,
  WEB_PANE_VISUAL_ZOOM_MIN,
  ZOOM_FACTORS,
  zoomFactorToLevel,
  type LinkOpenDefaultMode,
  type PaneContextMenuActions,
  type VisualZoomLevelLimits,
  type VisualZoomWebContentsLike,
  type WindowOpenDecision,
} from './browsing-helpers';
import {
  hasRecentUserAgentHandoff,
  notifyGoogleAuthPopupOpening,
  prepareWebContentsForUrl,
} from './browser-identity';
import { LAYOUT, type PaneMetadataPatch } from './engine-adapter';
import { resolvePanePresentation } from './html-fullscreen';
import { hostnameOf, isWebUrl } from './url';
import {
  isGooglePasskeyChallengeUrl,
  type WebAuthnFrameLike,
  type WebAuthnManager,
} from './webauthn';
import type {
  PasswordFillPayload,
  PasswordManager,
} from './password-manager';
import type {
  PaneTranslationApplyBatchCommand,
  PaneTranslationBlockInput,
  PaneTranslationBlocksExtractedPayload,
  PaneTranslationExtractSampleCommand,
  PaneTranslationRevertCommand,
  PaneTranslationSampleReport,
  PaneTranslationSetModeCommand,
  PaneTranslationStartCommand,
  PaneTranslationStatusUpdatePayload,
  TranslationService,
} from './translation-service';

const CH_WEBAUTHN_RECHECK = 'tilde:webauthn:recheck';

export {
  applyPaneVisualZoomLimits,
  buildPaneContextMenuTemplate,
  clampZoomFactor,
  classifyWindowOpenAction,
  convertExtensionContextMenuItemsToElectronTemplate,
  LOCKED_VISUAL_ZOOM_MAX,
  LOCKED_VISUAL_ZOOM_MIN,
  MAX_ZOOM_FACTOR,
  MIN_ZOOM_FACTOR,
  resetPaneVisualZoom,
  resolveVisualZoomLevelLimits,
  stepZoomFactor,
  WEB_PANE_VISUAL_ZOOM_MAX,
  WEB_PANE_VISUAL_ZOOM_MIN,
  ZOOM_FACTORS,
  zoomFactorToLevel,
  type LinkOpenDefaultMode,
  type PaneContextMenuActions,
  type VisualZoomLevelLimits,
  type VisualZoomWebContentsLike,
  type WindowOpenDecision,
};

type ContentView = BaseWindow['contentView'];

export const DEVTOOLS_PANE_URL_PREFIX = 'devtools://pane/';

export function makeDevToolsPaneUrl(targetPaneId: string): string {
  return `${DEVTOOLS_PANE_URL_PREFIX}${encodeURIComponent(targetPaneId)}`;
}

export function isDevToolsPaneUrl(url: string | undefined): boolean {
  return typeof url === 'string' && url.startsWith(DEVTOOLS_PANE_URL_PREFIX);
}

function safeWebContentsUrl(wc: WebContents): string {
  try {
    return wc.getURL() || '';
  } catch {
    return '';
  }
}

function safeWebContentsTitle(wc: WebContents): string {
  try {
    return wc.getTitle() || '';
  } catch {
    return '';
  }
}

function isPlaceholderPageTitle(title: string, url: string): boolean {
  const normalized = title.replace(/\s+/g, ' ').trim();
  if (!normalized) return true;
  const lower = normalized.toLowerCase();
  if (lower === 'about:blank' || lower === 'new tab') return true;
  const trimmedUrl = url.trim();
  if (trimmedUrl) {
    if (normalized === trimmedUrl) return true;
    const withoutScheme = trimmedUrl.replace(/^https?:\/\//i, '');
    if (normalized === withoutScheme || normalized === withoutScheme.replace(/\/+$/, '')) {
      return true;
    }
  }
  return false;
}

function resolveLivePageTitle(
  wc: WebContents,
  url: string,
  fallbackToHost: boolean,
): string | undefined {
  const raw = safeWebContentsTitle(wc).replace(/\s+/g, ' ').trim();
  if (raw && !isPlaceholderPageTitle(raw, url)) {
    return raw;
  }
  if (!fallbackToHost) return undefined;
  const trimmedUrl = url.trim();
  if (!trimmedUrl || trimmedUrl.toLowerCase() === 'about:blank') return 'New Tab';
  return hostnameOf(trimmedUrl) || undefined;
}

function safeOriginOf(rawUrl: string | null | undefined): string {
  if (!rawUrl) return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    return parsed.origin && parsed.origin !== 'null' ? parsed.origin : '';
  } catch {
    return '';
  }
}

function sameOrigin(a: string | null | undefined, b: string | null | undefined): boolean {
  const originA = safeOriginOf(a);
  const originB = safeOriginOf(b);
  return Boolean(originA && originB && originA === originB);
}

/**
 * Returns true when `frame` (a `WebFrameMain` or frame descriptor from
 * Electron's `select-webauthn-account` event) belongs to `wc` (either its
 * main frame or any frame in its subtree).
 */
export function matchesWebContentsFrame(
  wc: WebContents | null | undefined,
  frame: WebAuthnFrameLike | null | undefined,
): boolean {
  if (!wc || !frame) return false;
  try {
    if (wc.isDestroyed()) return false;
    const mainFrame = wc.mainFrame;
    if (!mainFrame) return false;
    const topFrame =
      ((frame as { top?: WebAuthnFrameLike | null }).top ?? frame) as WebAuthnFrameLike;
    const matchesOne = (candidate: WebAuthnFrameLike | null | undefined, target: WebAuthnFrameLike): boolean => {
      if (!candidate) return false;
      if (candidate === target) return true;
      if (
        typeof candidate.processId === 'number' &&
        typeof candidate.routingId === 'number' &&
        typeof target.processId === 'number' &&
        typeof target.routingId === 'number' &&
        candidate.processId === target.processId &&
        candidate.routingId === target.routingId
      ) {
        return true;
      }
      if (
        typeof candidate.frameTreeNodeId === 'number' &&
        typeof target.frameTreeNodeId === 'number' &&
        candidate.frameTreeNodeId === target.frameTreeNodeId
      ) {
        return true;
      }
      return false;
    };
    if (matchesOne(mainFrame, frame) || matchesOne(mainFrame, topFrame)) {
      return true;
    }
    const subtree = (mainFrame as { framesInSubtree?: readonly WebAuthnFrameLike[] }).framesInSubtree;
    if (Array.isArray(subtree)) {
      return subtree.some((sub) => matchesOne(sub, frame));
    }
  } catch {
    // ignore destroyed WebContents / frame races
  }
  return false;
}

function parseCertificateValidToMs(validTo: string | number | undefined): number | undefined {
  if (typeof validTo === 'number' && Number.isFinite(validTo)) {
    return validTo;
  }
  if (typeof validTo === 'string' && validTo.trim().length > 0) {
    const parsed = Date.parse(validTo);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function extractCertificateInfo(cert: Certificate | null | undefined): CertificateInfo | null {
  if (!cert) return null;
  const issuer =
    cert.issuerName ||
    cert.issuer?.commonName ||
    cert.issuer?.organizations?.[0] ||
    '';
  const subject =
    cert.subjectName ||
    cert.subject?.commonName ||
    cert.subject?.organizations?.[0] ||
    '';
  const validTo =
    typeof cert.validExpiry === 'number' && Number.isFinite(cert.validExpiry)
      ? Math.round(cert.validExpiry * 1000)
      : '';
  const info: CertificateInfo = {
    issuer,
    subject,
    validTo,
  };
  if (typeof cert.validStart === 'number' && Number.isFinite(cert.validStart)) {
    info.validFrom = Math.round(cert.validStart * 1000);
  }
  if (typeof cert.fingerprint === 'string' && cert.fingerprint.trim().length > 0) {
    info.fingerprint = cert.fingerprint.trim();
  }
  return info;
}

/** Maps a detailed `PaneResilienceManager` security state to the IPC contract `SiteSecurityState`. */
export function mapResilienceSecurityToContract(
  state: ResilienceSiteSecurityState,
  hasCertError = false,
): ContractSiteSecurityState {
  if (hasCertError || state === 'warning') return 'cert-error';
  if (state === 'secure') return 'secure';
  if (state === 'insecure') return 'insecure';
  return 'internal';
}

/** Maps a detailed `PaneResilienceManager` error snapshot to the IPC contract `PaneErrorSnapshot`. */
export function mapResilienceErrorToContract(
  error: ResiliencePaneErrorSnapshot,
): ContractPaneErrorSnapshot {
  let kind: ContractPaneErrorKind;
  switch (error.kind) {
    case 'dns':
      kind = 'dns';
      break;
    case 'ssl':
      kind = 'tls';
      break;
    case 'crash':
      kind = 'crash';
      break;
    case 'offline':
    case 'connection-refused':
    case 'connection-reset':
    case 'timeout':
    case 'too-many-redirects':
      kind = 'network';
      break;
    case 'blocked':
    case 'file-not-found':
      kind = 'http';
      break;
    default:
      kind = 'unknown';
      break;
  }
  return {
    kind,
    code: error.code ?? -1,
    description: error.errorDescription || error.description || error.title,
    url: error.failedUrl,
    canGoBack: error.canGoBack,
    occurredAt: error.timestamp,
  };
}

/** Maps a `PaneResilienceManager` HTTP auth prompt snapshot to the IPC contract shape. */
export function mapHttpAuthPromptToContract(
  prompt: ResilienceHttpAuthPromptSnapshot,
): ContractHttpAuthPromptSnapshot {
  return {
    id: prompt.requestId,
    paneId: prompt.paneId,
    url: prompt.url ?? '',
    host: prompt.host,
    realm: prompt.realm,
    isProxy: prompt.isProxy,
  };
}

/** Builds a Chromium `view-source:` URL for inspectable web/file URLs, or `null` when unsupported. */
export function buildViewSourceUrl(rawUrl: string | null | undefined): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (/^view-source:/i.test(trimmed) || isDevToolsPaneUrl(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    if (protocol !== 'http:' && protocol !== 'https:' && protocol !== 'file:') {
      return null;
    }
    return `view-source:${trimmed}`;
  } catch {
    return null;
  }
}

export interface PaneNavigationEvent {
  paneId: string;
  type: 'navigate' | 'title' | 'favicon';
  url: string;
  title?: string;
  faviconUrl?: string;
}

export interface PaneWebNavigationEvent {
  kind:
    | 'will-navigate'
    | 'did-start-navigation'
    | 'did-navigate'
    | 'dom-ready'
    | 'did-finish-load'
    | 'did-fail-load'
    | 'did-navigate-in-page';
  paneId: string;
  tabId: number;
  url: string;
  isMainFrame: boolean;
  isInPlace?: boolean;
  frameProcessId?: number;
  frameRoutingId?: number;
  processId?: number;
  errorCode?: number;
  errorDescription?: string;
  timeStamp: number;
}

export interface PaneFoundInPageResult {
  requestId: number;
  activeMatchOrdinal: number;
  matches: number;
  finalUpdate: boolean;
}

export interface PaneCertificateErrorDetails {
  url: string;
  error: string;
  certificate: CertificateInfo | null;
  isMainFrame: boolean;
}

export interface PaneSecuritySummary {
  paneId: string;
  url: string;
  origin: string;
  host: string;
  /** Contract-aligned transport security state (`'secure' | 'insecure' | 'internal' | 'cert-error'`). */
  securityState: ContractSiteSecurityState;
  /** Detailed resilience-engine security classification (`'secure' | 'warning' | 'insecure' | 'local' | 'internal'`). */
  resilienceSecurityState: ResilienceSiteSecurityState;
  certificate: CertificateInfo | null;
  certificateIssuer?: string;
  certificateSubject?: string;
  certificateValidTo?: number;
  certificateError?: string;
  loadError: ResiliencePaneErrorSnapshot | null;
  error: ContractPaneErrorSnapshot | null;
  loadProgress: number;
  isSleeping: boolean;
}

export interface SleepingPaneSnapshot {
  paneId: string;
  url: string;
  title: string;
  faviconUrl?: string;
  zoomFactor: number;
  isMuted: boolean;
  sleptAt: number;
}

export interface PaneActivityState {
  paneId: string;
  tabId: string;
  url: string;
  title: string;
  faviconUrl?: string;
  isActivePane: boolean;
  isFocused: boolean;
  isVisibleInActiveTab: boolean;
  isAudible: boolean;
  isMuted: boolean;
  isLoading: boolean;
  isHtmlFullScreen: boolean;
  isPinnedTab: boolean;
  isFloating: boolean;
  isSleeping: boolean;
  hasDevTools: boolean;
  lastActiveAt: number;
}

export interface PaneViewCallbacks {
  onMetadata(paneId: string, patch: PaneMetadataPatch): void;
  onRequestNewTab(url: string): void;
  onRequestSplit?(paneId: string, direction: DockDirection, url: string): void;
  onFocus(paneId: string): void;
  /** Native main-process pointer/mouse down inside a mounted pane WebContentsView. */
  onPointerDown?(paneId: string): void;
  onWebContentsCreated?(paneId: string, webContents: WebContents): void;
  /** The sampled background colour of a pane's page changed. */
  onPageBackground?(paneId: string): void;
  /** Navigation, title, or favicon event for persistent browsing history. */
  onNavigationEvent?(event: PaneNavigationEvent): void;
  /** Chromium `found-in-page` result update for active Find in Page sessions. */
  onFoundInPage?(paneId: string, result: PaneFoundInPageResult): void;
  /** Per-pane zoom factor changed (1.0 = 100%). */
  onZoomChange?(paneId: string, zoomFactor: number): void;
  /** Context-menu "Inspect Element" requested for `paneId` at `(x, y)`. */
  onInspectElement?(paneId: string, x: number, y: number): void;
  /** DevTools open state changed for `paneId` (companion-split or detached). */
  onDevToolsStateChange?(paneId: string, open: boolean, mode: DevToolsMode | null): void;
  /** Requests closing a companion DevTools pane when its target pane or DevTools closes. */
  onRequestClosePane?(paneId: string): void;
  /** Per-pane HTML5 fullscreen (`Element.requestFullscreen()`) entered or exited. */
  onHtmlFullScreenChange?(paneId: string, entering: boolean): void;
  /** Link hover URL (`update-target-url`) changed for a pane, or cleared (`null`). */
  onHoverUrlChange?(paneId: string | null, url: string | null): void;
  /** Normalized load progress (`0..1`) updated for a pane. */
  onLoadProgress?(paneId: string, progress: number): void;
  /** Load error (`did-fail-load`) or renderer crash (`render-process-gone`) updated for a pane. */
  onLoadError?(
    paneId: string,
    error: ResiliencePaneErrorSnapshot | null,
    contractError: ContractPaneErrorSnapshot | null,
  ): void;
  /** Renderer process exited unexpectedly (`render-process-gone`). */
  onRenderProcessGone?(
    paneId: string,
    error: ResiliencePaneErrorSnapshot,
    details: { reason: string; exitCode: number },
  ): void;
  /**
   * TLS certificate error observed on a pane. Return `true` only to explicitly
   * override and trust the certificate; otherwise Chromium rejects it by default.
   */
  onCertificateError?(
    paneId: string,
    details: PaneCertificateErrorDetails,
  ): boolean | void;
  /** TLS / URL security state or certificate summary changed for a pane. */
  onSecurityStateChange?(paneId: string, summary: PaneSecuritySummary): void;
  /** HTTP Basic/Digest/Proxy authentication challenge (`login`) queued for a pane. */
  onHttpAuthRequest?(
    paneId: string,
    prompt: ResilienceHttpAuthPromptSnapshot,
    contractPrompt: ContractHttpAuthPromptSnapshot,
  ): void;
  /** Low-level state change emitted by `PaneResilienceManager`. */
  onResilienceChange?(event: PaneResilienceChangeEvent): void;
  /** Custom handler for opening `view-source:` URLs (defaults to split right / new tab). */
  onRequestViewSource?(paneId: string, sourceUrl: string): void;
  /** Memory Saver discarded (slept) or woke a pane's backing `WebContentsView`. */
  onPaneSleepChange?(
    paneId: string,
    isSleeping: boolean,
    sleepingSnapshot: SleepingPaneSnapshot | null,
  ): void;
  /** Activity signals (active/audible/focused/fullscreen/pinned) updated for Memory Saver. */
  onPaneActivityChange?(paneId: string, activity: PaneActivityState): void;
  /** Context-menu "Site Info & Clear Site Data" requested for `paneId`. */
  onOpenSiteInfo?(paneId: string): void;
  /** Context-menu "Copy URL" requested for `paneId`. */
  onCopyPaneUrl?(paneId: string): void;
  /** Context-menu "Print…" requested for `paneId`. */
  onPrintPane?(paneId: string): void;
  /** Context-menu "Zoom Pane" requested for `paneId`. */
  onToggleZoomPane?(paneId: string): void;
  /** Context-menu "Duplicate Pane" requested for `paneId`. */
  onDuplicatePane?(paneId: string): void;
  /** Context-menu "Sleep Pane" requested for `paneId`. */
  onSleepPane?(paneId: string): void;
  /** Context-menu "Translate Page" requested for `paneId`. */
  onTranslatePane?(paneId: string): void;
  /** Context-menu "Show Original Page" requested for `paneId`. */
  onRevertPaneTranslation?(paneId: string): void;
  /** Optional resolver returning the `ChromeTabInfo` for `paneId` (used for `chrome.contextMenus.onClicked`). */
  getChromeTabInfo?(paneId: string): ChromeTabInfo | null;
  /** Optional `chrome.webNavigation` lifecycle callback emitted for browsing pane navigations. */
  onWebNavigationEvent?(paneId: string, event: PaneWebNavigationEvent): void;
}

export interface PaneViewManagerOptions {
  contentView: ContentView;
  userAgent: string;
  /** Profile browsing Electron session (`session.defaultSession` or `session.fromPartition('persist:profile-' + id)`). */
  session?: Session;
  panePreloadPath?: string;
  callbacks: PaneViewCallbacks;
  log?: (message: string) => void;
  /** Optional externally managed `PaneResilienceManager` instance. */
  resilience?: PaneResilienceManager;
  /** Optional externally managed `MemorySaverScheduler` instance. */
  memorySaver?: MemorySaverScheduler;
  /** Initial Memory Saver configuration when `PaneViewManager` creates its own scheduler. */
  memorySaverConfig?: MemorySaverConfig;
  /** Optional Memory Saver sweep interval (ms) when creating an internal scheduler. */
  memorySaverSweepIntervalMs?: number;
  /** Optional clock for deterministic timestamps (defaults to `Date.now`). */
  now?: () => number;
  /** Initial resolved window theme (`'dark' | 'light'`) for blank and DevTools pane canvases. */
  resolvedTheme?: ResolvedTheme;
  /** Initial default page zoom factor (`1.0` = 100%) applied to panes without a manual override. */
  defaultZoomFactor?: number;
  /** Optional shared `WebAuthnManager` for non-hanging fallback guard and lifecycle cancellation. */
  webAuthnManager?: WebAuthnManager;
  /** Optional profile-scoped `PasswordManager` for lifecycle cancellation on navigation/close. */
  passwordManager?: PasswordManager;
  /** Initial enabled state propagated to pane preloads (`IPC_CHANNELS.pane.passwordSetEnabled`). */
  passwordManagerEnabled?: boolean;
  /** Optional shared `TranslationService` for native on-device page translation relay & lifecycle resets. */
  translationService?: TranslationService;
}

export interface PaneViewSyncOptions {
  /** Every pane id still open across all tabs (used to dispose closed panes). */
  openPaneIds: Set<string>;
  /** Pane currently occupying full-bleed HTML5 fullscreen, if any. */
  htmlFullScreenPaneId?: string | null;
  /** Current window content dimensions `{ width, height }` for full-bleed fullscreen sizing. */
  windowContentSize?: { width: number; height: number };
  /** Optional set of pinned tab IDs so Memory Saver protects panes in pinned tabs. */
  pinnedTabIds?: ReadonlySet<string>;
  /** Optional paneId -> tabId mapping for background tabs across the window. */
  paneTabMap?: ReadonlyMap<string, string>;
}

export interface PaneViewCapabilities {
  borderRadiusSupported: boolean;
  borderRadiusApplied: boolean;
  borderRadiusRadius: number;
  setVisibleSupported: boolean;
  viewCount: number;
  sleepingCount: number;
}

export interface PaneDevToolsState {
  open: boolean;
  mode: DevToolsMode | null;
  companionPaneId?: string;
}

interface DevToolsSessionRecord {
  targetPaneId: string;
  mode: DevToolsMode;
  companionPaneId?: string;
}

interface PaneViewRecord {
  paneId: string;
  view: WebContentsView;
  /**
   * Two-level native `View` container used in `bottom-only` corner-clip mode:
   *   contentView -> bottomClipOuter (bounds = contentRect, never overlaps titlebar)
   *               -> bottomClipInner (bounds = {0, -R, w, h+R}, layer-backed, mask radius R)
   *               -> view (bounds = {0, R, w, h}, borderRadius = 0 -> sharp top, rounded bottom)
   */
  bottomClipOuter: View | null;
  bottomClipInner: View | null;
  bottomClipInnerAppliedSize: { width: number; height: number } | null;
  bottomClipInnerAppliedRadius: number | null;
  appliedCornerClipMode: PaneCornerClipMode;
  appliedBottomBorderRadius: number | null;
  /**
   * Last `pane.url` value consumed from a controller snapshot (`ensureRecord` /
   * `sync`) or pushed back to the controller via `emitPaneMetadataWithUrl`.
   * `sync()` compares `pane.url` ONLY against `lastSnapshotUrl` so in-flight
   * redirects or resilience refresh ticks can never re-trigger `loadUrl()`.
   */
  lastSnapshotUrl: string | null;
  /**
   * Latest URL requested or observed in Chromium for this view (`loadUrl`,
   * redirects, commits, settled finish). Used for fallback reporting (`retryPane`,
   * `did-fail-load`, `viewPaneSource`, `getPaneSecuritySummary`, `about:blank`
   * filtering) — NEVER compared against `pane.url` in `sync()`.
   */
  requestedUrl: string | null;
  appliedBounds: Rect | null;
  appliedBorderRadius: number | null;
  appliedBackgroundColor: string | null;
  mounted: boolean;
  pageBackground: string | null;
  zoomFactor: number;
  /** True when the user explicitly zoomed this pane away from `defaultZoomFactor`. */
  hasCustomZoom: boolean;
  isDevToolsHost: boolean;
  isHtmlFullScreen: boolean;
  disposing: boolean;
  lastCertificateError: string | null;
  lastCertificateErrorUrl: string | null;
  lastTitle: string;
  lastFaviconUrl?: string;
}

/** Reads the colour a page paints behind its content. Runs in the page. */
const PAGE_BACKGROUND_SCRIPT = `(() => {
  const clear = (c) => !c || c === 'transparent' || /,\\s*0\\)$/.test(c) || /\\/\\s*0\\)$/.test(c);
  const read = (el) => (el ? getComputedStyle(el).backgroundColor : '');
  const body = read(document.body);
  if (!clear(body)) return body;
  const root = read(document.documentElement);
  if (!clear(root)) return root;
  const dark = matchMedia('(prefers-color-scheme: dark)').matches &&
    /dark/.test(getComputedStyle(document.documentElement).colorScheme || '');
  return dark ? '#121212' : '#ffffff';
})()`;

/** Only plain CSS colour values are passed on to the shell stylesheet. */
const CSS_COLOR_PATTERN =
  /^(?:#[0-9a-f]{3,8}|(?:rgba?|hsla?|oklch|oklab|lab|lch|color)\([\w\s.,%/+-]+\))$/i;

interface GuardedView {
  setBorderRadius?: (radius: number) => void;
  setBackgroundColor?: (color: string) => void;
  setBackgroundBlur?: (blurRadius: number) => void;
  setVisible?: (visible: boolean) => void;
}

/** Margin kept free on the left, right and bottom of a pane view for the island rim. */
export const PANE_VIEW_RIM_INSET = 1;

/** Corner radius of a pane view, concentric with the island corners. */
export const PANE_VIEW_RADIUS = Math.max(0, LAYOUT.islandRadius - PANE_VIEW_RIM_INSET);

/**
 * Standard W3C / Chromium base document canvas for real web pages (`http:`,
 * `https:`, `file:`, `data:`, `chrome-extension:`, etc.) in BOTH dark and light
 * shell themes. Sites that opt into dark mode via CSS or `<meta name="color-scheme">`
 * still render natively dark regardless of `#ffffff` base background; unthemed
 * sites (such as Hacker News or plain text/HTML docs) get a standard white canvas.
 */
export const WEB_PAGE_BASE_BACKGROUND_COLOR = '#ffffff';

/** Default opaque dark island background used behind `about:blank` pane views in dark mode. */
export const PANE_VIEW_BACKGROUND_COLOR = '#16171a';

/** Returns the theme-matched `--color-island` background for empty `about:blank` panes. */
export function resolveBlankPaneBackgroundColor(theme: ResolvedTheme): string {
  return theme === 'light' ? '#f7f7f9' : '#16171a';
}

/** Returns the theme-matched background color for DevTools companion panes. */
export function resolveDevToolsBackgroundColor(theme: ResolvedTheme): string {
  return theme === 'light' ? '#f7f7f9' : '#1e1f22';
}

/**
 * Resolves the canonical Chromium `WebContentsView.setBackgroundColor()` value
 * for a pane:
 * - DevTools companion hosts use the theme-matched DevTools backdrop.
 * - Empty / `about:blank` panes use `--color-island` so newly opened blank panes
 *   blend seamlessly into shell chrome without flashing bright white in dark mode.
 * - All real web pages (`http:`, `https:`, `file:`, `data:`, `chrome-extension:`,
 *   etc.) always receive `WEB_PAGE_BASE_BACKGROUND_COLOR` (`#ffffff`).
 */
export function resolvePaneViewBackgroundColor(
  url: string,
  theme: ResolvedTheme,
  isDevToolsHost?: boolean,
): string {
  if (isDevToolsHost || isDevToolsPaneUrl(url)) {
    return resolveDevToolsBackgroundColor(theme);
  }
  const normalized = typeof url === 'string' ? url.trim().toLowerCase() : '';
  if (!normalized || normalized === 'about:blank') {
    return resolveBlankPaneBackgroundColor(theme);
  }
  return WEB_PAGE_BASE_BACKGROUND_COLOR;
}

export interface PaneBorderRadiusContext {
  /** True when the pane is floating (floating panes always render a visible titlebar). */
  isFloating: boolean;
  /** True when tiled pane titlebars auto-hide; false when pinned. */
  paneHeaderAutoHide: boolean;
  /** True when this pane is occupying full-bleed HTML5 fullscreen. */
  isHtmlFullScreen?: boolean;
  /**
   * Optional pane geometry. When `Math.round(contentRect.y) > Math.round(rect.y)`,
   * the web view sits below a visible titlebar and must use square (`0`) corners.
   */
  pane?: Pick<PaneSnapshot, 'rect' | 'contentRect'>;
  /** Concentric island radius applied when the web view fills all four outer corners. */
  islandRadius?: number;
}

/** Corner clipping mode applied to a pane's native view hierarchy. */
export type PaneCornerClipMode = 'all-corners' | 'bottom-only' | 'none';

/** Canonical corner clipping plan for a pane view. */
export interface PaneCornerClipPlan {
  mode: PaneCornerClipMode;
  /** Concentric corner radius in DIP (`0` when `mode === 'none'`, otherwise `11`). */
  radius: number;
}

/**
 * Minimum width/height required by Chromium's `RoundedRectCutoutPathBuilder`
 * inside Electron's `View::ApplyBorderRadius()`. Shrinking a layer-backed
 * masked `View` below 32 px would clear its clip path to an empty `SkPath`,
 * masking the subtree out; below this threshold we fall back to direct mount.
 */
export const BOTTOM_CLIP_MIN_DIMENSION = 32;

export interface BottomClipGeometry {
  /** Outer container bounds in window content coordinates (exact `contentRect`). */
  outerBounds: Rect;
  /** Inner layer-backed mask view bounds relative to `outerBounds`. */
  innerBounds: Rect;
  /** Child `WebContentsView` bounds relative to `innerBounds`. */
  webViewBounds: Rect;
  /** Applied bottom corner radius in DIP. */
  radius: number;
}

/**
 * True when `bounds` and `radius` satisfy Chromium's `View::ApplyBorderRadius`
 * constraints (`width >= 32`, `height + radius >= 32`, and at least `2 * radius`
 * on both axes).
 */
export function canUseBottomClipForBounds(bounds: Rect, radius: number): boolean {
  const r = Math.max(0, Math.round(radius));
  const width = Math.round(bounds.width);
  const height = Math.round(bounds.height);
  const innerHeight = height + r;
  return (
    r > 0 &&
    height > 0 &&
    width >= BOTTOM_CLIP_MIN_DIMENSION &&
    innerHeight >= BOTTOM_CLIP_MIN_DIMENSION &&
    width >= r * 2 &&
    innerHeight >= r * 2
  );
}

/**
 * Computes the exact two-level native `View` geometry for bottom-only corner
 * clipping:
 * - `outerBounds` equals the pane's inset `contentRect` so titlebar hit-testing
 *   above `contentRect.y` is never touched.
 * - `innerBounds` shifts up by `radius` (`y = -radius`, `height = h + radius`)
 *   so its top rounded arcs sit above the webpage while its bottom arcs align
 *   flush with the bottom of the webpage.
 * - `webViewBounds` sits at `{ x: 0, y: radius, width, height }` so the webpage
 *   occupies exact `contentRect` window coordinates with sharp 90° top corners
 *   and 11 px concentrically clipped bottom corners.
 */
export function computeBottomClipGeometry(bounds: Rect, radius: number): BottomClipGeometry {
  const r = Math.max(0, Math.round(radius));
  const width = Math.max(0, Math.round(bounds.width));
  const height = Math.max(0, Math.round(bounds.height));
  return {
    outerBounds: { x: Math.round(bounds.x), y: Math.round(bounds.y), width, height },
    innerBounds: { x: 0, y: -r, width, height: height + r },
    webViewBounds: { x: 0, y: r, width, height },
    radius: r,
  };
}

/**
 * Canonical corner-clipping policy for every pane view:
 * - HTML5 fullscreen panes: `'none'` (0 px full-bleed).
 * - Floating panes or pinned-header tiled/zoomed panes (any pane with a visible
 *   titlebar above `contentRect`): `'bottom-only'` (sharp 90° top corners below
 *   the titlebar, concentric 11 px rounded bottom corners inside the 1 px rim).
 * - Auto-hide tiled/zoomed panes filling the entire island: `'all-corners'`
 *   (concentric 11 px radius on all four corners).
 */
export function resolvePaneCornerClipPlan(context: PaneBorderRadiusContext): PaneCornerClipPlan {
  if (context.isHtmlFullScreen) {
    return { mode: 'none', radius: 0 };
  }
  const radius = Math.max(0, Math.round(context.islandRadius ?? PANE_VIEW_RADIUS));
  if (radius <= 0) {
    return { mode: 'none', radius: 0 };
  }
  const hasVisibleTitlebar =
    context.isFloating ||
    !context.paneHeaderAutoHide ||
    (context.pane !== undefined &&
      Math.round(context.pane.contentRect.y) > Math.round(context.pane.rect.y));
  if (hasVisibleTitlebar) {
    return { mode: 'bottom-only', radius };
  }
  return { mode: 'all-corners', radius };
}

/**
 * Single canonical direct `WebContentsView.setBorderRadius()` value for a pane.
 *
 * Electron's `WebContentsView.setBorderRadius(r)` applies the same radius to
 * all four corners, so the child `WebContentsView` itself MUST use `0` whenever
 * a visible titlebar sits above it (bottom corners are rounded by the parent
 * clip container instead) or in HTML5 fullscreen.
 */
export function resolvePaneViewBorderRadius(context: PaneBorderRadiusContext): number {
  const plan = resolvePaneCornerClipPlan(context);
  return plan.mode === 'all-corners' ? plan.radius : 0;
}

/**
 * Single unified helper for invoking Electron's `View.setBorderRadius` /
 * `WebContentsView.setBorderRadius`.
 * No other production module should call `.setBorderRadius(` directly.
 */
export function applyWebContentsViewBorderRadius(
  view: View | WebContentsView,
  radius: number,
): { supported: boolean; applied: boolean; error?: unknown } {
  const guarded = view as unknown as GuardedView;
  if (typeof guarded.setBorderRadius !== 'function') {
    return { supported: false, applied: false };
  }
  const normalized = Math.max(0, Math.round(radius));
  try {
    guarded.setBorderRadius(normalized);
    return { supported: true, applied: true };
  } catch (error) {
    return { supported: true, applied: false, error };
  }
}

/**
 * Integral bounds of a pane's page view: the pane's content rect, kept
 * `PANE_VIEW_RIM_INSET` inside the island on every side that touches the rim.
 */
export function paneViewBoundsFor(pane: { rect: Rect; contentRect: Rect }): Rect {
  // Integral bounds: avoid subpixel seams between adjacent pane views.
  const left = Math.round(pane.rect.x) + PANE_VIEW_RIM_INSET;
  const right = Math.round(pane.rect.x + pane.rect.width) - PANE_VIEW_RIM_INSET;
  const top = Math.max(
    Math.round(pane.rect.y) + PANE_VIEW_RIM_INSET,
    Math.round(pane.contentRect.y),
  );
  const bottom = Math.round(pane.rect.y + pane.rect.height) - PANE_VIEW_RIM_INSET;
  return {
    x: left,
    y: top,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  };
}

/**
 * Computes the workspace content area excluding the top bar or sidebar tab bar.
 */
export function workspaceContentRectFor(
  snapshot: Pick<
    WorkspaceSnapshot,
    'workspaceRect' | 'topBarRect' | 'sidebarRect' | 'tabBarMode'
  >,
): Rect {
  const ws = snapshot.workspaceRect;
  if (snapshot.tabBarMode === 'top' && snapshot.topBarRect.height > 0) {
    const top = Math.max(
      ws.y,
      snapshot.topBarRect.y + snapshot.topBarRect.height + LAYOUT.gutter,
    );
    return {
      x: ws.x,
      y: top,
      width: ws.width,
      height: Math.max(0, ws.y + ws.height - top),
    };
  }
  if (snapshot.tabBarMode === 'side' && snapshot.sidebarRect.width > 0) {
    const left = Math.max(
      ws.x,
      snapshot.sidebarRect.x + snapshot.sidebarRect.width + LAYOUT.gutter,
    );
    return {
      x: left,
      y: ws.y,
      width: Math.max(0, ws.x + ws.width - left),
      height: ws.height,
    };
  }
  return { ...ws };
}

/**
 * Integral bounds of a zoomed pane filling the full workspace content area,
 * respecting pinned vs auto-hide titlebars and `PANE_VIEW_RIM_INSET`.
 */
export function zoomedPaneBoundsFor(
  pane: Pick<PaneSnapshot, 'rect' | 'headerRect' | 'contentRect'>,
  snapshot: Pick<
    WorkspaceSnapshot,
    'workspaceRect' | 'topBarRect' | 'sidebarRect' | 'tabBarMode' | 'paneHeaderAutoHide'
  >,
): Rect {
  const area = workspaceContentRectFor(snapshot);
  const autoHide =
    snapshot.paneHeaderAutoHide === true ||
    Math.round(pane.contentRect.y) <= Math.round(pane.rect.y);
  const headerHeight = autoHide
    ? 0
    : Math.min(Math.max(0, pane.headerRect.height), area.height);
  const contentRect: Rect = {
    x: area.x,
    y: area.y + headerHeight,
    width: area.width,
    height: Math.max(0, area.height - headerHeight),
  };
  return paneViewBoundsFor({ rect: area, contentRect });
}

export class PaneViewManager {
  private readonly contentView: ContentView;
  private readonly userAgent: string;
  private readonly browsingSession?: Session;
  private readonly panePreloadPath?: string;
  private readonly callbacks: PaneViewCallbacks;
  private readonly log: (message: string) => void;
  private readonly records = new Map<string, PaneViewRecord>();
  private readonly devToolsByTarget = new Map<string, DevToolsSessionRecord>();
  private readonly targetByCompanion = new Map<string, string>();
  private readonly closingDevToolsTargets = new Set<string>();
  private readonly hostWindow?: BaseWindow;
  private readonly now: () => number;
  private readonly resilience: PaneResilienceManager;
  private readonly ownsResilience: boolean;
  private readonly hasExternalResilience: boolean;
  private unsubscribeResilience: (() => void) | null = null;
  private readonly memorySaver: MemorySaverScheduler;
  private readonly webAuthnManager?: WebAuthnManager;
  private readonly passwordManager?: PasswordManager;
  private passwordManagerEnabled: boolean;
  private readonly translationService?: TranslationService;
  private readonly popupOpenerPaneByWebContents = new Map<WebContents, string>();
  private readonly ownsMemorySaver: boolean;
  private readonly sleepingPanes = new Map<string, SleepingPaneSnapshot>();
  private readonly paneActivity = new Map<string, PaneActivityState>();
  private readonly pinnedTabIds = new Set<string>();
  private lastSyncedSnapshot: WorkspaceSnapshot | null = null;
  private lastSyncedOptions: PaneViewSyncOptions | null = null;

  private borderRadiusSupported = false;
  private borderRadiusApplied = false;
  private borderRadiusRadius: number = PANE_VIEW_RADIUS;
  private borderRadiusChecked = false;
  private setVisibleSupported = false;
  private pendingFocusPaneId: string | null = null;
  private readonly lastUserInteractionAt = new Map<string, number>();
  private lastExplicitFocus: { paneId: string; at: number } | null = null;
  private reassertingFocus = false;
  private resolvedTheme: ResolvedTheme;
  private defaultZoomFactor: number;

  constructor(options: PaneViewManagerOptions & { window?: BaseWindow }) {
    this.contentView = options.contentView;
    this.userAgent = options.userAgent;
    this.browsingSession = options.session;
    this.panePreloadPath = options.panePreloadPath;
    this.callbacks = options.callbacks;
    this.hostWindow = options.window;
    this.log = options.log ?? ((message) => console.log(`[tilde:panes] ${message}`));
    this.now = options.now ?? Date.now;
    this.resolvedTheme = options.resolvedTheme ?? 'dark';
    this.defaultZoomFactor = clampZoomFactor(options.defaultZoomFactor ?? 1.0);
    this.webAuthnManager = options.webAuthnManager;
    this.passwordManager = options.passwordManager;
    this.passwordManagerEnabled = options.passwordManagerEnabled ?? true;
    this.translationService = options.translationService;

    this.hasExternalResilience = Boolean(options.resilience);
    this.ownsResilience = !options.resilience;
    this.resilience = options.resilience ?? new PaneResilienceManager({ now: this.now });
    this.unsubscribeResilience = this.resilience.onChange((event) => {
      this.handleResilienceChange(event);
    });

    this.ownsMemorySaver = !options.memorySaver;
    this.memorySaver =
      options.memorySaver ??
      new MemorySaverScheduler({
        config: options.memorySaverConfig ?? DEFAULT_MEMORY_SAVER_CONFIG,
        getCandidatePanes: () => this.getMemorySaverCandidates(),
        onSleepPanes: (paneIds) => {
          for (const paneId of paneIds) {
            this.discardPaneView(paneId);
          }
        },
        sweepIntervalMs: options.memorySaverSweepIntervalMs,
        now: this.now,
      });
    if (this.ownsMemorySaver && options.memorySaverConfig?.enabled) {
      this.memorySaver.start();
    }
  }

  getResilienceManager(): PaneResilienceManager {
    return this.resilience;
  }

  getPaneResilienceState(paneId: string): PaneResilienceSnapshot {
    return this.resilience.getPaneState(paneId);
  }

  getHoverUrl(paneId?: string): string | null {
    return this.resilience.getHoverUrl(paneId);
  }

  handleWindowBlur(): void {
    this.clearPendingFocus();
    this.resilience.handleWindowBlur();
  }

  respondHttpAuth(requestId: string, credentials: HttpAuthCredentials | null): boolean {
    return this.resilience.respondAuth(requestId, credentials);
  }

  cancelHttpAuthForPane(paneId: string): number {
    return this.resilience.cancelForPane(paneId);
  }

  getCapabilities(): PaneViewCapabilities {
    return {
      borderRadiusSupported: this.borderRadiusSupported,
      borderRadiusApplied: this.borderRadiusApplied,
      borderRadiusRadius: this.borderRadiusRadius,
      setVisibleSupported: this.setVisibleSupported,
      viewCount: this.records.size,
      sleepingCount: this.sleepingPanes.size,
    };
  }

  /** Bounds last applied to a pane's view, or null when it has none. */
  getAppliedBounds(paneId: string): Rect | null {
    const applied = this.records.get(paneId)?.appliedBounds;
    return applied ? { ...applied } : null;
  }

  /** Border radius last applied to a pane's view, or null if unsupported/unset. */
  getAppliedBorderRadius(paneId: string): number | null {
    return this.records.get(paneId)?.appliedBorderRadius ?? null;
  }

  /** Corner clipping mode currently applied to a pane (`all-corners`, `bottom-only`, or `none`). */
  getAppliedCornerClipMode(paneId: string): PaneCornerClipMode | null {
    return this.records.get(paneId)?.appliedCornerClipMode ?? null;
  }

  /** Effective bottom-corner clip radius in DIP (`11` for tiled/floating islands, `0` for fullscreen). */
  getAppliedBottomBorderRadius(paneId: string): number | null {
    return this.records.get(paneId)?.appliedBottomBorderRadius ?? null;
  }

  /**
   * Returns the active bottom-clip `{ outer, inner }` native `View` wrappers
   * for a pane when in `bottom-only` mode, or null when mounted directly.
   */
  getBottomClipViews(paneId: string): { outer: View; inner: View } | null {
    const record = this.records.get(paneId);
    if (!record || !record.bottomClipOuter || !record.bottomClipInner) return null;
    return { outer: record.bottomClipOuter, inner: record.bottomClipInner };
  }

  /** Returns the current resolved theme used for blank and DevTools pane views. */
  getTheme(): ResolvedTheme {
    return this.resolvedTheme;
  }

  /**
   * Updates the resolved theme (`'dark' | 'light'`) and immediately refreshes
   * background colors on live `about:blank` and DevTools panes without touching
   * loaded real web pages.
   */
  setTheme(theme: ResolvedTheme): void {
    if (this.resolvedTheme === theme) return;
    this.resolvedTheme = theme;
    for (const record of this.records.values()) {
      if (record.disposing) continue;
      const wc = record.view.webContents;
      const currentUrl =
        record.requestedUrl ?? (!wc.isDestroyed() ? safeWebContentsUrl(wc) : '') ?? '';
      const normalized = currentUrl.trim().toLowerCase();
      if (record.isDevToolsHost || !normalized || normalized === 'about:blank') {
        this.applyBackgroundColor(record, currentUrl);
      }
    }
  }

  /** Asks Chromium to exit HTML5 document fullscreen in `paneId` if still active. */
  exitHtmlFullScreen(paneId: string): void {
    const record = this.records.get(paneId);
    if (record) {
      record.isHtmlFullScreen = false;
    }
    const wc = this.getWebContents(paneId);
    if (!wc) return;
    try {
      const promise = wc.executeJavaScript(
        'if (document.fullscreenElement && typeof document.exitFullscreen === "function") { document.exitFullscreen().catch(() => {}); }',
        true,
      );
      if (promise && typeof promise.catch === 'function') {
        promise.catch(() => undefined);
      }
    } catch {
      // ignore
    }
  }

  /** True when the pane's WebContentsView is currently attached to contentView. */
  isMounted(paneId: string): boolean {
    return this.records.get(paneId)?.mounted === true;
  }

  /** Returns the mounted WebContentsView for a pane, or null if not mounted. */
  getView(paneId: string): WebContentsView | null {
    const record = this.records.get(paneId);
    if (!record || !record.mounted) return null;
    return record.view;
  }

  /**
   * Returns the top-level native `View` directly mounted inside `contentView`
   * for a pane (the bottom-clip outer `View` when in `bottom-only` mode, or
   * the `WebContentsView` itself when mounted directly). Used by
   * `MainWindow.reconcileViewStack` to maintain exact z-order.
   */
  getHostView(paneId: string): View | null {
    const record = this.records.get(paneId);
    if (!record || !record.mounted) return null;
    return record.bottomClipOuter ?? record.view;
  }

  getWebContents(paneId: string): WebContents | null {
    const record = this.records.get(paneId);
    if (!record) return null;
    const wc = record.view.webContents;
    return wc.isDestroyed() ? null : wc;
  }

  /** Resolves the owning pane id for a pane WebContents, or null if untrusted/unknown. */
  getPaneIdForWebContents(wc: WebContents): string | null {
    for (const [paneId, record] of this.records.entries()) {
      if (record.view.webContents === wc) return paneId;
    }
    return null;
  }

  /**
   * Resolves the owning browsing `paneId` for a WebAuthn IPC sender (live web
   * pane or allowed OAuth popup), strictly excluding DevTools panes and shell views.
   */
  getWebAuthnPaneIdForWebContents(wc: WebContents): string | null {
    for (const [paneId, record] of this.records.entries()) {
      if (record.isDevToolsHost || this.targetByCompanion.has(paneId)) continue;
      if (record.view.webContents === wc) return paneId;
    }
    const popupOpener = this.popupOpenerPaneByWebContents.get(wc);
    if (popupOpener) {
      return popupOpener;
    }
    return null;
  }

  /**
   * Resolves the owning browsing `paneId` for a `WebFrameMain` (including
   * subframes and OAuth `setWindowOpenHandler` popups), strictly excluding
   * DevTools panes.
   */
  getPaneIdForWebFrame(frame: WebAuthnFrameLike | null | undefined): string | null {
    if (!frame) return null;
    for (const [paneId, record] of this.records.entries()) {
      if (record.isDevToolsHost || this.targetByCompanion.has(paneId)) continue;
      if (matchesWebContentsFrame(record.view.webContents, frame)) {
        return paneId;
      }
    }
    for (const [popupWc, openerPaneId] of this.popupOpenerPaneByWebContents.entries()) {
      if (matchesWebContentsFrame(popupWc, frame)) {
        return openerPaneId;
      }
    }
    return null;
  }

  /** Notifies mounted pane preloads whether Tilde's link-drag overlay is currently awake. */
  broadcastLinkDragOverlayActive(active: boolean): void {
    for (const record of this.records.values()) {
      if (!record.mounted) continue;
      const wc = record.view.webContents;
      if (wc.isDestroyed()) continue;
      try {
        wc.send(IPC_CHANNELS.pane.linkDragOverlayActive, active);
      } catch {
        // ignore
      }
    }
  }

  /** Notifies mounted pane preloads of macOS trackpad scroll-touch begin/end phases. */
  broadcastScrollTouchPhase(phase: 'begin' | 'end'): void {
    for (const record of this.records.values()) {
      if (!record.mounted) continue;
      const wc = record.view.webContents;
      if (wc.isDestroyed()) continue;
      try {
        wc.send(IPC_CHANNELS.pane.scrollTouchPhase, phase);
      } catch {
        // ignore
      }
    }
  }

  /** Returns whether the built-in password manager detector is currently enabled for web panes. */
  isPasswordManagerEnabled(): boolean {
    return this.passwordManagerEnabled;
  }

  /**
   * Updates the built-in password manager enabled flag and immediately propagates
   * `IPC_CHANNELS.pane.passwordSetEnabled` to every live web pane (and auth popups).
   */
  setPasswordManagerEnabled(enabled: boolean): void {
    const next = enabled === true;
    this.passwordManagerEnabled = next;
    for (const record of this.records.values()) {
      if (record.disposing || record.isDevToolsHost) continue;
      this.syncPasswordManagerEnabledForWebContents(record.view.webContents);
    }
    for (const popupWc of this.popupOpenerPaneByWebContents.keys()) {
      this.syncPasswordManagerEnabledForWebContents(popupWc);
    }
  }

  /**
   * Returns the live canonical origin of `paneId`'s current document (or matching
   * subframe when `frameId` is specified), or `''` if unavailable.
   */
  getPaneCurrentOrigin(paneId: string, frameId?: number): string {
    const record = this.records.get(paneId);
    if (!record || record.disposing || record.isDevToolsHost) return '';
    const wc = record.view.webContents;
    if (wc.isDestroyed()) return '';
    if (typeof frameId === 'number') {
      const targetFrame = this.findWebFrameById(wc, frameId);
      if (targetFrame?.url) {
        return safeOriginOf(targetFrame.url);
      }
    }
    const mainUrl = wc.mainFrame?.url || safeWebContentsUrl(wc);
    return safeOriginOf(mainUrl);
  }

  /**
   * Sends a verified credential or generated-password fill payload to `paneId`'s
   * isolated-world preload via `IPC_CHANNELS.pane.passwordApplyFill`.
   */
  applyPasswordFill(paneId: string, fill: PasswordFillPayload): boolean {
    const record = this.records.get(paneId);
    if (!record || record.disposing || record.isDevToolsHost) return false;
    const wc = record.view.webContents;
    if (wc.isDestroyed()) return false;
    const message = {
      origin: fill.origin,
      ...(fill.username !== undefined ? { username: fill.username } : {}),
      password: fill.password,
      ...(fill.fieldToken ? { fieldToken: fill.fieldToken } : {}),
      generated: fill.generated === true,
    };
    try {
      if (typeof fill.frameId === 'number') {
        const targetFrame = this.findWebFrameById(wc, fill.frameId);
        if (targetFrame && typeof targetFrame.send === 'function') {
          targetFrame.send(IPC_CHANNELS.pane.passwordApplyFill, message);
          return true;
        }
      }
      wc.send(IPC_CHANNELS.pane.passwordApplyFill, message);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Sends a translation control payload down to `paneId`'s isolated-world preload.
   * Returns true if `paneId` is a live web pane owned by this manager and the
   * message was dispatched.
   */
  private sendPaneTranslationMessage(paneId: string, channel: string, payload: unknown): boolean {
    const record = this.records.get(paneId);
    if (!record || record.disposing || record.isDevToolsHost) return false;
    const wc = record.view.webContents;
    if (wc.isDestroyed()) return false;
    try {
      wc.send(channel, payload);
      return true;
    } catch {
      return false;
    }
  }

  sendTranslationExtractSample(
    paneId: string,
    payload: PaneTranslationExtractSampleCommand,
  ): boolean {
    return this.sendPaneTranslationMessage(
      paneId,
      IPC_CHANNELS.pane.translationExtractSample,
      payload,
    );
  }

  sendTranslationStart(paneId: string, payload: PaneTranslationStartCommand): boolean {
    return this.sendPaneTranslationMessage(
      paneId,
      IPC_CHANNELS.pane.translationStart,
      payload,
    );
  }

  sendTranslationApplyBatch(paneId: string, payload: PaneTranslationApplyBatchCommand): boolean {
    return this.sendPaneTranslationMessage(
      paneId,
      IPC_CHANNELS.pane.translationApplyBatch,
      payload,
    );
  }

  sendTranslationSetMode(paneId: string, payload: PaneTranslationSetModeCommand): boolean {
    return this.sendPaneTranslationMessage(
      paneId,
      IPC_CHANNELS.pane.translationSetMode,
      payload,
    );
  }

  sendTranslationRevert(paneId: string, payload: PaneTranslationRevertCommand): boolean {
    return this.sendPaneTranslationMessage(
      paneId,
      IPC_CHANNELS.pane.translationRevert,
      payload,
    );
  }

  /**
   * Relays a lightweight page language sample from `pane-preload.ts` into
   * `TranslationService` after validating the sender pane record.
   */
  handleTranslationSampleReport(paneId: string, rawPayload: unknown): void {
    if (!this.translationService) return;
    const record = this.records.get(paneId);
    if (!record || record.disposing || record.isDevToolsHost) return;
    if (!rawPayload || typeof rawPayload !== 'object') return;
    const data = rawPayload as Record<string, unknown>;
    const wc = record.view.webContents;
    const liveUrl = !wc.isDestroyed() ? safeWebContentsUrl(wc) : '';
    const url =
      typeof data.url === 'string' && data.url.trim()
        ? data.url.trim()
        : liveUrl || record.requestedUrl || '';
    const htmlLang =
      typeof data.htmlLang === 'string' && data.htmlLang.trim()
        ? data.htmlLang.trim()
        : null;
    const sampleText = typeof data.sampleText === 'string' ? data.sampleText : '';
    const requestId =
      typeof data.requestId === 'string' && data.requestId.trim()
        ? data.requestId.trim()
        : undefined;
    const report: PaneTranslationSampleReport = {
      url,
      htmlLang,
      sampleText,
      ...(requestId ? { requestId } : {}),
      ...(data.isSpaNavigation === true ? { isSpaNavigation: true } : {}),
    };
    void this.translationService.handleSampleReport(paneId, report).catch((error) => {
      this.log(`translation sample report failed for pane ${paneId}: ${String(error)}`);
    });
  }

  /**
   * Relays extracted DOM text blocks from `pane-preload.ts` into `TranslationService`.
   */
  handleTranslationBlocksExtracted(paneId: string, rawPayload: unknown): void {
    if (!this.translationService) return;
    const record = this.records.get(paneId);
    if (!record || record.disposing || record.isDevToolsHost) return;
    if (!rawPayload || typeof rawPayload !== 'object') return;
    const data = rawPayload as Record<string, unknown>;
    const sessionId = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';
    if (!sessionId) return;
    const rawBlocks = Array.isArray(data.blocks) ? data.blocks : [];
    const blocks: PaneTranslationBlockInput[] = [];
    for (const item of rawBlocks) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as Record<string, unknown>;
      const id = typeof entry.id === 'string' ? entry.id : '';
      const text = typeof entry.text === 'string' ? entry.text : '';
      if (!id || !text) continue;
      blocks.push({
        id,
        text,
        inViewport: entry.inViewport === true,
      });
    }
    const totalDiscoveredBlocks =
      typeof data.totalDiscoveredBlocks === 'number' && Number.isFinite(data.totalDiscoveredBlocks)
        ? Math.max(0, Math.trunc(data.totalDiscoveredBlocks))
        : blocks.length;
    const payload: PaneTranslationBlocksExtractedPayload = {
      sessionId,
      ...(typeof data.url === 'string' && data.url ? { url: data.url } : {}),
      blocks,
      totalDiscoveredBlocks,
    };
    this.translationService.handleExtractedBlocks(paneId, payload);
  }

  /**
   * Relays completion/error status telemetry from `pane-preload.ts` into `TranslationService`.
   */
  handleTranslationStatusUpdate(paneId: string, rawPayload: unknown): void {
    if (!this.translationService) return;
    const record = this.records.get(paneId);
    if (!record || record.disposing || record.isDevToolsHost) return;
    if (!rawPayload || typeof rawPayload !== 'object') return;
    const data = rawPayload as Record<string, unknown>;
    const sessionId = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';
    if (!sessionId) return;
    const payload: PaneTranslationStatusUpdatePayload = {
      sessionId,
      translatedBlockCount:
        typeof data.translatedBlockCount === 'number' && Number.isFinite(data.translatedBlockCount)
          ? Math.max(0, Math.trunc(data.translatedBlockCount))
          : 0,
      totalBlockCount:
        typeof data.totalBlockCount === 'number' && Number.isFinite(data.totalBlockCount)
          ? Math.max(0, Math.trunc(data.totalBlockCount))
          : 0,
      ...(typeof data.done === 'boolean' ? { done: data.done } : {}),
      ...(typeof data.error === 'string' || data.error === null ? { error: data.error } : {}),
    };
    this.translationService.handlePaneStatusUpdate(paneId, payload);
  }

  /**
   * Broadcasts a `chrome.management` lifecycle event strictly to top-level
   * `https://chromewebstore.google.com` main frames owned by this window.
   */
  broadcastWebStoreManagementEvent(payload: WebStoreManagementEventPayload): number {
    let sentCount = 0;
    for (const [paneId, record] of this.records.entries()) {
      if (this.targetByCompanion.has(paneId)) continue;
      const wc = record.view.webContents;
      if (wc.isDestroyed()) continue;
      const mainFrame = wc.mainFrame;
      const frameUrl = mainFrame?.url ?? '';
      const currentUrl = wc.getURL();
      if (!isChromeWebStoreOrigin(frameUrl) || !isChromeWebStoreOrigin(currentUrl)) {
        continue;
      }
      try {
        if (mainFrame && typeof mainFrame.send === 'function') {
          mainFrame.send(IPC_CHANNELS.webstore.managementEvent, payload);
        } else {
          wc.send(IPC_CHANNELS.webstore.managementEvent, payload);
        }
        sentCount += 1;
      } catch {
        // ignore
      }
    }
    return sentCount;
  }

  /** Returns current back/forward history capabilities for `paneId`. */
  getNavigationCapabilities(paneId: string): { canGoBack: boolean; canGoForward: boolean } {
    const record = this.records.get(paneId);
    if (!record) return { canGoBack: false, canGoForward: false };
    const patch = this.navigationPatch(record);
    return {
      canGoBack: Boolean(patch.canGoBack),
      canGoForward: Boolean(patch.canGoForward),
    };
  }

  /** Resolves the topmost mounted pane containing window-content `point`, if any. */
  getPaneIdAtPoint(point: Point, snapshot: WorkspaceSnapshot): string | null {
    if (snapshot.zoomedPaneId) {
      const zoomedPane = snapshot.panes.find((p) => p.id === snapshot.zoomedPaneId);
      if (zoomedPane) {
        const area = workspaceContentRectFor(snapshot);
        if (
          point.x >= area.x &&
          point.x <= area.x + area.width &&
          point.y >= area.y &&
          point.y <= area.y + area.height
        ) {
          return zoomedPane.id;
        }
      }
    }
    const floating = [...(snapshot.floatingPanes ?? [])].sort((a, b) => b.zIndex - a.zIndex);
    for (const fp of floating) {
      if (
        point.x >= fp.rect.x &&
        point.x <= fp.rect.x + fp.rect.width &&
        point.y >= fp.rect.y &&
        point.y <= fp.rect.y + fp.rect.height
      ) {
        return fp.id;
      }
    }
    for (const pane of snapshot.panes) {
      if (
        point.x >= pane.rect.x &&
        point.x <= pane.rect.x + pane.rect.width &&
        point.y >= pane.rect.y &&
        point.y <= pane.rect.y + pane.rect.height
      ) {
        return pane.id;
      }
    }
    return null;
  }

  /** Returns true if the pane's WebContents currently holds native focus. */
  isPaneFocused(paneId: string): boolean {
    const record = this.records.get(paneId);
    if (!record || !record.mounted) return false;
    const wc = record.view.webContents;
    if (wc.isDestroyed()) return false;
    try {
      return typeof wc.isFocused === 'function' ? wc.isFocused() : false;
    } catch {
      return false;
    }
  }

  /** Marks an explicit user pointer/key interaction on `paneId`. */
  recordUserInteraction(paneId: string): void {
    this.lastUserInteractionAt.set(paneId, this.now());
  }

  /** Clears any deferred focus target (e.g. when a modal overlay or URL bar takes focus). */
  clearPendingFocus(): void {
    this.pendingFocusPaneId = null;
    this.lastExplicitFocus = null;
  }

  getPendingFocusPaneId(): string | null {
    return this.pendingFocusPaneId;
  }

  private isHostWindowFocused(): boolean {
    if (!this.hostWindow) return true;
    try {
      if (this.hostWindow.isDestroyed()) return false;
      return this.hostWindow.isFocused();
    } catch {
      return false;
    }
  }

  focusPaneView(paneId: string, options?: { allowUnfocusedWindow?: boolean }): void {
    if (this.sleepingPanes.has(paneId)) {
      this.wakePaneView(paneId);
    }
    // Never call native `wc.focus()` inside an unfocused host window unless
    // explicitly triggered by a user pointer click: on macOS Electron, calling
    // `webContents.focus()` on an unfocused BaseWindow steals focus from the
    // currently active window.
    if (!options?.allowUnfocusedWindow && !this.isHostWindowFocused()) {
      return;
    }
    const record = this.records.get(paneId);
    this.recordFocusActivity(paneId, true);
    this.lastExplicitFocus = { paneId, at: this.now() };
    if (!record || !record.mounted) {
      this.pendingFocusPaneId = paneId;
      return;
    }
    const bounds = record.appliedBounds;
    const hasNonZeroBounds = Boolean(bounds && bounds.width > 0 && bounds.height > 0);
    if (!hasNonZeroBounds) {
      // Frame 0 of a split layout animation may start collapsed (width/height 0).
      // Retain pending focus so the pane receives native focus as soon as it
      // gets non-zero bounds on the next animation frame.
      this.pendingFocusPaneId = paneId;
    } else {
      this.pendingFocusPaneId = null;
    }
    const wc = record.view.webContents;
    if (wc.isDestroyed()) return;
    try {
      wc.focus();
    } catch (error) {
      this.log(`could not focus pane ${paneId}: ${String(error)}`);
    }
  }

  reload(paneId: string, options?: { ignoreCache?: boolean }): void {
    if (this.sleepingPanes.has(paneId)) {
      this.wakePaneView(paneId);
      return;
    }
    const wc = this.getWebContents(paneId);
    if (!wc) return;
    const record = this.records.get(paneId);
    if (record) {
      record.lastCertificateError = null;
      record.lastCertificateErrorUrl = null;
    }
    this.resilience.clearLoadError(paneId);
    const currentUrl = safeWebContentsUrl(wc) || record?.requestedUrl || '';
    this.translationService?.handlePaneNavigation(paneId, currentUrl, { isInPage: false });
    try {
      if (options?.ignoreCache) {
        wc.reloadIgnoringCache();
      } else {
        wc.reload();
      }
    } catch (error) {
      this.log(
        `${options?.ignoreCache ? 'hard reload' : 'reload'} failed for pane ${paneId}: ${String(error)}`,
      );
    }
  }

  /**
   * Retries loading a failed, crashed, or sleeping pane.
   * Wakes sleeping panes, recreates destroyed WebContents if needed, clears
   * recorded load/crash errors, and navigates or reloads cleanly.
   */
  retryPane(paneId: string): boolean {
    if (this.sleepingPanes.has(paneId)) {
      return this.wakePaneView(paneId);
    }

    const resilienceState = this.resilience.getPaneState(paneId);
    const record = this.records.get(paneId);
    if (!record) {
      const fallbackUrl = resilienceState.loadError?.failedUrl || resilienceState.url;
      if (!fallbackUrl) return false;
      this.resilience.clearLoadError(paneId);
      const recreated = this.ensureRecord(paneId, fallbackUrl);
      const snapshotPane = this.lastSyncedSnapshot
        ? [...this.lastSyncedSnapshot.panes, ...(this.lastSyncedSnapshot.floatingPanes ?? [])].find(
            (p) => p.id === paneId,
          )
        : undefined;
      if (snapshotPane?.url) {
        recreated.lastSnapshotUrl = snapshotPane.url;
      }
      this.mountWokenOrRecreatedRecord(paneId);
      return true;
    }

    const wc = record.view.webContents;
    const currentUrl = wc.isDestroyed() ? '' : safeWebContentsUrl(wc);
    const failedUrl = resilienceState.loadError?.failedUrl || '';
    const targetUrl = failedUrl || record.requestedUrl || currentUrl || resilienceState.url;
    const wasCrash = Boolean(resilienceState.loadError?.isCrash);

    record.lastCertificateError = null;
    record.lastCertificateErrorUrl = null;
    this.resilience.clearLoadError(paneId);

    if (wc.isDestroyed()) {
      const savedZoom = record.zoomFactor;
      const savedMuted = this.paneActivity.get(paneId)?.isMuted ?? false;
      const previousSnapshotUrl = record.lastSnapshotUrl;
      this.disposeRecord(record);
      this.records.delete(paneId);
      if (!targetUrl) return false;
      const recreated = this.ensureRecord(paneId, targetUrl, savedMuted);
      if (previousSnapshotUrl !== null) {
        recreated.lastSnapshotUrl = previousSnapshotUrl;
      }
      if (Math.abs(savedZoom - 1.0) > 0.005) {
        this.setZoomFactor(paneId, savedZoom);
      }
      this.mountWokenOrRecreatedRecord(paneId);
      return Boolean(recreated);
    }

    const isCrashed =
      wasCrash ||
      (typeof wc.isCrashed === 'function' && wc.isCrashed());

    if (
      targetUrl &&
      (isCrashed ||
        !currentUrl ||
        currentUrl === 'about:blank' ||
        (failedUrl && failedUrl !== currentUrl))
    ) {
      this.loadUrl(record, targetUrl);
      return true;
    }

    try {
      wc.reload();
      return true;
    } catch (error) {
      this.log(`retryPane reload failed for pane ${paneId}: ${String(error)}`);
      if (targetUrl) {
        this.loadUrl(record, targetUrl);
        return true;
      }
      return false;
    }
  }

  /**
   * Inspects the current TLS / URL security state, certificate metadata, and
   * resilience status for `paneId`.
   */
  getPaneSecuritySummary(paneId: string): PaneSecuritySummary {
    const record = this.records.get(paneId);
    const sleeping = this.sleepingPanes.get(paneId);
    const wc = this.getWebContents(paneId);
    const liveUrl = wc ? safeWebContentsUrl(wc) : '';
    const hasResilienceState = this.resilience.hasPane(paneId);
    const resilienceState = this.resilience.getPaneState(paneId);
    const url =
      (hasResilienceState && resilienceState.url) ||
      liveUrl ||
      record?.requestedUrl ||
      sleeping?.url ||
      '';

    const certError =
      record?.lastCertificateError &&
      (!record.lastCertificateErrorUrl || !url || sameOrigin(record.lastCertificateErrorUrl, url))
        ? record.lastCertificateError
        : undefined;
    const effectiveResilienceSecurity: ResilienceSiteSecurityState =
      hasResilienceState && resilienceState.url === url && !certError
        ? resilienceState.securityState
        : classifySecurityState(url, certError ?? false);
    const refreshed = resilienceState;
    const cert = refreshed.certificateInfo;
    const effectiveCertError =
      certError ??
      (refreshed.loadError?.kind === 'ssl' ? refreshed.loadError.errorDescription : undefined);
    const hasCertError = Boolean(effectiveCertError) || effectiveResilienceSecurity === 'warning';
    const validToMs = parseCertificateValidToMs(cert?.validTo);

    return {
      paneId,
      url,
      origin: safeOriginOf(url),
      host: hostnameOf(url),
      securityState: mapResilienceSecurityToContract(effectiveResilienceSecurity, hasCertError),
      resilienceSecurityState: effectiveResilienceSecurity,
      certificate: cert,
      ...(cert?.issuer ? { certificateIssuer: cert.issuer } : {}),
      ...(cert?.subject ? { certificateSubject: cert.subject } : {}),
      ...(validToMs !== undefined ? { certificateValidTo: validToMs } : {}),
      ...(effectiveCertError ? { certificateError: effectiveCertError } : {}),
      loadError: refreshed.loadError,
      error: refreshed.loadError ? mapResilienceErrorToContract(refreshed.loadError) : null,
      loadProgress: refreshed.loadProgress,
      isSleeping: this.sleepingPanes.has(paneId),
    };
  }

  /** Triggers native OS print dialog for `paneId`'s live WebContents. */
  printPane(paneId: string, options: WebContentsPrintOptions = {}): Promise<boolean> {
    const wc = this.getWebContents(paneId);
    if (!wc) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      try {
        wc.print(
          {
            silent: false,
            printBackground: true,
            ...options,
          },
          (success, failureReason) => {
            if (!success && failureReason && failureReason !== 'cancelled') {
              this.log(`printPane failed for pane ${paneId}: ${failureReason}`);
            }
            resolve(Boolean(success));
          },
        );
      } catch (error) {
        this.log(`printPane threw for pane ${paneId}: ${String(error)}`);
        resolve(false);
      }
    });
  }

  /**
   * Opens a `view-source:` view of `paneId`'s current page in a split pane or new tab.
   * Returns the resolved `view-source:` URL, or `null` if the pane URL is not inspectable.
   */
  viewPaneSource(paneId: string): string | null {
    const wc = this.getWebContents(paneId);
    const record = this.records.get(paneId);
    const sleeping = this.sleepingPanes.get(paneId);
    const currentUrl =
      (wc ? safeWebContentsUrl(wc) : '') ||
      record?.requestedUrl ||
      sleeping?.url ||
      '';
    const sourceUrl = buildViewSourceUrl(currentUrl);
    if (!sourceUrl) return null;

    if (this.callbacks.onRequestViewSource) {
      this.callbacks.onRequestViewSource(paneId, sourceUrl);
    } else if (this.callbacks.onRequestSplit) {
      this.callbacks.onRequestSplit(paneId, 'right', sourceUrl);
    } else {
      this.callbacks.onRequestNewTab(sourceUrl);
    }
    return sourceUrl;
  }

  goBack(paneId: string): void {
    const wc = this.getWebContents(paneId);
    if (!wc) return;
    try {
      const history = (wc as unknown as { navigationHistory?: { canGoBack?(): boolean; goBack?(): void } })
        .navigationHistory;
      if (history && typeof history.canGoBack === 'function' && history.canGoBack()) {
        history.goBack?.();
      } else if (typeof (wc as unknown as { goBack?: () => void }).goBack === 'function') {
        (wc as unknown as { goBack: () => void }).goBack();
      }
    } catch (error) {
      this.log(`goBack failed for pane ${paneId}: ${String(error)}`);
    }
  }

  goForward(paneId: string): void {
    const wc = this.getWebContents(paneId);
    if (!wc) return;
    try {
      const history = (wc as unknown as { navigationHistory?: { canGoForward?(): boolean; goForward?(): void } })
        .navigationHistory;
      if (history && typeof history.canGoForward === 'function' && history.canGoForward()) {
        history.goForward?.();
      } else if (typeof (wc as unknown as { goForward?: () => void }).goForward === 'function') {
        (wc as unknown as { goForward: () => void }).goForward();
      }
    } catch (error) {
      this.log(`goForward failed for pane ${paneId}: ${String(error)}`);
    }
  }

  // --------------------------------------------------- find, zoom, audio mute

  findInPage(
    paneId: string,
    query: string,
    options: { forward?: boolean; findNext?: boolean; matchCase?: boolean } = {},
  ): number | null {
    const wc = this.getWebContents(paneId);
    if (!wc) return null;
    const trimmed = query;
    if (!trimmed) {
      this.stopFindInPage(paneId, true);
      return null;
    }
    try {
      return wc.findInPage(trimmed, {
        forward: options.forward !== false,
        findNext: options.findNext === true,
        matchCase: options.matchCase === true,
      });
    } catch (error) {
      this.log(`findInPage failed for pane ${paneId}: ${String(error)}`);
      return null;
    }
  }

  stopFindInPage(paneId: string, clearSelection = true): void {
    const wc = this.getWebContents(paneId);
    if (!wc) return;
    try {
      wc.stopFindInPage(clearSelection ? 'clearSelection' : 'keepSelection');
    } catch (error) {
      this.log(`stopFindInPage failed for pane ${paneId}: ${String(error)}`);
    }
  }

  getZoomFactor(paneId: string): number {
    return this.records.get(paneId)?.zoomFactor ?? this.defaultZoomFactor;
  }

  getDefaultZoomFactor(): number {
    return this.defaultZoomFactor;
  }

  /**
   * Updates the window's default page zoom factor (`1.0` = 100%) and immediately
   * applies it to all live and sleeping non-DevTools panes that do not have a
   * manual per-pane zoom override.
   */
  setDefaultZoomFactor(factor: number): boolean {
    const clamped = clampZoomFactor(factor);
    const previousDefault = this.defaultZoomFactor;
    this.defaultZoomFactor = clamped;
    let changed = Math.abs(clamped - previousDefault) >= 0.005;
    for (const record of this.records.values()) {
      if (record.isDevToolsHost || record.disposing) continue;
      if (record.hasCustomZoom && Math.abs(record.zoomFactor - previousDefault) >= 0.005) {
        continue;
      }
      if (Math.abs(record.zoomFactor - clamped) >= 0.005) {
        record.zoomFactor = clamped;
        record.hasCustomZoom = false;
        const wc = record.view.webContents;
        if (!wc.isDestroyed()) {
          try {
            wc.setZoomLevel(zoomFactorToLevel(clamped));
          } catch (error) {
            this.log(`setDefaultZoomFactor failed for pane ${record.paneId}: ${String(error)}`);
          }
        }
        changed = true;
      }
    }
    for (const sleeping of this.sleepingPanes.values()) {
      if (Math.abs(sleeping.zoomFactor - previousDefault) < 0.005) {
        sleeping.zoomFactor = clamped;
      }
    }
    return changed;
  }

  setZoomFactor(paneId: string, factor: number): number {
    const clamped = clampZoomFactor(factor);
    const record = this.records.get(paneId);
    if (record) {
      record.zoomFactor = clamped;
      record.hasCustomZoom = Math.abs(clamped - this.defaultZoomFactor) >= 0.005;
      const wc = record.view.webContents;
      if (!wc.isDestroyed()) {
        try {
          wc.setZoomLevel(zoomFactorToLevel(clamped));
        } catch (error) {
          this.log(`setZoomLevel failed for pane ${paneId}: ${String(error)}`);
        }
      }
    }
    this.callbacks.onZoomChange?.(paneId, clamped);
    return clamped;
  }

  zoomIn(paneId: string): number {
    return this.setZoomFactor(paneId, stepZoomFactor(this.getZoomFactor(paneId), 'in'));
  }

  zoomOut(paneId: string): number {
    return this.setZoomFactor(paneId, stepZoomFactor(this.getZoomFactor(paneId), 'out'));
  }

  resetZoom(paneId: string): number {
    const record = this.records.get(paneId);
    if (record && !record.isDevToolsHost) {
      resetPaneVisualZoom(record.view.webContents, false);
    }
    return this.setZoomFactor(paneId, this.defaultZoomFactor);
  }

  setAudioMuted(paneId: string, muted: boolean): boolean {
    const wc = this.getWebContents(paneId);
    if (!wc) {
      this.callbacks.onMetadata(paneId, { isMuted: muted });
      return muted;
    }
    try {
      wc.setAudioMuted(muted);
    } catch (error) {
      this.log(`setAudioMuted failed for pane ${paneId}: ${String(error)}`);
    }
    const actualMuted = this.isMuted(wc);
    this.callbacks.onMetadata(paneId, {
      isMuted: actualMuted,
      isAudible: this.isAudible(wc),
    });
    return actualMuted;
  }

  toggleAudioMuted(paneId: string): boolean {
    const wc = this.getWebContents(paneId);
    const currentlyMuted = wc ? this.isMuted(wc) : false;
    return this.setAudioMuted(paneId, !currentlyMuted);
  }

  isDevToolsCompanionPane(paneId: string): boolean {
    return this.targetByCompanion.has(paneId) || this.records.get(paneId)?.isDevToolsHost === true;
  }

  getInspectedPaneIdForCompanion(companionPaneId: string): string | null {
    return this.targetByCompanion.get(companionPaneId) ?? null;
  }

  getDevToolsCompanionPaneId(targetPaneId: string): string | null {
    return this.devToolsByTarget.get(targetPaneId)?.companionPaneId ?? null;
  }

  getDevToolsState(paneId: string): PaneDevToolsState {
    const session = this.devToolsByTarget.get(paneId);
    if (!session) return { open: false, mode: null };
    return {
      open: true,
      mode: session.mode,
      ...(session.companionPaneId ? { companionPaneId: session.companionPaneId } : {}),
    };
  }

  /**
   * Attaches DevTools for `targetPaneId` into the companion split pane's
   * `WebContentsView` via `setDevToolsWebContents` + `openDevTools`.
   */
  attachCompanionDevTools(
    targetPaneId: string,
    companionPaneId: string,
    inspectPoint?: { x: number; y: number },
  ): boolean {
    const targetWc = this.getWebContents(targetPaneId);
    const devToolsWc = this.getWebContents(companionPaneId);
    if (!targetWc || !devToolsWc) return false;

    if (targetWc.isDevToolsOpened()) {
      this.closeTargetWebContentsDevTools(targetPaneId, targetWc);
    }

    this.devToolsByTarget.set(targetPaneId, {
      targetPaneId,
      mode: 'companion-split',
      companionPaneId,
    });
    this.targetByCompanion.set(companionPaneId, targetPaneId);

    try {
      applyPaneVisualZoomLimits(devToolsWc, true);
      targetWc.setDevToolsWebContents(devToolsWc);
      // In Electron, `setDevToolsWebContents` requires `mode: 'detach'` so
      // DevTools renders into the custom `devToolsWc` instead of trying to
      // dock inside a BrowserWindow. No separate OS window is opened.
      targetWc.openDevTools({ mode: 'detach', activate: true });
      if (inspectPoint) {
        this.scheduleInspectElement(targetWc, inspectPoint.x, inspectPoint.y);
      }
      this.callbacks.onDevToolsStateChange?.(targetPaneId, true, 'companion-split');
      return true;
    } catch (error) {
      this.log(`attachCompanionDevTools failed (${targetPaneId} -> ${companionPaneId}): ${String(error)}`);
      this.devToolsByTarget.delete(targetPaneId);
      this.targetByCompanion.delete(companionPaneId);
      return false;
    }
  }

  /** Opens standard detached DevTools for `targetPaneId`. */
  openDetachedDevTools(
    targetPaneId: string,
    inspectPoint?: { x: number; y: number },
  ): boolean {
    const targetWc = this.getWebContents(targetPaneId);
    if (!targetWc) return false;

    const existing = this.devToolsByTarget.get(targetPaneId);
    if (existing?.companionPaneId) {
      this.targetByCompanion.delete(existing.companionPaneId);
    }
    if (existing?.mode === 'companion-split' && targetWc.isDevToolsOpened()) {
      this.closeTargetWebContentsDevTools(targetPaneId, targetWc);
    }

    this.devToolsByTarget.set(targetPaneId, {
      targetPaneId,
      mode: 'detached',
    });

    try {
      targetWc.openDevTools({ mode: 'detach', activate: true });
      if (inspectPoint) {
        this.scheduleInspectElement(targetWc, inspectPoint.x, inspectPoint.y);
      }
      this.callbacks.onDevToolsStateChange?.(targetPaneId, true, 'detached');
      return true;
    } catch (error) {
      this.log(`openDetachedDevTools failed for pane ${targetPaneId}: ${String(error)}`);
      this.devToolsByTarget.delete(targetPaneId);
      return false;
    }
  }

  /**
   * Closes DevTools for `paneId` (accepting either the inspected pane ID or
   * its companion DevTools pane ID). Returns the linked companion pane ID, if
   * any, so the window manager can remove it from the tiling tree.
   */
  closeDevTools(paneId: string): { closed: boolean; targetPaneId: string; companionPaneId?: string } {
    const targetPaneId = this.targetByCompanion.get(paneId) ?? paneId;
    const session = this.devToolsByTarget.get(targetPaneId);
    this.devToolsByTarget.delete(targetPaneId);
    if (session?.companionPaneId) {
      this.targetByCompanion.delete(session.companionPaneId);
    }

    const targetWc = this.getWebContents(targetPaneId);
    const wasOpen = Boolean(session || targetWc?.isDevToolsOpened());
    if (targetWc && wasOpen) {
      this.closeTargetWebContentsDevTools(targetPaneId, targetWc);
    }

    if (wasOpen) {
      this.callbacks.onDevToolsStateChange?.(targetPaneId, false, null);
    }

    return {
      closed: wasOpen,
      targetPaneId,
      ...(session?.companionPaneId ? { companionPaneId: session.companionPaneId } : {}),
    };
  }

  /** Inspects the DOM element at `(x, y)` inside `targetPaneId` when DevTools is attached. */
  inspectElementAt(targetPaneId: string, x: number, y: number): void {
    const targetWc = this.getWebContents(targetPaneId);
    if (!targetWc) return;
    this.scheduleInspectElement(targetWc, x, y);
  }

  /** Closes every open DevTools session cleanly (used during window disposal). */
  closeAllDevTools(): void {
    for (const targetPaneId of [...this.devToolsByTarget.keys()]) {
      this.closeDevTools(targetPaneId);
    }
    this.devToolsByTarget.clear();
    this.targetByCompanion.clear();
    this.closingDevToolsTargets.clear();
  }

  // ------------------------------------------------ Memory Saver discard / wake

  getMemorySaver(): MemorySaverScheduler {
    return this.memorySaver;
  }

  updateMemorySaverConfig(config: MemorySaverConfig): void {
    this.memorySaver.updateConfig(config);
    if (this.ownsMemorySaver && config.enabled && !this.memorySaver.isStarted()) {
      this.memorySaver.start();
    }
  }

  startMemorySaver(): void {
    this.memorySaver.start();
  }

  stopMemorySaver(): void {
    this.memorySaver.stop();
  }

  sweepMemorySaverNow(options?: SleepEligibilityOptions): string[] {
    return this.memorySaver.sweepNow(options);
  }

  isSleeping(paneId: string): boolean {
    return this.sleepingPanes.has(paneId);
  }

  getSleepingPane(paneId: string): SleepingPaneSnapshot | null {
    const entry = this.sleepingPanes.get(paneId);
    return entry ? { ...entry } : null;
  }

  getSleepingPaneIds(): string[] {
    return [...this.sleepingPanes.keys()];
  }

  getPaneActivity(paneId: string): PaneActivityState | null {
    const state = this.paneActivity.get(paneId);
    return state ? { ...state } : null;
  }

  /**
   * Updates Memory Saver activity signals for `paneId` (active, focused, audible,
   * fullscreen, pinned) and refreshes `lastActiveAt` when the pane is active.
   */
  markPaneActivity(
    paneId: string,
    patch: Partial<
      Pick<
        PaneActivityState,
        | 'tabId'
        | 'isActivePane'
        | 'isFocused'
        | 'isPinnedTab'
        | 'isAudible'
        | 'isHtmlFullScreen'
        | 'isFloating'
        | 'isVisibleInActiveTab'
      >
    > = {},
  ): void {
    const state = this.ensureActivityState(paneId);
    Object.assign(state, patch);
    if (
      patch.isActivePane ||
      patch.isFocused ||
      patch.isAudible ||
      patch.isHtmlFullScreen ||
      Object.keys(patch).length === 0
    ) {
      state.lastActiveAt = this.now();
    }
    if (patch.tabId && patch.isPinnedTab === undefined) {
      state.isPinnedTab = this.pinnedTabIds.has(patch.tabId);
    }
    this.callbacks.onPaneActivityChange?.(paneId, { ...state });
  }

  /** Updates pinned-tab protection for Memory Saver across all panes belonging to `tabId`. */
  setTabPinned(tabId: string, pinned: boolean): void {
    if (pinned) {
      this.pinnedTabIds.add(tabId);
    } else {
      this.pinnedTabIds.delete(tabId);
    }
    for (const state of this.paneActivity.values()) {
      if (state.tabId === tabId && state.isPinnedTab !== pinned) {
        state.isPinnedTab = pinned;
        this.callbacks.onPaneActivityChange?.(state.paneId, { ...state });
      }
    }
  }

  /**
   * Builds the live `SleepCandidatePane` list reported to `MemorySaverScheduler`.
   * Active, focused, and HTML5-fullscreen panes are reported as `isActivePane: true`,
   * and audible/pinned/loading/DevTools flags are synchronized from live views so
   * active or media-playing panes are never discarded.
   */
  getMemorySaverCandidates(): SleepCandidatePane[] {
    const candidates: SleepCandidatePane[] = [];
    const seen = new Set<string>();

    for (const [paneId, state] of this.paneActivity.entries()) {
      seen.add(paneId);
      const record = this.records.get(paneId);
      const wc = record && !record.view.webContents.isDestroyed() ? record.view.webContents : null;
      const liveAudible = wc ? this.isAudible(wc) : false;
      const liveLoading = wc ? wc.isLoading() : false;
      const liveUrl = (wc ? safeWebContentsUrl(wc) : '') || record?.requestedUrl || state.url;
      const isFullScreen = state.isHtmlFullScreen || record?.isHtmlFullScreen === true;
      const hasDevTools =
        state.hasDevTools ||
        this.devToolsByTarget.has(paneId) ||
        this.isDevToolsCompanionPane(paneId) ||
        Boolean(wc?.isDevToolsOpened());
      const isPinnedTab = state.isPinnedTab || (state.tabId ? this.pinnedTabIds.has(state.tabId) : false);
      const isSleeping = this.sleepingPanes.has(paneId);

      if (liveAudible || isFullScreen || state.isFocused || state.isActivePane) {
        state.lastActiveAt = Math.max(state.lastActiveAt, this.now());
      }
      state.isAudible = liveAudible;
      state.isLoading = liveLoading;
      state.isHtmlFullScreen = isFullScreen;
      state.hasDevTools = hasDevTools;
      state.isPinnedTab = isPinnedTab;
      state.isSleeping = isSleeping;
      if (liveUrl) state.url = liveUrl;

      candidates.push({
        paneId,
        tabId: state.tabId,
        url: state.url,
        isActivePane: state.isActivePane || state.isFocused || isFullScreen,
        isVisibleInActiveTab: state.isVisibleInActiveTab,
        isAudible: liveAudible,
        isPinnedTab,
        isLoading: liveLoading,
        isSleeping,
        hasDevTools,
        isFloating: state.isFloating,
        lastActiveAt: state.lastActiveAt,
      });
    }

    for (const [paneId, record] of this.records.entries()) {
      if (seen.has(paneId)) continue;
      const wc = !record.view.webContents.isDestroyed() ? record.view.webContents : null;
      const url = (wc ? safeWebContentsUrl(wc) : '') || record.requestedUrl || '';
      candidates.push({
        paneId,
        tabId: '',
        url,
        isActivePane: record.isHtmlFullScreen,
        isVisibleInActiveTab: record.mounted,
        isAudible: wc ? this.isAudible(wc) : false,
        isPinnedTab: false,
        isLoading: wc ? wc.isLoading() : false,
        isSleeping: false,
        hasDevTools:
          this.devToolsByTarget.has(paneId) ||
          this.isDevToolsCompanionPane(paneId) ||
          Boolean(wc?.isDevToolsOpened()),
        isFloating: false,
        lastActiveAt: this.now(),
      });
    }

    return candidates;
  }

  /**
   * Discards (destroys) the `WebContentsView` for `paneId` to reclaim Chromium
   * renderer memory while retaining its snapshot URL, title, favicon, zoom, and
   * mute state so it can be recreated seamlessly on wake.
   */
  discardPaneView(
    paneId: string,
    savedSnapshot?: { url?: string; title?: string; faviconUrl?: string },
  ): boolean {
    if (this.sleepingPanes.has(paneId)) return false;
    if (this.isDevToolsCompanionPane(paneId) || this.devToolsByTarget.has(paneId)) {
      return false;
    }

    const record = this.records.get(paneId);
    const activity = this.paneActivity.get(paneId);
    if (!record && !activity && !savedSnapshot?.url) {
      return false;
    }

    const wc = record && !record.view.webContents.isDestroyed() ? record.view.webContents : null;
    if (record?.isHtmlFullScreen || wc?.isDevToolsOpened()) {
      return false;
    }

    const url =
      savedSnapshot?.url ||
      (wc ? safeWebContentsUrl(wc) : '') ||
      record?.requestedUrl ||
      activity?.url ||
      '';
    const title =
      savedSnapshot?.title ||
      (wc ? safeWebContentsTitle(wc) : '') ||
      record?.lastTitle ||
      activity?.title ||
      hostnameOf(url) ||
      'Sleeping Pane';
    const faviconUrl = savedSnapshot?.faviconUrl ?? record?.lastFaviconUrl ?? activity?.faviconUrl;
    const isMuted = wc ? this.isMuted(wc) : (activity?.isMuted ?? false);
    const zoomFactor = record?.zoomFactor ?? this.defaultZoomFactor;

    const sleeping: SleepingPaneSnapshot = {
      paneId,
      url,
      title,
      ...(faviconUrl ? { faviconUrl } : {}),
      zoomFactor,
      isMuted,
      sleptAt: this.now(),
    };

    this.sleepingPanes.set(paneId, sleeping);
    this.resilience.cancelForPane(paneId);
    this.resilience.clearHoverUrl(paneId);

    if (record) {
      record.disposing = true;
      this.disposeRecord(record);
      this.records.delete(paneId);
    }

    const state = this.ensureActivityState(paneId);
    state.url = url;
    state.title = title;
    if (faviconUrl) state.faviconUrl = faviconUrl;
    state.isSleeping = true;
    state.isLoading = false;
    state.isAudible = false;
    state.isFocused = false;
    state.isMuted = isMuted;
    this.callbacks.onPaneActivityChange?.(paneId, { ...state });

    this.callbacks.onMetadata(paneId, {
      url,
      title,
      ...(faviconUrl ? { faviconUrl } : {}),
      isLoading: false,
      isAudible: false,
      isMuted,
    });
    this.callbacks.onPaneSleepChange?.(paneId, true, { ...sleeping });
    return true;
  }

  /**
   * Wakes a sleeping pane by recreating its `WebContentsView`, restoring zoom
   * and mute settings, navigating to its saved URL, and mounting it if visible
   * in the current workspace snapshot.
   */
  wakePaneView(paneId: string, overrideUrl?: string): boolean {
    return this.wakePaneViewInternal(paneId, overrideUrl, true);
  }

  private wakePaneViewInternal(
    paneId: string,
    overrideUrl: string | undefined,
    mountImmediately: boolean,
  ): boolean {
    const sleeping = this.sleepingPanes.get(paneId);
    if (!sleeping) {
      return false;
    }
    this.sleepingPanes.delete(paneId);

    const targetUrl = overrideUrl || sleeping.url;
    const record = this.ensureRecord(paneId, targetUrl, sleeping.isMuted);
    record.lastTitle = sleeping.title;
    if (sleeping.faviconUrl) {
      record.lastFaviconUrl = sleeping.faviconUrl;
    }
    if (Math.abs(sleeping.zoomFactor - 1.0) > 0.005) {
      this.setZoomFactor(paneId, sleeping.zoomFactor);
    }

    const state = this.ensureActivityState(paneId);
    state.url = targetUrl;
    state.title = sleeping.title;
    if (sleeping.faviconUrl) state.faviconUrl = sleeping.faviconUrl;
    state.isSleeping = false;
    state.isMuted = sleeping.isMuted;
    state.lastActiveAt = this.now();
    this.callbacks.onPaneActivityChange?.(paneId, { ...state });

    if (mountImmediately) {
      this.mountWokenOrRecreatedRecord(paneId);
    }
    this.callbacks.onPaneSleepChange?.(paneId, false, null);
    return true;
  }

  /**
   * Reconcile mounted WebContentsViews with both tiled and floating panes of
   * the active workspace snapshot. Returns true when any view was newly
   * attached.
   */
  sync(snapshot: WorkspaceSnapshot | null, options: PaneViewSyncOptions): boolean {
    this.lastSyncedSnapshot = snapshot;
    this.lastSyncedOptions = options;

    for (const [paneId, record] of [...this.records.entries()]) {
      if (!options.openPaneIds.has(paneId)) {
        if (record.isHtmlFullScreen) {
          record.isHtmlFullScreen = false;
          this.callbacks.onHtmlFullScreenChange?.(paneId, false);
        }
        if (this.targetByCompanion.has(paneId)) {
          this.handleCompanionPaneClosed(paneId);
        } else if (this.devToolsByTarget.has(paneId)) {
          this.handleInspectedPaneClosed(paneId, options.openPaneIds);
        }
        record.disposing = true;
        this.disposeRecord(record);
        this.records.delete(paneId);
        if (this.pendingFocusPaneId === paneId) {
          this.pendingFocusPaneId = null;
        }
        this.resilience.clearPane(paneId);
        this.paneActivity.delete(paneId);
      }
    }

    for (const sleepingId of [...this.sleepingPanes.keys()]) {
      if (!options.openPaneIds.has(sleepingId)) {
        this.sleepingPanes.delete(sleepingId);
        this.translationService?.handlePaneClosed(sleepingId);
        this.resilience.clearPane(sleepingId);
        this.paneActivity.delete(sleepingId);
      }
    }

    for (const activityId of [...this.paneActivity.keys()]) {
      if (!options.openPaneIds.has(activityId)) {
        this.paneActivity.delete(activityId);
        this.resilience.clearPane(activityId);
      }
    }

    if (!snapshot) return false;

    this.syncPinnedTabsFromSnapshot(snapshot, options.pinnedTabIds);
    if (snapshot.activePaneId) {
      this.resilience.setActivePane(snapshot.activePaneId);
    }
    if (!snapshot.windowFocused) {
      this.resilience.handleWindowBlur();
    }

    let attached = false;
    const activeIds = new Set<string>();
    const orderedPanes = [
      ...snapshot.panes,
      ...[...(snapshot.floatingPanes ?? [])].sort((a, b) => a.zIndex - b.zIndex),
    ];
    const floatingIds = new Set<string>((snapshot.floatingPanes ?? []).map((fp) => fp.id));
    const activeHtmlFsPaneId =
      options.htmlFullScreenPaneId &&
      orderedPanes.some((pane) => pane.id === options.htmlFullScreenPaneId)
        ? options.htmlFullScreenPaneId
        : null;
    const activeZoomedPaneId =
      !activeHtmlFsPaneId &&
      snapshot.zoomedPaneId &&
      orderedPanes.some((pane) => pane.id === snapshot.zoomedPaneId)
        ? snapshot.zoomedPaneId
        : null;
    const paneHeaderAutoHide = snapshot.paneHeaderAutoHide === true;
    const windowContentSize = options.windowContentSize ?? snapshot.windowSize;

    for (const pane of orderedPanes) {
      activeIds.add(pane.id);
      const tabId = options.paneTabMap?.get(pane.id) ?? snapshot.activeTabId;
      const isFloating = floatingIds.has(pane.id);
      const isActivePane = pane.id === snapshot.activePaneId || pane.isActive;
      const isZoomedTarget = activeZoomedPaneId !== null && pane.id === activeZoomedPaneId;
      const isHiddenByZoom = activeZoomedPaneId !== null && pane.id !== activeZoomedPaneId;

      // Snapshot explicitly marks this pane sleeping -> ensure view is discarded and stay sleeping.
      if (pane.isSleeping === true) {
        if (this.records.has(pane.id)) {
          this.discardPaneView(pane.id, {
            url: pane.url,
            title: pane.title,
            faviconUrl: pane.faviconUrl,
          });
        } else if (!this.sleepingPanes.has(pane.id)) {
          this.sleepingPanes.set(pane.id, {
            paneId: pane.id,
            url: pane.url,
            title: pane.title,
            ...(pane.faviconUrl ? { faviconUrl: pane.faviconUrl } : {}),
            zoomFactor: pane.zoomLevel ?? 1.0,
            isMuted: pane.isMuted,
            sleptAt: pane.sleptAt ?? this.now(),
          });
        }
        this.syncPaneActivityFromSnapshot(pane, {
          tabId,
          isFloating,
          isActivePane: false,
          isVisibleInActiveTab: true,
          isHtmlFullScreen: false,
          isSleeping: true,
        });
        continue;
      }

      // Pane was discarded by Memory Saver: wake on demand when explicitly marked awake,
      // focused/active, zoomed, or navigated to a new URL; otherwise keep discarded.
      const existingSleeping = this.sleepingPanes.get(pane.id);
      if (existingSleeping) {
        const urlChanged = Boolean(pane.url && pane.url !== existingSleeping.url);
        const shouldWake =
          pane.isSleeping === false ||
          isActivePane ||
          isZoomedTarget ||
          pane.id === activeHtmlFsPaneId ||
          urlChanged;
        if (!shouldWake) {
          this.syncPaneActivityFromSnapshot(pane, {
            tabId,
            isFloating,
            isActivePane: false,
            isVisibleInActiveTab: true,
            isHtmlFullScreen: false,
            isSleeping: true,
          });
          continue;
        }
        this.wakePaneViewInternal(pane.id, pane.url || undefined, false);
      }

      const normalClipPlan = resolvePaneCornerClipPlan({
        isFloating,
        paneHeaderAutoHide,
        isHtmlFullScreen: false,
        pane,
        islandRadius: this.borderRadiusRadius,
      });
      const normalBorderRadius = normalClipPlan.mode === 'all-corners' ? normalClipPlan.radius : 0;
      const targetClipPlan: PaneCornerClipPlan =
        activeHtmlFsPaneId === pane.id
          ? { mode: 'none', radius: 0 }
          : normalClipPlan;
      const targetBorderRadius =
        targetClipPlan.mode === 'all-corners' ? targetClipPlan.radius : 0;

      const record = this.ensureRecord(pane.id, pane.url, pane.isMuted, targetBorderRadius);
      if (pane.title) record.lastTitle = pane.title;
      if (pane.faviconUrl) record.lastFaviconUrl = pane.faviconUrl;
      if (!record.isDevToolsHost && pane.url && pane.url !== record.lastSnapshotUrl) {
        record.lastSnapshotUrl = pane.url;
        if (safeWebContentsUrl(record.view.webContents) === pane.url) {
          record.requestedUrl = pane.url;
        } else {
          this.loadUrl(record, pane.url);
        }
      }

      this.syncPaneActivityFromSnapshot(pane, {
        tabId,
        isFloating,
        isActivePane,
        isVisibleInActiveTab: true,
        isHtmlFullScreen: record.isHtmlFullScreen || pane.id === activeHtmlFsPaneId,
        isSleeping: false,
      });

      if (activeHtmlFsPaneId) {
        const presentation = resolvePanePresentation({
          paneId: pane.id,
          normalBounds: paneViewBoundsFor(pane),
          htmlFullScreenPaneId: activeHtmlFsPaneId,
          windowContentSize,
          defaultBorderRadius: normalBorderRadius,
        });
        if (presentation.mounted) {
          if (this.applyPresentation(record, presentation.bounds, { mode: 'none', radius: 0 }, true)) {
            attached = true;
          }
        } else {
          this.applyPresentation(record, presentation.bounds, normalClipPlan, false);
        }
      } else if (isZoomedTarget) {
        // Zoomed pane fills the full workspace content area while siblings stay alive & unmounted.
        if (this.applyPresentation(record, zoomedPaneBoundsFor(pane, snapshot), normalClipPlan, true)) {
          attached = true;
        }
      } else if (isHiddenByZoom) {
        this.applyPresentation(record, paneViewBoundsFor(pane), normalClipPlan, false);
        this.resilience.clearHoverUrl(pane.id);
      } else {
        if (this.applyPresentation(record, paneViewBoundsFor(pane), normalClipPlan, true)) {
          attached = true;
        }
      }
    }

    for (const record of this.records.values()) {
      if (!activeIds.has(record.paneId)) {
        const bgClipPlan = resolvePaneCornerClipPlan({
          isFloating: this.paneActivity.get(record.paneId)?.isFloating === true,
          paneHeaderAutoHide,
          isHtmlFullScreen: false,
          islandRadius: this.borderRadiusRadius,
        });
        this.teardownBottomClip(record);
        this.applyBorderRadius(record, bgClipPlan.mode === 'all-corners' ? bgClipPlan.radius : 0);
        record.appliedCornerClipMode = bgClipPlan.mode;
        record.appliedBottomBorderRadius = bgClipPlan.radius;
        this.unmount(record);
        this.resilience.clearHoverUrl(record.paneId);
        this.syncBackgroundPaneActivity(record, options.paneTabMap?.get(record.paneId));
      }
    }

    for (const [paneId, state] of this.paneActivity.entries()) {
      if (!activeIds.has(paneId) && !this.records.has(paneId)) {
        const mappedTabId = options.paneTabMap?.get(paneId);
        if (mappedTabId) state.tabId = mappedTabId;
        state.isActivePane = false;
        state.isFocused = false;
        state.isVisibleInActiveTab = false;
        state.isPinnedTab = state.tabId ? this.pinnedTabIds.has(state.tabId) : false;
        state.isSleeping = this.sleepingPanes.has(paneId);
      }
    }
    return attached;
  }

  /** Background colour last sampled from a pane's page, or null. */
  getPageBackground(paneId: string): string | null {
    return this.records.get(paneId)?.pageBackground ?? null;
  }

  disposeAll(): void {
    if (this.ownsMemorySaver) {
      this.memorySaver.dispose();
    }
    this.closeAllDevTools();
    for (const record of [...this.records.values()]) {
      record.disposing = true;
      this.disposeRecord(record);
    }
    this.records.clear();
    this.sleepingPanes.clear();
    this.paneActivity.clear();
    this.popupOpenerPaneByWebContents.clear();
    this.pinnedTabIds.clear();
    this.lastSyncedSnapshot = null;
    this.lastSyncedOptions = null;
    if (this.unsubscribeResilience) {
      this.unsubscribeResilience();
      this.unsubscribeResilience = null;
    }
    if (this.ownsResilience) {
      this.resilience.dispose();
    }
  }

  // ---------------------------------------------------------------- internals

  private closeTargetWebContentsDevTools(targetPaneId: string, targetWc: WebContents): void {
    this.closingDevToolsTargets.add(targetPaneId);
    try {
      if (!targetWc.isDestroyed()) {
        targetWc.closeDevTools();
      }
    } catch (error) {
      this.log(`closeDevTools failed for pane ${targetPaneId}: ${String(error)}`);
    } finally {
      this.closingDevToolsTargets.delete(targetPaneId);
    }
  }

  private scheduleInspectElement(targetWc: WebContents, x: number, y: number): void {
    const rx = Math.round(x);
    const ry = Math.round(y);
    const run = (): void => {
      if (targetWc.isDestroyed()) return;
      try {
        targetWc.inspectElement(rx, ry);
      } catch {
        // ignore
      }
    };
    if (targetWc.isDevToolsOpened()) {
      run();
    } else {
      targetWc.once('devtools-opened', run);
    }
  }

  private handleCompanionPaneClosed(companionPaneId: string): void {
    const targetPaneId = this.targetByCompanion.get(companionPaneId);
    if (!targetPaneId) return;
    this.targetByCompanion.delete(companionPaneId);
    this.devToolsByTarget.delete(targetPaneId);
    const targetWc = this.getWebContents(targetPaneId);
    if (targetWc) {
      this.closeTargetWebContentsDevTools(targetPaneId, targetWc);
    }
    this.callbacks.onDevToolsStateChange?.(targetPaneId, false, null);
  }

  private handleInspectedPaneClosed(targetPaneId: string, openPaneIds: Set<string>): void {
    const session = this.devToolsByTarget.get(targetPaneId);
    if (!session) return;
    this.devToolsByTarget.delete(targetPaneId);
    if (session.companionPaneId) {
      this.targetByCompanion.delete(session.companionPaneId);
    }
    const targetWc = this.getWebContents(targetPaneId);
    if (targetWc) {
      this.closeTargetWebContentsDevTools(targetPaneId, targetWc);
    }
    if (session.companionPaneId && openPaneIds.has(session.companionPaneId)) {
      const companionId = session.companionPaneId;
      queueMicrotask(() => {
        this.callbacks.onRequestClosePane?.(companionId);
      });
    }
  }

  private ensureRecord(
    paneId: string,
    initialUrl: string,
    initialMuted = false,
    initialBorderRadius?: number,
  ): PaneViewRecord {
    const existing = this.records.get(paneId);
    if (existing) return existing;

    const isDevToolsHost = isDevToolsPaneUrl(initialUrl);
    const view = new WebContentsView({
      webPreferences: {
        ...(!isDevToolsHost && this.browsingSession ? { session: this.browsingSession } : {}),
        ...(!isDevToolsHost && this.panePreloadPath ? { preload: this.panePreloadPath } : {}),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        // castLabs ECS: keep the legacy plugin/CDM path enabled for Widevine.
        ...(!isDevToolsHost ? { plugins: true } : {}),
        spellcheck: true,
        backgroundThrottling: false,
      },
    });

    const guarded = view as unknown as GuardedView;

    if (typeof guarded.setVisible === 'function') {
      this.setVisibleSupported = true;
    }

    const wc = view.webContents;
    applyPaneVisualZoomLimits(wc, isDevToolsHost);
    if (!isDevToolsHost && initialMuted) {
      try {
        wc.setAudioMuted(true);
      } catch {
        // ignore
      }
    }

    const initialZoomFactor = isDevToolsHost ? 1.0 : this.defaultZoomFactor;
    if (!isDevToolsHost && Math.abs(initialZoomFactor - 1.0) > 0.005) {
      try {
        wc.setZoomLevel(zoomFactorToLevel(initialZoomFactor));
      } catch {
        // ignore
      }
    }

    const record: PaneViewRecord = {
      paneId,
      view,
      bottomClipOuter: null,
      bottomClipInner: null,
      bottomClipInnerAppliedSize: null,
      bottomClipInnerAppliedRadius: null,
      appliedCornerClipMode: 'none',
      appliedBottomBorderRadius: null,
      lastSnapshotUrl: !isDevToolsHost && initialUrl ? initialUrl : null,
      requestedUrl: null,
      appliedBounds: null,
      appliedBorderRadius: null,
      appliedBackgroundColor: null,
      mounted: false,
      pageBackground: null,
      zoomFactor: initialZoomFactor,
      hasCustomZoom: false,
      isDevToolsHost,
      isHtmlFullScreen: false,
      disposing: false,
      lastCertificateError: null,
      lastCertificateErrorUrl: null,
      lastTitle: hostnameOf(initialUrl) || 'New Tab',
    };
    this.records.set(paneId, record);
    this.applyBackgroundColor(record, initialUrl);
    const resolvedInitialRadius =
      initialBorderRadius ?? this.resolveInitialBorderRadiusForPane(paneId);
    this.applyBorderRadius(record, resolvedInitialRadius);
    if (isDevToolsHost) {
      this.attachPointerInputListener(record);
      wc.on('did-navigate', () => {
        applyPaneVisualZoomLimits(wc, true);
      });
      wc.on('dom-ready', () => {
        applyPaneVisualZoomLimits(wc, true);
      });
      wc.on('focus', () => {
        if (!record.mounted || record.disposing) return;
        if (this.shouldSuppressBackgroundFocus(paneId)) return;
        if (this.pendingFocusPaneId && this.pendingFocusPaneId !== paneId) {
          this.pendingFocusPaneId = null;
        }
        this.callbacks.onFocus(paneId);
      });
      wc.on('render-process-gone', (_event, details) => {
        this.log(`devtools pane ${paneId} renderer gone: ${details.reason} (exitCode ${details.exitCode})`);
      });
    } else {
      this.attachWebContentsEvents(record);
      this.watchPageBackground(record);
      if (!this.panePreloadPath) {
        this.webAuthnManager?.attachToWebContents(wc);
      }
    }
    this.callbacks.onWebContentsCreated?.(paneId, wc);

    // Load immediately if the controller URL is already known.
    // Also load `about:blank` explicitly so Chromium initializes a document and
    // RenderWidgetHostView that immediately accepts mouse clicks & `input-event`.
    // Stale `about:blank` commits are ignored when `requestedUrl` moves on.
    if (!isDevToolsHost && initialUrl) {
      this.loadUrl(record, initialUrl);
    }
    if (!isDevToolsHost) {
      const activity = this.ensureActivityState(paneId);
      if (initialUrl) activity.url = initialUrl;
      activity.isMuted = initialMuted;
      activity.isSleeping = false;
    }
    return record;
  }

  /**
   * Pushes a committed URL update back to the workspace controller while keeping
   * `record.lastSnapshotUrl` strictly locked to `pane.url`.
   *
   * INVARIANT: `record.lastSnapshotUrl` MUST ONLY be mutated when `sync()` /
   * `ensureRecord()` consumes a controller `pane.url`, or here immediately
   * before `onMetadata` updates the controller's `pane.url`. Never mutate
   * `lastSnapshotUrl` during in-flight redirects or before `resilience.*`
   * notifications that synchronously trigger `MainWindow.refresh()` -> `sync()`.
   */
  private emitPaneMetadataWithUrl(
    record: PaneViewRecord,
    patch: PaneMetadataPatch & { url: string },
  ): void {
    record.lastSnapshotUrl = patch.url;
    this.callbacks.onMetadata(record.paneId, patch);
  }

  private loadUrl(record: PaneViewRecord, url: string): void {
    record.requestedUrl = url;
    this.applyBackgroundColor(record, url);
    const wc = record.view.webContents;
    if (wc.isDestroyed()) return;
    try {
      prepareWebContentsForUrl(wc, url);
      const promise = wc.loadURL(url);
      if (promise && typeof promise.catch === 'function') {
        promise.catch((error: unknown) => {
          const errLike = error as { code?: unknown; errno?: unknown } | null;
          const message = error instanceof Error ? error.message : String(error);
          const isHandoffCancel =
            (errLike?.code === 'ERR_FAILED' || errLike?.errno === -2) &&
            hasRecentUserAgentHandoff(wc);
          if (
            errLike?.code === 'ERR_ABORTED' ||
            errLike?.errno === -3 ||
            message.includes('ERR_ABORTED') ||
            /\(-3\)/.test(message) ||
            isHandoffCancel
          ) {
            return; // superseded navigation
          }
          this.log(`pane ${record.paneId} failed to load ${url}: ${message}`);
          this.callbacks.onMetadata(record.paneId, { isLoading: false });
        });
      }
    } catch (error) {
      this.log(`pane ${record.paneId} loadURL threw for ${url}: ${String(error)}`);
      this.callbacks.onMetadata(record.paneId, { isLoading: false });
    }
  }

  /**
   * Attaches a main-process Chromium `input-event` listener directly to `record`'s
   * `WebContents` so clicking anywhere inside the pane (top-level page, same- or
   * cross-origin iframes, still-loading pages, `about:blank`, PDFs, error pages,
   * or DevTools companion panes) reliably focuses the pane even when neither
   * `wc.on('focus')` nor `pane-preload.js` fires.
   */
  private attachPointerInputListener(record: PaneViewRecord): void {
    const wc = record.view.webContents;
    const paneId = record.paneId;
    (
      wc as unknown as {
        on(event: 'input-event', listener: (_event: unknown, inputEvent: { type?: string }) => void): void;
      }
    ).on('input-event', (_event, inputEvent) => {
      if (!record.mounted || record.disposing) return;
      const type = inputEvent?.type;
      if (
        type !== 'mouseDown' &&
        type !== 'touchStart' &&
        type !== 'gestureTapDown' &&
        type !== 'contextMenu'
      ) {
        return;
      }
      this.recordUserInteraction(paneId);
      if (this.pendingFocusPaneId && this.pendingFocusPaneId !== paneId) {
        this.pendingFocusPaneId = null;
      }
      this.callbacks.onPointerDown?.(paneId);
    });
  }

  /**
   * Blocks unsolicited background `wc.on('focus')` steals (e.g. a sibling page
   * like YouTube or Wikipedia calling `.focus()` / `autofocus` on load) when
   * another pane was just explicitly focused by the user or main process.
   */
  private shouldSuppressBackgroundFocus(paneId: string): boolean {
    if (this.reassertingFocus) return false;
    const expected = this.lastExplicitFocus;
    if (!expected || expected.paneId === paneId) return false;
    if (this.now() - expected.at > 600) return false;
    const paneInteractionAt = this.lastUserInteractionAt.get(paneId) ?? -1;
    if (paneInteractionAt >= expected.at) return false;

    const expectedRecord = this.records.get(expected.paneId);
    if (!expectedRecord || !expectedRecord.mounted || expectedRecord.disposing) {
      return false;
    }
    const expectedWc = expectedRecord.view.webContents;
    if (
      this.isHostWindowFocused() &&
      !expectedWc.isDestroyed() &&
      !this.isPaneFocused(expected.paneId)
    ) {
      this.reassertingFocus = true;
      try {
        expectedWc.focus();
      } catch {
        // ignore
      } finally {
        this.reassertingFocus = false;
      }
    }
    return true;
  }

  private attachWebContentsEvents(record: PaneViewRecord): void {
    const wc = record.view.webContents;
    const paneId = record.paneId;
    this.attachPointerInputListener(record);

    wc.setWindowOpenHandler((details) => {
      const decision = classifyWindowOpenAction({
        url: details.url,
        disposition: details.disposition,
        features: details.features,
      });
      if (decision.kind === 'allow-popup') {
        notifyGoogleAuthPopupOpening(wc.session, details.url);
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            width: decision.width,
            height: decision.height,
            autoHideMenuBar: true,
            webPreferences: {
              ...(this.browsingSession ? { session: this.browsingSession } : {}),
              ...(this.panePreloadPath ? { preload: this.panePreloadPath } : {}),
              contextIsolation: true,
              sandbox: true,
              nodeIntegration: false,
            },
          },
        };
      }
      if (decision.kind === 'route') {
        if (decision.target === 'split' && this.callbacks.onRequestSplit) {
          this.callbacks.onRequestSplit(paneId, 'right', decision.url);
        } else {
          this.callbacks.onRequestNewTab(decision.url);
        }
      } else if (details.url) {
        this.log(`blocked popup for non-web URL: ${details.url}`);
      }
      return { action: 'deny' };
    });

    wc.on('did-create-window', (childWindow) => {
      const popupWc = childWindow?.webContents;
      if (!popupWc || popupWc.isDestroyed()) return;
      applyPaneVisualZoomLimits(popupWc, false);
      if (!this.panePreloadPath) {
        this.webAuthnManager?.attachToWebContents(popupWc);
      }
      const popupWcId = popupWc.id;
      this.popupOpenerPaneByWebContents.set(popupWc, paneId);
      popupWc.once('destroyed', () => {
        this.popupOpenerPaneByWebContents.delete(popupWc);
        this.webAuthnManager?.cancelHybridForSenderWebContents(popupWcId);
      });
      popupWc.on('did-navigate-in-page', (_ev, navUrl, isMainFrame) => {
        if (!isMainFrame || !navUrl || popupWc.isDestroyed()) return;
        if (isGooglePasskeyChallengeUrl(navUrl)) {
          try {
            popupWc.send(CH_WEBAUTHN_RECHECK);
          } catch {
            // ignore
          }
        }
      });
      popupWc.on('did-navigate', () => {
        applyPaneVisualZoomLimits(popupWc, false);
        this.syncPasswordManagerEnabledForWebContents(popupWc);
      });
      popupWc.on('dom-ready', () => {
        applyPaneVisualZoomLimits(popupWc, false);
        this.syncPasswordManagerEnabledForWebContents(popupWc);
      });
    });

    wc.on('context-menu', (_event, params) => {
      this.showContextMenu(record, params);
    });

    wc.on('will-navigate', (_event, url) => {
      if (typeof url === 'string' && url) {
        this.emitWebNavigationHook(record, wc, {
          kind: 'will-navigate',
          url,
          isMainFrame: true,
        });
      }
    });

    wc.on('did-start-navigation', (_event, url, isInPlace, isMainFrame, frameProcessId, frameRoutingId) => {
      const navUrl = typeof url === 'string' ? url : '';
      const mainFrame = isMainFrame !== false;
      if (navUrl) {
        this.emitWebNavigationHook(record, wc, {
          kind: 'did-start-navigation',
          url: navUrl,
          isMainFrame: mainFrame,
          isInPlace: Boolean(isInPlace),
          frameProcessId: typeof frameProcessId === 'number' ? frameProcessId : undefined,
          frameRoutingId: typeof frameRoutingId === 'number' ? frameRoutingId : undefined,
        });
      }
      if (!isMainFrame || isInPlace) return;
      if (
        url.toLowerCase() === 'about:blank' &&
        record.requestedUrl &&
        record.requestedUrl.toLowerCase() !== 'about:blank'
      ) {
        return;
      }
      const prevUrl = safeWebContentsUrl(wc) || record.requestedUrl || record.lastSnapshotUrl;
      if (prevUrl && url && !sameOrigin(prevUrl, url)) {
        this.webAuthnManager?.cancelForPane(paneId);
        this.passwordManager?.cancelForPane(paneId);
      } else if (url) {
        this.passwordManager?.handlePaneNavigation(paneId, url);
      }
      this.translationService?.handlePaneNavigation(paneId, url, { isInPage: false });
      this.applyBackgroundColor(record, url);
      if (!sameOrigin(record.lastCertificateErrorUrl, url)) {
        record.lastCertificateError = null;
        record.lastCertificateErrorUrl = null;
      }
      this.resilience.handleNavigationStart(paneId, url, { initialProgress: 0.15 });
      const activity = this.ensureActivityState(paneId);
      activity.url = url;
      activity.isLoading = true;
      activity.lastActiveAt = this.now();
    });

    wc.on('did-redirect-navigation', (_event, url, isInPlace, isMainFrame) => {
      if (!isMainFrame || isInPlace) return;
      if (
        url &&
        !(url.toLowerCase() === 'about:blank' &&
          record.requestedUrl &&
          record.requestedUrl.toLowerCase() !== 'about:blank')
      ) {
        record.requestedUrl = url;
        this.applyBackgroundColor(record, url);
      }
      if (!sameOrigin(record.lastCertificateErrorUrl, url)) {
        record.lastCertificateError = null;
        record.lastCertificateErrorUrl = null;
      }
      this.resilience.setSecurityState(paneId, url, record.lastCertificateError ?? false);
      this.resilience.setLoadProgress(paneId, 0.25);
    });

    wc.on('update-target-url', (_event, url) => {
      // Chromium emits `update-target-url` even when the pointer crosses a link
      // inside an unfocused background window. Ignore non-empty hover URLs
      // while the host window is unfocused so hovering never triggers passive
      // HUD updates or pulls the unfocused window forward on macOS.
      const hasUrl = typeof url === 'string' && url.trim().length > 0;
      if (hasUrl && !this.isHostWindowFocused()) {
        return;
      }
      this.resilience.setHoverUrl(paneId, url);
    });

    wc.on('login', (event, authenticationResponseDetails, authInfo, callback) => {
      const hasHandler =
        Boolean(this.callbacks.onHttpAuthRequest) ||
        Boolean(this.callbacks.onResilienceChange) ||
        this.hasExternalResilience;
      event.preventDefault();
      if (!hasHandler) {
        this.log(
          `pane ${paneId} HTTP auth challenge for ${authInfo.host} cancelled (no handler registered)`,
        );
        callback();
        return;
      }
      const prompt = this.resilience.enqueueAuth(
        {
          paneId,
          host: authInfo.host,
          port: authInfo.port,
          realm: authInfo.realm,
          scheme: authInfo.scheme,
          isProxy: authInfo.isProxy,
          url: authenticationResponseDetails.url,
        },
        callback,
      );
      this.callbacks.onHttpAuthRequest?.(paneId, prompt, mapHttpAuthPromptToContract(prompt));
    });

    wc.on('certificate-error', (event, url, error, certificate, callback, isMainFrame) => {
      const certInfo = extractCertificateInfo(certificate);
      const mainFrame = isMainFrame !== false;
      if (mainFrame) {
        record.lastCertificateError = error;
        record.lastCertificateErrorUrl = url;
        if (certInfo) {
          this.resilience.setCertificateInfo(paneId, certInfo);
        }
        this.resilience.setSecurityState(paneId, url, error);
      }
      const overrideTrusted = this.callbacks.onCertificateError?.(paneId, {
        url,
        error,
        certificate: certInfo,
        isMainFrame: mainFrame,
      });
      if (overrideTrusted === true) {
        event.preventDefault();
        callback(true);
      }
    });

    wc.on('did-navigate', (_event, url) => {
      applyPaneVisualZoomLimits(wc, false);
      this.syncPasswordManagerEnabledForWebContents(wc);
      if (
        url.toLowerCase() === 'about:blank' &&
        record.requestedUrl &&
        record.requestedUrl.toLowerCase() !== 'about:blank'
      ) {
        return;
      }
      this.emitWebNavigationHook(record, wc, {
        kind: 'did-navigate',
        url,
        isMainFrame: true,
      });
      const prevUrl = record.requestedUrl || record.lastSnapshotUrl;
      if (prevUrl && url && !sameOrigin(prevUrl, url)) {
        this.webAuthnManager?.cancelForPane(paneId);
        this.passwordManager?.cancelForPane(paneId);
      } else if (url) {
        this.passwordManager?.handlePaneNavigation(paneId, url);
      }
      this.translationService?.handlePaneNavigation(paneId, url, { isInPage: false });
      record.requestedUrl = url;
      this.applyBackgroundColor(record, url);
      const certError = sameOrigin(record.lastCertificateErrorUrl, url)
        ? record.lastCertificateError
        : null;
      if (!certError) {
        record.lastCertificateError = null;
        record.lastCertificateErrorUrl = null;
      }
      this.resilience.handleNavigationCommit(paneId, url, certError ?? false);
      this.resilience.setLoadProgress(paneId, 0.55);
      const activity = this.ensureActivityState(paneId);
      activity.url = url;
      activity.lastActiveAt = this.now();
      const liveTitle = resolveLivePageTitle(wc, url, true);
      const navMeta: PaneMetadataPatch & { url: string } = { ...this.navigationPatch(record), url };
      if (liveTitle) {
        navMeta.title = liveTitle;
      }
      this.emitPaneMetadataWithUrl(record, navMeta);
      const currentTitle = liveTitle || hostnameOf(url) || url;
      record.lastTitle = currentTitle;
      activity.title = currentTitle;
      this.callbacks.onNavigationEvent?.({
        paneId,
        type: 'navigate',
        url,
        title: currentTitle,
      });
      if (Math.abs(record.zoomFactor - 1.0) > 0.005) {
        try {
          wc.setZoomLevel(zoomFactorToLevel(record.zoomFactor));
        } catch {
          // ignore
        }
      }
      // Preserve native focus across initial cross-process RenderWidgetHost swaps
      // on newly opened / explicitly focused panes.
      if (
        this.lastExplicitFocus?.paneId === paneId &&
        this.now() - this.lastExplicitFocus.at <= 3000 &&
        record.mounted &&
        !record.disposing &&
        !this.isPaneFocused(paneId) &&
        this.isHostWindowFocused()
      ) {
        try {
          wc.focus();
        } catch {
          // ignore
        }
      }
    });

    wc.on(
      'did-frame-navigate',
      (_event, url, _httpResponseCode, _httpStatusText, isMainFrame, frameProcessId, frameRoutingId) => {
        if (isMainFrame) return;
        if (typeof url === 'string' && url) {
          this.emitWebNavigationHook(record, wc, {
            kind: 'did-navigate',
            url,
            isMainFrame: false,
            frameProcessId: typeof frameProcessId === 'number' ? frameProcessId : undefined,
            frameRoutingId: typeof frameRoutingId === 'number' ? frameRoutingId : undefined,
          });
        }
      },
    );

    wc.on('did-navigate-in-page', (_event, url, isMainFrame, frameProcessId, frameRoutingId) => {
      this.emitWebNavigationHook(record, wc, {
        kind: 'did-navigate-in-page',
        url,
        isMainFrame: isMainFrame !== false,
        isInPlace: true,
        frameProcessId: typeof frameProcessId === 'number' ? frameProcessId : undefined,
        frameRoutingId: typeof frameRoutingId === 'number' ? frameRoutingId : undefined,
      });
      if (!isMainFrame) return;
      this.syncPasswordManagerEnabledForWebContents(wc);
      record.requestedUrl = url;
      this.translationService?.handlePaneNavigation(paneId, url, { isInPage: true });
      if (url && isGooglePasskeyChallengeUrl(url) && !wc.isDestroyed()) {
        try {
          wc.send(CH_WEBAUTHN_RECHECK);
        } catch {
          // ignore
        }
      }
      const certError = sameOrigin(record.lastCertificateErrorUrl, url)
        ? record.lastCertificateError
        : null;
      this.resilience.setSecurityState(paneId, url, certError ?? false);
      const activity = this.ensureActivityState(paneId);
      activity.url = url;
      activity.lastActiveAt = this.now();
      const liveTitle = resolveLivePageTitle(wc, url, false);
      const navMeta: PaneMetadataPatch & { url: string } = { ...this.navigationPatch(record), url };
      if (liveTitle) {
        navMeta.title = liveTitle;
      }
      this.emitPaneMetadataWithUrl(record, navMeta);
      const currentTitle = liveTitle || record.lastTitle || hostnameOf(url) || url;
      record.lastTitle = currentTitle;
      activity.title = currentTitle;
      this.callbacks.onNavigationEvent?.({
        paneId,
        type: 'navigate',
        url,
        title: currentTitle,
      });
    });

    wc.on('page-title-updated', (_event, title) => {
      const currentUrl = safeWebContentsUrl(wc);
      const fallback = hostnameOf(currentUrl) || 'New Tab';
      const trimmed = typeof title === 'string' ? title.replace(/\s+/g, ' ').trim() : '';
      const cleanTitle =
        trimmed && !isPlaceholderPageTitle(trimmed, currentUrl) ? trimmed : fallback;
      record.lastTitle = cleanTitle;
      const activity = this.ensureActivityState(paneId);
      activity.title = cleanTitle;
      this.callbacks.onMetadata(paneId, { title: cleanTitle });
      if (currentUrl) {
        this.callbacks.onNavigationEvent?.({
          paneId,
          type: 'title',
          url: currentUrl,
          title: cleanTitle,
        });
      }
    });

    wc.on('page-favicon-updated', (_event, favicons) => {
      const faviconUrl = favicons.find((icon) => typeof icon === 'string' && icon.length > 0);
      if (faviconUrl) {
        record.lastFaviconUrl = faviconUrl;
        const activity = this.ensureActivityState(paneId);
        activity.faviconUrl = faviconUrl;
        this.callbacks.onMetadata(paneId, { faviconUrl });
        const currentUrl = safeWebContentsUrl(wc);
        if (currentUrl) {
          this.callbacks.onNavigationEvent?.({
            paneId,
            type: 'favicon',
            url: currentUrl,
            faviconUrl,
          });
        }
      }
    });

    wc.on('found-in-page', (_event, result) => {
      this.callbacks.onFoundInPage?.(paneId, {
        requestId: result.requestId,
        activeMatchOrdinal: result.activeMatchOrdinal,
        matches: result.matches,
        finalUpdate: result.finalUpdate,
      });
    });

    wc.on('did-start-loading', () => {
      const currentUrl = safeWebContentsUrl(wc) || record.requestedUrl || undefined;
      if (this.resilience.getPaneState(paneId).loadProgress === 0) {
        this.resilience.handleNavigationStart(paneId, currentUrl, { initialProgress: 0.12 });
      }
      const activity = this.ensureActivityState(paneId);
      activity.isLoading = true;
      this.callbacks.onPaneActivityChange?.(paneId, { ...activity });
      this.callbacks.onMetadata(paneId, { isLoading: true });
    });

    wc.on('did-stop-loading', () => {
      const stoppedUrl = safeWebContentsUrl(wc);
      if (
        stoppedUrl.toLowerCase() === 'about:blank' &&
        record.requestedUrl &&
        record.requestedUrl.toLowerCase() !== 'about:blank'
      ) {
        return;
      }
      this.resilience.handleNavigationFinish(paneId);
      const activity = this.ensureActivityState(paneId);
      activity.isLoading = false;
      this.callbacks.onPaneActivityChange?.(paneId, { ...activity });
      this.callbacks.onMetadata(paneId, { isLoading: false, ...this.navigationPatch(record) });
    });

    wc.on('dom-ready', () => {
      applyPaneVisualZoomLimits(wc, false);
      this.syncPasswordManagerEnabledForWebContents(wc);
      this.resilience.setLoadProgress(paneId, 0.8);
      this.emitWebNavigationHook(record, wc, {
        kind: 'dom-ready',
        url: safeWebContentsUrl(wc) || record.requestedUrl || '',
        isMainFrame: true,
      });
      this.pushNavState(record);
      if (
        this.lastExplicitFocus?.paneId === paneId &&
        this.now() - this.lastExplicitFocus.at <= 3000 &&
        record.mounted &&
        !record.disposing &&
        !this.isPaneFocused(paneId) &&
        this.isHostWindowFocused()
      ) {
        try {
          wc.focus();
        } catch {
          // ignore
        }
      }
    });

    wc.on('did-finish-load', () => {
      this.resilience.setLoadProgress(paneId, 1.0);
      this.syncPasswordManagerEnabledForWebContents(wc);
      const finishedUrl = safeWebContentsUrl(wc) || record.requestedUrl || '';
      if (
        finishedUrl.toLowerCase() === 'about:blank' &&
        record.requestedUrl &&
        record.requestedUrl.toLowerCase() !== 'about:blank'
      ) {
        return;
      }
      this.emitWebNavigationHook(record, wc, {
        kind: 'did-finish-load',
        url: finishedUrl,
        isMainFrame: true,
      });
      const isSettled = !wc.isDestroyed() && !wc.isLoading();
      if (finishedUrl && isSettled) {
        record.requestedUrl = finishedUrl;
      }
      const liveTitle = resolveLivePageTitle(wc, finishedUrl, false);
      if (liveTitle) {
        if (record.lastTitle !== liveTitle) {
          record.lastTitle = liveTitle;
          const activity = this.ensureActivityState(paneId);
          activity.title = liveTitle;
          if (finishedUrl && isSettled) {
            this.emitPaneMetadataWithUrl(record, {
              title: liveTitle,
              url: finishedUrl,
            });
          } else {
            this.callbacks.onMetadata(paneId, { title: liveTitle });
          }
        }
      } else if (
        finishedUrl &&
        finishedUrl.toLowerCase() !== 'about:blank' &&
        (!record.lastTitle || isPlaceholderPageTitle(record.lastTitle, finishedUrl))
      ) {
        const fallback = hostnameOf(finishedUrl);
        if (fallback) {
          record.lastTitle = fallback;
          const activity = this.ensureActivityState(paneId);
          activity.title = fallback;
          if (isSettled) {
            this.emitPaneMetadataWithUrl(record, { title: fallback, url: finishedUrl });
          } else {
            this.callbacks.onMetadata(paneId, { title: fallback });
          }
        }
      }
    });

    wc.on('did-frame-finish-load', (_event, isMainFrame, frameProcessId, frameRoutingId) => {
      if (isMainFrame) return;
      this.emitWebNavigationHook(record, wc, {
        kind: 'did-finish-load',
        url: safeWebContentsUrl(wc) || '',
        isMainFrame: false,
        frameProcessId: typeof frameProcessId === 'number' ? frameProcessId : undefined,
        frameRoutingId: typeof frameRoutingId === 'number' ? frameRoutingId : undefined,
      });
    });

    wc.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame, frameProcessId, frameRoutingId) => {
      if (errorCode !== -3) {
        this.emitWebNavigationHook(record, wc, {
          kind: 'did-fail-load',
          url: validatedURL || record.requestedUrl || safeWebContentsUrl(wc),
          isMainFrame: isMainFrame !== false,
          frameProcessId: typeof frameProcessId === 'number' ? frameProcessId : undefined,
          frameRoutingId: typeof frameRoutingId === 'number' ? frameRoutingId : undefined,
          errorCode,
          errorDescription,
        });
      }
      if (!isMainFrame || errorCode === -3) return; // -3 = ERR_ABORTED
      this.log(`pane ${paneId} did-fail-load (${errorCode} ${errorDescription}) ${validatedURL}`);
      const failedUrl = validatedURL || record.requestedUrl || safeWebContentsUrl(wc);
      if (isCertificateErrorCode(errorCode, errorDescription)) {
        record.lastCertificateError = errorDescription || String(errorCode);
        record.lastCertificateErrorUrl = failedUrl;
      }
      const nav = this.navigationPatch(record);
      const recorded = this.resilience.recordLoadError(
        paneId,
        errorCode,
        errorDescription,
        failedUrl,
        Boolean(nav.canGoBack),
      );
      const activity = this.ensureActivityState(paneId);
      activity.isLoading = false;
      this.callbacks.onPaneActivityChange?.(paneId, { ...activity });
      this.callbacks.onMetadata(paneId, { ...nav, isLoading: false });
      if (recorded) {
        this.callbacks.onLoadError?.(paneId, recorded, mapResilienceErrorToContract(recorded));
      }
    });

    wc.on('media-started-playing', () => {
      const audible = this.isAudible(wc);
      const muted = this.isMuted(wc);
      this.recordAudibleActivity(paneId, audible, muted);
      this.callbacks.onMetadata(paneId, {
        isAudible: audible,
        isMuted: muted,
      });
    });

    wc.on('media-paused', () => {
      const audible = this.isAudible(wc);
      const muted = this.isMuted(wc);
      this.recordAudibleActivity(paneId, audible, muted);
      this.callbacks.onMetadata(paneId, {
        isAudible: audible,
        isMuted: muted,
      });
    });

    (wc as unknown as { on(event: string, listener: () => void): void }).on(
      'audio-state-changed',
      () => {
        const audible = this.isAudible(wc);
        const muted = this.isMuted(wc);
        this.recordAudibleActivity(paneId, audible, muted);
        this.callbacks.onMetadata(paneId, {
          isAudible: audible,
          isMuted: muted,
        });
      },
    );

    wc.on('focus', () => {
      if (!record.mounted || record.disposing) return;
      if (this.shouldSuppressBackgroundFocus(paneId)) return;
      if (this.pendingFocusPaneId && this.pendingFocusPaneId !== paneId) {
        this.pendingFocusPaneId = null;
      }
      this.recordFocusActivity(paneId, true);
      this.resilience.setActivePane(paneId);
      this.callbacks.onFocus(paneId);
    });

    wc.on('blur', () => {
      this.recordFocusActivity(paneId, false);
      this.resilience.clearHoverUrl(paneId);
    });

    wc.on('devtools-opened', () => {
      if (wc.devToolsWebContents) {
        applyPaneVisualZoomLimits(wc.devToolsWebContents, true);
      }
      const existing = this.devToolsByTarget.get(paneId);
      const mode: DevToolsMode = existing?.mode ?? 'detached';
      if (!existing) {
        this.devToolsByTarget.set(paneId, { targetPaneId: paneId, mode });
      }
      const activity = this.ensureActivityState(paneId);
      activity.hasDevTools = true;
      this.callbacks.onPaneActivityChange?.(paneId, { ...activity });
      this.callbacks.onDevToolsStateChange?.(paneId, true, mode);
    });

    wc.on('devtools-closed', () => {
      if (this.closingDevToolsTargets.has(paneId)) return;
      const session = this.devToolsByTarget.get(paneId);
      this.devToolsByTarget.delete(paneId);
      if (session?.companionPaneId) {
        const companionId = session.companionPaneId;
        this.targetByCompanion.delete(companionId);
        queueMicrotask(() => {
          this.callbacks.onRequestClosePane?.(companionId);
        });
      }
      const activity = this.ensureActivityState(paneId);
      activity.hasDevTools = false;
      this.callbacks.onPaneActivityChange?.(paneId, { ...activity });
      this.callbacks.onDevToolsStateChange?.(paneId, false, null);
    });

    wc.on('enter-html-full-screen', () => {
      record.isHtmlFullScreen = true;
      const activity = this.ensureActivityState(paneId);
      activity.isHtmlFullScreen = true;
      activity.lastActiveAt = this.now();
      this.callbacks.onPaneActivityChange?.(paneId, { ...activity });
      this.callbacks.onHtmlFullScreenChange?.(paneId, true);
    });

    wc.on('leave-html-full-screen', () => {
      record.isHtmlFullScreen = false;
      const activity = this.ensureActivityState(paneId);
      activity.isHtmlFullScreen = false;
      activity.lastActiveAt = this.now();
      this.callbacks.onPaneActivityChange?.(paneId, { ...activity });
      this.callbacks.onHtmlFullScreenChange?.(paneId, false);
    });

    const webContentsTabId = typeof wc.id === 'number' && Number.isInteger(wc.id) ? wc.id : null;
    wc.on('destroyed', () => {
      if (!this.callbacks.onWebNavigationEvent && webContentsTabId !== null) {
        const ses = this.browsingSession ?? wc.session;
        if (ses && !isIsolatedShellSession(ses)) {
          chromeExtensionBridgeRegistry.clearTabState(ses, webContentsTabId);
        }
      }
      if (record.isHtmlFullScreen) {
        record.isHtmlFullScreen = false;
        this.callbacks.onHtmlFullScreenChange?.(paneId, false);
      }
      if (!record.disposing) {
        this.resilience.cancelForPane(paneId);
        this.webAuthnManager?.cancelForPane(paneId);
        this.resilience.clearHoverUrl(paneId);
      }
    });

    wc.on('render-process-gone', (_event, details) => {
      this.log(`pane ${paneId} renderer gone: ${details.reason} (exitCode ${details.exitCode})`);
      this.webAuthnManager?.cancelForPane(paneId);
      if (record.isHtmlFullScreen) {
        record.isHtmlFullScreen = false;
        this.callbacks.onHtmlFullScreenChange?.(paneId, false);
      }
      if (record.disposing || this.sleepingPanes.has(paneId) || details.reason === 'clean-exit') {
        return;
      }
      const failedUrl = safeWebContentsUrl(wc) || record.requestedUrl || '';
      this.translationService?.handlePaneNavigation(paneId, failedUrl, { isInPage: false });
      const nav = this.navigationPatch(record);
      const crash = this.resilience.recordCrash(
        paneId,
        details.reason,
        failedUrl,
        Boolean(nav.canGoBack),
      );
      const activity = this.ensureActivityState(paneId);
      activity.isLoading = false;
      activity.isAudible = false;
      activity.isHtmlFullScreen = false;
      this.callbacks.onPaneActivityChange?.(paneId, { ...activity });
      this.callbacks.onMetadata(paneId, { isLoading: false, isAudible: false });
      this.callbacks.onLoadError?.(paneId, crash, mapResilienceErrorToContract(crash));
      this.callbacks.onRenderProcessGone?.(paneId, crash, details);
    });
  }

  private emitWebNavigationHook(
    record: PaneViewRecord,
    wc: WebContents,
    event: Omit<PaneWebNavigationEvent, 'paneId' | 'tabId' | 'processId' | 'timeStamp'>,
  ): void {
    if (record.isDevToolsHost) return;
    try {
      if (wc.isDestroyed()) return;
    } catch {
      return;
    }
    const tabId = typeof wc.id === 'number' && Number.isInteger(wc.id) && wc.id > 0 ? wc.id : -1;
    if (tabId <= 0) return;
    const targetSession = this.browsingSession ?? wc.session;
    if (targetSession && isIsolatedShellSession(targetSession)) return;

    let processId = -1;
    try {
      const rawPid =
        typeof (wc as unknown as { getOSProcessId?: () => number }).getOSProcessId === 'function'
          ? (wc as unknown as { getOSProcessId(): number }).getOSProcessId()
          : -1;
      if (typeof rawPid === 'number' && Number.isFinite(rawPid)) processId = rawPid;
    } catch {
      // ignore
    }

    const payload: PaneWebNavigationEvent = {
      ...event,
      paneId: record.paneId,
      tabId,
      processId,
      timeStamp: this.now(),
    };

    try {
      if (this.callbacks.onWebNavigationEvent) {
        this.callbacks.onWebNavigationEvent(record.paneId, payload);
      } else if (targetSession) {
        chromeExtensionBridgeRegistry.handleWebNavigationEvent(targetSession, payload);
      }
    } catch {
      // Never let webNavigation hooks disrupt pane navigation.
    }
  }

  private showContextMenu(record: PaneViewRecord, params: ContextMenuParams): void {
    const wc = record.view.webContents;
    if (wc.isDestroyed()) return;
    const paneId = record.paneId;
    const nav = this.navigationPatch(record);
    const isZoomed = this.lastSyncedSnapshot?.zoomedPaneId === paneId;
    const targetSession = this.browsingSession ?? wc.session;
    const contextMenus =
      !record.isDevToolsHost && targetSession && !isIsolatedShellSession(targetSession)
        ? chromeExtensionBridgeRegistry.getContextMenusRegistry(targetSession)
        : null;
    const pageUrl = params.pageURL || safeWebContentsUrl(wc) || record.requestedUrl || '';
    const frameUrl =
      params.frameURL && params.frameURL !== pageUrl ? params.frameURL : undefined;
    const extensionMenuItems = contextMenus
      ? contextMenus.getMenuItemsForContext({
          pageUrl,
          ...(frameUrl ? { frameUrl } : {}),
          ...(params.selectionText ? { selectionText: params.selectionText } : {}),
          ...(params.linkURL ? { linkUrl: params.linkURL } : {}),
          ...(params.srcURL ? { srcUrl: params.srcURL } : {}),
          ...(params.mediaType && params.mediaType !== 'none'
            ? { mediaType: params.mediaType }
            : {}),
          isEditable: params.isEditable,
          isFrame: Boolean(frameUrl),
        })
      : [];
    const translationState = this.translationService?.getPaneState(paneId) ?? null;
    const isTranslated =
      translationState?.status === 'translated' ||
      translationState?.status === 'translating' ||
      translationState?.status === 'downloading-pack';
    const canOfferTranslation =
      !record.isDevToolsHost && isWebUrl(pageUrl) && Boolean(this.translationService);
    const template = buildPaneContextMenuTemplate(params, {
      canGoBack: Boolean(nav.canGoBack),
      canGoForward: Boolean(nav.canGoForward),
      isZoomed,
      openLinkInSplitRight: (url) => {
        if (this.callbacks.onRequestSplit) {
          this.callbacks.onRequestSplit(paneId, 'right', url);
        } else {
          this.callbacks.onRequestNewTab(url);
        }
      },
      openLinkInSplitBelow: (url) => {
        if (this.callbacks.onRequestSplit) {
          this.callbacks.onRequestSplit(paneId, 'bottom', url);
        } else {
          this.callbacks.onRequestNewTab(url);
        }
      },
      openLinkInNewTab: (url) => this.callbacks.onRequestNewTab(url),
      copyText: (text) => clipboard.writeText(text),
      saveImage: (srcUrl) => {
        try {
          wc.downloadURL(srcUrl);
        } catch (error) {
          this.log(`save image failed for ${srcUrl}: ${String(error)}`);
        }
      },
      copyImageAt: (x, y) => {
        try {
          wc.copyImageAt(x, y);
        } catch {
          // ignore
        }
      },
      goBack: () => this.goBack(paneId),
      goForward: () => this.goForward(paneId),
      reload: () => this.reload(paneId),
      hardReload: () => this.reload(paneId, { ignoreCache: true }),
      ...(this.callbacks.onOpenSiteInfo
        ? { openSiteInfo: () => this.callbacks.onOpenSiteInfo?.(paneId) }
        : {}),
      copyPageUrl: () => {
        if (this.callbacks.onCopyPaneUrl) {
          this.callbacks.onCopyPaneUrl(paneId);
          return;
        }
        const currentUrl = safeWebContentsUrl(wc) || record.requestedUrl;
        if (currentUrl) {
          clipboard.writeText(currentUrl);
        }
      },
      printPage: () => {
        if (this.callbacks.onPrintPane) {
          this.callbacks.onPrintPane(paneId);
          return;
        }
        void this.printPane(paneId);
      },
      viewPageSource: () => {
        this.viewPaneSource(paneId);
      },
      ...(this.callbacks.onToggleZoomPane
        ? { toggleZoomPane: () => this.callbacks.onToggleZoomPane?.(paneId) }
        : {}),
      ...(this.callbacks.onDuplicatePane
        ? { duplicatePane: () => this.callbacks.onDuplicatePane?.(paneId) }
        : {}),
      sleepPane: () => {
        if (this.callbacks.onSleepPane) {
          this.callbacks.onSleepPane(paneId);
          return;
        }
        this.discardPaneView(paneId);
      },
      ...(canOfferTranslation
        ? {
            isTranslated,
            translatePage: () => {
              if (this.callbacks.onTranslatePane) {
                this.callbacks.onTranslatePane(paneId);
              } else {
                void this.translationService?.translatePane(paneId);
              }
            },
            revertPageTranslation: () => {
              if (this.callbacks.onRevertPaneTranslation) {
                this.callbacks.onRevertPaneTranslation(paneId);
              } else {
                this.translationService?.revertPane(paneId);
              }
            },
          }
        : {}),
      inspectElement: (x, y) => {
        if (this.callbacks.onInspectElement) {
          this.callbacks.onInspectElement(paneId, x, y);
          return;
        }
        try {
          wc.inspectElement(x, y);
        } catch (error) {
          this.log(`inspectElement failed for pane ${paneId}: ${String(error)}`);
        }
      },
      ...(extensionMenuItems.length > 0
        ? {
            extensionMenuItems,
            onExtensionMenuItemClick: (extensionId, info) => {
              if (!targetSession) return;
              const tabInfo =
                this.callbacks.getChromeTabInfo?.(paneId) ??
                chromeExtensionBridgeRegistry.findTabById(targetSession, wc.id);
              chromeExtensionBridgeRegistry.dispatchContextMenuClicked(
                targetSession,
                extensionId,
                info,
                tabInfo,
              );
            },
          }
        : {}),
    });

    try {
      const menu = Menu.buildFromTemplate(template);
      if (this.hostWindow && !this.hostWindow.isDestroyed()) {
        try {
          menu.popup({ window: this.hostWindow });
          return;
        } catch {
          // Fall through to default popup target.
        }
      }
      menu.popup();
    } catch (error) {
      this.log(`context menu popup failed: ${String(error)}`);
    }
  }

  private navigationPatch(record: PaneViewRecord): PaneMetadataPatch {
    const wc = record.view.webContents;
    const history = (wc as unknown as {
      navigationHistory?: { canGoBack?(): boolean; canGoForward?(): boolean };
    }).navigationHistory;
    let canGoBack = false;
    let canGoForward = false;
    try {
      if (history && typeof history.canGoBack === 'function' && typeof history.canGoForward === 'function') {
        canGoBack = history.canGoBack();
        canGoForward = history.canGoForward();
      } else {
        const legacy = wc as unknown as { canGoBack?: () => boolean; canGoForward?: () => boolean };
        canGoBack = typeof legacy.canGoBack === 'function' ? legacy.canGoBack() : false;
        canGoForward = typeof legacy.canGoForward === 'function' ? legacy.canGoForward() : false;
      }
    } catch {
      // ignore
    }
    const patch: PaneMetadataPatch = {
      isLoading: wc.isLoading(),
      canGoBack,
      canGoForward,
      isAudible: this.isAudible(wc),
      isMuted: this.isMuted(wc),
    };
    this.pushNavState(record, canGoBack, canGoForward);
    return patch;
  }

  private pushNavState(record: PaneViewRecord, canGoBack?: boolean, canGoForward?: boolean): void {
    const wc = record.view.webContents;
    if (wc.isDestroyed() || record.isDevToolsHost) return;
    let back = canGoBack;
    let forward = canGoForward;
    if (back === undefined || forward === undefined) {
      const history = (wc as unknown as {
        navigationHistory?: { canGoBack?(): boolean; canGoForward?(): boolean };
      }).navigationHistory;
      try {
        if (history && typeof history.canGoBack === 'function' && typeof history.canGoForward === 'function') {
          back = history.canGoBack();
          forward = history.canGoForward();
        } else {
          const legacy = wc as unknown as { canGoBack?: () => boolean; canGoForward?: () => boolean };
          back = typeof legacy.canGoBack === 'function' ? legacy.canGoBack() : false;
          forward = typeof legacy.canGoForward === 'function' ? legacy.canGoForward() : false;
        }
      } catch {
        back = false;
        forward = false;
      }
    }
    try {
      wc.send(IPC_CHANNELS.pane.navState, {
        canGoBack: Boolean(back),
        canGoForward: Boolean(forward),
      });
    } catch {
      // ignore
    }
  }

  private isAudible(wc: WebContents): boolean {
    try {
      return typeof wc.isCurrentlyAudible === 'function' ? wc.isCurrentlyAudible() : false;
    } catch {
      return false;
    }
  }

  private isMuted(wc: WebContents): boolean {
    try {
      return typeof wc.isAudioMuted === 'function' ? wc.isAudioMuted() : false;
    } catch {
      return false;
    }
  }

  private applyBounds(record: PaneViewRecord, pane: { rect: Rect; contentRect: Rect }): void {
    this.applyRawBounds(record, paneViewBoundsFor(pane));
  }

  private applyRawBounds(record: PaneViewRecord, bounds: Rect): void {
    const { x, y, width, height } = bounds;
    const previous = record.appliedBounds;
    if (previous && previous.x === x && previous.y === y && previous.width === width && previous.height === height) {
      return;
    }
    record.appliedBounds = { x, y, width, height };
    try {
      record.view.setBounds({ x, y, width, height });
    } catch (error) {
      this.log(`setBounds failed for pane ${record.paneId}: ${String(error)}`);
    }
    this.flushPendingFocusIfReady(record);
  }

  private flushPendingFocusIfReady(record: PaneViewRecord): void {
    const bounds = record.appliedBounds;
    if (
      this.pendingFocusPaneId === record.paneId &&
      record.mounted &&
      bounds &&
      bounds.width > 0 &&
      bounds.height > 0
    ) {
      this.pendingFocusPaneId = null;
      if (this.isHostWindowFocused()) {
        const wc = record.view.webContents;
        if (!wc.isDestroyed()) {
          try {
            wc.focus();
          } catch (error) {
            this.log(`deferred focus failed for pane ${record.paneId}: ${String(error)}`);
          }
        }
      }
    }
  }

  private canUseBottomClipView(): boolean {
    return typeof View === 'function';
  }

  /**
   * Applies bounds, corner clipping mode (`all-corners`, `bottom-only`, or
   * `none`), and mount state for a pane. Returns `true` when the pane's host
   * view in `contentView` was newly attached or replaced (signaling the caller
   * to reconcile z-order).
   */
  private applyPresentation(
    record: PaneViewRecord,
    bounds: Rect,
    clipPlan: PaneCornerClipPlan,
    shouldMount: boolean,
  ): boolean {
    if (!shouldMount) {
      this.teardownBottomClip(record);
      const directRadius = clipPlan.mode === 'all-corners' ? clipPlan.radius : 0;
      this.applyBorderRadius(record, directRadius);
      record.appliedCornerClipMode = clipPlan.mode;
      record.appliedBottomBorderRadius = clipPlan.radius;
      this.unmount(record);
      return false;
    }

    const wantsBottomClip =
      clipPlan.mode === 'bottom-only' &&
      canUseBottomClipForBounds(bounds, clipPlan.radius) &&
      this.canUseBottomClipView();

    if (wantsBottomClip) {
      return this.applyBottomClipPresentation(record, bounds, clipPlan.radius);
    }

    this.teardownBottomClip(record);
    const directRadius = clipPlan.mode === 'all-corners' ? clipPlan.radius : 0;
    this.applyBorderRadius(record, directRadius);
    record.appliedCornerClipMode = clipPlan.mode === 'all-corners' ? 'all-corners' : 'none';
    record.appliedBottomBorderRadius = directRadius;
    this.applyRawBounds(record, bounds);
    return this.mount(record);
  }

  private applyBottomClipPresentation(
    record: PaneViewRecord,
    bounds: Rect,
    radius: number,
  ): boolean {
    const geom = computeBottomClipGeometry(bounds, radius);
    // Child WebContentsView itself MUST stay at borderRadius = 0 so its top
    // corners directly beneath the straight titlebar remain crisp 90° squares.
    this.applyBorderRadius(record, 0);

    if (record.bottomClipOuter && record.bottomClipInner) {
      const prev = record.appliedBounds;
      const prevInnerSize = record.bottomClipInnerAppliedSize;
      const prevInnerRadius = record.bottomClipInnerAppliedRadius;
      const outerChanged =
        !prev ||
        prev.x !== geom.outerBounds.x ||
        prev.y !== geom.outerBounds.y ||
        prev.width !== geom.outerBounds.width ||
        prev.height !== geom.outerBounds.height;
      const innerChanged =
        !prevInnerSize ||
        prevInnerSize.width !== geom.innerBounds.width ||
        prevInnerSize.height !== geom.innerBounds.height ||
        prevInnerRadius !== geom.radius;

      if (outerChanged) {
        record.appliedBounds = { ...geom.outerBounds };
        try {
          record.bottomClipOuter.setBounds(geom.outerBounds);
        } catch (error) {
          this.log(`bottom-clip outer setBounds failed for pane ${record.paneId}: ${String(error)}`);
        }
      }
      if (innerChanged) {
        record.bottomClipInnerAppliedSize = {
          width: geom.innerBounds.width,
          height: geom.innerBounds.height,
        };
        try {
          record.bottomClipInner.setBounds(geom.innerBounds);
          if (prevInnerRadius !== geom.radius) {
            const res = applyWebContentsViewBorderRadius(record.bottomClipInner, geom.radius);
            if (res.supported && res.applied) {
              this.borderRadiusSupported = true;
              this.borderRadiusApplied = true;
            }
          }
          record.bottomClipInnerAppliedRadius = geom.radius;
          record.view.setBounds(geom.webViewBounds);
        } catch (error) {
          this.log(`bottom-clip inner setBounds failed for pane ${record.paneId}: ${String(error)}`);
        }
      }
      record.appliedCornerClipMode = 'bottom-only';
      record.appliedBottomBorderRadius = geom.radius;
      if (outerChanged || innerChanged) {
        this.flushPendingFocusIfReady(record);
      }
      return this.mount(record);
    }

    // Transitioning from unmounted or direct WebContentsView mount -> bottom-clip container.
    if (record.mounted) {
      this.unmount(record);
    }

    const outer = new View();
    const inner = new View();
    const guardedInner = inner as unknown as GuardedView;
    try {
      outer.setBounds(geom.outerBounds);
      inner.setBounds(geom.innerBounds);
      // Allocate a ui::Layer on `inner` with 0 blur so Electron's
      // View::SetBorderRadius() -> views::View::SetClipPath() installs a
      // real GPU ViewMaskLayer that masks the child WebContentsView's
      // bottom-left and bottom-right corners at `geom.radius` (11 px).
      guardedInner.setBackgroundBlur?.(0);
      const radiusResult = applyWebContentsViewBorderRadius(inner, geom.radius);
      if (radiusResult.supported) {
        this.borderRadiusSupported = true;
        if (radiusResult.applied) {
          this.borderRadiusApplied = true;
        }
      }
      this.borderRadiusChecked = true;
      outer.addChildView(inner);
      inner.addChildView(record.view);
      record.view.setBounds(geom.webViewBounds);
    } catch (error) {
      this.log(`bottom-clip setup failed for pane ${record.paneId}: ${String(error)}`);
      // Safe fallback to direct mount with 0 radius so the pane never vanishes.
      record.appliedCornerClipMode = 'none';
      record.appliedBottomBorderRadius = 0;
      record.appliedBounds = null;
      this.applyRawBounds(record, bounds);
      return this.mount(record);
    }

    record.bottomClipOuter = outer;
    record.bottomClipInner = inner;
    record.bottomClipInnerAppliedSize = {
      width: geom.innerBounds.width,
      height: geom.innerBounds.height,
    };
    record.bottomClipInnerAppliedRadius = geom.radius;
    record.appliedBounds = { ...geom.outerBounds };
    record.appliedCornerClipMode = 'bottom-only';
    record.appliedBottomBorderRadius = geom.radius;
    return this.mount(record);
  }

  private teardownBottomClip(record: PaneViewRecord): void {
    const outer = record.bottomClipOuter;
    const inner = record.bottomClipInner;
    if (!outer && !inner) return;
    if (record.mounted) {
      if (outer) this.setVisible(outer, false);
      this.setVisible(record.view, false);
      if (outer) {
        try {
          this.contentView.removeChildView(outer);
        } catch (error) {
          this.log(`bottom-clip unmount failed for pane ${record.paneId}: ${String(error)}`);
        }
      }
      if (this.lastExplicitFocus?.paneId === record.paneId) {
        this.lastExplicitFocus = null;
      }
      record.mounted = false;
    }
    if (inner) {
      try {
        inner.removeChildView(record.view);
      } catch {
        // ignore
      }
    }
    if (outer && inner) {
      try {
        outer.removeChildView(inner);
      } catch {
        // ignore
      }
    }
    record.bottomClipOuter = null;
    record.bottomClipInner = null;
    record.bottomClipInnerAppliedSize = null;
    record.bottomClipInnerAppliedRadius = null;
    // Reset appliedBounds so the next direct setBounds applies window-space coords.
    record.appliedBounds = null;
  }

  private resolveInitialBorderRadiusForPane(paneId: string): number {
    const snapshot = this.lastSyncedSnapshot;
    if (!snapshot) return 0;
    const floatingPane = (snapshot.floatingPanes ?? []).find((fp) => fp.id === paneId);
    const tiledPane = floatingPane ? undefined : snapshot.panes.find((p) => p.id === paneId);
    const isFloating =
      Boolean(floatingPane) || this.paneActivity.get(paneId)?.isFloating === true;
    const isHtmlFullScreen =
      (this.lastSyncedOptions?.htmlFullScreenPaneId ?? null) === paneId;
    return resolvePaneViewBorderRadius({
      isFloating,
      paneHeaderAutoHide: snapshot.paneHeaderAutoHide === true,
      isHtmlFullScreen,
      pane: floatingPane ?? tiledPane,
      islandRadius: this.borderRadiusRadius,
    });
  }

  private applyBorderRadius(record: PaneViewRecord, radius: number): void {
    const normalized = Math.max(0, Math.round(radius));
    if (this.borderRadiusChecked && !this.borderRadiusSupported) return;
    if (record.appliedBorderRadius === normalized) return;
    const result = applyWebContentsViewBorderRadius(record.view, normalized);
    if (result.supported) {
      this.borderRadiusSupported = true;
      if (result.applied) {
        this.borderRadiusApplied = true;
        record.appliedBorderRadius = normalized;
        if (!this.borderRadiusChecked) {
          this.log(`WebContentsView.setBorderRadius(${normalized}) applied`);
        }
      } else {
        this.log(
          `setBorderRadius(${normalized}) failed for pane ${record.paneId}: ${String(result.error)}`,
        );
      }
    } else if (!this.borderRadiusChecked) {
      this.log('WebContentsView.setBorderRadius is not available on this Electron build');
    }
    this.borderRadiusChecked = true;
  }

  private applyBackgroundColor(record: PaneViewRecord, url?: string): void {
    const effectiveUrl =
      url ??
      record.requestedUrl ??
      (!record.view.webContents.isDestroyed() ? safeWebContentsUrl(record.view.webContents) : '') ??
      '';
    const targetColor = resolvePaneViewBackgroundColor(
      effectiveUrl,
      this.resolvedTheme,
      record.isDevToolsHost,
    );
    if (record.appliedBackgroundColor === targetColor) return;
    const guarded = record.view as unknown as GuardedView;
    try {
      guarded.setBackgroundColor?.(targetColor);
      record.appliedBackgroundColor = targetColor;
    } catch {
      // optional on this Electron version
    }
  }

  private watchPageBackground(record: PaneViewRecord): void {
    const wc = record.view.webContents;
    const sample = (): void => this.samplePageBackground(record);
    wc.on('dom-ready', sample);
    wc.on('did-finish-load', sample);
    wc.on('did-navigate-in-page', sample);
  }

  private samplePageBackground(record: PaneViewRecord): void {
    const wc = record.view.webContents;
    if (wc.isDestroyed()) return;
    wc.executeJavaScript(PAGE_BACKGROUND_SCRIPT, false)
      .then((value: unknown) => {
        const text = typeof value === 'string' ? value.trim() : '';
        const color = CSS_COLOR_PATTERN.test(text) ? text : null;
        if (color === record.pageBackground) return;
        record.pageBackground = color;
        if (this.records.get(record.paneId) === record) {
          this.callbacks.onPageBackground?.(record.paneId);
        }
      })
      .catch(() => undefined);
  }

  /** Returns true when the view was newly attached. */
  private mount(record: PaneViewRecord): boolean {
    if (record.mounted) {
      return false;
    }
    // Mark mounted synchronously before addChildView so any synchronous focus
    // event emitted during attach is never dropped.
    record.mounted = true;
    const hostView: View = record.bottomClipOuter ?? record.view;
    try {
      this.contentView.addChildView(hostView);
      this.setVisible(hostView, true);
      if (record.bottomClipOuter) {
        this.setVisible(record.view, true);
      }
      this.flushPendingFocusIfReady(record);
      return true;
    } catch (error) {
      record.mounted = false;
      this.log(`mount failed for pane ${record.paneId}: ${String(error)}`);
      return false;
    }
  }

  private unmount(record: PaneViewRecord): void {
    if (!record.mounted) return;
    const hostView: View = record.bottomClipOuter ?? record.view;
    if (record.bottomClipOuter) {
      this.setVisible(record.bottomClipOuter, false);
    }
    this.setVisible(record.view, false);
    try {
      this.contentView.removeChildView(hostView);
    } catch (error) {
      this.log(`unmount failed for pane ${record.paneId}: ${String(error)}`);
    }
    if (this.lastExplicitFocus?.paneId === record.paneId) {
      this.lastExplicitFocus = null;
    }
    record.mounted = false;
  }

  private setVisible(view: View | WebContentsView, visible: boolean): void {
    const guarded = view as unknown as GuardedView;
    if (typeof guarded.setVisible === 'function') {
      try {
        guarded.setVisible(visible);
      } catch {
        // ignore
      }
    }
  }

  private syncPasswordManagerEnabledForWebContents(wc: WebContents): void {
    if (wc.isDestroyed()) return;
    try {
      wc.send(IPC_CHANNELS.pane.passwordSetEnabled, this.passwordManagerEnabled);
    } catch {
      // ignore
    }
  }

  private findWebFrameById(
    wc: WebContents,
    frameId: number,
  ): { url?: string; send?: (channel: string, ...args: unknown[]) => void } | null {
    try {
      const mainFrame = wc.mainFrame;
      if (!mainFrame) return null;
      const candidates = [mainFrame, ...(mainFrame.framesInSubtree ?? [])];
      for (const frame of candidates) {
        if (frame.frameTreeNodeId === frameId || frame.routingId === frameId) {
          return frame;
        }
      }
    } catch {
      // ignore
    }
    return null;
  }

  private disposeRecord(record: PaneViewRecord): void {
    this.webAuthnManager?.cancelForPane(record.paneId);
    this.passwordManager?.cancelForPane(record.paneId);
    this.translationService?.handlePaneClosed(record.paneId);
    this.teardownBottomClip(record);
    this.unmount(record);
    this.lastUserInteractionAt.delete(record.paneId);
    const wc = record.view.webContents;
    if (!wc.isDestroyed()) {
      try {
        wc.close();
      } catch {
        // ignore
      }
    }
  }

  private handleResilienceChange(event: PaneResilienceChangeEvent): void {
    this.callbacks.onResilienceChange?.(event);

    if (
      event.reason === 'hover' ||
      event.reason === 'pane-switch' ||
      event.reason === 'window-blur' ||
      event.reason === 'pane-cleared' ||
      event.reason === 'navigation-start'
    ) {
      this.callbacks.onHoverUrlChange?.(event.paneId ?? null, event.snapshot.hoverUrl);
    }

    if (
      event.paneId &&
      (event.reason === 'progress' ||
        event.reason === 'navigation-start' ||
        event.reason === 'navigation-finish')
    ) {
      const progress = event.snapshot.panes[event.paneId]?.loadProgress ?? 0;
      this.callbacks.onLoadProgress?.(event.paneId, progress);
    }

    if (
      event.paneId &&
      (event.reason === 'security' ||
        event.reason === 'certificate' ||
        event.reason === 'navigation-commit')
    ) {
      this.callbacks.onSecurityStateChange?.(
        event.paneId,
        this.getPaneSecuritySummary(event.paneId),
      );
    }

    if (event.paneId && event.reason === 'clear-error') {
      this.callbacks.onLoadError?.(event.paneId, null, null);
    }
  }

  private ensureActivityState(paneId: string): PaneActivityState {
    let state = this.paneActivity.get(paneId);
    if (!state) {
      state = {
        paneId,
        tabId: '',
        url: '',
        title: '',
        isActivePane: false,
        isFocused: false,
        isVisibleInActiveTab: false,
        isAudible: false,
        isMuted: false,
        isLoading: false,
        isHtmlFullScreen: false,
        isPinnedTab: false,
        isFloating: false,
        isSleeping: this.sleepingPanes.has(paneId),
        hasDevTools: this.devToolsByTarget.has(paneId) || this.isDevToolsCompanionPane(paneId),
        lastActiveAt: this.now(),
      };
      this.paneActivity.set(paneId, state);
    }
    return state;
  }

  private recordFocusActivity(paneId: string, focused: boolean): void {
    if (focused) {
      for (const other of this.paneActivity.values()) {
        if (other.paneId !== paneId && other.isFocused) {
          other.isFocused = false;
        }
      }
    }
    const state = this.ensureActivityState(paneId);
    state.isFocused = focused;
    if (focused) {
      state.isActivePane = true;
      state.lastActiveAt = this.now();
    }
    this.callbacks.onPaneActivityChange?.(paneId, { ...state });
  }

  private recordAudibleActivity(paneId: string, audible: boolean, muted: boolean): void {
    const state = this.ensureActivityState(paneId);
    state.isAudible = audible;
    state.isMuted = muted;
    if (audible) {
      state.lastActiveAt = this.now();
    }
    this.callbacks.onPaneActivityChange?.(paneId, { ...state });
  }

  private syncPinnedTabsFromSnapshot(
    snapshot: WorkspaceSnapshot,
    explicitPinnedTabIds?: ReadonlySet<string>,
  ): void {
    for (const tab of snapshot.tabs) {
      if (tab.pinned === true) {
        this.pinnedTabIds.add(tab.id);
      } else if (tab.pinned === false) {
        this.pinnedTabIds.delete(tab.id);
      }
    }
    if (explicitPinnedTabIds) {
      for (const tabId of explicitPinnedTabIds) {
        this.pinnedTabIds.add(tabId);
      }
    }
  }

  private syncPaneActivityFromSnapshot(
    pane: PaneSnapshot,
    context: {
      tabId: string;
      isFloating: boolean;
      isActivePane: boolean;
      isVisibleInActiveTab: boolean;
      isHtmlFullScreen: boolean;
      isSleeping: boolean;
    },
  ): void {
    const state = this.ensureActivityState(pane.id);
    const record = this.records.get(pane.id);
    const wc = record && !record.view.webContents.isDestroyed() ? record.view.webContents : null;
    const liveAudible = wc ? this.isAudible(wc) : pane.isAudible;
    const liveMuted = wc ? this.isMuted(wc) : pane.isMuted;
    const liveLoading = wc ? wc.isLoading() : pane.isLoading;

    state.tabId = context.tabId || state.tabId;
    state.url = pane.url || state.url;
    state.title = pane.title || state.title;
    if (pane.faviconUrl) state.faviconUrl = pane.faviconUrl;
    state.isFloating = context.isFloating;
    state.isActivePane = context.isActivePane;
    state.isVisibleInActiveTab = context.isVisibleInActiveTab;
    state.isAudible = liveAudible;
    state.isMuted = liveMuted;
    state.isLoading = liveLoading;
    state.isHtmlFullScreen = context.isHtmlFullScreen;
    state.isPinnedTab = state.tabId ? this.pinnedTabIds.has(state.tabId) : false;
    state.isSleeping = context.isSleeping;
    state.hasDevTools =
      this.devToolsByTarget.has(pane.id) ||
      this.isDevToolsCompanionPane(pane.id) ||
      Boolean(wc?.isDevToolsOpened());
    if (context.isActivePane || state.isFocused || liveAudible || context.isHtmlFullScreen) {
      state.lastActiveAt = this.now();
    }
  }

  private syncBackgroundPaneActivity(record: PaneViewRecord, mappedTabId?: string): void {
    const state = this.ensureActivityState(record.paneId);
    const wc = !record.view.webContents.isDestroyed() ? record.view.webContents : null;
    const liveAudible = wc ? this.isAudible(wc) : false;
    const liveMuted = wc ? this.isMuted(wc) : state.isMuted;
    const liveLoading = wc ? wc.isLoading() : false;
    if (mappedTabId) state.tabId = mappedTabId;
    state.isActivePane = false;
    state.isFocused = false;
    state.isVisibleInActiveTab = false;
    state.isAudible = liveAudible;
    state.isMuted = liveMuted;
    state.isLoading = liveLoading;
    state.isHtmlFullScreen = record.isHtmlFullScreen;
    state.isPinnedTab = state.tabId ? this.pinnedTabIds.has(state.tabId) : false;
    state.isSleeping = false;
    state.hasDevTools =
      this.devToolsByTarget.has(record.paneId) ||
      this.isDevToolsCompanionPane(record.paneId) ||
      Boolean(wc?.isDevToolsOpened());
    if (liveAudible || record.isHtmlFullScreen) {
      state.lastActiveAt = this.now();
    }
  }

  private mountWokenOrRecreatedRecord(paneId: string): void {
    const snapshot = this.lastSyncedSnapshot;
    const record = this.records.get(paneId);
    if (!snapshot || !record) return;
    const floatingPane = (snapshot.floatingPanes ?? []).find((fp) => fp.id === paneId);
    const tiledPane = floatingPane ? undefined : snapshot.panes.find((p) => p.id === paneId);
    const pane = floatingPane ?? tiledPane;
    if (!pane) return;

    const isFloating = Boolean(floatingPane);
    const activeHtmlFsPaneId = this.lastSyncedOptions?.htmlFullScreenPaneId ?? null;
    if (activeHtmlFsPaneId && activeHtmlFsPaneId !== paneId) return;
    if (snapshot.zoomedPaneId && snapshot.zoomedPaneId !== paneId && !activeHtmlFsPaneId) return;

    const isHtmlFullScreen = activeHtmlFsPaneId === paneId;
    const normalClipPlan = resolvePaneCornerClipPlan({
      isFloating,
      paneHeaderAutoHide: snapshot.paneHeaderAutoHide === true,
      isHtmlFullScreen: false,
      pane,
      islandRadius: this.borderRadiusRadius,
    });
    const normalBorderRadius = normalClipPlan.mode === 'all-corners' ? normalClipPlan.radius : 0;
    if (isHtmlFullScreen) {
      const presentation = resolvePanePresentation({
        paneId,
        normalBounds: paneViewBoundsFor(pane),
        htmlFullScreenPaneId: activeHtmlFsPaneId,
        windowContentSize: this.lastSyncedOptions?.windowContentSize ?? snapshot.windowSize,
        defaultBorderRadius: normalBorderRadius,
      });
      this.applyPresentation(record, presentation.bounds, { mode: 'none', radius: 0 }, true);
      return;
    }
    const bounds =
      snapshot.zoomedPaneId === paneId
        ? zoomedPaneBoundsFor(pane, snapshot)
        : paneViewBoundsFor(pane);
    this.applyPresentation(record, bounds, normalClipPlan, true);
  }
}
