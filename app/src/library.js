// Library drawer: the library in use (its name and the Library menu: new, open, merge,
// import, export, backups), and its marks, routes and routings, each in the same list
// (liblist.js: search, filters, sort, selection and actions). Tracks and barriers are in
// tracks.js and barriers.js, in the same list. The data is in the library's database,
// kept by the Rust side.
import { placing } from "./modes.js";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import * as activity from "./activity.js";
import { ask, askPassphrase } from "./ask.js";
import { fmt } from "./weather.js";
import { distNm, bearing } from "./instruments.js";
import { POI_KINDS, poiImage } from "./poi.js";
import { iconSelect, imageUrl } from "./iconselect.js";
import { featureImage } from "./chartfeatures.js";
import { libList, monthTest, dateTest } from "./liblist.js";
import { markInTrip, onTrips } from "./tripstore.js";
import { sharedTest, sharedActive, sharedState, viewMoved, mountShared } from "./libfilter.js";
import { exportDialog, chooseFromLibraryFile, importSoundings } from "./libshare.js";
import { askAfterImport } from "./depthref.js";
import { addKindOptions, symImage, SYMBOL_KINDS } from "./marksymbols.js";
import { addStyleOptions, styleOf, styleIcon } from "./quickmarks.js";
import { onSettled } from "./settle.js";
import { hoverCursor } from "./hover.js";
import { relay } from "./relay.js";
import { stamp } from "./timefmt.js";

const KEY = "racenav.library";

/** Library mark kinds drawn as IALA A buoys: kind -> chart symbol id (see chartfeatures.js). */
export const BUOY_ICONS = {
  port: "b|2|3||", starboard: "b|1|4||",
  north: "b|4|2,6|1|n", east: "b|4|2,6,2|1|e", south: "b|4|6,2|1|s", west: "b|4|6,2,6|1|w",
  isolated: "b|4|2,3,2|1|isd", safewater: "b|3|3,1|2|saw", special: "b|4|6||spp",
};

/** The chart layers that draw marks (circles, buoy, POI and plotter symbols, names) from the
 *  source "<p>-marks": the library's ("lib") and libraries shown alongside ("ovl"). */
export function addMarkLayers(map, p, before) {
  map.addSource(`${p}-marks`, { type: "geojson", data: { type: "FeatureCollection", features: [] } });
  // marks given a buoy kind are drawn with the chart symbol (chartfeatures.js); the circle stays as an
  // invisible click target so selecting and routing to them works the same
  const isBuoy = ["has", ["get", "kind"], ["literal", BUOY_ICONS]];
  const isPoi = ["has", ["get", "kind"], ["literal", Object.fromEntries(Object.keys(POI_KINDS).map((k) => [k, 1]))]];
  // shapes, seabed and fish symbols ("sym-…"), drawn in the mark's own colour
  const isSym = ["==", ["slice", ["get", "kind"], 0, 4], "sym-"];
  const isIcon = ["any", isBuoy, isPoi, isSym];
  map.addLayer({ id: `${p}-marks`, type: "circle", source: `${p}-marks`,
    // the plain marks (racing mark, waypoint, start and finish line ends, danger) as big as the symbols
    paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 5, ["case", isIcon, 11, 7], 8, ["case", isIcon, 11, 9.5]],
             // a mark's own colour (from TimeZero and other plotters), else by its type
             "circle-color": ["coalesce", ["get", "colour"], ["match", ["get", "kind"], "danger", "#c0392b", "waypoint", "#5b6b75", "#e67e22"]],
             "circle-opacity": ["case", isIcon, 0, 1], "circle-stroke-opacity": ["case", isIcon, 0, 1],
             "circle-stroke-color": "#fff", "circle-stroke-width": ["interpolate", ["linear"], ["zoom"], 5, 1.5, 8, 2.5] } }, before);
  map.addLayer({ id: `${p}-buoys`, type: "symbol", source: `${p}-marks`, filter: isBuoy,
    layout: { "icon-image": ["concat", "s57:", ["get", ["get", "kind"], ["literal", BUOY_ICONS]]], "icon-anchor": "bottom", "icon-offset": [0, 3],
              "icon-allow-overlap": true, "icon-ignore-placement": true } }, `${p}-marks`);
  map.addLayer({ id: `${p}-poi`, type: "symbol", source: `${p}-marks`, filter: isPoi,
    layout: { "icon-image": ["concat", "poi:", ["get", "kind"]], "icon-allow-overlap": true, "icon-ignore-placement": true } }, `${p}-marks`);
  map.addLayer({ id: `${p}-sym`, type: "symbol", source: `${p}-marks`, filter: isSym,
    layout: { "icon-image": ["concat", "sym:", ["get", "kind"], ":", ["coalesce", ["get", "colour"], ""]], "icon-size": 0.8, "icon-allow-overlap": true, "icon-ignore-placement": true } }, `${p}-marks`);
  map.addLayer({ id: `${p}-labels`, type: "symbol", source: `${p}-marks`, minzoom: 8, filter: ["!=", ["get", "name"], ""],
    // the name under the mark, clear of its symbol: the symbols and POI pictures are bigger than the dot
    layout: { "icon-image": ["concat", "lbl:", ["get", "name"]], "icon-anchor": "top",
      "icon-offset": ["case", isSym, ["literal", [0, 17]], isPoi, ["literal", [0, 16]], isBuoy, ["literal", [0, 5]], ["literal", [0, 11]]],
      "icon-allow-overlap": false } }, before);
  return { isIcon };
}

export function setupLibrary(map, { ui, toast = () => {}, getBoat = () => null }) {
  const $ = (id) => document.getElementById(id);
  let marks = [];
  // folders and groups (library groups.rs): { id, parent, kind, name, shown, locked, system, marks, … }
  let groups = [];
  let offGroups = new Set(), lockGroups = new Set(); // group ids hidden or locked, themselves or by a folder above
  let boxIds = null; // the marks in the box last drawn on the chart (Select on chart)
  let routes = [];
  let routings = [];
  let route = null; // the course editor (set by main once both exist)
  let routing = null;
  let editing = null; // mark being edited
  let prefs = { show: true, chartFiltered: false, hiddenGroups: [], lockedGroups: [] };
  try { Object.assign(prefs, JSON.parse(localStorage.getItem(KEY) || "{}")); } catch { /* ignore */ }
  delete prefs.filter; // the filters belong to the list now
  const savePrefs = () => { try { localStorage.setItem(KEY, JSON.stringify(prefs)); } catch { /* ignore */ } };
  const listeners = [];
  // one-line messages go on an activity card, seen with the drawer closed
  const status = (s) => { if (s) activity.note(s); };

  // ---------- chart layers ----------------------------------------------------------
  const empty = { type: "FeatureCollection", features: [] };
  addMarkLayers(map, "lib", "track");
  let hidden = new Set();
  let excluded = new Set(); // drawn by another module (the watched anchor: anchor.js)
  let onAnchorClick = null; // anchor.js: a click on an anchor mark opens its anchor card
  let markList = null; // made below (draw() can run before)
  function draw() {
    const vis = prefs.show ? "visible" : "none";
    map.setLayoutProperty("lib-marks", "visibility", vis);
    map.setLayoutProperty("lib-labels", "visibility", vis);
    map.setLayoutProperty("lib-buoys", "visibility", vis);
    map.setLayoutProperty("lib-poi", "visibility", vis);
    map.setLayoutProperty("lib-sym", "visibility", vis);
    // every mark, or only those the list shows ("Chart shows only the marks listed")
    let shown = prefs.chartFiltered && markList ? markList.filtered() : sharedActive() ? marks.filter((m) => sharedTest(m, SHARED_MARK_CHART)) : marks;
    // groups hidden in Marks > Groups (or in a hidden folder) stay off the chart
    if (offGroups.size) shown = shown.filter((m) => m.group_id == null || !offGroups.has(m.group_id));
    map.getSource("lib-marks").setData({ type: "FeatureCollection", features: shown.filter((m) => !hidden.has(m.id) && !excluded.has(m.id)).map((m) => ({
      type: "Feature", properties: m.colour ? { id: m.id, name: m.name, kind: m.kind, colour: m.colour } : { id: m.id, name: m.name, kind: m.kind }, geometry: { type: "Point", coordinates: [m.lon, m.lat] } })) });
  }
  hoverCursor(map, "lib-marks", "pointer", () => !dragging);

  // ---------- selecting and moving marks on the chart ----------------------------------
  // As course marks and barrier points: click a mark (amber ring), wait for the ring to
  // turn blue and fill, then drag it. The new position is saved to the library (and so to every
  // route using the mark). Clicks while placing course marks or drawing go to those.
  const ARM_MS = 1200;
  let sel = null, movable = false, armTimer = null, dragging = false, dragPos = null;
  map.addSource("lib-sel", { type: "geojson", data: empty });
  map.addLayer({ id: "lib-sel", type: "circle", source: "lib-sel",
    paint: { "circle-radius": 15, "circle-color": "rgba(0,0,0,0)", "circle-stroke-width": 4, "circle-stroke-color": "#f0a500" } }, "lib-marks");
  function drawSel() {
    const m = sel && (dragPos ? { lon: dragPos[0], lat: dragPos[1] } : byId(sel));
    map.getSource("lib-sel").setData(m ? { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [m.lon, m.lat] } } : empty);
    // ready to drag: solid blue and filled, not only a change of colour (amber to green read alike for many colour-blind eyes)
    map.setPaintProperty("lib-sel", "circle-stroke-color", movable ? "#1a73e8" : "#f0a500");
    map.setPaintProperty("lib-sel", "circle-color", movable ? "rgba(26,115,232,0.25)" : "rgba(0,0,0,0)");
    map.setPaintProperty("lib-sel", "circle-color", dragPos ? "rgba(46,139,87,0.45)" : "rgba(0,0,0,0)");
  }
  function selectMark(id) {
    clearTimeout(armTimer);
    sel = id; movable = false; drawSel();
    const m = byId(id);
    if (m && isLocked(m)) { toast(`${m.name || "The mark"} is in the locked group “${m.group}”: unlock it (Marks > Groups) to move it.`); return; }
    toast(`${m?.name || "Mark"} selected: wait for the ring to turn blue and fill, then drag it. Esc to let go.`);
    armTimer = setTimeout(() => { movable = true; drawSel(); toast(`Drag ${m?.name || "the mark"} to move it.`); }, ARM_MS);
  }
  function deselectMark() { clearTimeout(armTimer); if (sel) toast(""); sel = null; movable = false; drawSel(); }
  const busy = () => placing();
  map.on("click", (e) => {
    if (busy() || !prefs.show) return;
    const f = map.queryRenderedFeatures([[e.point.x - 6, e.point.y - 6], [e.point.x + 6, e.point.y + 6]], { layers: ["lib-marks"] })[0];
    if (f && f.properties.kind === "anchor" && onAnchorClick) { if (sel) deselectMark(); onAnchorClick(byId(f.properties.id)); return; }
    if (f) { if (f.properties.id !== sel) selectMark(f.properties.id); }
    else if (sel) deselectMark();
  });
  map.on("mousedown", "lib-marks", (e) => {
    const id = e.features[0].properties.id;
    if (busy() || e.originalEvent.button !== 0 || !movable || id !== sel) return;
    e.preventDefault();
    map.dragPan.disable();
    dragging = true;
    map.getCanvas().style.cursor = "grabbing";
  });
  map.on("mousemove", (e) => {
    if (!dragging) return;
    dragPos = [e.lngLat.lng, e.lngLat.lat];
    const m = byId(sel);
    if (m) { m.lon = dragPos[0]; m.lat = dragPos[1]; }
    drawSel(); // only the ring follows the pointer: redrawing tens of thousands of marks each move is too slow
  });
  map.on("mouseup", async () => {
    if (!dragging) return;
    dragging = false;
    map.dragPan.enable();
    map.getCanvas().style.cursor = "";
    const m = byId(sel);
    dragPos = null;
    if (!m) return;
    try {
      const saved = await invoke("mark_save", { mark: m });
      route?.libraryMarkChanged(saved);
      toast(`Moved ${saved.name || "the mark"} to ${ddm(saved.lat, "N", "S")} ${ddm(saved.lon, "E", "W")}.`, 4000);
    } catch (err) { toast(`Could not save the mark: ${err}`, 6000); }
    await refresh();
    drawSel();
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && sel && document.getElementById("ctx")?.hidden !== false) { deselectMark(); }
  });

  // ---------- data ----------------------------------------------------------
  // the group of the marks dropped with the number keys was "Number-key marks" until 10 Dec 2026:
  // their marks, and the group's shown/locked state, move to "Quick marks" once
  let renamedQuick = false;
  async function renameQuickGroup() {
    const OLD = "Number-key marks", NEW = "Quick marks";
    const old = marks.filter((m) => m.group === OLD);
    if (!old.length || renamedQuick) return false;
    renamedQuick = true;
    try { await invoke("marks_update", { ids: old.map((m) => m.id), group: NEW }); } catch { return false; }
    prefs.hiddenGroups = [...new Set(prefs.hiddenGroups.map((g) => (g === OLD ? NEW : g)))];
    prefs.lockedGroups = [...new Set(prefs.lockedGroups.map((g) => (g === OLD ? NEW : g)))];
    savePrefs();
    return true;
  }
  // Group shown/locked were kept on this PC (by name) until schema 9 put them in the library:
  // carried over once, then the PC's lists are emptied
  async function movePrefsToLibrary() {
    if (!prefs.hiddenGroups?.length && !prefs.lockedGroups?.length) return false;
    const hid = new Set(prefs.hiddenGroups || []), lock = new Set(prefs.lockedGroups || []);
    for (const g of groups) {
      if ((!hid.has(g.name) && !lock.has(g.name))) continue;
      try { await invoke("group_save", { group: { ...g, shown: g.shown && !hid.has(g.name), locked: g.locked || lock.has(g.name) } }); } catch { /* left as it is */ }
    }
    prefs.hiddenGroups = [];
    prefs.lockedGroups = [];
    savePrefs();
    return true;
  }
  /** The ids of the groups hidden or locked, by themselves or by a folder they are in. */
  function groupStates() {
    const byG = new Map(groups.map((g) => [g.id, g]));
    const up = (g, key) => { for (let x = g, n = 0; x && n < 64; x = byG.get(x.parent), n++) if (key === "shown" ? !x.shown : x.locked) return true; return false; };
    offGroups = new Set(groups.filter((g) => up(g, "shown")).map((g) => g.id));
    lockGroups = new Set(groups.filter((g) => up(g, "locked")).map((g) => g.id));
  }
  /** "Fishing › 2026 › Tuna": a folder with the folders it is in. */
  function groupPath(g) {
    const byG = new Map(groups.map((x) => [x.id, x]));
    const names = [];
    for (let x = g, n = 0; x && n < 64; x = byG.get(x.parent), n++) names.unshift(x.name);
    return names.join(" › ");
  }
  // `kinds`: a Set of what changed ("marks", "routes", "routings": from "library-changed") to
  // reload only those lists; none (or anything else) reloads all of them. Marks bring the routes
  // with them (a route is drawn through its marks, and a deleted mark leaves its routes).
  async function refresh(kinds = null) {
    if (!(kinds instanceof Set)) kinds = null;
    const wM = !kinds || kinds.has("marks"), wR = wM || kinds.has("routes"), wG = !kinds || kinds.has("routings");
    try {
      const [m, r, g, gr] = await Promise.all([wM ? invoke("marks_list") : null, wR ? invoke("routes_list") : null,
        wG ? invoke("routings_list") : null, wM ? invoke("groups_list").catch(() => []) : null]);
      if (wM) { marks = m || []; groups = gr || []; }
      if (wR) routes = r || [];
      if (wG) routings = g || [];
      if (wM && await renameQuickGroup()) { refresh(); return; }
      if (wM && await movePrefsToLibrary()) { refresh(); return; }
      if (wM) groupStates();
      if (wR) index();
    } catch (e) { status(`Library: ${e}`); }
    if (sel && !byId(sel)) deselectMark(); // the selected mark was deleted
    if (editing?.id && !byId(editing.id)) closeForm();
    if (wR) routeList.setItems(routes);
    if (wG) routingList.setItems(routings);
    if (wM) {
      markList.setItems(marks); // draws the chart too (changed)
      renderDupes();
      loadSymbols();
      renderGroups();
    }
    showName();
    for (const f of listeners) f();
  }
  // Showing or hiding folders changes only the folders, so only they are reloaded ("library-groups",
  // from group_show in any window), not every mark, route and track as refresh() does
  const shownKey = () => groups.map((g) => `${g.id}:${g.shown ? 1 : 0}`).join(",");
  async function reloadGroups() {
    const before = shownKey();
    let next;
    try { next = (await invoke("groups_list")) || []; } catch { return; }
    const counts = new Map(groups.map((g) => [g.id, g.marks]));
    groups = next.map((g) => (g.marks == null && counts.has(g.id) ? { ...g, marks: counts.get(g.id) } : g));
    if (shownKey() === before) return; // this window has already shown it (showGroups)
    groupStates(); draw(); renderGroups();
    for (const f of listeners) f();
  }
  let groupsTimer = 0;
  listen("library-groups", () => { clearTimeout(groupsTimer); groupsTimer = setTimeout(reloadGroups, 80); }).catch(() => {});
  /** The ids of these folders and every folder below them. */
  function foldersBelow(ids) {
    const kids = new Map();
    for (const g of groups) if (g.parent != null) { if (!kids.has(g.parent)) kids.set(g.parent, []); kids.get(g.parent).push(g.id); }
    const todo = [...ids], seen = new Set();
    while (todo.length) {
      const id = todo.pop();
      if (seen.has(id)) continue;
      seen.add(id);
      for (const c of kids.get(id) ?? []) todo.push(c);
    }
    return seen;
  }
  const shownChanged = () => { groupStates(); draw(); renderGroups(); for (const f of listeners) f(); };
  /** Show or hide folders, and every folder below each: on the chart at once, then saved. */
  async function showGroups(ids, shown) {
    if (!ids.length) return;
    const ch = foldersBelow(ids);
    for (const g of groups) if (ch.has(g.id)) g.shown = shown;
    // a folder shows only when the folders it is in do: showing one shows them (each alone)
    if (shown) {
      const byG = new Map(groups.map((g) => [g.id, g]));
      for (const id of ids) for (let x = byG.get(byG.get(id)?.parent), n = 0; x && n < 64; x = byG.get(x.parent), n++) x.shown = true;
    }
    shownChanged();
    try { await invoke("group_show", { ids, shown }); } catch (e) { activity.note(`Showing folders: ${e}`); await reloadGroups(); }
  }
  /** Show only these folders (with what is inside them, and the folders they are in); hide the rest. */
  async function showOnly(ids) {
    if (!ids.length) return;
    const keep = foldersBelow(ids), byG = new Map(groups.map((g) => [g.id, g]));
    for (const id of ids) for (let x = byG.get(byG.get(id)?.parent), n = 0; x && n < 64; x = byG.get(x.parent), n++) keep.add(x.id);
    for (const g of groups) if (g.system !== "inbox") g.shown = keep.has(g.id); // the Inbox is left as it is
    shownChanged();
    try { await invoke("groups_show_only", { ids }); } catch (e) { activity.note(`Showing folders: ${e}`); await reloadGroups(); }
  }

  // ---------- routes tab ----------------------------------------------------------
  function routeLength(r) {
    const sm = r.start_mark && byId(r.start_mark);
    const pts = [sm ? [sm.lon, sm.lat] : r.start, ...r.marks.map((x) => byId(x.mark)).filter(Boolean).map((m) => [m.lon, m.lat])].filter(Boolean);
    let d = 0;
    for (let i = 1; i < pts.length; i++) d += distNm(pts[i - 1], pts[i]);
    return d;
  }
  // routes brought in more than once (same name, same marks in the same order): keep the oldest copy
  function duplicateRoutes() {
    const seen = new Map(), extra = [];
    for (const r of [...routes].sort((a, b) => (a.modified || 0) - (b.modified || 0))) {
      const k = `${r.name.toLowerCase()}|${r.start_mark || ""}|${r.marks.map((x) => x.mark).join(",")}`;
      if (seen.has(k)) extra.push(r); else seen.set(k, r);
    }
    return extra;
  }
  $("lib-dupes-go").onclick = async () => {
    const extra = duplicateRoutes();
    $("lib-dupes-go").disabled = true;
    let n = 0;
    const job = activity.start("Removing duplicate routes");
    const fails = [];
    for (const r of extra) {
      try { await invoke("route_delete", { id: r.id }); n++; } catch (e) { fails.push(`${r.name}: ${e}`); }
      job.progress("Routes", n + fails.length, extra.length);
    }
    $("lib-dupes-go").disabled = false;
    if (fails.length) job.fail(`Removed ${n} of ${extra.length} duplicate routes`, { details: fails });
    else job.done(`Removed ${n} duplicate route${n === 1 ? "" : "s"}.`);
    refresh();
  };
  $("lib-dupes-go").onclick = async () => {
    const extra = duplicateRoutes();
    $("lib-dupes-go").disabled = true;
    let n = 0;
    const job = activity.start("Removing duplicate routes");
    const fails = [];
    for (const r of extra) {
      try { await invoke("route_delete", { id: r.id }); n++; } catch (e) { fails.push(`${r.name}: ${e}`); }
      job.progress("Routes", n + fails.length, extra.length);
    }
    $("lib-dupes-go").disabled = false;
    if (fails.length) job.fail(`Removed ${n} of ${extra.length} duplicate routes`, { details: fails });
    else job.done(`Removed ${n} duplicate route${n === 1 ? "" : "s"}.`);
    refresh();
  };
  function renderDupes() {
    const extra = duplicateRoutes();
    $("lib-dupes").hidden = !extra.length;
    $("lib-dupes").querySelector("span").textContent = `${extra.length} route${extra.length === 1 ? " is a copy" : "s are copies"} of another (same name and marks), from importing a file more than once.`;
  }
  const routeSummary = (r) => `${r.start ? "start + " : ""}${r.marks.length} marks · ${routeLength(r).toFixed(1)} NM · ${[r.start_mark ? byId(r.start_mark)?.name : null, ...r.marks.map((x) => byId(x.mark)?.name || "?")].filter(Boolean).join(" → ")}`;
  const exportGpx = async (name, markIds, routeIds, what) => {
    try {
      const p = await invoke("gpx_export", { name, markIds, routeIds });
      activity.note(`${what} written as GPX`, { details: [`Written to ${p}`] });
    } catch (e) { activity.start(`Writing ${what} as GPX`).fail(String(e)); }
  };
  // the full-window table (Library view): the marks it goes round, which of them are gone
  const routePts = (r) => [
    ...(r.start_mark ? [{ id: r.start_mark, m: byId(r.start_mark), start: true }] : r.start ? [{ pos: r.start, start: true }] : []),
    ...r.marks.map((x) => ({ id: x.mark, m: byId(x.mark) })),
  ];
  const missingOf = (r) => routePts(r).filter((p) => p.id && !p.m).length;
  const ptName = (p) => (p.m ? p.m.name || "(no name)" : p.pos ? "a position" : "? (not in the library)");
  const dayOf = (t) => (t ? stamp(t) : "");
  const isImported = (r) => !!r.import_id || /^Rte |^Imported route/.test(r.name);
  function routeDetails(r, el) {
    const pts = routePts(r), miss = missingOf(r);
    el.innerHTML = `<div class="lld-head"><b class="grow"></b><button data-act="open" class="on" title="Load it into the Route drawer (in the main window) to sail it or change it">Open in the Route drawer</button></div>
      <p class="wx-note lld-sum"></p><p class="lld-warn" hidden></p>
      <table class="lld-legs"><thead><tr><th>#</th><th>Mark</th><th class="num">Bearing</th><th class="num">Distance</th><th class="num">Total</th><th>Position</th></tr></thead><tbody></tbody></table>`;
    el.querySelector("b").textContent = r.name;
    el.querySelector(".lld-sum").textContent = [`${pts.length} point${pts.length === 1 ? "" : "s"}`, `${routeLength(r).toFixed(1)} NM`, r.modified ? `changed ${dayOf(r.modified)}` : "", isImported(r) ? "imported" : "", r.notes || ""].filter(Boolean).join(" · ");
    const warn = el.querySelector(".lld-warn");
    if (miss) {
      warn.hidden = false;
      warn.textContent = `⚠ ${miss} of its marks ${miss === 1 ? "is" : "are"} no longer in this library (deleted, or kept in another library), so the route can't be sailed as it is. Open it to put marks back in, or delete it. Deleted marks may still be in the Trash (Library menu › Trash…).`;
    }
    const tb = el.querySelector("tbody");
    let prev = null, total = 0;
    pts.forEach((p, i) => {
      const pos = p.m ? [p.m.lon, p.m.lat] : p.pos ?? null;
      const tr = document.createElement("tr");
      let brg = "", dist = "";
      if (pos && prev) { const d = distNm(prev, pos); total += d; brg = `${bearing(prev, pos).toFixed(0).padStart(3, "0")}°T`; dist = `${d.toFixed(1)} NM`; }
      tr.innerHTML = "<td></td><td></td><td class='num'></td><td class='num'></td><td class='num'></td><td></td>";
      const td = tr.children;
      td[0].textContent = p.start ? "Start" : String(i + (pts[0]?.start ? 0 : 1));
      td[1].textContent = ptName(p);
      if (!p.m && p.id) tr.classList.add("missing");
      td[2].textContent = brg;
      td[3].textContent = dist;
      td[4].textContent = prev && pos ? `${total.toFixed(1)} NM` : "";
      td[5].textContent = pos ? `${ddm(pos[1], "N", "S")} ${ddm(pos[0], "E", "W")}` : "";
      tb.append(tr);
      if (pos) prev = pos;
    });
    el.querySelector('[data-act="open"]').onclick = () => openRouteId(r.id);
  }
  const routeList = libList($("lib-routes-list"), {
    key: "routes",
    columns: [
      { id: "name", label: "Name", w: "minmax(180px, 2fr)", text: (r) => r.name, key: (r) => r.name.toLowerCase() },
      { id: "n", label: "Points", w: "72px", num: true, text: (r) => String(routePts(r).length), key: (r) => routePts(r).length },
      { id: "len", label: "Length", w: "96px", num: true, text: (r) => `${routeLength(r).toFixed(1)} NM`, key: (r) => routeLength(r) },
      { id: "from", label: "From", w: "minmax(100px, 1fr)", text: (r) => { const p = routePts(r)[0]; return p ? ptName(p) : ""; } },
      { id: "to", label: "To", w: "minmax(100px, 1fr)", text: (r) => { const p = routePts(r).at(-1); return p && routePts(r).length > 1 ? ptName(p) : ""; } },
      { id: "miss", label: "Missing", w: "84px", num: true, title: "Marks the route uses that are no longer in this library", text: (r) => { const n = missingOf(r); return n ? `⚠ ${n}` : ""; }, key: (r) => missingOf(r) },
      { id: "changed", label: "Changed", w: "150px", text: (r) => dayOf(r.modified), key: (r) => r.modified || 0 },
      { id: "notes", label: "Notes", w: "minmax(100px, 1.5fr)", text: (r) => (r.notes || "").split("\n")[0] },
    ],
    side: {
      title: "Routes",
      options: (rs) => [
        { v: "here", label: "Made here", n: rs.filter((r) => !isImported(r)).length },
        { v: "imported", label: "Imported", n: rs.filter(isImported).length },
        { v: "missing", label: "With missing marks", n: rs.filter((r) => missingOf(r) > 0).length },
      ],
      test: (r, v) => (v === "here" ? !isImported(r) : v === "imported" ? isImported(r) : v === "missing" ? missingOf(r) > 0 : true),
    },
    details: routeDetails,
    // routes have no date that means anything: only In chart view applies to them
    shared: { inView: (r) => [r.start_mark, ...r.marks.map((x) => x.mark)].some((id) => { const m = id && byId(id); return m && inView(m); }) || (!!r.start && inView({ lon: r.start[0], lat: r.start[1] })) },
    noun: ["route", "routes"],
    search: (r, q) => r.name.toLowerCase().includes(q) || (r.notes || "").toLowerCase().includes(q),
    sorts: [
      { key: "new", label: "Newest first", cmp: (a, b) => (b.modified || 0) - (a.modified || 0) },
      { key: "name", label: "By name", cmp: (a, b) => collate(a.name, b.name) },
      { key: "len", label: "Longest first", cmp: (a, b) => routeLength(b) - routeLength(a) },
    ],
    filters: [
      { key: "imported", label: "Imported", type: "toggle", title: "Only routes brought in from GPX or TimeZero files", test: (r) => !!r.import_id || /^Rte |^Imported route/.test(r.name) },
    ],
    row: {
      render(r, el) {
        el.innerHTML = `<div class="main" title="Open this route in the Route drawer"><b></b><small></small></div><button data-act="open">Open</button>`;
        el.querySelector("b").textContent = r.name;
        el.querySelector("small").textContent = routeSummary(r);
        el.querySelector('[data-act="open"]').onclick = () => openRouteId(r.id);
      },
      update(r, row) { row.classList.toggle("active", route?.current().routeId === r.id); },
      click: (r) => openRouteId(r.id),
    },
    actions: [
      { label: "GPX", title: "Write the selected routes (and their marks) as one GPX file", run: (rs) => exportGpx(rs.length === 1 ? rs[0].name : "routes", [], rs.map((r) => r.id), rs.length === 1 ? rs[0].name : `${rs.length} routes`) },
      { label: "Library file…", title: "Write the selected routes, with their marks, as a library file of their own", run: (rs) => exportLibraryFile({ routes: rs.map((r) => r.id) }, rs.length === 1 ? `“${rs[0].name}”` : `${rs.length} routes`, rs.length === 1 ? rs[0].name : "routes") },
      { label: "Delete", danger: true, title: "Delete the selected routes (their marks stay)", confirm: (rs) => `Delete ${rs.length === 1 ? `“${rs[0].name}”` : `${rs.length} routes`}? Their marks stay in the library.`,
        run: async (rs) => {
          let n = 0;
          for (const r of rs) { try { await invoke("route_delete", { id: r.id }); n++; if (route?.current().routeId === r.id) route.detach(); } catch { /* reported below */ } }
          activity.note(`Deleted ${n} route${n === 1 ? "" : "s"}`);
          refresh();
        } },
    ],
    empty: () => "No saved routes. Make one in the Route drawer and press Save, or import a GPX or TimeZero file (Library menu).",
  });
  function openRoute(r) { route?.loadRoute(r, marks); ui.open("course"); }
  /** Before marks are deleted (or sent to the Trash with their folder): if routes use any of
   *  them, say which and ask. "Delete anyway" goes on (true); "Open the route" opens one of them
   *  in the Route drawer to change it instead, and nothing is deleted (false); Cancel: false.
   *  how: "delete" (taken out of the routes) or "trash" (with a folder: the routes keep a gap). */
  async function checkRouteUse(ms, how = "delete") {
    const ids = new Set(ms.map((m) => m.id));
    const users = routes.filter((r) => (r.start_mark && ids.has(r.start_mark)) || r.marks.some((x) => ids.has(x.mark)));
    if (!users.length) return true;
    const n = ms.filter((m) => usedBy.has(m.id) || users.some((r) => r.start_mark === m.id)).length || 1;
    const names = users.slice(0, 6).map((r) => `“${r.name}”`).join(", ") + (users.length > 6 ? ` and ${users.length - 6} more` : "");
    const it = n === 1 ? "it" : "them", rt = users.length === 1 ? "that route" : "those routes";
    const v = await ask({
      title: `${n === 1 ? (ms.length === 1 ? "This mark is" : "One of these marks is") : `${n.toLocaleString()} of these marks are`} in ${users.length === 1 ? "a route" : `${users.length} routes`}`,
      note: `Used by ${names}. ${how === "trash"
        ? `Sending ${it} to the Trash leaves a gap in ${rt}, shown as “?”, until ${n === 1 ? "it is" : "they are"} brought back from the Trash.`
        : `Deleting ${it} takes ${it} out of ${rt}: ${users.length === 1 ? "it" : "each"} then goes straight from the mark before to the mark after.`} To change the route instead, open it in the Route drawer.`,
      fields: users.length > 1 ? [{ key: "route", label: "Route to open", type: "select", options: users.map((r) => [r.id, r.name]) }] : [],
      buttons: [{ label: users.length === 1 ? "Open the route" : "Open the route chosen", value: "open", title: "Nothing is deleted: the route opens in the Route drawer to change it" }],
      ok: how === "trash" ? "Go on" : "Delete anyway",
    });
    if (!v) return false;
    if (v.button === "open") { openRouteId(v.route ?? users[0].id); return false; }
    return true;
  }
  // from the Library's own window, the main window opens it (it has the Route drawer)
  const openRouteId = relay("route.open", (id) => { const r = routes.find((x) => x.id === id); if (r) openRoute(r); }, { focus: true });

  // ---------- marks tab ----------------------------------------------------------
  const COURSE = new Set(["mark", "waypoint", "start", "finish"]);
  // the mark editor's Type list shows each type's symbol as the chart draws it
  let kindPicker = null;
  const DOTS = { danger: "#c0392b", waypoint: "#5b6b75" };
  function kindIcon(k, colour = "") {
    // one of the twenty mark styles (Settings › Number-key marks): its symbol in its colour
    const st = styleOf(k);
    if (st) return styleIcon(st.kind, st.colour);
    if (SYMBOL_KINDS[k]) return imageUrl(symImage(`sym:${k}:${colour || ""}`));
    if (BUOY_ICONS[k]) return imageUrl(featureImage(`s57:${BUOY_ICONS[k]}`));
    if (POI_KINDS[k]) return imageUrl(poiImage(`poi:${k}`));
    // the plain marks: a dot as big as the other types' symbols (48 px, shown at half size or less)
    const c = document.createElement("canvas"); c.width = c.height = 48;
    const g = c.getContext("2d");
    g.beginPath(); g.arc(24, 24, 17, 0, 7); g.fillStyle = DOTS[k] || "#e67e22"; g.fill();
    g.lineWidth = 4; g.strokeStyle = "#fff"; g.stroke(); g.lineWidth = 2; g.strokeStyle = "rgba(0,0,0,0.35)"; g.beginPath(); g.arc(24, 24, 20, 0, 7); g.stroke();
    return c.toDataURL();
  }
  const markType = (m) => (COURSE.has(m.kind) || !m.kind ? "course" : m.kind === "danger" ? "danger" : BUOY_ICONS[m.kind] ? "buoy" : POI_KINDS[m.kind] ? "poi" : "course");
  const inRoute = (m) => usedBy.has(m.id);
  const collate = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }).compare;
  const inView = (m) => {
    const b = map.getBounds();
    const lon = b.getEast() - b.getWest() >= 360 ? null : ((m.lon - b.getWest()) % 360 + 360) % 360;
    return !(m.lat < b.getSouth() || m.lat > b.getNorth() || (lon != null && lon > b.getEast() - b.getWest()));
  };
  // the shared filters (libfilter.js): a mark's time is when it was made
  const SHARED_MARK = { time: (m) => (m.date_unknown ? null : m.created || null), inView, inTrip: markInTrip };
  const SHARED_MARK_CHART = { ...SHARED_MARK, inView: undefined }; // the chart shows the marks round the view too
  const KIND_LABEL = () => Object.fromEntries([...form.kind.querySelectorAll("option")].map((o) => [o.value, o.textContent]));
  const countBy = (list, key, label = (k) => k) => {
    const c = new Map();
    for (const x of list) for (const k of [].concat(key(x))) if (k != null) c.set(k, (c.get(k) || 0) + 1);
    return [...c].sort((a, b) => b[1] - a[1]).map(([k, n]) => [k, label(k), n]);
  };
  const tagsOf = (m) => (m.tags ? m.tags.split(",").filter(Boolean) : []);
  const TAG_LABEL = { "at-boat": "made at the boat", "line-set": "floats and buoys of a line set", depth: "depth in its name", event: "event marks", unsure: "unsure (?)", caution: "caution (!)" };
  // marks near the boat (D8): a sort and a "Within … NM of the boat" filter; the list follows the boat
  const NEAR_NM = [0.5, 1, 2, 5, 10, 20, 50];
  const boatNm = (m) => { const b = getBoat(); return b ? distNm(b, [m.lon, m.lat]) : Infinity; };
  const nearOn = () => markList?.sort === "boat" || markList?.filters?.near != null;
  const fromBoat = (m) => {
    const b = getBoat();
    if (!b || !nearOn()) return "";
    const d = distNm(b, [m.lon, m.lat]);
    return `${d < 10 ? d.toFixed(2) : d.toFixed(1)} NM ${String(Math.round(bearing(b, [m.lon, m.lat])) % 360).padStart(3, "0")}°T from the boat`;
  };
  const markSub = (m) => {
    const used = usedBy.get(m.id) || 0;
    const t = tagsOf(m).filter((x) => x !== "at-boat" && x !== "depth");
    return [fromBoat(m), m.group, `${ddm(m.lat, "N", "S")} ${ddm(m.lon, "E", "W")}`,
      m.created ? (m.date_unknown ? "date unknown" : stamp(m.created)) : "",
      m.depth != null ? `${Math.round(m.depth)} m` : "", m.temp != null ? `${m.temp.toFixed(1)} °C` : "",
      t.join(", "), used ? `in ${used} route${used > 1 ? "s" : ""}` : ""].filter(Boolean).join(" · ");
  };
  // row icons, made once per type and colour (thousands of rows share a few)
  const dotIcons = new Map();
  const dotIcon = (k, c) => { const key = `${k}|${SYMBOL_KINDS[k] ? c || "" : ""}`; if (!dotIcons.has(key)) dotIcons.set(key, kindIcon(k, SYMBOL_KINDS[k] ? c : "")); return dotIcons.get(key); };
  const dot = (m) => {
    const i = document.createElement("span");
    i.className = "ll-dot";
    if (m.colour && !BUOY_ICONS[m.kind] && !POI_KINDS[m.kind] && !SYMBOL_KINDS[m.kind]) i.style.background = m.colour;
    else { i.style.backgroundImage = `url(${dotIcon(m.kind, m.colour)})`; i.classList.add("icon"); }
    return i;
  };
  markList = libList($("lib-marks-list"), {
    key: "marks",
    shared: SHARED_MARK,
    noun: ["mark", "marks"],
    search: (m, q) => m.name.toLowerCase().includes(q) || (m.group || "").toLowerCase().includes(q) || (m.notes || "").toLowerCase().includes(q) || (m.tags || "").includes(q),
    sorts: [
      { key: "name", label: "By name", cmp: (a, b) => collate(a.group, b.group) || (!a.name - !b.name) || collate(a.name, b.name) || (b.created || 0) - (a.created || 0) },
      { key: "new", label: "Newest first", cmp: (a, b) => (b.date_unknown ? 0 : b.created || 0) - (a.date_unknown ? 0 : a.created || 0) },
      { key: "old", label: "Oldest first", cmp: (a, b) => (a.date_unknown || !a.created ? Infinity : a.created) - (b.date_unknown || !b.created ? Infinity : b.created) },
      { key: "deep", label: "Deepest first", cmp: (a, b) => (b.depth ?? -1) - (a.depth ?? -1) },
      { key: "boat", label: "Nearest the boat", cmp: (a, b) => boatNm(a) - boatNm(b) || collate(a.name, b.name) },
      { key: "near", label: "Nearest the chart centre", cmp: (a, b) => { const c = map.getCenter(); return distNm([c.lng, c.lat], [a.lon, a.lat]) - distNm([c.lng, c.lat], [b.lon, b.lat]); } },
    ],
    filters: [
      { key: "group", label: "Folder", type: "choice", options: (ms) => countBy(ms, (m) => m.group || "", (g) => g || "(no folder)"), test: (m, v) => (m.group || "") === v },
      { key: "type", label: "Type", type: "choice", options: (ms) => { const L = KIND_LABEL(); return countBy(ms, (m) => m.kind || "mark", (k) => L[k] || k); }, test: (m, v) => (m.kind || "mark") === v },
      { key: "tag", label: "Tag", type: "choice", options: (ms) => countBy(ms, tagsOf, (t) => TAG_LABEL[t] || t), test: (m, v) => tagsOf(m).includes(v) },
      { key: "symbol", label: "TimeZero symbol", type: "choice", options: (ms) => countBy(ms.filter((m) => m.symbol?.startsWith("tz:")), (m) => m.symbol, (s) => `Symbol ${s.slice(3)}`), test: (m, v) => m.symbol === v },
      { key: "near", label: "Near the boat", type: "choice", keepOrder: true, title: "Only the marks within a distance of the boat; the list follows the boat",
        options: (ms) => { const b = getBoat(); return NEAR_NM.map((n) => [n, b ? `Within ${n} NM` : `Within ${n} NM (no boat position yet)`, b ? ms.filter((m) => boatNm(m) <= n).length : 0]); },
        test: (m, v) => boatNm(m) <= Number(v) },
      { key: "route", label: "Routes", type: "choice", options: () => [["used", "In a saved route"], ["unused", "In no route"]], test: (m, v) => inRoute(m) === (v === "used") },
      // the marks in the last box drawn on the chart (Select on chart); not kept between sessions
      { key: "box", label: "In the drawn box", type: "toggle", title: "Only the marks in the box drawn on the chart (Select on chart)", hidden: () => !boxIds, test: (m) => !!boxIds?.has(m.id) },
      { key: "dupes", label: "Duplicates", type: "toggle", title: "Marks that repeat another: the same name within 30 m, or unnamed within 5 m (the oldest of each is left out of this list, so Select all then Delete keeps one of each)", test: (m) => dupes().has(m.id) },
      { key: "unknown", label: "Date unknown", type: "toggle", title: "Only marks whose date is only the day they were moved in from another plotter", test: (m) => !!m.date_unknown },
    ],
    row: {
      render(m, el) {
        el.innerHTML = `<div class="main" title="Show it on the chart"><b></b><small></small></div><button data-act="add" title="Add to the end of the route being edited">+ Route</button><button data-act="edit">Edit</button>`;
        el.prepend(dot(m));
        el.querySelector("b").textContent = m.name || "(no name)";
        el.querySelector("b").classList.toggle("unnamed", !m.name);
        el.querySelector("small").textContent = markSub(m);
        el.querySelector('[data-act="add"]').onclick = () => { route?.addLibraryMark(m); status(`${m.name || "The mark"} added to the route.`); };
        el.querySelector('[data-act="edit"]').onclick = () => editMark(m);
      },
      update(m, row) { row.classList.toggle("editing", editing?.id === m.id); },
      click: (m) => map.flyTo({ center: [m.lon, m.lat], zoom: Math.max(map.getZoom(), 11) }),
    },
    actions: [
      { label: "GPX", title: "Write the selected marks as one GPX file", run: (ms) => exportGpx(ms.length === 1 ? (ms[0].name || "mark") : "marks", ms.map((m) => m.id), [], `${ms.length.toLocaleString()} mark${ms.length === 1 ? "" : "s"}`) },
      { label: "Library file…", title: "Write the selected marks as a library file of their own (to give another boat, or keep apart)", run: (ms) => exportLibraryFile({ marks: ms.map((m) => m.id) }, `${ms.length.toLocaleString()} mark${ms.length === 1 ? "" : "s"}`, ms.length === 1 ? ms[0].name || "mark" : "marks") },
      { label: "Folder…", title: "Move the selected marks to a folder (marks in locked folders stay)", input: { type: "text", label: "Folder", list: () => [...new Set(marks.map((m) => m.group).filter(Boolean))].sort(collate), value: (ms) => (new Set(ms.map((m) => m.group)).size === 1 ? ms[0].group : "") },
        run: (ms, v) => { const free = unlocked(ms, "moved"); if (free.length) bulk(free, { group: (v ?? "").trim() }, `moved to ${v?.trim() ? `“${v.trim()}”` : "no folder"}`); } },
      { label: "Type…", title: "Give the selected marks a type (a symbol); one of your mark styles gives its colour too", input: { type: "select", label: "Type", select: () => kindSelect(true), icons: (v) => kindIcon(v) },
        run: (ms, v) => {
          const st = styleOf(v);
          if (st) bulk(ms, { kind: st.kind, colour: st.colour }, `now ${(st.name.trim() || KIND_LABEL()[st.kind] || st.kind).toLowerCase()}`);
          else bulk(ms, { kind: v }, `now ${(KIND_LABEL()[v] || v).toLowerCase()}`);
        } },
      { label: "Colour…", title: "Give the selected marks a colour", input: { type: "colour", label: "Colour", value: (ms) => ms[0].colour || "#e67e22" },
        run: (ms, v) => bulk(ms, { colour: v }, `coloured ${v}`) },
      { label: "Route", title: "Make a route of the selected marks, in the order listed (opens in the Route drawer)", run: (ms) => {
        route?.loadRoute({ id: "", name: "", notes: "", start: null, start_mark: null, marks: ms.map((m) => ({ mark: m.id, rounding: "", radius_nm: 0 })) }, marks);
        ui.open("course");
      } },
      { label: "Delete", danger: true, title: "Delete the selected marks (marks in locked groups stay)", confirm: (ms) => {
          const locked = ms.filter(isLocked).length;
          ms = ms.filter((m) => !isLocked(m));
          const inR = ms.filter((m) => usedBy.has(m.id)).length;
          if (!ms.length) return `All ${locked.toLocaleString()} are in locked groups, so none will be deleted.`;
          return `Delete ${ms.length === marks.length ? "all " : ""}${ms.length.toLocaleString()} mark${ms.length === 1 ? "" : "s"}?${inR ? ` ${inR.toLocaleString()} ${inR === 1 ? "is" : "are"} in saved routes and will be taken out of them.` : ""}${locked ? ` ${locked.toLocaleString()} in locked groups stay.` : ""}`;
        },
        run: async (ms) => {
          ms = unlocked(ms, "deleted");
          if (!ms.length || !(await checkRouteUse(ms))) return;
          const inR = ms.filter((m) => usedBy.has(m.id)).length;
          try {
            const n = await invoke("marks_delete", { ids: ms.map((m) => m.id), force: true });
            activity.note(`Deleted ${n.toLocaleString()} mark${n === 1 ? "" : "s"}`, { details: inR ? [`${inR.toLocaleString()} were taken out of saved routes`] : [] });
          } catch (e) { activity.start("Deleting marks").fail(`Could not delete: ${e}`); }
          refresh();
        } },
    ],
    empty: () => "No marks yet. Press Add mark (or right-click the chart: New library mark here), or import a GPX or TimeZero file (Library menu).",
    changed: () => draw(),
  });
  if (markList.filters.box) markList.setFilter("box", null); // a box isn't kept from one session to the next
  async function bulk(ms, change, what) {
    try {
      const n = await invoke("marks_update", { ids: ms.map((m) => m.id), ...change });
      activity.note(`${n.toLocaleString()} mark${n === 1 ? "" : "s"} ${what}`);
    } catch (e) { activity.start("Changing marks").fail(String(e)); }
    refresh();
  }
  // the chart-view filter follows the chart
  let viewTimer = null;
  onSettled(map, () => {
    const view = !!sharedState().view;
    if (!view && markList.sort !== "near") return;
    clearTimeout(viewTimer);
    // In chart view (shared) re-filters every tab; Nearest re-sorts the marks
    viewTimer = setTimeout(() => (view ? viewMoved() : markList.refresh()), 200);
  });
  // Nearest the boat and Near the boat follow the boat: re-sorted every 15 s while the boat moves
  let boatAt = null;
  setInterval(() => {
    if (!nearOn() || document.hidden) return;
    const b = getBoat();
    if (!b || (boatAt && distNm(boatAt, b) < 0.02)) return;
    boatAt = b;
    markList.refresh();
  }, 15000);
  // Marks on chart. The Library's own window and the main window keep it in step through the
  // saved setting; the box (and the Layers mirror, by its change event) follows.
  function showMarks(on) {
    prefs.show = on; draw();
    const box = $("lib-show");
    if (box.checked !== on) { box.checked = on; box.dispatchEvent(new Event("change", { bubbles: true })); }
  }
  $("lib-show").checked = prefs.show;
  $("lib-show").onchange = (e) => { if (e.target.checked !== prefs.show) { showMarks(e.target.checked); savePrefs(); } };
  window.addEventListener("storage", (e) => {
    if (e.key !== KEY) return;
    try { const on = JSON.parse(e.newValue || "{}").show; if (typeof on === "boolean" && on !== prefs.show) showMarks(on); } catch { /* ignore */ }
  });
  // the drawer no longer lists marks (the Library view does): its list can't filter the chart
  prefs.chartFiltered = false;
  $("lib-f-chart").checked = false;
  $("lib-f-chart").onchange = (e) => { prefs.chartFiltered = e.target.checked; savePrefs(); draw(); };

  // ---------- the mark editor (above the list) ----------
  const form = $("mark-edit");
  addKindOptions(form.kind, POI_KINDS); // every type: course marks, buoys, points of interest, shapes, seabed, fish
  /** A copy of the full type list, for the selection's Type… (with the mark styles first) and the TimeZero symbols (without). */
  const kindSelect = (styles = false) => {
    const s = form.kind.cloneNode(true);
    s.removeAttribute("name");
    for (const og of s.querySelectorAll("optgroup.styles")) og.remove();
    if (styles) addStyleOptions(s);
    return s;
  };
  // where the mark will go while it is edited (a ring on the chart that follows the typed position)
  map.addSource("lib-edit-pos", { type: "geojson", data: empty });
  map.addLayer({ id: "lib-edit-pos", type: "circle", source: "lib-edit-pos",
    paint: { "circle-radius": 13, "circle-color": "rgba(0,0,0,0)", "circle-stroke-width": 3, "circle-stroke-color": "#1e88e5" } }, "lib-marks");
  function formPos() {
    const lat = parseCoord(form.lat.value, "NS"), lon = parseCoord(form.lon.value, "EW");
    return lat !== null && lon !== null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? [lon, lat] : null;
  }
  function drawEditPos() {
    const p = form.hidden ? null : formPos();
    map.getSource("lib-edit-pos")?.setData(p ? { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: p } } : empty);
  }
  function setFormPos(p, show = false) {
    form.lat.value = ddm(p[1], "N", "S");
    form.lon.value = ddm(p[0], "E", "W");
    drawEditPos();
    if (show && !map.getBounds().contains(p)) map.easeTo({ center: p });
  }
  form.lat.addEventListener("input", drawEditPos);
  form.lon.addEventListener("input", drawEditPos);
  // Pick on chart: the next click on the chart is the mark's position
  const pickBtn = form.querySelector('[data-act="pos-pick"]');
  let picking = false;
  function pick(on) {
    picking = on;
    pickBtn.classList.toggle("armed", on);
    pickBtn.classList.toggle("on", on);
    map.getContainer().classList.toggle("drawing", on);
    map.getCanvas().style.cursor = on ? "crosshair" : "";
    if (on) toast("Click the chart where the mark goes (Esc stops).");
    else toast("");
  }
  pickBtn.onclick = () => pick(!picking);
  map.on("click", (e) => {
    if (!picking) return;
    setFormPos([e.lngLat.lng, e.lngLat.lat]);
    pick(false);
    form.name.focus();
  });
  window.addEventListener("keydown", (e) => { if (picking && e.key === "Escape") { e.preventDefault(); pick(false); } });
  form.querySelector('[data-act="pos-boat"]').onclick = () => {
    const b = getBoat();
    if (!b) { toast("No boat position yet.", 3000); return; }
    setFormPos(b, true);
  };
  form.querySelector('[data-act="pos-centre"]').onclick = () => { const c = map.getCenter(); setFormPos([c.lng, c.lat]); };

  function closeForm() {
    if (picking) pick(false);
    form.hidden = true;
    editing = null;
    drawEditPos();
    markList.redraw();
  }
  /** The folders in the library, offered as you type a folder name. */
  function fillGroupNames() {
    const names = [...new Set(marks.map((m) => m.group).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    $("lib-group-names").replaceChildren(...names.map((n) => new Option(n)));
  }
  /**
   * A new mark: the editor, not saved until Add mark, at `p` ([lon, lat]) or else the boat
   * or else the middle of the chart. Cancel leaves nothing behind.
   */
  function newMark(p) {
    const c = map.getCenter();
    const at = p ?? getBoat() ?? [c.lng, c.lat];
    ui.openTab("library", "marks");
    editMark({ name: "", kind: prefs.lastKind || "mark", group: prefs.lastGroup || "", notes: "", lat: at[1], lon: at[0] });
  }
  $("lib-add").onclick = () => newMark();
  const manage = (on) => { $("lib-manage").hidden = !on; $("lib-manage-btn").setAttribute("aria-expanded", String(on)); $("lib-manage-btn").classList.toggle("on", on); };
  $("lib-manage-btn").onclick = () => manage($("lib-manage").hidden);
  $("lib-manage-done").onclick = () => manage(false);
  function editMark(m) {
    editing = { ...m };
    if (picking) pick(false);
    const isNew = !m.id;
    $("mark-edit-title").textContent = isNew ? "New mark" : `Edit ${m.name || "mark"}`;
    form.querySelector('button[type="submit"]').textContent = isNew ? "Add mark" : "Save mark";
    form.querySelector('[data-act="delete"]').hidden = isNew;
    form.querySelector('[data-act="start"]').hidden = isNew;
    fillGroupNames();
    form.hidden = false;
    form.name.value = m.name;
    addStyleOptions(form.kind); // the twenty mark styles first, as set now
    form.kind.value = m.kind || "mark";
    kindPicker ??= iconSelect(form.kind, kindIcon);
    kindPicker.refresh();
    form.group.value = m.group || "";
    form.lat.value = ddm(m.lat, "N", "S");
    form.lon.value = ddm(m.lon, "E", "W");
    form.notes.value = m.notes || "";
    form.barrier.value = m.barrier_nm > 0 ? m.barrier_nm : "";
    $("mark-made").textContent = [m.created ? `Made ${m.date_unknown ? "on an unknown date" : new Date(m.created * 1000).toLocaleString()}` : "",
      m.depth != null ? `depth ${m.depth} m` : "", m.temp != null ? `sea ${m.temp.toFixed(1)} °C` : "", m.sog != null ? `${m.sog.toFixed(1)} kn` : "",
      m.symbol ? (m.symbol.startsWith("tz:") ? `TimeZero symbol ${m.symbol.slice(3)}` : `symbol ${m.symbol}`) : "",
      tagsOf(m).length ? `tags: ${tagsOf(m).map((t) => TAG_LABEL[t] || t).join(", ")}` : ""].filter(Boolean).join(" · ");
    markList.redraw();
    drawEditPos();
    form.scrollIntoView({ block: "nearest", behavior: "smooth" });
    form.name.focus();
  }
  form.onsubmit = async (e) => {
    e.preventDefault();
    const lat = parseCoord(form.lat.value, "NS"), lon = parseCoord(form.lon.value, "EW");
    if (lat === null || Math.abs(lat) > 90) { status("Latitude not understood: try 36 50.12 S or -36.8353"); return; }
    if (lon === null || Math.abs(lon) > 180) { status("Longitude not understood: try 174 49.8 E or 174.83"); return; }
    const bn = Number(form.barrier.value);
    const m = { ...editing, name: form.name.value.trim(), kind: form.kind.value, group: form.group.value.trim(), notes: form.notes.value.trim(), lat, lon,
      barrier_nm: Number.isFinite(bn) && bn > 0 ? bn : 0 };
    // one of the mark styles: its symbol and colour (and its name for a mark left unnamed)
    const st = styleOf(m.kind);
    if (st) { m.kind = st.kind; m.colour = st.colour; if (!m.name) m.name = st.name.trim(); }
    const isNew = !m.id;
    try {
      const saved = await invoke("mark_save", { mark: m });
      if (isNew) { prefs.lastGroup = saved.group || ""; prefs.lastKind = saved.kind; savePrefs(); }
      closeForm();
      status(`${isNew ? "Added" : "Saved"} ${saved.name || "the mark"}.`);
      route?.libraryMarkChanged(saved);
      await refresh();
      if (isNew) markList.highlight?.(saved.id);
    } catch (err) { status(String(err)); }
  };
  form.querySelector('[data-act="cancel"]').onclick = () => closeForm();
  form.querySelector('[data-act="start"]').onclick = () => { if (editing) { route?.setStartLibraryMark(editing); status(`The route now starts at ${editing.name || "the mark"}.`); } };
  form.querySelector('[data-act="delete"]').onclick = async (e) => {
    const b = e.currentTarget;
    if (!editing) return;
    if (isLocked(editing)) { activity.note(`${editing.name || "The mark"} is in a locked group`, { details: [`Unlock “${editing.group}” in Library > Marks > Groups to delete it.`] }); return; }
    if (!b.dataset.armed) { b.dataset.armed = "1"; b.textContent = usedBy.has(editing.id) ? "Delete (in routes)?" : "Delete it?"; setTimeout(() => { delete b.dataset.armed; b.textContent = "Delete"; }, 4000); return; }
    delete b.dataset.armed; b.textContent = "Delete";
    if (!(await checkRouteUse([editing]))) return;
    try { await invoke("mark_delete", { id: editing.id, force: true }); activity.note(`Deleted ${editing.name || "the mark"}`); } catch (err) { status(String(err)); }
    closeForm();
    refresh();
  };

  // ---------- TimeZero symbols: what each one means --------------------------------------
  let symbols = [];
  const KIND_CHOICES = () => [...form.kind.querySelectorAll("option")].map((o) => [o.value, o.textContent]);
  async function loadSymbols() {
    try { symbols = await invoke("symbols_list"); } catch { symbols = []; }
    $("lib-symbols").hidden = !symbols.length;
    renderSymbols();
  }
  // ---------- duplicate marks: the same name within 30 m, or unnamed within 5 m ----------
  let dupeCache = null, dupeFor = null;
  function dupes() {
    if (dupeFor === marks && dupeCache) return dupeCache;
    const CELL = 0.001; // about 100 m
    const grid = new Map();
    const key = (x, y) => `${x}|${y}`;
    // oldest first, so the one kept is the original
    const order = [...marks].sort((a, b) => (a.created || Infinity) - (b.created || Infinity));
    const out = new Set();
    for (const m of order) {
      const cx = Math.floor(m.lon / CELL), cy = Math.floor(m.lat / CELL);
      const name = (m.name || "").trim().toLowerCase();
      const lim = name ? 30 / 1852 : 5 / 1852;
      let dup = false;
      for (let dx = -1; dx <= 1 && !dup; dx++) for (let dy = -1; dy <= 1 && !dup; dy++) {
        for (const o of grid.get(key(cx + dx, cy + dy)) ?? []) {
          if ((o.name || "").trim().toLowerCase() === name && distNm([o.lon, o.lat], [m.lon, m.lat]) < lim) { dup = true; break; }
        }
      }
      if (dup) out.add(m.id);
      else { const k = key(cx, cy); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(m); }
    }
    dupeFor = marks; dupeCache = out;
    return out;
  }

  // ---------- selecting marks with a box dragged on the chart ----------
  (() => {
    const btn = $("lib-box");
    let box = null, start = null, armed = false;
    const stop = () => {
      armed = false; btn.classList.remove("on", "armed"); map.dragPan.enable(); map.getCanvas().style.cursor = "";
      box?.remove(); box = null; start = null;
    };
    btn.onclick = () => {
      if (armed) { stop(); return; }
      armed = true; btn.classList.add("on", "armed"); map.dragPan.disable(); map.getCanvas().style.cursor = "crosshair";
      toast("Drag a box round the marks to select them (Esc stops).");
    };
    const canvas = map.getCanvasContainer();
    canvas.addEventListener("pointerdown", (e) => {
      if (!armed || e.button !== 0) return;
      const r = canvas.getBoundingClientRect();
      start = [e.clientX - r.left, e.clientY - r.top];
      box = document.createElement("div");
      box.className = "sel-box";
      canvas.append(box);
      canvas.setPointerCapture(e.pointerId);
    });
    canvas.addEventListener("pointermove", (e) => {
      if (!start || !box) return;
      const r = canvas.getBoundingClientRect();
      const x = e.clientX - r.left, y = e.clientY - r.top;
      Object.assign(box.style, { left: `${Math.min(x, start[0])}px`, top: `${Math.min(y, start[1])}px`, width: `${Math.abs(x - start[0])}px`, height: `${Math.abs(y - start[1])}px` });
    });
    canvas.addEventListener("pointerup", (e) => {
      if (!start) return;
      const r = canvas.getBoundingClientRect();
      const a = map.unproject(start), b = map.unproject([e.clientX - r.left, e.clientY - r.top]);
      const [w, east] = [Math.min(a.lng, b.lng), Math.max(a.lng, b.lng)], [s, n] = [Math.min(a.lat, b.lat), Math.max(a.lat, b.lat)];
      const inBox = markList.filtered().filter((m) => m.lon >= w && m.lon <= east && m.lat >= s && m.lat <= n).map((m) => m.id);
      stop();
      ui.openTab("library", "marks");
      if (!inBox.length) { toast("No listed marks in that box."); return; }
      // the list shows just the marks in the box, all ticked; the filter's ✕ shows the rest again
      boxIds = new Set(inBox);
      markList.clearSelection();
      markList.setFilter("box", true);
      markList.select(inBox);
      toast(`${inBox.length.toLocaleString()} mark${inBox.length === 1 ? "" : "s"} in the box, listed and selected: the bar above the list says what can be done with them. “In the drawn box” (a filter) shows them; untick it for the rest.`);
    });
    window.addEventListener("keydown", (e) => { if (armed && e.key === "Escape") { stop(); toast(""); } });
  })();

  // ---------- groups as layers: shown or hidden on the chart, locked against deleting and moving ----------
  const isLocked = (m) => m.group_id != null && lockGroups.has(m.group_id);
  function unlocked(ms, what) {
    const free = ms.filter((m) => !isLocked(m));
    if (free.length < ms.length) activity.note(`${(ms.length - free.length).toLocaleString()} mark${ms.length - free.length === 1 ? " is" : "s are"} in locked folders and weren't ${what}`, { details: ["Unlock the folder in the Library view (F7)."] });
    return free;
  }
  function renderGroups() {
    const ul = $("lib-grp-list");
    if (!$("lib-groups").open) return;
    ul.innerHTML = "";
    // a flat list for now (the Library view will show the folders as a tree); the Inbox first
    const rows = groups.map((g) => [g, groupPath(g)])
      .sort((a, b) => (b[0].system === "inbox") - (a[0].system === "inbox") || collate(a[1], b[1]));
    const save = async (g, change) => {
      try { await invoke("group_save", { group: { ...g, ...change } }); } catch (e) { activity.note(`${g.name}: ${e}`); }
      await refresh();
    };
    for (const [g, path] of rows) {
      const n = g.marks, off = offGroups.has(g.id), locked = lockGroups.has(g.id);
      const li = document.createElement("li");
      li.className = "grp-row";
      li.innerHTML = `<input type="checkbox" title="Show this group's marks on the chart"><div class="main"><b></b><small></small></div><button data-act="lock"></button><button data-act="list" title="List only this group's marks">List</button>`;
      li.querySelector("b").textContent = path;
      li.querySelector("small").textContent = `${n.toLocaleString()} mark${n === 1 ? "" : "s"}${g.system === "inbox" ? " · quick marks: to the Trash after 5 days unless moved to a folder" : ""}${off ? " · hidden" : ""}${locked ? " · locked" : ""}`;
      const cb = li.querySelector("input");
      cb.checked = !off;
      cb.disabled = !g.shown ? false : off; // hidden by a folder above: change it there
      cb.onchange = () => showGroups([g.id], cb.checked);
      const lk = li.querySelector('[data-act="lock"]');
      lk.hidden = g.system === "inbox";
      lk.textContent = g.locked ? "Unlock" : "Lock";
      lk.classList.toggle("on", locked);
      lk.title = g.locked ? "Let this group's marks be deleted and moved again" : "Keep this group's marks from being deleted or moved by accident";
      lk.onclick = () => save(g, { locked: !g.locked });
      li.querySelector('[data-act="list"]').onclick = () => markList.setFilter("group", g.name);
      ul.append(li);
    }
    const none = marks.filter((m) => m.group_id == null).length;
    if (none) {
      const li = document.createElement("li");
      li.className = "grp-row";
      li.innerHTML = `<div class="main"><b>(no group)</b><small></small></div><button data-act="list" title="List only the marks in no group">List</button>`;
      li.querySelector("small").textContent = `${none.toLocaleString()} mark${none === 1 ? "" : "s"}`;
      li.querySelector('[data-act="list"]').onclick = () => markList.setFilter("group", "");
      ul.append(li);
    }
  }
  $("lib-groups").addEventListener("toggle", renderGroups);

  // quick marks left in the Inbox five days go to the Trash (also each time the library opens)
  setInterval(async () => {
    try {
      const n = await invoke("inbox_sweep");
      if (n) activity.note(`${n.toLocaleString()} quick mark${n === 1 ? "" : "s"} left in the Inbox for 5 days went to the Trash`, { details: ["Library menu › Trash brings them back for 30 days. Move a quick mark to a group to keep it."] });
    } catch { /* tried again in an hour */ }
  }, 3600 * 1000);

  function renderSymbols() {
    const ul = $("lib-sym-list");
    if (!$("lib-symbols").open) return;
    ul.innerHTML = "";
    for (const sy of symbols) {
      const li = document.createElement("li");
      const showing = markList.filters.symbol === sy.symbol;
      li.classList.toggle("active", showing);
      li.innerHTML = `<div class="main"><b></b><small></small></div><span class="chips"></span><select title="What this symbol means: every mark with it becomes this type"></select><button data-act="show"></button>`;
      li.querySelector("b").textContent = `Symbol ${sy.symbol.slice(3)}${sy.label ? ` · ${sy.label}` : ""}`;
      li.querySelector("small").textContent = `${sy.count.toLocaleString()} mark${sy.count === 1 ? "" : "s"}`;
      const chips = li.querySelector(".chips");
      for (const [c] of sy.colours.slice(0, 5)) {
        const i = document.createElement("i");
        i.style.background = c || "#e67e22";
        chips.append(i);
      }
      const old = li.querySelector("select");
      const sel = kindSelect();
      sel.title = old.title || old.dataset.tip || "";
      sel.prepend(new Option("— not set —", ""));
      old.replaceWith(sel);
      sel.value = sy.kind;
      iconSelect(sel, (v) => (v ? kindIcon(v, sy.colours[0]?.[0]) : ""));
      sel.onchange = async () => {
        try {
          const n = await invoke("symbol_set", { symbol: sy.symbol, kind: sel.value, label: sy.label });
          activity.note(`TimeZero symbol ${sy.symbol.slice(3)}: ${n.toLocaleString()} mark${n === 1 ? "" : "s"} now ${sel.selectedOptions[0].textContent.toLowerCase()}`);
        } catch (e) { activity.start(`TimeZero symbol ${sy.symbol.slice(3)}`).fail(String(e)); }
        loadSymbols();
      };
      const show = li.querySelector('[data-act="show"]');
      show.textContent = showing ? "Show all" : "Show";
      show.title = showing ? "Show every mark again" : "Show only the marks with this symbol (list and chart)";
      show.onclick = () => {
        markList.setFilter("symbol", showing ? null : sy.symbol);
        if (!showing) { prefs.chartFiltered = true; $("lib-f-chart").checked = true; savePrefs(); draw(); }
        renderSymbols();
      };
      ul.append(li);
    }
  }
  $("lib-symbols").addEventListener("toggle", renderSymbols);


  // ---------- routings tab ----------------------------------------------------------
  const showRouting = relay("routing.show", (id) => routing?.showSaved(id), { focus: true });
  const routingResult = (r) => (r.status === "arrived" ? `ETA ${stamp(r.arrival)}` : r.status === "grib end" ? "to GRIB end" : r.status ?? "");
  const routingList = libList($("lib-routings-list"), {
    key: "routings",
    columns: [
      { id: "name", label: "Name", w: "minmax(160px, 2fr)", text: (r) => r.name },
      { id: "route", label: "Route", w: "minmax(120px, 1.2fr)", text: (r) => r.route_name || "" },
      { id: "t0", label: "Start", w: "160px", text: (r) => stamp(r.t0), key: (r) => r.t0 || 0 },
      { id: "result", label: "Result", w: "minmax(120px, 1fr)", text: routingResult, key: (r) => r.arrival || 0 },
      { id: "dist", label: "Distance", w: "96px", num: true, text: (r) => (r.distance_nm != null ? `${r.distance_nm.toFixed(1)} NM` : ""), key: (r) => r.distance_nm ?? 0 },
      { id: "grib", label: "Weather", w: "minmax(120px, 1fr)", text: (r) => r.grib_name || "" },
      { id: "polar", label: "Polar", w: "minmax(90px, 0.8fr)", text: (r) => r.polar || "" },
      { id: "made", label: "Made", w: "150px", text: (r) => dayOf(r.created), key: (r) => r.created || 0 },
    ],
    details(r, el) {
      el.innerHTML = `<div class="lld-head"><b class="grow"></b><button data-act="show" class="on" title="Draw it on the chart (in the main window), with its isochrones">Show on the chart</button></div><dl class="lld-dl"></dl>`;
      el.querySelector("b").textContent = r.name;
      const dl = el.querySelector("dl");
      for (const [k, v] of [["Route", r.route_name], ["Start", stamp(r.t0)], ["Result", routingResult(r)], ["Distance", r.distance_nm != null ? `${r.distance_nm.toFixed(1)} NM` : ""], ["Weather", r.grib_name], ["Polar", r.polar], ["Made", stamp(r.created)]]) {
        if (!v) continue;
        const dt = document.createElement("dt"), dd = document.createElement("dd");
        dt.textContent = k; dd.textContent = v;
        dl.append(dt, dd);
      }
      el.querySelector('[data-act="show"]').onclick = () => showRouting(r.id);
    },
    shared: { time: (r) => r.created || null, inTrip: (r, t) => !!r.created && r.created >= t.started && r.created <= (t.ended ?? Date.now() / 1000) },
    noun: ["routing", "routings"],
    search: (r, q) => r.name.toLowerCase().includes(q) || (r.route_name || "").toLowerCase().includes(q),
    sorts: [
      { key: "new", label: "Newest first", cmp: (a, b) => (b.created || 0) - (a.created || 0) },
      { key: "name", label: "By name", cmp: (a, b) => collate(a.name, b.name) },
    ],
    row: {
      render(r, el) {
        const result = r.status === "arrived" ? `ETA ${fmt(r.arrival, true)}` : r.status === "grib end" ? "to GRIB end" : r.status ?? "";
        el.innerHTML = `<div class="main" title="Show this routing"><b></b><small></small></div><button data-act="open">Show</button>`;
        el.querySelector("b").textContent = r.name;
        el.querySelector("small").textContent = [r.t0 ? `start ${fmt(r.t0, true)}` : "", result, r.distance_nm != null ? `${r.distance_nm.toFixed(1)} NM` : "", r.grib_name, r.polar].filter(Boolean).join(" · ");
        el.querySelector('[data-act="open"]').onclick = () => showRouting(r.id);
      },
      click: (r) => showRouting(r.id),
    },
    actions: [
      { label: "Delete", danger: true, confirm: (rs) => `Delete ${rs.length === 1 ? `“${rs[0].name}”` : `${rs.length} routings`}?`,
        run: async (rs) => {
          for (const r of rs) await invoke("routing_delete", { id: r.id }).catch(() => {});
          activity.note(`Deleted ${rs.length} routing${rs.length === 1 ? "" : "s"}`);
          refresh();
        } },
    ],
    empty: () => "No saved routings. Compute one in the Routing drawer and press Save.",
  });

  // ---------- the Trash and Undo an import: opened from the Library menu, in place of the lists ----------
  const pane = $("lib-trash-list").closest(".pane");
  const tabBar = pane.querySelector(".tabs");
  let lastTab = "marks";
  tabBar.addEventListener("click", () => { tabBar.style.display = ""; $("lib-shared").style.display = ""; });
  mountShared($("lib-shared")); // any tab (or opening from the chart) leaves them
  function showSub(name) {
    lastTab = tabBar.querySelector("button.on")?.dataset.tab ?? lastTab;
    // the tabs stay (they are the way back, with ‹ Back); the Trash and imports aren't filtered
    for (const b of tabBar.querySelectorAll("button")) b.classList.remove("on");
    $("lib-shared").style.display = "none";
    for (const t of pane.querySelectorAll(".tab")) t.hidden = t.dataset.tab !== name;
    ui.openTab("library", name); // the Library view shows it in place of the lists
  }
  for (const b of pane.querySelectorAll(".lib-back")) b.onclick = () => tabBar.querySelector(`button[data-tab="${lastTab}"]`)?.click();
  const when = (t) => stamp(t);
  const KINDS = { mark: ["mark", "marks"], route: ["route", "routes"], track: ["track", "tracks"], routing: ["routing", "routings"], barrier: ["barrier", "barriers"], trip: ["trip", "trips"], event: ["log event", "log events"] };
  const howMany = (n, k) => `${n.toLocaleString()} ${KINDS[k][n === 1 ? 0 : 1]}`;
  const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
  const byKind = (xs) => { const g = {}; for (const x of xs) (g[x.kind] ??= []).push(x.rid); return g; };
  const trashList = libList($("lib-trash-list"), {
    key: "trash",
    noun: ["thing", "things"],
    saved: false,
    searchPlaceholder: "Find in the Trash",
    search: (x, q) => x.name.toLowerCase().includes(q) || x.detail.toLowerCase().includes(q),
    sorts: [
      { key: "new", label: "Deleted last first", cmp: (a, b) => b.deleted_at - a.deleted_at },
      { key: "name", label: "By name", cmp: (a, b) => collate(a.name, b.name) },
    ],
    filters: [
      { key: "kind", label: "Kind", type: "choice", options: (xs) => countBy(xs, (x) => x.kind, (k) => cap(KINDS[k][1])), test: (x, v) => x.kind === v },
      // one deletion (a minute) is one choice: "the 1,240 marks I deleted on Tuesday"
      { key: "when", label: "Deleted", type: "choice", title: "Only what was deleted at one time",
        options: (xs) => countBy(xs, (x) => Math.floor(x.deleted_at / 60) * 60, (t) => when(t)).sort((a, b) => b[0] - a[0]),
        test: (x, v) => Math.floor(x.deleted_at / 60) * 60 === Number(v) },
    ],
    row: {
      render(x, el) {
        el.innerHTML = `<div class="main"><b></b><small></small></div><button data-act="restore" title="Bring it back">Restore</button>`;
        el.querySelector("b").textContent = x.name || `(unnamed ${KINDS[x.kind][0]})`;
        const detail = x.kind === "track" && Number(x.detail) ? fmt(Number(x.detail), true) : x.detail;
        el.querySelector("small").textContent = [cap(KINDS[x.kind][0]), detail, `deleted ${when(x.deleted_at)}`].filter(Boolean).join(" · ");
        el.querySelector('[data-act="restore"]').onclick = () => restore([x]);
      },
    },
    actions: [
      { label: "Restore", title: "Bring the selected things back", run: (xs) => restore(xs) },
      { label: "Delete for good", danger: true, title: "Delete the selected things for good: they can't be brought back",
        confirm: (xs) => `Delete ${xs.length.toLocaleString()} thing${xs.length === 1 ? "" : "s"} for good? They can't be brought back.`,
        run: async (xs) => {
          let n = 0;
          for (const [kind, ids] of Object.entries(byKind(xs))) n += await invoke("library_purge", { kind, ids }).catch(() => 0);
          activity.note(`Deleted ${n.toLocaleString()} thing${n === 1 ? "" : "s"} for good`);
          loadTrash();
        } },
    ],
    empty: () => "The Trash is empty.",
  });
  async function loadTrash() {
    let v = [];
    try { v = await invoke("library_trash"); } catch (e) { activity.start("Opening the Trash").fail(String(e)); }
    trashList.clearSelection();
    trashList.setItems(v.map((x) => ({ ...x, rid: x.id, id: `${x.kind}:${x.id}` })));
    const btn = $("trash-empty");
    btn.disabled = !v.length;
    btn.textContent = "Empty the Trash";
    btn.dataset.armed = "";
  }
  async function restore(xs) {
    const parts = [];
    for (const [kind, ids] of Object.entries(byKind(xs))) {
      try { parts.push(howMany(await invoke("library_restore", { kind, ids }), kind)); } catch (e) { activity.start("Restoring").fail(String(e)); }
    }
    activity.note(`Restored ${parts.join(", ")}`, { details: xs.some((x) => x.kind === "mark") ? ["Restored marks are not put back into routes they were taken out of."] : [] });
    loadTrash();
    refresh();
  }
  // emptying the Trash asks by changing the button: press it again within a few seconds
  $("trash-empty").onclick = async () => {
    const btn = $("trash-empty");
    if (!btn.dataset.armed) {
      btn.dataset.armed = "1";
      btn.textContent = "Delete everything for good? Press again";
      setTimeout(() => { if (btn.dataset.armed) { btn.dataset.armed = ""; btn.textContent = "Empty the Trash"; } }, 4000);
      return;
    }
    let n = 0;
    for (const kind of Object.keys(KINDS)) n += await invoke("library_purge", { kind, ids: [] }).catch(() => 0);
    activity.note(`The Trash is empty: ${n.toLocaleString()} thing${n === 1 ? "" : "s"} deleted for good`);
    loadTrash();
  };
  function openTrash() { showSub("trash"); loadTrash(); }

  async function openImports() {
    showSub("imports");
    const ul = $("lib-imports");
    ul.innerHTML = "";
    let list = [];
    try { list = await invoke("library_imports"); } catch (e) { activity.start("Imports").fail(String(e)); }
    if (!list.length) { ul.innerHTML = `<li class="wx-note">Nothing imported is in the library now (imports made before the library moved to its database in October 2026 can't be undone this way).</li>`; return; }
    const KIND = { gpx: "GPX", timezero: "TimeZero", library: "Merged library", kml: "KML", csv: "CSV" };
    for (const im of list) {
      const li = document.createElement("li");
      const what = [im.marks && howMany(im.marks, "mark"), im.routes && howMany(im.routes, "route"), im.tracks && howMany(im.tracks, "track"), im.barriers && howMany(im.barriers, "barrier")].filter(Boolean).join(", ");
      li.innerHTML = `<div class="main"><b></b><small></small></div><button class="warn">Undo</button>`;
      li.querySelector("b").textContent = im.file || "(no name)";
      li.querySelector("small").textContent = `${KIND[im.kind] ?? im.kind} · ${when(im.at)} · ${what}`;
      li.querySelector("button").onclick = () => {
        li.innerHTML = `<div class="main"><b></b><small></small></div><button class="on warn">Undo it</button><button>Keep</button>`;
        li.querySelector("b").textContent = `Take out ${what}?`;
        li.querySelector("small").textContent = `From ${im.file}. They go to the Trash for 30 days.`;
        const [ok, no] = li.querySelectorAll("button");
        no.onclick = openImports;
        ok.onclick = async () => {
          ok.disabled = true;
          try {
            const n = await invoke("library_undo_import", { id: im.id });
            const done = [n.marks && howMany(n.marks, "mark"), n.routes && howMany(n.routes, "route"), n.tracks && howMany(n.tracks, "track"), n.barriers && howMany(n.barriers, "barrier")].filter(Boolean).join(", ");
            activity.note(`Import of ${im.file} undone`, { details: [`${done || "Nothing"} moved to the Trash.`, "Library > Trash brings them back."] });
          } catch (e) { activity.start(`Undoing the import of ${im.file}`).fail(String(e)); }
          await refresh();
          openImports();
        };
      };
      ul.append(li);
    }
  }

  // ---------- the Library menu: which library, import, export, backups ----------
  const menu = $("lib-menu");
  let current = null;
  async function showName() {
    try { current = await invoke("library_current"); } catch { return; }
    $("lib-name").textContent = current.name === "library" ? "My library" : current.name;
    $("lib-menu-btn").title = `${current.path}\n(Library menu: new, open, merge, import, export, backups)`;
  }
  function closeMenu() { menu.hidden = true; $("lib-menu-btn").classList.remove("on"); }
  document.addEventListener("pointerdown", (e) => { if (!menu.hidden && !menu.contains(e.target) && !e.target.closest("#lib-menu-btn")) closeMenu(); });
  $("lib-menu-btn").onclick = async () => {
    if (!menu.hidden) { closeMenu(); return; }
    const out = await invoke("library_backup_to_info").catch(() => ({}));
    const item = (label, title, run, disabled = false) => {
      const b = document.createElement("button");
      b.textContent = label;
      b.title = title;
      b.disabled = disabled;
      b.onclick = () => { closeMenu(); run(); };
      menu.append(b);
    };
    const line = () => menu.append(document.createElement("hr"));
    const head = (t) => { const h = document.createElement("div"); h.className = "lib-menu-head"; h.textContent = t; menu.append(h); };
    menu.innerHTML = "";
    head(current ? `${current.name === "library" ? "My library" : current.name} · ${current.path}` : "Library");
    item("New library…", "Start an empty library (another boat, another fishery): the one in use stays as it is", newLibrary);
    item("Open library…", "Use another TweedPlot library (.gpkg): one shared from another boat, or for another fishery", openLibrary);
    for (const r of current?.recent ?? []) item(`   ${r.name}`, r.path, () => useLibrary(r.path, false));
    item("Unload a library…", "Take a library off this list (and off the chart, if shown alongside). Its file isn't deleted: Open library… brings it back", unloadLibrary);
    item("Save a copy as…", "A copy of the whole library as it is (to keep): the one in use stays in use. To give only some of it, use Export…", saveCopy);
    item("Merge from another library…", "Look into another library file and bring in what you choose of its marks, routes, tracks, trips, logs, routings, barriers and own soundings (matched as imports are)", mergeLibrary);
    line();
    item("Import…", "Marks, routes and tracks from GPX, TimeZero (.tzd, .TzBackup), Google Earth (KML, KMZ) or a spreadsheet (CSV)", importFile);
    item("Export…", "Choose what to write (marks, routes, tracks, trips, logs, routings, barriers, own soundings) into one library file, or the own soundings as XYZ", () => exportDialog(current));
    item("Export everything as GPX", "Every mark and route in one GPX file in the export folder", () => exportGpx("racenav library", [], [], "The library"));
    line();
    item("Libraries alongside…", "Show another library on the chart with this one, read-only (a mate's marks, another season's)", () => { showSub("overlays"); window.dispatchEvent(new Event("racenav-overlays-open")); });
    // a copy somewhere else: TweedPlot's own backups are on the same disk as the library
    const ago = out.last ? agoText(out.last) : "never";
    if (out.dir) item(`Back up to ${shortDir(out.dir)}`, `Copy the library to ${out.dir} now${out.reachable ? "" : " (it isn't there now: plug the USB stick in)"}. Last copied out: ${ago}`, () => backupTo(out.dir), !out.reachable);
    item(out.dir ? "Back up to another folder…" : "Back up to…", `Copy the whole library to a USB stick or another disk, dated, so it survives if this computer fails. Last copied out: ${ago}`, () => backupTo(null));
    item("Backups…", "TweedPlot's own daily copies of this library: use one", showBackups);
    item("Trash…", "Deleted marks, routes, tracks, routings and barriers are kept 30 days: bring them back, or delete them for good", openTrash);
    item("Undo an import…", "Take out again everything a GPX or TimeZero file (or a merge) brought in", openImports);
    menu.hidden = false;
    $("lib-menu-btn").classList.add("on");
  };
  async function useLibrary(path, isNew) {
    const name = path.split(/[\\/]/).pop().replace(/\.gpkg$/i, "");
    try {
      await invoke("library_use", { path, new: isNew });
      closeForm();
      markList.clearSelection();
      activity.note(`${isNew ? "New library" : "Library"} ${name} in use`, { details: [path] });
      await refresh();
    } catch (e) { activity.start(`${isNew ? "Making" : "Opening"} library ${name}`).fail(String(e)); }
  }
  /** Take a library off the list; its file stays on disk. The one in use: another opens in its place. */
  async function unloadLibrary() {
    if (!current) return;
    const nm = (n) => (n === "library" ? "My library" : n);
    const opts = [[current.path, `${nm(current.name)} (in use)`], ...(current.recent ?? []).map((r) => [r.path, nm(r.name)])];
    const v = await ask({
      title: "Unload a library",
      note: "It goes from TweedPlot's list of libraries, and from the chart if it is shown alongside. The file itself isn't deleted or changed: Library menu › Open library… brings it back. Unloading the one in use opens the one you used before it.",
      fields: [{ key: "path", label: "Library", type: "select", value: opts[opts.length > 1 ? 1 : 0][0], options: opts }],
      ok: "Unload",
    });
    if (!v) return;
    const name = v.path.split(/[\\/]/).pop().replace(/\.gpkg$/i, "");
    try {
      const now = await invoke("library_unload", { path: v.path });
      closeForm();
      markList.clearSelection();
      const inUse = now.split(/[\\/]/).pop().replace(/\.gpkg$/i, "");
      activity.note(`Library ${nm(name)} unloaded`, { details: [`The file is still at ${v.path}`, `In use: ${nm(inUse)}`] });
      await refresh();
    } catch (e) { activity.note(`Unloading ${nm(name)}: ${e}`); }
  }
  async function newLibrary() {
    const p = await invoke("library_pick_db", { save: true, title: "New library", suggest: "Tuna.gpkg" }).catch(() => null);
    if (p) useLibrary(p, true);
  }
  async function openLibrary() {
    let p = await invoke("library_pick_db", { save: false, title: "Open a library", suggest: null }).catch(() => null);
    if (p) p = await plainLibrary(p, true);
    if (p) useLibrary(p, false);
  }
  const agoText = (t) => { const d = Math.floor((Date.now() / 1000 - t) / 86400); return d <= 0 ? "today" : d === 1 ? "yesterday" : `${d} days ago`; };
  const shortDir = (d) => { const parts = d.split(/[\\/]/).filter(Boolean); return parts.length > 2 ? `…\\${parts.slice(-2).join("\\")}` : d; };
  async function backupTo(dir) {
    const job = activity.start("Backing up the library", { params: dir ?? "" });
    try {
      const p = await invoke("library_backup_to", { dir });
      if (!p) { job.done("Not backed up: no folder chosen."); return; }
      job.done("Done.", { details: [`Written to ${p}`, "Keep the stick somewhere other than the boat's computer. To use a copy: Library menu > Open library."] });
    } catch (e) { job.fail(String(e)); }
  }
  // a reminder, once a day, when the library hasn't been copied out for a week
  async function remindBackup() {
    let seen = "";
    try { seen = localStorage.getItem("racenav.backupReminder") || ""; } catch { /* ignore */ }
    const today = new Date().toDateString();
    if (seen === today || marks.length === 0) return;
    const out = await invoke("library_backup_to_info").catch(() => null);
    if (!out || (out.last && Date.now() / 1000 - out.last < 7 * 86400)) return;
    try { localStorage.setItem("racenav.backupReminder", today); } catch { /* ignore */ }
    activity.note(out.last ? `The library was last copied out ${agoText(out.last)}` : "The library hasn't been copied off this computer yet", { details: ["TweedPlot's own daily backups are on the same disk. Library menu > Back up to… puts a copy on a USB stick or another disk."] });
  }
  setTimeout(remindBackup, 20000);

  async function saveCopy() {
    const p = await invoke("library_pick_db", { save: true, title: "Save a copy of the library", suggest: `${current?.name ?? "library"} copy.gpkg` }).catch(() => null);
    if (!p) return;
    const job = activity.start("Saving a copy of the library", { params: p });
    try { await invoke("library_save_copy", { path: p }); job.done("Done.", { details: [`Written to ${p}`] }); } catch (e) { job.fail(String(e)); }
  }
  async function mergeLibrary() {
    let p = await invoke("library_pick_db", { save: false, title: "Merge from another library", suggest: null }).catch(() => null);
    if (p) p = await plainLibrary(p, false);
    if (!p) return;
    const pick = await chooseFromLibraryFile(p);
    if (!pick) return;
    if (pick.any && !(await previewMerge(p, pick.scope))) return;
    if (pick.any) {
      const name = p.split(/[\\/]/).pop();
      const job = activity.start(`Merging ${name} into this library`, { params: p, cancel: (id) => invoke("job_cancel", { job: id }) });
      try {
        const rep = await invoke("library_merge", { path: p, job: job.id, what: pick.scope });
        reportImport(job, rep); askAfterImport();
        await refresh();
      } catch (e) { job.fail(`Merging failed: ${e}`); }
    }
    if (pick.soundings) await importSoundings(p);
  }
  /** The preview before a merge (D6): what would come in and what is already here; true to go ahead. */
  async function previewMerge(p, scope) {
    const name = p.split(/[\\/]/).pop();
    let r;
    try { r = await invoke("library_merge_preview", { path: p, what: scope }); } catch (e) { activity.start(`Reading ${name}`).fail(String(e)); return false; }
    const n = (x) => x.toLocaleString();
    const list = (names, max = 8) => (names.length ? `: ${names.slice(0, max).join(", ")}${names.length > max ? ` and ${n(names.length - max)} more` : ""}` : "");
    const lines = [
      scope.marks || r.marks_added || r.marks_matched ? `Marks: ${n(r.marks_added)} new, ${n(r.marks_matched)} already here (the same name within about 55 m, or unnamed within 4 m)` : "",
      scope.routes ? `Routes: ${n(r.routes_added.length)} new${list(r.routes_added)}; ${n(r.routes_matched)} already here` : "",
      scope.tracks ? `Tracks: ${n(r.tracks_added.length)} new${list(r.tracks_added, 5)}${r.notes.find((x) => / tracks were already here$/.test(x)) ? `; ${r.notes.find((x) => / tracks were already here$/.test(x)).replace(" tracks were already here", "")} already here` : ""}` : "",
      scope.events ? `Log entries: ${n(r.events_added)} new` : "",
      scope.trips ? `Trips: ${n(r.trips_added)} new` : "",
      scope.routings ? `Routings: ${n(r.routings_added)} new` : "",
      scope.barriers ? `Barriers: ${n(r.barriers_added)} new` : "",
    ].filter(Boolean);
    const total = r.marks_added + r.routes_added.length + r.tracks_added.length + r.events_added + r.trips_added + r.routings_added + r.barriers_added;
    if (!total) { await ask({ title: `Nothing new in ${name}`, note: `Everything ticked is already in this library.\n${lines.join("\n")}`, cancel: "" }); return false; }
    const v = await ask({ title: `Merge ${name}?`, note: `This is what would come in. Nothing has changed yet; Undo an import can take the marks, routes, tracks, logs and barriers out again afterwards.\n\n${lines.join("\n")}`, ok: "Merge" });
    return !!v;
  }
  async function showBackups() {
    let list = [];
    try { list = await invoke("library_backups"); } catch { /* none */ }
    menu.innerHTML = "";
    const h = document.createElement("div");
    h.className = "lib-menu-head";
    h.textContent = list.length ? "Backups of this library (a copy is made each day TweedPlot starts; the last 7 days are kept, and one a week for 4 weeks before that). Using one copies it beside the library and opens the copy: the backup and the library stay as they are." : "No backups yet: one is made each day TweedPlot starts.";
    menu.append(h);
    const dir = await invoke("library_backup_dir", { open: false }).catch(() => "");
    if (dir) {
      const where = document.createElement("div");
      where.className = "lib-menu-head lib-backup-dir";
      where.textContent = `In ${dir}`;
      where.title = dir;
      const open = document.createElement("button");
      open.textContent = "Open the backups folder";
      open.title = "Show the backups in Explorer (to copy one to a USB stick, say)";
      open.onclick = () => { closeMenu(); invoke("library_backup_dir", { open: true }).catch((e) => activity.start("Opening the backups folder").fail(String(e))); };
      menu.append(where, open);
    }
    for (const b of list) {
      const btn = document.createElement("button");
      btn.textContent = `${b.day}  (${(b.bytes / 1e6).toFixed(0)} MB)`;
      btn.title = `Use this backup: ${b.path}`;
      btn.onclick = async () => {
        closeMenu();
        try {
          const p = await invoke("library_use_backup", { path: b.path });
          activity.note(`Backup of ${b.day} in use`, { details: [`Copied to ${p}`, "The library before is unchanged: open it again from the Library menu."] });
          await refresh();
        } catch (e) { activity.start("Using a backup").fail(String(e)); }
      };
      menu.append(btn);
    }
    menu.hidden = false;
  }

  // ---------- importing GPX and TimeZero (picked and read by the app itself: a TimeZero file can be gigabytes)
  function reportImport(job, rep) {
    const n = (k, one, many = `${one}s`) => `${k.toLocaleString()} ${k === 1 ? one : many}`;
    const parts = [
      rep.marks_added && `${n(rep.marks_added, "new mark")}`,
      rep.marks_matched && `${n(rep.marks_matched, "mark")} already here`,
      rep.routes_added.length && n(rep.routes_added.length, "new route"),
      rep.tracks_added?.length && n(rep.tracks_added.length, "new track"),
      rep.trips_added && n(rep.trips_added, "new trip"),
      rep.events_added && n(rep.events_added, "new log entry", "new log entries"),
      rep.routings_added && n(rep.routings_added, "new routing"),
      rep.barriers_added && n(rep.barriers_added, "new barrier"),
    ].filter(Boolean);
    const details = [
      ...(rep.routes_matched ? [`${n(rep.routes_matched, "route")} already here`] : []),
      ...(rep.routes_added.length && rep.routes_added.length <= 12 ? [`Routes: ${rep.routes_added.join(", ")}`] : []),
      ...(rep.notes || []).map((t) => t.charAt(0).toUpperCase() + t.slice(1)),
      ...(rep.not_imported || []).map((t) => `Not imported: ${t}`),
    ];
    job.done(parts.length ? parts.join(", ") + "." : "Nothing new: everything in it is already in the library.", { details, keep: !!rep.not_imported?.length });
    if (rep.tracks_added?.length) window.dispatchEvent(new CustomEvent("racenav-tracks-imported", { detail: rep.tracks_added }));
  }
  async function importFile() {
    const path = await invoke("library_pick_file").catch(() => null);
    if (!path) return;
    const name = path.split(/[\\/]/).pop();
    const job = activity.start(`Importing ${name}`, { params: path, cancel: (id) => invoke("job_cancel", { job: id }) });
    try {
      const rep = await invoke("library_import_path", { path, job: job.id });
      reportImport(job, rep); askAfterImport();
      await refresh();
    } catch (err) { job.fail(`Import failed: ${err}`); }
  }
  window.addEventListener("racenav-import", importFile);

  // looked up by id, and how many routes use each mark, worked out once per refresh
  // rather than for every mark on every redraw (a fisher's library runs to tens of thousands)
  let ids = new Map(), usedBy = new Map();
  function index() {
    ids = new Map(marks.map((m) => [m.id, m]));
    usedBy = new Map();
    for (const r of routes) {
      for (const id of new Set([r.start_mark, ...r.marks.map((x) => x.mark)].filter(Boolean))) usedBy.set(id, (usedBy.get(id) || 0) + 1);
    }
  }
  const byId = (id) => ids.get(id);

  onTrips(() => markList.refresh());
  refresh();
  return {
    refresh,
    /** Show one of the Library's own views in place of the lists: "trash", "imports", "overlays". */
    showSub: (name) => showSub(name),
    /** The marks made during a trip. */
    inTrip: (trip) => marks.filter((m) => markInTrip(m, trip)),
    marks: () => marks,
    byId,
    // for the Library view (libview.js)
    /** The folders and groups, with each group's mark count. */
    groups: () => groups,
    /** Show or hide folders (ids), and everything below each, on the chart. */
    showGroups: (ids, shown) => showGroups(ids, shown),
    /** Show only these folders (ids), with what is inside them; hide the rest. */
    showOnly: (ids) => showOnly(ids),
    /** "Fishing › 2026 › Tuna". */
    groupPath: (g) => groupPath(g),
    /** In a locked group (or a locked folder above it). */
    isLocked: (m) => isLocked(m),
    /** Used by a saved route. */
    inRoute: (m) => inRoute(m),
    /** Ask before deleting marks routes use (true: go on). how: "delete" or "trash". */
    checkRouteUse: (ms, how) => checkRouteUse(ms, how),
    /** A type's picture (or one of the mark styles'), and its name in the Type list. */
    kindIcon: (k, colour) => kindIcon(k, colour),
    kindLabel: (k) => KIND_LABEL()[k],
    /** The full Type list (styles: the twenty mark styles first). */
    kindSelect: (styles = false) => kindSelect(styles),
    attach(r, x) { route = r; routing = x; routeList.redraw(); },
    onChange: (f) => listeners.push(f),
    /** Library marks drawn under the route's own (hide the ones the route shows). */
    hide(list) {
      const next = new Set(list);
      if (next.size === hidden.size && [...next].every((id) => hidden.has(id))) return;
      hidden = next; draw();
    },
    /** Open a mark in the Library: its row (search and filters cleared if they hide it) and its editor. */
    openMark(id) {
      const m = byId(id);
      if (!m) return;
      ui.openTab("library", "marks");
      editMark(m);
      if (!markList.highlight(id)) { markList.clearFilters(); markList.highlight(id); }
    },
    /** A saved route's name. */
    routeName: (id) => routes.find((r) => r.id === id)?.name,
    /** Open a saved route's row in the Library. */
    openRoute(id) {
      ui.openTab("library", "routes");
      if (!routeList.highlight(id)) { routeList.clearFilters(); routeList.highlight(id); }
    },
    /** The library mark under a map point, if any. */
    markAt(point) {
      if (!prefs.show) return null;
      const f = map.queryRenderedFeatures([[point.x - 6, point.y - 6], [point.x + 6, point.y + 6]], { layers: ["lib-marks"] })[0];
      return f ? byId(f.properties.id) : null;
    },
    /** New library mark at a position (right-click menu), or at the boat or chart centre: the editor, saved on Add mark. */
    newMarkAt(p) { newMark(p); },
    /** The Add mark dialogue. */
    newMark: () => newMark(),
    /** Marks another module draws itself (not drawn here). */
    exclude(ids) {
      // only when it changes: redrawing every mark (tens of thousands) each second never lets the chart catch up
      if (ids.length === excluded.size && ids.every((id) => excluded.has(id))) return;
      excluded = new Set(ids); draw();
    },
    /** What a click on an anchor mark does (anchor.js). */
    onAnchorClick(f) { onAnchorClick = f; },
  };
}

/** A library file ready to open: a protected one (.tplib) is unlocked with its passphrase
 *  first (asked for; `keep` puts the unlocked copy beside it, to use as a library). Null if
 *  the passphrase isn't given. */
export async function plainLibrary(path, keep) {
  const protectedFile = /\.tplib$/i.test(path) || (await invoke("library_is_protected", { path }).catch(() => false));
  if (!protectedFile) return path;
  const name = path.split(/[\\/]/).pop();
  for (let i = 0; i < 6; i++) {
    const pass = await askPassphrase(name, i > 0);
    if (pass == null) return null;
    try { return await invoke("library_unlock", { path, passphrase: pass, keep }); } catch (e) {
      if (!/passphrase/i.test(String(e))) { activity.start(`Unlocking ${name}`).fail(String(e)); return null; }
    }
  }
  return null;
}

/** Write chosen marks, routes (with their marks) and tracks as a library file of their own
 *  (to give another boat, or keep a fishery apart), with or without notes, and protected
 *  with a passphrase if wanted. The library in use is unchanged. */
export async function exportLibraryFile({ marks = [], routes = [], tracks = [], events = [] }, what, suggest = "Part of the library") {
  const o = await ask({
    title: `Write ${what} as a library file`,
    note: "To give another boat, or keep apart. They open it with Library > Open library, merge it, or show it alongside theirs.",
    fields: [
      { key: "notes", label: "Include notes", type: "checkbox", value: true, title: "Untick to leave out the notes (catch details and so on)" },
      { key: "protect", label: "Protect it with a passphrase", type: "checkbox", value: false, title: "Without the passphrase the file can't be opened or read" },
      { key: "pass", label: "Passphrase (at least 6 characters)", type: "password", showIf: "protect" },
      { key: "pass2", label: "The passphrase again", type: "password", showIf: "protect" },
    ],
    ok: "Choose where…",
    check: (v) => (!v.protect ? "" : v.pass.length < 6 ? "The passphrase must be at least 6 characters." : v.pass !== v.pass2 ? "The two passphrases aren't the same." : ""),
  });
  if (!o) return;
  const p = await invoke("library_pick_db", { save: true, protected: o.protect, title: `Write ${what} as a ${o.protect ? "protected " : ""}library file`, suggest: `${suggest.replace(/[\\/:*?"<>|]/g, " ").trim()}.${o.protect ? "tplib" : "gpkg"}` }).catch(() => null);
  if (!p) return;
  const job = activity.start(`Writing ${what} as a library file`, { params: p });
  try {
    const n = await invoke("library_export", { path: p, marks, routes, tracks, events, notes: o.notes, passphrase: o.protect ? o.pass : null });
    const N = (k, one) => k && `${k.toLocaleString()} ${one}${k === 1 ? "" : "s"}`;
    job.done(`${[N(n.marks, "mark"), N(n.routes, "route"), N(n.tracks, "track")].filter(Boolean).join(", ") || "Nothing"} written.`,
      { details: [`Written to ${p}`, ...(o.notes ? [] : ["Notes left out."]), ...(o.protect ? ["Protected: it needs the passphrase to open. Give the passphrase separately (not in the same email)."] : []), "Open it with Library > Open library, merge it into another library, or show it alongside."] });
  } catch (e) { job.fail(String(e)); }
}

/** Mark name labels drawn on demand: "lbl:<name>". */
export function labelImage(id) {
  if (!id.startsWith("lbl:")) return null;
  const text = id.slice(4);
  if (!text) return null;
  const c = document.createElement("canvas");
  const g = c.getContext("2d");
  const font = `600 22px "Segoe UI", system-ui, sans-serif`;
  g.font = font;
  const w = Math.ceil(g.measureText(text).width) + 12;
  c.width = w; c.height = 30;
  g.font = font;
  g.textBaseline = "middle";
  g.lineWidth = 6.5; g.strokeStyle = "rgba(255,255,255,0.95)"; g.lineJoin = "round";
  g.strokeText(text, 6, 15);
  g.fillStyle = "#1d2a33";
  g.fillText(text, 6, 15);
  return g.getImageData(0, 0, c.width, c.height);
}

export function ddm(deg, pos, neg) {
  if (pos === "E" && Number.isFinite(deg)) deg = ((((deg + 180) % 360) + 360) % 360) - 180; // map past ±180
  const h = deg >= 0 ? pos : neg;
  const a = Math.abs(deg);
  let d = Math.floor(a);
  let m = (a - d) * 60;
  if (m >= 59.9995) { d += 1; m = 0; }
  return `${d}°${m.toFixed(3).padStart(6, "0")}'${h}`;
}

/**
 * Coordinates as people type them: "36 50.12 S", "36°50.12'S", "-36.8353",
 * "36 50 07 S" (d m s). `hemis` is "NS" or "EW".
 */
export function parseCoord(s, hemis) {
  let t = s.trim().toUpperCase();
  if (!t) return null;
  let sign = 1;
  const h = t.match(/[NSEW]/);
  if (h) {
    if (!hemis.includes(h[0])) return null;
    if (h[0] === "S" || h[0] === "W") sign = -1;
    t = t.replace(/[NSEW]/g, " ");
  }
  if (t.trim().startsWith("-")) { sign = -sign; t = t.replace("-", " "); }
  const nums = t.replace(/[°'"′″,]/g, " ").trim().split(/\s+/).filter(Boolean).map(Number);
  if (!nums.length || nums.some((n) => !Number.isFinite(n))) return null;
  const [d, m = 0, sec = 0] = nums;
  if (m < 0 || m >= 60 || sec < 0 || sec >= 60) return null;
  return sign * (Math.abs(d) + m / 60 + sec / 3600);
}
