/**
 * Pure/immutable workspace state model and snapshot builders.
 */
import type { ActiveDrop, DockDirection, DragOverlaySnapshot, FloatingPaneState, PaneMetaPatch, PaneState, Point, Rect, Size, SplitDirection, SwapDirection, TabBarMode, TabGroup, TabGroupState, TabState, WorkspaceSnapshot, WorkspaceState } from './types.js';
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
export interface DuplicateTabOptions {
    /** Defaults to true. */
    activate?: boolean;
}
export interface CloseTabOptions {
    /** Allows closing a pinned tab when `true`. */
    force?: boolean;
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
 * Moves or inserts `paneId` to the front (index 0, most-recent-first) of a
 * tab's MRU pane focus order, deduplicating any prior entries.
 */
export declare function recordPaneFocus(order: readonly string[] | undefined, paneId: string): string[];
/**
 * Drops closed, moved, or duplicate pane IDs from a tab's MRU focus order
 * while preserving relative recency.
 */
export declare function prunePaneFocusOrder(order: readonly string[] | undefined, validPaneIds: ReadonlySet<string> | readonly string[]): string[];
/**
 * Picks the most recently focused remaining pane in a tab, checking
 * `tab.paneFocusOrder` (most-recent-first) across both remaining tiled panes
 * and visible floating panes. Falls back only when `paneFocusOrder` has no
 * remaining valid entry, choosing the topmost remaining floating pane or the
 * last remaining tiled pane rather than jumping blindly to the oldest first leaf.
 */
export declare function pickNextActivePane(tab: Pick<TabState, 'paneFocusOrder'>, remainingTiledIds: readonly string[], remainingFloatingIds?: readonly string[]): string;
/**
 * Computes the effective display title for a tab.
 *
 * - When `tab.customTitle` is set (non-empty trimmed string), that custom title
 *   is returned verbatim and remains locked across pane updates and focus changes.
 * - Otherwise, single-pane tabs reflect their pane's live title (or hostname
 *   fallback, else `'New Tab'`), and multi-pane tabs follow their active pane's
 *   title (falling back to the first titled pane in the tab, else `'New Tab'`).
 */
export declare function deriveTabTitle(tab: Pick<TabState, 'id' | 'customTitle' | 'root' | 'activePaneId'>, panes: Readonly<Record<string, PaneState>>, floatingPanes?: readonly FloatingPaneState[]): string;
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
/**
 * Assigns or clears a custom user title on a tab.
 *
 * - Non-empty trimmed `title` locks `tab.customTitle` and `tab.title` to that value.
 * - Empty or whitespace-only `title` clears `tab.customTitle` and immediately
 *   recomputes `tab.title` from the tab's live panes.
 */
export declare function renameTab(state: WorkspaceState, tabId: string, title: string): WorkspaceState;
export declare function selectTab(state: WorkspaceState, tabId: string, now?: number): WorkspaceState;
/**
 * Returns tab IDs ordered to match the visible tab bar:
 * - Top tab bar (or hidden remembering top): `state.tabs` order (which keeps
 *   pinned tabs ordered before unpinned tabs).
 * - Side tab bar (or hidden remembering side): grouped by `groupsOf(state)`
 *   order matching `SideTabBar.buildTabSections`, preserving `state.tabs`
 *   relative order within each group, followed by any ungrouped tabs.
 */
export declare function getVisibleTabOrder(state: WorkspaceState): string[];
/**
 * Cycles the active tab forward (`delta = 1`, `Ctrl+Tab`) or backward
 * (`delta = -1`, `Ctrl+Shift+Tab`) in visible tab order with wrap-around.
 */
export declare function cycleTab(state: WorkspaceState, delta: 1 | -1, orderedTabIds?: readonly string[], now?: number): WorkspaceState;
/**
 * Selects a tab by 1-based shortcut slot (`⌘1`–`⌘9`) in visible tab order:
 * - `1`–`8`: jumps to the 1st through 8th tab (no-op if fewer tabs exist).
 * - `9`: jumps to the last tab (standard macOS browser behavior).
 */
export declare function selectTabByIndex(state: WorkspaceState, index: number, orderedTabIds?: readonly string[], now?: number): WorkspaceState;
export declare function closeTab(state: WorkspaceState, tabId: string, options?: CloseTabOptions | boolean): WorkspaceState;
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
export declare function focusFloatingPane(state: WorkspaceState, paneId: string, now?: number): WorkspaceState;
export declare function focusPane(state: WorkspaceState, paneId: string, now?: number): WorkspaceState;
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
/**
 * Toggles temporary full-workspace zoom for a tiled pane in the active tab
 * without mutating the underlying split tree. Passing `paneId` zooms that
 * tiled pane (or unzooms if it is already zoomed); omitting `paneId` unzooms
 * when zoomed or zooms the active tiled pane otherwise.
 */
export declare function toggleZoomPane(state: WorkspaceState, paneId?: string, now?: number): WorkspaceState;
/**
 * Resets all split ratios in the active (or specified) tab's split tree
 * proportionally along each split axis so N side-by-side / stacked panes
 * receive equal width / height.
 */
export declare function equalizeSplits(state: WorkspaceState, tabId?: string): WorkspaceState;
/**
 * Flips the immediate parent split node of `paneId` (defaulting to the active
 * pane) between `'horizontal'` and `'vertical'`.
 */
export declare function rotateSplit(state: WorkspaceState, paneId?: string): WorkspaceState;
/**
 * Finds the nearest adjacent tiled pane in `direction` (`left`/`right`/`up`/`down`)
 * using computed layout geometry and swaps their leaf positions in the split
 * tree without moving focus away from the moved pane.
 */
export declare function swapPaneDirection(state: WorkspaceState, direction: SwapDirection, paneId?: string, windowSize?: Size): WorkspaceState;
/**
 * Pins or unpins a tab, maintaining the invariant that all pinned tabs remain
 * ordered before all unpinned tabs.
 */
export declare function togglePinTab(state: WorkspaceState, tabId?: string, pinned?: boolean): WorkspaceState;
/**
 * Clones a tab's split tree, pane URLs/metadata, and tab-scoped floating panes
 * into a new unpinned tab inserted immediately adjacent to the source tab
 * (while keeping pinned tabs ordered before unpinned tabs).
 */
export declare function duplicateTab(state: WorkspaceState, tabId?: string, options?: DuplicateTabOptions): WorkspaceState;
/**
 * Splits `paneId` (defaulting to the active pane) with a duplicate of its URL
 * and metadata (`title`, `faviconUrl`, `isMuted`).
 */
export declare function duplicatePane(state: WorkspaceState, paneId?: string, direction?: SplitDirection): WorkspaceState;
/**
 * Marks a pane sleeping or awake cleanly. Sleeping records `sleptAt`; waking
 * clears `sleptAt` and updates `lastActiveAt`.
 */
export declare function setPaneSleeping(state: WorkspaceState, paneId: string, sleeping: boolean, now?: number): WorkspaceState;
/**
 * Updates `lastActiveAt` for `paneId` and clears any sleeping state.
 */
export declare function touchPaneActivity(state: WorkspaceState, paneId: string, now?: number): WorkspaceState;
export declare function setCommandBarOpen(state: WorkspaceState, open: boolean): WorkspaceState;
/**
 * Moves focus to the closest and most overlapping pane in `direction` within
 * the active tab using exact edge-to-edge geometry:
 *
 * 1. Zoomed pane guard: no-op if a tiled pane is zoomed (siblings are hidden).
 * 2. In-direction filter: strictly in the requested direction along the primary
 *    axis (edge-to-edge for tiled panes; center + non-behind for floating panes).
 * 3. Positive perpendicular overlap strictly preferred over non-overlapping.
 * 4. Closest primary-axis edge gap first (grouping candidates within 2px).
 * 5. Largest perpendicular overlap length among closest candidates (within 1px).
 * 6. Tie-breakers: most recently focused (`tab.paneFocusOrder`), smallest
 *    perpendicular center distance, exact gap/overlap, then deterministic order.
 */
export declare function focusPaneInDirection(state: WorkspaceState, direction: DockDirection | SwapDirection, windowSize?: Size, now?: number): WorkspaceState;
export declare function updatePaneMeta(state: WorkspaceState, paneId: string, patch: PaneMetaPatch): WorkspaceState;
/**
 * Resizes the split gutter at `splitPath` by `deltaPx` (positive moves it
 * right/down), modifying only the two immediate neighboring children while
 * preserving their combined weight and clamping to each subtree's minimum size.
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
    readonly renameTab: typeof renameTab;
    readonly selectTab: typeof selectTab;
    readonly getVisibleTabOrder: typeof getVisibleTabOrder;
    readonly cycleTab: typeof cycleTab;
    readonly selectTabByIndex: typeof selectTabByIndex;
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
    readonly toggleZoomPane: typeof toggleZoomPane;
    readonly equalizeSplits: typeof equalizeSplits;
    readonly rotateSplit: typeof rotateSplit;
    readonly swapPaneDirection: typeof swapPaneDirection;
    readonly togglePinTab: typeof togglePinTab;
    readonly duplicateTab: typeof duplicateTab;
    readonly duplicatePane: typeof duplicatePane;
    readonly setPaneSleeping: typeof setPaneSleeping;
    readonly touchPaneActivity: typeof touchPaneActivity;
    readonly requestUrlFocus: typeof requestUrlFocus;
    readonly clearUrlFocusRequest: typeof clearUrlFocusRequest;
    readonly setCommandBarOpen: typeof setCommandBarOpen;
    readonly computeWorkspaceSnapshot: typeof computeWorkspaceSnapshot;
    readonly computeDragOverlaySnapshot: typeof computeDragOverlaySnapshot;
    readonly computeLinkDragOverlaySnapshot: typeof computeLinkDragOverlaySnapshot;
};
