// Launch the real backend in a disposable archive, without a desktop or capture.
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { runtimePaths, backendOptions } = require('../runtime');

// A foreign listener must survive startup failure without receiving the app token.
async function checkOccupiedPort(executable, args, options, storage) {
  const log = path.join(storage, 'logs/backend.log');
  const offset = fs.existsSync(log) ? fs.statSync(log).size : 0;
  let connections = 0;
  const listener = net.createServer(socket => {
    connections++;
    socket.destroy();
  });
  // Use a fresh endpoint. Prior fetch keep-alives and retries must never
  // reach the probe or mask which executable made a connection.
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  try {
    const port = listener.address().port;
    fs.writeFileSync(path.join(storage, 'settings.json'), JSON.stringify({server_port: port}));
    const child = spawn(executable, args, options);
    const [code, signal] = await once(child, 'close');
    assert.equal(signal, null);
    assert.equal(code, 1);
    assert.equal(connections, 0, 'the packaged app contacted the foreign listener');
    assert.equal(listener.listening, true);
    assert.equal(fs.existsSync(path.join(storage, 'smoke-ok')), false);
    assert.ok(fs.readFileSync(log).subarray(offset).toString().includes('Cannot bind OpenReLife port ' + port));
    console.log('PASS: port conflict rejected without contacting the other listener');
    return port;
  } finally {
    await new Promise(resolve => listener.close(resolve));
  }
}

async function run() {
  const packaged = process.argv[2];
  const project = path.resolve(packaged || path.join(__dirname, '../..'));
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'orl test è-'));
  const venv = packaged ? path.join(storage, 'venv') : path.join(project, '.venv');
  const paths = runtimePaths(project, venv);
  const options = backendOptions(venv);
  options.env.HF_HUB_OFFLINE = '1';
  const token = randomBytes(32).toString('base64url');
  let child;
  try {
    if (packaged) {
      for (const file of ['app.asar', 'uv.lock', 'pyproject.toml', 'openrelife/app.py']) {
        assert.ok(fs.existsSync(path.join(project, file)), file);
      }
      const sync = { cwd: project, env: { ...process.env, UV_PROJECT_ENVIRONMENT: venv }, stdio: 'inherit' };
      execFileSync(paths.uv, paths.syncArgs, sync);
      execFileSync(paths.uv, [...paths.syncArgs, '--offline'], sync);
    }
    if (process.platform === 'win32') {
      execFileSync(paths.python, ['-c', 'import win32api, win32gui, win32process, psutil; from doctr.models import ocr_predictor'],
        { cwd: project, env: options.env, stdio: 'inherit' });
    }
    const server = net.createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = server.address().port;
    fs.writeFileSync(path.join(storage, 'settings.json'), JSON.stringify({server_port: port}));
    await new Promise(resolve => server.close(resolve));
    child = spawn(paths.python, ['-m', 'openrelife.app', '--storage-path', storage, '--no-capture'],
      { cwd: project, ...options });
    const pipe = child.stdio[Number(options.env.OPENRELIFE_CONTROL_FD)];
    pipe.on('error', error => console.error(error.message));
    pipe.end(token);
    let output = '';
    child.stdout.on('data', data => { output += data.toString(); });
    child.stderr.pipe(process.stderr);
    const deadline = Date.now() + 240000;
    while (!/^OPENRELIFE_READY\r?$/m.test(output)) {
      if (child.exitCode !== null || Date.now() > deadline) throw new Error('Backend failed: ' + output.slice(-1500));
      await delay(100);
    }
    const base = 'http://127.0.0.1:' + port;
    const get = (route, headers = {}) => fetch(base + route, { headers, signal: AbortSignal.timeout(10000) });
    const denied = await get('/api/recording-status');
    assert.equal(denied.status, 403);
    await denied.arrayBuffer();
    const headers = { 'X-OpenReLife-Control': token };
    const status = await get('/api/recording-status', headers);
    assert.equal(status.status, 200);
    assert.equal((await status.json()).viewer_open, false);
    const viewer = await get('/', headers);
    assert.equal(viewer.status, 200);
    const html = await viewer.text();
    assert.match(html, /id="emptyArchive"[^>]*>No screenshots yet/);
    assert.doesNotMatch(html, /id="screenshot"[^>]*src=|max="-1"|Invalid Date/);
    if (process.platform !== 'darwin') {
      assert.match(html, /Ctrl\+Shift\+Space/);
      assert.doesNotMatch(html, /⌘|your Mac|this Mac|data-settings-section="permissions"/);
    }
    if (process.platform === 'win32') {
      const settings = await (await get('/api/agent/settings', headers)).json();
      assert.deepEqual(Object.keys(settings.presets).sort(), ['claude', 'codex', 'custom', 'hermes']);
      assert.equal(html.includes('id="agentStart" disabled'), Boolean(settings.runner_reason));
      // Never execute the build account's installed CLI in a smoke test.
      const refused = await fetch(base + '/api/agent/runs', {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: 'Synthetic Windows runner smoke test', setup_key: 'unreviewed' }),
        signal: AbortSignal.timeout(10000),
      });
      assert.equal(refused.status, settings.runner_reason ? 403 : 400);
      console.log('PASS: Windows offers all agents and rejects an unreviewed command');
    }
    assert.doesNotMatch(html, /<(?:script|link)\b[^>]*(?:src|href)=["']https?:/i);
    for (const asset of ['bootstrap.min.css', 'bootstrap-icons.min.css', 'fonts/bootstrap-icons.woff2']) {
      const response = await get('/assets/vendor/' + asset, headers);
      assert.equal(response.status, 200, asset);
      assert.ok((await response.arrayBuffer()).byteLength > 0, asset);
    }
    assert.ok(fs.existsSync(path.join(storage, 'recall.db')));
    assert.deepEqual(fs.readdirSync(path.join(storage, 'screenshots')), []);
    console.log('PASS: isolated backend, authenticated API, viewer, empty archive');
    execFileSync(paths.python, [path.join(__dirname, 'check-mcp.py'), storage],
      { cwd: project, env: options.env, stdio: 'inherit', timeout: 90000 });
    // A real authenticated search must work even when OCR has no model vectors.
    // Seed after the empty archive checks and restore it for packaged startup.
    const fixture = (sql) => execFileSync(paths.python, ['-c',
      'import sqlite3, sys; db = sqlite3.connect(sys.argv[1]); db.execute(sys.argv[2]); db.commit(); db.close()',
      path.join(storage, 'recall.db'), sql], { cwd: project, env: options.env });
    fixture("INSERT INTO entries(timestamp, app, title, text, embedding) VALUES(123456789, 'Notes', 'Demo', 'Progetto Aurora', zeroblob(1536))");
    const search = await get('/api/search?q=aurora', headers);
    assert.equal(search.status, 200);
    const matches = await search.json();
    assert.equal(matches.total, 1);
    assert.equal(matches.results[0].timestamp, 123456789);
    const alive = await get('/api/recording-status', headers);
    assert.equal(alive.status, 200);
    await alive.arrayBuffer();
    execFileSync(paths.python, [path.join(__dirname, 'check-mcp.py'), storage, '--search-fixture'],
      { cwd: project, env: options.env, stdio: 'inherit', timeout: 90000 });
    fixture('DELETE FROM entries WHERE timestamp = 123456789');
    console.log('PASS: offline keyword search returned the expected frame and backend stayed alive');
    if (packaged && process.argv[3]) {
      const closed = once(child, 'close');
      child.kill();
      await closed;
      const executable = path.resolve(process.argv[3]);
      const args = ['--smoke-test', '--no-capture', '--storage-path=' + storage];
      const launch = { env: { ...process.env, UV_OFFLINE: '1' }, timeout: 300000, windowsHide: true, stdio: 'inherit' };
      const restartPort = await checkOccupiedPort(executable, args, launch, storage);
      execFileSync(executable, args, launch);
      // Confirm native shutdown actually released the listener before cleanup.
      server.listen(restartPort, '127.0.0.1');
      await once(server, 'listening');
      await new Promise(resolve => server.close(resolve));
      assert.equal(fs.readFileSync(path.join(storage, 'smoke-ok'), 'utf8'), 'ready');
      assert.deepEqual(fs.readdirSync(path.join(storage, 'screenshots')), []);
      console.log('PASS: packaged offline Electron startup, timeline, search and preload');
    }
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      child.kill();
      await closed;
    }
    fs.rmSync(storage, { recursive: true, force: true, maxRetries: 5 });
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
