/**
 * Workspace controller backed by `@tilde/tiling-core`'s WorkspaceEngine.
 */
import {
  WorkspaceEngine,
  applyDrop,
  type ActiveDrop as CoreActiveDrop,
  type DragOverlaySnapshot as CoreDragOverlaySnapshot,
  type PaneMetaPatch,
  type TabGroup,
  type WorkspaceSnapshot as CoreWorkspaceSnapshot,
  type WorkspaceState,
} from '@tilde/tiling-core';
import type {
  DockDirection,
  DragOverlaySnapshot,
  Point,
  Rect,
  SplitDirection,
  WorkspaceSnapshot,
} from '../shared/contract';
import type {
  PaneMetadataPatch,
  WorkspaceController,
  WorkspaceControllerOptions,
} from './engine-adapter';
import { hostnameOf, normalizeAddressInput } from './url';

interface DragSessionState {
  draggedPaneId: string;
  pointerX: number;
  pointerY: number;
  shiftPressed: boolean;
  altPressed: boolean;
}

function toContractSnapshot(snapshot: CoreWorkspaceSnapshot): WorkspaceSnapshot {
  return snapshot as WorkspaceSnapshot;
}

function toContractDragSnapshot(snapshot: CoreDragOverlaySnapshot | null): DragOverlaySnapshot | null {
  return snapshot as DragOverlaySnapshot | null;
}

function normalizeGroup(group: string | undefined, fallback: TabGroup): TabGroup {
  const trimmed = group?.trim();
  if (!trimmed) return fallback;
  return trimmed.toUpperCase() as TabGroup;
}

function paneTitleForUrl(url: string): string {
  if (!url || url === 'about:blank') return 'New Tab';
  return hostnameOf(url) || 'New Tab';
}

export class TilingCoreWorkspaceController implements WorkspaceController {
  readonly kind = '@tilde/tiling-core';

  private state: WorkspaceState;
  private windowSize = { width: 1440, height: 900 };
  private windowFocused = true;

  private dragSession: DragSessionState | null = null;
  private dragSnapshot: DragOverlaySnapshot | null = null;

  private readonly listeners = new Set<(snapshot: WorkspaceSnapshot) => void>();
  private readonly dragListeners = new Set<(state: DragOverlaySnapshot | null) => void>();

  constructor(options: WorkspaceControllerOptions = {}) {
    let state = WorkspaceEngine.createInitial();
    const initialUrl = options.initialUrl?.trim();
    if (initialUrl) {
      const normalized = normalizeAddressInput(initialUrl);
      state = WorkspaceEngine.updatePaneMeta(state, state.activePaneId, {
        url: normalized,
        title: paneTitleForUrl(normalized),
      });
    }
    this.state = state;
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

  // --------------------------------------------------------------- snapshots

  getSnapshot(): WorkspaceSnapshot {
    return toContractSnapshot(
      WorkspaceEngine.computeWorkspaceSnapshot(this.state, this.windowSize, this.windowFocused),
    );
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

  createTab(options: { url?: string; group?: string } = {}): string {
    const activeTab = this.state.tabs.find((tab) => tab.id === this.state.activeTabId);
    const group = normalizeGroup(options.group, activeTab?.group ?? 'WORK');
    const normalizedUrl = options.url?.trim() ? normalizeAddressInput(options.url) : undefined;
    const title = normalizedUrl ? paneTitleForUrl(normalizedUrl) : 'New Tab';
    const beforeIds = new Set(this.state.tabs.map((tab) => tab.id));
    const next = WorkspaceEngine.createTab(this.state, {
      ...(normalizedUrl ? { url: normalizedUrl } : {}),
      title,
      group,
    });
    this.apply(next);
    const created = next.tabs.find((tab) => !beforeIds.has(tab.id));
    return created ? created.id : next.activeTabId;
  }

  selectTab(tabId: string): void {
    this.apply(WorkspaceEngine.selectTab(this.state, tabId));
  }

  closeTab(tabId?: string): void {
    const id = tabId ?? this.state.activeTabId;
    this.apply(WorkspaceEngine.closeTab(this.state, id));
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

  navigatePane(paneId: string, input: string): void {
    if (!this.state.panes[paneId]) return;
    const normalized = normalizeAddressInput(input);
    const patch: PaneMetaPatch = { url: normalized };
    if (normalized === 'about:blank') patch.title = 'New Tab';
    this.apply(WorkspaceEngine.updatePaneMeta(this.state, paneId, patch));
  }

  splitPane(paneId: string, direction: DockDirection, url?: string): string | null {
    const source = this.state.panes[paneId];
    if (!source) return null;
    const coreDirection: SplitDirection =
      direction === 'top' || direction === 'bottom' ? 'vertical' : 'horizontal';
    const inheritsUrl = url === undefined;
    const initialUrl = inheritsUrl ? source.url : normalizeAddressInput(url);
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

  createFloatingPane(url?: string, rect?: Rect): string | null {
    const normalizedUrl = url?.trim() ? normalizeAddressInput(url) : 'about:blank';
    const anchorPaneId =
      this.state.activePaneId ||
      Object.keys(this.state.panes)[0] ||
      '';
    if (!anchorPaneId) return null;

    const beforePanes = new Set(Object.keys(this.state.panes));
    let next = WorkspaceEngine.splitPane(this.state, anchorPaneId, 'horizontal', normalizedUrl);
    if (next === this.state) return null;
    const newPaneId = Object.keys(next.panes).find((id) => !beforePanes.has(id)) ?? null;
    if (!newPaneId) return null;

    next = WorkspaceEngine.updatePaneMeta(next, newPaneId, {
      title: paneTitleForUrl(normalizedUrl),
    });
    next = WorkspaceEngine.floatPane(next, newPaneId, rect, this.windowSize);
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
    if (!this.dragSession) return null;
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
    const drop = this.dragSnapshot?.activeDrop ?? null;
    this.dragSession = null;
    this.dragSnapshot = null;
    let changed = false;
    if (commit && session && drop) {
      changed = this.commitDrop(session.draggedPaneId, drop as CoreActiveDrop);
    }
    if (changed) this.emit();
    this.emitDrag();
    return changed;
  }

  cancelPaneDrag(): void {
    this.endPaneDrag(false);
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
    return true;
  }
}

export function createTilingCoreWorkspaceController(
  options: WorkspaceControllerOptions = {},
): WorkspaceController {
  return new TilingCoreWorkspaceController(options);
}
