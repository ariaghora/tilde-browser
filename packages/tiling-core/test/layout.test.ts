import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GUTTER_SIZE,
  HEADER_HEIGHT,
  clampSidebarWidth,
  computeSplitChildrenRects,
  computeSplitRects,
  computeWindowLayout,
  findSplitAtPath,
  getTrafficLightPosition,
  layoutSplitTree,
  minimumExtent,
  normalizeRect,
  normalizeSplitTree,
  splitLengths,
  splitLengthsN,
} from '../src/index.ts';
import type { Rect, SplitTreeNode } from '../src/index.ts';

const WINDOW = { width: 1440, height: 900 };
const ZERO: Rect = { x: 0, y: 0, width: 0, height: 0 };
const leaf = (paneId: string): SplitTreeNode => ({ type: 'leaf', paneId });

test('computeWindowLayout hidden mode fills the window inset', () => {
  const layout = computeWindowLayout(WINDOW, 'hidden', 216);
  assert.deepEqual(layout.topBarRect, ZERO);
  assert.deepEqual(layout.sidebarRect, ZERO);
  assert.deepEqual(layout.workspaceRect, { x: 8, y: 8, width: 1424, height: 884 });
  assert.equal(layout.sidebarWidth, 216);
});

test('computeWindowLayout top mode reserves a 36 pt top bar plus 8 pt gutter', () => {
  const layout = computeWindowLayout(WINDOW, 'top', 216);
  assert.deepEqual(layout.topBarRect, { x: 8, y: 8, width: 1424, height: 36 });
  assert.deepEqual(layout.sidebarRect, ZERO);
  assert.deepEqual(layout.workspaceRect, { x: 8, y: 52, width: 1424, height: 840 });
  assert.equal(52 + 840 + 8, 900);
});

test('computeWindowLayout side mode reserves the clamped sidebar plus 8 pt gutter', () => {
  const layout = computeWindowLayout(WINDOW, 'side', 216);
  assert.deepEqual(layout.sidebarRect, { x: 8, y: 8, width: 216, height: 884 });
  assert.deepEqual(layout.topBarRect, ZERO);
  assert.deepEqual(layout.workspaceRect, { x: 232, y: 8, width: 1200, height: 884 });
  assert.equal(232 + 1200 + 8, 1440);

  const wide = computeWindowLayout(WINDOW, 'side', 500);
  assert.equal(wide.sidebarWidth, 280);
  assert.deepEqual(wide.sidebarRect, { x: 8, y: 8, width: 280, height: 884 });
  assert.deepEqual(wide.workspaceRect, { x: 296, y: 8, width: 1136, height: 884 });

  const narrow = computeWindowLayout(WINDOW, 'side', 50);
  assert.equal(narrow.sidebarWidth, 180);
  assert.deepEqual(narrow.sidebarRect, { x: 8, y: 8, width: 180, height: 884 });
  assert.deepEqual(narrow.workspaceRect, { x: 196, y: 8, width: 1236, height: 884 });
});

test('window layout is integer snapped for fractional window sizes', () => {
  const layout = computeWindowLayout({ width: 1440.4, height: 899.6 }, 'hidden', 215.7);
  assert.deepEqual(layout.workspaceRect, { x: 8, y: 8, width: 1424, height: 884 });
  assert.equal(layout.sidebarWidth, 216);
});

test('getTrafficLightPosition aligns with the pane header, top bar and sidebar row', () => {
  const hidden = getTrafficLightPosition('hidden');
  const top = getTrafficLightPosition('top');
  const side = getTrafficLightPosition('side');
  assert.deepEqual(hidden, { x: 26, y: 22 });
  assert.deepEqual(top, { x: 26, y: 26 });
  assert.deepEqual(side, { x: 26, y: 22 });

  const hiddenLayout = computeWindowLayout(WINDOW, 'hidden', 216);
  const hiddenTree = layoutSplitTree(leaf('a'), hiddenLayout.workspaceRect, {
    reservesTrafficLights: true,
  });
  const header = hiddenTree.panes[0].headerRect;
  assert.equal(header.height, HEADER_HEIGHT);
  assert.equal(hidden.y, header.y + header.height / 2);
  assert.equal(hidden.x, header.x + 18);

  const topLayout = computeWindowLayout(WINDOW, 'top', 216);
  assert.equal(top.y, topLayout.topBarRect.y + topLayout.topBarRect.height / 2);
  assert.equal(top.x, topLayout.topBarRect.x + 18);

  const sideLayout = computeWindowLayout(WINDOW, 'side', 216);
  assert.equal(side.y, sideLayout.sidebarRect.y + HEADER_HEIGHT / 2);
  assert.equal(side.x, sideLayout.sidebarRect.x + 18);
});

test('single pane layout gets 28 pt header, content below, and traffic light reservation', () => {
  const hidden = computeWindowLayout(WINDOW, 'hidden', 216);
  const hiddenTab = layoutSplitTree(leaf('a'), hidden.workspaceRect, {
    reservesTrafficLights: true,
  });
  assert.equal(hiddenTab.gutters.length, 0);
  assert.equal(hiddenTab.panes.length, 1);
  assert.deepEqual(hiddenTab.panes[0], {
    paneId: 'a',
    rect: { x: 8, y: 8, width: 1424, height: 884 },
    headerRect: { x: 8, y: 8, width: 1424, height: 28 },
    contentRect: { x: 8, y: 36, width: 1424, height: 856 },
    reservesTrafficLights: true,
  });

  const top = computeWindowLayout(WINDOW, 'top', 216);
  const topTab = layoutSplitTree(leaf('a'), top.workspaceRect, { reservesTrafficLights: false });
  assert.deepEqual(topTab.panes[0].rect, { x: 8, y: 52, width: 1424, height: 840 });
  assert.deepEqual(topTab.panes[0].headerRect, { x: 8, y: 52, width: 1424, height: 28 });
  assert.deepEqual(topTab.panes[0].contentRect, { x: 8, y: 80, width: 1424, height: 812 });
  assert.equal(topTab.panes[0].reservesTrafficLights, false);

  const side = computeWindowLayout(WINDOW, 'side', 216);
  const sideTab = layoutSplitTree(leaf('a'), side.workspaceRect, { reservesTrafficLights: true });
  assert.deepEqual(sideTab.panes[0].rect, { x: 232, y: 8, width: 1200, height: 884 });
  assert.equal(sideTab.panes[0].reservesTrafficLights, true);
});

test('splitLengths snaps integers and clamps ratios', () => {
  assert.deepEqual(splitLengths(800, 0.5), { first: 396, second: 396 });
  assert.deepEqual(splitLengths(1424, 0.5), { first: 708, second: 708 });
  assert.deepEqual(splitLengths(801, 0.5), { first: 397, second: 396 });
  assert.deepEqual(splitLengths(1424, 0), { first: 0, second: 1416 });
  assert.deepEqual(splitLengths(1424, 1), { first: 1416, second: 0 });
  assert.deepEqual(splitLengths(1424, Number.NaN), { first: 708, second: 708 });
  assert.deepEqual(splitLengths(4, 0.5), { first: 0, second: 0 });
  assert.deepEqual(splitLengths(0, 0.5), { first: 0, second: 0 });
});

test('computeSplitRects produces adjacent integers around the 8 pt gutter', () => {
  const horizontal = computeSplitRects({ x: 0, y: 0, width: 801, height: 400 }, 'horizontal', 0.5);
  assert.deepEqual(horizontal.first, { x: 0, y: 0, width: 397, height: 400 });
  assert.deepEqual(horizontal.gutter, { x: 397, y: 0, width: 8, height: 400 });
  assert.deepEqual(horizontal.second, { x: 405, y: 0, width: 396, height: 400 });
  assert.equal(horizontal.firstLength, 397);
  assert.equal(horizontal.secondLength, 396);
  assert.equal(horizontal.first.x + horizontal.first.width + GUTTER_SIZE + horizontal.second.width, 801);

  const vertical = computeSplitRects({ x: 2, y: 4, width: 300, height: 501 }, 'vertical', 0.5);
  assert.deepEqual(vertical.first, { x: 2, y: 4, width: 300, height: 247 });
  assert.deepEqual(vertical.gutter, { x: 2, y: 251, width: 300, height: 8 });
  assert.deepEqual(vertical.second, { x: 2, y: 259, width: 300, height: 246 });
  assert.equal(vertical.first.y + vertical.first.height + GUTTER_SIZE + vertical.second.height, 505);
});

test('layoutSplitTree lays out two horizontal panes with gutter visual and hit rects', () => {
  const root: SplitTreeNode = {
    type: 'split',
    direction: 'horizontal',
    children: [leaf('a'), leaf('b')],
    weights: [0.5, 0.5],
  };
  const layout = layoutSplitTree(root, { x: 8, y: 8, width: 1424, height: 884 }, {
    reservesTrafficLights: true,
  });
  assert.deepEqual(layout.panes.map((p) => p.paneId), ['a', 'b']);
  assert.deepEqual(layout.panes[0], {
    paneId: 'a',
    rect: { x: 8, y: 8, width: 708, height: 884 },
    headerRect: { x: 8, y: 8, width: 708, height: 28 },
    contentRect: { x: 8, y: 36, width: 708, height: 856 },
    reservesTrafficLights: true,
  });
  assert.deepEqual(layout.panes[1], {
    paneId: 'b',
    rect: { x: 724, y: 8, width: 708, height: 884 },
    headerRect: { x: 724, y: 8, width: 708, height: 28 },
    contentRect: { x: 724, y: 36, width: 708, height: 856 },
    reservesTrafficLights: false,
  });
  assert.deepEqual(layout.gutters, [
    {
      splitPath: ':0',
      direction: 'horizontal',
      rect: { x: 716, y: 8, width: 8, height: 884 },
      hitRect: { x: 713, y: 8, width: 14, height: 884 },
      ratio: 0.5,
    },
  ]);
});

test('layoutSplitTree lays out vertical panes with 14 pt vertical hit rects', () => {
  const root: SplitTreeNode = {
    type: 'split',
    direction: 'vertical',
    children: [leaf('top'), leaf('bottom')],
    weights: [0.5, 0.5],
  };
  const layout = layoutSplitTree(root, { x: 8, y: 8, width: 1424, height: 884 });
  assert.deepEqual(layout.panes[0].rect, { x: 8, y: 8, width: 1424, height: 438 });
  assert.deepEqual(layout.panes[1].rect, { x: 8, y: 454, width: 1424, height: 438 });
  assert.deepEqual(layout.gutters, [
    {
      splitPath: ':0',
      direction: 'vertical',
      rect: { x: 8, y: 446, width: 1424, height: 8 },
      hitRect: { x: 8, y: 443, width: 1424, height: 14 },
      ratio: 0.5,
    },
  ]);
});

test('layoutSplitTree visits nested trees pre-order with split paths and one traffic light owner', () => {
  const root: SplitTreeNode = {
    type: 'split',
    direction: 'horizontal',
    weights: [0.5, 0.5],
    children: [
      {
        type: 'split',
        direction: 'vertical',
        weights: [0.5, 0.5],
        children: [leaf('a'), leaf('b')],
      },
      leaf('c'),
    ],
  };
  const layout = layoutSplitTree(root, { x: 8, y: 8, width: 1424, height: 884 }, {
    reservesTrafficLights: true,
  });
  assert.deepEqual(layout.panes.map((p) => p.paneId), ['a', 'b', 'c']);
  assert.deepEqual(layout.panes[0].rect, { x: 8, y: 8, width: 708, height: 438 });
  assert.deepEqual(layout.panes[1].rect, { x: 8, y: 454, width: 708, height: 438 });
  assert.deepEqual(layout.panes[2].rect, { x: 724, y: 8, width: 708, height: 884 });
  assert.deepEqual(layout.panes.map((p) => p.reservesTrafficLights), [true, false, false]);
  assert.deepEqual(layout.gutters.map((g) => g.splitPath), [':0', '0:0']);
  assert.deepEqual(layout.gutters[0], {
    splitPath: ':0',
    direction: 'horizontal',
    rect: { x: 716, y: 8, width: 8, height: 884 },
    hitRect: { x: 713, y: 8, width: 14, height: 884 },
    ratio: 0.5,
  });
  assert.deepEqual(layout.gutters[1], {
    splitPath: '0:0',
    direction: 'vertical',
    rect: { x: 8, y: 446, width: 708, height: 8 },
    hitRect: { x: 8, y: 443, width: 708, height: 14 },
    ratio: 0.5,
  });
});

test('layoutSplitTree derives grandchild paths 0.0, 0.1, 1.0, 1.1', () => {
  const root: SplitTreeNode = {
    type: 'split',
    direction: 'horizontal',
    weights: [0.5, 0.5],
    children: [
      {
        type: 'split',
        direction: 'vertical',
        weights: [0.5, 0.5],
        children: [
          {
            type: 'split',
            direction: 'horizontal',
            weights: [0.5, 0.5],
            children: [leaf('a'), leaf('b')],
          },
          leaf('c'),
        ],
      },
      {
        type: 'split',
        direction: 'vertical',
        weights: [0.5, 0.5],
        children: [
          {
            type: 'split',
            direction: 'horizontal',
            weights: [0.5, 0.5],
            children: [leaf('d'), leaf('e')],
          },
          leaf('f'),
        ],
      },
    ],
  };
  const layout = layoutSplitTree(root, { x: 8, y: 8, width: 1424, height: 884 });
  assert.deepEqual(layout.gutters.map((g) => g.splitPath), [':0', '0:0', '0.0:0', '1:0', '1.0:0']);
  assert.deepEqual(layout.panes.map((p) => p.paneId), ['a', 'b', 'c', 'd', 'e', 'f']);
});

test('layoutSplitTree snaps odd widths and custom ratios without overlap', () => {
  const odd: SplitTreeNode = {
    type: 'split',
    direction: 'horizontal',
    children: [leaf('a'), leaf('b')],
    weights: [0.5, 0.5],
  };
  const oddLayout = layoutSplitTree(odd, { x: 0, y: 0, width: 801, height: 400 });
  assert.deepEqual(oddLayout.panes[0].rect, { x: 0, y: 0, width: 397, height: 400 });
  assert.deepEqual(oddLayout.gutters[0].rect, { x: 397, y: 0, width: 8, height: 400 });
  assert.deepEqual(oddLayout.panes[1].rect, { x: 405, y: 0, width: 396, height: 400 });
  assert.equal(oddLayout.panes[1].rect.x + oddLayout.panes[1].rect.width, 801);
  assert.equal(oddLayout.panes[0].contentRect.height, 400 - HEADER_HEIGHT);

  const custom: SplitTreeNode = {
    type: 'split',
    direction: 'horizontal',
    children: [leaf('a'), leaf('b')],
    weights: [0.3, 0.7],
  };
  const customLayout = layoutSplitTree(custom, { x: 8, y: 8, width: 1424, height: 884 });
  assert.deepEqual(customLayout.panes[0].rect, { x: 8, y: 8, width: 425, height: 884 });
  assert.deepEqual(customLayout.panes[1].rect, { x: 441, y: 8, width: 991, height: 884 });
  assert.equal(customLayout.panes[1].rect.x + customLayout.panes[1].rect.width, 1432);
});

test('minimumExtent accounts for nested splits along each axis', () => {
  assert.equal(minimumExtent(leaf('a'), 'horizontal'), 220);
  assert.equal(minimumExtent(leaf('a'), 'vertical'), 140);
  const horizontal: SplitTreeNode = {
    type: 'split',
    direction: 'horizontal',
    children: [leaf('a'), leaf('b')],
    weights: [0.5, 0.5],
  };
  assert.equal(minimumExtent(horizontal, 'horizontal'), 448);
  assert.equal(minimumExtent(horizontal, 'vertical'), 140);
  const vertical: SplitTreeNode = {
    type: 'split',
    direction: 'vertical',
    children: [leaf('a'), leaf('b')],
    weights: [0.5, 0.5],
  };
  assert.equal(minimumExtent(vertical, 'horizontal'), 220);
  assert.equal(minimumExtent(vertical, 'vertical'), 288);
  const threeCols: SplitTreeNode = {
    type: 'split',
    direction: 'horizontal',
    children: [leaf('a'), leaf('b'), leaf('c')],
    weights: [1 / 3, 1 / 3, 1 / 3],
  };
  assert.equal(minimumExtent(threeCols, 'horizontal'), 676);
  assert.equal(minimumExtent(threeCols, 'vertical'), 140);
});

test('findSplitAtPath resolves root and nested split rects', () => {
  const root: SplitTreeNode = {
    type: 'split',
    direction: 'horizontal',
    weights: [0.5, 0.5],
    children: [
      {
        type: 'split',
        direction: 'vertical',
        weights: [0.5, 0.5],
        children: [leaf('a'), leaf('b')],
      },
      leaf('c'),
    ],
  };
  const ws = { x: 8, y: 8, width: 1424, height: 884 };
  const rootSplit = findSplitAtPath(root, '', ws);
  assert.ok(rootSplit);
  assert.deepEqual(rootSplit.rect, ws);
  assert.equal(rootSplit.gutterIndex, 0);
  assert.deepEqual(findSplitAtPath(root, ':0', ws), rootSplit);
  assert.equal(findSplitAtPath(root, ':1', ws), null);
  const childSplit = findSplitAtPath(root, '0', ws);
  assert.ok(childSplit);
  assert.deepEqual(childSplit.rect, { x: 8, y: 8, width: 708, height: 884 });
  assert.equal(childSplit.node.direction, 'vertical');
  assert.deepEqual(findSplitAtPath(root, '0:0', ws), childSplit);
  assert.equal(findSplitAtPath(root, '0.1', ws), null);
  assert.equal(findSplitAtPath(root, '1', ws), null);
  assert.equal(findSplitAtPath(root, 'x', ws), null);
});

test('normalizeRect rounds and clamps negative sizes', () => {
  assert.deepEqual(normalizeRect({ x: 1.4, y: 2.6, width: -5, height: 10.2 }), {
    x: 1,
    y: 3,
    width: 0,
    height: 10,
  });
  assert.equal(clampSidebarWidth(0), 180);
});

test('n-ary layoutSplitTree distributes 3-way and 4-way containers with zero gaps and local pair ratios', () => {
  const three: SplitTreeNode = {
    type: 'split',
    direction: 'horizontal',
    children: [leaf('a'), leaf('b'), leaf('c')],
    weights: [1 / 3, 1 / 3, 1 / 3],
  };
  const ws = { x: 8, y: 8, width: 1424, height: 884 };
  const layout3 = layoutSplitTree(three, ws);
  assert.deepEqual(layout3.panes.map((p) => p.rect.width), [469, 470, 469]);
  assert.equal(
    layout3.panes[0]!.rect.width +
      GUTTER_SIZE +
      layout3.panes[1]!.rect.width +
      GUTTER_SIZE +
      layout3.panes[2]!.rect.width,
    1424,
  );
  assert.deepEqual(layout3.gutters.map((g) => g.splitPath), [':0', ':1']);
  assert.ok(Math.abs(layout3.gutters[0]!.ratio - 0.5) < 1e-12);
  assert.ok(Math.abs(layout3.gutters[1]!.ratio - 0.5) < 1e-12);
  assert.equal(layout3.gutters[0]!.rect.x, layout3.panes[0]!.rect.x + layout3.panes[0]!.rect.width);
  assert.equal(layout3.panes[1]!.rect.x, layout3.gutters[0]!.rect.x + GUTTER_SIZE);
  assert.equal(layout3.gutters[1]!.rect.x, layout3.panes[1]!.rect.x + layout3.panes[1]!.rect.width);
  assert.equal(layout3.panes[2]!.rect.x, layout3.gutters[1]!.rect.x + GUTTER_SIZE);

  const four: SplitTreeNode = {
    type: 'split',
    direction: 'horizontal',
    children: [leaf('a'), leaf('b'), leaf('c'), leaf('d')],
    weights: [0.25, 0.25, 0.25, 0.25],
  };
  const layout4 = layoutSplitTree(four, ws);
  assert.deepEqual(layout4.panes.map((p) => p.rect.width), [350, 350, 350, 350]);
  assert.deepEqual(layout4.gutters.map((g) => g.splitPath), [':0', ':1', ':2']);
  assert.deepEqual(splitLengthsN(1424, [0.25, 0.25, 0.25, 0.25]), [350, 350, 350, 350]);
  const multi = computeSplitChildrenRects(ws, 'horizontal', [0.5, 0.25, 0.25]);
  assert.equal(multi.gutters.length, 2);
  assert.equal(multi.children.length, 3);
});

test('normalizeSplitTree unwraps single-child splits, collapses empty splits, and flattens same-direction children', () => {
  assert.equal(
    normalizeSplitTree({ type: 'split', direction: 'horizontal', children: [], weights: [] }),
    null,
  );
  assert.deepEqual(
    normalizeSplitTree({ type: 'split', direction: 'horizontal', children: [leaf('a')], weights: [1] }),
    leaf('a'),
  );
  const nestedSameAxis: SplitTreeNode = {
    type: 'split',
    direction: 'horizontal',
    weights: [0.4, 0.6],
    children: [
      leaf('a'),
      {
        type: 'split',
        direction: 'horizontal',
        weights: [0.5, 0.5],
        children: [leaf('b'), leaf('c')],
      },
    ],
  };
  const flattened = normalizeSplitTree(nestedSameAxis);
  assert.ok(flattened && flattened.type === 'split');
  assert.deepEqual(flattened.children, [leaf('a'), leaf('b'), leaf('c')]);
  assert.ok(Math.abs(flattened.weights[0]! - 0.4) < 1e-12);
  assert.ok(Math.abs(flattened.weights[1]! - 0.3) < 1e-12);
  assert.ok(Math.abs(flattened.weights[2]! - 0.3) < 1e-12);
});
