/**
 * Sandboxed preload for the Tilde chrome (shell) WebContentsView.
 * Exposes `window.tilde` following `TildeShellBridge`.
 *
 * NOTE: sandboxed preload scripts cannot require local modules, so the IPC
 * channel strings are repeated verbatim from `src/shared/contract.ts`.
 */

import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type {
  DevToolsMode,
  DockDirection,
  ExtensionLoadResult,
  ExtensionSnapshot,
  LinkDragStartPayload,
  LinkDropPayload,
  Rect,
  TabBarMode,
  SwipeGestureSnapshot,
  TildeShellBridge,
  UrlSuggestion,
  WorkspaceSnapshot,
} from '../shared/contract';

const CH = {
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
  createTabGroup: 'tilde:create-tab-group',
  renameTabGroup: 'tilde:rename-tab-group',
  toggleTabGroupCollapsed: 'tilde:toggle-tab-group-collapsed',
  deleteTabGroup: 'tilde:delete-tab-group',
  moveTabToGroup: 'tilde:move-tab-to-group',
  reorderTabGroups: 'tilde:reorder-tab-groups',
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
} as const;

function invokeState(channel: string, ...args: unknown[]): Promise<WorkspaceSnapshot> {
  return ipcRenderer.invoke(channel, ...args) as Promise<WorkspaceSnapshot>;
}

function invokeVoid(channel: string, ...args: unknown[]): Promise<void> {
  return ipcRenderer.invoke(channel, ...args) as Promise<void>;
}

const bridge: TildeShellBridge = {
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

  createTab(options?: { url?: string; group?: string }): Promise<void> {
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

  reloadPane(paneId: string): Promise<void> {
    return invokeVoid(CH.reloadPane, paneId);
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

  createTabGroup(name: string): Promise<void> {
    return invokeVoid(CH.createTabGroup, name);
  },

  renameTabGroup(oldName: string, newName: string): Promise<void> {
    return invokeVoid(CH.renameTabGroup, oldName, newName);
  },

  toggleTabGroupCollapsed(groupName: string, collapsed?: boolean): Promise<void> {
    return invokeVoid(CH.toggleTabGroupCollapsed, groupName, collapsed);
  },

  deleteTabGroup(groupName: string): Promise<void> {
    return invokeVoid(CH.deleteTabGroup, groupName);
  },

  moveTabToGroup(tabId: string, groupName: string, beforeTabId?: string): Promise<void> {
    return invokeVoid(CH.moveTabToGroup, tabId, groupName, beforeTabId);
  },

  reorderTabGroups(orderedIds: string[]): Promise<void> {
    return invokeVoid(CH.reorderTabGroups, orderedIds);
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
    groupName?: string,
    beforeTabId?: string,
  ): Promise<void> {
    return invokeVoid(CH.acceptCrossWindowTabDrop, sourceWindowId, tabId, groupName, beforeTabId);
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
};

contextBridge.exposeInMainWorld('tilde', bridge);
