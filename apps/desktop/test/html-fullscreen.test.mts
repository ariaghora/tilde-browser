import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type * as HtmlFullScreenMod from '../src/main/html-fullscreen';
import type * as TilingControllerMod from '../src/main/tiling-core-controller';

const require = createRequire(import.meta.url);
const fsMod = require('../dist/main/html-fullscreen.js') as typeof HtmlFullScreenMod;
const controllerMod = require('../dist/main/tiling-core-controller.js') as typeof TilingControllerMod;

const {
  createHtmlFullScreenState,
  applyNativeFullScreenChange,
  applyPaneHtmlFullScreenChange,
  applyWindowHtmlFullScreenLeave,
  reconcileHtmlFullScreenWithWorkspace,
  computeFullBleedBounds,
  resolvePanePresentation,
  shouldSuppressChromeForHtmlFullScreen,
  shouldConsumeEscapeInMainWindow,
} = fsMod;

const { createTilingCoreWorkspaceController } = controllerMod;

test('tiled pane HTML5 fullscreen overrides bounds to full-bleed, sets 0 radius, hides siblings, and restores cleanly', () => {
  let state = createHtmlFullScreenState(false);
  assert.equal(state.nativeFullScreen, false);
  assert.equal(state.htmlFullScreenPaneId, null);
  assert.equal(shouldSuppressChromeForHtmlFullScreen(state.htmlFullScreenPaneId), false);
  assert.equal(shouldConsumeEscapeInMainWindow(state.htmlFullScreenPaneId), true);

  const tiledRectA = { x: 10, y: 44, width: 700, height: 846 };
  const tiledRectB = { x: 718, y: 44, width: 712, height: 846 };

  // Enter HTML5 fullscreen on pane-a
  state = applyPaneHtmlFullScreenChange(state, 'pane-a', true, { activeTabId: 'tab-1' });
  assert.equal(state.htmlFullScreenPaneId, 'pane-a');
  assert.equal(state.htmlFullScreenTabId, 'tab-1');
  assert.equal(shouldSuppressChromeForHtmlFullScreen(state.htmlFullScreenPaneId), true);
  assert.equal(shouldConsumeEscapeInMainWindow(state.htmlFullScreenPaneId), false);

  // Fullscreen pane expands edge-to-edge with 0 border radius; sibling unmounts with 11pt preserved
  const presA = resolvePanePresentation({
    paneId: 'pane-a',
    normalBounds: tiledRectA,
    htmlFullScreenPaneId: state.htmlFullScreenPaneId,
    windowContentSize: { width: 1728, height: 1117 },
    defaultBorderRadius: 11,
  });
  assert.equal(presA.mounted, true);
  assert.deepEqual(presA.bounds, { x: 0, y: 0, width: 1728, height: 1117 });
  assert.equal(presA.borderRadius, 0);

  const presB = resolvePanePresentation({
    paneId: 'pane-b',
    normalBounds: tiledRectB,
    htmlFullScreenPaneId: state.htmlFullScreenPaneId,
    windowContentSize: { width: 1728, height: 1117 },
    defaultBorderRadius: 11,
  });
  assert.equal(presB.mounted, false);
  assert.equal(presB.borderRadius, 11);

  // Window resize during macOS fullscreen transition keeps full-bleed bounds synced 1:1
  const resized = resolvePanePresentation({
    paneId: 'pane-a',
    normalBounds: tiledRectA,
    htmlFullScreenPaneId: state.htmlFullScreenPaneId,
    windowContentSize: { width: 1920, height: 1080 },
    defaultBorderRadius: 11,
  });
  assert.deepEqual(resized.bounds, { x: 0, y: 0, width: 1920, height: 1080 });
  assert.equal(resized.borderRadius, 0);

  // Stale leave from another pane does not cancel pane-a fullscreen
  state = applyPaneHtmlFullScreenChange(state, 'pane-b', false, {
    windowNativeFullScreen: false,
  });
  assert.equal(state.htmlFullScreenPaneId, 'pane-a');

  // Leave HTML5 fullscreen on pane-a restores normal tiled bounds, 11pt radius, and sibling mounting
  state = applyPaneHtmlFullScreenChange(state, 'pane-a', false, {
    windowNativeFullScreen: false,
  });
  assert.equal(state.htmlFullScreenPaneId, null);
  assert.equal(state.nativeFullScreen, false);
  assert.equal(shouldSuppressChromeForHtmlFullScreen(state.htmlFullScreenPaneId), false);
  assert.equal(shouldConsumeEscapeInMainWindow(state.htmlFullScreenPaneId), true);

  const restoredA = resolvePanePresentation({
    paneId: 'pane-a',
    normalBounds: tiledRectA,
    htmlFullScreenPaneId: state.htmlFullScreenPaneId,
    windowContentSize: { width: 1440, height: 900 },
    defaultBorderRadius: 11,
  });
  const restoredB = resolvePanePresentation({
    paneId: 'pane-b',
    normalBounds: tiledRectB,
    htmlFullScreenPaneId: state.htmlFullScreenPaneId,
    windowContentSize: { width: 1440, height: 900 },
    defaultBorderRadius: 11,
  });
  assert.equal(restoredA.mounted, true);
  assert.deepEqual(restoredA.bounds, tiledRectA);
  assert.equal(restoredA.borderRadius, 11);
  assert.equal(restoredB.mounted, true);
  assert.deepEqual(restoredB.bounds, tiledRectB);
  assert.equal(restoredB.borderRadius, 11);
});

test('floating pane HTML5 fullscreen expands edge-to-edge over tiled panes and restores cleanly', () => {
  const controller = createTilingCoreWorkspaceController({ initialUrl: 'https://example.com/a' });
  controller.setWindowSize({ width: 1440, height: 900 });
  const initialPaneId = controller.getSnapshot().activePaneId;
  const secondPaneId = controller.splitPane(initialPaneId, 'right', 'https://example.com/b')!;
  controller.floatPane(secondPaneId, { x: 240, y: 180, width: 520, height: 360 });

  const snap = controller.getSnapshot();
  const floatingPane = snap.floatingPanes.find((p) => p.id === secondPaneId);
  assert.ok(floatingPane);

  let state = createHtmlFullScreenState(false);
  state = applyPaneHtmlFullScreenChange(state, floatingPane.id, true, {
    activeTabId: snap.activeTabId,
  });

  const fpPres = resolvePanePresentation({
    paneId: floatingPane.id,
    normalBounds: floatingPane.contentRect,
    htmlFullScreenPaneId: state.htmlFullScreenPaneId,
    windowContentSize: { width: 1440, height: 900 },
    defaultBorderRadius: 11,
  });
  const tiledPres = resolvePanePresentation({
    paneId: initialPaneId,
    normalBounds: snap.panes[0]!.contentRect,
    htmlFullScreenPaneId: state.htmlFullScreenPaneId,
    windowContentSize: { width: 1440, height: 900 },
    defaultBorderRadius: 11,
  });
  assert.equal(fpPres.mounted, true);
  assert.deepEqual(fpPres.bounds, computeFullBleedBounds({ width: 1440, height: 900 }));
  assert.equal(fpPres.borderRadius, 0);
  assert.equal(tiledPres.mounted, false);

  state = applyPaneHtmlFullScreenChange(state, floatingPane.id, false, {
    windowNativeFullScreen: false,
  });
  assert.equal(state.htmlFullScreenPaneId, null);

  const fpRestored = resolvePanePresentation({
    paneId: floatingPane.id,
    normalBounds: floatingPane.contentRect,
    htmlFullScreenPaneId: state.htmlFullScreenPaneId,
    windowContentSize: { width: 1440, height: 900 },
    defaultBorderRadius: 11,
  });
  assert.equal(fpRestored.mounted, true);
  assert.deepEqual(fpRestored.bounds, floatingPane.contentRect);
  assert.equal(fpRestored.borderRadius, 11);
});

test('leaving HTML5 fullscreen while already in native macOS fullscreen preserves nativeFullScreen=true', () => {
  let state = createHtmlFullScreenState(false);
  state = applyNativeFullScreenChange(state, true);
  assert.equal(state.nativeFullScreen, true);
  assert.equal(state.htmlFullScreenPaneId, null);

  state = applyPaneHtmlFullScreenChange(state, 'pane-1', true, { activeTabId: 'tab-1' });
  assert.equal(state.nativeFullScreen, true);
  assert.equal(state.htmlFullScreenPaneId, 'pane-1');

  // Exiting HTML5 fullscreen queries window.isFullScreen() -> still true in native macOS fullscreen
  state = applyPaneHtmlFullScreenChange(state, 'pane-1', false, {
    windowNativeFullScreen: true,
  });
  assert.equal(state.htmlFullScreenPaneId, null);
  assert.equal(state.nativeFullScreen, true);

  // Window-level leave-html-full-screen also preserves nativeFullScreen=true
  state = applyWindowHtmlFullScreenLeave(state, true);
  assert.equal(state.htmlFullScreenPaneId, null);
  assert.equal(state.nativeFullScreen, true);

  // Later leaving native macOS fullscreen clears nativeFullScreen
  state = applyNativeFullScreenChange(state, false);
  assert.equal(state.nativeFullScreen, false);
});

test('closing the fullscreen pane or switching tabs clears HTML5 fullscreen and requests exit', () => {
  const controller = createTilingCoreWorkspaceController({ initialUrl: 'https://example.com/a' });
  controller.setWindowSize({ width: 1440, height: 900 });
  const paneA = controller.getSnapshot().activePaneId;
  const paneB = controller.splitPane(paneA, 'right', 'https://example.com/b')!;
  const tab1 = controller.getSnapshot().activeTabId;

  // Case 1: Pane closed while in HTML5 fullscreen
  let state = createHtmlFullScreenState(false);
  state = applyPaneHtmlFullScreenChange(state, paneB, true, { activeTabId: tab1 });
  controller.closePane(paneB);
  const afterClose = controller.getSnapshot();
  const visibleAfterClose = new Set<string>([
    ...afterClose.panes.map((p) => p.id),
    ...afterClose.floatingPanes.map((p) => p.id),
  ]);
  const closeResult = reconcileHtmlFullScreenWithWorkspace(
    state,
    visibleAfterClose,
    afterClose.activeTabId,
    false,
  );
  assert.equal(closeResult.clearedPaneId, paneB);
  assert.equal(closeResult.needsExitHtmlFullScreen, true);
  assert.equal(closeResult.state.htmlFullScreenPaneId, null);
  assert.equal(closeResult.state.nativeFullScreen, false);

  // Case 2: Tab switch while a tiled pane is in HTML5 fullscreen (native fullscreen active)
  state = createHtmlFullScreenState(true);
  state = applyPaneHtmlFullScreenChange(state, paneA, true, { activeTabId: tab1 });
  const tab2 = controller.createTab({ url: 'https://example.com/tab2' });
  controller.selectTab(tab2);
  const afterTabSwitch = controller.getSnapshot();
  const visibleAfterSwitch = new Set<string>([
    ...afterTabSwitch.panes.map((p) => p.id),
    ...afterTabSwitch.floatingPanes.map((p) => p.id),
  ]);
  const switchResult = reconcileHtmlFullScreenWithWorkspace(
    state,
    visibleAfterSwitch,
    afterTabSwitch.activeTabId,
    true,
  );
  assert.equal(switchResult.clearedPaneId, paneA);
  assert.equal(switchResult.needsExitHtmlFullScreen, true);
  assert.equal(switchResult.state.htmlFullScreenPaneId, null);
  assert.equal(switchResult.state.nativeFullScreen, true);
});
