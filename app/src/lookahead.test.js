import test from "node:test";
import assert from "node:assert/strict";
import { lookAheadDefaults, lookAheadPath, lookAheadRing, pathLengthM, positionErrorM } from "./lookahead.js";

test("default size from the boat's length", () => {
  assert.deepEqual(lookAheadDefaults(10, 3.5), { minutes: 4, minDistM: 100, halfWidthM: 20, halfAngleDeg: 10 });
  assert.deepEqual(lookAheadDefaults(25, 8), { minutes: 6, minDistM: 130, halfWidthM: 25, halfAngleDeg: 10 });
  assert.equal(lookAheadDefaults(120, 20).minutes, 15);
  assert.equal(lookAheadDefaults(0, 0).minutes, 4, "not set: a 12 m boat");
});

test("position error", () => {
  assert.equal(positionErrorM({ pos_error: 3.2, hdop: 9 }), 3.2);
  assert.equal(positionErrorM({ hdop: 1.2 }), 6);
  assert.equal(positionErrorM({}), 10);
});

const base = { pos: [174, -41], cog: 0, sogKn: 6, rot: 0, shape: "cone", minutes: 5, minDistM: 100, halfWidthM: 20, halfAngleDeg: 10, posErrM: 5 };

test("length: minutes at speed, at least the least distance", () => {
  const p = lookAheadPath(base);
  assert.ok(Math.abs(pathLengthM(p) - 6 * 1852 * 5 / 60) < 5); // 926 m
  assert.ok(Math.abs(pathLengthM(lookAheadPath({ ...base, sogKn: 0.5 })) - 100) < 2);
});

test("a cone widens, a frame doesn't; both by the position error", () => {
  const c = lookAheadPath(base), f = lookAheadPath({ ...base, shape: "frame" });
  assert.equal(c[0][3], 25);
  assert.ok(Math.abs(c.at(-1)[3] - (25 + 926 * Math.tan(Math.PI / 18))) < 2);
  assert.ok(f.every((p) => p[3] === 25));
});

test("rate of turn curves the track to starboard", () => {
  const p = lookAheadPath({ ...base, rot: 30 }); // 30°/min for 5 min: 150°
  const end = p.at(-1);
  assert.ok(end[0] > 174, "east of the start");
  assert.ok(Math.abs(end[2] - 150) < 2, `heading at the end ${end[2]}`);
  // under 1°/min: straight
  assert.ok(lookAheadPath({ ...base, rot: 0.8 }).every((q) => q[0] === 174));
  // the turn is kept within 180°
  assert.ok(Math.abs(lookAheadPath({ ...base, rot: 200 }).at(-1)[2] - 180) < 2);
});

test("the outline is closed, port then starboard", () => {
  const r = lookAheadRing(lookAheadPath({ ...base, shape: "frame" }));
  assert.deepEqual(r[0], r.at(-1));
  assert.ok(r[0][0] < 174 && r[Math.floor(r.length / 2) + 1][0] > 174);
});
