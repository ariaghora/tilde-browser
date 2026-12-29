import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, FormEvent } from 'react';
import type {
  DevToolsMode,
  DownloadItemSnapshot,
  HttpAuthPromptSnapshot as BridgeHttpAuthPromptSnapshot,
  PaneSnapshot,
  PaneTranslationState,
  PasswordAutofillOption,
  PasswordAutofillPopoverData,
  PasswordSavePromptDecision,
  PasswordSavePromptSnapshot,
  PendingPermissionPrompt,
  PermissionDecision as BridgePermissionDecision,
  ProfileAvatarIcon,
  ProfileSummary,
  Rect,
  SiteInfoSnapshot as BridgeSiteInfoSnapshot,
  SitePermissionKind,
  SiteSecurityState as BridgeSiteSecurityState,
  TabSummary,
  TildeShellBridge,
  ToastSnapshot,
  TopPopoverState,
  TranslationDisplayMode,
  TranslationLanguageOption,
  UrlSuggestion,
  WebAuthnAccountPromptSnapshot,
  WebAuthnHybridPromptSnapshot,
  WebAuthnMethodChoice,
  WebStoreInstallPromptSnapshot,
  WorkspaceSnapshot,
} from '../bridge-types';
import { getShellBridge, invoke, tagDocumentRuntime } from '../bridge';
import { fuzzyMatch, splitHighlightSegments } from '../command/fuzzy';
import {
  Button,
  IconButton,
  Menu,
  MenuItem,
  MenuSectionLabel,
  MenuSeparator,
  PopoverSurface,
  SegmentedControl,
  Select,
  SheetSurface,
  TextField,
} from '../primitives';
import { Favicon } from '../shared/Favicon';
import { clamp, compactDomain, formatBytes, safeHostname, safeParseUrl } from '../shared/format';
import {
  DEFAULT_TRANSLATION_LANGUAGE,
  areSameTranslationLanguage,
  formatLanguageName,
  formatLanguageOptionLabel,
  isTranslationActiveState,
  isTranslationBusyState,
  mergeTranslationLanguages,
  normalizePreferredLanguageTag,
} from '../shared/translation';
import {
  AlertTriangleIcon,
  ArrowRightIcon,
  ArrowUpRightIcon,
  BluetoothIcon,
  CheckIcon,
  ChevronRightIcon,
  Code2Icon,
  Columns2Icon,
  CommandIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FingerprintIcon,
  FolderIcon,
  GlobeIcon,
  HistoryIcon,
  KeyRoundIcon,
  LanguagesIcon,
  LayersIcon,
  LayoutGridIcon,
  Maximize2Icon,
  Minimize2Icon,
  PanelBottomCloseIcon,
  PanelLeftIcon,
  PanelTopIcon,
  PauseIcon,
  PencilIcon,
  PictureInPicture2Icon,
  PinIcon,
  PinOffIcon,
  PlayIcon,
  PlusIcon,
  PrinterIcon,
  ProfileGlyph,
  PuzzleIcon,
  RefreshCwIcon,
  RotateCwIcon,
  Rows2Icon,
  SearchIcon,
  SettingsIcon,
  SmartphoneIcon,
  SparklesIcon,
  StarIcon,
  Volume2Icon,
  VolumeXIcon,
  XIcon,
} from '../shared/icons';
import { encodeQrMatrix, QR_QUIET_ZONE, qrMatrixToSvgPath } from '../shared/qr';
import { HttpAuthPrompt } from './HttpAuthPrompt';
import type {
  HttpAuthCredentials,
  HttpAuthPromptSnapshot as UiHttpAuthPromptSnapshot,
} from './HttpAuthPrompt';
import { LinkHoverPill } from './LinkHoverPill';
import { PermissionPromptPill } from './PermissionPromptPill';
import type { PermissionPromptSnapshot } from './PermissionPromptPill';
import { SiteInfoPopover } from './SiteInfoPopover';
import type {
  PermissionDecision as UiPermissionDecision,
  SiteInfoSnapshot as UiSiteInfoSnapshot,
  SitePermissionType,
  SiteSecurityState as UiSiteSecurityState,
} from './SiteInfoPopover';
import { ToastStack } from './ToastStack';
import type { ToastItem, ToastTone } from './ToastStack';
import {
  computeAutocompleteStyle,
  resolveReliableAutocompleteViewport,
  type AutocompleteBoxStyle,
  type AutocompleteStyleInput,
} from './autocomplete-layout';
import {
  buildLocalUrlSuggestions,
  dedupeAndCapSuggestions,
  formatSearchEngineLabel,
} from './UrlAutocompletePopover';
import './top-popover-host.css';

export {
  computeAutocompleteStyle,
  resolveReliableAutocompleteViewport,
  type AutocompleteBoxStyle,
  type AutocompleteStyleInput,
};

export interface TopPopoverHostProps {
  /** Optional bridge override for testing; defaults to the global shell bridge. */
  bridge?: TildeShellBridge;
  /** When true (default), tags the document root with `data-surface="top-popover"`. Set false when embedded inside App mock mode. */
  standalone?: boolean;
}

interface ViewportSize {
  width: number;
  height: number;
}

const EDGE_MARGIN = 8;

function findPaneById(
  state: WorkspaceSnapshot | null,
  paneId?: string | null,
): PaneSnapshot | null {
  if (!state || !paneId) {
    return null;
  }
  const tiled = state.panes.find((pane) => pane.id === paneId);
  if (tiled) {
    return tiled;
  }
  const floating = (state.floatingPanes ?? []).find((pane) => pane.id === paneId);
  return floating ?? null;
}

function mapBridgeSecurityState(state: BridgeSiteSecurityState): UiSiteSecurityState {
  switch (state) {
    case 'secure':
      return 'secure';
    case 'insecure':
      return 'insecure';
    case 'internal':
      return 'local';
    case 'cert-error':
      return 'certificate-warning';
  }
}

function mapBridgePermissionToUi(kind: SitePermissionKind): SitePermissionType {
  return kind === 'geolocation' ? 'location' : kind;
}

function mapUiPermissionToBridge(kind: SitePermissionType): SitePermissionKind {
  return kind === 'location' ? 'geolocation' : kind;
}

function mapBridgeDecisionToUi(decision: BridgePermissionDecision): UiPermissionDecision {
  return decision === 'deny' ? 'block' : decision;
}

function mapUiDecisionToBridge(decision: UiPermissionDecision): BridgePermissionDecision {
  return decision === 'block' ? 'deny' : decision;
}

function formatCertificateValidTo(timestamp?: number): string | undefined {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) {
    return undefined;
  }
  // Electron certificates sometimes report epoch seconds; normalise to ms.
  const ms = timestamp < 1e12 ? timestamp * 1000 : timestamp;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) {
    return undefined;
  }
  return date.toISOString();
}

function mapBridgeSiteInfoToUi(info: BridgeSiteInfoSnapshot): UiSiteInfoSnapshot {
  const permissions: Partial<Record<SitePermissionType, UiPermissionDecision>> = {};
  for (const entry of info.permissions ?? []) {
    permissions[mapBridgePermissionToUi(entry.permission)] = mapBridgeDecisionToUi(
      entry.decision,
    );
  }

  const validTo = formatCertificateValidTo(info.certificateValidTo);
  const hasCert = Boolean(info.certificateIssuer || info.certificateSubject || validTo);

  return {
    origin: info.origin,
    hostname: info.host,
    url: info.url,
    securityState: mapBridgeSecurityState(info.securityState),
    securityDetail: info.certificateError,
    certificate: hasCert
      ? {
          issuer: info.certificateIssuer,
          subject: info.certificateSubject,
          validTo,
        }
      : null,
    issuer: info.certificateIssuer,
    expiresAt: validTo,
    cookieCount: info.cookieCount,
    permissions,
  };
}

function synthesizeFallbackSiteInfo(pane: PaneSnapshot | null): UiSiteInfoSnapshot | null {
  if (!pane) {
    return null;
  }
  const parsed = safeParseUrl(pane.url);
  const origin = parsed && parsed.origin !== 'null' ? parsed.origin : pane.url || 'about:blank';
  const hostname = parsed?.host || safeHostname(pane.url) || pane.title || origin;
  let securityState: BridgeSiteSecurityState = pane.securityState ?? 'internal';
  if (!pane.securityState && parsed) {
    if (parsed.protocol === 'https:') {
      securityState = 'secure';
    } else if (parsed.protocol === 'http:') {
      securityState = 'insecure';
    } else {
      securityState = 'internal';
    }
  }
  return {
    origin,
    hostname,
    url: pane.url,
    securityState: mapBridgeSecurityState(securityState),
    cookieCount: 0,
    permissions: {},
  };
}

function mapPermissionPrompt(prompt: PendingPermissionPrompt): PermissionPromptSnapshot {
  return {
    requestId: prompt.id,
    paneId: prompt.paneId,
    origin: prompt.origin || prompt.host,
    permission: mapBridgePermissionToUi(prompt.permission),
    requestedAt: prompt.createdAt,
  };
}

function mapHttpAuthPrompt(prompt: BridgeHttpAuthPromptSnapshot): UiHttpAuthPromptSnapshot {
  const parsed = safeParseUrl(prompt.url);
  const port = parsed?.port ? Number(parsed.port) : 0;
  const scheme = parsed?.protocol ? parsed.protocol.replace(/:$/, '').toUpperCase() : '';
  return {
    requestId: prompt.id,
    paneId: prompt.paneId,
    host: prompt.host || parsed?.hostname || prompt.url,
    port: Number.isFinite(port) && port > 0 ? port : 0,
    realm: prompt.realm,
    scheme,
    isProxy: prompt.isProxy,
  };
}

function mapToastTone(tone?: ToastSnapshot['tone']): ToastTone {
  switch (tone) {
    case 'success':
      return 'success';
    case 'warning':
      return 'warning';
    case 'error':
      return 'error';
    default:
      return 'info';
  }
}

function formatAutocompleteDisplayUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  const parsed = safeParseUrl(trimmed);
  if (parsed && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
    const host = parsed.host.replace(/^www\./i, '');
    const hasPath = parsed.pathname && parsed.pathname !== '/';
    const suffix = `${hasPath ? parsed.pathname : ''}${parsed.search}${parsed.hash}`;
    return suffix ? `${host}${suffix}` : host;
  }
  return compactDomain(trimmed) || trimmed;
}

interface DownloadMetaParts {
  status?: string;
  detail?: string;
  speed?: string;
}

function describeDownload(item: DownloadItemSnapshot): DownloadMetaParts {
  if (item.state === 'in_progress') {
    const received = formatBytes(item.receivedBytes);
    const total = item.totalBytes > 0 ? ` / ${formatBytes(item.totalBytes)}` : '';
    const speed =
      item.speedBytesPerSec && item.speedBytesPerSec > 0
        ? `${formatBytes(item.speedBytesPerSec)}/s`
        : undefined;
    return { detail: `${received}${total}`, speed };
  }
  if (item.state === 'paused') {
    const total = item.totalBytes > 0 ? ` / ${formatBytes(item.totalBytes)}` : '';
    return { status: 'Paused', detail: `${formatBytes(item.receivedBytes)}${total}` };
  }
  if (item.state === 'completed') {
    const size = item.totalBytes > 0 ? item.totalBytes : item.receivedBytes;
    return { status: 'Completed', detail: size > 0 ? formatBytes(size) : undefined };
  }
  if (item.state === 'cancelled') {
    return { status: 'Cancelled' };
  }
  return { status: 'Interrupted' };
}

function computeDownloadsStyle(
  anchorRect: Rect | undefined,
  placement: TopPopoverState['placement'],
  workspaceRect: Rect | undefined,
  viewport: ViewportSize,
): CSSProperties {
  const width = Math.min(340, Math.max(240, viewport.width - EDGE_MARGIN * 2));
  const anchorGap = 8;

  if (!anchorRect) {
    const left = Math.max(EDGE_MARGIN, viewport.width - width - 12);
    const top = Math.max(EDGE_MARGIN, Math.round((workspaceRect?.y ?? 40) + 8));
    return {
      left: Math.round(left),
      top: Math.round(top),
      width: Math.round(width),
      maxHeight: Math.round(Math.max(180, Math.min(420, viewport.height - top - EDGE_MARGIN))),
    };
  }

  if (placement === 'side') {
    const left = clamp(
      anchorRect.x,
      EDGE_MARGIN,
      Math.max(EDGE_MARGIN, viewport.width - width - EDGE_MARGIN),
    );
    const openAbove = anchorRect.y > viewport.height / 2;
    if (openAbove) {
      const bottom = Math.max(EDGE_MARGIN, viewport.height - anchorRect.y + anchorGap);
      return {
        left: Math.round(left),
        bottom: Math.round(bottom),
        width: Math.round(width),
        maxHeight: Math.round(
          Math.max(180, Math.min(400, viewport.height - bottom - EDGE_MARGIN * 2)),
        ),
      };
    }
    const top = Math.max(EDGE_MARGIN, anchorRect.y + anchorRect.height + anchorGap);
    return {
      left: Math.round(left),
      top: Math.round(top),
      width: Math.round(width),
      maxHeight: Math.round(Math.max(180, Math.min(400, viewport.height - top - EDGE_MARGIN))),
    };
  }

  const preferredLeft = anchorRect.x + anchorRect.width - width;
  const left = clamp(
    preferredLeft,
    EDGE_MARGIN,
    Math.max(EDGE_MARGIN, viewport.width - width - EDGE_MARGIN),
  );
  const belowTop = anchorRect.y + anchorRect.height + anchorGap;
  const spaceBelow = viewport.height - belowTop - EDGE_MARGIN;
  const spaceAbove = anchorRect.y - anchorGap - EDGE_MARGIN;

  if (spaceBelow >= 200 || spaceBelow >= spaceAbove) {
    const top = Math.max(EDGE_MARGIN, belowTop);
    return {
      left: Math.round(left),
      top: Math.round(top),
      width: Math.round(width),
      maxHeight: Math.round(Math.max(160, Math.min(420, viewport.height - top - EDGE_MARGIN))),
    };
  }

  const bottom = Math.max(EDGE_MARGIN, viewport.height - anchorRect.y + anchorGap);
  return {
    left: Math.round(left),
    bottom: Math.round(bottom),
    width: Math.round(width),
    maxHeight: Math.round(
      Math.max(160, Math.min(420, viewport.height - bottom - EDGE_MARGIN)),
    ),
  };
}

function computePermissionPillStyle(
  pane: PaneSnapshot | null,
  workspaceRect: Rect | undefined,
  viewport: ViewportSize,
): CSSProperties {
  const horizontalGuard = Math.min(viewport.width / 2, 260);
  if (pane) {
    const rect = pane.contentRect ?? pane.rect;
    const rawCenterX = rect.x + rect.width / 2;
    const clampedLeft = clamp(
      rawCenterX,
      horizontalGuard,
      Math.max(horizontalGuard, viewport.width - horizontalGuard),
    );
    const top = Math.max(12, Math.round(rect.y + 12));
    return {
      top,
      left: Math.round(clampedLeft),
      maxWidth: Math.max(280, Math.round(viewport.width - 24)),
    };
  }

  const top = Math.max(12, Math.round((workspaceRect?.y ?? 0) + 12));
  return {
    top,
    left: Math.round(viewport.width / 2),
    maxWidth: Math.max(280, Math.round(viewport.width - 24)),
  };
}

function HighlightedText({ text, query }: { text: string; query: string }) {
  const trimmed = query.trim();
  if (!trimmed) {
    return <>{text}</>;
  }
  const needle = trimmed.toLowerCase();
  const lower = text.toLowerCase();
  let indices: number[] = [];

  // Prefer contiguous substring matches (favoring word-boundary starts) over
  // scattered fuzzy character highlights.
  const firstSub = lower.indexOf(needle);
  if (firstSub !== -1) {
    let bestPos = firstSub;
    const isBoundary = (pos: number): boolean =>
      pos === 0 || /[\s\-_/.:?&#|]/.test(lower[pos - 1] ?? '');
    if (!isBoundary(bestPos)) {
      let searchFrom = firstSub + 1;
      while (searchFrom < lower.length) {
        const nextPos = lower.indexOf(needle, searchFrom);
        if (nextPos === -1) break;
        if (isBoundary(nextPos)) {
          bestPos = nextPos;
          break;
        }
        searchFrom = nextPos + 1;
      }
    }
    indices = Array.from({ length: needle.length }, (_, i) => bestPos + i);
  } else if (needle.length >= 2) {
    const match = fuzzyMatch(needle, text);
    if (match && match.indices.length > 0) {
      const span = match.indices[match.indices.length - 1] - match.indices[0] + 1;
      if (span <= Math.max(needle.length * 4, needle.length + 10)) {
        indices = match.indices;
      }
    }
  }

  if (indices.length === 0) {
    return <>{text}</>;
  }
  const segments = splitHighlightSegments(text, indices);
  return (
    <>
      {segments.map((segment, index) =>
        segment.highlighted ? (
          <mark key={index} className="url-ac__match">
            {segment.text}
          </mark>
        ) : (
          <span key={index}>{segment.text}</span>
        ),
      )}
    </>
  );
}

interface TopDownloadsPopoverProps {
  downloads: DownloadItemSnapshot[];
  topPopover: TopPopoverState;
  workspaceRect?: Rect;
  viewport: ViewportSize;
  bridge: TildeShellBridge;
  onClose: () => void;
}

function TopDownloadsPopover({
  downloads,
  topPopover,
  workspaceRect,
  viewport,
  bridge,
  onClose,
}: TopDownloadsPopoverProps) {
  const activeCount = downloads.filter((item) => item.state === 'in_progress').length;
  const hasClearable = downloads.some(
    (item) =>
      item.state === 'completed' ||
      item.state === 'cancelled' ||
      item.state === 'interrupted',
  );

  const positionStyle = useMemo(
    () =>
      computeDownloadsStyle(
        topPopover.anchorRect,
        topPopover.placement,
        workspaceRect,
        viewport,
      ),
    [topPopover.anchorRect, topPopover.placement, workspaceRect, viewport],
  );

  return (
    <PopoverSurface
      className="tilde-top-popover-downloads"
      style={positionStyle}
      role="dialog"
      aria-label="Downloads"
      data-no-drag
      onPointerDown={(event) => event.stopPropagation()}
    >
      <div className="tilde-dl-header">
        <div className="tilde-dl-title-group">
          <span className="tilde-dl-title">Downloads</span>
          <span className="tilde-dl-subtitle">
            {activeCount > 0
              ? `${activeCount} downloading`
              : downloads.length > 0
                ? `${downloads.length} recent`
                : 'No downloads'}
          </span>
        </div>
        <div className="tilde-top-popover-downloads__header-actions">
          <Button
            variant="quiet"
            size="sm"
            disabled={!hasClearable}
            title="Clear completed downloads"
            onClick={() => invoke(bridge.clearCompletedDownloads?.())}
          >
            Clear Completed
          </Button>
          <IconButton
            label="Close Downloads"
            title="Close Downloads (Esc)"
            onClick={onClose}
          >
            <XIcon size={14} />
          </IconButton>
        </div>
      </div>

      {downloads.length === 0 ? (
        <div className="tilde-top-popover-downloads__empty">
          <DownloadIcon size={16} />
          <span>No active or recent downloads</span>
        </div>
      ) : (
        <div className="tilde-dl-list">
          {downloads.map((item) => {
            const pct =
              item.totalBytes > 0
                ? Math.max(0, Math.min(100, (item.receivedBytes / item.totalBytes) * 100))
                : 0;
            const showBar = item.state === 'in_progress' || item.state === 'paused';
            const meta = describeDownload(item);
            return (
              <div key={item.id} className={`tilde-dl-row tilde-dl-row--${item.state}`}>
                <div className="tilde-dl-row__main">
                  <div className="tilde-dl-row__top">
                    <span className="tilde-dl-row__name" title={item.filename}>
                      {item.filename}
                    </span>
                    <div className="tilde-dl-row__actions">
                      {item.state === 'in_progress' ? (
                        <>
                          <IconButton
                            label="Pause Download"
                            aria-label={`Pause ${item.filename}`}
                            onClick={() => invoke(bridge.pauseDownload?.(item.id))}
                          >
                            <PauseIcon size={14} />
                          </IconButton>
                          <IconButton
                            label="Cancel Download"
                            aria-label={`Cancel ${item.filename}`}
                            tone="destructive"
                            onClick={() => invoke(bridge.cancelDownload?.(item.id))}
                          >
                            <XIcon size={14} />
                          </IconButton>
                        </>
                      ) : null}

                      {item.state === 'paused' ? (
                        <>
                          <IconButton
                            label="Resume Download"
                            aria-label={`Resume ${item.filename}`}
                            onClick={() => invoke(bridge.resumeDownload?.(item.id))}
                          >
                            <PlayIcon size={14} />
                          </IconButton>
                          <IconButton
                            label="Cancel Download"
                            aria-label={`Cancel ${item.filename}`}
                            tone="destructive"
                            onClick={() => invoke(bridge.cancelDownload?.(item.id))}
                          >
                            <XIcon size={14} />
                          </IconButton>
                        </>
                      ) : null}

                      {item.state === 'completed' ? (
                        <>
                          <IconButton
                            label="Open File"
                            aria-label={`Open ${item.filename}`}
                            onClick={() => invoke(bridge.openDownload?.(item.id))}
                          >
                            <ArrowUpRightIcon size={14} />
                          </IconButton>
                          <IconButton
                            label="Reveal in Finder"
                            aria-label={`Reveal ${item.filename} in Finder`}
                            onClick={() => invoke(bridge.revealDownload?.(item.id))}
                          >
                            <FolderIcon size={14} />
                          </IconButton>
                        </>
                      ) : null}

                      {item.state === 'cancelled' || item.state === 'interrupted' ? (
                        <>
                          {item.canResume ? (
                            <IconButton
                              label="Resume Download"
                              aria-label={`Resume ${item.filename}`}
                              onClick={() => invoke(bridge.resumeDownload?.(item.id))}
                            >
                              <PlayIcon size={14} />
                            </IconButton>
                          ) : null}
                          <IconButton
                            label="Remove from List"
                            aria-label={`Remove ${item.filename}`}
                            onClick={() => invoke(bridge.removeDownload?.(item.id))}
                          >
                            <XIcon size={14} />
                          </IconButton>
                        </>
                      ) : null}
                    </div>
                  </div>

                  <div className="tilde-dl-row__meta">
                    {item.state === 'completed' ? (
                      <CheckIcon size={12} className="tilde-dl-row__check" />
                    ) : null}
                    {meta.status ? <span>{meta.status}</span> : null}
                    {meta.detail ? <span>{meta.detail}</span> : null}
                    {meta.speed ? <span>{meta.speed}</span> : null}
                  </div>

                  {showBar ? (
                    <div
                      className={`tilde-dl-row__progress${item.totalBytes <= 0 ? ' is-indeterminate' : ''}`}
                      role="progressbar"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={item.totalBytes > 0 ? Math.round(pct) : undefined}
                    >
                      <div
                        className="tilde-dl-row__progress-fill"
                        style={item.totalBytes > 0 ? { width: `${pct}%` } : undefined}
                      />
                    </div>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </PopoverSurface>
  );
}

interface TopUrlAutocompletePopoverProps {
  workspace: WorkspaceSnapshot;
  topPopover: TopPopoverState;
  viewport: ViewportSize;
  bridge: TildeShellBridge;
  keyboardDisabled: boolean;
  onClose: () => void;
}

function TopUrlAutocompletePopover({
  workspace,
  topPopover,
  viewport,
  bridge,
  keyboardDisabled,
  onClose,
}: TopUrlAutocompletePopoverProps) {
  const paneId = topPopover.paneId || workspace.activePaneId;
  const targetPane = findPaneById(workspace, paneId);
  const currentUrl = targetPane?.url ?? '';
  const query = topPopover.query ?? '';
  const effectiveQuery = query.trim() === currentUrl.trim() ? '' : query.trim();
  const hasSyncedSuggestions = Array.isArray(topPopover.suggestions);
  const hasSyncedSelection = typeof topPopover.selectedIndex === 'number';

  const localSuggestions = useMemo(
    () => buildLocalUrlSuggestions(query, currentUrl, paneId, workspace),
    [query, currentUrl, paneId, workspace],
  );
  const [remoteSuggestions, setRemoteSuggestions] = useState<UrlSuggestion[] | null>(null);
  const requestSeqRef = useRef(0);
  const [selectedIndex, setSelectedIndex] = useState<number>(() =>
    hasSyncedSelection
      ? topPopover.selectedIndex!
      : effectiveQuery
        ? 0
        : -1,
  );
  const selectedIndexRef = useRef<number>(selectedIndex);
  selectedIndexRef.current = selectedIndex;
  const topPopoverRef = useRef<TopPopoverState>(topPopover);
  topPopoverRef.current = topPopover;
  const supersededRemoteIndexRef = useRef<number | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const activatedByPointerRef = useRef<string | null>(null);
  const lastQueryRef = useRef<string>(query);

  useEffect(() => {
    if (hasSyncedSuggestions || !bridge.queryUrlSuggestions) {
      setRemoteSuggestions(null);
      return;
    }
    const seq = ++requestSeqRef.current;
    const raw = query.trim();
    const effective = raw === currentUrl.trim() ? '' : raw;
    bridge
      .queryUrlSuggestions(effective, paneId)
      .then((items) => {
        if (requestSeqRef.current !== seq) {
          return;
        }
        setRemoteSuggestions(Array.isArray(items) && items.length > 0 ? items : null);
      })
      .catch(() => {
        if (requestSeqRef.current === seq) {
          setRemoteSuggestions(null);
        }
      });
  }, [hasSyncedSuggestions, query, currentUrl, paneId, bridge]);

  const rawSuggestions = hasSyncedSuggestions
    ? topPopover.suggestions!
    : remoteSuggestions && remoteSuggestions.length > 0
      ? remoteSuggestions
      : localSuggestions;
  const suggestions = useMemo(
    () => dedupeAndCapSuggestions(rawSuggestions),
    [rawSuggestions],
  );

  useEffect(() => {
    if (lastQueryRef.current !== query) {
      lastQueryRef.current = query;
      supersededRemoteIndexRef.current = null;
      if (typeof topPopover.selectedIndex === 'number') {
        setSelectedIndex(topPopover.selectedIndex);
      } else {
        setSelectedIndex(effectiveQuery && suggestions.length > 0 ? 0 : -1);
      }
    }
  }, [query, topPopover.selectedIndex, effectiveQuery, suggestions.length]);

  useEffect(() => {
    if (typeof topPopover.selectedIndex === 'number') {
      if (
        supersededRemoteIndexRef.current !== null &&
        topPopover.selectedIndex === supersededRemoteIndexRef.current
      ) {
        // Ignore in-flight broadcast of the pre-hover selection index.
        return;
      }
      supersededRemoteIndexRef.current = null;
      setSelectedIndex(topPopover.selectedIndex);
    }
  }, [topPopover.selectedIndex]);

  useEffect(() => {
    if (!hasSyncedSelection) {
      setSelectedIndex(effectiveQuery && suggestions.length > 0 ? 0 : -1);
    }
  }, [hasSyncedSelection, effectiveQuery, suggestions.length, paneId]);

  useEffect(() => {
    if (suggestions.length === 0 || selectedIndex < 0) {
      return;
    }
    setSelectedIndex((prev) => clamp(prev, 0, suggestions.length - 1));
  }, [suggestions.length, selectedIndex]);

  useEffect(() => {
    if (selectedIndex < 0 || selectedIndex >= suggestions.length) {
      return;
    }
    itemRefs.current[selectedIndex]?.scrollIntoView({ block: 'nearest' });
  }, [selectedIndex, suggestions.length]);

  const activateSuggestion = useCallback(
    (suggestion: UrlSuggestion): void => {
      if (suggestion.kind === 'pane' && suggestion.paneId) {
        invoke(bridge.focusPane(suggestion.paneId));
      } else if (suggestion.kind === 'tab' && suggestion.tabId) {
        invoke(bridge.selectTab(suggestion.tabId));
      } else if (paneId && suggestion.url) {
        invoke(bridge.navigatePane(paneId, suggestion.url));
      }
      onClose();
    },
    [bridge, paneId, onClose],
  );

  const handleItemMouseEnter = useCallback(
    (index: number): void => {
      if (selectedIndexRef.current === index) {
        return;
      }
      const current = topPopoverRef.current;
      if (typeof current.selectedIndex === 'number' && current.selectedIndex !== index) {
        supersededRemoteIndexRef.current = current.selectedIndex;
      }
      setSelectedIndex(index);
      if (bridge.openTopPopover && current.kind === 'url-autocomplete') {
        invoke(
          bridge.openTopPopover({
            kind: 'url-autocomplete',
            ...(current.paneId ? { paneId: current.paneId } : {}),
            ...(current.query !== undefined ? { query: current.query } : {}),
            selectedIndex: index,
          }),
        );
      }
    },
    [bridge],
  );

  useEffect(() => {
    if (keyboardDisabled) {
      return undefined;
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'ArrowDown') {
        if (suggestions.length === 0) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        setSelectedIndex((prev) => (prev < 0 ? 0 : (prev + 1) % suggestions.length));
      } else if (event.key === 'ArrowUp') {
        if (suggestions.length === 0) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        setSelectedIndex((prev) => (prev <= 0 ? suggestions.length - 1 : prev - 1));
      } else if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        const active = selectedIndex >= 0 ? suggestions[selectedIndex] : undefined;
        if (active) {
          activateSuggestion(active);
        } else if (paneId && query.trim()) {
          invoke(bridge.navigatePane(paneId, query.trim()));
          onClose();
        }
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [keyboardDisabled, suggestions, selectedIndex, activateSuggestion, paneId, query, bridge, onClose]);

  const floatingHeaderForPane =
    targetPane &&
    workspace.floatingHeader?.visible &&
    workspace.floatingHeader.paneId === targetPane.id
      ? workspace.floatingHeader
      : null;

  const boxStyle = useMemo<CSSProperties>(
    () =>
      computeAutocompleteStyle({
        targetPane,
        floatingHeader: floatingHeaderForPane,
        anchorRect: topPopover.anchorRect,
        workspaceRect: workspace.workspaceRect,
        windowSize: workspace.windowSize,
        viewport,
      }),
    [
      targetPane,
      floatingHeaderForPane,
      topPopover.anchorRect,
      workspace.workspaceRect,
      workspace.windowSize,
      viewport,
    ],
  );

  if (suggestions.length === 0) {
    return null;
  }

  const highlightQuery = query.trim() === currentUrl.trim() ? '' : query;
  const searchEngineLabel = formatSearchEngineLabel(workspace.settings?.searchEngine);

  return (
    <PopoverSurface
      className="tilde-top-popover-ac"
      style={boxStyle}
      role="listbox"
      aria-label="URL suggestions"
      data-no-drag
      onPointerDown={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      <div className="tilde-top-popover-ac__list">
        {suggestions.map((item, index) => {
          const isSelected = index === selectedIndex;
          const displayUrl =
            item.kind === 'search'
              ? item.badge || searchEngineLabel
              : formatAutocompleteDisplayUrl(item.url);
          const showDisplayUrl =
            item.kind === 'search'
              ? Boolean(displayUrl)
              : Boolean(displayUrl) &&
                displayUrl.toLowerCase() !== item.title.trim().toLowerCase();
          return (
            <button
              key={item.id}
              ref={(node) => {
                itemRefs.current[index] = node;
              }}
              type="button"
              role="option"
              aria-selected={isSelected}
              data-suggestion-kind={item.kind}
              className={`url-ac__item${isSelected ? ' is-selected' : ''}`}
              onMouseEnter={() => handleItemMouseEnter(index)}
              onPointerDown={(event) => {
                if (event.button !== 0) {
                  return;
                }
                event.preventDefault();
                event.stopPropagation();
                activatedByPointerRef.current = item.id;
                activateSuggestion(item);
              }}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                if (activatedByPointerRef.current === item.id) {
                  activatedByPointerRef.current = null;
                  return;
                }
                activateSuggestion(item);
              }}
            >
              <span className={`url-ac__icon url-ac__icon--${item.kind}`}>
                {item.kind === 'search' ? (
                  <SearchIcon size={14} />
                ) : item.kind === 'url' ? (
                  <GlobeIcon size={14} />
                ) : item.kind === 'bookmark' && !item.faviconUrl ? (
                  <StarIcon size={14} filled />
                ) : item.kind === 'history' && !item.faviconUrl ? (
                  <HistoryIcon size={14} />
                ) : (
                  <Favicon
                    faviconUrl={item.faviconUrl}
                    title={item.title}
                    url={item.url}
                    size={16}
                  />
                )}
              </span>
              <span className="url-ac__body">
                <span className="url-ac__title">
                  {item.kind === 'search' ? (
                    item.title
                  ) : (
                    <HighlightedText text={item.title} query={highlightQuery} />
                  )}
                </span>
                {showDisplayUrl ? (
                  <span className="url-ac__url">
                    {item.kind === 'search' ? (
                      displayUrl
                    ) : (
                      <HighlightedText text={displayUrl} query={highlightQuery} />
                    )}
                  </span>
                ) : null}
              </span>
              {item.kind === 'tab' ? (
                <span className="url-ac__meta">
                  <span>Switch to Tab</span>
                  <ArrowUpRightIcon size={11} />
                </span>
              ) : item.kind === 'pane' ? (
                <span className="url-ac__meta">
                  <span>{item.badge === 'Floating' ? 'Floating Pane' : 'Switch to Pane'}</span>
                  <ArrowUpRightIcon size={11} />
                </span>
              ) : item.kind === 'url' ? (
                <span className="url-ac__meta">
                  <span>Go</span>
                  <ArrowUpRightIcon size={11} />
                </span>
              ) : item.kind === 'bookmark' ? (
                <span className="url-ac__meta url-ac__meta--bookmark" aria-label="Bookmark">
                  <StarIcon size={12} filled />
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
    </PopoverSurface>
  );
}

function computeAnchoredMenuStyle(
  anchorRect: Rect | undefined,
  viewport: ViewportSize,
  menuWidth: number,
  estimatedHeight: number,
  align: 'left' | 'right' = 'left',
): CSSProperties {
  const width = Math.min(menuWidth, Math.max(160, viewport.width - EDGE_MARGIN * 2));
  if (!anchorRect) {
    return {
      left: Math.round(Math.max(EDGE_MARGIN, (viewport.width - width) / 2)),
      top: Math.round(Math.max(EDGE_MARGIN, 48)),
      width: Math.round(width),
    };
  }

  const isPointAnchor = anchorRect.width <= 2 && anchorRect.height <= 2;
  const anchorGap = isPointAnchor ? 2 : 6;
  const preferredLeft =
    align === 'right' && !isPointAnchor
      ? anchorRect.x + anchorRect.width - width
      : anchorRect.x;
  const left = clamp(
    preferredLeft,
    EDGE_MARGIN,
    Math.max(EDGE_MARGIN, viewport.width - width - EDGE_MARGIN),
  );
  const belowTop = anchorRect.y + anchorRect.height + anchorGap;
  const spaceBelow = viewport.height - belowTop - EDGE_MARGIN;

  if (spaceBelow < estimatedHeight && anchorRect.y > estimatedHeight + EDGE_MARGIN) {
    const bottom = Math.max(EDGE_MARGIN, viewport.height - anchorRect.y + anchorGap);
    return {
      left: Math.round(left),
      bottom: Math.round(bottom),
      width: Math.round(width),
    };
  }

  const top = clamp(belowTop, EDGE_MARGIN, Math.max(EDGE_MARGIN, viewport.height - estimatedHeight - EDGE_MARGIN));
  return {
    left: Math.round(left),
    top: Math.round(top),
    width: Math.round(width),
  };
}

interface TopTabContextMenuProps {
  tab: TabSummary;
  topPopover: TopPopoverState;
  viewport: ViewportSize;
  bridge: TildeShellBridge;
  onClose: () => void;
}

function TopTabContextMenu({
  tab,
  topPopover,
  viewport,
  bridge,
  onClose,
}: TopTabContextMenuProps) {
  const title = tab.title.trim() || 'Untitled';
  const isPinned = Boolean(tab.pinned);
  const showAudio = Boolean(tab.isAudible || tab.isMuted);
  const estimatedHeight =
    (showAudio ? 168 : 140) + (tab.hasCustomTitle ? 28 : 0);

  const style = useMemo(
    () =>
      computeAnchoredMenuStyle(
        topPopover.anchorRect,
        viewport,
        200,
        estimatedHeight,
        'left',
      ),
    [topPopover.anchorRect, viewport, estimatedHeight],
  );

  return (
    <Menu
      className="tilde-top-popover-menu"
      style={style}
      aria-label={`${title} tab menu`}
      data-no-drag
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.preventDefault()}
    >
      <MenuItem
        icon={<PencilIcon size={16} />}
        onClick={() => {
          if (bridge.requestTabRename) {
            invoke(bridge.requestTabRename(tab.id));
          } else {
            onClose();
          }
        }}
      >
        Rename Tab…
      </MenuItem>
      {tab.hasCustomTitle ? (
        <MenuItem
          icon={<RefreshCwIcon size={16} />}
          onClick={() => {
            invoke(bridge.renameTab?.(tab.id, ''));
            onClose();
          }}
        >
          Reset Tab Name
        </MenuItem>
      ) : null}
      <MenuSeparator />
      <MenuItem
        icon={isPinned ? <PinOffIcon size={16} /> : <PinIcon size={16} />}
        onClick={() => {
          invoke(bridge.setTabPinned?.(tab.id, !isPinned));
          onClose();
        }}
      >
        {isPinned ? 'Unpin Tab' : 'Pin Tab'}
      </MenuItem>
      <MenuItem
        icon={<CopyIcon size={16} />}
        onClick={() => {
          invoke(bridge.duplicateTab?.(tab.id));
          onClose();
        }}
      >
        Duplicate Tab
      </MenuItem>
      {showAudio ? (
        <MenuItem
          icon={tab.isMuted ? <Volume2Icon size={16} /> : <VolumeXIcon size={16} />}
          onClick={() => {
            invoke(bridge.toggleTabMute?.(tab.id));
            onClose();
          }}
        >
          {tab.isMuted ? 'Unmute Tab' : 'Mute Tab'}
        </MenuItem>
      ) : null}
      <MenuSeparator />
      <MenuItem
        icon={<XIcon size={16} />}
        destructive
        onClick={() => {
          invoke(bridge.closeTab(tab.id));
          onClose();
        }}
      >
        Close Tab
      </MenuItem>
    </Menu>
  );
}

interface TopPaneDevToolsMenuProps {
  pane: PaneSnapshot;
  topPopover: TopPopoverState;
  viewport: ViewportSize;
  bridge: TildeShellBridge;
  onClose: () => void;
}

function TopPaneDevToolsMenu({
  pane,
  topPopover,
  viewport,
  bridge,
  onClose,
}: TopPaneDevToolsMenuProps) {
  const estimatedHeight = pane.devToolsOpen ? 124 : 88;

  const style = useMemo(
    () =>
      computeAnchoredMenuStyle(
        topPopover.anchorRect,
        viewport,
        268,
        estimatedHeight,
        'right',
      ),
    [topPopover.anchorRect, viewport, estimatedHeight],
  );

  const launchDevTools = (mode: DevToolsMode): void => {
    if (mode === 'companion-split') {
      invoke(
        bridge.toggleDevTools
          ? bridge.toggleDevTools(pane.id, 'companion-split')
          : bridge.openDevTools?.(pane.id, 'companion-split'),
      );
    } else {
      invoke(
        bridge.openDevTools
          ? bridge.openDevTools(pane.id, 'detached')
          : bridge.toggleDevTools?.(pane.id, 'detached'),
      );
    }
    onClose();
  };

  const isCompanionActive = Boolean(
    pane.devToolsOpen && pane.devToolsMode === 'companion-split',
  );
  const isDetachedActive = Boolean(
    pane.devToolsOpen && pane.devToolsMode === 'detached',
  );

  return (
    <Menu
      className="tilde-top-popover-menu"
      style={style}
      aria-label="DevTools options"
      data-no-drag
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.preventDefault()}
    >
      <MenuItem
        icon={<Columns2Icon size={16} />}
        shortcut="⌥⌘I"
        trailing={isCompanionActive ? <CheckIcon size={14} className="tilde-menu-check" /> : undefined}
        onClick={() => launchDevTools('companion-split')}
      >
        Inspect in Companion Split
      </MenuItem>
      <MenuItem
        icon={<ExternalLinkIcon size={16} />}
        shortcut="⇧⌥⌘I"
        trailing={isDetachedActive ? <CheckIcon size={14} className="tilde-menu-check" /> : undefined}
        onClick={() => launchDevTools('detached')}
      >
        Detached DevTools
      </MenuItem>
      {pane.devToolsOpen ? (
        <>
          <MenuSeparator />
          <MenuItem
            icon={<XIcon size={16} />}
            destructive
            onClick={() => {
              invoke(bridge.closeDevTools?.(pane.id));
              onClose();
            }}
          >
            Close DevTools
          </MenuItem>
        </>
      ) : null}
    </Menu>
  );
}

interface TopPaneOverflowMenuProps {
  pane: PaneSnapshot;
  workspace: WorkspaceSnapshot;
  topPopover: TopPopoverState;
  viewport: ViewportSize;
  bridge: TildeShellBridge;
  onClose: () => void;
}

function TopPaneOverflowMenu({
  pane,
  workspace,
  topPopover,
  viewport,
  bridge,
  onClose,
}: TopPaneOverflowMenuProps) {
  const isFloating = Boolean(
    (workspace.floatingPanes ?? []).some((candidate) => candidate.id === pane.id),
  );
  const isZoomed = Boolean(pane.isZoomed || workspace.zoomedPaneId === pane.id);
  const isCompanionDevTools = Boolean(
    pane.devToolsOpen && pane.devToolsMode === 'companion-split',
  );
  const isDetachedDevTools = Boolean(
    pane.devToolsOpen && pane.devToolsMode === 'detached',
  );
  const isTranslationActive = isTranslationActiveState(pane.translation?.status);
  const canTranslatePane = /^https?:\/\//i.test(pane.url);

  const style = useMemo(
    () =>
      computeAnchoredMenuStyle(topPopover.anchorRect, viewport, 272, 340, 'right'),
    [topPopover.anchorRect, viewport],
  );

  const launchDevTools = (mode: DevToolsMode): void => {
    if (mode === 'companion-split') {
      invoke(
        bridge.toggleDevTools
          ? bridge.toggleDevTools(pane.id, 'companion-split')
          : bridge.openDevTools?.(pane.id, 'companion-split'),
      );
    } else {
      invoke(
        bridge.openDevTools
          ? bridge.openDevTools(pane.id, 'detached')
          : bridge.toggleDevTools?.(pane.id, 'detached'),
      );
    }
    onClose();
  };

  return (
    <Menu
      className="tilde-top-popover-menu"
      style={style}
      aria-label="Pane Actions"
      data-no-drag
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.preventDefault()}
    >
      <MenuItem
        icon={<Columns2Icon size={16} />}
        shortcut="⌘D"
        onClick={() => {
          onClose();
          invoke(bridge.splitPane(pane.id, 'right'));
        }}
      >
        Split Right
      </MenuItem>
      <MenuItem
        icon={<Rows2Icon size={16} />}
        shortcut="⇧⌘D"
        onClick={() => {
          onClose();
          invoke(bridge.splitPane(pane.id, 'bottom'));
        }}
      >
        Split Down
      </MenuItem>
      <MenuItem
        icon={<CopyIcon size={16} />}
        onClick={() => {
          invoke(bridge.duplicatePane?.(pane.id));
          onClose();
        }}
      >
        Duplicate Pane
      </MenuItem>
      <MenuSeparator />
      <MenuItem
        icon={isFloating ? <PanelBottomCloseIcon size={16} /> : <PictureInPicture2Icon size={16} />}
        shortcut="⇧⌘F"
        onClick={() => {
          if (isFloating) {
            invoke(bridge.dockFloatingPane(pane.id));
          } else {
            invoke(bridge.floatPane(pane.id));
          }
          onClose();
        }}
      >
        {isFloating ? 'Dock Pane' : 'Float Pane'}
      </MenuItem>
      <MenuItem
        icon={isZoomed ? <Minimize2Icon size={16} /> : <Maximize2Icon size={16} />}
        shortcut="⇧⌘↩"
        disabled={isFloating}
        onClick={() => {
          invoke(bridge.toggleZoomPane?.(pane.id));
          onClose();
        }}
      >
        {isZoomed ? 'Restore Pane Size' : 'Zoom Pane'}
      </MenuItem>
      <MenuItem
        icon={<StarIcon size={16} filled={Boolean(pane.isBookmarked)} />}
        shortcut="⌘B"
        onClick={() => {
          invoke(bridge.toggleBookmark?.(pane.id));
          onClose();
        }}
      >
        {pane.isBookmarked ? 'Remove Bookmark' : 'Bookmark Page'}
      </MenuItem>
      <MenuItem
        icon={<LanguagesIcon size={16} />}
        disabled={!canTranslatePane && !isTranslationActive}
        onClick={() => {
          if (isTranslationActive) {
            invoke(bridge.revertPaneTranslation?.(pane.id).then(() => undefined));
          } else {
            invoke(bridge.translatePane?.(pane.id).then(() => undefined));
          }
          onClose();
        }}
      >
        {isTranslationActive ? 'Show Original Page' : 'Translate Page'}
      </MenuItem>
      <MenuSeparator />
      <MenuItem
        icon={<Columns2Icon size={16} />}
        shortcut="⌥⌘I"
        trailing={isCompanionDevTools ? <CheckIcon size={14} className="tilde-menu-check" /> : undefined}
        onClick={() => launchDevTools('companion-split')}
      >
        DevTools in Companion Split
      </MenuItem>
      <MenuItem
        icon={<ExternalLinkIcon size={16} />}
        shortcut="⇧⌥⌘I"
        trailing={isDetachedDevTools ? <CheckIcon size={14} className="tilde-menu-check" /> : undefined}
        onClick={() => launchDevTools('detached')}
      >
        Detached DevTools
      </MenuItem>
      <MenuSeparator />
      <MenuItem
        icon={<PrinterIcon size={16} />}
        shortcut="⌘P"
        onClick={() => {
          invoke(bridge.printPane?.(pane.id));
          onClose();
        }}
      >
        Print…
      </MenuItem>
      <MenuItem
        icon={<Code2Icon size={16} />}
        shortcut="⌥⌘U"
        onClick={() => {
          invoke(bridge.viewPaneSource?.(pane.id));
          onClose();
        }}
      >
        View Page Source
      </MenuItem>
      <MenuSeparator />
      <MenuItem
        icon={<XIcon size={16} />}
        shortcut="⌘W"
        destructive
        onClick={() => {
          invoke(bridge.closePane(pane.id));
          onClose();
        }}
      >
        Close Pane
      </MenuItem>
    </Menu>
  );
}

interface TopTabBarOverflowMenuProps {
  workspace: WorkspaceSnapshot;
  topPopover: TopPopoverState;
  viewport: ViewportSize;
  bridge: TildeShellBridge;
  onClose: () => void;
}

function TopTabBarOverflowMenu({
  workspace,
  topPopover,
  viewport,
  bridge,
  onClose,
}: TopTabBarOverflowMenuProps) {
  const isSidebar = workspace.tabBarMode === 'side';
  const style = useMemo(
    () =>
      computeAnchoredMenuStyle(
        topPopover.anchorRect,
        viewport,
        252,
        176,
        topPopover.placement === 'side' ? 'left' : 'right',
      ),
    [topPopover.anchorRect, topPopover.placement, viewport],
  );

  return (
    <Menu
      className="tilde-top-popover-menu"
      style={style}
      aria-label="Workspace Layout"
      data-no-drag
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.preventDefault()}
    >
      <MenuItem
        icon={isSidebar ? <PanelTopIcon size={16} /> : <PanelLeftIcon size={16} />}
        shortcut="⌥⌘/"
        onClick={() => {
          invoke(bridge.toggleTabBarOrientation());
          onClose();
        }}
      >
        {isSidebar ? 'Switch to Top Bar' : 'Switch to Sidebar'}
      </MenuItem>
      <MenuItem
        icon={<LayersIcon size={16} />}
        shortcut="⇧⌘H"
        trailing={
          workspace.paneHeaderAutoHide ? (
            <CheckIcon size={14} className="tilde-menu-check" />
          ) : undefined
        }
        onClick={() => {
          invoke(bridge.togglePaneHeaderAutoHide());
          onClose();
        }}
      >
        Auto-Hide Pane Headers
      </MenuItem>
      <MenuSeparator />
      <MenuItem
        icon={<LayoutGridIcon size={16} />}
        shortcut="⇧⌘="
        onClick={() => {
          invoke(bridge.equalizeSplits?.());
          onClose();
        }}
      >
        Equalize Splits
      </MenuItem>
      <MenuItem
        icon={<RotateCwIcon size={16} />}
        shortcut="⌥⌘R"
        onClick={() => {
          invoke(bridge.rotateSplit?.(workspace.activePaneId));
          onClose();
        }}
      >
        Rotate Split
      </MenuItem>
      <MenuSeparator />
      <MenuItem
        icon={<CommandIcon size={16} />}
        shortcut="⌘K"
        onClick={() => {
          onClose();
          invoke(bridge.openCommandBar());
        }}
      >
        Command Bar…
      </MenuItem>
    </Menu>
  );
}

const PROFILE_ICON_CHOICES: ReadonlyArray<{ id: ProfileAvatarIcon; label: string }> = [
  { id: 'user', label: 'Personal' },
  { id: 'briefcase', label: 'Work' },
  { id: 'code', label: 'Code' },
  { id: 'book', label: 'Reading' },
  { id: 'globe', label: 'Web' },
  { id: 'sparkles', label: 'Creative' },
];

function formatProfileMeta(profile: ProfileSummary): string {
  const parts: string[] = [];
  if (profile.openWindowCount > 0) {
    parts.push(`${profile.openWindowCount} ${profile.openWindowCount === 1 ? 'window' : 'windows'}`);
  }
  if (profile.tabCount > 0) {
    parts.push(`${profile.tabCount} ${profile.tabCount === 1 ? 'tab' : 'tabs'}`);
  }
  if (parts.length === 0) {
    return 'Inactive';
  }
  return parts.join(', ');
}

interface TopProfileSwitcherMenuProps {
  workspace: WorkspaceSnapshot;
  topPopover: TopPopoverState;
  viewport: ViewportSize;
  bridge: TildeShellBridge;
  onClose: () => void;
}

function TopProfileSwitcherMenu({
  workspace,
  topPopover,
  viewport,
  bridge,
  onClose,
}: TopProfileSwitcherMenuProps) {
  const [creating, setCreating] = useState(false);
  const [draftName, setDraftName] = useState('');
  const [draftIcon, setDraftIcon] = useState<ProfileAvatarIcon>('briefcase');
  const [submitting, setSubmitting] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);

  const orderedProfiles = useMemo(() => {
    const raw = workspace.profiles ?? [];
    const list: ProfileSummary[] =
      raw.length > 0
        ? raw
        : [
            workspace.activeProfile ?? {
              id: 'default',
              name: 'Personal',
              icon: 'user',
              isDefault: true,
              openWindowCount: 1,
              tabCount: workspace.tabs.length,
              lastUsedAt: 0,
            },
          ];
    return [...list].sort((a, b) => {
      if (a.isDefault !== b.isDefault) {
        return a.isDefault ? -1 : 1;
      }
      return a.name.localeCompare(b.name);
    });
  }, [workspace.profiles, workspace.activeProfile, workspace.tabs.length]);

  const activeProfileId =
    workspace.activeProfile?.id ??
    orderedProfiles.find((entry) => entry.isDefault)?.id ??
    orderedProfiles[0]?.id ??
    'default';

  useEffect(() => {
    if (creating) {
      nameInputRef.current?.focus();
    }
  }, [creating]);

  const estimatedHeight =
    32 + Math.min(orderedProfiles.length, 6) * 38 + 12 + (creating ? 132 : 60);

  const style = useMemo(
    () =>
      computeAnchoredMenuStyle(
        topPopover.anchorRect,
        viewport,
        276,
        estimatedHeight,
        topPopover.placement === 'side' ? 'left' : 'right',
      ),
    [topPopover.anchorRect, topPopover.placement, viewport, estimatedHeight],
  );

  const handleCreateSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (submitting) {
      return;
    }
    const trimmed = draftName.trim();
    if (!trimmed) {
      setCreateError('Enter a profile name.');
      nameInputRef.current?.focus();
      return;
    }
    if (!bridge.createProfile) {
      invoke(bridge.openSettings?.('profiles'));
      onClose();
      return;
    }
    setSubmitting(true);
    setCreateError(null);
    try {
      const created = await bridge.createProfile({
        name: trimmed,
        icon: draftIcon,
        openWindow: true,
      });
      if (created?.id) {
        invoke(bridge.switchProfile?.(created.id));
      }
      onClose();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not create profile.';
      setCreateError(message);
      setSubmitting(false);
    }
  };

  return (
    <Menu
      className="tilde-popover-surface tilde-top-popover-menu tilde-profile-menu"
      style={style}
      aria-label="Profiles"
      data-no-drag
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.preventDefault()}
    >
      <MenuSectionLabel>Profiles</MenuSectionLabel>
      <div className="tilde-profile-menu__list">
        {orderedProfiles.map((profile) => {
          const isActive = profile.id === activeProfileId;
          return (
            <div
              key={profile.id}
              className={`tilde-profile-menu__row${isActive ? ' is-active' : ''}`}
            >
              <MenuItem
                role="menuitemradio"
                aria-checked={isActive}
                selected={isActive}
                className="tilde-profile-menu__item"
                icon={<ProfileGlyph icon={profile.icon} size={16} />}
                trailing={
                  isActive ? <CheckIcon size={14} className="tilde-menu-check" /> : undefined
                }
                onClick={() => {
                  invoke(bridge.switchProfile?.(profile.id));
                  onClose();
                }}
              >
                <span className="tilde-profile-menu__text">
                  <span className="tilde-profile-menu__name">{profile.name}</span>
                  <span className="tilde-profile-menu__meta">{formatProfileMeta(profile)}</span>
                </span>
              </MenuItem>
              <IconButton
                className="tilde-profile-menu__window-btn"
                label={`Open ${profile.name} in New Window`}
                title={`Open ${profile.name} in New Window`}
                onClick={(event) => {
                  event.stopPropagation();
                  invoke(bridge.openProfileWindow?.(profile.id));
                  onClose();
                }}
              >
                <ExternalLinkIcon size={14} />
              </IconButton>
            </div>
          );
        })}
      </div>

      <MenuSeparator />

      {creating ? (
        <form
          className="tilde-profile-menu__create"
          onSubmit={handleCreateSubmit}
          onKeyDown={(event) => {
            if (
              event.key === 'ArrowDown' ||
              event.key === 'ArrowUp' ||
              event.key === 'Home' ||
              event.key === 'End'
            ) {
              event.stopPropagation();
            }
          }}
        >
          <TextField
            ref={nameInputRef}
            value={draftName}
            onValueChange={(value) => {
              setDraftName(value);
              if (createError) setCreateError(null);
            }}
            placeholder="Profile name"
            aria-label="New profile name"
            invalid={Boolean(createError)}
            disabled={submitting}
            maxLength={48}
          />
          <div className="tilde-profile-menu__icons" role="radiogroup" aria-label="Profile icon">
            {PROFILE_ICON_CHOICES.map((choice) => {
              const isSelected = draftIcon === choice.id;
              return (
                <button
                  key={choice.id}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  aria-label={choice.label}
                  title={choice.label}
                  className={`tilde-profile-menu__icon-opt${isSelected ? ' is-selected' : ''}`}
                  onClick={() => setDraftIcon(choice.id)}
                >
                  <ProfileGlyph icon={choice.id} size={14} />
                </button>
              );
            })}
          </div>
          {createError ? (
            <div className="tilde-profile-menu__error" role="alert">
              {createError}
            </div>
          ) : null}
          <div className="tilde-profile-menu__create-actions">
            <Button
              variant="quiet"
              size="sm"
              disabled={submitting}
              onClick={() => {
                setCreating(false);
                setCreateError(null);
                setDraftName('');
              }}
            >
              Cancel
            </Button>
            <Button variant="default" size="sm" type="submit" disabled={submitting}>
              Create
            </Button>
          </div>
        </form>
      ) : (
        <>
          <MenuItem
            icon={<PlusIcon size={16} />}
            onClick={() => {
              setCreating(true);
              setCreateError(null);
            }}
          >
            New Profile…
          </MenuItem>
          <MenuItem
            icon={<SettingsIcon size={16} />}
            onClick={() => {
              invoke(bridge.openSettings?.('profiles'));
              onClose();
            }}
          >
            Manage Profiles…
          </MenuItem>
        </>
      )}
    </Menu>
  );
}

function formatHostPermissionLabel(pattern: string): string {
  const trimmed = pattern.trim();
  if (trimmed === '<all_urls>' || trimmed === '*://*/*') {
    return 'Read and change data on all websites';
  }
  if (trimmed === 'https://*/*') {
    return 'Read and change data on all HTTPS websites';
  }
  if (trimmed === 'http://*/*') {
    return 'Read and change data on all HTTP websites';
  }
  const cleaned = trimmed
    .replace(/^(?:\*|https?):\/\//i, '')
    .replace(/\/\*+$/, '')
    .replace(/\/$/, '');
  return cleaned || trimmed;
}

interface TopExtensionInstallSheetProps {
  prompt: WebStoreInstallPromptSnapshot;
  activeProfileName?: string;
  onConfirm: (requestId: string) => void;
  onCancel: (requestId: string) => void;
}

const COLLAPSED_HOST_PERMISSION_LIMIT = 3;

function TopExtensionInstallSheet({
  prompt,
  activeProfileName,
  onConfirm,
  onCancel,
}: TopExtensionInstallSheetProps) {
  const titleId = useId();
  const descId = useId();
  const [failedIconUrl, setFailedIconUrl] = useState<string | null>(null);
  const [hostsExpanded, setHostsExpanded] = useState(false);
  const confirmBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    setHostsExpanded(false);
  }, [prompt.requestId]);

  const hasInstallDownloadProgress =
    prompt.stage === 'installing' &&
    ((typeof prompt.percent === 'number' && Number.isFinite(prompt.percent)) ||
      (typeof prompt.totalBytes === 'number' && prompt.totalBytes > 0) ||
      (typeof prompt.downloadedBytes === 'number' && prompt.downloadedBytes > 0));

  const canCancel = prompt.stage !== 'installing' || hasInstallDownloadProgress;

  useEffect(() => {
    if (prompt.stage !== 'confirm') {
      return undefined;
    }
    const frame = window.requestAnimationFrame(() => {
      confirmBtnRef.current?.focus();
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [prompt.requestId, prompt.stage]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && canCancel) {
        event.preventDefault();
        event.stopPropagation();
        onCancel(prompt.requestId);
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [canCancel, onCancel, prompt.requestId]);

  const profileLabel = prompt.profileName?.trim() || activeProfileName?.trim() || 'Personal';
  const extensionName = prompt.name?.trim() || 'Chrome Extension';
  const versionLabel = prompt.version?.trim()
    ? prompt.version.trim().startsWith('v')
      ? prompt.version.trim()
      : `v${prompt.version.trim()}`
    : null;
  const showIconImage = Boolean(prompt.iconDataUrl && failedIconUrl !== prompt.iconDataUrl);

  const rawPercent =
    typeof prompt.percent === 'number' && Number.isFinite(prompt.percent)
      ? prompt.percent
      : typeof prompt.totalBytes === 'number' &&
          prompt.totalBytes > 0 &&
          typeof prompt.downloadedBytes === 'number'
        ? (prompt.downloadedBytes / prompt.totalBytes) * 100
        : null;
  const clampedPercent = rawPercent !== null ? clamp(Math.round(rawPercent), 0, 100) : null;

  const byteProgressLabel =
    typeof prompt.downloadedBytes === 'number' &&
    typeof prompt.totalBytes === 'number' &&
    prompt.totalBytes > 0
      ? `${formatBytes(prompt.downloadedBytes)} of ${formatBytes(prompt.totalBytes)}`
      : typeof prompt.downloadedBytes === 'number' && prompt.downloadedBytes > 0
        ? `${formatBytes(prompt.downloadedBytes)} downloaded`
        : null;

  const permissions = prompt.permissions ?? [];
  const hostPermissions = prompt.hostPermissions ?? [];
  const hasAnyPermissions = permissions.length > 0 || hostPermissions.length > 0;
  const visibleHosts = hostsExpanded
    ? hostPermissions
    : hostPermissions.slice(0, COLLAPSED_HOST_PERMISSION_LIMIT);
  const hiddenHostCount = Math.max(0, hostPermissions.length - visibleHosts.length);

  return (
    <div
      className="tilde-scrim tilde-ext-install-backdrop"
      data-no-drag
      onPointerDown={(event) => {
        event.stopPropagation();
        if (event.target === event.currentTarget && canCancel) {
          onCancel(prompt.requestId);
        }
      }}
    >
      <SheetSurface
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        className="tilde-ext-install-sheet"
      >
        <div className="tilde-ext-install-header">
          <div className="tilde-ext-install-icon" aria-hidden="true">
            {showIconImage && prompt.iconDataUrl ? (
              <img
                className="tilde-ext-install-icon__img"
                src={prompt.iconDataUrl}
                alt=""
                width={40}
                height={40}
                draggable={false}
                onError={() => setFailedIconUrl(prompt.iconDataUrl ?? null)}
              />
            ) : (
              <PuzzleIcon size={20} />
            )}
          </div>
          <div className="tilde-ext-install-heading">
            <div className="tilde-ext-install-title-row">
              <h2 id={titleId} className="tilde-ext-install-title" title={extensionName}>
                {extensionName}
              </h2>
              {versionLabel ? (
                <span className="tilde-ext-install-version">{versionLabel}</span>
              ) : null}
            </div>
            <p className="tilde-ext-install-subtitle">Install into {profileLabel}</p>
          </div>
          <IconButton
            label={prompt.stage === 'error' ? 'Close' : 'Cancel'}
            title={canCancel ? 'Close (Esc)' : 'Installing…'}
            disabled={!canCancel}
            onClick={() => onCancel(prompt.requestId)}
          >
            <XIcon size={14} />
          </IconButton>
        </div>

        {prompt.stage === 'fetching' ? (
          <div id={descId} className="tilde-ext-install-body">
            <div className="tilde-ext-install-status-row">
              <span className="tilde-ext-install-spinner" aria-hidden="true" />
              <span className="tilde-ext-install-status-text">
                Downloading extension from Chrome Web Store…
              </span>
            </div>
            <div
              className={`tilde-ext-install-progress${clampedPercent === null ? ' is-indeterminate' : ''}`}
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={clampedPercent !== null ? clampedPercent : undefined}
            >
              <div
                className="tilde-ext-install-progress__fill"
                style={clampedPercent !== null ? { width: `${clampedPercent}%` } : undefined}
              />
            </div>
            <div className="tilde-ext-install-progress-meta">
              <span>{byteProgressLabel ?? 'Connecting to Chrome Web Store…'}</span>
              {clampedPercent !== null ? <span>{clampedPercent}%</span> : null}
            </div>
            <div className="tilde-ext-install-actions">
              <Button variant="secondary" onClick={() => onCancel(prompt.requestId)}>
                Cancel
              </Button>
            </div>
          </div>
        ) : null}

        {prompt.stage === 'confirm' ? (
          <div id={descId} className="tilde-ext-install-body">
            {prompt.description?.trim() ? (
              <p className="tilde-ext-install-desc">{prompt.description.trim()}</p>
            ) : null}
            <div className="tilde-ext-install-card">
              <div className="tilde-ext-install-card__title">This extension can:</div>
              {!hasAnyPermissions ? (
                <div className="tilde-ext-install-empty">No special permissions required.</div>
              ) : (
                <>
                  {permissions.length > 0 ? (
                    <ul className="tilde-ext-install-perms">
                      {permissions.map((perm) => (
                        <li
                          key={perm.id}
                          className={`tilde-ext-install-perm${perm.highImpact ? ' is-high-impact' : ''}`}
                        >
                          <span className="tilde-ext-install-perm__icon" aria-hidden="true">
                            {perm.highImpact ? (
                              <AlertTriangleIcon size={14} />
                            ) : (
                              <CheckIcon size={13} />
                            )}
                          </span>
                          <span className="tilde-ext-install-perm__copy">
                            <span className="tilde-ext-install-perm__label">{perm.label}</span>
                            {perm.detail ? (
                              <span className="tilde-ext-install-perm__detail">{perm.detail}</span>
                            ) : null}
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : null}

                  {hostPermissions.length > 0 ? (
                    <div
                      className={`tilde-ext-install-hosts${permissions.length > 0 ? ' has-divider' : ''}`}
                    >
                      <ul className="tilde-ext-install-perms">
                        {visibleHosts.map((host) => (
                          <li key={host} className="tilde-ext-install-perm">
                            <span className="tilde-ext-install-perm__icon" aria-hidden="true">
                              <GlobeIcon size={13} />
                            </span>
                            <span className="tilde-ext-install-perm__copy">
                              <span className="tilde-ext-install-perm__label">
                                {formatHostPermissionLabel(host)}
                              </span>
                            </span>
                          </li>
                        ))}
                      </ul>
                      {hostPermissions.length > COLLAPSED_HOST_PERMISSION_LIMIT ? (
                        <button
                          type="button"
                          className="tilde-ext-install-hosts-toggle"
                          onClick={() => setHostsExpanded((prev) => !prev)}
                        >
                          {hostsExpanded
                            ? 'Show fewer sites'
                            : `Show ${hiddenHostCount} more ${hiddenHostCount === 1 ? 'site' : 'sites'}`}
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </>
              )}
            </div>

            <p className="tilde-ext-install-note">
              Extensions from the Chrome Web Store run in your {profileLabel} profile.
            </p>

            <div className="tilde-ext-install-actions">
              <Button variant="secondary" onClick={() => onCancel(prompt.requestId)}>
                Cancel
              </Button>
              <Button
                ref={confirmBtnRef}
                variant="default"
                onClick={() => onConfirm(prompt.requestId)}
              >
                Add Extension
              </Button>
            </div>
          </div>
        ) : null}

        {prompt.stage === 'installing' ? (
          <div id={descId} className="tilde-ext-install-body">
            <div className="tilde-ext-install-status-row">
              <span className="tilde-ext-install-spinner" aria-hidden="true" />
              <span className="tilde-ext-install-status-text">
                Installing {extensionName}…
              </span>
            </div>
            {hasInstallDownloadProgress ? (
              <>
                <div
                  className={`tilde-ext-install-progress${clampedPercent === null ? ' is-indeterminate' : ''}`}
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={clampedPercent !== null ? clampedPercent : undefined}
                >
                  <div
                    className="tilde-ext-install-progress__fill"
                    style={clampedPercent !== null ? { width: `${clampedPercent}%` } : undefined}
                  />
                </div>
                {byteProgressLabel || clampedPercent !== null ? (
                  <div className="tilde-ext-install-progress-meta">
                    <span>{byteProgressLabel ?? 'Downloading package…'}</span>
                    {clampedPercent !== null ? <span>{clampedPercent}%</span> : null}
                  </div>
                ) : null}
              </>
            ) : null}
            <div className="tilde-ext-install-actions">
              <Button
                variant="secondary"
                disabled={!canCancel}
                onClick={() => onCancel(prompt.requestId)}
              >
                Cancel
              </Button>
              <Button variant="default" disabled>
                Installing…
              </Button>
            </div>
          </div>
        ) : null}

        {prompt.stage === 'error' ? (
          <div id={descId} className="tilde-ext-install-body">
            <div className="tilde-ext-install-error" role="alert">
              <span className="tilde-ext-install-error__icon" aria-hidden="true">
                <AlertTriangleIcon size={16} />
              </span>
              <span className="tilde-ext-install-error__text">
                {prompt.errorMessage?.trim() ||
                  'Could not install this extension from the Chrome Web Store.'}
              </span>
            </div>
            <div className="tilde-ext-install-actions">
              <Button variant="secondary" onClick={() => onCancel(prompt.requestId)}>
                Close
              </Button>
            </div>
          </div>
        ) : null}
      </SheetSurface>
    </div>
  );
}

interface TopWebAuthnAccountSheetProps {
  prompt: WebAuthnAccountPromptSnapshot;
  onRespond: (requestId: string, credentialId: string | null) => Promise<void> | void;
}

function TopWebAuthnAccountSheet({ prompt, onRespond }: TopWebAuthnAccountSheetProps) {
  const titleId = useId();
  const descId = useId();
  const listId = useId();
  const accounts = prompt.accounts ?? [];
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);
  const requestIdRef = useRef(prompt.requestId);
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    requestIdRef.current = prompt.requestId;
    submittingRef.current = false;
    setSubmitting(false);
    setSelectedIndex(0);
    const frame = window.requestAnimationFrame(() => {
      const firstOption = optionRefs.current[0];
      if (firstOption) {
        firstOption.focus();
      } else {
        sheetRef.current?.focus();
      }
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [prompt.requestId]);

  const clampedIndex =
    accounts.length > 0 ? clamp(selectedIndex, 0, accounts.length - 1) : -1;
  const selectedAccount = clampedIndex >= 0 ? accounts[clampedIndex] : null;

  useEffect(() => {
    if (clampedIndex >= 0) {
      optionRefs.current[clampedIndex]?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [clampedIndex]);

  const submitChoice = useCallback(
    async (credentialId: string | null): Promise<void> => {
      if (submittingRef.current) {
        return;
      }
      submittingRef.current = true;
      setSubmitting(true);
      const activeRequestId = prompt.requestId;
      try {
        await onRespond(activeRequestId, credentialId);
      } catch (error) {
        console.error('[tilde] respondWebAuthnAccount failed', error);
        if (mountedRef.current && requestIdRef.current === activeRequestId) {
          submittingRef.current = false;
          setSubmitting(false);
        }
      }
    },
    [onRespond, prompt.requestId],
  );

  const handleCancel = useCallback((): void => {
    void submitChoice(null);
  }, [submitChoice]);

  const handleConfirm = useCallback(
    (credentialId?: string): void => {
      const resolvedId = credentialId ?? selectedAccount?.credentialId ?? null;
      if (!resolvedId) {
        return;
      }
      void submitChoice(resolvedId);
    },
    [selectedAccount, submitChoice],
  );

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (submittingRef.current) {
        if (
          event.key === 'Escape' ||
          event.key === 'Enter' ||
          event.key === 'ArrowDown' ||
          event.key === 'ArrowUp'
        ) {
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }

      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        handleCancel();
        return;
      }

      if (event.key === 'ArrowDown') {
        if (accounts.length > 0) {
          event.preventDefault();
          event.stopPropagation();
          setSelectedIndex((prev) => clamp(prev + 1, 0, accounts.length - 1));
        }
        return;
      }

      if (event.key === 'ArrowUp') {
        if (accounts.length > 0) {
          event.preventDefault();
          event.stopPropagation();
          setSelectedIndex((prev) => clamp(prev - 1, 0, accounts.length - 1));
        }
        return;
      }

      if (event.key === 'Enter') {
        const target = event.target instanceof HTMLElement ? event.target : null;
        if (target?.closest('[data-webauthn-cancel="true"]')) {
          return;
        }
        if (selectedAccount) {
          event.preventDefault();
          event.stopPropagation();
          handleConfirm(selectedAccount.credentialId);
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [accounts.length, handleCancel, handleConfirm, selectedAccount]);

  const activeOptionId =
    clampedIndex >= 0 ? `${listId}-option-${clampedIndex}` : undefined;

  return (
    <div
      className="tilde-scrim tilde-webauthn-backdrop"
      data-no-drag
      onPointerDown={(event) => {
        event.stopPropagation();
        if (event.target === event.currentTarget && !submittingRef.current) {
          handleCancel();
        }
      }}
    >
      <SheetSurface
        ref={sheetRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        className="tilde-webauthn-sheet"
      >
        <div className="tilde-webauthn-header">
          <div className="tilde-webauthn-icon" aria-hidden="true">
            <KeyRoundIcon size={18} strokeWidth={1.6} />
          </div>
          <div className="tilde-webauthn-heading">
            <h2 id={titleId} className="tilde-webauthn-title">
              Choose a Passkey
            </h2>
            <p id={descId} className="tilde-webauthn-subtitle">
              Sign in to <span className="tilde-webauthn-rp">{prompt.relyingPartyId}</span>
            </p>
          </div>
          <IconButton
            label="Cancel Passkey Sign-In"
            title="Cancel (Esc)"
            data-webauthn-cancel="true"
            disabled={submitting}
            onClick={handleCancel}
          >
            <XIcon size={14} />
          </IconButton>
        </div>

        {accounts.length > 0 ? (
          <div
            id={listId}
            className="tilde-webauthn-list"
            role="listbox"
            aria-label="Passkeys"
            aria-activedescendant={activeOptionId}
          >
            {accounts.map((account, index) => {
              const isSelected = index === clampedIndex;
              const trimmedDisplay = account.displayName?.trim() ?? '';
              const primaryLabel = trimmedDisplay || account.name;
              const secondaryLabel =
                trimmedDisplay && account.name && trimmedDisplay !== account.name
                  ? account.name
                  : null;
              return (
                <button
                  key={account.credentialId}
                  ref={(node) => {
                    optionRefs.current[index] = node;
                  }}
                  id={`${listId}-option-${index}`}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  disabled={submitting}
                  className={`tilde-webauthn-option${isSelected ? ' is-selected' : ''}`}
                  onClick={() => setSelectedIndex(index)}
                  onDoubleClick={() => handleConfirm(account.credentialId)}
                >
                  <span className="tilde-webauthn-option__icon" aria-hidden="true">
                    <KeyRoundIcon size={15} strokeWidth={1.6} />
                  </span>
                  <span className="tilde-webauthn-option__text">
                    <span className="tilde-webauthn-option__primary">{primaryLabel}</span>
                    {secondaryLabel ? (
                      <span className="tilde-webauthn-option__secondary">{secondaryLabel}</span>
                    ) : null}
                  </span>
                  <span className="tilde-webauthn-option__check" aria-hidden="true">
                    {isSelected ? <CheckIcon size={14} /> : null}
                  </span>
                </button>
              );
            })}
          </div>
        ) : (
          <div className="tilde-webauthn-empty">No passkeys available for this site.</div>
        )}

        <div className="tilde-webauthn-actions">
          <Button
            variant="secondary"
            data-webauthn-cancel="true"
            disabled={submitting}
            onClick={handleCancel}
          >
            Cancel
          </Button>
          <Button
            variant="default"
            disabled={submitting || !selectedAccount}
            onClick={() => handleConfirm()}
          >
            {submitting ? 'Continuing…' : 'Continue'}
          </Button>
        </div>
      </SheetSurface>
    </div>
  );
}

interface TopWebAuthnHybridSheetProps {
  prompt: WebAuthnHybridPromptSnapshot;
  onChooseMethod: (requestId: string, method: WebAuthnMethodChoice) => Promise<void> | void;
  onCancel: (requestId: string) => Promise<void> | void;
  onRetry: (requestId: string) => Promise<void> | void;
}

function TopWebAuthnHybridSheet({
  prompt,
  onChooseMethod,
  onCancel,
  onRetry,
}: TopWebAuthnHybridSheetProps) {
  const titleId = useId();
  const descId = useId();
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);
  const stateKeyRef = useRef(`${prompt.requestId}:${prompt.stage}`);
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const primaryOptionRef = useRef<HTMLButtonElement | null>(null);
  const phoneOptionRef = useRef<HTMLButtonElement | null>(null);
  const retryBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    stateKeyRef.current = `${prompt.requestId}:${prompt.stage}`;
    submittingRef.current = false;
    setSubmitting(false);

    const frame = window.requestAnimationFrame(() => {
      if (prompt.stage === 'choose-method') {
        if (prompt.touchIdAvailable && primaryOptionRef.current) {
          primaryOptionRef.current.focus();
        } else if (phoneOptionRef.current) {
          phoneOptionRef.current.focus();
        } else {
          sheetRef.current?.focus();
        }
      } else if (
        (prompt.stage === 'bluetooth-permission' ||
          prompt.stage === 'bluetooth-off' ||
          prompt.stage === 'bluetooth-unavailable' ||
          (prompt.stage === 'error' && prompt.canRetry)) &&
        retryBtnRef.current
      ) {
        retryBtnRef.current.focus();
      } else {
        sheetRef.current?.focus();
      }
    });

    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [prompt.requestId, prompt.stage, prompt.touchIdAvailable, prompt.canRetry]);

  const runAction = useCallback(
    async (action: () => Promise<void> | void, label: string): Promise<void> => {
      if (submittingRef.current) {
        return;
      }
      submittingRef.current = true;
      setSubmitting(true);
      const expectedKey = `${prompt.requestId}:${prompt.stage}`;
      try {
        await action();
      } catch (error) {
        console.error(`[tilde] ${label} failed`, error);
      } finally {
        if (mountedRef.current && stateKeyRef.current === expectedKey) {
          submittingRef.current = false;
          setSubmitting(false);
        }
      }
    },
    [prompt.requestId, prompt.stage],
  );

  const handleCancel = useCallback((): void => {
    void runAction(() => onCancel(prompt.requestId), 'cancelWebAuthnHybrid');
  }, [onCancel, prompt.requestId, runAction]);

  const handleChooseMethod = useCallback(
    (method: WebAuthnMethodChoice): void => {
      void runAction(() => onChooseMethod(prompt.requestId, method), 'chooseWebAuthnMethod');
    },
    [onChooseMethod, prompt.requestId, runAction],
  );

  const handleRetry = useCallback((): void => {
    void runAction(() => onRetry(prompt.requestId), 'retryWebAuthnHybrid');
  }, [onRetry, prompt.requestId, runAction]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (!submittingRef.current) {
          handleCancel();
        }
        return;
      }

      if (
        prompt.stage === 'choose-method' &&
        !submittingRef.current &&
        (event.key === 'ArrowDown' || event.key === 'ArrowUp')
      ) {
        const options = [
          prompt.touchIdAvailable ? primaryOptionRef.current : null,
          phoneOptionRef.current,
        ].filter((node): node is HTMLButtonElement => Boolean(node));
        if (options.length > 1) {
          event.preventDefault();
          event.stopPropagation();
          const activeIdx = options.indexOf(document.activeElement as HTMLButtonElement);
          const delta = event.key === 'ArrowDown' ? 1 : -1;
          const nextIdx =
            activeIdx === -1 ? 0 : (activeIdx + delta + options.length) % options.length;
          options[nextIdx]?.focus();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [handleCancel, prompt.stage, prompt.touchIdAvailable]);

  const isQrStage =
    prompt.stage === 'qr-ready' ||
    prompt.stage === 'ble-connecting' ||
    prompt.stage === 'tunnel-connected' ||
    prompt.stage === 'waiting-device';

  const qrRenderData = useMemo(() => {
    if (!isQrStage || !prompt.qrUri) {
      return null;
    }
    try {
      const matrix = encodeQrMatrix(prompt.qrUri, 'M');
      const viewBoxSize = matrix.size + QR_QUIET_ZONE * 2;
      const path = qrMatrixToSvgPath(matrix, QR_QUIET_ZONE);
      return { viewBoxSize, path };
    } catch (error) {
      console.error('[tilde] failed to encode WebAuthn hybrid QR URI', error);
      return null;
    }
  }, [isQrStage, prompt.qrUri]);

  const titleText =
    prompt.operation === 'create' ? 'Save a Passkey' : 'Sign In with a Passkey';
  const userHint = prompt.userDisplayName?.trim() || null;

  const headerIcon =
    prompt.stage === 'bluetooth-permission' ||
    prompt.stage === 'bluetooth-off' ||
    prompt.stage === 'bluetooth-unavailable' ? (
      <BluetoothIcon size={18} strokeWidth={1.6} />
    ) : prompt.stage === 'error' ? (
      <AlertTriangleIcon size={18} strokeWidth={1.6} />
    ) : (
      <KeyRoundIcon size={18} strokeWidth={1.6} />
    );

  return (
    <div
      className="tilde-scrim tilde-webauthn-backdrop tilde-webauthn-hybrid-backdrop"
      data-no-drag
      onPointerDown={(event) => {
        event.stopPropagation();
        if (event.target === event.currentTarget && !submittingRef.current) {
          handleCancel();
        }
      }}
    >
      <SheetSurface
        ref={sheetRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        className="tilde-webauthn-sheet tilde-webauthn-hybrid-sheet"
        data-hybrid-stage={prompt.stage}
      >
        <div className="tilde-webauthn-header">
          <div
            className={`tilde-webauthn-icon${prompt.stage === 'error' ? ' is-error' : ''}`}
            aria-hidden="true"
          >
            {headerIcon}
          </div>
          <div className="tilde-webauthn-heading">
            <h2 id={titleId} className="tilde-webauthn-title">
              {titleText}
            </h2>
            <p id={descId} className="tilde-webauthn-subtitle">
              <span className="tilde-webauthn-rp">{prompt.relyingPartyId}</span>
              {isQrStage && userHint ? (
                <span className="tilde-webauthn-user">{userHint}</span>
              ) : null}
            </p>
          </div>
          <IconButton
            label="Cancel Passkey Request"
            title="Cancel (Esc)"
            disabled={submitting}
            onClick={handleCancel}
          >
            <XIcon size={14} />
          </IconButton>
        </div>

        {prompt.stage === 'choose-method' ? (
          <div className="tilde-webauthn-hybrid-body">
            <div className="tilde-webauthn-list" role="group" aria-label="Passkey options">
              <button
                ref={primaryOptionRef}
                type="button"
                disabled={submitting || !prompt.touchIdAvailable}
                className={`tilde-webauthn-option tilde-webauthn-method${prompt.touchIdAvailable ? ' is-primary' : ''}`}
                onClick={() => handleChooseMethod('touch-id')}
              >
                <span className="tilde-webauthn-option__icon" aria-hidden="true">
                  <FingerprintIcon size={18} strokeWidth={1.6} />
                </span>
                <span className="tilde-webauthn-option__text">
                  <span className="tilde-webauthn-option__primary">This Mac (Touch ID)</span>
                  <span className="tilde-webauthn-option__secondary">
                    {prompt.touchIdAvailable
                      ? 'Saved locally to Tilde on this Mac'
                      : 'Touch ID is unavailable on this Mac'}
                  </span>
                </span>
                <span className="tilde-webauthn-method__chevron" aria-hidden="true">
                  <ChevronRightIcon size={14} />
                </span>
              </button>

              <button
                ref={phoneOptionRef}
                type="button"
                disabled={submitting}
                className={`tilde-webauthn-option tilde-webauthn-method${!prompt.touchIdAvailable ? ' is-primary' : ''}`}
                onClick={() => handleChooseMethod('hybrid-qr')}
              >
                <span className="tilde-webauthn-option__icon" aria-hidden="true">
                  <SmartphoneIcon size={18} strokeWidth={1.6} />
                </span>
                <span className="tilde-webauthn-option__text">
                  <span className="tilde-webauthn-option__primary">iPhone, iPad, or Android</span>
                  <span className="tilde-webauthn-option__secondary">
                    Scan a QR code to use iCloud Keychain or phone passkeys
                  </span>
                </span>
                <span className="tilde-webauthn-method__chevron" aria-hidden="true">
                  <ChevronRightIcon size={14} />
                </span>
              </button>
            </div>

            <div className="tilde-webauthn-actions">
              <Button variant="secondary" disabled={submitting} onClick={handleCancel}>
                Cancel
              </Button>
            </div>
          </div>
        ) : null}

        {isQrStage ? (
          <div className="tilde-webauthn-hybrid-body">
            <div className="tilde-webauthn-qr-stage">
              <div className="tilde-webauthn-qr-frame">
                {qrRenderData ? (
                  <svg
                    className="tilde-webauthn-qr-svg"
                    width={200}
                    height={200}
                    viewBox={`0 0 ${qrRenderData.viewBoxSize} ${qrRenderData.viewBoxSize}`}
                    role="img"
                    aria-label={`Passkey QR code for ${prompt.relyingPartyId}`}
                    shapeRendering="crispEdges"
                  >
                    <rect
                      x={0}
                      y={0}
                      width={qrRenderData.viewBoxSize}
                      height={qrRenderData.viewBoxSize}
                      fill="#ffffff"
                    />
                    <path d={qrRenderData.path} fill="#000000" />
                  </svg>
                ) : (
                  <div className="tilde-webauthn-qr-placeholder" aria-label="Preparing QR code">
                    <span className="tilde-webauthn-spinner" aria-hidden="true" />
                  </div>
                )}
              </div>

              {prompt.stage === 'qr-ready' ? (
                <p className="tilde-webauthn-qr-hint">
                  Scan with your iPhone, iPad, or Android camera to use a passkey from iCloud
                  Keychain or your phone.
                </p>
              ) : (
                <div className="tilde-webauthn-status-row" role="status" aria-live="polite">
                  <span className="tilde-webauthn-spinner" aria-hidden="true" />
                  <span className="tilde-webauthn-status-text">
                    {prompt.stage === 'ble-connecting'
                      ? 'Connecting to your device…'
                      : 'Approve the passkey prompt on your device…'}
                  </span>
                </div>
              )}
            </div>

            <div className="tilde-webauthn-actions">
              {prompt.touchIdAvailable ? (
                <Button
                  variant="secondary"
                  disabled={submitting}
                  onClick={() => handleChooseMethod('touch-id')}
                >
                  Use Touch ID Instead
                </Button>
              ) : null}
              <Button variant="secondary" disabled={submitting} onClick={handleCancel}>
                Cancel
              </Button>
            </div>
          </div>
        ) : null}

        {prompt.stage === 'bluetooth-permission' ? (
          <div className="tilde-webauthn-hybrid-body">
            <div className="tilde-webauthn-guidance">
              <p className="tilde-webauthn-guidance__primary">
                Bluetooth access is required to verify your phone is nearby.
              </p>
              <p className="tilde-webauthn-guidance__secondary">
                Allow Bluetooth for Tilde in System Settings → Privacy &amp; Security → Bluetooth,
                then try again.
              </p>
            </div>

            <div className="tilde-webauthn-actions">
              <Button variant="secondary" disabled={submitting} onClick={handleCancel}>
                Cancel
              </Button>
              <Button
                ref={retryBtnRef}
                variant="default"
                disabled={submitting}
                onClick={handleRetry}
              >
                Try Again
              </Button>
            </div>
          </div>
        ) : null}

        {prompt.stage === 'bluetooth-off' || prompt.stage === 'bluetooth-unavailable' ? (
          <div className="tilde-webauthn-hybrid-body">
            <div className="tilde-webauthn-guidance">
              <p className="tilde-webauthn-guidance__primary">
                Turn on Bluetooth on your Mac to connect to your phone.
              </p>
              {prompt.stage === 'bluetooth-unavailable' ? (
                <p className="tilde-webauthn-guidance__secondary">
                  Bluetooth hardware is currently unavailable on this Mac.
                </p>
              ) : null}
            </div>

            <div className="tilde-webauthn-actions">
              <Button variant="secondary" disabled={submitting} onClick={handleCancel}>
                Cancel
              </Button>
              <Button
                ref={retryBtnRef}
                variant="default"
                disabled={submitting}
                onClick={handleRetry}
              >
                Try Again
              </Button>
            </div>
          </div>
        ) : null}

        {prompt.stage === 'error' ? (
          <div className="tilde-webauthn-hybrid-body">
            <div className="tilde-ext-install-error" role="alert">
              <span className="tilde-ext-install-error__icon" aria-hidden="true">
                <AlertTriangleIcon size={16} />
              </span>
              <span className="tilde-ext-install-error__text">
                {prompt.errorMessage?.trim() || 'Passkey verification failed.'}
              </span>
            </div>

            <div className="tilde-webauthn-actions">
              <Button variant="secondary" disabled={submitting} onClick={handleCancel}>
                Cancel
              </Button>
              {prompt.canRetry ? (
                <Button
                  ref={retryBtnRef}
                  variant="default"
                  disabled={submitting}
                  onClick={handleRetry}
                >
                  Try Again
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}
      </SheetSurface>
    </div>
  );
}

function computePasswordAutofillStyle(
  anchorRect: Rect | undefined,
  viewport: ViewportSize,
  estimatedRowCount: number,
): CSSProperties {
  const maxAllowedWidth = Math.max(220, viewport.width - EDGE_MARGIN * 2);
  const preferredWidth = Math.max(264, Math.round(anchorRect?.width ?? 284));
  const width = Math.min(340, Math.min(preferredWidth, maxAllowedWidth));
  const estimatedHeight = Math.min(320, Math.max(88, estimatedRowCount * 42 + 40));
  const anchorGap = 4;

  if (!anchorRect) {
    const left = clamp(
      Math.round((viewport.width - width) / 2),
      EDGE_MARGIN,
      Math.max(EDGE_MARGIN, viewport.width - width - EDGE_MARGIN),
    );
    const top = clamp(72, EDGE_MARGIN, Math.max(EDGE_MARGIN, viewport.height - estimatedHeight - EDGE_MARGIN));
    return {
      left,
      top,
      width,
      maxHeight: Math.round(Math.max(120, Math.min(340, viewport.height - top - EDGE_MARGIN))),
    };
  }

  const left = clamp(
    Math.round(anchorRect.x),
    EDGE_MARGIN,
    Math.max(EDGE_MARGIN, viewport.width - width - EDGE_MARGIN),
  );
  const belowTop = Math.round(anchorRect.y + anchorRect.height + anchorGap);
  const spaceBelow = viewport.height - belowTop - EDGE_MARGIN;
  const spaceAbove = Math.round(anchorRect.y - anchorGap - EDGE_MARGIN);

  if (spaceBelow >= estimatedHeight || spaceBelow >= spaceAbove) {
    const top = clamp(belowTop, EDGE_MARGIN, Math.max(EDGE_MARGIN, viewport.height - 96));
    return {
      left,
      top,
      width,
      maxHeight: Math.round(Math.max(120, Math.min(340, viewport.height - top - EDGE_MARGIN))),
    };
  }

  const bottom = Math.max(EDGE_MARGIN, Math.round(viewport.height - anchorRect.y + anchorGap));
  return {
    left,
    bottom,
    width,
    maxHeight: Math.round(Math.max(120, Math.min(340, viewport.height - bottom - EDGE_MARGIN))),
  };
}

function computePasswordSavePromptStyle(
  pane: PaneSnapshot | null,
  workspaceRect: Rect | undefined,
  viewport: ViewportSize,
): CSSProperties {
  const width = Math.min(336, Math.max(256, viewport.width - EDGE_MARGIN * 2));
  const inset = 12;
  const hostRect = pane ? (pane.contentRect ?? pane.rect) : workspaceRect;

  if (hostRect) {
    const preferredLeft = Math.round(hostRect.x + hostRect.width - width - inset);
    const left = clamp(
      preferredLeft,
      EDGE_MARGIN,
      Math.max(EDGE_MARGIN, viewport.width - width - EDGE_MARGIN),
    );
    const top = clamp(
      Math.round(hostRect.y + inset),
      EDGE_MARGIN,
      Math.max(EDGE_MARGIN, viewport.height - 220),
    );
    return { left, top, width };
  }

  return {
    left: Math.max(EDGE_MARGIN, Math.round(viewport.width - width - inset)),
    top: Math.max(EDGE_MARGIN, 48),
    width,
  };
}

type PasswordAutofillRow =
  | { kind: 'credential'; key: string; option: PasswordAutofillOption }
  | { kind: 'generate'; key: string }
  | { kind: 'manage'; key: string };

interface TopPasswordAutofillPopoverProps {
  data: PasswordAutofillPopoverData;
  anchorRect?: Rect;
  viewport: ViewportSize;
  bridge: TildeShellBridge;
  keyboardDisabled: boolean;
  onClose: () => void;
}

function TopPasswordAutofillPopover({
  data,
  anchorRect,
  viewport,
  bridge,
  keyboardDisabled,
  onClose,
}: TopPasswordAutofillPopoverProps) {
  const rows = useMemo<PasswordAutofillRow[]>(() => {
    const list: PasswordAutofillRow[] = data.options.map((option) => ({
      kind: 'credential',
      key: `cred-${option.id}`,
      option,
    }));
    if (data.canGeneratePassword) {
      list.push({ kind: 'generate', key: 'generate-strong-password' });
    }
    list.push({ kind: 'manage', key: 'manage-passwords' });
    return list;
  }, [data.options, data.canGeneratePassword]);

  const [selectedIndex, setSelectedIndex] = useState(0);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const activatedByPointerRef = useRef<string | null>(null);

  useEffect(() => {
    setSelectedIndex(0);
  }, [data.paneId, data.origin, data.fieldKind, data.options.length, data.canGeneratePassword]);

  useEffect(() => {
    if (rows.length === 0) {
      return;
    }
    setSelectedIndex((prev) => clamp(prev, 0, rows.length - 1));
  }, [rows.length]);

  useEffect(() => {
    if (selectedIndex >= 0 && selectedIndex < rows.length) {
      itemRefs.current[selectedIndex]?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [selectedIndex, rows.length]);

  const activateRow = useCallback(
    (row: PasswordAutofillRow): void => {
      if (row.kind === 'credential') {
        void bridge.selectPasswordAutofill?.(data.paneId, row.option.id)?.catch((error) => {
          console.error('[tilde] selectPasswordAutofill failed', error);
        });
      } else if (row.kind === 'generate') {
        void bridge.fillGeneratedPassword?.(data.paneId)?.catch((error) => {
          console.error('[tilde] fillGeneratedPassword failed', error);
        });
      } else {
        invoke(bridge.openSettings?.('passwords'));
      }
      onClose();
    },
    [bridge, data.paneId, onClose],
  );

  useEffect(() => {
    if (keyboardDisabled) {
      return undefined;
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'ArrowDown') {
        if (rows.length === 0) return;
        event.preventDefault();
        event.stopPropagation();
        setSelectedIndex((prev) => (prev < 0 ? 0 : (prev + 1) % rows.length));
      } else if (event.key === 'ArrowUp') {
        if (rows.length === 0) return;
        event.preventDefault();
        event.stopPropagation();
        setSelectedIndex((prev) => (prev <= 0 ? rows.length - 1 : prev - 1));
      } else if (event.key === 'Enter') {
        const active = rows[clamp(selectedIndex, 0, Math.max(0, rows.length - 1))];
        if (active) {
          event.preventDefault();
          event.stopPropagation();
          activateRow(active);
        }
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [keyboardDisabled, rows, selectedIndex, activateRow, onClose]);

  const style = useMemo(
    () =>
      computePasswordAutofillStyle(
        anchorRect,
        viewport,
        data.options.length + (data.canGeneratePassword ? 1 : 0),
      ),
    [anchorRect, viewport, data.options.length, data.canGeneratePassword],
  );

  const primaryRows = rows.filter((row) => row.kind !== 'manage');
  const manageRowIndex = rows.length - 1;
  const manageRow = rows[manageRowIndex];

  return (
    <PopoverSurface
      className="tilde-top-popover-pw-autofill"
      style={style}
      role="listbox"
      aria-label="Password autofill suggestions"
      data-no-drag
      onPointerDown={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      <div className="tilde-pw-autofill__list">
        {primaryRows.length === 0 ? (
          <div className="tilde-pw-autofill__empty">
            No saved passwords for {data.hostname}
          </div>
        ) : (
          primaryRows.map((row, index) => {
            const isSelected = index === selectedIndex;
            const isGenerate = row.kind === 'generate';
            const primaryLabel = isGenerate
              ? 'Suggest Strong Password'
              : row.option.username || row.option.displayName || 'Saved login';
            const secondaryLabel = isGenerate
              ? 'Generate and fill strong password'
              : row.option.hostname;
            return (
              <button
                key={row.key}
                ref={(node) => {
                  itemRefs.current[index] = node;
                }}
                type="button"
                role="option"
                aria-selected={isSelected}
                className={`tilde-pw-autofill__item${isSelected ? ' is-selected' : ''}${
                  isGenerate ? ' tilde-pw-autofill__item--generate' : ''
                }`}
                onMouseEnter={() => setSelectedIndex(index)}
                onPointerDown={(event) => {
                  if (event.button !== 0) return;
                  event.preventDefault();
                  event.stopPropagation();
                  activatedByPointerRef.current = row.key;
                  activateRow(row);
                }}
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  if (activatedByPointerRef.current === row.key) {
                    activatedByPointerRef.current = null;
                    return;
                  }
                  activateRow(row);
                }}
              >
                <span className="tilde-pw-autofill__icon" aria-hidden="true">
                  {isGenerate ? <SparklesIcon size={15} /> : <KeyRoundIcon size={15} />}
                </span>
                <span className="tilde-pw-autofill__text">
                  <span className="tilde-pw-autofill__primary">{primaryLabel}</span>
                  <span className="tilde-pw-autofill__secondary">{secondaryLabel}</span>
                </span>
              </button>
            );
          })
        )}
      </div>

      {manageRow ? (
        <div className="tilde-pw-autofill__footer">
          <button
            ref={(node) => {
              itemRefs.current[manageRowIndex] = node;
            }}
            type="button"
            role="option"
            aria-selected={selectedIndex === manageRowIndex}
            className={`tilde-pw-autofill__manage${
              selectedIndex === manageRowIndex ? ' is-selected' : ''
            }`}
            onMouseEnter={() => setSelectedIndex(manageRowIndex)}
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              event.preventDefault();
              event.stopPropagation();
              activatedByPointerRef.current = manageRow.key;
              activateRow(manageRow);
            }}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              if (activatedByPointerRef.current === manageRow.key) {
                activatedByPointerRef.current = null;
                return;
              }
              activateRow(manageRow);
            }}
          >
            <SettingsIcon size={14} />
            <span>Manage Passwords…</span>
          </button>
        </div>
      ) : null}
    </PopoverSurface>
  );
}

interface TopPasswordSavePromptProps {
  prompt: PasswordSavePromptSnapshot;
  pane: PaneSnapshot | null;
  workspaceRect?: Rect;
  viewport: ViewportSize;
  bridge: TildeShellBridge;
  keyboardDisabled: boolean;
}

function TopPasswordSavePrompt({
  prompt,
  pane,
  workspaceRect,
  viewport,
  bridge,
  keyboardDisabled,
}: TopPasswordSavePromptProps) {
  const titleId = useId();
  const usernameInputId = useId();
  const [usernameDraft, setUsernameDraft] = useState(prompt.username);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);

  useEffect(() => {
    setUsernameDraft(prompt.username);
    setSubmitting(false);
    submittingRef.current = false;
  }, [prompt.promptId, prompt.username]);

  const handleRespond = useCallback(
    async (decision: PasswordSavePromptDecision): Promise<void> => {
      if (submittingRef.current) {
        return;
      }
      submittingRef.current = true;
      setSubmitting(true);
      try {
        const options =
          decision === 'save' || decision === 'update'
            ? { username: usernameDraft.trim() }
            : undefined;
        await bridge.respondPasswordSavePrompt?.(prompt.promptId, decision, options);
      } catch (error) {
        console.error('[tilde] respondPasswordSavePrompt failed', error);
        submittingRef.current = false;
        setSubmitting(false);
      }
    },
    [bridge, prompt.promptId, usernameDraft],
  );

  useEffect(() => {
    if (keyboardDisabled) {
      return undefined;
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !submittingRef.current) {
        event.preventDefault();
        event.stopPropagation();
        void handleRespond('dismiss');
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [keyboardDisabled, handleRespond]);

  const style = useMemo(
    () => computePasswordSavePromptStyle(pane, workspaceRect, viewport),
    [pane, workspaceRect, viewport],
  );

  const isUpdate = prompt.mode === 'update';
  const maskedBullets = '•'.repeat(clamp(Math.round(prompt.passwordLength || 8), 6, 20));

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    void handleRespond(isUpdate ? 'update' : 'save');
  };

  return (
    <PopoverSurface
      className="tilde-pw-save-prompt"
      style={style}
      role="dialog"
      aria-labelledby={titleId}
      data-no-drag
      onPointerDown={(event) => event.stopPropagation()}
    >
      <div className="tilde-pw-save-prompt__header">
        <span className="tilde-pw-save-prompt__icon" aria-hidden="true">
          <KeyRoundIcon size={16} />
        </span>
        <div className="tilde-pw-save-prompt__heading">
          <h2 id={titleId} className="tilde-pw-save-prompt__title">
            {isUpdate ? 'Update Password?' : 'Save Password?'}
          </h2>
          <p className="tilde-pw-save-prompt__host" title={prompt.hostname}>
            {prompt.hostname}
          </p>
        </div>
        <IconButton
          label="Not Now"
          title="Not Now (Esc)"
          disabled={submitting}
          onClick={() => void handleRespond('dismiss')}
        >
          <XIcon size={14} />
        </IconButton>
      </div>

      <form className="tilde-pw-save-prompt__form" onSubmit={handleSubmit}>
        <div className="tilde-pw-save-prompt__field">
          <label className="tilde-pw-save-prompt__label" htmlFor={usernameInputId}>
            Username
          </label>
          <TextField
            id={usernameInputId}
            type="text"
            value={usernameDraft}
            placeholder="Username or email"
            autoComplete="off"
            disabled={submitting}
            onValueChange={setUsernameDraft}
          />
        </div>

        <div className="tilde-pw-save-prompt__field">
          <span className="tilde-pw-save-prompt__label">Password</span>
          <div
            className="tilde-pw-save-prompt__masked"
            aria-label={`Password with ${prompt.passwordLength} characters`}
          >
            {maskedBullets}
          </div>
        </div>

        <div className="tilde-pw-save-prompt__actions">
          <Button
            variant="quiet"
            size="sm"
            disabled={submitting}
            onClick={() => void handleRespond('never')}
          >
            Never for This Site
          </Button>
          <div className="tilde-pw-save-prompt__primary-actions">
            <Button
              variant="secondary"
              size="sm"
              disabled={submitting}
              onClick={() => void handleRespond('dismiss')}
            >
              Not Now
            </Button>
            <Button
              type="submit"
              variant="default"
              size="sm"
              disabled={submitting}
            >
              {isUpdate ? 'Update' : 'Save'}
            </Button>
          </div>
        </div>
      </form>
    </PopoverSurface>
  );
}

interface TopTranslationPopoverProps {
  pane: PaneSnapshot;
  workspace: WorkspaceSnapshot;
  topPopover: TopPopoverState;
  viewport: ViewportSize;
  bridge: TildeShellBridge;
  onClose: () => void;
}

function TopTranslationPopover({
  pane,
  workspace,
  topPopover,
  viewport,
  bridge,
  onClose,
}: TopTranslationPopoverProps) {
  const [languages, setLanguages] = useState<TranslationLanguageOption[] | null>(null);
  const [fetchedState, setFetchedState] = useState<{
    paneId: string;
    state: PaneTranslationState;
  } | null>(null);
  const [pendingState, setPendingState] = useState<{
    paneId: string;
    state: PaneTranslationState;
  } | null>(null);
  const [draftTarget, setDraftTarget] = useState<string | null>(null);
  const [draftMode, setDraftMode] = useState<TranslationDisplayMode | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let alive = true;
    bridge
      .listTranslationLanguages?.()
      .then((items) => {
        if (alive && Array.isArray(items) && items.length > 0) {
          setLanguages(items);
        }
      })
      .catch((error) => {
        if (alive) {
          console.error('[tilde] listTranslationLanguages failed', error);
        }
      });
    return () => {
      alive = false;
    };
  }, [bridge]);

  useEffect(() => {
    let alive = true;
    setPendingState(null);
    setDraftTarget(null);
    setDraftMode(null);
    bridge
      .getPaneTranslationState?.(pane.id)
      .then((next) => {
        if (alive && next) {
          setFetchedState({ paneId: pane.id, state: next });
        }
      })
      .catch((error) => {
        if (alive) {
          console.error('[tilde] getPaneTranslationState failed', error);
        }
      });
    return () => {
      alive = false;
    };
  }, [bridge, pane.id]);

  useEffect(() => {
    setPendingState(null);
  }, [pane.id, pane.translation]);

  const translation: PaneTranslationState | null =
    (pendingState?.paneId === pane.id ? pendingState.state : null) ??
    pane.translation ??
    (fetchedState?.paneId === pane.id ? fetchedState.state : null);

  const resolvedDefaultTarget = normalizePreferredLanguageTag(
    translation?.targetLanguage || workspace.settings?.translationPreferredLanguage,
    DEFAULT_TRANSLATION_LANGUAGE,
  );
  const resolvedDefaultMode: TranslationDisplayMode =
    translation?.mode ?? workspace.settings?.translationDefaultMode ?? 'replace';

  useEffect(() => {
    setDraftTarget(null);
  }, [pane.id, resolvedDefaultTarget]);

  useEffect(() => {
    setDraftMode(null);
  }, [pane.id, resolvedDefaultMode]);

  const targetLanguage = draftTarget ?? resolvedDefaultTarget;
  const displayMode = draftMode ?? resolvedDefaultMode;

  const languageOptions = useMemo(
    () =>
      mergeTranslationLanguages(languages, [
        targetLanguage,
        workspace.settings?.translationPreferredLanguage,
      ]),
    [languages, targetLanguage, workspace.settings?.translationPreferredLanguage],
  );

  const targetSelectOptions = useMemo(
    () =>
      languageOptions.map((option) => ({
        value: option.code,
        label: formatLanguageOptionLabel(option),
      })),
    [languageOptions],
  );

  const selectedTargetOption = useMemo(
    () =>
      languageOptions.find((option) => option.code.toLowerCase() === targetLanguage.toLowerCase()) ??
      null,
    [languageOptions, targetLanguage],
  );

  const detectedCode = translation?.sourceLanguage || translation?.detectedLanguage || null;
  const sourceLabel = detectedCode
    ? formatLanguageName(detectedCode, languageOptions)
    : 'Auto-detect';
  const targetLabel = formatLanguageName(targetLanguage, languageOptions);

  const siteHost = useMemo(() => {
    const parsed = safeParseUrl(pane.url);
    if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
      return '';
    }
    return parsed.hostname.toLowerCase().replace(/\.$/, '');
  }, [pane.url]);

  const siteNeverTranslate = Boolean(
    translation?.siteNeverTranslate ||
      (siteHost && (workspace.settings?.translationNeverTranslateSites ?? []).includes(siteHost)),
  );
  const languageNeverTranslate = Boolean(
    translation?.languageNeverTranslate ||
      (detectedCode &&
        (workspace.settings?.translationNeverTranslateLanguages ?? []).some((tag) =>
          areSameTranslationLanguage(tag, detectedCode),
        )),
  );

  const status = translation?.status ?? 'idle';
  const isActive = isTranslationActiveState(status);
  const isBusy = isTranslationBusyState(status);
  const isTranslated = status === 'translated';
  const isDownloadingPack = status === 'downloading-pack';
  const isTranslating = status === 'translating';
  const isDetecting = status === 'detecting';
  const isError = status === 'error';

  const translatedBlocks = translation?.translatedBlockCount ?? 0;
  const totalBlocks = translation?.totalBlockCount ?? 0;
  const hasDeterminateProgress = isTranslating && totalBlocks > 0;
  const progressPct = hasDeterminateProgress
    ? clamp(Math.round((translatedBlocks / totalBlocks) * 100), 0, 100)
    : null;

  const showStatusStrip = isDownloadingPack || isTranslating || isDetecting || isError;
  const estimatedHeight = 252 + (showStatusStrip ? 48 : 0);

  const style = useMemo(
    () => computeAnchoredMenuStyle(topPopover.anchorRect, viewport, 304, estimatedHeight, 'right'),
    [topPopover.anchorRect, viewport, estimatedHeight],
  );

  const handleTranslate = async (): Promise<void> => {
    if (busyAction || !bridge.translatePane) {
      return;
    }
    setBusyAction('translate');
    try {
      const next = await bridge.translatePane(pane.id, {
        sourceLanguage: detectedCode,
        targetLanguage,
        mode: displayMode,
      });
      if (mountedRef.current && next) {
        setPendingState({ paneId: pane.id, state: next });
      }
    } catch (error) {
      console.error('[tilde] translatePane failed', error);
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  };

  const handleRevert = async (): Promise<void> => {
    if (busyAction || !bridge.revertPaneTranslation) {
      return;
    }
    setBusyAction('revert');
    try {
      const next = await bridge.revertPaneTranslation(pane.id);
      if (mountedRef.current && next) {
        setPendingState({ paneId: pane.id, state: next });
      }
    } catch (error) {
      console.error('[tilde] revertPaneTranslation failed', error);
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  };

  const handleTargetLanguageChange = async (nextTarget: string): Promise<void> => {
    setDraftTarget(nextTarget);
    if (!bridge.setPaneTranslationTargetLanguage) {
      return;
    }
    try {
      const next = await bridge.setPaneTranslationTargetLanguage(pane.id, nextTarget);
      if (mountedRef.current && next) {
        setPendingState({ paneId: pane.id, state: next });
      }
    } catch (error) {
      console.error('[tilde] setPaneTranslationTargetLanguage failed', error);
    }
  };

  const handleDisplayModeChange = async (nextMode: TranslationDisplayMode): Promise<void> => {
    setDraftMode(nextMode);
    if (!bridge.setPaneTranslationMode) {
      return;
    }
    try {
      const next = await bridge.setPaneTranslationMode(pane.id, nextMode);
      if (mountedRef.current && next) {
        setPendingState({ paneId: pane.id, state: next });
      }
    } catch (error) {
      console.error('[tilde] setPaneTranslationMode failed', error);
    }
  };

  const handleToggleNeverSite = async (): Promise<void> => {
    if (!siteHost || busyAction || !bridge.setNeverTranslateSite) {
      return;
    }
    const nextValue = !siteNeverTranslate;
    setBusyAction('never-site');
    try {
      await bridge.setNeverTranslateSite(siteHost, nextValue, pane.id);
      if (mountedRef.current && nextValue) {
        onClose();
      }
    } catch (error) {
      console.error('[tilde] setNeverTranslateSite failed', error);
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  };

  const handleToggleNeverLanguage = async (): Promise<void> => {
    if (!detectedCode || busyAction || !bridge.setNeverTranslateLanguage) {
      return;
    }
    const nextValue = !languageNeverTranslate;
    setBusyAction('never-lang');
    try {
      await bridge.setNeverTranslateLanguage(detectedCode, nextValue, pane.id);
      if (mountedRef.current && nextValue) {
        onClose();
      }
    } catch (error) {
      console.error('[tilde] setNeverTranslateLanguage failed', error);
    } finally {
      if (mountedRef.current) {
        setBusyAction(null);
      }
    }
  };

  return (
    <PopoverSurface
      className="tilde-top-popover-translation"
      style={style}
      role="dialog"
      aria-label="Page Translation"
      data-no-drag
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      <div className="tilde-tr-header">
        <div className="tilde-tr-title-group">
          <LanguagesIcon
            size={15}
            className={`tilde-tr-header__icon${isActive ? ' is-active' : ''}`}
          />
          <span className="tilde-tr-title">{isTranslated ? 'Translated' : 'Translate'}</span>
        </div>
        <IconButton label="Close Translation" title="Close (Esc)" onClick={onClose}>
          <XIcon size={14} />
        </IconButton>
      </div>

      <div className="tilde-tr-body">
        <div className="tilde-tr-languages">
          <span className="tilde-tr-source" title={sourceLabel}>
            {sourceLabel}
          </span>
          <ArrowRightIcon size={13} className="tilde-tr-arrow" />
          <Select
            aria-label="Target language"
            wrapperClassName="tilde-tr-target-wrap"
            className="tilde-tr-target-select"
            value={targetLanguage}
            options={targetSelectOptions}
            disabled={isBusy}
            onValueChange={(value) => void handleTargetLanguageChange(value)}
          />
        </div>

        <div className="tilde-tr-mode">
          <SegmentedControl<TranslationDisplayMode>
            aria-label="Translation display mode"
            className="tilde-tr-segmented"
            value={displayMode}
            onValueChange={(value) => void handleDisplayModeChange(value)}
            options={[
              { value: 'replace', label: 'Replace' },
              { value: 'bilingual', label: 'Bilingual' },
            ]}
          />
          <p className="tilde-tr-hint">
            {displayMode === 'replace'
              ? 'Hold ⌥ to peek original'
              : 'Shows translation alongside original text'}
          </p>
        </div>

        {isDownloadingPack || isTranslating || isDetecting ? (
          <div className="tilde-tr-status" role="status" aria-live="polite">
            <div className="tilde-tr-status__row">
              <span className="tilde-tr-spinner" aria-hidden="true" />
              <span className="tilde-tr-status__text">
                {isDownloadingPack
                  ? `Downloading ${targetLabel} language pack…`
                  : isDetecting
                    ? 'Detecting page language…'
                    : hasDeterminateProgress
                      ? `Translating ${translatedBlocks} of ${totalBlocks} blocks…`
                      : `Translating to ${targetLabel}…`}
              </span>
              {progressPct !== null ? (
                <span className="tilde-tr-status__pct">{progressPct}%</span>
              ) : null}
            </div>
            <div
              className={`tilde-tr-progress${progressPct === null ? ' is-indeterminate' : ''}`}
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={progressPct !== null ? progressPct : undefined}
            >
              <div
                className="tilde-tr-progress__fill"
                style={progressPct !== null ? { width: `${progressPct}%` } : undefined}
              />
            </div>
          </div>
        ) : null}

        {isError ? (
          <div className="tilde-tr-error" role="alert">
            <AlertTriangleIcon size={14} className="tilde-tr-error__icon" />
            <span className="tilde-tr-error__text">
              {translation?.error?.trim() || 'Could not translate this page.'}
            </span>
          </div>
        ) : null}

        {!showStatusStrip && selectedTargetOption?.installed === false && !isTranslated ? (
          <p className="tilde-tr-pack-note">
            Downloads on-device {targetLabel} pack on first use
          </p>
        ) : null}

        <div className="tilde-tr-actions">
          {isTranslated || isBusy ? (
            <Button
              variant="secondary"
              className="tilde-tr-primary-btn"
              disabled={busyAction === 'revert' || !bridge.revertPaneTranslation}
              onClick={() => void handleRevert()}
            >
              Show Original
            </Button>
          ) : (
            <Button
              variant="default"
              className="tilde-tr-primary-btn"
              disabled={busyAction === 'translate' || !bridge.translatePane}
              onClick={() => void handleTranslate()}
            >
              {isError ? 'Try Again' : 'Translate'}
            </Button>
          )}
        </div>
      </div>

      {siteHost || detectedCode ? (
        <div className="tilde-tr-footer">
          {siteHost ? (
            <button
              type="button"
              className="tilde-tr-footer-btn"
              disabled={busyAction !== null || !bridge.setNeverTranslateSite}
              onClick={() => void handleToggleNeverSite()}
            >
              <span>
                {siteNeverTranslate
                  ? 'Allow translating this site'
                  : 'Never translate this site'}
              </span>
              {siteNeverTranslate ? (
                <CheckIcon size={13} className="tilde-tr-footer-check" />
              ) : null}
            </button>
          ) : null}
          {detectedCode ? (
            <button
              type="button"
              className="tilde-tr-footer-btn"
              disabled={busyAction !== null || !bridge.setNeverTranslateLanguage}
              onClick={() => void handleToggleNeverLanguage()}
            >
              <span>
                {languageNeverTranslate
                  ? `Allow translating ${sourceLabel}`
                  : `Never translate ${sourceLabel}`}
              </span>
              {languageNeverTranslate ? (
                <CheckIcon size={13} className="tilde-tr-footer-check" />
              ) : null}
            </button>
          ) : null}
        </div>
      ) : null}
    </PopoverSurface>
  );
}

/**
 * Unified top-layer transparent overlay host (`index.html#top-popover`)
 * rendered strictly above all tiled and floating native `WebContentsView`s.
 *
 * Mounts modal anchored popovers (Downloads, URL Autocomplete, Site Info &
 * Permissions) together with always-on-top HUD surfaces (Permission Prompt
 * pill, HTTP Basic Auth modal, Link Hover URL pill, and ephemeral Toast Stack).
 */
export function TopPopoverHost({
  bridge: providedBridge,
  standalone = true,
}: TopPopoverHostProps = {}) {
  const bridge = useMemo(() => providedBridge ?? getShellBridge(), [providedBridge]);
  const [state, setState] = useState<WorkspaceSnapshot | null>(null);
  const [viewport, setViewport] = useState<ViewportSize>(() => ({
    width: typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1200,
    height: typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 800,
  }));
  const [fetchedSiteInfo, setFetchedSiteInfo] = useState<{
    paneId: string;
    info: BridgeSiteInfoSnapshot;
  } | null>(null);

  useLayoutEffect(() => {
    tagDocumentRuntime();
    if (standalone) {
      document.documentElement.dataset.surface = 'top-popover';
    }
  }, [standalone]);

  useEffect(() => {
    let alive = true;
    bridge
      .getState()
      .then((next) => {
        if (alive) {
          setState(next);
        }
      })
      .catch(() => undefined);

    const unsubscribe = bridge.onStateChange((next) => {
      if (alive) {
        setState(next);
      }
    });

    const handleResize = (): void => {
      setViewport({
        width: window.innerWidth > 0 ? window.innerWidth : 1200,
        height: window.innerHeight > 0 ? window.innerHeight : 800,
      });
    };
    window.addEventListener('resize', handleResize);
    return () => {
      alive = false;
      unsubscribe();
      window.removeEventListener('resize', handleResize);
    };
  }, [bridge]);

  // Read live viewport dimensions synchronously so freshly-mounted `#top-popover`
  // views (which preload detached at 0x0) never position menus offscreen before
  // a `resize` event fires.
  const effectiveViewport: ViewportSize = {
    width:
      typeof window !== 'undefined' && window.innerWidth > 0
        ? window.innerWidth
        : viewport.width > 0
          ? viewport.width
          : 1200,
    height:
      typeof window !== 'undefined' && window.innerHeight > 0
        ? window.innerHeight
        : viewport.height > 0
          ? viewport.height
          : 800,
  };

  const topPopover = state?.topPopover;
  const popoverKind = topPopover?.kind ?? 'none';
  const hasModalPopover =
    popoverKind === 'downloads' ||
    popoverKind === 'url-autocomplete' ||
    popoverKind === 'site-info' ||
    popoverKind === 'tab-context-menu' ||
    popoverKind === 'pane-devtools-menu' ||
    popoverKind === 'pane-overflow-menu' ||
    popoverKind === 'tabbar-overflow-menu' ||
    popoverKind === 'profile-switcher' ||
    popoverKind === 'password-autofill' ||
    popoverKind === 'translation';

  const contextMenuTab =
    popoverKind === 'tab-context-menu' && topPopover?.tabId
      ? (state?.tabs.find((candidate) => candidate.id === topPopover.tabId) ?? null)
      : null;

  const devToolsPane =
    popoverKind === 'pane-devtools-menu'
      ? findPaneById(state, topPopover?.paneId || state?.activePaneId)
      : null;

  const overflowPane =
    popoverKind === 'pane-overflow-menu'
      ? findPaneById(state, topPopover?.paneId || state?.activePaneId)
      : null;

  const translationPane =
    popoverKind === 'translation'
      ? findPaneById(
          state,
          topPopover?.translationTargetPaneId || topPopover?.paneId || state?.activePaneId,
        )
      : null;

  const siteInfoPaneId =
    popoverKind === 'site-info' ? (topPopover?.paneId || state?.activePaneId || '') : '';
  const siteInfoPane = findPaneById(state, siteInfoPaneId);
  const siteInfoPaneUrl = siteInfoPane?.url ?? '';

  const refreshSiteInfo = useCallback(
    async (paneId: string): Promise<void> => {
      if (!paneId || !bridge.getSiteInfo) {
        return;
      }
      try {
        const info = await bridge.getSiteInfo(paneId);
        if (info) {
          setFetchedSiteInfo({ paneId, info });
        }
      } catch (error) {
        console.error('[tilde] failed to fetch site info', error);
      }
    },
    [bridge],
  );

  useEffect(() => {
    if (popoverKind !== 'site-info' || !siteInfoPaneId) {
      setFetchedSiteInfo(null);
      return;
    }
    let alive = true;
    if (!bridge.getSiteInfo) {
      return;
    }
    bridge
      .getSiteInfo(siteInfoPaneId)
      .then((info) => {
        if (alive && info) {
          setFetchedSiteInfo({ paneId: siteInfoPaneId, info });
        }
      })
      .catch((error) => {
        if (alive) {
          console.error('[tilde] failed to fetch site info', error);
        }
      });
    return () => {
      alive = false;
    };
  }, [popoverKind, siteInfoPaneId, siteInfoPaneUrl, bridge]);

  const handleCloseTopPopover = useCallback((): void => {
    invoke(bridge.closeTopPopover?.());
  }, [bridge]);

  // Global Escape dismissal for Downloads and anchored top-layer menus
  // (URL autocomplete and Site Info handle their own Escape; HTTP auth modal takes priority).
  useEffect(() => {
    const handlesGlobalEsc =
      popoverKind === 'downloads' ||
      popoverKind === 'tab-context-menu' ||
      popoverKind === 'pane-devtools-menu' ||
      popoverKind === 'pane-overflow-menu' ||
      popoverKind === 'tabbar-overflow-menu' ||
      popoverKind === 'profile-switcher' ||
      popoverKind === 'translation';
    if (
      !handlesGlobalEsc ||
      state?.pendingHttpAuth ||
      state?.pendingExtensionInstall ||
      state?.pendingWebAuthnAccountPrompt ||
      state?.pendingWebAuthnHybridPrompt
    ) {
      return undefined;
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        handleCloseTopPopover();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [
    popoverKind,
    state?.pendingHttpAuth,
    state?.pendingExtensionInstall,
    state?.pendingWebAuthnAccountPrompt,
    state?.pendingWebAuthnHybridPrompt,
    handleCloseTopPopover,
  ]);

  const resolvedSiteInfo: UiSiteInfoSnapshot | null = useMemo(() => {
    if (popoverKind !== 'site-info') {
      return null;
    }
    if (fetchedSiteInfo && fetchedSiteInfo.paneId === siteInfoPaneId) {
      return mapBridgeSiteInfoToUi(fetchedSiteInfo.info);
    }
    if (topPopover?.siteInfo) {
      return mapBridgeSiteInfoToUi(topPopover.siteInfo);
    }
    return synthesizeFallbackSiteInfo(siteInfoPane);
  }, [popoverKind, fetchedSiteInfo, siteInfoPaneId, topPopover?.siteInfo, siteInfoPane]);

  const handleSitePermissionChange = useCallback(
    async (
      origin: string,
      permission: SitePermissionType,
      decision: UiPermissionDecision,
    ): Promise<void> => {
      const bridgeKind = mapUiPermissionToBridge(permission);
      const bridgeDecision = mapUiDecisionToBridge(decision);
      await bridge.setSitePermission?.(origin, bridgeKind, bridgeDecision);
      if (siteInfoPaneId) {
        await refreshSiteInfo(siteInfoPaneId);
      }
    },
    [bridge, siteInfoPaneId, refreshSiteInfo],
  );

  const handleOpenSitePermissionsSettings = useCallback((): void => {
    invoke(bridge.openSettings?.('permissions'));
    handleCloseTopPopover();
  }, [bridge, handleCloseTopPopover]);

  const handleClearSiteDataAndReload = useCallback(
    async (origin: string): Promise<void> => {
      const result = await bridge.clearSiteData?.(origin, siteInfoPaneId || undefined);
      if (result && !result.ok) {
        throw new Error(result.error || 'Could not clear site data');
      }
      if (siteInfoPaneId) {
        await refreshSiteInfo(siteInfoPaneId);
      }
    },
    [bridge, siteInfoPaneId, refreshSiteInfo],
  );

  const uiPermissionPrompt = useMemo(
    () => (state?.pendingPermission ? mapPermissionPrompt(state.pendingPermission) : null),
    [state?.pendingPermission],
  );

  const permissionPane = findPaneById(state, state?.pendingPermission?.paneId);
  const permissionPillStyle = useMemo(
    () => computePermissionPillStyle(permissionPane, state?.workspaceRect, viewport),
    [permissionPane, state?.workspaceRect, viewport],
  );

  const handlePermissionAllow = useCallback(
    (requestId: string): void => {
      invoke(bridge.respondPermissionPrompt?.(requestId, 'allow', true));
    },
    [bridge],
  );

  const handlePermissionAllowOnce = useCallback(
    (requestId: string): void => {
      invoke(bridge.respondPermissionPrompt?.(requestId, 'allow', false));
    },
    [bridge],
  );

  const handlePermissionBlock = useCallback(
    (requestId: string): void => {
      invoke(bridge.respondPermissionPrompt?.(requestId, 'deny', true));
    },
    [bridge],
  );

  const handlePermissionDismiss = useCallback(
    (requestId: string): void => {
      invoke(bridge.respondPermissionPrompt?.(requestId, 'deny', false));
    },
    [bridge],
  );

  const uiHttpAuthPrompt = useMemo(
    () => (state?.pendingHttpAuth ? mapHttpAuthPrompt(state.pendingHttpAuth) : null),
    [state?.pendingHttpAuth],
  );

  const handleHttpAuthSubmit = useCallback(
    ({ username, password }: HttpAuthCredentials): void => {
      const promptId = state?.pendingHttpAuth?.id;
      if (!promptId) {
        return;
      }
      invoke(bridge.respondHttpAuth?.(promptId, username, password, false));
    },
    [bridge, state?.pendingHttpAuth?.id],
  );

  const handleHttpAuthCancel = useCallback((): void => {
    const promptId = state?.pendingHttpAuth?.id;
    if (!promptId) {
      return;
    }
    invoke(bridge.respondHttpAuth?.(promptId, '', '', true));
  }, [bridge, state?.pendingHttpAuth?.id]);

  const handleConfirmWebStoreInstall = useCallback(
    (requestId: string): void => {
      void bridge.confirmWebStoreInstall?.(requestId)?.catch((error) => {
        console.error('[tilde] confirmWebStoreInstall failed', error);
      });
    },
    [bridge],
  );

  const handleCancelWebStoreInstall = useCallback(
    (requestId: string): void => {
      void bridge.cancelWebStoreInstall?.(requestId)?.catch((error) => {
        console.error('[tilde] cancelWebStoreInstall failed', error);
      });
    },
    [bridge],
  );

  const handleRespondWebAuthnAccount = useCallback(
    async (requestId: string, credentialId: string | null): Promise<void> => {
      await bridge.respondWebAuthnAccount?.(requestId, credentialId);
    },
    [bridge],
  );

  const handleChooseWebAuthnMethod = useCallback(
    async (requestId: string, method: WebAuthnMethodChoice): Promise<void> => {
      await bridge.chooseWebAuthnMethod?.(requestId, method);
    },
    [bridge],
  );

  const handleCancelWebAuthnHybrid = useCallback(
    async (requestId: string): Promise<void> => {
      await bridge.cancelWebAuthnHybrid?.(requestId);
    },
    [bridge],
  );

  const handleRetryWebAuthnHybrid = useCallback(
    async (requestId: string): Promise<void> => {
      await bridge.retryWebAuthnHybrid?.(requestId);
    },
    [bridge],
  );

  const toastItems: ToastItem[] = useMemo(
    () =>
      (state?.toasts ?? []).map((toast) => ({
        id: toast.id,
        message: toast.message,
        tone: mapToastTone(toast.tone),
        createdAt: toast.createdAt,
      })),
    [state?.toasts],
  );

  const handleDismissToast = useCallback(
    (toastId: string): void => {
      invoke(bridge.dismissToast?.(toastId));
    },
    [bridge],
  );

  const hoverPillStyle = useMemo<CSSProperties | undefined>(() => {
    const workspaceLeft = state?.workspaceRect?.x ?? 0;
    if (workspaceLeft <= 0) {
      return undefined;
    }
    return {
      left: Math.max(10, Math.round(workspaceLeft + 10)),
    };
  }, [state?.workspaceRect?.x]);

  return (
    <div className="tilde-top-popover-host" data-popover-kind={popoverKind}>
      {hasModalPopover ? (
        <div
          className="tilde-top-popover-backdrop"
          aria-hidden="true"
          onPointerDown={(event) => {
            if (event.target !== event.currentTarget) {
              return;
            }
            // SiteInfoPopover already closes on outside capture pointerdown.
            if (popoverKind !== 'site-info') {
              handleCloseTopPopover();
            }
          }}
        />
      ) : null}

      {popoverKind === 'downloads' && topPopover ? (
        <TopDownloadsPopover
          downloads={state?.downloads ?? []}
          topPopover={topPopover}
          workspaceRect={state?.workspaceRect}
          viewport={effectiveViewport}
          bridge={bridge}
          onClose={handleCloseTopPopover}
        />
      ) : null}

      {popoverKind === 'url-autocomplete' && topPopover && state ? (
        <TopUrlAutocompletePopover
          workspace={state}
          topPopover={topPopover}
          viewport={effectiveViewport}
          bridge={bridge}
          keyboardDisabled={
            Boolean(
              state.pendingHttpAuth ||
                state.pendingExtensionInstall ||
                state.pendingWebAuthnAccountPrompt ||
                state.pendingWebAuthnHybridPrompt,
            ) || !standalone
          }
          onClose={handleCloseTopPopover}
        />
      ) : null}

      {popoverKind === 'site-info' ? (
        <SiteInfoPopover
          open
          usePortal={false}
          siteInfo={resolvedSiteInfo}
          anchorRect={topPopover?.anchorRect ?? null}
          onClose={handleCloseTopPopover}
          onPermissionChange={handleSitePermissionChange}
          onOpenSitePermissionsSettings={handleOpenSitePermissionsSettings}
          onClearSiteDataAndReload={handleClearSiteDataAndReload}
        />
      ) : null}

      {popoverKind === 'tab-context-menu' && topPopover && contextMenuTab ? (
        <TopTabContextMenu
          tab={contextMenuTab}
          topPopover={topPopover}
          viewport={effectiveViewport}
          bridge={bridge}
          onClose={handleCloseTopPopover}
        />
      ) : null}

      {popoverKind === 'pane-devtools-menu' && topPopover && devToolsPane ? (
        <TopPaneDevToolsMenu
          pane={devToolsPane}
          topPopover={topPopover}
          viewport={effectiveViewport}
          bridge={bridge}
          onClose={handleCloseTopPopover}
        />
      ) : null}

      {popoverKind === 'pane-overflow-menu' && topPopover && overflowPane && state ? (
        <TopPaneOverflowMenu
          pane={overflowPane}
          workspace={state}
          topPopover={topPopover}
          viewport={effectiveViewport}
          bridge={bridge}
          onClose={handleCloseTopPopover}
        />
      ) : null}

      {popoverKind === 'tabbar-overflow-menu' && topPopover && state ? (
        <TopTabBarOverflowMenu
          workspace={state}
          topPopover={topPopover}
          viewport={effectiveViewport}
          bridge={bridge}
          onClose={handleCloseTopPopover}
        />
      ) : null}

      {popoverKind === 'profile-switcher' && topPopover && state ? (
        <TopProfileSwitcherMenu
          workspace={state}
          topPopover={topPopover}
          viewport={effectiveViewport}
          bridge={bridge}
          onClose={handleCloseTopPopover}
        />
      ) : null}

      {popoverKind === 'translation' && topPopover && translationPane && state ? (
        <TopTranslationPopover
          pane={translationPane}
          workspace={state}
          topPopover={topPopover}
          viewport={effectiveViewport}
          bridge={bridge}
          onClose={handleCloseTopPopover}
        />
      ) : null}

      {popoverKind === 'password-autofill' && topPopover?.passwordAutofill ? (
        <TopPasswordAutofillPopover
          data={topPopover.passwordAutofill}
          anchorRect={topPopover.anchorRect}
          viewport={effectiveViewport}
          bridge={bridge}
          keyboardDisabled={Boolean(
            state?.pendingHttpAuth ||
              state?.pendingExtensionInstall ||
              state?.pendingWebAuthnAccountPrompt ||
              state?.pendingWebAuthnHybridPrompt,
          )}
          onClose={handleCloseTopPopover}
        />
      ) : null}

      {state?.pendingPasswordSavePrompt ? (
        <TopPasswordSavePrompt
          prompt={state.pendingPasswordSavePrompt}
          pane={findPaneById(state, state.pendingPasswordSavePrompt.paneId)}
          workspaceRect={state.workspaceRect}
          viewport={effectiveViewport}
          bridge={bridge}
          keyboardDisabled={Boolean(
            state.pendingHttpAuth ||
              state.pendingExtensionInstall ||
              state.pendingWebAuthnAccountPrompt ||
              state.pendingWebAuthnHybridPrompt,
          )}
        />
      ) : null}

      <PermissionPromptPill
        prompt={uiPermissionPrompt}
        style={permissionPillStyle}
        onAllow={handlePermissionAllow}
        onAllowOnce={handlePermissionAllowOnce}
        onBlock={handlePermissionBlock}
        onDismiss={handlePermissionDismiss}
      />

      <HttpAuthPrompt
        prompt={uiHttpAuthPrompt}
        onSubmit={handleHttpAuthSubmit}
        onCancel={handleHttpAuthCancel}
      />

      {state?.pendingExtensionInstall ? (
        <TopExtensionInstallSheet
          prompt={state.pendingExtensionInstall}
          activeProfileName={state.activeProfile?.name}
          onConfirm={handleConfirmWebStoreInstall}
          onCancel={handleCancelWebStoreInstall}
        />
      ) : null}

      {state?.pendingWebAuthnAccountPrompt ? (
        <TopWebAuthnAccountSheet
          prompt={state.pendingWebAuthnAccountPrompt}
          onRespond={handleRespondWebAuthnAccount}
        />
      ) : null}

      {state?.pendingWebAuthnHybridPrompt ? (
        <TopWebAuthnHybridSheet
          prompt={state.pendingWebAuthnHybridPrompt}
          onChooseMethod={handleChooseWebAuthnMethod}
          onCancel={handleCancelWebAuthnHybrid}
          onRetry={handleRetryWebAuthnHybrid}
        />
      ) : null}

      <LinkHoverPill url={state?.hoveredLinkUrl ?? null} style={hoverPillStyle} />

      <ToastStack toasts={toastItems} onDismiss={handleDismissToast} />
    </div>
  );
}

/** Alias matching the `*HostApp` convention used by standalone `#...` entries in `main.tsx`. */
export const TopPopoverHostApp = TopPopoverHost;
