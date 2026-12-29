#!/usr/bin/env node
// R12. Keeps the folder the browser loads at the newest version of main that passed its tests.
//
//   node tools/update.js check      look once, test main in a scratch copy, move this folder when it passes
//   node tools/update.js again      the same, also when that version failed or was left before
//   node tools/update.js hotfix     move this folder to main at once, and test it after that
//   node tools/update.js back       put the version before the last move back; the one left is not taken again
//   node tools/update.js status     what the last look found
//   node tools/update.js on | off   have this Mac look every five minutes, or stop that
//
// The extension reloads itself when the folder changes, and with it the native host (R9), so nothing here restarts either.
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isEntryPoint, requireMacOS } from './entry.js';
import { stableNodePath } from './host.js';

// By its public address: a checkout's own `origin` may be a fork, or need a sign-in the login job does not have.
const SOURCE = 'https://github.com/idvorkin/browser-tab-helper.git';
const SELF = fileURLToPath(import.meta.url);
const CHECKOUT = dirname(dirname(SELF));
export const JOB = 'com.idvorkin.browser-tab-helper.update';
/** What `npm run test-release` ends with when this Mac cannot run it, which says nothing about main. */
export const CANNOT_TEST = 69;
const EVERY_S = 300;
const ROUND_LIMIT_MS = 30 * 60_000;
const GIT_LIMIT_MS = 120_000;
const ENDING_MS = 10_000;
// From macOS's fcntl.h; Node does not name it. The kernel lets go of the lock however the process ends.
const O_EXLOCK = 0x20;

const defaultDir = () => {
  requireMacOS("The updater's folder");
  return join(homedir(), 'Library', 'Application Support', 'browser-tab-helper', 'update');
};

/** Without the variables a git hook sets, which would point git at another repository. */
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));

function tryGit(folder, ...args) {
  // No hooks: a Mac's shared ones install things after a merge.
  return spawnSync('git', ['-C', folder, '-c', 'core.hooksPath=/dev/null', ...args], {
    encoding: 'utf8', timeout: GIT_LIMIT_MS, env: { ...cleanEnv(), GIT_TERMINAL_PROMPT: '0' },
  });
}
function git(folder, ...args) {
  const { status, stdout, stderr, error } = tryGit(folder, ...args);
  if (status !== 0) throw new Error(`git ${args[0]}: ${error?.message ?? stderr.trim()}`);
  return stdout.trim();
}
const headOf = (folder) => git(folder, 'rev-parse', 'HEAD');

function newest(folder, from) {
  const [commit] = git(folder, 'ls-remote', '--exit-code', from, 'refs/heads/main').split(/\s/);
  if (tryGit(folder, 'cat-file', '-e', `${commit}^{commit}`).status !== 0) git(folder, 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', from, 'refs/heads/main');
  return commit;
}

/** Why the folder must stay as it is, or null. */
function whyStay(folder, commit) {
  if (git(folder, 'status', '--porcelain', '--untracked-files=no')) return 'it has changes of its own';
  if (tryGit(folder, 'merge-base', '--is-ancestor', 'HEAD', commit).status !== 0) return 'it has commits that main does not have';
  return null;
}

/** Runs the version's own release tests in a copy of it: 'passed', 'failed' or 'cannot'. */
async function testRound(folder, commit, logPath, limitMs) {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'bth-update-')));
  let child = null;
  let limit;
  const end = (signal) => {
    try {
      process.kill(-child.pid, signal);
    } catch {
      return false; // The whole group has ended.
    }
    return true;
  };
  const cleanUp = () => {
    if (child) end('SIGKILL');
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
  process.once('exit', cleanUp);
  const log = openSync(logPath, 'w');
  try {
    const copy = join(scratch, 'copy');
    const archive = join(scratch, 'copy.tar');
    mkdirSync(copy);
    git(folder, 'archive', '--format=tar', `--output=${archive}`, commit);
    const unpacked = spawnSync('tar', ['-xf', archive, '-C', copy], { encoding: 'utf8' });
    if (unpacked.status !== 0) throw new Error(`tar: ${unpacked.stderr.trim()}`);
    // A group of its own, so that a round over its limit ends with every browser it started.
    child = spawn('npm', ['run', 'test-release'], { cwd: copy, env: cleanEnv(), stdio: ['ignore', log, log], detached: true });
    const code = await new Promise((done, fail) => {
      child.on('error', fail);
      child.on('exit', done);
      limit = setTimeout(() => {
        end('SIGTERM');
        done(null);
      }, limitMs);
    }).finally(() => clearTimeout(limit));
    // npm can end before what it started, and a browser needs a moment to end by itself.
    end('SIGTERM');
    for (const until = Date.now() + ENDING_MS; end(0) && Date.now() < until;) await sleep(50);
    if (end('SIGKILL')) while (end(0)) await sleep(50);
    return { 0: 'passed', [CANNOT_TEST]: 'cannot' }[code] ?? 'failed';
  } finally {
    closeSync(log);
    process.removeListener('exit', cleanUp);
    cleanUp();
  }
}

const statePath = (dir) => join(dir, 'state.json');
/** An unreadable one throws, so that a version that was held is never taken for want of the note. */
function readState(dir) {
  try {
    return JSON.parse(readFileSync(statePath(dir), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error(`${statePath(dir)} cannot be read: ${error.message}`);
  }
}
function writeState(dir, state) {
  writeFileSync(`${statePath(dir)}.new`, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(`${statePath(dir)}.new`, statePath(dir));
}

/** Runs `work` while no other run does. */
async function alone(dir, work) {
  mkdirSync(dir, { recursive: true });
  let lock;
  try {
    lock = openSync(join(dir, 'lock'), constants.O_RDWR | constants.O_CREAT | constants.O_NONBLOCK | O_EXLOCK, 0o600);
  } catch (error) {
    if (error.code === 'EAGAIN') return 'another run is at it';
    throw error;
  }
  try {
    return await work();
  } finally {
    closeSync(lock);
  }
}

function showNote(text) {
  spawnSync('osascript', ['-e', 'on run argv', '-e', 'display notification (item 1 of argv) with title "IG Web Helper"', '-e', 'end run', text], { timeout: 10_000 });
}

/** One look. `how` is 'check', 'again' or 'hotfix'. Returns what it found, in a line. */
export function update({ folder = CHECKOUT, from = SOURCE, dir = defaultDir(), how = 'check', notify = showNote, limitMs = ROUND_LIMIT_MS } = {}) {
  return alone(dir, async () => {
    const state = readState(dir);
    const roundLog = join(dir, 'last-round.log');
    const save = (changes) => writeState(dir, Object.assign(state, changes));
    // The job looks every few minutes, so each thing is shown once.
    const tell = (text) => {
      if (state.told === text) return;
      save({ told: text });
      notify(text);
    };
    const found = (line) => {
      save({ found: line, lookedAt: new Date().toISOString() });
      return line;
    };

    const commit = newest(folder, from);
    const subject = git(folder, 'log', '-1', '--format=%s', commit);
    const name = `${commit.slice(0, 7)} (${subject})`;
    const move = () => {
      const before = headOf(folder);
      // Whatever branch is checked out moves along, and nothing but a step forward is possible.
      git(folder, 'merge', '--quiet', '--ff-only', commit);
      save({ moved: { from: before, to: commit, at: new Date().toISOString() } });
    };

    const isThere = headOf(folder) === commit;
    if (isThere && state.untested !== commit) return found(`up to date: ${name}`);
    if (how === 'check' && state.held?.commit === commit) return found(`${state.held.why}, so the folder stays: ${name}`);
    const stay = isThere ? null : whyStay(folder, commit);
    if (stay) return found(`the folder stays, since ${stay}. Waiting: ${name}`);
    if (how === 'hotfix' && !isThere) {
      move();
      save({ untested: commit });
      tell(`Updated, not fully tested yet: ${subject}`);
    }

    let result = await testRound(folder, commit, roundLog, limitMs);
    let note = '';
    if (result === 'failed') {
      // A busy Mac can fail a browser check. The first try's output is kept, so that such a check can be repaired.
      renameSync(roundLog, join(dir, 'failed-round.log'));
      result = await testRound(folder, commit, roundLog, limitMs);
      if (result === 'passed') note = `, on the second try: see ${join(dir, 'failed-round.log')}`;
    }
    const isOut = state.untested === commit;
    if (result === 'cannot') {
      tell('This Mac cannot test new versions, so the helper stays as it is. See tools/update.js status.');
      return found(`could not test ${name}: see ${roundLog}`);
    }
    if (result === 'failed') {
      save({ held: { commit, why: 'its tests failed' }, untested: undefined });
      tell(isOut
        ? `The hotfix failed its tests: ${subject}. To go back: node ${JSON.stringify(join(folder, 'tools/update.js'))} back`
        : `A new version failed its tests, so the helper stays as it is: ${subject}`);
      return found(`its tests failed, ${isOut ? 'and it is already in the folder' : 'so the folder stays'}: ${name}, see ${roundLog}`);
    }
    if (isOut) {
      save({ untested: undefined });
      return found(`passed its tests after the hotfix${note}: ${name}`);
    }
    // Somebody may have worked in the folder during the round.
    const stayNow = whyStay(folder, commit);
    if (stayNow) return found(`the folder stays, since ${stayNow}. Tested and waiting: ${name}`);
    move();
    tell(`Updated: ${subject}`);
    return found(`moved to ${name}${note}`);
  });
}

/** Puts back the version from before the last move. */
export function goBack({ folder = CHECKOUT, dir = defaultDir() } = {}) {
  return alone(dir, async () => {
    const state = readState(dir);
    const { from, to } = state.moved ?? {};
    if (!to || headOf(folder) !== to) throw new Error('the last move here was not by this tool, so there is nothing to go back to');
    if (git(folder, 'status', '--porcelain', '--untracked-files=no')) throw new Error('the folder has changes of its own');
    // First, or a look right after this would take the version that was just left.
    writeState(dir, { ...state, held: { commit: to, why: 'it was left by hand' }, moved: undefined, untested: undefined });
    git(folder, 'reset', '--quiet', '--keep', from);
    return `back at ${from.slice(0, 7)} (${git(folder, 'log', '-1', '--format=%s')})`;
  });
}

const escapeXml = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/** The login job. It starts with almost no environment, so it gets the folders of node, npm and git by name. */
export function jobFile({ folder = CHECKOUT, nodePath = stableNodePath(process.execPath), logPath, chromium = process.env.CHROMIUM }) {
  const string = (text) => `<string>${escapeXml(text)}</string>`;
  const env = { PATH: `${dirname(nodePath)}:/usr/bin:/bin:/usr/sbin:/sbin`, ...(chromium && { CHROMIUM: chromium }) };
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key>${string(JOB)}
  <key>ProgramArguments</key><array>${[nodePath, join(folder, 'tools/update.js'), 'check'].map(string).join('')}</array>
  <key>EnvironmentVariables</key><dict>${Object.entries(env).map(([name, value]) => `<key>${name}</key>${string(value)}`).join('')}</dict>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>${EVERY_S}</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key>${string(logPath)}
  <key>StandardErrorPath</key>${string(logPath)}
</dict></plist>
`;
}

const jobPath = () => join(homedir(), 'Library', 'LaunchAgents', `${JOB}.plist`);
function launchctl(...args) {
  return spawnSync('launchctl', args, { encoding: 'utf8' });
}
function switchOff() {
  launchctl('bootout', `gui/${process.getuid()}/${JOB}`);
  rmSync(jobPath(), { force: true });
  return 'off: this folder no longer moves by itself';
}
function switchOn() {
  requireMacOS('The login job');
  headOf(CHECKOUT); // A copy without git cannot be moved.
  const logPath = join(homedir(), 'Library', 'Logs', 'browser-tab-helper', 'update.log');
  mkdirSync(dirname(logPath), { recursive: true });
  mkdirSync(dirname(jobPath()), { recursive: true });
  switchOff();
  writeFileSync(jobPath(), jobFile({ logPath }));
  const { status, stderr } = launchctl('bootstrap', `gui/${process.getuid()}`, jobPath());
  if (status !== 0) throw new Error(`launchctl: ${stderr.trim()}`);
  return `on: this Mac looks every ${EVERY_S / 60} minutes and writes to ${logPath}`;
}

function status() {
  const { found, lookedAt } = readState(defaultDir());
  return found ? `${new Date(lookedAt).toLocaleString()}: ${found}` : 'it has not looked yet';
}

const COMMANDS = {
  check: () => update(), again: () => update({ how: 'again' }), hotfix: () => update({ how: 'hotfix' }),
  back: () => goBack(), status, on: switchOn, off: switchOff,
};

if (isEntryPoint(import.meta.url)) {
  for (const [signal, code] of [['SIGHUP', 129], ['SIGINT', 130], ['SIGTERM', 143]]) process.on(signal, () => process.exit(code));
  const [command] = process.argv.slice(2);
  if (!Object.hasOwn(COMMANDS, command ?? '')) {
    console.error(`usage: update ${Object.keys(COMMANDS).join(' | ')}`);
    process.exit(2);
  }
  try {
    const before = command === 'check' ? readState(defaultDir()).found : undefined;
    const line = await COMMANDS[command]();
    // The job's log gets a line for each change, not for each look.
    if (line !== before) console.log(command === 'check' ? `${new Date().toLocaleString()}: ${line}` : line);
  } catch (error) {
    console.error(`${new Date().toLocaleString()}: ${error.message}`);
    process.exit(1);
  }
}
