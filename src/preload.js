const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('museDesktop', {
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
  setPanelOpen: (open) => ipcRenderer.invoke('desktop:set-panel-open', open),
  setAllowControl: (value) => ipcRenderer.invoke('desktop:set-allow-control', value),
  setConfirmEachAction: (value) => ipcRenderer.invoke('desktop:set-confirm', value),
  setShowUserAvatar: (value) => ipcRenderer.invoke('desktop:set-show-user-avatar', value),
  setCloseToBackground: (value) => ipcRenderer.invoke('desktop:set-close-to-background', value),
  emergencyStop: () => ipcRenderer.invoke('desktop:emergency-stop'),
  copyToken: () => ipcRenderer.invoke('desktop:copy-token'),
  copyLocalAddress: () => ipcRenderer.invoke('desktop:copy-local-address'),
  copyTailscaleAddress: () => ipcRenderer.invoke('desktop:copy-tailscale-address'),
  rotateToken: () => ipcRenderer.invoke('desktop:rotate-token'),
  refreshTailscale: () => ipcRenderer.invoke('desktop:refresh-tailscale'),
  enableTailscale: () => ipcRenderer.invoke('desktop:enable-tailscale'),
  openTailscaleDownload: () => ipcRenderer.invoke('desktop:open-tailscale-download'),
  restartService: () => ipcRenderer.invoke('desktop:restart-service'),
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
