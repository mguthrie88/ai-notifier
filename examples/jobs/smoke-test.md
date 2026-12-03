---
name: Smoke test
description: Manual-only job to check the plumbing
model: haiku
timeout_minutes: 5
max_budget_usd: 0.25
---
Post two findings for a plumbing test: one with severity "info", key "smoke-1", title "Smoke test info", url "https://example.com", and a short markdown body with a bullet list; one with severity "warn", key "smoke-2", title "Smoke test warning". Then call list_findings and report how many inbox findings this job has.
