// R11: a click on the words selected in a page starts a comment on them. In every web page, so it does next to nothing:
// it tells the worker that there was such a click, and no more. The worker then does all that a press of the menu does.
(() => {
  if (globalThis.browserTabHelperSelection?.restore) return; // Here already.

  // What has a use of its own for a click, the extension's own boxes included.
  const OWN_CLICK = 'a,button,input,textarea,select,option,label,summary,audio,video,iframe,embed,object,[contenteditable]:not([contenteditable="false"]),'
    + '[onclick],[role=button],[role=link],[role=checkbox],[role=menuitem],[role=option],[role=tab],[role=textbox],[data-no-comment],[id^="browser-tab-helper"]';
  const NEAR_PX = 4; // As the blog's double-click has it.

  let press = null; // { x, y, range } of a press on the selection, until the next one.

  const isOn = (range, x, y) => [...range.getClientRects()].some((box) => x >= box.left - NEAR_PX && x <= box.right + NEAR_PX && y >= box.top - NEAR_PX && y <= box.bottom + NEAR_PX);

  // The browser lets go of the selection before the click comes, so it is looked at here.
  window.addEventListener('mousedown', (event) => {
    // The second press of a double-click selects a word, and the first has asked for the comment.
    if (event.detail > 1 && press) return;
    press = null;
    if (!event.isTrusted || event.button !== 0 || event.detail !== 1 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    const selection = getSelection();
    if (!selection.rangeCount || !selection.toString().trim() || document.designMode === 'on') return;
    if (event.composedPath().some((node) => node.matches?.(OWN_CLICK))) return;
    // A page with its own comment tool, such as the blog, has its own click.
    if (document.getElementById('blog-annot-btn')) return;
    const range = selection.getRangeAt(0).cloneRange();
    if (isOn(range, event.clientX, event.clientY)) press = { x: event.clientX, y: event.clientY, range };
  }, true);

  // Last in line, so that a page which uses the click itself has said so.
  window.addEventListener('click', (event) => {
    if (!press || !event.isTrusted || event.detail !== 1 || event.defaultPrevented) return;
    if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > NEAR_PX) return;
    // Without an id, the extension has reloaded and this copy is cut off from it.
    if (chrome.runtime?.id) chrome.runtime.sendMessage({ type: 'selection-click' }).catch(() => {});
  });

  globalThis.browserTabHelperSelection = {
    /** Selects the clicked words again, for the comment tool to read. Once, and only until the next press. */
    restore() {
      if (!press) return;
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(press.range);
      press = null;
    },
  };
})();
