import test from "node:test";
import assert from "node:assert/strict";
import { rhumb, rhumbDestination, clearingZone, clearingInfo, bowOf } from "./navmath.js";

test("rhumbDestination is the inverse of rhumb", () => {
  const a = [174.8, -36.8];
  const b = rhumbDestination(a, 70, 12);
  const r = rhumb(a, b);
  assert.ok(Math.abs(r.brg - 70) < 1e-6 && Math.abs(r.nm - 12) < 1e-6, JSON.stringify(r));
});

test("a clearing zone puts the third point 90° off on the danger side", () => {
  const mark = [174.8, -36.8];
  const end = rhumbDestination(mark, 45, 5);
  // danger to the right (clockwise) of the bearing: a point at 90°T from the mark
  const right = clearingZone(mark, end, rhumbDestination(mark, 100, 1));
  const ri = clearingInfo(right);
  // the mark bears 225° from the boat out at 045° from it; the danger is to the left looking at the mark
  assert.ok(Math.abs(ri.brg - 225) < 1e-6 && Math.abs(ri.nm - 5) < 1e-6);
  assert.equal(ri.side, -1);
  assert.ok(Math.abs(rhumb(mark, right[2]).brg - 135) < 1e-6);
  const left = clearingZone(mark, end, rhumbDestination(mark, 350, 1));
  assert.equal(clearingInfo(left).side, 1);
  assert.ok(Math.abs(rhumb(mark, left[2]).brg - 315) < 1e-6);
});

test("the bow is found from the antenna's distance aft and its offset off the centreline", () => {
  const p = [173.27, -41.26];
  const m = (a, b) => [((b[0] - a[0]) * 111120 * Math.cos((a[1] * Math.PI) / 180)), (b[1] - a[1]) * 111120];
  // heading north, antenna 10 m aft and 2 m to starboard: the bow is 10 m north and 2 m west
  const [e, n] = m(p, bowOf(p, { heading: 0 }, 10, 2).pos);
  assert.ok(Math.abs(n - 10) < 0.05 && Math.abs(e + 2) < 0.05, `${e}, ${n}`);
  // heading east, antenna 1.5 m to port: the bow is 1.5 m south of the antenna's line
  const [e2, n2] = m(p, bowOf(p, { heading: 90 }, 0, -1.5).pos);
  assert.ok(Math.abs(e2) < 0.05 && Math.abs(n2 + 1.5) < 0.05, `${e2}, ${n2}`);
  // no heading: the antenna itself
  assert.deepEqual(bowOf(p, {}, 10, 2).pos, p);
});

test("the next mark from the boat: the end of the leg nearest it", async () => {
  const { nearestLeg } = await import("./navmath.js");
  // Nelson towards French Pass: start, then three marks going north-east
  const r = { start: [173.25, -41.2], marks: [{ lon: 173.4, lat: -41.1 }, { lon: 173.6, lat: -41.0 }, { lon: 173.8, lat: -40.9 }] };
  assert.equal(nearestLeg(r, [173.26, -41.19]), 0, "at the start: the first mark");
  assert.equal(nearestLeg(r, [173.5, -41.06]), 1, "on the second leg");
  assert.equal(nearestLeg(r, [173.75, -40.93]), 2, "on the last leg");
  // a round trip, the boat at the start (= the last mark): the first mark, not the last
  const loop = { start: [173.0, -41.0], marks: [{ lon: 173.2, lat: -41.0 }, { lon: 173.1, lat: -40.9 }, { lon: 173.0, lat: -41.0 }] };
  assert.equal(nearestLeg(loop, [173.0, -41.0]), 0);
  // no start set: the first leg is the first mark itself
  assert.equal(nearestLeg({ start: null, marks: r.marks }, [173.3, -41.15]), 0, "no start: short of the first mark");
  assert.equal(nearestLeg({ start: null, marks: r.marks }, [173.45, -41.07]), 1, "no start: past the first mark");
});

test("the next mark from the boat keeps the last one navigated to where legs lie on top of each other", async () => {
  const { nearestLeg } = await import("./navmath.js");
  // out to an island and back the same way: legs 1 and 2 lie on top of each other
  const r = { start: [173.0, -41.0], marks: [{ lon: 173.3, lat: -41.0 }, { lon: 173.0, lat: -41.0 }] };
  const b = [173.15, -41.0];
  assert.equal(nearestLeg(r, b), 0, "no preference: the earlier leg");
  assert.equal(nearestLeg(r, b, 1), 1, "on the way back: still the way back");
  // a preference far from the boat doesn't hold
  const r2 = { start: [173.0, -41.0], marks: [{ lon: 173.2, lat: -41.0 }, { lon: 173.4, lat: -41.0 }, { lon: 173.6, lat: -41.0 }] };
  assert.equal(nearestLeg(r2, [173.1, -41.0], 2), 0, "back before the first mark: the first mark, not the one last navigated to");
});
