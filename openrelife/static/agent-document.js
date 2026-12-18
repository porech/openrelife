/* Compile the small visual-answer language to app-owned DOM. The agent has no
 * script context. Never evaluate its JS, attach its markup, or load its URLs. */
(() => {
  const elements = new Set(('section article div figure figcaption h1 h2 h3 h4 p span b strong em small ' +
    'ul ol li br time button img meter input').split(' '));
  const properties = new Set(('accent-color color background background-color font-size font-weight text-align ' +
    'line-height padding margin border border-radius width max-width display flex flex-wrap gap ' +
    'grid-template-columns align-items justify-content').split(' '));
  const name = /^[A-Za-z][A-Za-z0-9_-]{0,47}$/;
  function check(valid) {
    if (!valid) throw new Error('Unsupported visual answer');
  }

  // Styles are optional decoration. Drop unknown selectors, properties and
  // values. No CSS rule is injected or delegated to a selector engine.
  function readRules(css) {
    check(!/[@\\]|(?:url|image|image-set)\s*\(|(?:https?|file|javascript|data):|\/\//i.test(css));
    const rules = [];
    const rule = /([^{}]*)\{([^{}]*)\}/y;
    const token = /^(?:[A-Za-z][A-Za-z-]*|#[0-9a-f]{3,8}|\d{1,3}(?:\.\d{1,3})?(?:px|%|fr)?|[0-4](?:\.\d{1,3})?r?em)$/i;
    let offset = 0, count = 0;
    while (offset < css.length) {
      rule.lastIndex = offset;
      const match = rule.exec(css);
      if (!match) break;
      offset = rule.lastIndex;
      const selectors = match[1].split(',').map(s => s.trim())
        .filter(s => s.startsWith('.') && name.test(s.slice(1))).map(s => s.slice(1));
      if (!selectors.length) continue;
      check(rules.length < 48 && selectors.length <= 8);
      const declarations = [];
      for (const pair of match[2].split(';')) {
        if (!pair.trim()) continue;
        check(++count <= 128);
        const [key, raw, extra] = pair.split(':').map(s => s.trim());
        if (!properties.has(key) || !raw || extra !== undefined || raw.length > 96) continue;
        // Expand common equal-column grids without passing CSS functions through.
        const repeat = key === 'grid-template-columns' && /^repeat\(\s*([1-6])\s*,\s*1fr\s*\)$/.exec(raw);
        const value = repeat ? Array(Number(repeat[1])).fill('1fr').join(' ') : raw;
        if (!value.split(/\s+/).every(part => token.test(part))) continue;
        if (key === 'font-size' && !/^(?:[1-6]\dpx|[0-4](?:\.\d{1,3})?rem|small|medium|large)$/.test(value)) continue;
        if (key === 'line-height' && !/^(?:[1-8]?\dpx|[0-4](?:\.\d{1,3})?|normal)$/.test(value)) continue;
        if (key === 'display' && !['block', 'inline', 'inline-block', 'flex', 'grid', 'none'].includes(value)) continue;
        if (key === 'grid-template-columns' && value.split(/\s+/).length > 6) continue;
        declarations.push([key, value]);
      }
      rules.push({ selectors, declarations });
    }
    return rules;
  }

  // Rebuild geometry only. No links, paint servers, references, embedded HTML,
  // animations, filters, fonts from URLs or executable attributes.
  const svgNS = 'http://www.w3.org/2000/svg';
  const geometry = new Set('svg g path circle ellipse rect line polyline polygon text tspan title desc'.split(' '));
  const dimensions = new Set('x y x1 y1 x2 y2 cx cy r rx ry width height dx dy stroke-width stroke-dashoffset font-size'.split(' '));
  const scalar = /^-?(?:\d{1,4}(?:\.\d{1,6})?|\.\d{1,6})$/;
  function vector(node, parent) {
    const tag = node.localName;
    check(geometry.has(tag) && (tag === 'svg') !== (parent.namespaceURI === svgNS));
    const el = document.createElementNS(svgNS, tag);
    for (const {name:key, value} of node.attributes) {
      if (key === 'xmlns' && value === svgNS) continue;
      if (key === 'viewBox' && tag === 'svg') {
        const parts = value.trim().split(/[\s,]+/);
        check(parts.length === 4 && parts.every(n => scalar.test(n)) && +parts[2] >= 1 && +parts[3] >= 1);
      } else if (key === 'd' && tag === 'path') {
        check(value.length <= 4096 && /^[Mm][MmZzLlHhVvCcSsQqTtAa0-9.,\s-]*$/.test(value));
        check((value.match(/[-.\d]+/g) || []).every(n => n.split(/(?=-)/).every(v => scalar.test(v))));
      } else if (key === 'points' || key === 'stroke-dasharray') {
        const values = value.trim().split(/[\s,]+/);
        check(values.length <= (key === 'points' ? 512 : 16) && values.every(n => scalar.test(n)));
        if (key === 'stroke-dasharray') check(values.every(n => +n === 0 || +n >= 0.1));
      } else if (key === 'fill' || key === 'stroke') {
        check(/^(?:#[\da-f]{3,8}|[a-z]{1,24})$/i.test(value));
      } else if (dimensions.has(key)) {
        if (tag === 'svg' && ['width','height'].includes(key)) continue;
        check(scalar.test(value));
      } else if (key === 'transform') {
        const transform = /^(rotate|translate)\(([-.\d,\s]+)\)$/.exec(value);
        check(transform);
        const args = transform[2].trim().split(/[\s,]+/);
        check(args.length <= 3 && args.every(n => scalar.test(n)));
      } else if (['opacity','fill-opacity','stroke-opacity'].includes(key)) {
        check(scalar.test(value) && +value >= 0 && +value <= 1);
      } else if (key === 'aria-label') check(value.length <= 200);
      else if (key === 'role') check(value === 'img');
      else if (key === 'stroke-linecap') check(['butt','round','square'].includes(value));
      else if (key === 'stroke-linejoin') check(['round','bevel','miter'].includes(value));
      else if (key === 'fill-rule') check(['evenodd','nonzero'].includes(value));
      else if (key === 'text-anchor') check(['start','middle','end'].includes(value));
      else if (key === 'font-weight') check(/^(normal|bold|[1-9]00)$/.test(value));
      else check(false);
      el.setAttribute(key, value);
    }
    if (tag === 'svg') {
      check(el.hasAttribute('viewBox'));
      el.setAttribute('role','img');
    }
    return el;
  }

  function buildTree(root, html, rules, allowedFrames, selectFrame, selectGroup) {
    // Parse in inert template content. Only copy validated data into fresh
    // elements. No parsed element or attribute list ever enters the live tree.
    const template = document.createElement('template');
    template.innerHTML = html;
    const ids = new Map(), frames = new Set(), controls = new Set(), pendingImages = [];
    let count = 0, groupCount = 0;
    function copy(parent, node, depth, layouts = 0, grids = 0) {
      if (node.nodeType === Node.TEXT_NODE) {
        parent.append(node.data); return;
      }
      check(node.nodeType === Node.ELEMENT_NODE && ++count <= 160 && depth <= 10);
      const tag = node.localName;
      if (node.namespaceURI === svgNS) {
        const shape = vector(node, parent);
        parent.append(shape);
        for (const child of node.childNodes) copy(shape, child, depth + 1, layouts, grids);
        return;
      }
      check(parent.namespaceURI !== svgNS);
      check(elements.has(tag) && node.namespaceURI === 'http://www.w3.org/1999/xhtml');
      const el = document.createElement(tag);
      for (const attr of node.attributes) {
        const { name: key, value } = attr;
        // Panel visibility and slider bounds derive from bindings, never markup.
        if (key === 'hidden' || (tag === 'button' && key === 'type' && value === 'button')) continue;
        if (tag === 'input' && ['min', 'max', 'step', 'value'].includes(key)) {
          check(/^-?\d{1,8}(\.\d{1,6})?$/.test(value));
          continue;
        }
        if (key === 'class') {
          const classes = value.trim().split(/\s+/);
          check(classes.length <= 6 && classes.every(c => name.test(c)));
          for (const rule of rules) {
            if (classes.some(c => rule.selectors.includes(c))) {
              for (const [k, v] of rule.declarations) el.style.setProperty(k, v);
            }
          }
        } else if (key === 'id') {
          check(name.test(value) && !ids.has(value)); ids.set(value, el);
        } else if (key === 'aria-label' || (tag === 'img' && key === 'alt')) {
          check(value.length <= 240); el.setAttribute(key, value);
        } else if (tag === 'meter' && ['min', 'max', 'value'].includes(key)) {
          check(/^-?\d{1,8}(\.\d{1,6})?$/.test(value)); el.setAttribute(key, value);
        } else if (key === 'data-frames' && tag === 'button') {
          const values = [...new Set(value.trim().split(/[\s,]+/))];
          const label = (node.getAttribute('aria-label') ||
            [...node.childNodes].map(n => n.textContent).join(' ')).trim().replace(/\s+/g, ' ');
          check(typeof selectGroup === 'function' && ++groupCount <= 8 && !node.hasAttribute('data-frame'));
          check(values.length <= 40 && values.every(id => allowedFrames.has(id)));
          check(label.length > 0 && label.length <= 60 && !/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/.test(label));
          el.onclick = () => selectGroup(values, label, el);
        } else if (key === 'data-frame' && ['img', 'button'].includes(tag)) {
          check(allowedFrames.has(value)); frames.add(value);
          if (tag === 'button') el.onclick = () => selectFrame(value);
          else {
            check(pendingImages.length < 8);
            pendingImages.push(() => {
              el.loading = 'lazy'; el.decoding = 'async';
              el.onerror = () => { el.alt = 'Screenshot unavailable'; };
              el.src = '/api/frames/' + value + '/thumbnail';
            });
          }
        } else check(tag === 'input' && key === 'type' && value === 'range');
      }
      if (tag === 'img') {
        check(node.hasAttribute('data-frame'));
        if (!el.alt) el.alt = 'Screenshot from ' + new Date(Number(node.dataset.frame) / 1000).toLocaleString();
      }
      if (tag === 'button') el.type = 'button';
      if (tag === 'input') {
        check(node.type === 'range' && node.hasAttribute('aria-label'));
        el.type = 'range';
      }
      if (tag === 'input' || (tag === 'button' && !el.onclick)) controls.add(el);
      // Bound layout work per branch. A deeply styled legend should lose
      // only its innermost layout, never its chart or validated actions.
      const display = el.style.display;
      if (display === 'grid' || display === 'flex') {
        if (layouts >= 5 || (display === 'grid' && grids >= 3)) {
          el.style.display = 'block';
        } else {
          layouts++;
          if (display === 'grid') grids++;
        }
      }
      parent.append(el);
      for (const child of node.childNodes) copy(el, child, depth + 1, layouts, grids);
    }
    for (const child of template.content.childNodes) copy(root, child, 1);
    check(count && (root.textContent.trim() || frames.size || root.querySelector('svg')));
    return { ids, frames, controls, pendingImages };
  }

  // This is a closed grammar for three JS-shaped event bindings. The parser
  // consumes all input or rejects the document. No expressions are evaluated.
  function bind(js, tree, allowedFrames, selectFrame) {
    const click = /\s*onClick\(\s*(['"])([\w-]+)\1\s*,\s*\(\s*\)\s*=>\s*(show|cite)\(\s*(['"])([\w-]+)\4\s*\)\s*\)\s*;?/y;
    const slide = /\s*onSlide\(\s*(['"])([\w-]+)\1\s*,\s*\[([^\]]{1,1024})\]\s*\)\s*;?/y;
    const groups = new Map();
    function groupFor(panels) {
      const parent = panels[0]?.parentNode;
      check(parent && panels.every(p => p?.parentNode === parent));
      if (!groups.has(parent)) groups.set(parent, { targets: new Set(), buttons: new Map() });
      const group = groups.get(parent);
      for (const panel of panels) group.targets.add(panel);
      return group;
    }
    function show(group, active) {
      for (const panel of group.targets) panel.hidden = panel !== active;
      for (const [button, panel] of group.buttons) button.setAttribute('aria-pressed', String(panel === active));
      if (group.slider) group.slider.value = String(group.panels.indexOf(active));
    }
    let offset = 0, count = 0;
    while (offset < js.length) {
      click.lastIndex = slide.lastIndex = offset;
      const event = click.exec(js) || slide.exec(js);
      check(event && ++count <= 24);
      offset += event[0].length;
      const control = tree.ids.get(event[2]);
      check(tree.controls.delete(control));
      if (event[3] === 'cite' || event[3] === 'show') {
        check(control.localName === 'button');
        const target = event[5];
        if (event[3] === 'cite') {
          check(allowedFrames.has(target)); tree.frames.add(target);
          control.onclick = () => selectFrame(target);
        } else {
          const panel = tree.ids.get(target);
          const group = groupFor([panel]);
          group.buttons.set(control, panel);
          control.onclick = () => show(group, panel);
        }
      } else {
        check(control.localName === 'input');
        const panels = event[3].split(',').map(item => {
          const match = /^(['"])([\w-]+)\1$/.exec(item.trim());
          check(match); return tree.ids.get(match[2]);
        });
        check(panels.length >= 2 && panels.length <= 24 && new Set(panels).size === panels.length);
        const group = groupFor(panels);
        check(!group.slider);
        group.slider = control; group.panels = panels;
        control.min = '0'; control.max = String(panels.length - 1); control.value = '0';
        control.oninput = () => show(group, panels[Number(control.value)]);
      }
    }
    check(!tree.controls.size);
    for (const group of groups.values()) {
      check(!group.slider || group.targets.size === group.panels.length);
      show(group, group.panels?.[0] || group.targets.values().next().value);
    }
  }

  const theme = `
    :host { display:block; contain:content; max-height:160vh; overflow:auto;
      background:radial-gradient(ellipse at 86% 60%,#302939,transparent 58%),#191a23;
      border-radius:12px; color:#f5f4fa; font:14px/1.5 -apple-system,BlinkMacSystemFont,sans-serif;
      overflow-wrap:anywhere; text-align:left; color-scheme:dark; }
    * { box-sizing:border-box; min-width:0; max-width:100%; }
    [hidden] { display:none !important; }
    main { padding:clamp(16px,2vw,24px); }
    h1,h2,h3,h4 { letter-spacing:-.03em; line-height:1.15; margin:0 0 .55em; }
    h1 { font-size:clamp(24px,2.4vw,36px); }
    p { margin:0 0 1em; color:#cccdde; }
    time,small { color:#bdb2f9; font-size:12px; }
    time { font-variant-numeric:tabular-nums; }
    figure { margin:0; }
    svg { display:block; width:100%; max-height:clamp(190px,32vh,360px); overflow:hidden; }
    svg:not([fill]) { fill:currentColor; }
    img { display:block; width:100%; max-width:100% !important; max-height:clamp(150px,24vh,240px); border-radius:8px; object-fit:contain; }
    figcaption { color:#cccdde; font-size:12px; padding:6px 0; }
    button { font:inherit; border:1px solid #ffffff24; border-radius:8px; color:inherit; background:#ffffff0b;
      padding:6px 10px; cursor:pointer; }
    button:hover,button[aria-pressed=true] { border-color:#c3b9ff !important; background:#b9a2ff25 !important; }
    :focus-visible { outline:2px solid #c3b9ff; outline-offset:2px; }
    input { display:block; flex:1 1 0; min-width:min(100%,90px); margin:9px 0; }
    input,meter { width:100%; accent-color:#c3b9ff; }
    @media(max-width:720px) { * { grid-template-columns:1fr !important; flex-wrap:wrap !important; } }
  `;

  window.openrelifeAgentDocument = {
    create(visual, allowedFrames, selectFrame, selectGroup) {
      const { version, html, css = '', js = '' } = visual;
      check(version === 1 && typeof html === 'string' && typeof css === 'string' && typeof js === 'string');
      check(html.length <= 24576 && css.length <= 8192 && js.length <= 4096);
      const host = document.createElement('div');
      host.className = 'agent-visual-document';
      const root = host.attachShadow({ mode: 'open' });
      const style = document.createElement('style'); style.textContent = theme;
      const content = document.createElement('main');
      const tree = buildTree(content, html, readRules(css.trim()), allowedFrames, selectFrame, selectGroup);
      bind(js.trim(), tree, allowedFrames, selectFrame);
      root.append(style, content);
      for (const load of tree.pendingImages) load();
      // Arrow keys belong to the controls inside this shadow root, never the archive timeline.
      root.addEventListener('keydown', event => {
        if (event.key.startsWith('Arrow')) event.stopPropagation();
      });
      return { host, frames: tree.frames };
    }
  };
})();
