import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';

import type * as ActionStoreMod from '../src/main/extensions/chrome-action-store';
import type * as ContextMenusMod from '../src/main/extensions/chrome-context-menus';
import type * as CookiesBridgeMod from '../src/main/extensions/chrome-cookies-bridge';
import type * as WebNavMod from '../src/main/extensions/chrome-web-navigation';
import type * as NotificationsMod from '../src/main/extensions/chrome-notifications';
import type {
  ElectronCookieLike,
  ElectronCookiesFilterLike,
  ElectronCookiesLike,
  ElectronCookiesSetDetailsLike,
} from '../src/main/extensions/chrome-cookies-bridge';
import type {
  ElectronNotificationConstructorOptions,
  ElectronNotificationLike,
} from '../src/main/extensions/chrome-notifications';

const require = createRequire(import.meta.url);
const actionStoreMod = require('../dist/main/extensions/chrome-action-store.js') as typeof ActionStoreMod;
const contextMenusMod = require('../dist/main/extensions/chrome-context-menus.js') as typeof ContextMenusMod;
const cookiesBridgeMod = require('../dist/main/extensions/chrome-cookies-bridge.js') as typeof CookiesBridgeMod;
const webNavMod = require('../dist/main/extensions/chrome-web-navigation.js') as typeof WebNavMod;
const notificationsMod = require('../dist/main/extensions/chrome-notifications.js') as typeof NotificationsMod;

const {
  ChromeActionStateStore,
  normalizeChromeActionColor,
  colorStringToChromeRgba,
  normalizeActionPopupPath,
} = actionStoreMod;
const { ChromeContextMenusRegistry } = contextMenusMod;
const {
  ChromeCookiesBridge,
  normalizeElectronSameSiteToChrome,
  normalizeChromeSameSiteToElectron,
  normalizeElectronCookieChangeCause,
} = cookiesBridgeMod;
const { ChromeWebNavigationTracker } = webNavMod;
const { ChromeNotificationsBridge } = notificationsMod;

const EXT_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const EXT_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

// Minimal valid 1x1 transparent PNG
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

function createTempExtensionDir(): { root: string; extDir: string; cleanup: () => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tilde-ext-apis-'));
  const extDir = path.join(root, 'ext');
  fs.mkdirSync(path.join(extDir, 'icons'), { recursive: true });
  fs.writeFileSync(path.join(extDir, 'icons', 'icon16.png'), TINY_PNG);
  fs.writeFileSync(path.join(extDir, 'icons', 'icon32.png'), TINY_PNG);
  fs.writeFileSync(path.join(root, 'outside-secret.png'), TINY_PNG);
  return {
    root,
    extDir,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

// ===========================================================================
// 1. ChromeActionStateStore
// ===========================================================================

test('ChromeActionStateStore: normalizes CSS colors and [r,g,b,a] arrays cleanly', () => {
  assert.equal(normalizeChromeActionColor('#F0A'), '#ff00aa');
  assert.equal(normalizeChromeActionColor('#FF00AA'), '#ff00aa');
  assert.equal(normalizeChromeActionColor('#ff00aaff'), '#ff00aa');
  assert.equal(normalizeChromeActionColor('#ff00aa80'), 'rgba(255, 0, 170, 0.502)');
  assert.equal(normalizeChromeActionColor([255, 0, 128, 255]), '#ff0080');
  assert.equal(normalizeChromeActionColor([10, 20, 30, 0]), 'rgba(10, 20, 30, 0)');
  assert.equal(normalizeChromeActionColor([0, 128, 255, 128]), 'rgba(0, 128, 255, 0.502)');
  assert.equal(normalizeChromeActionColor('rgb(17, 34, 51)'), '#112233');
  assert.equal(normalizeChromeActionColor('rgba(17, 34, 51, 0.5)'), 'rgba(17, 34, 51, 0.502)');
  assert.equal(normalizeChromeActionColor('red'), '#ff0000');
  assert.equal(normalizeChromeActionColor('transparent'), 'rgba(0, 0, 0, 0)');
  assert.equal(normalizeChromeActionColor(''), '');

  assert.deepEqual(colorStringToChromeRgba('#ff0080'), [255, 0, 128, 255]);
  assert.deepEqual(colorStringToChromeRgba('rgba(10, 20, 30, 0.5)'), [10, 20, 30, 128]);
  assert.deepEqual(colorStringToChromeRgba(''), [0, 0, 0, 0]);

  assert.throws(() => normalizeChromeActionColor([255, 0, 0] as unknown as number[]), /4 numbers/);
  assert.throws(() => normalizeChromeActionColor('not a valid color!'), /Invalid Chrome action color/);
});

test('ChromeActionStateStore: rejects isolated shell partition', () => {
  assert.throws(
    () => new ChromeActionStateStore({ profileId: 'tilde-shell' }),
    /isolated shell partition/,
  );
});

test('ChromeActionStateStore: global defaults vs per-tab overrides, badge snapshot, and cleanup', () => {
  const store = new ChromeActionStateStore({ profileId: 'profile-1' });
  const events: ActionStoreMod.ChromeActionStateChangeEvent[] = [];
  const unsubscribe = store.subscribe((ev) => events.push(ev));

  store.setExtensionDefaults(EXT_A, {
    actionTitle: 'Manifest Default Title',
    defaultPopup: 'popup.html',
    iconDataUrl: 'data:image/png;base64,DEFAULT',
  });

  // Initial defaults
  const initial = store.getEffectiveState(EXT_A);
  assert.equal(initial.badgeText, '');
  assert.equal(initial.badge, undefined);
  assert.equal(initial.actionTitle, 'Manifest Default Title');
  assert.equal(initial.defaultPopup, 'popup.html');
  assert.equal(initial.iconDataUrl, 'data:image/png;base64,DEFAULT');
  assert.equal(initial.actionEnabled, true);

  // Global updates
  store.setBadgeText(EXT_A, { text: '12' });
  store.setBadgeBackgroundColor(EXT_A, { color: [220, 38, 38, 255] });
  store.setBadgeTextColor(EXT_A, { color: '#fff' });
  store.setTitle(EXT_A, { title: 'Global Title' });

  const globalState = store.getEffectiveState(EXT_A);
  assert.equal(store.getBadgeText(EXT_A), '12');
  assert.equal(store.getBadgeBackgroundColor(EXT_A), '#dc2626');
  assert.equal(store.getBadgeTextColor(EXT_A), '#ffffff');
  assert.deepEqual(globalState.badge, {
    text: '12',
    backgroundColor: '#dc2626',
    textColor: '#ffffff',
  });

  // Tab 10 inherits global state
  assert.equal(store.getBadgeText(EXT_A, { tabId: 10 }), '12');
  assert.equal(store.getTitle(EXT_A, { tabId: 10 }), 'Global Title');

  // Tab 10 overrides badge, color, popup, enabled
  store.setBadgeText(EXT_A, { text: '99+', tabId: 10 });
  store.setBadgeBackgroundColor(EXT_A, { color: 'rgba(10, 132, 255, 0.5)', tabId: 10 });
  store.setTitle(EXT_A, { title: 'Tab 10 Title', tabId: 10 });
  store.setPopup(EXT_A, { popup: `chrome-extension://${EXT_A}/alt/popup.html?tab=10`, tabId: 10 });
  store.disable(EXT_A, 10);

  const tab10 = store.getEffectiveState(EXT_A, 10);
  assert.equal(tab10.badgeText, '99+');
  assert.equal(tab10.badgeBackgroundColor, 'rgba(10, 132, 255, 0.502)');
  assert.equal(tab10.badgeTextColor, '#ffffff'); // inherited from global
  assert.equal(tab10.actionTitle, 'Tab 10 Title');
  assert.equal(tab10.defaultPopup, 'alt/popup.html?tab=10');
  assert.equal(tab10.actionEnabled, false);
  assert.equal(store.isEnabled(EXT_A, 10), false);
  assert.equal(store.isEnabled(EXT_A, 20), true);

  // Tab 20 explicitly clears badge to '' (must override non-empty global badge)
  store.setBadgeText(EXT_A, { text: '', tabId: 20 });
  const tab20 = store.getEffectiveState(EXT_A, 20);
  assert.equal(tab20.badgeText, '');
  assert.equal(tab20.badge, undefined);
  assert.equal(store.getBadgeText(EXT_A), '12'); // global unaffected

  // Re-enable tab 10
  store.enable(EXT_A, 10);
  assert.equal(store.isEnabled(EXT_A, 10), true);

  // clearTab(10) falls back to global state
  assert.equal(store.clearTab(10), true);
  assert.equal(store.clearTab(10), false);
  assert.equal(store.getBadgeText(EXT_A, { tabId: 10 }), '12');
  assert.equal(store.getPopup(EXT_A, { tabId: 10 }), 'popup.html');

  // clearExtension removes global + per-tab overrides
  assert.equal(store.clearExtension(EXT_A), true);
  assert.equal(store.getBadgeText(EXT_A), '');
  assert.equal(store.getBadgeText(EXT_A, { tabId: 20 }), '');
  assert.ok(events.length > 0);

  unsubscribe();
  store.dispose();
  assert.throws(() => store.setBadgeText(EXT_A, { text: 'x' }), /disposed/);
});

test('ChromeActionStateStore: setPopup validation and setIcon path-traversal protection + ImageData PNG encoding', () => {
  const { root, extDir, cleanup } = createTempExtensionDir();
  try {
    const store = new ChromeActionStateStore({
      profileId: 'profile-1',
      resolveExtensionDir: (id) => (id === EXT_A ? extDir : null),
    });

    // Popup normalization & security
    assert.equal(normalizeActionPopupPath(EXT_A, '/ui/popup.html#main'), 'ui/popup.html#main');
    assert.equal(normalizeActionPopupPath(EXT_A, ''), '');
    assert.throws(() => store.setPopup(EXT_A, { popup: '../escape.html' }), /traversal/);
    assert.throws(() => store.setPopup(EXT_A, { popup: 'https://evil.example/popup.html' }), /must belong/);
    assert.throws(
      () => store.setPopup(EXT_A, { popup: `chrome-extension://${EXT_B}/popup.html` }),
      /must belong/,
    );

    // Icon from relative path string
    const fromSinglePath = store.setIcon(EXT_A, { path: 'icons/icon16.png' });
    assert.ok(fromSinglePath.startsWith('data:image/png;base64,'));
    assert.equal(store.getEffectiveState(EXT_A).iconDataUrl, fromSinglePath);

    // Icon from path size map
    const fromSizeMap = store.setIcon(EXT_A, {
      path: { '16': 'icons/icon16.png', '32': 'icons/icon32.png' },
      tabId: 7,
    });
    assert.ok(fromSizeMap.startsWith('data:image/png;base64,'));
    assert.equal(store.getEffectiveState(EXT_A, 7).iconDataUrl, fromSizeMap);

    // Reject path traversal outside extension directory
    assert.throws(
      () => store.setIcon(EXT_A, { path: '../outside-secret.png' }),
      /could not be resolved safely/,
    );

    // Reject symlink escape outside extension directory
    const symlinkPath = path.join(extDir, 'icons', 'escape-link.png');
    fs.symlinkSync(path.join(root, 'outside-secret.png'), symlinkPath);
    assert.throws(
      () => store.setIcon(EXT_A, { path: 'icons/escape-link.png' }),
      /could not be resolved safely/,
    );

    // Icon from raw RGBA ImageData -> valid PNG with exact dimensions
    const rgba = new Uint8ClampedArray(2 * 2 * 4);
    rgba.set([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 0, 255]);
    const fromRgba = store.setIcon(EXT_A, {
      imageData: {
        '16': { width: 2, height: 2, data: rgba },
      },
    });
    assert.ok(fromRgba.startsWith('data:image/png;base64,'));
    const decoded = Buffer.from(fromRgba.slice('data:image/png;base64,'.length), 'base64');
    // Check PNG signature and IHDR width=2, height=2
    assert.deepEqual(decoded.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    assert.equal(decoded.readUInt32BE(16), 2);
    assert.equal(decoded.readUInt32BE(20), 2);

    // Icon from direct data URL
    const dataUrl = `data:image/png;base64,${TINY_PNG.toString('base64')}`;
    assert.equal(store.setIcon(EXT_A, { imageData: dataUrl }), dataUrl);

    store.dispose();
  } finally {
    cleanup();
  }
});

// ===========================================================================
// 2. ChromeContextMenusRegistry
// ===========================================================================

test('ChromeContextMenusRegistry: CRUD, pattern matching, %s substitution, and extension submenu grouping', () => {
  assert.throws(
    () => new ChromeContextMenusRegistry({ profileId: 'tilde-shell' }),
    /isolated shell partition/,
  );

  const registry = new ChromeContextMenusRegistry({
    profileId: 'profile-1',
    getExtensionInfo: (id) =>
      id === EXT_A
        ? { name: 'Alpha Helper', iconDataUrl: 'data:image/png;base64,A' }
        : { name: 'Beta Tools' },
  });

  // Create items for EXT_A
  const searchId = registry.create(EXT_A, {
    id: 'search-selection',
    title: 'Search Alpha for "%s"',
    contexts: ['selection'],
  });
  assert.equal(searchId, 'search-selection');

  const autoId = registry.create(EXT_A, {
    title: 'Save Link on Docs',
    contexts: ['link'],
    documentUrlPatterns: ['https://*.example.com/*'],
    targetUrlPatterns: ['https://docs.example.com/*'],
  });
  assert.equal(typeof autoId, 'string');

  registry.create(EXT_A, {
    id: 'all-ctx',
    title: 'Inspect Anywhere',
    contexts: ['all'],
  });

  // Duplicate ID throws
  assert.throws(
    () => registry.create(EXT_A, { id: 'all-ctx', title: 'Dup' }),
    /duplicate id/,
  );

  // Selection context: matches 'search-selection' + 'all-ctx' => grouped under Alpha Helper submenu!
  const selMenu = registry.getMenuItemsForContext({
    pageUrl: 'https://news.example.com/article',
    selectionText: '  hello   world  ',
  });
  assert.equal(selMenu.length, 1);
  assert.equal(selMenu[0].isExtensionRoot, true);
  assert.equal(selMenu[0].label, 'Alpha Helper');
  assert.equal(selMenu[0].type, 'submenu');
  assert.equal(selMenu[0].submenu?.length, 2);
  assert.equal(selMenu[0].submenu?.[0].label, 'Search Alpha for "hello world"');
  assert.equal(selMenu[0].submenu?.[1].label, 'Inspect Anywhere');

  // Single matching item on plain page: flat (NOT wrapped in extension submenu)
  const pageMenu = registry.getMenuItemsForContext({
    pageUrl: 'https://other.org/',
  });
  assert.equal(pageMenu.length, 1);
  assert.equal(pageMenu[0].isExtensionRoot, undefined);
  assert.equal(pageMenu[0].menuItemId, 'all-ctx');

  // Link + pattern matching: matches on docs.example.com, rejected on other target
  const linkMatch = registry.getMenuItemsForContext({
    pageUrl: 'https://app.example.com/home',
    linkUrl: 'https://docs.example.com/guide',
  });
  assert.equal(linkMatch.length, 1);
  assert.equal(linkMatch[0].isExtensionRoot, true);
  assert.equal(linkMatch[0].submenu?.length, 2);

  const linkMismatch = registry.getMenuItemsForContext({
    pageUrl: 'https://app.example.com/home',
    linkUrl: 'https://external.net/guide',
  });
  assert.equal(linkMismatch.length, 1);
  assert.equal(linkMismatch[0].menuItemId, 'all-ctx');

  // Update item visibility and title
  registry.update(EXT_A, 'all-ctx', { visible: false });
  const afterHide = registry.getMenuItemsForContext({ pageUrl: 'https://other.org/' });
  assert.equal(afterHide.length, 0);

  // Nested parent + recursive remove
  registry.create(EXT_B, { id: 'parent', title: 'Parent', contexts: ['page'] });
  registry.create(EXT_B, { id: 'child', parentId: 'parent', title: 'Child', contexts: ['page'] });
  registry.create(EXT_B, { id: 'grandchild', parentId: 'child', title: 'Grandchild', contexts: ['page'] });

  // Cycle prevention on update
  assert.throws(
    () => registry.update(EXT_B, 'parent', { parentId: 'grandchild' }),
    /descendant/,
  );

  assert.equal(registry.remove(EXT_B, 'parent'), true);
  assert.equal(registry.getItemsForExtension(EXT_B).length, 0);

  registry.removeAll(EXT_A);
  assert.equal(registry.getItemsForExtension(EXT_A).length, 0);
  registry.dispose();
});

test('ChromeContextMenusRegistry: checkbox & contiguous radio group toggling + exact OnClickData', () => {
  const registry = new ChromeContextMenusRegistry({ profileId: 'profile-1' });
  const clicks: ContextMenusMod.ChromeContextMenuClickEvent[] = [];
  registry.subscribeClick((ev) => clicks.push(ev));

  registry.create(EXT_A, { id: 'root', title: 'Options', contexts: ['all'] });
  registry.create(EXT_A, {
    id: 'cb',
    parentId: 'root',
    type: 'checkbox',
    title: 'Dark Mode',
    checked: false,
    contexts: ['all'],
  });
  // Radio group 1
  registry.create(EXT_A, { id: 'r1', parentId: 'root', type: 'radio', title: 'Small', checked: true, contexts: ['all'] });
  registry.create(EXT_A, { id: 'r2', parentId: 'root', type: 'radio', title: 'Large', checked: false, contexts: ['all'] });
  registry.create(EXT_A, { id: 'sep', parentId: 'root', type: 'separator', contexts: ['all'] });
  // Radio group 2 (separated by separator -> independent group!)
  registry.create(EXT_A, { id: 'g2-a', parentId: 'root', type: 'radio', title: 'Fast', checked: true, contexts: ['all'] });
  registry.create(EXT_A, { id: 'g2-b', parentId: 'root', type: 'radio', title: 'Accurate', checked: false, contexts: ['all'] });
  registry.create(EXT_A, { id: 'disabled-item', parentId: 'root', title: 'Disabled', enabled: false, contexts: ['all'] });

  const ctx = {
    pageUrl: 'https://example.com/page',
    frameUrl: 'https://sub.example.com/embed',
    linkUrl: 'https://example.com/link',
    srcUrl: 'https://example.com/pic.png',
    mediaType: 'image',
    selectionText: 'selected',
    isEditable: true,
    isFrame: true,
  };

  // Click checkbox: false -> true
  const cbClick1 = registry.invokeClick(EXT_A, 'cb', ctx);
  assert.deepEqual(cbClick1, {
    menuItemId: 'cb',
    parentMenuItemId: 'root',
    mediaType: 'image',
    linkUrl: 'https://example.com/link',
    srcUrl: 'https://example.com/pic.png',
    pageUrl: 'https://example.com/page',
    frameUrl: 'https://sub.example.com/embed',
    selectionText: 'selected',
    editable: true,
    wasChecked: false,
    checked: true,
  });

  // Click checkbox again: true -> false
  const cbClick2 = registry.invokeClick(EXT_A, 'cb', ctx);
  assert.equal(cbClick2?.wasChecked, true);
  assert.equal(cbClick2?.checked, false);

  // Click radio r2 -> unchecks r1, leaves group 2 ('g2-a') untouched!
  const r2Click = registry.invokeClick(EXT_A, 'r2', ctx);
  assert.equal(r2Click?.wasChecked, false);
  assert.equal(r2Click?.checked, true);

  const items = new Map(registry.getItemsForExtension(EXT_A).map((i) => [i.id, i]));
  assert.equal(items.get('r1')?.checked, false);
  assert.equal(items.get('r2')?.checked, true);
  assert.equal(items.get('g2-a')?.checked, true);
  assert.equal(items.get('g2-b')?.checked, false);

  // Disabled item and separator cannot be clicked
  assert.equal(registry.invokeClick(EXT_A, 'disabled-item', ctx), null);
  assert.equal(registry.invokeClick(EXT_A, 'sep', ctx), null);

  // Click via resolved menu item's .click() helper
  const menu = registry.getMenuItemsForContext(ctx);
  assert.equal(menu.length, 1);
  const g2bNode = menu[0].submenu?.find((n) => n.menuItemId === 'g2-b');
  assert.ok(g2bNode?.click);
  const viaNode = g2bNode!.click!();
  assert.equal(viaNode?.menuItemId, 'g2-b');
  assert.equal(viaNode?.checked, true);
  assert.equal(clicks.length, 4);

  registry.clearExtension(EXT_A);
  assert.equal(registry.getItemsForExtension(EXT_A).length, 0);
  registry.dispose();
});

// ===========================================================================
// 3. ChromeCookiesBridge
// ===========================================================================

class MockElectronCookies extends EventEmitter implements ElectronCookiesLike {
  store: ElectronCookieLike[] = [];

  async get(filter: ElectronCookiesFilterLike): Promise<ElectronCookieLike[]> {
    return this.store.filter((cookie) => {
      if (filter.name !== undefined && cookie.name !== filter.name) return false;
      if (filter.domain !== undefined && cookie.domain !== filter.domain) return false;
      if (filter.path !== undefined && cookie.path !== filter.path) return false;
      if (filter.secure !== undefined && Boolean(cookie.secure) !== filter.secure) return false;
      if (filter.session !== undefined) {
        const isSession = cookie.session ?? cookie.expirationDate === undefined;
        if (isSession !== filter.session) return false;
      }
      if (filter.url !== undefined) {
        const parsed = new URL(filter.url);
        const cookieDomain = (cookie.domain ?? '').replace(/^\./, '').toLowerCase();
        const host = parsed.hostname.toLowerCase();
        if (cookieDomain && host !== cookieDomain && !host.endsWith(`.${cookieDomain}`)) {
          return false;
        }
        const cookiePath = cookie.path ?? '/';
        if (!parsed.pathname.startsWith(cookiePath)) return false;
      }
      return true;
    });
  }

  async set(details: ElectronCookiesSetDetailsLike): Promise<void> {
    const parsed = new URL(details.url);
    const domain = details.domain ?? parsed.hostname;
    const hostOnly = details.domain === undefined;
    const cookiePath = details.path ?? '/';
    const name = details.name ?? '';
    const record: ElectronCookieLike = {
      name,
      value: details.value ?? '',
      domain,
      hostOnly,
      path: cookiePath,
      secure: Boolean(details.secure),
      httpOnly: Boolean(details.httpOnly),
      session: details.expirationDate === undefined,
      ...(details.expirationDate !== undefined ? { expirationDate: details.expirationDate } : {}),
      sameSite: details.sameSite ?? 'unspecified',
    };
    const idx = this.store.findIndex(
      (c) => c.name === record.name && c.domain === record.domain && c.path === record.path,
    );
    if (idx >= 0) {
      this.store[idx] = record;
    } else {
      this.store.push(record);
    }
  }

  async remove(url: string, name: string): Promise<void> {
    const parsed = new URL(url);
    this.store = this.store.filter((c) => {
      if (c.name !== name) return true;
      const cookieDomain = (c.domain ?? '').replace(/^\./, '').toLowerCase();
      return parsed.hostname.toLowerCase() !== cookieDomain && !parsed.hostname.endsWith(`.${cookieDomain}`);
    });
  }
}

test('ChromeCookiesBridge: rejects shell partition & shell session objects', () => {
  const mockCookies = new MockElectronCookies();
  assert.throws(
    () => new ChromeCookiesBridge({ cookies: mockCookies, profileId: 'tilde-shell' }),
    /isolated shell partition/,
  );
  assert.throws(
    () =>
      new ChromeCookiesBridge({
        session: {
          cookies: mockCookies,
          partition: 'tilde-shell',
        },
      }),
    /isolated shell session/,
  );
  assert.throws(
    () =>
      new ChromeCookiesBridge({
        session: {
          cookies: mockCookies,
          getStoragePath: () => '/Users/test/Library/Application Support/Tilde/Partitions/tilde-shell',
        },
      }),
    /isolated shell session/,
  );
});

test('ChromeCookiesBridge: get/getAll/set/remove/getAllCookieStores, sameSite normalization, and onChanged causes', async () => {
  const mockCookies = new MockElectronCookies();
  const changes: CookiesBridgeMod.ChromeCookieChangeInfo[] = [];

  const bridge = new ChromeCookiesBridge({
    session: {
      cookies: mockCookies,
      getStoragePath: () => '/Users/test/Tilde/Partitions/persist:profile-1',
    },
    profileId: 'profile-1',
    getTabIds: () => [101, 102, 101, -1, 0],
    onChanged: (info) => changes.push(info),
  });

  // SameSite & cause normalizers
  assert.equal(normalizeElectronSameSiteToChrome('none'), 'no_restriction');
  assert.equal(normalizeElectronSameSiteToChrome('no_restriction'), 'no_restriction');
  assert.equal(normalizeElectronSameSiteToChrome('lax'), 'lax');
  assert.equal(normalizeElectronSameSiteToChrome('strict'), 'strict');
  assert.equal(normalizeElectronSameSiteToChrome(undefined), 'unspecified');
  assert.equal(normalizeChromeSameSiteToElectron('no_restriction'), 'no_restriction');
  assert.equal(normalizeElectronCookieChangeCause('expired-overwrite'), 'expired_overwrite');
  assert.equal(normalizeElectronCookieChangeCause('evicted'), 'evicted');

  // set persistent cookie + session cookie + more specific path cookie
  const c1 = await bridge.set({
    url: 'https://app.example.com/dashboard',
    name: 'sid',
    value: 'root-token',
    domain: '.example.com',
    path: '/',
    secure: true,
    httpOnly: true,
    sameSite: 'no_restriction',
    expirationDate: 1900000000,
  });
  assert.deepEqual(c1, {
    name: 'sid',
    value: 'root-token',
    domain: '.example.com',
    hostOnly: false,
    path: '/',
    secure: true,
    httpOnly: true,
    sameSite: 'no_restriction',
    session: false,
    expirationDate: 1900000000,
    storeId: '0',
  });

  await bridge.set({
    url: 'https://app.example.com/dashboard/settings',
    name: 'sid',
    value: 'scoped-token',
    path: '/dashboard',
    sameSite: 'strict',
  });

  // get returns longest-path match
  const best = await bridge.get({
    url: 'https://app.example.com/dashboard/settings',
    name: 'sid',
  });
  assert.equal(best?.value, 'scoped-token');
  assert.equal(best?.hostOnly, true);
  assert.equal(best?.session, true);
  assert.equal(best?.expirationDate, undefined);
  assert.equal(best?.sameSite, 'strict');

  // Wrong storeId returns null / []
  assert.equal(await bridge.get({ url: 'https://app.example.com/', name: 'sid', storeId: '99' }), null);
  assert.deepEqual(await bridge.getAll({ storeId: '99' }), []);

  // getAll filtering
  const sessionOnly = await bridge.getAll({ url: 'https://app.example.com/dashboard/x', session: true });
  assert.equal(sessionOnly.length, 1);
  assert.equal(sessionOnly[0].value, 'scoped-token');

  const secureOnly = await bridge.getAll({ secure: true });
  assert.equal(secureOnly.length, 1);
  assert.equal(secureOnly[0].value, 'root-token');

  // getAllCookieStores deduplicates and filters invalid tab IDs
  assert.deepEqual(await bridge.getAllCookieStores(), [{ id: '0', tabIds: [101, 102] }]);

  // remove existing vs missing
  const removed = await bridge.remove({ url: 'https://app.example.com/dashboard', name: 'sid' });
  assert.deepEqual(removed, {
    url: 'https://app.example.com/dashboard',
    name: 'sid',
    storeId: '0',
  });
  assert.equal(await bridge.remove({ url: 'https://app.example.com/dashboard', name: 'missing' }), null);

  // onChanged event normalization across Electron causes
  mockCookies.emit(
    'changed',
    {},
    { name: 'auth', value: 'v1', domain: '.example.com', path: '/', sameSite: 'lax', expirationDate: 1900000000 },
    'expired-overwrite',
    true,
  );
  mockCookies.emit(
    'changed',
    {},
    { name: 'auth', value: 'v2', domain: 'example.com', path: '/', sameSite: 'strict' },
    'explicit',
    false,
  );

  assert.equal(changes.length, 2);
  assert.equal(changes[0].removed, true);
  assert.equal(changes[0].cause, 'expired_overwrite');
  assert.equal(changes[0].cookie.hostOnly, false);
  assert.equal(changes[0].cookie.session, false);
  assert.equal(changes[0].cookie.storeId, '0');
  assert.equal(changes[1].removed, false);
  assert.equal(changes[1].cause, 'explicit');
  assert.equal(changes[1].cookie.hostOnly, true);
  assert.equal(changes[1].cookie.session, true);

  // dispose detaches listener
  bridge.dispose();
  assert.equal(mockCookies.listenerCount('changed'), 0);
  mockCookies.emit('changed', {}, { name: 'late', value: 'x' }, 'explicit', false);
  assert.equal(changes.length, 2);
});

// ===========================================================================
// 4. ChromeWebNavigationTracker
// ===========================================================================

test('ChromeWebNavigationTracker: full navigation lifecycle, subframes, in-page classification, getFrame/getAllFrames, and cleanup', () => {
  assert.throws(
    () => new ChromeWebNavigationTracker({ profileId: 'tilde-shell' }),
    /isolated shell partition/,
  );

  let clock = 1000;
  const events: WebNavMod.ChromeWebNavigationEvent[] = [];
  const tracker = new ChromeWebNavigationTracker({
    profileId: 'profile-1',
    now: () => (clock += 10),
    onEvent: (ev) => events.push(ev),
  });

  // 1. Main-frame navigation: will-navigate + deduped did-start-navigation -> committed -> dom-ready -> completed
  const before1 = tracker.onWillNavigate({
    tabId: 5,
    url: 'https://example.com/docs',
    isMainFrame: true,
    processId: 42,
  });
  assert.ok(before1);
  assert.equal(before1!.frameId, 0);
  assert.equal(before1!.parentFrameId, -1);
  assert.equal(before1!.frameType, 'outermost_frame');
  assert.equal(before1!.documentLifecycle, 'active');

  // Deduplicated immediate did-start-navigation for same URL/frame
  const dupBefore = tracker.onDidStartNavigation({
    tabId: 5,
    url: 'https://example.com/docs',
    isMainFrame: true,
    processId: 42,
  });
  assert.equal(dupBefore, null);

  // In-place did-start-navigation ignored (handled by onDidNavigateInPage)
  assert.equal(
    tracker.onDidStartNavigation({
      tabId: 5,
      url: 'https://example.com/docs#intro',
      isInPlace: true,
      isMainFrame: true,
    }),
    null,
  );

  tracker.onDidNavigate({
    tabId: 5,
    url: 'https://example.com/docs',
    isMainFrame: true,
    processId: 42,
    transitionType: 'typed',
  });
  tracker.onDomReady({ tabId: 5, url: 'https://example.com/docs', isMainFrame: true, processId: 42 });
  tracker.onDidFinishLoad({ tabId: 5, url: 'https://example.com/docs', isMainFrame: true, processId: 42 });

  // 2. Subframe navigation mapped via Electron routingId
  const subBefore = tracker.onDidStartNavigation({
    tabId: 5,
    url: 'https://embed.example.com/widget',
    isMainFrame: false,
    frameProcessId: 43,
    frameRoutingId: 900,
  });
  assert.ok(subBefore);
  assert.ok(subBefore!.frameId > 0);
  assert.equal(subBefore!.parentFrameId, 0);
  assert.equal(subBefore!.frameType, 'sub_frame');
  const subFrameId = subBefore!.frameId;

  tracker.onDidNavigate({
    tabId: 5,
    url: 'https://embed.example.com/widget',
    isMainFrame: false,
    frameProcessId: 43,
    frameRoutingId: 900,
  });
  tracker.onDidFinishLoad({
    tabId: 5,
    url: '',
    isMainFrame: false,
    frameProcessId: 43,
    frameRoutingId: 900,
  });

  // getFrame & getAllFrames
  const mainFrame = tracker.getFrame({ tabId: 5, frameId: 0 });
  assert.deepEqual(mainFrame, {
    errorOccurred: false,
    processId: 42,
    frameId: 0,
    parentFrameId: -1,
    url: 'https://example.com/docs',
    documentLifecycle: 'active',
    frameType: 'outermost_frame',
  });

  const subFrame = tracker.getFrame({ tabId: 5, frameId: subFrameId });
  assert.equal(subFrame?.url, 'https://embed.example.com/widget');
  assert.equal(subFrame?.frameType, 'sub_frame');
  assert.equal(subFrame?.parentFrameId, 0);

  const allFrames = tracker.getAllFrames({ tabId: 5 });
  assert.equal(allFrames?.length, 2);
  assert.equal(allFrames?.[0].frameId, 0);
  assert.equal(allFrames?.[1].frameId, subFrameId);

  // 3. In-page navigation: hash fragment vs history.pushState
  tracker.onDidNavigateInPage({
    tabId: 5,
    url: 'https://example.com/docs#section-2',
    isMainFrame: true,
    processId: 42,
  });
  tracker.onDidNavigateInPage({
    tabId: 5,
    url: 'https://example.com/docs/api',
    isMainFrame: true,
    processId: 42,
  });

  const eventNames = events.map((e) => e.event);
  assert.deepEqual(eventNames, [
    'webNavigation.onBeforeNavigate',
    'webNavigation.onCommitted',
    'webNavigation.onDOMContentLoaded',
    'webNavigation.onCompleted',
    'webNavigation.onBeforeNavigate',
    'webNavigation.onCommitted',
    'webNavigation.onCompleted',
    'webNavigation.onReferenceFragmentUpdated',
    'webNavigation.onHistoryStateUpdated',
  ]);
  assert.equal(tracker.getFrame({ tabId: 5, frameId: 0 })?.url, 'https://example.com/docs/api');

  // 4. Error handling marks frame errorOccurred = true
  const errDetails = tracker.onDidFailLoad({
    tabId: 5,
    url: 'https://broken.example.com/',
    isMainFrame: true,
    processId: 42,
    errorCode: -105,
    error: 'ERR_NAME_NOT_RESOLVED',
  });
  assert.equal(errDetails.error, 'ERR_NAME_NOT_RESOLVED');
  assert.equal(tracker.getFrame({ tabId: 5, frameId: 0 })?.errorOccurred, true);

  // 5. New main-frame commit prunes stale subframes
  tracker.onDidNavigate({
    tabId: 5,
    url: 'https://fresh.example.com/',
    isMainFrame: true,
    processId: 50,
  });
  assert.equal(tracker.getAllFrames({ tabId: 5 })?.length, 1);
  assert.equal(tracker.getFrame({ tabId: 5, frameId: subFrameId }), null);

  // 6. attachWebContents wires Electron events and prunes on 'destroyed'
  const mockWc = new EventEmitter() as EventEmitter & {
    getURL: () => string;
    getOSProcessId: () => number;
  };
  let currentUrl = 'https://attached.example.com/';
  mockWc.getURL = () => currentUrl;
  mockWc.getOSProcessId = () => 77;

  tracker.attachWebContents(9, mockWc);
  mockWc.emit('did-navigate', {}, currentUrl);
  mockWc.emit('dom-ready');
  mockWc.emit('did-finish-load');
  assert.equal(tracker.getFrame({ tabId: 9, frameId: 0 })?.url, 'https://attached.example.com/');

  mockWc.emit('destroyed');
  assert.equal(tracker.getAllFrames({ tabId: 9 }), null);
  assert.equal(mockWc.listenerCount('did-navigate'), 0);

  // 7. Manual removeTab & dispose
  assert.equal(tracker.removeTab(5), true);
  assert.equal(tracker.getAllFrames({ tabId: 5 }), null);
  tracker.dispose();
});

// ===========================================================================
// 5. ChromeNotificationsBridge
// ===========================================================================

class MockElectronNotification extends EventEmitter implements ElectronNotificationLike {
  static instances: MockElectronNotification[] = [];
  readonly options: ElectronNotificationConstructorOptions;
  shown = false;
  closed = false;

  constructor(options: ElectronNotificationConstructorOptions) {
    super();
    this.options = options;
    MockElectronNotification.instances.push(this);
  }

  static isSupported(): boolean {
    return true;
  }

  show(): void {
    this.shown = true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }
}

test('ChromeNotificationsBridge: per-extension isolation, update without spurious close, click/close forwarding, and icon safety', () => {
  assert.throws(
    () => new ChromeNotificationsBridge({ profileId: 'tilde-shell' }),
    /isolated shell partition/,
  );

  MockElectronNotification.instances = [];
  const { extDir, cleanup } = createTempExtensionDir();

  try {
    const events: NotificationsMod.ChromeNotificationBridgeEvent[] = [];
    const bridge = new ChromeNotificationsBridge({
      profileId: 'profile-1',
      NotificationCtor: MockElectronNotification,
      resolveExtensionDir: (id) => (id === EXT_A ? extDir : null),
      onEvent: (ev) => events.push(ev),
    });

    // Both EXT_A and EXT_B create notification with same ID 'sync-1'
    const idA = bridge.create(EXT_A, 'sync-1', {
      type: 'list',
      title: 'Alpha Sync',
      message: '2 updates',
      contextMessage: 'Alpha',
      iconUrl: 'icons/icon32.png',
      items: [{ title: 'Item 1', message: 'Done' }],
    });
    assert.equal(idA, 'sync-1');
    const nativeA = MockElectronNotification.instances[0];
    assert.equal(nativeA.shown, true);
    assert.equal(nativeA.options.title, 'Alpha Sync');
    assert.equal(nativeA.options.subtitle, 'Alpha');
    assert.equal(nativeA.options.body, '2 updates\nItem 1: Done');
    assert.ok(nativeA.options.icon?.endsWith(path.join('icons', 'icon32.png')));

    // Traversal icon path is safely ignored (not passed to native Notification)
    const autoIdA = bridge.create(EXT_A, {
      title: 'Auto ID',
      message: 'Hello',
      iconUrl: '../outside-secret.png',
    });
    assert.ok(autoIdA.length > 0);
    const nativeAutoA = MockElectronNotification.instances[1];
    assert.equal(nativeAutoA.options.icon, undefined);

    const idB = bridge.create(EXT_B, 'sync-1', {
      type: 'progress',
      title: 'Beta Upload',
      message: 'Uploading',
      progress: 65,
    });
    assert.equal(idB, 'sync-1');
    const nativeB = MockElectronNotification.instances[2];
    assert.equal(nativeB.options.body, 'Uploading\n65%');

    // getAll is isolated per extension
    assert.deepEqual(bridge.getAll(EXT_A), { 'sync-1': true, [autoIdA]: true });
    assert.deepEqual(bridge.getAll(EXT_B), { 'sync-1': true });

    // update merges options & replaces native instance WITHOUT firing onClosed
    assert.equal(bridge.update(EXT_B, 'missing', { title: 'Nope' }), false);
    assert.equal(bridge.update(EXT_A, 'sync-1', { message: 'Updated message' }), true);
    assert.equal(events.length, 0);
    assert.equal(nativeA.closed, true);
    const updatedNativeA = MockElectronNotification.instances[3];
    assert.equal(updatedNativeA.options.title, 'Alpha Sync');
    assert.ok(updatedNativeA.options.body.includes('Updated message'));

    // Click forwarding scoped to owning extension
    updatedNativeA.emit('click');
    assert.deepEqual(events[events.length - 1], {
      extensionId: EXT_A,
      event: 'notifications.onClicked',
      args: ['sync-1'],
    });

    // User-initiated OS dismissal emits onClosed(id, true) and removes from getAll
    updatedNativeA.emit('close');
    assert.deepEqual(events[events.length - 1], {
      extensionId: EXT_A,
      event: 'notifications.onClosed',
      args: ['sync-1', true],
    });
    assert.deepEqual(bridge.getAll(EXT_A), { [autoIdA]: true });
    // EXT_B's 'sync-1' is completely untouched!
    assert.deepEqual(bridge.getAll(EXT_B), { 'sync-1': true });

    // Programmatic clear emits onClosed(id, false) once and only affects owning extension
    assert.equal(bridge.clear(EXT_A, 'sync-1'), false); // already closed
    assert.equal(bridge.clear(EXT_B, 'sync-1'), true);
    assert.equal(nativeB.closed, true);
    assert.deepEqual(events[events.length - 1], {
      extensionId: EXT_B,
      event: 'notifications.onClosed',
      args: ['sync-1', false],
    });
    assert.deepEqual(bridge.getAll(EXT_B), {});

    // clearExtension cleans remaining notifications for EXT_A without leaking listeners
    bridge.clearExtension(EXT_A);
    assert.equal(nativeAutoA.closed, true);
    assert.deepEqual(bridge.getAll(EXT_A), {});

    bridge.dispose();
    assert.throws(() => bridge.create(EXT_A, { title: 'after dispose' }), /disposed/);
  } finally {
    cleanup();
  }
});
