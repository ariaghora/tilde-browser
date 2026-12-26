import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import Module, { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import type * as ContractModule from '../src/shared/contract';
import type * as TopPopoverModule from '../src/main/top-popover-window';

const DESKTOP_DIR = path.resolve(import.meta.dirname, '..');
const REPO_ROOT = path.resolve(DESKTOP_DIR, '..', '..');
const SHELL_UI_DIR = path.join(REPO_ROOT, 'packages', 'ui', 'src', 'shell');

class FakeWebContents extends EventEmitter {
  destroyed = false;
  focusCalls = 0;
  sentMessages: Array<{ channel: string; args: unknown[] }> = [];

  isDestroyed(): boolean {
    return this.destroyed;
  }

  focus(): void {
    this.focusCalls += 1;
  }

  setUserAgent(_ua: string): void {}

  loadURL(_url: string): Promise<void> {
    return Promise.resolve();
  }

  loadFile(_file: string, _opts?: unknown): Promise<void> {
    return Promise.resolve();
  }

  send(channel: string, ...args: unknown[]): void {
    this.sentMessages.push({ channel, args });
  }

  close(): void {
    this.destroyed = true;
  }
}

class FakeWebContentsView {
  readonly webContents = new FakeWebContents();
  bounds: ContractModule.Rect = { x: 0, y: 0, width: 0, height: 0 };

  setBounds(rect: ContractModule.Rect): void {
    this.bounds = { ...rect };
  }

  setBackgroundColor(_color: string): void {}
}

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
    return {
      WebContentsView: FakeWebContentsView,
      app: {
        isPackaged: false,
        getPath: () => '/tmp',
        getAppPath: () => process.cwd(),
      },
    };
  }
  return originalModuleLoad.call(this, request, parent, isMain);
};

const require = createRequire(import.meta.url);
const topPopoverMod = require('../dist/main/top-popover-window.js') as typeof TopPopoverModule;

function makeBaseSnapshot(
  overrides: Partial<ContractModule.WorkspaceSnapshot> = {},
): ContractModule.WorkspaceSnapshot {
  return {
    tabBarMode: 'top',
    sidebarWidth: 220,
    windowFocused: true,
    windowSize: { width: 1440, height: 900 },
    workspaceRect: { x: 0, y: 38, width: 1440, height: 862 },
    topBarRect: { x: 0, y: 0, width: 1440, height: 38 },
    sidebarRect: { x: 0, y: 0, width: 0, height: 0 },
    activeTabId: 'tab-1',
    tabs: [
      {
        id: 'tab-1',
        title: 'Home',
        group: 'Default',
        paneCount: 1,
        isActive: true,
      },
    ],
    panes: [
      {
        id: 'pane-1',
        title: 'Example',
        url: 'https://example.com',
        rect: { x: 8, y: 46, width: 1424, height: 846 },
        headerRect: { x: 8, y: 46, width: 1424, height: 28 },
        contentRect: { x: 8, y: 74, width: 1424, height: 818 },
        isActive: true,
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
      },
    ],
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

function makeFakeHostWindow(bounds: ContractModule.Rect) {
  const children: unknown[] = [];
  return {
    children,
    isDestroyed: () => false,
    getContentBounds: () => ({ ...bounds }),
    contentView: {
      addChildView(view: unknown) {
        const idx = children.indexOf(view);
        if (idx >= 0) children.splice(idx, 1);
        children.push(view);
      },
      removeChildView(view: unknown) {
        const idx = children.indexOf(view);
        if (idx >= 0) children.splice(idx, 1);
      },
    },
  };
}

test('TopPopoverState carries synced selectedIndex and suggestions identically across contract, bridge-types, and window-manager IPC', () => {
  const contractSrc = fs.readFileSync(
    path.join(DESKTOP_DIR, 'src', 'shared', 'contract.ts'),
    'utf8',
  );
  const bridgeTypesSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'packages', 'ui', 'src', 'bridge-types.ts'),
    'utf8',
  );
  const windowManagerSrc = fs.readFileSync(
    path.join(DESKTOP_DIR, 'src', 'main', 'window-manager.ts'),
    'utf8',
  );

  for (const [label, src] of [
    ['apps/desktop/src/shared/contract.ts', contractSrc],
    ['packages/ui/src/bridge-types.ts', bridgeTypesSrc],
  ]) {
    assert.match(
      src,
      /interface TopPopoverState[\s\S]*?selectedIndex\?:\s*number;/,
      `${label} TopPopoverState must declare selectedIndex?: number`,
    );
    assert.match(
      src,
      /interface TopPopoverState[\s\S]*?suggestions\?:\s*UrlSuggestion\[\];/,
      `${label} TopPopoverState must declare suggestions?: UrlSuggestion[]`,
    );
  }

  assert.match(
    windowManagerSrc,
    /sanitizeOptionalUrlSuggestions/,
    'window-manager.ts must sanitize suggestions in openTopPopover IPC',
  );
  assert.match(
    windowManagerSrc,
    /selectedIndex\s*!==\s*undefined\s*\?\s*\{\s*selectedIndex\s*\}/,
    'window-manager.ts must forward selectedIndex in openTopPopover IPC',
  );
});

test('URL autocomplete keeps coordinator mounted across edit state and defers blur cancellation so #top-popover clicks never race-kill', () => {
  const paneHeaderSrc = fs.readFileSync(path.join(SHELL_UI_DIR, 'PaneHeader.tsx'), 'utf8');
  const floatingIslandSrc = fs.readFileSync(
    path.join(SHELL_UI_DIR, 'FloatingPaneIsland.tsx'),
    'utf8',
  );
  const coordinatorSrc = fs.readFileSync(
    path.join(SHELL_UI_DIR, 'UrlAutocompletePopover.tsx'),
    'utf8',
  );
  const topPopoverHostSrc = fs.readFileSync(
    path.join(SHELL_UI_DIR, 'TopPopoverHost.tsx'),
    'utf8',
  );

  // Both headers must defer blur cancellation when top-layer autocomplete is active
  // and pass onExternalClose so Escape / backdrop / suggestion clicks exit editing cleanly.
  for (const [name, src] of [
    ['PaneHeader.tsx', paneHeaderSrc],
    ['FloatingPaneIsland.tsx', floatingIslandSrc],
  ]) {
    assert.match(
      src,
      /onBlur=\{handleInputBlur\}/,
      `${name} must use deferred handleInputBlur instead of synchronous cancelUrl on blur`,
    );
    assert.match(
      src,
      /onExternalClose=\{\(\) => cancelUrl\(false\)\}/,
      `${name} must wire onExternalClose on UrlAutocompletePopover`,
    );
  }

  // Coordinator must sync both selectedIndex and suggestions into openTopPopover.
  assert.match(
    coordinatorSrc,
    /openTopPopover\(\{[\s\S]*?selectedIndex,[\s\S]*?suggestions,/,
    'UrlAutocompletePopover must sync selectedIndex and suggestions into #top-popover',
  );

  // TopUrlAutocompletePopover must activate on primary pointerdown (zero blur-before-click drop),
  // deduplicate against onClick, and must not render legacy footer or badge slop.
  assert.match(
    topPopoverHostSrc,
    /onPointerDown=\{\(event\)\s*=>\s*\{[\s\S]*?event\.preventDefault\(\);[\s\S]*?activateSuggestion\(item\);/,
    'TopUrlAutocompletePopover must activate suggestions on primary pointerdown',
  );
  assert.doesNotMatch(
    topPopoverHostSrc,
    /url-ac__footer/,
    'TopUrlAutocompletePopover must not render the legacy keyboard-hint footer bar',
  );
  assert.doesNotMatch(
    topPopoverHostSrc,
    /url-ac__badge/,
    'TopUrlAutocompletePopover must not render bloated pill badge capsules',
  );
});

test('TopPopoverController mounts url-autocomplete with synced suggestions & selectedIndex, updates in place, and detaches cleanly', () => {
  const hostWin = makeFakeHostWindow({ x: 0, y: 0, width: 1440, height: 900 });
  const ctrl = new topPopoverMod.TopPopoverController({
    window: hostWin as unknown as import('electron').BaseWindow,
    log: () => {},
  });

  const sampleSuggestions: ContractModule.UrlSuggestion[] = [
    {
      id: 'hist:hn',
      kind: 'history',
      title: 'Hacker News',
      url: 'https://news.ycombinator.com/',
    },
    {
      id: 'tab:yt',
      kind: 'tab',
      title: 'YouTube',
      url: 'https://www.youtube.com/',
      tabId: 'tab-yt',
    },
  ];

  const openSnap = makeBaseSnapshot({
    topPopover: {
      kind: 'url-autocomplete',
      paneId: 'pane-1',
      anchorRect: { x: 40, y: 46, width: 640, height: 22 },
      placement: 'below',
      query: 'hacker',
      selectedIndex: -1,
      suggestions: sampleSuggestions,
    },
  });

  assert.equal(ctrl.syncActiveState(openSnap), true);
  assert.equal(ctrl.isMounted(), true);
  assert.equal(hostWin.children.length, 1);
  const mountedView = ctrl.getView();
  assert.ok(mountedView);

  const wc = ctrl.getWebContents() as unknown as FakeWebContents;
  wc.emit('did-finish-load');

  // Updating selectedIndex (ArrowDown) must keep the exact same view mounted without churn.
  const arrowDownSnap = makeBaseSnapshot({
    topPopover: {
      ...openSnap.topPopover!,
      selectedIndex: 0,
    },
  });
  assert.equal(ctrl.syncActiveState(arrowDownSnap), true);
  assert.equal(ctrl.getView(), mountedView);
  assert.equal(hostWin.children.length, 1);
  assert.equal(wc.focusCalls, 0, 'url-autocomplete must never steal native focus from URL input');
  const lastPushed = wc.sentMessages.at(-1)?.args[0] as ContractModule.WorkspaceSnapshot | undefined;
  assert.equal(lastPushed?.topPopover?.selectedIndex, 0);
  assert.equal(lastPushed?.topPopover?.suggestions?.length, 2);

  // Closing url-autocomplete detaches the view cleanly.
  const closedSnap = makeBaseSnapshot({ topPopover: { kind: 'none' } });
  assert.equal(ctrl.syncActiveState(closedSnap), false);
  assert.equal(ctrl.isMounted(), false);
  assert.equal(hostWin.children.length, 0);

  ctrl.dispose();
});
