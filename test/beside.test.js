import test from 'node:test';
import assert from 'node:assert/strict';
import { besidePlan } from '../src/lib/beside.js';

const CALL = 'file:///Users/me/Library/Application%20Support/CallLarry/board/index.html';
const opener = { id: 1, windowId: 10, url: CALL, incognito: false };
const left = { id: 10, type: 'normal', state: 'normal', incognito: false, left: 0, tabs: [opener] };
const right = { id: 20, type: 'normal', state: 'normal', incognito: false, left: 620, tabs: [{ id: 5, url: 'https://a.test/open' }] };
const tab = { id: 2, windowId: 10, pendingUrl: 'https://a.test/new', url: '' };

test('beside: a link on the call page goes to the window furthest right', () => {
  const middle = { ...right, id: 30, left: 300 };
  assert.deepEqual(besidePlan(tab, opener, [left, right, middle]), { windowId: 20 });
});

test('beside: a page already open there is shown again, not opened twice', () => {
  assert.deepEqual(besidePlan({ ...tab, pendingUrl: 'https://a.test/open' }, opener, [left, right]), { windowId: 20, existing: 5 });
});

// R10: "If that window already has the page open, it shows that tab again." Chrome reports a loading tab this way.
test('beside: a page still loading there is shown again too', () => {
  const loading = { ...right, tabs: [{ id: 5, url: '', pendingUrl: 'https://a.test/open' }] };
  assert.deepEqual(besidePlan({ ...tab, pendingUrl: 'https://a.test/open' }, opener, [left, loading]), { windowId: 20, existing: 5 });
});

test('beside: links on every other page are left alone', () => {
  for (const url of ['https://a.test/', 'https://a.test/CallLarry/board/index.html', 'file:///tmp/index.html', undefined]) {
    assert.equal(besidePlan(tab, { ...opener, url }, [left, right]), null, url);
  }
  assert.equal(besidePlan(tab, undefined, [left, right]), null);
});

test('beside: with no usable second window the tab stays', () => {
  for (const change of [{ state: 'minimized' }, { incognito: true }, { type: 'popup' }]) {
    assert.equal(besidePlan(tab, opener, [left, { ...right, ...change }]), null, JSON.stringify(change));
  }
  assert.equal(besidePlan(tab, opener, [left]), null);
});
