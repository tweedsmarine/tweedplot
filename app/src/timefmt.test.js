import test from "node:test";
import assert from "node:assert/strict";
import { isoStamp, isoDay, stamp, dateOf } from "./timefmt.js";

test("times are written year first, 24-hour, with seconds", () => {
  const d = new Date(2026, 11, 1, 9, 4, 5);
  assert.equal(isoStamp(d), "2026-12-01 09:04:05");
  assert.equal(isoStamp(d, false), "2026-12-01 09:04");
  assert.equal(isoDay(d), "2026-12-01");
  assert.equal(stamp(d.getTime() / 1000), "2026-12-01 09:04:05");
  assert.equal(dateOf(d.getTime() / 1000), "2026-12-01");
  assert.equal(isoStamp(new Date(2026, 0, 2, 23, 59, 59)), "2026-01-02 23:59:59");
  assert.equal(stamp(null), "");
});
