import { test } from "node:test";
import assert from "node:assert/strict";

globalThis.location = { search: "" };
globalThis.window = { __TAURI_INTERNALS__: {}, addEventListener: () => {}, removeEventListener: () => {} };
const storage = new Map();
globalThis.localStorage = { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) };
const { legFor } = await import("./autopilot.js");

test("the leg carries where it starts, for NMEA 2000's route information", () => {
  const wp = { dtw: 3.3, btw: 54.2, xte: 0.12, vmc: 8 };
  const next = { lon: 173.826, lat: -40.9333, name: "French Pass", n: 2 };
  // from the previous mark
  let leg = legFor({ nav: { next, from: [173.2801, -41.2637], fromName: "Current Basin" }, wp, boat: [173.5, -41.1] });
  assert.deepEqual([leg.originLat, leg.originLon], [-41.2637, 173.2801]);
  assert.equal(leg.xteNm, 0.12);
  // a go-to: from the boat
  leg = legFor({ nav: { next, goto: true }, wp, boat: [173.5, -41.1] });
  assert.deepEqual([leg.originLat, leg.originLon], [-41.1, 173.5]);
  assert.equal(leg.originId, "Here");
});
