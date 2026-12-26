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
export interface MultiSplitRects {
    children: Rect[];
    gutters: Rect[];
    lengths: number[];
}
export interface SplitTarget {
    node: SplitNode;
    rect: Rect;
    gutterIndex: number;
}
export interface NormalizeSplitTreeOptions {
    /**
     * When true, any container that absorbed children from a flattened same-direction
     * child split resets its weights to uniform `1 / n` instead of scaling them.
     */
    equalizeFlattened?: boolean;
}
export interface InsertLeafOptions {
    /**
     * Optional first-child weight used only when wrapping `targetPaneId` into a new
     * 2-child orthogonal container (for example when restoring a closed pane).
     */
    pairFirstWeight?: number;
}
/** Returns `count` equal positive weights summing to 1. */
export declare function uniformWeights(count: number): number[];
/**
 * Validates and normalizes `weights` to `count` strictly positive finite numbers
 * summing to 1. Falls back to uniform weights if invalid or mismatched in length.
 */
export declare function normalizeWeights(weights: readonly number[] | undefined, count: number): number[];
/**
 * Enforces canonical n-ary split-tree invariants:
 * - Every `SplitNode` has `children.length >= 2` and normalized positive `weights` summing to 1.
 * - Single-child `SplitNode` unwraps to its sole child; zero-child collapses to `null`.
 * - Nested same-direction `SplitNode` children flatten into their parent container
 *   (scaling weights by the parent slot's weight, or equalizing when `equalizeFlattened` is true).
 */
export declare function normalizeSplitTree(node: SplitTreeNode | null, options?: NormalizeSplitTreeOptions): SplitTreeNode | null;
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
 * Distributes `total` minus `(n - 1) * GUTTER_SIZE` into `n` integer-snapped
 * lengths using cumulative rounding so adjacent panes have zero gaps/overlaps
 * and neighbor-only weight drags leave all non-neighbor boundaries pixel-exact.
 */
export declare function splitLengthsN(total: number, weights: readonly number[]): number[];
/**
 * Computes the two child rects and the visual gutter rect of a split.
 * All coordinates are integers and children plus gutter exactly fill `rect`.
 */
export declare function computeSplitRects(rect: Rect, direction: SplitDirection, ratio: number): SplitRects;
/**
 * Computes the `n` child rects and `n - 1` visual gutter rects of an n-ary split.
 * All coordinates are integers and children plus gutters exactly fill `rect`.
 */
export declare function computeSplitChildrenRects(rect: Rect, direction: SplitDirection, weights: readonly number[]): MultiSplitRects;
export declare function formatGutterPath(nodePath: string, gutterIndex: number): string;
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
 * Inserts `newPaneId` immediately before or after `targetPaneId` along `direction`.
 * - If `targetPaneId`'s parent `SplitNode` matches `direction`, inserts directly into
 *   that container and re-equalizes its `weights` to uniform `[1/n, ..., 1/n]`.
 * - Otherwise wraps `targetPaneId` in a new 2-child orthogonal `SplitNode` with
 *   `weights: [0.5, 0.5]` (or `[pairFirstWeight, 1 - pairFirstWeight]` when specified).
 */
export declare function insertLeafNearTarget(node: SplitTreeNode, targetPaneId: string, newPaneId: string, direction: SplitDirection, insertBefore: boolean, options?: InsertLeafOptions): SplitTreeNode;
/**
 * Inserts `newPaneId` at an outer workspace edge. If `root` is already a `SplitNode`
 * with the matching `direction`, prepends/appends to the root container and
 * re-equalizes root `weights` to `[1/n, ..., 1/n]`; otherwise wraps `root` in a new
 * 2-child container with `[0.5, 0.5]`.
 */
export declare function insertLeafAtEdge(root: SplitTreeNode | null, newPaneId: string, direction: SplitDirection, insertFirst: boolean): SplitTreeNode;
/**
 * Immutably removes a leaf from its container, re-equalizing remaining siblings
 * in the affected container, unwrapping single-child containers, and flattening
 * if an unwrapped child matches its grandparent's direction. Returns `null` when
 * the root itself was the removed leaf.
 */
export declare function removeLeaf(node: SplitTreeNode, paneId: string): SplitTreeNode | null;
/**
 * Parses a gutter path `${nodePath}:${gutterIndex}` (e.g. `':0'`, `':1'`, `'0:0'`,
 * `'1.2:0'`) or legacy bare `nodePath` (`''`, `'0'`, `'0.1'`) as gutter index `0`.
 */
export declare function parseGutterPath(splitPath: string): {
    segments: readonly number[];
    gutterIndex: number;
} | null;
/** Finds the split node, container rect, and gutter index at a split/gutter path. */
export declare function findSplitAtPath(root: SplitTreeNode | null, splitPath: string, workspaceRect: Rect): SplitTarget | null;
/** Immutably updates the normalized `weights` of the split node at `splitPath`. */
export declare function updateSplitWeightsAtPath(root: SplitTreeNode | null, splitPath: string, weights: readonly number[]): SplitTreeNode | null;
/**
 * Immutably updates the local pair ratio at gutter `splitPath`, modifying only
 * `weights[gutterIndex]` and `weights[gutterIndex + 1]` while preserving their sum.
 */
export declare function updateSplitRatioAtPath(root: SplitTreeNode | null, splitPath: string, ratio: number): SplitTreeNode | null;
/**
 * Immutably resets every `SplitNode` in the tree to uniform `weights` (`1 / children.length`),
 * flattening any non-canonical same-direction children. Returns the same node reference
 * when the tree is already canonical and equalized.
 */
export declare function equalizeSplitTree(node: SplitTreeNode | null): SplitTreeNode | null;
/**
 * Immutably flips the immediate parent split node of `paneId` between
 * `'horizontal'` and `'vertical'`, flattening if it now matches its parent's
 * or child's direction while keeping normalized weights valid. Returns the
 * same node reference when `paneId` is absent or is the sole root leaf.
 */
export declare function rotateSplitForPane(node: SplitTreeNode | null, paneId: string): SplitTreeNode | null;
/**
 * Immutably swaps two leaf pane IDs in a single pass while preserving the
 * split tree's structure, directions, and weights.
 */
export declare function swapLeaves(node: SplitTreeNode | null, paneIdA: string, paneIdB: string): SplitTreeNode | null;
