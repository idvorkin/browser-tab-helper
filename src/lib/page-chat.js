// R11: what leaves this Mac about a page. The address is cut down by a list of names that may stay, never by guessing
// which look like a login, because the server stores it as sent.
import { ARTICLE_SITES } from '../data/article-sites.js';
import { PAGE_QUERY } from '../data/page-query.js';

export const KEEP_QUERY_MAX = 5;

export const TEXT_MAX = 4000;
export const TITLE_MAX = 200;
// The browser takes at most 1 MB from the host in one message.
const ANSWER_MAX_BYTES = 900_000;
const MESSAGE_ID = /^[A-Za-z0-9_-]{8,64}$/;

const isOn = (host, site) => host === site || host.endsWith(`.${site}`);

/** The query names that say which page it is, on this host. */
export function queryNames(host) {
  return PAGE_QUERY.find(({ site }) => isOn(host, site))?.names ?? [];
}

/** How to tell articles apart on this host, or null where the address does. */
export function articleRule(host) {
  return ARTICLE_SITES.find(({ site }) => isOn(host, site)) ?? null;
}

/** { url, keepQuery } for a web page, or null for anything else. */
export function pageAddress(raw) {
  if (typeof raw !== 'string' || !URL.canParse(raw)) return null;
  const page = new URL(raw);
  if (page.protocol !== 'http:' && page.protocol !== 'https:') return null;
  const names = queryNames(page.hostname);
  const keepQuery = names.filter((name) => page.searchParams.has(name));
  const query = new URLSearchParams(keepQuery.map((name) => [name, page.searchParams.get(name)])).toString();
  return { url: `${page.origin}${page.pathname}${query && `?${query}`}`, keepQuery };
}

export const cutTitle = (title) => [...title].slice(0, TITLE_MAX).join('');

/** The POST for one message, or null. Picks its fields, so nothing else a caller holds can go along. */
export function sendRequest({ page_url: raw, title, text, id, reply_to }) {
  const page = pageAddress(raw);
  if (!page) return null;
  const body = { page_url: page.url, title: cutTitle(title), text, id };
  if (page.keepQuery.length) body.keep_query = page.keepQuery;
  if (reply_to !== undefined) body.reply_to = reply_to;
  return { path: '/page-chat', body };
}

/** The GET for a page's thread, or for what came after the message `after`; or null. */
export function readRequest({ page: raw, after }) {
  const page = pageAddress(raw);
  if (!page) return null;
  const query = new URLSearchParams({ page: page.url });
  if (after) query.set('after', after);
  for (const name of page.keepQuery) query.append('keep_query', name);
  return { path: `/page-chat?${query}` };
}

/** The GET for how the agent is. It names no page. */
export const STATUS_REQUEST = { path: '/larry/status' };

/** The part of that answer the tool's dot shows. */
export function pickStatus({ state, why, queued }) {
  if (!['idle', 'busy', 'down'].includes(state)) throw new Error('the chat server did not say how the agent is');
  return { ok: true, state, ...(typeof why === 'string' && { why }), ...(Number.isInteger(queued) && { queued }) };
}

/** What is wrong with a message to send, or null. The server's own limits, said here in plain words. */
export function sendProblem({ title, text, id, reply_to }) {
  if (typeof text !== 'string' || text.trim() === '') return 'the comment is empty';
  if ([...text].length > TEXT_MAX) return `the comment is too long: with its quote it can have ${TEXT_MAX} characters`;
  if (typeof title !== 'string') return 'the title is not text';
  if (typeof id !== 'string' || !MESSAGE_ID.test(id)) return 'the comment has no proper id';
  if (reply_to !== undefined && (typeof reply_to !== 'string' || !MESSAGE_ID.test(reply_to))) return 'the question this is about has no proper id';
  return null;
}

const bytes = (value) => new TextEncoder().encode(JSON.stringify(value)).length;

/** The cards with the fields the tool draws, or undefined: the tool then shows the messages. */
function pickCards(cards) {
  if (!Array.isArray(cards)) return undefined;
  const picked = cards.filter((card) => Array.isArray(card?.rows)).map(({ id, title, state, says, rows, answer, more, doing }) => ({
    id, title, state, says, rows, answer, more: Array.isArray(more) ? more.map(({ id: of, words }) => ({ id: of, words })) : undefined, doing,
  }));
  // All or none: with some of the cards the tool would hide the messages of the others.
  return bytes(picked) > ANSWER_MAX_BYTES / 2 ? undefined : picked;
}

/** The part of the server's answer the tool draws, newest kept when it is too long for one message. */
export function trimAnswer({ messages, receipts, cards }) {
  const known = receipts && typeof receipts === 'object' ? receipts : {};
  const picked = pickCards(cards);
  let room = ANSWER_MAX_BYTES - bytes(known) - (picked ? bytes(picked) : 0);
  const kept = [];
  const all = Array.isArray(messages) ? messages : [];
  for (const { id, who, ts, text, receipt } of all.toReversed()) {
    const message = { id, who, ts, text, receipt };
    room -= bytes(message) + 1;
    if (room < 0) break;
    kept.unshift(message);
  }
  const answer = { ok: true, messages: kept, receipts: known };
  if (picked) {
    // Only what was cut here is gone. After the first read an answer holds just the new messages, but always every card.
    // A card that stays keeps all its ids: the tool skips a message it lacks, and finds a follow-up's card by them.
    const cut = new Set(all.slice(0, all.length - kept.length).map(({ id }) => id));
    answer.cards = picked.filter(({ rows }) => rows.some((id) => !cut.has(id)));
  }
  return answer;
}
