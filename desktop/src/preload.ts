import { contextBridge, ipcRenderer } from 'electron';
import type { Api } from './contract';

// Раздельные каналы. Пароли и ключи недоступны главному окну.
const api: Partial<Api> = location.hash === '#login' ? {
  login: () => ipcRenderer.invoke('login'),
  inspect: endpoint => ipcRenderer.invoke('inspect', endpoint),
  connect: request => ipcRenderer.invoke('connect', request)
} : {
  version: () => ipcRenderer.invoke('version'),
  open: role => ipcRenderer.invoke('open', role),
  read: role => ipcRenderer.invoke('read', role),
  disconnect: () => ipcRenderer.invoke('disconnect')
};
contextBridge.exposeInMainWorld('nomad', api);
