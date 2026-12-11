// Chart tiles and the pictures drawn with them (own soundings, survey depths, images…) come from
// Rust, which draws them on a few worker threads in the order asked. When the map gives a tile
// up (you panned or zoomed on before it came), Rust didn't hear of it and drew it anyway, so
// after a few quick zooms the tiles of the view you were looking at waited behind a hundred
// others. Tiles are fetched here instead, through MapLibre's custom protocols: a tile the map
// gives up is passed to Rust (`tiles_cancel`), which drops it if it hasn't started on it yet.

/** The protocol the map's tile sources use: `tpq://` and then the tile's own address. */
export const PROTOCOL = "tpq";

/** A tile address as the map's sources take it (fetched through `setupTileFetch`). */
export const tileUrl = (url) => `${PROTOCOL}://${url}`;

/**
 * Register the protocol. `invokeFn` and `fetchFn` are the app's (or a test's); `later` runs the
 * batched cancel (one `tiles_cancel` for all the tiles given up in a pan or zoom).
 */
export function setupTileFetch(maplibregl, { invokeFn, fetchFn = (...a) => fetch(...a), later = (f) => setTimeout(f, 0) }) {
  let gone = [];
  let queued = false;
  const flush = () => {
    queued = false;
    const paths = gone;
    gone = [];
    if (paths.length) Promise.resolve(invokeFn("tiles_cancel", { paths })).catch(() => {});
  };
  maplibregl.addProtocol(PROTOCOL, async (params, abort) => {
    const url = params.url.slice(PROTOCOL.length + 3);
    let done = false;
    const onAbort = () => {
      if (done) return;
      try { gone.push(new URL(url).pathname); } catch { return; }
      if (!queued) { queued = true; later(flush); }
    };
    abort.signal.addEventListener("abort", onAbort, { once: true });
    try {
      const r = await fetchFn(url, { signal: abort.signal, cache: "no-store" });
      if (!r.ok) {
        const e = new Error(`${r.status} ${r.statusText || ""}`.trim());
        e.status = r.status;
        throw e;
      }
      return { data: await r.arrayBuffer() };
    } finally {
      done = true;
      abort.signal.removeEventListener("abort", onAbort);
    }
  });
}
