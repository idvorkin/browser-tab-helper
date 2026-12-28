// background.js itself, on a stand-in for the browser's own calls and the host. One worker for each test file.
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

export const world = { tabs: new Map(), scripts: [], lines: [], created: [], badges: [], titles: [], menus: [], asked: [], host: null, page: {}, pinned: true };
export let port = null;
export const chrome = {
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
    onClicked: event(), getTitle: async () => 'All tabs', getUserSettings: async () => ({ isOnToolbar: world.pinned }), setBadgeBackgroundColor: async () => {},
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
      if (what.func?.name === 'lineInPage') {
        world.lines.push(what.args[0]);
        return [{ frameId: 0, documentId: here, result: what.args[0] !== null }];
      }
      const kind = what.files?.[0] ?? (what.world === 'MAIN' ? 'main-probe' : what.func.name);
      world.scripts.push({ kind, target: what.target, args: what.args });
      if (world.page.stuckAt === kind) return new Promise(() => {});
      const result = { 'main-probe': world.page.own ?? false, whereAmI: { href: world.page.href ?? world.tabs.get(what.target.tabId)?.url, loaded: !world.page.loading, hasBody: true } }[kind]
        ?? (kind in (world.page.results ?? {}) ? world.page.results[kind] : kind === 'readSelection' ? false : { ok: true });
      const frames = [{ frameId: 0, documentId: here, result }];
      if (what.target.allFrames) frames.push(...(world.page.frames ?? []).map((inFrame, at) => ({ frameId: at + 5, documentId: `frame${at}`, result: inFrame })));
      return what.target.allFrames && world.page.hangs ? new Promise(() => {}) : frames;
    },
  },
};
globalThis.chrome = chrome;
world.host = () => null;
await import('../../background.js');
// The real one, also where a test has put a clock of its own in place.
const wait = setTimeout;
export const settle = () => new Promise((done) => wait(done, 25));
await settle();

export const SITES = { ok: true, sites: ['work.example'] };
export const start = async ({ url = 'https://a.test/story?session=tok3n', host = ({ ask }) => (ask === 'page-chat-sites' ? SITES : { ok: true, messages: [], receipts: {} }), page = {}, ...tab } = {}) => {
  Object.assign(world, { tabs: new Map([[7, { id: 7, windowId: 1, active: true, title: 'T', url, incognito: false, ...tab }]]), host, page });
  for (const list of ['scripts', 'lines', 'created', 'badges', 'titles', 'asked']) world[list] = [];
  for (const key of Object.keys(chrome.storage.session.held)) delete chrome.storage.session.held[key];
  world.pinned = true;
  if (!port) { chrome.alarms.onAlarm.fire({ name: 'tick' }); await settle(); }
};
export const press = async () => {
  chrome.contextMenus.onClicked.fire({ menuItemId: 'comment-page' }, world.tabs.get(7));
  await settle();
};
export const kinds = () => world.scripts.map(({ kind }) => kind);
export const send = (message, sender = {}) => new Promise((done) => {
  const from = { id: 'ours', url: 'https://a.test/other', frameId: 0, documentId: 'doc1', tab: world.tabs.get(7), ...sender };
  chrome.runtime.onMessage.fire({ type: 'page-comment', ...message }, from, done);
});
/** What reached the host for the server, and for the log. */
export const toServer = () => world.asked.filter(({ ask }) => !['page-chat-sites', 'comment-log'].includes(ask));
export const logged = () => world.asked.filter(({ ask }) => ask === 'comment-log').flatMap(({ entries }) => entries);
export function dropPort() {
  const gone = port;
  port = null;
  gone.onDisconnect.fire();
}
