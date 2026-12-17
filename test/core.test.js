import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseJobFile } from '../src/jobs.js';
import { buildArgs } from '../src/runner.js';
import { openDb } from '../src/db.js';
import { Scheduler, latestDue } from '../src/scheduler.js';

const JOB = `---
name: Test job
schedule: "30 8 * * 1-5"
allowed_tools: [Read, "Bash(ls *)"]
---
Do the thing.
`;

test('parseJobFile reads frontmatter and prompt', () => {
  const j = parseJobFile('/x/my-job.md', JOB);
  assert.equal(j.id, 'my-job');
  assert.equal(j.name, 'Test job');
  assert.equal(j.prompt, 'Do the thing.');
  assert.deepEqual(j.allowedTools, ['Read', 'Bash(ls *)']);
  assert.equal(j.permissionMode, 'auto');
  assert.equal(j.catchupHours, 6);
  assert.equal(j.tools, null);
  assert.equal(j.isolated, false);
  assert.ok(!buildArgs(j, {}).some(a => ['--tools', '--strict-mcp-config', '--setting-sources'].includes(a)));
});

test('isolated jobs with a tool list get the trimming flags', () => {
  const j = parseJobFile('/x/lean.md', JOB.replace('---\nDo', 'tools: [Task, WebSearch, Read]\nisolated: true\n---\nDo'));
  assert.deepEqual(j.tools, ['Task', 'WebSearch', 'Read']);
  const args = buildArgs(j, {});
  assert.equal(args[args.indexOf('--tools') + 1], 'Task,WebSearch,Read');
  assert.equal(args[args.indexOf('--setting-sources') + 1], 'project,local');
  assert.ok(args.includes('--strict-mcp-config') && args.includes('--disable-slash-commands'));
});

test('parseJobFile rejects bad input', () => {
  assert.throws(() => parseJobFile('/x/a.md', 'no frontmatter'), /frontmatter/);
  assert.throws(() => parseJobFile('/x/a.md', '---\nschedule: "nope"\n---\nhi'));
  assert.throws(() => parseJobFile('/x/a.md', '---\nname: x\n---\n'), /empty prompt/);
  assert.throws(() => parseJobFile('/x/bad id.md', JOB), /invalid job id/);
});

test('postFinding upserts by key while in inbox, then starts fresh', () => {
  const s = openDb(':memory:');
  const run = s.createRun('j', 'manual', 't');
  const a = s.postFinding('j', run, { key: 'k', title: 'one' });
  const b = s.postFinding('j', run, { key: 'k', title: 'one again' });
  assert.equal(a.id, b.id);
  assert.equal(b.created, false);
  assert.equal(s.getFinding(a.id).seen_count, 2);
  assert.equal(s.getFinding(a.id).title, 'one again');
  s.setFindingStatus(a.id, 'dismissed');
  const c = s.postFinding('j', run, { key: 'k', title: 'back' });
  assert.equal(c.created, true);
  assert.equal(s.resolveByKey('j', 'k', 'gone'), 1);
  assert.equal(s.getFinding(c.id).status, 'resolved');
  assert.equal(s.listFindings({ status: 'inbox' }).length, 0);
});

test('runByToken only matches running runs', () => {
  const s = openDb(':memory:');
  const id = s.createRun('j', 'manual', 'tok');
  assert.equal(s.runByToken('tok').id, id);
  s.finishRun(id, { status: 'ok' });
  assert.equal(s.runByToken('tok'), undefined);
});

test('latestDue picks the most recent missed slot', () => {
  const after = new Date('2026-12-01T00:00:00');
  const now = new Date('2026-12-03T12:00:00');
  assert.equal(latestDue('30 8 * * *', after, now).getTime(), new Date('2026-12-03T08:30:00').getTime());
  assert.equal(latestDue('30 8 * * *', new Date('2026-12-03T09:00:00'), now), null);
});

test('scheduler runs once when due, catches up after sleep, skips stale', () => {
  const s = openDb(':memory:');
  const job = { id: 'j', enabled: true, schedule: '30 8 * * *', catchupHours: 6 };
  const calls = [];
  const sch = new Scheduler({ store: s, getJobs: () => new Map([['j', job]]), runJob: (id, t) => calls.push(t), log: () => {} });

  sch.tick(new Date('2026-12-03T08:29:30'));
  sch.tick(new Date('2026-12-03T08:30:10'));
  sch.tick(new Date('2026-12-03T08:30:40'));
  assert.deepEqual(calls, ['schedule']);

  // Asleep from before 8:30 until 10:00 next day: one catch-up run.
  s.setLastTick('j', new Date('2026-12-04T08:00:00').toISOString());
  sch.tick(new Date('2026-12-04T10:00:00'));
  assert.deepEqual(calls, ['schedule', 'catch-up']);

  // Missed by more than catchupHours: skipped.
  s.setLastTick('j', new Date('2026-12-05T08:00:00').toISOString());
  sch.tick(new Date('2026-12-05T20:00:00'));
  assert.equal(calls.length, 2);
});

test('snoozed findings leave the inbox until they wake', () => {
  const s = openDb(':memory:');
  const { id } = s.postFinding('j', null, { key: 'k', title: 't' });
  s.snooze(id, new Date(Date.now() + 3600_000).toISOString());
  assert.equal(s.listFindings({ status: 'inbox' }).length, 0);
  assert.equal(s.listFindings({ status: 'snoozed' }).length, 1);
  assert.equal(s.listFindings({ status: 'inbox', includeSnoozed: true }).length, 1);
  assert.deepEqual(s.counts(), { snoozed: 1 });
  assert.equal(s.postFinding('j', null, { key: 'k', title: 't2' }).created, false);
  assert.equal(s.wakeSnoozed().length, 0);
  assert.equal(s.wakeSnoozed(new Date(Date.now() + 2 * 3600_000).toISOString()).length, 1);
  assert.equal(s.getFinding(id).snoozed_until, null);
  s.snooze(id, new Date(Date.now() + 3600_000).toISOString());
  s.setFindingStatus(id, 'inbox');
  assert.deepEqual(s.counts(), { inbox: 1 });
});
