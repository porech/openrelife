/* One scroll surface for the conversation. Load earlier answers only near the
 * viewport, or on demand when the reader explores the index. */
window.openrelifeThread = ({api, renderPast}) => {
  const panel = document.getElementById('agentPanel');
  const stream = document.getElementById('agentStream');
  const current = document.getElementById('agentCurrent');
  const rail = document.getElementById('agentTurns');
  const tooltip = document.getElementById('agentTurnPreview');
  const template = current.cloneNode(true);
  template.removeAttribute('id');
  template.querySelector('#agentQuestionField').remove();
  template.querySelectorAll('[id]').forEach(node => {
    node.dataset.part = node.id;
    node.removeAttribute('id');
    node.removeAttribute('aria-live');
    if (node.getAttribute('role') === 'status') node.removeAttribute('role');
  });
  const entries = new Map();
  const positions = new Map();
  let active, observer, preview, frame, threadId, anchor;
  // A lazy image, reflow or expanding an older answer can resize the stream
  // after navigation. Preserve the reader's offset until they scroll again.
  const layout = window.ResizeObserver && new ResizeObserver(track);
  const compact = value => (value || '').slice(0, 500).replace(/\s+/g,' ').trim();
  function hide() {
    preview?.button.removeAttribute('aria-describedby');
    preview = null;
    tooltip.hidden = true;
  }
  function show(entry) {
    hide();
    preview = entry;
    const {button, run, card} = entry;
    button.setAttribute('aria-describedby', tooltip.id);
    tooltip.firstElementChild.textContent = compact(run?.query) || card.title;
    tooltip.lastElementChild.textContent = compact(run?.answer || run?.error)
      .replace(/\[([^\]]+)\]\(openrelife:\/\/frame\/\d+\)/g, '$1')
      .replace(/[*_`#]+/g, '') || (entry.pending ? 'Loading…' : card.state);
    tooltip.hidden = false;
    const box = button.getBoundingClientRect();
    const top = box.top + box.height / 2 - stream.getBoundingClientRect().top - tooltip.offsetHeight / 2;
    tooltip.style.top = Math.max(0, Math.min(top, stream.clientHeight - tooltip.offsetHeight)) + 'px';
  }
  const atEnd = () => stream.scrollHeight - stream.clientHeight - stream.scrollTop <= 2;
  function locate() {
    // At the end, several short turns may share the same viewport.
    if (atEnd()) return entries.get(current.dataset.turn);
    let found;
    for (const entry of entries.values()) {
      if (found && entry.node.offsetTop > stream.scrollTop + 28) break;
      found = entry;
    }
    return found;
  }
  function track() {
    frame = null;
    if (panel.hidden || !entries.size) return;
    if (anchor && stream.scrollTop === anchor.scroll) {
      const expected = anchor.end ? stream.scrollHeight - stream.clientHeight : anchor.node.offsetTop + anchor.offset;
      if (Math.abs(stream.scrollTop - expected) > 1) stream.scrollTop = expected;
    }
    const next = locate();
    anchor = {node:next.node, offset:stream.scrollTop - next.node.offsetTop, scroll:stream.scrollTop, end:atEnd()};
    if (next === active) return;
    active?.button.removeAttribute('aria-current');
    active = next;
    active.button.setAttribute('aria-current', 'location');
    const y = active.button.offsetTop;
    if (y < rail.scrollTop || y + active.button.offsetHeight > rail.scrollTop + rail.clientHeight) {
      rail.scrollTop = y - rail.clientHeight / 2;
    }
  }
  function schedule() {
    if (!frame) frame = requestAnimationFrame(track);
  }
  stream.addEventListener('scroll', schedule);
  rail.addEventListener('scroll', hide);
  window.addEventListener('resize', () => { hide(); schedule(); });
  function remember() {
    hide();
    if (!entries.size || panel.hidden) return;
    const {card, node} = locate();
    positions.set(threadId, {id:card.run_id, offset:stream.scrollTop - node.offsetTop, end:atEnd()});
    if (positions.size > 30) positions.delete(positions.keys().next().value);
  }
  function reset() {
    remember();
    observer?.disconnect();
    layout?.disconnect();
    anchor = null;
    for (const {node, part} of entries.values()) {
      if (node === current) continue;
      if (part) window.openrelifeAgentVisual.clear(part);
      node.remove();
    }
    entries.clear();
    active = threadId = null;
    rail.replaceChildren();
    rail.hidden = true;
    tooltip.firstElementChild.textContent = tooltip.lastElementChild.textContent = '';
    current.querySelector('.agent-prompt').hidden = true;
    current.querySelector('.agent-prompt').textContent = '';
    current.removeAttribute('aria-label');
    delete current.dataset.turn;
    panel.classList.remove('has-thread');
    stream.scrollTop = 0;
  }
  async function load(entry) {
    if (entry.run || entry.pending) return;
    const {node, card} = entry;
    entry.pending = true;
    observer?.unobserve(node);
    try {
      const run = await api('/api/agent/runs/' + card.run_id);
      if (!node.isConnected) return;
      if (run.run_id !== card.run_id || (run.thread_id || run.run_id) !== threadId || run.state === 'purged') {
        throw new Error('Answer unavailable');
      }
      track();
      node.replaceChildren(...template.cloneNode(true).childNodes);
      node.removeAttribute('aria-busy');
      const part = name => node.querySelector('[data-part="' + name + '"]');
      entry.part = part;
      entry.run = run;
      const prompt = node.querySelector('.agent-prompt');
      prompt.hidden = false;
      prompt.textContent = run.query;
      renderPast(run, part);
      if (entry.restoreOffset && anchor?.node === node && anchor.offset === 0) {
        anchor.offset = entry.restoreOffset;
      }
      track();
      entry.button.setAttribute('aria-label', node.getAttribute('aria-label') + ' · ' + compact(run.query));
      schedule();
    } catch {
      entry.run = null;
      if (!node.isConnected) return;
      if (entry.part) window.openrelifeAgentVisual.clear(entry.part);
      entry.part = null;
      node.removeAttribute('aria-busy');
      const retry = document.createElement('button');
      retry.textContent = 'Could not load this answer · Retry';
      retry.onclick = () => load(entry);
      node.replaceChildren(retry);
    } finally {
      entry.pending = false;
      if (preview === entry) show(entry);
    }
  }
  function jump(entry, offset = 0, animate = true) {
    hide();
    load(entry);
    const top = offset === null ? stream.scrollHeight - stream.clientHeight : entry.node.offsetTop + offset;
    anchor = null;
    // Skip intermediate lazy placeholders on long jumps.
    const nearby = entry.run && Math.abs(top - stream.scrollTop) <= stream.clientHeight * 1.5;
    if (animate && nearby && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      stream.scrollTo({top, behavior:'smooth'});
    } else {
      stream.scrollTop = top;
      track();
    }
    schedule();
  }
  function add(card, index, run) {
    const node = run ? current : document.createElement('article');
    const button = document.createElement('button');
    const entry = {node, button, run, card};
    entries.set(card.run_id, entry);
    layout?.observe(node);
    node.dataset.turn = card.run_id;
    const label = 'Answer ' + (index + 1) + (card.mode === 'extended' ? ' · Deep search' : '');
    node.setAttribute('aria-label', label);
    if (!run) {
      node.className = 'agent-turn';
      node.setAttribute('aria-busy', 'true');
      node.textContent = 'Loading earlier answer…';
      stream.insertBefore(node, current);
      if (observer) observer.observe(node);
      else load(entry);
    }
    button.type = 'button';
    button.setAttribute('aria-label', label + ' · ' + (compact(run?.query) || card.title));
    button.onclick = () => jump(entry);
    button.onmouseenter = button.onfocus = () => { load(entry); show(entry); };
    button.onmouseleave = button.onblur = hide;
    button.onkeydown = event => {
      if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        jump(entry);
        return;
      }
      const target = {ArrowUp:button.previousElementSibling, ArrowDown:button.nextElementSibling,
        Home:rail.firstElementChild, End:rail.lastElementChild}[event.key];
      if (!target) return;
      event.stopPropagation();
      event.preventDefault();
      target.focus();
    };
    rail.append(button);
  }
  function mount(run, cards, focusId, resume) {
    if (cards.length < 2 || !cards.some(card => card.run_id === run.run_id)) return;
    threadId = run.thread_id || run.run_id;
    panel.classList.add('has-thread');
    rail.hidden = false;
    layout?.observe(stream);
    if (window.IntersectionObserver) {
      observer = new IntersectionObserver(records => {
        for (const {isIntersecting, target} of records) {
          const entry = entries.get(target.dataset.turn);
          if (isIntersecting && entry?.node === target) load(entry);
        }
      }, {root:stream, rootMargin:'500px 0px'});
    }
    cards.forEach((card, i) => add(card, i, card.run_id === run.run_id ? run : null));
    const saved = resume && positions.get(threadId);
    const restore = saved && entries.get(saved.id);
    const target = restore || entries.get(focusId) || entries.get(run.run_id);
    const offset = restore ? (saved.end ? null : saved.offset) : target.node === current ? null : 0;
    update(run);
    jump(target, target.run ? offset : 0, false);
    if (offset > 0 && !target.run) target.restoreOffset = offset;
    track();
  }
  function update(run, followEnd = false) {
    const entry = entries.get(run.run_id);
    if (!entry) return;
    entry.run = run;
    document.getElementById('agentHeading').textContent = entries.values().next().value.card.title;
    if (preview === entry) show(entry);
    if (followEnd) stream.scrollTop = stream.scrollHeight;
    schedule();
  }
  return {mount, update, remember, reset, atEnd};
};
