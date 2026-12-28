// R11: the log of Comment clicks: one line of JSON per entry, for this user only.
import { appendFileSync, chmodSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { cleanClick } from '../src/lib/comment-log.js';
import { requireMacOS } from './entry.js';

export const CLICK_LOG_BYTES = 1024 * 1024;

export function clickLogPath(env = process.env, platform = process.platform) {
  if (env.BROWSER_TAB_HELPER_COMMENT_LOG) return env.BROWSER_TAB_HELPER_COMMENT_LOG;
  requireMacOS('The comment click log', platform);
  return join(homedir(), 'Library', 'Logs', 'browser-tab-helper', 'comment-clicks.jsonl');
}

const written = new Set();
const idOf = ({ at, click, event }) => `${at} ${click} ${event}`;

/**
 * Adds the entries, cleaned, each once: a worker that waited too long for the answer hands them over again. A full file becomes the one older file, `.1`, in place of the last one.
 */
export function writeClicks(entries, path = clickLogPath()) {
  const fresh = (Array.isArray(entries) ? entries : []).map(cleanClick).filter((entry) => entry && !written.has(idOf(entry)));
  const lines = fresh.map((entry) => `${JSON.stringify(entry)}\n`).join('');
  if (!lines) return;
  const dir = dirname(path);
  // The host's own umask, made for its socket, would leave a new folder that nobody can open.
  const before = process.umask(0o077);
  try {
    mkdirSync(dir, { recursive: true });
    const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
    if (size && size + Buffer.byteLength(lines) > CLICK_LOG_BYTES) renameSync(path, `${path}.1`);
    appendFileSync(path, lines, { mode: 0o600 });
    chmodSync(path, 0o600);
    for (const entry of fresh) written.add(idOf(entry));
  } finally {
    process.umask(before);
  }
}
