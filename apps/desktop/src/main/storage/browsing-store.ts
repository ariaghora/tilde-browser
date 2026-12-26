/**
 * Browsing history, bookmarks, and frecency-ranked suggestion store for Tilde.
 *
 * Persists two independent atomic JSON files under `<userData>` (or `TILDE_DATA_DIR`):
 * - `history.json` (capped at 5,000 entries by default; debounced saves + `before-quit` flush)
 * - `bookmarks.json` (user-curated bookmarks; immediate atomic writes on every mutation)
 *
 * Exposes fast frecency-ranked `querySuggestions(query, openTargets, limit)` combining
 * open tabs/panes, bookmarks, and browsing history for both `⌘L` URL autocomplete and
 * `⌘K` command bar search.
 */

import * as crypto from 'node:crypto';
import * as path from 'node:path';
import {
  bindBeforeQuit,
  quarantineCorruptFileSync,
  readJsonFileSync,
  resolveDataDir,
  writeJsonAtomicSync,
  type BeforeQuitHost,
  type DataDirOptions,
} from './atomic-fs';

export const HISTORY_FILE_NAME = 'history.json';
export const BOOKMARKS_FILE_NAME = 'bookmarks.json';
export const BROWSING_SCHEMA_VERSION = 1 as const;
export const DEFAULT_MAX_HISTORY_ENTRIES = 5_000;
export const DEFAULT_HISTORY_SAVE_DEBOUNCE_MS = 300;
export const DEFAULT_SUGGESTION_LIMIT = 10;

const IGNORED_URL_SCHEMES = new Set([
  'about:',
  'data:',
  'javascript:',
  'blob:',
  'devtools:',
  'chrome:',
  'chrome-devtools:',
  'chrome-extension:',
  'view-source:',
]);

const TRACKABLE_URL_SCHEMES = new Set(['http:', 'https:', 'file:']);

const WORD_SEPARATORS = new Set([' ', '-', '_', '·', ':', '|', '—', '–', '(', ')', '[', ']']);
const PATH_SEPARATORS = new Set(['/', '.', '?', '&', '=', '#']);

const HOUR_MS = 3_600_000;
const HALF_LIFE_HOURS_BASE = 24 * 7; // 7-day decay
const HALF_LIFE_HOURS_RECENT = 6; // 6-hour immediate boost

const BOOKMARK_FRECENCY_BONUS = 120;
const OPEN_TARGET_FRECENCY_BONUS = 200;
const ACTIVE_OPEN_TARGET_FRECENCY_BONUS = 155;

export interface HistoryEntry {
  url: string;
  title: string;
  faviconUrl?: string;
  visitCount: number;
  lastVisitedAt: number;
}

export interface BookmarkEntry {
  id: string;
  url: string;
  title: string;
  folder: string;
  createdAt: number;
  faviconUrl?: string;
}

export type SuggestionKind = 'open-pane' | 'open-tab' | 'bookmark' | 'history';

export interface OpenSuggestionTarget {
  kind?: 'open-pane' | 'open-tab';
  paneId?: string;
  tabId?: string;
  url: string;
  title: string;
  faviconUrl?: string;
  isFloating?: boolean;
  isActive?: boolean;
  tabTitle?: string;
  group?: string;
}

export interface SuggestionItem {
  id: string;
  kind: SuggestionKind;
  url: string;
  title: string;
  subtitle: string;
  faviconUrl?: string;
  titleMatchIndices: number[];
  urlMatchIndices: number[];
  score: number;
  frecencyScore: number;
  matchScore: number;
  paneId?: string;
  tabId?: string;
  isFloating?: boolean;
  isActive?: boolean;
  bookmarkId?: string;
  folder?: string;
  isBookmarked?: boolean;
  visitCount?: number;
  lastVisitedAt?: number;
}

export interface RecordVisitInput {
  url: string;
  title?: string;
  faviconUrl?: string;
  visitedAt?: number;
}

export interface AddBookmarkInput {
  url: string;
  title?: string;
  folder?: string;
  faviconUrl?: string;
  id?: string;
  createdAt?: number;
}

export interface UpdateBookmarkPatch {
  url?: string;
  title?: string;
  folder?: string;
  faviconUrl?: string | null;
}

export interface BrowsingStoreOptions extends DataDirOptions {
  /** Override exact history JSON file path. */
  historyFilePath?: string;
  /** Override exact bookmarks JSON file path. */
  bookmarksFilePath?: string;
  /** Maximum number of persisted history entries (default: 5,000). */
  maxHistoryEntries?: number;
  /** Debounce delay in ms for history disk writes (default: 300). */
  historySaveDebounceMs?: number;
  /** Automatically flush pending history writes on `before-quit` (default: true). */
  autoBindBeforeQuit?: boolean;
  /** Optional EventEmitter-like host for `before-quit` (defaults to Electron `app`). */
  beforeQuitHost?: BeforeQuitHost | null;
  /** Move corrupt JSON files aside to `*.corrupt.<ts>` on load (default: true). */
  quarantineCorrupt?: boolean;
  /** Clock function for timestamps and frecency scoring (defaults to `Date.now`). */
  now?: () => number;
  /** Optional diagnostic logger. */
  log?: (message: string) => void;
}

interface PersistedHistoryFile {
  version: typeof BROWSING_SCHEMA_VERSION;
  savedAt: number;
  entries: HistoryEntry[];
}

interface PersistedBookmarksFile {
  version: typeof BROWSING_SCHEMA_VERSION;
  savedAt: number;
  bookmarks: BookmarkEntry[];
}

interface SearchIndexFields {
  urlKey: string;
  displayUrl: string;
  lowerDisplayUrl: string;
  host: string;
  lowerHost: string;
  lowerTitle: string;
  lowerFolder: string;
}

interface InternalHistoryRecord {
  entry: HistoryEntry;
  index: SearchIndexFields;
}

interface InternalBookmarkRecord {
  entry: BookmarkEntry;
  index: SearchIndexFields;
}

interface FieldMatchResult {
  score: number;
  indices: number[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Returns true when `rawUrl` should be recorded in browsing history.
 * Explicitly ignores internal schemes such as `about:` and `data:`.
 */
export function isTrackableHistoryUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;

  const colonIdx = trimmed.indexOf(':');
  if (colonIdx <= 0) return false;
  const scheme = trimmed.slice(0, colonIdx + 1).toLowerCase();
  if (IGNORED_URL_SCHEMES.has(scheme)) return false;
  if (!TRACKABLE_URL_SCHEMES.has(scheme)) return false;

  try {
    const parsed = new URL(trimmed);
    if (!TRACKABLE_URL_SCHEMES.has(parsed.protocol.toLowerCase())) {
      return false;
    }
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && !parsed.hostname) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Normalizes a URL into a stable deduplication key (case-insensitive scheme/host,
 * stripped default port, and stripped trailing `/` on bare origin).
 */
export function normalizeUrlKey(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    const hostname = parsed.hostname.toLowerCase();
    const isDefaultPort =
      (protocol === 'http:' && parsed.port === '80') ||
      (protocol === 'https:' && parsed.port === '443');
    const port = parsed.port && !isDefaultPort ? `:${parsed.port}` : '';
    const pathname =
      parsed.pathname === '/' && !parsed.search && !parsed.hash ? '' : parsed.pathname;
    if (protocol === 'http:' || protocol === 'https:') {
      return `${protocol}//${hostname}${port}${pathname}${parsed.search}${parsed.hash}`;
    }
    return `${protocol}//${hostname}${port}${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return trimmed.toLowerCase();
  }
}

/**
 * Compact display URL (omits scheme and leading `www.` and bare trailing `/`).
 */
export function formatDisplayUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const host = parsed.host.replace(/^www\./i, '');
      const pathname =
        parsed.pathname === '/' && !parsed.search && !parsed.hash ? '' : parsed.pathname;
      return `${host}${pathname}${parsed.search}${parsed.hash}`;
    }
    return trimmed;
  } catch {
    return trimmed;
  }
}

function isIpLiteral(host: string): boolean {
  if (!host) return false;
  if (host.startsWith('[') && host.endsWith(']')) return true;
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
}

/**
 * Normalizes a hostname (or URL/host:port input) to a canonical lowercase
 * hostname without leading/trailing dots. Returns `''` for empty/invalid input.
 */
export function normalizeHostname(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return '';

  let candidate = trimmed;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    try {
      candidate = new URL(candidate).hostname;
    } catch {
      return '';
    }
  } else {
    candidate = candidate.split(/[/?#]/, 1)[0] ?? '';
    candidate = candidate.replace(/^\.+|\.+$/g, '');
    if (candidate.startsWith('[')) {
      const closeIdx = candidate.indexOf(']');
      if (closeIdx !== -1) {
        candidate = candidate.slice(0, closeIdx + 1);
      }
    } else {
      const colonIdx = candidate.indexOf(':');
      if (colonIdx !== -1) {
        candidate = candidate.slice(0, colonIdx);
      }
    }
  }

  const cleaned = candidate.replace(/^\.+|\.+$/g, '').toLowerCase();
  if (!cleaned) return '';
  try {
    return new URL(`https://${cleaned}`).hostname.replace(/\.+$/, '').toLowerCase();
  } catch {
    return cleaned;
  }
}

function extractNormalizedUrlHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/\.+$/, '').toLowerCase();
  } catch {
    return '';
  }
}

export function matchesHostOrSubdomain(entryHost: string, targetHost: string): boolean {
  if (!entryHost || !targetHost) return false;
  if (entryHost === targetHost) return true;
  if (isIpLiteral(entryHost) || isIpLiteral(targetHost)) return false;
  return entryHost.endsWith(`.${targetHost}`);
}

function extractHost(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
}

function buildSearchIndex(url: string, title: string, folder = ''): SearchIndexFields {
  const displayUrl = formatDisplayUrl(url);
  const host = extractHost(url);
  return {
    urlKey: normalizeUrlKey(url),
    displayUrl,
    lowerDisplayUrl: displayUrl.toLowerCase(),
    host,
    lowerHost: host.toLowerCase(),
    lowerTitle: title.toLowerCase(),
    lowerFolder: folder.toLowerCase(),
  };
}

/**
 * Computes a smooth browser frecency score combining exponential recency decay
 * (7-day half-life plus a 6-hour recent boost) and logarithmic visit frequency.
 */
export function computeFrecencyScore(
  visitCount: number,
  lastVisitedAt: number,
  now: number,
): number {
  const safeVisits = Math.max(1, Number.isFinite(visitCount) ? visitCount : 1);
  const ageHours = Math.max(0, (now - lastVisitedAt) / HOUR_MS);
  const recency =
    100 * Math.pow(0.5, ageHours / HALF_LIFE_HOURS_BASE) +
    40 * Math.pow(0.5, ageHours / HALF_LIFE_HOURS_RECENT);
  const frequencyMultiplier = 1 + Math.log2(safeVisits) * 0.65;
  return recency * frequencyMultiplier;
}

function isWordBoundary(text: string, idx: number): boolean {
  if (idx === 0) return true;
  const prev = text[idx - 1] ?? '';
  if (WORD_SEPARATORS.has(prev) || PATH_SEPARATORS.has(prev)) return true;
  const curr = text[idx] ?? '';
  const prevCode = prev.charCodeAt(0);
  const currCode = curr.charCodeAt(0);
  return prevCode >= 97 && prevCode <= 122 && currCode >= 65 && currCode <= 90;
}

function rangeIndices(start: number, length: number): number[] {
  const indices: number[] = [];
  for (let i = 0; i < length; i += 1) {
    indices.push(start + i);
  }
  return indices;
}

/**
 * Fast token matcher against a single field (title, displayUrl, or folder).
 * Prefers exact > prefix > word/path boundary substring > interior substring > fuzzy subsequence.
 */
function matchTokenInField(
  token: string,
  original: string,
  lower: string,
  kind: 'host-url' | 'title' | 'folder',
): FieldMatchResult | null {
  if (!token || !lower || token.length > lower.length) return null;

  // 1. Exact or prefix match (fast path).
  if (lower === token) {
    const base = kind === 'host-url' ? 165 : kind === 'title' ? 145 : 85;
    return { score: base, indices: rangeIndices(0, token.length) };
  }
  if (lower.startsWith(token)) {
    const base = kind === 'host-url' ? 128 : kind === 'title' ? 110 : 72;
    const lengthTightness = Math.max(0, 12 - (lower.length - token.length) * 0.15);
    return { score: base + lengthTightness, indices: rangeIndices(0, token.length) };
  }

  // 2. Substring match (prefer boundary occurrence if present).
  const firstSub = lower.indexOf(token);
  if (firstSub !== -1) {
    let bestPos = firstSub;
    if (!isWordBoundary(original, bestPos)) {
      let searchFrom = firstSub + 1;
      while (searchFrom < lower.length) {
        const nextPos = lower.indexOf(token, searchFrom);
        if (nextPos === -1) break;
        if (isWordBoundary(original, nextPos)) {
          bestPos = nextPos;
          break;
        }
        searchFrom = nextPos + 1;
      }
    }

    const boundary = isWordBoundary(original, bestPos);
    let base: number;
    if (boundary) {
      base = kind === 'host-url' ? 88 : kind === 'title' ? 84 : 58;
    } else {
      base = kind === 'host-url' ? 46 : kind === 'title' ? 44 : 30;
    }
    const posPenalty = Math.min(12, bestPos * 0.18);
    return { score: base - posPenalty, indices: rangeIndices(bestPos, token.length) };
  }

  // 3. Fast subsequence check before computing greedy fuzzy indices.
  if (token.length < 2) return null;
  const indices: number[] = [];
  let cursor = 0;
  let score = 0;
  let consecutive = 0;

  for (let i = 0; i < token.length; i += 1) {
    const ch = token[i]!;
    let found = lower.indexOf(ch, cursor);
    if (found === -1) return null;

    // For non-consecutive jumps past 2 chars, require landing on a word/path boundary
    // so scattered interior-letter accidents (e.g. "net" in "news.ycombinator.com")
    // do not pollute autocomplete with unrelated pages.
    if (i > 0 && found > cursor + 2 && !isWordBoundary(original, found)) {
      let searchFrom = found + 1;
      let boundaryPos = -1;
      while (searchFrom < lower.length) {
        const nextPos = lower.indexOf(ch, searchFrom);
        if (nextPos === -1) break;
        if (isWordBoundary(original, nextPos)) {
          boundaryPos = nextPos;
          break;
        }
        searchFrom = nextPos + 1;
      }
      if (boundaryPos === -1) return null;
      found = boundaryPos;
    }

    if (i > 0 && found === cursor) {
      consecutive += 1;
      score += 6 + Math.min(8, consecutive * 2);
    } else {
      consecutive = 0;
      score += 2;
      if (i > 0) {
        score -= Math.min(5, (found - cursor) * 0.5);
      }
    }
    if (isWordBoundary(original, found)) {
      score += 8;
    }
    indices.push(found);
    cursor = found + 1;
  }

  const span = indices[indices.length - 1]! - indices[0]! + 1;
  const maxSpan = Math.max(token.length * 4, token.length + 10);
  if (span > maxSpan) return null;
  const tightness = Math.max(0, 10 - (span - token.length) * 0.8);
  const clamped = Math.max(10, Math.min(36, 10 + score * 0.4 + tightness));
  const multiplier = kind === 'folder' ? 0.7 : 1;
  return { score: clamped * multiplier, indices };
}

function mergeSortedIndices(sets: number[][]): number[] {
  if (sets.length === 0) return [];
  if (sets.length === 1) return sets[0]!;
  const unique = new Set<number>();
  for (const list of sets) {
    for (const idx of list) {
      unique.add(idx);
    }
  }
  return Array.from(unique).sort((a, b) => a - b);
}

function scoreCandidateQuery(
  tokens: readonly string[],
  rawLowerQuery: string,
  title: string,
  folder: string,
  index: SearchIndexFields,
): { matchScore: number; titleMatchIndices: number[]; urlMatchIndices: number[] } | null {
  if (tokens.length === 0) {
    return { matchScore: 0, titleMatchIndices: [], urlMatchIndices: [] };
  }

  // Strip scheme prefix if the user typed `https://...` or `http://...`.
  const strippedQuery = rawLowerQuery.replace(/^https?:\/\/(?:www\.)?/, '');

  let totalScore = 0;
  const titleIndexSets: number[][] = [];
  const urlIndexSets: number[][] = [];

  for (const rawToken of tokens) {
    const token = rawToken.replace(/^https?:\/\/(?:www\.)?/, '');
    if (!token) continue;

    const urlMatch = matchTokenInField(token, index.displayUrl, index.lowerDisplayUrl, 'host-url');
    const titleMatch = matchTokenInField(token, title, index.lowerTitle, 'title');
    const folderMatch =
      folder && index.lowerFolder
        ? matchTokenInField(token, folder, index.lowerFolder, 'folder')
        : null;

    if (!urlMatch && !titleMatch && !folderMatch) {
      return null;
    }

    let bestTokenScore = 0;
    if (urlMatch) {
      bestTokenScore = Math.max(bestTokenScore, urlMatch.score);
      urlIndexSets.push(urlMatch.indices);
    }
    if (titleMatch) {
      bestTokenScore = Math.max(bestTokenScore, titleMatch.score);
      titleIndexSets.push(titleMatch.indices);
    }
    if (folderMatch) {
      bestTokenScore = Math.max(bestTokenScore, folderMatch.score);
    }

    // Small bonus when a token matches BOTH title and URL.
    if (urlMatch && titleMatch) {
      bestTokenScore += 6;
    }

    totalScore += bestTokenScore;
  }

  // Extra host-prefix boost for single-token URL autocomplete (e.g. "git" -> "github.com").
  if (strippedQuery && index.lowerHost) {
    if (index.lowerHost === strippedQuery) {
      totalScore += 36;
    } else if (index.lowerHost.startsWith(strippedQuery)) {
      totalScore += 20;
    }
  }

  return {
    matchScore: totalScore / Math.max(1, tokens.length),
    titleMatchIndices: mergeSortedIndices(titleIndexSets),
    urlMatchIndices: mergeSortedIndices(urlIndexSets),
  };
}

function cloneHistoryEntry(entry: HistoryEntry): HistoryEntry {
  const copy: HistoryEntry = {
    url: entry.url,
    title: entry.title,
    visitCount: entry.visitCount,
    lastVisitedAt: entry.lastVisitedAt,
  };
  if (entry.faviconUrl) copy.faviconUrl = entry.faviconUrl;
  return copy;
}

function cloneBookmarkEntry(entry: BookmarkEntry): BookmarkEntry {
  const copy: BookmarkEntry = {
    id: entry.id,
    url: entry.url,
    title: entry.title,
    folder: entry.folder,
    createdAt: entry.createdAt,
  };
  if (entry.faviconUrl) copy.faviconUrl = entry.faviconUrl;
  return copy;
}

function parseHistoryEntry(raw: unknown): HistoryEntry | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.url !== 'string' || !isTrackableHistoryUrl(raw.url)) return null;
  if (typeof raw.title !== 'string') return null;
  if (!isFiniteNumber(raw.visitCount) || raw.visitCount < 1) return null;
  if (!isFiniteNumber(raw.lastVisitedAt) || raw.lastVisitedAt < 0) return null;
  if (raw.faviconUrl !== undefined && typeof raw.faviconUrl !== 'string') return null;

  const url = raw.url.trim();
  const entry: HistoryEntry = {
    url,
    title: raw.title.trim() || formatDisplayUrl(url) || url,
    visitCount: Math.floor(raw.visitCount),
    lastVisitedAt: raw.lastVisitedAt,
  };
  if (raw.faviconUrl) entry.faviconUrl = raw.faviconUrl;
  return entry;
}

function parseBookmarkEntry(raw: unknown): BookmarkEntry | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== 'string' || !raw.id.trim()) return null;
  if (typeof raw.url !== 'string' || !raw.url.trim()) return null;
  if (typeof raw.title !== 'string') return null;
  if (typeof raw.folder !== 'string') return null;
  if (!isFiniteNumber(raw.createdAt) || raw.createdAt < 0) return null;
  if (raw.faviconUrl !== undefined && typeof raw.faviconUrl !== 'string') return null;

  const url = raw.url.trim();
  const entry: BookmarkEntry = {
    id: raw.id.trim(),
    url,
    title: raw.title.trim() || formatDisplayUrl(url) || url,
    folder: raw.folder.trim(),
    createdAt: raw.createdAt,
  };
  if (raw.faviconUrl) entry.faviconUrl = raw.faviconUrl;
  return entry;
}

export class BrowsingStore {
  readonly dataDir: string;
  readonly historyFilePath: string;
  readonly bookmarksFilePath: string;
  readonly maxHistoryEntries: number;
  readonly historySaveDebounceMs: number;

  private readonly quarantineCorrupt: boolean;
  private readonly now: () => number;
  private readonly log?: (message: string) => void;
  private readonly unbindBeforeQuit: () => void;

  /** History records keyed by normalized URL. */
  private readonly historyByKey = new Map<string, InternalHistoryRecord>();
  /** Bookmark records keyed by bookmark `id`. */
  private readonly bookmarksById = new Map<string, InternalBookmarkRecord>();
  /** Normalized URL -> bookmark ids for O(1) lookup and suggestion enrichment. */
  private readonly bookmarkIdsByUrlKey = new Map<string, Set<string>>();

  private historyDirty = false;
  private historyTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(options: BrowsingStoreOptions = {}) {
    if (options.historyFilePath?.trim() && options.bookmarksFilePath?.trim()) {
      this.historyFilePath = path.resolve(options.historyFilePath.trim());
      this.bookmarksFilePath = path.resolve(options.bookmarksFilePath.trim());
      this.dataDir = path.dirname(this.historyFilePath);
    } else {
      this.dataDir = resolveDataDir(options);
      this.historyFilePath = options.historyFilePath?.trim()
        ? path.resolve(options.historyFilePath.trim())
        : path.join(this.dataDir, HISTORY_FILE_NAME);
      this.bookmarksFilePath = options.bookmarksFilePath?.trim()
        ? path.resolve(options.bookmarksFilePath.trim())
        : path.join(this.dataDir, BOOKMARKS_FILE_NAME);
    }

    this.maxHistoryEntries =
      typeof options.maxHistoryEntries === 'number' &&
      Number.isFinite(options.maxHistoryEntries) &&
      options.maxHistoryEntries >= 1
        ? Math.floor(options.maxHistoryEntries)
        : DEFAULT_MAX_HISTORY_ENTRIES;
    this.historySaveDebounceMs =
      typeof options.historySaveDebounceMs === 'number' &&
      Number.isFinite(options.historySaveDebounceMs) &&
      options.historySaveDebounceMs >= 0
        ? options.historySaveDebounceMs
        : DEFAULT_HISTORY_SAVE_DEBOUNCE_MS;
    this.quarantineCorrupt = options.quarantineCorrupt ?? true;
    this.now = options.now ?? Date.now;
    this.log = options.log;

    this.reload();

    const autoBind = options.autoBindBeforeQuit ?? true;
    this.unbindBeforeQuit = autoBind
      ? bindBeforeQuit(() => {
          this.flush();
        }, options.beforeQuitHost)
      : () => undefined;
  }

  // ------------------------------------------------------------------ reload

  /** Re-reads history and bookmarks from disk (discarding unsaved history changes). */
  reload(): void {
    this.clearHistoryTimer();
    this.historyDirty = false;
    this.loadHistoryFromDisk();
    this.loadBookmarksFromDisk();
  }

  // ----------------------------------------------------------------- history

  /**
   * Records a page visit, incrementing `visitCount` and updating `lastVisitedAt`.
   * Ignores internal URLs (`about:`, `data:`, `javascript:`, etc.) and returns `null`.
   */
  recordVisit(input: RecordVisitInput): HistoryEntry | null {
    const url = input.url?.trim() ?? '';
    if (!isTrackableHistoryUrl(url)) {
      return null;
    }

    const visitedAt =
      typeof input.visitedAt === 'number' && Number.isFinite(input.visitedAt)
        ? input.visitedAt
        : this.now();
    const urlKey = normalizeUrlKey(url);
    const incomingTitle = input.title?.trim() ?? '';
    const existing = this.historyByKey.get(urlKey);

    let updated: HistoryEntry;
    if (existing) {
      const nextTitle =
        incomingTitle && (incomingTitle !== url || !existing.entry.title)
          ? incomingTitle
          : existing.entry.title || formatDisplayUrl(url) || url;
      const nextFavicon = input.faviconUrl?.trim() || existing.entry.faviconUrl;
      updated = {
        url,
        title: nextTitle,
        visitCount: existing.entry.visitCount + 1,
        lastVisitedAt: Math.max(existing.entry.lastVisitedAt, visitedAt),
        ...(nextFavicon ? { faviconUrl: nextFavicon } : {}),
      };
    } else {
      const cleanTitle = incomingTitle || formatDisplayUrl(url) || url;
      const cleanFavicon = input.faviconUrl?.trim();
      updated = {
        url,
        title: cleanTitle,
        visitCount: 1,
        lastVisitedAt: visitedAt,
        ...(cleanFavicon ? { faviconUrl: cleanFavicon } : {}),
      };
    }

    this.historyByKey.set(urlKey, {
      entry: updated,
      index: buildSearchIndex(updated.url, updated.title),
    });

    if (this.historyByKey.size > this.maxHistoryEntries) {
      this.pruneHistoryToCap();
    }

    this.scheduleHistorySave();
    return cloneHistoryEntry(updated);
  }

  /**
   * Updates `title` and/or `faviconUrl` for an existing history entry without
   * incrementing `visitCount` (useful for late `page-title-updated` / favicon events).
   */
  updateHistoryMetadata(
    url: string,
    patch: { title?: string; faviconUrl?: string },
  ): HistoryEntry | null {
    const key = normalizeUrlKey(url);
    const existing = this.historyByKey.get(key);
    if (!existing) return null;

    const nextTitle = patch.title?.trim() || existing.entry.title;
    const nextFavicon = patch.faviconUrl?.trim() || existing.entry.faviconUrl;
    if (nextTitle === existing.entry.title && nextFavicon === existing.entry.faviconUrl) {
      return cloneHistoryEntry(existing.entry);
    }

    const updated: HistoryEntry = {
      ...existing.entry,
      title: nextTitle,
      ...(nextFavicon ? { faviconUrl: nextFavicon } : {}),
    };
    this.historyByKey.set(key, {
      entry: updated,
      index: buildSearchIndex(updated.url, updated.title),
    });
    this.scheduleHistorySave();
    return cloneHistoryEntry(updated);
  }

  getHistoryEntry(url: string): HistoryEntry | null {
    const record = this.historyByKey.get(normalizeUrlKey(url));
    return record ? cloneHistoryEntry(record.entry) : null;
  }

  getHistory(options: { limit?: number; offset?: number } = {}): HistoryEntry[] {
    const sorted = Array.from(this.historyByKey.values())
      .map((r) => r.entry)
      .sort((a, b) => b.lastVisitedAt - a.lastVisitedAt || b.visitCount - a.visitCount);

    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const sliced =
      options.limit !== undefined
        ? sorted.slice(offset, offset + Math.max(0, Math.floor(options.limit)))
        : sorted.slice(offset);
    return sliced.map(cloneHistoryEntry);
  }

  getHistoryCount(): number {
    return this.historyByKey.size;
  }

  deleteHistoryEntry(url: string): boolean {
    const deleted = this.historyByKey.delete(normalizeUrlKey(url));
    if (deleted) {
      this.writeHistoryNow();
    }
    return deleted;
  }

  clearHistory(options: { since?: number } = {}): number {
    const since = options.since;
    let removed = 0;

    if (since === undefined) {
      removed = this.historyByKey.size;
      this.historyByKey.clear();
    } else {
      for (const [key, record] of this.historyByKey.entries()) {
        if (record.entry.lastVisitedAt >= since) {
          this.historyByKey.delete(key);
          removed += 1;
        }
      }
    }

    if (removed > 0) {
      this.writeHistoryNow();
    }
    return removed;
  }

  /**
   * Deletes history entries visited at or after `sinceMs`, or all history entries
   * when `sinceMs <= 0`. Persists atomically and never mutates bookmarks.
   */
  clearHistorySince(sinceMs: number): number {
    if (Number.isNaN(sinceMs)) {
      return 0;
    }
    if (sinceMs <= 0) {
      return this.clearHistory();
    }
    return this.clearHistory({ since: sinceMs });
  }

  /**
   * Deletes history entries matching the normalized `hostname` or any of its
   * subdomains (optionally bounded by `sinceMs`). Persists atomically and never
   * mutates bookmarks.
   */
  clearHistoryForHost(hostname: string, options: { sinceMs?: number } = {}): number {
    const targetHost = normalizeHostname(hostname);
    if (!targetHost) {
      return 0;
    }
    const sinceMs = options.sinceMs;
    if (sinceMs !== undefined && Number.isNaN(sinceMs)) {
      return 0;
    }
    const hasThreshold = sinceMs !== undefined && sinceMs > 0;

    let removed = 0;
    for (const [key, record] of this.historyByKey.entries()) {
      const entryHost = extractNormalizedUrlHost(record.entry.url);
      if (!matchesHostOrSubdomain(entryHost, targetHost)) continue;
      if (hasThreshold && record.entry.lastVisitedAt < sinceMs) continue;
      this.historyByKey.delete(key);
      removed += 1;
    }

    if (removed > 0) {
      this.writeHistoryNow();
    }
    return removed;
  }

  // --------------------------------------------------------------- bookmarks

  addBookmark(input: AddBookmarkInput): BookmarkEntry {
    const url = input.url?.trim() ?? '';
    if (!url) {
      throw new Error('Bookmark URL must be a non-empty string.');
    }

    const id = input.id?.trim() || `bm-${crypto.randomBytes(6).toString('hex')}`;
    const title = input.title?.trim() || formatDisplayUrl(url) || url;
    const folder = input.folder?.trim() ?? '';
    const createdAt =
      typeof input.createdAt === 'number' && Number.isFinite(input.createdAt)
        ? input.createdAt
        : this.now();
    const faviconUrl = input.faviconUrl?.trim();

    // If replacing an existing bookmark with the same explicit id, remove its old URL index.
    const previous = this.bookmarksById.get(id);
    if (previous) {
      this.unindexBookmarkUrl(id, previous.index.urlKey);
    }

    const entry: BookmarkEntry = {
      id,
      url,
      title,
      folder,
      createdAt,
      ...(faviconUrl ? { faviconUrl } : {}),
    };
    const index = buildSearchIndex(entry.url, entry.title, entry.folder);
    this.bookmarksById.set(id, { entry, index });
    this.indexBookmarkUrl(id, index.urlKey);
    this.writeBookmarksNow();
    return cloneBookmarkEntry(entry);
  }

  getBookmark(id: string): BookmarkEntry | null {
    const record = this.bookmarksById.get(id);
    return record ? cloneBookmarkEntry(record.entry) : null;
  }

  findBookmarkByUrl(url: string): BookmarkEntry | null {
    const ids = this.bookmarkIdsByUrlKey.get(normalizeUrlKey(url));
    if (!ids || ids.size === 0) return null;
    for (const id of ids) {
      const record = this.bookmarksById.get(id);
      if (record) return cloneBookmarkEntry(record.entry);
    }
    return null;
  }

  isBookmarked(url: string): boolean {
    const ids = this.bookmarkIdsByUrlKey.get(normalizeUrlKey(url));
    return Boolean(ids && ids.size > 0);
  }

  listBookmarks(options: { folder?: string } = {}): BookmarkEntry[] {
    const filterFolder = options.folder !== undefined ? options.folder.trim() : undefined;
    const list: BookmarkEntry[] = [];
    for (const record of this.bookmarksById.values()) {
      if (filterFolder !== undefined && record.entry.folder !== filterFolder) continue;
      list.push(cloneBookmarkEntry(record.entry));
    }
    return list.sort((a, b) => b.createdAt - a.createdAt || a.title.localeCompare(b.title));
  }

  listBookmarkFolders(): string[] {
    const folders = new Set<string>();
    for (const record of this.bookmarksById.values()) {
      if (record.entry.folder) {
        folders.add(record.entry.folder);
      }
    }
    return Array.from(folders).sort((a, b) => a.localeCompare(b));
  }

  updateBookmark(id: string, patch: UpdateBookmarkPatch): BookmarkEntry | null {
    const existing = this.bookmarksById.get(id);
    if (!existing) return null;

    const nextUrl = patch.url !== undefined ? patch.url.trim() : existing.entry.url;
    if (!nextUrl) {
      throw new Error('Bookmark URL must be a non-empty string.');
    }
    const nextTitle =
      patch.title !== undefined
        ? patch.title.trim() || formatDisplayUrl(nextUrl) || nextUrl
        : existing.entry.title;
    const nextFolder = patch.folder !== undefined ? patch.folder.trim() : existing.entry.folder;
    const nextFavicon =
      patch.faviconUrl === null
        ? undefined
        : patch.faviconUrl !== undefined
          ? patch.faviconUrl.trim() || undefined
          : existing.entry.faviconUrl;

    this.unindexBookmarkUrl(id, existing.index.urlKey);

    const updated: BookmarkEntry = {
      id: existing.entry.id,
      url: nextUrl,
      title: nextTitle,
      folder: nextFolder,
      createdAt: existing.entry.createdAt,
      ...(nextFavicon ? { faviconUrl: nextFavicon } : {}),
    };
    const index = buildSearchIndex(updated.url, updated.title, updated.folder);
    this.bookmarksById.set(id, { entry: updated, index });
    this.indexBookmarkUrl(id, index.urlKey);
    this.writeBookmarksNow();
    return cloneBookmarkEntry(updated);
  }

  removeBookmark(id: string): boolean {
    const existing = this.bookmarksById.get(id);
    if (!existing) return false;
    this.bookmarksById.delete(id);
    this.unindexBookmarkUrl(id, existing.index.urlKey);
    this.writeBookmarksNow();
    return true;
  }

  removeBookmarkByUrl(url: string): boolean {
    const key = normalizeUrlKey(url);
    const ids = this.bookmarkIdsByUrlKey.get(key);
    if (!ids || ids.size === 0) return false;
    for (const id of Array.from(ids)) {
      this.bookmarksById.delete(id);
    }
    this.bookmarkIdsByUrlKey.delete(key);
    this.writeBookmarksNow();
    return true;
  }

  toggleBookmark(input: {
    url: string;
    title?: string;
    folder?: string;
    faviconUrl?: string;
  }): { bookmarked: boolean; bookmark?: BookmarkEntry } {
    if (this.isBookmarked(input.url)) {
      this.removeBookmarkByUrl(input.url);
      return { bookmarked: false };
    }
    const bookmark = this.addBookmark(input);
    return { bookmarked: true, bookmark };
  }

  getBookmarkCount(): number {
    return this.bookmarksById.size;
  }

  // ------------------------------------------------------------- suggestions

  /**
   * Returns frecency-ranked suggestions combining open tabs/panes, bookmarks,
   * and browsing history. Deduplicates by normalized URL so open targets and
   * bookmarks absorb metadata (`visitCount`, `lastVisitedAt`, `isBookmarked`)
   * without producing duplicate rows.
   */
  querySuggestions(
    query: string,
    openTargets: readonly OpenSuggestionTarget[] = [],
    limit: number = DEFAULT_SUGGESTION_LIMIT,
    options: { now?: number } = {},
  ): SuggestionItem[] {
    const maxResults = Math.max(0, Math.floor(limit));
    if (maxResults === 0) return [];

    const now = options.now ?? this.now();
    const trimmedQuery = query.trim();
    const lowerQuery = trimmedQuery.toLowerCase();
    const tokens = lowerQuery ? lowerQuery.split(/\s+/).filter(Boolean) : [];

    const results: SuggestionItem[] = [];
    const seenOpenUrlKeys = new Set<string>();
    const seenBookmarkUrlKeys = new Set<string>();
    const seenIds = new Set<string>();

    // 1. Open tabs / panes (enriched with bookmark & history frecency).
    for (let i = 0; i < openTargets.length; i += 1) {
      const target = openTargets[i]!;
      const url = target.url?.trim() ?? '';
      if (!url) continue;
      const title = target.title?.trim() || formatDisplayUrl(url) || url;
      const index = buildSearchIndex(url, title, target.group ?? '');
      if (seenOpenUrlKeys.has(index.urlKey)) continue;

      const match = scoreCandidateQuery(tokens, lowerQuery, title, target.group ?? '', index);
      if (!match) continue;

      const kind: SuggestionKind =
        target.kind ?? (target.paneId ? 'open-pane' : 'open-tab');
      const id =
        kind === 'open-pane'
          ? `open-pane:${target.paneId ?? i}`
          : target.paneId
            ? `open-tab:${target.tabId ?? 'tab'}:${target.paneId}`
            : `open-tab:${target.tabId ?? i}`;
      if (seenIds.has(id)) continue;

      const historyRec = this.historyByKey.get(index.urlKey);
      const bookmarkRec = this.firstBookmarkRecordByKey(index.urlKey);

      let frecencyScore = target.isActive
        ? ACTIVE_OPEN_TARGET_FRECENCY_BONUS
        : OPEN_TARGET_FRECENCY_BONUS;
      if (historyRec) {
        frecencyScore += computeFrecencyScore(
          historyRec.entry.visitCount,
          historyRec.entry.lastVisitedAt,
          now,
        );
      }
      if (bookmarkRec) {
        frecencyScore += BOOKMARK_FRECENCY_BONUS * 0.35;
      }

      const score = match.matchScore * 12 + frecencyScore;
      const faviconUrl =
        target.faviconUrl ?? bookmarkRec?.entry.faviconUrl ?? historyRec?.entry.faviconUrl;

      seenIds.add(id);
      seenOpenUrlKeys.add(index.urlKey);
      results.push({
        id,
        kind,
        url,
        title,
        subtitle: index.displayUrl || url,
        ...(faviconUrl ? { faviconUrl } : {}),
        titleMatchIndices: match.titleMatchIndices,
        urlMatchIndices: match.urlMatchIndices,
        score,
        frecencyScore,
        matchScore: match.matchScore,
        ...(target.paneId ? { paneId: target.paneId } : {}),
        ...(target.tabId ? { tabId: target.tabId } : {}),
        ...(target.isFloating ? { isFloating: true } : {}),
        ...(target.isActive ? { isActive: true } : {}),
        ...(bookmarkRec
          ? {
              bookmarkId: bookmarkRec.entry.id,
              folder: bookmarkRec.entry.folder,
              isBookmarked: true,
            }
          : {}),
        ...(historyRec
          ? {
              visitCount: historyRec.entry.visitCount,
              lastVisitedAt: historyRec.entry.lastVisitedAt,
            }
          : {}),
      });
    }

    // 2. Bookmarks (not already represented by an open target).
    for (const record of this.bookmarksById.values()) {
      const { entry, index } = record;
      if (seenOpenUrlKeys.has(index.urlKey) || seenBookmarkUrlKeys.has(index.urlKey)) {
        continue;
      }
      const id = `bookmark:${entry.id}`;
      if (seenIds.has(id)) continue;

      const match = scoreCandidateQuery(tokens, lowerQuery, entry.title, entry.folder, index);
      if (!match) continue;

      const historyRec = this.historyByKey.get(index.urlKey);
      const historyFrecency = historyRec
        ? computeFrecencyScore(historyRec.entry.visitCount, historyRec.entry.lastVisitedAt, now)
        : 0;
      const createdRecency = computeFrecencyScore(1, entry.createdAt, now) * 0.15;
      const frecencyScore = BOOKMARK_FRECENCY_BONUS + historyFrecency + createdRecency;
      const score = match.matchScore * 12 + frecencyScore;
      const faviconUrl = entry.faviconUrl ?? historyRec?.entry.faviconUrl;

      seenIds.add(id);
      seenBookmarkUrlKeys.add(index.urlKey);
      results.push({
        id,
        kind: 'bookmark',
        url: entry.url,
        title: entry.title,
        subtitle: index.displayUrl || entry.url,
        ...(faviconUrl ? { faviconUrl } : {}),
        titleMatchIndices: match.titleMatchIndices,
        urlMatchIndices: match.urlMatchIndices,
        score,
        frecencyScore,
        matchScore: match.matchScore,
        bookmarkId: entry.id,
        folder: entry.folder,
        isBookmarked: true,
        ...(historyRec
          ? {
              visitCount: historyRec.entry.visitCount,
              lastVisitedAt: historyRec.entry.lastVisitedAt,
            }
          : {}),
      });
    }

    // 3. History entries (not already represented by an open target or bookmark).
    for (const record of this.historyByKey.values()) {
      const { entry, index } = record;
      if (seenOpenUrlKeys.has(index.urlKey) || seenBookmarkUrlKeys.has(index.urlKey)) {
        continue;
      }
      const id = `history:${index.urlKey}`;
      if (seenIds.has(id)) continue;

      const match = scoreCandidateQuery(tokens, lowerQuery, entry.title, '', index);
      if (!match) continue;

      const frecencyScore = computeFrecencyScore(entry.visitCount, entry.lastVisitedAt, now);
      const score = match.matchScore * 12 + frecencyScore;

      seenIds.add(id);
      results.push({
        id,
        kind: 'history',
        url: entry.url,
        title: entry.title,
        subtitle: index.displayUrl || entry.url,
        ...(entry.faviconUrl ? { faviconUrl: entry.faviconUrl } : {}),
        titleMatchIndices: match.titleMatchIndices,
        urlMatchIndices: match.urlMatchIndices,
        score,
        frecencyScore,
        matchScore: match.matchScore,
        visitCount: entry.visitCount,
        lastVisitedAt: entry.lastVisitedAt,
      });
    }

    results.sort(
      (a, b) =>
        b.score - a.score ||
        b.frecencyScore - a.frecencyScore ||
        (b.lastVisitedAt ?? 0) - (a.lastVisitedAt ?? 0) ||
        a.url.localeCompare(b.url),
    );

    return results.slice(0, maxResults);
  }

  // --------------------------------------------------------------- lifecycle

  /**
   * Synchronously flushes any pending debounced history writes to disk.
   * Returns `true` if a pending history write was flushed.
   */
  flush(): boolean {
    this.clearHistoryTimer();
    if (!this.historyDirty) {
      return false;
    }
    return this.writeHistoryNow();
  }

  hasPendingSave(): boolean {
    return this.historyDirty;
  }

  dispose(options: { flush?: boolean } = {}): void {
    if (this.disposed) return;
    if (options.flush !== false) {
      this.flush();
    } else {
      this.clearHistoryTimer();
      this.historyDirty = false;
    }
    this.disposed = true;
    this.unbindBeforeQuit();
  }

  // --------------------------------------------------------------- internals

  private loadHistoryFromDisk(): void {
    this.historyByKey.clear();
    const res = readJsonFileSync<unknown>(this.historyFilePath, {
      quarantineCorrupt: this.quarantineCorrupt,
      log: this.log,
    });
    if (!res.ok) return;

    const data = res.data;
    if (
      !isRecord(data) ||
      data.version !== BROWSING_SCHEMA_VERSION ||
      !Array.isArray(data.entries)
    ) {
      this.log?.(`[tilde:storage] invalid history file envelope in ${this.historyFilePath}`);
      if (this.quarantineCorrupt) {
        quarantineCorruptFileSync(this.historyFilePath, this.log);
      }
      return;
    }

    for (const rawEntry of data.entries) {
      const entry = parseHistoryEntry(rawEntry);
      if (!entry) continue;
      const key = normalizeUrlKey(entry.url);
      const prev = this.historyByKey.get(key);
      if (prev) {
        const merged: HistoryEntry = {
          url: entry.lastVisitedAt >= prev.entry.lastVisitedAt ? entry.url : prev.entry.url,
          title: entry.lastVisitedAt >= prev.entry.lastVisitedAt ? entry.title : prev.entry.title,
          visitCount: prev.entry.visitCount + entry.visitCount,
          lastVisitedAt: Math.max(prev.entry.lastVisitedAt, entry.lastVisitedAt),
          ...(entry.faviconUrl ?? prev.entry.faviconUrl
            ? { faviconUrl: entry.faviconUrl ?? prev.entry.faviconUrl }
            : {}),
        };
        this.historyByKey.set(key, {
          entry: merged,
          index: buildSearchIndex(merged.url, merged.title),
        });
      } else {
        this.historyByKey.set(key, {
          entry,
          index: buildSearchIndex(entry.url, entry.title),
        });
      }
    }

    if (this.historyByKey.size > this.maxHistoryEntries) {
      this.pruneHistoryToCap();
    }
  }

  private loadBookmarksFromDisk(): void {
    this.bookmarksById.clear();
    this.bookmarkIdsByUrlKey.clear();

    const res = readJsonFileSync<unknown>(this.bookmarksFilePath, {
      quarantineCorrupt: this.quarantineCorrupt,
      log: this.log,
    });
    if (!res.ok) return;

    const data = res.data;
    if (
      !isRecord(data) ||
      data.version !== BROWSING_SCHEMA_VERSION ||
      !Array.isArray(data.bookmarks)
    ) {
      this.log?.(`[tilde:storage] invalid bookmarks file envelope in ${this.bookmarksFilePath}`);
      if (this.quarantineCorrupt) {
        quarantineCorruptFileSync(this.bookmarksFilePath, this.log);
      }
      return;
    }

    for (const rawBookmark of data.bookmarks) {
      const entry = parseBookmarkEntry(rawBookmark);
      if (!entry) continue;
      const index = buildSearchIndex(entry.url, entry.title, entry.folder);
      this.bookmarksById.set(entry.id, { entry, index });
      this.indexBookmarkUrl(entry.id, index.urlKey);
    }
  }

  private pruneHistoryToCap(): void {
    const ordered = Array.from(this.historyByKey.entries()).sort(
      (a, b) =>
        b[1].entry.lastVisitedAt - a[1].entry.lastVisitedAt ||
        b[1].entry.visitCount - a[1].entry.visitCount,
    );
    const keep = ordered.slice(0, this.maxHistoryEntries);
    this.historyByKey.clear();
    for (const [key, rec] of keep) {
      this.historyByKey.set(key, rec);
    }
  }

  private indexBookmarkUrl(id: string, urlKey: string): void {
    let set = this.bookmarkIdsByUrlKey.get(urlKey);
    if (!set) {
      set = new Set<string>();
      this.bookmarkIdsByUrlKey.set(urlKey, set);
    }
    set.add(id);
  }

  private unindexBookmarkUrl(id: string, urlKey: string): void {
    const set = this.bookmarkIdsByUrlKey.get(urlKey);
    if (!set) return;
    set.delete(id);
    if (set.size === 0) {
      this.bookmarkIdsByUrlKey.delete(urlKey);
    }
  }

  private firstBookmarkRecordByKey(urlKey: string): InternalBookmarkRecord | null {
    const ids = this.bookmarkIdsByUrlKey.get(urlKey);
    if (!ids || ids.size === 0) return null;
    for (const id of ids) {
      const rec = this.bookmarksById.get(id);
      if (rec) return rec;
    }
    return null;
  }

  private scheduleHistorySave(): void {
    if (this.disposed) return;
    this.historyDirty = true;
    this.clearHistoryTimer();

    if (this.historySaveDebounceMs === 0) {
      this.writeHistoryNow();
      return;
    }

    this.historyTimer = setTimeout(() => {
      this.historyTimer = null;
      this.writeHistoryNow();
    }, this.historySaveDebounceMs);
    this.historyTimer.unref?.();
  }

  private clearHistoryTimer(): void {
    if (this.historyTimer !== null) {
      clearTimeout(this.historyTimer);
      this.historyTimer = null;
    }
  }

  private writeHistoryNow(): boolean {
    this.clearHistoryTimer();
    this.historyDirty = false;
    const entries = Array.from(this.historyByKey.values())
      .map((r) => r.entry)
      .sort((a, b) => b.lastVisitedAt - a.lastVisitedAt || b.visitCount - a.visitCount);
    const payload: PersistedHistoryFile = {
      version: BROWSING_SCHEMA_VERSION,
      savedAt: this.now(),
      entries,
    };
    try {
      // Compact JSON keeps 5,000-entry history writes fast and lightweight on disk.
      writeJsonAtomicSync(this.historyFilePath, payload, { pretty: false });
      return true;
    } catch (error) {
      this.log?.(`[tilde:storage] failed saving history to ${this.historyFilePath}: ${String(error)}`);
      return false;
    }
  }

  private writeBookmarksNow(): boolean {
    const bookmarks = Array.from(this.bookmarksById.values())
      .map((r) => r.entry)
      .sort((a, b) => b.createdAt - a.createdAt || a.title.localeCompare(b.title));
    const payload: PersistedBookmarksFile = {
      version: BROWSING_SCHEMA_VERSION,
      savedAt: this.now(),
      bookmarks,
    };
    try {
      writeJsonAtomicSync(this.bookmarksFilePath, payload, { pretty: true });
      return true;
    } catch (error) {
      this.log?.(
        `[tilde:storage] failed saving bookmarks to ${this.bookmarksFilePath}: ${String(error)}`,
      );
      return false;
    }
  }
}

export function createBrowsingStore(options?: BrowsingStoreOptions): BrowsingStore {
  return new BrowsingStore(options);
}
