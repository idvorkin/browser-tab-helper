// R11: carries the comment tool (src/vendor/annotate.js) into the page in front, on a press and never by itself. It
// runs in the extension's own script world, which the page cannot see into. The worker calls prepare, runs the tool's
// file, then show; and close on the next press.
(() => {
  if (typeof globalThis.browserTabHelperComments?.prepare === 'function') return;

  const HOST_ID = 'browser-tab-helper-comments';
  // The bar ends the site's name, so that no port or longer name begins with it.
  const PREFIX = `comments|${location.origin}|`;
  // Asked for now: it cannot be once the extension reloads.
  const { name: NAME } = chrome.runtime.getManifest();
  const RELOAD = `${NAME} was updated. Reload this page to go on. Your saved words are kept: copy any you typed just now.`;
  const UNSAVED = 'Your last words are not saved: the browser\'s storage refuses them. Keep this page open, or copy them.';
  const RETRY_MS = 3000;
  const NOTICE_MS = 12_000;
  const BUBBLE_MS = 1500;
  const TYPING_MS = 10 * 60_000;
  // The comment tool reads storage at once, the extension's storage answers later: so a copy here, written through.
  const words = new Map();
  let typedAt = -Infinity;
  const unsaved = new Set();
  let writing = Promise.resolve();
  let failed = false;
  let again = null;
  let host = null;
  let root = null;
  let notice = null;
  let articles = null; // articles.js, on a site whose address does not say which article is read.

  /** Says it in the tool, whatever is open there. null takes it away. */
  const tell = (text) => {
    if (!text) {
      notice?.remove();
      notice = null;
      return;
    }
    if (!root) return;
    if (!notice) {
      notice = document.createElement('div');
      notice.setAttribute('role', 'alert');
      notice.style.cssText = 'position: fixed; left: 16px; bottom: 16px; z-index: 2147483647; max-width: 320px; padding: 10px 14px; border-radius: 8px; background: #b3261e; color: #fff; font: 600 14px/1.4 system-ui, sans-serif';
    }
    notice.textContent = text;
    root.append(notice);
  };

  // Closing the tab now would lose words. There only while that is so.
  const askToStay = (event) => {
    event.preventDefault();
    event.returnValue = '';
  };

  const save = (key) => {
    unsaved.add(key);
    window.addEventListener('beforeunload', askToStay);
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
      if (failed) {
        const cutOff = !chrome.runtime?.id;
        tell(cutOff ? RELOAD : UNSAVED);
        clearTimeout(again);
        if (!cutOff) again = setTimeout(retry, RETRY_MS);
      } else if (!unsaved.size) {
        window.removeEventListener('beforeunload', askToStay);
        tell(null);
      }
    });
  };
  const retry = () => {
    for (const key of [...unsaved]) save(key);
  };

  // An article's original address, under the path that stands for the article. After a reload the article may be nowhere
  // in the page, and what was written about it still needs the address: to carry it, and for the block list.
  const ORIGINAL = 'original:';
  // The tool's note that something went from a page. It stays long after the words are gone.
  const SENT_FROM = 'blogAnnotateSentFrom:';
  const originalOf = (path) => articles?.original(path) ?? words.get(ORIGINAL + path);
  /** Keeps the original address of each article that words not sent yet are about, and of no other. */
  const keepOriginals = () => {
    if (!articles) return;
    // The tool names the article in the words' key or beside them.
    const unsent = [...words].filter(([key]) => !key.startsWith(ORIGINAL) && !key.startsWith(SENT_FROM)).flat().join('\n');
    const isAbout = (path) => unsent.split(path).slice(1).some((rest) => !/^[\w%-]/.test(rest));
    for (const [path, link] of articles.originals()) {
      if (words.get(ORIGINAL + path) === link || !isAbout(path)) continue;
      words.set(ORIGINAL + path, link);
      save(ORIGINAL + path);
    }
    for (const key of [...words.keys()]) {
      if (!key.startsWith(ORIGINAL) || isAbout(key.slice(ORIGINAL.length))) continue;
      words.delete(key);
      save(key);
    }
  };
  /**
   * A throw means: not taken, and the copy is as it was. The tool then keeps the words where they are, in the box or in
   * its memory, and offers them again. Taking them here as well would make it add the same comment at every press.
   */
  const put = (key, value) => {
    if (value !== undefined && value !== words.get(key) && !key.startsWith(SENT_FROM)) typedAt = performance.now();
    if (value !== undefined) {
      if (!chrome.runtime?.id) {
        tell(RELOAD);
        throw new Error(RELOAD);
      }
      if (failed) {
        retry();
        throw new Error(UNSAVED);
      }
      words.set(key, value);
    } else words.delete(key);
    save(key);
    keepOriginals();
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

  const cutOff = () => {
    tell(RELOAD);
    return RELOAD;
  };

  const ask = async (message) => {
    // Gone once the extension reloads. This copy of the script is then cut off from it.
    if (!chrome.runtime?.id) return { ok: false, error: cutOff() };
    try {
      const out = await chrome.runtime.sendMessage({ type: 'page-comment', ...message });
      // The tool takes any answer without `ok: false` as sent, and then drops the comment.
      return typeof out?.ok === 'boolean' ? out : { ok: false, error: 'The extension could not do that.', unknown: true };
    } catch {
      // Asked, and no answer: it may have done it.
      return { ok: false, error: chrome.runtime?.id ? `${NAME} did not answer, so it may have gone. Sending it again is safe.` : cutOff(), unknown: true };
    }
  };

  /** Says it in the tool for a moment, unless something else is said there meanwhile. */
  const tellBriefly = (text) => {
    if (notice) return;
    tell(text);
    const said = notice;
    setTimeout(() => { if (notice === said) tell(null); }, NOTICE_MS);
  };

  /**
   * One recording, as annotate.js wants it: like a MediaRecorder. The microphone is the extension's, in a document of its
   * own, so this site is never asked for it. What was said comes over second by second: if that document ends, all but
   * the last second is here.
   */
  const openRecorder = async () => {
    const out = await ask({ ask: 'talk-open' });
    if (!out.ok) {
      tellBriefly(out.error);
      throw new Error(out.error);
    }
    const port = chrome.runtime.connect({ name: 'recorder' });
    let level = null;
    // It records before this is asked to start. What comes until then waits, since the tool only listens from there on.
    let early = [];
    const recorder = {
      state: 'inactive', mimeType: '', onstart: null, ondataavailable: null, onstop: null,
      level: () => level,
      start: () => {
        recorder.state = 'recording';
        const held = early;
        early = null;
        held.forEach(hear);
      },
      stop: () => { port.postMessage({ do: 'stop' }); },
      close: () => port.disconnect(),
    };
    const stopped = () => {
      if (recorder.state === 'inactive') return;
      recorder.state = 'inactive';
      recorder.onstop?.();
    };
    const hear = (message) => {
      // The other document has a clock of its own; the time of day is the same in both.
      if (message.started) recorder.onstart?.({ timeStamp: performance.now() - (Date.now() - message.started) });
      if (message.chunk) recorder.ondataavailable?.({ data: new Blob([Uint8Array.from(atob(message.chunk), (c) => c.charCodeAt(0))]) });
      if (message.ended && recorder.state === 'recording') tellBriefly('The recording stopped by itself. What you said until then is kept: press Send.');
      if (message.stopped || message.ended) stopped();
    };
    const take = (message) => (early ? early.push(message) : hear(message));
    return new Promise((done, fail) => {
      port.onMessage.addListener((message) => {
        if (message.ready) {
          recorder.mimeType = message.mime;
          done(recorder);
        }
        if (message.error) fail(new Error(message.error));
        if ('level' in message) level = message.level;
        if (message.started || message.chunk || message.stopped) take(message);
      });
      port.onDisconnect.addListener(() => {
        fail(new Error('the recorder ended'));
        take({ ended: true });
      });
    });
  };

  const isTextBox = (el) => el.localName === 'textarea' || el.localName === 'input';

  // Vimium and its like take letters unless what has the focus can be written in. Into a closed root they cannot see, so
  // while a box in it has the focus, its host says that it can. The attribute, since the CSS property does not count there.
  const lookEditable = ({ target }) => {
    if (isTextBox(target)) host?.setAttribute('contenteditable', 'true');
  };

  // Those extensions also keep Escape in a text box to themselves, and only take the focus away. No other loss of the
  // focus looks like that one: the window keeps it, nothing else gets it, no mouse did it, and the box is still there. So
  // then the tool gets its Escape.
  let mouse = false;
  // A click moves the focus right after its mousedown, before any timer runs.
  const noteMouse = () => {
    mouse = true;
    setTimeout(() => { mouse = false; });
  };
  const passEscape = ({ target, relatedTarget }) => {
    host?.removeAttribute('contenteditable');
    if (!isTextBox(target) || relatedTarget || !document.hasFocus() || mouse) return;
    const from = root;
    setTimeout(() => {
      if (root !== from || root.activeElement || !target.isConnected || !target.getClientRects().length) return;
      target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, cancelable: true }));
    });
  };

  // As pageAddress in src/lib/page-chat.js, which a script in a page cannot import. A test holds the two together, and
  // the worker and the host each cut the address again.
  const permalink = (names) => {
    const query = new URLSearchParams(location.search);
    const kept = new URLSearchParams();
    for (const name of names) if (query.has(name)) kept.set(name, query.get(name));
    return location.pathname + (kept.size ? `?${kept}` : '');
  };

  // The tool looks again which page this is when something comes or goes in it, and scrolling is neither.
  const lookAgain = () => {
    const nudge = document.createComment('');
    host.after(nudge);
    nudge.remove();
  };
  const original = (address) => {
    const article = originalOf(new URL(address).pathname);
    return article ? { article } : {};
  };

  const flush = async () => {
    retry();
    await writing;
    return unsaved.size === 0;
  };

  globalThis.browserTabHelperComments = {
    async prepare(names, articleRule = null) {
      const there = document.getElementById(HOST_ID);
      if (there) return there === host ? { ok: false, open: true } : { ok: false, error: RELOAD, reason: 'old-tool' };
      // The browser's own viewer draws it, and what is selected there cannot be read from here.
      if (document.contentType === 'application/pdf') return { ok: false, error: 'Comments do not work on a PDF.', reason: 'pdf' };
      chrome.storage.onChanged.removeListener(onChanged); // From a try that got no further.
      const stored = await chrome.storage.local.get(null);
      // From an earlier opening, and maybe sent or discarded in another tab since.
      for (const key of [...words.keys()]) if (!unsaved.has(key)) words.delete(key);
      for (const [name, value] of Object.entries(stored)) {
        const key = name.startsWith(PREFIX) ? name.slice(PREFIX.length) : null;
        if (key !== null && !unsaved.has(key)) words.set(key, value);
      }
      chrome.storage.onChanged.addListener(onChanged);
      host = document.createElement('div');
      host.id = HOST_ID;
      // Important: or the page's own rules could hide it, or put its Send under a click meant for something else.
      host.style.cssText = ['all: initial', 'position: absolute', 'top: 0', 'left: 0', 'z-index: 2147483647']
        .map((rule) => `${rule} !important`).join('; ');
      root = host.attachShadow({ mode: 'closed' });
      root.addEventListener('focusin', lookEditable);
      root.addEventListener('focusout', passEscape);
      window.addEventListener('mousedown', noteMouse, true);
      articles = articleRule && globalThis.browserTabHelperArticles;
      articles?.start(articleRule, lookAgain);
      window.annotateRoot = root;
      window.annotateTransport = {
        send: ({ page_url, title, text, id, reply_to }) => ask({ ask: 'send', page_url, title, text, id, ...(reply_to !== undefined && { reply_to }), ...original(page_url) }),
        read: ({ page, after }) => ask({ ask: 'read', page, after }),
        status: () => ask({ ask: 'status' }),
        talk: { open: openRecorder, send: (body) => ask({ ...body, ask: 'talk-send', ...original(body.page_url) }) },
        storage,
      };
      window.blogAnnotateSettings = { page: () => articles?.page() ?? { permalink: permalink(names), title: document.title } };
      return { ok: true };
    },

    show() {
      if (typeof window.blogAnnotate?.close !== 'function') {
        host = null;
        articles?.stop();
        chrome.storage.onChanged.removeListener(onChanged);
        return { ok: false, error: 'The comment tool did not start on this page.' };
      }
      // Edge sends what is typed in a text box to Microsoft, for its text prediction, and maybe for spelling. The tool's
      // boxes inherit this from the element they are in; they do not inherit it from the host, across the root.
      for (const el of root.children) {
        el.setAttribute('writingsuggestions', 'false');
        el.setAttribute('spellcheck', 'false');
      }
      document.documentElement.append(host);
      return { ok: true };
    },

    /** Opens the note box on the text selected in the page, as a press on the tool's own Comment bubble does. */
    async comment() {
      const bubble = root?.querySelector('#blog-annot-btn');
      if (!bubble) return { ok: false, error: 'The comment tool did not start on this page.' };
      // A double-click with the tool on: the tool has opened it at the second press.
      if (root.querySelector('#blog-annot-text')?.getClientRects().length) return { ok: true };
      // After a click on the selection (selection-click.js), which took it away.
      globalThis.browserTabHelperSelection?.restore?.();
      // The tool looks at the selection after this. Only the tool gets it: it does not leave the root.
      root.dispatchEvent(new MouseEvent('mouseup'));
      for (const until = performance.now() + BUBBLE_MS; performance.now() < until;) {
        await new Promise((done) => setTimeout(done, 30));
        if (bubble.getClientRects().length) {
          bubble.click();
          return { ok: true };
        }
      }
      return { ok: false, error: 'Highlight the words in the page, then press Comment.' };
    },

    /**
     * Whether a reload of the extension would cost something here: a recording, which is only in this page until it is sent,
     * words the storage does not have, or words typed so lately that somebody is still at them.
     */
    isInUse() {
      if (!host) return false;
      const talk = root.querySelector('#blog-annot-talk')?.getAttribute('data-state') ?? 'idle';
      return talk !== 'idle' || unsaved.size > 0 || performance.now() - typedAt < TYPING_MS;
    },

    /** With `why`, the tool goes by itself and not on a press, so a notice stays in the page for a moment. */
    async close(why) {
      if (!host) return { ok: true };
      // Before it goes, so that words with nowhere to go keep it open.
      if (!(await flush())) return { error: 'Not closed: your words could not be saved. Send or copy them first.' };
      const out = window.blogAnnotate.close();
      if (!out.ok) return out;
      const kept = await flush();
      if (why) {
        tell(`${why} ${kept ? 'Words not sent yet are kept.' : 'Your last words are kept only until this page closes.'}`);
        const left = host;
        left.id = ''; // No longer the tool, so a press finds none.
        setTimeout(() => left.remove(), NOTICE_MS);
      } else host.remove();
      articles?.stop();
      host = null;
      root = null;
      notice = null;
      window.removeEventListener('mousedown', noteMouse, true);
      chrome.storage.onChanged.removeListener(onChanged);
      return kept ? { ok: true } : { error: 'Closed, but the last words are kept only until this page closes.' };
    },
  };
})();
