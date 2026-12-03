import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { BASE_URL, DB_PATH, JOBS_DIR, PORT, PUBLIC_DIR, ensureDirs } from './config.js';
import { openDb } from './db.js';
import { loadJobs, nextRunAt } from './jobs.js';
import { Scheduler } from './scheduler.js';
import { Runner } from './runner.js';
import { macNotify } from './notify.js';
import { readTranscript } from './transcript.js';

ensureDirs();
const store = openDb(DB_PATH);
let jobs = new Map();
let jobErrors = [];
const sseClients = new Set();
const newFindingsByRun = new Map();

const log = (...a) => console.log(new Date().toISOString(), ...a);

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
  onFinished: (job, runId, status) => {
    const created = newFindingsByRun.get(runId) || 0;
    newFindingsByRun.delete(runId);
    if (!job.notify) return;
    if (status !== 'ok') macNotify('ai-notifier', `${job.name} ${status === 'timeout' ? 'timed out' : 'failed'}. Open ${BASE_URL}`);
    else if (created > 0) macNotify('ai-notifier', `${job.name}: ${created} new finding${created > 1 ? 's' : ''}. Open ${BASE_URL}`);
  },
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
    running: runner.isRunning(job.id),
    nextRun: nextRunAt(job)?.toISOString() ?? null,
    lastRun: store.lastRun(job.id) ?? null,
  };
}

// ---- HTTP plumbing ----

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const ALLOWED_HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);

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
  const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  const file = path.join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep) || !fs.existsSync(file)) return send(res, 404, { error: 'not found' });
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
}

const FINDING_STATUSES = new Set(['inbox', 'dismissed', 'archived', 'resolved']);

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
    if (!FINDING_STATUSES.has(status)) return send(res, 400, { error: 'bad status' });
    return send(res, 200, store.listFindings({ status, jobId: url.searchParams.get('job') || undefined }));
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

  if (pathname === '/api/reload') {
    reloadJobs();
    return send(res, 200, { jobs: jobs.size, errors: jobErrors });
  }

  // Agent endpoints, authenticated by the per-run token handed to the MCP server.
  if (pathname.startsWith('/api/agent/')) return handleAgent(req, res, pathname, body);

  return send(res, 404, { error: 'not found' });
}

function handleAgent(req, res, pathname, body) {
  const run = store.runByToken(req.headers['x-run-token'] || '');
  if (!run) return send(res, 401, { error: 'unknown or finished run' });

  if (pathname === '/api/agent/findings' && req.method === 'POST') {
    if (!body.title || typeof body.title !== 'string') return send(res, 400, { error: 'title required' });
    const r = store.postFinding(run.job_id, run.id, body);
    if (r.created) newFindingsByRun.set(run.id, (newFindingsByRun.get(run.id) || 0) + 1);
    broadcast({ type: 'findings-changed', created: r.created, jobId: run.job_id });
    return send(res, 200, r);
  }
  if (pathname === '/api/agent/findings' && req.method === 'GET') {
    const rows = store.listFindings({ status: 'inbox', jobId: run.job_id })
      .map(({ id, key, severity, title, url, created_at, updated_at }) => ({ id, key, severity, title, url, created_at, updated_at }));
    return send(res, 200, rows);
  }
  if (pathname === '/api/agent/resolve' && req.method === 'POST') {
    if (!body.key) return send(res, 400, { error: 'key required' });
    const n = store.resolveByKey(run.job_id, body.key, body.reason);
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
    if (req.method === 'GET' && url.pathname === '/api/agent/findings') return handleAgent(req, res, url.pathname, {});
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (req.method === 'GET') return serveStatic(req, res, url.pathname);
    send(res, 404, { error: 'not found' });
  } catch (e) {
    log('[http] error', e);
    if (!res.headersSent) send(res, 500, { error: e.message });
  }
});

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
