// R11: sites that show many articles or posts on one page, where the address does not say which. On these a comment
// belongs to the article, not to the page. To add a site, add an entry: `site` covers its subdomains, the rest are CSS
// selectors unless they say otherwise. src/content/articles.js reads them.
//   article  the element that holds one article
//   keys     what the site's own keys do to the article they go to: bring it to the `top` of the list, or give it the
//            `focus`
// Where the articles come from other sites:
//   id       the article's attribute that names it for good
//   address  the path that stands for the article, before its id
//   link     inside it: the title, linking to the original
//   open     inside it: what shows only while it is the one open, where the site can list titles alone
//   feed     inside it: the feed's name. Else `feedPage.name` in the page, where the path matches `feedPage.path`.
// Where each article has a page of its own on the site, whose address then stands for it:
//   own      that page's path, as a pattern without its end. Its group is the author's name.
//   link     inside the article: links that may go to that page. The first that does is the article's.
//   words    inside it: its text
export const ARTICLE_SITES = [
  {
    site: 'theoldreader.com',
    article: '.post[data-identifier]:not(.sponsored)',
    keys: 'top',
    id: 'data-identifier',
    address: '/posts/',
    link: 'h3 a:not(.spritz)',
    open: '.list-post',
    feed: '.label-feed',
    feedPage: { path: '^/feeds/[0-9a-f]+$', name: 'h1' },
  },
  {
    site: 'x.com',
    // A quoted post is inside the one that quotes it: an article of its own, or something with the role of a link.
    article: 'article:not(article article)',
    keys: 'focus',
    own: '^/([^/]+)/status/\\d+',
    // The link that covers a quoted post is hidden from screen readers, and on a post's own page it comes first.
    link: 'a[href*="/status/"]:not([aria-hidden="true"], article article *)',
    words: '[lang]:not(article article *, [role="link"] *)',
  },
];
