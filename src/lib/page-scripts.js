// Functions that run inside a page through chrome.scripting.executeScript({ func }). Chrome serializes the function
// text, so each one must stand alone: no imports, no outer variables.

/**
 * R7: the page's selected text, or null. A masked field's selection is never read: when focus is in one, the answer is
 * null however much else is selected. Masked means type=password, autocomplete naming a password, or a field masked
 * with CSS, as sites do to stop browsers offering to save it. This errs towards returning nothing.
 */
export function readSelection(doc = document) {
  let active = doc.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  const tag = active?.tagName?.toLowerCase();
  if (tag === 'input' && (active.type ?? '').toLowerCase() === 'password') return null;
  if ((active?.getAttribute?.('autocomplete') ?? '').toLowerCase().includes('password')) return null;
  const security = active && doc.defaultView?.getComputedStyle?.(active)?.getPropertyValue('-webkit-text-security');
  if (security && security !== 'none') return null;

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
 * R7: saves `note` on this page through its own comment composer, and sends it nowhere. Runs in the page's world, for
 * window.blogAnnotate. Answers { ok: true, quote } or { error }.
 * ponytail: it finds the composer by the element ids the page uses, so renaming them there breaks this with an error. A
 * way in on window.blogAnnotate would fix that.
 */
export async function addComment({ note, quote, url }) {
  const samePage = (a, b) => a.split('#')[0] === b.split('#')[0];
  if (!samePage(location.href, url)) return { error: 'another page is in front' };
  const comments = window.blogAnnotate;
  if (typeof comments?.set !== 'function') return { error: 'this page has no comments' };
  const byId = (id) => document.getElementById(id);
  const until = async (test, ms = 400) => {
    const end = performance.now() + ms;
    while (!test() && performance.now() < end) await new Promise((done) => setTimeout(done, 10));
    return test();
  };
  const isOpen = () => (byId('blog-annot-modal')?.style.display ?? 'none') !== 'none' && Boolean(byId('blog-annot-card')?.firstChild);
  if (comments.enabled() && isOpen()) return { error: 'a comment or review is already open on the page' };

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

  if (!comments.enabled()) comments.set(true);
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
  return { ok: true, quote: quoted };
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
