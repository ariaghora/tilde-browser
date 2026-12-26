/**
 * Workspace persistence store for Tilde.
 *
 * Persists serialized `@tilde/tiling-core` workspace state (tabs, split trees,
 * pane URLs/titles, floating panes, tab-bar/sidebar layout, and optional shell
 * preferences) to `<userData>/workspace.json` using:
 * - Atomic sibling temp-file + fsync + rename writes
 * - Debounced saves (~300ms default) to coalesce rapid drags/resizes/navigations
 * - Synchronous flush on Electron `before-quit`
 * - Clean `TILDE_DATA_DIR` override so smoke checks and tests stay isolated
 * - Strict schema validation with corrupt-file quarantine and `null` fallback
 */

import * as path from 'node:path';
import {
  deriveTabTitle,
  normalizeSplitTree,
  type FloatingPaneState,
  type PaneState,
  type Rect,
  type SplitTreeNode,
  type TabBarMode,
  type TabGroup,
  type TabGroupState,
  type TabState,
  type VisibleTabBarMode,
  type WorkspaceState,
} from '@tilde/tiling-core';
import {
  bindBeforeQuit,
  quarantineCorruptFileSync,
  readJsonFileSync,
  resolveDataDir,
  writeJsonAtomicSync,
  type BeforeQuitHost,
  type DataDirOptions,
} from './atomic-fs';

export const WORKSPACE_FILE_NAME = 'workspace.json';
export const WORKSPACE_SCHEMA_VERSION = 1 as const;
export const DEFAULT_WORKSPACE_SAVE_DEBOUNCE_MS = 300;

const VALID_TAB_BAR_MODES = new Set<TabBarMode>(['hidden', 'top', 'side']);
const VALID_VISIBLE_TAB_BAR_MODES = new Set<VisibleTabBarMode>(['top', 'side']);
const MAX_SPLIT_TREE_DEPTH = 64;

export interface PersistedPaneState {
  id: string;
  url: string;
  title: string;
  faviconUrl?: string;
  isMuted?: boolean;
  isSleeping?: boolean;
  sleptAt?: number;
  lastActiveAt?: number;
}

export interface PersistedTabState {
  id: string;
  title: string;
  customTitle?: string;
  group: TabGroup;
  faviconUrl?: string;
  root: SplitTreeNode | null;
  activePaneId: string;
  isPinned?: boolean;
}

export interface PersistedFloatingPaneState {
  paneId: string;
  tabId: string;
  rect: Rect;
  zIndex: number;
  alwaysOnTop: boolean;
}

export interface PersistedTabGroupState {
  id: string;
  name: string;
  collapsed?: boolean;
}

export interface PersistedWorkspaceExtras {
  paneHeaderAutoHide?: boolean;
  windowBounds?: Rect;
}

export interface PersistedWorkspacePayload extends PersistedWorkspaceExtras {
  tabBarMode: TabBarMode;
  lastVisibleTabBarMode: VisibleTabBarMode;
  sidebarWidth: number;
  tabs: PersistedTabState[];
  activeTabId: string;
  panes: Record<string, PersistedPaneState>;
  floatingPanes: PersistedFloatingPaneState[];
  activePaneId: string;
  zoomedPaneId?: string | null;
  groups?: PersistedTabGroupState[];
  nextTabSeq: number;
  nextPaneSeq: number;
  nextGroupSeq?: number;
}

export interface PersistedWindowStateInput {
  state: WorkspaceState;
  extras?: PersistedWorkspaceExtras;
}

export interface PersistedWorkspaceFile {
  version: typeof WORKSPACE_SCHEMA_VERSION;
  savedAt: number;
  workspace: PersistedWorkspacePayload;
  /** Multi-window array; index 0 mirrors `workspace` for backwards compatibility with v1 readers. */
  windows?: PersistedWorkspacePayload[];
}

export interface RestoredWorkspaceResult extends PersistedWorkspaceExtras {
  state: WorkspaceState;
  savedAt: number;
}

export interface WorkspaceStoreOptions extends DataDirOptions {
  /** Override the exact file path instead of `<dataDir>/workspace.json`. */
  filePath?: string;
  /** Debounce delay in milliseconds for `save()` (default: 300). */
  debounceMs?: number;
  /** Automatically flush pending changes on `before-quit` (default: true). */
  autoBindBeforeQuit?: boolean;
  /** Optional EventEmitter-like host for `before-quit` (defaults to Electron `app`). */
  beforeQuitHost?: BeforeQuitHost | null;
  /** Move corrupt workspace files aside to `*.corrupt.<ts>` on load (default: true). */
  quarantineCorrupt?: boolean;
  /** Clock function for timestamps (defaults to `Date.now`). */
  now?: () => number;
  /** Optional diagnostic logger. */
  log?: (message: string) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function cloneRect(rect: Rect): Rect {
  return {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.round(rect.width),
    height: Math.round(rect.height),
  };
}

function parseRect(value: unknown): Rect | null {
  if (!isRecord(value)) return null;
  const { x, y, width, height } = value;
  if (
    !isFiniteNumber(x) ||
    !isFiniteNumber(y) ||
    !isFiniteNumber(width) ||
    !isFiniteNumber(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  return { x, y, width, height };
}

function cloneSplitTree(node: SplitTreeNode | null): SplitTreeNode | null {
  if (node === null) return null;
  if (node.type === 'leaf') {
    return { type: 'leaf', paneId: node.paneId };
  }
  return {
    type: 'split',
    direction: node.direction,
    children: node.children.map((child) => cloneSplitTree(child)!),
    weights: [...node.weights],
  };
}

function parseSplitTree(
  raw: unknown,
  validPaneIds: ReadonlySet<string>,
  seenPaneIds: Set<string>,
  depth = 0,
): SplitTreeNode | null {
  if (depth > MAX_SPLIT_TREE_DEPTH || !isRecord(raw)) return null;

  if (raw.type === 'leaf') {
    if (!isNonEmptyString(raw.paneId)) return null;
    if (!validPaneIds.has(raw.paneId) || seenPaneIds.has(raw.paneId)) return null;
    seenPaneIds.add(raw.paneId);
    return { type: 'leaf', paneId: raw.paneId };
  }

  if (raw.type === 'split') {
    if (raw.direction !== 'horizontal' && raw.direction !== 'vertical') return null;

    // New n-ary format: { type: 'split', direction, children, weights }
    if (Array.isArray(raw.children)) {
      if (raw.children.length < 2) return null;
      if (!Array.isArray(raw.weights) || raw.weights.length !== raw.children.length) return null;
      const weights: number[] = [];
      let weightSum = 0;
      for (const rawWeight of raw.weights) {
        if (!isFiniteNumber(rawWeight) || rawWeight <= 0) return null;
        weights.push(rawWeight);
        weightSum += rawWeight;
      }
      if (!Number.isFinite(weightSum) || weightSum <= 0) return null;
      const children: SplitTreeNode[] = [];
      for (const rawChild of raw.children) {
        const parsed = parseSplitTree(rawChild, validPaneIds, seenPaneIds, depth + 1);
        if (!parsed) return null;
        children.push(parsed);
      }
      return normalizeSplitTree({
        type: 'split',
        direction: raw.direction,
        children,
        weights,
      });
    }

    // Legacy binary format: { type: 'split', direction, ratio, first, second }
    if (!isFiniteNumber(raw.ratio) || raw.ratio <= 0 || raw.ratio >= 1) return null;
    const first = parseSplitTree(raw.first, validPaneIds, seenPaneIds, depth + 1);
    const second = parseSplitTree(raw.second, validPaneIds, seenPaneIds, depth + 1);
    if (!first || !second) return null;
    return normalizeSplitTree({
      type: 'split',
      direction: raw.direction,
      children: [first, second],
      weights: [raw.ratio, 1 - raw.ratio],
    });
  }

  return null;
}

function firstLeafId(node: SplitTreeNode | null): string | null {
  if (!node) return null;
  if (node.type === 'leaf') return node.paneId;
  for (const child of node.children) {
    const found = firstLeafId(child);
    if (found) return found;
  }
  return null;
}

function splitTreeContainsPane(node: SplitTreeNode | null, paneId: string): boolean {
  if (!node) return false;
  if (node.type === 'leaf') return node.paneId === paneId;
  return node.children.some((child) => splitTreeContainsPane(child, paneId));
}

function trailingNumericSuffix(id: string, prefix: string): number {
  if (!id.startsWith(prefix)) return 0;
  const rest = id.slice(prefix.length);
  if (!/^\d+$/.test(rest)) return 0;
  const parsed = Number.parseInt(rest, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * Strips transient runtime properties (`isLoading`, `canGoBack`, `isAudible`,
 * `urlFocusRequestId`, `commandBarOpen`) and produces a JSON-safe snapshot of
 * `WorkspaceState`.
 */
export function serializeWorkspaceState(
  state: WorkspaceState,
  extras: PersistedWorkspaceExtras = {},
): PersistedWorkspacePayload {
  const panes: Record<string, PersistedPaneState> = {};
  for (const [id, pane] of Object.entries(state.panes)) {
    const persisted: PersistedPaneState = {
      id: pane.id,
      url: pane.url,
      title: pane.title,
    };
    if (pane.faviconUrl) {
      persisted.faviconUrl = pane.faviconUrl;
    }
    if (pane.isMuted) {
      persisted.isMuted = true;
    }
    if (pane.isSleeping === true) {
      persisted.isSleeping = true;
      if (isFiniteNumber(pane.sleptAt) && pane.sleptAt >= 0) {
        persisted.sleptAt = pane.sleptAt;
      }
    }
    if (isFiniteNumber(pane.lastActiveAt) && pane.lastActiveAt >= 0) {
      persisted.lastActiveAt = pane.lastActiveAt;
    }
    panes[id] = persisted;
  }

  const tabs: PersistedTabState[] = state.tabs.map((tab) => {
    const persisted: PersistedTabState = {
      id: tab.id,
      title: tab.title,
      group: tab.group,
      root: cloneSplitTree(tab.root),
      activePaneId: tab.activePaneId,
    };
    if (typeof tab.customTitle === 'string' && tab.customTitle.trim().length > 0) {
      persisted.customTitle = tab.customTitle.trim();
    }
    if (tab.faviconUrl) {
      persisted.faviconUrl = tab.faviconUrl;
    }
    if (tab.isPinned === true) {
      persisted.isPinned = true;
    }
    return persisted;
  });

  const floatingPanes: PersistedFloatingPaneState[] = state.floatingPanes.map((entry) => ({
    paneId: entry.paneId,
    tabId: entry.tabId,
    rect: cloneRect(entry.rect),
    zIndex: entry.zIndex,
    alwaysOnTop: Boolean(entry.alwaysOnTop),
  }));

  const payload: PersistedWorkspacePayload = {
    tabBarMode: state.tabBarMode,
    lastVisibleTabBarMode: state.lastVisibleTabBarMode,
    sidebarWidth: state.sidebarWidth,
    tabs,
    activeTabId: state.activeTabId,
    panes,
    floatingPanes,
    activePaneId: state.activePaneId,
    nextTabSeq: state.nextTabSeq,
    nextPaneSeq: state.nextPaneSeq,
  };

  if (typeof state.zoomedPaneId === 'string' && state.zoomedPaneId.trim().length > 0) {
    payload.zoomedPaneId = state.zoomedPaneId;
  }

  if (Array.isArray(state.groups) && state.groups.length > 0) {
    payload.groups = state.groups.map((group) => ({
      id: group.id,
      name: group.name,
      collapsed: Boolean(group.collapsed),
    }));
  }
  if (typeof state.nextGroupSeq === 'number' && Number.isFinite(state.nextGroupSeq)) {
    payload.nextGroupSeq = Math.max(1, Math.floor(state.nextGroupSeq));
  }

  const autoHide =
    typeof extras.paneHeaderAutoHide === 'boolean'
      ? extras.paneHeaderAutoHide
      : typeof state.paneHeaderAutoHide === 'boolean'
        ? state.paneHeaderAutoHide
        : undefined;
  if (autoHide !== undefined) {
    payload.paneHeaderAutoHide = autoHide;
  }
  if (extras.windowBounds) {
    const parsedBounds = parseRect(extras.windowBounds);
    if (parsedBounds) {
      payload.windowBounds = cloneRect(parsedBounds);
    }
  }

  return payload;
}

/**
 * Validates a persisted workspace payload and restores a clean `WorkspaceState`.
 * Returns `null` if required structure or references are invalid/corrupt.
 */
export function deserializeWorkspacePayload(
  raw: unknown,
): (PersistedWorkspaceExtras & { state: WorkspaceState }) | null {
  if (!isRecord(raw)) return null;

  if (!VALID_TAB_BAR_MODES.has(raw.tabBarMode as TabBarMode)) return null;
  if (!VALID_VISIBLE_TAB_BAR_MODES.has(raw.lastVisibleTabBarMode as VisibleTabBarMode)) return null;
  if (!isFiniteNumber(raw.sidebarWidth) || raw.sidebarWidth <= 0) return null;
  if (!isRecord(raw.panes)) return null;
  if (!Array.isArray(raw.tabs) || raw.tabs.length === 0) return null;
  if (raw.floatingPanes !== undefined && !Array.isArray(raw.floatingPanes)) return null;

  // 1. Validate panes.
  const panes: Record<string, PaneState> = {};
  const validPaneIds = new Set<string>();
  let maxPaneSeq = 0;

  for (const [key, entry] of Object.entries(raw.panes)) {
    if (!isRecord(entry)) return null;
    if (!isNonEmptyString(entry.id) || entry.id !== key) return null;
    if (typeof entry.url !== 'string' || typeof entry.title !== 'string') return null;
    if (entry.faviconUrl !== undefined && typeof entry.faviconUrl !== 'string') return null;
    if (entry.isMuted !== undefined && typeof entry.isMuted !== 'boolean') return null;
    if (entry.isSleeping !== undefined && typeof entry.isSleeping !== 'boolean') return null;
    if (entry.sleptAt !== undefined && (!isFiniteNumber(entry.sleptAt) || entry.sleptAt < 0)) {
      return null;
    }
    if (
      entry.lastActiveAt !== undefined &&
      (!isFiniteNumber(entry.lastActiveAt) || entry.lastActiveAt < 0)
    ) {
      return null;
    }

    const restoredPane: PaneState = {
      id: entry.id,
      url: entry.url,
      title: entry.title,
      isLoading: false,
      canGoBack: false,
      canGoForward: false,
      isAudible: false,
      isMuted: Boolean(entry.isMuted),
      isSleeping: entry.isSleeping === true,
    };
    if (entry.faviconUrl) {
      restoredPane.faviconUrl = entry.faviconUrl;
    }
    if (restoredPane.isSleeping && isFiniteNumber(entry.sleptAt)) {
      restoredPane.sleptAt = entry.sleptAt;
    }
    if (isFiniteNumber(entry.lastActiveAt)) {
      restoredPane.lastActiveAt = entry.lastActiveAt;
    }
    panes[entry.id] = restoredPane;
    validPaneIds.add(entry.id);
    maxPaneSeq = Math.max(maxPaneSeq, trailingNumericSuffix(entry.id, 'pane-'));
  }

  if (validPaneIds.size === 0) return null;

  // 2. Validate tabs and tiled split trees.
  const tabs: TabState[] = [];
  const validTabIds = new Set<string>();
  const seenTiledPaneIds = new Set<string>();
  let maxTabSeq = 0;

  for (const entry of raw.tabs) {
    if (!isRecord(entry)) return null;
    if (!isNonEmptyString(entry.id) || validTabIds.has(entry.id)) return null;
    if (typeof entry.title !== 'string') return null;
    if (entry.customTitle !== undefined && typeof entry.customTitle !== 'string') return null;
    if (typeof entry.group !== 'string') return null;
    if (entry.faviconUrl !== undefined && typeof entry.faviconUrl !== 'string') return null;
    if (entry.isPinned !== undefined && typeof entry.isPinned !== 'boolean') return null;
    if (entry.pinned !== undefined && typeof entry.pinned !== 'boolean') return null;
    if (!isNonEmptyString(entry.activePaneId)) return null;

    let root: SplitTreeNode | null = null;
    if (entry.root !== null) {
      root = parseSplitTree(entry.root, validPaneIds, seenTiledPaneIds);
      if (!root) return null;
    }

    const isPinned =
      entry.isPinned === true || (entry.isPinned === undefined && entry.pinned === true);
    const customTitle =
      typeof entry.customTitle === 'string' && entry.customTitle.trim().length > 0
        ? entry.customTitle.trim()
        : undefined;
    const tab: TabState = {
      id: entry.id,
      title: customTitle ?? entry.title,
      ...(customTitle !== undefined ? { customTitle } : {}),
      group: entry.group as TabGroup,
      root,
      activePaneId: entry.activePaneId,
      isPinned,
    };
    if (entry.faviconUrl) {
      tab.faviconUrl = entry.faviconUrl;
    }
    tabs.push(tab);
    validTabIds.add(entry.id);
    maxTabSeq = Math.max(maxTabSeq, trailingNumericSuffix(entry.id, 'tab-'));
  }

  // 3. Validate floating panes (cannot collide with tiled panes or duplicate paneIds).
  const rawFloating = (raw.floatingPanes ?? []) as unknown[];
  const floatingPanes: FloatingPaneState[] = [];
  const seenFloatingPaneIds = new Set<string>();

  for (const entry of rawFloating) {
    if (!isRecord(entry)) return null;
    if (!isNonEmptyString(entry.paneId)) return null;
    if (!validPaneIds.has(entry.paneId)) return null;
    if (seenTiledPaneIds.has(entry.paneId) || seenFloatingPaneIds.has(entry.paneId)) return null;
    if (!isNonEmptyString(entry.tabId) || !validTabIds.has(entry.tabId)) return null;
    const rect = parseRect(entry.rect);
    if (!rect) return null;
    if (!isFiniteNumber(entry.zIndex)) return null;
    if (typeof entry.alwaysOnTop !== 'boolean') return null;

    seenFloatingPaneIds.add(entry.paneId);
    floatingPanes.push({
      paneId: entry.paneId,
      tabId: entry.tabId,
      rect,
      zIndex: entry.zIndex,
      alwaysOnTop: entry.alwaysOnTop,
    });
  }

  // Sort floating panes consistently: regular before alwaysOnTop, ascending zIndex.
  floatingPanes.sort((a, b) => {
    if (a.alwaysOnTop !== b.alwaysOnTop) return a.alwaysOnTop ? 1 : -1;
    return a.zIndex - b.zIndex;
  });
  const normalizedFloating = floatingPanes.map((entry, idx) => ({
    ...entry,
    zIndex: idx + 1,
  }));

  // Ensure every tab has at least one pane (tiled or floating) and a valid activePaneId.
  const referencedPanes = new Set<string>([...seenTiledPaneIds, ...seenFloatingPaneIds]);
  if (referencedPanes.size === 0) return null;

  for (const tab of tabs) {
    const firstTiled = firstLeafId(tab.root);
    const firstFloating = normalizedFloating.find((f) => f.tabId === tab.id)?.paneId ?? null;
    const fallbackPaneId = firstTiled ?? firstFloating;
    if (!fallbackPaneId) return null;
    if (!referencedPanes.has(tab.activePaneId)) {
      tab.activePaneId = fallbackPaneId;
    }
    tab.title = deriveTabTitle(tab, panes, normalizedFloating);
  }

  // Prune any orphaned pane entries not referenced by any tab or floating pane.
  const prunedPanes: Record<string, PaneState> = {};
  for (const paneId of referencedPanes) {
    const pane = panes[paneId];
    if (pane) {
      prunedPanes[paneId] = pane;
    }
  }

  const orderedTabs: TabState[] = [
    ...tabs.filter((tab) => tab.isPinned === true),
    ...tabs.filter((tab) => tab.isPinned !== true),
  ];

  const activeTabId =
    isNonEmptyString(raw.activeTabId) && validTabIds.has(raw.activeTabId)
      ? raw.activeTabId
      : orderedTabs[0]!.id;
  const activeTab = orderedTabs.find((t) => t.id === activeTabId) ?? orderedTabs[0]!;
  const activePaneId =
    isNonEmptyString(raw.activePaneId) && referencedPanes.has(raw.activePaneId)
      ? raw.activePaneId
      : activeTab.activePaneId;

  if (
    raw.zoomedPaneId !== undefined &&
    raw.zoomedPaneId !== null &&
    !isNonEmptyString(raw.zoomedPaneId)
  ) {
    return null;
  }
  const zoomedPaneId =
    isNonEmptyString(raw.zoomedPaneId) && splitTreeContainsPane(activeTab.root, raw.zoomedPaneId)
      ? raw.zoomedPaneId
      : null;

  const rawNextTabSeq =
    isFiniteNumber(raw.nextTabSeq) && raw.nextTabSeq >= 1 ? Math.floor(raw.nextTabSeq) : 1;
  const rawNextPaneSeq =
    isFiniteNumber(raw.nextPaneSeq) && raw.nextPaneSeq >= 1 ? Math.floor(raw.nextPaneSeq) : 1;

  // Restore dynamic sidebar tab groups when present and valid.
  let groups: TabGroupState[] | undefined;
  let maxGroupSeq = 0;
  if (Array.isArray(raw.groups)) {
    const seenGroupIds = new Set<string>();
    const parsedGroups: TabGroupState[] = [];
    for (const entry of raw.groups) {
      if (!isRecord(entry)) return null;
      if (!isNonEmptyString(entry.id) || !isNonEmptyString(entry.name)) return null;
      if (entry.collapsed !== undefined && typeof entry.collapsed !== 'boolean') return null;
      if (seenGroupIds.has(entry.id)) continue;
      seenGroupIds.add(entry.id);
      parsedGroups.push({
        id: entry.id.trim(),
        name: entry.name.trim(),
        collapsed: Boolean(entry.collapsed),
      });
      maxGroupSeq = Math.max(maxGroupSeq, trailingNumericSuffix(entry.id, 'group-'));
    }
    if (parsedGroups.length > 0) {
      groups = parsedGroups;
    }
  }
  const rawNextGroupSeq =
    isFiniteNumber(raw.nextGroupSeq) && raw.nextGroupSeq >= 1
      ? Math.floor(raw.nextGroupSeq)
      : undefined;
  const nextGroupSeq =
    rawNextGroupSeq !== undefined || maxGroupSeq > 0
      ? Math.max(rawNextGroupSeq ?? 1, maxGroupSeq + 1)
      : undefined;

  const state: WorkspaceState = {
    tabBarMode: raw.tabBarMode as TabBarMode,
    lastVisibleTabBarMode: raw.lastVisibleTabBarMode as VisibleTabBarMode,
    sidebarWidth: raw.sidebarWidth,
    tabs: orderedTabs,
    activeTabId,
    panes: prunedPanes,
    floatingPanes: normalizedFloating,
    activePaneId,
    zoomedPaneId,
    nextTabSeq: Math.max(rawNextTabSeq, maxTabSeq + 1),
    nextPaneSeq: Math.max(rawNextPaneSeq, maxPaneSeq + 1),
  };
  if (groups) {
    state.groups = groups;
  }
  if (nextGroupSeq !== undefined) {
    state.nextGroupSeq = nextGroupSeq;
  }
  if (typeof raw.paneHeaderAutoHide === 'boolean') {
    state.paneHeaderAutoHide = raw.paneHeaderAutoHide;
  }

  const result: PersistedWorkspaceExtras & { state: WorkspaceState } = { state };
  if (typeof raw.paneHeaderAutoHide === 'boolean') {
    result.paneHeaderAutoHide = raw.paneHeaderAutoHide;
  }
  if (raw.windowBounds !== undefined) {
    const bounds = parseRect(raw.windowBounds);
    if (bounds) {
      result.windowBounds = bounds;
    }
  }

  return result;
}

export class WorkspaceStore {
  readonly dataDir: string;
  readonly filePath: string;
  readonly debounceMs: number;

  private readonly quarantineCorrupt: boolean;
  private readonly now: () => number;
  private readonly log?: (message: string) => void;
  private readonly unbindBeforeQuit: () => void;

  private pendingPayloads: PersistedWorkspacePayload[] | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(options: WorkspaceStoreOptions = {}) {
    if (options.filePath?.trim()) {
      this.filePath = path.resolve(options.filePath.trim());
      this.dataDir = path.dirname(this.filePath);
    } else {
      this.dataDir = resolveDataDir(options);
      this.filePath = path.join(this.dataDir, WORKSPACE_FILE_NAME);
    }

    this.debounceMs =
      typeof options.debounceMs === 'number' && Number.isFinite(options.debounceMs) && options.debounceMs >= 0
        ? options.debounceMs
        : DEFAULT_WORKSPACE_SAVE_DEBOUNCE_MS;
    this.quarantineCorrupt = options.quarantineCorrupt ?? true;
    this.now = options.now ?? Date.now;
    this.log = options.log;

    const autoBind = options.autoBindBeforeQuit ?? true;
    this.unbindBeforeQuit = autoBind
      ? bindBeforeQuit(() => {
          this.flush();
        }, options.beforeQuitHost)
      : () => undefined;
  }

  /**
   * Loads and validates `<userData>/workspace.json`.
   * Returns `null` when the file is absent or corrupt (quarantining corrupt files).
   * For multi-window files, returns the primary (first) window state.
   */
  load(): RestoredWorkspaceResult | null {
    const windows = this.loadWindows();
    return windows.length > 0 ? windows[0]! : null;
  }

  /**
   * Loads and validates all persisted window states from `<userData>/workspace.json`.
   * Supports both multi-window arrays (`windows: [...]`) and legacy single-window v1 files.
   * Returns an empty array when absent or corrupt (quarantining corrupt files).
   */
  loadWindows(): RestoredWorkspaceResult[] {
    const readResult = readJsonFileSync<unknown>(this.filePath, {
      quarantineCorrupt: this.quarantineCorrupt,
      log: this.log,
    });
    if (!readResult.ok) {
      return [];
    }

    const parsed = readResult.data;
    if (
      !isRecord(parsed) ||
      parsed.version !== WORKSPACE_SCHEMA_VERSION ||
      !isFiniteNumber(parsed.savedAt)
    ) {
      this.log?.(`[tilde:storage] unsupported or malformed workspace envelope in ${this.filePath}`);
      if (this.quarantineCorrupt) {
        quarantineCorruptFileSync(this.filePath, this.log);
      }
      return [];
    }

    const restoredList: RestoredWorkspaceResult[] = [];
    if (Array.isArray(parsed.windows) && parsed.windows.length > 0) {
      for (const rawWindow of parsed.windows) {
        const restored = deserializeWorkspacePayload(rawWindow);
        if (restored) {
          restoredList.push({
            ...restored,
            savedAt: parsed.savedAt,
          });
        }
      }
      if (restoredList.length > 0) {
        return restoredList;
      }
      // Fall back to `parsed.workspace` only if `windows` had no valid entries.
      const fallback = deserializeWorkspacePayload(parsed.workspace);
      if (fallback) {
        return [{ ...fallback, savedAt: parsed.savedAt }];
      }
      this.log?.(`[tilde:storage] invalid workspace payload in ${this.filePath}`);
      if (this.quarantineCorrupt) {
        quarantineCorruptFileSync(this.filePath, this.log);
      }
      return [];
    }

    const restored = deserializeWorkspacePayload(parsed.workspace);
    if (!restored) {
      this.log?.(`[tilde:storage] invalid workspace payload in ${this.filePath}`);
      if (this.quarantineCorrupt) {
        quarantineCorruptFileSync(this.filePath, this.log);
      }
      return [];
    }

    return [{ ...restored, savedAt: parsed.savedAt }];
  }

  /**
   * Schedules a debounced atomic save of `state` (~300ms default).
   * Rapid consecutive calls coalesce into a single write of the latest state.
   */
  save(state: WorkspaceState, extras?: PersistedWorkspaceExtras): void {
    this.savePayload(serializeWorkspaceState(state, extras));
  }

  /**
   * Schedules a debounced atomic save of an already-serialized payload.
   */
  savePayload(payload: PersistedWorkspacePayload): void {
    this.saveWindowPayloads([payload], false);
  }

  /**
   * Schedules a debounced atomic save of multiple window states.
   */
  saveWindows(entries: readonly PersistedWindowStateInput[]): void {
    if (entries.length === 0) return;
    const payloads = entries.map((entry) => serializeWorkspaceState(entry.state, entry.extras));
    this.saveWindowPayloads(payloads, true);
  }

  /**
   * Schedules a debounced atomic save of serialized window payloads.
   */
  saveWindowPayloads(payloads: readonly PersistedWorkspacePayload[], _multiWindow = true): void {
    if (this.disposed || payloads.length === 0) return;
    this.pendingPayloads = [...payloads];
    this.clearTimer();

    if (this.debounceMs === 0) {
      this.flush();
      return;
    }

    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.flush();
    }, this.debounceMs);
    this.debounceTimer.unref?.();
  }

  /**
   * Immediately writes `state` atomically to disk, cancelling any pending debounced write.
   */
  saveNow(state: WorkspaceState, extras?: PersistedWorkspaceExtras): boolean {
    return this.savePayloadNow(serializeWorkspaceState(state, extras));
  }

  /**
   * Immediately writes a serialized payload atomically to disk.
   */
  savePayloadNow(payload: PersistedWorkspacePayload): boolean {
    this.clearTimer();
    this.pendingPayloads = null;
    return this.writePayloadsSync([payload]);
  }

  /**
   * Immediately writes an array of window states atomically to disk.
   */
  saveWindowsNow(entries: readonly PersistedWindowStateInput[]): boolean {
    if (entries.length === 0) return false;
    const payloads = entries.map((entry) => serializeWorkspaceState(entry.state, entry.extras));
    return this.saveWindowPayloadsNow(payloads);
  }

  /**
   * Immediately writes serialized window payloads atomically to disk.
   */
  saveWindowPayloadsNow(payloads: readonly PersistedWorkspacePayload[]): boolean {
    if (payloads.length === 0) return false;
    this.clearTimer();
    this.pendingPayloads = null;
    return this.writePayloadsSync(payloads);
  }

  /**
   * Synchronously flushes any pending debounced save to disk.
   * Safe to call from Electron `before-quit`. Returns `true` if a pending payload was written.
   */
  flush(): boolean {
    this.clearTimer();
    const payloads = this.pendingPayloads;
    if (!payloads || payloads.length === 0) {
      return false;
    }
    this.pendingPayloads = null;
    return this.writePayloadsSync(payloads);
  }

  hasPendingSave(): boolean {
    return this.pendingPayloads !== null;
  }

  /**
   * Flushes pending state (unless `{ flush: false }`), cancels timers, and
   * unbinds the `before-quit` listener.
   */
  dispose(options: { flush?: boolean } = {}): void {
    if (this.disposed) return;
    if (options.flush !== false) {
      this.flush();
    } else {
      this.clearTimer();
      this.pendingPayloads = null;
    }
    this.disposed = true;
    this.unbindBeforeQuit();
  }

  private clearTimer(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  private writePayloadsSync(payloads: readonly PersistedWorkspacePayload[]): boolean {
    const primary = payloads[0];
    if (!primary) return false;
    const file: PersistedWorkspaceFile = {
      version: WORKSPACE_SCHEMA_VERSION,
      savedAt: this.now(),
      workspace: primary,
      ...(payloads.length > 1 ? { windows: [...payloads] } : {}),
    };
    try {
      writeJsonAtomicSync(this.filePath, file, { pretty: true });
      return true;
    } catch (error) {
      this.log?.(`[tilde:storage] failed saving workspace to ${this.filePath}: ${String(error)}`);
      return false;
    }
  }
}

export function createWorkspaceStore(options?: WorkspaceStoreOptions): WorkspaceStore {
  return new WorkspaceStore(options);
}
