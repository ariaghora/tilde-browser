import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  CheckIcon,
  ChevronRightIcon,
  GlobeIcon,
  LockIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
  XIcon,
} from '../shared/icons';
import { LiquidGlassLensFilter, trackGlassPointer, useLiquidGlassLens } from './LiquidGlass';
import './site-info.css';

export type SiteSecurityState =
  | 'secure'
  | 'insecure'
  | 'local'
  | 'certificate-warning';

export type SitePermissionType =
  | 'camera'
  | 'microphone'
  | 'notifications'
  | 'location'
  | 'clipboard'
  | 'media';

export type PermissionDecision = 'allow' | 'block' | 'ask';

export interface SiteCertificateInfo {
  issuer?: string;
  subject?: string;
  validFrom?: string;
  validTo?: string;
  protocol?: string;
}

export interface SiteInfoAnchorRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SiteInfoSnapshot {
  origin: string;
  hostname: string;
  url?: string;
  securityState: SiteSecurityState;
  securityDetail?: string;
  certificate?: SiteCertificateInfo | null;
  issuer?: string;
  expiresAt?: string;
  cookieCount: number;
  permissions: Partial<Record<SitePermissionType, PermissionDecision>>;
}

export interface SiteInfoPopoverProps {
  open: boolean;
  siteInfo: SiteInfoSnapshot | null;
  anchorRect?: SiteInfoAnchorRect | null;
  /** Render into `document.body` via a portal. Defaults to `true`. */
  usePortal?: boolean;
  onClose: () => void;
  onPermissionChange?: (
    origin: string,
    permission: SitePermissionType,
    decision: PermissionDecision,
  ) => void | Promise<void>;
  onOpenSitePermissionsSettings?: (origin: string) => void;
  onClearSiteDataAndReload?: (origin: string) => void | Promise<void>;
  className?: string;
}

interface PermissionMeta {
  type: SitePermissionType;
  label: string;
  icon: ReactNode;
}

function SvgGlyph({ children, size = 14 }: { children: ReactNode; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.65}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

function UnlockAlertGlyph() {
  return (
    <SvgGlyph size={13}>
      <rect width="18" height="11" x="3" y="11" rx="2" ry="2" />
      <path d="M7 11V7a5 5 0 0 1 9.9-1" />
    </SvgGlyph>
  );
}

function ShieldAlertGlyph() {
  return (
    <SvgGlyph size={13}>
      <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
      <path d="M12 8v4" />
      <path d="M12 16h.01" />
    </SvgGlyph>
  );
}

function CookieGlyph() {
  return (
    <SvgGlyph size={12}>
      <path d="M12 2a10 10 0 1 0 10 10 4 4 0 0 1-5-5 4 4 0 0 1-5-5" />
      <path d="M8.5 8.5v.01" />
      <path d="M16 15.5v.01" />
      <path d="M12 12v.01" />
      <path d="M11 17v.01" />
      <path d="M7 14v.01" />
    </SvgGlyph>
  );
}

export function renderSitePermissionIcon(permission: SitePermissionType, size = 14): ReactNode {
  switch (permission) {
    case 'camera':
      return (
        <SvgGlyph size={size}>
          <path d="m16 13 5.223 3.482a.5.5 0 0 0 .777-.416V7.87a.5.5 0 0 0-.752-.432L16 10.5" />
          <rect x="2" y="6" width="14" height="12" rx="2" />
        </SvgGlyph>
      );
    case 'microphone':
      return (
        <SvgGlyph size={size}>
          <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
          <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
          <line x1="12" x2="12" y1="19" y2="22" />
        </SvgGlyph>
      );
    case 'notifications':
      return (
        <SvgGlyph size={size}>
          <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
          <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
        </SvgGlyph>
      );
    case 'location':
      return (
        <SvgGlyph size={size}>
          <path d="M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0" />
          <circle cx="12" cy="10" r="3" />
        </SvgGlyph>
      );
    case 'clipboard':
      return (
        <SvgGlyph size={size}>
          <rect width="8" height="4" x="8" y="2" rx="1" ry="1" />
          <path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
        </SvgGlyph>
      );
    case 'media':
      return (
        <SvgGlyph size={size}>
          <circle cx="12" cy="12" r="10" />
          <polygon points="10 8 16 12 10 16 10 8" />
        </SvgGlyph>
      );
  }
}

const PERMISSION_ITEMS: readonly PermissionMeta[] = [
  { type: 'camera', label: 'Camera', icon: renderSitePermissionIcon('camera') },
  { type: 'microphone', label: 'Microphone', icon: renderSitePermissionIcon('microphone') },
  { type: 'notifications', label: 'Notifications', icon: renderSitePermissionIcon('notifications') },
  { type: 'location', label: 'Location', icon: renderSitePermissionIcon('location') },
  { type: 'clipboard', label: 'Clipboard', icon: renderSitePermissionIcon('clipboard') },
  { type: 'media', label: 'Media', icon: renderSitePermissionIcon('media') },
];

const DECISION_OPTIONS: readonly { value: PermissionDecision; label: string }[] = [
  { value: 'allow', label: 'Allow' },
  { value: 'ask', label: 'Ask' },
  { value: 'block', label: 'Block' },
];

function getSecurityBadgeCopy(state: SiteSecurityState): { label: string; icon: ReactNode } {
  switch (state) {
    case 'secure':
      return {
        label: 'Connection is secure',
        icon: <LockIcon size={13} strokeWidth={1.75} />,
      };
    case 'insecure':
      return {
        label: 'Not secure',
        icon: <UnlockAlertGlyph />,
      };
    case 'local':
      return {
        label: 'Local page',
        icon: <GlobeIcon size={13} strokeWidth={1.75} />,
      };
    case 'certificate-warning':
      return {
        label: 'Certificate warning',
        icon: <ShieldAlertGlyph />,
      };
  }
}

function formatExpiryLabel(raw?: string): string | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    return trimmed;
  }
  try {
    return new Intl.DateTimeFormat(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    }).format(new Date(parsed));
  } catch {
    return trimmed;
  }
}

function formatCookieCount(count: number): string {
  const safeCount = Math.max(0, Math.floor(Number.isFinite(count) ? count : 0));
  return `${safeCount} ${safeCount === 1 ? 'cookie' : 'cookies'}`;
}

function resolveDisplayHostname(siteInfo: SiteInfoSnapshot): string {
  if (siteInfo.hostname.trim()) {
    return siteInfo.hostname.trim();
  }
  try {
    return new URL(siteInfo.origin).host || siteInfo.origin;
  } catch {
    return siteInfo.origin;
  }
}

function computeClampedPopoverStyle(
  anchorRect: SiteInfoAnchorRect | null | undefined,
  measuredHeight: number,
  viewportWidth: number,
  viewportHeight: number,
): CSSProperties {
  const edgeMargin = 10;
  const anchorGap = 8;
  const width = Math.min(344, Math.max(240, viewportWidth - edgeMargin * 2));
  const maxHeight = Math.max(220, viewportHeight - edgeMargin * 2);
  const estimatedHeight = Math.min(measuredHeight > 0 ? measuredHeight : 430, maxHeight);

  if (!anchorRect) {
    const left = Math.max(edgeMargin, Math.min(16, viewportWidth - width - edgeMargin));
    const top = Math.max(edgeMargin, Math.min(44, viewportHeight - estimatedHeight - edgeMargin));
    return {
      left: Math.round(left),
      top: Math.round(top),
      width: Math.round(width),
      maxHeight: Math.round(maxHeight),
    };
  }

  const preferredLeft = anchorRect.x;
  const left = Math.max(
    edgeMargin,
    Math.min(preferredLeft, viewportWidth - width - edgeMargin),
  );

  const belowTop = anchorRect.y + anchorRect.height + anchorGap;
  const spaceBelow = viewportHeight - belowTop - edgeMargin;
  const spaceAbove = anchorRect.y - anchorGap - edgeMargin;

  let top = belowTop;
  if (spaceBelow < estimatedHeight && spaceAbove > spaceBelow) {
    top = anchorRect.y - anchorGap - estimatedHeight;
  }
  top = Math.max(edgeMargin, Math.min(top, viewportHeight - estimatedHeight - edgeMargin));

  return {
    left: Math.round(left),
    top: Math.round(top),
    width: Math.round(width),
    maxHeight: Math.round(maxHeight),
  };
}

type ClearFeedbackState = 'idle' | 'loading' | 'done' | 'error';

export function SiteInfoPopover({
  open,
  siteInfo,
  anchorRect,
  usePortal = true,
  onClose,
  onPermissionChange,
  onOpenSitePermissionsSettings,
  onClearSiteDataAndReload,
  className,
}: SiteInfoPopoverProps) {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [lensRef, lens] = useLiquidGlassLens();
  const [positionStyle, setPositionStyle] = useState<CSSProperties | null>(null);
  const [optimisticDecisions, setOptimisticDecisions] = useState<
    Partial<Record<SitePermissionType, PermissionDecision>>
  >({});
  const [clearState, setClearState] = useState<ClearFeedbackState>('idle');
  const clearResetTimerRef = useRef<number | null>(null);

  const origin = siteInfo?.origin ?? '';

  useEffect(() => {
    setOptimisticDecisions({});
    setClearState('idle');
    if (clearResetTimerRef.current !== null) {
      window.clearTimeout(clearResetTimerRef.current);
      clearResetTimerRef.current = null;
    }
  }, [origin, siteInfo?.permissions, open]);

  useEffect(() => {
    return () => {
      if (clearResetTimerRef.current !== null) {
        window.clearTimeout(clearResetTimerRef.current);
      }
    };
  }, []);

  useLayoutEffect(() => {
    if (!open || !siteInfo) {
      setPositionStyle(null);
      return;
    }

    const updatePosition = (): void => {
      const viewportWidth = window.innerWidth || 1200;
      const viewportHeight = window.innerHeight || 800;
      const measuredHeight = cardRef.current?.offsetHeight ?? 0;
      setPositionStyle(
        computeClampedPopoverStyle(anchorRect, measuredHeight, viewportWidth, viewportHeight),
      );
    };

    updatePosition();
    const rafId = window.requestAnimationFrame(updatePosition);
    window.addEventListener('resize', updatePosition);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', updatePosition);
    };
  }, [open, siteInfo, anchorRect]);

  useEffect(() => {
    if (!open) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    const handlePointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      if (!target) {
        return;
      }
      if (cardRef.current?.contains(target)) {
        return;
      }
      onClose();
    };
    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('pointerdown', handlePointerDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('pointerdown', handlePointerDown, true);
    };
  }, [open, onClose]);

  if (!open || !siteInfo || typeof document === 'undefined') {
    return null;
  }

  const securityBadge = getSecurityBadgeCopy(siteInfo.securityState);
  const displayHost = resolveDisplayHostname(siteInfo);
  const issuer = siteInfo.certificate?.issuer ?? siteInfo.issuer;
  const expiry = formatExpiryLabel(siteInfo.certificate?.validTo ?? siteInfo.expiresAt);
  const protocol = siteInfo.certificate?.protocol;
  const hasCertSummary = Boolean(issuer || expiry || protocol || siteInfo.securityDetail);

  const setCardNode = (node: HTMLDivElement | null): void => {
    cardRef.current = node;
    lensRef(node);
  };

  const handlePermissionSelect = (
    permission: SitePermissionType,
    decision: PermissionDecision,
  ): void => {
    setOptimisticDecisions((prev) => ({ ...prev, [permission]: decision }));
    if (onPermissionChange) {
      Promise.resolve(onPermissionChange(siteInfo.origin, permission, decision)).catch((error) => {
        console.error('[tilde] failed to update site permission', error);
      });
    }
  };

  const handleClearSiteData = (): void => {
    if (clearState === 'loading') {
      return;
    }
    if (clearResetTimerRef.current !== null) {
      window.clearTimeout(clearResetTimerRef.current);
      clearResetTimerRef.current = null;
    }
    setClearState('loading');
    const startedAt = Date.now();
    Promise.resolve(onClearSiteDataAndReload?.(siteInfo.origin))
      .then(() => {
        const elapsed = Date.now() - startedAt;
        const minFeedbackDelay = Math.max(0, 220 - elapsed);
        clearResetTimerRef.current = window.setTimeout(() => {
          setClearState('done');
          clearResetTimerRef.current = window.setTimeout(() => {
            setClearState('idle');
            clearResetTimerRef.current = null;
          }, 1800);
        }, minFeedbackDelay);
      })
      .catch((error) => {
        console.error('[tilde] failed to clear site data', error);
        setClearState('error');
        clearResetTimerRef.current = window.setTimeout(() => {
          setClearState('idle');
          clearResetTimerRef.current = null;
        }, 2000);
      });
  };

  const mergedStyle: CSSProperties = {
    ...(positionStyle ?? computeClampedPopoverStyle(anchorRect, 0, window.innerWidth || 1200, window.innerHeight || 800)),
    ...(lens ? ({ '--lens': `url(#${lens.filterId})` } as CSSProperties) : undefined),
  };

  const card = (
    <div
      ref={setCardNode}
      role="dialog"
      aria-label={`Site information for ${displayHost}`}
      className={`tilde-site-info-card${lens ? ' has-lens' : ''}${className ? ` ${className}` : ''}`}
      style={mergedStyle}
      data-no-drag
      onPointerMove={trackGlassPointer}
      onPointerDown={(event) => event.stopPropagation()}
    >
      {lens ? <LiquidGlassLensFilter lens={lens} /> : null}

      <div className="tilde-site-info-header">
        <div className="tilde-site-info-top-row">
          <span
            className={`tilde-site-info-security-badge tilde-site-info-security-badge--${siteInfo.securityState}`}
          >
            <span className="tilde-site-info-security-icon">{securityBadge.icon}</span>
            <span>{securityBadge.label}</span>
          </span>

          <button
            type="button"
            className="tilde-site-info-close"
            title="Close site info (Esc)"
            aria-label="Close site info"
            onClick={onClose}
          >
            <XIcon size={13} />
          </button>
        </div>

        <div className="tilde-site-info-identity">
          <div className="tilde-site-info-host" title={siteInfo.origin}>
            {displayHost}
          </div>
          <span
            className="tilde-site-info-cookies"
            title={`${Math.max(0, siteInfo.cookieCount)} cookies stored for ${displayHost}`}
          >
            <CookieGlyph />
            <span>{formatCookieCount(siteInfo.cookieCount)}</span>
          </span>
        </div>

        {hasCertSummary ? (
          <div className="tilde-site-info-cert">
            {issuer ? <span>Issued by {issuer}</span> : null}
            {issuer && expiry ? (
              <span className="tilde-site-info-cert-sep" aria-hidden="true">
                ·
              </span>
            ) : null}
            {expiry ? <span>Expires {expiry}</span> : null}
            {(issuer || expiry) && protocol ? (
              <span className="tilde-site-info-cert-sep" aria-hidden="true">
                ·
              </span>
            ) : null}
            {protocol ? <span>{protocol}</span> : null}
            {siteInfo.securityDetail ? (
              <span className="tilde-site-info-cert-detail">{siteInfo.securityDetail}</span>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="tilde-site-info-body">
        <div className="tilde-site-info-section-label">Permissions</div>
        <div className="tilde-site-info-permissions">
          {PERMISSION_ITEMS.map((item) => {
            const activeDecision: PermissionDecision =
              optimisticDecisions[item.type] ?? siteInfo.permissions[item.type] ?? 'ask';
            return (
              <div key={item.type} className="tilde-site-info-perm-row">
                <div className="tilde-site-info-perm-meta">
                  <span className="tilde-site-info-perm-icon">{item.icon}</span>
                  <span className="tilde-site-info-perm-name">{item.label}</span>
                </div>
                <div
                  className="tilde-site-info-segment"
                  role="radiogroup"
                  aria-label={`${item.label} permission`}
                >
                  {DECISION_OPTIONS.map((option) => {
                    const isActive = activeDecision === option.value;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        role="radio"
                        aria-checked={isActive}
                        className={`tilde-site-info-segment-btn tilde-site-info-segment-btn--${option.value}${isActive ? ' is-active' : ''}`}
                        onClick={() => handlePermissionSelect(item.type, option.value)}
                      >
                        {option.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div className="tilde-site-info-footer">
        <button
          type="button"
          className="tilde-site-info-settings-link"
          onClick={() => {
            onOpenSitePermissionsSettings?.(siteInfo.origin);
          }}
        >
          <span className="tilde-site-info-settings-link-left">
            <SlidersHorizontalIcon size={13} />
            <span>Site Permissions in Settings</span>
          </span>
          <ChevronRightIcon size={13} />
        </button>

        <button
          type="button"
          className={`tilde-site-info-clear-btn${clearState !== 'idle' ? ` is-${clearState}` : ''}`}
          disabled={clearState === 'loading'}
          aria-busy={clearState === 'loading'}
          aria-live="polite"
          onClick={handleClearSiteData}
        >
          {clearState === 'loading' ? (
            <>
              <span className="tilde-site-info-spinner" aria-hidden="true" />
              <span>Clearing &amp; reloading…</span>
            </>
          ) : clearState === 'done' ? (
            <>
              <CheckIcon size={14} strokeWidth={2} />
              <span>Cleared &amp; reloaded</span>
            </>
          ) : clearState === 'error' ? (
            <>
              <Trash2Icon size={13} />
              <span>Could not clear site data</span>
            </>
          ) : (
            <>
              <Trash2Icon size={13} />
              <span>Clear Site Data &amp; Reload</span>
            </>
          )}
        </button>
      </div>
    </div>
  );

  return usePortal ? createPortal(card, document.body) : card;
}
