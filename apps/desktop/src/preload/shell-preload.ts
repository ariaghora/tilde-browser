/**
 * Sandboxed preload for the Tilde chrome (shell) WebContentsView.
 * Exposes `window.tilde` following `TildeShellBridge`.
 *
 * NOTE: sandboxed preload scripts cannot require local modules, so the IPC
 * channel strings are repeated verbatim from `src/shared/contract.ts`.
 */

import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type {
  ClearBrowsingDataRequest,
  ClearBrowsingDataResult,
  CreateProfileInput,
  DevToolsMode,
  DockDirection,
  ExtensionLoadResult,
  ExtensionSnapshot,
  GeneratedPasswordResult,
  GeneratePasswordOptions,
  IPC_CHANNELS,
  LinkDragStartPayload,
  LinkDropPayload,
  NeverSaveOriginEntry,
  PasswordCopyResult,
  PasswordEntrySummary,
  PaneTranslationState,
  PasswordExportResult,
  PasswordImportResult,
  PasswordRevealResult,
  PasswordSavePromptDecision,
  PermissionDecision,
  ProfileSummary,
  Rect,
  SavePasswordInput,
  SiteInfoSnapshot,
  SitePermissionEntry,
  SitePermissionKind,
  SwapDirection,
  TabBarMode,
  SwipeGestureSnapshot,
  TildeSettings,
  TildeSettingsPatch,
  TildeShellBridge,
  TopPopoverState,
  TranslatePaneOptions,
  TranslationDisplayMode,
  TranslationLanguageOption,
  UpdatePasswordInput,
  UpdateProfileInput,
  UpdateStatusSnapshot,
  UrlSuggestion,
  WebAuthnCapabilityStatus,
  WebAuthnMethodChoice,
  WebStoreInstallResult,
  WebStoreInstallSource,
  WorkspaceSnapshot,
} from '../shared/contract';

const CH: typeof IPC_CHANNELS.shell = {
  getState: 'tilde:get-state',
  stateChanged: 'tilde:state-changed',
  createTab: 'tilde:create-tab',
  selectTab: 'tilde:select-tab',
  closeTab: 'tilde:close-tab',
  toggleTabBar: 'tilde:toggle-tab-bar',
  toggleTabBarOrientation: 'tilde:toggle-tab-bar-orientation',
  setTabBarMode: 'tilde:set-tab-bar-mode',
  resizeSidebar: 'tilde:resize-sidebar',
  focusPane: 'tilde:focus-pane',
  navigatePane: 'tilde:navigate-pane',
  reloadPane: 'tilde:reload-pane',
  goBack: 'tilde:go-back',
  goForward: 'tilde:go-forward',
  splitPane: 'tilde:split-pane',
  closePane: 'tilde:close-pane',
  resizeGutter: 'tilde:resize-gutter',
  startPaneDrag: 'tilde:start-pane-drag',
  updatePaneDrag: 'tilde:update-pane-drag',
  endPaneDrag: 'tilde:end-pane-drag',
  startLinkDrag: 'tilde:start-link-drag',
  endLinkDrag: 'tilde:end-link-drag',
  togglePaneHeaderAutoHide: 'tilde:toggle-pane-header-auto-hide',
  setPaneHeaderAutoHide: 'tilde:set-pane-header-auto-hide',
  holdPaneHeader: 'tilde:hold-pane-header',
  floatPane: 'tilde:float-pane',
  dockFloatingPane: 'tilde:dock-floating-pane',
  moveFloatingPane: 'tilde:move-floating-pane',
  resizeFloatingPane: 'tilde:resize-floating-pane',
  focusFloatingPane: 'tilde:focus-floating-pane',
  setFloatingPaneAlwaysOnTop: 'tilde:set-floating-pane-always-on-top',
  openCommandBar: 'tilde:open-command-bar',
  closeCommandBar: 'tilde:close-command-bar',
  reopenLastClosed: 'tilde:reopen-last-closed',
  openFindInPage: 'tilde:open-find-in-page',
  findInPage: 'tilde:find-in-page',
  stopFindInPage: 'tilde:stop-find-in-page',
  queryUrlSuggestions: 'tilde:query-url-suggestions',
  toggleBookmark: 'tilde:toggle-bookmark',
  setPaneZoom: 'tilde:set-pane-zoom',
  resetPaneZoom: 'tilde:reset-pane-zoom',
  togglePaneMute: 'tilde:toggle-pane-mute',
  toggleTabMute: 'tilde:toggle-tab-mute',
  pauseDownload: 'tilde:pause-download',
  resumeDownload: 'tilde:resume-download',
  cancelDownload: 'tilde:cancel-download',
  openDownload: 'tilde:open-download',
  revealDownload: 'tilde:reveal-download',
  clearCompletedDownloads: 'tilde:clear-completed-downloads',
  removeDownload: 'tilde:remove-download',
  reorderTab: 'tilde:reorder-tab',
  listExtensions: 'tilde:list-extensions',
  pickAndLoadExtension: 'tilde:pick-and-load-extension',
  loadExtension: 'tilde:load-extension',
  toggleExtensionEnabled: 'tilde:toggle-extension-enabled',
  toggleExtensionPinned: 'tilde:toggle-extension-pinned',
  reloadExtension: 'tilde:reload-extension',
  openExtensionOptions: 'tilde:open-extension-options',
  removeExtension: 'tilde:remove-extension',
  openExtensionPopup: 'tilde:open-extension-popup',
  closeExtensionPopup: 'tilde:close-extension-popup',
  toggleExtensionsManager: 'tilde:toggle-extensions-manager',
  closeExtensionsManager: 'tilde:close-extensions-manager',
  installExtensionFromWebStore: 'tilde:install-extension-from-webstore',
  confirmWebStoreInstall: 'tilde:confirm-webstore-install',
  cancelWebStoreInstall: 'tilde:cancel-webstore-install',
  openDevTools: 'tilde:open-devtools',
  toggleDevTools: 'tilde:toggle-devtools',
  closeDevTools: 'tilde:close-devtools',
  newWindow: 'tilde:new-window',
  closeWindow: 'tilde:close-window',
  startTabDrag: 'tilde:start-tab-drag',
  endTabDrag: 'tilde:end-tab-drag',
  acceptCrossWindowTabDrop: 'tilde:accept-cross-window-tab-drop',
  detachTabToNewWindow: 'tilde:detach-tab-to-new-window',
  detachPaneToNewWindow: 'tilde:detach-pane-to-new-window',
  getSwipeGestureState: 'tilde:get-swipe-gesture-state',
  swipeGestureChanged: 'tilde:swipe-gesture-changed',
  getSettings: 'tilde:get-settings',
  updateSettings: 'tilde:update-settings',
  resetSettings: 'tilde:reset-settings',
  openSettings: 'tilde:open-settings',
  closeSettings: 'tilde:close-settings',
  pickDownloadDirectory: 'tilde:pick-download-directory',
  clearBrowsingData: 'tilde:clear-browsing-data',
  clearSiteData: 'tilde:clear-site-data',
  getSiteInfo: 'tilde:get-site-info',
  listSitePermissions: 'tilde:list-site-permissions',
  setSitePermission: 'tilde:set-site-permission',
  clearSitePermissions: 'tilde:clear-site-permissions',
  respondPermissionPrompt: 'tilde:respond-permission-prompt',
  retryPane: 'tilde:retry-pane',
  printPane: 'tilde:print-pane',
  viewPaneSource: 'tilde:view-pane-source',
  copyPaneUrl: 'tilde:copy-pane-url',
  respondHttpAuth: 'tilde:respond-http-auth',
  dismissToast: 'tilde:dismiss-toast',
  toggleZoomPane: 'tilde:toggle-zoom-pane',
  equalizeSplits: 'tilde:equalize-splits',
  rotateSplit: 'tilde:rotate-split',
  swapPane: 'tilde:swap-pane',
  focusPaneInDirection: 'tilde:focus-pane-in-direction',
  cycleTab: 'tilde:cycle-tab',
  selectTabByIndex: 'tilde:select-tab-by-index',
  setTabPinned: 'tilde:set-tab-pinned',
  renameTab: 'tilde:rename-tab',
  requestTabRename: 'tilde:request-tab-rename',
  duplicateTab: 'tilde:duplicate-tab',
  duplicatePane: 'tilde:duplicate-pane',
  sleepPane: 'tilde:sleep-pane',
  wakePane: 'tilde:wake-pane',
  sleepInactivePanesNow: 'tilde:sleep-inactive-panes-now',
  openTopPopover: 'tilde:open-top-popover',
  closeTopPopover: 'tilde:close-top-popover',
  listProfiles: 'tilde:list-profiles',
  createProfile: 'tilde:create-profile',
  updateProfile: 'tilde:update-profile',
  deleteProfile: 'tilde:delete-profile',
  switchProfile: 'tilde:switch-profile',
  openProfileWindow: 'tilde:open-profile-window',
  getUpdateStatus: 'tilde:get-update-status',
  checkForUpdates: 'tilde:check-for-updates',
  quitAndInstallUpdate: 'tilde:quit-and-install-update',
  cancelUpdateDownload: 'tilde:cancel-update-download',
  respondWebAuthnAccount: 'tilde:respond-webauthn-account',
  getWebAuthnStatus: 'tilde:get-webauthn-status',
  chooseWebAuthnMethod: 'tilde:choose-webauthn-method',
  cancelWebAuthnHybrid: 'tilde:cancel-webauthn-hybrid',
  retryWebAuthnHybrid: 'tilde:retry-webauthn-hybrid',
  listPasswords: 'tilde:list-passwords',
  savePassword: 'tilde:save-password',
  updatePassword: 'tilde:update-password',
  deletePassword: 'tilde:delete-password',
  revealPassword: 'tilde:reveal-password',
  copyPassword: 'tilde:copy-password',
  generatePassword: 'tilde:generate-password',
  listNeverSavePasswordOrigins: 'tilde:list-never-save-password-origins',
  removeNeverSavePasswordOrigin: 'tilde:remove-never-save-password-origin',
  importPasswordsCsv: 'tilde:import-passwords-csv',
  exportPasswordsCsv: 'tilde:export-passwords-csv',
  selectPasswordAutofill: 'tilde:select-password-autofill',
  fillGeneratedPassword: 'tilde:fill-generated-password',
  respondPasswordSavePrompt: 'tilde:respond-password-save-prompt',
} as const;

const TRANSLATION_CH: typeof IPC_CHANNELS.translation = {
  getPaneState: 'tilde:translation:get-pane-state',
  translatePane: 'tilde:translation:translate-pane',
  setTargetLanguage: 'tilde:translation:set-target-language',
  setDisplayMode: 'tilde:translation:set-display-mode',
  revertPane: 'tilde:translation:revert-pane',
  setNeverTranslateSite: 'tilde:translation:set-never-translate-site',
  setNeverTranslateLanguage: 'tilde:translation:set-never-translate-language',
  listLanguages: 'tilde:translation:list-languages',
  detectPaneLanguage: 'tilde:translation:detect-pane-language',
} as const;

function invokeState(channel: string, ...args: unknown[]): Promise<WorkspaceSnapshot> {
  return ipcRenderer.invoke(channel, ...args) as Promise<WorkspaceSnapshot>;
}

function invokeVoid(channel: string, ...args: unknown[]): Promise<void> {
  return ipcRenderer.invoke(channel, ...args) as Promise<void>;
}

const bridge: Required<TildeShellBridge> = {
  getState(): Promise<WorkspaceSnapshot> {
    return invokeState(CH.getState);
  },

  onStateChange(listener: (state: WorkspaceSnapshot) => void): () => void {
    const handler = (_event: IpcRendererEvent, state: WorkspaceSnapshot): void => {
      listener(state);
    };
    ipcRenderer.on(CH.stateChanged, handler);
    return () => {
      ipcRenderer.removeListener(CH.stateChanged, handler);
    };
  },

  createTab(options?: { url?: string }): Promise<void> {
    return invokeVoid(CH.createTab, options);
  },

  selectTab(tabId: string): Promise<void> {
    return invokeVoid(CH.selectTab, tabId);
  },

  closeTab(tabId: string): Promise<void> {
    return invokeVoid(CH.closeTab, tabId);
  },

  toggleTabBar(): Promise<void> {
    return invokeVoid(CH.toggleTabBar);
  },

  toggleTabBarOrientation(): Promise<void> {
    return invokeVoid(CH.toggleTabBarOrientation);
  },

  setTabBarMode(mode: TabBarMode): Promise<void> {
    return invokeVoid(CH.setTabBarMode, mode);
  },

  resizeSidebar(width: number): Promise<void> {
    return invokeVoid(CH.resizeSidebar, width);
  },

  focusPane(paneId: string): Promise<void> {
    return invokeVoid(CH.focusPane, paneId);
  },

  navigatePane(paneId: string, input: string): Promise<void> {
    return invokeVoid(CH.navigatePane, paneId, input);
  },

  reloadPane(paneId: string, options?: { ignoreCache?: boolean }): Promise<void> {
    return options
      ? invokeVoid(CH.reloadPane, paneId, options)
      : invokeVoid(CH.reloadPane, paneId);
  },

  goBack(paneId: string): Promise<void> {
    return invokeVoid(CH.goBack, paneId);
  },

  goForward(paneId: string): Promise<void> {
    return invokeVoid(CH.goForward, paneId);
  },

  splitPane(paneId: string, direction: DockDirection, url?: string): Promise<void> {
    return invokeVoid(CH.splitPane, paneId, direction, url);
  },

  closePane(paneId: string): Promise<void> {
    return invokeVoid(CH.closePane, paneId);
  },

  resizeGutter(splitPath: string, deltaPx: number): Promise<void> {
    return invokeVoid(CH.resizeGutter, splitPath, deltaPx);
  },

  startPaneDrag(paneId: string, pointerX: number, pointerY: number): Promise<void> {
    return invokeVoid(CH.startPaneDrag, paneId, pointerX, pointerY);
  },

  updatePaneDrag(
    pointerX: number,
    pointerY: number,
    shiftPressed: boolean,
    altPressed?: boolean,
  ): Promise<void> {
    return invokeVoid(CH.updatePaneDrag, pointerX, pointerY, shiftPressed === true, altPressed === true);
  },

  endPaneDrag(commit: boolean): Promise<void> {
    return invokeVoid(CH.endPaneDrag, commit === true);
  },

  startLinkDrag(payload: LinkDragStartPayload): Promise<void> {
    return invokeVoid(CH.startLinkDrag, payload);
  },

  endLinkDrag(commit: boolean, payload?: LinkDropPayload): Promise<void> {
    return invokeVoid(CH.endLinkDrag, commit === true, payload);
  },

  togglePaneHeaderAutoHide(): Promise<void> {
    return invokeVoid(CH.togglePaneHeaderAutoHide);
  },

  setPaneHeaderAutoHide(enabled: boolean): Promise<void> {
    return invokeVoid(CH.setPaneHeaderAutoHide, enabled === true);
  },

  holdPaneHeader(hold: boolean): Promise<void> {
    return invokeVoid(CH.holdPaneHeader, hold === true);
  },

  floatPane(paneId: string, rect?: Rect): Promise<void> {
    return invokeVoid(CH.floatPane, paneId, rect);
  },

  dockFloatingPane(
    paneId: string,
    targetPaneId?: string,
    direction?: DockDirection,
  ): Promise<void> {
    return invokeVoid(CH.dockFloatingPane, paneId, targetPaneId, direction);
  },

  moveFloatingPane(paneId: string, x: number, y: number): Promise<void> {
    return invokeVoid(CH.moveFloatingPane, paneId, x, y);
  },

  resizeFloatingPane(paneId: string, rect: Rect): Promise<void> {
    return invokeVoid(CH.resizeFloatingPane, paneId, rect);
  },

  focusFloatingPane(paneId: string): Promise<void> {
    return invokeVoid(CH.focusFloatingPane, paneId);
  },

  setFloatingPaneAlwaysOnTop(paneId: string, alwaysOnTop: boolean): Promise<void> {
    return invokeVoid(CH.setFloatingPaneAlwaysOnTop, paneId, alwaysOnTop === true);
  },

  openCommandBar(initialQuery?: string): Promise<void> {
    return invokeVoid(CH.openCommandBar, initialQuery);
  },

  closeCommandBar(): Promise<void> {
    return invokeVoid(CH.closeCommandBar);
  },

  reopenLastClosed(): Promise<void> {
    return invokeVoid(CH.reopenLastClosed);
  },

  openFindInPage(paneId?: string): Promise<void> {
    return invokeVoid(CH.openFindInPage, paneId);
  },

  findInPage(
    paneId: string,
    query: string,
    options?: { forward?: boolean; findNext?: boolean; matchCase?: boolean },
  ): Promise<void> {
    return invokeVoid(CH.findInPage, paneId, query, options);
  },

  stopFindInPage(paneId: string, clearSelection?: boolean): Promise<void> {
    return invokeVoid(CH.stopFindInPage, paneId, clearSelection !== false);
  },

  queryUrlSuggestions(query: string, paneId?: string): Promise<UrlSuggestion[]> {
    return ipcRenderer.invoke(CH.queryUrlSuggestions, query, paneId) as Promise<UrlSuggestion[]>;
  },

  toggleBookmark(paneId: string): Promise<void> {
    return invokeVoid(CH.toggleBookmark, paneId);
  },

  setPaneZoom(paneId: string, zoomLevel: number): Promise<void> {
    return invokeVoid(CH.setPaneZoom, paneId, zoomLevel);
  },

  resetPaneZoom(paneId: string): Promise<void> {
    return invokeVoid(CH.resetPaneZoom, paneId);
  },

  togglePaneMute(paneId: string): Promise<void> {
    return invokeVoid(CH.togglePaneMute, paneId);
  },

  toggleTabMute(tabId: string): Promise<void> {
    return invokeVoid(CH.toggleTabMute, tabId);
  },

  pauseDownload(downloadId: string): Promise<void> {
    return invokeVoid(CH.pauseDownload, downloadId);
  },

  resumeDownload(downloadId: string): Promise<void> {
    return invokeVoid(CH.resumeDownload, downloadId);
  },

  cancelDownload(downloadId: string): Promise<void> {
    return invokeVoid(CH.cancelDownload, downloadId);
  },

  openDownload(downloadId: string): Promise<void> {
    return invokeVoid(CH.openDownload, downloadId);
  },

  revealDownload(downloadId: string): Promise<void> {
    return invokeVoid(CH.revealDownload, downloadId);
  },

  clearCompletedDownloads(): Promise<void> {
    return invokeVoid(CH.clearCompletedDownloads);
  },

  removeDownload(downloadId: string): Promise<void> {
    return invokeVoid(CH.removeDownload, downloadId);
  },

  reorderTab(tabId: string, beforeTabId?: string): Promise<void> {
    return invokeVoid(CH.reorderTab, tabId, beforeTabId);
  },

  listExtensions(): Promise<ExtensionSnapshot[]> {
    return ipcRenderer.invoke(CH.listExtensions) as Promise<ExtensionSnapshot[]>;
  },

  pickAndLoadExtension(): Promise<ExtensionLoadResult> {
    return ipcRenderer.invoke(CH.pickAndLoadExtension) as Promise<ExtensionLoadResult>;
  },

  loadExtension(targetPath: string): Promise<ExtensionLoadResult> {
    return ipcRenderer.invoke(CH.loadExtension, targetPath) as Promise<ExtensionLoadResult>;
  },

  async installUnpackedExtension(directoryPath?: string): Promise<ExtensionSnapshot | null> {
    const result = (await (directoryPath
      ? ipcRenderer.invoke(CH.loadExtension, directoryPath)
      : ipcRenderer.invoke(CH.pickAndLoadExtension))) as ExtensionLoadResult;
    if (result?.canceled) return null;
    if (result?.error && !result.extension) throw new Error(result.error);
    return result?.extension ?? null;
  },

  toggleExtensionEnabled(
    extensionId: string,
    enabled?: boolean,
  ): Promise<ExtensionSnapshot | null> {
    return ipcRenderer.invoke(CH.toggleExtensionEnabled, extensionId, enabled) as Promise<ExtensionSnapshot | null>;
  },

  setExtensionEnabled(
    extensionId: string,
    enabled: boolean,
  ): Promise<ExtensionSnapshot | null> {
    return ipcRenderer.invoke(CH.toggleExtensionEnabled, extensionId, enabled === true) as Promise<ExtensionSnapshot | null>;
  },

  toggleExtensionPinned(extensionId: string, pinned?: boolean): Promise<ExtensionSnapshot | null> {
    return ipcRenderer.invoke(CH.toggleExtensionPinned, extensionId, pinned) as Promise<ExtensionSnapshot | null>;
  },

  setExtensionPinned(
    extensionId: string,
    pinned: boolean,
  ): Promise<ExtensionSnapshot | null> {
    return ipcRenderer.invoke(CH.toggleExtensionPinned, extensionId, pinned === true) as Promise<ExtensionSnapshot | null>;
  },

  reloadExtension(extensionId: string): Promise<ExtensionSnapshot | null> {
    return ipcRenderer.invoke(CH.reloadExtension, extensionId) as Promise<ExtensionSnapshot | null>;
  },

  openExtensionOptions(extensionId: string): Promise<void> {
    return invokeVoid(CH.openExtensionOptions, extensionId);
  },

  removeExtension(extensionId: string): Promise<boolean> {
    return ipcRenderer.invoke(CH.removeExtension, extensionId) as Promise<boolean>;
  },

  openExtensionPopup(extensionId: string, anchorRect?: Rect): Promise<void> {
    return invokeVoid(CH.openExtensionPopup, extensionId, anchorRect);
  },

  closeExtensionPopup(): Promise<void> {
    return invokeVoid(CH.closeExtensionPopup);
  },

  toggleExtensionsManager(anchorRect?: Rect, placement?: 'top' | 'side'): Promise<void> {
    return invokeVoid(CH.toggleExtensionsManager, anchorRect, placement);
  },

  closeExtensionsManager(): Promise<void> {
    return invokeVoid(CH.closeExtensionsManager);
  },

  installExtensionFromWebStore(
    input: string,
    options?: { paneId?: string; source?: WebStoreInstallSource },
  ): Promise<WebStoreInstallResult> {
    return ipcRenderer.invoke(
      CH.installExtensionFromWebStore,
      input,
      options,
    ) as Promise<WebStoreInstallResult>;
  },

  confirmWebStoreInstall(requestId: string): Promise<WebStoreInstallResult> {
    return ipcRenderer.invoke(
      CH.confirmWebStoreInstall,
      requestId,
    ) as Promise<WebStoreInstallResult>;
  },

  cancelWebStoreInstall(requestId: string): Promise<boolean> {
    return ipcRenderer.invoke(CH.cancelWebStoreInstall, requestId) as Promise<boolean>;
  },

  openDevTools(paneId: string, mode?: DevToolsMode): Promise<void> {
    return invokeVoid(CH.openDevTools, paneId, mode);
  },

  toggleDevTools(paneId: string, mode?: DevToolsMode): Promise<void> {
    return invokeVoid(CH.toggleDevTools, paneId, mode);
  },

  closeDevTools(paneId: string): Promise<void> {
    return invokeVoid(CH.closeDevTools, paneId);
  },

  newWindow(): Promise<void> {
    return invokeVoid(CH.newWindow);
  },

  closeWindow(): Promise<void> {
    return invokeVoid(CH.closeWindow);
  },

  startTabDrag(tabId: string): Promise<void> {
    return invokeVoid(CH.startTabDrag, tabId);
  },

  endTabDrag(
    tabId: string,
    screenX: number,
    screenY: number,
    droppedOutside?: boolean,
  ): Promise<void> {
    return invokeVoid(CH.endTabDrag, tabId, screenX, screenY, droppedOutside === true);
  },

  acceptCrossWindowTabDrop(
    sourceWindowId: number,
    tabId: string,
    beforeTabId?: string,
  ): Promise<void> {
    return invokeVoid(CH.acceptCrossWindowTabDrop, sourceWindowId, tabId, beforeTabId);
  },

  detachTabToNewWindow(tabId: string, screenX?: number, screenY?: number): Promise<void> {
    return invokeVoid(CH.detachTabToNewWindow, tabId, screenX, screenY);
  },

  detachPaneToNewWindow(paneId: string, screenX?: number, screenY?: number): Promise<void> {
    return invokeVoid(CH.detachPaneToNewWindow, paneId, screenX, screenY);
  },

  getSwipeGestureState(): Promise<SwipeGestureSnapshot | null> {
    return ipcRenderer.invoke(CH.getSwipeGestureState) as Promise<SwipeGestureSnapshot | null>;
  },

  onSwipeGestureChange(listener: (state: SwipeGestureSnapshot | null) => void): () => void {
    const handler = (_event: IpcRendererEvent, state: SwipeGestureSnapshot | null): void => {
      listener(state);
    };
    ipcRenderer.on(CH.swipeGestureChanged, handler);
    return () => {
      ipcRenderer.removeListener(CH.swipeGestureChanged, handler);
    };
  },

  getSettings(): Promise<TildeSettings> {
    return ipcRenderer.invoke(CH.getSettings) as Promise<TildeSettings>;
  },

  updateSettings(patch: TildeSettingsPatch): Promise<TildeSettings> {
    return ipcRenderer.invoke(CH.updateSettings, patch) as Promise<TildeSettings>;
  },

  resetSettings(): Promise<TildeSettings> {
    return ipcRenderer.invoke(CH.resetSettings) as Promise<TildeSettings>;
  },

  openSettings(section?: string): Promise<void> {
    return invokeVoid(CH.openSettings, section);
  },

  closeSettings(): Promise<void> {
    return invokeVoid(CH.closeSettings);
  },

  pickDownloadDirectory(): Promise<string | null> {
    return ipcRenderer.invoke(CH.pickDownloadDirectory) as Promise<string | null>;
  },

  clearBrowsingData(req: ClearBrowsingDataRequest): Promise<ClearBrowsingDataResult> {
    return ipcRenderer.invoke(CH.clearBrowsingData, req) as Promise<ClearBrowsingDataResult>;
  },

  clearSiteData(originOrUrl: string, reloadPaneId?: string): Promise<ClearBrowsingDataResult> {
    return ipcRenderer.invoke(
      CH.clearSiteData,
      originOrUrl,
      reloadPaneId,
    ) as Promise<ClearBrowsingDataResult>;
  },

  getSiteInfo(paneId: string): Promise<SiteInfoSnapshot | null> {
    return ipcRenderer.invoke(CH.getSiteInfo, paneId) as Promise<SiteInfoSnapshot | null>;
  },

  listSitePermissions(): Promise<SitePermissionEntry[]> {
    return ipcRenderer.invoke(CH.listSitePermissions) as Promise<SitePermissionEntry[]>;
  },

  setSitePermission(
    origin: string,
    permission: SitePermissionKind,
    decision: PermissionDecision,
  ): Promise<void> {
    return invokeVoid(CH.setSitePermission, origin, permission, decision);
  },

  clearSitePermissions(origin?: string): Promise<void> {
    return invokeVoid(CH.clearSitePermissions, origin);
  },

  respondPermissionPrompt(
    promptId: string,
    decision: PermissionDecision,
    remember: boolean,
  ): Promise<void> {
    return invokeVoid(CH.respondPermissionPrompt, promptId, decision, remember === true);
  },

  retryPane(paneId: string): Promise<void> {
    return invokeVoid(CH.retryPane, paneId);
  },

  printPane(paneId: string): Promise<void> {
    return invokeVoid(CH.printPane, paneId);
  },

  viewPaneSource(paneId: string): Promise<void> {
    return invokeVoid(CH.viewPaneSource, paneId);
  },

  copyPaneUrl(paneId: string): Promise<void> {
    return invokeVoid(CH.copyPaneUrl, paneId);
  },

  respondHttpAuth(
    promptId: string,
    username: string,
    password: string,
    cancelled?: boolean,
  ): Promise<void> {
    return invokeVoid(CH.respondHttpAuth, promptId, username, password, cancelled === true);
  },

  dismissToast(toastId: string): Promise<void> {
    return invokeVoid(CH.dismissToast, toastId);
  },

  toggleZoomPane(paneId?: string): Promise<void> {
    return invokeVoid(CH.toggleZoomPane, paneId);
  },

  equalizeSplits(): Promise<void> {
    return invokeVoid(CH.equalizeSplits);
  },

  rotateSplit(paneId?: string): Promise<void> {
    return invokeVoid(CH.rotateSplit, paneId);
  },

  swapPane(direction: SwapDirection, paneId?: string): Promise<void> {
    return invokeVoid(CH.swapPane, direction, paneId);
  },

  focusPaneInDirection(direction: SwapDirection | DockDirection): Promise<void> {
    return invokeVoid(CH.focusPaneInDirection, direction);
  },

  cycleTab(delta: 1 | -1): Promise<void> {
    return invokeVoid(CH.cycleTab, delta);
  },

  selectTabByIndex(index: number): Promise<void> {
    return invokeVoid(CH.selectTabByIndex, index);
  },

  setTabPinned(tabId: string, pinned: boolean): Promise<void> {
    return invokeVoid(CH.setTabPinned, tabId, pinned === true);
  },

  renameTab(tabId: string, title: string): Promise<void> {
    return invokeVoid(CH.renameTab, tabId, title);
  },

  requestTabRename(tabId?: string): Promise<void> {
    return invokeVoid(CH.requestTabRename, tabId);
  },

  duplicateTab(tabId?: string): Promise<void> {
    return invokeVoid(CH.duplicateTab, tabId);
  },

  duplicatePane(paneId?: string): Promise<void> {
    return invokeVoid(CH.duplicatePane, paneId);
  },

  sleepPane(paneId: string): Promise<void> {
    return invokeVoid(CH.sleepPane, paneId);
  },

  wakePane(paneId: string): Promise<void> {
    return invokeVoid(CH.wakePane, paneId);
  },

  sleepInactivePanesNow(): Promise<void> {
    return invokeVoid(CH.sleepInactivePanesNow);
  },

  openTopPopover(state: TopPopoverState): Promise<void> {
    return invokeVoid(CH.openTopPopover, state);
  },

  closeTopPopover(): Promise<void> {
    return invokeVoid(CH.closeTopPopover);
  },

  listProfiles(): Promise<ProfileSummary[]> {
    return ipcRenderer.invoke(CH.listProfiles) as Promise<ProfileSummary[]>;
  },

  createProfile(input: CreateProfileInput): Promise<ProfileSummary> {
    return ipcRenderer.invoke(CH.createProfile, input) as Promise<ProfileSummary>;
  },

  updateProfile(profileId: string, patch: UpdateProfileInput): Promise<ProfileSummary> {
    return ipcRenderer.invoke(CH.updateProfile, profileId, patch) as Promise<ProfileSummary>;
  },

  deleteProfile(profileId: string): Promise<boolean> {
    return ipcRenderer.invoke(CH.deleteProfile, profileId) as Promise<boolean>;
  },

  switchProfile(profileId: string): Promise<void> {
    return invokeVoid(CH.switchProfile, profileId);
  },

  openProfileWindow(profileId: string): Promise<void> {
    return invokeVoid(CH.openProfileWindow, profileId);
  },

  getUpdateStatus(): Promise<UpdateStatusSnapshot> {
    return ipcRenderer.invoke(CH.getUpdateStatus) as Promise<UpdateStatusSnapshot>;
  },

  checkForUpdates(): Promise<UpdateStatusSnapshot> {
    return ipcRenderer.invoke(CH.checkForUpdates) as Promise<UpdateStatusSnapshot>;
  },

  quitAndInstallUpdate(): Promise<boolean> {
    return ipcRenderer.invoke(CH.quitAndInstallUpdate) as Promise<boolean>;
  },

  cancelUpdateDownload(): Promise<boolean> {
    return ipcRenderer.invoke(CH.cancelUpdateDownload) as Promise<boolean>;
  },

  respondWebAuthnAccount(requestId: string, credentialId: string | null): Promise<boolean> {
    return ipcRenderer.invoke(CH.respondWebAuthnAccount, requestId, credentialId) as Promise<boolean>;
  },

  getWebAuthnStatus(): Promise<WebAuthnCapabilityStatus> {
    return ipcRenderer.invoke(CH.getWebAuthnStatus) as Promise<WebAuthnCapabilityStatus>;
  },

  chooseWebAuthnMethod(requestId: string, method: WebAuthnMethodChoice): Promise<boolean> {
    return ipcRenderer.invoke(CH.chooseWebAuthnMethod, requestId, method) as Promise<boolean>;
  },

  cancelWebAuthnHybrid(requestId: string): Promise<boolean> {
    return ipcRenderer.invoke(CH.cancelWebAuthnHybrid, requestId) as Promise<boolean>;
  },

  retryWebAuthnHybrid(requestId: string): Promise<boolean> {
    return ipcRenderer.invoke(CH.retryWebAuthnHybrid, requestId) as Promise<boolean>;
  },

  listPasswords(query?: string): Promise<PasswordEntrySummary[]> {
    return ipcRenderer.invoke(CH.listPasswords, query) as Promise<PasswordEntrySummary[]>;
  },

  savePassword(input: SavePasswordInput): Promise<PasswordEntrySummary> {
    return ipcRenderer.invoke(CH.savePassword, input) as Promise<PasswordEntrySummary>;
  },

  updatePassword(id: string, patch: UpdatePasswordInput): Promise<PasswordEntrySummary | null> {
    return ipcRenderer.invoke(
      CH.updatePassword,
      id,
      patch,
    ) as Promise<PasswordEntrySummary | null>;
  },

  deletePassword(id: string): Promise<boolean> {
    return ipcRenderer.invoke(CH.deletePassword, id) as Promise<boolean>;
  },

  revealPassword(id: string): Promise<PasswordRevealResult> {
    return ipcRenderer.invoke(CH.revealPassword, id) as Promise<PasswordRevealResult>;
  },

  copyPassword(id: string): Promise<PasswordCopyResult> {
    return ipcRenderer.invoke(CH.copyPassword, id) as Promise<PasswordCopyResult>;
  },

  generatePassword(options?: GeneratePasswordOptions): Promise<GeneratedPasswordResult> {
    return ipcRenderer.invoke(CH.generatePassword, options) as Promise<GeneratedPasswordResult>;
  },

  listNeverSavePasswordOrigins(): Promise<NeverSaveOriginEntry[]> {
    return ipcRenderer.invoke(CH.listNeverSavePasswordOrigins) as Promise<NeverSaveOriginEntry[]>;
  },

  removeNeverSavePasswordOrigin(origin: string): Promise<boolean> {
    return ipcRenderer.invoke(CH.removeNeverSavePasswordOrigin, origin) as Promise<boolean>;
  },

  importPasswordsCsv(filePath?: string): Promise<PasswordImportResult> {
    return ipcRenderer.invoke(CH.importPasswordsCsv, filePath) as Promise<PasswordImportResult>;
  },

  exportPasswordsCsv(filePath?: string): Promise<PasswordExportResult> {
    return ipcRenderer.invoke(CH.exportPasswordsCsv, filePath) as Promise<PasswordExportResult>;
  },

  selectPasswordAutofill(paneId: string, entryId: string): Promise<boolean> {
    return ipcRenderer.invoke(CH.selectPasswordAutofill, paneId, entryId) as Promise<boolean>;
  },

  fillGeneratedPassword(
    paneId: string,
    options?: GeneratePasswordOptions,
  ): Promise<boolean> {
    return ipcRenderer.invoke(CH.fillGeneratedPassword, paneId, options) as Promise<boolean>;
  },

  respondPasswordSavePrompt(
    promptId: string,
    decision: PasswordSavePromptDecision,
    options?: { username?: string },
  ): Promise<boolean> {
    return ipcRenderer.invoke(
      CH.respondPasswordSavePrompt,
      promptId,
      decision,
      options,
    ) as Promise<boolean>;
  },

  getPaneTranslationState(paneId: string): Promise<PaneTranslationState | null> {
    return ipcRenderer.invoke(
      TRANSLATION_CH.getPaneState,
      paneId,
    ) as Promise<PaneTranslationState | null>;
  },

  translatePane(
    paneId: string,
    options?: TranslatePaneOptions,
  ): Promise<PaneTranslationState | null> {
    return ipcRenderer.invoke(
      TRANSLATION_CH.translatePane,
      paneId,
      options,
    ) as Promise<PaneTranslationState | null>;
  },

  setPaneTranslationTargetLanguage(
    paneId: string,
    targetLanguage: string,
  ): Promise<PaneTranslationState | null> {
    return ipcRenderer.invoke(
      TRANSLATION_CH.setTargetLanguage,
      paneId,
      targetLanguage,
    ) as Promise<PaneTranslationState | null>;
  },

  setPaneTranslationMode(
    paneId: string,
    mode: TranslationDisplayMode,
  ): Promise<PaneTranslationState | null> {
    return ipcRenderer.invoke(
      TRANSLATION_CH.setDisplayMode,
      paneId,
      mode,
    ) as Promise<PaneTranslationState | null>;
  },

  revertPaneTranslation(paneId: string): Promise<PaneTranslationState | null> {
    return ipcRenderer.invoke(
      TRANSLATION_CH.revertPane,
      paneId,
    ) as Promise<PaneTranslationState | null>;
  },

  setNeverTranslateSite(
    hostOrUrl: string,
    neverTranslate: boolean,
    paneId?: string,
  ): Promise<boolean> {
    return ipcRenderer.invoke(
      TRANSLATION_CH.setNeverTranslateSite,
      hostOrUrl,
      neverTranslate,
      paneId,
    ) as Promise<boolean>;
  },

  setNeverTranslateLanguage(
    languageCode: string,
    neverTranslate: boolean,
    paneId?: string,
  ): Promise<boolean> {
    return ipcRenderer.invoke(
      TRANSLATION_CH.setNeverTranslateLanguage,
      languageCode,
      neverTranslate,
      paneId,
    ) as Promise<boolean>;
  },

  listTranslationLanguages(): Promise<TranslationLanguageOption[]> {
    return ipcRenderer.invoke(
      TRANSLATION_CH.listLanguages,
    ) as Promise<TranslationLanguageOption[]>;
  },

  detectPaneLanguage(paneId: string): Promise<PaneTranslationState | null> {
    return ipcRenderer.invoke(
      TRANSLATION_CH.detectPaneLanguage,
      paneId,
    ) as Promise<PaneTranslationState | null>;
  },
};

contextBridge.exposeInMainWorld('tilde', bridge);
