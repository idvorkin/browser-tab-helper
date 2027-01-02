// R11: a click on the selected words: which clicks count, on a stand-in page, and what the worker makes of one.
// Source: "if I have something selected and then I click on it, it pops up the dialog to edit".
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { chrome, kinds, logged, press, settle, start, world } from './support/worker.js';

const CODE = readFileSync(new URL('../src/content/selection-click.js', import.meta.url), 'utf8');
const ON = { clientX: 50, clientY: 10 };

/** A page with words selected in the box 0,0 to 100,20. `inside` are the selectors that the pressed element answers to. */
function page({ text = 'the words', inside = [], ownTool = false, designMode = 'off' } = {}) {
  const heard = {};
  const sent = [];
  const selected = [];
  const range = { getClientRects: () => [{ left: 0, top: 0, right: 100, bottom: 20 }], cloneRange: () => range };
  const context = {
    Math,
    addEventListener: (type, fn) => { heard[type] = fn; },
    getSelection: () => ({ rangeCount: text === null ? 0 : 1, toString: () => text ?? '', getRangeAt: () => range, removeAllRanges: () => selected.splice(0), addRange: (one) => selected.push(one) }),
    document: { designMode, getElementById: (id) => (ownTool && id === 'blog-annot-btn' ? {} : null) },
    chrome: { runtime: { id: 'ours', sendMessage: async (message) => { sent.push({ ...message }); } } },
  };
  context.window = context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(CODE, context);
  const element = { matches: (css) => inside.some((name) => css.includes(name)) };
  const fire = (type, how) => heard[type]({ isTrusted: true, button: 0, detail: 1, defaultPrevented: false, composedPath: () => [element, {}], ...ON, ...how });
  return {
    context, sent, selected, range, fire,
    click: (how = {}, up = {}) => { fire('mousedown', how); fire('click', { ...how, ...up }); return sent.length; },
  };
}

test('a click on the selected words asks for a comment, with nothing of the page in the message', () => {
  const it = page();
  it.click();
  assert.deepEqual(it.sent, [{ type: 'selection-click' }]);
});

test('no other click does', () => {
  for (const [what, how, up] of [
    ['beside the words', { clientX: 200 }],
    ['the end of a drag', {}, { clientX: 80 }],
    ['another button', { button: 2 }],
    ['the third press of a triple-click', { detail: 3 }],
    ['a script\'s own click', { isTrusted: false }],
    ['one that the page uses', {}, { defaultPrevented: true }],
    ...['metaKey', 'ctrlKey', 'altKey', 'shiftKey'].map((key) => [key, { [key]: true }]),
  ]) assert.equal(page().click(how, up), 0, what);
  for (const [what, how] of [
    ['nothing selected', { text: null }], ['only spaces selected', { text: ' \n ' }], ['a page with its own tool', { ownTool: true }], ['a page that is all editor', { designMode: 'on' }],
    ...['a,', 'button', 'input', 'textarea', 'summary', '[contenteditable]', '[role=button]', '[id^="browser-tab-helper"]'].map((css) => [css, { inside: [css] }]),
  ]) assert.equal(page(how).click(), 0, what);
});

test('a click that made the selection does not count, and the next one on it does', () => {
  const it = page({ text: null });
  it.fire('mousedown');
  it.context.getSelection = page().context.getSelection;
  it.fire('click');
  assert.equal(it.sent.length, 0);
  assert.equal(it.click(), 1);
});

test('a double-click asks once, and the clicked words are selected again, not the word under the second press', () => {
  const it = page();
  it.click();
  it.click({ detail: 2 });
  assert.equal(it.sent.length, 1);
  it.context.browserTabHelperSelection.restore();
  assert.deepEqual(it.selected, [it.range]);
});

test('the words are kept for one comment, and not past a press elsewhere', () => {
  const it = page();
  it.click();
  it.click({ clientX: 300 });
  it.context.browserTabHelperSelection.restore();
  assert.deepEqual(it.selected, []);
});

test('a copy that the extension\'s reload cut off does nothing', () => {
  const it = page();
  it.context.chrome.runtime.id = undefined;
  assert.equal(it.click(), 0);
});

// ---- The worker ----

const clickWords = async (sender = {}) => {
  chrome.runtime.onMessage.fire({ type: 'selection-click' }, { id: 'ours', frameId: 0, tab: world.tabs.get(7), ...sender }, () => {});
  await settle();
};
const lastEnd = () => logged().findLast(({ event }) => event === 'end');

test('the worker puts the tool in and starts the comment, and a second click uses the tool that is there', async () => {
  await start();
  await clickWords();
  assert.deepEqual(kinds().slice(-2), ['showComments', 'commentOnSelection']);
  assert.deepEqual([lastEnd().from, lastEnd().result], ['click', 'shown']);
  world.scripts = [];
  await clickWords();
  assert.deepEqual(kinds(), ['whereAmI', 'commentOnSelection']);
});

test('where the tool may not start, a click says nothing and opens nothing, and the log has why', async () => {
  for (const [how, reason] of [
    [{ url: 'https://work.example/a' }, 'blocked-site'],
    [{ page: { results: { readSelection: true } } }, 'password-field'],
    [{ page: { own: true } }, 'own-tool'],
    [{ incognito: true }, 'private-window'],
    [{ host: ({ ask }) => (ask === 'page-chat-sites' ? { ok: false, error: 'broken' } : { ok: true }) }, 'broken-block-list'],
  ]) {
    await start(how);
    await clickWords();
    assert.deepEqual([world.lines, world.created, world.badges.filter(({ text }) => text === '!')], [[], [], []], reason);
    assert.equal(lastEnd().reason, reason);
    assert.equal(kinds().includes('src/vendor/annotate.js'), false, reason);
  }
  await start({ url: 'https://work.example/a' });
  await press();
  assert.equal(world.lines.length, 1, 'a press of the menu still says why');
});

test('switched off, or in a frame, a click does nothing', async () => {
  await start();
  await clickWords({ frameId: 4 });
  assert.deepEqual(world.scripts, []);
  await chrome.storage.local.set({ settings: { clickToComment: false } });
  await clickWords();
  assert.deepEqual(world.scripts, []);
  await chrome.storage.local.remove('settings');
});
