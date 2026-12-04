const $ = sel => document.querySelector(sel);
const state = { view: 'inbox', jobs: [], findings: [], focus: 0, counts: {}, snoozeOpen: null };

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const safeUrl = u => (/^https?:\/\//i.test(u || '') ? u : null);

// Minimal markdown: paragraphs, bullet lists, **bold**, `code`, [text](url), bare URLs.
function md(src) {
  const inline = s => esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
    .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank" rel="noopener">$2</a>');
  const out = [];
  let list = null;
  for (const line of String(src || '').split('\n')) {
    const li = line.match(/^\s*[-*]\s+(.*)/);
    if (li) { (list ||= []).push(`<li>${inline(li[1])}</li>`); continue; }
    if (list) { out.push(`<ul>${list.join('')}</ul>`); list = null; }
    if (line.trim()) out.push(`<p>${inline(line)}</p>`);
  }
  if (list) out.push(`<ul>${list.join('')}</ul>`);
  return out.join('');
}

function ago(iso) {
  if (!iso) return '';
  const s = (Date.now() - new Date(iso)) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
const when = iso => (iso ? new Date(iso).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—');

async function api(path, body) {
  const res = await fetch(path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

const jobName = id => state.jobs.find(j => j.id === id)?.name || (id.startsWith('agent:') ? `Agent · ${id.slice(6)}` : id);
const statusForView = { inbox: 'inbox', snoozed: 'snoozed', archived: 'archived', history: null };

const SNOOZES = {
  '1h': () => new Date(Date.now() + 3600_000),
  '2h': () => new Date(Date.now() + 2 * 3600_000),
  tomorrow: () => { const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(8, 0, 0, 0); return d; },
};
const isSnoozed = f => f.status === 'inbox' && f.snoozed_until && new Date(f.snoozed_until) > Date.now();

async function refreshState() {
  const s = await api('/api/state');
  state.jobs = s.jobs;
  state.jobErrors = s.jobErrors;
  state.jobsDir = s.jobsDir;
  state.counts = s.counts;
  $('#count-inbox').textContent = s.counts.inbox || '';
  $('#count-snoozed').textContent = s.counts.snoozed || '';
  $('#count-archived').textContent = '';
  document.title = s.counts.inbox ? `(${s.counts.inbox}) ai-notifier` : 'ai-notifier';
  renderNext();
  if (state.view === 'jobs') renderJobs();
}

function renderNext() {
  const next = state.jobs.filter(j => j.nextRun).sort((a, b) => a.nextRun.localeCompare(b.nextRun))[0];
  if (!next) { $('#hud-next').textContent = ''; return; }
  const ms = Math.max(0, new Date(next.nextRun) - Date.now());
  const h = Math.floor(ms / 3600_000), m = Math.floor(ms / 60_000) % 60, sec = Math.floor(ms / 1000) % 60;
  const t = `${h ? `${h}h ` : ''}${String(m).padStart(2, '0')}m ${String(sec).padStart(2, '0')}s`;
  $('#hud-next').innerHTML = `NEXT ▸ ${esc(next.name)} <b>T−${t}</b>`;
}
setInterval(renderNext, 1000);

async function refreshFindings() {
  if (state.view === 'jobs') return;
  if (state.view === 'history') {
    const [d, r] = await Promise.all([api('/api/findings?status=dismissed'), api('/api/findings?status=resolved')]);
    state.findings = [...d, ...r].sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, 300);
  } else {
    state.findings = await api(`/api/findings?status=${statusForView[state.view]}`);
  }
  state.focus = Math.min(state.focus, Math.max(0, state.findings.length - 1));
  renderFindings();
}

function findingActions(f) {
  if (state.snoozeOpen === f.id) return `<button data-snooze="1h" title="1">1 hour</button><button data-snooze="2h" title="2">2 hours</button><button data-snooze="tomorrow" title="t">Tomorrow 8am</button><button class="ghost" data-snooze-cancel title="Esc">Cancel</button>`;
  if (isSnoozed(f)) return `<button data-act="inbox" title="Back to inbox now (u)">Unsnooze</button><button data-act="dismissed" title="Dismiss (d)">Dismiss</button>`;
  if (f.status === 'inbox') return `<button data-snooze-menu title="Snooze (s)">Snooze</button><button data-act="archived" title="Archive (e)">Archive</button><button data-act="dismissed" title="Dismiss (d)">Dismiss</button>`;
  return `<button data-act="inbox" title="Move back to inbox (u)">Back to inbox</button>`;
}

function renderFinding(f, idx) {
  const link = safeUrl(f.url);
  const title = link ? `<a href="${esc(link)}" target="_blank" rel="noopener">${esc(f.title)}</a>` : esc(f.title);
  const extra = [
    `<span class="pill sev-${esc(f.severity)}">${esc(f.severity)}</span>`,
    `<span>${esc(jobName(f.job_id))}</span>`,
    `<span title="${esc(f.created_at)}">first seen ${ago(f.created_at)}</span>`,
    f.seen_count > 1 ? `<span title="last ${esc(f.updated_at)}">reported ${f.seen_count}×, last ${ago(f.updated_at)}</span>` : '',
    isSnoozed(f) ? `<span class="snoozed">snoozed until ${when(f.snoozed_until)}</span>` : '',
    f.status !== 'inbox' ? `<span>${esc(f.status)}${f.resolution ? `: ${esc(f.resolution)}` : ''}</span>` : '',
    f.run_id ? `<a href="#" data-run="${f.run_id}">run #${f.run_id}</a>` : '',
  ].filter(Boolean).join('');
  return `<div class="finding frame sev-${esc(f.severity)}${idx === state.focus ? ' focused' : ''}" data-id="${f.id}" data-idx="${idx}" tabindex="-1">
    <span class="rail"></span>
    <div class="finding-head"><div class="finding-title">${title}</div><div class="finding-actions">${findingActions(f)}</div></div>
    <div class="meta">${extra}</div>
    ${f.body ? `<div class="body">${md(f.body)}</div>` : ''}
  </div>`;
}

function renderFindings() {
  const box = $('#findings');
  const tb = $('#findings-toolbar');
  if (!state.findings.length) {
    tb.innerHTML = '';
    box.innerHTML = `<div class="empty">${state.view === 'inbox' ? 'Inbox zero. Nothing needs you right now.' : state.view === 'snoozed' ? 'Nothing snoozed.' : 'Nothing here.'}</div>`;
    return;
  }
  tb.innerHTML = state.view === 'inbox'
    ? `<span>${state.findings.length} item${state.findings.length > 1 ? 's' : ''}</span><span class="spacer"></span><span><kbd>j</kbd>/<kbd>k</kbd> move · <kbd>o</kbd> open · <kbd>s</kbd> snooze · <kbd>e</kbd> archive · <kbd>d</kbd> dismiss</span>`
    : `<span>${state.findings.length} item${state.findings.length > 1 ? 's' : ''}</span>`;
  // Group by job, keeping the overall recency order of groups.
  const groups = new Map();
  state.findings.forEach((f, i) => { if (!groups.has(f.job_id)) groups.set(f.job_id, []); groups.get(f.job_id).push([f, i]); });
  box.innerHTML = [...groups].map(([jobId, items]) => `
    <div class="group">
      <div class="group-head"><h3>${esc(jobName(jobId))}</h3><span class="spacer"></span>
        ${state.view === 'inbox' && items.length > 1 ? `<button class="ghost" data-bulk="${esc(jobId)}" data-status="archived">Archive all</button><button class="ghost" data-bulk="${esc(jobId)}" data-status="dismissed">Dismiss all</button>` : ''}
      </div>
      ${items.map(([f, i]) => renderFinding(f, i)).join('')}
    </div>`).join('');
}

async function setStatus(id, status) {
  await api(`/api/findings/${id}`, { status });
  await Promise.all([refreshFindings(), refreshState()]);
}

async function snooze(id, choice) {
  state.snoozeOpen = null;
  await api(`/api/findings/${id}/snooze`, { until: SNOOZES[choice]().toISOString() });
  await Promise.all([refreshFindings(), refreshState()]);
}

function toggleSnoozeMenu(id) {
  state.snoozeOpen = state.snoozeOpen === id ? null : id;
  renderFindings();
}

$('#findings').addEventListener('click', async e => {
  const run = e.target.closest('[data-run]');
  if (run) { e.preventDefault(); return openRun(Number(run.dataset.run)); }
  const card0 = e.target.closest('.finding');
  if (e.target.closest('[data-snooze-menu], [data-snooze-cancel]')) return toggleSnoozeMenu(Number(card0.dataset.id));
  const sn = e.target.closest('[data-snooze]');
  if (sn) return snooze(Number(card0.dataset.id), sn.dataset.snooze);
  const act = e.target.closest('[data-act]');
  if (act) return setStatus(Number(act.closest('.finding').dataset.id), act.dataset.act);
  const bulk = e.target.closest('[data-bulk]');
  if (bulk) {
    const ids = state.findings.filter(f => f.job_id === bulk.dataset.bulk).map(f => f.id);
    await api('/api/findings/bulk', { ids, status: bulk.dataset.status });
    return Promise.all([refreshFindings(), refreshState()]);
  }
  const card = e.target.closest('.finding');
  if (card && !e.target.closest('a')) { state.focus = Number(card.dataset.idx); renderFindings(); }
});

document.addEventListener('keydown', e => {
  if (e.metaKey || e.ctrlKey || e.altKey || document.querySelector('dialog[open]') || state.view === 'jobs') return;
  const f = state.findings[state.focus];
  if (state.snoozeOpen != null) {
    const choice = { 1: '1h', 2: '2h', t: 'tomorrow' }[e.key];
    if (choice) return snooze(state.snoozeOpen, choice);
    if (e.key === 'Escape' || e.key === 's') return toggleSnoozeMenu(state.snoozeOpen);
  }
  const move = d => {
    state.focus = Math.max(0, Math.min(state.findings.length - 1, state.focus + d));
    renderFindings();
    document.querySelector('.finding.focused')?.scrollIntoView({ block: 'nearest' });
  };
  if (e.key === 'j') move(1);
  else if (e.key === 'k') move(-1);
  else if (e.key === 'o' && f && safeUrl(f.url)) window.open(f.url, '_blank', 'noopener');
  else if (e.key === 's' && f && f.status === 'inbox' && !isSnoozed(f)) toggleSnoozeMenu(f.id);
  else if (e.key === 'e' && f && f.status === 'inbox') setStatus(f.id, 'archived');
  else if (e.key === 'd' && f && f.status === 'inbox') setStatus(f.id, 'dismissed');
  else if (e.key === 'u' && f && (f.status !== 'inbox' || isSnoozed(f))) setStatus(f.id, 'inbox');
});

// ---- Jobs ----

const openRuns = new Set();

async function renderJobs() {
  $('#job-errors').innerHTML = (state.jobErrors || []).map(e => `<div class="error-box"><strong>${esc(e.file)}</strong>: ${esc(e.error)}</div>`).join('');
  $('#jobs-hint').innerHTML = `Job files live in <code>${esc(state.jobsDir)}</code> and reload automatically when changed.`;
  if (!state.jobs.length) { $('#jobs').innerHTML = '<div class="empty">No jobs yet.</div>'; return; }
  const runsByJob = {};
  await Promise.all([...openRuns].map(async id => { runsByJob[id] = await api(`/api/runs?job=${encodeURIComponent(id)}`); }));
  $('#jobs').innerHTML = state.jobs.map(j => {
    const last = j.lastRun;
    const lastTxt = j.running ? '<span class="status running">running…</span>'
      : last ? `last <span class="status ${esc(last.status)}">${esc(last.status)}</span> ${ago(last.finished_at || last.started_at)}${last.cost_usd != null ? ` · $${last.cost_usd.toFixed(2)}` : ''}` : 'never run';
    const runs = runsByJob[j.id];
    return `<div class="job frame" data-job="${esc(j.id)}">
      <div class="job-head">
        <h3>${esc(j.name)}</h3>
        <button class="ghost" data-toggle-runs>${openRuns.has(j.id) ? 'Hide runs' : 'Runs'}</button>
        <button data-edit-ai>Edit with AI</button>
        <button class="primary" data-run-now ${j.running ? 'disabled' : ''}>Run now</button>
      </div>
      ${j.description ? `<div class="meta">${esc(j.description)}</div>` : ''}
      <div class="meta">
        <span>${j.schedule ? `<code>${esc(j.schedule)}</code>` : 'manual only'}${j.enabled ? '' : ' · disabled'}</span>
        <span>next ${when(j.nextRun)}</span>
        <span>${lastTxt}</span>
        ${j.model ? `<span>model ${esc(j.model)}</span>` : ''}
        <span>permissions ${esc(j.permissionMode)}</span>
      </div>
      ${runs ? `<div class="runs">${runs.length ? runs.map(r => `
        <div class="run-row" data-run="${r.id}">
          <span>#${r.id}</span><span>${when(r.started_at)}</span><span>${esc(r.trigger)}</span>
          <span class="status ${esc(r.status)}">${esc(r.status)}</span>
          <span class="result">${esc(r.error || r.result || '')}</span>
        </div>`).join('') : '<div class="meta">No runs yet.</div>'}</div>` : ''}
    </div>`;
  }).join('');
}

$('#jobs').addEventListener('click', async e => {
  const jobEl = e.target.closest('[data-job]');
  if (!jobEl) return;
  const id = jobEl.dataset.job;
  if (e.target.closest('[data-run-now]')) {
    e.target.disabled = true;
    await api(`/api/jobs/${encodeURIComponent(id)}/run`, {});
    openRuns.add(id);
    return refreshState();
  }
  if (e.target.closest('[data-edit-ai]')) return openAssist(id);
  if (e.target.closest('[data-toggle-runs]')) {
    openRuns.has(id) ? openRuns.delete(id) : openRuns.add(id);
    return renderJobs();
  }
  const row = e.target.closest('[data-run]');
  if (row) openRun(Number(row.dataset.run));
});

async function openRun(id) {
  const r = await api(`/api/runs/${id}`);
  $('#run-title').textContent = `${jobName(r.job_id)} · run #${r.id}`;
  $('#run-meta').innerHTML = [
    `<span class="status ${esc(r.status)}">${esc(r.status)}</span>`,
    `${esc(r.trigger)}`,
    `started ${when(r.started_at)}`,
    r.finished_at ? `took ${Math.round((new Date(r.finished_at) - new Date(r.started_at)) / 1000)}s` : '',
    r.cost_usd != null ? `$${r.cost_usd.toFixed(4)}` : '',
    r.session_id ? `resume: <code>claude --resume ${esc(r.session_id)}</code>` : '',
  ].filter(Boolean).join(' · ') + (r.error ? `<div class="error-box" style="margin-top:8px;white-space:pre-wrap">${esc(r.error)}</div>` : '');
  $('#run-steps').innerHTML = r.transcript.map(s => `<li class="${esc(s.kind)}">${esc(s.text)}</li>`).join('') || '<li class="system">No transcript.</li>';
  $('#run-dialog').showModal();
}

// ---- Job assistant ----

const assist = { jobId: null, sessionId: null, draft: null, base: null, busy: false, abort: null };

// Line diff via LCS; job files are small.
function lineDiff(a, b) {
  const A = a.split('\n'), B = b.split('\n');
  const dp = Array.from({ length: A.length + 1 }, () => new Uint32Array(B.length + 1));
  for (let i = A.length - 1; i >= 0; i--) for (let j = B.length - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = [];
  let i = 0, j = 0;
  while (i < A.length && j < B.length) {
    if (A[i] === B[j]) { out.push([' ', A[i++]]); j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) out.push(['-', A[i++]]);
    else out.push(['+', B[j++]]);
  }
  while (i < A.length) out.push(['-', A[i++]]);
  while (j < B.length) out.push(['+', B[j++]]);
  return out;
}

function addAssistStep(s) {
  $('#assist-steps').insertAdjacentHTML('beforeend', `<li class="${esc(s.kind)}">${esc(s.text)}</li>`);
  $('#assist-steps').lastElementChild.scrollIntoView({ block: 'nearest' });
}

function setAssistBusy(busy) {
  assist.busy = busy;
  $('#assist-send').disabled = busy;
  $('#assist-save').disabled = busy || !assist.draft || !!assist.draftError;
  $('#assist-send').textContent = busy ? 'Working…' : 'Send';
}

function renderDraft() {
  const d = assist.draft;
  $('#assist-draft').hidden = !d;
  if (!d) return;
  $('#assist-draft-file').innerHTML = `${assist.base == null ? 'New file' : 'Changes to'} <code>${esc(d.id)}.md</code>`;
  $('#assist-draft-error').innerHTML = assist.draftError ? `<div class="error-box">Not valid yet: ${esc(assist.draftError)}</div>` : '';
  const next = d.content.replace(/\n$/, '');
  const lines = assist.base == null ? next.split('\n').map(l => ['+', l]) : lineDiff(assist.base.replace(/\n$/, ''), next);
  $('#assist-diff').innerHTML = lines.map(([op, line]) => `<span class="d${op === '+' ? 'add' : op === '-' ? 'del' : ''}">${esc(op)} ${esc(line)}</span>`).join('');
  setAssistBusy(assist.busy);
}

function openAssist(jobId = null) {
  Object.assign(assist, { jobId, sessionId: null, draft: null, draftError: null, base: null });
  $('#assist-title').textContent = jobId ? `Edit with AI · ${jobName(jobId)}` : 'New job with AI';
  $('#assist-steps').innerHTML = '';
  $('#assist-input').value = '';
  renderDraft();
  setAssistBusy(false);
  $('#assist-dialog').showModal();
  $('#assist-input').focus();
}

async function sendAssist() {
  const prompt = $('#assist-input').value.trim();
  if (!prompt || assist.busy) return;
  $('#assist-input').value = '';
  addAssistStep({ kind: 'user', text: prompt });
  setAssistBusy(true);
  assist.abort = new AbortController();
  try {
    const res = await fetch('/api/assist', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: assist.abort.signal,
      body: JSON.stringify({ prompt, jobId: assist.jobId, sessionId: assist.sessionId }),
    });
    if (!res.ok) throw new Error((await res.json()).error || res.statusText);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += value;
      let k;
      while ((k = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, k);
        buf = buf.slice(k + 1);
        if (line.trim()) onAssistEvent(JSON.parse(line));
      }
    }
  } catch (e) {
    if (e.name !== 'AbortError') addAssistStep({ kind: 'tool-error', text: e.message });
  } finally {
    setAssistBusy(false);
    $('#assist-input').focus();
  }
}

function onAssistEvent(e) {
  if (e.type === 'step') {
    if (e.step.kind !== 'result' && e.step.kind !== 'system') addAssistStep(e.step);
    return;
  }
  if (e.sessionId) assist.sessionId = e.sessionId;
  if (e.error) addAssistStep({ kind: 'tool-error', text: e.error });
  if (e.draft) Object.assign(assist, { draft: e.draft, draftError: e.draftError, base: e.base });
  renderDraft();
  $('#assist-draft').scrollIntoView({ block: 'nearest' });
}

async function saveDraft() {
  $('#assist-save').disabled = true;
  try {
    await api('/api/jobs/save', { id: assist.draft.id, content: assist.draft.content, base: assist.base });
    addAssistStep({ kind: 'result', text: `saved ${assist.draft.id}.md` });
    // Further turns edit the saved file.
    Object.assign(assist, { jobId: assist.draft.id, base: assist.draft.content, draft: null });
    $('#assist-title').textContent = `Edit with AI · ${jobName(assist.jobId)}`;
    renderDraft();
    await refreshState();
  } catch (e) {
    $('#assist-draft-error').innerHTML = `<div class="error-box">${esc(e.message)}</div>`;
    setAssistBusy(false);
  }
}

$('#new-job').addEventListener('click', () => openAssist());
$('#assist-form').addEventListener('submit', e => { e.preventDefault(); sendAssist(); });
$('#assist-input').addEventListener('keydown', e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); sendAssist(); } });
$('#assist-save').addEventListener('click', saveDraft);
$('#assist-close').addEventListener('click', () => $('#assist-dialog').close());
$('#assist-dialog').addEventListener('close', () => assist.abort?.abort());

// ---- Views, live updates, alerts ----

function setView(view) {
  state.view = view;
  state.focus = 0;
  state.snoozeOpen = null;
  document.querySelectorAll('nav button').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  $('#view-findings').hidden = view === 'jobs';
  $('#view-jobs').hidden = view !== 'jobs';
  if (view === 'jobs') renderJobs(); else refreshFindings();
}
document.querySelectorAll('nav button').forEach(b => b.addEventListener('click', () => setView(b.dataset.view)));

// Only the installed app window alerts, so clicking an alert brings back the app rather than a browser tab.
const isApp = matchMedia('(display-mode: standalone)').matches;
const alertsBtn = $('#enable-alerts');
if (isApp && 'Notification' in window && Notification.permission === 'default') {
  alertsBtn.hidden = false;
  alertsBtn.onclick = () => Notification.requestPermission().then(() => { alertsBtn.hidden = true; });
}

// requireInteraction keeps it on screen until clicked.
function desktopAlert(title, body) {
  if (!isApp || !('Notification' in window) || Notification.permission !== 'granted') return;
  const n = new Notification(title, { body, requireInteraction: true, tag: 'ai-notifier' });
  n.onclick = () => { window.focus(); setView('inbox'); n.close(); };
}

const pendingNew = new Map();
function connect() {
  const es = new EventSource('/api/events');
  es.onopen = () => { $('#conn').classList.add('live'); refreshState().then(refreshFindings); };
  es.onerror = () => $('#conn').classList.remove('live');
  es.onmessage = async ev => {
    const e = JSON.parse(ev.data);
    if (e.type === 'findings-changed') {
      if (e.woke?.length) desktopAlert(e.woke.length > 1 ? `${e.woke.length} snoozed items are back` : `Back from snooze: ${e.woke[0].title}`, e.woke.length > 1 ? 'Click to open the inbox' : jobName(e.woke[0].jobId));
      if (e.created && e.agent) desktopAlert(`${jobName(e.jobId)}: new finding`, 'Click to open the inbox');
      else if (e.created) pendingNew.set(e.jobId, (pendingNew.get(e.jobId) || 0) + 1);
      await Promise.all([refreshState(), refreshFindings()]);
    } else if (e.type === 'run-finished') {
      const n = pendingNew.get(e.jobId) || 0;
      pendingNew.delete(e.jobId);
      const alertsOn = state.jobs.find(j => j.id === e.jobId)?.notify !== false;
      if (alertsOn && n) desktopAlert(`${jobName(e.jobId)}: ${n} new finding${n > 1 ? 's' : ''}`, 'Click to open the inbox');
      else if (alertsOn && e.status !== 'ok') desktopAlert(`${jobName(e.jobId)} ${e.status}`, 'Click to see details');
      await refreshState();
      refreshFindings();
    } else {
      await refreshState();
    }
  };
}

await refreshState();
await refreshFindings();
connect();
setInterval(() => { if (state.view !== 'jobs') renderFindings(); }, 60_000);
