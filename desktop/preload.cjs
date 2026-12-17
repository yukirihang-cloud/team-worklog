const { contextBridge, ipcRenderer } = require('electron');

const compactView = {
  compact: () => ipcRenderer.invoke('view:compact'),
  setCompact: compact => ipcRenderer.invoke('view:set-compact', compact),
  onCompact: listener => {
    const receive = (_event, compact) => listener(compact);
    ipcRenderer.on('view:compact-changed', receive);
    return () => ipcRenderer.removeListener('view:compact-changed', receive);
  },
};

if (location.protocol === 'file:') {
  contextBridge.exposeInMainWorld('connection', {
    read: () => ipcRenderer.invoke('connection:info'),
    save: (address, mode) => ipcRenderer.invoke('connection:save', address, mode),
  });
  contextBridge.exposeInMainWorld('offlineWorklog', {
    ...compactView,
    state: () => ipcRenderer.invoke('offline:state'),
    change: (operation, value) => ipcRenderer.invoke('offline:change', operation, value),
    sync: () => ipcRenderer.invoke('offline:sync'),
    online: () => ipcRenderer.invoke('offline:online'),
  });
  if (process.platform === 'win32') contextBridge.exposeInMainWorld('hostPanel', {
    status: () => ipcRenderer.invoke('host:status'),
    pick: () => ipcRenderer.invoke('host:pick'),
    enable: (directory, dataDir) => ipcRenderer.invoke('host:enable', directory, dataDir),
    action: (operation, binding) => ipcRenderer.invoke('host:action', operation, binding),
    connect: () => ipcRenderer.invoke('host:connect'),
  });
} else if (['http:', 'https:'].includes(location.protocol)) {
  contextBridge.exposeInMainWorld('worklogDesktop', {
    ...compactView,
    remember: () => ipcRenderer.invoke('offline:remember'),
    forget: () => ipcRenderer.invoke('offline:forget'),
    offline: () => ipcRenderer.invoke('offline:open'),
    summary: () => ipcRenderer.invoke('offline:summary'),
    sync: () => ipcRenderer.invoke('offline:sync-online'),
    ...(process.platform === 'win32' ? { manageHost: () => ipcRenderer.invoke('host:open') } : {}),
  });
}
