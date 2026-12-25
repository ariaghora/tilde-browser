/**
 * Pure/immutable workspace state model and snapshot builders.
 */
import type { ActiveDrop, DockDirection, DragOverlaySnapshot, PaneMetaPatch, Point, Rect, Size, SplitDirection, TabBarMode, TabGroup, WorkspaceSnapshot, WorkspaceState } from './types.js';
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
    /** True while Option (⌥) is held to detach a dragged pane into a floating island. */
    altPressed?: boolean;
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
/**
 * Focuses a floating pane and raises it to the top of its stacking layer
 * (regular floating panes stay below `alwaysOnTop` floating panes).
 */
export declare function focusFloatingPane(state: WorkspaceState, paneId: string): WorkspaceState;
export declare function focusPane(state: WorkspaceState, paneId: string): WorkspaceState;
/**
 * Detaches a tiled pane into a floating island, collapsing its parent split
 * cleanly. Handles detaching the last tiled pane of a tab gracefully (`root: null`).
 * If `paneId` is already floating, clamps/updates its rect (when given) and raises it.
 */
export declare function floatPane(state: WorkspaceState, paneId: string, rect?: Rect, windowSize?: Size): WorkspaceState;
/**
 * Re-docks a floating pane back into the tiled split tree (splitting
 * `targetPaneId` in `direction`, or inserting as root / right split of the
 * active tiled pane when omitted) and focuses it.
 */
export declare function dockFloatingPane(state: WorkspaceState, paneId: string, targetPaneId?: string, direction?: DockDirection): WorkspaceState;
/**
 * Moves a floating pane to `(x, y)` while clamping its bounds within the
 * workspace viewport so it cannot be dragged off-screen.
 */
export declare function moveFloatingPane(state: WorkspaceState, paneId: string, x: number, y: number, windowSize?: Size): WorkspaceState;
/**
 * Resizes a floating pane enforcing minimum dimensions (`320×200`) and clamping
 * to the workspace viewport.
 */
export declare function resizeFloatingPane(state: WorkspaceState, paneId: string, rect: Rect, windowSize?: Size): WorkspaceState;
/**
 * Toggles pinned `alwaysOnTop` status for a floating pane and maintains the
 * two-layer z-order invariant (pinned panes always stay above regular floating panes).
 */
export declare function setFloatingPaneAlwaysOnTop(state: WorkspaceState, paneId: string, alwaysOnTop: boolean): WorkspaceState;
/**
 * Applies any resolved drop (tiled split, edge dock, swap, `⌥`-drag float-detach,
 * or floating pane dock-back) to the workspace state.
 */
export declare function applyWorkspaceDrop(state: WorkspaceState, draggedPaneId: string, activeDrop: ActiveDrop | null, windowSize?: Size): WorkspaceState;
export declare function setCommandBarOpen(state: WorkspaceState, open: boolean): WorkspaceState;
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
    readonly focusFloatingPane: typeof focusFloatingPane;
    readonly focusPaneInDirection: typeof focusPaneInDirection;
    readonly floatPane: typeof floatPane;
    readonly dockFloatingPane: typeof dockFloatingPane;
    readonly moveFloatingPane: typeof moveFloatingPane;
    readonly resizeFloatingPane: typeof resizeFloatingPane;
    readonly setFloatingPaneAlwaysOnTop: typeof setFloatingPaneAlwaysOnTop;
    readonly applyWorkspaceDrop: typeof applyWorkspaceDrop;
    readonly updatePaneMeta: typeof updatePaneMeta;
    readonly resizeGutter: typeof resizeGutter;
    readonly requestUrlFocus: typeof requestUrlFocus;
    readonly clearUrlFocusRequest: typeof clearUrlFocusRequest;
    readonly setCommandBarOpen: typeof setCommandBarOpen;
    readonly computeWorkspaceSnapshot: typeof computeWorkspaceSnapshot;
    readonly computeDragOverlaySnapshot: typeof computeDragOverlaySnapshot;
};
