// R11: what the worker decides about the comment tool. The worker does the asking and the injecting.
import { isBlocked } from './block-list.js';
import { TEXT_MAX, TITLE_MAX, pageAddress } from './page-chat.js';
import { pickTalk } from './page-talk.js';

/** The menu entry's id and the command's name. */
export const COMMENT_PAGE = 'comment-page';
/** The id of the menu entry on selected text. */
export const COMMENT_SELECTION = 'comment-selection';

/** Why a page gets no tool before anyone is asked anything, as { reason, text }, or null. */
export function pressProblem({ url, pendingUrl, incognito }) {
  if (incognito) return { reason: 'private-window', text: 'No comments in a private window.' };
  if (pageAddress(url)) return null;
  if (!url && pageAddress(pendingUrl)) return { reason: 'not-loaded-yet', text: 'This page has not started to load yet. Try again in a moment.' };
  return { reason: 'not-a-web-page', text: 'Comments work only on web pages.' };
}

const DOING = {
  sites: 'waiting for the helper on this Mac', address: 'waiting for the page to answer', password: 'looking for a password field',
  'own-tool': 'looking for the page\'s own comment tool', 'page-script': 'putting the tool into the page', prepare: 'putting the tool into the page',
  tool: 'putting the tool into the page', show: 'showing the tool', select: 'starting your comment', close: 'taking the tool away',
};
export const waitingLine = (step) => `Still ${step === 'close' ? 'closing' : 'opening'} comments: ${DOING[step] ?? 'starting'}.`;
export const tooSlowLine = (step, ms) => `Comments gave up after ${Math.round(ms / 1000)} s of ${DOING[step]}. Try again, or reload the page.`;

/** The comment with its article's own address on a last line, or without it when the chat would not take that much. */
function withArticle(text, article) {
  const line = `\nArticle: ${article?.url}`;
  return article && typeof text === 'string' && [...text].length + [...line].length <= TEXT_MAX ? text + line : text;
}

// Less of a title than this says too little about the article.
const TITLE_MIN = 40;
/**
 * A recording's title with its article's own address after it, the title shortened to make room; or without the address
 * when that leaves too little of the title. The server passes on nothing else a recording could carry it in: `permalink`
 * would put it in another thread than the article's comments.
 */
function titleWithArticle(title, article) {
  const end = ` · ${article?.url}`;
  const room = TITLE_MAX - [...end].length;
  if (!article || typeof title !== 'string' || room < TITLE_MIN) return title;
  const letters = [...title];
  return (letters.length > room ? `${letters.slice(0, room - 1).join('')}…` : title) + end;
}

/**
 * What a message from a page's tool may ask of the host, or { error }. `sender` is the browser's word for who sent it,
 * `isOpen` says that a press put the tool into that very document, and the address in the message counts only on the
 * sender's own site. `article` is the original address of an article read in a reader, whose own site counts too.
 */
export function toolRequest(message, sender, isOpen) {
  const no = (error) => ({ error });
  if (!sender.tab || sender.frameId !== 0 || !isOpen) return no('the comment tool is not open here');
  if (sender.tab.incognito) return no('no comments in a private window');
  const { ask } = message;
  // Asked again and again without a press of the reader's, so nothing of the page or the message goes along.
  if (ask === 'status') return { url: sender.url, ask: 'larry-status', what: {} };
  if (!['send', 'read', 'talk-open', 'talk-send'].includes(ask)) return no('unknown request');
  const page = pageAddress(ask === 'talk-open' ? sender.url : ask === 'read' ? message.page : message.page_url);
  if (!page || new URL(page.url).origin !== new URL(sender.url).origin) return no('that is another page');
  if (ask === 'talk-open') return { url: page.url, ask };
  const article = message.article === undefined ? null : pageAddress(message.article);
  if (ask === 'talk-send') return { url: page.url, article: article?.url, ask: 'page-talk-send', what: { talk: { ...pickTalk(message), page_url: page.url, title: titleWithArticle(message.title, article) } } };
  return ask === 'send'
    ? { url: page.url, article: article?.url, ask: 'page-chat-send', what: { page_url: page.url, title: message.title, text: withArticle(message.text, article), id: message.id, ...(message.reply_to !== undefined && { reply_to: message.reply_to }) } }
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

export const HAS_PASSWORD = 'this page has a password field';
export const HAS_HIDDEN_PASSWORD = 'this page has a hidden password field, one you cannot see';

/**
 * Why a page gets no tool and sends nothing, from the search for a masked field in each of its frames, or null. The top
 * frame must still be the document asked about, and every frame that answered must have said no.
 */
export function passwordProblem(frames, documentId) {
  const unchecked = 'this page could not be checked for a password field. Try again';
  if (!frames?.some((frame) => frame.frameId === 0 && frame.documentId === documentId)) return unchecked;
  if (frames.some(({ result }) => result === true)) return HAS_PASSWORD;
  if (frames.some(({ result }) => result === 'hidden')) return HAS_HIDDEN_PASSWORD;
  return frames.every(({ result }) => result === false) ? null : unchecked;
}

/** Why nothing goes out for this address, from the host's answer about the block list, or null. */
export function siteProblem(url, { ok, sites, error }) {
  if (!ok) return `comments are not set up: ${error}`;
  return isBlocked(url, sites) ? 'this site is on the block list' : null;
}
