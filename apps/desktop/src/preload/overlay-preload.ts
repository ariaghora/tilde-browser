/**
 * Sandboxed preload for the transparent drag-overlay child window.
 * Exposes `window.tildeOverlay` following `TildeOverlayBridge`.
 */

import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { DragOverlaySnapshot, TildeOverlayBridge } from '../shared/contract';

const CH_GET_DRAG_STATE = 'tilde:overlay-get-state';
const CH_DRAG_STATE_CHANGED = 'tilde:overlay-state';

const bridge: TildeOverlayBridge = {
  getDragState(): Promise<DragOverlaySnapshot | null> {
    return ipcRenderer.invoke(CH_GET_DRAG_STATE) as Promise<DragOverlaySnapshot | null>;
  },

  onDragStateChange(listener: (state: DragOverlaySnapshot | null) => void): () => void {
    const handler = (_event: IpcRendererEvent, state: DragOverlaySnapshot | null): void => {
      listener(state);
    };
    ipcRenderer.on(CH_DRAG_STATE_CHANGED, handler);
    return () => {
      ipcRenderer.removeListener(CH_DRAG_STATE_CHANGED, handler);
    };
  },
};

contextBridge.exposeInMainWorld('tildeOverlay', bridge);
