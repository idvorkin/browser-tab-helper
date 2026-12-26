// R11: the block list. When in doubt, the tool is off everywhere.
import test from 'node:test';
import assert from 'node:assert/strict';
import { isBlocked, parseBlockList } from '../src/lib/block-list.js';

test('no list, a broken one and an empty one are all "not set up"', () => {
  for (const [text, why] of [
    [null, /no block list/], ['', /not a JSON list/], ['example.com', /not a JSON list/], ['{"example.com":true}', /not a JSON list/],
    ['"example.com"', /not a JSON list/], ['[]', /empty/],
  ]) {
    const { sites, problem } = parseBlockList(text);
    assert.equal(sites, null, String(text));
    assert.match(problem, why);
  }
});

test('one entry that is not a site\'s name spoils the list, by its place and not its text', () => {
  for (const entry of ['https://example.com', 'example.com/path', '*.example.com', 'example.com:8080', 'a b', '', ' ', '.', 'x..y', '-', 7, null, ['a.com']]) {
    const { sites, problem } = parseBlockList(JSON.stringify(['fine.example', entry]));
    assert.equal(sites, null, JSON.stringify(entry));
    assert.match(problem, /entry 2/);
    assert.doesNotMatch(problem, /fine|https|\*|8080/);
  }
});

test('a name is taken in any case, with spaces around it or a dot at the end, and in its own letters', () => {
  assert.deepEqual(parseBlockList('[" Example.COM ", "work.example.", "bücher.example", "localhost", "10.0.0.7"]').sites,
    ['example.com', 'work.example', 'xn--bcher-kva.example', 'localhost', '10.0.0.7']);
});

test('a name covers itself and its subdomains, on any scheme and port, and nothing that only looks like it', () => {
  const sites = ['example.com', '10.0.0.7'];
  for (const url of [
    'https://example.com/', 'http://example.com:8080/x', 'https://a.b.example.com/', 'https://EXAMPLE.com', 'https://example.com./',
    'https://a.example.com../', 'https://user@example.com/', 'http://10.0.0.7/', 'http://167772167/', 'https://ex%61mple.com/',
  ]) assert.equal(isBlocked(url, sites), true, url);
  for (const url of ['https://notexample.com/', 'https://example.com.evil.test/', 'https://example.org/?u=example.com', 'https://a.test/example.com']) {
    assert.equal(isBlocked(url, sites), false, url);
  }
});

test('with no list, or an address that is none, everything is blocked', () => {
  for (const sites of [null, undefined, []]) assert.equal(isBlocked('https://a.test/', sites), true);
  for (const url of ['nonsense', '', undefined, 'file:///a', 'edge://settings']) assert.equal(isBlocked(url, ['example.com']), true, String(url));
});
