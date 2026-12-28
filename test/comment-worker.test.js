// R11: the worker's half, for real: background.js itself, on a stand-in for the browser's own calls and the host.
import test from 'node:test';
import assert from 'node:assert/strict';

const SETUP = 'commentSetup';
const event = () => {
  const heard = [];
  return { addListener: (fn) => heard.push(fn), fire: (...args) => heard.map((fn) => fn(...args)) };
};
const area = () => {
  const held = {};
  return {
    held,
    get: async (keys) => Object.fromEntries((typeof keys === 'string' ? [keys] : keys ?? Object.keys(held)).filter((key) => key in held).map((key) => [key, structuredClone(held[key])])),
    set: async (values) => { Object.assign(held, structuredClone(values)); },
    remove: async (key) => { for (const name of [key].flat()) delete held[name]; },
  };
};

const world = { tabs: new Map(), scripts: [], created: [], badges: [], titles: [], menus: [], asked: [], host: null, page: {} };
let port = null;
const chrome = {
  runtime: {
    id: 'ours', lastError: null, getURL: (path) => `chrome-extension://ours/${path}`, getManifest: () => ({ version: '1', update_url: 'x' }),
    onMessage: event(), onStartup: event(), onInstalled: event(),
    // Only the recorder's document listens.
    sendMessage: async (message) => {
      if (!world.recorder) throw new Error('Could not establish connection. Receiving end does not exist.');
      world.recorder.push(message);
      return { ok: true, granted: world.granted };
    },
    connectNative: () => {
      if (!world.host) throw new Error('no host');
      const mine = { onMessage: event(), onDisconnect: event() };
      mine.postMessage = (message) => {
        if (message.ask === undefined) return;
        world.asked.push(message);
        Promise.resolve(world.host(message)).then((answer) => answer && mine.onMessage.fire({ ...answer, answer: message.askId }));
      };
      port = mine;
      return mine;
    },
  },
  storage: { local: area(), session: area(), onChanged: event() },
  alarms: { get: async () => ({}), create: async () => {}, onAlarm: event() },
  action: {
    onClicked: event(), getTitle: async () => 'All tabs', setBadgeBackgroundColor: async () => {},
    setBadgeText: async (what) => { world.badges.push(what); }, setTitle: async (what) => { world.titles.push(what); },
  },
  commands: { onCommand: event(), getAll: async () => [] },
  contextMenus: { onClicked: event(), create: (item) => world.menus.push(item), removeAll: async () => { world.menus.length = 0; } },
  tabs: {
    onUpdated: event(), onCreated: event(), onRemoved: event(), onReplaced: event(),
    query: async ({ url } = {}) => (url ? [] : [...world.tabs.values()]), get: async (id) => world.tabs.get(id),
    create: async (what) => { world.created.push(what.url); return { id: 99, windowId: 1 }; }, update: async () => {}, remove: async () => {},
  },
  offscreen: { hasDocument: async () => Boolean(world.recorder), createDocument: async () => { if (world.recorder) throw new Error('Only a single offscreen document may be created.'); world.recorder = []; } },
  windows: { update: async () => {}, getAll: async () => [] },
  scripting: {
    executeScript: async (what) => {
      const here = world.page.documentOf?.(what.target.tabId) ?? world.page.documentId ?? 'doc1';
      const [wanted] = what.target.documentIds ?? [];
      if (wanted && wanted !== here) throw new Error('No document with id');
      if (world.page.refuses) throw new Error('Cannot access contents of url https://private.example/tok3n');
      const kind = what.files?.[0] ?? (what.world === 'MAIN' ? 'main-probe' : what.func.name);
      world.scripts.push({ kind, target: what.target, args: what.args });
      const result = { 'main-probe': world.page.own ?? false, whereAmI: world.page.href ?? world.tabs.get(what.target.tabId)?.url }[kind]
        ?? (kind in (world.page.results ?? {}) ? world.page.results[kind] : kind === 'readSelection' ? false : { ok: true });
      const frames = [{ frameId: 0, documentId: here, result }];
      if (what.target.allFrames) frames.push(...(world.page.frames ?? []).map((inFrame, at) => ({ frameId: at + 5, documentId: `frame${at}`, result: inFrame })));
      return what.target.allFrames && world.page.hangs ? new Promise(() => {}) : frames;
    },
  },
};
globalThis.chrome = chrome;
world.host = () => null;
await import('../background.js');
const settle = () => new Promise((done) => setTimeout(done, 25));
await settle();

const SITES = { ok: true, sites: ['work.example'] };
const start = async ({ url = 'https://a.test/story?session=tok3n', host = ({ ask }) => (ask === 'page-chat-sites' ? SITES : { ok: true, messages: [], receipts: {} }), page = {}, ...tab } = {}) => {
  Object.assign(world, { tabs: new Map([[7, { id: 7, windowId: 1, active: true, title: 'T', url, incognito: false, ...tab }]]), host, page });
  for (const list of ['scripts', 'created', 'badges', 'titles', 'asked']) world[list] = [];
  for (const key of Object.keys(chrome.storage.session.held)) delete chrome.storage.session.held[key];
  if (!port) { chrome.alarms.onAlarm.fire({ name: 'tick' }); await settle(); }
};
const press = async () => {
  chrome.contextMenus.onClicked.fire({ menuItemId: 'comment-page' }, world.tabs.get(7));
  await settle();
};
const kinds = () => world.scripts.map(({ kind }) => kind);
const send = (message, sender = {}) => new Promise((done) => {
  const from = { id: 'ours', url: 'https://a.test/other', frameId: 0, documentId: 'doc1', tab: world.tabs.get(7), ...sender };
  chrome.runtime.onMessage.fire({ type: 'page-comment', ...message }, from, done);
});
const NOTE = { ask: 'send', page_url: 'https://a.test/story', title: 'T', text: 'words', id: 'blog-1234abcd' };
const toServer = () => world.asked.filter(({ ask }) => ask !== 'page-chat-sites');

test('the icon and the page have one right-click entry each, selected text its own, and a plain click is still the list', async () => {
  chrome.runtime.onInstalled.fire({});
  await settle();
  assert.deepEqual(world.menus, [
    { id: 'comment-page', title: 'Comment on this page', contexts: ['action', 'page'] },
    { id: 'comment-selection', title: 'Comment on “%s”', contexts: ['selection'] },
  ]);
  await start();
  chrome.action.onClicked.fire(world.tabs.get(7));
  await settle();
  assert.deepEqual([world.created, kinds()], [['chrome-extension://ours/src/page/list.html'], []]);
});

test('a press puts the tool into that one document, and the command does the same', async () => {
  for (const go of [press, async () => { chrome.commands.onCommand.fire('comment-page', world.tabs.get(7)); await settle(); }]) {
    await start({ url: 'https://news.ycombinator.com/item?id=1' });
    await go();
    assert.deepEqual(kinds(), ['whereAmI', 'readSelection', 'main-probe', 'src/content/comments.js', 'prepareComments', 'src/vendor/annotate.js', 'showComments']);
    for (const { target } of world.scripts.slice(2)) assert.deepEqual(target, { tabId: 7, documentIds: ['doc1'] });
    assert.deepEqual(world.scripts[4].args, [['id']]);
    assert.deepEqual(toServer(), [], 'nothing is sent or read by a press');
  }
});

// The ask: right-click highlighted words and start a comment on them, with the same limits as the icon's entry.
test('the entry on selected text opens the tool and starts a comment, and never takes an open tool away', async () => {
  const pressText = async () => {
    chrome.contextMenus.onClicked.fire({ menuItemId: 'comment-selection' }, world.tabs.get(7));
    await settle();
  };
  await start();
  await pressText();
  assert.deepEqual(kinds().slice(-2), ['showComments', 'commentOnSelection']);
  world.scripts = [];
  await pressText();
  assert.deepEqual(kinds(), ['whereAmI', 'commentOnSelection']);
  world.page = { results: { commentOnSelection: { ok: false, error: 'Highlight the words' } } };
  await pressText();
  assert.equal(world.titles.at(-1).title, 'Highlight the words');

  for (const refused of [{ url: 'https://work.example/a' }, { page: { results: { readSelection: true } } }, { incognito: true }]) {
    await start(refused);
    await pressText();
    assert.ok(!kinds().some((kind) => /comments\.js|annotate|Comments$|commentOn/.test(kind)), JSON.stringify(refused));
    assert.match(world.titles.at(-1).title, /^No comments/);
  }
});

test('a second press takes it away, whatever the host says by then', async () => {
  await start();
  await press();
  world.scripts = [];
  world.host = () => ({ ok: false, error: 'gone' });
  await press();
  assert.deepEqual(kinds(), ['whereAmI', 'closeComments']);
  world.scripts = [];
  world.host = () => SITES;
  await press();
  assert.equal(kinds().length, 7, 'and a third puts it back');
});

test('after the tab moved on, a press is a first one, with every check before anything runs there', async () => {
  await start();
  await press();
  Object.assign(world, { scripts: [], page: { documentId: 'doc2' } });
  await press();
  assert.equal(kinds().join(), 'whereAmI,whereAmI,readSelection,main-probe,src/content/comments.js,prepareComments,src/vendor/annotate.js,showComments');
  Object.assign(world, { scripts: [], page: { documentId: 'doc3' } });
  world.tabs.get(7).url = 'https://work.example/';
  await press();
  assert.deepEqual(kinds(), []);
  assert.match(world.titles.at(-1).title, /block list/);
});

test('after Back, the tool of the earlier page still works, and a press there takes that one away', async () => {
  await start();
  await press();
  world.page = { documentId: 'doc2' };
  await press();
  world.page = { documentId: 'doc1' };
  assert.equal((await send(NOTE)).ok, true);
  world.scripts = [];
  await press();
  assert.deepEqual(kinds(), ['whereAmI', 'closeComments']);
  assert.equal((await send(NOTE)).ok, false, 'gone here');
  world.page = { documentId: 'doc2' };
  assert.equal((await send(NOTE, { documentId: 'doc2' })).ok, true, 'and still there');
  assert.equal((await send(NOTE, { documentId: 'doc2', tab: { ...world.tabs.get(7), id: 8 } })).ok, false, 'but only in its own tab');
});

test('presses in several tabs at once are all remembered, and a closed tab is forgotten', async () => {
  await start();
  for (const id of [8, 9]) world.tabs.set(id, { ...world.tabs.get(7), id });
  world.page = { documentOf: (tabId) => `doc-${tabId}` };
  for (const id of [7, 8, 9]) chrome.contextMenus.onClicked.fire({ menuItemId: 'comment-page' }, world.tabs.get(id));
  await settle();
  const works = async (id) => (await send(NOTE, { documentId: `doc-${id}`, tab: world.tabs.get(id) })).ok;
  assert.deepEqual([await works(7), await works(8), await works(9)], [true, true, true]);
  chrome.tabs.onRemoved.fire(7);
  chrome.tabs.onRemoved.fire(9);
  await settle();
  assert.deepEqual([await works(7), await works(8), await works(9)], [false, true, false]);
});

test('a tool the worker lost track of is taken up again, and says what to do', async () => {
  await start({ page: { results: { prepareComments: { ok: false, open: true } } } });
  await press();
  assert.match(world.titles[0].title, /already open.*again/);
  assert.equal((await send(NOTE)).ok, true);
  world.scripts = [];
  await press();
  assert.deepEqual(kinds(), ['whereAmI', 'closeComments']);
});

test('a tool that would lose words stays, and the icon says why', async () => {
  await start();
  await press();
  world.page.results = { closeComments: { error: 'Not closed: send it first.' } };
  await press();
  assert.match(world.titles[0].title, /Not closed/);
  world.scripts = [];
  world.page.results = {};
  await press();
  assert.deepEqual(kinds(), ['whereAmI', 'closeComments']);
});

test('nothing is put into a private window, a page that is no web page, or a blocked site', async () => {
  for (const [tab, why] of [
    [{ incognito: true }, /private/], [{ url: 'edge://settings' }, /web pages/], [{ url: 'file:///x' }, /web pages/], [{ url: '' }, /web pages/],
    [{ url: 'https://a.work.example/' }, /block list/],
  ]) {
    await start(tab);
    await press();
    assert.deepEqual([kinds(), world.created], [[], []], JSON.stringify(tab));
    assert.match(world.titles[0].title, why);
    assert.deepEqual(world.badges.find(({ text }) => text === '!')?.tabId, 7);
  }
});

test('a page that moved on to a blocked site during the check gets nothing', async () => {
  await start({ page: { href: 'https://work.example/' } });
  await press();
  assert.deepEqual(kinds(), ['whereAmI']);
});

test('a page with its own comment tool keeps it, and a page that refuses scripts says so without its address', async () => {
  await start({ page: { own: true } });
  await press();
  assert.deepEqual(kinds(), ['whereAmI', 'readSelection', 'main-probe']);
  assert.match(world.titles[0].title, /its own/);
  await start({ page: { refuses: true } });
  await press();
  assert.match(world.titles[0].title, /cannot be added/);
  assert.doesNotMatch(JSON.stringify(world.titles), /tok3n/);
});

test('without a usable block list the press opens the list page with the reason, and touches nothing', async () => {
  await start({ host: () => ({ ok: false, error: 'the block list is empty' }) });
  await press();
  assert.deepEqual(kinds(), []);
  assert.equal(world.created.length, 1);
  assert.equal(chrome.storage.session.held[SETUP], 'the block list is empty');
  await start();
  chrome.storage.session.held[SETUP] = 'old';
  await press();
  assert.equal(chrome.storage.session.held[SETUP], undefined, 'gone once it works');
});

test('a send goes on as the page the browser says it is, cut down', async () => {
  await start();
  await press();
  assert.deepEqual(await send({ ...NOTE, page_url: 'https://a.test/story?session=tok3n#tok3n', extra: 'tok3n' }), { ok: true, messages: [], receipts: {} });
  const [{ askId, ...asked }] = toServer();
  assert.deepEqual(asked, { ask: 'page-chat-send', page_url: 'https://a.test/story', title: 'T', text: 'words', id: 'blog-1234abcd' });
  await send({ ask: 'read', page: 'https://a.test/story?session=tok3n', after: 'm1' });
  assert.deepEqual({ ...toServer()[1], askId: 0 }, { ask: 'page-chat-read', page: 'https://a.test/story', after: 'm1', askId: 0 });
});

test('nothing goes on from another site\'s name, a frame, a private window, another document, or a tab without a press', async () => {
  await start();
  assert.equal((await send(NOTE)).ok, false, 'no press yet');
  await press();
  for (const [message, sender] of [
    [{ page_url: 'https://b.test/story' }, {}], [{ page_url: 'http://a.test/story' }, {}], [{ page_url: undefined }, {}], [{ page_url: 'nonsense' }, {}],
    [{}, { frameId: 3 }], [{}, { tab: undefined }], [{}, { documentId: 'doc2' }], [{}, { tab: { ...world.tabs.get(7), incognito: true } }],
    [{ ask: 'sites' }, {}], [{ ask: 'read', page: 'https://b.test/' }, {}],
  ]) {
    const out = await send({ ...NOTE, ...message }, sender);
    assert.equal(out.ok, false, JSON.stringify([message, sender]));
  }
  assert.deepEqual(toServer(), []);
  let answered = false;
  chrome.runtime.onMessage.fire({ type: 'page-comment', ...NOTE }, { id: 'another extension', tab: world.tabs.get(7) }, () => { answered = true; });
  await settle();
  assert.deepEqual([toServer(), answered], [[], false]);
});

test('a site blocked since the press sends and reads nothing more', async () => {
  await start();
  await press();
  world.host = () => ({ ok: true, sites: ['a.test'] });
  assert.match((await send(NOTE)).error, /block list/);
  assert.match((await send({ ask: 'read', page: 'https://a.test/story' })).error, /block list/);
  world.host = () => ({ ok: false, error: 'there is no block list yet' });
  assert.match((await send(NOTE)).error, /no block list/);
  assert.deepEqual(toServer(), []);
});

test('a page with a password field, in any frame, gets nothing put into it', async () => {
  for (const page of [{ results: { readSelection: true } }, { frames: [false, true] }]) {
    await start({ page });
    await press();
    assert.deepEqual(kinds(), ['whereAmI', 'readSelection']);
    assert.deepEqual(world.scripts[1].target, { tabId: 7, allFrames: true });
    assert.match(world.titles[0].title, /password field/);
    assert.equal((await send(NOTE)).ok, false);
  }
});

test('a page that cannot be checked for one gets nothing either', async () => {
  for (const page of [{ results: { readSelection: null } }, { frames: [null] }, { documentOf: () => (world.scripts.length ? 'doc2' : 'doc1') }]) {
    await start({ page });
    await press();
    assert.deepEqual(kinds(), ['whereAmI', 'readSelection']);
    assert.match(world.titles[0].title, /could not be checked/);
  }
});

test('a password field since the press: nothing goes, the tool closes with the reason, and a later press is a first one', async () => {
  for (const message of [NOTE, { ask: 'read', page: 'https://a.test/story' }]) {
    await start();
    await press();
    Object.assign(world, { scripts: [], titles: [], page: { frames: [true] } });
    const out = await send(message);
    assert.deepEqual([out.ok, out.unknown], [false, undefined]);
    assert.match(out.error, /password field/);
    await settle();
    assert.deepEqual(kinds(), ['readSelection', 'closeComments']);
    assert.match(world.scripts[1].args[0], /password field/);
    assert.match(world.titles[0].title, /password field/);
    assert.deepEqual(toServer(), []);
    world.page = {};
    assert.match((await send(NOTE)).error, /not open/);
    world.scripts = [];
    await press();
    assert.equal(kinds().length, 7, 'the field gone, it opens');
    assert.equal((await send(NOTE)).ok, true);
  }
});

test('a tool that cannot keep its words stays open at a password field, and still sends nothing', async () => {
  await start();
  await press();
  Object.assign(world, { titles: [], page: { frames: [true], results: { closeComments: { error: 'Not closed: send it first.' } } } });
  assert.equal((await send(NOTE)).ok, false);
  await settle();
  assert.match(world.titles[0].title, /password field.*Not closed/);
  assert.match((await send(NOTE)).error, /password field/);
  await settle();
  assert.deepEqual(toServer(), []);
});

test('a page that does not answer the check in time sends nothing, and the tool stays', async () => {
  await start();
  await press();
  Object.assign(world, { scripts: [], page: { hangs: true } });
  const out = await send(NOTE);
  assert.match(out.error, /could not be checked/);
  await settle();
  assert.deepEqual([kinds(), toServer()], [['readSelection'], []]);
  world.page = {};
  assert.equal((await send(NOTE)).ok, true);
});

test('a page that hurries the reading gets one read at a time', async () => {
  await start();
  await press();
  let release;
  world.host = ({ ask }) => (ask === 'page-chat-sites' ? SITES : new Promise((done) => { release = () => done({ ok: true, messages: [], receipts: {} }); }));
  const all = Array.from({ length: 20 }, () => send({ ask: 'read', page: 'https://a.test/story' }));
  await settle();
  release();
  assert.equal((await Promise.all(all)).every(({ ok }) => ok), true);
  assert.equal(toServer().length, 1);
});

test('a marker of a page sent from ends after 30 days, on every site, and unsent words never do', async () => {
  const day = 24 * 60 * 60 * 1000;
  const at = (days) => JSON.stringify({ at: Date.now() - days * day });
  Object.assign(chrome.storage.local.held, {
    'comments|https://a.test|blogAnnotateSentFrom:https://a.test/old': at(31),
    'comments|https://b.test|blogAnnotateSentFrom:https://b.test/old': at(400),
    'comments|https://a.test|blogAnnotateSentFrom:https://a.test/broken': 'not JSON',
    'comments|https://a.test|blogAnnotateSentFrom:https://a.test/new': at(29),
    'comments|https://a.test|blogAnnotateDraft:x': at(400),
    'comments|https://a.test|blogAnnotateUnsent:y': at(400),
    'comments|https://a.test|blogAnnotateBuffer': '[]',
    settings: {},
  });
  await start();
  chrome.alarms.onAlarm.fire({ name: 'comment-markers' });
  await settle();
  assert.deepEqual(Object.keys(chrome.storage.local.held).filter((key) => key !== 'settings'), [
    'comments|https://a.test|blogAnnotateSentFrom:https://a.test/new', 'comments|https://a.test|blogAnnotateDraft:x',
    'comments|https://a.test|blogAnnotateUnsent:y', 'comments|https://a.test|blogAnnotateBuffer',
  ]);
});

test('a host that goes away ends the wait: a send may have gone, and is not tried again', async () => {
  await start();
  await press();
  world.host = ({ ask }) => (ask === 'page-chat-sites' ? SITES : null);
  const waiting = send(NOTE);
  await settle();
  const gone = port;
  port = null;
  gone.onDisconnect.fire();
  const lost = await waiting;
  assert.match(lost.error, /may have gone.*safe/);
  assert.equal(lost.unknown, true);
  assert.equal(toServer().length, 1);
  world.host = null;
  const out = await send(NOTE);
  assert.equal(out.ok, false);
  assert.match(out.error, /native host/);
  assert.doesNotMatch(out.error, /may have gone/, 'nothing left this time');
  assert.equal(out.unknown, undefined);
});

// Source: the request that a page opened with the extension has the Talk of the blog.
const RECORDING = { ask: 'talk-send', page_url: 'https://a.test/story', title: 'T', id: 'pt-1234abcd', mime: 'audio/webm', audio: 'd2VibQ==', duration_ms: 5, trace: [], targets: [] };

test('Talk gets the recorder for that one document, and the first time a tab asks for the microphone', async () => {
  Object.assign(world, { recorder: null, granted: false });
  await start();
  await press();
  const asks = { ask: 'talk-open' };
  assert.match((await send(asks)).error, /Allow the microphone in the tab/);
  assert.deepEqual(world.created, ['chrome-extension://ours/src/page/mic.html']);
  Object.assign(world, { recorder: null, granted: true }); // It has closed itself since.
  assert.deepEqual(await Promise.all([send(asks), send(asks)]), [{ ok: true }, { ok: true }]);
  assert.deepEqual(world.recorder.at(-1), { type: 'recorder-allow', documentId: 'doc1' });
  assert.deepEqual([world.created.length, toServer()], [1, []], 'nothing goes out');
});

test('no recorder where the tool is not open, on a blocked site, or beside a password field', async () => {
  Object.assign(world, { recorder: null, granted: true });
  await start();
  assert.equal((await send({ ask: 'talk-open' })).ok, false, 'not open');
  await press();
  world.host = () => ({ ok: true, sites: ['a.test'] });
  assert.match((await send({ ask: 'talk-open' })).error, /block list/);
  world.host = () => SITES;
  world.page.frames = [true];
  assert.match((await send({ ask: 'talk-open' })).error, /password/);
  assert.equal(world.recorder, null);
  await settle(); // The tool closes itself there.
});

test('a recording goes to the host for the sender\'s own page only, without an element\'s id', async () => {
  await start();
  await press();
  assert.equal((await send({ ...RECORDING, page_url: 'https://other.test/' })).ok, false);
  assert.deepEqual(toServer(), []);
  assert.equal((await send({ ...RECORDING, page_url: 'https://a.test/story?session=tok3n', targets: [{ tag: 'p', quote: 'q', id: 'tok3n' }] })).ok, true);
  const [{ ask, talk }] = toServer();
  assert.deepEqual([ask, talk.page_url, talk.audio], ['page-talk-send', 'https://a.test/story', 'd2VibQ==']);
  assert.doesNotMatch(JSON.stringify(talk), /tok3n/);
});
