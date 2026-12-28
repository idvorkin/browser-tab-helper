// R11: what leaves this Mac about a page. The address is cut down by a list of names that may stay, never by guessing
// which look like a login, because the server stores it as sent.
import { ARTICLE_SITES } from '../data/article-sites.js';
import { PAGE_QUERY } from '../data/page-query.js';

export const KEEP_QUERY_MAX = 5;

export const TEXT_MAX = 4000;
const TITLE_MAX = 200;
// The browser takes at most 1 MB from the host in one message.
const ANSWER_MAX_BYTES = 900_000;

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
export function sendRequest({ page_url: raw, title, text, id }) {
  const page = pageAddress(raw);
  if (!page) return null;
  const body = { page_url: page.url, title: cutTitle(title), text, id };
  if (page.keepQuery.length) body.keep_query = page.keepQuery;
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

/** What is wrong with a message to send, or null. The server's own limits, said here in plain words. */
export function sendProblem({ title, text, id }) {
  if (typeof text !== 'string' || text.trim() === '') return 'the comment is empty';
  if ([...text].length > TEXT_MAX) return `the comment is too long: with its quote it can have ${TEXT_MAX} characters`;
  if (typeof title !== 'string') return 'the title is not text';
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) return 'the comment has no proper id';
  return null;
}

/** The part of the server's answer the tool draws, newest kept when it is too long for one message. */
export function trimAnswer({ messages, receipts }) {
  const bytes = (value) => new TextEncoder().encode(JSON.stringify(value)).length;
  const known = receipts && typeof receipts === 'object' ? receipts : {};
  let room = ANSWER_MAX_BYTES - bytes(known);
  const kept = [];
  for (const { id, who, ts, text, receipt } of (Array.isArray(messages) ? messages : []).toReversed()) {
    const message = { id, who, ts, text, receipt };
    room -= bytes(message) + 1;
    if (room < 0) break;
    kept.unshift(message);
  }
  return { ok: true, messages: kept, receipts: known };
}
