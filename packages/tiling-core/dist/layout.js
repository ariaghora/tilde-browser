"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.DEFAULT_WINDOW_SIZE = exports.TRAFFIC_LIGHT_LEADING_INSET = exports.TRAFFIC_LIGHT_GAP = exports.TRAFFIC_LIGHT_DIAMETER = exports.FLOATING_MIN_VISIBLE_WIDTH = exports.FLOATING_CASCADE_OFFSET = exports.FLOATING_DEFAULT_HEIGHT = exports.FLOATING_DEFAULT_WIDTH = exports.FLOATING_MIN_HEIGHT = exports.FLOATING_MIN_WIDTH = exports.FLOATING_HEADER_HEIGHT = exports.GUTTER_HIT_SIZE = exports.MIN_PANE_HEIGHT = exports.MIN_PANE_WIDTH = exports.SIDEBAR_MAX_WIDTH = exports.SIDEBAR_MIN_WIDTH = exports.DEFAULT_SIDEBAR_WIDTH = exports.HEADER_HEIGHT = exports.TAB_BAR_HEIGHT = exports.GUTTER_SIZE = exports.WINDOW_INSET = void 0;
exports.uniformWeights = uniformWeights;
exports.normalizeWeights = normalizeWeights;
exports.normalizeSplitTree = normalizeSplitTree;
exports.normalizeRect = normalizeRect;
exports.clampFloatingRect = clampFloatingRect;
exports.defaultFloatingPaneRect = defaultFloatingPaneRect;
exports.computeFloatingPaneGeometry = computeFloatingPaneGeometry;
exports.clampSidebarWidth = clampSidebarWidth;
exports.computeWindowLayout = computeWindowLayout;
exports.getTrafficLightPosition = getTrafficLightPosition;
exports.splitLengths = splitLengths;
exports.splitLengthsN = splitLengthsN;
exports.computeSplitRects = computeSplitRects;
exports.computeSplitChildrenRects = computeSplitChildrenRects;
exports.formatGutterPath = formatGutterPath;
exports.layoutSplitTree = layoutSplitTree;
exports.minimumExtent = minimumExtent;
exports.collectLeafIds = collectLeafIds;
exports.countLeaves = countLeaves;
exports.findLeafNode = findLeafNode;
exports.containsPane = containsPane;
exports.replaceLeaf = replaceLeaf;
exports.insertLeafNearTarget = insertLeafNearTarget;
exports.insertLeafAtEdge = insertLeafAtEdge;
exports.removeLeaf = removeLeaf;
exports.parseGutterPath = parseGutterPath;
exports.findSplitAtPath = findSplitAtPath;
exports.updateSplitWeightsAtPath = updateSplitWeightsAtPath;
exports.updateSplitRatioAtPath = updateSplitRatioAtPath;
exports.equalizeSplitTree = equalizeSplitTree;
exports.rotateSplitForPane = rotateSplitForPane;
exports.swapLeaves = swapLeaves;
const tokens_ts_1 = require("./tokens.js");
exports.WINDOW_INSET = tokens_ts_1.TILDE_TOKENS.space.windowInset;
exports.GUTTER_SIZE = tokens_ts_1.TILDE_TOKENS.space.gutter;
exports.TAB_BAR_HEIGHT = tokens_ts_1.TILDE_TOKENS.size.tabBar;
exports.HEADER_HEIGHT = tokens_ts_1.TILDE_TOKENS.size.header;
exports.DEFAULT_SIDEBAR_WIDTH = tokens_ts_1.TILDE_TOKENS.size.sidebar;
exports.SIDEBAR_MIN_WIDTH = 180;
exports.SIDEBAR_MAX_WIDTH = 280;
exports.MIN_PANE_WIDTH = 220;
exports.MIN_PANE_HEIGHT = 140;
exports.GUTTER_HIT_SIZE = 14;
exports.FLOATING_HEADER_HEIGHT = tokens_ts_1.FLOATING_PANE_TOKENS.headerHeight;
exports.FLOATING_MIN_WIDTH = tokens_ts_1.FLOATING_PANE_TOKENS.minWidth;
exports.FLOATING_MIN_HEIGHT = tokens_ts_1.FLOATING_PANE_TOKENS.minHeight;
exports.FLOATING_DEFAULT_WIDTH = tokens_ts_1.FLOATING_PANE_TOKENS.defaultWidth;
exports.FLOATING_DEFAULT_HEIGHT = tokens_ts_1.FLOATING_PANE_TOKENS.defaultHeight;
exports.FLOATING_CASCADE_OFFSET = tokens_ts_1.FLOATING_PANE_TOKENS.cascadeOffset;
exports.FLOATING_MIN_VISIBLE_WIDTH = tokens_ts_1.FLOATING_PANE_TOKENS.minVisibleWidth;
exports.TRAFFIC_LIGHT_DIAMETER = 12;
exports.TRAFFIC_LIGHT_GAP = 8;
/** Leading padding from the island edge to the first traffic light. */
exports.TRAFFIC_LIGHT_LEADING_INSET = 12;
exports.DEFAULT_WINDOW_SIZE = { width: 1440, height: 900 };
/** Returns `count` equal positive weights summing to 1. */
function uniformWeights(count) {
    if (count <= 0)
        return [];
    const weight = 1 / count;
    return Array.from({ length: count }, () => weight);
}
/**
 * Validates and normalizes `weights` to `count` strictly positive finite numbers
 * summing to 1. Falls back to uniform weights if invalid or mismatched in length.
 */
function normalizeWeights(weights, count) {
    if (count <= 0)
        return [];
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
function normalizeSplitTree(node, options) {
    if (!node)
        return null;
    if (node.type === 'leaf')
        return node;
    const rawCount = node.children.length;
    if (rawCount === 0)
        return null;
    const baseWeights = normalizeWeights(node.weights, rawCount);
    const flatChildren = [];
    const flatWeights = [];
    let didFlatten = false;
    for (let i = 0; i < rawCount; i += 1) {
        const child = normalizeSplitTree(node.children[i] ?? null, options);
        if (!child)
            continue;
        const slotWeight = baseWeights[i];
        if (child.type === 'split' && child.direction === node.direction) {
            didFlatten = true;
            const childWeights = normalizeWeights(child.weights, child.children.length);
            for (let j = 0; j < child.children.length; j += 1) {
                flatChildren.push(child.children[j]);
                flatWeights.push(slotWeight * childWeights[j]);
            }
        }
        else {
            flatChildren.push(child);
            flatWeights.push(slotWeight);
        }
    }
    if (flatChildren.length === 0)
        return null;
    if (flatChildren.length === 1)
        return flatChildren[0];
    const finalWeights = didFlatten && options?.equalizeFlattened
        ? uniformWeights(flatChildren.length)
        : normalizeWeights(flatWeights, flatChildren.length);
    return {
        type: 'split',
        direction: node.direction,
        children: flatChildren,
        weights: finalWeights,
    };
}
function zeroRect() {
    return { x: 0, y: 0, width: 0, height: 0 };
}
/** Round a rect to integer window coordinates, never producing negative sizes. */
function normalizeRect(rect) {
    return {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.max(0, Math.round(rect.width)),
        height: Math.max(0, Math.round(rect.height)),
    };
}
function toViewportRect(bounds) {
    if ('x' in bounds && 'y' in bounds) {
        return normalizeRect(bounds);
    }
    const width = Math.max(0, Math.round(Number.isFinite(bounds.width) ? bounds.width : 0));
    const height = Math.max(0, Math.round(Number.isFinite(bounds.height) ? bounds.height : 0));
    return {
        x: exports.WINDOW_INSET,
        y: exports.WINDOW_INSET,
        width: Math.max(0, width - exports.WINDOW_INSET * 2),
        height: Math.max(0, height - exports.WINDOW_INSET * 2),
    };
}
/**
 * Clamps a floating pane rect to minimum dimensions (`320×200`) and keeps it
 * inside the given workspace rect or window size bounds.
 */
function clampFloatingRect(rect, bounds) {
    const viewport = toViewportRect(bounds);
    const maxWidth = Math.max(exports.FLOATING_MIN_WIDTH, viewport.width);
    const maxHeight = Math.max(exports.FLOATING_MIN_HEIGHT, viewport.height);
    const rawWidth = Number.isFinite(rect.width) ? Math.round(rect.width) : exports.FLOATING_DEFAULT_WIDTH;
    const rawHeight = Number.isFinite(rect.height) ? Math.round(rect.height) : exports.FLOATING_DEFAULT_HEIGHT;
    const width = Math.min(maxWidth, Math.max(exports.FLOATING_MIN_WIDTH, rawWidth));
    const height = Math.min(maxHeight, Math.max(exports.FLOATING_MIN_HEIGHT, rawHeight));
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
function defaultFloatingPaneRect(workspaceRect, existingCount = 0) {
    const viewport = normalizeRect(workspaceRect);
    const targetWidth = Math.min(exports.FLOATING_DEFAULT_WIDTH, Math.max(exports.FLOATING_MIN_WIDTH, Math.round(viewport.width * 0.52)));
    const targetHeight = Math.min(exports.FLOATING_DEFAULT_HEIGHT, Math.max(exports.FLOATING_MIN_HEIGHT, Math.round(viewport.height * 0.56)));
    const cascade = (Math.max(0, Math.floor(existingCount)) % 6) * exports.FLOATING_CASCADE_OFFSET;
    const x = Math.round(viewport.x + (viewport.width - targetWidth) / 2) + cascade;
    const y = Math.round(viewport.y + (viewport.height - targetHeight) / 2) + cascade;
    return clampFloatingRect({ x, y, width: targetWidth, height: targetHeight }, viewport);
}
/** Computes the outer, header (28px), and content rects of a floating pane. */
function computeFloatingPaneGeometry(rect) {
    const normalized = normalizeRect(rect);
    const headerHeight = Math.min(exports.FLOATING_HEADER_HEIGHT, normalized.height);
    const headerRect = {
        x: normalized.x,
        y: normalized.y,
        width: normalized.width,
        height: headerHeight,
    };
    const contentRect = {
        x: normalized.x,
        y: normalized.y + headerHeight,
        width: normalized.width,
        height: Math.max(0, normalized.height - headerHeight),
    };
    return { rect: normalized, headerRect, contentRect };
}
function clampSidebarWidth(width) {
    if (!Number.isFinite(width))
        return exports.DEFAULT_SIDEBAR_WIDTH;
    return Math.min(exports.SIDEBAR_MAX_WIDTH, Math.max(exports.SIDEBAR_MIN_WIDTH, Math.round(width)));
}
/**
 * Computes the window chrome rects for a tab bar mode. The top bar and side
 * bar are mutually exclusive; inactive rects are `{0,0,0,0}`.
 */
function computeWindowLayout(windowSize, tabBarMode, sidebarWidth = exports.DEFAULT_SIDEBAR_WIDTH) {
    const width = Math.max(0, Math.round(Number.isFinite(windowSize.width) ? windowSize.width : 0));
    const height = Math.max(0, Math.round(Number.isFinite(windowSize.height) ? windowSize.height : 0));
    const clampedSidebar = clampSidebarWidth(sidebarWidth);
    const contentWidth = Math.max(0, width - exports.WINDOW_INSET * 2);
    const contentHeight = Math.max(0, height - exports.WINDOW_INSET * 2);
    if (tabBarMode === 'top') {
        const barHeight = Math.min(exports.TAB_BAR_HEIGHT, contentHeight);
        const topBarRect = {
            x: exports.WINDOW_INSET,
            y: exports.WINDOW_INSET,
            width: contentWidth,
            height: barHeight,
        };
        const workspaceY = exports.WINDOW_INSET + barHeight + exports.GUTTER_SIZE;
        const workspaceRect = {
            x: exports.WINDOW_INSET,
            y: workspaceY,
            width: contentWidth,
            height: Math.max(0, height - workspaceY - exports.WINDOW_INSET),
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
        const sidebarRect = {
            x: exports.WINDOW_INSET,
            y: exports.WINDOW_INSET,
            width: sidebarRectWidth,
            height: contentHeight,
        };
        const workspaceX = sidebarRect.x + sidebarRect.width + exports.GUTTER_SIZE;
        const workspaceRect = {
            x: workspaceX,
            y: exports.WINDOW_INSET,
            width: Math.max(0, width - workspaceX - exports.WINDOW_INSET),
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
            x: exports.WINDOW_INSET,
            y: exports.WINDOW_INSET,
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
function getTrafficLightPosition(tabBarMode) {
    const x = exports.WINDOW_INSET + exports.TRAFFIC_LIGHT_LEADING_INSET + exports.TRAFFIC_LIGHT_DIAMETER / 2;
    if (tabBarMode === 'top') {
        return { x, y: exports.WINDOW_INSET + exports.TAB_BAR_HEIGHT / 2 };
    }
    return { x, y: exports.WINDOW_INSET + exports.HEADER_HEIGHT / 2 };
}
/** Splits a length minus the 8 pt gutter into two snapped integers. */
function splitLengths(total, ratio) {
    const safeTotal = Math.max(0, Math.round(total));
    const usable = Math.max(0, safeTotal - exports.GUTTER_SIZE);
    if (usable === 0)
        return { first: 0, second: 0 };
    const safeRatio = Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0.5;
    const first = Math.min(usable, Math.max(0, Math.round(usable * safeRatio)));
    return { first, second: usable - first };
}
/**
 * Distributes `total` minus `(n - 1) * GUTTER_SIZE` into `n` integer-snapped
 * lengths using cumulative rounding so adjacent panes have zero gaps/overlaps
 * and neighbor-only weight drags leave all non-neighbor boundaries pixel-exact.
 */
function splitLengthsN(total, weights) {
    const count = weights.length;
    if (count === 0)
        return [];
    const safeTotal = Math.max(0, Math.round(total));
    if (count === 1)
        return [safeTotal];
    const usable = Math.max(0, safeTotal - (count - 1) * exports.GUTTER_SIZE);
    if (usable === 0)
        return Array.from({ length: count }, () => 0);
    const norm = normalizeWeights(weights, count);
    const lengths = [];
    let prevBoundary = 0;
    let cumulative = 0;
    for (let i = 0; i < count; i += 1) {
        if (i === count - 1) {
            lengths.push(Math.max(0, usable - prevBoundary));
        }
        else {
            cumulative += norm[i];
            const boundary = Math.min(usable, Math.max(prevBoundary, Math.round(usable * cumulative)));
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
function computeSplitRects(rect, direction, ratio) {
    const base = normalizeRect(rect);
    if (direction === 'horizontal') {
        const { first, second } = splitLengths(base.width, ratio);
        const firstRect = { x: base.x, y: base.y, width: first, height: base.height };
        const gutterRect = { x: base.x + first, y: base.y, width: exports.GUTTER_SIZE, height: base.height };
        const secondRect = {
            x: base.x + first + exports.GUTTER_SIZE,
            y: base.y,
            width: second,
            height: base.height,
        };
        return { first: firstRect, second: secondRect, gutter: gutterRect, firstLength: first, secondLength: second };
    }
    const { first, second } = splitLengths(base.height, ratio);
    const firstRect = { x: base.x, y: base.y, width: base.width, height: first };
    const gutterRect = { x: base.x, y: base.y + first, width: base.width, height: exports.GUTTER_SIZE };
    const secondRect = {
        x: base.x,
        y: base.y + first + exports.GUTTER_SIZE,
        width: base.width,
        height: second,
    };
    return { first: firstRect, second: secondRect, gutter: gutterRect, firstLength: first, secondLength: second };
}
/**
 * Computes the `n` child rects and `n - 1` visual gutter rects of an n-ary split.
 * All coordinates are integers and children plus gutters exactly fill `rect`.
 */
function computeSplitChildrenRects(rect, direction, weights) {
    const base = normalizeRect(rect);
    const count = weights.length;
    if (count === 0) {
        return { children: [], gutters: [], lengths: [] };
    }
    const total = direction === 'horizontal' ? base.width : base.height;
    const lengths = splitLengthsN(total, weights);
    const children = [];
    const gutters = [];
    let cursor = direction === 'horizontal' ? base.x : base.y;
    for (let i = 0; i < count; i += 1) {
        const length = lengths[i];
        if (direction === 'horizontal') {
            children.push({ x: cursor, y: base.y, width: length, height: base.height });
            cursor += length;
            if (i < count - 1) {
                gutters.push({ x: cursor, y: base.y, width: exports.GUTTER_SIZE, height: base.height });
                cursor += exports.GUTTER_SIZE;
            }
        }
        else {
            children.push({ x: base.x, y: cursor, width: base.width, height: length });
            cursor += length;
            if (i < count - 1) {
                gutters.push({ x: base.x, y: cursor, width: base.width, height: exports.GUTTER_SIZE });
                cursor += exports.GUTTER_SIZE;
            }
        }
    }
    return { children, gutters, lengths };
}
function childSplitPath(parentPath, childIndex) {
    return parentPath === '' ? String(childIndex) : `${parentPath}.${childIndex}`;
}
function formatGutterPath(nodePath, gutterIndex) {
    return `${nodePath}:${gutterIndex}`;
}
function gutterHitRect(gutter, direction) {
    const pad = (exports.GUTTER_HIT_SIZE - exports.GUTTER_SIZE) / 2;
    if (direction === 'horizontal') {
        return {
            x: gutter.x - pad,
            y: gutter.y,
            width: exports.GUTTER_HIT_SIZE,
            height: gutter.height,
        };
    }
    return {
        x: gutter.x,
        y: gutter.y - pad,
        width: gutter.width,
        height: exports.GUTTER_HIT_SIZE,
    };
}
/**
 * Lays out a split tree into panes and gutters in pre-order DFS order.
 * The first leaf (top-left-most) reserves traffic lights only when requested.
 */
function layoutSplitTree(root, workspaceRect, options = {}) {
    if (!root) {
        return { panes: [], gutters: [] };
    }
    const panes = [];
    const gutters = [];
    const base = normalizeRect(workspaceRect);
    const reserve = options.reservesTrafficLights === true;
    if (options.zoomedPaneId && containsPane(root, options.zoomedPaneId)) {
        const headerRect = {
            x: base.x,
            y: base.y,
            width: base.width,
            height: exports.HEADER_HEIGHT,
        };
        const contentRect = {
            x: base.x,
            y: base.y + exports.HEADER_HEIGHT,
            width: base.width,
            height: Math.max(0, base.height - exports.HEADER_HEIGHT),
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
    const visit = (node, rect, path) => {
        if (node.type === 'leaf') {
            const headerRect = {
                x: rect.x,
                y: rect.y,
                width: rect.width,
                height: exports.HEADER_HEIGHT,
            };
            const contentRect = {
                x: rect.x,
                y: rect.y + exports.HEADER_HEIGHT,
                width: rect.width,
                height: Math.max(0, rect.height - exports.HEADER_HEIGHT),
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
        if (count === 0)
            return;
        if (count === 1) {
            visit(node.children[0], rect, path);
            return;
        }
        const normWeights = normalizeWeights(node.weights, count);
        const split = computeSplitChildrenRects(rect, node.direction, normWeights);
        for (let i = 0; i < count - 1; i += 1) {
            const gutterRect = split.gutters[i];
            const pairSum = normWeights[i] + normWeights[i + 1];
            const localRatio = pairSum > 0 ? normWeights[i] / pairSum : 0.5;
            gutters.push({
                splitPath: formatGutterPath(path, i),
                direction: node.direction,
                rect: gutterRect,
                hitRect: gutterHitRect(gutterRect, node.direction),
                ratio: localRatio,
            });
        }
        for (let i = 0; i < count; i += 1) {
            visit(node.children[i], split.children[i], childSplitPath(path, i));
        }
    };
    visit(root, base, '');
    return { panes, gutters };
}
/** Minimum extent of a subtree along an axis, accounting for nested splits. */
function minimumExtent(node, axis) {
    if (node.type === 'leaf') {
        return axis === 'horizontal' ? exports.MIN_PANE_WIDTH : exports.MIN_PANE_HEIGHT;
    }
    if (node.children.length === 0)
        return 0;
    if (node.direction === axis) {
        let total = (node.children.length - 1) * exports.GUTTER_SIZE;
        for (const child of node.children) {
            total += minimumExtent(child, axis);
        }
        return total;
    }
    let max = 0;
    for (const child of node.children) {
        const extent = minimumExtent(child, axis);
        if (extent > max)
            max = extent;
    }
    return max;
}
function collectLeafIds(node) {
    if (!node)
        return [];
    const ids = [];
    const visit = (current) => {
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
function countLeaves(node) {
    if (!node)
        return 0;
    if (node.type === 'leaf')
        return 1;
    let total = 0;
    for (const child of node.children) {
        total += countLeaves(child);
    }
    return total;
}
function findLeafNode(node, paneId) {
    if (!node)
        return null;
    if (node.type === 'leaf')
        return node.paneId === paneId ? node : null;
    for (const child of node.children) {
        const found = findLeafNode(child, paneId);
        if (found)
            return found;
    }
    return null;
}
function containsPane(node, paneId) {
    return findLeafNode(node, paneId) !== null;
}
/** Immutably replaces the leaf for `paneId`; returns the same node if absent. */
function replaceLeaf(node, paneId, replacement) {
    if (node.type === 'leaf') {
        return node.paneId === paneId ? replacement : node;
    }
    let changed = false;
    const nextChildren = node.children.map((child) => {
        const updated = replaceLeaf(child, paneId, replacement);
        if (updated !== child)
            changed = true;
        return updated;
    });
    if (!changed)
        return node;
    return normalizeSplitTree({ ...node, children: nextChildren }) ?? node;
}
/**
 * Inserts `newPaneId` immediately before or after `targetPaneId` along `direction`.
 * - If `targetPaneId`'s parent `SplitNode` matches `direction`, inserts directly into
 *   that container and re-equalizes its `weights` to uniform `[1/n, ..., 1/n]`.
 * - Otherwise wraps `targetPaneId` in a new 2-child orthogonal `SplitNode` with
 *   `weights: [0.5, 0.5]` (or `[pairFirstWeight, 1 - pairFirstWeight]` when specified).
 */
function insertLeafNearTarget(node, targetPaneId, newPaneId, direction, insertBefore, options) {
    const newLeaf = { type: 'leaf', paneId: newPaneId };
    if (node.type === 'leaf') {
        if (node.paneId !== targetPaneId)
            return node;
        const firstWeight = options?.pairFirstWeight !== undefined &&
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
        const directIdx = node.children.findIndex((child) => child.type === 'leaf' && child.paneId === targetPaneId);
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
        const child = node.children[i];
        const updated = insertLeafNearTarget(child, targetPaneId, newPaneId, direction, insertBefore, options);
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
function insertLeafAtEdge(root, newPaneId, direction, insertFirst) {
    const newLeaf = { type: 'leaf', paneId: newPaneId };
    if (!root)
        return newLeaf;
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
function removeLeaf(node, paneId) {
    if (node.type === 'leaf') {
        return node.paneId === paneId ? null : node;
    }
    for (let i = 0; i < node.children.length; i += 1) {
        const child = node.children[i];
        const updated = removeLeaf(child, paneId);
        if (updated === child)
            continue;
        if (updated === null) {
            const remaining = node.children.filter((_, idx) => idx !== i);
            if (remaining.length === 0)
                return null;
            if (remaining.length === 1)
                return remaining[0];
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
function parseGutterPath(splitPath) {
    let nodePart = splitPath;
    let gutterIndex = 0;
    const colonIdx = splitPath.indexOf(':');
    if (colonIdx !== -1) {
        if (splitPath.indexOf(':', colonIdx + 1) !== -1)
            return null;
        nodePart = splitPath.slice(0, colonIdx);
        const indexPart = splitPath.slice(colonIdx + 1);
        if (!/^\d+$/.test(indexPart))
            return null;
        gutterIndex = Number(indexPart);
        if (!Number.isSafeInteger(gutterIndex) || gutterIndex < 0)
            return null;
    }
    if (nodePart === '') {
        return { segments: [], gutterIndex };
    }
    if (!/^\d+(?:\.\d+)*$/.test(nodePart))
        return null;
    const segments = nodePart.split('.').map((part) => Number(part));
    if (segments.some((seg) => !Number.isSafeInteger(seg) || seg < 0))
        return null;
    return { segments, gutterIndex };
}
/** Finds the split node, container rect, and gutter index at a split/gutter path. */
function findSplitAtPath(root, splitPath, workspaceRect) {
    if (!root)
        return null;
    const parsed = parseGutterPath(splitPath);
    if (parsed === null)
        return null;
    const { segments, gutterIndex } = parsed;
    let node = root;
    let rect = normalizeRect(workspaceRect);
    for (const segment of segments) {
        if (node.type !== 'split')
            return null;
        if (segment < 0 || segment >= node.children.length)
            return null;
        const split = computeSplitChildrenRects(rect, node.direction, node.weights);
        node = node.children[segment];
        rect = split.children[segment];
    }
    if (node.type !== 'split')
        return null;
    if (gutterIndex < 0 || gutterIndex >= node.children.length - 1)
        return null;
    return { node, rect, gutterIndex };
}
/** Immutably updates the normalized `weights` of the split node at `splitPath`. */
function updateSplitWeightsAtPath(root, splitPath, weights) {
    if (!root)
        return null;
    const parsed = parseGutterPath(splitPath);
    if (parsed === null)
        return null;
    const { segments } = parsed;
    const update = (node, index) => {
        if (index === segments.length) {
            if (node.type !== 'split')
                return null;
            if (weights.length !== node.children.length)
                return null;
            return { ...node, weights: normalizeWeights(weights, node.children.length) };
        }
        if (node.type !== 'split')
            return null;
        const segment = segments[index];
        if (segment < 0 || segment >= node.children.length)
            return null;
        const updatedChild = update(node.children[segment], index + 1);
        if (updatedChild === null)
            return null;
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
function updateSplitRatioAtPath(root, splitPath, ratio) {
    if (!root || !Number.isFinite(ratio) || ratio <= 0 || ratio >= 1)
        return null;
    const parsed = parseGutterPath(splitPath);
    if (parsed === null)
        return null;
    const { segments, gutterIndex } = parsed;
    const update = (node, index) => {
        if (index === segments.length) {
            if (node.type !== 'split')
                return null;
            if (gutterIndex < 0 || gutterIndex >= node.children.length - 1)
                return null;
            const norm = normalizeWeights(node.weights, node.children.length);
            const pairSum = norm[gutterIndex] + norm[gutterIndex + 1];
            const nextWeights = [...norm];
            nextWeights[gutterIndex] = pairSum * ratio;
            nextWeights[gutterIndex + 1] = pairSum * (1 - ratio);
            return { ...node, weights: normalizeWeights(nextWeights, node.children.length) };
        }
        if (node.type !== 'split')
            return null;
        const segment = segments[index];
        if (segment < 0 || segment >= node.children.length)
            return null;
        const updatedChild = update(node.children[segment], index + 1);
        if (updatedChild === null)
            return null;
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
function equalizeSplitTree(node) {
    if (!node || node.type === 'leaf')
        return node;
    let structureChanged = false;
    const flatChildren = [];
    for (const rawChild of node.children) {
        const equalizedChild = equalizeSplitTree(rawChild);
        if (!equalizedChild) {
            structureChanged = true;
            continue;
        }
        if (equalizedChild !== rawChild)
            structureChanged = true;
        if (equalizedChild.type === 'split' && equalizedChild.direction === node.direction) {
            structureChanged = true;
            flatChildren.push(...equalizedChild.children);
        }
        else {
            flatChildren.push(equalizedChild);
        }
    }
    if (flatChildren.length === 0)
        return null;
    if (flatChildren.length === 1)
        return flatChildren[0];
    const uniform = uniformWeights(flatChildren.length);
    const weightsAlreadyUniform = !structureChanged &&
        node.weights.length === flatChildren.length &&
        node.weights.every((weight, idx) => Math.abs(weight - uniform[idx]) < 1e-12);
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
function rotateSplitForPane(node, paneId) {
    if (!node || node.type === 'leaf')
        return node;
    const hasDirectLeaf = node.children.some((child) => child.type === 'leaf' && child.paneId === paneId);
    if (hasDirectLeaf) {
        const flipped = {
            ...node,
            direction: node.direction === 'horizontal' ? 'vertical' : 'horizontal',
        };
        return normalizeSplitTree(flipped) ?? flipped;
    }
    for (let i = 0; i < node.children.length; i += 1) {
        const child = node.children[i];
        const nextChild = rotateSplitForPane(child, paneId);
        if (nextChild !== child && nextChild) {
            const nextChildren = [...node.children];
            nextChildren[i] = nextChild;
            const updated = { ...node, children: nextChildren };
            return normalizeSplitTree(updated) ?? updated;
        }
    }
    return node;
}
/**
 * Immutably swaps two leaf pane IDs in a single pass while preserving the
 * split tree's structure, directions, and weights.
 */
function swapLeaves(node, paneIdA, paneIdB) {
    if (!node || paneIdA === paneIdB)
        return node;
    if (!containsPane(node, paneIdA) || !containsPane(node, paneIdB))
        return node;
    const visit = (current) => {
        if (current.type === 'leaf') {
            if (current.paneId === paneIdA)
                return { type: 'leaf', paneId: paneIdB };
            if (current.paneId === paneIdB)
                return { type: 'leaf', paneId: paneIdA };
            return current;
        }
        let changed = false;
        const nextChildren = current.children.map((child) => {
            const updated = visit(child);
            if (updated !== child)
                changed = true;
            return updated;
        });
        if (!changed)
            return current;
        return { ...current, children: nextChildren };
    };
    return visit(node);
}
