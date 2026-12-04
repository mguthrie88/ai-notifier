import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-notifier-jobs-'));
process.env.AI_NOTIFIER_JOBS_DIR = dir;
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const { extractDraft, validateDraft, saveJob, readJobSource, buildAssistArgs } = await import('../src/assistant.js');

const FILE = '---\nname: Demo\nschedule: "0 9 * * 1-5"\n---\nCheck things.\n';

test('extractDraft pulls the job-file block, with or without a fence', () => {
  assert.deepEqual(extractDraft(`Here you go.\n<job-file id="demo">\n${FILE}</job-file>`), { id: 'demo', content: FILE });
  assert.deepEqual(extractDraft(`<job-file id="demo">\n\`\`\`markdown\n${FILE}\`\`\`\n</job-file>`), { id: 'demo', content: FILE });
  assert.equal(extractDraft('Which repo should it watch?'), null);
});

test('validateDraft rejects bad ids and bad files', () => {
  assert.equal(validateDraft({ id: 'demo', content: FILE }), null);
  assert.match(validateDraft({ id: '../escape', content: FILE }), /invalid job id/);
  assert.match(validateDraft({ id: 'demo', content: '---\nschedule: nope\n---\nx\n' }), /.+/);
});

test('saveJob creates, refuses clobbering, and detects concurrent edits', () => {
  assert.equal(saveJob({ id: 'demo', content: FILE, base: null }).status, 200);
  assert.equal(readJobSource('demo'), FILE);
  assert.equal(saveJob({ id: 'demo', content: FILE, base: null }).status, 409);
  const edited = FILE.replace('Check things.', 'Check more things.');
  assert.equal(saveJob({ id: 'demo', content: edited, base: 'stale' }).status, 409);
  assert.equal(saveJob({ id: 'demo', content: edited, base: FILE }).status, 200);
  assert.equal(readJobSource('demo'), edited);
  assert.equal(saveJob({ id: '../x', content: FILE, base: null }).status, 400);
  assert.deepEqual(fs.readdirSync(dir), ['demo.md']);
});

test('assistant gets read-only tools and resumes sessions', () => {
  const args = buildAssistArgs({ prompt: 'hi', sessionId: 'abc', system: 's' });
  assert.equal(args[args.indexOf('--tools') + 1], 'Read,Glob,Grep');
  assert.equal(args[args.indexOf('--resume') + 1], 'abc');
});
