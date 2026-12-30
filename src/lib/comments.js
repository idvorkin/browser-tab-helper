import { DEFAULT_SETTINGS } from './settings.js';

// R7: what a tool may do with a page's own comments: the fields each action needs, and how long the page gets.
// Sending may wait for another machine, so it gets longer.
export const COMMENT_ACTIONS = {
  list: { needs: [], ms: 1500 },
  add: { needs: ['note'], ms: 1500 },
  edit: { needs: ['id', 'note'], ms: 1500 },
  remove: { needs: ['id'], ms: 1500 },
  show: { needs: ['id'], ms: 1500 },
  send: { needs: [], ms: DEFAULT_SETTINGS.commentSendTimeoutMs },
  chat: { needs: [], ms: 10_000 },
};

/** What to say when no answer came: the page may have done it, so nobody should just try again. */
export function noAnswer(action) {
  return action === 'send'
    ? 'outcome unknown: the page did not answer in time, so the comments may or may not have been sent. Look at the page before sending again'
    : 'outcome unknown: the page did not answer in time. Look at it before trying again';
}
