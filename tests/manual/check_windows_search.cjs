// Run from a noninteractive Windows worker with Node 24, an unpacked build and
// its synced Python environment. No desktop session, model downloads or capture.
// node tests/manual/check_windows_search.cjs <OpenReLife.exe> <venv\Scripts\python.exe> [hermes.exe]
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

assert.equal(process.platform, 'win32');
assert.ok([4, 5].includes(process.argv.length), 'Supply OpenReLife.exe, its Python and optionally hermes.exe');
const cli = process.argv[4] && fs.realpathSync(process.argv[4]);
const hermes = cli && require('./windows_hermes.cjs');
const [exe, python] = process.argv.slice(2).map(p => fs.realpathSync(p));
const session = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
  '[System.Diagnostics.Process]::GetCurrentProcess().SessionId'], { encoding: 'utf8' });
assert.equal(session.trim(), '0', 'Run on an isolated worker, outside the interactive desktop');
const env = { ...process.env, HF_HUB_OFFLINE: '1', UV_OFFLINE: '1', PYTHONPATH: '', PYTHONDONTWRITEBYTECODE: '1' };
const expected = [1700001200000000, 1700000600000000, 1700000000000000];

function seed(storage) {
  execFileSync(python, ['-c', String.raw`
import json, socket, sys
from pathlib import Path
import numpy as np
from PIL import Image, ImageDraw
from openrelife import database
store = Path(sys.argv[2])
with socket.socket() as sock:
    sock.bind(('127.0.0.1', 0))
    (store / 'settings.json').write_text(json.dumps({'server_port': sock.getsockname()[1]}))
database.create_db()
(store / 'screenshots').mkdir(exist_ok=True)
for i, title in enumerate(['Torino', 'Progetto Aurora', 'Progetto Aurora', 'Progetto Aurora']):
    stamp = 1699999400000000 + i * 600000000
    image = Image.new('RGB', (480, 270), '#81452e' if i else '#114047')
    ImageDraw.Draw(image).text((40, 100), title, fill='white')
    image.save(store / 'screenshots' / f'{stamp}.webp')
    assert database.insert_entry(title, stamp, np.zeros(384, dtype=np.float32), 'Notes', title)
`, '--storage-path', storage, '--no-capture'], { env, cwd: path.join(path.dirname(exe), 'resources') });
}

async function until(read, label, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await delay(150);
  }
  throw new Error('Timed out waiting for ' + label);
}

async function exercise(storage, pass, model) {
  const child = spawn(exe, ['--storage-path=' + storage, '--backend-python=' + python,
    '--no-capture', '--show', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0'],
    { env, cwd: path.dirname(exe), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  let port, socket, sequence = 0, output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', chunk => {
      if (port) return;
      output = (output + chunk).slice(-4096);
      port = output.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/)?.[1];
    });
  }
  try {
    const target = await until(async () => {
      assert.equal(child.exitCode, null, 'Application exited during startup');
      if (!port) return;
      const response = await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(5000) });
      return (await response.json()).find(t => t.type === 'page' && t.url.startsWith('http://127.0.0.1:'));
    }, 'packaged viewer', 120000);
    assert.ok(target.webSocketDebuggerUrl.startsWith('ws://127.0.0.1:' + port + '/'));
    socket = new WebSocket(target.webSocketDebuggerUrl);
    await once(socket, 'open', { signal: AbortSignal.timeout(10000) });

    async function send(method, params = {}) {
      const id = ++sequence;
      const signal = AbortSignal.timeout(30000);
      const reply = await new Promise((resolve, reject) => {
        function receive(event) {
          const message = JSON.parse(event.data);
          if (message.id !== id) return;
          socket.removeEventListener('message', receive);
          resolve(message);
        }
        signal.addEventListener('abort', () => reject(new Error('Timeout in ' + method)), { once: true });
        socket.addEventListener('message', receive, { signal });
        socket.send(JSON.stringify({ id, method, params }));
      });
      assert.ok(!reply.error && !reply.result.exceptionDetails, method + ' failed');
      return reply.result;
    }
    const evaluate = async expression => (await send('Runtime.evaluate', { expression, returnByValue: true })).result.value;
    const wait = expression => until(() => evaluate(expression), expression);
    async function click(selector) {
      const point = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        el.scrollIntoView({ block: 'center' });
        const rect = el.getBoundingClientRect();
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      })()`);
      for (const type of ['mousePressed', 'mouseReleased']) {
        await send('Input.dispatchMouseEvent', { ...point, type, button: 'left', clickCount: 1 });
      }
    }
    await send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await send('Emulation.setDeviceMetricsOverride', { width: 1480, height: 890, deviceScaleFactor: 1, mobile: false });
    await wait("document.readyState === 'complete' && document.querySelector('#screenshot')?.naturalWidth > 0");
    await wait("document.querySelector('#screenshot').src.endsWith('1700001200000000.webp')");
    if (model) {
      const checkQuit = await hermes.ask({ cli, click, wait, send, evaluate, until, storage, evidence: model.evidence });
      await evaluate('setTimeout(() => window.electronAPI.quitApp(), 100); true');
      await until(() => child.exitCode !== null, 'normal shutdown');
      assert.equal(child.exitCode, 0);
      checkQuit();
      return;
    }
    await click('.action-cluster button');
    await wait("document.querySelector('#textDialog.show')?.innerText.includes('Progetto Aurora')");
    await click('#textDialogClose');
    await wait("!document.querySelector('#textDialog.show')");
    await click('#searchInput');
    await wait("document.activeElement.id === 'searchInput'");
    for (const text of pass === 1 ? 'Aurora' : 'aurora') {
      await send('Input.insertText', { text });
      await delay(100);
    }
    const results = await wait(`document.querySelector('#searchRetry') ? 'Search failed' :
      document.querySelectorAll('#searchResults.show .result-card img.loaded').length === 3 &&
      [...document.querySelectorAll('.result-card')].map(card => Number(card.dataset.ts))`);
    assert.deepEqual(results, expected);
    await click('#resultsGrid .result-card:nth-child(2)');
    await wait(`document.querySelector('#screenshot').src.endsWith('${expected[1]}.webp') &&
      document.querySelector('#screenshot').naturalWidth > 0 && !document.querySelector('#searchInput').value`);
    await evaluate('setTimeout(() => window.electronAPI.quitApp(), 100); true');
    await until(() => child.exitCode !== null, 'normal shutdown');
    assert.equal(child.exitCode, 0);
    console.log('PASS Windows launch', pass, 'Aurora frames', results);
  } finally {
    socket?.close();
    if (child.exitCode === null) child.kill();
    await exited;
  }
}

async function run() {
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'orl-search-'));
  const model = cli && await hermes.model(env);
  try {
    seed(storage);
    if (model) {
      await exercise(storage, 1, model);
      return;
    }
    await exercise(storage, 1);
    await exercise(storage, 2);
  } finally {
    model?.close();
    fs.rmSync(storage, { recursive: true, force: true, maxRetries: 5 });
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
