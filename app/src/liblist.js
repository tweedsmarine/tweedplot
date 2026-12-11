// One list for every kind of library object (marks, routes, tracks, routings, barriers):
// the same search, filter chips, sort, count, selection and actions in every tab, and a
// list that draws only the rows on screen, so 80,000 marks scroll as smoothly as eight.
//
//   const list = libList(el, {
//     key: "marks",                         // filters and sort are remembered under this
//     noun: ["mark", "marks"],
//     search: (item, q) => …,               // q is lower case
//     filters: [{ key, label, type: "choice" | "multi" | "toggle" | "dates", options: (items) => [[value, label, count]], test: (item, value) => bool }],
//     sorts: [{ key, label, cmp }],
//     row: { render: (item, el) => …, click: (item) => … },
//     actions: [{ label, title, run: (items, value) => …, input?: { type: "text" | "select" | "colour", label, options }, confirm?: (items) => "question" }],
//     empty: () => "text",
//     changed: (filtered) => …,             // after every change of items, search or filters
//   });
//   list.setItems(items); list.filtered(); list.selected();
//
// As a table (the Library view uses the whole window): give columns, and the list is a table
// with a heading to sort by, rows picked as in the Marks table (click, Ctrl, Shift; double-click
// does row.click), the details of the one picked under it, and a list down the side to narrow it:
//     columns: [{ id, label, w: "120px" | "minmax(…)", text: (x) => "…", key?: (x) => sortable,
//                 sort?: (a, b) => n, num?: true, cell?: (x, el) => … }],
//     details: (x, el) => …,                // the one picked
//     side: { title, options: (items) => [{ v, label, n, depth }], test: (x, v) => bool },

import { iconSelect } from "./iconselect.js";
import { sharedTest, onShared, sharedState, setShared, sharedActive, clearShared, registerList, tabChanged } from "./libfilter.js";

// the filters that moved to the shared bar above the tabs (libfilter.js)
const SHARED_KEYS = ["months", "dates", "trip", "view"];
function splitShared(f) {
  const tab = { ...f }, g = {};
  for (const k of SHARED_KEYS) if (k in tab) { g[k] = tab[k]; delete tab[k]; }
  return [tab, g];
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export { MONTHS };

const fmtN = (n) => n.toLocaleString();
const esc = (t) => String(t ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

/** Month and date tests for an item's time (Unix seconds; 0 or null: unknown, never matched). */
/** Months in season order: round the year from after the longest gap (Nov, Dec, Jan, not Jan, Nov, Dec). */
export function seasonOrder(months) {
  const m = [...months].sort((a, b) => a - b);
  if (m.length < 2) return m;
  let best = 0, start = 0;
  for (let i = 0; i < m.length; i++) {
    const gap = (m[(i + 1) % m.length] - m[i] + 12) % 12 || 12;
    if (gap > best) { best = gap; start = (i + 1) % m.length; }
  }
  return [...m.slice(start), ...m.slice(0, start)];
}

export function monthTest(t, months) {
  if (!t || !months?.length) return !months?.length;
  return months.includes(new Date(t * 1000).getMonth());
}
export function dateTest(t, range) {
  if (!range || (!range.from && !range.to)) return true;
  if (!t) return false;
  const d = new Date(t * 1000).toISOString().slice(0, 10);
  return (!range.from || d >= range.from) && (!range.to || d <= range.to);
}

/** A filter's choices A to Z (numbers in number order: "Set 9" before "Set 10"), unless it keeps its own order. */
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
function byLabel(opts, f) {
  return f.keepOrder ? opts : [...opts].sort((a, b) => collator.compare(String(a[1] ?? ""), String(b[1] ?? "")));
}

export function libList(root, cfg) {
  const TABLE = !!cfg.columns?.length;
  const ROW = TABLE ? 30 : cfg.rowHeight ?? 42;
  const [one, many] = cfg.noun ?? ["item", "items"];
  const KEY = `racenav.list.${cfg.key}`;
  let state = { q: "", sort: cfg.sorts?.[0]?.key ?? "", f: {}, col: null, side: null, colW: {} };
  try { Object.assign(state, JSON.parse(localStorage.getItem(KEY) || "{}")); } catch { /* storage unavailable */ }
  state.q = ""; // a search isn't kept from one session to the next
  if (cfg.shared) {
    // filters set in this tab before they were shared move to the shared bar
    const [tab, g] = splitShared(state.f);
    state.f = tab;
    if (Object.keys(g).length && !sharedActive()) setShared(g);
  }
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify({ sort: state.sort, f: state.f, col: state.col, side: state.side, colW: state.colW })); } catch { /* ignore */ } };

  let items = [], shown = [];
  const sel = new Set();

  root.classList.add("ll");
  root.innerHTML = `
    <div class="ll-top"><input class="ll-search grow" type="search" placeholder="Find" /><select class="ll-sort" title="Order"></select><button class="ll-ftog" title="Show every filter (the ones in use always show, with ✕ to clear them)">Filters <span class="ll-fn"></span>▾</button></div>
    <div class="ll-chips"></div>
    <div class="ll-count"><span class="ll-n grow"></span><button class="ll-all" title="Tick every one listed">Select all</button></div>
    <div class="ll-bar" hidden><span class="ll-sel"></span><span class="ll-acts"></span><button class="ll-none" title="Untick them all">✕</button></div>
    <div class="ll-ask" hidden></div>
    ${TABLE ? `<div class="ll-grid"><div class="ll-th" role="row"></div><div class="ll-scroll" tabindex="0"><div class="ll-space"></div></div></div>
    <div class="ll-details"></div><nav class="ll-side"${cfg.side ? "" : " hidden"}></nav>` : `<div class="ll-scroll"><div class="ll-space"></div></div>`}`;
  root.classList.toggle("ll-table", TABLE);
  // the columns: their own widths, or the width a column was dragged to (kept with the list)
  if (!state.colW || typeof state.colW !== "object") state.colW = {};
  const colW = (c) => (state.colW[c.id] ? `${state.colW[c.id]}px` : c.w ?? "minmax(80px, 1fr)");
  const leastW = (c) => state.colW[c.id] || Number((/(\d+)px/.exec(c.w ?? "") ?? [])[1]) || 80;
  function layoutCols() {
    root.style.setProperty("--ll-cols", cfg.columns.map(colW).join(" "));
    // the heading and the rows are as wide as the columns' least widths (then scroll sideways)
    root.style.setProperty("--ll-minw", `${cfg.columns.reduce((n, c) => n + leastW(c), 0)}px`);
  }
  if (TABLE) layoutCols();
  const $ = (s) => root.querySelector(s);
  const sideNav = root.querySelector(".ll-side");
  const search = $(".ll-search"), sortSel = $(".ll-sort"), chips = $(".ll-chips"), scroll = $(".ll-scroll"), space = $(".ll-space");
  // Filters: closed, only the filters in use show (so it's always clear why something isn't
  // listed); open, every filter, the Whole library ones above the tabs too. One state for every
  // list in the drawer.
  const ftog = $(".ll-ftog");
  const pane = root.closest(".pane");
  const filtersOpen = () => !!pane?.classList.contains("ll-fopen");
  const syncFtog = () => {
    const n = (cfg.filters ?? []).filter(active).length + (cfg.shared && sharedActive() ? 1 : 0);
    ftog.querySelector(".ll-fn").textContent = n ? `(${n}) ` : "";
    ftog.classList.toggle("on", filtersOpen());
    ftog.hidden = !(cfg.filters?.length || cfg.shared);
  };
  ftog.onclick = () => {
    pane?.classList.toggle("ll-fopen");
    for (const t of pane?.querySelectorAll(".ll-ftog") ?? []) t.classList.toggle("on", filtersOpen());
  };
  search.placeholder = cfg.searchPlaceholder ?? `Find a ${one}`;
  for (const s of cfg.sorts ?? []) sortSel.append(new Option(s.label, s.key));
  sortSel.hidden = !(cfg.sorts?.length > 1);
  sortSel.value = state.sort;

  // ---------- filtering ----------
  function active(f) {
    const v = state.f[f.key];
    return f.type === "multi" ? v?.length > 0 : f.type === "dates" ? !!(v?.from || v?.to) : f.type === "toggle" ? !!v : v != null && v !== "";
  }
  function apply() {
    const q = state.q.trim().toLowerCase();
    const fs = (cfg.filters ?? []).filter(active);
    const g = cfg.shared;
    const sd = cfg.side && state.side != null ? state.side : null;
    shown = items.filter((x) => (!q || cfg.search(x, q)) && fs.every((f) => f.test(x, state.f[f.key])) && (!g || sharedTest(x, g)) && (sd == null || cfg.side.test(x, sd)));
    const s = cfg.sorts?.find((x) => x.key === state.sort);
    const c = TABLE && state.col ? cfg.columns.find((x) => x.id === state.col.id) : null;
    if (c) {
      const d = state.col.dir;
      if (c.sort) shown.sort((a, b) => d * c.sort(a, b));
      else {
        const f = c.key ?? ((x) => String(c.text?.(x) ?? "").toLowerCase());
        const k = new Map(shown.map((x) => [x.id, f(x)]));
        shown.sort((a, b) => { const x = k.get(a.id), y = k.get(b.id); return d * (x < y ? -1 : x > y ? 1 : 0); });
      }
    } else if (s) shown.sort(s.cmp);
    // the selection follows the list: what's no longer listed is let go
    const ids = new Set(shown.map((x) => x.id));
    for (const id of [...sel]) if (!ids.has(id)) sel.delete(id);
    renderChips();
    renderCount();
    renderRows(true);
    if (TABLE) { renderHead(); renderSide(); renderDetails(); }
    cfg.changed?.(shown);
    tabChanged();
  }

  // ---------- chips ----------
  let pop = null;
  function closePop() { pop?.remove(); pop = null; }
  document.addEventListener("pointerdown", (e) => { if (pop && !pop.contains(e.target) && !e.target.closest(".ll-chip")) closePop(); });
  function chipText(f) {
    const v = state.f[f.key];
    if (!active(f)) return f.label;
    if (f.type === "toggle") return f.label;
    if (f.type === "multi") return f.months ? seasonOrder(v).map((m) => MONTHS[m]).join(", ") : `${f.label}: ${v.length}`;
    if (f.type === "dates") return `${v.from || "…"} – ${v.to || "…"}`;
    const o = f.options(items).find((x) => String(x[0]) === String(v));
    return `${f.label}: ${o ? o[1] : v}`;
  }
  // ---------- saved filters ("Tuna season"): the same in every library, kept per list ----------
  const SAVED = `racenav.saved.${cfg.key}`;
  const loadSaved = () => { try { return JSON.parse(localStorage.getItem(SAVED) || "[]"); } catch { return []; } };
  const storeSaved = (v) => { try { localStorage.setItem(SAVED, JSON.stringify(v)); } catch { /* ignore */ } };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const savedParts = (x) => { const [tab, moved] = splitShared(x.f ?? {}); return [tab, { ...moved, ...(x.g ?? {}) }]; };
  const matches = (x) => { const [tab, g] = savedParts(x); return same(tab, state.f) && (!cfg.shared || same(g, sharedState())); };
  const anyActive = () => (cfg.filters ?? []).some(active) || (cfg.shared && sharedActive());
  const currentSaved = () => (anyActive() ? loadSaved().find(matches) : null);
  function openSaved(chip) {
    closePop();
    pop = document.createElement("div");
    pop.className = "ll-pop ll-saved";
    pop.dataset.key = "__saved";
    const list = loadSaved();
    for (const x of list) {
      const o = document.createElement("button");
      o.className = "ll-opt";
      o.classList.toggle("on", matches(x));
      o.title = "Use these filters";
      o.innerHTML = `<span class="grow"></span><span class="ll-x" title="Forget this saved filter">✕</span>`;
      o.firstChild.textContent = x.name;
      o.onclick = (e) => {
        if (e.target.closest(".ll-x")) { storeSaved(loadSaved().filter((y) => y.name !== x.name)); openSaved(chip); renderChips(); return; }
        const [tab, g] = savedParts(x);
        state.f = JSON.parse(JSON.stringify(tab));
        if (cfg.shared) setShared(g);
        if (x.sort && (cfg.sorts ?? []).some((s) => s.key === x.sort)) { state.sort = x.sort; sortSel.value = x.sort; }
        save(); closePop(); apply();
      };
      pop.append(o);
    }
    if (!list.length) pop.insertAdjacentHTML("beforeend", `<div class="wx-note">No saved filters yet. Set the filters you want, then save them here with a name, e.g. Tuna season.</div>`);
    if (anyActive()) {
      const row = document.createElement("div");
      row.className = "wx-row";
      row.innerHTML = `<input type="text" class="grow" placeholder="Name, e.g. Tuna season" /><button class="on">Save</button>`;
      const inp = row.querySelector("input"), ok = row.querySelector("button");
      inp.value = currentSaved()?.name ?? "";
      ok.onclick = () => {
        const name = inp.value.trim();
        if (!name) { inp.focus(); return; }
        storeSaved([...loadSaved().filter((y) => y.name !== name), { name, f: JSON.parse(JSON.stringify(state.f)), g: cfg.shared ? JSON.parse(JSON.stringify(sharedState())) : undefined, sort: state.sort }].sort((a, b) => a.name.localeCompare(b.name)));
        closePop(); renderChips();
      };
      inp.onkeydown = (e) => { if (e.key === "Enter") ok.click(); };
      const lab = document.createElement("div");
      lab.className = "wx-note";
      lab.textContent = "Save the filters set now:";
      pop.append(lab, row);
      setTimeout(() => inp.focus(), 0);
    }
    root.append(pop);
    const r = chip.getBoundingClientRect(), rr = root.getBoundingClientRect();
    pop.style.left = `${Math.max(0, Math.min(r.left - rr.left, rr.width - 240))}px`;
    pop.style.top = `${r.bottom - rr.top + 4}px`;
  }

  function renderChips() {
    chips.innerHTML = "";
    queueMicrotask(syncFtog);
    // (saved filters are now one list for the whole library, on the shared bar: libfilter.js)
    if (cfg.filters?.length && cfg.saved === true) {
      const b = document.createElement("button");
      const cur = currentSaved();
      b.className = "ll-chip ll-saved-chip";
      b.classList.toggle("on", !!cur);
      b.title = "Saved filters: use one, or save the filters set now with a name";
      b.innerHTML = `<span></span> ▾`;
      b.firstChild.textContent = cur ? `★ ${cur.name}` : "★ Saved";
      b.onclick = () => { if (pop?.dataset.key === "__saved") closePop(); else openSaved(b); };
      chips.append(b);
    }
    for (const f of cfg.filters ?? []) {
      if (f.hidden?.() && !active(f)) continue; // a filter that has nothing to offer yet (a drawn box)
      const b = document.createElement("button");
      b.className = "ll-chip";
      b.classList.toggle("on", active(f));
      b.title = f.title ?? "";
      b.innerHTML = `<span></span>${f.type === "toggle" ? "" : " ▾"}`;
      b.firstChild.textContent = chipText(f);
      b.onclick = () => {
        if (f.type === "toggle") { state.f[f.key] = !state.f[f.key]; save(); apply(); return; }
        if (pop?.dataset.key === f.key) { closePop(); return; }
        openPop(f, b);
      };
      if (active(f) && f.type !== "toggle") {
        const x = document.createElement("span");
        x.className = "ll-x";
        x.textContent = "✕";
        x.title = "Clear this filter";
        x.onclick = (e) => { e.stopPropagation(); delete state.f[f.key]; save(); closePop(); apply(); };
        b.append(x);
      }
      chips.append(b);
    }
    if ((cfg.filters ?? []).some(active)) {
      const c = document.createElement("button");
      c.className = "ll-chip ll-clear";
      c.textContent = "Clear filters";
      c.onclick = () => { state.f = {}; save(); closePop(); apply(); };
      chips.append(c);
    }
  }
  function openPop(f, chip) {
    closePop();
    pop = document.createElement("div");
    pop.className = "ll-pop";
    pop.dataset.key = f.key;
    const v = state.f[f.key];
    if (f.type === "choice") {
      const opts = byLabel(f.options(items), f);
      for (const [val, label, count] of opts) {
        const o = document.createElement("button");
        o.className = "ll-opt";
        o.classList.toggle("on", String(v) === String(val));
        o.innerHTML = `<span class="grow"></span><small></small>`;
        o.firstChild.textContent = label;
        o.lastChild.textContent = count != null ? fmtN(count) : "";
        o.onclick = () => { state.f[f.key] = val; save(); closePop(); apply(); };
        pop.append(o);
      }
      if (!opts.length) pop.innerHTML = `<div class="wx-note">Nothing to choose from.</div>`;
    } else if (f.type === "multi") {
      const grid = document.createElement("div");
      grid.className = "ll-months";
      const cur = new Set(v ?? []);
      (f.months ? MONTHS.map((m, i) => [i, m]) : byLabel(f.options(items), f)).forEach(([val, label]) => {
        const o = document.createElement("button");
        o.textContent = label;
        o.classList.toggle("on", cur.has(val));
        o.onclick = () => {
          if (cur.has(val)) cur.delete(val); else cur.add(val);
          o.classList.toggle("on", cur.has(val));
          state.f[f.key] = [...cur].sort((a, b) => a - b);
          save(); apply();
          chip.firstChild.textContent = chipText(f);
        };
        grid.append(o);
      });
      pop.append(grid);
      if (f.note) { const n = document.createElement("div"); n.className = "wx-note"; n.textContent = f.note; pop.append(n); }
    } else if (f.type === "dates") {
      pop.innerHTML = `<div class="wx-row"><label>From</label><input type="date" class="ll-from"></div><div class="wx-row"><label>To</label><input type="date" class="ll-to"></div>`;
      if (f.note) { const n = document.createElement("div"); n.className = "wx-note"; n.textContent = f.note; pop.append(n); }
      const from = pop.querySelector(".ll-from"), to = pop.querySelector(".ll-to");
      from.value = v?.from ?? ""; to.value = v?.to ?? "";
      const set = () => { state.f[f.key] = { from: from.value, to: to.value }; save(); apply(); };
      from.onchange = set; to.onchange = set;
    }
    root.append(pop);
    const r = chip.getBoundingClientRect(), rr = root.getBoundingClientRect();
    pop.style.left = `${Math.max(0, Math.min(r.left - rr.left, rr.width - 240))}px`;
    pop.style.top = `${r.bottom - rr.top + 4}px`;
  }

  // ---------- count, selection, actions ----------
  function renderCount() {
    $(".ll-n").textContent = items.length === shown.length ? `${fmtN(items.length)} ${items.length === 1 ? one : many}` : `${fmtN(shown.length)} of ${fmtN(items.length)} ${many}`;
    $(".ll-all").hidden = !shown.length || !cfg.actions?.length;
    $(".ll-all").textContent = shown.length === items.length ? "Select all" : `Select these ${fmtN(shown.length)}`;
    const bar = $(".ll-bar");
    bar.hidden = !sel.size;
    $(".ll-count").hidden = !!sel.size;
    if (!sel.size) { $(".ll-ask").hidden = true; return; }
    $(".ll-sel").textContent = `${fmtN(sel.size)} selected`;
    const acts = $(".ll-acts");
    acts.innerHTML = "";
    for (const a of cfg.actions ?? []) {
      const b = document.createElement("button");
      b.textContent = a.label;
      b.title = a.title ?? "";
      if (a.danger) b.classList.add("warn");
      b.onclick = () => ask(a);
      acts.append(b);
    }
  }
  /** An action's question (confirm) or input (group name, type, colour), in place, then run it. */
  function ask(a) {
    const picked = shown.filter((x) => sel.has(x.id));
    const box = $(".ll-ask");
    const go = async (value) => {
      box.hidden = true;
      await a.run(picked, value);
    };
    if (!a.confirm && !a.input) { go(); return; }
    box.hidden = false;
    box.innerHTML = "";
    const q = document.createElement("span");
    q.className = "grow";
    q.textContent = a.confirm ? a.confirm(picked) : `${a.input.label} for ${fmtN(picked.length)} ${picked.length === 1 ? one : many}:`;
    box.append(q);
    let inp = null;
    if (a.input) {
      if (a.input.type === "select") {
        inp = a.input.select ? a.input.select() : document.createElement("select");
        if (!a.input.select) for (const [v, t] of a.input.options()) inp.append(new Option(t, v));
      } else {
        inp = document.createElement("input");
        inp.type = a.input.type === "colour" ? "color" : "text";
        if (a.input.list) {
          const id = `ll-dl-${cfg.key}`;
          let dl = document.getElementById(id);
          if (!dl) { dl = document.createElement("datalist"); dl.id = id; document.body.append(dl); }
          dl.innerHTML = a.input.list().map((v) => `<option value="${esc(v)}">`).join("");
          inp.setAttribute("list", id);
        }
        if (a.input.value) inp.value = a.input.value(picked);
      }
      box.append(inp);
      // a list of symbols shows each one's picture (iconselect.js)
      if (a.input.icons) iconSelect(inp, a.input.icons).refresh?.();
      else setTimeout(() => inp.focus(), 0);
      inp.onkeydown = (e) => { if (e.key === "Enter") ok.click(); if (e.key === "Escape") no.click(); };
    }
    const ok = document.createElement("button");
    ok.textContent = a.okLabel ?? (a.confirm ? a.label : "Apply");
    ok.className = a.danger ? "on warn" : "on";
    ok.onclick = () => go(inp?.value);
    const no = document.createElement("button");
    no.textContent = a.confirm ? "Keep" : "Cancel";
    no.onclick = () => { box.hidden = true; };
    box.append(ok, no);
  }
  $(".ll-all").onclick = () => { for (const x of shown) sel.add(x.id); renderCount(); renderRows(); };
  $(".ll-none").onclick = () => { sel.clear(); renderCount(); renderRows(); };

  // ---------- rows: only those on screen ----------
  let drawn = new Map();
  function renderRows(reset = false) {
    if (reset) { for (const el of drawn.values()) el.remove(); drawn.clear(); }
    space.style.height = `${shown.length * ROW}px`;
    let empty = scroll.querySelector(".ll-empty");
    if (!shown.length) {
      if (!empty) { empty = document.createElement("div"); empty.className = "ll-empty wx-note"; scroll.append(empty); }
      empty.textContent = items.length ? `No ${many} match the search and filters.` : cfg.empty?.() ?? `No ${many}.`;
    } else empty?.remove();
    const top = scroll.scrollTop, h = scroll.clientHeight || 400;
    const a = Math.max(0, Math.floor(top / ROW) - 5), b = Math.min(shown.length, Math.ceil((top + h) / ROW) + 5);
    const want = new Set();
    for (let i = a; i < b; i++) {
      const x = shown[i];
      want.add(x.id);
      let el = drawn.get(x.id);
      if (!el && TABLE) {
        el = document.createElement("div");
        el.className = "ll-row ll-trow";
        el.dataset.id = x.id;
        el.setAttribute("role", "row");
        for (const c of cfg.columns) {
          const td = document.createElement("div");
          td.className = `ll-c${c.num ? " num" : ""}`;
          if (c.cell) c.cell(x, td);
          else { td.textContent = c.text?.(x) ?? ""; td.title = td.textContent; }
          el.append(td);
        }
        el.onclick = (e) => { if (!e.target.closest("button, input, select, textarea, a")) pickRow(x.id, e); };
        el.ondblclick = (e) => { if (!e.target.closest("button, input, select, textarea, a")) cfg.row?.click?.(x); };
        space.append(el);
        drawn.set(x.id, el);
      }
      if (!el) {
        el = document.createElement("div");
        el.className = "ll-row";
        el.dataset.id = x.id;
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.className = "ll-tick";
        cb.title = "Select";
        cb.hidden = !cfg.actions?.length;
        cb.onclick = (e) => {
          e.stopPropagation();
          if (cb.checked) sel.add(x.id); else sel.delete(x.id);
          renderCount();
        };
        const body = document.createElement("div");
        body.className = "ll-body";
        el.append(cb, body);
        cfg.row.render(x, body, el);
        if (cfg.row.click) body.querySelector(".main")?.addEventListener("click", () => cfg.row.click(x));
        space.append(el);
        drawn.set(x.id, el);
      }
      el.style.top = `${i * ROW}px`;
      const tick = el.querySelector(".ll-tick");
      if (tick) tick.checked = sel.has(x.id);
      el.classList.toggle("picked", sel.has(x.id));
      cfg.row?.update?.(x, el);
    }
    for (const [id, el] of drawn) if (!want.has(id)) { el.remove(); drawn.delete(id); }
  }
  let raf = 0;
  scroll.addEventListener("scroll", () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; renderRows(); }); });
  new ResizeObserver(() => renderRows()).observe(scroll);

  // ---------- the table: heading, picking rows, the side list, the details ----------
  let anchorId = null, resizing = false;
  function renderHead() {
    const th = $(".ll-th");
    th.innerHTML = "";
    for (const c of cfg.columns) {
      const h = document.createElement("div");
      h.className = `ll-hc${c.num ? " num" : ""}`;
      const lab = document.createElement("span");
      lab.className = "ll-hl";
      lab.textContent = c.label ?? "";
      h.append(lab);
      h.title = c.title ?? (c.label ? `Sort by ${c.label.toLowerCase()} (again: the other way)` : "");
      if (state.col?.id === c.id) lab.dataset.sort = state.col.dir > 0 ? "▲" : "▼";
      if (c.text || c.key || c.sort) {
        h.onclick = () => {
          if (resizing) return;
          state.col = { id: c.id, dir: state.col?.id === c.id ? -state.col.dir : c.num ? -1 : 1 };
          save(); apply();
        };
      } else h.classList.add("plain");
      // the column's right edge: drag to resize it; double-click puts it back
      const rz = document.createElement("span");
      rz.className = "lv-rz";
      rz.title = "Drag to make the column wider or narrower (double-click: back to its own width)";
      rz.onclick = (e) => e.stopPropagation();
      rz.onpointerdown = (e) => {
        e.preventDefault(); e.stopPropagation();
        rz.setPointerCapture?.(e.pointerId);
        const x0 = e.clientX, w0 = h.getBoundingClientRect().width;
        resizing = true;
        const move = (ev) => { state.colW[c.id] = Math.max(24, Math.round(w0 + ev.clientX - x0)); layoutCols(); };
        const up = () => { rz.removeEventListener("pointermove", move); save(); setTimeout(() => { resizing = false; }, 0); };
        rz.addEventListener("pointermove", move);
        rz.addEventListener("pointerup", up, { once: true });
      };
      rz.ondblclick = (e) => { e.stopPropagation(); delete state.colW[c.id]; save(); layoutCols(); };
      h.append(rz);
      th.append(h);
    }
  }
  function pickRow(id, e = {}) {
    if (e.shiftKey && anchorId != null) {
      const a = shown.findIndex((x) => x.id === anchorId), b = shown.findIndex((x) => x.id === id);
      if (!(e.ctrlKey || e.metaKey)) sel.clear();
      if (a >= 0 && b >= 0) for (let i = Math.min(a, b); i <= Math.max(a, b); i++) sel.add(shown[i].id);
    } else if (e.ctrlKey || e.metaKey) {
      if (sel.has(id)) sel.delete(id); else sel.add(id);
      anchorId = id;
    } else {
      sel.clear(); sel.add(id);
      anchorId = id;
    }
    renderCount(); renderRows(); renderDetails();
  }
  if (TABLE) {
    scroll.addEventListener("keydown", (e) => {
      if (!shown.length) return;
      const i = shown.findIndex((x) => x.id === anchorId);
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const j = Math.max(0, Math.min(shown.length - 1, i < 0 ? 0 : i + (e.key === "ArrowDown" ? 1 : -1)));
        pickRow(shown[j].id, { shiftKey: e.shiftKey });
        if (!e.shiftKey) anchorId = shown[j].id;
        const top = j * ROW;
        if (top < scroll.scrollTop) scroll.scrollTop = top;
        else if (top + ROW > scroll.scrollTop + scroll.clientHeight) scroll.scrollTop = top + ROW - scroll.clientHeight;
      } else if (e.key === "Enter" && i >= 0) { e.preventDefault(); cfg.row?.click?.(shown[i]); }
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") { e.preventDefault(); for (const x of shown) sel.add(x.id); renderCount(); renderRows(); renderDetails(); }
    });
  }
  function renderSide() {
    const nav = sideNav; // (kept: the Library view moves it out of the list, beside the tab's tools)
    if (!nav || !cfg.side) return;
    nav.innerHTML = "";
    if (cfg.side.title) { const h = document.createElement("div"); h.className = "ll-side-title"; h.textContent = cfg.side.title; nav.append(h); }
    const add = (v, label, n, depth = 0) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "ll-side-opt";
      b.style.setProperty("--depth", depth);
      b.classList.toggle("on", String(state.side ?? "") === String(v ?? ""));
      b.innerHTML = `<span class="grow"></span><small></small>`;
      b.firstChild.textContent = label;
      b.lastChild.textContent = n != null ? fmtN(n) : "";
      b.onclick = () => { state.side = v; save(); apply(); };
      nav.append(b);
    };
    add(null, cfg.side.all ?? `All ${many}`, items.length);
    for (const o of cfg.side.options(items, state.side)) add(o.v, o.label, o.n, o.depth);
  }
  let detailsOf = undefined;
  function renderDetails(force = true) {
    const box = $(".ll-details");
    if (!box) return;
    if (!cfg.details) { box.hidden = true; return; }
    const it = sel.size === 1 ? shown.find((x) => sel.has(x.id)) : null;
    if (!force && it === detailsOf) return;
    detailsOf = it;
    box.innerHTML = "";
    if (it) { cfg.details(it, box); return; }
    const p = document.createElement("p");
    p.className = "wx-note";
    p.textContent = sel.size > 1
      ? `${fmtN(sel.size)} ${many} selected: the buttons above act on them all.`
      : cfg.detailsHint ?? `Click a ${cfg.noun?.[0] ?? "row"} to see it here (Ctrl and Shift for more than one); double-click to go to it.`;
    box.append(p);
  }

  search.oninput = () => { state.q = search.value; apply(); };
  if (cfg.shared) onShared(() => apply());
  registerList(cfg.key, { get: () => state.f, set: (f) => { state.f = JSON.parse(JSON.stringify(f ?? {})); save(); apply(); }, active: () => (cfg.filters ?? []).some(active) });
  sortSel.onchange = () => { state.sort = sortSel.value; state.col = null; save(); apply(); };

  return {
    setItems(v) { items = v ?? []; apply(); },
    refresh: apply,
    /** Redraw the rows on screen (e.g. after something they show changed). */
    redraw: () => renderRows(true),
    filtered: () => shown,
    selected: () => shown.filter((x) => sel.has(x.id)),
    clearSelection() { sel.clear(); renderCount(); renderRows(); if (TABLE) renderDetails(); },
    /** Pick one row (the table), as a click does, and scroll to it. */
    pick(id) { if (!shown.some((x) => x.id === id)) return false; pickRow(id); this.reveal(id); return true; },
    /** Draw the details again (after something they show changed). */
    redrawDetails: () => TABLE && renderDetails(),
    /** Tick these (those listed); returns how many are now ticked. */
    select(ids) { const listed = new Set(shown.map((x) => x.id)); for (const id of ids) if (listed.has(id)) sel.add(id); renderCount(); renderRows(); return sel.size; },
    /** Scroll to a row and flash it; true if it's listed (false: the filters hide it). */
    highlight(id) {
      const i = shown.findIndex((x) => x.id === id);
      if (i < 0) return false;
      scroll.scrollTop = Math.max(0, i * ROW - scroll.clientHeight / 3);
      renderRows();
      const el = drawn.get(id);
      if (el) { el.classList.remove("flash"); void el.offsetWidth; el.classList.add("flash"); setTimeout(() => el.classList.remove("flash"), 2500); }
      return true;
    },
    /** Scroll a row into view. */
    reveal(id) {
      const i = shown.findIndex((x) => x.id === id);
      if (i >= 0) scroll.scrollTop = Math.max(0, i * ROW - scroll.clientHeight / 2);
    },
    get filters() { return state.f; },
    /** Clear the search and every filter. */
    clearFilters() { state.f = {}; state.q = ""; search.value = ""; save(); if (cfg.shared && sharedActive()) clearShared(); else apply(); },
    get sort() { return state.sort; },
    setFilter(key, value) { if (value == null) delete state.f[key]; else state.f[key] = value; save(); apply(); },
    root,
  };
}
