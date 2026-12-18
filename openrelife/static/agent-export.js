/* App-owned controls only. Agent output is data, never a click or a destination. */
(() => {
  const icons = {
    copy: 'M8 8h12v13H8z M15 5V3H4v13h1',
    save: 'M12 3v12m-5-5 5 5 5-5 M4 16v4h16v-4',
    copied: 'M4 13l5 5L20 6',
    saved: 'M4 13l5 5L20 6',
    unavailable: 'M12 5v9m0 4v1'
  };
  const labels = { answer:'answer as Markdown', visual:'visual as PNG', screenshot:'screenshot as PNG', text:'text' };
  const api = window.electronAPI;
  function clear(byId) {
    const toolbar = byId('agentExports'), suggestions = byId('agentExportSuggestions');
    toolbar.replaceChildren(); suggestions.replaceChildren();
  }
  function control(run, action, target, { host, frameId, proposal } = {}) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'agent-export-button';
    Object.assign(button.dataset, { exportRun:run.run_id, exportAction:action, exportTarget:target });
    if (frameId) button.dataset.exportFrame = frameId;
    if (proposal !== undefined) button.dataset.exportProposal = proposal;
    const label = (action === 'copy' ? 'Copy ' : 'Save ') + labels[target];
    button.setAttribute('aria-label', label);
    button.title = label;
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.setAttribute('viewBox', '0 0 24 24');
    icon.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(icon.namespaceURI, 'path');
    path.setAttribute('d', icons[action]);
    icon.append(path);
    button.append(icon);
    if (proposal !== undefined) button.append(action === 'copy' ? 'Copy' : 'Save');
    let timer;
    function feedback(result, note) {
      clearTimeout(timer);
      path.setAttribute('d', icons[result] || icons[action]);
      button.dataset.result = result;
      button.title = note;
      button.setAttribute('aria-label', note);
      timer = setTimeout(() => {
        delete button.dataset.result;
        button.title = label;
        button.setAttribute('aria-label', label);
        path.setAttribute('d', icons[action]);
      }, 2000);
    }
    button.onclick = async event => {
      if (!event.isTrusted || !button.isConnected || button.disabled) return;
      button.disabled = true;
      const status = button.closest('dialog')?.querySelector('.agent-export-error');
      if (status) status.textContent = '';
      try {
        const png = target === 'visual' ? await window.openrelifeVisualPNG(host) : undefined;
        if (!button.isConnected) return;
        const result = await api.exportAgentContent({ runId:run.run_id, action, target, frameId, proposal, png });
        if (result === 'copied' || result === 'saved') feedback(result, result === 'saved' ? 'Saved' : 'Copied');
        else if (result !== 'cancelled') throw new Error();
      } catch {
        feedback('unavailable', 'Export unavailable');
        if (status) status.textContent = 'Could not export this image.';
        else showToast('Could not export this item. Check that the source is available.', 'error');
      } finally { button.disabled = false; }
    };
    return button;
  }
  function pair(run, target, options) {
    const group = document.createElement('div');
    group.className = 'agent-export-pair';
    group.append(control(run, 'copy', target, options), control(run, 'save', target, options));
    return group;
  }
  function available(run) {
    return api?.exportAgentContent && run.state === 'completed' && !run.external;
  }
  function render(run, host, allowed, inspect, byId) {
    clear(byId);
    const toolbar = byId('agentExports'), suggestions = byId('agentExportSuggestions');
    if (!available(run)) return;
    if (run.answer) toolbar.append(pair(run, host && !host.hidden ? 'visual' : 'answer', {host}));
    for (const [proposal, item] of (run.exports || []).slice(0, 4).entries()) {
      if (!item || !['copy', 'save'].includes(item.action) || !Object.hasOwn(labels, item.target)) continue;
      const row = document.createElement('div');
      row.className = 'agent-export-proposal';
      const label = document.createElement('span');
      if (item.target === 'screenshot') {
        if (!allowed.has(item.frame_id)) continue;
        const preview = document.createElement('button');
        preview.type = 'button';
        preview.title = 'Inspect screenshot';
        preview.onclick = () => inspect(item.frame_id);
        const image = new Image();
        image.src = '/api/frames/' + item.frame_id + '/thumbnail';
        image.alt = 'Inspect screenshot';
        preview.append(image);
        row.append(preview);
        label.textContent = 'PNG · ' + new Date(Number(item.frame_id) / 1000).toLocaleString();
      } else if (item.target === 'text') {
        if (typeof item.text !== 'string' || !item.text) continue;
        label.textContent = item.text;
        label.tabIndex = 0;
      } else if (item.target === 'visual') {
        if (!host) continue;
        label.textContent = 'Visual · PNG';
      } else {
        if (!run.answer) continue;
        label.textContent = 'Answer · Markdown';
      }
      row.append(label);
      // Make the exact target visible before offering the final action.
      if (host && ((item.target === 'visual' && host.hidden) || (item.target === 'answer' && !host.hidden))) {
        const reveal = document.createElement('button');
        reveal.type = 'button';
        reveal.className = 'agent-export-button';
        reveal.textContent = item.target === 'visual' ? 'Show visual' : 'Read text';
        reveal.onclick = () => {
          byId('agentView').querySelector('button').click();
        };
        row.append(reveal);
      } else {
        row.append(control(run, item.action, item.target, {host, frameId:item.frame_id, proposal}));
      }
      suggestions.append(row);
    }
  }
  function screenshot(run, frameId) {
    if (!available(run) || !run.evidence_frame_ids.includes(frameId)) return;
    return pair(run, 'screenshot', {frameId});
  }
  window.openrelifeAgentExport = {clear, render, screenshot};
})();
