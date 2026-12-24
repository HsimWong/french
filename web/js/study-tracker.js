// Active study-time tracker.
//
// Counts only time that is genuinely spent studying: the tab must be visible,
// the user must have interacted within IDLE_MS, and the current route must be
// a learning page. Accumulated seconds are flushed to the server in small
// batches, keyed by course so switching books mid-session stays accurate.
// Tools/homework/lesson-notes have no course attribution, so they are sent
// with a bucket instead and counted in the overall totals only.

import { api, state } from './ui-core.js';

const TICK_MS = 5000;       // check every 5 s
const IDLE_MS = 60_000;     // stop counting after 1 min without interaction
const FLUSH_AT = 20;        // send when a bucket has 20+ pending seconds
const MAX_TICK = 8;         // ignore long timer suspensions (sleep / background)

// Everything that is actual study work: reading, exercises, reviewing a
// submitted attempt, revision pages, and looking words up.
const LEARNING = /^\/(chapter|exercise|course|chapters|notes|attempt|result|revision|dictionary)(\/|$)/;
const TOOLS = /^\/(tools|homework|lesson-notes)(\/|$)/;

let lastActivity = Date.now();
let lastTick = Date.now();
let pending = new Map();   // key -> { course_id? | bucket?, seconds }
let sending = false;

for (const ev of ['pointerdown', 'keydown', 'scroll', 'mousemove', 'touchstart']) {
  window.addEventListener(ev, () => { lastActivity = Date.now(); }, { passive: true });
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') lastTick = Date.now();
  else flush(true);
});
window.addEventListener('pagehide', () => flush(true, true));

function currentCourse() {
  let id = Number(state.courseId);
  if (!Number.isFinite(id) || id <= 0) {
    id = Number(sessionStorage.getItem('fp.courseId'));
  }
  return Number.isFinite(id) && id > 0 ? id : 0;
}

function currentPath() {
  const raw = location.hash.slice(1) || '/';
  return raw.split('?')[0] || '/';
}

function currentBucket(path) {
  if (!TOOLS.test(path)) return '';
  const parts = path.split('/').filter(Boolean);
  return parts[0] === 'tools' && parts[1] ? `tools/${parts[1]}` : parts[0];
}

function keyOf(item) {
  return item.bucket ? 'b:' + item.bucket : 'c:' + item.course_id;
}

function add(courseId, bucket, seconds) {
  // The API takes an integer number of seconds. A fractional value makes
  // encoding/json reject the whole request with 400, which is what silently
  // threw away every heartbeat before.
  seconds = Math.round(seconds);
  if ((!bucket && !courseId) || seconds <= 0) return;
  const key = bucket ? 'b:' + bucket : 'c:' + courseId;
  const item = pending.get(key) || { seconds: 0 };
  if (bucket) item.bucket = bucket;
  else item.course_id = courseId;
  item.seconds += seconds;
  pending.set(key, item);
}

async function flush(force = false, useBeacon = false) {
  if (sending || pending.size === 0) return;
  const batch = [];
  for (const item of pending.values()) {
    if (force || item.seconds >= FLUSH_AT) batch.push(item);
  }
  if (!batch.length) return;
  for (const item of batch) pending.delete(keyOf(item));

  if (useBeacon && navigator.sendBeacon) {
    // Beacon survives page unload; fetch may be cancelled mid-flight. The
    // endpoint accepts one record per call, so send a beacon for each key.
    for (const item of batch) {
      navigator.sendBeacon('api/study/ping',
        new Blob([JSON.stringify(item)], { type: 'application/json' }));
    }
    return;
  }

  sending = true;
  for (const item of batch) {
    try {
      await api('api/study/ping', {
        method: 'POST',
        body: JSON.stringify(item),
      });
    } catch (_) {
      // Put it back if the request failed for a reason other than auth; the
      // next tick will retry. A 401 is handled by api() (redirect to login).
      if (!force) add(item.course_id, item.bucket, item.seconds);
    }
  }
  sending = false;
  if (force && pending.size) flush(true);
}

function tick() {
  const now = Date.now();
  const elapsed = Math.min((now - lastTick) / 1000, MAX_TICK);
  lastTick = now;
  const path = currentPath();
  if (
    document.visibilityState === 'visible' &&
    (LEARNING.test(path) || TOOLS.test(path)) &&
    now - lastActivity <= IDLE_MS
  ) {
    add(currentCourse(), currentBucket(path), Math.max(0, elapsed));
  }
  flush();
}

window.setInterval(tick, TICK_MS);
