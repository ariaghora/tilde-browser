/**
 * raddbg-style drag & docking geometry, target resolution, and pure tree
 * mutations for dropping a dragged pane.
 */
import type {
  ActiveDrop,
  DockTargetOption,
  DropZoneKind,
  Point,
  Rect,
  SplitDirection,
  SplitNode,
  SplitTreeNode,
} from './types.ts';
import type { PaneGeometry } from './layout.ts';
import {
  computeSplitRects,
  containsPane,
  countLeaves,
  layoutSplitTree,
  normalizeRect,
  removeLeaf,
  replaceLeaf,
} from './layout.ts';

export const DOCK_TARGET_SIZE = 32;
export const DOCK_TARGET_GAP = 8;
export const DOCK_CLUSTER_SIZE = DOCK_TARGET_SIZE * 3 + DOCK_TARGET_GAP * 2;
export const EDGE_TARGET_INSET = 8;
/** Distance from a workspace edge at which an edge dock activates. */
export const EDGE_PROXIMITY = 40;

type PaneDropKind = 'pane-left' | 'pane-right' | 'pane-top' | 'pane-bottom' | 'pane-swap';
type EdgeDropKind = 'edge-left' | 'edge-right' | 'edge-top' | 'edge-bottom';

const PANE_TARGET_KINDS: readonly PaneDropKind[] = [
  'pane-left',
  'pane-right',
  'pane-top',
  'pane-bottom',
  'pane-swap',
];

const EDGE_TARGET_KINDS: readonly EdgeDropKind[] = [
  'edge-left',
  'edge-right',
  'edge-top',
  'edge-bottom',
];

const DROP_KIND_LABELS: Record<DropZoneKind, string> = {
  'pane-left': 'Split left',
  'pane-right': 'Split right',
  'pane-top': 'Split top',
  'pane-bottom': 'Split bottom',
  'pane-swap': 'Swap pane',
  'edge-left': 'Dock to left edge',
  'edge-right': 'Dock to right edge',
  'edge-top': 'Dock to top edge',
  'edge-bottom': 'Dock to bottom edge',
};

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
export function pointInRect(rect: Rect, point: Point): boolean {
  return (
    point.x >= rect.x &&
    point.x < rect.x + rect.width &&
    point.y >= rect.y &&
    point.y < rect.y + rect.height
  );
}

/** 112 × 112 cross cluster of 32 × 32 icons centred over a pane. */
export function computePaneTargetRects(paneRect: Rect): Record<PaneDropKind, Rect> {
  const rect = normalizeRect(paneRect);
  const clusterX = Math.round(rect.x + rect.width / 2 - DOCK_CLUSTER_SIZE / 2);
  const clusterY = Math.round(rect.y + rect.height / 2 - DOCK_CLUSTER_SIZE / 2);
  const step = DOCK_TARGET_SIZE + DOCK_TARGET_GAP;
  const size = DOCK_TARGET_SIZE;
  return {
    'pane-left': { x: clusterX, y: clusterY + step, width: size, height: size },
    'pane-right': { x: clusterX + step * 2, y: clusterY + step, width: size, height: size },
    'pane-top': { x: clusterX + step, y: clusterY, width: size, height: size },
    'pane-bottom': { x: clusterX + step, y: clusterY + step * 2, width: size, height: size },
    'pane-swap': { x: clusterX + step, y: clusterY + step, width: size, height: size },
  };
}

/** Four 32 × 32 icons sitting 8 pt inside each workspace edge, centred along it. */
export function computeEdgeTargetRects(workspaceRect: Rect): Record<EdgeDropKind, Rect> {
  const rect = normalizeRect(workspaceRect);
  const size = DOCK_TARGET_SIZE;
  const midX = Math.round(rect.x + rect.width / 2) - size / 2;
  const midY = Math.round(rect.y + rect.height / 2) - size / 2;
  const leftX = rect.x + EDGE_TARGET_INSET;
  const rightX = rect.x + rect.width - EDGE_TARGET_INSET - size;
  const topY = rect.y + EDGE_TARGET_INSET;
  const bottomY = rect.y + rect.height - EDGE_TARGET_INSET - size;
  return {
    'edge-left': { x: leftX, y: midY, width: size, height: size },
    'edge-right': { x: rightX, y: midY, width: size, height: size },
    'edge-top': { x: midX, y: topY, width: size, height: size },
    'edge-bottom': { x: midX, y: bottomY, width: size, height: size },
  };
}

function isPaneKind(kind: DropZoneKind): kind is PaneDropKind {
  return kind.startsWith('pane-');
}

function isEdgeKind(kind: DropZoneKind): kind is EdgeDropKind {
  return kind.startsWith('edge-');
}

interface LeafContext {
  rect: Rect;
  parentRect: Rect | null;
  sibling: SplitTreeNode | null;
}

function findLeafContext(node: SplitTreeNode, paneId: string, rect: Rect): LeafContext | null {
  if (node.type === 'leaf') {
    return node.paneId === paneId ? { rect, parentRect: null, sibling: null } : null;
  }
  const split = computeSplitRects(rect, node.direction, node.ratio);
  if (node.first.type === 'leaf' && node.first.paneId === paneId) {
    return { rect: split.first, parentRect: rect, sibling: node.second };
  }
  if (node.second.type === 'leaf' && node.second.paneId === paneId) {
    return { rect: split.second, parentRect: rect, sibling: node.first };
  }
  return findLeafContext(node.first, paneId, split.first) ?? findLeafContext(node.second, paneId, split.second);
}

function buildSourceReflowLabel(
  context: LeafContext | null,
  paneTitles?: Readonly<Record<string, string | undefined>>,
): string {
  if (!context || !context.parentRect || !context.sibling) return 'No reflow';
  const width = Math.max(0, Math.round(context.parentRect.width));
  const height = Math.max(0, Math.round(context.parentRect.height));
  if (context.sibling.type === 'leaf') {
    const rawTitle = paneTitles?.[context.sibling.paneId] ?? '';
    const title = rawTitle.trim() || 'Pane';
    return `${title} reflows to ${width} × ${height}`;
  }
  const count = countLeaves(context.sibling);
  return `${count} ${count === 1 ? 'pane' : 'panes'} reflow to ${width} × ${height}`;
}

function edgeProximity(workspaceRect: Rect, point: Point): EdgeDropKind | null {
  if (!pointInRect(workspaceRect, point)) return null;
  const dLeft = point.x - workspaceRect.x;
  const dRight = workspaceRect.x + workspaceRect.width - point.x;
  const dTop = point.y - workspaceRect.y;
  const dBottom = workspaceRect.y + workspaceRect.height - point.y;
  let best: EdgeDropKind | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  const consider = (kind: EdgeDropKind, distance: number): void => {
    if (distance >= 0 && distance <= EDGE_PROXIMITY && distance < bestDistance) {
      best = kind;
      bestDistance = distance;
    }
  };
  consider('edge-left', dLeft);
  consider('edge-right', dRight);
  consider('edge-top', dTop);
  consider('edge-bottom', dBottom);
  return best;
}

function quadrantZone(paneRect: Rect, point: Point): PaneDropKind {
  const dx = point.x - (paneRect.x + paneRect.width / 2);
  const dy = point.y - (paneRect.y + paneRect.height / 2);
  if (Math.abs(dx) >= Math.abs(dy)) return dx >= 0 ? 'pane-right' : 'pane-left';
  return dy >= 0 ? 'pane-bottom' : 'pane-top';
}

function formatDropLabel(kind: DropZoneKind, previewRect: Rect): string {
  const base = DROP_KIND_LABELS[kind];
  if (kind === 'pane-swap') return base;
  return `${base} · ${previewRect.width} × ${previewRect.height}`;
}

function buildActiveDrop(
  kind: DropZoneKind,
  targetPaneId: string | undefined,
  workspaceRect: Rect,
  currentTargetRect: Rect | null,
  postRemovalTargetRect: Rect | null,
): ActiveDrop | null {
  if (kind === 'pane-swap') {
    if (!targetPaneId || !currentTargetRect) return null;
    return {
      kind,
      targetPaneId,
      previewRect: currentTargetRect,
      label: formatDropLabel(kind, currentTargetRect),
    };
  }
  const paneKind = isPaneKind(kind);
  if (paneKind && !targetPaneId) return null;
  const baseRect = paneKind ? (postRemovalTargetRect ?? currentTargetRect) : workspaceRect;
  if (!baseRect) return null;

  const horizontal =
    kind === 'pane-left' ||
    kind === 'pane-right' ||
    kind === 'edge-left' ||
    kind === 'edge-right';
  const firstIsPreview =
    kind === 'pane-left' ||
    kind === 'pane-top' ||
    kind === 'edge-left' ||
    kind === 'edge-top';
  const split = computeSplitRects(baseRect, horizontal ? 'horizontal' : 'vertical', 0.5);
  const previewRect = firstIsPreview ? split.first : split.second;
  const remainderRect = firstIsPreview ? split.second : split.first;
  const drop: ActiveDrop = {
    kind,
    previewRect,
    remainderRect,
    label: formatDropLabel(kind, previewRect),
  };
  if (paneKind && targetPaneId) drop.targetPaneId = targetPaneId;
  return drop;
}

function targetKey(kind: DropZoneKind, targetPaneId?: string): string {
  return `${kind}|${targetPaneId ?? ''}`;
}

/**
 * Resolves the hovered pane, the visible dock targets and the active drop for
 * a drag pointer in the active tab.
 */
export function resolveDocking(input: DockingInput): DockingResolution {
  const { root, draggedPaneId, pointer, paneTitles } = input;
  const shiftPressed = input.shiftPressed === true;
  const workspaceRect = normalizeRect(input.workspaceRect);
  const draggedGeometry = input.panes.find((pane) => pane.paneId === draggedPaneId) ?? null;
  const context = findLeafContext(root, draggedPaneId, workspaceRect);
  const sourceReflowLabel = buildSourceReflowLabel(context, paneTitles);

  if (!draggedGeometry || !context || countLeaves(root) <= 1) {
    return { hoveredPaneId: null, targets: [], activeDrop: null, sourceReflowLabel };
  }

  const hovered =
    input.panes.find(
      (pane) => pane.paneId !== draggedPaneId && pointInRect(pane.rect, pointer),
    ) ?? null;
  const hoveredPaneId = hovered ? hovered.paneId : null;

  const paneTargets: DockTargetOption[] = [];
  if (hovered) {
    const rects = computePaneTargetRects(hovered.rect);
    for (const kind of PANE_TARGET_KINDS) {
      paneTargets.push({
        kind,
        targetPaneId: hovered.paneId,
        rect: rects[kind],
        active: false,
      });
    }
  }
  const edgeRects = computeEdgeTargetRects(workspaceRect);
  const edgeTargets: DockTargetOption[] = EDGE_TARGET_KINDS.map((kind) => ({
    kind,
    rect: edgeRects[kind],
    active: false,
  }));

  let activeKind: DropZoneKind | null = null;
  let activeTargetPaneId: string | undefined;

  if (shiftPressed && hovered) {
    activeKind = 'pane-swap';
    activeTargetPaneId = hovered.paneId;
  } else {
    const paneHit = hovered
      ? paneTargets.find((target) => pointInRect(target.rect, pointer))
      : undefined;
    if (paneHit && hovered) {
      activeKind = paneHit.kind;
      activeTargetPaneId = hovered.paneId;
    } else {
      const edgeHit = edgeTargets.find((target) => pointInRect(target.rect, pointer));
      if (edgeHit) {
        activeKind = edgeHit.kind;
      } else {
        const proximity = edgeProximity(workspaceRect, pointer);
        if (proximity) {
          activeKind = proximity;
        } else if (hovered) {
          activeKind = quadrantZone(hovered.rect, pointer);
          activeTargetPaneId = hovered.paneId;
        }
      }
    }
  }

  let activeDrop: ActiveDrop | null = null;
  if (activeKind) {
    const afterRemoval = removeLeaf(root, draggedPaneId);
    let postRemovalTargetRect: Rect | null = null;
    if (afterRemoval && activeTargetPaneId && containsPane(afterRemoval, activeTargetPaneId)) {
      const postLayout = layoutSplitTree(afterRemoval, workspaceRect, {
        reservesTrafficLights: false,
      });
      postRemovalTargetRect =
        postLayout.panes.find((pane) => pane.paneId === activeTargetPaneId)?.rect ?? null;
    }
    activeDrop = buildActiveDrop(
      activeKind,
      activeTargetPaneId,
      workspaceRect,
      hovered ? hovered.rect : null,
      postRemovalTargetRect,
    );
  }

  const activeKey = activeDrop ? targetKey(activeDrop.kind, activeDrop.targetPaneId) : null;
  const targets = [...paneTargets, ...edgeTargets].map((target) => ({
    ...target,
    active: activeKey !== null && targetKey(target.kind, target.targetPaneId) === activeKey,
  }));

  return { hoveredPaneId, targets, activeDrop, sourceReflowLabel };
}

function swapLeaves(node: SplitTreeNode, firstPaneId: string, secondPaneId: string): SplitTreeNode {
  if (node.type === 'leaf') {
    if (node.paneId === firstPaneId) return { type: 'leaf', paneId: secondPaneId };
    if (node.paneId === secondPaneId) return { type: 'leaf', paneId: firstPaneId };
    return node;
  }
  const first = swapLeaves(node.first, firstPaneId, secondPaneId);
  const second = swapLeaves(node.second, firstPaneId, secondPaneId);
  if (first === node.first && second === node.second) return node;
  return { ...node, first, second };
}

function draggedLeaf(paneId: string): SplitTreeNode {
  return { type: 'leaf', paneId };
}

/**
 * Pure drop mutation. Handles pane-swap, pane splits and edge docks. Self
 * drops, missing targets, null drops and single-pane workspaces are no-ops
 * that return the original root unchanged.
 */
export function applyDrop(
  root: SplitTreeNode,
  draggedPaneId: string,
  activeDrop: ActiveDrop | null,
): SplitTreeNode {
  if (!activeDrop) return root;
  if (countLeaves(root) <= 1) return root;
  if (!containsPane(root, draggedPaneId)) return root;

  const { kind } = activeDrop;

  if (kind === 'pane-swap') {
    const targetPaneId = activeDrop.targetPaneId;
    if (!targetPaneId || targetPaneId === draggedPaneId) return root;
    if (!containsPane(root, targetPaneId)) return root;
    return swapLeaves(root, draggedPaneId, targetPaneId);
  }

  if (!isPaneKind(kind) && !isEdgeKind(kind)) return root;

  let targetPaneId: string | undefined;
  if (isPaneKind(kind)) {
    targetPaneId = activeDrop.targetPaneId;
    if (!targetPaneId || targetPaneId === draggedPaneId) return root;
    if (!containsPane(root, targetPaneId)) return root;
  }

  const afterRemoval = removeLeaf(root, draggedPaneId);
  if (!afterRemoval) return root;

  if (isPaneKind(kind)) {
    if (!targetPaneId || !containsPane(afterRemoval, targetPaneId)) return root;
    let direction: SplitDirection;
    let draggedFirst: boolean;
    switch (kind) {
      case 'pane-left':
        direction = 'horizontal';
        draggedFirst = true;
        break;
      case 'pane-right':
        direction = 'horizontal';
        draggedFirst = false;
        break;
      case 'pane-top':
        direction = 'vertical';
        draggedFirst = true;
        break;
      case 'pane-bottom':
      default:
        direction = 'vertical';
        draggedFirst = false;
        break;
    }
    const targetLeaf: SplitTreeNode = { type: 'leaf', paneId: targetPaneId };
    const dragged: SplitTreeNode = draggedLeaf(draggedPaneId);
    const replacement: SplitNode = {
      type: 'split',
      direction,
      ratio: 0.5,
      first: draggedFirst ? dragged : targetLeaf,
      second: draggedFirst ? targetLeaf : dragged,
    };
    return replaceLeaf(afterRemoval, targetPaneId, replacement);
  }

  let direction: SplitDirection;
  let draggedFirst: boolean;
  switch (kind) {
    case 'edge-left':
      direction = 'horizontal';
      draggedFirst = true;
      break;
    case 'edge-right':
      direction = 'horizontal';
      draggedFirst = false;
      break;
    case 'edge-top':
      direction = 'vertical';
      draggedFirst = true;
      break;
    case 'edge-bottom':
    default:
      direction = 'vertical';
      draggedFirst = false;
      break;
  }
  const dragged: SplitTreeNode = draggedLeaf(draggedPaneId);
  return {
    type: 'split',
    direction,
    ratio: 0.5,
    first: draggedFirst ? dragged : afterRemoval,
    second: draggedFirst ? afterRemoval : dragged,
  };
}
