import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { Cron } from 'croner';
import { expandHome, WORK_DIR } from './config.js';

export const ID_RE = /^[a-z0-9][a-z0-9_-]*$/i;

export function parseJobFile(file, text) {
  const id = path.basename(file, '.md');
  if (!ID_RE.test(id)) throw new Error(`invalid job id "${id}" (letters, digits, - and _ only)`);
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) throw new Error('missing YAML frontmatter');
  const meta = YAML.parse(m[1]) || {};
  const prompt = m[2].trim();
  if (!prompt) throw new Error('empty prompt body');
  if (meta.schedule) new Cron(meta.schedule, { paused: true }); // throws on a bad expression
  const toList = v => (v == null ? [] : Array.isArray(v) ? v.map(String) : String(v).split(',').map(s => s.trim()).filter(Boolean));
  return {
    id,
    file,
    name: meta.name || id,
    description: meta.description || '',
    schedule: meta.schedule || null,
    enabled: meta.enabled !== false,
    cwd: expandHome(meta.cwd) || path.join(WORK_DIR, id),
    model: meta.model || null,
    effort: meta.effort || null,
    permissionMode: meta.permission_mode || 'auto',
    allowedTools: toList(meta.allowed_tools),
    tools: meta.tools == null ? null : toList(meta.tools),
    isolated: meta.isolated === true,
    addDirs: toList(meta.add_dirs).map(expandHome),
    timeoutMinutes: Number(meta.timeout_minutes || 20),
    maxBudgetUsd: meta.max_budget_usd != null ? Number(meta.max_budget_usd) : null,
    catchupHours: Number(meta.catchup_hours ?? 6),
    notify: meta.notify !== false, // browser alert when a run adds findings or fails
    prompt,
  };
}

export function loadJobs(dir) {
  const jobs = new Map();
  const errors = [];
  for (const name of fs.readdirSync(dir).filter(n => n.endsWith('.md')).sort()) {
    const file = path.join(dir, name);
    try {
      const job = parseJobFile(file, fs.readFileSync(file, 'utf8'));
      jobs.set(job.id, job);
    } catch (e) {
      errors.push({ file, error: e.message });
    }
  }
  return { jobs, errors };
}

export function nextRunAt(job, from = new Date()) {
  if (!job.schedule || !job.enabled) return null;
  return new Cron(job.schedule, { paused: true }).nextRun(from);
}
