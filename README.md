# ai-notifier

Runs scheduled Claude Code jobs on your machine and collects what they find in a local inbox you can dismiss or archive.

- Each job is a markdown file: YAML frontmatter (schedule, model, permissions) plus the prompt.
- Jobs run as your normal `claude -p`: your login, MCP servers, skills and CLAUDE.md.
- Claude reports through a bundled MCP server (`post_finding`, `list_findings`, `resolve_finding`), one finding per item, deduped by key across runs.
- The same MCP server, registered at user scope, lets any Claude Code session post to the inbox.
- UI at http://localhost:4747: inbox, archive, history, jobs with run history, transcripts and "Run now".
- Failed or timed-out runs show up as error findings. Runs missed while the machine slept catch up on wake (within `catchup_hours`).

## Setup

```bash
npm install
mkdir -p ~/.ai-notifier/jobs
cp examples/jobs/smoke-test.md ~/.ai-notifier/jobs/
./launchd/install.sh        # or: npm start
open http://localhost:4747
```

Click **Enable alerts** in the UI for Chrome notifications that stay up until clicked (the tab must be open). For a standalone window: `open -na "Google Chrome" --args --app=http://localhost:4747`.

## MCP server for other agents

```bash
claude mcp add --scope user ai-notifier -- "$(command -v node)" "$PWD/src/mcp-server.js"
```

Outside job runs, findings are grouped under a `source` (default: the session's working directory name) and authenticated with `~/.ai-notifier/api-token`, created on first server start. Job runs override this entry with their own per-run config.

## Job file

`~/.ai-notifier/jobs/<id>.md`:

```markdown
---
name: Morning PR review
description: PRs waiting on my approval
schedule: "30 8 * * 1-5"     # cron, local time; omit for manual-only
model: sonnet                # optional; default is your Claude Code default
effort: medium               # optional
permission_mode: auto        # auto (default) | acceptEdits | dontAsk | plan | bypassPermissions
allowed_tools:               # pre-approved tools; anything that would prompt is denied
  - Bash(gh search prs *)
tools: [Task, WebSearch, WebFetch, Read]  # optional; only these built-in tools exist (WebFetch runs in a subagent, so list Task with it)
isolated: true               # skip your MCP servers, claude.ai connectors, plugins, hooks, CLAUDE.md and skills
add_dirs: [~/code]           # extra directories Claude may access
cwd: ~/code/some-repo        # default ~/.ai-notifier/work/<id>
timeout_minutes: 20
max_budget_usd: 1
catchup_hours: 6
notify: true                 # Chrome alert when a run adds findings or fails
enabled: true
---
The prompt. Say what to check and what makes a separate finding.
```

Files reload automatically when changed. A job that builds a page or report can write it under `~/.ai-notifier/files/` and link it as `http://localhost:4747/files/<path>`; those files are served sandboxed (no scripts, no access to the inbox API). Each run's full stream-json log is in `~/.ai-notifier/logs/`; the run dialog shows the `claude --resume <session>` command to pick a run up interactively.
