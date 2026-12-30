#!/usr/bin/env node
// R7. The native messaging host: gives local tools the page in front and its selected text.
//
//   node tools/host.js install [extension id] [--dir <manifest dir>]   write Edge's host manifest
//   (the browser starts it with the extension's origin as an argument) run as the host
//
// Socket contract, documented in the README: one line of JSON in, {"type":"front"}, and one line out,
// {"title":str,"url":str,"selection":str|null} or {"error":str}, then close. `place`, `comment` and `comments` are there too.
//
// R11. The extension asks too, for the comment tool: {ask, askId, ...} in, {answer: askId, ok, ...} out. Only the
// extension can: the socket does not take these requests.
//
// The extension speaks first, with {hello: true}. Until then the host leaves the socket alone.
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isBlocked, parseBlockList } from '../src/lib/block-list.js';
import { COMMENT_ACTIONS, noAnswer } from '../src/lib/comments.js';
import { STATUS_REQUEST, pickStatus, readRequest, sendProblem, sendRequest, trimAnswer } from '../src/lib/page-chat.js';
import { pickTalk, talkProblem, talkRequest } from '../src/lib/page-talk.js';
import { writeClicks } from './click-log.js';
import { callCockpit, configPath, readCockpit } from './cockpit.js';
import { isEntryPoint, requireMacOS } from './entry.js';

export const HOST_NAME = 'browser_tab_helper';
const ANSWER_TIMEOUT_MS = 2000;
// The server writes down what was said before it answers. Just inside the 87 s the worker waits.
const TALK_TIMEOUT_MS = 85_000;
const MAX_REQUEST_BYTES = 64 * 1024;
const SOCKET_CHECK_MS = 1000;
const HELLO_TIMEOUT_MS = 30_000;

const SELF = fileURLToPath(import.meta.url);
const CHECKOUT = dirname(dirname(SELF));

export function socketPath(env = process.env, platform = process.platform) {
  if (env.BROWSER_TAB_HELPER_SOCK) return env.BROWSER_TAB_HELPER_SOCK;
  requireMacOS('The socket path', platform);
  return join(homedir(), 'Library', 'Caches', 'browser-tab-helper', 'host.sock');
}

/** The id Chromium browsers give an unpacked extension: the path's SHA-256, first 16 bytes, hex digits mapped onto a to p. */
export function extensionIdForPath(path) {
  const hex = createHash('sha256').update(path).digest('hex').slice(0, 32);
  return [...hex].map((digit) => String.fromCharCode('a'.charCodeAt(0) + parseInt(digit, 16))).join('');
}

export function defaultManifestDir(platform = process.platform) {
  requireMacOS("Edge's host manifest directory", platform);
  return join(homedir(), 'Library', 'Application Support', 'Microsoft Edge', 'NativeMessagingHosts');
}

const shellQuote = (text) => `'${text.replaceAll("'", `'\\''`)}'`;

/**
 * A Homebrew node runs from a versioned Cellar directory that the next `brew upgrade` deletes. Name the formula's
 * stable `opt` link instead, so the launcher keeps working across upgrades.
 */
export function stableNodePath(execPath) {
  const cellar = execPath.match(/^(.*)\/Cellar\/([^/]+)\/[^/]+\/(bin\/node)$/);
  return cellar ? `${cellar[1]}/opt/${cellar[2]}/${cellar[3]}` : execPath;
}

export const ANY_RUNTIME = 'BROWSER_TAB_HELPER_ANY_RUNTIME';
/**
 * Another runtime runs this too, but may read settings of its own from the environment. Bun, for one, sends requests
 * through the proxy an HTTP_PROXY variable names. The tests, which use stand-ins, may set the variable above.
 */
export function requireNode(versions = process.versions, env = process.env) {
  const other = ['bun', 'deno', 'electron'].find((name) => versions[name]);
  if (other && !env[ANY_RUNTIME]) throw new Error(`the native host needs Node, and this is ${other}`);
}

/**
 * Writes the manifest and a launcher beside it. The browser starts the host with a bare environment where
 * `#!/usr/bin/env node` often finds no node, so the launcher names the node running this install.
 */
export function installHost({ platform = process.platform, dir = defaultManifestDir(platform), extensionId = extensionIdForPath(realpathSync(CHECKOUT)), nodePath = stableNodePath(process.execPath) } = {}) {
  if (!/^[a-p]{32}$/.test(extensionId)) throw new Error(`not an extension id: ${extensionId}`);
  mkdirSync(dir, { recursive: true });

  const launcherPath = join(dir, `${HOST_NAME}.sh`);
  writeFileSync(launcherPath, `#!/bin/sh\nexec ${shellQuote(nodePath)} ${shellQuote(SELF)} "$@"\n`);
  chmodSync(launcherPath, 0o755);

  const manifestPath = join(dir, `${HOST_NAME}.json`);
  const manifest = {
    name: HOST_NAME,
    description: `${JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8')).name}: the front page for local tools`,
    path: launcherPath,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${extensionId}/`],
  };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return { manifestPath, launcherPath, extensionId };
}

/** Native messaging's framing: a 4-byte native-endian length, then that much JSON. */
export function encodeFrame(message) {
  const body = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  return Buffer.concat([header, body]);
}

/** Feed it chunks in any sizes; it calls onMessage once per whole frame. */
export function frameReader(onMessage) {
  let buffered = Buffer.alloc(0);
  return (chunk) => {
    buffered = Buffer.concat([buffered, chunk]);
    while (buffered.length >= 4) {
      const size = buffered.readUInt32LE(0);
      if (buffered.length < 4 + size) return;
      const body = buffered.subarray(4, 4 + size);
      buffered = buffered.subarray(4 + size);
      onMessage(JSON.parse(body.toString()));
    }
  };
}

const REQUESTS = ['front', 'place', 'comment', 'comments'];

export function commentOriginsPath(env = process.env, platform = process.platform) {
  if (env.BROWSER_TAB_HELPER_COMMENT_ORIGINS) return env.BROWSER_TAB_HELPER_COMMENT_ORIGINS;
  requireMacOS('The comment origins file', platform);
  return join(homedir(), 'Library', 'Application Support', 'browser-tab-helper', 'comment-origins.json');
}

/** The origins a comment may go to: a JSON list, read at each request. No file means none. */
function commentOrigins() {
  let text;
  try {
    text = readFileSync(commentOriginsPath(), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const origins = JSON.parse(text);
  if (!Array.isArray(origins)) throw new Error('the comment origins file is not a JSON list');
  return origins;
}

/** What is wrong with a comments request, or null. `comment` is add. */
function commentProblem({ action, id, note, quote, url }) {
  if (!Object.hasOwn(COMMENT_ACTIONS, action)) return 'unknown comments action';
  for (const [name, value] of Object.entries({ id, note })) {
    if (!COMMENT_ACTIONS[action].needs.includes(name)) continue;
    if (typeof value !== 'string' || value.trim() === '') return `${action} needs ${name === 'id' ? "a comment's id" : 'a note'}`;
  }
  if (quote !== undefined && (typeof quote !== 'string' || quote.trim() === '')) return 'the quote is not text';
  if (typeof url !== 'string' || !URL.canParse(url)) return 'a comment needs the url of the page it is for';
  try {
    return commentOrigins().includes(new URL(url).origin) ? null : 'comments are not allowed on this site';
  } catch {
    return 'the comment origins file cannot be read, or is not a JSON list';
  }
}

export function blockListPath(env = process.env, platform = process.platform) {
  if (env.BROWSER_TAB_HELPER_COMMENT_BLOCK) return env.BROWSER_TAB_HELPER_COMMENT_BLOCK;
  requireMacOS('The block list', platform);
  return join(homedir(), 'Library', 'Application Support', 'browser-tab-helper', 'comment-block.json');
}

/** Read afresh at each request, so a change counts at once. */
function blockList() {
  let text = null;
  try {
    text = readFileSync(blockListPath(), 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') return { sites: null, problem: 'the block list cannot be read' };
  }
  return parseBlockList(text);
}

/** Runs one request of the extension's. The worker has checked the page too; this does not rely on it. */
async function answerExtension({ ask, page_url, page, title, text, id, reply_to, after, talk, entries }) {
  // First, since a click that failed over a broken block list is one to log.
  if (ask === 'comment-log') {
    writeClicks(entries);
    return { ok: true };
  }
  const { sites, problem } = blockList();
  if (ask === 'page-chat-sites') return sites ? { ok: true, sites } : { ok: false, error: problem };
  if (!['page-chat-send', 'page-chat-read', 'page-talk-send', 'larry-status'].includes(ask)) throw new Error('unknown request');
  if (!sites) throw new Error(`comments are not set up: ${problem}`);
  if (ask === 'larry-status') return pickStatus(await callCockpit(readCockpit({ path: configPath() }), STATUS_REQUEST));
  const sending = ask === 'page-chat-send';
  const talking = ask === 'page-talk-send';
  if (isBlocked(talking ? talk?.page_url : sending ? page_url : page, sites)) throw new Error('this site is on the block list, or is not a web page');
  if (talking) {
    const picked = pickTalk(talk);
    const wrong = talkProblem(picked);
    if (wrong) throw new Error(wrong);
    const answer = await callCockpit(readCockpit({ path: configPath() }), talkRequest(picked), TALK_TIMEOUT_MS);
    return { ok: true, text_used: answer.text_used === true };
  }
  const wrong = sending
    ? sendProblem({ title, text, id, reply_to })
    : after !== undefined && typeof after !== 'string' && 'the last message is not named';
  if (wrong) throw new Error(wrong);
  const request = sending ? sendRequest({ page_url, title, text, id, reply_to }) : readRequest({ page, after });
  return trimAnswer(await callCockpit(readCockpit({ path: configPath() }), request));
}

function answerLine(reply, type = 'front') {
  if (type === 'comment' && reply.error === undefined) {
    return `${JSON.stringify(reply.ok ? { ok: true, quote: reply.quote ?? '' } : { error: 'the comment was not saved' })}\n`;
  }
  if (type === 'comments' && reply.error === undefined) {
    const { ok, quote, comments, count, messages } = reply;
    // The extension's own number for this request is `id` on the wire, so a comment's comes as `comment`.
    return `${JSON.stringify(ok ? { ok, id: reply.comment, quote, comments, count, messages } : { error: 'the page gave no answer' })}\n`;
  }
  const answer = reply.error !== undefined
    ? { error: String(reply.error) }
    : { title: reply.title ?? '', url: reply.url ?? '', selection: reply.selection ?? null };
  if (type === 'place' && !answer.error) {
    answer.place = reply.place ?? null;
    if (reply.window) answer.window = reply.window;
  }
  return `${JSON.stringify(answer)}\n`;
}

function runHost(path = socketPath()) {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);

  const pending = new Map();
  let nextId = 1;

  const reply = (socket, line) => {
    if (!socket.destroyed) socket.end(line);
  };

  const server = net.createServer((socket) => {
    // Whole characters, however the bytes are split: a note may hold any.
    socket.setEncoding('utf8');
    let received = '';
    const giveUp = setTimeout(() => reply(socket, answerLine({ error: 'no request line' })), ANSWER_TIMEOUT_MS);
    socket.on('error', () => {});
    socket.on('close', () => clearTimeout(giveUp));
    socket.on('data', (chunk) => {
      if (received === null) return;
      received += chunk;
      const end = received.indexOf('\n');
      if (end < 0) {
        if (received.length > MAX_REQUEST_BYTES) {
          received = null;
          reply(socket, answerLine({ error: 'request too long' }));
        }
        return;
      }
      const line = received.slice(0, end);
      received = null;
      clearTimeout(giveUp);

      let request;
      try {
        request = JSON.parse(line);
      } catch {
        reply(socket, answerLine({ error: 'request is not JSON' }));
        return;
      }
      if (!REQUESTS.includes(request?.type)) {
        reply(socket, answerLine({ error: `unknown request type: ${request?.type}` }));
        return;
      }
      const isComments = request.type === 'comment' || request.type === 'comments';
      if (request.type === 'comment') request.action = 'add';
      const problem = isComments ? commentProblem(request) : null;
      if (problem) {
        reply(socket, answerLine({ error: problem }));
        return;
      }
      const { action, note, quote, url } = request;
      const details = isComments ? { details: { action, id: request.id, note, quote, url } } : {};
      // A little longer than the extension waits, so its own answer comes first.
      const wait = isComments ? COMMENT_ACTIONS[action].ms + 500 : ANSWER_TIMEOUT_MS;
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reply(socket, answerLine({ error: isComments ? noAnswer(action) : 'the extension did not answer' }));
      }, wait);
      pending.set(id, { socket, timer, type: request.type });
      process.stdout.write(encodeFrame({ type: request.type, id, ...details }));
    });
  });

  // Chromium can drop a host it is still starting, when the extension reloads just then, and never close its pipes. Such a
  // host hears nothing, not even an end. With the socket it would leave every local tool without an answer.
  let heard = false;
  const unheard = setTimeout(() => stop(), HELLO_TIMEOUT_MS);

  const read = frameReader((message) => {
    if (!heard) {
      heard = true;
      clearTimeout(unheard);
      takeSocket();
    }
    if (message.ask !== undefined) {
      // Only our own words reach the extension. Anything unforeseen could quote a path or an address.
      answerExtension(message)
        .catch((error) => ({ ok: false, error: error.constructor === Error ? error.message : 'the native host could not do that', unknown: error.unknown }))
        .then((answer) => process.stdout.write(encodeFrame({ ...answer, answer: message.askId })));
      return;
    }
    const waiting = pending.get(message.id);
    if (!waiting) return;
    pending.delete(message.id);
    clearTimeout(waiting.timer);
    reply(waiting.socket, answerLine(message, waiting.type));
  });

  let socketInode = null;
  const isOurs = () => statSync(path, { throwIfNoEntry: false })?.ino === socketInode;

  // ponytail: with two browsers or profiles, the last host started answers, and another takes over when it stops. If two
  // profiles ever matter, name the socket per profile, which changes the contract in the README.
  const takeSocket = () => {
    // Made under a name of its own, then moved into place in one step. Removing the old socket and listening at `path`
    // lets a host starting at the same moment come in between: one then fails, or takes the other's socket for its own.
    // The name is no longer than host.sock, since macOS cuts off a socket's path at 103 bytes.
    const fresh = join(dir, `${process.pid}.tmp`);
    rmSync(fresh, { force: true });
    if (server.listening) server.close();
    server.listen(fresh, () => {
      chmodSync(fresh, 0o600);
      socketInode = statSync(fresh).ino;
      renameSync(fresh, path);
      process.stderr.write(`browser-tab-helper host listening on ${path}\n`);
      setTimeout(keepSocket, SOCKET_CHECK_MS);
    });
  };

  // When an extension reloads, its old host can be the slower one to start: it replaces the new host's socket and then
  // stops, or is killed and leaves a dead one. The extension sees nothing wrong with the new host, so only that host can
  // put this right.
  const keepSocket = () => {
    const checkLater = () => setTimeout(keepSocket, SOCKET_CHECK_MS);
    if (isOurs()) {
      checkLater();
      return;
    }
    const other = net.createConnection(path);
    other.on('connect', () => {
      other.destroy();
      checkLater();
    });
    other.on('error', takeSocket);
  };

  const stop = () => {
    try {
      if (isOurs()) unlinkSync(path);
    } catch {
      // Already gone.
    }
    process.exit(0);
  };

  process.stdin.on('data', read);
  process.stdin.on('end', stop);
  process.stdin.on('error', stop);
  process.stdout.on('error', stop);
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);

  // The directory is already 0700; the umask makes the socket 0600 from the moment it exists.
  process.umask(0o177);
}

function runInstall(argv) {
  const args = [...argv];
  let dir;
  const at = args.indexOf('--dir');
  if (at >= 0) {
    [, dir] = args.splice(at, 2);
    if (!dir) throw new Error('--dir needs a directory');
    dir = resolve(dir);
  }
  const { manifestPath, extensionId } = installHost({ dir, extensionId: args[0] });
  console.log(`Wrote ${manifestPath}`);
  console.log(`Allows chrome-extension://${extensionId}/`);
  console.log('Reload the extension so the browser starts the host.');
}

const USAGE = `usage: host install [extension id] [--dir <manifest dir>]

With no id it allows the id Chromium browsers give an unpacked extension loaded from this checkout.
Otherwise the browser starts this script itself, passing the extension's origin.`;

if (isEntryPoint(import.meta.url)) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'install') {
    try {
      requireNode();
      runInstall(rest);
    } catch (error) {
      console.error(error.message);
      process.exit(1);
    }
  } else if (command?.startsWith('chrome-extension://')) {
    try {
      requireNode();
    } catch (error) {
      console.error(error.message);
      process.exit(1);
    }
    runHost();
  } else {
    console.error(USAGE);
    process.exit(2);
  }
}
