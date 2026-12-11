// The Library view (F7): the library's marks in a large table beside the chart, with the
// folders and groups as a tree on its left and the selected marks' details under it.
//
// - The tree: All marks, the Inbox, the folders (folders inside folders) and groups, and the
//   marks in no folder. Folders are like folders on a computer: each holds marks and other
//   folders. A tick shows or hides a folder and everything below it on the chart (part-ticked
//   when some below differ); the padlock locks it, and everything below. Right-click for New
//   folder inside, Rename, Move into a folder, Delete. Drag a folder onto another to put it
//   inside (onto All marks: the top level).
//   Dragging is done with the pointer, not the browser's drag-and-drop: on Windows the app's
//   file drop (Tauri) takes the browser's over, so it never starts.
// - The table: sort by any column, choose the columns (right-click the heading), select with
//   click, Ctrl and Shift (Ctrl+A all, Delete deletes). Drag selected rows onto a folder to move
//   them, or right-click them for Move to a folder…, Show on chart, Delete. A click shows the
//   mark on the chart; a double-click zooms to it. Clicking a mark on the chart selects its row.
// - Details: one mark's card (name, style or type, folder, position, notes), or the actions for
//   several (move, type, colour, show, write as a library file, delete).
// - The whole Library lives here (no Library drawer): the library menu (new, open, merge, import,
//   export, backups), Marks on chart, and the Routes, Tracks, Trips, Catch log, Wx routings and
//   Barriers tabs are library.js's own pane, moved into this page; anything that opened the
//   drawer opens this view instead (ui.redirect).
// - Pop out opens the Library in a window of its own (library_window_open, `libonly=1`): the
//   library alone, no chart, for another screen. There, Show on chart, the selection's rings and
//   a click on a mark on the chart work through the main window's chart (Tauri events).
//
// The data is the library's own (library.js): this view only reads it and calls the backend,
// and redraws when the library changes (in any window).
import { invoke } from "@tauri-apps/api/core";
import * as activity from "./activity.js";
import { ask } from "./ask.js";
import { listen, emit } from "@tauri-apps/api/event";
import { PRIMARY, LIB_ONLY } from "./role.js";
import { iconSelect } from "./iconselect.js";
import { styleOf, styleLabel } from "./quickmarks.js";
import { ddm, parseCoord, exportLibraryFile } from "./library.js";
import { distNm, bearing } from "./instruments.js";
import { INBOX_DAYS, treeRows, marksUnder, inboxLeft } from "./libtree.js";
import { stamp } from "./timefmt.js";

const KEY = "racenav.libview";
const RH = 26; // row height, px

const fmtDate = (s) => (s ? stamp(s) : "");

export function setupLibraryView(map, { library, views, ui = null, getBoat = () => null }) {
  let prefs = { w: 0, treeW: 230, cols: ["sym", "name", "group", "type", "pos", "depth", "made", "dist", "notes"], sort: { col: "name", dir: 1 }, open: [], node: "all",
    colW: {}, // column id -> width in px, once dragged
    treeSort: { by: "name", dir: 1 } }; // the tree: by name or by number of marks
  try { Object.assign(prefs, JSON.parse(localStorage.getItem(KEY) || "{}")); } catch { /* storage unavailable */ }
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(prefs)); } catch { /* ignore */ } };
  const opened = new Set(prefs.open);

  // ---------- the columns ----------------------------------------------------------------
  let paths = new Map(); // folder id -> "Fishing › Tuna"
  const boatAt = () => { const b = getBoat(); return Array.isArray(b) && Number.isFinite(b[0]) ? b : null; };
  const COLS = [
    { id: "sym", label: "", w: "34px", fixed: true, title: "Sort by symbol (type, then colour)", key: (m) => `${typeName(m).toLowerCase()} ${m.colour || ""}` },
    { id: "name", label: "Name", w: "minmax(120px, 2fr)", key: (m) => m.name.toLowerCase(), text: (m) => m.name },
    { id: "group", label: "Folder", w: "minmax(90px, 1.3fr)", key: (m) => (paths.get(m.group_id) ?? "~").toLowerCase(), text: (m) => paths.get(m.group_id) ?? "" },
    { id: "type", label: "Type", w: "minmax(80px, 1fr)", key: (m) => typeName(m).toLowerCase(), text: (m) => typeName(m) },
    { id: "pos", label: "Position", w: "200px", key: (m) => -m.lat, text: (m) => `${ddm(m.lat, "N", "S")} ${ddm(m.lon, "E", "W")}` },
    { id: "depth", label: "Depth", w: "70px", num: true, key: (m) => m.depth ?? Infinity, text: (m) => (m.depth == null ? "" : `${m.depth.toFixed(1)} m`) },
    { id: "made", label: "Made", w: "150px", key: (m) => (m.date_unknown ? 0 : m.created), text: (m) => (m.date_unknown ? "—" : fmtDate(m.created)) },
    { id: "changed", label: "Changed", w: "150px", key: (m) => m.modified, text: (m) => fmtDate(m.modified) },
    { id: "dist", label: "From the boat", w: "128px", num: true,
      key: (m) => { const b = boatAt(); return b ? distNm(b, [m.lon, m.lat]) : 0; },
      text: (m) => { const b = boatAt(); if (!b) return ""; const p = [m.lon, m.lat]; return `${distNm(b, p).toFixed(1)} NM ${bearing(b, p).toFixed(1).padStart(5, "0")}°`; } },
    { id: "notes", label: "Notes", w: "minmax(100px, 2fr)", key: (m) => m.notes.toLowerCase(), text: (m) => m.notes.split("\n")[0] },
    { id: "inbox", label: "Inbox", w: "96px", num: true, key: (m) => m.inbox_at ?? Infinity,
      text: (m) => { const d = inboxLeft(m, Date.now() / 1000); return d == null ? "" : d <= 0 ? "to the Trash" : `${d} day${d === 1 ? "" : "s"} left`; } },
  ];
  const colById = new Map(COLS.map((c) => [c.id, c]));
  const typeName = (m) => library.kindLabel(m.kind) || styleLabel(m.kind) || m.kind || "";
  // the Inbox column shows itself while the Inbox is chosen
  const shownCols = () => {
    const ids = prefs.cols.filter((c) => colById.has(c));
    if (!ids.includes("sym")) ids.unshift("sym");
    if (isInbox() && !ids.includes("inbox")) ids.splice(2, 0, "inbox");
    return ids.map((c) => colById.get(c));
  };

  // ---------- the page -------------------------------------------------------------------
  const root = document.createElement("section");
  root.id = "libview";
  root.hidden = true;
  root.setAttribute("aria-label", "Library");
  root.innerHTML = `
    <header class="lv-head">
      <b class="lv-title">Library</b>
      <span class="lv-libhead"></span>
      <input class="lv-search" type="search" placeholder="Find marks (name, notes, folder)" aria-label="Find marks">
      <span class="lv-count"></span>
      <span class="grow"></span>
      <button type="button" class="lv-cols-btn" title="Choose the table's columns (or right-click its heading)">Columns</button>
      <button type="button" class="lv-pop" title="Open the Library in a window of its own (no chart), for another screen">Pop out</button>
    </header>
    <div class="lv-tabs"></div>
    <div class="lv-other"></div>
    <nav class="lv-tree" aria-label="Folders">
      <div class="lv-tgrip" title="Drag to make the tree wider or narrower"></div>
      <div class="lv-tree-tools">
        <button type="button" data-new="folder" title="A new folder inside the folder chosen (or at the top)">+ Folder</button>
        <button type="button" data-all="1" title="Show every folder on the chart">Show all</button>
        <button type="button" data-all="0" title="Hide every folder from the chart">Hide all</button>
      </div>
      <div class="lv-tsort"><button type="button" data-by="name" title="Sort the folders by name (again: reverse)">Name</button><button type="button" data-by="count" title="Sort the folders by how many marks they hold (again: reverse)">Marks</button></div>
      <ul class="lv-nodes" role="tree"></ul>
    </nav>
    <div class="lv-table" tabindex="0" role="grid" aria-label="Marks">
      <div class="lv-th" role="row"></div>
      <div class="lv-body"></div>
      <p class="lv-empty wx-note" hidden></p>
    </div>
    <div class="lv-details"><div class="lv-dinner"></div></div>
    <div class="lv-grip" title="Drag to make the Library wider or narrower"></div>`;
  document.body.append(root);
  const $ = (s) => root.querySelector(s);
  const search = $(".lv-search"), th = $(".lv-th"), body = $(".lv-body"), table = $(".lv-table"), details = $(".lv-dinner"), nodes = $(".lv-nodes");
  $(".lv-pop").hidden = !PRIMARY;
  if (LIB_ONLY) document.documentElement.classList.add("lib-only");

  // ---------- the Library pane (library.js), moved in: its menu and tabs, + Add mark, the card ------
  const pane = document.querySelector('.pane[data-pane="library"]');
  let tab = "marks";
  if (pane) {
    const head = pane.querySelector(".lib-head");
    if (head) { $(".lv-libhead").append(...head.childNodes); head.remove(); }
    const libMenu = pane.querySelector("#lib-menu");
    if (libMenu) $(".lv-libhead").append(libMenu);
    const tabs = pane.querySelector(".lib-tabs");
    if (tabs) $(".lv-tabs").append(tabs);
    // + Add mark and TimeZero symbols… beside + Folder and + Group; the card and the symbols under the table
    const tools = $(".lv-tree-tools");
    for (const id of ["lib-add", "lib-manage-btn"]) { const b = document.getElementById(id); if (b) tools.append(b); }
    for (const id of ["mark-edit", "lib-manage"]) { const el = document.getElementById(id); if (el) $(".lv-details").prepend(el); }
    pane.querySelector(".lib-to-view")?.remove();
    pane.hidden = false;
    $(".lv-other").append(pane);
    tab = tabs?.querySelector("button.on")?.dataset.tab ?? "marks";
    // the tabs: ui.js marks the button; the tab shown is ours to choose (its panes are here now)
    tabs?.addEventListener("click", (e) => { const b = e.target.closest("button[data-tab]"); if (b) setTab(b.dataset.tab); });
  }
  /** A tab whose list is a table (liblist.js columns): its tools and the list's side list down the
   *  left, the table and the details of the one picked on the right. Done once, when first shown. */
  function widen(el) {
    if (!el || el.classList.contains("lv-wide")) return;
    const ll = el.querySelector(":scope > .ll.ll-table");
    if (!ll) return;
    const side = document.createElement("div");
    side.className = "lv-tside";
    for (const c of [...el.children]) if (c !== ll) side.append(c);
    const nav = ll.querySelector(":scope > .ll-side");
    if (nav && !nav.hidden) side.append(nav);
    el.prepend(side);
    el.classList.add("lv-wide");
    el.classList.toggle("no-tside", !side.children.length);
  }
  function setTab(t) {
    tab = t;
    root.dataset.tab = t;
    for (const el of pane?.querySelectorAll(".tab") ?? []) { el.hidden = el.dataset.tab !== t; if (!el.hidden) widen(el); }
    for (const b of root.querySelectorAll(".lib-tabs button[data-tab]")) b.classList.toggle("on", b.dataset.tab === t);
    const bar = root.querySelector(".lib-tabs");
    if (bar) bar.style.display = ""; // (older builds hid it while the Trash was open)
    if (t === "marks" && !root.hidden) refresh();
  }
  root.dataset.tab = tab;
  // everything that opened the Library drawer (L, chart double-clicks, links) opens this view
  ui?.redirect("library", (t) => {
    views.set("lib");
    if (t) setTab(t);
  });

  const width = () => {
    root.style.setProperty("--lv-tree-w", `${prefs.treeW}px`);
    document.body.style.setProperty("--lib-w", prefs.w ? `${prefs.w}px` : "58vw");
  };
  width();
  // the grips: the view's width (the chart takes the rest), and the tree's
  const drag = (grip, apply) => grip.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    const x0 = e.clientX, start = apply(null);
    const move = (ev) => { apply(start + ev.clientX - x0); width(); };
    const up = () => { grip.removeEventListener("pointermove", move); save(); requestAnimationFrame(() => map.resize()); };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", up, { once: true });
  });
  drag($(".lv-grip"), (v) => (v == null ? root.getBoundingClientRect().width : (prefs.w = Math.max(480, Math.min(window.innerWidth - 300, v)))));
  drag($(".lv-tgrip"), (v) => (v == null ? prefs.treeW : (prefs.treeW = Math.max(150, Math.min(420, v)))));
  $(".lv-tgrip").addEventListener("pointerdown", (e) => e.stopPropagation());

  // ---------- data ---------------------------------------------------------------------------
  let groups = [], byG = new Map(), all = [], list = [];
  let sel = new Set(), anchor = -1, cursor = -1;
  // the folders picked in the tree (Ctrl-click adds or takes one away, Shift-click a run of them);
  // prefs.node is the one clicked last
  let picked = new Set(Array.isArray(prefs.picked) && prefs.picked.length ? prefs.picked : [prefs.node]);
  let treeNow = []; // the rows drawn, in order (for Shift-click)
  const isInbox = () => picked.size === 1 && prefs.node.startsWith("g:") && byG.get(Number(prefs.node.slice(2)))?.system === "inbox";
  /** The folders picked (not All marks or "(no folder)"). */
  const pickedGroups = () => [...picked].filter((n) => n.startsWith("g:")).map((n) => byG.get(Number(n.slice(2)))).filter(Boolean);
  const savePicked = () => { prefs.picked = [...picked]; save(); };
  const locked = (m) => library.isLocked(m);

  function load() {
    groups = library.groups();
    byG = new Map(groups.map((g) => [g.id, g]));
    paths = new Map(groups.map((g) => [g.id, library.groupPath(g)]));
    all = library.marks();
    if (prefs.node.startsWith("g:") && !byG.has(Number(prefs.node.slice(2)))) prefs.node = "all";
    for (const n of [...picked]) if (n.startsWith("g:") && !byG.has(Number(n.slice(2)))) picked.delete(n);
    if (!picked.size) picked.add(prefs.node);
    const ids = new Set(all.map((m) => m.id));
    for (const id of [...sel]) if (!ids.has(id)) sel.delete(id);
  }
  function filter() {
    const q = search.value.trim().toLowerCase();
    let v;
    if (picked.size === 1 || picked.has("all")) v = marksUnder(picked.has("all") ? "all" : [...picked][0], all, groups);
    else { // several folders: the marks in any of them, once each
      const seen = new Set();
      v = [];
      for (const n of picked) for (const m of marksUnder(n, all, groups)) if (!seen.has(m.id)) { seen.add(m.id); v.push(m); }
    }
    if (q) v = v.filter((m) => m.name.toLowerCase().includes(q) || m.notes.toLowerCase().includes(q) || (paths.get(m.group_id) ?? "").toLowerCase().includes(q));
    const c = colById.get(prefs.sort.col) ?? colById.get("name");
    const k = new Map(v.map((m) => [m.id, c.key(m)]));
    const d = prefs.sort.dir;
    v.sort((a, b) => { const x = k.get(a.id), y = k.get(b.id); return (x < y ? -d : x > y ? d : 0) || a.name.localeCompare(b.name); });
    list = v;
  }

  // ---------- the tree --------------------------------------------------------------------------
  function renderTree() {
    nodes.innerHTML = "";
    const rows = treeRows(groups, all, opened, prefs.treeSort);
    treeNow = rows;
    for (const r of rows) {
      const li = document.createElement("li");
      li.className = `lv-node ${r.kind}`;
      li.dataset.node = r.node;
      li.style.setProperty("--depth", r.depth);
      li.setAttribute("role", "treeitem");
      li.classList.toggle("cur", picked.has(r.node));
      const g = r.group;
      li.innerHTML = `<span class="lv-caret"></span><input type="checkbox" class="lv-show" title="Show on the chart"><span class="lv-name"></span><small class="lv-n"></small><button type="button" class="lv-lock" title=""></button>`;
      const caret = li.querySelector(".lv-caret");
      if (r.hasKids) {
        caret.textContent = opened.has(g.id) ? "▾" : "▸";
        caret.onclick = (e) => { e.stopPropagation(); opened.has(g.id) ? opened.delete(g.id) : opened.add(g.id); prefs.open = [...opened]; save(); renderTree(); };
      }
      li.querySelector(".lv-name").textContent = r.label;
      li.querySelector(".lv-n").textContent = r.count.toLocaleString();
      const cb = li.querySelector(".lv-show"), lk = li.querySelector(".lv-lock");
      if (g) {
        cb.checked = g.shown;
        cb.indeterminate = !!r.mixed; // some folders below shown differently
        cb.title = r.mixed ? "Some folders inside are shown and some hidden: tick to show all, untick to hide all" : "Show it, and everything inside it, on the chart";
        cb.onclick = (e) => e.stopPropagation();
        // ticking or unticking a folder does the same to everything inside it
        // with several folders picked, ticking one of them does the same to them all
        cb.onchange = () => {
          const many = picked.has(r.node) ? pickedGroups() : [];
          library.showGroups(many.length > 1 ? many.map((x) => x.id) : [g.id], cb.checked);
        };
        lk.hidden = g.system === "inbox";
        lk.textContent = g.locked ? "🔒" : "🔓";
        lk.classList.toggle("on", g.locked);
        lk.title = g.locked ? "Locked: its marks (and everything inside it) can't be moved, changed or deleted. Click to unlock" : "Lock it, so its marks and everything inside it can't be moved, changed or deleted by accident";
        lk.onclick = (e) => { e.stopPropagation(); saveGroup(g, { locked: !g.locked }); };
        if (g.system === "inbox") li.title = `Quick marks. One left here ${INBOX_DAYS} days goes to the Trash; move the ones to keep into a folder`;
      } else { cb.hidden = true; lk.hidden = true; }
      li.onclick = (e) => { if (!justDragged) pickNode(r.node, e); };
      li.oncontextmenu = (e) => { e.preventDefault(); nodeMenu(e, r); };
      li.row = r; // for dropping onto it
      // drag a folder (not the Inbox) onto another, or onto All marks for the top level
      if (g && g.system !== "inbox") {
        li.onpointerdown = (e) => {
          if (e.button !== 0 || e.target.closest(".lv-show, .lv-lock, .lv-caret")) return;
          // a picked folder drags the others picked with it
          const many = picked.has(r.node) ? pickedGroups().filter((x) => x.system !== "inbox") : [];
          const gs = many.length > 1 ? many : [g];
          startDrag(e, { kind: "group", groups: gs }, () => (gs.length > 1 ? `${gs.length} folders` : `Folder: ${g.name}`));
        };
      }
      nodes.append(li);
    }
  }
  // ---------- dragging: marks onto a folder, a folder into another (or onto All marks) ------------
  // With the pointer, not HTML drag-and-drop (see the top). A move of 6 px starts it; Esc stops it.
  let justDragged = false;
  // marks: onto any folder (the Inbox too); a folder: onto another (not the Inbox, not one inside it), or All marks
  const below = (id) => { const out = new Set([id]); for (let grew = true; grew;) { grew = false; for (const x of groups) if (x.parent != null && out.has(x.parent) && !out.has(x.id)) { out.add(x.id); grew = true; } } return out; };
  const accepts = (row, p) => !!row && (p.kind === "marks"
    ? !!row.group
    : row.node === "all" || (!!row.group && row.group.system !== "inbox" && p.groups.every((x) => !below(x.id).has(row.group.id))));
  function startDrag(e, payload, label, onStart = () => {}) {
    const x0 = e.clientX, y0 = e.clientY;
    let ghost = null, target = null;
    const setTarget = (li) => {
      if (li === target) return;
      target?.classList.remove("drop");
      target = li;
      target?.classList.add("drop");
    };
    const move = (ev) => {
      if (!ghost) {
        if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < 6) return;
        onStart();
        ghost = document.createElement("div");
        ghost.className = "lv-ghost";
        ghost.textContent = label();
        document.body.append(ghost);
        document.documentElement.classList.add("lv-dragging");
      }
      ghost.style.left = `${ev.clientX + 14}px`;
      ghost.style.top = `${ev.clientY + 10}px`;
      const li = document.elementFromPoint(ev.clientX, ev.clientY)?.closest?.(".lv-node");
      setTarget(li && accepts(li.row, payload) ? li : null);
    };
    const end = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("keydown", esc, true);
      setTarget(null);
      ghost?.remove();
      document.documentElement.classList.remove("lv-dragging");
    };
    const up = (ev) => {
      if (ghost) {
        const at = document.elementFromPoint(ev.clientX, ev.clientY)?.closest?.(".lv-node");
        setTarget(at && accepts(at.row, payload) ? at : null);
      }
      const li = target, dragged = !!ghost;
      end();
      if (!dragged) return;
      justDragged = true; // the click that follows the drop is not a pick
      setTimeout(() => { justDragged = false; }, 0);
      if (!li) return;
      const r = li.row;
      if (payload.kind === "marks") moveMarks(payload.ids(), r.group);
      else {
        const parent = r.group ? r.group.id : null;
        if (parent != null) { opened.add(parent); prefs.open = [...opened]; save(); }
        moveGroups(payload.groups, parent);
      }
    };
    const esc = (ev) => { if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); end(); } };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("keydown", esc, true);
  }
  /** Put folders into a folder (null: the top level), then reload once. */
  async function moveGroups(gs, parent) {
    for (const g of gs) {
      if ((g.parent ?? null) === parent) continue;
      const { marks: _n, ...plain } = g;
      try { await invoke("group_save", { group: { ...plain, parent } }); } catch (e) { activity.note(`${g.name}: ${e}`); }
    }
    await library.refresh();
  }
  /** Click a folder: pick it alone; Ctrl-click: add it or take it away; Shift-click: a run. */
  function pickNode(node, e = {}) {
    if (e.shiftKey && treeNow.length) {
      const i = treeNow.findIndex((x) => x.node === prefs.node), j = treeNow.findIndex((x) => x.node === node);
      if (i >= 0 && j >= 0) {
        if (!(e.ctrlKey || e.metaKey)) picked.clear();
        for (let k = Math.min(i, j); k <= Math.max(i, j); k++) picked.add(treeNow[k].node);
      } else picked = new Set([node]);
    } else if (e.ctrlKey || e.metaKey) {
      if (picked.has(node) && picked.size > 1) picked.delete(node); else picked.add(node);
      prefs.node = node;
    } else {
      picked = new Set([node]);
      prefs.node = node;
    }
    if (picked.size > 1) picked.delete("all"); // All marks with others is just All marks
    if (!picked.size) picked.add(node);
    savePicked();
    sel.clear(); anchor = cursor = -1;
    refresh();
  }
  async function saveGroup(g, change) {
    const { marks: _n, ...plain } = g;
    try { await invoke("group_save", { group: { ...plain, ...change } }); } catch (e) { activity.note(`${g.name}: ${e}`); }
    await library.refresh();
  }
  async function moveMarks(ids, g) {
    const free = ids.filter((id) => { const m = library.byId(id); return m && !locked(m); });
    if (free.length < ids.length) activity.note(`${ids.length - free.length} mark${ids.length - free.length === 1 ? " is" : "s are"} in locked groups and stayed`);
    if (!free.length) return;
    try {
      const n = await invoke("marks_move", { ids: free, groupId: g.id });
      activity.note(`${n.toLocaleString()} mark${n === 1 ? "" : "s"} moved to ${library.groupPath(g)}`);
    } catch (e) { activity.note(`Moving marks: ${e}`); }
    await library.refresh();
  }
  /** The folder new folders go into: the one chosen (not the Inbox), else the top level. */
  const folderHere = () => {
    const g = prefs.node.startsWith("g:") ? byG.get(Number(prefs.node.slice(2))) : null;
    return g && g.system !== "inbox" ? g.id : null;
  };
  async function newNode(kind, parent = folderHere()) {
    const where = parent ? ` in ${library.groupPath(byG.get(parent))}` : "";
    const v = await ask({ title: `New ${kind}${where}`, fields: [{ key: "name", label: "Name", value: "" }], ok: "Make it", check: (x) => (x.name.trim() ? "" : "Give it a name.") });
    if (!v) return;
    try {
      const g = await invoke("group_save", { group: { kind, name: v.name.trim(), parent } });
      if (parent) { opened.add(parent); prefs.open = [...opened]; }
      prefs.node = `g:${g.id}`; save();
    } catch (e) { activity.note(String(e)); }
    await library.refresh();
  }
  // the tree's sort: by name or by how many marks, folders and groups together
  const tsort = $(".lv-tsort");
  const showTreeSort = () => {
    for (const b of tsort.querySelectorAll("button")) b.dataset.sort = b.dataset.by === prefs.treeSort.by ? (prefs.treeSort.dir > 0 ? "▲" : "▼") : "";
  };
  tsort.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-by]");
    if (!b) return;
    const by = b.dataset.by;
    prefs.treeSort = { by, dir: prefs.treeSort.by === by ? -prefs.treeSort.dir : by === "count" ? -1 : 1 };
    save(); showTreeSort(); renderTree();
  });
  showTreeSort();
  $(".lv-tree-tools").addEventListener("click", (e) => {
    const b = e.target.closest("[data-new]");
    if (b) newNode(b.dataset.new);
    const a = e.target.closest("[data-all]");
    // every folder at the top (each takes everything inside it with it)
    if (a) library.showGroups(groups.filter((g) => g.parent == null || !byG.has(g.parent)).map((g) => g.id), a.dataset.all === "1");
  });

  // the tree's right-click menu
  const menu = document.createElement("div");
  menu.className = "ctx lv-menu";
  menu.hidden = true;
  document.body.append(menu);
  const closeMenu = () => { menu.hidden = true; };
  document.addEventListener("pointerdown", (e) => { if (!menu.hidden && !menu.contains(e.target)) closeMenu(); });
  function showMenu(e, items) {
    menu.innerHTML = "";
    for (const it of items) {
      if (it === "-") { menu.append(document.createElement("hr")); continue; }
      const b = document.createElement("button");
      b.textContent = it.label;
      b.disabled = !!it.disabled;
      b.onclick = () => { closeMenu(); it.run(); };
      menu.append(b);
    }
    menu.hidden = false;
    menu.style.left = `${Math.min(e.clientX, window.innerWidth - menu.offsetWidth - 4)}px`;
    menu.style.top = `${Math.min(e.clientY, window.innerHeight - menu.offsetHeight - 4)}px`;
  }
  function nodeMenu(e, r) {
    const g = r.group;
    if (!g) { showMenu(e, [{ label: "New folder…", run: () => newNode("folder", null) }, "-", { label: "Show all", run: () => library.showGroups(groups.filter((x) => x.parent == null || !byG.has(x.parent)).map((x) => x.id), true) }, { label: "Hide all", run: () => library.showGroups(groups.filter((x) => x.parent == null || !byG.has(x.parent)).map((x) => x.id), false) }]); return; }
    // several folders picked, and this one of them
    const many = picked.has(r.node) ? pickedGroups() : [];
    if (many.length > 1) {
      const movable = many.filter((x) => x.system !== "inbox");
      showMenu(e, [
        { label: `Show these ${many.length} on the chart`, run: () => library.showGroups(many.map((x) => x.id), true) },
        { label: `Hide these ${many.length} from the chart`, run: () => library.showGroups(many.map((x) => x.id), false) },
        { label: "Show only these", run: () => showOnly(many) },
        "-",
        { label: `Move ${movable.length} folders into a folder…`, disabled: !movable.length, run: () => intoFolder(movable) },
        { label: "Move them to the top level", disabled: !movable.some((x) => x.parent != null), run: () => moveGroups(movable, null) },
      ]);
      return;
    }
    const items = [{ label: "Show only this folder", run: () => showOnly([g]) }, "-"];
    if (g.system !== "inbox") items.push({ label: "New folder inside…", run: () => newNode("folder", g.id) }, "-");
    items.push({ label: "Rename…", disabled: g.system === "inbox", run: () => rename(g) });
    if (g.system !== "inbox") items.push({ label: "Move into a folder…", run: () => intoFolder(g) });
    if (g.parent != null) items.push({ label: "Move to the top level", run: () => saveGroup(g, { parent: null }) });
    items.push("-", { label: "Delete the folder…", disabled: g.system === "inbox" || g.locked, run: () => remove(g) });
    showMenu(e, items);
  }
  /** Hide every folder but these, what is inside them, and the folders they are in. */
  const showOnly = (gs) => library.showOnly(gs.map((g) => g.id));
  /** Ask which folder (or the top level), then move the folder (or folders) there. */
  async function intoFolder(gOrList) {
    const gs = Array.isArray(gOrList) ? gOrList : [gOrList], g = gs[0];
    // not into one of them or a folder inside one
    const inside = new Set();
    for (const x of gs) for (const id of below(x.id)) inside.add(id);
    const folders = groups.filter((x) => x.system !== "inbox" && !inside.has(x.id))
      .map((x) => [String(x.id), library.groupPath(x)]).sort((a, b) => a[1].localeCompare(b[1]));
    if (!folders.length) { activity.note(`There are no folders to move ${gs.length > 1 ? "them" : "it"} into: make one with + Folder`); return; }
    const v = await ask({
      title: gs.length > 1 ? `Move ${gs.length} folders` : `Move the folder “${g.name}”`,
      fields: [{ key: "to", label: "Into", type: "select", value: g.parent != null && !inside.has(g.parent) ? String(g.parent) : folders[0][0], options: [["top", "(the top level)"], ...folders] }],
      ok: "Move",
    });
    if (!v) return;
    const parent = v.to === "top" ? null : Number(v.to);
    if (parent != null) { opened.add(parent); prefs.open = [...opened]; save(); }
    await moveGroups(gs, parent);
  }
  async function rename(g) {
    const v = await ask({ title: `Rename “${g.name}”`, fields: [{ key: "name", label: "Name", value: g.name }], ok: "Rename", check: (x) => (x.name.trim() ? "" : "Give it a name.") });
    if (v && v.name.trim() !== g.name) await saveGroup(g, { name: v.name.trim() });
  }
  async function remove(g) {
    const up = g.parent ? library.groupPath(byG.get(g.parent)) : "the top level";
    const kids = groups.filter((x) => x.parent === g.id).length;
    const others = groups.filter((x) => x.id !== g.id && !x.locked).map((x) => [String(x.id), `Move them to ${library.groupPath(x)}`])
      .sort((a, b) => a[1].localeCompare(b[1]));
    const v = await ask({
      title: `Delete the folder “${g.name}”`,
      note: [kids ? `The ${kids.toLocaleString()} folder${kids === 1 ? "" : "s"} inside it move${kids === 1 ? "s" : ""} up to ${up}, with their marks.` : "",
        g.marks ? `It holds ${g.marks.toLocaleString()} mark${g.marks === 1 ? "" : "s"} of its own.` : "It holds no marks of its own."].filter(Boolean).join(" "),
      fields: g.marks ? [{ key: "to", label: "Its own marks", type: "select", options: [["trash", "Send them to the Trash with it (30 days to bring them back)"], ...others] }] : [],
      ok: "Delete the folder",
    });
    if (!v) return;
    // its own marks to the Trash: routes using them would be left with gaps
    if (g.marks && (!v.to || v.to === "trash") && !(await library.checkRouteUse(all.filter((m) => m.group_id === g.id), "trash"))) return;
    try {
      const n = await invoke("group_delete", { id: g.id, moveTo: v.to && v.to !== "trash" ? Number(v.to) : null });
      if (n) activity.note(`${g.name} deleted: ${n.toLocaleString()} mark${n === 1 ? "" : "s"} ${v.to && v.to !== "trash" ? "moved" : "sent to the Trash"}`);
    } catch (e) { activity.note(String(e)); }
    if (prefs.node === `g:${g.id}`) prefs.node = "all";
    await library.refresh();
  }

  // ---------- the table ---------------------------------------------------------------------
  const colTemplate = () => shownCols().map((c) => (prefs.colW[c.id] ? `${prefs.colW[c.id]}px` : c.w)).join(" ");
  function renderHead() {
    const cols = shownCols();
    table.style.setProperty("--lv-cols", colTemplate());
    th.innerHTML = "";
    for (const c of cols) {
      const cell = document.createElement("div");
      cell.className = "lv-hcell";
      const b = document.createElement("button");
      b.type = "button";
      b.className = `lv-hc${c.num ? " num" : ""}`;
      b.textContent = c.label;
      if (c.title) b.title = c.title;
      if (prefs.sort.col === c.id) b.dataset.sort = prefs.sort.dir > 0 ? "▲" : "▼";
      if (c.key) b.onclick = () => { if (resizing) return; prefs.sort = { col: c.id, dir: prefs.sort.col === c.id ? -prefs.sort.dir : 1 }; save(); filter(); renderHead(); renderRows(); };
      cell.append(b);
      // the column's right edge: drag to resize it; double-click puts it back
      if (!c.fixed) {
        const rz = document.createElement("span");
        rz.className = "lv-rz";
        rz.title = "Drag to make the column wider or narrower (double-click: back to its own width)";
        rz.onpointerdown = (e) => {
          e.preventDefault(); e.stopPropagation();
          rz.setPointerCapture(e.pointerId);
          const x0 = e.clientX, w0 = cell.getBoundingClientRect().width;
          resizing = true;
          const move = (ev) => { prefs.colW[c.id] = Math.max(40, Math.round(w0 + ev.clientX - x0)); table.style.setProperty("--lv-cols", colTemplate()); };
          const up = () => { rz.removeEventListener("pointermove", move); save(); setTimeout(() => { resizing = false; }, 0); };
          rz.addEventListener("pointermove", move);
          rz.addEventListener("pointerup", up, { once: true });
        };
        rz.ondblclick = (e) => { e.stopPropagation(); delete prefs.colW[c.id]; save(); renderHead(); };
        cell.append(rz);
      }
      th.append(cell);
    }
  }
  let resizing = false;
  th.oncontextmenu = (e) => { e.preventDefault(); colMenu(e); };
  $(".lv-cols-btn").onclick = (e) => colMenu(e);
  function colMenu(e) {
    showMenu(e, COLS.filter((c) => !c.fixed && c.id !== "inbox").map((c) => ({
      label: `${prefs.cols.includes(c.id) ? "✓ " : "   "}${c.label}`,
      disabled: c.id === "name",
      run: () => { prefs.cols = prefs.cols.includes(c.id) ? prefs.cols.filter((x) => x !== c.id) : COLS.map((x) => x.id).filter((x) => x === c.id || prefs.cols.includes(x)); save(); renderHead(); renderRows(); },
    })));
  }

  const iconCache = new Map();
  const iconOf = (m) => {
    const k = `${m.kind}|${m.colour}`;
    if (!iconCache.has(k)) iconCache.set(k, library.kindIcon(m.kind, m.colour));
    return iconCache.get(k);
  };
  let drawn = false;
  function renderRows() {
    body.style.height = `${list.length * RH}px`;
    $(".lv-empty").hidden = !!list.length;
    $(".lv-empty").textContent = all.length ? "No marks here." : "No marks yet: drop some with the number keys, or import a GPX or TimeZero file (Library menu).";
    const top = Math.max(0, Math.floor((table.scrollTop - th.offsetHeight) / RH) - 5);
    const n = Math.ceil(table.clientHeight / RH) + 12;
    const cols = shownCols();
    const frag = document.createDocumentFragment();
    for (let i = top; i < Math.min(list.length, top + n); i++) {
      const m = list[i];
      const r = document.createElement("div");
      r.className = "lv-row";
      r.setAttribute("role", "row");
      r.style.top = `${i * RH}px`;
      r.dataset.i = i;
      r.classList.toggle("sel", sel.has(m.id));
      r.classList.toggle("cursor", i === cursor);
      r.classList.toggle("locked", locked(m));
      for (const c of cols) {
        const d = document.createElement("span");
        d.className = `lv-c${c.num ? " num" : ""}`;
        if (c.id === "sym") { const im = document.createElement("img"); im.alt = ""; im.src = iconOf(m); d.append(im); } else d.textContent = c.text(m);
        if (c.id === "name" && !m.name) { d.textContent = "(no name)"; d.classList.add("lv-noname"); }
        if (c.id === "notes" && m.notes) d.title = m.notes;
        r.append(d);
      }
      frag.append(r);
    }
    body.replaceChildren(frag);
    $(".lv-count").textContent = `${list.length.toLocaleString()} mark${list.length === 1 ? "" : "s"}${sel.size ? ` · ${sel.size.toLocaleString()} selected` : ""}`;
    drawn = true;
  }
  table.addEventListener("scroll", () => requestAnimationFrame(renderRows), { passive: true });
  new ResizeObserver(() => { if (!root.hidden) renderRows(); }).observe(table);

  function pick(i, e = {}) {
    const m = list[i];
    if (!m) return;
    if (e.shiftKey && anchor >= 0) {
      if (!e.ctrlKey && !e.metaKey) sel.clear();
      const [a, b] = anchor < i ? [anchor, i] : [i, anchor];
      for (let k = a; k <= b; k++) sel.add(list[k].id);
    } else if (e.ctrlKey || e.metaKey) {
      sel.has(m.id) ? sel.delete(m.id) : sel.add(m.id);
      anchor = i;
    } else { sel = new Set([m.id]); anchor = i; }
    cursor = i;
    renderRows(); renderDetails(); chartSel();
    if (sel.size === 1 && !e.shiftKey) showOnChart([m], false);
  }
  body.addEventListener("click", (e) => { if (justDragged) return; const r = e.target.closest(".lv-row"); if (r) { table.focus({ preventScroll: true }); pick(Number(r.dataset.i), e); } });
  body.addEventListener("dblclick", (e) => { const r = e.target.closest(".lv-row"); if (r) { const m = list[Number(r.dataset.i)]; if (m) map.flyTo({ center: [m.lon, m.lat], zoom: Math.max(map.getZoom(), 14) }); } });
  // drag marks (the selection, or the one under the pointer) onto a folder in the tree
  body.addEventListener("pointerdown", (e) => {
    const r = e.target.closest(".lv-row");
    if (!r || e.button !== 0 || e.shiftKey || e.ctrlKey || e.metaKey) return;
    const m = list[Number(r.dataset.i)];
    if (!m) return;
    const ids = () => [...sel];
    startDrag(e, { kind: "marks", ids }, () => (sel.size === 1 ? `Move ${m.name || "1 mark"}` : `Move ${sel.size.toLocaleString()} marks`) + " to a folder", () => {
      if (!sel.has(m.id)) { sel = new Set([m.id]); anchor = cursor = Number(r.dataset.i); renderRows(); renderDetails(); chartSel(); }
    });
  });
  // right-click: what can be done with the selection (the row clicked joins it if it isn't in it)
  body.addEventListener("contextmenu", (e) => {
    const r = e.target.closest(".lv-row");
    if (!r) return;
    e.preventDefault();
    const i = Number(r.dataset.i), m = list[i];
    if (!m) return;
    if (!sel.has(m.id)) pick(i);
    const ms = chosen(), n = ms.length;
    const what = n === 1 ? `“${m.name || "the mark"}”` : `${n.toLocaleString()} marks`;
    showMenu(e, [
      { label: `Move ${what} to a folder…`, run: () => moveTo(ms) },
      { label: "Show on chart", run: () => showOnChart(ms) },
      ...(n === 1 ? [{ label: "Zoom to it", run: () => map.flyTo({ center: [m.lon, m.lat], zoom: Math.max(map.getZoom(), 14) }) }] : []),
      "-",
      { label: n === 1 ? "Delete…" : `Delete ${n.toLocaleString()} marks…`, run: () => deleteMarks(ms) },
    ]);
  });
  /** Ask which folder, then move the marks there. */
  async function moveTo(ms) {
    const opts = [...paths].filter(([id]) => !byG.get(id)?.locked)
      .sort((a, b) => (byG.get(b[0])?.system === "inbox") - (byG.get(a[0])?.system === "inbox") || a[1].localeCompare(b[1]))
      .map(([id, p]) => [String(id), p]);
    if (!opts.length) { activity.note("There are no folders to move them to: make one with + Folder"); return; }
    const here = ms.length === 1 && ms[0].group_id != null ? String(ms[0].group_id) : opts.find(([id]) => byG.get(Number(id))?.system !== "inbox")?.[0];
    const v = await ask({
      title: ms.length === 1 ? `Move “${ms[0].name || "the mark"}”` : `Move ${ms.length.toLocaleString()} marks`,
      fields: [{ key: "to", label: "To the folder", type: "select", value: here, options: opts }],
      ok: "Move",
    });
    if (v?.to) await moveMarks(ms.map((x) => x.id), byG.get(Number(v.to)));
  }
  const scrollTo = (i) => {
    const y = th.offsetHeight + i * RH;
    if (y < table.scrollTop + th.offsetHeight) table.scrollTop = y - th.offsetHeight;
    else if (y + RH > table.scrollTop + table.clientHeight) table.scrollTop = y + RH - table.clientHeight;
  };
  table.addEventListener("keydown", (e) => {
    const k = e.key;
    if (e.target !== table) return;
    let i = null;
    if (k === "ArrowDown") i = Math.min(list.length - 1, cursor + 1);
    else if (k === "ArrowUp") i = Math.max(0, cursor - 1);
    else if (k === "PageDown") i = Math.min(list.length - 1, cursor + Math.floor(table.clientHeight / RH) - 1);
    else if (k === "PageUp") i = Math.max(0, cursor - Math.floor(table.clientHeight / RH) + 1);
    else if (k === "Home") i = 0;
    else if (k === "End") i = list.length - 1;
    if (i != null && list.length) { e.preventDefault(); e.stopPropagation(); scrollTo(i); pick(i, { shiftKey: e.shiftKey }); return; }
    if ((e.ctrlKey || e.metaKey) && k.toLowerCase() === "a") { e.preventDefault(); e.stopPropagation(); sel = new Set(list.map((m) => m.id)); renderRows(); renderDetails(); chartSel(); return; }
    if (k === "Delete" && sel.size) { e.preventDefault(); e.stopPropagation(); deleteMarks(chosen()); return; }
    if (k === "Escape" && sel.size) { e.preventDefault(); e.stopPropagation(); sel.clear(); renderRows(); renderDetails(); chartSel(); return; }
    if ((k === "Enter" || k === "F2") && sel.size === 1) { e.preventDefault(); e.stopPropagation(); details.querySelector('[name="name"]')?.focus(); }
  });
  search.addEventListener("input", () => { filter(); table.scrollTop = 0; renderRows(); });
  search.addEventListener("keydown", (e) => e.stopPropagation());

  const chosen = () => all.filter((m) => sel.has(m.id));

  // ---------- the chart: the selection ringed; a click on a mark picks its row -------------------
  const empty = { type: "FeatureCollection", features: [] };
  map.addSource("lv-sel", { type: "geojson", data: empty });
  map.addLayer({ id: "lv-sel", type: "circle", source: "lv-sel", layout: { visibility: "none" },
    paint: { "circle-radius": 13, "circle-color": "rgba(0,0,0,0)", "circle-stroke-width": 3, "circle-stroke-color": "#ff8c00" } });
  const ringData = (pts) => ({ type: "FeatureCollection", features: pts.map((p) => ({ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: p } })) });
  function chartSel() {
    const pts = chosen().slice(0, 5000).map((m) => [m.lon, m.lat]);
    if (LIB_ONLY) { emit("libview-chart", { rings: pts }).catch(() => {}); return; }
    map.getSource("lv-sel")?.setData(ringData(pts));
  }
  function showOnChart(ms, always = true) {
    if (!ms.length) return;
    if (LIB_ONLY) { emit("libview-chart", { show: ms.map((m) => [m.lon, m.lat]), always }).catch(() => {}); return; }
    if (root.hidden) return;
    showPts(ms.map((m) => [m.lon, m.lat]), always);
  }
  function showPts(pts, always = true) {
    if (pts.length === 1) {
      const p = pts[0];
      if (always || !map.getBounds().contains(p)) map.easeTo({ center: p, duration: 400 });
      return;
    }
    let w = 180, e = -180, s = 90, n = -90;
    for (const [lon, lat] of pts) { w = Math.min(w, lon); e = Math.max(e, lon); s = Math.min(s, lat); n = Math.max(n, lat); }
    map.fitBounds([[w, s], [e, n]], { padding: 60, maxZoom: 15, duration: 500 });
  }
  // the main window: the Library window's selection ringed (in any view) and shown on this chart
  let remoteRings = false;
  if (!LIB_ONLY) {
    listen("libview-chart", ({ payload: p }) => {
      if (p.rings) {
        remoteRings = p.rings.length > 0;
        map.getSource("lv-sel")?.setData(ringData(p.rings));
        if (map.getLayer("lv-sel")) map.setLayoutProperty("lv-sel", "visibility", remoteRings || !root.hidden ? "visible" : "none");
      }
      if (p.show?.length) showPts(p.show, p.always);
    }).catch(() => {});
  }
  // the Library window: a mark clicked on the main window's chart picks its row
  if (LIB_ONLY) listen("libview-pick", ({ payload: p }) => pickId(p.id)).catch(() => {});
  function pickId(id) {
    let i = list.findIndex((x) => x.id === id);
    if (i < 0) { prefs.node = "all"; search.value = ""; refresh(); i = list.findIndex((x) => x.id === id); }
    if (i >= 0) { scrollTo(i); pick(i); }
  }
  map.on("click", (e) => {
    const m = library.markAt(e.point);
    if (!m) return;
    if (!LIB_ONLY) emit("libview-pick", { id: m.id }).catch(() => {}); // to the Library window, if open
    if (!root.hidden) pickId(m.id);
  });

  // ---------- details: one mark's card, or the actions for several ----------------------------
  const groupOptions = (sel0) => {
    const s = document.createElement("select");
    s.append(new Option("(no folder)", ""));
    for (const [id, p] of [...paths].sort((a, b) => (byG.get(b[0])?.system === "inbox") - (byG.get(a[0])?.system === "inbox") || a[1].localeCompare(b[1]))) {
      const o = new Option(p, String(id));
      o.disabled = !!byG.get(id)?.locked && id !== sel0;
      s.append(o);
    }
    s.value = sel0 == null ? "" : String(sel0);
    return s;
  };
  function renderDetails() {
    details.innerHTML = "";
    const ms = chosen();
    if (!ms.length) {
      const n = all.length, g = groups.length;
      details.innerHTML = `<p class="wx-note">${n.toLocaleString()} mark${n === 1 ? "" : "s"} in ${g.toLocaleString()} folder${g === 1 ? "" : "s"}. Select marks to change them (Ctrl and Shift for more than one); drag them onto a folder to move them there.</p>`;
      return;
    }
    if (ms.length === 1) return card(ms[0]);
    many(ms);
  }
  function card(m) {
    const lk = locked(m);
    const f = document.createElement("form");
    f.className = "lv-card";
    f.innerHTML = `
      <label>Name <input name="name" maxlength="120"></label>
      <label>Type <span class="lv-kind"></span></label>
      <label>Folder <span class="lv-grp"></span></label>
      <label>Latitude <input name="lat"></label>
      <label>Longitude <input name="lon"></label>
      <label class="lv-notes">Notes <textarea name="notes" rows="3"></textarea></label>
      <p class="lv-info wx-note"></p>
      <div class="wx-row"><button type="submit" class="on">Save</button><button type="button" data-act="show">Show on chart</button><button type="button" data-act="edit" title="Open it in the Library drawer's mark card (barrier, Position from…)">More…</button><span class="grow"></span><button type="button" data-act="del">Delete</button></div>`;
    // (not f.name: on a form that is the form's own name)
    const box = (n) => f.querySelector(`[name="${n}"]`);
    box("name").value = m.name;
    box("lat").value = ddm(m.lat, "N", "S");
    box("lon").value = ddm(m.lon, "E", "W");
    box("notes").value = m.notes;
    const kind = library.kindSelect(true);
    kind.name = "kind";
    kind.value = m.kind || "mark";
    f.querySelector(".lv-kind").append(kind);
    const grp = groupOptions(m.group_id);
    grp.name = "group";
    f.querySelector(".lv-grp").append(grp);
    const info = [];
    if (!m.date_unknown && m.created) info.push(`Made ${fmtDate(m.created)}`);
    if (m.modified) info.push(`changed ${fmtDate(m.modified)}`);
    const d = inboxLeft(m, Date.now() / 1000);
    if (d != null) info.push(d > 0 ? `in the Inbox: to the Trash in ${d} day${d === 1 ? "" : "s"} unless moved to a folder` : "in the Inbox: going to the Trash");
    if (library.inRoute(m)) info.push("used in a saved route");
    if (lk) info.push("its folder is locked: unlock it to change it");
    f.querySelector(".lv-info").textContent = info.join(" · ");
    details.append(f);
    iconSelect(kind, (v) => library.kindIcon(v));
    for (const el of f.querySelectorAll("input, select, textarea, button[type=submit], [data-act=del]")) el.disabled = lk;
    // the panel's keys stay in it (Delete in a box deletes text, not the mark)
    f.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Escape") table.focus(); });
    f.onsubmit = async (e) => {
      e.preventDefault();
      const lat = parseCoord(box("lat").value, "NS"), lon = parseCoord(box("lon").value, "EW");
      if (lat === null || Math.abs(lat) > 90 || lon === null || Math.abs(lon) > 180) { activity.note("Position not understood: try 41 15.20 S and 173 17.50 E"); return; }
      const out = { ...m, name: box("name").value.trim(), kind: kind.value, notes: box("notes").value.trim(), lat, lon };
      const st = styleOf(out.kind);
      if (st) { out.kind = st.kind; out.colour = st.colour; if (!out.name) out.name = st.name.trim(); }
      const gid = grp.value ? Number(grp.value) : null;
      out.group_id = gid;
      out.group = gid == null ? "" : byG.get(gid)?.name ?? "";
      delete out.inbox_at;
      try { await invoke("mark_save", { mark: out }); activity.note(`Saved ${out.name || "the mark"}`); } catch (err) { activity.note(`Could not save: ${err}`); }
      await library.refresh();
      table.focus({ preventScroll: true });
    };
    f.querySelector('[data-act="show"]').onclick = () => showOnChart([m]);
    f.querySelector('[data-act="edit"]').onclick = () => library.openMark(m.id);
    f.querySelector('[data-act="del"]').onclick = () => deleteMarks([m]);
  }
  function many(ms) {
    const free = ms.filter((m) => !locked(m));
    const w = document.createElement("div");
    w.className = "lv-many";
    w.innerHTML = `<p><b></b> <span class="wx-note"></span></p>
      <div class="wx-row"><span class="lv-l">Group</span><span class="lv-grp"></span><button type="button" data-act="move">Move</button></div>
      <div class="wx-row"><span class="lv-l">Type</span><span class="lv-kind"></span><button type="button" data-act="type">Give them this type</button></div>
      <div class="wx-row"><span class="lv-l">Colour</span><input type="color" value="#e67e22"><button type="button" data-act="colour">Colour them</button></div>
      <div class="wx-row"><button type="button" data-act="show">Show on chart</button><button type="button" data-act="file" title="Write them as a library file of their own: to give another skipper, or to keep apart">Write as a library file…</button><span class="grow"></span><button type="button" data-act="del">Delete</button></div>`;
    w.querySelector("b").textContent = `${ms.length.toLocaleString()} marks selected`;
    w.querySelector(".wx-note").textContent = free.length < ms.length ? `${(ms.length - free.length).toLocaleString()} in locked groups won't change.` : "";
    const grp = groupOptions(null);
    grp.querySelector('option[value=""]').textContent = "— choose a folder —";
    w.querySelector(".lv-grp").append(grp);
    const kind = library.kindSelect(true);
    w.querySelector(".lv-kind").append(kind);
    details.append(w);
    iconSelect(kind, (v) => library.kindIcon(v));
    w.addEventListener("keydown", (e) => e.stopPropagation());
    const ids = free.map((m) => m.id);
    const update = async (change, what) => {
      if (!ids.length) return;
      try { const n = await invoke("marks_update", { ids, ...change }); activity.note(`${n.toLocaleString()} mark${n === 1 ? "" : "s"} ${what}`); } catch (e) { activity.note(String(e)); }
      await library.refresh();
    };
    w.querySelector('[data-act="move"]').onclick = () => { const g = byG.get(Number(grp.value)); if (g) moveMarks(ids, g); };
    w.querySelector('[data-act="type"]').onclick = () => {
      const st = styleOf(kind.value);
      update(st ? { kind: st.kind, colour: st.colour } : { kind: kind.value }, `now ${(st?.name.trim() || typeName({ kind: st?.kind ?? kind.value })).toLowerCase()}`);
    };
    w.querySelector('[data-act="colour"]').onclick = () => { const c = w.querySelector('input[type="color"]').value; update({ colour: c }, `coloured ${c}`); };
    w.querySelector('[data-act="show"]').onclick = () => showOnChart(ms);
    w.querySelector('[data-act="file"]').onclick = () => exportLibraryFile({ marks: ms.map((m) => m.id) }, `${ms.length.toLocaleString()} marks`, "marks");
    w.querySelector('[data-act="del"]').onclick = () => deleteMarks(ms);
  }
  async function deleteMarks(ms) {
    const free = ms.filter((m) => !locked(m));
    if (!free.length) { activity.note("Those marks are in locked folders: unlock the folder to delete them"); return; }
    const inR = free.filter((m) => library.inRoute(m)).length;
    // in routes: which, and Open the route instead (library.js); then the usual question
    if (inR && !(await library.checkRouteUse(free))) return;
    const v = inR ? {} : await ask({
      title: `Delete ${free.length === 1 ? `“${free[0].name || "the mark"}”` : `${free.length.toLocaleString()} marks`}?`,
      note: [`They go to the Trash (Library menu › Trash brings them back for 30 days).`, inR ? `${inR.toLocaleString()} ${inR === 1 ? "is" : "are"} in saved routes and will be taken out of them.` : "", free.length < ms.length ? `${(ms.length - free.length).toLocaleString()} in locked groups stay.` : ""].filter(Boolean).join(" "),
      ok: "Delete",
    });
    if (!v) return;
    try {
      const n = await invoke("marks_delete", { ids: free.map((m) => m.id), force: true });
      activity.note(`Deleted ${n.toLocaleString()} mark${n === 1 ? "" : "s"}`);
    } catch (e) { activity.note(`Could not delete: ${e}`); }
    for (const m of free) sel.delete(m.id);
    await library.refresh();
    table.focus({ preventScroll: true });
  }

  // ---------- Pop out --------------------------------------------------------------------------
  $(".lv-pop").onclick = async () => {
    try { await invoke("library_window_open"); } catch (e) { activity.note(`Pop out: ${e}`); }
  };

  // ---------- showing it ------------------------------------------------------------------------
  function refresh() {
    load(); filter();
    renderTree(); renderHead(); renderRows(); renderDetails(); chartSel();
  }
  let dirty = true;
  library.onChange(() => { if (root.hidden) { dirty = true; return; } refresh(); });
  function apply(id) {
    const on = id === "lib" || LIB_ONLY;
    root.hidden = !on;
    document.documentElement.classList.toggle("lib-on", on);
    if (map.getLayer("lv-sel")) map.setLayoutProperty("lv-sel", "visibility", on || remoteRings ? "visible" : "none");
    if (on && (dirty || !drawn)) { dirty = false; setTab(tab); refresh(); }
    requestAnimationFrame(() => map.resize());
  }
  views.onChange((id) => apply(id));
  apply(views.current());
  return { refresh };
}
