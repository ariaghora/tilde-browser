import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Module, { createRequire } from 'node:module';
import type * as ExtensionsModule from '../src/main/extensions';
import type * as BrowsingHelpersModule from '../src/main/browsing-helpers';
import type {
  ChromeBridgeExtensionMetadata,
  ChromeExtensionWindowHost,
  ChromeTabInfo,
  ChromeTabsCreateProperties,
  ChromeTabsMoveProperties,
  ChromeTabsUpdateProperties,
  ChromeWindowInfo,
  ChromeWindowsUpdateInfo,
  ElectronCookieLike,
  ElectronNotificationConstructorOptions,
} from '../src/main/extensions';

const require = createRequire(import.meta.url);
const extensionsMod = require('../dist/main/extensions/index.js') as typeof ExtensionsModule;
const browsingHelpersMod = require('../dist/main/browsing-helpers.js') as typeof BrowsingHelpersModule;

const {
  ChromeExtensionBridgeRegistry,
  ExtensionManager,
  CHROME_WINDOW_ID_CURRENT,
  CHROME_EXT_EVENT_CHANNEL,
  MACOS_SYSTEM_FONTS,
  canExtensionInjectIntoUrl,
  extractExtensionIdFromUrl,
  extractManifestCommands,
  getChromePlatformInfo,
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

test('chrome.action / browserAction / pageAction RPCs and dispatchActionClicked enforce per-extension isolation', async () => {
  const registry = new ChromeExtensionBridgeRegistry();
  const sessionA = { id: 'session-a' };
  const sessionB = { id: 'session-b' };
  const openedPopups: Array<{ extId: string; windowId?: number }> = [];

  const detachA = registry.attachSession(sessionA, { profileId: 'profile-a' });
  const detachB = registry.attachSession(sessionB, { profileId: 'profile-b' });

  const winA = new MockWindowHost({
    windowId: 10,
    profileId: 'profile-a',
    session: sessionA,
    tabs: [
      makeTab({ id: 501, windowId: 10, index: 0, active: true, highlighted: true, selected: true, url: 'https://a.test/' }),
    ],
  });
  winA.openExtensionActionPopup = (extId, windowId) => {
    openedPopups.push({ extId, windowId });
    return true;
  };
  const unregA = registry.registerWindowHost(winA);

  // Register mock extension frames for ext1 and ext2 in sessionA, and ext1 in sessionB
  const sentEvents: Array<{ target: string; event: string; args: unknown[] }> = [];
  const makeMockFrame = (target: string, url: string) => ({
    isDestroyed: () => false,
    getURL: () => url,
    once: () => undefined,
    send: (channel: string, payload: { event: string; args: unknown[] }) => {
      if (channel === CHROME_EXT_EVENT_CHANNEL) {
        sentEvents.push({ target, event: payload.event, args: payload.args });
      }
    },
  });
  const unregFrameA1 = registry.registerExtensionFrame(
    sessionA,
    makeMockFrame('a-ext1', 'chrome-extension://ext1id/popup.html') as never,
    10,
  );
  const unregFrameA2 = registry.registerExtensionFrame(
    sessionA,
    makeMockFrame('a-ext2', 'chrome-extension://ext2id/popup.html') as never,
    10,
  );
  const unregFrameB1 = registry.registerExtensionFrame(
    sessionB,
    makeMockFrame('b-ext1', 'chrome-extension://ext1id/popup.html') as never,
    null,
  );

  const caller1 = { extensionId: 'ext1id', currentWindowId: 10 };

  // Set & get badge text, colors, title, popup, icon (RGBA ImageData), enabled/disabled
  registry.dispatchRpc(sessionA, caller1, 'action.setBadgeText', [{ text: '42' }]);
  assert.equal(registry.dispatchRpc(sessionA, caller1, 'action.getBadgeText', [{}]), '42');

  registry.dispatchRpc(sessionA, caller1, 'action.setBadgeBackgroundColor', [{ color: '#0A84FF' }]);
  assert.deepEqual(
    registry.dispatchRpc(sessionA, caller1, 'action.getBadgeBackgroundColor', [{}]),
    [10, 132, 255, 255],
  );

  registry.dispatchRpc(sessionA, caller1, 'action.setBadgeTextColor', [{ color: [255, 255, 255, 255] }]);
  assert.deepEqual(
    registry.dispatchRpc(sessionA, caller1, 'action.getBadgeTextColor', [{}]),
    [255, 255, 255, 255],
  );

  registry.dispatchRpc(sessionA, caller1, 'action.setTitle', [{ title: 'Dynamic Tooltip' }]);
  assert.equal(registry.dispatchRpc(sessionA, caller1, 'action.getTitle', [{}]), 'Dynamic Tooltip');

  registry.dispatchRpc(sessionA, caller1, 'action.setPopup', [{ popup: 'alt/popup.html' }]);
  assert.equal(registry.dispatchRpc(sessionA, caller1, 'action.getPopup', [{}]), 'alt/popup.html');

  // MV2 browserAction and pageAction aliases
  registry.dispatchRpc(sessionA, caller1, 'browserAction.setBadgeText', [{ text: '7', tabId: 501 }]);
  assert.equal(
    registry.dispatchRpc(sessionA, caller1, 'browserAction.getBadgeText', [{ tabId: 501 }]),
    '7',
  );
  registry.dispatchRpc(sessionA, caller1, 'pageAction.hide', [501]);
  assert.equal(registry.dispatchRpc(sessionA, caller1, 'pageAction.isShown', [{ tabId: 501 }]), false);
  registry.dispatchRpc(sessionA, caller1, 'pageAction.show', [501]);
  assert.equal(registry.dispatchRpc(sessionA, caller1, 'action.isEnabled', [501]), true);

  // setIcon with RGBA ImageData
  registry.dispatchRpc(sessionA, caller1, 'action.setIcon', [
    { imageData: { width: 1, height: 1, data: new Uint8Array([255, 0, 0, 255]) } },
  ]);
  const effective = registry.getActionStore(sessionA)?.getEffectiveState('ext1id');
  assert.ok(effective?.iconDataUrl.startsWith('data:image/png;base64,'));

  // action.openPopup invokes host adapter callback
  await registry.dispatchRpc(sessionA, caller1, 'action.openPopup', [{}]);
  assert.deepEqual(openedPopups, [{ extId: 'ext1id', windowId: 10 }]);

  // dispatchActionClicked reaches ONLY ext1 in sessionA (not ext2 in sessionA, not ext1 in sessionB)
  registry.dispatchActionClicked(sessionA, 'ext1id');
  const a1Events = sentEvents.filter((e) => e.target === 'a-ext1').map((e) => e.event);
  assert.deepEqual(a1Events, ['action.onClicked', 'browserAction.onClicked', 'pageAction.onClicked']);
  assert.equal((sentEvents[0]!.args[0] as ChromeTabInfo).id, 501);
  assert.equal(sentEvents.filter((e) => e.target === 'a-ext2').length, 0);
  assert.equal(sentEvents.filter((e) => e.target === 'b-ext1').length, 0);

  unregFrameA1();
  unregFrameA2();
  unregFrameB1();
  unregA();
  detachA();
  detachB();
});

test('ExtensionManager overlays live ChromeActionStateStore mutations and emits immediate change events', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tilde-ext-action-test-'));
  try {
    const dataDir = path.join(tmpRoot, 'data');
    const extDir = path.join(tmpRoot, 'sample-ext');
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(
      path.join(extDir, 'manifest.json'),
      JSON.stringify({
        manifest_version: 3,
        name: 'Badge Extension',
        version: '1.0.0',
        action: {
          default_title: 'Default Title',
          default_popup: 'popup.html',
        },
      }),
    );
    fs.writeFileSync(path.join(extDir, 'popup.html'), '<html></html>');

    const fakeSession = {
      extensions: {
        loadExtension: async (extPath: string) => ({
          id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          name: 'Badge Extension',
          version: '1.0.0',
          path: extPath,
          url: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/',
        }),
        removeExtension: () => undefined,
        getAllExtensions: () => [],
        on: () => undefined,
        off: () => undefined,
      },
    };

    const changes: Array<{ reason?: string; badgeText?: string; hasPopup?: boolean; enabled?: boolean }> = [];
    const manager = new ExtensionManager({
      dataDir,
      session: fakeSession,
      log: () => undefined,
      onChange: (list, change) => {
        const item = list[0];
        changes.push({
          reason: change?.reason,
          badgeText: item?.badge?.text,
          hasPopup: item?.hasPopup,
          enabled: item?.enabled,
        });
      },
    });

    await manager.initialize();
    const loaded = await manager.loadExtension(extDir);
    assert.equal(loaded.id, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    assert.equal(loaded.actionTitle, 'Default Title');
    assert.equal(loaded.hasPopup, true);
    assert.equal(loaded.badge, undefined);

    // Mutate action state via the bridge registry (which shares ExtensionManager's actionStore)
    const caller = { extensionId: loaded.id, currentWindowId: null };
    extensionsMod.chromeExtensionBridgeRegistry.dispatchRpc(fakeSession, caller, 'action.setBadgeText', [
      { text: '99' },
    ]);
    extensionsMod.chromeExtensionBridgeRegistry.dispatchRpc(
      fakeSession,
      caller,
      'action.setBadgeBackgroundColor',
      [{ color: '#FF3B30' }],
    );
    extensionsMod.chromeExtensionBridgeRegistry.dispatchRpc(fakeSession, caller, 'action.setTitle', [
      { title: '99 Alerts' },
    ]);
    extensionsMod.chromeExtensionBridgeRegistry.dispatchRpc(fakeSession, caller, 'action.setPopup', [
      { popup: '' },
    ]);
    extensionsMod.chromeExtensionBridgeRegistry.dispatchRpc(fakeSession, caller, 'action.setIcon', [
      { imageData: { width: 1, height: 1, data: [0, 128, 255, 255] } },
    ]);
    extensionsMod.chromeExtensionBridgeRegistry.dispatchRpc(fakeSession, caller, 'action.disable', []);

    const updated = manager.listExtensions()[0]!;
    assert.deepEqual(updated.badge, { text: '99', backgroundColor: '#ff3b30' });
    assert.equal(updated.actionTitle, '99 Alerts');
    assert.equal(updated.hasPopup, false);
    assert.equal(updated.defaultPopup, undefined);
    assert.ok(updated.iconDataUrl?.startsWith('data:image/png;base64,'));
    assert.equal(updated.enabled, false);
    assert.ok(changes.some((c) => c.reason === 'action-state' && c.badgeText === '99'));

    // Disabling extension clears dynamic state cleanly
    await manager.toggleEnabled(loaded.id, false);
    assert.equal(manager.getExtension(loaded.id)?.badge, undefined);

    manager.dispose();
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('expanded chrome.tabs RPCs and strict executeScript / insertCSS permission enforcement', async () => {
  const registry = new ChromeExtensionBridgeRegistry();
  const session = { id: 'tabs-ext-session' };

  const metaByExt = new Map<string, ChromeBridgeExtensionMetadata>([
    [
      'ext-host-only',
      {
        id: 'ext-host-only',
        name: 'Host Only',
        permissions: ['tabs'],
        hostPermissions: ['https://allowed.example/*'],
        optionsPage: 'options.html',
        allowFileAccess: false,
      },
    ],
    [
      'ext-activetab',
      {
        id: 'ext-activetab',
        name: 'Active Tab',
        permissions: ['activeTab', 'scripting'],
        hostPermissions: [],
        allowFileAccess: false,
      },
    ],
    [
      'ext-file-ok',
      {
        id: 'ext-file-ok',
        name: 'File Permitted',
        permissions: [],
        hostPermissions: ['file:///*'],
        allowFileAccess: true,
      },
    ],
  ]);

  const detach = registry.attachSession(session, {
    profileId: 'default',
    getExtensionInfo: (extId) => metaByExt.get(extId) ?? null,
  });

  const actionsLog: string[] = [];
  let zoom = 1.0;
  const fakeWc = {
    isDestroyed: () => false,
    getZoomFactor: () => zoom,
    setZoomFactor: (f: number) => {
      zoom = f;
    },
    capturePage: async () => ({
      toPNG: () => Buffer.from('PNG_BYTES'),
      toJPEG: (q: number) => Buffer.from(`JPEG_${q}`),
    }),
    insertCSS: async (css: string) => {
      actionsLog.push(`insertCSS:${css}`);
      return `css-key-${actionsLog.length}`;
    },
    removeInsertedCSS: async (key: string) => {
      actionsLog.push(`removeCSS:${key}`);
    },
    executeJavaScript: async (code: string) => {
      actionsLog.push(`execJS:${code}`);
      return 'EVAL_OK';
    },
    navigationHistory: {
      canGoBack: () => true,
      goBack: () => actionsLog.push('goBack'),
      canGoForward: () => true,
      goForward: () => actionsLog.push('goForward'),
    },
  };

  const win = new MockWindowHost({
    windowId: 1,
    profileId: 'default',
    session,
    tabs: [
      makeTab({ id: 11, windowId: 1, index: 0, active: true, highlighted: true, selected: true, url: 'https://allowed.example/page' }),
      makeTab({ id: 12, windowId: 1, index: 1, active: false, url: 'https://blocked.example/secret' }),
      makeTab({ id: 13, windowId: 1, index: 2, active: false, url: 'devtools://pane/1' }),
      makeTab({ id: 14, windowId: 1, index: 3, active: false, url: 'chrome-extension://ext-host-only/popup.html' }),
      makeTab({ id: 15, windowId: 1, index: 4, active: false, url: 'file:///Users/test/doc.html' }),
    ],
  });
  win.getTabWebContents = () => fakeWc as never;
  win.moveChromeTab = (tabId: number, moveProps: ChromeTabsMoveProperties) => {
    const found = win.tabs.find((t) => t.id === tabId);
    if (!found) return null;
    found.index = moveProps.index;
    return { ...found };
  };
  const unreg = registry.registerWindowHost(win);

  const callerHost = { extensionId: 'ext-host-only', currentWindowId: 1, senderTabId: 11 };
  const callerActive = { extensionId: 'ext-activetab', currentWindowId: 1 };
  const callerFile = { extensionId: 'ext-file-ok', currentWindowId: 1 };

  // goBack / goForward / duplicate / move / getCurrent / highlight / discard / getZoom / setZoom
  registry.dispatchRpc(session, callerHost, 'tabs.goBack', [11]);
  registry.dispatchRpc(session, callerHost, 'tabs.goForward', [11]);
  assert.deepEqual(actionsLog.slice(0, 2), ['goBack', 'goForward']);

  const dup = registry.dispatchRpc(session, callerHost, 'tabs.duplicate', [11]) as ChromeTabInfo;
  assert.equal(dup.url, 'https://allowed.example/page');
  assert.notEqual(dup.id, 11);

  const moved = registry.dispatchRpc(session, callerHost, 'tabs.move', [12, { index: 0 }]) as ChromeTabInfo;
  assert.equal(moved.id, 12);
  assert.equal(moved.index, 0);

  const current = registry.dispatchRpc(session, callerHost, 'tabs.getCurrent', []) as ChromeTabInfo;
  assert.equal(current.id, 11);
  assert.equal(
    registry.dispatchRpc(session, { extensionId: 'ext-host-only', currentWindowId: 1 }, 'tabs.getCurrent', []),
    undefined,
  );

  const highlightedWin = registry.dispatchRpc(session, callerHost, 'tabs.highlight', [{ tabs: 0 }]) as ChromeWindowInfo;
  assert.equal(highlightedWin.id, 1);

  const discarded = registry.dispatchRpc(session, callerHost, 'tabs.discard', [12]) as ChromeTabInfo;
  assert.equal(discarded.discarded, true);

  registry.dispatchRpc(session, callerHost, 'tabs.setZoom', [11, 1.5]);
  assert.equal(registry.dispatchRpc(session, callerHost, 'tabs.getZoom', [11]), 1.5);
  registry.dispatchRpc(session, callerHost, 'tabs.setZoom', [11, 0]);
  assert.equal(registry.dispatchRpc(session, callerHost, 'tabs.getZoom', [11]), 1.0);

  // captureVisibleTab PNG & JPEG
  const pngDataUrl = (await registry.dispatchRpc(session, callerHost, 'tabs.captureVisibleTab', [1, { format: 'png' }])) as string;
  assert.equal(pngDataUrl, `data:image/png;base64,${Buffer.from('PNG_BYTES').toString('base64')}`);
  const jpegDataUrl = (await registry.dispatchRpc(session, callerHost, 'tabs.captureVisibleTab', [1, { format: 'jpeg', quality: 80 }])) as string;
  assert.equal(jpegDataUrl, `data:image/jpeg;base64,${Buffer.from('JPEG_80').toString('base64')}`);

  // Permitted executeScript + insertCSS + removeCSS on allowed host
  const execRes = await registry.dispatchRpc(session, callerHost, 'tabs.executeScript', [11, { code: '1+1' }]);
  assert.deepEqual(execRes, ['EVAL_OK']);
  await registry.dispatchRpc(session, callerHost, 'tabs.insertCSS', [11, { code: 'body{color:red}' }]);
  await registry.dispatchRpc(session, callerHost, 'tabs.removeCSS', [11, { code: 'body{color:red}' }]);
  assert.ok(actionsLog.includes('insertCSS:body{color:red}'));
  assert.ok(actionsLog.some((entry) => entry.startsWith('removeCSS:css-key-')));

  // Strict permission denials: unauthorized host, devtools://, chrome-extension://, file:// without permission
  assert.throws(() => registry.dispatchRpc(session, callerHost, 'tabs.executeScript', [12, { code: 'x' }]));
  assert.throws(() => registry.dispatchRpc(session, callerHost, 'tabs.executeScript', [13, { code: 'x' }]));
  assert.throws(() => registry.dispatchRpc(session, callerHost, 'tabs.executeScript', [14, { code: 'x' }]));
  assert.throws(() => registry.dispatchRpc(session, callerHost, 'tabs.executeScript', [15, { code: 'x' }]));

  // activeTab allows active tab (11) when active, rejects inactive tab (12)
  win.updateChromeTab(11, { active: true });
  const activeRes = await registry.dispatchRpc(session, callerActive, 'tabs.executeScript', [11, { code: 'ok()' }]);
  assert.deepEqual(activeRes, ['EVAL_OK']);
  assert.throws(() => registry.dispatchRpc(session, callerActive, 'tabs.executeScript', [12, { code: 'no()' }]));

  // file:// allowed ONLY when allowFileAccess + matching file:// host permission are explicitly granted
  const fileRes = await registry.dispatchRpc(session, callerFile, 'tabs.executeScript', [15, { code: 'fileOk()' }]);
  assert.deepEqual(fileRes, ['EVAL_OK']);
  assert.equal(canExtensionInjectIntoUrl('devtools://pane/1', metaByExt.get('ext-file-ok')).allowed, false);
  assert.equal(canExtensionInjectIntoUrl('chrome-extension://abc/x.html', metaByExt.get('ext-file-ok')).allowed, false);

  // runtime.openOptionsPage & runtime.getPlatformInfo
  registry.dispatchRpc(session, callerHost, 'runtime.openOptionsPage', []);
  assert.ok(win.tabs.some((t) => t.url === 'chrome-extension://ext-host-only/options.html'));
  const platform = registry.dispatchRpc(session, callerHost, 'runtime.getPlatformInfo', []);
  assert.deepEqual(platform, getChromePlatformInfo());
  assert.equal((platform as { os: string }).os, 'mac');

  unreg();
  detach();
});

test('chrome.contextMenus integrates with buildPaneContextMenuTemplate and dispatches onClicked to exact extension & profile', () => {
  const registry = new ChromeExtensionBridgeRegistry();
  const session = { id: 'ctx-session' };
  const detach = registry.attachSession(session, {
    profileId: 'default',
    getExtensionInfo: (extId) =>
      extId === 'ext-reader' ? { id: extId, name: 'Reader Tools' } : { id: extId, name: 'Other Ext' },
  });

  const win = new MockWindowHost({
    windowId: 7,
    profileId: 'default',
    session,
    tabs: [makeTab({ id: 77, windowId: 7, index: 0, active: true, url: 'https://news.test/story' })],
  });
  const unreg = registry.registerWindowHost(win);

  const received: Array<{ ext: string; event: string; args: unknown[] }> = [];
  const registerFrame = (ext: string) =>
    registry.registerExtensionFrame(
      session,
      {
        isDestroyed: () => false,
        getURL: () => `chrome-extension://${ext}/bg.html`,
        once: () => undefined,
        send: (_ch: string, payload: { event: string; args: unknown[] }) => {
          received.push({ ext, event: payload.event, args: payload.args });
        },
      } as never,
      7,
    );
  const unregF1 = registerFrame('ext-reader');
  const unregF2 = registerFrame('ext-other');

  const caller = { extensionId: 'ext-reader', currentWindowId: 7 };
  registry.dispatchRpc(session, caller, 'contextMenus.create', [
    { id: 'search-sel', title: 'Search "%s"', contexts: ['selection'] },
  ]);
  registry.dispatchRpc(session, caller, 'contextMenus.create', [
    { id: 'toggle-dark', type: 'checkbox', title: 'Dark Mode', checked: false, contexts: ['selection'] },
  ]);

  const cmRegistry = registry.getContextMenusRegistry(session)!;
  const resolvedItems = cmRegistry.getMenuItemsForContext({
    pageUrl: 'https://news.test/story',
    selectionText: 'Tilde Browser',
  });

  const template = browsingHelpersMod.buildPaneContextMenuTemplate(
    {
      linkURL: '',
      mediaType: 'none',
      srcURL: '',
      isEditable: false,
      selectionText: 'Tilde Browser',
      x: 10,
      y: 20,
    },
    {
      canGoBack: false,
      canGoForward: false,
      openLinkInSplitRight: () => undefined,
      openLinkInSplitBelow: () => undefined,
      openLinkInNewTab: () => undefined,
      copyText: () => undefined,
      saveImage: () => undefined,
      copyImageAt: () => undefined,
      goBack: () => undefined,
      goForward: () => undefined,
      reload: () => undefined,
      inspectElement: () => undefined,
      extensionMenuItems: resolvedItems,
      onExtensionMenuItemClick: (extId, info) => {
        registry.dispatchContextMenuClicked(session, extId, info, registry.findTabById(session, 77));
      },
    },
  );

  // Two top-level items from ext-reader group into a 'Reader Tools' submenu after a divider
  const extSubmenu = template.find((item) => item.label === 'Reader Tools');
  assert.ok(extSubmenu && Array.isArray(extSubmenu.submenu));
  const extSubmenuIndex = template.indexOf(extSubmenu);
  assert.equal(template[extSubmenuIndex - 1]?.type, 'separator');

  const searchItem = extSubmenu.submenu.find((i) => i.label === 'Search "Tilde Browser"');
  const checkboxItem = extSubmenu.submenu.find((i) => i.label === 'Dark Mode');
  assert.ok(searchItem);
  assert.equal(checkboxItem?.type, 'checkbox');
  assert.equal(checkboxItem?.checked, false);

  // Clicking toggles checkbox and dispatches contextMenus.onClicked ONLY to ext-reader with tab 77
  checkboxItem?.click?.(undefined as never, undefined, undefined as never);
  assert.equal(received.length, 1);
  assert.equal(received[0]!.ext, 'ext-reader');
  assert.equal(received[0]!.event, 'contextMenus.onClicked');
  const [clickInfo, clickTab] = received[0]!.args as [
    { menuItemId: string; wasChecked: boolean; checked: boolean; selectionText: string },
    ChromeTabInfo,
  ];
  assert.equal(clickInfo.menuItemId, 'toggle-dark');
  assert.equal(clickInfo.wasChecked, false);
  assert.equal(clickInfo.checked, true);
  assert.equal(clickInfo.selectionText, 'Tilde Browser');
  assert.equal(clickTab.id, 77);

  unregF1();
  unregF2();
  unreg();
  detach();
});

test('chrome.cookies, chrome.webNavigation, and chrome.notifications wire cleanly with profile isolation and cleanup', async () => {
  const registry = new ChromeExtensionBridgeRegistry();

  // In-memory mock Electron cookies adapter
  const storedCookies: ElectronCookieLike[] = [];
  let cookieChangedListener: ((ev: unknown, cookie: ElectronCookieLike, cause: string, removed: boolean) => void) | null = null;
  const mockCookies = {
    get: async (filter: { name?: string }) =>
      storedCookies.filter((c) => !filter.name || c.name === filter.name),
    set: async (details: { url: string; name?: string; value?: string; path?: string }) => {
      const host = new URL(details.url).hostname;
      const entry: ElectronCookieLike = {
        name: details.name ?? '',
        value: details.value ?? '',
        domain: host,
        hostOnly: true,
        path: details.path ?? '/',
        secure: details.url.startsWith('https:'),
        httpOnly: false,
        session: true,
        sameSite: 'lax',
      };
      storedCookies.push(entry);
      cookieChangedListener?.({}, entry, 'explicit', false);
    },
    remove: async (_url: string, name: string) => {
      const idx = storedCookies.findIndex((c) => c.name === name);
      if (idx >= 0) {
        const [removed] = storedCookies.splice(idx, 1);
        cookieChangedListener?.({}, removed!, 'explicit', true);
      }
    },
    on: (_ev: 'changed', fn: typeof cookieChangedListener) => {
      cookieChangedListener = fn;
    },
    off: () => {
      cookieChangedListener = null;
    },
  };

  // Mock native Notification constructor
  const spawnedNotifications: Array<{
    opts: ElectronNotificationConstructorOptions;
    listeners: Map<string, () => void>;
  }> = [];
  class FakeNotification {
    private readonly listeners = new Map<string, () => void>();
    constructor(opts: ElectronNotificationConstructorOptions) {
      spawnedNotifications.push({ opts, listeners: this.listeners });
    }
    show(): void {}
    close(): void {
      this.listeners.get('close')?.();
    }
    on(event: 'click' | 'close' | 'show', fn: () => void): void {
      this.listeners.set(event, fn);
    }
    off(event: 'click' | 'close' | 'show'): void {
      this.listeners.delete(event);
    }
  }

  const session = { id: 'full-runtime-session', cookies: mockCookies };
  const detach = registry.attachSession(session, {
    profileId: 'default',
    NotificationCtor: FakeNotification,
  });

  const win = new MockWindowHost({
    windowId: 5,
    profileId: 'default',
    session,
    tabs: [makeTab({ id: 91, windowId: 5, index: 0, active: true, url: 'https://app.test/' })],
  });
  const unreg = registry.registerWindowHost(win);

  const frameEvents: Array<{ ext: string; event: string; args: unknown[] }> = [];
  const unregF1 = registry.registerExtensionFrame(
    session,
    {
      isDestroyed: () => false,
      getURL: () => 'chrome-extension://ext-alpha/bg.html',
      once: () => undefined,
      send: (_ch: string, payload: { event: string; args: unknown[] }) => {
        frameEvents.push({ ext: 'ext-alpha', event: payload.event, args: payload.args });
      },
    } as never,
    5,
  );
  const unregF2 = registry.registerExtensionFrame(
    session,
    {
      isDestroyed: () => false,
      getURL: () => 'chrome-extension://ext-beta/bg.html',
      once: () => undefined,
      send: (_ch: string, payload: { event: string; args: unknown[] }) => {
        frameEvents.push({ ext: 'ext-beta', event: payload.event, args: payload.args });
      },
    } as never,
    5,
  );

  const callerAlpha = { extensionId: 'ext-alpha', currentWindowId: 5 };

  // 1. chrome.cookies
  await registry.dispatchRpc(session, callerAlpha, 'cookies.set', [
    { url: 'https://app.test/', name: 'sid', value: 'xyz' },
  ]);
  const gotCookie = (await registry.dispatchRpc(session, callerAlpha, 'cookies.get', [
    { url: 'https://app.test/', name: 'sid' },
  ])) as { name: string; value: string };
  assert.equal(gotCookie.value, 'xyz');
  const stores = (await registry.dispatchRpc(session, callerAlpha, 'cookies.getAllCookieStores', [])) as Array<{
    id: string;
    tabIds: number[];
  }>;
  assert.deepEqual(stores, [{ id: '0', tabIds: [91] }]);
  assert.ok(frameEvents.some((e) => e.event === 'cookies.onChanged'));

  // 2. chrome.webNavigation via handleWebNavigationEvent
  registry.handleWebNavigationEvent(session, {
    kind: 'did-navigate',
    tabId: 91,
    url: 'https://app.test/dashboard',
    isMainFrame: true,
  });
  registry.handleWebNavigationEvent(session, {
    kind: 'did-finish-load',
    tabId: 91,
    url: 'https://app.test/dashboard',
    isMainFrame: true,
  });
  const frame0 = registry.dispatchRpc(session, callerAlpha, 'webNavigation.getFrame', [
    { tabId: 91, frameId: 0 },
  ]) as { url: string; frameId: number };
  assert.equal(frame0.url, 'https://app.test/dashboard');
  const allFrames = registry.dispatchRpc(session, callerAlpha, 'webNavigation.getAllFrames', [
    { tabId: 91 },
  ]) as Array<{ frameId: number }>;
  assert.equal(allFrames.length, 1);
  assert.ok(frameEvents.some((e) => e.event === 'webNavigation.onCommitted'));
  assert.ok(frameEvents.some((e) => e.event === 'webNavigation.onCompleted'));

  // 3. chrome.notifications (strictly scoped to ext-alpha)
  const notifId = registry.dispatchRpc(session, callerAlpha, 'notifications.create', [
    'n1',
    { type: 'basic', title: 'Hello', message: 'World' },
  ]) as string;
  assert.equal(notifId, 'n1');
  assert.deepEqual(registry.dispatchRpc(session, callerAlpha, 'notifications.getAll', []), { n1: true });
  assert.equal(
    registry.dispatchRpc(session, callerAlpha, 'notifications.update', ['n1', { message: 'Updated' }]),
    true,
  );
  // Clicking native notification delivers notifications.onClicked ONLY to ext-alpha (not ext-beta)
  spawnedNotifications[spawnedNotifications.length - 1]!.listeners.get('click')?.();
  assert.equal(
    frameEvents.filter((e) => e.ext === 'ext-alpha' && e.event === 'notifications.onClicked').length,
    1,
  );
  assert.equal(
    frameEvents.filter((e) => e.ext === 'ext-beta' && e.event === 'notifications.onClicked').length,
    0,
  );
  assert.equal(registry.dispatchRpc(session, callerAlpha, 'notifications.clear', ['n1']), true);

  // Cleanup on tab close and session detach
  registry.clearTabState(session, 91);
  assert.equal(registry.dispatchRpc(session, callerAlpha, 'webNavigation.getAllFrames', [{ tabId: 91 }]), null);

  unregF1();
  unregF2();
  unreg();
  detach();
  assert.equal(cookieChangedListener, null);
});

test('extension-api-preload exposes full MV3/MV2 APIs with callback+Promise support and preserves native Chromium APIs', async () => {
  const moduleInternals = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const originalLoad = moduleInternals._load;

  const invokedRpcs: Array<{ method: string; args: unknown[] }> = [];
  let eventHandler: ((ev: unknown, payload: unknown) => void) | null = null;

  const nativeSendMessage = () => 'native-runtime-sendMessage';
  const nativeTabsSendMessage = () => 'native-tabs-sendMessage';
  const nativeTabsConnect = () => 'native-tabs-connect';
  const nativeStorage = { local: { get: () => 'native-storage' } };
  const nativeScripting = { executeScript: () => 'native-scripting' };
  const nativeAlarms = { create: () => 'native-alarms' };
  const nativePermissions = { contains: () => 'native-permissions' };
  const nativeI18n = { getMessage: () => 'native-i18n' };

  const fakeChrome: Record<string, unknown> = {
    runtime: { id: 'testext123', getURL: (p: string) => `chrome-extension://testext123/${p}`, sendMessage: nativeSendMessage },
    storage: nativeStorage,
    scripting: nativeScripting,
    alarms: nativeAlarms,
    permissions: nativePermissions,
    i18n: nativeI18n,
    tabs: { sendMessage: nativeTabsSendMessage, connect: nativeTabsConnect },
  };

  const g = globalThis as unknown as Record<string, unknown>;
  const prevChrome = g.chrome;
  const prevBridge = g.__tildeChromeExtBridge__;
  g.chrome = fakeChrome;

  moduleInternals._load = (request: string, parent: unknown, isMain: boolean) => {
    if (request === 'electron') {
      return {
        contextBridge: {
          executeInMainWorld: ({ func }: { func: () => unknown }) => func(),
          exposeInMainWorld: (key: string, value: unknown) => {
            g[key] = value;
          },
        },
        ipcRenderer: {
          on: (_channel: string, listener: (ev: unknown, payload: unknown) => void) => {
            eventHandler = listener;
          },
          invoke: async (_channel: string, method: string, args: unknown[]) => {
            invokedRpcs.push({ method, args });
            if (method === 'action.getBadgeText') return '5';
            if (method === 'runtime.getPlatformInfo') return { os: 'mac', arch: 'arm64', nacl_arch: 'arm64' };
            if (method === 'cookies.get') return { name: 'a', value: 'b' };
            if (method === 'tabs.getZoom') throw new Error('Simulated RPC error');
            if (method === 'notifications.create') return args[0] ?? 'auto-notif';
            return undefined;
          },
        },
      };
    }
    return originalLoad(request, parent, isMain);
  };

  try {
    const preloadPath = require.resolve('../dist/preload/extension-api-preload.js');
    delete require.cache[preloadPath];
    require(preloadPath);

    const chromeAny = fakeChrome as Record<string, Record<string, unknown>>;

    // 1. Native Chromium APIs preserved untouched
    assert.equal(chromeAny.runtime.sendMessage, nativeSendMessage);
    assert.equal(chromeAny.storage, nativeStorage);
    assert.equal(chromeAny.scripting, nativeScripting);
    assert.equal(chromeAny.alarms, nativeAlarms);
    assert.equal(chromeAny.permissions, nativePermissions);
    assert.equal(chromeAny.i18n, nativeI18n);
    assert.equal(chromeAny.tabs.sendMessage, nativeTabsSendMessage);
    assert.equal(chromeAny.tabs.connect, nativeTabsConnect);

    // 2. Promise-style calls
    assert.equal(await (chromeAny.action.getBadgeText as (d: unknown) => Promise<string>)({}), '5');
    assert.deepEqual(await (chromeAny.runtime.getPlatformInfo as () => Promise<unknown>)(), {
      os: 'mac',
      arch: 'arm64',
      nacl_arch: 'arm64',
    });
    assert.deepEqual(
      await (chromeAny.cookies.get as (d: unknown) => Promise<unknown>)({ url: 'https://a.test', name: 'a' }),
      { name: 'a', value: 'b' },
    );
    assert.equal(
      await (chromeAny.notifications.create as (opts: unknown) => Promise<string>)({ title: 'Hi' }),
      'auto-notif',
    );

    // 3. Callback-style with chrome.runtime.lastError propagation on failure
    const capturedLastError = await new Promise<string | undefined>((resolve) => {
      (chromeAny.tabs.getZoom as (cb: () => void) => void)(() => {
        const le = (chromeAny.runtime.lastError as { message?: string } | undefined)?.message;
        resolve(le);
      });
    });
    assert.equal(capturedLastError, 'Simulated RPC error');
    assert.equal(chromeAny.runtime.lastError, undefined);

    // 4. Synchronous chrome.contextMenus.create ID return + onclick dispatch
    let inlineClicked = false;
    const createdId = (chromeAny.contextMenus.create as (props: Record<string, unknown>) => string)({
      title: 'Quick Action',
      onclick: () => {
        inlineClicked = true;
      },
    });
    assert.equal(typeof createdId, 'string');
    eventHandler?.({}, { event: 'contextMenus.onClicked', args: [{ menuItemId: createdId }, { id: 1 }] });
    assert.equal(inlineClicked, true);

    // 5. chrome.webNavigation URL filter support + MV2 browserAction / pageAction
    const matchedUrls: string[] = [];
    (
      chromeAny.webNavigation.onCommitted as {
        addListener(fn: (d: { url: string }) => void, filter?: unknown): void;
      }
    ).addListener(
      (d) => matchedUrls.push(d.url),
      { url: [{ hostEquals: 'allowed.test' }] },
    );
    eventHandler?.({}, { event: 'webNavigation.onCommitted', args: [{ url: 'https://blocked.test/x' }] });
    eventHandler?.({}, { event: 'webNavigation.onCommitted', args: [{ url: 'https://allowed.test/y' }] });
    assert.deepEqual(matchedUrls, ['https://allowed.test/y']);

    assert.equal(typeof chromeAny.browserAction.setBadgeText, 'function');
    assert.equal(typeof chromeAny.pageAction.show, 'function');
    assert.equal(typeof chromeAny.pageAction.hide, 'function');
    assert.equal(typeof chromeAny.tabs.captureVisibleTab, 'function');
    assert.equal(typeof chromeAny.tabs.executeScript, 'function');
    assert.equal(typeof chromeAny.runtime.openOptionsPage, 'function');
    assert.ok(invokedRpcs.some((r) => r.method === 'contextMenus.create'));
  } finally {
    moduleInternals._load = originalLoad;
    if (prevChrome === undefined) delete g.chrome;
    else g.chrome = prevChrome;
    if (prevBridge === undefined) delete g.__tildeChromeExtBridge__;
    else g.__tildeChromeExtBridge__ = prevBridge;
  }
});
