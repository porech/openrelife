const { app, BrowserWindow, globalShortcut, screen, Tray, Menu, nativeImage, nativeTheme, clipboard, Notification, dialog, systemPreferences, desktopCapturer, shell, ipcMain } = require('electron');
const path = require('path');
const { spawn } = require('child_process');
const { runtimePaths, backendOptions, checkWindowsCaptureRuntime } = require('./runtime');
const { readTaskbarTheme, windowsTrayIcon } = require('./windows-tray');
const fs = require('fs');
const crypto = require('crypto');
const storageOverride = app.commandLine.getSwitchValue('storage-path');
const smokeTest = app.commandLine.hasSwitch('smoke-test');
if (smokeTest && (!storageOverride || !app.commandLine.hasSwitch('no-capture'))) {
  throw new Error('Smoke tests require --storage-path and --no-capture');
}
const backendPythonOverride = app.commandLine.getSwitchValue('backend-python');
if (storageOverride) {
  fs.mkdirSync(path.resolve(storageOverride), { recursive: true });
  app.setPath('userData', path.resolve(storageOverride));
}
const appControlToken = crypto.randomBytes(32).toString('base64url');
let backendReady = false;
const originalFetch = globalThis.fetch.bind(globalThis);
function backendFetch(url, options = {}) {
  const headers = new Headers(options.headers || {});
  if (new URL(url).origin === new URL(openRecallUrl).origin) {
    if (!backendReady) return Promise.reject(new Error('Backend is not listening yet'));
    headers.set('X-OpenReLife-Control', appControlToken);
  }
  return originalFetch(url, { ...options, headers });
}

let serverPort = 8082;
let openRecallUrl = `http://127.0.0.1:${serverPort}`;
let mainWindow = null;
let tray = null;
let isPaused = false;
let pauseReminderInterval = null;
let windowShouldBeVisible = app.commandLine.hasSwitch('show');
let pendingFrameLink = null;
let viewerDesired = null;
let viewerRevision = 0;
let viewerSync = Promise.resolve(false);
let presentationRevision = 0;
let hideTimer = null;

// The renderer owns session state. Keep its status check responsive when Chromium
// throttles timers in a hidden window, without disabling throttling for the viewer.
let agentTick = null;
let pendingAgentRun = null;
const agentNotifications = new Map();

function ownedViewer(event) {
  return !!mainWindow && event.sender === mainWindow.webContents &&
    event.senderFrame === mainWindow.webContents.mainFrame &&
    event.sender.getURL() === `${openRecallUrl}/`;
}

ipcMain.handle('choose-agent-executable', async event => {
  if (process.platform !== 'win32' || !ownedViewer(event) || !mainWindow.isVisible() || !mainWindow.isFocused()) return null;
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose agent executable', properties: ['openFile'],
    filters: [{ name: 'Windows executable', extensions: ['exe'] }],
  });
  return result.canceled || !ownedViewer(event) ? null : result.filePaths[0];
});

// The command can propose an export, but only the foreground app can commit
// one. Never accept a path, URL, free-form clipboard payload or a file name.
let exporting = false;
ipcMain.handle('agent-export', async (event, request) => {
  const ready = () => ownedViewer(event) && mainWindow.isVisible() && mainWindow.isFocused();
  if (exporting || !ready() || !request) return 'unavailable';
  const { action, target, runId, frameId, proposal, png } = request;
  if (!['copy', 'save'].includes(action) || !['answer', 'text', 'screenshot', 'visual'].includes(target) ||
      typeof runId !== 'string' || !/^[a-f0-9]{32}$/.test(runId)) return 'unavailable';
  exporting = true;
  try {
    async function read(route) {
      const response = await backendFetch(openRecallUrl + route, {
        signal: AbortSignal.timeout(15000), redirect: 'error', cache: 'no-store'
      });
      if (!response.ok) throw new Error('Unavailable');
      return response;
    }
    const current = async () => {
      const run = await (await read('/api/agent/runs/' + runId)).json();
      if (run.run_id !== runId || run.external || run.state !== 'completed') throw new Error('Unavailable');
      return run;
    };
    const run = await current();
    const item = Number.isInteger(proposal) && proposal >= 0 && proposal < 4 ? run.exports?.[proposal] : null;
    if (proposal !== undefined && (!item || item.target !== target || item.action !== action ||
        item.frame_id !== frameId)) return 'unavailable';
    let data, ext;
    if (target === 'answer' || target === 'text') {
      data = target === 'answer' ? run.answer : item?.text;
      ext = target === 'answer' ? 'md' : 'txt';
      if (typeof data !== 'string' || !data || data.length > 100000) return 'unavailable';
    } else {
      ext = 'png';
      if (target === 'screenshot') {
        if (typeof frameId !== 'string' || !/^\d{10,16}$/.test(frameId) ||
            !run.evidence_frame_ids?.includes(frameId)) return 'unavailable';
        const image = await read('/api/frames/' + frameId + '/image?format=png');
        if (image.headers.get('content-type') !== 'image/png') return 'unavailable';
        data = Buffer.from(await image.arrayBuffer());
        // The user can remove a conversation while a large screenshot loads.
        if (action === 'copy' && !(await current()).evidence_frame_ids?.includes(frameId)) return 'unavailable';
      } else {
        if (!run.visual || !(png instanceof Uint8Array) || png.byteLength > 40 * 1024 * 1024) return 'unavailable';
        data = Buffer.from(png);
      }
      if (data.length < 24 || data.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
          data.readUInt32BE(16) * data.readUInt32BE(20) > 40000000) return 'unavailable';
    }
    if (!ready()) return 'unavailable';
    if (action === 'copy') {
      if (ext === 'png') {
        const image = nativeImage.createFromBuffer(data);
        if (image.isEmpty()) return 'unavailable';
        clipboard.writeImage(image);
      } else clipboard.writeText(data);
      return 'copied';
    }
    const result = await dialog.showSaveDialog(mainWindow, {
      title: 'Save ' + target,
      defaultPath: path.join(app.getPath('downloads'),
        'OpenReLife-' + target + '-' + (target === 'screenshot' ? frameId : runId.slice(0, 8)) + '.' + ext),
      filters: [{name: {png:'PNG image', md:'Markdown', txt:'Plain text'}[ext], extensions:[ext]}]
    });
    if (result.canceled || !result.filePath) return 'cancelled';
    if (!ownedViewer(event) || path.extname(result.filePath).toLowerCase() !== '.' + ext) return 'unavailable';
    // The conversation may have been removed while the native sheet was open.
    await current();
    await fs.promises.writeFile(result.filePath, data, {mode:0o600, flag:
      fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW});
    return 'saved';
  } catch {
    return 'unavailable';
  } finally { exporting = false; }
});

function stopAgentTicks() {
  clearInterval(agentTick);
  agentTick = null;
}

ipcMain.handle('watch-agent-runs', (event, watch) => {
  if (!ownedViewer(event) || typeof watch !== 'boolean') return false;
  if (!watch) stopAgentTicks();
  else if (!agentTick) {
    agentTick = setInterval(() => {
      if (!mainWindow || mainWindow.webContents.getURL() !== `${openRecallUrl}/`) {
        stopAgentTicks();
      } else if (!mainWindow.isVisible() || !mainWindow.isFocused()) {
        mainWindow.webContents.send('agent-tick');
      }
    }, 2000);
  }
  return true;
});

function presentAgentRun() {
  if (!pendingAgentRun || !windowShouldBeVisible || !mainWindow?.isVisible() ||
      mainWindow.webContents.isLoadingMainFrame() ||
      mainWindow.webContents.getURL() !== `${openRecallUrl}/`) return;
  mainWindow.webContents.send('open-agent-run', pendingAgentRun);
  pendingAgentRun = null;
}

async function openAgentRun(runId) {
  pendingAgentRun = runId;
  if (!mainWindow?.isVisible() || !windowShouldBeVisible) {
    await showWindow();
  } else {
    mainWindow.focus();
  }
  presentAgentRun();
}

ipcMain.handle('notify-agent-finished', async (event, runId) => {
  if (!ownedViewer(event) || typeof runId !== 'string' || !/^[a-f0-9]{32}$/.test(runId) ||
      agentNotifications.has(runId) || !Notification.isSupported()) return false;
  try {
    const response = await backendFetch(`${openRecallUrl}/api/agent/runs/${runId}`, {
      signal: AbortSignal.timeout(5000), redirect: 'error'
    });
    if (!response.ok) return false;
    const run = await response.json();
    if (run.run_id !== runId || run.external || !['completed', 'timed_out', 'failed'].includes(run.state) ||
        agentNotifications.has(runId) || app.isQuitting) return false;

    // The lock screen must never show the title, query, answer or screenshot.
    const notification = new Notification({
      title: 'OpenReLife',
      body: run.state === 'completed' ? 'AI search complete. Click to open the result.'
        : 'AI search could not finish. Click to review the session.'
    });
    notification.once('click', () => openAgentRun(runId));
    notification.once('failed', () => agentNotifications.delete(runId));
    notification.show();
    agentNotifications.set(runId, notification);
    // Bound the native references and deduplicate late polling callbacks.
    if (agentNotifications.size > 64) {
      const oldest = agentNotifications.keys().next().value;
      agentNotifications.get(oldest).close();
      agentNotifications.delete(oldest);
    }
    return true;
  } catch {
    // OS notification permission, backend availability and deleted sessions
    // must not prevent continuing in the in-app inbox.
    return false;
  }
});

// Keep this outside the versioned bundle and independent of the backend port.
ipcMain.handle('claim-search-introduction', (event) => {
  if (!mainWindow?.isVisible() || event.sender !== mainWindow.webContents ||
      event.sender.getURL() !== `${openRecallUrl}/`) return false;
  try {
    fs.writeFileSync(path.join(app.getPath('userData'), 'search-introduction-seen'), '1\n', { flag: 'wx', mode: 0o600 });
    return true;
  } catch (error) {
    if (error.code !== 'EEXIST') console.warn('Could not save search introduction state:', error.code);
    return false;
  }
});

function resetPresentedViewer() {
  if (mainWindow?.isVisible() &&
      mainWindow.webContents.getURL() === `${openRecallUrl}/`) {
    // A deep link should show its frame without the first-run search palette.
    // Leave the introduction unclaimed until a normal presentation.
    mainWindow.webContents.send('reset-ui', { presentation: !pendingFrameLink });
  }
}

function deliverFrameLink() {
  if (!pendingFrameLink || !mainWindow?.isVisible() ||
      mainWindow.webContents.getURL() !== openRecallUrl + '/' ||
      mainWindow.webContents.isLoadingMainFrame()) return;
  mainWindow.webContents.send('open-frame', pendingFrameLink);
  pendingFrameLink = null;
}

function openFrameLink(url) {
  // Check the raw URL before any path normalization, including dot segments.
  const match = typeof url === 'string' && /^openrelife:\/\/frame\/([1-9]\d{9,16})$/i.exec(url);
  if (!match || !Number.isSafeInteger(Number(match[1]))) return false;
  pendingFrameLink = match[1];
  windowShouldBeVisible = true;
  if (app.isReady() && backendReady) showWindow().then(deliverFrameLink);
  return true;
}
app.on('open-url', (event, url) => { event.preventDefault(); openFrameLink(url); });

// Electron scopes the lock to userData. A disposable store must never forward
// a URL to the personal archive or register itself as the protocol handler.
const windowsDesktop = process.platform === 'win32' && !smokeTest;
const quitAccelerator = 'CommandOrControl+Q';
const ownsInstance = !windowsDesktop || app.requestSingleInstanceLock();
if (!ownsInstance) {
  app.quit();
} else if (windowsDesktop) {
  const links = argv => argv.filter(arg => /^openrelife:/i.test(arg));
  const initial = links(process.argv.slice(1));
  if (initial.length === 1) openFrameLink(initial[0]);
  app.on('second-instance', (_, argv) => {
    const urls = links(argv.slice(1));
    if (urls.length === 1) openFrameLink(urls[0]);
    if (urls.length === 0) {
      windowShouldBeVisible = true;
      if (backendReady) showWindow();
    }
  });
}

// Set explicit app name for notifications
if (process.platform === 'darwin') {
  app.setName('OpenReLife');
}

function hasScreenAccess() {
  return process.platform !== 'darwin' || systemPreferences.getMediaAccessStatus('screen') === 'granted';
}

function getBackendPort() {
  try {
    let settingsPath;
    if (storageOverride) {
        settingsPath = path.join(path.resolve(storageOverride), 'settings.json');
    } else if (process.platform === 'darwin') {
        // Backend uses lowercase 'openrelife'
        settingsPath = path.join(app.getPath('home'), 'Library', 'Application Support', 'openrelife', 'settings.json');
    } else if (process.platform === 'win32') {
        settingsPath = path.join(process.env.APPDATA, 'openrelife', 'settings.json');
    } else {
        settingsPath = path.join(app.getPath('home'), '.local', 'share', 'openrelife', 'settings.json');
    }

    if (fs.existsSync(settingsPath)) {
        const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        if (settings.server_port) {
            const port = parseInt(settings.server_port, 10);
            if (!isNaN(port)) {
                console.log(`Found configured port in settings: ${port}`);
                return port;
            }
        }
    }
  } catch (err) {
      console.error('Failed to read settings for port:', err);
  }
  console.log('Using default port 8082');
  return 8082;
}

function updateServerConfig() {
    serverPort = getBackendPort();
    openRecallUrl = `http://127.0.0.1:${serverPort}`;
}

function loadApp(retryCount = 0) {
  if (!mainWindow) return;

  if (retryCount === 0) console.log(`Attempting to connect to ${openRecallUrl}...`);

  // Probe a small endpoint instead of rendering and abandoning the entire
  // timeline before Chromium requests it again.
  backendFetch(openRecallUrl + '/api/recording-status')
    .then(async res => {
      await res.body?.cancel();
      if (res.ok) {
        console.log('✅ Backend connected! Loading app...');
        return Promise.resolve(mainWindow.loadURL(openRecallUrl)).then(async () => {
          if (smokeTest) {
            const loaded = await mainWindow.webContents.executeJavaScript(
              `(() => {
                const slider = document.querySelector('#timelineSlider');
                const image = document.querySelector('#screenshot');
                const empty = document.querySelector('#emptyArchive');
                return Boolean(slider && image && empty && document.querySelector('#searchInput') &&
                  window.electronAPI && !document.querySelector('#timelineDate').textContent.includes('Invalid Date') &&
                  (empty.hidden ? !image.hidden && image.hasAttribute('src') :
                    image.hidden && !image.hasAttribute('src') && slider.disabled));
              })()`);
            if (loaded && !mainWindow.isVisible()) {
              fs.writeFileSync(path.join(app.getPath('userData'), 'smoke-ok'), 'ready', { flag: 'wx' });
            }
            app.quit();
            return;
          }
          if (windowShouldBeVisible) await showWindow();
          deliverFrameLink();
        });
      } else {
        throw new Error(`Status check failed: ${res.status} ${res.statusText}`);
      }
    })
    .catch((err) => {
      // Log failure (every few attempts to avoid spam, but first few are important)
      if (retryCount < 5 || retryCount % 5 === 0) {
          console.log(`Backend connection failed (attempt ${retryCount}): ${err.cause ? err.cause.message : err.message}`);
      }
      setTimeout(() => loadApp(retryCount + 1), 1000);
    });
}

function createWindow() {
  const primaryDisplay = screen.getPrimaryDisplay();
  const { width, height } = primaryDisplay.workAreaSize;

  // Always cover the screen (fullscreen) regardless of Screen Recording
  // permission. Missing permissions are surfaced by in-app chips, not by
  // shrinking the window to a small centered box.
  mainWindow = new BrowserWindow({
    width: width,
    height: height,
    show: false, // Wait for viewer load and capture protection
    frame: false,
    transparent: false,
    backgroundColor: '#000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      enableRemoteModule: false
    },
    skipTaskbar: true,
    simpleFullscreen: !smokeTest && process.platform === 'darwin',
    focusable: !smokeTest,
    icon: path.join(__dirname, 'app-icon.png')
  });

  // WM_SETTINGCHANGE also fires when only the Windows taskbar theme changes.
  if (windowsDesktop) mainWindow.hookWindowMessage(0x001a, refreshTaskbarTheme);
  if (smokeTest) {
    // Exercise local assets without relying on third-party stylesheets.
    mainWindow.webContents.session.webRequest.onBeforeRequest(
      { urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
        callback({ cancel: new URL(details.url).origin !== new URL(openRecallUrl).origin });
      });
  }
  mainWindow.webContents.session.webRequest.onBeforeSendHeaders(
    { urls: ['http://127.0.0.1/*'] }, (details, callback) => {
      if (backendReady && new URL(details.url).origin === new URL(openRecallUrl).origin &&
          details.webContentsId === mainWindow?.webContents.id) {
        details.requestHeaders['X-OpenReLife-Control'] = appControlToken;
      }
      callback({ requestHeaders: details.requestHeaders });
    });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (new URL(url).origin !== new URL(openRecallUrl).origin) event.preventDefault();
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  // Whenever the window shows/hides, tell the backend so capture never grabs the
  // app itself — covers the initial ready-to-show, the tray "Show", and hide paths.
  mainWindow.on('show', () => setViewerOpen(true));
  mainWindow.on('hide', () => setViewerOpen(false));

  // Enable DevTools for debugging
  //mainWindow.webContents.openDevTools({ mode: 'detach' });

  // On first launch without Screen Recording permission, trigger the macOS
  // prompt once. Missing permissions are then surfaced by the in-app chips —
  // we do NOT poll or re-request here (repeated requests caused a prompt loop).
  if (process.platform === 'darwin' && !app.commandLine.hasSwitch('no-capture') && !hasScreenAccess()) {
      desktopCapturer.getSources({ types: ['screen'] })
          .then(() => console.log('Screen Recording permission prompt triggered'))
          .catch(err => console.error('Permission prompt error:', err));
  }

  // Load splash screen immediately
  const loadingPath = path.join(__dirname, 'loading.html');
  console.log('Loading splash screen from:', loadingPath);
  mainWindow.loadFile(loadingPath);
  
  if (backendReady) loadApp();

  // ready-to-show belongs to the splash page. Present the requested
  // frame only once loadApp has loaded the viewer and its IPC listeners.

  if (windowsDesktop) {
    mainWindow.on('close', event => {
      if (!app.isQuitting) {
        event.preventDefault();
        hideWindow();
      }
    });
  }

  mainWindow.webContents.on('did-finish-load', presentAgentRun);
  mainWindow.on('closed', () => {
    stopAgentTicks();
    mainWindow = null;
    isHiding = false;
  });

  // Handle navigation errors
  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription) => {
    if (errorCode === -3) { // ERR_ABORTED is normal during navigation
      return;
    }
    console.error('Failed to load:', errorDescription);
    
    // Go back to loading screen if main app fails
    if (mainWindow) {
        mainWindow.loadFile(path.join(__dirname, 'loading.html'));
        setTimeout(loadApp, 1000);
    }
  });
} 

function setViewerOpen(open) {
  if (viewerDesired === open) return viewerSync;
  viewerDesired = open;
  const revision = ++viewerRevision;
  // Serialize updates: a delayed hide or an obsolete retry must never overtake show.
  viewerSync = viewerSync.catch(() => false).then(async () => {
    for (let attempt = 0; attempt <= 30; attempt++) {
      if (revision !== viewerRevision) return false;
      try {
        const response = await backendFetch(`${openRecallUrl}/api/viewer-open`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ open, revision }), signal: AbortSignal.timeout(3000)
        });
        await response.body?.cancel();
        if (!response.ok) throw new Error(`Viewer state HTTP ${response.status}`);
        return revision === viewerRevision;
      } catch (error) {
        if (revision !== viewerRevision) return false;
        if (attempt === 30) {
          viewerDesired = null;
          console.error('Could not synchronize viewer capture protection:', error.message);
          return false;
        }
        await new Promise(resolve => setTimeout(resolve, 500));
      }
    }
  });
  return viewerSync;
}

async function showWindow() {
  if (smokeTest) return;
  windowShouldBeVisible = true;
  if (!backendReady) return;
  clearTimeout(hideTimer);
  isHiding = false;
  const revision = ++presentationRevision;

  if (mainWindow === null) {
    createWindow();
  }
  
  const window = mainWindow;
  const protectedCapture = await setViewerOpen(true);
  if (protectedCapture && windowShouldBeVisible && revision === presentationRevision && mainWindow === window) {
    // The backend has invalidated in-flight captures before any app UI is exposed.
    // Always fullscreen; missing permissions are shown via in-app chips
    if (process.platform === 'darwin') {
      window.setSimpleFullScreen(true);
      window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    } else {
      window.setFullScreen(true);
    }
    window.show();
    window.focus();
    resetPresentedViewer();
    presentAgentRun();
  }
}

let isHiding = false;
async function openPreferences() {
  // A settings shortcut in an already visible window must preserve its draft.
  if (!mainWindow || !mainWindow.isVisible() || !windowShouldBeVisible) await showWindow();
  else { mainWindow.show(); mainWindow.focus(); }
  if (mainWindow) {
    const section = windowsDesktop && shortcutState().unavailable ? 'general' : undefined;
    mainWindow.webContents.send('open-settings', section);
  }
}

function hideWindow() {
  pendingAgentRun = null;
  if (isHiding) return;
  isHiding = true;
  windowShouldBeVisible = false;
  presentationRevision++;

  if (mainWindow) {
    try {
        mainWindow.webContents.send('reset-ui');
        if (process.platform === 'darwin') {
            mainWindow.setSimpleFullScreen(false);
        } else {
            mainWindow.setFullScreen(false);
        }
    } catch (err) {
        console.error('Error during hideWindow:', err);
    }
    
    hideTimer = setTimeout(() => {
      if (mainWindow) {
        mainWindow.hide();
      }
      isHiding = false;
      setViewerOpen(false);  // resume capture only after the window is gone
    }, 150);
  } else {
    isHiding = false;
    setViewerOpen(false);
  }
}


async function checkRecordingStatus(retryCount = 0) {
  try {
    const res = await backendFetch(`${openRecallUrl}/api/recording-status`);
    if (!res.ok) throw new Error('Status check failed');
    const data = await res.json();
    isPaused = data.paused;
    updateTrayMenu();
    handlePauseReminder(isPaused);
  } catch (err) {
    if (retryCount < 10) {
        // Backend might be starting up, retry in 1s
        setTimeout(() => checkRecordingStatus(retryCount + 1), 1000);
    } else {
        console.error('Failed to check recording status after retries:', err);
    }
  }
}

async function toggleRecording() {
  try {
    const endpoint = isPaused ? '/api/resume-recording' : '/api/pause-recording';
    const res = await backendFetch(`${openRecallUrl}${endpoint}`, { method: 'POST' });
    const data = await res.json();
    isPaused = data.paused;
    updateTrayMenu();
    handlePauseReminder(isPaused);
  } catch (err) {
    console.error('Failed to toggle recording:', err);
  }
}

function handlePauseReminder(paused) {
  if (paused) {
    if (!pauseReminderInterval) {
      // Send reminder every 30 minutes
      pauseReminderInterval = setInterval(() => {
        const notification = new Notification({
          title: 'OpenReLife Paused',
          body: 'Recording is currently paused. Resume to capture your history.',
          silent: false,
          urgency: 'critical', // Attempt to make it more visible
          hasReply: false
        });
        
        notification.on('click', () => {
          showWindow();
        });
        
        notification.show();
      }, 30 * 60 * 1000); 
    }
  } else {
    if (pauseReminderInterval) {
      clearInterval(pauseReminderInterval);
      pauseReminderInterval = null;
    }
  }
}

let viewerShortcut = null;
let preferredShortcut = 'Ctrl+Shift+Space';
const shortcutFile = () => path.join(app.getPath('userData'), 'viewer-shortcut.txt');

function validShortcut(key) {
  return typeof key === 'string' && (key === 'Off' ||
    /^(Ctrl\+Shift|Ctrl\+Alt|Alt\+Shift|Ctrl\+Alt\+Shift)\+(Space|[A-Z0-9]|F(?:[1-9]|10|11))$/.test(key));
}

function onViewerShortcut() {
  if (mainWindow && mainWindow.isVisible()) {
    if (windowsDesktop) return hideWindow();
    // Refresh the viewer on the current virtual desktop.
    hideWindow();
    setTimeout(showWindow, 300);
    return;
  }
  showWindow();
}

function loadViewerShortcut() {
  try {
    const saved = fs.readFileSync(shortcutFile(), 'utf8').trim();
    if (validShortcut(saved)) preferredShortcut = saved;
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('Cannot read the saved viewer shortcut.');
  }
  if (preferredShortcut !== 'Off' && globalShortcut.register(preferredShortcut, onViewerShortcut)) {
    viewerShortcut = preferredShortcut;
  }
}

function shortcutState() {
  return { key: preferredShortcut, unavailable: preferredShortcut !== 'Off' && !viewerShortcut };
}

ipcMain.handle('get-viewer-shortcut', event => windowsDesktop && ownedViewer(event) ? shortcutState() : null);
ipcMain.handle('set-viewer-shortcut', (event, key) => {
  if (!windowsDesktop || !ownedViewer(event) || !mainWindow.isVisible() || !mainWindow.isFocused() ||
      !validShortcut(key)) return { error: 'Open Settings and select a valid keyboard shortcut.' };
  if (key === viewerShortcut) return shortcutState();
  // Keep the previous binding until both registration and persistence succeed.
  if (key !== 'Off' && !globalShortcut.register(key, onViewerShortcut)) {
    return { error: key + ' is already in use or reserved by Windows. Choose another shortcut or turn it off.' };
  }
  if (key !== preferredShortcut) {
    const file = shortcutFile();
    try {
      fs.writeFileSync(file + '.tmp', key);
      fs.renameSync(file + '.tmp', file);
    } catch {
      if (key !== 'Off') globalShortcut.unregister(key);
      return { error: 'Could not save your shortcut. Check that the app data folder is writable.' };
    }
  }
  if (viewerShortcut) globalShortcut.unregister(viewerShortcut);
  preferredShortcut = key;
  viewerShortcut = key === 'Off' ? null : key;
  updateTrayMenu();
  return shortcutState();
});

function updateTrayMenu() {
  if (!tray) return;

  if (isPaused && trayIconPaused) {
    tray.setImage(trayIconPaused);
  } else if (trayIconNormal) {
    tray.setImage(trayIconNormal);
  }

  const contextMenu = Menu.buildFromTemplate([
    {
      label: isPaused ? 'Resume Recording' : 'Pause Recording',
      click: () => toggleRecording(),
      icon: isPaused ? null : null // Could add icon here
    },
    { type: 'separator' },
    { 
      label: viewerShortcut || (windowsDesktop && preferredShortcut === 'Off')
        ? 'Show OpenReLife' : 'Show OpenReLife (shortcut unavailable)',
      click: () => showWindow(),
      ...(viewerShortcut ? { accelerator: viewerShortcut } : {})
    },
    { 
      label: windowsDesktop && shortcutState().unavailable ? 'Settings — change ' + preferredShortcut + '…' : 'Settings',
      click: openPreferences
    },
    { type: 'separator' },
    { 
      label: 'About OpenReLife',
      click: () => {
        dialog.showMessageBox({
          type: 'info',
          title: 'About OpenReLife',
          message: `OpenReLife v${app.getVersion()}`,
          detail: 'Screen Memory (powered by AI) - made with ❤️ by Porech - https://github.com/porech/openrelife',
          buttons: ['OK'],
          icon: path.join(__dirname, 'app-icon.png')
        });
      }
    },
    { type: 'separator' },
    { 
      label: 'Quit', 
      click: () => {
        app.isQuitting = true;
        app.quit();
      },
      accelerator: quitAccelerator
    }
  ]);
  
  tray.setToolTip(isPaused ? 'OpenReLife (Paused)' : 'OpenReLife - Recording active');
  tray.setContextMenu(contextMenu);
}


let trayIconNormal = null;
let trayIconPaused = null;

let themeTimer;
let themeRevision = 0;

function refreshTaskbarTheme() {
  const revision = ++themeRevision;
  clearTimeout(themeTimer);
  themeTimer = setTimeout(() => {
    readTaskbarTheme(dark => {
      if (revision !== themeRevision || !tray || tray.isDestroyed()) return;
      loadTrayIcons(dark ?? nativeTheme.shouldUseDarkColors);
      tray.setImage(isPaused ? trayIconPaused : trayIconNormal);
    });
  }, 100);
}

function loadTrayIcons(dark) {
  const iconPath = path.join(__dirname, 'tray-iconTemplate.png');
  const pausedIconPath = path.join(__dirname, 'tray-icon-pausedTemplate.png');
  
  const icon = nativeImage.createFromPath(iconPath);
  const pausedIcon = nativeImage.createFromPath(pausedIconPath);
  
  trayIconNormal = icon.resize({ width: 22 });
  if (process.platform === 'darwin') trayIconNormal.setTemplateImage(true);
  
  trayIconPaused = pausedIcon.resize({ width: 22 });
  if (process.platform === 'darwin') trayIconPaused.setTemplateImage(true);
  
  if (process.platform === 'win32') {
    trayIconNormal = windowsTrayIcon(nativeImage, trayIconNormal, dark);
    trayIconPaused = windowsTrayIcon(nativeImage, trayIconPaused, dark);
  }
}

function createTray() {
  loadTrayIcons(windowsDesktop && nativeTheme.shouldUseDarkColors);
  tray = new Tray(trayIconNormal);
  if (windowsDesktop) {
    nativeTheme.on('updated', refreshTaskbarTheme);
    refreshTaskbarTheme();
  }
  updateTrayMenu();
}



let pythonProcess = null;
let backendLogStream = null;

function getVenvPath() {
    // We want the venv to be in a writable location
    const userDataPath = app.getPath('userData') || app.getPath('appData');
    // On macOS: ~/Library/Application Support/OpenReLife/venv
    return path.join(userDataPath, 'venv');
}

function updateStatus(message) {
  if (mainWindow) {
    mainWindow.webContents.send('update-status', message);
  }
}

async function setupVenv(projectRoot, logStream) {
    const venvPath = getVenvPath();
    const { uv: uvBinary, python: pythonPath, syncArgs } = runtimePaths(
        app.isPackaged ? process.resourcesPath : __dirname, venvPath, process.platform, process.arch);
    if (!fs.existsSync(uvBinary)) throw new Error('Missing bundled runtime: ' + uvBinary);
    
    // Wait for window to be ready to receive IPC messages
    await new Promise(r => setTimeout(r, 1000));
    
    console.log(`Checking venv at: ${venvPath}`);
    updateStatus('Checking Python environment...');

    if (logStream) {
        logStream.write(`Venv Path: ${venvPath}\n`);
        logStream.write(`UV Binary: ${uvBinary}\n`);
    }

    // Basic check if python exists in venv
    const venvExists = fs.existsSync(pythonPath);
    
    if (venvExists) {
        console.log('✅ Found existing venv');
        if (logStream) logStream.write('Existing venv found, running sync to pick up bundled updates...\n');
        updateStatus('Updating Python environment...');
    } else {
        console.log('⚠️ Venv missing or incomplete. Creating/Syncing...');
        if (logStream) logStream.write('Creating/Syncing venv...\n');
        updateStatus('Initializing Python environment (this may take a minute)...');
    }

    // Ensure directory exists
    if (!fs.existsSync(path.dirname(venvPath))) {
        fs.mkdirSync(path.dirname(venvPath), { recursive: true });
    }
    
    try {
        const env = {
            ...process.env,
            UV_PROJECT_ENVIRONMENT: venvPath,
            UV_CACHE_DIR: path.join(app.getPath('userData'), 'uv-cache')
        };
        
        if (!fs.existsSync(env.UV_CACHE_DIR)) {
            fs.mkdirSync(env.UV_CACHE_DIR, { recursive: true });
        }


        console.log(`Running: ${uvBinary} sync --frozen`);
        if (logStream) logStream.write(`Running uv sync --frozen...\n`);
        
        updateStatus('Installing dependencies...');

        await new Promise((resolve, reject) => {
            const child = spawn(uvBinary, syncArgs, {
                windowsHide: true,
                cwd: projectRoot,
                env: env
            });
            
            child.stdout.on('data', (data) => {
                const str = data.toString();
                console.log(`uv: ${str}`);
            });
            
            child.stderr.on('data', (data) => {
                const str = data.toString();
                console.error(`uv stderr: ${str}`);
                if (logStream) logStream.write(`uv stderr: ${str}`);
            });
            
            child.on('close', (code) => {
                if (code === 0) resolve();
                else reject(new Error(`uv sync exited with code ${code}`));
            });
            
            child.on('error', (err) => reject(err));
        });
        
        console.log('✅ Venv setup complete');
        if (logStream) logStream.write('Venv setup complete\n');
        
    } catch (err) {
        updateStatus('Error setting up environment.');
        console.error('Failed to setup venv:', err);
        if (logStream) {
             logStream.write(`Failed to setup venv: ${err.message}\n`);
        }
        throw err;
    }

    return venvPath;
}

async function startBackend() {
  // Update port config before starting
  updateServerConfig();
  
  // Wait for our own child to bind. Never terminate another listener.
  backendReady = false;

  const isDev = !app.isPackaged;
  // In prod, resourcesPath points to Contents/Resources where we copied openrelife and pyproject.toml
  const projectRoot = isDev ? path.join(__dirname, '..') : process.resourcesPath;

  console.log('Starting backend using files in:', projectRoot);
  
  // Set up logging
  const userDataPath = app.getPath('userData');
  const logsDir = path.join(userDataPath, 'logs');
  if (!fs.existsSync(logsDir)) {
      fs.mkdirSync(logsDir, { recursive: true });
  }
  const logPath = path.join(logsDir, 'backend.log');
  console.log('Backend logs will be written to:', logPath);
  
  try {
    backendLogStream = fs.createWriteStream(logPath, { flags: 'a' });
  } catch (err) {
    console.error('Failed to create log stream:', err);
  }
  
  // SETUP VENV
  let venvPath;
  try {
      // internal logging already done in setupVenv
      venvPath = backendPythonOverride ? path.dirname(path.dirname(path.resolve(backendPythonOverride))) : await setupVenv(projectRoot, backendLogStream);
  } catch (err) {
      throw err; // Re-throw to be caught by app.whenReady
  }

  // Determine python executable in the venv
  const pythonExec = backendPythonOverride ? path.resolve(backendPythonOverride)
    : runtimePaths(projectRoot, venvPath, process.platform, process.arch).python;
  const options = backendOptions(venvPath, process.env, process.platform);

  console.log('Spawning backend with python:', pythonExec);

  const backendArgs = ['-m', 'openrelife.app'];
  if (storageOverride) backendArgs.push('--storage-path', path.resolve(storageOverride));
  if (app.commandLine.hasSwitch('no-capture')) backendArgs.push('--no-capture');
  if (app.commandLine.hasSwitch('primary-monitor-only')) backendArgs.push('--primary-monitor-only');
  pythonProcess = spawn(pythonExec, backendArgs, {
    cwd: projectRoot,
    shell: false,
    ...options
  });
  const control = pythonProcess.stdio[Number(options.env.OPENRELIFE_CONTROL_FD)];
  control.on('error', error => console.error('Backend pipe failed:', error.message));
  control.end(appControlToken);
  if (backendLogStream) {
     const timestamp = new Date().toISOString();
     backendLogStream.write(`\n--- New Session: ${timestamp} ---\n`);
  }

  let startupOutput = '';
  pythonProcess.stdout.on('data', (data) => {
    if (!backendReady) {
      startupOutput = (startupOutput + data.toString()).slice(-4096);
      if (/^OPENRELIFE_READY\r?$/m.test(startupOutput)) {
        backendReady = true;
        loadApp();
        checkRecordingStatus();
      }
    }
    if (backendLogStream) backendLogStream.write(data);
    console.log(`Backend: ${data}`);
  });

  pythonProcess.stderr.on('data', (data) => {
    if (backendLogStream) backendLogStream.write(data);
    const str = data.toString();
    if (str.includes('Error:') || str.includes('Exception:') || str.includes('Traceback')) {
        console.error(`Backend Error: ${str}`);
    } else {
        console.log(`Backend Log: ${str}`); 
    }
  });
  
  pythonProcess.on('error', (err) => {
    console.error('Failed to spawn python process:', err);
    if (backendLogStream) backendLogStream.write(`Failed to spawn: ${err.message}\n`);
    if (smokeTest) return app.exit(1);
    dialog.showErrorBox('Backend Error', `Failed to start backend: ${err.message}`);
  });

  pythonProcess.on('close', (code) => {
    console.log(`Backend exited with code ${code}`);
    if (backendLogStream) backendLogStream.write(`Backend exited with code ${code}\n`);
    pythonProcess = null;
    backendReady = false;
    
    // If exit was abnormal and not during quit
    if (smokeTest && !app.isQuitting) {
      if (!backendLogStream) return app.exit(1);
      return backendLogStream.end(() => app.exit(1));
    }
    if (code !== 0 && !app.isQuitting) {
        let errorDetails = `Code: ${code}`;
        try {
            if (fs.existsSync(logPath)) {
                const logs = fs.readFileSync(logPath, 'utf8');
                const lines = logs.trim().split('\n');
                errorDetails = lines.slice(-10).join('\n');
            }
        } catch (e) {}

        dialog.showMessageBox({
            type: 'error',
            title: 'Backend Failed',
            message: 'The backend service stopped unexpectedly.',
            detail: errorDetails,
            buttons: ['OK', 'Open Logs']
        }).then(({ response }) => {
            if (response === 1) {
                shell.openPath(logPath);
            }
        });
    }
  });
}

function stopBackend() {
  if (pythonProcess && pythonProcess.pid) {
    console.log('Stopping backend...');
    if (backendLogStream) backendLogStream.end();
    backendLogStream = null;

    if (process.platform === 'win32') {
        // Wait for the process tree to exit before Electron quits.
        const result = require('child_process').spawnSync(
          path.join(process.env.SystemRoot, 'System32', 'taskkill.exe'),
          ['/pid', String(pythonProcess.pid), '/f', '/t'], { windowsHide: true, timeout: 5000 });
        if (result.status !== 0) pythonProcess.kill();
    } else {
        try {
            // Kill the entire process group if pid exists and is valid
            process.kill(-pythonProcess.pid, 'SIGTERM'); 
        } catch (err) {
            if (err.code !== 'ESRCH') {
                console.error('Failed to kill process group:', err);
            }
            // Fallback
            try {
                if (pythonProcess) pythonProcess.kill();
            } catch (e) {
                if (e.code !== 'ESRCH') {
                    console.error('Failed to kill process:', e);
                }
            }
        }
    }
    pythonProcess = null;
  }
}

app.whenReady().then(async () => {
  if (!ownsInstance) return;
  if (app.isPackaged && !storageOverride) app.setAsDefaultProtocolClient('openrelife');
  if (windowsDesktop && app.isPackaged && !app.commandLine.hasSwitch('no-capture')) {
    try {
      checkWindowsCaptureRuntime(process.env.SystemRoot, fs.existsSync);
    } catch (error) {
      dialog.showErrorBox('Missing recording prerequisites', error.message);
      return app.quit();
    }
  }
  // Hide dock immediately to avoid transition issues later
  // This helps prevent the app from losing focus when dock hides
  if (process.platform === 'darwin') app.dock.hide();

  // Resolve the selected archive before the first loading-window probe.
  updateServerConfig();
  // Create hidden window immediately (loads splash + starts backend polling)
  createWindow();

  // Set app icon (works for dock in dev mode)
  if (process.platform === 'darwin') {
    app.dock.setIcon(path.join(__dirname, 'app-icon.png'));
  }

  // Create tray icon right away so app can start in background
  if (windowsDesktop) loadViewerShortcut();
  if (!smokeTest) createTray();
  else if (process.platform === 'win32') {
    // Exercise the packaged templates without touching the desktop tray.
    for (const dark of [false, true]) {
      loadTrayIcons(dark);
      const images = [trayIconNormal, trayIconPaused].map(icon => icon.toBitmap({ scaleFactor: 1 }));
      if (images[0].equals(images[1]) || images.some(pixels => !pixels.some((alpha, i) =>
        i % 4 === 3 && alpha === 255 && pixels[i - 1] === (dark ? 255 : 0)))) {
        console.error('Invalid Windows taskbar icons');
        return app.exit(1);
      }
    }
    console.log('PASS: packaged light and dark Windows taskbar icons');
  }

  // Start backend server (this will take time on first run)
  try {
      await startBackend();
  } catch (err) {
      console.error('Failed to start backend:', err);
      updateStatus('Fatal Error: Failed to start backend.');
      if (smokeTest) return app.exit(1);
      dialog.showErrorBox('Startup Error', `Failed to start application backend:\n${err.message}`);
      // Don't quit immediately so they can read it, but nothing else will happen
  }

  // Accessibility is checked HERE (the main process = OpenReLife.app), not in
  // the Python backend: the grant is bound to the app's identity, and
  // AXIsProcessTrusted() from the backend's child process does not reflect it.
  ipcMain.handle('is-accessibility-trusted', () => {
    if (process.platform !== 'darwin') return true;
    return systemPreferences.isTrustedAccessibilityClient(false); // false = no prompt
  });

  if (smokeTest) return;

  // Create Application Menu
  createMenu();
  
  
  if (!windowsDesktop) {
    const key = 'CommandOrControl+Shift+Space';
    viewerShortcut = globalShortcut.register(key, onViewerShortcut) ? key : null;
    updateTrayMenu();
  }
  if (!viewerShortcut && preferredShortcut !== 'Off') console.warn('Viewer shortcut unavailable');

  // Listen for hide-window from renderer
  ipcMain.on('hide-window', () => {
    if (mainWindow && mainWindow.isVisible()) {
      console.log('🔒 ESC pressed in app - hiding window');
      hideWindow();
    }
  });

  ipcMain.on('quit-app', () => {
    app.isQuitting = true;
    app.quit();
  });

  console.log('='.repeat(50));
  console.log('🎯 OpenReLife Electron App');
  console.log('='.repeat(50));
  if (viewerShortcut) console.log('Viewer shortcut:', viewerShortcut);
  console.log('⎋  ESC: Close OpenReLife window');
  console.log('📍 Tray icon: Click to open');
  console.log('='.repeat(50));

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  // Keep app running even if window is closed
  // Only quit if explicitly requested
  if (app.isQuitting) {
    app.quit();
  }
});

app.on('will-quit', () => {
  // Unregister all shortcuts
  stopAgentTicks();
  if (windowsDesktop) {
    nativeTheme.off('updated', refreshTaskbarTheme);
    clearTimeout(themeTimer);
    themeRevision++;
  }
  globalShortcut.unregisterAll();
  stopBackend();
});

// Prevent app from quitting
let drainingAgents = false;
let agentsStopped = false;
app.on('before-quit', (event) => {
  // Cover native/Apple-event quit paths as well as our custom menu command.
  app.isQuitting = true;
  if (process.platform !== 'win32' || agentsStopped || !backendReady || !pythonProcess) return;
  // Give the worker time to revoke tokens and remove per-request profiles
  // before the Windows process-tree shutdown in will-quit.
  event.preventDefault();
  if (drainingAgents) return;
  drainingAgents = true;
  backendFetch(openRecallUrl + '/api/agent/shutdown', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000)
  }).then(response => response.body?.cancel()).catch(() => {}).finally(() => {
    agentsStopped = true;
    app.quit();
  });
});

function createMenu() {
  const isMac = process.platform === 'darwin';
  
  const template = [
    // { role: 'appMenu' }
    ...(isMac ? [{
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { label: 'Settings…', accelerator: 'CommandOrControl+,', click: openPreferences },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { 
            label: 'Quit OpenReLife',
            accelerator: 'Command+Q',
            click: () => { app.isQuitting = true; app.quit(); }
        }
      ]
    }] : []),
    // { role: 'fileMenu' }
    {
      label: 'File',
      submenu: [
        ...(!isMac ? [{ label: 'Settings…', accelerator: 'CommandOrControl+,', click: openPreferences }, { type: 'separator' }] : []),
        { 
            label: 'Close Window',
            accelerator: 'CmdOrCtrl+W',
            click: () => hideWindow()
        },
        // A Windows tray accelerator alone does not bind the shortcut in the viewer.
        isMac ? { role: 'close' } : {
          role: 'quit',
          ...(windowsDesktop ? { accelerator: quitAccelerator } : {})
        }
      ]
    },
    // { role: 'editMenu' }
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'delete' },
        { role: 'selectAll' }
      ]
    },
    // { role: 'viewMenu' }
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
      ]
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        ...(isMac ? [
          { type: 'separator' },
          { role: 'front' },
          { type: 'separator' },
          { role: 'window' }
        ] : [
          { role: 'close' }
        ])
      ]
    }
  ];

  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
}
