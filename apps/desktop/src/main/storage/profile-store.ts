/**
 * Persistent browser profile registry and per-profile storage/session resolver for Tilde.
 *
 * Persists `<rootDataDir>/profiles.json` atomically via `atomic-fs.ts` with:
 * - Zero external dependencies (works identically in Electron main and pure Node.js tests)
 * - Clean `TILDE_DATA_DIR` / `resolveDataDir()` support
 * - Guaranteed non-deletable default profile (`{ id: 'default', name: 'Personal', icon: 'user', isDefault: true }`)
 * - Backward-compatible default profile storage (`resolveProfileDataDir(rootDataDir, 'default') === rootDataDir`)
 * - Strict path-traversal validation for non-default profile data directories and session partitions
 * - Corrupt-file quarantine (`profiles.json.corrupt.<stamp>`) with safe recovery to defaults
 */

import * as path from 'node:path';
import {
  quarantineCorruptFileSync,
  readJsonFileSync,
  resolveDataDir,
  writeJsonAtomicSync,
  type DataDirOptions,
} from './atomic-fs';

export const PROFILES_FILE_NAME = 'profiles.json';
export const PROFILES_DIR_NAME = 'profiles';
export const PROFILES_SCHEMA_VERSION = 1 as const;
export const DEFAULT_PROFILE_ID = 'default';
export const DEFAULT_PROFILE_NAME = 'Personal';
export const DEFAULT_PROFILE_ICON = 'user';
export const PROFILE_PARTITION_PREFIX = 'persist:profile-';
export const MAX_PROFILE_NAME_LENGTH = 128;
export const MAX_PROFILE_ICON_LENGTH = 64;
export const MAX_PROFILE_ID_LENGTH = 64;

const UNSAFE_PROFILE_ID_RE = /[\\/]|^\.\.?$|\0/;
const SLUG_BASE_MAX_LENGTH = 48;

export interface ProfileRecord {
  id: string;
  name: string;
  icon: string;
  isDefault: boolean;
}

export interface CreateProfileInput {
  name: string;
  icon?: string;
}

export interface UpdateProfileInput {
  name?: string;
  icon?: string;
}

export interface ProfilesSnapshot {
  profiles: ProfileRecord[];
  lastActiveProfileId: string;
}

export type ProfileChangeListener = (
  next: ProfilesSnapshot,
  previous: ProfilesSnapshot,
) => void;

export interface ProfileStoreOptions extends DataDirOptions {
  /** Override the exact file path instead of `<rootDataDir>/profiles.json`. */
  filePath?: string;
  /** Move corrupt profiles files aside to `*.corrupt.<ts>` on load (default: true). */
  quarantineCorrupt?: boolean;
  /** Optional diagnostic logger. */
  log?: (message: string) => void;
}

interface PersistedProfilesFile {
  version: typeof PROFILES_SCHEMA_VERSION;
  lastActiveProfileId: string;
  profiles: ProfileRecord[];
}

export const DEFAULT_PROFILE: Readonly<ProfileRecord> = Object.freeze({
  id: DEFAULT_PROFILE_ID,
  name: DEFAULT_PROFILE_NAME,
  icon: DEFAULT_PROFILE_ICON,
  isDefault: true,
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cloneProfile(profile: ProfileRecord): ProfileRecord {
  return {
    id: profile.id,
    name: profile.name,
    icon: profile.icon,
    isDefault: profile.isDefault,
  };
}

function cloneSnapshot(snapshot: ProfilesSnapshot): ProfilesSnapshot {
  return {
    profiles: snapshot.profiles.map(cloneProfile),
    lastActiveProfileId: snapshot.lastActiveProfileId,
  };
}

function defaultSnapshot(): ProfilesSnapshot {
  return {
    profiles: [cloneProfile(DEFAULT_PROFILE)],
    lastActiveProfileId: DEFAULT_PROFILE_ID,
  };
}

function snapshotsEqual(a: ProfilesSnapshot, b: ProfilesSnapshot): boolean {
  if (a.lastActiveProfileId !== b.lastActiveProfileId) return false;
  if (a.profiles.length !== b.profiles.length) return false;
  for (let i = 0; i < a.profiles.length; i += 1) {
    const left = a.profiles[i];
    const right = b.profiles[i];
    if (
      left.id !== right.id ||
      left.name !== right.name ||
      left.icon !== right.icon ||
      left.isDefault !== right.isDefault
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Returns `true` when `profileId` is a non-empty single path segment free of
 * separators, dot segments (`.` / `..`), NUL bytes, and surrounding whitespace.
 */
export function isSafeProfileId(profileId: unknown): profileId is string {
  if (typeof profileId !== 'string') return false;
  if (profileId.length === 0 || profileId.length > MAX_PROFILE_ID_LENGTH) return false;
  if (profileId !== profileId.trim()) return false;
  if (UNSAFE_PROFILE_ID_RE.test(profileId)) return false;
  if (path.basename(profileId) !== profileId) return false;
  return true;
}

/**
 * Validates `profileId` and throws if it is empty or fails path-traversal guards.
 */
export function assertSafeProfileId(profileId: string): string {
  if (!isSafeProfileId(profileId)) {
    throw new Error(`Invalid profile id "${String(profileId)}".`);
  }
  return profileId;
}

/**
 * Resolves the on-disk storage directory for `profileId` under `rootDataDir`.
 *
 * - `'default'` returns `rootDataDir` verbatim so existing `<userData>` files
 *   (`workspace.json`, `history.json`, `bookmarks.json`, `permissions.json`, `extensions/`)
 *   remain intact with zero migration loss.
 * - Non-default profiles resolve to `path.join(rootDataDir, 'profiles', safeProfileId)`
 *   with strict path-traversal rejection.
 */
export function resolveProfileDataDir(rootDataDir: string, profileId: string): string {
  if (typeof rootDataDir !== 'string' || rootDataDir.trim().length === 0) {
    throw new Error('rootDataDir must be a non-empty path.');
  }

  const safeProfileId = assertSafeProfileId(profileId);
  if (safeProfileId === DEFAULT_PROFILE_ID) {
    return rootDataDir;
  }

  const profilesRoot = path.join(rootDataDir, PROFILES_DIR_NAME);
  const targetDir = path.join(profilesRoot, safeProfileId);

  const resolvedRoot = path.resolve(profilesRoot);
  const resolvedTarget = path.resolve(targetDir);
  const relative = path.relative(resolvedRoot, resolvedTarget);
  if (
    !relative ||
    relative === '.' ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error(`Invalid profile id "${profileId}": path escapes profiles directory.`);
  }

  return targetDir;
}

/**
 * Resolves the Electron session partition string for `profileId`.
 *
 * - `'default'` returns `null` (meaning `session.defaultSession`).
 * - Non-default profiles return `'persist:profile-' + profileId`.
 */
export function resolveProfilePartition(profileId: string): string | null {
  const safeProfileId = assertSafeProfileId(profileId);
  if (safeProfileId === DEFAULT_PROFILE_ID) {
    return null;
  }
  return `${PROFILE_PARTITION_PREFIX}${safeProfileId}`;
}

/**
 * Converts a display name into a lowercase ASCII slug suitable for profile IDs.
 */
export function slugifyProfileName(name: string): string {
  const ascii = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  const slug = ascii
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_BASE_MAX_LENGTH)
    .replace(/-+$/g, '');
  return slug.length > 0 ? slug : 'profile';
}

function validateProfileName(name: unknown): string {
  if (typeof name !== 'string') {
    throw new Error('Profile name must be a string.');
  }
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    throw new Error('Profile name must not be empty.');
  }
  if (trimmed.length > MAX_PROFILE_NAME_LENGTH) {
    throw new Error(`Profile name must be at most ${MAX_PROFILE_NAME_LENGTH} characters.`);
  }
  return trimmed;
}

function validateProfileIcon(icon: unknown, allowEmptyFallback: boolean): string {
  if (icon === undefined) {
    return DEFAULT_PROFILE_ICON;
  }
  if (typeof icon !== 'string') {
    throw new Error('Profile icon must be a string.');
  }
  const trimmed = icon.trim();
  if (trimmed.length === 0) {
    if (allowEmptyFallback) {
      return DEFAULT_PROFILE_ICON;
    }
    throw new Error('Profile icon must not be empty.');
  }
  if (trimmed.length > MAX_PROFILE_ICON_LENGTH) {
    throw new Error(`Profile icon must be at most ${MAX_PROFILE_ICON_LENGTH} characters.`);
  }
  return trimmed;
}

function normalizePersistedName(value: unknown, fallback: string | null): string | null {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (trimmed.length === 0) return fallback;
  return trimmed.slice(0, MAX_PROFILE_NAME_LENGTH);
}

function normalizePersistedIcon(value: unknown): string {
  if (typeof value !== 'string') return DEFAULT_PROFILE_ICON;
  const trimmed = value.trim();
  if (trimmed.length === 0) return DEFAULT_PROFILE_ICON;
  return trimmed.slice(0, MAX_PROFILE_ICON_LENGTH);
}

/**
 * Defensively normalizes an arbitrary persisted object into a valid `ProfilesSnapshot`,
 * always guaranteeing the default `'Personal'` profile exists and `lastActiveProfileId`
 * points to an existing profile.
 */
export function normalizeProfilesData(raw: unknown): ProfilesSnapshot {
  if (!isRecord(raw)) {
    return defaultSnapshot();
  }

  const rawProfiles = Array.isArray(raw.profiles) ? raw.profiles : [];
  const seen = new Set<string>();
  const normalized: ProfileRecord[] = [];

  for (const item of rawProfiles) {
    if (!isRecord(item)) continue;
    if (!isSafeProfileId(item.id)) continue;
    if (seen.has(item.id)) continue;

    const isDefault = item.id === DEFAULT_PROFILE_ID;
    const name = normalizePersistedName(item.name, isDefault ? DEFAULT_PROFILE_NAME : null);
    if (!name) continue;

    seen.add(item.id);
    normalized.push({
      id: item.id,
      name,
      icon: normalizePersistedIcon(item.icon),
      isDefault,
    });
  }

  if (!seen.has(DEFAULT_PROFILE_ID)) {
    normalized.unshift(cloneProfile(DEFAULT_PROFILE));
    seen.add(DEFAULT_PROFILE_ID);
  }

  const candidateActive =
    typeof raw.lastActiveProfileId === 'string' && seen.has(raw.lastActiveProfileId)
      ? raw.lastActiveProfileId
      : DEFAULT_PROFILE_ID;

  return {
    profiles: normalized,
    lastActiveProfileId: candidateActive,
  };
}

export class ProfileStore {
  readonly dataDir: string;
  readonly filePath: string;

  private readonly quarantineCorrupt: boolean;
  private readonly log?: (message: string) => void;
  private readonly listeners = new Set<ProfileChangeListener>();
  private state: ProfilesSnapshot;

  constructor(options: ProfileStoreOptions = {}) {
    if (options.filePath?.trim()) {
      this.filePath = path.resolve(options.filePath.trim());
      this.dataDir = path.dirname(this.filePath);
    } else {
      this.dataDir = resolveDataDir(options);
      this.filePath = path.join(this.dataDir, PROFILES_FILE_NAME);
    }

    this.quarantineCorrupt = options.quarantineCorrupt ?? true;
    this.log = options.log;
    this.state = this.readFromDisk();
  }

  /** Returns defensive clones of all profiles. */
  list(): ProfileRecord[] {
    return this.state.profiles.map(cloneProfile);
  }

  /** Returns a defensive clone of the profile matching `id`, or `null` if not found. */
  get(id: string): ProfileRecord | null {
    const found = this.state.profiles.find((profile) => profile.id === id);
    return found ? cloneProfile(found) : null;
  }

  /** Returns the ID of the last active profile (always an existing profile ID). */
  getLastActiveProfileId(): string {
    return this.state.lastActiveProfileId;
  }

  /**
   * Updates the last active profile ID, persisting atomically and notifying listeners if changed.
   * Throws if `id` does not correspond to an existing profile.
   */
  setLastActiveProfileId(id: string): string {
    if (!this.state.profiles.some((profile) => profile.id === id)) {
      throw new Error(`Profile "${String(id)}" does not exist.`);
    }

    const previous = this.state;
    const next: ProfilesSnapshot = {
      profiles: previous.profiles.map(cloneProfile),
      lastActiveProfileId: id,
    };
    this.state = next;
    this.persistSync(next);

    if (!snapshotsEqual(previous, next)) {
      this.notify(next, previous);
    }
    return next.lastActiveProfileId;
  }

  /**
   * Creates a new non-default profile with a collision-safe slug ID, persists atomically,
   * and notifies change listeners.
   */
  create(input: CreateProfileInput): ProfileRecord {
    if (!isRecord(input)) {
      throw new Error('Create profile input must be an object.');
    }

    const name = validateProfileName(input.name);
    const icon = validateProfileIcon(input.icon, true);
    const id = this.generateUniqueId(name);

    const created: ProfileRecord = {
      id,
      name,
      icon,
      isDefault: false,
    };

    const previous = this.state;
    const next: ProfilesSnapshot = {
      profiles: [...previous.profiles.map(cloneProfile), created],
      lastActiveProfileId: previous.lastActiveProfileId,
    };
    this.state = next;
    this.persistSync(next);
    this.notify(next, previous);

    return cloneProfile(created);
  }

  /**
   * Updates `name` and/or `icon` for an existing profile, persists atomically,
   * and notifies listeners if values changed.
   */
  update(id: string, patch: UpdateProfileInput): ProfileRecord {
    if (!isRecord(patch)) {
      throw new Error('Update profile patch must be an object.');
    }

    const index = this.state.profiles.findIndex((profile) => profile.id === id);
    if (index === -1) {
      throw new Error(`Profile "${String(id)}" does not exist.`);
    }

    const existing = this.state.profiles[index];
    const nextName = patch.name !== undefined ? validateProfileName(patch.name) : existing.name;
    const nextIcon =
      patch.icon !== undefined ? validateProfileIcon(patch.icon, false) : existing.icon;

    const updated: ProfileRecord = {
      id: existing.id,
      name: nextName,
      icon: nextIcon,
      isDefault: existing.id === DEFAULT_PROFILE_ID,
    };

    const previous = this.state;
    const nextProfiles = previous.profiles.map(cloneProfile);
    nextProfiles[index] = updated;
    const next: ProfilesSnapshot = {
      profiles: nextProfiles,
      lastActiveProfileId: previous.lastActiveProfileId,
    };

    this.state = next;
    this.persistSync(next);
    if (!snapshotsEqual(previous, next)) {
      this.notify(next, previous);
    }

    return cloneProfile(updated);
  }

  /**
   * Deletes a non-default profile by ID. Rejects `'default'` with an error.
   * Returns `true` if a profile was deleted, or `false` if no matching profile existed.
   * Resets `lastActiveProfileId` to `'default'` if the deleted profile was active.
   */
  delete(id: string): boolean {
    if (id === DEFAULT_PROFILE_ID) {
      throw new Error('Cannot delete the default profile.');
    }

    const index = this.state.profiles.findIndex((profile) => profile.id === id);
    if (index === -1) {
      return false;
    }

    const previous = this.state;
    const nextProfiles = previous.profiles
      .filter((profile) => profile.id !== id)
      .map(cloneProfile);
    const nextActive =
      previous.lastActiveProfileId === id ? DEFAULT_PROFILE_ID : previous.lastActiveProfileId;

    const next: ProfilesSnapshot = {
      profiles: nextProfiles,
      lastActiveProfileId: nextActive,
    };

    this.state = next;
    this.persistSync(next);
    this.notify(next, previous);
    return true;
  }

  /**
   * Re-reads `<rootDataDir>/profiles.json` from disk, quarantining corrupt files,
   * updates in-memory state, and notifies listeners if anything changed.
   */
  load(): ProfilesSnapshot {
    const previous = this.state;
    const next = this.readFromDisk();
    this.state = next;
    if (!snapshotsEqual(previous, next)) {
      this.notify(next, previous);
    }
    return cloneSnapshot(next);
  }

  /**
   * Subscribes to profile registry changes. Returns an idempotent unsubscribe function.
   */
  onChange(listener: ProfileChangeListener): () => void {
    this.listeners.add(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.listeners.delete(listener);
    };
  }

  /** Removes all change listeners. */
  dispose(): void {
    this.listeners.clear();
  }

  private generateUniqueId(name: string): string {
    const existingIds = new Set(this.state.profiles.map((profile) => profile.id));
    existingIds.add(DEFAULT_PROFILE_ID);

    const base = slugifyProfileName(name);
    if (!existingIds.has(base)) {
      return assertSafeProfileId(base);
    }

    let suffix = 2;
    while (existingIds.has(`${base}-${suffix}`)) {
      suffix += 1;
    }
    return assertSafeProfileId(`${base}-${suffix}`);
  }

  private readFromDisk(): ProfilesSnapshot {
    const result = readJsonFileSync<unknown>(this.filePath, {
      quarantineCorrupt: this.quarantineCorrupt,
      log: this.log,
    });
    if (!result.ok) {
      return defaultSnapshot();
    }

    if (!isRecord(result.data) || (result.data.profiles !== undefined && !Array.isArray(result.data.profiles))) {
      this.log?.(
        `[tilde:storage] invalid profiles root payload in ${this.filePath}; expected JSON object with profiles array`,
      );
      if (this.quarantineCorrupt) {
        quarantineCorruptFileSync(this.filePath, this.log);
      }
      return defaultSnapshot();
    }

    return normalizeProfilesData(result.data);
  }

  private persistSync(snapshot: ProfilesSnapshot): void {
    const payload: PersistedProfilesFile = {
      version: PROFILES_SCHEMA_VERSION,
      lastActiveProfileId: snapshot.lastActiveProfileId,
      profiles: snapshot.profiles.map(cloneProfile),
    };
    try {
      writeJsonAtomicSync(this.filePath, payload, { pretty: true });
    } catch (error) {
      this.log?.(`[tilde:storage] failed saving profiles to ${this.filePath}: ${String(error)}`);
      throw error;
    }
  }

  private notify(next: ProfilesSnapshot, previous: ProfilesSnapshot): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(cloneSnapshot(next), cloneSnapshot(previous));
      } catch (error) {
        this.log?.(`[tilde:storage] profiles onChange listener threw: ${String(error)}`);
      }
    }
  }
}

export function createProfileStore(options?: ProfileStoreOptions): ProfileStore {
  return new ProfileStore(options);
}
