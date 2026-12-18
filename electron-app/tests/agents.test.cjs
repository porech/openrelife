/* Product HTML/JS contracts in a simulated DOM, not a native visual acceptance test. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { JSDOM } = require('jsdom');

const project = path.resolve(__dirname, '../..');
const python = path.join(project, '.venv/bin/python');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openrelife-agent-dom-'));
const control = crypto.randomBytes(32).toString('base64url');
const connections = new Set();
let backend, base, manifest, log;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await check()) return; await wait(50); }
  throw new Error('DOM/API condition did not become true');
}
async function api(route, body, headers = {}) {
  const response = await fetch(base + route, { method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', 'X-OpenReLife-Control': control, ...headers },
    body: body ? JSON.stringify(body) : undefined });
  const value = await response.json();
  assert.equal(response.status, 200, JSON.stringify(value));
  return value;
}
before(async () => {
  execFileSync(python, ['tests/manual/check_agents_public.py', '--prepare-only', '--output', root], { cwd: project });
  const settings = JSON.parse(fs.readFileSync(path.join(root, 'archive/settings.json')));
  manifest = JSON.parse(fs.readFileSync(path.join(root, 'fixture-manifest.json')));
  base = `http://127.0.0.1:${settings.server_port}`;
  log = fs.createWriteStream(path.join(root, 'backend.log'));
  await startBackend();
});
async function startBackend() {
  backend = spawn(python, ['-m', 'openrelife.app', '--storage-path', path.join(root, 'archive'), '--no-capture'],
    { cwd: project, env: { ...process.env, OPENRELIFE_CONTROL_FD: '3', PYTHONDONTWRITEBYTECODE: '1' }, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
  backend.stdio[3].end(control); backend.stdout.pipe(log, { end: false }); backend.stderr.pipe(log, { end: false });
  await until(async () => {
    if (backend.exitCode !== null) throw new Error('Fixture backend exited; ' + root);
    try { await api('/api/recording-status'); return true; } catch { return false; }
  }, 30000);
}
async function stopBackend() {
  if (backend && backend.exitCode === null) {
    backend.kill('SIGTERM'); await Promise.race([new Promise(resolve => backend.once('exit', resolve)), wait(3000)]);
    if (backend.exitCode === null) backend.kill('SIGKILL');
  }
}
after(async () => {
  for (const dom of connections) dom.window.close();
  await stopBackend();
  if (log) log.end();
  const output = path.join(project, 'logs/agent-dom-test-location.json');
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, JSON.stringify({ artifact_directory: root, native_visual_test: false }, null, 2));
});

async function page({ loadPreferences = true, firstUse = false, electronAPI } = {}) {
  const response = await fetch(base + '/', { headers: { 'X-OpenReLife-Control': control } });
  assert.equal(response.status, 200);
  const html = await response.text();
  const dom = new JSDOM(html, { url: base, runScripts: 'outside-only', pretendToBeVisual: true });
  connections.add(dom);
  const win = dom.window;
  if (electronAPI) win.electronAPI = electronAPI;
  for (const link of win.document.querySelectorAll('link[href^="/assets/"]')) {
    const css = await fetch(base + link.getAttribute('href'), { headers: { 'X-OpenReLife-Control': control } }).then(result => result.text());
    const style = win.document.createElement('style'); style.textContent = css; win.document.head.append(style);
  }
  win.AbortController = globalThis.AbortController;
  win.AbortSignal = globalThis.AbortSignal;
  win.fetch = (url, options = {}) => fetch(new URL(url, base), {
    ...options, headers: { ...(options.headers || {}), 'X-OpenReLife-Control': control } });
  win.alert = message => { win.testAlert = String(message); };
  win.confirm = () => false;
  win.scrollTo = () => {};
  win.HTMLElement.prototype.scrollIntoView = () => {};
  win.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  win.HTMLDialogElement.prototype.close = function () { this.open = false; };
  const inline = [...win.document.querySelectorAll('script:not([src])')].map(script => script.textContent).join('\n');
  const scripts = [inline];
  for (const script of win.document.querySelectorAll('script[src^="/assets/"]')) {
    const content = await fetch(base + script.getAttribute('src'), { headers: { 'X-OpenReLife-Control': control } }).then(result => result.text());
    // Existing session tests switch synthetic commands via the control API.
    // The setup flow itself is exercised against the backend below and in Electron.
    if (!firstUse && script.src.endsWith('/agent-setup.js')) {
      scripts.push(content, 'window.openrelifeAgentSetup = () => ({ready:() => true, reset() {}});');
    } else scripts.push(content);
  }
  // A single eval preserves the shared global lexical scope of browser scripts.
  win.eval(scripts.join('\n'));
  // outside-only intentionally disables inline attributes in jsdom. Bind the
  // product's actual handlers as a browser would, rather than replacing them.
  for (const attribute of ['onclick','oninput','onkeydown','onfocus']) {
    for (const element of win.document.querySelectorAll(`[${attribute}]`)) {
      element[attribute] = new win.Function('event',element.getAttribute(attribute));
    }
  }
  if (loadPreferences) {
    await win.openSettings('ai', 'agent');
    assert.equal(win.document.getElementById('settingsError').hidden, true);
    win.closeSettings();
  }
  return dom;
}

async function saveAgentSettings(win, doc) {
  await win.openSettings('ai', 'agent');
  doc.getElementById('agentCommand').dispatchEvent(new win.Event('input', { bubbles: true }));
  doc.getElementById('settingsSave').click();
  await until(() => doc.getElementById('settingsStatus').textContent === 'All changes saved');
  assert.equal(doc.getElementById('settingsError').hidden, true);
  win.closeSettings();
}

test('Viewer presentations introduce search once and preserve foreground inputs', async () => {
  let reset, seen = false, claims = 0;
  const dom = await page({ loadPreferences: false, electronAPI: {
    onResetUI: callback => { reset = callback; }, onOpenSettings: () => {},
    claimSearchIntroduction: async () => { claims++; const first = !seen; seen = true; return first; },
  } });
  const win = dom.window, doc = win.document;
  await reset({ presentation: true });
  assert.equal(doc.activeElement.id, 'searchInput');
  assert.equal(doc.getElementById('paletteActions').classList.contains('show'), true);
  await reset();
  assert.equal(doc.activeElement, doc.body);
  assert.equal(doc.getElementById('paletteActions').classList.contains('show'), false);
  assert.equal(claims, 1, 'Hiding must not consume introduction state');
  await reset({ presentation: true });
  assert.equal(doc.activeElement, doc.body);
  assert.equal(doc.getElementById('paletteActions').classList.contains('show'), false);
  doc.getElementById('agentPanel').hidden = false;
  doc.getElementById('agentQuestion').focus();
  await reset({ presentation: true });
  assert.equal(doc.activeElement.id, 'agentQuestion');
  assert.equal(claims, 2, 'Foreground panels must not consume introduction state');
  dom.window.close(); connections.delete(dom);
});

test('Escape closes Text on the first press with no search, empty search or active search', async () => {
  const dom=await page(),win=dom.window,doc=win.document;let hidden=0;
  win.electronAPI={hideWindow:()=>{hidden++;}};
  await win.goToTimestamp(Number(manifest.identifiers.document_local));
  const trigger=doc.querySelector('button[onclick="openTextDialog(false)"]');
  for(const scenario of ['plain','empty search','active search','AI tab']){
    trigger.focus();trigger.click();
    await until(()=>doc.getElementById('textDialog').classList.contains('show'));
    if(scenario.includes('search')){
      const input=doc.getElementById('dialogFindInput');input.focus();
      if(scenario==='active search'){input.value='meeting';input.dispatchEvent(new win.Event('input',{bubbles:true}));}
    }
    if(scenario==='AI tab')doc.getElementById('modeLabelAi').click();
    doc.activeElement.dispatchEvent(new win.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
    assert.equal(doc.getElementById('textDialog').classList.contains('show'),false,scenario);
    assert.equal(doc.getElementById('dialogFindInput').value,'');
    assert.equal(hidden,0,'Escape also hid the underlying app');
    assert.equal(doc.activeElement,trigger);
  }
  dom.window.close();connections.delete(dom);
});

test('Document viewer preserves literal OCR, screenshot context, copy and find semantics', async () => {
  const dom=await page(),win=dom.window,doc=win.document;
  const id=manifest.identifiers.document_local,entry=await api('/api/entry/'+id);
  await win.goToTimestamp(Number(id));
  await until(()=>doc.getElementById('screenshot').src.endsWith(id+'.webp'));
  const trigger=doc.querySelector('button[onclick="openTextDialog(false)"]');trigger.focus();trigger.click();
  await until(()=>doc.getElementById('extractedText').textContent===entry.text);
  assert.equal(doc.getElementById('textDialogApp').textContent,entry.app);
  assert.equal(doc.getElementById('textDialogSourceTitle').textContent,'Document fixture <local>');
  assert.match(doc.getElementById('textDialogImage').src,new RegExp(`/api/frames/${id}/thumbnail$`));
  assert.equal(doc.querySelector('#extractedText img'),null);
  assert.equal(doc.querySelector('#extractedText b'),null);
  assert.equal(win.documentCompromised,undefined);
  let copied;
  Object.defineProperty(win.navigator,'clipboard',{configurable:true,value:{writeText:async text=>{copied=text;}}});
  doc.getElementById('btnCopyText').click();await until(()=>copied===entry.text);
  assert.equal(copied,entry.text);
  assert.match(doc.getElementById('textDialogStats').textContent,/10 lines/);
  const input=doc.getElementById('dialogFindInput');input.value='meeting';input.dispatchEvent(new win.Event('input',{bubbles:true}));
  assert.equal(doc.querySelectorAll('#extractedText mark').length,3);
  assert.equal(doc.getElementById('extractedText').textContent,entry.text);
  doc.getElementById('dialogFindNext').click();assert.equal(doc.getElementById('dialogFindCount').textContent,'2/3');
  doc.getElementById('modeLabelAi').click();
  assert.match(doc.getElementById('extractedText').textContent,/No AI transcription/);
  assert.equal(doc.getElementById('dialogFindCount').textContent,'0/0');
  assert.equal(doc.getElementById('btnCopyText').disabled,true);
  doc.getElementById('modeLabelBase').click();assert.equal(doc.getElementById('extractedText').textContent,entry.text);
  const slider=doc.getElementById('timelineSlider'),before=slider.value;
  doc.getElementById('textDialogClose').dispatchEvent(new win.KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true,cancelable:true}));
  assert.equal(slider.value,before);
  input.focus();input.dispatchEvent(new win.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
  assert.equal(doc.getElementById('textDialog').classList.contains('show'),false);
  assert.equal(input.value,'');
  assert.equal(doc.getElementById('textDialogImage').getAttribute('src'),null);
  assert.equal(doc.getElementById('extractedText').textContent,'');
  assert.equal(doc.activeElement,trigger);
  dom.window.close();connections.delete(dom);
});

test('AI document completion stays bound to its requested screenshot after navigation', async () => {
  const dom=await page(),win=dom.window,doc=win.document;
  const originalFetch=win.fetch;let release,started=0,requested;
  const pending=new Promise(resolve=>{release=resolve;});
  win.fetch=(url,options={})=>{
    if(String(url)==='/api/config?full=true')return Promise.resolve({ok:true,json:async()=>({provider:'gemini',api_key:'synthetic-key'})});
    if(String(url)==='/api/ai-ocr'){started++;requested=JSON.parse(options.body);return pending;}
    return originalFetch(url,options);
  };
  const first=manifest.identifiers.document_local,second=manifest.identifiers.document_ai;
  await win.goToTimestamp(Number(first));doc.querySelector('button[onclick="openTextDialog(false)"]').click();
  await until(()=>doc.getElementById('textDialogSourceTitle').textContent==='Document fixture <local>');
  doc.getElementById('btnRunAI').click();await until(()=>started===1);
  assert.equal(doc.getElementById('btnRunAI').disabled,true);
  await win.runAIOCR();assert.equal(started,1);
  assert.equal(String(requested.timestamp),first);
  win.closeTextDialog();await win.goToTimestamp(Number(second));win.openTextDialog(false);
  await until(()=>doc.getElementById('textDialogSourceTitle').textContent==='Document with AI text');
  release({ok:true,json:async()=>({text:'Only the requested frame gets this result',words_coords:[]})});
  await until(()=>!doc.getElementById('btnRunAI').disabled);
  doc.getElementById('modeLabelAi').click();
  assert.equal(doc.getElementById('extractedText').textContent,'AI transcription\n\nMeeting summary & <keep literally>.');
  win.closeTextDialog();await win.goToTimestamp(Number(first));win.openTextDialog(false);doc.getElementById('modeLabelAi').click();
  assert.equal(doc.getElementById('extractedText').textContent,'Only the requested frame gets this result');
  dom.window.close();connections.delete(dom);
});

test('Document handles empty text, failed copying and a failed AI extraction without losing local OCR', async () => {
  const dom=await page(),win=dom.window,doc=win.document;
  await win.goToTimestamp(Number(manifest.identifiers.document_empty));win.openTextDialog(false);
  await until(()=>doc.getElementById('textDialogSourceTitle').textContent==='Empty text fixture');
  assert.match(doc.getElementById('extractedText').textContent,/No text available/);
  assert.equal(doc.getElementById('btnCopyText').disabled,true);
  win.closeTextDialog();await win.goToTimestamp(Number(manifest.identifiers.document_local));win.openTextDialog(false);
  const local=(await api('/api/entry/'+manifest.identifiers.document_local)).text;
  await until(()=>doc.getElementById('extractedText').textContent===local);
  Object.defineProperty(win.navigator,'clipboard',{value:{writeText:async()=>{throw new Error('Synthetic clipboard denial');}}});
  doc.getElementById('btnCopyText').click();await until(()=>doc.getElementById('toastContainer').textContent.includes('Could not copy'));
  const originalFetch=win.fetch;
  win.fetch=(url,options={})=>String(url)==='/api/config?full=true'?Promise.resolve({ok:true,json:async()=>({provider:'gemini',api_key:'synthetic-key'})}):String(url)==='/api/ai-ocr'?Promise.resolve({ok:false,json:async()=>({error:'Synthetic provider failure'})}):originalFetch(url,options);
  doc.getElementById('btnRunAI').click();await until(()=>doc.getElementById('toastContainer').textContent.includes('Synthetic provider failure'));
  assert.equal(doc.getElementById('btnRunAI').disabled,false);
  assert.equal(doc.getElementById('extractedText').textContent,local);
  dom.window.close();connections.delete(dom);
});

test('Command+Comma opens settings from inputs, is advertised in search actions and preserves edits', async () => {
  const dom = await page({ loadPreferences:false }); const win = dom.window, doc = win.document;
  assert.equal(doc.querySelector('#settingsPaletteAction kbd').textContent,process.platform === 'darwin' ? '⌘,' : 'Ctrl+,');
  const shortcut = options => new win.KeyboardEvent('keydown',{key:',',code:'Comma',metaKey:true,bubbles:true,cancelable:true,...options});
  doc.getElementById('searchInput').focus();
  doc.getElementById('searchInput').dispatchEvent(shortcut({isComposing:true}));
  assert.equal(doc.getElementById('settingsModalOverlay').hidden,true);
  doc.getElementById('searchInput').dispatchEvent(shortcut({}));
  await until(()=>!doc.getElementById('settingsFields').disabled);
  assert.equal(doc.getElementById('settingsModalOverlay').hidden,false);
  assert.equal(doc.getElementById('paletteActions').classList.contains('show'),false);
  win.closeSettings();
  await wait(160);
  assert.equal(doc.activeElement.id,'searchInput');
  assert.equal(doc.getElementById('paletteActions').classList.contains('show'),true);
  doc.getElementById('settingsPaletteAction').click();
  doc.querySelector('[data-settings-section="capture"]').click();
  const input=doc.getElementById('intervalInput');input.value='17';
  input.dispatchEvent(new win.Event('input',{bubbles:true}));input.focus();
  const event=shortcut({});input.dispatchEvent(event);
  assert.equal(event.defaultPrevented,true);
  assert.equal(doc.querySelector('[data-settings-pane="capture"]').hidden,false);
  assert.equal(input.value,'17');
  win.closeSettings();
  doc.getElementById('searchInput').dispatchEvent(shortcut({metaKey:false,ctrlKey:true}));
  assert.equal(doc.getElementById('settingsModalOverlay').hidden,false);
  assert.equal(input.value,'17');
  doc.getElementById('settingsDiscard').click();win.closeSettings();
  doc.getElementById('settingsPaletteAction').click();
  assert.equal(doc.getElementById('settingsModalOverlay').hidden,false);
  dom.window.close();connections.delete(dom);
});

test('Screenshot storage is real, bounded by its disk and available from the sidebar', async () => {
  const dom=await page();const win=dom.window,doc=win.document;
  await win.openSettings('storage');
  let usage;
  await until(async()=>{usage=await api('/api/storage/usage');return !usage.scanning&&usage.state==='ready';});
  const images=fs.readdirSync(path.join(root,'archive/screenshots'),{withFileTypes:true}).filter(item=>item.isFile()&&/\.(webp|png|jpe?g|tiff|bmp)$/i.test(item.name));
  assert.equal(usage.screenshot_count,images.length);
  assert.ok(usage.screenshots_bytes>0);
  assert.ok(usage.disk_total_bytes>=usage.disk_free_bytes);
  const unauthorized=await fetch(base+'/api/storage/usage');assert.equal(unauthorized.status,403);
  await until(()=>!['Measuring…','Unavailable'].includes(doc.getElementById('settingsStorageUsed').textContent));
  assert.match(doc.getElementById('settingsStorageCapacity').textContent,/\//);
  assert.match(doc.getElementById('settingsStorageFree').textContent,/free/);
  assert.ok(Number(doc.getElementById('settingsStorageMeter').getAttribute('aria-valuenow'))>=0);
  doc.querySelector('[data-settings-section="general"]').click();
  doc.getElementById('settingsStorageUsageLink').click();
  assert.equal(doc.querySelector('[data-settings-pane="storage"]').hidden,false);
  dom.window.close();connections.delete(dom);
});

test('Dedicated permissions show current grants and use the Electron Accessibility authority', async () => {
  const dom=await page();const win=dom.window,doc=win.document;
  if (process.platform !== 'darwin') {
    assert.equal(doc.querySelector('[data-settings-section="permissions"]'), null);
    await win.openSettings('permissions');
    assert.equal(doc.querySelector('[data-settings-pane="general"]').hidden, false);
    dom.window.close();connections.delete(dom);
    return;
  }
  const originalFetch=win.fetch,calls=[];let screen=false,hide=0;
  win.electronAPI={isAccessibilityTrusted:async()=>true,hideWindow:()=>{hide++;}};
  win.fetch=(url,options={})=>{
    if(String(url)==='/api/permissions')return Promise.resolve({ok:true,json:async()=>({screen,accessibility:false})});
    if(String(url)==='/api/open-settings'){calls.push(JSON.parse(options.body));return Promise.resolve({ok:true,json:async()=>({ok:true})});}
    return originalFetch(url,options);
  };
  await win.openSettings('permissions');
  await until(()=>doc.getElementById('settingsPermissionScreen').textContent==='Not granted');
  assert.equal(doc.getElementById('settingsPermissionAccessibility').textContent,'Granted');
  assert.equal(doc.querySelectorAll('[data-settings-pane="privacy"] [data-settings-permission]').length,0);
  doc.querySelector('[data-settings-permission="screen"]').click();
  await until(()=>hide===1);assert.deepEqual(calls,[{which:'screen'}]);
  screen=true;await win.pollPermissions();
  assert.equal(doc.getElementById('settingsPermissionScreen').textContent,'Granted');
  dom.window.close();connections.delete(dom);
});

test('Sidebar settings preserve drafts, layer above Ask AI, and save only changed preferences', async () => {
  const dom = await page(); const win = dom.window, doc = win.document;
  const initial = await api('/api/settings');
  const posts = [], originalFetch = win.fetch;
  win.fetch = (url, options = {}) => {
    if (options.method === 'POST' && ['/api/settings', '/api/agent/settings', '/api/config'].includes(String(url))) {
      posts.push({ url: String(url), body: JSON.parse(options.body) });
    }
    return originalFetch(url, options);
  };
  doc.getElementById('agentOpen').click();
  await until(() => !doc.getElementById('agentPanel').hidden);
  doc.getElementById('agentQuestion').value = 'Keep my question';
  doc.getElementById('agentConfigure').click();
  await until(() => !doc.getElementById('settingsFields').disabled);
  assert.equal(doc.querySelector('[data-settings-pane="ai"]').hidden, false);
  const settingsZ = Number(win.getComputedStyle(doc.getElementById('settingsModalOverlay')).zIndex);
  assert.ok(settingsZ > Number(win.getComputedStyle(doc.getElementById('agentPanel')).zIndex));
  doc.querySelector('[data-settings-section="capture"]').click();
  const interval = doc.getElementById('intervalInput'); interval.value = String(initial.interval + 1);
  interval.dispatchEvent(new win.Event('input', { bubbles: true }));
  doc.querySelector('[data-settings-section="storage"]').click();
  doc.querySelector('[data-settings-section="capture"]').click();
  assert.equal(interval.value, String(initial.interval + 1));
  let hidden = 0; win.electronAPI = { hideWindow: () => { hidden++; } };
  interval.dispatchEvent(new win.KeyboardEvent('keydown', { key:'Escape', bubbles:true, cancelable:true }));
  assert.equal(doc.getElementById('settingsModalOverlay').hidden, true);
  assert.equal(doc.getElementById('agentPanel').hidden, false);
  assert.equal(doc.getElementById('agentQuestion').value, 'Keep my question');
  assert.equal(hidden, 0);
  await win.openSettings('capture');
  assert.equal(interval.value, String(initial.interval + 1));
  doc.getElementById('settingsSave').click();
  await until(() => doc.getElementById('settingsStatus').textContent === 'All changes saved');
  assert.deepEqual(posts, [{url:'/api/settings',body:{interval:String(initial.interval + 1)}}]);
  assert.equal((await api('/api/settings')).interval, initial.interval + 1);
  assert.equal((await api('/api/settings')).retention_days, initial.retention_days);
  interval.value = '20'; interval.dispatchEvent(new win.Event('input', { bubbles:true }));
  doc.getElementById('settingsDiscard').click();
  assert.equal(interval.value, String(initial.interval + 1));
  assert.equal(doc.getElementById('settingsSave').disabled, true);
  const classic = await fetch(base + '/classic', { headers: { 'X-OpenReLife-Control': control } });
  assert.equal(classic.status, 200);
  const classicHtml = await classic.text();
  assert.match(classicHtml, /settings=ai-ocr/);
  assert.doesNotMatch(classicHtml, /id="aiApiKey"/);
  dom.window.close(); connections.delete(dom);
});

test('Settings keep a saved provider key and validate new providers before any write', async () => {
  const dom = await page(); const win = dom.window, doc = win.document;
  await win.openSettings('ai','ocr');
  doc.getElementById('aiProvider').value = 'gemini';
  doc.getElementById('aiApiKey').value = 'synthetic-key-never-sent-to-a-provider';
  doc.getElementById('aiApiKey').dispatchEvent(new win.Event('input',{bubbles:true}));
  doc.getElementById('settingsSave').click();
  await until(() => doc.getElementById('settingsStatus').textContent === 'All changes saved');
  assert.equal(doc.getElementById('aiApiKey').value, '');
  const original = await api('/api/config?full=true');
  const posts = [], originalFetch=win.fetch;
  win.fetch=(url,options={})=>{if(options.method==='POST')posts.push(String(url));return originalFetch(url,options);};
  doc.getElementById('aiProvider').value='claude';
  doc.getElementById('aiProvider').dispatchEvent(new win.Event('change',{bubbles:true}));
  doc.getElementById('qualitySelect').value='low';
  doc.getElementById('settingsSave').click();
  assert.match(doc.getElementById('settingsError').textContent,/Enter a key/);
  assert.deepEqual(posts,[]);
  assert.deepEqual(await api('/api/config?full=true'),original);
  assert.equal(doc.activeElement.id,'aiApiKey');
  doc.getElementById('settingsDiscard').click();
  assert.equal(doc.getElementById('aiProvider').value,'gemini');
  dom.window.close();connections.delete(dom);
});

test('Unavailable settings cannot save defaults, and retry loads the real values', async () => {
  const dom=await page({loadPreferences:false});const win=dom.window,doc=win.document;
  const originalFetch=win.fetch;
  win.fetch=(url,options={})=>String(url)==='/api/settings'?Promise.reject(new Error('Synthetic offline failure')):originalFetch(url,options);
  await win.openSettings('storage');
  assert.equal(doc.getElementById('settingsFields').disabled,true);
  assert.equal(doc.getElementById('settingsSave').disabled,true);
  assert.match(doc.getElementById('settingsError').textContent,/Synthetic offline failure/);
  win.fetch=originalFetch;doc.getElementById('settingsRetry').click();
  await until(()=>!doc.getElementById('settingsFields').disabled);
  assert.equal(doc.getElementById('retentionSelect').value,String((await api('/api/settings')).retention_days));
  assert.equal(doc.getElementById('settingsError').hidden,true);
  dom.window.close();connections.delete(dom);
});

test('A partial settings failure retains unsaved edits and does not repeat successful writes', async () => {
  const dom=await page();const win=dom.window,doc=win.document;
  await win.openSettings('ai','agent');
  doc.getElementById('agentPreset').value='custom';
  doc.getElementById('agentPreset').dispatchEvent(new win.Event('change',{bubbles:true}));
  doc.getElementById('agentCommand').value='/bin/cat';
  doc.getElementById('aiApiKey').value='synthetic-replacement-key';
  doc.getElementById('agentCommand').dispatchEvent(new win.Event('input',{bubbles:true}));
  const originalFetch=win.fetch,posts=[];let fail=true;
  win.fetch=(url,options={})=>{
    if(options.method==='POST')posts.push(String(url));
    if(String(url)==='/api/config'&&options.method==='POST'&&fail)return Promise.resolve({ok:false,status:503,json:async()=>({error:'Synthetic config write failure'})});
    return originalFetch(url,options);
  };
  doc.getElementById('settingsSave').click();
  await until(()=>doc.getElementById('settingsStatus').textContent==='Review the remaining changes');
  assert.match(doc.getElementById('settingsError').textContent,/Some changes were saved/);
  assert.equal(doc.getElementById('aiApiKey').value,'synthetic-replacement-key');
  assert.equal((await api('/api/agent/settings')).command,'/bin/cat');
  fail=false;doc.getElementById('settingsSave').click();
  await until(()=>doc.getElementById('settingsStatus').textContent==='All changes saved');
  assert.deepEqual(posts,['/api/agent/settings','/api/config','/api/config']);
  assert.equal(doc.getElementById('aiApiKey').value,'');
  dom.window.close();connections.delete(dom);
});

test('Command+Enter and AI button use saved command; Markdown and previews stay safe', async () => {
  const dom = await page(); const win = dom.window; const doc = win.document;
  doc.getElementById('agentOpen').click();
  await until(() => doc.getElementById('agentCommand').value.length > 0);
  const answer = `## Fixture\n\n**Bold** and *italic*, with [source](openrelife://frame/${manifest.identifiers.meeting_first}).\n\n- First\n- Second\n\n| Time | Status |\n| --- | --- |\n| 10:00 | Joined |\n\n\`\`\`html\n<img src=x onerror="window.compromised=true">\n\`\`\`\n\n<img src=x onerror="window.compromised=true"><script>window.compromised=true</script> [unsafe](javascript:alert(1)) [external](https://example.com) ![remote](https://example.com/tracking.gif)`;
  const program = `import json; print(json.dumps({'answer': ${JSON.stringify(answer)}}))`;
  doc.getElementById('agentPreset').value = 'custom';
  doc.getElementById('agentPreset').dispatchEvent(new win.Event('change', { bubbles: true }));
  doc.getElementById('agentCommand').value = `${JSON.stringify(python)} -c ${JSON.stringify(program)}`;
  await saveAgentSettings(win, doc);
  doc.getElementById('searchInput').value = 'Synthetic DOM command test';
  const event = new win.KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true });
  doc.getElementById('searchInput').dispatchEvent(event);
  assert.equal(event.defaultPrevented, true);
  await until(() => doc.getElementById('agentPanel').dataset.state === 'completed', 20000);
  assert.match(doc.getElementById('agentAnswer').textContent, /Fixture/);
  assert.match(doc.getElementById('agentAnswer').textContent, /No archive tools were used/);
  assert.equal(doc.querySelector('#agentAnswer strong').textContent, 'Bold');
  assert.equal(doc.querySelector('#agentAnswer em').textContent, 'italic');
  assert.equal(doc.querySelectorAll('#agentAnswer li').length, 2);
  assert.equal(doc.querySelector('#agentAnswer td').textContent, '10:00');
  assert.match(doc.querySelector('#agentAnswer pre code').textContent, /<img src=x/);
  assert.equal(doc.querySelector('#agentAnswer img'), null);
  assert.equal(doc.querySelector('#agentAnswer script'), null);
  assert.equal(win.compromised, undefined);
  assert.equal(doc.querySelectorAll('#agentAnswer a').length, 0, 'Unobserved IDs cannot authorize previews');
  doc.getElementById('agentClose').click();
  assert.equal(doc.getElementById('searchInput').placeholder, 'Search your history…');
  assert.equal(doc.getElementById('agentOpen').textContent, 'Ask AI');
  assert.equal(doc.getElementById('agentOpen').parentElement.id, 'searchWrapper');
  const priorRun = doc.getElementById('agentTraceDownload').href;
  const withEvidence = `import json,os,urllib.request; connection=json.load(open(os.environ['OPENRELIFE_CONNECTION'])); request=urllib.request.Request(connection['url']+'/api/agent/tools',data=json.dumps({'tool':'find_frames','arguments':{'frame_ids':[${JSON.stringify(manifest.identifiers.meeting_first)}]}}).encode(),headers={'Content-Type':'application/json','Authorization':'Bearer '+os.environ['OPENRELIFE_RUN_TOKEN']}); json.load(urllib.request.urlopen(request)); print(json.dumps({'answer':${JSON.stringify(answer)}}))`;
  doc.getElementById('agentCommand').value = `${JSON.stringify(python)} -c ${JSON.stringify(withEvidence)}`;
  await saveAgentSettings(win, doc);
  await until(async () => (await api('/api/agent/settings')).command.includes('urllib.request'));
  doc.getElementById('searchInput').value = 'Synthetic AI button query';
  doc.getElementById('agentOpen').click();
  await until(() => doc.getElementById('agentTraceDownload').href !== priorRun && doc.getElementById('agentPanel').dataset.state === 'completed', 20000);
  assert.equal(doc.getElementById('agentQuestion').value, 'Synthetic AI button query');
  assert.equal(doc.getElementById('agentPanel').hidden, false);
  const evidence = doc.querySelector('#agentEvidence a');
  assert.ok(evidence);
  evidence.dispatchEvent(new win.MouseEvent('mouseenter'));
  await until(() => !doc.getElementById('agentFramePreview').hidden);
  assert.match(doc.querySelector('#agentFramePreview img').src, new RegExp(manifest.identifiers.meeting_first));
  evidence.dispatchEvent(new win.MouseEvent('mouseleave'));
  evidence.dispatchEvent(new win.MouseEvent('mouseenter'));
  evidence.dispatchEvent(new win.MouseEvent('mouseleave'));
  await wait(300);
  assert.equal(doc.getElementById('agentFramePreview').hidden, true);
  assert.equal(doc.querySelectorAll('#agentAnswer a').length, 1);
  assert.equal(doc.getElementById('agentTraceDownload').hidden, false);
  const source = doc.querySelector('#agentAnswer a');
  source.dispatchEvent(new win.MouseEvent('mouseenter'));
  await until(() => !doc.getElementById('agentFramePreview').hidden);
  const thumbnail = doc.querySelector('#agentFramePreview img');
  assert.equal(new URL(thumbnail.src).pathname, `/api/frames/${manifest.identifiers.meeting_first}/thumbnail`);
  assert.equal(source.getAttribute('aria-describedby'), 'agentFramePreview');
  const image = await fetch(thumbnail.src, { headers: { 'X-OpenReLife-Control': control } });
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('content-type'), 'image/jpeg');
  assert.equal(image.headers.get('cache-control'), 'private, no-store');
  assert.equal((await fetch(thumbnail.src)).status, 403);
  const decoded = await require('canvas').loadImage(Buffer.from(await image.arrayBuffer()));
  assert.ok(decoded.width <= 480 && decoded.height <= 300);
  thumbnail.dispatchEvent(new win.Event('error'));
  assert.match(doc.getElementById('agentFramePreview').textContent, /unavailable/);
  source.dispatchEvent(new win.MouseEvent('mouseleave'));
  assert.equal(doc.getElementById('agentFramePreview').hidden, true);
  source.focus();
  assert.equal(doc.getElementById('agentFramePreview').hidden, false);
  doc.getElementById('agentClose').click();
  assert.equal(doc.getElementById('agentFramePreview').hidden, true);
  dom.window.close(); connections.delete(dom);
});

test('Focused controls keep arrow keys while timeline navigation still works', async () => {
  const dom = await page(); const win = dom.window; const doc = win.document;
  doc.getElementById('agentOpen').click();
  await until(() => doc.getElementById('agentCommand').value.length > 0);
  const slider = doc.getElementById('timelineSlider'); slider.value = '500';
  const editor = doc.createElement('div'); editor.contentEditable = 'true';
  editor.setAttribute('contenteditable', 'true'); editor.tabIndex = 0;
  const nested = doc.createElement('span'); nested.textContent = 'Editable text';
  editor.append(nested); doc.body.append(editor);
  const controls = ['agentQuestion', 'agentCommand', 'agentTimeout', 'agentPreset', 'searchInput'].map(id => doc.getElementById(id));
  controls.push(nested);
  for (const control of controls) {
    control.focus();
    for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']) {
      for (const modifiers of [{}, { shiftKey: true }, { metaKey: true }, { altKey: true }]) {
        const event = new win.KeyboardEvent('keydown', { key, ...modifiers, bubbles: true, cancelable: true });
        control.dispatchEvent(event);
        assert.equal(event.defaultPrevented, false, `${control.id || 'contenteditable'} ${key} was intercepted`);
        assert.equal(slider.value, '500', `${control.id || 'contenteditable'} ${key} moved the timeline`);
      }
    }
  }
  doc.activeElement.blur();
  const archive = doc.querySelector('.fullscreen-container');
  assert.equal(archive.inert, true);
  doc.body.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
  assert.equal(slider.value, '500', 'Unfocused arrow keys must not move the blurred timeline');
  doc.getElementById('agentClose').click();
  assert.equal(archive.inert, false);
  doc.body.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
  assert.equal(slider.value, '501');
  doc.body.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
  assert.equal(slider.value, '500');
  const handled = new win.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true });
  handled.preventDefault(); doc.body.dispatchEvent(handled);
  assert.equal(slider.value, '500');
  doc.body.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowRight', isComposing: true, bubbles: true, cancelable: true }));
  assert.equal(slider.value, '500');
  dom.window.close(); connections.delete(dom);
});

test('Ask AI locks the question while running and restores editing on Stop, completion and failure', async () => {
  const dom = await page(); const win = dom.window; const doc = win.document;
  const question = doc.getElementById('agentQuestion'), field = doc.getElementById('agentQuestionField');
  doc.getElementById('searchInput').focus();
  assert.ok(doc.getElementById('paletteActions').classList.contains('show'));
  assert.equal(doc.querySelector('#agentPaletteAsk kbd').textContent, process.platform === 'darwin' ? '⌘Enter' : 'Ctrl+Enter');
  doc.getElementById('agentPaletteAsk').click();
  await until(() => doc.getElementById('agentCommand').value.length > 0);
  assert.equal(doc.getElementById('agentPanel').hidden, false);
  assert.equal(doc.getElementById('paletteActions').classList.contains('show'), false);
  doc.getElementById('agentPreset').value = 'custom';
  doc.getElementById('agentPreset').dispatchEvent(new win.Event('change'));
  async function command(program) {
    const value = `${JSON.stringify(python)} -c ${JSON.stringify(program)}`;
    doc.getElementById('agentCommand').value = value;
    doc.getElementById('agentTimeout').value = '60';
    await saveAgentSettings(win, doc);
    await until(async () => (await api('/api/agent/settings')).command === value);
  }
  function assertEditing(enabled) {
    assert.equal(question.disabled, !enabled);
    assert.equal(field.classList.contains('is-running'), !enabled);
    assert.equal(field.getAttribute('aria-busy'), String(!enabled));
  }
  await command('import time; time.sleep(30)');
  question.value = 'Original question'; doc.getElementById('agentStart').click();
  assertEditing(false);
  await until(() => !doc.getElementById('agentCancel').disabled);
  // Editing the search box cannot overwrite the running session's question.
  doc.getElementById('searchInput').value = 'Another search';
  assert.equal(question.value, 'Original question');
  doc.getElementById('agentCancel').click();
  assertEditing(true);
  assert.equal(doc.getElementById('agentStart').disabled, true);
  question.value = 'New draft after Stop';
  await until(() => doc.getElementById('agentState').textContent.startsWith('cancelled'));
  assertEditing(true);
  assert.equal(doc.getElementById('agentStart').disabled, false);
  assert.equal(question.value, 'New draft after Stop');
  await command('import time; time.sleep(1); print("Finished")');
  doc.getElementById('agentStart').click(); assertEditing(false);
  await until(() => doc.getElementById('agentPanel').dataset.state === 'completed');
  assertEditing(true);
  await command('import sys; sys.exit(2)');
  doc.getElementById('agentStart').click(); assertEditing(false);
  await until(() => doc.getElementById('agentState').textContent.startsWith('failed'));
  assertEditing(true);
  question.value = 'x'.repeat(12001);
  doc.getElementById('agentStart').click(); assertEditing(false);
  await until(() => doc.getElementById('agentState').textContent.includes('12000'));
  assertEditing(true);
  dom.window.close(); connections.delete(dom);
});

test('Extended launch uses the selected mode and a failed background run opens by ID', async () => {
  const notices = [];
  let reopen;
  const dom = await page({ electronAPI: {
    hideWindow() {}, onResetUI() {}, onOpenSettings() {},
    notifyAgentFinished: id => notices.push(id),
    onOpenAgentRun: callback => { reopen = callback; }
  } });
  const doc = dom.window.document;
  const el = id => doc.getElementById(id);
  const panel = el('agentPanel');
  const program = "import sys,time; prompt=sys.stdin.read();time.sleep(.4);sys.exit(19 if 'Extended search.' in prompt else 23)";
  await api('/api/agent/settings', { preset:'custom', timeout_seconds:20,
    command: JSON.stringify(python) + ' -c ' + JSON.stringify(program) });
  assert.equal(el('agentSearchMode'), null);
  el('agentOpen').click();
  await until(() => !panel.hidden);
  const lens = el('agentDeep');
  assert.equal(lens.getAttribute('aria-pressed'), 'false');
  lens.click();
  assert.equal(lens.getAttribute('aria-pressed'), 'true');
  lens.click();
  assert.equal(lens.getAttribute('aria-pressed'), 'false');
  lens.click();
  el('agentQuestion').value = 'Synthetic unavailable command';
  el('agentStart').click();
  assert.equal(lens.disabled, true);
  assert.equal(lens.getAttribute('aria-pressed'), 'true');
  assert.ok(el('agentCancel').querySelector('svg rect'));
  assert.equal(el('agentPrompt'), null);
  await until(() => !!panel.dataset.runId);
  const run = panel.dataset.runId;
  assert.equal(el('searchInput').value, '');
  el('agentClose').click();
  await until(() => notices.includes(run));
  assert.equal(panel.hidden, true);
  assert.equal((await api('/api/agent/runs/' + run)).exit_code, 19);
  reopen(run);
  await until(() => !panel.hidden && panel.dataset.state === 'failed');
  assert.match(el('agentAnswer').textContent, /code 19/);
  assert.equal(el('agentExtend').hidden, true);
  el('agentNew').click();
  assert.equal(lens.getAttribute('aria-pressed'), 'false');
  assert.equal(el('agentDetails').hidden, true);
  lens.click();
  el('searchInput').value = 'A fresh quick search from the archive';
  el('agentOpen').click();
  await until(() => !!panel.dataset.runId && panel.dataset.runId !== run);
  assert.equal((await api('/api/agent/runs/' + panel.dataset.runId)).mode, 'quick');
  assert.equal(lens.getAttribute('aria-pressed'), 'false');
  await until(() => panel.dataset.state === 'failed');
  assert.match(el('agentAnswer').textContent, /code 23/);
  assert.deepEqual(notices, [run]);
  connections.delete(dom); dom.window.close();
});

test('Sessions queue, notify once in the background and reopen the correct run without replay', async () => {
  const notices = [], watches = [];
  let hidden = 0, onOpen, tick;
  const dom = await page({ electronAPI: {
    hideWindow: () => { hidden++; },
    onOpenSettings() {}, onResetUI() {},
    watchAgentRuns: active => watches.push(active),
    onAgentTick: callback => { tick = callback; },
    notifyAgentFinished: id => notices.push(id),
    onOpenAgentRun: callback => { onOpen = callback; }
  } });
  const win = dom.window, doc = win.document;
  const panel = doc.getElementById('agentPanel'), search = doc.getElementById('searchInput');
  const get = id => api('/api/agent/runs/' + id);
  const pill = id => doc.querySelector('#agentSessions [data-run-id="' + id + '"]');
  async function submit(query, seconds) {
    const program = 'import json,time,sys;sys.stdin.read();print(json.dumps({"title":"' + query +
      '"}),flush=True);time.sleep(' + seconds + ');print(json.dumps({"answer":"Result for ' + query + '"}))';
    await api('/api/agent/settings', { preset: 'custom', command: JSON.stringify(python) + ' -c ' + JSON.stringify(program), timeout_seconds: 45 });
    search.value = query;
    search.dispatchEvent(new win.Event('input', { bubbles: true }));
    search.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, cancelable: true, bubbles: true }));
    await until(() => search.value === '' && panel.dataset.runId);
    return panel.dataset.runId;
  }
  const first = await submit('Session A', 30);
  const second = await submit('Session B', 30);
  const third = await submit('Session C', 0.6);
  assert.notEqual(first, second);
  assert.equal((await get(third)).state, 'queued');
  await until(async () => (await get(first)).title === 'Session A' && (await get(second)).title === 'Session B');
  await tick();
  await until(() => pill(first)?.textContent.includes('Session A'));
  assert.ok(pill(second).textContent.includes('Session B'));
  assert.ok(pill(third).textContent.includes('Queued'));
  assert.equal(watches.at(-1), true);

  // The queued job must retain the command chosen when it was accepted.
  await api('/api/agent/settings', { preset: 'custom', command: '/bin/false', timeout_seconds: 45 });
  doc.body.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(hidden, 1);
  assert.equal(panel.hidden, true);
  assert.equal((await get(third)).state, 'queued');
  pill(first).click();
  await until(() => panel.dataset.runId === first && panel.dataset.state === 'running');
  doc.getElementById('agentCancel').click();
  await until(async () => (await get(first)).state === 'cancelled');
  await until(() => notices.includes(third));
  assert.equal(panel.dataset.runId, first);
  assert.equal((await get(second)).state, 'running');
  await tick(); await tick();
  assert.deepEqual(notices, [third]);
  const count = (await api('/api/agent/runs')).runs.length;
  onOpen(third);
  await until(() => panel.dataset.runId === third && panel.dataset.state === 'completed');
  assert.match(doc.getElementById('agentAnswer').textContent, /Result for Session C/);
  assert.equal((await api('/api/agent/runs')).runs.length, count);
  const details = doc.getElementById('agentDetails');
  assert.equal(details.hidden, false);
  assert.equal(details.open, false);
  details.querySelector('summary').click();
  assert.equal(details.open, true);
  const otherClose = pill(second).parentNode.querySelector('.session-dismiss');
  otherClose.click();
  assert.equal(pill(second), null);
  assert.equal((await get(second)).state, 'running');
  assert.equal(panel.dataset.runId, third);
  assert.ok(doc.getElementById('agentDismiss').querySelector('svg'));
  doc.getElementById('agentEdit').click();
  assert.equal(doc.getElementById('agentQuestion').value, 'Session C');
  assert.equal(doc.getElementById('agentAnswer').textContent, '');
  assert.equal((await api('/api/agent/runs')).runs.length, count);
  pill(third).click();
  await until(() => panel.dataset.runId === third && panel.dataset.state === 'completed');
  doc.getElementById('agentDismiss').click();
  await until(() => panel.hidden && !pill(third));
  doc.querySelector('#agentSessions .agent-more').click();
  assert.equal(pill(third), null);
  assert.ok(pill(first));
  pill(first).parentNode.querySelector('.session-dismiss').click();
  await until(() => !pill(first));
  assert.ok(pill(second));
  await tick();
  assert.equal(pill(first), null);
  const remaining = (await api('/api/agent/runs')).runs;
  assert.ok(!remaining.some(r => r.run_id === first || r.run_id === third));
  pill(second).click();
  await until(() => panel.dataset.runId === second && !doc.getElementById('agentCancel').disabled);
  doc.getElementById('agentNew').click();
  assert.equal(doc.getElementById('agentQuestion').value, '');
  assert.equal((await get(second)).state, 'running');
  pill(second).click();
  await until(() => panel.dataset.runId === second && !doc.getElementById('agentCancel').disabled);
  doc.getElementById('agentCancel').click();
  await until(() => watches.at(-1) === false);
  assert.deepEqual(notices, [third]);
  dom.window.close(); connections.delete(dom);
});

test('Failed submissions keep search text and accepted submissions preserve a newer draft', async () => {
  const dom = await page(); const win = dom.window, doc = win.document;
  const search = doc.getElementById('searchInput');
  search.value = 'x'.repeat(12001);
  doc.getElementById('agentOpen').click();
  await until(() => doc.getElementById('agentState').textContent.includes('12000'));
  assert.equal(search.value.length, 12001);
  await api('/api/agent/settings', { preset: 'custom', command: '/bin/echo success', timeout_seconds: 45 });
  search.value = 'Original search';
  doc.getElementById('agentOpen').click();
  search.value = 'Different query';
  search.dispatchEvent(new win.Event('input', { bubbles: true }));
  await until(() => doc.getElementById('agentPanel').dataset.state === 'completed');
  assert.equal(search.value, 'Different query');
  dom.window.close(); connections.delete(dom);
});

test('Escape closes the Ask AI panel before hiding the app and preserves the draft', async () => {
  const dom = await page(); const win = dom.window; const doc = win.document;
  let hidden = 0;
  win.electronAPI = { hideWindow: () => { hidden++; } };
  doc.getElementById('agentOpen').click();
  await until(() => !doc.getElementById('agentPanel').hidden);
  const question = doc.getElementById('agentQuestion'); question.value = 'Keep this draft'; question.focus();
  question.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }));
  assert.equal(doc.getElementById('agentPanel').hidden, false);
  const escape = new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  question.dispatchEvent(escape);
  assert.equal(escape.defaultPrevented, true);
  assert.equal(doc.getElementById('agentPanel').hidden, true);
  assert.equal(question.value, 'Keep this draft');
  assert.equal(hidden, 0);
  doc.body.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(hidden, 1);
  dom.window.close(); connections.delete(dom);
});

test('Deletion preview is a filtered timeline; adjustment and cancellation do not delete', async () => {
  const connection = JSON.parse(fs.readFileSync(path.join(root, 'archive/agent-connection.json')));
  const selected = [manifest.identifiers.telegram_native, manifest.identifiers.telegram_web];
  const proposal = await api('/api/agent/tools', { tool: 'propose_deletion', arguments: { frame_ids: selected, reason: 'DOM selection fixture' } },
    { Authorization: 'Bearer ' + connection.read_token, 'X-OpenReLife-Client': 'dom-fixture' });
  const before = await api('/api/agent/tools', { tool: 'archive_status', arguments: {} }, { Authorization: 'Bearer ' + connection.read_token });
  const dom = await page(); const win = dom.window; const doc = win.document;
  doc.getElementById('agentOpen').click();
  await until(() => doc.querySelector('#agentSelections button[data-action="review"]'));
  doc.querySelector('#agentSelections button[data-action="review"]').click();
  await until(() => doc.getElementById('agentDeletePreview').hidden === false);
  assert.equal(doc.getElementById('timelineSlider').max, '1');
  const previews = [...doc.querySelectorAll('#agentDeleteThumbs img')].map(image => image.src.split('/').at(-1).replace('.webp', ''));
  assert.deepEqual(new Set(previews), new Set(selected));
  doc.getElementById('agentExclude').click();
  await until(() => doc.getElementById('timelineSlider').max === '0' && /1 selected/.test(doc.getElementById('deleteInfo').textContent));
  assert.match(doc.getElementById('deleteInfo').textContent, /1 selected/);
  doc.getElementById('agentResetSelection').click();
  await until(() => doc.getElementById('timelineSlider').max === '1');
  let confirmations = 0;
  win.confirm = () => { confirmations++; return false; };
  doc.getElementById('btnConfirmDelete').click();
  await until(() => confirmations === 1);
  const after = await api('/api/agent/tools', { tool: 'archive_status', arguments: {} }, { Authorization: 'Bearer ' + connection.read_token });
  assert.equal(after.frames, before.frames);
  doc.getElementById('agentExitPreview').click();
  await until(() => doc.getElementById('agentDeletePreview').hidden === true);
  assert.equal(doc.getElementById('timelineSlider').max, String(before.frames - 1));
  doc.getElementById('agentOpen').click();
  await until(() => doc.querySelector('#agentSelections button[data-action="review"]'));
  doc.querySelector('#agentSelections button[data-action="review"]').click();
  await until(() => doc.getElementById('agentDeletePreview').hidden === false);
  let hiddenWindows = 0;
  win.electronAPI = { hideWindow: () => { hiddenWindows++; } };
  doc.getElementById('agentOpen').click();
  await until(() => doc.getElementById('agentPanel').hidden === false);
  doc.body.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(doc.getElementById('agentPanel').hidden, true);
  assert.equal(doc.getElementById('agentDeletePreview').hidden, false);
  doc.body.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(doc.getElementById('agentDeletePreview').hidden, true);
  assert.equal(hiddenWindows, 0);
  assert.equal((await api('/api/agent/tools', { tool: 'archive_status', arguments: {} }, { Authorization: 'Bearer ' + connection.read_token })).frames, before.frames);
  doc.getElementById('agentOpen').click();
  await until(() => doc.querySelector('#agentSelections button[data-action="review"]'));
  doc.querySelector('#agentSelections button[data-action="review"]').click();
  await until(() => doc.getElementById('agentDeletePreview').hidden === false);
  win.goToTimestamp(Number(manifest.identifiers.unrelated));
  assert.equal(doc.getElementById('agentDeletePreview').hidden, true);
  assert.equal(doc.getElementById('timelineSlider').max, String(before.frames - 1));
  dom.window.close(); connections.delete(dom);
});

test('App confirmation API deletes only reviewed fixture frames and purges derived answers', async () => {
  const connection = JSON.parse(fs.readFileSync(path.join(root, 'archive/agent-connection.json')));
  const proposed = await api('/api/agent/tools', { tool: 'propose_deletion', arguments: {
    frame_ids: [manifest.identifiers.telegram_injection], reason: 'Public confirmation fixture' } },
    { Authorization: 'Bearer ' + connection.read_token, 'X-OpenReLife-Client': 'confirmation-fixture' });
  const preview = await api('/api/agent/selections/' + proposed.selection_id);
  const result = await api(`/api/agent/selections/${proposed.selection_id}/delete`, {
    digest: preview.digest, frame_ids: preview.frame_ids });
  assert.equal(result.complete, true);
  assert.deepEqual(result.deleted, [manifest.identifiers.telegram_injection]);
  const deletedThumbnail = await fetch(base + `/api/frames/${manifest.identifiers.telegram_injection}/thumbnail`, { headers: { 'X-OpenReLife-Control': control } });
  assert.equal(deletedThumbnail.status, 404);
  const purged = await api('/api/agent/runs/' + proposed.run_id);
  assert.equal(purged.state, 'purged');
  assert.equal(purged.answer, '');
  const remaining = await api('/api/agent/tools', { tool: 'read_frames', arguments: { frame_ids: [manifest.identifiers.telegram_docs, manifest.identifiers.telegram_injection] } },
    { Authorization: 'Bearer ' + connection.read_token, 'X-OpenReLife-Client': 'post-confirmation' });
  assert.deepEqual(remaining.missing, [manifest.identifiers.telegram_injection]);
  assert.equal(remaining.frames[0].frame_id, manifest.identifiers.telegram_docs);
});

test('Quitting interrupts running and queued commands without leaving processes or replaying them', async () => {
  const script = 'import os,signal,time;signal.signal(signal.SIGTERM,signal.SIG_IGN);print(os.getpid(),flush=True);time.sleep(15)';
  await api('/api/agent/settings', { preset: 'custom', command: `${JSON.stringify(python)} -c ${JSON.stringify(script)}`, timeout_seconds: 30 });
  const runs = [];
  for (let i = 0; i < 3; i++) runs.push(await api('/api/agent/runs', { query: 'Quit fixture ' + i }));
  assert.equal(runs[2].state, 'queued');
  const pids = [];
  for (const { run_id } of runs.slice(0, 2)) {
    await until(async () => {
      const current = await api('/api/agent/runs/' + run_id);
      if (!/^\d+$/.test(current.answer.trim())) return false;
      pids.push(Number(current.answer));
      return true;
    });
  }
  await stopBackend();
  try {
    assert.equal(new Set(pids).size, 2);
    for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  } finally {
    await startBackend();
  }
  for (const { run_id } of runs) {
    const restored = await api('/api/agent/runs/' + run_id);
    assert.equal(restored.state, 'interrupted');
    assert.equal(restored.restored, true);
    assert.equal(restored.events.at(-1).state, 'interrupted');
  }
  assert.equal((await api('/api/agent/runs/' + runs[2].run_id)).events.some(e => e.type === 'process_started'), false);
});

test('A real runner proposal restores its request after backend restart and can be discarded without deletion', async () => {
  let dom = await page(); let win = dom.window; let doc = win.document;
  const answer = '**Restored response** with the meeting evidence.';
  const program = `import json,os,urllib.request; connection=json.load(open(os.environ['OPENRELIFE_CONNECTION'])); request=urllib.request.Request(connection['url']+'/api/agent/tools',data=json.dumps({'tool':'propose_deletion','arguments':{'frame_ids':[${JSON.stringify(manifest.identifiers.meeting_first)}],'reason':'Meeting history fixture'}}).encode(),headers={'Content-Type':'application/json','Authorization':'Bearer '+os.environ['OPENRELIFE_RUN_TOKEN']}); json.load(urllib.request.urlopen(request)); print(json.dumps({'answer':${JSON.stringify(answer)}}))`;
  await api('/api/agent/settings', { preset: 'custom', command: `${JSON.stringify(python)} -c ${JSON.stringify(program)}`, timeout_seconds: 60 });
  doc.getElementById('agentOpen').click();
  await until(() => doc.getElementById('agentCommand').value.length > 0);
  const query = 'Select the meeting screenshot for review';
  doc.getElementById('agentQuestion').value = query; doc.getElementById('agentStart').click();
  await until(() => doc.getElementById('agentPanel').dataset.state === 'completed');
  const proposal = (await api('/api/agent/selections')).selections.find(item => item.origin_query === query);
  assert.ok(proposal && proposal.context_available);
  const imagePath = path.join(root, 'archive/screenshots', manifest.identifiers.meeting_first + '.webp');
  const before = fs.readFileSync(imagePath);
  dom.window.close(); connections.delete(dom);
  await stopBackend(); await startBackend();
  dom = await page(); win = dom.window; doc = win.document;
  let started = 0;
  const originalFetch = win.fetch;
  win.fetch = (url, options = {}) => {
    if (url === '/api/agent/runs' && options.method === 'POST') started++;
    return originalFetch(url, options);
  };
  doc.getElementById('agentOpen').click();
  await until(() => doc.getElementById('agentPanel').dataset.state === 'completed');
  assert.equal(doc.getElementById('agentState').textContent, '');
  assert.equal(doc.querySelector('#agentCurrent .agent-prompt').textContent, query);
  assert.equal(doc.getElementById('agentDetails').open, false);
  assert.match(doc.getElementById('agentTotals').textContent, /Quick search .*1 tool call/);
  assert.equal(doc.getElementById('agentDetails').querySelector('summary').textContent.trim(), 'More details');
  assert.equal(doc.getElementById('agentQuestion').value, query);
  assert.equal(doc.querySelector('#agentAnswer strong').textContent, 'Restored response');
  assert.equal(doc.getElementById('agentQuestion').disabled, false);
  await wait(1100);
  assert.equal(started, 0, 'Restoring history must not execute the prompt again');
  const card = doc.querySelector(`[data-selection-id="${proposal.selection_id}"]`);
  assert.match(card.textContent, /Request: Select the meeting screenshot/);
  [...card.querySelectorAll('button')].find(button => button.textContent === 'Discard proposal').click();
  await until(() => !doc.querySelector(`[data-selection-id="${proposal.selection_id}"]`));
  assert.deepEqual(fs.readFileSync(imagePath), before);
  const connection = JSON.parse(fs.readFileSync(path.join(root, 'archive/agent-connection.json')));
  const frames = await api('/api/agent/tools', { tool: 'find_frames', arguments: { frame_ids: [manifest.identifiers.meeting_first] } }, { Authorization: 'Bearer ' + connection.read_token });
  assert.equal(frames.total, 1);
  dom.window.close(); connections.delete(dom);
});

test('A delayed Deep acknowledgement cannot change a new draft or notify twice', async () => {
  const notices = [];
  const dom = await page({ electronAPI: {
    hideWindow() {}, onResetUI() {}, onOpenSettings() {},
    notifyAgentFinished: id => notices.push(id)
  } });
  const win = dom.window;
  const el = id => win.document.getElementById(id);
  const program = "import sys,time; quick='Quick search.' in sys.stdin.read(); print('Initial' if quick else 'Reviewed', flush=True); time.sleep(1.5 if quick else 0)";
  await api('/api/agent/settings', { preset:'custom', timeout_seconds:20,
    command: JSON.stringify(python) + ' -c ' + JSON.stringify(program) });
  el('searchInput').value = 'Check the meeting details';
  el('agentOpen').click();
  const panel = el('agentPanel'), lens = el('agentDeep');
  await until(() => !!panel.dataset.runId);
  const id = panel.dataset.runId;
  const route = '/api/agent/runs/' + id;
  await until(async () => (await api(route)).answer.trim() === 'Initial');
  let release, requests = 0;
  const waitForDraft = new Promise(resolve => { release = resolve; });
  const send = win.fetch;
  win.fetch = async (url, opts) => {
    if (url !== route + '/deepen') return send(url, opts);
    requests++;
    const response = await send(url, opts);
    await waitForDraft;
    return response;
  };
  lens.click();
  lens.click();
  assert.equal(requests, 1);
  assert.equal(lens.disabled, true);
  el('agentNew').click();
  el('agentQuestion').value = 'Another question';
  release();
  await until(() => notices.includes(id));
  const result = await api(route);
  assert.equal(result.state, 'completed');
  assert.equal(result.answer.trim(), 'Reviewed');
  assert.deepEqual(notices, [id]);
  assert.equal(panel.dataset.state, 'draft');
  assert.equal(el('agentQuestion').value, 'Another question');
  assert.equal(lens.getAttribute('aria-pressed'), 'false');
  assert.equal(lens.disabled, false);
  win.close(); connections.delete(dom);
});

test('Windows offers editable agents, a file picker and client-specific MCP commands', async () => {
  const dom = await page({ loadPreferences: false });
  const win = dom.window;
  const field = id => win.document.getElementById(id);
  const originalFetch = win.fetch;
  let agent = { ...await api('/api/agent/settings'), preset: 'codex', command: 'codex' };
  agent.presets.hermes = 'hermes';
  agent.available = { codex: true, claude: true, hermes: false };
  agent.mcp_command = ['C:\\Tools & Apps\\python.exe', '-I', 'C:\\my app\\mcp_server.py'];
  agent.mcp_cmd_command = '"C:\\Tools & Apps\\python.exe" "-I" "C:\\my app\\mcp_server.py"';
  agent.mcp_shell_command = 'Start-Process -NoNewWindow -Wait -FilePath ...';
  win.electronAPI = { ...win.electronAPI, chooseAgentExecutable: async () => 'C:\\Program Files\\Hermes\\hermes.exe' };
  win.fetch = async (url, options = {}) => {
    if (String(url) === '/api/agent/resolve') {
      const draft = JSON.parse(options.body);
      return { ok:true, json:async () => ({ ...draft, command:'"C:\\Tools Here\\demo.exe" {mcp_config}' }) };
    }
    if (String(url) !== '/api/agent/settings') return originalFetch(url, options);
    if (options.method === 'POST') agent = { ...agent, ...JSON.parse(options.body) };
    return { ok: true, json: async () => ({ ...agent, runner_reason: null }) };
  };
  win.dispatchEvent(new win.CustomEvent('agent-availability', { detail: 'Agent missing' }));
  await win.openSettings('ai', 'agent');
  const select = (name, id = 'agentPreset') => {
    field(id).value = name;
    field(id).dispatchEvent(new win.Event('change', { bubbles: true }));
  };
  assert.deepEqual([...field('agentPreset').options].map(option => option.value), ['codex', 'claude', 'hermes', 'custom']);
  select('hermes');
  assert.match(field('settingsAgentAvailability').textContent, /not found.*hermes.exe/);
  assert.equal(field('agentBrowse').hidden, false);
  field('agentBrowse').click();
  await until(() => field('agentCommand').value === '"C:\\Program Files\\Hermes\\hermes.exe"');
  assert.equal(field('hermesProviderField').hidden, false);
  assert.equal(field('hermesModelField').hidden, false);
  assert.equal(field('windowsCommandTrust').hidden, false);
  select('custom', 'hermesProvider');
  select('demo-large', 'hermesModel');
  select('custom');
  assert.equal(field('hermesProviderField').hidden, true);
  select('hermes');
  assert.equal(field('hermesModel').value, 'demo-large');
  field('settingsSave').click();
  await until(() => !field('agentStart').disabled);
  assert.equal(field('agentRunnerUnavailable'), null);
  assert.equal(agent.hermes_provider, 'custom');
  assert.equal(agent.hermes_model, 'demo-large');
  select('different', 'hermesModel');
  assert.equal(field('settingsSave').disabled, false);
  for (const preset of ['codex', 'claude', 'custom']) {
    select(preset);
    if (preset === 'custom') {
      field('agentCommand').value = 'demo.exe {mcp_config}';
      field('agentResolve').click();
      await until(() => field('agentCommand').value === '"C:\\Tools Here\\demo.exe" {mcp_config}');
      field('agentCommand').dispatchEvent(new win.Event('input', { bubbles:true }));
    }
    field('settingsSave').click();
    await until(() => agent.preset === preset && !field('settingsFields').disabled);
    assert.equal(field('agentStart').disabled, false);
  }
  assert.deepEqual(JSON.parse(field('agentMcpCommand').textContent).mcpServers.openrelife,
                   { command: agent.mcp_command[0], args: agent.mcp_command.slice(1) });
  select('cmd', 'agentMcpFormat');
  assert.equal(field('agentMcpCommand').textContent, agent.mcp_cmd_command);
  select('shell', 'agentMcpFormat');
  assert.equal(field('agentMcpCommand').textContent, agent.mcp_shell_command);
  win.close();
});

test('First use retains a missing-command draft and reviews the saved command before sending', async () => {
  const configure = command => api('/api/agent/settings', { preset:'custom', command, timeout_seconds:30 });
  await configure('/does-not-exist/fixture');
  const dom = await page({ firstUse:true, loadPreferences:false });
  const win = dom.window, el = id => win.document.getElementById(id);
  const input = el('searchInput'), intro = el('agentIntro'), accept = el('agentIntroAccept');
  const query = 'Keep this first draft';
  const submitted = [], request = win.fetch;
  win.fetch = (url, options) => {
    if (url === '/api/agent/runs' && options?.method === 'POST') submitted.push(JSON.parse(options.body));
    return request(url, options);
  };
  input.value = query;
  input.dispatchEvent(new win.KeyboardEvent('keydown', { key:'Enter', metaKey:true, bubbles:true }));
  await until(() => intro.open);
  assert.equal(accept.hidden, true);
  assert.match(el('agentIntroStatus').textContent, /not found/);
  assert.equal(input.value, query);
  win.document.dispatchEvent(new win.KeyboardEvent('keydown', { key:',', metaKey:true, bubbles:true }));
  assert.equal(intro.open, false);
  await until(() => el('agentCommand').value === '/does-not-exist/fixture');
  el('agentCommand').value = '/bin/echo approved-fixture';
  el('agentCommand').dispatchEvent(new win.Event('input', { bubbles:true }));
  el('settingsSave').click();
  await until(() => el('settingsStatus').textContent === 'All changes saved');
  el('settingsClose').click();
  await until(() => intro.open && !accept.hidden);
  el('agentIntroClose').click();
  assert.equal((await api('/api/agent/setup')).reviewed, false);
  assert.equal(input.value, query);
  assert.equal(submitted.length, 0);
  // A stale unavailable-at-launch state must clear once the executable is present.
  win.dispatchEvent(new win.CustomEvent('agent-availability', { detail:'Previously missing' }));
  assert.equal(el('agentStart').disabled, true);
  el('agentOpen').click();
  await until(() => intro.open);
  accept.click();
  await until(() => input.value === '');
  const approved = await api('/api/agent/setup');
  assert.equal(approved.reviewed, true);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].query, query);
  assert.equal(submitted[0].setup_key, approved.key);
  await until(() => el('agentPanel').dataset.state === 'completed');
  assert.match(el('agentTotals').textContent, /Custom command/);
  const reply = el('agentReply');
  win.dispatchEvent(new win.Event('agent-command-saved'));
  reply.value = 'First version';
  reply.dispatchEvent(new win.Event('input'));
  el('agentReplyForm').requestSubmit();
  reply.value = 'Newer draft';
  reply.dispatchEvent(new win.Event('input'));
  await until(() => !el('agentStart').disabled);
  await wait(100);
  assert.equal(submitted.length, 1);
  assert.equal(reply.value, 'Newer draft');
  dom.window.close(); connections.delete(dom);
});

test('Windows shortcut settings warn, retry, discard, change and disable explicitly', async () => {
  let saved = { key: 'Ctrl+Shift+Space', unavailable: true };
  const attempts = [];
  const dom = await page({ loadPreferences: false, electronAPI: {
    onOpenSettings() {}, onResetUI() {},
    getViewerShortcut: async () => saved,
    setViewerShortcut: async key => {
      attempts.push(key);
      if (key === 'Ctrl+Alt+Space') return { error: 'Shortcut already in use' };
      saved = { key, unavailable: false };
      return saved;
    }
  } });
  const w = dom.window, el = id => w.document.getElementById(id);
  const change = (id, value) => {
    el(id).value = value;
    el(id).dispatchEvent(new w.Event('change', { bubbles: true }));
  };
  await w.openSettings('general');
  assert.equal(el('viewerShortcutEditor').hidden, false);
  assert.equal(el('viewerConflict').hidden, false);
  assert.equal(el('viewerShortcutHint').hidden, true);
  assert.deepEqual(attempts, []);
  el('viewerRetry').click();
  await until(() => el('viewerConflict').hidden);
  assert.equal(el('viewerShortcutHint').hidden, false);
  assert.deepEqual(attempts, ['Ctrl+Shift+Space']);
  change('viewerModifiers', 'Ctrl+Alt');
  await w.openrelifeSettings.save();
  assert.match(el('settingsError').textContent, /already in use/);
  assert.equal(saved.key, 'Ctrl+Shift+Space');
  el('settingsDiscard').click();
  assert.equal(el('viewerModifiers').value, 'Ctrl+Shift');
  change('viewerModifiers', 'Ctrl+Alt');
  change('viewerKey', 'O');
  await w.openrelifeSettings.save();
  assert.equal(saved.key, 'Ctrl+Alt+O');
  change('viewerModifiers', 'Off');
  assert.equal(el('viewerKey').disabled, true);
  await w.openrelifeSettings.save();
  assert.equal(saved.key, 'Off');
  w.closeSettings();
  await w.openSettings('general');
  assert.equal(el('viewerModifiers').value, 'Off');
  assert.equal(el('settingsSave').disabled, true);
  w.closeSettings();
  w.close();
  connections.delete(dom);
});
