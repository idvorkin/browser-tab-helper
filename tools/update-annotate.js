#!/usr/bin/env node
// R11. Packs the blog's comment tool with the extension: npm run update-annotate
//
// Takes the file from the blog's main branch on GitHub, or with `<blog checkout> [commit]` from there, takes out its comments and its default server address, and writes src/vendor/annotate.js
// with the commit in its first line.
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntryPoint } from './entry.js';

export const SOURCE_PATH = 'assets/js/annotate.js';
export const BLOG = 'idvorkin/idvorkin.github.io';
const PACKED = fileURLToPath(new URL('../src/vendor/annotate.js', import.meta.url));
const DEFAULT_ADDRESS = /^( *var DEFAULT_COCKPIT =\s*)"[^"]*";$/gm;

// A slash after one of these begins a regular expression, after anything else it divides.
const BEFORE_REGEX = /(^|[(,=:[!&|?{};+\-*%~^<>]|\b(return|typeof|case|in|of|delete|void|throw|new|else|do|instanceof))$/;

/**
 * The code without its comments, blank lines and trailing spaces. Strings and regular expressions are left as they are.
 * ponytail: knows the plain ES5 that file is written in. A template string is refused rather than guessed at.
 */
export function stripComments(code) {
  let out = '';
  for (let i = 0; i < code.length;) {
    const two = code.slice(i, i + 2);
    const c = code[i];
    if (two === '//') {
      while (i < code.length && code[i] !== '\n') i += 1;
    } else if (two === '/*') {
      const end = code.indexOf('*/', i + 2);
      if (end < 0) throw new Error('a comment does not end');
      if (/[\w$]$/.test(out) && /[\w$]/.test(code[end + 2] ?? '')) out += ' ';
      i = end + 2;
    } else if (c === '`') {
      throw new Error('a template string: this packer does not know them');
    } else if (c === '"' || c === "'" || (c === '/' && BEFORE_REGEX.test(out.slice(-200).trimEnd()))) {
      const from = i;
      let inClass = false;
      for (i += 1; inClass || code[i] !== c; i += 1) {
        if (i >= code.length || code[i] === '\n') throw new Error('a string or regular expression does not end');
        if (code[i] === '\\') i += 1;
        else if (c === '/' && code[i] === '[') inClass = true;
        else if (c === '/' && code[i] === ']') inClass = false;
      }
      i += 1;
      out += code.slice(from, i);
    } else {
      out += c;
      i += 1;
    }
  }
  return `${out.split('\n').map((line) => line.trimEnd()).filter(Boolean).join('\n')}\n`;
}

export function pack(source, commit) {
  const code = stripComments(source);
  if (code.match(DEFAULT_ADDRESS)?.length !== 1) throw new Error('the default server address is not where it was: look before packing');
  return `// Packed by tools/update-annotate.js from the blog's ${SOURCE_PATH} at ${commit}. Do not edit.\n${code.replace(DEFAULT_ADDRESS, '$1"";')}`;
}

function git(...args) {
  const { status, stdout, stderr } = spawnSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 26, timeout: 15_000 });
  if (status !== 0) throw new Error(stderr?.trim() || 'git failed');
  return stdout;
}

/** { commit, source } of the blog's main branch on GitHub. By the commit, since the address of a branch is cached. */
export async function newest() {
  const commit = git('ls-remote', `https://github.com/${BLOG}.git`, 'refs/heads/main').split('\t')[0];
  const answer = await fetch(`https://raw.githubusercontent.com/${BLOG}/${commit}/${SOURCE_PATH}`, { signal: AbortSignal.timeout(15_000) });
  if (!answer.ok) throw new Error(`GitHub answered ${answer.status} for the blog's ${SOURCE_PATH}`);
  return { commit, source: await answer.text() };
}

async function main([checkout, at = 'HEAD']) {
  let from;
  if (checkout) {
    const commit = git('-C', checkout, 'rev-parse', '--verify', `${at}^{commit}`).trim();
    from = { commit, source: git('-C', checkout, 'show', `${commit}:${SOURCE_PATH}`) };
  } else from = await newest();
  const { commit, source } = from;
  mkdirSync(dirname(PACKED), { recursive: true });
  writeFileSync(PACKED, pack(source, commit));
  console.log(`Packed ${commit}`);
}

if (isEntryPoint(import.meta.url)) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
