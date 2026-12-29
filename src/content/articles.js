// R11: which article or post is being read, on a site whose address does not say (src/data/article-sites.js). It runs
// beside comments.js in the extension's own script world, and only on those sites.
(() => {
  const REST_MS = 200;
  // A reader's keys put an article's top at the top of the list, give or take a rounded pixel and a border.
  const EDGE_PX = 3;
  const squash = (text, max) => [...(text ?? '').replace(/\s+/g, ' ').trim()].slice(0, max).join('').trimEnd();
  const links = new Map(); // An article's path to its original address, for a comment sent once the article is gone.
  const PAGE = 'page'; // Chosen: words in the page that are in no article.
  let rule = null;
  let moved = null;
  let chosen = null;
  let chosenOn = null; // The path of the page it was chosen on.
  let shown = null;
  let resting = null;

  /** The path of an article's own page, from the path of that page or of one below it, such as a photo in it. */
  const ownPath = (path) => (rule.own && path.match(rule.own)?.[0]) || null;

  /** The path that stands for an article, or null for an element that is none, such as an ad. */
  const addressOf = (el) => {
    if (!rule.own) {
      const id = el.getAttribute(rule.id);
      return id ? rule.address + encodeURIComponent(id) : null;
    }
    const link = [...el.querySelectorAll(rule.link)].find(({ origin, pathname }) => origin === location.origin && ownPath(pathname) === pathname);
    return link?.pathname ?? null;
  };

  const all = () => [...document.querySelectorAll(rule.article)].filter(addressOf);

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
    const landed = rule.keys === 'top' ? seen.find(({ box }) => Math.abs(box.top - view.top) <= EDGE_PX)?.el : undefined;
    return { seen, view, line, landed };
  };

  /** The article being read, or null where that is the page itself. */
  const current = () => {
    // The site has gone on to another page, maybe with the same elements still there.
    if (rule.own && chosenOn !== location.pathname) chosen = null;
    const { seen, view, line, landed } = look();
    const open = rule.open ? seen.filter(({ el }) => el.querySelector(rule.open)?.getClientRects().length) : [];
    if (open.length === 1) return open[0].el;
    if (seen.some(({ el }) => el === chosen)) return chosen;
    if (!rule.own) return landed ?? (seen.find(({ box }) => box.bottom > line) ?? seen.at(-1))?.el ?? null;
    const here = ownPath(location.pathname);
    if (here) return all().find((el) => addressOf(el) === here) ?? null;
    if (chosen === PAGE) return null;
    // Above the posts there can be something to read too, such as a profile.
    const next = seen.find(({ box }) => box.bottom > line);
    return next && next.box.top < (view.top + view.bottom) / 2 ? next.el : null;
  };

  const tellIfMoved = () => {
    const now = current();
    if (now === shown) return;
    shown = now;
    moved();
  };

  const articleAt = (node) => {
    const el = (node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement)?.closest(rule.article);
    return el && addressOf(el) ? el : null;
  };
  const choose = (what) => {
    if (!what) return;
    chosen = what;
    chosenOn = location.pathname;
    tellIfMoved();
  };
  /** What is selected: an article, or the page where its articles are not all there is to comment on. */
  const selected = () => {
    const { anchorNode, isCollapsed } = getSelection();
    return articleAt(anchorNode) ?? (rule.own && !isCollapsed ? PAGE : null);
  };
  const onSelection = () => {
    if (chosen === PAGE) {
      chosen = null;
      tellIfMoved();
    }
    choose(selected());
  };
  const onTouched = ({ target }) => choose(articleAt(target));

  // Only once it rests: on its way a scroll passes the tops of other articles.
  const onRest = () => {
    const { seen, view, line, landed } = look();
    const selection = getSelection();
    const held = !selection.isCollapsed && articleAt(selection.anchorNode) === chosen;
    const box = seen.find(({ el }) => el === chosen)?.box;
    if (landed) chosen = landed;
    else if (chosen === PAGE) {
      const words = selection.rangeCount ? selection.getRangeAt(0).getBoundingClientRect() : null;
      if (!words || words.bottom <= 0 || words.top >= innerHeight) chosen = null;
    } else if (!held && box && box.bottom <= line && box.top < view.top) chosen = null; // Read to its end, and past.
    tellIfMoved();
  };
  const onScroll = () => {
    clearTimeout(resting);
    resting = setTimeout(onRest, REST_MS);
  };

  const listen = (change) => {
    document[change]('selectionchange', onSelection);
    document[change]('mousedown', onTouched, true);
    if (rule.keys === 'focus') document[change]('focusin', onTouched);
    // A scroll inside an element is heard only on its way down.
    document[change]('scroll', onScroll, true);
  };

  /** Its title: its own words and who they are from. The server cuts one at 200, so the name keeps its room. */
  const titleOf = (el, address) => {
    const from = rule.own
      ? `@${address.match(rule.own)[1]}`
      : (el.querySelector(rule.feed) ?? (new RegExp(rule.feedPage.path).test(location.pathname) ? document.querySelector(rule.feedPage.name) : null))?.textContent;
    return [squash(el.querySelector(rule.own ? rule.words : rule.link)?.textContent, 130), squash(from, 60)].filter(Boolean).join(' · ');
  };

  globalThis.browserTabHelperArticles = {
    /** `onMove` is called when another article is being read. */
    start(siteRule, onMove) {
      rule = siteRule;
      moved = onMove;
      chosen = selected();
      chosenOn = location.pathname;
      shown = current();
      listen('addEventListener');
    },

    stop() {
      clearTimeout(resting);
      listen('removeEventListener');
    },

    /** The article as the comment tool wants a page, or null where the page itself is meant. */
    page() {
      const el = current();
      // On its own page an article may be out of the document, scrolled far away.
      const address = el ? addressOf(el) : ownPath(location.pathname);
      if (!address) return null;
      if (el && !rule.own) {
        const link = el.querySelector(rule.link);
        if (link) links.set(address, link.href);
      }
      return { permalink: address, title: (el && titleOf(el, address)) || document.title };
    },

    /** The original address of the article that page() gave this path, or undefined where it has none but that. */
    original(address) {
      if (rule.own) return undefined;
      return all().find((el) => addressOf(el) === address)?.querySelector(rule.link)?.href ?? links.get(address);
    },

    /** [path, original address] of every article page() gave. */
    originals: () => [...links],
  };
})();
