import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type * as ExtensionsModule from '../src/main/extensions';
import type {
  ChromeExtensionWindowHost,
  ChromeTabInfo,
  ChromeTabsCreateProperties,
  ChromeTabsUpdateProperties,
  ChromeWindowInfo,
  ChromeWindowsUpdateInfo,
} from '../src/main/extensions';

const require = createRequire(import.meta.url);
const extensionsMod = require('../dist/main/extensions/index.js') as typeof ExtensionsModule;

const {
  ChromeExtensionBridgeRegistry,
  CHROME_WINDOW_ID_CURRENT,
  MACOS_SYSTEM_FONTS,
  extractExtensionIdFromUrl,
  extractManifestCommands,
  manifestHasServiceWorker,
  matchesChromeTabQuery,
  matchesChromeUrlPattern,
  normalizeTabIds,
} = extensionsMod;

function makeTab(overrides: Partial<ChromeTabInfo> & { id: number; windowId: number }): ChromeTabInfo {
  return {
    index: 0,
    active: false,
    highlighted: false,
    selected: false,
    pinned: false,
    audible: false,
    discarded: false,
    autoDiscardable: true,
    mutedInfo: { muted: false, reason: 'user' },
    incognito: false,
    status: 'complete',
    url: 'https://example.com/',
    title: 'Example',
    groupId: -1,
    ...overrides,
  };
}

class MockWindowHost implements ChromeExtensionWindowHost {
  readonly windowId: number;
  readonly profileId: string;
  private readonly browsingSession: unknown;
  destroyed = false;
  focusedCalls = 0;
  closedCalls = 0;
  reloadedTabs: Array<{ tabId: number; bypassCache: boolean }> = [];
  tabs: ChromeTabInfo[];
  private nextTabId: number;

  constructor(options: {
    windowId: number;
    profileId: string;
    session: unknown;
    tabs: ChromeTabInfo[];
    nextTabId?: number;
  }) {
    this.windowId = options.windowId;
    this.profileId = options.profileId;
    this.browsingSession = options.session;
    this.tabs = options.tabs;
    this.nextTabId = options.nextTabId ?? options.windowId * 100 + 50;
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  getBrowsingSession(): unknown {
    return this.browsingSession;
  }

  getChromeTabs(): ChromeTabInfo[] {
    return this.tabs.map((t) => ({ ...t, mutedInfo: { ...t.mutedInfo } }));
  }

  getChromeWindowInfo(populate: boolean, focused: boolean): ChromeWindowInfo {
    return {
      id: this.windowId,
      focused,
      left: 100,
      top: 80,
      width: 1280,
      height: 800,
      ...(populate ? { tabs: this.getChromeTabs() } : {}),
      incognito: false,
      type: 'normal',
      state: 'normal',
      alwaysOnTop: false,
    };
  }

  createChromeTab(props: ChromeTabsCreateProperties): ChromeTabInfo | null {
    const id = this.nextTabId++;
    const active = props.active !== false;
    if (active) {
      for (const tab of this.tabs) {
        tab.active = false;
        tab.highlighted = false;
        tab.selected = false;
      }
    }
    const created = makeTab({
      id,
      windowId: this.windowId,
      index: this.tabs.length,
      active,
      highlighted: active,
      selected: active,
      url: props.url ?? 'about:blank',
      title: props.url ?? 'New Tab',
    });
    this.tabs.push(created);
    return { ...created };
  }

  updateChromeTab(tabId: number, props: ChromeTabsUpdateProperties): ChromeTabInfo | null {
    const target = this.tabs.find((t) => t.id === tabId);
    if (!target) return null;
    if (typeof props.url === 'string') target.url = props.url;
    if (typeof props.muted === 'boolean') target.mutedInfo = { muted: props.muted, reason: 'user' };
    if (props.active === true || props.highlighted === true || props.selected === true) {
      for (const tab of this.tabs) {
        const isTarget = tab.id === tabId;
        tab.active = isTarget;
        tab.highlighted = isTarget;
        tab.selected = isTarget;
      }
    }
    return { ...target, mutedInfo: { ...target.mutedInfo } };
  }

  removeChromeTab(tabId: number): boolean {
    const before = this.tabs.length;
    this.tabs = this.tabs.filter((t) => t.id !== tabId);
    return this.tabs.length < before;
  }

  reloadChromeTab(tabId: number, bypassCache = false): boolean {
    if (!this.tabs.some((t) => t.id === tabId)) return false;
    this.reloadedTabs.push({ tabId, bypassCache });
    return true;
  }

  focusChromeWindow(): void {
    this.focusedCalls += 1;
  }

  updateChromeWindow(updateInfo: ChromeWindowsUpdateInfo): ChromeWindowInfo {
    if (updateInfo.focused) this.focusedCalls += 1;
    return this.getChromeWindowInfo(false, Boolean(updateInfo.focused));
  }

  closeChromeWindow(): void {
    this.closedCalls += 1;
    this.destroyed = true;
  }
}

test('extractExtensionIdFromUrl extracts chrome-extension IDs and rejects other schemes', () => {
  assert.equal(
    extractExtensionIdFromUrl('chrome-extension://eimadpbcbfnmbkopoojfekhnkhdbieeh/ui/popup/index.html'),
    'eimadpbcbfnmbkopoojfekhnkhdbieeh',
  );
  assert.equal(extractExtensionIdFromUrl('https://example.com/popup.html'), null);
  assert.equal(extractExtensionIdFromUrl('devtools://pane/pane-1'), null);
  assert.equal(extractExtensionIdFromUrl('file:///tmp/index.html'), null);
  assert.equal(extractExtensionIdFromUrl(undefined), null);
});

test('normalizeTabIds deduplicates and filters non-positive integers', () => {
  assert.deepEqual(normalizeTabIds(7), [7]);
  assert.deepEqual(normalizeTabIds([3, 7, 3, -1, 0, 'bad', 2.5, 9]), [3, 7, 9]);
  assert.deepEqual(normalizeTabIds(null), []);
});

test('matchesChromeUrlPattern supports <all_urls>, wildcard schemes, subdomains, and paths', () => {
  assert.equal(matchesChromeUrlPattern('https://docs.example.com/a/b?x=1', '<all_urls>'), true);
  assert.equal(matchesChromeUrlPattern('https://docs.example.com/a/b', '*://*.example.com/*'), true);
  assert.equal(matchesChromeUrlPattern('http://example.com/', '*://*.example.com/*'), true);
  assert.equal(matchesChromeUrlPattern('https://notexample.com/', '*://*.example.com/*'), false);
  assert.equal(matchesChromeUrlPattern('file:///etc/hosts', '*://*/*'), false);
  assert.equal(matchesChromeUrlPattern('http://127.0.0.1:8080/alpha?ext=1', 'http://127.0.0.1/*'), true);
  assert.equal(matchesChromeUrlPattern('https://example.com/settings', 'https://example.com/admin*'), false);
});

test('matchesChromeTabQuery filters active, currentWindow, lastFocusedWindow, windowType, and url', () => {
  const activeTab = makeTab({
    id: 10,
    windowId: 1,
    active: true,
    highlighted: true,
    selected: true,
    url: 'https://news.ycombinator.com/',
    title: 'Hacker News',
    pinned: true,
  });
  const bgTab = makeTab({
    id: 11,
    windowId: 1,
    active: false,
    url: 'https://github.com/tilde',
    title: 'GitHub',
  });
  const otherWinTab = makeTab({
    id: 20,
    windowId: 2,
    active: true,
    highlighted: true,
    selected: true,
    url: 'https://developer.mozilla.org/',
    title: 'MDN',
  });

  const ctx = { currentWindowId: 1, lastFocusedWindowId: 2, windowType: 'normal' as const };
  assert.equal(matchesChromeTabQuery(activeTab, { active: true, currentWindow: true }, ctx), true);
  assert.equal(matchesChromeTabQuery(bgTab, { active: true, currentWindow: true }, ctx), false);
  assert.equal(matchesChromeTabQuery(otherWinTab, { active: true, currentWindow: true }, ctx), false);
  assert.equal(
    matchesChromeTabQuery(otherWinTab, { active: true, lastFocusedWindow: true, windowType: 'normal' }, ctx),
    true,
  );
  assert.equal(matchesChromeTabQuery(activeTab, { active: true, windowType: 'app' }, ctx), false);
  assert.equal(matchesChromeTabQuery(activeTab, { windowId: CHROME_WINDOW_ID_CURRENT }, ctx), true);
  assert.equal(matchesChromeTabQuery(activeTab, { pinned: true, url: '*://*.ycombinator.com/*' }, ctx), true);
  assert.equal(matchesChromeTabQuery(bgTab, { title: '*Hub' }, ctx), true);
});

test('extractManifestCommands and manifestHasServiceWorker parse MV3 manifests cleanly', () => {
  const raw = {
    manifest_version: 3,
    background: { service_worker: 'background/index.js' },
    commands: {
      toggle: {
        suggested_key: { default: 'Alt+Shift+D', mac: 'Command+Shift+D' },
        description: '__MSG_toggle__',
      },
      addSite: {
        suggested_key: { default: 'Alt+Shift+A' },
        description: 'Toggle site',
      },
    },
  };
  assert.equal(manifestHasServiceWorker(raw), true);
  assert.equal(manifestHasServiceWorker({ manifest_version: 2, background: { scripts: ['bg.js'] } }), false);

  const cmds = extractManifestCommands(raw, (v) => (v === '__MSG_toggle__' ? 'Toggle Dark Mode' : v));
  assert.deepEqual(cmds, [
    { name: 'toggle', description: 'Toggle Dark Mode', shortcut: 'Command+Shift+D' },
    { name: 'addSite', description: 'Toggle site', shortcut: 'Alt+Shift+A' },
  ]);
});

test('ChromeExtensionBridgeRegistry enforces strict per-profile isolation and routes tabs/windows RPCs', () => {
  const registry = new ChromeExtensionBridgeRegistry();
  const personalSession = { id: 'personal-session' };
  const workSession = { id: 'work-session' };

  const detachPersonal = registry.attachSession(personalSession, {
    profileId: 'default',
    getExtensionCommands: (extId) =>
      extId === 'darkreader-id' ? [{ name: 'toggle', description: 'Toggle', shortcut: 'Alt+Shift+D' }] : [],
  });
  const detachWork = registry.attachSession(workSession, { profileId: 'work' });

  const personalWin1 = new MockWindowHost({
    windowId: 1,
    profileId: 'default',
    session: personalSession,
    tabs: [
      makeTab({ id: 101, windowId: 1, index: 0, active: true, highlighted: true, selected: true, url: 'https://personal-one.test/' }),
      makeTab({ id: 102, windowId: 1, index: 1, active: false, url: 'https://personal-two.test/' }),
    ],
  });
  const personalWin2 = new MockWindowHost({
    windowId: 2,
    profileId: 'default',
    session: personalSession,
    tabs: [
      makeTab({ id: 201, windowId: 2, index: 0, active: true, highlighted: true, selected: true, url: 'https://personal-win2.test/' }),
    ],
  });
  const workWin = new MockWindowHost({
    windowId: 3,
    profileId: 'work',
    session: workSession,
    tabs: [
      makeTab({ id: 301, windowId: 3, index: 0, active: true, highlighted: true, selected: true, url: 'https://work-secret.test/' }),
    ],
  });

  const unreg1 = registry.registerWindowHost(personalWin1);
  const unreg2 = registry.registerWindowHost(personalWin2);
  const unreg3 = registry.registerWindowHost(workWin);
  registry.setWindowFocused(personalWin2.windowId);

  // Dark Reader-style query from service worker in personal profile targets personalWin2 (last focused).
  const activePersonal = registry.dispatchRpc(
    personalSession,
    { extensionId: 'darkreader-id', currentWindowId: null },
    'tabs.query',
    [{ active: true, lastFocusedWindow: true, windowType: 'normal' }],
  ) as ChromeTabInfo[];
  assert.equal(activePersonal.length, 1);
  assert.equal(activePersonal[0].id, 201);
  assert.equal(activePersonal[0].url, 'https://personal-win2.test/');

  // Popup opened on personalWin1 uses currentWindowId=1 so currentWindow:true targets personalWin1!
  const popupCurrent = registry.dispatchRpc(
    personalSession,
    { extensionId: 'darkreader-id', currentWindowId: 1 },
    'tabs.query',
    [{ active: true, currentWindow: true }],
  ) as ChromeTabInfo[];
  assert.equal(popupCurrent.length, 1);
  assert.equal(popupCurrent[0].id, 101);

  // Strict per-profile isolation: personal session NEVER sees workWin (301), and vice versa.
  const allPersonal = registry.dispatchRpc(
    personalSession,
    { extensionId: 'darkreader-id', currentWindowId: null },
    'tabs.query',
    [{}],
  ) as ChromeTabInfo[];
  assert.deepEqual(allPersonal.map((t) => t.id).sort(), [101, 102, 201]);

  const allWork = registry.dispatchRpc(
    workSession,
    { extensionId: 'other-ext', currentWindowId: null },
    'tabs.query',
    [{}],
  ) as ChromeTabInfo[];
  assert.deepEqual(allWork.map((t) => t.id), [301]);

  // Personal session cannot get or update work tab 301.
  assert.throws(() =>
    registry.dispatchRpc(personalSession, { extensionId: 'darkreader-id', currentWindowId: null }, 'tabs.get', [301]),
  );

  // tabs.create, tabs.update, tabs.reload, tabs.remove work cleanly within the caller's profile.
  const created = registry.dispatchRpc(
    personalSession,
    { extensionId: 'darkreader-id', currentWindowId: 1 },
    'tabs.create',
    [{ url: 'https://created.test/' }],
  ) as ChromeTabInfo;
  assert.equal(created.windowId, 1);
  assert.equal(created.url, 'https://created.test/');
  assert.equal(created.active, true);

  const updated = registry.dispatchRpc(
    personalSession,
    { extensionId: 'darkreader-id', currentWindowId: 1 },
    'tabs.update',
    [102, { active: true, muted: true }],
  ) as ChromeTabInfo;
  assert.equal(updated.id, 102);
  assert.equal(updated.active, true);
  assert.equal(updated.mutedInfo.muted, true);

  registry.dispatchRpc(
    personalSession,
    { extensionId: 'darkreader-id', currentWindowId: 1 },
    'tabs.reload',
    [102, { bypassCache: true }],
  );
  assert.deepEqual(personalWin1.reloadedTabs, [{ tabId: 102, bypassCache: true }]);

  registry.dispatchRpc(
    personalSession,
    { extensionId: 'darkreader-id', currentWindowId: 1 },
    'tabs.remove',
    [created.id],
  );
  assert.equal(personalWin1.tabs.some((t) => t.id === created.id), false);

  // windows.getAll({ populate: true }), extension.*, commands.getAll, fontSettings.getFontList
  const wins = registry.dispatchRpc(
    personalSession,
    { extensionId: 'darkreader-id', currentWindowId: null },
    'windows.getAll',
    [{ populate: true }],
  ) as ChromeWindowInfo[];
  assert.equal(wins.length, 2);
  assert.equal(wins.some((w) => w.id === 3), false);

  assert.equal(
    registry.dispatchRpc(personalSession, { extensionId: 'darkreader-id', currentWindowId: null }, 'extension.isAllowedFileSchemeAccess', []),
    true,
  );
  assert.equal(
    registry.dispatchRpc(personalSession, { extensionId: 'darkreader-id', currentWindowId: null }, 'extension.isAllowedIncognitoAccess', []),
    false,
  );
  const commands = registry.dispatchRpc(
    personalSession,
    { extensionId: 'darkreader-id', currentWindowId: null },
    'commands.getAll',
    [],
  );
  assert.deepEqual(commands, [{ name: 'toggle', description: 'Toggle', shortcut: 'Alt+Shift+D' }]);
  const fonts = registry.dispatchRpc(
    personalSession,
    { extensionId: 'darkreader-id', currentWindowId: null },
    'fontSettings.getFontList',
    [],
  ) as unknown[];
  assert.equal(fonts.length, MACOS_SYSTEM_FONTS.length);

  unreg1();
  unreg2();
  unreg3();
  detachPersonal();
  detachWork();
});

test('ChromeExtensionBridgeRegistry refuses to attach to the isolated shell session partition', () => {
  const registry = new ChromeExtensionBridgeRegistry();
  let preloadRegistered = false;
  const fakeShellSession = {
    getStoragePath: () => '/Users/test/Library/Application Support/Tilde/Partitions/tilde-shell',
    registerPreloadScript: () => {
      preloadRegistered = true;
      return 'should-not-happen';
    },
  };
  const detach = registry.attachSession(fakeShellSession, { log: () => undefined });
  assert.equal(preloadRegistered, false);
  detach();
});
