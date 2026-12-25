/**
 * Sandboxed preload for the Tilde chrome (shell) WebContentsView.
 * Exposes `window.tilde` following `TildeShellBridge`.
 *
 * NOTE: sandboxed preload scripts cannot require local modules, so the IPC
 * channel strings are repeated verbatim from `src/shared/contract.ts`.
 */

import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type {
  DockDirection,
  TabBarMode,
  TildeShellBridge,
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
  togglePaneHeaderAutoHide: 'tilde:toggle-pane-header-auto-hide',
  setPaneHeaderAutoHide: 'tilde:set-pane-header-auto-hide',
  holdPaneHeader: 'tilde:hold-pane-header',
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

  updatePaneDrag(pointerX: number, pointerY: number, shiftPressed: boolean): Promise<void> {
    return invokeVoid(CH.updatePaneDrag, pointerX, pointerY, shiftPressed === true);
  },

  endPaneDrag(commit: boolean): Promise<void> {
    return invokeVoid(CH.endPaneDrag, commit === true);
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
};

contextBridge.exposeInMainWorld('tilde', bridge);
