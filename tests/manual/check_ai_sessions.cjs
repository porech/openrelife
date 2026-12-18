/* Run with the project's Electron binary. Creates a fresh synthetic store.
 * Main, preload, renderer, sandboxed command and stdio MCP are real. Replace OS
 * presentation only. No desktop notifications, tray, shortcuts or fullscreen. */
const electron = require('electron');
const { app, BrowserWindow } = electron;
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const child = require('node:child_process');
const project = path.resolve(__dirname, '../..');
const python = path.join(project, '.venv/bin/python');
fs.mkdirSync(path.join(project, 'logs'), { recursive: true });
const out = fs.mkdtempSync(path.join(project, 'logs/ai-sessions-'));
console.log('Acceptance output', out);
const activity = app.commandLine.hasSwitch('check-activity');
const fixture = JSON.parse(child.execFileSync(python,
  ['tests/manual/check_agents_public.py', '--prepare-only', '--output', out, ...(activity ? ['--activity'] : [])], { cwd: project }));
const base = 'http://127.0.0.1:' + fixture.port;
const provider = activity || app.commandLine.hasSwitch('check-codex') ? 'codex' : 'custom';
const report = { provider, checks: [], errors: [], port: fixture.port, os_notification_stub: true };
const notices = [];
// Exercise actual IPC, PNG decoding and file writes without touching the
// desktop clipboard or displaying a save sheet over the user's desktop.
const copies = [], files = [];
const clipboard = {
  writeText: value => copies.push(value),
  writeImage: image => copies.push(image.toPNG())
};
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
let win, done = false;
function finish(error) {
  if (done) return;
  done = true;
  clearTimeout(watchdog);
  report.state = error ? 'failed' : 'passed';
  if (error) { console.error(error); report.error = error.stack; }
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
  // Electron's default quit status is zero. Propagate failures after backend cleanup.
  if (error) app.once('will-quit', event => { event.preventDefault(); app.exit(1); });
  app.quit();
}
const watchdog = setTimeout(() => finish(new Error('Acceptance timeout')), 120000);
process.on('uncaughtException', finish);
process.on('unhandledRejection', finish);
app.commandLine.appendSwitch('storage-path', fixture.archive);
app.commandLine.appendSwitch('backend-python', python);
app.commandLine.appendSwitch('no-capture');
app.commandLine.appendSwitch('show');
app.disableHardwareAcceleration();
app.focus = () => {};

class HiddenViewer extends BrowserWindow {
  constructor(options) {
    super({ ...options, show:false, focusable:false, simpleFullscreen:false, fullscreen:false,
      width:1350, height:880, webPreferences: { ...options.webPreferences, backgroundThrottling:false } });
    win = this;
    let visible = false;
    this.show = () => { visible = true; };
    this.hide = () => { visible = false; };
    this.isVisible = this.isFocused = () => visible;
    this.setSimpleFullScreen = this.setFullScreen = this.setVisibleOnAllWorkspaces = this.focus = () => {};
    this.webContents.debugger.attach('1.3');
    this.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled:true });
    this.webContents.session.webRequest.onBeforeRequest((details, callback) => {
      callback({ cancel: /^https?:/.test(details.url) && !details.url.startsWith(base + '/') });
    });
    this.webContents.on('console-message', (_event, level, msg) => {
      if (level >= 3 && !/ERR_BLOCKED_BY_CLIENT/.test(msg)) report.errors.push(msg);
    });
  }
}
class Notice extends EventEmitter {
  static isSupported() { return true; }
  constructor(options) { super(); this.options = options; }
  show() { notices.push(this); }
  close() {}
}
const isolated = {
  app, BrowserWindow:HiddenViewer, Notification:Notice, ipcMain:electron.ipcMain, clipboard,
  systemPreferences:{ isTrustedAccessibilityClient: () => true },
  screen:electron.screen, Menu:electron.Menu, nativeImage:electron.nativeImage,
  globalShortcut:{register:()=>true, unregisterAll() {}},
  Tray:class { setContextMenu() {} setToolTip() {} setImage() {} },
  dialog:{ async showSaveDialog(owner, options) {
      assert.equal(owner, win);
      assert.equal(path.dirname(options.defaultPath), app.getPath('downloads'));
      const filePath = path.join(out, path.basename(options.defaultPath));
      files.push(filePath);
      return { canceled:false, filePath };
    },
    showMessageBox(opts) { throw new Error(opts.message); },
    showErrorBox(title, message) { throw new Error(title + ' ' + message); } }
};
const desktop = path.join(project, 'electron-app');
const main = fs.readFileSync(path.join(desktop, 'main.js'), 'utf8');
vm.compileFunction(main, ['require', '__dirname'], { filename:'main.js' })(name => {
  if (name === 'electron') return isolated;
  // Do not probe or kill any other process on the host.
  if (name === 'child_process') return { ...child, exec: (_command, callback) => callback(null, '') };
  return require('node:module').createRequire(path.join(desktop, 'main.js'))(name);
}, desktop);

async function until(label, check) {
  report.stage = label;
  const end = Date.now() + (provider === 'codex' ? 100000 : label === 'protected viewer' ? 60000 : 35000);
  while (Date.now() < end) { if (await check()) return; await pause(120); }
  throw new Error('Timed out waiting for ' + label);
}
const evaluate = code => win.webContents.executeJavaScript(code);
const cdp = (method, params) => win.webContents.debugger.sendCommand(method, params);
async function key(key, code, windowsVirtualKeyCode, modifiers = 0) {
  for (const type of ['rawKeyDown', 'keyUp']) {
    await cdp('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode, modifiers });
  }
}
async function shot(name) {
  await pause(300);
  const {data} = await cdp('Page.captureScreenshot', { format:'png' });
  fs.writeFileSync(path.join(out, name + '.png'), Buffer.from(data, 'base64'));
}
async function clickExport(selector, expected) {
  const button = JSON.stringify(selector);
  await evaluate(`document.querySelector(${button}).scrollIntoView({block:'center'})`);
  await pause(120);
  const point = await evaluate(`(() => {
    const box = document.querySelector(${button}).getBoundingClientRect();
    return {x:box.x + box.width/2, y:box.y + box.height/2};
  })()`);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await cdp('Input.dispatchMouseEvent', {type, ...point, button:'left', clickCount:1});
  }
  await until('export ' + selector, async () => {
    const result = await evaluate(`document.querySelector(${button})?.dataset.result`);
    if (result === 'unavailable') throw new Error('Rejected export ' + selector);
    return result === expected;
  });
}
async function checkTextButton() {
  for (const width of [1350, 769, 768, 751, 720, 601, 600, 390]) {
    await cdp('Emulation.setDeviceMetricsOverride', { width, height:880, deviceScaleFactor:1, mobile:false });
    const button = await evaluate(`(() => {
      const control = document.querySelector('.action-btn');
      const box = control.getBoundingClientRect();
      const search = document.querySelector('#searchInput').getBoundingClientRect();
      return { x:box.x+box.width/2, y:box.y+box.height/2, gap:box.left-search.right,
        offset:Math.abs(box.top+box.height/2-search.top-search.height/2),
        width:box.width, height:box.height, icon:control.querySelector('svg').getBoundingClientRect().width,
        label:control.querySelector('span').offsetWidth > 0, name:control.getAttribute('aria-label') };
    })()`);
    assert.ok(button.gap >= 8 && button.x+button.width/2 <= width, 'Text spacing at ' + width);
    assert.ok(button.offset <= 2.5, 'Text vertical alignment at ' + width + ' offset ' + button.offset);
    assert.equal(button.name, 'Text');
    assert.equal(button.icon, 19);
    assert.equal(button.height, 38);
    assert.equal(button.label, width > 600);
    if (width <= 600) assert.equal(button.width, 38);
    if (width !== 1350 && width !== 390) continue;
    const {x,y} = button;
    await cdp('Input.dispatchMouseEvent', {type:'mouseMoved', x, y});
    await until('Text hover', () => evaluate("getComputedStyle(document.querySelector('.action-btn')).backgroundColor === 'rgb(57, 50, 80)'"));
    await shot('text-' + width);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await cdp('Input.dispatchMouseEvent', {type, x, y, button:'left', clickCount:1});
    }
    await until('Text opened', () => evaluate("!!document.querySelector('#textDialog.show') && document.querySelector('#extractedText').textContent.includes('Routine inventory sample')"));
    await key('Escape','Escape',27);
    assert.ok(await evaluate("!document.querySelector('#textDialog.show') && document.activeElement.matches('.action-btn')"));
  }
  await cdp('Emulation.clearDeviceMetricsOverride');
  await cdp('Input.dispatchMouseEvent', {type:'mouseMoved', x:4, y:300});
  report.checks.push('Text button spacing, compact icon, hover, opening OCR and restoring focus on Escape');
}

async function checkSearchLayout() {
  const size = width => cdp('Emulation.setDeviceMetricsOverride',
    { width, height:880, deviceScaleFactor:1, mobile:false });
  const geometry = selector => evaluate(`(() => {
    const input = document.querySelector('#searchInput').getBoundingClientRect();
    const box = document.querySelector('${selector}').getBoundingClientRect();
    return { centerOffset:(box.left + box.right - input.left - input.right) / 2,
      widthDelta:box.width - input.width, gap:box.top - input.bottom,
      fits:box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight };
  })()`);
  const widths = [1350, 800, 720, 390];
  await until('action menu open', () => evaluate("!!document.querySelector('#paletteActions.show')"));
  await shot('actions');
  for (const width of widths) {
    await size(width);
    const menu = await geometry('#paletteActions');
    assert.deepEqual(menu, { centerOffset:0, widthDelta:0, gap:10, fits:true }, 'Actions at ' + width);
  }
  await cdp('Emulation.clearDeviceMetricsOverride');
  // The local fixture can resolve before the first paint. Observe the loading DOM directly.
  await evaluate(`(() => {
    const results = document.querySelector('#searchResults');
    const observer = new MutationObserver(() => {
      if (!results.querySelector('.skeleton-card')) return;
      const bar = document.querySelector('#searchInput').getBoundingClientRect();
      const box = results.getBoundingClientRect();
      window.loadingAligned = box.width > 0 && box.top > bar.bottom &&
        Math.abs(box.left + box.right - bar.left - bar.right) < 1;
      observer.disconnect();
    });
    observer.observe(results, {childList:true});
  })()`);
  await cdp('Input.insertText', {text:'Lantern'});
  await until('archive results', () => evaluate("!!document.querySelector('#searchResults.show .result-card img.loaded')"));
  assert.equal(await evaluate('window.loadingAligned'), true);
  await shot('results');
  assert.equal((await geometry('#searchResults')).widthDelta, 0);
  assert.ok(await evaluate(`(() => {
    const cards = document.querySelectorAll('#searchResults .result-card');
    const left = cards[0].getBoundingClientRect().left;
    const right = cards[cards.length - 1].getBoundingClientRect().right;
    const input = document.querySelector('#searchInput').getBoundingClientRect();
    return Math.abs(left + right - input.left - input.right) < 1;
  })()`));
  for (const width of widths) {
    await size(width);
    const grid = await geometry('#searchResults');
    assert.ok(grid.fits && grid.gap === 10 && Math.abs(grid.centerOffset) < .5, 'Results at ' + width);
  }
  await cdp('Emulation.clearDeviceMetricsOverride');
  await evaluate("document.querySelector('#searchClear').click()");
  report.checks.push('actions match the input width and archive results stay centered while loading and after resize');
}

async function checkArchiveHitTargets() {
  const point = await evaluate(`(() => {
    const r = document.querySelector('#textOverlay .text-icon').getBoundingClientRect();
    return {x:r.x+r.width/2, y:r.y+r.height/2};
  })()`);
  const clickMarker = async () => {
    for (const type of ['mousePressed', 'mouseReleased']) {
      await cdp('Input.dispatchMouseEvent', {type, ...point, button:'left', clickCount:1});
    }
  };
  const hover = () => evaluate("!!document.querySelector('#textOverlay .text-icon:hover')");
  const popup = () => evaluate("!!document.querySelector('#textPopup.show')");
  await cdp('Input.dispatchMouseEvent', {type:'mouseMoved', ...point});
  assert.equal(await hover(), false);
  assert.equal(await popup(), false);
  assert.ok(await evaluate(`(() => {
    const slider = document.querySelector('#timelineSlider');
    slider.focus();
    return document.activeElement !== slider && !document.querySelector('#agentPanel').hidden &&
      ['.action-btn','#timelineSlider','#textOverlay .text-icon'].every(selector => {
        const r = document.querySelector(selector).getBoundingClientRect();
        return !document.elementFromPoint(r.x+r.width/2,r.y+r.height/2).closest('.fullscreen-container');
      });
  })()`));
  await clickMarker();
  assert.ok(await evaluate("document.querySelector('#agentPanel').hidden && document.querySelector('#agentBackdrop').hidden"));
  assert.equal(await popup(), false, 'The closing click must not reach the OCR marker');
  await cdp('Input.dispatchMouseEvent', {type:'mouseMoved', ...point});
  await clickMarker();
  assert.equal(await hover(), true);
  assert.equal(await popup(), true);
  await evaluate("document.querySelector('#textPopupOverlay').click(); document.querySelector('#jumpToLatestBtn').click()");
  report.checks.push('blur blocks archive controls and closes the panel without clicking through to OCR');
}

async function check() {
  await until('protected viewer', () => win?.isVisible() && win.webContents.getURL() === base + '/' &&
    !win.webContents.isLoadingMainFrame() && evaluate('!!window.openrelifeAgentUI'));
  await cdp('Emulation.setFocusEmulationEnabled', { enabled:true });
  const api = (route, body) => evaluate(`fetch(${JSON.stringify(route)}, ${JSON.stringify(body ?
    {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)} : {})})
      .then(async r => {if(!r.ok)throw new Error(await r.text());return r.json()})`);
  assert.equal((await api('/api/recording-status')).viewer_open, true);
  const command = [python, path.join(project, 'tests/manual/session_fixture.py')].map(s => JSON.stringify(s)).join(' ');
  const settings = await api('/api/agent/settings');
  await api('/api/agent/settings', { preset:provider, command:provider === 'codex' ? settings.presets.codex : command, timeout_seconds:90 });
  if (provider === 'custom') {
    const data = JSON.parse(fs.readFileSync(path.join(out, 'fixture-manifest.json')));
    await evaluate(`goToTimestamp(${Number(data.identifiers.ocr_marker)})`);
    await until('OCR marker', () => evaluate("!!document.querySelector('#textOverlay .text-icon')"));
    await checkTextButton();
  }
  await evaluate("document.getElementById('agentOpen').click()");
  await until('first use', () => evaluate("document.getElementById('agentIntro').open"));
  assert.equal((await api('/api/agent/setup')).reviewed, false);
  await shot('first-use');
  await key('Escape','Escape',27);
  await until('dismissed without approval', () => evaluate("!document.getElementById('agentIntro').open"));
  assert.equal((await api('/api/agent/setup')).reviewed, false);
  await evaluate("document.getElementById('agentOpen').click()");
  await until('review available', () => evaluate("document.getElementById('agentIntro').open && !document.getElementById('agentIntroAccept').hidden"));
  await evaluate("document.getElementById('agentIntroAccept').click()");
  await until('draft ready', () => evaluate("document.activeElement.id === 'agentQuestion'"));
  const lens = () => evaluate(`(() => {
    const button = document.getElementById('agentDeep');
    const style = getComputedStyle(button);
    return [button.getAttribute('aria-pressed'), style.animationName, style.boxShadow];
  })()`);
  assert.deepEqual(await lens(), ['false','none','none']);
  await evaluate("document.getElementById('agentDeep').click()");
  assert.deepEqual(await lens(), ['true','none','none']);
  await shot('draft');
  if (provider === 'custom') await checkArchiveHitTargets();
  else await evaluate("document.getElementById('agentClose').click()");
  await evaluate("document.getElementById('searchInput').focus()");

  if (provider === 'custom') await checkSearchLayout();
  const question = activity ?
    'Fammi un grafico a torta interattivo di come ho usato il PC per app il 19 marzo 2026 dalle 10:00 alle 10:05 UTC. Indica eventuali intervalli non osservati. Voglio filtrare le fonti cliccando sulla legenda.' :
    provider === 'codex' ?
    'Compare the Project Lantern join screen and the first observed in-call capture in the last seven days. Include an interactive visual comparison with the two screenshot previews and a slider. Cite both observations and explain any uncertainty.' :
    'Compare the Project Lantern join screen and the first call capture';
  await cdp('Input.insertText', {text:question});
  await key('Enter','Enter',13,4);
  await until('accepted search', () => evaluate("document.querySelector('#agentPanel').dataset.runId && !document.querySelector('#searchInput').value"));
  const id = await evaluate("document.querySelector('#agentPanel').dataset.runId");
  report.quick = id;
  assert.deepEqual(await lens(), ['false','none','none']);
  assert.ok(await evaluate("!!document.querySelector('#agentCancel:not([hidden]) rect')"));
  await shot('working');
  await key('Escape','Escape',27);
  await until('viewer hidden', () => !win.isVisible());
  await until('capture protection released', async () => !(await api('/api/recording-status')).viewer_open);
  report.checks.push('Cmd+Enter cleared the submitted input and Esc hid the viewer');
  await until('background completion', async () => {
    const run = await api('/api/agent/runs/' + id);
    if (run.error) throw new Error(run.error);
    return notices.length === 1;
  });
  assert.equal(win.isVisible(), false);
  assert.doesNotMatch(JSON.stringify(notices[0].options), /Lantern/);
  notices[0].emit('click');
  await until('notification target', () => win.isVisible() && evaluate(
    `document.querySelector('#agentPanel[data-run-id="${id}"][data-state="completed"]:not([hidden])') !== null`));
  assert.equal((await api('/api/recording-status')).viewer_open, true);
  report.checks.push('private notification activated the right result after capture protection');
  const quick = await api('/api/agent/runs/' + id);
  if (provider === 'codex') {
    const manifest = JSON.parse(fs.readFileSync(path.join(out, 'fixture-manifest.json')));
    report.summary = { title:quick.title, coverage:quick.coverage, calls:quick.tool_calls,
      bytes:quick.returned_bytes, answer:quick.answer, visual:quick.visual };
    await shot('codex');
    assert.ok(quick.title);
    if (activity) {
      assert.ok(quick.events.some(e => e.tool === 'activity_summary'));
      assert.ok(await evaluate("!!document.querySelector('.agent-visual-document')?.shadowRoot.querySelector('svg')"), 'Expected a generated graphic');
      assert.ok(await evaluate(`(() => {
        const tree = document.querySelector('.agent-visual-document').shadowRoot;
        for (const item of tree.querySelectorAll('button')) {
          item.click();
          if (!document.querySelector('.agent-custom-group').hidden) return true;
        }
        return false;
      })()`), 'Expected an interactive legend');
      const visible = await evaluate(`[...document.querySelectorAll('.agent-thumb')].map(a => a.dataset.frameId)`);
      const samples = Object.entries(manifest.identifiers).filter(([name]) => name.startsWith('activity_'));
      const apps = visible.map(id => Number(samples.find(([,value]) => value === id)[0].split('_')[1]))
        .map(t => t < 100 ? 'Code' : t < 240 ? 'Notes' : 'Safari');
      assert.ok(visible.length && new Set(apps).size === 1, 'Expected one app in the selected source group');
      await shot('activity-filter');
      report.checks.push('Codex created a custom chart with an interactive evidence filter');
      assert.deepEqual(report.errors, []);
      return;
    }
    for (const id of [manifest.identifiers.meeting_first, manifest.meeting_previous_join_screen]) {
      assert.ok(quick.answer.includes('openrelife://frame/' + id), 'Missing fixture citation ' + id);
    }
    assert.ok(await evaluate("!!document.querySelector('.agent-visual-document')"), 'CLI visual declined by renderer');
    assert.deepEqual(report.errors, []);
    report.checks.push('Codex created a grounded visual result');
    return;
  }
  assert.equal(quick.title, 'Project Lantern');
  assert.equal(quick.coverage.images, 2);
  assert.equal(quick.visual.version, 1);
  assert.equal(quick.answer.includes('openrelife-visual'), false);
  await until('visual presentation', () => evaluate("!!document.querySelector('.agent-visual-document')"));
  await shot('answer');
  const checkToolbar = () => evaluate(`(() => {
    const turn = document.querySelector('.agent-turn');
    const actions = turn.querySelector('.agent-answer-actions');
    const answer = turn.querySelector('.agent-visual-document:not([hidden]), .agent-answer:not([hidden])');
    const reply = actions.querySelector('.agent-respond');
    const deeper = actions.querySelector('[data-part=agentExtend]');
    const row = reply.getBoundingClientRect();
    const lens = deeper.getBoundingClientRect();
    return {
      below:!!answer && actions.getBoundingClientRect().top >= answer.getBoundingClientRect().bottom,
      adjacent:row.width > 0 && lens.width > 0 && Math.abs(row.top - lens.top) < 1 &&
        lens.left >= row.right && lens.left - row.right <= 8,
      fits:actions.scrollWidth <= actions.clientWidth + 1,
      quiet:!turn.querySelector('[data-part=agentState]').textContent,
      collapsed:!!turn.querySelector('details:not([open]) > [data-part=agentTotals]')
    };
  })()`);
  const expectedToolbar = {below:true, adjacent:true, fits:true, quiet:true, collapsed:true};
  assert.deepEqual(await checkToolbar(), expectedToolbar, 'Quick answer precedes adjacent Reply and Search deeper actions');
  await evaluate("document.querySelector('#agentRespond').click()");
  assert.equal(await evaluate("document.activeElement.id"), 'agentReply');
  assert.equal(await evaluate("document.featurePolicy.allowsFeature('clipboard-read')"), false);
  assert.equal(quick.exports.length, 2);
  assert.equal(copies.length + files.length, 0);
  await evaluate("document.querySelector('#agentExports button').click()");
  assert.equal(copies.length, 0, 'Untrusted script clicks must not export');
  await clickExport('#agentExports [data-export-action=save]', 'saved');
  const chart = electron.nativeImage.createFromPath(files[0]);
  assert.ok(chart.getSize().width > 800 && chart.getSize().height > 100);
  await clickExport('#agentExports [data-export-action=copy]', 'copied');
  assert.deepEqual(electron.nativeImage.createFromBuffer(copies[0]).getSize(), chart.getSize());
  await evaluate("document.querySelector('.agent-visual-tools button').click()");
  assert.deepEqual(await checkToolbar(), expectedToolbar, 'Text mode keeps actions below its answer');
  await clickExport('#agentExports [data-export-action=copy]', 'copied');
  assert.equal(copies[1], quick.answer);
  await clickExport('#agentExports [data-export-action=save]', 'saved');
  assert.equal(fs.readFileSync(files[1], 'utf8'), quick.answer);
  await clickExport('#agentExportSuggestions [data-export-action=copy]', 'copied');
  assert.equal(copies[2], 'Project Lantern · 15 seconds');
  await clickExport('#agentExportSuggestions [data-export-action=save]', 'saved');
  assert.ok(files[2].endsWith(quick.exports[1].frame_id + '.png'));
  assert.equal(electron.nativeImage.createFromPath(files[2]).getSize().width, 1100);
  report.checks.push('trusted export of a chart, Markdown, MCP excerpt and full-size screenshot with isolated clipboard');
  await evaluate("document.querySelector('.agent-visual-tools button').click()");
  await evaluate("document.querySelector('#agentDetails summary').click()");
  assert.ok(await evaluate("document.getElementById('agentDetails').open"));
  await evaluate("document.querySelector('#agentDetails summary').scrollIntoView({block:'start'})");
  assert.match(await evaluate("document.getElementById('agentTotals').textContent"), /Quick search .*tool calls/);
  await shot('details');
  await evaluate("document.querySelector('#agentDetails summary').click()");
  assert.ok(await evaluate(`(() => {
    const tree = document.querySelector('.agent-visual-document').shadowRoot;
    const slider = tree.querySelector('input');
    slider.value = '1'; slider.dispatchEvent(new Event('input'));
    return tree.querySelectorAll('figure')[0].hidden && !tree.querySelectorAll('figure')[1].hidden;
  })()`));
  await evaluate("document.querySelector('[aria-label=\"Inspect selected screenshot\"]').click()");
  await until('screenshot inspection', () => evaluate("!!document.querySelector('dialog[open] img')?.naturalWidth"));
  const currentFrame = () => evaluate("document.querySelector('dialog[open] img')?.src");
  const timeline = () => evaluate("document.getElementById('timelineSlider').value");
  const timelinePosition = await timeline(), initialFrame = await currentFrame();
  const point = await evaluate(`(() => {
    const image = document.querySelector('dialog[open] img').getBoundingClientRect();
    const arrows = [...document.querySelectorAll('dialog[open] .agent-step')];
    if (arrows.length !== 2 || arrows.some(a => {
      const r = a.getBoundingClientRect();
      return r.left < image.left || r.right > image.right || Math.abs(r.top + r.height/2 - image.top - image.height/2) > 1;
    })) return null;
    return {x:image.x + image.width/2, y:image.y + image.height/2};
  })()`);
  assert.ok(point, 'Both arrows should overlay the image');
  const clickAt = async ({x,y}) => {
    for (const type of ['mousePressed','mouseReleased']) {
      await cdp('Input.dispatchMouseEvent', {type, x, y, button:'left', clickCount:1});
    }
  };
  await clickAt(point);
  assert.equal(await currentFrame(), initialFrame, 'Clicking the photo keeps the viewer open');
  await cdp('Input.dispatchMouseEvent', {type:'mouseWheel', ...point, deltaX:100, deltaY:1});
  await until('horizontal swipe', async () => (await currentFrame()) !== initialFrame);
  await evaluate("document.querySelector('.agent-step.previous').click()");
  assert.equal(await currentFrame(), initialFrame);
  await key('ArrowRight','ArrowRight',39);
  assert.notEqual(await currentFrame(), initialFrame);
  // Deliver an immediate reversal to the underlying timeline as can happen
  // with a latched trackpad target. Only the open inspector may advance.
  const behind = deltaX => evaluate(`document.getElementById('screenshotArea').dispatchEvent(
    new WheelEvent('wheel', {deltaX:${deltaX}, deltaY:1, bubbles:true, cancelable:true}))`);
  await behind(-80);
  assert.equal(await currentFrame(), initialFrame);
  await behind(80);
  assert.notEqual(await currentFrame(), initialFrame);
  assert.equal(await timeline(), timelinePosition);

  await until('inspector action ready', () => evaluate("!!document.querySelector('dialog[open] [data-export-action=copy]')"));
  await shot('inspector');
  await clickExport('dialog[open] [data-export-action=copy]', 'copied');
  assert.equal(electron.nativeImage.createFromBuffer(copies[3]).getSize().width, 1100);
  await clickExport('dialog[open] [data-export-action=save]', 'saved');
  assert.ok(files[3].endsWith((await currentFrame()).split('/').at(-2) + '.png'));
  report.checks.push('inspector copy and save follow screenshot navigation');
  // Reopen before the queued close event. Cleanup must not discard the new image.
  assert.ok(await evaluate(`(async () => {
    const dialog = document.querySelector('dialog[open]');
    const closed = new Promise(resolve => dialog.addEventListener('close', resolve, {once:true}));
    dialog.querySelector('.agent-inspector-close').click();
    if (dialog.open) return false;
    document.querySelector('[aria-label="Inspect selected screenshot"]').click();
    await closed;
    return dialog.open && !!dialog.querySelector('img');
  })()`));
  await until('reopen inspector', () => evaluate("!!document.querySelector('dialog[open] img')?.naturalWidth"));
  await key('Escape','Escape',27);
  await until('close inspector', () => evaluate("!document.querySelector('dialog[open]')"));
  await evaluate("document.querySelector('.agent-thumb[aria-current]').click()");
  await until('photo for margin click', () => evaluate("!!document.querySelector('dialog[open] img')?.naturalWidth"));
  const margin = await evaluate(`(() => {
    const view = document.querySelector('dialog[open] .agent-inspector-view').getBoundingClientRect();
    const img = document.querySelector('dialog[open] img').getBoundingClientRect();
    return {x:(view.left+img.left)/2, y:img.top+img.height/2, gap:img.left-view.left};
  })()`);
  assert.ok(margin.gap > 10);
  await clickAt(margin);
  assert.ok(await evaluate("!document.querySelector('dialog[open]') && !document.querySelector('#agentPanel').hidden"));
  const direction = Number(timelinePosition) > 0 ? -1 : 1;
  await behind(45 * direction);
  assert.equal(await timeline(), timelinePosition);
  await evaluate("document.querySelector('#agentClose').click()");
  await behind(45 * direction);
  assert.notEqual(await timeline(), timelinePosition);
  await evaluate("document.querySelector('.agent-session').click()");
  await until('quick reopened', () => evaluate("!!document.querySelector('#agentPanel:not([hidden]) #agentExtend:not([hidden])')"));
  report.checks.push('foreground viewer precedence, immediate reversals and normal timeline after closing');
  report.checks.push('agent slider, screenshot inspection and keyboard navigation');
  await evaluate("document.getElementById('agentExtend').click()");
  await until('working glow', async () => (await lens())[1] === 'agent-pulse');
  await shot('deep');
  await until('extended answer', async () => {
    const { runs } = await api('/api/agent/runs');
    const card = runs.find(r => r.mode === 'extended');
    if (!card) return false;
    const run = await api('/api/agent/runs/' + card.run_id);
    if (run.error) throw new Error(run.error);
    if (run.state !== 'completed') return false;
    assert.equal(run.source_run_id, id);
    assert.equal(run.coverage.reused_images, 2);
    assert.equal(run.coverage.images, 2);
    report.extended = run.run_id;
    return true;
  });
  await until('extended UI', () => evaluate("!!document.querySelector('#agentPanel[data-state=completed] .agent-visual-document')"));
  assert.deepEqual(await lens(), ['true','none','none']);
  assert.equal(await evaluate("document.getElementById('agentDetails').open"), false);
  report.checks.push('Quick default, deep toggle, working glow, square Stop and collapsed details');
  assert.ok(await evaluate("document.getElementById('agentExtend').hidden"), 'Deep answer cannot extend itself');
  await shot('extended');
  const aligned = () => evaluate(`(() => {
    const stream = document.querySelector('#agentStream');
    const end = document.querySelector('#agentDetails').getBoundingClientRect().bottom;
    const input = document.querySelector('#agentReplyForm').getBoundingClientRect().top;
    return stream.scrollHeight - stream.clientHeight - stream.scrollTop <= 2 &&
      input - end >= 0 && input - end <= 22;
  })()`);
  assert.ok(await aligned(), 'Lazy thumbnails should keep the last answer next to the input');
  await cdp('Emulation.setEmulatedMedia', { features:[{ name:'prefers-reduced-motion', value:'reduce' }] });
  for (const width of [720, 390]) {
    await cdp('Emulation.setDeviceMetricsOverride', { width, height:760, deviceScaleFactor:1, mobile:false });
    await shot('compact-' + width);
    assert.ok(await aligned(), 'Keep the chat at the bottom at ' + width);
    assert.deepEqual(await checkToolbar(), expectedToolbar, 'Earlier Quick actions at ' + width);
    const clipped = await evaluate(`['#agentPanel', '#agentSessions', '.agent-film', '.search-wrapper', '.agent-header-actions']
      .filter(s => { const el = document.querySelector(s), box = el.getBoundingClientRect();
        return el.scrollWidth > el.clientWidth + 1 || box.left < 0 || box.right > innerWidth + 1;
      })`);
    assert.deepEqual(clipped, [], 'Layout overflow at ' + width + 'px: ' + clipped);
  }
  await cdp('Emulation.clearDeviceMetricsOverride');
  report.checks.push('720px and 390px layouts with reduced motion');
  report.checks.push('per-answer actions below text and charts, adjacent Reply and Search deeper, metadata in details');
  await evaluate("document.querySelector('#agentClose').click()");
  await shot('bubbles');
  const hover = await evaluate(`(() => {
    const b = document.querySelector('.agent-session').getBoundingClientRect();
    return { x:b.left + b.width / 2, y:b.top + b.height / 2 };
  })()`);
  const opacity = () => evaluate("getComputedStyle(document.querySelector('.session-dismiss')).opacity");
  assert.equal(await opacity(), '0');
  await cdp('Input.dispatchMouseEvent', {type:'mouseMoved', ...hover});
  await until('bubble dismiss on hover', async () => await opacity() === '1');
  await shot('hover');
  report.checks.push('bubble dismiss appears on hover');
  await evaluate("document.querySelector('.agent-session').click()");
  await until('reply composer', () => evaluate("!!document.querySelector('#agentReplyForm:not([hidden])')"));
  await evaluate("document.querySelector('#agentReply').focus()");
  await cdp('Input.insertText', {text:'Only show the first observation'});
  await shot('reply');
  await key('Enter','Enter',13);
  await until('reply completed', () => evaluate("document.querySelectorAll('#agentTurns button').length === 3 && document.querySelector('#agentPanel').dataset.state === 'completed'"));
  const childId = await evaluate("document.querySelector('#agentPanel').dataset.runId");
  const child = await api('/api/agent/runs/' + childId);
  assert.equal(child.reply_to, report.extended);
  assert.equal(child.thread_id, id);
  assert.equal(child.query, 'Only show the first observation');
  assert.equal((await api('/api/agent/runs/' + id)).query, question);
  await shot('follow-up');
  assert.ok(await aligned(), 'A short follow-up leaves no empty tail');
  assert.ok(await evaluate(`(() => {
    const current = document.querySelector('#agentCurrent');
    const stream = document.querySelector('#agentStream');
    return current.offsetHeight < stream.clientHeight && current.offsetTop > stream.scrollTop;
  })()`), 'Previous answers should fill the space above a short reply');
  await cdp('Emulation.setDeviceMetricsOverride', {width:1350, height:2600, deviceScaleFactor:1, mobile:false});
  await until('short conversation bottom alignment', async () => await aligned() &&
    evaluate("document.querySelector('#agentStream').scrollHeight === document.querySelector('#agentStream').clientHeight"));
  await cdp('Emulation.clearDeviceMetricsOverride');
  await until('restore bottom after resize', aligned);
  await evaluate("document.querySelector('#agentReply').focus()");
  await cdp('Input.insertText', {text:'First line\nSecond line\nThird line'});
  await until('multiline composer bottom alignment', aligned);
  report.checks.push('short reply, whole conversation and multiline composer keep a compact gap at the bottom');
  win.webContents.reload();
  await pause(500);
  await until('inbox after reload', () => !win.webContents.isLoadingMainFrame() &&
    evaluate("document.querySelectorAll('.agent-session').length===1"));
  await evaluate("document.querySelector('.agent-session').click()");
  const restored = () => evaluate("document.querySelectorAll('#agentTurns button').length===3 && !!document.querySelector('#agentCurrent .agent-answer').textContent");
  await until('restored reply', restored);
  const mark = index => '#agentTurns button:nth-child(' + index + ')';
  const at = index => evaluate("document.querySelector('" + mark(index) + "').hasAttribute('aria-current')");
  await until('latest marker', () => at(3));
  const position = await evaluate(`(() => {
    const rect = document.querySelector('#agentTurns button').getBoundingClientRect();
    return {x:rect.left + 10, y:rect.top + rect.height/2};
  })()`);
  await cdp('Input.dispatchMouseEvent', {type:'mouseMoved', ...position});
  await until('preview earlier answer', () => evaluate("!document.querySelector('#agentTurnPreview').hidden && document.querySelector('#agentTurnPreview span').textContent.includes('Join screen')"));
  await shot('thread-hover');
  assert.ok(await aligned(), 'Keep the latest answer aligned after a reload');
  await evaluate("document.querySelector('#agentTurns button').click()");
  await until('first turn', () => at(1));
  assert.equal(await evaluate("document.querySelector('.agent-turn .agent-prompt').textContent"), question);
  assert.equal(await evaluate("document.querySelector('#agentCurrent .agent-prompt').textContent"), child.query);
  assert.ok(await evaluate("document.querySelector('.agent-turn .agent-visual-document').shadowRoot.querySelector('input') !== null"));
  await evaluate("document.querySelector('.agent-turn .agent-visual-tools button').click()");
  await clickExport('.agent-turn:first-child [data-export-action=copy]', 'copied');
  assert.equal(copies.at(-1), quick.answer);
  await evaluate("document.querySelector('.agent-turn .agent-visual-tools button').click()");
  await evaluate("document.querySelector('.agent-turn .agent-respond').click()");
  assert.match(await evaluate("document.querySelector('#agentReplyTarget').textContent"), /Project Lantern/);
  await evaluate("document.querySelector('#agentReplyTarget').click()");
  await evaluate("document.querySelector('#agentStream').scrollTop = 90");
  await evaluate("document.querySelector('#agentClose').click(); document.querySelector('.agent-session').click()");
  await until('resume reading', () => evaluate("!!document.querySelector('.agent-turn:first-child .agent-visual-document') && Math.abs(document.querySelector('#agentStream').scrollTop-90)<2"));
  const streamPoint = await evaluate(`(() => {
    const r = document.querySelector('#agentStream').getBoundingClientRect();
    return {x:r.left + 42, y:r.top + r.height / 2};
  })()`);
  await cdp('Input.dispatchMouseEvent',{type:'mouseWheel', ...streamPoint, deltaX:2, deltaY:115});
  await until('vertical scroll in thread', () => evaluate("document.querySelector('#agentStream').scrollTop > 145"));
  await shot('thread-scroll');
  await evaluate("document.querySelector('#agentTurns button:nth-child(2)').focus()");
  await key('Enter','Enter',13);
  await until('keyboard navigation', () => at(2));
  await until('middle turn', () => evaluate("!!document.querySelector('.agent-turn:nth-child(2) .agent-visual-document')"));
  assert.equal(await evaluate("document.querySelector('.agent-turn:nth-child(2)').dataset.turn"), report.extended);
  await evaluate("document.querySelector('.agent-turn:nth-child(2) .agent-thumb').click()");
  await until('historical viewer', () => evaluate("!!document.querySelector('dialog[open] [data-export-action]')"));
  assert.equal(await evaluate("document.querySelector('dialog[open] [data-export-action]').dataset.exportRun"), report.extended);
  const readingPosition = () => evaluate("document.querySelector('#agentStream').scrollTop");
  const savedPosition = await readingPosition();
  await clickAt({x:4,y:300});
  assert.ok(await evaluate("!document.querySelector('dialog[open]') && !document.querySelector('#agentPanel').hidden && !document.querySelector('#agentBackdrop').hidden"));
  assert.equal(await readingPosition(), savedPosition);
  assert.ok(await at(2));
  report.checks.push('photo stays open on image click, margins and backdrop close only the inspector at the same answer');
  report.checks.push('thread scroll, preview, jump, scoped export and viewer, reply target, reading position after reopening');
  assert.equal((await api('/api/agent/runs')).runs.length, 3);
  report.checks.push('reply, extended review and unchanged original in one bubble after reload');
  await evaluate("document.querySelector('#agentClose').click();document.querySelector('.session-dismiss').click()");
  await until('remove all turns', () => evaluate("!document.querySelector('.agent-session')"));
  assert.equal((await api('/api/agent/runs')).runs.length, 0);
  report.checks.push('remove completed conversation without deleting archive sources');

  await evaluate("document.querySelector('#searchInput').focus()");
  await cdp('Input.insertText', {text:'Investigate Project Lantern in place'});
  await key('Enter','Enter',13,4);
  await until('in-flight Quick search', () => evaluate("!!document.querySelector('#agentPanel[data-state=running]:not([hidden]) #agentDeep:enabled')"));
  const active = await evaluate("document.querySelector('#agentPanel').dataset.runId");
  const current = () => api('/api/agent/runs/' + active);
  await until('initial text search', async () => (await current()).tool_calls === 1);
  assert.equal((await current()).mode, 'quick');
  await evaluate("document.querySelector('#agentDeep').click(); document.querySelector('#agentDeep').click()");
  await until('active search deepened', async () => (await lens())[0] === 'true');
  assert.equal(await evaluate("document.querySelector('#agentDeep').disabled"), true);
  assert.equal((await current()).mode, 'extended');
  assert.match(await evaluate("document.querySelector('#agentState').textContent"), /Deep search requested/);
  await shot('live-deep');
  const outside = {x:30, y:320};
  assert.equal(await evaluate("document.elementFromPoint(30,320).id"), 'agentBackdrop');
  for (const type of ['mousePressed', 'mouseReleased']) {
    await cdp('Input.dispatchMouseEvent', {type, ...outside, button:'left', clickCount:1});
  }
  assert.ok(win.isVisible());
  assert.ok(await evaluate("document.querySelector('#agentPanel').hidden && !document.querySelector('.fullscreen-container').inert"));
  assert.equal(await evaluate("document.querySelector('.agent-session').dataset.runId"), active);
  assert.equal((await current()).state, 'running');
  await until('in-place Deep answer', async () => {
    const run = await current();
    if (run.error) throw new Error(run.error);
    return run.state === 'completed';
  });
  const result = await current();
  assert.equal(result.title, 'Project Lantern');
  assert.equal(result.tool_calls, 3);
  assert.match(result.answer, /Verified capture/);
  assert.deepEqual(result.events.filter(e => e.type === 'search_steered').map(e => e.tool), ['neighboring_frames']);
  assert.equal(result.events.filter(e => e.type === 'command').length, 1);
  assert.deepEqual((await api('/api/agent/runs')).runs.map(r => r.run_id), [active]);
  await until('background answer ready', () => evaluate("!!document.querySelector('.agent-session[data-state=completed]')"));
  await evaluate("document.querySelector('.agent-session').click()");
  await until('single completed turn', () => evaluate("!!document.querySelector('#agentPanel:not([hidden])[data-state=completed] #agentExtend[hidden]')"));
  assert.equal(await evaluate("document.querySelector('#agentPanel').dataset.runId"), active);
  report.checks.push('backdrop keeps the viewer open and the same running search completes and reopens from its bubble');
  assert.equal(await evaluate("document.querySelectorAll('.agent-turn').length"), 1);
  report.checks.push('running Quick to Deep in one command, one answer and one session, preserving earlier evidence');
  assert.deepEqual(report.errors, []);
}
app.whenReady().then(check).then(() => finish(), finish);
