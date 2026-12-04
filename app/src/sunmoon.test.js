import { test } from "node:test";
import assert from "node:assert/strict";
import { sunDay, moonDay, moonPhase, principalPhases, moonAge, moonSvg } from "./sunmoon.js";

// Reference times from PyEphem 4.2 (USNO convention: horizon −0°34′, upper limb, no extra refraction).
const near = (a, b, sec, what) => assert.ok(a != null && Math.abs(a - b) <= sec, `${what}: ${a} vs ${b} (${a == null ? "missing" : ((a - b) / 60).toFixed(1) + " min"})`);

test("Nelson, 4 Dec 2026 (NZDT day): sun, twilights and moon", () => {
  const t0 = 1796295600, t1 = t0 + 86400, lat = -41.26, lng = 173.28;
  const s = sunDay(t0, t1, lat, lng);
  near(s.rise, 1796316469, 60, "sunrise");
  near(s.set, 1796370376, 60, "sunset");
  near(s.civil.rise, 1796314486, 60, "civil dawn");
  near(s.civil.set, 1796372365, 60, "civil dusk");
  near(s.nautical.rise, 1796311967, 60, "nautical dawn");
  near(s.nautical.set, 1796374892, 60, "nautical dusk");
  assert.equal(s.always, null);
  assert.ok(Math.abs(s.dayLength - (s.set - s.rise)) <= 600);
  const m = moonDay(t0, t1, lat, lng);
  near(m.rise, 1796305322, 120, "moonrise");
  near(m.set, 1796353558, 120, "moonset");
});

test("Chatham Islands, same day", () => {
  const t0 = 1796295600, t1 = t0 + 86400, lat = -43.95, lng = -176.56;
  const s = sunDay(t0, t1, lat, lng);
  near(s.rise, 1796313489, 60, "sunrise");
  near(s.set, 1796368483, 60, "sunset");
  const m = moonDay(t0, t1, lat, lng);
  near(m.rise, 1796302701, 120, "moonrise");
  near(m.set, 1796351232, 120, "moonset");
});

test("Nelson midwinter: a day with no moonset", () => {
  const t0 = 1781953200, t1 = t0 + 86400, lat = -41.26, lng = 173.28;
  near(sunDay(t0, t1, lat, lng).rise, 1781985168, 60, "sunrise");
  const m = moonDay(t0, t1, lat, lng);
  near(m.rise, 1781999866, 120, "moonrise");
  assert.equal(m.set, null);
});

test("full moons and the phase", () => {
  const ph = principalPhases(1795000000, 1800700000).filter((p) => p.name === "Full moon");
  assert.equal(ph.length, 3);
  near(ph[0].t, 1795532009, 600, "full moon Nov 2026");
  near(ph[1].t, 1798075689, 600, "full moon Dec 2026");
  near(ph[2].t, 1800620238, 600, "full moon Jan 2027");
  const p = moonPhase(Date.UTC(2026, 11, 4) / 1000); // PyEphem: 22.8% lit, waning
  assert.ok(Math.abs(p.lit - 0.228) < 0.01);
  assert.equal(p.waxing, false);
  assert.equal(p.name, "Waning crescent");
  const age = moonAge(Date.UTC(2026, 11, 4) / 1000);
  assert.ok(age > 24 && age < 26, `age ${age}`);
});

test("polar day: the sun neither rises nor sets", () => {
  const t0 = Date.UTC(2026, 5, 21) / 1000;
  const s = sunDay(t0, t0 + 86400, 78.2, 15.6); // Longyearbyen
  assert.equal(s.always, "up");
  assert.equal(s.dayLength, 86400);
});

test("moon disc markup", () => {
  const svg = moonSvg({ lit: 0.3, waxing: true, name: "Waxing crescent" }, true);
  assert.match(svg, /^<svg class="moon-disc"/);
  assert.match(svg, /30% lit/);
});
