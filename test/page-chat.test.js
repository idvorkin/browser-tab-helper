// R11: what leaves this Mac about a page: its address cut to what is allowed, and the two requests that carry it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PAGE_QUERY } from '../src/data/page-query.js';
import { KEEP_QUERY_MAX, pageAddress, readRequest, sendRequest } from '../src/lib/page-chat.js';

const SECRETS = 'https://user:pa55@app.example.com/report/7?access_token=tok3n&id=42&state=abc&utm_source=x&q=words#sect=tok3n';
const VIDEO = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123&t=42s&si=tok3n&pp=tok3n#tok3n';

test('an address loses its fragment, its login and its whole query', () => {
  assert.deepEqual(pageAddress(SECRETS), { url: 'https://app.example.com/report/7', keepQuery: [] });
  assert.deepEqual(pageAddress('https://example.com/a?id=1'), { url: 'https://example.com/a', keepQuery: [] });
  assert.deepEqual(pageAddress('http://example.com:8080'), { url: 'http://example.com:8080/', keepQuery: [] });
});

test('a video page keeps only its id, on any of the site\'s names', () => {
  assert.deepEqual(pageAddress(VIDEO), { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', keepQuery: ['v'] });
  for (const host of ['youtube.com', 'm.youtube.com', 'music.youtube.com']) {
    assert.equal(pageAddress(`https://${host}/watch?t=1&v=abc`).url, `https://${host}/watch?v=abc`);
  }
  assert.deepEqual(pageAddress('https://www.youtube.com/feed/library?si=tok3n'), { url: 'https://www.youtube.com/feed/library', keepQuery: [] });
});

test('a Hacker News page keeps its id and nothing else', () => {
  assert.deepEqual(pageAddress('https://news.ycombinator.com/item?id=8863&p=2&auth=tok3n#9224'), { url: 'https://news.ycombinator.com/item?id=8863', keepQuery: ['id'] });
  assert.equal(pageAddress('https://ycombinator.com/item?id=1').url, 'https://ycombinator.com/item');
});

test('a kept name is kept once, exactly by name, and only on its own site', () => {
  assert.equal(pageAddress('https://www.youtube.com/watch?v=one&v=tok3n&V=tok3n').url, 'https://www.youtube.com/watch?v=one');
  assert.equal(pageAddress('https://www.youtube.com/watch?v=a%26si%3Dtok3n').url, 'https://www.youtube.com/watch?v=a%26si%3Dtok3n', 'stays one value');
  assert.equal(pageAddress('https://notyoutube.com/watch?v=tok3n').url, 'https://notyoutube.com/watch');
  assert.equal(pageAddress('https://youtube.com.example.com/watch?v=tok3n').url, 'https://youtube.com.example.com/watch');
});

test('only web pages have an address to send', () => {
  for (const url of ['file:///Users/me/a.html', 'edge://settings', 'data:text/html,x', 'javascript:1', 'nonsense', '', undefined, null]) {
    assert.equal(pageAddress(url), null, String(url));
  }
});

test('the POST: nothing of a token, and only the fields that may go', () => {
  const { path, body } = sendRequest({ page_url: SECRETS, title: 'Report', text: '"a" — b', id: 'blog-1234abcd', selection: 'tok3n', tab: 7 });
  assert.equal(path, '/page-chat');
  assert.deepEqual(body, { page_url: 'https://app.example.com/report/7', title: 'Report', text: '"a" — b', id: 'blog-1234abcd' });
  assert.doesNotMatch(JSON.stringify(body), /tok3n|pa55/);
});

test('the GET: nothing of a token', () => {
  const { path } = readRequest({ page: SECRETS, after: 'm 1&page=x' });
  assert.doesNotMatch(path, /tok3n|pa55/);
  const query = new URL(path, 'http://127.0.0.1').searchParams;
  assert.deepEqual([...query], [['page', 'https://app.example.com/report/7'], ['after', 'm 1&page=x']]);
});

test('both name the kept query, so a video has a thread of its own', () => {
  const { body } = sendRequest({ page_url: VIDEO, title: 'V', text: 'hi', id: 'blog-1234abcd' });
  assert.equal(body.page_url, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  assert.deepEqual(body.keep_query, ['v']);
  assert.doesNotMatch(JSON.stringify(body), /tok3n|PL123|42s/);

  const { path } = readRequest({ page: VIDEO });
  assert.deepEqual([...new URL(path, 'http://127.0.0.1').searchParams],
    [['page', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'], ['keep_query', 'v']]);
});

test('no request for a page with no address to send', () => {
  assert.equal(sendRequest({ page_url: 'file:///a', title: '', text: 'x', id: 'blog-1234abcd' }), null);
  assert.equal(readRequest({ page: 'edge://settings' }), null);
});

test('no site keeps more names than the server takes', () => {
  assert.equal(KEEP_QUERY_MAX, 5);
  for (const { site, names } of PAGE_QUERY) assert.ok(names.length > 0 && names.length <= KEEP_QUERY_MAX, site);
});
