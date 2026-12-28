// Functions that run inside a page through chrome.scripting.executeScript({ func }). Chrome serializes the function
// text, so each one must stand alone: no imports, no outer variables.

/**
 * R7: the page's selected text, or null. A masked field's selection is never read: when focus is in one, the answer is
 * null however much else is selected. Masked means type=password, autocomplete naming a password, or a field masked
 * with CSS, as sites do to stop browsers offering to save it. This errs towards returning nothing.
 *
 * R11: with want = 'masked', whether there is a masked field anywhere in this frame, open shadow roots included: true,
 * 'hidden' when a person can see none of them, or false. A hidden one refuses the page just the same; the difference is
 * only what the refusal says. In one function, so that both rules mean the same fields.
 */
export function readSelection(doc, want) {
  doc ??= document;
  const isMasked = (el) => {
    if (el?.tagName?.toLowerCase() === 'input' && (el.type ?? '').toLowerCase() === 'password') return true;
    if ((el?.getAttribute?.('autocomplete') ?? '').toLowerCase().includes('password')) return true;
    const security = el && doc.defaultView?.getComputedStyle?.(el)?.getPropertyValue('-webkit-text-security');
    return Boolean(security && security !== 'none');
  };
  if (want === 'masked') {
    // Only fields: the CSS is inherited, and masked text that nobody types is no password field.
    const FIELDS = 'input,textarea,select,[contenteditable],[autocomplete]';
    const search = (root) => [
      ...[...root.querySelectorAll(FIELDS)].filter(isMasked),
      ...[...root.querySelectorAll('*')].flatMap((el) => (el.shadowRoot ? search(el.shadowRoot) : [])),
    ];
    // Any doubt says that it can be seen.
    const isUnseen = (el) => {
      if (el.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) return true;
      const box = el.getBoundingClientRect?.();
      if (!box) return false;
      if (box.width < 2 || box.height < 2) return true;
      const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
      if (x < 0 || y < 0 || x >= doc.defaultView.innerWidth || y >= doc.defaultView.innerHeight) return false;
      // Under something else, as where a sign-in page keeps it behind the box for the name.
      const top = el.getRootNode().elementFromPoint(x, y);
      return Boolean(top) && top !== el && !top.contains(el) && top.control !== el;
    };
    const found = search(doc);
    return found.length > 0 && (found.every(isUnseen) ? 'hidden' : true);
  }

  let active = doc.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  if (isMasked(active)) return null;
  const tag = active?.tagName?.toLowerCase();

  // getSelection() does not report text selected inside a field.
  if (tag === 'textarea' || tag === 'input') {
    let start = null;
    let end = null;
    try {
      start = active.selectionStart;
      end = active.selectionEnd;
    } catch {
      // Input types without a text selection throw on some engines.
    }
    if (start !== null && end !== null && end > start) return active.value.slice(start, end);
  }
  const text = doc.getSelection?.()?.toString() ?? '';
  return text === '' ? null : text;
}

/**
 * R7: where you are on the page: the headings above you, the element under the pointer, and the text on screen.
 *   { headings: [{ level, text }], pointed: { tag, id, role, label, text } | null, visible, truncated }
 * What is typed in a field is never read, only its label. Top frame only.
 * ponytail: an element outside the viewport is skipped with everything in it, so a child positioned back into view is
 * missed. Checking every element would fix that and make long pages slow.
 */
export function readPlace() {
  const MAX_VISIBLE = 12000;
  const MAX_MS = 150;
  const started = performance.now();
  const clean = (text, max) => {
    const flat = (text ?? '').trim().replace(/\s+/g, ' ');
    return flat.length > max ? `${flat.slice(0, max)}…` : flat;
  };
  const isField = (el) => el.matches('input,textarea,select,[contenteditable=""],[contenteditable=true]');
  const isMasked = (style) => !['', 'none'].includes(style.getPropertyValue('-webkit-text-security'));

  // The text on screen, in document order, through open shadow roots.
  const pieces = [];
  let length = 0;
  let truncated = false;
  const visit = (node) => {
    if (truncated) return;
    if (length > MAX_VISIBLE || performance.now() - started > MAX_MS) {
      truncated = true;
      return;
    }
    if (node.nodeType === Node.TEXT_NODE) {
      const text = clean(node.data, 4000);
      if (!text) return;
      const range = document.createRange();
      range.selectNodeContents(node);
      const box = range.getBoundingClientRect();
      if (box.width <= 0 || box.bottom <= 0 || box.top >= innerHeight || box.right <= 0 || box.left >= innerWidth) return;
      pieces.push(text);
      length += text.length + 1;
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE || /^(script|style|noscript|template)$/i.test(node.tagName) || isField(node)) return;
    const style = getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden' || isMasked(style)) return;
    const box = node.getBoundingClientRect();
    const hasBox = box.width > 0 && box.height > 0;
    if (hasBox && (box.bottom <= 0 || box.top >= innerHeight || box.right <= 0 || box.left >= innerWidth)) return;
    for (const child of (node.shadowRoot ?? node).childNodes) visit(child);
  };
  if (document.body) visit(document.body);

  let hovered = [...document.querySelectorAll(':hover')].at(-1) ?? null;
  while (hovered?.shadowRoot) {
    const inner = [...hovered.shadowRoot.querySelectorAll(':hover')].at(-1);
    if (!inner) break;
    hovered = inner;
  }
  if (hovered === document.documentElement || hovered === document.body) hovered = null;
  const pointed = hovered && {
    tag: hovered.tagName.toLowerCase(),
    id: hovered.id || null,
    role: hovered.getAttribute('role'),
    label: clean(hovered.getAttribute('aria-label') || hovered.getAttribute('alt') || hovered.getAttribute('placeholder')
      || hovered.getAttribute('title') || hovered.getAttribute('name'), 200) || null,
    text: isField(hovered) || hovered.closest('[contenteditable=""],[contenteditable=true]') || isMasked(getComputedStyle(hovered))
      ? null : clean(hovered.innerText, 500) || null,
  };

  // The headings above the pointer; without one, or over a block that holds headings itself, above the top third.
  const HEADING = 'h1,h2,h3,h4,h5,h6,[role=heading]';
  const all = [...document.querySelectorAll(HEADING)].filter((el) => el.getClientRects().length > 0);
  const byPointer = hovered?.isConnected && hovered.getRootNode() === document && !hovered.querySelector(HEADING);
  const headings = [];
  for (const el of all) {
    const above = byPointer
      ? el.contains(hovered) || Boolean(el.compareDocumentPosition(hovered) & Node.DOCUMENT_POSITION_FOLLOWING)
      : el.getBoundingClientRect().top <= innerHeight / 3;
    if (!above) continue;
    const level = Number(el.getAttribute('aria-level')) || Number(/^h([1-6])$/i.exec(el.tagName)?.[1]) || 2;
    while (headings.length > 0 && headings.at(-1).level >= level) headings.pop();
    headings.push({ level, text: clean(el.innerText, 200) });
  }

  return { headings: headings.filter((h) => h.text), pointed, visible: pieces.join('\n'), truncated };
}

/**
 * R7: one action on this page's own comments (src/lib/comments.js names them). Runs in the page's world, for
 * window.blogAnnotate. Answers { ok: true, ... } or { error }. Only `send` sends anything.
 * ponytail: on a page without window.blogAnnotate.comments it finds the buttons by the element ids the page uses, so
 * renaming them there breaks this with an error. It can go when every page has the newer way in.
 */
export async function pageComments({ action, id, note, quote, url }) {
  const samePage = (a, b) => a.split('#')[0] === b.split('#')[0];
  if (!samePage(location.href, url)) return { error: 'another page is in front' };
  const comments = window.blogAnnotate;
  if (typeof comments?.set !== 'function') return { error: 'this page has no comments' };
  const api = comments.comments?.version === 1 ? comments.comments : null;
  const byId = (id) => document.getElementById(id);
  const until = async (test, ms = 400) => {
    const end = performance.now() + ms;
    while (!test() && performance.now() < end) await new Promise((done) => setTimeout(done, 10));
    return test();
  };
  const isOpen = () => (byId('blog-annot-modal')?.style.display ?? 'none') !== 'none' && Boolean(byId('blog-annot-card')?.firstChild);
  const typing = comments.enabled() && isOpen() ? { error: 'a comment or review is already open on the page' } : null;

  // What the page has saved in this browser, as an older page keeps it. Read only.
  const stored = () => {
    try {
      const list = JSON.parse(localStorage.getItem('blogAnnotateBuffer') ?? '[]');
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  };
  const list = async () => {
    if (api) return (await api.list()).map((item) => ({ id: String(item.id), quote: item.quote ?? '', note: item.note ?? '', intent: item.intent ?? 'note' }));
    const here = byId('blog-annot-meta')?.dataset.permalink || location.pathname;
    return stored().map((item) => ({
      id: String(item.ts),
      quote: item.quote ?? '',
      note: item.comment ?? '',
      intent: item.intent ?? 'note',
      // The page's Send takes the comments left on other pages too, so they are listed, and marked.
      ...(item.permalink && item.permalink !== here ? { page: item.permalink } : {}),
    }));
  };
  // Turning comments on makes the page send any earlier note that was meant to go and could not.
  const turnOn = () => {
    if (comments.enabled()) return null;
    if (stored().some((item) => item.toChat)) return { error: 'an earlier comment is waiting to be sent, and turning Comments on would send it. Turn them on by hand first' };
    comments.set(true);
    return null;
  };
  // The page's own words can name an address or a title, so only a status goes out.
  const refusal = (what, words) => {
    const status = /\b[45]\d\d\b/.exec(String(words ?? ''))?.[0];
    return { error: `the page could not ${what}${status ? ` (status ${status})` : ''}` };
  };
  const NEWER = { error: 'this page is too old for that; do it by hand on the page' };

  if (action === 'list') return { ok: true, comments: await list() };

  if (action === 'chat') {
    if (!api) return NEWER;
    const off = turnOn();
    if (off) return off;
    const answer = await api.chat();
    if (!Array.isArray(answer?.messages)) return refusal('read the chat', answer?.error);
    return { ok: true, messages: answer.messages.map(({ author, time, text }) => ({ author, time, text })) };
  }

  if (['edit', 'remove', 'show'].includes(action)) {
    if (!api) return NEWER;
    if (!(await list()).some((item) => item.id === id)) return { error: 'no comment with that id' };
    const off = turnOn();
    if (off) return off;
    const answer = await (action === 'edit' ? api.edit(id, { note }) : api[action](id));
    if (answer?.error) return refusal(`${action} the comment`, answer.error);
    const now = (await list()).find((item) => item.id === id);
    if (action === 'remove' ? now : !now) return { error: `the page did not ${action} the comment` };
    if (action === 'edit' && now.note !== note) return { error: 'the page did not change the comment' };
    return { ok: true, id };
  }

  if (action === 'send') {
    if (typing) return typing;
    const waiting = (await list()).length;
    if (waiting === 0) return { error: 'there are no comments to send' };
    const off = turnOn();
    if (off) return off;
    if (api) {
      const answer = await api.send();
      if (answer?.ok) return { ok: true, count: answer.count ?? waiting };
      return answer?.error ? refusal('send the comments', answer.error) : { error: 'outcome unknown: the page did not say whether the comments were sent' };
    }
    // Where the page offers Connect, its Send can ask for an address or a token, or go to another service.
    const send = byId('blog-annot-send');
    if (!send || byId('blog-annot-connect') || !byId('blog-annot-larry-dot')) return NEWER;
    if (send.disabled) return { error: 'the page is already sending' };
    send.click();
    // The worker stops waiting long before this and says the outcome is unknown.
    await until(() => !send.textContent.startsWith('Sending'), 60_000);
    const problem = isOpen() ? byId('blog-annot-note')?.textContent : '';
    if (problem) {
      // The page opened its review to say so. Closed again, or it would block the next request.
      byId('blog-annot-close')?.click();
      return refusal('send the comments', problem);
    }
    const left = stored().length;
    return left < waiting ? { ok: true, count: waiting - left } : { error: 'outcome unknown: the comments are still on the page. Look at it before sending again' };
  }

  if (action !== 'add') return { error: 'unknown action' };
  if (typing) return typing;

  const OWN = '[id^=blog-annot]';
  const flat = (text) => text.replace(/\s+/g, ' ').trim();
  const onScreen = (range) => {
    const box = range.getBoundingClientRect();
    return box.bottom > 0 && box.top < innerHeight;
  };

  // Every place the quote appears in the text shown, ignoring differences in white space.
  const rangesOf = (wanted) => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => (node.parentElement.closest(`script,style,noscript,textarea,${OWN}`)
        || !node.parentElement.checkVisibility() ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    let text = '';
    const at = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      for (let i = 0; i < node.data.length; i += 1) {
        const space = /\s/.test(node.data[i]);
        if (space && (text === '' || text.endsWith(' '))) continue;
        text += space ? ' ' : node.data[i];
        at.push([node, i]);
      }
    }
    const found = [];
    for (let i = text.indexOf(wanted); i >= 0; i = text.indexOf(wanted, i + wanted.length)) {
      const range = document.createRange();
      range.setStart(...at[i]);
      const [last, offset] = at[i + wanted.length - 1];
      range.setEnd(last, offset + 1);
      found.push(range);
    }
    return found;
  };

  const selection = getSelection();
  let range;
  if (quote) {
    const all = rangesOf(flat(quote));
    if (all.length === 0) return { error: 'the quoted text is not on the page' };
    const seen = all.filter(onScreen);
    const candidates = seen.length > 0 ? seen : all;
    if (candidates.length > 1) return { error: `the quoted text is there ${candidates.length} times; quote more of it` };
    [range] = candidates;
  } else if (selection.rangeCount > 0 && flat(selection.toString())) {
    range = selection.getRangeAt(0).cloneRange();
  } else {
    const block = [...document.querySelectorAll(':hover')].at(-1)?.closest('p,li,h1,h2,h3,h4,h5,h6,blockquote,pre,td,th,dt,dd,figcaption');
    if (!block || !flat(block.textContent)) return { error: 'point at a paragraph, select some text, or quote it' };
    range = document.createRange();
    range.selectNodeContents(block);
    const nested = block.querySelector('ul,ol');
    if (block.tagName === 'LI' && nested) range.setEndBefore(nested);
  }
  const holder = range.commonAncestorContainer;
  if ((holder.nodeType === Node.ELEMENT_NODE ? holder : holder.parentElement).closest(OWN)) {
    return { error: 'that is part of the comments themselves' };
  }

  const off = turnOn();
  if (off) return off;

  // The newer way in takes the text, so it cannot tell two equal passages apart; the composer can.
  const text = range.toString();
  if (api && rangesOf(flat(text)).length === 1) {
    const before = (await list()).map((item) => item.id);
    const answer = await api.add({ quote: text, note });
    if (answer?.error) return refusal('add the comment', answer.error);
    const added = (await list()).find((item) => !before.includes(item.id));
    return added ? { ok: true, quote: flat(added.quote), id: added.id } : { error: 'the page did not save the note' };
  }

  const bubble = byId('blog-annot-btn');
  const saved = () => Number(/\d+/.exec(byId('blog-annot-count')?.textContent ?? '')?.[0] ?? NaN);
  const before = saved();
  if (!bubble || Number.isNaN(before)) return { error: "the page's comments are not the kind this knows" };

  // As a hand would: select the text, take the bubble, write, save.
  selection.removeAllRanges();
  selection.addRange(range);
  const chosen = flat(selection.toString());
  bubble.style.display = 'none';
  document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  if (!await until(() => bubble.style.display === 'block')) return { error: 'the page did not offer a comment there' };
  bubble.click();

  const field = byId('blog-annot-text');
  const save = byId('blog-annot-save');
  const quoted = flat(byId('blog-annot-card')?.querySelector('blockquote')?.textContent ?? '');
  const cancel = (error) => {
    byId('blog-annot-cancel')?.click();
    return { error };
  };
  if (!field || !save) return cancel("the page's composer did not open");
  // In the page's diff view the quote is mapped back to the article, so it may differ from what is shown.
  if (quoted !== chosen && !document.getElementById('rich-diff-view')) return cancel('the page took other text than was chosen');
  // Saving with this ticked would send the note. Unticked by script, so the page does not record it as a preference.
  const boxes = [...byId('blog-annot-card').querySelectorAll('input[type=checkbox]')];
  for (const box of boxes) box.checked = false;
  field.value = note;
  if (field.value.trim() === '' || boxes.some((box) => box.checked)) return cancel('the note could not be written');
  save.click();
  if (saved() !== before + 1) return cancel('the page did not save the note');
  return { ok: true, quote: quoted, id: (await list()).at(-1)?.id };
}

/**
 * R8: this frame's text and controls.
 *   pageControls('read')             { text, controls: [{ tag, label, href }] }
 *   pageControls('locate', n)        scrolls control n into view and returns its centre in top-frame coordinates
 *                                    as { x, y }, or clicks it and returns { clicked: true } when a cross-origin
 *                                    parent frame hides those coordinates.
 * ponytail: the DOM click in a cross-origin frame is untrusted, so a page checking isTrusted can ignore it. Mapping
 * frames to CDP targets would fix that if it ever matters.
 */
export function pageControls(mode, localIndex) {
  const SELECTOR = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=tab],[role=menuitem],[onclick],[contenteditable=true]';

  const isVisible = (el) => {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none';
  };

  const labelOf = (el) => {
    const type = (el.type ?? '').toLowerCase();
    // A field's value is what you typed, so it is no label. Only a button's value names it.
    const buttonValue = type === 'submit' || type === 'button' || type === 'reset' ? el.value : '';
    return (el.getAttribute('aria-label') || el.innerText || buttonValue || el.placeholder || el.title || el.name || '')
      .trim().replace(/\s+/g, ' ').slice(0, 200);
  };

  const controls = [...document.querySelectorAll(SELECTOR)].filter(isVisible);

  if (mode === 'read') {
    return {
      text: document.body?.innerText ?? '',
      controls: controls.map((el) => ({
        tag: el.tagName.toLowerCase(),
        label: labelOf(el),
        ...(el.href ? { href: el.href } : {}),
      })),
    };
  }

  const el = controls[localIndex];
  if (!el) return { error: 'the control is gone; read the page again' };
  el.scrollIntoView({ block: 'center', inline: 'center' });
  const rect = el.getBoundingClientRect();
  let x = rect.left + rect.width / 2;
  let y = rect.top + rect.height / 2;
  try {
    for (let frame = window; frame !== window.top; frame = frame.parent) {
      const outer = frame.frameElement;
      if (!outer) throw new Error('cross-origin');
      const box = outer.getBoundingClientRect();
      x += box.left + outer.clientLeft;
      y += box.top + outer.clientTop;
    }
  } catch {
    el.click();
    return { clicked: true };
  }
  return { x, y };
}
