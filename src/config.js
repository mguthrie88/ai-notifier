import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const HOME = process.env.AI_NOTIFIER_HOME || path.join(os.homedir(), '.ai-notifier');
export const JOBS_DIR = process.env.AI_NOTIFIER_JOBS_DIR || path.join(HOME, 'jobs');
export const DB_PATH = path.join(HOME, 'notifier.db');
export const API_TOKEN_PATH = path.join(HOME, 'api-token');
export const LOG_DIR = path.join(HOME, 'logs');
export const WORK_DIR = path.join(HOME, 'work');
export const FILES_DIR = path.join(HOME, 'files');
export const PORT = Number(process.env.AI_NOTIFIER_PORT || 4747);
export const BASE_URL = `http://localhost:${PORT}`;
export const CLAUDE_BIN = process.env.AI_NOTIFIER_CLAUDE_BIN || 'claude';
export const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
export const PUBLIC_DIR = path.join(SRC_DIR, '..', 'public');

export function ensureDirs() {
  for (const d of [HOME, JOBS_DIR, LOG_DIR, WORK_DIR, FILES_DIR]) fs.mkdirSync(d, { recursive: true });
}

export function expandHome(p) {
  return p && p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p;
}
