// R12: the updater for real: git repositories in a temp folder, and each version's own test-release run by npm.
// Source: "anytime there's a new build that's ready, deploy it", with the plan's rules: a version is ready once its tests
// passed, a failing main leaves the folder alone, a hotfix goes first and is tested after, and one command goes back.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { jobFile } from '../tools/update.js';

// Each run in a process of its own, as in use. In one process, a program that a test beside it is just starting would hold
// a copy of the lock for a moment.
const RUN = `import { appendFileSync } from 'node:fs';
  const [name, notes, options] = process.argv.slice(1);
  const notify = (text) => appendFileSync(notes, text + '\\n');
  const updater = await import(${JSON.stringify(new URL('../tools/update.js', import.meta.url).href)});
  console.log(await updater[name]({ ...JSON.parse(options), notify }));`;
const run = async (...args) => (await promisify(execFile)(process.execPath, ['--input-type=module', '-e', RUN, ...args], { encoding: 'utf8' })).stdout.trim();
const linesOf = (path) => (existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n') : []);

const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
const git = (folder, ...args) => execFileSync('git', ['-C', folder, '-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', env }).trim();

/** A main with one version, and a folder at it. A version is a script that is its whole test-release. */
function setUp(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bth-up-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [main, folder, dir, rounds] = ['main', 'the folder', 'state', 'rounds'].map((name) => join(root, name));
  mkdirSync(main);
  git(main, 'init', '--quiet', '--initial-branch=main');
  writeFileSync(join(main, 'package.json'), JSON.stringify({ name: 'fixture', type: 'module', scripts: { 'test-release': 'node round.js' } }));
  const merge = (name, round = 'process.exit(0)') => {
    writeFileSync(join(main, 'version'), name);
    writeFileSync(join(main, 'round.js'), `import { appendFileSync, readFileSync } from 'node:fs';
      appendFileSync(${JSON.stringify(rounds)}, readFileSync('version', 'utf8') + '\\n');
      const tries = readFileSync(${JSON.stringify(rounds)}, 'utf8').trim().split('\\n').filter((name) => name === ${JSON.stringify(name)}).length;
      ${round}`);
    git(main, 'add', '.');
    git(main, 'commit', '--quiet', '-m', name);
  };
  merge('one');
  git(root, 'clone', '--quiet', main, folder);
  const notes = join(root, 'notes');
  const options = { folder, from: main, dir };
  return {
    root, folder, dir, merge,
    notes: () => linesOf(notes),
    look: (more) => run('update', notes, JSON.stringify({ ...options, ...more })),
    back: () => run('goBack', notes, JSON.stringify(options)),
    inFolder: () => readFileSync(join(folder, 'version'), 'utf8'),
    tested: () => linesOf(rounds),
  };
}

// Side by side: most of the time goes to starting npm.
describe('the updater', { concurrency: 4 }, () => {
  test('a version that passes its tests is moved to, once, and said once', async (t) => {
    const { look, merge, inFolder, tested, notes, folder } = setUp(t);
    assert.match(await look(), /^up to date/);
    merge('two');
    assert.match(await look(), /^moved to \w{7} \(two\)$/);
    assert.deepEqual([inFolder(), git(folder, 'status', '--porcelain'), git(folder, 'branch', '--show-current')], ['two', '', 'main']);
    assert.match(await look(), /^up to date/);
    assert.deepEqual([tested(), notes()], [['two'], ['Updated: two']]);
  });

  test('a failing main leaves the folder alone, is said once and not tested again; the next good one is taken', async (t) => {
    const { look, merge, inFolder, tested, notes } = setUp(t);
    merge('bad', 'process.exit(1)');
    for (let n = 0; n < 2; n += 1) assert.match(await look(), /its tests failed, so the folder stays/);
    assert.equal(inFolder(), 'one');
    assert.deepEqual(tested(), ['bad', 'bad'], 'one look, with a second try');
    assert.equal(notes().length, 1);
    await look({ how: 'again' });
    assert.equal(tested().length, 4, 'asked to, it tests that one again');
    merge('good');
    await look();
    assert.equal(inFolder(), 'good');
  });

  test('one that passes on the second try is taken, and the first try is kept to look at', async (t) => {
    const { look, merge, inFolder, dir } = setUp(t);
    merge('shaky', "if (tries === 1) { console.log('the check that failed'); process.exit(1); }");
    assert.match(await look(), /^moved to .* on the second try/);
    assert.equal(inFolder(), 'shaky');
    assert.match(readFileSync(join(dir, 'failed-round.log'), 'utf8'), /the check that failed/);
  });

  test('where the tests cannot run, the folder stays, and the next look tries again', async (t) => {
    const { look, merge, inFolder, notes } = setUp(t);
    merge('two', 'if (tries <= 2) process.exit(69);');
    for (let n = 0; n < 2; n += 1) assert.match(await look(), /^could not test/);
    assert.deepEqual([inFolder(), notes().length], ['one', 1]);
    assert.match(await look(), /^moved/);
    assert.equal(inFolder(), 'two');
  });

  test('without an answer from main, or with its own notes unreadable, it changes nothing', async (t) => {
    const { look, merge, inFolder, dir, root } = setUp(t);
    merge('two');
    await assert.rejects(look({ from: join(root, 'nowhere') }), /ls-remote/);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'state.json'), '{"held":');
    await assert.rejects(look(), /cannot be read/);
    assert.equal(inFolder(), 'one');
  });

  test('a folder somebody works in is left as it is, and nothing is tested', async (t) => {
    const { look, merge, inFolder, tested, folder } = setUp(t);
    merge('two');
    writeFileSync(join(folder, 'version'), 'mine');
    assert.match(await look(), /changes of its own/);
    git(folder, 'commit', '--quiet', '-am', 'mine');
    assert.match(await look(), /commits that main does not have/);
    assert.deepEqual([inFolder(), tested()], ['mine', []]);
  });

  test('a change made in the folder during the tests is kept too', async (t) => {
    const { look, merge, inFolder, folder } = setUp(t);
    merge('two', `(await import('node:fs')).writeFileSync(${JSON.stringify(join(folder, 'version'))}, 'mine')`);
    assert.match(await look(), /changes of its own/);
    assert.equal(inFolder(), 'mine');
  });

  test('back restores the version before, the one left is not taken again, and a newer one is', async (t) => {
    const { look, back, merge, inFolder } = setUp(t);
    await assert.rejects(back(), /nothing to go back to/);
    merge('two');
    await look();
    assert.match(await back(), /\(one\)$/);
    assert.match(await look(), /left by hand/);
    assert.equal(inFolder(), 'one');
    merge('three');
    await look();
    assert.equal(inFolder(), 'three');
  });

  test('a hotfix is in the folder before its tests run, says so, and one that fails says how to go back', async (t) => {
    const { look, back, merge, inFolder, notes, folder } = setUp(t);
    const sawFolder = `console.log(readFileSync(${JSON.stringify(join(folder, 'version'))}, 'utf8') === readFileSync('version', 'utf8') ? 'already there' : 'not there');`;
    merge('fix', sawFolder);
    assert.match(await look({ how: 'hotfix' }), /^passed its tests after the hotfix/);
    assert.match(notes().at(-1), /not fully tested yet: fix/);
    merge('worse', `${sawFolder} process.exit(1);`);
    assert.match(await look({ how: 'hotfix' }), /already in the folder/);
    assert.match(notes().at(-1), /hotfix failed its tests: worse\. To go back: node ".*the folder\/tools\/update\.js" back/);
    await back();
    assert.equal(inFolder(), 'fix');
  });

  test('tests that never end are stopped with all they started, and count as failed', async (t) => {
    const { look, merge, inFolder, root } = setUp(t);
    merge('stuck', `const { spawn } = await import('node:child_process');
      appendFileSync(${JSON.stringify(join(root, 'pids'))}, spawn('sleep', ['600']).pid + '\\n'); setInterval(() => {}, 1000);`);
    assert.match(await look({ limitMs: 6000 }), /its tests failed/);
    assert.equal(inFolder(), 'one');
    const pids = readFileSync(join(root, 'pids'), 'utf8').trim().split('\n');
    assert.equal(pids.length, 2);
    for (const pid of pids) assert.equal(spawnSync('ps', ['-p', pid]).status, 1, `${pid} is gone`);
  });

  test('two looks at once: the second leaves it to the first', async (t) => {
    const { look, merge, tested, root } = setUp(t);
    const go = join(root, 'go');
    merge('two', `const { existsSync } = await import('node:fs');
      while (!existsSync(${JSON.stringify(go)})) await new Promise((done) => setTimeout(done, 20));`);
    const first = look();
    while (!tested().length) await new Promise((done) => setTimeout(done, 20));
    assert.equal(await look(), 'another run is at it');
    writeFileSync(go, '');
    assert.match(await first, /^moved/);
    assert.deepEqual(tested(), ['two']);
  });

  test('the login job is a file macOS reads, and finds node, npm and git with nothing but its own settings', () => {
    const text = jobFile({ folder: '/Users/x/A & B', logPath: '/tmp/a.log', chromium: '/Apps/C <1>' });
    const job = JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', '-'], { input: text, encoding: 'utf8' }));
    assert.deepEqual(job.ProgramArguments.slice(1), ['/Users/x/A & B/tools/update.js', 'check']);
    assert.equal(job.EnvironmentVariables.CHROMIUM, '/Apps/C <1>');
    assert.equal(spawnSync(job.ProgramArguments[0], ['--version']).status, 0);
    for (const tool of ['node', 'npm', 'git', 'tar', 'osascript']) {
      assert.equal(spawnSync('/usr/bin/which', [tool], { env: job.EnvironmentVariables }).status, 0, tool);
    }
  });
});
