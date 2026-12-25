/**
 * raddbg-style drag & docking geometry, target resolution, and pure tree
 * mutations for dropping a dragged pane.
 */
import type { ActiveDrop, DockTargetOption, Point, Rect, SplitTreeNode } from './types.js';
import type { PaneGeometry } from './layout.js';
export declare const DOCK_TARGET_SIZE = 32;
export declare const DOCK_TARGET_GAP = 8;
export declare const DOCK_CLUSTER_SIZE: number;
export declare const EDGE_TARGET_INSET = 8;
/** Distance from a workspace edge at which an edge dock activates. */
export declare const EDGE_PROXIMITY = 40;
type PaneDropKind = 'pane-left' | 'pane-right' | 'pane-top' | 'pane-bottom' | 'pane-swap';
type EdgeDropKind = 'edge-left' | 'edge-right' | 'edge-top' | 'edge-bottom';
export interface DockingInput {
    workspaceRect: Rect;
    /** Pane geometries of the active tab from the current layout. */
    panes: readonly PaneGeometry[];
    /** Active tab split tree (may be null when all panes in the tab are floating). */
    root: SplitTreeNode | null;
    draggedPaneId: string;
    pointer: Point;
    shiftPressed?: boolean;
    /** True while Option (⌥) is held to detach a dragged pane into a floating island. */
    altPressed?: boolean;
    /** True when the dragged pane is currently a floating island being dragged to dock. */
    isFloatingDrag?: boolean;
    /** Bounds of the dragged floating pane (used for float-detach preview sizing). */
    draggedRect?: Rect;
    /** Pane titles for the source reflow label. */
    paneTitles?: Readonly<Record<string, string | undefined>>;
}
export interface DockingResolution {
    hoveredPaneId: string | null;
    targets: DockTargetOption[];
    activeDrop: ActiveDrop | null;
    sourceReflowLabel: string;
}
/** Half-open point-in-rect test (left/top inclusive, right/bottom exclusive). */
export declare function pointInRect(rect: Rect, point: Point): boolean;
/** 112 × 112 cross cluster of 32 × 32 icons centred over a pane. */
export declare function computePaneTargetRects(paneRect: Rect): Record<PaneDropKind, Rect>;
/** Four 32 × 32 icons sitting 8 pt inside each workspace edge, centred along it. */
export declare function computeEdgeTargetRects(workspaceRect: Rect): Record<EdgeDropKind, Rect>;
/**
 * Computes the clamped floating preview rect centered around the drag pointer
 * during an `⌥`-drag detach gesture.
 */
export declare function computeFloatDetachPreviewRect(workspaceRect: Rect, pointer: Point, sourceRect?: Rect | null): Rect;
/**
 * Resolves the hovered pane, the visible dock targets and the active drop for
 * a drag pointer in the active tab.
 */
export declare function resolveDocking(input: DockingInput): DockingResolution;
export interface ApplyDropOptions {
    /**
     * When true, allows inserting a `draggedPaneId` that is not currently in
     * `root` (for example, docking a detached floating pane back into the tree).
     */
    allowExternal?: boolean;
}
/**
 * Pure drop mutation. Handles pane-swap, pane splits and edge docks. Self
 * drops, missing targets, null drops and single-pane workspaces are no-ops
 * that return the original root unchanged. Also supports docking an external
 * (floating) pane into an existing or empty split tree when `allowExternal` is set.
 */
export declare function applyDrop(root: SplitTreeNode, draggedPaneId: string, activeDrop: ActiveDrop | null, options?: ApplyDropOptions): SplitTreeNode;
export declare function applyDrop(root: SplitTreeNode | null, draggedPaneId: string, activeDrop: ActiveDrop | null, options?: ApplyDropOptions): SplitTreeNode | null;
export {};
