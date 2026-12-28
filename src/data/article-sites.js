// R11: sites that show other sites' articles, where the address does not say which. On these a comment belongs to the
// article, not to the reader. To add a site, add an entry: `site` covers its subdomains, the rest are CSS selectors.
// src/content/articles.js reads them.
//   article  the element that holds one article, and `id`, its attribute that names it for good
//   address  the path that stands for the article, before its id
//   link     inside it: the title, linking to the original
//   open     inside it: what shows only while it is the one open, where the site can list titles alone
//   feed     inside it: the feed's name. Else `feedPage.name` in the page, where the path matches `feedPage.path`.
export const ARTICLE_SITES = [
  {
    site: 'theoldreader.com',
    article: '.post[data-identifier]:not(.sponsored)',
    id: 'data-identifier',
    address: '/posts/',
    link: 'h3 a:not(.spritz)',
    open: '.list-post',
    feed: '.label-feed',
    feedPage: { path: '^/feeds/[0-9a-f]+$', name: 'h1' },
  },
];
