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
  SplitTreeNode,
} from './types.ts';
import type { PaneGeometry } from './layout.ts';
import {
  FLOATING_DEFAULT_HEIGHT,
  FLOATING_DEFAULT_WIDTH,
  FLOATING_HEADER_HEIGHT,
  FLOATING_MIN_HEIGHT,
  FLOATING_MIN_WIDTH,
  GUTTER_SIZE,
  clampFloatingRect,
  computeSplitChildrenRects,
  computeSplitRects,
  containsPane,
  countLeaves,
  insertLeafAtEdge,
  insertLeafNearTarget,
  layoutSplitTree,
  normalizeRect,
  removeLeaf,
  replaceLeaf,
  swapLeaves as swapTreeLeaves,
} from './layout.ts';

export const DOCK_TARGET_SIZE = 32;
export const DOCK_TARGET_GAP = 8;
export const DOCK_CLUSTER_SIZE = DOCK_TARGET_SIZE * 3 + DOCK_TARGET_GAP * 2;
export const EDGE_TARGET_INSET = 8;
/** Distance from a workspace edge at which an edge dock activates. */
export const EDGE_PROXIMITY = 40;
/** Outer edge margin inside a source pane at which an in-app link drag wakes the overlay. */
export const LINK_DRAG_EDGE_MARGIN = 40;

type PaneDropKind = 'pane-left' | 'pane-right' | 'pane-top' | 'pane-bottom' | 'pane-swap';
export type LinkPaneDropKind = 'pane-left' | 'pane-right' | 'pane-top' | 'pane-bottom' | 'pane-navigate';
type EdgeDropKind = 'edge-left' | 'edge-right' | 'edge-top' | 'edge-bottom';

const PANE_TARGET_KINDS: readonly PaneDropKind[] = [
  'pane-left',
  'pane-right',
  'pane-top',
  'pane-bottom',
  'pane-swap',
];

const LINK_PANE_TARGET_KINDS: readonly LinkPaneDropKind[] = [
  'pane-left',
  'pane-right',
  'pane-top',
  'pane-bottom',
  'pane-navigate',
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
  'pane-navigate': 'Open here',
  'edge-left': 'Dock to left edge',
  'edge-right': 'Dock to right edge',
  'edge-top': 'Dock to top edge',
  'edge-bottom': 'Dock to bottom edge',
  'float-detach': 'Float pane',
  'tab-bar': 'New tab',
};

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

/** 112 × 112 cross cluster for link drops (center target navigates hovered pane). */
export function computeLinkPaneTargetRects(paneRect: Rect): Record<LinkPaneDropKind, Rect> {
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
    'pane-navigate': { x: clusterX + step, y: clusterY + step, width: size, height: size },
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

interface ParsedHttpUrl {
  readonly protocol: string;
  readonly hostname: string;
  toString(): string;
}

type UrlCtor = new (input: string) => ParsedHttpUrl;

function getUrlConstructor(): UrlCtor | null {
  const ctor = (globalThis as unknown as { URL?: UrlCtor }).URL;
  return typeof ctor === 'function' ? ctor : null;
}

/**
 * Strict URL sanitizer for link drags and drops.
 * Only accepts canonical `http:` or `https:` URLs with a non-empty hostname and
 * no ASCII control characters. Explicitly rejects `javascript:`, `file:`,
 * `data:`, `blob:`, `vbscript:`, `about:`, `mailto:`, and malformed input.
 */
export function sanitizeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 8192) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  const UrlClass = getUrlConstructor();
  if (!UrlClass) return null;
  let parsed: ParsedHttpUrl;
  try {
    parsed = new UrlClass(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  if (!parsed.hostname) return null;
  return parsed.toString();
}

/**
 * Parses an RFC 2483 `text/uri-list` payload, skipping blank lines and `#`
 * comment lines, and returns the first valid `http:` or `https:` URL.
 */
export function parseUriList(uriList: unknown): string | null {
  if (typeof uriList !== 'string' || !uriList) return null;
  const lines = uriList.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const sanitized = sanitizeHttpUrl(line);
    if (sanitized) return sanitized;
  }
  return null;
}

/**
 * Extracts a strict `http:` / `https:` URL from a drag-and-drop payload:
 * prefers `url`, then `text/uri-list`, and falls back to `text/plain` only
 * when the plain text parses as a valid `http:` or `https:` URL.
 */
export function parseDroppedLinkUrl(payload: DroppedLinkUrlPayload): string | null {
  if (payload.url) {
    const direct = sanitizeHttpUrl(payload.url);
    if (direct) return direct;
  }
  if (payload.uriList) {
    const fromList = parseUriList(payload.uriList);
    if (fromList) return fromList;
  }
  if (payload.plainText) {
    const fromPlain = sanitizeHttpUrl(payload.plainText);
    if (fromPlain) return fromPlain;
  }
  return null;
}

/** Derives a clean display label for a dragged link from its title or hostname. */
export function linkTitleFallback(url: string, rawTitle?: string | null): string {
  const trimmed = typeof rawTitle === 'string' ? rawTitle.replace(/\s+/g, ' ').trim() : '';
  if (trimmed) return trimmed;
  const sanitized = sanitizeHttpUrl(url);
  if (!sanitized) return 'Link';
  const UrlClass = getUrlConstructor();
  if (!UrlClass) return sanitized;
  try {
    const parsed = new UrlClass(sanitized);
    const host = parsed.hostname.replace(/^www\./i, '');
    return host || sanitized;
  } catch {
    return sanitized;
  }
}

/**
 * Determines whether a link drag should wake Tilde's docking overlay.
 * Stays quiet inside the source pane's interior so text selection and in-page
 * drag-and-drop (Notion, Linear, Trello, Gmail) remain untouched.
 */
export function shouldActivateLinkDragOverlay(input: LinkDragActivationInput): boolean {
  if (input.altPressed === true) return true;

  const { pointer, sourcePaneRect, tabBarRect } = input;
  if (tabBarRect && tabBarRect.width > 0 && tabBarRect.height > 0) {
    if (pointInRect(normalizeRect(tabBarRect), pointer)) return true;
  }

  if (!sourcePaneRect || sourcePaneRect.width <= 0 || sourcePaneRect.height <= 0) {
    return true;
  }

  const rect = normalizeRect(sourcePaneRect);
  // Crossed out of the source pane (into a gutter, another pane, or shell chrome).
  if (!pointInRect(rect, pointer)) return true;

  const requestedMargin =
    typeof input.edgeMargin === 'number' && Number.isFinite(input.edgeMargin) && input.edgeMargin >= 0
      ? input.edgeMargin
      : LINK_DRAG_EDGE_MARGIN;
  const maxSafeMargin = Math.floor(Math.min(rect.width, rect.height) / 3);
  const margin = Math.min(requestedMargin, Math.max(0, maxSafeMargin));

  const dLeft = pointer.x - rect.x;
  const dRight = rect.x + rect.width - pointer.x;
  const dTop = pointer.y - rect.y;
  const dBottom = rect.y + rect.height - pointer.y;
  return dLeft <= margin || dRight <= margin || dTop <= margin || dBottom <= margin;
}

function isPaneKind(kind: DropZoneKind): kind is PaneDropKind {
  return (
    kind === 'pane-left' ||
    kind === 'pane-right' ||
    kind === 'pane-top' ||
    kind === 'pane-bottom' ||
    kind === 'pane-swap'
  );
}

function isPaneSplitKind(kind: DropZoneKind): boolean {
  return (
    kind === 'pane-left' ||
    kind === 'pane-right' ||
    kind === 'pane-top' ||
    kind === 'pane-bottom'
  );
}

function isEdgeKind(kind: DropZoneKind): kind is EdgeDropKind {
  return kind.startsWith('edge-');
}

interface LeafContext {
  rect: Rect;
  parentRect: Rect | null;
  siblings: readonly SplitTreeNode[];
}

function findLeafContext(node: SplitTreeNode | null, paneId: string, rect: Rect): LeafContext | null {
  if (!node) return null;
  if (node.type === 'leaf') {
    return node.paneId === paneId ? { rect, parentRect: null, siblings: [] } : null;
  }
  const split = computeSplitChildrenRects(rect, node.direction, node.weights);
  for (let i = 0; i < node.children.length; i += 1) {
    const child = node.children[i]!;
    const childRect = split.children[i]!;
    if (child.type === 'leaf' && child.paneId === paneId) {
      const siblings = node.children.filter((_, idx) => idx !== i);
      return { rect: childRect, parentRect: rect, siblings };
    }
  }
  for (let i = 0; i < node.children.length; i += 1) {
    const found = findLeafContext(node.children[i]!, paneId, split.children[i]!);
    if (found) return found;
  }
  return null;
}

function buildSourceReflowLabel(
  context: LeafContext | null,
  paneTitles?: Readonly<Record<string, string | undefined>>,
): string {
  if (!context || !context.parentRect || context.siblings.length === 0) return 'No reflow';
  const width = Math.max(0, Math.round(context.parentRect.width));
  const height = Math.max(0, Math.round(context.parentRect.height));
  if (context.siblings.length === 1 && context.siblings[0]!.type === 'leaf') {
    const rawTitle = paneTitles?.[context.siblings[0]!.paneId] ?? '';
    const title = rawTitle.trim() || 'Pane';
    return `${title} reflows to ${width} × ${height}`;
  }
  let count = 0;
  for (const sibling of context.siblings) {
    count += countLeaves(sibling);
  }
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
  if (
    kind === 'pane-swap' ||
    kind === 'pane-navigate' ||
    kind === 'float-detach' ||
    kind === 'tab-bar'
  ) {
    return base;
  }
  return `${base} · ${previewRect.width} × ${previewRect.height}`;
}

/**
 * Computes the clamped floating preview rect centered around the drag pointer
 * during an `⌥`-drag detach gesture.
 */
export function computeFloatDetachPreviewRect(
  workspaceRect: Rect,
  pointer: Point,
  sourceRect?: Rect | null,
): Rect {
  const viewport = normalizeRect(workspaceRect);
  const width = sourceRect
    ? Math.min(FLOATING_DEFAULT_WIDTH, Math.max(FLOATING_MIN_WIDTH, Math.round(sourceRect.width)))
    : FLOATING_DEFAULT_WIDTH;
  const height = sourceRect
    ? Math.min(FLOATING_DEFAULT_HEIGHT, Math.max(FLOATING_MIN_HEIGHT, Math.round(sourceRect.height)))
    : FLOATING_DEFAULT_HEIGHT;
  const x = Math.round(pointer.x - width / 2);
  const y = Math.round(pointer.y - FLOATING_HEADER_HEIGHT / 2);
  return clampFloatingRect({ x, y, width, height }, viewport);
}

function computeEdgeRemainderRect(
  kind: EdgeDropKind,
  workspaceRect: Rect,
  previewRect: Rect,
): Rect {
  switch (kind) {
    case 'edge-left': {
      const x = previewRect.x + previewRect.width + GUTTER_SIZE;
      return {
        x,
        y: workspaceRect.y,
        width: Math.max(0, workspaceRect.x + workspaceRect.width - x),
        height: workspaceRect.height,
      };
    }
    case 'edge-right':
      return {
        x: workspaceRect.x,
        y: workspaceRect.y,
        width: Math.max(0, previewRect.x - workspaceRect.x - GUTTER_SIZE),
        height: workspaceRect.height,
      };
    case 'edge-top': {
      const y = previewRect.y + previewRect.height + GUTTER_SIZE;
      return {
        x: workspaceRect.x,
        y,
        width: workspaceRect.width,
        height: Math.max(0, workspaceRect.y + workspaceRect.height - y),
      };
    }
    case 'edge-bottom':
    default:
      return {
        x: workspaceRect.x,
        y: workspaceRect.y,
        width: workspaceRect.width,
        height: Math.max(0, previewRect.y - workspaceRect.y - GUTTER_SIZE),
      };
  }
}

function buildActiveDrop(
  kind: DropZoneKind,
  targetPaneId: string | undefined,
  workspaceRect: Rect,
  currentTargetRect: Rect | null,
  root: SplitTreeNode | null,
  previewPaneId: string,
  allowExternal: boolean,
): ActiveDrop | null {
  if (kind === 'pane-swap' || kind === 'pane-navigate') {
    if (!targetPaneId || !currentTargetRect) return null;
    return {
      kind,
      targetPaneId,
      previewRect: currentTargetRect,
      label: formatDropLabel(kind, currentTargetRect),
    };
  }
  const paneKind = isPaneSplitKind(kind);
  if (paneKind && !targetPaneId) return null;

  if (root) {
    const syntheticDrop: ActiveDrop = {
      kind,
      ...(paneKind && targetPaneId ? { targetPaneId } : {}),
      previewRect: workspaceRect,
      label: '',
    };
    const postDropRoot = applyDrop(root, previewPaneId, syntheticDrop, { allowExternal });
    if (postDropRoot) {
      const postLayout = layoutSplitTree(postDropRoot, workspaceRect, {
        reservesTrafficLights: false,
      });
      const previewPane = postLayout.panes.find((pane) => pane.paneId === previewPaneId);
      if (previewPane) {
        const previewRect = previewPane.rect;
        let remainderRect: Rect | undefined;
        if (paneKind && targetPaneId) {
          remainderRect = postLayout.panes.find((pane) => pane.paneId === targetPaneId)?.rect;
        } else if (isEdgeKind(kind)) {
          remainderRect = computeEdgeRemainderRect(kind, workspaceRect, previewRect);
        }
        const drop: ActiveDrop = {
          kind,
          previewRect,
          ...(remainderRect ? { remainderRect } : {}),
          label: formatDropLabel(kind, previewRect),
        };
        if (paneKind && targetPaneId) drop.targetPaneId = targetPaneId;
        return drop;
      }
    }
  }

  const baseRect = paneKind ? currentTargetRect : workspaceRect;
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
 * Resolves link-drop docking targets and the active drop for a dragged URL.
 * Supports splitting any hovered pane (including the source pane itself),
 * navigating a hovered pane via its center `'pane-navigate'` target, full-span
 * workspace outer edge splits, `'tab-bar'` new-tab drops, and `⌥` floating
 * pane creation anywhere.
 */
export function resolveLinkDocking(input: LinkDockingInput): DockingResolution {
  const { root, pointer } = input;
  const altPressed = input.altPressed === true;
  const workspaceRect = normalizeRect(input.workspaceRect);
  const tabBarRect =
    input.tabBarRect && input.tabBarRect.width > 0 && input.tabBarRect.height > 0
      ? normalizeRect(input.tabBarRect)
      : null;

  if (altPressed) {
    const previewRect = computeFloatDetachPreviewRect(workspaceRect, pointer);
    return {
      hoveredPaneId: null,
      targets: [],
      activeDrop: {
        kind: 'float-detach',
        previewRect,
        label: DROP_KIND_LABELS['float-detach'],
      },
      sourceReflowLabel: '',
    };
  }

  const edgeRects = computeEdgeTargetRects(workspaceRect);
  const edgeTargets: DockTargetOption[] = EDGE_TARGET_KINDS.map((kind) => ({
    kind,
    rect: edgeRects[kind],
    active: false,
  }));

  if (tabBarRect && pointInRect(tabBarRect, pointer)) {
    return {
      hoveredPaneId: null,
      targets: edgeTargets,
      activeDrop: {
        kind: 'tab-bar',
        previewRect: tabBarRect,
        label: DROP_KIND_LABELS['tab-bar'],
      },
      sourceReflowLabel: '',
    };
  }

  if (!root || input.panes.length === 0) {
    let activeKind: EdgeDropKind | null = null;
    const edgeHit = edgeTargets.find((target) => pointInRect(target.rect, pointer));
    if (edgeHit) {
      activeKind = edgeHit.kind as EdgeDropKind;
    } else if (pointInRect(workspaceRect, pointer)) {
      activeKind = edgeProximity(workspaceRect, pointer) ?? 'edge-left';
    }
    const activeDrop: ActiveDrop | null = activeKind
      ? {
          kind: activeKind,
          previewRect: workspaceRect,
          label: formatDropLabel(activeKind, workspaceRect),
        }
      : null;
    const activeKey = activeDrop ? targetKey(activeDrop.kind, activeDrop.targetPaneId) : null;
    return {
      hoveredPaneId: null,
      targets: edgeTargets.map((target) => ({
        ...target,
        active: activeKey !== null && targetKey(target.kind, target.targetPaneId) === activeKey,
      })),
      activeDrop,
      sourceReflowLabel: '',
    };
  }

  // Include the source pane itself so users can split a link directly beside it.
  const hovered = input.panes.find((pane) => pointInRect(pane.rect, pointer)) ?? null;
  const hoveredPaneId = hovered ? hovered.paneId : null;

  const paneTargets: DockTargetOption[] = [];
  if (hovered) {
    const rects = computeLinkPaneTargetRects(hovered.rect);
    for (const kind of LINK_PANE_TARGET_KINDS) {
      paneTargets.push({
        kind,
        targetPaneId: hovered.paneId,
        rect: rects[kind],
        active: false,
      });
    }
  }

  let activeKind: DropZoneKind | null = null;
  let activeTargetPaneId: string | undefined;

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

  let activeDrop: ActiveDrop | null = null;
  if (activeKind) {
    const hoveredRect = hovered ? hovered.rect : null;
    activeDrop = buildActiveDrop(
      activeKind,
      activeTargetPaneId,
      workspaceRect,
      hoveredRect,
      root,
      '__tilde_link_preview__',
      true,
    );
  }

  const activeKey = activeDrop ? targetKey(activeDrop.kind, activeDrop.targetPaneId) : null;
  const targets = [...paneTargets, ...edgeTargets].map((target) => ({
    ...target,
    active: activeKey !== null && targetKey(target.kind, target.targetPaneId) === activeKey,
  }));

  return { hoveredPaneId, targets, activeDrop, sourceReflowLabel: '' };
}

/**
 * Resolves the hovered pane, the visible dock targets and the active drop for
 * a drag pointer in the active tab.
 */
export function resolveDocking(input: DockingInput): DockingResolution {
  if (input.mode === 'link') {
    return resolveLinkDocking({
      workspaceRect: input.workspaceRect,
      tabBarRect: input.tabBarRect,
      panes: input.panes,
      root: input.root,
      pointer: input.pointer,
      sourcePaneId: input.draggedPaneId || null,
      altPressed: input.altPressed,
    });
  }
  const { root, draggedPaneId, pointer, paneTitles } = input;
  const shiftPressed = input.shiftPressed === true;
  const altPressed = input.altPressed === true;
  const workspaceRect = normalizeRect(input.workspaceRect);
  const draggedGeometry = input.panes.find((pane) => pane.paneId === draggedPaneId) ?? null;
  const context = findLeafContext(root, draggedPaneId, workspaceRect);
  const isFloatingDrag =
    input.isFloatingDrag === true || (!draggedGeometry && !context && input.draggedRect !== undefined);
  const sourceReflowLabel = isFloatingDrag
    ? 'Dock floating pane'
    : buildSourceReflowLabel(context, paneTitles);

  if (altPressed) {
    const baseRect = isFloatingDrag ? input.draggedRect : draggedGeometry?.rect;
    if (!baseRect && !isFloatingDrag) {
      return { hoveredPaneId: null, targets: [], activeDrop: null, sourceReflowLabel };
    }
    const previewRect = computeFloatDetachPreviewRect(workspaceRect, pointer, baseRect);
    return {
      hoveredPaneId: null,
      targets: [],
      activeDrop: {
        kind: 'float-detach',
        previewRect,
        label: DROP_KIND_LABELS['float-detach'],
      },
      sourceReflowLabel,
    };
  }

  if (!isFloatingDrag && (!draggedGeometry || !context || countLeaves(root) <= 1)) {
    return { hoveredPaneId: null, targets: [], activeDrop: null, sourceReflowLabel };
  }

  if (isFloatingDrag && (!root || input.panes.length === 0)) {
    const edgeRects = computeEdgeTargetRects(workspaceRect);
    const edgeTargets: DockTargetOption[] = EDGE_TARGET_KINDS.map((kind) => ({
      kind,
      rect: edgeRects[kind],
      active: false,
    }));
    let activeKind: EdgeDropKind | null = null;
    const edgeHit = edgeTargets.find((target) => pointInRect(target.rect, pointer));
    if (edgeHit) {
      activeKind = edgeHit.kind as EdgeDropKind;
    } else if (pointInRect(workspaceRect, pointer)) {
      activeKind = edgeProximity(workspaceRect, pointer) ?? 'edge-left';
    }
    const activeDrop: ActiveDrop | null = activeKind
      ? {
          kind: activeKind,
          previewRect: workspaceRect,
          label: formatDropLabel(activeKind, workspaceRect),
        }
      : null;
    const activeKey = activeDrop ? targetKey(activeDrop.kind, activeDrop.targetPaneId) : null;
    return {
      hoveredPaneId: null,
      targets: edgeTargets.map((target) => ({
        ...target,
        active: activeKey !== null && targetKey(target.kind, target.targetPaneId) === activeKey,
      })),
      activeDrop,
      sourceReflowLabel,
    };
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
    activeDrop = buildActiveDrop(
      activeKind,
      activeTargetPaneId,
      workspaceRect,
      hovered ? hovered.rect : null,
      root,
      draggedPaneId,
      isFloatingDrag,
    );
  }

  const activeKey = activeDrop ? targetKey(activeDrop.kind, activeDrop.targetPaneId) : null;
  const targets = [...paneTargets, ...edgeTargets].map((target) => ({
    ...target,
    active: activeKey !== null && targetKey(target.kind, target.targetPaneId) === activeKey,
  }));

  return { hoveredPaneId, targets, activeDrop, sourceReflowLabel };
}

function draggedLeaf(paneId: string): SplitTreeNode {
  return { type: 'leaf', paneId };
}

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
export function applyDrop(
  root: SplitTreeNode,
  draggedPaneId: string,
  activeDrop: ActiveDrop | null,
  options?: ApplyDropOptions,
): SplitTreeNode;
export function applyDrop(
  root: SplitTreeNode | null,
  draggedPaneId: string,
  activeDrop: ActiveDrop | null,
  options?: ApplyDropOptions,
): SplitTreeNode | null;
export function applyDrop(
  root: SplitTreeNode | null,
  draggedPaneId: string,
  activeDrop: ActiveDrop | null,
  options?: ApplyDropOptions,
): SplitTreeNode | null {
  if (!activeDrop) return root;
  const { kind } = activeDrop;
  if (kind === 'float-detach') return root;
  if (!isPaneKind(kind) && !isEdgeKind(kind)) return root;

  const allowExternal = options?.allowExternal === true;
  if (!root) {
    return allowExternal ? draggedLeaf(draggedPaneId) : null;
  }

  const isExternalPane = !containsPane(root, draggedPaneId);
  if (isExternalPane) {
    if (!allowExternal) return root;
    if (kind === 'pane-swap') {
      const targetPaneId = activeDrop.targetPaneId;
      if (!targetPaneId || targetPaneId === draggedPaneId) return root;
      if (!containsPane(root, targetPaneId)) return root;
      return replaceLeaf(root, targetPaneId, draggedLeaf(draggedPaneId));
    }
    if (isPaneKind(kind)) {
      const targetPaneId = activeDrop.targetPaneId;
      if (!targetPaneId || targetPaneId === draggedPaneId) return root;
      if (!containsPane(root, targetPaneId)) return root;
      const direction: SplitDirection =
        kind === 'pane-left' || kind === 'pane-right' ? 'horizontal' : 'vertical';
      const draggedFirst = kind === 'pane-left' || kind === 'pane-top';
      return insertLeafNearTarget(root, targetPaneId, draggedPaneId, direction, draggedFirst);
    }
    const direction: SplitDirection =
      kind === 'edge-left' || kind === 'edge-right' ? 'horizontal' : 'vertical';
    const draggedFirst = kind === 'edge-left' || kind === 'edge-top';
    return insertLeafAtEdge(root, draggedPaneId, direction, draggedFirst);
  }

  if (countLeaves(root) <= 1) return root;

  if (kind === 'pane-swap') {
    const targetPaneId = activeDrop.targetPaneId;
    if (!targetPaneId || targetPaneId === draggedPaneId) return root;
    if (!containsPane(root, targetPaneId)) return root;
    return swapTreeLeaves(root, draggedPaneId, targetPaneId) ?? root;
  }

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
    return insertLeafNearTarget(
      afterRemoval,
      targetPaneId,
      draggedPaneId,
      direction,
      draggedFirst,
    );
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
  return insertLeafAtEdge(afterRemoval, draggedPaneId, direction, draggedFirst);
}
