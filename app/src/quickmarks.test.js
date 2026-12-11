import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultSlots, cleanSlots, markName, slotForKey, NAV_DEFAULTS, FISHING_DEFAULTS, styleOf, styleValue, styleLabel } from "./quickmarks.js";

test("set 1 starts as the fishing marks, set 2 as navigation symbols", () => {
  const d = defaultSlots();
  assert.equal(d.length, 10);
  assert.deepEqual(d.map((s) => s.name), ["Fish", "Fishing ground", "Bait or school sign", "Bird work", "Snag", "Wreck", "Reef or rock", "Pot or line set", "Float with flag", "Temperature break"]);
  assert.equal(d[0].kind, "sym-tri-up-f");
  assert.equal(d[8].kind, "sym-float-flag");
  assert.equal(NAV_DEFAULTS.length, 10);
  assert.deepEqual(NAV_DEFAULTS.slice(0, 2).map((s) => s.kind), ["waypoint", "anchorage"]);
  // every default is a kind a style can be
  for (const s of [...FISHING_DEFAULTS, ...NAV_DEFAULTS]) assert.ok(styleLabel(s.kind), s.kind);
});

test("stored slots are checked", () => {
  const s = cleanSlots([{ kind: "sym-fish", colour: "#ff0000", name: "Snapper" }, { kind: "nonsense" }, { kind: "sym-rock", colour: "red" }, { kind: "anchorage" }, { kind: "waypoint" }]);
  assert.deepEqual(s[0], { kind: "sym-fish", colour: "#ff0000", name: "Snapper" });
  assert.equal(s[1], null);
  assert.equal(s[2].colour, "");
  assert.equal(s[3].kind, "anchorage");
  assert.equal(s[4].kind, "waypoint");
  assert.equal(s[9], null);
  assert.equal(cleanSlots("junk")[0].name, "Fish");
  assert.equal(cleanSlots("junk", NAV_DEFAULTS)[0].kind, "waypoint");
});

test("the old untouched keys (a triangle on 1, nothing else) take the new defaults; set ones are kept", () => {
  const old = [{ kind: "sym-tri-up-f", colour: "", name: "" }, null, null, null, null, null, null, null, null, null];
  assert.equal(cleanSlots(old)[1].name, "Fishing ground");
  const mine = [{ kind: "sym-tri-up-f", colour: "", name: "" }, { kind: "sym-fish", colour: "", name: "Snapper" }, null, null, null, null, null, null, null, null];
  assert.equal(cleanSlots(mine)[1].name, "Snapper");
  assert.equal(cleanSlots(mine)[2], null);
});

test("names, keys and style values", () => {
  const when = new Date(2026, 10, 25, 19, 5, 9);
  assert.equal(markName({ kind: "sym-tri-up-f", name: "" }, when), "Filled triangle up 2026-11-25 19:05:09");
  assert.equal(markName({ kind: "sym-fish", name: "Snapper " }, when), "Snapper 2026-11-25 19:05:09");
  assert.equal(markName({ kind: "anchorage", name: "" }, when), "Good anchorage 2026-11-25 19:05:09");
  assert.equal(slotForKey({ code: "Digit1" }), 0);
  assert.equal(slotForKey({ code: "Digit0" }), 9);
  assert.equal(slotForKey({ code: "Numpad5" }), 4);
  assert.equal(slotForKey({ code: "KeyA" }), -1);
  const styles = [defaultSlots(), NAV_DEFAULTS.map((s) => ({ ...s }))];
  assert.equal(styleValue(2, 1), "style:2:1");
  assert.equal(styleOf("style:2:1", styles).kind, "anchorage");
  assert.equal(styleOf("style:1:9", styles).name, "Temperature break");
  assert.equal(styleOf("sym-fish", styles), null);
});
