import fs from 'node:fs';

const clip = (s, n) => (s.length > n ? s.slice(0, n) + ` … (${s.length - n} more chars)` : s);

function resultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(c => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n');
  return JSON.stringify(content);
}

// Readable UI steps for one stream-json message.
export function messageSteps(msg) {
  const steps = [];
  if (msg.type === 'system' && msg.subtype === 'init') {
    const servers = msg.mcp_servers || [];
    const notifier = servers.find(s => s.name === 'ai-notifier')?.status || 'missing';
    const failed = servers.filter(s => s.status === 'failed').map(s => s.name);
    steps.push({ kind: 'system', text: `model ${msg.model}, cwd ${msg.cwd}, ai-notifier mcp ${notifier}, ${servers.length} mcp servers${failed.length ? ` (failed: ${failed.join(', ')})` : ''}` });
  } else if (msg.type === 'assistant') {
    for (const c of msg.message?.content || []) {
      if (c.type === 'text' && c.text.trim()) steps.push({ kind: 'text', text: c.text });
      if (c.type === 'tool_use') steps.push({ kind: 'tool', text: `${c.name} ${clip(JSON.stringify(c.input), 600)}` });
    }
  } else if (msg.type === 'user') {
    for (const c of msg.message?.content || []) {
      if (c.type === 'tool_result') steps.push({ kind: c.is_error ? 'tool-error' : 'tool-result', text: clip(resultText(c.content), 1500) });
    }
  } else if (msg.type === 'result') {
    steps.push({ kind: 'result', text: `${msg.subtype}${msg.total_cost_usd != null ? `, $${msg.total_cost_usd.toFixed(4)}` : ''}, ${msg.num_turns ?? '?'} turns, ${Math.round((msg.duration_ms || 0) / 1000)}s` });
  } else if (msg.type === 'stderr') {
    steps.push({ kind: 'stderr', text: clip(msg.text, 1500) });
  }
  return steps;
}

// Condenses a stream-json run log into readable steps for the UI.
export function readTranscript(logPath, maxSteps = 400) {
  if (!logPath || !fs.existsSync(logPath)) return [];
  const steps = [];
  for (const line of fs.readFileSync(logPath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    steps.push(...messageSteps(msg));
    if (steps.length >= maxSteps) { steps.push({ kind: 'system', text: '(truncated)' }); break; }
  }
  return steps;
}
