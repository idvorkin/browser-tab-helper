// R11: the chat server: where it is, the credential, and one request to it. Both are read as the `larry` command reads
// them, at each request, and never kept, logged or put in a message. Errors here are fixed words for that reason.
import { readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { isIPv4 } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';

const READ_TIMEOUT_MS = 8_000;
// Just inside the 20 s the comment tool waits, so this answer comes first.
const WRITE_TIMEOUT_MS = 18_000;
const TOKEN = /^[A-Za-z0-9._~+/-]+=*$/;

export function configPath(env = process.env) {
  return env.BROWSER_TAB_HELPER_CHAT_CONFIG || join(homedir(), '.config', 'larry', 'config.json');
}

/** Where plain http may go: this Mac, or the private network, which encrypts by itself. */
function httpAllowed(host) {
  if (host === 'localhost' || host === '[::1]' || host.endsWith('.ts.net') || host.startsWith('[fd7a:115c:a1e0:')) return true;
  if (!isIPv4(host)) return false;
  const [a, b] = host.split('.').map(Number);
  return a === 127 || (a === 100 && b >= 64 && b < 128);
}

function checkedAddress(raw) {
  const url = typeof raw === 'string' && !/\s/.test(raw) && URL.canParse(raw) ? new URL(raw) : null;
  if (url?.protocol !== 'http:' && url?.protocol !== 'https:') throw new Error('the chat server\'s address must be an http(s) address');
  if (url.username || url.password || /[?#]/.test(raw)) throw new Error('the chat server\'s address can have no user, query or fragment');
  if (url.protocol === 'http:' && !httpAllowed(url.hostname)) throw new Error('the chat server\'s address must be https');
  return raw.replace(/\/+$/, '');
}

function readConfigFile(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new Error(error.code === 'ENOENT'
      ? 'the chat server is not set up on this Mac: the `larry` command\'s settings file is missing'
      : 'the chat settings file cannot be read');
  }
  let stored;
  try {
    stored = JSON.parse(text);
  } catch {
    throw new Error('the chat settings file is not JSON');
  }
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) throw new Error('the chat settings file must hold a JSON object');
  if (stored.token && statSync(path).mode & 0o077) throw new Error('the chat settings file holds a credential, so it must be private: chmod 600 it');
  return stored;
}

/** { url, token, readsNeedToken }, all from the environment or all from the file. */
export function readCockpit({ env = process.env, path }) {
  let stored;
  if (env.LARRY_COCKPIT_URL) {
    stored = { url: env.LARRY_COCKPIT_URL, token: env.LARRY_COCKPIT_TOKEN, reads_need_token: env.LARRY_COCKPIT_READS_NEED_TOKEN === '1' };
  } else if (env.LARRY_COCKPIT_TOKEN) {
    throw new Error('the environment has the chat credential without the address: set both, or neither');
  } else {
    stored = readConfigFile(path);
  }
  const url = checkedAddress(stored.url);
  const token = stored.token || '';
  if (token && (typeof token !== 'string' || !TOKEN.test(token))) throw new Error('the chat credential is malformed');
  return { url, token, readsNeedToken: stored.reads_need_token === true };
}

/**
 * { status, text }. With node's own http rather than fetch: it follows no redirect, and with an agent of its own it takes
 * no proxy from the environment, which would be handed the credential.
 */
function request(url, { method, headers, body, timeoutMs }) {
  const { request: open, Agent } = url.startsWith('https:') ? https : http;
  const agent = new Agent({ keepAlive: false, proxyEnv: undefined });
  return new Promise((done, fail) => {
    const asked = open(url, { method, headers, agent, signal: AbortSignal.timeout(timeoutMs) }, (response) => {
      const parts = [];
      response.on('data', (part) => parts.push(part));
      response.on('end', () => (response.complete === false ? fail(new Error('cut short')) : done({ status: response.statusCode, text: Buffer.concat(parts).toString('utf8') })));
      response.on('error', fail);
    });
    asked.on('error', fail);
    asked.end(body);
  });
}

/**
 * One GET, or a POST when there is a body. The parsed answer, or an Error whose words can be shown, with `unknown` when a
 * POST may have arrived all the same.
 */
export async function callCockpit({ url, token, readsNeedToken }, { path, body }, timeoutMs = body ? WRITE_TIMEOUT_MS : READ_TIMEOUT_MS) {
  const mayHaveGone = (words) => Object.assign(new Error(words), body && { unknown: true });
  const headers = {};
  if (token && (body || readsNeedToken)) headers.authorization = `Bearer ${token}`;
  // With no credential, a write says it comes from the server's own front door, as the `larry` command does.
  if (!token && body) headers.origin = new URL(url).origin;
  const sent = body && Buffer.from(JSON.stringify(body));
  if (sent) Object.assign(headers, { 'content-type': 'application/json', 'content-length': sent.length });
  let status;
  let text;
  try {
    ({ status, text } = await request(url + path, { method: body ? 'POST' : 'GET', headers, body: sent, timeoutMs }));
  } catch {
    // The reason can hold the address, and does not say for sure that nothing arrived.
    throw mayHaveGone(body ? 'no answer from the chat server, so it may have gone. Sending it again is safe' : 'no answer from the chat server');
  }
  if (status >= 300 && status < 400) throw new Error(`the chat server answered with a redirect, not followed (HTTP ${status})`);
  if (status === 401 || status === 403) throw new Error(`the chat server refused this Mac (HTTP ${status})`);
  if (status >= 500) throw mayHaveGone(`the chat server said no (HTTP ${status})`);
  if (status < 200 || status >= 300) throw new Error(`the chat server said no (HTTP ${status})`);
  let answer;
  try {
    answer = JSON.parse(text);
  } catch {
    throw mayHaveGone('the chat server\'s answer did not say ok');
  }
  if (answer?.ok !== true) throw new Error('the chat server\'s answer did not say ok');
  return answer;
}
