"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.EDGE_PROXIMITY = exports.EDGE_TARGET_INSET = exports.DOCK_CLUSTER_SIZE = exports.DOCK_TARGET_GAP = exports.DOCK_TARGET_SIZE = void 0;
exports.pointInRect = pointInRect;
exports.computePaneTargetRects = computePaneTargetRects;
exports.computeEdgeTargetRects = computeEdgeTargetRects;
exports.computeFloatDetachPreviewRect = computeFloatDetachPreviewRect;
exports.resolveDocking = resolveDocking;
exports.applyDrop = applyDrop;
const layout_ts_1 = require("./layout.js");
exports.DOCK_TARGET_SIZE = 32;
exports.DOCK_TARGET_GAP = 8;
exports.DOCK_CLUSTER_SIZE = exports.DOCK_TARGET_SIZE * 3 + exports.DOCK_TARGET_GAP * 2;
exports.EDGE_TARGET_INSET = 8;
/** Distance from a workspace edge at which an edge dock activates. */
exports.EDGE_PROXIMITY = 40;
const PANE_TARGET_KINDS = [
    'pane-left',
    'pane-right',
    'pane-top',
    'pane-bottom',
    'pane-swap',
];
const EDGE_TARGET_KINDS = [
    'edge-left',
    'edge-right',
    'edge-top',
    'edge-bottom',
];
const DROP_KIND_LABELS = {
    'pane-left': 'Split left',
    'pane-right': 'Split right',
    'pane-top': 'Split top',
    'pane-bottom': 'Split bottom',
    'pane-swap': 'Swap pane',
    'edge-left': 'Dock to left edge',
    'edge-right': 'Dock to right edge',
    'edge-top': 'Dock to top edge',
    'edge-bottom': 'Dock to bottom edge',
    'float-detach': 'Float pane',
};
/** Half-open point-in-rect test (left/top inclusive, right/bottom exclusive). */
function pointInRect(rect, point) {
    return (point.x >= rect.x &&
        point.x < rect.x + rect.width &&
        point.y >= rect.y &&
        point.y < rect.y + rect.height);
}
/** 112 × 112 cross cluster of 32 × 32 icons centred over a pane. */
function computePaneTargetRects(paneRect) {
    const rect = (0, layout_ts_1.normalizeRect)(paneRect);
    const clusterX = Math.round(rect.x + rect.width / 2 - exports.DOCK_CLUSTER_SIZE / 2);
    const clusterY = Math.round(rect.y + rect.height / 2 - exports.DOCK_CLUSTER_SIZE / 2);
    const step = exports.DOCK_TARGET_SIZE + exports.DOCK_TARGET_GAP;
    const size = exports.DOCK_TARGET_SIZE;
    return {
        'pane-left': { x: clusterX, y: clusterY + step, width: size, height: size },
        'pane-right': { x: clusterX + step * 2, y: clusterY + step, width: size, height: size },
        'pane-top': { x: clusterX + step, y: clusterY, width: size, height: size },
        'pane-bottom': { x: clusterX + step, y: clusterY + step * 2, width: size, height: size },
        'pane-swap': { x: clusterX + step, y: clusterY + step, width: size, height: size },
    };
}
/** Four 32 × 32 icons sitting 8 pt inside each workspace edge, centred along it. */
function computeEdgeTargetRects(workspaceRect) {
    const rect = (0, layout_ts_1.normalizeRect)(workspaceRect);
    const size = exports.DOCK_TARGET_SIZE;
    const midX = Math.round(rect.x + rect.width / 2) - size / 2;
    const midY = Math.round(rect.y + rect.height / 2) - size / 2;
    const leftX = rect.x + exports.EDGE_TARGET_INSET;
    const rightX = rect.x + rect.width - exports.EDGE_TARGET_INSET - size;
    const topY = rect.y + exports.EDGE_TARGET_INSET;
    const bottomY = rect.y + rect.height - exports.EDGE_TARGET_INSET - size;
    return {
        'edge-left': { x: leftX, y: midY, width: size, height: size },
        'edge-right': { x: rightX, y: midY, width: size, height: size },
        'edge-top': { x: midX, y: topY, width: size, height: size },
        'edge-bottom': { x: midX, y: bottomY, width: size, height: size },
    };
}
function isPaneKind(kind) {
    return kind.startsWith('pane-');
}
function isEdgeKind(kind) {
    return kind.startsWith('edge-');
}
function findLeafContext(node, paneId, rect) {
    if (!node)
        return null;
    if (node.type === 'leaf') {
        return node.paneId === paneId ? { rect, parentRect: null, sibling: null } : null;
    }
    const split = (0, layout_ts_1.computeSplitRects)(rect, node.direction, node.ratio);
    if (node.first.type === 'leaf' && node.first.paneId === paneId) {
        return { rect: split.first, parentRect: rect, sibling: node.second };
    }
    if (node.second.type === 'leaf' && node.second.paneId === paneId) {
        return { rect: split.second, parentRect: rect, sibling: node.first };
    }
    return findLeafContext(node.first, paneId, split.first) ?? findLeafContext(node.second, paneId, split.second);
}
function buildSourceReflowLabel(context, paneTitles) {
    if (!context || !context.parentRect || !context.sibling)
        return 'No reflow';
    const width = Math.max(0, Math.round(context.parentRect.width));
    const height = Math.max(0, Math.round(context.parentRect.height));
    if (context.sibling.type === 'leaf') {
        const rawTitle = paneTitles?.[context.sibling.paneId] ?? '';
        const title = rawTitle.trim() || 'Pane';
        return `${title} reflows to ${width} × ${height}`;
    }
    const count = (0, layout_ts_1.countLeaves)(context.sibling);
    return `${count} ${count === 1 ? 'pane' : 'panes'} reflow to ${width} × ${height}`;
}
function edgeProximity(workspaceRect, point) {
    if (!pointInRect(workspaceRect, point))
        return null;
    const dLeft = point.x - workspaceRect.x;
    const dRight = workspaceRect.x + workspaceRect.width - point.x;
    const dTop = point.y - workspaceRect.y;
    const dBottom = workspaceRect.y + workspaceRect.height - point.y;
    let best = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    const consider = (kind, distance) => {
        if (distance >= 0 && distance <= exports.EDGE_PROXIMITY && distance < bestDistance) {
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
function quadrantZone(paneRect, point) {
    const dx = point.x - (paneRect.x + paneRect.width / 2);
    const dy = point.y - (paneRect.y + paneRect.height / 2);
    if (Math.abs(dx) >= Math.abs(dy))
        return dx >= 0 ? 'pane-right' : 'pane-left';
    return dy >= 0 ? 'pane-bottom' : 'pane-top';
}
function formatDropLabel(kind, previewRect) {
    const base = DROP_KIND_LABELS[kind];
    if (kind === 'pane-swap' || kind === 'float-detach')
        return base;
    return `${base} · ${previewRect.width} × ${previewRect.height}`;
}
/**
 * Computes the clamped floating preview rect centered around the drag pointer
 * during an `⌥`-drag detach gesture.
 */
function computeFloatDetachPreviewRect(workspaceRect, pointer, sourceRect) {
    const viewport = (0, layout_ts_1.normalizeRect)(workspaceRect);
    const width = sourceRect
        ? Math.min(layout_ts_1.FLOATING_DEFAULT_WIDTH, Math.max(layout_ts_1.FLOATING_MIN_WIDTH, Math.round(sourceRect.width)))
        : layout_ts_1.FLOATING_DEFAULT_WIDTH;
    const height = sourceRect
        ? Math.min(layout_ts_1.FLOATING_DEFAULT_HEIGHT, Math.max(layout_ts_1.FLOATING_MIN_HEIGHT, Math.round(sourceRect.height)))
        : layout_ts_1.FLOATING_DEFAULT_HEIGHT;
    const x = Math.round(pointer.x - width / 2);
    const y = Math.round(pointer.y - layout_ts_1.FLOATING_HEADER_HEIGHT / 2);
    return (0, layout_ts_1.clampFloatingRect)({ x, y, width, height }, viewport);
}
function buildActiveDrop(kind, targetPaneId, workspaceRect, currentTargetRect, postRemovalTargetRect) {
    if (kind === 'pane-swap') {
        if (!targetPaneId || !currentTargetRect)
            return null;
        return {
            kind,
            targetPaneId,
            previewRect: currentTargetRect,
            label: formatDropLabel(kind, currentTargetRect),
        };
    }
    const paneKind = isPaneKind(kind);
    if (paneKind && !targetPaneId)
        return null;
    const baseRect = paneKind ? (postRemovalTargetRect ?? currentTargetRect) : workspaceRect;
    if (!baseRect)
        return null;
    const horizontal = kind === 'pane-left' ||
        kind === 'pane-right' ||
        kind === 'edge-left' ||
        kind === 'edge-right';
    const firstIsPreview = kind === 'pane-left' ||
        kind === 'pane-top' ||
        kind === 'edge-left' ||
        kind === 'edge-top';
    const split = (0, layout_ts_1.computeSplitRects)(baseRect, horizontal ? 'horizontal' : 'vertical', 0.5);
    const previewRect = firstIsPreview ? split.first : split.second;
    const remainderRect = firstIsPreview ? split.second : split.first;
    const drop = {
        kind,
        previewRect,
        remainderRect,
        label: formatDropLabel(kind, previewRect),
    };
    if (paneKind && targetPaneId)
        drop.targetPaneId = targetPaneId;
    return drop;
}
function targetKey(kind, targetPaneId) {
    return `${kind}|${targetPaneId ?? ''}`;
}
/**
 * Resolves the hovered pane, the visible dock targets and the active drop for
 * a drag pointer in the active tab.
 */
function resolveDocking(input) {
    const { root, draggedPaneId, pointer, paneTitles } = input;
    const shiftPressed = input.shiftPressed === true;
    const altPressed = input.altPressed === true;
    const workspaceRect = (0, layout_ts_1.normalizeRect)(input.workspaceRect);
    const draggedGeometry = input.panes.find((pane) => pane.paneId === draggedPaneId) ?? null;
    const context = findLeafContext(root, draggedPaneId, workspaceRect);
    const isFloatingDrag = input.isFloatingDrag === true || (!draggedGeometry && !context && input.draggedRect !== undefined);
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
    if (!isFloatingDrag && (!draggedGeometry || !context || (0, layout_ts_1.countLeaves)(root) <= 1)) {
        return { hoveredPaneId: null, targets: [], activeDrop: null, sourceReflowLabel };
    }
    if (isFloatingDrag && (!root || input.panes.length === 0)) {
        const edgeRects = computeEdgeTargetRects(workspaceRect);
        const edgeTargets = EDGE_TARGET_KINDS.map((kind) => ({
            kind,
            rect: edgeRects[kind],
            active: false,
        }));
        let activeKind = null;
        const edgeHit = edgeTargets.find((target) => pointInRect(target.rect, pointer));
        if (edgeHit) {
            activeKind = edgeHit.kind;
        }
        else if (pointInRect(workspaceRect, pointer)) {
            activeKind = edgeProximity(workspaceRect, pointer) ?? 'edge-left';
        }
        const activeDrop = activeKind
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
    const hovered = input.panes.find((pane) => pane.paneId !== draggedPaneId && pointInRect(pane.rect, pointer)) ?? null;
    const hoveredPaneId = hovered ? hovered.paneId : null;
    const paneTargets = [];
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
    const edgeTargets = EDGE_TARGET_KINDS.map((kind) => ({
        kind,
        rect: edgeRects[kind],
        active: false,
    }));
    let activeKind = null;
    let activeTargetPaneId;
    if (shiftPressed && hovered) {
        activeKind = 'pane-swap';
        activeTargetPaneId = hovered.paneId;
    }
    else {
        const paneHit = hovered
            ? paneTargets.find((target) => pointInRect(target.rect, pointer))
            : undefined;
        if (paneHit && hovered) {
            activeKind = paneHit.kind;
            activeTargetPaneId = hovered.paneId;
        }
        else {
            const edgeHit = edgeTargets.find((target) => pointInRect(target.rect, pointer));
            if (edgeHit) {
                activeKind = edgeHit.kind;
            }
            else {
                const proximity = edgeProximity(workspaceRect, pointer);
                if (proximity) {
                    activeKind = proximity;
                }
                else if (hovered) {
                    activeKind = quadrantZone(hovered.rect, pointer);
                    activeTargetPaneId = hovered.paneId;
                }
            }
        }
    }
    let activeDrop = null;
    if (activeKind) {
        let postRemovalTargetRect = null;
        if (isFloatingDrag) {
            postRemovalTargetRect = hovered ? hovered.rect : null;
        }
        else if (root) {
            const afterRemoval = (0, layout_ts_1.removeLeaf)(root, draggedPaneId);
            if (afterRemoval && activeTargetPaneId && (0, layout_ts_1.containsPane)(afterRemoval, activeTargetPaneId)) {
                const postLayout = (0, layout_ts_1.layoutSplitTree)(afterRemoval, workspaceRect, {
                    reservesTrafficLights: false,
                });
                postRemovalTargetRect =
                    postLayout.panes.find((pane) => pane.paneId === activeTargetPaneId)?.rect ?? null;
            }
        }
        activeDrop = buildActiveDrop(activeKind, activeTargetPaneId, workspaceRect, hovered ? hovered.rect : null, postRemovalTargetRect);
    }
    const activeKey = activeDrop ? targetKey(activeDrop.kind, activeDrop.targetPaneId) : null;
    const targets = [...paneTargets, ...edgeTargets].map((target) => ({
        ...target,
        active: activeKey !== null && targetKey(target.kind, target.targetPaneId) === activeKey,
    }));
    return { hoveredPaneId, targets, activeDrop, sourceReflowLabel };
}
function swapLeaves(node, firstPaneId, secondPaneId) {
    if (node.type === 'leaf') {
        if (node.paneId === firstPaneId)
            return { type: 'leaf', paneId: secondPaneId };
        if (node.paneId === secondPaneId)
            return { type: 'leaf', paneId: firstPaneId };
        return node;
    }
    const first = swapLeaves(node.first, firstPaneId, secondPaneId);
    const second = swapLeaves(node.second, firstPaneId, secondPaneId);
    if (first === node.first && second === node.second)
        return node;
    return { ...node, first, second };
}
function draggedLeaf(paneId) {
    return { type: 'leaf', paneId };
}
function applyDrop(root, draggedPaneId, activeDrop, options) {
    if (!activeDrop)
        return root;
    const { kind } = activeDrop;
    if (kind === 'float-detach')
        return root;
    if (!isPaneKind(kind) && !isEdgeKind(kind))
        return root;
    const allowExternal = options?.allowExternal === true;
    if (!root) {
        return allowExternal ? draggedLeaf(draggedPaneId) : null;
    }
    const isExternalPane = !(0, layout_ts_1.containsPane)(root, draggedPaneId);
    if (isExternalPane) {
        if (!allowExternal)
            return root;
        if (kind === 'pane-swap') {
            const targetPaneId = activeDrop.targetPaneId;
            if (!targetPaneId || targetPaneId === draggedPaneId)
                return root;
            if (!(0, layout_ts_1.containsPane)(root, targetPaneId))
                return root;
            return (0, layout_ts_1.replaceLeaf)(root, targetPaneId, draggedLeaf(draggedPaneId));
        }
        if (isPaneKind(kind)) {
            const targetPaneId = activeDrop.targetPaneId;
            if (!targetPaneId || targetPaneId === draggedPaneId)
                return root;
            if (!(0, layout_ts_1.containsPane)(root, targetPaneId))
                return root;
            const direction = kind === 'pane-left' || kind === 'pane-right' ? 'horizontal' : 'vertical';
            const draggedFirst = kind === 'pane-left' || kind === 'pane-top';
            const targetLeaf = { type: 'leaf', paneId: targetPaneId };
            const dragged = draggedLeaf(draggedPaneId);
            const replacement = {
                type: 'split',
                direction,
                ratio: 0.5,
                first: draggedFirst ? dragged : targetLeaf,
                second: draggedFirst ? targetLeaf : dragged,
            };
            return (0, layout_ts_1.replaceLeaf)(root, targetPaneId, replacement);
        }
        const direction = kind === 'edge-left' || kind === 'edge-right' ? 'horizontal' : 'vertical';
        const draggedFirst = kind === 'edge-left' || kind === 'edge-top';
        const dragged = draggedLeaf(draggedPaneId);
        return {
            type: 'split',
            direction,
            ratio: 0.5,
            first: draggedFirst ? dragged : root,
            second: draggedFirst ? root : dragged,
        };
    }
    if ((0, layout_ts_1.countLeaves)(root) <= 1)
        return root;
    if (kind === 'pane-swap') {
        const targetPaneId = activeDrop.targetPaneId;
        if (!targetPaneId || targetPaneId === draggedPaneId)
            return root;
        if (!(0, layout_ts_1.containsPane)(root, targetPaneId))
            return root;
        return swapLeaves(root, draggedPaneId, targetPaneId);
    }
    let targetPaneId;
    if (isPaneKind(kind)) {
        targetPaneId = activeDrop.targetPaneId;
        if (!targetPaneId || targetPaneId === draggedPaneId)
            return root;
        if (!(0, layout_ts_1.containsPane)(root, targetPaneId))
            return root;
    }
    const afterRemoval = (0, layout_ts_1.removeLeaf)(root, draggedPaneId);
    if (!afterRemoval)
        return root;
    if (isPaneKind(kind)) {
        if (!targetPaneId || !(0, layout_ts_1.containsPane)(afterRemoval, targetPaneId))
            return root;
        let direction;
        let draggedFirst;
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
        const targetLeaf = { type: 'leaf', paneId: targetPaneId };
        const dragged = draggedLeaf(draggedPaneId);
        const replacement = {
            type: 'split',
            direction,
            ratio: 0.5,
            first: draggedFirst ? dragged : targetLeaf,
            second: draggedFirst ? targetLeaf : dragged,
        };
        return (0, layout_ts_1.replaceLeaf)(afterRemoval, targetPaneId, replacement);
    }
    let direction;
    let draggedFirst;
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
    const dragged = draggedLeaf(draggedPaneId);
    return {
        type: 'split',
        direction,
        ratio: 0.5,
        first: draggedFirst ? dragged : afterRemoval,
        second: draggedFirst ? afterRemoval : dragged,
    };
}
