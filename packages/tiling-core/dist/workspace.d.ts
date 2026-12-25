/**
 * Pure/immutable workspace state model and snapshot builders.
 */
import type { DockDirection, DragOverlaySnapshot, PaneMetaPatch, Point, Size, SplitDirection, TabBarMode, TabGroup, WorkspaceSnapshot, WorkspaceState } from './types.js';
export interface CreateTabOptions {
    url?: string;
    title?: string;
    group?: TabGroup;
    /** Defaults to true. */
    activate?: boolean;
}
export interface DragInput {
    draggedPaneId: string;
    pointer: Point;
    shiftPressed?: boolean;
}
/** Initial Slice 1 workspace: an active 3-pane tiled tab plus tabs in all 3 groups. */
export declare function createInitialWorkspace(): WorkspaceState;
export declare function createTab(state: WorkspaceState, options?: CreateTabOptions): WorkspaceState;
export declare function selectTab(state: WorkspaceState, tabId: string): WorkspaceState;
export declare function closeTab(state: WorkspaceState, tabId: string): WorkspaceState;
export declare function setTabBarMode(state: WorkspaceState, mode: TabBarMode): WorkspaceState;
/** `⌘/`: hidden ↔ last visible mode (top or side). */
export declare function toggleTabBar(state: WorkspaceState): WorkspaceState;
/**
 * `⌥⌘/`: flips top ↔ side. While hidden, flips the remembered visible mode
 * without revealing the bar.
 */
export declare function toggleTabBarOrientation(state: WorkspaceState): WorkspaceState;
export declare function resizeSidebar(state: WorkspaceState, width: number): WorkspaceState;
export declare function splitPane(state: WorkspaceState, paneId: string, direction: SplitDirection, initialUrl?: string): WorkspaceState;
export declare function closePane(state: WorkspaceState, paneId: string): WorkspaceState;
export declare function focusPane(state: WorkspaceState, paneId: string): WorkspaceState;
/** Moves focus to the geometrically nearest pane in a direction. */
export declare function focusPaneInDirection(state: WorkspaceState, direction: DockDirection, windowSize?: Size): WorkspaceState;
export declare function updatePaneMeta(state: WorkspaceState, paneId: string, patch: PaneMetaPatch): WorkspaceState;
/**
 * Resizes the split gutter at `splitPath` by `deltaPx` (positive moves it
 * right/down), clamping the ratio so every pane keeps its minimum size.
 */
export declare function resizeGutter(state: WorkspaceState, splitPath: string, deltaPx: number, windowSize?: Size): WorkspaceState;
export declare function requestUrlFocus(state: WorkspaceState): WorkspaceState;
export declare function clearUrlFocusRequest(state: WorkspaceState): WorkspaceState;
/** Builds the render-ready snapshot of the active tab and window chrome. */
export declare function computeWorkspaceSnapshot(state: WorkspaceState, windowSize: Size, windowFocused: boolean): WorkspaceSnapshot;
/**
 * Builds the drag & docking overlay snapshot for the active tab. Returns null
 * when no drag session is provided or the dragged pane is not in the active
 * tab's layout.
 */
export declare function computeDragOverlaySnapshot(state: WorkspaceState, windowSize: Size, _windowFocused: boolean, drag: DragInput | null): DragOverlaySnapshot | null;
/** Aggregate object for consumers that prefer a single engine namespace. */
export declare const WorkspaceEngine: {
    readonly createInitial: typeof createInitialWorkspace;
    readonly createTab: typeof createTab;
    readonly selectTab: typeof selectTab;
    readonly closeTab: typeof closeTab;
    readonly setTabBarMode: typeof setTabBarMode;
    readonly toggleTabBar: typeof toggleTabBar;
    readonly toggleTabBarOrientation: typeof toggleTabBarOrientation;
    readonly resizeSidebar: typeof resizeSidebar;
    readonly splitPane: typeof splitPane;
    readonly closePane: typeof closePane;
    readonly focusPane: typeof focusPane;
    readonly focusPaneInDirection: typeof focusPaneInDirection;
    readonly updatePaneMeta: typeof updatePaneMeta;
    readonly resizeGutter: typeof resizeGutter;
    readonly requestUrlFocus: typeof requestUrlFocus;
    readonly clearUrlFocusRequest: typeof clearUrlFocusRequest;
    readonly computeWorkspaceSnapshot: typeof computeWorkspaceSnapshot;
    readonly computeDragOverlaySnapshot: typeof computeDragOverlaySnapshot;
};
