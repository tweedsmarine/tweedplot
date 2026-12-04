import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

const EMPTY_PROFILE = {
  name: "", imo: "", callSign: "", mmsi: "", draftM: null, lengthM: null,
  breadthM: null, airDraftM: null, referenceLat: null, referenceLon: null,
  gpsAntennaFromBowM: null, gpsAntennaFromCenterlineM: null, transducerDepthM: null,
  rudderStopPortDeg: null, rudderStopStbdDeg: null, rudderSoftPortDeg: null, rudderSoftStbdDeg: null,
};

const INPUTS = Object.keys(EMPTY_PROFILE);

function optionalNumber(value) {
  if (value == null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function profileFromLegacy(boat) {
  return {
    ...EMPTY_PROFILE,
    mmsi: boat.mmsi || "",
    airDraftM: boat.airDraft > 0 ? boat.airDraft : null,
    lengthM: boat.length > 0 ? boat.length : null,
    breadthM: boat.beam > 0 ? boat.beam : null,
    gpsAntennaFromBowM: boat.gpsFromBow > 0 ? boat.gpsFromBow : null,
    gpsAntennaFromCenterlineM: boat.gpsFromCentre || null,
  };
}

function applyToBoat(profile) {
  window.dispatchEvent(new CustomEvent("racenav-vessel-profile", { detail: {
    name: profile.name,
    imo: profile.imo,
    callSign: profile.callSign,
    mmsi: profile.mmsi,
    draft: profile.draftM ?? 0,
    length: profile.lengthM ?? 0,
    beam: profile.breadthM ?? 0,
    airDraft: profile.airDraftM ?? 0,
    referenceLat: profile.referenceLat,
    referenceLon: profile.referenceLon,
    gpsFromBow: profile.gpsAntennaFromBowM ?? 0,
    gpsFromCentre: profile.gpsAntennaFromCenterlineM ?? 0,
    gpsAntennas: profile.gpsAntennas || [],
    rudder: { stopPort: profile.rudderStopPortDeg ?? null, stopStbd: profile.rudderStopStbdDeg ?? null,
      softPort: profile.rudderSoftPortDeg ?? null, softStbd: profile.rudderSoftStbdDeg ?? null },
  } }));
}

export function setupSettings({ boat, ui, onReferencePosition }) {
  const form = document.getElementById("vessel-settings");
  const status = document.getElementById("settings-status");
  const sourceForm = document.getElementById("nmea-source-form");
  const sourceName = sourceForm.elements.namedItem("name");
  const sourceType = sourceForm.elements.namedItem("type");
  const portSelect = sourceForm.elements.namedItem("port");
  const ngtPortSelect = sourceForm.elements.namedItem("ngtPort");
  const sourceList = document.getElementById("nmea-sources");
  const sourceStatus = document.getElementById("nmea-settings-status");
  const nmeaCurrentData = document.getElementById("nmea-current-data");
  const nmeaActiveSources = document.getElementById("nmea-active-sources");
  const arbitrationBox = document.getElementById("nmea-arbitration");
  const failoverCheckbox = document.getElementById("nmea-failover-enabled");
  const staleAfterSelect = document.getElementById("nmea-stale-seconds");
  let saved = null;
  let sources = [];
  let arbitration = { failoverEnabled: true, staleAfterSeconds: 10, preferredSources: {} };
  let sourceStatuses = new Map();
  let activeGroupSources = {};
  const latestObservations = new Map();
  let editingId = null;

  const showStatus = (text, kind = "") => {
    status.textContent = text;
    status.className = kind;
  };
  const showSourceStatus = (text, kind = "") => {
    sourceStatus.textContent = text;
    sourceStatus.className = kind;
  };
  function fill(profile) {
    const values = { ...EMPTY_PROFILE, ...profile };
    for (const key of INPUTS) {
      const input = form.elements.namedItem(key);
      input.value = values[key] ?? "";
    }
    renderAntennas(true);
  }

  // An NMEA 2000 GPS receiver's device name, from its stream key (n2k status: each device's stream).
  function n2kStreamName(state, key) {
    return state?.n2k?.devices?.find((d) => d.stream === key)?.label;
  }

  // What a GPS receiver told apart on an input is: an NMEA 2000 device's name ("GP-33 (Furuno,
  // address 3)"), or how it formats its fixes ("GP, 5 decimals").
  function streamWhat(st, name) {
    return name || `${st.talker}, ${st.latDecimals} decimals`;
  }

  // ---- one antenna position per receiver (Settings › Vessel › Position and GPS antenna) ----
  const knownStreams = new Map(); // "input id|stream key" → a receiver told apart on an input
  let antennaKeys = "";
  function antennaRows() {
    const rows = new Map();
    const enabled = sources.filter((s) => s.enabled);
    for (const src of enabled) {
      const streams = [...knownStreams.values()].filter((k) => k.sourceId === src.id);
      if (streams.length > 1) {
        for (const st of streams) {
          rows.set(`${src.id}|${st.key}`, { sourceId: src.id, stream: st.key, label: `GPS ${st.letter} on ${src.name} (${streamWhat(st, st.name)})` });
        }
      } else if (enabled.length > 1) {
        rows.set(`${src.id}|`, { sourceId: src.id, stream: "", label: src.name });
      }
    }
    for (const a of saved?.vessel?.gpsAntennas || []) {
      const id = `${a.sourceId}|${a.stream || ""}`;
      if (!rows.has(id)) rows.set(id, { ...a, stale: true });
    }
    return rows;
  }
  /** Draw the receivers' rows, keeping what's been typed; `force` redraws from the saved values. */
  function renderAntennas(force = false) {
    const wrap = document.getElementById("gps-antennas");
    const box = document.getElementById("gps-antenna-rows");
    if (!wrap || !box) return;
    const rows = antennaRows();
    const keys = [...rows.keys()].join(",");
    if (!force && keys === antennaKeys) return;
    antennaKeys = keys;
    const typed = force ? new Map() : new Map([...box.querySelectorAll(".gps-ant")].map((r) => [r.dataset.id, {
      bow: r.querySelector('[data-f="bow"]').value, centre: r.querySelector('[data-f="centre"]').value }]));
    const savedById = new Map((saved?.vessel?.gpsAntennas || []).map((a) => [`${a.sourceId}|${a.stream || ""}`, a]));
    box.replaceChildren();
    for (const [id, row] of rows) {
      const was = savedById.get(id);
      const el = document.createElement("div");
      el.className = "gps-ant";
      el.dataset.id = id;
      el.dataset.sourceId = row.sourceId;
      el.dataset.stream = row.stream || "";
      el.dataset.label = row.label || "";
      const name = document.createElement("span");
      name.className = "gps-ant-name";
      name.textContent = row.label || id;
      if (row.stale) {
        const note = document.createElement("span");
        note.className = "wx-note";
        note.textContent = " (not heard now)";
        name.append(note);
      }
      const field = (f, text, attrs, value) => {
        const label = document.createElement("label");
        label.textContent = text;
        const input = document.createElement("input");
        input.type = "number";
        input.dataset.f = f;
        Object.assign(input, attrs);
        input.value = value ?? "";
        label.append(input);
        return label;
      };
      const t = typed.get(id);
      el.append(name,
        field("bow", "Aft of bow (m)", { min: 0, max: 1000, step: "any", placeholder: "default" }, t ? t.bow : was?.fromBowM),
        field("centre", "Off centreline (m)", { min: -500, max: 500, step: "any", placeholder: "port −" }, t ? t.centre : was?.fromCenterlineM));
      if (row.stale) {
        const remove = document.createElement("button");
        remove.type = "button";
        remove.textContent = "Remove";
        remove.title = "Forget this antenna (when you save the vessel details)";
        remove.onclick = () => { el.remove(); };
        el.append(remove);
      }
      box.append(el);
    }
    wrap.hidden = !rows.size;
  }
  function antennasFromForm() {
    return [...document.querySelectorAll("#gps-antenna-rows .gps-ant")].map((r) => ({
      sourceId: r.dataset.sourceId,
      stream: r.dataset.stream,
      label: r.dataset.label,
      fromBowM: optionalNumber(r.querySelector('[data-f="bow"]').value),
      fromCenterlineM: optionalNumber(r.querySelector('[data-f="centre"]').value),
    })).filter((a) => a.fromBowM != null || a.fromCenterlineM != null);
  }
  function applyReferencePosition(profile) {
    if (Number.isFinite(profile.referenceLat) && Number.isFinite(profile.referenceLon)) {
      onReferencePosition?.([profile.referenceLon, profile.referenceLat]);
    }
  }
  // opening Settings no longer puts the cursor in Vessel name: an empty field with a focus ring read as
  // an error, and a stray key press would type into it

  // Saved as each field is changed, as every other setting in TweedPlot is: with only the button at
  // the foot of the Vessel tab, a value typed and left (the tab closed, the app shut) was never saved.
  // the field just changed, named in the status line once it is saved ("Transducer depth 0.8 m saved.")
  let changedField = null;
  form.addEventListener("change", (e) => { changedField = e.target; form.requestSubmit(); });
  // an edit since the last save: the old "saved" no longer says anything about the form
  form.addEventListener("input", () => { if (status.classList.contains("good")) showStatus(""); });
  // a value the form can't take (out of range) stops the save: say so in the status line too, not
  // just in the browser's bubble by the field (and never leave the last "saved" showing)
  form.addEventListener("invalid", (e) => {
    const bad = e.target;
    const label = bad.closest("label")?.firstChild?.textContent?.trim() || bad.name || "A field";
    showStatus(`Not saved. ${label}: ${bad.validationMessage || "not a valid value"}`, "bad");
  }, true);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!saved || !form.reportValidity()) return;
    const profile = {};
    for (const key of INPUTS) {
      const input = form.elements.namedItem(key);
      profile[key] = input.type === "number" ? optionalNumber(input.value) : input.value.trim();
    }
    profile.gpsAntennas = antennasFromForm();
    showStatus("Saving…");
    try {
      // the settings as they are on disk now, not as this window read them at start-up: the whole
      // file is written back, so an old copy here would undo NMEA sources (or anything else)
      // saved since, in this window or another
      const current = await invoke("settings_get").catch(() => saved);
      const next = { ...current, vessel: { ...current.vessel, ...profile } };
      await invoke("settings_save", { settings: next });
      saved = next;
      applyToBoat(profile);
      applyReferencePosition(profile);
      const f = changedField;
      changedField = null;
      const label = f?.closest("label")?.firstChild?.textContent?.trim();
      const val = f?.value?.trim();
      const unit = ["draftM", "lengthM", "breadthM", "airDraftM", "transducerDepthM"].includes(f?.name) ? " m" : /^rudder/.test(f?.name ?? "") ? "°" : "";
      showStatus(label ? `${label} ${val ? `${val}${unit}` : "cleared"}: saved.` : "Vessel details saved.", "good");
    } catch (error) {
      showStatus(`Could not save vessel details: ${error}`, "bad");
    }
  });

  // the baud rate has a default; a UDP input's send-to address is only for sending (empty: listen only)
  const OPTIONAL_FIELDS = new Set(["baudRate", "sendTo"]);
  function syncTransportFields() {
    for (const row of sourceForm.querySelectorAll("[data-nmea-transport]")) {
      const active = row.dataset.nmeaTransport === sourceType.value;
      row.hidden = !active;
      // all of the chosen type's fields must be filled in, except those that can be left empty
      for (const input of row.querySelectorAll("input, select")) input.required = active && !OPTIONAL_FIELDS.has(input.name);
    }
  }
  sourceType.addEventListener("change", syncTransportFields);
  syncTransportFields();

  // fills both port lists (serial NMEA 0183 and the NGT-1); `selectedOverride`: the port to show
  // in the list of the connection type chosen now
  async function scanPorts(selectedOverride) {
    const pick = (select, type) => (typeof selectedOverride === "string" && sourceType.value === type ? selectedOverride : select.value);
    const wanted = [[portSelect, pick(portSelect, "serial")], [ngtPortSelect, pick(ngtPortSelect, "ngt1")]];
    try {
      const ports = await invoke("nmea_ports");
      for (const [select, selected] of wanted) {
        select.replaceChildren(new Option("Select a COM port", ""));
        for (const port of ports) {
          select.add(new Option(`${port.name} · ${port.kind}`, port.name));
        }
        if (selected && !ports.some((port) => port.name === selected)) {
          select.add(new Option(`${selected} · saved (not currently detected)`, selected));
        }
        select.value = selected;
      }
      showSourceStatus(ports.length ? `${ports.length} serial port${ports.length === 1 ? "" : "s"} detected.` : "No serial ports detected.", ports.length ? "good" : "");
    } catch (error) {
      showSourceStatus(`Could not scan serial ports: ${error}`, "bad");
    }
  }
  // (not addEventListener("click", scanPorts): the click event would arrive as the port to keep)
  document.getElementById("nmea-scan-ports").addEventListener("click", () => scanPorts());
  document.getElementById("nmea-scan-ngt").addEventListener("click", () => scanPorts());

  function resetSourceForm() {
    editingId = null;
    sourceForm.reset();
    sourceType.value = "serial";
    sourceForm.elements.namedItem("baudRate").value = "4800";
    document.getElementById("nmea-form-title").textContent = "Add source";
    document.getElementById("nmea-source-save").textContent = "Add source";
    document.getElementById("nmea-source-cancel").hidden = true;
    syncTransportFields();
    portSelect.value = "";
    ngtPortSelect.value = "";
  }

  function editSource(source) {
    editingId = source.id;
    sourceName.value = source.name;
    sourceType.value = source.transport.type;
    if (source.transport.type === "serial") {
      sourceForm.elements.namedItem("baudRate").value = String(source.transport.baudRate);
    } else if (source.transport.type === "tcp") {
      sourceForm.elements.namedItem("address").value = source.transport.address;
    } else if (source.transport.type === "ngt1") {
      // the port is chosen once the list is filled (scanPorts below)
    } else {
      sourceForm.elements.namedItem("bindAddress").value = source.transport.bindAddress;
      sourceForm.elements.namedItem("sendTo").value = source.transport.sendTo ?? "";
    }
    document.getElementById("nmea-form-title").textContent = "Edit source";
    document.getElementById("nmea-source-save").textContent = "Save source";
    document.getElementById("nmea-source-cancel").hidden = false;
    syncTransportFields();
    if (source.transport.type === "serial" || source.transport.type === "ngt1") scanPorts(source.transport.port);
    sourceName.focus();
  }

  function renderSources() {
    sourceList.replaceChildren();
    if (!sources.length) {
      const empty = document.createElement("p");
      empty.className = "settings-note";
      empty.textContent = "No NMEA sources configured.";
      sourceList.append(empty);
      renderArbitration();
      return;
    }
    for (const [index, source] of sources.entries()) {
      const row = document.createElement("div");
      row.className = "nmea-source-row";
      const toggle = document.createElement("input");
      toggle.type = "checkbox";
      toggle.checked = source.enabled;
      toggle.setAttribute("aria-label", `Enable ${source.name}`);
      toggle.addEventListener("change", () => {
        saveSources(sources.map((item) => item.id === source.id
          ? { ...item, enabled: toggle.checked, useForNavigation: toggle.checked && item.useForNavigation }
          : item));
      });
      const description = document.createElement("div");
      description.className = "nmea-source-description";
      const name = document.createElement("b");
      name.textContent = source.name;
      const detail = document.createElement("span");
      detail.className = "wx-note";
      const endpoint = endpointOf(source.transport);
      const state = sourceStatuses.get(source.id);
      detail.classList.add("nmea-source-status");
      row.dataset.sourceId = source.id;
      detail.textContent = sourceStatusText(source, endpoint, state);
      const gps = document.createElement("div");
      gps.className = "nmea-gps";
      gps.hidden = true;
      const devices = document.createElement("div");
      devices.className = "nmea-gps nmea-n2k";
      devices.hidden = true;
      description.append(name, detail);
      renderGpsStreams(gps, source, state);
      renderN2kDevices(devices, state, source);
      const edit = document.createElement("button");
      edit.type = "button";
      edit.textContent = "Edit";
      edit.addEventListener("click", () => editSource(source));
      const up = document.createElement("button");
      up.type = "button";
      up.textContent = "↑";
      up.title = "Move earlier in automatic fallback order";
      up.disabled = index === 0;
      up.addEventListener("click", () => reorderSource(index, index - 1));
      const down = document.createElement("button");
      down.type = "button";
      down.textContent = "↓";
      down.title = "Move later in automatic fallback order";
      down.disabled = index === sources.length - 1;
      down.addEventListener("click", () => reorderSource(index, index + 1));
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "Remove";
      remove.addEventListener("click", () => {
        saveSources(sources.filter((item) => item.id !== source.id));
        if (editingId === source.id) resetSourceForm();
      });
      row.append(toggle, description, up, down, edit, remove, gps, devices);
      sourceList.append(row);
    }
    renderArbitration();
  }

  const GROUPS = [
    ["position", "Position"],
    ["motion", "COG / SOG"],
    ["heading", "Heading"],
    ["speedThroughWater", "Speed through water"],
    ["wind", "Wind"],
    ["depth", "Depth"],
    ["waterTemperature", "Water temperature"],
    ["weather", "Air pressure, temperature and humidity"],
    ["rateOfTurn", "Rate of turn"],
    ["attitude", "Heel and pitch"],
    ["rudder", "Rudder angle"],
    ["current", "Set and drift (measured)"],
    ["log", "Log and trip"],
    ["gnssQuality", "Position quality"],
    ["engine", "Engine and battery"],
  ];

  function renderArbitration() {
    failoverCheckbox.checked = arbitration.failoverEnabled !== false;
    staleAfterSelect.value = String(arbitration.staleAfterSeconds || 10);
    arbitrationBox.replaceChildren();
    for (const [key, label] of GROUPS) {
      const wrapper = document.createElement("label");
      wrapper.textContent = `${label} source`;
      const select = document.createElement("select");
      select.dataset.group = key;
      // short, so it fits the drawer's two columns; the title says what it means
      select.add(new Option("Automatic", ""));
      select.title = "Automatic: the first source in the source order that is giving this data";
      for (const source of sources) {
        const enabledNote = source.enabled ? "" : " · disabled";
        select.add(new Option(`${source.name}${enabledNote}`, source.id));
      }
      select.value = arbitration.preferredSources?.[key] || "";
      select.addEventListener("change", () => {
        const preferredSources = { ...arbitration.preferredSources, [key]: select.value };
        if (!select.value) delete preferredSources[key];
        saveSources(sources, { ...arbitration, preferredSources });
      });
      wrapper.append(select);
      arbitrationBox.append(wrapper);
    }
  }

  async function reorderSource(from, to) {
    const next = [...sources];
    const [source] = next.splice(from, 1);
    next.splice(to, 0, source);
    await saveSources(next);
  }

  function sourceStatusText(source, endpoint, state) {
    const age = state?.lastSeen ? Date.now() - Date.parse(state.lastSeen) : Infinity;
    const stale = source.enabled && state?.state === "receiving"
      && age > Number(arbitration.staleAfterSeconds || 10) * 1000;
    const status = !source.enabled ? "disabled" : stale ? "stale" : state?.state || "starting";
    const detail = stale ? `No valid data for ${Math.round(age / 1000)} s` : state?.detail;
    return `${endpoint} · ${status}${state ? ` · ${state.validSentences} valid / ${state.invalidSentences} invalid${detail ? ` · ${detail}` : ""}` : ""}`;
  }

  function updateSourceStatus(payload) {
    const source = sources.find((item) => item.id === payload.id);
    if (!source) return;
    const row = [...sourceList.querySelectorAll(".nmea-source-row")].find((item) => item.dataset.sourceId === payload.id);
    const label = row?.querySelector(".nmea-source-status");
    if (!label) return;
    label.textContent = sourceStatusText(source, endpointOf(source.transport), payload);
    renderGpsStreams(row.querySelector(".nmea-gps:not(.nmea-n2k)"), source, payload);
    renderN2kDevices(row.querySelector(".nmea-n2k"), payload, source);
  }

  /** Where a source connects: "COM4 · 4800 baud", "COM7 · NMEA 2000 (NGT-1)", a TCP address or UDP. */
  function endpointOf(transport) {
    if (transport.type === "serial") return `${transport.port} · ${transport.baudRate} baud`;
    if (transport.type === "ngt1") return `${transport.port} · NMEA 2000 (NGT-1)`;
    if (transport.type === "tcp") return transport.address;
    return `UDP ${transport.bindAddress}${transport.sendTo ? `, sends to ${transport.sendTo}` : ""}`;
  }

  // An NMEA 2000 input's data sources, as a plotter's: each kind of data on the network, the
  // device to take it from (Automatic, or one device; saved, and used within 2 s), and the one in
  // use; then the other devices on the network and any corrections made (n2k::Translator::status).
  function renderN2kDevices(box, state, source) {
    if (!box) return;
    const st = state?.n2k;
    box.hidden = !st || (!st.kinds?.length && !st.devices?.length && !st.notes?.length);
    if (box.hidden) return;
    // a device by name; one saved but not on the network now, by its identity or address
    const label = (key) => st.devices.find((d) => d.key === key)?.label
      || (key.startsWith("N2K@") ? `address ${key.slice(4)}` : `device ${key.replace(/^N2K-/, "")}`);
    const chosenOf = (k) => (k.kind === "position" ? source?.gpsStream : source?.n2kSources?.[k.kind]) || "";
    // position: in use is the GPS stream in use (or the only receiver)
    const inUseOf = (k) => {
      if (k.kind !== "position") return k.inUse;
      const stream = (state.gpsStreams || []).find((g) => g.inUse)?.key;
      if (stream) return st.devices.find((d) => d.stream === stream)?.key;
      return k.devices.length === 1 ? k.devices[0] : undefined;
    };
    const shape = JSON.stringify([st.kinds.map((k) => [k.kind, k.devices, chosenOf(k)]), st.devices.map((d) => [d.key, d.label, d.kinds.length, d.fresh]), st.notes]);
    if (box.dataset.shape !== shape) {
      box.dataset.shape = shape;
      const head = document.createElement("b");
      head.textContent = "NMEA 2000 data sources";
      const grid = document.createElement("div");
      grid.className = "nmea-n2k-grid";
      for (const k of st.kinds) {
        const title = document.createElement("label");
        title.textContent = k.title;
        const select = document.createElement("select");
        select.title = `Where ${k.title.toLowerCase()} comes from on this input. Automatic: the first device heard, until it goes quiet`;
        select.add(new Option("Automatic", ""));
        for (const key of k.devices) select.add(new Option(label(key), key));
        const chosen = chosenOf(k);
        if (chosen && !k.devices.includes(chosen)) select.add(new Option(`${label(chosen)} (not heard now)`, chosen));
        select.value = chosen;
        title.htmlFor = select.id = `n2k-${source.id}-${k.kind}`;
        select.addEventListener("change", async () => {
          const key = select.value || null;
          try {
            await invoke("nmea_n2k_source_set", { sourceId: source.id, kind: k.kind, key });
            if (k.kind === "position") source.gpsStream = key || undefined;
            else {
              source.n2kSources = { ...(source.n2kSources || {}) };
              if (key) source.n2kSources[k.kind] = key;
              else delete source.n2kSources[k.kind];
            }
            sources = sources.map((item) => (item.id === source.id ? { ...item, gpsStream: source.gpsStream, n2kSources: source.n2kSources } : item));
            if (saved) saved.nmeaSources = sources;
            box.dataset.shape = "";
            showSourceStatus(`${source.name}: ${k.title.toLowerCase()} from ${key ? label(key) : "the first device heard (automatic)"}.`, "good");
          } catch (error) {
            showSourceStatus(`Could not choose the source: ${error}`, "bad");
          }
        });
        const now = document.createElement("span");
        now.className = "wx-note";
        now.dataset.kind = k.kind;
        grid.append(title, select, now);
      }
      const parts = [head, grid];
      const others = st.devices.filter((d) => d.fresh && !d.kinds.length);
      if (others.length) {
        const also = document.createElement("div");
        also.className = "wx-note";
        also.textContent = `Also on the network: ${others.map((d) => d.label).join(", ")}`;
        parts.push(also);
      }
      if (st.notes.length) {
        const notes = document.createElement("ul");
        notes.className = "wx-note";
        for (const line of st.notes) {
          const item = document.createElement("li");
          item.textContent = line;
          notes.append(item);
        }
        parts.push(notes);
      }
      box.replaceChildren(...parts);
    }
    // what is in use now: Automatic names the device; a note only when something is wrong
    for (const k of st.kinds) {
      const span = box.querySelector(`span[data-kind="${k.kind}"]`);
      const auto = box.querySelector(`select[id="n2k-${source.id}-${k.kind}"]`)?.options[0];
      if (!span || !auto) continue;
      const chosen = chosenOf(k);
      const inUse = inUseOf(k);
      auto.textContent = !chosen && inUse ? `Automatic: ${label(inUse)}` : "Automatic";
      span.textContent = !inUse ? (chosen ? "not heard: no data" : "no data")
        : chosen && inUse !== chosen ? `not heard: using ${label(inUse)}` : "";
      span.classList.toggle("warn", Boolean(chosen && inUse !== chosen));
    }
  }

  // Two (or more) GPS receivers mixed on one input: the backend tells them apart by how they
  // format their fixes and uses one (marine_nmea::fixstreams); here they are listed, with a choice.
  const WORDS = ["", "One", "Two", "Three", "Four", "Five"];
  function renderGpsStreams(box, source, state) {
    if (!box) return;
    const streams = state?.gpsStreams || [];
    if (streams.length < 2 && !source.gpsStream) { box.hidden = true; return; }
    box.hidden = false;
    const name = (st) => `GPS ${st.letter} (${streamWhat(st, n2kStreamName(state, st.key))})`;
    const keys = streams.map((st) => `${st.key}:${st.letter}:${n2kStreamName(state, st.key) || ""}`).join(",") + `|${source.gpsStream || ""}`;
    if (box.dataset.keys !== keys) {
      box.dataset.keys = keys;
      box.replaceChildren();
      const head = document.createElement("b");
      head.textContent = streams.length > 1
        ? `${WORDS[streams.length] || streams.length} GPS receivers on this input`
        : "GPS receiver choice";
      const list = document.createElement("ul");
      const label = document.createElement("label");
      label.textContent = "Position from ";
      const select = document.createElement("select");
      select.add(new Option("Automatic (the best one)", ""));
      for (const st of streams) select.add(new Option(name(st), st.key));
      if (source.gpsStream && !streams.some((st) => st.key === source.gpsStream)) {
        select.add(new Option(`${source.gpsStream} (not heard now)`, source.gpsStream));
      }
      select.value = source.gpsStream || "";
      select.addEventListener("change", async () => {
        try {
          await invoke("nmea_gps_stream_set", { sourceId: source.id, key: select.value || null });
          source.gpsStream = select.value || undefined;
          sources = sources.map((item) => (item.id === source.id ? { ...item, gpsStream: source.gpsStream } : item));
          if (saved) saved.nmeaSources = sources;
          box.dataset.keys = "";
          showSourceStatus(select.value ? `${source.name}: position from ${select.selectedOptions[0].textContent}.` : `${source.name}: position from the best GPS.`, "good");
        } catch (error) {
          showSourceStatus(`Could not choose the GPS: ${error}`, "bad");
        }
      });
      label.append(select);
      const apart = document.createElement("span");
      apart.className = "wx-note nmea-gps-apart";
      // an NMEA 2000 input chooses its GPS in its data sources list
      if (source.transport.type === "ngt1") box.append(head, list, apart);
      else box.append(head, list, label, apart);
    }
    const list = box.querySelector("ul");
    list.replaceChildren(...streams.map((st) => {
      const li = document.createElement("li");
      const bits = [
        st.qualityName,
        st.satellites != null ? `${st.satellites} sats` : "",
        st.hdop != null ? `HDOP ${st.hdop}` : "",
        st.rate ? `${st.rate}/s` : "",
        st.backwards ? `${st.backwards} out of time order` : "",
      ].filter(Boolean);
      li.textContent = `${name(st)}: ${bits.join(" · ")} — ${!st.fresh ? "not heard" : st.inUse ? "in use" : "ignored"}`;
      li.classList.toggle("in-use", st.inUse);
      return li;
    }));
    // how far apart the two antennas' fixes are (a check on which is which)
    const [a, b] = streams.filter((st) => st.fresh && st.lat != null);
    const apart = box.querySelector(".nmea-gps-apart");
    if (a && b) {
      const dy = (a.lat - b.lat) * 111_120;
      const dx = (a.lon - b.lon) * 111_120 * Math.cos((a.lat * Math.PI) / 180);
      apart.textContent = `GPS ${a.letter} and ${b.letter} are ${Math.hypot(dx, dy).toFixed(1)} m apart.`;
    } else apart.textContent = "";
  }

  function renderNmeaData() {
    const observations = Object.entries(activeGroupSources).flatMap(([group, id]) => {
      const observation = latestObservations.get(id);
      if (!observation) return [];
      const fields = {
        position: ["lat", "lon", "datetime"],
        motion: ["cog", "sog"],
        heading: ["heading", "headingMag", "variation"],
        speedThroughWater: ["stw"],
        wind: ["aws", "awa", "tws", "twa", "twd"],
        depth: ["depth", "depthKeel", "depthSurface"],
        waterTemperature: ["waterTemp"],
        weather: ["pressure", "airTemp", "humidity"],
        rateOfTurn: ["rot"],
        attitude: ["heel", "pitch"],
        rudder: ["rudder"],
        current: ["set", "drift"],
        log: ["log", "trip"],
        gnssQuality: ["sats", "hdop", "fixDim", "posError"],
        engine: ["batteryV", "rpm"],
      }[group] || [];
      return [Object.fromEntries(fields.map((field) => [field, observation[field]]))];
    });
    const observation = Object.assign({}, ...observations);
    const labels = [
      ["Position", observation?.lat != null && observation?.lon != null
        ? `${observation.lat.toFixed(5)}, ${observation.lon.toFixed(5)}`
        : null],
      ["COG", observation?.cog != null ? `${observation.cog.toFixed(1)}°` : null],
      ["SOG", observation?.sog != null ? `${observation.sog.toFixed(2)} kn` : null],
      ["Heading", observation?.heading != null ? `${observation.heading.toFixed(1)}°T` : null],
      ["STW", observation?.stw != null ? `${observation.stw.toFixed(2)} kn` : null],
      ["Wind", observation?.aws != null ? `${observation.aws.toFixed(1)} kn @ ${observation.awa?.toFixed(0) ?? "—"}° apparent` : null],
      ["True wind", observation?.tws != null ? `${observation.tws.toFixed(1)} kn @ ${observation.twa?.toFixed(0) ?? observation.twd?.toFixed(0) ?? "—"}°` : null],
      ["Depth", observation?.depth != null ? `${observation.depth.toFixed(1)} m` : null],
      ["Water temp", observation?.waterTemp != null ? `${observation.waterTemp.toFixed(1)} °C` : null],
    ].filter(([, value]) => value != null);
    nmeaCurrentData.textContent = labels.length
      ? labels.map(([label, value]) => `${label} ${value}`).join(" · ")
      : "Waiting for supported data fields from enabled sources.";
  }

  async function saveSources(next, nextArbitration = arbitration) {
    const save = document.getElementById("nmea-source-save");
    save.disabled = true;
    showSourceStatus("Saving NMEA sources…");
    const ids = new Set(next.map((source) => source.id));
    nextArbitration = {
      ...nextArbitration,
      preferredSources: Object.fromEntries(
        Object.entries(nextArbitration.preferredSources || {}).filter(([, id]) => !id || ids.has(id)),
      ),
    };
    try {
      // the old statuses go before the sources restart, not after: the restarted sources report
      // while this call is still on its way back (a UDP source is listening at once), and
      // clearing afterwards threw those reports away, leaving the source at "starting" for good
      sourceStatuses = new Map();
      await invoke("nmea_sources_set", { sources: next, arbitration: nextArbitration });
      sources = next;
      arbitration = nextArbitration;
      renderAntennas();
      if (saved) {
        saved.nmeaSources = next;
        saved.nmeaArbitration = nextArbitration;
      }
      renderSources();
      renderActiveSources();
      renderNmeaData();
      showSourceStatus("NMEA sources saved.", "good");
    } catch (error) {
      showSourceStatus(`Could not save NMEA sources: ${error}`, "bad");
      renderSources();
    } finally {
      save.disabled = false;
    }
  }

  sourceForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!sourceForm.reportValidity()) return;
    let transport;
    if (sourceType.value === "serial") {
      transport = { type: "serial", port: portSelect.value, baudRate: Number(sourceForm.elements.namedItem("baudRate").value) };
    } else if (sourceType.value === "tcp") {
      transport = { type: "tcp", address: sourceForm.elements.namedItem("address").value.trim() };
    } else if (sourceType.value === "ngt1") {
      transport = { type: "ngt1", port: ngtPortSelect.value };
    } else {
      const sendTo = sourceForm.elements.namedItem("sendTo").value.trim();
      transport = { type: "udp", bindAddress: sourceForm.elements.namedItem("bindAddress").value.trim(), ...(sendTo ? { sendTo } : {}) };
    }
    const prior = sources.find((item) => item.id === editingId);
    const source = {
      id: editingId || `nmea-${crypto.randomUUID()}`,
      name: sourceName.value.trim(),
      enabled: prior?.enabled ?? true,
      useForNavigation: prior?.useForNavigation ?? !sources.some((item) => item.enabled && item.useForNavigation),
      transport,
      gpsStream: prior?.gpsStream,
    };
    const next = prior
      ? sources.map((item) => item.id === editingId ? source : item)
      : [...sources, source];
    await saveSources(next);
    if (sources.some((item) => item.id === source.id)) resetSourceForm();
  });
  document.getElementById("nmea-source-cancel").addEventListener("click", resetSourceForm);

  async function loadSources(scan = true) {
    try {
      if (scan) await scanPorts();
      const data = await invoke("nmea_sources_get");
      sources = data.sources || [];
      arbitration = data.arbitration || arbitration;
      sourceStatuses = new Map((data.statuses || []).map((item) => [item.id, item]));
      if (saved) {
        saved.nmeaSources = sources;
        saved.nmeaArbitration = arbitration;
      }
      renderSources();
      renderAntennas(true);
      renderActiveSources();
      renderNmeaData();
    } catch (error) {
      showSourceStatus(`Could not load NMEA sources: ${error}`, "bad");
    }
  }
  // the sources were changed (in this window or another): every window shows, and would save,
  // the same list. Without this a monitor window kept its old list and wrote it back whole the
  // next time anything was changed there
  listen("nmea-sources-changed", () => { loadSources(false); }).catch(() => {});
  listen("nmea-status", ({ payload }) => {
    if (payload?.id) {
      sourceStatuses.set(payload.id, payload);
      updateSourceStatus(payload);
      for (const st of payload.gpsStreams || []) knownStreams.set(`${payload.id}|${st.key}`, { ...st, sourceId: payload.id, name: n2kStreamName(payload, st.key) });
      renderAntennas();
    }
  }).catch((error) => showSourceStatus(`Could not subscribe to NMEA status: ${error}`, "bad"));
  // the sentences a source sent since the last event (about twice a second)
  listen("nmea-observation", ({ payload }) => {
    if (!payload?.sourceId) return;
    latestObservations.set(payload.sourceId, payload.observation || {});
    renderNmeaData();
  }).catch((error) => showSourceStatus(`Could not subscribe to NMEA data: ${error}`, "bad"));
  function renderActiveSources() {
    const labels = Object.entries(activeGroupSources).map(([group, id]) => {
      const source = sources.find((item) => item.id === id);
      const title = GROUPS.find(([key]) => key === group)?.[1] || group;
      return `${title}: ${source?.name || id}`;
    });
    nmeaActiveSources.textContent = labels.length
      ? `Active sources — ${labels.join(" · ")}`
      : "No fresh source currently selected for any data group.";
  }

  listen("nmea-mux-status", ({ payload }) => {
    if (!payload) return;
    activeGroupSources = payload.groupSources || {};
    renderActiveSources();
    for (const state of sourceStatuses.values()) updateSourceStatus(state);
    renderNmeaData();
  }).catch((error) => showSourceStatus(`Could not subscribe to NMEA multiplexer status: ${error}`, "bad"));
  failoverCheckbox.addEventListener("change", () => {
    saveSources(sources, { ...arbitration, failoverEnabled: failoverCheckbox.checked });
  });
  staleAfterSelect.addEventListener("change", () => {
    saveSources(sources, { ...arbitration, staleAfterSeconds: Number(staleAfterSelect.value) });
  });

  invoke("settings_get").then(async (settings) => {
    saved = settings;
    let profile = { ...EMPTY_PROFILE, ...(settings.vessel || {}) };
    if ((settings.schemaVersion || 0) < 1) {
      profile = { ...profile, ...profileFromLegacy(boat.get()) };
      const migrated = { ...settings, vessel: profile };
      try {
        await invoke("settings_save", { settings: migrated });
        saved = migrated;
      } catch (error) {
        showStatus(`Existing boat details loaded but could not be migrated: ${error}`, "bad");
      }
    }
    fill(profile);
    applyToBoat(profile);
    applyReferencePosition(profile);
    await loadSources();
  }).catch((error) => {
    showStatus(`Could not load vessel settings: ${error}`, "bad");
  });
}
