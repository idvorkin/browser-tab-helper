// R11: which article is being read, on a site whose address does not say (src/data/article-sites.js). It runs beside
// comments.js in the extension's own script world, and only on those sites.
(() => {
  const REST_MS = 200;
  // A reader's keys put an article's top at the top of the list, give or take a rounded pixel and a border.
  const EDGE_PX = 3;
  const squash = (text, max) => [...(text ?? '').replace(/\s+/g, ' ').trim()].slice(0, max).join('');
  const links = new Map(); // An article's id to its original address, for a comment sent once the article is gone.
  let rule = null;
  let moved = null;
  let chosen = null;
  let shown = null;
  let resting = null;

  const all = () => [...document.querySelectorAll(rule.article)];

  /** The top and bottom of what can be seen of the list, which may scroll inside the page. */
  const viewOf = (el) => {
    for (let box = el.parentElement; box && box !== document.body; box = box.parentElement) {
      if (!/auto|scroll/.test(getComputedStyle(box).overflowY)) continue;
      const { top, bottom } = box.getBoundingClientRect();
      return { top: Math.max(0, top), bottom: Math.min(innerHeight, bottom) };
    }
    return { top: 0, bottom: innerHeight };
  };

  const look = () => {
    const articles = all();
    if (!articles.length) return { seen: [] };
    const view = viewOf(articles[0]);
    const line = view.top + (view.bottom - view.top) / 4;
    const seen = articles.map((el) => ({ el, box: el.getBoundingClientRect() }))
      .filter(({ box }) => box.height > 0 && box.bottom > view.top + EDGE_PX && box.top < view.bottom);
    return { seen, view, line, landed: seen.find(({ box }) => Math.abs(box.top - view.top) <= EDGE_PX)?.el };
  };

  const current = () => {
    const { seen, line, landed } = look();
    const open = seen.filter(({ el }) => el.querySelector(rule.open)?.getClientRects().length);
    if (open.length === 1) return open[0].el;
    if (seen.some(({ el }) => el === chosen)) return chosen;
    return landed ?? (seen.find(({ box }) => box.bottom > line) ?? seen.at(-1))?.el ?? null;
  };

  const tellIfMoved = () => {
    const now = current();
    if (now === shown) return;
    shown = now;
    moved();
  };

  const articleAt = (node) => (node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement)?.closest(rule.article);
  const choose = (node) => {
    const el = articleAt(node);
    if (!el) return;
    chosen = el;
    tellIfMoved();
  };
  const onSelection = () => choose(getSelection().anchorNode);
  const onMouse = ({ target }) => choose(target);

  // Only once it rests: on its way a scroll passes the tops of other articles.
  const onRest = () => {
    const { seen, view, line, landed } = look();
    const selection = getSelection();
    const held = !selection.isCollapsed && articleAt(selection.anchorNode) === chosen;
    const box = seen.find(({ el }) => el === chosen)?.box;
    if (landed) chosen = landed;
    else if (!held && box && box.bottom <= line && box.top < view.top) chosen = null; // Read to its end, and past.
    tellIfMoved();
  };
  const onScroll = () => {
    clearTimeout(resting);
    resting = setTimeout(onRest, REST_MS);
  };

  const listen = (change) => {
    document[change]('selectionchange', onSelection);
    document[change]('mousedown', onMouse, true);
    // A scroll inside an element is heard only on its way down.
    document[change]('scroll', onScroll, true);
  };

  const linkOf = (el) => el?.querySelector(rule.link);

  globalThis.browserTabHelperArticles = {
    /** `onMove` is called when another article is being read. */
    start(siteRule, onMove) {
      rule = siteRule;
      moved = onMove;
      chosen = articleAt(getSelection().anchorNode) ?? null;
      shown = current();
      listen('addEventListener');
    },

    stop() {
      clearTimeout(resting);
      listen('removeEventListener');
    },

    /** The article as the comment tool wants a page, or null where there is none. */
    page() {
      const el = current();
      const id = el?.getAttribute(rule.id);
      if (!id) return null;
      const link = linkOf(el);
      if (link) links.set(id, link.href);
      const feed = el.querySelector(rule.feed)
        ?? (new RegExp(rule.feedPage.path).test(location.pathname) ? document.querySelector(rule.feedPage.name) : null);
      // The server cuts a title at 200, so the feed's name keeps its room.
      const title = [squash(link?.textContent, 130), squash(feed?.textContent, 60)].filter(Boolean).join(' · ');
      return { permalink: rule.address + encodeURIComponent(id), title: title || document.title };
    },

    /** The original address of the article that page() gave this address, or undefined. */
    original(address) {
      const { pathname } = new URL(address);
      if (!pathname.startsWith(rule.address)) return undefined;
      const id = decodeURIComponent(pathname.slice(rule.address.length));
      return linkOf(all().find((el) => el.getAttribute(rule.id) === id))?.href ?? links.get(id);
    },
  };
})();
