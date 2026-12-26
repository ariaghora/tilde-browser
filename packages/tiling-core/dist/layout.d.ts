/**
 * Deterministic, integer-snapped tiling layout solver.
 */
import type { GutterSnapshot, LeafNode, Point, Rect, Size, SplitDirection, SplitNode, SplitTreeNode, TabBarMode } from './types.js';
export declare const WINDOW_INSET: 8;
export declare const GUTTER_SIZE: 8;
export declare const TAB_BAR_HEIGHT: 36;
export declare const HEADER_HEIGHT: 28;
export declare const DEFAULT_SIDEBAR_WIDTH: 216;
export declare const SIDEBAR_MIN_WIDTH = 180;
export declare const SIDEBAR_MAX_WIDTH = 280;
export declare const MIN_PANE_WIDTH = 220;
export declare const MIN_PANE_HEIGHT = 140;
export declare const GUTTER_HIT_SIZE = 14;
export declare const FLOATING_HEADER_HEIGHT: 28;
export declare const FLOATING_MIN_WIDTH: 320;
export declare const FLOATING_MIN_HEIGHT: 200;
export declare const FLOATING_DEFAULT_WIDTH: 680;
export declare const FLOATING_DEFAULT_HEIGHT: 460;
export declare const FLOATING_CASCADE_OFFSET: 28;
export declare const FLOATING_MIN_VISIBLE_WIDTH: 96;
export declare const TRAFFIC_LIGHT_DIAMETER = 12;
export declare const TRAFFIC_LIGHT_GAP = 8;
/** Leading padding from the island edge to the first traffic light. */
export declare const TRAFFIC_LIGHT_LEADING_INSET = 12;
export declare const DEFAULT_WINDOW_SIZE: Size;
export interface WindowLayout {
    tabBarMode: TabBarMode;
    sidebarWidth: number;
    topBarRect: Rect;
    sidebarRect: Rect;
    workspaceRect: Rect;
}
export interface PaneGeometry {
    paneId: string;
    rect: Rect;
    headerRect: Rect;
    contentRect: Rect;
    reservesTrafficLights: boolean;
}
export interface FloatingPaneGeometry {
    rect: Rect;
    headerRect: Rect;
    contentRect: Rect;
}
export interface TabLayout {
    panes: PaneGeometry[];
    gutters: GutterSnapshot[];
}
export interface LayoutOptions {
    /** True when the active tab bar mode is `hidden`. */
    reservesTrafficLights?: boolean;
    /**
     * When set to a tiled pane ID present in `root`, lays out only that pane at
     * full `workspaceRect` with no gutters while preserving `root` untouched.
     */
    zoomedPaneId?: string | null;
}
export interface SplitRects {
    first: Rect;
    second: Rect;
    gutter: Rect;
    firstLength: number;
    secondLength: number;
}
export interface SplitTarget {
    node: SplitNode;
    rect: Rect;
}
/** Round a rect to integer window coordinates, never producing negative sizes. */
export declare function normalizeRect(rect: Rect): Rect;
/**
 * Clamps a floating pane rect to minimum dimensions (`320×200`) and keeps it
 * inside the given workspace rect or window size bounds.
 */
export declare function clampFloatingRect(rect: Rect, bounds: Rect | Size): Rect;
/**
 * Computes a centered, gently cascaded default rect for a newly floated pane.
 */
export declare function defaultFloatingPaneRect(workspaceRect: Rect, existingCount?: number): Rect;
/** Computes the outer, header (28px), and content rects of a floating pane. */
export declare function computeFloatingPaneGeometry(rect: Rect): FloatingPaneGeometry;
export declare function clampSidebarWidth(width: number): number;
/**
 * Computes the window chrome rects for a tab bar mode. The top bar and side
 * bar are mutually exclusive; inactive rects are `{0,0,0,0}`.
 */
export declare function computeWindowLayout(windowSize: Size, tabBarMode: TabBarMode, sidebarWidth?: number): WindowLayout;
/**
 * Centre point of the close (first) macOS traffic light, aligned inside the
 * top-left pane header (`hidden`), the top bar (`top`), or the sidebar top
 * row (`side`). Matches the design mockups: (26, 22), (26, 26), (26, 22).
 */
export declare function getTrafficLightPosition(tabBarMode: TabBarMode): Point;
/** Splits a length minus the 8 pt gutter into two snapped integers. */
export declare function splitLengths(total: number, ratio: number): {
    first: number;
    second: number;
};
/**
 * Computes the two child rects and the visual gutter rect of a split.
 * All coordinates are integers and children plus gutter exactly fill `rect`.
 */
export declare function computeSplitRects(rect: Rect, direction: SplitDirection, ratio: number): SplitRects;
/**
 * Lays out a split tree into panes and gutters in pre-order DFS order.
 * The first leaf (top-left-most) reserves traffic lights only when requested.
 */
export declare function layoutSplitTree(root: SplitTreeNode | null, workspaceRect: Rect, options?: LayoutOptions): TabLayout;
/** Minimum extent of a subtree along an axis, accounting for nested splits. */
export declare function minimumExtent(node: SplitTreeNode, axis: SplitDirection): number;
export declare function collectLeafIds(node: SplitTreeNode | null): string[];
export declare function countLeaves(node: SplitTreeNode | null): number;
export declare function findLeafNode(node: SplitTreeNode | null, paneId: string): LeafNode | null;
export declare function containsPane(node: SplitTreeNode | null, paneId: string): boolean;
/** Immutably replaces the leaf for `paneId`; returns the same node if absent. */
export declare function replaceLeaf(node: SplitTreeNode, paneId: string, replacement: SplitTreeNode): SplitTreeNode;
/**
 * Immutably removes a leaf, collapsing its parent split so the sibling reflows
 * into the vacated slot. Returns null when the root itself was the leaf.
 */
export declare function removeLeaf(node: SplitTreeNode, paneId: string): SplitTreeNode | null;
/** Finds the split node at a split path and its rect in the current layout. */
export declare function findSplitAtPath(root: SplitTreeNode | null, splitPath: string, workspaceRect: Rect): SplitTarget | null;
/** Immutably updates the ratio of the split at `splitPath`. */
export declare function updateSplitRatioAtPath(root: SplitTreeNode | null, splitPath: string, ratio: number): SplitTreeNode | null;
/**
 * Immutably resets every split ratio in the tree proportionally along each
 * split's axis (weighted by leaf count along that axis so N side-by-side or
 * stacked panes become equal width/height). Returns the same node reference
 * when the tree is already equalized.
 */
export declare function equalizeSplitTree(node: SplitTreeNode | null): SplitTreeNode | null;
/**
 * Immutably flips the immediate parent split node of `paneId` between
 * `'horizontal'` and `'vertical'`. Returns the same node reference when
 * `paneId` is absent or is the sole root leaf.
 */
export declare function rotateSplitForPane(node: SplitTreeNode | null, paneId: string): SplitTreeNode | null;
/**
 * Immutably swaps two leaf pane IDs in a single pass while preserving the
 * split tree's structure, directions, and ratios.
 */
export declare function swapLeaves(node: SplitTreeNode | null, paneIdA: string, paneIdB: string): SplitTreeNode | null;
