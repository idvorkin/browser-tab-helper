// R11: what the worker decides about the comment tool. The worker does the asking and the injecting.
import { isBlocked } from './block-list.js';
import { pageAddress } from './page-chat.js';

/** The menu entry's id and the command's name. */
export const COMMENT_PAGE = 'comment-page';

/** Why a page gets no tool before anyone is asked anything, or null. */
export function pressProblem({ url, incognito }) {
  if (incognito) return 'No comments in a private window.';
  if (!pageAddress(url)) return 'Comments work only on web pages.';
  return null;
}

/**
 * What a message from a page's tool may ask of the host, or { error }. `sender` is the browser's word for who sent it,
 * `openIn` the document a press put the tool into, and the address in the message counts only on the sender's own site.
 */
export function toolRequest(message, sender, openIn) {
  const no = (error) => ({ error });
  if (!sender.tab || sender.frameId !== 0 || !openIn || sender.documentId !== openIn) return no('the comment tool is not open here');
  if (sender.tab.incognito) return no('no comments in a private window');
  const { ask } = message;
  if (ask !== 'send' && ask !== 'read') return no('unknown request');
  const page = pageAddress(ask === 'send' ? message.page_url : message.page);
  if (!page || new URL(page.url).origin !== new URL(sender.url).origin) return no('that is another page');
  return ask === 'send'
    ? { url: page.url, ask: 'page-chat-send', what: { page_url: page.url, title: message.title, text: message.text, id: message.id } }
    : { url: page.url, ask: 'page-chat-read', what: { page: page.url, after: message.after } };
}

const MARKER_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The keys of markers that are over: "something was sent from this page", with the page's address in the key, kept by
 * the tool so that it looks for answers there. One without a readable time is over too. Nothing else ever is.
 */
export function endedMarkers(stored, now) {
  return Object.keys(stored).filter((key) => {
    if (!/^comments\|[^|]*\|blogAnnotateSentFrom:/.test(key)) return false;
    try {
      return !(now - JSON.parse(stored[key]).at < MARKER_MS);
    } catch {
      return true;
    }
  });
}

/** Why nothing goes out for this address, from the host's answer about the block list, or null. */
export function siteProblem(url, { ok, sites, error }) {
  if (!ok) return `comments are not set up: ${error}`;
  return isBlocked(url, sites) ? 'this site is on the block list' : null;
}
