// Rate of turn, degrees a minute (+ to starboard): the boat's own rate-of-turn sensor when there is
// one (NMEA 0183 ROT, NMEA 2000, Signal K), otherwise worked out from the heading over the last
// 10 seconds (or from the course over ground when there is no heading and the boat is moving).
// Used by the compass's ring of dots (obinstruments.js) and the look-ahead zone (alarms.js).

const WINDOW_MS = 10_000;

/**
 * A rate-of-turn estimator. update(v, now) takes the live values ({ rot, heading, cog, sog }) and
 * returns { rot, derived }: rot in °/min (undefined when there is nothing to work from), derived
 * true when it was worked out here. A worked-out rate under 3°/min counts as none (heading noise).
 */
export function makeTurnRate({ windowMs = WINDOW_MS, deadband = 3 } = {}) {
  let pts = []; // [{ t, a (unwrapped °) }]
  let rot = 0;
  return function update(v = {}, now = Date.now()) {
    if (Number.isFinite(v.rot)) { pts = []; rot = 0; return { rot: v.rot, derived: false }; }
    const fromCog = v.heading == null;
    const a = fromCog ? ((v.sog ?? 0) > 2 ? v.cog : null) : v.heading;
    if (a == null || !Number.isFinite(a)) { pts = []; rot = 0; return { rot: undefined, derived: false }; }
    const prev = pts[pts.length - 1];
    if (prev && now - prev.t > 5000) { pts = []; rot = 0; } // a gap in the data: start again
    const last0 = pts[pts.length - 1];
    const unwrapped = last0 ? last0.a + ((((a - last0.a) % 360) + 540) % 360) - 180 : a;
    if (!last0 || now - last0.t >= 200) pts.push({ t: now, a: unwrapped });
    while (pts.length > 2 && now - pts[0].t > windowMs) pts.shift();
    const first = pts[0], last = pts[pts.length - 1];
    const span = (last.t - first.t) / 60_000;
    if (span > 2 / 60) {
      const raw = (last.a - first.a) / span; // ° per minute, + to starboard
      rot += (raw - rot) * 0.3;
    }
    return { rot: Math.abs(rot) < deadband ? 0 : rot, derived: true };
  };
}
