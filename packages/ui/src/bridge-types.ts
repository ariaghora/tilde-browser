/**
 * Shared IPC contract between the Tilde main/preload process and the two
 * renderer documents: the main workspace shell (`index.html`) and the
 * transparent drag-and-docking overlay (`overlay.html`).
 */

export type TabBarMode = 'hidden' | 'top' | 'side';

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
  reservesTrafficLights: boolean;
  /** Background colour of the loaded page, sent while titlebars are pinned. */
  pageBackground?: string;
}

export interface GutterSnapshot {
  splitPath: string;
  direction: SplitDirection;
  rect: Rect;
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
  windowSize: {
    width: number;
    height: number;
  };
  workspaceRect: Rect;
  topBarRect: Rect;
  sidebarRect: Rect;
  activeTabId: string;
  tabs: TabSummary[];
  panes: PaneSnapshot[];
  gutters: GutterSnapshot[];
  activePaneId: string;
  /**
   * Opaque token bumped by the main process whenever the user asks to edit the
   * active pane's URL (for example ⌘L). Each distinct value opens the inline
   * URL field on the active pane once.
   */
  urlFocusRequestId?: string | number;
  /** True when pane titlebars hide and float over the page, which fills the pane. */
  paneHeaderAutoHide: boolean;
  /** Electron only: the floating titlebar view currently above the page views. */
  floatingHeader?: FloatingHeaderSnapshot | null;
  /** True while a pane drag session is active in the window. */
  dragActive?: boolean;
}

export interface FloatingHeaderSnapshot {
  paneId: string;
  /** Bounds of the titlebar view in window coordinates. */
  rect: Rect;
  /** False while the titlebar fades out before its view is detached or is hidden during a drag. */
  visible: boolean;
  /** True while a pane drag is active and this view stays mounted only to preserve pointer capture. */
  dragging?: boolean;
}

export interface DockTargetOption {
  kind: DropZoneKind;
  targetPaneId?: string;
  rect: Rect;
  active: boolean;
}

export interface DragOverlaySnapshot {
  active: boolean;
  draggedPaneId: string;
  draggedTitle: string;
  draggedFaviconUrl?: string;
  sourceRect: Rect;
  sourceReflowLabel: string;
  pointer: {
    x: number;
    y: number;
  };
  hoveredPaneId: string | null;
  targets: DockTargetOption[];
  activeDrop: {
    kind: DropZoneKind;
    targetPaneId?: string;
    previewRect: Rect;
    remainderRect?: Rect;
    label: string;
  } | null;
  shiftPressed: boolean;
}

export interface TildeShellBridge {
  getState(): Promise<WorkspaceSnapshot>;
  onStateChange(listener: (state: WorkspaceSnapshot) => void): () => void;
  createTab(options?: { url?: string; group?: string }): Promise<void>;
  selectTab(tabId: string): Promise<void>;
  closeTab(tabId: string): Promise<void>;
  toggleTabBar(): Promise<void>;
  toggleTabBarOrientation(): Promise<void>;
  setTabBarMode(mode: TabBarMode): Promise<void>;
  resizeSidebar(width: number): Promise<void>;
  focusPane(paneId: string): Promise<void>;
  navigatePane(paneId: string, input: string): Promise<void>;
  reloadPane(paneId: string): Promise<void>;
  goBack(paneId: string): Promise<void>;
  goForward(paneId: string): Promise<void>;
  splitPane(paneId: string, direction: DockDirection, url?: string): Promise<void>;
  closePane(paneId: string): Promise<void>;
  resizeGutter(splitPath: string, deltaPx: number): Promise<void>;
  startPaneDrag(paneId: string, pointerX: number, pointerY: number): Promise<void>;
  updatePaneDrag(pointerX: number, pointerY: number, shiftPressed: boolean): Promise<void>;
  endPaneDrag(commit: boolean): Promise<void>;
  togglePaneHeaderAutoHide(): Promise<void>;
  setPaneHeaderAutoHide(enabled: boolean): Promise<void>;
  /** Keeps the floating titlebar open while `hold` is true (URL field being edited). */
  holdPaneHeader(hold: boolean): Promise<void>;
}

export interface TildeOverlayBridge {
  getDragState(): Promise<DragOverlaySnapshot | null>;
  onDragStateChange(listener: (state: DragOverlaySnapshot | null) => void): () => void;
  updatePaneDrag(pointerX: number, pointerY: number, shiftPressed: boolean): Promise<void>;
  endPaneDrag(commit: boolean): Promise<void>;
}

declare global {
  interface Window {
    /** Injected by the shell preload script on `index.html`. */
    tilde: TildeShellBridge;
    /** Injected by the overlay preload script on `overlay.html`. */
    tildeOverlay: TildeOverlayBridge;
  }
}
