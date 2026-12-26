// R11: carries the comment tool (src/vendor/annotate.js) into the page in front, on a press and never by itself. It
// runs in the extension's own script world, which the page cannot see into. The worker calls prepare, runs the tool's
// file, then show; and close on the next press.
(() => {
  if (typeof globalThis.browserTabHelperComments?.prepare === 'function') return;

  const HOST_ID = 'browser-tab-helper-comments';
  // The bar ends the site's name, so that no port or longer name begins with it.
  const PREFIX = `comments|${location.origin}|`;
  const RELOAD = 'The extension was reloaded. Copy your words, then reload this page.';
  // The comment tool reads storage at once, the extension's storage answers later: so a copy here, written through.
  const words = new Map();
  const unsaved = new Set();
  let writing = Promise.resolve();
  let failed = false;
  let host = null;

  const save = (key) => {
    unsaved.add(key);
    writing = writing.then(async () => {
      if (!unsaved.has(key)) return;
      const value = words.get(key);
      try {
        if (value === undefined) await chrome.storage.local.remove(PREFIX + key);
        else await chrome.storage.local.set({ [PREFIX + key]: value });
        if (words.get(key) === value) unsaved.delete(key);
        failed = false;
      } catch {
        failed = true;
      }
    });
  };
  const put = (key, value) => {
    if (value === undefined) words.delete(key);
    else words.set(key, value);
    save(key);
    // The tool shows this where a browser's storage is full. The words are still in the copy.
    if (failed && value !== undefined) throw new Error('the words could not be saved');
  };
  const storage = {
    getItem: (key) => words.get(String(key)) ?? null,
    setItem: (key, value) => put(String(key), String(value)),
    removeItem: (key) => put(String(key), undefined),
    key: (index) => [...words.keys()][index] ?? null,
    get length() { return words.size; },
  };

  // Another tab on this site.
  const onChanged = (changes, area) => {
    if (area !== 'local') return;
    for (const [name, { newValue }] of Object.entries(changes)) {
      const key = name.startsWith(PREFIX) ? name.slice(PREFIX.length) : null;
      if (key === null || unsaved.has(key)) continue;
      if (newValue === undefined) words.delete(key);
      else words.set(key, newValue);
    }
  };

  const ask = async (message) => {
    // Gone once the extension reloads. This copy of the script is then cut off from it.
    if (!chrome.runtime?.id) return { ok: false, error: RELOAD };
    try {
      return await chrome.runtime.sendMessage({ type: 'page-comment', ...message });
    } catch {
      return { ok: false, error: chrome.runtime?.id ? 'The extension did not answer.' : RELOAD };
    }
  };

  // As pageAddress in src/lib/page-chat.js, which a script in a page cannot import. A test holds the two together, and
  // the worker and the host each cut the address again.
  const permalink = (names) => {
    const query = new URLSearchParams(location.search);
    const kept = new URLSearchParams();
    for (const name of names) if (query.has(name)) kept.set(name, query.get(name));
    return location.pathname + (kept.size ? `?${kept}` : '');
  };

  const flush = async () => {
    for (const key of [...unsaved]) save(key);
    await writing;
    return unsaved.size === 0;
  };

  globalThis.browserTabHelperComments = {
    async prepare(names) {
      if (document.getElementById(HOST_ID)) return { ok: false, error: RELOAD };
      chrome.storage.onChanged.removeListener(onChanged); // From a try that got no further.
      const stored = await chrome.storage.local.get(null);
      for (const [name, value] of Object.entries(stored)) {
        const key = name.startsWith(PREFIX) ? name.slice(PREFIX.length) : null;
        if (key !== null && !unsaved.has(key)) words.set(key, value);
      }
      chrome.storage.onChanged.addListener(onChanged);
      host = document.createElement('div');
      host.id = HOST_ID;
      // Not selectable: a page can read what is selected, and this may be an answer.
      // Important: or the page's own rules could hide it, or put its Send under a click meant for something else.
      host.style.cssText = ['all: initial', 'position: absolute', 'top: 0', 'left: 0', 'z-index: 2147483647', '-webkit-user-select: none', 'user-select: none']
        .map((rule) => `${rule} !important`).join('; ');
      window.annotateRoot = host.attachShadow({ mode: 'closed' });
      window.annotateTransport = {
        send: ({ page_url, title, text, id }) => ask({ ask: 'send', page_url, title, text, id }),
        read: ({ page, after }) => ask({ ask: 'read', page, after }),
        storage,
      };
      window.blogAnnotateSettings = { page: () => ({ permalink: permalink(names), title: document.title }) };
      return { ok: true };
    },

    show() {
      if (typeof window.blogAnnotate?.close !== 'function') {
        host = null;
        chrome.storage.onChanged.removeListener(onChanged);
        return { ok: false, error: 'The comment tool did not start on this page.' };
      }
      document.documentElement.append(host);
      return { ok: true };
    },

    async close() {
      if (!host) return { ok: true };
      // Before it goes, so that words with nowhere to go keep it open.
      if (!(await flush())) return { error: 'Not closed: your words could not be saved. Send or copy them first.' };
      const out = window.blogAnnotate.close();
      if (!out.ok) return out;
      const kept = await flush();
      host.remove();
      host = null;
      chrome.storage.onChanged.removeListener(onChanged);
      return kept ? { ok: true } : { error: 'Closed, but the last words are kept only until this page closes.' };
    },
  };
})();
