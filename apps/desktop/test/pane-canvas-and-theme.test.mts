import test from 'node:test';
import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import type * as PaneViewManagerModule from '../src/main/pane-view-manager';
import type * as WindowGlassModule from '../src/main/window-glass';
import type * as CommandBarModule from '../src/main/command-bar-window';
import type * as PopupHostModule from '../src/main/extensions/popup-host';
import type * as ContractModule from '../src/shared/contract';

// ---------------------------------------------------------------------------
// Minimal Electron stub for pure-Node unit tests
// ---------------------------------------------------------------------------

class FakeWebContents extends EventEmitter {
  destroyed = false;
  lastUrl = '';
  sentMessages: Array<{ channel: string; args: unknown[] }> = [];
  executedScripts: string[] = [];
  session = {};

  isDestroyed(): boolean {
    return this.destroyed;
  }

  isFocused(): boolean {
    return false;
  }

  focus(): void {}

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

  setWindowOpenHandler(_handler: unknown): void {}

  loadURL(url: string): Promise<void> {
    this.lastUrl = url;
    return Promise.resolve();
  }

  loadFile(filePath: string): Promise<void> {
    this.lastUrl = `file://${filePath}`;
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
  bounds = { x: 0, y: 0, width: 0, height: 0 };
  backgroundColor = '';
  backgroundColorHistory: string[] = [];
  borderRadius = 0;
  visible = true;

  setBounds(bounds: { x: number; y: number; width: number; height: number }): void {
    this.bounds = { ...bounds };
  }

  setBackgroundColor(color: string): void {
    this.backgroundColor = color;
    this.backgroundColorHistory.push(color);
  }

  setBorderRadius(radius: number): void {
    this.borderRadius = radius;
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
  }
}

const electronMock = {
  WebContentsView: FakeWebContentsView,
  Menu: { buildFromTemplate: () => ({ popup: () => {} }) },
  clipboard: { writeText: () => {} },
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
const paneViewMod = require('../dist/main/pane-view-manager.js') as typeof PaneViewManagerModule;
const windowGlassMod = require('../dist/main/window-glass.js') as typeof WindowGlassModule;
const commandBarMod = require('../dist/main/command-bar-window.js') as typeof CommandBarModule;
const popupHostMod = require('../dist/main/extensions/popup-host.js') as typeof PopupHostModule;
const contractMod = require('../dist/shared/contract.js') as typeof ContractModule;
moduleInternals._load = originalModuleLoad;

const {
  WEB_PAGE_BASE_BACKGROUND_COLOR,
  PaneViewManager,
  makeDevToolsPaneUrl,
  resolveBlankPaneBackgroundColor,
  resolveDevToolsBackgroundColor,
  resolvePaneViewBackgroundColor,
} = paneViewMod;

function makePane(id: string, url: string): ContractModule.PaneSnapshot {
  return {
    id,
    url,
    title: id,
    isLoading: false,
    canGoBack: false,
    canGoForward: false,
    isAudible: false,
    isMuted: false,
    isActive: true,
    rect: { x: 8, y: 44, width: 700, height: 840 },
    headerRect: { x: 8, y: 44, width: 700, height: 28 },
    contentRect: { x: 8, y: 72, width: 700, height: 812 },
    reservesTrafficLights: false,
  };
}

function makeSnapshot(panes: ContractModule.PaneSnapshot[]): ContractModule.WorkspaceSnapshot {
  return {
    tabBarMode: 'top',
    sidebarWidth: 220,
    windowFocused: true,
    windowSize: { width: 1440, height: 900 },
    workspaceRect: { x: 0, y: 40, width: 1440, height: 860 },
    topBarRect: { x: 0, y: 0, width: 1440, height: 40 },
    sidebarRect: { x: 0, y: 0, width: 0, height: 0 },
    tabs: [
      {
        id: 'tab-1',
        title: 'Tab 1',
        isActive: true,
        paneCount: panes.length,
        floatingCount: 0,
        isAudible: false,
        isMuted: false,
      },
    ],
    activeTabId: 'tab-1',
    activePaneId: panes[0]?.id ?? '',
    panes,
    floatingPanes: [],
    paneHeaderAutoHide: false,
    dragActive: false,
    commandBarOpen: false,
    findInPage: null,
  };
}

// ---------------------------------------------------------------------------
// 1. Pure helper matrix: resolvePaneViewBackgroundColor
// ---------------------------------------------------------------------------

test('resolvePaneViewBackgroundColor returns #ffffff for all real web URLs in both dark and light themes', () => {
  assert.equal(WEB_PAGE_BASE_BACKGROUND_COLOR, '#ffffff');

  const webUrls = [
    'https://news.ycombinator.com',
    'https://news.ycombinator.com/news',
    'http://example.com',
    'file:///Users/test/plain.txt',
    'data:text/html,<h1>Hello</h1>',
    'data:text/plain,plain-text',
    'chrome-extension://abcdefghijklmnop/popup.html',
    'view-source:https://news.ycombinator.com',
  ];

  for (const url of webUrls) {
    assert.equal(
      resolvePaneViewBackgroundColor(url, 'dark'),
      '#ffffff',
      `expected white base canvas in dark mode for ${url}`,
    );
    assert.equal(
      resolvePaneViewBackgroundColor(url, 'light'),
      '#ffffff',
      `expected white base canvas in light mode for ${url}`,
    );
  }
});

test('resolvePaneViewBackgroundColor returns theme-matched --color-island for about:blank and empty URLs', () => {
  assert.equal(resolveBlankPaneBackgroundColor('dark'), '#16171a');
  assert.equal(resolveBlankPaneBackgroundColor('light'), '#f7f7f9');

  for (const blankUrl of ['', '   ', 'about:blank', 'ABOUT:BLANK', '  about:blank  ']) {
    assert.equal(resolvePaneViewBackgroundColor(blankUrl, 'dark'), '#16171a');
    assert.equal(resolvePaneViewBackgroundColor(blankUrl, 'light'), '#f7f7f9');
  }
});

test('resolvePaneViewBackgroundColor returns theme-matched DevTools backdrop for DevTools hosts', () => {
  assert.equal(resolveDevToolsBackgroundColor('dark'), '#1e1f22');
  assert.equal(resolveDevToolsBackgroundColor('light'), '#f7f7f9');

  const dtUrl = makeDevToolsPaneUrl('pane-1');
  assert.equal(resolvePaneViewBackgroundColor(dtUrl, 'dark'), '#1e1f22');
  assert.equal(resolvePaneViewBackgroundColor(dtUrl, 'light'), '#f7f7f9');
  assert.equal(resolvePaneViewBackgroundColor('about:blank', 'dark', true), '#1e1f22');
  assert.equal(resolvePaneViewBackgroundColor('about:blank', 'light', true), '#f7f7f9');
});

// ---------------------------------------------------------------------------
// 2. PaneViewManager live navigation & setTheme transitions
// ---------------------------------------------------------------------------

test('PaneViewManager switches blank pane to #ffffff before loading HN and updates only blank/DevTools panes on setTheme', () => {
  const children: FakeWebContentsView[] = [];
  const contentView = {
    children,
    addChildView(v: FakeWebContentsView) {
      const idx = children.indexOf(v);
      if (idx >= 0) children.splice(idx, 1);
      children.push(v);
    },
    removeChildView(v: FakeWebContentsView) {
      const idx = children.indexOf(v);
      if (idx >= 0) children.splice(idx, 1);
    },
  };

  const manager = new PaneViewManager({
    contentView: contentView as unknown as import('electron').BaseWindow['contentView'],
    userAgent: 'TestChrome/130',
    resolvedTheme: 'dark',
    callbacks: {
      onMetadata: () => {},
      onRequestNewTab: () => {},
      onFocus: () => {},
    },
    log: () => {},
  });

  try {
    const openIds = new Set(['pane-blank', 'pane-hn', 'pane-dt']);

    // 1. Create blank pane, HN pane, and DevTools companion pane in dark mode
    manager.sync(
      makeSnapshot([
        makePane('pane-blank', 'about:blank'),
        makePane('pane-hn', 'about:blank'),
        makePane('pane-dt', makeDevToolsPaneUrl('pane-hn')),
      ]),
      { openPaneIds: openIds },
    );

    const blankView = manager.getView('pane-blank') as unknown as FakeWebContentsView;
    const hnView = manager.getView('pane-hn') as unknown as FakeWebContentsView;
    const dtView = manager.getView('pane-dt') as unknown as FakeWebContentsView;

    assert.equal(blankView.backgroundColor, '#16171a');
    assert.equal(hnView.backgroundColor, '#16171a');
    assert.equal(dtView.backgroundColor, '#1e1f22');

    // 2. Navigate pane-hn from about:blank -> https://news.ycombinator.com
    manager.sync(
      makeSnapshot([
        makePane('pane-blank', 'about:blank'),
        makePane('pane-hn', 'https://news.ycombinator.com'),
        makePane('pane-dt', makeDevToolsPaneUrl('pane-hn')),
      ]),
      { openPaneIds: openIds },
    );
    assert.equal(hnView.backgroundColor, '#ffffff');
    assert.equal(blankView.backgroundColor, '#16171a');

    // 3. Switch theme dark -> light: updates blank & DevTools panes, leaves HN untouched
    const hnHistoryCountBeforeTheme = hnView.backgroundColorHistory.length;
    manager.setTheme('light');
    assert.equal(manager.getTheme(), 'light');
    assert.equal(blankView.backgroundColor, '#f7f7f9');
    assert.equal(dtView.backgroundColor, '#f7f7f9');
    assert.equal(hnView.backgroundColor, '#ffffff');
    assert.equal(
      hnView.backgroundColorHistory.length,
      hnHistoryCountBeforeTheme,
      'setTheme must not touch loaded real web page views',
    );

    // 4. In-view did-start-navigation / did-navigate transitions update background color too
    blankView.webContents.emit('did-start-navigation', {}, 'https://example.org/plain.txt', false, true);
    assert.equal(blankView.backgroundColor, '#ffffff');

    blankView.webContents.emit('did-navigate', {}, 'about:blank');
    assert.equal(blankView.backgroundColor, '#f7f7f9');

    // 5. Switch back to dark -> restores dark blank & DevTools backgrounds
    manager.setTheme('dark');
    assert.equal(blankView.backgroundColor, '#16171a');
    assert.equal(dtView.backgroundColor, '#1e1f22');
    assert.equal(hnView.backgroundColor, '#ffffff');
  } finally {
    manager.disposeAll();
  }
});

// ---------------------------------------------------------------------------
// 3. window-glass.ts opaque background & syncWindowGlassTheme + popup-host + command-bar
// ---------------------------------------------------------------------------

test('window-glass resolves dark/light opaque backgrounds and syncs opaque windows cleanly', () => {
  assert.equal(windowGlassMod.resolveOpaqueWindowBackground('dark'), '#08090b');
  assert.equal(windowGlassMod.resolveOpaqueWindowBackground('light'), '#e3e4e8');

  const prevGlass = process.env.TILDE_WINDOW_GLASS;
  process.env.TILDE_WINDOW_GLASS = 'off';
  try {
    const darkPlan = windowGlassMod.planWindowGlass(() => {}, 'dark');
    assert.equal(darkPlan.backend, 'opaque');
    assert.equal(darkPlan.windowOptions.backgroundColor, '#08090b');

    const lightPlan = windowGlassMod.planWindowGlass(() => {}, 'light');
    assert.equal(lightPlan.backend, 'opaque');
    assert.equal(lightPlan.windowOptions.backgroundColor, '#e3e4e8');
  } finally {
    if (prevGlass === undefined) delete process.env.TILDE_WINDOW_GLASS;
    else process.env.TILDE_WINDOW_GLASS = prevGlass;
  }

  const applied: string[] = [];
  const fakeWin = {
    isDestroyed: () => false,
    setBackgroundColor: (color: string) => applied.push(color),
  } as unknown as import('electron').BaseWindow;

  windowGlassMod.syncWindowGlassTheme(fakeWin, 'opaque', 'light');
  windowGlassMod.syncWindowGlassTheme(fakeWin, 'opaque', 'dark');
  windowGlassMod.syncWindowGlassTheme(fakeWin, 'vibrancy', 'light');
  windowGlassMod.syncWindowGlassTheme(fakeWin, 'liquid-glass', 'light');
  assert.deepEqual(applied, ['#e3e4e8', '#08090b']);
});

test('ExtensionPopupHost uses white standard web canvas background and CommandBarController propagates resolvedTheme', () => {
  assert.equal(popupHostMod.EXTENSION_POPUP_BACKGROUND_COLOR, '#ffffff');

  const fakeWin = {
    isDestroyed: () => false,
    getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    contentView: {
      addChildView: () => {},
      removeChildView: () => {},
    },
  } as unknown as import('electron').BaseWindow;

  const cmd = new commandBarMod.CommandBarController({
    window: fakeWin,
    preloadPath: '/tmp/command-preload.js',
    userAgent: 'TestChrome/130',
    resolvedTheme: 'dark',
    log: () => {},
  });

  const view = cmd.getView() as unknown as FakeWebContentsView;
  view.webContents.emit('did-finish-load');

  const snap = makeSnapshot([makePane('pane-1', 'https://news.ycombinator.com')]);
  cmd.open(snap, []);
  assert.equal(cmd.getState(snap, []).resolvedTheme, 'dark');

  cmd.setTheme('light');
  const lastMsg = view.webContents.sentMessages.at(-1);
  assert.equal(lastMsg?.channel, contractMod.IPC_CHANNELS.command.stateChanged);
  assert.equal((lastMsg?.args[0] as ContractModule.CommandBarSnapshot)?.resolvedTheme, 'light');
  assert.equal((lastMsg?.args[0] as ContractModule.CommandBarSnapshot)?.workspace.resolvedTheme, 'light');

  cmd.dispose();
});
