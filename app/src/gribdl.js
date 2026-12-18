// GRIB download (Weather drawer > Download): model, parameters, area (drawn on
// the chart, the chart view, or round the course), forecast length and step.
// The Rust side finds the newest complete run on NOAA NOMADS, downloads it cut
// to the area, and the file is loaded as soon as it is written.
import { SAILDOCS, SD_MODELS, SD_PARAM_NAMES, saildocsRequest, saildocsBytes } from "./saildocs.js";
import { invoke } from "@tauri-apps/api/core";
import { ask } from "./ask.js";
import * as activity from "./activity.js";
import { listen } from "@tauri-apps/api/event";
import { FRONTS_DAYS, withFrontsDays } from "./weather.js";

const KEY = "racenav.gribdl";
const DEFAULTS = { model: "gfs0p25", params: { gfs: ["wind", "gust", "mslp"], wave: ["waves", "period"], mur_sst: ["sst"], hycom_espc: ["sst", "sss", "current"],
  himawari: ["skin"], chl_viirs: ["chl"], ice_asi: ["ice"], acspo_sst: ["sst"], blended_sst: ["sst", "sst_err"],
    cmems_phy: ["sst", "current"], cmems_bgc: ["chl", "phyc"], cmems_chl: ["chl"], cmems_chl300: ["chl"], crw_mhw: ["mhw", "ssta"] },
  area: null, days: 7, every: 3, depth: 50, frontsDays: 5, himHours: 12, himEvery: 1 };
const OCEAN = ["mur_sst", "acspo_sst", "blended_sst", "hycom_espc", "cmems_phy", "cmems_bgc", "cmems_chl", "cmems_chl300", "himawari", "chl_viirs", "crw_mhw", "ice_asi"];
// daily satellite analyses: "the latest N days", no step
const DAILY = ["mur_sst", "acspo_sst", "blended_sst", "chl_viirs", "ice_asi", "cmems_chl", "cmems_chl300", "crw_mhw"];
// Copernicus Marine: read from its cloud store, a whole chunk at a time, so the download is larger than the file
const CMEMS = ["cmems_phy", "cmems_bgc", "cmems_chl", "cmems_chl300"];
/** Which saved parameter list a model uses. */
const paramKey = (id) => (OCEAN.includes(id) ? id : id.includes("wave") ? "wave" : "gfs");

export function setupGribDownload(map, { weather, course, account }) {
  const $ = (id) => document.getElementById(id);
  // TweedsMarine data: which downloads come with the subscription (through data.tweedsmarine.nz)
  let SUB = new Set();
  const needsSub = (req) => SUB.has(req.model) || (req.model === "hycom_espc" && req.params.some((p) => p !== "sst"));
  // free downloads TweedsMarine data cuts for anyone (no account), else fetched direct
  let FREE = new Set();
  const servedFree = (req) => FREE.has(req.model) && !needsSub(req);
  const goAccount = () => {
    document.querySelector('#rail button[data-pane="settings"], button[data-pane="settings"]')?.click();
    requestAnimationFrame(() => document.querySelector('.pane[data-pane="settings"] .tabs button[data-tab="account"]')?.click());
  };
  let prefs = structuredClone(DEFAULTS);
  try { Object.assign(prefs, JSON.parse(localStorage.getItem(KEY) || "{}")); } catch { /* ignore */ }
  prefs.params = { ...DEFAULTS.params, ...prefs.params };
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(prefs)); } catch { /* ignore */ } };
  let models = [];
  const status = (t, kind = "") => { const el = $("dl-status"); el.textContent = t; el.className = `wx-note ${kind}`; };
  let sdReady = false; // the Saildocs request is set up (end of this function)
  const model = () => models.find((m) => m.id === prefs.model) ?? models[0];

  // ---------- the area on the chart ----------------------------------------------------------
  const empty = { type: "FeatureCollection", features: [] };
  map.addSource("dl-area", { type: "geojson", data: empty });
  map.addLayer({ id: "dl-area-fill", type: "fill", source: "dl-area", paint: { "fill-color": "#0b5cad", "fill-opacity": 0.06 } });
  map.addLayer({ id: "dl-area-line", type: "line", source: "dl-area", paint: { "line-color": "#0b5cad", "line-width": 2, "line-dasharray": [4, 2] } });
  function showArea() {
    const a = prefs.area;
    const open = $("dl-box").open && $("dl-box").getClientRects().length > 0;
    map.getSource("dl-area").setData(a && open ? { type: "Feature", properties: {}, geometry: { type: "Polygon",
      coordinates: [[[a[0], a[1]], [a[2], a[1]], [a[2], a[3]], [a[0], a[3]], [a[0], a[1]]]] } } : empty);
    for (const [id, i] of [["dl-w", 0], ["dl-s", 1], ["dl-e", 2], ["dl-n", 3]]) $(id).value = a ? String(+a[i].toFixed(2)) : "";
    if (sdReady) sdUpdate();
  }
  function setArea(a) {
    if (!a) return;
    // tidy: whole tenths, south < north, and east after west (may pass 180 to cross the date line)
    let [w, s, e, n] = a.map((x) => Math.round(x * 10) / 10);
    if (s > n) [s, n] = [n, s];
    s = Math.max(-90, s); n = Math.min(90, n);
    if (e <= w) e += 360;
    prefs.area = [w, s, e, n];
    save();
    showArea();
    estimate();
  }
  $("dl-view").onclick = () => {
    const b = map.getBounds();
    setArea([b.getWest(), b.getSouth(), b.getEast(), b.getNorth()]);
  };
  $("dl-course").onclick = () => {
    const c = course.get();
    const pts = [c.start, ...c.marks.map((m) => [m.lon, m.lat])].filter(Boolean);
    if (!pts.length) { status("Set a route first (Route drawer).", "warn"); return; }
    // keep longitudes continuous so a course across the date line gives a small box
    const lons = [];
    for (const p of pts) { let x = p[0]; if (lons.length) { while (x - lons.at(-1) > 180) x -= 360; while (x - lons.at(-1) < -180) x += 360; } lons.push(x); }
    const lats = pts.map((p) => p[1]);
    const span = Math.max(Math.max(...lons) - Math.min(...lons), Math.max(...lats) - Math.min(...lats));
    const m = Math.max(1, Math.min(10, span * 0.3));
    setArea([Math.min(...lons) - m, Math.min(...lats) - m, Math.max(...lons) + m, Math.max(...lats) + m]);
    fitArea();
  };
  for (const id of ["dl-w", "dl-s", "dl-e", "dl-n"]) {
    $(id).onchange = () => {
      const v = ["dl-w", "dl-s", "dl-e", "dl-n"].map((k) => parseFloat($(k).value));
      if (v.every(Number.isFinite)) setArea(v); else status("Type the four edges in degrees (south and west negative).", "warn");
    };
  }
  // draw: drag a rectangle
  let drawing = false, from = null;
  $("dl-draw").onclick = () => {
    drawing = !drawing;
    $("dl-draw").classList.toggle("armed", drawing);
    map.getCanvas().style.cursor = drawing ? "crosshair" : "";
    map.getContainer().classList.toggle("drawing", drawing);
    if (drawing) { map.dragPan.disable(); status("Drag a rectangle on the chart."); } else map.dragPan.enable();
  };
  function updateAreaVisibility() {
    showArea();
    if (drawing && (!$("dl-box").open || !$("dl-box").getClientRects().length)) {
      $("dl-draw").click();
      from = null;
      to = null;
      status("Area drawing cancelled because the download controls were closed.", "warn");
    }
  }
  $("dl-box").addEventListener("toggle", updateAreaVisibility);
  new MutationObserver(updateAreaVisibility).observe($("drawer"), { attributes: true, attributeFilter: ["hidden"] });
  window.addEventListener("racenav-layout", updateAreaVisibility);
  map.on("mousedown", (e) => { if (drawing) { from = e.lngLat; e.preventDefault(); } });
  let to = null;
  map.on("mousemove", (e) => {
    if (!drawing || !from) return;
    to = e.lngLat;
    prefs.area = [Math.min(from.lng, to.lng), Math.min(from.lat, to.lat), Math.max(from.lng, to.lng), Math.max(from.lat, to.lat)];
    showArea();
  });
  // finish on mouse up anywhere (it may be released over a panel)
  window.addEventListener("mouseup", () => {
    if (!drawing || !from || !to) return;
    const a = [Math.min(from.lng, to.lng), Math.min(from.lat, to.lat), Math.max(from.lng, to.lng), Math.max(from.lat, to.lat)];
    to = null;
    from = null;
    drawing = false;
    $("dl-draw").classList.remove("armed");
    map.getCanvas().style.cursor = "";
    map.getContainer().classList.remove("drawing");
    map.dragPan.enable();
    if (a[2] - a[0] < 0.2 || a[3] - a[1] < 0.2) { status("That area is too small: drag a larger rectangle.", "warn"); showArea(); return; }
    setArea(a);
    status("");
  });
  function fitArea() {
    const a = prefs.area;
    if (a) map.fitBounds([[a[0], a[1]], [a[2], a[3]]], { padding: { top: 60, bottom: 80, left: 440, right: 80 }, duration: 500 });
  }

  // ---------- model, parameters, time ----------------------------------------------------------
  function renderParams() {
    const m = model();
    const key = paramKey(m.id);
    const mur = DAILY.includes(m.id), hycom = m.id === "hycom_espc", him = m.id === "himawari";
    const box = $("dl-params");
    box.innerHTML = "";
    for (const p of m.params) {
      const lab = document.createElement("label");
      lab.innerHTML = `<input type="checkbox"> <span></span>`;
      lab.querySelector("span").textContent = p.name;
      const cb = lab.querySelector("input");
      cb.checked = prefs.params[key].includes(p.id);
      cb.onchange = () => {
        const s = new Set(prefs.params[key]);
        if (cb.checked) s.add(p.id); else s.delete(p.id);
        prefs.params[key] = [...s];
        save(); estimate(); showDepth();
      };
      box.append(lab);
    }
    const days = $("dl-days");
    days.innerHTML = "";
    // MUR: how many of the latest daily analyses; the others: forecast length
    days.previousElementSibling.textContent = him ? "Hours back" : mur ? "Days of analyses" : "Forecast length";
    if (him) {
      // Himawari: the last N hours (values in hours)
      for (const h of [3, 6, 12, 24, 48, 72]) days.append(new Option(`last ${h} hours`, String(h)));
      days.value = String(prefs.himHours ?? 12);
    } else {
      for (const d of (mur ? [1, 2, 3, 5, 7, 14] : [1, 2, 3, 5, 7, 8, 10, 12, 15, 16])) if (d * 24 <= m.max_hours) days.append(new Option(mur ? `last ${d} day${d > 1 ? "s" : ""}` : `${d} day${d > 1 ? "s" : ""}`, String(d)));
      days.value = String(Math.min(mur ? Math.min(prefs.days, 3) : prefs.days, 16));
    }
    if (!days.value) days.value = days.options[days.options.length - 1]?.value ?? "1";
    $("dl-every-row").hidden = mur;
    $("dl-depth").value = String(prefs.depth ?? 50);
    showDepth();
    void hycom;
    const ev = $("dl-every");
    ev.innerHTML = "";
    const fine = m.steps[0][1];
    for (const h of (him ? [1, 2, 3, 6] : [1, 3, 6, 12, 24])) if (h >= fine) ev.append(new Option(h === 1 ? "1 hour" : `${h} hours`, String(h)));
    ev.value = String(him ? prefs.himEvery ?? 1 : Math.max(prefs.every, fine));
    if (!ev.value) ev.value = String(fine);
  }
  function showDepth() {
    const m = model();
    $("dl-depth-row").hidden = !(["hycom_espc", "cmems_phy"].includes(m?.id) && prefs.params[m.id].includes("depth"));
    $("dl-fronts-row").hidden = !(m?.id === "cmems_phy" && prefs.params[m.id].includes("fronts"));
    $("dl-fronts-days").value = String(FRONTS_DAYS.includes(prefs.frontsDays) ? prefs.frontsDays : 5);
  }
  $("dl-depth").onchange = (e) => { prefs.depth = Number(e.target.value); save(); };
  $("dl-fronts-days").onchange = (e) => { prefs.frontsDays = Number(e.target.value); save(); estimate(); };
  function request() {
    const m = model();
    const key = paramKey(m.id);
    const him = m.id === "himawari";
    return { model: m.id, area: prefs.area, params: withFrontsDays(m.id, prefs.params[key], prefs.frontsDays), hours: Number($("dl-days").value) * (him ? 1 : 24),
      every: DAILY.includes(m.id) ? 24 : Number($("dl-every").value), depth: Number($("dl-depth").value) || 50 };
  }
  // a subscription request whose file is over what TweedsMarine data sends in one download: the
  // sentence saying so (Download shows it instead of asking the server, which would refuse)
  let tooBig = null;
  // the request a failed download was for: its failure line goes once the request is changed
  let failedFor = null;
  const sizeText = (b) => { const mb = b / 1e6; return mb < 1 ? `${Math.max(1, Math.round(b / 1000))} kB` : `${mb.toFixed(mb < 10 ? 1 : 0)} MB`; };
  /** What brings a file under `max` bytes: the first longer step, else the first shorter forecast, that fits. */
  async function fitHint(req, max) {
    const every = [...$("dl-every").options].map((o) => Number(o.value)).filter((h) => h > req.every);
    for (const h of DAILY.includes(req.model) ? [] : every) {
      const r = await invoke("gribdl_estimate", { req: { ...req, every: h } }).catch(() => null);
      if (r && r.bytes <= max) return `a ${h}-hour step (about ${sizeText(r.bytes)}) brings it under; so do fewer days, fewer fields or a smaller area`;
    }
    const per = req.model === "himawari" ? 1 : 24;
    const days = [...$("dl-days").options].map((o) => Number(o.value)).filter((d) => d * per < req.hours).sort((a, b) => b - a);
    for (const d of days) {
      const r = await invoke("gribdl_estimate", { req: { ...req, hours: d * per } }).catch(() => null);
      if (r && r.bytes <= max) return `${d} ${per === 1 ? "hour" : "day"}${d === 1 ? "" : "s"} (about ${sizeText(r.bytes)}) brings it under; so do a longer step, fewer fields or a smaller area`;
    }
    return "choose a smaller area or fewer fields";
  }
  async function estimate() {
    if (!models.length) return;
    tooBig = null;
    $("dl-size").classList.remove("warn");
    // a failure line is about the request that failed: it goes when the request changes
    if (failedFor && !job && failedFor !== JSON.stringify(request())) { failedFor = null; showSource(); }
    if (!prefs.area) { $("dl-size").textContent = "Choose an area: draw it, use the chart view or the course."; return; }
    try {
      const r = await invoke("gribdl_estimate", { req: request() });
      const size = sizeText;
      const ecmwf = request().model.startsWith("ecmwf") || request().model === "aigfs0p25";
      const mur = DAILY.includes(request().model);
      const hycom = request().model === "hycom_espc";
      const him = request().model === "himawari";
      const reqs = Math.ceil(Number($("dl-days").value)) * (request().params.filter((p) => p !== "depth").length ? 1 : 0) + (request().params.includes("depth") ? Math.ceil(Number($("dl-days").value)) : 0);
      const hrs = Math.floor(request().hours / request().every);
      // satellite sea temperature: full resolution, or every kth point when the area and length are large
      const km = (d) => { const k = d * 111.2; return k < 1.95 ? `${k.toFixed(1)} km` : `${Math.round(k)} km`; };
      const res = r.step
        ? r.step.k <= 1
          ? ` · full resolution (${km(r.step.res)})`
          : ` · every ${r.step.k === 2 ? "2nd" : r.step.k === 3 ? "3rd" : `${r.step.k}th`} point (${km(r.step.res * r.step.k)}): a smaller area${mur ? " or fewer days" : " or fewer hours"} gives full resolution (${km(r.step.res)})`
        : "";
      const cm = CMEMS.includes(request().model);
      if (needsSub(request()) && r.server_max && r.bytes > r.server_max) {
        const req = request();
        const mb = Math.round(r.server_max / 1e6);
        const hint = await fitHint(req, r.server_max);
        if (JSON.stringify(req) !== JSON.stringify(request())) return; // changed while working it out
        tooBig = `This file would be about ${size(r.bytes)}, more than the ${mb} MB TweedsMarine data sends in one download: ${hint}.`;
        $("dl-size").textContent = tooBig;
        $("dl-size").classList.add("warn");
        return;
      }
      if (needsSub(request())) {
        // the server does the big download; only the cut file comes here
        $("dl-size").textContent = `File about ${size(r.bytes)}, from TweedsMarine data (fetched and cut to the area on its server, so only the file comes down)` +
          (mur ? ` · the latest ${Number($("dl-days").value)} daily map${Number($("dl-days").value) > 1 ? "s" : ""}` : ` · ${r.steps} times to +${r.last} h`) + res;
        return;
      }
      if (servedFree(request()) && !him) {
        $("dl-size").textContent = r.server_max && r.bytes > r.server_max
          ? `File about ${size(r.bytes)}: more than the ${Math.round(r.server_max / 1e6)} MB TweedsMarine data cuts in one download, so about ${size(r.download)} comes direct · ${r.steps} times to +${r.last} h`
          : `File about ${size(r.bytes)}, cut to the area by TweedsMarine data (free, no account)` +
            (r.download > r.bytes * 2 ? `; if its server can't, about ${size(r.download)} comes direct` : "") + ` · ${r.steps} times to +${r.last} h`;
        return;
      }
      $("dl-size").textContent = cm
        ? `File about ${size(r.bytes)}; downloads about ${size(r.download)} · ` + (mur ? `the latest ${Number($("dl-days").value)} daily map${Number($("dl-days").value) > 1 ? "s" : ""}` : `${r.steps} times to +${r.last} h`) +
          (r.download > 100e6 ? " · a big download: a smaller area, a longer step or fewer days cuts it" : "")
        : him
        ? `About ${size(r.bytes)} if clear${res} · up to ${hrs} hourly view${hrs === 1 ? "" : "s"} (one request each; under cloud there is no value, and each hour keeps the last clear value seen)`
        : hycom
        ? `About ${size(r.bytes)} · ${r.steps} times to +${r.last} h · ${reqs} request${reqs === 1 ? "" : "s"} (one a day; HYCOM's server takes from a few seconds to a minute or two for each)`
        : mur
        ? `About ${size(r.bytes)} · the latest ${Number($("dl-days").value)} daily analys${Number($("dl-days").value) > 1 ? "es" : "is"}${res}`
        : ecmwf
        ? `File about ${size(r.bytes)}; downloads about ${size(r.download)} (${request().model === "aigfs0p25" ? "NOAA" : "ECMWF"} publishes whole-globe fields, cut to the area here) · ${r.steps} forecast times to +${r.last} h` +
          (r.last > 144 && request().model.startsWith("ecmwf") && !request().model.includes("aifs") ? " · only the 00Z and 12Z runs go past 144 h" : "")
        : `About ${size(r.bytes)} · ${r.steps} forecast times to +${r.last} h`;
    } catch (e) { $("dl-size").textContent = String(e); }
  }
  const SOURCE_NOTE = {
    gfs: "Source: NOAA National Centers for Environmental Prediction (NOMADS: GFS, GFS-Wave; US Government data), cut to the area on the server. The newest complete run is used.",
    aigfs0p25: "Source: NOAA AIGFS (the AI version of GFS, run by NCEP; US Government data), from NOMADS: 0.25°, 6-hourly to 16 days, four runs a day. Wind, pressure and air temperature only (no gusts or waves). NOAA publishes whole-globe fields, so each is fetched and cut to the area here. An AI model: compare it with GFS and ECMWF (Compare GRIBs, Verify runs) before trusting it in your area. The newest complete run is used.",
    ecmwf: "Source: ECMWF open data (CC BY 4.0, © ECMWF), from data.ecmwf.int or its AWS mirror. The free 0.1° IFS (~9 km) data arrives about two hours after the 0.25° products; ECMWF does not document the surface currents as tidal-stream predictions. The newest complete run is used.",
    mur_sst: "Source: NASA JPL MUR SST (free to use and share; please acknowledge NASA JPL / PO.DAAC) via NOAA CoastWatch ERDDAP: a daily 1 km analysis from all the satellites, without cloud gaps, usually a day or two old. Shown until four days after its date.",
    acspo_sst: "Source: NOAA ACSPO L3S-LEO (NOAA STAR / CoastWatch, GHRSST: free and open): each day's clear-sky sea temperature from all the polar-orbiting satellites (VIIRS on S-NPP, NOAA-20 and NOAA-21; AVHRR on MetOp), gridded at 0.02° (about 2 km), best-quality pixels only. Real observations, so fronts are sharp, but there are gaps where it was cloudy all day. Usually a day old. Shown until four days after its date. An area across 180° is fine.",
    blended_sst: "Source: NOAA Geo-Polar Blended analysis (NOAA OSPO / CoastWatch, GHRSST: free and open): a daily gap-free night-time (foundation) sea temperature at 0.05° (about 5 km) from the geostationary satellites (Himawari-9 over NZ) and the polar orbiters, with the estimated error of every cell (Sea temp error) so you can see where it is sure and where it is filling in under cloud. Usually two days old. Shown until four days after its date. An area across 180° is fine.",
    himawari: "Source: Himawari-9 (JMA) AHI, processed by NOAA STAR (ACSPO L3C, GHRSST: free and open) via NOAA CoastWatch: hourly, about 2 km, clear sky only (best-quality pixels), two or three hours after the hour. Cloud leaves gaps; each hour keeps the last clear value seen in the hours downloaded.",
    chl_viirs: "Source: NOAA CoastWatch chlorophyll-a from the VIIRS satellites (S-NPP, NOAA-20), gap-filled (DINEOF), daily at about 9 km (free to use and share). Near real time, about three days old. Shown until six days after its date.",
    ice_asi: "Source: University of Bremen, sea ice concentration from the AMSR2 satellite radiometer (JAXA GCOM-W), ASI algorithm (Spreen, Kaleschke and Heygster 2008): daily, 3.125 km, through cloud and darkness; no warranty. Polar seas only (south of 45°S or north of 45°N); an area across 180° is fine. A day's grid is on the server early the next day (UTC). A microwave view: it misses icebergs, bergy bits and growlers, and is least reliable near coasts and in thin or melting ice. Shown until three days after its date.",
    cmems_phy: "Source: E.U. Copernicus Marine Service Information (Mercator Ocean global analysis and forecast, 1/12°, about 9 km; free and open): from the latest analysis out to 10 days. Sea temperature, salinity and currents 6-hourly; the total surface current (ocean circulation plus tides plus wave drift) hourly; mixed layer depth, sea height and the seabed temperature as daily means. Read from Copernicus Marine's cloud store a block at a time (no account needed), so the download is several times the file: use a longer step for a large area. An area across 180° is fine.",
    cmems_bgc: "Source: E.U. Copernicus Marine Service Information (Mercator Ocean global biogeochemistry analysis and forecast, 1/4°, about 28 km; free and open): daily means at the surface from the latest analysis out to 10 days: chlorophyll-a and phytoplankton (where the food chain starts), zooplankton (the next step up, food for baitfish), net primary production, dissolved oxygen and pH. A model, so smoother than the satellite pictures but never clouded over. An area across 180° is fine.",
    cmems_chl: "Source: E.U. Copernicus Marine Service Information (GlobColour, ACRI-ST: ocean colour from all the satellites, gap-filled; free and open): daily chlorophyll-a at 4 km, a day or two old. Shown until six days after its date. An area across 180° is fine.",
    cmems_chl300: "Source: E.U. Copernicus Marine Service Information (GlobColour L3, ACRI-ST; contains modified Copernicus Sentinel data; free and open): chlorophyll-a and the water's reflectance from the Sentinel-3 OLCI satellites at 300 m, one map a day from that day's clear passes, about two days old. From the reflectance TweedPlot works out the water clarity (how deep daylight reaches, NASA's KD2 method) and the sea's true colour. Not gap-filled: TweedPlot builds one picture from the days you ask for, each spot taking its newest clear reading, and the cursor read-out says which day it was seen. Blank where every day was cloudy. Coastal water only: Copernicus makes the 300 m maps for a strip about 200 km (110 NM) out from the coast, so further offshore there is nothing (use the 4 km Copernicus chlorophyll there). Shown until six days after its newest day.",
    crw_mhw: "Source: NOAA Coral Reef Watch (free to use and share; please credit NOAA Coral Reef Watch), daily at 0.05° (about 5 km) from CoralTemp, a blend of the polar and geostationary satellites: the sea temperature anomaly (today's against the same day's long-term average) from NOAA's ERDDAP, and the marine heatwave category (Hobday et al.: moderate, strong, severe, extreme) from PacIOOS's ERDDAP. Usually a day or two old. Shown until four days after its date. An area across 180° is fine.",
    hycom_espc: "Source: HYCOM ESPC global ocean model (US Navy / HYCOM Consortium, 1/12°, about 9 km) via hycom.org: from the latest analysis out to 8 days. A demonstration service with no guarantee it is up. An area across 180° is fine (fetched as two requests and joined).",
  };
  const SUB_NOTE = " Subscription (TweedsMarine data): fetched on TweedsMarine's server and cut to your area, so only a small file comes down. Settings › Account.";
  const showSource = () => status(SOURCE_NOTE[OCEAN.includes(prefs.model) || prefs.model === "aigfs0p25" ? prefs.model : String(prefs.model).startsWith("ecmwf") ? "ecmwf" : "gfs"] + (SUB.has(prefs.model) ? SUB_NOTE : prefs.model === "hycom_espc" ? " Sea surface temperature is free; the other HYCOM fields come with the TweedsMarine data subscription (Settings › Account)." : ""));
  $("dl-model").onchange = (e) => { prefs.model = e.target.value; save(); renderParams(); estimate(); showSource(); };
  $("dl-days").onchange = (e) => { if (prefs.model === "himawari") prefs.himHours = Number(e.target.value); else prefs.days = Number(e.target.value); save(); estimate(); };
  $("dl-every").onchange = (e) => { if (prefs.model === "himawari") prefs.himEvery = Number(e.target.value); else prefs.every = Number(e.target.value); save(); estimate(); };

  // ---------- download ----------------------------------------------------------
  const prog = $("dl-progress");
  let job = null; // the download's activity card
  listen("gribdl-progress", ({ payload: p }) => {
    // MB only once there is something to count (a server preparing a file reports none)
    const mb = p.bytes > 0 ? ` · ${(p.bytes / 1e6).toFixed(1)} MB` : "";
    job?.progress(p.stage, p.done, p.total, p.total ? `${p.stage}: ${p.done} of ${p.total}${mb}` : "");
    prog.hidden = false;
    const pc = p.total ? Math.round((100 * p.done) / p.total) : 2;
    prog.querySelector(".bar").style.width = `${pc}%`;
    const line = p.total ? `${p.stage} · ${p.done}/${p.total}${mb}` : `${p.stage}…`;
    prog.querySelector("span").textContent = line;
    prog.title = line;
  }).catch(() => {});
  // the request each downloaded file came from, so the same one can be asked for again when a newer run is out
  const REQ_KEY = "racenav.gribdl.requests";
  const reqs = (() => { try { return JSON.parse(localStorage.getItem(REQ_KEY)) ?? {}; } catch { return {}; } })();
  const saveReqs = () => { try { localStorage.setItem(REQ_KEY, JSON.stringify(reqs)); } catch { /* ignore */ } };
  async function download(req, label) {
    if (job) { status("A download is already running.", "warn"); return; }
    if (needsSub(req) && !account?.get()?.activated && !account?.direct?.()) {
      status("This comes with a TweedsMarine data subscription: start a free trial or enter your code in Settings › Account.", "warn");
      const a = document.createElement("button");
      a.type = "button";
      a.textContent = "Settings › Account";
      a.style.marginLeft = "8px";
      a.onclick = goAccount;
      $("dl-status").append(a);
      return;
    }
    $("dl-go").disabled = true;
    $("dl-cancel").disabled = false;
    status("Downloading…");
    const t0 = performance.now();
    job = activity.start(`Downloading a GRIB (${label})`, { cancel: () => invoke("gribdl_cancel").catch(() => {}) });
    let downloaded = null;
    try {
      const r = await invoke("gribdl_start", { req });
      downloaded = r;
      reqs[r.path] = req; saveReqs();
      status(`Downloaded ${r.name} in ${((performance.now() - t0) / 1000).toFixed(0)} s. Loading…`, "good");
      job.progress("Loading it");
      await weather.refreshFiles();
      await weather.load(r.path);
      const file = r.path.split(/[\\/]/).pop();
      if (r.via === "direct (developer)") r.note = `Developer switch: fetched direct from the source, not through TweedsMarine data.${r.note ? ` ${r.note}` : ""}`;
      if (r.fallback) r.note = `${r.fallback}.${r.note ? ` ${r.note}` : ""}`;
      if (r.note) status(`${r.name}: downloaded and loaded (${file}). ${r.note}`, "warn");
      else status(`${r.name}: downloaded and loaded (${file}).`, "good");
      job.done(`${r.name}: downloaded in ${((performance.now() - t0) / 1000).toFixed(0)} s and loaded.`, { details: [r.path, ...(r.note ? [r.note] : [])], keep: !!r.note });
      // Environment: straight to Explore with the new file shown, at now
      if (document.documentElement.dataset.view === "env") {
        weather.show(r.path);
        document.querySelector('[data-env-tab="explore"]')?.click();
        $("side-wx-now")?.click();
      }
    } catch (e) {
      const message = downloaded ? `Downloaded ${downloaded.name}, but could not load it: ${e}` : `Download failed: ${e}`;
      const cancelled = !downloaded && String(e) === "cancelled";
      status(cancelled ? "Download cancelled." : message, cancelled ? "warn" : "bad");
      if (!cancelled) failedFor = JSON.stringify(req);
      // the panel keeps the failure line (until the request changes): the card needn't stay
      if (cancelled) job.done("Cancelled."); else job.fail(message, { brief: true });
    } finally {
      job = null;
      $("dl-go").disabled = false;
      $("dl-cancel").disabled = true;
      prog.hidden = true;
      renderTable();
    }
  }
  $("dl-go").onclick = () => {
    const req = request();
    if (!req.area) { status("Choose an area first.", "warn"); return; }
    if (!req.params.length) { status("Tick at least one parameter.", "warn"); return; }
    if (tooBig) { status(tooBig, "warn"); return; }
    download(req, $("dl-model").selectedOptions[0]?.textContent ?? prefs.model);
  };

  // ---------- the table of GRIB files ----------
  // Every GRIB in the GRIB folders: what it is, what it covers, and what can be done with it. It stands in
  // for the old drop-down and loaded list (those stay in the page, hidden: weather.js still fills them).
  const table = $("wx-file-table"), fileStatus = (t) => { $("wx-where").textContent = t; };
  $("wx-files").closest(".wx-row").style.display = "none";
  $("wx-loaded").style.display = "none";
  $("wx-loaded").previousElementSibling.style.display = "none";
  const esc = (x) => String(x ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const utc = (t) => { const d = new Date(t * 1000); return `${d.getUTCDate()} ${d.toLocaleString("en-GB", { month: "short", timeZone: "UTC" })} ${String(d.getUTCHours()).padStart(2, "0")}Z`; };
  const local = (t) => new Date(t * 1000).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const ll = (v, pos, neg) => `${Math.abs(v).toFixed(1)}°${v >= 0 ? pos : neg}`;
  const age = (t) => { const h = (Date.now() / 1000 - t) / 3600; return h < 48 ? `${Math.max(0, Math.round(h))} h old` : `${Math.round(h / 24)} days old`; };
  /** A newer run than this file's is probably on the server: only for files whose request is known. */
  function due(f) {
    const req = reqs[f.path], run = f.info?.runs?.[0];
    const m = req && models.find((x) => x.id === req.model);
    if (!m || !run) return false;
    const cycle = (m.steps?.[0]?.[1] ?? 1) >= 24 ? 24 : 6; // daily analyses; forecast models run every six hours
    return Date.now() / 1000 - run.ref_time > (cycle + (m.delay_h ?? 0)) * 3600;
  }
  let files = [];
  /** A file in qtVlm's own GRIB folder (under Program Files): read, never deleted, from here. */
  const qtvlm = (f) => /qtvlm/i.test(f.path);
  async function renderTable() {
    files = (await invoke("grib_files").catch(() => [])) ?? [];
    const shown = weather.sources().find((x) => x.shown)?.path;
    const isLoaded = new Set(weather.sources().map((x) => x.path));
    table.innerHTML = files.length ? "" : `<div class="wx-note">No GRIB files yet. Download one above, or use Add file…</div>`;
    for (const f of files) {
      const run = f.info?.runs?.[0], on = isLoaded.has(f.path);
      const row = document.createElement("div");
      row.className = `gf-row${on ? " loaded" : ""}${f.path === shown ? " shown" : ""}`;
      row.title = f.path;
      const area = run ? `${ll(run.bbox[3], "N", "S")}–${ll(run.bbox[1], "N", "S")} ${ll(run.bbox[0], "E", "W")}–${ll(run.bbox[2] > 180 ? run.bbox[2] - 360 : run.bbox[2], "E", "W")}` : "";
      row.innerHTML = `<div class="gf-main"><b>${esc(run ? `${run.model} · run ${utc(run.ref_time)}` : f.file)}</b>
        ${run ? `<small>${esc(local(run.first))} → ${esc(local(run.last))}</small><small>${esc(area)}</small>` : `<small>Could not be read</small>`}
        <small>${esc([run?.contents?.join(", "), f.size ? `${(f.size / 1e6).toFixed(1)} MB` : "", run ? age(run.ref_time) : ""].filter(Boolean).join(" · "))}</small>
        <small class="gf-state">${[f.path === shown ? "Shown on the chart" : on ? "Loaded" : "", qtvlm(f) ? "in qtVlm's folder (TweedPlot does not delete there)" : ""].filter(Boolean).join(" · ")}</small></div><div class="gf-acts"></div>`;
      const acts = row.querySelector(".gf-acts");
      const btn = (text, title, fn, cls = "") => { const b = document.createElement("button"); b.type = "button"; b.textContent = text; b.title = title; b.className = cls; b.onclick = fn; acts.append(b); return b; };
      if (on && f.path !== shown) btn("Show", "Make this the GRIB shown on the chart", () => weather.show(f.path));
      if (on) btn("Unload", "Unload it: the file stays on disk", () => weather.unload(f.path));
      else btn("Load", "Load this GRIB", async () => { try { await weather.load(f.path); } catch (e) { fileStatus(String(e)); } });
      if (due(f)) btn("Update", "A newer run is probably available: download the same area, parameters and length again", () => download(reqs[f.path], `${run.model}, newer run`), "gf-update");
      table.append(row);
    }
    // forget the requests of files that are gone
    const have = new Set(files.map((f) => f.path));
    let dropped = false;
    for (const k of Object.keys(reqs)) if (!have.has(k)) { delete reqs[k]; dropped = true; }
    if (dropped && files.length) saveReqs();
  }
  weather.onLoaded(renderTable);
  weather.onChange(() => { // the shown GRIB changed
    const shown = weather.sources().find((x) => x.shown)?.path;
    if (table.querySelector(".gf-row.shown")?.title !== (shown ?? undefined)) renderTable();
  });
  $("gf-refresh").onclick = async () => { await weather.refreshFiles(true); renderTable(); };
  $("gf-add").onclick = async () => {
    try {
      const added = (await invoke("grib_add")) ?? [];
      if (!added.length) return;
      await weather.refreshFiles();
      for (const p of added) await weather.load(p);
      fileStatus(`Added ${added.length === 1 ? added[0].split(/[\\/]/).pop() : `${added.length} files`} to the GRIB folder and loaded.`);
    } catch (e) { fileStatus(`Could not add the file: ${e}`); }
    renderTable();
  };
  // old = its data ran out more than `days` ago (a forecast's last step, an analysis's last day), not its run
  // time: a satellite analysis is a day or two old when it is published but still current
  const ends = (f) => Math.max(...(f.info?.runs ?? []).map((r) => r.last ?? r.ref_time ?? -Infinity), -Infinity);
  const endOf = (f) => (Number.isFinite(ends(f)) ? ends(f) : f.mtime ?? Infinity);
  // the days chosen and the automatic tidy-up are remembered
  if (prefs.tidyDays) $("gf-days").value = String(prefs.tidyDays);
  $("gf-days").onchange = () => { prefs.tidyDays = Number($("gf-days").value) || 7; save(); };
  const autoBox = $("gf-auto");
  if (autoBox) {
    autoBox.checked = !!prefs.tidyAuto;
    autoBox.onchange = () => { prefs.tidyAuto = autoBox.checked; save(); if (prefs.tidyAuto) autoTidy(); };
  }
  /** Automatic tidy-up (B12): on start and every six hours, delete the GRIB files whose data ended more than the
   *  chosen days ago. Never a loaded file, never qtVlm's folder; what went is noted in the activity log. */
  async function autoTidy() {
    if (!prefs.tidyAuto) return;
    const days = Number(prefs.tidyDays) || 7, cut = Date.now() / 1000 - days * 86400;
    const all = (await invoke("grib_files").catch(() => [])) ?? [];
    const isLoaded = new Set(weather.sources().map((x) => x.path));
    const old = all.filter((f) => !qtvlm(f) && !isLoaded.has(f.path) && endOf(f) < cut);
    if (!old.length) return;
    try {
      const n = await invoke("grib_delete", { paths: old.map((f) => f.path) });
      const mb = old.reduce((a, f) => a + (f.size || 0), 0) / 1e6;
      if (n) activity.note(`Tidied up ${n} GRIB file${n === 1 ? "" : "s"} whose data ended more than ${days} days ago (${mb.toFixed(1)} MB)`,
        { details: old.map((f) => f.file ?? f.path).slice(0, 50) });
      await weather.refreshFiles();
      renderTable();
    } catch (e) { activity.start("Tidying up GRIB files").fail(`Could not delete: ${e}`); }
  }
  setTimeout(autoTidy, 60_000);
  setInterval(autoTidy, 6 * 3600_000);
  $("gf-tidy").onclick = async () => {
    const days = Number($("gf-days").value) || 7, cut = Date.now() / 1000 - days * 86400;
    const isLoaded = new Set(weather.sources().map((x) => x.path));
    const oldQt = files.filter((f) => qtvlm(f) && endOf(f) < cut);
    const qtNote = oldQt.length ? ` ${oldQt.length} old file${oldQt.length === 1 ? " is" : "s are"} in qtVlm's own folder (C:\\Program Files (x86)\\qtVlm\\grib), which TweedPlot reads but does not delete (Windows needs administrator rights there): delete ${oldQt.length === 1 ? "it" : "them"} in qtVlm or File Explorer.` : "";
    const old = files.filter((f) => !qtvlm(f) && endOf(f) < cut);
    if (!old.length) { fileStatus(`Nothing to tidy in TweedPlot's GRIB folder: no GRIB's data there ended more than ${days} days ago.${qtNote}`); return; }
    const mb = old.reduce((a, f) => a + (f.size || 0), 0) / 1e6;
    const nLoaded = old.filter((f) => isLoaded.has(f.path)).length;
    const v = await ask({ title: `Delete ${old.length} old GRIB file${old.length === 1 ? "" : "s"}?`,
      note: `Files whose data ended more than ${days} days ago, ${mb.toFixed(1)} MB in all${nLoaded ? `; ${nLoaded} of them ${nLoaded === 1 ? "is" : "are"} loaded and will be unloaded first` : ""}. This cannot be undone.${qtNote}`, ok: "Delete" });
    if (!v) return;
    try {
      for (const f of old) if (isLoaded.has(f.path)) await weather.unload(f.path, { quiet: true });
      const still = new Set(weather.sources().map((x) => x.path));
      const n = await invoke("grib_delete", { paths: old.map((f) => f.path).filter((p) => !still.has(p)) });
      const left = old.length - n;
      fileStatus(`Deleted ${n} old GRIB file${n === 1 ? "" : "s"}${left ? `; ${left} could not be unloaded or deleted` : ""}.${qtNote}`);
    } catch (e) { fileStatus(`Could not delete: ${e}`); }
    await weather.refreshFiles();
    renderTable();
  };
  $("dl-cancel").onclick = () => invoke("gribdl_cancel").catch(() => {});

  // ---------- Saildocs email request ----------------------------------------------------------
  prefs.sd ??= { model: "GFS", res: {}, params: {} };
  const sdSel = $("sd-model"), sdRes = $("sd-res");
  for (const [k, m] of Object.entries(SD_MODELS)) sdSel.append(new Option(m.name, k));
  sdSel.value = SD_MODELS[prefs.sd.model] ? prefs.sd.model : "GFS";
  function sdRender() {
    const m = SD_MODELS[sdSel.value];
    sdRes.innerHTML = "";
    for (const r of m.res) sdRes.append(new Option(`${r}°`, String(r)));
    sdRes.value = String(prefs.sd.res[sdSel.value] ?? m.res[0]);
    const box = $("sd-params");
    box.innerHTML = "";
    const on = prefs.sd.params[sdSel.value] ?? m.def;
    for (const p of m.params) {
      const lab = document.createElement("label");
      lab.innerHTML = `<input type="checkbox" value="${p}"> ${SD_PARAM_NAMES[p] ?? p}`;
      lab.querySelector("input").checked = on.includes(p);
      box.append(lab);
    }
    sdUpdate();
  }
  function sdReq() {
    const params = [...$("sd-params").querySelectorAll("input:checked")].map((x) => x.value);
    return { model: sdSel.value, area: prefs.area, res: Number(sdRes.value), hours: Number($("dl-days").value) * 24, every: Math.max(3, Number($("dl-every").value)), params };
  }
  function sdUpdate() {
    const r = sdReq();
    const ok = !!r.area && r.params.length > 0;
    $("sd-text").value = ok ? saildocsRequest(r) : r.area ? "Choose at least one parameter." : "Choose an area above.";
    $("sd-copy").disabled = $("sd-mail").disabled = !ok;
    if (!ok) { $("sd-size").textContent = ""; return; }
    const kb = saildocsBytes(r) / 1000;
    const hrs = Math.min(r.hours, SD_MODELS[r.model].max);
    $("sd-size").textContent = `Reply about ${kb < 1000 ? `${Math.max(1, Math.round(kb))} kB` : `${(kb / 1000).toFixed(1)} MB`}` +
      (hrs < r.hours ? ` · ${r.model} goes to ${hrs} h` : "");
    $("sd-size").classList.toggle("warn", kb > 500);
  }
  sdSel.onchange = () => { prefs.sd.model = sdSel.value; save(); sdRender(); };
  sdRes.onchange = () => { prefs.sd.res[sdSel.value] = Number(sdRes.value); save(); sdUpdate(); };
  $("sd-params").onchange = () => { prefs.sd.params[sdSel.value] = sdReq().params; save(); sdUpdate(); };
  for (const id of ["dl-days", "dl-every", "dl-n", "dl-s", "dl-w", "dl-e"]) $(id).addEventListener("change", sdUpdate);
  $("sd-copy").onclick = async () => {
    try { await navigator.clipboard.writeText($("sd-text").value); $("sd-copy").textContent = "Copied"; } catch { $("sd-text").select(); }
    setTimeout(() => { $("sd-copy").textContent = "Copy"; }, 1500);
  };
  $("sd-mail").onclick = () => {
    const url = `mailto:${SAILDOCS}?subject=${encodeURIComponent("GRIB request")}&body=${encodeURIComponent($("sd-text").value)}`;
    invoke("open_url", { url }).catch(() => { window.location.href = url; });
  };
  sdReady = true;
  sdRender();

  // a species preset needing temperature at depth asks for it (wxpanel.js): Copernicus at that depth for
  // the area given, then "racenav-depths-loaded" so the preset can be applied
  window.addEventListener("racenav-get-depths", async (e) => {
    const { area, depth, days, label } = e.detail ?? {};
    if (!area) return;
    const req = { model: "cmems_phy", area, params: ["sst", "depth"], hours: (days || 3) * 24, every: 6, depth };
    await download(req, label ?? `Copernicus at ${depth} m`);
    window.dispatchEvent(new Event("racenav-depths-loaded"));
  });
  (async () => {
    models = (await invoke("gribdl_models").catch(() => [])) || [];
    const tm = await invoke("tweeds_subscription_models").catch(() => null);
    SUB = new Set(tm?.models ?? []);
    FREE = new Set(tm?.served_free ?? []);
    const sel = $("dl-model");
    for (const m of models) sel.append(new Option(SUB.has(m.id) ? `${m.name} · subscription` : m.name, m.id));
    if (!models.some((m) => m.id === prefs.model)) prefs.model = models[0]?.id ?? "gfs0p25";
    showSource();
    sel.value = prefs.model;
    if (models.length) renderParams();
    showArea();
    estimate();
  })();
}
