/**
 * Persistent per-origin site permissions store for Tilde.
 *
 * Persists per-origin permission decisions (`allow` / `deny`; `ask` is the
 * default state and clears any persisted override) to `<userData>/permissions.json`
 * using:
 * - Atomic sibling temp-file + fsync + rename writes via `atomic-fs.ts`
 * - `TILDE_DATA_DIR` override support for isolated tests and smoke checks
 * - Strict schema validation with corrupt-file quarantine
 * - Deterministic origin normalization (`protocol://host[:port]`)
 */

import * as path from 'node:path';
import {
  quarantineCorruptFileSync,
  readJsonFileSync,
  resolveDataDir,
  writeJsonAtomicSync,
  type DataDirOptions,
} from './atomic-fs';

export const PERMISSIONS_FILE_NAME = 'permissions.json';
export const PERMISSIONS_SCHEMA_VERSION = 1 as const;

export type SitePermissionType =
  | 'camera'
  | 'microphone'
  | 'notifications'
  | 'geolocation'
  | 'clipboard'
  | 'media'
  | 'midi'
  | 'pointerLock'
  | 'fullscreen';

export const SITE_PERMISSION_TYPES: readonly SitePermissionType[] = [
  'camera',
  'microphone',
  'notifications',
  'geolocation',
  'clipboard',
  'media',
  'midi',
  'pointerLock',
  'fullscreen',
] as const;

export type PermissionDecision = 'allow' | 'deny' | 'ask';

export interface SitePermissionRule {
  origin: string;
  permission: SitePermissionType;
  decision: PermissionDecision;
  updatedAt: number;
}

export type PermissionsChangeListener = (rules: SitePermissionRule[]) => void;

export interface PermissionsStoreOptions extends DataDirOptions {
  /** Override exact permissions JSON file path. */
  filePath?: string;
  /** Move corrupt JSON files aside to `*.corrupt.<ts>` on load (default: true). */
  quarantineCorrupt?: boolean;
  /** Clock function for timestamps (defaults to `Date.now`). */
  now?: () => number;
  /** Optional diagnostic logger. */
  log?: (message: string) => void;
}

interface PersistedPermissionsFile {
  version: typeof PERMISSIONS_SCHEMA_VERSION;
  savedAt: number;
  rules: SitePermissionRule[];
}

const VALID_PERMISSIONS = new Set<string>(SITE_PERMISSION_TYPES);
const VALID_DECISIONS = new Set<string>(['allow', 'deny', 'ask']);
const OPAQUE_ORIGIN_SCHEMES = new Set([
  'about:',
  'data:',
  'javascript:',
  'view-source:',
  'mailto:',
  'tel:',
]);
const STANDARD_WEB_SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function isSitePermissionType(value: unknown): value is SitePermissionType {
  return typeof value === 'string' && VALID_PERMISSIONS.has(value);
}

export function isPermissionDecision(value: unknown): value is PermissionDecision {
  return typeof value === 'string' && VALID_DECISIONS.has(value);
}

/**
 * Normalizes a URL or origin string into canonical `protocol://host[:port]` form.
 *
 * - Lowercases scheme and hostname.
 * - Strips default ports (`:80` for http/ws, `:443` for https/wss) while preserving
 *   non-default ports and IPv6 brackets.
 * - Strips credentials, paths, query strings, and fragments.
 * - Unwraps `blob:` origins and normalizes `file://` URLs to `file://`.
 * - Returns `null` for opaque or invalid inputs (`about:blank`, `data:`, `null`, etc.).
 */
export function normalizeOrigin(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  const protocol = parsed.protocol.toLowerCase();
  if (OPAQUE_ORIGIN_SCHEMES.has(protocol)) {
    return null;
  }

  if (protocol === 'blob:') {
    if (parsed.origin && parsed.origin !== 'null') {
      return normalizeOrigin(parsed.origin);
    }
    return null;
  }

  if (protocol === 'file:') {
    return 'file://';
  }

  if (STANDARD_WEB_SCHEMES.has(protocol)) {
    if (!parsed.hostname) return null;
    if (!parsed.origin || parsed.origin === 'null') return null;
    return parsed.origin;
  }

  // Hierarchical non-web schemes (e.g. `chrome-extension://<id>`).
  if (trimmed.includes('://') && parsed.hostname) {
    return `${protocol}//${parsed.host}`;
  }

  return null;
}

function makeRuleKey(origin: string, permission: SitePermissionType): string {
  return `${origin}\u0000${permission}`;
}

function cloneRule(rule: SitePermissionRule): SitePermissionRule {
  return {
    origin: rule.origin,
    permission: rule.permission,
    decision: rule.decision,
    updatedAt: rule.updatedAt,
  };
}

function compareRules(a: SitePermissionRule, b: SitePermissionRule): number {
  const originDiff = a.origin.localeCompare(b.origin);
  if (originDiff !== 0) return originDiff;
  return a.permission.localeCompare(b.permission);
}

export class PermissionsStore {
  readonly dataDir: string;
  readonly filePath: string;

  private readonly quarantineCorrupt: boolean;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly rules = new Map<string, SitePermissionRule>();
  private readonly listeners = new Set<PermissionsChangeListener>();

  constructor(options: PermissionsStoreOptions = {}) {
    if (options.filePath?.trim()) {
      this.filePath = path.resolve(options.filePath.trim());
      this.dataDir = path.dirname(this.filePath);
    } else {
      this.dataDir = resolveDataDir(options);
      this.filePath = path.join(this.dataDir, PERMISSIONS_FILE_NAME);
    }

    this.quarantineCorrupt = options.quarantineCorrupt ?? true;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((message) => console.log(`[tilde:permissions] ${message}`));

    this.loadFromDisk();
  }

  /**
   * Returns the stored decision for `(origin, permission)`, defaulting to `'ask'`.
   */
  getDecision(origin: string, permission: SitePermissionType): PermissionDecision {
    if (!isSitePermissionType(permission)) return 'ask';
    const normalized = normalizeOrigin(origin);
    if (!normalized) return 'ask';
    return this.rules.get(makeRuleKey(normalized, permission))?.decision ?? 'ask';
  }

  /**
   * Persists a decision for `(origin, permission)`.
   * Setting `'ask'` removes any stored override and reverts to the default prompt behavior.
   * Returns the stored rule when `'allow'`/`'deny'`, or `null` when cleared or invalid.
   */
  setDecision(
    origin: string,
    permission: SitePermissionType,
    decision: PermissionDecision,
  ): SitePermissionRule | null {
    if (!isSitePermissionType(permission) || !isPermissionDecision(decision)) {
      return null;
    }

    const normalized = normalizeOrigin(origin);
    if (!normalized) {
      this.log(`ignoring permission rule for invalid origin: ${JSON.stringify(origin)}`);
      return null;
    }

    const key = makeRuleKey(normalized, permission);
    const existing = this.rules.get(key);

    if (decision === 'ask') {
      if (!existing) return null;
      this.rules.delete(key);
      this.persistNow();
      this.emitChange();
      return null;
    }

    if (existing && existing.decision === decision) {
      return cloneRule(existing);
    }

    const nextRule: SitePermissionRule = {
      origin: normalized,
      permission,
      decision,
      updatedAt: this.now(),
    };
    this.rules.set(key, nextRule);
    this.persistNow();
    this.emitChange();
    return cloneRule(nextRule);
  }

  /**
   * Lists all persisted permission rules, sorted deterministically by origin then permission.
   */
  listRules(): SitePermissionRule[] {
    return Array.from(this.rules.values(), cloneRule).sort(compareRules);
  }

  /**
   * Lists all persisted permission rules for a single origin (after origin normalization).
   */
  listForOrigin(origin: string): SitePermissionRule[] {
    const normalized = normalizeOrigin(origin);
    if (!normalized) return [];
    const matched: SitePermissionRule[] = [];
    for (const rule of this.rules.values()) {
      if (rule.origin === normalized) {
        matched.push(cloneRule(rule));
      }
    }
    return matched.sort(compareRules);
  }

  /**
   * Clears all persisted rules for `origin`. Returns the number of rules removed.
   */
  clearOrigin(origin: string): number {
    const normalized = normalizeOrigin(origin);
    if (!normalized) return 0;

    let removed = 0;
    for (const [key, rule] of this.rules.entries()) {
      if (rule.origin === normalized) {
        this.rules.delete(key);
        removed += 1;
      }
    }

    if (removed > 0) {
      this.persistNow();
      this.emitChange();
    }
    return removed;
  }

  /**
   * Clears all persisted permission rules across all origins. Returns the number of rules removed.
   */
  clearAll(): number {
    const removed = this.rules.size;
    if (removed === 0) return 0;
    this.rules.clear();
    this.persistNow();
    this.emitChange();
    return removed;
  }

  /**
   * Subscribes to permission rule changes. Returns an idempotent unsubscribe callback.
   */
  onChange(listener: PermissionsChangeListener): () => void {
    this.listeners.add(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.listeners.delete(listener);
    };
  }

  /** Releases in-memory listeners. */
  dispose(): void {
    this.listeners.clear();
  }

  private loadFromDisk(): void {
    const result = readJsonFileSync<unknown>(this.filePath, {
      quarantineCorrupt: this.quarantineCorrupt,
      log: this.log,
    });
    if (!result.ok) {
      return;
    }

    const parsed = result.data;
    if (
      !isRecord(parsed) ||
      parsed.version !== PERMISSIONS_SCHEMA_VERSION ||
      !Array.isArray(parsed.rules)
    ) {
      this.log(`invalid schema in ${this.filePath}; resetting permissions store`);
      if (this.quarantineCorrupt) {
        quarantineCorruptFileSync(this.filePath, this.log);
      }
      return;
    }

    const fallbackTimestamp = isFiniteNumber(parsed.savedAt) ? parsed.savedAt : this.now();

    for (const rawRule of parsed.rules) {
      if (!isRecord(rawRule)) continue;
      if (typeof rawRule.origin !== 'string') continue;
      const normalized = normalizeOrigin(rawRule.origin);
      if (!normalized) continue;
      if (!isSitePermissionType(rawRule.permission)) continue;
      if (rawRule.decision !== 'allow' && rawRule.decision !== 'deny') continue;

      const updatedAt = isFiniteNumber(rawRule.updatedAt) ? rawRule.updatedAt : fallbackTimestamp;
      const key = makeRuleKey(normalized, rawRule.permission);
      const existing = this.rules.get(key);
      if (!existing || updatedAt >= existing.updatedAt) {
        this.rules.set(key, {
          origin: normalized,
          permission: rawRule.permission,
          decision: rawRule.decision,
          updatedAt,
        });
      }
    }
  }

  private persistNow(): void {
    const payload: PersistedPermissionsFile = {
      version: PERMISSIONS_SCHEMA_VERSION,
      savedAt: this.now(),
      rules: this.listRules(),
    };
    writeJsonAtomicSync(this.filePath, payload);
  }

  private emitChange(): void {
    if (this.listeners.size === 0) return;
    const snapshot = this.listRules();
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(snapshot.map(cloneRule));
      } catch (error) {
        this.log(`onChange listener threw: ${String(error)}`);
      }
    }
  }
}

export function createPermissionsStore(options?: PermissionsStoreOptions): PermissionsStore {
  return new PermissionsStore(options);
}
