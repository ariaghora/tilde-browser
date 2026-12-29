import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import Module, { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import type * as TopPopoverModule from '../src/main/top-popover-window';
import type * as PassiveHudModule from '../src/main/passive-hud-window';
import type * as OverlayWindowModule from '../src/main/overlay-window';
import type * as SwipeIndicatorModule from '../src/main/swipe-indicator-window';
import type * as PaneViewManagerModule from '../src/main/pane-view-manager';
import type * as ContractModule from '../src/shared/contract';
import type * as CommandBarModule from '../src/main/command-bar-window';
import type * as TranslationServiceModule from '../src/main/translation-service';
import type * as TilingControllerModule from '../src/main/tiling-core-controller';

// ---------------------------------------------------------------------------
// Minimal Electron stub so real main-process controllers (`TopPopoverController`,
// `PassiveHudController`, `PaneViewManager`) can be tested directly in Node.
// ---------------------------------------------------------------------------

class FakeWebContents extends EventEmitter {
  destroyed = false;
  focused = false;
  focusCalls = 0;
  lastUrl = '';
  sentMessages: Array<{ channel: string; args: unknown[] }> = [];
  executedScripts: string[] = [];
  windowOpenHandler: ((details: unknown) => unknown) | null = null;
  session = {};

  isDestroyed(): boolean {
    return this.destroyed;
  }

  isFocused(): boolean {
    return this.focused;
  }

  focus(): void {
    this.focusCalls += 1;
    this.focused = true;
    this.emit('focus');
  }

  blur(): void {
    this.focused = false;
    this.emit('blur');
  }

  getURL(): string {
    return this.lastUrl;
  }

  getTitle(): string {
    return '';
  }

  isLoading(): boolean {
    return false;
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

  reload(): void {
    this.emit('did-start-navigation', {}, this.lastUrl, false, true);
  }

  setWindowOpenHandler(handler: (details: unknown) => unknown): void {
    this.windowOpenHandler = handler;
  }

  loadURL(url: string): Promise<void> {
    this.lastUrl = url;
    return Promise.resolve();
  }

  loadFile(filePath: string, opts?: { hash?: string }): Promise<void> {
    this.lastUrl = `file://${filePath}${opts?.hash ? `#${opts.hash}` : ''}`;
    return Promise.resolve();
  }

  send(channel: string, ...args: unknown[]): void {
    this.sentMessages.push({ channel, args });
  }

  executeJavaScript(code: string): Promise<unknown> {
    this.executedScripts.push(code);
    return Promise.resolve(undefined);
  }

  close(): void {
    this.destroyed = true;
    this.emit('destroyed');
  }
}

class FakeWebContentsView {
  readonly webContents = new FakeWebContents();
  bounds: { x: number; y: number; width: number; height: number } = {
    x: 0,
    y: 0,
    width: 0,
    height: 0,
  };
  backgroundColor = '';
  borderRadius = 0;
  visible = true;

  setBounds(bounds: { x: number; y: number; width: number; height: number }): void {
    this.bounds = { ...bounds };
  }

  setBackgroundColor(color: string): void {
    this.backgroundColor = color;
  }

  setBorderRadius(radius: number): void {
    this.borderRadius = radius;
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
  }
}

class FakeBrowserWindow extends EventEmitter {
  readonly options: Record<string, unknown>;
  readonly webContents = new FakeWebContents();
  destroyed = false;
  visible = false;
  bounds = { x: 0, y: 0, width: 0, height: 0 };
  ignoreMouseEventsCalls: Array<{ ignore: boolean; options?: { forward?: boolean } }> = [];
  showInactiveCalls = 0;
  showCalls = 0;
  hideCalls = 0;
  moveTopCalls = 0;
  visibleOnAllWorkspacesCalls: Array<{ visible: boolean; options?: unknown }> = [];
  alwaysOnTopCalls: Array<{ flag: boolean; level?: string }> = [];

  constructor(options: Record<string, unknown> = {}) {
    super();
    this.options = options;
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  isVisible(): boolean {
    return this.visible;
  }

  show(): void {
    this.showCalls += 1;
    this.visible = true;
  }

  showInactive(): void {
    this.showInactiveCalls += 1;
    this.visible = true;
  }

  hide(): void {
    this.hideCalls += 1;
    this.visible = false;
  }

  moveTop(): void {
    this.moveTopCalls += 1;
  }

  destroy(): void {
    this.destroyed = true;
    this.visible = false;
    this.emit('closed');
  }

  setBounds(bounds: { x: number; y: number; width: number; height: number }): void {
    this.bounds = { ...bounds };
  }

  setIgnoreMouseEvents(ignore: boolean, options?: { forward?: boolean }): void {
    this.ignoreMouseEventsCalls.push({ ignore, options });
  }

  setVisibleOnAllWorkspaces(visible: boolean, options?: unknown): void {
    this.visibleOnAllWorkspacesCalls.push({ visible, options });
  }

  setAlwaysOnTop(flag: boolean, level?: string): void {
    this.alwaysOnTopCalls.push({ flag, level });
  }

  loadURL(url: string): Promise<void> {
    return this.webContents.loadURL(url);
  }
}

const electronMock = {
  WebContentsView: FakeWebContentsView,
  BrowserWindow: FakeBrowserWindow,
  Menu: {
    buildFromTemplate: () => ({ popup: () => {} }),
  },
  clipboard: {
    writeText: () => {},
  },
  app: {
    isPackaged: false,
    getPath: () => '/tmp',
    getAppPath: () => process.cwd(),
  },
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
const topPopoverMod = require('../dist/main/top-popover-window.js') as typeof TopPopoverModule;
const passiveHudMod = require('../dist/main/passive-hud-window.js') as typeof PassiveHudModule;
const overlayWindowMod = require('../dist/main/overlay-window.js') as typeof OverlayWindowModule;
const swipeIndicatorMod = require('../dist/main/swipe-indicator-window.js') as typeof SwipeIndicatorModule;
const paneViewMod = require('../dist/main/pane-view-manager.js') as typeof PaneViewManagerModule;
const contractMod = require('../dist/shared/contract.js') as typeof ContractModule;
const controllerMod = require('../dist/main/tiling-core-controller.js') as typeof TilingControllerModule;
const commandBarMod = require('../dist/main/command-bar-window.js') as typeof CommandBarModule;
const translationServiceMod = require('../dist/main/translation-service.js') as typeof TranslationServiceModule;

moduleInternals._load = originalModuleLoad;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeBaseSnapshot(
  overrides: Partial<ContractModule.WorkspaceSnapshot> = {},
): ContractModule.WorkspaceSnapshot {
  const paneRect = { x: 8, y: 48, width: 700, height: 840 };
  const pane: ContractModule.PaneSnapshot = {
    id: 'pane-1',
    url: 'https://example.com',
    title: 'Example',
    isLoading: false,
    canGoBack: false,
    canGoForward: false,
    isAudible: false,
    isMuted: false,
    isActive: true,
    rect: paneRect,
    headerRect: { x: 8, y: 48, width: 700, height: 32 },
    contentRect: { x: 8, y: 80, width: 700, height: 808 },
    reservesTrafficLights: false,
  };
  return {
    tabBarMode: 'top',
    sidebarWidth: 220,
    windowFocused: true,
    windowSize: { width: 1440, height: 900 },
    workspaceRect: { x: 0, y: 40, width: 1440, height: 860 },
    topBarRect: { x: 0, y: 0, width: 1440, height: 40 },
    sidebarRect: { x: 0, y: 0, width: 0, height: 0 },
    activeTabId: 'tab-1',
    tabs: [
      {
        id: 'tab-1',
        title: 'Example',
        paneCount: 1,
        isActive: true,
        isAudible: false,
      },
    ],
    panes: [pane],
    floatingPanes: [],
    gutters: [],
    activePaneId: 'pane-1',
    topPopover: { kind: 'none' },
    hoveredLinkUrl: null,
    pendingPermission: null,
    pendingHttpAuth: null,
    toasts: [],
    ...overrides,
  };
}

function makeFakeHostWindow(bounds = { x: 100, y: 80, width: 1440, height: 900 }) {
  const children: FakeWebContentsView[] = [];
  let destroyed = false;
  let fullScreen = false;
  let focused = true;
  let currentBounds = { ...bounds };
  return {
    children,
    contentView: {
      children,
      addChildView(view: FakeWebContentsView) {
        const idx = children.indexOf(view);
        if (idx !== -1) children.splice(idx, 1);
        children.push(view);
      },
      removeChildView(view: FakeWebContentsView) {
        const idx = children.indexOf(view);
        if (idx !== -1) children.splice(idx, 1);
      },
    },
    isDestroyed: () => destroyed,
    setDestroyed: (value: boolean) => {
      destroyed = value;
    },
    getContentBounds: () => ({ ...currentBounds }),
    setContentBounds: (next: typeof bounds) => {
      currentBounds = { ...next };
    },
    isFullScreen: () => fullScreen,
    setFullScreen: (value: boolean) => {
      fullScreen = value;
    },
    isFocused: () => focused,
    setFocused: (value: boolean) => {
      focused = value;
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Top-layer surface gating & compact permission bounds (Fix #1)
// ---------------------------------------------------------------------------

test('hasActiveTopLayerSurface returns false for hoveredLinkUrl-only and toasts-only snapshots', () => {
  const idle = makeBaseSnapshot();
  assert.equal(topPopoverMod.hasActiveTopLayerSurface(idle), false);
  assert.equal(topPopoverMod.requiresFullWindowTopLayerSurface(idle), false);

  const hoverOnly = makeBaseSnapshot({
    hoveredLinkUrl: 'https://example.com/docs/getting-started',
  });
  assert.equal(
    topPopoverMod.hasActiveTopLayerSurface(hoverOnly),
    false,
    'hoveredLinkUrl MUST NEVER mount #top-popover over web panes',
  );
  assert.equal(topPopoverMod.requiresFullWindowTopLayerSurface(hoverOnly), false);

  const toastOnly = makeBaseSnapshot({
    toasts: [
      { id: 'toast-1', message: 'Copied URL', tone: 'neutral', createdAt: Date.now() },
    ],
  });
  assert.equal(
    topPopoverMod.hasActiveTopLayerSurface(toastOnly),
    false,
    'toasts MUST NEVER mount full-window #top-popover over web panes',
  );
  assert.equal(topPopoverMod.requiresFullWindowTopLayerSurface(toastOnly), false);

  const hoverAndToasts = makeBaseSnapshot({
    hoveredLinkUrl: 'https://example.com/path',
    toasts: [{ id: 'toast-2', message: 'Saved', tone: 'success', createdAt: Date.now() }],
  });
  assert.equal(topPopoverMod.hasActiveTopLayerSurface(hoverAndToasts), false);
});

test('hasActiveTopLayerSurface & requiresFullWindowTopLayerSurface return true for interactive popovers and HTTP auth', () => {
  const interactiveKinds: ContractModule.TopPopoverKind[] = [
    'site-info',
    'downloads',
    'url-autocomplete',
    'tab-context-menu',
    'pane-devtools-menu',
    'pane-overflow-menu',
    'tabbar-overflow-menu',
    'profile-switcher',
    'password-autofill',
    'translation',
  ];

  for (const kind of interactiveKinds) {
    const snap = makeBaseSnapshot({ topPopover: { kind } });
    assert.equal(topPopoverMod.hasActiveTopLayerSurface(snap), true, `expected active for ${kind}`);
    assert.equal(
      topPopoverMod.requiresFullWindowTopLayerSurface(snap),
      true,
      `expected full-window for ${kind}`,
    );
  }

  const httpAuthSnap = makeBaseSnapshot({
    pendingHttpAuth: {
      id: 'auth-1',
      paneId: 'pane-1',
      url: 'https://intranet.example.com',
      host: 'intranet.example.com',
      realm: 'Corporate',
      isProxy: false,
    },
  });
  assert.equal(topPopoverMod.hasActiveTopLayerSurface(httpAuthSnap), true);
  assert.equal(topPopoverMod.requiresFullWindowTopLayerSurface(httpAuthSnap), true);

  const webAuthnSnap = makeBaseSnapshot({
    pendingWebAuthnAccountPrompt: {
      requestId: 'webauthn-1',
      paneId: 'pane-1',
      relyingPartyId: 'github.com',
      accounts: [
        { credentialId: 'cred-1', name: 'alice@example.com', displayName: 'Alice' },
      ],
    },
  });
  assert.equal(topPopoverMod.hasActiveTopLayerSurface(webAuthnSnap), true);
  assert.equal(topPopoverMod.requiresFullWindowTopLayerSurface(webAuthnSnap), true);

  const webAuthnHybridSnap = makeBaseSnapshot({
    pendingWebAuthnHybridPrompt: {
      requestId: 'webauthn-hybrid-1',
      paneId: 'pane-1',
      operation: 'get',
      relyingPartyId: 'github.com',
      origin: 'https://github.com',
      stage: 'qr-ready',
      qrUri: 'FIDO:/01234567890123456789',
      touchIdAvailable: true,
    },
  });
  assert.equal(topPopoverMod.hasActiveTopLayerSurface(webAuthnHybridSnap), true);
  assert.equal(topPopoverMod.requiresFullWindowTopLayerSurface(webAuthnHybridSnap), true);
});

test('TopPopoverController never mounts on link hover or toast, mounts compact pill for pendingPermission, and full-window for interactive popovers', () => {
  const hostWin = makeFakeHostWindow({ x: 0, y: 0, width: 1440, height: 900 });
  const ctrl = new topPopoverMod.TopPopoverController({
    window: hostWin as unknown as import('electron').BaseWindow,
    log: () => {},
  });

  // 1. Link hover must NOT mount #top-popover
  const hoverMounted = ctrl.syncActiveState(
    makeBaseSnapshot({ hoveredLinkUrl: 'https://example.com/hover-link' }),
  );
  assert.equal(hoverMounted, false);
  assert.equal(ctrl.isMounted(), false);
  assert.equal(hostWin.children.length, 0);

  // 2. Toast must NOT mount #top-popover
  const toastMounted = ctrl.syncActiveState(
    makeBaseSnapshot({
      toasts: [{ id: 't-1', message: 'Copied URL', tone: 'neutral', createdAt: 1000 }],
    }),
  );
  assert.equal(toastMounted, false);
  assert.equal(ctrl.isMounted(), false);
  assert.equal(hostWin.children.length, 0);

  // 3. pendingPermission ONLY mounts with tight compact bounds (NOT full-window!)
  const permSnap = makeBaseSnapshot({
    pendingPermission: {
      id: 'perm-1',
      paneId: 'pane-1',
      origin: 'https://example.com',
      host: 'example.com',
      permission: 'notifications',
      createdAt: 2000,
    },
  });
  assert.equal(topPopoverMod.hasActiveTopLayerSurface(permSnap), true);
  assert.equal(topPopoverMod.requiresFullWindowTopLayerSurface(permSnap), false);

  const permMounted = ctrl.syncActiveState(permSnap);
  assert.equal(permMounted, true);
  assert.equal(ctrl.isMounted(), true);
  const permBounds = ctrl.getAppliedBounds();
  assert.ok(permBounds, 'expected compact bounds for pendingPermission');
  assert.ok(
    permBounds.width > 0 && permBounds.width < 1440,
    `expected compact width < 1440, got ${permBounds.width}`,
  );
  assert.ok(
    permBounds.height > 0 && permBounds.height <= 120,
    `expected compact height <= 120, got ${permBounds.height}`,
  );
  // Anchored near pane-1's contentRect top (y = 80)
  assert.equal(permBounds.y, 80);

  // Localized snapshot maps permission pane into compact local coords & clears passive HUD fields
  const localized = topPopoverMod.buildLocalizedPermissionSnapshot(
    { ...permSnap, hoveredLinkUrl: 'https://should-be-cleared.test' },
    permBounds,
  );
  assert.equal(localized.hoveredLinkUrl, null);
  assert.deepEqual(localized.toasts, []);
  assert.deepEqual(localized.workspaceRect, {
    x: 0,
    y: 0,
    width: permBounds.width,
    height: permBounds.height,
  });
  assert.deepEqual(localized.panes[0]!.contentRect, {
    x: 0,
    y: 0,
    width: permBounds.width,
    height: permBounds.height,
  });

  // 4. Interactive popover mounts full-window {0, 0, 1440, 900}
  const siteInfoMounted = ctrl.syncActiveState(
    makeBaseSnapshot({ topPopover: { kind: 'site-info', paneId: 'pane-1' } }),
  );
  assert.equal(siteInfoMounted, true);
  assert.deepEqual(ctrl.getAppliedBounds(), { x: 0, y: 0, width: 1440, height: 900 });

  // 5. Closing detaches cleanly
  const closedMounted = ctrl.syncActiveState(makeBaseSnapshot());
  assert.equal(closedMounted, false);
  assert.equal(ctrl.isMounted(), false);
  assert.equal(hostWin.children.length, 0);

  ctrl.dispose();
});

// ---------------------------------------------------------------------------
// 2. Native Click-Through Passive HUD Child BrowserWindow (Fix #1)
// ---------------------------------------------------------------------------

test('PassiveHudController configures click-through non-focusable child BrowserWindow and updates without touching #top-popover', () => {
  const hostWin = makeFakeHostWindow({ x: 120, y: 60, width: 1440, height: 900 });
  const createdWindows: FakeBrowserWindow[] = [];

  const hud = new passiveHudMod.PassiveHudController({
    window: hostWin,
    fadeOutHideDelayMs: 0,
    log: () => {},
    createWindow: (opts) => {
      const fake = new FakeBrowserWindow(opts as unknown as Record<string, unknown>);
      createdWindows.push(fake);
      return fake as unknown as PassiveHudModule.PassiveHudWindowLike;
    },
  });

  assert.equal(hud.isClickThrough(), true);
  assert.equal(createdWindows.length, 0, 'child window should stay lazy until first HUD content');

  // Show link hover pill
  hud.setHoveredLinkUrl('https://example.com/article/very-long-link-target', 220);
  assert.equal(createdWindows.length, 1);
  const child = createdWindows[0]!;
  assert.equal(child.options.focusable, false);
  assert.equal(child.options.transparent, true);
  assert.equal(child.options.frame, false);
  assert.equal(child.options.hasShadow, false);
  assert.equal(child.options.skipTaskbar, true);
  assert.equal(child.showCalls, 0, 'must NEVER call focus-stealing show()');
  assert.equal(child.showInactiveCalls, 1, 'must use showInactive()');
  assert.equal(child.moveTopCalls, 0, 'must NEVER call z-order-promoting moveTop()');
  assert.ok(
    child.ignoreMouseEventsCalls.length >= 1 &&
      child.ignoreMouseEventsCalls.every(
        (call) => call.ignore === true && call.options?.forward === false,
      ),
    'must permanently enable setIgnoreMouseEvents(true, { forward: false })',
  );
  assert.deepEqual(child.bounds, { x: 120, y: 60, width: 1440, height: 900 });
  assert.equal(hud.isVisible(), true);

  // Finish document load and verify state payload pushed to renderer
  child.webContents.emit('did-finish-load');
  assert.ok(
    child.webContents.executedScripts.some((script) =>
      script.includes('https://example.com/article/very-long-link-target'),
    ),
  );

  // Parent window move/resize syncs child window bounds
  hostWin.setContentBounds({ x: 200, y: 140, width: 1280, height: 800 });
  hud.syncBounds();
  assert.deepEqual(child.bounds, { x: 200, y: 140, width: 1280, height: 800 });

  // Fullscreen Spaces behavior syncs cleanly
  hostWin.setFullScreen(true);
  hud.syncSpaceBehavior(true);
  assert.ok(child.visibleOnAllWorkspacesCalls.length >= 1);

  // Suppressing (e.g. drag / settings / command bar / interactive popover) hides immediately
  hud.syncState({ suppressed: true }, true);
  assert.equal(hud.isVisible(), false);
  assert.ok(child.hideCalls >= 1);

  // Unsuppressing with toast shows again without stealing focus
  hud.syncState({
    suppressed: false,
    hoveredLinkUrl: null,
    toasts: [{ id: 't-1', message: 'Copied URL', tone: 'success', createdAt: 1234 }],
  });
  assert.equal(hud.isVisible(), true);
  assert.equal(child.showCalls, 0);
  assert.ok(
    child.webContents.executedScripts.some((script) => script.includes('Copied URL')),
  );

  // Clearing toasts hides cleanly
  hud.syncState({ toasts: [] }, true);
  assert.equal(hud.isVisible(), false);

  hud.dispose();
  assert.equal(child.destroyed, true);
});

test('PASSIVE_HUD_HTML renders flat native macOS material, distinct error vs warning tones, and zero colored dots or speculars', () => {
  const html = passiveHudMod.PASSIVE_HUD_HTML;

  // Zero colored status dots or glowing dot halos
  assert.doesNotMatch(html, /toast-dot/i, 'PASSIVE_HUD_HTML must not include .toast-dot markup or styles');
  assert.doesNotMatch(html, /#7aa2ff|122,\s*162,\s*255|#4cc38a/i, 'PASSIVE_HUD_HTML must not hardcode legacy periwinkle or mint dot hexes');
  assert.doesNotMatch(html, /0\s+0\s+0\s+3px/, 'PASSIVE_HUD_HTML must not render glowing dot ring box-shadows');
  assert.doesNotMatch(html, /inset\s+0\s+1px\s+0/, 'PASSIVE_HUD_HTML must not add harsh inner specular highlights');
  assert.doesNotMatch(html, /\.toast-pill[^}]*:hover/, 'PASSIVE_HUD_HTML must keep toast width stable without hover jump');

  // Canonical flat native macOS HUD surface, 12% inset hairline, blur, radii, and typography
  assert.match(html, /background:\s*rgba\(28,\s*29,\s*33,\s*0\.96\)/);
  assert.match(html, /inset\s+0\s+0\s+0\s+1px\s+rgba\(255,\s*255,\s*255,\s*0\.12\)/);
  assert.match(html, /blur\(24px\)\s+saturate\(1\.3\)/);
  assert.match(html, /border-radius:\s*10px/);
  assert.match(html, /border-radius:\s*17px/);
  assert.match(html, /font-size:\s*13px/);

  // Distinct error vs warning tone treatment (glyph + tint, never collapsing error into warning)
  assert.match(html, /createToastGlyph/);
  assert.match(html, /tone\s*!==\s*'success'\s*&&\s*tone\s*!==\s*'warning'\s*&&\s*tone\s*!==\s*'error'/);
  assert.match(html, /tone\s*===\s*'error'/);
  assert.match(html, /\.toast-pill--error\s*\{[\s\S]*?rgba\(255,\s*69,\s*58,\s*0\.30\)/);
  assert.match(html, /\.toast-pill--error\s+\.toast-icon\s*\{[\s\S]*?#ff453a/i);
  assert.match(html, /\.toast-pill--warning\s+\.toast-icon\s*\{[\s\S]*?#f5b951/i);
  assert.match(html, /\.toast-pill--success\s+\.toast-icon\s*\{[\s\S]*?#30d158/i);
  assert.doesNotMatch(
    html,
    /t\.tone\s*===\s*'warning'\s*\|\|\s*t\.tone\s*===\s*'error'/,
    'error toasts must not be collapsed into warning tone',
  );

  // Light-theme overrides matching DESIGN.md light tokens and live data-theme switching
  assert.match(html, /html\[data-theme="light"\]\s+#hover-pill/);
  assert.match(html, /html\[data-theme="light"\]\s+\.toast-pill/);
  assert.match(html, /background:\s*rgba\(249,\s*249,\s*251,\s*0\.96\)/);
  assert.match(html, /inset\s+0\s+0\s+0\s+1px\s+rgba\(0,\s*0,\s*0,\s*0\.12\)/);
  assert.match(html, /0\s+8px\s+24px\s+rgba\(0,\s*0,\s*0,\s*0\.12\)/);
  assert.match(html, /color:\s*#1d1d1f/i);
  assert.match(html, /html\[data-theme="light"\]\s+\.toast-pill--error\s+\.toast-icon\s*\{[\s\S]*?#d70015/i);
  assert.match(html, /html\[data-theme="light"\]\s+\.toast-pill--warning\s+\.toast-icon\s*\{[\s\S]*?#b25000/i);
  assert.match(html, /html\[data-theme="light"\]\s+\.toast-pill--success\s+\.toast-icon\s*\{[\s\S]*?#248a3d/i);
  assert.match(html, /document\.documentElement\.dataset\.theme\s*=\s*state\.resolvedTheme/);
});

test('OVERLAY_HTML uses canonical #0A84FF accent, flat native macOS material, zero glow/speculars/keycap hints, and clean drop labels', () => {
  const html = overlayWindowMod.OVERLAY_HTML;

  // Forbidden legacy styles and clutter
  assert.doesNotMatch(html, /#7aa2ff|122,\s*162,\s*255/i, 'OVERLAY_HTML must not use legacy periwinkle');
  assert.doesNotMatch(html, /#0a1020|10,\s*16,\s*32/i, 'OVERLAY_HTML must not use #0a1020 dark navy fills');
  assert.doesNotMatch(html, /0\s+0\s+24px/, 'OVERLAY_HTML must not render 24px accent glow');
  assert.doesNotMatch(html, /inset\s+0\s+1px\s+0/, 'OVERLAY_HTML must not add inner specular highlights');
  assert.doesNotMatch(html, /modifier-hints|\.hints\b/, 'OVERLAY_HTML must not render the keycap .hints bar');
  assert.doesNotMatch(html, /[·—]/, 'OVERLAY_HTML must not render middle-dot or em-dash separators');
  assert.doesNotMatch(html, /sourceReflowLabel|ghost-reflow/, 'OVERLAY_HTML must not render pixel reflow dimensions');

  // Canonical macOS system blue, white text on active states, flat native material, clean drop labels
  assert.match(html, /#0a84ff/i);
  assert.match(html, /color:\s*#ffffff/i);
  assert.match(html, /background:\s*rgba\(28,\s*29,\s*33,\s*0\.96\)/);
  assert.match(html, /inset\s+0\s+0\s+0\s+1px\s+rgba\(255,\s*255,\s*255,\s*0\.12\)/);
  assert.match(html, /blur\(24px\)\s+saturate\(1\.3\)/);
  assert.match(html, /function\s+cleanDropLabel/);

  // Light-theme overrides matching DESIGN.md light tokens (#007aff accent, light pill surface)
  assert.match(html, /html\[data-theme="light"\]/);
  assert.match(html, /#007aff/i);
  assert.match(html, /background:\s*rgba\(249,\s*249,\s*251,\s*0\.96\)/);
  assert.match(html, /document\.documentElement\.dataset\.theme\s*=\s*state\.resolvedTheme/);
});

test('FALLBACK_SWIPE_HTML uses canonical #0A84FF accent and flat native macOS material without speculars or glow', () => {
  const html = swipeIndicatorMod.FALLBACK_SWIPE_HTML;

  assert.doesNotMatch(html, /#7aa2ff|122,\s*162,\s*255/i, 'FALLBACK_SWIPE_HTML must not use legacy periwinkle');
  assert.doesNotMatch(html, /inset\s+0\s+1px\s+0/, 'FALLBACK_SWIPE_HTML must not add inner specular highlights');

  assert.match(html, /background:\s*rgba\(28,\s*29,\s*33,\s*0\.96\)/);
  assert.match(html, /inset\s+0\s+0\s+0\s+1px\s+rgba\(255,\s*255,\s*255,\s*0\.12\)/);
  assert.match(html, /blur\(24px\)\s+saturate\(1\.3\)/);
  assert.match(html, /#pill\.is-ready\s*\{[\s\S]*?background:\s*#0a84ff/i);
  assert.match(html, /#pill\.is-ready\s*\{[\s\S]*?color:\s*#ffffff/i);

  // Light-theme overrides matching DESIGN.md light tokens
  assert.match(html, /html\[data-theme="light"\]\s+#pill/);
  assert.match(html, /html\[data-theme="light"\]\s+#pill\.is-ready\s*\{[\s\S]*?background:\s*#007aff/i);
  assert.match(html, /background:\s*rgba\(249,\s*249,\s*251,\s*0\.96\)/);
  assert.match(html, /document\.documentElement\.dataset\.theme\s*=\s*state\.resolvedTheme/);
});

// ---------------------------------------------------------------------------
// 3. Reliable Pane Focus on Newly Opened Pages & Click-to-Focus (Fix #2)
// ---------------------------------------------------------------------------

test('PaneViewManager focuses newly created panes including deferred focus across zero-width split animation frames', () => {
  const hostWin = makeFakeHostWindow({ x: 0, y: 0, width: 1440, height: 900 });
  const focusedCallbacks: string[] = [];

  const paneViews = new paneViewMod.PaneViewManager({
    contentView: hostWin.contentView as unknown as import('electron').BaseWindow['contentView'],
    userAgent: 'TestChrome/130',
    callbacks: {
      onMetadata: () => {},
      onRequestNewTab: () => {},
      onFocus: (paneId) => focusedCallbacks.push(paneId),
    },
    log: () => {},
  });

  // 1. Focus requested BEFORE view is mounted is deferred cleanly
  paneViews.focusPaneView('pane-new');
  assert.equal(paneViews.getPendingFocusPaneId(), 'pane-new');

  // 2. Frame 0 of split animation: newly created pane mounted with width = 0
  const frame0Snap = makeBaseSnapshot({
    activePaneId: 'pane-new',
    panes: [
      makeBaseSnapshot().panes[0]!,
      {
        ...makeBaseSnapshot().panes[0]!,
        id: 'pane-new',
        isActive: true,
        rect: { x: 720, y: 48, width: 0, height: 840 },
        contentRect: { x: 720, y: 80, width: 0, height: 808 },
      },
    ],
  });
  paneViews.sync(frame0Snap, { openPaneIds: new Set(['pane-1', 'pane-new']) });
  assert.equal(paneViews.isMounted('pane-new'), true);
  // Still pending because applied bounds had width === 0 on frame 0
  assert.equal(paneViews.getPendingFocusPaneId(), 'pane-new');

  // 3. Frame 1 of split animation: pane receives non-zero bounds -> pending focus flushes automatically!
  const frame1Snap = makeBaseSnapshot({
    activePaneId: 'pane-new',
    panes: [
      makeBaseSnapshot().panes[0]!,
      {
        ...makeBaseSnapshot().panes[0]!,
        id: 'pane-new',
        isActive: true,
        rect: { x: 720, y: 48, width: 712, height: 840 },
        contentRect: { x: 720, y: 80, width: 712, height: 808 },
      },
    ],
  });
  paneViews.sync(frame1Snap, { openPaneIds: new Set(['pane-1', 'pane-new']) });
  assert.equal(paneViews.getPendingFocusPaneId(), null);
  const newWc = paneViews.getWebContents('pane-new') as unknown as FakeWebContents;
  assert.ok(newWc, 'expected WebContents for pane-new');
  assert.ok(newWc.focusCalls >= 1, 'expected deferred wc.focus() once bounds became non-zero');
  assert.equal(paneViews.isPaneFocused('pane-new'), true);

  // 4. clearPendingFocus prevents deferred focus from stealing focus when a modal opens
  paneViews.focusPaneView('pane-future');
  assert.equal(paneViews.getPendingFocusPaneId(), 'pane-future');
  paneViews.clearPendingFocus();
  assert.equal(paneViews.getPendingFocusPaneId(), null);

  paneViews.disposeAll();
});

test('click-to-focus IPC channel is wired end-to-end across contract, pane-preload, and window-manager even when wc.on("focus") does not re-fire', () => {
  assert.equal(contractMod.IPC_CHANNELS.pane.pointerDown, 'tilde:pane-pointer-down');

  const desktopDir = path.resolve(import.meta.dirname, '..');
  const preloadSrc = fs.readFileSync(
    path.join(desktopDir, 'src', 'preload', 'pane-preload.ts'),
    'utf8',
  );
  const windowManagerSrc = fs.readFileSync(
    path.join(desktopDir, 'src', 'main', 'window-manager.ts'),
    'utf8',
  );

  assert.match(preloadSrc, /CH_PANE_POINTER_DOWN\s*=\s*'tilde:pane-pointer-down'/);
  assert.match(preloadSrc, /addEventListener\(\s*'pointerdown'\s*,\s*notifyPanePointerDown\s*,\s*true\s*\)/);
  assert.match(preloadSrc, /addEventListener\(\s*'mousedown'\s*,\s*notifyPanePointerDown\s*,\s*true\s*\)/);
  assert.match(windowManagerSrc, /paneListener\(\s*P\.pointerDown\s*,/);
  assert.match(windowManagerSrc, /handlePanePointerDown\s*\(\s*paneId:\s*string\s*\)/);

  // Verify TilingCoreWorkspaceController + PaneViewManager focus sync when a
  // newly split pane is clicked while Chromium already considers wc focused
  // (so wc.on('focus') would not re-emit).
  const controller = controllerMod.createTilingCoreWorkspaceController({
    initialWindowSize: { width: 1440, height: 900 },
  });
  const initialPaneId = controller.getSnapshot().activePaneId;
  const splitPaneId = controller.splitPane(initialPaneId, 'right', 'https://example.com/new-page');
  assert.ok(splitPaneId);
  assert.equal(controller.getSnapshot().activePaneId, splitPaneId);

  // Simulate activePaneId drifting back to initialPaneId while splitPaneId's wc
  // is still marked focused (or unfocused) and user clicks inside splitPaneId.
  controller.focusPane(initialPaneId);
  assert.equal(controller.getSnapshot().activePaneId, initialPaneId);

  const hostWin = makeFakeHostWindow({ x: 0, y: 0, width: 1440, height: 900 });
  const paneViews = new paneViewMod.PaneViewManager({
    contentView: hostWin.contentView as unknown as import('electron').BaseWindow['contentView'],
    userAgent: 'TestChrome/130',
    callbacks: {
      onMetadata: () => {},
      onRequestNewTab: () => {},
      onFocus: (paneId) => controller.focusPane(paneId),
    },
    log: () => {},
  });
  const snap = controller.getSnapshot();
  paneViews.sync(snap, { openPaneIds: new Set(controller.getAllPaneIds()) });

  // Simulate pointerdown arriving from splitPaneId without wc.on('focus') firing:
  const splitWc = paneViews.getWebContents(splitPaneId) as unknown as FakeWebContents;
  splitWc.focused = false;
  assert.equal(paneViews.isPaneFocused(splitPaneId), false);
  controller.focusPane(splitPaneId);
  paneViews.focusPaneView(splitPaneId);
  assert.equal(controller.getSnapshot().activePaneId, splitPaneId);
  assert.equal(paneViews.isPaneFocused(splitPaneId), true);

  paneViews.disposeAll();
});

test('PaneViewManager fires onPointerDown from main-process input-event for web, about:blank, and DevTools panes and blocks background focus steals', () => {
  const hostWin = makeFakeHostWindow({ x: 0, y: 0, width: 1440, height: 900 });
  let clock = 10_000;
  const pointerDowns: string[] = [];
  const focusEvents: string[] = [];

  const paneViews = new paneViewMod.PaneViewManager({
    contentView: hostWin.contentView as unknown as import('electron').BaseWindow['contentView'],
    userAgent: 'TestChrome/130',
    now: () => clock,
    callbacks: {
      onMetadata: () => {},
      onRequestNewTab: () => {},
      onFocus: (paneId) => focusEvents.push(paneId),
      onPointerDown: (paneId) => pointerDowns.push(paneId),
    },
    log: () => {},
  });

  const basePane = makeBaseSnapshot().panes[0]!;
  const blankPane: ContractModule.PaneSnapshot = {
    ...basePane,
    id: 'pane-blank',
    url: 'about:blank',
    isActive: false,
    rect: { x: 480, y: 48, width: 460, height: 840 },
    contentRect: { x: 480, y: 80, width: 460, height: 808 },
  };
  const dtPane: ContractModule.PaneSnapshot = {
    ...basePane,
    id: 'pane-dt',
    url: paneViewMod.makeDevToolsPaneUrl('pane-1'),
    isActive: false,
    rect: { x: 950, y: 48, width: 480, height: 840 },
    contentRect: { x: 950, y: 80, width: 480, height: 808 },
  };
  const snap = makeBaseSnapshot({
    activePaneId: 'pane-1',
    panes: [
      { ...basePane, rect: { x: 8, y: 48, width: 460, height: 840 }, contentRect: { x: 8, y: 80, width: 460, height: 808 } },
      blankPane,
      dtPane,
    ],
  });

  paneViews.sync(snap, { openPaneIds: new Set(['pane-1', 'pane-blank', 'pane-dt']) });

  // 1. about:blank pane explicitly loads about:blank so Chromium initializes input handling
  const blankWc = paneViews.getWebContents('pane-blank') as unknown as FakeWebContents;
  assert.equal(blankWc.lastUrl, 'about:blank');

  // 2. Non-activating input-events (hover/wheel) must NOT trigger onPointerDown
  blankWc.emit('input-event', {}, { type: 'mouseMove' });
  blankWc.emit('input-event', {}, { type: 'mouseWheel' });
  assert.deepEqual(pointerDowns, []);

  // 3. mouseDown on about:blank and DevTools panes fires onPointerDown directly from main
  blankWc.emit('input-event', {}, { type: 'mouseDown' });
  const dtWc = paneViews.getWebContents('pane-dt') as unknown as FakeWebContents;
  dtWc.emit('input-event', {}, { type: 'mouseDown' });
  assert.deepEqual(pointerDowns, ['pane-blank', 'pane-dt']);

  // 4. Unsolicited background wc.on('focus') from pane-1 right after focusing pane-blank
  // is suppressed and focus is re-asserted on pane-blank.
  focusEvents.length = 0;
  paneViews.focusPaneView('pane-blank');
  assert.equal(paneViews.isPaneFocused('pane-blank'), true);

  clock += 50;
  const pane1Wc = paneViews.getWebContents('pane-1') as unknown as FakeWebContents;
  blankWc.focused = false;
  pane1Wc.focused = true;
  pane1Wc.emit('focus');

  assert.ok(!focusEvents.includes('pane-1'), 'background pane must not steal focus right after explicit focus');
  assert.equal(paneViews.isPaneFocused('pane-blank'), true, 'explicitly focused pane should be re-focused');

  // 5. Once the user explicitly clicks pane-1 (input-event mouseDown), pane-1 focuses normally
  clock += 50;
  pane1Wc.emit('input-event', {}, { type: 'mouseDown' });
  pane1Wc.emit('focus');
  assert.ok(focusEvents.includes('pane-1'));

  paneViews.disposeAll();
});

// ---------------------------------------------------------------------------
// 4. Unfocused Window Hover / Toast / Background Focus Guards (No Focus Steal)
// ---------------------------------------------------------------------------

test('PassiveHudController never creates, shows, or raises child window while host window is unfocused', () => {
  const hostWin = makeFakeHostWindow({ x: 120, y: 60, width: 1440, height: 900 });
  hostWin.setFocused(false);
  const createdWindows: FakeBrowserWindow[] = [];

  const hud = new passiveHudMod.PassiveHudController({
    window: hostWin,
    fadeOutHideDelayMs: 0,
    log: () => {},
    createWindow: (opts) => {
      const fake = new FakeBrowserWindow(opts as unknown as Record<string, unknown>);
      createdWindows.push(fake);
      return fake as unknown as PassiveHudModule.PassiveHudWindowLike;
    },
  });

  // Hovering a link while unfocused MUST NOT create or show the child BrowserWindow
  hud.setHoveredLinkUrl('https://example.com/unfocused-link', 0);
  assert.equal(createdWindows.length, 0, 'unfocused link hover must not create child HUD window');
  assert.equal(hud.isVisible(), false);

  // Receiving a background toast while unfocused MUST NOT create or show the child BrowserWindow
  hud.syncState({
    hoveredLinkUrl: null,
    toasts: [{ id: 't-bg', message: 'Download finished', tone: 'success', createdAt: 1000 }],
  });
  assert.equal(createdWindows.length, 0, 'unfocused toast must not create child HUD window');
  assert.equal(hud.isVisible(), false);
  assert.equal(hud.getState().toasts.length, 1, 'toast state is preserved until window focuses');

  // Once the host window gains focus, the pending toast displays cleanly via showInactive (no moveTop)
  hostWin.setFocused(true);
  hud.setHostFocused(true);
  assert.equal(createdWindows.length, 1);
  const child = createdWindows[0]!;
  assert.equal(child.showCalls, 0);
  assert.equal(child.showInactiveCalls, 1);
  assert.equal(child.moveTopCalls, 0);
  assert.equal(hud.isVisible(), true);

  // Blurring the host window immediately hides the passive HUD child window
  hostWin.setFocused(false);
  hud.setHostFocused(false);
  assert.equal(hud.isVisible(), false);
  assert.ok(child.hideCalls >= 1);

  // Subsequent hover or toast while blurred must NOT re-show the child window
  const showInactiveBefore = child.showInactiveCalls;
  hud.setHoveredLinkUrl('https://example.com/hover-after-blur', 0);
  hud.syncState({
    toasts: [{ id: 't-bg-2', message: 'Another toast', tone: 'neutral', createdAt: 2000 }],
  });
  assert.equal(hud.isVisible(), false);
  assert.equal(child.showInactiveCalls, showInactiveBefore);
  assert.equal(child.moveTopCalls, 0);

  hud.dispose();
});

test('PaneViewManager ignores link hover update-target-url and blocks non-click wc.focus() while host window is unfocused', () => {
  const hostWin = makeFakeHostWindow({ x: 0, y: 0, width: 1440, height: 900 });
  let clock = 20_000;
  const hoverUpdates: Array<string | null> = [];

  const paneViews = new paneViewMod.PaneViewManager({
    window: hostWin as unknown as import('electron').BaseWindow,
    contentView: hostWin.contentView as unknown as import('electron').BaseWindow['contentView'],
    userAgent: 'TestChrome/130',
    now: () => clock,
    callbacks: {
      onMetadata: () => {},
      onRequestNewTab: () => {},
      onFocus: () => {},
      onHoverUrlChange: (_paneId, url) => hoverUpdates.push(url),
    },
    log: () => {},
  });

  const snap = makeBaseSnapshot();
  paneViews.sync(snap, { openPaneIds: new Set(['pane-1']) });
  const wc = paneViews.getWebContents('pane-1') as unknown as FakeWebContents;
  assert.ok(wc);

  // Blur host window
  hostWin.setFocused(false);
  paneViews.handleWindowBlur();
  hoverUpdates.length = 0;
  const focusCallsBefore = wc.focusCalls;

  // 1. Chromium update-target-url while host window is unfocused must be ignored
  wc.emit('update-target-url', {}, 'https://example.com/unfocused-hover');
  assert.deepEqual(hoverUpdates, []);
  assert.equal(paneViews.getHoverUrl('pane-1'), null);

  // 2. Non-click focusPaneView while unfocused must NOT call wc.focus()
  paneViews.focusPaneView('pane-1');
  assert.equal(wc.focusCalls, focusCallsBefore);
  assert.equal(paneViews.getPendingFocusPaneId(), null);

  // 3. Explicit pointer-click activation (allowUnfocusedWindow: true) DOES still focus cleanly
  paneViews.focusPaneView('pane-1', { allowUnfocusedWindow: true });
  assert.equal(wc.focusCalls, focusCallsBefore + 1);

  // 4. handleWindowBlur clears pending focus so deferred mount/bounds flush never steals focus
  hostWin.setFocused(true);
  paneViews.focusPaneView('pane-deferred');
  assert.equal(paneViews.getPendingFocusPaneId(), 'pane-deferred');
  hostWin.setFocused(false);
  paneViews.handleWindowBlur();
  assert.equal(paneViews.getPendingFocusPaneId(), null);

  // 5. Once focused again, update-target-url and focusPaneView work normally
  hostWin.setFocused(true);
  wc.emit('update-target-url', {}, 'https://example.com/focused-hover');
  assert.deepEqual(hoverUpdates, ['https://example.com/focused-hover']);
  assert.equal(paneViews.getHoverUrl('pane-1'), 'https://example.com/focused-hover');

  const focusedCallsBefore = wc.focusCalls;
  paneViews.focusPaneView('pane-1');
  assert.equal(wc.focusCalls, focusedCallsBefore + 1);

  paneViews.disposeAll();
});

test('PassiveHudController.setTheme updates resolvedTheme and pushes light/dark transitions cleanly', () => {
  const hostWin = makeFakeHostWindow({ x: 0, y: 0, width: 1440, height: 900 });
  const createdWindows: FakeBrowserWindow[] = [];

  const hud = new passiveHudMod.PassiveHudController({
    window: hostWin,
    fadeOutHideDelayMs: 0,
    resolvedTheme: 'dark',
    log: () => {},
    createWindow: (opts) => {
      const fake = new FakeBrowserWindow(opts as unknown as Record<string, unknown>);
      createdWindows.push(fake);
      return fake as unknown as PassiveHudModule.PassiveHudWindowLike;
    },
  });

  assert.equal(hud.getState().resolvedTheme, 'dark');
  hud.setHoveredLinkUrl('https://news.ycombinator.com', 0);
  assert.equal(createdWindows.length, 1);
  const child = createdWindows[0]!;
  child.webContents.emit('did-finish-load');
  assert.equal(child.webContents.executedScripts.length, 1);
  assert.match(child.webContents.executedScripts[0]!, /"resolvedTheme":"dark"/);

  // Switch to light mode -> immediately pushes updated resolvedTheme to loaded HUD
  hud.setTheme('light');
  assert.equal(hud.getState().resolvedTheme, 'light');
  assert.equal(child.webContents.executedScripts.length, 2);
  assert.match(child.webContents.executedScripts[1]!, /"resolvedTheme":"light"/);

  // Subsequent syncState without explicit resolvedTheme preserves light mode
  hud.syncState({
    toasts: [{ id: 't-light', message: 'Saved', tone: 'success', createdAt: 100 }],
  });
  assert.equal(hud.getState().resolvedTheme, 'light');
  assert.match(child.webContents.executedScripts.at(-1)!, /"resolvedTheme":"light"/);

  hud.dispose();
});

test('SwipeIndicatorController.setTheme propagates resolvedTheme into swipe snapshots', () => {
  const hostWin = makeFakeHostWindow({ x: 0, y: 0, width: 1440, height: 900 });
  const swipe = new swipeIndicatorMod.SwipeIndicatorController({
    window: hostWin as unknown as import('electron').BaseWindow,
    preloadPath: '/tmp/shell-preload.js',
    userAgent: 'TestChrome/130',
    resolvedTheme: 'dark',
    log: () => {},
  });

  const view = (swipe as unknown as { view: FakeWebContentsView }).view;
  view.webContents.emit('did-finish-load');

  swipe.show(
    { paneId: 'pane-1', direction: 'back', progress: 0.5, ready: false, phase: 'active' },
    { x: 0, y: 40, width: 1200, height: 800 },
  );
  assert.equal(swipe.getState()?.resolvedTheme, 'dark');

  swipe.setTheme('light');
  assert.equal(swipe.getState()?.resolvedTheme, 'light');
  const lastMsg = view.webContents.sentMessages.at(-1);
  assert.equal(lastMsg?.channel, contractMod.IPC_CHANNELS.shell.swipeGestureChanged);
  assert.equal((lastMsg?.args[0] as ContractModule.SwipeGestureSnapshot)?.resolvedTheme, 'light');

  swipe.finish('committing');
  assert.equal(swipe.getState()?.resolvedTheme, 'light');

  swipe.dispose();
});

test('TopPopoverController mounts compact overlay for pendingPasswordSavePrompt and full-window for password-autofill', () => {
  const hostWin = makeFakeHostWindow({ x: 0, y: 0, width: 1440, height: 900 });
  const ctrl = new topPopoverMod.TopPopoverController({
    window: hostWin as unknown as import('electron').BaseWindow,
    log: () => {},
  });

  // 1. pendingPasswordSavePrompt ONLY mounts with tight compact bounds at top-right of target pane.
  const saveSnap = makeBaseSnapshot({
    pendingPasswordSavePrompt: {
      promptId: 'pw-save-1',
      paneId: 'pane-1',
      origin: 'https://example.com',
      hostname: 'example.com',
      username: 'alice@example.com',
      mode: 'save',
      passwordLength: 16,
      createdAt: 3000,
    },
  });
  assert.equal(topPopoverMod.hasActiveTopLayerSurface(saveSnap), true);
  assert.equal(topPopoverMod.requiresFullWindowTopLayerSurface(saveSnap), false);
  assert.equal(ctrl.syncActiveState(saveSnap), true);
  assert.equal(ctrl.isMounted(), true);
  const saveBounds = ctrl.getAppliedBounds();
  assert.ok(saveBounds, 'expected compact bounds for pendingPasswordSavePrompt');
  assert.ok(saveBounds.width > 0 && saveBounds.width < 1440);
  assert.ok(saveBounds.height > 0 && saveBounds.height <= 300);
  assert.equal(saveBounds.y, 80);

  // 2. password-autofill mounts full-window above all panes.
  const autofillSnap = makeBaseSnapshot({
    topPopover: {
      kind: 'password-autofill',
      paneId: 'pane-1',
      anchorRect: { x: 120, y: 240, width: 280, height: 36 },
      placement: 'below',
      passwordAutofill: {
        paneId: 'pane-1',
        origin: 'https://example.com',
        hostname: 'example.com',
        fieldKind: 'username',
        canGeneratePassword: false,
        options: [
          { id: 'entry-1', origin: 'https://example.com', hostname: 'example.com', username: 'alice@example.com' },
        ],
      },
    },
  });
  assert.equal(topPopoverMod.hasActiveTopLayerSurface(autofillSnap), true);
  assert.equal(topPopoverMod.requiresFullWindowTopLayerSurface(autofillSnap), true);
  assert.equal(ctrl.syncActiveState(autofillSnap), true);
  assert.deepEqual(ctrl.getAppliedBounds(), { x: 0, y: 0, width: 1440, height: 900 });

  // 3. Clearing both detaches #top-popover cleanly.
  assert.equal(ctrl.syncActiveState(makeBaseSnapshot()), false);
  assert.equal(ctrl.isMounted(), false);
  ctrl.dispose();
});

test('TopPopoverController mounts full-window for translation popover and detaches cleanly on close', () => {
  const hostWin = makeFakeHostWindow({ x: 0, y: 0, width: 1440, height: 900 });
  const ctrl = new topPopoverMod.TopPopoverController({
    window: hostWin as unknown as import('electron').BaseWindow,
    log: () => {},
  });

  const translationSnap = makeBaseSnapshot({
    topPopover: {
      kind: 'translation',
      paneId: 'pane-1',
      translationTargetPaneId: 'pane-1',
      anchorRect: { x: 620, y: 52, width: 24, height: 24 },
      placement: 'below',
    },
  });

  assert.equal(topPopoverMod.hasActiveTopLayerSurface(translationSnap), true);
  assert.equal(topPopoverMod.requiresFullWindowTopLayerSurface(translationSnap), true);
  assert.equal(ctrl.syncActiveState(translationSnap), true);
  assert.equal(ctrl.isMounted(), true);
  assert.deepEqual(ctrl.getAppliedBounds(), { x: 0, y: 0, width: 1440, height: 900 });

  // Closing detaches #top-popover cleanly.
  assert.equal(ctrl.syncActiveState(makeBaseSnapshot()), false);
  assert.equal(ctrl.isMounted(), false);
  ctrl.dispose();
});

test('PaneViewManager relays translation IPC to TranslationService and resets on navigation, reload, and close', async () => {
  const hostWin = makeFakeHostWindow({ x: 0, y: 0, width: 1440, height: 900 });
  let paneManager!: PaneViewManagerModule.PaneViewManager;

  const fakeBackend: TranslationServiceModule.TranslationBackend = {
    async detect() {
      return {
        language: 'ja',
        confidence: 0.98,
        hypotheses: [{ language: 'ja', confidence: 0.98 }],
      };
    },
    async listLanguages() {
      return {
        languages: [
          {
            identifier: 'en',
            languageCode: 'en',
            script: null,
            region: null,
            displayName: 'English',
            nativeName: 'English',
            statusToTarget: 'installed',
          },
          {
            identifier: 'ja',
            languageCode: 'ja',
            script: null,
            region: null,
            displayName: 'Japanese',
            nativeName: '日本語',
            statusToTarget: 'installed',
          },
        ],
      };
    },
    async checkAvailability({ target }) {
      return { source: 'ja', target, status: 'installed' };
    },
    async prepare({ target }) {
      return { source: 'ja', target, status: 'installed', prepared: true };
    },
    async translate({ items, target }) {
      return {
        source: 'ja',
        target,
        usedHeadless: true,
        translations: items.map((item, index) => ({
          id: item.id ?? String(index),
          text: `[en] ${item.text}`,
        })),
      };
    },
    cancelScope() {
      return 0;
    },
    dispose() {},
  };

  const translationService = translationServiceMod.createTranslationService({
    backend: fakeBackend,
    batchCoalesceMs: 1,
    config: { preferredLanguage: 'en', defaultMode: 'replace' },
    paneMessenger: {
      sendExtractSample: (paneId, payload) => {
        paneManager.sendTranslationExtractSample(paneId, payload);
      },
      sendStart: (paneId, payload) => {
        paneManager.sendTranslationStart(paneId, payload);
      },
      sendApplyBatch: (paneId, payload) => {
        paneManager.sendTranslationApplyBatch(paneId, payload);
      },
      sendSetMode: (paneId, payload) => {
        paneManager.sendTranslationSetMode(paneId, payload);
      },
      sendRevert: (paneId, payload) => {
        paneManager.sendTranslationRevert(paneId, payload);
      },
    },
  });

  paneManager = new paneViewMod.PaneViewManager({
    contentView: hostWin.contentView as unknown as PaneViewManagerModule.PaneViewManagerOptions['contentView'],
    window: hostWin as unknown as import('electron').BaseWindow,
    userAgent: 'TildeTest/1.0',
    translationService,
    callbacks: {
      onMetadata: () => {},
      onRequestNewTab: () => {},
      onFocus: () => {},
    },
    log: () => {},
  });

  const snap = makeBaseSnapshot();
  snap.panes[0]!.url = 'https://ja.example.com/article';
  paneManager.sync(snap, { openPaneIds: new Set(['pane-1']) });

  const wc = paneManager.getWebContents('pane-1') as unknown as FakeWebContents;
  assert.ok(wc, 'expected live WebContents for pane-1');

  // 1. Uplink sample report updates detected language in TranslationService.
  paneManager.handleTranslationSampleReport('pane-1', {
    url: 'https://ja.example.com/article',
    htmlLang: 'ja',
    sampleText: 'これはテスト用の日本語の文章です。',
  });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(translationService.getPaneState('pane-1')?.detectedLanguage, 'ja');

  // 2. Starting translation pushes translationStart down to the pane WebContents.
  const started = await translationService.translatePane('pane-1');
  assert.ok(started);
  const startMsg = wc.sentMessages.find(
    (m) => m.channel === contractMod.IPC_CHANNELS.pane.translationStart,
  );
  assert.ok(startMsg, 'expected translationStart IPC to be pushed to pane WebContents');
  const sessionId = (startMsg.args[0] as { sessionId: string }).sessionId;

  // 3. Uplink extracted blocks trigger backend translation and push translationApplyBatch down.
  paneManager.handleTranslationBlocksExtracted('pane-1', {
    sessionId,
    url: 'https://ja.example.com/article',
    blocks: [{ id: 'b1', text: 'こんにちは世界', inViewport: true }],
    totalDiscoveredBlocks: 1,
  });
  await translationService.flushPendingBatches('pane-1');
  assert.equal(translationService.getPaneState('pane-1')?.status, 'translated');
  assert.ok(
    wc.sentMessages.some((m) => m.channel === contractMod.IPC_CHANNELS.pane.translationApplyBatch),
    'expected translationApplyBatch IPC to be pushed to pane WebContents',
  );

  // 4. In-page SPA navigation preserves active translation session.
  wc.emit('did-navigate-in-page', {}, 'https://ja.example.com/article#section-2', true);
  assert.equal(translationService.getPaneState('pane-1')?.status, 'translated');

  // 5. Cross-document navigation / reload clears translation state.
  paneManager.reload('pane-1');
  assert.equal(translationService.getPaneState('pane-1')?.status, 'idle');
  assert.equal(translationService.getPaneState('pane-1')?.detectedLanguage, null);

  // 6. Closing the pane removes its translation state cleanly.
  paneManager.sync(makeBaseSnapshot({ panes: [] }), { openPaneIds: new Set() });
  assert.equal(translationService.getPaneState('pane-1'), null);

  paneManager.disposeAll();
  translationService.dispose();
});

test('executeCommandBarAction dispatches translate-page, toggle-bilingual-translation, and show-original-page', () => {
  const called: string[] = [];
  const handlers: CommandBarModule.CommandBarActionHandlers = {
    translatePage: () => called.push('translate-page'),
    toggleBilingualTranslation: () => called.push('toggle-bilingual-translation'),
    showOriginalPage: () => called.push('show-original-page'),
  };
  assert.equal(commandBarMod.executeCommandBarAction('translate-page', handlers).handled, true);
  assert.equal(commandBarMod.executeCommandBarAction('toggle-bilingual-translation', handlers).handled, true);
  assert.equal(commandBarMod.executeCommandBarAction('show-original-page', handlers).handled, true);
  assert.deepEqual(called, ['translate-page', 'toggle-bilingual-translation', 'show-original-page']);
});
