/**
 * Workspace controller backed by `@tilde/tiling-core`'s WorkspaceEngine.
 */
import {
  DEFAULT_SIDEBAR_WIDTH,
  WorkspaceEngine,
  applyDrop,
  collectLeafIds,
  deriveTabTitle,
  normalizeSplitTree,
  normalizeWeights,
  parseDroppedLinkUrl,
  prunePaneFocusOrder,
  recordPaneFocus,
  sanitizeHttpUrl,
  type ActiveDrop as CoreActiveDrop,
  type DragOverlaySnapshot as CoreDragOverlaySnapshot,
  type FloatingPaneState,
  type PaneState,
  type SplitTreeNode,
  type PaneMetaPatch,
  type WorkspaceSnapshot as CoreWorkspaceSnapshot,
  type WorkspaceState,
} from '@tilde/tiling-core';
import type {
  DockDirection,
  DragOverlaySnapshot,
  LinkDragStartPayload,
  LinkDropPayload,
  Point,
  Rect,
  SplitDirection,
  SwapDirection,
  WorkspaceSnapshot,
} from '../shared/contract';
import type {
  OpenWorkspaceTarget,
  PaneMetadataPatch,
  ResolvedWorkspaceSearchSettings,
  TransferredPanePayload,
  TransferredTabPayload,
  WorkspaceController,
  WorkspaceControllerOptions,
  WorkspaceSearchSettings,
} from './engine-adapter';
import { hostnameOf, normalizeAddressInput, type SearchUrlOptions } from './url';

type DragSessionState =
  | {
      kind: 'pane';
      draggedPaneId: string;
      pointerX: number;
      pointerY: number;
      shiftPressed: boolean;
      altPressed: boolean;
    }
  | {
      kind: 'link';
      url: string;
      title?: string;
      sourcePaneId: string | null;
      isExternal: boolean;
      pointerX: number;
      pointerY: number;
      altPressed: boolean;
    }
  | {
      kind: 'external-pane';
      paneId: string;
      url: string;
      title: string;
      faviconUrl?: string;
      pointerX: number;
      pointerY: number;
      altPressed: boolean;
    };

function toContractSnapshot(snapshot: CoreWorkspaceSnapshot): WorkspaceSnapshot {
  const {
    tabGroups: _ignoredTabGroups,
    tabs,
    ...rest
  } = snapshot as CoreWorkspaceSnapshot & { tabGroups?: unknown };
  return {
    ...rest,
    tabs: tabs.map((tab) => {
      const { group: _ignoredGroup, ...tabRest } = tab as typeof tab & { group?: unknown };
      return tabRest;
    }),
  } as WorkspaceSnapshot;
}

function toContractDragSnapshot(snapshot: CoreDragOverlaySnapshot | null): DragOverlaySnapshot | null {
  return snapshot as DragOverlaySnapshot | null;
}

function paneTitleForUrl(url: string): string {
  if (!url || url === 'about:blank') return 'New Tab';
  return hostnameOf(url) || 'New Tab';
}

function remapSplitTree(
  node: SplitTreeNode | null,
  idMap: ReadonlyMap<string, string>,
): SplitTreeNode | null {
  if (!node) return null;
  if (node.type === 'leaf') {
    const mapped = idMap.get(node.paneId) ?? node.paneId;
    return { type: 'leaf', paneId: mapped };
  }
  const normWeights = normalizeWeights(node.weights, node.children.length);
  const mappedChildren: SplitTreeNode[] = [];
  const mappedWeights: number[] = [];
  for (let i = 0; i < node.children.length; i += 1) {
    const mapped = remapSplitTree(node.children[i]!, idMap);
    if (mapped) {
      mappedChildren.push(mapped);
      mappedWeights.push(normWeights[i]!);
    }
  }
  if (mappedChildren.length === 0) return null;
  if (mappedChildren.length === 1) return mappedChildren[0]!;
  return normalizeSplitTree({
    type: 'split',
    direction: node.direction,
    children: mappedChildren,
    weights: mappedWeights,
  });
}

function cloneSplitTree(node: SplitTreeNode | null): SplitTreeNode | null {
  if (!node) return null;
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

export interface ResolveInitialWindowUrlInput {
  explicitUrl?: string;
  envHomeUrl?: string;
  startupBehavior?: 'restore' | 'blank' | 'homepage';
  homepageUrl?: string;
}

/**
 * Resolves the initial URL for a freshly opened Tilde window when no saved
 * `WorkspaceState` is being restored.
 *
 * Precedence:
 * 1. Explicit `explicitUrl` (`options.initialUrl`)
 * 2. `envHomeUrl` (`process.env.TILDE_HOME_URL`)
 * 3. `'about:blank'` whenever `startupBehavior === 'blank'`
 * 4. Configured `homepageUrl` when `startupBehavior === 'homepage'` or non-blank
 * 5. `'about:blank'`
 */
export function resolveInitialWindowUrl(input: ResolveInitialWindowUrlInput = {}): string {
  const explicit = input.explicitUrl?.trim();
  if (explicit) return explicit;

  const envUrl = input.envHomeUrl?.trim();
  if (envUrl) return envUrl;

  if (input.startupBehavior === 'blank') {
    return 'about:blank';
  }

  const configuredHomepage = input.homepageUrl?.trim();
  if (
    configuredHomepage &&
    (input.startupBehavior === 'homepage' || configuredHomepage.toLowerCase() !== 'about:blank')
  ) {
    return configuredHomepage;
  }

  return 'about:blank';
}

/**
 * Creates a clean standalone 1-tab, 1-pane `WorkspaceState` with no demo tabs
 * and no `customTitle`, so the tab title automatically tracks navigation.
 */
export function createSingleTabWorkspaceState(
  url = 'about:blank',
  options: { tabBarMode?: WorkspaceState['tabBarMode']; paneHeaderAutoHide?: boolean } = {},
): WorkspaceState {
  const tabId = 'tab-1';
  const paneId = 'pane-1';
  const paneTitle = paneTitleForUrl(url);
  const pane: PaneState = {
    id: paneId,
    url,
    title: paneTitle,
    isLoading: false,
    canGoBack: false,
    canGoForward: false,
    isAudible: false,
    isMuted: false,
    isSleeping: false,
    lastActiveAt: Date.now(),
  };
  const panes: Record<string, PaneState> = { [paneId]: pane };
  const tabBase: WorkspaceState['tabs'][number] = {
    id: tabId,
    title: paneTitle,
    root: { type: 'leaf', paneId },
    activePaneId: paneId,
    paneFocusOrder: [paneId],
    isPinned: false,
  };
  const tab: WorkspaceState['tabs'][number] = {
    ...tabBase,
    title: deriveTabTitle(tabBase, panes, []),
  };
  const tabBarMode = options.tabBarMode ?? 'top';
  return {
    tabBarMode,
    lastVisibleTabBarMode: tabBarMode === 'hidden' ? 'top' : tabBarMode,
    sidebarWidth: DEFAULT_SIDEBAR_WIDTH,
    paneHeaderAutoHide: options.paneHeaderAutoHide ?? true,
    tabs: [tab],
    activeTabId: tabId,
    panes,
    floatingPanes: [],
    activePaneId: paneId,
    nextTabSeq: 2,
    nextPaneSeq: 2,
    closedHistory: [],
    zoomedPaneId: null,
  };
}

/**
 * Creates a clean standalone `WorkspaceState` initialized from a detached tab
 * transfer payload (preserving its full split tree, pane URLs, and floating panes).
 */
export function createWorkspaceStateFromTabTransfer(
  payload: TransferredTabPayload,
  options: { tabBarMode?: WorkspaceState['tabBarMode']; paneHeaderAutoHide?: boolean } = {},
): WorkspaceState {
  const base = createSingleTabWorkspaceState('about:blank', options);
  const idMap = new Map<string, string>();
  let paneSeq = 1;
  const panes: Record<string, PaneState> = {};
  for (const [oldId, pane] of Object.entries(payload.panes)) {
    const newId = `pane-${paneSeq++}`;
    idMap.set(oldId, newId);
    panes[newId] = {
      id: newId,
      url: pane.url,
      title: pane.title || paneTitleForUrl(pane.url),
      ...(pane.faviconUrl ? { faviconUrl: pane.faviconUrl } : {}),
      isLoading: false,
      canGoBack: false,
      canGoForward: false,
      isAudible: false,
      isMuted: Boolean(pane.isMuted),
    };
  }

  if (Object.keys(panes).length === 0) {
    return base;
  }

  const tabId = 'tab-1';
  const mappedRoot = remapSplitTree(payload.root, idMap);
  const mappedActivePaneId =
    idMap.get(payload.activePaneId) ?? Object.keys(panes)[0]!;
  const floatingPanes: FloatingPaneState[] = payload.floatingPanes
    .map((fp, idx) => {
      const mappedPaneId = idMap.get(fp.paneId);
      if (!mappedPaneId) return null;
      return {
        paneId: mappedPaneId,
        tabId,
        rect: { ...fp.rect },
        zIndex: idx + 1,
        alwaysOnTop: Boolean(fp.alwaysOnTop),
      };
    })
    .filter((entry): entry is FloatingPaneState => entry !== null);

  const validTabPaneIds = new Set<string>([
    ...collectLeafIds(mappedRoot),
    ...floatingPanes.map((fp) => fp.paneId),
  ]);
  const mappedFocusOrder = prunePaneFocusOrder(
    payload.paneFocusOrder
      ?.map((oldId) => idMap.get(oldId))
      .filter((id): id is string => Boolean(id)),
    validTabPaneIds,
  );
  const customTitle = payload.customTitle?.trim() || undefined;
  const tabBase = {
    id: tabId,
    title: customTitle || payload.title || panes[mappedActivePaneId]?.title || 'New Tab',
    ...(customTitle ? { customTitle } : {}),
    ...(payload.faviconUrl ? { faviconUrl: payload.faviconUrl } : {}),
    root: mappedRoot,
    activePaneId: mappedActivePaneId,
    paneFocusOrder: recordPaneFocus(mappedFocusOrder, mappedActivePaneId),
  } as WorkspaceState['tabs'][number];
  // Runtime compatibility until @tilde/tiling-core removes TabState.group.
  (tabBase as unknown as Record<string, unknown>).group = '';
  const tab = {
    ...tabBase,
    title: deriveTabTitle(tabBase, panes, floatingPanes),
  };
  return {
    ...base,
    tabBarMode: options.tabBarMode ?? base.tabBarMode,
    ...(typeof options.paneHeaderAutoHide === 'boolean'
      ? { paneHeaderAutoHide: options.paneHeaderAutoHide }
      : {}),
    tabs: [tab],
    activeTabId: tabId,
    activePaneId: mappedActivePaneId,
    panes,
    floatingPanes,
    nextTabSeq: 2,
    nextPaneSeq: paneSeq,
  };
}

/**
 * Creates a clean standalone `WorkspaceState` initialized from a detached pane
 * transfer payload.
 */
export function createWorkspaceStateFromPaneTransfer(
  payload: TransferredPanePayload,
  options: { tabBarMode?: WorkspaceState['tabBarMode']; paneHeaderAutoHide?: boolean } = {},
): WorkspaceState {
  return createWorkspaceStateFromTabTransfer(
    {
      title: payload.title || paneTitleForUrl(payload.url),
      ...(payload.faviconUrl ? { faviconUrl: payload.faviconUrl } : {}),
      root: { type: 'leaf', paneId: payload.id },
      activePaneId: payload.id,
      panes: { [payload.id]: payload },
      floatingPanes: [],
    },
    options,
  );
}

export class TilingCoreWorkspaceController implements WorkspaceController {
  readonly kind = '@tilde/tiling-core';

  private state: WorkspaceState;
  private windowSize = { width: 1440, height: 900 };
  private windowFocused = true;
  private searchSettings: ResolvedWorkspaceSearchSettings = {
    searchEngine: 'google',
    customSearchUrl: '',
    newPaneUrl: '',
    blankLinkTarget: 'split',
  };

  private dragSession: DragSessionState | null = null;
  private dragSnapshot: DragOverlaySnapshot | null = null;

  private readonly listeners = new Set<(snapshot: WorkspaceSnapshot) => void>();
  private readonly dragListeners = new Set<(state: DragOverlaySnapshot | null) => void>();
  private readonly onStatePersist?: (state: WorkspaceState) => void;

  constructor(options: WorkspaceControllerOptions = {}) {
    this.onStatePersist = options.onStatePersist;
    if (options.searchSettings) {
      this.setSearchSettings(options.searchSettings);
    }
    if (options.initialState) {
      this.state = options.initialState;
    } else {
      const initialUrl = options.initialUrl?.trim();
      if (initialUrl) {
        const normalized = this.normalizeAddress(initialUrl);
        this.state = createSingleTabWorkspaceState(normalized);
      } else {
        this.state = WorkspaceEngine.createInitial();
      }
    }
  }

  private getSearchUrlOptions(): SearchUrlOptions {
    return {
      searchEngine: this.searchSettings.searchEngine,
      customSearchUrl: this.searchSettings.customSearchUrl,
    };
  }

  private normalizeAddress(input: string): string {
    return normalizeAddressInput(input, this.getSearchUrlOptions());
  }

  private resolveConfiguredNewPaneUrl(): string | undefined {
    const configured = this.searchSettings.newPaneUrl.trim();
    if (!configured) return undefined;
    return this.normalizeAddress(configured);
  }

  // ---------------------------------------------------------------- plumbing

  private emit(): void {
    if (this.listeners.size === 0) return;
    const snapshot = this.getSnapshot();
    for (const listener of [...this.listeners]) listener(snapshot);
  }

  private emitDrag(): void {
    if (this.dragListeners.size === 0) return;
    for (const listener of [...this.dragListeners]) listener(this.dragSnapshot);
  }

  private apply(next: WorkspaceState): boolean {
    if (next === this.state) return false;
    this.state = next;
    this.onStatePersist?.(this.state);
    this.emit();
    return true;
  }

  subscribe(listener: (snapshot: WorkspaceSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  subscribeDrag(listener: (state: DragOverlaySnapshot | null) => void): () => void {
    this.dragListeners.add(listener);
    return () => {
      this.dragListeners.delete(listener);
    };
  }

  getAllPaneIds(): string[] {
    return Object.keys(this.state.panes);
  }

  getWorkspaceState(): WorkspaceState {
    return this.state;
  }

  getPaneIdsForTab(tabId: string): string[] {
    const tab = this.state.tabs.find((candidate) => candidate.id === tabId);
    if (!tab) return [];
    const ids = new Set<string>(collectLeafIds(tab.root));
    for (const fp of this.state.floatingPanes) {
      if (fp.tabId === tabId) ids.add(fp.paneId);
    }
    return [...ids];
  }

  getTabIdForPane(paneId: string): string | null {
    for (const tab of this.state.tabs) {
      if (collectLeafIds(tab.root).includes(paneId)) return tab.id;
    }
    const fp = this.state.floatingPanes.find((entry) => entry.paneId === paneId);
    return fp ? fp.tabId : null;
  }

  getAllOpenTargets(): OpenWorkspaceTarget[] {
    const targets: OpenWorkspaceTarget[] = [];
    const floatingIds = new Set(this.state.floatingPanes.map((fp) => fp.paneId));
    const activeTabId = this.state.activeTabId;
    const activePaneId = this.state.activePaneId;

    for (const tab of this.state.tabs) {
      const paneIds = this.getPaneIdsForTab(tab.id);
      const isTabActive = tab.id === activeTabId;
      for (const paneId of paneIds) {
        const pane = this.state.panes[paneId];
        if (!pane || !pane.url) continue;
        targets.push({
          kind: isTabActive ? 'open-pane' : 'open-tab',
          paneId: pane.id,
          tabId: tab.id,
          url: pane.url,
          title: pane.title || tab.title,
          ...(pane.faviconUrl ? { faviconUrl: pane.faviconUrl } : {}),
          isFloating: floatingIds.has(pane.id),
          isActive: pane.id === activePaneId,
        });
      }
    }
    return targets;
  }

  // --------------------------------------------------------------- snapshots

  getSnapshot(): WorkspaceSnapshot {
    const coreSnapshot = WorkspaceEngine.computeWorkspaceSnapshot(
      this.state,
      this.windowSize,
      this.windowFocused,
    );
    const base = toContractSnapshot(coreSnapshot);
    const zoomedPaneId = coreSnapshot.zoomedPaneId ?? null;
    const tabsById = new Map(this.state.tabs.map((tab) => [tab.id, tab]));

    const tabs = base.tabs.map((tab) => {
      const paneIds = this.getPaneIdsForTab(tab.id);
      let hasMuted = false;
      let hasUnmutedAudible = false;
      let sleepingPaneCount = 0;
      for (const id of paneIds) {
        const pane = this.state.panes[id];
        if (!pane) continue;
        if (pane.isMuted) hasMuted = true;
        else if (pane.isAudible) hasUnmutedAudible = true;
        if (pane.isSleeping === true) sleepingPaneCount += 1;
      }
      const pinned = tabsById.get(tab.id)?.isPinned === true;
      return {
        ...tab,
        isMuted: hasMuted && !hasUnmutedAudible,
        pinned,
        sleepingPaneCount,
      };
    });

    const panes = base.panes.map((pane) => {
      const meta = this.state.panes[pane.id];
      const isSleeping = meta?.isSleeping === true;
      const sleptAt = isSleeping ? meta?.sleptAt : undefined;
      const enriched = {
        ...pane,
        isSleeping,
        isZoomed: zoomedPaneId !== null && pane.id === zoomedPaneId,
      };
      if (sleptAt !== undefined) {
        enriched.sleptAt = sleptAt;
      } else {
        delete enriched.sleptAt;
      }
      return enriched;
    });

    const floatingPanes = base.floatingPanes.map((pane) => {
      const meta = this.state.panes[pane.id];
      const isSleeping = meta?.isSleeping === true;
      const sleptAt = isSleeping ? meta?.sleptAt : undefined;
      const enriched = {
        ...pane,
        isSleeping,
        isZoomed: false,
      };
      if (sleptAt !== undefined) {
        enriched.sleptAt = sleptAt;
      } else {
        delete enriched.sleptAt;
      }
      return enriched;
    });

    return {
      ...base,
      tabs,
      panes,
      floatingPanes,
      zoomedPaneId,
    };
  }

  setWindowSize(size: { width: number; height: number }): void {
    const width = Math.max(0, Math.round(size.width));
    const height = Math.max(0, Math.round(size.height));
    if (width === this.windowSize.width && height === this.windowSize.height) return;
    this.windowSize = { width, height };
    this.emit();
  }

  setWindowFocused(focused: boolean): void {
    if (focused === this.windowFocused) return;
    this.windowFocused = focused;
    this.emit();
  }

  // -------------------------------------------------------------------- tabs

  createTab(options: { url?: string } = {}): string {
    const normalizedUrl = options.url?.trim()
      ? this.normalizeAddress(options.url)
      : this.resolveConfiguredNewPaneUrl();
    const title = normalizedUrl ? paneTitleForUrl(normalizedUrl) : 'New Tab';
    const beforeIds = new Set(this.state.tabs.map((tab) => tab.id));
    const next = WorkspaceEngine.createTab(this.state, {
      ...(normalizedUrl ? { url: normalizedUrl } : {}),
      title,
    });
    this.apply(next);
    const created = next.tabs.find((tab) => !beforeIds.has(tab.id));
    return created ? created.id : next.activeTabId;
  }

  selectTab(tabId: string): void {
    this.apply(WorkspaceEngine.selectTab(this.state, tabId));
  }

  cycleTab(delta: 1 | -1): void {
    this.apply(WorkspaceEngine.cycleTab(this.state, delta));
  }

  selectTabByIndex(index: number): void {
    this.apply(WorkspaceEngine.selectTabByIndex(this.state, index));
  }

  closeTab(tabId?: string, options?: { force?: boolean } | boolean): void {
    const id = tabId ?? this.state.activeTabId;
    this.apply(WorkspaceEngine.closeTab(this.state, id, options));
  }

  reopenLastClosed(): boolean {
    const next = WorkspaceEngine.reopenLastClosed(this.state, this.windowSize);
    return this.apply(next);
  }

  setTabPinned(tabId: string, pinned: boolean): void {
    this.apply(WorkspaceEngine.togglePinTab(this.state, tabId, pinned));
  }

  renameTab(tabId: string, title: string): void {
    this.apply(WorkspaceEngine.renameTab(this.state, tabId, title));
  }

  duplicateTab(tabId?: string): string | null {
    const beforeIds = new Set(this.state.tabs.map((tab) => tab.id));
    const next = WorkspaceEngine.duplicateTab(this.state, tabId);
    if (!this.apply(next)) return null;
    const created = next.tabs.find((tab) => !beforeIds.has(tab.id));
    return created ? created.id : next.activeTabId;
  }

  setPaneHeaderAutoHide(enabled: boolean): void {
    this.apply(WorkspaceEngine.setPaneHeaderAutoHide(this.state, enabled));
  }

  togglePaneHeaderAutoHide(): void {
    this.apply(WorkspaceEngine.togglePaneHeaderAutoHide(this.state));
  }

  isPaneHeaderAutoHide(): boolean {
    return this.state.paneHeaderAutoHide !== false;
  }

  reorderTab(tabId: string, beforeTabId?: string): void {
    const tabIndex = this.state.tabs.findIndex((tab) => tab.id === tabId);
    if (tabIndex === -1) return;
    const moved = this.state.tabs[tabIndex]!;
    if (beforeTabId && beforeTabId !== tabId) {
      const target = this.state.tabs.find((tab) => tab.id === beforeTabId);
      if (!target || Boolean(target.isPinned) !== Boolean(moved.isPinned)) return;
    }

    const withoutMoved = this.state.tabs.filter((tab) => tab.id !== tabId);
    if (beforeTabId && beforeTabId !== tabId) {
      const targetIdx = withoutMoved.findIndex((tab) => tab.id === beforeTabId);
      if (targetIdx !== -1) {
        withoutMoved.splice(targetIdx, 0, moved);
      } else {
        withoutMoved.push(moved);
      }
    } else if (moved.isPinned === true) {
      const pinnedCount = withoutMoved.filter((tab) => tab.isPinned === true).length;
      withoutMoved.splice(pinnedCount, 0, moved);
    } else {
      withoutMoved.push(moved);
    }

    this.apply({ ...this.state, tabs: withoutMoved });
  }

  toggleTabBar(): void {
    this.apply(WorkspaceEngine.toggleTabBar(this.state));
  }

  toggleTabBarOrientation(): void {
    this.apply(WorkspaceEngine.toggleTabBarOrientation(this.state));
  }

  setTabBarMode(mode: 'hidden' | 'top' | 'side'): void {
    this.apply(WorkspaceEngine.setTabBarMode(this.state, mode));
  }

  resizeSidebar(width: number): void {
    this.apply(WorkspaceEngine.resizeSidebar(this.state, width));
  }

  // ------------------------------------------------------------------- panes

  focusPane(paneId: string): void {
    this.apply(WorkspaceEngine.focusPane(this.state, paneId));
  }

  focusPaneInDirection(direction: SwapDirection | DockDirection): void {
    this.apply(WorkspaceEngine.focusPaneInDirection(this.state, direction, this.windowSize));
  }

  navigatePane(paneId: string, input: string): void {
    const pane = this.state.panes[paneId];
    if (!pane) return;
    const normalized = this.normalizeAddress(input);
    const patch: PaneMetaPatch = { url: normalized };
    if (normalized === 'about:blank') {
      patch.title = 'New Tab';
    } else if (pane.url !== normalized) {
      patch.title = paneTitleForUrl(normalized);
    }
    let next = WorkspaceEngine.updatePaneMeta(this.state, paneId, patch);
    if (pane.isSleeping) {
      next = WorkspaceEngine.setPaneSleeping(next, paneId, false);
    }
    this.apply(next);
  }

  splitPane(paneId: string, direction: DockDirection, url?: string): string | null {
    const source = this.state.panes[paneId];
    if (!source) return null;
    const coreDirection: SplitDirection =
      direction === 'top' || direction === 'bottom' ? 'vertical' : 'horizontal';
    const configuredNewPaneUrl = this.resolveConfiguredNewPaneUrl();
    const inheritsUrl = url === undefined && configuredNewPaneUrl === undefined;
    const initialUrl =
      url !== undefined
        ? this.normalizeAddress(url)
        : (configuredNewPaneUrl ?? source.url);
    const beforePanes = new Set(Object.keys(this.state.panes));
    let next = WorkspaceEngine.splitPane(this.state, paneId, coreDirection, initialUrl);
    if (next === this.state) return null;
    const newPaneId = Object.keys(next.panes).find((id) => !beforePanes.has(id)) ?? null;
    if (!newPaneId) return null;

    if (direction === 'left' || direction === 'top') {
      const tab = next.tabs.find((candidate) => candidate.activePaneId === newPaneId);
      if (tab) {
        const drop: CoreActiveDrop = {
          kind: direction === 'left' ? 'pane-left' : 'pane-top',
          targetPaneId: paneId,
          previewRect: { x: 0, y: 0, width: 0, height: 0 },
          label: '',
        };
        const root = applyDrop(tab.root, newPaneId, drop);
        if (root !== tab.root) {
          const tabs = next.tabs.map((candidate) =>
            candidate.id === tab.id ? { ...candidate, root, activePaneId: newPaneId } : candidate,
          );
          next = { ...next, tabs };
        }
      }
    }

    const metaPatch: PaneMetaPatch = inheritsUrl
      ? { title: source.title, faviconUrl: source.faviconUrl ?? null }
      : { title: paneTitleForUrl(initialUrl) };
    next = WorkspaceEngine.updatePaneMeta(next, newPaneId, metaPatch);
    this.apply(next);
    return newPaneId;
  }

  duplicatePane(paneId?: string): string | null {
    const beforePanes = new Set(Object.keys(this.state.panes));
    const next = WorkspaceEngine.duplicatePane(this.state, paneId);
    if (!this.apply(next)) return null;
    return Object.keys(next.panes).find((id) => !beforePanes.has(id)) ?? null;
  }

  closePane(paneId: string): void {
    this.apply(WorkspaceEngine.closePane(this.state, paneId));
  }

  resizeGutter(splitPath: string, deltaPx: number): void {
    this.apply(WorkspaceEngine.resizeGutter(this.state, splitPath, deltaPx, this.windowSize));
  }

  requestUrlBarFocus(paneId: string): void {
    if (!this.state.panes[paneId]) return;
    let next = WorkspaceEngine.focusPane(this.state, paneId);
    next = WorkspaceEngine.requestUrlFocus(next);
    this.apply(next);
  }

  toggleZoomPane(paneId?: string): void {
    this.apply(WorkspaceEngine.toggleZoomPane(this.state, paneId));
  }

  equalizeSplits(tabId?: string): void {
    this.apply(WorkspaceEngine.equalizeSplits(this.state, tabId));
  }

  rotateSplit(paneId?: string): void {
    this.apply(WorkspaceEngine.rotateSplit(this.state, paneId));
  }

  swapPane(direction: SwapDirection, paneId?: string): void {
    this.apply(WorkspaceEngine.swapPaneDirection(this.state, direction, paneId, this.windowSize));
  }

  sleepPane(paneId: string): void {
    this.apply(WorkspaceEngine.setPaneSleeping(this.state, paneId, true));
  }

  wakePane(paneId: string): void {
    this.apply(WorkspaceEngine.setPaneSleeping(this.state, paneId, false));
  }

  setSearchSettings(settings: WorkspaceSearchSettings): void {
    if (settings.searchEngine !== undefined) {
      this.searchSettings.searchEngine = settings.searchEngine;
    }
    if (settings.customSearchUrl !== undefined) {
      this.searchSettings.customSearchUrl = settings.customSearchUrl.trim();
    }
    if (settings.newPaneUrl !== undefined) {
      this.searchSettings.newPaneUrl = settings.newPaneUrl.trim();
    }
    if (settings.blankLinkTarget === 'split' || settings.blankLinkTarget === 'tab') {
      this.searchSettings.blankLinkTarget = settings.blankLinkTarget;
    }
  }

  getSearchSettings(): ResolvedWorkspaceSearchSettings {
    return { ...this.searchSettings };
  }

  updatePaneMetadata(paneId: string, patch: PaneMetadataPatch): void {
    if (!this.state.panes[paneId]) return;
    const corePatch: PaneMetaPatch = {};
    if (patch.url !== undefined) corePatch.url = patch.url;
    if (patch.title !== undefined) corePatch.title = patch.title;
    if (patch.faviconUrl !== undefined) corePatch.faviconUrl = patch.faviconUrl;
    if (patch.isLoading !== undefined) corePatch.isLoading = patch.isLoading;
    if (patch.canGoBack !== undefined) corePatch.canGoBack = patch.canGoBack;
    if (patch.canGoForward !== undefined) corePatch.canGoForward = patch.canGoForward;
    if (patch.isAudible !== undefined) corePatch.isAudible = patch.isAudible;
    if (patch.isMuted !== undefined) corePatch.isMuted = patch.isMuted;
    this.apply(WorkspaceEngine.updatePaneMeta(this.state, paneId, corePatch));
  }

  // ----------------------------------------------------------- floating panes

  floatPane(paneId: string, rect?: Rect): void {
    this.apply(WorkspaceEngine.floatPane(this.state, paneId, rect, this.windowSize));
  }

  dockFloatingPane(paneId: string, targetPaneId?: string, direction?: DockDirection): void {
    this.apply(WorkspaceEngine.dockFloatingPane(this.state, paneId, targetPaneId, direction));
  }

  moveFloatingPane(paneId: string, x: number, y: number): void {
    this.apply(WorkspaceEngine.moveFloatingPane(this.state, paneId, x, y, this.windowSize));
  }

  resizeFloatingPane(paneId: string, rect: Rect): void {
    this.apply(WorkspaceEngine.resizeFloatingPane(this.state, paneId, rect, this.windowSize));
  }

  focusFloatingPane(paneId: string): void {
    this.apply(WorkspaceEngine.focusFloatingPane(this.state, paneId));
  }

  setFloatingPaneAlwaysOnTop(paneId: string, alwaysOnTop: boolean): void {
    this.apply(WorkspaceEngine.setFloatingPaneAlwaysOnTop(this.state, paneId, alwaysOnTop));
  }

  createFloatingPane(url?: string, rect?: Rect, title?: string): string | null {
    const normalizedUrl = url?.trim()
      ? this.normalizeAddress(url)
      : (this.resolveConfiguredNewPaneUrl() ?? 'about:blank');
    const beforePanes = new Set(Object.keys(this.state.panes));
    const next = WorkspaceEngine.createFloatingPaneWithUrl(this.state, normalizedUrl, {
      title: title?.trim() || paneTitleForUrl(normalizedUrl),
      rect,
      windowSize: this.windowSize,
    });
    if (next === this.state) return null;
    const newPaneId = Object.keys(next.panes).find((id) => !beforePanes.has(id)) ?? null;
    if (!newPaneId) return null;
    this.apply(next);
    return newPaneId;
  }

  setCommandBarOpen(open: boolean): void {
    this.apply(WorkspaceEngine.setCommandBarOpen(this.state, open));
  }

  // -------------------------------------------------------------- drag & drop

  getDragState(): DragOverlaySnapshot | null {
    return this.dragSnapshot;
  }

  private buildDragSnapshot(): DragOverlaySnapshot | null {
    const session = this.dragSession;
    if (!session) return null;
    if (session.kind === 'external-pane') {
      const snap = toContractDragSnapshot(
        WorkspaceEngine.computeLinkDragOverlaySnapshot(this.state, this.windowSize, this.windowFocused, {
          url: session.url || 'https://example.com',
          title: session.title,
          sourcePaneId: null,
          isExternal: true,
          pointer: { x: session.pointerX, y: session.pointerY },
          altPressed: session.altPressed,
        }),
      );
      if (!snap) return null;
      return {
        ...snap,
        dragKind: 'pane',
        draggedPaneId: session.paneId,
        draggedTitle: session.title,
        ...(session.faviconUrl ? { draggedFaviconUrl: session.faviconUrl } : {}),
      };
    }
    if (session.kind === 'link') {
      return toContractDragSnapshot(
        WorkspaceEngine.computeLinkDragOverlaySnapshot(this.state, this.windowSize, this.windowFocused, {
          url: session.url,
          title: session.title,
          sourcePaneId: session.sourcePaneId,
          isExternal: session.isExternal,
          pointer: { x: session.pointerX, y: session.pointerY },
          altPressed: session.altPressed,
        }),
      );
    }
    return toContractDragSnapshot(
      WorkspaceEngine.computeDragOverlaySnapshot(this.state, this.windowSize, this.windowFocused, {
        draggedPaneId: session.draggedPaneId,
        pointer: { x: session.pointerX, y: session.pointerY },
        shiftPressed: session.shiftPressed,
        altPressed: session.altPressed,
      }),
    );
  }

  beginPaneDrag(
    paneId: string,
    pointerX: number | Point,
    pointerY?: number,
  ): DragOverlaySnapshot | null {
    if (!this.state.panes[paneId]) return null;
    const point: Point =
      typeof pointerX === 'number' ? { x: pointerX, y: pointerY ?? 0 } : pointerX;
    const focusedState = WorkspaceEngine.focusPane(this.state, paneId);
    if (focusedState !== this.state) {
      this.state = focusedState;
      this.emit();
    }
    this.dragSession = {
      kind: 'pane',
      draggedPaneId: paneId,
      pointerX: point.x,
      pointerY: point.y,
      shiftPressed: false,
      altPressed: false,
    };
    this.dragSnapshot = this.buildDragSnapshot();
    this.emitDrag();
    return this.dragSnapshot;
  }

  updatePaneDrag(
    pointerX: number | Point,
    pointerY?: number | boolean,
    shiftPressed?: boolean,
    altPressed?: boolean,
  ): DragOverlaySnapshot | null {
    if (!this.dragSession || this.dragSession.kind !== 'pane') return null;
    const point: Point =
      typeof pointerX === 'number'
        ? { x: pointerX, y: typeof pointerY === 'number' ? pointerY : 0 }
        : pointerX;
    const shift =
      typeof pointerX === 'number'
        ? shiftPressed === true
        : typeof pointerY === 'boolean'
          ? pointerY
          : false;
    const alt =
      typeof pointerX === 'number'
        ? altPressed === true
        : shiftPressed === true;
    this.dragSession.pointerX = point.x;
    this.dragSession.pointerY = point.y;
    this.dragSession.shiftPressed = shift;
    this.dragSession.altPressed = alt;
    this.dragSnapshot = this.buildDragSnapshot();
    this.emitDrag();
    return this.dragSnapshot;
  }

  endPaneDrag(commit: boolean): boolean {
    if (!this.dragSession && !this.dragSnapshot) return false;
    const session = this.dragSession;
    if (session?.kind === 'link') {
      return this.endLinkDrag(commit);
    }
    const drop = this.dragSnapshot?.activeDrop ?? null;
    this.dragSession = null;
    this.dragSnapshot = null;
    let changed = false;
    if (commit && session && session.kind === 'pane' && drop) {
      changed = this.commitDrop(session.draggedPaneId, drop as CoreActiveDrop);
    }
    if (changed) this.emit();
    this.emitDrag();
    return changed;
  }

  cancelPaneDrag(): void {
    this.endPaneDrag(false);
  }

  beginLinkDrag(
    input: LinkDragStartPayload & { sourcePaneId?: string | null },
  ): DragOverlaySnapshot | null {
    const hasRawUrl =
      Boolean(input.url && input.url.trim()) ||
      Boolean(input.uriList && input.uriList.trim()) ||
      Boolean(input.plainText && input.plainText.trim());
    const parsedUrl = hasRawUrl
      ? parseDroppedLinkUrl({
          url: input.url,
          uriList: input.uriList,
          plainText: input.plainText,
        })
      : null;
    // Reject any explicitly provided unsafe/malformed URL immediately.
    if (hasRawUrl && !parsedUrl) return null;
    const isExternal = input.isExternal === true;
    if (!parsedUrl && !isExternal) return null;

    this.dragSession = {
      kind: 'link',
      url: parsedUrl ?? '',
      title: input.title?.trim() || undefined,
      sourcePaneId: input.sourcePaneId ?? null,
      isExternal,
      pointerX: Number.isFinite(input.pointerX) ? input.pointerX : 0,
      pointerY: Number.isFinite(input.pointerY) ? input.pointerY : 0,
      altPressed: input.altPressed === true,
    };
    this.dragSnapshot = this.buildDragSnapshot();
    if (!this.dragSnapshot) {
      this.dragSession = null;
      return null;
    }
    this.emitDrag();
    return this.dragSnapshot;
  }

  updateLinkDrag(
    pointerX: number,
    pointerY: number,
    altPressed?: boolean,
  ): DragOverlaySnapshot | null {
    if (!this.dragSession || this.dragSession.kind !== 'link') return null;
    this.dragSession.pointerX = Number.isFinite(pointerX) ? pointerX : this.dragSession.pointerX;
    this.dragSession.pointerY = Number.isFinite(pointerY) ? pointerY : this.dragSession.pointerY;
    if (altPressed !== undefined) {
      this.dragSession.altPressed = altPressed === true;
    }
    this.dragSnapshot = this.buildDragSnapshot();
    this.emitDrag();
    return this.dragSnapshot;
  }

  endLinkDrag(commit: boolean, payload?: LinkDropPayload): boolean {
    if (!this.dragSession && !this.dragSnapshot) return false;
    const session = this.dragSession;
    if (session && session.kind === 'link' && payload) {
      const hasPointerX = typeof payload.pointerX === 'number' && Number.isFinite(payload.pointerX);
      const hasPointerY = typeof payload.pointerY === 'number' && Number.isFinite(payload.pointerY);
      if (hasPointerX && hasPointerY) {
        const syntheticOrigin =
          payload.pointerX === 0 &&
          payload.pointerY === 0 &&
          (session.pointerX > 10 || session.pointerY > 10);
        if (!syntheticOrigin) {
          session.pointerX = payload.pointerX!;
          session.pointerY = payload.pointerY!;
        }
      } else {
        if (hasPointerX) session.pointerX = payload.pointerX!;
        if (hasPointerY) session.pointerY = payload.pointerY!;
      }
      if (typeof payload.altPressed === 'boolean') {
        session.altPressed = payload.altPressed;
      }
      this.dragSnapshot = this.buildDragSnapshot();
    }
    const drop = this.dragSnapshot?.activeDrop ?? null;
    this.dragSession = null;
    this.dragSnapshot = null;

    let changed = false;
    if (commit && session && session.kind === 'link' && drop) {
      const trimmedUrl = payload?.url?.trim() ?? '';
      const trimmedUriList = payload?.uriList?.trim() ?? '';
      const trimmedPlainText = payload?.plainText?.trim() ?? '';
      const hasDropPayloadUrl = Boolean(trimmedUrl || trimmedUriList || trimmedPlainText);
      const payloadUrl = hasDropPayloadUrl
        ? parseDroppedLinkUrl({
            url: payload?.url,
            uriList: payload?.uriList,
            plainText: payload?.plainText,
          })
        : null;
      // Reject explicit invalid URL/uri-list or scheme-prefixed unsafe text (e.g.
      // `javascript:`, `file:`, `data:`), while allowing in-app link drags whose
      // `text/plain` carries plain anchor label text to fall back to `session.url`.
      const hasExplicitRejectedUrl =
        Boolean(trimmedUrl || trimmedUriList) ||
        /^[a-z][a-z0-9+.-]*:/i.test(trimmedPlainText);
      const finalUrl =
        payloadUrl ?? (hasExplicitRejectedUrl ? null : sanitizeHttpUrl(session.url));
      if (finalUrl) {
        const next = WorkspaceEngine.applyWorkspaceLinkDrop(
          this.state,
          finalUrl,
          drop as CoreActiveDrop,
          {
            title: payload?.title?.trim() || session.title,
            windowSize: this.windowSize,
          },
        );
        if (next !== this.state) {
          this.state = next;
          this.onStatePersist?.(this.state);
          changed = true;
        }
      }
    }
    if (changed) this.emit();
    this.emitDrag();
    return changed;
  }

  cancelLinkDrag(): void {
    this.endLinkDrag(false);
  }

  // --------------------------------------------------- cross-window transfers

  exportTabTransfer(tabId: string): TransferredTabPayload | null {
    const tab = this.state.tabs.find((candidate) => candidate.id === tabId);
    if (!tab) return null;
    const paneIds = this.getPaneIdsForTab(tabId);
    const panes: Record<string, TransferredPanePayload> = {};
    const floatingEntries = this.state.floatingPanes.filter((fp) => fp.tabId === tabId);
    const floatingIds = new Set(floatingEntries.map((fp) => fp.paneId));

    for (const pid of paneIds) {
      const pane = this.state.panes[pid];
      if (!pane) continue;
      panes[pid] = {
        id: pane.id,
        url: pane.url,
        title: pane.title,
        ...(pane.faviconUrl ? { faviconUrl: pane.faviconUrl } : {}),
        ...(pane.isMuted ? { isMuted: true } : {}),
        ...(floatingIds.has(pid) ? { wasFloating: true } : {}),
      };
    }

    if (Object.keys(panes).length === 0) return null;

    return {
      title: tab.title,
      ...(tab.customTitle ? { customTitle: tab.customTitle } : {}),
      ...(tab.faviconUrl ? { faviconUrl: tab.faviconUrl } : {}),
      root: cloneSplitTree(tab.root),
      activePaneId: tab.activePaneId,
      ...(tab.paneFocusOrder && tab.paneFocusOrder.length > 0
        ? { paneFocusOrder: [...tab.paneFocusOrder] }
        : {}),
      panes,
      floatingPanes: floatingEntries.map((fp) => ({
        paneId: fp.paneId,
        rect: { ...fp.rect },
        zIndex: fp.zIndex,
        alwaysOnTop: Boolean(fp.alwaysOnTop),
      })),
    };
  }

  importTabTransfer(
    payload: TransferredTabPayload,
    options: { beforeTabId?: string } = {},
  ): string | null {
    const entries = Object.entries(payload.panes);
    if (entries.length === 0) return null;

    let nextPaneSeq = this.state.nextPaneSeq;
    const idMap = new Map<string, string>();
    const nextPanes: Record<string, PaneState> = { ...this.state.panes };
    for (const [oldId, pane] of entries) {
      let newId = `pane-${nextPaneSeq++}`;
      while (nextPanes[newId]) {
        newId = `pane-${nextPaneSeq++}`;
      }
      idMap.set(oldId, newId);
      nextPanes[newId] = {
        id: newId,
        url: pane.url,
        title: pane.title || paneTitleForUrl(pane.url),
        ...(pane.faviconUrl ? { faviconUrl: pane.faviconUrl } : {}),
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        isAudible: false,
        isMuted: Boolean(pane.isMuted),
      };
    }

    let nextTabSeq = this.state.nextTabSeq;
    const existingTabIds = new Set(this.state.tabs.map((t) => t.id));
    let newTabId = `tab-${nextTabSeq++}`;
    while (existingTabIds.has(newTabId)) {
      newTabId = `tab-${nextTabSeq++}`;
    }

    const mappedRoot = remapSplitTree(payload.root, idMap);
    const mappedActivePaneId =
      idMap.get(payload.activePaneId) ?? [...idMap.values()][0]!;
    let maxZ = this.state.floatingPanes.reduce((acc, fp) => Math.max(acc, fp.zIndex), 0);
    const importedFloating: FloatingPaneState[] = payload.floatingPanes
      .map((fp) => {
        const mappedPaneId = idMap.get(fp.paneId);
        if (!mappedPaneId) return null;
        maxZ += 1;
        return {
          paneId: mappedPaneId,
          tabId: newTabId,
          rect: { ...fp.rect },
          zIndex: maxZ,
          alwaysOnTop: Boolean(fp.alwaysOnTop),
        };
      })
      .filter((entry): entry is FloatingPaneState => entry !== null);

    const nextFloatingPanes = [...this.state.floatingPanes, ...importedFloating];
    const validImportedIds = new Set<string>([
      ...collectLeafIds(mappedRoot),
      ...importedFloating.map((fp) => fp.paneId),
    ]);
    const mappedFocusOrder = prunePaneFocusOrder(
      payload.paneFocusOrder
        ?.map((oldId) => idMap.get(oldId))
        .filter((id): id is string => Boolean(id)),
      validImportedIds,
    );
    const customTitle = payload.customTitle?.trim() || undefined;
    const newTabBase = {
      id: newTabId,
      title: customTitle || payload.title || nextPanes[mappedActivePaneId]?.title || 'New Tab',
      ...(customTitle ? { customTitle } : {}),
      ...(payload.faviconUrl ? { faviconUrl: payload.faviconUrl } : {}),
      root: mappedRoot,
      activePaneId: mappedActivePaneId,
      paneFocusOrder: recordPaneFocus(mappedFocusOrder, mappedActivePaneId),
    } as WorkspaceState['tabs'][number];
    // Runtime compatibility until @tilde/tiling-core removes TabState.group.
    (newTabBase as unknown as Record<string, unknown>).group = '';
    const newTab = {
      ...newTabBase,
      title: deriveTabTitle(newTabBase, nextPanes, nextFloatingPanes),
    };

    const tabs = [...this.state.tabs];
    if (options.beforeTabId) {
      const idx = tabs.findIndex((t) => t.id === options.beforeTabId);
      if (idx !== -1) {
        tabs.splice(idx, 0, newTab);
      } else {
        tabs.push(newTab);
      }
    } else {
      tabs.push(newTab);
    }

    const nextState: WorkspaceState = {
      ...this.state,
      tabs,
      panes: nextPanes,
      floatingPanes: nextFloatingPanes,
      activeTabId: newTabId,
      activePaneId: mappedActivePaneId,
      nextTabSeq,
      nextPaneSeq,
    };

    this.apply(nextState);
    return newTabId;
  }

  removeTabForTransfer(tabId: string): { removed: boolean; emptyWindow: boolean } {
    const exists = this.state.tabs.some((tab) => tab.id === tabId);
    if (!exists) return { removed: false, emptyWindow: false };
    if (this.state.tabs.length <= 1) {
      return { removed: true, emptyWindow: true };
    }
    this.apply(WorkspaceEngine.closeTab(this.state, tabId, { force: true }));
    return { removed: true, emptyWindow: false };
  }

  exportPaneTransfer(paneId: string): TransferredPanePayload | null {
    const pane = this.state.panes[paneId];
    if (!pane) return null;
    const wasFloating = this.state.floatingPanes.some((fp) => fp.paneId === paneId);
    return {
      id: pane.id,
      url: pane.url,
      title: pane.title,
      ...(pane.faviconUrl ? { faviconUrl: pane.faviconUrl } : {}),
      ...(pane.isMuted ? { isMuted: true } : {}),
      ...(wasFloating ? { wasFloating: true } : {}),
    };
  }

  removePaneForTransfer(paneId: string): { removed: boolean; emptyWindow: boolean } {
    if (!this.state.panes[paneId]) return { removed: false, emptyWindow: false };
    const totalPanes = Object.keys(this.state.panes).length;
    if (totalPanes <= 1 && this.state.tabs.length <= 1) {
      return { removed: true, emptyWindow: true };
    }
    this.apply(WorkspaceEngine.closePane(this.state, paneId));
    return { removed: true, emptyWindow: false };
  }

  previewExternalPaneDrop(input: {
    paneId: string;
    title: string;
    url: string;
    faviconUrl?: string;
    pointerX: number;
    pointerY: number;
    altPressed?: boolean;
  }): DragOverlaySnapshot | null {
    this.dragSession = {
      kind: 'external-pane',
      paneId: input.paneId,
      url: input.url || 'about:blank',
      title: input.title || paneTitleForUrl(input.url),
      ...(input.faviconUrl ? { faviconUrl: input.faviconUrl } : {}),
      pointerX: Number.isFinite(input.pointerX) ? input.pointerX : 0,
      pointerY: Number.isFinite(input.pointerY) ? input.pointerY : 0,
      altPressed: input.altPressed === true,
    };
    this.dragSnapshot = this.buildDragSnapshot();
    this.emitDrag();
    return this.dragSnapshot;
  }

  clearExternalPaneDrop(): void {
    if (!this.dragSession || this.dragSession.kind !== 'external-pane') return;
    this.dragSession = null;
    this.dragSnapshot = null;
    this.emitDrag();
  }

  commitExternalPaneDrop(
    payload: TransferredPanePayload,
    pointerX: number,
    pointerY: number,
    altPressed = false,
  ): string | null {
    const preview = this.previewExternalPaneDrop({
      paneId: payload.id,
      title: payload.title,
      url: payload.url,
      faviconUrl: payload.faviconUrl,
      pointerX,
      pointerY,
      altPressed,
    });
    const drop = preview?.activeDrop ?? null;
    this.dragSession = null;
    this.dragSnapshot = null;
    this.emitDrag();

    const normalizedUrl = payload.url?.trim()
      ? this.normalizeAddress(payload.url)
      : (this.resolveConfiguredNewPaneUrl() ?? 'about:blank');
    const beforePanes = new Set(Object.keys(this.state.panes));

    let next: WorkspaceState = this.state;
    if (drop && drop.kind === 'float-detach') {
      next = WorkspaceEngine.createFloatingPaneWithUrl(this.state, normalizedUrl, {
        title: payload.title || paneTitleForUrl(normalizedUrl),
        windowSize: this.windowSize,
      });
    } else if (drop && drop.kind === 'tab-bar') {
      next = WorkspaceEngine.createTab(this.state, {
        url: normalizedUrl,
        title: payload.title || paneTitleForUrl(normalizedUrl),
      });
    } else if (drop) {
      const effectiveDrop: CoreActiveDrop =
        drop.kind === 'pane-navigate'
          ? { ...drop, kind: 'pane-right' }
          : (drop as CoreActiveDrop);
      next = WorkspaceEngine.applyWorkspaceLinkDrop(this.state, normalizedUrl, effectiveDrop, {
        title: payload.title || paneTitleForUrl(normalizedUrl),
        windowSize: this.windowSize,
      });
    } else {
      next = WorkspaceEngine.createTab(this.state, {
        url: normalizedUrl,
        title: payload.title || paneTitleForUrl(normalizedUrl),
      });
    }

    if (next === this.state) return null;
    const newPaneId = Object.keys(next.panes).find((id) => !beforePanes.has(id)) ?? next.activePaneId;
    if (newPaneId) {
      next = WorkspaceEngine.updatePaneMeta(next, newPaneId, {
        title: payload.title || paneTitleForUrl(normalizedUrl),
        ...(payload.faviconUrl ? { faviconUrl: payload.faviconUrl } : {}),
        ...(payload.isMuted ? { isMuted: true } : {}),
      });
    }
    this.apply(next);
    return newPaneId ?? null;
  }

  private commitDrop(draggedPaneId: string, drop: CoreActiveDrop): boolean {
    const next = WorkspaceEngine.applyWorkspaceDrop(
      this.state,
      draggedPaneId,
      drop,
      this.windowSize,
    );
    if (next === this.state) return false;
    this.state = next;
    this.onStatePersist?.(this.state);
    return true;
  }
}

export function createTilingCoreWorkspaceController(
  options: WorkspaceControllerOptions = {},
): WorkspaceController {
  return new TilingCoreWorkspaceController(options);
}
