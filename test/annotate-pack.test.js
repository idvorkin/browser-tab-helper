// R11: the packed comment tool: the blog's file with its comments and default address out, and nothing else changed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { newest, pack, SOURCE_PATH, stripComments } from '../tools/update-annotate.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const packed = readFileSync(join(ROOT, 'src/vendor/annotate.js'), 'utf8');
const [header, ...rest] = packed.split('\n');
const commit = header.match(/\b[0-9a-f]{40}\b/)?.[0];

test('comments go, and what only looks like one stays', () => {
  const cases = [
    ['var a = 1; // x\nvar b;', 'var a = 1;\nvar b;\n'],
    ['/* a\n b */\nvar a = /* c */ 2;', 'var a =  2;\n'],
    ['// all\n\n\nvar u = "https://a//b"; // "c"', 'var u = "https://a//b";\n'],
    ["var s = 'it\\'s // here';", "var s = 'it\\'s // here';\n"],
    ['var r = /https?:\\/\\/[^/"\']+/g; // r', 'var r = /https?:\\/\\/[^/"\']+/g;\n'],
    ['x = a / b / c; // d', 'x = a / b / c;\n'],
    ['x = (a) / 2; y = /[/*]/.test(z); // e', 'x = (a) / 2; y = /[/*]/.test(z);\n'],
    ['return /"/.test(s) // f', 'return /"/.test(s)\n'],
    ['return/* a */b', 'return b\n'],
  ];
  for (const [from, to] of cases) assert.equal(stripComments(from), to, from);
  assert.throws(() => stripComments('var a = `b`;'), /template/);
});

test('the packed copy says where it is from, runs as a script, and holds no comment, host or address', () => {
  assert.ok(commit, 'the header names the commit');
  const body = rest.join('\n');
  assert.equal(stripComments(body), body);
  assert.doesNotThrow(() => new Function(body));
  assert.doesNotMatch(body, /[a-z0-9-]+\.[a-z0-9-]+\.ts\.net/i);
  assert.match(body, /DEFAULT_COCKPIT = "";/);
  assert.match(body, /annotateTransport/);
});

// Where the blog is checked out, the copy must be exactly what packing that commit gives. BLOG names another checkout.
const blog = process.env.BLOG ?? join(dirname(ROOT.replace(/\/$/, '')), 'idvorkin.github.io');
const source = existsSync(blog) ? spawnSync('git', ['-C', blog, 'show', `${commit}:${SOURCE_PATH}`], { encoding: 'utf8', maxBuffer: 1 << 26 }) : { status: 1 };
test('it is a fresh packing of that commit', { skip: source.status === 0 ? false : 'no blog checkout with that commit here' }, () => {
  assert.equal(packed, pack(source.stdout, commit));
});

// Asked for: the copy had been two days behind the blog's newer bar and Talk, and nothing said so.
test('it is what the blog has on main now', async (t) => {
  let blogs;
  try {
    blogs = await newest();
  } catch {
    t.skip('GitHub cannot be reached from here');
    return;
  }
  const code = (text) => text.slice(text.indexOf('\n'));
  assert.ok(code(packed) === code(pack(blogs.source, blogs.commit)), 'the blog has a newer comment tool: npm run update-annotate, then the browser checks');
});
