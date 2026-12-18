/* The archive bar always starts Quick. The magnifier affects just the current draft or run. */
(() => {
  const ui = window.openrelifeAgentUI;
  const byId = id => document.getElementById(id);
  const deep = byId('agentDeep');
  const extend = byId('agentExtend');
  ui.searchMode = () => deep.getAttribute('aria-pressed') === 'true' ? 'extended' : 'quick';
  ui.setMode = mode => deep.setAttribute('aria-pressed', String(mode === 'extended'));
  deep.onclick = () => ui.toggleDeep();
  extend.onclick = () => ui.extend();

  ui.renderCoverage = (run, part = byId) => {
    const details = part('agentCoverage');
    const complete = run?.state === 'completed';
    const coverage = run?.coverage;
    if (part === byId) ui.setMode(run?.mode);
    details.hidden = !complete || !coverage;
    part('agentExtend').hidden = !complete || run.mode !== 'quick' || run.external || !run.tool_calls;
    const label = part('agentCoverageText');
    label.textContent = '';
    if (details.hidden) return;
    const items = [];
    function count(n, singular, plural) {
      items.push(n + ' ' + (n === 1 ? singular : plural));
    }
    count(coverage.candidates, 'frame found', 'frames found');
    count(coverage.images, 'image loaded', 'images loaded');
    if (coverage.previous_frames) count(coverage.previous_frames, 'frame from earlier turns', 'frames from earlier turns');
    if (coverage.reused_images) count(coverage.reused_images, 'prior reference', 'prior references');
    if (coverage.pending_ocr) items.push(coverage.pending_ocr + ' OCR pending');
    if (coverage.empty_ocr) items.push(coverage.empty_ocr + ' without text');
    if (coverage.gaps) count(coverage.gaps, 'capture gap', 'capture gaps');
    label.textContent = items.join(' · ');
  };
})();
