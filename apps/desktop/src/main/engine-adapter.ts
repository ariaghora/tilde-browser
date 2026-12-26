/**
 * Workspace controller adapter.
 *
 * `WorkspaceController` is the thin seam between the Electron shell
 * (window-manager / pane-view-manager) and the tiling engine. Slice 1 ships
 * with a self-contained in-memory fallback (`createFallbackWorkspaceController`)
 * that implements tiling, gutters, tab bar modes and drag/docking snapshots.
 *
 * Integration pass: replace `createFallbackWorkspaceController` with an
 * adapter over `@tilde/tiling-core` that produces the same snapshots. Nothing
 * else in `apps/desktop/src/main` needs to change.
 */

import {
  BlankLinkTarget,
  DockTargetOption,
  DockDirection,
  DragActiveDrop,
  DragOverlaySnapshot,
  DropZoneKind,
  GutterSnapshot,
  LinkDragStartPayload,
  LinkDropPayload,
  PaneSnapshot,
  Point,
  Rect,
  SearchEnginePreset,
  SplitDirection,
  SwapDirection,
  TabBarMode,
  TabSummary,
  WorkspaceSnapshot,
} from '../shared/contract';
import {
  DEFAULT_SIDEBAR_WIDTH,
  DOCK_TARGET_SIZE,
  GUTTER_HIT_SIZE,
  GUTTER_SIZE,
  HEADER_HEIGHT,
  MIN_PANE_HEIGHT,
  MIN_PANE_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  TAB_BAR_HEIGHT,
  TILDE_TOKENS,
  WINDOW_INSET,
  type SplitTreeNode,
  type WorkspaceState,
} from '@tilde/tiling-core';
import { hostnameOf, normalizeAddressInput, type SearchUrlOptions } from './url';
import { createTilingCoreWorkspaceController } from './tiling-core-controller';

/** Visual metrics from design/browser-visuals.design.json. */
export const LAYOUT = {
  windowInset: WINDOW_INSET,
  gutter: GUTTER_SIZE,
  headerHeight: HEADER_HEIGHT,
  tabBarHeight: TAB_BAR_HEIGHT,
  sidebarWidth: DEFAULT_SIDEBAR_WIDTH,
  minSidebarWidth: SIDEBAR_MIN_WIDTH,
  maxSidebarWidth: SIDEBAR_MAX_WIDTH,
  islandRadius: TILDE_TOKENS.radius.island,
  windowRadius: TILDE_TOKENS.radius.window,
  minPaneWidth: MIN_PANE_WIDTH,
  minPaneHeight: MIN_PANE_HEIGHT,
  edgeDropThickness: DOCK_TARGET_SIZE,
  gutterHitPadding: GUTTER_HIT_SIZE - GUTTER_SIZE,
} as const;

const DEFAULT_HOME_URL = 'https://example.com';
const RATIO_MIN = 0.08;
const RATIO_MAX = 0.92;

export interface PaneMetadataPatch {
  url?: string;
  title?: string;
  faviconUrl?: string;
  isLoading?: boolean;
  canGoBack?: boolean;
  canGoForward?: boolean;
  isAudible?: boolean;
  isMuted?: boolean;
}

export interface OpenWorkspaceTarget {
  kind: 'open-pane' | 'open-tab';
  paneId?: string;
  tabId?: string;
  url: string;
  title: string;
  faviconUrl?: string;
  group?: string;
  isFloating?: boolean;
  isActive?: boolean;
}

export interface TransferredPanePayload {
  id: string;
  url: string;
  title: string;
  faviconUrl?: string;
  isMuted?: boolean;
  wasFloating?: boolean;
}

export interface TransferredFloatingPaneEntry {
  paneId: string;
  rect: Rect;
  zIndex: number;
  alwaysOnTop: boolean;
}

export interface TransferredTabPayload {
  title: string;
  customTitle?: string;
  group: string;
  faviconUrl?: string;
  root: SplitTreeNode | null;
  activePaneId: string;
  paneFocusOrder?: string[];
  panes: Record<string, TransferredPanePayload>;
  floatingPanes: TransferredFloatingPaneEntry[];
}

export interface WorkspaceSearchSettings {
  searchEngine?: SearchEnginePreset;
  customSearchUrl?: string;
  newPaneUrl?: string;
  blankLinkTarget?: BlankLinkTarget;
}

export interface ResolvedWorkspaceSearchSettings {
  searchEngine: SearchEnginePreset;
  customSearchUrl: string;
  newPaneUrl: string;
  blankLinkTarget: BlankLinkTarget;
}

export interface WorkspaceControllerOptions {
  /** URL used by a fresh tab when none is supplied. */
  initialUrl?: string;
  /** Optional pre-hydrated `@tilde/tiling-core` workspace state restored from disk. */
  initialState?: WorkspaceState;
  /** Invoked whenever persisted workspace state mutates (drives debounced saves). */
  onStatePersist?: (state: WorkspaceState) => void;
  /** Optional initial search/navigation defaults from `SettingsStore`. */
  searchSettings?: WorkspaceSearchSettings;
}

/**
 * The controller owns tab/pane metadata, layout geometry, active focus and
 * drag/docking state. It is purely synchronous and side-effect free with
 * respect to Electron: subscribers (window-manager) push snapshots to views.
 */
export interface WorkspaceController {
  readonly kind: string;

  getSnapshot(): WorkspaceSnapshot;
  subscribe(listener: (snapshot: WorkspaceSnapshot) => void): () => void;
  subscribeDrag(listener: (state: DragOverlaySnapshot | null) => void): () => void;
  getAllPaneIds(): string[];
  getWorkspaceState?(): WorkspaceState;
  getPaneIdsForTab?(tabId: string): string[];
  getTabIdForPane?(paneId: string): string | null;
  getAllOpenTargets?(): OpenWorkspaceTarget[];

  setWindowSize(size: { width: number; height: number }): void;
  setWindowFocused(focused: boolean): void;

  createTab(options?: { url?: string; group?: string }): string;
  selectTab(tabId: string): void;
  cycleTab(delta: 1 | -1): void;
  selectTabByIndex(index: number): void;
  closeTab(tabId?: string, options?: { force?: boolean } | boolean): void;
  reopenLastClosed(): boolean;
  setTabPinned(tabId: string, pinned: boolean): void;
  renameTab(tabId: string, title: string): void;
  duplicateTab(tabId?: string): string | null;
  toggleTabBar(): void;
  toggleTabBarOrientation(): void;
  setTabBarMode(mode: TabBarMode): void;
  resizeSidebar(width: number): void;
  setPaneHeaderAutoHide(enabled: boolean): void;
  togglePaneHeaderAutoHide(): void;
  isPaneHeaderAutoHide(): boolean;
  createTabGroup(name: string): void;
  renameTabGroup(oldNameOrId: string, newName: string): void;
  deleteTabGroup(groupNameOrId: string): void;
  toggleTabGroupCollapsed(groupNameOrId: string, collapsed?: boolean): void;
  moveTabToGroup(tabId: string, groupNameOrId: string, beforeTabId?: string): void;
  reorderTabGroups(orderedIds: string[]): void;

  focusPane(paneId: string): void;
  focusPaneInDirection(direction: SwapDirection | DockDirection): void;
  navigatePane(paneId: string, input: string): void;
  splitPane(paneId: string, direction: DockDirection, url?: string): string | null;
  duplicatePane(paneId?: string): string | null;
  closePane(paneId: string): void;
  resizeGutter(splitPath: string, deltaPx: number): void;
  requestUrlBarFocus(paneId: string): void;
  toggleZoomPane(paneId?: string): void;
  equalizeSplits(tabId?: string): void;
  rotateSplit(paneId?: string): void;
  swapPane(direction: SwapDirection, paneId?: string): void;
  sleepPane(paneId: string): void;
  wakePane(paneId: string): void;
  setSearchSettings(settings: WorkspaceSearchSettings): void;
  getSearchSettings?(): ResolvedWorkspaceSearchSettings;

  updatePaneMetadata(paneId: string, patch: PaneMetadataPatch): void;

  floatPane(paneId: string, rect?: Rect): void;
  dockFloatingPane(paneId: string, targetPaneId?: string, direction?: DockDirection): void;
  moveFloatingPane(paneId: string, x: number, y: number): void;
  resizeFloatingPane(paneId: string, rect: Rect): void;
  focusFloatingPane(paneId: string): void;
  setFloatingPaneAlwaysOnTop(paneId: string, alwaysOnTop: boolean): void;
  createFloatingPane(url?: string, rect?: Rect, title?: string): string | null;
  setCommandBarOpen(open: boolean): void;

  beginPaneDrag(paneId: string, pointerX: number, pointerY: number): DragOverlaySnapshot | null;
  updatePaneDrag(
    pointerX: number,
    pointerY: number,
    shiftPressed: boolean,
    altPressed?: boolean,
  ): DragOverlaySnapshot | null;
  endPaneDrag(commit: boolean): boolean;
  cancelPaneDrag(): void;
  getDragState(): DragOverlaySnapshot | null;

  beginLinkDrag(
    input: LinkDragStartPayload & { sourcePaneId?: string | null },
  ): DragOverlaySnapshot | null;
  updateLinkDrag(
    pointerX: number,
    pointerY: number,
    altPressed?: boolean,
  ): DragOverlaySnapshot | null;
  endLinkDrag(commit: boolean, payload?: LinkDropPayload): boolean;
  cancelLinkDrag(): void;

  /** Cross-window tab & pane transfer operations. */
  exportTabTransfer?(tabId: string): TransferredTabPayload | null;
  importTabTransfer?(
    payload: TransferredTabPayload,
    options?: { groupName?: string; beforeTabId?: string },
  ): string | null;
  removeTabForTransfer?(tabId: string): { removed: boolean; emptyWindow: boolean };
  exportPaneTransfer?(paneId: string): TransferredPanePayload | null;
  removePaneForTransfer?(paneId: string): { removed: boolean; emptyWindow: boolean };
  previewExternalPaneDrop?(input: {
    paneId: string;
    title: string;
    url: string;
    faviconUrl?: string;
    pointerX: number;
    pointerY: number;
    altPressed?: boolean;
  }): DragOverlaySnapshot | null;
  clearExternalPaneDrop?(): void;
  commitExternalPaneDrop?(
    payload: TransferredPanePayload,
    pointerX: number,
    pointerY: number,
    altPressed?: boolean,
  ): string | null;
}

interface PaneState {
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
}

type LayoutNode =
  | { kind: 'pane'; paneId: string }
  | {
      kind: 'split';
      id: string;
      direction: SplitDirection;
      children: LayoutNode[];
      weights: number[];
    };

interface TabState {
  id: string;
  customTitle?: string;
  group: string;
  layout: LayoutNode;
  activePaneId: string;
  paneFocusOrder: string[];
  pinned: boolean;
}

interface ComputedLayout {
  order: string[];
  rects: Map<string, Rect>;
  gutters: GutterSnapshot[];
}

interface PaneHitTarget {
  paneId: string;
  title: string;
  rect: Rect;
}

interface DragSession {
  paneId: string;
  sourceTabId: string;
  sourceRect: Rect;
  sourceTitle: string;
  sourceFaviconUrl?: string;
  sourceReflowLabel: string;
  contentArea: Rect;
  sourceContainsOnlyPane: boolean;
  targets: DockTargetOption[];
  paneTargets: PaneHitTarget[];
  edgeRects: Partial<Record<DropZoneKind, Rect>>;
  edgeThreshold: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function zeroRectAt(x: number, y: number): Rect {
  return { x, y, width: 0, height: 0 };
}

function pointInRect(p: Point, r: Rect): boolean {
  return p.x >= r.x && p.x <= r.x + r.width && p.y >= r.y && p.y <= r.y + r.height;
}

function leaf(paneId: string): LayoutNode {
  return { kind: 'pane', paneId };
}

function collectLeafIds(node: LayoutNode, out: string[] = []): string[] {
  if (node.kind === 'pane') {
    out.push(node.paneId);
  } else {
    for (const child of node.children) {
      collectLeafIds(child, out);
    }
  }
  return out;
}

function firstLeafId(node: LayoutNode): string {
  let current: LayoutNode = node;
  while (current.kind === 'split') current = current.children[0]!;
  return current.paneId;
}

function uniformLayoutWeights(count: number): number[] {
  if (count <= 0) return [];
  const w = 1 / count;
  return Array.from({ length: count }, () => w);
}

function normalizeLayoutWeights(weights: readonly number[], count: number): number[] {
  if (count <= 0) return [];
  if (weights.length !== count) return uniformLayoutWeights(count);
  let sum = 0;
  for (const w of weights) {
    if (!Number.isFinite(w) || w <= 0) return uniformLayoutWeights(count);
    sum += w;
  }
  if (!Number.isFinite(sum) || sum <= 0) return uniformLayoutWeights(count);
  return weights.map((w) => w / sum);
}

function normalizeLayoutNode(node: LayoutNode): LayoutNode | null {
  if (node.kind === 'pane') return node;
  const baseWeights = normalizeLayoutWeights(node.weights, node.children.length);
  const flatChildren: LayoutNode[] = [];
  const flatWeights: number[] = [];
  for (let i = 0; i < node.children.length; i += 1) {
    const child = normalizeLayoutNode(node.children[i]!);
    if (!child) continue;
    const slotWeight = baseWeights[i]!;
    if (child.kind === 'split' && child.direction === node.direction) {
      const childWeights = normalizeLayoutWeights(child.weights, child.children.length);
      for (let j = 0; j < child.children.length; j += 1) {
        flatChildren.push(child.children[j]!);
        flatWeights.push(slotWeight * childWeights[j]!);
      }
    } else {
      flatChildren.push(child);
      flatWeights.push(slotWeight);
    }
  }
  if (flatChildren.length === 0) return null;
  if (flatChildren.length === 1) return flatChildren[0]!;
  return {
    ...node,
    children: flatChildren,
    weights: normalizeLayoutWeights(flatWeights, flatChildren.length),
  };
}

function splitLeafWithNewPane(
  node: LayoutNode,
  targetPaneId: string,
  direction: SplitDirection,
  newPaneId: string,
  newFirst: boolean,
  makeSplitId: () => string,
): { node: LayoutNode; found: boolean } {
  if (node.kind === 'pane') {
    if (node.paneId !== targetPaneId) return { node, found: false };
    const newLeaf = leaf(newPaneId);
    return {
      found: true,
      node: {
        kind: 'split',
        id: makeSplitId(),
        direction,
        children: newFirst ? [newLeaf, node] : [node, newLeaf],
        weights: [0.5, 0.5],
      },
    };
  }
  if (node.direction === direction) {
    const directIdx = node.children.findIndex(
      (child) => child.kind === 'pane' && child.paneId === targetPaneId,
    );
    if (directIdx !== -1) {
      const insertAt = newFirst ? directIdx : directIdx + 1;
      const nextChildren = [
        ...node.children.slice(0, insertAt),
        leaf(newPaneId),
        ...node.children.slice(insertAt),
      ];
      return {
        found: true,
        node: {
          ...node,
          children: nextChildren,
          weights: uniformLayoutWeights(nextChildren.length),
        },
      };
    }
  }
  for (let i = 0; i < node.children.length; i += 1) {
    const res = splitLeafWithNewPane(
      node.children[i]!,
      targetPaneId,
      direction,
      newPaneId,
      newFirst,
      makeSplitId,
    );
    if (res.found) {
      const nextChildren = [...node.children];
      nextChildren[i] = res.node;
      return { found: true, node: { ...node, children: nextChildren } };
    }
  }
  return { node, found: false };
}

function insertLeafAtEdgeLayout(
  root: LayoutNode,
  newPaneId: string,
  direction: SplitDirection,
  newFirst: boolean,
  makeSplitId: () => string,
): LayoutNode {
  const newLeaf = leaf(newPaneId);
  if (root.kind === 'split' && root.direction === direction) {
    const nextChildren = newFirst ? [newLeaf, ...root.children] : [...root.children, newLeaf];
    return {
      ...root,
      children: nextChildren,
      weights: uniformLayoutWeights(nextChildren.length),
    };
  }
  return {
    kind: 'split',
    id: makeSplitId(),
    direction,
    children: newFirst ? [newLeaf, root] : [root, newLeaf],
    weights: [0.5, 0.5],
  };
}

function removeLeaf(node: LayoutNode, paneId: string): { node: LayoutNode | null; removed: boolean } {
  if (node.kind === 'pane') {
    if (node.paneId === paneId) return { node: null, removed: true };
    return { node, removed: false };
  }
  for (let i = 0; i < node.children.length; i += 1) {
    const res = removeLeaf(node.children[i]!, paneId);
    if (!res.removed) continue;
    if (res.node === null) {
      const remaining = node.children.filter((_, idx) => idx !== i);
      if (remaining.length === 0) return { node: null, removed: true };
      if (remaining.length === 1) return { node: remaining[0]!, removed: true };
      return {
        node: {
          ...node,
          children: remaining,
          weights: uniformLayoutWeights(remaining.length),
        },
        removed: true,
      };
    }
    if (res.node.kind === 'split' && res.node.direction === node.direction) {
      const flatChildren = [
        ...node.children.slice(0, i),
        ...res.node.children,
        ...node.children.slice(i + 1),
      ];
      return {
        node: {
          ...node,
          children: flatChildren,
          weights: uniformLayoutWeights(flatChildren.length),
        },
        removed: true,
      };
    }
    const nextChildren = [...node.children];
    nextChildren[i] = res.node;
    return { node: { ...node, children: nextChildren }, removed: true };
  }
  return { node, removed: false };
}

function remapLeaf(node: LayoutNode, fromPaneId: string, toPaneId: string): LayoutNode {
  if (node.kind === 'pane') {
    return node.paneId === fromPaneId ? leaf(toPaneId) : node;
  }
  return {
    ...node,
    children: node.children.map((child) => remapLeaf(child, fromPaneId, toPaneId)),
  };
}

function swapLeaves(node: LayoutNode, a: string, b: string): LayoutNode {
  if (node.kind === 'pane') {
    if (node.paneId === a) return leaf(b);
    if (node.paneId === b) return leaf(a);
    return node;
  }
  return { ...node, children: node.children.map((child) => swapLeaves(child, a, b)) };
}

function parseFallbackGutterPath(splitPath: string): { splitId: string; gutterIndex: number } {
  const colonIdx = splitPath.lastIndexOf(':');
  if (colonIdx !== -1) {
    const idxStr = splitPath.slice(colonIdx + 1);
    if (/^\d+$/.test(idxStr)) {
      return { splitId: splitPath.slice(0, colonIdx), gutterIndex: Number(idxStr) };
    }
  }
  return { splitId: splitPath, gutterIndex: 0 };
}

function minExtentOfLayout(node: LayoutNode, axis: SplitDirection, gutter: number): number {
  if (node.kind === 'pane') {
    return axis === 'horizontal' ? MIN_PANE_WIDTH : MIN_PANE_HEIGHT;
  }
  if (node.direction === axis) {
    let total = (node.children.length - 1) * gutter;
    for (const child of node.children) {
      total += minExtentOfLayout(child, axis, gutter);
    }
    return total;
  }
  let max = 0;
  for (const child of node.children) {
    max = Math.max(max, minExtentOfLayout(child, axis, gutter));
  }
  return max;
}

function resizeSplitGutter(
  node: LayoutNode,
  rect: Rect,
  splitId: string,
  gutterIndex: number,
  deltaPx: number,
  gutter: number,
): { node: LayoutNode; found: boolean } {
  if (node.kind === 'pane') return { node, found: false };
  const count = node.children.length;
  const normWeights = normalizeLayoutWeights(node.weights, count);
  if (node.id === splitId) {
    if (gutterIndex < 0 || gutterIndex >= count - 1) return { node, found: false };
    const extent = node.direction === 'horizontal' ? rect.width : rect.height;
    const available = extent - (count - 1) * gutter;
    if (available <= 0) return { node, found: false };
    const leftW = normWeights[gutterIndex]!;
    const rightW = normWeights[gutterIndex + 1]!;
    const pairSum = leftW + rightW;
    const minLeft = minExtentOfLayout(node.children[gutterIndex]!, node.direction, gutter);
    const minRight = minExtentOfLayout(node.children[gutterIndex + 1]!, node.direction, gutter);
    const minLeftW = Math.min(pairSum * RATIO_MAX, Math.max(pairSum * RATIO_MIN, minLeft / available));
    const maxLeftW = Math.max(minLeftW, pairSum - Math.max(pairSum * RATIO_MIN, minRight / available));
    const nextLeft = clamp(leftW + deltaPx / available, minLeftW, maxLeftW);
    const nextRight = pairSum - nextLeft;
    const nextWeights = [...normWeights];
    nextWeights[gutterIndex] = nextLeft;
    nextWeights[gutterIndex + 1] = nextRight;
    return {
      found: true,
      node: { ...node, weights: normalizeLayoutWeights(nextWeights, count) },
    };
  }
  const childRects = computeFallbackChildRects(rect, node.direction, normWeights, gutter).children;
  for (let i = 0; i < count; i += 1) {
    const res = resizeSplitGutter(
      node.children[i]!,
      childRects[i]!,
      splitId,
      gutterIndex,
      deltaPx,
      gutter,
    );
    if (res.found) {
      const nextChildren = [...node.children];
      nextChildren[i] = res.node;
      return { found: true, node: { ...node, children: nextChildren } };
    }
  }
  return { node, found: false };
}

function equalizeLayout(node: LayoutNode): LayoutNode {
  if (node.kind === 'pane') return node;
  const normalized = normalizeLayoutNode(node);
  if (!normalized || normalized.kind === 'pane') return normalized ?? node;
  const children = normalized.children.map((child) => equalizeLayout(child));
  return {
    ...normalized,
    children,
    weights: uniformLayoutWeights(children.length),
  };
}

function rotateParentSplit(
  node: LayoutNode,
  paneId: string,
): { node: LayoutNode; found: boolean } {
  if (node.kind === 'pane') return { node, found: false };
  if (
    node.children.some((child) => child.kind === 'pane' && child.paneId === paneId)
  ) {
    const nextDirection: SplitDirection =
      node.direction === 'horizontal' ? 'vertical' : 'horizontal';
    const flipped: LayoutNode = { ...node, direction: nextDirection };
    return { node: normalizeLayoutNode(flipped) ?? flipped, found: true };
  }
  for (let i = 0; i < node.children.length; i += 1) {
    const res = rotateParentSplit(node.children[i]!, paneId);
    if (res.found) {
      const nextChildren = [...node.children];
      nextChildren[i] = res.node;
      const updated: LayoutNode = { ...node, children: nextChildren };
      return { node: normalizeLayoutNode(updated) ?? updated, found: true };
    }
  }
  return { node, found: false };
}

function cloneLayoutWithMap(
  node: LayoutNode,
  idMap: ReadonlyMap<string, string>,
  makeSplitId: () => string,
): LayoutNode {
  if (node.kind === 'pane') {
    return leaf(idMap.get(node.paneId) ?? node.paneId);
  }
  return {
    kind: 'split',
    id: makeSplitId(),
    direction: node.direction,
    children: node.children.map((child) => cloneLayoutWithMap(child, idMap, makeSplitId)),
    weights: [...node.weights],
  };
}

function computeFallbackChildRects(
  rect: Rect,
  direction: SplitDirection,
  weights: readonly number[],
  gutter: number,
): { children: Rect[]; gutters: Rect[] } {
  const count = weights.length;
  const total = Math.max(0, Math.round(direction === 'horizontal' ? rect.width : rect.height));
  const usable = Math.max(0, total - (count - 1) * gutter);
  const norm = normalizeLayoutWeights(weights, count);
  const children: Rect[] = [];
  const gutters: Rect[] = [];
  let prevBoundary = 0;
  let cumulative = 0;
  let cursor = direction === 'horizontal' ? rect.x : rect.y;
  for (let i = 0; i < count; i += 1) {
    let length: number;
    if (i === count - 1) {
      length = Math.max(0, usable - prevBoundary);
    } else {
      cumulative += norm[i]!;
      const boundary = Math.min(usable, Math.max(prevBoundary, Math.round(usable * cumulative)));
      length = boundary - prevBoundary;
      prevBoundary = boundary;
    }
    if (direction === 'horizontal') {
      children.push({ x: cursor, y: rect.y, width: length, height: rect.height });
      cursor += length;
      if (i < count - 1) {
        gutters.push({ x: cursor, y: rect.y, width: gutter, height: rect.height });
        cursor += gutter;
      }
    } else {
      children.push({ x: rect.x, y: cursor, width: rect.width, height: length });
      cursor += length;
      if (i < count - 1) {
        gutters.push({ x: rect.x, y: cursor, width: rect.width, height: gutter });
        cursor += gutter;
      }
    }
  }
  return { children, gutters };
}

function computeLayout(root: LayoutNode, area: Rect, gutter: number): ComputedLayout {
  const result: ComputedLayout = { order: [], rects: new Map(), gutters: [] };

  const walk = (node: LayoutNode, rect: Rect): void => {
    if (node.kind === 'pane') {
      result.order.push(node.paneId);
      result.rects.set(node.paneId, rect);
      return;
    }
    const norm = normalizeLayoutWeights(node.weights, node.children.length);
    const split = computeFallbackChildRects(rect, node.direction, norm, gutter);
    for (let i = 0; i < split.gutters.length; i += 1) {
      const gutterRect = split.gutters[i]!;
      const pairSum = norm[i]! + norm[i + 1]!;
      const localRatio = pairSum > 0 ? norm[i]! / pairSum : 0.5;
      const hitRect: Rect =
        node.direction === 'horizontal'
          ? {
              x: gutterRect.x - LAYOUT.gutterHitPadding / 2,
              y: gutterRect.y,
              width: gutter + LAYOUT.gutterHitPadding,
              height: gutterRect.height,
            }
          : {
              x: gutterRect.x,
              y: gutterRect.y - LAYOUT.gutterHitPadding / 2,
              width: gutterRect.width,
              height: gutter + LAYOUT.gutterHitPadding,
            };
      result.gutters.push({
        splitPath: `${node.id}:${i}`,
        direction: node.direction,
        rect: gutterRect,
        hitRect,
        ratio: localRatio,
      });
    }
    for (let i = 0; i < node.children.length; i += 1) {
      walk(node.children[i]!, split.children[i]!);
    }
  };

  walk(root, area);
  return result;
}

function defaultPaneTitle(url: string): string {
  if (!url || url.startsWith('about:')) return 'New Tab';
  return hostnameOf(url) || 'New Tab';
}

/** Half-split geometry helper used for drop previews. */
function halfRects(
  rect: Rect,
  direction: SplitDirection,
  gutter: number,
  previewFirst: boolean,
): { previewRect: Rect; remainderRect: Rect } {
  if (direction === 'horizontal') {
    const half = Math.max(0, (rect.width - gutter) / 2);
    const first: Rect = { x: rect.x, y: rect.y, width: half, height: rect.height };
    const second: Rect = {
      x: rect.x + half + gutter,
      y: rect.y,
      width: Math.max(0, rect.width - half - gutter),
      height: rect.height,
    };
    return previewFirst ? { previewRect: first, remainderRect: second } : { previewRect: second, remainderRect: first };
  }
  const half = Math.max(0, (rect.height - gutter) / 2);
  const first: Rect = { x: rect.x, y: rect.y, width: rect.width, height: half };
  const second: Rect = {
    x: rect.x,
    y: rect.y + half + gutter,
    width: rect.width,
    height: Math.max(0, rect.height - half - gutter),
  };
  return previewFirst ? { previewRect: first, remainderRect: second } : { previewRect: second, remainderRect: first };
}

function dockLabel(side: 'left' | 'right' | 'top' | 'bottom', targetTitle: string | null): string {
  const sideLabel = side[0].toUpperCase() + side.slice(1);
  return targetTitle ? `Dock ${sideLabel} of ${targetTitle}` : `Dock to workspace ${sideLabel.toLowerCase()}`;
}

class FallbackWorkspaceController implements WorkspaceController {
  readonly kind = 'fallback-in-memory';

  private readonly initialUrl: string;
  private windowSize = { width: 1440, height: 900 };
  private windowFocused = true;
  private tabBarMode: TabBarMode = 'hidden';
  private lastVisibleTabBarMode: 'top' | 'side' = 'top';
  private sidebarWidth: number = LAYOUT.sidebarWidth;

  private tabs: TabState[] = [];
  private activeTabId = '';
  private readonly panes = new Map<string, PaneState>();
  private urlFocusRequestId: string | undefined;
  private zoomedPaneId: string | null = null;
  private searchSettings: ResolvedWorkspaceSearchSettings = {
    searchEngine: 'google',
    customSearchUrl: '',
    newPaneUrl: '',
    blankLinkTarget: 'split',
  };

  private tabCounter = 0;
  private paneCounter = 0;
  private splitCounter = 0;
  private urlFocusCounter = 0;

  private readonly listeners = new Set<(snapshot: WorkspaceSnapshot) => void>();
  private readonly dragListeners = new Set<(state: DragOverlaySnapshot | null) => void>();

  private dragSession: DragSession | null = null;
  private dragSnapshot: DragOverlaySnapshot | null = null;

  constructor(options: WorkspaceControllerOptions = {}) {
    if (options.searchSettings) {
      this.setSearchSettings(options.searchSettings);
    }
    this.initialUrl = options.initialUrl ?? DEFAULT_HOME_URL;
    this.createTabInternal(this.initialUrl);
  }

  // ---------------------------------------------------------------- ids/util

  private searchUrlOptions(): SearchUrlOptions {
    return {
      searchEngine: this.searchSettings.searchEngine,
      customSearchUrl: this.searchSettings.customSearchUrl,
    };
  }

  private normalizeInput(input: string): string {
    return normalizeAddressInput(input, this.searchUrlOptions());
  }

  private defaultNewPaneUrl(): string {
    const configured = this.searchSettings.newPaneUrl.trim();
    if (configured) {
      return this.normalizeInput(configured);
    }
    return this.initialUrl;
  }

  private nextTabId(): string {
    this.tabCounter += 1;
    return `tab-${this.tabCounter}`;
  }

  private nextPaneId(): string {
    this.paneCounter += 1;
    return `pane-${this.paneCounter}`;
  }

  private nextSplitId(): string {
    this.splitCounter += 1;
    return `split-${this.splitCounter}`;
  }

  private activeTab(): TabState | undefined {
    return this.tabs.find((tab) => tab.id === this.activeTabId) ?? this.tabs[0];
  }

  private findTabOfPane(paneId: string): TabState | undefined {
    return this.tabs.find((tab) => collectLeafIds(tab.layout).includes(paneId));
  }

  private recordTabFocus(tab: TabState, paneId: string): void {
    if (!paneId) return;
    tab.paneFocusOrder = [paneId, ...tab.paneFocusOrder.filter((id) => id !== paneId)];
  }

  private pickNextTabPane(tab: TabState): string {
    const ids = collectLeafIds(tab.layout);
    const valid = new Set(ids);
    tab.paneFocusOrder = tab.paneFocusOrder.filter((id) => valid.has(id));
    const next = tab.paneFocusOrder[0] ?? ids[ids.length - 1] ?? '';
    if (next) {
      this.recordTabFocus(tab, next);
    }
    return next;
  }

  private makePane(url: string, title?: string, faviconUrl?: string): PaneState {
    const id = this.nextPaneId();
    const state: PaneState = {
      id,
      url,
      title: title ?? defaultPaneTitle(url),
      faviconUrl,
      isLoading: false,
      canGoBack: false,
      canGoForward: false,
      isAudible: false,
      isMuted: false,
      isSleeping: false,
    };
    this.panes.set(id, state);
    return state;
  }

  private createTabInternal(url: string): TabState {
    const payload = url.trim() ? this.normalizeInput(url) : this.defaultNewPaneUrl();
    const pane = this.makePane(payload);
    const tab: TabState = {
      id: this.nextTabId(),
      group: 'default',
      layout: leaf(pane.id),
      activePaneId: pane.id,
      paneFocusOrder: [pane.id],
      pinned: false,
    };
    this.tabs.push(tab);
    this.activeTabId = tab.id;
    this.zoomedPaneId = null;
    return tab;
  }

  private emit(): void {
    if (this.listeners.size === 0) return;
    const snapshot = this.getSnapshot();
    for (const listener of [...this.listeners]) listener(snapshot);
  }

  private emitDrag(): void {
    if (this.dragListeners.size === 0) return;
    const state = this.dragSnapshot;
    for (const listener of [...this.dragListeners]) listener(state);
  }

  // ------------------------------------------------------------- subscription

  subscribe(listener: (snapshot: WorkspaceSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  subscribeDrag(listener: (state: DragOverlaySnapshot | null) => void): () => void {
    this.dragListeners.add(listener);
    return () => {
      this.dragListeners.delete(listener);
    };
  }

  getAllPaneIds(): string[] {
    return [...this.panes.keys()];
  }

  // ---------------------------------------------------------------- snapshots

  getSnapshot(): WorkspaceSnapshot {
    const windowSize = { ...this.windowSize };
    const workspaceRect: Rect = {
      x: LAYOUT.windowInset,
      y: LAYOUT.windowInset,
      width: Math.max(0, windowSize.width - LAYOUT.windowInset * 2),
      height: Math.max(0, windowSize.height - LAYOUT.windowInset * 2),
    };

    const sidebarWidth = clamp(this.sidebarWidth, LAYOUT.minSidebarWidth, LAYOUT.maxSidebarWidth);
    const topBarRect: Rect =
      this.tabBarMode === 'top'
        ? { x: workspaceRect.x, y: workspaceRect.y, width: workspaceRect.width, height: LAYOUT.tabBarHeight }
        : zeroRectAt(workspaceRect.x, workspaceRect.y);
    const sidebarRect: Rect =
      this.tabBarMode === 'side'
        ? { x: workspaceRect.x, y: workspaceRect.y, width: sidebarWidth, height: workspaceRect.height }
        : zeroRectAt(workspaceRect.x, workspaceRect.y);

    const contentArea = this.contentAreaFor(workspaceRect, sidebarWidth);

    const activeTab = this.activeTab();
    const derivePaneTitle = (pane: PaneState | undefined): string | null => {
      if (!pane) return null;
      const trimmed = pane.title.replace(/\s+/g, ' ').trim();
      if (trimmed && trimmed.toLowerCase() !== 'about:blank' && trimmed.toLowerCase() !== 'new tab') {
        return trimmed;
      }
      if (pane.url && pane.url.toLowerCase() !== 'about:blank') {
        const host = hostnameOf(pane.url);
        if (host) return host;
      }
      return null;
    };
    const tabs: TabSummary[] = this.tabs.map((tab) => {
      const ids = collectLeafIds(tab.layout);
      const activePane = this.panes.get(tab.activePaneId) ?? this.panes.get(ids[0] ?? '');
      const isAudible = ids.some((id) => this.panes.get(id)?.isAudible === true);
      const sleepingPaneCount = ids.reduce(
        (count, id) => count + (this.panes.get(id)?.isSleeping === true ? 1 : 0),
        0,
      );
      const customTitle = tab.customTitle?.trim() || '';
      let title = customTitle;
      if (!title) {
        title = derivePaneTitle(activePane) ?? '';
        if (!title) {
          for (const id of ids) {
            const candidate = derivePaneTitle(this.panes.get(id));
            if (candidate) {
              title = candidate;
              break;
            }
          }
        }
        if (!title) title = 'New Tab';
      }
      const summary: TabSummary = {
        id: tab.id,
        title,
        ...(customTitle ? { hasCustomTitle: true } : {}),
        group: tab.group,
        paneCount: ids.length,
        isActive: tab.id === this.activeTabId,
        isAudible,
        pinned: tab.pinned,
        sleepingPaneCount,
      };
      if (activePane?.faviconUrl) summary.faviconUrl = activePane.faviconUrl;
      return summary;
    });

    const panes: PaneSnapshot[] = [];
    let gutters: GutterSnapshot[] = [];
    let activePaneId = '';
    let effectiveZoomedPaneId: string | null = null;

    if (activeTab) {
      const computed = computeLayout(activeTab.layout, contentArea, LAYOUT.gutter);
      const ids = computed.order.length > 0 ? computed.order : collectLeafIds(activeTab.layout);
      const fallbackActive = ids[0] ?? activeTab.activePaneId;
      activePaneId = ids.includes(activeTab.activePaneId) ? activeTab.activePaneId : fallbackActive;
      activeTab.activePaneId = activePaneId;
      if (this.zoomedPaneId && ids.includes(this.zoomedPaneId)) {
        effectiveZoomedPaneId = this.zoomedPaneId;
      }
      gutters = effectiveZoomedPaneId ? [] : computed.gutters;
      const renderOrder = effectiveZoomedPaneId ? [effectiveZoomedPaneId] : computed.order;

      for (const paneId of renderOrder) {
        const pane = this.panes.get(paneId);
        if (!pane) continue;
        const rect =
          effectiveZoomedPaneId === paneId
            ? { ...contentArea }
            : (computed.rects.get(paneId) ?? zeroRectAt(contentArea.x, contentArea.y));
        const headerHeight = Math.min(LAYOUT.headerHeight, rect.height);
        const headerRect: Rect = { x: rect.x, y: rect.y, width: rect.width, height: headerHeight };
        const contentRect: Rect = {
          x: rect.x,
          y: rect.y + headerHeight,
          width: rect.width,
          height: Math.max(0, rect.height - headerHeight),
        };
        const atTopLeft = Math.abs(rect.x - workspaceRect.x) < 1 && Math.abs(rect.y - workspaceRect.y) < 1;
        const snapshot: PaneSnapshot = {
          id: pane.id,
          url: pane.url,
          title: pane.title,
          isLoading: pane.isLoading,
          canGoBack: pane.canGoBack,
          canGoForward: pane.canGoForward,
          isAudible: pane.isAudible,
          isMuted: pane.isMuted,
          isSleeping: pane.isSleeping,
          ...(pane.isSleeping && pane.sleptAt !== undefined ? { sleptAt: pane.sleptAt } : {}),
          isZoomed: effectiveZoomedPaneId !== null && paneId === effectiveZoomedPaneId,
          isActive: paneId === activePaneId,
          rect,
          headerRect,
          contentRect,
          reservesTrafficLights: this.tabBarMode === 'hidden' && atTopLeft,
        };
        if (pane.faviconUrl) snapshot.faviconUrl = pane.faviconUrl;
        panes.push(snapshot);
      }
    }

    const snapshot: WorkspaceSnapshot = {
      tabBarMode: this.tabBarMode,
      sidebarWidth,
      windowFocused: this.windowFocused,
      windowSize,
      workspaceRect,
      topBarRect,
      sidebarRect,
      activeTabId: this.activeTabId,
      tabs,
      panes,
      floatingPanes: [],
      gutters,
      activePaneId,
      zoomedPaneId: effectiveZoomedPaneId,
    };
    if (this.urlFocusRequestId) snapshot.urlFocusRequestId = this.urlFocusRequestId;
    return snapshot;
  }
  floatPane(_paneId: string, _rect?: Rect): void {
      // Handled by TilingCoreWorkspaceController.
    }
  dockFloatingPane(_paneId: string, _targetPaneId?: string, _direction?: DockDirection): void {
      // Handled by TilingCoreWorkspaceController.
    }
  moveFloatingPane(_paneId: string, _x: number, _y: number): void {
      // Handled by TilingCoreWorkspaceController.
    }
  resizeFloatingPane(_paneId: string, _rect: Rect): void {
      // Handled by TilingCoreWorkspaceController.
    }
  focusFloatingPane(paneId: string): void {
      this.focusPane(paneId);
    }
  setFloatingPaneAlwaysOnTop(_paneId: string, _alwaysOnTop: boolean): void {
      // Handled by TilingCoreWorkspaceController.
    }
  createFloatingPane(_url?: string, _rect?: Rect, _title?: string): string | null {
      return null;
    }
  setCommandBarOpen(_open: boolean): void {
      // Handled by TilingCoreWorkspaceController.
    }
  reopenLastClosed(): boolean {
      return false;
    }
  setPaneHeaderAutoHide(_enabled: boolean): void {
      // Handled by TilingCoreWorkspaceController.
    }
  togglePaneHeaderAutoHide(): void {
      // Handled by TilingCoreWorkspaceController.
    }
  isPaneHeaderAutoHide(): boolean {
      return true;
    }
  createTabGroup(_name: string): void {
      // Handled by TilingCoreWorkspaceController.
    }
  renameTabGroup(_oldNameOrId: string, _newName: string): void {
      // Handled by TilingCoreWorkspaceController.
    }
  deleteTabGroup(_groupNameOrId: string): void {
      // Handled by TilingCoreWorkspaceController.
    }
  toggleTabGroupCollapsed(_groupNameOrId: string, _collapsed?: boolean): void {
      // Handled by TilingCoreWorkspaceController.
    }
  moveTabToGroup(_tabId: string, _groupNameOrId: string, _beforeTabId?: string): void {
      // Handled by TilingCoreWorkspaceController.
    }
  reorderTabGroups(_orderedIds: string[]): void {
      // Handled by TilingCoreWorkspaceController.
    }

  private contentAreaFor(workspaceRect: Rect, sidebarWidth: number): Rect {
    if (this.tabBarMode === 'top') {
      const offset = LAYOUT.tabBarHeight + LAYOUT.gutter;
      return {
        x: workspaceRect.x,
        y: workspaceRect.y + offset,
        width: workspaceRect.width,
        height: Math.max(0, workspaceRect.height - offset),
      };
    }
    if (this.tabBarMode === 'side') {
      const offset = sidebarWidth + LAYOUT.gutter;
      return {
        x: workspaceRect.x + offset,
        y: workspaceRect.y,
        width: Math.max(0, workspaceRect.width - offset),
        height: workspaceRect.height,
      };
    }
    return workspaceRect;
  }

  // ------------------------------------------------------------ window state

  setWindowSize(size: { width: number; height: number }): void {
    const width = Math.max(0, Math.round(size.width));
    const height = Math.max(0, Math.round(size.height));
    if (width === this.windowSize.width && height === this.windowSize.height) return;
    this.windowSize = { width, height };
    this.emit();
  }

  setWindowFocused(focused: boolean): void {
    if (focused === this.windowFocused) return;
    this.windowFocused = focused;
    this.emit();
  }

  // --------------------------------------------------------------------- tabs

  createTab(options: { url?: string; group?: string } = {}): string {
    const tab = this.createTabInternal(options.url ?? this.defaultNewPaneUrl());
    this.emit();
    return tab.id;
  }

  selectTab(tabId: string): void {
    if (tabId === this.activeTabId) return;
    if (!this.tabs.some((tab) => tab.id === tabId)) return;
    this.activeTabId = tabId;
    this.zoomedPaneId = null;
    this.emit();
  }

  private getVisibleTabOrderIds(): string[] {
    const orientation =
      this.tabBarMode === 'hidden' ? this.lastVisibleTabBarMode : this.tabBarMode;
    if (orientation !== 'side') {
      return this.tabs.map((tab) => tab.id);
    }
    const preferredOrder = ['work', 'reading', 'media'];
    const buckets = new Map<string, string[]>();
    const ungrouped: string[] = [];
    for (const tab of this.tabs) {
      const key = tab.group.trim().toLowerCase();
      if (!key) {
        ungrouped.push(tab.id);
        continue;
      }
      const list = buckets.get(key) ?? [];
      list.push(tab.id);
      buckets.set(key, list);
    }
    const keys = [...buckets.keys()].sort((a, b) => {
      const ia = preferredOrder.indexOf(a);
      const ib = preferredOrder.indexOf(b);
      if (ia !== -1 || ib !== -1) {
        return (ia === -1 ? Number.MAX_SAFE_INTEGER : ia) - (ib === -1 ? Number.MAX_SAFE_INTEGER : ib);
      }
      return a.localeCompare(b);
    });
    return [...keys.flatMap((key) => buckets.get(key) ?? []), ...ungrouped];
  }

  cycleTab(delta: 1 | -1): void {
    const order = this.getVisibleTabOrderIds();
    if (order.length <= 1) return;
    const idx = order.indexOf(this.activeTabId);
    const step = delta >= 0 ? 1 : -1;
    const nextIdx =
      idx === -1 ? (step > 0 ? 0 : order.length - 1) : (idx + step + order.length) % order.length;
    const targetId = order[nextIdx];
    if (targetId) this.selectTab(targetId);
  }

  selectTabByIndex(index: number): void {
    if (!Number.isInteger(index) || index < 1 || index > 9) return;
    const order = this.getVisibleTabOrderIds();
    if (order.length === 0) return;
    const targetId = index === 9 ? order[order.length - 1] : order[index - 1];
    if (targetId) this.selectTab(targetId);
  }

  closeTab(tabId?: string, options?: { force?: boolean } | boolean): void {
    const id = tabId ?? this.activeTabId;
    const index = this.tabs.findIndex((tab) => tab.id === id);
    if (index < 0) return;
    const force = typeof options === 'boolean' ? options : options?.force === true;
    if (this.tabs[index]!.pinned && !force) return;
    const [removed] = this.tabs.splice(index, 1);
    if (removed) {
      for (const paneId of collectLeafIds(removed.layout)) this.panes.delete(paneId);
      if (this.zoomedPaneId && collectLeafIds(removed.layout).includes(this.zoomedPaneId)) {
        this.zoomedPaneId = null;
      }
    }
    if (this.tabs.length === 0) {
      this.createTabInternal(this.initialUrl);
    } else if (id === this.activeTabId) {
      const next = this.tabs[Math.min(index, this.tabs.length - 1)];
      this.activeTabId = next.id;
      this.zoomedPaneId = null;
    }
    this.emit();
  }

  setTabPinned(tabId: string, pinned: boolean): void {
    const tab = this.tabs.find((candidate) => candidate.id === tabId);
    if (!tab) return;
    const others = this.tabs.filter((candidate) => candidate.id !== tabId);
    const pinnedOthers = others.filter((candidate) => candidate.pinned);
    const unpinnedOthers = others.filter((candidate) => !candidate.pinned);
    const changed = tab.pinned !== pinned;
    tab.pinned = pinned;
    const nextTabs = [...pinnedOthers, tab, ...unpinnedOthers];
    const orderChanged = nextTabs.some((entry, idx) => entry !== this.tabs[idx]);
    if (!changed && !orderChanged) return;
    this.tabs = nextTabs;
    this.emit();
  }

  renameTab(tabId: string, title: string): void {
    const tab = this.tabs.find((candidate) => candidate.id === tabId);
    if (!tab) return;
    const trimmed = title.trim();
    if (trimmed.length > 0) {
      if (tab.customTitle === trimmed) return;
      tab.customTitle = trimmed;
    } else {
      if (tab.customTitle === undefined) return;
      delete tab.customTitle;
    }
    this.emit();
  }

  duplicateTab(tabId?: string): string | null {
    const targetId = tabId ?? this.activeTabId;
    const sourceIndex = this.tabs.findIndex((candidate) => candidate.id === targetId);
    if (sourceIndex < 0) return null;
    const sourceTab = this.tabs[sourceIndex]!;
    const idMap = new Map<string, string>();
    for (const oldPaneId of collectLeafIds(sourceTab.layout)) {
      const src = this.panes.get(oldPaneId);
      if (!src) continue;
      const cloned = this.makePane(src.url, src.title, src.faviconUrl);
      cloned.isMuted = src.isMuted;
      idMap.set(oldPaneId, cloned.id);
    }
    const clonedLayout = cloneLayoutWithMap(sourceTab.layout, idMap, () => this.nextSplitId());
    const clonedActive = idMap.get(sourceTab.activePaneId) ?? firstLeafId(clonedLayout);
    const clonedOrder = sourceTab.paneFocusOrder
      .map((oldId) => idMap.get(oldId))
      .filter((id): id is string => Boolean(id));
    const newTab: TabState = {
      id: this.nextTabId(),
      ...(sourceTab.customTitle ? { customTitle: sourceTab.customTitle } : {}),
      group: sourceTab.group,
      layout: clonedLayout,
      activePaneId: clonedActive,
      paneFocusOrder: [clonedActive, ...clonedOrder.filter((id) => id !== clonedActive)],
      pinned: false,
    };
    const pinnedCount = this.tabs.filter((candidate) => candidate.pinned).length;
    const insertIndex = Math.max(sourceIndex + 1, pinnedCount);
    this.tabs.splice(insertIndex, 0, newTab);
    this.activeTabId = newTab.id;
    this.zoomedPaneId = null;
    this.emit();
    return newTab.id;
  }

  toggleTabBar(): void {
    if (this.tabBarMode === 'hidden') {
      this.setTabBarMode(this.lastVisibleTabBarMode);
    } else {
      this.setTabBarMode('hidden');
    }
  }

  toggleTabBarOrientation(): void {
    if (this.tabBarMode === 'top') {
      this.setTabBarMode('side');
    } else if (this.tabBarMode === 'side') {
      this.setTabBarMode('top');
    } else {
      this.setTabBarMode('top');
    }
  }

  setTabBarMode(mode: TabBarMode): void {
    if (mode !== 'hidden') this.lastVisibleTabBarMode = mode;
    if (this.tabBarMode === mode) return;
    this.tabBarMode = mode;
    this.emit();
  }

  resizeSidebar(width: number): void {
    const next = Math.round(clamp(width, LAYOUT.minSidebarWidth, LAYOUT.maxSidebarWidth));
    if (next === this.sidebarWidth) return;
    this.sidebarWidth = next;
    this.emit();
  }

  // -------------------------------------------------------------------- panes

  private applyFocusPane(paneId: string): boolean {
    const tab = this.findTabOfPane(paneId);
    if (!tab) return false;
    let changed = false;
    if (tab.activePaneId !== paneId) {
      tab.activePaneId = paneId;
      changed = true;
    }
    if (tab.paneFocusOrder[0] !== paneId) {
      this.recordTabFocus(tab, paneId);
      changed = true;
    }
    if (this.activeTabId !== tab.id) {
      this.activeTabId = tab.id;
      this.zoomedPaneId = null;
      changed = true;
    }
    const pane = this.panes.get(paneId);
    if (pane?.isSleeping) {
      pane.isSleeping = false;
      delete pane.sleptAt;
      changed = true;
    }
    return changed;
  }

  focusPane(paneId: string): void {
    if (this.applyFocusPane(paneId)) this.emit();
  }

  focusPaneInDirection(direction: SwapDirection | DockDirection): void {
    if (this.zoomedPaneId) return;
    const tab = this.activeTab();
    if (!tab) return;
    const dir: DockDirection =
      direction === 'up' ? 'top' : direction === 'down' ? 'bottom' : direction;
    const workspaceRect: Rect = {
      x: LAYOUT.windowInset,
      y: LAYOUT.windowInset,
      width: Math.max(0, this.windowSize.width - LAYOUT.windowInset * 2),
      height: Math.max(0, this.windowSize.height - LAYOUT.windowInset * 2),
    };
    const sidebarWidth = clamp(this.sidebarWidth, LAYOUT.minSidebarWidth, LAYOUT.maxSidebarWidth);
    const contentArea = this.contentAreaFor(workspaceRect, sidebarWidth);
    const computed = computeLayout(tab.layout, contentArea, LAYOUT.gutter);
    const currentRect = computed.rects.get(tab.activePaneId);
    if (!currentRect || computed.rects.size <= 1) return;

    const currentCx = currentRect.x + currentRect.width / 2;
    const currentCy = currentRect.y + currentRect.height / 2;
    const mruIndex = new Map<string, number>();
    tab.paneFocusOrder.forEach((id, i) => {
      if (!mruIndex.has(id)) mruIndex.set(id, i);
    });

    const candidates: Array<{
      paneId: string;
      primaryGap: number;
      overlap: number;
      perpCenterDist: number;
      mruRank: number;
      orderIndex: number;
    }> = [];
    let orderIndex = 0;
    for (const [candidateId, rect] of computed.rects.entries()) {
      orderIndex += 1;
      if (candidateId === tab.activePaneId) continue;
      const rawGap =
        dir === 'left'
          ? currentRect.x - (rect.x + rect.width)
          : dir === 'right'
            ? rect.x - (currentRect.x + currentRect.width)
            : dir === 'top'
              ? currentRect.y - (rect.y + rect.height)
              : rect.y - (currentRect.y + currentRect.height);
      if (rawGap < -1) continue;
      const isHorizontal = dir === 'left' || dir === 'right';
      const overlap = isHorizontal
        ? Math.max(0, Math.min(currentRect.y + currentRect.height, rect.y + rect.height) - Math.max(currentRect.y, rect.y))
        : Math.max(0, Math.min(currentRect.x + currentRect.width, rect.x + rect.width) - Math.max(currentRect.x, rect.x));
      const perpCenterDist = isHorizontal
        ? Math.abs(rect.y + rect.height / 2 - currentCy)
        : Math.abs(rect.x + rect.width / 2 - currentCx);
      candidates.push({
        paneId: candidateId,
        primaryGap: Math.max(0, rawGap),
        overlap,
        perpCenterDist,
        mruRank: mruIndex.get(candidateId) ?? Number.POSITIVE_INFINITY,
        orderIndex,
      });
    }
    if (candidates.length === 0) return;
    const overlapping = candidates.filter((c) => c.overlap > 0);
    const pool = overlapping.length > 0 ? overlapping : candidates;
    const minGap = Math.min(...pool.map((c) => c.primaryGap));
    const closest = pool.filter((c) => c.primaryGap <= minGap + 2);
    const maxOverlap = Math.max(...closest.map((c) => c.overlap));
    const bestOverlap = closest.filter((c) => c.overlap >= maxOverlap - 1);
    bestOverlap.sort((a, b) => {
      if (a.mruRank !== b.mruRank) return a.mruRank < b.mruRank ? -1 : 1;
      if (Math.abs(a.perpCenterDist - b.perpCenterDist) > 1e-6) return a.perpCenterDist - b.perpCenterDist;
      return a.orderIndex - b.orderIndex;
    });
    if (bestOverlap[0]) this.focusPane(bestOverlap[0].paneId);
  }

  navigatePane(paneId: string, input: string): void {
    const pane = this.panes.get(paneId);
    if (!pane) return;
    const normalized = this.normalizeInput(input);
    const wasSleeping = pane.isSleeping;
    if (pane.url === normalized && !wasSleeping) return;
    pane.url = normalized;
    if (normalized === 'about:blank') pane.title = 'New Tab';
    if (wasSleeping) {
      pane.isSleeping = false;
      delete pane.sleptAt;
    }
    this.emit();
  }

  splitPane(paneId: string, direction: DockDirection, url?: string): string | null {
    const tab = this.findTabOfPane(paneId);
    if (!tab) return null;
    const source = this.panes.get(paneId);
    if (!source) return null;

    const configuredNewPaneUrl = this.searchSettings.newPaneUrl.trim();
    const inheritsUrl = url === undefined && !configuredNewPaneUrl;
    const nextUrl =
      url !== undefined
        ? this.normalizeInput(url)
        : configuredNewPaneUrl
          ? this.normalizeInput(configuredNewPaneUrl)
          : source.url;
    const newPane = this.makePane(
      nextUrl,
      inheritsUrl ? source.title : undefined,
      inheritsUrl ? source.faviconUrl : undefined,
    );

    const splitDirection: SplitDirection =
      direction === 'top' || direction === 'bottom' ? 'vertical' : 'horizontal';
    const newFirst = direction === 'left' || direction === 'top';
    const result = splitLeafWithNewPane(tab.layout, paneId, splitDirection, newPane.id, newFirst, () => this.nextSplitId());
    if (!result.found) {
      this.panes.delete(newPane.id);
      return null;
    }
    tab.layout = result.node;
    tab.activePaneId = newPane.id;
    this.recordTabFocus(tab, newPane.id);
    this.activeTabId = tab.id;
    this.zoomedPaneId = null;
    this.emit();
    return newPane.id;
  }

  duplicatePane(paneId?: string): string | null {
    const tab = paneId ? this.findTabOfPane(paneId) : this.activeTab();
    if (!tab) return null;
    const targetId = paneId ?? tab.activePaneId;
    const source = this.panes.get(targetId);
    if (!source) return null;
    const newPane = this.makePane(source.url, source.title, source.faviconUrl);
    newPane.isMuted = source.isMuted;
    const result = splitLeafWithNewPane(
      tab.layout,
      targetId,
      'horizontal',
      newPane.id,
      false,
      () => this.nextSplitId(),
    );
    if (!result.found) {
      this.panes.delete(newPane.id);
      return null;
    }
    tab.layout = result.node;
    tab.activePaneId = newPane.id;
    this.recordTabFocus(tab, newPane.id);
    this.activeTabId = tab.id;
    this.zoomedPaneId = null;
    this.emit();
    return newPane.id;
  }

  closePane(paneId: string): void {
    const tab = this.findTabOfPane(paneId);
    if (!tab) return;
    const ids = collectLeafIds(tab.layout);
    if (ids.length <= 1) {
      this.closeTab(tab.id);
      return;
    }
    const result = removeLeaf(tab.layout, paneId);
    if (!result.removed || !result.node) return;
    tab.layout = result.node;
    this.panes.delete(paneId);
    if (this.zoomedPaneId === paneId) this.zoomedPaneId = null;
    tab.paneFocusOrder = tab.paneFocusOrder.filter((id) => id !== paneId);
    if (tab.activePaneId === paneId) {
      tab.activePaneId = this.pickNextTabPane(tab);
    }
    this.emit();
  }

  resizeGutter(splitPath: string, deltaPx: number): void {
    const tab = this.activeTab();
    if (!tab || !Number.isFinite(deltaPx) || deltaPx === 0) return;
    const workspaceRect: Rect = {
      x: LAYOUT.windowInset,
      y: LAYOUT.windowInset,
      width: Math.max(0, this.windowSize.width - LAYOUT.windowInset * 2),
      height: Math.max(0, this.windowSize.height - LAYOUT.windowInset * 2),
    };
    const sidebarWidth = clamp(this.sidebarWidth, LAYOUT.minSidebarWidth, LAYOUT.maxSidebarWidth);
    const contentArea = this.contentAreaFor(workspaceRect, sidebarWidth);
    const { splitId, gutterIndex } = parseFallbackGutterPath(splitPath);
    const result = resizeSplitGutter(
      tab.layout,
      contentArea,
      splitId,
      gutterIndex,
      deltaPx,
      LAYOUT.gutter,
    );
    if (!result.found) return;
    tab.layout = result.node;
    this.emit();
  }

  requestUrlBarFocus(paneId: string): void {
    this.applyFocusPane(paneId);
    this.urlFocusCounter += 1;
    this.urlFocusRequestId = `url-focus-${this.urlFocusCounter}`;
    this.emit();
  }

  toggleZoomPane(paneId?: string): void {
    const tab = this.activeTab();
    if (!tab) return;
    const ids = collectLeafIds(tab.layout);
    if (paneId === undefined) {
      if (this.zoomedPaneId && ids.includes(this.zoomedPaneId)) {
        this.zoomedPaneId = null;
        this.emit();
        return;
      }
      const targetId = ids.includes(tab.activePaneId) ? tab.activePaneId : ids[0];
      if (!targetId) return;
      this.zoomedPaneId = targetId;
      this.applyFocusPane(targetId);
      this.emit();
      return;
    }
    if (!ids.includes(paneId)) return;
    if (this.zoomedPaneId === paneId) {
      this.zoomedPaneId = null;
    } else {
      this.zoomedPaneId = paneId;
      this.applyFocusPane(paneId);
    }
    this.emit();
  }

  equalizeSplits(tabId?: string): void {
    const tab = tabId ? this.tabs.find((candidate) => candidate.id === tabId) : this.activeTab();
    if (!tab || tab.layout.kind === 'pane') return;
    tab.layout = equalizeLayout(tab.layout);
    this.emit();
  }

  rotateSplit(paneId?: string): void {
    const tab = paneId ? this.findTabOfPane(paneId) : this.activeTab();
    if (!tab) return;
    const targetId = paneId ?? tab.activePaneId;
    const rotated = rotateParentSplit(tab.layout, targetId);
    if (!rotated.found) return;
    tab.layout = rotated.node;
    this.emit();
  }

  swapPane(direction: SwapDirection, paneId?: string): void {
    const tab = paneId ? this.findTabOfPane(paneId) : this.activeTab();
    if (!tab) return;
    const targetId = paneId ?? tab.activePaneId;
    const workspaceRect: Rect = {
      x: LAYOUT.windowInset,
      y: LAYOUT.windowInset,
      width: Math.max(0, this.windowSize.width - LAYOUT.windowInset * 2),
      height: Math.max(0, this.windowSize.height - LAYOUT.windowInset * 2),
    };
    const sidebarWidth = clamp(this.sidebarWidth, LAYOUT.minSidebarWidth, LAYOUT.maxSidebarWidth);
    const contentArea = this.contentAreaFor(workspaceRect, sidebarWidth);
    const computed = computeLayout(tab.layout, contentArea, LAYOUT.gutter);
    const sourceRect = computed.rects.get(targetId);
    if (!sourceRect) return;
    const srcCx = sourceRect.x + sourceRect.width / 2;
    const srcCy = sourceRect.y + sourceRect.height / 2;

    let bestId: string | null = null;
    let bestScore = Number.POSITIVE_INFINITY;
    for (const [candidateId, rect] of computed.rects.entries()) {
      if (candidateId === targetId) continue;
      const cx = rect.x + rect.width / 2;
      const cy = rect.y + rect.height / 2;
      const primary =
        direction === 'left'
          ? srcCx - cx
          : direction === 'right'
            ? cx - srcCx
            : direction === 'up'
              ? srcCy - cy
              : cy - srcCy;
      if (primary <= 1) continue;
      const secondary =
        direction === 'left' || direction === 'right'
          ? Math.abs(cy - srcCy)
          : Math.abs(cx - srcCx);
      const score = primary + secondary * 0.5;
      if (score < bestScore) {
        bestScore = score;
        bestId = candidateId;
      }
    }
    if (!bestId) return;
    tab.layout = swapLeaves(tab.layout, targetId, bestId);
    tab.activePaneId = targetId;
    this.emit();
  }

  sleepPane(paneId: string): void {
    const pane = this.panes.get(paneId);
    if (!pane) return;
    if (pane.isSleeping && pane.sleptAt !== undefined) return;
    pane.isSleeping = true;
    pane.sleptAt = Date.now();
    this.emit();
  }

  wakePane(paneId: string): void {
    const pane = this.panes.get(paneId);
    if (!pane) return;
    if (!pane.isSleeping && pane.sleptAt === undefined) return;
    pane.isSleeping = false;
    delete pane.sleptAt;
    this.emit();
  }

  setSearchSettings(settings: WorkspaceSearchSettings): void {
    if (settings.searchEngine !== undefined) {
      this.searchSettings.searchEngine = settings.searchEngine;
    }
    if (settings.customSearchUrl !== undefined) {
      this.searchSettings.customSearchUrl = settings.customSearchUrl.trim();
    }
    if (settings.newPaneUrl !== undefined) {
      this.searchSettings.newPaneUrl = settings.newPaneUrl.trim();
    }
    if (settings.blankLinkTarget === 'split' || settings.blankLinkTarget === 'tab') {
      this.searchSettings.blankLinkTarget = settings.blankLinkTarget;
    }
  }

  getSearchSettings(): ResolvedWorkspaceSearchSettings {
    return { ...this.searchSettings };
  }

  updatePaneMetadata(paneId: string, patch: PaneMetadataPatch): void {
    const pane = this.panes.get(paneId);
    if (!pane) return;
    let changed = false;
    const assign = <K extends keyof PaneState>(key: K, value: PaneState[K] | undefined): void => {
      if (value === undefined) return;
      if (pane[key] !== value) {
        pane[key] = value;
        changed = true;
      }
    };
    assign('url', patch.url);
    assign('title', patch.title);
    assign('faviconUrl', patch.faviconUrl);
    assign('isLoading', patch.isLoading);
    assign('canGoBack', patch.canGoBack);
    assign('canGoForward', patch.canGoForward);
    assign('isAudible', patch.isAudible);
    assign('isMuted', patch.isMuted);
    if (changed) this.emit();
  }

  // ------------------------------------------------------------- drag & drop

  getDragState(): DragOverlaySnapshot | null {
    return this.dragSnapshot;
  }

  beginPaneDrag(paneId: string, pointerX: number, pointerY: number): DragOverlaySnapshot | null {
    const pointer: Point = { x: pointerX, y: pointerY };
    const tab = this.findTabOfPane(paneId);
    if (!tab) return null;
    if (tab.id !== this.activeTabId) {
      this.activeTabId = tab.id;
      this.emit();
    }

    const snapshot = this.getSnapshot();
    const paneSnapshot = snapshot.panes.find((pane) => pane.id === paneId);
    if (!paneSnapshot) return null;

    const sidebarWidth = clamp(this.sidebarWidth, LAYOUT.minSidebarWidth, LAYOUT.maxSidebarWidth);
    const contentArea = this.contentAreaFor(snapshot.workspaceRect, sidebarWidth);
    const paneIds = snapshot.panes.map((pane) => pane.id);
    const sourceContainsOnlyPane = paneIds.length <= 1;
    const sourceReflowLabel =
      this.tabs.length <= 1 && sourceContainsOnlyPane
        ? 'Only pane in workspace'
        : sourceContainsOnlyPane
          ? 'Source tab closes when dropped'
          : 'Remaining panes expand';

    const targets: DockTargetOption[] = [];
    const paneTargets: PaneHitTarget[] = [];
    for (const pane of snapshot.panes) {
      if (pane.id === paneId) continue;
      paneTargets.push({ paneId: pane.id, title: pane.title, rect: pane.rect });
      const zoneBase = { targetPaneId: pane.id, active: false };
      targets.push(
        { ...zoneBase, kind: 'pane-left', rect: { ...pane.rect, width: pane.rect.width / 2 } },
        {
          ...zoneBase,
          kind: 'pane-right',
          rect: {
            x: pane.rect.x + pane.rect.width / 2,
            y: pane.rect.y,
            width: pane.rect.width / 2,
            height: pane.rect.height,
          },
        },
        { ...zoneBase, kind: 'pane-top', rect: { ...pane.rect, height: pane.rect.height / 2 } },
        {
          ...zoneBase,
          kind: 'pane-bottom',
          rect: {
            x: pane.rect.x,
            y: pane.rect.y + pane.rect.height / 2,
            width: pane.rect.width,
            height: pane.rect.height / 2,
          },
        },
        { ...zoneBase, kind: 'pane-swap', rect: { ...pane.rect } },
      );
    }

    const thickness = Math.min(
      LAYOUT.edgeDropThickness,
      Math.max(16, Math.min(contentArea.width, contentArea.height) / 3),
    );
    const edgeRects: Partial<Record<DropZoneKind, Rect>> = {
      'edge-left': { x: contentArea.x, y: contentArea.y, width: thickness, height: contentArea.height },
      'edge-right': {
        x: contentArea.x + Math.max(0, contentArea.width - thickness),
        y: contentArea.y,
        width: thickness,
        height: contentArea.height,
      },
      'edge-top': { x: contentArea.x, y: contentArea.y, width: contentArea.width, height: thickness },
      'edge-bottom': {
        x: contentArea.x,
        y: contentArea.y + Math.max(0, contentArea.height - thickness),
        width: contentArea.width,
        height: thickness,
      },
    };
    for (const kind of ['edge-left', 'edge-right', 'edge-top', 'edge-bottom'] as DropZoneKind[]) {
      const rect = edgeRects[kind];
      if (rect) targets.push({ kind, rect: { ...rect }, active: false });
    }

    this.dragSession = {
      paneId,
      sourceTabId: tab.id,
      sourceRect: paneSnapshot.rect,
      sourceTitle: paneSnapshot.title,
      sourceFaviconUrl: paneSnapshot.faviconUrl,
      sourceReflowLabel,
      contentArea,
      sourceContainsOnlyPane,
      targets,
      paneTargets,
      edgeRects,
      edgeThreshold: thickness,
    };

    this.dragSnapshot = this.computeDragSnapshot(this.dragSession, pointer, false);
    this.emitDrag();
    return this.dragSnapshot;
  }

  updatePaneDrag(pointerX: number, pointerY: number, shiftPressed: boolean): DragOverlaySnapshot | null {
    if (!this.dragSession) return null;
    const pointer: Point = { x: pointerX, y: pointerY };
    this.dragSnapshot = this.computeDragSnapshot(this.dragSession, pointer, shiftPressed);
    this.emitDrag();
    return this.dragSnapshot;
  }

  private computeDragSnapshot(session: DragSession, pointer: Point, shiftPressed: boolean): DragOverlaySnapshot {
    const { contentArea, paneTargets, edgeRects, edgeThreshold } = session;

    let hoveredPaneId: string | null = null;
    let activeDrop: DragActiveDrop | null = null;

    const insideContent = pointInRect(pointer, contentArea);
    const hoveredPane = paneTargets.find((target) => pointInRect(pointer, target.rect)) ?? null;

    if (insideContent) {
      hoveredPaneId = hoveredPane?.paneId ?? (pointInRect(pointer, session.sourceRect) ? session.paneId : null);

      // 1. workspace edge docking (only near the workspace edges).
      const distances: Array<{ side: 'left' | 'right' | 'top' | 'bottom'; dist: number }> = [
        { side: 'left', dist: pointer.x - contentArea.x },
        { side: 'right', dist: contentArea.x + contentArea.width - pointer.x },
        { side: 'top', dist: pointer.y - contentArea.y },
        { side: 'bottom', dist: contentArea.y + contentArea.height - pointer.y },
      ];
      distances.sort((a, b) => a.dist - b.dist);
      const nearest = distances[0];

      if (nearest && nearest.dist <= edgeThreshold) {
        const kind = `edge-${nearest.side}` as DropZoneKind;
        const strip = edgeRects[kind];
        if (strip && pointInRect(pointer, strip)) {
          const direction: SplitDirection =
            nearest.side === 'left' || nearest.side === 'right' ? 'horizontal' : 'vertical';
          const previewFirst = nearest.side === 'left' || nearest.side === 'top';
          const { previewRect, remainderRect } = halfRects(contentArea, direction, LAYOUT.gutter, previewFirst);
          activeDrop = {
            kind,
            previewRect,
            remainderRect,
            label: dockLabel(nearest.side, null),
          };
        }
      }

      // 2. pane-level docking / swapping.
      if (!activeDrop && hoveredPane) {
        activeDrop = this.dropForPaneTarget(hoveredPane, pointer, shiftPressed);
      }
    } else {
      hoveredPaneId = hoveredPane?.paneId ?? null;
      if (hoveredPane) {
        activeDrop = this.dropForPaneTarget(hoveredPane, pointer, shiftPressed);
      }
    }

    const targets: DockTargetOption[] = session.targets.map((target) => ({
      ...target,
      active:
        activeDrop !== null &&
        target.kind === activeDrop.kind &&
        (target.targetPaneId ?? undefined) === (activeDrop.targetPaneId ?? undefined),
    }));

    const snapshot: DragOverlaySnapshot = {
      active: true,
      draggedPaneId: session.paneId,
      draggedTitle: session.sourceTitle,
      sourceRect: session.sourceRect,
      sourceReflowLabel: session.sourceReflowLabel,
      pointer: { x: pointer.x, y: pointer.y },
      hoveredPaneId,
      targets,
      activeDrop,
      shiftPressed,
    };
    if (session.sourceFaviconUrl) snapshot.draggedFaviconUrl = session.sourceFaviconUrl;
    return snapshot;
  }

  private dropForPaneTarget(target: PaneHitTarget, pointer: Point, shiftPressed: boolean): DragActiveDrop {
    const rect = target.rect;

    if (!shiftPressed) {
      const leftBoundary = rect.x + Math.min(rect.width * 0.3, 112);
      const rightBoundary = rect.x + rect.width - Math.min(rect.width * 0.3, 112);
      const topBoundary = rect.y + Math.min(rect.height * 0.3, 100);
      const bottomBoundary = rect.y + rect.height - Math.min(rect.height * 0.3, 100);

      if (pointer.x <= leftBoundary) {
        const { previewRect, remainderRect } = halfRects(rect, 'horizontal', LAYOUT.gutter, true);
        return {
          kind: 'pane-left',
          targetPaneId: target.paneId,
          previewRect,
          remainderRect,
          label: dockLabel('left', target.title),
        };
      }
      if (pointer.x >= rightBoundary) {
        const { previewRect, remainderRect } = halfRects(rect, 'horizontal', LAYOUT.gutter, false);
        return {
          kind: 'pane-right',
          targetPaneId: target.paneId,
          previewRect,
          remainderRect,
          label: dockLabel('right', target.title),
        };
      }
      if (pointer.y <= topBoundary) {
        const { previewRect, remainderRect } = halfRects(rect, 'vertical', LAYOUT.gutter, true);
        return {
          kind: 'pane-top',
          targetPaneId: target.paneId,
          previewRect,
          remainderRect,
          label: dockLabel('top', target.title),
        };
      }
      if (pointer.y >= bottomBoundary) {
        const { previewRect, remainderRect } = halfRects(rect, 'vertical', LAYOUT.gutter, false);
        return {
          kind: 'pane-bottom',
          targetPaneId: target.paneId,
          previewRect,
          remainderRect,
          label: dockLabel('bottom', target.title),
        };
      }
    }

    return {
      kind: 'pane-swap',
      targetPaneId: target.paneId,
      previewRect: { ...rect },
      label: `Swap with ${target.title}`,
    };
  }

  cancelPaneDrag(): void {
    if (!this.dragSession && !this.dragSnapshot) return;
    this.dragSession = null;
    this.dragSnapshot = null;
    this.emitDrag();
  }

  endPaneDrag(commit = false): boolean {
    if (!this.dragSession) {
      if (this.dragSnapshot) {
        this.dragSnapshot = null;
        this.emitDrag();
      }
      return false;
    }
    const session = this.dragSession;
    const drop = this.dragSnapshot?.activeDrop ?? null;
    this.dragSession = null;
    this.dragSnapshot = null;

    let changed = false;
    if (commit && drop) {
      changed = this.applyDrop(session, drop);
    }
    if (changed) {
      this.emit();
    }
    this.emitDrag();
    return changed;
  }

  beginLinkDrag(
    _input: LinkDragStartPayload & { sourcePaneId?: string | null },
  ): DragOverlaySnapshot | null {
    return null;
  }

  updateLinkDrag(
    _pointerX: number,
    _pointerY: number,
    _altPressed?: boolean,
  ): DragOverlaySnapshot | null {
    return null;
  }

  endLinkDrag(_commit: boolean, _payload?: LinkDropPayload): boolean {
    return false;
  }

  cancelLinkDrag(): void {
    this.cancelPaneDrag();
  }

  private applyDrop(session: DragSession, drop: DragActiveDrop): boolean {
    const { paneId, sourceTabId } = session;
    const sourceTab = this.tabs.find((tab) => tab.id === sourceTabId);
    if (!sourceTab || !this.panes.has(paneId)) return false;

    if (drop.kind === 'pane-swap') {
      const targetPaneId = drop.targetPaneId;
      if (!targetPaneId || targetPaneId === paneId) return false;
      const targetTab = this.findTabOfPane(targetPaneId);
      if (!targetTab) return false;

      if (targetTab.id === sourceTab.id) {
        sourceTab.layout = swapLeaves(sourceTab.layout, paneId, targetPaneId);
        sourceTab.activePaneId = paneId;
        this.recordTabFocus(sourceTab, paneId);
      } else {
        sourceTab.layout = remapLeaf(sourceTab.layout, paneId, targetPaneId);
        targetTab.layout = remapLeaf(targetTab.layout, targetPaneId, paneId);
        sourceTab.paneFocusOrder = sourceTab.paneFocusOrder.map((id) =>
          id === paneId ? targetPaneId : id,
        );
        if (sourceTab.activePaneId === paneId) {
          sourceTab.activePaneId = targetPaneId;
          this.recordTabFocus(sourceTab, targetPaneId);
        }
        targetTab.paneFocusOrder = targetTab.paneFocusOrder.filter((id) => id !== targetPaneId);
        targetTab.activePaneId = paneId;
        this.recordTabFocus(targetTab, paneId);
        this.activeTabId = targetTab.id;
      }
      return true;
    }

    if (drop.kind.startsWith('pane-')) {
      const targetPaneId = drop.targetPaneId;
      if (!targetPaneId || targetPaneId === paneId) return false;
      const targetTab = this.findTabOfPane(targetPaneId);
      if (!targetTab) return false;
      const side = drop.kind.slice('pane-'.length) as 'left' | 'right' | 'top' | 'bottom';
      return this.movePaneToPane(sourceTab, targetTab, paneId, targetPaneId, side);
    }

    if (drop.kind.startsWith('edge-')) {
      const side = drop.kind.slice('edge-'.length) as 'left' | 'right' | 'top' | 'bottom';
      return this.movePaneToEdge(sourceTab, paneId, side);
    }

    return false;
  }

  private movePaneToPane(
    sourceTab: TabState,
    targetTab: TabState,
    paneId: string,
    targetPaneId: string,
    side: 'left' | 'right' | 'top' | 'bottom',
  ): boolean {
    const sameTab = sourceTab.id === targetTab.id;

    if (sameTab) {
      const removal = removeLeaf(targetTab.layout, paneId);
      if (!removal.removed || !removal.node) return false;
      targetTab.layout = removal.node;
    } else {
      const removal = removeLeaf(sourceTab.layout, paneId);
      if (!removal.removed) return false;
      if (removal.node === null) {
        this.tabs = this.tabs.filter((tab) => tab.id !== sourceTab.id);
      } else {
        sourceTab.layout = removal.node;
        sourceTab.paneFocusOrder = sourceTab.paneFocusOrder.filter((id) => id !== paneId);
        if (sourceTab.activePaneId === paneId) sourceTab.activePaneId = this.pickNextTabPane(sourceTab);
      }
    }

    const direction: SplitDirection = side === 'left' || side === 'right' ? 'horizontal' : 'vertical';
    const newFirst = side === 'left' || side === 'top';
    const split = splitLeafWithNewPane(
      targetTab.layout,
      targetPaneId,
      direction,
      paneId,
      newFirst,
      () => this.nextSplitId(),
    );
    if (!split.found) return false;
    targetTab.layout = split.node;
    targetTab.activePaneId = paneId;
    this.recordTabFocus(targetTab, paneId);
    this.activeTabId = targetTab.id;
    return true;
  }

  private movePaneToEdge(
    sourceTab: TabState,
    paneId: string,
    side: 'left' | 'right' | 'top' | 'bottom',
  ): boolean {
    const workspaceTab = this.activeTab();
    if (!workspaceTab) return false;

    if (sourceTab.id === workspaceTab.id) {
      const removal = removeLeaf(workspaceTab.layout, paneId);
      if (!removal.removed || !removal.node) return false;
      const direction: SplitDirection = side === 'left' || side === 'right' ? 'horizontal' : 'vertical';
      const newFirst = side === 'left' || side === 'top';
      workspaceTab.layout = insertLeafAtEdgeLayout(
        removal.node,
        paneId,
        direction,
        newFirst,
        () => this.nextSplitId(),
      );
      workspaceTab.activePaneId = paneId;
      this.recordTabFocus(workspaceTab, paneId);
      return true;
    }

    const removal = removeLeaf(sourceTab.layout, paneId);
    if (!removal.removed) return false;
    if (removal.node === null) {
      this.tabs = this.tabs.filter((tab) => tab.id !== sourceTab.id);
    } else {
      sourceTab.layout = removal.node;
      sourceTab.paneFocusOrder = sourceTab.paneFocusOrder.filter((id) => id !== paneId);
      if (sourceTab.activePaneId === paneId) sourceTab.activePaneId = this.pickNextTabPane(sourceTab);
    }

    const direction: SplitDirection = side === 'left' || side === 'right' ? 'horizontal' : 'vertical';
    const newFirst = side === 'left' || side === 'top';
    workspaceTab.layout = insertLeafAtEdgeLayout(
      workspaceTab.layout,
      paneId,
      direction,
      newFirst,
      () => this.nextSplitId(),
    );
    workspaceTab.activePaneId = paneId;
    this.recordTabFocus(workspaceTab, paneId);
    this.activeTabId = workspaceTab.id;
    return true;
  }
}

export function createFallbackWorkspaceController(options: WorkspaceControllerOptions = {}): WorkspaceController {
  return createTilingCoreWorkspaceController(options);
}
