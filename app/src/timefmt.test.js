import test from "node:test";
import assert from "node:assert/strict";
import { isoStamp, isoDay, stamp, dateOf, timeBoth } from "./timefmt.js";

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

test("local and UTC time: UTC carries its own date when it is another day", () => {
  // 08:47 NZDT on 19 Dec is 19:47 UTC on 18 Dec
  const t = Date.UTC(2026, 11, 18, 19, 47, 31);
  const s = timeBoth(t, "Pacific/Auckland").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  assert.equal(s, "19 Dec 08:47:31 local 18 Dec 19:47 UTC");
  // after 13:00 NZDT both are the same day: the date isn't repeated
  const u = timeBoth(Date.UTC(2026, 11, 19, 2, 0, 0), "Pacific/Auckland").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  assert.equal(u, "19 Dec 15:00:00 local 02:00 UTC");
});
