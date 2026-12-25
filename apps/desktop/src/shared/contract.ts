/**
 * Shared IPC contract for the Tilde desktop shell.
 *
 * This file is the single source of truth for the snapshot shapes, bridge
 * interfaces (`window.tilde` / `window.tildeOverlay`) and IPC channel names
 * shared between the Electron main process, the sandboxed preload scripts and
 * the renderer UI. The tiling core adapter plugs in behind the same snapshots.
 */

export type TabBarMode = 'hidden' | 'top' | 'side';

/**
 * `horizontal` arranges panes side-by-side (left | right).
 * `vertical` stacks panes (top / bottom).
 */
export type SplitDirection = 'horizontal' | 'vertical';

export type DockDirection = 'left' | 'right' | 'top' | 'bottom';

export type DropZoneKind =
  | 'pane-left'
  | 'pane-right'
  | 'pane-top'
  | 'pane-bottom'
  | 'pane-swap'
  | 'edge-left'
  | 'edge-right'
  | 'edge-top'
  | 'edge-bottom';

export interface Point {
  x: number;
  y: number;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PaneSnapshot {
  id: string;
  url: string;
  title: string;
  faviconUrl?: string;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  isAudible: boolean;
  isMuted: boolean;
  isActive: boolean;
  rect: Rect;
  headerRect: Rect;
  contentRect: Rect;
  /** True when the pane header sits under the macOS traffic lights (top-left pane with the tab bar hidden). */
  reservesTrafficLights: boolean;
}

export interface GutterSnapshot {
  /** Stable identifier of the split node owning this gutter (unique within the active tab layout). */
  splitPath: string;
  direction: SplitDirection;
  /** Visual gutter slot between the two child areas. */
  rect: Rect;
  /** Enlarged pointer hit target around `rect` for comfortable resizing. */
  hitRect: Rect;
  ratio: number;
}

export interface TabSummary {
  id: string;
  title: string;
  group: string;
  faviconUrl?: string;
  paneCount: number;
  isActive: boolean;
  isAudible: boolean;
}

export interface WorkspaceSnapshot {
  tabBarMode: TabBarMode;
  sidebarWidth: number;
  windowFocused: boolean;
  windowSize: { width: number; height: number };
  workspaceRect: Rect;
  topBarRect: Rect;
  sidebarRect: Rect;
  activeTabId: string;
  tabs: TabSummary[];
  /** Panes of the active tab, in layout order. */
  panes: PaneSnapshot[];
  gutters: GutterSnapshot[];
  activePaneId: string;
  /** Monotonic request id that asks the UI to focus the inline URL bar for the active pane. */
  urlFocusRequestId?: string;
}

export interface DockTargetOption {
  kind: DropZoneKind;
  targetPaneId?: string;
  rect: Rect;
  active: boolean;
}

export interface DragActiveDrop {
  kind: DropZoneKind;
  targetPaneId?: string;
  previewRect: Rect;
  remainderRect?: Rect;
  label: string;
}

export interface DragOverlaySnapshot {
  active: boolean;
  draggedPaneId: string;
  draggedTitle: string;
  draggedFaviconUrl?: string;
  sourceRect: Rect;
  sourceReflowLabel: string;
  pointer: Point;
  hoveredPaneId: string | null;
  targets: DockTargetOption[];
  activeDrop: DragActiveDrop | null;
  shiftPressed: boolean;
}

/**
 * Bridge exposed as `window.tilde` in the chrome (shell) renderer.
 * Every mutating call resolves with the fresh `WorkspaceSnapshot`.
 */
export interface TildeShellBridge {
  getState(): Promise<WorkspaceSnapshot>;
  onStateChange(listener: (state: WorkspaceSnapshot) => void): () => void;
  createTab(url?: string): Promise<WorkspaceSnapshot>;
  selectTab(tabId: string): Promise<WorkspaceSnapshot>;
  closeTab(tabId?: string): Promise<WorkspaceSnapshot>;
  toggleTabBar(): Promise<WorkspaceSnapshot>;
  toggleTabBarOrientation(): Promise<WorkspaceSnapshot>;
  setTabBarMode(mode: TabBarMode): Promise<WorkspaceSnapshot>;
  resizeSidebar(width: number): Promise<WorkspaceSnapshot>;
  focusPane(paneId: string): Promise<WorkspaceSnapshot>;
  navigatePane(paneId: string, input: string): Promise<WorkspaceSnapshot>;
  reloadPane(paneId: string): Promise<WorkspaceSnapshot>;
  goBack(paneId: string): Promise<WorkspaceSnapshot>;
  goForward(paneId: string): Promise<WorkspaceSnapshot>;
  splitPane(paneId: string, direction: SplitDirection, url?: string): Promise<WorkspaceSnapshot>;
  closePane(paneId: string): Promise<WorkspaceSnapshot>;
  resizeGutter(splitPath: string, ratio: number): Promise<WorkspaceSnapshot>;
  startPaneDrag(paneId: string, pointer: Point): Promise<void>;
  updatePaneDrag(pointer: Point, shiftPressed?: boolean): Promise<void>;
  endPaneDrag(cancelled?: boolean): Promise<void>;
}

/** Bridge exposed as `window.tildeOverlay` in the transparent drag-overlay renderer. */
export interface TildeOverlayBridge {
  getDragState(): Promise<DragOverlaySnapshot | null>;
  onDragStateChange(listener: (state: DragOverlaySnapshot | null) => void): () => void;
}

export const IPC_CHANNELS = {
  shell: {
    getState: 'tilde:get-state',
    stateChanged: 'tilde:state-changed',
    createTab: 'tilde:create-tab',
    selectTab: 'tilde:select-tab',
    closeTab: 'tilde:close-tab',
    toggleTabBar: 'tilde:toggle-tab-bar',
    toggleTabBarOrientation: 'tilde:toggle-tab-bar-orientation',
    setTabBarMode: 'tilde:set-tab-bar-mode',
    resizeSidebar: 'tilde:resize-sidebar',
    focusPane: 'tilde:focus-pane',
    navigatePane: 'tilde:navigate-pane',
    reloadPane: 'tilde:reload-pane',
    goBack: 'tilde:go-back',
    goForward: 'tilde:go-forward',
    splitPane: 'tilde:split-pane',
    closePane: 'tilde:close-pane',
    resizeGutter: 'tilde:resize-gutter',
    startPaneDrag: 'tilde:start-pane-drag',
    updatePaneDrag: 'tilde:update-pane-drag',
    endPaneDrag: 'tilde:end-pane-drag',
  },
  overlay: {
    getDragState: 'tilde:overlay-get-state',
    dragStateChanged: 'tilde:overlay-state',
  },
} as const;
