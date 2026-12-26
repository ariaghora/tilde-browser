import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DOCK_CLUSTER_SIZE,
  DOCK_TARGET_SIZE,
  EDGE_TARGET_INSET,
  applyDrop,
  collectLeafIds,
  computeEdgeTargetRects,
  computePaneTargetRects,
  computeWindowLayout,
  layoutSplitTree,
  pointInRect,
  resolveDocking,
} from '../src/index.ts';
import type {
  ActiveDrop,
  DockingResolution,
  DropZoneKind,
  Point,
  Rect,
  SplitTreeNode,
} from '../src/index.ts';

const WINDOW = { width: 1440, height: 900 };
const WS = computeWindowLayout(WINDOW, 'hidden', 216).workspaceRect;
const leaf = (paneId: string): SplitTreeNode => ({ type: 'leaf', paneId });

// Mirrors the design mockup 2 geometry exactly:
// Docs 800x556 / Article 800x320 | PR 616x436 / Media 616x440.
const designRoot: SplitTreeNode = {
  type: 'split',
  direction: 'horizontal',
  weights: [0.565, 0.435],
  children: [
    {
      type: 'split',
      direction: 'vertical',
      weights: [0.635, 0.365],
      children: [leaf('docs'), leaf('article')],
    },
    {
      type: 'split',
      direction: 'vertical',
      weights: [0.498, 0.502],
      children: [leaf('pr'), leaf('media')],
    },
  ],
};
const designTitles = { docs: 'Docs', article: 'Article', pr: 'PR', media: 'Media' };

function solve(
  root: SplitTreeNode,
  draggedPaneId: string,
  pointer: Point,
  options: {
    shiftPressed?: boolean;
    titles?: Readonly<Record<string, string>>;
    workspaceRect?: Rect;
  } = {},
): DockingResolution {
  const workspaceRect = options.workspaceRect ?? WS;
  const layout = layoutSplitTree(root, workspaceRect, { reservesTrafficLights: false });
  return resolveDocking({
    workspaceRect,
    panes: layout.panes,
    root,
    draggedPaneId,
    pointer,
    shiftPressed: options.shiftPressed ?? false,
    paneTitles: options.titles,
  });
}

function activeTargets(result: DockingResolution): string[] {
  return result.targets
    .filter((target) => target.active)
    .map((target) => `${target.kind}:${target.targetPaneId ?? ''}`);
}

function splitsOf(node: SplitTreeNode): [string, number[]][] {
  if (node.type === 'leaf') return [];
  return [
    [node.direction, [...node.weights]],
    ...node.children.flatMap((child) => splitsOf(child)),
  ];
}

test('design-like split tree lays out to the exact mockup rects', () => {
  const layout = layoutSplitTree(designRoot, WS, { reservesTrafficLights: true });
  const rects = Object.fromEntries(layout.panes.map((pane) => [pane.paneId, pane.rect]));
  assert.deepEqual(rects.docs, { x: 8, y: 8, width: 800, height: 556 });
  assert.deepEqual(rects.article, { x: 8, y: 572, width: 800, height: 320 });
  assert.deepEqual(rects.pr, { x: 816, y: 8, width: 616, height: 436 });
  assert.deepEqual(rects.media, { x: 816, y: 452, width: 616, height: 440 });
});

test('computePaneTargetRects builds a centered 112x112 cross cluster of 32x32 icons', () => {
  assert.equal(DOCK_CLUSTER_SIZE, 112);
  assert.equal(DOCK_TARGET_SIZE, 32);
  const rects = computePaneTargetRects({ x: 8, y: 8, width: 800, height: 556 });
  assert.deepEqual(rects['pane-top'], { x: 392, y: 230, width: 32, height: 32 });
  assert.deepEqual(rects['pane-left'], { x: 352, y: 270, width: 32, height: 32 });
  assert.deepEqual(rects['pane-swap'], { x: 392, y: 270, width: 32, height: 32 });
  assert.deepEqual(rects['pane-right'], { x: 432, y: 270, width: 32, height: 32 });
  assert.deepEqual(rects['pane-bottom'], { x: 392, y: 310, width: 32, height: 32 });
});

test('computeEdgeTargetRects places four 32x32 targets 8 pt inside each workspace edge', () => {
  assert.equal(EDGE_TARGET_INSET, 8);
  const rects = computeEdgeTargetRects(WS);
  assert.deepEqual(rects['edge-left'], { x: 16, y: 434, width: 32, height: 32 });
  assert.deepEqual(rects['edge-right'], { x: 1392, y: 434, width: 32, height: 32 });
  assert.deepEqual(rects['edge-top'], { x: 704, y: 16, width: 32, height: 32 });
  assert.deepEqual(rects['edge-bottom'], { x: 704, y: 852, width: 32, height: 32 });
});

test('pointInRect uses half-open bounds', () => {
  const rect = { x: 10, y: 20, width: 30, height: 40 };
  assert.equal(pointInRect(rect, { x: 10, y: 20 }), true);
  assert.equal(pointInRect(rect, { x: 39, y: 59 }), true);
  assert.equal(pointInRect(rect, { x: 40, y: 30 }), false);
  assert.equal(pointInRect(rect, { x: 20, y: 60 }), false);
  assert.equal(pointInRect(rect, { x: 9, y: 20 }), false);
});

test('direct hit on pane-right target resolves the exact mockup preview and label', () => {
  const result = solve(designRoot, 'media', { x: 448, y: 286 }, { titles: designTitles });
  assert.equal(result.hoveredPaneId, 'docs');
  assert.equal(result.sourceReflowLabel, 'PR reflows to 616 × 884');
  assert.equal(result.targets.length, 9);
  assert.deepEqual(activeTargets(result), ['pane-right:docs']);
  assert.deepEqual(result.activeDrop, {
    kind: 'pane-right',
    targetPaneId: 'docs',
    previewRect: { x: 412, y: 8, width: 396, height: 556 },
    remainderRect: { x: 8, y: 8, width: 396, height: 556 },
    label: 'Split right · 396 × 556',
  });
  const paneTargets = result.targets.filter((target) => target.kind.startsWith('pane-'));
  assert.equal(paneTargets.length, 5);
  assert.ok(paneTargets.every((target) => target.targetPaneId === 'docs'));
  const edgeTargets = result.targets.filter((target) => target.kind.startsWith('edge-'));
  assert.deepEqual(edgeTargets.map((target) => target.kind), [
    'edge-left',
    'edge-right',
    'edge-top',
    'edge-bottom',
  ]);
  assert.ok(edgeTargets.every((target) => !target.active && target.targetPaneId === undefined));
});

test('all five pane targets resolve with accurate preview and remainder rects', () => {
  const left = solve(designRoot, 'media', { x: 368, y: 286 }, { titles: designTitles });
  assert.deepEqual(left.activeDrop, {
    kind: 'pane-left',
    targetPaneId: 'docs',
    previewRect: { x: 8, y: 8, width: 396, height: 556 },
    remainderRect: { x: 412, y: 8, width: 396, height: 556 },
    label: 'Split left · 396 × 556',
  });

  // docs lives inside a vertical container (docs / article), so pane-top and pane-bottom
  // insert into that same vertical container and preview equal 1/3 height splits (868 usable -> 289/290/289).
  const top = solve(designRoot, 'media', { x: 408, y: 246 }, { titles: designTitles });
  assert.deepEqual(top.activeDrop, {
    kind: 'pane-top',
    targetPaneId: 'docs',
    previewRect: { x: 8, y: 8, width: 800, height: 289 },
    remainderRect: { x: 8, y: 305, width: 800, height: 290 },
    label: 'Split top · 800 × 289',
  });

  const bottom = solve(designRoot, 'media', { x: 408, y: 326 }, { titles: designTitles });
  assert.deepEqual(bottom.activeDrop, {
    kind: 'pane-bottom',
    targetPaneId: 'docs',
    previewRect: { x: 8, y: 305, width: 800, height: 290 },
    remainderRect: { x: 8, y: 8, width: 800, height: 289 },
    label: 'Split bottom · 800 × 290',
  });

  const swap = solve(designRoot, 'media', { x: 408, y: 286 }, { titles: designTitles });
  assert.deepEqual(swap.activeDrop, {
    kind: 'pane-swap',
    targetPaneId: 'docs',
    previewRect: { x: 8, y: 8, width: 800, height: 556 },
    label: 'Swap pane',
  });
  assert.equal(swap.activeDrop?.remainderRect, undefined);
  assert.deepEqual(activeTargets(swap), ['pane-swap:docs']);
});

test('quadrant fallback resolves left, right, top and bottom inside a hovered pane', () => {
  assert.equal(
    solve(designRoot, 'media', { x: 700, y: 100 }, { titles: designTitles }).activeDrop?.kind,
    'pane-right',
  );
  assert.equal(
    solve(designRoot, 'media', { x: 100, y: 500 }, { titles: designTitles }).activeDrop?.kind,
    'pane-left',
  );
  assert.equal(
    solve(designRoot, 'media', { x: 400, y: 80 }, { titles: designTitles }).activeDrop?.kind,
    'pane-top',
  );
  assert.equal(
    solve(designRoot, 'media', { x: 400, y: 480 }, { titles: designTitles }).activeDrop?.kind,
    'pane-bottom',
  );
});

test('shiftPressed forces pane-swap over another pane and overrides icons', () => {
  const plain = solve(designRoot, 'media', { x: 100, y: 100 }, { titles: designTitles });
  assert.equal(plain.activeDrop?.kind, 'pane-left');
  const shifted = solve(designRoot, 'media', { x: 100, y: 100 }, {
    shiftPressed: true,
    titles: designTitles,
  });
  assert.equal(shifted.activeDrop?.kind, 'pane-swap');
  assert.equal(shifted.activeDrop?.targetPaneId, 'docs');
  assert.equal(shifted.activeDrop?.previewRect.x, 8);
  assert.equal(shifted.activeDrop?.previewRect.y, 8);
  assert.equal(shifted.activeDrop?.previewRect.width, 800);
  assert.equal(shifted.activeDrop?.previewRect.height, 556);
  assert.equal(shifted.activeDrop?.label, 'Swap pane');
  assert.deepEqual(activeTargets(shifted), ['pane-swap:docs']);

  const overIcon = solve(designRoot, 'media', { x: 448, y: 286 }, {
    shiftPressed: true,
    titles: designTitles,
  });
  assert.equal(overIcon.activeDrop?.kind, 'pane-swap');

  const overEdgeIcon = solve(designRoot, 'media', { x: 32, y: 450 }, {
    shiftPressed: true,
    titles: designTitles,
  });
  assert.equal(overEdgeIcon.hoveredPaneId, 'docs');
  assert.equal(overEdgeIcon.activeDrop?.kind, 'pane-swap');
});

test('window edge target direct hits resolve half-workspace edge previews', () => {
  // Root is horizontal [V(docs, article), pr], so edge-left/edge-right insert into the
  // horizontal root and preview equal 1/3 column width (469 px).
  const left = solve(designRoot, 'media', { x: 32, y: 450 }, { titles: designTitles });
  assert.deepEqual(left.activeDrop, {
    kind: 'edge-left',
    previewRect: { x: 8, y: 8, width: 469, height: 884 },
    remainderRect: { x: 485, y: 8, width: 947, height: 884 },
    label: 'Dock to left edge · 469 × 884',
  });
  assert.deepEqual(activeTargets(left), ['edge-left:']);

  const right = solve(designRoot, 'media', { x: 1408, y: 450 }, { titles: designTitles });
  assert.equal(right.hoveredPaneId, null);
  assert.equal(right.targets.length, 4);
  assert.deepEqual(right.activeDrop, {
    kind: 'edge-right',
    previewRect: { x: 963, y: 8, width: 469, height: 884 },
    remainderRect: { x: 8, y: 8, width: 947, height: 884 },
    label: 'Dock to right edge · 469 × 884',
  });
  assert.deepEqual(activeTargets(right), ['edge-right:']);

  const top = solve(designRoot, 'media', { x: 720, y: 32 }, { titles: designTitles });
  assert.equal(top.hoveredPaneId, 'docs');
  assert.deepEqual(top.activeDrop, {
    kind: 'edge-top',
    previewRect: { x: 8, y: 8, width: 1424, height: 438 },
    remainderRect: { x: 8, y: 454, width: 1424, height: 438 },
    label: 'Dock to top edge · 1424 × 438',
  });

  const bottom = solve(designRoot, 'media', { x: 720, y: 868 }, { titles: designTitles });
  assert.equal(bottom.hoveredPaneId, 'article');
  assert.deepEqual(bottom.activeDrop, {
    kind: 'edge-bottom',
    previewRect: { x: 8, y: 454, width: 1424, height: 438 },
    remainderRect: { x: 8, y: 8, width: 1424, height: 438 },
    label: 'Dock to bottom edge · 1424 × 438',
  });
});

test('edge proximity activates edge docks away from the centered icon', () => {
  const left = solve(designRoot, 'media', { x: 20, y: 300 }, { titles: designTitles });
  assert.equal(left.hoveredPaneId, 'docs');
  assert.equal(left.activeDrop?.kind, 'edge-left');
  assert.equal(left.activeDrop?.label, 'Dock to left edge · 469 × 884');

  const top = solve(designRoot, 'media', { x: 400, y: 20 }, { titles: designTitles });
  assert.equal(top.activeDrop?.kind, 'edge-top');

  const bottom = solve(designRoot, 'media', { x: 400, y: 880 }, { titles: designTitles });
  assert.equal(bottom.activeDrop?.kind, 'edge-bottom');

  const right = solve(designRoot, 'media', { x: 1424, y: 450 }, { titles: designTitles });
  assert.equal(right.activeDrop?.kind, 'edge-right');
});

test('no hovered pane over a gutter leaves edge targets active-less and activeDrop null', () => {
  const result = solve(designRoot, 'media', { x: 812, y: 100 }, { titles: designTitles });
  assert.equal(result.hoveredPaneId, null);
  assert.equal(result.activeDrop, null);
  assert.equal(result.targets.length, 4);
  assert.ok(result.targets.every((target) => !target.active));
  assert.equal(result.sourceReflowLabel, 'PR reflows to 616 × 884');
});

test('pointer outside the workspace resolves no drop', () => {
  const result = solve(designRoot, 'media', { x: 0, y: 450 }, { titles: designTitles });
  assert.equal(result.hoveredPaneId, null);
  assert.equal(result.activeDrop, null);
});

test('source reflow label describes a sibling subtree reflowing', () => {
  const root: SplitTreeNode = {
    type: 'split',
    direction: 'horizontal',
    weights: [0.5, 0.5],
    children: [
      leaf('a'),
      {
        type: 'split',
        direction: 'vertical',
        weights: [0.5, 0.5],
        children: [leaf('b'), leaf('c')],
      },
    ],
  };
  const result = solve(root, 'a', { x: 900, y: 150 }, {
    titles: { a: 'A', b: 'B', c: 'C' },
  });
  assert.equal(result.hoveredPaneId, 'b');
  assert.equal(result.sourceReflowLabel, '2 panes reflow to 1424 × 884');
  assert.deepEqual(result.activeDrop, {
    kind: 'pane-left',
    targetPaneId: 'b',
    previewRect: { x: 8, y: 8, width: 708, height: 438 },
    remainderRect: { x: 724, y: 8, width: 708, height: 438 },
    label: 'Split left · 708 × 438',
  });
});

test('source reflow label falls back to Pane when a title is missing', () => {
  const root: SplitTreeNode = {
    type: 'split',
    direction: 'horizontal',
    weights: [0.5, 0.5],
    children: [leaf('a'), leaf('b')],
  };
  const result = solve(root, 'a', { x: 900, y: 100 });
  assert.equal(result.hoveredPaneId, 'b');
  assert.equal(result.sourceReflowLabel, 'Pane reflows to 1424 × 884');
});

test('single-pane workspaces expose no targets and no active drop', () => {
  const result = solve(leaf('only'), 'only', { x: 100, y: 100 });
  assert.equal(result.hoveredPaneId, null);
  assert.deepEqual(result.targets, []);
  assert.equal(result.activeDrop, null);
  assert.equal(result.sourceReflowLabel, 'No reflow');
});

test('pane previews use the target rect after the dragged leaf is removed', () => {
  const root: SplitTreeNode = {
    type: 'split',
    direction: 'horizontal',
    weights: [0.5, 0.5],
    children: [leaf('a'), leaf('b')],
  };
  const result = solve(root, 'a', { x: 1118, y: 450 }, { titles: { a: 'A', b: 'B' } });
  assert.equal(result.hoveredPaneId, 'b');
  assert.equal(result.sourceReflowLabel, 'B reflows to 1424 × 884');
  assert.deepEqual(result.activeDrop, {
    kind: 'pane-right',
    targetPaneId: 'b',
    previewRect: { x: 724, y: 8, width: 708, height: 884 },
    remainderRect: { x: 8, y: 8, width: 708, height: 884 },
    label: 'Split right · 708 × 884',
  });
});

test('applyDrop pane-swap swaps leaves in place while preserving all ratios', () => {
  const simple: SplitTreeNode = {
    type: 'split',
    direction: 'horizontal',
    weights: [0.3, 0.7],
    children: [leaf('a'), leaf('b')],
  };
  const swapDrop: ActiveDrop = {
    kind: 'pane-swap',
    targetPaneId: 'b',
    previewRect: { x: 724, y: 8, width: 708, height: 884 },
    label: 'Swap pane',
  };
  const before = JSON.stringify(simple);
  const swapped = applyDrop(simple, 'a', swapDrop);
  assert.notEqual(swapped, simple);
  assert.deepEqual(swapped, {
    type: 'split',
    direction: 'horizontal',
    weights: [0.3, 0.7],
    children: [leaf('b'), leaf('a')],
  });
  assert.equal(JSON.stringify(simple), before);

  const swappedDesign = applyDrop(designRoot, 'docs', {
    kind: 'pane-swap',
    targetPaneId: 'media',
    previewRect: { x: 816, y: 452, width: 616, height: 440 },
    label: 'Swap pane',
  });
  assert.deepEqual(collectLeafIds(swappedDesign), ['media', 'article', 'pr', 'docs']);
  assert.deepEqual(splitsOf(swappedDesign), splitsOf(designRoot));
});

test('applyDrop pane splits remove the dragged leaf, reflow siblings and split the target at 0.5', () => {
  const root: SplitTreeNode = {
    type: 'split',
    direction: 'horizontal',
    weights: [0.5, 0.5],
    children: [leaf('a'), leaf('b')],
  };
  const drop = (kind: DropZoneKind, targetPaneId = 'b'): ActiveDrop => ({
    kind,
    targetPaneId,
    previewRect: { x: 0, y: 0, width: 1, height: 1 },
    label: 'test',
  });
  assert.deepEqual(applyDrop(root, 'a', drop('pane-left')), {
    type: 'split',
    direction: 'horizontal',
    weights: [0.5, 0.5],
    children: [leaf('a'), leaf('b')],
  });
  assert.deepEqual(applyDrop(root, 'a', drop('pane-right')), {
    type: 'split',
    direction: 'horizontal',
    weights: [0.5, 0.5],
    children: [leaf('b'), leaf('a')],
  });
  assert.deepEqual(applyDrop(root, 'a', drop('pane-top')), {
    type: 'split',
    direction: 'vertical',
    weights: [0.5, 0.5],
    children: [leaf('a'), leaf('b')],
  });
  assert.deepEqual(applyDrop(root, 'a', drop('pane-bottom')), {
    type: 'split',
    direction: 'vertical',
    weights: [0.5, 0.5],
    children: [leaf('b'), leaf('a')],
  });

  const nested: SplitTreeNode = {
    type: 'split',
    direction: 'horizontal',
    weights: [0.6, 0.4],
    children: [
      leaf('a'),
      {
        type: 'split',
        direction: 'vertical',
        weights: [0.4, 0.6],
        children: [leaf('b'), leaf('c')],
      },
    ],
  };
  const moved = applyDrop(nested, 'a', drop('pane-right', 'c'));
  assert.deepEqual(moved, {
    type: 'split',
    direction: 'vertical',
    weights: [0.4, 0.6],
    children: [
      leaf('b'),
      {
        type: 'split',
        direction: 'horizontal',
        weights: [0.5, 0.5],
        children: [leaf('c'), leaf('a')],
      },
    ],
  });
  assert.deepEqual(collectLeafIds(moved), ['b', 'c', 'a']);
  assert.equal(splitsOf(moved)[0][0], 'vertical');
  assert.deepEqual(splitsOf(moved)[0][1], [0.4, 0.6]);

  // Same-axis drop into vertical container inserts flat and re-equalizes to [1/3, 1/3, 1/3]
  const movedSameAxis = applyDrop(nested, 'a', drop('pane-bottom', 'b'));
  assert.ok(movedSameAxis.type === 'split');
  assert.equal(movedSameAxis.direction, 'vertical');
  assert.deepEqual(movedSameAxis.children, [leaf('b'), leaf('a'), leaf('c')]);
  assert.ok(movedSameAxis.weights.every((w) => Math.abs(w - 1 / 3) < 1e-12));
});

test('applyDrop edge docks remove the dragged leaf and wrap the root at 0.5', () => {
  const root: SplitTreeNode = {
    type: 'split',
    direction: 'horizontal',
    weights: [0.6, 0.4],
    children: [leaf('a'), leaf('b')],
  };
  const drop = (kind: DropZoneKind): ActiveDrop => ({
    kind,
    previewRect: { x: 0, y: 0, width: 1, height: 1 },
    label: 'test',
  });
  assert.deepEqual(applyDrop(root, 'a', drop('edge-left')), {
    type: 'split',
    direction: 'horizontal',
    weights: [0.5, 0.5],
    children: [leaf('a'), leaf('b')],
  });
  assert.deepEqual(applyDrop(root, 'a', drop('edge-right')), {
    type: 'split',
    direction: 'horizontal',
    weights: [0.5, 0.5],
    children: [leaf('b'), leaf('a')],
  });
  assert.deepEqual(applyDrop(root, 'a', drop('edge-top')), {
    type: 'split',
    direction: 'vertical',
    weights: [0.5, 0.5],
    children: [leaf('a'), leaf('b')],
  });
  assert.deepEqual(applyDrop(root, 'a', drop('edge-bottom')), {
    type: 'split',
    direction: 'vertical',
    weights: [0.5, 0.5],
    children: [leaf('b'), leaf('a')],
  });
  assert.deepEqual(applyDrop(root, 'b', drop('edge-left')), {
    type: 'split',
    direction: 'horizontal',
    weights: [0.5, 0.5],
    children: [leaf('b'), leaf('a')],
  });

  // Same-axis edge dock on a 2-column horizontal root appends flat and re-equalizes to [1/3, 1/3, 1/3]
  const edgeSameAxis = applyDrop(designRoot, 'media', drop('edge-left'));
  assert.ok(edgeSameAxis.type === 'split');
  assert.equal(edgeSameAxis.direction, 'horizontal');
  assert.equal(edgeSameAxis.children.length, 3);
  assert.deepEqual(edgeSameAxis.children[0], leaf('media'));
  assert.ok(edgeSameAxis.weights.every((w) => Math.abs(w - 1 / 3) < 1e-12));
});

test('applyDrop safely no-ops on self drops, missing targets, null drops and single panes', () => {
  const root: SplitTreeNode = {
    type: 'split',
    direction: 'horizontal',
    weights: [0.5, 0.5],
    children: [leaf('a'), leaf('b')],
  };
  const single = leaf('a');
  const edgeDrop: ActiveDrop = {
    kind: 'edge-left',
    previewRect: { x: 0, y: 0, width: 1, height: 1 },
    label: 'test',
  };
  const swapDrop: ActiveDrop = {
    kind: 'pane-swap',
    targetPaneId: 'a',
    previewRect: { x: 0, y: 0, width: 1, height: 1 },
    label: 'Swap pane',
  };
  const selfSplit: ActiveDrop = {
    kind: 'pane-right',
    targetPaneId: 'a',
    previewRect: { x: 0, y: 0, width: 1, height: 1 },
    label: 'test',
  };
  const missingTarget: ActiveDrop = {
    kind: 'pane-left',
    targetPaneId: 'z',
    previewRect: { x: 0, y: 0, width: 1, height: 1 },
    label: 'test',
  };
  assert.equal(applyDrop(single, 'a', edgeDrop), single);
  assert.equal(applyDrop(single, 'a', swapDrop), single);
  assert.equal(applyDrop(root, 'a', null), root);
  assert.equal(applyDrop(root, 'a', swapDrop), root);
  assert.equal(applyDrop(root, 'a', selfSplit), root);
  assert.equal(applyDrop(root, 'a', missingTarget), root);
  assert.equal(applyDrop(root, 'z', edgeDrop), root);

  const before = JSON.stringify(designRoot);
  const moved = applyDrop(designRoot, 'docs', {
    kind: 'pane-right',
    targetPaneId: 'media',
    previewRect: { x: 0, y: 0, width: 1, height: 1 },
    label: 'test',
  });
  assert.notEqual(moved, designRoot);
  assert.equal(JSON.stringify(designRoot), before);
  assert.deepEqual(collectLeafIds(moved).sort(), ['article', 'docs', 'media', 'pr']);
});
