// Search drawer: lay out a search pattern (sarpattern.js) from a datum, with its track spacing and the
// drift, show it on the chart, and navigate it as a route (route.navigateExternal) moved on with the
// drift as it goes. The water searched is shaded, moving with the water.
import { invoke } from "@tauri-apps/api/core";
import { PRIMARY } from "./role.js";
import { ask } from "./ask.js";
import { parseCoord } from "./library.js";
import { setDrift } from "./setdrift.js";
import { patternOutline, patternPoints, pathAlong, patternLegs, patternLength, groundPoints, arrivalAtCsp, datumAt, offset, between, polar,
  spacingNm, markerDrift, defaultRadius, PATTERNS } from "./sarpattern.js";

const KEY = "tweedplot.search";
const CLEAR = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const CLEAR_AT = [[0, 1], [1, 1], [1, 0], [0, 0]];
const mercY = (lat) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));

/** The search pattern's labels, drawn on demand: "srl:<text>" (a name under a point) and "srn:<n>" (a leg number). */
export function searchImage(id) {
  const m = /^sr([ln]):(.+)$/.exec(id);
  if (!m) return null;
  const text = m[2], small = m[1] === "n";
  const c = document.createElement("canvas");
  const g = c.getContext("2d");
  const font = `700 ${small ? 20 : 22}px "Segoe UI", system-ui, sans-serif`;
  g.font = font;
  const w = Math.ceil(g.measureText(text).width) + 12;
  c.width = w; c.height = 30;
  g.font = font;
  g.textBaseline = "middle";
  g.lineWidth = 6.5; g.strokeStyle = "rgba(255,255,255,0.95)"; g.lineJoin = "round";
  g.strokeText(text, 6, 15);
  g.fillStyle = "#c2185b";
  g.fillText(text, 6, 15);
  return g.getImageData(0, 0, c.width, c.height);
}
const TAG = "search";
const WHY = {
  SS: "Where the position is known within close limits and the area is small: a person in the water, an object with little leeway. Starts at the datum. One boat.",
  VS: "Where the position is known accurately and the area is small. Starts at the datum, which can be marked with a dan buoy or smoke float. Legs 3, 6 and 9 come back through it. One boat.",
  PS: "A large area where the position is uncertain: even coverage. Legs run the length of the area. Good with more than one boat (each takes a strip).",
  CS: "As parallel sweep, but where the object is more likely at one end of the area: the search starts at that end and creeps along it.",
  TSR: "Only the intended route is known (a boat overdue on a passage): down one side of the track and back up the other. Often the first search, as it is quick to start.",
  TSN: "Only the intended route is known: once along it.",
  GL: "A lost pot string, longline or net with a rough last known line: legs across the line, creeping along it, for a sonar search or for grappling. Gear torn free drifts: choose a drift. On the seabed: None.",
};
const DEFAULTS = {
  type: "SS", datum: null, datumT: null, datumFrom: "", courseAuto: true, course: 0, turn: 1, radius: 0.5, secondPass: false,
  length: 2, width: 1, speed: 5, preset: "piw", poor: false, own: 0.2, swathM: 150, overlapPct: 20,
  anchor: "start", drift: "auto", set: 0, rate: 0, marker: null, markerDrift: null, liveDrift: null, swept: true,
  run: null, // while searching: { name, pts (water), legs, ref history, startT, nav, track: [[lon, lat, t]] }
};

function load() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(KEY) || "{}") || {}; } catch { /* ignore */ }
  const s = { ...DEFAULTS, ...saved };
  // the start (CSP) became the default after "middle" had been saved with everything else
  if (!saved.anchorSet) { s.anchor = "start"; s.anchorSet = true; }
  return s;
}

/** Where the datum is at `t`, from a history of drifts: [{ pos, t0, drift }] in time order (each from when it was set). */
function datumHist(hist, t) {
  let r = hist[0];
  for (const h of hist) if (h.t0 <= t) r = h;
  return datumAt(r, t);
}

export function setupSearch(map, { route, library, ui, toast, getBoat, getSog, getStw, getSafetyContour, weather }) {
  const $ = (id) => document.getElementById(id);
  const st = load();
  let mob = null;
  try { const m = JSON.parse(localStorage.getItem("racenav.alarms.mob") || "null"); if (m) mob = m; } catch { /* ignore */ }
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(st)); } catch { /* ignore */ } };
  const now = () => Date.now() / 1000;
  const running = () => !!st.run && route.navTag() === TAG;

  // ---------- chart layers ----------------------------------------------------------
  const empty = { type: "FeatureCollection", features: [] };
  for (const id of ["sr-legs", "sr-pts", "sr-trail", "sr-outline"]) map.addSource(id, { type: "geojson", data: empty });
  // the water searched: a picture of the track drawn S wide (one canvas stroke, so where legs overlap or
  // turn back it isn't darker), laid over the chart see-through
  map.addSource("sr-swept", { type: "image", url: CLEAR, coordinates: CLEAR_AT });
  map.addLayer({ id: "sr-swept", type: "raster", source: "sr-swept", layout: { visibility: "none" },
    paint: { "raster-opacity": 0.3, "raster-fade-duration": 0, "raster-resampling": "linear" } });
  map.addLayer({ id: "sr-outline", type: "line", source: "sr-outline",
    paint: { "line-color": "#d81b60", "line-width": ["case", ["get", "gear"], 3, 1],
      "line-opacity": ["case", ["get", "end"], 0.2, ["get", "gear"], 0.8, 0.45] } });
  map.addLayer({ id: "sr-trail", type: "line", source: "sr-trail", paint: { "line-color": "#d81b60", "line-width": 1.5, "line-dasharray": [1, 2] } });
  map.addLayer({ id: "sr-legs", type: "line", source: "sr-legs", paint: { "line-color": "#d81b60", "line-width": 1.6, "line-dasharray": [3, 2], "line-opacity": 0.9 } });
  map.addLayer({ id: "sr-pts", type: "circle", source: "sr-pts", filter: ["!=", ["get", "k"], "num"],
    paint: { "circle-radius": ["match", ["get", "k"], "datum", 7, "csp", 5, "hit", 11, 3], "circle-color": ["match", ["get", "k"], "datum", "#d81b60", "csp", "#ffffff", "#d81b60"],
      "circle-stroke-color": ["match", ["get", "k"], "hit", "#e00000", "#d81b60"], "circle-stroke-width": ["match", ["get", "k"], "datum", 2.5, "hit", 3, 1.5],
      "circle-opacity": ["match", ["get", "k"], "was", 0.4, "hit", 0, 1], "circle-stroke-opacity": ["match", ["get", "k"], "was", 0.5, 1] } });
  // leg numbers give way to anything else; the datum's and CSP's names always show
  map.addLayer({ id: "sr-num", type: "symbol", source: "sr-pts", filter: ["==", ["get", "k"], "num"],
    layout: { "icon-image": ["concat", "srn:", ["get", "t"]], "icon-optional": true } });
  map.addLayer({ id: "sr-lbl", type: "symbol", source: "sr-pts", filter: ["all", ["has", "t"], ["!=", ["get", "k"], "num"]],
    layout: { "icon-image": ["concat", "srl:", ["get", "t"]], "icon-anchor": "top", "icon-offset": ["literal", [0, 9]], "icon-allow-overlap": true, "icon-ignore-placement": true } });

  // ---------- the pattern from the settings ------------------------------------------
  const spacing = () => spacingNm(st);
  /** The drift in use: { set, kn, from } or null (none known: fixed over the ground). */
  let forecast = null; // { set, kn, from } from the GRIB current or a tidal stream at the datum, looked up now and then
  // The boat's own set and drift (COG and SOG against heading and speed through the water) shows the
  // water's movement only while the boat lies stopped, drifting with it: under way it is mostly the
  // log's calibration error (and leeway under sail), along the heading. So it is taken only while the
  // boat is stopped in the water (under 1 kn), and kept for when it goes on (up to 3 hours).
  function sampleLive() {
    const stw = getStw?.();
    const v = setDrift.value(Date.now());
    if (v && Number.isFinite(stw) && stw <= 1) {
      const was = st.liveDrift;
      st.liveDrift = { set: Math.round(v.set), kn: Math.round(v.drift * 100) / 100, t: now() };
      if (!was || Math.abs(was.kn - st.liveDrift.kn) > 0.05 || Math.abs(((was.set - st.liveDrift.set + 540) % 360) - 180) > 3) changed();
    }
  }
  const live = () => (st.liveDrift && now() - st.liveDrift.t < 3 * 3600
    ? { set: st.liveDrift.set, kn: st.liveDrift.kn, from: `the boat's set and drift while lying stopped (${clock(st.liveDrift.t)})` } : null);
  function drift() {
    const marker = st.markerDrift ? { ...st.markerDrift, from: "the marker" } : null;
    switch (st.drift) {
      case "none": return null;
      case "manual": return st.rate > 0 ? { set: Number(st.set) || 0, kn: Number(st.rate), from: "the set and drift entered" } : null;
      case "live": return live();
      case "forecast": return forecast;
      case "marker": return marker;
      default: return marker ?? live() ?? forecast;
    }
  }
  const legsCourse = () => {
    const d = drift();
    return st.courseAuto && d && d.kn > 0.05 && !["TSR", "TSN", "GL", "CS"].includes(st.type) ? d.set : Number(st.course) || 0;
  };
  const params = () => ({ type: st.type, s: spacing(), radius: st.radius, course: legsCourse(), turn: Number(st.turn) === -1 ? -1 : 1,
    length: st.length, width: st.width, secondPass: st.secondPass });
  const datumT = () => (Number.isFinite(st.datumT) ? st.datumT : now());
  const refNow = () => ({ pos: st.datum, t0: datumT(), drift: drift() });

  /** The planned pattern: { pts, legs, ground, startT, nm, hours } or null without a datum. */
  /** PS, CS and the gear line can be laid from their start (the CSP) instead of their middle. */
  const fromStart = (type = st.type) => st.anchor === "start" && ["PS", "CS", "GL"].includes(type);
  /** The pattern's points in the water, moved so the position set is its middle or its start. */
  function waterPoints(p = params()) {
    const pts = patternPoints(p);
    if (!fromStart(p.type)) return pts;
    const [x0, y0] = pts[0];
    return pts.map(([x, y]) => [x - x0, y - y0]);
  }
  /** The outline, moved with the points (waterPoints). */
  function outlineOf(p) {
    const o = patternOutline(p);
    if (!o || !fromStart(p.type)) return o;
    const [x0, y0] = patternPoints(p)[0];
    return o.map(([x, y]) => [x - x0, y - y0]);
  }
  function plan() {
    if (!st.datum) return null;
    const pts = waterPoints();
    const ref = refNow();
    const b = getBoat();
    const startT = b ? arrivalAtCsp(pts, ref, b, now(), Math.max(st.speed, 1)) : now();
    const ground = groundPoints(pts, ref, startT, st.speed);
    const nm = patternLength(pts);
    return { pts, legs: patternLegs(pts), ground, startT, nm, hours: nm / Math.max(st.speed, 0.5) };
  }

  // ---------- the pattern against the charts (land, water shallower than the safety contour, dangers) ----
  let hazard = null; // { kind, leg, lon, lat }: the first thing in the pattern's way
  let checkTimer = null, checkSeq = 0;
  const checkSoon = () => { clearTimeout(checkTimer); checkTimer = setTimeout(checkPattern, 400); };
  async function checkPattern() {
    const P = st.run ? null : plan();
    const seq = ++checkSeq;
    if (!P) { if (hazard) { hazard = null; summary(); draw(); } return; }
    const { path, leg } = pathAlong(P.ground, 0);
    const r = await invoke("chart_look_ahead", { path, contour: Number(getSafetyContour?.()) || 0, areas: false }).catch(() => null);
    if (seq !== checkSeq) return;
    const h = r?.hazard;
    let i = 0;
    if (h) {
      let best = Infinity;
      path.forEach((p, j) => { const d = (p[0] - h.lon) ** 2 + (p[1] - h.lat) ** 2; if (d < best) { best = d; i = j; } });
    }
    hazard = h ? { kind: h.kind, leg: Math.max(1, leg[i]), lon: h.lon, lat: h.lat, atStart: h.dist_m < 60 } : null;
    summary(); draw();
  }
  function hazardText(short = false) {
    if (!hazard) return "";
    const what = { land: "charted land", coastline: "land (coastline data, no chart here)", danger: "a charted danger",
      shallow: `water shallower than the ${Number(getSafetyContour?.()) || 0} m safety contour` }[hazard.kind] ?? "a hazard";
    if (short) return hazard.kind === "shallow" ? "Shallow" : hazard.kind === "danger" ? "Danger" : "Land";
    return hazard.atStart ? `The start is on or next to ${what}` : `Leg ${hazard.leg} runs into ${what}`;
  }

  // ---------- drawing ----------------------------------------------------------------
  const code = (t) => (t === "GL" ? "GL" : t);
  const fmtDur = (s) => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
    return h ? `${h} h ${String(m).padStart(2, "0")} min` : m >= 10 ? `${m} min` : `${m} min ${String(s % 60).padStart(2, "0")} s`; };
  /** A position for the boxes, in the form parseCoord reads back: 41 05.200 S */
  const ddmIn = (v, p, n) => { const a = Math.abs(v), d = Math.floor(a); return `${d} ${((a - d) * 60).toFixed(3).padStart(6, "0")} ${v >= 0 ? p : n}`; };
  const clock = (t) => new Date(t * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

  function draw() {
    const P = st.run ? null : plan();
    const f = [], legs = [], trail = [];
    const t = now();
    const hist = st.run?.hist ?? (st.datum ? [refNow()] : null);
    const outline = [];
    if (hist && st.datum) {
      const here = datumHist(hist, t);
      const name = fromStart() ? "Start" : { GL: "Gear line", TSR: "Track start", TSN: "Track start", PS: "Area centre", CS: "Area centre" }[st.type] ?? "Datum";
      f.push({ type: "Feature", properties: { k: "datum", t: name }, geometry: { type: "Point", coordinates: here } });
      // the area, the gear line or the track, where its water is: searching, now; planning, when
      // the search starts, and (faint) where the drift has taken it by the end, so the legs, moved
      // on further the later they come, are seen to follow the water
      const o = outlineOf(st.run ? { ...params(), course: st.run.course } : params());
      const at = (tt, end = false) => ({ type: "Feature", properties: { gear: st.type === "GL", end },
        geometry: { type: "LineString", coordinates: o.map((v) => offset(datumHist(hist, tt), v)) } });
      if (o && P) {
        outline.push(at(P.startT));
        const tEnd = P.ground[P.ground.length - 1].t;
        if (polar(between(datumHist(hist, P.startT), datumHist(hist, tEnd))).nm > 0.02) outline.push(at(tEnd, true));
      } else if (o) outline.push(at(t));
      if (polar(between(st.datum, here)).nm > 0.005) {
        f.push({ type: "Feature", properties: { k: "was", t: `${st.datumFrom === "mob" ? "MOB" : "Datum"} ${clock(datumT())}` }, geometry: { type: "Point", coordinates: st.datum } });
        trail.push({ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: [st.datum, here] } });
      }
    }
    if (P) {
      legs.push({ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: P.ground.map((g) => [g.lon, g.lat]) } });
      if (hazard) f.push({ type: "Feature", properties: { k: "hit", t: hazardText(true) }, geometry: { type: "Point", coordinates: [hazard.lon, hazard.lat] } });
      if (!PATTERNS[st.type].datumStart && !fromStart()) f.push({ type: "Feature", properties: { k: "csp", t: "CSP" }, geometry: { type: "Point", coordinates: [P.ground[0].lon, P.ground[0].lat] } });
      // leg numbers at the middle of each leg, while they are not too crowded
      P.ground.slice(1).forEach((g, i) => {
        const a = P.ground[i];
        if (P.legs.length <= 40) f.push({ type: "Feature", properties: { k: "num", t: String(i + 1) }, geometry: { type: "Point", coordinates: [(a.lon + g.lon) / 2, (a.lat + g.lat) / 2] } });
      });
    }
    map.getSource("sr-pts").setData({ type: "FeatureCollection", features: f });
    map.getSource("sr-legs").setData({ type: "FeatureCollection", features: legs });
    map.getSource("sr-trail").setData({ type: "FeatureCollection", features: trail });
    map.getSource("sr-outline").setData({ type: "FeatureCollection", features: outline });
    drawSwept();
  }
  let sweptKey = "";
  function drawSwept() {
    const r = st.run;
    const on = st.swept && r && r.track.length > 1;
    map.setLayoutProperty("sr-swept", "visibility", on ? "visible" : "none");
    if (!on) { sweptKey = ""; return; }
    const t = now();
    const here = datumHist(r.hist, t);
    // each point moved on with its water: where the swept water is now
    const line = r.track.map(([lon, lat, tt]) => offset([lon, lat], between(datumHist(r.hist, tt), here)));
    const key = `${line.length}:${here[0].toFixed(6)}:${here[1].toFixed(6)}`;
    if (key === sweptKey) return;
    sweptKey = key;
    // the box round it, a spacing wider each way
    const lat0 = line[0][1];
    const padLat = r.s / 60, padLon = r.s / 60 / Math.cos((lat0 * Math.PI) / 180);
    let w = Infinity, e = -Infinity, so = Infinity, n = -Infinity;
    for (const [x, y] of line) { w = Math.min(w, x); e = Math.max(e, x); so = Math.min(so, y); n = Math.max(n, y); }
    w -= padLon; e += padLon; so -= padLat; n += padLat;
    const yN = mercY(n), yS = mercY(so);
    const spanX = ((e - w) * Math.PI) / 180, spanY = yN - yS; // both in Mercator units
    // about 10 px across a spacing, at most 2048 px the longer way
    const pxPerUnit = Math.min(2048 / Math.max(spanX, spanY), (10 * 60 * 180) / Math.PI / (r.s / Math.cos((lat0 * Math.PI) / 180)));
    const W = Math.max(2, Math.round(spanX * pxPerUnit)), H = Math.max(2, Math.round(spanY * pxPerUnit));
    const c = document.createElement("canvas");
    c.width = W; c.height = H;
    const g = c.getContext("2d");
    const X = (lon) => ((lon - w) / (e - w)) * W, Y = (lat) => ((yN - mercY(lat)) / spanY) * H;
    g.lineCap = "round"; g.lineJoin = "round"; g.strokeStyle = "#3fa9f5";
    g.lineWidth = (r.s / 60 / Math.cos((lat0 * Math.PI) / 180)) / (e - w) * W; // S as degrees of longitude, in pixels
    g.beginPath();
    line.forEach(([x, y], i) => (i ? g.lineTo(X(x), Y(y)) : g.moveTo(X(x), Y(y))));
    g.stroke();
    map.getSource("sr-swept").updateImage({ url: c.toDataURL(), coordinates: [[w, n], [e, n], [e, so], [w, so]] });
  }

  // ---------- the drawer -------------------------------------------------------------
  const num = (id, key, min = -Infinity) => {
    const el = $(id);
    el.value = st[key];
    el.addEventListener("change", () => { const v = Number(el.value); if (Number.isFinite(v) && v >= min) { st[key] = v; changed(); } else el.value = st[key]; });
  };
  const sel = (id, key, cast = (v) => v) => { const el = $(id); el.value = String(st[key]); el.addEventListener("change", () => { st[key] = cast(el.value); changed(); }); };
  const chk = (id, key) => { const el = $(id); el.checked = !!st[key]; el.addEventListener("change", () => { st[key] = el.checked; changed(); }); };
  sel("sr-type", "type");
  sel("sr-turn", "turn", Number);
  sel("sr-anchor", "anchor");
  sel("sr-preset", "preset");
  sel("sr-drift", "drift");
  chk("sr-course-auto", "courseAuto"); chk("sr-second", "secondPass"); chk("sr-poor", "poor"); chk("sr-swept", "swept");
  num("sr-course", "course", 0); num("sr-radius", "radius", 0.01); num("sr-length", "length", 0.01); num("sr-width", "width", 0.01);
  num("sr-speed", "speed", 0.5); num("sr-own", "own", 0.001); num("sr-swath", "swathM", 1); num("sr-overlap", "overlapPct", 0);
  num("sr-set", "set", 0); num("sr-rate", "rate", 0);
  // a position typed in (one given to you): the datum there, at the time in the box (now if none yet)
  const typedPos = () => {
    const lat = parseCoord($("sr-lat").value, "NS"), lon = parseCoord($("sr-lon").value, "EW");
    if (lat == null || lon == null || Math.abs(lat) > 85 || Math.abs(lon) > 180) {
      $("sr-pos-note").textContent = $("sr-lat").value && $("sr-lon").value ? "Not a position: try 41 05.20 S and 173 20.10 E." : "";
      return;
    }
    $("sr-pos-note").textContent = "";
    setDatum([lon, lat], Number.isFinite(st.datumT) && st.datum ? st.datumT : now(), "typed");
  };
  for (const id of ["sr-lat", "sr-lon"]) $(id).addEventListener("change", typedPos);
  $("sr-datum-time").addEventListener("change", (e) => {
    const t = new Date(e.target.value).getTime() / 1000;
    if (Number.isFinite(t)) { st.datumT = t; changed(); }
  });

  function setDatum(p, t, from) {
    st.datum = p; st.datumT = t; st.datumFrom = from;
    st.markerDrift = null; st.marker = null;
    lookUpForecast();
    changed();
    fit();
  }
  /** Show the whole pattern (and the boat), clear of the drawer and the data panel. */
  function fit() {
    const P = plan();
    if (!P) return;
    // the pattern, and where the object was reported (it has drifted on since)
    const pts = [...P.ground.map((g) => [g.lon, g.lat]), st.datum];
    const b = getBoat();
    if (b && polar(between(b, st.datum)).nm < 20) pts.push(b);
    let w = 180, e = -180, so = 90, n = -90;
    for (const [x, y] of pts) { w = Math.min(w, x); e = Math.max(e, x); so = Math.min(so, y); n = Math.max(n, y); }
    map.fitBounds([[w, so], [e, n]], { padding: 70, maxZoom: 16, duration: 600 });
  }
  $("sr-at-boat").onclick = () => { const b = getBoat(); if (b) setDatum([...b], now(), "boat"); else toast("No boat position yet.", 4000); };
  let picking = false;
  $("sr-at-chart").onclick = () => {
    if (picking) return;
    picking = true;
    map.getCanvas().style.cursor = "crosshair";
    $("sr-at-chart").classList.add("armed");
    map.once("click", (e) => {
      picking = false;
      map.getCanvas().style.cursor = "";
      $("sr-at-chart").classList.remove("armed");
      setDatum([e.lngLat.lng, e.lngLat.lat], now(), "chart");
    });
  };
  $("sr-at-mob").onclick = () => { if (mob) setDatum([mob.lon, mob.lat], mob.t / 1000, "mob"); };
  $("sr-mk-drop").onclick = () => {
    const b = getBoat();
    if (!b) { toast("No boat position yet.", 4000); return; }
    st.marker = { pos: [...b], t: now() }; st.markerDrift = null;
    if (!st.datum) { st.datum = [...b]; st.datumT = st.marker.t; st.datumFrom = "boat"; }
    changed();
  };
  $("sr-mk-found").onclick = () => {
    const b = getBoat();
    if (!b || !st.marker) return;
    const d = markerDrift(st.marker, { pos: [...b], t: now() });
    if (!d) { toast("Too soon to tell: wait a few minutes after dropping the marker.", 5000); return; }
    st.markerDrift = d;
    if (st.drift !== "auto") st.drift = "marker";
    changed();
  };

  /** The forecast current at the datum: a tidal stream diamond within 3 NM first (local), else a loaded GRIB's current. */
  async function lookUpForecast() {
    if (!st.datum) { forecast = null; return; }
    const [lon, lat] = st.datum;
    let got = null;
    try {
      const r = await invoke("tidal_streams", { bbox: [lon - 0.08, lat - 0.06, lon + 0.08, lat + 0.06], t: Math.floor(now()) });
      let best = null;
      for (const p of r?.panels ?? []) {
        if (p.dir == null || p.rate == null) continue;
        const d = polar(between(st.datum, [p.lon, p.lat])).nm;
        if (d <= 3 && (!best || d < best.d)) best = { d, p };
      }
      if (best) got = { set: best.p.dir, kn: best.p.rate, from: `the tidal stream at ${best.p.name || "the nearest diamond"}` };
    } catch { /* no charts */ }
    if (!got && weather?.queryPoint) {
      try {
        const q = await weather.queryPoint(st.datum, now());
        const c = q.shown?.cur ?? q.rows?.find((r) => r.cur)?.cur;
        if (c && Number.isFinite(c.kn)) got = { set: c.set, kn: c.kn, from: "the forecast current (GRIB)" };
      } catch { /* no GRIB */ }
    }
    const was = JSON.stringify(forecast);
    forecast = got;
    if (JSON.stringify(got) !== was) changed(false);
  }

  function showFields() {
    const type = st.type;
    for (const el of document.querySelectorAll("#drawer .sr-p")) el.hidden = !el.classList.contains(`sr-${type.toLowerCase()}`);
    $("sr-why").textContent = WHY[type];
    const auto = !["TSR", "TSN", "GL", "CS"].includes(type);
    $("sr-course-auto-row").hidden = !auto;
    $("sr-course").value = Math.round(legsCourse());
    $("sr-course-lbl").textContent = { SS: "First leg (°T)", VS: "First leg (°T)", PS: "Legs run (°T)", CS: "Creeps along (°T)", GL: "Line lies (°T)", TSR: "Track (°T)", TSN: "Track (°T)" }[type];
    $("sr-length-lbl").textContent = type === "GL" ? "Line length (NM)" : type.startsWith("TS") ? "Track length (NM)" : "Area length (NM)";
    $("sr-width-lbl").textContent = type === "GL" ? "Searched across the line (NM)" : "Area width (NM)";
    $("sr-datum-lbl").textContent = fromStart() ? "Start of the search (CSP)" : type === "GL" ? "Middle of the line" : type.startsWith("TS") ? "Start of the track" : PATTERNS[type].datumStart ? "Datum" : "Middle of the area";
    $("sr-anchor-row").hidden = !["PS", "CS", "GL"].includes(type);
    for (const el of document.querySelectorAll("#drawer .sr-sight")) el.hidden = !["piw", "small", "large"].includes(st.preset);
    for (const el of document.querySelectorAll("#drawer .sr-own")) el.hidden = st.preset !== "own";
    for (const el of document.querySelectorAll("#drawer .sr-sonar")) el.hidden = st.preset !== "sonar";
    for (const el of document.querySelectorAll("#drawer .sr-man")) el.hidden = st.drift !== "manual";
    for (const el of document.querySelectorAll("#drawer .sr-mk")) el.hidden = !["marker", "auto"].includes(st.drift);
    $("sr-mk-found").disabled = !st.marker;
    $("sr-at-mob").hidden = !mob;
    const s = spacing();
    $("sr-spacing").textContent = `Track spacing ${s < 0.1 ? s.toFixed(3) : s.toFixed(2)} NM (${Math.round(s * 1852)} m)${st.poor && ["piw", "small", "large"].includes(st.preset) ? ", halved for the conditions" : ""}.`;
    const d = drift();
    $("sr-drift-note").textContent = st.drift === "none" ? "Fixed over the seabed: gear that has sunk, or a search of the ground itself."
      : d ? `Drifting ${String(Math.round(d.set) % 360).padStart(3, "0")}°T at ${d.kn.toFixed(1)} kn, from ${d.from}. The pattern moves with it.`
        : st.drift === "marker" ? (st.marker ? `Marker dropped at ${clock(st.marker.t)}: press At the marker now when alongside it again.` : "Drop a marker at the datum and press Marker dropped.")
          : st.drift === "live" ? "The boat's set and drift is taken only while the boat lies stopped in the water (under 1 kn through the water): under way it shows mostly the log's error. Stop for a minute or two to take it."
            : "No drift known yet: the pattern stays fixed over the ground until there is one.";
    // the position, in the boxes (not while one is being typed)
    for (const [id, v, p, n] of [["sr-lat", st.datum?.[1], "N", "S"], ["sr-lon", st.datum?.[0], "E", "W"]]) {
      if (document.activeElement !== $(id)) $(id).value = st.datum ? ddmIn(v, p, n) : "";
    }
    $("sr-datum-from").textContent = !st.datum ? "not set: the boat, the chart, the MOB, or type it"
      : { mob: "(the MOB)", boat: "(the boat)", chart: "(on the chart)", typed: "(typed)" }[st.datumFrom] ?? "";
    const dt = new Date(datumT() * 1000);
    $("sr-datum-time").value = st.datum ? new Date(dt.getTime() - dt.getTimezoneOffset() * 60000).toISOString().slice(0, 16) : "";
    // nothing about the pattern changes while it is searched (the drift can, and the shading): Stop first
    const lock = !!st.run;
    for (const el of document.querySelectorAll('#drawer [data-pane="search"] :is(input, select)')) {
      if (!["sr-swept", "sr-set", "sr-rate", "sr-drift"].includes(el.id)) el.disabled = lock;
    }
    if (!lock) {
      $("sr-course").disabled = auto && st.courseAuto && !!drift() && drift().kn > 0.05;
      $("sr-datum-time").disabled = !st.datum;
    }
    for (const id of ["sr-at-boat", "sr-at-chart", "sr-at-mob"]) $(id).disabled = lock;
  }

  function summary() {
    const P = st.run ? null : plan();
    const go = $("sr-go");
    const on = running();
    go.textContent = on ? "Stop search" : "Start search";
    go.classList.toggle("on", on);
    go.disabled = !st.datum || (!!st.run && !on);
    $("sr-save").disabled = !st.datum;
    $("sr-held").hidden = !(st.run && !on);
    if (P) {
      const d = drift();
      const carried = d && d.kn > 0.02 ? d.kn * P.hours : 0;
      $("sr-summary").innerHTML = `<b>${PATTERNS[st.type].name}</b>: ${P.legs.length} legs, ${P.nm.toFixed(1)} NM, ${fmtDur(P.hours * 3600)} at ${st.speed} kn` +
        (carried >= 0.05 ? `<br>Drifting ${String(Math.round(d.set) % 360).padStart(3, "0")}°T ${d.kn.toFixed(1)} kn: the water, and the pattern with it, moves ${carried.toFixed(1)} NM by the end (Drift card)` : "") +
        (hazard ? `<br><span class="sr-warn">⚠ ${hazardText()} (ringed in red). Move the position, turn the pattern or make it smaller.</span>` : "");
    } else if (!st.datum) $("sr-summary").textContent = "Set the datum: the boat, the chart, or the MOB.";
    else $("sr-summary").innerHTML = `<b>${st.run.name}</b>: ${PATTERNS[st.type].name}, ${st.run.pts.length - 1} legs`;
  }

  function changed(persist = true) {
    if (persist) save();
    showFields();
    summary();
    draw();
    status();
    if (persist && !st.run) fitIfOut();
    if (!st.run) checkSoon();
  }
  /** After a change: bring the pattern into view if part of it is off the chart. */
  function fitIfOut() {
    const P = plan();
    if (!P) return;
    const bb = map.getBounds();
    if (P.ground.some((g) => !bb.contains([g.lon, g.lat]))) fit();
  }

  // ---------- searching --------------------------------------------------------------
  const arrival = (s) => Math.min(0.05, Math.max(0.01, s / 4));
  function start() {
    const P = plan();
    if (!P) return;
    const t = now();
    const name = `${code(st.type)} ${clock(t)}`;
    st.run = { name, pts: P.pts, legs: P.legs, s: spacing(), course: legsCourse(), startT: P.startT, began: t, nav: 0,
      hist: [refNow()], track: [], lastDrift: drift() };
    const b = getBoat();
    route.navigateExternal({ tag: TAG, name, start: b ? [...b] : null, marks: P.ground.map((g) => ({ name: "", lon: g.lon, lat: g.lat })),
      nav: 0, arrivalNm: arrival(st.run.s) });
    save(); changed();
  }
  function stop(end = true) {
    route.stopExternal(TAG);
    if (end) { st.run = null; }
    save(); changed();
  }
  /** The rest of the pattern from mark `k`, timed from now and moved on with the drift: ground points. */
  function regrid(k) {
    const r = st.run;
    const b = getBoat();
    const v = Math.max(st.speed, 0.5);
    const out = [];
    let t = now();
    for (let i = k; i < r.pts.length; i++) {
      if (i === k) {
        // reaching the next mark: where it will be by then (two steps are plenty)
        for (let n = 0; n < 2; n++) {
          const g = offset(datumHist(r.hist, t), r.pts[i]);
          t = now() + (b ? polar(between(b, g)).nm / v : 0) * 3600;
        }
      } else t += (Math.hypot(r.pts[i][0] - r.pts[i - 1][0], r.pts[i][1] - r.pts[i - 1][1]) / v) * 3600;
      const [lon, lat] = offset(datumHist(r.hist, t), r.pts[i]);
      out.push({ lon, lat });
    }
    return out;
  }
  /** Each 15 s while searching: follow the drift (a new value starts a new piece of the history), move the
   *  marks still to come, record the track for the shading, and the status. */
  function tick() {
    const r = st.run;
    if (!r) { status(); return; }
    const on = running();
    const t = now();
    if (on) {
      const d = drift();
      const was = r.lastDrift;
      const moved = (!d) !== (!was) || (d && was && (Math.abs(((d.set - was.set + 540) % 360) - 180) > 5 || Math.abs(d.kn - was.kn) > 0.1));
      if (moved) { r.hist.push({ pos: datumHist(r.hist, t), t0: t, drift: d }); r.lastDrift = d; }
      const ni = route.navIndex();
      if (ni) r.nav = ni.index;
      if (r.hist.some((h) => h.drift?.kn > 0)) {
        const rest = regrid(r.nav);
        // the marks already passed stay where they were
        const cur = route.navMarks();
        if (cur?.length === r.pts.length) route.updateExternal(TAG, cur.map((m, i) => (i < r.nav ? m : rest[i - r.nav])));
      }
    }
    save();
    draw();
    status();
  }
  function record() {
    const r = st.run;
    const b = getBoat();
    if (!r || !b || !running()) return;
    const last = r.track[r.track.length - 1];
    if (last && polar(between(last, b)).nm < 0.003) return;
    r.track.push([b[0], b[1], now()]);
    if (r.track.length > 6000) r.track.splice(0, r.track.length - 6000);
    drawSwept();
  }

  function status() {
    const r = st.run;
    const on = running();
    let rows = null;
    if (r && on) {
      const ni = route.navIndex();
      const k = ni?.index ?? 0;
      const N = r.pts.length - 1;
      const next = route.navMarks()?.[k];
      const b = getBoat();
      const nm = next && b ? polar(between(b, [next.lon, next.lat])).nm : null;
      const sog = getSog?.();
      const sp = Number.isFinite(sog) && sog > 0.3 ? sog : st.speed;
      const done = k >= N && nm != null && nm <= arrival(r.s) * 1.5;
      const legName = k === 0 ? (PATTERNS[st.type].datumStart ? "To the datum" : "To the start (CSP)") : `Leg ${k} of ${N}`;
      const nextLeg = r.legs[k];
      rows = [
        ["Pattern", `${r.name}${done ? ": done" : ""}`],
        ["Now", done ? "Pattern complete" : legName],
        ["Next turn", done || nm == null ? "—" : `${fmtDur((nm / sp) * 3600)} · ${nm < 1 ? nm.toFixed(2) : nm.toFixed(1)} NM`],
        ["Then", done || !nextLeg ? "—" : `${String(Math.round(nextLeg.brg) % 360).padStart(3, "0")}°T for ${nextLeg.nm < 1 ? nextLeg.nm.toFixed(2) : nextLeg.nm.toFixed(1)} NM`],
        ["Searching", fmtDur(now() - r.began)],
      ];
      $("sr-status").innerHTML = rows.map(([l, v]) => `${l}: <b>${v}</b>`).join(" · ");
    } else $("sr-status").textContent = "";
    window.dispatchEvent(new CustomEvent("racenav-search-status", { detail: rows }));
  }

  $("sr-go").onclick = async () => {
    if (running()) { stop(); return; }
    if (st.run) return;
    if (hazard) {
      const v = await ask({ title: "Start the search anyway?", note: `${hazardText()}. The pattern's route would take the boat there.`, ok: "Start anyway" });
      if (!v) return;
    }
    start();
  };
  $("sr-resume").onclick = () => {
    const r = st.run;
    if (!r) return;
    const rest = regrid(r.nav);
    const pre = r.pts.slice(0, r.nav).map((w) => { const [lon, lat] = offset(datumHist(r.hist, now()), w); return { lon, lat }; });
    const b = getBoat();
    route.navigateExternal({ tag: TAG, name: r.name, start: b ? [...b] : null,
      marks: [...pre, ...rest].map((g) => ({ name: "", lon: g.lon, lat: g.lat })), nav: r.nav, arrivalNm: arrival(r.s) });
    changed();
  };
  $("sr-end").onclick = () => { st.run = null; save(); changed(); };
  /** Take the pattern off the chart (stopping the search if it runs; asked first then). */
  async function clearPattern() {
    if (st.run && running()) {
      const v = await ask({ title: `Clear ${st.run.name}?`, note: "The search is running: clearing the pattern stops it, and its legs are no longer navigated.", ok: "Stop and clear" });
      if (!v) return;
    }
    if (st.run) route.stopExternal(TAG);
    st.run = null; st.datum = null; st.datumT = null; st.marker = null; st.markerDrift = null;
    save(); changed();
  }
  $("sr-clear").onclick = clearPattern;
  $("sr-swept-clear").onclick = () => { if (st.run) { st.run.track = []; save(); drawSwept(); } };
  $("sr-save").onclick = async () => {
    const r = st.run;
    const cur = r && running() ? route.navMarks() : null;
    const g = cur ?? plan()?.ground;
    if (!g?.length) return;
    const name = r?.name ?? `${code(st.type)} ${clock(now())}`;
    try {
      const ids = [];
      for (let i = 0; i < g.length; i++) {
        const m = await invoke("mark_save", { mark: { name: `${name} – ${i + 1}`, lat: g[i].lat, lon: g[i].lon, kind: "mark", group: `Search ${name}`, notes: "" } });
        ids.push(m.id);
      }
      await invoke("route_save", { route: { id: "", name: `Search ${name}`, notes: `${PATTERNS[st.type].name}, track spacing ${spacing().toFixed(2)} NM, ${st.speed} kn. As over the ground when saved: it doesn't move with the drift.`,
        start: null, start_mark: null, marks: ids.map((id) => ({ mark: id, rounding: "" })) } });
      await library.refresh();
      toast(`Saved “Search ${name}” in the Library (Routes): export it from there as GPX.`, 7000);
    } catch (e) { toast(`Could not save the pattern: ${e}`, 6000); }
  };

  // the MOB: offered as the datum, and Search from MOB (the data panel's MOB section)
  window.addEventListener("racenav-mob", (e) => { mob = e.detail ?? null; showFields(); });
  function fromMob() {
    if (!mob) return;
    ui.open("search");
    if (st.run) { toast("A search is running: stop it first to start one from the MOB.", 6000); return; }
    st.type = "SS"; st.preset = "piw"; st.drift = "auto"; st.courseAuto = true;
    st.radius = defaultRadius(spacingNm({ ...st, preset: "piw" }), "SS");
    for (const [id, k] of [["sr-type", "type"], ["sr-preset", "preset"], ["sr-drift", "drift"], ["sr-radius", "radius"]]) $(id).value = st[k];
    $("sr-course-auto").checked = true;
    setDatum([mob.lon, mob.lat], mob.t / 1000, "mob");
  }
  window.addEventListener("racenav-search-from-mob", fromMob);

  // a new spacing preset or pattern: a radius to match, unless one has been set
  const fitRadius = () => { if (["SS", "VS"].includes(st.type)) { st.radius = defaultRadius(spacing(), st.type); $("sr-radius").value = st.radius; changed(); } };
  for (const id of ["sr-preset", "sr-type", "sr-poor", "sr-own", "sr-swath", "sr-overlap"]) $(id).addEventListener("change", fitRadius);

  if (PRIMARY) {
    setInterval(tick, 15000);
    setInterval(record, 3000);
    setInterval(lookUpForecast, 10 * 60000);
    setInterval(sampleLive, 5000);
  }
  setInterval(() => { if (st.run) status(); else if (st.datum && !picking) { summary(); draw(); } }, 5000);
  route.onChange(() => { summary(); status(); });
  lookUpForecast();
  changed(false);

  return {
    /** Right-click › Search pattern here: the datum there, the drawer open. */
    here(p) {
      ui.open("search");
      if (st.run) { toast("A search is running: stop it first to start another.", 5000); return; }
      setDatum(p, now(), "chart");
    },
    fromMob,
    running,
    /** The pattern under a map point (its legs, points, area or trail; the legs being navigated):
     *  { name, running } or null. For the right-click menu. */
    hitAt(point) {
      if (!st.datum) return null;
      const layers = ["sr-legs", "sr-pts", "sr-lbl", "sr-outline", "sr-trail"];
      if (running()) layers.push("rt-act-legs", "rt-act-marks");
      const box = [[point.x - 8, point.y - 8], [point.x + 8, point.y + 8]];
      if (!map.queryRenderedFeatures(box, { layers: layers.filter((l) => map.getLayer(l)) }).length) return null;
      return { name: st.run?.name ?? PATTERNS[st.type].name, running: running() };
    },
    clear: clearPattern,
    stop: () => { if (running()) stop(); },
    open: () => ui.open("search"),
    /** For testing: one tick and one track sample now. */
    _step() { record(); tick(); },
  };
}
