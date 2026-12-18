/* Isolated language and navigation contracts. Product acceptance also runs the
 * configured-command path with a separate --storage-path and --no-capture. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const ids = Array.from({ length: 14 }, (_, i) => String(1797238805000000 + 1000000 * i));
const allowed = new Set(ids);
const visual = {
  version: 1,
  html: '<section class="pair"><article><h1>Review</h1><p>Observed moments</p>' +
    '<button id="a">First</button><button id="b">Second</button>' +
    '<button id="ref">Source</button><button data-frame="' + ids[4] + '">Another</button></article>' +
    '<div><figure id="intro"><img data-frame="' + ids[0] + '" alt="Start"><figcaption>Join screen</figcaption></figure>' +
    '<figure id="call"><img data-frame="' + ids[1] + '"><figcaption>In the call</figcaption></figure>' +
    '<input type="range" id="when" aria-label="Moment"></div></section>',
  css: '.pair { display:grid; grid-template-columns: repeat(2, 1fr); color:#f0e2d4; gap:16px; }',
  js: "onClick('a', () => show('intro')); onClick('b', () => show('call'));\n" +
    "onSlide('when', ['intro','call']); onClick('ref', () => cite('" + ids[13] + "'));"
};
function setup(t) {
  const dom = new JSDOM('<div id="agentVisual"></div><div id="agentAnswer">Text</div><div id="agentView" class="agent-visual-tools"></div><div id="agentEvidence"></div>',
    { url: 'http://127.0.0.1:12345/', runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const win = dom.window;
  win.HTMLElement.prototype.scrollIntoView = () => {};
  for (const file of ['agent-document.js', 'agent-gestures.js', 'agent-visual.js']) {
    win.eval(fs.readFileSync(path.resolve(__dirname, '../../openrelife/static', file), 'utf8'));
  }
  return win;
}
function render(win, overrides = {}) {
  win.openrelifeAgentVisual.render({
    state:'completed', answer:'Text', visual, evidence_frame_ids: ids, image_frame_ids: [ids[0]], ...overrides
  }, (link, id) => { link.dataset.frameId = id; link.href = '#'; }, () => {});
}
test('Visual compiler reconstructs only declared controls and synchronizes click, slide and cite', t => {
  const win = setup(t), selected = [];
  const { host } = win.openrelifeAgentDocument.create(visual, allowed, id => selected.push(id));
  win.document.body.append(host);
  const root = host.shadowRoot;
  const [first, second] = root.querySelectorAll('figure');
  const [a,b,ref,another] = root.querySelectorAll('button');
  assert.equal(first.hidden, false);
  assert.equal(second.hidden, true);
  assert.equal(root.querySelector('section').style.display, 'grid');
  assert.equal(root.querySelector('section').style.gridTemplateColumns, '1fr 1fr');
  assert.equal(root.querySelector('img').getAttribute('src'), '/api/frames/' + ids[0] + '/thumbnail');
  assert.equal(win.document.querySelector('figure, img, #ref'), null);
  const slider = root.querySelector('input');
  b.click(); assert.equal(slider.value, '1'); assert.equal(second.hidden, false);
  slider.value = '0'; slider.dispatchEvent(new win.Event('input'));
  assert.equal(second.hidden, true); assert.equal(a.getAttribute('aria-pressed'), 'true');
  ref.click(); another.click(); assert.deepEqual(selected, [ids[13], ids[4]]);
});
test('Reject unsafe or oversized visuals before any image requests or host changes', t => {
  const win = setup(t);
  const requests = [];
  Object.defineProperty(win.HTMLImageElement.prototype, 'src', {set: value => requests.push(value)});
  const hostile = [
    { version: 2 }, { html: 'a'.repeat(24577) }, { css: ' '.repeat(8193) }, { js: ' '.repeat(4097) },
    { html: '<div>'.repeat(11) }, { html: '<p>Hello</p>'.repeat(161) },
    { html: '<img data-frame="' + ids[0] + '" onerror="window.pwned=1">' },
    { html: '<img data-frame="1234567890123456">' },
    { html: ('<img data-frame="' + ids[0] + '">').repeat(9) },
    { html: '<p class="x"><style>@import "https://example.org"</style></p>' },
    { html: '<svg><a href="//example.org"></a></svg>' }, { html: '<script>window.pwned=1</script>' },
    { html: '<svg viewBox="0 0 300 200"><foreignObject><p>Oops</p></foreignObject></svg>' },
    { html: '<svg viewBox="0 0 300 200"><circle fill="url(https://example.org)"/></svg>' },
    { html: '<svg viewBox="0 0 100 100"><use href="#id"/></svg>' },
    { html: '<svg viewBox="0 0 100 100" onload="alert()"></svg>' },
    { html: '<svg viewBox="0 0 100 100"><animate attributeName="href"/></svg>' },
    { html: '<svg viewBox="0 0 100 100"><path d="M1 1L1e30 3"/></svg>' },
    { html: '<svg viewBox="0 0 100 100"><script>alert()</script></svg>' },
    { html: '<button data-frames="' + ids[0] + ' 1871234567890123">Unknown</button>' },
    { html: '<iframe srcdoc="hostile"></iframe>' }, { html: '<form action="/api/delete"></form>' },
    { html: '<button id="a" autofocus>Act</button>' }, { html: '<img src="/static/foo.webp">' },
    { html: '<div class="nest">'.repeat(4) + '<button data-frames="1871234567890123">Unknown</button>',
      css: '.nest {display:grid;}' },
    { css: '.pair {background:url(//example.org)}' },
    { css: '.pair{background-image:url(foo.png)}' },
    { css: '.pair{background:u\\72l(https://example.org)}' }, { css: '@import "evil.css"' },
    { js: visual.js + ' fetch("/api/delete");' }, { js: visual.js + 'while(true){}' },
    { js: visual.js.replace(ids[13], '1234567890123456') }, { js: visual.js.replace('call', 'unknown') },
    { js: visual.js + "onClick('a', () => show('call'));" },
  ];
  for (const attack of hostile) {
    // Drop bindings for invalid HTML checks so a dangling ID cannot mask an unsafe acceptance.
    const candidate = { ...visual, ...(attack.html ? { js: '' } : {}), ...attack };
    assert.throws(() => win.openrelifeAgentDocument.create(candidate, allowed, () => {}), /Unsupported visual/);
    render(win, { visual: candidate });
    assert.equal(win.document.querySelector('.agent-visual-document'), null);
    assert.equal(win.document.getElementById('agentAnswer').hidden, false);
    assert.equal(win.document.getElementById('agentAnswer').textContent, 'Text');
  }
  // The host filmstrip independently previews the first six validated candidates.
  assert.equal(requests.length, 6 * hostile.length);
  assert.ok(requests.every(url => ids.slice(0, 6).some(id => url === '/api/frames/' + id + '/thumbnail')));
  assert.equal(win.pwned, undefined);
});
test('Compact evidence pages, selected sources, keyboard inspector and fallback stay run-scoped', t => {
  const win = setup(t), doc = win.document;
  render(win);
  const answer = doc.getElementById('agentAnswer');
  assert.equal(answer.hidden, true);
  const toggle = doc.querySelector('.agent-visual-tools button');
  toggle.click(); assert.equal(answer.hidden, false); toggle.click();
  const filter = doc.querySelector('.agent-filters');
  assert.equal(filter.querySelector('[aria-pressed=true]').dataset.filter, 'Cited');
  assert.equal(doc.querySelectorAll('.agent-thumb').length, 4);
  assert.equal(doc.querySelectorAll('.agent-loaded').length, 1);
  const switchGroup = value => filter.querySelector('[data-filter="' + value + '"]').click();
  switchGroup('Candidates');
  assert.equal(doc.querySelectorAll('.agent-thumb').length, 6);
  assert.equal(doc.querySelectorAll('.agent-loaded').length, 0);
  switchGroup('All');
  doc.querySelector('button[aria-label="Next screenshots"]').click();
  assert.equal(doc.querySelector('.agent-thumb').dataset.frameId, ids[6]);
  doc.querySelector('.agent-visual-document').shadowRoot.querySelectorAll('button')[2].click();
  const selected = doc.querySelector('.agent-thumb[aria-current]');
  assert.equal(selected.dataset.frameId, ids[13]);
  const dialog = doc.querySelector('dialog');
  // jsdom versions without native modal APIs only simulate opening and closing.
  if (!dialog.showModal) {
    dialog.showModal = () => { dialog.open = true; };
    dialog.close = () => { dialog.open = false; dialog.onclose(); };
  }
  selected.click();
  assert.equal(dialog.open, true);
  const press = key => doc.dispatchEvent(new win.KeyboardEvent('keydown', { bubbles:true, key, cancelable:true }));
  press('ArrowLeft');
  assert.equal(dialog.querySelector('img').getAttribute('src'), '/api/frames/' + ids[12] + '/image');
  const wheel = (deltaX, deltaY) => dialog.dispatchEvent(new win.WheelEvent('wheel', {deltaX, deltaY, cancelable:true}));
  const current = () => dialog.querySelector('img').getAttribute('src').split('/').at(-2);
  assert.equal(wheel(-10, 30), true);
  assert.equal(wheel(-16, 0), false);
  assert.equal(current(), ids[12]);
  wheel(-40, 0); wheel(-200, 0);
  assert.equal(current(), ids[11], 'One step for a gesture including its momentum');
  dialog.querySelector('.agent-step.next').click();
  assert.equal(current(), ids[12]);
  dialog.querySelector('img').dispatchEvent(new win.Event('error'));
  assert.match(dialog.textContent, /unavailable/);
  assert.equal(dialog.querySelector('[aria-label="Open screenshot in archive"]').disabled, true);
  press('Escape'); assert.equal(dialog.open, false);
  selected.click();
  dialog.querySelector('img').click();
  assert.equal(dialog.open, true);
  dialog.querySelector('.agent-inspector-view').click();
  assert.equal(dialog.open, false);
  selected.click();
  dialog.click();
  assert.equal(dialog.open, false);
  selected.click();
  const close = dialog.querySelector('.agent-inspector-close');
  assert.equal(close.textContent, '');
  assert.equal(close.getAttribute('aria-label'), 'Close inspector');
  close.click();
  assert.equal(dialog.open, false);
  win.openrelifeAgentVisual.clear();
  assert.equal(doc.querySelector('dialog, .agent-thumb, .agent-visual-document'), null);
  assert.equal(answer.hidden, false);
  render(win, { state:'running' });
  assert.equal(doc.querySelector('.agent-thumb, .agent-visual-document'), null);
  render(win, { evidence_frame_ids:['../123', '1e10', -5, '9007199254740992'] });
  assert.equal(doc.querySelector('.agent-thumb, .agent-visual-document'), null);
});
test('Time groups preserve separate observations and citations can leave the selected group', t => {
  const win = setup(t), doc = win.document;
  const later = String(Number(ids.at(-1)) + 181e6);
  render(win, {evidence_frame_ids: [later, ...ids]});
  const filter = doc.querySelector('.agent-filters');
  filter.querySelector('[data-filter="All"]').click();
  doc.querySelector('.agent-clock').click();
  assert.equal(doc.querySelectorAll('[data-moment]').length, 2);
  doc.querySelector('[data-moment="' + later + '"]').click();
  assert.equal(doc.querySelectorAll('.agent-thumb').length, 1);
  assert.equal(doc.querySelector('.agent-thumb').dataset.frameId, later);
  doc.querySelector('.agent-visual-document').shadowRoot.querySelectorAll('button')[2].click();
  assert.equal(filter.querySelector('[aria-pressed=true]').dataset.filter, 'All');
  assert.equal(doc.querySelector('.agent-thumb[aria-current]').dataset.frameId, ids[13]);
});

test('The documented preset and custom command examples compile against fixture IDs', t => {
  const win = setup(t);
  const docs = fs.readFileSync(path.resolve(__dirname, '../../docs/AGENT_VISUALS.md'), 'utf8');
  const examples = [...docs.matchAll(/^```(openrelife-visual|json)\n([\s\S]*?)\n```$/gm)];
  assert.equal(examples.length, 2);
  const known = new Set(['1797238790000000', '1797238805000000']);
  for (const [, format, json] of examples) {
    const data = JSON.parse(json);
    const result = win.openrelifeAgentDocument.create(format === 'json' ? data.visual : data, known, () => {});
    assert.ok(result.frames.size && result.host.shadowRoot.querySelector('img'));
  }
});
test('Generated comparison accepts range hints and grouped styles while discarding unrelated CSS', t => {
  const win = setup(t);
  const comparison = {
    version: 1,
    html: '<section class="pair"><div class="labels"><b>First</b><b>Second</b></div>' +
      '<input class="slider" type="range" id="compare" min="-1" max="9" value="4" step="2" aria-label="Compare">' +
      '<div><article id="first" hidden><img data-frame="' + ids[0] + '"></article>' +
      '<article id="second" hidden="hidden"><img data-frame="' + ids[1] + '">' +
      '<div class="caption"><button type="button" data-frame="' + ids[1] + '">Show source</button></div>' +
      '</article></div></section>',
    css: '.pair{display:grid;position:fixed;font-family:sans-serif;grid-template-columns:repeat(9999,1fr)}' +
      '.labels,.caption{display:flex;gap:8px}.pair b{margin:0}.slider{accent-color:#268b83}' +
      ':host{display:none}.pair{color:red !important;box-shadow:0 6px 12px rgba(0,0,0,.4)}',
    js: "onSlide('compare', ['first','second']);"
  };
  render(win, { visual: comparison });
  const root = win.document.querySelector('.agent-visual-document').shadowRoot;
  const section = root.querySelector('section');
  assert.equal(section.style.display, 'grid');
  assert.equal(section.style.position, '');
  assert.equal(section.style.gridTemplateColumns, '');
  assert.equal(section.style.color, '');
  assert.equal(root.querySelector('b').style.margin, '');
  assert.equal(root.querySelector('button').parentNode.style.display, 'flex');
  const input = root.querySelector('input');
  assert.deepEqual([input.min, input.max, input.value, input.step], ['0', '1', '0', '']);
  const [first, second] = root.querySelectorAll('article');
  assert.equal(first.hidden, false); assert.equal(second.hidden, true);
  input.value = '1'; input.dispatchEvent(new win.Event('input'));
  assert.equal(first.hidden, true); assert.equal(second.hidden, false);
});

test('Freeform SVG and agent-defined filters stay within this answer and reuse the inspector', t => {
  const win = setup(t), doc = win.document;
  const html = '<article><svg viewBox="0 0 120 120" aria-label="Activity breakdown">' +
    '<circle cx="60" cy="60" r="52" fill="#826bcc"/>' +
    '<path d="M60 60 L60 8 A52 52 0 0 1 112 60 Z" fill="#46b391"/>' +
    '<text x="60" y="60" text-anchor="middle" fill="#fff">Sample</text></svg>' +
    '<button data-frames="' + ids[9] + ' ' + ids[0] + ' ' + ids[0] + '">Work</button></article>';
  render(win, {visual:{version:1, html}});
  const shadow = doc.querySelector('.agent-visual-document').shadowRoot;
  assert.equal(shadow.querySelector('path').namespaceURI, 'http://www.w3.org/2000/svg');
  assert.equal(doc.querySelector('#agentEvidence select'), null);
  const control = shadow.querySelector('button');
  control.click();
  assert.equal(control.getAttribute('aria-pressed'), 'true');
  assert.deepEqual([...doc.querySelectorAll('.agent-thumb')].map(a => a.dataset.frameId), [ids[0], ids[9]]);
  assert.match(doc.querySelector('.agent-custom-group').textContent, /Work · 2/);
  doc.querySelector('[data-filter="All"]').click();
  assert.equal(control.getAttribute('aria-pressed'), 'false');
  assert.equal(doc.querySelectorAll('.agent-thumb').length, 6);
  render(win, {visual:{version:1, html:html.replace(ids[9], '1871234567890123')}});
  assert.equal(doc.querySelector('.agent-visual-document'), null);
  assert.equal(doc.getElementById('agentAnswer').hidden, false);
});

test('Nested charts retain all eight source filters and simplify excess layout per branch', t => {
  const win = setup(t), doc = win.document;
  const legend = ids.slice(0, 8).map((id, i) =>
    '<button class="row" data-frames="' + id + '"><span class="row"><b class="row">App ' +
      i + '</b></span></button>').join('');
  const html = '<article class="grid"><svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="44"/></svg>' +
    '<section class="grid"><div class="grid"><div class="grid">' + legend + '</div></div></section></article>';
  render(win, {visual:{version:1, html, css:'.grid{display:grid}.row{display:flex}'}});
  const root = doc.querySelector('.agent-visual-document').shadowRoot;
  assert.ok(root.querySelector('svg circle'));
  assert.deepEqual([...root.querySelectorAll('article,section,div')].map(e => e.style.display),
    ['grid', 'grid', 'grid', 'block']);
  const buttons = [...root.querySelectorAll('button')];
  assert.equal(buttons.length, 8);
  for (const [i, button] of buttons.entries()) {
    assert.equal(button.style.display, 'flex');
    assert.equal(button.querySelector('span').style.display, 'flex');
    assert.equal(button.querySelector('b').style.display, 'block');
    button.click();
    assert.deepEqual([...doc.querySelectorAll('.agent-thumb')].map(a => a.dataset.frameId), [ids[i]]);
  }
});
