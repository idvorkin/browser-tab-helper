// R10: links on the call page open in the window beside it.
import { normalizeUrl } from './normalize.js';

// The page of the call-larry skill, which stays in view while the user reads what it links to.
const CALL_PAGE = /^file:\/\/\/.*\/CallLarry\/board\/index\.html(?:[?#]|$)/;

/**
 * Where a tab opened from the call page goes: `{ windowId }` to move it, `{ windowId, existing }` when that window
 * already shows the page, or null to leave the tab alone. `windows` come with their tabs.
 */
export function besidePlan(tab, opener, windows) {
  if (!CALL_PAGE.test(opener?.url ?? '')) return null;
  const others = windows.filter((win) => win.id !== opener.windowId && win.type === 'normal'
    && win.state !== 'minimized' && win.incognito === opener.incognito);
  if (!others.length) return null;
  // The window furthest to the right, where the user keeps what they are reading.
  const beside = others.reduce((best, win) => (win.left > best.left ? win : best));
  // A tab that is still loading has only a pendingUrl, and a second click often comes before the first tab has loaded.
  const pageIn = (shown) => normalizeUrl(shown.pendingUrl || shown.url || '');
  const page = pageIn(tab);
  const existing = page && beside.tabs?.find((other) => pageIn(other) === page);
  return existing ? { windowId: beside.id, existing: existing.id } : { windowId: beside.id };
}
