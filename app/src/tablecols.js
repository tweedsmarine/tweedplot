// Every table with a heading row in the app gets columns that can be made wider or narrower:
// drag the right edge of a heading; double-click it to put the table's columns back. The widths
// are kept (in this browser's storage) for each table, known by its id or, without one, by its
// class and headings, so a table drawn again (they are redrawn as data comes in) keeps them.
// The Library view's tables (div grids) do the same in libview.js and liblist.js.
//
// A table opts out with class "no-col-resize" (the polar editor's grid of cells does).

const KEY = "tp.tableCols";
let saved = {};
try { saved = JSON.parse(localStorage.getItem(KEY) || "{}") || {}; } catch { /* storage unavailable */ }
const store = () => { try { localStorage.setItem(KEY, JSON.stringify(saved)); } catch { /* ignore */ } };

/** The heading cells of a table's (last) heading row. */
const heads = (table) => {
  const rows = table.tHead?.rows;
  return rows?.length ? [...rows[rows.length - 1].cells] : [];
};
const tableKey = (table) => table.id || `${table.className}|${heads(table).map((th) => th.textContent.trim()).join("|")}`;

/** Fix the table's layout at the widths given (px per column), so one column can change alone. */
function fix(table, widths) {
  const ths = heads(table);
  if (widths.length !== ths.length) return false;
  ths.forEach((th, i) => { th.style.width = `${widths[i]}px`; th.style.minWidth = `${widths[i]}px`; th.style.maxWidth = `${widths[i]}px`; });
  table.style.tableLayout = "fixed";
  table.style.width = `${widths.reduce((a, b) => a + b, 0)}px`;
  table.classList.add("tc-fixed");
  return true;
}
function unfix(table) {
  for (const th of heads(table)) { th.style.width = th.style.minWidth = th.style.maxWidth = ""; }
  table.style.tableLayout = table.style.width = "";
  table.classList.remove("tc-fixed");
}

function attach(table) {
  if (table.classList.contains("no-col-resize")) return;
  const ths = heads(table);
  if (ths.length < 2 || ths.every((th) => th.querySelector(":scope > .tc-rz"))) return;
  table.classList.add("tc");
  const key = tableKey(table);
  if (saved[key]) fix(table, saved[key]);
  ths.forEach((th, i) => {
    if (th.querySelector(":scope > .tc-rz")) return;
    // the handle sits on the cell's right edge (a sticky heading is already placed)
    if (getComputedStyle(th).position === "static") th.style.position = "relative";
    const rz = document.createElement("span");
    rz.className = "tc-rz";
    rz.title = "Drag to make the column wider or narrower (double-click: all back to their own widths)";
    rz.addEventListener("click", (e) => e.stopPropagation()); // not a click on the heading (sorting)
    rz.addEventListener("pointerdown", (e) => {
      e.preventDefault(); e.stopPropagation();
      rz.setPointerCapture?.(e.pointerId);
      const cells = heads(table);
      const widths = cells.map((c) => Math.round(c.getBoundingClientRect().width));
      fix(table, widths);
      const x0 = e.clientX, w0 = widths[i];
      const move = (ev) => { widths[i] = Math.max(24, Math.round(w0 + ev.clientX - x0)); fix(table, widths); };
      const up = () => { rz.removeEventListener("pointermove", move); saved[tableKey(table)] = widths.slice(); store(); };
      rz.addEventListener("pointermove", move);
      rz.addEventListener("pointerup", up, { once: true });
    });
    rz.addEventListener("dblclick", (e) => { e.preventDefault(); e.stopPropagation(); delete saved[tableKey(table)]; store(); unfix(table); });
    th.append(rz);
  });
}

/** Watch the page: every table with a heading, now and drawn later, gets the handles. */
export function setupTableCols(root = document.body) {
  const scan = () => { for (const t of root.querySelectorAll("table")) attach(t); };
  scan();
  let queued = false;
  new MutationObserver(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; scan(); });
  }).observe(root, { childList: true, subtree: true });
}
