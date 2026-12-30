// R7: how long a page gets to answer a send: background.js itself, on a stand-in for the browser's own calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chrome, port, settle, start, world } from './support/worker.js';

// Source: "Sending may wait for another machine", so in real use the limit is 30 s. test/e2e shortens the setting.
test('a page gets 30 seconds to answer a send, or what the setting says, before the outcome is unknown', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await start({ page: { stuckAt: 'main-probe' } });
  const answers = [];
  port.postMessage = (message) => answers.push(message);
  const send = async () => {
    answers.length = 0;
    port.onMessage.fire({ type: 'comments', id: 1, details: { action: 'send', url: world.tabs.get(7).url } });
    await settle();
  };
  const after = async (ms) => { t.mock.timers.tick(ms); await settle(); return answers.map(({ error }) => /^outcome unknown/.test(error)); };

  await send();
  assert.deepEqual([await after(29_999), await after(1)], [[], [true]]);
  await chrome.storage.local.set({ settings: { commentSendTimeoutMs: 3000 } });
  await send();
  assert.deepEqual([await after(2999), await after(1)], [[], [true]]);
});
