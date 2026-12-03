---
name: GitHub review requests
description: Open GitHub PRs requesting my review
schedule: "0 9 * * 1-5"
model: sonnet
timeout_minutes: 10
allowed_tools:
  - Bash(gh search prs *)
  - Bash(gh pr view *)
---
Run `gh search prs --review-requested=@me --state=open --json url,title,repository,author,createdAt,isDraft`.
Post one finding per PR (key and url: the PR url; title: `<repo>#<number>: <title>`; severity `action`, or `info` for drafts) with a short body: author, age, and a one-line summary from `gh pr view <url> --json body`.
Resolve earlier findings whose PR is no longer in the list.
