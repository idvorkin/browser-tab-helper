// R7: the comments command line. The host is tested in host.test.js, the page's side in test/e2e.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { noAnswer } from '../src/lib/comments.js';
import { parseArgs } from '../tools/comments.js';

const TOOL = fileURLToPath(new URL('../tools/comments.js', import.meta.url));

test('comments.js: every action from its words', () => {
  const type = 'comments';
  assert.deepEqual(parseArgs(['list']), { type, action: 'list' });
  assert.deepEqual(parseArgs(['send']), { type, action: 'send' });
  assert.deepEqual(parseArgs(['add', 'needs', 'an example']), { type, action: 'add', note: 'needs an example' });
  assert.deepEqual(parseArgs(['add', '--quote', 'some text', 'why?']), { type, action: 'add', quote: 'some text', note: 'why?' });
  assert.deepEqual(parseArgs(['edit', 'c1', 'new', 'words']), { type, action: 'edit', id: 'c1', note: 'new words' });
  assert.deepEqual(parseArgs(['remove', 'c1']), { type, action: 'remove', id: 'c1' });
  for (const bad of [[], ['publish'], ['add'], ['add', '--quote'], ['edit', 'c1'], ['remove'], ['send', 'all'], ['remove', 'c1', 'c2']]) {
    assert.throws(() => parseArgs(bad), Error, bad.join(' '));
  }
});

/** Runs the tool against a stand-in host that answers each request with `answers(request)`; undefined hangs up. */
async function run(t, args, answers) {
  const dir = mkdtempSync(join(tmpdir(), 'bth-'));
  const sock = join(dir, 's.sock');
  const asked = [];
  const server = net.createServer((socket) => socket.once('data', (data) => {
    asked.push(JSON.parse(data));
    const answer = answers(asked.at(-1));
    socket.end(answer === undefined ? '' : `${JSON.stringify(answer)}\n`);
  }));
  await new Promise((done) => server.listen(sock, done));
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });
  const child = spawn(process.execPath, [TOOL, ...args], { env: { ...process.env, BROWSER_TAB_HELPER_SOCK: sock } });
  let [out, err] = ['', ''];
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { err += chunk; });
  const code = await new Promise((done) => child.on('close', done));
  return { asked, out, err, code };
}

const front = { title: 'T', url: 'https://blog.test/post#part', selection: null };

test('comments.js names the page in front, and prints the answer', async (t) => {
  const { asked, out, code } = await run(t, ['remove', 'c1'], ({ type }) => (type === 'front' ? front : { ok: true, id: 'c1' }));
  assert.deepEqual(asked, [{ type: 'front' }, { type: 'comments', action: 'remove', id: 'c1', url: front.url }]);
  assert.deepEqual(JSON.parse(out), { ok: true, id: 'c1' });
  assert.equal(code, 0);
});

test('comments.js: a refusal fails, and a send with no answer is unknown and not tried again', async (t) => {
  const refused = await run(t, ['list'], ({ type }) => (type === 'front' ? front : { error: 'comments are not allowed on this site' }));
  assert.equal(refused.code, 1);
  assert.match(refused.err, /not allowed/);
  const lost = await run(t, ['send'], ({ type }) => (type === 'front' ? front : undefined));
  assert.equal(lost.code, 1);
  assert.equal(lost.err.trim(), noAnswer('send'));
  assert.equal(lost.asked.length, 2, 'sent once');
});
