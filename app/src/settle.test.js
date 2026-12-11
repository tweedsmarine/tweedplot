import test from "node:test";
import assert from "node:assert/strict";
import { onSettled, FOLLOW, isFollow, SETTLE_MS } from "./settle.js";

function fakeMap() {
  const fns = [];
  return { on: (t, fn) => { if (t === "moveend") fns.push(fn); }, end: (e = {}) => fns.forEach((f) => f(e)) };
}

test("own moves run once the chart settles, follow moves at most once a period", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const map = fakeMap();
  let n = 0;
  onSettled(map, () => n++, 1000);
  map.end();
  assert.equal(n, 0, "not in the same task as the end of the move");
  t.mock.timers.tick(SETTLE_MS);
  assert.equal(n, 1);
  for (let i = 0; i < 10; i++) { map.end({ ...FOLLOW }); t.mock.timers.tick(100); }
  assert.equal(n, 2, "ten follow moves in a second: one run, when the second was up");
  map.end({ ...FOLLOW });
  t.mock.timers.tick(500);
  assert.equal(n, 2);
  map.end(); // the skipper's own move: soon, and the waiting follow run is dropped
  t.mock.timers.tick(SETTLE_MS);
  assert.equal(n, 3);
  t.mock.timers.tick(2000);
  assert.equal(n, 3);
});

test("after own moves the handlers run once each, one per frame, once the chart is still", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const map = fakeMap();
  let moving = false;
  map.isMoving = () => moving;
  const ran = [];
  for (const name of ["a", "b", "c"]) onSettled(map, () => ran.push(name));
  map.end(); t.mock.timers.tick(50); map.end(); t.mock.timers.tick(50); map.end();
  t.mock.timers.tick(SETTLE_MS - 1);
  assert.deepEqual(ran, [], "still settling");
  t.mock.timers.tick(1);
  assert.deepEqual(ran, ["a"], "one in this frame");
  moving = true; // moved again: the rest wait
  t.mock.timers.tick(100);
  assert.deepEqual(ran, ["a"]);
  moving = false;
  map.end();
  t.mock.timers.tick(SETTLE_MS);
  for (let i = 0; i < 4; i++) t.mock.timers.tick(16);
  assert.deepEqual([...ran].slice(1).sort(), ["a", "b", "c"], "each once more after the new move");
});

test("isFollow", () => {
  assert.equal(isFollow({ ...FOLLOW, type: "moveend" }), true);
  assert.equal(isFollow({ type: "moveend" }), false);
  assert.equal(isFollow(undefined), false);
});
