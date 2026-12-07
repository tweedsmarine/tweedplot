import test from "node:test";
import assert from "node:assert/strict";
import { lookAheadDefaults, lookAheadPath, lookAheadRing, makeTrackTurn, pathLengthM, positionErrorM } from "./lookahead.js";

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

test("rate of turn curves the track to starboard, held or fading", () => {
  const held = lookAheadPath({ ...base, rot: 30, fadeMin: 0, maxBendDeg: 180 }); // 30°/min for 5 min: 150°
  assert.ok(held.at(-1)[0] > 174, "east of the start");
  assert.ok(Math.abs(held.at(-1)[2] - 150) < 2, `heading at the end ${held.at(-1)[2]}`);
  // fading over half a minute (the default): 30 × 0.5 × (1 − e^−10) ≈ 15°
  const fading = lookAheadPath({ ...base, rot: 30 });
  assert.ok(Math.abs(fading.at(-1)[2] - 15) < 0.5, `heading at the end ${fading.at(-1)[2]}`);
  // a fast turn bends it 45° at most (the default)
  assert.ok(Math.abs(lookAheadPath({ ...base, rot: 150 }).at(-1)[2] - 45) < 0.5);
  // under 1°/min: straight
  assert.ok(lookAheadPath({ ...base, rot: 0.8 }).every((q) => q[0] === 174));
  // never over 180°
  assert.ok(Math.abs(lookAheadPath({ ...base, rot: 200, fadeMin: 0, maxBendDeg: 400 }).at(-1)[2] - 180) < 2);
});

// a sample a second, the course 40° + f(t s) with ±1° of noise; the rates returned
function run(f, secs, extra = {}) {
  const tr = makeTrackTurn();
  let x = 7;
  const noise = () => { x = (x * 16807) % 2147483647; return (x / 2147483647 - 0.5) * 2; };
  const out = [];
  for (let s = 0; s <= secs; s++) out.push(tr({ cog: (((40 + f(s) + noise()) % 360) + 360) % 360, sog: 8, ...extra }, s * 1000));
  return out;
}
const firstAt = (rs, from = 0) => rs.findIndex((r, i) => i >= from && r !== 0);

test("damped turn: an alteration is followed as it happens", () => {
  // 30° at 2°/s from t 50 s (the simulator's rate): curving within 6 s, at about 120°/min
  const fast = run((s) => (s < 50 ? 0 : Math.min(30, (s - 50) * 2)), 120);
  assert.ok(firstAt(fast) >= 50 && firstAt(fast) <= 56, `curving at ${firstAt(fast)} s`);
  assert.ok(Math.abs(fast[62] - 120) < 25, `rate ${fast[62]}`);
  // straight again within 15 s of the turn ending (t 65 s)
  assert.ok(fast.slice(80).every((r) => r === 0), "straight after the turn");
  // a slow turn, 15°/min for 2 min, to port: found within 40 s
  const slow = run((s) => (s < 50 ? 0 : -Math.min(30, ((s - 50) * 15) / 60)), 200);
  const at = firstAt(slow, 50);
  assert.ok(at > 50 && at <= 90, `curving at ${at} s`);
  assert.ok(slow[150] < -10 && slow[150] > -20, `rate ${slow[150]}`);
  assert.ok(slow.slice(185).every((r) => r === 0), "straight after the turn");
});

test("damped turn: helm corrections and yaw are ignored", () => {
  for (const step of [3, 5]) {
    for (let at = 50; at < 60; at++) {
      const rs = run((s) => (s < at ? 0 : s < at + 5 ? (step * (s - at)) / 5 : step), 120);
      assert.ok(rs.every((r) => r === 0), `${step}° correction at ${at} s`);
    }
  }
  const yaw = run((s) => 1.5 * Math.sin((2 * Math.PI * s) / 8) + 2 * Math.sin((2 * Math.PI * s) / 37), 600);
  assert.ok(yaw.every((r) => r === 0), "yaw");
  assert.ok(run((s) => (4 * s) / 60, 120).every((r) => r === 0), "a drift under 5°/min");
});

test("damped turn: a sensor's rate is used the same way; heading when too slow for COG", () => {
  // a burst of 36°/min for 5 s (a 3° correction): ignored
  const burst = makeTrackTurn();
  for (let s = 0; s <= 90; s++) assert.equal(burst({ rot: s >= 50 && s < 55 ? 36 : 0, cog: 40, sog: 8 }, s * 1000), 0);
  // a steady 20°/min from a sensor, after a minute going straight
  const tr = makeTrackTurn();
  let r = 0;
  for (let s = 0; s <= 120; s++) r = tr({ rot: s < 60 ? 0 : 20, cog: 40, sog: 8 }, s * 1000);
  assert.ok(Math.abs(r - 20) < 1, `sensor ${r}`);
  // under 1.5 kn: the heading
  const slowBoat = makeTrackTurn();
  for (let s = 0; s <= 30; s++) r = slowBoat({ heading: (100 + (60 * s) / 60) % 360, cog: 0, sog: 0.8 }, s * 1000);
  assert.ok(Math.abs(r - 60) < 2, `from heading ${r}`);
  assert.equal(makeTrackTurn()({}, 0), 0);
});

test("the outline is closed, port then starboard", () => {
  const r = lookAheadRing(lookAheadPath({ ...base, shape: "frame" }));
  assert.deepEqual(r[0], r.at(-1));
  assert.ok(r[0][0] < 174 && r[Math.floor(r.length / 2) + 1][0] > 174);
});
