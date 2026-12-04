// Tide stations on the chart (LINZ): daily ports and secondary ports, with an info box
// showing the day's tidal curve, highs and lows, and the height at the planning time.
// Data comes from the Rust side (tides crate), downloaded once from LINZ.
import { placing } from "./modes.js";
import { infoBox } from "./infobox.js";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { setupTidalStreams } from "./tidalstreams.js";
import { hoverCursor } from "./hover.js";
import { sunDay, moonDay, moonPhase, moonAge, principalPhases, moonSvg, sunAltitude, SUN_H } from "./sunmoon.js";

const KEY = "racenav.tides";
const DAY = 86400;

/** Wall-clock parts of Unix time `t` in a time zone. */
function parts(t, tz) {
  const f = new Intl.DateTimeFormat("en-NZ", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
  const o = {};
  for (const p of f.formatToParts(new Date(t * 1000))) o[p.type] = Number(p.value);
  return o;
}
/** Unix time of local midnight starting the day that holds `t`. */
function dayStart(t, tz) {
  t = Math.floor(t);
  const p = parts(t, tz);
  let s = t - (p.hour * 3600 + p.minute * 60 + p.second);
  // across a daylight change the day is 23 or 25 hours: check and correct once
  const q = parts(s, tz);
  if (q.hour !== 0) s -= (q.hour > 12 ? q.hour - 24 : q.hour) * 3600;
  return s;
}
const hhmm = (t, tz) => new Intl.DateTimeFormat("en-NZ", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(t * 1000));
const dateLabel = (t, tz) => new Intl.DateTimeFormat("en-NZ", { timeZone: tz, weekday: "short", day: "numeric", month: "short", year: "numeric" }).format(new Date(t * 1000));
const shortDate = (t, tz) => new Intl.DateTimeFormat("en-NZ", { timeZone: tz, weekday: "short", day: "numeric", month: "short" }).format(new Date(t * 1000));
const zoneLabel = (t, tz) => (new Intl.DateTimeFormat("en-NZ", { timeZone: tz, timeZoneName: "short" }).formatToParts(new Date(t * 1000)).find((p) => p.type === "timeZoneName")?.value ?? "");

export function setupTides(map, { before, getTime, onTime }) {
  const $ = (id) => document.getElementById(id);
  const opts = { show: true, gauges: true, streams: true };
  try { Object.assign(opts, JSON.parse(localStorage.getItem(KEY) || "{}")); } catch { /* ignore */ }
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(opts)); } catch { /* ignore */ } };

  const empty = { type: "FeatureCollection", features: [] };
  let stations = empty;
  map.addSource("tides", { type: "geojson", data: empty });
  const icon = ["concat", "tide:", ["get", "kind"]];
  map.addLayer({ id: "tide-daily", type: "symbol", source: "tides", minzoom: 5, filter: ["==", ["get", "kind"], "daily"],
    layout: { "icon-image": icon, "icon-allow-overlap": true, "icon-ignore-placement": true } }, before);
  // the secondary ports from z10 (about 1:400,000 in NZ): further out they crowded the chart
  map.addLayer({ id: "tide-sec", type: "symbol", source: "tides", minzoom: 10, filter: ["!=", ["get", "kind"], "daily"],
    layout: { "icon-image": icon, "icon-allow-overlap": true, "icon-ignore-placement": true } }, "tide-daily");
  // the tide gauge (SN.1/Circ.243's optional water level part): a bar beside the diamond
  map.addLayer({ id: "tide-gauge", type: "symbol", source: "tides", minzoom: 8,
    filter: ["all", ["has", "g"], ["any", ["==", ["get", "kind"], "daily"], [">=", ["zoom"], 10]]], // with its diamond
    layout: { "icon-image": ["get", "g"], "icon-anchor": "left", "icon-offset": [11, 0], "icon-allow-overlap": true, "icon-ignore-placement": true } }, before);
  map.addLayer({ id: "tide-names", type: "symbol", source: "tides", minzoom: 10,
    layout: { "icon-image": ["concat", "txt:t:", ["get", "name"]], "icon-anchor": "left", "icon-offset": [23, 0], "icon-allow-overlap": false } }, before);
  const LAYERS = ["tide-daily", "tide-sec", "tide-names"];
  function apply() {
    for (const l of LAYERS) map.setLayoutProperty(l, "visibility", opts.show ? "visible" : "none");
    map.setLayoutProperty("tide-gauge", "visibility", opts.show && opts.gauges ? "visible" : "none");
  }

  // The tides shown on the chart (gauges, streams) are for the planning time, unless the
  // tide tables don't cover it (a GRIB from another year): then for now, and the line
  // under Tide stations says so.
  let years = [];
  let gauges = 0; // LINZ harmonic constituents: tides for any year at the ports that have them
  function tideTime() {
    const t = Math.floor(getTime());
    const y = new Date(t * 1000).getUTCFullYear(), now = Math.floor(Date.now() / 1000);
    if (!gauges && years.length && !years.includes(y) && years.includes(new Date().getUTCFullYear())) {
      $("tide-time-note").textContent = `The planning time (${dateLabel(t, "Pacific/Auckland")}) is outside the tide tables (${years.join(", ")}): the gauges and tidal streams show now.`;
      return now;
    }
    $("tide-time-note").textContent = "";
    return t;
  }
  // where the tide is now at every station, for the gauges
  let phaseBusy = false;
  async function phases() {
    if (!opts.show || !opts.gauges || phaseBusy || !stations.features.length) return;
    phaseBusy = true;
    try {
      const list = await invoke("tides_phase", { t: tideTime() });
      const by = new Map((list || []).map((p) => [p.id, p]));
      for (const f of stations.features) {
        const p = by.get(f.properties.id);
        if (p) f.properties.g = `tg:${Math.round(p.f * 8)}:${p.rising ? "u" : "d"}`;
        else delete f.properties.g;
      }
      map.getSource("tides").setData(stations);
    } catch { /* no tide data */ }
    phaseBusy = false;
  }
  let phaseTimer = null;
  onTime?.(() => { clearTimeout(phaseTimer); phaseTimer = setTimeout(phases, 200); });
  setInterval(phases, 60_000);

  async function load() {
    try {
      const [fc, info] = await Promise.all([invoke("tides_stations"), invoke("tides_info")]);
      stations = fc || empty;
      map.getSource("tides").setData(stations);
      showInfo(info);
      phases();
    } catch (e) { $("tide-status").textContent = `Tides: ${e}`; }
  }
  function showInfo(info) {
    years = info?.years || [];
    gauges = info?.gauges || 0;
    $("tide-status").textContent = info?.stations
      ? `${info.stations} stations (${info.daily} with LINZ daily tables), ${info.years.join(", ") || "no years"}${gauges ? `; harmonic constituents for ${gauges} gauges (any year)` : ""}`
      : "No tide data yet: download the LINZ tables.";
  }

  $("tide-show").checked = opts.show;
  $("tide-show").onchange = () => { opts.show = $("tide-show").checked; save(); apply(); phases(); };
  $("tide-gauges").checked = opts.gauges;
  $("tide-gauges").onchange = () => { opts.gauges = $("tide-gauges").checked; save(); apply(); phases(); };
  $("ts-show").checked = opts.streams;
  $("ts-show").onchange = () => { opts.streams = $("ts-show").checked; save(); streams?.refresh(); };
  let streams = null;
  apply();

  // ---------- download ----------------------------------------------------------
  const prog = $("tide-progress");
  listen("tides-progress", ({ payload: p }) => {
    prog.hidden = false;
    prog.querySelector(".bar").style.width = `${p.total ? Math.round((100 * p.done) / p.total) : 3}%`;
    prog.querySelector("span").textContent = p.total ? `${p.stage} · ${p.done}/${p.total}` : `${p.stage}…`;
  }).catch(() => {});
  $("tide-dl").onclick = async () => {
    const y = new Date().getFullYear();
    $("tide-dl").disabled = true; $("tide-cancel").disabled = false;
    try {
      const r = await invoke("tides_download", { years: [y, y + 1] });
      showInfo(r.info);
      await load();
    } catch (e) {
      $("tide-status").textContent = String(e) === "cancelled" ? "Download cancelled." : `Tide download failed: ${e}`;
    } finally {
      $("tide-dl").disabled = false; $("tide-cancel").disabled = true; prog.hidden = true;
    }
  };
  $("tide-cancel").onclick = () => invoke("tides_cancel").catch(() => {});

  // ---------- info box with the curve ----------------------------------------------------------
  let current = null; // { id, day (start of local day), tz }
  async function show(id, lngLat, day, note = "") {
    const t = getTime();
    const f = stations.features.find((x) => x.properties.id === id);
    const tz = f && f.geometry.coordinates[0] < -175 && f.geometry.coordinates[1] < -43 && f.geometry.coordinates[1] > -45 ? "Pacific/Chatham" : "Pacific/Auckland";
    const d0 = day ?? dayStart(t, tz);
    const d1 = dayStart(d0 + DAY + 3 * 3600, tz);
    let r;
    try { r = await invoke("tides_curve", { id, t0: Math.floor(d0), t1: Math.floor(d1) }); } catch (e) { r = { error: String(e) }; }
    const shown = (current = { id, day: d0, tz, lngLat });
    const ll = f ? f.geometry.coordinates : Array.isArray(lngLat) ? lngLat : [lngLat.lng, lngLat.lat];
    const lat = ll[1], lng = ll[0];
    const el = document.createElement("div");
    el.className = "tide-pop";
    el.innerHTML = `<div class="wx-note method"></div>
      <div class="nav"><button data-d="-1" title="Day before">◀</button><span class="day"></span><button data-d="1" title="Day after">▶</button><button data-d="0" title="The planning time">Now</button></div>
      <div class="svg"></div><table class="ext"></table>
      <h4>Sun and moon</h4><table class="sm"></table>
      <div class="wx-note src">LINZ tide predictions. Not official tide tables; not for navigation. Sun and moon calculated by TweedPlot, to about a minute.</div>`;
    sunMoonTable(el.querySelector(".sm"), d0, d1, lat, lng, tz);
    el.querySelector(".method").textContent = r.error ?? `${r.method}${r.approx ? " (LINZ: data approximate)" : ""}${note ? `. ${note}` : ""}`;
    el.querySelector(".day").textContent = `${dateLabel(d0 + 3600, tz)} (${zoneLabel(d0 + 12 * 3600, tz)})`;
    for (const b of el.querySelectorAll("button")) {
      b.onclick = () => { const k = Number(b.dataset.d); show(id, lngLat, k === 0 ? undefined : dayStart(d0 + k * DAY + 3 * 3600, tz)); };
    }
    if (!r.error) {
      el.querySelector(".svg").innerHTML = curveSvg(r, d0, d1, t, tz, (u) => sunAltitude(u, lat, lng));
      const tbl = el.querySelector(".ext");
      const ex = (r.extremes || []).filter((e) => e.t >= d0 && e.t < d1);
      for (const e of ex) {
        const tr = tbl.insertRow();
        tr.insertCell().textContent = e.high ? "High" : "Low";
        tr.insertCell().textContent = hhmm(e.t, tz);
        tr.insertCell().textContent = e.h == null ? "" : `${e.h.toFixed(1)} m`;
      }
      if (!ex.length) {
        el.querySelector(".svg").innerHTML = "";
        const y = new Date(d0 * 1000).getUTCFullYear();
        // the planning time (the GRIB's, say) is outside the tables: show today instead
        const nowY = new Date().getFullYear();
        if (!note && !gauges && !r.years?.includes(y) && r.years?.includes(nowY) && !r.method?.startsWith("Reference port")) {
          show(id, lngLat, dayStart(Date.now() / 1000, tz), `The planning time (${dateLabel(t, tz)}) is outside the downloaded tables (${r.years.join(", ")}): showing today`);
          return;
        }
        tbl.insertRow().insertCell().textContent = r.method?.startsWith("Reference port")
          ? "LINZ gives no times for this place."
          : r.years?.includes(y) ? "No tides for this day." : `No LINZ tables for ${y}: download them in Weather and tides › Tides.`;
      }
    }
    infoBox(map, "tide", { width: 370, height: 560 }).open(el, { title: r.name ?? id, at: lngLat, onClose: () => { if (current === shown) current = null; } });
  }
  for (const l of ["tide-daily", "tide-sec"]) {
    map.on("click", l, (e) => {
      if (placing()) return;
      const f = e.features[0];
      show(f.properties.id, f.geometry.coordinates);
    });
    hoverCursor(map, l, "pointer", () => !placing());
  }
  // the planning time moved: follow it if the box shows that day
  let pending = null;
  onTime?.(() => {
    if (!current || pending) return;
    pending = setTimeout(() => {
      pending = null;
      if (!current) return;
      const t = getTime();
      const d = dayStart(t, current.tz);
      show(current.id, current.lngLat, d);
    }, 250);
  });

  load();
  streams = setupTidalStreams(map, { before, getTime: tideTime, onTime, isOn: () => opts.streams, status: (t) => { $("ts-status").textContent = t; } });
  return { reload: load };
}

/** Sun and moon rows for the day [d0, d1) at a station. */
function sunMoonTable(tbl, d0, d1, lat, lng, tz) {
  const row = (label, text, html) => {
    const tr = tbl.insertRow();
    tr.insertCell().textContent = label;
    const c = tr.insertCell();
    if (html) c.innerHTML = html; else c.textContent = text;
    return tr;
  };
  const at = (u) => (u == null ? "—" : hhmm(u, tz));
  // a twilight is two spans, morning and evening: from the deeper altitude (`deep`) to the
  // shallower one (`shallow`) before sunrise, and back again after sunset
  const twilight = (deep, shallow) => {
    const spans = [[deep.rise, shallow.rise], [shallow.set, deep.set]]
      .filter(([a, b]) => a != null || b != null)
      .map(([a, b]) => `${at(a)}–${at(b)}`);
    return spans.length ? spans.join(", ") : "none";
  };
  const s = sunDay(d0, d1, lat, lng);
  if (s.always) row("Sun", s.always === "up" ? "Above the horizon all day" : "Below the horizon all day");
  else {
    row("Sunrise", at(s.rise));
    row("Sunset", at(s.set));
    const hm = Math.round(s.dayLength / 60);
    row("Daylight", `${Math.floor(hm / 60)} h ${String(hm % 60).padStart(2, "0")} min`);
  }
  row("Civil twilight", twilight(s.civil, s)).title = "Morning: from the sun 6° below the horizon to sunrise. Evening: from sunset to 6° below. Horizon and bright stars visible";
  row("Nautical twilight", twilight(s.nautical, s.civil)).title = "Morning: from the sun 12° below the horizon to 6° below. Evening: the reverse. The horizon fades by its dark end (star sights are taken towards the civil twilight end)";
  const m = moonDay(d0, d1, lat, lng);
  if (m.always) row("Moon", m.always === "up" ? "Above the horizon all day" : "Below the horizon all day");
  else {
    // in the order they happen; a day can have no rise or no set
    const ev = [["Moonrise", m.rise], ["Moonset", m.set]].sort((a, b) => (a[1] ?? Infinity) - (b[1] ?? Infinity));
    for (const [k, u] of ev) row(k, u == null ? `No ${k.toLowerCase()} this day` : at(u));
  }
  // the phase at local midday, or the principal phase if it falls on this day
  const ph = moonPhase((d0 + d1) / 2);
  const today = principalPhases(d0, d1)[0];
  const age = moonAge((d0 + d1) / 2);
  const name = today ? `${today.name} at ${hhmm(today.t, tz)}` : ph.name;
  // the phase in a row of its own, across the card and centred
  const mc = tbl.insertRow().insertCell();
  mc.colSpan = 2;
  mc.className = "moon-ph";
  mc.innerHTML = `${moonSvg(ph, lat < 0)}<div></div>`;
  mc.querySelector("div").textContent = `${name}, ${Math.round(ph.lit * 100)}% lit${age != null ? `, ${age.toFixed(1)} days old` : ""}`;
  // the next new and full moons: spring tides follow them by a day or two
  const next = principalPhases(d1, d1 + 31 * 86400).filter((p) => p.e === 0 || p.e === 180).slice(0, 2);
  for (const p of next) row(`Next ${p.name.toLowerCase()}`, `${shortDate(p.t, tz)} ${hhmm(p.t, tz)}`);
}

/** SVG of the day's curve: heights, highs and lows, mean levels, and the planning time. */
function curveSvg(r, d0, d1, now, tz, sunAlt) {
  const W = 320, H = 150, L = 30, R = 8, T = 12, B = 22;
  const pts = (r.curve || []).filter((p) => p[0] >= d0 && p[0] <= d1);
  const ex = (r.extremes || []).filter((e) => e.t >= d0 && e.t <= d1 && e.h != null);
  const hs = pts.map((p) => p[1]).concat(ex.map((e) => e.h));
  if (!hs.length) return "";
  let lo = Math.min(0, ...hs), hi = Math.max(...hs);
  if (r.levels?.mhws) hi = Math.max(hi, r.levels.mhws);
  hi = Math.ceil(hi + 0.2); lo = Math.floor(lo);
  const x = (t) => L + ((t - d0) / (d1 - d0)) * (W - L - R);
  const y = (h) => T + (1 - (h - lo) / (hi - lo)) * (H - T - B);
  let s = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Tide curve">`;
  // night and twilight behind the curve: dark below civil twilight, lighter from there to sunrise and sunset
  if (sunAlt) {
    const STEP = 300, band = (u) => { const a = sunAlt(u); return a > SUN_H.rise ? "" : a > SUN_H.civil ? "twi" : "night"; };
    let a = d0, k = band(d0 + STEP / 2);
    for (let u = d0 + STEP; u <= d1; u += STEP) {
      const k2 = u < d1 ? band(u + STEP / 2) : null;
      if (k2 !== k) {
        if (k) s += `<rect x="${x(a).toFixed(1)}" y="${T}" width="${(x(Math.min(u, d1)) - x(a)).toFixed(1)}" height="${H - T - B}" class="${k}"/>`;
        a = u; k = k2;
      }
    }
  }
  // grid: every 3 hours, every metre
  for (let k = 0; k <= 24; k += 3) {
    const t = d0 + k * 3600;
    if (t > d1) break;
    s += `<line x1="${x(t)}" x2="${x(t)}" y1="${T}" y2="${H - B}" class="g"/>`;
    s += `<text x="${x(t)}" y="${H - 6}" class="ax" text-anchor="middle">${hhmm(t, tz).slice(0, 2)}</text>`;
  }
  for (let h = lo; h <= hi; h += hi - lo > 4 ? 2 : 1) {
    s += `<line x1="${L}" x2="${W - R}" y1="${y(h)}" y2="${y(h)}" class="g"/><text x="${L - 4}" y="${y(h) + 3}" class="ax" text-anchor="end">${h}</text>`;
  }
  if (r.levels?.msl != null) s += `<line x1="${L}" x2="${W - R}" y1="${y(r.levels.msl)}" y2="${y(r.levels.msl)}" class="msl"/>`;
  if (pts.length > 1) {
    const d = pts.map((p, i) => `${i ? "L" : "M"}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join("");
    s += `<path d="${d}L${x(pts.at(-1)[0]).toFixed(1)},${y(lo)}L${x(pts[0][0]).toFixed(1)},${y(lo)}Z" class="fill"/>`;
    s += `<path d="${d}" class="line"/>`;
  }
  for (const e of ex) {
    const above = e.high;
    s += `<circle cx="${x(e.t)}" cy="${y(e.h)}" r="3" class="pt"/>`;
    s += `<text x="${x(e.t)}" y="${y(e.h) + (above ? -6 : 13)}" class="lbl" text-anchor="middle">${hhmm(e.t, tz)} ${e.h.toFixed(1)}</text>`;
  }
  if (now >= d0 && now <= d1) {
    s += `<line x1="${x(now)}" x2="${x(now)}" y1="${T}" y2="${H - B}" class="now"/>`;
    const at = heightAt(pts, now);
    if (at) {
      s += `<circle cx="${x(now)}" cy="${y(at.h)}" r="4" class="nowpt"/>`;
      s += `<text x="${Math.min(x(now) + 6, W - 70)}" y="${T + 10}" class="nowlbl">${hhmm(now, tz)} ${at.h.toFixed(1)} m ${at.rising ? "↑" : "↓"}</text>`;
    }
  }
  return `${s}</svg>`;
}

/** Height at time t on a curve of [t, h] points, interpolated between the points either side
 *  (the curve's points can be half an hour or more apart), and whether the tide is rising.
 *  Null outside the curve, except within 10 minutes of its first or last point. */
export function heightAt(pts, t) {
  if (!pts.length) return null;
  const i = pts.findIndex((p) => p[0] >= t);
  if (i > 0) {
    const [t0, h0] = pts[i - 1], [t1, h1] = pts[i];
    return { h: t1 === t0 ? h1 : h0 + ((h1 - h0) * (t - t0)) / (t1 - t0), rising: h1 >= h0 };
  }
  const e = i === 0 ? 0 : pts.length - 1; // before the first point, or after the last
  if (Math.abs(pts[e][0] - t) > 600 || pts.length < 2) return null;
  const a = pts[Math.max(e - 1, 0)], b = pts[Math.min(e + 1, pts.length - 1)];
  return { h: pts[e][1], rising: e === 0 ? pts[1][1] >= pts[0][1] : b[1] >= a[1] };
}

/** Station marker, after IMO SN.1/Circ.243 (ECDIS symbols, "tidal and water level
 *  information"): a diamond with T in it, thin solid line, in the AIS AtoN colour (as the
 *  weather stations). Standard ports (LINZ daily tables) full size; secondary ports a
 *  little smaller; places with mean levels only (no times) dashed. */
const TIDE_COL = "#6a1b9a";
export function tideImage(id) {
  if (id.startsWith("tg:")) return gaugeImage(id);
  if (!id.startsWith("tide:")) return null;
  const kind = id.slice(5);
  const S = 46, c = document.createElement("canvas");
  c.width = c.height = S;
  const g = c.getContext("2d");
  const h = kind === "daily" ? 20 : 17, m = S / 2; // half the diagonal, px at 2×
  const diamond = () => { g.beginPath(); g.moveTo(m, m - h); g.lineTo(m + h, m); g.lineTo(m, m + h); g.lineTo(m - h, m); g.closePath(); };
  g.lineJoin = "round";
  diamond(); g.lineWidth = 8; g.strokeStyle = "rgba(255,255,255,0.92)"; g.stroke(); // halo
  g.fillStyle = "rgba(255,255,255,0.88)"; g.fill();
  diamond(); g.lineWidth = 2.6; g.strokeStyle = TIDE_COL;
  if (kind === "levels") g.setLineDash([5, 4]);
  g.stroke(); g.setLineDash([]);
  g.fillStyle = TIDE_COL;
  g.font = `bold ${kind === "daily" ? 22 : 19}px "Segoe UI", system-ui, sans-serif`;
  g.textAlign = "center"; g.textBaseline = "middle";
  g.fillText("T", m, m + 1.5);
  return g.getImageData(0, 0, S, S);
}

/** The tide gauge beside a station: a bar (thick outline, clear inside, as SN.1/Circ.243
 *  has it) filled to the tide's place between low and high water with chevrons pointing
 *  the way it is going: up rising, down falling. "tg:<0..8>:<u|d>". */
function gaugeImage(id) {
  const [, n, dir] = id.split(":");
  const k = Math.max(0, Math.min(8, Number(n) || 0)), up = dir === "u";
  const W = 22, H = 52, c = document.createElement("canvas"); // 2× pixels
  c.width = W; c.height = H;
  const g = c.getContext("2d");
  const x0 = 3, x1 = W - 3, y0 = 3, y1 = H - 3, step = (y1 - y0) / 8;
  g.lineJoin = "round"; g.lineCap = "round";
  // halo and clear inside
  g.fillStyle = "rgba(255,255,255,0.75)"; g.fillRect(x0, y0, x1 - x0, y1 - y0);
  g.strokeStyle = "rgba(255,255,255,0.92)"; g.lineWidth = 6; g.strokeRect(x0, y0, x1 - x0, y1 - y0);
  // the water: chevrons, one per step, pointing the way the tide is going
  g.strokeStyle = "#1e6fb5"; g.lineWidth = 2.6;
  for (let i = 0; i < k; i++) {
    const yb = y1 - i * step, ym = yb - step / 2;
    const tip = up ? ym - step * 0.32 : ym + step * 0.32, base = up ? ym + step * 0.32 : ym - step * 0.32;
    g.beginPath(); g.moveTo(x0 + 2, base); g.lineTo(W / 2, tip); g.lineTo(x1 - 2, base); g.stroke();
  }
  g.strokeStyle = TIDE_COL; g.lineWidth = 3; g.strokeRect(x0, y0, x1 - x0, y1 - y0);
  return g.getImageData(0, 0, W, H);
}
