/**
 * Versioned workspace persistence (serialization & defensive deserialization
 * with migration/recovery fallback).
 */
import type { Rect, SplitTreeNode, TabBarMode, TabGroup, VisibleTabBarMode, WorkspaceState } from './types.js';
export declare const WORKSPACE_SCHEMA_VERSION: 1;
export interface SerializedPane {
    id: string;
    url: string;
    title: string;
    faviconUrl?: string;
    isMuted: boolean;
}
export interface SerializedFloatingPane {
    paneId: string;
    tabId: string;
    rect: Rect;
    zIndex: number;
    alwaysOnTop: boolean;
}
export interface SerializedTab {
    id: string;
    title: string;
    customTitle?: string;
    group: TabGroup;
    faviconUrl?: string;
    root: SplitTreeNode | null;
    activePaneId: string;
    paneFocusOrder?: string[];
    isPinned?: boolean;
}
export interface SerializedTabGroup {
    id: TabGroup;
    name: string;
    collapsed: boolean;
}
export interface SerializedWorkspaceV1 {
    schemaVersion: typeof WORKSPACE_SCHEMA_VERSION;
    tabBarMode: TabBarMode;
    lastVisibleTabBarMode: VisibleTabBarMode;
    sidebarWidth: number;
    paneHeaderAutoHide: boolean;
    groups: SerializedTabGroup[];
    tabs: SerializedTab[];
    activeTabId: string;
    panes: Record<string, SerializedPane>;
    floatingPanes: SerializedFloatingPane[];
    activePaneId: string;
    nextTabSeq: number;
    nextPaneSeq: number;
    nextGroupSeq: number;
}
export type SerializedWorkspace = SerializedWorkspaceV1;
/**
 * Serializes a `WorkspaceState` into a versioned (`schemaVersion: 1`),
 * JSON-safe snapshot preserving layout trees, split ratios, floating panes,
 * active IDs, chrome settings, and dynamic tab groups.
 */
export declare function serializeWorkspace(state: WorkspaceState): SerializedWorkspace;
/**
 * Deserializes a workspace payload (either a JSON string or a parsed object)
 * into a validated, invariant-preserving `WorkspaceState`.
 *
 * Never throws: corrupt, partial, unversioned, or unsupported-version payloads
 * are defensively sanitized or fall back cleanly to `createInitialWorkspace()`.
 */
export declare function deserializeWorkspace(raw: unknown): WorkspaceState;
