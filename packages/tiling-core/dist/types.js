"use strict";
/**
 * Canonical shared types for the Tilde Slice 1 tiling workspace and its IPC
 * snapshot contract.
 *
 * Hierarchy: Window > Tab > Pane. A tab holds a split tree whose leaves are
 * panes; panes never contain nested tabs.
 */
Object.defineProperty(exports, "__esModule", { value: true });
