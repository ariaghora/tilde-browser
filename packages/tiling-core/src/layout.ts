/**
 * Deterministic, integer-snapped tiling layout solver.
 */
import type {
  GutterSnapshot,
  LeafNode,
  Point,
  Rect,
  Size,
  SplitDirection,
  SplitNode,
  SplitTreeNode,
  TabBarMode,
} from './types.ts';
import { FLOATING_PANE_TOKENS, TILDE_TOKENS } from './tokens.ts';

export const WINDOW_INSET = TILDE_TOKENS.space.windowInset;
export const GUTTER_SIZE = TILDE_TOKENS.space.gutter;
export const TAB_BAR_HEIGHT = TILDE_TOKENS.size.tabBar;
export const HEADER_HEIGHT = TILDE_TOKENS.size.header;
export const DEFAULT_SIDEBAR_WIDTH = TILDE_TOKENS.size.sidebar;
export const SIDEBAR_MIN_WIDTH = 180;
export const SIDEBAR_MAX_WIDTH = 280;
export const MIN_PANE_WIDTH = 220;
export const MIN_PANE_HEIGHT = 140;
export const GUTTER_HIT_SIZE = 14;

export const FLOATING_HEADER_HEIGHT = FLOATING_PANE_TOKENS.headerHeight;
export const FLOATING_MIN_WIDTH = FLOATING_PANE_TOKENS.minWidth;
export const FLOATING_MIN_HEIGHT = FLOATING_PANE_TOKENS.minHeight;
export const FLOATING_DEFAULT_WIDTH = FLOATING_PANE_TOKENS.defaultWidth;
export const FLOATING_DEFAULT_HEIGHT = FLOATING_PANE_TOKENS.defaultHeight;
export const FLOATING_CASCADE_OFFSET = FLOATING_PANE_TOKENS.cascadeOffset;
export const FLOATING_MIN_VISIBLE_WIDTH = FLOATING_PANE_TOKENS.minVisibleWidth;

export const TRAFFIC_LIGHT_DIAMETER = 12;
export const TRAFFIC_LIGHT_GAP = 8;
/** Leading padding from the island edge to the first traffic light. */
export const TRAFFIC_LIGHT_LEADING_INSET = 12;

export const DEFAULT_WINDOW_SIZE: Size = { width: 1440, height: 900 };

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
export function uniformWeights(count: number): number[] {
  if (count <= 0) return [];
  const weight = 1 / count;
  return Array.from({ length: count }, () => weight);
}

/**
 * Validates and normalizes `weights` to `count` strictly positive finite numbers
 * summing to 1. Falls back to uniform weights if invalid or mismatched in length.
 */
export function normalizeWeights(
  weights: readonly number[] | undefined,
  count: number,
): number[] {
  if (count <= 0) return [];
  if (!weights || weights.length !== count) {
    return uniformWeights(count);
  }
  let sum = 0;
  for (let i = 0; i < count; i += 1) {
    const value = weights[i];
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      return uniformWeights(count);
    }
    sum += value;
  }
  if (!Number.isFinite(sum) || sum <= 0) {
    return uniformWeights(count);
  }
  return weights.map((value) => value / sum);
}

/**
 * Enforces canonical n-ary split-tree invariants:
 * - Every `SplitNode` has `children.length >= 2` and normalized positive `weights` summing to 1.
 * - Single-child `SplitNode` unwraps to its sole child; zero-child collapses to `null`.
 * - Nested same-direction `SplitNode` children flatten into their parent container
 *   (scaling weights by the parent slot's weight, or equalizing when `equalizeFlattened` is true).
 */
export function normalizeSplitTree(
  node: SplitTreeNode | null,
  options?: NormalizeSplitTreeOptions,
): SplitTreeNode | null {
  if (!node) return null;
  if (node.type === 'leaf') return node;

  const rawCount = node.children.length;
  if (rawCount === 0) return null;
  const baseWeights = normalizeWeights(node.weights, rawCount);

  const flatChildren: SplitTreeNode[] = [];
  const flatWeights: number[] = [];
  let didFlatten = false;

  for (let i = 0; i < rawCount; i += 1) {
    const child = normalizeSplitTree(node.children[i] ?? null, options);
    if (!child) continue;
    const slotWeight = baseWeights[i]!;
    if (child.type === 'split' && child.direction === node.direction) {
      didFlatten = true;
      const childWeights = normalizeWeights(child.weights, child.children.length);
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

  const finalWeights =
    didFlatten && options?.equalizeFlattened
      ? uniformWeights(flatChildren.length)
      : normalizeWeights(flatWeights, flatChildren.length);

  return {
    type: 'split',
    direction: node.direction,
    children: flatChildren,
    weights: finalWeights,
  };
}

function zeroRect(): Rect {
  return { x: 0, y: 0, width: 0, height: 0 };
}

/** Round a rect to integer window coordinates, never producing negative sizes. */
export function normalizeRect(rect: Rect): Rect {
  return {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.max(0, Math.round(rect.width)),
    height: Math.max(0, Math.round(rect.height)),
  };
}

function toViewportRect(bounds: Rect | Size): Rect {
  if ('x' in bounds && 'y' in bounds) {
    return normalizeRect(bounds);
  }
  const width = Math.max(0, Math.round(Number.isFinite(bounds.width) ? bounds.width : 0));
  const height = Math.max(0, Math.round(Number.isFinite(bounds.height) ? bounds.height : 0));
  return {
    x: WINDOW_INSET,
    y: WINDOW_INSET,
    width: Math.max(0, width - WINDOW_INSET * 2),
    height: Math.max(0, height - WINDOW_INSET * 2),
  };
}

/**
 * Clamps a floating pane rect to minimum dimensions (`320×200`) and keeps it
 * inside the given workspace rect or window size bounds.
 */
export function clampFloatingRect(rect: Rect, bounds: Rect | Size): Rect {
  const viewport = toViewportRect(bounds);
  const maxWidth = Math.max(FLOATING_MIN_WIDTH, viewport.width);
  const maxHeight = Math.max(FLOATING_MIN_HEIGHT, viewport.height);
  const rawWidth = Number.isFinite(rect.width) ? Math.round(rect.width) : FLOATING_DEFAULT_WIDTH;
  const rawHeight = Number.isFinite(rect.height) ? Math.round(rect.height) : FLOATING_DEFAULT_HEIGHT;
  const width = Math.min(maxWidth, Math.max(FLOATING_MIN_WIDTH, rawWidth));
  const height = Math.min(maxHeight, Math.max(FLOATING_MIN_HEIGHT, rawHeight));
  const rawX = Number.isFinite(rect.x) ? Math.round(rect.x) : viewport.x;
  const rawY = Number.isFinite(rect.y) ? Math.round(rect.y) : viewport.y;
  const maxX = Math.max(viewport.x, viewport.x + viewport.width - width);
  const maxY = Math.max(viewport.y, viewport.y + viewport.height - height);
  const x = Math.min(maxX, Math.max(viewport.x, rawX));
  const y = Math.min(maxY, Math.max(viewport.y, rawY));
  return { x, y, width, height };
}

/**
 * Computes a centered, gently cascaded default rect for a newly floated pane.
 */
export function defaultFloatingPaneRect(workspaceRect: Rect, existingCount = 0): Rect {
  const viewport = normalizeRect(workspaceRect);
  const targetWidth = Math.min(
    FLOATING_DEFAULT_WIDTH,
    Math.max(FLOATING_MIN_WIDTH, Math.round(viewport.width * 0.52)),
  );
  const targetHeight = Math.min(
    FLOATING_DEFAULT_HEIGHT,
    Math.max(FLOATING_MIN_HEIGHT, Math.round(viewport.height * 0.56)),
  );
  const cascade = (Math.max(0, Math.floor(existingCount)) % 6) * FLOATING_CASCADE_OFFSET;
  const x = Math.round(viewport.x + (viewport.width - targetWidth) / 2) + cascade;
  const y = Math.round(viewport.y + (viewport.height - targetHeight) / 2) + cascade;
  return clampFloatingRect({ x, y, width: targetWidth, height: targetHeight }, viewport);
}

/** Computes the outer, header (28px), and content rects of a floating pane. */
export function computeFloatingPaneGeometry(rect: Rect): FloatingPaneGeometry {
  const normalized = normalizeRect(rect);
  const headerHeight = Math.min(FLOATING_HEADER_HEIGHT, normalized.height);
  const headerRect: Rect = {
    x: normalized.x,
    y: normalized.y,
    width: normalized.width,
    height: headerHeight,
  };
  const contentRect: Rect = {
    x: normalized.x,
    y: normalized.y + headerHeight,
    width: normalized.width,
    height: Math.max(0, normalized.height - headerHeight),
  };
  return { rect: normalized, headerRect, contentRect };
}

export function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return DEFAULT_SIDEBAR_WIDTH;
  return Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Math.round(width)));
}

/**
 * Computes the window chrome rects for a tab bar mode. The top bar and side
 * bar are mutually exclusive; inactive rects are `{0,0,0,0}`.
 */
export function computeWindowLayout(
  windowSize: Size,
  tabBarMode: TabBarMode,
  sidebarWidth: number = DEFAULT_SIDEBAR_WIDTH,
): WindowLayout {
  const width = Math.max(0, Math.round(Number.isFinite(windowSize.width) ? windowSize.width : 0));
  const height = Math.max(0, Math.round(Number.isFinite(windowSize.height) ? windowSize.height : 0));
  const clampedSidebar = clampSidebarWidth(sidebarWidth);
  const contentWidth = Math.max(0, width - WINDOW_INSET * 2);
  const contentHeight = Math.max(0, height - WINDOW_INSET * 2);

  if (tabBarMode === 'top') {
    const barHeight = Math.min(TAB_BAR_HEIGHT, contentHeight);
    const topBarRect: Rect = {
      x: WINDOW_INSET,
      y: WINDOW_INSET,
      width: contentWidth,
      height: barHeight,
    };
    const workspaceY = WINDOW_INSET + barHeight + GUTTER_SIZE;
    const workspaceRect: Rect = {
      x: WINDOW_INSET,
      y: workspaceY,
      width: contentWidth,
      height: Math.max(0, height - workspaceY - WINDOW_INSET),
    };
    return {
      tabBarMode,
      sidebarWidth: clampedSidebar,
      topBarRect,
      sidebarRect: zeroRect(),
      workspaceRect,
    };
  }

  if (tabBarMode === 'side') {
    const sidebarRectWidth = Math.min(clampedSidebar, contentWidth);
    const sidebarRect: Rect = {
      x: WINDOW_INSET,
      y: WINDOW_INSET,
      width: sidebarRectWidth,
      height: contentHeight,
    };
    const workspaceX = sidebarRect.x + sidebarRect.width + GUTTER_SIZE;
    const workspaceRect: Rect = {
      x: workspaceX,
      y: WINDOW_INSET,
      width: Math.max(0, width - workspaceX - WINDOW_INSET),
      height: contentHeight,
    };
    return {
      tabBarMode,
      sidebarWidth: clampedSidebar,
      topBarRect: zeroRect(),
      sidebarRect,
      workspaceRect,
    };
  }

  return {
    tabBarMode,
    sidebarWidth: clampedSidebar,
    topBarRect: zeroRect(),
    sidebarRect: zeroRect(),
    workspaceRect: {
      x: WINDOW_INSET,
      y: WINDOW_INSET,
      width: contentWidth,
      height: contentHeight,
    },
  };
}

/**
 * Centre point of the close (first) macOS traffic light, aligned inside the
 * top-left pane header (`hidden`), the top bar (`top`), or the sidebar top
 * row (`side`). Matches the design mockups: (26, 22), (26, 26), (26, 22).
 */
export function getTrafficLightPosition(tabBarMode: TabBarMode): Point {
  const x = WINDOW_INSET + TRAFFIC_LIGHT_LEADING_INSET + TRAFFIC_LIGHT_DIAMETER / 2;
  if (tabBarMode === 'top') {
    return { x, y: WINDOW_INSET + TAB_BAR_HEIGHT / 2 };
  }
  return { x, y: WINDOW_INSET + HEADER_HEIGHT / 2 };
}

/** Splits a length minus the 8 pt gutter into two snapped integers. */
export function splitLengths(total: number, ratio: number): { first: number; second: number } {
  const safeTotal = Math.max(0, Math.round(total));
  const usable = Math.max(0, safeTotal - GUTTER_SIZE);
  if (usable === 0) return { first: 0, second: 0 };
  const safeRatio = Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0.5;
  const first = Math.min(usable, Math.max(0, Math.round(usable * safeRatio)));
  return { first, second: usable - first };
}

/**
 * Distributes `total` minus `(n - 1) * GUTTER_SIZE` into `n` integer-snapped
 * lengths using cumulative rounding so adjacent panes have zero gaps/overlaps
 * and neighbor-only weight drags leave all non-neighbor boundaries pixel-exact.
 */
export function splitLengthsN(total: number, weights: readonly number[]): number[] {
  const count = weights.length;
  if (count === 0) return [];
  const safeTotal = Math.max(0, Math.round(total));
  if (count === 1) return [safeTotal];
  const usable = Math.max(0, safeTotal - (count - 1) * GUTTER_SIZE);
  if (usable === 0) return Array.from({ length: count }, () => 0);
  const norm = normalizeWeights(weights, count);
  const lengths: number[] = [];
  let prevBoundary = 0;
  let cumulative = 0;
  for (let i = 0; i < count; i += 1) {
    if (i === count - 1) {
      lengths.push(Math.max(0, usable - prevBoundary));
    } else {
      cumulative += norm[i]!;
      const boundary = Math.min(
        usable,
        Math.max(prevBoundary, Math.round(usable * cumulative)),
      );
      lengths.push(boundary - prevBoundary);
      prevBoundary = boundary;
    }
  }
  return lengths;
}

/**
 * Computes the two child rects and the visual gutter rect of a split.
 * All coordinates are integers and children plus gutter exactly fill `rect`.
 */
export function computeSplitRects(rect: Rect, direction: SplitDirection, ratio: number): SplitRects {
  const base = normalizeRect(rect);
  if (direction === 'horizontal') {
    const { first, second } = splitLengths(base.width, ratio);
    const firstRect: Rect = { x: base.x, y: base.y, width: first, height: base.height };
    const gutterRect: Rect = { x: base.x + first, y: base.y, width: GUTTER_SIZE, height: base.height };
    const secondRect: Rect = {
      x: base.x + first + GUTTER_SIZE,
      y: base.y,
      width: second,
      height: base.height,
    };
    return { first: firstRect, second: secondRect, gutter: gutterRect, firstLength: first, secondLength: second };
  }
  const { first, second } = splitLengths(base.height, ratio);
  const firstRect: Rect = { x: base.x, y: base.y, width: base.width, height: first };
  const gutterRect: Rect = { x: base.x, y: base.y + first, width: base.width, height: GUTTER_SIZE };
  const secondRect: Rect = {
    x: base.x,
    y: base.y + first + GUTTER_SIZE,
    width: base.width,
    height: second,
  };
  return { first: firstRect, second: secondRect, gutter: gutterRect, firstLength: first, secondLength: second };
}

/**
 * Computes the `n` child rects and `n - 1` visual gutter rects of an n-ary split.
 * All coordinates are integers and children plus gutters exactly fill `rect`.
 */
export function computeSplitChildrenRects(
  rect: Rect,
  direction: SplitDirection,
  weights: readonly number[],
): MultiSplitRects {
  const base = normalizeRect(rect);
  const count = weights.length;
  if (count === 0) {
    return { children: [], gutters: [], lengths: [] };
  }
  const total = direction === 'horizontal' ? base.width : base.height;
  const lengths = splitLengthsN(total, weights);
  const children: Rect[] = [];
  const gutters: Rect[] = [];
  let cursor = direction === 'horizontal' ? base.x : base.y;
  for (let i = 0; i < count; i += 1) {
    const length = lengths[i]!;
    if (direction === 'horizontal') {
      children.push({ x: cursor, y: base.y, width: length, height: base.height });
      cursor += length;
      if (i < count - 1) {
        gutters.push({ x: cursor, y: base.y, width: GUTTER_SIZE, height: base.height });
        cursor += GUTTER_SIZE;
      }
    } else {
      children.push({ x: base.x, y: cursor, width: base.width, height: length });
      cursor += length;
      if (i < count - 1) {
        gutters.push({ x: base.x, y: cursor, width: base.width, height: GUTTER_SIZE });
        cursor += GUTTER_SIZE;
      }
    }
  }
  return { children, gutters, lengths };
}

function childSplitPath(parentPath: string, childIndex: number): string {
  return parentPath === '' ? String(childIndex) : `${parentPath}.${childIndex}`;
}

export function formatGutterPath(nodePath: string, gutterIndex: number): string {
  return `${nodePath}:${gutterIndex}`;
}

function gutterHitRect(gutter: Rect, direction: SplitDirection): Rect {
  const pad = (GUTTER_HIT_SIZE - GUTTER_SIZE) / 2;
  if (direction === 'horizontal') {
    return {
      x: gutter.x - pad,
      y: gutter.y,
      width: GUTTER_HIT_SIZE,
      height: gutter.height,
    };
  }
  return {
    x: gutter.x,
    y: gutter.y - pad,
    width: gutter.width,
    height: GUTTER_HIT_SIZE,
  };
}

/**
 * Lays out a split tree into panes and gutters in pre-order DFS order.
 * The first leaf (top-left-most) reserves traffic lights only when requested.
 */
export function layoutSplitTree(
  root: SplitTreeNode | null,
  workspaceRect: Rect,
  options: LayoutOptions = {},
): TabLayout {
  if (!root) {
    return { panes: [], gutters: [] };
  }
  const panes: PaneGeometry[] = [];
  const gutters: GutterSnapshot[] = [];
  const base = normalizeRect(workspaceRect);
  const reserve = options.reservesTrafficLights === true;
  if (options.zoomedPaneId && containsPane(root, options.zoomedPaneId)) {
    const headerRect: Rect = {
      x: base.x,
      y: base.y,
      width: base.width,
      height: HEADER_HEIGHT,
    };
    const contentRect: Rect = {
      x: base.x,
      y: base.y + HEADER_HEIGHT,
      width: base.width,
      height: Math.max(0, base.height - HEADER_HEIGHT),
    };
    return {
      panes: [
        {
          paneId: options.zoomedPaneId,
          rect: base,
          headerRect,
          contentRect,
          reservesTrafficLights: reserve,
        },
      ],
      gutters: [],
    };
  }
  let isFirstLeaf = true;

  const visit = (node: SplitTreeNode, rect: Rect, path: string): void => {
    if (node.type === 'leaf') {
      const headerRect: Rect = {
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: HEADER_HEIGHT,
      };
      const contentRect: Rect = {
        x: rect.x,
        y: rect.y + HEADER_HEIGHT,
        width: rect.width,
        height: Math.max(0, rect.height - HEADER_HEIGHT),
      };
      const reservesTrafficLights = isFirstLeaf && reserve;
      isFirstLeaf = false;
      panes.push({
        paneId: node.paneId,
        rect,
        headerRect,
        contentRect,
        reservesTrafficLights,
      });
      return;
    }

    const count = node.children.length;
    if (count === 0) return;
    if (count === 1) {
      visit(node.children[0]!, rect, path);
      return;
    }
    const normWeights = normalizeWeights(node.weights, count);
    const split = computeSplitChildrenRects(rect, node.direction, normWeights);
    for (let i = 0; i < count - 1; i += 1) {
      const gutterRect = split.gutters[i]!;
      const pairSum = normWeights[i]! + normWeights[i + 1]!;
      const localRatio = pairSum > 0 ? normWeights[i]! / pairSum : 0.5;
      gutters.push({
        splitPath: formatGutterPath(path, i),
        direction: node.direction,
        rect: gutterRect,
        hitRect: gutterHitRect(gutterRect, node.direction),
        ratio: localRatio,
      });
    }
    for (let i = 0; i < count; i += 1) {
      visit(node.children[i]!, split.children[i]!, childSplitPath(path, i));
    }
  };

  visit(root, base, '');
  return { panes, gutters };
}

/** Minimum extent of a subtree along an axis, accounting for nested splits. */
export function minimumExtent(node: SplitTreeNode, axis: SplitDirection): number {
  if (node.type === 'leaf') {
    return axis === 'horizontal' ? MIN_PANE_WIDTH : MIN_PANE_HEIGHT;
  }
  if (node.children.length === 0) return 0;
  if (node.direction === axis) {
    let total = (node.children.length - 1) * GUTTER_SIZE;
    for (const child of node.children) {
      total += minimumExtent(child, axis);
    }
    return total;
  }
  let max = 0;
  for (const child of node.children) {
    const extent = minimumExtent(child, axis);
    if (extent > max) max = extent;
  }
  return max;
}

export function collectLeafIds(node: SplitTreeNode | null): string[] {
  if (!node) return [];
  const ids: string[] = [];
  const visit = (current: SplitTreeNode): void => {
    if (current.type === 'leaf') {
      ids.push(current.paneId);
      return;
    }
    for (const child of current.children) {
      visit(child);
    }
  };
  visit(node);
  return ids;
}

export function countLeaves(node: SplitTreeNode | null): number {
  if (!node) return 0;
  if (node.type === 'leaf') return 1;
  let total = 0;
  for (const child of node.children) {
    total += countLeaves(child);
  }
  return total;
}

export function findLeafNode(node: SplitTreeNode | null, paneId: string): LeafNode | null {
  if (!node) return null;
  if (node.type === 'leaf') return node.paneId === paneId ? node : null;
  for (const child of node.children) {
    const found = findLeafNode(child, paneId);
    if (found) return found;
  }
  return null;
}

export function containsPane(node: SplitTreeNode | null, paneId: string): boolean {
  return findLeafNode(node, paneId) !== null;
}

/** Immutably replaces the leaf for `paneId`; returns the same node if absent. */
export function replaceLeaf(
  node: SplitTreeNode,
  paneId: string,
  replacement: SplitTreeNode,
): SplitTreeNode {
  if (node.type === 'leaf') {
    return node.paneId === paneId ? replacement : node;
  }
  let changed = false;
  const nextChildren = node.children.map((child) => {
    const updated = replaceLeaf(child, paneId, replacement);
    if (updated !== child) changed = true;
    return updated;
  });
  if (!changed) return node;
  return normalizeSplitTree({ ...node, children: nextChildren }) ?? node;
}

/**
 * Inserts `newPaneId` immediately before or after `targetPaneId` along `direction`.
 * - If `targetPaneId`'s parent `SplitNode` matches `direction`, inserts directly into
 *   that container and re-equalizes its `weights` to uniform `[1/n, ..., 1/n]`.
 * - Otherwise wraps `targetPaneId` in a new 2-child orthogonal `SplitNode` with
 *   `weights: [0.5, 0.5]` (or `[pairFirstWeight, 1 - pairFirstWeight]` when specified).
 */
export function insertLeafNearTarget(
  node: SplitTreeNode,
  targetPaneId: string,
  newPaneId: string,
  direction: SplitDirection,
  insertBefore: boolean,
  options?: InsertLeafOptions,
): SplitTreeNode {
  const newLeaf: LeafNode = { type: 'leaf', paneId: newPaneId };
  if (node.type === 'leaf') {
    if (node.paneId !== targetPaneId) return node;
    const firstWeight =
      options?.pairFirstWeight !== undefined &&
      Number.isFinite(options.pairFirstWeight) &&
      options.pairFirstWeight > 0 &&
      options.pairFirstWeight < 1
        ? options.pairFirstWeight
        : 0.5;
    return {
      type: 'split',
      direction,
      children: insertBefore ? [newLeaf, node] : [node, newLeaf],
      weights: [firstWeight, 1 - firstWeight],
    };
  }

  if (node.direction === direction) {
    const directIdx = node.children.findIndex(
      (child) => child.type === 'leaf' && child.paneId === targetPaneId,
    );
    if (directIdx !== -1) {
      const insertAt = insertBefore ? directIdx : directIdx + 1;
      const nextChildren = [
        ...node.children.slice(0, insertAt),
        newLeaf,
        ...node.children.slice(insertAt),
      ];
      return {
        ...node,
        children: nextChildren,
        weights: uniformWeights(nextChildren.length),
      };
    }
  }

  for (let i = 0; i < node.children.length; i += 1) {
    const child = node.children[i]!;
    const updated = insertLeafNearTarget(
      child,
      targetPaneId,
      newPaneId,
      direction,
      insertBefore,
      options,
    );
    if (updated !== child) {
      const nextChildren = [...node.children];
      nextChildren[i] = updated;
      return { ...node, children: nextChildren };
    }
  }
  return node;
}

/**
 * Inserts `newPaneId` at an outer workspace edge. If `root` is already a `SplitNode`
 * with the matching `direction`, prepends/appends to the root container and
 * re-equalizes root `weights` to `[1/n, ..., 1/n]`; otherwise wraps `root` in a new
 * 2-child container with `[0.5, 0.5]`.
 */
export function insertLeafAtEdge(
  root: SplitTreeNode | null,
  newPaneId: string,
  direction: SplitDirection,
  insertFirst: boolean,
): SplitTreeNode {
  const newLeaf: LeafNode = { type: 'leaf', paneId: newPaneId };
  if (!root) return newLeaf;
  if (root.type === 'split' && root.direction === direction) {
    const nextChildren = insertFirst ? [newLeaf, ...root.children] : [...root.children, newLeaf];
    return {
      ...root,
      children: nextChildren,
      weights: uniformWeights(nextChildren.length),
    };
  }
  return {
    type: 'split',
    direction,
    children: insertFirst ? [newLeaf, root] : [root, newLeaf],
    weights: [0.5, 0.5],
  };
}

/**
 * Immutably removes a leaf from its container, re-equalizing remaining siblings
 * in the affected container, unwrapping single-child containers, and flattening
 * if an unwrapped child matches its grandparent's direction. Returns `null` when
 * the root itself was the removed leaf.
 */
export function removeLeaf(node: SplitTreeNode, paneId: string): SplitTreeNode | null {
  if (node.type === 'leaf') {
    return node.paneId === paneId ? null : node;
  }

  for (let i = 0; i < node.children.length; i += 1) {
    const child = node.children[i]!;
    const updated = removeLeaf(child, paneId);
    if (updated === child) continue;

    if (updated === null) {
      const remaining = node.children.filter((_, idx) => idx !== i);
      if (remaining.length === 0) return null;
      if (remaining.length === 1) return remaining[0]!;
      return {
        ...node,
        children: remaining,
        weights: uniformWeights(remaining.length),
      };
    }

    if (updated.type === 'split' && updated.direction === node.direction) {
      const flatChildren = [
        ...node.children.slice(0, i),
        ...updated.children,
        ...node.children.slice(i + 1),
      ];
      return {
        ...node,
        children: flatChildren,
        weights: uniformWeights(flatChildren.length),
      };
    }

    const nextChildren = [...node.children];
    nextChildren[i] = updated;
    return { ...node, children: nextChildren };
  }

  return node;
}

/**
 * Parses a gutter path `${nodePath}:${gutterIndex}` (e.g. `':0'`, `':1'`, `'0:0'`,
 * `'1.2:0'`) or legacy bare `nodePath` (`''`, `'0'`, `'0.1'`) as gutter index `0`.
 */
export function parseGutterPath(
  splitPath: string,
): { segments: readonly number[]; gutterIndex: number } | null {
  let nodePart = splitPath;
  let gutterIndex = 0;
  const colonIdx = splitPath.indexOf(':');
  if (colonIdx !== -1) {
    if (splitPath.indexOf(':', colonIdx + 1) !== -1) return null;
    nodePart = splitPath.slice(0, colonIdx);
    const indexPart = splitPath.slice(colonIdx + 1);
    if (!/^\d+$/.test(indexPart)) return null;
    gutterIndex = Number(indexPart);
    if (!Number.isSafeInteger(gutterIndex) || gutterIndex < 0) return null;
  }
  if (nodePart === '') {
    return { segments: [], gutterIndex };
  }
  if (!/^\d+(?:\.\d+)*$/.test(nodePart)) return null;
  const segments = nodePart.split('.').map((part) => Number(part));
  if (segments.some((seg) => !Number.isSafeInteger(seg) || seg < 0)) return null;
  return { segments, gutterIndex };
}

/** Finds the split node, container rect, and gutter index at a split/gutter path. */
export function findSplitAtPath(
  root: SplitTreeNode | null,
  splitPath: string,
  workspaceRect: Rect,
): SplitTarget | null {
  if (!root) return null;
  const parsed = parseGutterPath(splitPath);
  if (parsed === null) return null;
  const { segments, gutterIndex } = parsed;
  let node: SplitTreeNode = root;
  let rect = normalizeRect(workspaceRect);
  for (const segment of segments) {
    if (node.type !== 'split') return null;
    if (segment < 0 || segment >= node.children.length) return null;
    const split = computeSplitChildrenRects(rect, node.direction, node.weights);
    node = node.children[segment]!;
    rect = split.children[segment]!;
  }
  if (node.type !== 'split') return null;
  if (gutterIndex < 0 || gutterIndex >= node.children.length - 1) return null;
  return { node, rect, gutterIndex };
}

/** Immutably updates the normalized `weights` of the split node at `splitPath`. */
export function updateSplitWeightsAtPath(
  root: SplitTreeNode | null,
  splitPath: string,
  weights: readonly number[],
): SplitTreeNode | null {
  if (!root) return null;
  const parsed = parseGutterPath(splitPath);
  if (parsed === null) return null;
  const { segments } = parsed;
  const update = (node: SplitTreeNode, index: number): SplitTreeNode | null => {
    if (index === segments.length) {
      if (node.type !== 'split') return null;
      if (weights.length !== node.children.length) return null;
      return { ...node, weights: normalizeWeights(weights, node.children.length) };
    }
    if (node.type !== 'split') return null;
    const segment = segments[index]!;
    if (segment < 0 || segment >= node.children.length) return null;
    const updatedChild = update(node.children[segment]!, index + 1);
    if (updatedChild === null) return null;
    const nextChildren = [...node.children];
    nextChildren[segment] = updatedChild;
    return { ...node, children: nextChildren };
  };
  return update(root, 0);
}

/**
 * Immutably updates the local pair ratio at gutter `splitPath`, modifying only
 * `weights[gutterIndex]` and `weights[gutterIndex + 1]` while preserving their sum.
 */
export function updateSplitRatioAtPath(
  root: SplitTreeNode | null,
  splitPath: string,
  ratio: number,
): SplitTreeNode | null {
  if (!root || !Number.isFinite(ratio) || ratio <= 0 || ratio >= 1) return null;
  const parsed = parseGutterPath(splitPath);
  if (parsed === null) return null;
  const { segments, gutterIndex } = parsed;
  const update = (node: SplitTreeNode, index: number): SplitTreeNode | null => {
    if (index === segments.length) {
      if (node.type !== 'split') return null;
      if (gutterIndex < 0 || gutterIndex >= node.children.length - 1) return null;
      const norm = normalizeWeights(node.weights, node.children.length);
      const pairSum = norm[gutterIndex]! + norm[gutterIndex + 1]!;
      const nextWeights = [...norm];
      nextWeights[gutterIndex] = pairSum * ratio;
      nextWeights[gutterIndex + 1] = pairSum * (1 - ratio);
      return { ...node, weights: normalizeWeights(nextWeights, node.children.length) };
    }
    if (node.type !== 'split') return null;
    const segment = segments[index]!;
    if (segment < 0 || segment >= node.children.length) return null;
    const updatedChild = update(node.children[segment]!, index + 1);
    if (updatedChild === null) return null;
    const nextChildren = [...node.children];
    nextChildren[segment] = updatedChild;
    return { ...node, children: nextChildren };
  };
  return update(root, 0);
}

/**
 * Immutably resets every `SplitNode` in the tree to uniform `weights` (`1 / children.length`),
 * flattening any non-canonical same-direction children. Returns the same node reference
 * when the tree is already canonical and equalized.
 */
export function equalizeSplitTree(node: SplitTreeNode | null): SplitTreeNode | null {
  if (!node || node.type === 'leaf') return node;

  let structureChanged = false;
  const flatChildren: SplitTreeNode[] = [];
  for (const rawChild of node.children) {
    const equalizedChild = equalizeSplitTree(rawChild);
    if (!equalizedChild) {
      structureChanged = true;
      continue;
    }
    if (equalizedChild !== rawChild) structureChanged = true;
    if (equalizedChild.type === 'split' && equalizedChild.direction === node.direction) {
      structureChanged = true;
      flatChildren.push(...equalizedChild.children);
    } else {
      flatChildren.push(equalizedChild);
    }
  }

  if (flatChildren.length === 0) return null;
  if (flatChildren.length === 1) return flatChildren[0]!;

  const uniform = uniformWeights(flatChildren.length);
  const weightsAlreadyUniform =
    !structureChanged &&
    node.weights.length === flatChildren.length &&
    node.weights.every((weight, idx) => Math.abs(weight - uniform[idx]!) < 1e-12);

  if (weightsAlreadyUniform) {
    return node;
  }
  return {
    ...node,
    children: flatChildren,
    weights: uniform,
  };
}

/**
 * Immutably flips the immediate parent split node of `paneId` between
 * `'horizontal'` and `'vertical'`, flattening if it now matches its parent's
 * or child's direction while keeping normalized weights valid. Returns the
 * same node reference when `paneId` is absent or is the sole root leaf.
 */
export function rotateSplitForPane(
  node: SplitTreeNode | null,
  paneId: string,
): SplitTreeNode | null {
  if (!node || node.type === 'leaf') return node;
  const hasDirectLeaf = node.children.some(
    (child) => child.type === 'leaf' && child.paneId === paneId,
  );
  if (hasDirectLeaf) {
    const flipped: SplitNode = {
      ...node,
      direction: node.direction === 'horizontal' ? 'vertical' : 'horizontal',
    };
    return normalizeSplitTree(flipped) ?? flipped;
  }
  for (let i = 0; i < node.children.length; i += 1) {
    const child = node.children[i]!;
    const nextChild = rotateSplitForPane(child, paneId);
    if (nextChild !== child && nextChild) {
      const nextChildren = [...node.children];
      nextChildren[i] = nextChild;
      const updated: SplitNode = { ...node, children: nextChildren };
      return normalizeSplitTree(updated) ?? updated;
    }
  }
  return node;
}

/**
 * Immutably swaps two leaf pane IDs in a single pass while preserving the
 * split tree's structure, directions, and weights.
 */
export function swapLeaves(
  node: SplitTreeNode | null,
  paneIdA: string,
  paneIdB: string,
): SplitTreeNode | null {
  if (!node || paneIdA === paneIdB) return node;
  if (!containsPane(node, paneIdA) || !containsPane(node, paneIdB)) return node;
  const visit = (current: SplitTreeNode): SplitTreeNode => {
    if (current.type === 'leaf') {
      if (current.paneId === paneIdA) return { type: 'leaf', paneId: paneIdB };
      if (current.paneId === paneIdB) return { type: 'leaf', paneId: paneIdA };
      return current;
    }
    let changed = false;
    const nextChildren = current.children.map((child) => {
      const updated = visit(child);
      if (updated !== child) changed = true;
      return updated;
    });
    if (!changed) return current;
    return { ...current, children: nextChildren };
  };
  return visit(node);
}
