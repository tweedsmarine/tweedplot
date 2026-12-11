import { test } from "node:test";
import assert from "node:assert/strict";
import { treeRows, marksUnder, groupsBelow, inboxLeft, INBOX_DAYS } from "./libtree.js";

const G = (id, name, kind = "folder", parent = null, extra = {}) => ({ id, name, kind, parent, ord: 0, system: "", shown: true, locked: false, ...extra });
const groups = [
  G(1, "Inbox", "group", null, { system: "inbox" }),
  G(2, "Fishing", "folder"),
  G(3, "2026", "folder", 2),
  G(4, "Tuna", "group", 3),
  G(5, "Hapuku", "group", 2),
  G(6, "Anchorages"),
  G(7, "Racing", "folder"),
];
const M = (id, group_id) => ({ id, group_id, name: id, notes: "" });
const marks = [M("a", 4), M("b", 4), M("c", 5), M("d", 6), M("e", 1), M("f", null)];

test("rows: All marks, the Inbox, the folders by name, open folders' contents, then no folder", () => {
  const closed = treeRows(groups, marks, new Set());
  assert.deepEqual(closed.map((r) => [r.label, r.depth, r.count]), [
    ["All marks", 0, 6], ["Inbox", 0, 1], ["Anchorages", 0, 1], ["Fishing", 0, 3], ["Racing", 0, 0], ["(no folder)", 0, 1],
  ]);
  const open = treeRows(groups, marks, new Set([2, 3]));
  assert.deepEqual(open.map((r) => [r.label, r.depth]), [
    ["All marks", 0], ["Inbox", 0], ["Anchorages", 0], ["Fishing", 0], ["2026", 1], ["Tuna", 2], ["Hapuku", 1], ["Racing", 0], ["(no folder)", 0],
  ]);
  assert.equal(open.find((r) => r.label === "2026").count, 2);
});

test("the tree sorted by name backwards, or by how many marks", () => {
  const za = treeRows(groups, marks, new Set(), { by: "name", dir: -1 });
  assert.deepEqual(za.map((r) => r.label), ["All marks", "Inbox", "Racing", "Fishing", "Anchorages", "(no folder)"]);
  const most = treeRows(groups, marks, new Set([2]), { by: "count", dir: -1 });
  assert.deepEqual(most.map((r) => r.label), ["All marks", "Inbox", "Fishing", "2026", "Hapuku", "Anchorages", "Racing", "(no folder)"]);
});

test("a node's marks: a folder holds everything below it", () => {
  assert.deepEqual(marksUnder("g:2", marks, groups).map((m) => m.id), ["a", "b", "c"]);
  assert.deepEqual(marksUnder("g:4", marks, groups).map((m) => m.id), ["a", "b"]);
  assert.deepEqual(marksUnder("g:7", marks, groups), []);
  assert.deepEqual(marksUnder("none", marks, groups).map((m) => m.id), ["f"]);
  assert.equal(marksUnder("all", marks, groups).length, 6);
});

test("damaged data: a loop or a lost parent doesn't hang or hide", () => {
  const bad = [G(10, "A", "folder", 11), G(11, "B", "folder", 10), G(12, "C", "group", 11), G(13, "Lost", "group", 99)];
  assert.deepEqual([...groupsBelow(10, bad)].sort(), [10, 11, 12]);
  const rows = treeRows(bad, [M("x", 13)], new Set([10, 11]));
  assert.ok(rows.some((r) => r.label === "Lost" && r.depth === 0 && r.count === 1));
});

test("days left in the Inbox", () => {
  const now = 1_800_000_000;
  assert.equal(inboxLeft({ inbox_at: null }, now), null);
  assert.equal(inboxLeft({ inbox_at: now }, now), INBOX_DAYS);
  assert.equal(inboxLeft({ inbox_at: now - 4.5 * 86400 }, now), 1);
  assert.ok(inboxLeft({ inbox_at: now - 6 * 86400 }, now) <= 0);
});

test("a folder's own marks count with those below it, and a part-shown folder is mixed", () => {
  const gs = [G(20, "Top"), G(21, "Sub", "folder", 20, { shown: false })];
  const ms = [M("p", 20), M("q", 21)];
  const rows = treeRows(gs, ms, new Set([20]));
  const top = rows.find((r) => r.label === "Top");
  assert.equal(top.count, 2);
  assert.ok(top.hasKids && top.mixed);
  assert.equal(rows.find((r) => r.label === "Sub").hasKids, false);
  assert.deepEqual(marksUnder("g:20", ms, gs).map((m) => m.id), ["p", "q"]);
});
