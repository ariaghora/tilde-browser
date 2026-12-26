"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.DEFAULT_WINDOW_SIZE = exports.TRAFFIC_LIGHT_LEADING_INSET = exports.TRAFFIC_LIGHT_GAP = exports.TRAFFIC_LIGHT_DIAMETER = exports.FLOATING_MIN_VISIBLE_WIDTH = exports.FLOATING_CASCADE_OFFSET = exports.FLOATING_DEFAULT_HEIGHT = exports.FLOATING_DEFAULT_WIDTH = exports.FLOATING_MIN_HEIGHT = exports.FLOATING_MIN_WIDTH = exports.FLOATING_HEADER_HEIGHT = exports.GUTTER_HIT_SIZE = exports.MIN_PANE_HEIGHT = exports.MIN_PANE_WIDTH = exports.SIDEBAR_MAX_WIDTH = exports.SIDEBAR_MIN_WIDTH = exports.DEFAULT_SIDEBAR_WIDTH = exports.HEADER_HEIGHT = exports.TAB_BAR_HEIGHT = exports.GUTTER_SIZE = exports.WINDOW_INSET = void 0;
exports.normalizeRect = normalizeRect;
exports.clampFloatingRect = clampFloatingRect;
exports.defaultFloatingPaneRect = defaultFloatingPaneRect;
exports.computeFloatingPaneGeometry = computeFloatingPaneGeometry;
exports.clampSidebarWidth = clampSidebarWidth;
exports.computeWindowLayout = computeWindowLayout;
exports.getTrafficLightPosition = getTrafficLightPosition;
exports.splitLengths = splitLengths;
exports.computeSplitRects = computeSplitRects;
exports.layoutSplitTree = layoutSplitTree;
exports.minimumExtent = minimumExtent;
exports.collectLeafIds = collectLeafIds;
exports.countLeaves = countLeaves;
exports.findLeafNode = findLeafNode;
exports.containsPane = containsPane;
exports.replaceLeaf = replaceLeaf;
exports.removeLeaf = removeLeaf;
exports.findSplitAtPath = findSplitAtPath;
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
function childSplitPath(parentPath, branch) {
    return parentPath === '' ? branch : `${parentPath}.${branch}`;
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
function minimumExtent(node, axis) {
    if (node.type === 'leaf') {
        return axis === 'horizontal' ? exports.MIN_PANE_WIDTH : exports.MIN_PANE_HEIGHT;
    }
    if (node.direction === axis) {
        return minimumExtent(node.first, axis) + exports.GUTTER_SIZE + minimumExtent(node.second, axis);
    }
    return Math.max(minimumExtent(node.first, axis), minimumExtent(node.second, axis));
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
        visit(current.first);
        visit(current.second);
    };
    visit(node);
    return ids;
}
function countLeaves(node) {
    if (!node)
        return 0;
    if (node.type === 'leaf')
        return 1;
    return countLeaves(node.first) + countLeaves(node.second);
}
function findLeafNode(node, paneId) {
    if (!node)
        return null;
    if (node.type === 'leaf')
        return node.paneId === paneId ? node : null;
    return findLeafNode(node.first, paneId) ?? findLeafNode(node.second, paneId);
}
function containsPane(node, paneId) {
    return findLeafNode(node, paneId) !== null;
}
/** Immutably replaces the leaf for `paneId`; returns the same node if absent. */
function replaceLeaf(node, paneId, replacement) {
    if (node.type === 'leaf') {
        return node.paneId === paneId ? replacement : node;
    }
    const first = replaceLeaf(node.first, paneId, replacement);
    const second = replaceLeaf(node.second, paneId, replacement);
    if (first === node.first && second === node.second)
        return node;
    return { ...node, first, second };
}
/**
 * Immutably removes a leaf, collapsing its parent split so the sibling reflows
 * into the vacated slot. Returns null when the root itself was the leaf.
 */
function removeLeaf(node, paneId) {
    if (node.type === 'leaf') {
        return node.paneId === paneId ? null : node;
    }
    const first = removeLeaf(node.first, paneId);
    const second = removeLeaf(node.second, paneId);
    if (first === node.first && second === node.second)
        return node;
    if (first === null)
        return second;
    if (second === null)
        return first;
    return { ...node, first, second };
}
function parseSplitPath(splitPath) {
    if (splitPath === '')
        return [];
    if (!/^(?:0|1)(?:\.(?:0|1))*$/.test(splitPath))
        return null;
    return splitPath.split('.');
}
/** Finds the split node at a split path and its rect in the current layout. */
function findSplitAtPath(root, splitPath, workspaceRect) {
    if (!root)
        return null;
    const segments = parseSplitPath(splitPath);
    if (segments === null)
        return null;
    let node = root;
    let rect = normalizeRect(workspaceRect);
    for (const segment of segments) {
        if (node.type !== 'split')
            return null;
        const split = computeSplitRects(rect, node.direction, node.ratio);
        if (segment === '0') {
            node = node.first;
            rect = split.first;
        }
        else {
            node = node.second;
            rect = split.second;
        }
    }
    return node.type === 'split' ? { node, rect } : null;
}
/** Immutably updates the ratio of the split at `splitPath`. */
function updateSplitRatioAtPath(root, splitPath, ratio) {
    if (!root)
        return null;
    const segments = parseSplitPath(splitPath);
    if (segments === null)
        return null;
    const update = (node, index) => {
        if (index === segments.length) {
            if (node.type !== 'split')
                return null;
            return { ...node, ratio };
        }
        if (node.type !== 'split')
            return null;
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
function axisLeafWeight(node, axis) {
    if (node.type === 'leaf')
        return 1;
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
function equalizeSplitTree(node) {
    if (!node || node.type === 'leaf')
        return node;
    const first = equalizeSplitTree(node.first);
    const second = equalizeSplitTree(node.second);
    const firstWeight = axisLeafWeight(first, node.direction);
    const secondWeight = axisLeafWeight(second, node.direction);
    const rawRatio = firstWeight / (firstWeight + secondWeight);
    const ratio = Math.min(EQUALIZE_MAX_RATIO, Math.max(EQUALIZE_MIN_RATIO, rawRatio));
    if (first === node.first &&
        second === node.second &&
        Math.abs(node.ratio - ratio) < 1e-12) {
        return node;
    }
    return { ...node, ratio, first, second };
}
/**
 * Immutably flips the immediate parent split node of `paneId` between
 * `'horizontal'` and `'vertical'`. Returns the same node reference when
 * `paneId` is absent or is the sole root leaf.
 */
function rotateSplitForPane(node, paneId) {
    if (!node || node.type === 'leaf')
        return node;
    if ((node.first.type === 'leaf' && node.first.paneId === paneId) ||
        (node.second.type === 'leaf' && node.second.paneId === paneId)) {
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
        const first = visit(current.first);
        const second = visit(current.second);
        if (first === current.first && second === current.second)
            return current;
        return { ...current, first, second };
    };
    return visit(node);
}
