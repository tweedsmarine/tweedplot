import test from "node:test";
import assert from "node:assert/strict";
import { rudderScale, rudderZone } from "./rudderscale.js";

test("rudder scale: unset ±45, no arcs", () => {
  assert.deepEqual(rudderScale({}), { max: 45, advices: [] });
});

test("rudder scale: the larger stop is the end; soft limits are caution arcs; past a short stop an advice arc", () => {
  const r = rudderScale({ stopPort: 35, stopStbd: 32, softPort: 30, softStbd: 27 });
  assert.equal(r.max, 35);
  assert.deepEqual(r.advices.map((a) => [a.minAngle, a.maxAngle, a.type]), [
    [-35, -30, "caution"], [27, 32, "caution"], [32, 35, "advice"],
  ]);
});

test("rudder scale: one stop given counts for both sides; a soft limit beyond its stop is ignored", () => {
  const r = rudderScale({ stopStbd: 35, softPort: 40 });
  assert.equal(r.max, 35);
  assert.deepEqual(r.advices, []);
});

test("rudder zone: past the soft limit, at the stop", () => {
  const lim = { stopPort: 35, stopStbd: 32, softPort: 30, softStbd: 27 };
  assert.equal(rudderZone(10, lim), "");
  assert.equal(rudderZone(28, lim), "soft");
  assert.equal(rudderZone(31.6, lim), "stop");
  assert.equal(rudderZone(-31, lim), "soft");
  assert.equal(rudderZone(-29, lim), "");
  assert.equal(rudderZone(40, {}), "");
});
