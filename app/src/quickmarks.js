// Number-key marks: keys 1 to 0 each drop a mark at the boat in one press, no dialog, with the
// symbol, colour and name set for that key in Settings › Number-key marks. Every use (Cruising,
// Fishing, Racing) has them. A key with nothing set does nothing but say so. Shift with the key
// drops it at the cursor instead (main.js), or at the point shown on a section (depthstack.js),
// which also drops them from its right-click menu. All go in the library's Inbox, and go to the Trash after 5 days unless moved to a folder.
//
// Mark styles: twenty in two sets of ten, picked for marks everywhere a type is chosen (the
// mark card, the selection's Type…, a section's right-click menu). Set 1 is the number keys
// (fishing marks to begin with); set 2 has no keys (navigation symbols to begin with). Both are
// set in Settings › Number-key marks and saved per computer (localStorage).

import { invoke } from "@tauri-apps/api/core";
import { MARK_SYMBOLS, SYMBOL_KINDS, symImage, symbolColour } from "./marksymbols.js";
import { POI_KINDS, poiImage } from "./poi.js";
import { iconSelect, imageUrl } from "./iconselect.js";
import { isoStamp } from "./timefmt.js";

const KEY = "racenav.quickmarks";
const KEY2 = "racenav.markstyles2";

/** Set 1, the number keys 1–0: fishing marks. */
export const FISHING_DEFAULTS = [
  ["sym-tri-up-f", "Fish"], ["sym-fish-2", "Fishing ground"], ["sym-bait", "Bait or school sign"], ["sym-birds", "Bird work"],
  ["sym-snag", "Snag"], ["sym-wreck", "Wreck"], ["sym-rock", "Reef or rock"], ["sym-pot", "Pot or line set"],
  ["sym-float-flag", "Float with flag"], ["sym-break", "Temperature break"],
].map(([kind, name]) => ({ kind, colour: "", name }));
/** Set 2, picked from lists only: navigation symbols. */
export const NAV_DEFAULTS = [
  ["waypoint", "Waypoint"], ["anchorage", "Anchorage"], ["sym-square", "Square"], ["sym-circle", "Circle"], ["sym-tri-up", "Triangle"],
  ["sym-diamond", "Diamond"], ["sym-cross", "Danger"], ["sym-flag", "Flag"], ["sym-star", "Star"], ["sym-x", "Event"],
].map(([kind, name]) => ({ kind, colour: "", name }));

// the plain marks a style may also be (besides the symbols and points of interest)
const PLAIN = { waypoint: "Waypoint", mark: "Racing mark", danger: "Danger" };
/** What a kind is called, or undefined for one a style can't be. */
export const styleLabel = (kind) => SYMBOL_KINDS[kind] ?? POI_KINDS[kind]?.[0] ?? PLAIN[kind];
const PLAIN_COLOUR = { waypoint: "#5b6b75", mark: "#e67e22", danger: "#c0392b" };

/** A style's picture (data URL): its symbol, point-of-interest badge, or a plain dot. */
export function styleIcon(kind, colour = "") {
  if (SYMBOL_KINDS[kind]) return imageUrl(symImage(`sym:${kind}:${colour || ""}`));
  if (POI_KINDS[kind]) return imageUrl(poiImage(`poi:${kind}`));
  if (typeof document === "undefined") return "";
  const c = document.createElement("canvas"); c.width = c.height = 48;
  const g = c.getContext("2d");
  g.beginPath(); g.arc(24, 24, 17, 0, 7); g.fillStyle = colour || PLAIN_COLOUR[kind] || "#e67e22"; g.fill();
  g.lineWidth = 4; g.strokeStyle = "#fff"; g.stroke();
  return c.toDataURL();
}
export const QUICK_KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"];
// the library's Inbox (groups.rs): kept 5 days unless moved to a folder
export const GROUP = "Inbox";

/** Ten slots of set 1 (key 1 first): { kind, colour, name } or null. */
export const defaultSlots = () => FISHING_DEFAULTS.map((s) => ({ ...s }));

/** Until 10 Dec 2026 key 1 was a filled triangle and the rest blank: still that, it takes the new defaults. */
const untouched = (v) => Array.isArray(v) && v[0]?.kind === "sym-tri-up-f" && !v[0].name && !v[0].colour && v.slice(1).every((s) => !s);

/** Ten slots read back from storage (set 1, or set 2 with its own defaults), anything unknown dropped. */
export function cleanSlots(v, defaults = FISHING_DEFAULTS) {
  if (!Array.isArray(v) || (defaults === FISHING_DEFAULTS && untouched(v))) return defaults.map((s) => ({ ...s }));
  return QUICK_KEYS.map((_, i) => {
    const s = v[i];
    if (!s || !styleLabel(s.kind)) return null;
    return { kind: s.kind, colour: /^#[0-9a-fA-F]{6}$/.test(s.colour ?? "") ? s.colour : "", name: String(s.name ?? "").slice(0, 60) };
  });
}

/** Both sets as saved on this computer: [set1, set2]. */
export function readStyles() {
  const read = (key, d) => { try { return cleanSlots(JSON.parse(localStorage.getItem(key) || "null"), d); } catch { return d.map((s) => ({ ...s })); } };
  return [read(KEY, FISHING_DEFAULTS), read(KEY2, NAV_DEFAULTS)];
}

/** The name a dropped mark gets: its own name, or the symbol's, then the time (so marks dropped in turn differ). */
export function markName(slot, when) {
  return `${slot.name.trim() || styleLabel(slot.kind)} ${isoStamp(when)}`;
}

/** Option values for the styles in a type list: "style:1:0" … "style:2:9". */
export const styleValue = (set, i) => `style:${set}:${i}`;
/** The style an option value stands for, or null. */
export function styleOf(value, styles = readStyles()) {
  const m = /^style:([12]):(\d)$/.exec(value ?? "");
  return m ? styles[Number(m[1]) - 1][Number(m[2])] ?? null : null;
}

/** Put the twenty styles at the top of a type <select> (once; again to refresh them). */
export function addStyleOptions(select, styles = readStyles()) {
  for (const og of select.querySelectorAll("optgroup.styles")) og.remove();
  const groups = [["Number-key marks (1–0)", 1], ["More marks", 2]].map(([label, set]) => {
    const og = document.createElement("optgroup");
    og.className = "styles";
    og.label = label;
    styles[set - 1].forEach((s, i) => {
      if (s) og.append(new Option(`${set === 1 ? `${QUICK_KEYS[i]}  ` : ""}${s.name.trim() || styleLabel(s.kind)}`, styleValue(set, i)));
    });
    return og;
  });
  const first = select.querySelector("optgroup, option:not([value=''])");
  for (const og of groups.reverse()) if (og.children.length) select.insertBefore(og, select.querySelector("optgroup.styles") ?? first);
}

/** The slot index for a keydown (top row or keypad 1–0), or -1. */
export function slotForKey(e) {
  const m = /^(?:Digit|Numpad)(\d)$/.exec(e.code ?? "");
  if (!m) return -1;
  return m[1] === "0" ? 9 : Number(m[1]) - 1;
}

export function setupQuickMarks({ getBoat, toast, refresh }) {
  let [slots, slots2] = readStyles();
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(slots)); localStorage.setItem(KEY2, JSON.stringify(slots2)); } catch { /* storage unavailable */ } };

  // at: [lon, lat], or null for the boat; how: what dropped it, for the notes; notes: more to keep with it
  // set: 1 (the keys) or 2
  async function dropAt(i, at, { how, notes, set = 1 } = {}) {
    const key = QUICK_KEYS[i];
    const s = (set === 2 ? slots2 : slots)[i];
    if (!s) { toast(set === 2 ? "That mark isn't set: Settings › Number-key marks" : `Key ${key} has no mark set: Settings › Number-key marks`, 4000); return; }
    const p = at ?? getBoat();
    if (!p) { toast("No boat position: no mark dropped", 3000); return; }
    const when = new Date();
    // "Dropped at the cursor 2026-12-10 18:42:05": where, and when (the key used doesn't matter)
    const stamp = isoStamp(when);
    const head = `Dropped ${how ?? (at ? "at the cursor" : "at the boat")} ${stamp}`;
    try {
      await invoke("mark_save", { mark: { name: markName(s, when), lat: p[1], lon: p[0], kind: s.kind, colour: s.colour, group: GROUP,
        created: Math.floor(when.getTime() / 1000), notes: notes ? `${notes}\n${head}` : head } });
      toast(`${s.name.trim() || styleLabel(s.kind)} dropped${at ? "" : " at the boat"} (${GROUP})`, 2500);
      refresh();
    } catch (err) {
      toast(`Could not drop the mark: ${err}`, 6000);
    }
  }
  const drop = (i) => dropAt(i, null);
  /** The styles that are set, set 1 first: { set, i, key (set 1 only), label, icon } (for menus). */
  function setSlots() {
    const one = (set) => (s, i) => (s ? [{ set, i, key: set === 1 ? QUICK_KEYS[i] : "", label: s.name.trim() || styleLabel(s.kind), icon: styleIcon(s.kind, s.colour) }] : []);
    return [...slots.flatMap(one(1)), ...slots2.flatMap(one(2))];
  }

  // ---------- Settings › Number-key marks: both sets ------------------------------------
  const host = document.getElementById("quickmarks-settings");
  if (host) {
    const icon = (kind, colour) => (kind ? styleIcon(kind, colour) : "");
    const kindColour = (k) => (SYMBOL_KINDS[k] ? symbolColour(k) : POI_KINDS[k]?.[1] ?? PLAIN_COLOUR[k] ?? "#888888");
    host.innerHTML = "";
    const row = (list, set, i) => {
      const key = QUICK_KEYS[i];
      const what = set === 1 ? `key ${key}` : `mark ${i + 1} of the second set`;
      const r = document.createElement("div");
      r.className = "qm-row";
      r.innerHTML = `<kbd class="qm-key">${set === 1 ? key : "·"}</kbd><select class="qm-kind" aria-label="Symbol for ${what}"></select>
        <input class="qm-colour" type="color" aria-label="Colour for ${what}" title="Colour (the symbol's own colour until changed)">
        <input class="qm-name" type="text" maxlength="60" aria-label="Name for ${what}" placeholder="Name">
        <button type="button" class="qm-reset" title="Back to this one's default">↺</button>`;
      const sel = r.querySelector(".qm-kind");
      sel.append(new Option("— none —", ""));
      const plain = document.createElement("optgroup");
      plain.label = "Marks";
      for (const [k, label] of Object.entries(PLAIN)) plain.append(new Option(label, k));
      sel.append(plain);
      const groups = new Map();
      for (const [k, label, grp] of MARK_SYMBOLS) {
        if (!groups.has(grp)) { const og = document.createElement("optgroup"); og.label = grp; groups.set(grp, og); sel.append(og); }
        groups.get(grp).append(new Option(label, k));
      }
      const poi = document.createElement("optgroup");
      poi.label = "Points of interest";
      for (const [k, [label]] of Object.entries(POI_KINDS)) poi.append(new Option(label, k));
      sel.append(poi);
      const col = r.querySelector(".qm-colour"), name = r.querySelector(".qm-name");
      sel.value = list[i]?.kind ?? "";
      const picker = iconSelect(sel, (v) => icon(v, list[i]?.colour));
      const show = () => {
        const cur = list[i];
        col.disabled = name.disabled = !cur || !!POI_KINDS[cur.kind];
        col.value = cur ? cur.colour || kindColour(cur.kind) : "#888888";
        name.value = cur?.name ?? "";
        name.placeholder = cur ? styleLabel(cur.kind) : "Name";
        sel.value = cur?.kind ?? "";
      };
      show();
      sel.onchange = () => {
        list[i] = sel.value ? { kind: sel.value, colour: list[i]?.colour ?? "", name: list[i]?.name ?? "" } : null;
        save(); show(); picker?.refresh?.();
      };
      col.onchange = () => { if (!list[i]) return; list[i].colour = col.value; save(); picker?.refresh?.(true); };
      name.onchange = () => { if (!list[i]) return; list[i].name = name.value.trim(); save(); };
      r.querySelector(".qm-reset").onclick = () => { list[i] = { ...(set === 1 ? FISHING_DEFAULTS : NAV_DEFAULTS)[i] }; save(); show(); picker?.refresh?.(true); };
      return r;
    };
    const head = (t, note) => {
      const h = document.createElement("div");
      h.className = "qm-head";
      h.innerHTML = `<b></b><small class="wx-note"></small>`;
      h.querySelector("b").textContent = t;
      h.querySelector("small").textContent = note;
      host.append(h);
    };
    head("Set 1: the number keys", "1 to 0 drop these at the boat, Shift with the key at the mouse.");
    QUICK_KEYS.forEach((_, i) => host.append(row(slots, 1, i)));
    head("Set 2: picked from lists", "Offered with set 1 wherever a mark's type is chosen, and on a section's right-click menu.");
    QUICK_KEYS.forEach((_, i) => host.append(row(slots2, 2, i)));
  }

  return { drop, dropAt, setSlots };
}
