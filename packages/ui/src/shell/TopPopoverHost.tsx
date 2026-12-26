import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type {
  DevToolsMode,
  DownloadItemSnapshot,
  HttpAuthPromptSnapshot as BridgeHttpAuthPromptSnapshot,
  PaneSnapshot,
  PendingPermissionPrompt,
  PermissionDecision as BridgePermissionDecision,
  Rect,
  SearchEnginePreset,
  SiteInfoSnapshot as BridgeSiteInfoSnapshot,
  SitePermissionKind,
  SiteSecurityState as BridgeSiteSecurityState,
  TabSummary,
  TildeShellBridge,
  ToastSnapshot,
  TopPopoverState,
  UrlSuggestion,
  WorkspaceSnapshot,
} from '../bridge-types';
import { getShellBridge, invoke, tagDocumentRuntime } from '../bridge';
import { fuzzyMatch, splitHighlightSegments } from '../command/fuzzy';
import { Favicon } from '../shared/Favicon';
import { clamp, compactDomain, formatBytes, safeHostname, safeParseUrl } from '../shared/format';
import {
  ArrowUpRightIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  Columns2Icon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FolderIcon,
  GlobeIcon,
  HistoryIcon,
  PauseIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  StarIcon,
  Trash2Icon,
  Volume2Icon,
  VolumeXIcon,
  XIcon,
} from '../shared/icons';
import { HttpAuthPrompt } from './HttpAuthPrompt';
import type {
  HttpAuthCredentials,
  HttpAuthPromptSnapshot as UiHttpAuthPromptSnapshot,
} from './HttpAuthPrompt';
import { LinkHoverPill } from './LinkHoverPill';
import { LiquidGlassLensFilter, trackGlassPointer, useLiquidGlassLens } from './LiquidGlass';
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
import { buildLocalUrlSuggestions } from './UrlAutocompletePopover';
import './tabbar-milestone.css';
import './top-popover-host.css';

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
    case 'error':
      return 'warning';
    default:
      return 'info';
  }
}

function formatSearchEngineLabel(preset?: SearchEnginePreset): string {
  switch (preset) {
    case 'google':
      return 'Google Search';
    case 'kagi':
      return 'Kagi Search';
    case 'brave':
      return 'Brave Search';
    case 'perplexity':
      return 'Perplexity Search';
    case 'custom':
      return 'Web Search';
    case 'duckduckgo':
    default:
      return 'DuckDuckGo Search';
  }
}

function describeDownload(item: DownloadItemSnapshot): string {
  if (item.state === 'in_progress') {
    const received = formatBytes(item.receivedBytes);
    const total = item.totalBytes > 0 ? ` / ${formatBytes(item.totalBytes)}` : '';
    const speed =
      item.speedBytesPerSec && item.speedBytesPerSec > 0
        ? ` · ${formatBytes(item.speedBytesPerSec)}/s`
        : '';
    return `${received}${total}${speed}`;
  }
  if (item.state === 'paused') {
    const total = item.totalBytes > 0 ? ` / ${formatBytes(item.totalBytes)}` : '';
    return `Paused · ${formatBytes(item.receivedBytes)}${total}`;
  }
  if (item.state === 'completed') {
    const size = item.totalBytes > 0 ? item.totalBytes : item.receivedBytes;
    return size > 0 ? `Completed · ${formatBytes(size)}` : 'Completed';
  }
  if (item.state === 'cancelled') {
    return 'Cancelled';
  }
  return 'Interrupted';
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
    const left = clamp(anchorRect.x, EDGE_MARGIN, viewport.width - width - EDGE_MARGIN);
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
  const left = clamp(preferredLeft, EDGE_MARGIN, viewport.width - width - EDGE_MARGIN);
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

function computeAutocompleteStyle(
  anchorRect: Rect | undefined,
  workspaceRect: Rect | undefined,
  viewport: ViewportSize,
): CSSProperties {
  const anchorGap = 4;
  const desiredWidth = anchorRect ? Math.max(anchorRect.width, 320) : 460;
  const width = Math.min(desiredWidth, Math.min(680, Math.max(240, viewport.width - EDGE_MARGIN * 2)));

  if (!anchorRect) {
    const left = Math.max(EDGE_MARGIN, Math.round((viewport.width - width) / 2));
    const top = Math.max(48, Math.round((workspaceRect?.y ?? 40) + 12));
    return {
      left,
      top,
      width: Math.round(width),
      maxHeight: Math.round(Math.max(140, Math.min(360, viewport.height - top - EDGE_MARGIN))),
    };
  }

  const left = clamp(anchorRect.x, EDGE_MARGIN, viewport.width - width - EDGE_MARGIN);
  const belowTop = anchorRect.y + anchorRect.height + anchorGap;
  const spaceBelow = viewport.height - belowTop - EDGE_MARGIN;
  const spaceAbove = anchorRect.y - anchorGap - EDGE_MARGIN;

  if (spaceBelow >= 140 || spaceBelow >= spaceAbove) {
    const top = Math.max(EDGE_MARGIN, belowTop);
    return {
      left: Math.round(left),
      top: Math.round(top),
      width: Math.round(width),
      maxHeight: Math.round(Math.max(120, Math.min(360, viewport.height - top - EDGE_MARGIN))),
    };
  }

  const bottom = Math.max(EDGE_MARGIN, viewport.height - anchorRect.y + anchorGap);
  return {
    left: Math.round(left),
    bottom: Math.round(bottom),
    width: Math.round(width),
    maxHeight: Math.round(Math.max(120, Math.min(360, viewport.height - bottom - EDGE_MARGIN))),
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
  const match = fuzzyMatch(trimmed, text);
  if (!match || match.indices.length === 0) {
    return <>{text}</>;
  }
  const segments = splitHighlightSegments(text, match.indices);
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
  const [lensRef, lens] = useLiquidGlassLens();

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
    <div
      ref={lensRef}
      className={`downloads-popover tilde-top-popover-downloads${lens ? ' has-lens' : ''}`}
      style={{
        ...positionStyle,
        ...(lens ? ({ '--lens': `url(#${lens.filterId})` } as CSSProperties) : undefined),
      }}
      role="dialog"
      aria-label="Downloads"
      data-no-drag
      onPointerMove={trackGlassPointer}
      onPointerDown={(event) => event.stopPropagation()}
    >
      {lens ? <LiquidGlassLensFilter lens={lens} /> : null}
      <div className="downloads-popover__header">
        <div className="downloads-popover__title-group">
          <span className="downloads-popover__title">Downloads</span>
          <span className="downloads-popover__subtitle">
            {activeCount > 0
              ? `${activeCount} downloading`
              : downloads.length > 0
                ? `${downloads.length} recent`
                : 'No downloads'}
          </span>
        </div>
        <div className="tilde-top-popover-downloads__header-actions">
          <button
            type="button"
            className="downloads-popover__clear"
            disabled={!hasClearable}
            title="Clear completed downloads"
            onClick={() => invoke(bridge.clearCompletedDownloads?.())}
          >
            Clear Completed
          </button>
          <button
            type="button"
            className="tilde-top-popover-downloads__close"
            title="Close downloads (Esc)"
            aria-label="Close downloads"
            onClick={onClose}
          >
            <XIcon size={12} />
          </button>
        </div>
      </div>

      {downloads.length === 0 ? (
        <div className="tilde-top-popover-downloads__empty">
          <DownloadIcon size={16} />
          <span>No active or recent downloads</span>
        </div>
      ) : (
        <div className="downloads-popover__list">
          {downloads.map((item) => {
            const pct =
              item.totalBytes > 0
                ? Math.max(0, Math.min(100, (item.receivedBytes / item.totalBytes) * 100))
                : 0;
            const showBar = item.state === 'in_progress' || item.state === 'paused';
            return (
              <div key={item.id} className={`download-row download-row--${item.state}`}>
                <div className="download-row__main">
                  <div className="download-row__top">
                    <span className="download-row__name" title={item.filename}>
                      {item.filename}
                    </span>
                    <div className="download-row__actions">
                      {item.state === 'in_progress' ? (
                        <>
                          <button
                            type="button"
                            className="download-row__btn"
                            title="Pause download"
                            aria-label={`Pause ${item.filename}`}
                            onClick={() => invoke(bridge.pauseDownload?.(item.id))}
                          >
                            <PauseIcon size={12} />
                          </button>
                          <button
                            type="button"
                            className="download-row__btn download-row__btn--danger"
                            title="Cancel download"
                            aria-label={`Cancel ${item.filename}`}
                            onClick={() => invoke(bridge.cancelDownload?.(item.id))}
                          >
                            <XIcon size={12} />
                          </button>
                        </>
                      ) : null}

                      {item.state === 'paused' ? (
                        <>
                          <button
                            type="button"
                            className="download-row__btn"
                            title="Resume download"
                            aria-label={`Resume ${item.filename}`}
                            onClick={() => invoke(bridge.resumeDownload?.(item.id))}
                          >
                            <PlayIcon size={12} />
                          </button>
                          <button
                            type="button"
                            className="download-row__btn download-row__btn--danger"
                            title="Cancel download"
                            aria-label={`Cancel ${item.filename}`}
                            onClick={() => invoke(bridge.cancelDownload?.(item.id))}
                          >
                            <XIcon size={12} />
                          </button>
                        </>
                      ) : null}

                      {item.state === 'completed' ? (
                        <>
                          <button
                            type="button"
                            className="download-row__btn"
                            title="Open file"
                            aria-label={`Open ${item.filename}`}
                            onClick={() => invoke(bridge.openDownload?.(item.id))}
                          >
                            <ArrowUpRightIcon size={13} />
                          </button>
                          <button
                            type="button"
                            className="download-row__btn"
                            title="Reveal in Finder"
                            aria-label={`Reveal ${item.filename} in Finder`}
                            onClick={() => invoke(bridge.revealDownload?.(item.id))}
                          >
                            <FolderIcon size={13} />
                          </button>
                        </>
                      ) : null}

                      {item.state === 'cancelled' || item.state === 'interrupted' ? (
                        <>
                          {item.canResume ? (
                            <button
                              type="button"
                              className="download-row__btn"
                              title="Resume download"
                              aria-label={`Resume ${item.filename}`}
                              onClick={() => invoke(bridge.resumeDownload?.(item.id))}
                            >
                              <PlayIcon size={12} />
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="download-row__btn"
                            title="Remove from list"
                            aria-label={`Remove ${item.filename}`}
                            onClick={() => invoke(bridge.removeDownload?.(item.id))}
                          >
                            <XIcon size={12} />
                          </button>
                        </>
                      ) : null}
                    </div>
                  </div>

                  <div className="download-row__meta">
                    {item.state === 'completed' ? (
                      <CheckIcon size={11} className="download-row__check" />
                    ) : null}
                    <span>{describeDownload(item)}</span>
                  </div>

                  {showBar ? (
                    <div
                      className={`download-row__progress${item.totalBytes <= 0 ? ' is-indeterminate' : ''}`}
                      role="progressbar"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={item.totalBytes > 0 ? Math.round(pct) : undefined}
                    >
                      <div
                        className="download-row__progress-fill"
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
    </div>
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
  const hasSyncedSuggestions = Array.isArray(topPopover.suggestions);
  const hasSyncedSelection = typeof topPopover.selectedIndex === 'number';

  const localSuggestions = useMemo(
    () => buildLocalUrlSuggestions(query, currentUrl, paneId, workspace),
    [query, currentUrl, paneId, workspace],
  );
  const [remoteSuggestions, setRemoteSuggestions] = useState<UrlSuggestion[] | null>(null);
  const requestSeqRef = useRef(0);
  const [selectedIndex, setSelectedIndex] = useState<number>(() =>
    hasSyncedSelection ? topPopover.selectedIndex! : -1,
  );
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const activatedByPointerRef = useRef<string | null>(null);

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

  const suggestions = hasSyncedSuggestions
    ? topPopover.suggestions!
    : remoteSuggestions && remoteSuggestions.length > 0
      ? remoteSuggestions
      : localSuggestions;

  useEffect(() => {
    if (typeof topPopover.selectedIndex === 'number') {
      setSelectedIndex(topPopover.selectedIndex);
    }
  }, [topPopover.selectedIndex]);

  useEffect(() => {
    if (!hasSyncedSelection) {
      setSelectedIndex(-1);
    }
  }, [hasSyncedSelection, query, paneId]);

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
      setSelectedIndex(index);
      if (bridge.openTopPopover && topPopover.selectedIndex !== index) {
        invoke(
          bridge.openTopPopover({
            ...topPopover,
            selectedIndex: index,
          }),
        );
      }
    },
    [bridge, topPopover],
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

  const boxStyle = useMemo(
    () => computeAutocompleteStyle(topPopover.anchorRect, workspace.workspaceRect, viewport),
    [topPopover.anchorRect, workspace.workspaceRect, viewport],
  );

  if (suggestions.length === 0) {
    return null;
  }

  const highlightQuery = query.trim() === currentUrl.trim() ? '' : query;
  const searchEngineLabel = formatSearchEngineLabel(workspace.settings?.searchEngine);

  return (
    <div
      className="url-ac tilde-top-popover-ac"
      style={boxStyle}
      role="listbox"
      aria-label="URL suggestions"
      data-no-drag
      onPointerDown={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      <div className="url-ac__list">
        {suggestions.map((item, index) => {
          const isSelected = index === selectedIndex;
          const displayUrl =
            item.kind === 'search'
              ? searchEngineLabel
              : compactDomain(item.url) || item.url;
          const showDisplayUrl =
            Boolean(displayUrl) &&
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
                  <HighlightedText text={item.title} query={highlightQuery} />
                </span>
                {showDisplayUrl ? (
                  <span className="url-ac__url">
                    <HighlightedText text={displayUrl} query={highlightQuery} />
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
              ) : item.kind === 'bookmark' ? (
                <span className="url-ac__meta url-ac__meta--bookmark" aria-label="Bookmark">
                  <StarIcon size={12} filled />
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
    </div>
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
  const left = clamp(preferredLeft, EDGE_MARGIN, viewport.width - width - EDGE_MARGIN);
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
  const [lensRef, lens] = useLiquidGlassLens();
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
        184,
        estimatedHeight,
        'left',
      ),
    [topPopover.anchorRect, viewport, estimatedHeight],
  );

  return (
    <div
      ref={lensRef}
      className={`tab-context-menu tilde-top-popover-menu${lens ? ' has-lens' : ''}`}
      style={{
        ...style,
        ...(lens ? ({ '--lens': `url(#${lens.filterId})` } as CSSProperties) : undefined),
      }}
      role="menu"
      aria-label={`${title} tab menu`}
      data-no-drag
      onPointerMove={trackGlassPointer}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.preventDefault()}
    >
      {lens ? <LiquidGlassLensFilter lens={lens} /> : null}
      <button
        type="button"
        role="menuitem"
        className="tab-context-menu__item"
        onClick={() => {
          if (bridge.requestTabRename) {
            invoke(bridge.requestTabRename(tab.id));
          } else {
            onClose();
          }
        }}
      >
        <PencilIcon size={12} />
        <span>Rename Tab…</span>
      </button>
      {tab.hasCustomTitle ? (
        <button
          type="button"
          role="menuitem"
          className="tab-context-menu__item"
          onClick={() => {
            invoke(bridge.renameTab?.(tab.id, ''));
            onClose();
          }}
        >
          <RefreshCwIcon size={12} />
          <span>Reset Tab Name</span>
        </button>
      ) : null}
      <div className="tab-context-menu__divider" role="separator" />
      <button
        type="button"
        role="menuitem"
        className="tab-context-menu__item"
        onClick={() => {
          invoke(bridge.setTabPinned?.(tab.id, !isPinned));
          onClose();
        }}
      >
        {isPinned ? <PinOffIcon size={12} /> : <PinIcon size={12} />}
        <span>{isPinned ? 'Unpin Tab' : 'Pin Tab'}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className="tab-context-menu__item"
        onClick={() => {
          invoke(bridge.duplicateTab?.(tab.id));
          onClose();
        }}
      >
        <CopyIcon size={12} />
        <span>Duplicate Tab</span>
      </button>
      {showAudio ? (
        <button
          type="button"
          role="menuitem"
          className="tab-context-menu__item"
          onClick={() => {
            invoke(bridge.toggleTabMute?.(tab.id));
            onClose();
          }}
        >
          {tab.isMuted ? <Volume2Icon size={12} /> : <VolumeXIcon size={12} />}
          <span>{tab.isMuted ? 'Unmute Tab' : 'Mute Tab'}</span>
        </button>
      ) : null}
      <div className="tab-context-menu__divider" role="separator" />
      <button
        type="button"
        role="menuitem"
        className="tab-context-menu__item tab-context-menu__item--danger"
        onClick={() => {
          invoke(bridge.closeTab(tab.id));
          onClose();
        }}
      >
        <XIcon size={12} />
        <span>Close Tab</span>
      </button>
    </div>
  );
}

interface TopTabGroupMenuProps {
  workspace: WorkspaceSnapshot;
  topPopover: TopPopoverState;
  viewport: ViewportSize;
  bridge: TildeShellBridge;
  onClose: () => void;
}

function TopTabGroupMenu({
  workspace,
  topPopover,
  viewport,
  bridge,
  onClose,
}: TopTabGroupMenuProps) {
  const [lensRef, lens] = useLiquidGlassLens();
  const rawGroupId = topPopover.groupId?.trim() ?? '';
  const normalized = rawGroupId.toLowerCase();
  const matchedGroup = (workspace.tabGroups ?? []).find(
    (group) =>
      group.id === rawGroupId ||
      group.name === rawGroupId ||
      group.name.toLowerCase() === normalized,
  );
  const fallbackTabGroup = !matchedGroup
    ? workspace.tabs.find((tab) => tab.group.trim().toLowerCase() === normalized)?.group.trim()
    : undefined;
  const groupName = matchedGroup?.name ?? fallbackTabGroup ?? rawGroupId;
  const collapsed = Boolean(matchedGroup?.collapsed);

  const style = useMemo(
    () => computeAnchoredMenuStyle(topPopover.anchorRect, viewport, 176, 132, 'left'),
    [topPopover.anchorRect, viewport],
  );

  if (!groupName) {
    return null;
  }

  return (
    <div
      ref={lensRef}
      className={`side-group__menu tilde-top-popover-menu${lens ? ' has-lens' : ''}`}
      style={{
        ...style,
        ...(lens ? ({ '--lens': `url(#${lens.filterId})` } as CSSProperties) : undefined),
      }}
      role="menu"
      aria-label={`${groupName} group menu`}
      data-no-drag
      onPointerMove={trackGlassPointer}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.preventDefault()}
    >
      {lens ? <LiquidGlassLensFilter lens={lens} /> : null}
      <button
        type="button"
        role="menuitem"
        className="side-group__menu-item"
        onClick={() => {
          if (bridge.requestGroupRename) {
            invoke(bridge.requestGroupRename(groupName));
          } else {
            onClose();
          }
        }}
      >
        <PencilIcon size={12} />
        <span>Rename Group…</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className="side-group__menu-item"
        onClick={() => {
          invoke(bridge.createTab({ group: groupName }));
          onClose();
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
          invoke(bridge.toggleTabGroupCollapsed?.(groupName, !collapsed));
          onClose();
        }}
      >
        {collapsed ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
        <span>{collapsed ? 'Expand group' : 'Collapse group'}</span>
      </button>
      <div className="tab-context-menu__divider" role="separator" />
      <button
        type="button"
        role="menuitem"
        className="side-group__menu-item side-group__menu-item--danger"
        onClick={() => {
          invoke(bridge.deleteTabGroup?.(groupName));
          onClose();
        }}
      >
        <Trash2Icon size={12} />
        <span>Delete Group</span>
      </button>
    </div>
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
  const [lensRef, lens] = useLiquidGlassLens();
  const estimatedHeight = pane.devToolsOpen ? 124 : 88;

  const style = useMemo(
    () =>
      computeAnchoredMenuStyle(
        topPopover.anchorRect,
        viewport,
        248,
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

  return (
    <div
      ref={lensRef}
      className={`devtools-popover tilde-top-popover-menu${lens ? ' has-lens' : ''}`}
      style={{
        ...style,
        ...(lens ? ({ '--lens': `url(#${lens.filterId})` } as CSSProperties) : undefined),
      }}
      role="menu"
      aria-label="DevTools options"
      data-no-drag
      onPointerMove={trackGlassPointer}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.preventDefault()}
    >
      {lens ? <LiquidGlassLensFilter lens={lens} /> : null}
      <div className="devtools-popover__list">
        <button
          type="button"
          role="menuitem"
          className={`devtools-popover__item${pane.devToolsOpen && pane.devToolsMode === 'companion-split' ? ' is-active' : ''}`}
          onClick={() => launchDevTools('companion-split')}
        >
          <Columns2Icon size={13} className="devtools-popover__icon" />
          <span className="devtools-popover__label">Inspect in Companion Split</span>
          {pane.devToolsOpen && pane.devToolsMode === 'companion-split' ? (
            <CheckIcon size={12} className="devtools-popover__check" />
          ) : null}
          <kbd className="devtools-popover__kbd">⌥⌘I</kbd>
        </button>
        <button
          type="button"
          role="menuitem"
          className={`devtools-popover__item${pane.devToolsOpen && pane.devToolsMode === 'detached' ? ' is-active' : ''}`}
          onClick={() => launchDevTools('detached')}
        >
          <ExternalLinkIcon size={13} className="devtools-popover__icon" />
          <span className="devtools-popover__label">Detached DevTools</span>
          {pane.devToolsOpen && pane.devToolsMode === 'detached' ? (
            <CheckIcon size={12} className="devtools-popover__check" />
          ) : null}
        </button>
        {pane.devToolsOpen ? (
          <>
            <div className="devtools-popover__divider" role="separator" />
            <button
              type="button"
              role="menuitem"
              className="devtools-popover__item devtools-popover__item--danger"
              onClick={() => {
                invoke(bridge.closeDevTools?.(pane.id));
                onClose();
              }}
            >
              <XIcon size={13} className="devtools-popover__icon" />
              <span className="devtools-popover__label">Close DevTools</span>
            </button>
          </>
        ) : null}
      </div>
    </div>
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
    width: typeof window !== 'undefined' ? window.innerWidth : 1200,
    height: typeof window !== 'undefined' ? window.innerHeight : 800,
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
        width: window.innerWidth || 1200,
        height: window.innerHeight || 800,
      });
    };
    window.addEventListener('resize', handleResize);
    return () => {
      alive = false;
      unsubscribe();
      window.removeEventListener('resize', handleResize);
    };
  }, [bridge]);

  const topPopover = state?.topPopover;
  const popoverKind = topPopover?.kind ?? 'none';
  const hasModalPopover =
    popoverKind === 'downloads' ||
    popoverKind === 'url-autocomplete' ||
    popoverKind === 'site-info' ||
    popoverKind === 'tab-context-menu' ||
    popoverKind === 'tab-group-menu' ||
    popoverKind === 'pane-devtools-menu';

  const contextMenuTab =
    popoverKind === 'tab-context-menu' && topPopover?.tabId
      ? (state?.tabs.find((candidate) => candidate.id === topPopover.tabId) ?? null)
      : null;

  const devToolsPane =
    popoverKind === 'pane-devtools-menu'
      ? findPaneById(state, topPopover?.paneId || state?.activePaneId)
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
      popoverKind === 'tab-group-menu' ||
      popoverKind === 'pane-devtools-menu';
    if (!handlesGlobalEsc || state?.pendingHttpAuth) {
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
  }, [popoverKind, state?.pendingHttpAuth, handleCloseTopPopover]);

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
          viewport={viewport}
          bridge={bridge}
          onClose={handleCloseTopPopover}
        />
      ) : null}

      {popoverKind === 'url-autocomplete' && topPopover && state ? (
        <TopUrlAutocompletePopover
          workspace={state}
          topPopover={topPopover}
          viewport={viewport}
          bridge={bridge}
          keyboardDisabled={Boolean(state.pendingHttpAuth) || !standalone}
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
          viewport={viewport}
          bridge={bridge}
          onClose={handleCloseTopPopover}
        />
      ) : null}

      {popoverKind === 'tab-group-menu' && topPopover && state ? (
        <TopTabGroupMenu
          workspace={state}
          topPopover={topPopover}
          viewport={viewport}
          bridge={bridge}
          onClose={handleCloseTopPopover}
        />
      ) : null}

      {popoverKind === 'pane-devtools-menu' && topPopover && devToolsPane ? (
        <TopPaneDevToolsMenu
          pane={devToolsPane}
          topPopover={topPopover}
          viewport={viewport}
          bridge={bridge}
          onClose={handleCloseTopPopover}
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

      <LinkHoverPill url={state?.hoveredLinkUrl ?? null} style={hoverPillStyle} />

      <ToastStack toasts={toastItems} onDismiss={handleDismissToast} />
    </div>
  );
}

/** Alias matching the `*HostApp` convention used by standalone `#...` entries in `main.tsx`. */
export const TopPopoverHostApp = TopPopoverHost;
