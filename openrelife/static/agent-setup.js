/* One local review per command. Checking availability never starts the CLI. */
window.openrelifeAgentName = (preset, modified) => {
  const name = { codex:'Codex', claude:'Claude', hermes:'Hermes', custom:'Custom command' }[preset];
  return modified ? name + ' (edited)' : name;
};
window.openrelifeAgentSetup = api => {
  const el = id => document.getElementById(id);
  const dialog = el('agentIntro'), accept = el('agentIntroAccept');
  const status = el('agentIntroStatus'), settings = el('agentIntroSettings');
  let key, pending;
  function reset() { key = undefined; }
  window.addEventListener('agent-command-saved', reset);
  function close() {
    pending = null;
    dialog.close();
  }
  el('agentIntroClose').onclick = close;
  dialog.addEventListener('cancel', event => { event.preventDefault(); close(); });
  dialog.addEventListener('keydown', event => {
    event.stopPropagation();
    if (event.key === 'Escape' && !event.isComposing) {
      event.preventDefault();
      close();
    }
  });
  dialog.onclick = event => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right ||
        event.clientY < rect.top || event.clientY > rect.bottom) close();
  };
  settings.onclick = () => {
    const current = pending;
    close();
    window.addEventListener('settings-closed', () => review(current, true), { once:true });
    window.openrelifeSettings.open('ai', 'agent');
  };
  function resume(current, approved) {
    key = approved;
    window.dispatchEvent(new CustomEvent('agent-availability', { detail:null }));
    close();
    current.proceed();
  }
  function show(current, setup) {
    const name = window.openrelifeAgentName(setup.preset, setup.modified);
    el('agentIntroTitle').textContent = setup.reason ? 'Set up Ask AI' : 'Ask AI · ' + name;
    status.textContent = setup.reason || (setup.modified || setup.preset === 'custom'
      ? 'Review the command in Settings. Only run a command you trust.' : '');
    if (setup.hermes_profile) {
      status.textContent = 'OpenReLife will give this Hermes command the selected provider credentials and a temporary configuration for OpenReLife search tools.';
    }
    status.hidden = !status.textContent;
    el('agentIntroTrust').hidden = !setup.windows && setup.preset !== 'hermes';
    settings.textContent = setup.reason ? 'Open settings' : 'Change agent';
    accept.hidden = !!setup.reason;
    accept.textContent = current.sending ? 'Start search' : 'Continue';
    accept.disabled = false;
    accept.onclick = async () => {
      accept.disabled = true;
      try {
        const saved = await api('/api/agent/setup', { key:setup.key });
        if (pending === current && saved.reviewed && saved.key === setup.key) resume(current, saved.key);
      } catch (error) {
        if (pending === current) show(current, { reason:error.message });
      }
    };
    if (!dialog.open) dialog.showModal();
  }
  async function review(current, fromSettings = false) {
    if (pending) return;
    pending = current;
    try {
      const setup = await api('/api/agent/setup');
      if (pending !== current) return;
      if (!fromSettings && setup.key && setup.reviewed && !setup.reason) resume(current, setup.key);
      else show(current, setup);
    } catch (error) {
      if (pending === current) show(current, { reason:error.message });
    }
  }
  return {
    reset,
    get key() { return key; },
    ready(sending, proceed) {
      if (key) return true;
      review({ sending, proceed });
      return false;
    }
  };
};
