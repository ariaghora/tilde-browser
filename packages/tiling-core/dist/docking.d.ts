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
/** Outer edge margin inside a source pane at which an in-app link drag wakes the overlay. */
export declare const LINK_DRAG_EDGE_MARGIN = 40;
type PaneDropKind = 'pane-left' | 'pane-right' | 'pane-top' | 'pane-bottom' | 'pane-swap';
export type LinkPaneDropKind = 'pane-left' | 'pane-right' | 'pane-top' | 'pane-bottom' | 'pane-navigate';
type EdgeDropKind = 'edge-left' | 'edge-right' | 'edge-top' | 'edge-bottom';
export interface DockingInput {
    /** Drag mode. Defaults to `'pane'`; `'link'` delegates to link-drop semantics. */
    mode?: 'pane' | 'link';
    workspaceRect: Rect;
    /** Visible tab bar rect (used when `mode === 'link'`). */
    tabBarRect?: Rect | null;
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
export interface LinkDockingInput {
    workspaceRect: Rect;
    /** Visible tab bar rect (`topBarRect` for top mode, `sidebarRect` for side mode, or null when hidden). */
    tabBarRect?: Rect | null;
    /** Pane geometries of the active tab from the current layout. */
    panes: readonly PaneGeometry[];
    /** Active tab split tree (may be null when all panes in the tab are floating). */
    root: SplitTreeNode | null;
    pointer: Point;
    /** Source pane id for in-app link drags, or `null` for external drags. */
    sourcePaneId?: string | null;
    /** True while Option (⌥) is held to open the link as a floating pane anywhere. */
    altPressed?: boolean;
}
export interface LinkDragActivationInput {
    pointer: Point;
    /** Bounds of the pane where the link drag originated, or `null` for external drags. */
    sourcePaneRect: Rect | null;
    /** Visible tab bar bounds (`topBarRect` or `sidebarRect`), or `null` when hidden. */
    tabBarRect?: Rect | null;
    workspaceRect: Rect;
    /** True while Option (⌥) is held (instant opt-in anywhere, even mid-page). */
    altPressed?: boolean;
    /** Outer edge activation margin inside `sourcePaneRect`. Defaults to `LINK_DRAG_EDGE_MARGIN` (40px). */
    edgeMargin?: number;
}
export interface DroppedLinkUrlPayload {
    url?: string | null;
    uriList?: string | null;
    plainText?: string | null;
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
/** 112 × 112 cross cluster for link drops (center target navigates hovered pane). */
export declare function computeLinkPaneTargetRects(paneRect: Rect): Record<LinkPaneDropKind, Rect>;
/** Four 32 × 32 icons sitting 8 pt inside each workspace edge, centred along it. */
export declare function computeEdgeTargetRects(workspaceRect: Rect): Record<EdgeDropKind, Rect>;
/**
 * Strict URL sanitizer for link drags and drops.
 * Only accepts canonical `http:` or `https:` URLs with a non-empty hostname and
 * no ASCII control characters. Explicitly rejects `javascript:`, `file:`,
 * `data:`, `blob:`, `vbscript:`, `about:`, `mailto:`, and malformed input.
 */
export declare function sanitizeHttpUrl(raw: unknown): string | null;
/**
 * Parses an RFC 2483 `text/uri-list` payload, skipping blank lines and `#`
 * comment lines, and returns the first valid `http:` or `https:` URL.
 */
export declare function parseUriList(uriList: unknown): string | null;
/**
 * Extracts a strict `http:` / `https:` URL from a drag-and-drop payload:
 * prefers `url`, then `text/uri-list`, and falls back to `text/plain` only
 * when the plain text parses as a valid `http:` or `https:` URL.
 */
export declare function parseDroppedLinkUrl(payload: DroppedLinkUrlPayload): string | null;
/** Derives a clean display label for a dragged link from its title or hostname. */
export declare function linkTitleFallback(url: string, rawTitle?: string | null): string;
/**
 * Determines whether a link drag should wake Tilde's docking overlay.
 * Stays quiet inside the source pane's interior so text selection and in-page
 * drag-and-drop (Notion, Linear, Trello, Gmail) remain untouched.
 */
export declare function shouldActivateLinkDragOverlay(input: LinkDragActivationInput): boolean;
/**
 * Computes the clamped floating preview rect centered around the drag pointer
 * during an `⌥`-drag detach gesture.
 */
export declare function computeFloatDetachPreviewRect(workspaceRect: Rect, pointer: Point, sourceRect?: Rect | null): Rect;
/**
 * Resolves link-drop docking targets and the active drop for a dragged URL.
 * Supports splitting any hovered pane (including the source pane itself),
 * navigating a hovered pane via its center `'pane-navigate'` target, full-span
 * workspace outer edge splits, `'tab-bar'` new-tab drops, and `⌥` floating
 * pane creation anywhere.
 */
export declare function resolveLinkDocking(input: LinkDockingInput): DockingResolution;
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
