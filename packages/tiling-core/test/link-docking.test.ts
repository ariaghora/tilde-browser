import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LINK_DRAG_EDGE_MARGIN,
  WorkspaceEngine,
  applyWorkspaceLinkDrop,
  collectLeafIds,
  computeLinkDragOverlaySnapshot,
  computeLinkPaneTargetRects,
  computeWindowLayout,
  createInitialWorkspace,
  layoutSplitTree,
  linkTitleFallback,
  parseDroppedLinkUrl,
  parseUriList,
  resolveDocking,
  resolveLinkDocking,
  sanitizeHttpUrl,
  shouldActivateLinkDragOverlay,
} from '../src/index.ts';
import type { Point, SplitTreeNode } from '../src/index.ts';

const WINDOW = { width: 1440, height: 900 };
const WS = computeWindowLayout(WINDOW, 'hidden', 216).workspaceRect;
const leaf = (paneId: string): SplitTreeNode => ({ type: 'leaf', paneId });

const twoPaneRoot: SplitTreeNode = {
  type: 'split',
  direction: 'horizontal',
  weights: [0.5, 0.5],
  children: [leaf('left'), leaf('right')],
};

// ---------------------------------------------------------------------------
// URL sanitization & text/uri-list parsing
// ---------------------------------------------------------------------------

test('sanitizeHttpUrl accepts valid http and https URLs and rejects unsafe schemes', () => {
  assert.equal(sanitizeHttpUrl('https://example.com/docs?q=1#top'), 'https://example.com/docs?q=1#top');
  assert.equal(sanitizeHttpUrl('  http://localhost:3000/test  '), 'http://localhost:3000/test');
  assert.equal(sanitizeHttpUrl('HTTPS://Example.COM/Path'), 'https://example.com/Path');

  // Explicitly rejected unsafe or malformed schemes
  assert.equal(sanitizeHttpUrl('javascript:alert(1)'), null);
  assert.equal(sanitizeHttpUrl('JAVASCRIPT:void(0)'), null);
  assert.equal(sanitizeHttpUrl('file:///etc/passwd'), null);
  assert.equal(sanitizeHttpUrl('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(sanitizeHttpUrl('blob:https://example.com/1234'), null);
  assert.equal(sanitizeHttpUrl('vbscript:msgbox(1)'), null);
  assert.equal(sanitizeHttpUrl('about:blank'), null);
  assert.equal(sanitizeHttpUrl('mailto:user@example.com'), null);
  assert.equal(sanitizeHttpUrl('not a url at all'), null);
  assert.equal(sanitizeHttpUrl('https://example.com/\nnewline'), null);
  assert.equal(sanitizeHttpUrl(''), null);
  assert.equal(sanitizeHttpUrl(null), null);
});

test('parseUriList ignores comments and blank lines and picks first safe http/https URL', () => {
  const payload = [
    '# Comment from macOS or browser',
    '',
    'javascript:alert(1)',
    'file:///Users/demo/secret.txt',
    'https://developer.apple.com/documentation/appkit',
    'https://second.example.com/',
  ].join('\r\n');
  assert.equal(parseUriList(payload), 'https://developer.apple.com/documentation/appkit');
  assert.equal(parseUriList('# only comments\n\njavascript:alert(1)\n'), null);
});

test('parseDroppedLinkUrl prefers uriList and falls back to plainText only for valid http/https URLs', () => {
  assert.equal(
    parseDroppedLinkUrl({
      uriList: '# title\nhttps://linear.app/issue/123\n',
      plainText: 'https://fallback.example.com/',
    }),
    'https://linear.app/issue/123',
  );
  assert.equal(
    parseDroppedLinkUrl({
      uriList: '',
      plainText: 'https://notion.so/page-1',
    }),
    'https://notion.so/page-1',
  );
  // Plain non-URL text and unsafe plain text must be rejected
  assert.equal(
    parseDroppedLinkUrl({
      uriList: '',
      plainText: 'just selected text inside Notion',
    }),
    null,
  );
  assert.equal(
    parseDroppedLinkUrl({
      uriList: 'javascript:alert(1)',
      plainText: 'file:///etc/hosts',
    }),
    null,
  );
  assert.equal(
    parseDroppedLinkUrl({
      uriList: 'data:text/html,hi',
      plainText: 'blob:https://example.com/uuid',
    }),
    null,
  );
});

test('linkTitleFallback uses trimmed title or strips leading www from hostname', () => {
  assert.equal(linkTitleFallback('https://www.github.com/tilde', '  Tilde Repo  '), 'Tilde Repo');
  assert.equal(linkTitleFallback('https://www.github.com/tilde', '   '), 'github.com');
  assert.equal(linkTitleFallback('https://docs.example.org/a/b'), 'docs.example.org');
});

// ---------------------------------------------------------------------------
// Progressive activation guard
// ---------------------------------------------------------------------------

test('shouldActivateLinkDragOverlay stays quiet in source pane interior and wakes at edges, gutters, tab bar, or Alt', () => {
  const layout = computeWindowLayout(WINDOW, 'top', 216);
  const tabLayout = layoutSplitTree(twoPaneRoot, layout.workspaceRect, {
    reservesTrafficLights: false,
  });
  const sourceRect = tabLayout.panes[0]!.rect;
  const center: Point = {
    x: Math.round(sourceRect.x + sourceRect.width / 2),
    y: Math.round(sourceRect.y + sourceRect.height / 2),
  };

  assert.equal(LINK_DRAG_EDGE_MARGIN, 40);

  // Quiet in interior of source pane
  assert.equal(
    shouldActivateLinkDragOverlay({
      pointer: center,
      sourcePaneRect: sourceRect,
      tabBarRect: layout.topBarRect,
      workspaceRect: layout.workspaceRect,
      altPressed: false,
    }),
    false,
  );

  // Wakes immediately mid-page when Option (altPressed) is held
  assert.equal(
    shouldActivateLinkDragOverlay({
      pointer: center,
      sourcePaneRect: sourceRect,
      tabBarRect: layout.topBarRect,
      workspaceRect: layout.workspaceRect,
      altPressed: true,
    }),
    true,
  );

  // Wakes near all four outer edges of source pane (~40px margin)
  assert.equal(
    shouldActivateLinkDragOverlay({
      pointer: { x: sourceRect.x + 20, y: center.y },
      sourcePaneRect: sourceRect,
      tabBarRect: layout.topBarRect,
      workspaceRect: layout.workspaceRect,
    }),
    true,
  );
  assert.equal(
    shouldActivateLinkDragOverlay({
      pointer: { x: sourceRect.x + sourceRect.width - 20, y: center.y },
      sourcePaneRect: sourceRect,
      tabBarRect: layout.topBarRect,
      workspaceRect: layout.workspaceRect,
    }),
    true,
  );
  assert.equal(
    shouldActivateLinkDragOverlay({
      pointer: { x: center.x, y: sourceRect.y + 20 },
      sourcePaneRect: sourceRect,
      tabBarRect: layout.topBarRect,
      workspaceRect: layout.workspaceRect,
    }),
    true,
  );
  assert.equal(
    shouldActivateLinkDragOverlay({
      pointer: { x: center.x, y: sourceRect.y + sourceRect.height - 20 },
      sourcePaneRect: sourceRect,
      tabBarRect: layout.topBarRect,
      workspaceRect: layout.workspaceRect,
    }),
    true,
  );

  // Wakes when crossing gutter into another pane
  const rightRect = tabLayout.panes[1]!.rect;
  assert.equal(
    shouldActivateLinkDragOverlay({
      pointer: { x: rightRect.x + 120, y: rightRect.y + 120 },
      sourcePaneRect: sourceRect,
      tabBarRect: layout.topBarRect,
      workspaceRect: layout.workspaceRect,
    }),
    true,
  );

  // Wakes over tab bar
  assert.equal(
    shouldActivateLinkDragOverlay({
      pointer: { x: 200, y: layout.topBarRect.y + 10 },
      sourcePaneRect: sourceRect,
      tabBarRect: layout.topBarRect,
      workspaceRect: layout.workspaceRect,
    }),
    true,
  );

  // Wakes for external drag (no sourcePaneRect)
  assert.equal(
    shouldActivateLinkDragOverlay({
      pointer: center,
      sourcePaneRect: null,
      tabBarRect: layout.topBarRect,
      workspaceRect: layout.workspaceRect,
    }),
    true,
  );
});

// ---------------------------------------------------------------------------
// Link docking resolution
// ---------------------------------------------------------------------------

test('resolveLinkDocking allows splitting the source pane itself, even in a 1-pane workspace', () => {
  const singleRoot = leaf('only');
  const layout = layoutSplitTree(singleRoot, WS, { reservesTrafficLights: false });
  const paneRect = layout.panes[0]!.rect;
  const targets = computeLinkPaneTargetRects(paneRect);

  // Hit pane-right target on the source pane itself
  const rightHit: Point = {
    x: targets['pane-right'].x + 10,
    y: targets['pane-right'].y + 10,
  };
  const res = resolveLinkDocking({
    workspaceRect: WS,
    panes: layout.panes,
    root: singleRoot,
    pointer: rightHit,
    sourcePaneId: 'only',
  });
  assert.equal(res.hoveredPaneId, 'only');
  assert.equal(res.activeDrop?.kind, 'pane-right');
  assert.equal(res.activeDrop?.targetPaneId, 'only');
  assert.ok(res.activeDrop?.label.startsWith('Split right'));
  assert.ok(res.activeDrop?.remainderRect);
});

test('resolveLinkDocking resolves center target as pane-navigate ("Open here") replacing swap', () => {
  const layout = layoutSplitTree(twoPaneRoot, WS, { reservesTrafficLights: false });
  const rightPane = layout.panes[1]!;
  const targets = computeLinkPaneTargetRects(rightPane.rect);
  const centerTarget = targets['pane-navigate'];
  const pointer: Point = { x: centerTarget.x + 16, y: centerTarget.y + 16 };

  const res = resolveLinkDocking({
    workspaceRect: WS,
    panes: layout.panes,
    root: twoPaneRoot,
    pointer,
    sourcePaneId: 'left',
  });
  assert.equal(res.hoveredPaneId, 'right');
  assert.equal(res.activeDrop?.kind, 'pane-navigate');
  assert.equal(res.activeDrop?.targetPaneId, 'right');
  assert.equal(res.activeDrop?.label, 'Open here');
  assert.deepEqual(res.activeDrop?.previewRect, rightPane.rect);
  assert.equal(res.activeDrop?.remainderRect, undefined);
  assert.ok(res.targets.some((t) => t.kind === 'pane-navigate' && t.active));
  assert.ok(!res.targets.some((t) => t.kind === 'pane-swap'));
});

test('resolveLinkDocking resolves workspace outer edges, Option float-detach, and tab-bar drops', () => {
  const topLayout = computeWindowLayout(WINDOW, 'top', 216);
  const tabLayout = layoutSplitTree(twoPaneRoot, topLayout.workspaceRect, {
    reservesTrafficLights: false,
  });

  // Workspace bottom outer edge -> full-span edge-bottom
  const edgeRes = resolveLinkDocking({
    workspaceRect: topLayout.workspaceRect,
    tabBarRect: topLayout.topBarRect,
    panes: tabLayout.panes,
    root: twoPaneRoot,
    pointer: {
      x: topLayout.workspaceRect.x + 300,
      y: topLayout.workspaceRect.y + topLayout.workspaceRect.height - 10,
    },
    sourcePaneId: 'left',
  });
  assert.equal(edgeRes.activeDrop?.kind, 'edge-bottom');
  assert.equal(edgeRes.activeDrop?.previewRect.width, topLayout.workspaceRect.width);

  // Option (altPressed) anywhere -> float-detach
  const floatRes = resolveLinkDocking({
    workspaceRect: topLayout.workspaceRect,
    tabBarRect: topLayout.topBarRect,
    panes: tabLayout.panes,
    root: twoPaneRoot,
    pointer: { x: 500, y: 400 },
    sourcePaneId: 'left',
    altPressed: true,
  });
  assert.equal(floatRes.activeDrop?.kind, 'float-detach');
  assert.equal(floatRes.activeDrop?.label, 'Float pane');
  assert.equal(floatRes.targets.length, 0);

  // Drop on top tab bar -> tab-bar ("New tab")
  const tabBarRes = resolveLinkDocking({
    workspaceRect: topLayout.workspaceRect,
    tabBarRect: topLayout.topBarRect,
    panes: tabLayout.panes,
    root: twoPaneRoot,
    pointer: { x: 240, y: topLayout.topBarRect.y + 12 },
    sourcePaneId: 'left',
  });
  assert.equal(tabBarRes.activeDrop?.kind, 'tab-bar');
  assert.equal(tabBarRes.activeDrop?.label, 'New tab');
  assert.deepEqual(tabBarRes.activeDrop?.previewRect, topLayout.topBarRect);

  // resolveDocking with mode: 'link' delegates identically
  const viaMode = resolveDocking({
    mode: 'link',
    workspaceRect: topLayout.workspaceRect,
    tabBarRect: topLayout.topBarRect,
    panes: tabLayout.panes,
    root: twoPaneRoot,
    draggedPaneId: 'left',
    pointer: { x: 240, y: topLayout.topBarRect.y + 12 },
  });
  assert.equal(viaMode.activeDrop?.kind, 'tab-bar');
});

test('resolveLinkDocking also supports side tab bar drop', () => {
  const sideLayout = computeWindowLayout(WINDOW, 'side', 216);
  const tabLayout = layoutSplitTree(twoPaneRoot, sideLayout.workspaceRect, {
    reservesTrafficLights: false,
  });
  const res = resolveLinkDocking({
    workspaceRect: sideLayout.workspaceRect,
    tabBarRect: sideLayout.sidebarRect,
    panes: tabLayout.panes,
    root: twoPaneRoot,
    pointer: { x: 80, y: 200 },
    sourcePaneId: 'left',
  });
  assert.equal(res.activeDrop?.kind, 'tab-bar');
  assert.equal(res.activeDrop?.label, 'New tab');
});

// ---------------------------------------------------------------------------
// Workspace snapshot & drop mutations
// ---------------------------------------------------------------------------

test('computeLinkDragOverlaySnapshot and applyWorkspaceLinkDrop handle splits, navigate, edge, float, tab-bar, and unsafe URLs', () => {
  const initial = createInitialWorkspace();
  const initialSnap = WorkspaceEngine.computeWorkspaceSnapshot(initial, WINDOW, true);
  const sourcePane = initialSnap.panes[0]!;
  const otherPane = initialSnap.panes[1]!;

  // 1. Unsafe URLs produce null overlay snapshot and no-op drop
  assert.equal(
    computeLinkDragOverlaySnapshot(initial, WINDOW, true, {
      url: 'javascript:alert(1)',
      sourcePaneId: sourcePane.id,
      pointer: { x: 200, y: 200 },
    }),
    null,
  );
  const unsafeDropState = applyWorkspaceLinkDrop(
    initial,
    'file:///etc/passwd',
    {
      kind: 'pane-right',
      targetPaneId: sourcePane.id,
      previewRect: sourcePane.rect,
      label: 'Split right',
    },
    { windowSize: WINDOW },
  );
  assert.equal(unsafeDropState, initial);

  // 2. Source-pane split creates new pane with target URL & title
  const sourceTargets = computeLinkPaneTargetRects(sourcePane.rect);
  const splitOverlay = computeLinkDragOverlaySnapshot(initial, WINDOW, true, {
    url: 'https://example.com/guide',
    title: 'Guide',
    sourcePaneId: sourcePane.id,
    pointer: {
      x: sourceTargets['pane-right'].x + 12,
      y: sourceTargets['pane-right'].y + 12,
    },
  });
  assert.ok(splitOverlay);
  assert.equal(splitOverlay.dragKind, 'link');
  assert.equal(splitOverlay.draggedUrl, 'https://example.com/guide');
  assert.equal(splitOverlay.draggedTitle, 'Guide');
  assert.equal(splitOverlay.activeDrop?.kind, 'pane-right');
  assert.equal(splitOverlay.activeDrop?.targetPaneId, sourcePane.id);

  const afterSplit = applyWorkspaceLinkDrop(
    initial,
    'https://example.com/guide',
    splitOverlay.activeDrop,
    { title: 'Guide', windowSize: WINDOW },
  );
  const activeTabAfterSplit = afterSplit.tabs.find((t) => t.id === afterSplit.activeTabId)!;
  assert.equal(collectLeafIds(activeTabAfterSplit.root).length, initialSnap.panes.length + 1);
  const createdPane = afterSplit.panes[afterSplit.activePaneId]!;
  assert.equal(createdPane.url, 'https://example.com/guide');
  assert.equal(createdPane.title, 'Guide');

  // 3. Center pane-navigate navigates hovered pane without adding panes
  const otherTargets = computeLinkPaneTargetRects(otherPane.rect);
  const navOverlay = computeLinkDragOverlaySnapshot(initial, WINDOW, true, {
    url: 'https://example.com/nav',
    sourcePaneId: sourcePane.id,
    pointer: {
      x: otherTargets['pane-navigate'].x + 12,
      y: otherTargets['pane-navigate'].y + 12,
    },
  });
  assert.equal(navOverlay?.activeDrop?.kind, 'pane-navigate');
  const afterNav = applyWorkspaceLinkDrop(
    initial,
    'https://example.com/nav',
    navOverlay!.activeDrop,
    { windowSize: WINDOW },
  );
  assert.equal(afterNav.panes[otherPane.id]?.url, 'https://example.com/nav');
  assert.equal(afterNav.activePaneId, otherPane.id);
  assert.equal(Object.keys(afterNav.panes).length, Object.keys(initial.panes).length);

  // 4. Option float-detach creates a floating pane without disturbing tiled tree
  const floatOverlay = computeLinkDragOverlaySnapshot(initial, WINDOW, true, {
    url: 'https://example.com/peek',
    title: 'Peek Docs',
    sourcePaneId: sourcePane.id,
    pointer: { x: 640, y: 360 },
    altPressed: true,
  });
  assert.equal(floatOverlay?.activeDrop?.kind, 'float-detach');
  const afterFloat = applyWorkspaceLinkDrop(
    initial,
    'https://example.com/peek',
    floatOverlay!.activeDrop,
    { title: 'Peek Docs', windowSize: WINDOW },
  );
  assert.equal(afterFloat.floatingPanes.length, 1);
  const floatPaneId = afterFloat.floatingPanes[0]!.paneId;
  assert.equal(afterFloat.panes[floatPaneId]?.url, 'https://example.com/peek');
  assert.equal(afterFloat.panes[floatPaneId]?.title, 'Peek Docs');
  assert.equal(
    collectLeafIds(afterFloat.tabs.find((t) => t.id === afterFloat.activeTabId)!.root).length,
    initialSnap.panes.length,
  );

  // 5. Tab bar drop opens URL in a new tab
  const withTopBar = WorkspaceEngine.setTabBarMode(initial, 'top');
  const topSnap = WorkspaceEngine.computeWorkspaceSnapshot(withTopBar, WINDOW, true);
  const tabOverlay = computeLinkDragOverlaySnapshot(withTopBar, WINDOW, true, {
    url: 'https://example.com/new-tab',
    title: 'New Tab Link',
    sourcePaneId: sourcePane.id,
    pointer: { x: 200, y: topSnap.topBarRect.y + 10 },
  });
  assert.equal(tabOverlay?.activeDrop?.kind, 'tab-bar');
  const afterTab = applyWorkspaceLinkDrop(
    withTopBar,
    'https://example.com/new-tab',
    tabOverlay!.activeDrop,
    { title: 'New Tab Link', windowSize: WINDOW },
  );
  assert.equal(afterTab.tabs.length, withTopBar.tabs.length + 1);
  assert.equal(afterTab.panes[afterTab.activePaneId]?.url, 'https://example.com/new-tab');

  // 6. External drag with empty URL during protected dragover still produces active link snapshot
  const externalOverlay = computeLinkDragOverlaySnapshot(withTopBar, WINDOW, true, {
    url: '',
    isExternal: true,
    pointer: { x: 200, y: topSnap.topBarRect.y + 10 },
  });
  assert.ok(externalOverlay);
  assert.equal(externalOverlay.dragKind, 'link');
  assert.equal(externalOverlay.draggedTitle, 'External link');
  assert.equal(externalOverlay.activeDrop?.kind, 'tab-bar');
});

test('applyWorkspaceLinkDrop into a same-axis horizontal container inserts flat and equalizes to 1/3', () => {
  let state = createInitialWorkspace();
  state = WorkspaceEngine.createTab(state, { url: 'https://a.example', title: 'A' });
  const paneA = state.activePaneId;
  state = WorkspaceEngine.splitPane(state, paneA, 'horizontal', 'https://b.example');
  const paneB = state.activePaneId;

  const next = applyWorkspaceLinkDrop(state, 'https://c.example', {
    kind: 'pane-right',
    targetPaneId: paneB,
    previewRect: { x: 0, y: 0, width: 100, height: 100 },
    label: 'Split right',
  });
  const tab = next.tabs.find((t) => t.id === next.activeTabId)!;
  assert.ok(tab.root && tab.root.type === 'split');
  assert.equal(tab.root.direction, 'horizontal');
  assert.equal(tab.root.children.length, 3);
  assert.ok(tab.root.weights.every((w) => Math.abs(w - 1 / 3) < 1e-12));

  // Dropping another link onto edge-left prepends flat into the horizontal root -> 4 equal columns
  const fourth = applyWorkspaceLinkDrop(next, 'https://d.example', {
    kind: 'edge-left',
    previewRect: { x: 0, y: 0, width: 100, height: 100 },
    label: 'Dock to left edge',
  });
  const tab4 = fourth.tabs.find((t) => t.id === fourth.activeTabId)!;
  assert.ok(tab4.root && tab4.root.type === 'split');
  assert.equal(tab4.root.direction, 'horizontal');
  assert.equal(tab4.root.children.length, 4);
  assert.ok(tab4.root.weights.every((w) => Math.abs(w - 0.25) < 1e-12));
});
