import test from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type * as ExtensionsModule from '../src/main/extensions';
import type * as UrlModule from '../src/main/url';

const require = createRequire(import.meta.url);
const extensionsMod = require('../dist/main/extensions/index.js') as typeof ExtensionsModule;
const urlMod = require('../dist/main/url.js') as typeof UrlModule;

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
