// What the window spends its time on while the chart fills in, written to chart-tiles.log beside
// the Rust side's tile times (only while TWEEDPLOT_TILE_LOG is set: `ui_log` is quiet otherwise).
// Rust may have drawn every tile of a view in three seconds while the chart takes fifteen to
// appear: this shows where the rest goes (long tasks on the page's thread, symbol images made on
// demand, tiles loaded per source, and how long after a move the chart settled).

import { isFollow } from "./settle.js";

/** A frame this long is a stutter you'd notice (logged on its own line). */
const STUTTER_MS = 250;
/** A command answered this slowly is named in the log line (its slowest answer). */
const SLOW_CMD_MS = 150;

export function setupPerfWatch(map, { invokeFn, every = 1000, now = () => performance.now() }) {
  const log = (text) => Promise.resolve(invokeFn("ui_log", { text })).catch(() => {});
  const fresh = () => ({ loaded: {}, img: {}, longN: 0, longMs: 0, longMax: 0, scripts: {}, render: 0, layout: 0, frameMax: 0, cmds: {} });
  let s = fresh();
  // the wait that matters is from the end of the last move (the hand off the mouse) to a settled
  // chart; the time from the first move is the gesture as well (several drags before the map idles)
  let moveAt = null, endAt = null;
  map.on("movestart", (e) => { if (!isFollow(e) && moveAt == null) moveAt = now(); });
  map.on("moveend", (e) => { if (moveAt != null && !isFollow(e)) endAt = now(); });
  map.on("idle", () => {
    if (moveAt == null) return;
    const t = now(), end = endAt ?? moveAt;
    log(`ui: chart settled ${Math.round(t - end)} ms after the move ended (moving ${Math.round(end - moveAt)} ms; zoom ${map.getZoom().toFixed(1)})`);
    moveAt = endAt = null;
  });
  map.on("sourcedata", (e) => {
    if (e.tile?.state === "loaded") s.loaded[e.sourceId] = (s.loaded[e.sourceId] || 0) + 1;
  });
  try {
    new PerformanceObserver((list) => {
      for (const t of list.getEntries()) {
        s.longN++;
        s.longMs += t.duration;
        s.longMax = Math.max(s.longMax, t.duration);
      }
    }).observe({ type: "longtask", buffered: false });
  } catch { /* no long-task timing in this WebView */ }
  // which scripts the long frames ran (Chromium's long animation frame timing): the function and
  // file of each, and the frame's own drawing (the map's rendering is mostly that)
  try {
    new PerformanceObserver((list) => {
      for (const f of list.getEntries()) {
        let inScripts = 0;
        for (const sc of f.scripts || []) {
          const file = String(sc.sourceURL || "").split(/[/?#]/).filter(Boolean).pop() || "?";
          const k = `${sc.sourceFunctionName || sc.invoker || "?"}@${file}`;
          s.scripts[k] = (s.scripts[k] || 0) + sc.duration;
          inScripts += sc.duration;
        }
        s.render += Math.max(0, f.duration - inScripts);
        // of which the browser's style, layout and paint (and handing the frame to the GPU)
        if (f.styleAndLayoutStart > 0) s.layout += Math.max(0, f.startTime + f.duration - f.styleAndLayoutStart);
        s.frameMax = Math.max(s.frameMax, f.duration);
        // a stutter you'd notice: said on its own line, with what it was spent on
        if (f.duration >= STUTTER_MS) {
          const top = (f.scripts || []).slice().sort((a, b) => b.duration - a.duration).slice(0, 3)
            .map((sc) => `${sc.sourceFunctionName || sc.invoker || "?"}@${String(sc.sourceURL || "").split(/[/?#]/).filter(Boolean).pop() || "?"} ${Math.round(sc.duration)} ms`).join(", ");
          const paint = f.styleAndLayoutStart > 0 ? Math.round(f.startTime + f.duration - f.styleAndLayoutStart) : 0;
          log(`ui: stutter: a frame of ${Math.round(f.duration)} ms at zoom ${map.getZoom().toFixed(1)}${map.isMoving?.() ? " (moving)" : ""}: `
            + `scripts ${Math.round(inScripts)} ms${top ? ` (${top})` : ""}, style, layout and paint ${paint} ms, other ${Math.max(0, Math.round(f.duration - inScripts - paint))} ms`);
        }
      }
    }).observe({ type: "long-animation-frame", buffered: false });
  } catch { /* not in this WebView */ }
  // the app's commands that took a while to answer (their JSON is read on this thread when it
  // comes: "Response.json.then" in the long frames is that)
  try {
    const tauri = globalThis.window?.__TAURI_INTERNALS__;
    if (tauri?.invoke && !tauri.invoke.perfWatched) {
      const inner = tauri.invoke.bind(tauri);
      const timed = (cmd, ...rest) => {
        const t0 = now();
        const p = inner(cmd, ...rest);
        if (cmd === "ui_log" || !p?.finally) return p;
        return p.finally(() => {
          const ms = now() - t0;
          if (ms < SLOW_CMD_MS) return;
          const c = s.cmds[cmd] || (s.cmds[cmd] = { n: 0, ms: 0 });
          c.n++;
          c.ms = Math.max(c.ms, ms);
        });
      };
      timed.perfWatched = true;
      tauri.invoke = timed;
    }
  } catch { /* not in Tauri (tests) */ }
  // a busy page runs the timer late: the line says how long it really covers
  let lineAt = now();
  setInterval(() => {
    const t = now(), span = Math.round(t - lineAt);
    lineAt = t;
    const loaded = Object.entries(s.loaded).map(([k, n]) => `${k} ${n}`).join(", ");
    const img = Object.entries(s.img).sort((a, b) => b[1].ms - a[1].ms).slice(0, 5)
      .map(([k, v]) => `${k} ${v.n} in ${Math.round(v.ms)} ms`).join(", ");
    const scripts = Object.entries(s.scripts).sort((a, b) => b[1] - a[1]).slice(0, 4)
      .map(([k, ms]) => `${k} ${Math.round(ms)} ms`).join(", ");
    const cmds = Object.entries(s.cmds).sort((a, b) => b[1].ms - a[1].ms).slice(0, 5)
      .map(([k, v]) => `${k}${v.n > 1 ? ` ×${v.n}` : ""} ${Math.round(v.ms)} ms`).join(", ");
    if (s.longN || img || scripts || cmds) {
      log(`ui: last ${span > every * 1.5 ? span : every} ms: long tasks ${s.longN} (${Math.round(s.longMs)} ms, longest ${Math.round(s.longMax)} ms)`
        + `${scripts ? `; long frames: scripts ${scripts}; other work ${Math.round(s.render)} ms (style, layout and paint ${Math.round(s.layout)} ms; longest frame ${Math.round(s.frameMax)} ms)` : ""}`
        + `${cmds ? `; slow commands: ${cmds}` : ""}`
        + `${img ? `; images made: ${img}` : ""}${loaded ? `; tiles loaded: ${loaded}` : ""}`);
    }
    s = fresh();
  }, every);
  return {
    /** Wrap the missing-image resolver: how many images of each kind were made, and how long they took. */
    timeImages(resolve) {
      return (id) => {
        const t0 = now();
        try { return resolve(id); } finally {
          const kind = String(id).split(/[:|]/)[0] || "?";
          const k = s.img[kind] || (s.img[kind] = { n: 0, ms: 0 });
          k.n++;
          k.ms += now() - t0;
        }
      };
    },
  };
}
