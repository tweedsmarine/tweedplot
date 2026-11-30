// Search patterns (IAMSAR Vol II/III, with the USCG letter codes): expanding square (SS), sector (VS),
// parallel sweep (PS), creeping line (CS), trackline return / non-return (TSR / TSN), and a lost
// fishing-gear line (GL: legs across the line's last known track, creeping along it).
//
// A pattern is laid out in the water's frame, relative to the datum (the most probable position of
// what is sought), in nautical miles east (x) and north (y). The object drifts with the water, so
// a pattern steered fixed over the ground would leave it behind: each waypoint is moved on by the
// drift for the time the boat will reach it (groundPoints). With no drift (gear on the seabed) the
// pattern stays where it was laid.

const rad = (d) => (d * Math.PI) / 180;
const norm = (d) => ((d % 360) + 360) % 360;
/** A vector of `d` NM on bearing `brg` (°T): [east, north]. */
export const vec = (brg, d) => [d * Math.sin(rad(brg)), d * Math.cos(rad(brg))];
const add = (a, b) => [a[0] + b[0], a[1] + b[1]];
/** A place `v` ([east, north] NM) from `p` ([lon, lat]). Flat over a search area (a few NM). */
export function offset(p, v) {
  const k = Math.cos(rad(p[1])) || 1e-9;
  return [p[0] + v[0] / 60 / k, p[1] + v[1] / 60];
}
/** From `a` to `b` ([lon, lat]): [east, north] NM. */
export function between(a, b) {
  const k = Math.cos(rad((a[1] + b[1]) / 2));
  return [(b[0] - a[0]) * 60 * k, (b[1] - a[1]) * 60];
}
/** Bearing (°T) and length (NM) of a vector. */
export const polar = (v) => ({ brg: norm((Math.atan2(v[0], v[1]) * 180) / Math.PI), nm: Math.hypot(v[0], v[1]) });

export const PATTERNS = {
  SS: { name: "Expanding square", short: "Expanding square", datumStart: true },
  VS: { name: "Sector", short: "Sector", datumStart: true },
  PS: { name: "Parallel sweep", short: "Parallel sweep" },
  CS: { name: "Creeping line", short: "Creeping line" },
  TSR: { name: "Trackline, return", short: "Trackline return" },
  TSN: { name: "Trackline, non-return", short: "Trackline" },
  GL: { name: "Lost gear line", short: "Gear line" },
};

const MAX_LEGS = 80;

/** The legs of a pattern in the water's frame: points [[x, y] NM from the datum], the first the
 *  commence search point (CSP). p = { type, s (track spacing, NM), radius (SS, VS), course (°T: SS/VS/PS
 *  the first leg, CS/GL the axis searched along, TSR/TSN the track), turn (1 starboard, -1 port),
 *  length, width (PS/CS/GL, the area; TSR/TSN the track's length), secondPass (VS) }. */
export function patternPoints(p) {
  const s = Math.max(Number(p.s) || 0, 0.005);
  const th = Number(p.course) || 0;
  const turn = p.turn === -1 ? -1 : 1;
  const R = Math.max(Number(p.radius) || 0, s);
  const L = Math.max(Number(p.length) || 0, s);
  const W = Math.max(Number(p.width) || 0, s);
  const pts = [[0, 0]];
  switch (p.type) {
    case "SS": {
      // legs of S, S, 2S, 2S, 3S … each 90° on, until the square's half side reaches the radius
      const mMax = Math.max(1, Math.ceil((2 * R) / s));
      let at = [0, 0];
      for (let k = 0; k < Math.min(2 * mMax, MAX_LEGS); k++) {
        at = add(at, vec(th + 90 * turn * k, s * (Math.floor(k / 2) + 1)));
        pts.push(at);
      }
      return pts;
    }
    case "VS": {
      // three triangles of side R, turns of 120°: legs 3, 6 and 9 end at the datum; a second pass turned 30°
      const pass = (t0) => {
        const out = [];
        for (const tri of [0, 240, 120]) {
          out.push(vec(t0 + turn * tri, R), vec(t0 + turn * (tri + 60), R), [0, 0]);
        }
        return out;
      };
      pts.push(...pass(th));
      if (p.secondPass) pts.push(...pass(th + 30 * turn));
      return pts;
    }
    case "PS": {
      // legs along the course, the first ½S inside the area's sides, creeping across to the first turn's side
      const n = Math.min(Math.max(1, Math.round(W / s)), MAX_LEGS);
      const half = Math.max(L / 2 - s / 2, 0);
      return sweep(th, th + 90 * turn, n, half, -W / 2 + s / 2, s);
    }
    case "CS":
    case "GL": {
      // legs across the axis, creeping along it from its near end; the first turn leads on along the axis
      const n = Math.min(Math.max(1, Math.round(L / s)), MAX_LEGS);
      const half = Math.max(W / 2 - s / 2, 0);
      return sweep(th - 90 * turn, th, n, half, -L / 2 + s / 2, s);
    }
    case "TSN":
      pts.push(vec(th, L));
      return pts;
    case "TSR": {
      // down one side of the track ½S off it, back up the other: the first turn crosses the track
      const left = vec(th - 90 * turn, s / 2), right = vec(th + 90 * turn, s / 2), end = vec(th, L);
      return [left, add(end, left), add(end, right), right];
    }
    default:
      return pts;
  }
}

/** What the pattern searches, in the water's frame (NM from the datum): the area's outline (PS, CS), the
 *  gear line (GL) or the track (TSR, TSN); null for SS and VS (the datum is enough). */
export function patternOutline(p) {
  const th = Number(p.course) || 0;
  const L = Math.max(Number(p.length) || 0, 0.01), W = Math.max(Number(p.width) || 0, 0.01);
  if (p.type === "GL") return [vec(th, -L / 2), vec(th, L / 2)];
  if (p.type === "TSR" || p.type === "TSN") return [[0, 0], vec(th, L)];
  if (p.type !== "PS" && p.type !== "CS") return null;
  const a = vec(th, L / 2), c = vec(th + 90, W / 2);
  const q = (i, j) => [i * a[0] + j * c[0], i * a[1] + j * c[1]];
  return [q(-1, -1), q(1, -1), q(1, 1), q(-1, 1), q(-1, -1)];
}

/** Parallel legs: along `legBrg`, ±`half` NM about the centre line, `n` of them `s` apart along
 *  `creepBrg` starting `first` NM from the centre. Alternate legs run back. */
function sweep(legBrg, creepBrg, n, half, first, s) {
  const out = [];
  for (let j = 0; j < n; j++) {
    const across = vec(creepBrg, first + j * s);
    const a = add(across, vec(legBrg, -half)), b = add(across, vec(legBrg, half));
    if (j % 2) out.push(b, a); else out.push(a, b);
  }
  return out;
}

/** Each leg's course through the water (°T) and length (NM). */
export function patternLegs(pts) {
  const out = [];
  for (let i = 1; i < pts.length; i++) {
    const v = [pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]];
    out.push(polar(v));
  }
  return out;
}

/** Total length (NM) through the water. */
export const patternLength = (pts) => patternLegs(pts).reduce((a, l) => a + l.nm, 0);

/** The drift as a vector (NM per hour east, north) from { set (°T, the way it goes), kn }. */
export const driftVec = (d) => (d && d.kn > 0 ? vec(d.set, d.kn) : [0, 0]);

/** Where the datum is at time `t` (Unix s): its place `pos` at `t0`, moved on by the drift since. */
export function datumAt(ref, t) {
  const dv = driftVec(ref.drift);
  const h = (t - ref.t0) / 3600;
  return offset(ref.pos, [dv[0] * h, dv[1] * h]);
}

/** The pattern over the ground: each point { lon, lat, t } with t the time the boat reaches it at
 *  `speed` kn through the water, leaving the CSP at `startT`. `ref` = { pos, t0, drift } (datumAt). */
export function groundPoints(pts, ref, startT, speed) {
  const v = Math.max(Number(speed) || 0, 0.5);
  let t = startT;
  const out = [];
  pts.forEach((w, i) => {
    if (i > 0) t += (Math.hypot(w[0] - pts[i - 1][0], w[1] - pts[i - 1][1]) / v) * 3600;
    const [lon, lat] = offset(datumAt(ref, t), w);
    out.push({ lon, lat, t });
  });
  return out;
}

/** The time (Unix s) to reach the CSP from `from` ([lon, lat]) at `speed` kn over the ground: where the CSP
 *  will be by then (it drifts), worked out in a few steps. */
export function arrivalAtCsp(pts, ref, from, now, speed) {
  const v = Math.max(Number(speed) || 0, 0.5);
  let t = now;
  for (let k = 0; k < 6; k++) {
    const csp = offset(datumAt(ref, t), pts[0]);
    const nm = polar(between(from, csp)).nm;
    const next = now + (nm / v) * 3600;
    if (Math.abs(next - t) < 1) return next;
    t = next;
  }
  return t;
}

/** The boat's track since the search began, moved on with the water to `now`: what it has swept,
 *  where that water is now. `track`: [[lon, lat, t]]. */
export function sweptNow(track, ref, now) {
  const here = datumAt(ref, now);
  return track.map(([lon, lat, t]) => {
    const then = datumAt(ref, t);
    return offset([lon, lat], between(then, here));
  });
}

/** Track spacing presets (NM, for clear conditions); poor visibility or a rough sea halves them. */
export const SPACINGS = {
  piw: { label: "Person in the water", nm: 0.1 },
  small: { label: "Small craft or object (under 5 m)", nm: 0.5 },
  large: { label: "Larger craft (over 5 m)", nm: 1 },
  sonar: { label: "Sonar swath" },
  own: { label: "My own spacing" },
};

/** Track spacing (NM) from a preset: `poor` halves a sighting preset; the sonar one is the swath (m)
 *  less its overlap (%). */
export function spacingNm({ preset, own, poor, swathM, overlapPct }) {
  if (preset === "sonar") {
    const w = Math.max(Number(swathM) || 0, 1);
    const o = Math.min(Math.max(Number(overlapPct) || 0, 0), 90);
    return (w * (1 - o / 100)) / 1852;
  }
  const base = preset === "own" ? Math.max(Number(own) || 0, 0.005) : SPACINGS[preset]?.nm ?? 0.1;
  return preset === "own" ? base : base * (poor ? 0.5 : 1);
}

/** Set and drift from a marker dropped at `a` ({ pos, t }) and found at `b`: { set, kn } or null. */
export function markerDrift(a, b) {
  if (!a || !b || !(b.t > a.t + 30)) return null;
  const { brg, nm } = polar(between(a.pos, b.pos));
  return { set: Math.round(brg), kn: Math.round((nm / ((b.t - a.t) / 3600)) * 100) / 100 };
}

/** A default radius (NM) from the track spacing, at least ½ NM: three spacings for an expanding square (a
 *  person in the water: ½ NM, about 2 h at 5 kn), five for a sector (IAMSAR: usually 2 to 5 NM for a vessel). */
export const defaultRadius = (s, type = "SS") => Math.min(type === "VS" ? 5 : 10, Math.max(0.5, Math.round((type === "VS" ? 5 : 3) * s * 10) / 10));

/** The pattern over the ground as a dense path for the chart check (chart_look_ahead): points about
 *  `stepM` apart along each leg, [lon, lat, heading °T, half-width m], and each point's leg (1 = the
 *  first leg; 0 the CSP). At most `maxPts` points: a longer pattern is sampled more coarsely. */
export function pathAlong(ground, halfM = 0, stepM = 25, maxPts = 4000) {
  let total = 0;
  for (let i = 1; i < ground.length; i++) total += polar(between([ground[i - 1].lon, ground[i - 1].lat], [ground[i].lon, ground[i].lat])).nm * 1852;
  const step = Math.max(stepM, total / maxPts);
  const path = [], leg = [];
  for (let i = 1; i < ground.length; i++) {
    const a = [ground[i - 1].lon, ground[i - 1].lat], b = [ground[i].lon, ground[i].lat];
    const v = between(a, b);
    const { brg, nm } = polar(v);
    const n = Math.max(1, Math.ceil((nm * 1852) / step));
    for (let k = i === 1 ? 0 : 1; k <= n; k++) {
      path.push([...offset(a, [(v[0] * k) / n, (v[1] * k) / n]), brg, halfM]);
      leg.push(k === 0 ? 0 : i);
    }
  }
  return { path, leg };
}
