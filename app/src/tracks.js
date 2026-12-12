// Library > Tracks: tracks recorded from Signal K and tracks imported from GPX.
// Shown on the chart in their own colours; optionally a dot where each track's
// boat was at the weather time (replays and comparisons); click a track for the
// time, SOG and COG there. The recorder itself runs in Rust (it keeps logging
// while plotting is paused); this module starts and stops it and shows its progress.
import { placing } from "./modes.js";
import { infoBox } from "./infobox.js";
import { seaScale } from "./weather.js";
import { ownSoundingsScale } from "./pbathy.js";
import { invoke } from "@tauri-apps/api/core";
import * as activity from "./activity.js";
import { exportLibraryFile } from "./library.js";
import { libList, monthTest, dateTest } from "./liblist.js";
import { trackInTrip, onTrips, tripsShown, onTripsShown } from "./tripstore.js";
import { floatDrag } from "./floatdrag.js";
import { sharedTest, sharedActive, sharedState, onShared } from "./libfilter.js";
import { listen } from "@tauri-apps/api/event";
import { askDepthRef, setDepthRef, DEPTH_REF } from "./depthref.js";
import { hoverCursor } from "./hover.js";
import { relay } from "./relay.js";
import { stamp } from "./timefmt.js";

const KEY = "racenav.tracks";
const PALETTE = ["#d35400", "#8e44ad", "#16a085", "#c0392b", "#2c3e50", "#27ae60", "#2980b9", "#b7950b"];
const empty = { type: "FeatureCollection", features: [] };

const fmtTime = (t) => (t == null ? "–" : stamp(t));
const fmtClock = (t) => stamp(t);
function fmtDur(s) {
  if (s == null || s <= 0) return "";
  const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60);
  return h >= 24 ? `${Math.floor(h / 24)} d ${h % 24} h` : h ? `${h} h ${String(m).padStart(2, "0")} m` : `${m} min`;
}

export function setupTracks(map, { before, getTime, onTime, status }) {
  let drawnSet = new Set(), suppressed = new Set(); // the tracks drawn; those hidden by hand from a filter's
  const MAX_AUTO = 200;
  const SHARED_TRK = { time: (t) => (t.stats?.start ? [t.stats.start, t.stats.end ?? t.stats.start] : null), inTrip: trackInTrip };
  const $ = (id) => document.getElementById(id);
  const prefs = { shown: [], atTime: true, colourBy: "track", filter: {}, width: 2 };
  try { Object.assign(prefs, JSON.parse(localStorage.getItem(KEY) || "{}")); } catch { /* ignore */ }
  prefs.filter ||= {};
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(prefs)); } catch { /* ignore */ } };

  let list = []; // summaries
  const cache = new Map(); // id -> { segments: [[lon, lat, t, sog, cog]...] }
  let rec = { on: false };

  // ---------- chart ----------------------------------------------------------
  map.addSource("trk-lines", { type: "geojson", data: empty });
  map.addSource("trk-now", { type: "geojson", data: empty });
  map.addLayer({ id: "trk-lines", type: "line", source: "trk-lines", layout: { "line-join": "round", "line-cap": "round" },
    paint: { "line-color": ["get", "colour"], "line-width": 2.2, "line-opacity": 0.9 } }, before);
  map.addLayer({ id: "trk-now", type: "circle", source: "trk-now",
    paint: { "circle-radius": 5, "circle-color": ["get", "colour"], "circle-stroke-color": "#fff", "circle-stroke-width": 1.5 } }, before);

  const colourOf = (t) => t.colour || PALETTE[Math.abs([...t.id].reduce((a, c) => a * 31 + c.charCodeAt(0), 7)) % PALETTE.length];

  async function load(id) {
    if (!cache.has(id)) cache.set(id, await invoke("track_get", { id }));
    return cache.get(id);
  }

  async function draw() {
    const feats = [];
    const shown = [];
    const drawn = drawnTracks();
    drawnSet = new Set(drawn.map((t) => t.id));
    try { trackList.redraw(); } catch { /* the list isn't made yet */ }
    for (const t of drawn) {
      try { shown.push([t, await load(t.id)]); } catch { /* gone */ }
    }
    const by = BY[prefs.colourBy];
    range = by ? rangeOf(by, shown) : null;
    const own = by?.own ? ownSoundingsScale() : null;
    // own soundings colours: their range, everything outside it in the end colours
    const f = own ? range && { lo: own.lo, hi: own.hi, tg: NaN } : range && filterOf(range);
    for (const [t, d] of shown) {
      const colour = colourOf(t);
      for (const seg of d.segments) {
        if (seg.length < 2) continue;
        if (!f) { feats.push({ type: "Feature", properties: { id: t.id, colour }, geometry: { type: "LineString", coordinates: seg.map((p) => [p[0], p[1]]) } }); continue; }
        // runs of fixes in the same colour step: one line each, not one per fix. Each run is
        // "in" the band (coloured), "out" of it (thin grey) or without a value (grey).
        const step = Math.max(range.q, (f.hi - f.lo) / 200);
        const key = (p) => {
          const v = p[by.i];
          if (v == null) return "none";
          if (own) return Math.round((Math.min(f.hi, Math.max(f.lo, v)) - f.lo) / step);
          if (v < f.lo || v > f.hi) return "out";
          return Math.round((v - f.lo) / step);
        };
        let start = 0, k0 = key(seg[0]);
        for (let k = 1; k <= seg.length; k++) {
          const kk = k < seg.length ? key(seg[k]) : undefined;
          if (kk !== k0 || k === seg.length) {
            const run = seg.slice(start, Math.min(k + 1, seg.length)).map((p) => [p[0], p[1]]);
            if (run.length > 1) {
              const props = { id: t.id };
              if (typeof k0 === "number") {
                props.v = Math.min(f.hi, f.lo + k0 * step);
                if (Math.abs(props.v - f.tg) <= step / 2 + 1e-9) props.tg = 1;
              } else props.x = k0;
              feats.push({ type: "Feature", properties: props, geometry: { type: "LineString", coordinates: run } });
            }
            start = k; k0 = kk;
          }
        }
      }
    }
    if (f && own) {
      map.setPaintProperty("trk-lines", "line-color", ["case", ["has", "v"], ["interpolate", ["linear"], ["get", "v"], ...own.stops.flat()], NO_VALUE]);
      map.setPaintProperty("trk-lines", "line-width", ["case", ["has", "v"], prefs.width * 1.2, Math.max(0.8, prefs.width * 0.55)]);
      map.setPaintProperty("trk-lines", "line-opacity", ["case", ["has", "v"], 0.95, 0.6]);
    } else if (f) {
      const sc = seaScale(f);
      map.setPaintProperty("trk-lines", "line-color", ["case", ["has", "v"], ["interpolate", ["linear"], ["get", "v"], ...sc.flat()], NO_VALUE]);
      const w = prefs.width;
      map.setPaintProperty("trk-lines", "line-width", ["case", ["has", "tg"], w * 2.3, ["has", "v"], w * 1.2, Math.max(0.8, w * 0.55)]);
      map.setPaintProperty("trk-lines", "line-opacity", ["case", ["has", "v"], 0.95, 0.6]);
    } else {
      map.setPaintProperty("trk-lines", "line-color", ["get", "colour"]);
      map.setPaintProperty("trk-lines", "line-width", prefs.width);
      map.setPaintProperty("trk-lines", "line-opacity", 0.9);
    }
    map.getSource("trk-lines").setData({ type: "FeatureCollection", features: feats });
    drawFilter(by, shown.length);
    drawNow();
  }

  // ---------- colour by sea temperature, depth or speed ----------------------------------
  // The same filter as the GRIB sea layers (Weather drawer): the outer pointers set the
  // lowest and highest coloured, the middle one the target (drawn bold); the same colours.
  const NO_VALUE = "#9aa3a8";
  // fix layout from track_get: [lon, lat, t, sog, cog, depth, temp]
  const BY = {
    temp: { i: 6, name: "Sea temperature", unit: "°C" },
    depth: { i: 5, name: "Depth", unit: "m" },
    // depth in the own soundings colours and range (Chart data › Own soundings)
    soundings: { i: 5, name: "Depth", unit: "m", own: true },
    sog: { i: 3, name: "Speed (SOG)", unit: "kn" },
  };
  let range = null; // { min, max, q } of the shown tracks' values
  const quantum = (lo, hi) => 10 ** Math.floor(Math.log10(Math.max(hi - lo, 0.01) / 20));
  const roundTo = (v, q) => +(Math.round(v / q) * q).toFixed(6);
  /** The span of the shown tracks' values (without the odd wild one). */
  function rangeOf(by, shown) {
    const vals = [];
    let n = 0;
    for (const [, d] of shown) for (const seg of d.segments) n += seg.length;
    const every = Math.max(1, Math.floor(n / 100000));
    let k = 0;
    for (const [, d] of shown) for (const seg of d.segments) for (const p of seg) if (k++ % every === 0 && p[by.i] != null) vals.push(p[by.i]);
    if (!vals.length) return null;
    vals.sort((a, b) => a - b);
    let min = vals[Math.floor(vals.length * 0.005)], max = vals[Math.min(vals.length - 1, Math.floor(vals.length * 0.995))];
    if (!(max > min)) max = min + 1;
    const q = quantum(min, max);
    return { min: roundTo(Math.floor(min / q) * q, q), max: roundTo(Math.ceil(max / q) * q, q), q };
  }
  /** The filter for the shown tracks, kept within their range (whole range at first). */
  function filterOf(r) {
    let f = prefs.filter[prefs.colourBy];
    if (!f || f.hi <= r.min || f.lo >= r.max) f = { lo: r.min, hi: r.max, tg: roundTo((r.min + r.max) / 2, r.q) };
    const lo = Math.max(r.min, Math.min(f.lo, r.max - r.q)), hi = Math.min(r.max, Math.max(f.hi, lo + r.q));
    f = { lo, hi, tg: Math.min(hi, Math.max(lo, f.tg)) };
    prefs.filter[prefs.colourBy] = f;
    return f;
  }
  // the scale on the chart, for when the drawer is closed
  const leg = document.createElement("div");
  leg.className = "trk-legend";
  leg.hidden = true;
  map.getContainer().append(leg);
  floatDrag(leg, "track-key");
  function drawFilter(by, count) {
    const box = $("trk-sea"), note = $("trk-colour-note");
    if (by?.own) {
      // no pointers: the range and colours are the own soundings' (Chart data)
      box.hidden = true;
      note.textContent = count && !range ? "The shown tracks have no depth logged." : !count ? "Tick tracks to show them."
        : "Colours and range from Chart data › Own soundings (Fit to view there sets the range).";
      // no key on the chart: the own soundings' range card shows these colours already
      leg.hidden = true;
      return;
    }
    note.textContent = by && count && !range ? `The shown tracks have no ${by.name.toLowerCase()} logged.` : by && !count ? "Tick tracks to show them." : "";
    const f = range && prefs.filter[prefs.colourBy];
    box.hidden = leg.hidden = !f;
    if (!f) return;
    const r = range, span = Math.max(r.max - r.min, 1e-6);
    const pc = (v) => `${Math.min(100, Math.max(0, ((v - r.min) / span) * 100))}%`;
    const sc = seaScale(f), w = Math.max(f.hi - f.lo, 1e-6);
    const css = `linear-gradient(to right, ${sc.map(([v, c]) => `${c} ${((v - f.lo) / w) * 100}%`).join(", ")}, ${sc.at(-1)[1]} 100%)`;
    const grad = box.querySelector(".grad");
    grad.style.left = pc(f.lo);
    grad.style.width = `calc(${pc(f.hi)} - ${pc(f.lo)})`;
    grad.style.background = css;
    grad.classList.add("data-ramp"); // dimmed with the chart at dusk and night (style.css)
    for (const k of ["lo", "tg", "hi"]) box.querySelector(`.h.${k}`).style.left = pc(f[k]);
    const dp = Math.max(0, -Math.round(Math.log10(r.q)));
    const fmt = (v) => v.toFixed(dp);
    box.querySelector(".v.lo").textContent = fmt(f.lo);
    box.querySelector(".v.tg").textContent = `target ${fmt(f.tg)}`;
    box.querySelector(".v.hi").textContent = fmt(f.hi);
    box.querySelector(".v.min").textContent = fmt(r.min);
    box.querySelector(".v.max").textContent = `${fmt(r.max)} ${by.unit}`;
    box.title = `${by.name} (${by.unit}): drag the outer pointers to set the lowest and highest coloured, the middle one to the target (drawn bold). Fit: back to the shown tracks' whole range.`;
    leg.innerHTML = `<b></b><div class="bar"></div><div class="ticks"><span></span><span class="tg"></span><span></span></div>`;
    leg.querySelector("b").textContent = `${by.name}, ${by.unit}`;
    leg.querySelector(".bar").style.background = css;
    const s = leg.querySelectorAll(".ticks span");
    s[0].textContent = fmt(f.lo); s[1].textContent = `target ${fmt(f.tg)}`; s[2].textContent = fmt(f.hi);
  }
  // dragging the pointers (as the GRIB sea filter)
  (() => {
    const box = $("trk-sea"), track = box.querySelector(".track");
    let drag = null;
    const valueAt = (e) => range.min + ((e.clientX - drag.rect.left) / drag.rect.width) * (range.max - range.min);
    track.addEventListener("pointerdown", (e) => {
      const f = prefs.filter[prefs.colourBy];
      if (!f || !range) return;
      drag = { rect: track.getBoundingClientRect() };
      const v = valueAt(e);
      drag.k = e.target.classList.contains("h") ? [...e.target.classList].find((c) => ["lo", "tg", "hi"].includes(c))
        : ["tg", "lo", "hi"].reduce((a, b) => (Math.abs(f[b] - v) < Math.abs(f[a] - v) ? b : a));
      track.setPointerCapture(e.pointerId);
      move(e);
    });
    let pending = null;
    const move = (e) => {
      if (!drag) return;
      const f = prefs.filter[prefs.colourBy], q = range.q;
      const v = Math.min(range.max, Math.max(range.min, roundTo(valueAt(e), q)));
      if (drag.k === "lo") f.lo = Math.min(v, f.tg);
      else if (drag.k === "hi") f.hi = Math.max(v, f.tg);
      else f.tg = Math.min(Math.max(v, f.lo), f.hi);
      drawFilter(BY[prefs.colourBy], 1);
      if (!pending) pending = requestAnimationFrame(() => { pending = null; draw(); });
    };
    track.addEventListener("pointermove", move);
    track.addEventListener("pointerup", () => { if (drag) { drag = null; save(); draw(); } });
    box.querySelector(".fit").onclick = () => { delete prefs.filter[prefs.colourBy]; save(); draw(); };
  })();
  function syncColourControls() {
    $("trk-colour-by").value = prefs.colourBy;
    $("trk-width").value = String(prefs.width);
    $("trk-width-v").textContent = `${prefs.width}`;
  }
  $("trk-width").oninput = (e) => { prefs.width = Number(e.target.value); $("trk-width-v").textContent = `${prefs.width}`; save(); draw(); };

  /** Position of a track at time t (between fixes, straight line), or null outside its times. */
  function at(d, t) {
    for (const seg of d.segments) {
      if (!seg.length || seg[0][2] == null || t < seg[0][2] || t > seg.at(-1)[2]) continue;
      let lo = 0, hi = seg.length - 1;
      while (hi - lo > 1) { const m = (lo + hi) >> 1; if (seg[m][2] <= t) lo = m; else hi = m; }
      const a = seg[lo], b = seg[hi];
      const f = b[2] > a[2] ? (t - a[2]) / (b[2] - a[2]) : 0;
      return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
    }
    return null;
  }
  function drawNow() {
    const feats = [];
    if (prefs.atTime) {
      const t = getTime();
      for (const s of drawnTracks()) {
        const d = cache.get(s.id);
        const p = d && at(d, t);
        if (p) feats.push({ type: "Feature", properties: { id: s.id, colour: colourOf(s) }, geometry: { type: "Point", coordinates: p } });
      }
    }
    map.getSource("trk-now").setData({ type: "FeatureCollection", features: feats });
  }
  onTime?.(drawNow);

  // click a track: time, SOG and COG at the nearest fix
  map.on("click", "trk-lines", async (e) => {
    if (placing()) return;
    const id = e.features[0].properties.id;
    const d = cache.get(id);
    const s = list.find((x) => x.id === id);
    if (!d || !s) return;
    let best = null, bd = Infinity;
    const c = e.lngLat;
    const k = Math.cos((c.lat * Math.PI) / 180);
    for (const seg of d.segments) for (const p of seg) {
      const dd = ((p[0] - c.lng) * k) ** 2 + (p[1] - c.lat) ** 2;
      if (dd < bd) { bd = dd; best = p; }
    }
    if (!best) return;
    const el = document.createElement("div");
    el.className = "feat-pop";
    const rows = [["Time", best[2] == null ? "–" : fmtTime(best[2])],
      ["SOG", best[3] == null ? "–" : `${best[3].toFixed(1)} kn`], ["COG", best[4] == null ? "–" : `${Math.round(best[4])}°T`]];
    if (best[5] != null) rows.push(["Depth", `${best[5].toFixed(1)} m`]);
    if (best[6] != null) rows.push(["Sea temperature", `${best[6].toFixed(1)} °C`]);
    el.innerHTML = `<table>${rows.map(() => "<tr><td></td><td></td></tr>").join("")}</table>`;
    el.querySelectorAll("tr").forEach((tr, i) => { tr.cells[0].textContent = rows[i][0]; tr.cells[1].textContent = rows[i][1]; });
    infoBox(map, "track", { width: 260, height: 170 }).open(el, { title: s.name, at: [best[0], best[1]] });
  });
  hoverCursor(map, "trk-lines", "pointer", () => !placing());

  // ---------- list ----------------------------------------------------------
  async function refresh() {
    try {
      [list, rec] = await Promise.all([invoke("tracks_list"), invoke("rec_status")]);
      list ||= []; rec ||= { on: false };
    } catch (e) { status(`Tracks: ${e}`); list = []; rec = { on: false }; }
    // the recording track may not be on disk yet: list it anyway
    if (rec.on && !list.some((t) => t.id === rec.id)) list.unshift({ id: rec.id, name: rec.name, notes: "", colour: "", source: "log", stats: rec.stats });
    prefs.shown = prefs.shown.filter((id) => list.some((t) => t.id === id));
    if (rec.on) cache.delete(rec.id); // reload the recording track as the recorder has it
    render();
    showRec();
    draw();
  }

  // the list: the same as every library tab (liblist.js); the swatch at the left of a row
  // shows the track on the chart, or hides it
  // with a shared filter set (Whole library: dates, months, trip), the tracks it lists are
  // drawn, up to 200; past that, only those shown by hand. Hiding one drawn by the filter
  // hides it until the filters change. With Trips on chart off, a Trip filter draws none itself:
  // only those shown by hand.
  function drawnTracks() {
    if (!sharedActive()) return list.filter((x) => prefs.shown.includes(x.id));
    const m = list.filter((t) => sharedTest(t, SHARED_TRK));
    const auto = m.length <= MAX_AUTO && !(sharedState().trip != null && !tripsShown());
    return (auto ? m : m.filter((x) => prefs.shown.includes(x.id))).filter((x) => !suppressed.has(x.id));
  }
  const isShown = (t) => drawnSet.has(t.id);
  // (from the Library's own window, the main window shows them too: it has the chart)
  const setShownR = relay("tracks.show", (ids, on) => setShown(ids, on));
  const zoomToR = relay("tracks.zoom", (id) => { const t = list.find((x) => x.id === id); if (t) zoomTo(t); }, { focus: true });
  function setShown(ids, on) {
    const set = new Set(prefs.shown);
    for (const id of ids) { if (on) { set.add(id); suppressed.delete(id); } else { set.delete(id); suppressed.add(id); } }
    prefs.shown = [...set];
    save(); draw();
  }
  onShared(() => { suppressed = new Set(); draw(); });
  onTripsShown(() => draw());
  const overlapsView = (t) => {
    const b = t.stats?.bbox;
    if (!b) return false;
    const v = map.getBounds();
    return !(b[2] < v.getWest() || b[0] > v.getEast() || b[3] < v.getSouth() || b[1] > v.getNorth());
  };
  const SOURCE = { log: "Logged here", gpx: "GPX", timezero: "TimeZero" };
  const collate = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }).compare;
  // the full-window table (Library view)
  const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const ym = (t) => { const s0 = t.stats?.start; if (!s0) return null; const d = new Date(s0 * 1000); return [d.getFullYear(), d.getMonth()]; };
  const avgSog = (t) => { const st = t.stats || {}; const h = (st.end - st.start) / 3600; return h > 0 && st.distance_nm ? st.distance_nm / h : null; };
  const logged = (t) => [t.has_temp ? "°C" : "", t.has_depth ? "depth" : ""].filter(Boolean).join(", ");
  function trackDetails(t, el) {
    const st = t.stats || {};
    const recording = rec.on && rec.id === t.id;
    el.innerHTML = `<div class="lld-head"><b class="grow"></b><button data-act="show"></button><button data-act="zoom" title="Show it and zoom the chart (in the main window) to it">Zoom to it</button></div>
      <div class="lld-cols"><dl class="lld-dl"></dl>
      <form class="lld-form"><label>Name <input name="name" type="text"></label><label>Colour <input name="colour" type="color"></label><label>Notes <textarea name="notes" rows="3"></textarea></label><div class="wx-row"><button type="submit" class="on">Save</button></div></form></div>`;
    el.querySelector("b").textContent = `${recording ? "● " : ""}${t.name}`;
    const dl = el.querySelector("dl");
    const avg = avgSog(t);
    for (const [k, v] of [["Started", fmtTime(st.start)], ["Ended", fmtTime(st.end)], ["Duration", fmtDur(st.end - st.start)], ["Distance", `${(st.distance_nm ?? 0).toFixed(1)} NM`],
      ["Average SOG", avg ? `${avg.toFixed(1)} kn` : ""], ["Max SOG", st.max_sog ? `${st.max_sog.toFixed(1)} kn` : ""], ["Fixes", st.points ? st.points.toLocaleString() : ""],
      ["Logged", [t.has_temp ? "sea temperature" : "", t.has_depth ? `depth (${DEPTH_REF[t.depth_ref || ""] ?? "reference not set"})` : ""].filter(Boolean).join(", ")],
      ["From", recording ? "being recorded" : SOURCE[t.source || "log"] ?? t.source]]) {
      if (!v || v === "–") continue;
      const dt = document.createElement("dt"), dd = document.createElement("dd");
      dt.textContent = k; dd.textContent = v;
      dl.append(dt, dd);
    }
    const sh = el.querySelector('[data-act="show"]');
    sh.textContent = isShown(t) ? "Hide on the chart" : "Show on the chart";
    sh.className = isShown(t) ? "" : "on";
    sh.onclick = () => { setShownR([t.id], !isShown(t)); trackList.redraw(); trackList.redrawDetails(); };
    el.querySelector('[data-act="zoom"]').onclick = () => zoomToR(t.id);
    const f = el.querySelector("form");
    f.elements.name.value = t.name;
    f.elements.colour.value = colourOf(t);
    f.elements.notes.value = t.notes || "";
    f.onsubmit = async (e) => {
      e.preventDefault();
      try {
        await invoke("track_update", { id: t.id, name: f.elements.name.value.trim() || t.name, notes: f.elements.notes.value, colour: f.elements.colour.value });
        cache.delete(t.id);
        activity.note(`Saved ${f.elements.name.value.trim() || t.name}`);
      } catch (err) { activity.note(`Saving the track: ${err}`); }
      refresh();
    };
  }
  const trackList = libList($("lib-tracks-list"), {
    key: "tracks",
    columns: [
      { id: "show", label: "", w: "34px", title: "", cell(t, td) {
        const b = document.createElement("button");
        b.className = "ll-show";
        b.title = "Show on the chart, or hide";
        b.onclick = (e) => { e.stopPropagation(); setShownR([t.id], !isShown(t)); trackList.redraw(); trackList.redrawDetails(); };
        td.append(b);
      } },
      { id: "name", label: "Name", w: "minmax(160px, 2fr)", text: (t) => `${rec.on && rec.id === t.id ? "● " : ""}${t.name}`, key: (t) => t.name.toLowerCase() },
      { id: "start", label: "Started", w: "160px", text: (t) => fmtTime(t.stats?.start), key: (t) => t.stats?.start ?? 0 },
      { id: "dur", label: "Duration", w: "90px", num: true, text: (t) => fmtDur((t.stats?.end ?? 0) - (t.stats?.start ?? 0)), key: (t) => (t.stats?.end ?? 0) - (t.stats?.start ?? 0) },
      { id: "dist", label: "Distance", w: "92px", num: true, text: (t) => `${(t.stats?.distance_nm ?? 0).toFixed(1)} NM`, key: (t) => t.stats?.distance_nm ?? 0 },
      { id: "avg", label: "Avg SOG", w: "82px", num: true, text: (t) => { const a = avgSog(t); return a ? `${a.toFixed(1)} kn` : ""; }, key: (t) => avgSog(t) ?? 0 },
      { id: "max", label: "Max SOG", w: "82px", num: true, text: (t) => (t.stats?.max_sog ? `${t.stats.max_sog.toFixed(1)} kn` : ""), key: (t) => t.stats?.max_sog ?? 0 },
      { id: "logged", label: "Logged", w: "90px", text: logged },
      { id: "from", label: "From", w: "100px", text: (t) => (rec.on && rec.id === t.id ? "recording" : SOURCE[t.source || "log"] ?? t.source) },
      { id: "notes", label: "Notes", w: "minmax(100px, 1.5fr)", text: (t) => (t.notes || "").split("\n")[0] },
    ],
    side: {
      title: "When",
      // years, newest first; the months of the year picked (or of the month picked) under it
      options(ts, cur) {
        const years = new Map(), months = new Map();
        for (const t of ts) { const d = ym(t); if (!d) continue; years.set(d[0], (years.get(d[0]) || 0) + 1); const k = `${d[0]}-${d[1]}`; months.set(k, (months.get(k) || 0) + 1); }
        const open = typeof cur === "string" ? Number(cur.slice(2, 6)) : null;
        const out = [];
        for (const y of [...years.keys()].sort((a, b) => b - a)) {
          out.push({ v: `y:${y}`, label: String(y), n: years.get(y) });
          if (y === open) for (let m = 0; m < 12; m++) { const n = months.get(`${y}-${m}`); if (n) out.push({ v: `m:${y}-${m}`, label: MON[m], n, depth: 1 }); }
        }
        const none = ts.filter((t) => !ym(t)).length;
        if (none) out.push({ v: "none", label: "No date", n: none });
        return out;
      },
      test(t, v) {
        const d = ym(t);
        if (v === "none") return !d;
        if (!d) return false;
        if (v.startsWith("y:")) return d[0] === Number(v.slice(2));
        const [y, m] = v.slice(2).split("-").map(Number);
        return d[0] === y && d[1] === m;
      },
    },
    details: trackDetails,
    shared: { time: (t) => (t.stats?.start ? [t.stats.start, t.stats.end ?? t.stats.start] : null), inView: (t) => overlapsView(t), inTrip: trackInTrip },
    noun: ["track", "tracks"],
    search: (t, q) => `${t.name} ${t.notes} ${fmtTime(t.stats?.start)}`.toLowerCase().includes(q),
    sorts: [
      { key: "new", label: "Newest first", cmp: (a, b) => (b.stats?.start ?? b.modified ?? 0) - (a.stats?.start ?? a.modified ?? 0) },
      { key: "old", label: "Oldest first", cmp: (a, b) => (a.stats?.start ?? Infinity) - (b.stats?.start ?? Infinity) },
      { key: "name", label: "By name", cmp: (a, b) => collate(a.name, b.name) },
      { key: "long", label: "Longest first", cmp: (a, b) => (b.stats?.distance_nm ?? 0) - (a.stats?.distance_nm ?? 0) },
    ],
    filters: [
      { key: "source", label: "From", type: "choice", options: (ts) => { const c = new Map(); for (const t of ts) c.set(t.source || "log", (c.get(t.source || "log") || 0) + 1); return [...c].map(([k, n]) => [k, SOURCE[k] || k, n]); }, test: (t, v) => (t.source || "log") === v },
      { key: "temp", label: "Sea temperature", type: "toggle", title: "Only tracks with sea temperature logged", test: (t) => !!t.has_temp },
      { key: "depth", label: "Depth", type: "toggle", title: "Only tracks with depth logged", test: (t) => !!t.has_depth },
      { key: "shown", label: "On the chart", type: "toggle", title: "Only the tracks shown on the chart", test: (t) => isShown(t) },
    ],
    row: {
      render(t, el) {
        const st = t.stats || {};
        const recording = rec.on && rec.id === t.id;
        el.innerHTML = `<button class="ll-show" title="Show on the chart, or hide"></button><div class="main" title="Zoom to this track"><b></b><small></small></div><button data-act="edit" title="Name, colour, notes">Edit</button>`;
        el.querySelector("b").textContent = `${recording ? "● " : ""}${t.name}`;
        el.querySelector("small").textContent = [fmtTime(st.start), fmtDur(st.end - st.start), `${(st.distance_nm ?? 0).toFixed(1)} NM`,
          st.max_sog ? `max ${st.max_sog.toFixed(1)} kn` : "", t.has_temp ? "°C" : "", t.has_depth ? `depth ${DEPTH_REF[t.depth_ref || ""] ?? ""}` : "",
          t.source === "gpx" ? "GPX" : t.source === "timezero" ? "TimeZero" : recording ? "recording" : "log"].filter(Boolean).join(" · ");
        el.querySelector(".ll-show").onclick = (e) => { e.stopPropagation(); setShownR([t.id], !isShown(t)); };
        el.querySelector('[data-act="edit"]').onclick = () => edit(t);
      },
      update(t, row) {
        const b = row.querySelector(".ll-show");
        b.style.setProperty("--c", colourOf(t));
        b.classList.toggle("on", isShown(t));
      },
      click: (t) => zoomToR(t.id),
    },
    actions: [
      { label: "Show", title: "Show the selected tracks on the chart", run: (ts) => {
        if (ts.length > 200) { activity.start("Showing tracks").fail(`${ts.length.toLocaleString()} tracks is too many to draw at once: choose 200 or fewer (filter by months, dates or the chart view).`); return; }
        setShownR(ts.map((t) => t.id), true); trackList.redraw(); trackList.redrawDetails();
      } },
      { label: "Hide", title: "Hide the selected tracks", run: (ts) => { setShownR(ts.map((t) => t.id), false); trackList.redraw(); trackList.redrawDetails(); } },
      { label: "GPX", title: "Write the selected tracks as one GPX file", run: async (ts) => {
        const job = activity.start(`Writing ${ts.length.toLocaleString()} track${ts.length === 1 ? "" : "s"} as GPX`);
        try { const p = await invoke("tracks_export", { name: ts.length === 1 ? ts[0].name : "tracks", ids: ts.map((t) => t.id) }); job.done("Done.", { details: [`Written to ${p}`] }); } catch (e) { job.fail(String(e)); }
      } },
      { label: "Library file…", title: "Write the selected tracks as a library file of their own", run: (ts) => exportLibraryFile({ tracks: ts.map((t) => t.id) }, `${ts.length.toLocaleString()} track${ts.length === 1 ? "" : "s"}`, ts.length === 1 ? ts[0].name : "tracks") },
      { label: "Depth reference…", title: "What the selected tracks' depths are measured below (for own soundings)", run: async (ts) => {
        const withDepth = ts.filter((t) => t.has_depth);
        if (!withDepth.length) { activity.note("None of the selected tracks has depths"); return; }
        const r = await askDepthRef({ title: `Depths in ${withDepth.length.toLocaleString()} track${withDepth.length === 1 ? "" : "s"}`, current: { kind: withDepth[0].depth_ref, offset: withDepth[0].depth_offset } });
        if (!r) return;
        try {
          const n = await setDepthRef(withDepth.map((t) => t.id), r);
          activity.note(`Depths of ${n.toLocaleString()} track${n === 1 ? "" : "s"}: ${DEPTH_REF[r.kind]}`, { details: ["Own soundings already built from these tracks change only when they are built again (Clear, then Add my tracks)."] });
        } catch (e) { activity.start("Setting the depth reference").fail(String(e)); }
        refresh();
      } },
      { label: "Colour…", title: "Give the selected tracks a colour", input: { type: "colour", label: "Colour", value: (ts) => colourOf(ts[0]) }, run: async (ts, v) => {
        for (const t of ts) { try { await invoke("track_update", { id: t.id, name: t.name, notes: t.notes || "", colour: v }); cache.delete(t.id); } catch { /* reported by the count */ } }
        activity.note(`${ts.length.toLocaleString()} track${ts.length === 1 ? "" : "s"} coloured ${v}`);
        refresh();
      } },
      { label: "Delete", danger: true, title: "Delete the selected tracks", confirm: (ts) => `Delete ${ts.length === list.length ? "all " : ""}${ts.length.toLocaleString()} track${ts.length === 1 ? "" : "s"}?${ts.some((t) => rec.on && rec.id === t.id) ? " (Not the one being recorded.)" : ""}`,
        run: async (ts) => {
          const ids = ts.filter((t) => !(rec.on && rec.id === t.id)).map((t) => t.id);
          try {
            const n = await invoke("tracks_delete", { ids });
            for (const id of ids) cache.delete(id);
            activity.note(`Deleted ${n.toLocaleString()} track${n === 1 ? "" : "s"}`);
          } catch (e) { activity.start("Deleting tracks").fail(String(e)); }
          await refresh();
        } },
    ],
    empty: () => "No tracks yet: press Record, or import a GPX or TimeZero file (Library menu).",
  });
  function render() { trackList.setItems(list); }

  function zoomTo(t) {
    const b = t.stats?.bbox;
    if (!b) return;
    if (!prefs.shown.includes(t.id)) setShown([t.id], true);
    map.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: { top: 60, bottom: 80, left: 440, right: 80 }, duration: 600, maxZoom: 15 });
  }

  // ---------- edit ----------------------------------------------------------
  const form = $("trk-edit");
  let editing = null;
  function edit(t) {
    editing = t;
    form.name.value = t.name;
    form.colour.value = colourOf(t);
    form.notes.value = t.notes || "";
    form.hidden = false;
    form.name.focus();
  }
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (!editing) return;
    try {
      await invoke("track_update", { id: editing.id, name: form.name.value.trim() || editing.name, notes: form.notes.value, colour: form.colour.value });
      cache.delete(editing.id);
    } catch (err) { status(String(err)); }
    form.hidden = true; editing = null;
    refresh();
  };
  form.querySelector('[data-act="cancel"]').onclick = () => { form.hidden = true; editing = null; };

  // ---------- recording ----------------------------------------------------------
  function showRec() {
    const b = $("trk-rec");
    b.textContent = rec.on ? "Stop" : "Record";
    b.classList.toggle("on", !!rec.on);
    $("trk-new").disabled = !rec.on;
    const st = rec.stats || {};
    $("trk-rec-info").textContent = rec.on
      ? `${rec.name}: ${st.points ?? 0} fixes, ${(st.distance_nm ?? 0).toFixed(1)} NM${st.points ? "" : " (waiting for Signal K)"}`
      : "Not recording.";
  }
  $("trk-rec").onclick = async () => {
    try { rec = rec.on ? await invoke("rec_stop") : await invoke("rec_start", { fresh: false }); } catch (e) { status(String(e)); }
    refresh();
  };
  $("trk-new").onclick = async () => {
    try { rec = await invoke("rec_start", { fresh: true }); } catch (e) { status(String(e)); }
    if (rec.on && !prefs.shown.includes(rec.id)) { prefs.shown.push(rec.id); save(); }
    refresh();
  };
  // the Record button (voyage.js) started, stopped or changed what it records
  listen("voyage", () => refresh()).catch(() => {});
  // each fix the recorder keeps: extend the drawn track and the totals
  let redraw = null;
  listen("rec-point", ({ payload: p }) => {
    if (!rec.on) return;
    rec.stats = p.stats;
    const d = cache.get(rec.id);
    if (d) {
      if (!d.segments.length) d.segments.push([]);
      d.segments.at(-1).push([p.lon, p.lat, p.t, null, null]);
    }
    const row = list.find((t) => t.id === rec.id);
    if (row) row.stats = p.stats;
    showRec();
    if (!redraw) redraw = setTimeout(() => { redraw = null; if (prefs.shown.includes(rec.id)) draw(); }, 2000);
  }).catch(() => {});

  // ---------- import and options ----------------------------------------------------------
  window.addEventListener("racenav-tracks-imported", async () => {
    const before = new Set(list.map((t) => t.id));
    await refresh();
    // show what came in, unless it's a plotter's whole history (thousands of tracks)
    const fresh = list.filter((t) => !before.has(t.id));
    if (fresh.length <= 10) for (const t of fresh) if (!prefs.shown.includes(t.id)) prefs.shown.push(t.id);
    save(); render(); draw();
    if (fresh.length === 1) zoomTo(fresh[0]);
  });
  syncColourControls();
  $("trk-colour-by").onchange = (e) => { prefs.colourBy = e.target.value; syncColourControls(); save(); draw(); };
  // the own soundings colours changed (Chart data): tracks drawn in them follow
  window.addEventListener("own-soundings-colours", () => { if (BY[prefs.colourBy]?.own) draw(); });
  $("trk-time").checked = prefs.atTime;
  $("trk-time").onchange = () => { prefs.atTime = $("trk-time").checked; save(); drawNow(); };

  // ---------- the effort map: where time was spent (library/density.rs) ----------
  map.addSource("eff", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
  map.addLayer({ id: "eff", type: "heatmap", source: "eff", layout: { visibility: "none" },
    paint: { "heatmap-opacity": 0.75, "heatmap-intensity": 1,
      "heatmap-color": ["interpolate", ["linear"], ["heatmap-density"], 0, "rgba(0,0,0,0)", 0.1, "rgba(40,60,190,0.5)", 0.3, "#2a9df4", 0.5, "#3cc98b", 0.7, "#f1d630", 0.9, "#f08a24", 1, "#d7301f"] } }, "trk-lines");
  const eff = { min: 0.5, max: 5, cell: "0.01", ...(prefs.effort ?? {}) };
  $("eff-min").value = eff.min; $("eff-max").value = eff.max; $("eff-cell").value = eff.cell;
  let effMade = null;
  async function makeEffort() {
    eff.min = Number($("eff-min").value) || 0; eff.max = Number($("eff-max").value) || 5; eff.cell = $("eff-cell").value;
    prefs.effort = eff; save();
    const ts = trackList.filtered();
    if (!ts.length) { $("eff-note").textContent = "No tracks are listed: change the filters."; return; }
    const job = activity.start(`Effort map of ${ts.length.toLocaleString()} track${ts.length === 1 ? "" : "s"}`, { cancel: (id) => invoke("job_cancel", { job: id }) });
    try {
      const cell = Number(eff.cell);
      const cells = await invoke("tracks_density", { ids: ts.map((t) => t.id), cell, sogMin: eff.min, sogMax: eff.max, job: job.id });
      // weights: minutes in a cell against the busiest cells (the 98th percentile), so one
      // long night at anchor doesn't wash the rest out
      const mins = cells.map((c) => c[2]).sort((a, b) => a - b);
      const top = mins[Math.floor(mins.length * 0.98)] || mins.at(-1) || 1;
      map.getSource("eff").setData({ type: "FeatureCollection", features: cells.map((c) => ({ type: "Feature", properties: { w: Math.min(1, c[2] / top) }, geometry: { type: "Point", coordinates: [c[0], c[1]] } })) });
      // a cell's size on the screen at each zoom (512 px tiles), so neighbours just merge
      const px8 = (cell * 512 * 256) / 360;
      map.setPaintProperty("eff", "heatmap-radius", ["interpolate", ["exponential", 2], ["zoom"], 4, Math.max(2, (px8 / 16) * 2.2), 12, px8 * 16 * 2.2]);
      map.setPaintProperty("eff", "heatmap-weight", ["get", "w"]);
      map.setLayoutProperty("eff", "visibility", "visible");
      const hours = mins.reduce((a, b) => a + b, 0) / 60;
      effMade = { n: ts.length, at: Date.now() };
      $("eff-note").textContent = `From ${ts.length.toLocaleString()} tracks: ${Math.round(hours).toLocaleString()} h at ${eff.min}–${eff.max} kn in ${cells.length.toLocaleString()} cells. Change the filters and press Show again to update it.`;
      job.done(`${Math.round(hours).toLocaleString()} h at ${eff.min}–${eff.max} kn.`);
    } catch (e) { job.fail(String(e)); }
  }
  $("eff-make").onclick = makeEffort;
  $("eff-hide").onclick = () => { map.setLayoutProperty("eff", "visibility", "none"); $("eff-note").textContent = effMade ? "Hidden." : ""; };

  onTrips(() => trackList.refresh());
  refresh();
  return {
    refresh,
    /** The tracks that ran during a trip. */
    inTrip: (trip) => list.filter((t) => trackInTrip(t, trip)),
    /** The track under a map point, if any (its summary). */
    hitAt(point) {
      const f = map.queryRenderedFeatures([[point.x - 5, point.y - 5], [point.x + 5, point.y + 5]], { layers: ["trk-lines"] })[0];
      return f ? list.find((t) => t.id === f.properties.id) ?? null : null;
    },
    /** Open a track in the Library: its row and its editor (the caller opens the Tracks tab). */
    open(id) {
      const t = list.find((x) => x.id === id);
      if (!t) return;
      if (!trackList.highlight(id)) { trackList.clearFilters(); trackList.highlight(id); }
      edit(t);
    },
  };
}
