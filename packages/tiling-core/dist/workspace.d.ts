/**
 * Pure/immutable workspace state model and snapshot builders.
 */
import type { ActiveDrop, DockDirection, DragOverlaySnapshot, FloatingPaneState, PaneMetaPatch, Point, Rect, Size, SplitDirection, TabBarMode, TabGroup, TabGroupState, WorkspaceSnapshot, WorkspaceState } from './types.js';
export declare const DEFAULT_TAB_GROUPS: readonly TabGroup[];
/** Maximum number of closed tab/pane entries retained for `reopenLastClosed`. */
export declare const MAX_CLOSED_HISTORY = 25;
export declare function createDefaultTabGroups(): TabGroupState[];
export interface CreateGroupOptions {
    id?: TabGroup;
    collapsed?: boolean;
}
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
export interface LinkDragInput {
    /** Dragged URL (may be empty during protected-mode external `dragover`). */
    url: string;
    title?: string;
    /** Source pane id for in-app drags, or `null` for external drags. */
    sourcePaneId?: string | null;
    /** True when the drag originated outside Tilde (allows empty URL during dragover). */
    isExternal?: boolean;
    pointer: Point;
    /** True while Option (⌥) is held to open the dropped URL in a floating pane. */
    altPressed?: boolean;
}
export interface ApplyLinkDropOptions {
    title?: string;
    windowSize?: Size;
}
/**
 * Normalizes floating pane z-indices into strictly increasing positive integers
 * while preserving the two-layer stacking invariant: all regular floating panes
 * sit strictly below all `alwaysOnTop` floating panes.
 *
 * If `raisePaneId` is provided, that pane is moved to the top of its layer.
 */
export declare function normalizeFloatingZOrder(floatingPanes: readonly FloatingPaneState[], raisePaneId?: string): FloatingPaneState[];
/** Initial Slice 1 workspace: an active 3-pane tiled tab plus tabs in all 3 groups. */
export declare function createInitialWorkspace(): WorkspaceState;
/** Creates a new ordered tab group. No-ops on empty or duplicate names/IDs. */
export declare function createGroup(state: WorkspaceState, name: string, options?: CreateGroupOptions): WorkspaceState;
/**
 * Renames an existing tab group. When the group's ID matches its name (the
 * default for built-in and name-created groups), updates both `id` and `name`
 * along with all tab and closed-history references so `tab.group` stays in sync.
 */
export declare function renameGroup(state: WorkspaceState, groupId: TabGroup, newName: string): WorkspaceState;
/**
 * Deletes a tab group and reassigns its tabs to `fallbackGroupId` (or the first
 * remaining group). Preserves at least one group at all times.
 */
export declare function deleteGroup(state: WorkspaceState, groupId: TabGroup, fallbackGroupId?: TabGroup): WorkspaceState;
/** Reorders tab groups according to `orderedIds`; omitted groups stay appended in order. */
export declare function reorderGroups(state: WorkspaceState, orderedIds: readonly TabGroup[]): WorkspaceState;
/** Assigns an existing tab to an existing group. */
export declare function setTabGroup(state: WorkspaceState, tabId: string, groupId: TabGroup): WorkspaceState;
/** Toggles (or explicitly sets) the collapsed state of a sidebar tab group. */
export declare function toggleGroupCollapsed(state: WorkspaceState, groupId: TabGroup, collapsed?: boolean): WorkspaceState;
export declare function setPaneHeaderAutoHide(state: WorkspaceState, enabled: boolean): WorkspaceState;
export declare function togglePaneHeaderAutoHide(state: WorkspaceState): WorkspaceState;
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
 * `⇧⌘T`: Restores the most recently closed pane (back into its originating tab
 * & split sibling position, or as a floating pane) or the most recently closed
 * tab (preserving its split tree, ratios, floating panes, and URLs).
 */
export declare function reopenLastClosed(state: WorkspaceState, windowSize?: Size): WorkspaceState;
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
/**
 * Creates a new floating pane loaded directly with `url` without modifying the
 * active tab's tiled split tree.
 */
export declare function createFloatingPaneWithUrl(state: WorkspaceState, url: string, options?: {
    title?: string;
    rect?: Rect;
    windowSize?: Size;
}): WorkspaceState;
/**
 * Applies a resolved link drop to the workspace state.
 * Strictly validates `url` as `http:` or `https:` and returns `state` unchanged
 * for unsafe or malformed URLs.
 */
export declare function applyWorkspaceLinkDrop(state: WorkspaceState, url: string, activeDrop: ActiveDrop | null, options?: ApplyLinkDropOptions): WorkspaceState;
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
/**
 * Builds the drag & docking overlay snapshot for an active link drag (in-app
 * or external). Returns null if a non-empty URL fails strict `http:`/`https:`
 * validation or if an empty URL is passed for a non-external drag.
 */
export declare function computeLinkDragOverlaySnapshot(state: WorkspaceState, windowSize: Size, _windowFocused: boolean, drag: LinkDragInput | null): DragOverlaySnapshot | null;
/** Aggregate object for consumers that prefer a single engine namespace. */
export declare const WorkspaceEngine: {
    readonly createInitial: typeof createInitialWorkspace;
    readonly createTab: typeof createTab;
    readonly selectTab: typeof selectTab;
    readonly closeTab: typeof closeTab;
    readonly createGroup: typeof createGroup;
    readonly renameGroup: typeof renameGroup;
    readonly deleteGroup: typeof deleteGroup;
    readonly reorderGroups: typeof reorderGroups;
    readonly setTabGroup: typeof setTabGroup;
    readonly toggleGroupCollapsed: typeof toggleGroupCollapsed;
    readonly setPaneHeaderAutoHide: typeof setPaneHeaderAutoHide;
    readonly togglePaneHeaderAutoHide: typeof togglePaneHeaderAutoHide;
    readonly setTabBarMode: typeof setTabBarMode;
    readonly toggleTabBar: typeof toggleTabBar;
    readonly toggleTabBarOrientation: typeof toggleTabBarOrientation;
    readonly resizeSidebar: typeof resizeSidebar;
    readonly splitPane: typeof splitPane;
    readonly closePane: typeof closePane;
    readonly reopenLastClosed: typeof reopenLastClosed;
    readonly focusPane: typeof focusPane;
    readonly focusFloatingPane: typeof focusFloatingPane;
    readonly focusPaneInDirection: typeof focusPaneInDirection;
    readonly floatPane: typeof floatPane;
    readonly dockFloatingPane: typeof dockFloatingPane;
    readonly moveFloatingPane: typeof moveFloatingPane;
    readonly resizeFloatingPane: typeof resizeFloatingPane;
    readonly setFloatingPaneAlwaysOnTop: typeof setFloatingPaneAlwaysOnTop;
    readonly applyWorkspaceDrop: typeof applyWorkspaceDrop;
    readonly createFloatingPaneWithUrl: typeof createFloatingPaneWithUrl;
    readonly applyWorkspaceLinkDrop: typeof applyWorkspaceLinkDrop;
    readonly updatePaneMeta: typeof updatePaneMeta;
    readonly resizeGutter: typeof resizeGutter;
    readonly requestUrlFocus: typeof requestUrlFocus;
    readonly clearUrlFocusRequest: typeof clearUrlFocusRequest;
    readonly setCommandBarOpen: typeof setCommandBarOpen;
    readonly computeWorkspaceSnapshot: typeof computeWorkspaceSnapshot;
    readonly computeDragOverlaySnapshot: typeof computeDragOverlaySnapshot;
    readonly computeLinkDragOverlaySnapshot: typeof computeLinkDragOverlaySnapshot;
};
