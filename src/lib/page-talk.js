// R11: Talk, a recording made while pointing at a page. What leaves this Mac about it, and the server's own limits.
import { cutTitle, pageAddress } from './page-chat.js';

// The server takes 12 MB in all.
const AUDIO_MAX = 11 * 1024 * 1024;
const TEXT_MAX = 20_000;
const SAMPLES_MAX = 5000;
const TARGETS_MAX = 2000;

const isText = (value, max) => typeof value === 'string' && value.length <= max;
const isTime = (value) => Number.isFinite(value) && value >= 0 && value <= 10 * 60 * 1000;

/** Only the fields Talk has, so nothing else a caller holds can go along: not an element's id, for one. */
export function pickTalk({ page_url, title, id, mime, audio, duration_ms, trace, targets, text, text_whole }) {
  const listed = (list, pick) => (Array.isArray(list) ? list.map((item) => pick(item ?? {})) : []);
  return {
    page_url, title, id, mime, audio, duration_ms, text, text_whole,
    trace: listed(trace, ({ t, k, p, x, y, i, w }) => ({ t, k, p, x, y, i, w })),
    targets: listed(targets, ({ tag, heading, quote }) => ({ tag, heading, quote })),
  };
}

/** What is wrong with a recording to send, or null, in words that can be shown. */
export function talkProblem({ title, id, mime, audio, duration_ms, trace, targets, text }) {
  if (!isText(audio, Infinity) || audio === '' || !/^[A-Za-z0-9+/]+={0,2}$/.test(audio)) return 'the recording is empty';
  if (audio.length > AUDIO_MAX) return 'the recording is too long to send';
  if (typeof title !== 'string') return 'the title is not text';
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) return 'the recording has no proper id';
  if (!isText(mime, 100) || !/^audio\/[a-z0-9.+-]+(;[ a-z0-9=.+,-]*)?$/i.test(mime)) return 'the recording is of no known kind';
  if (!isTime(duration_ms)) return 'the recording has no proper length';
  if (trace.length > SAMPLES_MAX || targets.length > TARGETS_MAX) return 'the recording points at too much';
  if (text !== undefined && !isText(text, TEXT_MAX)) return 'the words are too long';
  return null;
}

/** The POST for one recording, or null. */
export function talkRequest(talk) {
  const page = pageAddress(talk.page_url);
  if (!page) return null;
  const body = { ...pickTalk(talk), page_url: page.url, title: cutTitle(talk.title) };
  if (page.keepQuery.length) body.keep_query = page.keepQuery;
  return { path: '/point-review', body };
}
