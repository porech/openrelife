// Optional acceptance extension for check_windows_search.cjs. Run from an isolated
// Windows worker with a trusted, installed Hermes CLI. No provider account needed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');

async function model(env) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orl-qa-hermes-'));
  env.HERMES_HOME = home;
  const evidence = new Set();
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString());
    const tool = input.tools.find(t => t.function?.name.endsWith('__find_frames'));
    assert.ok(tool, 'Hermes did not register the OpenReLife tools');
    const result = input.messages.find(m => m.role === 'tool');
    const message = { role: 'assistant', content: null };
    if (result) {
      // Only cite a frame actually returned by MCP. All three are seeded with Aurora.
      const id = JSON.stringify(result).match(/170000(?:0000|0600|1200)000000/)?.[0];
      assert.ok(id, 'The MCP result did not contain a matching screenshot');
      evidence.add(id);
      message.content = '[Aurora](openrelife://frame/' + id + ')';
    } else {
      message.tool_calls = [{ id: 'call_1', index: 0, type: 'function',
        function: { name: tool.function.name, arguments: JSON.stringify({ text_contains: 'Aurora', limit: 1 }) } }];
    }
    const reply = JSON.stringify({ id: 'chatcmpl-demo', model: input.model,
      created: Math.floor(Date.now() / 1000), object: input.stream ? 'chat.completion.chunk' : 'chat.completion',
      choices: [{ index: 0, [input.stream ? 'delta' : 'message']: message, finish_reason: result ? 'stop' : 'tool_calls' }],
      usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 } });
    res.setHeader('Content-Type', input.stream ? 'text/event-stream' : 'application/json');
    res.end(input.stream ? 'data: ' + reply + '\n\ndata: [DONE]\n\n' : reply);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  fs.writeFileSync(path.join(home, 'config.yaml'), JSON.stringify({ model: { provider: 'custom',
    default: 'test', api_key: 'synthetic', base_url: 'http://127.0.0.1:' + server.address().port + '/v1' } }));
  return {
    evidence,
    close() {
      server.close();
      server.closeAllConnections();
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
    }
  };
}

async function ask({ cli, click, wait, send, evaluate, until, storage, evidence }) {
  assert.equal(await evaluate("document.getElementById('agentStart').disabled"), true);
  await evaluate("window.openSettings('ai', 'agent'); true");
  await wait("!document.getElementById('settingsFields').disabled && !!document.querySelector('#agentPreset option[value=hermes]')");
  await evaluate(`(() => {
    const set = (id, value, event) => {
      const field = document.getElementById(id);
      field.value = value;
      field.dispatchEvent(new Event(event, { bubbles: true }));
    };
    set('agentPreset', 'hermes', 'change');
    set('agentCommand', ${JSON.stringify(cli)}, 'input');
    set('agentTimeout', '420', 'input');
    return true;
  })()`);
  await click('#settingsSave');
  await wait("!document.getElementById('agentStart').disabled");
  await click('#settingsClose');
  await click('#agentOpen');
  await wait("document.getElementById('agentIntro').open && !document.getElementById('agentIntroTrust').hidden");
  await click('#agentIntroAccept');
  await wait("document.activeElement.id === 'agentQuestion'");
  await send('Input.insertText', { text: 'Find Aurora' });
  await click('#agentStart');
  await wait("!document.getElementById('agentCancel').hidden");
  console.log('Hermes request started');
  const stamp = await until(async () => {
    const state = await evaluate("document.getElementById('agentState').textContent");
    if (['failed', 'timed_out', 'cancelled'].includes(state)) {
      throw new Error(state + ' ' + await evaluate("document.getElementById('agentAnswer').textContent.slice(-180)"));
    }
    return evaluate("document.getElementById('agentCancel').hidden && document.querySelector('#agentAnswer a')?.dataset.frameId");
  }, 'a verified frame citation', 450000);
  assert.ok(evidence.has(stamp), 'Citation did not match the observed MCP result');
  const traces = path.join(storage, 'agent', 'traces');
  const events = fs.readdirSync(traces).filter(f => f.endsWith('.jsonl'))
    .flatMap(file => fs.readFileSync(path.join(traces, file), 'utf8').trim().split('\n').map(JSON.parse));
  assert.ok(events.some(e => e.type === 'process_started' && e.isolation === 'LowIntegrity'));
  assert.ok(events.some(e => e.type === 'tool_result' && e.tool === 'find_frames' && e.frame_ids.includes(stamp)));
  assert.ok(events.some(e => e.type === 'run_finished' && e.exit_code === 0 && e.state === 'completed'));
  await click('#agentAnswer a');
  await wait("document.getElementById('screenshot').src.endsWith('" + stamp + ".webp') && document.getElementById('screenshot').naturalWidth > 0");
  console.log('PASS Windows Ask AI, Hermes, MCP and citation navigation', stamp);

  async function submit() {
    await wait("document.activeElement.id === 'agentQuestion'");
    await send('Input.insertText', { text: 'Find Aurora again' });
    await click('#agentStart');
    await wait("document.getElementById('agentPanel').dataset.state === 'running'");
    return evaluate("document.getElementById('agentPanel').dataset.runId");
  }
  function checkEnd(id, state) {
    const log = fs.readFileSync(path.join(traces, id + '.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.ok(log.some(e => e.type === 'process_started'));
    assert.ok(log.some(e => e.type === 'run_finished' && e.state === state), state);
    const dir = path.join(os.tmpdir(), 'openrelife-agent-workspaces');
    assert.ok(!fs.readdirSync(dir).some(name => name.startsWith(id + '-')), 'Workspace left behind');
    console.log('PASS Windows Hermes cleanup', state);
  }
  await click('#agentOpen');
  const cancel = await submit();
  await click('#agentCancel');
  await wait("document.getElementById('agentPanel').dataset.state === 'cancelled'");
  checkEnd(cancel, 'cancelled');
  await evaluate("document.getElementById('agentNew').click(); true");
  const quit = await submit();
  return () => checkEnd(quit, 'interrupted');
}

module.exports = { model, ask };
