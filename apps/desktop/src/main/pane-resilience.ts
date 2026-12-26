/**
 * Pure, zero-dependency Web-Platform Resilience state engine for Tilde panes.
 *
 * Responsibilities:
 * - Classify Chromium `did-fail-load` errors and `render-process-gone` crashes
 *   into human-readable error snapshots (while ignoring benign `ERR_ABORTED`).
 * - Classify URL/TLS security states across `https:`, `http:`, local loopback,
 *   `file:`, and internal browser schemes.
 * - Track per-pane resilience state (`loadError`, `securityState`,
 *   `certificateInfo`, `loadProgress`, and active `hoverUrl`) with deduplication
 *   and automatic cleanup on pane switch, window blur, navigation, or close.
 * - Manage a FIFO HTTP Basic Auth prompt queue (`enqueueAuth`, `respondAuth`,
 *   `cancelForPane`) with strictly at-most-once callback settlement so auth
 *   callbacks never leak on pane close or navigation.
 */

export type PaneErrorKind =
  | 'offline'
  | 'dns'
  | 'connection-refused'
  | 'connection-reset'
  | 'timeout'
  | 'ssl'
  | 'blocked'
  | 'too-many-redirects'
  | 'file-not-found'
  | 'crash'
  | 'unknown';

export interface PaneErrorSnapshot {
  kind: PaneErrorKind;
  /** Chromium net error code (e.g. -105) or `null` for renderer crashes. */
  code: number | null;
  /** Symbolic Chromium error code (e.g. `ERR_NAME_NOT_RESOLVED`) or crash reason. */
  errorDescription: string;
  /** URL that failed to load or whose renderer crashed. */
  failedUrl: string;
  /** Concise human-readable error headline. */
  title: string;
  /** Clear human-readable explanation of the failure. */
  description: string;
  /** Actionable recovery hints for the user. */
  hints: string[];
  /** Whether the pane has back history available for a "Go Back" action. */
  canGoBack: boolean;
  /** Whether retrying/reloading the page is applicable. */
  canRetry: boolean;
  /** True when generated from a renderer process crash (`render-process-gone`). */
  isCrash: boolean;
  /** Epoch milliseconds when this error snapshot was created. */
  timestamp: number;
}

export type SiteSecurityState = 'secure' | 'warning' | 'insecure' | 'local' | 'internal';

export interface CertificateInfo {
  issuer: string;
  subject: string;
  /** Expiry date as an ISO-8601 string or epoch timestamp. */
  validTo: string | number;
  /** Optional start date as an ISO-8601 string or epoch timestamp. */
  validFrom?: string | number;
  /** Optional certificate fingerprint (e.g. SHA-256). */
  fingerprint?: string;
}

export interface PaneResilienceSnapshot {
  paneId: string;
  url: string;
  loadError: PaneErrorSnapshot | null;
  securityState: SiteSecurityState;
  certificateInfo: CertificateInfo | null;
  /** Normalized load progress in `[0, 1]` (`0` when idle or finished). */
  loadProgress: number;
  /** Trimmed hover URL currently active for this pane, or `null`. */
  hoverUrl: string | null;
}

export interface ActiveHoverUrl {
  paneId: string;
  url: string;
}

export interface HttpAuthCredentials {
  username: string;
  password: string;
}

export interface HttpAuthPromptSnapshot {
  requestId: string;
  paneId: string;
  host: string;
  port: number;
  realm: string;
  scheme: string;
  isProxy: boolean;
  url?: string;
  createdAt: number;
}

export interface EnqueueHttpAuthInput {
  paneId: string;
  host: string;
  port: number;
  realm?: string;
  scheme?: string;
  isProxy?: boolean;
  url?: string;
  /** Optional caller-provided ID; auto-generated if omitted. */
  requestId?: string;
}

/**
 * Matches Electron's `login` event callback `(username?: string, password?: string) => void`.
 * Invoked with `(username, password)` on submit, or with no arguments on cancellation.
 */
export type HttpAuthCallback = (username?: string, password?: string) => void;

export type PaneResilienceChangeReason =
  | 'navigation-start'
  | 'navigation-commit'
  | 'navigation-finish'
  | 'load-error'
  | 'crash'
  | 'clear-error'
  | 'security'
  | 'certificate'
  | 'progress'
  | 'hover'
  | 'pane-switch'
  | 'window-blur'
  | 'auth-enqueued'
  | 'auth-responded'
  | 'auth-cancelled'
  | 'pane-cleared'
  | 'disposed';

export interface ResilienceManagerSnapshot {
  panes: Record<string, PaneResilienceSnapshot>;
  activePaneId: string | null;
  activeHoverUrl: ActiveHoverUrl | null;
  hoverUrl: string | null;
  activeAuthPrompt: HttpAuthPromptSnapshot | null;
  pendingAuthPrompts: HttpAuthPromptSnapshot[];
}

export interface PaneResilienceChangeEvent {
  reason: PaneResilienceChangeReason;
  paneId?: string;
  snapshot: ResilienceManagerSnapshot;
}

export type PaneResilienceListener = (event: PaneResilienceChangeEvent) => void;

export interface PaneResilienceManagerOptions {
  onChange?: PaneResilienceListener;
  /** Injectable clock (epoch ms) for deterministic tests. Defaults to `Date.now`. */
  now?: () => number;
}

const ERR_ABORTED_CODE = -3;

const SSL_PROTOCOL_ERROR_CODES = new Set<number>([
  -107, // ERR_SSL_PROTOCOL_ERROR
  -113, // ERR_SSL_VERSION_OR_CIPHER_MISMATCH
  -117, // ERR_BAD_SSL_CLIENT_AUTH_CERT
  -125, // ERR_SSL_UNRECOGNIZED_NAME_ALERT
  -126, // ERR_SSL_OBSOLETE_VERSION
  -148, // ERR_SSL_OBSOLETE_CIPHER
  -150, // ERR_SSL_PINNED_KEY_NOT_IN_CERT_CHAIN
  -501, // ERR_INSECURE_RESPONSE
]);

const DNS_ERROR_CODES = new Set<number>([
  -105, // ERR_NAME_NOT_RESOLVED
  -137, // ERR_NAME_RESOLUTION_FAILED
]);

const OFFLINE_ERROR_CODES = new Set<number>([
  -106, // ERR_INTERNET_DISCONNECTED
  -21, // ERR_NETWORK_CHANGED
  -109, // ERR_ADDRESS_UNREACHABLE
]);

const CONNECTION_REFUSED_ERROR_CODES = new Set<number>([
  -102, // ERR_CONNECTION_REFUSED
  -108, // ERR_ADDRESS_INVALID
]);

const CONNECTION_RESET_ERROR_CODES = new Set<number>([
  -100, // ERR_CONNECTION_CLOSED
  -101, // ERR_CONNECTION_RESET
  -103, // ERR_CONNECTION_ABORTED
  -104, // ERR_CONNECTION_FAILED
  -324, // ERR_EMPTY_RESPONSE
]);

const TIMEOUT_ERROR_CODES = new Set<number>([
  -118, // ERR_CONNECTION_TIMED_OUT
  -7, // ERR_TIMED_OUT
]);

const BLOCKED_ERROR_CODES = new Set<number>([
  -20, // ERR_BLOCKED_BY_CLIENT
  -22, // ERR_BLOCKED_BY_ADMINISTRATOR
  -27, // ERR_BLOCKED_BY_RESPONSE
  -30, // ERR_BLOCKED_BY_CSP
  -312, // ERR_UNSAFE_PORT
]);

const INTERNAL_PROTOCOLS = new Set<string>([
  'about:',
  'chrome-extension:',
  'devtools:',
  'chrome:',
  'tilde:',
  'data:',
  'javascript:',
]);

function extractDisplayHost(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    return parsed.host || parsed.hostname || '';
  } catch {
    return '';
  }
}

function extractOrigin(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.origin && parsed.origin !== 'null') {
      return parsed.origin;
    }
    return parsed.protocol;
  } catch {
    return null;
  }
}

function isIpv4Loopback(hostname: string): boolean {
  const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!match) return false;
  return (
    Number(match[1]) <= 255 &&
    Number(match[2]) <= 255 &&
    Number(match[3]) <= 255
  );
}

function isLoopbackHostname(rawHostname: string): boolean {
  const hostname = rawHostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname) return false;
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) return true;
  if (hostname === '::1' || hostname === '0:0:0:0:0:0:0:1') return true;
  if (hostname === '0.0.0.0') return true;
  return isIpv4Loopback(hostname);
}

/**
 * Returns true when a Chromium net error code/description indicates a TLS or
 * X.509 certificate error (`-200..-217` and SSL protocol/handshake codes).
 */
export function isCertificateErrorCode(errorCode: number, errorDescription = ''): boolean {
  if (errorCode <= -200 && errorCode >= -217) return true;
  if (SSL_PROTOCOL_ERROR_CODES.has(errorCode)) return true;
  const normalized = errorDescription.trim().toUpperCase();
  return normalized.includes('ERR_CERT_') || normalized.includes('ERR_SSL_');
}

/**
 * Classifies a Chromium `did-fail-load` event into a human-friendly error snapshot.
 *
 * Returns `null` for benign load cancellations (`-3` / `ERR_ABORTED`), which
 * occur routinely during redirects, rapid navigations, or user-initiated stops.
 */
export function classifyLoadError(
  errorCode: number,
  errorDescription: string,
  failedUrl: string,
  canGoBack: boolean,
  now: () => number = Date.now,
): PaneErrorSnapshot | null {
  const normalizedDesc = errorDescription.trim();
  const upperDesc = normalizedDesc.toUpperCase();

  if (errorCode === ERR_ABORTED_CODE || upperDesc === 'ERR_ABORTED') {
    return null;
  }

  const host = extractDisplayHost(failedUrl);
  const targetLabel = host || 'the server';
  const timestamp = now();

  const build = (
    kind: PaneErrorKind,
    title: string,
    description: string,
    hints: string[],
  ): PaneErrorSnapshot => ({
    kind,
    code: errorCode,
    errorDescription: normalizedDesc || `ERR_CODE_${errorCode}`,
    failedUrl,
    title,
    description,
    hints,
    canGoBack,
    canRetry: true,
    isCrash: false,
    timestamp,
  });

  if (isCertificateErrorCode(errorCode, normalizedDesc)) {
    let description = `Could not establish a secure connection to ${targetLabel}.`;
    if (errorCode === -201 || upperDesc.includes('CERT_DATE_INVALID')) {
      description = `The security certificate for ${targetLabel} has expired or is not yet valid.`;
    } else if (errorCode === -200 || upperDesc.includes('CERT_COMMON_NAME_INVALID')) {
      description = `The security certificate does not match ${targetLabel}.`;
    } else if (errorCode === -202 || upperDesc.includes('CERT_AUTHORITY_INVALID')) {
      description = `The security certificate for ${targetLabel} is not trusted by your system.`;
    } else if (errorCode === -206 || upperDesc.includes('CERT_REVOKED')) {
      description = `The security certificate for ${targetLabel} has been revoked.`;
    }
    return build('ssl', 'Your connection is not private', description, [
      'Check that your system date and time are accurate.',
      'Avoid entering passwords or sensitive data on untrusted connections.',
      'If you are on a corporate or captive Wi-Fi network, complete network sign-in and reload.',
    ]);
  }

  if (
    OFFLINE_ERROR_CODES.has(errorCode) ||
    upperDesc.includes('INTERNET_DISCONNECTED') ||
    upperDesc.includes('NETWORK_CHANGED')
  ) {
    const isNetworkChanged = errorCode === -21 || upperDesc.includes('NETWORK_CHANGED');
    return build(
      'offline',
      isNetworkChanged ? 'Network connection changed' : 'No internet connection',
      isNetworkChanged
        ? 'Your network connection changed while loading this page.'
        : 'Your device appears to be offline.',
      [
        'Check your Wi-Fi, Ethernet, or cellular connection.',
        'Reconnect to the network and reload the page.',
      ],
    );
  }

  if (
    DNS_ERROR_CODES.has(errorCode) ||
    (errorCode <= -800 && errorCode >= -806) ||
    upperDesc.includes('NAME_NOT_RESOLVED') ||
    upperDesc.includes('ERR_DNS_')
  ) {
    return build(
      'dns',
      'Server not found',
      host
        ? `We couldn't find the server for ${host}.`
        : "The server's DNS address could not be found.",
      [
        'Check the web address for typos.',
        'Verify your DNS, VPN, or proxy settings.',
        'Try reloading the page in a moment.',
      ],
    );
  }

  if (
    CONNECTION_REFUSED_ERROR_CODES.has(errorCode) ||
    upperDesc.includes('CONNECTION_REFUSED')
  ) {
    return build(
      'connection-refused',
      'Connection refused',
      `${host || 'The server'} refused to connect.`,
      [
        'Check that the server or local service is running.',
        'Verify the hostname and port number.',
        'Check firewall or proxy settings.',
      ],
    );
  }

  if (TIMEOUT_ERROR_CODES.has(errorCode) || upperDesc.includes('TIMED_OUT')) {
    return build(
      'timeout',
      'Connection timed out',
      `${host || 'The server'} took too long to respond.`,
      [
        'Check your internet connection.',
        'The site may be temporarily overloaded—try reloading in a moment.',
        'Check proxy or firewall settings.',
      ],
    );
  }

  if (
    CONNECTION_RESET_ERROR_CODES.has(errorCode) ||
    upperDesc.includes('CONNECTION_RESET') ||
    upperDesc.includes('CONNECTION_CLOSED') ||
    upperDesc.includes('EMPTY_RESPONSE')
  ) {
    return build(
      'connection-reset',
      'Connection interrupted',
      `The connection to ${targetLabel} was unexpectedly closed.`,
      [
        'Reload the page to try again.',
        'Check your network, VPN, or firewall settings.',
      ],
    );
  }

  if (
    errorCode === -310 ||
    upperDesc.includes('TOO_MANY_REDIRECTS')
  ) {
    return build(
      'too-many-redirects',
      'Too many redirects',
      `${host || 'This site'} redirected you too many times.`,
      [
        'Try clearing cookies for this site.',
        "Reload the page or navigate to the site's home page.",
      ],
    );
  }

  if (errorCode === -6 || upperDesc.includes('FILE_NOT_FOUND')) {
    return build(
      'file-not-found',
      'File not found',
      'The requested local file could not be found or may have been moved.',
      [
        'Verify the file path still exists.',
        'Check file permissions and try again.',
      ],
    );
  }

  if (
    BLOCKED_ERROR_CODES.has(errorCode) ||
    upperDesc.includes('BLOCKED_BY_') ||
    upperDesc.includes('UNSAFE_PORT')
  ) {
    return build(
      'blocked',
      'Page blocked',
      'This page was blocked from loading by a security policy, client rule, or unsafe port.',
      [
        'Check installed extensions or content blockers.',
        'Verify the site allows being opened in this context.',
      ],
    );
  }

  const codeDetail = normalizedDesc ? `${normalizedDesc} (${errorCode})` : `error ${errorCode}`;
  return build(
    'unknown',
    "Couldn't load page",
    `The page failed to load due to ${codeDetail}.`,
    [
      'Try reloading the page.',
      'Check the address and your network connection.',
    ],
  );
}

/**
 * Builds a structured crash snapshot from an Electron `render-process-gone` reason.
 */
export function createCrashError(
  reason: string,
  failedUrl: string,
  canGoBack: boolean,
  now: () => number = Date.now,
): PaneErrorSnapshot {
  const normalizedReason = reason.trim().toLowerCase() || 'crashed';
  const timestamp = now();

  let title = 'Page stopped unexpectedly';
  let description = `This pane's renderer process exited unexpectedly (${normalizedReason}).`;
  let hints = ['Reload the pane to restore the page.'];

  switch (normalizedReason) {
    case 'crashed':
      title = 'Page crashed';
      description = "This pane's renderer process stopped unexpectedly.";
      hints = [
        'Reload the pane to restore the page.',
        'If this keeps happening, try closing heavy panes or disabling extensions.',
      ];
      break;
    case 'oom':
      title = 'Out of memory';
      description = 'This page ran out of memory and had to be closed.';
      hints = [
        'Close unused panes or tabs to free memory.',
        'Reload the pane to try again.',
      ];
      break;
    case 'killed':
      title = 'Page was terminated';
      description = "The operating system or user terminated this pane's process.";
      hints = ['Reload the pane to restart the page.'];
      break;
    case 'launch-failed':
      title = "Couldn't start page process";
      description = 'The renderer process failed to launch.';
      hints = [
        'Reload the pane to try again.',
        'Restart Tilde if the problem continues.',
      ];
      break;
    case 'integrity-failure':
      title = 'Process integrity check failed';
      description = "This pane's renderer process failed a security integrity check.";
      hints = [
        'Reload the pane.',
        'Restart Tilde and verify your installation if this persists.',
      ];
      break;
    default:
      break;
  }

  return {
    kind: 'crash',
    code: null,
    errorDescription: normalizedReason,
    failedUrl,
    title,
    description,
    hints,
    canGoBack,
    canRetry: true,
    isCrash: true,
    timestamp,
  };
}

/**
 * Classifies a URL (and optional certificate error state) into a `SiteSecurityState`:
 * - `https://` -> `'secure'`, or `'warning'` when `certError` is truthy
 * - `http://localhost` / `127.0.0.1` / `[::1]` / `0.0.0.0` / `file://` -> `'local'`
 * - `about:` / `chrome-extension:` / `devtools:` / `chrome:` / `tilde:` / `data:` -> `'internal'`
 * - plain `http://` (and other unencrypted network schemes) -> `'insecure'`
 */
export function classifySecurityState(
  url: string,
  certError?: boolean | string | number | null,
): SiteSecurityState {
  const trimmed = url.trim();
  if (!trimmed) return 'internal';

  if (/^view-source:/i.test(trimmed)) {
    const inner = trimmed.slice('view-source:'.length).trim();
    return inner ? classifySecurityState(inner, certError) : 'internal';
  }

  const hasCertError = Boolean(certError);

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return 'insecure';
  }

  const protocol = parsed.protocol.toLowerCase();

  if (INTERNAL_PROTOCOLS.has(protocol)) {
    return 'internal';
  }

  if (protocol === 'file:') {
    return 'local';
  }

  if (protocol === 'https:' || protocol === 'wss:') {
    return hasCertError ? 'warning' : 'secure';
  }

  if (protocol === 'http:' || protocol === 'ws:') {
    return isLoopbackHostname(parsed.hostname) ? 'local' : 'insecure';
  }

  return 'insecure';
}

/**
 * Normalizes a hover target URL: strips control line-breaks, trims whitespace,
 * and returns `null` for empty strings.
 */
export function normalizeHoverUrl(rawUrl: string | null | undefined): string | null {
  if (typeof rawUrl !== 'string') return null;
  const cleaned = rawUrl.replace(/[\r\n\t]+/g, ' ').trim();
  return cleaned.length > 0 ? cleaned : null;
}

/**
 * Clamps a numeric load progress value to `[0, 1]`. Non-finite inputs map to `0`.
 */
export function clampLoadProgress(progress: number): number {
  if (!Number.isFinite(progress)) return 0;
  if (progress <= 0) return 0;
  if (progress >= 1) return 1;
  return progress;
}

function cloneErrorSnapshot(error: PaneErrorSnapshot | null): PaneErrorSnapshot | null {
  if (!error) return null;
  return {
    ...error,
    hints: [...error.hints],
  };
}

function cloneCertificateInfo(cert: CertificateInfo | null): CertificateInfo | null {
  if (!cert) return null;
  const result: CertificateInfo = {
    issuer: cert.issuer,
    subject: cert.subject,
    validTo: cert.validTo,
  };
  if (cert.validFrom !== undefined) result.validFrom = cert.validFrom;
  if (cert.fingerprint !== undefined) result.fingerprint = cert.fingerprint;
  return result;
}

function normalizeCertificateInfo(cert: CertificateInfo | null): CertificateInfo | null {
  if (!cert) return null;
  const result: CertificateInfo = {
    issuer: cert.issuer.trim(),
    subject: cert.subject.trim(),
    validTo: typeof cert.validTo === 'string' ? cert.validTo.trim() : cert.validTo,
  };
  if (cert.validFrom !== undefined) {
    result.validFrom = typeof cert.validFrom === 'string' ? cert.validFrom.trim() : cert.validFrom;
  }
  if (cert.fingerprint !== undefined) {
    result.fingerprint = cert.fingerprint.trim();
  }
  return result;
}

function certificatesEqual(a: CertificateInfo | null, b: CertificateInfo | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.issuer === b.issuer &&
    a.subject === b.subject &&
    a.validTo === b.validTo &&
    a.validFrom === b.validFrom &&
    a.fingerprint === b.fingerprint
  );
}

function cloneAuthPrompt(prompt: HttpAuthPromptSnapshot): HttpAuthPromptSnapshot {
  const copy: HttpAuthPromptSnapshot = {
    requestId: prompt.requestId,
    paneId: prompt.paneId,
    host: prompt.host,
    port: prompt.port,
    realm: prompt.realm,
    scheme: prompt.scheme,
    isProxy: prompt.isProxy,
    createdAt: prompt.createdAt,
  };
  if (prompt.url !== undefined) copy.url = prompt.url;
  return copy;
}

interface InternalPaneState {
  paneId: string;
  url: string;
  loadError: PaneErrorSnapshot | null;
  securityState: SiteSecurityState;
  certificateInfo: CertificateInfo | null;
  loadProgress: number;
  hoverUrl: string | null;
}

interface PendingHttpAuthEntry {
  snapshot: HttpAuthPromptSnapshot;
  callback: HttpAuthCallback;
  settled: boolean;
}

/**
 * Stateful, pure resilience tracker for all panes in a Tilde window/session.
 */
export class PaneResilienceManager {
  private readonly panes = new Map<string, InternalPaneState>();
  private readonly authQueue: PendingHttpAuthEntry[] = [];
  private readonly listeners = new Set<PaneResilienceListener>();
  private readonly now: () => number;
  private activePaneId: string | null = null;
  private activeHover: ActiveHoverUrl | null = null;
  private nextAuthId = 1;

  constructor(options: PaneResilienceManagerOptions = {}) {
    this.now = options.now ?? Date.now;
    if (options.onChange) {
      this.listeners.add(options.onChange);
    }
  }

  /**
   * Registers a lightweight change listener. Returns an unsubscribe callback.
   */
  onChange(listener: PaneResilienceListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  hasPane(paneId: string): boolean {
    return this.panes.has(paneId);
  }

  getPaneState(paneId: string): PaneResilienceSnapshot {
    const existing = this.panes.get(paneId);
    if (!existing) {
      return {
        paneId,
        url: '',
        loadError: null,
        securityState: 'internal',
        certificateInfo: null,
        loadProgress: 0,
        hoverUrl: null,
      };
    }
    return this.clonePaneState(existing);
  }

  getSnapshot(): ResilienceManagerSnapshot {
    const panes: Record<string, PaneResilienceSnapshot> = {};
    for (const [paneId, state] of this.panes.entries()) {
      panes[paneId] = this.clonePaneState(state);
    }
    const pendingAuthPrompts = this.authQueue.map((entry) => cloneAuthPrompt(entry.snapshot));
    return {
      panes,
      activePaneId: this.activePaneId,
      activeHoverUrl: this.activeHover ? { ...this.activeHover } : null,
      hoverUrl: this.activeHover ? this.activeHover.url : null,
      activeAuthPrompt: pendingAuthPrompts[0] ?? null,
      pendingAuthPrompts,
    };
  }

  getHoverUrl(paneId?: string): string | null {
    if (paneId === undefined) {
      return this.activeHover ? this.activeHover.url : null;
    }
    return this.panes.get(paneId)?.hoverUrl ?? null;
  }

  /**
   * Updates the active hover target URL for `paneId`.
   * Deduplicates identical values and trims whitespace/control characters.
   */
  setHoverUrl(paneId: string, rawUrl: string | null | undefined): boolean {
    const normalized = normalizeHoverUrl(rawUrl);
    if (normalized === null) {
      return this.clearHoverUrl(paneId);
    }

    const state = this.ensurePane(paneId);
    const alreadyActive =
      state.hoverUrl === normalized &&
      this.activeHover !== null &&
      this.activeHover.paneId === paneId &&
      this.activeHover.url === normalized;

    if (alreadyActive) {
      return false;
    }

    for (const other of this.panes.values()) {
      if (other.paneId !== paneId && other.hoverUrl !== null) {
        other.hoverUrl = null;
      }
    }

    state.hoverUrl = normalized;
    this.activeHover = { paneId, url: normalized };
    this.emitChange('hover', paneId);
    return true;
  }

  /**
   * Clears the hover URL for a specific pane, or globally when `paneId` is omitted.
   */
  clearHoverUrl(paneId?: string): boolean {
    let changed = false;

    if (paneId === undefined) {
      if (this.activeHover !== null) {
        this.activeHover = null;
        changed = true;
      }
      for (const state of this.panes.values()) {
        if (state.hoverUrl !== null) {
          state.hoverUrl = null;
          changed = true;
        }
      }
    } else {
      const state = this.panes.get(paneId);
      if (state && state.hoverUrl !== null) {
        state.hoverUrl = null;
        changed = true;
      }
      if (this.activeHover?.paneId === paneId) {
        this.activeHover = null;
        changed = true;
      }
    }

    if (changed) {
      this.emitChange('hover', paneId);
    }
    return changed;
  }

  /**
   * Updates the focused/active pane. Switching panes clears any active hover URL.
   */
  setActivePane(paneId: string | null): boolean {
    if (this.activePaneId === paneId) {
      return false;
    }

    this.activePaneId = paneId;
    this.clearHoverInternal();
    this.emitChange('pane-switch', paneId ?? undefined);
    return true;
  }

  /**
   * Handles window blur by clearing any active hover URL.
   */
  handleWindowBlur(): boolean {
    if (!this.clearHoverInternal()) {
      return false;
    }
    this.emitChange('window-blur');
    return true;
  }

  /**
   * Updates the normalized load progress (`0..1`) for a pane.
   */
  setLoadProgress(paneId: string, progress: number): boolean {
    const clamped = clampLoadProgress(progress);
    const state = this.ensurePane(paneId);
    if (state.loadProgress === clamped) {
      return false;
    }
    state.loadProgress = clamped;
    this.emitChange('progress', paneId);
    return true;
  }

  /**
   * Updates a pane's URL and derived TLS/security state.
   */
  setSecurityState(
    paneId: string,
    url: string,
    certError?: boolean | string | number | null,
  ): SiteSecurityState {
    const state = this.ensurePane(paneId);
    const nextSecurity = classifySecurityState(url, certError);
    const prevOrigin = extractOrigin(state.url);
    const nextOrigin = extractOrigin(url);
    const originChanged = prevOrigin !== null && nextOrigin !== null && prevOrigin !== nextOrigin;

    let changed = false;
    if (state.url !== url) {
      state.url = url;
      changed = true;
    }
    if (state.securityState !== nextSecurity) {
      state.securityState = nextSecurity;
      changed = true;
    }
    if (originChanged && state.certificateInfo !== null) {
      state.certificateInfo = null;
      changed = true;
    }

    if (changed) {
      this.emitChange('security', paneId);
    }
    return nextSecurity;
  }

  /**
   * Stores or clears TLS certificate metadata (`issuer`, `subject`, `validTo`) for a pane.
   */
  setCertificateInfo(paneId: string, cert: CertificateInfo | null): boolean {
    const state = this.ensurePane(paneId);
    const normalized = normalizeCertificateInfo(cert);
    if (certificatesEqual(state.certificateInfo, normalized)) {
      return false;
    }
    state.certificateInfo = normalized;
    this.emitChange('certificate', paneId);
    return true;
  }

  /**
   * Sets or clears a pre-built error snapshot on a pane.
   */
  setLoadError(paneId: string, error: PaneErrorSnapshot | null): boolean {
    const state = this.ensurePane(paneId);
    if (error === null) {
      if (state.loadError === null) return false;
      state.loadError = null;
      this.emitChange('clear-error', paneId);
      return true;
    }

    state.loadError = cloneErrorSnapshot(error);
    state.loadProgress = 0;
    if (error.failedUrl) {
      state.url = error.failedUrl;
      if (error.kind === 'ssl') {
        state.securityState = classifySecurityState(error.failedUrl, true);
      } else if (!error.isCrash) {
        state.securityState = classifySecurityState(error.failedUrl, false);
      }
    }
    this.clearHoverInternal(paneId);
    this.emitChange(error.isCrash ? 'crash' : 'load-error', paneId);
    return true;
  }

  /**
   * Classifies and records a Chromium `did-fail-load` error for `paneId`.
   * Ignores benign `ERR_ABORTED` (`-3`) cancellations and returns `null`.
   */
  recordLoadError(
    paneId: string,
    errorCode: number,
    errorDescription: string,
    failedUrl: string,
    canGoBack: boolean,
  ): PaneErrorSnapshot | null {
    const classified = classifyLoadError(
      errorCode,
      errorDescription,
      failedUrl,
      canGoBack,
      this.now,
    );
    if (!classified) {
      return null;
    }
    this.setLoadError(paneId, classified);
    return cloneErrorSnapshot(classified);
  }

  /**
   * Records a `render-process-gone` crash snapshot for `paneId` and cancels any
   * pending HTTP auth prompts owned by that pane.
   */
  recordCrash(
    paneId: string,
    reason: string,
    failedUrl: string,
    canGoBack: boolean,
  ): PaneErrorSnapshot {
    const crash = createCrashError(reason, failedUrl, canGoBack, this.now);
    const removedAuth = this.detachAuthForPane(paneId);
    let callbackError: unknown;
    try {
      this.settleCancelledEntries(removedAuth);
    } catch (err) {
      callbackError = err;
    }

    this.setLoadError(paneId, crash);

    if (callbackError !== undefined) {
      throw callbackError;
    }
    return cloneErrorSnapshot(crash)!;
  }

  clearLoadError(paneId: string): boolean {
    const state = this.panes.get(paneId);
    if (!state || state.loadError === null) {
      return false;
    }
    state.loadError = null;
    this.emitChange('clear-error', paneId);
    return true;
  }

  /**
   * Marks the start of a navigation on `paneId`:
   * - cancels pending HTTP auth prompts for that pane so callbacks cannot leak,
   * - clears active hover URL and previous load error,
   * - resets certificate info when navigating to a different origin,
   * - updates initial load progress and security state.
   */
  handleNavigationStart(
    paneId: string,
    url?: string,
    options: { initialProgress?: number } = {},
  ): void {
    const state = this.ensurePane(paneId);
    const removedAuth = this.detachAuthForPane(paneId);

    const prevOrigin = extractOrigin(state.url);
    if (url !== undefined) {
      const nextOrigin = extractOrigin(url);
      if (prevOrigin !== null && nextOrigin !== null && prevOrigin !== nextOrigin) {
        state.certificateInfo = null;
      }
      state.url = url;
      state.securityState = classifySecurityState(url, false);
    }

    state.loadError = null;
    state.loadProgress = clampLoadProgress(options.initialProgress ?? 0.1);
    this.clearHoverInternal(paneId);

    let callbackError: unknown;
    try {
      this.settleCancelledEntries(removedAuth);
    } catch (err) {
      callbackError = err;
    } finally {
      this.emitChange('navigation-start', paneId);
    }

    if (callbackError !== undefined) {
      throw callbackError;
    }
  }

  /**
   * Records a committed navigation (`did-navigate`) for `paneId`.
   */
  handleNavigationCommit(
    paneId: string,
    url: string,
    certError?: boolean | string | number | null,
  ): void {
    const state = this.ensurePane(paneId);
    const prevOrigin = extractOrigin(state.url);
    const nextOrigin = extractOrigin(url);
    if (prevOrigin !== null && nextOrigin !== null && prevOrigin !== nextOrigin) {
      state.certificateInfo = null;
    }

    state.url = url;
    state.loadError = null;
    state.securityState = classifySecurityState(url, certError);
    this.clearHoverInternal(paneId);
    this.emitChange('navigation-commit', paneId);
  }

  /**
   * Marks navigation/loading finished for `paneId` and resets load progress to `0`.
   */
  handleNavigationFinish(paneId: string): void {
    const state = this.ensurePane(paneId);
    if (state.loadProgress === 0) {
      return;
    }
    state.loadProgress = 0;
    this.emitChange('navigation-finish', paneId);
  }

  /**
   * Enqueues an HTTP Basic/Digest/Proxy authentication prompt into the FIFO queue.
   * The provided `callback` is guaranteed to be settled at most once.
   */
  enqueueAuth(input: EnqueueHttpAuthInput, callback: HttpAuthCallback): HttpAuthPromptSnapshot {
    const requestId = input.requestId?.trim() || `auth-${this.nextAuthId++}`;

    // If a caller reuses an explicit requestId that is still pending, cancel the older one first
    // so its callback never leaks.
    const existingIndex = this.authQueue.findIndex(
      (entry) => entry.snapshot.requestId === requestId,
    );
    let displacedEntry: PendingHttpAuthEntry | undefined;
    if (existingIndex !== -1) {
      [displacedEntry] = this.authQueue.splice(existingIndex, 1);
    }

    const snapshot: HttpAuthPromptSnapshot = {
      requestId,
      paneId: input.paneId,
      host: input.host.trim(),
      port: Number.isFinite(input.port) && input.port > 0 ? Math.trunc(input.port) : 0,
      realm: (input.realm ?? '').trim(),
      scheme: (input.scheme ?? 'basic').trim().toLowerCase() || 'basic',
      isProxy: Boolean(input.isProxy),
      createdAt: this.now(),
    };
    const trimmedUrl = input.url?.trim();
    if (trimmedUrl) {
      snapshot.url = trimmedUrl;
    }

    this.authQueue.push({
      snapshot,
      callback,
      settled: false,
    });

    let displacedError: unknown;
    try {
      if (displacedEntry) {
        this.settleCancelledEntries([displacedEntry]);
      }
    } catch (err) {
      displacedError = err;
    } finally {
      this.emitChange('auth-enqueued', input.paneId);
    }

    if (displacedError !== undefined) {
      throw displacedError;
    }

    return cloneAuthPrompt(snapshot);
  }

  /**
   * Responds to a pending HTTP auth prompt by `requestId`.
   * Pass `{ username, password }` to authenticate or `null` to cancel.
   * Returns `false` if the request was already settled or does not exist.
   */
  respondAuth(requestId: string, credentials: HttpAuthCredentials | null): boolean {
    const index = this.authQueue.findIndex((entry) => entry.snapshot.requestId === requestId);
    if (index === -1) {
      return false;
    }

    const [entry] = this.authQueue.splice(index, 1);
    if (!entry || entry.settled) {
      return false;
    }

    entry.settled = true;
    let callbackError: unknown;
    try {
      if (credentials === null) {
        entry.callback();
      } else {
        entry.callback(credentials.username, credentials.password);
      }
    } catch (err) {
      callbackError = err;
    } finally {
      this.emitChange('auth-responded', entry.snapshot.paneId);
    }

    if (callbackError !== undefined) {
      throw callbackError;
    }
    return true;
  }

  /**
   * Cancels all pending HTTP auth prompts for `paneId`, invoking each callback
   * with no arguments so Chromium never hangs waiting for a response.
   * Returns the number of cancelled requests.
   */
  cancelForPane(paneId: string): number {
    const removed = this.detachAuthForPane(paneId);
    if (removed.length === 0) {
      return 0;
    }

    let callbackError: unknown;
    try {
      this.settleCancelledEntries(removed);
    } catch (err) {
      callbackError = err;
    } finally {
      this.emitChange('auth-cancelled', paneId);
    }

    if (callbackError !== undefined) {
      throw callbackError;
    }
    return removed.length;
  }

  /**
   * Cancels every pending HTTP auth prompt across all panes.
   */
  cancelAllAuth(): number {
    if (this.authQueue.length === 0) {
      return 0;
    }
    const removed = this.authQueue.splice(0, this.authQueue.length);

    let callbackError: unknown;
    try {
      this.settleCancelledEntries(removed);
    } catch (err) {
      callbackError = err;
    } finally {
      this.emitChange('auth-cancelled');
    }

    if (callbackError !== undefined) {
      throw callbackError;
    }
    return removed.length;
  }

  getActiveAuthPrompt(): HttpAuthPromptSnapshot | null {
    const head = this.authQueue[0];
    return head ? cloneAuthPrompt(head.snapshot) : null;
  }

  getPendingAuthPrompts(paneId?: string): HttpAuthPromptSnapshot[] {
    if (paneId === undefined) {
      return this.authQueue.map((entry) => cloneAuthPrompt(entry.snapshot));
    }
    return this.authQueue
      .filter((entry) => entry.snapshot.paneId === paneId)
      .map((entry) => cloneAuthPrompt(entry.snapshot));
  }

  /**
   * Releases all resilience state, hover state, and pending HTTP auth callbacks
   * associated with `paneId` (for pane close / teardown).
   */
  clearPane(paneId: string): boolean {
    const hadPane = this.panes.delete(paneId);
    const hadHover = this.clearHoverInternal(paneId);
    const hadActive = this.activePaneId === paneId;
    if (hadActive) {
      this.activePaneId = null;
    }
    const removedAuth = this.detachAuthForPane(paneId);

    const changed = hadPane || hadHover || hadActive || removedAuth.length > 0;
    if (!changed) {
      return false;
    }

    let callbackError: unknown;
    try {
      this.settleCancelledEntries(removedAuth);
    } catch (err) {
      callbackError = err;
    } finally {
      this.emitChange('pane-cleared', paneId);
    }

    if (callbackError !== undefined) {
      throw callbackError;
    }
    return true;
  }

  /**
   * Tears down the manager: cancels all pending auth callbacks, clears all pane
   * state, notifies listeners once, and removes all listeners.
   */
  dispose(): void {
    const removedAuth = this.authQueue.splice(0, this.authQueue.length);
    this.panes.clear();
    this.activePaneId = null;
    this.activeHover = null;

    let callbackError: unknown;
    try {
      this.settleCancelledEntries(removedAuth);
    } catch (err) {
      callbackError = err;
    } finally {
      this.emitChange('disposed');
      this.listeners.clear();
    }

    if (callbackError !== undefined) {
      throw callbackError;
    }
  }

  private ensurePane(paneId: string): InternalPaneState {
    let state = this.panes.get(paneId);
    if (!state) {
      state = {
        paneId,
        url: '',
        loadError: null,
        securityState: 'internal',
        certificateInfo: null,
        loadProgress: 0,
        hoverUrl: null,
      };
      this.panes.set(paneId, state);
    }
    return state;
  }

  private clonePaneState(state: InternalPaneState): PaneResilienceSnapshot {
    return {
      paneId: state.paneId,
      url: state.url,
      loadError: cloneErrorSnapshot(state.loadError),
      securityState: state.securityState,
      certificateInfo: cloneCertificateInfo(state.certificateInfo),
      loadProgress: state.loadProgress,
      hoverUrl: state.hoverUrl,
    };
  }

  private clearHoverInternal(paneId?: string): boolean {
    let changed = false;
    if (paneId === undefined) {
      if (this.activeHover !== null) {
        this.activeHover = null;
        changed = true;
      }
      for (const state of this.panes.values()) {
        if (state.hoverUrl !== null) {
          state.hoverUrl = null;
          changed = true;
        }
      }
      return changed;
    }

    const state = this.panes.get(paneId);
    if (state && state.hoverUrl !== null) {
      state.hoverUrl = null;
      changed = true;
    }
    if (this.activeHover?.paneId === paneId) {
      this.activeHover = null;
      changed = true;
    }
    return changed;
  }

  private detachAuthForPane(paneId: string): PendingHttpAuthEntry[] {
    const removed: PendingHttpAuthEntry[] = [];
    for (let i = this.authQueue.length - 1; i >= 0; i -= 1) {
      const entry = this.authQueue[i];
      if (entry && entry.snapshot.paneId === paneId) {
        this.authQueue.splice(i, 1);
        removed.unshift(entry);
      }
    }
    return removed;
  }

  private settleCancelledEntries(entries: PendingHttpAuthEntry[]): void {
    let firstError: unknown;
    let hasError = false;
    for (const entry of entries) {
      if (entry.settled) continue;
      entry.settled = true;
      try {
        entry.callback();
      } catch (err) {
        if (!hasError) {
          firstError = err;
          hasError = true;
        }
      }
    }
    if (hasError) {
      throw firstError;
    }
  }

  private emitChange(reason: PaneResilienceChangeReason, paneId?: string): void {
    if (this.listeners.size === 0) return;
    const event: PaneResilienceChangeEvent = {
      reason,
      snapshot: this.getSnapshot(),
    };
    if (paneId !== undefined) {
      event.paneId = paneId;
    }
    for (const listener of [...this.listeners]) {
      listener(event);
    }
  }
}
