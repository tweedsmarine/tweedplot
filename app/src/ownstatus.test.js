import { test } from "node:test";
import assert from "node:assert/strict";
import { gnssState } from "./ownstatus.js";

test("a good 3D fix is normal and shows WGS 84", () => {
  const g = gnssState({ hasPos: true, stale: false, fix: 3, sats: 9, hdop: 0.9, err: 2.4, datum: "W84" });
  assert.equal(g.level, "ok");
  assert.deepEqual(g.parts, ["3D", "9 sats", "HDOP 0.9", "±2.4 m", "WGS 84"]);
});

test("degraded geometry or a 2D fix is amber", () => {
  assert.equal(gnssState({ hasPos: true, fix: 3, hdop: 3.2 }).level, "warn");
  assert.equal(gnssState({ hasPos: true, fix: 2, hdop: 1 }).level, "warn");
  assert.equal(gnssState({ hasPos: true, sats: 5 }).level, "warn");
});

test("no fix, a stale position, poor HDOP or another datum is red", () => {
  assert.equal(gnssState({ hasPos: true, fix: 1 }).level, "alarm");
  assert.equal(gnssState({ hasPos: true, stale: true }).level, "alarm");
  assert.equal(gnssState({ hasPos: true, hdop: 6 }).level, "alarm");
  const d = gnssState({ hasPos: true, fix: 3, datum: "W72" });
  assert.equal(d.level, "alarm");
  assert.ok(d.parts.includes("DATUM WGS 72"));
});

test("red stays red when an amber reason follows", () => {
  assert.equal(gnssState({ hasPos: true, stale: true, fix: 2 }).level, "alarm");
});

test("no position at all", () => {
  assert.equal(gnssState({ hasPos: false }).level, "none");
});

import { skySummary } from "./ownstatus.js";
test("the sky plot gets placed satellites with their constellation, and the summary counts", () => {
  const s = skySummary([
    { id: 4, system: "gps", elevation: 62, azimuth: 45, snr: 44, used: true },
    { id: 9, system: "gps", elevation: null, azimuth: null, snr: null, used: false },
    { id: 70, system: "glonass", elevation: 40, azimuth: 90, snr: 35, used: false },
    { id: 133, system: "sbas", elevation: 30, azimuth: 10, snr: 30, used: false },
  ]);
  assert.equal(s.plot.length, 3);
  assert.deepEqual(s.plot[0], { id: 4, azimuth: 45, elevation: 62, tracked: true, constellation: "gps" });
  assert.equal(s.plot[2].constellation, undefined);
  assert.equal(s.text, "1 used of 4 in view (GPS 2, GLONASS 1, SBAS 1)");
});

test("satellites used: the fix's count when the receiver's GSA names none", () => {
  const sats = [{ id: 3, system: "gps", elevation: 7, azimuth: 301, snr: 36, used: false }, { id: 8, system: "gps", elevation: 53, azimuth: 319, snr: 40, used: false }];
  assert.equal(skySummary(sats, 5).used, 5);
  assert.match(skySummary(sats, 5).text, /doesn't say which/);
  assert.equal(skySummary(sats).used, 0);
});

test("the one-line summary: fix, HDOP, datum", () => {
  assert.deepEqual(gnssState({ hasPos: true, stale: false, fix: 3, sats: 9, hdop: 1, err: 2.4, datum: "W84" }).short, ["3D", "HDOP 1.0", "WGS 84"]);
  assert.deepEqual(gnssState({ hasPos: true, stale: true, fix: 3, hdop: 1 }).short, ["Stale", "3D", "HDOP 1.0", "WGS 84"]);
  assert.deepEqual(gnssState({ hasPos: false }).short, ["No position"]);
});
