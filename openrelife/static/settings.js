/* One preferences workspace; drafts stay local until an explicit save. */
(() => {
  const el = id => document.getElementById(id);
  const overlay = el('settingsModalOverlay');
  const dialog = overlay.querySelector('[role="dialog"]');
  const form = el('settingsForm');
  const fields = [...form.querySelectorAll('[data-app-setting]')];
  const descriptions = {
    general: ['General', 'Review keyboard shortcuts and recording preferences.'],
    capture: ['Capture', 'Choose how your screen history is recorded and processed.'],
    storage: ['Storage', 'Manage your archive and how long screenshots are kept.'],
    ai: ['AI & agents', 'Your agent, AI text recognition and MCP, in one place.'],
    privacy: ['Privacy', 'Control what is captured and what can leave this device.'],
    permissions: ['Permissions', 'Manage the macOS access OpenReLife needs.'],
    advanced: ['Advanced', 'Local connection settings and troubleshooting.']
  };
  const modeHelp = {
    aggressive: 'Large batches and short cooldowns. Fastest text availability, highest CPU usage.',
    smart: 'Adapts batches to battery, charging and idle state.',
    on_charge_only: 'Processes the backlog on AC power. No background OCR on battery.',
    eco: 'Tiny batches on AC power when idle or fully charged. Minimum power draw.',
    disabled: 'Text recognition is paused. Screenshots are still captured.'
  };
  let baseline, loading, saving = false, previousFocus, activeSection = 'general', activeAI = 'agent';
  let commandDrafts = {}, previousPreset;
  let storageTimer, storageRequest = false;

  async function api(path, data) {
    const response = await fetch(path, { method: data ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json' }, body: data ? JSON.stringify(data) : undefined });
    const result = await response.json();
    if (!response.ok || result.success === false) throw new Error(result.error || `Request failed (${response.status})`);
    return result;
  }
  function status(text) { el('settingsStatus').textContent = text; }
  const bytes = value => {
    if (!Number.isFinite(value)) return '—';
    const units = ['B','KB','MB','GB','TB']; let size = value, unit = 0;
    while (size >= 1000 && unit < units.length - 1) { size /= 1000; unit++; }
    return `${size.toLocaleString(undefined,{maximumFractionDigits:unit > 1 ? 1 : 0})} ${units[unit]}`;
  };
  function renderStorage(data) {
    const known = Number.isFinite(data.screenshots_bytes), total = data.disk_total_bytes, free = data.disk_free_bytes;
    const partial = data.state === 'partial';
    const size = known ? `${partial ? '≥ ' : ''}${bytes(data.screenshots_bytes)}` : data.scanning ? 'Measuring…' : 'Unavailable';
    el('settingsStorageUsed').textContent = size;
    el('settingsStorageCapacity').textContent = Number.isFinite(total) ? ` / ${bytes(total)}` : '';
    el('settingsStorageFree').textContent = Number.isFinite(free) ? `${bytes(free)} free` : 'Disk space unavailable';
    el('settingsStorageDetailImages').textContent = known ? `${size} · ${data.screenshot_count.toLocaleString()} files` : size;
    el('settingsStorageDetailTotal').textContent = bytes(total); el('settingsStorageDetailFree').textContent = bytes(free);
    const imageShare = known && total > 0 ? Math.min(100,Math.max(0,data.screenshots_bytes / total * 100)) : 0;
    const otherShare = known && total > 0 && Number.isFinite(free) ? Math.max(0,Math.min(100-imageShare,(total-free-data.screenshots_bytes)/total*100)) : 0;
    el('settingsStorageImageFill').style.width = `${imageShare}%`;
    el('settingsStorageOtherFill').style.width = `${otherShare}%`;
    const meter = el('settingsStorageMeter');
    if (known && total > 0) meter.setAttribute('aria-valuenow',imageShare.toFixed(3)); else meter.removeAttribute('aria-valuenow');
    meter.setAttribute('aria-valuetext',`${size} of screenshot files; disk capacity ${bytes(total)}; ${bytes(free)} free${partial ? '; incomplete count' : ''}`);
    el('settingsStorageUpdated').textContent = partial ? 'Some files could not be inspected; the size shown is a lower bound.'
      : data.scanning ? 'Updating the estimate in the background…'
      : data.updated_at ? `Estimated on-disk size · updated ${new Date(data.updated_at*1000).toLocaleTimeString()}.`
      : 'Storage usage is currently unavailable.';
  }
  async function refreshStorage() {
    if (overlay.hidden || storageRequest) return;
    clearTimeout(storageTimer); storageRequest = true;
    let scanning = false;
    try { const data = await api('/api/storage/usage'); scanning = data.scanning; renderStorage(data); }
    catch { renderStorage({state:'error'}); }
    finally { storageRequest = false; if (!overlay.hidden) storageTimer = setTimeout(refreshStorage,scanning ? 2000 : 30000); }
  }
  function updatePermissions(perms) {
    for (const [key,id] of [['screen','settingsPermissionScreen'],['accessibility','settingsPermissionAccessibility']]) {
      const value = perms[key], label = el(id);
      if (!label) continue;
      label.textContent = value === true ? 'Granted' : value === false ? 'Not granted' : 'Unavailable';
      label.classList.toggle('is-granted',value === true); label.classList.toggle('is-missing',value === false);
    }
  }
  function error(text, retry = false) {
    el('settingsError').hidden = !text;
    el('settingsError').querySelector('span').textContent = text;
    el('settingsRetry').hidden = !retry;
  }
  const modifiers = el('viewerModifiers'), shortcutKey = el('viewerKey');
  for (const key of [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', ...Array.from({ length: 11 }, (_, i) => 'F' + (i + 1))]) {
    shortcutKey.add(new Option(key, key));
  }
  function selectedShortcut() {
    return modifiers.value === 'Off' ? 'Off' : modifiers.value + '+' + shortcutKey.value;
  }
  function renderShortcut() {
    const saved = baseline?.shortcut;
    if (!saved) return;
    const draft = selectedShortcut();
    shortcutKey.disabled = draft === 'Off';
    el('viewerConflict').hidden = !saved.unavailable || draft !== saved.key;
    el('viewerConflict').querySelector('span').textContent =
      saved.key + ' is already in use or reserved by Windows. Choose another shortcut or turn it off.';
    const hint = el('viewerShortcutHint');
    hint.hidden = !el('viewerConflict').hidden;
    hint.textContent = draft === 'Off' ? 'Use Show OpenReLife in the tray when the shortcut is off.'
      : draft !== saved.key ? 'Save to check whether this shortcut is available.'
      : 'This shortcut works even when another app is in front.';
  }
  async function applyShortcut(key) {
    const result = await window.electronAPI.setViewerShortcut(key);
    if (result.error) {
      choose('general');
      throw new Error(result.error);
    }
    baseline.shortcut = result;
    renderShortcut();
  }
  el('viewerRetry').onclick = async () => {
    error('');
    el('viewerRetry').disabled = true;
    try { await applyShortcut(baseline.shortcut.key); }
    catch (cause) { error(cause.message); }
    finally { el('viewerRetry').disabled = false; }
  };
  function snapshot() {
    const app = Object.fromEntries(fields.map(input => [input.dataset.appSetting,
      input.type === 'checkbox' ? input.checked : input.value]));
    return { app, agent: { preset: el('agentPreset').value, command: el('agentCommand').value,
      ...(el('agentPreset').value === 'hermes' ? {
        hermes_provider: el('hermesProvider').value.trim(), hermes_model: el('hermesModel').value.trim()
      } : {}),
      timeout_seconds: Number(el('agentTimeout').value) },
      ai: { provider: el('aiProvider').value, api_key: el('aiApiKey').value.trim() } };
  }
  function changes() {
    if (!baseline) return {};
    const current = snapshot();
    const app = Object.fromEntries(Object.entries(current.app).filter(([key,value]) => value !== baseline.app[key]));
    return { app: Object.keys(app).length ? app : null,
      shortcut: baseline.shortcut && selectedShortcut() !== baseline.shortcut.key ? selectedShortcut() : null,
      agent: Object.keys(current.agent).some(key => current.agent[key] !== (baseline.agent[key] ?? '')) ? current.agent : null,
      ai: current.ai.provider !== baseline.ai.provider || current.ai.api_key ? current.ai : null };
  }
  function isDirty() { return Object.values(changes()).some(Boolean); }
  function refresh() {
    renderShortcut();
    el('settingsSave').disabled = !baseline || !!loading || saving || !isDirty();
    el('settingsDiscard').disabled = !baseline || !!loading || saving || !isDirty();
    el('intervalWarning').hidden = Number(el('intervalInput').value) >= 3 || !el('intervalInput').value;
    el('settingsComputeHelp').textContent = modeHelp[el('ocrComputeModeSelect').value] || '';
    if (baseline) {
      const preset = el('agentPreset').value;
      const windows = !!baseline.agent.presets.hermes;
      const hermes = preset === 'hermes';
      const name = { codex:'Codex', claude:'Claude', hermes:'Hermes' }[preset];
      const input = el('agentCommand');
      const isDefault = input.value.trim() === baseline.agent.presets[preset];
      el('agentCommandLabel').textContent = hermes ? 'Hermes executable' : 'Command';
      el('hermesProviderField').hidden = el('hermesModelField').hidden = !hermes;
      el('windowsCommandTrust').hidden = el('agentResolve').hidden = !windows;
      el('agentBrowse').hidden = !windows || !window.electronAPI?.chooseAgentExecutable;
      input.rows = hermes ? 2 : 5;
      el('settingsAgentAvailability').textContent = preset === 'custom'
        ? 'Enter a trusted program and its arguments. Use {mcp_config} for the local MCP configuration.'
        : hermes && (!isDefault || baseline.agent.available.hermes)
        ? 'Leave provider and model blank to use your Hermes defaults. OpenReLife supplies the question.'
        : !isDefault
        ? 'Review your edited command before running it.'
        : baseline.agent.available[preset]
        ? name + ' found on this device.'
        : windows
        ? name + ' was not found. Choose ' + preset + '.exe or install ' + name + ' and restart OpenReLife.'
        : name + ' was not found. Enter the full path to the executable.';
      el('settingsKeyStatus').textContent = el('aiProvider').value !== baseline.ai.provider
        ? 'Enter a key for the new provider.'
        : baseline.ai.api_key ? 'A provider key is saved on this device.' : 'No provider key configured.';
    }
  }
  function choose(section, ai) {
    if (section === 'permissions' && !el('settingsPermissionScreen')) section = 'general';
    if (descriptions[section]) activeSection = section;
    if (['agent','ocr','mcp'].includes(ai)) activeAI = ai;
    const [title,description] = descriptions[activeSection];
    el('settingsTitle').textContent = title; el('settingsDescription').textContent = description;
    overlay.querySelectorAll('[data-settings-pane]').forEach(node => { node.hidden = node.dataset.settingsPane !== activeSection; });
    overlay.querySelectorAll('[data-settings-section]').forEach(button => {
      if (button.dataset.settingsSection === activeSection) button.setAttribute('aria-current','page');
      else button.removeAttribute('aria-current');
    });
    overlay.querySelectorAll('[data-settings-ai-pane]').forEach(node => { node.hidden = node.dataset.settingsAiPane !== activeAI; });
    overlay.querySelectorAll('[data-settings-ai]').forEach(button => button.setAttribute('aria-pressed',String(button.dataset.settingsAi === activeAI)));
    form.scrollTop = 0;
    if (activeSection === 'permissions') pollPermissions();
  }
  function populate() {
    el('viewerShortcutRow').hidden = !!baseline.shortcut;
    el('viewerShortcutEditor').hidden = !baseline.shortcut;
    if (baseline.shortcut) {
      const parts = baseline.shortcut.key.split('+');
      shortcutKey.value = parts.length === 1 ? 'Space' : parts.pop();
      modifiers.value = parts.join('+');
    }
    fields.forEach(input => {
      if (input.type === 'checkbox') input.checked = baseline.app[input.dataset.appSetting];
      else input.value = baseline.app[input.dataset.appSetting];
    });
    if (baseline.agent.presets.hermes && !el('agentPreset').querySelector('[value="hermes"]')) {
      el('agentPreset').add(new Option('Hermes', 'hermes'), el('agentPreset').querySelector('[value="custom"]'));
    }
    el('agentPreset').value = baseline.agent.preset; el('agentCommand').value = baseline.agent.command;
    fillHermes(baseline.agent);
    el('agentTimeout').value = baseline.agent.timeout_seconds;
    el('aiProvider').value = baseline.ai.provider; el('aiApiKey').value = '';
    el('aiApiKey').placeholder = baseline.ai.api_key ? 'Enter a new key to replace the saved key' : 'Enter a provider key';
    previousPreset = baseline.agent.preset; commandDrafts = { [previousPreset]: baseline.agent.command };
    refresh();
  }
  function safety({ocr_safety: guard = {}, ocr_compute_mode: mode}) {
    const lowDisk = guard.disk_free_bytes < guard.minimum_free_bytes;
    const disabled = mode === 'disabled';
    let label = '', reason = '';
    if (disabled) {
      label = 'Text recognition off';
      reason = 'Disabled in Capture settings. Choose a processing mode and save to enable text recognition.';
    } else if (guard.disk_unavailable) {
      label = 'OCR paused · Storage unavailable';
      reason = 'Text recognition will check for available disk space again automatically.';
    } else if (lowDisk) {
      label = 'OCR paused · Low disk space';
      reason = 'Text recognition needs at least 10 GiB of free disk space.';
    } else if (guard.paused) {
      label = 'Text recognition paused';
      reason = guard.reason;
      if (guard.retry_at) {
        const when = new Date(guard.retry_at * 1000);
        const scheduled = when.getTime() > Date.now();
        const time = when.toLocaleTimeString([], {hour:'2-digit', minute:'2-digit', second:'2-digit'});
        label = scheduled ? `OCR paused · Retry at ${time}` : 'OCR · Waiting for recovery';
        reason = guard.last_failure?.includes('timeout=True')
          ? 'The last text recognition worker timed out.' : guard.reason;
        reason += scheduled ? ` Automatic retry at ${time}, subject to your power settings.`
          : ' Automatic retry is due. Recognition resumes after a successful batch when power settings allow.';
      }
    }
    if (el('ocrNoticeLabel').textContent !== label) el('ocrNoticeLabel').textContent = label;
    el('ocrNoticeOpen').title = reason ? reason + ' Open Capture settings.' : '';
    el('ocrNotice').hidden = !label;
    el('ocrSafetyWarning').hidden = !label;
    el('ocrSafetyReason').textContent = reason;
    el('ocrSafetyResume').hidden = !guard.paused || disabled;
    el('ocrSafetyResume').disabled = lowDisk;
  }
  let safetyRequest = 0;
  async function refreshSafety() {
    const request = ++safetyRequest;
    try {
      const data = await api('/api/settings/ocr-compute-mode');
      if (request === safetyRequest) safety(data);
    } catch { /* Keep the last warning until the backend reports recovery. */ }
  }
  el('ocrNoticeOpen').onclick = () => { hidePaletteActions(); open('capture'); };
  refreshSafety();
  window.addEventListener('focus', refreshSafety);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshSafety(); });
  setInterval(() => { if (!document.hidden) refreshSafety(); }, 15000);
  function load() {
    if (loading) return loading;
    el('settingsFields').disabled = true; error(''); status('Loading settings…');
    loading = Promise.all([api('/api/settings'),api('/api/agent/settings'),api('/api/config'),
      window.electronAPI?.getViewerShortcut?.()]).then(([app,agent,ai,shortcut]) => {
      baseline = { app: Object.fromEntries(fields.map(input => [input.dataset.appSetting,
        input.type === 'checkbox' ? !!app[input.dataset.appSetting] : String(app[input.dataset.appSetting])])), agent, ai, shortcut };
      el('ocrEngineSection').hidden = !app.apple_vision_available;
      safety(app);
      el('settingsStoragePath').textContent = app.storage_path;
      const format = el('agentMcpFormat');
      const windows = !!agent.presets.hermes;
      format.options[0].textContent = windows ? 'PowerShell' : 'Terminal';
      if (windows && !format.querySelector('[value="cmd"]')) format.add(new Option('Command Prompt (cmd.exe)', 'cmd'));
      format.value = windows ? 'json' : 'shell';
      renderMcp();
      el('settingsVersion').textContent = `OpenReLife · ${app.version}`;
      const cleanup = app.cleanup || {};
      el('settingsCleanupStatus').textContent = cleanup.state === 'running' ? 'Retention cleanup is running.'
        : cleanup.state === 'failed' || cleanup.state === 'completed_with_errors' ? 'The latest cleanup reported errors. Some expired files may remain.' : '';
      populate(); status('All changes saved'); el('settingsFields').disabled = false;
    }).catch(cause => { error(`Could not load settings: ${cause.message}`,true); status('Settings unavailable'); })
      .finally(() => { loading = null; refresh(); });
    refresh(); return loading;
  }
  async function open(section = activeSection, ai) {
    const alreadyOpen = !overlay.hidden;
    if (!alreadyOpen) previousFocus = document.activeElement;
    overlay.hidden = false; overlay.classList.add('show'); choose(section,ai);
    refreshStorage();
    if (!alreadyOpen) dialog.focus({ preventScroll:true });
    if (!baseline || (!alreadyOpen && !isDirty())) await load();
    else refresh();
  }
  function close() {
    if (saving) return;
    overlay.classList.remove('show'); overlay.hidden = true;
    clearTimeout(storageTimer);
    el('aiApiKey').value = ''; refresh();
    if (previousFocus?.isConnected && !previousFocus.closest('[hidden]')) previousFocus.focus({ preventScroll:true });
    window.dispatchEvent(new Event('settings-closed'));
  }
  function invalid(input, message) {
    const pane = input.closest('[data-settings-pane]'), aiPane = input.closest('[data-settings-ai-pane]');
    choose(pane.dataset.settingsPane,aiPane?.dataset.settingsAiPane);
    input.focus(); throw new Error(message);
  }
  function validate(pending) {
    for (const input of fields) {
      if (input.type === 'number' && !input.checkValidity()) invalid(input,`Enter a valid ${input.closest('label').childNodes[0].textContent.trim().toLowerCase()}.`);
    }
    if (pending.agent) {
      if (!pending.agent.command.trim() || pending.agent.command.length > 10000) invalid(el('agentCommand'),'Enter a command of at most 10,000 characters.');
      if (!el('agentTimeout').checkValidity()) invalid(el('agentTimeout'),'The timeout must be between 10 and 1800 seconds.');
    }
    if (pending.ai && !pending.ai.api_key) invalid(el('aiApiKey'),'Enter a key for the new AI OCR provider.');
  }
  async function save() {
    if (!baseline || saving || loading) return;
    const pending = changes();
    try { validate(pending); } catch (cause) { error(cause.message); return; }
    if (!Object.values(pending).some(Boolean)) return;
    saving = true; error(''); status('Saving changes…'); refresh(); el('settingsFields').disabled = true;
    el('settingsClose').disabled = true;
    let savedAny = false, restart = false;
    try {
      // Save only dirty domains. A later failure keeps the remaining draft and
      // reports partial progress; it never silently retries an uncertain write.
      if (pending.shortcut) {
        await applyShortcut(pending.shortcut);
        savedAny = true;
      }
      if (pending.agent) {
        baseline.agent = await api('/api/agent/settings',pending.agent);
        window.dispatchEvent(new Event('agent-command-saved'));
        savedAny = true;
        if ('runner_reason' in baseline.agent) {
          el('agentCommand').value = baseline.agent.command;
          if (baseline.agent.preset === 'hermes') fillHermes(baseline.agent);
          commandDrafts[baseline.agent.preset] = baseline.agent.command;
          window.dispatchEvent(new CustomEvent('agent-availability', { detail: baseline.agent.runner_reason }));
        }
      }
      if (pending.ai) {
        await api('/api/config',pending.ai); baseline.ai = { provider:pending.ai.provider,api_key:'***' };
        el('aiApiKey').value = ''; savedAny = true;
      }
      if (pending.app) {
        const result = await api('/api/settings',pending.app); restart = !!result.restart_required;
        Object.assign(baseline.app,pending.app); savedAny = true;
        refreshSafety();
      }
      status(restart ? 'Saved · restart OpenReLife to apply the new port' : 'All changes saved');
    } catch (cause) {
      error(`${savedAny ? 'Some changes were saved. The remaining edits are still here. ' : ''}${cause.message}`);
      status('Review the remaining changes');
    } finally { saving = false; el('settingsClose').disabled = false; el('settingsFields').disabled = false; refresh(); }
  }
  el('settingsClose').onclick = close; el('settingsSave').onclick = save;
  el('settingsRetry').onclick = load;
  el('settingsDiscard').onclick = () => { populate(); error(''); status('Changes discarded'); };
  overlay.addEventListener('click',event => {
    if (event.target === overlay) close();
    const button = event.target.closest('button'); if (!button) return;
    if (button.dataset.settingsSection) choose(button.dataset.settingsSection);
    if (button.dataset.settingsAi) choose('ai',button.dataset.settingsAi);
    if (button.dataset.settingsLink) choose(button.dataset.settingsLink,button.dataset.aiLink);
    if (button.dataset.settingsPermission) {
      api('/api/open-settings',{which:button.dataset.settingsPermission}).then(() => {
        window.electronAPI?.hideWindow();
      }).catch(cause => error(cause.message));
    }
  });
  function renderMcp() {
    const agent = baseline.agent;
    const type = el('agentMcpFormat').value;
    const [command, ...args] = agent.mcp_command || [];
    const json = type === 'json';
    el('agentMcpCommand').textContent = json
      ? JSON.stringify({mcpServers:{openrelife:{command, args}}}, null, 2)
      : type === 'cmd' ? agent.mcp_cmd_command : agent.mcp_shell_command;
    el('agentMcpHelp').textContent = json
      ? 'Add this server to the MCP configuration of your client. Keep command and args separate.'
      : 'Paste into ' + el('agentMcpFormat').selectedOptions[0].textContent + '. The server waits for MCP requests. Press Ctrl+C to stop it.';
    el('settingsCopyMcp').textContent = json ? 'Copy JSON' : 'Copy command';
  }
  el('agentMcpFormat').onchange = renderMcp;
  function fillHermes(agent) {
    el('hermesProvider').value = agent.hermes_provider || '';
    el('hermesModel').value = agent.hermes_model || '';
  }
  el('agentResolve').onclick = async () => {
    const draft = snapshot().agent;
    const current = () => !overlay.hidden && JSON.stringify(draft) === JSON.stringify(snapshot().agent);
    try {
      const resolved = await api('/api/agent/resolve', draft);
      if (!current()) return;
      if (draft.preset === 'hermes') fillHermes(resolved);
      el('agentCommand').value = resolved.command;
      el('agentCommand').dispatchEvent(new Event('input', { bubbles:true }));
      status(isDirty() ? 'Path found. Save to use this command.' : 'This command already uses the full path.');
    } catch (reason) { if (current()) error(reason.message); }
  };
  el('agentBrowse').onclick = async () => {
    const preset = el('agentPreset').value;
    const input = el('agentCommand');
    try {
      const file = await window.electronAPI.chooseAgentExecutable();
      if (!file || preset !== el('agentPreset').value || overlay.hidden) return;
      const previous = input.value.trim();
      const legacyPath = preset === 'hermes' && previous.toLowerCase().endsWith('hermes.exe');
      const suffix = legacyPath ? '' : previous.replace(/^(?:"[^"]*"|\S+)/, '');
      input.value = '"' + file + '"' + suffix;
      input.dispatchEvent(new Event('input', { bubbles:true }));
      input.focus();
    } catch { error('Could not open the file picker. Enter the full path instead.'); }
  };
  for (const id of ['agentCommand', 'hermesProvider', 'hermesModel']) {
    el(id).addEventListener('input', () => error(''));
  }
  el('agentPreset').addEventListener('change',() => {
    error('');
    commandDrafts[previousPreset] = el('agentCommand').value;
    previousPreset = el('agentPreset').value;
    el('agentCommand').value = commandDrafts[previousPreset] ?? baseline.agent.presets[previousPreset];
  });
  form.addEventListener('input',() => { refresh(); status(isDirty() ? 'Unsaved changes' : 'All changes saved'); });
  form.addEventListener('change',() => { refresh(); status(isDirty() ? 'Unsaved changes' : 'All changes saved'); });
  form.addEventListener('submit',event => { event.preventDefault(); save(); });
  el('settingsCopyMcp').onclick = () => navigator.clipboard.writeText(el('agentMcpCommand').textContent)
    .then(() => status(el('agentMcpFormat').value === 'json' ? 'MCP configuration copied' : 'MCP command copied')).catch(() => error('Could not copy the command. Select and copy the command above.'));
  el('ocrSafetyResume').onclick = async () => {
    if (isDirty()) { error('Save or discard your changes before resuming text recognition.'); return; }
    if (el('ocrComputeModeSelect').value === 'disabled') { error('Choose and save an enabled processing mode before resuming.'); return; }
    try {
      await api('/api/settings/ocr-compute-mode',{ocr_compute_mode:el('ocrComputeModeSelect').value});
      await refreshSafety(); status('Text recognition resumed');
    } catch (cause) { error(cause.message); }
  };
  document.addEventListener('keydown',event => {
    if (event.isComposing) return;
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key === ',') {
      event.preventDefault(); event.stopImmediatePropagation();
      if (event.repeat) return;
      if (el('agentIntro')?.open) el('agentIntroSettings').click();
      else { hidePaletteActions(); open(); }
      return;
    }
    if (overlay.hidden || event.isComposing) return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); close(); return; }
    if (event.key === 'Tab') {
      const focusable = [...overlay.querySelectorAll('button,input,select,textarea,summary')]
        .filter(node => !node.matches(':disabled') && !node.closest('[hidden]') && node.getClientRects().length);
      const first = focusable[0], last = focusable.at(-1);
      if (document.activeElement === dialog) {
        event.preventDefault();
        (event.shiftKey ? last : overlay.querySelector('[aria-current="page"]'))?.focus();
        return;
      }
      if (first && ((event.shiftKey && document.activeElement === first) || (!event.shiftKey && document.activeElement === last))) {
        event.preventDefault(); (event.shiftKey ? last : first).focus();
      }
    }
  },true);
  window.openrelifeSettings = { open,close,save,updatePermissions };
  // The classic viewer links here rather than retaining another AI settings UI.
  const target = new URLSearchParams(location.search).get('settings');
  if (target === 'ai-ocr') open('ai','ocr');
})();
