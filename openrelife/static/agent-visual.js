/* App-owned source navigation. Model references must resolve against this run.
 * No global timeline changes until the explicit "Open in archive" action. */
(() => {
  const pageSize = 6;
  const main = id => document.getElementById(id);
  const inspectors = new WeakMap();
  let foreground;
  const stamp = id => new Date(Number(id) / 1000);
  const date = id => stamp(id).toLocaleDateString(undefined, { day:'numeric', month:'short', year:'numeric' });
  const time = id => stamp(id).toLocaleTimeString(undefined, { hour:'2-digit', minute:'2-digit', second:'2-digit' });
  const valid = id => typeof id === 'string' && /^\d{10,16}$/.test(id) && Number.isSafeInteger(Number(id));
  function make(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text) element.textContent = text;
    return element;
  }
  function button(text, title, action) {
    const control = make('button', '', text);
    control.type = 'button';
    control.title = title; control.setAttribute('aria-label', title);
    control.onclick = action;
    return control;
  }
  function clear(byId = main) {
    window.openrelifeAgentExport?.clear(byId);
    const canvas = byId('agentVisual');
    inspectors.get(canvas)?.dismiss();
    inspectors.delete(canvas);
    byId('agentAnswer').hidden = false;
    byId('agentView').replaceChildren();
    canvas.replaceChildren();
    byId('agentEvidence').replaceChildren();
  }

  function showDocument(run, allowed, select, selectGroup, refreshExports, canvas, answer, bar) {
    if (!run.visual || run.state !== 'completed' || !run.answer || !allowed.size) return new Set();
    try {
      const { host, frames } = window.openrelifeAgentDocument.create(run.visual, allowed, select, selectGroup);
      const toggle = button('Read text', 'Read text', () => {
        host.hidden = !host.hidden; answer.hidden = !host.hidden;
        refreshExports();
        const text = host.hidden ? 'Show visual' : 'Read text';
        toggle.textContent = toggle.title = text; toggle.setAttribute('aria-label', text);
        (host.hidden ? answer : host).scrollIntoView({block:'nearest'});
      });
      bar.append(toggle);
      answer.hidden = true;
      canvas.append(host);
      return frames;
    } catch {
      canvas.append(make('p', 'agent-visual-note', 'Interactive view unavailable. You can still explore the screenshots below.'));
      return new Set();
    }
  }

  function render(run, frameLink, hidePreview, byId = main) {
    clear(byId);
    const canvas = byId('agentVisual'), target = byId('agentEvidence'), answer = byId('agentAnswer');
    // Do not decode a moving stream of images while a background request runs.
    if (['queued', 'starting', 'running', 'purged'].includes(run.state)) return;
    const ids = [...new Set((run.evidence_frame_ids || []).filter(valid))].sort((a,b) => Number(a) - Number(b));
    const allowed = new Set(ids);
    function refreshExports() {
      const host = canvas.querySelector('.agent-visual-document');
      window.openrelifeAgentExport?.render(run, host, allowed, id => {
        select(id);
        open(index);
      }, byId);
    }
    if (!ids.length) { refreshExports(); return; }
    const loaded = new Set((run.image_frame_ids || []).filter(id => allowed.has(id)));
    const cited = showDocument(run, allowed, select, selectGroup, refreshExports, canvas, answer, byId('agentView'));
    refreshExports();
    for (const link of answer.querySelectorAll('a[data-frame-id]')) {
      if (allowed.has(link.dataset.frameId)) cited.add(link.dataset.frameId);
    }
    const label = id => date(id) + ' · ' + time(id) + ' · ' + (loaded.has(id) ? 'Image loaded by agent' : 'Candidate');
    const groups = new Map([
      ['All', ids],
      ['Cited', ids.filter(id => cited.has(id))],
      ['Images loaded', ids.filter(id => loaded.has(id))],
      ['Candidates', ids.filter(id => !loaded.has(id))],
    ]);
    const root = make('div', 'agent-film');
    const summary = make('div', 'agent-film-summary');
    const filter = make('div', 'agent-filters');
    filter.setAttribute('role','group');
    filter.setAttribute('aria-label','Filter screenshot evidence');
    const controls = new Map();
    const range = make('div', 'agent-film-range');
    range.setAttribute('aria-live', 'polite');
    let list, index = 0, groupSource;
    function chip(title, count, handler) {
      const item = button(title, title + ' · ' + count, handler);
      item.append(make('small', '', String(count)));
      item.setAttribute('aria-pressed', 'false');
      return item;
    }
    for (const [title, group] of groups) {
      if (title !== 'All' && (!group.length || group.length === ids.length)) continue;
      const item = chip(title, group.length, () => filterBy(title));
      item.dataset.filter = title;
      controls.set(title, item);
      filter.append(item);
    }
    const custom = button('', 'Clear agent filter', () => filterBy('All'));
    custom.className = 'agent-custom-group';
    filter.append(custom);
    const times = make('div', 'agent-moments');
    times.setAttribute('role', 'group');
    times.setAttribute('aria-label', 'Browse by time');
    const clock = button('', 'Browse by time', () => {
      times.hidden = !times.hidden;
      clock.setAttribute('aria-expanded', String(!times.hidden));
    });
    clock.className = 'agent-clock';
    summary.append(filter, range, clock);
    // Consecutive matches are grouped by time, independently of capture gaps.
    function buildMoments(source) {
      const moments = [];
      for (const id of source) {
        const last = moments.at(-1);
        if (!last || Number(id) - Number(last.at(-1)) > 180e6) moments.push([id]);
        else last.push(id);
      }
      times.replaceChildren();
      times.hidden = true;
      clock.hidden = moments.length < 2;
      clock.setAttribute('aria-expanded', 'false');
      clock.textContent = moments.length + ' moments';
      if (clock.hidden) return;
      function addMoment(title, frames) {
        const item = chip(title, frames.length, () => {
          for (const child of times.children) child.setAttribute('aria-pressed', String(child === item));
          list = frames; index = 0;
          clock.textContent = frames === source ? moments.length + ' moments' : title;
          paint();
        });
        if (frames === source) item.setAttribute('aria-pressed', 'true');
        else item.dataset.moment = frames[0];
        times.append(item);
      }
      addMoment('All times', source);
      const sameDay = date(source[0]) === date(source.at(-1));
      for (const moment of moments) {
        const first = moment[0];
        addMoment((sameDay ? '' : date(first) + ' · ') + time(first), moment);
      }
    }
    function filterBy(title, frames, source) {
      if (groupSource) groupSource.setAttribute('aria-pressed', 'false');
      groupSource = source;
      custom.hidden = !source;
      if (source) {
        source.setAttribute('aria-pressed', 'true');
        custom.textContent = '✧ ' + title + ' · ' + frames.length + '  ×';
      }
      for (const [key, item] of controls) item.setAttribute('aria-pressed', String(!source && key === title));
      list = frames || groups.get(title);
      index = 0;
      buildMoments(list);
      paint();
    }
    function selectGroup(frames, title, source) {
      if (!frames.length || !frames.every(id => allowed.has(id))) return;
      if (source === groupSource) filterBy('All');
      else filterBy(title, [...frames].sort((a,b) => Number(a) - Number(b)), source);
      root.scrollIntoView({ block:'nearest' });
    }
    const strip = make('div', 'agent-film-strip');
    const backward = button('‹', 'Previous screenshots', () => page(-1));
    const forward = button('›', 'Next screenshots', () => page(1));
    const inspect = button('Inspect', 'Inspect selected screenshot', () => open(index));
    const row = make('div', 'agent-film-row');
    row.append(backward, strip, forward, inspect);
    root.append(summary, times, row);
    target.append(root);

    const dialog = make('dialog', 'agent-inspector');
    dialog.setAttribute('aria-label', 'Screenshot inspector');
    const heading = make('div', 'agent-inspector-row');
    const title = make('strong');
    const close = button('', 'Close inspector', () => dialog.close());
    close.className = 'agent-inspector-close';
    close.title = 'Close (Esc)';
    close.setAttribute('aria-keyshortcuts', 'Escape');
    title.tabIndex = -1;
    title.setAttribute('autofocus', '');
    heading.append(title, close);
    const view = make('div', 'agent-inspector-view');
    const footer = make('div', 'agent-inspector-row');
    const stage = make('div', 'agent-inspector-stage');
    const frame = make('div', 'agent-inspector-frame');
    const previous = button('', 'Previous screenshot', () => move(-1));
    previous.className = 'agent-step previous';
    const counter = make('span');
    counter.setAttribute('aria-live', 'polite');
    const next = button('', 'Next screenshot', () => move(1));
    next.className = 'agent-step next';
    stage.append(frame, previous, next);
    view.append(stage);
    const jump = button('Open in archive', 'Open screenshot in archive', () => {
      const id = list[index];
      dialog.close(); main('agentClose').click(); goToTimestamp(Number(id));
    });
    const exportSlot = make('div', 'agent-export-slot');
    const exportError = make('small', 'agent-export-error');
    exportError.setAttribute('role', 'status');
    footer.append(counter, exportError, exportSlot, jump);
    dialog.append(heading, view, footer);
    document.body.append(dialog);
    // Native backdrop clicks target the dialog. Close on click so the same
    // gesture cannot reach the chat backdrop underneath.
    dialog.onclick = event => {
      if (!dialog.open || event.target.closest('img, button')) return;
      event.stopPropagation();
      dialog.close();
    };
    dialog.onclose = () => {
      // A queued close event can arrive after the next inspection has started.
      if (dialog.open) return;
      frame.replaceChildren();
      exportSlot.replaceChildren();
      if (foreground === inspector) foreground = null;
      hidePreview();
    };
    const inspector = {
      dialog,
      dismiss() {
        if (foreground === inspector) foreground = null;
        hidePreview();
        if (dialog.open) dialog.close();
        dialog.remove();
      },
      key(event) {
        if (!dialog.open) return;
        event.stopImmediatePropagation();
        if (!['Escape','ArrowLeft','ArrowRight'].includes(event.key)) return;
        event.preventDefault();
        if (event.key === 'Escape') dialog.close();
        else move(event.key === 'ArrowLeft' ? -1 : 1);
      }
    };
    inspectors.set(canvas, inspector);
    function paint() {
      hidePreview();
      const start = index - index % pageSize;
      const frames = list.slice(start, start + pageSize);
      const first = date(frames[0]), last = date(frames.at(-1));
      range.textContent = first === last ? first : first + ' – ' + last;
      if (list.length > pageSize) range.textContent += ' · ' + (start + 1) + '–' + (start + frames.length);
      backward.hidden = forward.hidden = list.length <= pageSize;
      backward.disabled = start === 0;
      forward.disabled = start + frames.length >= list.length;
      strip.replaceChildren();
      for (const [offset, id] of frames.entries()) {
        const link = make('a', 'agent-thumb');
        link.setAttribute('aria-label', 'Inspect ' + label(id));
        if (start + offset === index) link.setAttribute('aria-current', 'true');
        frameLink(link, id);
        link.onclick = event => { event.preventDefault(); open(start + offset); };
        const image = make('img');
        image.alt = ''; image.loading = 'lazy'; image.decoding = 'async';
        image.onerror = () => {
          image.hidden = true;
          link.setAttribute('aria-label', 'Unavailable · ' + label(id));
          link.prepend(make('small', '', 'Unavailable'));
        };
        image.src = '/api/frames/' + id + '/thumbnail';
        link.append(image, make('time', '', time(id)));
        if (first !== last) {
          const day = stamp(id).toLocaleDateString(undefined, { day:'numeric', month:'short' });
          link.append(make('span', 'agent-day', day));
        }
        if (loaded.has(id)) {
          const badge = make('span', 'agent-loaded', '✓');
          badge.title = 'Image loaded by agent'; badge.setAttribute('aria-hidden', 'true'); link.append(badge);
        }
        strip.append(link);
      }
    }
    function page(delta) {
      const start = index - index % pageSize;
      index = Math.max(0, Math.min(start + pageSize * delta, list.length - 1));
      paint();
    }
    function choose(i) {
      if (i < 0 || i >= list.length) return;
      const changed = Math.floor(index / pageSize) !== Math.floor(i / pageSize);
      index = i;
      if (changed) paint();
      else {
        for (const link of strip.children) {
          if (link.dataset.frameId === list[i]) link.setAttribute('aria-current', 'true');
          else link.removeAttribute('aria-current');
        }
      }
    }
    function select(id) {
      if (!allowed.has(id)) return;
      if (!list.includes(id)) {
        filterBy('All'); choose(ids.indexOf(id));
      } else choose(list.indexOf(id));
      root.scrollIntoView({ block: 'nearest' });
    }
    function open(i) {
      hidePreview(); choose(i);
      const id = list[index];
      title.textContent = label(id);
      if (!dialog.open) {
        dialog.showModal();
        inspector.wheel = window.openrelifeInspectorGesture(move);
        foreground = inspector;
      }
      counter.textContent = (index + 1) + ' / ' + list.length + ' · ' + id;
      previous.hidden = next.hidden = list.length < 2;
      previous.disabled = index === 0; next.disabled = index === list.length - 1;
      jump.disabled = true;
      exportSlot.replaceChildren();
      exportError.textContent = '';
      const image = make('img');
      image.alt = 'Screenshot from ' + date(id) + ' ' + time(id);
      image.onload = () => {
        if (!frame.contains(image)) return;
        stage.style.setProperty('--image-aspect', String(image.naturalWidth / image.naturalHeight));
        jump.disabled = false;
        const controls = window.openrelifeAgentExport?.screenshot(run, id);
        if (controls) exportSlot.append(controls);
      };
      image.onerror = () => {
        if (frame.contains(image)) frame.textContent = 'Screenshot unavailable';
      };
      frame.replaceChildren(image);
      image.src = '/api/frames/' + id + '/image';
    }
    function move(delta) {
      const i = index + delta;
      if (i >= 0 && i < list.length) open(i);
    }
    strip.onkeydown = event => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault(); event.stopPropagation();
      const i = list.indexOf(event.target.dataset.frameId);
      choose(i + (event.key === 'ArrowRight' ? 1 : -1));
      strip.children[index % pageSize].focus();
    };
    filterBy(controls.has('Cited') ? 'Cited' : 'All');
  }

  // A trackpad can keep targeting the element below a newly opened modal.
  // Route the whole gesture to the topmost viewer, including its backdrop.
  document.addEventListener('wheel', event => {
    if (!foreground?.dialog.open) return;
    if (foreground.wheel(event)) event.preventDefault();
    event.stopImmediatePropagation();
  }, {capture:true, passive:false});
  document.addEventListener('keydown', event => foreground?.key(event), true);
  main('agentPanel')?.addEventListener('keydown', event => {
    if (event.key.startsWith('Arrow') && event.target.closest('[data-part="agentVisual"], [data-part="agentEvidence"]')) {
      event.stopPropagation();
    }
  });
  window.openrelifeAgentVisual = { render, clear };
})();
