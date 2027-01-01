import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type { Menu, MenuItemConstructorOptions } from 'electron';
import type * as AppMenuModule from '../src/main/app-menu';

const require = createRequire(import.meta.url);

function loadAppMenuModule(): typeof AppMenuModule {
  try {
    return require('../src/main/app-menu.ts') as typeof AppMenuModule;
  } catch {
    return require('../dist/main/app-menu.js') as typeof AppMenuModule;
  }
}

const { buildAppMenuTemplate, installAppMenu } = loadAppMenuModule();

function getSubmenu(
  template: MenuItemConstructorOptions[],
  menuLabel: string,
): MenuItemConstructorOptions[] {
  const top = template.find((item) => item.label === menuLabel);
  assert.ok(top, `expected top-level menu "${menuLabel}"`);
  assert.ok(Array.isArray(top.submenu), `expected "${menuLabel}" submenu to be an array`);
  return top.submenu;
}

function findMenuItem(
  submenu: MenuItemConstructorOptions[],
  label: string,
): MenuItemConstructorOptions {
  const item = submenu.find((entry) => entry.label === label);
  assert.ok(item, `expected menu item "${label}"`);
  return item;
}

function triggerClick(item: MenuItemConstructorOptions): void {
  assert.equal(typeof item.click, 'function', `expected "${item.label}" to define a click handler`);
  (item.click as () => void)();
}

function normalizeAccelerator(accelerator: string): string {
  const parts = accelerator.split('+').map((part) => {
    const lower = part.trim().toLowerCase();
    if (lower === 'commandorcontrol' || lower === 'cmdorctrl' || lower === 'command' || lower === 'cmd') {
      return 'cmdorctrl';
    }
    if (lower === 'option') return 'alt';
    return lower;
  });
  const key = parts.pop() ?? '';
  parts.sort();
  return [...parts, key].join('+');
}

function createRecordingCallbacks(): {
  callbacks: AppMenuModule.AppMenuCallbacks;
  calls: string[];
} {
  const calls: string[] = [];
  const callbacks: AppMenuModule.AppMenuCallbacks = {
    openSettings: (section) => calls.push(section ? `openSettings:${section}` : 'openSettings'),
    checkForUpdates: () => calls.push('checkForUpdates'),
    quitAndInstallUpdate: () => calls.push('quitAndInstallUpdate'),
    newWindow: () => calls.push('newWindow'),
    newTab: () => calls.push('newTab'),
    duplicateTab: () => calls.push('duplicateTab'),
    renameTab: () => calls.push('renameTab'),
    duplicatePane: () => calls.push('duplicatePane'),
    toggleCommandBar: () => calls.push('toggleCommandBar'),
    printPane: () => calls.push('printPane'),
    closeActivePaneOrTab: () => calls.push('closeActivePaneOrTab'),
    closeWindow: () => calls.push('closeWindow'),
    copyCurrentUrl: () => calls.push('copyCurrentUrl'),
    openFindInPage: () => calls.push('openFindInPage'),
    stepFindInPage: (forward) => calls.push(`stepFindInPage:${forward ? 'next' : 'prev'}`),
    focusUrlBar: () => calls.push('focusUrlBar'),
    reloadPane: () => calls.push('reloadPane'),
    hardReloadPane: () => calls.push('hardReloadPane'),
    zoomIn: () => calls.push('zoomIn'),
    zoomOut: () => calls.push('zoomOut'),
    resetZoom: () => calls.push('resetZoom'),
    togglePaneMute: () => calls.push('togglePaneMute'),
    splitPane: (direction) => calls.push(`splitPane:${direction}`),
    toggleFloatPane: () => calls.push('toggleFloatPane'),
    toggleZoomPane: () => calls.push('toggleZoomPane'),
    equalizeSplits: () => calls.push('equalizeSplits'),
    rotateSplit: () => calls.push('rotateSplit'),
    swapPane: (direction) => calls.push(`swapPane:${direction}`),
    focusPaneInDirection: (direction) => calls.push(`focusPaneInDirection:${direction}`),
    toggleTabBar: () => calls.push('toggleTabBar'),
    toggleTabBarOrientation: () => calls.push('toggleTabBarOrientation'),
    togglePaneHeaderAutoHide: () => calls.push('togglePaneHeaderAutoHide'),
    sleepInactivePanesNow: () => calls.push('sleepInactivePanesNow'),
    viewPageSource: () => calls.push('viewPageSource'),
    toggleDevTools: (mode) => calls.push(`toggleDevTools:${mode}`),
    goBack: () => calls.push('goBack'),
    goForward: () => calls.push('goForward'),
    toggleBookmark: () => calls.push('toggleBookmark'),
    reopenLastClosed: () => calls.push('reopenLastClosed'),
    clearCurrentSiteData: () => calls.push('clearCurrentSiteData'),
    clearBrowsingData: () => calls.push('clearBrowsingData'),
    clearCache: () => calls.push('clearCache'),
    switchProfile: (profileId) => calls.push(`switchProfile:${profileId}`),
    newProfileWindow: (profileId) => calls.push(profileId ? `newProfileWindow:${profileId}` : 'newProfileWindow'),
    manageProfiles: () => calls.push('manageProfiles'),
    selectNextTab: () => calls.push('selectNextTab'),
    selectPreviousTab: () => calls.push('selectPreviousTab'),
    togglePinActiveTab: () => calls.push('togglePinActiveTab'),
  };
  return { callbacks, calls };
}

test('buildAppMenuTemplate builds complete macOS menu bar with all existing and new labels and accelerators', () => {
  const { callbacks, calls } = createRecordingCallbacks();
  const template = buildAppMenuTemplate(callbacks, { appName: 'Tilde', platform: 'darwin' });

  assert.deepEqual(
    template.map((item) => item.label),
    ['Tilde', 'File', 'Edit', 'View', 'History', 'Profiles', 'Window'],
  );

  // Tilde (App) menu
  const appSubmenu = getSubmenu(template, 'Tilde');
  const settingsItem = findMenuItem(appSubmenu, 'Settings…');
  const aboutIndex = appSubmenu.findIndex((item) => item.role === 'about');
  assert.ok(aboutIndex >= 0, 'expected About role in Tilde menu');
  assert.equal(appSubmenu[aboutIndex + 1]?.label, 'Check for Updates…');
  assert.equal(appSubmenu[aboutIndex + 2]?.type, 'separator');
  assert.equal(settingsItem.accelerator, 'CmdOrCtrl+,');
  const quitIndex = appSubmenu.findIndex((item) => item.role === 'quit');
  assert.ok(quitIndex > 0, 'expected Quit role in Tilde menu');
  assert.equal(appSubmenu[quitIndex - 1]?.type, 'separator', 'expected separator before Quit');
  assert.ok(appSubmenu.some((item) => item.role === 'about'));
  assert.ok(appSubmenu.some((item) => item.role === 'services'));
  assert.ok(appSubmenu.some((item) => item.role === 'hide'));
  assert.ok(appSubmenu.some((item) => item.role === 'hideOthers'));
  assert.ok(appSubmenu.some((item) => item.role === 'unhide'));

  // Edit menu standard roles
  const editSubmenu = getSubmenu(template, 'Edit');
  for (const role of [
    'undo',
    'redo',
    'cut',
    'copy',
    'paste',
    'pasteAndMatchStyle',
    'delete',
    'selectAll',
  ]) {
    assert.ok(
      editSubmenu.some((item) => item.role === role),
      `expected Edit menu to keep standard role "${role}"`,
    );
  }

  // View menu togglefullscreen role
  const viewSubmenu = getSubmenu(template, 'View');
  assert.ok(viewSubmenu.some((item) => item.role === 'togglefullscreen'));

  // History menu separator between Reopen Last Closed and Clean-up items
  const historySubmenu = getSubmenu(template, 'History');
  const reopenIdx = historySubmenu.findIndex((item) => item.label === 'Reopen Last Closed');
  const clearSiteIdx = historySubmenu.findIndex(
    (item) => item.label === 'Clear Data for Current Site…',
  );
  assert.ok(reopenIdx >= 0 && clearSiteIdx === reopenIdx + 2);
  assert.equal(historySubmenu[reopenIdx + 1]?.type, 'separator');

  // Window menu standard roles
  const windowSubmenu = getSubmenu(template, 'Window');
  for (const role of ['minimize', 'zoom', 'front']) {
    assert.ok(
      windowSubmenu.some((item) => item.role === role),
      `expected Window menu to keep role "${role}"`,
    );
  }

  const expectedItems: Array<{
    menu: string;
    label: string;
    accelerator?: string;
    expectedCall: string;
  }> = [
    // Tilde
    { menu: 'Tilde', label: 'Check for Updates…', expectedCall: 'checkForUpdates' },
    { menu: 'Tilde', label: 'Settings…', accelerator: 'CmdOrCtrl+,', expectedCall: 'openSettings' },

    // File
    { menu: 'File', label: 'New Window', accelerator: 'CommandOrControl+N', expectedCall: 'newWindow' },
    { menu: 'File', label: 'New Tab', accelerator: 'CommandOrControl+T', expectedCall: 'newTab' },
    { menu: 'File', label: 'Reopen Closed Tab or Pane', expectedCall: 'reopenLastClosed' },
    { menu: 'File', label: 'Duplicate Tab', expectedCall: 'duplicateTab' },
    { menu: 'File', label: 'Rename Tab…', expectedCall: 'renameTab' },
    { menu: 'File', label: 'Duplicate Pane', expectedCall: 'duplicatePane' },
    { menu: 'File', label: 'Command Bar', accelerator: 'CommandOrControl+K', expectedCall: 'toggleCommandBar' },
    { menu: 'File', label: 'Print…', accelerator: 'CmdOrCtrl+P', expectedCall: 'printPane' },
    { menu: 'File', label: 'Close Pane or Tab', accelerator: 'CommandOrControl+W', expectedCall: 'closeActivePaneOrTab' },
    { menu: 'File', label: 'Close Window', accelerator: 'CommandOrControl+Shift+W', expectedCall: 'closeWindow' },

    // Edit
    { menu: 'Edit', label: 'Copy Current URL', accelerator: 'Shift+CmdOrCtrl+C', expectedCall: 'copyCurrentUrl' },
    { menu: 'Edit', label: 'Find in Page…', accelerator: 'CommandOrControl+F', expectedCall: 'openFindInPage' },
    { menu: 'Edit', label: 'Find Next', accelerator: 'CommandOrControl+G', expectedCall: 'stepFindInPage:next' },
    { menu: 'Edit', label: 'Find Previous', accelerator: 'CommandOrControl+Shift+G', expectedCall: 'stepFindInPage:prev' },

    // View
    { menu: 'View', label: 'Focus URL Bar', accelerator: 'CommandOrControl+L', expectedCall: 'focusUrlBar' },
    { menu: 'View', label: 'Reload Pane', accelerator: 'CommandOrControl+R', expectedCall: 'reloadPane' },
    {
      menu: 'View',
      label: 'Hard Reload Pane',
      accelerator: 'CommandOrControl+Shift+R',
      expectedCall: 'hardReloadPane',
    },
    { menu: 'View', label: 'Zoom In', accelerator: 'CommandOrControl+=', expectedCall: 'zoomIn' },
    { menu: 'View', label: 'Zoom Out', accelerator: 'CommandOrControl+-', expectedCall: 'zoomOut' },
    { menu: 'View', label: 'Actual Size', accelerator: 'CommandOrControl+0', expectedCall: 'resetZoom' },
    { menu: 'View', label: 'Mute / Unmute Active Pane', accelerator: 'CommandOrControl+Alt+M', expectedCall: 'togglePaneMute' },
    { menu: 'View', label: 'Split Right', accelerator: 'CommandOrControl+D', expectedCall: 'splitPane:right' },
    { menu: 'View', label: 'Split Down', accelerator: 'CommandOrControl+Shift+D', expectedCall: 'splitPane:bottom' },
    { menu: 'View', label: 'Float / Dock Active Pane', accelerator: 'CommandOrControl+Shift+F', expectedCall: 'toggleFloatPane' },
    { menu: 'View', label: 'Toggle Zoom Pane', accelerator: 'Shift+CmdOrCtrl+Return', expectedCall: 'toggleZoomPane' },
    { menu: 'View', label: 'Equalize Splits', accelerator: 'Shift+CmdOrCtrl+=', expectedCall: 'equalizeSplits' },
    { menu: 'View', label: 'Rotate Split', accelerator: 'Alt+CmdOrCtrl+R', expectedCall: 'rotateSplit' },
    { menu: 'View', label: 'Focus Pane Left', accelerator: 'Alt+CmdOrCtrl+Left', expectedCall: 'focusPaneInDirection:left' },
    { menu: 'View', label: 'Focus Pane Right', accelerator: 'Alt+CmdOrCtrl+Right', expectedCall: 'focusPaneInDirection:right' },
    { menu: 'View', label: 'Focus Pane Up', accelerator: 'Alt+CmdOrCtrl+Up', expectedCall: 'focusPaneInDirection:up' },
    { menu: 'View', label: 'Focus Pane Down', accelerator: 'Alt+CmdOrCtrl+Down', expectedCall: 'focusPaneInDirection:down' },
    { menu: 'View', label: 'Swap Pane Left', accelerator: 'Shift+Alt+CmdOrCtrl+Left', expectedCall: 'swapPane:left' },
    { menu: 'View', label: 'Swap Pane Right', accelerator: 'Shift+Alt+CmdOrCtrl+Right', expectedCall: 'swapPane:right' },
    { menu: 'View', label: 'Swap Pane Up', accelerator: 'Shift+Alt+CmdOrCtrl+Up', expectedCall: 'swapPane:up' },
    { menu: 'View', label: 'Swap Pane Down', accelerator: 'Shift+Alt+CmdOrCtrl+Down', expectedCall: 'swapPane:down' },
    { menu: 'View', label: 'Toggle Tab Bar', accelerator: 'CommandOrControl+/', expectedCall: 'toggleTabBar' },
    { menu: 'View', label: 'Flip Tab Bar Top/Side', accelerator: 'CommandOrControl+Alt+/', expectedCall: 'toggleTabBarOrientation' },
    { menu: 'View', label: 'Auto-hide Pane Titlebars', accelerator: 'CommandOrControl+Shift+H', expectedCall: 'togglePaneHeaderAutoHide' },
    { menu: 'View', label: 'Sleep Inactive Panes Now', expectedCall: 'sleepInactivePanesNow' },
    { menu: 'View', label: 'View Page Source', accelerator: 'Alt+CmdOrCtrl+U', expectedCall: 'viewPageSource' },
    { menu: 'View', label: 'Toggle Pane DevTools (Companion Split)', accelerator: 'Alt+Command+I', expectedCall: 'toggleDevTools:companion-split' },
    { menu: 'View', label: 'Toggle Pane DevTools (Detached)', accelerator: 'Shift+Alt+Command+I', expectedCall: 'toggleDevTools:detached' },

    // History
    { menu: 'History', label: 'Back', accelerator: 'CommandOrControl+[', expectedCall: 'goBack' },
    { menu: 'History', label: 'Forward', accelerator: 'CommandOrControl+]', expectedCall: 'goForward' },
    { menu: 'History', label: 'Bookmark Active Page', accelerator: 'CommandOrControl+B', expectedCall: 'toggleBookmark' },
    { menu: 'History', label: 'Reopen Last Closed', accelerator: 'Shift+CmdOrCtrl+T', expectedCall: 'reopenLastClosed' },
    { menu: 'History', label: 'Clear Data for Current Site…', expectedCall: 'clearCurrentSiteData' },
    { menu: 'History', label: 'Clear Browsing Data…', accelerator: 'Shift+CmdOrCtrl+Backspace', expectedCall: 'clearBrowsingData' },
    { menu: 'History', label: 'Clear Cache', expectedCall: 'clearCache' },

    // Profiles
    { menu: 'Profiles', label: 'Personal', expectedCall: 'switchProfile:default' },
    { menu: 'Profiles', label: 'New Profile Window', expectedCall: 'newProfileWindow' },
    { menu: 'Profiles', label: 'Manage Profiles…', expectedCall: 'manageProfiles' },

    // Window
    { menu: 'Window', label: 'Select Next Tab', accelerator: 'Control+Tab', expectedCall: 'selectNextTab' },
    { menu: 'Window', label: 'Select Previous Tab', accelerator: 'Control+Shift+Tab', expectedCall: 'selectPreviousTab' },
    { menu: 'Window', label: 'Pin / Unpin Active Tab', expectedCall: 'togglePinActiveTab' },
  ];

  for (const spec of expectedItems) {
    const submenu = getSubmenu(template, spec.menu);
    const item = findMenuItem(submenu, spec.label);
    if (spec.accelerator !== undefined) {
      assert.equal(
        item.accelerator,
        spec.accelerator,
        `expected "${spec.menu} -> ${spec.label}" accelerator to be "${spec.accelerator}"`,
      );
    }
    const before = calls.length;
    triggerClick(item);
    assert.equal(
      calls[before],
      spec.expectedCall,
      `expected "${spec.menu} -> ${spec.label}" click to trigger "${spec.expectedCall}"`,
    );
  }
});

test('buildAppMenuTemplate has zero conflicting accelerators on macOS and non-macOS', () => {
  for (const platform of ['darwin', 'linux'] as const) {
    const template = buildAppMenuTemplate({}, { platform });
    const seen = new Map<string, string>();

    const walk = (items: MenuItemConstructorOptions[], trail: string[]) => {
      for (const item of items) {
        const nextTrail = item.label ? [...trail, item.label] : trail;
        if (item.accelerator) {
          const normalized = normalizeAccelerator(item.accelerator);
          assert.ok(
            !seen.has(normalized),
            `duplicate accelerator "${item.accelerator}" on ${platform}: "${seen.get(normalized)}" and "${nextTrail.join(' -> ')}"`,
          );
          seen.set(normalized, nextTrail.join(' -> '));
        }
        if (Array.isArray(item.submenu)) {
          walk(item.submenu, nextTrail);
        }
      }
    };

    walk(template, []);
    assert.ok(seen.size >= 30, `expected at least 30 distinct accelerators on ${platform}`);
  }
});

test('buildAppMenuTemplate adapts DevTools accelerators and File quit/settings items on non-macOS', () => {
  const { callbacks, calls } = createRecordingCallbacks();
  const template = buildAppMenuTemplate(callbacks, { platform: 'linux' });

  assert.deepEqual(
    template.map((item) => item.label),
    ['File', 'Edit', 'View', 'History', 'Profiles', 'Window'],
  );

  const fileSubmenu = getSubmenu(template, 'File');
  const settingsItem = findMenuItem(fileSubmenu, 'Settings…');
  assert.equal(settingsItem.accelerator, 'CmdOrCtrl+,');
  triggerClick(settingsItem);
  assert.deepEqual(calls, ['openSettings']);
  assert.ok(fileSubmenu.some((item) => item.role === 'quit'));

  const viewSubmenu = getSubmenu(template, 'View');
  assert.equal(
    findMenuItem(viewSubmenu, 'Toggle Pane DevTools (Companion Split)').accelerator,
    'Control+Shift+I',
  );
  assert.equal(
    findMenuItem(viewSubmenu, 'Toggle Pane DevTools (Detached)').accelerator,
    'Control+Alt+I',
  );
});

test('buildAppMenuTemplate click handlers are safe no-ops when callbacks are omitted', () => {
  const template = buildAppMenuTemplate({}, { platform: 'darwin' });
  const walk = (items: MenuItemConstructorOptions[]) => {
    for (const item of items) {
      if (typeof item.click === 'function') {
        assert.doesNotThrow(() => (item.click as () => void)());
      }
      if (Array.isArray(item.submenu)) {
        walk(item.submenu);
      }
    }
  };
  walk(template);
});

test('installAppMenu builds and registers the application menu via the provided Menu adapter', () => {
  const { callbacks, calls } = createRecordingCallbacks();
  let capturedTemplate: MenuItemConstructorOptions[] | null = null;
  let installedMenu: Menu | null = null;
  const fakeMenu = { id: 'mock-menu' } as unknown as Menu;

  const result = installAppMenu(callbacks, {
    appName: 'Tilde',
    platform: 'darwin',
    menu: {
      buildFromTemplate(template) {
        capturedTemplate = template;
        return fakeMenu;
      },
      setApplicationMenu(menu) {
        installedMenu = menu;
      },
    },
  });

  assert.equal(result, fakeMenu);
  assert.equal(installedMenu, fakeMenu);
  assert.ok(capturedTemplate, 'expected buildFromTemplate to receive menu template');

  const historySubmenu = getSubmenu(capturedTemplate, 'History');
  triggerClick(findMenuItem(historySubmenu, 'Clear Browsing Data…'));
  assert.deepEqual(calls, ['clearBrowsingData']);

  // Returns null cleanly when explicitly given no Menu adapter.
  assert.equal(installAppMenu(callbacks, { menu: null }), null);
});

test('buildAppMenuTemplate renders Profiles menu entries with active checkmark and switch callbacks', () => {
  const { callbacks, calls } = createRecordingCallbacks();
  const template = buildAppMenuTemplate(callbacks, {
    appName: 'Tilde',
    platform: 'darwin',
    activeProfileId: 'work',
    profiles: [
      { id: 'default', name: 'Personal', isDefault: true, isActive: false },
      { id: 'work', name: 'Work', isDefault: false, isActive: true },
    ],
  });

  const profilesSubmenu = getSubmenu(template, 'Profiles');
  const personalItem = findMenuItem(profilesSubmenu, 'Personal');
  const workItem = findMenuItem(profilesSubmenu, 'Work');
  const newProfileWinItem = findMenuItem(profilesSubmenu, 'New Profile Window');
  const manageProfilesItem = findMenuItem(profilesSubmenu, 'Manage Profiles…');

  assert.equal(personalItem.type, 'checkbox');
  assert.equal(personalItem.checked, false);
  assert.equal(workItem.type, 'checkbox');
  assert.equal(workItem.checked, true);

  triggerClick(personalItem);
  triggerClick(workItem);
  triggerClick(newProfileWinItem);
  triggerClick(manageProfilesItem);
  assert.deepEqual(calls, [
    'switchProfile:default',
    'switchProfile:work',
    'newProfileWindow',
    'manageProfiles',
  ]);
});

test('buildAppMenuTemplate switches between Check for Updates… and Restart to Update (vX.Y.Z)…', () => {
  // Default / empty updateReadyVersion renders Check for Updates…
  for (const updateReadyVersion of [undefined, null, '', '   '] as const) {
    const { callbacks, calls } = createRecordingCallbacks();
    const template = buildAppMenuTemplate(callbacks, {
      appName: 'Tilde',
      platform: 'darwin',
      updateReadyVersion,
    });
    const appSubmenu = getSubmenu(template, 'Tilde');
    const aboutIndex = appSubmenu.findIndex((item) => item.role === 'about');
    assert.equal(appSubmenu[aboutIndex + 1]?.label, 'Check for Updates…');
    assert.equal(appSubmenu[aboutIndex + 2]?.type, 'separator');
    assert.equal(appSubmenu[aboutIndex + 3]?.label, 'Settings…');
    triggerClick(findMenuItem(appSubmenu, 'Check for Updates…'));
    assert.deepEqual(calls, ['checkForUpdates']);
  }

  // Plain semver renders Restart to Update (vX.Y.Z)…
  {
    const { callbacks, calls } = createRecordingCallbacks();
    const template = buildAppMenuTemplate(callbacks, {
      appName: 'Tilde',
      platform: 'darwin',
      updateReadyVersion: '1.4.2',
    });
    const appSubmenu = getSubmenu(template, 'Tilde');
    const aboutIndex = appSubmenu.findIndex((item) => item.role === 'about');
    assert.equal(appSubmenu[aboutIndex + 1]?.label, 'Restart to Update (v1.4.2)…');
    assert.equal(appSubmenu[aboutIndex + 2]?.type, 'separator');
    assert.equal(appSubmenu.some((item) => item.label === 'Check for Updates…'), false);
    triggerClick(findMenuItem(appSubmenu, 'Restart to Update (v1.4.2)…'));
    assert.deepEqual(calls, ['quitAndInstallUpdate']);
  }

  // Leading "v" does not produce double "vv"
  {
    const { callbacks, calls } = createRecordingCallbacks();
    const template = buildAppMenuTemplate(callbacks, {
      appName: 'Tilde',
      platform: 'darwin',
      updateReadyVersion: 'v2.0.0-beta.1',
    });
    const appSubmenu = getSubmenu(template, 'Tilde');
    const restartItem = findMenuItem(appSubmenu, 'Restart to Update (v2.0.0-beta.1)…');
    assert.equal(appSubmenu.some((item) => item.label?.includes('vv')), false);
    triggerClick(restartItem);
    assert.deepEqual(calls, ['quitAndInstallUpdate']);
  }
});

test('installAppMenu forwards updateReadyVersion to the built macOS template', () => {
  const { callbacks, calls } = createRecordingCallbacks();
  let capturedTemplate: MenuItemConstructorOptions[] | null = null;
  const fakeMenu = { id: 'mock-update-menu' } as unknown as Menu;

  installAppMenu(callbacks, {
    appName: 'Tilde',
    platform: 'darwin',
    updateReadyVersion: '0.9.5',
    menu: {
      buildFromTemplate(template) {
        capturedTemplate = template;
        return fakeMenu;
      },
      setApplicationMenu() {
        // noop
      },
    },
  });

  assert.ok(capturedTemplate, 'expected buildFromTemplate to receive template');
  const appSubmenu = getSubmenu(capturedTemplate, 'Tilde');
  const restartItem = findMenuItem(appSubmenu, 'Restart to Update (v0.9.5)…');
  triggerClick(restartItem);
  assert.deepEqual(calls, ['quitAndInstallUpdate']);
});
