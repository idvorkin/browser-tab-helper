// R11: a Comment click always says something, and leaves a line in the log. Source: "when I click comment nothing popped
// up", and the ask for a log that shows why. On the worker's stand-in browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { SITES, chrome, dropPort, kinds, logged, press, settle, start, world } from './support/worker.js';

/** The worker's timers on a clock of the test's own, moved on in small steps so that what waits for them can run. */
const clock = (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  return async (ms) => {
    for (let gone = 0; gone < ms; gone += 250) {
      t.mock.timers.tick(250);
      await settle();
    }
  };
};
const lastEnd = () => logged().findLast(({ event }) => event === 'end');

test('a press that works says nothing over the page', async () => {
  await start();
  await press();
  assert.deepEqual([world.lines, world.badges.filter(({ text }) => text === '!')], [[], []]);
});

test('every refusal is a line in the page, with a code in the log', async () => {
  for (const [how, line, reason] of [
    [{ url: 'https://work.example/a' }, /block list/, 'blocked-site'],
    [{ page: { results: { readSelection: true } } }, /has a password field/, 'password-field'],
    [{ page: { results: { readSelection: 'hidden' } } }, /hidden password field.*cannot see/, 'hidden-password-field'],
    [{ page: { results: { readSelection: null } } }, /could not be checked/, 'password-unchecked'],
    [{ page: { own: true } }, /its own comment tool/, 'own-tool'],
    [{ page: { results: { prepareComments: { ok: false, error: 'Comments do not work on a PDF.', reason: 'pdf' } } } }, /PDF/, 'pdf'],
    [{ page: { results: { showComments: { ok: false } } } }, /did not start/, 'no-start'],
  ]) {
    await start(how);
    await press();
    assert.equal(world.lines.length, 1, reason);
    assert.match(world.lines[0], line);
    assert.deepEqual([lastEnd().result, lastEnd().reason], ['refused', reason]);
  }
});

test('each step that never ends is given up, and the line says which one it was', async (t) => {
  const pass = clock(t);
  for (const [stuckAt, line, step] of [
    ['whereAmI', /3 s of waiting for the page to answer/, 'address'],
    ['main-probe', /3 s of looking for the page's own/, 'own-tool'],
    ['src/content/comments.js', /3 s of putting the tool/, 'page-script'],
    ['prepareComments', /3 s of putting the tool/, 'prepare'],
    ['src/vendor/annotate.js', /3 s of putting the tool/, 'tool'],
    ['showComments', /3 s of showing the tool/, 'show'],
  ]) {
    await start({ page: { stuckAt } });
    await press();
    await pass(4000);
    assert.match(world.lines.at(-1), line, stuckAt);
    assert.deepEqual([lastEnd().result, lastEnd().steps.at(-1).step], ['timed-out', step]);
    world.page = {};
    await press();
    assert.equal(lastEnd().result, 'shown', `${stuckAt}: the next press is free again`);
    await pass(12_000);
  }
});

test('after a second it says what it waits for, a second press says so again, and the line goes once the tool is there', async (t) => {
  const pass = clock(t);
  let answer;
  await start({ host: ({ ask }) => (ask === 'page-chat-sites' ? new Promise((done) => { answer = () => done(SITES); }) : { ok: true }) });
  await press();
  await pass(750);
  assert.deepEqual(world.lines, []);
  await pass(500);
  assert.deepEqual(world.lines, ['Still opening comments: waiting for the helper on this Mac.']);
  assert.match(world.titles.at(-1).title, /^Still opening/);
  await press();
  assert.equal(world.lines.length, 2);
  assert.equal(lastEnd().result, 'repeated');
  answer();
  await settle();
  assert.equal(lastEnd().result, 'shown');
  assert.equal(world.lines.at(-1), null);
  assert.equal(world.badges.at(-1).text, null);
});

test('a helper that is only slow gets a line in the page, not the page on how to set it up', async (t) => {
  const pass = clock(t);
  await start({ host: ({ ask }) => (ask === 'page-chat-sites' ? null : { ok: true }) });
  await press();
  await pass(6000);
  assert.match(world.lines.at(-1), /gave up after 5 s of waiting for the helper/);
  assert.deepEqual(world.created, []);
});

test('a page that shows no line has it on the icon, and without a pinned icon on the list page', async () => {
  for (const [pinned, created] of [[true, []], [false, ['chrome-extension://ours/src/page/list.html']]]) {
    await start({ page: { refuses: true } });
    world.pinned = pinned;
    await press();
    assert.match(world.titles[0].title, /cannot be added/);
    assert.deepEqual(world.created, created);
    assert.equal(/cannot be added/.test(chrome.storage.session.held.commentNote ?? ''), !pinned);
  }
});

test('a press that names no tab, as in the browser\'s own viewer, is for the tab in front', async () => {
  for (const named of [undefined, { id: -1 }]) {
    await start({ url: 'https://work.example/' });
    chrome.contextMenus.onClicked.fire({ menuItemId: 'comment-page' }, named);
    await settle();
    assert.match(world.lines[0], /block list/);
  }
});

test('a password field that comes while the page still loads takes the tool away again', async () => {
  await start({ page: { loading: true, results: {} } });
  const { executeScript } = chrome.scripting;
  // The page is in only later: that is when the browser runs what was not asked for at once.
  let arrived;
  chrome.scripting.executeScript = async (what) => {
    if (what.world === 'MAIN' && !what.injectImmediately) await new Promise((done) => { arrived = done; });
    return executeScript(what);
  };
  try {
    await press();
    assert.equal(kinds().at(-1), 'showComments');
    world.page.results = { readSelection: true };
    arrived();
    await settle();
  } finally {
    chrome.scripting.executeScript = executeScript;
  }
  assert.equal(kinds().at(-1), 'closeComments');
  assert.match(world.scripts.at(-1).args[0], /password field/);
});

test('the log has a line at the start and one at the end, with the site\'s name and no more of the page', async () => {
  await start({ url: 'https://user:tok3n@a.test:8443/tok3n?session=tok3n#tok3n', title: 'tok3n', page: { frames: [false, null] } });
  await press();
  const [begun, ended] = logged().slice(-2);
  assert.deepEqual([begun.event, begun.site, begun.from, begun.version, begun.result], ['start', 'a.test', 'page', '1', undefined]);
  assert.deepEqual([ended.event, ended.click, ended.result, ended.reason], ['end', begun.click, 'refused', 'password-unchecked']);
  assert.deepEqual(ended.steps.map(({ step }) => step), ['sites', 'address', 'password']);
  assert.deepEqual(ended.frames, { asked: 3, masked: 0, silent: 1 });
  assert.doesNotMatch(JSON.stringify(logged()), /tok3n/);
  await start({ incognito: true });
  await press();
  assert.equal(lastEnd().site, undefined, 'a private window has no site in it');
});

test('a hang leaves its start in the log', async () => {
  await start({ page: { stuckAt: 'whereAmI' } });
  await press();
  assert.deepEqual(logged().map(({ event }) => event), ['start']);
  await new Promise((done) => setTimeout(done, 3300));
});

test('with the helper gone the entries wait, and go once it is back', async () => {
  await start();
  dropPort();
  world.host = null;
  await press();
  assert.equal(world.created.length, 1, 'the list page says that the helper is missing');
  const kept = chrome.storage.local.held.commentLog.waiting;
  assert.deepEqual(kept.map(({ event, reason }) => [event, reason]), [['start', undefined], ['end', 'helper-missing']]);
  world.host = () => ({ ok: true });
  chrome.alarms.onAlarm.fire({ name: 'tick' });
  await settle();
  assert.deepEqual(logged(), kept);
  assert.deepEqual(chrome.storage.local.held.commentLog.waiting, []);
});
