// R11: the chat server's address and credential, and one request to it. Stand-in files and a stand-in server only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callCockpit, readCockpit } from '../tools/cockpit.js';

const SECRET = 'stand-in.secret-1';
const file = (content, mode = 0o600) => {
  const path = join(mkdtempSync(join(tmpdir(), 'bth-')), 'config.json');
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
  chmodSync(path, mode);
  return path;
};
const read = (content, mode) => readCockpit({ env: {}, path: file(content, mode) });
const failure = async (fn) => {
  try {
    await fn();
  } catch (error) {
    return error.message;
  }
  throw new Error('it did not fail');
};

test('the file\'s address and credential, or the environment\'s pair, and never one from each', () => {
  assert.deepEqual(read({ url: 'https://chat.test/', token: SECRET }), { url: 'https://chat.test', token: SECRET, readsNeedToken: false });
  assert.equal(read({ url: 'https://chat.test', token: SECRET, reads_need_token: true }).readsNeedToken, true);
  const path = file({ url: 'https://chat.test', token: SECRET });
  assert.deepEqual(readCockpit({ env: { LARRY_COCKPIT_URL: 'http://127.0.0.1:9' }, path }), { url: 'http://127.0.0.1:9', token: '', readsNeedToken: false });
  assert.throws(() => readCockpit({ env: { LARRY_COCKPIT_TOKEN: SECRET }, path }), /set both/);
});

test('a credential file others can read is refused, unless it holds no credential', () => {
  for (const mode of [0o644, 0o640, 0o604]) assert.throws(() => read({ url: 'https://chat.test', token: SECRET }, mode), /private/);
  assert.equal(read({ url: 'https://chat.test' }, 0o644).token, '');
});

test('plain http is only for this Mac and the private network', () => {
  for (const url of ['http://localhost:1', 'http://127.0.0.1:1', 'http://[::1]:1', 'http://100.64.1.2', 'http://100.127.0.1', 'http://[fd7a:115c:a1e0::1]', 'http://box.example-tail.ts.net']) {
    assert.equal(read({ url }).url, url);
  }
  for (const url of ['http://chat.test', 'http://100.63.0.1', 'http://100.128.0.1', 'http://10.0.0.1', 'http://127.0.0.1.evil.test', 'http://ts.net.evil.test']) {
    assert.throws(() => read({ url }), /https/, url);
  }
});

test('no message repeats what is in the file', async () => {
  for (const content of [
    `${SECRET} is not JSON`, [SECRET], { token: SECRET }, { url: 7, token: SECRET }, { url: `https://u:${SECRET}@chat.test` },
    { url: `https://chat.test/?t=${SECRET}` }, { url: `ftp://${SECRET}` }, { url: 'https://chat.test', token: `${SECRET}\n` },
    { url: 'https://chat.test', token: { a: SECRET } },
  ]) assert.doesNotMatch(await failure(() => read(content)), /secret|chat\.test/, JSON.stringify(content));
  assert.match(await failure(() => readCockpit({ env: {}, path: '/nowhere/secret/config.json' })), /not set up/);
});

async function standIn(t, answer) {
  const got = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      got.push({ method: request.method, url: request.url, headers: request.headers, body });
      answer(response, request);
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { got, url: `http://127.0.0.1:${server.address().port}` };
}
const json = (value, status = 200) => (response) => {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(value));
};

test('a write carries the credential, a read only where reads need it', async (t) => {
  const { got, url } = await standIn(t, json({ ok: true, messages: [] }));
  const at = { url, token: SECRET, readsNeedToken: false };
  await callCockpit(at, { path: '/page-chat', body: { text: 'é “x” 🎉' } });
  await callCockpit(at, { path: '/page-chat?page=x' });
  await callCockpit({ ...at, readsNeedToken: true }, { path: '/page-chat?page=x' });
  await callCockpit({ ...at, token: '' }, { path: '/page-chat', body: {} });
  assert.deepEqual(got.map((r) => [r.method, r.headers.authorization, r.headers.origin]), [
    ['POST', `Bearer ${SECRET}`, undefined], ['GET', undefined, undefined], ['GET', `Bearer ${SECRET}`, undefined], ['POST', undefined, url],
  ]);
  assert.equal(got[0].headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(got[0].body), { text: 'é “x” 🎉' });
});

test('a redirect is not followed, so the credential goes nowhere else', async (t) => {
  const other = await standIn(t, json({ ok: true }));
  for (const status of [301, 302, 307, 308]) {
    const { url } = await standIn(t, (response) => { response.writeHead(status, { location: `${other.url}/x` }); response.end(); });
    assert.match(await failure(() => callCockpit({ url, token: SECRET }, { path: '/page-chat', body: {} })), /redirect/);
  }
  assert.equal(other.got.length, 0);
});

test('a proxy in the environment never sees the request, the credential included', async (t) => {
  const proxy = await standIn(t, json({ ok: true }));
  const direct = await standIn(t, json({ ok: true, messages: ['direct'] }));
  const names = ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY', 'no_proxy', 'NO_PROXY', 'NODE_USE_ENV_PROXY'];
  const before = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  t.after(() => { for (const name of names) if (before[name] === undefined) delete process.env[name]; else process.env[name] = before[name]; });
  for (const name of names) process.env[name] = /^no_/i.test(name) ? '' : name === 'NODE_USE_ENV_PROXY' ? '1' : proxy.url;
  // Another name for this Mac: a runtime may spare 127.0.0.1 by itself.
  const url = direct.url.replace('127.0.0.1', 'localhost');
  assert.deepEqual((await callCockpit({ url, token: SECRET }, { path: '/page-chat', body: {} })).messages, ['direct']);
  await callCockpit({ url, token: SECRET, readsNeedToken: true }, { path: '/page-chat?page=x' });
  const nowhere = await failure(() => callCockpit({ url: 'http://100.64.0.9:9', token: SECRET }, { path: '/page-chat', body: {} }, 300));
  assert.match(nowhere, /no answer/);
  assert.deepEqual([proxy.got, direct.got.length], [[], 2]);
});

test('a write says when it may have gone all the same, and not when it was refused', async (t) => {
  const outcome = async (answer) => {
    const { url } = await standIn(t, answer);
    return callCockpit({ url, token: SECRET }, { path: '/page-chat', body: {} }, 200).then(() => 'taken', ({ unknown }) => unknown === true);
  };
  assert.equal(await outcome(() => {}), true);
  assert.equal(await outcome(json({}, 502)), true);
  assert.equal(await outcome((response) => response.end('half an ans')), true);
  assert.equal(await outcome(json({ ok: false, error: 'x' })), false);
  assert.equal(await outcome(json({}, 400)), false);
  assert.equal(await outcome(json({}, 403)), false);
});

test('every failure is in plain words, without the address, the credential or the server\'s own text', async (t) => {
  const words = async (answer, request = { path: '/page-chat', body: {} }, ms) => {
    const { url } = await standIn(t, answer);
    const message = await failure(() => callCockpit({ url, token: SECRET }, request, ms));
    assert.doesNotMatch(message, /127\.0\.0\.1|secret|private words/i);
    return message;
  };
  assert.match(await words(json({ ok: false, error: 'private words' }, 403)), /refused this Mac \(HTTP 403\)/);
  assert.match(await words(json({ ok: false, error: 'private words' }, 500)), /HTTP 500/);
  assert.match(await words(json({ ok: false, error: 'private words' })), /did not say ok/);
  assert.match(await words((response) => response.end('private words')), /did not say ok/);
  assert.match(await words(() => {}, undefined, 80), /may have gone.*safe/);
  assert.match(await words(() => {}, { path: '/page-chat?page=x' }, 80), /^no answer from the chat server$/);
  assert.match(await words((response) => response.destroy()), /may have gone/);
  const gone = await failure(() => callCockpit({ url: 'http://127.0.0.1:1', token: SECRET }, { path: '/page-chat', body: {} }));
  assert.doesNotMatch(gone, /127|secret/);
});
