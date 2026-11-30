import test from "node:test";
import assert from "node:assert/strict";
import { pickDecision } from "./pickrule.js";

test("a click with a box open: dismiss on open water, switch on a symbol", () => {
  assert.equal(pickDecision({ open: false, moved: false, placing: false, onTarget: false }), "pass");
  assert.equal(pickDecision({ open: true, moved: false, placing: false, onTarget: false }), "dismiss");
  assert.equal(pickDecision({ open: true, moved: false, placing: false, onTarget: true }), "switch");
  assert.equal(pickDecision({ open: true, moved: true, placing: false, onTarget: false }), "pass", "a drag");
  assert.equal(pickDecision({ open: true, moved: false, placing: true, onTarget: false }), "pass", "placing a ruler point, a mark…");
});
