// The position's quality and the inputs, under the own-ship block at the top of the data panel,
// in every view: what an ECDIS shows beside own ship (IEC 62288 4.8.1, source, validity and
// integrity; the datum and the positioning source, as type-approved ECDIS put them by the
// position).
//
//  - GNSS, on one line: a light for the position's input (on while its data arrives), the fix
//    (3D, 2D, none), HDOP and the datum (NMEA DTM; WGS 84 assumed when the receiver doesn't say),
//    coloured by how far it can be trusted: normal, amber (degraded) or red (not to be trusted).
//    Its arrow opens the rest: satellites used, the position error the receiver estimates (GST),
//    the inputs and the satellites.
//  - Satellites (folded away until opened): OpenBridge's GNSS sky plot of the satellites the
//    position's receiver sees (GSV) and uses (GSA), coloured by constellation, and each one's
//    signal strength.
//  - Inputs: each configured input with a light that breathes while data is arriving (amber when
//    connected but quiet, red when not connected), and what TweedPlot is taking from it.
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import "@oicl/openbridge-webcomponents/dist/navigation-instruments/gnss-skyplot/gnss-skyplot.js";

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

/** The datums a GNSS receiver reports in DTM, by code. */
export const DATUMS = { W84: "WGS 84", W72: "WGS 72", S85: "SGS 85", P90: "PE 90", "999": "user defined" };

/**
 * The position's quality: { level: "ok" | "warn" | "alarm" | "none", parts: [text], short: [text]
 * (the one-line summary: fix, HDOP, datum), why: [reason] }.
 * q: { hasPos, stale, fix (1 none, 2 2D, 3 3D), sats, hdop, err (m), datum (DTM code) }.
 * HDOP up to 2 is good; over 2.5 degraded; over 5 poor. Four satellites are the least for a 3D
 * fix; under six there is little to spare.
 */
export function gnssState(q) {
  if (!q.hasPos) return { level: "none", parts: ["No position"], short: ["No position"], why: ["No position from any input"] };
  let level = "ok";
  const why = [];
  const worse = (l, w) => { if (l === "alarm" || level === "ok") level = l; why.push(w); };
  if (q.stale) worse("alarm", "The position is stale: no fix for over 10 s");
  const datumOff = q.datum && q.datum !== "W84";
  if (datumOff) worse("alarm", `The GPS reports datum ${DATUMS[q.datum] ?? q.datum}, the charts are WGS 84`);
  if (q.fix === 1) worse("alarm", "The receiver reports no fix");
  else if (q.fix === 2) worse("warn", "2D fix only: height not solved, the position is less certain");
  if (q.hdop != null) {
    if (q.hdop > 5) worse("alarm", `HDOP ${q.hdop.toFixed(1)}: poor satellite geometry`);
    else if (q.hdop > 2.5) worse("warn", `HDOP ${q.hdop.toFixed(1)}: degraded satellite geometry`);
  }
  if (q.sats != null) {
    if (q.sats < 4) worse("alarm", `${q.sats} satellites: too few for a reliable fix`);
    else if (q.sats < 6) worse("warn", `${q.sats} satellites: little to spare`);
  }
  if (q.err != null) {
    if (q.err > 25) worse("alarm", `Estimated position error ${Math.round(q.err)} m`);
    else if (q.err > 10) worse("warn", `Estimated position error ${Math.round(q.err)} m`);
  }
  const fix = q.fix === 3 ? "3D" : q.fix === 2 ? "2D" : q.fix === 1 ? "No fix" : "";
  const hdop = q.hdop != null ? `HDOP ${q.hdop.toFixed(1)}` : "";
  const datum = datumOff ? `DATUM ${DATUMS[q.datum] ?? q.datum}` : "WGS 84";
  const parts = [
    fix,
    q.sats != null ? `${q.sats} sats` : "",
    hdop,
    q.err != null ? `±${q.err < 10 ? q.err.toFixed(1) : Math.round(q.err)} m` : "",
    datum,
  ].filter(Boolean);
  // stale: said on the short line too (the fix and HDOP shown are the last ones heard)
  const short = [q.stale ? "Stale" : "", fix, hdop, datum].filter(Boolean);
  return { level, parts, short, why };
}

/** What an input gives, as short tags (the multiplexer's groups). */
const TAGS = { position: "POS", motion: "COG/SOG", heading: "HDG", speedThroughWater: "STW", depth: "DPT", wind: "WIND", gnssQuality: "GNSS" };

const SYSTEM_NAME = { gps: "GPS", glonass: "GLONASS", galileo: "Galileo", beidou: "BeiDou", qzss: "QZSS", navic: "NavIC", sbas: "SBAS", "": "Other" };
const PLOT_SYSTEMS = new Set(["gps", "glonass", "galileo", "beidou"]); // the sky plot's constellation hues

/** The sky plot's satellites, and the summary: in view, used, by system. */
/** `fixSats`: the satellites the receiver says it uses (GGA), for when its GSA doesn't list them. */
export function skySummary(sats, fixSats = null) {
  const placed = sats.filter((s) => s.elevation != null && s.azimuth != null && s.elevation >= 0);
  const plot = placed.map((s) => ({ id: s.id, azimuth: s.azimuth, elevation: s.elevation, tracked: !!s.used, ...(PLOT_SYSTEMS.has(s.system) ? { constellation: s.system } : {}) }));
  const by = new Map();
  for (const s of sats) by.set(s.system, (by.get(s.system) ?? 0) + 1);
  const marked = sats.filter((s) => s.used).length;
  const systems = [...by].map(([k, n]) => `${SYSTEM_NAME[k] ?? k} ${n}`).join(", ");
  // none marked used, but the fix says how many: the receiver doesn't say which (its GSA lists none)
  const unnamed = marked === 0 && fixSats > 0;
  const used = unnamed ? fixSats : marked;
  return { plot, inView: sats.length, used, text: `${used} used${unnamed ? " (the receiver doesn't say which)" : ""} of ${sats.length} in view${systems ? ` (${systems})` : ""}` };
}

export function setupOwnStatus(el, { inst, skyEl = null }) {
  if (!el) return { paint() {} };
  const skies = new Map(); // input id → { at, satellites }
  let groupSources = {}; // group → input id
  const SKY_KEY = "tweedplot.sky.open";
  // the GNSS line opened (the details, the inputs and the satellites) or folded to its one line
  const OPEN_KEY = "tweedplot.gnss.open";
  let open = false;
  try { open = localStorage.getItem(OPEN_KEY) === "1"; } catch { /* ignore */ }
  el.addEventListener("click", (e) => {
    if (!e.target.closest(".os-line")) return;
    open = !open;
    try { localStorage.setItem(OPEN_KEY, open ? "1" : "0"); } catch { /* ignore */ }
    paint();
  });
  el.addEventListener("keydown", (e) => { if ((e.key === "Enter" || e.key === " ") && e.target.closest(".os-line")) { e.preventDefault(); e.target.click(); } });
  if (skyEl) {
    try { skyEl.open = localStorage.getItem(SKY_KEY) === "1"; } catch { /* ignore */ }
    skyEl.addEventListener("toggle", () => { try { localStorage.setItem(SKY_KEY, skyEl.open ? "1" : "0"); } catch { /* ignore */ } paintSky(); });
    const plot = skyEl.querySelector("obc-gnss-skyplot");
    if (plot) { plot.colorByConstellation = true; plot.showLegend = true; plot.showLabels = true; }
  }
  listen("gnss-sky", ({ payload: p }) => {
    if (!p?.sourceId) return;
    skies.set(p.sourceId, { at: Date.now(), satellites: p.satellites || [] });
    paintSky();
  }).catch(() => {});
  let skyHtml = "";
  function paintSky() {
    if (!skyEl) return;
    const now = Date.now();
    for (const [id, s] of skies) if (now - s.at > 15000) skies.delete(id);
    // the receiver the position comes from, else the one heard last
    const pick = skies.get(groupSources.position) ?? [...skies.values()].sort((a, b) => b.at - a.at)[0];
    skyEl.hidden = !pick || !open; // with the GNSS line opened only
    if (!pick || !open) return;
    const sum = skySummary(pick.satellites, q.sats);
    skyEl.querySelector(".sky-sum").textContent = `· ${sum.used}/${sum.inView}`;
    skyEl.title = sum.text;
    if (!skyEl.open) return;
    const plot = skyEl.querySelector("obc-gnss-skyplot");
    if (plot) plot.satellites = sum.plot;
    const bars = [...pick.satellites].sort((a, b) => (a.system > b.system ? 1 : a.system < b.system ? -1 : a.id - b.id)).map((s) => {
      const snr = s.snr ?? 0;
      return `<span class="sky-bar${s.used ? " used" : ""}" title="${esc(`${SYSTEM_NAME[s.system] ?? s.system} ${s.id}: ${s.snr != null ? `${s.snr} dB-Hz` : "not tracked"}${s.elevation != null ? `, ${s.elevation}° up, ${String(Math.round(s.azimuth ?? 0)).padStart(3, "0")}°` : ""}${s.used ? ", used in the fix" : ""}`)}"><i style="height:${Math.max(2, Math.min(100, (snr / 55) * 100)).toFixed(0)}%"></i><b>${s.id}</b></span>`;
    }).join("");
    const next = `<div class="sky-text">${esc(sum.text)}</div><div class="sky-bars">${bars}</div>`;
    if (next !== skyHtml) { skyEl.querySelector(".sky-snr").innerHTML = next; skyHtml = next; }
  }
  let names = new Map(); // input id → name (the enabled NMEA inputs)
  const inputs = new Map(); // id → { state, valid, at (last new data) }
  let nmeaInUse = false, sk = { connected: false, at: 0 }, replay = false, replayAt = 0;
  let q = {};

  function loadNames() {
    invoke("nmea_sources_get").then((d) => {
      names = new Map((d.sources || []).filter((s) => s.enabled).map((s) => [s.id, s.name || s.id]));
      nmeaInUse = names.size > 0;
      for (const id of [...inputs.keys()]) if (!names.has(id)) inputs.delete(id);
    }).catch(() => {});
  }
  loadNames();
  listen("nmea-sources-changed", loadNames).catch(() => {});
  listen("nmea-status", ({ payload: p }) => {
    if (!p?.id) return;
    const was = inputs.get(p.id);
    const valid = p.validSentences ?? p.valid_sentences ?? 0; // (sent in camelCase)
    inputs.set(p.id, { state: p.state, valid, at: !was || valid > was.valid ? (valid ? Date.now() : 0) : was.at });
  }).catch(() => {});
  listen("nmea-mux-status", ({ payload: p }) => { groupSources = p?.groupSources || {}; }).catch(() => {});
  listen("sk-status", ({ payload: p }) => { sk.connected = !!p?.connected; }).catch(() => {});
  listen("vessel", ({ payload: p }) => {
    const v = p?.v ?? p ?? {};
    if (p?.replay) { replay = true; replayAt = Date.now(); } else if (p?.source !== "nmea0183") sk.at = Date.now();
    if (p?.groupSources) groupSources = p.groupSources;
    q = { fix: v.fix_dim ?? null, sats: v.sats ?? null, hdop: v.hdop ?? null, err: v.pos_error ?? null, datum: v.datum ?? null };
  }).catch(() => {});

  const light = (cls, title) => `<i class="os-led ${cls}" title="${esc(title)}"></i>`;
  let html = "";
  function paint() {
    const ctx = inst.ctx();
    const hasPos = ctx.v?.lat != null && ctx.v?.lon != null;
    const stale = ctx.positionAt == null || Date.now() - ctx.positionAt > 10000;
    // paused (planning): the boat is where it was put, not where a receiver says
    const g = ctx.paused
      ? { level: "none", parts: ["Plotting paused"], short: ["Paused · boat placed by hand"],
          why: ["Plotting is paused (planning): the boat stays where you put it, and the readings are cleared until you go live again"] }
      : gnssState({ ...q, hasPos, stale });
    const datumNote = q.datum ? "" : "\nDatum: WGS 84 assumed (the GPS doesn't report its datum, NMEA DTM)";
    const gTitle = (g.why.length ? g.why.join("\n") : "Position quality good") + datumNote;
    const now = Date.now();
    const rows = [];
    // the position's input: its light leads the GNSS line
    let posLed = light("off", "No position input heard from");
    if (replay && now - replayAt < 5000) {
      rows.push(`<span class="os-in">${light("live", "Replaying a recorded passage")}Replay</span>`);
      posLed = light("live", "Replaying a recorded passage");
    } else replay = false;
    if (nmeaInUse) {
      for (const [id, name] of names) {
        const s = inputs.get(id);
        const fresh = s && s.at && now - s.at < 3000;
        // on while data arrives, off when nothing does (steady: movement and alert colours are for alerts)
        const cls = fresh ? "live" : "off";
        const connected = s && (s.state === "connected" || s.state === "receiving");
        const what = Object.entries(groupSources).filter(([, src]) => src === id).map(([gk]) => TAGS[gk]).filter(Boolean);
        const title = `${name}: ${fresh ? "receiving data" : connected ? "connected, no data for 3 s" : `not connected${s?.state ? ` (${s.state})` : ""}`}${what.length ? `\nIn use for ${what.join(", ")}` : "\nNothing taken from it now (another input is preferred, or it sends nothing used)"}`;
        rows.push(`<span class="os-in" title="${esc(title)}">${light(cls, title)}${esc(name)}${what.length ? ` <span class="os-what">${what.join(" ")}</span>` : ""}</span>`);
        if (groupSources.position === id && !replay) posLed = light(cls, `Position from ${title}`);
      }
    } else {
      const fresh = now - sk.at < 3000;
      const cls = fresh ? "live" : "off";
      const title = `Signal K: ${fresh ? "receiving data" : sk.connected ? "connected, no data for 3 s" : "not connected"}`;
      rows.push(`<span class="os-in" title="${esc(title)}">${light(cls, title)}Signal K</span>`);
      if (!replay) posLed = light(cls, `Position from ${title}`);
    }
    const line = `<div class="os-line" role="button" tabindex="0" aria-expanded="${open}" title="${esc(`${gTitle}\n\n${open ? "Click to fold away the details" : "Click for the details, the inputs and the satellites"}`)}">${posLed}<span class="os-gnss ${g.level}"><span class="os-k">GNSS</span>${g.short.map(esc).join(" · ")}</span><span class="os-arrow" aria-hidden="true">${open ? "▾" : "▸"}</span></div>`;
    const more = open ? `<div class="os-more"><div class="os-detail">${g.parts.map(esc).join(" · ")}</div>${g.why.length ? `<div class="os-why">${g.why.map(esc).join("<br>")}</div>` : ""}<div class="os-inputs">${rows.join("")}</div></div>` : "";
    const next = line + more;
    if (next !== html) { el.innerHTML = next; html = next; }
    paintSky();
  }
  return { paint };
}
