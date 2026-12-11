// The Library view's tree of folders, and which marks each node holds (libview.js).
// Kept apart from the page so it can be tested without one.
//
// Folders are like folders on a computer: each holds marks and other folders. Nodes: "all"
// (every mark), "none" (marks in no folder), "g:<id>" (a folder: its own marks and every mark
// in the folders below it). Folder objects are the library's (groups.rs).

/** Days a mark stays in the Inbox (the library's INBOX_DAYS). */
export const INBOX_DAYS = 5;

/** Whole days left before an Inbox mark goes to the Trash (0 or less: due), or null outside it. */
export function inboxLeft(m, nowSec) {
  if (m.inbox_at == null) return null;
  return Math.ceil((m.inbox_at + INBOX_DAYS * 86400 - nowSec) / 86400);
}

const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }) || a.id - b.id;

function children(groups) {
  const kids = new Map();
  for (const g of groups) { if (g.parent != null) { if (!kids.has(g.parent)) kids.set(g.parent, []); kids.get(g.parent).push(g); } }
  return kids;
}

/** The ids of the folder `id` and every folder below it (a loop in damaged data can't hang it). */
export function groupsBelow(id, groups, kids = children(groups)) {
  const out = new Set([id]), todo = [id];
  while (todo.length) {
    for (const c of kids.get(todo.pop()) ?? []) {
      if (out.has(c.id)) continue;
      out.add(c.id);
      todo.push(c.id);
    }
  }
  return out;
}

/** The marks a node holds: a folder, its own and those in every folder below it. */
export function marksUnder(node, marks, groups) {
  if (node === "all") return marks.slice();
  if (node === "none") return marks.filter((m) => m.group_id == null);
  const id = Number(String(node).slice(2));
  const ids = groupsBelow(id, groups);
  return marks.filter((m) => ids.has(m.group_id));
}

/** The rows to draw, in order: All marks, the Inbox, the folder tree (by name or by how many marks
 *  each holds, counting the folders inside; only open folders' contents), then "(no folder)" if
 *  any. Each: { node, kind, label, depth, count, group, hasKids, mixed }. `mixed`: the folders
 *  below aren't all shown or all hidden the same as this one (the tick is drawn part-ticked). */
export function treeRows(groups, marks, open, sort = { by: "name", dir: 1 }) {
  const count = new Map();
  for (const m of marks) if (m.group_id != null) count.set(m.group_id, (count.get(m.group_id) ?? 0) + 1);
  const known = new Set(groups.map((g) => g.id));
  const kidsAll = children(groups);
  const kids = new Map();
  for (const g of groups) {
    if (g.system === "inbox") continue;
    const p = g.parent != null && known.has(g.parent) ? g.parent : null; // a lost parent: shown at the top
    if (!kids.has(p)) kids.set(p, []);
    kids.get(p).push(g);
  }
  const byId = new Map(groups.map((g) => [g.id, g]));
  const memo = new Map();
  const below = (g) => { if (!memo.has(g.id)) memo.set(g.id, groupsBelow(g.id, groups, kidsAll)); return memo.get(g.id); };
  const total = (g) => [...below(g)].reduce((n, id) => n + (count.get(id) ?? 0), 0);
  const mixed = (g) => [...below(g)].some((id) => byId.get(id)?.shown !== g.shown);
  const row = (g, depth, kind, label) => ({ node: `g:${g.id}`, kind, label, depth, count: total(g), group: g, hasKids: (kids.get(g.id) ?? []).length > 0, mixed: mixed(g) });
  const rows = [{ node: "all", kind: "all", label: "All marks", depth: 0, count: marks.length, group: null, hasKids: false, mixed: false }];
  const inbox = groups.find((g) => g.system === "inbox");
  if (inbox) rows.push(row(inbox, 0, "folder inbox", "Inbox"));
  const seen = new Set();
  const walk = (p, depth) => {
    const list = (kids.get(p) ?? []).slice().sort((a, b) => sort.dir * (sort.by === "count" ? total(a) - total(b) || byName(a, b) : byName(a, b)));
    for (const g of list) {
      if (seen.has(g.id)) continue;
      seen.add(g.id);
      const r = row(g, depth, "folder", g.name);
      rows.push(r);
      if (r.hasKids && open.has(g.id)) walk(g.id, depth + 1);
    }
  };
  walk(null, 0);
  const none = marks.filter((m) => m.group_id == null).length;
  if (none) rows.push({ node: "none", kind: "none", label: "(no folder)", depth: 0, count: none, group: null, hasKids: false, mixed: false });
  return rows;
}
