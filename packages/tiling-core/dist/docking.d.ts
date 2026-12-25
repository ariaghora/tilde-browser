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
    /** Active tab split tree. */
    root: SplitTreeNode;
    draggedPaneId: string;
    pointer: Point;
    shiftPressed?: boolean;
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
 * Resolves the hovered pane, the visible dock targets and the active drop for
 * a drag pointer in the active tab.
 */
export declare function resolveDocking(input: DockingInput): DockingResolution;
/**
 * Pure drop mutation. Handles pane-swap, pane splits and edge docks. Self
 * drops, missing targets, null drops and single-pane workspaces are no-ops
 * that return the original root unchanged.
 */
export declare function applyDrop(root: SplitTreeNode, draggedPaneId: string, activeDrop: ActiveDrop | null): SplitTreeNode;
export {};
