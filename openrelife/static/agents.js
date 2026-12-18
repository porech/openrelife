/* Agent commands and app-owned deletion previews. No model output is evaluated. */
(() => {
  const el = id => document.getElementById(id);
  let activeRun, timer, originalTimeline, lastAnswer, lastEvidence;
  let hoverTimer, previewLink;
  let busy = false, stopping = false, completedRun;
  const ui = window.openrelifeAgentUI = { preview: null, exitPreview, confirmSelection };
  const framePreview = document.createElement('div');
  framePreview.id = 'agentFramePreview'; framePreview.className = 'agent-frame-preview';
  framePreview.setAttribute('role', 'tooltip'); framePreview.hidden = true;
  document.body.append(framePreview);

  async function api(path, data, method) {
    const response = await fetch(path, { method: method || (data ? 'POST' : 'GET'),
      headers: { 'Content-Type': 'application/json' }, body: data ? JSON.stringify(data) : undefined });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || `Request failed (${response.status})`);
    return result;
  }
  const size = bytes => `${(bytes / 1e9).toFixed(2)} GB`;
  const date = timestamp => new Date(Number(timestamp) / 1000).toLocaleString();
  function message(error) { el('agentState').textContent = error.message || error; }

  const setup = window.openrelifeAgentSetup(api);
  let runnerBlocked = !!el('agentRunnerUnavailable');
  window.addEventListener('agent-availability', ({ detail: reason }) => {
    runnerBlocked = !!reason;
    let note = el('agentRunnerUnavailable');
    if (reason) {
      if (!note) {
        note = document.createElement('p');
        note.id = 'agentRunnerUnavailable';
        note.setAttribute('role', 'note');
        el('agentQuestionField').before(note);
      }
      note.textContent = reason;
      el('agentStart').setAttribute('aria-describedby', note.id);
    } else {
      note?.remove();
      el('agentStart').removeAttribute('aria-describedby');
    }
    el('agentStart').disabled = runnerBlocked || busy;
    updateDeepControl();
  });
  const panel = el('agentPanel'), inbox = el('agentSessions'), question = el('agentQuestion');
  const live = state => ['queued', 'starting', 'running'].includes(state);
  const names = { queued: 'Queued', starting: 'Starting', running: 'Searching', completed: 'Ready',
    failed: 'Failed', cancelled: 'Stopped', timed_out: 'Timed out', interrupted: 'Interrupted' };
  const sessions = new Map(), dismissed = new Set();
  const reply = el('agentReply'), replyForm = el('agentReplyForm');
  const drafts = new Map();
  let composeRevision = 0;
  for (const field of [question, reply]) field.addEventListener('input', () => composeRevision++);
  const thread = window.openrelifeThread({api, renderPast});
  let replyToEarlier;
  const replyTarget = el('agentReplyTarget');
  function chooseReply(run) {
    replyToEarlier = run?.run_id;
    replyTarget.hidden = !run;
    replyTarget.textContent = run ? 'Replying to “' + run.query.slice(0, 75) + '” ×' : '';
    reply.focus({preventScroll:true});
  }
  replyTarget.onclick = () => chooseReply(null);
  const threadOf = run => run.thread_id || run.run_id;
  const hiddenKey = 'openrelife.hiddenSessions';
  try {
    const ids = JSON.parse(localStorage.getItem(hiddenKey) || '[]');
    if (Array.isArray(ids)) ids.slice(0, 30).forEach(id => dismissed.add(id));
  } catch { /* Still usable with site storage disabled. */ }
  function saveDismissals() {
    // Keep only opaque IDs. Hiding a bubble never deletes its sources or proposal.
    try { localStorage.setItem(hiddenKey, JSON.stringify([...dismissed].slice(-30))); } catch {}
  }
  let selected, viewRevision = 0, draftRevision = 0, inboxRevision = 0, watchCount;
  let polling = false, expanded = false, pendingRefresh = false;
  ui.refreshSessions = refreshSessions;
  ui.extend = () => {
    if (selected?.state === 'completed' && !busy) {
      start(selected.query, 'extended', selected.run_id).catch(message);
    }
  };

  const deepening = new Set();
  function updateDeepControl() {
    const button = el('agentDeep');
    const pending = deepening.has(activeRun);
    const extended = ui.searchMode?.() === 'extended';
    button.disabled = runnerBlocked || busy && (!activeRun || !selected || selected.external || stopping || pending || extended);
    button.setAttribute('aria-busy', String(pending && busy));
    if (!busy) button.title = 'Check more screenshots and nearby moments';
    else if (pending) button.title = 'Requesting deeper checks…';
    else button.title = extended ? 'Deep search is active' : 'Search deeper without restarting';
  }
  ui.toggleDeep = async () => {
    if (el('agentDeep').disabled) return;
    if (!busy) {
      ui.setMode(ui.searchMode() === 'quick' ? 'extended' : 'quick');
      return;
    }
    const runId = activeRun, view = viewRevision;
    deepening.add(runId);
    updateDeepControl();
    try {
      const run = await api('/api/agent/runs/' + runId + '/deepen', {});
      // A Quick poll already in flight must not switch the lens back off.
      inboxRevision++;
      if (view === viewRevision && activeRun === runId && busy && !stopping) renderRun(run);
    } catch (error) {
      if (view === viewRevision && !panel.hidden && busy && !stopping) showToast(error.message, 'error');
    } finally {
      deepening.delete(runId);
      if (activeRun === runId) updateDeepControl();
      refreshSessions();
    }
  };

  function turns(run) {
    return [...sessions.values()].filter(item => threadOf(item) === threadOf(run))
      .sort((a, b) => a.started_at - b.started_at);
  }
  function showTurns() {
    const history = selected ? turns(selected) : [];
    const searching = history.some(item => live(item.state) && item.run_id !== activeRun);
    el('agentDismiss').hidden = !selected || live(selected.state) || Boolean(selected.external) || searching;
    el('agentExtend').disabled = searching;
    replyForm.hidden = !selected || selected.state !== 'completed' || selected.external || searching;
  }
  function showSessions() {
    showTurns();
    const runs = [...sessions.values()].sort((a, b) =>
      Number(live(b.state)) - Number(live(a.state)) || b.started_at - a.started_at);
    const latest = new Map();
    for (const run of runs) {
      if (!latest.has(threadOf(run))) latest.set(threadOf(run), run);
    }
    const cards = [...latest.values()];
    const count = runs.filter(run => live(run.state)).length;
    if (count !== watchCount) {
      watchCount = count;
      window.electronAPI?.watchAgentRuns?.(count > 0);
    }
    const limit = window.innerWidth < 650 ? 1 : window.innerWidth < 960 ? 2 : 3;
    const visible = expanded ? cards : cards.filter(card => !dismissed.has(card.run_id)).slice(0, limit);
    const current = panel.hidden || !sessions.has(activeRun) ? null :
      latest.get(threadOf(sessions.get(activeRun)))?.run_id;
    if (current && sessions.has(current) && !visible.some(run => run.run_id === current)) {
      visible[Math.min(visible.length, limit - 1)] = sessions.get(current);
    }
    const key = JSON.stringify([visible, cards.length, current, expanded]);
    if (key === showSessions.lastKey) return;
    showSessions.lastKey = key;
    const focus = inbox.contains(document.activeElement) ? document.activeElement.dataset.runId : null;
    const dismissFocus = inbox.contains(document.activeElement) ? document.activeElement.dataset.dismissId : null;
    inbox.replaceChildren();
    inbox.hidden = !cards.length;
    inbox.classList.toggle('expanded', expanded);
    for (const run of visible) {
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'agent-session';
      button.dataset.runId = run.run_id; button.dataset.state = run.state;
      button.setAttribute('aria-pressed', String(current === run.run_id));
      const dot = document.createElement('span'), title = document.createElement('span');
      dot.className = 'session-indicator'; dot.setAttribute('aria-hidden', 'true');
      dot.textContent = run.state === 'completed' ? '✓' : run.state === 'queued' ? '◷' : live(run.state) ? '' : '!';
      title.textContent = sessions.get(threadOf(run))?.title || run.title || 'AI search ' + run.run_id.slice(0, 4);
      const status = document.createElement('small'); status.textContent = names[run.state] || run.state;
      button.title = [title.textContent, run.mode === 'extended' ? 'Deep search' : 'Quick search',
        new Date(run.started_at * 1000).toLocaleString()].join(' · ');
      button.append(dot, title, status);
      button.onclick = () => restoreContext(run.run_id, true).catch(message);
      const pill = document.createElement('span'), hide = document.createElement('button');
      pill.className = 'session-pill';
      hide.type = 'button'; hide.className = 'session-dismiss';
      hide.dataset.dismissId = run.run_id;
      hide.title = live(run.state) ? 'Hide bubble and keep searching' : 'Remove conversation';
      hide.setAttribute('aria-label', hide.title + ' · ' + title.textContent);
      hide.textContent = '×';
      hide.onclick = () => dismiss(run.run_id);
      pill.append(button, hide);
      inbox.append(pill);
    }
    if (expanded || cards.length > visible.length) {
      const more = document.createElement('button');
      more.className = 'agent-more'; more.dataset.runId = 'more';
      more.textContent = expanded ? 'Show less' : visible.length ? '+' + (cards.length - visible.length) : 'AI sessions';
      more.setAttribute('aria-expanded', String(expanded));
      more.setAttribute('aria-label', expanded ? 'Show fewer sessions' : 'All AI sessions');
      more.onclick = () => { expanded = !expanded; showSessions(); };
      inbox.append(more);
    }
    if (focus) inbox.querySelector('[data-run-id="' + focus + '"]')?.focus({ preventScroll: true });
    if (dismissFocus) inbox.querySelector('[data-dismiss-id="' + dismissFocus + '"]')?.focus({ preventScroll: true });
  }

  // Fetch just the small inbox until someone is actually reading an answer.
  async function refreshSessions() {
    if (polling) { pendingRefresh = true; return; }
    clearTimeout(timer);
    const revision = inboxRevision;
    polling = true;
    try {
      const { runs } = await api('/api/agent/runs');
      if (revision !== inboxRevision) return;
      const previous = new Map(sessions);
      sessions.clear();
      for (const run of runs) {
        sessions.set(run.run_id, run);
        if (live(previous.get(run.run_id)?.state) && ['completed', 'failed', 'timed_out'].includes(run.state) &&
            (run.run_id !== activeRun || panel.hidden || document.hidden || !document.hasFocus())) {
          window.electronAPI?.notifyAgentFinished?.(run.run_id);
        }
      }
      for (const id of drafts.keys()) if (!sessions.has(id)) drafts.delete(id);
      const before = dismissed.size;
      for (const id of dismissed) if (!sessions.has(id)) dismissed.delete(id);
      if (before !== dismissed.size) saveDismissals();
      showSessions();
      if (activeRun && previous.has(activeRun) && !sessions.has(activeRun)) {
        resetPanel();
        question.value = '';
        message('This search is no longer available.');
      } else if (activeRun && !panel.hidden && busy) {
        const runId = activeRun, view = viewRevision;
        const run = await api('/api/agent/runs/' + runId);
        if (revision === inboxRevision && view === viewRevision && runId === activeRun && !panel.hidden) renderRun(run);
      }
    } catch (error) {
      if (!panel.hidden && busy) message(error);
    } finally {
      polling = false;
      const delay = pendingRefresh ? 0 : watchCount || busy && !panel.hidden ? 1000 : 30000;
      pendingRefresh = false;
      timer = setTimeout(refreshSessions, delay);
    }
  }

  function resetPanel() {
    thread.reset();
    replyTarget.hidden = true;
    replyTarget.textContent = '';
    replyToEarlier = null;
    viewRevision++;
    activeRun = selected = completedRun = lastEvidence = lastAnswer = null;
    stopping = false;
    replyForm.hidden = el('agentTurns').hidden = true;
    reply.value = '';
    reply.disabled = false;
    hideFramePreview();
    window.openrelifeAgentVisual?.clear();
    ui.renderCoverage?.(null);
    panel.dataset.state = 'draft';
    el('agentNew').hidden = el('agentEdit').hidden = el('agentDismiss').hidden = true;
    el('agentQuestionField').hidden = false;
    el('agentActions').hidden = el('agentEstimate').hidden = true;
    el('agentDetails').hidden = true;
    el('agentDetails').open = false;
    delete panel.dataset.runId;
    panel.scrollTop = 0;
    el('agentHeading').textContent = 'Ask your history';
    el('agentAnswer').replaceChildren(); el('agentEvidence').replaceChildren();
    el('agentTrace').textContent = ''; el('agentTraceDownload').hidden = true;
    el('agentTraceDownload').removeAttribute('href');
    message('');
    setRunState(false);
  }

  function setPanelVisible(visible) {
    // Notifications can open the panel over an existing OCR popup or Text dialog.
    if (visible && panel.hidden) {
      closeTextDialog();
      closeTextPopup();
    }
    document.querySelector('.fullscreen-container').inert = visible;
    el('agentBackdrop').hidden = !visible;
    panel.hidden = !visible;
  }

  function browse() {
    thread.remember();
    hideFramePreview();
    setPanelVisible(false);
    expanded = false;
    showSessions();
    document.body.focus({ preventScroll: true });
  }
  function leave() {
    browse();
    window.electronAPI?.hideWindow?.();
  }
  async function openPanel() {
    setPanelVisible(true);
    if (activeRun && selected && !selected.external) { compose(); return; }
    const revision = viewRevision;
    const selections = await loadSelections();
    if (revision !== viewRevision || panel.hidden) return;
    if (!activeRun && !busy && !question.value) {
      const latest = selections.find(item => item.context_available);
      if (latest) return restoreContext(latest.run_id);
    }
    if (!busy && !question.value) question.value = searchInput.value;
    fitQuestion();
    question.focus();
  }
  function askFromSearch() {
    const query = searchInput.value;
    clearTimeout(searchTimeout); resetSearchState(); hidePaletteActions();
    if (!query.trim() && !setup.ready(false, () => openPanel().catch(message))) return;
    if (!query.trim()) { openPanel().catch(message); return; }
    if (busy && !activeRun) return;
    const revision = draftRevision;
    start(query, 'quick', null, revision).catch(message);
  }
  el('agentOpen').onclick = askFromSearch;
  el('agentPaletteAsk').onclick = askFromSearch;
  function compose(value = '') {
    resetPanel();
    expanded = false;
    setPanelVisible(true);
    question.value = value;
    fitQuestion();
    question.focus();
    showSessions();
    loadSelections().catch(message);
  }
  el('agentNew').onclick = () => compose();
  el('agentEdit').onclick = () => compose(selected?.query);
  async function dismiss(id) {
    const run = sessions.get(id);
    if (!run) return;
    let close;
    if (live(run.state)) {
      close = activeRun && sessions.has(activeRun) && threadOf(sessions.get(activeRun)) === threadOf(run);
      dismissed.add(id);
      expanded = false;
    } else {
      try {
        const {removed} = await api('/api/agent/threads/' + id, null, 'DELETE');
        inboxRevision++;
        close = removed.includes(activeRun);
        for (const key of removed) {
          sessions.delete(key); dismissed.delete(key); drafts.delete(key);
        }
        if (!sessions.size) expanded = false;
      } catch (error) {
        showToast(error.message, 'error');
        refreshSessions();
        return;
      }
    }
    saveDismissals();
    if (close) {
      resetPanel();
      question.value = '';
      setPanelVisible(false);
    } else if (activeRun && !panel.hidden) {
      loadSelections().catch(message);
    }
    showSessions();
    refreshSessions();
  }
  el('agentDismiss').onclick = () => dismiss(activeRun);

  function fitReply() {
    reply.style.height = 'auto';
    if (reply.scrollHeight) reply.style.height = reply.scrollHeight + 'px';
    el('agentSendReply').disabled = !reply.value.trim() || reply.disabled;
  }
  reply.addEventListener('input', () => {
    if (activeRun) {
      if (reply.value) drafts.set(activeRun, reply.value);
      else drafts.delete(activeRun);
    }
    fitReply();
  });
  reply.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    event.preventDefault(); event.stopPropagation();
    if (!event.repeat) replyForm.requestSubmit();
  });
  replyForm.onsubmit = event => {
    event.preventDefault();
    if (!replyForm.hidden && !busy && reply.value.trim() && !reply.disabled) {
      start(reply.value, 'quick', null, null, replyToEarlier || activeRun).catch(message);
    }
  };
  function fitQuestion() {
    question.style.height = 'auto';
    if (question.scrollHeight) question.style.height = question.scrollHeight + 'px';
  }
  question.addEventListener('input', fitQuestion);
  window.addEventListener('resize', fitQuestion);
  window.addEventListener('resize', fitReply);
  question.addEventListener('keydown', event => {
    if (!event.isComposing && (event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      if (!event.repeat && !busy) el('agentStart').click();
    }
  });
  el('agentClose').onclick = browse;
  el('agentBackdrop').onclick = browse;
  el('agentLeave').onclick = leave;
  searchInput.addEventListener('input', () => { draftRevision++; });
  searchInput.addEventListener('keydown', event => {
    if (!event.isComposing && (event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault(); event.stopImmediatePropagation();
      if (!event.repeat) askFromSearch();
    }
  }, true);
  el('agentConfigure').onclick = () => window.openrelifeSettings.open('ai', 'agent');
  el('agentStart').onclick = () => {
    const retry = selected && !live(selected.state) && selected.state !== 'completed' ? selected.reply_to : null;
    if (retry && reply.disabled) return;
    if (!busy) start(question.value, ui.searchMode?.() || 'quick', null, null, retry).catch(message);
  };
  function setRunState(running) {
    busy = running;
    const locked = running && !stopping;
    question.disabled = locked;
    el('agentQuestionField').classList.toggle('is-running', locked);
    el('agentQuestionField').setAttribute('aria-busy', String(locked));
    el('agentLeave').hidden = !running;
    updateDeepControl();
    fitQuestion();
    el('agentStart').disabled = runnerBlocked || running;
    el('agentStart').hidden = running;
    el('agentCancel').hidden = !running;
    el('agentCancel').disabled = stopping || !activeRun;
    const stop = el('agentCancel');
    stop.title = stopping ? 'Stopping…' : 'Stop search';
    stop.setAttribute('aria-label', stop.title);
  }
  el('agentCancel').onclick = async () => {
    if (!activeRun || !busy || stopping) return;
    const runId = activeRun, view = viewRevision;
    stopping = true; setRunState(true); question.focus();
    try {
      const run = await api('/api/agent/runs/' + runId, null, 'DELETE');
      if (view === viewRevision && busy) renderRun(run);
      refreshSessions();
    } catch (error) {
      if (view !== viewRevision || !busy) return;
      stopping = false; setRunState(true); message(error);
    }
  };
  async function start(query, mode, sourceRunId = null, submittedRevision = null, replyTo = null) {
    if (!query.trim()) { message('Enter a question'); return; }
    const before = viewRevision, revision = composeRevision;
    if (!setup.ready(true, () => {
      if (before !== viewRevision || revision !== composeRevision || (submittedRevision !== null && submittedRevision !== draftRevision)) return;
      start(query, mode, sourceRunId, submittedRevision, replyTo).catch(message);
    })) return;
    if (runnerBlocked) return;
    if (ui.preview) exitPreview();
    if (replyTo) {
      reply.disabled = true;
      fitReply();
    } else {
      resetPanel();
      setPanelVisible(true);
      panel.dataset.state = 'starting';
      question.value = query;
      ui.setMode?.(mode);
      setRunState(true);
      panel.focus({ preventScroll: true });
    }
    const view = viewRevision, draftOwner = activeRun;
    try {
      const run = await api('/api/agent/runs', { query, mode, source_run_id: sourceRunId, reply_to: replyTo, setup_key: setup.key });
      if (replyTo) drafts.delete(draftOwner);
      if (submittedRevision === draftRevision && searchInput.value === query) {
        searchInput.value = '';
        searchInput.dispatchEvent(new Event('input'));
        hidePaletteActions();
      }
      inboxRevision++;
      sessions.set(run.run_id, { run_id: run.run_id, state: run.state, title: run.title,
        started_at: run.started_at, mode: run.mode, thread_id: run.thread_id });
      if (view === viewRevision) {
        if (replyTo) {
          resetPanel();
          question.value = query;
          if (!panel.hidden) panel.focus({ preventScroll:true });
        }
        activeRun = run.run_id;
        renderRun(run);
        if (replyTo || sourceRunId) await showThread(run, viewRevision);
      }
      showSessions();
      refreshSessions();
    } catch (error) {
      setup.reset();
      if (view !== viewRevision) return;
      if (replyTo) {
        reply.disabled = false;
        fitReply();
        if (!panel.hidden) reply.focus();
        throw error;
      }
      panel.dataset.state = 'draft';
      setRunState(false);
      throw error;
    }
  }
  function hideFramePreview() {
    clearTimeout(hoverTimer);
    if (previewLink) previewLink.removeAttribute('aria-describedby');
    previewLink = null; framePreview.hidden = true; framePreview.replaceChildren();
  }
  function showFramePreview(link, identifier) {
    if (!link.isConnected || el('agentPanel').hidden) return;
    previewLink = link; link.setAttribute('aria-describedby', framePreview.id);
    const image = document.createElement('img'), caption = document.createElement('div');
    image.alt = `Screenshot from ${date(identifier)}`; image.hidden = true;
    caption.textContent = 'Loading preview…';
    framePreview.replaceChildren(image, caption); framePreview.hidden = false;
    // Show previews above the strip when there is room.
    const rect = link.getBoundingClientRect();
    const width = Math.min(340, window.innerWidth - 16), height = 260;
    framePreview.style.width = `${width}px`;
    const left = rect.left + (rect.width - width) / 2;
    framePreview.style.left = `${Math.max(8, Math.min(left, window.innerWidth - width - 8))}px`;
    framePreview.style.top = `${Math.max(8, Math.min(rect.top >= height + 12 ? rect.top - height - 8 : rect.bottom + 8, window.innerHeight - height - 8))}px`;
    image.onload = () => { if (previewLink === link && image.isConnected) { image.hidden = false; caption.textContent = date(identifier); } };
    image.onerror = () => { if (previewLink === link && image.isConnected) caption.textContent = 'Screenshot unavailable'; };
    image.src = `/api/frames/${identifier}/thumbnail`;
  }
  function frameLink(link, identifier) {
    link.href = '#'; link.dataset.frameId = identifier;
    link.onclick = event => { event.preventDefault(); browse(); goToTimestamp(Number(identifier)); };
    link.onmouseenter = () => { hideFramePreview(); hoverTimer = setTimeout(() => showFramePreview(link, identifier), 220); };
    link.onmouseleave = hideFramePreview;
    link.onfocus = () => { hideFramePreview(); showFramePreview(link, identifier); };
    link.onblur = hideFramePreview;
  }
  window.addEventListener('resize', hideFramePreview);
  document.addEventListener('scroll', hideFramePreview, true);
  function renderAnswer(text, run, target = el('agentAnswer')) {
    const allowed = new Set(run.evidence_frame_ids || []);
    if (target === el('agentAnswer')) {
      const key = JSON.stringify([run.run_id, text, [...allowed]]);
      if (key === lastAnswer) return;
      lastAnswer = key;
      hideFramePreview();
    }
    if (!window.marked || !window.DOMPurify) { target.textContent = text; return; }
    // Model output is untrusted. Allow formatting, never images, scripts or arbitrary URLs.
    const fragment = DOMPurify.sanitize(marked.parse(text, { gfm: true, breaks: true }), {
      ALLOWED_TAGS: ['p', 'br', 'strong', 'em', 'del', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
        'ul', 'ol', 'li', 'blockquote', 'code', 'pre', 'hr', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'a'],
      ALLOWED_ATTR: ['href', 'title', 'start', 'align'], ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false,
      ALLOWED_URI_REGEXP: /^openrelife:\/\/frame\/\d{10,17}$/, RETURN_DOM_FRAGMENT: true,
    });
    for (const link of fragment.querySelectorAll('a')) {
      const match = /^openrelife:\/\/frame\/(\d{10,17})$/.exec(link.getAttribute('href') || '');
      if (match && allowed.has(match[1]) && Number.isSafeInteger(Number(match[1]))) frameLink(link, match[1]);
      else link.replaceWith(...link.childNodes);
    }
    target.replaceChildren(fragment);
  }
  function searchProgress(run) {
    if (run.state === 'queued') return 'Waiting for an available search slot…';
    if (run.state === 'starting') return 'Starting…';
    const recent = [...(run.events || [])].reverse().find(e =>
      ['tool_call', 'search_deepened', 'search_steered', 'continued_review'].includes(e.type));
    if (recent?.type === 'search_deepened' && recent.pending_update) return 'Deep search requested…';
    if (recent?.type === 'continued_review') return 'Reviewing the initial findings…';
    if (recent && recent.type !== 'tool_call') return 'Searching deeper…';
    if (!recent) return run.mode === 'extended' ? 'Searching deeper…' : 'Searching…';
    if (recent.tool === 'activity_summary') return 'Estimating time by app…';
    if (recent.tool === 'view_frame') return 'Reviewing screenshot evidence…';
    if (['neighboring_frames', 'find_intervals'].includes(recent.tool)) return 'Checking the timeline…';
    if (recent.tool === 'propose_deletion') return 'Preparing a selection for your review…';
    return 'Looking for evidence in titles and screen text…';
  }
  function renderContent(run, part, running, compact) {
    const mode = run.mode === 'extended' ? 'Deep' : 'Quick';
    const elapsed = run.finished_at && run.started_at ? Math.max(0, Math.round(run.finished_at - run.started_at)) : null;
    const state = running ? searchProgress(run) : run.state === 'completed' ? '' : run.state;
    part('agentState').textContent = [state, run.context_warning && 'Context could not be saved'].filter(Boolean).join(' · ');
    part('agentEstimate').hidden = !compact || !run.foreground_estimate;
    part('agentActions').hidden = !compact;
    part('agentRespond').onclick = () => {
      if (!replyForm.hidden) chooseReply(run.run_id === activeRun ? null : run);
    };
    const ungrounded = run.state === 'completed' && !run.tool_calls && !run.reply_to ? 'No archive tools were used. Check the command’s MCP connection before relying on this answer.\n\n' : '';
    renderAnswer(ungrounded + (run.error ? `${run.answer || ''}\n${run.error}` : run.answer || ''), run, part('agentAnswer'));
    const totals = [mode + ' search'];
    if (run.preset) totals.unshift(window.openrelifeAgentName(run.preset, run.modified_preset));
    if (elapsed !== null) totals.push((elapsed || '<1') + ' s');
    if (run.tool_calls) {
      totals.push(run.tool_calls + (run.tool_calls === 1 ? ' tool call' : ' tool calls'));
      totals.push((run.returned_bytes / 1024).toFixed(0) + ' KB returned to agent');
    } else if (compact && run.reply_to) totals.push('No new archive reads');
    part('agentDetails').hidden = false;
    part('agentTotals').textContent = totals.join(' · ');
    part('agentTrace').textContent = (run.events || []).map(event => {
      if (event.type === 'search_deepened') return 'Deep search requested';
      if (event.type === 'search_steered') return 'Deep instructions sent with ' + event.tool;
      if (event.type === 'continued_review') return 'Continuing with a read-only review';
      if (event.type === 'tool_call') return `${event.tool} ${JSON.stringify(event.arguments)}`;
      if (event.type === 'tool_result') return `→ ${event.tool}: ${event.frame_ids.length} frames, ${event.bytes} bytes, ${event.elapsed_ms} ms`;
      if (event.type === 'tool_error' || event.type === 'run_error') return `ERROR: ${event.error}`;
      if (event.type === 'stderr') return event.text;
      return event.type;
    }).join('\n');
    part('agentTraceDownload').hidden = false; part('agentTraceDownload').href = `/api/agent/runs/${run.run_id}/trace`;
  }
  function renderPast(run, part) {
    renderContent(run, part, false, run.state === 'completed');
    ui.renderCoverage?.(run, part);
    window.openrelifeAgentVisual.render(run, frameLink, hideFramePreview, part);
    const extend = part('agentExtend');
    extend.onclick = () => {
      if (!busy) start(run.query, 'extended', run.run_id).catch(message);
    };
  }
  function renderRun(run) {
    if (run.run_id === completedRun || (activeRun && run.run_id !== activeRun)) return;
    if (run.state === 'purged') {
      resetPanel(); question.value = ''; message('This search is no longer available.'); return;
    }
    // Replacing the progress controls can briefly shrink the scroll range.
    const followEnd = thread.atEnd();
    selected = run;
    panel.dataset.state = run.state;
    panel.dataset.runId = run.run_id;
    const compact = run.state === 'completed' && !run.external;
    el('agentHeading').textContent = run.title || 'Ask your history';
    const prompt = el('agentCurrent').querySelector('.agent-prompt');
    prompt.hidden = !compact;
    prompt.textContent = compact ? run.query : '';
    el('agentNew').hidden = false;
    showTurns();
    el('agentEdit').hidden = !compact;
    el('agentQuestionField').hidden = compact;
    ui.renderCoverage?.(run);
    const running = live(run.state);
    if (!running) { completedRun = run.run_id; stopping = false; }
    setRunState(running);
    if (compact) {
      el('agentStart').hidden = true;
      reply.value = drafts.get(run.run_id) || '';
      reply.disabled = false;
      fitReply();
    }
    renderContent(run, el, running, compact);
    const evidenceKey = JSON.stringify([run.run_id, run.state, run.evidence_frame_ids, run.image_frame_ids, run.visual, lastAnswer]);
    if (lastEvidence !== evidenceKey) {
      lastEvidence = evidenceKey;
      window.openrelifeAgentVisual?.render(run, frameLink, hideFramePreview);
    }
    thread.update(run, followEnd);
    if (!running) loadSelections().catch(message);
  }
  async function loadSelections() {
    const data = await api('/api/agent/selections');
    const target = el('agentSelections'); target.replaceChildren();
    const pending = data.selections.filter(item => item.requires_app_confirmation && item.count);
    for (const selection of pending) {
      const card = document.createElement('div'); card.className = 'agent-selection-card';
      card.dataset.selectionId = selection.selection_id;
      const origin = document.createElement('p'); origin.className = 'agent-selection-origin';
      origin.textContent = selection.context_available ? `Request: ${selection.origin_query}` : 'Original request unavailable — this proposal has no saved context.';
      const description = document.createElement('p'); description.textContent = `${selection.count} frames · ${size(selection.bytes)}\n${selection.reason}`;
      const actions = document.createElement('div'); actions.className = 'agent-selection-actions';
      if (selection.context_available) {
        const context = document.createElement('button'); context.textContent = 'Show request'; context.disabled = busy;
        context.onclick = () => restoreContext(selection.run_id).catch(message); actions.append(context);
      }
      const button = document.createElement('button'); button.textContent = 'Review deletion timeline';
      button.dataset.action = 'review';
      button.onclick = () => preview(selection.selection_id).catch(message);
      const discard = document.createElement('button'); discard.textContent = 'Discard proposal'; discard.disabled = busy;
      discard.onclick = async () => {
        discard.disabled = true;
        try {
          await api(`/api/agent/selections/${selection.selection_id}`, null, 'DELETE');
          if (ui.preview?.selection_id === selection.selection_id) exitPreview();
          await loadSelections();
        } catch (error) { discard.disabled = false; message(error); }
      };
      actions.append(button, discard); card.append(origin, description, actions); target.append(card);
    }
    return pending;
  }
  async function showThread(run, view, resume = false, focusId = run.run_id) {
    if (run.external || (!run.reply_to && !run.source_run_id && sessions.has(run.run_id) && turns(run).length < 2)) return;
    // The inbox contains just 30 recent runs across all conversations.
    let cards;
    try {
      cards = (await api('/api/agent/threads/' + run.run_id)).runs;
    } catch {
      cards = turns(run);
    }
    if (view !== viewRevision || activeRun !== run.run_id || !selected) return;
    if (cards.at(-1)?.run_id !== activeRun) {
      // A notification can precede the inbox refresh after a restart.
      const last = cards.at(-1);
      if (!last || !cards.some(card => card.run_id === activeRun)) return;
      const latest = await api('/api/agent/runs/' + last.run_id);
      if (view !== viewRevision || activeRun !== run.run_id || threadOf(latest) !== threadOf(run)) return;
      activeRun = latest.run_id;
      question.value = latest.query;
      renderRun(latest);
    }
    thread.mount(selected, cards, focusId, resume);
  }
  async function restoreContext(runId, resume = false) {
    if (!/^[a-f0-9]{32}$/.test(runId)) return;
    if (ui.preview) exitPreview();
    clearTimeout(searchTimeout); resetSearchState(); hidePaletteActions();
    resetPanel();
    expanded = false;
    setPanelVisible(true);
    // Notifications and deletion previews can target an older turn. Keep the
    // latest composer, then position the stream at the requested answer.
    const card = sessions.get(runId);
    activeRun = (card && turns(card).at(-1)?.run_id) || runId;
    if (dismissed.delete(runId)) saveDismissals();
    question.value = '';
    message('Opening search…');
    showSessions();
    const view = viewRevision;
    const run = await api('/api/agent/runs/' + activeRun);
    if (view !== viewRevision || run.run_id !== activeRun) return;
    question.value = run.external ? '' : run.query;
    renderRun(run);
    await showThread(run, view, resume, runId);
    if (view !== viewRevision) return;
    if (run.external) message('Restored external MCP activity. The original prompt is kept by its client.');
    if (!panel.hidden) panel.focus({ preventScroll: true });
    refreshSessions();
  }
  async function preview(identifier) {
    hideFramePreview();
    if (ui.preview) exitPreview();
    const selection = await api(`/api/agent/selections/${identifier}`);
    if (!selection.count) throw new Error('This selection is empty');
    originalTimeline = { timestamps: timestamps.slice(), slider: slider.value };
    ui.preview = selection; timestamps = selection.frame_ids.map(Number);
    slider.max = timestamps.length - 1; slider.value = slider.max;
    el('timelinePill').classList.add('delete-mode'); el('deleteControls').style.display = 'flex';
    browse(); el('agentDeletePreview').hidden = false;
    await updateDisplay(timestamps[0]); renderPreview();
  }
  function renderPreview() {
    if (!ui.preview) return;
    const selectedBytes = timestamps.reduce((sum, stamp) => sum + (ui.preview.frame_bytes[String(stamp)] || 0), 0);
    el('agentDeleteSummary').textContent = `${timestamps.length} selected frames · ${size(selectedBytes)} · ${ui.preview.reason}`;
    el('deleteInfo').textContent = `${timestamps.length} selected screenshots to delete`;
    const current = timestamps.length - 1 - Number(slider.value);
    const target = el('agentDeleteThumbs'); target.replaceChildren();
    for (let index = Math.max(0, current - 4); index < Math.min(timestamps.length, current + 5); index++) {
      const timestamp = timestamps[index], button = document.createElement('button');
      if (index === current) button.className = 'current';
      const image = document.createElement('img'); image.src = `/static/${timestamp}.webp`; image.alt = date(timestamp);
      const label = document.createElement('span'); label.textContent = new Date(timestamp / 1000).toLocaleTimeString();
      button.append(image, label); button.onclick = () => {
        slider.value = timestamps.length - 1 - index; updateDisplay(timestamp).then(renderPreview);
      }; target.append(button);
    }
  }
  slider.addEventListener('input', renderPreview);
  el('agentExclude').onclick = () => {
    const index = timestamps.length - 1 - Number(slider.value);
    timestamps.splice(index, 1);
    if (!timestamps.length) { exitPreview(); return; }
    slider.max = timestamps.length - 1; slider.value = Math.max(0, timestamps.length - 1 - Math.min(index, timestamps.length - 1));
    updateDisplay(timestamps[timestamps.length - 1 - Number(slider.value)]).then(renderPreview);
  };
  el('agentResetSelection').onclick = () => {
    timestamps = ui.preview.frame_ids.map(Number); slider.max = timestamps.length - 1; slider.value = slider.max;
    updateDisplay(timestamps[0]).then(renderPreview);
  };
  el('agentExitPreview').onclick = exitPreview;
  function exitPreview() {
    if (!ui.preview) return;
    timestamps = originalTimeline.timestamps; slider.max = timestamps.length - 1; slider.value = originalTimeline.slider;
    ui.preview = null; originalTimeline = null;
    el('timelinePill').classList.remove('delete-mode'); el('deleteControls').style.display = 'none'; el('agentDeletePreview').hidden = true;
    if (timestamps.length) updateDisplay(timestamps[timestamps.length - 1 - Number(slider.value)]);
    syncData();
  }
  async function confirmSelection() {
    if (!confirm(`Permanently delete exactly these ${timestamps.length} selected screenshots and their search data?`)) return;
    const button = el('btnConfirmDelete'); button.disabled = true;
    try {
      const result = await api(`/api/agent/selections/${ui.preview.selection_id}/delete`, {
        digest: ui.preview.digest, frame_ids: timestamps.map(String) });
      if (!result.complete) {
        alert(`Deleted ${result.deleted.length}. ${result.errors.length} errors; ${result.changed.length} changed files were preserved. Reopen the preview to review remaining items.`);
      }
      window.location.reload();
    } catch (error) { alert(error.message); button.disabled = false; }
  }
  document.addEventListener('keydown', event => {
    if (event.isComposing || el('agentIntro').open) return;
    if (event.key === 'Escape') hideFramePreview();
    if (event.key === 'Escape' && expanded) {
      event.preventDefault(); event.stopImmediatePropagation();
      expanded = false; showSessions(); return;
    }
    if (event.key === 'Escape' && !panel.hidden) {
      if (el('settingsModalOverlay').classList.contains('show') || isPaletteOpen() ||
          searchResults.classList.contains('show') || isTextDialogOpen()) return;
      event.preventDefault(); event.stopImmediatePropagation();
      if (busy && !ui.preview) leave(); else browse();
      return;
    }
    if (event.key === 'Escape' && ui.preview) {
      event.preventDefault(); event.stopImmediatePropagation(); exitPreview();
    }
  }, true);
  window.addEventListener('resize', showSessions);
  window.addEventListener('focus', refreshSessions);
  window.electronAPI?.onAgentTick?.(refreshSessions);
  window.electronAPI?.onOpenAgentRun?.(runId => restoreContext(runId).catch(message));
  refreshSessions();
})();
