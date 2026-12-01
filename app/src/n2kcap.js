// Settings › Connections › NMEA 2000 capture: record an Actisense NGT-1 (n2kcap.rs), to look at a
// boat's network later. Shows what is coming in (messages, PGNs and their sources) and takes notes.
import { invoke } from "@tauri-apps/api/core";

export function setupN2kCapture() {
  const $ = (id) => document.getElementById(id);
  if (!$("n2k-go")) return;
  const KEY = "tweedplot.n2k.port";
  let timer = null;

  async function ports() {
    const sel = $("n2k-port");
    let list = [];
    try { list = await invoke("nmea_ports"); } catch { /* none */ }
    const keep = sel.value || localStorage.getItem(KEY) || "";
    sel.innerHTML = list.length ? list.map((p) => `<option value="${p.name}">${p.name}${/usb/i.test(p.kind) ? " (USB)" : ""}</option>`).join("") : `<option value="">No serial ports</option>`;
    if (list.some((p) => p.name === keep)) sel.value = keep;
  }

  const fmtN = (n) => Number(n || 0).toLocaleString();
  async function refresh() {
    let s;
    try { s = await invoke("n2k_capture_status"); } catch { return; }
    $("n2k-go").textContent = s.running ? "Stop capture" : "Start capture";
    $("n2k-go").classList.toggle("on", !!s.running);
    $("n2k-port").disabled = !!s.running;
    $("n2k-rxall").disabled = !!s.running;
    $("n2k-note-add").disabled = !s.running;
    if (!s.file) { $("n2k-state").textContent = "No capture yet. The files go to the NMEA 2000 captures folder (Show the files)."; $("n2k-pgns").innerHTML = ""; return; }
    const name = s.file.split(/[\\/]/).pop();
    $("n2k-state").innerHTML = `${s.running ? "<b>Capturing</b>" : "Stopped"}: ${fmtN(s.frames)} messages, ${(s.bytes / 1024).toFixed(0)} KB` +
      `${s.bad ? `, <b>${fmtN(s.bad)} with a bad checksum</b>` : ""}${s.ngt ? `, ${s.ngt} NGT-1 replies` : ""} · ${name}` +
      (s.error ? `<br><b>${s.error}</b>` : "") +
      (s.running && s.bytes === 0 ? "<br>Nothing from the port yet: is it the NGT-1, and is the bus powered?" : "") +
      (s.running && s.bytes > 0 && s.frames === 0 ? "<br>Bytes but no messages: the wrong port or speed?" : "");
    const rows = [...(s.pgns || [])].sort((a, b) => b.count - a.count);
    $("n2k-pgns").innerHTML = rows.length ? `<table><thead><tr><th>PGN</th><th>What</th><th>Count</th><th>From</th><th>Last data</th></tr></thead><tbody>${rows.map((r) =>
      `<tr><td>${r.pgn}</td><td>${r.name || "—"}</td><td>${fmtN(r.count)}</td><td>${r.sources.join(", ")}</td><td class="hex">${r.last}</td></tr>`).join("")}</tbody></table>` : "";
    clearTimeout(timer);
    if (s.running) timer = setTimeout(refresh, 1000);
  }

  $("n2k-ports").onclick = ports;
  $("n2k-port").onchange = () => localStorage.setItem(KEY, $("n2k-port").value);
  $("n2k-go").onclick = async () => {
    const st = await invoke("n2k_capture_status").catch(() => ({}));
    if (st.running) { await invoke("n2k_capture_stop"); setTimeout(refresh, 600); return; }
    const port = $("n2k-port").value;
    if (!port) { $("n2k-state").textContent = "Choose the NGT-1's port first (plug it in, then ↻)."; return; }
    try {
      await invoke("n2k_capture_start", { port, baud: 115200, rxAll: $("n2k-rxall").checked });
      refresh();
    } catch (e) { $("n2k-state").textContent = String(e); }
  };
  const note = async () => {
    const t = $("n2k-note").value.trim();
    if (!t) return;
    try { await invoke("n2k_capture_note", { text: t }); $("n2k-note").value = ""; $("n2k-state").dataset.note = t; } catch (e) { $("n2k-state").textContent = String(e); }
  };
  $("n2k-note-add").onclick = note;
  $("n2k-note").addEventListener("keydown", (e) => { if (e.key === "Enter") note(); });
  $("n2k-folder").onclick = async () => {
    const s = await invoke("n2k_capture_status").catch(() => null);
    if (s?.dir) invoke("open_folder", { path: s.dir }).catch((e) => { $("n2k-state").textContent = String(e); });
  };
  ports();
  refresh();
}
