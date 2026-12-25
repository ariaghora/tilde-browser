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
import { TILDE_TOKENS } from './tokens.ts';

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

export interface TabLayout {
  panes: PaneGeometry[];
  gutters: GutterSnapshot[];
}

export interface LayoutOptions {
  /** True when the active tab bar mode is `hidden`. */
  reservesTrafficLights?: boolean;
}

export interface SplitRects {
  first: Rect;
  second: Rect;
  gutter: Rect;
  firstLength: number;
  secondLength: number;
}

export interface SplitTarget {
  node: SplitNode;
  rect: Rect;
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

function childSplitPath(parentPath: string, branch: '0' | '1'): string {
  return parentPath === '' ? branch : `${parentPath}.${branch}`;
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
  root: SplitTreeNode,
  workspaceRect: Rect,
  options: LayoutOptions = {},
): TabLayout {
  const panes: PaneGeometry[] = [];
  const gutters: GutterSnapshot[] = [];
  const base = normalizeRect(workspaceRect);
  const reserve = options.reservesTrafficLights === true;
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

    const split = computeSplitRects(rect, node.direction, node.ratio);
    gutters.push({
      splitPath: path,
      direction: node.direction,
      rect: split.gutter,
      hitRect: gutterHitRect(split.gutter, node.direction),
      ratio: node.ratio,
    });
    visit(node.first, split.first, childSplitPath(path, '0'));
    visit(node.second, split.second, childSplitPath(path, '1'));
  };

  visit(root, base, '');
  return { panes, gutters };
}

/** Minimum extent of a subtree along an axis, accounting for nested splits. */
export function minimumExtent(node: SplitTreeNode, axis: SplitDirection): number {
  if (node.type === 'leaf') {
    return axis === 'horizontal' ? MIN_PANE_WIDTH : MIN_PANE_HEIGHT;
  }
  if (node.direction === axis) {
    return minimumExtent(node.first, axis) + GUTTER_SIZE + minimumExtent(node.second, axis);
  }
  return Math.max(minimumExtent(node.first, axis), minimumExtent(node.second, axis));
}

export function collectLeafIds(node: SplitTreeNode): string[] {
  const ids: string[] = [];
  const visit = (current: SplitTreeNode): void => {
    if (current.type === 'leaf') {
      ids.push(current.paneId);
      return;
    }
    visit(current.first);
    visit(current.second);
  };
  visit(node);
  return ids;
}

export function countLeaves(node: SplitTreeNode): number {
  if (node.type === 'leaf') return 1;
  return countLeaves(node.first) + countLeaves(node.second);
}

export function findLeafNode(node: SplitTreeNode, paneId: string): LeafNode | null {
  if (node.type === 'leaf') return node.paneId === paneId ? node : null;
  return findLeafNode(node.first, paneId) ?? findLeafNode(node.second, paneId);
}

export function containsPane(node: SplitTreeNode, paneId: string): boolean {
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
  const first = replaceLeaf(node.first, paneId, replacement);
  const second = replaceLeaf(node.second, paneId, replacement);
  if (first === node.first && second === node.second) return node;
  return { ...node, first, second };
}

/**
 * Immutably removes a leaf, collapsing its parent split so the sibling reflows
 * into the vacated slot. Returns null when the root itself was the leaf.
 */
export function removeLeaf(node: SplitTreeNode, paneId: string): SplitTreeNode | null {
  if (node.type === 'leaf') {
    return node.paneId === paneId ? null : node;
  }
  const first = removeLeaf(node.first, paneId);
  const second = removeLeaf(node.second, paneId);
  if (first === node.first && second === node.second) return node;
  if (first === null) return second;
  if (second === null) return first;
  return { ...node, first, second };
}

function parseSplitPath(splitPath: string): readonly ('0' | '1')[] | null {
  if (splitPath === '') return [];
  if (!/^(?:0|1)(?:\.(?:0|1))*$/.test(splitPath)) return null;
  return splitPath.split('.') as ('0' | '1')[];
}

/** Finds the split node at a split path and its rect in the current layout. */
export function findSplitAtPath(
  root: SplitTreeNode,
  splitPath: string,
  workspaceRect: Rect,
): SplitTarget | null {
  const segments = parseSplitPath(splitPath);
  if (segments === null) return null;
  let node: SplitTreeNode = root;
  let rect = normalizeRect(workspaceRect);
  for (const segment of segments) {
    if (node.type !== 'split') return null;
    const split = computeSplitRects(rect, node.direction, node.ratio);
    if (segment === '0') {
      node = node.first;
      rect = split.first;
    } else {
      node = node.second;
      rect = split.second;
    }
  }
  return node.type === 'split' ? { node, rect } : null;
}

/** Immutably updates the ratio of the split at `splitPath`. */
export function updateSplitRatioAtPath(
  root: SplitTreeNode,
  splitPath: string,
  ratio: number,
): SplitTreeNode | null {
  const segments = parseSplitPath(splitPath);
  if (segments === null) return null;
  const update = (node: SplitTreeNode, index: number): SplitTreeNode | null => {
    if (index === segments.length) {
      if (node.type !== 'split') return null;
      return { ...node, ratio };
    }
    if (node.type !== 'split') return null;
    const segment = segments[index];
    if (segment === '0') {
      const first = update(node.first, index + 1);
      return first === null ? null : { ...node, first };
    }
    const second = update(node.second, index + 1);
    return second === null ? null : { ...node, second };
  };
  return update(root, 0);
}
