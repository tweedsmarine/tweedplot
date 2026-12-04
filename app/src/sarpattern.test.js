import test from "node:test";
import assert from "node:assert/strict";
import { pathAlong, patternOutline, patternPoints, patternLegs, patternLength, groundPoints, datumAt, sweptNow, spacingNm, markerDrift, arrivalAtCsp, between, polar, offset, defaultRadius } from "./sarpattern.js";

const near = (a, b, e = 1e-6, m = "") => assert.ok(Math.abs(a - b) <= e, `${m} ${a} ≠ ${b}`);
const ang = (a, b, e = 0.01) => near(((a - b + 540) % 360) - 180, 0, e, `${a}° vs ${b}°`);

test("expanding square: S, S, 2S, 2S …, turning 90° to starboard", () => {
  const pts = patternPoints({ type: "SS", s: 0.1, radius: 0.2, course: 0, turn: 1 });
  const legs = patternLegs(pts);
  assert.deepEqual(pts[0], [0, 0], "starts at the datum");
  assert.equal(legs.length, 8); // half side reaches 0.2 NM after S…4S
  [0.1, 0.1, 0.2, 0.2, 0.3, 0.3, 0.4, 0.4].forEach((d, i) => near(legs[i].nm, d, 1e-9));
  [0, 90, 180, 270, 0, 90, 180, 270].forEach((b, i) => ang(legs[i].brg, b));
  const port = patternLegs(patternPoints({ type: "SS", s: 0.1, radius: 0.2, course: 45, turn: -1 }));
  ang(port[1].brg, 315);
});

test("sector: nine legs of R, legs 3, 6 and 9 end at the datum, 120° turns", () => {
  const pts = patternPoints({ type: "VS", s: 0.1, radius: 1, course: 0, turn: 1 });
  assert.equal(pts.length, 10);
  for (const i of [3, 6, 9]) near(Math.hypot(...pts[i]), 0, 1e-9, `leg ${i}`);
  const legs = patternLegs(pts);
  for (const l of legs) near(l.nm, 1, 1e-9);
  // 120° to starboard at each corner; straight on through the datum after legs 3 and 6
  for (let i = 1; i < legs.length; i++) ang((legs[i].brg - legs[i - 1].brg + 360) % 360, i % 3 === 0 ? 0 : 120);
  // the six radials, 60° apart
  const radials = [1, 2, 4, 5, 7, 8].map((i) => Math.round(polar(pts[i]).brg)).sort((a, b) => a - b);
  assert.deepEqual(radials, [0, 60, 120, 180, 240, 300]);
  const two = patternPoints({ type: "VS", s: 0.1, radius: 1, course: 0, turn: 1, secondPass: true });
  assert.equal(two.length, 19);
  ang(polar(two[10]).brg, 30, 1e-6);
});

test("parallel sweep: legs along the course, ½S inside the area, creeping to the first turn's side", () => {
  const pts = patternPoints({ type: "PS", s: 0.5, course: 0, turn: 1, length: 4, width: 2 });
  assert.equal(pts.length, 8); // 4 legs
  near(pts[0][0], -0.75); near(pts[0][1], -1.75); // ½S in from the west and south sides
  near(pts[1][1], 1.75);
  near(pts[6][0], 0.75); // last leg ½S in from the east side
  const legs = patternLegs(pts);
  ang(legs[0].brg, 0); ang(legs[1].brg, 90); ang(legs[2].brg, 180);
});

test("creeping line and gear line: legs across the axis, creeping along it", () => {
  const pts = patternPoints({ type: "GL", s: 0.1, course: 90, turn: 1, length: 1, width: 0.6 });
  const legs = patternLegs(pts);
  assert.equal(pts.length, 20); // 10 legs across a 1 NM line
  ang(legs[0].brg, 0); // first leg across (north), first turn to starboard leads on east along the line
  ang(legs[1].brg, 90);
  ang(legs[2].brg, 180);
  near(legs[0].nm, 0.5, 1e-9); // 0.6 wide, ½S in from each side
  near(pts[0][0], -0.45, 1e-9);
});

test("tracklines: down ½S to one side and back on the other (return), or once along it", () => {
  const r = patternPoints({ type: "TSR", s: 0.2, course: 0, turn: 1, length: 3 });
  near(r[0][0], -0.1); near(r[1][1], 3); near(r[2][0], 0.1); near(r[3][1], 0);
  near(patternLength(r), 6.2, 1e-9);
  const n = patternPoints({ type: "TSN", s: 0.2, course: 90, length: 3 });
  near(patternLength(n), 3, 1e-9);
});

test("drift: each point moved on by the drift until the boat gets there", () => {
  const ref = { pos: [173, -41], t0: 0, drift: { set: 90, kn: 1 } };
  const pts = [[0, 0], [0, 1]]; // 1 NM north through the water
  const g = groundPoints(pts, ref, 0, 4); // 15 min at 4 kn
  near(g[1].t, 900, 1e-6);
  const v = between([g[0].lon, g[0].lat], [g[1].lon, g[1].lat]);
  near(v[0], 0.25, 1e-3, "east, the drift"); near(v[1], 1, 1e-3, "north");
  // no drift: fixed over the ground
  const fixed = groundPoints(pts, { ...ref, drift: null }, 0, 4);
  near(fixed[0].lon, 173, 1e-12);
  const d = datumAt(ref, 3600);
  near(between(ref.pos, d)[0], 1, 1e-6);
});

test("reaching the CSP: where it will be by then", () => {
  const ref = { pos: [173, -41], t0: 0, drift: { set: 0, kn: 1 } };
  const from = offset([173, -41], [0, -1]); // 1 NM south of the datum
  const t = arrivalAtCsp([[0, 0]], ref, from, 0, 5); // closing at 5 kn on a datum going north at 1: 1/4 h
  near(t, 900, 15);
});

test("swept water moves on with it", () => {
  const ref = { pos: [173, -41], t0: 0, drift: { set: 180, kn: 2 } };
  const [p] = sweptNow([[173, -41, 0]], ref, 1800);
  near(between([173, -41], p)[1], -1, 1e-6); // half an hour at 2 kn south
});

test("spacing presets: halved in poor conditions; sonar from the swath", () => {
  near(spacingNm({ preset: "piw" }), 0.1);
  near(spacingNm({ preset: "small", poor: true }), 0.25);
  near(spacingNm({ preset: "own", own: 0.3, poor: true }), 0.3, 1e-12, "own: as entered");
  near(spacingNm({ preset: "sonar", swathM: 200, overlapPct: 20 }), 160 / 1852, 1e-12);
});

test("marker drift", () => {
  const a = { pos: [173, -41], t: 0 };
  const b = { pos: offset([173, -41], [0.5, 0]), t: 1800 };
  assert.deepEqual(markerDrift(a, b), { set: 90, kn: 1 });
  assert.equal(markerDrift(a, { ...b, t: 10 }), null, "too soon to tell");
});

test("default radius", () => {
  assert.equal(defaultRadius(0.1), 0.5);
  assert.equal(defaultRadius(0.5), 1.5);
  assert.equal(defaultRadius(1, "VS"), 5);
});

test("outlines: the area, the gear line, the track", () => {
  const r = patternOutline({ type: "PS", course: 0, length: 4, width: 2 });
  near(r[0][0], -1); near(r[0][1], -2); near(r[2][0], 1); near(r[2][1], 2);
  const g = patternOutline({ type: "GL", course: 90, length: 1 });
  near(g[0][0], -0.5); near(g[1][0], 0.5);
  assert.equal(patternOutline({ type: "SS" }), null);
});

test("a dense path along the legs for the chart check", () => {
  const a = [173, -41];
  const ground = [a, offset(a, [0, 0.1]), offset(a, [0.1, 0.1])].map(([lon, lat]) => ({ lon, lat }));
  const { path, leg } = pathAlong(ground, 0, 25);
  assert.equal(path.length, leg.length);
  assert.equal(leg[0], 0);
  assert.equal(leg.at(-1), 2);
  near(path[1][2], 0, 0.5); // north on the first leg
  near(path.at(-1)[2], 90, 0.5);
  assert.ok(path.length >= 15 && path.length <= 17); // 185 m / 25 m each leg
});
