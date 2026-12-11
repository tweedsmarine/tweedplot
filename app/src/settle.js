// The chart following the boat moves it a little on every position fix (up to ten times a
// second). Those moves are tagged (FOLLOW, as the movement's event data), so work that only
// needs doing once the chart has been somewhere new for a while isn't done on each of them.
//
// After a move of the skipper's own, about fifteen modules redraw something for the new view
// (weather, laylines, rings, labels, images, AIS…). Run in one go, in the same task as the end of
// the drag, they made the chart stop for a moment after even a small pan. They now wait until
// the chart has been still for SETTLE_MS, then run one per animation frame; a new move puts the
// rest off again, and each runs once however many moves there were.

/** Event data for the boat-follow moves: `map.easeTo(options, FOLLOW)`. */
export const FOLLOW = Object.freeze({ tpFollow: true });

/** Whether a movement event (movestart, move, moveend) is a boat-follow move. */
export const isFollow = (e) => !!e?.tpFollow;

/** How long the chart has to stay still after a move of the skipper's own. */
export const SETTLE_MS = 120;

const frame = (f) => (typeof requestAnimationFrame === "function" ? requestAnimationFrame(f) : setTimeout(f, 16));

// per map: the handlers waiting to run (in the order they were set up), and the timer
const queues = new WeakMap();
function queueFor(map) {
  let q = queues.get(map);
  if (!q) {
    q = { waiting: new Map(), timer: null, draining: false };
    queues.set(map, q);
  }
  return q;
}
function drain(map, q) {
  q.timer = null;
  if (q.draining) return;
  q.draining = true;
  const step = () => {
    // moving again: the rest wait for that move to end
    if (map.isMoving?.()) { q.draining = false; return; }
    const next = q.waiting.entries().next();
    if (next.done) { q.draining = false; return; }
    const [fn, e] = next.value;
    q.waiting.delete(fn);
    try { fn(e); } catch (err) { console.error(err); }
    frame(step);
  };
  step();
}

/**
 * `fn(e)` on `moveend`: once the chart has settled after the skipper's own moves (pan, zoom, a
 * button), and after boat-follow moves at most once every `followMs` (the last of them, when the
 * time is up). A move of the skipper's own cancels a follow run still waiting.
 */
export function onSettled(map, fn, followMs = 10000) {
  let last = 0, timer = null;
  const q = queueFor(map);
  map.on("moveend", (e) => {
    if (!isFollow(e)) {
      clearTimeout(timer);
      timer = null;
      last = Date.now();
      q.waiting.delete(fn);
      q.waiting.set(fn, e);
      clearTimeout(q.timer);
      q.timer = setTimeout(() => drain(map, q), SETTLE_MS);
      return;
    }
    if (timer) return;
    timer = setTimeout(() => { timer = null; last = Date.now(); fn(e); }, Math.max(0, last + followMs - Date.now()));
  });
}
