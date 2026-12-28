#!/usr/bin/env bun
// R11, where there is no Chromium: the real content script and packed comment tool in the system's WebKit, with no
// window. Optional: it needs bun 1.4 on a Mac and nothing installed. Run: bun test/e2e/webkit.js
//
// What it cannot show: the scripts run as scripts of the page, not in the extension's own world; the browser's calls are
// stand-ins; and typing here makes no key events, so only Escape is a real key.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { siteProblem, toolRequest } from '../../src/lib/comment-tool.js';
import { queryNames, readRequest, sendRequest } from '../../src/lib/page-chat.js';

if (!globalThis.Bun?.WebView) {
  console.error('This check needs bun 1.4 or later, on a Mac.');
  process.exit(2);
}
const file = (path) => readFileSync(fileURLToPath(new URL(`../../${path}`, import.meta.url)), 'utf8');
const stub = `(()=>{const L=[];const held=JSON.parse(sessionStorage.getItem('held')||'{}');const keep=()=>sessionStorage.setItem('held',JSON.stringify(held));
window.calls=[];window.held=held;window.answers=[];window.chrome={runtime:{id:'x',getManifest:()=>({name:'IG Web Helper'}),sendMessage:async m=>{calls.push(m);return window.reply||{ok:true,messages:m.ask==='read'?answers:[],receipts:{}}}},
storage:{local:{get:async()=>structuredClone(held),set:async v=>{if(window.full)throw Error('quota');Object.assign(held,v);keep()},remove:async k=>{if(window.full)throw Error('quota');delete held[k];keep()}},onChanged:{addListener:f=>L.push(f),removeListener:()=>{}}}}})()`;
const html = `<!doctype html><meta charset=utf-8><title>A title</title><body style="margin:40px"><main><p id=p style="font:20px sans-serif">The quick brown fox jumps over it.</p></main>
<script nonce=x>window.keys=[];window.clicks=0;document.addEventListener('keydown',e=>{keys.push(e.key);if(e.key==='j')document.body.dataset.jumped=1});document.addEventListener('click',()=>clicks++);
window.load=s=>new Promise((r,f)=>{const e=document.createElement('script');e.nonce='x';e.src=s;e.onload=()=>r(1);e.onerror=()=>f(Error(s));document.head.append(e)})</script>`;
const hits = [];
const srv = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (r) => {
  const { pathname } = new URL(r.url);
  const js = { '/stub.js': stub, '/c.js': file('src/content/comments.js'), '/a.js': file('src/vendor/annotate.js') }[pathname];
  if (js) return new Response(js, { headers: { 'content-type': 'text/javascript' } });
  if (pathname !== '/story') { hits.push(pathname); return new Response('', { status: 404 }); }
  return new Response(html, { headers: { 'content-type': 'text/html', 'content-security-policy': "default-src 'none'; style-src 'none'; script-src 'nonce-x'; connect-src 'self'" } });
} });
const v = new Bun.WebView({ width: 1000, height: 700 });
const ev = (e) => v.evaluate(e);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0; let good = 0;
const is = (what, got, want) => { const ok = JSON.stringify(got) === JSON.stringify(want); ok ? good++ : bad++; console.log(ok ? 'ok  ' : 'FAIL', what, ok ? '' : JSON.stringify({ got, want })); };
const page = `http://127.0.0.1:${srv.port}/story?session=tok3n`;
const R = 'annotateRoot';
const visit = async () => { await v.navigate(page); await ev(`load('/stub.js')`); };
const open = async () => { await ev(`load('/c.js')`); await ev(`browserTabHelperComments.prepare(${JSON.stringify(queryNames('127.0.0.1'))})`); await ev(`load('/a.js')`); return ev('browserTabHelperComments.show()'); };
const close = () => ev('browserTabHelperComments.close()');
const press = async (id) => { const [x, y] = await ev(`(()=>{const r=${R}.querySelector('#${id}').getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})()`); await v.click(x, y); await sleep(80); };
const pick = async () => { await ev(`(()=>{const n=p.firstChild,r=document.createRange();r.setStart(n,4);r.setEnd(n,19);const s=getSelection();s.removeAllRanges();s.addRange(r)})()`); await sleep(450); };
const text = () => ev(`${R}.querySelector('#blog-annot-text')?.value ?? null`);
try {
  await visit();
  for (let i = 0; i < 3; i++) {
    is(`press ${2 * i + 1} shows the tool`, await open(), { ok: true });
    is(`press ${2 * i + 2} takes it away`, [await close(), await ev(`document.querySelectorAll('#browser-tab-helper-comments,[id^=blog-annot]').length`), await ev('CSS.highlights.size')], [{ ok: true }, 0, 0]);
  }
  await open();
  await pick(); await press('blog-annot-btn');
  is('the cursor is in the note box', await ev(`${R}.activeElement?.id`), 'blog-annot-text');
  await v.type('jot'); await ev(`document.execCommand('insertText',false,' this')`);
  is('typed and inserted words land', await text(), 'jot this');
  await v.press('Escape'); await sleep(80);
  is('Escape closes the box', await text(), null);
  is('the page heard no key and no click', [await ev('keys'), await ev('clicks'), await ev('document.body.dataset.jumped ?? null')], [[], 0, null]);
  is('nothing went out', await ev('calls.length'), 0);
  is('close', await close(), { ok: true });
  await open(); await pick(); await press('blog-annot-btn');
  is('the words after a second press', await text(), 'jot this');
  await visit(); await open(); await pick(); await press('blog-annot-btn');
  is('the words after a reload', await text(), 'jot this');
  is('the site\'s own storage has none of it', await ev(`JSON.stringify({...localStorage})`), '{}');
  is('nor has the document', await ev(`document.documentElement.outerHTML.includes('jot this')||document.documentElement.innerText.includes('jot this')`), false);
  for (const fake of [`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',metaKey:true,bubbles:true}))`, `document.getElementById('browser-tab-helper-comments').click()`, `['focus','online','pageshow'].forEach(t=>dispatchEvent(new Event(t)))`,
    `document.getElementById('browser-tab-helper-comments').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,composed:true}))`]) await ev(fake);
  await sleep(200);
  is('a page\'s fake keys, clicks and events send nothing', await ev('calls.length'), 0);
  if (await text() === null) { await pick(); await press('blog-annot-btn'); }
  if (!(await text())) { await press('blog-annot-text'); await v.type('jot this'); }
  await ev(`window.reply={ok:false,error:'the chat server said no (HTTP 502)'}`);
  await press('blog-annot-send-one'); await sleep(150);
  is('a failed Send says why and is not tried again', [await ev(`${R}.firstChild.parentNode.textContent.includes('HTTP 502')`), await ev(`calls.filter(c=>c.ask==='send').length`)], [true, 1]);
  await ev('window.reply=null');
  const first = await ev(`calls.find(c=>c.ask==='send')`);
  const sender = { tab: { incognito: false }, frameId: 0, documentId: 'd', url: page };
  const passed = toolRequest(first, sender, true);
  is('the worker lets it through, and the host sends only this', sendRequest(passed.what).body, { page_url: `http://127.0.0.1:${srv.port}/story`, title: 'A title', text: first.text, id: first.id });
  is('its words', first.text.includes('quick brown fox') && first.text.includes('jot this'), true);
  await ev(`window.answers=[{id:'zz-12345678',who:'larry',ts:new Date().toISOString(),text:'the zebra answer'}]`);
  await press('blog-annot-chat-toggle'); await sleep(200);
  await v.type('hello'); await ev(`document.execCommand('insertText',false,'\\n\\n')`); await sleep(100);
  const sends = await ev(`calls.filter(c=>c.ask==='send').length`);
  is('pasted line breaks do not send', sends, 1);
  await ev(`${R}.querySelector('#blog-annot-chat-text').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))`); await sleep(400);
  is('Enter in Chat sends', await ev(`calls.filter(c=>c.ask==='send').at(-1).text`), 'hello');
  await ev(`dispatchEvent(new Event('online'))`); await sleep(300);
  const read = await ev(`calls.filter(c=>c.ask==='read').at(-1)`);
  is('reading names the page without its query', readRequest(toolRequest(read, sender, true).what).path.includes('tok3n'), false);
  is('the answer is in the panel', await ev(`${R}.querySelector('#blog-annot-chat').textContent.includes('the zebra answer')`), true);
  is('the answer cannot be selected', await ev(`(()=>{const n=[...${R}.querySelectorAll('#blog-annot-chat *')].find(e=>!e.children.length&&e.textContent.includes('zebra'));const s=getComputedStyle(n);return s.webkitUserSelect||s.userSelect})()`), 'none');
  await ev(`Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async t=>{window.copied=t}}})&&1`);
  await ev(`${R}.querySelector('.bac-copy').scrollIntoView()`);
  const [cx, cy] = await ev(`(()=>{const r=${R}.querySelector('.bac-copy').getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})()`);
  await v.click(cx, cy); await sleep(150);
  is('Copy on the answer', [await ev('window.copied'), await ev(`${R}.querySelector('.bac-copy').textContent`)], ['the zebra answer', 'Copied']);
  is('the page cannot find it', [await ev(`document.documentElement.innerText.includes('zebra')`), await ev(`window.find('zebra',false,false,true)`), await ev(`document.getElementById('browser-tab-helper-comments').shadowRoot`)], [false, false, null]);
  is('the tool asked the site for nothing', hits.filter((h) => h !== '/favicon.ico'), []);
  is('a blocked site', siteProblem(page, { ok: true, sites: ['127.0.0.1'] }), 'this site is on the block list');
  await v.press('Escape'); await sleep(80);
  await ev(`(history.pushState(0,'','/other?x=tok3n'),document.body.outerHTML='<body><p id=p style="font:20px sans-serif">The quick brown fox moved on.</p></body>')`); await sleep(100); await ev(`document.title='Other'`); await sleep(500);
  await pick(); await press('blog-annot-btn'); await v.type('there'); await press('blog-annot-send-one'); await sleep(200);
  is('a site that changes in place: the comment goes from the new page', await ev(`(m=>[new URL(m.page_url).pathname+new URL(m.page_url).search,m.title])(calls.filter(c=>c.ask==='send').at(-1))`), ['/other', 'Other']);
  is('what is kept after sending', await ev(`Object.keys(held).map(k=>k.split('|')[2].replace(/https?:.*(?=\\/)/,'')).sort()`), ['blogAnnotateBuffer','blogAnnotateSentFrom:/other','blogAnnotateSentFrom:/story']);
  is('and the two not sent: one saved, one that failed', await ev(`Object.entries(held).filter(([k])=>k.endsWith('Buffer')).flatMap(([,v])=>JSON.parse(v)).map(c=>[c.comment,c.permalink])`), [['jot this','/story'],['jot this','/story']]);
  await ev('window.full=true');
  await pick(); await press('blog-annot-btn'); await v.type('dictated'); await sleep(150);
  is('a word that storage refuses is said at once, on the screen', await ev(`(()=>{const n=${R}.querySelector('[role=alert]');if(!n)return null;const b=n.getBoundingClientRect();return n.textContent.includes('not saved')&&b.width>50&&b.bottom<=innerHeight&&b.top>0})()`), true);
  is('and closing the tab asks first', await ev(`(()=>{const e=new Event('beforeunload',{cancelable:true});dispatchEvent(e);return e.defaultPrevented})()`), true);
  const before = await ev(`calls.filter(c=>c.ask==='send').length`);
  for (let i = 0; i < 3; i++) if ((await text()) !== null) await press('blog-annot-send-one');
  await ev('window.full=false'); await sleep(3300);
  if ((await text()) !== null) await press('blog-annot-send-one');
  await sleep(300);
  is('pressed again and again while storage refuses, the comment goes once', await ev(`calls.filter(c=>c.ask==='send').slice(${before}).map(c=>c.text)`), ['"quick brown fox" — dictated\nPlace: p, after "The", before "moved on."']);
  is('with room again, nothing is left to say or to ask', [await ev(`${R}.querySelector('[role=alert]')`), await ev(`(()=>{const e=new Event('beforeunload',{cancelable:true});dispatchEvent(e);return e.defaultPrevented})()`)], [null, false]);
  is('it goes at the end', await close(), { ok: true });
} catch (error) { bad++; console.log('FAIL', error.stack ?? error); } finally { v.close(); srv.stop(true); }
console.log(`${good} ok, ${bad} failed`); process.exit(bad ? 1 : 0);
