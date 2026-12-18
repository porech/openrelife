/* Electron-boundary unit tests: no native UI automation or real archive access. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

function launcher({ fetchHandler, saveDialog, platform = 'darwin', globalShortcut, argv = [], ownsLock = true } = {}) {
  const hooks = {}, requests = [], sent = {};
  const switches = { 'storage-path': '/fixture-archive', 'backend-python': '/fixture-python/bin/python', 'no-capture': true };
  const app = { isPackaged: true, commandLine: { getSwitchValue: name => switches[name] || '', hasSwitch: name => !!switches[name] || argv.includes('--' + name) },
    isReady: () => true, requestSingleInstanceLock: () => ownsLock,
    quit() { sent.quit = true; },
    setName() {}, setPath() {}, getPath: name => ({home:'/fixture-home', downloads:'/custom/Downloads'}[name] || '/fixture-archive'),
    whenReady: () => ({ then() {} }), on: (name, callback) => { hooks[name] = callback; },
    dock: { isVisible: () => true }, focus() {} };
  const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
  const control = { on() {}, end: token => { sent.control = token; } };
  child.stdio = platform === 'win32' ? [control, child.stdout, child.stderr] : [null, child.stdout, child.stderr, control];
  class Window {
    constructor() {
      this.handlers = {};
      this.webContents = { id: 17, mainFrame: {}, session: { webRequest: { onBeforeSendHeaders: (_, callback) => { sent.interceptor = callback; } } },
        getURL: () => this.url || 'file://loading.html', isLoadingMainFrame: () => false,
        on: (name, callback) => { this.handlers[name] = callback; }, setWindowOpenHandler: callback => { sent.openHandler = callback; },
        send: (channel, value) => { (sent.ipc ||= []).push({ channel, value }); } };
      sent.window = this;
    }
    on(name, fn) { this.handlers[name] = fn; } once(name, fn) { this.handlers[name] = fn; } loadFile() {} loadURL(url) { this.url = new URL(url).href; }
    hookWindowMessage(message, handler) { this.handlers[message] = handler; }
    isVisible() { return !!this.visible; } show() { this.visible = true; sent.shows = (sent.shows || 0) + 1; }
    hide() { this.visible = false; sent.hides = (sent.hides || 0) + 1; }
    isFocused() { return !!this.visible; }
    focus() {} setFullScreen(value) { sent.fullscreen = value; } setSimpleFullScreen() {} setVisibleOnAllWorkspaces() {}
  }
  const fakeFs = { mkdirSync() {}, existsSync: () => true,
    readFileSync: () => JSON.stringify({ server_port: 48123 }), createWriteStream: () => ({ write() {} }) };
  const electron = { app, globalShortcut, BrowserWindow: Window, screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1200, height: 900 } }) },
    Notification: class extends EventEmitter {
      static isSupported() { return true; }
      constructor(options) { super(); this.options = options; }
      show() {
        if (sent.denied) throw new Error('Permission denied');
        (sent.notifications ||= []).push(this);
      }
    },
    ipcMain: { handle: (channel, callback) => { hooks[channel] = callback; } },
    Menu: { buildFromTemplate: template => template, setApplicationMenu: menu => { sent.applicationMenu = menu; } },
    systemPreferences: { getMediaAccessStatus: () => 'granted' }, desktopCapturer: { getSources: async () => [] },
    clipboard: { writeText: value => { sent.copied = value; } },
    dialog: { showSaveDialog:saveDialog, showMessageBox: () => { sent.dialog = true; return Promise.resolve({ response: 0 }); } } };
  const context = vm.createContext({ require: name => {
    if (name === 'electron') return electron;
    if (name === './windows-tray') return require('../windows-tray');
    if (name === './runtime') return require('../runtime');
    if (name === 'path') return path.posix;
    if (name === 'fs') return fakeFs;
    if (name === 'child_process') return { exec: (_, callback) => callback(null, ''),
      spawn: (command, args, options) => { sent.spawn = { command, args, options }; return child; } };
    return require(name);
  }, console: { log() {}, error() {}, warn() {} }, process: { platform, argv: ['OpenReLife.exe', ...argv], arch: 'arm64', env: { PATH: '/usr/bin' }, resourcesPath: '/bundle' },
    __dirname: path.resolve(__dirname, '..'), Buffer, Uint8Array, Headers, URL, AbortSignal, setTimeout, clearTimeout,
    fetch: async (url, options) => { requests.push({ url, options }); return fetchHandler ? fetchHandler(url, options) : { ok: true, json: async () => ({paused: false}) }; } });
  vm.runInContext(fs.readFileSync(path.resolve(__dirname, '../main.js'), 'utf8'), context);
  vm.runInContext('backendReady = true', context);
  return { context, hooks, requests, sent, child, app, fakeFs };
}

function viewerEvent(sent) {
  return { sender: sent.window.webContents, senderFrame: sent.window.webContents.mainFrame };
}

test('Agent notifications are private, deduplicated and click targets the exact hidden session', async () => {
  const { context, hooks, sent } = launcher({ fetchHandler: url => ({
    ok: true, json: async () => ({ run_id: url.split('/').pop(), state: 'completed', title: 'Secret' })
  }) });
  vm.runInContext('updateServerConfig();createWindow()', context);
  await new Promise(resolve => setImmediate(resolve));
  const run = 'a'.repeat(32), second = 'b'.repeat(32);
  const event = viewerEvent(sent);
  const notify = hooks['notify-agent-finished'];
  assert.equal(await notify(event, '../settings'), false);
  assert.equal(await notify({ ...event, senderFrame: {} }, run), false);
  assert.equal(await notify({ ...event, sender: {} }, run), false);
  assert.equal(await notify(event, run), true);
  assert.equal(await notify(event, run), false);
  assert.equal(await notify(event, second), true);
  assert.equal(sent.notifications.length, 2);
  assert.equal(sent.notifications[0].options.title, 'OpenReLife');
  assert.equal(sent.notifications[0].options.body.includes('Secret'), false);
  assert.equal(sent.shows, undefined);
  sent.notifications[0].emit('click');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.shows, 1);
  assert.equal(sent.ipc.at(-1).channel, 'open-agent-run');
  assert.equal(sent.ipc.at(-1).value, run);
  sent.notifications[1].emit('click');
  assert.equal(sent.ipc.at(-1).value, second);
  assert.equal(sent.shows, 1);
});

test('Unavailable, deleted and unfinished runs cannot send notifications', async () => {
  let active;
  const { context, hooks, sent } = launcher({ fetchHandler: url => {
    if (!url.includes('/api/agent/runs')) return { ok: true };
    return { ok: Boolean(active), json: async () => active };
  } });
  vm.runInContext('updateServerConfig();createWindow()', context);
  await new Promise(resolve => setImmediate(resolve));
  const notify = hooks['notify-agent-finished'];
  const run_id = 'c'.repeat(32);
  for (active of [null, { run_id, state: 'running' }, { run_id, state: 'purged' },
                  { run_id, state: 'completed', external: true }, { run_id: 'other', state: 'completed' }]) {
    assert.equal(await notify(viewerEvent(sent), run_id), false);
  }
  active = { run_id, state: 'completed' };
  sent.denied = true;
  assert.equal(await notify(viewerEvent(sent), run_id), false);
  assert.equal(sent.notifications, undefined);
  sent.denied = false;
  active = { run_id, state: 'timed_out', error: 'Do not expose command errors' };
  assert.equal(await notify(viewerEvent(sent), run_id), true);
  assert.equal(sent.notifications[0].options.body, 'AI search could not finish. Click to review the session.');
});

test('Hidden viewer receives background ticks only while watching agent work', async () => {
  const { context, hooks, sent } = launcher();
  let tick;
  context.setInterval = fn => { tick = fn; return 123; };
  context.clearInterval = () => { tick = null; };
  vm.runInContext('updateServerConfig();createWindow()', context);
  await new Promise(resolve => setImmediate(resolve));
  const watch = hooks['watch-agent-runs'];
  assert.equal(watch(viewerEvent(sent), true), true);
  tick();
  assert.equal(sent.ipc.at(-1).channel, 'agent-tick');
  sent.window.visible = true;
  const count = sent.ipc.length;
  tick();
  assert.equal(sent.ipc.length, count);
  watch(viewerEvent(sent), false);
  assert.equal(tick, null);
});

test('Private control capability travels on a pipe and stays on the owned WebView', async () => {
  const { context, sent, requests, child } = launcher();
  vm.runInContext('updateServerConfig();createWindow()', context);
  await vm.runInContext('startBackend()', context);
  await assert.rejects(vm.runInContext('backendFetch(openRecallUrl)', context), /not listening/);
  child.stdout.emit('data', 'OPENRELIFE_RE');
  child.stdout.emit('data', 'ADY\r\n');
  assert.ok(sent.control.length >= 32);
  assert.equal(sent.spawn.options.env.OPENRELIFE_CONTROL_FD, '3');
  assert.equal(sent.spawn.options.env.OPENRELIFE_CONTROL_TOKEN, undefined);
  assert.ok(!sent.spawn.args.includes(sent.control));
  assert.ok(sent.spawn.args.includes('--no-capture'));
  assert.ok(sent.spawn.args.includes('/fixture-archive'));
  let owned;
  sent.interceptor({ url: 'http://127.0.0.1:48123/api/delete', webContentsId: 17, requestHeaders: {} }, value => { owned = value.requestHeaders; });
  assert.equal(owned['X-OpenReLife-Control'], sent.control);
  let foreign;
  sent.interceptor({ url: 'http://127.0.0.1:48123/api/delete', webContentsId: 99, requestHeaders: {} }, value => { foreign = value.requestHeaders; });
  assert.equal(foreign['X-OpenReLife-Control'], undefined);
  await vm.runInContext("backendFetch('https://example.test/resource')", context);
  assert.equal(requests.at(-1).options.headers.get('X-OpenReLife-Control'), null);
  assert.equal(sent.openHandler().action, 'deny');
  let prevented = false;
  sent.window.handlers['will-navigate']({ preventDefault() { prevented = true; } }, 'https://example.test/');
  assert.equal(prevented, true);
});

test('Windows launcher forwards primary-only capture only when requested', async () => {
  for (const argv of [[], ['--primary-monitor-only']]) {
    const { context, sent } = launcher({ platform: 'win32', argv });
    await vm.runInContext('startBackend()', context);
    assert.equal(sent.spawn.args.includes('--primary-monitor-only'), argv.length === 1);
    assert.ok(sent.spawn.args.includes('--no-capture'));
  }
});

test('Native quit marks intentional shutdown before backend exits', async () => {
  const { context, hooks, app, child, sent } = launcher();
  await vm.runInContext('startBackend()', context);
  hooks['before-quit']({});
  assert.equal(app.isQuitting, true);
  child.emit('close', 1);
  assert.equal(sent.dialog, undefined);
});

test('Windows registers the tray Quit shortcut in the focused application menu', () => {
  const { context, sent } = launcher({ platform: 'win32' });
  vm.runInContext('createMenu()', context);
  const quit = sent.applicationMenu.find(item => item.label === 'File').submenu.find(item => item.role === 'quit');
  assert.equal(quit.accelerator, 'CommandOrControl+Q');
});

test('Settings has a native Command+Comma menu action and preserves an already visible workspace', async () => {
  const { context, sent } = launcher();
  vm.runInContext('updateServerConfig();createWindow();createMenu()', context);
  const settings = sent.applicationMenu.flatMap(item => item.submenu || []).find(item => item.label === 'Settings…');
  assert.equal(settings.accelerator, 'CommandOrControl+,');
  await settings.click();
  assert.equal(sent.ipc.at(-1).channel, 'open-settings');
  const resets = sent.ipc.filter(item => item.channel === 'reset-ui').length;
  await settings.click();
  assert.equal(sent.ipc.at(-1).channel, 'open-settings');
  assert.equal(sent.ipc.filter(item => item.channel === 'reset-ui').length, resets);
});

test('Viewer waits for capture protection and serializes delayed hide acknowledgements', async () => {
  let releaseHide;
  const { context, sent, requests } = launcher({ fetchHandler: (url, options) => {
    if (url.endsWith('/api/viewer-open') && !JSON.parse(options.body).open) {
      return new Promise(resolve => { releaseHide = () => resolve({ ok: true }); });
    }
    return { ok: true };
  } });
  vm.runInContext('updateServerConfig();createWindow()', context);
  const hidden = vm.runInContext('setViewerOpen(false)', context);
  await new Promise(resolve => setImmediate(resolve));
  const showing = vm.runInContext('showWindow()', context);
  assert.equal(sent.shows || 0, 0, 'Window must stay hidden until the backend acknowledges');
  releaseHide(); await hidden; await showing;
  assert.equal(sent.shows, 1);
  assert.deepEqual(requests.filter(item => item.url.endsWith('/api/viewer-open')).map(item => JSON.parse(item.options.body).open), [false, true]);
});

test('Obsolete failed updates do not retry after a newer viewer state', async () => {
  const states = [];
  const { context, sent } = launcher({ fetchHandler: (url, options) => {
    if (url.endsWith('/api/viewer-open')) {
      const open = JSON.parse(options.body).open; states.push(open);
      return { ok: open, status: open ? 200 : 503 };
    }
    return { ok: true };
  } });
  vm.runInContext('updateServerConfig();createWindow()', context);
  const hidden = vm.runInContext('setViewerOpen(false)', context);
  await new Promise(resolve => setImmediate(resolve));
  await vm.runInContext('showWindow()', context); await hidden;
  assert.deepEqual(states, [false, true]);
  assert.equal(sent.shows, 1);
  vm.runInContext('hideWindow()', context);
  await vm.runInContext('showWindow()', context);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(sent.hides || 0, 0, 'A cancelled hide timer must not hide a reopened viewer');
  assert.deepEqual(states, [false, true]);
});

test('Screenshot links accept only frame instants and survive startup', async () => {
  const { context, hooks, app, sent } = launcher();
  app.isReady = () => false;
  hooks['open-url']({ preventDefault() {} }, 'openrelife://frame/1793005205000000');
  assert.equal(sent.window, undefined);
  app.isReady = () => true;
  vm.runInContext('updateServerConfig();createWindow()', context);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(sent.ipc.some(item => item.channel === 'open-frame' && item.value === '1793005205000000'));
  const before = sent.ipc.length;
  hooks['open-url']({ preventDefault() {} }, 'openrelife://frame/../../etc/passwd');
  hooks['open-url']({ preventDefault() {} }, 'javascript:alert(1)');
  hooks['open-url']({ preventDefault() {} }, 'openrelife://frame/99999999999999999');
  assert.equal(sent.ipc.length, before);
});

test('Windows delivers startup and subsequent links once, after viewer reset', async () => {
  const link = 'openrelife://frame/1793005205000000';
  const { context, hooks, sent } = launcher({ platform: 'win32', argv: [link] });
  vm.runInContext('updateServerConfig();createWindow()', context);
  await new Promise(resolve => setImmediate(resolve));
  const frames = () => sent.ipc.filter(item => item.channel === 'open-frame').map(item => item.value);
  assert.deepEqual(frames(), ['1793005205000000']);
  assert.equal(sent.ipc.at(-1).channel, 'open-frame');
  assert.equal(sent.ipc.at(-2).value.presentation, false);
  const again = (...urls) => hooks['second-instance']({}, ['OpenReLife.exe', ...urls]);
  for (const bad of [link + '?a=1', link + '#x', link + '/', link.replace('frame/', 'frame:82/'),
    link.replace('frame/', 'frame/../'), link.replace('frame/', 'frame/%2e%2e/'), link + '00']) again(bad);
  again(link, link);
  again('openrelife://frame/1793005205000001');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(frames(), ['1793005205000000', '1793005205000001']);
  assert.equal(sent.shows, 2);
  assert.equal(sent.ipc.at(-2).value.presentation, false);
  assert.equal(sent.fullscreen, true);
  let prevented = false;
  sent.window.handlers.close({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(sent.fullscreen, false);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(sent.window.isVisible(), false);
  again();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.window.isVisible(), true);
  assert.equal(sent.ipc.at(-1).value.presentation, true);
  const duplicate = launcher({ platform: 'win32', ownsLock: false, argv: [link] });
  assert.equal(duplicate.sent.quit, true);
  assert.equal(duplicate.hooks['second-instance'], undefined);
  assert.equal(duplicate.sent.spawn, undefined);
});

test('Windows cold startup defers viewer protection and frame delivery until backend readiness', async () => {
  const link = 'openrelife://frame/1793005205000000';
  const { context, sent, requests } = launcher({ platform: 'win32', argv: [link] });
  vm.runInContext('backendReady = false; updateServerConfig(); createWindow()', context);
  sent.window.handlers['ready-to-show']?.();
  await vm.runInContext('showWindow()', context);
  assert.equal(sent.window.isVisible(), false);
  assert.equal(vm.runInContext('viewerDesired', context), null);
  assert.equal(requests.length, 0);
  vm.runInContext('backendReady = true; loadApp()', context);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.shows, 1);
  assert.equal(requests.filter(r => r.url.endsWith('/api/viewer-open')).length, 1);
  assert.deepEqual(sent.ipc.map(m => m.channel), ['reset-ui', 'open-frame']);
});

test('Exports reject foreign viewers, unobserved frames and unconfirmed or changed snippets', async () => {
  const runId = 'c'.repeat(32);
  const run = { run_id:runId, state:'completed', answer:'Original **answer**',
    exports:[{action:'copy', target:'text', text:'Exact snippet'}], evidence_frame_ids:['1797238805000000'] };
  const sheets = [];
  const { context, hooks, sent, requests } = launcher({
    fetchHandler: async url => url.includes('/api/frames/') ? {
      ok:true, headers:{ get:() => 'image/png' },
      arrayBuffer:async () => {
        run.state = 'purged';
        return Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001','hex');
      },
    } : {ok:true, json:async () => run},
    saveDialog: (owner, options) => { sheets.push(options); return { canceled:true }; }
  });
  vm.runInContext('updateServerConfig();createWindow()', context);
  await new Promise(resolve => setImmediate(resolve));
  const event = viewerEvent(sent);
  const send = hooks['agent-export'];
  const req = { action:'copy', target:'answer', runId };
  assert.equal(await send(event, req), 'unavailable', 'Hidden window');
  sent.window.show();
  assert.equal(await send({...event, senderFrame:{}}, req), 'unavailable');
  assert.equal(await send(event, {...req, action:'read'}), 'unavailable');
  assert.equal(await send(event, {...req, runId:'../settings'}), 'unavailable');
  assert.equal(await send(event, {...req, target:'screenshot', frameId:'1797238805000001'}), 'unavailable');
  assert.equal(requests.some(r => r.url.includes('/api/frames/')), false);
  assert.equal(await send(event, {...req, target:'text', text:'Forged'}), 'unavailable');
  assert.equal(await send(event, {...req, proposal:0}), 'unavailable');
  assert.equal(await send(event, {...req, target:'text', proposal:0, action:'save'}), 'unavailable');
  assert.equal(sent.copied, undefined);
  assert.equal(sheets.length, 0);
  assert.equal(await send(event, {...req, target:'text', proposal:0, text:'Forged'}), 'copied');
  assert.equal(sent.copied, 'Exact snippet');
  assert.equal(await send(event, {...req, action:'save', path:'forged.md'}), 'cancelled');
  assert.equal(sheets[0].defaultPath, path.posix.join('/custom/Downloads', 'OpenReLife-answer-cccccccc.md'));
  const before = requests.length;
  assert.equal(await send(event, {...req, target:'screenshot', frameId:'1797238805000000'}), 'unavailable');
  assert.equal(run.state, 'purged');
  assert.equal(requests.length - before, 3, 'Recheck the conversation after receiving the PNG');
  assert.equal(await send(event, req), 'unavailable');
  assert.equal(sent.copied, 'Exact snippet');
});

test('The preload accepts one matching trusted export click and exposes no clipboard reader', async () => {
  let api, click;
  const calls = [];
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../preload.js'), 'utf8'), {
    performance:{ now: () => 10 },
    window:{ addEventListener(type, cb) { if (type === 'click') click = cb; } },
    require: () => ({
      contextBridge:{ exposeInMainWorld(name, value) { api = value; } },
      ipcRenderer:{ invoke: (...args) => { calls.push(args); return 'copied'; } }
    })
  });
  const button = { isConnected:true, dataset:{exportAction:'copy',exportTarget:'answer',exportRun:'x'} };
  const trigger = isTrusted => click({isTrusted, target:{closest: () => button}});
  const req = {action:'copy',target:'answer',runId:'x'};
  assert.equal(Object.keys(api).some(name => /read|paste/i.test(name)), false);
  trigger(false);
  assert.equal(api.exportAgentContent(req), 'unavailable');
  trigger(true);
  assert.equal(api.exportAgentContent({...req, target:'text'}), 'unavailable');
  trigger(true);
  assert.equal(api.exportAgentContent(req), 'copied');
  assert.equal(api.exportAgentContent(req), 'unavailable');
  assert.equal(calls.length, 1);
});

test('Windows uses only the requested binding, preserving the previous key on conflicts or save errors', () => {
  const preferred = 'Ctrl+Shift+Space', alternative = 'Ctrl+Alt+O';
  const occupied = new Set([preferred]);
  const keys = new Map(), attempts = [];
  let saved, draft;
  const globalShortcut = {
    register(key, callback) {
      attempts.push(key);
      if (occupied.has(key) || keys.has(key)) return false;
      keys.set(key, callback);
      return true;
    },
    unregister(key) { keys.delete(key); }
  };
  function start() {
    const { context, hooks, sent, fakeFs } = launcher({ platform: 'win32', globalShortcut });
    fakeFs.readFileSync = () => saved ?? '';
    fakeFs.writeFileSync = (_, data) => { draft = data; };
    fakeFs.renameSync = () => { saved = draft; };
    context.testTray = { setContextMenu: menu => { sent.menu = menu; }, setToolTip() {} };
    vm.runInContext('createWindow(); tray = testTray; loadViewerShortcut(); updateTrayMenu()', context);
    sent.window.loadURL('http://127.0.0.1:8082/');
    sent.window.show();
    const event = viewerEvent(sent);
    return { sent, fakeFs, get: () => hooks['get-viewer-shortcut'](event),
      set: (key, source = event) => hooks['set-viewer-shortcut'](source, key) };
  }
  const first = start();
  assert.equal(first.get().unavailable, true);
  assert.deepEqual(attempts, [preferred]);
  assert.match(first.set('Alt+F4').error, /valid/);
  assert.match(first.set(alternative, { sender: {} }).error, /valid/);
  assert.equal(first.set(alternative).key, alternative);
  assert.equal(first.sent.menu.find(item => item.label === 'Show OpenReLife').accelerator, alternative);
  assert.match(first.set(preferred).error, /in use/);
  assert.equal(saved, alternative);
  first.fakeFs.renameSync = () => { throw new Error('read only'); };
  assert.match(first.set('Ctrl+Shift+F2').error, /writable/);
  assert.deepEqual([...keys.keys()], [alternative]);
  keys.clear();
  const second = start();
  assert.equal(second.get().key, alternative);
  assert.equal(second.set('Off').unavailable, false);
  assert.equal(keys.size, 0);
  assert.equal(saved, 'Off');
  const disabled = start();
  assert.equal(disabled.get().key, 'Off');
  assert.equal(keys.size, 0);
  assert.equal(disabled.sent.menu.find(item => item.label === 'Show OpenReLife').accelerator, undefined);
  occupied.clear();
  assert.equal(disabled.set(preferred).key, preferred);
  assert.deepEqual([...keys.keys()], [preferred]);
});
