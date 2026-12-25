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
  UrlSuggestion,
} from '../shared/contract';

const CH_GET_STATE = 'tilde:command-get-state';
const CH_STATE_CHANGED = 'tilde:command-state-changed';
const CH_CLOSE = 'tilde:command-close';
const CH_EXECUTE = 'tilde:command-execute';
const CH_QUERY_SUGGESTIONS = 'tilde:command-query-url-suggestions';
const CH_TOGGLE_BOOKMARK = 'tilde:command-toggle-bookmark';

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

  queryUrlSuggestions(query: string, paneId?: string): Promise<UrlSuggestion[]> {
    return ipcRenderer.invoke(CH_QUERY_SUGGESTIONS, query, paneId) as Promise<UrlSuggestion[]>;
  },

  toggleBookmark(paneId?: string): Promise<void> {
    return ipcRenderer.invoke(CH_TOGGLE_BOOKMARK, paneId) as Promise<void>;
  },
};

contextBridge.exposeInMainWorld('tildeCommand', bridge);
