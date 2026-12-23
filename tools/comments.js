#!/usr/bin/env node
// R7. Works the comments of the page in front, through the native host, and prints the answer as JSON.
import net from 'node:net';
import { COMMENT_ACTIONS, noAnswer } from '../src/lib/comments.js';
import { isEntryPoint } from './entry.js';
import { socketPath } from './host.js';

const USAGE = `usage: node tools/comments.js <action> [args]

  list                        the comments saved on the page and not yet sent
  add [--quote <text>] <note> add one: on the quoted text, else the selection, else the paragraph under the pointer
  edit <id> <note>            replace a comment's note
  remove <id>                 remove a comment
  show <id>                   scroll the page to a comment
  send                        send the comments. Only when the user asks for it
  chat                        the page's conversation, replies included`;

/** The request to send, without its url, from command-line words. */
export function parseArgs(argv) {
  const args = [...argv];
  const action = args.shift();
  if (action === undefined || !Object.hasOwn(COMMENT_ACTIONS, action)) {
    throw new Error(action === undefined ? USAGE : `unknown action: ${action}\n\n${USAGE}`);
  }
  const { needs } = COMMENT_ACTIONS[action];
  const request = { type: 'comments', action };
  if (action === 'add' && args[0] === '--quote') {
    [, request.quote] = args.splice(0, 2);
    if (!request.quote) throw new Error('--quote needs a value');
  }
  if (needs.includes('id')) {
    request.id = args.shift();
    if (!request.id) throw new Error(`${action} needs a comment's id`);
  }
  if (needs.includes('note')) {
    request.note = args.splice(0).join(' ');
    if (!request.note.trim()) throw new Error(`${action} needs a note`);
  }
  if (args.length > 0) throw new Error(`${action} takes no more than that: ${args.join(' ')}`);
  return request;
}

/** One request to the host. `silence` is what it means when the host goes away without answering. */
function ask(request, silence) {
  return new Promise((done, fail) => {
    let answer = '';
    const client = net.createConnection(socketPath(), () => client.write(`${JSON.stringify(request)}\n`));
    client.setEncoding('utf8');
    client.on('data', (chunk) => { answer += chunk; });
    client.on('end', () => (answer ? done(JSON.parse(answer)) : fail(new Error(silence))));
    client.on('error', (error) => fail(new Error(['ENOENT', 'ECONNREFUSED'].includes(error.code)
      ? 'The browser or its host is not running. Install it with: node tools/host.js install' : silence)));
  });
}

async function main() {
  const request = parseArgs(process.argv.slice(2));
  const front = await ask({ type: 'front' }, 'the extension did not answer');
  if (front.error !== undefined) throw new Error(front.error);
  const answer = await ask({ ...request, url: front.url }, noAnswer(request.action));
  if (answer.error !== undefined) throw new Error(answer.error);
  console.log(JSON.stringify(answer, null, 2));
}

if (isEntryPoint(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
