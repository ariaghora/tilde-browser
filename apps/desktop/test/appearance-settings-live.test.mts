import test from 'node:test';
import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import type * as PaneViewManagerModule from '../src/main/pane-view-manager';
import type * as ContractModule from '../src/shared/contract';

class FakeWebContents extends EventEmitter {
  destroyed = false;
  lastUrl = '';
  zoomLevel = 0;
  zoomLevelHistory: number[] = [];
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

  setZoomLevel(level: number): void {
    this.zoomLevel = level;
    this.zoomLevelHistory.push(level);
  }

  setWindowOpenHandler(_handler: unknown): void {}

  loadURL(url: string): Promise<void> {
    this.lastUrl = url;
    return Promise.resolve();
  }

  loadFile(filePath: string): Promise<void> {
    this.lastUrl = `file://${filePath}`;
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

class FakeWebContentsView {
  readonly webContents = new FakeWebContents();
  bounds = { x: 0, y: 0, width: 0, height: 0 };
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
moduleInternals._load = originalModuleLoad;

const { PaneViewManager, zoomFactorToLevel } = paneViewMod;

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
    paneHeaderAutoHide: true,
    dragActive: false,
    commandBarOpen: false,
    gutters: [],
    findInPage: null,
  };
}

test('PaneViewManager applies initial defaultZoomFactor, updates live panes on setDefaultZoomFactor, preserves manual zoom overrides, and resets to default', () => {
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
    userAgent: 'TestUA',
    defaultZoomFactor: 1.1,
    callbacks: {
      onMetadata: () => {},
      onRequestNewTab: () => {},
      onRequestSplit: () => {},
      onFocus: () => {},
    },
    log: () => {},
  });

  const paneA = makePane('pane-a', 'https://example.com/a');
  const paneB = makePane('pane-b', 'https://example.com/b');
  manager.sync(makeSnapshot([paneA, paneB]), {
    openPaneIds: new Set(['pane-a', 'pane-b']),
  });

  const wcA = manager.getWebContents('pane-a') as unknown as FakeWebContents;
  const wcB = manager.getWebContents('pane-b') as unknown as FakeWebContents;

  // 1. New panes inherit initial defaultZoomFactor (1.1).
  assert.equal(manager.getDefaultZoomFactor(), 1.1);
  assert.equal(manager.getZoomFactor('pane-a'), 1.1);
  assert.equal(manager.getZoomFactor('pane-b'), 1.1);
  assert.ok(Math.abs(wcA.zoomLevel - zoomFactorToLevel(1.1)) < 1e-6);
  assert.ok(Math.abs(wcB.zoomLevel - zoomFactorToLevel(1.1)) < 1e-6);

  // 2. Manual zoom override on pane-b stays preserved when defaultZoomFactor changes.
  manager.setZoomFactor('pane-b', 1.75);
  assert.equal(manager.getZoomFactor('pane-b'), 1.75);

  const changed = manager.setDefaultZoomFactor(1.25);
  assert.equal(changed, true);
  assert.equal(manager.getDefaultZoomFactor(), 1.25);
  assert.equal(manager.getZoomFactor('pane-a'), 1.25);
  assert.ok(Math.abs(wcA.zoomLevel - zoomFactorToLevel(1.25)) < 1e-6);
  // pane-b kept its manual 1.75 override.
  assert.equal(manager.getZoomFactor('pane-b'), 1.75);

  // 3. Resetting pane-b returns it to the configured defaultZoomFactor (1.25).
  manager.resetZoom('pane-b');
  assert.equal(manager.getZoomFactor('pane-b'), 1.25);
  assert.ok(Math.abs(wcB.zoomLevel - zoomFactorToLevel(1.25)) < 1e-6);

  // 4. Subsequent default zoom reset to 1.0 updates BOTH panes immediately.
  manager.setDefaultZoomFactor(1.0);
  assert.equal(manager.getZoomFactor('pane-a'), 1.0);
  assert.equal(manager.getZoomFactor('pane-b'), 1.0);
  assert.equal(wcA.zoomLevel, 0);
  assert.equal(wcB.zoomLevel, 0);

  manager.disposeAll();
});
