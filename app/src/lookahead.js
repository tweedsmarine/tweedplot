// The look-ahead zone (Alarms › Look-ahead; ECDIS: safety frame, anti-grounding cone): the water
// the boat will sweep over the next few minutes, on the predicted track (course over ground,
// curved by a damped rate of turn: makeTrackTurn), as a cone that widens ahead or a frame of even width, widened by
// the position's uncertainty. Drawn on the chart, and checked against the charts in Rust
// (lookahead.rs) for the alarm. Its default size comes from the boat's length and its speed:
// longer boats look further ahead in time, and the distance is that time at the speed over ground.

const M_PER_DEG = 111_320;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

/**
 * How the zone follows a turn. A cone that bends with every helm correction gives false alarms in a
 * narrow channel, and one that waits too long only bends once the turn is over, so:
 *  - it follows the turn of the course over ground (the track the zone predicts), not the heading,
 *    which carries every yaw and correction; the heading only when the boat is too slow for a
 *    steady COG; a rate-of-turn sensor's value is added up into a heading and treated the same way;
 *  - a turn counts when the course has really changed, not just when it is changing fast: over the
 *    last shortS seconds by minChangeShortDeg at onDegMin °/min or more (an alteration under way),
 *    or over the last longS seconds by minChangeLongDeg (a slow turn) while it is still turning
 *    now. A helm correction of a few degrees never gets there;
 *  - it stops counting when the course has steadied: under offDegMin °/min or offChangeDeg;
 *  - along the zone the turn fades with time constant fadeMin, and bends it maxBendDeg at most
 *    (lookAheadPath): the zone shows where the turn is taking the boat, not a whole circle.
 * Starting values, to be tuned on the water.
 */
export const TRACK_TURN = {
  shortS: 10, longS: 45, onDegMin: 5, offDegMin: 3,
  minChangeShortDeg: 6, minChangeLongDeg: 7, offChangeDeg: 3,
  fadeMin: 0.5, maxBendDeg: 45, cogMinKn: 1.5,
};

/** Least-squares slope of the (unwrapped) course against time, °/min. */
function slope(pts) {
  const n = pts.length;
  if (n < 3) return 0;
  const mt = pts.reduce((sum, p) => sum + p.t, 0) / n, ma = pts.reduce((sum, p) => sum + p.a, 0) / n;
  let sxy = 0, sxx = 0;
  for (const p of pts) { const dt = (p.t - mt) / 60_000; sxy += dt * (p.a - ma); sxx += dt * dt; }
  return sxx > 0 ? sxy / sxx : 0;
}

/** How far the course has moved over the last `secs`: the mean of its last 2 s less the mean of
 *  its first 2 s (means, so one noisy sample doesn't count as a change). */
function change(pts, now, secs) {
  const from = now - secs * 1000;
  const a = pts.filter((p) => p.t >= from && p.t <= from + 2000), b = pts.filter((p) => p.t >= now - 2000);
  if (!a.length || !b.length) return 0;
  return b.reduce((sum, p) => sum + p.a, 0) / b.length - a.reduce((sum, p) => sum + p.a, 0) / a.length;
}

/**
 * The rate of turn for the look-ahead zone. update(v, now ms) takes the live values
 * ({ rot, cog, sog, heading }) and returns °/min (+ to starboard; 0 when going straight).
 */
export function makeTrackTurn(o = TRACK_TURN) {
  let pts = []; // [{ t ms, a unwrapped angle °, r a sensor's rate }]
  let src = null; // "rot" | "cog" | "heading"
  let state = null; // null | "short" | "long"
  const reset = () => { pts = []; state = null; };
  return function update(v = {}, now = Date.now()) {
    const s = Number.isFinite(v.rot) ? "rot"
      : (v.sog ?? 0) >= o.cogMinKn && Number.isFinite(v.cog) ? "cog"
      : Number.isFinite(v.heading) ? "heading" : null;
    if (!s) { reset(); src = null; return 0; }
    if (s !== src) { reset(); src = s; }
    const raw = s === "rot" ? v.rot : s === "cog" ? v.cog : v.heading;
    const last = pts[pts.length - 1];
    if (last && now - last.t > 5000) reset(); // a gap in the data: start again
    const prev = pts[pts.length - 1];
    if (!prev || now - prev.t >= 200) {
      // a sensor's rate is added up (trapezium rule) into a heading; a course is unwrapped
      const a = !prev ? (s === "rot" ? 0 : raw)
        : s === "rot" ? prev.a + ((raw + prev.r) / 2) * ((now - prev.t) / 60_000)
        : prev.a + ((((raw - prev.a) % 360) + 540) % 360) - 180;
      pts.push({ t: now, a, r: raw });
    }
    while (pts.length > 2 && now - pts[0].t > o.longS * 1000) pts.shift();
    const recent = pts.filter((p) => now - p.t <= o.shortS * 1000);
    if (recent.length < 4) return 0;
    const rs = slope(recent), cs = change(pts, now, o.shortS);
    const longReady = now - pts[0].t >= o.longS * 900;
    const rl = longReady ? slope(pts) : 0, cl = longReady ? change(pts, now, o.longS) : 0;
    const turning = (r, c, rate, deg) => Math.abs(r) >= rate && Math.sign(r) === Math.sign(c) && Math.abs(c) >= deg;
    // a slow turn still going: the last few seconds turning the same way at half its rate or more to
    // start, a third to carry on (not just the tail of a fast turn that has finished)
    const stillNow = (r, k) => Math.sign(rs) === Math.sign(r) && Math.abs(rs) >= Math.max(o.offDegMin, Math.abs(r) * k);
    if (state === "short" && !turning(rs, cs, o.offDegMin, o.offChangeDeg)) state = null;
    if (state === "long" && !(turning(rl, cl, o.offDegMin, o.offChangeDeg) && stillNow(rl, 1 / 3))) state = null;
    if (!state && turning(rs, cs, o.onDegMin, o.minChangeShortDeg)) state = "short";
    if (!state && turning(rl, cl, o.onDegMin, o.minChangeLongDeg) && stillNow(rl, 1 / 2)) state = "long";
    return state === "short" ? rs : state === "long" ? rl : 0;
  };
}

/**
 * The default size for a boat `length` m long and `beam` m wide (0: not set, taken as a 12 m boat):
 * minutes ahead (3 + a minute per 10 m of length, 3–15), the least distance ahead (five lengths,
 * 100–1000 m), the half-width at the boat (a length, at least the beam and 20 m) and the cone's
 * half-angle (10°).
 */
export function lookAheadDefaults(length = 0, beam = 0) {
  const L = length > 0 ? length : 12;
  return {
    minutes: clamp(Math.round(3 + L / 10), 3, 15),
    minDistM: clamp(Math.round(5 * L / 10) * 10, 100, 1000),
    halfWidthM: Math.round(Math.max(L, beam || 0, 20)),
    halfAngleDeg: 10,
  };
}

/** The position's uncertainty, metres: the receiver's estimate (GST), else HDOP × 5 m, else 10 m. */
export function positionErrorM(v = {}) {
  if (v.pos_error != null && Number.isFinite(v.pos_error)) return clamp(v.pos_error, 0, 500);
  if (v.hdop != null && Number.isFinite(v.hdop)) return clamp(v.hdop * 5, 0, 500);
  return 10;
}

/**
 * The zone's centre line from the boat outwards: [[lon, lat, heading °T, half-width m]…].
 * o: { pos [lon, lat], cog °T, sogKn, rot °/min (+ to starboard), shape "cone" | "frame",
 *      minutes, minDistM, halfWidthM, halfAngleDeg, posErrM }.
 * Length: the minutes at the speed over ground, at least minDistM (at most 20 km). The rate of turn
 * curves the track, fading away with time constant fadeMin (default TRACK_TURN.fadeMin; 0: held
 * for the whole zone): a turn of rot °/min bends the track by at most rot × fadeMin degrees, and
 * by maxBendDeg at most (default TRACK_TURN.maxBendDeg, never over 180°). Under 1°/min counts as
 * none. A cone widens by its half-angle each side from halfWidthM at the boat (to at most 3 km), a
 * frame keeps halfWidthM; both are widened by posErrM.
 */
export function lookAheadPath(o) {
  const speed = Math.max(0, o.sogKn || 0) * 1852 / 60; // m/min
  const len = clamp(Math.max(o.minDistM || 0, speed * (o.minutes || 0)), 50, 20000);
  const n = clamp(Math.ceil(len / 25), 8, 80);
  const ds = len / n;
  const rot = Math.abs(o.rot || 0) >= 1 ? o.rot : 0;
  const fade = o.fadeMin ?? TRACK_TURN.fadeMin; // minutes; 0: the turn held all the way
  // heading change (°) from the boat to time t (min) along the track
  const turnTo = (t) => (fade > 0 ? rot * fade * (1 - Math.exp(-t / fade)) : rot * t);
  const tEnd = speed > 1 ? len / speed : 0;
  // the total kept within the largest bend
  const maxBend = Math.min(180, o.maxBendDeg ?? TRACK_TURN.maxBendDeg);
  const kMax = Math.abs(turnTo(tEnd)) > maxBend ? maxBend / Math.abs(turnTo(tEnd)) : 1;
  const turnAt = (sM) => (speed > 1 ? kMax * turnTo(sM / speed) : 0);
  const tan = Math.tan(((o.halfAngleDeg ?? 10) * Math.PI) / 180);
  const err = Math.max(0, o.posErrM || 0);
  const out = [];
  let [lon, lat] = o.pos;
  for (let i = 0; i <= n; i++) {
    const s = i * ds;
    const hdg = o.cog + turnAt(s);
    const w = o.shape === "frame" ? o.halfWidthM : Math.min(3000, o.halfWidthM + s * tan);
    out.push([lon, lat, ((hdg % 360) + 360) % 360, w + err]);
    // a step along the arc on the heading halfway through it (keeps the curve true)
    const mid = ((o.cog + turnAt(s + ds / 2)) * Math.PI) / 180;
    const k = Math.max(0.01, Math.cos((lat * Math.PI) / 180));
    lon += (ds * Math.sin(mid)) / (M_PER_DEG * k);
    lat += (ds * Math.cos(mid)) / M_PER_DEG;
  }
  return out;
}

/** The point `off` metres to starboard (negative: port) of path point `p`. */
function beside(p, off) {
  const k = Math.max(0.01, Math.cos((p[1] * Math.PI) / 180));
  const a = ((p[2] + 90) * Math.PI) / 180;
  return [p[0] + (off * Math.sin(a)) / (M_PER_DEG * k), p[1] + (off * Math.cos(a)) / M_PER_DEG];
}

/** The zone's outline: a closed ring [lon, lat]… (port edge out, starboard edge back). */
export function lookAheadRing(path) {
  if (!path?.length) return [];
  const port = path.map((p) => beside(p, -p[3]));
  const stbd = path.map((p) => beside(p, p[3])).reverse();
  return [...port, ...stbd, port[0]];
}

/** Along-track distance (m) to the end of the path. */
export function pathLengthM(path) {
  let d = 0;
  for (let i = 1; i < path.length; i++) {
    const k = Math.cos((path[i][1] * Math.PI) / 180);
    d += Math.hypot((path[i][0] - path[i - 1][0]) * M_PER_DEG * k, (path[i][1] - path[i - 1][1]) * M_PER_DEG);
  }
  return d;
}
