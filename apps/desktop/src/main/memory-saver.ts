/**
 * Pure, zero-dependency Idle-Pane Memory Saver eligibility and scheduler engine.
 *
 * Decides which idle background panes can safely be discarded/slept to reclaim
 * renderer memory, supports domain exclusions and manual force-sleep, and
 * provides an injectable-clock/timer periodic scheduler with clean teardown.
 */

export interface MemorySaverConfig {
  enabled: boolean;
  idleTimeoutMinutes: number;
  excludedDomains: string[];
  neverSleepPinned: boolean;
  neverSleepAudible: boolean;
}

export interface SleepCandidatePane {
  paneId: string;
  tabId: string;
  url: string;
  isActivePane: boolean;
  isVisibleInActiveTab: boolean;
  isAudible: boolean;
  isPinnedTab: boolean;
  isLoading: boolean;
  isSleeping: boolean;
  hasDevTools: boolean;
  isFloating: boolean;
  lastActiveAt: number;
}

export interface SleepEligibilityOptions {
  force?: boolean;
}

export type TimerHandle = unknown;

export interface MemorySaverSchedulerTimer {
  setInterval(callback: () => void, intervalMs: number): TimerHandle;
  clearInterval(handle: TimerHandle): void;
}

export interface MemorySaverSchedulerOptions {
  config: MemorySaverConfig;
  getCandidatePanes: () => readonly SleepCandidatePane[];
  onSleepPanes: (paneIds: string[]) => void;
  /** Periodic sweep interval in milliseconds. Defaults to 60_000 (1 minute). */
  sweepIntervalMs?: number;
  /** Injectable clock returning epoch milliseconds. Defaults to `Date.now`. */
  now?: () => number;
  /** Injectable interval timer implementation. Defaults to global timers. */
  timer?: MemorySaverSchedulerTimer;
}

export const DEFAULT_MEMORY_SAVER_SWEEP_INTERVAL_MS = 60_000;

export const DEFAULT_MEMORY_SAVER_CONFIG: Readonly<MemorySaverConfig> = Object.freeze({
  enabled: false,
  idleTimeoutMinutes: 30,
  excludedDomains: [],
  neverSleepPinned: true,
  neverSleepAudible: true,
});

const MS_PER_MINUTE = 60_000;

function normalizeHostname(rawHost: string): string {
  return rawHost.trim().toLowerCase().replace(/\.+$/, '');
}

function parseHttpHostname(url: string): string | null {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    const host = normalizeHostname(parsed.hostname);
    return host.length > 0 ? host : null;
  } catch {
    return null;
  }
}

interface ParsedDomainRule {
  wildcardSubdomainsOnly: boolean;
  domain: string;
}

function parseExcludedDomainRule(rawRule: string): ParsedDomainRule | null {
  if (typeof rawRule !== 'string') return null;
  const trimmed = rawRule.trim().toLowerCase();
  if (!trimmed || /\s/.test(trimmed)) return null;

  // Accept full HTTP(S) URLs gracefully by extracting their hostname.
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    const host = parseHttpHostname(trimmed);
    return host ? { wildcardSubdomainsOnly: false, domain: host } : null;
  }

  let wildcardSubdomainsOnly = false;
  let candidate = trimmed;

  if (candidate.startsWith('*.')) {
    wildcardSubdomainsOnly = true;
    candidate = candidate.slice(2);
  }

  // Reject additional wildcards, scheme delimiters, paths, or empty hostnames.
  if (
    !candidate ||
    candidate.includes('*') ||
    candidate.includes('/') ||
    candidate.includes(':')
  ) {
    return null;
  }

  const domain = candidate.replace(/\.+$/, '');
  if (!domain || domain.startsWith('.') || domain.includes('..')) {
    return null;
  }

  return { wildcardSubdomainsOnly, domain };
}

/**
 * Checks whether an HTTP(S) URL matches any domain exclusion rule.
 *
 * Supported patterns:
 * - Exact host / apex-with-subdomains: `docs.google.com` matches `docs.google.com`
 *   (and subdomains such as `sub.docs.google.com`); `example.com` matches both
 *   `example.com` and `sub.example.com`.
 * - Wildcard prefix: `*.slack.com` matches subdomains such as `app.slack.com`
 *   and `a.b.slack.com` (not bare `slack.com` or look-alike hosts).
 *
 * Non-HTTP(S) and malformed URLs safely return `false`.
 */
export function matchesExcludedDomain(
  url: string,
  excludedDomains: readonly string[],
): boolean {
  if (!Array.isArray(excludedDomains) || excludedDomains.length === 0) {
    return false;
  }

  const host = parseHttpHostname(url);
  if (!host) return false;

  for (const rawRule of excludedDomains) {
    const rule = parseExcludedDomainRule(rawRule);
    if (!rule) continue;

    if (rule.wildcardSubdomainsOnly) {
      if (host.endsWith(`.${rule.domain}`)) {
        return true;
      }
    } else if (host === rule.domain || host.endsWith(`.${rule.domain}`)) {
      return true;
    }
  }

  return false;
}

function isProtectedInternalUrl(url: string): boolean {
  if (typeof url !== 'string') return true;
  const normalized = url.trim().toLowerCase();
  if (!normalized) return true;
  return (
    normalized === 'about:blank' ||
    normalized.startsWith('about:') ||
    normalized.startsWith('chrome-extension:') ||
    normalized.startsWith('devtools:')
  );
}

/**
 * Determines whether a single pane is eligible to be put to sleep.
 *
 * Hard protections (always skipped, even when `force` is true):
 * - Already sleeping (`isSleeping`)
 * - Currently focused pane (`isActivePane`)
 * - Actively loading (`isLoading`)
 * - Protected internal URLs (`about:blank` / `about:`, `chrome-extension:`, `devtools:`)
 * - DevTools attached (`hasDevTools`)
 * - Excluded by `config.excludedDomains`
 * - Audible when `config.neverSleepAudible` is true
 * - Pinned tab when `config.neverSleepPinned` is true
 *
 * Visibility & idle-threshold protections (bypassed when `options.force` is true):
 * - Visible in the active tab (`isVisibleInActiveTab`, for non-active panes)
 * - Automatic memory saver enabled (`config.enabled === true`)
 * - Idle duration >= `config.idleTimeoutMinutes * 60_000`
 */
export function isPaneEligibleToSleep(
  pane: SleepCandidatePane,
  config: MemorySaverConfig,
  nowMs: number,
  options?: SleepEligibilityOptions,
): boolean {
  const force = options?.force === true;

  if (pane.isSleeping) return false;
  if (pane.isActivePane) return false;
  if (pane.isVisibleInActiveTab && !force) return false;
  if (pane.isLoading) return false;
  if (pane.hasDevTools) return false;
  if (isProtectedInternalUrl(pane.url)) return false;
  if (matchesExcludedDomain(pane.url, config.excludedDomains)) return false;
  if (config.neverSleepAudible && pane.isAudible) return false;
  if (config.neverSleepPinned && pane.isPinnedTab) return false;

  if (!force) {
    if (!config.enabled) return false;
    if (
      !Number.isFinite(nowMs) ||
      !Number.isFinite(pane.lastActiveAt) ||
      !Number.isFinite(config.idleTimeoutMinutes) ||
      config.idleTimeoutMinutes <= 0
    ) {
      return false;
    }
    const idleMs = nowMs - pane.lastActiveAt;
    const thresholdMs = config.idleTimeoutMinutes * MS_PER_MINUTE;
    if (idleMs < thresholdMs) return false;
  }

  return true;
}

/**
 * Selects all panes eligible to be put to sleep, ordered from least-recently
 * active to most-recently active (preserving input order on ties) and
 * deduplicated by `paneId`. Never mutates the input array.
 */
export function selectPanesToSleep(
  panes: readonly SleepCandidatePane[],
  config: MemorySaverConfig,
  nowMs: number,
  options?: SleepEligibilityOptions,
): SleepCandidatePane[] {
  const seen = new Set<string>();
  const eligible: SleepCandidatePane[] = [];

  for (const pane of panes) {
    if (seen.has(pane.paneId)) continue;
    if (isPaneEligibleToSleep(pane, config, nowMs, options)) {
      seen.add(pane.paneId);
      eligible.push(pane);
    }
  }

  eligible.sort((a, b) => a.lastActiveAt - b.lastActiveAt);
  return eligible;
}

function cloneConfig(config: MemorySaverConfig): MemorySaverConfig {
  return {
    enabled: Boolean(config.enabled),
    idleTimeoutMinutes: config.idleTimeoutMinutes,
    excludedDomains: Array.isArray(config.excludedDomains)
      ? [...config.excludedDomains]
      : [],
    neverSleepPinned: Boolean(config.neverSleepPinned),
    neverSleepAudible: Boolean(config.neverSleepAudible),
  };
}

function normalizeSweepIntervalMs(rawIntervalMs: number | undefined): number {
  if (
    typeof rawIntervalMs !== 'number' ||
    !Number.isFinite(rawIntervalMs) ||
    rawIntervalMs <= 0
  ) {
    return DEFAULT_MEMORY_SAVER_SWEEP_INTERVAL_MS;
  }
  return Math.max(1, Math.floor(rawIntervalMs));
}

const DEFAULT_TIMER: MemorySaverSchedulerTimer = {
  setInterval(callback: () => void, intervalMs: number): TimerHandle {
    return globalThis.setInterval(callback, intervalMs);
  },
  clearInterval(handle: TimerHandle): void {
    globalThis.clearInterval(handle as ReturnType<typeof globalThis.setInterval>);
  },
};

/**
 * Periodic Idle-Pane Memory Saver scheduler with injectable clock and timers.
 *
 * Only holds an active interval timer when both started and `config.enabled`
 * is true; `stop()` and `dispose()` guarantee zero dangling timers.
 */
export class MemorySaverScheduler {
  private config: MemorySaverConfig;
  private readonly getCandidatePanes: () => readonly SleepCandidatePane[];
  private readonly onSleepPanes: (paneIds: string[]) => void;
  private readonly sweepIntervalMs: number;
  private readonly now: () => number;
  private readonly timer: MemorySaverSchedulerTimer;

  private hasActiveTimer: boolean;
  private timerHandle: TimerHandle | undefined;
  private started: boolean;
  private disposed: boolean;
  private sweeping: boolean;

  constructor(options: MemorySaverSchedulerOptions) {
    this.config = cloneConfig(options.config);
    this.getCandidatePanes = options.getCandidatePanes;
    this.onSleepPanes = options.onSleepPanes;
    this.sweepIntervalMs = normalizeSweepIntervalMs(options.sweepIntervalMs);
    this.now = options.now ?? (() => Date.now());
    this.timer = options.timer ?? DEFAULT_TIMER;

    this.hasActiveTimer = false;
    this.timerHandle = undefined;
    this.started = false;
    this.disposed = false;
    this.sweeping = false;
  }

  getConfig(): MemorySaverConfig {
    return cloneConfig(this.config);
  }

  getSweepIntervalMs(): number {
    return this.sweepIntervalMs;
  }

  isRunning(): boolean {
    return this.hasActiveTimer;
  }

  isStarted(): boolean {
    return this.started && !this.disposed;
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  start(): void {
    if (this.disposed) return;
    this.started = true;
    this.syncTimer();
  }

  stop(): void {
    this.started = false;
    this.clearTimer();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.started = false;
    this.clearTimer();
  }

  updateConfig(nextConfig: MemorySaverConfig): void {
    if (this.disposed) return;
    this.config = cloneConfig(nextConfig);
    this.syncTimer();
  }

  sweepNow(options?: SleepEligibilityOptions): string[] {
    if (this.disposed || this.sweeping) {
      return [];
    }

    const force = options?.force === true;
    if (!force && !this.config.enabled) {
      return [];
    }

    const candidates = this.getCandidatePanes();
    const eligible = selectPanesToSleep(candidates, this.config, this.now(), options);
    const paneIds = eligible.map((pane) => pane.paneId);

    if (paneIds.length > 0) {
      this.sweeping = true;
      try {
        this.onSleepPanes(paneIds);
      } finally {
        this.sweeping = false;
      }
    }

    return paneIds;
  }

  private syncTimer(): void {
    const shouldRun = !this.disposed && this.started && this.config.enabled;
    if (shouldRun && !this.hasActiveTimer) {
      this.timerHandle = this.timer.setInterval(() => {
        this.sweepNow();
      }, this.sweepIntervalMs);
      this.hasActiveTimer = true;
    } else if (!shouldRun && this.hasActiveTimer) {
      this.clearTimer();
    }
  }

  private clearTimer(): void {
    if (!this.hasActiveTimer) return;
    const handle = this.timerHandle;
    this.hasActiveTimer = false;
    this.timerHandle = undefined;
    this.timer.clearInterval(handle);
  }
}
