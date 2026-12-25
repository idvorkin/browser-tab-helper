import test from 'node:test';
import assert from 'node:assert/strict';
import { sameFront, windowField } from '../src/lib/front-window.js';

const bounds = { left: 0, top: 25, width: 1440, height: 900 };

test('window: the tab\'s own incognito and the window\'s bounds, nothing else', () => {
  for (const incognito of [true, false]) {
    assert.deepEqual(windowField({ incognito, id: 1 }, { ...bounds, incognito: !incognito, id: 2 }), { incognito, ...bounds });
  }
});

test('window: left out whole when any part is unknown', () => {
  assert.equal(windowField({}, bounds), undefined);
  assert.equal(windowField(undefined, bounds), undefined);
  assert.equal(windowField({ incognito: false }, null), undefined);
  for (const key of Object.keys(bounds)) assert.equal(windowField({ incognito: false }, { ...bounds, [key]: undefined }), undefined, key);
});

test('window: another tab, window or address is not the same front', () => {
  const tab = { id: 1, windowId: 2, url: 'https://a.test/', incognito: false };
  assert.equal(sameFront(tab, { ...tab, title: 'renamed' }), true);
  for (const change of [{ id: 9 }, { windowId: 9 }, { url: 'https://b.test/' }, { incognito: true }]) assert.equal(sameFront(tab, { ...tab, ...change }), false);
  assert.equal(sameFront(tab, undefined), false);
});
