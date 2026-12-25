/**
 * Sandboxed preload for the transparent drag-overlay child window.
 * Exposes `window.tildeOverlay` following `TildeOverlayBridge`.
 */

import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { DragOverlaySnapshot, LinkDropPayload, TildeOverlayBridge } from '../shared/contract';

const CH_GET_DRAG_STATE = 'tilde:overlay-get-state';
const CH_DRAG_STATE_CHANGED = 'tilde:overlay-state';
const CH_UPDATE_PANE_DRAG = 'tilde:overlay-update-pane-drag';
const CH_END_PANE_DRAG = 'tilde:overlay-end-pane-drag';
const CH_UPDATE_LINK_DRAG = 'tilde:overlay-update-link-drag';
const CH_END_LINK_DRAG = 'tilde:overlay-end-link-drag';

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

  updatePaneDrag(
    pointerX: number,
    pointerY: number,
    shiftPressed: boolean,
    altPressed?: boolean,
  ): Promise<void> {
    return ipcRenderer.invoke(
      CH_UPDATE_PANE_DRAG,
      pointerX,
      pointerY,
      shiftPressed === true,
      altPressed === true,
    ) as Promise<void>;
  },

  endPaneDrag(commit: boolean): Promise<void> {
    return ipcRenderer.invoke(CH_END_PANE_DRAG, commit) as Promise<void>;
  },

  updateLinkDrag(
    pointerX: number,
    pointerY: number,
    altPressed?: boolean,
  ): Promise<void> {
    return ipcRenderer.invoke(
      CH_UPDATE_LINK_DRAG,
      pointerX,
      pointerY,
      altPressed === true,
    ) as Promise<void>;
  },

  endLinkDrag(commit: boolean, payload?: LinkDropPayload): Promise<void> {
    return ipcRenderer.invoke(CH_END_LINK_DRAG, commit === true, payload) as Promise<void>;
  },
};

contextBridge.exposeInMainWorld('tildeOverlay', bridge);
