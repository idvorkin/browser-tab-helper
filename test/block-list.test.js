// R11: the block list. It is optional, and a broken one turns the tool off everywhere.
import test from 'node:test';
import assert from 'node:assert/strict';
import { isBlocked, parseBlockList } from '../src/lib/block-list.js';

// Source: the request that comments need no block list, since only a press starts them.
test('with no file, an empty file or an empty list, no web page is blocked', () => {
  for (const text of [null, '', '\n', '[]']) {
    const { sites } = parseBlockList(text);
    assert.equal(isBlocked('https://a.test/', sites), false, JSON.stringify(text));
    assert.equal(isBlocked('file:///a', sites), true, JSON.stringify(text));
  }
});

test('a broken list is "not set up"', () => {
  for (const text of ['example.com', '["example.com"', '{"example.com":true}', '"example.com"', 'null']) {
    const { sites, problem } = parseBlockList(text);
    assert.equal(sites, null, text);
    assert.match(problem, /not a JSON list/);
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

test('an IPv6 address is a name in its brackets, however it is written', () => {
  const { sites } = parseBlockList('["[::1]", "[2001:DB8:0:0::7]"]');
  assert.deepEqual(sites, ['[::1]', '[2001:db8::7]']);
  for (const url of ['http://[::1]:8080/', 'http://[0:0:0:0:0:0:0:1]/', 'https://[2001:db8::7]/']) assert.equal(isBlocked(url, sites), true, url);
  assert.equal(isBlocked('http://[::2]/', sites), false);
  for (const entry of ['::1', '[::1', '[::1]:80', '[]', '[zz]', '[a.test]']) assert.equal(parseBlockList(JSON.stringify([entry])).sites, null, entry);
});

test('an IPv4 address and its form inside IPv6 are one site', () => {
  for (const entry of ['10.0.0.7', '[::ffff:10.0.0.7]']) {
    const { sites } = parseBlockList(JSON.stringify([entry]));
    for (const url of ['http://10.0.0.7/', 'http://[::ffff:10.0.0.7]/', 'http://[::ffff:a00:7]/', 'http://[0:0:0:0:0:FFFF:0A00:0007]/']) assert.equal(isBlocked(url, sites), true, `${entry} ${url}`);
    assert.equal(isBlocked('http://[::ffff:10.0.0.8]/', sites), false);
  }
});

test('without an answer about the list, or for an address that is none, everything is blocked', () => {
  for (const sites of [null, undefined]) assert.equal(isBlocked('https://a.test/', sites), true);
  for (const url of ['nonsense', '', undefined, 'file:///a', 'edge://settings']) assert.equal(isBlocked(url, ['example.com']), true, String(url));
});
