#!/usr/bin/env node
// Stdio MCP server started by each job's `claude -p`; relays to the ai-notifier HTTP API.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const BASE = process.env.AI_NOTIFIER_URL || 'http://localhost:4747';
const TOKEN = process.env.AI_NOTIFIER_RUN_TOKEN;

async function api(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Run-Token': TOKEN || '' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`ai-notifier ${res.status}: ${text}`);
  return text ? JSON.parse(text) : {};
}

const ok = data => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] });
const fail = e => ({ isError: true, content: [{ type: 'text', text: String(e.message || e) }] });

const server = new McpServer({ name: 'ai-notifier', version: '0.1.0' });

server.registerTool('post_finding', {
  description: 'Post one finding to the user\'s ai-notifier inbox. One call per distinct item. Reusing a key that is still in the inbox updates that entry instead of adding a new one.',
  inputSchema: {
    title: z.string().describe('Short headline, under ~100 chars'),
    body: z.string().optional().describe('Details in markdown: what, why it matters, what to do'),
    url: z.string().optional().describe('Most useful link for acting on it'),
    severity: z.enum(['action', 'warn', 'info', 'error']).optional().describe('action: user must do something; warn: worth a look; info: FYI; error: the job itself failed. Default info'),
    key: z.string().optional().describe('Stable identity of the item across runs, e.g. a PR URL'),
  },
}, async args => { try { return ok(await api('POST', '/api/agent/findings', args)); } catch (e) { return fail(e); } });

server.registerTool('list_findings', {
  description: 'List this job\'s findings still in the user\'s inbox (from earlier runs or this one).',
  inputSchema: {},
}, async () => { try { return ok(await api('GET', '/api/agent/findings')); } catch (e) { return fail(e); } });

server.registerTool('resolve_finding', {
  description: 'Mark an inbox finding of this job as no longer applicable (e.g. the PR was approved or merged).',
  inputSchema: {
    key: z.string().describe('The key the finding was posted with'),
    reason: z.string().optional().describe('Short reason, shown to the user'),
  },
}, async args => { try { return ok(await api('POST', '/api/agent/resolve', args)); } catch (e) { return fail(e); } });

await server.connect(new StdioServerTransport());
