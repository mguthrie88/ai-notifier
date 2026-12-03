#!/usr/bin/env node
// Stdio MCP server for the ai-notifier inbox. Job runs pass AI_NOTIFIER_RUN_TOKEN; any other agent authenticates with the API token file.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const HOME = process.env.AI_NOTIFIER_HOME || path.join(os.homedir(), '.ai-notifier');
const BASE = process.env.AI_NOTIFIER_URL || `http://localhost:${process.env.AI_NOTIFIER_PORT || 4747}`;
const RUN_TOKEN = process.env.AI_NOTIFIER_RUN_TOKEN;
const JOB_MODE = Boolean(RUN_TOKEN);
const DEFAULT_SOURCE = process.env.AI_NOTIFIER_SOURCE || path.basename(process.cwd()) || 'agent';

function authHeaders() {
  if (JOB_MODE) return { 'X-Run-Token': RUN_TOKEN };
  try {
    return { 'X-Api-Token': fs.readFileSync(path.join(HOME, 'api-token'), 'utf8').trim() };
  } catch {
    throw new Error(`no API token at ${path.join(HOME, 'api-token')}; start the ai-notifier server once to create it`);
  }
}

async function api(method, route, body) {
  let res;
  try {
    res = await fetch(BASE + route, {
      method,
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    throw new Error(`ai-notifier is not reachable at ${BASE} (${e.cause?.code || e.message})`);
  }
  const text = await res.text();
  if (!res.ok) throw new Error(`ai-notifier ${res.status}: ${text}`);
  return text ? JSON.parse(text) : {};
}

const ok = data => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] });
const fail = e => ({ isError: true, content: [{ type: 'text', text: String(e.message || e) }] });
const tool = fn => async args => { try { return ok(await fn(args)); } catch (e) { return fail(e); } };

const sourceArg = JOB_MODE ? {} : {
  source: z.string().optional().describe(`Who is posting, shown as the group in the inbox: a repo, project or task name. Default "${DEFAULT_SOURCE}" (the working directory).`),
};
const withSource = args => (JOB_MODE ? args : { ...args, source: args.source || DEFAULT_SOURCE });
const sourceQuery = args => (JOB_MODE ? '' : `?source=${encodeURIComponent(args.source || DEFAULT_SOURCE)}`);

const server = new McpServer({ name: 'ai-notifier', version: '0.2.0' });

server.registerTool('post_finding', {
  description: JOB_MODE
    ? 'Post one finding to the user\'s ai-notifier inbox. One call per distinct item. Reusing a key that is still in the inbox updates that entry instead of adding a new one.'
    : 'Post a note to the user\'s ai-notifier inbox, a persistent local list they review later and dismiss or archive. Use it when the user asks you to, or for something they must see after this conversation ends (a result of long-running work, a problem found that needs their decision). Not for routine progress updates. Reusing a key that is still in the inbox updates that entry.',
  inputSchema: {
    title: z.string().describe('Short headline, under ~100 chars'),
    body: z.string().optional().describe('Details in markdown: what, why it matters, what to do'),
    url: z.string().optional().describe('Most useful link for acting on it'),
    severity: z.enum(['action', 'warn', 'info', 'error']).optional().describe('action: user must do something; warn: worth a look; info: FYI; error: something failed. Default info'),
    key: z.string().optional().describe('Stable identity of the item, e.g. a PR URL, so a repeat post updates instead of duplicating'),
    ...sourceArg,
  },
}, tool(args => api('POST', '/api/agent/findings', withSource(args))));

server.registerTool('list_findings', {
  description: JOB_MODE
    ? 'List this job\'s findings still in the user\'s inbox (from earlier runs or this one).'
    : 'List the findings this source has in the user\'s inbox that they have not cleared yet.',
  inputSchema: { ...sourceArg },
}, tool(args => api('GET', `/api/agent/findings${sourceQuery(args)}`)));

server.registerTool('resolve_finding', {
  description: 'Mark an inbox finding as no longer applicable (e.g. the PR was approved or the problem fixed).',
  inputSchema: {
    key: z.string().describe('The key the finding was posted with'),
    reason: z.string().optional().describe('Short reason, shown to the user'),
    ...sourceArg,
  },
}, tool(args => api('POST', '/api/agent/resolve', withSource(args))));

await server.connect(new StdioServerTransport());
