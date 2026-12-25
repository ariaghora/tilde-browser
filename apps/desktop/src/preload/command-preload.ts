/**
 * Sandboxed preload for the transparent Command Bar (`⌘K`) overlay view.
 * Exposes `window.tildeCommand` following `TildeCommandBridge`.
 *
 * NOTE: sandboxed preload scripts cannot require local modules, so the IPC
 * channel strings are repeated verbatim from `src/shared/contract.ts`.
 */

import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type {
  CommandBarSnapshot,
  CommandExecutionRequest,
  TildeCommandBridge,
} from '../shared/contract';

const CH_GET_STATE = 'tilde:command-get-state';
const CH_STATE_CHANGED = 'tilde:command-state-changed';
const CH_CLOSE = 'tilde:command-close';
const CH_EXECUTE = 'tilde:command-execute';

const bridge: TildeCommandBridge = {
  getState(): Promise<CommandBarSnapshot> {
    return ipcRenderer.invoke(CH_GET_STATE) as Promise<CommandBarSnapshot>;
  },

  onStateChange(listener: (state: CommandBarSnapshot) => void): () => void {
    const handler = (_event: IpcRendererEvent, state: CommandBarSnapshot): void => {
      listener(state);
    };
    ipcRenderer.on(CH_STATE_CHANGED, handler);
    return () => {
      ipcRenderer.removeListener(CH_STATE_CHANGED, handler);
    };
  },

  close(): Promise<void> {
    return ipcRenderer.invoke(CH_CLOSE) as Promise<void>;
  },

  execute(request: CommandExecutionRequest): Promise<void> {
    return ipcRenderer.invoke(CH_EXECUTE, request) as Promise<void>;
  },
};

contextBridge.exposeInMainWorld('tildeCommand', bridge);
