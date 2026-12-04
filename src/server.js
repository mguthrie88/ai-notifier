import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { API_TOKEN_PATH, BASE_URL, DB_PATH, FILES_DIR, JOBS_DIR, PORT, PUBLIC_DIR, ensureDirs } from './config.js';
import { openDb } from './db.js';
import { loadJobs, nextRunAt } from './jobs.js';
import { Scheduler } from './scheduler.js';
import { Runner } from './runner.js';
import { readTranscript } from './transcript.js';
import { assist, readJobSource, saveJob } from './assistant.js';

ensureDirs();
const store = openDb(DB_PATH);
let jobs = new Map();
let jobErrors = [];
const sseClients = new Set();

const log = (...a) => console.log(new Date().toISOString(), ...a);

// Shared secret for agents outside job runs; the MCP server reads it from this file.
function loadApiToken() {
  if (fs.existsSync(API_TOKEN_PATH)) return fs.readFileSync(API_TOKEN_PATH, 'utf8').trim();
  const token = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(API_TOKEN_PATH, token + '\n', { mode: 0o600 });
  return token;
}
const API_TOKEN = loadApiToken();
const tokenMatches = t => typeof t === 'string' && t.length === API_TOKEN.length && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(API_TOKEN));
const slug = s => String(s || 'agent').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'agent';

function broadcast(event) {
  const data = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of sseClients) res.write(data);
}

function reloadJobs() {
  ({ jobs, errors: jobErrors } = loadJobs(JOBS_DIR));
  log(`[jobs] loaded ${jobs.size} job(s) from ${JOBS_DIR}${jobErrors.length ? `, ${jobErrors.length} error(s)` : ''}`);
  for (const e of jobErrors) log(`[jobs] ${e.file}: ${e.error}`);
  broadcast({ type: 'jobs-changed' });
}

const runner = new Runner({
  store,
  onEvent: e => { log(`[run] ${e.type} ${e.jobId} #${e.runId}${e.status ? ` ${e.status}` : ''}`); broadcast(e); },
});

function runJob(jobId, trigger) {
  const job = jobs.get(jobId);
  if (!job) return { error: 'no such job' };
  return runner.run(job, trigger);
}

const scheduler = new Scheduler({ store, getJobs: () => jobs, runJob, log });

function jobView(job) {
  return {
    id: job.id,
    name: job.name,
    description: job.description,
    schedule: job.schedule,
    enabled: job.enabled,
    file: job.file,
    cwd: job.cwd,
    model: job.model,
    permissionMode: job.permissionMode,
    notify: job.notify,
    running: runner.isRunning(job.id),
    nextRun: nextRunAt(job)?.toISOString() ?? null,
    lastRun: store.lastRun(job.id) ?? null,
  };
}

// ---- HTTP plumbing ----

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8' };
// Job output is untrusted: an opaque, script-less origin so it can't call the API.
const FILES_CSP = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:";
const ALLOWED_HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`, `ai-notifier.localhost:${PORT}`]);

function send(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 1_000_000) throw new Error('body too large');
  }
  return raw ? JSON.parse(raw) : {};
}

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname === '/favicon.ico' ? 'icon-192.png' : pathname.slice(1);
  serveFile(res, PUBLIC_DIR, rel);
}

function serveFile(res, root, rel, headers = {}) {
  let file = path.join(root, rel);
  if (!file.startsWith(root + path.sep) || !fs.existsSync(file)) return send(res, 404, { error: 'not found' });
  if (fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
  if (!fs.existsSync(file)) return send(res, 404, { error: 'not found' });
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache', ...headers });
  fs.createReadStream(file).pipe(res);
}

const FINDING_STATUSES = new Set(['inbox', 'dismissed', 'archived', 'resolved']);
const MAX_SNOOZE_MS = 30 * 86400_000;

async function handleApi(req, res, url) {
  const { pathname } = url;
  const m = (re) => pathname.match(re);
  let match;

  if (req.method === 'GET' && pathname === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write(': hi\n\n');
    sseClients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    req.on('close', () => { clearInterval(ping); sseClients.delete(res); });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/state') {
    return send(res, 200, { jobs: [...jobs.values()].map(jobView), jobErrors, counts: store.counts(), jobsDir: JOBS_DIR });
  }

  if (req.method === 'GET' && pathname === '/api/findings') {
    const status = url.searchParams.get('status') || 'inbox';
    if (!FINDING_STATUSES.has(status) && status !== 'snoozed') return send(res, 400, { error: 'bad status' });
    return send(res, 200, store.listFindings({ status, jobId: url.searchParams.get('job') || undefined }));
  }

  if (req.method === 'GET' && (match = m(/^\/api\/jobs\/([^/]+)\/source$/))) {
    const content = readJobSource(decodeURIComponent(match[1]));
    return content == null ? send(res, 404, { error: 'not found' }) : send(res, 200, { content });
  }

  if (req.method === 'GET' && pathname === '/api/runs') {
    return send(res, 200, store.listRuns(url.searchParams.get('job') || undefined));
  }

  if (req.method === 'GET' && (match = m(/^\/api\/runs\/(\d+)$/))) {
    const run = store.getRun(Number(match[1]));
    if (!run) return send(res, 404, { error: 'not found' });
    const { token, ...rest } = run;
    return send(res, 200, { ...rest, transcript: readTranscript(run.log_path) });
  }

  // Everything below changes state.
  if (req.method !== 'POST') return send(res, 404, { error: 'not found' });
  if (!(req.headers['content-type'] || '').startsWith('application/json')) return send(res, 415, { error: 'JSON required' });
  const body = await readJson(req);

  if ((match = m(/^\/api\/findings\/(\d+)\/snooze$/))) {
    const until = new Date(body.until);
    const ms = until - Date.now();
    if (!(ms > 0 && ms <= MAX_SNOOZE_MS)) return send(res, 400, { error: 'until must be a time within the next 30 days' });
    const f = store.getFinding(Number(match[1]));
    if (!f || f.status !== 'inbox') return send(res, 404, { error: 'not in inbox' });
    store.snooze(f.id, until.toISOString());
    broadcast({ type: 'findings-changed' });
    return send(res, 200, { ok: true, until: until.toISOString() });
  }

  if ((match = m(/^\/api\/findings\/(\d+)$/))) {
    if (!FINDING_STATUSES.has(body.status)) return send(res, 400, { error: 'bad status' });
    const id = Number(match[1]);
    if (!store.getFinding(id)) return send(res, 404, { error: 'not found' });
    store.setFindingStatus(id, body.status);
    broadcast({ type: 'findings-changed' });
    return send(res, 200, { ok: true });
  }

  if (pathname === '/api/findings/bulk') {
    if (!FINDING_STATUSES.has(body.status) || !Array.isArray(body.ids)) return send(res, 400, { error: 'bad request' });
    for (const id of body.ids) store.setFindingStatus(Number(id), body.status);
    broadcast({ type: 'findings-changed' });
    return send(res, 200, { ok: true });
  }

  if ((match = m(/^\/api\/jobs\/([^/]+)\/run$/))) {
    const r = runJob(decodeURIComponent(match[1]), 'manual');
    return send(res, r.error ? 404 : 200, r);
  }

  // Streams NDJSON: {type:'step'} lines while Claude works, then one {type:'done'}.
  if (pathname === '/api/assist') {
    if (typeof body.prompt !== 'string' || !body.prompt.trim()) return send(res, 400, { error: 'prompt required' });
    if (body.sessionId != null && !/^[0-9a-f-]{36}$/i.test(body.sessionId)) return send(res, 400, { error: 'bad sessionId' });
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' });
    const ac = new AbortController();
    res.on('close', () => { if (!res.writableEnded) ac.abort(); });
    const out = await assist({
      prompt: body.prompt, jobId: body.jobId || null, sessionId: body.sessionId || null, jobs, signal: ac.signal,
      onStep: step => res.write(JSON.stringify({ type: 'step', step }) + '\n'),
    });
    log(`[assist] ${body.jobId || 'new job'}: ${out.error ? 'error' : out.draft ? `draft ${out.draft.id}` : 'reply'}`);
    return res.end(JSON.stringify({ type: 'done', ...out }) + '\n');
  }

  if (pathname === '/api/jobs/save') {
    const r = saveJob(body);
    if (r.error) return send(res, r.status, { error: r.error });
    log(`[jobs] saved ${r.file}`);
    reloadJobs();
    return send(res, 200, { ok: true });
  }

  if (pathname === '/api/reload') {
    reloadJobs();
    return send(res, 200, { jobs: jobs.size, errors: jobErrors });
  }

  // Agent endpoints, authenticated by the per-run token handed to the MCP server.
  if (pathname.startsWith('/api/agent/')) return handleAgent(req, res, pathname, body);

  return send(res, 404, { error: 'not found' });
}

// Callers are either a job run (per-run token) or any other agent (API token plus a source name).
function agentCaller(req, body) {
  const run = req.headers['x-run-token'] ? store.runByToken(req.headers['x-run-token']) : null;
  if (run) return { jobId: run.job_id, runId: run.id };
  if (tokenMatches(req.headers['x-api-token'])) return { jobId: `agent:${slug(body.source)}`, runId: null, agent: true };
  return null;
}

function handleAgent(req, res, pathname, body) {
  const caller = agentCaller(req, body);
  if (!caller) return send(res, 401, { error: 'unknown or finished run, or bad API token' });

  if (pathname === '/api/agent/findings' && req.method === 'POST') {
    if (!body.title || typeof body.title !== 'string') return send(res, 400, { error: 'title required' });
    const r = store.postFinding(caller.jobId, caller.runId, body);
    broadcast({ type: 'findings-changed', created: r.created, jobId: caller.jobId, agent: !!caller.agent });
    return send(res, 200, { ...r, source: caller.jobId });
  }
  if (pathname === '/api/agent/findings' && req.method === 'GET') {
    const rows = store.listFindings({ status: 'inbox', jobId: caller.jobId, includeSnoozed: true })
      .map(({ id, key, severity, title, url, created_at, updated_at }) => ({ id, key, severity, title, url, created_at, updated_at }));
    return send(res, 200, rows);
  }
  if (pathname === '/api/agent/resolve' && req.method === 'POST') {
    if (!body.key) return send(res, 400, { error: 'key required' });
    const n = store.resolveByKey(caller.jobId, body.key, body.reason);
    broadcast({ type: 'findings-changed' });
    return send(res, 200, { resolved: n });
  }
  return send(res, 404, { error: 'not found' });
}

const server = http.createServer(async (req, res) => {
  try {
    if (!ALLOWED_HOSTS.has(req.headers.host)) return send(res, 403, { error: 'bad host' });
    const url = new URL(req.url, BASE_URL);
    // The MCP server's list_findings is a GET; route it through the agent handler.
    if (req.method === 'GET' && url.pathname === '/api/agent/findings') return handleAgent(req, res, url.pathname, { source: url.searchParams.get('source') });
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (req.method === 'GET' && url.pathname.startsWith('/files/')) {
      return serveFile(res, FILES_DIR, decodeURIComponent(url.pathname.slice('/files/'.length)), { 'Content-Security-Policy': FILES_CSP, 'X-Content-Type-Options': 'nosniff' });
    }
    if (req.method === 'GET') return serveStatic(req, res, url.pathname);
    send(res, 404, { error: 'not found' });
  } catch (e) {
    log('[http] error', e);
    if (!res.headersSent) send(res, 500, { error: e.message });
  }
});

function wakeSnoozed() {
  const woke = store.wakeSnoozed();
  if (woke.length) broadcast({ type: 'findings-changed', woke: woke.map(({ job_id, title }) => ({ jobId: job_id, title })) });
}
setInterval(wakeSnoozed, 30_000);

reloadJobs();
let reloadTimer;
fs.watch(JOBS_DIR, () => { clearTimeout(reloadTimer); reloadTimer = setTimeout(reloadJobs, 300); });

server.listen(PORT, '127.0.0.1', () => {
  log(`ai-notifier listening on ${BASE_URL}`);
  scheduler.start();
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { scheduler.stop(); runner.stopAll(); server.close(); process.exit(0); });
}
