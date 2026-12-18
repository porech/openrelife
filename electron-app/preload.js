const { contextBridge, ipcRenderer } = require('electron');

// Isolated-world gate. A trusted click on an app-owned control grants one
// narrowly scoped action. Rasterizing a chart may take a few frames.
let exportClick;
window.addEventListener('click', event => {
  if (!event.isTrusted) return;
  const button = event.target.closest?.('button[data-export-action]');
  exportClick = button && { button, at: performance.now(), ...button.dataset };
}, true);

function exportAgentContent(request) {
  const grant = exportClick;
  exportClick = null;
  if (!grant || !grant.button.isConnected || performance.now() - grant.at > 5000 ||
      request.action !== grant.exportAction || request.target !== grant.exportTarget ||
      request.runId !== grant.exportRun || request.frameId !== grant.exportFrame ||
      String(request.proposal ?? '') !== (grant.exportProposal || '')) return 'unavailable';
  return ipcRenderer.invoke('agent-export', request);
}

contextBridge.exposeInMainWorld('electronAPI', {
  exportAgentContent,
  getViewerShortcut: () => ipcRenderer.invoke('get-viewer-shortcut'),
  setViewerShortcut: key => ipcRenderer.invoke('set-viewer-shortcut', key),
  chooseAgentExecutable: () => ipcRenderer.invoke('choose-agent-executable'),
  claimSearchIntroduction: () => ipcRenderer.invoke('claim-search-introduction'),
  onResetUI: (callback) => ipcRenderer.on('reset-ui', (_event, value) => callback(value)),
  onOpenAgentRun: (callback) => ipcRenderer.on('open-agent-run', (_event, runId) => callback(runId)),
  notifyAgentFinished: (runId) => ipcRenderer.invoke('notify-agent-finished', runId),
  watchAgentRuns: (watch) => ipcRenderer.invoke('watch-agent-runs', watch),
  onAgentTick: (callback) => ipcRenderer.on('agent-tick', () => callback()),
  onOpenSettings: (callback) => ipcRenderer.on('open-settings', (_event, value) => callback(value)),
  onOpenFrame: (callback) => ipcRenderer.on('open-frame', (_event, value) => callback(value)),
  onUpdateStatus: (callback) => ipcRenderer.on('update-status', (_event, value) => callback(value)),
  hideWindow: () => ipcRenderer.send('hide-window'),
  quitApp: () => ipcRenderer.send('quit-app'),
  isAccessibilityTrusted: () => ipcRenderer.invoke('is-accessibility-trusted')
});

window.addEventListener('DOMContentLoaded', () => {
  console.log('OpenReLife Electron App loaded');
});
