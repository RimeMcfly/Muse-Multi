const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktopLink', {
  getState: () => ipcRenderer.invoke('app:get-state'),
  switchAccount: (id) => ipcRenderer.invoke('account:switch', id),
  addAccount: () => ipcRenderer.invoke('account:add'),
  renameAccount: (id, name) => ipcRenderer.invoke('account:rename', id, name),
  deleteAccount: (id) => ipcRenderer.invoke('account:delete', id),
  reloadAccount: (id) => ipcRenderer.invoke('account:reload', id),
  navigateAccount: (action) => ipcRenderer.invoke('account:navigate', action),
  chooseAvatar: (id) => ipcRenderer.invoke('account:choose-avatar', id),
  restoreAutoAvatar: (id) => ipcRenderer.invoke('account:restore-auto-avatar', id),
  showAccountMenu: (id) => ipcRenderer.invoke('account:show-menu', id),
  setPanelOpen: (open) => ipcRenderer.invoke('panel:set-open', open),
  setModalOpen: (open) => ipcRenderer.invoke('modal:set-open', open),
  serviceStart: () => ipcRenderer.invoke('service:start'),
  serviceStop: () => ipcRenderer.invoke('service:stop'),
  serviceSetAllowControl: (value) => ipcRenderer.invoke('service:set-allow-control', value),
  serviceSetConfirm: (value) => ipcRenderer.invoke('service:set-confirm', value),
  serviceCopyToken: () => ipcRenderer.invoke('service:copy-token'),
  serviceRotateToken: () => ipcRenderer.invoke('service:rotate-token'),
  tailscaleStatus: () => ipcRenderer.invoke('tailscale:status'),
  tailscaleEnable: () => ipcRenderer.invoke('tailscale:enable'),
  clearLogs: () => ipcRenderer.invoke('logs:clear'),
  onState: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('app:state', listener);
    return () => ipcRenderer.removeListener('app:state', listener);
  },
  onRenameRequest: (callback) => {
    const listener = (_event, id) => callback(id);
    ipcRenderer.on('account:rename-request', listener);
    return () => ipcRenderer.removeListener('account:rename-request', listener);
  },
});
