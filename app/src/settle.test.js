import test from "node:test";
import assert from "node:assert/strict";
import { onSettled, FOLLOW, isFollow } from "./settle.js";

function fakeMap() {
  const fns = [];
  return { on: (t, fn) => { if (t === "moveend") fns.push(fn); }, end: (e = {}) => fns.forEach((f) => f(e)) };
}

test("own moves run at once, follow moves at most once a period", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const map = fakeMap();
  let n = 0;
  onSettled(map, () => n++, 1000);
  map.end();
  assert.equal(n, 1);
  for (let i = 0; i < 10; i++) { map.end({ ...FOLLOW }); t.mock.timers.tick(100); }
  assert.equal(n, 2, "ten follow moves in a second: one run, when the second was up");
  map.end({ ...FOLLOW });
  t.mock.timers.tick(500);
  assert.equal(n, 2);
  map.end(); // the skipper's own move: at once, and the waiting follow run is dropped
  assert.equal(n, 3);
  t.mock.timers.tick(2000);
  assert.equal(n, 3);
});

test("isFollow", () => {
  assert.equal(isFollow({ ...FOLLOW, type: "moveend" }), true);
  assert.equal(isFollow({ type: "moveend" }), false);
  assert.equal(isFollow(undefined), false);
});
