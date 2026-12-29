// Sandboxed preload: exposes `window.shift` (src/shared/ui-bridge.ts). Only
// `electron` may be required here; it is bundled to CommonJS.
import { contextBridge, ipcRenderer } from 'electron';
import type { ActionReply, AppState, UiAction } from '../shared/contract.ts';
import type { ShiftBridge, HostEvent, LayoutRequest, Place, UpdateState, UpdateVerb } from '../shared/ui-bridge.ts';

const api: ShiftBridge = {
  getState: () => ipcRenderer.invoke('shift:getState') as Promise<AppState>,
  subscribe(cb) {
    const h = (_e: unknown, s: AppState) => cb(s);
    ipcRenderer.on('shift:state', h);
    return () => void ipcRenderer.off('shift:state', h);
  },
  dispatch: (action: UiAction) => ipcRenderer.invoke('shift:dispatch', action) as Promise<ActionReply | void>,
  info: () => ipcRenderer.invoke('shift:info'),
  displays: () => ipcRenderer.invoke('shift:displays'),
  layout: (req: LayoutRequest) => ipcRenderer.invoke('shift:layout', req) as Promise<void>,
  onHostEvent(cb) {
    const h = (_e: unknown, ev: HostEvent) => cb(ev);
    ipcRenderer.on('shift:host', h);
    return () => void ipcRenderer.off('shift:host', h);
  },
  copyText: (text: string) => ipcRenderer.invoke('shift:copy', text) as Promise<void>,
  open: (what: Place) => ipcRenderer.invoke('shift:open', what) as Promise<void>,
  update: (verb: UpdateVerb) => ipcRenderer.invoke('shift:update', verb) as Promise<UpdateState>,
  onUpdate(cb) {
    const h = (_e: unknown, s: UpdateState) => cb(s);
    ipcRenderer.on('shift:update-state', h);
    return () => void ipcRenderer.off('shift:update-state', h);
  },
};

contextBridge.exposeInMainWorld('shift', api);
