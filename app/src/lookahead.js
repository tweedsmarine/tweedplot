// The look-ahead zone (Alarms › Look-ahead; ECDIS: safety frame, anti-grounding cone): the water
// the boat will sweep over the next few minutes, on the predicted track (course over ground,
// curved by the rate of turn), as a cone that widens ahead or a frame of even width, widened by
// the position's uncertainty. Drawn on the chart, and checked against the charts in Rust
// (lookahead.rs) for the alarm. Its default size comes from the boat's length and its speed:
// longer boats look further ahead in time, and the distance is that time at the speed over ground.

const M_PER_DEG = 111_320;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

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
 * curves the track (under 1°/min counts as none; at most 180° in all); a cone widens by its
 * half-angle each side from halfWidthM at the boat (to at most 3 km), a frame keeps halfWidthM;
 * both are widened by posErrM.
 */
export function lookAheadPath(o) {
  const speed = Math.max(0, o.sogKn || 0) * 1852 / 60; // m/min
  const len = clamp(Math.max(o.minDistM || 0, speed * (o.minutes || 0)), 50, 20000);
  const n = clamp(Math.ceil(len / 25), 8, 80);
  const ds = len / n;
  const rot = Math.abs(o.rot || 0) >= 1 ? o.rot : 0;
  // degrees of turn per metre along the track, the total kept within 180°
  let perM = speed > 1 ? rot / speed : 0;
  if (Math.abs(perM * len) > 180) perM = Math.sign(perM) * 180 / len;
  const tan = Math.tan(((o.halfAngleDeg ?? 10) * Math.PI) / 180);
  const err = Math.max(0, o.posErrM || 0);
  const out = [];
  let [lon, lat] = o.pos;
  let hdg = o.cog;
  for (let i = 0; i <= n; i++) {
    const s = i * ds;
    const w = o.shape === "frame" ? o.halfWidthM : Math.min(3000, o.halfWidthM + s * tan);
    out.push([lon, lat, ((hdg % 360) + 360) % 360, w + err]);
    // a step along the arc: half the turn before, half after (keeps the curve true)
    const mid = ((hdg + (perM * ds) / 2) * Math.PI) / 180;
    const k = Math.max(0.01, Math.cos((lat * Math.PI) / 180));
    lon += (ds * Math.sin(mid)) / (M_PER_DEG * k);
    lat += (ds * Math.cos(mid)) / M_PER_DEG;
    hdg += perM * ds;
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
