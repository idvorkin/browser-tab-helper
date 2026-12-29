// R9: when the worker of an unpacked extension reloads it: background.js itself, on a stand-in for the browser's own calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chrome, press, settle, start, world } from './support/worker.js';

const files = new Map();
globalThis.fetch = async (url) => ({ text: async () => files.get(url.replace('chrome-extension://ours/', '')) ?? '' });
chrome.runtime.getManifest = () => ({ version: '1' });
let reloads = 0;
chrome.runtime.reload = () => { reloads += 1; };
const tick = async () => {
  reloads = 0;
  chrome.alarms.onAlarm.fire({ name: 'tick' });
  await settle();
  return reloads;
};

// Source: the ask that a change to the native host restarts it. The browser starts a new host with each reload.
test('a change in the native host alone reloads the extension, once', async () => {
  await start();
  assert.equal(await tick(), 0, 'the first look only notes how the files are');
  files.set('tools/host.js', 'new host');
  assert.deepEqual([await tick(), await tick()], [1, 0]);
});

// Source: the rule "Never interrupt a call, a recording or unsaved work to install."
test('while a page\'s comment tool is in use the reload waits, and comes at the first tick after', async () => {
  await start({ page: { results: { commentsInUse: true } } });
  await tick();
  await press();
  files.set('background.js', 'new worker');
  assert.deepEqual([await tick(), await tick()], [0, 0]);
  world.page.results.commentsInUse = false;
  assert.deepEqual([await tick(), await tick()], [1, 0]);
});
