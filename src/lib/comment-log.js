// R11: what the log of Comment clicks may hold. The worker makes the entries and the host cleans each one again before it
// writes it, so nothing but these names, numbers and a site's name can reach the file.
export const CLICK_STEPS = ['sites', 'address', 'password', 'own-tool', 'page-script', 'prepare', 'tool', 'show', 'select', 'close'];
export const CLICK_RESULTS = ['shown', 'closed', 'refused', 'failed', 'timed-out', 'repeated'];
export const CLICK_REASONS = [
  'private-window', 'not-a-web-page', 'not-loaded-yet', 'helper-missing', 'helper-silent', 'broken-block-list', 'blocked-site',
  'password-field', 'hidden-password-field', 'password-unchecked', 'own-tool', 'already-open', 'pdf', 'old-tool', 'no-start',
  'not-selected', 'not-saved', 'page-refuses',
];

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const oneOf = (list) => (value) => list.includes(value);
const matching = (pattern) => (value) => typeof value === 'string' && pattern.test(value);
/** What may be in an entry besides its steps and frames. Anything else is left out. */
const FIELDS = {
  at: matching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
  click: isCount,
  event: oneOf(['start', 'end']),
  version: matching(/^[\d.]{1,23}$/),
  site: matching(/^[a-z0-9._-]{1,253}$|^\[[0-9a-f:.]{2,45}\]$/),
  from: oneOf(['page', 'selection', 'click']),
  result: oneOf(CLICK_RESULTS),
  reason: oneOf(CLICK_REASONS),
  ms: isCount,
};
const FRAMES = ['asked', 'masked', 'silent'];

/** The entry with only what the log may hold, or null when it says of no click what happened. */
export function cleanClick(entry) {
  if (entry === null || typeof entry !== 'object') return null;
  const clean = {};
  for (const [name, isFine] of Object.entries(FIELDS)) if (isFine(entry[name])) clean[name] = entry[name];
  if (clean.click === undefined || !clean.event || !clean.at) return null;
  if (Array.isArray(entry.steps)) {
    clean.steps = entry.steps.filter((step) => CLICK_STEPS.includes(step?.step) && isCount(step.ms)).slice(0, 20).map(({ step, ms }) => ({ step, ms }));
  }
  if (FRAMES.every((name) => isCount(entry.frames?.[name]))) clean.frames = Object.fromEntries(FRAMES.map((name) => [name, entry.frames[name]]));
  return clean;
}

/** The site's name, without port, path or query. Nothing for a private window or for what is no web page. */
export function clickSite({ url, incognito }) {
  if (incognito || !URL.canParse(url ?? '')) return undefined;
  const { protocol, hostname } = new URL(url);
  return protocol === 'http:' || protocol === 'https:' ? hostname : undefined;
}
