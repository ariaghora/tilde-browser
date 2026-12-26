/**
 * Canonical shared types for the Tilde Slice 1 tiling workspace and its IPC
 * snapshot contract.
 *
 * Hierarchy: Window > Tab > Pane. A tab holds a split tree whose leaves are
 * panes; panes never contain nested tabs.
 */
export type TabBarMode = 'hidden' | 'top' | 'side';
/** The two visible tab bar modes that `hidden` toggles back to. */
export type VisibleTabBarMode = Exclude<TabBarMode, 'hidden'>;
/** `horizontal` arranges children left | right; `vertical` arranges top / bottom. */
export type SplitDirection = 'horizontal' | 'vertical';
export type DockDirection = 'left' | 'right' | 'top' | 'bottom';
export type SwapDirection = 'left' | 'right' | 'up' | 'down';
export type DropZoneKind = 'pane-left' | 'pane-right' | 'pane-top' | 'pane-bottom' | 'pane-swap' | 'pane-navigate' | 'edge-left' | 'edge-right' | 'edge-top' | 'edge-bottom' | 'float-detach' | 'tab-bar';
export type DragKind = 'pane' | 'link';
export interface Point {
    x: number;
    y: number;
}
export interface Size {
    width: number;
    height: number;
}
export interface Rect {
    x: number;
    y: number;
    width: number;
    height: number;
}
export interface LeafNode {
    type: 'leaf';
    paneId: string;
}
export interface SplitNode {
    type: 'split';
    direction: SplitDirection;
    /** Ordered child subtrees (invariant: children.length >= 2). */
    children: SplitTreeNode[];
    /** Normalized positive weights aligned with `children` (sum === 1). */
    weights: number[];
}
export type SplitTreeNode = LeafNode | SplitNode;
/** Mutable page metadata kept per pane in the workspace state. */
export interface PaneState {
    id: string;
    url: string;
    title: string;
    faviconUrl?: string;
    isLoading: boolean;
    canGoBack: boolean;
    canGoForward: boolean;
    isAudible: boolean;
    isMuted: boolean;
    /** True when the pane has been put to sleep / discarded due to inactivity (defaults to `false`). */
    isSleeping?: boolean;
    /** Epoch timestamp (ms) when the pane was put to sleep, if sleeping. */
    sleptAt?: number;
    /** Epoch timestamp (ms) when the pane was last active/focused. */
    lastActiveAt?: number;
}
/** Patch accepted by `updatePaneMeta`. `faviconUrl: null` clears the favicon. */
export interface PaneMetaPatch {
    url?: string;
    title?: string;
    faviconUrl?: string | null;
    isLoading?: boolean;
    canGoBack?: boolean;
    canGoForward?: boolean;
    isAudible?: boolean;
    isMuted?: boolean;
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
    isSleeping: boolean;
    sleptAt?: number;
    lastActiveAt: number;
    isActive: boolean;
    rect: Rect;
    headerRect: Rect;
    contentRect: Rect;
    reservesTrafficLights: boolean;
}
/** State for a pane detached from the tiled split tree into a floating island. */
export interface FloatingPaneState {
    paneId: string;
    /** Tab the pane was floated from (used to scope non-pinned floating panes). */
    tabId: string;
    rect: Rect;
    /** Stacking order among floating panes (higher renders on top). */
    zIndex: number;
    /** True when the floating pane stays pinned above regular floating panes and across tabs. */
    alwaysOnTop: boolean;
}
export interface FloatingPaneSnapshot extends PaneSnapshot {
    /** Marks this pane as floating above the tiled workspace. */
    isFloating: true;
    /** Stacking order among floating panes (higher renders on top). */
    zIndex: number;
    /** True when the floating pane stays pinned above regular floating panes and across tabs. */
    alwaysOnTop: boolean;
    /** Mirrors `isActive`: true when this floating pane is currently focused. */
    focused: boolean;
    /** True when this floating pane can be closed. */
    canClose: boolean;
}
export interface GutterSnapshot {
    /**
     * Unambiguous gutter address `${nodePath}:${gutterIndex}`, e.g. `':0'`, `':1'`,
     * `'0:0'`, `'1.2:0'`. (`resizeGutter` also accepts legacy bare `nodePath` as index `0`.)
     */
    splitPath: string;
    direction: SplitDirection;
    /** 8 pt visual gutter between the two adjacent children. */
    rect: Rect;
    /** 14 pt hit target centred on the visual gutter. */
    hitRect: Rect;
    /** Local pair ratio `weights[i] / (weights[i] + weights[i + 1])` between the two adjacent siblings. */
    ratio: number;
}
/**
 * User-defined tab group identifier (defaults to `'WORK'`, `'READING'`, `'MEDIA'`,
 * plus any dynamically created groups).
 */
export type TabGroup = string;
/** Ordered sidebar tab group entry. */
export interface TabGroupState {
    id: TabGroup;
    name: string;
    collapsed: boolean;
}
export interface TabGroupSummary {
    id: TabGroup;
    name: string;
    collapsed: boolean;
    tabCount: number;
}
/** Window-level tab. `title` and `group` belong to the tab, not to a pane. */
export interface TabState {
    id: string;
    title: string;
    /** Explicit user-assigned tab title; when absent, `title` tracks the tab's panes automatically. */
    customTitle?: string;
    group: TabGroup;
    faviconUrl?: string;
    root: SplitTreeNode | null;
    activePaneId: string;
    /**
     * Per-tab MRU pane focus history ordered most-recent-first (`paneFocusOrder[0]`
     * is the most recently focused/opened pane in this tab). Optional for backward
     * compatibility with legacy callers and serialized `schemaVersion: 1` snapshots.
     */
    paneFocusOrder?: string[];
    /** True when the tab is pinned to the start of the tab list (defaults to `false`). */
    isPinned?: boolean;
}
export interface TabSummary {
    id: string;
    title: string;
    /** True when the tab has an explicit user-assigned custom title. */
    hasCustomTitle?: boolean;
    group: TabGroup;
    faviconUrl?: string;
    paneCount: number;
    isActive: boolean;
    isAudible: boolean;
    isPinned: boolean;
    sleepingPaneCount?: number;
}
/** Serializable pane metadata captured in the closed-history stack. */
export interface ClosedPaneSnapshot {
    url: string;
    title: string;
    faviconUrl?: string;
    isMuted: boolean;
}
/** Floating pane geometry captured when its owning tab closes. */
export interface ClosedFloatingPaneRecord {
    paneId: string;
    rect: Rect;
    zIndex: number;
    alwaysOnTop: boolean;
}
/** History entry for a closed tab (full split tree + floating panes + URLs). */
export interface ClosedTabEntry {
    kind: 'tab';
    tabId: string;
    title: string;
    customTitle?: string;
    group: TabGroup;
    faviconUrl?: string;
    tabIndex: number;
    root: SplitTreeNode | null;
    activePaneId: string;
    /** Preserved per-tab MRU pane focus order (most-recent-first) when the tab closed. */
    paneFocusOrder?: string[];
    isPinned?: boolean;
    panes: Readonly<Record<string, ClosedPaneSnapshot>>;
    floatingPanes: readonly ClosedFloatingPaneRecord[];
}
/** History entry for a closed pane (URL + title + originating tab/sibling context). */
export interface ClosedPaneEntry {
    kind: 'pane';
    paneId: string;
    tabId: string;
    tabGroup: TabGroup;
    pane: ClosedPaneSnapshot;
    wasFloating: boolean;
    floatingRect?: Rect;
    alwaysOnTop?: boolean;
    siblingPaneId?: string;
    splitDirection?: SplitDirection;
    splitSide?: 'first' | 'second';
    splitRatio?: number;
}
export type ClosedHistoryEntry = ClosedTabEntry | ClosedPaneEntry;
export interface WorkspaceState {
    tabBarMode: TabBarMode;
    /** Remembers top vs side so `⌘/` restores the last visible mode. */
    lastVisibleTabBarMode: VisibleTabBarMode;
    sidebarWidth: number;
    /** True when pane titlebars auto-hide and float over pages; false when pinned (defaults to true). */
    paneHeaderAutoHide?: boolean;
    /** Ordered user-defined sidebar tab groups (defaults to WORK, READING, MEDIA). */
    groups?: readonly TabGroupState[];
    tabs: readonly TabState[];
    activeTabId: string;
    panes: Readonly<Record<string, PaneState>>;
    /** Detached floating pane islands ordered by ascending `zIndex`. */
    floatingPanes: readonly FloatingPaneState[];
    activePaneId: string;
    nextTabSeq: number;
    nextPaneSeq: number;
    nextGroupSeq?: number;
    /** LIFO stack of recently closed tabs & panes (index 0 is most recent), bounded to 25. */
    closedHistory?: readonly ClosedHistoryEntry[];
    /** Temporary full-workspace zoom target (a tiled pane ID in the active tab), or `null`. */
    zoomedPaneId?: string | null;
    urlFocusRequestId?: number;
    commandBarOpen?: boolean;
}
export interface WorkspaceSnapshot {
    tabBarMode: TabBarMode;
    sidebarWidth: number;
    paneHeaderAutoHide: boolean;
    windowFocused: boolean;
    windowSize: Size;
    workspaceRect: Rect;
    topBarRect: Rect;
    sidebarRect: Rect;
    activeTabId: string;
    groups: TabGroupSummary[];
    /** Alias of `groups` for renderer bridge compatibility (`SideTabBar`). */
    tabGroups: TabGroupSummary[];
    tabs: TabSummary[];
    panes: PaneSnapshot[];
    /** Floating pane islands visible in the active workspace, sorted by ascending `zIndex`. */
    floatingPanes: FloatingPaneSnapshot[];
    gutters: GutterSnapshot[];
    activePaneId: string;
    /** Identifier of the currently zoomed tiled pane in the active tab, or `null`. */
    zoomedPaneId: string | null;
    canReopenClosed: boolean;
    urlFocusRequestId?: number;
    commandBarOpen?: boolean;
}
export interface DockTargetOption {
    kind: DropZoneKind;
    targetPaneId?: string;
    rect: Rect;
    active: boolean;
}
export interface ActiveDrop {
    kind: DropZoneKind;
    targetPaneId?: string;
    previewRect: Rect;
    remainderRect?: Rect;
    label: string;
}
export interface DragOverlaySnapshot {
    active: boolean;
    /** Distinguishes pane-header drags from link/URL drags. Absent or `'pane'` means pane drag. */
    dragKind?: DragKind;
    draggedPaneId: string;
    draggedTitle: string;
    draggedFaviconUrl?: string;
    /** Normalized `http:` or `https:` URL when `dragKind === 'link'` (empty during protected external dragover). */
    draggedUrl?: string;
    /** Source pane id for in-app link drags, or `null` for external drags from another app. */
    sourcePaneId?: string | null;
    sourceRect: Rect;
    sourceReflowLabel: string;
    pointer: Point;
    hoveredPaneId: string | null;
    targets: DockTargetOption[];
    activeDrop: ActiveDrop | null;
    shiftPressed: boolean;
    /** True while Option (⌥) is held to detach the dragged pane or open a link as a floating island. */
    altPressed?: boolean;
}
