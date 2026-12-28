import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Module, { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type * as ExtensionsModule from '../src/main/extensions';
import type * as UrlModule from '../src/main/url';
import type * as WindowManagerModule from '../src/main/window-manager';

const require = createRequire(import.meta.url);
const extensionsMod = require('../dist/main/extensions/index.js') as typeof ExtensionsModule;
const urlMod = require('../dist/main/url.js') as typeof UrlModule;

function loadWindowManagerHelpers(): typeof WindowManagerModule {
  const modAny = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;
  const electronStub = {
    app: { name: 'Tilde', isPackaged: false, getPath: () => os.tmpdir() },
    BaseWindow: class {},
    BrowserWindow: class {},
    WebContentsView: class {},
    View: class {},
    Menu: { buildFromTemplate: () => ({ popup: () => undefined }), setApplicationMenu: () => undefined },
    clipboard: { writeText: () => undefined },
    dialog: {},
    ipcMain: { handle: () => undefined, on: () => undefined, removeHandler: () => undefined },
    nativeTheme: { themeSource: 'system', shouldUseDarkColors: true, on: () => undefined },
    screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }) },
    session: { defaultSession: {}, fromPartition: () => ({}) },
  };
  modAny._load = function patchedLoad(request: string, parent: unknown, isMain: boolean): unknown {
    if (request === 'electron') return electronStub;
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    return require('../dist/main/window-manager.js') as typeof WindowManagerModule;
  } finally {
    modAny._load = origLoad;
  }
}

const windowManagerMod = loadWindowManagerHelpers();
const {
  parseChromeCommandAccelerator,
  matchesChromeCommandShortcut,
  isReservedTildeCoreShortcut,
  findMatchingExtensionCommand,
  resolveExtensionToolbarClick,
} = windowManagerMod;

const {
  clampExtensionPopupSize,
  anchorRectToScreenRect,
  computeExtensionPopupBounds,
  isValidExtensionPopupUrl,
  parseExtensionManifest,
  POPUP_MIN_WIDTH,
  POPUP_MIN_HEIGHT,
  POPUP_MAX_WIDTH,
  POPUP_MAX_HEIGHT,
} = extensionsMod;

const { normalizeAddressInput, isWebUrl } = urlMod;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE_MV3_FIXTURE_DIR = path.resolve(__dirname, 'fixtures', 'sample-mv3-ext');

test('clampExtensionPopupSize enforces Chromium bounds and display work area', () => {
  const tiny = clampExtensionPopupSize(40, 20);
  assert.equal(tiny.width, POPUP_MIN_WIDTH);
  assert.equal(tiny.height, POPUP_MIN_HEIGHT);

  const huge = clampExtensionPopupSize(2400, 1800);
  assert.equal(huge.width, POPUP_MAX_WIDTH);
  assert.equal(huge.height, POPUP_MAX_HEIGHT);

  const constrained = clampExtensionPopupSize(700, 500, { x: 0, y: 0, width: 640, height: 420 });
  assert.equal(constrained.width, 624);
  assert.equal(constrained.height, 404);
});

test('computeExtensionPopupBounds right-aligns below top-bar toolbar anchors', () => {
  const contentBounds = { x: 100, y: 80, width: 1440, height: 900 };
  const workArea = { x: 0, y: 25, width: 1728, height: 1080 };
  const anchor = anchorRectToScreenRect({ x: 1360, y: 8, width: 28, height: 28 }, contentBounds);
  assert.deepEqual(anchor, { x: 1460, y: 88, width: 28, height: 28 });

  const bounds = computeExtensionPopupBounds({
    anchorScreenRect: anchor,
    popupSize: { width: 320, height: 240 },
    workArea,
  });

  // Right edge aligns with anchor right edge (1460 + 28 = 1488 => x = 1168)
  assert.equal(bounds.x, 1168);
  // Positioned 6px below anchor bottom (88 + 28 + 6 = 122)
  assert.equal(bounds.y, 122);
  assert.equal(bounds.width, 320);
  assert.equal(bounds.height, 240);
});

test('computeExtensionPopupBounds flips above and left-aligns for bottom-left sidebar anchors', () => {
  const workArea = { x: 0, y: 25, width: 1440, height: 875 };
  const anchor = { x: 18, y: 852, width: 26, height: 26 };

  const bounds = computeExtensionPopupBounds({
    anchorScreenRect: anchor,
    popupSize: { width: 320, height: 240 },
    workArea,
  });

  assert.equal(bounds.x, 18);
  // Flips above anchor: 852 - 240 - 6 = 606
  assert.equal(bounds.y, 606);
  assert.equal(bounds.width, 320);
  assert.equal(bounds.height, 240);
});

test('isValidExtensionPopupUrl validates matching chrome-extension origin strictly', () => {
  const extId = 'abcdefghijklmnopabcdefghijklmnop';
  assert.equal(isValidExtensionPopupUrl(extId, `chrome-extension://${extId}/popup.html`), true);
  assert.equal(isValidExtensionPopupUrl(extId, 'chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz/popup.html'), false);
  assert.equal(isValidExtensionPopupUrl(extId, 'https://example.com/popup.html'), false);
  assert.equal(isValidExtensionPopupUrl(extId, undefined), false);
});

test('normalizeAddressInput preserves chrome-extension and devtools URLs without marking them web URLs', () => {
  const extUrl = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/options.html';
  const dtUrl = 'devtools://pane/pane-1';
  assert.equal(normalizeAddressInput(extUrl), extUrl);
  assert.equal(normalizeAddressInput(dtUrl), dtUrl);
  assert.equal(isWebUrl(extUrl), false);
  assert.equal(isWebUrl(dtUrl), false);
});

test('sample-mv3-ext fixture parses cleanly as MV3 with popup, options, and content script', () => {
  const parsed = parseExtensionManifest(SAMPLE_MV3_FIXTURE_DIR);
  assert.equal(parsed.manifestVersion, 3);
  assert.equal(parsed.name, 'Tilde Sample MV3 Extension');
  assert.equal(parsed.version, '1.2.3');
  assert.equal(parsed.defaultPopup, 'popup.html');
  assert.equal(parsed.actionTitle, 'Tilde Sample Action');
  assert.equal(parsed.optionsPage, 'options.html');
  assert.match(parsed.derivedId, /^[a-p]{32}$/);
});

test('resolveExtensionToolbarClick honors dynamic chrome.action.setPopup, disable(tabId), and action.onClicked fallback', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tilde-action-click-test-'));
  try {
    const extNoPopupDir = path.join(tempDir, 'ext-no-popup');
    fs.mkdirSync(extNoPopupDir, { recursive: true });
    fs.writeFileSync(
      path.join(extNoPopupDir, 'manifest.json'),
      JSON.stringify({
        manifest_version: 3,
        name: 'Action Click Only',
        version: '1.0.0',
        action: { default_title: 'Run Action' },
      }),
    );

    const mockSession = {
      extensions: {
        async loadExtension(extPath: string) {
          return {
            id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            name: 'Action Click Only',
            version: '1.0.0',
            path: extPath,
            url: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/',
          };
        },
        removeExtension() {},
        getAllExtensions: () => [],
        getExtension: () => null,
        on() {},
        off() {},
      },
    };

    const manager = extensionsMod.createExtensionManager({
      dataDir: tempDir,
      session: mockSession,
      dialog: null,
      log: () => undefined,
    });
    const loaded = await manager.loadExtension(extNoPopupDir);
    assert.equal(loaded.ok, true);
    const extId = loaded.extension!.id;
    const actionStore = manager.getActionStore();

    // 1. Extension without popup dispatches chrome.action.onClicked.
    assert.equal(
      resolveExtensionToolbarClick({
        extension: manager.getExtension(extId, 10),
        actionEnabled: actionStore.isEnabled(extId, 10),
      }),
      'dispatch-on-clicked',
    );

    // 2. Dynamic chrome.action.setPopup({ tabId: 10, popup: 'dynamic.html' }) switches tab 10 to open-popup,
    //    while tab 20 still dispatches action.onClicked.
    actionStore.setPopup(extId, { tabId: 10, popup: 'dynamic.html' });
    const tab10Snap = manager.getExtension(extId, 10);
    assert.equal(tab10Snap?.defaultPopup, 'dynamic.html');
    assert.equal(tab10Snap?.popupUrl, `chrome-extension://${extId}/dynamic.html`);
    assert.equal(
      resolveExtensionToolbarClick({
        extension: tab10Snap,
        actionEnabled: actionStore.isEnabled(extId, 10),
      }),
      'open-popup',
    );
    assert.equal(
      resolveExtensionToolbarClick({
        extension: manager.getExtension(extId, 20),
        actionEnabled: actionStore.isEnabled(extId, 20),
      }),
      'dispatch-on-clicked',
    );

    // 3. Clearing popup via setPopup({ tabId: 10, popup: '' }) reverts tab 10 back to action.onClicked.
    actionStore.setPopup(extId, { tabId: 10, popup: '' });
    assert.equal(
      resolveExtensionToolbarClick({
        extension: manager.getExtension(extId, 10),
        actionEnabled: actionStore.isEnabled(extId, 10),
      }),
      'dispatch-on-clicked',
    );

    // 4. Disabling action via chrome.action.disable(10) ignores click on tab 10 while tab 20 stays active.
    actionStore.disable(extId, 10);
    assert.equal(
      resolveExtensionToolbarClick({
        extension: manager.getExtension(extId, 10),
        actionEnabled: actionStore.isEnabled(extId, 10),
      }),
      'ignore',
    );
    assert.equal(
      resolveExtensionToolbarClick({
        extension: manager.getExtension(extId, 20),
        actionEnabled: actionStore.isEnabled(extId, 20),
      }),
      'dispatch-on-clicked',
    );

    // 5. Re-enabling action restores click dispatch.
    actionStore.enable(extId, 10);
    assert.equal(
      resolveExtensionToolbarClick({
        extension: manager.getExtension(extId, 10),
        actionEnabled: actionStore.isEnabled(extId, 10),
      }),
      'dispatch-on-clicked',
    );

    manager.dispose();
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Chrome commands accelerator parsing & matching honors macOS conventions and never steals Tilde core shortcuts', () => {
  // macOS Ctrl -> Command (meta), MacCtrl -> physical Control (control).
  assert.deepEqual(parseChromeCommandAccelerator('Command+Shift+U', 'darwin'), {
    meta: true,
    control: false,
    alt: false,
    shift: true,
    key: 'u',
    code: 'KeyU',
  });
  assert.deepEqual(parseChromeCommandAccelerator('Ctrl+Shift+Y', 'darwin'), {
    meta: true,
    control: false,
    alt: false,
    shift: true,
    key: 'y',
    code: 'KeyY',
  });
  assert.deepEqual(parseChromeCommandAccelerator('MacCtrl+Shift+L', 'darwin'), {
    meta: false,
    control: true,
    alt: false,
    shift: true,
    key: 'l',
    code: 'KeyL',
  });
  // Bare letter or Shift+letter without primary modifier is invalid in Chrome commands.
  assert.equal(parseChromeCommandAccelerator('U', 'darwin'), null);
  assert.equal(parseChromeCommandAccelerator('Shift+U', 'darwin'), null);

  // Reserved Tilde core shortcuts MUST NEVER be matched by extensions.
  assert.equal(
    isReservedTildeCoreShortcut({ type: 'keyDown', key: 'k', code: 'KeyK', meta: true }, 'darwin'),
    true,
  );
  assert.equal(
    isReservedTildeCoreShortcut({ type: 'keyDown', key: 't', code: 'KeyT', meta: true }, 'darwin'),
    true,
  );
  assert.equal(
    isReservedTildeCoreShortcut({ type: 'keyDown', key: 'w', code: 'KeyW', meta: true }, 'darwin'),
    true,
  );
  assert.equal(
    isReservedTildeCoreShortcut({ type: 'keyDown', key: 'Tab', code: 'Tab', control: true }, 'darwin'),
    true,
  );
  assert.equal(
    isReservedTildeCoreShortcut(
      { type: 'keyDown', key: 'y', code: 'KeyY', meta: true, shift: true },
      'darwin',
    ),
    false,
  );

  const candidates = [
    {
      id: 'ext-disabled',
      enabled: false,
      commands: [{ name: 'ignored-cmd', description: 'Disabled', shortcut: 'Command+Shift+Y' }],
    },
    {
      id: 'ext-active',
      enabled: true,
      commands: [
        { name: 'steal-cmdbar', description: 'Conflicts with ⌘K', shortcut: 'Command+K' },
        { name: '_execute_action', description: 'Open popup', shortcut: 'Command+Shift+Y' },
        { name: 'toggle-reader', description: 'Toggle reader', shortcut: 'Alt+Shift+E' },
      ],
    },
  ];

  // Conflicting Command+K is rejected so Tilde Command Bar wins.
  assert.equal(
    findMatchingExtensionCommand(
      { type: 'keyDown', key: 'k', code: 'KeyK', meta: true },
      candidates,
      'darwin',
    ),
    null,
  );

  // Non-conflicting _execute_action and custom command match enabled extension only.
  assert.deepEqual(
    findMatchingExtensionCommand(
      { type: 'keyDown', key: 'Y', code: 'KeyY', meta: true, shift: true },
      candidates,
      'darwin',
    ),
    { extensionId: 'ext-active', commandName: '_execute_action' },
  );
  assert.deepEqual(
    findMatchingExtensionCommand(
      { type: 'keyDown', key: 'E', code: 'KeyE', alt: true, shift: true },
      candidates,
      'darwin',
    ),
    { extensionId: 'ext-active', commandName: 'toggle-reader' },
  );

  // Auto-repeat & keyUp events are ignored.
  assert.equal(
    matchesChromeCommandShortcut(
      { type: 'keyDown', key: 'Y', code: 'KeyY', meta: true, shift: true, isAutoRepeat: true },
      'Command+Shift+Y',
      'darwin',
    ),
    false,
  );
  assert.equal(
    matchesChromeCommandShortcut(
      { type: 'keyUp', key: 'Y', code: 'KeyY', meta: true, shift: true },
      'Command+Shift+Y',
      'darwin',
    ),
    false,
  );
});

test('MainWindow & index.ts wire all expanded Chrome Extension host callbacks, webNavigation, and commands', () => {
  const windowManagerSrc = fs.readFileSync(
    path.resolve(__dirname, '../src/main/window-manager.ts'),
    'utf8',
  );
  const indexSrc = fs.readFileSync(path.resolve(__dirname, '../src/main/index.ts'), 'utf8');

  // Expanded ChromeExtensionHostAdapter callbacks wired in registerWindowHost:
  for (const callbackName of [
    'getTabWebContents:',
    'goBackChromeTab:',
    'goForwardChromeTab:',
    'duplicateChromeTab:',
    'moveChromeTab:',
    'discardChromeTab:',
    'getChromeTabZoom:',
    'setChromeTabZoom:',
    'captureVisibleChromeTab:',
    'openExtensionActionPopup:',
    'openExtensionOptionsPage:',
  ]) {
    assert.ok(
      windowManagerSrc.includes(callbackName),
      `window-manager.ts must wire ${callbackName} on ChromeExtensionWindowHost`,
    );
  }

  // PaneViewManager callbacks wired for contextMenus tab info & webNavigation forwarding:
  assert.ok(windowManagerSrc.includes('getChromeTabInfo:'));
  assert.ok(windowManagerSrc.includes('onWebNavigationEvent:'));
  assert.ok(windowManagerSrc.includes('chromeExtensionBridgeRegistry.dispatchActionClicked'));
  assert.ok(windowManagerSrc.includes('chromeExtensionBridgeRegistry.clearTabState'));
  assert.ok(windowManagerSrc.includes('tryDispatchExtensionCommand'));

  // index.ts wires per-profile tab ID resolver & extension runtime services into MainWindow:
  assert.ok(indexSrc.includes('resolveProfileTabIds:'));
  assert.ok(indexSrc.includes('extensionActionStore: runtime.extensionActionStore'));
  assert.ok(indexSrc.includes('extensionContextMenus: runtime.extensionContextMenus'));
  assert.ok(indexSrc.includes('extensionWebNavigation: runtime.extensionWebNavigation'));
});
