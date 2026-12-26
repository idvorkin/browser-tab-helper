// R11: sites whose query says which page it is. These names are kept in the address a comment carries; every other part
// of every query is dropped. `site` covers its subdomains. At most five names a site: the server takes no more.
export const PAGE_QUERY = [
  { site: 'news.ycombinator.com', names: ['id'] },
  { site: 'youtube.com', names: ['v'] },
];
