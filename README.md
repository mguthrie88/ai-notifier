# ai-notifier

Runs scheduled Claude Code jobs on your machine and collects what they find in a local inbox you can dismiss or archive.

- Each job is a markdown file: YAML frontmatter (schedule, model, permissions) plus the prompt.
- Jobs run as your normal `claude -p`: your login, MCP servers, skills and CLAUDE.md.
- Claude reports through a bundled MCP server (`post_finding`, `list_findings`, `resolve_finding`), one finding per item, deduped by key across runs.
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

Click **Enable desktop alerts** in the UI for Chrome notifications that stay up until clicked. For a standalone window: `open -na "Google Chrome" --args --app=http://localhost:4747`.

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
add_dirs: [~/code]           # extra directories Claude may access
cwd: ~/code/some-repo        # default ~/.ai-notifier/work/<id>
timeout_minutes: 20
max_budget_usd: 1
catchup_hours: 6
notify: true                 # macOS banner when a run adds findings or fails
enabled: true
---
The prompt. Say what to check and what makes a separate finding.
```

Files reload automatically when changed. Each run's full stream-json log is in `~/.ai-notifier/logs/`; the run dialog shows the `claude --resume <session>` command to pick a run up interactively.
