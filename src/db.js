import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL,
  trigger TEXT NOT NULL,
  status TEXT NOT NULL,
  token TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  session_id TEXT,
  cost_usd REAL,
  result TEXT,
  error TEXT,
  log_path TEXT
);
CREATE INDEX IF NOT EXISTS runs_job ON runs(job_id, id DESC);

CREATE TABLE IF NOT EXISTS findings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL,
  run_id INTEGER,
  key TEXT,
  severity TEXT NOT NULL DEFAULT 'info',
  title TEXT NOT NULL,
  body TEXT,
  url TEXT,
  status TEXT NOT NULL DEFAULT 'inbox',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  seen_count INTEGER NOT NULL DEFAULT 1,
  resolution TEXT
);
CREATE INDEX IF NOT EXISTS findings_status ON findings(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS findings_job_key ON findings(job_id, key);

CREATE TABLE IF NOT EXISTS job_state (
  job_id TEXT PRIMARY KEY,
  last_tick TEXT NOT NULL
);
`;

const now = () => new Date().toISOString();

export function openDb(file) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  if (!db.prepare(`PRAGMA table_info(findings)`).all().some(c => c.name === 'snoozed_until')) db.exec(`ALTER TABLE findings ADD COLUMN snoozed_until TEXT`);
  // Any run left 'running' belongs to a previous server process that died.
  db.prepare(`UPDATE runs SET status='error', error='server restarted during run', finished_at=? WHERE status='running'`).run(now());
  return new Store(db);
}

export class Store {
  constructor(db) { this.db = db; }

  createRun(jobId, trigger, token) {
    const r = this.db.prepare(`INSERT INTO runs (job_id, trigger, status, token, started_at) VALUES (?, ?, 'running', ?, ?)`)
      .run(jobId, trigger, token, now());
    return Number(r.lastInsertRowid);
  }

  finishRun(id, fields) {
    const { status, session_id = null, cost_usd = null, result = null, error = null, log_path = null } = fields;
    this.db.prepare(`UPDATE runs SET status=?, session_id=?, cost_usd=?, result=?, error=?, log_path=?, finished_at=? WHERE id=?`)
      .run(status, session_id, cost_usd, result, error, log_path, now(), id);
  }

  getRun(id) { return this.db.prepare(`SELECT * FROM runs WHERE id=?`).get(id); }

  runByToken(token) {
    return this.db.prepare(`SELECT * FROM runs WHERE token=? AND status='running'`).get(token);
  }

  listRuns(jobId, limit = 50) {
    const cols = `id, job_id, trigger, status, started_at, finished_at, session_id, cost_usd, result, error, log_path`;
    return jobId
      ? this.db.prepare(`SELECT ${cols} FROM runs WHERE job_id=? ORDER BY id DESC LIMIT ?`).all(jobId, limit)
      : this.db.prepare(`SELECT ${cols} FROM runs ORDER BY id DESC LIMIT ?`).all(limit);
  }

  lastRun(jobId) {
    return this.db.prepare(`SELECT id, status, started_at, finished_at, cost_usd FROM runs WHERE job_id=? ORDER BY id DESC LIMIT 1`).get(jobId);
  }

  // Upserts against an inbox finding with the same job+key; otherwise inserts a new one.
  postFinding(jobId, runId, f) {
    const ts = now();
    if (f.key) {
      const existing = this.db.prepare(`SELECT id FROM findings WHERE job_id=? AND key=? AND status='inbox'`).get(jobId, f.key);
      if (existing) {
        this.db.prepare(`UPDATE findings SET run_id=?, severity=?, title=?, body=?, url=?, updated_at=?, seen_count=seen_count+1 WHERE id=?`)
          .run(runId, f.severity || 'info', f.title, f.body ?? null, f.url ?? null, ts, existing.id);
        return { id: existing.id, created: false };
      }
    }
    const r = this.db.prepare(`INSERT INTO findings (job_id, run_id, key, severity, title, body, url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(jobId, runId, f.key ?? null, f.severity || 'info', f.title, f.body ?? null, f.url ?? null, ts, ts);
    return { id: Number(r.lastInsertRowid), created: true };
  }

  // 'inbox' hides snoozed findings, 'snoozed' lists only them; includeSnoozed returns both.
  listFindings({ status = 'inbox', jobId, includeSnoozed = false, limit = 500 } = {}) {
    const where = ['status = ?'];
    const args = [status === 'snoozed' ? 'inbox' : status];
    if (status === 'snoozed') { where.push('snoozed_until > ?'); args.push(now()); }
    else if (status === 'inbox' && !includeSnoozed) { where.push('(snoozed_until IS NULL OR snoozed_until <= ?)'); args.push(now()); }
    if (jobId) { where.push('job_id = ?'); args.push(jobId); }
    return this.db.prepare(`SELECT * FROM findings WHERE ${where.join(' AND ')} ORDER BY updated_at DESC LIMIT ?`).all(...args, limit);
  }

  getFinding(id) { return this.db.prepare(`SELECT * FROM findings WHERE id=?`).get(id); }

  setFindingStatus(id, status, resolution = null) {
    this.db.prepare(`UPDATE findings SET status=?, resolution=COALESCE(?, resolution), snoozed_until=NULL, updated_at=? WHERE id=?`).run(status, resolution, now(), id);
  }

  snooze(id, until) {
    this.db.prepare(`UPDATE findings SET snoozed_until=? WHERE id=? AND status='inbox'`).run(until, id);
  }

  // Clears expired snoozes and returns the findings that just came back.
  wakeSnoozed(at = now()) {
    const rows = this.db.prepare(`SELECT id, job_id, title FROM findings WHERE status='inbox' AND snoozed_until <= ?`).all(at);
    if (rows.length) this.db.prepare(`UPDATE findings SET snoozed_until=NULL, updated_at=? WHERE status='inbox' AND snoozed_until <= ?`).run(at, at);
    return rows;
  }

  resolveByKey(jobId, key, resolution) {
    const r = this.db.prepare(`UPDATE findings SET status='resolved', resolution=?, updated_at=? WHERE job_id=? AND key=? AND status='inbox'`)
      .run(resolution ?? null, now(), jobId, key);
    return Number(r.changes);
  }

  counts() {
    const rows = this.db.prepare(`SELECT CASE WHEN status='inbox' AND snoozed_until > ? THEN 'snoozed' ELSE status END AS s, COUNT(*) AS n FROM findings GROUP BY s`).all(now());
    return Object.fromEntries(rows.map(r => [r.s, r.n]));
  }

  getLastTick(jobId) { return this.db.prepare(`SELECT last_tick FROM job_state WHERE job_id=?`).get(jobId)?.last_tick; }

  setLastTick(jobId, iso) {
    this.db.prepare(`INSERT INTO job_state (job_id, last_tick) VALUES (?, ?) ON CONFLICT(job_id) DO UPDATE SET last_tick=excluded.last_tick`).run(jobId, iso);
  }
}
