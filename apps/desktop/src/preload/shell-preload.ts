/**
 * Sandboxed preload for the Tilde chrome (shell) WebContentsView.
 * Exposes `window.tilde` following `TildeShellBridge`.
 *
 * NOTE: sandboxed preload scripts cannot require local modules, so the IPC
 * channel strings are repeated verbatim from `src/shared/contract.ts`.
 */

import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type {
  Point,
  SplitDirection,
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
} as const;

function invokeState(channel: string, ...args: unknown[]): Promise<WorkspaceSnapshot> {
  return ipcRenderer.invoke(channel, ...args) as Promise<WorkspaceSnapshot>;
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

  createTab(url?: string): Promise<WorkspaceSnapshot> {
    return invokeState(CH.createTab, url);
  },

  selectTab(tabId: string): Promise<WorkspaceSnapshot> {
    return invokeState(CH.selectTab, tabId);
  },

  closeTab(tabId?: string): Promise<WorkspaceSnapshot> {
    return invokeState(CH.closeTab, tabId);
  },

  toggleTabBar(): Promise<WorkspaceSnapshot> {
    return invokeState(CH.toggleTabBar);
  },

  toggleTabBarOrientation(): Promise<WorkspaceSnapshot> {
    return invokeState(CH.toggleTabBarOrientation);
  },

  setTabBarMode(mode: TabBarMode): Promise<WorkspaceSnapshot> {
    return invokeState(CH.setTabBarMode, mode);
  },

  resizeSidebar(width: number): Promise<WorkspaceSnapshot> {
    return invokeState(CH.resizeSidebar, width);
  },

  focusPane(paneId: string): Promise<WorkspaceSnapshot> {
    return invokeState(CH.focusPane, paneId);
  },

  navigatePane(paneId: string, input: string): Promise<WorkspaceSnapshot> {
    return invokeState(CH.navigatePane, paneId, input);
  },

  reloadPane(paneId: string): Promise<WorkspaceSnapshot> {
    return invokeState(CH.reloadPane, paneId);
  },

  goBack(paneId: string): Promise<WorkspaceSnapshot> {
    return invokeState(CH.goBack, paneId);
  },

  goForward(paneId: string): Promise<WorkspaceSnapshot> {
    return invokeState(CH.goForward, paneId);
  },

  splitPane(paneId: string, direction: SplitDirection, url?: string): Promise<WorkspaceSnapshot> {
    return invokeState(CH.splitPane, paneId, direction, url);
  },

  closePane(paneId: string): Promise<WorkspaceSnapshot> {
    return invokeState(CH.closePane, paneId);
  },

  resizeGutter(splitPath: string, ratio: number): Promise<WorkspaceSnapshot> {
    return invokeState(CH.resizeGutter, splitPath, ratio);
  },

  startPaneDrag(paneId: string, pointer: Point): Promise<void> {
    return ipcRenderer.invoke(CH.startPaneDrag, paneId, pointer) as Promise<void>;
  },

  updatePaneDrag(pointer: Point, shiftPressed?: boolean): Promise<void> {
    return ipcRenderer.invoke(CH.updatePaneDrag, pointer, shiftPressed === true) as Promise<void>;
  },

  endPaneDrag(cancelled?: boolean): Promise<void> {
    return ipcRenderer.invoke(CH.endPaneDrag, cancelled === true) as Promise<void>;
  },
};

contextBridge.exposeInMainWorld('tilde', bridge);
