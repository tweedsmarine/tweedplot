// Record: one click starts or stops everything set to be recorded, into a voyage (voyage.rs).
// Right-click (or a long press) opens the Recording card beside the button: the voyage, a new
// one or an earlier one carried on, and what is recorded: the track, the instruments, events,
// AIS targets, and (advanced) every NMEA sentence. Own soundings have their own button.
//
// A voyage is split by day (a track a day, files a day). Starting after 6 hours or more asks
// whether to carry on the last voyage or start a new one.

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { ask } from "./ask.js";

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const STREAMS = [
  ["track", "Track", "Position, heading, COG, SOG, depth and water temperature: a fix every 10 s, sooner in a tack or gybe. One track a day, in Library › Tracks"],
  ["instruments", "Instruments", "Everything the instruments send (wind, boat speed, pressure, heel, rudder, battery, engine…) every 10 s, a file a day you can open in a spreadsheet"],
  ["events", "Events", "Recording started and stopped, an entry every hour on the hour (course, speed, wind, pressure, depth, log), marks dropped, anchoring, alarms and MOB"],
  ["ais", "AIS targets", "The AIS targets within 30 NM every 30 s (for going over a race or an incident afterwards)"],
];

export function fmtHours(h) {
  if (!(h > 0)) return "0 min";
  if (h < 1) return `${Math.round(h * 60)} min`;
  return h < 48 ? `${Math.floor(h)} h ${String(Math.round((h % 1) * 60)).padStart(2, "0")} min` : `${Math.round(h / 24)} days`;
}
const fmtDate = (t) => new Date(t * 1000).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
const fmtBytes = (b) => (b > 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b > 1e6 ? `${(b / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1e3))} kB`);

export function setupVoyage({ toast = () => {}, openTracks = () => {}, alarms = () => null } = {}) {
  const btn = document.getElementById("voy-btn");
  if (!btn) return;
  let st = { on: false, streams: {} };

  function paint() {
    // shown as a switched-on tool (like Live and Follow), steady: red and flashing are for alarms
    btn.classList.toggle("on", !!st.on);
    btn.setAttribute("aria-pressed", st.on ? "true" : "false");
    const v = st.voyage;
    btn.title = st.on
      ? `Recording ${v ? `"${v.name}"` : ""}: ${what()}. Click to stop; right-click for the voyage and what is recorded`
      : `Record the voyage: ${what()}. Right-click for the voyage and what is recorded`;
    document.documentElement.classList.toggle("voy-rec", !!st.on);
    if (!card.hidden) renderCard();
  }
  const what = () => {
    const s = st.streams || {};
    const list = [s.track && "track", s.instruments && "instruments", s.events && "events", s.ais && "AIS", s.nmea && "raw NMEA"].filter(Boolean);
    return list.length ? list.join(", ") : "nothing set";
  };
  async function refresh() {
    try { st = await invoke("voyage_status"); } catch { return; }
    paint();
    quiet();
  }
  /** Recording with nothing arriving for a minute: a caution (yellow, no sound), cleared when data
   *  comes back or recording stops. */
  const NO_DATA_S = 60;
  function quiet() {
    const a = alarms();
    if (!a) return;
    const gap = st.on ? (st.now ?? Date.now() / 1000) - (st.lastData ?? st.voyage?.last ?? 0) : 0;
    if (st.on && gap >= NO_DATA_S) {
      a.raise("voyage-quiet", { level: "caution", text: "RECORDING: NO DATA",
        detail: `Recording "${st.voyage?.name ?? "the voyage"}" but nothing has arrived for ${fmtHours(gap / 3600)}: check the inputs (Settings › Connections)` });
    } else a.clear("voyage-quiet");
  }

  /** Start: after a long gap, carry on the last voyage or start a new one? */
  async function start() {
    const v = st.voyage;
    let choice = { voyage: "", name: null };
    if (v && st.idleHours >= (st.askAfterHours ?? 6)) {
      const a = await ask({
        title: "Start recording",
        note: `"${v.name}" was last recorded ${fmtHours(st.idleHours)} ago (${fmtDate(v.last)}).`,
        fields: [
          { key: "which", label: "Record into", type: "select", value: "new", options: [["new", "A new voyage"], ["carry", `"${v.name}", carried on`]] },
          { key: "name", label: "New voyage's name", value: `Voyage ${new Date().toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}` },
        ],
        ok: "Record",
      });
      if (!a) return;
      choice = a.which === "new" ? { voyage: "new", name: a.name } : { voyage: v.id, name: null };
    } else if (!v) choice = { voyage: "new", name: null };
    try { st = await invoke("voyage_start", choice); } catch (e) { toast(`Could not start recording: ${e}`, 6000); return; }
    toast(`Recording "${st.voyage?.name ?? "voyage"}": ${what()}`, 3000);
    paint();
  }
  async function stop() {
    try { st = await invoke("voyage_stop"); } catch (e) { toast(`Could not stop recording: ${e}`, 6000); return; }
    toast("Recording stopped", 2500);
    paint();
  }
  btn.addEventListener("click", () => (st.on ? stop() : start()));

  // ---------- the Recording card ----------
  const card = document.createElement("div");
  card.id = "voy-card";
  card.className = "dcard voy-card";
  card.hidden = true;
  document.body.append(card);
  /** Beside the button, kept on the screen: moved up as it grows (Advanced opened), and scrolling
   *  once it is taller than the screen. */
  function place() {
    if (card.hidden) return;
    const r = btn.getBoundingClientRect();
    card.style.left = `${Math.round(r.right + 8)}px`;
    card.style.maxHeight = `${window.innerHeight - 16}px`;
    const h = card.offsetHeight;
    card.style.top = `${Math.round(Math.max(8, Math.min(window.innerHeight - h - 8, r.top - 40)))}px`;
  }
  function openCard() {
    renderCard();
    card.hidden = false;
    place();
    refreshList();
  }
  card.addEventListener("toggle", place, true);
  window.addEventListener("resize", place);
  const closeCard = () => { card.hidden = true; };
  btn.addEventListener("contextmenu", (e) => { e.preventDefault(); card.hidden ? openCard() : closeCard(); });
  // a long press on a touch screen
  let press = 0;
  btn.addEventListener("pointerdown", (e) => { if (e.pointerType === "touch") press = setTimeout(() => { press = 0; openCard(); }, 600); });
  for (const ev of ["pointerup", "pointerleave", "pointercancel"]) btn.addEventListener(ev, () => { clearTimeout(press); press = 0; });
  document.addEventListener("pointerdown", (e) => { if (!card.hidden && !card.contains(e.target) && !btn.contains(e.target)) closeCard(); }, true);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !card.hidden) closeCard(); });

  let voyages = [];
  async function refreshList() {
    try { voyages = await invoke("voyages_list"); } catch { voyages = []; }
    if (!card.hidden) renderCard();
  }

  function renderCard() {
    requestAnimationFrame(place);
    const v = st.voyage;
    const s = st.streams || {};
    const others = voyages.filter((x) => x.id !== v?.id).slice(0, 8);
    card.innerHTML = `
      <div class="voy-head"><b>Recording</b><span class="voy-state ${st.on ? "on" : ""}">${st.on ? "● Recording" : "Stopped"}</span><button type="button" class="voy-x" data-act="close" title="Close">✕</button></div>
      ${v ? `<div class="voy-cur">
        <input class="voy-name" value="${esc(v.name)}" title="The voyage's name (its tracks are named after it)" />
        <div class="wx-note">${fmtDate(v.created)}${v.days > 1 ? ` · ${v.days} days` : ""} · ${v.distance_nm.toFixed(1)} NM · ${fmtHours(v.hours)} recorded${v.files?.length ? ` · ${fmtBytes(v.files.reduce((a, f) => a + f[1], 0))}` : ""}</div>
      </div>` : `<div class="wx-note">No voyage yet: Record starts one.</div>`}
      <div class="wx-row voy-acts">
        <button type="button" class="${st.on ? "" : "on"}" data-act="toggle">${st.on ? "Stop" : "Record"}</button>
        <button type="button" data-act="new" title="Finish this voyage and record a new one">New voyage…</button>
        ${others.length ? `<select data-act="carry" title="Carry on an earlier voyage"><option value="">Carry on…</option>${others.map((o) => `<option value="${esc(o.id)}">${esc(o.name)} (${fmtDate(o.last)})</option>`).join("")}</select>` : ""}
      </div>
      <div class="voy-grp">Record</div>
      ${STREAMS.map(([k, label, title]) => `<label class="voy-sw" title="${esc(title)}"><input type="checkbox" data-s="${k}" ${s[k] ? "checked" : ""}/> ${label}</label>`).join("")}
      <details class="voy-adv" ${s.nmea ? "open" : ""}><summary>Advanced</summary>
        <label class="voy-sw" title="Every NMEA 0183 sentence as it arrives, with the time and the input it came from: for finding faults, or playing a passage back through the simulator"><input type="checkbox" data-s="nmea" ${s.nmea ? "checked" : ""}/> Raw NMEA (every sentence)</label>
        <div class="wx-note voy-warn">For diagnostics: several MB an hour, more with AIS. The same as Settings › Diagnostics › Live NMEA data › Capture to file, kept with the voyage.</div>
      </details>
      <div class="wx-note">Own soundings have their own button (D). A voyage is split by day: a track a day, files a day.</div>
      <div class="wx-row">${v ? `<button type="button" data-act="folder" title="Open the voyage's folder (instruments, events, AIS and NMEA files)">Open folder</button>` : ""}<button type="button" data-act="voyages" title="Every voyage: rename, delete, open">Voyages…</button><button type="button" data-act="tracks" title="Library › Tracks">Tracks</button></div>`;
  }
  card.addEventListener("change", async (e) => {
    const t = e.target;
    if (t.dataset.s) {
      const streams = { ...st.streams, [t.dataset.s]: t.checked };
      if (t.dataset.s === "nmea" && t.checked) {
        const ok = await ask({ title: "Record raw NMEA?", note: "Every sentence from every input goes into the voyage, a file a day: several MB an hour, more with AIS. It is for finding faults and playing passages back; switch it off when you are done.", ok: "Record it" });
        if (!ok) { t.checked = false; return; }
      }
      try { st = await invoke("voyage_streams", { streams }); } catch (err) { toast(String(err), 5000); }
      paint();
    } else if (t.dataset.act === "carry" && t.value) {
      try { st = await invoke("voyage_start", { voyage: t.value, name: null }); } catch (err) { toast(String(err), 5000); }
      paint(); refreshList();
    } else if (t.classList.contains("voy-name") && st.voyage) {
      try { await invoke("voyage_update", { id: st.voyage.id, name: t.value, notes: st.voyage.notes || "" }); } catch (err) { toast(String(err), 5000); }
      refresh(); refreshList();
    }
  });
  card.addEventListener("click", async (e) => {
    const a = e.target.closest("[data-act]")?.dataset.act;
    if (!a || a === "carry") return;
    if (a === "close") closeCard();
    else if (a === "toggle") (st.on ? stop() : start());
    else if (a === "new") {
      const r = await ask({ title: "New voyage", note: st.on ? "This voyage ends and recording carries on into the new one." : "Recording starts into the new voyage.",
        fields: [{ key: "name", label: "Name", value: `Voyage ${new Date().toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}` }], ok: "Record" });
      if (!r) return;
      try { st = await invoke("voyage_start", { voyage: "new", name: r.name }); } catch (err) { toast(String(err), 5000); return; }
      paint(); refreshList();
    } else if (a === "folder" && st.voyage) {
      try { await invoke("voyage_open", { id: st.voyage.id }); } catch (err) { toast(String(err), 5000); }
    } else if (a === "tracks") { closeCard(); openTracks(); }
    else if (a === "voyages") { closeCard(); voyagesBox(); }
  });

  // ---------- every voyage ----------
  async function voyagesBox() {
    await refreshList();
    const back = document.createElement("div");
    back.className = "ask-back";
    const box = document.createElement("div");
    box.className = "ask voy-list";
    const draw = () => {
      box.innerHTML = `<b class="ask-title">Voyages</b>
        <div class="voy-rows">${voyages.length ? voyages.map((o) => `<div class="voy-row" data-id="${esc(o.id)}">
          <div class="grow"><input class="voy-name" value="${esc(o.name)}" /><div class="wx-note">${fmtDate(o.created)}${o.days > 1 ? ` – ${fmtDate(o.last)}, ${o.days} days` : ""} · ${o.distance_nm.toFixed(1)} NM · ${fmtHours(o.hours)} · ${o.files.length ? fmtBytes(o.files.reduce((s, f) => s + f[1], 0)) : "track only"}${o.id === st.voyage?.id && st.on ? " · <b>recording</b>" : ""}</div></div>
          <button type="button" data-act="open" title="Open its folder">Folder</button>
          <button type="button" data-act="del" title="Delete the voyage (asks about its tracks)" ${o.id === st.voyage?.id && st.on ? "disabled" : ""}>✕</button></div>`).join("") : `<div class="wx-note">No voyages yet.</div>`}</div>
        <div class="wx-row"><span class="grow wx-note">Their tracks are in Library › Tracks.</span><button type="button" class="on" data-act="close">Close</button></div>`;
    };
    draw();
    box.addEventListener("change", async (e) => {
      const row = e.target.closest(".voy-row");
      if (!row || !e.target.classList.contains("voy-name")) return;
      const o = voyages.find((x) => x.id === row.dataset.id);
      try { await invoke("voyage_update", { id: o.id, name: e.target.value, notes: o.notes || "" }); } catch (err) { toast(String(err), 5000); }
      refresh();
    });
    box.addEventListener("click", async (e) => {
      const a = e.target.closest("[data-act]")?.dataset.act;
      const id = e.target.closest(".voy-row")?.dataset.id;
      if (a === "close") { back.remove(); return; }
      if (a === "open") { try { await invoke("voyage_open", { id }); } catch (err) { toast(String(err), 5000); } }
      if (a === "del") {
        const o = voyages.find((x) => x.id === id);
        const r = await ask({ title: `Delete "${o.name}"?`, note: "Its instruments, events, AIS and NMEA files are deleted.", fields: [{ key: "tracks", label: `Delete its ${o.tracks.length} track${o.tracks.length === 1 ? "" : "s"} too`, type: "checkbox", value: false }], ok: "Delete" });
        if (!r) return;
        try { await invoke("voyage_delete", { id, withTracks: r.tracks }); } catch (err) { toast(String(err), 6000); return; }
        await refreshList(); refresh(); draw();
      }
    });
    back.append(box);
    document.body.append(back);
  }

  // ---------- events from the page: MOB and alarms ----------
  const logged = new Set();
  window.addEventListener("racenav-alerts", (e) => {
    if (!st.on) return;
    for (const a of e.detail?.alerts ?? []) {
      const key = `${a.id}@${a.since ?? ""}`;
      if (logged.has(key) || a.mob) continue;
      logged.add(key);
      invoke("voyage_event", { kind: "alarm", text: `${a.level}: ${a.text}${a.detail ? ` (${a.detail})` : ""}`, lat: null, lon: null }).catch(() => {});
    }
  });
  let mobWas = null;
  window.addEventListener("racenav-mob", (e) => {
    const m = e.detail;
    if (st.on && m && !mobWas) invoke("voyage_event", { kind: "mob", text: "Man overboard", lat: m.lat ?? null, lon: m.lon ?? null }).catch(() => {});
    if (st.on && !m && mobWas) invoke("voyage_event", { kind: "mob", text: "MOB cleared", lat: null, lon: null }).catch(() => {});
    mobWas = m;
  });

  listen("voyage", ({ payload }) => { st = payload; paint(); }).catch(() => {});
  setInterval(refresh, 15000);
  refresh().then(async () => {
    // recording carried on at start-up after a long gap: carry on, or a new voyage?
    if (st.on && st.resumedAfter && st.voyage) {
      const a = await ask({
        title: "Recording carried on",
        note: `TweedPlot was recording "${st.voyage.name}" when it closed, ${fmtHours(st.resumedAfter)} ago.`,
        fields: [
          { key: "which", label: "Record into", type: "select", value: "new", options: [["new", "A new voyage"], ["carry", `"${st.voyage.name}", carried on`], ["stop", "Nothing: stop recording"]] },
          { key: "name", label: "New voyage's name", value: `Voyage ${new Date().toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}` },
        ],
        ok: "OK", cancel: "",
      });
      if (a?.which === "new") { try { st = await invoke("voyage_start", { voyage: "new", name: a.name }); } catch { /* shown by the button */ } }
      else if (a?.which === "stop") { try { st = await invoke("voyage_stop"); } catch { /* ignore */ } }
      else { try { st = await invoke("voyage_start", { voyage: st.voyage.id, name: null }); } catch { /* ignore */ } }
      paint();
    }
  });
  return { refresh, open: openCard };
}
