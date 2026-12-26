// R11: the script that carries the tool into a page, on a stand-in document and storage.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { pageAddress, queryNames } from '../src/lib/page-chat.js';

const CODE = readFileSync(new URL('../src/content/comments.js', import.meta.url), 'utf8');
const settle = () => new Promise((done) => setTimeout(done, 10));

function page({ href = 'https://a.test/story', held = {}, fails = false, stale = false } = {}) {
  const url = new URL(href);
  const listeners = [];
  const state = { held, fails, sent: [], reply: { ok: true, messages: [] }, attached: [], modes: [], closes: { ok: true } };
  const changed = (changes) => listeners.forEach((fn) => fn(changes, 'local'));
  const context = {
    URL, URLSearchParams, structuredClone, setTimeout, console,
    location: url,
    document: {
      title: 'A title', getElementById: () => (stale ? {} : null),
      createElement: () => ({ style: {}, attachShadow: ({ mode }) => { state.modes.push(mode); return { closed: true }; }, remove() { state.attached.splice(state.attached.indexOf(this), 1); } }),
      documentElement: { append: (el) => state.attached.push(el) },
    },
    chrome: {
      runtime: { id: 'ours', sendMessage: async (message) => { state.sent.push(message); return state.reply; } },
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
  return { context, state, tool, boot, changed, listeners, url, async open(names = []) { const out = await tool.prepare(names); boot(); return out.ok ? tool.show() : out; } };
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
  assert.ok(rules.includes('user-select: none !important'));
  assert.deepEqual(rules.filter((rule) => !rule.endsWith('!important')), [], 'the page\'s styles cannot hide it or move it');
  assert.equal(it.context.annotateRoot.closed, true);
  await it.tool.close();
  assert.equal(it.state.attached.length, 0);
  assert.equal(it.listeners.length, 0);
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

test('words that could not be stored are not thrown away: close says so, and the next opening still has them', async () => {
  const it = page();
  await it.open();
  it.state.fails = true;
  it.context.annotateTransport.storage.setItem('draft', 'words');
  assert.match((await it.tool.close()).error, /could not be saved/);
  assert.equal(it.state.attached.length, 1, 'it stays');
  assert.throws(() => it.context.annotateTransport.storage.setItem('draft', 'words 2'), /saved/);
  assert.equal(it.context.annotateTransport.storage.getItem('draft'), 'words 2');
  it.state.fails = false;
  assert.equal((await it.tool.close()).ok, true, 'tried again');
  assert.equal(it.state.held['comments|https://a.test|draft'], 'words 2');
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
  await way.read({ page: 'https://a.test/story', after: 'm' });
  assert.deepEqual(it.state.sent.map((m) => ({ ...m })), [
    { type: 'page-comment', ask: 'send', page_url: 'https://a.test/story', title: 'T', text: 'w', id: 'i' },
    { type: 'page-comment', ask: 'read', page: 'https://a.test/story', after: 'm' },
  ]);
  it.context.chrome.runtime.id = undefined;
  const out = await way.send({ page_url: 'https://a.test/story' });
  assert.equal(out.ok, false);
  assert.match(out.error, /reload this page/i);
  assert.equal(it.state.sent.length, 2);
});

test('a tool left over from before an extension reload is not doubled', async () => {
  const it = page({ stale: true });
  assert.match((await it.open()).error, /reload this page/i);
  assert.equal(it.state.attached.length, 0);
});
