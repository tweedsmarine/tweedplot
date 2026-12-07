import test from "node:test";
import assert from "node:assert/strict";
import { makeTurnRate } from "./turnrate.js";

// feed `secs` of heading turning at `rate` °/min, once a second; returns the last result
function feed(tr, { rate, secs, start = 350, t0 = 0, extra = {} }) {
  let r;
  for (let s = 0; s <= secs; s++) r = tr({ heading: (((start + (rate * s) / 60) % 360) + 360) % 360, ...extra }, t0 + s * 1000);
  return r;
}

test("a sensor's rate of turn is used as it is", () => {
  const tr = makeTurnRate();
  assert.deepEqual(tr({ rot: -12.5, heading: 10 }, 0), { rot: -12.5, derived: false });
});

test("worked out from the heading, across north, to starboard and port", () => {
  const r = feed(makeTurnRate(), { rate: 30, secs: 30 });
  assert.equal(r.derived, true);
  assert.ok(Math.abs(r.rot - 30) < 1.5, `rot ${r.rot}`);
  const p = feed(makeTurnRate(), { rate: -20, secs: 30, start: 5 });
  assert.ok(Math.abs(p.rot + 20) < 1.5, `rot ${p.rot}`);
});

test("a steady heading (or a slow drift under 3°/min) counts as no turn", () => {
  assert.equal(feed(makeTurnRate(), { rate: 0, secs: 20 }).rot, 0);
  assert.equal(feed(makeTurnRate(), { rate: 2, secs: 20 }).rot, 0);
});

test("from the course over ground when there is no heading, only when moving", () => {
  const tr = makeTurnRate();
  let r;
  for (let s = 0; s <= 30; s++) r = tr({ cog: (100 + (15 * s) / 60) % 360, sog: 6 }, s * 1000);
  assert.ok(Math.abs(r.rot - 15) < 1.5, `rot ${r.rot}`);
  assert.equal(makeTurnRate()({ cog: 100, sog: 1 }, 0).rot, undefined);
});

test("a gap in the data starts again", () => {
  const tr = makeTurnRate();
  feed(tr, { rate: 40, secs: 20 });
  const r = tr({ heading: 90 }, 60_000);
  assert.equal(r.rot, 0);
});
