// R7: which window a page answer came from.

/** The window field of an answer, or undefined when any part of it is not known: a reader must never be given a guess. */
export function windowField(tab, win) {
  const { left, top, width, height } = win ?? {};
  if (typeof tab?.incognito !== 'boolean' || ![left, top, width, height].every(Number.isFinite)) return undefined;
  return { incognito: tab.incognito, left, top, width, height };
}

/** Whether two looks at the front tab saw the same page in the same window. */
export function sameFront(before, after) {
  return Boolean(before && after) && ['id', 'windowId', 'url', 'incognito'].every((key) => before[key] === after[key]);
}
