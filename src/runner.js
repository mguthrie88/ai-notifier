import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { BASE_URL, CLAUDE_BIN, LOG_DIR, SRC_DIR } from './config.js';

const MCP_SERVER = path.join(SRC_DIR, 'mcp-server.js');

function jobInstructions(job) {
  return `You are running unattended as the scheduled job "${job.name}" (id: ${job.id}) for ai-notifier, a local inbox the user checks for your results. Nobody is watching this session and nobody can answer questions.

Report through the "ai-notifier" MCP tools, not in your final message:
- First call list_findings to see what this job reported on earlier runs that the user has not cleared yet.
- Call post_finding once per distinct item that needs the user's attention, with a stable "key" for that item (for example a PR URL) so a repeat on a later run updates the existing entry instead of duplicating it. Put the most useful link in "url".
- Call resolve_finding for earlier findings that no longer apply.
- If nothing needs attention, post nothing.
- If you cannot do the job (missing access, tool denied, API errors), post one finding with severity "error" explaining what failed.

Finish with a one or two sentence summary of what you checked and found.`;
}

// Claude Code session env from a parent session must not leak into job runs.
export function childEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(CLAUDECODE|CLAUDE_CODE_|CLAUDE_PID|CLAUDE_EFFORT|ATRIUM_|AI_AGENT)/.test(k)) continue;
    env[k] = v;
  }
  return env;
}

export function buildArgs(job, mcpConfig) {
  const args = [
    '-p', job.prompt,
    '--output-format', 'stream-json', '--verbose',
    '--append-system-prompt', jobInstructions(job),
    '--mcp-config', JSON.stringify(mcpConfig),
    '--permission-mode', job.permissionMode,
    '--permission-prompts', 'none',
    '--name', `ai-notifier: ${job.name}`,
    '--allowedTools', ['mcp__ai-notifier', ...job.allowedTools].join(','),
  ];
  if (job.model) args.push('--model', job.model);
  if (job.effort) args.push('--effort', job.effort);
  if (job.maxBudgetUsd != null) args.push('--max-budget-usd', String(job.maxBudgetUsd));
  if (job.tools) args.push('--tools', job.tools.join(','));
  // Skip the user's MCP servers, connectors, plugins, hooks, CLAUDE.md and skills: they cost context on every turn.
  if (job.isolated) args.push('--strict-mcp-config', '--setting-sources', 'project,local', '--disable-slash-commands');
  for (const d of job.addDirs) args.push('--add-dir', d);
  return args;
}

export class Runner {
  constructor({ store, onEvent = () => {}, onFinished = () => {} }) {
    Object.assign(this, { store, onEvent, onFinished });
    this.active = new Map(); // job id -> { runId, child }
  }

  isRunning(jobId) { return this.active.has(jobId); }

  run(job, trigger) {
    if (this.active.has(job.id)) return { skipped: 'already running', runId: this.active.get(job.id).runId };
    const token = crypto.randomBytes(24).toString('hex');
    const runId = this.store.createRun(job.id, trigger, token);
    const logPath = path.join(LOG_DIR, `${job.id}-${runId}.jsonl`);
    const log = fs.createWriteStream(logPath);
    fs.mkdirSync(job.cwd, { recursive: true });

    const mcpConfig = {
      mcpServers: {
        'ai-notifier': {
          command: process.execPath,
          args: [MCP_SERVER],
          env: { AI_NOTIFIER_URL: BASE_URL, AI_NOTIFIER_RUN_TOKEN: token },
        },
      },
    };

    // A run is one short burst of calls, so 5-minute cache writes are cheaper than the default 1-hour ones.
    const env = { ...childEnv(), FORCE_PROMPT_CACHING_5M: '1' };
    const child = spawn(CLAUDE_BIN, buildArgs(job, mcpConfig), { cwd: job.cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    this.active.set(job.id, { runId, child });
    this.onEvent({ type: 'run-started', jobId: job.id, runId, trigger });

    let result = null;
    let sessionId = null;
    let stderr = '';
    let timedOut = false;
    let spawnError = null;

    readline.createInterface({ input: child.stdout }).on('line', line => {
      log.write(line + '\n');
      try {
        const msg = JSON.parse(line);
        if (msg.session_id) sessionId = msg.session_id;
        if (msg.type === 'result') result = msg;
      } catch { /* non-JSON noise */ }
    });
    child.stderr.on('data', d => { stderr += d; log.write(JSON.stringify({ type: 'stderr', text: String(d) }) + '\n'); });
    child.on('error', e => { spawnError = e; });

    const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); }, job.timeoutMinutes * 60_000);

    child.on('close', code => {
      clearTimeout(timer);
      log.end();
      this.active.delete(job.id);
      let status = 'ok';
      let error = null;
      if (spawnError) { status = 'error'; error = `could not start ${CLAUDE_BIN}: ${spawnError.message}`; }
      else if (timedOut) { status = 'timeout'; error = `killed after ${job.timeoutMinutes} minutes`; }
      else if (!result || result.is_error || code !== 0) {
        status = 'error';
        error = [result?.subtype && result.subtype !== 'success' ? result.subtype : null, result?.is_error ? result.result : null, `exit ${code}`, stderr.trim().slice(-2000)]
          .filter(Boolean).join('\n');
      }
      this.store.finishRun(runId, {
        status,
        session_id: sessionId,
        cost_usd: result?.total_cost_usd ?? null,
        result: result?.result ?? null,
        error,
        log_path: logPath,
      });
      if (status !== 'ok') {
        this.store.postFinding(job.id, runId, {
          key: `run-failure:${runId}`,
          severity: 'error',
          title: `Job "${job.name}" ${status === 'timeout' ? 'timed out' : 'failed'}`,
          body: error,
        });
      }
      this.onEvent({ type: 'run-finished', jobId: job.id, runId, status });
      this.onFinished(job, runId, status);
    });

    return { runId };
  }

  stopAll() {
    for (const { child } of this.active.values()) child.kill('SIGTERM');
  }
}
