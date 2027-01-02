// The service worker. All browser state lives in Chrome and storage.local, because Chrome kills this at will.
import { ALIAS_RULES } from './src/data/aliases.js';
import { besidePlan } from './src/lib/beside.js';
import { boundShortcuts, buildCard, COMMAND_ACTIONS } from './src/lib/card.js';
import { clickSite } from './src/lib/comment-log.js';
import { COMMENT_PAGE, COMMENT_SELECTION, HAS_HIDDEN_PASSWORD, HAS_PASSWORD, endedMarkers, passwordProblem, pressProblem, siteProblem, toolRequest, tooSlowLine, waitingLine } from './src/lib/comment-tool.js';
import { COMMENT_ACTIONS, noAnswer } from './src/lib/comments.js';
import { findControl, keyEvents, numberControls } from './src/lib/controls.js';
import { compileRules, decideCard, duplicateGroups, liveMutes, MUTE_MS, redundantCount } from './src/lib/duplicates.js';
import { sameFront, windowField } from './src/lib/front-window.js';
import { buildLayout, planRestore, validateLayout } from './src/lib/layouts.js';
import { normalizeUrl } from './src/lib/normalize.js';
import { articleRule, queryNames } from './src/lib/page-chat.js';
import { pageComments, pageControls, readPlace, readSelection } from './src/lib/page-scripts.js';
import { isPacked, reloadDecision, reopenRecord } from './src/lib/reload.js';
import { restoreWindows } from './src/lib/restore.js';
import { withDefaults } from './src/lib/settings.js';
import { updateDocTabs } from './src/lib/titles.js';
import { WATCHED_FILES } from './src/lib/watched-files.js';

const RULES = compileRules(ALIAS_RULES);
const LIST_URL = chrome.runtime.getURL('src/page/list.html');
const NATIVE_HOST = 'browser_tab_helper';
const TICK_ALARM = 'tick';
const MARKERS_ALARM = 'comment-markers';
const SELECTION_TIMEOUT_MS = 500;
const POLL_TIMEOUT_MS = 28_000;

async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return withDefaults(settings);
}

async function getMuted() {
  const { muted } = await chrome.storage.local.get('muted');
  return liveMutes(muted, Date.now());
}

async function muteUrl(url) {
  const key = normalizeUrl(url);
  if (!key) return;
  await chrome.storage.local.set({ muted: { ...(await getMuted()), [key]: Date.now() + MUTE_MS } });
}

// ---- R2, R3: the card ----

async function hideCard(tabId) {
  await chrome.scripting.executeScript({
    target: { tabId },
    func: () => document.getElementById('browser-tab-helper-card')?.remove(),
  }).catch(() => {});
}

async function showCard(tab, decision) {
  const card = buildCard(decision, tab, boundShortcuts(await chrome.commands.getAll()));
  const target = { tabId: tab.id };
  // Injected from its file each time, so an edit to the banner takes effect on the next duplicate with no reload.
  await chrome.scripting.executeScript({
    target,
    func: (data) => { globalThis.browserTabHelperCard = data; },
    args: [card],
  });
  await chrome.scripting.executeScript({ target, files: ['src/banner/banner.js'] });
}

async function checkLandedTab(tab) {
  if (!(await getSettings()).askEnabled) return;
  const tabs = await chrome.tabs.query({});
  const decision = decideCard(tab, tabs, { rules: RULES, muted: await getMuted(), now: Date.now() });
  if (!decision) return;
  try {
    await showCard(tab, decision);
    logEvent('card', { kind: decision.kind, url: tab.url, target: decision.target?.id ?? null });
  } catch (error) {
    // A page that refuses scripts (the Web Store, a file: page without access) simply gets no card.
    logEvent('card-failed', { url: tab.url, error: String(error) });
  }
}

async function focusTab(tab) {
  await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
}

/** A card action or Chrome command. Worked out afresh, since the other tab may have gone while the card sat up. */
async function runCardAction(action, tabId) {
  const tabs = await chrome.tabs.query({});
  const tab = tabs.find((candidate) => candidate.id === tabId);
  if (!tab) return { done: false };
  // Mutes are ignored here: a command acts on the current tab whether or not a card is up.
  const decision = decideCard(tab, tabs, { rules: RULES });
  logEvent('card-action', { action, url: tab.url, decided: decision?.kind ?? null });
  if (!decision) {
    await hideCard(tab.id);
    return { done: false };
  }

  if (action === 'keep') {
    await muteUrl(tab.url);
    await hideCard(tab.id);
    return { done: true };
  }

  if (decision.kind === 'offer') {
    if (action !== 'jump') return { done: false };
    await chrome.tabs.update(tab.id, { url: decision.rule.canonical });
    return { done: true };
  }

  const { target, copies } = decision;
  if (action === 'jump') {
    await focusTab(target);
    await chrome.tabs.remove(tab.id);
  } else if (action === 'bring') {
    if (target.windowId === tab.windowId) return { done: false };
    await chrome.tabs.move(target.id, { windowId: tab.windowId, index: tab.index });
    await chrome.tabs.update(target.id, { active: true });
    await chrome.tabs.remove(tab.id);
  } else if (action === 'close-other') {
    if (!copies.length) return { done: false };
    // One at a time, so each lands on Chrome's recently-closed stack for Cmd+Shift+T.
    for (const copy of copies) await chrome.tabs.remove(copy.id);
    await hideCard(tab.id);
  } else {
    return { done: false };
  }
  return { done: true };
}

chrome.commands.onCommand.addListener(async (command, tab) => {
  const action = COMMAND_ACTIONS[command];
  if (!action && command !== COMMENT_PAGE) return;
  if (!action) {
    await pressComments(tab);
    return;
  }
  const current = tab ?? (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
  if (current) await runCardAction(action, current.id);
});

// ---- R4: the list page and the badge ----

async function openList() {
  const [existing] = await chrome.tabs.query({ url: LIST_URL });
  if (existing) await focusTab(existing);
  else await chrome.tabs.create({ url: LIST_URL });
}

chrome.action.onClicked.addListener(openList);

let badgeTimer = null;
function scheduleBadge() {
  clearTimeout(badgeTimer);
  badgeTimer = setTimeout(async () => {
    const count = redundantCount(await chrome.tabs.query({}), RULES);
    await chrome.action.setBadgeText({ text: count ? String(count) : '' });
    await chrome.action.setBadgeBackgroundColor({ color: '#b3261e' });
  }, 200);
}

chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (change.url || change.status) scheduleBadge();
  if (change.status === 'complete') checkLandedTab(tab);
});
chrome.tabs.onCreated.addListener(scheduleBadge);
chrome.tabs.onRemoved.addListener(scheduleBadge);
chrome.tabs.onReplaced.addListener(scheduleBadge);

// ---- R10: links on the call page open beside it ----

async function openBeside(tab) {
  if (tab.openerTabId === undefined) return;
  const opener = await chrome.tabs.get(tab.openerTabId).catch(() => null);
  if (!opener || !besidePlan(tab, opener, await chrome.windows.getAll())) return;
  // Chrome announces a clicked link's tab before it knows the address, which tells whether the page is already open.
  for (let tries = 0; tries < 20 && !(tab?.pendingUrl || tab?.url); tries += 1) {
    await new Promise((done) => setTimeout(done, 25));
    tab = await chrome.tabs.get(tab.id).catch(() => null);
    if (!tab) return;
  }
  const plan = besidePlan(tab, opener, await chrome.windows.getAll({ populate: true }));
  if (!plan) return;
  if (plan.existing === undefined) await chrome.tabs.move(tab.id, { windowId: plan.windowId, index: -1 });
  await focusTab({ id: plan.existing ?? tab.id, windowId: plan.windowId });
  if (plan.existing !== undefined) await chrome.tabs.remove(tab.id);
  logEvent('beside', { url: tab.pendingUrl || tab.url, existing: plan.existing ?? null });
}

chrome.tabs.onCreated.addListener(openBeside);

// ---- R7: the native host ----

let hostPort = null;

class TimedOut extends Error {}
function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((_, fail) => setTimeout(() => fail(new TimedOut('timed out')), ms))]);
}

// Asked for only when a tool asks, so no script is added to every page. Pages that refuse scripts answer with none.
async function selectionIn(tabId) {
  try {
    const results = await withTimeout(chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: readSelection,
    }), SELECTION_TIMEOUT_MS);
    const [found] = results.sort((a, b) => a.frameId - b.frameId).filter((frame) => frame.result);
    return found?.result ?? null;
  } catch {
    return null;
  }
}

async function frontPage() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) return { error: 'no front tab' };
  return { title: tab.title ?? '', url: tab.url ?? '', selection: await selectionIn(tab.id) };
}

// Where he is on the page, for a tool following along; null on a page that refuses scripts.
async function placeIn(tabId) {
  try {
    const [frame] = await withTimeout(
      chrome.scripting.executeScript({ target: { tabId }, func: readPlace }), SELECTION_TIMEOUT_MS);
    return frame?.result ?? null;
  } catch {
    return null;
  }
}

async function frontPlace() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) return { error: 'no front tab' };
  const [selection, place, win] = await Promise.all([
    selectionIn(tab.id), placeIn(tab.id), withTimeout(chrome.windows.get(tab.windowId), SELECTION_TIMEOUT_MS).catch(() => null),
  ]);
  const [after] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!sameFront(tab, after)) return { error: 'the page in front changed during the read' };
  return { title: tab.title ?? '', url: tab.url ?? '', selection, place, window: windowField(tab, win) };
}

// The host has already checked that `url` is on an origin the user allows; here it must also be the page in front.
async function commentsOnFront({ action = 'add', id, note, quote, url }) {
  const limitMs = action === 'send' ? (await getSettings()).commentSendTimeoutMs : COMMENT_ACTIONS[action].ms;
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab || (tab.url ?? '').split('#')[0] !== url.split('#')[0]) return { error: 'another page is in front' };
  const running = chrome.scripting.executeScript({
    target: { tabId: tab.id }, world: 'MAIN', func: pageComments, args: [JSON.parse(JSON.stringify({ action, id, note, quote, url }))],
  }).then(([frame]) => frame?.result ?? { error: noAnswer(action) }, () => ({ error: noAnswer(action) }));
  // Never tried again here: the page may have done it.
  return Promise.race([running, new Promise((done) => setTimeout(() => done({ error: noAnswer(action) }), limitMs))]);
}

function connectHost() {
  if (hostPort) return;
  hostPort = chrome.runtime.connectNative(NATIVE_HOST);
  // An open native port also keeps this worker alive, which is what makes the answer take milliseconds.
  hostPort.onMessage.addListener(async (message) => {
    if (message.answer !== undefined) {
      hostAsks.get(message.answer)?.(message);
      return;
    }
    const { type, id, details } = message;
    const ask = { front: frontPage, place: frontPlace, comment: commentsOnFront, comments: commentsOnFront }[type];
    if (!ask) return;
    const answer = await ask(details ?? {}).catch((error) => {
      // The browser's own words can quote the page's address, so they stay in this worker's console.
      console.error(type, error);
      return { error: 'the extension could not do that' };
    });
    // `id` is this request's number, so a comment's own id travels as `comment`.
    const { id: comment, ...rest } = answer;
    hostPort?.postMessage({ ...rest, comment, id });
  });
  hostPort.onDisconnect.addListener(() => {
    // Reading lastError marks it handled. A host that is not installed lands here; the next tick tries again.
    logEvent('host-disconnected', { error: chrome.runtime.lastError?.message ?? null });
    hostPort = null;
    for (const done of [...hostAsks.values()]) done({ ok: false, error: HOST_SILENT, sent: true });
  });
  // The host takes its socket when it hears this, not when it starts: see runHost in tools/host.js.
  hostPort.postMessage({ hello: true });
}

// ---- R11: comment on any page ----

const HOST_SILENT = 'the native host did not answer';
const HOST_ABSENT = 'the native host is not running';
const HOST_ASK_MS = 19_000; // Inside the 20 s the comment tool waits.
const TALK_ASK_MS = 87_000; // Inside the 90 s it waits for a recording.
const NOTE_MS = 12_000;
const PASSWORD_CHECK_MS = 3000;
const STEP_MS = 3000;
const SITES_STEP_MS = 5000; // The host may have to start first.
const SLOW_MS = 1000; // A press says that it is still at it after this.
const SAY_MS = 1000;
const hostAsks = new Map();
let lastAsk = 0;

/**
 * Asks the host something. Its answer, or { ok: false, error }, with `sent` when it had left for the host, and `slow` when
 * the host is still there and may answer yet.
 */
async function askHost(ask, what = {}, limitMs = HOST_ASK_MS) {
  try {
    connectHost();
    if (!hostPort) return { ok: false, error: HOST_ABSENT };
    lastAsk += 1;
    const askId = lastAsk;
    const answer = new Promise((done) => {
      const timer = setTimeout(() => finish({ ok: false, error: HOST_SILENT, sent: true, slow: true }), limitMs);
      const finish = (message) => {
        clearTimeout(timer);
        hostAsks.delete(askId);
        done(message);
      };
      hostAsks.set(askId, finish);
    });
    hostPort.postMessage({ ask, askId, ...what });
    const { answer: _, ...rest } = await answer;
    return rest;
  } catch {
    return { ok: false, error: HOST_ABSENT };
  }
}

const iconTimers = new Map();
async function clearIcon(tabId) {
  clearTimeout(iconTimers.get(tabId));
  iconTimers.delete(tabId);
  // The tab may be gone by then.
  await chrome.action.setBadgeText({ tabId, text: null }).catch(() => {});
  await chrome.action.setTitle({ tabId, title: await chrome.action.getTitle({}) }).catch(() => {});
}
/** Says something on the icon for a moment. */
async function noteOnIcon(tabId, title) {
  clearTimeout(iconTimers.get(tabId));
  iconTimers.set(tabId, setTimeout(() => clearIcon(tabId), NOTE_MS));
  // Both asked for at once, so that a later note cannot end up between them.
  await Promise.all([chrome.action.setBadgeText({ tabId, text: '!' }), chrome.action.setTitle({ tabId, title })]);
}

/**
 * Says it in the page, and on the icon for a page that takes no script or does not answer. Whether the page showed it.
 * Everything is asked for before the first await, so that lines arrive in the order they were said.
 */
async function say(tabId, text, waiting = false) {
  const line = chrome.scripting.executeScript({ target: { tabId }, injectImmediately: true, func: lineInPage, args: [text, Date.now() + NOTE_MS, waiting] });
  const icon = noteOnIcon(tabId, text).catch(() => {});
  const shown = await withTimeout(line, SAY_MS).then(([frame]) => frame?.result === true, () => false);
  await icon;
  return shown;
}
function unsay(tabId) {
  if (!iconTimers.has(tabId)) return;
  chrome.scripting.executeScript({ target: { tabId }, injectImmediately: true, func: lineInPage, args: [null, 0, false] }).catch(() => {});
  clearIcon(tabId);
}

/** The last word on a press. Where neither the page nor a pinned icon can show it, the list page does. */
async function sayLast(tabId, text) {
  if (await say(tabId, text)) return;
  const { isOnToolbar } = await chrome.action.getUserSettings();
  if (isOnToolbar) return;
  await chrome.storage.session.set({ commentNote: text });
  await openList();
}

// These run in the page's tab, in the extension's own script world, and name nothing from here.
/**
 * The page's address, and whether all of it had arrived. It waits a moment for that, as the page may still get a password
 * field or a comment tool of its own, but not for good. The tool needs a body, so for that it waits as long as it is let.
 */
async function whereAmI() {
  const isIn = () => document.readyState === 'complete' || performance.getEntriesByType('navigation')[0]?.domContentLoadedEventEnd > 0;
  for (const until = performance.now() + 800; document.readyState !== 'complete' && (!document.body || (!isIn() && performance.now() < until));) {
    await new Promise((done) => setTimeout(done, 30));
  }
  return { href: location.href, loaded: isIn(), hasBody: Boolean(document.body) };
}
/** One line in the corner until `until`, in place of the last one; null only takes that away. Whether it is there. */
function lineInPage(text, until, waiting) {
  const ID = 'browser-tab-helper-line';
  document.getElementById(ID)?.remove();
  // A page that was stuck gets here late, when the line is no longer news.
  if (text === null || Date.now() > until || !document.documentElement) return false;
  const host = document.createElement('div');
  host.id = ID;
  host.style.cssText = 'all: initial !important; position: fixed !important; left: 16px !important; bottom: 16px !important; z-index: 2147483647 !important';
  const line = document.createElement('div');
  line.setAttribute('role', 'alert');
  line.style.cssText = `max-width: 320px; padding: 10px 14px; border-radius: 8px; background: ${waiting ? '#3c4043' : '#b3261e'}; color: #fff; font: 600 14px/1.4 system-ui, sans-serif`;
  line.textContent = text;
  host.attachShadow({ mode: 'closed' }).append(line);
  document.documentElement.append(host);
  setTimeout(() => host.remove(), until - Date.now());
  return true;
}
function prepareComments(names, rule) {
  return globalThis.browserTabHelperComments.prepare(names, rule);
}
function showComments() {
  return globalThis.browserTabHelperComments.show();
}
function commentOnSelection() {
  return globalThis.browserTabHelperComments.comment();
}
function commentsInUse() {
  return globalThis.browserTabHelperComments?.isInUse?.() ?? false;
}
function closeComments(why) {
  // Absent once the extension has reloaded, or when an element of the page has that name.
  return globalThis.browserTabHelperComments?.close?.(why) ?? { ok: true };
}

/** What each frame the browser lets the extension into says about a password field, or null when one did not answer. */
function askForPassword(tabId) {
  // At once, or a frame that never finishes loading would hold it up. What comes later is found at the next send.
  const looking = chrome.scripting.executeScript({
    target: { tabId, allFrames: true }, injectImmediately: true, func: readSelection, args: [null, 'masked'],
  });
  return withTimeout(looking, PASSWORD_CHECK_MS).catch(() => null);
}
/** Why this document gets no tool and sends nothing, or null. */
const lookForPassword = async (tabId, documentId) => passwordProblem(await askForPassword(tabId), documentId);

/**
 * { document id: { tabId, origin } } of every document a press put the tool into, kept while the browser runs. By
 * document, since Back brings an earlier page of the tab to life again, with its tool.
 */
async function openComments() {
  const { commentDocs } = await chrome.storage.session.get('commentDocs');
  return commentDocs ?? {};
}

let changingOpen = Promise.resolve();
/** `change` gets the documents and returns what they are now. One at a time, or two presses would undo each other. */
function changeOpenComments(change) {
  const done = changingOpen.then(async () => chrome.storage.session.set({ commentDocs: change(await openComments()) }));
  changingOpen = done.catch(() => {});
  return done;
}
const rememberOpen = (documentId, doc) => changeOpenComments((docs) => ({ ...docs, [documentId]: doc }));
const forgetOpen = (isGone) => changeOpenComments((docs) => Object.fromEntries(Object.entries(docs).filter(([id, doc]) => !isGone(id, doc))));

const refused = (reason, text) => ({ result: 'refused', reason, text });
/** What the page's script said no to, in its own words. */
const saidNo = (out, reason) => refused(out?.reason ?? reason, out?.error ?? 'The comment tool did not start on this page.');

/**
 * Puts the tool into the page, or takes it away. With `onSelection` it stays, and a comment starts on the text selected
 * there. How it ended: { result, reason, text }, the text being what to say. Each `step` has a limit.
 */
async function toggleComments(tab, onSelection, { step, frames: noteFrames, quiet }) {
  const problem = pressProblem(tab);
  if (problem) return refused(problem.reason, problem.text);

  // Always only one document, should the tab move on meanwhile. At once, or a page still loading would hold it up.
  const runIn = async (documentId, what) => {
    const [frame] = await chrome.scripting.executeScript({ target: { tabId: tab.id, documentIds: [documentId] }, injectImmediately: true, ...what });
    return frame?.result;
  };
  const whichDocument = () => step('address', async () => (await chrome.scripting.executeScript({ target: { tabId: tab.id }, injectImmediately: true, func: whereAmI }))[0]);
  const startOnSelection = async (documentId) => {
    const out = await step('select', () => runIn(documentId, { func: commentOnSelection }));
    return out?.error ? saidNo(out, 'not-selected') : { result: 'shown' };
  };

  // A tool that is there can be taken away, whatever the block list says by now. The page is asked which one it is only
  // where this tab has had the tool on this very site.
  const docs = await openComments();
  const { origin } = new URL(tab.url);
  if (Object.values(docs).some((doc) => doc.tabId === tab.id && doc.origin === origin)) {
    const { documentId } = await whichDocument();
    if (docs[documentId]?.tabId === tab.id) {
      if (onSelection) return startOnSelection(documentId);
      const out = await step('close', async () => {
        const closed = await runIn(documentId, { func: closeComments });
        // In here, so that it counts also when it comes after the limit.
        if (!closed?.error) await forgetOpen((id) => id === documentId);
        return closed;
      });
      return out?.error ? saidNo(out, 'not-saved') : { result: 'closed' };
    }
  }

  // Before anything of the tool touches the page.
  const sites = await step('sites', () => askHost('page-chat-sites', {}, SITES_STEP_MS), SITES_STEP_MS + 500);
  // Only a busy computer: nothing to set up.
  if (sites.slow) return { result: 'timed-out', reason: 'helper-silent', text: tooSlowLine('sites', SITES_STEP_MS) };
  if (!sites.ok) {
    await chrome.storage.session.set({ commentSetup: sites.error });
    if (!quiet) await openList();
    return { result: 'refused', reason: sites.sent ? 'helper-silent' : sites.error === HOST_ABSENT ? 'helper-missing' : 'broken-block-list' };
  }
  await chrome.storage.session.remove(['commentSetup', 'commentNote']);
  const blocked = refused('blocked-site', 'No comments here: this site is on the block list.');
  if (siteProblem(tab.url, sites)) return blocked;

  const { documentId, result: { href, loaded, hasBody } } = await whichDocument();
  const run = (what) => runIn(documentId, what);
  if (siteProblem(href, sites)) return blocked;
  if (!hasBody) return refused('page-refuses', PAGE_REFUSES);
  const frames = await step('password', () => askForPassword(tab.id), PASSWORD_CHECK_MS + 500);
  noteFrames(frames);
  const password = passwordProblem(frames, documentId);
  if (password) return refused({ [HAS_PASSWORD]: 'password-field', [HAS_HIDDEN_PASSWORD]: 'hidden-password-field' }[password] ?? 'password-unchecked', `No comments here: ${password}.`);
  const own = await step('own-tool', () => run({ world: 'MAIN', func: hasOwnTool }));
  if (own === true) return refused('own-tool', OWN_TOOL);

  const { hostname } = new URL(href);
  const rule = articleRule(hostname);
  await step('page-script', () => run({ files: ['src/content/comments.js', ...(rule ? ['src/content/articles.js'] : [])] }));
  const ready = await step('prepare', () => run({ func: prepareComments, args: [queryNames(hostname), rule] }));
  const doc = { tabId: tab.id, origin: new URL(href).origin };
  if (ready?.open) {
    await rememberOpen(documentId, doc);
    return refused('already-open', 'The comment tool is already open here. Choose this again to take it away.');
  }
  if (!ready?.ok) return saidNo(ready, 'no-start');
  // Before the tool runs, since it asks how the agent is as it starts, and is answered only when it counts as open.
  await rememberOpen(documentId, doc);
  let shown;
  try {
    await step('tool', () => run({ files: ['src/vendor/annotate.js'] }));
    shown = await step('show', async () => {
      const out = await run({ func: showComments });
      // In here, so that a tool that came after the limit works too.
      if (out?.ok) await rememberOpen(documentId, doc);
      return out;
    });
  } finally {
    if (!shown?.ok) await forgetOpen((id) => id === documentId);
  }
  if (!shown?.ok) return saidNo(shown, 'no-start');
  if (!loaded) lookAgainOnceLoaded(tab.id, documentId);
  return onSelection ? startOnSelection(documentId) : { result: 'shown' };
}

const PAGE_REFUSES = 'Comments cannot be added to this page.';
const OWN_TOOL = 'This page has its own comment tool. Use that one.';
function hasOwnTool() {
  return typeof window.blogAnnotate?.set === 'function';
}

/** The tool came into a page still arriving, so what would have kept it out may arrive after it. */
async function lookAgainOnceLoaded(tabId, documentId) {
  try {
    // Not at once: the browser runs this when the page is in, and the page may take as long as it likes.
    const [own] = await chrome.scripting.executeScript({ target: { tabId, documentIds: [documentId] }, world: 'MAIN', func: hasOwnTool });
    const password = await lookForPassword(tabId, documentId);
    if (hasField(password)) await closeBecause(tabId, documentId, password);
    else if (own?.result === true) await closeBecause(tabId, documentId, 'this page has its own comment tool');
  } catch {
    // The page is gone, and its tool with it.
  }
}

// ---- The log of presses. The host writes the file; until it has an entry, storage keeps it.

const LOG_ASK_MS = 5000;
const MOST_WAITING = 500;
let changingLog = Promise.resolve();
/** `change` gets { next, waiting } and may change it. One at a time, and what it returns is the answer. */
function changeLog(change) {
  const done = changingLog.then(async () => {
    const { commentLog = { next: 1, waiting: [] } } = await chrome.storage.local.get('commentLog');
    const out = change(commentLog);
    await chrome.storage.local.set({ commentLog });
    return out;
  });
  changingLog = done.catch(() => {});
  return done;
}

let handingOver = Promise.resolve();
function handOver() {
  handingOver = handingOver.then(async () => {
    await changingLog;
    const waiting = (await chrome.storage.local.get('commentLog')).commentLog?.waiting ?? [];
    if (!waiting.length || !(await askHost('comment-log', { entries: waiting }, LOG_ASK_MS)).ok) return;
    const isIn = (entry) => waiting.some(({ click, event }) => click === entry.click && event === entry.event);
    await changeLog((log) => { log.waiting = log.waiting.filter((entry) => !isIn(entry)); });
  }).catch(() => {});
}

/** One press in the log: a line now, so that one that hangs leaves a trace too, and one at `end`. Never in its way. */
function logPress(tab, from) {
  const about = { version: chrome.runtime.getManifest().version, site: clickSite(tab), from };
  const write = (entry) => {
    const added = changeLog((log) => {
      const click = entry.click ?? log.next++;
      log.waiting = [...log.waiting, { at: new Date().toISOString(), ...about, ...entry, click }].slice(-MOST_WAITING);
      return click;
    });
    added.then(handOver, () => {});
    return added;
  };
  const number = write({ event: 'start' });
  return { end: (what) => { number.then((click) => write({ event: 'end', click, ...what })).catch(() => {}); } };
}

/** { tab id: what to say to another press meanwhile } */
const pressing = new Map();
/**
 * `from` is 'page', or 'selection' to start on the selected text, or 'click' for a click on that text. People also click a
 * selection to be rid of it, so where a click may not open the tool, nothing is said over the page. The log has it.
 */
async function pressComments(clicked, from = 'page') {
  // The browser names no tab, or one numbered -1, for a press inside a viewer or a side panel.
  const tab = clicked?.id >= 0 ? clicked : (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
  if (!tab) return;
  const quiet = from === 'click';
  const log = logPress(tab, from);
  const busy = pressing.get(tab.id);
  if (busy) {
    log.end({ result: 'repeated', ms: 0 });
    if (!quiet) await say(tab.id, busy(), true);
    return;
  }

  const began = performance.now();
  const since = (then) => Math.round(performance.now() - then);
  const steps = [];
  let frames;
  let limit = 0;
  let isSlow = false;
  const waiting = () => waitingLine(steps.at(-1)?.step);
  pressing.set(tab.id, waiting);
  const slow = setTimeout(() => {
    isSlow = true;
    say(tab.id, waiting(), true);
  }, SLOW_MS);
  const press = {
    quiet,
    async step(name, work, limitMs = STEP_MS) {
      const entry = { step: name, ms: 0 };
      const started = performance.now();
      steps.push(entry);
      limit = limitMs;
      if (isSlow) say(tab.id, waiting(), true);
      try {
        return await withTimeout(work(), limitMs);
      } finally {
        entry.ms = since(started);
      }
    },
    frames(answers) {
      if (answers) frames = { asked: answers.length, masked: answers.filter(({ result }) => result).length, silent: answers.filter(({ result }) => typeof result !== 'boolean' && result !== 'hidden').length };
    },
  };

  let ended;
  try {
    ended = await toggleComments(tab, from !== 'page', press);
  } catch (error) {
    // The browser's own words quote the page's address, so they go nowhere.
    ended = error instanceof TimedOut
      ? { result: 'timed-out', text: tooSlowLine(steps.at(-1).step, limit) }
      : { result: 'failed', reason: 'page-refuses', text: PAGE_REFUSES };
  }
  clearTimeout(slow);
  pressing.delete(tab.id);
  const { text, ...how } = ended;
  log.end({ ...how, steps, frames, ms: since(began) });
  if (text && !(quiet && ended.result === 'refused')) await sayLast(tab.id, text).catch(() => {});
  else unsay(tab.id);
}

const hasField = (password) => password === HAS_PASSWORD || password === HAS_HIDDEN_PASSWORD;

/** Takes the tool away from a page that has got something it must not be beside, and says why there and on the icon. */
async function closeBecause(tabId, documentId, reason) {
  if (pressing.has(tabId)) return; // Being taken away already; if not, the next send comes here again.
  const why = `The comment tool closed: ${reason}.`;
  pressing.set(tabId, () => why);
  try {
    const [frame] = await withTimeout(chrome.scripting.executeScript({ target: { tabId, documentIds: [documentId] }, injectImmediately: true, func: closeComments, args: [why] }), STEP_MS);
    if (!frame?.result?.error) await forgetOpen((id) => id === documentId);
    await noteOnIcon(tabId, frame?.result?.error ? `No comments here: ${reason}. ${frame.result.error}` : why);
  } catch {
    // The page is gone, and its tool with it; or it is stuck, and the next send comes here again.
  } finally {
    pressing.delete(tabId);
  }
}

let makingRecorder = null;
/**
 * The recorder's document, open from the browser's start so that Talk need not wait for it. The browser may close it, so
 * the tick and a press each open it again. One at a time: the browser refuses a second.
 */
function keepRecorder() {
  makingRecorder ??= (async () => {
    if (await chrome.offscreen.hasDocument()) return;
    await chrome.offscreen.createDocument({ url: 'src/page/recorder.html', reasons: ['USER_MEDIA'], justification: 'Records what you say after you press Talk.' });
  })().finally(() => { makingRecorder = null; });
  return makingRecorder;
}
// One that does not open here is tried again at the next tick, and a press says so.
const keepRecorderQuietly = () => { keepRecorder().catch(() => {}); };

/** Lets this one document of a page use the microphone for one recording. The first time, a tab asks for it. */
async function openRecorder(documentId) {
  try {
    await keepRecorder();
    const { granted } = await chrome.runtime.sendMessage({ type: 'recorder-allow', documentId });
    if (granted) return { ok: true };
  } catch {
    return { ok: false, error: 'The recorder did not start. Press Talk again.' };
  }
  await chrome.tabs.create({ url: chrome.runtime.getURL('src/page/mic.html') });
  return { ok: false, error: 'Allow the microphone in the tab that just opened, then press Talk again.' };
}

let askingStatus = null;
/** How the agent is, the same for every page, so all open tools share one request. */
function askStatus() {
  askingStatus ??= askHost('larry-status').then(({ sent, slow, ...answer }) => answer).finally(() => { askingStatus = null; });
  return askingStatus;
}

// A page can make the tool look for answers again and again, so the same question is asked once at a time.
const reading = new Map();

/** A page's tool sends or reads. The page is who the browser says it is, never who the message says. */
async function pageComment(message, sender) {
  const doc = (await openComments())[sender.documentId];
  const { error, url, article, ask, what } = toolRequest(message, sender, doc !== undefined && doc.tabId === sender.tab?.id);
  if (error) return { ok: false, error };
  const run = async () => {
    const sites = await askHost('page-chat-sites');
    const problem = siteProblem(url, sites) ?? (article ? siteProblem(article, sites) : null);
    if (problem) return { ok: false, error: problem };
    // Before the look for a password field: this holds nothing of the page, and that look, each minute, could close a tool
    // that nobody is using.
    if (ask === 'larry-status') return askStatus();
    // Last, so that as little time as can be passes before it goes.
    const password = await lookForPassword(sender.tab.id, sender.documentId);
    if (hasField(password)) setTimeout(() => closeBecause(sender.tab.id, sender.documentId, password)); // Once the tool has its answer.
    if (password) return { ok: false, error: password };
    if (ask === 'talk-open') return openRecorder(sender.documentId);
    const { sent, slow, ...answer } = await askHost(ask, what, ask === 'page-talk-send' ? TALK_ASK_MS : undefined);
    if (sent && ask !== 'page-chat-read') Object.assign(answer, { error: `${answer.error}, so it may have gone. Sending it again is safe`, unknown: true });
    return answer;
  };
  if (ask !== 'page-chat-read') return run();
  const key = JSON.stringify([sender.documentId, what]); // Each page is checked for itself.
  if (!reading.has(key)) reading.set(key, run().finally(() => reading.delete(key)));
  return reading.get(key);
}

async function endMarkers() {
  const ended = endedMarkers(await chrome.storage.local.get(null), Date.now());
  if (ended.length) await chrome.storage.local.remove(ended);
}

chrome.contextMenus.onClicked.addListener(({ menuItemId }, tab) => {
  if (menuItemId === COMMENT_PAGE) pressComments(tab);
  if (menuItemId === COMMENT_SELECTION) pressComments(tab, 'selection');
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await changingOpen;
  if (Object.values(await openComments()).some((doc) => doc.tabId === tabId)) await forgetOpen((_, doc) => doc.tabId === tabId);
});

// ---- R5: restoring a layout ----

async function restoreLayout(layout) {
  const errors = validateLayout(layout);
  if (errors.length) return { errors };
  const { windows, skipped } = planRestore(layout, await chrome.tabs.query({}));
  return { errors: [], skipped, ...(await restoreWindows(windows, chrome)) };
}

async function currentLayout() {
  const [windows, tabs, groups] = await Promise.all([
    chrome.windows.getAll(), chrome.tabs.query({}), chrome.tabGroups.query({}),
  ]);
  return buildLayout({ name: 'layout', windows, tabs, groups });
}

// ---- Messages from the banner, the Docs script and the page ----

const MESSAGE_HANDLERS = {
  'page-comment': (message, sender) => pageComment(message, sender),
  // Not waited for: the page needs no answer.
  'selection-click': async (_, sender) => {
    if (sender.frameId === 0 && (await getSettings()).clickToComment) pressComments(sender.tab, 'click');
  },
  'card-action': (message, sender) => runCardAction(message.action, sender.tab?.id),
  'doc-tab': async ({ url, name }) => {
    const { docTabs } = await chrome.storage.local.get('docTabs');
    // ponytail: one short string per named document tab ever seen, never pruned. Cap it if it ever shows up in
    // storage usage.
    await chrome.storage.local.set({ docTabs: updateDocTabs(docTabs ?? {}, url, name) });
  },
  'restore-layout': ({ layout }) => restoreLayout(layout),
};

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  const handler = sender.id === chrome.runtime.id ? MESSAGE_HANDLERS[message?.type] : null;
  if (!handler) return false;
  Promise.resolve(handler(message, sender)).then(respond, (error) => respond({ error: String(error) }));
  return true;
});

// ---- R8: the bridge ----

let bridgeUp = true;
let polling = false;
let pollAbort = null;

function bridgeUrl(settings, path) {
  return `http://127.0.0.1:${settings.bridgePort}${path}`;
}

// How tools/bridge.js tells the extension from a web page.
const BRIDGE_HEADERS = { 'x-browser-tab-helper': '1' };

async function logEvent(event, detail = {}) {
  const settings = await getSettings();
  if (!settings.bridgeEnabled || !bridgeUp) return;
  fetch(bridgeUrl(settings, '/event'), { method: 'POST', headers: BRIDGE_HEADERS, body: JSON.stringify({ event, ...detail }) }).catch(() => {});
}

function rowOf(tab) {
  return {
    id: tab.id, windowId: tab.windowId, index: tab.index, active: tab.active, pinned: tab.pinned, groupId: tab.groupId,
    title: tab.title, url: tab.url, status: tab.status,
  };
}

async function tabFor(command) {
  if (command.tab !== undefined) return chrome.tabs.get(command.tab);
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) throw new Error('no front tab');
  return tab;
}

async function readTab(tabId) {
  const results = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: pageControls,
    args: ['read'],
  });
  const frames = results
    .filter((frame) => frame.result)
    .map((frame) => ({ frameId: frame.frameId, ...frame.result }));
  return { frames, controls: numberControls(frames) };
}

const debuggerTabs = new Set();

// Attached only for the action and detached right after, so Chrome's "is debugging this browser" bar stays brief.
async function withDebugger(tabId, action) {
  const target = { tabId };
  await chrome.debugger.attach(target, '1.3');
  debuggerTabs.add(tabId);
  try {
    return await action(target);
  } finally {
    debuggerTabs.delete(tabId);
    await chrome.debugger.detach(target).catch(() => {});
  }
}

// For a command that ran out of time: its withDebugger may be stuck for good, so its finally cannot be relied on.
async function releaseDebuggers() {
  for (const tabId of [...debuggerTabs]) {
    debuggerTabs.delete(tabId);
    await withTimeout(chrome.debugger.detach({ tabId }), 2000).catch(() => {});
  }
}

async function clickControl(tabId, wanted, signal) {
  const { controls } = await readTab(tabId);
  const control = findControl(controls, wanted);
  if (!control) throw new Error(`no control matches ${JSON.stringify(wanted)}`);
  const [{ result: point }] = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [control.frameId] },
    func: pageControls,
    args: ['locate', control.localIndex],
  });
  if (point.error) throw new Error(point.error);
  if (point.clicked) return { label: control.label, via: 'dom' };

  // A page that was hung may recover long after the asker was told this failed. Do not click it then.
  signal?.throwIfAborted();
  await withDebugger(tabId, async (target) => {
    const mouse = (type, extra = {}) => chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', { type, x: point.x, y: point.y, ...extra });
    await mouse('mouseMoved');
    await mouse('mousePressed', { button: 'left', clickCount: 1 });
    await mouse('mouseReleased', { button: 'left', clickCount: 1 });
  });
  return { label: control.label, via: 'debugger' };
}

const BRIDGE_COMMANDS = {
  diag: async () => ({
    version: chrome.runtime.getManifest().version,
    id: chrome.runtime.id,
    tabs: (await chrome.tabs.query({})).length,
    windows: (await chrome.windows.getAll()).length,
    redundant: redundantCount(await chrome.tabs.query({}), RULES),
    hostConnected: hostPort !== null,
    settings: await getSettings(),
  }),
  tabs: async () => (await chrome.tabs.query({})).map(rowOf),
  duplicates: async () => duplicateGroups(await chrome.tabs.query({}), RULES)
    .map(({ key, keeper, extras }) => ({ key, keeper: rowOf(keeper), extras: extras.map(rowOf) })),
  activate: async (command) => {
    const tab = await tabFor(command);
    await focusTab(tab);
    return rowOf(tab);
  },
  close: async (command) => {
    await chrome.tabs.remove((await tabFor(command)).id);
    return { closed: true };
  },
  open: async ({ url }) => rowOf(await chrome.tabs.create({ url })),
  navigate: async (command) => rowOf(await chrome.tabs.update((await tabFor(command)).id, { url: command.url })),
  reload: async (command) => {
    await chrome.tabs.reload((await tabFor(command)).id);
    return { reloaded: true };
  },
  layout: currentLayout,
  'restore-layout': ({ layout }) => restoreLayout(layout),
  read: async (command) => {
    const tab = await tabFor(command);
    const { frames, controls } = await readTab(tab.id);
    return {
      id: tab.id,
      title: tab.title,
      url: tab.url,
      frames: frames.map(({ frameId, text }) => ({ frameId, text })),
      controls,
    };
  },
  click: async (command, signal) => clickControl((await tabFor(command)).id, command.target, signal),
  type: async (command) => withDebugger((await tabFor(command)).id, async (target) => {
    await chrome.debugger.sendCommand(target, 'Input.insertText', { text: command.text });
    return { typed: command.text.length };
  }),
  key: async (command) => withDebugger((await tabFor(command)).id, async (target) => {
    for (const event of keyEvents(command.key)) await chrome.debugger.sendCommand(target, 'Input.dispatchKeyEvent', event);
    return { pressed: command.key };
  }),
  screenshot: async (command) => {
    const tab = await tabFor(command);
    if (!tab.active) throw new Error(`tab ${tab.id} is not the active tab of its window; activate it first`);
    return { dataUrl: await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' }) };
  },
};

/**
 * Runs one command within its time limit. A hung page never answers script injection or CDP input, so without a limit
 * one command would hold the bridge and the debugger for good. The command itself cannot be cancelled, only abandoned.
 */
async function runBridgeCommand(command, limitMs) {
  const run = BRIDGE_COMMANDS[command.cmd];
  if (!run) return { id: command.id, error: `unknown command: ${command.cmd}` };
  const abandoned = new AbortController();
  let timer;
  const expired = new Promise((_, fail) => {
    timer = setTimeout(() => {
      abandoned.abort();
      fail(new Error(`${command.cmd} did not finish in ${Math.round(limitMs / 1000)} s. The page may be hung.`));
    }, limitMs);
  });
  try {
    return { id: command.id, result: await Promise.race([run(command, abandoned.signal), expired]) };
  } catch (error) {
    if (abandoned.signal.aborted) await releaseDebuggers();
    return { id: command.id, error: error.message ?? String(error) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One poll per alarm tick, and at once again after a command. The server holds an empty poll for about 25 s and an
 * asker for about 95 s, so a command landing between polls waits for the next tick rather than being lost. A dead
 * server costs one failed fetch.
 *
 * Switching off aborts a held poll, and the setting is read afresh before each poll and each command, so nothing runs
 * once it is off.
 */
async function pollBridge() {
  if (polling) return;
  polling = true;
  try {
    for (;;) {
      const settings = await getSettings();
      if (!settings.bridgeEnabled) return;
      pollAbort = new AbortController();
      const response = await fetch(bridgeUrl(settings, '/next'), {
        headers: BRIDGE_HEADERS,
        signal: AbortSignal.any([pollAbort.signal, AbortSignal.timeout(POLL_TIMEOUT_MS)]),
      });
      bridgeUp = true;
      if (response.status !== 200) return;
      const command = await response.json();
      const latest = await getSettings();
      const answer = latest.bridgeEnabled
        ? await runBridgeCommand(command, latest.bridgeCommandTimeoutMs)
        : { id: command.id, error: 'the bridge was switched off before this command ran' };
      await fetch(bridgeUrl(settings, '/result'), {
        method: 'POST',
        headers: BRIDGE_HEADERS,
        body: JSON.stringify(answer),
        signal: AbortSignal.timeout(POLL_TIMEOUT_MS),
      });
    }
  } catch {
    bridgeUp = false;
  } finally {
    polling = false;
    pollAbort = null;
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.settings) return;
  const before = withDefaults(changes.settings.oldValue);
  const after = withDefaults(changes.settings.newValue);
  if (before.bridgeEnabled && !after.bridgeEnabled) pollAbort?.abort();
  if (after.bridgeEnabled && !before.bridgeEnabled) {
    bridgeUp = true;
    pollBridge();
  }
});

// ---- R9: reload on change ----

async function hashWatchedFiles() {
  const parts = await Promise.all(WATCHED_FILES.map(async (path) => {
    const response = await fetch(chrome.runtime.getURL(path), { cache: 'no-store' });
    return `${path}\n${await response.text()}\n`;
  }));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(parts.join('')));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Whether a reload now would cut off a recording or words in some page's comment tool. Requests to the host do not count:
 * a host that never answers would put off the very reload that brings its repair.
 */
async function isInUse() {
  const pages = Object.entries(await openComments()).map(([documentId, { tabId }]) => withTimeout(
    chrome.scripting.executeScript({ target: { tabId, documentIds: [documentId] }, injectImmediately: true, func: commentsInUse }), SAY_MS,
  // A page that is gone or stuck cannot say. Waiting for it could put the reload off for good.
  ).then(([frame]) => frame?.result === true, () => false));
  return (await Promise.all(pages)).includes(true);
}

async function reloadIfChanged() {
  // The rules are in src/lib/reload.js; this hashes, reads storage and calls Chrome.
  if (isPacked(chrome.runtime.getManifest())) return;
  const { autoReload } = await getSettings();
  let current;
  try {
    current = await hashWatchedFiles();
  } catch {
    return; // A file mid-save or deleted: look again on the next tick.
  }
  const { fileHash } = await chrome.storage.local.get('fileHash');
  const { store, reload } = reloadDecision({ autoReload, current, stored: fileHash });
  if (reload && await isInUse()) return; // The old hash stays, so the next tick looks again.
  if (store !== null) await chrome.storage.local.set({ fileHash: store });
  if (!reload) return;

  const [listTab] = await chrome.tabs.query({ url: LIST_URL });
  const reopenList = reopenRecord(listTab);
  if (reopenList) await chrome.storage.local.set({ reopenList });
  logEvent('self-reload');
  chrome.runtime.reload();
}

async function reopenListAfterReload() {
  const { reopenList } = await chrome.storage.local.get('reopenList');
  if (!reopenList) return;
  await chrome.storage.local.remove('reopenList');
  const [existing] = await chrome.tabs.query({ url: LIST_URL });
  if (existing) return;
  const properties = { url: LIST_URL, windowId: reopenList.windowId, index: reopenList.index, active: reopenList.active };
  await chrome.tabs.create(properties).catch(() => chrome.tabs.create({ url: LIST_URL }));
}

// ---- The tick, and start-up ----

chrome.alarms.onAlarm.addListener(async ({ name }) => {
  if (name === MARKERS_ALARM) await endMarkers();
  if (name !== TICK_ALARM) return;
  keepRecorderQuietly();
  connectHost();
  handOver();
  await reloadIfChanged();
  await pollBridge();
});

// Chrome only starts a worker for an event it has a listener for. The first does nothing but ensure it runs, and so runs
// start() below, when the browser starts rather than at the next tab event. The second does so after a reload too.
chrome.runtime.onStartup.addListener(() => {});
chrome.runtime.onInstalled.addListener(async () => {
  // Chrome keeps the entry between runs of the worker.
  await chrome.contextMenus.removeAll();
  chrome.contextMenus.create({ id: COMMENT_PAGE, title: 'Comment on this page', contexts: ['action', 'page'] });
  chrome.contextMenus.create({ id: COMMENT_SELECTION, title: 'Comment on “%s”', contexts: ['selection'] });
  // The browser puts it only into pages that load from now on. Those open already would lose the click at every update.
  const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'], discarded: false });
  for (const { id } of tabs) chrome.scripting.executeScript({ target: { tabId: id }, files: ['src/content/selection-click.js'] }).catch(() => {});
});

async function start() {
  keepRecorderQuietly();
  if (!(await chrome.alarms.get(TICK_ALARM))) {
    await chrome.alarms.create(TICK_ALARM, { periodInMinutes: 0.5 });
  }
  if (!(await chrome.alarms.get(MARKERS_ALARM))) {
    await chrome.alarms.create(MARKERS_ALARM, { delayInMinutes: 1, periodInMinutes: 24 * 60 });
  }
  connectHost();
  scheduleBadge();
  await reopenListAfterReload();
  await reloadIfChanged();
  await pollBridge();
}

start();
