import { execFile } from 'node:child_process';

export function macNotify(title, message) {
  if (process.platform !== 'darwin' || process.env.AI_NOTIFIER_NO_NOTIFY) return;
  const esc = s => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const script = `display notification "${esc(message)}" with title "${esc(title)}" sound name "Glass"`;
  execFile('osascript', ['-e', script], () => {});
}
