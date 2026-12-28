// R7: the host for real: a spawned process, a real Unix socket in a temp directory, real native-messaging frames.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ANY_RUNTIME, defaultManifestDir, encodeFrame, extensionIdForPath, frameReader, HOST_NAME, installHost, requireNode, socketPath, stableNodePath } from '../tools/host.js';

const HOST = fileURLToPath(new URL('../tools/host.js', import.meta.url));
// These tests start the host with whatever runs them, which need not be Node.
process.env[ANY_RUNTIME] = '1';
const ORIGIN = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/';

function tempDir() {
  // Short: a Unix socket path is limited to about 104 bytes on macOS.
  return realpathSync(mkdtempSync(join(tmpdir(), 'bth-')));
}

/** A host that has not heard from its extension yet. */
function launchHost(t, sock, origins = join(dirname(sock), 'origins.json')) {
  const child = spawn(process.execPath, [HOST, ORIGIN], {
    env: { ...process.env, BROWSER_TAB_HELPER_SOCK: sock, BROWSER_TAB_HELPER_COMMENT_ORIGINS: origins },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const fromHost = [];
  const waiters = [];
  child.stdout.on('data', frameReader((message) => {
    const waiter = waiters.shift();
    if (waiter) waiter(message);
    else fromHost.push(message);
  }));
  const exited = new Promise((done) => child.on('exit', done));
  const listening = new Promise((done, fail) => {
    child.stderr.on('data', (chunk) => {
      if (chunk.toString().includes('listening')) done();
    });
    child.on('exit', (code) => fail(new Error(`host exited early: ${code}`)));
  });
  t.after(async () => {
    child.kill();
    await exited;
    rmSync(dirname(dirname(sock)), { recursive: true, force: true });
  });
  return {
    child,
    sock,
    exited,
    nextRequest: () => (fromHost.length ? Promise.resolve(fromHost.shift()) : new Promise((done) => waiters.push(done))),
    answer: (message) => child.stdin.write(encodeFrame(message)),
    hello: async () => {
      child.stdin.write(encodeFrame({ hello: true }));
      await listening;
    },
  };
}

async function startHost(t, sock = join(tempDir(), 'cache', 'host.sock'), origins = undefined) {
  const host = launchHost(t, sock, origins);
  await host.hello();
  return host;
}

/** A client per the contract: writes its text, reads until the host closes. */
function ask(sock, text) {
  return new Promise((done, fail) => {
    const client = net.createConnection(sock, () => client.write(text));
    let answer = '';
    client.on('data', (chunk) => { answer += chunk; });
    client.on('end', () => done(answer));
    client.on('error', fail);
  });
}

test('a front request is answered with one line of JSON, then close', async (t) => {
  const host = await startHost(t);
  const answer = ask(host.sock, '{"type":"front"}\n');
  const request = await host.nextRequest();
  assert.equal(request.type, 'front');
  host.answer({ id: request.id, title: 'A page', url: 'https://a.test/', selection: 'picked' });
  const line = await answer;
  assert.ok(line.endsWith('\n'));
  assert.equal(line.indexOf('\n'), line.length - 1, 'exactly one line');
  assert.deepEqual(JSON.parse(line), { title: 'A page', url: 'https://a.test/', selection: 'picked' });
});

test('no selection is null, and only the contract fields go out', async (t) => {
  const host = await startHost(t);
  const answer = ask(host.sock, '{"type":"front"}\n');
  const { id } = await host.nextRequest();
  host.answer({ id, title: 'T', url: 'chrome://settings/', selection: null, extra: 'nope' });
  assert.deepEqual(JSON.parse(await answer), { title: 'T', url: 'chrome://settings/', selection: null });
});

test('a place request reaches the extension as one, and a front answer never carries a place', async (t) => {
  const host = await startHost(t);
  const place = { headings: [{ level: 1, text: 'Top' }], pointed: null, visible: 'Top', truncated: false };
  const window = { incognito: true, left: 0, top: 25, width: 1440, height: 900 };
  for (const [type, expected] of [['place', { place, window }], ['front', {}]]) {
    const answer = ask(host.sock, `{"type":"${type}"}\n`);
    const request = await host.nextRequest();
    assert.equal(request.type, type);
    host.answer({ id: request.id, title: 'T', url: 'https://a.test/', selection: null, place, window });
    assert.deepEqual(JSON.parse(await answer), { title: 'T', url: 'https://a.test/', selection: null, ...expected });
  }
});

test('a page that refuses scripts, in an unknown window, has a null place', async (t) => {
  const host = await startHost(t);
  const answer = ask(host.sock, '{"type":"place"}\n');
  const { id } = await host.nextRequest();
  host.answer({ id, title: 'T', url: 'chrome://settings/', selection: null });
  assert.deepEqual(JSON.parse(await answer), { title: 'T', url: 'chrome://settings/', selection: null, place: null });
});

test('a comment goes to the extension only for a listed origin, with its text whole', async (t) => {
  const dir = tempDir();
  const origins = join(dir, 'origins.json');
  const host = await startHost(t, join(dir, 'cache', 'host.sock'), origins);
  const send = (request) => ask(host.sock, `${JSON.stringify({ type: 'comment', ...request })}\n`).then(JSON.parse);
  const good = { note: 'Needs an example: <b>“naïve”</b> 🎉', url: 'https://blog.test/post#part', quote: 'some text' };

  assert.match((await send(good)).error, /not allowed/, 'no file means nowhere');
  writeFileSync(origins, '{"https://blog.test": true}');
  assert.match((await send(good)).error, /not a JSON list/);
  writeFileSync(origins, 'https://blog.test');
  assert.doesNotMatch((await send(good)).error, /blog/, 'the file is not quoted');
  writeFileSync(origins, '["https://blog.test"]');
  for (const [request, error] of [
    [{ ...good, url: 'https://blog.test.evil.test/post' }, /not allowed/],
    [{ ...good, url: 'http://blog.test/post' }, /not allowed/],
    [{ ...good, url: undefined }, /url/],
    [{ ...good, note: '  ' }, /note/],
    [{ ...good, quote: 7 }, /quote/],
  ]) assert.match((await send(request)).error, error);

  const answer = send(good);
  const { id, ...request } = await host.nextRequest();
  assert.equal(id, 1, 'the refused ones never reached the extension');
  assert.deepEqual(request, { type: 'comment', details: { action: 'add', ...good } });
  host.answer({ id, ok: true, quote: 'some text', extra: 'nope' });
  assert.deepEqual(await answer, { ok: true, quote: 'some text' });
});

test('comments: each action needs its fields, and answers with its own', async (t) => {
  const dir = tempDir();
  const origins = join(dir, 'origins.json');
  writeFileSync(origins, '["https://blog.test"]');
  const host = await startHost(t, join(dir, 'cache', 'host.sock'), origins);
  const send = (request) => ask(host.sock, `${JSON.stringify({ type: 'comments', url: 'https://blog.test/post', ...request })}\n`).then(JSON.parse);
  for (const [request, error] of [
    [{}, /unknown comments action/], [{ action: 'constructor' }, /unknown comments action/], [{ action: 'publish' }, /unknown comments action/],
    [{ action: 'add' }, /note/], [{ action: 'edit', id: '1' }, /note/], [{ action: 'edit', note: 'x' }, /id/], [{ action: 'remove' }, /id/],
    [{ action: 'send', url: 'https://other.test/' }, /not allowed/], [{ action: 'list', url: undefined }, /url/],
  ]) assert.match((await send(request)).error, error);

  const edited = send({ action: 'edit', id: 'c1', note: 'better' });
  const { id, details } = await host.nextRequest();
  assert.deepEqual(details, { action: 'edit', id: 'c1', note: 'better', url: 'https://blog.test/post' });
  host.answer({ id, ok: true, comment: 'c1', extra: 'nope' });
  assert.deepEqual(await edited, { ok: true, id: 'c1' }, "the comment's id, not the request's number");

  const listed = send({ action: 'list' });
  const comments = [{ id: 'c1', quote: 'q', note: 'n', intent: 'note' }];
  host.answer({ id: (await host.nextRequest()).id, ok: true, comments });
  assert.deepEqual(await listed, { ok: true, comments });
});

test('a character split across writes arrives whole', async (t) => {
  const dir = tempDir();
  const origins = join(dir, 'origins.json');
  writeFileSync(origins, '["https://blog.test"]');
  const host = await startHost(t, join(dir, 'cache', 'host.sock'), origins);
  const bytes = Buffer.from('{"type":"comment","note":"🎉","url":"https://blog.test/"}\n');
  const cut = bytes.indexOf(Buffer.from('🎉')) + 2;
  const client = net.createConnection(host.sock, () => {
    client.write(bytes.subarray(0, cut));
    setTimeout(() => client.write(bytes.subarray(cut)), 30);
  });
  client.on('error', () => {});
  assert.equal((await host.nextRequest()).details.note, '🎉');
  client.destroy();
});

test('an extension error comes back as {"error":str}', async (t) => {
  const host = await startHost(t);
  const answer = ask(host.sock, '{"type":"front"}\n');
  const { id } = await host.nextRequest();
  host.answer({ id, error: 'no front tab' });
  assert.deepEqual(JSON.parse(await answer), { error: 'no front tab' });
});

test('anything but a front request is refused without reaching the extension', async (t) => {
  const host = await startHost(t);
  assert.match(JSON.parse(await ask(host.sock, '{"type":"close-all"}\n')).error, /unknown request type/);
  assert.match(JSON.parse(await ask(host.sock, 'not json\n')).error, /not JSON/);
  assert.match(JSON.parse(await ask(host.sock, 'null\n')).error, /unknown request type/);
  const answer = ask(host.sock, '{"type":"front"}\n');
  const request = await host.nextRequest();
  assert.equal(request.id, 1, 'the refused requests never reached the extension');
  host.answer({ id: request.id, title: '', url: '', selection: null });
  await answer;
});

test('a silent extension gets an error rather than a hang', async (t) => {
  const host = await startHost(t);
  const answer = ask(host.sock, '{"type":"front"}\n');
  await host.nextRequest();
  assert.match(JSON.parse(await answer).error, /did not answer/);
});

test('concurrent clients each get their own answer', async (t) => {
  const host = await startHost(t);
  const first = ask(host.sock, '{"type":"front"}\n');
  const a = await host.nextRequest();
  const second = ask(host.sock, '{"type":"front"}\n');
  const b = await host.nextRequest();
  host.answer({ id: b.id, title: 'second', url: 'https://b.test/', selection: null });
  host.answer({ id: a.id, title: 'first', url: 'https://a.test/', selection: null });
  assert.equal(JSON.parse(await first).title, 'first');
  assert.equal(JSON.parse(await second).title, 'second');
});

test('frames split across writes still parse', async (t) => {
  const host = await startHost(t);
  const answer = ask(host.sock, '{"type":"front"}\n');
  const { id } = await host.nextRequest();
  const frame = encodeFrame({ id, title: 'slow', url: 'https://a.test/', selection: null });
  for (const byte of frame) host.child.stdin.write(Buffer.from([byte]));
  assert.equal(JSON.parse(await answer).title, 'slow');
});

test('a request split across writes still parses', async (t) => {
  const host = await startHost(t);
  const answer = new Promise((done, fail) => {
    const client = net.createConnection(host.sock, async () => {
      client.write('{"type":');
      await new Promise((later) => setTimeout(later, 20));
      client.write('"front"}\n');
    });
    let text = '';
    client.on('data', (chunk) => { text += chunk; });
    client.on('end', () => done(text));
    client.on('error', fail);
  });
  const { id } = await host.nextRequest();
  host.answer({ id, title: 'split', url: '', selection: null });
  assert.equal(JSON.parse(await answer).title, 'split');
});

test('the socket is mode 0600 in a 0700 directory, readable by the user alone', async (t) => {
  const host = await startHost(t);
  assert.ok(statSync(host.sock).isSocket());
  assert.equal(statSync(host.sock).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(host.sock)).mode & 0o777, 0o700);
});

test('an existing directory is tightened to 0700', async (t) => {
  const root = tempDir();
  const dir = join(root, 'cache');
  mkdirSync(dir, { mode: 0o755 });
  const host = await startHost(t, join(dir, 'host.sock'));
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.ok(existsSync(host.sock));
});

test('a stale socket file left by a crash is replaced', async (t) => {
  const root = tempDir();
  const dir = join(root, 'cache');
  mkdirSync(dir);
  const sock = join(dir, 'host.sock');
  writeFileSync(sock, 'stale');
  const host = await startHost(t, sock);
  assert.ok(statSync(sock).isSocket());
  const answer = ask(sock, '{"type":"front"}\n');
  const { id } = await host.nextRequest();
  host.answer({ id, title: 'live', url: '', selection: null });
  assert.equal(JSON.parse(await answer).title, 'live');
});

/** Which of these hosts answers on the socket. A host that had to take it back may need a moment, so this asks again. */
async function whoAnswers(sock, hosts) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const answer = await ask(sock, '{"type":"front"}\n').catch((error) => error);
    const { title } = answer instanceof Error ? {} : JSON.parse(answer);
    if (title) return hosts.find(({ child }) => String(child.pid) === title);
    if (Date.now() > deadline) throw new Error(`nobody answers: ${answer}`);
    await new Promise((later) => setTimeout(later, 50));
  }
}
const answerWithPid = async (host) => {
  for (;;) {
    const { id } = await host.nextRequest();
    host.answer({ id, title: String(host.child.pid), url: '', selection: null });
  }
};

// The goal these three hold: the extension's host always has its socket, also when a second one starts while it is starting.
test('hosts started at the same moment all start, and while one is left it answers', async (t) => {
  const sock = join(tempDir(), 'cache', 'host.sock');
  let left = await Promise.all(Array.from({ length: 4 }, () => startHost(t, sock)));
  left.forEach(answerWithPid);
  while (left.length > 1) {
    const holder = await whoAnswers(sock, left);
    holder.child.stdin.end();
    assert.equal(await holder.exited, 0);
    left = left.filter((host) => host !== holder);
  }
  assert.equal(await whoAnswers(sock, left), left[0]);
  assert.deepEqual(readdirSync(dirname(sock)), ['host.sock'], 'and nothing else is left in the folder');
});

test('a host whose socket was replaced takes it back when the other one is killed', async (t) => {
  const sock = join(tempDir(), 'cache', 'host.sock');
  const first = await startHost(t, sock);
  const second = await startHost(t, sock);
  [first, second].forEach(answerWithPid);
  assert.equal(await whoAnswers(sock, [first, second]), second, 'the last one started answers');
  second.child.kill('SIGKILL');
  await second.exited;
  assert.ok(existsSync(sock), 'a killed host leaves its socket behind');
  assert.equal(await whoAnswers(sock, [first]), first);
});

test('a host its extension never spoke to, as the browser can leave behind, does not take the socket', async (t) => {
  const sock = join(tempDir(), 'cache', 'host.sock');
  const leftBehind = launchHost(t, sock);
  const live = await startHost(t, sock);
  [leftBehind, live].forEach(answerWithPid);
  assert.equal(await whoAnswers(sock, [leftBehind, live]), live);
  // It was running all along: it takes the socket as soon as it hears something. Had it done so before, it would not again.
  await leftBehind.hello();
  assert.equal(await whoAnswers(sock, [leftBehind, live]), leftBehind);
});

test('when Chrome goes away the host exits and removes its socket', async (t) => {
  const host = await startHost(t);
  host.child.stdin.end();
  assert.equal(await host.exited, 0);
  assert.ok(!existsSync(host.sock));
});

test('run with no origin it prints usage rather than taking the socket', () => {
  const sock = join(tempDir(), 'host.sock');
  const result = spawnSync(process.execPath, [HOST], { env: { ...process.env, BROWSER_TAB_HELPER_SOCK: sock }, encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /usage/);
  assert.ok(!existsSync(sock));
});

test('the default socket path is the contract path', () => {
  // The default is macOS's; off macOS it throws, which the off-macOS test below covers.
  assert.match(socketPath({}, 'darwin'), /\/Library\/Caches\/browser-tab-helper\/host\.sock$/);
  assert.equal(socketPath({ BROWSER_TAB_HELPER_SOCK: '/tmp/x.sock' }), '/tmp/x.sock');
});

test('host install writes a working manifest into the directory it is pointed at', () => {
  const dir = join(tempDir(), 'hosts');
  const result = spawnSync(process.execPath, [HOST, 'install', 'abcdefghijklmnopabcdefghijklmnop', '--dir', dir], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const manifest = JSON.parse(readFileSync(join(dir, `${HOST_NAME}.json`), 'utf8'));
  assert.equal(manifest.name, HOST_NAME);
  assert.equal(manifest.type, 'stdio');
  assert.deepEqual(manifest.allowed_origins, ['chrome-extension://abcdefghijklmnopabcdefghijklmnop/']);
  accessSync(manifest.path, constants.X_OK);
  assert.ok(manifest.path.startsWith('/'), 'Chrome needs an absolute path');
});

test('the installed launcher starts the host with no PATH at all', async () => {
  const root = tempDir();
  const { launcherPath } = installHost({ dir: join(root, 'hosts'), extensionId: 'a'.repeat(32) });
  const sock = join(root, 'launched.sock');
  const child = spawn(launcherPath, [ORIGIN], { env: { BROWSER_TAB_HELPER_SOCK: sock, [ANY_RUNTIME]: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise((done) => child.on('exit', done));
  child.stdin.write(encodeFrame({ hello: true }));
  await new Promise((done) => child.stderr.on('data', (chunk) => { if (chunk.toString().includes('listening')) done(); }));
  assert.ok(statSync(sock).isSocket());
  child.stdin.end();
  assert.equal(await exited, 0);
});

test('host install defaults to the id of an unpacked extension loaded from the checkout', () => {
  const checkout = realpathSync(fileURLToPath(new URL('..', import.meta.url))).replace(/\/$/, '');
  const { extensionId } = installHost({ dir: join(tempDir(), 'hosts') });
  assert.equal(extensionId, extensionIdForPath(checkout));
});

test('an unpacked id is 32 letters from a to p', () => {
  // SHA-256 of "/x" begins b3d1db318671a024a7e4b433389f8820, mapped digit by digit (0 to a, f to p).
  assert.equal(extensionIdForPath('/x'), 'ldnbnldbighbkacekhoeledddijpiica');
  assert.match(extensionIdForPath('/some/checkout'), /^[a-p]{32}$/);
});

test('a bad id is refused', () => {
  const result = spawnSync(process.execPath, [HOST, 'install', 'NOT-AN-ID', '--dir', join(tempDir(), 'hosts')], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not an extension id/);
});

test('off macOS, the default paths fail clearly rather than pointing where the browser will not look', () => {
  assert.throws(() => defaultManifestDir('linux'), /macOS/);
  assert.throws(() => socketPath({}, 'linux'), /macOS/);
  assert.equal(socketPath({ BROWSER_TAB_HELPER_SOCK: '/tmp/x.sock' }, 'linux'), '/tmp/x.sock', 'an explicit path still works');
  assert.match(defaultManifestDir('darwin'), /Microsoft Edge\/NativeMessagingHosts$/);
});

test('off macOS, install with no directory says so; with one it still works', () => {
  // In a child with its own HOME: if this ever regresses, installHost writes to the default directory, which on a
  // developer's Mac is their real Chrome profile. It did exactly that once, when this test ran in-process.
  const home = tempDir();
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { homedir } from 'node:os';
    import { installHost } from ${JSON.stringify(HOST)};
    console.log(homedir());
    try {
      installHost({ extensionId: ${JSON.stringify('a'.repeat(32))}, platform: 'linux' });
      console.log('WROTE');
    } catch (error) {
      console.log(error.message);
    }`], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
  const [childHome, outcome] = child.stdout.trim().split('\n');
  assert.equal(childHome, home, 'the child cannot reach the real home');
  assert.match(outcome, /macOS/);
  assert.ok(!existsSync(join(home, 'Library')), 'nothing written');
  const dir = join(tempDir(), 'hosts');
  assert.ok(installHost({ dir, extensionId: 'a'.repeat(32), platform: 'linux' }).manifestPath.startsWith(dir));
});

test('the tools run when started through a symlink, as an npm bin is, and not when imported', async () => {
  const dir = tempDir();
  const link = join(dir, 'host');
  symlinkSync(HOST, link);
  const result = spawnSync(process.execPath, [link], { encoding: 'utf8' });
  assert.equal(result.status, 2, 'usage, which proves main ran');
  assert.match(result.stderr, /usage/);
  const imported = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(HOST)}); console.log('imported')`], { encoding: 'utf8' });
  assert.equal(imported.status, 0);
  assert.equal(imported.stdout.trim(), 'imported');
});

test('the launcher names Homebrew node by its opt link, which survives brew upgrade', () => {
  assert.equal(stableNodePath('/opt/homebrew/Cellar/node/26.13.0_2/bin/node'), '/opt/homebrew/opt/node/bin/node');
  assert.equal(stableNodePath('/usr/local/Cellar/node@22/22.11.0/bin/node'), '/usr/local/opt/node@22/bin/node');
  assert.equal(stableNodePath('/Users/me/.local/share/mise/installs/node/22/bin/node'), '/Users/me/.local/share/mise/installs/node/22/bin/node');
});

test('only Node installs or runs the host', () => {
  assert.doesNotThrow(() => requireNode({ node: '22.0.0' }, {}));
  for (const other of ['bun', 'deno', 'electron']) {
    assert.throws(() => requireNode({ node: '22.0.0', [other]: '1.0' }, {}), new RegExp(`Node.*${other}`));
    assert.doesNotThrow(() => requireNode({ node: '22.0.0', [other]: '1.0' }, { [ANY_RUNTIME]: '1' }));
  }
});

test('under another runtime the host starts nothing and install writes nothing', { skip: process.versions.bun ? false : 'this is Node' }, () => {
  const dir = tempDir();
  const env = { ...process.env, BROWSER_TAB_HELPER_SOCK: join(dir, 'c', 'h.sock') };
  delete env[ANY_RUNTIME];
  for (const args of [[ORIGIN], ['install', '--dir', join(dir, 'hosts')]]) {
    const { status, stdout, stderr } = spawnSync(process.execPath, [HOST, ...args], { env, encoding: 'utf8', timeout: 5000 });
    assert.deepEqual([status, stdout], [1, '']);
    assert.match(stderr, /needs Node/);
  }
  assert.ok(!existsSync(join(dir, 'c')) && !existsSync(join(dir, 'hosts')));
});
