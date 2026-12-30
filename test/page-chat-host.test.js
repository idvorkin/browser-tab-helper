// R11: the host's half for real: a spawned host, native-messaging frames, a stand-in server and stand-in files.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLICK_LOG_BYTES } from '../tools/click-log.js';
import { ANY_RUNTIME, encodeFrame, frameReader } from '../tools/host.js';
import { CARDS_ANSWER } from './cards-answer.js';

const HOST = fileURLToPath(new URL('../tools/host.js', import.meta.url));
const SECRET = 'stand-in.secret-1';

async function start(t, { blocked = ['work.example'], answer } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'bth-'));
  const got = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      got.push({ method: request.method, url: request.url, auth: request.headers.authorization, body: body && JSON.parse(body) });
      const { status = 200, value } = answer?.(request) ?? { value: { ok: true, thread: 'private-key', messages: [], receipts: {} } };
      response.writeHead(status);
      response.end(JSON.stringify(value));
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const list = join(dir, 'block.json');
  const config = join(dir, 'config.json');
  if (blocked) writeFileSync(list, JSON.stringify(blocked));
  writeFileSync(config, JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, token: SECRET }), { mode: 0o600 });
  // A proxy that is not there: a host that used it would fail every test here. Node reads this only as it starts.
  const proxy = Object.fromEntries(['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY'].map((name) => [name, 'http://127.0.0.1:1']));
  const env = { ...process.env, ...proxy, NODE_USE_ENV_PROXY: '1', NO_PROXY: '', no_proxy: '', [ANY_RUNTIME]: '1', HOME: dir, BROWSER_TAB_HELPER_SOCK: join(dir, 'c', 'h.sock'), BROWSER_TAB_HELPER_COMMENT_BLOCK: list, BROWSER_TAB_HELPER_CHAT_CONFIG: config };
  delete env.LARRY_COCKPIT_URL;
  delete env.BROWSER_TAB_HELPER_COMMENT_LOG; // So that the log is in the stand-in home.
  delete env.LARRY_COCKPIT_TOKEN;
  const child = spawn(process.execPath, [HOST, 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let log = '';
  const waiting = new Map();
  const others = [];
  child.stdout.on('data', frameReader((message) => (message.answer === undefined ? others.push(message) : waiting.get(message.answer)?.(message))));
  child.stdin.write(encodeFrame({ hello: true }));
  await new Promise((done) => child.stderr.on('data', (chunk) => { log += chunk; if (log.includes('listening')) done(); }));
  t.after(async () => {
    const exited = new Promise((done) => child.on('exit', done));
    child.kill();
    await exited;
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let next = 1;
  return {
    dir, got, list, others, env, child, log: () => log,
    ask: (ask, what = {}) => new Promise((done) => {
      const askId = next++;
      waiting.set(askId, ({ answer: _, ...rest }) => done(rest));
      child.stdin.write(encodeFrame({ ask, askId, ...what }));
    }),
  };
}

const NOTE = { page_url: 'https://user:tok3n@a.test/story?session=tok3n#tok3n', title: 'A story', text: '"words" — note', id: 'blog-1234abcd' };

test('a comment goes with its fields and no more, and the answer without the thread\'s own key', async (t) => {
  const host = await start(t, { answer: () => ({ value: { ok: true, thread: 'private-key', messages: [{ id: 'blog-1234abcd', who: 'reader', ts: 'T', text: 'x', receipt: 'received', secret: 'private-key' }], title: 'private-key' } }) });
  const out = await host.ask('page-chat-send', { ...NOTE, extra: 'tok3n' });
  assert.deepEqual(out, { ok: true, messages: [{ id: 'blog-1234abcd', who: 'reader', ts: 'T', text: 'x', receipt: 'received' }], receipts: {} });
  assert.deepEqual(host.got, [{
    method: 'POST', url: '/page-chat', auth: `Bearer ${SECRET}`,
    body: { page_url: 'https://a.test/story', title: 'A story', text: '"words" — note', id: 'blog-1234abcd' },
  }]);
  assert.doesNotMatch(host.log(), /story|words|a\.test|127\.0\.0\.1|secret/);
});

test('a read names the page and no token, and a video by its id', async (t) => {
  const host = await start(t);
  await host.ask('page-chat-read', { page: NOTE.page_url, after: 'm1' });
  await host.ask('page-chat-read', { page: 'https://www.youtube.com/watch?v=abc&si=tok3n' });
  assert.deepEqual(host.got.map(({ url }) => [...new URL(url, 'http://x').searchParams]), [
    [['page', 'https://a.test/story'], ['after', 'm1']],
    [['page', 'https://www.youtube.com/watch?v=abc'], ['keep_query', 'v']],
  ]);
});

test('the host checks the block list itself, each time, for sending and for reading', async (t) => {
  const host = await start(t);
  const both = async (page) => [await host.ask('page-chat-send', { ...NOTE, page_url: page }), await host.ask('page-chat-read', { page })];
  for (const page of ['https://work.example/x', 'https://a.work.example/', 'https://work.example./', 'file:///etc/hosts', undefined]) {
    for (const out of await both(page)) assert.equal(out.ok, false, page);
  }
  assert.match((await both('https://a.work.example/'))[0].error, /block list/);
  for (const broken of ['["https://x"]', 'tok3n']) {
    writeFileSync(host.list, broken);
    for (const out of await both('https://a.test/')) assert.match(out.error, /set up/);
  }
  assert.equal(host.got.length, 0, 'nothing reached the server');
  writeFileSync(host.list, '["work.example"]');
  assert.equal((await both('https://a.test/'))[0].ok, true, 'a change counts at once');
});

test('the extension can ask for the list, or for what is wrong with it', async (t) => {
  const host = await start(t);
  assert.deepEqual(await host.ask('page-chat-sites'), { ok: true, sites: ['work.example'] });
  writeFileSync(host.list, '["work.example"');
  assert.deepEqual(await host.ask('page-chat-sites'), { ok: false, error: 'the block list is not a JSON list' });
});

// Source: the request that comments need no block list, since only a press starts them.
test('without a block list the host says that no site is blocked, and sends and reads', async (t) => {
  const host = await start(t, { blocked: null });
  assert.deepEqual(await host.ask('page-chat-sites'), { ok: true, sites: [] });
  await host.ask('page-chat-send', NOTE);
  await host.ask('page-chat-read', { page: 'https://a.test/story' });
  assert.deepEqual(host.got.map(({ method }) => method), ['POST', 'GET']);
});

test('a message that cannot be right never leaves', async (t) => {
  const host = await start(t);
  for (const bad of [{ text: '' }, { text: '  ' }, { text: 7 }, { text: 'x'.repeat(4001) }, { id: 'short' }, { id: 'a b c d e f g' }, { id: undefined }, { title: { a: 1 } }]) {
    assert.equal((await host.ask('page-chat-send', { ...NOTE, ...bad })).ok, false, JSON.stringify(bad).slice(0, 40));
  }
  assert.equal((await host.ask('page-chat-read', { page: 'https://a.test/', after: { a: 1 } })).ok, false);
  assert.match((await host.ask('page-chat-nonsense')).error, /unknown/);
  assert.equal(host.got.length, 0);
  assert.equal((await host.ask('page-chat-send', { ...NOTE, text: '🎉'.repeat(4000) })).ok, true, 'counted in characters, as the server does');
});

test('a very long conversation comes back with its newest part, under the browser\'s limit', async (t) => {
  const messages = Array.from({ length: 200 }, (_, i) => ({ id: `m${i}`, who: 'larry', ts: 'T', text: `${i} ${'é'.repeat(6000)}` }));
  const host = await start(t, { answer: () => ({ value: { ok: true, messages, receipts: {} } }) });
  const out = await host.ask('page-chat-read', { page: 'https://a.test/' });
  assert.ok(Buffer.byteLength(JSON.stringify(out)) < 1024 * 1024);
  assert.equal(out.messages.at(-1).id, 'm199');
  assert.ok(out.messages.length > 20 && out.messages.length < 200);
});

// Source: the request that the extension's page chat shows the blog's question cards (blog pull request 1256).
test('the question cards come with their messages, and nothing else the server adds', async (t) => {
  const secret = CARDS_ANSWER.cards.map((card) => ({ ...card, secret: 'private-key' }));
  const host = await start(t, { answer: () => ({ value: { ...CARDS_ANSWER, cards: secret } }) });
  assert.deepEqual(await host.ask('page-chat-read', { page: 'https://a.test/' }), CARDS_ANSWER);
});

test('a later read has only the new messages, and still every card', async (t) => {
  const newest = CARDS_ANSWER.messages.slice(-1);
  const host = await start(t, { answer: () => ({ value: { ...CARDS_ANSWER, messages: newest } }) });
  const out = await host.ask('page-chat-read', { page: 'https://a.test/', after: 'b2c3d4e5f6a1' });
  assert.deepEqual([out.messages, out.cards], [newest, CARDS_ANSWER.cards]);
});

/** A thread of `count` questions, each with its answer and its card. */
const longThread = (count, words) => {
  const ids = Array.from({ length: count }, (_, i) => [`question-${i}`, `answer-${i}`]);
  return {
    ok: true, receipts: {},
    messages: ids.flatMap(([q, a]) => [{ id: q, who: 'igor', ts: 'T', text: 'Why?' }, { id: a, who: 'larry', ts: 'T', text: 'é'.repeat(words) }]),
    cards: ids.map(([q, a]) => ({ id: q, title: 'Why?', state: 'answered', says: 'Answered', rows: [q, a], answer: a, more: [{ id: a, words: 'é'.repeat(240) }] })),
  };
};

test('a very long conversation keeps the cards of the messages it keeps, under the browser\'s limit', async (t) => {
  const host = await start(t, { answer: () => ({ value: longThread(200, 6000) }) });
  const out = await host.ask('page-chat-read', { page: 'https://a.test/' });
  assert.ok(Buffer.byteLength(JSON.stringify(out)) < 1024 * 1024);
  const kept = new Set(out.messages.map(({ id }) => id));
  assert.ok(kept.has('answer-199') && !kept.has('answer-0'));
  assert.deepEqual(out.cards.map(({ answer }) => answer), [...kept].filter((id) => id.startsWith('answer-')));
});

test('cards too big for one answer stay away, all of them, so the messages show as before', async (t) => {
  const host = await start(t, { answer: () => ({ value: longThread(1500, 1) }) });
  const out = await host.ask('page-chat-read', { page: 'https://a.test/' });
  assert.deepEqual([out.messages.length, 'cards' in out], [3000, false]);
});

test('a follow-up names the question it is about, and a name that is none never leaves', async (t) => {
  const host = await start(t);
  assert.equal((await host.ask('page-chat-send', { ...NOTE, reply_to: 'pc-policy01' })).ok, true);
  assert.equal(host.got[0].body.reply_to, 'pc-policy01');
  for (const reply_to of ['', 'short', 'pc policy 01', 'x'.repeat(65), 7, null, { id: 'pc-policy01' }, ['pc-policy01']]) {
    assert.match((await host.ask('page-chat-send', { ...NOTE, reply_to })).error, /question this is about/, JSON.stringify(reply_to));
  }
  assert.equal(host.got.length, 1);
});

// Source: the goal that the bar's dot shows Larry's real state. The answers are shaped as the server's GET /larry/status.
test('how Larry is comes from the server\'s own address for it, with no page, no credential and nothing else', async (t) => {
  const said = [
    { ok: true, state: 'idle', queued: 0, since: '2026-12-29T10:00:00-08:00', updated: '2026-12-29T10:58:03-08:00', why: 'idle' },
    { ok: true, state: 'down', queued: null, since: null, updated: null, why: 'no watcher state' },
    { ok: true, messages: [], receipts: {} },
  ];
  const host = await start(t, { answer: () => ({ value: said.shift() }) });
  assert.deepEqual(await host.ask('larry-status', { page: NOTE.page_url }), { ok: true, state: 'idle', why: 'idle', queued: 0 });
  assert.deepEqual(await host.ask('larry-status'), { ok: true, state: 'down', why: 'no watcher state' });
  assert.equal((await host.ask('larry-status')).ok, false, 'a server that does not say');
  assert.deepEqual(host.got[0], { method: 'GET', url: '/larry/status', auth: undefined, body: '' });
});

test('a server that is down is an answer, and the host goes on', async (t) => {
  const host = await start(t, { answer: () => ({ status: 502, value: 'private words' }) });
  assert.deepEqual(await host.ask('page-chat-read', { page: 'https://a.test/' }), { ok: false, error: 'the chat server said no (HTTP 502)' });
  assert.equal((await host.ask('page-chat-sites')).ok, true);
});

test('a send that may have gone says so to the extension', async (t) => {
  const host = await start(t, { answer: () => ({ status: 502, value: {} }) });
  assert.deepEqual(await host.ask('page-chat-send', NOTE), { ok: false, error: 'the chat server said no (HTTP 502)', unknown: true });
  assert.equal((await host.ask('page-chat-send', { ...NOTE, text: '' })).unknown, undefined);
});

test('a program on the socket can neither send nor read this way', async (t) => {
  const host = await start(t);
  for (const type of ['page-chat-send', 'page-chat-read', 'page-chat-sites', 'page-talk-send', 'larry-status']) {
    const answer = await new Promise((done) => {
      const client = net.createConnection(host.env.BROWSER_TAB_HELPER_SOCK, () => client.write(`${JSON.stringify({ type, ask: type, askId: 1, ...NOTE })}\n`));
      let text = '';
      client.on('data', (chunk) => { text += chunk; });
      client.on('end', () => done(JSON.parse(text)));
    });
    assert.match(answer.error, /unknown request type/);
  }
  assert.deepEqual([host.got, host.others], [[], []]);
});

// Source: the request that a page opened with the extension has the Talk of the blog.
const TALK = {
  page_url: 'https://www.youtube.com/watch?v=abc&si=tok3n', title: 'A video', id: 'pt-1234abcd', mime: 'audio/webm;codecs=opus', audio: 'd2VibQ==', duration_ms: 1200,
  trace: [{ t: 5, k: 'move', p: 'mouse', x: 1, y: 2, i: 0, w: 'fox', secret: 'tok3n' }], targets: [{ tag: 'p', heading: 'Setup', quote: 'The fox.', id: 'tok3n' }],
};

test('a recording goes to its own address with its fields and no more, and names a video by its id', async (t) => {
  const host = await start(t, { answer: () => ({ value: { ok: true, thread: 'private-key', transcript: 'private words', text_used: false } }) });
  assert.deepEqual(await host.ask('page-talk-send', { talk: { ...TALK, extra: 'tok3n' } }), { ok: true, text_used: false });
  const [{ method, url, auth, body }, ...more] = host.got;
  assert.deepEqual([method, url, auth, more], ['POST', '/point-review', `Bearer ${SECRET}`, []]);
  assert.deepEqual(body, {
    page_url: 'https://www.youtube.com/watch?v=abc', title: 'A video', id: 'pt-1234abcd', mime: 'audio/webm;codecs=opus', audio: 'd2VibQ==', duration_ms: 1200, keep_query: ['v'],
    trace: [{ t: 5, k: 'move', p: 'mouse', x: 1, y: 2, i: 0, w: 'fox' }], targets: [{ tag: 'p', heading: 'Setup', quote: 'The fox.' }],
  });
  assert.doesNotMatch(host.log(), /video|youtube|private|tok3n/);
});

test('a recording for a blocked site, or a broken one, goes nowhere', async (t) => {
  const host = await start(t);
  for (const [change, why] of [
    [{ page_url: 'https://mail.work.example/' }, /block list/], [{ audio: '' }, /empty/], [{ audio: 'not base64!' }, /empty/],
    [{ mime: 'text/html' }, /kind/], [{ duration_ms: -1 }, /length/], [{ id: 'x' }, /id/], [{ audio: 'A'.repeat(11 * 1024 * 1024 + 1) }, /too long/],
  ]) assert.match((await host.ask('page-talk-send', { talk: { ...TALK, ...change } })).error, why);
  assert.equal((await host.ask('page-talk-send')).ok, false);
  assert.deepEqual(host.got, []);
});

// Source: the ask for a log on this Mac with site names only, never a path, the page's text or what was typed.
test('the click log is this user\'s alone, holds only names and numbers, and works with a broken block list', async (t) => {
  const host = await start(t, { blocked: 'broken' });
  const file = join(host.dir, 'Library', 'Logs', 'browser-tab-helper', 'comment-clicks.jsonl');
  const at = '2026-12-28T20:22:00.000Z';
  const fine = { at, click: 7, event: 'end', version: '0.1.0', site: 'x.com', from: 'page', result: 'refused', reason: 'password-field', ms: 16, steps: [{ step: 'address', ms: 3 }], frames: { asked: 2, masked: 1, silent: 0 } };
  const out = await host.ask('comment-log', { entries: [
    { ...fine, title: 'tok3n', url: 'https://x.com/tok3n', steps: [{ step: 'address', ms: 3, error: 'tok3n' }, { step: 'tok3n', ms: 1 }], frames: { ...fine.frames, text: 'tok3n' } },
    { at, click: 8, event: 'start', site: 'x.com/tok3n', version: 'tok3n', result: 'tok3n', reason: 'cannot access tok3n', ms: 'tok3n' },
    { note: 'tok3n' }, 'tok3n', null,
  ] });
  assert.deepEqual(out, { ok: true });
  assert.deepEqual(readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line)), [fine, { at, click: 8, event: 'start' }]);
  assert.deepEqual([statSync(file).mode & 0o777, statSync(join(file, '..')).mode & 0o777], [0o600, 0o700]);

  const next = { ...fine, click: 9 };
  await host.ask('comment-log', { entries: [fine, next] });
  assert.deepEqual(readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line).click), [7, 8, 9], 'handed over again, written once');

  writeFileSync(file, 'x'.repeat(CLICK_LOG_BYTES));
  await host.ask('comment-log', { entries: [{ ...fine, click: 10 }] });
  assert.deepEqual([JSON.parse(readFileSync(file, 'utf8')).click, statSync(`${file}.1`).size], [10, CLICK_LOG_BYTES]);
});
