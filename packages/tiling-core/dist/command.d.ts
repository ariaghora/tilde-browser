/**
 * Pure, zero-dependency fuzzy matching, URL/query classification, and
 * command palette ranking for Tilde.
 */
import type { WorkspaceState } from './types.js';
export type CommandOpenTarget = 'current' | 'split' | 'floating';
export type CommandActionId = 'toggle-tab-bar' | 'toggle-tab-bar-orientation' | 'float-active-pane' | 'dock-active-pane' | 'split-right' | 'split-down' | 'toggle-zoom-pane' | 'equalize-splits' | 'rotate-split' | 'toggle-pin-tab' | 'rename-tab' | 'duplicate-tab' | 'duplicate-pane' | 'toggle-pane-header-autohide' | 'new-tab' | 'focus-url' | 'reload-pane' | 'hard-reload-pane' | 'close-pane';
export type CommandGroupKey = 'open' | 'actions' | 'navigate';
export interface CommandHistoryEntry {
    url: string;
    title: string;
    faviconUrl?: string;
}
export interface CommandExecutionRequest {
    kind: 'pane' | 'tab' | 'action' | 'navigate' | 'search';
    paneId?: string;
    tabId?: string;
    actionId?: CommandActionId;
    input?: string;
    target?: CommandOpenTarget;
}
export interface FuzzyMatch {
    score: number;
    indices: number[];
}
export type FuzzyMatchResult = FuzzyMatch;
export interface TextSegment {
    text: string;
    highlighted: boolean;
}
export interface CommandItem {
    id: string;
    group: CommandGroupKey;
    title: string;
    subtitle?: string;
    badge?: string;
    meta?: string;
    shortcut?: string;
    faviconUrl?: string;
    matchIndices: number[];
    score: number;
    supportsOpenTargets?: boolean;
    request: CommandExecutionRequest;
}
export interface CommandGroup {
    key: CommandGroupKey;
    label: string;
    items: CommandItem[];
}
export interface RankCommandOptions {
    /** Force actions-only mode (equivalent to typing a leading `>`). */
    commandsOnly?: boolean;
    /** Whether pane titlebar auto-hide is currently enabled (shapes action label). */
    paneHeaderAutoHide?: boolean;
    maxOpenItems?: number;
    maxHistoryItems?: number;
}
export interface RankedCommandResult {
    query: string;
    normalizedQuery: string;
    commandsOnly: boolean;
    groups: CommandGroup[];
    items: CommandItem[];
}
/**
 * Pure, dependency-free fuzzy subsequence scorer tuned for command palettes.
 *
 * Favors prefix matches, word/path/camelCase boundaries, consecutive runs,
 * tighter spans, and shorter labels. Returns `null` if `query` is not a
 * case-insensitive subsequence of `text`.
 */
export declare function scoreFuzzyMatch(query: string, text: string): FuzzyMatch | null;
/** Alias for `scoreFuzzyMatch` matching the UI command palette API. */
export declare const fuzzyMatch: typeof scoreFuzzyMatch;
/** Splits `text` into highlighted and plain segments using matched character indices. */
export declare function splitHighlightSegments(text: string, indices: readonly number[]): TextSegment[];
/**
 * Classifies whether a user query looks like a directly navigable URL/host
 * rather than a free-form web search query.
 */
export declare function looksLikeNavigableUrl(input: string): boolean;
/**
 * Ranks and groups command palette items across open panes & tabs, workspace
 * actions, history entries, and fallback navigate/search items.
 *
 * Leading `>` switches into actions-only mode.
 */
export declare function rankCommandItems(state: WorkspaceState, query: string, history?: readonly CommandHistoryEntry[], options?: RankCommandOptions): RankedCommandResult;
