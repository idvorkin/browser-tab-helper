// R11: the script that carries the tool into a page, on a stand-in document and storage.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { pageAddress, queryNames } from '../src/lib/page-chat.js';

const CODE = readFileSync(new URL('../src/content/comments.js', import.meta.url), 'utf8');
const settle = () => new Promise((done) => setTimeout(done, 10));

// The extension's side of a port, with the recorder's document at the other end.
function recorderPort() {
  const [heard, gone] = [[], []];
  return {
    said: [], closed: 0,
    onMessage: { addListener: (fn) => heard.push(fn) }, onDisconnect: { addListener: (fn) => gone.push(fn) },
    postMessage(message) { this.said.push(message); }, disconnect() { this.closed += 1; },
    says: (message) => heard.forEach((fn) => fn(message)), ends: () => gone.forEach((fn) => fn()),
  };
}

function page({ href = 'https://a.test/story', held = {}, fails = false, stale = false, contentType = 'text/html' } = {}) {
  const url = new URL(href);
  const listeners = [];
  const state = { held, fails, sent: [], reply: { ok: true, messages: [] }, attached: [], modes: [], closes: { ok: true }, talk: 'idle', inRoot: [], windowListeners: {}, home: { attributes: {}, setAttribute(name, value) { this.attributes[name] = value; } } };
  state.said = () => state.inRoot.map(({ textContent }) => textContent)[0] ?? null;
  const timers = [];
  const changed = (changes) => listeners.forEach((fn) => fn(changes, 'local'));
  const context = {
    URL, URLSearchParams, structuredClone, console, Blob, atob, performance,
    setTimeout: (fn) => timers.push(fn), clearTimeout: () => {},
    addEventListener: (type, fn) => { (state.windowListeners[type] ??= new Set()).add(fn); },
    removeEventListener: (type, fn) => state.windowListeners[type]?.delete(fn),
    location: url,
    document: {
      title: 'A title', contentType, getElementById: () => (stale ? {} : null),
      createElement: () => ({
        style: {},
        setAttribute() {},
        attachShadow: ({ mode }) => { state.modes.push(mode); return { closed: true, addEventListener() {}, children: [state.home], querySelector: (name) => (name === '#blog-annot-talk' ? { getAttribute: () => state.talk } : null), append: (el) => { if (!state.inRoot.includes(el)) state.inRoot.push(el); } }; },
        remove() { for (const list of [state.attached, state.inRoot]) if (list.includes(this)) list.splice(list.indexOf(this), 1); },
      }),
      documentElement: { append: (el) => state.attached.push(el) },
    },
    chrome: {
      runtime: { id: 'ours', getManifest: () => ({ name: 'The Helper' }), sendMessage: async (message) => { state.sent.push(message); return state.reply; }, connect: () => { state.port = recorderPort(); return state.port; } },
      storage: {
        local: {
          get: async () => structuredClone(state.held),
          set: async (values) => {
            if (state.fails) throw new Error('quota');
            const changes = Object.fromEntries(Object.entries(values).map(([key, newValue]) => [key, { newValue }]));
            Object.assign(state.held, values);
            changed(changes);
          },
          remove: async (key) => { if (state.fails) throw new Error('quota'); delete state.held[key]; changed({ [key]: {} }); },
        },
        onChanged: { addListener: (fn) => listeners.push(fn), removeListener: (fn) => listeners.splice(listeners.indexOf(fn), 1) },
      },
    },
  };
  context.window = context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(CODE, context);
  const tool = context.browserTabHelperComments;
  // What annotate.js does as far as this script can tell.
  const boot = () => { context.blogAnnotate = { close: () => { if (state.closes.ok) context.blogAnnotate = undefined; return state.closes; } }; };
  const retry = async () => { for (const fn of timers.splice(0)) fn(); await settle(); };
  return { context, state, tool, boot, retry, changed, listeners, url, async open(names = [], articleRule) { const out = await tool.prepare(names, articleRule); boot(); return out.ok ? tool.show() : out; } };
}

test('the tool gets a closed root, an own way to send, and its host only once it runs', async () => {
  const it = page();
  assert.deepEqual({ ...(await it.tool.prepare([])) }, { ok: true });
  assert.deepEqual([it.state.modes, it.state.attached.length], [['closed'], 0]);
  assert.equal(it.tool.show().ok, false, 'annotate.js did not start');
  await it.tool.prepare([]);
  it.boot();
  assert.equal(it.tool.show().ok, true);
  assert.equal(it.state.attached.length, 1);
  const rules = it.state.attached[0].style.cssText.split(';').map((rule) => rule.trim()).filter(Boolean);
  assert.deepEqual(rules.filter((rule) => !rule.endsWith('!important')), [], 'the page\'s styles cannot hide it or move it');
  assert.equal(it.context.annotateRoot.closed, true);
  await it.tool.close();
  assert.equal(it.state.attached.length, 0);
  assert.equal(it.listeners.length, 0);
});

test('the browser is told not to send what is typed in the tool to its own text services', async () => {
  const it = page();
  await it.open();
  assert.deepEqual(it.state.home.attributes, { writingsuggestions: 'false', spellcheck: 'false' });
});

test('the address it gives is the one the worker and host would send', async () => {
  for (const href of [
    'https://a.test/story?session=tok3n#x', 'https://a.test/', 'https://www.youtube.com/watch?t=1&v=a%26b&v=tok3n#t', 'https://www.youtube.com/watch?v=a+b~c%20d',
    'https://news.ycombinator.com/item?id=8863', 'https://news.ycombinator.com/', 'https://a.test/caf%C3%A9/ü?x=1', 'https://youtu.be/x?si=tok3n', 'https://www.youtube.com/watch?v=',
  ]) {
    const it = page({ href });
    await it.open(queryNames(it.url.hostname));
    const { permalink, title } = it.context.blogAnnotateSettings.page();
    assert.equal(it.url.origin + permalink, pageAddress(href).url, href);
    assert.equal(title, 'A title');
  }
});

test('words are kept per site in the extension\'s storage, and a second opening has them', async () => {
  const it = page({ held: { 'comments|https://b.test|draft': 'other site', settings: { a: 1 } } });
  await it.open();
  const { storage } = it.context.annotateTransport;
  assert.deepEqual([storage.length, storage.getItem('settings')], [0, null]);
  storage.setItem('draft', 'one');
  storage.setItem('draft', 'two');
  assert.deepEqual([storage.getItem('draft'), storage.length, storage.key(0), storage.key(5)], ['two', 1, 'draft', null]);
  assert.deepEqual({ ...(await it.tool.close()) }, { ok: true });
  assert.equal(it.state.held['comments|https://a.test|draft'], 'two');
  const again = page({ held: it.state.held });
  await again.open();
  assert.equal(again.context.annotateTransport.storage.getItem('draft'), 'two');
  again.context.annotateTransport.storage.removeItem('draft');
  await again.tool.close();
  assert.deepEqual(Object.keys(it.state.held), ['comments|https://b.test|draft', 'settings']);
});

// Source: the rule "Never interrupt a call, a recording or unsaved work to install."
test('it is in use while words were just typed, a recording is not sent, or the storage refuses; not for old words', async () => {
  let now = 1_000_000;
  const it = page({ held: { 'comments|https://a.test|draft': 'from last week' } });
  it.context.performance = { now: () => now };
  assert.equal(it.tool.isInUse(), false, 'not open');
  await it.open();
  const { storage } = it.context.annotateTransport;
  assert.equal(it.tool.isInUse(), false, 'old words are kept, and nobody is at them');
  storage.setItem('draft', 'typed now');
  await settle();
  assert.equal(it.tool.isInUse(), true);
  now += 10 * 60_000;
  assert.equal(it.tool.isInUse(), false);
  it.state.talk = 'rec';
  assert.equal(it.tool.isInUse(), true, 'recording');
  it.state.talk = 'draft';
  assert.equal(it.tool.isInUse(), true, 'recorded, not sent');
  it.state.talk = 'idle';
  it.state.fails = true;
  storage.setItem('draft', 'refused');
  await settle();
  now += 10 * 60_000;
  assert.equal(it.tool.isInUse(), true, 'only this page has them');
});

test('another port of the same host is another site', async () => {
  const it = page({ held: { 'comments|https://a.test:8080|draft': 'not here' } });
  await it.open();
  assert.equal(it.context.annotateTransport.storage.length, 0);
});

test('what another tab on the site saves is here too', async () => {
  const it = page();
  await it.open();
  const { storage } = it.context.annotateTransport;
  it.changed({ 'comments|https://a.test|list': { newValue: '[1]' }, 'comments|https://b.test|list': { newValue: 'no' } });
  assert.equal(storage.getItem('list'), '[1]');
  it.changed({ 'comments|https://a.test|list': {} });
  assert.equal(storage.getItem('list'), null);
});

const GUARD = 'beforeunload';
/** Whether leaving the page now would ask first. */
const asksToStay = (it) => {
  let asked = false;
  for (const fn of it.state.windowListeners[GUARD] ?? []) fn({ preventDefault: () => { asked = true; } });
  return asked;
};

test('the first write that fails is said at once, and leaving the page asks first, until it is saved', async () => {
  const it = page();
  await it.open();
  const { storage } = it.context.annotateTransport;
  storage.setItem('draft', 'fine');
  await settle();
  assert.deepEqual([asksToStay(it), it.state.said()], [false, null]);
  it.state.fails = true;
  storage.setItem('draft', 'one dictated paragraph');
  assert.equal(asksToStay(it), true, 'before the answer too');
  await settle();
  assert.match(it.state.said(), /not saved/);
  assert.equal(asksToStay(it), true);
  it.state.fails = false;
  await it.retry();
  assert.equal(it.state.held['comments|https://a.test|draft'], 'one dictated paragraph', 'tried again by itself');
  assert.deepEqual([asksToStay(it), it.state.said()], [false, null]);
});

test('once storage has failed, a refused word changes nothing here, and the next one works when there is room again', async () => {
  const it = page();
  await it.open();
  const { storage } = it.context.annotateTransport;
  it.state.fails = true;
  storage.setItem('list', '[1]');
  await settle();
  for (const more of ['[1,2]', '[1,2,3]']) {
    assert.throws(() => storage.setItem('list', more), /not saved/);
    assert.equal(storage.getItem('list'), '[1]', 'or the tool would add the same comment again');
    await settle();
  }
  it.state.fails = false;
  assert.throws(() => storage.setItem('list', '[1,2]'));
  await settle();
  storage.setItem('list', '[1,2]');
  await settle();
  assert.equal(it.state.held['comments|https://a.test|list'], '[1,2]', 'the refused press had started a retry');
});

test('words that could not be stored are not thrown away: close says so, and the tool stays', async () => {
  const it = page();
  await it.open();
  it.state.fails = true;
  it.context.annotateTransport.storage.setItem('draft', 'words');
  assert.match((await it.tool.close()).error, /could not be saved/);
  assert.equal(it.state.attached.length, 1);
  it.state.fails = false;
  assert.equal((await it.tool.close()).ok, true, 'tried again');
  assert.equal(it.state.held['comments|https://a.test|draft'], 'words');
});

test('words not saved yet win over what another tab writes, and over what is stored at the next opening', async () => {
  const it = page({ held: { 'comments|https://a.test|draft': 'old' } });
  await it.open();
  const { storage } = it.context.annotateTransport;
  it.state.fails = true;
  storage.setItem('draft', 'mine');
  await settle();
  it.changed({ 'comments|https://a.test|draft': { newValue: 'theirs' } });
  assert.equal(storage.getItem('draft'), 'mine');
  // The tool goes with the last word unsaved only when storage fails in the very last moment, as here.
  it.state.fails = false;
  const { close } = it.context.blogAnnotate;
  it.context.blogAnnotate.close = () => { it.state.fails = true; storage.setItem('draft', 'last'); return close(); };
  assert.match((await it.tool.close()).error, /until this page closes/);
  assert.equal(it.state.held['comments|https://a.test|draft'], 'mine');
  await it.open();
  assert.equal(it.context.annotateTransport.storage.getItem('draft'), 'last');
});

test('what another tab sent or discarded meanwhile does not come back at the next opening', async () => {
  const it = page({ held: { 'comments|https://a.test|unsent': 'x', 'comments|https://a.test|draft': 'y' } });
  await it.open();
  await it.tool.close();
  delete it.state.held['comments|https://a.test|unsent'];
  await it.open();
  const { storage } = it.context.annotateTransport;
  assert.deepEqual([storage.getItem('unsent'), storage.getItem('draft')], [null, 'y']);
});

test('a PDF gets no tool, since its text cannot be highlighted from here', async () => {
  const it = page({ contentType: 'application/pdf' });
  assert.match((await it.open()).error, /PDF/);
  assert.equal(it.state.attached.length, 0);
});

test('a tool the worker lost track of is said to be open, not that the extension reloaded', async () => {
  const it = page();
  await it.open();
  it.context.document.getElementById = () => it.state.attached[0];
  assert.deepEqual({ ...(await it.tool.prepare([])) }, { ok: false, open: true });
  assert.equal(it.state.attached.length, 1);
});

test('closed for a reason, it says the reason in the page, and whether the words are kept', async () => {
  const it = page();
  await it.open();
  it.context.annotateTransport.storage.setItem('draft', 'words');
  assert.deepEqual({ ...(await it.tool.close('Closed: a password field.')) }, { ok: true });
  assert.equal(it.state.held['comments|https://a.test|draft'], 'words');
  assert.equal(it.context.blogAnnotate, undefined, 'the tool is gone');
  assert.match(it.state.said(), /^Closed: a password field\. .*kept/);
  assert.deepEqual([it.state.attached.length, it.state.attached[0].id, it.listeners.length], [1, '', 0], 'only the notice is left, and it is not the tool');
  assert.equal((await it.open()).ok, true, 'a new one can come meanwhile');
  await it.retry();
  assert.equal(it.state.attached.length, 1, 'the notice goes by itself');

  it.state.fails = true;
  it.context.annotateTransport.storage.setItem('draft', 'more');
  assert.match((await it.tool.close('Closed: a password field.')).error, /could not be saved/);
  assert.equal(it.state.attached.length, 1, 'words with nowhere to go keep it open');
});

test('a tool that will not close stays', async () => {
  const it = page();
  await it.open();
  it.state.closes = { error: 'Not closed: send it' };
  assert.deepEqual({ ...(await it.tool.close()) }, { error: 'Not closed: send it' });
  assert.equal(it.state.attached.length, 1);
});

test('sending and reading are messages to the extension, and a cut-off tool says to reload', async () => {
  const it = page();
  await it.open();
  const way = it.context.annotateTransport;
  await way.send({ page_url: 'https://a.test/story', title: 'T', text: 'w', id: 'i' });
  await way.send({ page_url: 'https://a.test/story', title: 'T', text: 'w', id: 'i', reply_to: 'q' });
  await way.read({ page: 'https://a.test/story', after: 'm' });
  assert.deepEqual(it.state.sent.map((m) => ({ ...m })), [
    { type: 'page-comment', ask: 'send', page_url: 'https://a.test/story', title: 'T', text: 'w', id: 'i' },
    { type: 'page-comment', ask: 'send', page_url: 'https://a.test/story', title: 'T', text: 'w', id: 'i', reply_to: 'q' },
    { type: 'page-comment', ask: 'read', page: 'https://a.test/story', after: 'm' },
  ]);
  it.context.chrome.runtime.id = undefined;
  const out = await way.send({ page_url: 'https://a.test/story' });
  assert.equal(out.ok, false);
  assert.match(out.error, /reload this page/i);
  assert.equal(out.unknown, undefined, 'it did not go');
  assert.match(it.state.said(), /^The Helper was updated\. Reload this page/, 'and the page says it plainly, not only the tool');
  assert.equal(it.state.sent.length, 3);
  assert.throws(() => way.storage.setItem('draft', 'words'), /reload this page/i);
  assert.match(it.state.said(), /reload this page/i);
  it.context.chrome.runtime.id = 'ours';
  it.context.chrome.runtime.sendMessage = async () => { throw new Error('closed'); };
  assert.equal((await way.send({ page_url: 'https://a.test/story' })).unknown, true, 'it may have gone');
});

test('a tool left over from before an extension reload is not doubled', async () => {
  const it = page({ stale: true });
  assert.match((await it.open()).error, /reload this page/i);
  assert.equal(it.state.attached.length, 0);
});

/** A feed reader's page, where articles.js knows these articles: [the path that stands for one, its original address]. */
async function reader(originals, held) {
  const it = page({ held });
  it.context.browserTabHelperArticles = {
    start() {}, stop() {}, page: () => null, originals: () => originals, original: (path) => new Map(originals).get(path),
  };
  await it.open([], {});
  return it;
}
const kept = (it) => Object.fromEntries(Object.entries(it.state.held).filter(([, value]) => String(value).startsWith('https://')));

// Source: the request that an article's original address is kept with a saved comment, so that one sent after a reload has it.
test('the original address of an article is there for its words after a reload, for a comment and a recording', async () => {
  const first = await reader([['/posts/5f0', 'https://bread.test/other'], ['/posts/5f02', 'https://bread.test/rise']]);
  first.context.annotateTransport.storage.setItem('blogAnnotateBuffer', JSON.stringify([{ permalink: '/posts/5f02', comment: 'for later' }]));
  await settle();
  assert.deepEqual(kept(first), { 'comments|https://a.test|original:/posts/5f02': 'https://bread.test/rise' }, 'and no address of an article without words');

  const again = await reader([], first.state.held);
  await again.context.annotateTransport.send({ page_url: 'https://a.test/posts/5f02', title: 'T', text: 'w', id: 'i' });
  await again.context.annotateTransport.talk.send({ page_url: 'https://a.test/posts/5f02', title: 'T' });
  await again.context.annotateTransport.send({ page_url: 'https://a.test/posts/5f03', title: 'T', text: 'w', id: 'j' });
  assert.deepEqual(again.state.sent.map(({ ask, article }) => [ask, article]), [
    ['send', 'https://bread.test/rise'], ['talk-send', 'https://bread.test/rise'], ['send', undefined],
  ]);
});

test('the original address of an article is kept as long as words about it are not sent, and no longer', async () => {
  const it = await reader([['/posts/5f02', 'https://bread.test/rise']]);
  const { storage } = it.context.annotateTransport;
  // The names are the tool's own. A draft in the chat's box has its article only there.
  storage.setItem('blogAnnotateDraft:chat|https://a.test/posts/5f02', 'half a');
  storage.setItem('blogAnnotateBuffer', JSON.stringify([{ permalink: '/posts/5f02', comment: 'one' }]));
  storage.removeItem('blogAnnotateBuffer');
  await settle();
  assert.deepEqual(Object.values(kept(it)), ['https://bread.test/rise'], 'the draft is left');
  storage.setItem('blogAnnotateSentFrom:https://a.test/posts/5f02', '1');
  storage.removeItem('blogAnnotateDraft:chat|https://a.test/posts/5f02');
  await settle();
  assert.deepEqual(kept(it), {}, 'the note that something was sent from there is not words');
});

// "Words are never lost" (R11): the tool drops a comment once an answer does not say ok: false.
test('only an answer that says ok counts as sent', async () => {
  const it = page();
  await it.open();
  const send = async (reply) => { it.state.reply = reply; return { ...(await it.context.annotateTransport.send({ page_url: it.url.href, title: 'A', text: 'x', id: 'blog-1234abcd' })) }; };
  for (const reply of [{ error: 'Error: storage broke' }, {}, undefined]) {
    assert.deepEqual(await send(reply), { ok: false, error: 'The extension could not do that.', unknown: true });
  }
  assert.deepEqual(await send({ ok: false, error: 'the comment is empty' }), { ok: false, error: 'the comment is empty' });
  assert.deepEqual(await send({ ok: true, messages: [] }), { ok: true, messages: [] });
});

// Source: the request that a page opened with the extension has the Talk of the blog.
async function recording(it) {
  await it.open();
  it.state.reply = { ok: true };
  const opening = it.context.annotateTransport.talk.open();
  await settle();
  it.state.port.says({ ready: true, mime: 'audio/webm;codecs=opus' });
  const recorder = await opening;
  // It records from the moment the microphone opens, so these can come before the tool listens.
  it.state.port.says({ started: Date.now() - 500 });
  it.state.port.says({ chunk: btoa('at ') });
  await settle();
  const got = { chunks: [], stops: 0 };
  recorder.onstart = ({ timeStamp }) => { got.startedAt = timeStamp; };
  recorder.ondataavailable = ({ data }) => got.chunks.push(data);
  recorder.onstop = () => { got.stops += 1; };
  recorder.start(1000);
  return { recorder, got, port: it.state.port };
}

test('a recording comes over from the extension\'s own recorder, on the page\'s clock', async () => {
  const it = page();
  const { recorder, got, port } = await recording(it);
  assert.deepEqual(it.state.sent.map(({ ask }) => ask), ['talk-open']);
  assert.equal(recorder.mimeType, 'audio/webm;codecs=opus');
  const ago = performance.now() - got.startedAt;
  assert.ok(ago >= 498 && ago < 1500, `started ${ago} ms ago`);
  port.says({ level: 0.25 });
  assert.equal(recorder.level(), 0.25);
  port.says({ chunk: btoa('one ') });
  recorder.stop();
  assert.equal(got.stops, 0, 'the last words are still on their way');
  port.says({ chunk: btoa('two') });
  port.says({ stopped: true });
  assert.deepEqual([await new Blob(got.chunks).text(), got.stops, recorder.state], ['at one two', 1, 'inactive']);
  recorder.close();
  assert.deepEqual([port.said.map((message) => message.do), port.closed], [['stop'], 1]);
});

test('a recorder that ends by itself leaves what was said, and the tool says so', async () => {
  const it = page();
  const { recorder, got, port } = await recording(it);
  port.says({ chunk: btoa('kept') });
  port.ends();
  assert.deepEqual([await new Blob(got.chunks).text(), got.stops, recorder.state], ['at kept', 1, 'inactive']);
  assert.match(it.state.said(), /stopped by itself/);
});

test('no microphone yet: Talk says what to do, and asks for no recorder', async () => {
  const it = page();
  await it.open();
  it.state.reply = { ok: false, error: 'Allow the microphone in the tab that just opened, then press Talk again.' };
  await assert.rejects(it.context.annotateTransport.talk.open(), /Allow the microphone/);
  assert.match(it.state.said(), /Allow the microphone/);
  assert.equal(it.state.port, undefined);
});
