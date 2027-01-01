/**
 * Pure macOS native application menu builder for Tilde.
 *
 * Covers every existing Tilde menu item and accelerator alongside Settings,
 * Browsing Data Clean-up, Tiling Ergonomics, and Web-Platform actions.
 *
 * Kept free of top-level `electron` value imports so pure Node unit tests can
 * build and exercise the menu template without launching Electron.
 */

import type { Menu, MenuItemConstructorOptions } from 'electron';
import type { DevToolsMode, SwapDirection } from '../shared/contract';

export interface AppMenuProfileItem {
  id: string;
  name: string;
  isActive?: boolean;
  isDefault?: boolean;
}

export interface AppMenuCallbacks {
  // Tilde (App) menu
  openSettings?: (section?: string) => void;
  checkForUpdates?: () => void;
  quitAndInstallUpdate?: () => void;

  // File menu
  newWindow?: () => void;
  newTab?: () => void;
  duplicateTab?: () => void;
  renameTab?: () => void;
  duplicatePane?: () => void;
  toggleCommandBar?: () => void;
  printPane?: () => void;
  closeActivePaneOrTab?: () => void;
  closeWindow?: () => void;

  // Edit menu
  copyCurrentUrl?: () => void;
  openFindInPage?: () => void;
  stepFindInPage?: (forward: boolean) => void;

  // View menu
  focusUrlBar?: () => void;
  reloadPane?: () => void;
  hardReloadPane?: () => void;
  zoomIn?: () => void;
  zoomOut?: () => void;
  resetZoom?: () => void;
  togglePaneMute?: () => void;
  splitPane?: (direction: 'right' | 'bottom') => void;
  toggleFloatPane?: () => void;
  toggleZoomPane?: () => void;
  equalizeSplits?: () => void;
  rotateSplit?: () => void;
  swapPane?: (direction: SwapDirection) => void;
  focusPaneInDirection?: (direction: SwapDirection) => void;
  toggleTabBar?: () => void;
  toggleTabBarOrientation?: () => void;
  togglePaneHeaderAutoHide?: () => void;
  sleepInactivePanesNow?: () => void;
  viewPageSource?: () => void;
  toggleDevTools?: (mode: DevToolsMode) => void;

  // History menu
  goBack?: () => void;
  goForward?: () => void;
  toggleBookmark?: () => void;
  reopenLastClosed?: () => void;
  clearCurrentSiteData?: () => void;
  clearBrowsingData?: () => void;
  clearCache?: () => void;

  // Profiles menu
  switchProfile?: (profileId: string) => void;
  newProfileWindow?: (profileId?: string) => void;
  manageProfiles?: () => void;

  // Window / Tab menu
  selectNextTab?: () => void;
  selectPreviousTab?: () => void;
  togglePinActiveTab?: () => void;
}

export interface BuildAppMenuOptions {
  /** Application display name used for the macOS app menu (default: `'Tilde'`). */
  appName?: string;
  /** Target platform override for deterministic cross-platform testing (default: `process.platform`). */
  platform?: NodeJS.Platform;
  /** Profiles listed in the native Profiles menu (defaults to Personal when omitted). */
  profiles?: readonly AppMenuProfileItem[];
  /** Active profile ID marked with a checkmark in the Profiles menu. */
  activeProfileId?: string;
  /** Downloaded update version ready to install; switches app menu item to "Restart to Update…". */
  updateReadyVersion?: string | null;
}

export interface ElectronMenuLike {
  buildFromTemplate(template: MenuItemConstructorOptions[]): Menu;
  setApplicationMenu(menu: Menu | null): void;
}

export interface InstallAppMenuOptions extends BuildAppMenuOptions {
  /** Optional injected Electron `Menu` adapter for testing without Electron. */
  menu?: ElectronMenuLike | null;
}

export function buildAppMenuTemplate(
  callbacks: AppMenuCallbacks,
  options: BuildAppMenuOptions = {},
): MenuItemConstructorOptions[] {
  const isMac = (options.platform ?? process.platform) === 'darwin';
  const appName = options.appName ?? 'Tilde';
  const profileItems: readonly AppMenuProfileItem[] =
    options.profiles && options.profiles.length > 0
      ? options.profiles
      : [{ id: 'default', name: 'Personal', isDefault: true, isActive: true }];

  const profileSwitchItems: MenuItemConstructorOptions[] = profileItems.map((profile) => ({
    label: profile.name,
    type: 'checkbox',
    checked:
      profile.isActive === true ||
      (options.activeProfileId !== undefined && profile.id === options.activeProfileId),
    click: () => {
      callbacks.switchProfile?.(profile.id);
    },
  }));

  const normalizedUpdateVersion =
    typeof options.updateReadyVersion === 'string'
      ? options.updateReadyVersion.trim().replace(/^v/i, '')
      : '';
  const updateMenuItem: MenuItemConstructorOptions = normalizedUpdateVersion
    ? {
        label: `Restart to Update (v${normalizedUpdateVersion})…`,
        click: () => {
          callbacks.quitAndInstallUpdate?.();
        },
      }
    : {
        label: 'Check for Updates…',
        click: () => {
          callbacks.checkForUpdates?.();
        },
      };

  const appMenu: MenuItemConstructorOptions[] = isMac
    ? [
        {
          label: appName,
          submenu: [
            { role: 'about' },
            updateMenuItem,
            { type: 'separator' },
            {
              label: 'Settings…',
              accelerator: 'CmdOrCtrl+,',
              click: () => {
                callbacks.openSettings?.();
              },
            },
            { type: 'separator' },
            { role: 'services' },
            { type: 'separator' },
            { role: 'hide' },
            { role: 'hideOthers' },
            { role: 'unhide' },
            { type: 'separator' },
            { role: 'quit' },
          ],
        },
      ]
    : [];

  return [
    ...appMenu,
    {
      label: 'File',
      submenu: [
        {
          label: 'New Window',
          accelerator: 'CommandOrControl+N',
          click: () => {
            callbacks.newWindow?.();
          },
        },
        {
          label: 'New Tab',
          accelerator: 'CommandOrControl+T',
          click: () => {
            callbacks.newTab?.();
          },
        },
        {
          label: 'Reopen Closed Tab or Pane',
          click: () => {
            callbacks.reopenLastClosed?.();
          },
        },
        {
          label: 'Duplicate Tab',
          click: () => {
            callbacks.duplicateTab?.();
          },
        },
        {
          label: 'Rename Tab…',
          click: () => {
            callbacks.renameTab?.();
          },
        },
        {
          label: 'Duplicate Pane',
          click: () => {
            callbacks.duplicatePane?.();
          },
        },
        {
          label: 'Command Bar',
          accelerator: 'CommandOrControl+K',
          click: () => {
            callbacks.toggleCommandBar?.();
          },
        },
        { type: 'separator' },
        {
          label: 'Print…',
          accelerator: 'CmdOrCtrl+P',
          click: () => {
            callbacks.printPane?.();
          },
        },
        { type: 'separator' },
        {
          label: 'Close Pane or Tab',
          accelerator: 'CommandOrControl+W',
          click: () => {
            callbacks.closeActivePaneOrTab?.();
          },
        },
        {
          label: 'Close Window',
          accelerator: 'CommandOrControl+Shift+W',
          click: () => {
            callbacks.closeWindow?.();
          },
        },
        ...(isMac
          ? []
          : ([
              { type: 'separator' },
              {
                label: 'Settings…',
                accelerator: 'CmdOrCtrl+,',
                click: () => {
                  callbacks.openSettings?.();
                },
              },
              { type: 'separator' },
              { role: 'quit' },
            ] as MenuItemConstructorOptions[])),
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        {
          label: 'Copy Current URL',
          accelerator: 'Shift+CmdOrCtrl+C',
          click: () => {
            callbacks.copyCurrentUrl?.();
          },
        },
        { role: 'paste' },
        { role: 'pasteAndMatchStyle' },
        { role: 'delete' },
        { role: 'selectAll' },
        { type: 'separator' },
        {
          label: 'Find in Page…',
          accelerator: 'CommandOrControl+F',
          click: () => {
            callbacks.openFindInPage?.();
          },
        },
        {
          label: 'Find Next',
          accelerator: 'CommandOrControl+G',
          click: () => {
            callbacks.stepFindInPage?.(true);
          },
        },
        {
          label: 'Find Previous',
          accelerator: 'CommandOrControl+Shift+G',
          click: () => {
            callbacks.stepFindInPage?.(false);
          },
        },
      ],
    },
    {
      label: 'View',
      submenu: [
        {
          label: 'Focus URL Bar',
          accelerator: 'CommandOrControl+L',
          click: () => {
            callbacks.focusUrlBar?.();
          },
        },
        {
          label: 'Reload Pane',
          accelerator: 'CommandOrControl+R',
          click: () => {
            callbacks.reloadPane?.();
          },
        },
        {
          label: 'Hard Reload Pane',
          accelerator: 'CommandOrControl+Shift+R',
          click: () => {
            callbacks.hardReloadPane?.();
          },
        },
        { type: 'separator' },
        {
          label: 'Zoom In',
          accelerator: 'CommandOrControl+=',
          click: () => {
            callbacks.zoomIn?.();
          },
        },
        {
          label: 'Zoom Out',
          accelerator: 'CommandOrControl+-',
          click: () => {
            callbacks.zoomOut?.();
          },
        },
        {
          label: 'Actual Size',
          accelerator: 'CommandOrControl+0',
          click: () => {
            callbacks.resetZoom?.();
          },
        },
        {
          label: 'Mute / Unmute Active Pane',
          accelerator: 'CommandOrControl+Alt+M',
          click: () => {
            callbacks.togglePaneMute?.();
          },
        },
        { type: 'separator' },
        {
          label: 'Split Right',
          accelerator: 'CommandOrControl+D',
          click: () => {
            callbacks.splitPane?.('right');
          },
        },
        {
          label: 'Split Down',
          accelerator: 'CommandOrControl+Shift+D',
          click: () => {
            callbacks.splitPane?.('bottom');
          },
        },
        {
          label: 'Float / Dock Active Pane',
          accelerator: 'CommandOrControl+Shift+F',
          click: () => {
            callbacks.toggleFloatPane?.();
          },
        },
        {
          label: 'Toggle Zoom Pane',
          accelerator: 'Shift+CmdOrCtrl+Return',
          click: () => {
            callbacks.toggleZoomPane?.();
          },
        },
        {
          label: 'Equalize Splits',
          accelerator: 'Shift+CmdOrCtrl+=',
          click: () => {
            callbacks.equalizeSplits?.();
          },
        },
        {
          label: 'Rotate Split',
          accelerator: 'Alt+CmdOrCtrl+R',
          click: () => {
            callbacks.rotateSplit?.();
          },
        },
        { type: 'separator' },
        {
          label: 'Focus Pane Left',
          accelerator: 'Alt+CmdOrCtrl+Left',
          click: () => {
            callbacks.focusPaneInDirection?.('left');
          },
        },
        {
          label: 'Focus Pane Right',
          accelerator: 'Alt+CmdOrCtrl+Right',
          click: () => {
            callbacks.focusPaneInDirection?.('right');
          },
        },
        {
          label: 'Focus Pane Up',
          accelerator: 'Alt+CmdOrCtrl+Up',
          click: () => {
            callbacks.focusPaneInDirection?.('up');
          },
        },
        {
          label: 'Focus Pane Down',
          accelerator: 'Alt+CmdOrCtrl+Down',
          click: () => {
            callbacks.focusPaneInDirection?.('down');
          },
        },
        { type: 'separator' },
        {
          label: 'Swap Pane Left',
          accelerator: 'Shift+Alt+CmdOrCtrl+Left',
          click: () => {
            callbacks.swapPane?.('left');
          },
        },
        {
          label: 'Swap Pane Right',
          accelerator: 'Shift+Alt+CmdOrCtrl+Right',
          click: () => {
            callbacks.swapPane?.('right');
          },
        },
        {
          label: 'Swap Pane Up',
          accelerator: 'Shift+Alt+CmdOrCtrl+Up',
          click: () => {
            callbacks.swapPane?.('up');
          },
        },
        {
          label: 'Swap Pane Down',
          accelerator: 'Shift+Alt+CmdOrCtrl+Down',
          click: () => {
            callbacks.swapPane?.('down');
          },
        },
        { type: 'separator' },
        {
          label: 'Toggle Tab Bar',
          accelerator: 'CommandOrControl+/',
          click: () => {
            callbacks.toggleTabBar?.();
          },
        },
        {
          label: 'Flip Tab Bar Top/Side',
          accelerator: 'CommandOrControl+Alt+/',
          click: () => {
            callbacks.toggleTabBarOrientation?.();
          },
        },
        {
          label: 'Auto-hide Pane Titlebars',
          accelerator: 'CommandOrControl+Shift+H',
          click: () => {
            callbacks.togglePaneHeaderAutoHide?.();
          },
        },
        {
          label: 'Sleep Inactive Panes Now',
          click: () => {
            callbacks.sleepInactivePanesNow?.();
          },
        },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        {
          label: 'View Page Source',
          accelerator: 'Alt+CmdOrCtrl+U',
          click: () => {
            callbacks.viewPageSource?.();
          },
        },
        {
          label: 'Toggle Pane DevTools (Companion Split)',
          accelerator: isMac ? 'Alt+Command+I' : 'Control+Shift+I',
          click: () => {
            callbacks.toggleDevTools?.('companion-split');
          },
        },
        {
          label: 'Toggle Pane DevTools (Detached)',
          accelerator: isMac ? 'Shift+Alt+Command+I' : 'Control+Alt+I',
          click: () => {
            callbacks.toggleDevTools?.('detached');
          },
        },
      ],
    },
    {
      label: 'History',
      submenu: [
        {
          label: 'Back',
          accelerator: 'CommandOrControl+[',
          click: () => {
            callbacks.goBack?.();
          },
        },
        {
          label: 'Forward',
          accelerator: 'CommandOrControl+]',
          click: () => {
            callbacks.goForward?.();
          },
        },
        { type: 'separator' },
        {
          label: 'Bookmark Active Page',
          accelerator: 'CommandOrControl+B',
          click: () => {
            callbacks.toggleBookmark?.();
          },
        },
        {
          label: 'Reopen Last Closed',
          accelerator: 'Shift+CmdOrCtrl+T',
          click: () => {
            callbacks.reopenLastClosed?.();
          },
        },
        { type: 'separator' },
        {
          label: 'Clear Data for Current Site…',
          click: () => {
            callbacks.clearCurrentSiteData?.();
          },
        },
        {
          label: 'Clear Browsing Data…',
          accelerator: 'Shift+CmdOrCtrl+Backspace',
          click: () => {
            callbacks.clearBrowsingData?.();
          },
        },
        {
          label: 'Clear Cache',
          click: () => {
            callbacks.clearCache?.();
          },
        },
      ],
    },
    {
      label: 'Profiles',
      submenu: [
        ...profileSwitchItems,
        { type: 'separator' },
        {
          label: 'New Profile Window',
          click: () => {
            callbacks.newProfileWindow?.();
          },
        },
        {
          label: 'Manage Profiles…',
          click: () => {
            callbacks.manageProfiles?.();
          },
        },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        { type: 'separator' },
        {
          label: 'Select Next Tab',
          accelerator: 'Control+Tab',
          click: () => {
            callbacks.selectNextTab?.();
          },
        },
        {
          label: 'Select Previous Tab',
          accelerator: 'Control+Shift+Tab',
          click: () => {
            callbacks.selectPreviousTab?.();
          },
        },
        { type: 'separator' },
        {
          label: 'Pin / Unpin Active Tab',
          click: () => {
            callbacks.togglePinActiveTab?.();
          },
        },
        { type: 'separator' },
        { role: 'front' },
      ],
    },
  ];
}

function loadElectronMenuDefaults(): { appName?: string; menu: ElectronMenuLike | null } {
  try {
    // Lazy require keeps this module runnable in pure Node unit tests without Electron.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require('electron') as {
      app?: { name?: string };
      Menu?: ElectronMenuLike;
    };
    return {
      appName:
        typeof electron.app?.name === 'string' && electron.app.name.length > 0
          ? electron.app.name
          : undefined,
      menu: electron.Menu ?? null,
    };
  } catch {
    return { menu: null };
  }
}

export function installAppMenu(
  callbacks: AppMenuCallbacks,
  options: InstallAppMenuOptions = {},
): Menu | null {
  const defaults =
    options.menu === undefined ? loadElectronMenuDefaults() : { appName: undefined, menu: options.menu };
  const menuApi = options.menu ?? defaults.menu;
  if (!menuApi) return null;

  const template = buildAppMenuTemplate(callbacks, {
    appName: options.appName ?? defaults.appName,
    platform: options.platform,
    profiles: options.profiles,
    activeProfileId: options.activeProfileId,
    updateReadyVersion: options.updateReadyVersion,
  });
  const built = menuApi.buildFromTemplate(template);
  menuApi.setApplicationMenu(built);
  return built;
}
