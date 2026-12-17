import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { CLAUDE_BIN, JOBS_DIR } from './config.js';
import { ID_RE, parseJobFile } from './jobs.js';
import { childEnv } from './runner.js';
import { messageSteps } from './transcript.js';

const DRAFT_RE = /<job-file\s+id="([^"]*)"\s*>\r?\n?([\s\S]*?)<\/job-file>/;
const TIMEOUT_MS = 10 * 60_000;

function systemPrompt(jobs, target) {
  const list = [...jobs.values()].map(j => `- ${j.id}: ${j.name}${j.schedule ? ` (${j.schedule})` : ' (manual)'}${j.description ? `: ${j.description}` : ''}`).join('\n') || '(none yet)';
  const task = target
    ? `The user wants to change the existing job "${target.id}". Keep the id "${target.id}". Its file as it is now:\n<current-file>\n${target.content}</current-file>`
    : `The user wants a new job. Pick a short id not already taken.`;
  return `You help the user write job files for ai-notifier, a local app that runs Claude Code unattended (claude -p) on a schedule and collects what each run reports in an inbox. You cannot write files: you propose a job file, and the user reviews a diff and saves it.

Job files live in ${JOBS_DIR} (your working directory), one <id>.md per job: YAML frontmatter, then the prompt the job runs. The id is the file name: letters, digits, - and _ only.

Frontmatter fields, all optional:
- name: display name (default: the id)
- description: one line shown in the UI
- schedule: 5-field cron in local time, e.g. "30 8 * * 1-5"; omit for manual-only
- enabled: false pauses the schedule
- model: e.g. haiku, sonnet, opus
- effort: low, medium, high, xhigh or max
- permission_mode: default auto
- allowed_tools: list of permission rules to pre-allow, e.g. "Bash(gh pr list:*)"
- tools: list of the only built-in tools the run gets, e.g. [Task, WebSearch, WebFetch, Read]; WebFetch runs in a subagent, so list Task with it
- isolated: true skips the user's MCP servers, claude.ai connectors, plugins, hooks, CLAUDE.md and skills, which cuts each turn's context; leave it off when the job needs a connector or skill
- add_dirs: extra directories the run may use
- cwd: working directory (default ~/.ai-notifier/work/<id>)
- timeout_minutes: default 20
- max_budget_usd: spend cap per run
- catchup_hours: run a slot missed while the machine slept if it is less than this late (default 6)
- notify: false turns off browser alerts for this job

Every run is already told to report through the ai-notifier MCP tools (list_findings, post_finding with a stable key, resolve_finding) and to post a severity "error" finding when it cannot do the job. The prompt body only needs to say what to check, what is worth reporting, what each finding's key, url, title, severity (action, warn, info) and body should be, and when to resolve earlier findings. Read the existing job files here for the house style.

Existing jobs:
${list}

${task}

Keep replies short. When you have enough to write the file, end your reply with the complete file, not in a code fence:
<job-file id="the-id">
---
...frontmatter...
---
...prompt...
</job-file>
Always give the whole file, never a partial edit. If you need an answer from the user first, ask one question and leave the block out. If the job needs a helper script or anything besides this file, say so; you can only propose the .md file.`;
}

export function extractDraft(text) {
  const m = String(text || '').match(DRAFT_RE);
  if (!m) return null;
  const content = m[2].replace(/^\s*```[a-z]*\n/, '').replace(/\n```\s*$/, '').trim() + '\n';
  return { id: m[1].trim(), content };
}

export function validateDraft(draft) {
  if (!ID_RE.test(draft.id)) return `invalid job id "${draft.id}" (letters, digits, - and _ only)`;
  try {
    parseJobFile(path.join(JOBS_DIR, `${draft.id}.md`), draft.content);
    return null;
  } catch (e) {
    return e.message;
  }
}

export function readJobSource(id) {
  if (!ID_RE.test(id)) return null;
  const file = path.join(JOBS_DIR, `${id}.md`);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}

// Writes atomically; base is the text the user's diff was against (null for a new job).
export function saveJob({ id, content, base }) {
  const draft = { id: String(id || ''), content: String(content || '') };
  const error = validateDraft(draft);
  if (error) return { status: 400, error };
  const current = readJobSource(draft.id);
  if (current !== (base ?? null)) {
    return { status: 409, error: current == null ? 'that job no longer exists' : base == null ? `a job with id "${draft.id}" already exists` : 'the job file changed since this draft was made' };
  }
  const file = path.join(JOBS_DIR, `${draft.id}.md`);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, draft.content);
  fs.renameSync(tmp, file);
  return { status: 200, file };
}

export function buildAssistArgs({ prompt, sessionId, system }) {
  const args = [
    '-p', prompt,
    '--output-format', 'stream-json', '--verbose',
    '--append-system-prompt', system,
    '--tools', 'Read,Glob,Grep',
    '--allowedTools', 'Read,Glob,Grep',
    '--strict-mcp-config',
    '--permission-prompts', 'none',
    '--name', 'ai-notifier: job assistant',
  ];
  if (sessionId) args.push('--resume', sessionId);
  return args;
}

const hideDraft = text => text.replace(DRAFT_RE, '(draft below)').trim();

// Runs one assistant turn. onStep gets transcript steps as they arrive.
export function assist({ prompt, jobId, sessionId, jobs, onStep = () => {}, signal }) {
  const content = jobId ? readJobSource(jobId) : null;
  if (jobId && content == null) return Promise.resolve({ error: 'no such job' });
  const system = systemPrompt(jobs, jobId ? { id: jobId, content } : null);
  fs.mkdirSync(JOBS_DIR, { recursive: true });

  return new Promise(resolve => {
    const child = spawn(CLAUDE_BIN, buildAssistArgs({ prompt, sessionId, system }), { cwd: JOBS_DIR, env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let result = null;
    let session = sessionId || null;
    let stderr = '';
    let spawnError = null;
    const timer = setTimeout(() => child.kill('SIGTERM'), TIMEOUT_MS);
    const abort = () => child.kill('SIGTERM');
    signal?.addEventListener('abort', abort);

    readline.createInterface({ input: child.stdout }).on('line', line => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.session_id) session = msg.session_id;
      if (msg.type === 'result') result = msg;
      for (const s of messageSteps(msg)) onStep(s.kind === 'text' ? { ...s, text: hideDraft(s.text) } : s);
    });
    child.stderr.on('data', d => { stderr += d; });
    child.on('error', e => { spawnError = e; });
    child.on('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      const out = { sessionId: session, cost: result?.total_cost_usd ?? null };
      if (spawnError) return resolve({ ...out, error: `could not start ${CLAUDE_BIN}: ${spawnError.message}` });
      if (!result || result.is_error || code !== 0) {
        return resolve({ ...out, error: [result?.is_error ? result.result : null, `exit ${code}`, stderr.trim().slice(-2000)].filter(Boolean).join('\n') });
      }
      const draft = extractDraft(result.result);
      if (draft && jobId && draft.id !== jobId) draft.id = jobId;
      resolve({ ...out, reply: hideDraft(result.result), draft, draftError: draft ? validateDraft(draft) : null, base: content });
    });
  });
}
