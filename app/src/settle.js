// The chart following the boat moves it a little on every position fix (up to ten times a
// second). Those moves are tagged (FOLLOW, as the movement's event data), so work that only
// needs doing once the chart has been somewhere new for a while isn't done on each of them.

/** Event data for the boat-follow moves: `map.easeTo(options, FOLLOW)`. */
export const FOLLOW = Object.freeze({ tpFollow: true });

/** Whether a movement event (movestart, move, moveend) is a boat-follow move. */
export const isFollow = (e) => !!e?.tpFollow;

/**
 * `fn(e)` on `moveend`: at once after the skipper's own moves (pan, zoom, a button), and after
 * boat-follow moves at most once every `followMs` (the last of them, when the time is up).
 * A move of the skipper's own cancels a follow run still waiting (it has just run `fn`).
 */
export function onSettled(map, fn, followMs = 10000) {
  let last = 0, timer = null;
  map.on("moveend", (e) => {
    if (!isFollow(e)) {
      clearTimeout(timer);
      timer = null;
      last = Date.now();
      fn(e);
      return;
    }
    if (timer) return;
    timer = setTimeout(() => { timer = null; last = Date.now(); fn(e); }, Math.max(0, last + followMs - Date.now()));
  });
}
