const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktopLink', {
  getState: () => ipcRenderer.invoke('app:get-state'),
  switchAccount: (id) => ipcRenderer.invoke('account:switch', id),
  addAccount: (name) => ipcRenderer.invoke('account:add', name),
  renameAccount: (id, name) => ipcRenderer.invoke('account:rename', id, name),
  deleteAccount: (id) => ipcRenderer.invoke('account:delete', id),
  reloadAccount: (id) => ipcRenderer.invoke('account:reload', id),
  navigateAccount: (action) => ipcRenderer.invoke('account:navigate', action),
  chooseAvatar: (id) => ipcRenderer.invoke('account:choose-avatar', id),
  restoreAutoAvatar: (id) => ipcRenderer.invoke('account:restore-auto-avatar', id),
  showAccountMenu: (id) => ipcRenderer.invoke('account:show-menu', id),
  setModalOpen: (open) => ipcRenderer.invoke('modal:set-open', open),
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
