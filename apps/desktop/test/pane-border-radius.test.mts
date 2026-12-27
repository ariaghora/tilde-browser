import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import Module, { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import type * as PaneViewManagerModule from '../src/main/pane-view-manager';
import type * as ContractModule from '../src/shared/contract';

const DESKTOP_DIR = path.resolve(import.meta.dirname, '..');
const REPO_ROOT = path.resolve(DESKTOP_DIR, '..', '..');

// ---------------------------------------------------------------------------
// Minimal Electron stub to drive real `PaneViewManager` lifecycle transitions.
// ---------------------------------------------------------------------------

class FakeWebContents extends EventEmitter {
  destroyed = false;
  focused = false;
  loading = false;
  lastUrl = '';
  loadCalls: string[] = [];
  nextLoadError: Error | null = null;
  windowOpenHandler: ((details: unknown) => unknown) | null = null;
  session = {};

  isDestroyed(): boolean {
    return this.destroyed;
  }

  isFocused(): boolean {
    return this.focused;
  }

  focus(): void {
    this.focused = true;
    this.emit('focus');
  }

  getURL(): string {
    return this.lastUrl;
  }

  getTitle(): string {
    return '';
  }

  isLoading(): boolean {
    return this.loading;
  }

  isAudioMuted(): boolean {
    return false;
  }

  isCurrentlyAudible(): boolean {
    return false;
  }

  isDevToolsOpened(): boolean {
    return false;
  }

  setUserAgent(_ua: string): void {}
  setAudioMuted(_muted: boolean): void {}
  setZoomLevel(_level: number): void {}
  setWindowOpenHandler(handler: (details: unknown) => unknown): void {
    this.windowOpenHandler = handler;
  }

  loadURL(url: string): Promise<void> {
    this.lastUrl = url;
    this.loadCalls.push(url);
    if (this.nextLoadError) {
      const err = this.nextLoadError;
      this.nextLoadError = null;
      return Promise.reject(err);
    }
    return Promise.resolve();
  }

  send(_channel: string, ..._args: unknown[]): void {}

  executeJavaScript(_code: string): Promise<unknown> {
    return Promise.resolve(undefined);
  }

  close(): void {
    this.destroyed = true;
    this.emit('destroyed');
  }
}

class FakeView {
  bounds = { x: 0, y: 0, width: 0, height: 0 };
  backgroundColor = '';
  backgroundBlur: number | null = null;
  backgroundBlurHistory: number[] = [];
  borderRadius: number | null = null;
  borderRadiusHistory: number[] = [];
  visible = true;
  children: FakeView[] = [];
  setBoundsCalls = 0;

  getBounds(): { x: number; y: number; width: number; height: number } {
    return { ...this.bounds };
  }

  setBounds(bounds: { x: number; y: number; width: number; height: number }): void {
    this.bounds = { ...bounds };
    this.setBoundsCalls += 1;
  }

  setBackgroundColor(color: string): void {
    this.backgroundColor = color;
  }

  setBackgroundBlur(blurRadius: number): void {
    this.backgroundBlur = blurRadius;
    this.backgroundBlurHistory.push(blurRadius);
  }

  setBorderRadius(radius: number): void {
    this.borderRadius = radius;
    this.borderRadiusHistory.push(radius);
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
  }

  addChildView(view: FakeView): void {
    const idx = this.children.indexOf(view);
    if (idx !== -1) this.children.splice(idx, 1);
    this.children.push(view);
  }

  removeChildView(view: FakeView): void {
    const idx = this.children.indexOf(view);
    if (idx !== -1) this.children.splice(idx, 1);
  }
}

class FakeWebContentsView extends FakeView {
  readonly webContents = new FakeWebContents();
}

const electronMock = {
  View: FakeView,
  WebContentsView: FakeWebContentsView,
  Menu: { buildFromTemplate: () => ({ popup: () => {} }) },
  clipboard: { writeText: () => {} },
};

const moduleInternals = Module as unknown as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown;
};
const originalModuleLoad = moduleInternals._load;
moduleInternals._load = function patchedLoad(
  request: string,
  parent: unknown,
  isMain: boolean,
): unknown {
  if (request === 'electron') {
    return electronMock;
  }
  return originalModuleLoad.call(this, request, parent, isMain);
};

const require = createRequire(import.meta.url);
const paneViewMod = require('../dist/main/pane-view-manager.js') as typeof PaneViewManagerModule;
moduleInternals._load = originalModuleLoad;

const {
  BOTTOM_CLIP_MIN_DIMENSION,
  PANE_VIEW_RADIUS,
  PANE_VIEW_BACKGROUND_COLOR,
  WEB_PAGE_BASE_BACKGROUND_COLOR,
  PaneViewManager,
  canUseBottomClipForBounds,
  computeBottomClipGeometry,
  makeDevToolsPaneUrl,
  paneViewBoundsFor,
  resolveBlankPaneBackgroundColor,
  resolvePaneCornerClipPlan,
  resolvePaneViewBorderRadius,
} = paneViewMod;

// ---------------------------------------------------------------------------
// Snapshot & manager helpers
// ---------------------------------------------------------------------------

function makePane(
  id: string,
  options: {
    url?: string;
    rect?: ContractModule.Rect;
    autoHide?: boolean;
    isActive?: boolean;
    isSleeping?: boolean;
  } = {},
): ContractModule.PaneSnapshot {
  const rect = options.rect ?? { x: 8, y: 44, width: 700, height: 840 };
  const headerHeight = 28;
  const autoHide = options.autoHide === true;
  return {
    id,
    url: options.url ?? `https://example.com/${id}`,
    title: id,
    isLoading: false,
    canGoBack: false,
    canGoForward: false,
    isAudible: false,
    isMuted: false,
    isActive: options.isActive ?? false,
    rect,
    headerRect: { x: rect.x, y: rect.y, width: rect.width, height: headerHeight },
    contentRect: autoHide
      ? { ...rect }
      : {
          x: rect.x,
          y: rect.y + headerHeight,
          width: rect.width,
          height: Math.max(0, rect.height - headerHeight),
        },
    reservesTrafficLights: false,
    ...(options.isSleeping !== undefined ? { isSleeping: options.isSleeping } : {}),
  };
}

function makeFloatingPane(
  id: string,
  options: {
    url?: string;
    rect?: ContractModule.Rect;
    zIndex?: number;
    isActive?: boolean;
    isSleeping?: boolean;
  } = {},
): ContractModule.FloatingPaneSnapshot {
  const rect = options.rect ?? { x: 180, y: 120, width: 520, height: 360 };
  const headerHeight = 28;
  return {
    ...makePane(id, {
      url: options.url,
      rect,
      autoHide: false,
      isActive: options.isActive,
      isSleeping: options.isSleeping,
    }),
    isFloating: true,
    zIndex: options.zIndex ?? 1,
    alwaysOnTop: false,
    headerRect: { x: rect.x, y: rect.y, width: rect.width, height: headerHeight },
    contentRect: {
      x: rect.x,
      y: rect.y + headerHeight,
      width: rect.width,
      height: Math.max(0, rect.height - headerHeight),
    },
  };
}

function makeSnapshot(options: {
  paneHeaderAutoHide: boolean;
  panes?: ContractModule.PaneSnapshot[];
  floatingPanes?: ContractModule.FloatingPaneSnapshot[];
  activePaneId?: string;
  zoomedPaneId?: string | null;
  activeTabId?: string;
}): ContractModule.WorkspaceSnapshot {
  const panes = options.panes ?? [];
  const floatingPanes = options.floatingPanes ?? [];
  const activePaneId =
    options.activePaneId ?? floatingPanes[0]?.id ?? panes[0]?.id ?? 'pane-1';
  return {
    tabBarMode: 'top',
    sidebarWidth: 220,
    windowFocused: true,
    windowSize: { width: 1440, height: 900 },
    workspaceRect: { x: 0, y: 40, width: 1440, height: 860 },
    topBarRect: { x: 0, y: 0, width: 1440, height: 40 },
    sidebarRect: { x: 0, y: 0, width: 0, height: 0 },
    activeTabId: options.activeTabId ?? 'tab-1',
    tabs: [
      {
        id: options.activeTabId ?? 'tab-1',
        title: 'Work',
        paneCount: panes.length + floatingPanes.length,
        isActive: true,
        isAudible: false,
      },
    ],
    panes,
    floatingPanes,
    gutters: [],
    activePaneId,
    paneHeaderAutoHide: options.paneHeaderAutoHide,
    floatingHeader: null,
    dragActive: false,
    commandBarOpen: false,
    zoomedPaneId: options.zoomedPaneId ?? null,
  };
}

function createTestManager() {
  const children: unknown[] = [];
  const contentView = {
    get children() {
      return children;
    },
    addChildView(view: unknown) {
      const idx = children.indexOf(view);
      if (idx !== -1) children.splice(idx, 1);
      children.push(view);
    },
    removeChildView(view: unknown) {
      const idx = children.indexOf(view);
      if (idx !== -1) children.splice(idx, 1);
    },
  };

  const manager = new PaneViewManager({
    contentView: contentView as never,
    userAgent: 'TestAgent/1.0',
    callbacks: {
      onMetadata: () => {},
      onRequestNewTab: () => {},
      onFocus: () => {},
    },
    log: () => {},
  });

  return { manager, children };
}

// ---------------------------------------------------------------------------
// 1. Pure helper matrix: `resolvePaneViewBorderRadius`
// ---------------------------------------------------------------------------

test('resolvePaneViewBorderRadius enforces 0 below any visible titlebar or in fullscreen, and 11 only for full-island auto-hide tiled panes', () => {
  const fullIslandPane = makePane('tiled-auto', { autoHide: true });
  const pinnedTiledPane = makePane('tiled-pinned', { autoHide: false });
  const floatingPane = makeFloatingPane('float-1');

  // Auto-hide tiled pane fills the entire island -> concentric 11pt radius
  assert.equal(
    resolvePaneViewBorderRadius({
      isFloating: false,
      paneHeaderAutoHide: true,
      isHtmlFullScreen: false,
      pane: fullIslandPane,
    }),
    PANE_VIEW_RADIUS,
  );
  assert.equal(PANE_VIEW_RADIUS, 11);

  // Pinned tiled pane has visible titlebar -> 0 (even if geometry hasn't shifted yet)
  assert.equal(
    resolvePaneViewBorderRadius({
      isFloating: false,
      paneHeaderAutoHide: false,
      isHtmlFullScreen: false,
      pane: pinnedTiledPane,
    }),
    0,
  );
  assert.equal(
    resolvePaneViewBorderRadius({
      isFloating: false,
      paneHeaderAutoHide: false,
      isHtmlFullScreen: false,
      pane: fullIslandPane,
    }),
    0,
  );

  // Defensive geometry check: even if paneHeaderAutoHide=true, contentRect below rect.y -> 0
  assert.equal(
    resolvePaneViewBorderRadius({
      isFloating: false,
      paneHeaderAutoHide: true,
      isHtmlFullScreen: false,
      pane: pinnedTiledPane,
    }),
    0,
  );

  // Floating pane ALWAYS has a visible titlebar -> 0 under both autoHide=true and autoHide=false
  assert.equal(
    resolvePaneViewBorderRadius({
      isFloating: true,
      paneHeaderAutoHide: true,
      isHtmlFullScreen: false,
      pane: floatingPane,
    }),
    0,
  );
  assert.equal(
    resolvePaneViewBorderRadius({
      isFloating: true,
      paneHeaderAutoHide: false,
      isHtmlFullScreen: false,
      pane: floatingPane,
    }),
    0,
  );

  // HTML5 fullscreen ALWAYS forces 0 regardless of pane mode
  assert.equal(
    resolvePaneViewBorderRadius({
      isFloating: false,
      paneHeaderAutoHide: true,
      isHtmlFullScreen: true,
      pane: fullIslandPane,
    }),
    0,
  );
  assert.equal(
    resolvePaneViewBorderRadius({
      isFloating: false,
      paneHeaderAutoHide: false,
      isHtmlFullScreen: true,
      pane: pinnedTiledPane,
    }),
    0,
  );
  assert.equal(
    resolvePaneViewBorderRadius({
      isFloating: true,
      paneHeaderAutoHide: true,
      isHtmlFullScreen: true,
      pane: floatingPane,
    }),
    0,
  );

  // Canonical corner clip plan:
  // - Auto-hide tiled -> all-corners (11)
  // - Pinned tiled & floating -> bottom-only (11 bottom, 0 sharp top)
  // - HTML5 fullscreen -> none (0 all four corners)
  assert.deepEqual(
    resolvePaneCornerClipPlan({
      isFloating: false,
      paneHeaderAutoHide: true,
      isHtmlFullScreen: false,
      pane: fullIslandPane,
    }),
    { mode: 'all-corners', radius: PANE_VIEW_RADIUS },
  );
  assert.deepEqual(
    resolvePaneCornerClipPlan({
      isFloating: false,
      paneHeaderAutoHide: false,
      isHtmlFullScreen: false,
      pane: pinnedTiledPane,
    }),
    { mode: 'bottom-only', radius: PANE_VIEW_RADIUS },
  );
  assert.deepEqual(
    resolvePaneCornerClipPlan({
      isFloating: true,
      paneHeaderAutoHide: true,
      isHtmlFullScreen: false,
      pane: floatingPane,
    }),
    { mode: 'bottom-only', radius: PANE_VIEW_RADIUS },
  );
  assert.deepEqual(
    resolvePaneCornerClipPlan({
      isFloating: true,
      paneHeaderAutoHide: false,
      isHtmlFullScreen: false,
      pane: floatingPane,
    }),
    { mode: 'bottom-only', radius: PANE_VIEW_RADIUS },
  );
  assert.deepEqual(
    resolvePaneCornerClipPlan({
      isFloating: false,
      paneHeaderAutoHide: true,
      isHtmlFullScreen: true,
      pane: fullIslandPane,
    }),
    { mode: 'none', radius: 0 },
  );
  assert.deepEqual(
    resolvePaneCornerClipPlan({
      isFloating: true,
      paneHeaderAutoHide: false,
      isHtmlFullScreen: true,
      pane: floatingPane,
    }),
    { mode: 'none', radius: 0 },
  );

  // Bottom-clip geometry math & 32px Chromium RoundedRectCutoutPathBuilder guard
  assert.equal(BOTTOM_CLIP_MIN_DIMENSION, 32);
  const geom = computeBottomClipGeometry({ x: 21, y: 48, width: 358, height: 231 }, 11);
  assert.deepEqual(geom, {
    outerBounds: { x: 21, y: 48, width: 358, height: 231 },
    innerBounds: { x: 0, y: -11, width: 358, height: 242 },
    webViewBounds: { x: 0, y: 11, width: 358, height: 231 },
    radius: 11,
  });
  assert.equal(canUseBottomClipForBounds({ x: 0, y: 0, width: 32, height: 21 }, 11), true);
  assert.equal(canUseBottomClipForBounds({ x: 0, y: 0, width: 31, height: 100 }, 11), false);
  assert.equal(canUseBottomClipForBounds({ x: 0, y: 0, width: 100, height: 20 }, 11), false);
  assert.equal(canUseBottomClipForBounds({ x: 0, y: 0, width: 100, height: 0 }, 11), false);
});

// ---------------------------------------------------------------------------
// 2. Full `PaneViewManager` lifecycle matrix
// ---------------------------------------------------------------------------

test('PaneViewManager applies standard #ffffff web canvas + theme blank backdrop and enforces corner radius across auto-hide, pinned, floating, float->dock->float, HTML5 fullscreen, sleep->wake, zoomed, and DevTools panes', () => {
  const { manager, children } = createTestManager();
  try {
    // A. Auto-hide tiled panes -> 11pt radius + standard white web canvas (real web URLs)
    const tiledA = makePane('pane-a', { autoHide: true, isActive: true });
    const tiledB = makePane('pane-b', {
      autoHide: true,
      rect: { x: 716, y: 44, width: 716, height: 840 },
    });
    const openIds = new Set(['pane-a', 'pane-b']);

    manager.sync(
      makeSnapshot({
        paneHeaderAutoHide: true,
        panes: [tiledA, tiledB],
        activePaneId: 'pane-a',
      }),
      { openPaneIds: openIds },
    );
    assert.equal(manager.getAppliedBorderRadius('pane-a'), PANE_VIEW_RADIUS);
    assert.equal(manager.getAppliedBorderRadius('pane-b'), PANE_VIEW_RADIUS);
    assert.equal(manager.getAppliedCornerClipMode('pane-a'), 'all-corners');
    assert.equal(manager.getAppliedBottomBorderRadius('pane-a'), PANE_VIEW_RADIUS);
    assert.equal(manager.getBottomClipViews('pane-a'), null);
    const viewA = manager.getView('pane-a') as unknown as FakeWebContentsView;
    assert.equal(manager.getHostView('pane-a'), viewA as unknown);
    assert.equal(viewA.borderRadius, PANE_VIEW_RADIUS);
    assert.equal(viewA.backgroundColor, WEB_PAGE_BASE_BACKGROUND_COLOR);
    assert.equal(WEB_PAGE_BASE_BACKGROUND_COLOR, '#ffffff');
    assert.equal(PANE_VIEW_BACKGROUND_COLOR, '#16171a');
    assert.equal(resolveBlankPaneBackgroundColor('dark'), '#16171a');
    assert.equal(resolveBlankPaneBackgroundColor('light'), '#f7f7f9');

    // B. Toggle pinned titlebars (paneHeaderAutoHide = false) -> direct 0 (sharp 90° top) + bottom-only 11px clip
    const pinnedA = makePane('pane-a', { autoHide: false, isActive: true });
    const pinnedB = makePane('pane-b', {
      autoHide: false,
      rect: { x: 716, y: 44, width: 716, height: 840 },
    });
    manager.sync(
      makeSnapshot({
        paneHeaderAutoHide: false,
        panes: [pinnedA, pinnedB],
        activePaneId: 'pane-a',
      }),
      { openPaneIds: openIds },
    );
    assert.equal(manager.getAppliedBorderRadius('pane-a'), 0);
    assert.equal(manager.getAppliedBorderRadius('pane-b'), 0);
    assert.equal(manager.getAppliedCornerClipMode('pane-a'), 'bottom-only');
    assert.equal(manager.getAppliedBottomBorderRadius('pane-a'), PANE_VIEW_RADIUS);
    assert.equal(viewA.borderRadius, 0);
    const clipA = manager.getBottomClipViews('pane-a') as unknown as { outer: FakeView; inner: FakeView } | null;
    assert.ok(clipA, 'Pinned tiled pane must mount bottom-clip outer/inner Views');
    assert.equal(manager.getHostView('pane-a'), clipA.outer as unknown);
    assert.ok(children.includes(clipA.outer), 'contentView must host bottomClipOuter');
    assert.equal(children.includes(viewA), false, 'contentView must not directly host wrapped WebContentsView');
    assert.deepEqual(clipA.outer.children, [clipA.inner]);
    assert.deepEqual(clipA.inner.children, [viewA]);
    const expectedPinnedABounds = paneViewBoundsFor(pinnedA);
    assert.deepEqual(clipA.outer.bounds, expectedPinnedABounds);
    assert.deepEqual(clipA.inner.bounds, {
      x: 0,
      y: -PANE_VIEW_RADIUS,
      width: expectedPinnedABounds.width,
      height: expectedPinnedABounds.height + PANE_VIEW_RADIUS,
    });
    assert.deepEqual(viewA.bounds, {
      x: 0,
      y: PANE_VIEW_RADIUS,
      width: expectedPinnedABounds.width,
      height: expectedPinnedABounds.height,
    });
    assert.equal(clipA.inner.backgroundBlur, 0, 'Inner clip view must allocate ui::Layer with 0 blur');
    assert.deepEqual(
      clipA.inner.borderRadiusHistory,
      [PANE_VIEW_RADIUS],
      'Inner clip view must apply 11px mask radius and NEVER 0 (empty SkPath would hide view)',
    );
    assert.deepEqual(manager.getAppliedBounds('pane-a'), expectedPinnedABounds);

    // C. Restore auto-hide -> 11, then float pane-b -> pane-b MUST immediately drop to 0
    //    direct radius with bottom-only 11px clip while tiled pane-a stays all-corners 11.
    const floatB = makeFloatingPane('pane-b', { isActive: true });
    manager.sync(
      makeSnapshot({
        paneHeaderAutoHide: true,
        panes: [makePane('pane-a', { autoHide: true, isActive: false })],
        floatingPanes: [floatB],
        activePaneId: 'pane-b',
      }),
      { openPaneIds: openIds },
    );
    assert.equal(manager.getAppliedBorderRadius('pane-a'), PANE_VIEW_RADIUS);
    assert.equal(manager.getAppliedCornerClipMode('pane-a'), 'all-corners');
    assert.equal(manager.getBottomClipViews('pane-a'), null);
    // Previous pinned clip wrapper for pane-a must have detached all child views cleanly
    assert.deepEqual(clipA.outer.children, []);
    assert.deepEqual(clipA.inner.children, []);
    assert.deepEqual(clipA.inner.borderRadiusHistory, [PANE_VIEW_RADIUS]);

    assert.equal(manager.getAppliedBorderRadius('pane-b'), 0);
    assert.equal(manager.getAppliedCornerClipMode('pane-b'), 'bottom-only');
    assert.equal(manager.getAppliedBottomBorderRadius('pane-b'), PANE_VIEW_RADIUS);
    const viewB = manager.getView('pane-b') as unknown as FakeWebContentsView;
    assert.equal(viewB.borderRadius, 0);
    const clipB = manager.getBottomClipViews('pane-b') as unknown as { outer: FakeView; inner: FakeView } | null;
    assert.ok(clipB, 'Floating pane must mount bottom-clip outer/inner Views');
    assert.equal(manager.getHostView('pane-b'), clipB.outer as unknown);
    assert.equal(clipB.inner.borderRadius, PANE_VIEW_RADIUS);
    assert.equal(clipB.inner.backgroundBlur, 0);

    // Dragging floating pane (position-only change) updates ONLY outer.setBounds — zero inner mask churn!
    const innerBoundsCallsBeforeDrag = clipB.inner.setBoundsCalls;
    const webViewBoundsCallsBeforeDrag = viewB.setBoundsCalls;
    const movedFloatB = makeFloatingPane('pane-b', {
      isActive: true,
      rect: { x: 240, y: 160, width: floatB.rect.width, height: floatB.rect.height },
    });
    manager.sync(
      makeSnapshot({
        paneHeaderAutoHide: true,
        panes: [makePane('pane-a', { autoHide: true, isActive: false })],
        floatingPanes: [movedFloatB],
        activePaneId: 'pane-b',
      }),
      { openPaneIds: openIds },
    );
    assert.deepEqual(clipB.outer.bounds, paneViewBoundsFor(movedFloatB));
    assert.equal(clipB.inner.setBoundsCalls, innerBoundsCallsBeforeDrag);
    assert.equal(viewB.setBoundsCalls, webViewBoundsCallsBeforeDrag);

    // Resizing floating pane updates outer, inner, and webView cleanly
    const resizedFloatB = makeFloatingPane('pane-b', {
      isActive: true,
      rect: { x: 240, y: 160, width: 600, height: 420 },
    });
    manager.sync(
      makeSnapshot({
        paneHeaderAutoHide: true,
        panes: [makePane('pane-a', { autoHide: true, isActive: false })],
        floatingPanes: [resizedFloatB],
        activePaneId: 'pane-b',
      }),
      { openPaneIds: openIds },
    );
    const resizedBounds = paneViewBoundsFor(resizedFloatB);
    assert.deepEqual(clipB.outer.bounds, resizedBounds);
    assert.deepEqual(clipB.inner.bounds, {
      x: 0,
      y: -PANE_VIEW_RADIUS,
      width: resizedBounds.width,
      height: resizedBounds.height + PANE_VIEW_RADIUS,
    });
    assert.deepEqual(viewB.bounds, {
      x: 0,
      y: PANE_VIEW_RADIUS,
      width: resizedBounds.width,
      height: resizedBounds.height,
    });

    // Tiny pane (< 32px) gracefully falls back to direct mount (0) without setting inner radius to 0
    const tinyFloatB = makeFloatingPane('pane-b', {
      isActive: true,
      rect: { x: 240, y: 160, width: 24, height: 40 },
    });
    manager.sync(
      makeSnapshot({
        paneHeaderAutoHide: true,
        panes: [makePane('pane-a', { autoHide: true, isActive: false })],
        floatingPanes: [tinyFloatB],
        activePaneId: 'pane-b',
      }),
      { openPaneIds: openIds },
    );
    assert.equal(manager.getAppliedCornerClipMode('pane-b'), 'none');
    assert.equal(manager.getBottomClipViews('pane-b'), null);
    assert.equal(manager.getHostView('pane-b'), viewB as unknown);
    assert.deepEqual(clipB.inner.borderRadiusHistory, [PANE_VIEW_RADIUS]);

    // Brand-new floating pane created while autoHide=true MUST start at 0 without ever getting 11
    openIds.add('pane-float-fresh');
    manager.sync(
      makeSnapshot({
        paneHeaderAutoHide: true,
        panes: [makePane('pane-a', { autoHide: true })],
        floatingPanes: [
          makeFloatingPane('pane-b', { zIndex: 1 }),
          makeFloatingPane('pane-float-fresh', { zIndex: 2, isActive: true }),
        ],
        activePaneId: 'pane-float-fresh',
      }),
      { openPaneIds: openIds },
    );
    assert.equal(manager.getAppliedBorderRadius('pane-float-fresh'), 0);
    const freshFloatView = manager.getView('pane-float-fresh') as unknown as FakeWebContentsView;
    assert.deepEqual(
      freshFloatView.borderRadiusHistory,
      [0],
      'Fresh floating pane must never receive non-zero borderRadius on creation',
    );
    openIds.delete('pane-float-fresh');

    // D. Float -> Dock -> Float transitions (with autoHide=true and autoHide=false)
    // Dock pane-b into auto-hide tiled grid -> restores 11
    manager.sync(
      makeSnapshot({
        paneHeaderAutoHide: true,
        panes: [
          makePane('pane-a', { autoHide: true }),
          makePane('pane-b', { autoHide: true, isActive: true }),
        ],
        floatingPanes: [],
        activePaneId: 'pane-b',
      }),
      { openPaneIds: openIds },
    );
    assert.equal(manager.getAppliedBorderRadius('pane-b'), PANE_VIEW_RADIUS);

    // Float pane-b again -> back to 0
    manager.sync(
      makeSnapshot({
        paneHeaderAutoHide: true,
        panes: [makePane('pane-a', { autoHide: true })],
        floatingPanes: [makeFloatingPane('pane-b', { isActive: true })],
        activePaneId: 'pane-b',
      }),
      { openPaneIds: openIds },
    );
    assert.equal(manager.getAppliedBorderRadius('pane-b'), 0);

    // Dock pane-b when paneHeaderAutoHide=false -> stays 0
    manager.sync(
      makeSnapshot({
        paneHeaderAutoHide: false,
        panes: [
          makePane('pane-a', { autoHide: false }),
          makePane('pane-b', { autoHide: false, isActive: true }),
        ],
        floatingPanes: [],
        activePaneId: 'pane-b',
      }),
      { openPaneIds: openIds },
    );
    assert.equal(manager.getAppliedBorderRadius('pane-b'), 0);

    // E. HTML5 fullscreen enter & exit:
    // E1. Pinned tiled pane: 0 during fullscreen, MUST restore to 0 (NOT 11) on exit
    const pinnedSnap = makeSnapshot({
      paneHeaderAutoHide: false,
      panes: [
        makePane('pane-a', { autoHide: false, isActive: true }),
        makePane('pane-b', { autoHide: false }),
      ],
      activePaneId: 'pane-a',
    });
    manager.sync(pinnedSnap, {
      openPaneIds: openIds,
      htmlFullScreenPaneId: 'pane-a',
      windowContentSize: { width: 1440, height: 900 },
    });
    assert.equal(manager.getAppliedBorderRadius('pane-a'), 0);
    assert.equal(manager.getAppliedBorderRadius('pane-b'), 0);
    manager.sync(pinnedSnap, {
      openPaneIds: openIds,
      htmlFullScreenPaneId: null,
      windowContentSize: { width: 1440, height: 900 },
    });
    assert.equal(
      manager.getAppliedBorderRadius('pane-a'),
      0,
      'Exiting HTML5 fullscreen on a pinned tiled pane must restore radius 0, never 11',
    );
    assert.equal(
      manager.getAppliedCornerClipMode('pane-a'),
      'bottom-only',
      'Exiting HTML5 fullscreen on a pinned tiled pane must restore bottom-only 11px clip',
    );
    assert.equal(manager.getAppliedBottomBorderRadius('pane-a'), PANE_VIEW_RADIUS);
    assert.equal(manager.getAppliedBorderRadius('pane-b'), 0);

    // E2. Floating pane (while paneHeaderAutoHide=true): 0 during fullscreen, MUST restore to 0 on exit
    const floatFsSnap = makeSnapshot({
      paneHeaderAutoHide: true,
      panes: [makePane('pane-a', { autoHide: true })],
      floatingPanes: [makeFloatingPane('pane-b', { isActive: true })],
      activePaneId: 'pane-b',
    });
    manager.sync(floatFsSnap, {
      openPaneIds: openIds,
      htmlFullScreenPaneId: 'pane-b',
      windowContentSize: { width: 1440, height: 900 },
    });
    assert.equal(manager.getAppliedBorderRadius('pane-b'), 0);
    assert.equal(manager.getAppliedCornerClipMode('pane-b'), 'none');
    assert.equal(manager.getAppliedBottomBorderRadius('pane-b'), 0);
    assert.equal(manager.getBottomClipViews('pane-b'), null);
    manager.sync(floatFsSnap, {
      openPaneIds: openIds,
      htmlFullScreenPaneId: null,
      windowContentSize: { width: 1440, height: 900 },
    });
    assert.equal(
      manager.getAppliedBorderRadius('pane-b'),
      0,
      'Exiting HTML5 fullscreen on a floating pane must restore radius 0, never 11',
    );
    assert.equal(
      manager.getAppliedCornerClipMode('pane-b'),
      'bottom-only',
      'Exiting HTML5 fullscreen on a floating pane must restore bottom-only 11px clip',
    );
    assert.equal(manager.getAppliedBottomBorderRadius('pane-b'), PANE_VIEW_RADIUS);
    assert.equal(manager.getAppliedBorderRadius('pane-a'), PANE_VIEW_RADIUS);

    // E3. Auto-hide tiled pane: 0 during fullscreen, restores to 11 on exit
    manager.sync(floatFsSnap, {
      openPaneIds: openIds,
      htmlFullScreenPaneId: 'pane-a',
      windowContentSize: { width: 1440, height: 900 },
    });
    assert.equal(manager.getAppliedBorderRadius('pane-a'), 0);
    manager.sync(floatFsSnap, {
      openPaneIds: openIds,
      htmlFullScreenPaneId: null,
      windowContentSize: { width: 1440, height: 900 },
    });
    assert.equal(manager.getAppliedBorderRadius('pane-a'), PANE_VIEW_RADIUS);
    assert.equal(manager.getAppliedBorderRadius('pane-b'), 0);

    // F. Memory Saver Sleep -> Wake:
    // F1. Sleep & wake a floating pane (while autoHide=true) -> recreated view starts and mounts with 0
    assert.equal(manager.discardPaneView('pane-b'), true);
    assert.equal(manager.isSleeping('pane-b'), true);
    assert.equal(manager.wakePaneView('pane-b'), true);
    assert.equal(manager.getAppliedBorderRadius('pane-b'), 0);
    assert.equal(manager.getAppliedCornerClipMode('pane-b'), 'bottom-only');
    assert.equal(manager.getAppliedBottomBorderRadius('pane-b'), PANE_VIEW_RADIUS);
    const wokenFloatView = manager.getView('pane-b') as unknown as FakeWebContentsView;
    assert.deepEqual(
      wokenFloatView.borderRadiusHistory,
      [0],
      'Waking a sleeping floating pane must never apply non-zero borderRadius',
    );

    // F2. Sleep & wake a pinned tiled pane -> wakes with 0
    manager.sync(pinnedSnap, { openPaneIds: openIds });
    assert.equal(manager.discardPaneView('pane-a'), true);
    assert.equal(manager.wakePaneView('pane-a'), true);
    assert.equal(manager.getAppliedBorderRadius('pane-a'), 0);
    assert.equal(manager.getAppliedCornerClipMode('pane-a'), 'bottom-only');
    assert.equal(manager.getAppliedBottomBorderRadius('pane-a'), PANE_VIEW_RADIUS);
    const wokenPinnedView = manager.getView('pane-a') as unknown as FakeWebContentsView;
    assert.deepEqual(
      wokenPinnedView.borderRadiusHistory,
      [0],
      'Waking a sleeping pinned tiled pane must never apply non-zero borderRadius',
    );

    // F3. Sleep & wake an auto-hide tiled pane -> wakes with 11
    const autoHideSnap = makeSnapshot({
      paneHeaderAutoHide: true,
      panes: [
        makePane('pane-a', { autoHide: true, isActive: true }),
        makePane('pane-b', { autoHide: true }),
      ],
      activePaneId: 'pane-a',
    });
    manager.sync(autoHideSnap, { openPaneIds: openIds });
    assert.equal(manager.discardPaneView('pane-b'), true);
    assert.equal(manager.wakePaneView('pane-b'), true);
    assert.equal(manager.getAppliedBorderRadius('pane-b'), PANE_VIEW_RADIUS);

    // G. Zoomed tiled pane: respects autoHide=true (11) vs autoHide=false (0)
    manager.sync(
      makeSnapshot({
        paneHeaderAutoHide: true,
        panes: [makePane('pane-a', { autoHide: true, isActive: true })],
        activePaneId: 'pane-a',
        zoomedPaneId: 'pane-a',
      }),
      { openPaneIds: openIds },
    );
    assert.equal(manager.getAppliedBorderRadius('pane-a'), PANE_VIEW_RADIUS);

    manager.sync(
      makeSnapshot({
        paneHeaderAutoHide: false,
        panes: [makePane('pane-a', { autoHide: false, isActive: true })],
        activePaneId: 'pane-a',
        zoomedPaneId: 'pane-a',
      }),
      { openPaneIds: openIds },
    );
    assert.equal(manager.getAppliedBorderRadius('pane-a'), 0);
    assert.equal(manager.getAppliedCornerClipMode('pane-a'), 'bottom-only');
    assert.equal(manager.getAppliedBottomBorderRadius('pane-a'), PANE_VIEW_RADIUS);

    // H. DevTools companion pane: follows exact same canonical rule
    openIds.add('pane-devtools');
    manager.sync(
      makeSnapshot({
        paneHeaderAutoHide: true,
        panes: [
          makePane('pane-a', { autoHide: true }),
          makePane('pane-devtools', {
            url: makeDevToolsPaneUrl('pane-a'),
            autoHide: true,
            isActive: true,
          }),
        ],
        activePaneId: 'pane-devtools',
      }),
      { openPaneIds: openIds },
    );
    assert.equal(manager.getAppliedBorderRadius('pane-devtools'), PANE_VIEW_RADIUS);
    const dtView = manager.getView('pane-devtools') as unknown as FakeWebContentsView;
    assert.equal(dtView.backgroundColor, '#1e1f22');

    // Pinned DevTools companion -> 0
    manager.sync(
      makeSnapshot({
        paneHeaderAutoHide: false,
        panes: [
          makePane('pane-a', { autoHide: false }),
          makePane('pane-devtools', {
            url: makeDevToolsPaneUrl('pane-a'),
            autoHide: false,
            isActive: true,
          }),
        ],
        activePaneId: 'pane-devtools',
      }),
      { openPaneIds: openIds },
    );
    assert.equal(manager.getAppliedBorderRadius('pane-devtools'), 0);

    // Floating DevTools companion (even with autoHide=true) -> 0
    manager.sync(
      makeSnapshot({
        paneHeaderAutoHide: true,
        panes: [makePane('pane-a', { autoHide: true })],
        floatingPanes: [
          makeFloatingPane('pane-devtools', {
            url: makeDevToolsPaneUrl('pane-a'),
            isActive: true,
          }),
        ],
        activePaneId: 'pane-devtools',
      }),
      { openPaneIds: openIds },
    );
    assert.equal(manager.getAppliedBorderRadius('pane-devtools'), 0);

    // I. Background tab switch preserves 0 radius on inactive floating panes
    openIds.add('pane-tab2');
    manager.sync(
      makeSnapshot({
        paneHeaderAutoHide: true,
        activeTabId: 'tab-2',
        panes: [makePane('pane-tab2', { autoHide: true, isActive: true })],
        activePaneId: 'pane-tab2',
      }),
      { openPaneIds: openIds },
    );
    assert.equal(
      manager.getAppliedBorderRadius('pane-devtools'),
      0,
      'Switching tabs away from a floating pane must not reset its borderRadius to 11',
    );
    assert.equal(
      manager.getBottomClipViews('pane-devtools'),
      null,
      'Background tab switch must tear down bottom-clip wrappers to prevent idle layers',
    );
  } finally {
    manager.disposeAll();
    assert.deepEqual(children, [], 'disposeAll() must leave zero mounted views in contentView');
  }
});

// ---------------------------------------------------------------------------
// 3. Static shift-left guardrails (zero ad-hoc setBorderRadius calls & no white backdrop)
// ---------------------------------------------------------------------------

function stripCommentsAndStringsPreserveLines(source: string): string {
  const out: string[] = [];
  let i = 0;
  const len = source.length;
  const pushSpace = (ch: string) => out.push(ch === '\n' ? '\n' : ' ');

  while (i < len) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      while (i < len && source[i] !== '\n') {
        pushSpace(source[i]!);
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      pushSpace(ch);
      pushSpace(next);
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        pushSpace(source[i]!);
        i += 1;
      }
      if (i < len) {
        pushSpace(source[i]!);
        pushSpace(source[i + 1] ?? '');
        i += 2;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      pushSpace(ch);
      i += 1;
      while (i < len) {
        const c = source[i]!;
        if (c === '\\') {
          pushSpace(c);
          i += 1;
          if (i < len) {
            pushSpace(source[i]!);
            i += 1;
          }
          continue;
        }
        pushSpace(c);
        i += 1;
        if (c === quote) break;
      }
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join('');
}

function collectTsFiles(dir: string, prefix = ''): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsFiles(full, rel));
    } else if (entry.isFile() && /\.(ts|tsx|mts)$/.test(entry.name)) {
      results.push(rel);
    }
  }
  return results.sort();
}

function findLineNumber(content: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (content.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

test('static guardrail: zero ad-hoc setBorderRadius( calls outside applyWebContentsViewBorderRadius in pane-view-manager.ts', () => {
  const desktopSrcDir = path.join(DESKTOP_DIR, 'src');
  const files = collectTsFiles(desktopSrcDir);
  assert.ok(files.length > 0);

  const violations: string[] = [];
  const callRegex = /\.\s*setBorderRadius\s*(?:\?\.\s*)?\(/g;

  for (const relPath of files) {
    const fullPath = path.join(desktopSrcDir, relPath);
    const code = stripCommentsAndStringsPreserveLines(fs.readFileSync(fullPath, 'utf8'));
    callRegex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = callRegex.exec(code)) !== null) {
      const line = findLineNumber(code, match.index);
      const isCanonicalFile = relPath === 'main/pane-view-manager.ts';
      // Extract the enclosing function body region around the match in pane-view-manager.ts
      const before = code.slice(Math.max(0, match.index - 400), match.index);
      const isInsideUnifiedHelper =
        isCanonicalFile && /export\s+function\s+applyWebContentsViewBorderRadius\b/.test(before);
      if (!isInsideUnifiedHelper) {
        violations.push(`apps/desktop/src/${relPath}:${line} calls setBorderRadius( directly`);
      }
    }
  }

  assert.equal(
    violations.length,
    0,
    [
      'All WebContentsView.setBorderRadius() calls MUST go through the single unified helper',
      '`applyWebContentsViewBorderRadius` (and pane views must resolve radius via `resolvePaneViewBorderRadius`)',
      'in apps/desktop/src/main/pane-view-manager.ts:',
      ...violations.map((v) => `  - ${v}`),
    ].join('\n'),
  );
});

test('static guardrail: pane-view-manager.ts never hardcodes applyBorderRadius(..., this.borderRadiusRadius | PANE_VIEW_RADIUS | 11 | 12)', () => {
  const pvmPath = path.join(DESKTOP_DIR, 'src', 'main', 'pane-view-manager.ts');
  const code = stripCommentsAndStringsPreserveLines(fs.readFileSync(pvmPath, 'utf8'));
  const forbiddenDirectRadius =
    /\bapplyBorderRadius\s*\(\s*[^,]+,\s*(?:this\.borderRadiusRadius|PANE_VIEW_RADIUS|11|12)\s*\)/g;
  const matches: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = forbiddenDirectRadius.exec(code)) !== null) {
    matches.push(findLineNumber(code, m.index));
  }
  assert.equal(
    matches.length,
    0,
    `pane-view-manager.ts must compute every pane border radius via resolvePaneViewBorderRadius(), not hardcode it (lines: ${matches.join(', ')})`,
  );
});

test('static guardrail: PaneIsland and FloatingPaneIsland never override dark island backdrop with sampled pageBackground', () => {
  for (const rel of ['FloatingPaneIsland.tsx', 'PaneIsland.tsx']) {
    const filePath = path.join(REPO_ROOT, 'packages', 'ui', 'src', 'shell', rel);
    const code = stripCommentsAndStringsPreserveLines(fs.readFileSync(filePath, 'utf8'));
    assert.equal(
      code.includes('pageBackground'),
      false,
      `${rel} must keep the dark island backdrop (#16171a) behind pane WebContentsViews instead of painting sampled pageBackground (which caused white corner wedges on dark pages)`,
    );
  }
});

test('PaneViewManager does not loop loadURL on multi-hop redirects or SPA navigations under synchronous refresh/sync and suppresses (-3) aborts', async () => {
  const logs: string[] = [];
  const metaPatches: Array<{ paneId: string; patch: Record<string, unknown> }> = [];
  let reentrantSyncCount = 0;
  const contentView = {
    children: [] as unknown[],
    addChildView(v: unknown) {
      this.children.push(v);
    },
    removeChildView(v: unknown) {
      this.children = this.children.filter((c) => c !== v);
    },
  };

  const urlA = 'https://www.netflix.com/';
  const urlB = 'https://www.netflix.com/jp-en/';
  const urlC =
    'https://www.netflix.com/jp-en/login?nextpage=https%3A%2F%2Fwww.netflix.com%2Fbrowse&serverState=BgiTestToken123';
  const urlWatch = 'https://www.netflix.com/watch/81234567';

  let activeUrl = urlA;
  let managerRef: PaneViewManager | null = null;
  const syncFromMainWindow = (): void => {
    if (!managerRef) return;
    reentrantSyncCount += 1;
    managerRef.sync(
      makeSnapshot({
        panes: [makePane('pane-nf', { url: activeUrl, autoHide: true })],
        activePaneId: 'pane-nf',
      }),
      { openPaneIds: new Set(['pane-nf']) },
    );
  };

  const manager = new PaneViewManager({
    contentView: contentView as never,
    userAgent: 'TestChrome/156',
    log: (m) => logs.push(m),
    callbacks: {
      onMetadata: (paneId, patch) => {
        metaPatches.push({ paneId, patch: patch as Record<string, unknown> });
        if (patch.url) {
          activeUrl = patch.url;
        }
        // Simulate MainWindow synchronously running refresh() -> paneViews.sync().
        syncFromMainWindow();
      },
      onLoadProgress: () => {
        // Real MainWindow calls this.refresh(false) -> paneViews.sync() synchronously!
        syncFromMainWindow();
      },
      onSecurityStateChange: () => {
        // Real MainWindow calls this.refresh(false) -> paneViews.sync() synchronously!
        syncFromMainWindow();
      },
      onRequestNewTab: () => {},
      onFocus: () => {},
    },
  });
  managerRef = manager;

  try {
    manager.sync(
      makeSnapshot({
        panes: [makePane('pane-nf', { url: urlA, autoHide: true })],
        activePaneId: 'pane-nf',
      }),
      { openPaneIds: new Set(['pane-nf']) },
    );
    const view = manager.getView('pane-nf') as unknown as FakeWebContentsView;
    assert.deepEqual(view.webContents.loadCalls, [urlA]);

    // Multi-hop HTTP 302 redirect (A -> B -> C) with synchronous refresh/sync on every hop.
    reentrantSyncCount = 0;
    view.webContents.loading = true;
    view.webContents.emit('did-start-navigation', {}, urlA, false, true);
    view.webContents.emit('did-redirect-navigation', {}, urlB, false, true);
    // Explicit extra sync with controller still holding urlA (before commit).
    syncFromMainWindow();
    view.webContents.emit('did-redirect-navigation', {}, urlC, false, true);
    syncFromMainWindow();

    assert.ok(
      reentrantSyncCount >= 4,
      `Expected synchronous re-entrant sync() calls during redirect hops (got ${reentrantSyncCount})`,
    );
    assert.deepEqual(
      view.webContents.loadCalls,
      [urlA],
      'In-flight redirects must NEVER abort and re-trigger loadURL with the pre-redirect snapshot URL',
    );

    // Commit final redirect target C (did-navigate fires resilience callbacks BEFORE onMetadata).
    view.webContents.lastUrl = urlC;
    view.webContents.lastTitle = 'Netflix';
    view.webContents.emit('did-navigate', {}, urlC);
    view.webContents.loading = false;
    view.webContents.emit('did-finish-load');
    // Subsequent sync with unchanged title and committed urlC must be a no-op.
    syncFromMainWindow();

    assert.equal(activeUrl, urlC);
    assert.deepEqual(
      view.webContents.loadCalls,
      [urlA],
      'Commit and finish of multi-hop redirect must call loadURL strictly once',
    );

    // SPA in-page navigation (e.g. clicking an episode /browse -> /watch/...) must also never loop
    // even when onSecurityStateChange synchronously triggers sync() before onMetadata({ url }).
    view.webContents.lastUrl = urlWatch;
    view.webContents.emit('did-navigate-in-page', {}, urlWatch, true);
    syncFromMainWindow();
    assert.equal(activeUrl, urlWatch);
    assert.deepEqual(
      view.webContents.loadCalls,
      [urlA],
      'In-page SPA navigation must NEVER re-trigger loadURL with the previous snapshot URL',
    );

    // Legitimate controller-initiated navigation back to urlA MUST still call loadURL(urlA).
    activeUrl = urlA;
    syncFromMainWindow();
    assert.deepEqual(view.webContents.loadCalls, [urlA, urlA]);

    // Simulate Electron 45 `(-3)` ERR_ABORTED rejection (no "ERR_ABORTED" substring in message).
    view.webContents.nextLoadError = Object.assign(new Error(` (-3) loading '${urlC}'`), { errno: -3 });
    activeUrl = urlWatch;
    syncFromMainWindow();
    await new Promise((r) => setImmediate(r));
    assert.equal(logs.some((m) => m.includes('failed to load')), false);

    // A stale did-finish-load from the previous page while a newer navigation is in-flight
    // must NOT clobber lastSnapshotUrl backwards or re-trigger loadURL on the next sync().
    const callsBeforeStaleFinish = view.webContents.loadCalls.length;
    view.webContents.lastUrl = urlC;
    view.webContents.lastTitle = 'Stale Login Title';
    view.webContents.loading = true;
    view.webContents.emit('did-finish-load');
    syncFromMainWindow();
    assert.equal(activeUrl, urlWatch);
    assert.equal(view.webContents.loadCalls.length, callsBeforeStaleFinish);

    // A -> B -> A?done=1 redirect loop-edge + rapid SPA replaceState/title storm while loading
    const abaA = 'https://www.netflix.com/browse';
    const abaB = 'https://www.netflix.com/login?nextpage=https%3A%2F%2Fwww.netflix.com%2Fbrowse';
    const abaADone = 'https://www.netflix.com/browse?done=1';
    const callsBeforeAba = view.webContents.loadCalls.length;
    activeUrl = abaA;
    syncFromMainWindow();
    assert.equal(view.webContents.loadCalls.length, callsBeforeAba + 1);
    view.webContents.loading = true;
    view.webContents.emit('did-start-navigation', {}, abaA, false, true);
    view.webContents.emit('did-redirect-navigation', {}, abaB, false, true);
    syncFromMainWindow();
    view.webContents.emit('did-redirect-navigation', {}, abaADone, false, true);
    syncFromMainWindow();
    view.webContents.lastUrl = abaADone;
    view.webContents.emit('did-navigate', {}, abaADone);
    // Rapid SPA replaceState + title updates while subresources are still loading
    const spa1 = `${abaADone}&serverState=S1`;
    const spa2 = `${abaADone}&serverState=S2`;
    view.webContents.lastUrl = spa1;
    view.webContents.emit('did-navigate-in-page', {}, spa1, true);
    view.webContents.emit('page-title-updated', {}, 'Netflix — Loading');
    view.webContents.lastUrl = spa2;
    view.webContents.emit('did-navigate-in-page', {}, spa2, true);
    view.webContents.lastTitle = 'Netflix';
    view.webContents.loading = false;
    view.webContents.emit('did-finish-load');
    syncFromMainWindow();
    assert.equal(activeUrl, spa2);
    assert.equal(
      view.webContents.loadCalls.length,
      callsBeforeAba + 1,
      'A->B->A?done=1 redirect + mid-load SPA replaceState storm must call loadURL strictly once',
    );

    // YouTube SPA video-to-video click -> reload + GitHub regular page link click must never ping-pong
    // or revert reload to the previous video/page.
    const ytHome = 'https://www.youtube.com/';
    const ytVideo1 = 'https://www.youtube.com/watch?v=video-one';
    const ytVideo2 = 'https://www.youtube.com/watch?v=video-two';
    const callsBeforeYt = view.webContents.loadCalls.length;
    activeUrl = ytHome;
    syncFromMainWindow();
    assert.equal(view.webContents.loadCalls.length, callsBeforeYt + 1);
    view.webContents.lastUrl = ytHome;
    view.webContents.emit('did-navigate', {}, ytHome);
    view.webContents.emit('did-finish-load');
    // Click thumbnail 1 (SPA pushState -> did-navigate-in-page)
    view.webContents.lastUrl = ytVideo1;
    view.webContents.emit('did-navigate-in-page', {}, ytVideo1, true);
    view.webContents.emit('page-title-updated', {}, 'Video One - YouTube');
    syncFromMainWindow();
    assert.equal(activeUrl, ytVideo1);
    // Click thumbnail 2 (SPA pushState -> did-navigate-in-page)
    view.webContents.lastUrl = ytVideo2;
    view.webContents.emit('did-navigate-in-page', {}, ytVideo2, true);
    view.webContents.emit('page-title-updated', {}, 'Video Two - YouTube');
    syncFromMainWindow();
    assert.equal(activeUrl, ytVideo2);
    assert.equal(
      view.webContents.loadCalls.length,
      callsBeforeYt + 1,
      'YouTube SPA thumbnail clicks must never trigger extra loadURL calls or bounce back to previous video',
    );
    // GitHub regular link click (repo -> home full navigation) must never bounce back to previous repo URL
    const ghRepo = 'https://github.com/electron/electron';
    const ghHome = 'https://github.com/';
    activeUrl = ghRepo;
    syncFromMainWindow();
    const callsAfterGhRepo = view.webContents.loadCalls.length;
    view.webContents.lastUrl = ghRepo;
    view.webContents.emit('did-navigate', {}, ghRepo);
    view.webContents.emit('did-start-navigation', {}, ghHome, false, true);
    view.webContents.lastUrl = ghHome;
    view.webContents.emit('did-navigate', {}, ghHome);
    view.webContents.emit('did-finish-load');
    syncFromMainWindow();
    assert.equal(activeUrl, ghHome);
    assert.equal(view.webContents.loadCalls.length, callsAfterGhRepo);
  } finally {
    manager.disposeAll();
  }
});
