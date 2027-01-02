#!/usr/bin/env node
// The extension in a real browser, run by hand with `npm run test:e2e`; `npm test` stays browser-free.
//
// Uses Playwright's cached Chromium or the binary in $CHROMIUM, never an installed Chrome: always --headless=new, a
// temp profile, a mock keychain, and temp paths for the socket, host manifest and log. Pages come from a local server.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createBridge } from '../../tools/bridge.js';
import { isEntryPoint } from '../../tools/entry.js';
import { extensionIdForPath, installHost } from '../../tools/host.js';
import { CANNOT_TEST } from '../../tools/update.js';
import { CARDS_ANSWER } from '../cards-answer.js';

const CHECKOUT = realpathSync(fileURLToPath(new URL('../../', import.meta.url))).replace(/\/$/, '');
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function findChromium() {
  if (process.env.CHROMIUM) return process.env.CHROMIUM;
  const cache = join(homedir(), 'Library', 'Caches', 'ms-playwright');
  const builds = existsSync(cache) ? readdirSync(cache).filter((name) => /^chromium-\d+$/.test(name)).sort().reverse() : [];
  for (const build of builds) {
    for (const arch of ['chrome-mac-arm64', 'chrome-mac', 'chrome-mac-x64']) {
      for (const app of ['Google Chrome for Testing', 'Chromium']) {
        const contents = join(cache, build, arch, `${app}.app`, 'Contents');
        const binary = join(contents, 'MacOS', app);
        // A half-finished Playwright download leaves the binary without its framework.
        const framework = join(contents, 'Frameworks', `${app} Framework.framework`, 'Versions', 'Current', `${app} Framework`);
        if (existsSync(binary) && existsSync(framework)) return binary;
      }
    }
  }
  throw Object.assign(new Error('No Chromium. Set $CHROMIUM to a Chromium binary, or run: npx playwright install chromium'), { exitCode: CANNOT_TEST });
}

// ---- Harness ----

const results = [];
async function check(name, fn) {
  try {
    let timer;
    const limit = new Promise((_, fail) => { timer = setTimeout(() => fail(new Error('check timed out after 90 s')), 90_000); });
    await Promise.race([fn(), limit]).finally(() => clearTimeout(timer));
    results.push({ name, ok: true });
    console.log(`ok    ${name}`);
  } catch (error) {
    results.push({ name, ok: false, error });
    console.log(`FAIL  ${name}\n      ${error.message}`);
  }
}
function equal(actual, expected, what = '') {
  const [a, e] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (a !== e) throw new Error(`${what} expected ${e}, got ${a}`);
}
function ok(value, what) {
  if (!value) throw new Error(what);
}
async function until(what, fn, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  let last;
  for (;;) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) {
      last = error;
      if (Date.now() > end) throw new Error(`${what}: ${error.message}`);
    }
    if (Date.now() > end) throw new Error(`${what}: gave up, last ${JSON.stringify(last)}`);
    await sleep(60);
  }
}

// ---- CDP over Node's built-in WebSocket ----

// A browser outlives the run that started it, so whatever ends the run ends them too: an error, Ctrl-C, or a time limit.
const running = new Set();
process.on('exit', () => { for (const child of running) child.kill('SIGKILL'); });
for (const [signal, code] of [['SIGHUP', 129], ['SIGINT', 130], ['SIGALRM', 142], ['SIGTERM', 143]]) process.on(signal, () => process.exit(code));

export class Browser {
  static async launch({ extensionDir, userDataDir, env }) {
    // --disable-renderer-backgrounding: macOS runs a background tab's renderer at its lowest priority, and on a busy
    // computer such a tab took over 15 s to answer.
    const child = spawn(findChromium(), [
      '--headless=new', '--use-fake-device-for-media-stream', '--host-resolver-rules=MAP theoldreader.com 127.0.0.1, MAP x.com 127.0.0.1', '--remote-debugging-port=0', `--user-data-dir=${userDataDir}`,
      `--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`,
      '--use-mock-keychain', '--password-store=basic', '--no-first-run', '--no-default-browser-check',
      '--disable-sync', '--disable-background-networking', '--disable-component-update', '--disable-renderer-backgrounding', '--window-size=1200,800',
      'about:blank',
    ], { env: { ...process.env, ...env }, stdio: ['ignore', 'ignore', 'pipe'] });
    running.add(child);
    child.once('exit', () => running.delete(child));
    const wsUrl = await new Promise((done, fail) => {
      let text = '';
      child.stderr.on('data', (chunk) => {
        text += chunk;
        const match = text.match(/DevTools listening on (ws:\S+)/);
        if (match) done(match[1]);
      });
      child.on('exit', (code) => fail(new Error(`browser exited: ${code}\n${text}`)));
    });
    const browser = new Browser(child, new WebSocket(wsUrl));
    await new Promise((done, fail) => {
      browser.ws.addEventListener('open', done, { once: true });
      browser.ws.addEventListener('error', fail, { once: true });
    });
    await browser.send('Target.setDiscoverTargets', { discover: true });
    return browser;
  }

  constructor(child, ws) {
    Object.assign(this, { child, ws, nextId: 1, pending: new Map(), targets: new Map(), errors: [], sessions: new Map() });
    ws.addEventListener('message', ({ data }) => {
      const message = JSON.parse(data);
      if (message.id) {
        const waiter = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (!waiter) return; // It was given up on, and answered after that.
        if (message.error) waiter.fail(new Error(`${waiter.method}: ${message.error.message}`));
        else waiter.done(message.result);
      } else if (message.method === 'Target.targetCreated' || message.method === 'Target.targetInfoChanged') {
        this.targets.set(message.params.targetInfo.targetId, message.params.targetInfo);
      } else if (message.method === 'Target.targetDestroyed') {
        this.targets.delete(message.params.targetId);
      } else if (message.method === 'Runtime.exceptionThrown') {
        this.errors.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
      }
    });
  }

  send(method, params = {}, sessionId, limitMs = 15_000) {
    const id = this.nextId++;
    return new Promise((done, fail) => {
      // A target that goes away mid-call never answers, so every call has a limit.
      const timer = setTimeout(() => {
        this.pending.delete(id);
        fail(new Error(`${method}: no answer in ${limitMs / 1000} s`));
      }, limitMs);
      this.pending.set(id, {
        done: (value) => { clearTimeout(timer); done(value); },
        fail: (error) => { clearTimeout(timer); fail(error); },
        method,
      });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  async attach(targetId, limitMs) {
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true }, undefined, limitMs);
    await this.send('Runtime.enable', {}, sessionId, limitMs);
    return sessionId;
  }

  async evalIn(sessionId, expression) {
    const { result, exceptionDetails } = await this.send('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, userGesture: true,
    }, sessionId);
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  }

  async worker(id) {
    // Chromium can stop and restart a worker around install, and a stopped instance never answers, so each attempt
    // gets a short limit and the next one looks up the target again.
    return until('the service worker', async () => {
      // The newest: one from before a reload can stay listed.
      const target = [...this.targets.values()].findLast((info) => info.type === 'service_worker' && (!id || info.url.includes(id)));
      if (!target) return null;
      return { id: new URL(target.url).hostname, session: await this.attach(target.targetId, 3000) };
    }, 30_000);
  }

  /** A session on the page in tab `url`, by URL prefix. */
  async page(url) {
    const target = await until(`a page at ${url}`, () => [...this.targets.values()].find((info) => info.type === 'page' && info.url.startsWith(url)));
    return this.attach(target.targetId);
  }

  async close() {
    this.ws.close();
    this.child.kill('SIGKILL');
    await new Promise((done) => this.child.once('exit', done));
  }
}

// ---- Local pages ----

/** What reached the stand-in for the service a page sends its comments to. */
const sentComments = [];
/** The answers to /arriving, which the check ends itself. */
const arriving = [];

function startPages() {
  let hungPages = 0;
  const server = http.createServer((req, res) => {
    const { pathname, search } = new URL(req.url, 'http://x');
    if (pathname === '/service') {
      let posted = '';
      req.on('data', (chunk) => { posted += chunk; });
      req.on('end', () => {
        sentComments.push(JSON.parse(posted));
        if (search === '?silent') return;
        res.writeHead(search === '?broken' ? 503 : 200);
        res.end();
      });
      return;
    }
    const headers = { 'content-type': 'text/html' };
    let body = `<!doctype html><title>Page ${pathname}</title><p id=text>Some selectable text on ${pathname}</p>`;
    if (pathname.startsWith('/csp')) headers['content-security-policy'] = "default-src 'none'; style-src 'none'; script-src 'none'";
    if (pathname.startsWith('/login')) {
      body = `<!doctype html><title>Login</title><input id=pw type=password value=hunter2><input id=name value="plain words"><p id=text>public text</p>
        <input id=auto autocomplete="current-password" value="autopw"><input id=css style="-webkit-text-security: disc" value="csspw">`;
    }
    // One password field each, where a glance at the page would not find it. ?elsewhere is this server under its other name.
    const other = `http://localhost:${req.socket.localPort}`;
    const FIELDS = {
      plain: '<input type=password>', hidden: '<div style="display:none"><form><input type=password></form></div>',
      root: '<div><template shadowrootmode=open><p>Sign in</p><input type=password></template></div>',
      frame: '<iframe src="/pw-plain"></iframe>', elsewhere: `<iframe src="${other}/pw-plain"></iframe>`,
      nested: `<iframe src="${other}/pw-frame"></iframe>`, written: '<iframe srcdoc="<input type=password>"></iframe>',
      sandbox: '<iframe sandbox src="/pw-plain"></iframe>',
      // As a sign-in page that asks for the name first keeps it: in place, behind the box for the name.
      behind: '<div style="position:relative;height:50px"><input type=password style="position:absolute;width:300px;height:40px"><input style="position:absolute;width:300px;height:40px"></div>',
      stuck: `<iframe src="${other}/hang"></iframe>`,
      none: `<input type=search autocomplete=off><iframe src="${other}/front"></iframe>`,
    };
    if (pathname.startsWith('/pw-')) body = `<!doctype html><title>Page</title><p id=text>Some selectable text</p>${FIELDS[pathname.slice(4)]}`;
    if (pathname === '/garden') {
      body = `<!doctype html><title>Growing tomatoes</title>
        <body style="font: 18px/1.6 Georgia, serif; max-width: 640px; margin: 60px auto"><h1>Growing tomatoes</h1>
        <p id=text>Plant them after the last frost, when the soil is warm. Water deeply twice a week, and <a id=link href="#more">mulch the bed</a> to keep it moist.</p>
        <p id=other>Pick them when they come away with a gentle twist.</p>
        <p id=editor contenteditable>Notes of your own go here.</p>`;
    }
    if (pathname.startsWith('/place')) {
      body = `<!doctype html><title>Place</title><style>body{margin:0}section{height:300px}</style>
        <h1>Guide</h1><section><h2>Setup</h2><p>first words</p></section>
        <section><h2>Calls</h2><h3>Speak</h3><button id=go aria-label="Start the call" style="position:absolute;left:20px;top:420px">Go</button>
        <input id=pw type=password value=hunter2><input id=typed value="typed words" placeholder="Your name"></section>
        <div style="height:4000px"></div><h2>Far below</h2><p>unseen words</p>`;
    }
    // A feed in The Old Reader, with made-up articles. The elements, the pane that scrolls inside the page, the keys j
    // and k and the list of titles are as the reader's own public script has them.
    if (pathname.startsWith('/feeds/')) {
      const article = (id, title, link, words, feed = '') => `<div class="well post unread" id="post${id}" data-identifier="${id}">
        ${search === '?list' ? `<div data-list-toggle=".list-post" data-list-target="#list${id}">${title}</div><div class="list-post" id="list${id}" style="display:none">` : '<div>'}
        <h3 dir="ltr"><a href="${link}" target="_blank">${title}</a> <a class="spritz" href="#">Spritz</a></h3>
        ${feed && `<a class="label label-feed" href="/feeds/77">${feed}</a>`}<div class="content"><div class="content-body"><p>${words}</p></div></div></div></div>`;
      body = `<!doctype html><meta charset=utf-8><title>The Old Reader</title>
        <style>body{margin:0;font:16px sans-serif}h1{margin:0;height:100px}.slide{position:absolute;top:100px;bottom:0;left:0;right:0;overflow-y:scroll}
        .post{border-bottom:1px solid #ccc}.content{height:300px}.posts-filler{height:600px}[data-list-toggle]{height:130px}</style>
        <h1>The Bread Letter</h1><div class="slide">
        <div class="post sponsored" data-identifier="ad1"><h3><a href="https://ads.example/">Buy flour</a></h3></div>
        ${article('5f01', 'How dough rises', 'https://bread.example/rise', 'A cool rise gives flavour.')}
        ${article('5f02', 'Why  bread &amp; butter work', 'https://bread.example/butter?session=tok3n#tok3n', 'A cool rise gives flavour.')}
        ${article('5f03', 'Salt', 'https://kitchen.example/salt', 'Weigh the salt.', 'Kitchen notes')}<div class="posts-filler"></div></div>
        <script>
          const slide = document.querySelector('.slide');
          const posts = [...document.querySelectorAll('.post')];
          const offset = (post) => post.getBoundingClientRect().top - slide.getBoundingClientRect().top;
          const go = (post) => {
            const list = post.querySelector('.list-post');
            if (list) for (const other of document.querySelectorAll('.list-post')) other.style.display = other === list ? '' : 'none';
            slide.scrollTop = Math.ceil(slide.scrollTop + offset(post));
          };
          document.addEventListener('keydown', ({ key }) => {
            const next = key === 'j' ? posts.find((post) => Math.floor(offset(post)) > 2) : key === 'k' ? posts.findLast((post) => Math.ceil(offset(post)) < 0) : null;
            if (next) go(next);
          });
          for (const toggle of document.querySelectorAll('[data-list-toggle]')) toggle.onclick = () => go(toggle.parentElement);
        </script>`;
    }
    // X, with made-up posts. The elements are as X serves them: a quoted post inside the one that quotes it, under a link of
    // its own that has no words, and a post's own link last on its own page. An ad has no such link.
    if (req.headers.host.startsWith('x.com')) {
      const by = (who, name) => `<a href="/${who}"><div dir="auto">${name}</div></a> <a tabindex="-1" href="/${who}"><span dir="ltr">@${who}</span></a>`;
      const post = ({ who, name, id, words, quoted = '', height = 300 }) => {
        const isOpen = pathname.includes(`/status/${id}`);
        const time = `<a href="/${who}/status/${id}">${isOpen ? '8:29 AM · Dec 28, 2026' : '6h'}</a>`;
        return `<li><div><article role="none" tabindex="0" id="p${id}" style="display:block;height:${height}px">${by(who, name)} ${isOpen ? '' : time}
          <div dir="auto" lang="en"><span>${words}</span></div>${quoted}<a href="/${who}/status/${id}/photo/1"><span>View media</span></a>${isOpen ? time : ''}</article></div></li>`;
      };
      const quoted = `<div style="position:relative"><a href="/bo/status/303" aria-hidden="true" tabindex="-1" style="position:absolute;inset:0"></a>
        <article role="none"><div role="link">Bo @bo <div dir="auto" lang="en"><span>Bread is only flour.</span></div></div></article></div>`;
      const ad = '<li><div><article role="none" id="ad" style="display:block;height:300px"><a href="/flour">Flour Inc</a> Ad <div lang="en"><span>Buy flour</span></div></article></div></li>';
      const second = post({ who: 'ada', name: 'Ada', id: 102, words: 'It is  more than that.', quoted });
      const rest = pathname.includes('/status/')
        ? second + post({ who: 'cy', name: 'Cy', id: 401, words: 'Water too.', height: 120 })
        : `<div style="height:400px"><h2>Ada</h2><div id="bio">I bake in the mornings.</div></div>
          ${post({ who: 'ada', name: 'Ada', id: 101, words: 'The oven is hot.' })}${second}${ad}${post({ who: 'ada', name: 'Ada', id: 103, words: 'Out of salt.', height: 120 })}${post({ who: 'ada', name: 'Ada', id: 104, words: 'Good night.' })}`;
      body = `<!doctype html><meta charset=utf-8><title>Ada (@ada) / X</title><style>body{margin:0;font:16px sans-serif}ul{list-style:none;margin:0;padding:0 0 900px}
        header{position:sticky;top:0;height:53px;background:#fff}</style><header>Posts</header><ul>${rest}</ul>`;
    }
    // The shape of a page with its own comments: the ids, the bubble, and a composer whose one button sends.
    if (pathname.startsWith('/comments')) {
      body = `<!doctype html><meta charset=utf-8><title>Comments</title><style>body{margin:0}p{margin:0;height:40px}</style>
        <p id=one>The first <b>bold</b> words</p><p id=two>Twice said</p><p>Twice said</p><p id=typed></p>
        <button id=blog-annot-btn style="display:none">Comment</button><div id=blog-annot-pill><span id=blog-annot-count>Review (0)</span><span id=blog-annot-larry-dot></span><button id=blog-annot-send>Send to Larry</button></div>
        <div id=blog-annot-modal style="display:none"><div id=blog-annot-card></div></div>
        <script>
          window.sent = 0;
          const $ = (id) => document.getElementById(id);
          const kept = () => JSON.parse(localStorage.getItem('blogAnnotateBuffer') ?? '[]');
          const keep = (list) => localStorage.setItem('blogAnnotateBuffer', JSON.stringify(list));
          keep([]);
          const deliver = () => fetch('/service' + location.search, { method: 'POST', body: JSON.stringify(kept()) }).then((r) => { if (!r.ok) throw new Error(location.href + ' ' + document.title + ' returned ' + r.status); });
          $('blog-annot-send').onclick = () => {
            $('blog-annot-send').textContent = 'Sending…';
            deliver().then(() => { keep([]); $('blog-annot-send').textContent = 'Sent ✓'; }, (error) => {
              $('blog-annot-send').textContent = 'Send to Larry';
              $('blog-annot-card').innerHTML = '<button id=blog-annot-close></button><div id=blog-annot-note></div>';
              $('blog-annot-close').onclick = close;
              $('blog-annot-note').textContent = 'Send failed (' + error.message + ')';
              $('blog-annot-modal').style.display = 'flex';
            });
          };
          let live = false, quote = '';
          window.blogAnnotate = { enabled: () => live, set: (on) => { live = on; } };
          if (location.pathname === '/comments-new') {
            let next = 1;
            const change = (id, f) => { keep(kept().flatMap((c) => (c.ts === id ? f(c) : [c]))); };
            window.blogAnnotate.comments = {
              version: 1,
              list: () => kept().map((c) => ({ id: c.ts, quote: c.quote, note: c.comment, intent: c.intent })),
              add: ({ quote, note }) => { keep([...kept(), { ts: 'n' + next++, quote, comment: note, intent: 'note' }]); return {}; },
              edit: (id, { note }) => change(id, (c) => [{ ...c, comment: note }]),
              remove: (id) => change(id, () => []),
              show: (id) => { window.shown = id; },
              send: () => { const count = kept().length; return deliver().then(() => { keep([]); return { ok: true, count }; }, (error) => ({ error: error.message })); },
              chat: async () => ({ messages: [{ author: 'larry', time: 1, text: 'Got <b>it</b>' }] }),
            };
          }
          const close = () => { $('blog-annot-modal').style.display = 'none'; $('blog-annot-card').innerHTML = ''; };
          document.addEventListener('mouseup', () => setTimeout(() => {
            quote = getSelection().toString();
            if (live && quote.trim()) $('blog-annot-btn').style.display = 'block';
          }, 10));
          $('blog-annot-btn').onclick = () => {
            $('blog-annot-btn').style.display = 'none';
            $('blog-annot-card').innerHTML = '<blockquote></blockquote><textarea id=blog-annot-text></textarea><button id=blog-annot-cancel></button><button id=blog-annot-send-one>Send</button>';
            $('blog-annot-card').firstChild.textContent = quote;
            $('blog-annot-modal').style.display = 'flex';
            $('blog-annot-cancel').onclick = close;
            $('blog-annot-send-one').onclick = () => { window.sent += 1; close(); };
          };
        </script>`;
    }
    // Hangs for good once loaded, as a stuck page does: script injection and CDP input then never answer. It waits for an
    // answer that never comes, since a loop would keep a processor busy long after its tab is closed.
    // Each on a site of its own: Chromium may give the next page of the same site the renderer of a hung tab just closed,
    // and that page then never loads. It resolves every name under localhost to loopback.
    if (pathname.startsWith('/hang') && !req.headers.host.startsWith('hung-')) {
      hungPages += 1;
      res.writeHead(302, { location: `http://hung-${hungPages}.localhost:${req.socket.localPort}${req.url}` });
      res.end();
      return;
    }
    if (pathname.startsWith('/hang')) {
      body = `<!doctype html><title>Loaded</title><input id=f autofocus><script>setTimeout(() => {
        document.title = 'Hung'; const request = new XMLHttpRequest(); request.open('GET', '/never', false); request.send();
      }, 300)</script>`;
    }
    if (pathname === '/never') return;
    if (pathname.startsWith('/inner')) {
      body = '<!doctype html><title>Inner</title><button onclick="parent.postMessage(\'inner-click\',\'*\');document.title=\'clicked\'">Inner button</button>';
    }
    if (pathname.startsWith('/controls')) {
      body = `<!doctype html><title>Controls</title><button id=go onclick="this.textContent='Pressed';window.pressed=(window.pressed||0)+1">Press me</button>
        <input id=field aria-label="Your name" onkeydown="if(event.key==='Enter')window.entered=this.value">
        <iframe id=frame src="/inner" style="position:absolute;top:200px;left:50px;width:300px;height:100px;border:0"></iframe>
        <script>window.addEventListener('message',(e)=>{window.fromFrame=e.data})</script>`;
    }
    res.writeHead(200, headers);
    if (pathname === '/arriving') {
      res.write(body + ' '.repeat(2048));
      arriving.push(res);
      return;
    }
    res.end(body);
  });
  return new Promise((done) => server.listen(0, '127.0.0.1', () => done({ server, base: `http://127.0.0.1:${server.address().port}` })));
}

/** Waits until the page at /hang in tab `id` hangs. `run` runs an expression where the extension's APIs are. */
const untilHung = (run, id) => until('the page to hang', () => run(`return (await chrome.tabs.get(${id})).title === 'Hung'`), 20_000);

// ---- The run ----

function askSocket(sock, text = '{"type":"front"}\n') {
  return new Promise((done, fail) => {
    const started = performance.now();
    const client = net.createConnection(sock, () => client.write(text));
    let answer = '';
    client.on('data', (chunk) => { answer += chunk; });
    client.on('end', () => done({ line: answer, ms: performance.now() - started }));
    client.on('error', fail);
  });
}

async function main() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bth-e2e-')));
  const userDataDir = join(root, 'profile');
  const sock = join(root, 'host.sock');
  const logPath = join(root, 'events.jsonl');
  const commentOrigins = join(root, 'comment-origins.json');
  const commentBlock = join(root, 'comment-block.json');
  const chatConfig = join(root, 'chat-config.json');
  const clickLog = join(root, 'comment-clicks.jsonl');
  const expectedId = extensionIdForPath(CHECKOUT);
  installHost({ dir: join(userDataDir, 'NativeMessagingHosts'), extensionId: expectedId });

  const { server, base } = await startPages();
  const browser = await Browser.launch({ extensionDir: CHECKOUT, userDataDir, env: { BROWSER_TAB_HELPER_SOCK: sock, BROWSER_TAB_HELPER_COMMENT_ORIGINS: commentOrigins, BROWSER_TAB_HELPER_COMMENT_BLOCK: commentBlock, BROWSER_TAB_HELPER_COMMENT_LOG: clickLog, BROWSER_TAB_HELPER_CHAT_CONFIG: chatConfig, LARRY_COCKPIT_URL: '', LARRY_COCKPIT_TOKEN: '' } });

  let sw;
  const inWorker = (expression) => browser.evalIn(sw.session, `(async () => { ${expression} })()`);
  const open = (path, extra = '') => inWorker(`return (await chrome.tabs.create({url: ${JSON.stringify(`${base}${path}`)}, active: true ${extra}})).id`);
  const tabIds = async () => inWorker('return (await chrome.tabs.query({})).map((t) => t.id)');
  const cardIn = (session) => browser.evalIn(session, `(() => {
    const host = document.getElementById('browser-tab-helper-card');
    if (!host) return null;
    const root = host.shadowRoot;
    const box = root.querySelector('.card').getBoundingClientRect();
    const focus = root.activeElement;
    return {
      heading: root.querySelector('h1').textContent,
      actions: [...root.querySelectorAll('[data-action]')].map((b) => b.dataset.action),
      letters: [...root.querySelectorAll('.letter')].map((b) => b.textContent),
      shortcuts: [...root.querySelectorAll('.shortcut')].map((b) => b.textContent),
      centreX: box.left + box.width / 2 - innerWidth / 2,
      centreY: box.top + box.height / 2 - innerHeight / 2,
      backdropPosition: getComputedStyle(root.querySelector('.backdrop')).position,
      focusTag: focus && focus.tagName, focusReadOnly: focus && focus.readOnly,
      activeInDocument: document.activeElement === host,
    };
  })()`);
  const press = async (session, key) => {
    await browser.send('Page.bringToFront', {}, session);
    await browser.send('Input.dispatchKeyEvent', { type: 'keyDown', key, text: key.length === 1 ? key : undefined, ...(key === 'Enter' ? { text: '\r', windowsVirtualKeyCode: 13 } : {}), ...(key === 'Escape' ? { windowsVirtualKeyCode: 27, code: 'Escape' } : {}) }, session);
    // The keyDown may have closed this very tab, which leaves nothing to send the keyUp to.
    await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', key }, session).catch(() => {});
  };
  const closeAllBut = async (...keep) => {
    await inWorker(`for (const t of await chrome.tabs.query({})) if (!${JSON.stringify(keep)}.includes(t.id)) await chrome.tabs.remove(t.id).catch(()=>{});`);
  };

  /** An earlier check's tool goes on asking the chat, whose address is read at each request, so it would ask the next check's server. */
  const alone = () => closeAllBut(stay);

  /** The comment tool open in this tab. Its root is closed to the page, so this looks from the extension's own script world. */
  const toolIn = (tab) => {
    const inTool = (css, get) => inWorker(`return (await chrome.scripting.executeScript({ target: { tabId: ${tab} }, args: [${JSON.stringify(css)}, ${JSON.stringify(get)}], func: (css, get) => {
      const nodes = [...window.annotateRoot?.querySelectorAll(css) ?? []].filter((node) => node.getClientRects().length);
      if (get === 'texts') return nodes.map((node) => node.textContent);
      const [node] = nodes;
      if (!node) return null;
      if (get === 'press') node.click();
      return get === 'press' ? true : get === 'width' ? node.getBoundingClientRect().width : node.textContent;
    } }))[0].result`);
    const press = (css) => until(css, () => inTool(css, 'press'));
    return { inTool, press, pressInMenu: async (css) => { await press('#blog-annot-more'); await press(css); } };
  };

  /** Double-clicks `word` in the tool, with the mouse. */
  const doubleClick = async (tab, session, css, word) => {
    const [{ result: at }] = await inWorker(`return chrome.scripting.executeScript({ target: { tabId: ${tab} }, args: ${JSON.stringify([css, word])}, func: (css, word) => {
      const text = document.createTreeWalker(window.annotateRoot.querySelector(css), NodeFilter.SHOW_TEXT).nextNode();
      text.parentElement.scrollIntoView();
      const range = document.createRange();
      const from = text.data.indexOf(word);
      range.setStart(text, from);
      range.setEnd(text, from + word.length);
      const box = range.getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    } })`);
    for (const clickCount of [1, 2]) {
      for (const type of ['mousePressed', 'mouseReleased']) await browser.send('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount }, session);
    }
  };

  /** Two tabs on one page: `first` then `second`, the second carrying the card. */
  const openPair = async (path, firstExtra = '') => {
    const first = await open(path, firstExtra);
    await until('first load', () => inWorker(`return (await chrome.tabs.get(${first})).status === 'complete'`));
    const second = await open(`${path}${path.includes('?') ? '&' : '?'}utm_source=e2e`);
    const session = await browser.page(`${base}${path}${path.includes('?') ? '&' : '?'}utm_source=e2e`);
    await until('the card', () => cardIn(session));
    return { first, second, session };
  };

  const stay = await (async () => {
    // By id, since Chromium runs service workers of its own built-in extensions too. Timing out here means the
    // default host id is not the id Chromium gave the extension.
    sw = await browser.worker(expectedId);
    let seen = null;
    try {
      await until('the worker\'s extension APIs', async () => {
        seen = await browser.evalIn(sw.session, "JSON.stringify({href: self.location.href, apis: Object.keys(chrome ?? {}), perms: chrome.runtime?.getManifest?.().permissions})");
        return JSON.parse(seen).apis.includes('tabs');
      }, 10_000);
    } catch (error) {
      throw new Error(`${error.message}; the worker saw ${seen}`);
    }
    return inWorker('return (await chrome.tabs.create({url: "about:blank"})).id');
  })();

  await check('R7 the default host id is the id Chromium really gave the unpacked extension', () => equal(sw.id, expectedId));

  await check('R10 a link on the call page opens in the window beside it, and a second click shows the same tab', async () => {
    const board = join(root, 'CallLarry', 'board');
    mkdirSync(board, { recursive: true });
    writeFileSync(join(board, 'index.html'), `<a id="link" target="_blank" href="${base}/beside">link</a>`);
    const page = pathToFileURL(join(board, 'index.html')).href;
    const call = await inWorker(`return (await chrome.windows.create({url: ${JSON.stringify(page)}, left: 0, top: 0, width: 500, height: 500})).id`);
    const right = await inWorker(`return (await chrome.windows.create({url: 'about:blank', left: 520, top: 0, width: 500, height: 500})).id`);
    const session = await browser.page(page);
    const click = () => browser.send('Runtime.evaluate', { expression: 'document.getElementById("link").click()', userGesture: true }, session);
    const beside = () => inWorker(`return (await chrome.tabs.query({url: ${JSON.stringify(`${base}/beside`)}})).map((t) => ({ id: t.id, windowId: t.windowId, active: t.active }))`);
    await click();
    const [first] = await until('the tab on the right', async () => { const tabs = await beside(); return tabs[0]?.windowId === right && tabs[0].active && tabs; });
    await inWorker(`await chrome.tabs.create({ windowId: ${right}, url: 'about:blank' })`);
    await click();
    await until('the same tab in front again', async () => { const tabs = await beside(); if (tabs.length === 1 && tabs[0].id === first.id && tabs[0].active) return true; throw new Error(JSON.stringify({ first, tabs, right, call })); });
    await inWorker(`await chrome.windows.remove(${call}); await chrome.windows.remove(${right})`);
  });

  await check('R2 a duplicate gets a card: centred, dimmed, focus in a hidden read-only input, the bound keys listed', async () => {
    const { first, second, session } = await openPair('/dup1');
    const card = await cardIn(session);
    ok(Math.abs(card.centreX) <= 1 && Math.abs(card.centreY) <= 1, `not centred: ${card.centreX}, ${card.centreY}`);
    equal(card.backdropPosition, 'fixed');
    equal(card.focusTag, 'INPUT');
    equal(card.focusReadOnly, true);
    equal(card.actions, ['jump', 'close-other', 'keep']);
    equal(card.letters, ['j', 'x c', 'k']);
    ok(card.shortcuts.length > 0, 'no bound shortcuts listed');
    await closeAllBut(stay, first);
    equal((await tabIds()).includes(second), false);
  });

  await check('R2 j jumps: focuses the existing tab and closes the duplicate', async () => {
    const { first, second, session } = await openPair('/dup2');
    await press(session, 'j');
    await until('the duplicate closes', async () => !(await tabIds()).includes(second));
    equal(await inWorker(`return (await chrome.tabs.get(${first})).active`), true);
    await closeAllBut(stay);
  });

  await check('R2 Enter takes the primary action', async () => {
    const { second, session } = await openPair('/dup3');
    await press(session, 'Enter');
    await until('the duplicate closes', async () => !(await tabIds()).includes(second));
    await closeAllBut(stay);
  });

  await check('R2 x closes the older copy and stays, c does too', async () => {
    for (const [key, path] of [['x', '/dup4'], ['c', '/dup5']]) {
      const { first, second, session } = await openPair(path);
      await press(session, key);
      await until('the other closes', async () => !(await tabIds()).includes(first));
      ok((await tabIds()).includes(second), 'this tab stayed');
      await until('the card goes', async () => !(await cardIn(session)));
      await closeAllBut(stay);
    }
  });

  await check('R2 x closes every older copy when there are several', async () => {
    const a = await open('/dup6');
    const { first: b, second, session } = await openPair('/dup6');
    await press(session, 'x');
    await until('both close', async () => {
      const ids = await tabIds();
      return !ids.includes(a) && !ids.includes(b) && ids.includes(second);
    });
    await closeAllBut(stay);
  });

  await check('R2 b brings a tab from another window to the duplicate\'s position', async () => {
    const otherWindow = await inWorker(`return (await chrome.windows.create({url: ${JSON.stringify(`${base}/dup7`)}, focused: false})).id`);
    const first = await inWorker(`return (await chrome.tabs.query({windowId: ${otherWindow}}))[0].id`);
    await until('first load', () => inWorker(`return (await chrome.tabs.get(${first})).status === 'complete'`));
    const left = await open('/left');
    const second = await open('/dup7?utm_id=1');
    const session = await browser.page(`${base}/dup7?utm_id=1`);
    await until('the card', () => cardIn(session));
    equal((await cardIn(session)).actions, ['jump', 'bring', 'close-other', 'keep']);
    const before = await inWorker(`const t = await chrome.tabs.get(${second}); return {windowId: t.windowId, index: t.index}`);
    await press(session, 'b');
    await until('the duplicate closes', async () => !(await tabIds()).includes(second));
    const after = await inWorker(`const t = await chrome.tabs.get(${first}); return {windowId: t.windowId, index: t.index, active: t.active}`);
    equal(after, { ...before, active: true });
    await closeAllBut(stay, left);
    await closeAllBut(stay);
  });

  await check('R2 k keeps both and stops asking about this URL', async () => {
    const { first, second, session } = await openPair('/dup8');
    await press(session, 'k');
    await until('the card goes', async () => !(await cardIn(session)));
    ok((await tabIds()).includes(first) && (await tabIds()).includes(second), 'both stayed');
    const muted = await inWorker("return (await chrome.storage.local.get('muted')).muted");
    const until_ = muted[`${base}/dup8`];
    ok(until_ > Date.now() + 59 * 60 * 1000 && until_ <= Date.now() + 60 * 60 * 1000, `an hour, got ${until_ - Date.now()}`);
    await open('/dup8?gclid=1');
    const third = await browser.page(`${base}/dup8?gclid=1`);
    await sleep(600);
    equal(await cardIn(third), null, 'no card while muted');
    await inWorker("await chrome.storage.local.remove('muted')");
    await closeAllBut(stay);
  });

  await check('R2 Escape, the backdrop and × dismiss and keep both tabs', async () => {
    const { first, second, session } = await openPair('/dup9');
    await press(session, 'Escape');
    await until('Escape dismisses', async () => !(await cardIn(session)));

    await inWorker(`await chrome.tabs.reload(${second})`);
    await sleep(200);
    await until('the card returns on reload', () => cardIn(session));
    await browser.evalIn(session, "document.getElementById('browser-tab-helper-card').shadowRoot.querySelector('.backdrop').click()");
    equal(await cardIn(session), null, 'the backdrop dismisses');

    await inWorker(`await chrome.tabs.reload(${second})`);
    await sleep(200);
    await until('the card returns', () => cardIn(session));
    await browser.evalIn(session, "document.getElementById('browser-tab-helper-card').shadowRoot.querySelector('.close').click()");
    equal(await cardIn(session), null, '× dismisses');
    ok((await tabIds()).includes(first) && (await tabIds()).includes(second), 'both stayed');
    await closeAllBut(stay);
  });

  await check('R2 the card never times out', async () => {
    const { session } = await openPair('/dup10');
    await sleep(3000);
    ok(await cardIn(session), 'still up after 3 s');
    await closeAllBut(stay);
  });

  await check('R2 a page with a strict CSP still gets a styled card', async () => {
    const { session } = await openPair('/csp');
    const card = await cardIn(session);
    equal(card.backdropPosition, 'fixed', 'the constructed sheet applied');
    await closeAllBut(stay);
  });

  await check('R2 the commands act on the current tab whether or not the card is up', async () => {
    // dispatch runs the real listener; the key press itself belongs to Chrome and is not exercised.
    const command = (name, tab) => inWorker(`chrome.commands.onCommand.dispatch(${JSON.stringify(name)}, await chrome.tabs.get(${tab}))`);

    const jump = await openPair('/cmd1');
    await press(jump.session, 'Escape');
    await until('dismissed', async () => !(await cardIn(jump.session)));
    await command('dup-jump', jump.second);
    await until('jumped with no card up', async () => !(await tabIds()).includes(jump.second));
    equal(await inWorker(`return (await chrome.tabs.get(${jump.first})).active`), true);
    await closeAllBut(stay);

    const closing = await openPair('/cmd2');
    await command('dup-close-other', closing.second);
    await until('the other closes', async () => !(await tabIds()).includes(closing.first));
    await until('the card goes too', async () => !(await cardIn(closing.session)));
    await closeAllBut(stay);

    const keeping = await openPair('/cmd3');
    await command('dup-keep', keeping.second);
    await until('the card goes', async () => !(await cardIn(keeping.session)));
    ok((await inWorker("return (await chrome.storage.local.get('muted')).muted"))[`${base}/cmd3`], 'muted');
    await inWorker("await chrome.storage.local.remove('muted')");
    await closeAllBut(stay);

    const unique = await open('/cmd4');
    await until('load', () => inWorker(`return (await chrome.tabs.get(${unique})).status === 'complete'`));
    await command('dup-jump', unique);
    await sleep(200);
    ok((await tabIds()).includes(unique), 'no duplicate, nothing closes');
    await closeAllBut(stay);
  });

  await check('R2 a page cannot press the card\'s buttons or keys; a real click can', async () => {
    const { first, second, session } = await openPair('/forged');
    await browser.send('Page.bringToFront', {}, session);
    await browser.evalIn(session, `(() => {
      const root = document.getElementById('browser-tab-helper-card').shadowRoot;
      root.querySelector('[data-action="jump"]').click();
      root.querySelector('input').dispatchEvent(new KeyboardEvent('keydown', {key: 'j', bubbles: true, composed: true}));
    })()`);
    await sleep(400);
    ok((await tabIds()).includes(second), 'the forged press closed the tab');
    ok(await cardIn(session), 'the forged press took the card down');
    const box = await browser.evalIn(session, `(() => {
      const r = document.getElementById('browser-tab-helper-card').shadowRoot.querySelector('[data-action="jump"]').getBoundingClientRect();
      return {x: r.left + r.width / 2, y: r.top + r.height / 2};
    })()`);
    await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...box }, session);
    await browser.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...box }, session);
    await browser.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...box }, session).catch(() => {});
    await until('the real click jumps', async () => !(await tabIds()).includes(second));
    ok((await tabIds()).includes(first), 'the original stayed');
    await closeAllBut(stay);
  });

  await check('R2 the card has its own font, and with no older copy no Close the other', async () => {
    const { first, session } = await openPair('/looks');
    const font = await browser.evalIn(session, "getComputedStyle(document.getElementById('browser-tab-helper-card').shadowRoot.querySelector('.card')).fontFamily");
    ok(/apple-system|BlinkMacSystemFont/.test(font), `the card fell back to ${font}`);
    if (process.env.E2E_SHOTS) {
      await browser.send('Page.bringToFront', {}, session);
      const { data } = await browser.send('Page.captureScreenshot', { format: 'png' }, session);
      writeFileSync(join(process.env.E2E_SHOTS, 'card.png'), Buffer.from(data, 'base64'));
    }
    // Reloading the older tab lands it with only a newer copy open.
    await inWorker(`await chrome.tabs.reload(${first})`);
    await sleep(300);
    const olderTarget = [...browser.targets.values()].find((info) => info.type === 'page' && info.url === `${base}/looks`);
    const older = await browser.attach(olderTarget.targetId);
    const card = await until('the card on the older tab', () => cardIn(older));
    equal(card.actions, ['jump', 'keep']);
    await closeAllBut(stay);
  });

  await check('R1 a fragment-only difference gets no card, in a real browser', async () => {
    const first = await open('/frag#one');
    await until('load', () => inWorker(`return (await chrome.tabs.get(${first})).status === 'complete'`));
    const second = await open('/frag#two');
    const session = await browser.page(`${base}/frag#two`);
    await until('load', () => inWorker(`return (await chrome.tabs.get(${second})).status === 'complete'`));
    await sleep(500);
    equal(await cardIn(session), null);
    await closeAllBut(stay);
  });

  await check('R2 the Ask switch turns cards off', async () => {
    await inWorker("await chrome.storage.local.set({settings: {askEnabled: false}})");
    const first = await open('/off');
    await until('load', () => inWorker(`return (await chrome.tabs.get(${first})).status === 'complete'`));
    await open('/off?utm_id=1');
    const session = await browser.page(`${base}/off?utm_id=1`);
    await sleep(600);
    equal(await cardIn(session), null);
    await inWorker("await chrome.storage.local.remove('settings')");
    await closeAllBut(stay);
  });

  await check('R4 the badge counts redundant tabs right now', async () => {
    await open('/badge');
    await open('/badge#x');
    await open('/badge?fbclid=1');
    await until('badge 1', async () => (await inWorker('return chrome.action.getBadgeText({})')) === '1');
    await closeAllBut(stay);
    await until('badge empty', async () => (await inWorker('return chrome.action.getBadgeText({})')) === '');
  });

  // ---- The list page ----

  const LIST = `chrome-extension://${sw.id}/src/page/list.html`;
  let list;
  const inList = (expression) => browser.evalIn(list, `(async () => { ${expression} })()`);
  const rows = () => inList("return [...document.querySelectorAll('#sections .row .row-title')].map((n) => n.textContent)");
  const clickText = (scope, text) => inList(`
    const node = [...document.querySelectorAll(${JSON.stringify(scope)})].find((b) => b.textContent.trim().startsWith(${JSON.stringify(text)}));
    if (!node) throw new Error('no ' + ${JSON.stringify(text)});
    node.click();`);

  await check('R4 the icon opens the list, and focuses it rather than opening a second', async () => {
    // dispatch runs the real listener; a person clicking the toolbar is the one thing not exercised.
    await inWorker('chrome.action.onClicked.dispatch({})');
    list = await browser.page(LIST);
    await until('rows', async () => (await browser.evalIn(list, "document.querySelectorAll('#sections .row').length")) > 0);
    await inWorker('await chrome.tabs.create({url: "about:blank", active: true})');
    await inWorker('chrome.action.onClicked.dispatch({})');
    await until('the list tab is focused', async () => (await inWorker(`return (await chrome.tabs.query({url: ${JSON.stringify(LIST)}}))[0].active`)));
    equal(await inList(`return (await chrome.tabs.query({url: ${JSON.stringify(LIST)}})).length`), 1);
  });

  await check('R4 the page loads with no exceptions, preloads its modules, and shows its load time', async () => {
    equal(browser.errors, [], 'page exceptions');
    const preloads = await inList("return [...document.querySelectorAll('link[rel=modulepreload]')].length");
    ok(preloads >= 10, `preloads: ${preloads}`);
    const text = await inList("return document.getElementById('load-time').textContent");
    ok(/Loaded in \d+ ms/.test(text), text);
    const hover = await inList("return document.getElementById('load-time').title");
    ok(/Read tabs: \d+ ms/.test(hover), hover);
  });

  const a = await open('/row-a');
  const b = await open('/row-b');
  const c = await open('/row-c');
  const d = await open('/row-d');
  await until('all loaded', () => inWorker('return (await chrome.tabs.query({})).every((t) => t.status === "complete")'));
  const homeWindow = await inList('return (await chrome.tabs.getCurrent()).windowId');
  const urlsInOrder = async () => inWorker(`return (await chrome.tabs.query({windowId: ${homeWindow}})).sort((x, y) => x.index - y.index).map((t) => t.url.replace(${JSON.stringify(base)}, ''))`);

  await check('R4 the page updates live as tabs open and close', async () => {
    await until('rows appear', async () => (await rows()).includes('Page /row-d'));
    await inWorker(`await chrome.tabs.remove(${d})`);
    await until('the row goes', async () => !(await rows()).includes('Page /row-d'));
  });

  await check('R4 closes undo through chrome.sessions, back in their original places', async () => {
    const before = await urlsInOrder();
    for (const id of [a, b, c]) {
      await inList(`document.querySelector('#sections .row[data-tab="${id}"] .row-actions button:last-child').click()`);
      await until('closed', async () => !(await tabIds()).includes(id));
      await until('redrawn', async () => (await inList(`return !document.querySelector('#sections .row[data-tab="${id}"]')`)));
    }
    equal((await urlsInOrder()).filter((u) => u.startsWith('/row')), []);
    const toasts = await inList("return document.querySelectorAll('.toast button').length");
    equal(toasts, 3);
    // Newest toast first, the way a person would take them back.
    for (let i = 0; i < 3; i += 1) {
      await inList("const all = document.querySelectorAll('.toast button'); all[all.length - 1].click()");
      await sleep(400);
    }
    await until('restored', async () => JSON.stringify(await urlsInOrder()) === JSON.stringify(before), 5000);
  });

  await check('R4 a bulk close undoes in one step and keeps the order', async () => {
    const before = await urlsInOrder();
    await until('rows', async () => (await rows()).includes('Page /row-c'));
    const ids = await inWorker(`return (await chrome.tabs.query({})).filter((t) => t.url.includes('/row-')).map((t) => t.id)`);
    await inList(`
      const rowsNow = ${JSON.stringify(ids)}.map((id) => document.querySelector('#sections .row[data-tab="' + id + '"]'));
      rowsNow[0].dispatchEvent(new MouseEvent('click', {bubbles: true, metaKey: true}));`);
    await sleep(50);
    await inList(`document.querySelector('#sections .row[data-tab="${ids.at(-1)}"]').dispatchEvent(new MouseEvent('click', {bubbles: true, shiftKey: true}));`);
    await sleep(50);
    equal(await inList("return document.querySelectorAll('#sections .row.selected').length"), ids.length, 'shift range');
    await clickText('#selection-bar button', 'Close');
    await until('all closed', async () => (await urlsInOrder()).every((u) => !u.startsWith('/row')));
    await inList("const all = document.querySelectorAll('.toast button'); all[all.length - 1].click()");
    await until('restored', async () => JSON.stringify(await urlsInOrder()) === JSON.stringify(before), 5000);
  });

  let secondWindow;
  await check('R4 Move here and Move all here, with undo', async () => {
    secondWindow = await inWorker(`return (await chrome.windows.create({url: [${JSON.stringify(`${base}/w2-a`)}, ${JSON.stringify(`${base}/w2-b`)}], focused: false})).id`);
    await until('rows', async () => (await rows()).includes('Page /w2-b'));
    const w2tabs = () => inWorker(`return (await chrome.tabs.query({windowId: ${secondWindow}})).map((t) => t.url.replace(${JSON.stringify(base)}, ''))`);
    const target = await inWorker(`return (await chrome.tabs.query({windowId: ${secondWindow}}))[1].id`);
    await inList(`[...document.querySelectorAll('#sections .row[data-tab="${target}"] button')].find((b) => b.textContent === 'Move here').click()`);
    await until('moved', async () => (await w2tabs()).length === 1);
    await inList("const all = document.querySelectorAll('.toast button'); all[all.length - 1].click()");
    await until('moved back in place', async () => JSON.stringify(await w2tabs()) === JSON.stringify(['/w2-a', '/w2-b']));
    await sleep(200);
    await clickText('section[data-drop-window="' + secondWindow + '"] button', 'Move all here');
    await until('the window empties', async () => !(await inWorker('return (await chrome.windows.getAll()).map((w) => w.id)')).includes(secondWindow));
    await inList("const all = document.querySelectorAll('.toast button'); all[all.length - 1].click()");
    await until('undo rebuilds the window', async () => {
      const urls = await inWorker(`return (await chrome.tabs.query({})).filter((t) => t.url.includes('/w2-')).map((t) => ({w: t.windowId, u: t.url}))`);
      const here = await inList(`return (await chrome.tabs.getCurrent()).windowId`);
      return urls.length === 2 && urls.every((row) => row.w !== here);
    });
    secondWindow = await inWorker(`return (await chrome.tabs.query({})).find((t) => t.url.includes('/w2-')).windowId`);
  });

  await check('R4 window strip: one chip per window, yours marked here; click filters, double-click focuses', async () => {
    await until('the rebuilt window\'s chip', async () => inList(`return document.querySelectorAll('#strip .chip').length === 2 && !!document.querySelector('#strip .chip[data-chip-window="${secondWindow}"]')`));
    const chips = await inList("return [...document.querySelectorAll('#strip .chip')].map((c) => c.textContent)");
    ok(chips[0].endsWith('here'), `yours first and marked: ${chips}`);
    ok(!chips.some((text) => /Window \d/.test(text)), `no numbered names: ${chips}`);
    await inList(`document.querySelector('#strip .chip[data-chip-window="${secondWindow}"]').click()`);
    const only = await rows();
    equal(only.every((title) => title.includes('w2-')), true, 'only that window');
    await inList(`document.querySelector('#strip .chip[data-chip-window="${secondWindow}"]').click()`);
    ok((await rows()).length > 2, 'click again clears');
    await inList(`document.querySelector('#strip .chip[data-chip-window="${secondWindow}"]').dispatchEvent(new MouseEvent('dblclick', {bubbles: true}))`);
    await until('focused', () => inWorker(`return (await chrome.windows.get(${secondWindow})).focused`));
    // The page redraws about 80 ms after the last event. If it never shows both rows, it has gone stale for good.
    await until('both rows drawn in their window', async () => (await inList(`return document.querySelectorAll('#sections .row[data-window="${secondWindow}"]').length`)) === 2);
    await inList(`document.querySelector('#strip .chip[data-chip-window="${secondWindow}"]').dispatchEvent(new MouseEvent('mouseover', {bubbles: true}))`);
    const lit = await inList(`return JSON.stringify({
      lit: [...document.querySelectorAll('#sections .row.highlight')].map((row) => row.querySelector('.row-title').textContent),
      inWindow: [...document.querySelectorAll('#sections .row[data-window="${secondWindow}"]')].length,
      all: document.querySelectorAll('#sections .row').length,
      real: (await chrome.tabs.query({windowId: ${secondWindow}})).map((t) => t.url.split('/').pop()),
    })`);
    equal(JSON.parse(lit).lit.length, JSON.parse(lit).real.length, `hover highlights its rows: ${lit}`);
    equal(JSON.parse(lit).real.length, 2, `the rebuilt window: ${lit}`);
    await inList("document.getElementById('strip').dispatchEvent(new MouseEvent('mouseleave'))");
    await browser.send('Page.bringToFront', {}, list);
  });

  await check('R4 keys: / filters, a digit shows that window, Esc clears the filter and then the selection', async () => {
    await press(list, '/');
    ok(await inList("return document.activeElement.id === 'filter'"), '/ focuses the filter');
    await browser.send('Input.insertText', { text: 'row-b' }, list);
    await until('filtered', async () => JSON.stringify(await rows()) === JSON.stringify(['Page /row-b']));
    await press(list, 'Escape');
    await until('cleared', async () => (await rows()).length > 1);
    await press(list, '2');
    await until('window 2 shown', async () => (await rows()).every((title) => title.includes('w2-')));
    await inList(`document.querySelector('#strip .chip[data-chip-window="${secondWindow}"]').click()`);
    await inList(`document.querySelector('#sections .row').dispatchEvent(new MouseEvent('click', {bubbles: true, metaKey: true}))`);
    equal(await inList("return document.querySelectorAll('#sections .row.selected').length"), 1);
    await press(list, 'Escape');
    await until('selection cleared', async () => (await inList("return document.querySelectorAll('#sections .row.selected').length")) === 0);
  });

  await check('R4 drag and drop: the tray appears, a drop on a section lands at the line, on a chip at the end', async () => {
    const firstRowIn = async (win, n) => inWorker(`return (await chrome.tabs.query({windowId: ${win}})).sort((x, y) => x.index - y.index)[${n}].id`);
    const here = await inList('return (await chrome.tabs.getCurrent()).windowId');
    const dragged = await firstRowIn(secondWindow, 1);
    // Synthetic drag events: this checks the page's handlers, not Chrome's own drag gesture.
    const dragTo = (selector, y = null) => inList(`
      const row = document.querySelector('#sections .row[data-tab="${dragged}"]');
      const data = new DataTransfer();
      row.dispatchEvent(new DragEvent('dragstart', {bubbles: true, dataTransfer: data}));
      const trayUp = !document.getElementById('tray').hidden && document.querySelectorAll('#tray .chip').length;
      const target = document.querySelector(${JSON.stringify(selector)});
      const box = target.getBoundingClientRect();
      const clientY = ${y === null ? 'box.top + 2' : y};
      const over = new DragEvent('dragover', {bubbles: true, cancelable: true, dataTransfer: data, clientY});
      target.dispatchEvent(over);
      const lineUp = !document.getElementById('drop-line').hidden;
      target.dispatchEvent(new DragEvent('drop', {bubbles: true, cancelable: true, dataTransfer: data, clientY}));
      row.dispatchEvent(new DragEvent('dragend', {bubbles: true}));
      return {trayUp, lineUp, accepted: over.defaultPrevented};`);
    const before = await firstRowIn(here, 1);
    const onSection = await dragTo(`#sections .row[data-tab="${before}"]`);
    equal(onSection.trayUp, 2, 'a tray of every window');
    equal(onSection.lineUp, true, 'a line shows where it lands');
    equal(onSection.accepted, true);
    await until('landed before the row', async () => {
      const tab = await inWorker(`return await chrome.tabs.get(${dragged})`);
      return tab.windowId === here && tab.index === 1;
    });
    await inList("const all = document.querySelectorAll('.toast button'); all[all.length - 1].click()");
    await until('undone', async () => (await inWorker(`return (await chrome.tabs.get(${dragged})).windowId`)) === secondWindow);
    await sleep(200);
    const onChip = await dragTo(`#strip .chip[data-drop-chip="${here}"]`);
    equal(onChip.lineUp, false);
    await until('landed at the end', async () => {
      const row = await inWorker(`const t = await chrome.tabs.get(${dragged}); const all = await chrome.tabs.query({windowId: t.windowId}); return {w: t.windowId, last: t.index === all.length - 1}`);
      return row.w === here && row.last;
    });
    await inList("const all = document.querySelectorAll('.toast button'); all[all.length - 1].click()");
    await until('undone', async () => (await inWorker(`return (await chrome.tabs.get(${dragged})).windowId`)) === secondWindow);
  });

  const newestUndo = () => inList("const all = document.querySelectorAll('.toast button'); all[all.length - 1].click()");
  const failedToasts = () => inList("return [...document.querySelectorAll('.toast span')].map((n) => n.textContent).filter((text) => /failed/i.test(text))");
  const openIn = (windowId, paths) => inWorker(`
    const ids = [];
    for (const path of ${JSON.stringify(paths)}) ids.push((await chrome.tabs.create({windowId: ${windowId}, url: ${JSON.stringify(base)} + path, active: false})).id);
    return ids;`);
  const rowsDrawn = (ids) => until('the rows', () => inList(`return ${JSON.stringify(ids)}.every((id) => document.querySelector('#sections .row[data-tab="' + id + '"]'))`));
  const selectRows = (ids) => inList(`
    for (const id of ${JSON.stringify(ids)}) {
      document.querySelector('#sections .row[data-tab="' + id + '"]').dispatchEvent(new MouseEvent('click', {bubbles: true, metaKey: true}));
    }`);

  await check('R4 several rows dragged rightward keep their order, through real tabs.move, and undo', async () => {
    const paths = ['/m-a', '/m-b', '/m-c', '/m-d', '/m-e'];
    const [ma, mb, , md] = await openIn(homeWindow, paths);
    await rowsDrawn([ma, mb, md]);
    const strip = async () => (await urlsInOrder()).filter((url) => url.startsWith('/m-'));
    // A tab still loading has an empty url, so this waits for them all rather than checking once.
    await until('all five open in order', async () => JSON.stringify(await strip()) === JSON.stringify(paths));
    await selectRows([ma, mb]);
    await inList(`
      const row = document.querySelector('#sections .row[data-tab="${ma}"]');
      const target = document.querySelector('#sections .row[data-tab="${md}"]');
      const data = new DataTransfer();
      row.dispatchEvent(new DragEvent('dragstart', {bubbles: true, dataTransfer: data}));
      const clientY = target.getBoundingClientRect().top + 2;
      target.dispatchEvent(new DragEvent('dragover', {bubbles: true, cancelable: true, dataTransfer: data, clientY}));
      target.dispatchEvent(new DragEvent('drop', {bubbles: true, cancelable: true, dataTransfer: data, clientY}));
      row.dispatchEvent(new DragEvent('dragend', {bubbles: true}));`);
    await sleep(500);
    equal(await strip(), ['/m-c', '/m-a', '/m-b', '/m-d', '/m-e'], 'dragged A,B to before D');
    await newestUndo();
    await until('undone', async () => JSON.stringify(await strip()) === JSON.stringify(paths));
    await inWorker('for (const t of await chrome.tabs.query({})) if (t.url.includes("/m-")) await chrome.tabs.remove(t.id)');
  });

  await check('R4 undoing a move brings back the tab group it emptied', async () => {
    const [solo] = await openIn(secondWindow, ['/g-solo']);
    await inWorker(`const g = await chrome.tabs.group({tabIds: [${solo}], createProperties: {windowId: ${secondWindow}}}); await chrome.tabGroups.update(g, {title: 'Emptied', color: 'red', collapsed: false});`);
    await rowsDrawn([solo]);
    await until('the page knows the group', () => inList(`return [...document.querySelectorAll('#sections .row[data-tab="${solo}"] .pill')].some((n) => n.textContent === 'Emptied')`));
    await inList(`[...document.querySelectorAll('#sections .row[data-tab="${solo}"] button')].find((b) => b.textContent === 'Move here').click()`);
    await until('the group is gone', async () => (await inWorker("return (await chrome.tabGroups.query({title: 'Emptied'})).length")) === 0);
    await newestUndo();
    const group = await until('the group is back', async () => (await inWorker("return (await chrome.tabGroups.query({title: 'Emptied'}))[0]")) ?? null);
    equal([group.color, group.windowId], ['red', secondWindow]);
    equal(await inWorker(`return (await chrome.tabs.get(${solo})).groupId`), group.id);
    equal(await failedToasts(), []);
    await inWorker(`await chrome.tabs.remove(${solo})`);
  });

  await check('R4 a partly failed bulk close still offers undo for what did close', async () => {
    const [pa, pb, pc] = await openIn(homeWindow, ['/p-a', '/p-b', '/p-c']);
    await rowsDrawn([pa, pb, pc]);
    await until('loaded', () => inWorker(`return (await Promise.all([${pa}, ${pb}, ${pc}].map((id) => chrome.tabs.get(id)))).every((t) => t.status === 'complete')`));
    await selectRows([pa, pb, pc]);
    // The middle tab goes behind the page's back, before it has redrawn.
    await inList(`
      await chrome.tabs.remove(${pb});
      [...document.querySelectorAll('#selection-bar button')].find((b) => b.textContent === 'Close').click();`);
    const left = () => inWorker("return (await chrome.tabs.query({})).filter((t) => t.url.includes('/p-')).map((t) => t.url.split('/').pop())");
    await until('the rest still close', async () => (await left()).length === 0);
    await until('a toast offers undo', () => inList("return [...document.querySelectorAll('.toast')].some((n) => /Closed 2 tabs/.test(n.textContent) && n.querySelector('button'))"));
    await newestUndo();
    await until('both come back', async () => JSON.stringify((await left()).sort()) === JSON.stringify(['p-a', 'p-c']));
    await inWorker('for (const t of await chrome.tabs.query({})) if (t.url.includes("/p-")) await chrome.tabs.remove(t.id)');
  });

  await check('R4 lenses: By kind, Duplicates with real URLs, Close N extras with undo, Close N duplicates', async () => {
    await clickText('#lenses button', 'By kind');
    ok((await inList("return [...document.querySelectorAll('#sections h2')].map((n) => n.textContent)")).includes('Dev servers'), 'loopback is a Dev server');
    const chips = await inList("return [...document.querySelectorAll('#kinds .chip')].map((c) => c.textContent)");
    ok(chips.some((chip) => /^Dev servers \d+$/.test(chip)), `kind chips: ${chips}`);

    await open('/twin?utm_source=a');
    await open('/twin?utm_source=b');
    await clickText('#lenses button', 'Duplicates');
    await until('a group', async () => (await inList("return document.querySelectorAll('#sections section').length")) === 1);
    const urls = await inList("return [...document.querySelectorAll('#sections .row-url')].map((n) => n.textContent)");
    ok(urls.some((url) => url.includes('utm_source')), `shows the real URL: ${urls}`);
    const extras = await inList("return [...document.querySelectorAll('#sections section button')].map((b) => b.textContent)");
    ok(extras.includes('Close 1 extra, keep the original'), `button: ${extras}`);
    await clickText('#sections section button', 'Close 1 extra');
    await until('closed', async () => (await inWorker("return (await chrome.tabs.query({})).filter((t) => t.url.includes('/twin')).length")) === 1);
    await inList("const all = document.querySelectorAll('.toast button'); all[all.length - 1].click()");
    await until('back', async () => (await inWorker("return (await chrome.tabs.query({})).filter((t) => t.url.includes('/twin')).length")) === 2);
    await browser.send('Page.bringToFront', {}, list);
    // The restored tab has a new id, so wait for the page to draw that one, not the row it had a moment ago.
    const twins = await inWorker("return (await chrome.tabs.query({})).filter((t) => t.url.includes('/twin')).map((t) => t.id)");
    await until('the restored row', async () => inList(`return ${JSON.stringify(twins)}.every((id) => document.querySelector('#sections .row[data-tab="' + id + '"]'))`));
    await clickText('#sections .selection-bar button', 'Close 1 duplicate');
    await until('closed', async () => (await inWorker("return (await chrome.tabs.query({})).filter((t) => t.url.includes('/twin')).length")) === 1);
    await clickText('#lenses button', 'By window');
  });

  await check('R4 the muted list has a Resume button', async () => {
    await inWorker(`await chrome.storage.local.set({muted: {'https://muted.test/': Date.now() + 100000, 'https://expired.test/': 1}})`);
    await until('listed', async () => (await inList("return document.querySelectorAll('#muted .muted-url').length")) === 1);
    await clickText('#muted button', 'Resume');
    await until('resumed', async () => Object.keys(await inWorker("return (await chrome.storage.local.get('muted')).muted")).length === 0);
  });

  // ---- R5, R6 ----

  const restore = (layout) => inList(`return chrome.runtime.sendMessage({type: 'restore-layout', layout: ${JSON.stringify(layout)}})`);

  await check('R5 a bad layout opens nothing', async () => {
    const before = (await tabIds()).length;
    const outcome = await restore({ version: 1, windows: [{ items: [
      { title: 'fine', url: `${base}/never` },
      { group: 'g', color: 'magenta', tabs: [] },
      { title: 'bad', url: 'file:///etc/hosts' },
    ] }] });
    equal(outcome.errors.length, 2);
    equal((await tabIds()).length, before);
  });

  await check('R5 restore rebuilds windows in order, moves open tabs in, skips placeholders, and save reads it back', async () => {
    const already = await inWorker("return (await chrome.tabs.query({})).find((t) => t.url.includes('/row-b')).id");
    const outcome = await restore({ version: 1, name: 't', windows: [{ items: [
      { title: 'pin', url: `${base}/l-pin`, pinned: true },
      { group: 'Reading', color: 'green', collapsed: false, tabs: [
        { title: 'ph', url: null, todo: 'why' },
        { title: 'stale title', url: `${base}/row-b?utm_medium=x` },
        { title: 'new', url: `${base}/l-new` },
      ] },
      { title: 'after', url: `${base}/l-after` },
      { group: 'only placeholders', color: 'red', tabs: [{ title: 'ph2', url: null }] },
    ] }] });
    equal(outcome.errors, []);
    equal(outcome.skipped.map((s) => s.title), ['ph', 'ph2']);
    equal([outcome.windows, outcome.opened, outcome.moved], [1, 3, 1]);
    const strip = await inWorker(`
      const moved = await chrome.tabs.get(${already});
      const tabs = (await chrome.tabs.query({windowId: moved.windowId})).sort((x, y) => x.index - y.index);
      const groups = await chrome.tabGroups.query({windowId: moved.windowId});
      return {
        urls: tabs.map((t) => (t.pendingUrl || t.url).replace(${JSON.stringify(base)}, '')),
        pinned: tabs.map((t) => t.pinned),
        grouped: tabs.map((t) => t.groupId !== -1),
        groups: groups.map((g) => [g.title, g.color]),
        movedId: moved.id,
      };`);
    equal(strip.urls, ['/l-pin', '/row-b', '/l-new', '/l-after']);
    equal(strip.pinned, [true, false, false, false]);
    equal(strip.grouped, [false, true, true, false]);
    equal(strip.groups, [['Reading', 'green']]);
    equal(strip.movedId, already, 'the open tab moved rather than a second copy opening');
    await until('rows', async () => (await rows()).includes('Page /l-after'));

    const saved = await inList(`
      const [{ buildLayout }] = await Promise.all([import('../lib/layouts.js')]);
      return buildLayout({ windows: await chrome.windows.getAll(), tabs: await chrome.tabs.query({}), groups: await chrome.tabGroups.query({}) });`);
    const win = saved.windows.find((w) => w.items.some((item) => item.group === 'Reading'));
    equal(win.items.map((item) => item.group ?? 'tab'), ['tab', 'Reading', 'tab']);
    ok(!JSON.stringify(saved).includes('chrome-extension:'), 'skips extension pages');
  });

  await check('R6 Copy puts the group on the clipboard; Open section reads it back as a group, moving what is open', async () => {
    await browser.send('Page.bringToFront', {}, list);
    await browser.send('Browser.grantPermissions', { origin: `chrome-extension://${sw.id}`, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
    await clickText('#lenses button', 'By tab group');
    await until('the group', async () => (await inList("return [...document.querySelectorAll('#sections h2')].map((n) => n.textContent)")).includes('Reading'));
    await clickText('#sections section button', 'Copy');
    const copied = await until('clipboard', async () => {
      const text = await inList('return navigator.clipboard.readText()');
      return text.startsWith('📂 Reading') ? text : null;
    });
    ok(copied.includes(`• Page /row-b — ${base}/row-b`), copied);

    const here = await inList('return (await chrome.tabs.getCurrent()).windowId');
    await inList(`await navigator.clipboard.writeText(${JSON.stringify(`Shared reading\n1. Moved in - ${base}/l-after\n- [Fresh](${base}/s-fresh)\n${base}/s-bare`)})`);
    await clickText('#open-section', 'Open section');
    const group = await until('the new group', async () => {
      const found = await inWorker(`return (await chrome.tabGroups.query({windowId: ${here}})).find((g) => g.title === 'Shared reading')`);
      return found ?? null;
    });
    const members = await inWorker(`return (await chrome.tabs.query({groupId: ${group.id}})).sort((x, y) => x.index - y.index).map((t) => (t.pendingUrl || t.url).replace(${JSON.stringify(base)}, ''))`);
    equal(members, ['/l-after', '/s-fresh', '/s-bare']);
    equal(await inWorker("return (await chrome.tabs.query({})).filter((t) => (t.pendingUrl || t.url).includes('/l-after')).length"), 1, 'moved, not opened twice');
    await clickText('#lenses button', 'By window');
  });

  await check('R6 undo of Open section: new tabs close and moved tabs go back', async () => {
    const after = await inWorker("const t = (await chrome.tabs.query({})).find((x) => x.url.includes('/l-after')); return t.id");
    await newestUndo();
    await until('the new tabs close', async () => (await inWorker("return (await chrome.tabs.query({})).filter((t) => /s-fresh|s-bare/.test(t.pendingUrl || t.url)).length")) === 0);
    await until('the moved tab goes home', async () => (await inWorker(`return (await chrome.tabs.get(${after})).windowId`)) !== homeWindow);
    equal(await failedToasts(), []);
  });

  await check('R6 undo of Open section when every tab was new', async () => {
    await inList(`await navigator.clipboard.writeText(${JSON.stringify(`All new\n${base}/n-one\n${base}/n-two`)})`);
    await clickText('#open-section', 'Open section');
    const newOnes = () => inWorker("return (await chrome.tabs.query({})).filter((t) => /n-one|n-two/.test(t.pendingUrl || t.url)).length");
    await until('opened', async () => (await newOnes()) === 2 && (await inWorker("return (await chrome.tabGroups.query({title: 'All new'})).length")) === 1);
    await until('its toast', () => inList("return [...document.querySelectorAll('.toast')].some((n) => n.textContent.startsWith('Opened All new'))"));
    await newestUndo();
    await until('closed', async () => (await newOnes()) === 0);
    await sleep(200);
    equal(await failedToasts(), []);
  });

  // ---- R7 ----

  await check('R7 Chromium starts the host from the installed manifest, and its socket is 0600', async () => {
    await until('the socket', () => existsSync(sock), 5000);
    equal(statSync(sock).mode & 0o777, 0o600);
  });

  await check('R7 front page: title, URL and selection, in milliseconds', async () => {
    const tab = await open('/front');
    const session = await browser.page(`${base}/front`);
    await browser.send('Page.bringToFront', {}, session);
    await until('load', () => inWorker(`return (await chrome.tabs.get(${tab})).status === 'complete'`));
    await browser.evalIn(session, "getSelection().selectAllChildren(document.getElementById('text'))");
    const { line, ms } = await askSocket(sock);
    const answer = JSON.parse(line);
    equal(answer.url, `${base}/front`);
    equal(answer.title, 'Page /front');
    equal(answer.selection, 'Some selectable text on /front');
    console.log(`      answered in ${ms.toFixed(1)} ms`);
  });

  await check('R7 a password field\'s selection is never read; a plain field\'s is', async () => {
    await open('/login');
    const session = await browser.page(`${base}/login`);
    await browser.send('Page.bringToFront', {}, session);
    await browser.evalIn(session, "(() => { const p = document.getElementById('pw'); p.focus(); p.select(); })()");
    equal(JSON.parse((await askSocket(sock)).line).selection, null);
    await browser.evalIn(session, "(() => { const n = document.getElementById('name'); n.focus(); n.select(); })()");
    equal(JSON.parse((await askSocket(sock)).line).selection, 'plain words');
  });

  await check('R7 fields masked another way are not read either: autocomplete, and CSS', async () => {
    const session = await browser.page(`${base}/login`);
    await browser.send('Page.bringToFront', {}, session);
    for (const field of ['auto', 'css']) {
      await browser.evalIn(session, `(() => { const f = document.getElementById('${field}'); f.focus(); f.select(); })()`);
      equal(JSON.parse((await askSocket(sock)).line).selection, null, field);
    }
  });

  await check('R7 a page that refuses scripts answers with no selection', async () => {
    const tab = await inWorker("return (await chrome.tabs.create({url: 'chrome://version/', active: true})).id");
    const answer = await until('that page in front', async () => {
      const now = JSON.parse((await askSocket(sock)).line);
      return now.url === 'chrome://version/' && now;
    });
    equal(answer.selection, null);
    await inWorker(`await chrome.tabs.remove(${tab})`);
  });

  await check('R7 place: the headings above the pointer, what it is on, and only the text on screen', async () => {
    const tab = await open('/place');
    const session = await browser.page(`${base}/place`);
    await browser.send('Page.bringToFront', {}, session);
    await until('load', () => inWorker(`return (await chrome.tabs.get(${tab})).status === 'complete'`));
    const placeNow = async () => JSON.parse((await askSocket(sock, '{"type":"place"}\n')).line).place;
    let nudge = 0;
    const place = await until('the pointer on the button', async () => {
      nudge = 1 - nudge;
      await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 30 + nudge, y: 430 }, session);
      const now = await placeNow();
      return now?.pointed?.id === 'go' && now;
    });
    equal(place.headings, [{ level: 1, text: 'Guide' }, { level: 2, text: 'Calls' }, { level: 3, text: 'Speak' }]);
    equal(place.pointed, { id: 'go', label: 'Start the call', role: null, tag: 'button', text: 'Go' });
    ok(place.visible.includes('first words'), 'the text on screen');
    ok(!place.visible.includes('unseen words'), 'nothing below the fold');
    equal(place.truncated, false);
    for (const secret of ['hunter2', 'typed words']) ok(!JSON.stringify(place).includes(secret), `never ${secret}`);
  });

  await check('R7 place: says which window it is, and refuses when the tab or the window changes during the read', async () => {
    const readPlace = async () => JSON.parse((await askSocket(sock, '{"type":"place"}\n')).line);
    await open('/place');
    const answer = await until('the answer', async () => {
      const now = await readPlace();
      return now.url === `${base}/place` && now;
    });
    const expected = await inWorker(`const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      const { left, top, width, height } = await chrome.windows.get(tab.windowId);
      return { incognito: tab.incognito, left, top, width, height };`);
    equal(answer.window, expected);
    equal(expected.incognito, false);

    // A hung page holds the read open for its whole limit, which leaves time to change what is in front.
    for (const [what, change] of [
      ['tab', "await chrome.tabs.create({ url: 'about:blank', active: true })"],
      ['window', 'return (await chrome.windows.create({ url: "about:blank", focused: true })).id'],
    ]) {
      const hung = await open(`/hang?${what}`);
      await untilHung(inWorker, hung);
      const reading = readPlace();
      await sleep(150);
      const extraWindow = await inWorker(change);
      equal(await reading, { error: 'the page in front changed during the read' }, what);
      if (extraWindow) await inWorker(`await chrome.windows.remove(${extraWindow})`);
      await inWorker(`await chrome.tabs.remove(${hung})`);
    }
  });

  await check('R7 place: a page that refuses scripts has none', async () => {
    const tab = await inWorker("return (await chrome.tabs.create({url: 'chrome://version/', active: true})).id");
    const answer = await until('that page in front', async () => {
      const now = JSON.parse((await askSocket(sock, '{"type":"place"}\n')).line);
      return now.url === 'chrome://version/' && now;
    });
    equal(answer.place, null);
    await inWorker(`await chrome.tabs.remove(${tab})`);
  });

  // Source: R7. A passage there twice is refused, since the page's box has only Send and adding never sends.
  await check('R7 comment: saved on the quote, the selection or the paragraph pointed at, and never sent', async () => {
    const tab = await open('/comments-new');
    const session = await browser.page(`${base}/comments-new`);
    sentComments.length = 0;
    await browser.send('Page.bringToFront', {}, session);
    await until('load', () => inWorker(`return (await chrome.tabs.get(${tab})).status === 'complete'`));
    const comment = async (request) => JSON.parse((await askSocket(sock, `${JSON.stringify({ type: 'comment', url: `${base}/comments-new#x`, ...request })}\n`)).line);
    const note = '<img src=x onerror="window.ran=1"> needs an example';

    ok(/not allowed/.test((await comment({ note })).error), 'nowhere until an origin is listed');
    writeFileSync(commentOrigins, JSON.stringify([base]));
    equal(await comment({ note, quote: 'first  bold\nwords' }), { ok: true, quote: 'first bold words' }, 'quoted');
    await browser.evalIn(session, "getSelection().selectAllChildren(document.querySelector('#one b'))");
    equal(await comment({ note: 'selected' }), { ok: true, quote: 'bold' }, 'selected');
    await browser.evalIn(session, 'getSelection().removeAllRanges()');
    let nudge = 0;
    await until('the pointer on the first paragraph', async () => {
      nudge = 1 - nudge;
      await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 30 + nudge, y: 20 }, session);
      return browser.evalIn(session, "document.getElementById('one').matches(':hover')");
    });
    equal(await comment({ note: 'pointed' }), { ok: true, quote: 'The first bold words' }, 'pointed at');
    const notes = () => browser.evalIn(session, "JSON.parse(localStorage.getItem('blogAnnotateBuffer')).map((c) => c.comment)");
    equal(await notes(), [note, 'selected', 'pointed']);

    ok(/2 times/.test((await comment({ note, quote: 'Twice said' })).error), 'an unclear quote is refused');
    await browser.evalIn(session, "getSelection().selectAllChildren(document.getElementById('two'))");
    ok(/2 times/.test((await comment({ note })).error), 'and so is a selection that is there twice');
    ok(/not on the page/.test((await comment({ note, quote: 'nowhere' })).error), 'a missing quote is refused');
    ok(/another page/.test((await comment({ note, url: `${base}/front` })).error), 'another page is refused');
    await browser.evalIn(session, "(() => { getSelection().selectAllChildren(document.getElementById('one')); document.dispatchEvent(new MouseEvent('mouseup')); })()");
    await until('the bubble', () => browser.evalIn(session, "document.getElementById('blog-annot-btn').style.display === 'block'"));
    await browser.evalIn(session, "(() => { document.getElementById('blog-annot-btn').click(); document.getElementById('blog-annot-text').value = 'half typed'; })()");
    ok(/already open/.test((await comment({ note, quote: 'first' })).error), 'a comment being typed is left alone');
    equal(await browser.evalIn(session, "document.getElementById('blog-annot-text').value"), 'half typed');
    equal([(await notes()).length, sentComments.length, ...await browser.evalIn(session, '[window.sent, window.ran ?? null]')], [3, 0, 0, null], 'saved, sent, sent from the box, script run');
    await inWorker(`await chrome.tabs.remove(${tab})`); // The next check looks for its own tab by the same address.
  });

  await check('R7 comment: a page without comments says so', async () => {
    await open('/front');
    const session = await browser.page(`${base}/front`);
    await browser.send('Page.bringToFront', {}, session);
    const { line } = await askSocket(sock, `${JSON.stringify({ type: 'comment', url: `${base}/front`, note: 'x' })}\n`);
    ok(/no comments/.test(JSON.parse(line).error), line);
  });

  const commentsPage = async (path) => {
    const tab = await open(path);
    const session = await browser.page(`${base}${path}`);
    await browser.send('Page.bringToFront', {}, session);
    await until('load', () => inWorker(`return (await chrome.tabs.get(${tab})).status === 'complete'`));
    const ask = async (action, request = {}) => JSON.parse((await askSocket(sock, `${JSON.stringify({ type: 'comments', action, url: `${base}${path}`, ...request })}\n`)).line);
    return { ask, evalIn: (code) => browser.evalIn(session, code) };
  };

  await check('R7 comments: a page with its own way in: add, list, edit, show, remove, chat, and send once', async () => {
    const { ask: act, evalIn } = await commentsPage('/comments-new');
    sentComments.length = 0;
    const note = '<img src=x onerror="window.ran=1">';
    equal(await act('list'), { ok: true, comments: [] });
    ok(/no comments to send/.test((await act('send')).error), 'nothing to send');
    equal(await act('add', { note, quote: 'first bold words' }), { ok: true, id: 'n1', quote: 'first bold words' });
    equal(await act('add', { note: 'to remove', quote: 'first' }), { ok: true, id: 'n2', quote: 'first' });
    equal((await act('edit', { id: 'n1', note: 'better' })), { ok: true, id: 'n1' });
    equal(await act('show', { id: 'n1' }), { ok: true, id: 'n1' });
    equal(await evalIn('window.shown'), 'n1');
    equal(await act('remove', { id: 'n2' }), { ok: true, id: 'n2' });
    ok(/no comment with that id/.test((await act('remove', { id: 'n2' })).error), 'gone');
    equal(await act('list'), { ok: true, comments: [{ id: 'n1', intent: 'note', note: 'better', quote: 'first bold words' }] });
    equal(await act('chat'), { ok: true, messages: [{ author: 'larry', text: 'Got <b>it</b>', time: 1 }] });
    equal(sentComments.length, 0, 'nothing sent before send');
    equal(await act('send'), { ok: true, count: 1 });
    equal(sentComments.map((list) => list.map((c) => c.comment)), [['better']], 'sent once');
    equal(await evalIn('window.ran ?? null'), null);
  });

  // What an older page keeps in its site's storage, one comment a note.
  const seed = (...notes) => `localStorage.setItem('blogAnnotateBuffer', ${JSON.stringify(JSON.stringify(notes.map((comment) => ({ ts: comment, quote: 'first', comment }))))})`;
  await check('R7 comments: an older page: list, and send by its button, the rest refused', async () => {
    const { ask: act, evalIn } = await commentsPage('/comments?older');
    sentComments.length = 0;
    await evalIn(seed('one'));
    const [comment, ...more] = (await act('list')).comments;
    equal([comment.quote, comment.note, more.length], ['first', 'one', 0]);
    for (const action of ['add', 'edit', 'remove', 'show', 'chat']) ok(/too old/.test((await act(action, { id: comment.id, note: 'x' })).error), action);
    equal([sentComments.length, await evalIn('window.sent')], [0, 0], 'nothing sent before send');
    equal(await act('send'), { ok: true, count: 1 });
    equal(sentComments.length, 1, 'sent once');
    await evalIn(seed('two'));
    await evalIn("document.getElementById('blog-annot-pill').insertAdjacentHTML('beforeend', '<button id=blog-annot-connect></button>')");
    ok(/too old/.test((await act('send')).error), 'not where the page might ask or use another service');
    equal(sentComments.length, 1);
  });

  await check('R7 comments: an older page that would send an earlier comment is not switched on', async () => {
    const { ask: act, evalIn } = await commentsPage('/comments?waiting');
    await evalIn("localStorage.setItem('blogAnnotateBuffer', JSON.stringify([{ ts: 'c0', quote: 'q', comment: 'earlier', toChat: true }]))");
    ok(/waiting to be sent/.test((await act('send')).error), 'refused');
    equal(await evalIn('window.blogAnnotate.enabled()'), false);
  });

  await check('R7 comments: a failed send says why and keeps them; a silent one is unknown and sent once', async () => {
    // Shorter than in real use, whose 30 s test/comments-limit.test.js covers, but long enough for a refusal to arrive first.
    await inWorker('await chrome.storage.local.set({settings: {commentSendTimeoutMs: 3000}})');
    for (const [path, error] of [['/comments?broken', /^the page could not send the comments \(status 503\)$/], ['/comments-new?broken', /^the page could not send the comments \(status 503\)$/], ['/comments-new?silent', /^outcome unknown/]]) {
      const { ask: act, evalIn } = await commentsPage(path);
      await evalIn(seed('x'));
      sentComments.length = 0;
      const answer = await act('send');
      ok(error.test(answer.error), `${path}: ${JSON.stringify(answer)}`);
      equal([sentComments.length, (await act('list')).comments.length], [1, 1], path);
    }
    await inWorker("await chrome.storage.local.remove('settings')");
  });

  await check('R11 the right-click entry puts the comment tool into a strict page, sends once through the host, and takes it away', async () => {
    const chats = [];
    const chat = http.createServer((req, res) => {
      let posted = '';
      req.on('data', (chunk) => { posted += chunk; });
      req.on('end', () => {
        chats.push({ method: req.method, url: req.url, body: posted && JSON.parse(posted) });
        res.end(JSON.stringify({ ok: true, messages: [], receipts: {} }));
      });
    });
    await alone();
    await new Promise((done) => chat.listen(0, '127.0.0.1', done));
    try {
      writeFileSync(chatConfig, JSON.stringify({ url: `http://127.0.0.1:${chat.address().port}`, token: 'stand-in' }), { mode: 0o600 });
      const tab = await open('/csp-comment?session=tok3n');
      const session = await browser.page(`${base}/csp-comment?session=tok3n`);
      await until('the page', () => inWorker(`return (await chrome.tabs.get(${tab})).status === 'complete'`));
      const choose = () => inWorker(`chrome.contextMenus.onClicked.dispatch({ menuItemId: 'comment-page' }, await chrome.tabs.get(${tab}))`);
      const host = () => browser.evalIn(session, "Boolean(document.getElementById('browser-tab-helper-comments'))");
      // The tool's root is closed to the page, so this looks from the extension's own script world.
      const inTool = (what) => inWorker(`return (await chrome.scripting.executeScript({ target: { tabId: ${tab} }, args: [${JSON.stringify(what)}], func: ([id, get]) => {
        const node = window.annotateRoot?.querySelector('#' + id);
        if (!node) return null;
        const box = node.getBoundingClientRect();
        return get === 'at' ? (box.width ? { x: box.x + box.width / 2, y: box.y + box.height / 2 } : null) : node.value;
      } }))[0].result`);
      const click = async (id) => {
        const { x, y } = await until(id, () => inTool([id, 'at']));
        for (const type of ['mousePressed', 'mouseReleased']) await browser.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, session);
      };

      const siteKeeps = await browser.evalIn(session, 'localStorage.length'); // From the earlier checks on this site.
      writeFileSync(commentBlock, '["work.example"');
      await choose();
      await until('the set-up words', () => inWorker("return Boolean((await chrome.storage.session.get('commentSetup')).commentSetup)"));
      equal(await host(), false, 'nothing with a broken block list');

      writeFileSync(commentBlock, JSON.stringify(['127.0.0.1']));
      await choose();
      await sleep(500);
      equal(await host(), false, 'nothing on a blocked site');

      // Source: the request that comments need no block list, since only a press starts them. All that follows goes without one.
      rmSync(commentBlock);
      await browser.send('Page.bringToFront', {}, session);
      await choose();
      await until('the tool', host);
      await browser.evalIn(session, "getSelection().selectAllChildren(document.getElementById('text'))");
      await click('blog-annot-btn');
      await until('the note box', async () => (await inTool(['blog-annot-text', 'value'])) !== null);
      await browser.send('Input.insertText', { text: 'needs an example' }, session);
      equal(await inTool(['blog-annot-text', 'value']), 'needs an example');
      // Vimium and its like leave the keys alone where the element in focus can be written in. They keep Escape, and take the
      // focus away instead. A page that does the same stands in for them.
      const looksWritable = () => browser.evalIn(session, 'document.activeElement.isContentEditable');
      const boxShown = async () => Boolean(await inTool(['blog-annot-text', 'at']));
      equal(await looksWritable(), true, 'such an extension sees a text field');
      // The tool takes a loss of focus for the mouse's until the timer of the click above has run. This one runs after it.
      await browser.evalIn(session, 'new Promise((done) => setTimeout(done))');
      await browser.evalIn(session, 'document.activeElement.blur()');
      await until('the box closes at that Escape', async () => !(await boxShown()));
      equal(await looksWritable(), false, 'and has its keys back');
      await browser.evalIn(session, "getSelection().selectAllChildren(document.getElementById('text'))");
      await inWorker(`chrome.contextMenus.onClicked.dispatch({ menuItemId: 'comment-selection' }, await chrome.tabs.get(${tab}))`);
      await until('the box opens again from the entry on selected text', boxShown);
      equal(await inTool(['blog-annot-text', 'value']), 'needs an example', 'with its words');
      equal(await browser.evalIn(session, "[document.documentElement.outerHTML.includes('needs an example'), localStorage.length, typeof window.blogAnnotate, typeof window.annotateTransport]"),
        [false, siteKeeps, 'undefined', 'undefined'], 'what the page can look up');
      equal(chats.filter(({ url }) => url !== '/larry/status'), [], 'nothing before Send');
      await click('blog-annot-send-one');
      await until('the comment', () => chats.some(({ method }) => method === 'POST'));
      await sleep(300);
      const [{ body }, ...more] = chats.filter(({ method }) => method === 'POST');
      equal(more, [], 'sent once');
      equal([body.page_url, body.text.includes('needs an example')], [`${base}/csp-comment`, true]);
      ok(!JSON.stringify(chats).includes('tok3n'), 'no token');

      await choose();
      await until('the tool goes', async () => !(await host()));
    } finally {
      chat.closeAllConnections();
      chat.close();
    }
  });

  /** A stand-in for the chat's server, set up for the host, with a block list. */
  const startChat = async () => {
    const got = [];
    let status = { state: 'idle', queued: 0, why: 'idle' };
    const server = http.createServer((req, res) => {
      let posted = '';
      req.on('data', (chunk) => { posted += chunk; });
      req.on('end', () => {
        got.push({ url: req.url, body: posted && JSON.parse(posted) });
        res.end(JSON.stringify({ ok: true, ...(req.url === '/larry/status' ? status : { messages: [], receipts: {} }) }));
      });
    });
    await alone();
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    writeFileSync(chatConfig, JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, token: 'stand-in' }), { mode: 0o600 });
    writeFileSync(commentBlock, JSON.stringify(['work.example']));
    const messages = () => got.filter(({ body }) => body).map(({ body }) => body);
    const lastRead = () => got.findLast(({ url }) => url.startsWith('/page-chat?'));
    return {
      got, messages,
      larry: (how) => { status = how; },
      nextMessage: async (act) => {
        const before = messages().length;
        await act();
        await until('the message', () => messages().length > before);
        return messages().at(-1);
      },
      isOn: (address, how) => until(`the chat of ${address}, ${how}`, () => lastRead() && new URL(lastRead().url, 'http://x').searchParams.get('page') === address),
      stop: () => { server.closeAllConnections(); server.close(); },
    };
  };
  /** The comment tool on the page in this tab, and what a person does there. */
  const putToolOn = async (tab, session) => {
    await until('the page', () => inWorker(`return (await chrome.tabs.get(${tab})).status === 'complete'`));
    await browser.send('Page.bringToFront', {}, session);
    await inWorker(`chrome.contextMenus.onClicked.dispatch({ menuItemId: 'comment-page' }, await chrome.tabs.get(${tab}))`);
    const inTool = (what) => inWorker(`return (await chrome.scripting.executeScript({ target: { tabId: ${tab} }, args: [${JSON.stringify(what)}], func: ([css, value]) => {
      const node = window.annotateRoot?.querySelector(css);
      if (!node?.getClientRects().length) return false;
      if (value === 'click') node.click();
      else if (value) node.value = value.words;
      return node.textContent || true;
    } }))[0].result`);
    const clickTool = (css) => until(css, () => inTool([css, 'click']));
    const clickInMenu = async (css) => { await clickTool('#blog-annot-more'); await clickTool(css); };
    const click = async (css) => {
      const { x, y } = await browser.evalIn(session, `(() => { const { x, y } = document.querySelector(${JSON.stringify(css)}).getBoundingClientRect(); return { x: x + 5, y: y + 5 }; })()`);
      for (const type of ['mousePressed', 'mouseReleased']) await browser.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, session);
    };
    /** Highlights all the words of an element and comments on them, ending with Send. */
    const comment = async (css, words) => {
      await browser.evalIn(session, `{ const words = document.querySelector(${JSON.stringify(css)}); words.scrollIntoView({ block: 'center' }); getSelection().selectAllChildren(words); document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })); }`);
      await clickTool('#blog-annot-btn');
      await until('the note box', () => inTool(['#blog-annot-text', { words }]));
      await clickTool('#blog-annot-send-one');
    };
    await until('the tool', () => inTool(['#blog-annot-more']));
    return { tab, session, inTool, clickTool, clickInMenu, click, comment };
  };
  const openWithTool = async (url, first = '') => {
    const tab = await inWorker(`return (await chrome.tabs.create({ url: '${url}' })).id`);
    const session = await browser.page(url);
    await until('the page', () => inWorker(`return (await chrome.tabs.get(${tab})).status === 'complete'`));
    await browser.evalIn(session, first);
    return putToolOn(tab, session);
  };

  // Source: Larry's request that the bar shrinks to icons, and that its dot shows how Larry really is.
  await check('R11 the bar is one icon whose dot says how Larry is, asked without a word about the page', async () => {
    const chat = await startChat();
    try {
      const { inTool, clickTool } = await openWithTool(`${base}/csp-comment?dot=tok3n`);
      const says = (words) => until(words, async () => (await inTool(['#blog-annot-larry-says'])) === words);
      equal([await inTool(['#blog-annot-chat-toggle']), await inTool(['#blog-annot-talk'])], [false, false], 'Chat and Talk are in the menu');
      await clickTool('#blog-annot-more');
      await says('Larry: idle, ready');
      chat.larry({ state: 'busy', queued: 2, why: 'working' });
      await clickTool('#blog-annot-check');
      await says('Larry: busy, 2 queued');
      chat.larry({ state: 'down', queued: null, why: 'no agent pane' });
      await clickTool('#blog-annot-check');
      await says('Larry: down (no agent pane)');
      equal([...new Set(chat.got.map(({ url, body }) => `${url} ${body}`))], ['/larry/status '], 'and nothing else left');
    } finally {
      chat.stop();
    }
  });

  // Source: Igor's request that a comment made in The Old Reader says which article it is about.
  await check('R11 in The Old Reader a comment and the chat belong to the article being read, however it was reached', async () => {
    const chat = await startChat();
    const reader = `http://theoldreader.com:${new URL(base).port}`;
    const chatIsOn = (id, how) => chat.isOn(`${reader}/posts/${id}`, how);
    try {
      const { session, clickInMenu, click, comment: write } = await openWithTool(`${reader}/feeds/52a1b2c3`);
      const comment = (css, words) => chat.nextMessage(() => write(css, words));
      const second = await comment('#post5f02 .content-body p', 'is it?');
      equal([second.page_url, second.title], [`${reader}/posts/5f02`, 'Why bread & butter work · The Bread Letter']);
      ok(second.text.startsWith('"A cool rise gives flavour." — is it?\n'), second.text);
      ok(second.text.endsWith('\nArticle: https://bread.example/butter'), second.text);

      await clickInMenu('#blog-annot-chat-toggle');
      await chatIsOn('5f02', 'where the comment was made');
      const third = await comment('#post5f03 .content-body p', 'and this');
      equal([third.page_url, third.title], [`${reader}/posts/5f03`, 'Salt · Kitchen notes'], 'the article has its feed\'s name on it');
      await chatIsOn('5f03', 'after a comment there');

      // A thread is read only once something was sent to it.
      await comment('#post5f01 .content-body p', 'and the first');
      await chatIsOn('5f01', 'after a comment there');
      await browser.evalIn(session, "getSelection().removeAllRanges(); document.querySelector('.slide').scrollTop = document.querySelector('#post5f03').offsetTop + 50");
      await chatIsOn('5f03', 'scrolled to');
      await browser.evalIn(session, "document.querySelector('.slide').scrollTop = 0");
      await chatIsOn('5f01', 'scrolled to');
      await click('#post5f02 .content-body');
      await chatIsOn('5f02', 'clicked');
      // The one clicked is still in the window after each of these, below the pane's edge or behind it.
      await browser.evalIn(session, "document.querySelector('.slide').scrollTop = document.querySelector('#post5f02').offsetTop");
      await browser.evalIn(session, 'document.activeElement.blur()');
      await press(session, 'k');
      await chatIsOn('5f01', 'back with k');
      await press(session, 'j');
      await chatIsOn('5f02', 'on with j');
      await press(session, 'j');
      await chatIsOn('5f03', 'on with j again');

      // One is open, and the title above it is the one a quarter of the way down.
      const list = await openWithTool(`${reader}/feeds/52a1b2c4?list`, "document.querySelector('#post5f02 [data-list-toggle]').click(); document.querySelector('.slide').scrollTop = 0");
      await list.clickInMenu('#blog-annot-chat-toggle');
      await chatIsOn('5f02', 'open in the list');
      await list.click('#post5f01 [data-list-toggle]');
      await chatIsOn('5f01', 'opened in the list');
      ok(!JSON.stringify(chat.got).includes('tok3n'), 'nothing private from the links');
    } finally {
      chat.stop();
    }
  });

  // Source: Igor's request that the address of a reader's article is kept with a comment not sent, so that one sent after a
  // reload has it and is still held against the block list.
  await check('R11 a comment that could not go from The Old Reader has its article\'s address after a reload too, and so has the block list', async () => {
    const chat = await startChat();
    const reader = `http://theoldreader.com:${new URL(base).port}`;
    try {
      const { tab, session, comment, inTool } = await openWithTool(`${reader}/feeds/52a1b2c5`);
      writeFileSync(commentBlock, JSON.stringify(['bread.example']));
      await comment('#post5f02 .content-body p', 'for later');
      await until('it is kept', () => inWorker("return JSON.stringify(await chrome.storage.local.get(null)).includes('for later')"));
      equal(await inTool(['#blog-annot-text']), false, 'the box is closed');
      await until('it says it did not go', async () => /Not sent/.test(await inTool(['#blog-annot-report'])));
      // While a word is on its way to storage the browser asks before the page goes, and that question has no one to answer it here.
      await until('all of it is stored', () => browser.evalIn(session, "dispatchEvent(new Event('beforeunload', { cancelable: true }))"));

      // The article's own page in the reader, where nothing says where the article came from.
      await browser.send('Page.navigate', { url: `${reader}/posts/5f02` }, session);
      await until('its page', () => browser.evalIn(session, "location.pathname === '/posts/5f02' && !document.querySelector('.post')"));
      const { clickTool, clickInMenu } = await putToolOn(tab, session);
      await clickInMenu('#blog-annot-open');
      await clickTool('[data-retry]');
      await until('it says why not', async () => /block list/.test(JSON.stringify(await inTool(['#blog-annot-modal']))));
      equal(chat.messages(), [], 'nothing about an article from a blocked site');
      writeFileSync(commentBlock, JSON.stringify(['work.example']));
      const { page_url, text } = await chat.nextMessage(() => clickTool('[data-retry]'));
      equal(page_url, `${reader}/posts/5f02`);
      ok(text.endsWith('\nArticle: https://bread.example/butter'), text);
      await until('nothing of it stays', () => inWorker("return !JSON.stringify(await chrome.storage.local.get(null)).includes('bread.example')"));
    } finally {
      chat.stop();
    }
  });

  // Source: Igor's "And then do special case handling for X if required", to say which post he is on.
  await check('R11 on X a comment and the chat belong to the post, in a list and on a post\'s own page', async () => {
    const chat = await startChat();
    const x = `http://x.com:${new URL(base).port}`;
    try {
      const list = await openWithTool(`${x}/ada`);
      const comment = (css, words) => chat.nextMessage(() => list.comment(css, words));
      const second = await comment('#p102 [lang]', 'is it?');
      equal([second.page_url, second.title], [`${x}/ada/status/102`, 'It is more than that. · @ada']);
      ok(second.text.startsWith('"It is more than that." — is it?\n'), second.text);
      const bio = await comment('#bio', 'me too');
      equal([bio.page_url, bio.title], [`${x}/ada`, 'Ada (@ada) / X'], 'words above the posts are about the page');
      equal((await comment('#ad [lang]', 'no')).page_url, `${x}/ada`, 'an ad is no post');
      await comment('#p103 [lang]', 'here');
      await comment('#p104 [lang]', 'there');

      await list.clickInMenu('#blog-annot-chat-toggle');
      await chat.isOn(`${x}/ada/status/104`, 'where the last comment was made');
      await browser.evalIn(list.session, 'getSelection().removeAllRanges(); scrollTo(0, 0)');
      await chat.isOn(`${x}/ada`, 'at the top, with the first post low in the window');
      await browser.evalIn(list.session, "scrollTo(0, document.querySelector('#p102').offsetTop - 60)");
      await chat.isOn(`${x}/ada/status/102`, 'scrolled to');
      // Its own keys give a post the focus. This one is too short to reach the line a quarter of the way down.
      await browser.evalIn(list.session, "scrollTo(0, document.querySelector('#p103').offsetTop - 60); document.querySelector('#p103').focus({ preventScroll: true })");
      await chat.isOn(`${x}/ada/status/103`, 'in focus');
      // X goes from a list to a post without loading a page, and the post in focus may still be there.
      await browser.evalIn(list.session, "history.pushState(null, '', '/ada/status/102'); document.querySelector('#p101').remove()");
      await chat.isOn(`${x}/ada/status/102`, 'on its own page, without a load');

      const own = await openWithTool(`${x}/ada/status/102/photo/1`);
      const commentThere = (css, words) => chat.nextMessage(() => own.comment(css, words));
      equal((await commentThere('article article [lang]', 'says who?')).page_url, `${x}/ada/status/102`, 'a quoted post belongs to the one that quotes it');
      const reply = await commentThere('#p401 [lang]', 'yes');
      equal([reply.page_url, reply.title], [`${x}/cy/status/401`, 'Water too. · @cy']);
    } finally {
      chat.stop();
    }
  });

  await check('R11 Talk records with the extension\'s own microphone, keeps it at Stop, and sends it once at Send', async () => {
    const chats = [];
    const chat = http.createServer((req, res) => {
      let posted = '';
      req.on('data', (chunk) => { posted += chunk; });
      req.on('end', () => {
        chats.push({ method: req.method, url: req.url, body: posted && JSON.parse(posted) });
        res.end(JSON.stringify({ ok: true, messages: [], receipts: {} }));
      });
    });
    await alone();
    await new Promise((done) => chat.listen(0, '127.0.0.1', done));
    try {
      writeFileSync(chatConfig, JSON.stringify({ url: `http://127.0.0.1:${chat.address().port}`, token: 'stand-in' }), { mode: 0o600 });
      writeFileSync(commentBlock, JSON.stringify(['work.example']));
      const tab = await open('/csp-comment?talk=tok3n');
      const session = await browser.page(`${base}/csp-comment?talk=tok3n`);
      await until('the page', () => inWorker(`return (await chrome.tabs.get(${tab})).status === 'complete'`));
      await inWorker(`chrome.contextMenus.onClicked.dispatch({ menuItemId: 'comment-page' }, await chrome.tabs.get(${tab}))`);
      const { inTool, press, pressInMenu } = toolIn(tab);
      // Source: "Can we always be running that hidden website?", with the microphone opened by the press and not before.
      const recorderPage = () => [...browser.targets.values()].find(({ url }) => url.endsWith('/src/page/recorder.html'));
      const first = await until('the recorder is open before any press', recorderPage);
      await inWorker('await chrome.offscreen.closeDocument()');
      await until('it is closed', () => !recorderPage());
      await inWorker("chrome.alarms.onAlarm.dispatch({ name: 'tick' })");
      const again = await until('the next tick opens it again', recorderPage);
      ok(again.targetId !== first.targetId, 'a new one');
      const inRecorder = await browser.attach(again.targetId);
      await until('its script', () => browser.evalIn(inRecorder, "document.readyState === 'complete'"));
      await browser.evalIn(inRecorder, `(() => {
        window.steps = [];
        const { mediaDevices } = navigator;
        const open = mediaDevices.getUserMedia.bind(mediaDevices);
        mediaDevices.getUserMedia = async (what) => { const stream = await open(what); steps.push('microphone'); return stream; };
        const { start } = MediaRecorder.prototype;
        MediaRecorder.prototype.start = function (...args) { steps.push('recording'); return start.apply(this, args); };
        const { createAnalyser } = AudioContext.prototype;
        AudioContext.prototype.createAnalyser = function () { steps.push('meter'); return createAnalyser.call(this); };
      })()`);
      const micTabs = () => inWorker("return (await chrome.tabs.query({ url: chrome.runtime.getURL('src/page/mic.html') })).map(({ id }) => id)");

      await pressInMenu('#blog-annot-talk');
      const [asking] = await until('the tab that asks for the microphone', async () => { const ids = await micTabs(); return ids.length && ids; });
      await browser.send('Browser.grantPermissions', { origin: await inWorker("return chrome.runtime.getURL('').slice(0, -1)"), permissions: ['audioCapture'] });
      await inWorker(`await chrome.tabs.remove(${asking})`);
      await browser.send('Page.bringToFront', {}, session);
      ok(/Allow the microphone/.test(await until('the tool says so', () => inTool('[role=alert]', 'text'))));
      // Source: the request that the tool's text selects and copies like any other.
      await doubleClick(tab, session, '[role=alert]', 'microphone');
      equal((await browser.evalIn(session, 'getSelection().toString()')).trim(), 'microphone', 'a double click selects a word of what the tool says');
      await press('#blog-annot-more');
      await until('Talk again', async () => (await inTool('#blog-annot-talk', 'text')) === 'Talk');
      equal(await browser.evalIn(inRecorder, 'steps'), [], 'the microphone has not been opened');
      // Source: the rule that an update never interrupts a recording. The reload waits while this says yes.
      const isInUse = () => inWorker(`return (await chrome.scripting.executeScript({ target: { tabId: ${tab} }, func: () => globalThis.browserTabHelperComments.isInUse() }))[0].result`);
      equal(await isInUse(), false, 'in use before Talk');

      await press('#blog-annot-talk');
      await until('sound on the bar', async () => (await inTool('.bat-level i', 'width')) > 1);
      equal(await browser.evalIn(inRecorder, 'steps'), ['microphone', 'recording', 'meter'], 'recording waits for the microphone only');
      const { x, y } = await browser.evalIn(session, "(() => { const box = document.getElementById('text').getBoundingClientRect(); return { x: box.x + 20, y: box.y + 8 }; })()");
      for (const dx of [0, 5]) await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x + dx, y }, session);
      await sleep(1300);
      equal(await isInUse(), true, 'in use while recording');
      await press('.bat-stop');
      ok(/Recorded, not sent/.test(await until('it is kept', async () => { const said = await inTool('.bat-said', 'text'); return /not sent/.test(said) && said; })));
      equal(chats.filter(({ url }) => url !== '/larry/status'), [], 'nothing before Send');
      equal(await isInUse(), true, 'in use with a recording not sent');
      equal(await browser.evalIn(session, "navigator.permissions.query({ name: 'microphone' }).then(({ state }) => state)"), 'prompt', 'the site has been given no microphone');

      await press('.bat-send');
      await until('the recording', () => chats.some(({ url }) => url === '/point-review'));
      await until('the box goes', async () => !(await inTool('#blog-annot-talkbox', 'text')));
      equal(await isInUse(), false, 'in use after Send');
      const [{ body }, ...more] = chats.filter(({ url }) => url === '/point-review');
      equal(more, [], 'sent once');
      equal([body.page_url, body.mime.startsWith('audio/webm'), body.audio.startsWith('GkXf'), body.duration_ms > 1000], [`${base}/csp-comment`, true, true, true]);
      equal([body.targets.length > 0, body.targets.every((target) => !('id' in target)), body.trace.length > 0], [true, true, true], JSON.stringify(body.targets));
      ok(!JSON.stringify(chats).includes('tok3n'), 'no token');
    } finally {
      chat.closeAllConnections();
      chat.close();
    }
  });

  // Source: the request that the extension's page chat shows the blog's question cards (blog pull request 1256).
  await check('R11 the chat shows messages without cards, cards once the server sends them, and a follow-up stays on its card', async () => {
    const posts = [];
    const thread = structuredClone(CARDS_ANSWER);
    let sendsCards = false;
    const chat = http.createServer((req, res) => {
      let posted = '';
      req.on('data', (chunk) => { posted += chunk; });
      req.on('end', () => {
        const { cards, ...plain } = thread;
        if (req.method !== 'POST') {
          const after = new URL(req.url, 'http://x').searchParams.get('after');
          const messages = thread.messages.slice(thread.messages.findIndex(({ id }) => id === after) + 1);
          res.end(JSON.stringify({ ...plain, messages, ...(sendsCards && { cards }) }));
          return;
        }
        const body = JSON.parse(posted);
        posts.push(body);
        const message = { id: body.id, ts: new Date().toISOString(), who: 'igor', text: body.text };
        thread.messages.push(message);
        const about = cards.find(({ rows }) => rows.includes(body.reply_to));
        if (about) {
          about.rows.push(body.id);
          about.more = [...about.more ?? [], { id: body.id, words: body.text }];
        } else cards.push({ id: body.id, title: body.text, state: 'sent', says: 'Sent', rows: [body.id] });
        res.end(JSON.stringify({ ok: true, messages: [message] }));
      });
    });
    await alone();
    await new Promise((done) => chat.listen(0, '127.0.0.1', done));
    try {
      writeFileSync(chatConfig, JSON.stringify({ url: `http://127.0.0.1:${chat.address().port}`, token: 'stand-in' }), { mode: 0o600 });
      writeFileSync(commentBlock, JSON.stringify(['work.example']));
      const tab = await open('/csp-cards');
      const session = await browser.page(`${base}/csp-cards`);
      await until('the page', () => inWorker(`return (await chrome.tabs.get(${tab})).status === 'complete'`));
      await browser.send('Page.bringToFront', {}, session);
      await inWorker(`chrome.contextMenus.onClicked.dispatch({ menuItemId: 'comment-page' }, await chrome.tabs.get(${tab}))`);
      const { inTool, press, pressInMenu } = toolIn(tab);
      const say = async (text) => {
        await browser.send('Input.insertText', { text }, session);
        await press('#blog-annot-chat-send');
        await until(text, () => posts.some((post) => post.text === text));
      };

      await pressInMenu('#blog-annot-chat-toggle');
      await say('Is it on every page?');
      const messages = await until('the messages', async () => { const said = await inTool('.bac-msg', 'texts'); return said.length === 6 && said; });
      ok(messages[1].includes('Every script and style'), messages[1]);
      equal(await inTool('.baq', 'texts'), [], 'no card without cards');

      sendsCards = true;
      const titles = ["What does this page's policy block?", 'Who set it?', 'Is it on every page?'];
      await until('the cards', async () => (await inTool('.baq', 'texts')).length === 3, 15_000);
      equal(await inTool('.baq-title', 'texts'), titles);
      equal(await inTool('.baq-answer', 'texts'), ['Every script and style the page asks for.'], 'the short answer');
      equal(await inTool('.baq-then > div', 'texts'), ['You: Does it stop the extension too?', "Larry: No. Extensions run outside the page's policy."], 'follow-ups inside');

      await press('.baq-ask');
      await say('And its frames?');
      await until('the follow-up on its card', async () => (await inTool('.baq:first-child .baq-then > div', 'texts')).at(-1) === 'You: And its frames?', 15_000);
      equal(await inTool('.baq-title', 'texts'), titles, 'no card of its own');
      equal(posts.map(({ text, reply_to }) => [text, reply_to ?? null]), [['Is it on every page?', null], ['And its frames?', 'pc-policy01']]);

      // Source: the request that the tool's text selects and copies like any other.
      await doubleClick(tab, session, '.baq-answer', 'script');
      equal((await browser.evalIn(session, 'getSelection().toString()')).trim(), 'script', 'a double click selects a word of an answer');
    } finally {
      chat.closeAllConnections();
      chat.close();
    }
  });

  await check('R11 a page with a password field gets no tool, and one that gets the field later sends nothing and keeps the words', async () => {
    const chats = [];
    const chat = http.createServer((req, res) => {
      if (req.url !== '/larry/status') chats.push(`${req.method} ${req.url}`);
      req.resume();
      res.end(JSON.stringify({ ok: true, messages: [], receipts: {} }));
    });
    await alone();
    await new Promise((done) => chat.listen(0, '127.0.0.1', done));
    try {
      writeFileSync(chatConfig, JSON.stringify({ url: `http://127.0.0.1:${chat.address().port}`, token: 'stand-in' }), { mode: 0o600 });
      writeFileSync(commentBlock, JSON.stringify(['work.example']));
      const visit = async (path) => {
        const tab = await open(path);
        const session = await browser.page(`${base}${path}`);
        await until('the page', () => inWorker(`return (await chrome.tabs.get(${tab})).status === 'complete'`));
        await browser.send('Page.bringToFront', {}, session);
        const inTool = (what) => inWorker(`return (await chrome.scripting.executeScript({ target: { tabId: ${tab} }, args: [${JSON.stringify(what)}], func: ([css, get]) => {
          if (get === 'text') return window.annotateRoot?.querySelector(css)?.textContent ?? null;
          const node = window.annotateRoot?.querySelector(css);
          const box = node?.getBoundingClientRect();
          return get === 'at' ? (box?.width ? { x: box.x + box.width / 2, y: box.y + box.height / 2 } : null) : node?.value ?? null;
        } }))[0].result`);
        return {
          session, inTool,
          choose: () => inWorker(`chrome.contextMenus.onClicked.dispatch({ menuItemId: 'comment-page' }, await chrome.tabs.get(${tab}))`),
          title: () => inWorker(`return chrome.action.getTitle({ tabId: ${tab} })`),
          there: () => browser.evalIn(session, "Boolean(document.getElementById('browser-tab-helper-comments'))"),
          touched: () => inWorker(`return (await chrome.scripting.executeScript({ target: { tabId: ${tab} }, func: () => 'browserTabHelperComments' in globalThis }))[0].result`),
          click: async (css) => {
            const { x, y } = await until(css, () => inTool([css, 'at']));
            for (const type of ['mousePressed', 'mouseReleased']) await browser.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, session);
          },
        };
      };
      for (const kind of ['plain', 'hidden', 'root', 'frame', 'elsewhere', 'nested', 'written', 'sandbox']) {
        const page = await visit(`/pw-${kind}`);
        await page.choose();
        await until(`${kind}: why`, async () => /password field/.test(await page.title()));
        equal([await page.there(), await page.touched()], [false, false], `${kind}: nothing put in`);
      }

      const page = await visit('/pw-none');
      const write = async () => {
        await browser.evalIn(page.session, "getSelection().selectAllChildren(document.getElementById('text'))");
        await page.click('#blog-annot-btn');
        await until('the note box', async () => (await page.inTool(['#blog-annot-text', 'value'])) !== null);
      };
      await page.choose();
      await until('the tool', page.there);
      await write();
      await browser.send('Input.insertText', { text: 'my careful words' }, page.session);
      await browser.evalIn(page.session, "document.body.insertAdjacentHTML('beforeend', '<form id=login hidden><input type=password></form>')");
      await page.click('#blog-annot-send-one');
      await until('the tool goes', async () => !(await page.there()));
      ok(/password field.*kept/.test(await page.inTool(['[role=alert]', 'text'])), 'the notice says why');
      ok(/password field/.test(await page.title()), 'and the icon');
      await page.choose();
      await sleep(500);
      equal([await page.there(), chats], [false, []], 'no tool while it is there, and nothing sent');
      await browser.evalIn(page.session, "document.getElementById('login').remove()");
      await page.choose();
      await until('the tool again', page.there);
      const kept = await inWorker("return JSON.stringify(await chrome.storage.local.get(null)).includes('my careful words')");
      equal(kept, true, 'the words are kept');
      for (const css of ['#blog-annot-more', '#blog-annot-open', '[data-retry]']) await page.click(css);
      await until('the comment, once asked again', () => chats.some((line) => line.startsWith('POST')));
      await page.choose();
      await until('the tool goes at a press', async () => !(await page.there()));
    } finally {
      chat.closeAllConnections();
      chat.close();
    }
  });

  // Source: "if I have something selected and then I click on it, it pops up the dialog to edit".
  await check('R11 a click on the selected words opens the note box on them; other clicks, and a page with its own tool, are left alone', async () => {
    const chat = await startChat();
    try {
      const tab = await open('/garden');
      const session = await browser.page(`${base}/garden`);
      await until('the page', () => inWorker(`return (await chrome.tabs.get(${tab})).status === 'complete'`));
      await browser.send('Page.bringToFront', {}, session);
      const page = (code) => browser.evalIn(session, code);
      const there = () => page("Boolean(document.getElementById('browser-tab-helper-comments'))");
      const box = () => inWorker(`return (await chrome.scripting.executeScript({ target: { tabId: ${tab} }, func: () => {
        const note = window.annotateRoot?.querySelector('#blog-annot-text');
        return note?.getClientRects().length ? note.closest('#blog-annot-card').querySelector('blockquote').textContent : null;
      } }))[0].result`);
      const select = (css) => page(`getSelection().selectAllChildren(document.querySelector('${css}'))`);
      const selected = () => page('getSelection().toString()');
      const mouse = (type, { x, y }, clickCount = 1) => browser.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount }, session);
      const at = (css, dx = 60) => page(`(() => { const { x, y } = document.querySelector('${css}').getClientRects()[0]; return { x: x + ${dx}, y: y + 12 }; })()`);
      const clickAt = async (spot, times = 1) => {
        for (let n = 1; n <= times; n++) for (const type of ['mousePressed', 'mouseReleased']) await mouse(type, spot, n);
      };
      const escape = async () => {
        for (const type of ['keyDown', 'keyUp']) await browser.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, session);
        await until('the box closes', async () => (await box()) === null);
      };
      const shot = async (name) => {
        if (!process.env.SHOTS) return;
        const { data } = await browser.send('Page.captureScreenshot', { format: 'png' }, session);
        writeFileSync(join(process.env.SHOTS, `${name}.png`), Buffer.from(data, 'base64'));
      };

      // None of these may open it. A drag ends with a click too.
      const [from, to] = [await at('#other', 10), await at('#other', 200)];
      await mouse('mousePressed', from);
      await mouse('mouseMoved', to);
      await mouse('mouseReleased', to);
      ok((await selected()).length > 5, 'the drag selects');
      await sleep(600); // Or the next press would count as the second of a double-click.
      await clickAt(await at('#text'));
      equal(await selected(), '', 'a click elsewhere only clears');
      await sleep(600);
      await clickAt(await at('#text'), 3);
      ok((await selected()).includes('last frost'), 'a triple-click selects the paragraph');
      await sleep(600);
      await select('#text');
      await clickAt(await at('#link', 20));
      equal(await page('location.hash'), '#more', 'a link in the selection is followed');
      await select('#editor');
      await sleep(600);
      await clickAt(await at('#editor'));
      await sleep(700);
      equal(await there(), false, 'no tool from any of these');

      await select('#text');
      const words = (await selected()).trim();
      await shot('1-selected');
      await clickAt(await at('#text'));
      equal(await until('the box', box), words, 'the box is on all the selected words');
      await browser.send('Input.insertText', { text: 'How deep is deeply?' }, session);
      await sleep(300);
      await shot('2-clicked');
      equal(chat.messages(), [], 'nothing before Send');
      await escape();

      // The tool is there now and has a double-click of its own. Once or twice, it opens, and stays open.
      for (const times of [1, 2]) {
        await sleep(600);
        await select('#other');
        await sleep(500);
        await clickAt(await at('#other'), times);
        equal(await until(`the box, ${times}`, box), (await page("document.querySelector('#other').textContent")).trim());
        await sleep(700);
        ok(await box(), `still open after ${times}`);
        await escape();
      }

      // A double-click where the tool is not there yet.
      await page('location.reload()');
      await until('the page again', async () => !(await there()) && (await page("document.readyState === 'complete'")));
      await sleep(600);
      await select('#other');
      await clickAt(await at('#other'), 2);
      equal(await until('the box after a double-click', box), 'Pick them when they come away with a gentle twist.');
      const { text } = await chat.nextMessage(async () => {
        await browser.send('Input.insertText', { text: 'every day?' }, session);
        await inWorker(`await chrome.scripting.executeScript({ target: { tabId: ${tab} }, func: () => window.annotateRoot.querySelector('#blog-annot-send-one').click() })`);
      });
      ok(text.includes('every day?') && text.includes('gentle twist'), 'it goes where every comment goes');

      // The switch.
      await page('location.reload()');
      await until('the page again', async () => !(await there()) && (await page("document.readyState === 'complete'")));
      await inWorker('await chrome.storage.local.set({ settings: { ...(await chrome.storage.local.get("settings")).settings, clickToComment: false } })');
      await sleep(600);
      await select('#other');
      await clickAt(await at('#other'));
      await sleep(700);
      equal([await there(), await selected()], [false, ''], 'switched off, a click only clears');
      await inWorker('await chrome.storage.local.set({ settings: { ...(await chrome.storage.local.get("settings")).settings, clickToComment: true } })');

      // A page with the blog's tool on it.
      await page("document.body.insertAdjacentHTML('beforeend', '<div id=blog-annot-btn></div>')");
      await select('#other');
      await sleep(600);
      await clickAt(await at('#other'));
      await sleep(700);
      equal(await there(), false, 'a page with its own tool keeps its own');
    } finally {
      chat.stop();
    }
  });

  // Source: "when I click comment nothing popped up", and the ask for a log that shows why.
  await check('R11 a press opens on a page still arriving, says why where it does not, and each is in the log without the address', async () => {
    writeFileSync(commentBlock, JSON.stringify(['work.example']));
    // The host may write presses of earlier checks at any time during this one, so these pages have a site name that no
    // other check uses, and only its entries count.
    const site = 'pressed.localhost';
    const visit = async (path) => {
      const url = `${base.replace('127.0.0.1', site)}${path}`;
      const tab = await inWorker(`return (await chrome.tabs.create({url: ${JSON.stringify(url)}, active: true})).id`);
      const session = await browser.page(url);
      await browser.send('Page.bringToFront', {}, session);
      await until('its words', () => browser.evalIn(session, "Boolean(document.getElementById('text'))"));
      return {
        has: (id) => browser.evalIn(session, `Boolean(document.getElementById('browser-tab-helper-${id}'))`),
        answers: () => inWorker(`return Promise.race([
          chrome.scripting.executeScript({ target: { tabId: ${tab}, allFrames: true }, injectImmediately: true, func: () => 1 }).then(() => true),
          new Promise((done) => setTimeout(() => done(false), 1000)),
        ])`),
        title: () => inWorker(`return chrome.action.getTitle({ tabId: ${tab} })`),
        choose: () => inWorker(`chrome.contextMenus.onClicked.dispatch({ menuItemId: 'comment-page' }, await chrome.tabs.get(${tab}))`),
      };
    };
    const page = await visit('/arriving?session=tok3n');
    await page.choose();
    await until('the tool, with the page not all in', () => page.has('comments'));
    arriving.pop().end('<input type=password>');
    await until('the tool goes when the rest brings a password field', async () => !(await page.has('comments')));

    for (const [kind, why] of [['behind', /hidden password field/], ['plain', /has a password field/], ['stuck', /could not be checked/]]) {
      const refusing = await visit(`/pw-${kind}?session=tok3n`);
      // The frame of the last one gets stuck some time after it loads, and a press before that rightly opens the tool.
      if (kind === 'stuck') await until('the frame is stuck', async () => !(await refusing.answers()));
      await refusing.choose();
      await until(`${kind}: why`, async () => why.test(await refusing.title()));
      ok(await until(`${kind}: the line`, () => refusing.has('line')), kind);
      equal(await refusing.has('comments'), false, kind);
    }
    // Not in a hurry: the host may be slow to write, and the entries wait for it.
    const ends = await until('the log', () => {
      const all = readFileSync(clickLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      const found = all.filter((entry) => entry.site === site && entry.event === 'end');
      if (found.length !== 4) throw new Error(`not four ends: ${JSON.stringify(found.map(({ click, result, reason }) => [click, result, reason]))}`);
      return found;
    }, 40_000);
    equal(ends.map(({ result, reason }) => reason ?? result), ['shown', 'hidden-password-field', 'password-field', 'password-unchecked']);
    ok(!/tok3n|pw-|arriving/.test(readFileSync(clickLog, 'utf8')), 'no address in the log');
  });

  await check('R7 the contract: anything but front, place or comments is refused', async () => {
    ok(JSON.parse((await askSocket(sock, '{"type":"tabs"}\n')).line).error, 'an error');
  });

  // ---- R8 ----

  const bridge = createBridge({ logPath });
  const bridgePort = await bridge.listen(0);
  const ask = async (command) => {
    const response = await fetch(`http://127.0.0.1:${bridgePort}/ask`, { method: 'POST', body: JSON.stringify(command) });
    const body = await response.json();
    if (body.error !== undefined) throw new Error(body.error);
    return body.result;
  };

  // getTargets' `attached` also counts this harness's own session. An extension cannot attach twice, so attaching
  // again succeeds only if the extension let go.
  const extensionDetached = (tabId) => inWorker(`await chrome.debugger.attach({tabId: ${tabId}}, '1.3'); await chrome.debugger.detach({tabId: ${tabId}});`);

  await check('R8 off until switched on: the worker does not poll', async () => {
    equal(await inWorker("return (await chrome.storage.local.get('settings')).settings?.bridgeEnabled ?? false"), false);
  });

  await check('R8 switched on, ask reaches the extension: diag, tabs, duplicates, layout', async () => {
    await inWorker(`await chrome.storage.local.set({settings: {bridgeEnabled: true, bridgePort: ${bridgePort}}})`);
    const diag = await ask({ cmd: 'diag' });
    equal(diag.id, sw.id);
    equal(diag.hostConnected, true);
    ok((await ask({ cmd: 'tabs' })).length > 2, 'tabs');
    equal(Array.isArray(await ask({ cmd: 'duplicates' })), true);
    equal((await ask({ cmd: 'layout' })).version, 1);
  });

  await check('R8 unknown commands answer with an error', async () => {
    await ask({ cmd: 'launch-rockets' }).then(() => { throw new Error('it answered'); }, (error) => ok(/unknown command/.test(error.message), error.message));
  });

  let controlsTab;
  await check('R8 open, activate, read every frame, navigate, reload, close', async () => {
    const opened = await ask({ cmd: 'open', url: `${base}/controls` });
    controlsTab = opened.id;
    await until('load', async () => (await inWorker(`return (await chrome.tabs.get(${controlsTab})).status`)) === 'complete');
    await ask({ cmd: 'activate', tab: controlsTab });
    const page = await until('both frames', async () => {
      const read = await ask({ cmd: 'read', tab: controlsTab });
      return read.frames.length === 2 ? read : null;
    });
    ok(page.controls.some((control) => control.label === 'Press me'), 'top-frame control');
    ok(page.controls.some((control) => control.label === 'Inner button' && control.frameId !== 0), 'frame control');
    const temp = await ask({ cmd: 'open', url: `${base}/temp` });
    await ask({ cmd: 'navigate', tab: temp.id, url: `${base}/temp2` });
    await until('navigated', async () => (await inWorker(`return (await chrome.tabs.get(${temp.id})).url`)).endsWith('/temp2'));
    await ask({ cmd: 'reload', tab: temp.id });
    await ask({ cmd: 'close', tab: temp.id });
    ok(!(await tabIds()).includes(temp.id), 'closed');
    await ask({ cmd: 'activate', tab: controlsTab });
  });

  await check('R8 click by label and by index with the debugger, which detaches right after', async () => {
    const session = await browser.page(`${base}/controls`);
    await browser.send('Page.bringToFront', {}, session);
    equal((await ask({ cmd: 'click', tab: controlsTab, target: 'Press me' })).via, 'debugger');
    await until('pressed', () => browser.evalIn(session, 'window.pressed === 1'));
    const { controls } = await ask({ cmd: 'read', tab: controlsTab });
    const pressed = controls.find((control) => control.label === 'Pressed');
    await ask({ cmd: 'click', tab: controlsTab, target: pressed.index });
    await until('pressed twice', () => browser.evalIn(session, 'window.pressed === 2'));
    await extensionDetached(controlsTab);
  });

  await check('R8 click reaches into a same-origin frame by real coordinates', async () => {
    const session = await browser.page(`${base}/controls`);
    equal((await ask({ cmd: 'click', tab: controlsTab, target: 'Inner button' })).via, 'debugger');
    await until('the frame heard it', () => browser.evalIn(session, "window.fromFrame === 'inner-click'"));
  });

  await check('R8 type and key', async () => {
    const session = await browser.page(`${base}/controls`);
    await ask({ cmd: 'click', tab: controlsTab, target: 'Your name' });
    await ask({ cmd: 'type', tab: controlsTab, text: 'typed via CDP' });
    equal(await browser.evalIn(session, "document.getElementById('field').value"), 'typed via CDP');
    await ask({ cmd: 'key', tab: controlsTab, key: 'Enter' });
    await until('Enter arrived', () => browser.evalIn(session, "window.entered === 'typed via CDP'"));
    await extensionDetached(controlsTab);
  });

  await check('R8 screenshot', async () => {
    const { dataUrl } = await ask({ cmd: 'screenshot', tab: controlsTab });
    ok(dataUrl.startsWith('data:image/png;base64,'), dataUrl.slice(0, 40));
    ok(dataUrl.length > 500, 'an image');
  });

  await check('R8 restore-layout through the bridge, and a bad one refused', async () => {
    equal((await ask({ cmd: 'restore-layout', layout: { version: 9, windows: [] } })).errors.length > 0, true);
    equal((await ask({ cmd: 'restore-layout', layout: { version: 1, windows: [{ items: [{ title: 'b', url: `${base}/via-bridge` }] }] } })).opened, 1);
  });

  await check('R8 extension events reach the JSONL log', async () => {
    await open('/logged');
    await until('load', () => inWorker("return (await chrome.tabs.query({})).every((t) => t.status === 'complete')"));
    await open('/logged?utm_id=1');
    await until('a card event', () => existsSync(logPath) && readFileSync(logPath, 'utf8').includes('"event":"card"'));
  });

  await check('R8 a click on a background tab lands, slowly', async () => {
    const tab = (await ask({ cmd: 'open', url: `${base}/controls?background` })).id;
    await until('load', async () => (await inWorker(`return (await chrome.tabs.get(${tab})).status`)) === 'complete');
    await inWorker(`await chrome.tabs.update(${controlsTab}, {active: true})`);
    equal(await inWorker(`return (await chrome.tabs.get(${tab})).active`), false);
    const started = Date.now();
    equal((await ask({ cmd: 'click', tab, target: 'Press me' })).via, 'debugger');
    console.log(`      background click took ${((Date.now() - started) / 1000).toFixed(1)} s`);
    await until('it landed', async () => (await ask({ cmd: 'read', tab })).controls.some((control) => control.label === 'Pressed'));
    await extensionDetached(tab);
    await ask({ cmd: 'close', tab });
  });

  await check('R8 a command that never finishes times out, lets go of the debugger, and frees the bridge', async () => {
    await inWorker(`await chrome.storage.local.set({settings: {bridgeEnabled: true, bridgePort: ${bridgePort}, bridgeCommandTimeoutMs: 2000}})`);
    const hung = (await ask({ cmd: 'open', url: `${base}/hang` })).id;
    await untilHung(inWorker, hung);
    const limited = (command) => Promise.race([
      ask(command).then(() => 'answered', (error) => error.message),
      sleep(12_000).then(() => 'STILL WAITING after 12 s'),
    ]);
    const typed = await limited({ cmd: 'type', tab: hung, text: 'x' });
    ok(/did not finish/.test(typed), `type: ${typed}`);
    await extensionDetached(hung);
    const read = await limited({ cmd: 'read', tab: hung });
    ok(/did not finish/.test(read), `read: ${read}`);
    equal((await ask({ cmd: 'diag' })).id, sw.id, 'the bridge still answers');
    await inWorker(`await chrome.tabs.remove(${hung})`);
    await inWorker(`await chrome.storage.local.set({settings: {bridgeEnabled: true, bridgePort: ${bridgePort}}})`);
  });

  await check('R8 the worker carries on when the server dies', async () => {
    await bridge.close();
    await sleep(200);
    equal(await inWorker('return typeof chrome.runtime.id'), 'string');
    const tab = await open('/after-bridge');
    await until('still answering', () => inWorker(`return (await chrome.tabs.get(${tab})).status === 'complete'`));
  });

  await check('R8 switching off drops the held poll, and no command runs after it', async () => {
    const off = createBridge({ logPath, answerTimeoutMs: 2500 });
    const port = await off.listen(0);
    const send = async (command) => {
      const response = await fetch(`http://127.0.0.1:${port}/ask`, { method: 'POST', body: JSON.stringify(command) });
      return { status: response.status, ...(await response.json()) };
    };
    const setBridge = (on) => inWorker(`await chrome.storage.local.set({settings: {bridgeEnabled: ${on}, bridgePort: ${port}}})`);
    try {
      await setBridge(false);
      await sleep(100);
      await setBridge(true);
      equal((await send({ cmd: 'diag' })).result?.id, sw.id, 'on: a command runs');
      await sleep(300); // The worker is holding its next poll now.
      await setBridge(false);
      await sleep(300);
      const refused = await send({ cmd: 'open', url: `${base}/must-not-open` });
      equal(refused.status, 504, `answered: ${JSON.stringify(refused)}`);
      equal(await inWorker("return (await chrome.tabs.query({})).filter((t) => (t.pendingUrl || t.url).includes('must-not-open')).length"), 0, 'it ran while off');
      await setBridge(true);
      equal((await send({ cmd: 'diag' })).result?.id, sw.id, 'on again at once: the old poll left nothing behind');
    } finally {
      await inWorker("await chrome.storage.local.remove('settings')");
      await off.close();
    }
  });

  await browser.close();

  // ---- A private window, in a browser of its own: allowing the extension there reloads it ----

  await check('R7 place: a private window says so, also when it comes to the front during the read', async () => {
    const privateSock = join(root, 'h3.sock');
    installHost({ dir: join(root, 'profile3', 'NativeMessagingHosts'), extensionId: expectedId });
    const third = await Browser.launch({ extensionDir: CHECKOUT, userDataDir: join(root, 'profile3'), env: { BROWSER_TAB_HELPER_SOCK: privateSock } });
    const readPlace = async () => JSON.parse((await askSocket(privateSock, '{"type":"place"}\n')).line);
    try {
      await third.worker(expectedId);
      await third.send('Target.createTarget', { url: 'chrome://extensions/' });
      const settings = await third.page('chrome://extensions');
      await until('the settings page', () => third.evalIn(settings, "typeof chrome.developerPrivate?.updateExtensionConfiguration === 'function'"));
      // Without developer mode the reload would leave an unpacked extension disabled.
      await third.evalIn(settings, 'chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true })');
      await third.evalIn(settings, `chrome.developerPrivate.updateExtensionConfiguration({ extensionId: '${expectedId}', incognitoAccess: true })`);
      // The list page has the extension's APIs too, and is easier to find after the reload than its new worker.
      const listUrl = `chrome-extension://${expectedId}/src/page/list.html`;
      const session = await until('the extension to come back', async () => {
        const { targetId } = await third.send('Target.createTarget', { url: listUrl });
        const page = await third.attach(targetId, 3000);
        await sleep(300);
        return await third.evalIn(page, 'chrome.extension?.isAllowedIncognitoAccess?.() ?? false') && page;
      }, 15_000);
      const inList = (expression) => third.evalIn(session, `(async () => { ${expression} })()`);
      await until('the host after the reload', async () => (await readPlace()).window, 15_000);
      const { id: hung, tabs: [hungTab] } = await inList(`return chrome.windows.create({ url: '${base}/hang', focused: true })`);
      await untilHung(inList, hungTab.id);
      const reading = readPlace();
      await sleep(150);
      const opened = await inList(`const w = await chrome.windows.create({ incognito: true, focused: true, url: '${base}/place' });
        return { incognito: w.incognito, left: w.left, top: w.top, width: w.width, height: w.height };`);
      equal(await reading, { error: 'the page in front changed during the read' });
      equal(opened.incognito, true);
      const answer = await until('the private page', async () => {
        const now = await readPlace();
        return now.url === `${base}/place` && now.place && now;
      });
      equal(answer.window, opened);
      await inList(`await chrome.windows.remove(${hung})`);
    } finally {
      await third.close();
    }
  });

  server.close();

  // ---- R9, with a copy of the extension so the checkout is never edited ----

  const copy = join(root, 'copy');
  cpSync(CHECKOUT, copy, { recursive: true, filter: (path) => !path.includes('/.git') && !path.includes('/test') });
  const { server: server2, base: base2 } = await startPages();
  const secondSock = join(root, 'h2.sock');
  const launchSecond = () => Browser.launch({ extensionDir: copy, userDataDir: join(root, 'profile2'), env: { BROWSER_TAB_HELPER_SOCK: secondSock } });
  // By the copy's own command, so that the browser runs the copy's host and an edit to that one counts.
  execFileSync(process.execPath, [join(copy, 'tools/host.js'), 'install', '--dir', join(root, 'profile2', 'NativeMessagingHosts')]);
  let second = await launchSecond();
  try {
    await check('R7 the host starts again when the browser restarts, without waiting for a tab or an alarm', async () => {
      await until('the socket', () => existsSync(secondSock), 10_000);
      await second.close();
      await until('the old host removes its socket', () => !existsSync(secondSock), 5000);
      const started = Date.now();
      second = await launchSecond();
      await until('the socket after a restart', () => existsSync(secondSock), 15_000);
      console.log(`      socket back ${((Date.now() - started) / 1000).toFixed(1)} s after the relaunch`);
    });

    const copyId = extensionIdForPath(copy);
    let worker;
    const attachWorker = async () => {
      worker = await second.worker(copyId);
      await until('the worker\'s APIs', () => second.evalIn(worker.session, "typeof chrome.tabs?.create === 'function'"));
    };
    await attachWorker();
    const inW = (expression) => second.evalIn(worker.session, `(async () => { ${expression} })()`);
    const listUrl = `chrome-extension://${copyId}/src/page/list.html`;
    const listIsOpen = () => [...second.targets.values()].some((info) => info.type === 'page' && info.url === listUrl);

    // Without developer mode an unpacked extension does not come back from its own reload. The last check here switches it
    // on; these two cover the parts of a reload: what it leaves behind is picked up, and an edit fires it when switched on.
    // When it does not fire is test/reload.test.js.
    await check('R9 the list page comes back from what a reload leaves behind', async () => {
      await inW('await chrome.storage.local.set({reopenList: {windowId: 999999, index: 0, active: true}})');
      await sleep(1000);
      await second.close();
      second = await launchSecond();
      await until('the list page', listIsOpen, 10_000);
      await attachWorker();
      equal(await inW("return (await chrome.storage.local.get('reopenList')).reopenList ?? null"), null, 'used once');
      equal(await inW(`return (await chrome.tabs.query({url: ${JSON.stringify(listUrl)}})).length`), 1);
    });

    await check('R2 an edit to the banner takes effect on the next duplicate, with no reload', async () => {
      await inW("await chrome.storage.local.set({settings: {autoReload: false}})");
      const before = readFileSync(join(copy, 'src/banner/banner.js'), 'utf8');
      writeFileSync(join(copy, 'src/banner/banner.js'), before.replace('(() => {', "(() => { document.documentElement.dataset.editedBanner = 'yes';"));
      const first = await inW(`return (await chrome.tabs.create({url: ${JSON.stringify(`${base2}/edited`)}})).id`);
      await until('load', () => inW(`return (await chrome.tabs.get(${first})).status === 'complete'`));
      await inW(`await chrome.tabs.create({url: ${JSON.stringify(`${base2}/edited?utm_id=1`)}})`);
      const session = await second.page(`${base2}/edited?utm_id=1`);
      await until('the edited banner ran', () => second.evalIn(session, "document.documentElement.dataset.editedBanner === 'yes'"));
    });

    const manifestPath = join(copy, 'manifest.json');

    // Switched off, an edit does not reload: test/reload.test.js covers that decision.
    let cardSession = null;
    // The browser's own tick may be up to 30 s away.
    const tick = () => inW("chrome.alarms.onAlarm.dispatch({ name: 'tick' })");
    const stored = () => inW("return (await chrome.storage.local.get('fileHash')).fileHash");

    // Source: "The extension reloads itself within about 30 s of any change to its files", in docs/requirements.md.
    await check('R9 the browser holds the tick at every 30 seconds', async () => {
      equal(await inW("return (await chrome.alarms.get('tick'))?.periodInMinutes"), 0.5, 'minutes');
    });

    await check('R9 switched on, a manifest edit fires the reload at the next tick', async () => {
      // Attached before the reload: this card is the one the next check finds orphaned.
      const listSession = await second.page(listUrl);
      cardSession = await second.page(`${base2}/edited?utm_id=1`);
      await second.evalIn(listSession, "chrome.storage.local.set({settings: {autoReload: true}})");
      // The banner's edit above is one the worker has not taken in, and would fire the reload by itself.
      await inW("await chrome.storage.local.remove('fileHash')");
      await tick();
      await until('the files are noted', stored);
      ok(listIsOpen(), 'no reload before the edit');
      writeFileSync(manifestPath, readFileSync(manifestPath, 'utf8').replace('"version": "0.1.0"', '"version": "0.1.1"'));
      await tick();
      await until('the reload closes the list page', () => !listIsOpen(), 15_000).catch(async (error) => {
        const state = await second.evalIn(listSession, `Promise.all([chrome.storage.local.get(), chrome.alarms.getAll()]).then(([s, a]) => JSON.stringify({
          settings: s.settings, hash: s.fileHash?.slice(0, 8), reopen: s.reopenList, alarmInMs: a[0] && a[0].scheduledTime - Date.now(), manifest: chrome.runtime.getManifest().version,
        }))`).catch((inner) => `unreadable: ${inner.message}`);
        const workers = [...second.targets.values()].filter((info) => info.type === 'service_worker').map((info) => info.url.split('/')[2]);
        throw new Error(`${error.message}; state ${state}; workers ${workers}; ${copyId}`);
      });
    });

    await check('R2 a card left over from before a reload dismisses cleanly', async () => {
      // The reload above has just orphaned this card's script, so its message cannot be sent.
      await second.send('Page.bringToFront', {}, cardSession);
      await second.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'j', text: 'j' }, cardSession);
      await second.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'j' }, cardSession);
      await until('the card goes', () => second.evalIn(cardSession, "!document.getElementById('browser-tab-helper-card')"));
      await sleep(300);
      equal(second.errors.filter((text) => /context invalidated|sendMessage|runtime/i.test(text)), [], 'exceptions');
    });

    // Source: the ask that a change to the native host restarts it.
    await check('R9 an edit to the native host alone starts a new host', async () => {
      await second.close();
      await until('the old host ends', () => !existsSync(secondSock), 5000);
      second = await launchSecond();
      await attachWorker();
      await second.send('Target.createTarget', { url: 'chrome://extensions/' });
      const settings = await second.page('chrome://extensions');
      await until('the settings page', () => second.evalIn(settings, "typeof chrome.developerPrivate?.updateProfileConfiguration === 'function'"));
      await second.evalIn(settings, 'chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true })');
      const hostPath = join(copy, 'tools/host.js');
      const hosts = () => spawnSync('pgrep', ['-f', hostPath], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
      await until('the socket', () => existsSync(secondSock), 15_000);
      // The worker's first look at the files must be over, or it would take the edited one for how things were.
      await until('the files are noted', async () => { const hash = await stored(); await sleep(1000); return hash && hash === await stored(); });
      const old = hosts();
      const openPage = await inW(`return (await chrome.tabs.create({ url: ${JSON.stringify(`${base2}/garden`)} })).id`);
      const inPage = (code) => inW(`return (await chrome.scripting.executeScript({ target: { tabId: ${openPage} }, func: () => ${code} }))[0].result`);
      await until('the page has the click script', () => inPage('Boolean(globalThis.browserTabHelperSelection)'));
      await inPage("(globalThis.browserTabHelperSelection.old = 'yes')");
      ok(old.length > 0, 'a host runs');
      writeFileSync(hostPath, `${readFileSync(hostPath, 'utf8')}\n// edited\n`);
      await tick();
      await until('a new host in place of the old one', () => { const now = hosts(); return now.length > 0 && !now.some((pid) => old.includes(pid)); }, 15_000);
      await until('it answers', async () => JSON.parse((await askSocket(secondSock)).line).title !== undefined, 15_000);
      // R11: a page that was open before the reload has a live script for clicks on selected words, not only the cut-off one.
      await attachWorker();
      await until('a new click script in the open page', () => inPage("Boolean(globalThis.browserTabHelperSelection) && globalThis.browserTabHelperSelection.old !== 'yes'"), 10_000);
    });
  } finally {
    await second.close();
    server2.close();
    // Chromium's last helper processes can still be writing here for a moment after the kill.
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }

  const failed = results.filter((result) => !result.ok);
  console.log(`\n${results.length - failed.length} of ${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}

if (isEntryPoint(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exit(error.exitCode ?? 1);
  });
}
