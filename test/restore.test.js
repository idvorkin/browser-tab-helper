import test from 'node:test';
import assert from 'node:assert/strict';
import { restoreWindows } from '../src/lib/restore.js';

// A browser with `open` tabs. Tabs in `gone` closed after the plan was made; tabs in `stuck` refuse to move.
function fakeBrowser({ open = [], gone = [], stuck = [] }) {
  const live = new Map(open.filter((id) => !gone.includes(id)).map((id) => [id, { id, windowId: 1 }]));
  const groups = [];
  let next = 100;
  const need = (id) => {
    if (!live.has(id)) throw new Error(`No tab with id: ${id}.`);
    if (stuck.includes(id)) throw new Error('Tabs cannot be edited right now');
    return live.get(id);
  };
  const add = (windowId, url) => {
    const tab = { id: next++, windowId, url };
    live.set(tab.id, tab);
    return tab;
  };
  const place = (tab, windowId) => {
    live.delete(tab.id);
    live.set(tab.id, { ...tab, windowId });
  };
  return {
    groups,
    inWindow: (windowId) => [...live.values()].filter((tab) => tab.windowId === windowId).map((tab) => tab.url ?? tab.id),
    windows: {
      create: async ({ tabId, url }) => {
        const id = next++;
        if (tabId === undefined) return { id, tabs: [add(id, url)] };
        place(need(tabId), id);
        return { id, tabs: [live.get(tabId)] };
      },
    },
    tabs: {
      get: async (id) => {
        if (!live.has(id)) throw new Error('gone');
        return live.get(id);
      },
      move: async (id, { windowId }) => place(need(id), windowId),
      create: async ({ windowId, url }) => add(windowId, url),
      update: async () => {},
      group: async ({ tabIds }) => groups.push(tabIds.map((id) => live.get(id).url ?? id)) - 1,
    },
    tabGroups: { update: async () => {} },
  };
}

const tab = (tabId, url = `https://${tabId}.test/`) => ({ kind: 'tab', tabId, url, pinned: false });
const newest = (browser) => browser.inWindow(100);

test('restore moves open tabs and opens the others, in order', async () => {
  const browser = fakeBrowser({ open: [1, 2] });
  const outcome = await restoreWindows([{ items: [tab(1), tab(null, 'https://new.test/'), tab(2)] }], browser);
  assert.deepEqual(outcome, { windows: 1, opened: 1, moved: 2, failed: [] });
  assert.deepEqual(newest(browser), [1, 'https://new.test/', 2]);
});

test('a tab that closed during the restore is opened again, and the rest carries on', async () => {
  const browser = fakeBrowser({ open: [1, 2, 3], gone: [2] });
  const outcome = await restoreWindows([{ items: [tab(1), tab(2), tab(3)] }], browser);
  assert.deepEqual(outcome, { windows: 1, opened: 1, moved: 2, failed: [] });
  assert.deepEqual(newest(browser), [1, 'https://2.test/', 3]);
});

test('the first tab of a window may be the one that closed', async () => {
  const browser = fakeBrowser({ open: [1, 2], gone: [1] });
  const outcome = await restoreWindows([{ items: [tab(1), tab(2)] }], browser);
  assert.deepEqual(outcome, { windows: 1, opened: 1, moved: 1, failed: [] });
});

test('an open tab that refuses to move is reported, not opened twice', async () => {
  const browser = fakeBrowser({ open: [1, 2, 3], stuck: [1] });
  const group = { kind: 'group', title: 'g', color: 'blue', collapsed: false, tabs: [tab(1), tab(2), tab(3)] };
  const outcome = await restoreWindows([{ items: [group] }], browser);
  assert.equal(outcome.windows, 1);
  assert.equal(outcome.moved, 2);
  assert.equal(outcome.opened, 0);
  assert.deepEqual(outcome.failed.map(({ what }) => what), ['https://1.test/']);
  assert.deepEqual(browser.groups, [[2, 3]]);
});
