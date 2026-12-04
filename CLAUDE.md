# ai-notifier

Local app that runs scheduled Claude Code jobs (`claude -p`) and collects their findings in a browser inbox where they can be dismissed or archived.

## Layout

- `src/server.js` — entry point: HTTP API, SSE, static UI, starts scheduler.
- `src/db.js` — SQLite via built-in `node:sqlite` (runs, findings, job state).
- `src/jobs.js` — loads job files (`*.md` with YAML frontmatter) from the jobs dir.
- `src/scheduler.js` — cron scheduling with catch-up for runs missed while asleep.
- `src/runner.js` — spawns `claude -p` for a job with the notifier MCP server attached.
- `src/assistant.js` — "New job / Edit with AI": runs `claude -p` with read-only tools to draft a job file; the user reviews a diff and saves it (validated, conflict-checked against the file it was drafted from).
- `src/mcp-server.js` — stdio MCP server (`ai-notifier`) to post/list/resolve findings. Job runs pass a per-run token (findings belong to the job); other agents use `~/.ai-notifier/api-token` and a `source` (findings belong to `agent:<source>`).
- `public/` — vanilla HTML/JS UI, no build step.
- `examples/jobs/` — sample job files.
- `launchd/` — install/uninstall the LaunchAgent that keeps the server running.

## Runtime data

`AI_NOTIFIER_HOME` (default `~/.ai-notifier`): `jobs/` (real job files, not in git), `notifier.db`, `api-token`, `logs/`, `work/<job>/` (default cwd per job). Port: `AI_NOTIFIER_PORT` (default 4747), bound to 127.0.0.1.

## Conventions

- Node 22+ ESM, minimal dependencies, no build step, no framework.
- Personal job prompts live in `~/.ai-notifier/jobs`, never in the repo.
- State-changing HTTP endpoints require `Content-Type: application/json` and a localhost `Host` header (CSRF/DNS-rebinding guard); keep that when adding endpoints.

## Commands

- `npm install`
- `npm start` — run the server in the foreground.
- `npm test` — unit tests (`node --test`).
- `./launchd/install.sh` / `./launchd/uninstall.sh` — manage the LaunchAgent.
- UI: http://localhost:4747
