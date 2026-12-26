// R11: what leaves this Mac about a page. The address is cut down by a list of names that may stay, never by guessing
// which look like a login, because the server stores it as sent.
import { PAGE_QUERY } from '../data/page-query.js';

export const KEEP_QUERY_MAX = 5;

const isOn = (host, site) => host === site || host.endsWith(`.${site}`);

/** { url, keepQuery } for a web page, or null for anything else. */
export function pageAddress(raw) {
  if (typeof raw !== 'string' || !URL.canParse(raw)) return null;
  const page = new URL(raw);
  if (page.protocol !== 'http:' && page.protocol !== 'https:') return null;
  const names = PAGE_QUERY.find(({ site }) => isOn(page.hostname, site))?.names ?? [];
  const keepQuery = names.filter((name) => page.searchParams.has(name));
  const query = new URLSearchParams(keepQuery.map((name) => [name, page.searchParams.get(name)])).toString();
  return { url: `${page.origin}${page.pathname}${query && `?${query}`}`, keepQuery };
}

/** The POST for one message, or null. Picks its fields, so nothing else a caller holds can go along. */
export function sendRequest({ page_url: raw, title, text, id }) {
  const page = pageAddress(raw);
  if (!page) return null;
  const body = { page_url: page.url, title, text, id };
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
