// The ocean below the surface, from a GRIB with a depth stack (Copernicus ocean model,
// "Every depth to 500 m"): the water column at the cursor (temperature and current against
// depth, with the thermocline and the shear marked) and a section along a line drawn on the
// chart (distance across, depth down), shown in the dock. Maps at a depth, and the
// thermocline and shear maps, are weather layers (weather.js).
import { col, alpha, onTheme, ramp as dim } from "./theme.js";
import { invoke } from "@tauri-apps/api/core";

const empty = { type: "FeatureCollection", features: [] };
const TURBO = ["#30123b", "#4145ab", "#4675ed", "#39a2fc", "#1bcfd4", "#24eca6", "#61fc6c", "#a4fc3b", "#d1e834", "#f3c63a", "#fe9b2d", "#f36315", "#d93806", "#a51301"];
const OUTSIDE = "#dfe4e6"; // water outside the filter's set ends (hidden on the chart)
const CURRENT = ["#f7fbff", "#c6dbef", "#9ecae1", "#6baed6", "#4292c6", "#2171b5", "#08519c", "#08306b"];

/** A colour from a list, for t in 0..1. */
export function ramp(cols, t) {
  const x = Math.max(0, Math.min(1, t)) * (cols.length - 1);
  const i = Math.min(cols.length - 2, Math.floor(x)), f = x - i;
  const a = cols[i], b = cols[i + 1];
  const c = (s, k) => parseInt(s.slice(1 + 2 * k, 3 + 2 * k), 16);
  const mix = (k) => Math.round(c(a, k) + (c(b, k) - c(a, k)) * f);
  return `rgb(${mix(0)},${mix(1)},${mix(2)})`;
}

/** Tidy axis ticks over lo..hi, about n of them. */
export function niceTicks(lo, hi, n = 5) {
  if (!(hi > lo)) return [lo];
  const raw = (hi - lo) / n, p = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * p).find((s) => s >= raw);
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(+v.toFixed(6));
  return out;
}

const finite = (a) => a.filter((v) => v != null && Number.isFinite(v));

/** A small arrow in SVG pointing the way the current flows (degrees true, north up), centred on x, y. */
export function setArrow(x, y, deg, len = 11) {
  const h = len / 2;
  return `<g class="set" transform="translate(${x.toFixed(1)},${y.toFixed(1)}) rotate(${Math.round(deg)})"><line x1="0" y1="${h}" x2="0" y2="${-h + 1}"/><path d="M-3.2,${-h + 3.6}L0,${-h}L3.2,${-h + 3.6}"/></g>`;
}

/** The water column as an SVG, three panels side by side on one depth axis: temperature (°C),
 *  salinity (PSU) and current (kn), with the thermocline (dashed) and the shear (dotted) across them. */
export function profileSvg(p, { w = 560, h = 240 } = {}) {
  // a narrow column for the set (the way the current flows, north up) beside the current panel
  const hasSet = !!p.set && p.set.some((v, i) => v != null && p.kn?.[i] != null), setW = hasSet ? 30 : 0;
  const m = { l: 40, r: 8 + setW, t: 20, b: 18 }, gap = 14;
  const deep = Math.max(...p.depths.filter((_, i) => p.temp[i] != null || p.kn[i] != null || p.sal[i] != null), 10);
  const y = (d) => m.t + (d / deep) * (h - m.t - m.b);
  const panels = [
    { key: "temp", label: "Temperature °C", cls: "temp", dp: 1 },
    { key: "sal", label: "Salinity PSU", cls: "sal", dp: 2 },
    { key: "kn", label: "Current kn", cls: "kn", dp: 1, zero: true },
  ].filter((q) => finite(p[q.key]).length);
  const pw = (w - m.l - m.r - gap * (panels.length - 1)) / Math.max(panels.length, 1);
  let s = `<svg class="wx-profile-svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="Temperature, salinity and current against depth">`;
  for (const d of niceTicks(0, deep, 5)) s += `<text x="${m.l - 4}" y="${y(d) + 3}" text-anchor="end">${d}</text>`;
  s += `<text x="${m.l - 4}" y="${m.t - 8}" text-anchor="end" class="u">m</text>`;
  panels.forEach((q, k) => {
    const x0 = m.l + k * (pw + gap), x1 = x0 + pw;
    const vs = finite(p[q.key]);
    let lo = q.zero ? 0 : Math.min(...vs), hi = Math.max(...vs);
    // at least two labelled ticks, even on a narrow range
    let ticks = niceTicks(lo, hi > lo ? hi : lo + 1, 3);
    if (ticks.length < 2) ticks = niceTicks(lo, hi > lo ? hi : lo + 1, 6);
    lo = Math.min(lo, ticks[0]); hi = Math.max(hi, ticks.at(-1), lo + 1e-6);
    const x = (v) => x0 + ((v - lo) / (hi - lo)) * pw;
    s += `<rect x="${x0}" y="${m.t}" width="${pw}" height="${h - m.t - m.b}" class="frame"/>`;
    for (const d of niceTicks(0, deep, 5)) s += `<line x1="${x0}" x2="${x1}" y1="${y(d)}" y2="${y(d)}" class="grid"/>`;
    for (const v of ticks) s += `<text x="${x(v)}" y="${h - 5}" text-anchor="middle" class="${q.cls}">${+v.toFixed(q.dp + 1)}</text>`;
    s += `<text x="${x0 + pw / 2}" y="${m.t - 7}" text-anchor="middle" class="${q.cls} h">${q.label}</text>`;
    if (p.thermocline) s += `<line x1="${x0}" x2="${x1}" y1="${y(p.thermocline[0])}" y2="${y(p.thermocline[0])}" class="thermo"/>`;
    if (p.shear) s += `<line x1="${x0}" x2="${x1}" y1="${y(p.shear[0])}" y2="${y(p.shear[0])}" class="shear"/>`;
    let d = "", pen = false;
    p.depths.forEach((z, i) => { const v = p[q.key][i]; if (v == null) { pen = false; return; } d += `${pen ? "L" : "M"}${x(v).toFixed(1)},${y(z).toFixed(1)}`; pen = true; });
    s += `<path d="${d}" class="${q.cls}"/>`;
  });
  if (hasSet) {
    const x0 = w - 8 - setW + 4, xc = x0 + (setW - 4) / 2;
    s += `<rect x="${x0}" y="${m.t}" width="${setW - 4}" height="${h - m.t - m.b}" class="frame"/>`;
    s += `<text x="${xc}" y="${m.t - 7}" text-anchor="middle" class="kn h">Set</text>`;
    s += `<text x="${xc}" y="${h - 5}" text-anchor="middle" class="kn">↑N</text>`;
    for (const d of niceTicks(0, deep, 5)) s += `<line x1="${x0}" x2="${x0 + setW - 4}" y1="${y(d)}" y2="${y(d)}" class="grid"/>`;
    if (p.thermocline) s += `<line x1="${x0}" x2="${x0 + setW - 4}" y1="${y(p.thermocline[0])}" y2="${y(p.thermocline[0])}" class="thermo"/>`;
    if (p.shear) s += `<line x1="${x0}" x2="${x0 + setW - 4}" y1="${y(p.shear[0])}" y2="${y(p.shear[0])}" class="shear"/>`;
    // one arrow per level, thinned so they don't touch
    let last = -Infinity;
    p.depths.forEach((z, i) => {
      const dir = p.set[i];
      if (dir == null || p.kn[i] == null || y(z) - last < 13) return;
      last = y(z);
      s += setArrow(xc, Math.min(Math.max(y(z), m.t + 6), h - m.b - 6), dir);
    });
  }
  s += `<line class="hover" x1="${m.l}" x2="${w - 8}" y1="0" y2="0" visibility="hidden"/>`;
  return s + `</svg>`;
}
/** The depth (m) under a y position of profileSvg's picture. */
export function profileDepthAt(p, py, h = 240) {
  const m = { t: 20, b: 18 };
  const deep = Math.max(...p.depths.filter((_, i) => p.temp[i] != null || p.kn[i] != null || p.sal[i] != null), 10);
  return ((py - m.t) / (h - m.t - m.b)) * deep;
}

/** Line segments [[x,y],[x,y]] where a grid (vals[row][col], null for none) crosses `level`,
 *  the grid's points at xs (columns) and ys (rows): marching squares, linear along the edges. */
export function isoSegments(vals, xs, ys, level) {
  const out = [];
  for (let z = 0; z + 1 < ys.length; z++) {
    for (let x = 0; x + 1 < xs.length; x++) {
      const v = [vals[z]?.[x], vals[z]?.[x + 1], vals[z + 1]?.[x + 1], vals[z + 1]?.[x]];
      if (v.some((a) => a == null)) continue;
      const p = [[xs[x], ys[z]], [xs[x + 1], ys[z]], [xs[x + 1], ys[z + 1]], [xs[x], ys[z + 1]]];
      const pts = [];
      for (let i = 0; i < 4; i++) {
        const j = (i + 1) % 4, a = v[i], b = v[j];
        if ((a < level) !== (b < level)) {
          const t = (level - a) / (b - a);
          pts.push([p[i][0] + (p[j][0] - p[i][0]) * t, p[i][1] + (p[j][1] - p[i][1]) * t]);
        }
      }
      if (pts.length >= 2) out.push([pts[0], pts[1]]);
      if (pts.length === 4) out.push([pts[2], pts[3]]);
    }
  }
  return out;
}

// layers about the water itself: with one of these shown, "Below the surface" shows too (its
// buttons greyed out until a file with every depth is loaded), so the way in is seen
const WATER = new Set(["sst", "sss", "skin", "subt", "subs", "subcur", "current", "mld", "thermo_depth", "thermo_str", "shear_depth", "shear_str"]);
const NEEDS = "Needs a Copernicus ocean file with every depth to 500 m";

export function setupDepthStack(map, { weather, dock, getDepths, getMarks }) {
  const $ = (id) => document.getElementById(id);
  // ---------- the water column at the cursor (a dock view) ------------------------------------
  // In the side panel: a one-line summary at the cursor and the buttons; the picture is in the dock,
  // where it can be seen while the mouse is on the chart. It follows the cursor and keeps the last
  // place with water when the cursor leaves the chart; a click on the chart pins it there.
  const box = document.createElement("div");
  box.id = "wx-profile";
  box.className = "wx-profile";
  box.hidden = true;
  box.innerHTML = `<div class="wx-profile-head"><b>Below the surface</b> <span class="wx-profile-note"></span></div>
    <div class="wx-profile-need wx-note" hidden>${NEEDS}. <a href="#" class="wx-profile-get" title="Weather and tides › Download GRIBs, with the Copernicus ocean model chosen: tick Every depth to 500 m">Get…</a></div>
    <div class="wx-profile-btns"><button type="button" class="wx-wc-btn" title="Temperature, salinity and current against depth at the cursor, in the dock">Water column</button>
    <button type="button" class="wx-section-btn" title="Draw a line on the chart: a section along it shows the water from the surface down, in the dock">Section along a line…</button></div>`;
  // at the foot of the weather layers, above the data at the cursor (which grows and shrinks as
  // the cursor moves, and would push the buttons off the panel), and moved with them (sidepanel.js)
  const at = $("side-weather");
  at?.append(box);
  const note = box.querySelector(".wx-profile-note");
  const need = box.querySelector(".wx-profile-need");
  const btns = [box.querySelector(".wx-wc-btn"), box.querySelector(".wx-section-btn")];
  const hasStack = () => !!weather.stackPath();
  // shown with a depth stack loaded, or with a water layer on the chart (then saying what it needs)
  function showBox() {
    const stack = hasStack();
    box.hidden = !stack && !WATER.has(weather.layerKey?.());
    need.hidden = stack;
    for (const b of btns) { b.disabled = !stack; b.title = stack ? b.dataset.tip : NEEDS; }
    if (!stack) note.textContent = "";
  }
  for (const b of btns) b.dataset.tip = b.title;
  box.querySelector(".wx-profile-get").onclick = (e) => { e.preventDefault(); getDepths?.(); };
  showBox();
  weather.onChange?.(showBox);
  map.addSource("wc-pin", { type: "geojson", data: empty });
  map.addLayer({ id: "wc-pin", type: "circle", source: "wc-pin", paint: { "circle-radius": 6, "circle-color": "#e4572e", "circle-stroke-color": "#fff", "circle-stroke-width": 2 } });
  let prof = null, profAt = null, pinned = null, busy = false, again = null, wcBody = null;
  const fmtPos = (c) => `${Math.abs(c[1]).toFixed(3)}°${c[1] < 0 ? "S" : "N"} ${Math.abs(c[0]).toFixed(3)}°${c[0] < 0 ? "W" : "E"}`;
  const summary = (p) => !p ? "" : [
    p.thermocline ? `thermocline ${Math.round(p.thermocline[0])} m (${p.thermocline[1].toFixed(2)} °C/10 m)` : "well mixed: no thermocline",
    p.shear ? `shear ${Math.round(p.shear[0])} m (${p.shear[1].toFixed(2)} kn/10 m)` : null,
  ].filter(Boolean).join(" · ");
  async function fetchProfile(at) {
    const path = weather.stackPath();
    showBox();
    if (!path || !at) return;
    if (busy) { again = at; return; }
    busy = true;
    try {
      const p = await invoke("grib_profile", { path, lat: at[1], lon: at[0], t: weather.current().t });
      // over land the last place with water stays (unless pinned there)
      if (p || pinned) { prof = p; profAt = at; }
      note.textContent = p ? `· ${summary(p)}` : "";
      drawProfile();
    } catch { /* unloaded */ }
    busy = false;
    if (again) { const a = again; again = null; fetchProfile(a); }
  }
  weather.onPoint((_row, at) => { if (!pinned && at) fetchProfile(at); });
  weather.onTime(() => { if (profAt) fetchProfile(profAt); });
  weather.onLoaded(() => { showBox(); if (hasStack() && profAt) fetchProfile(profAt); });
  box.querySelector(".wx-wc-btn").onclick = () => dock.show("watercol");
  box.querySelector(".wx-section-btn").onclick = () => startDrawing();
  map.on("click", (e) => {
    if (drawing || dock.current() !== "watercol") return;
    pinned = [e.lngLat.lng, e.lngLat.lat];
    map.getSource("wc-pin").setData({ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: pinned } });
    fetchProfile(pinned);
    dock.refresh("watercol");
  });
  const unpin = () => { pinned = null; map.getSource("wc-pin").setData(empty); };
  function drawProfile() {
    if (!wcBody?.isConnected) return;
    const host = wcBody.parentElement ?? wcBody;
    const W = Math.max(360, host.clientWidth - 24), H = Math.max(150, host.clientHeight - 34);
    const head = `<div class="wc-head">${profAt ? `${pinned ? "Pinned at" : "At the cursor,"} ${fmtPos(profAt)}` : "Move the cursor over the sea"}${prof ? ` · ${summary(prof)}` : ""}</div>`;
    if (!prof) { wcBody.innerHTML = head + `<p class="wx-note">${profAt ? "No water column here (land, or outside the file)." : ""}</p>`; return; }
    wcBody.innerHTML = head + `<div class="wc-plot">${profileSvg(prof, { w: W, h: H })}<div class="sect-tip" hidden></div></div>`;
    const svg = wcBody.querySelector("svg"), tip = wcBody.querySelector(".sect-tip"), line = svg.querySelector(".hover");
    svg.onmousemove = (e) => {
      const r = svg.getBoundingClientRect(), py = ((e.clientY - r.top) / r.height) * H;
      const z = profileDepthAt(prof, py, H);
      const i = prof.depths.reduce((b, d, k) => (Math.abs(d - z) < Math.abs(prof.depths[b] - z) ? k : b), 0);
      const yy = 20 + (prof.depths[i] / Math.max(...prof.depths.filter((_, k) => prof.temp[k] != null || prof.kn[k] != null || prof.sal[k] != null), 10)) * (H - 38);
      line.setAttribute("y1", yy); line.setAttribute("y2", yy); line.setAttribute("visibility", "visible");
      const v = (x, dp, u) => (x == null ? null : `${x.toFixed(dp)} ${u}`);
      tip.hidden = false;
      tip.style.left = `${e.clientX - r.left + 12}px`; tip.style.top = `${e.clientY - r.top + 8}px`;
      tip.textContent = [`${prof.depths[i] < 10 ? prof.depths[i].toFixed(1) : Math.round(prof.depths[i])} m`, v(prof.temp[i], 1, "°C"), v(prof.sal[i], 2, "PSU"),
        prof.kn[i] == null ? null : `${prof.kn[i].toFixed(1)} kn toward ${String(prof.set[i]).padStart(3, "0")}°`].filter(Boolean).join(" · ");
    };
    svg.onmouseleave = () => { tip.hidden = true; line.setAttribute("visibility", "hidden"); };
  }
  dock.register("watercol", {
    title: "Water column",
    render(body, tools) {
      const follow = document.createElement("button");
      follow.textContent = pinned ? "Follow the cursor" : "Click the chart to pin";
      follow.disabled = !pinned;
      follow.title = "The water column follows the cursor; a click on the chart pins it to that place";
      follow.onclick = () => { unpin(); dock.refresh("watercol"); };
      tools.append(follow);
      if (!hasStack()) { follow.hidden = true; body.innerHTML = `<p class="wx-note">${NEEDS} (Weather and tides › Download GRIBs).</p>`; return; }
      wcBody = document.createElement("div");
      wcBody.className = "wc-body";
      body.append(wcBody);
      requestAnimationFrame(drawProfile);
    },
  });
  dock.onChange((cur) => { if (cur !== "watercol") { unpin(); wcBody = null; } });
  // the dock resized: draw again to fit
  let fitTimer = null;
  window.addEventListener("racenav-layout", () => {
    clearTimeout(fitTimer);
    fitTimer = setTimeout(() => { if (dock.current() === "watercol") drawProfile(); else if (dock.current() === "section" && section) dock.refresh("section"); }, 150);
  });

  // ---------- a section along a line --------------------------------------------------------
  map.addSource("sect-line", { type: "geojson", data: empty });
  map.addSource("sect-here", { type: "geojson", data: empty });
  map.addLayer({ id: "sect-line", type: "line", source: "sect-line", layout: { "line-cap": "round" }, paint: { "line-color": "#b1005d", "line-width": 2.5, "line-dasharray": [2, 1] } });
  map.addLayer({ id: "sect-pts", type: "circle", source: "sect-line", filter: ["==", ["geometry-type"], "Point"], paint: { "circle-radius": 4, "circle-color": "#fff", "circle-stroke-color": "#b1005d", "circle-stroke-width": 2 } });
  map.addLayer({ id: "sect-here", type: "circle", source: "sect-here", paint: { "circle-radius": 6, "circle-color": "#b1005d", "circle-stroke-color": "#fff", "circle-stroke-width": 2 } });
  let drawing = false, line = [], rubber = null, section = null, kind = "temp";
  let hover = null; // the point of the section under the mouse: { xi, zi }
  const showLine = () => {
    const pts = rubber ? [...line, rubber] : line;
    map.getSource("sect-line").setData({ type: "FeatureCollection", features: [
      ...(pts.length > 1 ? [{ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: pts } }] : []),
      ...line.map((c) => ({ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: c } })),
    ] });
  };
  // the line before "Draw another line", back if the new one is cancelled
  let before = null;
  function startDrawing() {
    if (!hasStack()) { showBox(); return; }
    before = line.length > 1 && section ? { line, section } : null;
    drawing = true; line = []; rubber = null; showLine();
    map.getCanvas().style.cursor = "crosshair";
    map.doubleClickZoom.disable();
    // the dock says what to do, where it can be seen
    if (dock.current() === "section") dock.refresh("section"); else dock.show("section");
  }
  function stopDrawing(keep) {
    drawing = false; rubber = null;
    map.getCanvas().style.cursor = "";
    setTimeout(() => map.doubleClickZoom.enable(), 0);
    if (!(keep && line.length > 1) && before) {
      // cancelled: the last section again
      ({ line, section } = before); before = null; showLine(); dock.refresh("section");
      return;
    }
    before = null;
    if (keep && line.length > 1) {
      // the kind of water the chart is showing
      const k = weather.layerKey?.();
      if (["sss", "subs"].includes(k)) kind = "sal"; else if (["sst", "subt", "skin"].includes(k)) kind = "temp";
      showLine(); section = null; dock.show("section"); fetchSection();
    }
    else { line = []; showLine(); if (dock.current() === "section") dock.show(null); }
  }
  map.on("click", (e) => {
    if (!drawing) return;
    line.push([e.lngLat.lng, e.lngLat.lat]); showLine();
    if (dock.current() === "section") dock.refresh("section");
  });
  map.on("mousemove", (e) => { if (drawing && line.length) { rubber = [e.lngLat.lng, e.lngLat.lat]; showLine(); } });
  map.on("dblclick", (e) => { if (!drawing) return; e.preventDefault(); stopDrawing(true); });
  window.addEventListener("keydown", (e) => {
    if (!drawing) return;
    if (e.key === "Escape") { e.preventDefault(); stopDrawing(false); }
    if (e.key === "Enter") { e.preventDefault(); stopDrawing(true); }
  });

  let fetching = 0;
  async function fetchSection() {
    const path = weather.stackPath();
    if (!path || line.length < 2) return;
    const n = ++fetching;
    try {
      const s = await invoke("grib_section", { path, line, t: weather.current().t, n: 200 });
      if (n !== fetching) return;
      section = s;
    } catch { section = null; }
    if (dock.current() === "section") dock.refresh("section");
  }
  weather.onTime(() => { if (dock.current() === "section" && line.length > 1) fetchSection(); });
  // the filter in the data panel moved: the section's colours follow it
  let filterFrame = 0;
  weather.onChange?.(() => {
    if (dock.current() !== "section" || !section || kind === "kn" || filterFrame) return;
    filterFrame = requestAnimationFrame(() => { filterFrame = 0; if (dock.current() === "section" && section) dock.refresh("section"); });
  });
  dock.onChange((cur) => {
    // another view (or the dock closed) while drawing: the drawing stops
    if (cur !== "section" && drawing) { before = null; stopDrawing(false); }
    if (cur !== "section" && !drawing) { line = []; section = null; showLine(); map.getSource("sect-here").setData(empty); }
  });

  const KINDS = { temp: ["Temperature", "°C"], sal: ["Salinity", "PSU"], kn: ["Current", "kn"] };
  dock.register("section", {
    title: "Section",
    render(body, tools) {
      tools.innerHTML = "";
      if (drawing) {
        // drawing the line: what to do, and buttons for those without a keyboard to hand
        const finish = document.createElement("button");
        finish.textContent = "Finish";
        finish.disabled = line.length < 2;
        finish.onclick = () => stopDrawing(true);
        const cancel = document.createElement("button");
        cancel.textContent = "Cancel";
        cancel.onclick = () => stopDrawing(false);
        tools.append(finish, cancel);
        body.innerHTML = `<p class="sect-draw"><b>Drawing a section line.</b> Click on the chart where the line starts, then at each turn of it` +
          ` (${line.length} point${line.length === 1 ? "" : "s"} so far). Double-click, Enter or Finish to end it; Esc or Cancel to stop.</p>`;
        return;
      }
      const sel = document.createElement("select");
      for (const [k, [label]] of Object.entries(KINDS)) sel.append(new Option(label, k));
      sel.value = kind;
      sel.onchange = () => { kind = sel.value; dock.refresh("section"); };
      // the palette changed: the section again, in its colours (the canvas doesn't follow by itself)
      offTheme?.();
      offTheme = onTheme(() => { if (section && body.isConnected) drawSection(body); });
      const redraw = document.createElement("button");
      redraw.textContent = "Draw another line";
      redraw.onclick = () => startDrawing();
      tools.append(sel, redraw);
      if (!hasStack()) { sel.hidden = redraw.hidden = true; body.innerHTML = `<p class="wx-note">${NEEDS} (Weather and tides › Download GRIBs).</p>`; return; }
      if (!section) { body.innerHTML = `<p class="wx-note">${line.length > 1 ? "Reading the section…" : "Draw a line on the chart: Draw another line, Section along a line… at the foot of Weather layers and filters, or right-click the chart › Section from here."}</p>`; return; }
      drawSection(body);
    },
  });

  let offTheme = null;
  function drawSection(body) {
    const s = section;
    const vals = s[kind];
    const all = finite(vals.flat());
    body.innerHTML = "";
    const wrap = document.createElement("div");
    wrap.className = "sect-wrap";
    const cv = document.createElement("canvas");
    const tip = document.createElement("div");
    tip.className = "sect-tip";
    const key = document.createElement("div");
    key.className = "sect-key";
    wrap.append(cv, tip);
    body.append(wrap, key);
    if (!all.length) { key.textContent = "No values along this line (land, or outside the file)."; return; }
    const lo = Math.min(...all), hi = Math.max(...all);
    // temperature and salinity in the colours of the filter in the data panel (as on the chart),
    // else spread over the values along the line
    const flt = weather.sectionFilter?.(kind, [lo, hi]) ?? null;
    const cols = kind === "kn" ? CURRENT : TURBO;
    const colour = flt ? flt.colour : (v) => ramp(cols, (v - (kind === "kn" ? 0 : lo)) / Math.max(hi - (kind === "kn" ? 0 : lo), 1e-6));
    // deepest level with a value anywhere: the picture stops there
    let nz = s.depths.length;
    while (nz > 1 && vals[nz - 1].every((v) => v == null)) nz--;
    const deep = s.depths[nz - 1];
    const W = Math.max(300, body.clientWidth - 8), H = Math.max(120, body.clientHeight - 34);
    const dpr = window.devicePixelRatio || 1;
    cv.width = W * dpr; cv.height = H * dpr; cv.style.width = `${W}px`; cv.style.height = `${H}px`;
    const g = cv.getContext("2d");
    g.scale(dpr, dpr);
    const m = { l: 40, r: 8, t: 6, b: 18 };
    const total = s.dist.at(-1) || 1;
    const X = (d) => m.l + (d / total) * (W - m.l - m.r);
    const Y = (z) => m.t + (z / deep) * (H - m.t - m.b);
    // each cell from half-way to the previous level/point to half-way to the next
    const edge = (arr, i, f) => (i <= 0 ? f(arr[0]) - (f(arr[1]) - f(arr[0])) / 2 : i >= arr.length ? f(arr.at(-1)) + (f(arr.at(-1)) - f(arr.at(-2))) / 2 : (f(arr[i - 1]) + f(arr[i])) / 2);
    g.fillStyle = dim("#8a7a4a"); // below the sea floor
    g.fillRect(m.l, m.t, W - m.l - m.r, H - m.t - m.b);
    for (let z = 0; z < nz; z++) {
      const y0 = Math.max(m.t, edge(s.depths, z, Y)), y1 = Math.min(H - m.b, edge(s.depths, z + 1, Y));
      for (let x = 0; x < s.dist.length; x++) {
        const v = vals[z][x];
        if (v == null) continue;
        g.fillStyle = dim(colour(v) ?? OUTSIDE);
        const x0 = Math.max(m.l, edge(s.dist, x, X)), x1 = Math.min(W - m.r, edge(s.dist, x + 1, X));
        g.fillRect(x0, y0, x1 - x0 + 0.6, y1 - y0 + 0.6);
      }
    }
    // the thermocline along the line
    if (kind !== "sal") {
      g.strokeStyle = col("snd-ink", "#fff"); g.lineWidth = 1.6; g.setLineDash([5, 3]);
      g.beginPath();
      let pen = false;
      s.thermocline.forEach((z, x) => { if (z == null) { pen = false; return; } if (pen) g.lineTo(X(s.dist[x]), Y(z)); else g.moveTo(X(s.dist[x]), Y(z)); pen = true; });
      g.stroke(); g.setLineDash([]);
    }
    // the way the current flows, north up, on a coarse grid over the colours
    if (kind === "kn" && s.set) {
      const sx = 46, sy = 26, L = 11;
      for (let py = m.t + sy / 2; py < H - m.b; py += sy) {
        const zi = s.depths.reduce((b, v, i) => (Math.abs(Y(v) - py) < Math.abs(Y(s.depths[b]) - py) ? i : b), 0);
        if (zi >= nz) continue;
        for (let px = m.l + sx / 2; px < W - m.r; px += sx) {
          const d = ((px - m.l) / (W - m.l - m.r)) * total;
          const xi = s.dist.reduce((b, v, i) => (Math.abs(v - d) < Math.abs(s.dist[b] - d) ? i : b), 0);
          const dir = s.set[zi]?.[xi];
          if (dir == null || vals[zi]?.[xi] == null) continue;
          g.save(); g.translate(px, Y(s.depths[zi])); g.rotate((dir * Math.PI) / 180);
          // dark arrow with a light halo: readable on every colour of the scale
          for (const [c, lw] of [[alpha(col("plot-halo", "#fff"), 0.85), 3.6], [col("plot-ink", "#1d2a33"), 1.4]]) {
            g.strokeStyle = c; g.fillStyle = c; g.lineWidth = lw; g.lineJoin = "round";
            g.beginPath(); g.moveTo(0, L / 2); g.lineTo(0, -L / 2 + 2); g.stroke();
            g.beginPath(); g.moveTo(-3.4, -L / 2 + 3.8); g.lineTo(0, -L / 2); g.lineTo(3.4, -L / 2 + 3.8); g.closePath(); g.fill(); g.stroke();
          }
          g.restore();
        }
      }
    }
    // the target: a bold line where the water is at the target value
    if (flt?.tg != null) {
      const xs = s.dist.map(X), ys = s.depths.slice(0, nz).map(Y);
      const segs = isoSegments(vals, xs, ys, flt.tg);
      for (const [w, c] of [[4.5, alpha(col("plot-halo", "#fff"), 0.9)], [2.2, col("plot-ink", "#111")]]) {
        g.strokeStyle = c; g.lineWidth = w; g.lineCap = "round";
        g.beginPath();
        for (const [a, b] of segs) { g.moveTo(a[0], a[1]); g.lineTo(b[0], b[1]); }
        g.stroke();
      }
    }
    g.fillStyle = col("plot-ink", "#1d2a33"); g.font = "11px system-ui, sans-serif"; g.textAlign = "right";
    for (const z of niceTicks(0, deep, 5)) { g.fillText(`${z} m`, m.l - 4, Y(z) + 4); }
    g.textAlign = "center";
    for (const d of niceTicks(0, total, 6)) g.fillText(`${d} NM`, X(d), H - 4);
    const [label, unit] = KINDS[kind];
    const fmt = (v) => (kind === "sal" ? v.toFixed(2) : v.toFixed(1));
    let bar;
    if (flt) {
      // the filter's colours from its lowest to highest stop, the target marked on the bar
      const a = flt.stops[0][0], b = flt.stops.at(-1)[0], w = b - a || 1;
      const tgMark = flt.tg != null && flt.tg >= a && flt.tg <= b ? `<i class="sect-tg" style="left:${((flt.tg - a) / w) * 100}%"></i>` : "";
      bar = `<span>${label} (filter in the data panel), ${fmt(a)}</span><span class="sect-bar data-ramp" style="background:linear-gradient(to right,${flt.stops.map(([v, c]) => `${c} ${((v - a) / w) * 100}%`).join(",")})">${tgMark}</span><span>${fmt(b)} ${unit}</span>` +
        (flt.tg != null ? `<span class="sect-target">━ target ${fmt(flt.tg)} ${unit}</span>` : "") +
        (all.some((v) => flt.colour(v) == null) ? `<span><span class="sect-out"></span> outside the filter</span>` : "");
    } else {
      bar = `<span>${label} along the line, ${fmt(kind === "kn" ? 0 : lo)}</span><span class="sect-bar data-ramp" style="background:linear-gradient(to right,${cols.join(",")})"></span><span>${fmt(hi)} ${unit}</span>`;
    }
    key.innerHTML = bar +
      (kind !== "sal" ? `<span class="sect-thermo">- - thermocline</span>` : "") + (kind === "kn" && s.set ? `<span>arrows: set, north up</span>` : "") + `<span class="wx-note">at ${new Date(weather.current().t * 1000).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" })}</span>`;
    cv.onmousemove = (e) => {
      const r = cv.getBoundingClientRect(), px = e.clientX - r.left, py = e.clientY - r.top;
      const d = ((px - m.l) / (W - m.l - m.r)) * total, z = ((py - m.t) / (H - m.t - m.b)) * deep;
      if (d < 0 || d > total || z < 0 || z > deep) { tip.hidden = true; map.getSource("sect-here").setData(empty); return; }
      const xi = s.dist.reduce((b, v, i) => (Math.abs(v - d) < Math.abs(s.dist[b] - d) ? i : b), 0);
      const zi = s.depths.reduce((b, v, i) => (Math.abs(v - z) < Math.abs(s.depths[b] - z) ? i : b), 0);
      const v = vals[zi]?.[xi];
      tip.hidden = false;
      tip.style.left = `${px + 12}px`; tip.style.top = `${py + 8}px`;
      const dir = kind === "kn" ? s.set?.[zi]?.[xi] : null;
      const vs = v == null ? "sea floor" : `${fmt(v)} ${unit}${dir == null ? "" : ` toward ${String(dir).padStart(3, "0")}°`}${flt?.tg != null ? ` (${v >= flt.tg ? "+" : "−"}${fmt(Math.abs(v - flt.tg))} on the target)` : ""}`;
      tip.textContent = `${vs} · ${Math.round(s.depths[zi])} m · ${s.dist[xi].toFixed(1)} NM`;
      map.getSource("sect-here").setData({ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: s.pts[xi] } });
      hover = { xi, zi };
    };
    cv.onmouseleave = () => { tip.hidden = true; hover = null; map.getSource("sect-here").setData(empty); };
    // right-click: drop a quick mark at this point of the line, with the water there in its notes
    cv.oncontextmenu = (e) => {
      e.preventDefault();
      cv.onmousemove(e);
      if (hover) markMenu(e.clientX, e.clientY, { ...hover });
    };
  }

  // ---------- quick marks on the section ------------------------------------------------------
  /** The place of a section point and what the water does there, for a mark's notes. */
  function pointInfo({ xi, zi }) {
    const s = section;
    if (!s?.pts?.[xi]) return null;
    const at = s.pts[xi];
    const z = s.depths[zi];
    const dp = (v, n) => (v == null ? null : v.toFixed(n));
    const set = s.set?.[zi]?.[xi];
    const water = [
      dp(s.temp?.[zi]?.[xi], 1) && `${dp(s.temp[zi][xi], 1)} °C`,
      dp(s.sal?.[zi]?.[xi], 2) && `${dp(s.sal[zi][xi], 2)} PSU`,
      dp(s.kn?.[zi]?.[xi], 1) && `current ${dp(s.kn[zi][xi], 1)} kn${set == null ? "" : ` toward ${String(Math.round(set)).padStart(3, "0")}°`}`,
    ].filter(Boolean);
    const thermo = s.thermocline?.[xi];
    const t = new Date(weather.current().t * 1000).toLocaleString("en-NZ", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false, timeZoneName: "short" });
    const depth = z < 10 ? z.toFixed(1) : Math.round(z);
    const lines = [
      `Section mark: ${s.dist[xi].toFixed(1)} NM along the line, at ${depth} m`,
      water.length ? `${water.join(" · ")} (at ${depth} m)` : `No water at ${depth} m here (sea floor)`,
      thermo != null ? `Thermocline ${Math.round(thermo)} m` : "Well mixed: no thermocline",
      `Chart time ${t}`,
      `Position ${fmtPos(at)}`,
    ];
    return { at, notes: lines.join("\n"), what: `${s.dist[xi].toFixed(1)} NM, ${depth} m` };
  }
  let menu = null;
  const closeMenu = () => { menu?.remove(); menu = null; };
  function markMenu(x, y, pt) {
    closeMenu();
    const info = pointInfo(pt);
    if (!info) return;
    const qm = getMarks?.();
    const slots = qm?.setSlots() ?? [];
    menu = document.createElement("div");
    menu.className = "ctx sect-ctx";
    const head = document.createElement("div");
    head.className = "ctx-head";
    head.textContent = `Quick mark at ${info.what}`;
    menu.append(head);
    slots.forEach((sl, n) => {
      // set 1 (the number keys), a line, then set 2
      if (sl.set === 2 && slots[n - 1]?.set === 1) menu.append(document.createElement("hr"));
      const b = document.createElement("button");
      b.innerHTML = `<img class="ctx-ic" alt="" src="${sl.icon}"> <span></span>${sl.key ? ` <kbd>Shift+${sl.key}</kbd>` : ""}`;
      b.querySelector("span").textContent = sl.label;
      b.title = "Drop this mark here, in the Inbox (kept 5 days unless moved to a folder), with the water at this point in its notes";
      b.onclick = () => { closeMenu(); qm.dropAt(sl.i, info.at, { how: "on a section", notes: info.notes, set: sl.set }); };
      menu.append(b);
    });
    if (!slots.length) {
      const p = document.createElement("div");
      p.className = "ctx-head"; p.style.whiteSpace = "normal";
      p.textContent = "No quick marks set: Settings › Number-key marks";
      menu.append(p);
    }
    document.body.append(menu);
    menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - menu.offsetWidth - 4))}px`;
    menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - menu.offsetHeight - 4))}px`;
    setTimeout(() => {
      const away = (e) => { if (!menu?.contains(e.target)) { closeMenu(); off(); } };
      const esc = (e) => { if (e.key === "Escape") { e.preventDefault(); closeMenu(); off(); } };
      const off = () => { document.removeEventListener("pointerdown", away, true); window.removeEventListener("keydown", esc, true); };
      document.addEventListener("pointerdown", away, true);
      window.addEventListener("keydown", esc, true);
    }, 0);
  }
  dock.onChange((cur) => { if (cur !== "section") { closeMenu(); hover = null; } });

  return {
    isDrawing: () => drawing,
    /** Shift+1…0 over the section: the point shown, with its notes; null when the mouse isn't on it. */
    markPoint: () => (hover && dock.current() === "section" ? pointInfo(hover) : null),
    hasStack,
    /** Right-click › Water column here: the dock's water column, pinned at that place. */
    waterColumnAt(at) {
      if (!hasStack()) return;
      dock.show("watercol");
      pinned = at;
      map.getSource("wc-pin").setData({ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: pinned } });
      fetchProfile(pinned);
      dock.refresh("watercol");
    },
    /** Right-click › Section from here: start drawing a section line with its first point there. */
    sectionFrom(at) {
      startDrawing();
      if (!drawing) return;
      line.push(at); showLine();
      dock.refresh("section");
    },
  };
}
