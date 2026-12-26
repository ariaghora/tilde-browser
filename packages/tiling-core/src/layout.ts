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

export function collectLeafIds(node: SplitTreeNode | null): string[] {
  if (!node) return [];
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

export function countLeaves(node: SplitTreeNode | null): number {
  if (!node) return 0;
  if (node.type === 'leaf') return 1;
  return countLeaves(node.first) + countLeaves(node.second);
}

export function findLeafNode(node: SplitTreeNode | null, paneId: string): LeafNode | null {
  if (!node) return null;
  if (node.type === 'leaf') return node.paneId === paneId ? node : null;
  return findLeafNode(node.first, paneId) ?? findLeafNode(node.second, paneId);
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
  root: SplitTreeNode | null,
  splitPath: string,
  workspaceRect: Rect,
): SplitTarget | null {
  if (!root) return null;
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
  root: SplitTreeNode | null,
  splitPath: string,
  ratio: number,
): SplitTreeNode | null {
  if (!root) return null;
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

const EQUALIZE_MIN_RATIO = 0.05;
const EQUALIZE_MAX_RATIO = 0.95;

function axisLeafWeight(node: SplitTreeNode, axis: SplitDirection): number {
  if (node.type === 'leaf') return 1;
  if (node.direction === axis) {
    return axisLeafWeight(node.first, axis) + axisLeafWeight(node.second, axis);
  }
  return Math.max(axisLeafWeight(node.first, axis), axisLeafWeight(node.second, axis));
}

/**
 * Immutably resets every split ratio in the tree proportionally along each
 * split's axis (weighted by leaf count along that axis so N side-by-side or
 * stacked panes become equal width/height). Returns the same node reference
 * when the tree is already equalized.
 */
export function equalizeSplitTree(node: SplitTreeNode | null): SplitTreeNode | null {
  if (!node || node.type === 'leaf') return node;
  const first = equalizeSplitTree(node.first)!;
  const second = equalizeSplitTree(node.second)!;
  const firstWeight = axisLeafWeight(first, node.direction);
  const secondWeight = axisLeafWeight(second, node.direction);
  const rawRatio = firstWeight / (firstWeight + secondWeight);
  const ratio = Math.min(EQUALIZE_MAX_RATIO, Math.max(EQUALIZE_MIN_RATIO, rawRatio));
  if (
    first === node.first &&
    second === node.second &&
    Math.abs(node.ratio - ratio) < 1e-12
  ) {
    return node;
  }
  return { ...node, ratio, first, second };
}

/**
 * Immutably flips the immediate parent split node of `paneId` between
 * `'horizontal'` and `'vertical'`. Returns the same node reference when
 * `paneId` is absent or is the sole root leaf.
 */
export function rotateSplitForPane(
  node: SplitTreeNode | null,
  paneId: string,
): SplitTreeNode | null {
  if (!node || node.type === 'leaf') return node;
  if (
    (node.first.type === 'leaf' && node.first.paneId === paneId) ||
    (node.second.type === 'leaf' && node.second.paneId === paneId)
  ) {
    return {
      ...node,
      direction: node.direction === 'horizontal' ? 'vertical' : 'horizontal',
    };
  }
  const nextFirst = rotateSplitForPane(node.first, paneId);
  if (nextFirst !== node.first && nextFirst) {
    return { ...node, first: nextFirst };
  }
  const nextSecond = rotateSplitForPane(node.second, paneId);
  if (nextSecond !== node.second && nextSecond) {
    return { ...node, second: nextSecond };
  }
  return node;
}

/**
 * Immutably swaps two leaf pane IDs in a single pass while preserving the
 * split tree's structure, directions, and ratios.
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
    const first = visit(current.first);
    const second = visit(current.second);
    if (first === current.first && second === current.second) return current;
    return { ...current, first, second };
  };
  return visit(node);
}
