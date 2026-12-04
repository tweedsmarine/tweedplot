// Sun and moon for a place and a day: rise and set, twilights, moon phase.
// Low-precision formulas (after Meeus, Astronomical Algorithms, and the main periodic terms of
// the moon's orbit). Times are good to a minute or two for the sun and a few minutes for the
// moon, which is all a tide card needs. No network, no dependency.
// Times are Unix seconds; angles in degrees unless named otherwise.

const RAD = Math.PI / 180;
const J2000 = 946728000; // 2000-01-01 12:00 UTC, Unix seconds
const sin = (d) => Math.sin(d * RAD), cos = (d) => Math.cos(d * RAD);
const norm = (a) => ((a % 360) + 360) % 360;
const days = (t) => (t - J2000) / 86400;

/** Ecliptic longitude of the sun (degrees) and its distance (km). */
function sunEcl(d) {
  const M = 357.5291 + 0.98560028 * d;
  const C = 1.9148 * sin(M) + 0.02 * sin(2 * M) + 0.0003 * sin(3 * M);
  // mean longitude referred to the equinox of date, as the moon's and the sidereal time are
  const lon = norm(280.46646 + 0.98564736 * d + C);
  const r = 149598000 * (1.00014 - 0.01671 * cos(M) - 0.00014 * cos(2 * M));
  return { lon, lat: 0, r };
}

/** Ecliptic longitude and latitude of the moon (degrees) and its distance (km). */
function moonEcl(d) {
  const L = 218.316 + 13.176396 * d; // mean longitude
  const M = 134.963 + 13.064993 * d; // mean anomaly
  const F = 93.272 + 13.22935 * d; // argument of latitude
  const D = 297.8502 + 12.19074912 * d; // mean elongation
  const Ms = 357.5291 + 0.98560028 * d; // the sun's mean anomaly
  const lon = norm(L + 6.289 * sin(M) + 1.274 * sin(2 * D - M) + 0.658 * sin(2 * D)
    + 0.214 * sin(2 * M) - 0.186 * sin(Ms) - 0.114 * sin(2 * F)
    + 0.059 * sin(2 * D - 2 * M) + 0.057 * sin(2 * D - Ms - M) + 0.053 * sin(2 * D + M)
    + 0.046 * sin(2 * D - Ms) - 0.041 * sin(Ms - M) - 0.035 * sin(D) - 0.030 * sin(Ms + M)
    + 0.015 * sin(2 * D - 2 * F) - 0.0125 * sin(M + 2 * F) + 0.011 * sin(M - 2 * F)
    + 0.0107 * sin(4 * D - M) + 0.010 * sin(3 * M) + 0.0085 * sin(4 * D - 2 * M));
  const lat = 5.128 * sin(F) + 0.281 * sin(M + F) + 0.278 * sin(M - F) + 0.173 * sin(2 * D - F);
  const r = 385001 - 20905 * cos(M) - 3699 * cos(2 * D - M) - 2956 * cos(2 * D);
  return { lon, lat, r };
}

/** Altitude above the horizon (degrees, geocentric) of a body at ecliptic `e`, seen from lat/lng at day `d`. */
function altitude(e, d, lat, lng) {
  const eps = 23.4397 - 0.0000004 * d; // obliquity
  const ra = Math.atan2(sin(e.lon) * cos(eps) - Math.tan(e.lat * RAD) * sin(eps), cos(e.lon)) / RAD;
  const dec = Math.asin(sin(e.lat) * cos(eps) + cos(e.lat) * sin(eps) * sin(e.lon)) / RAD;
  const lst = 280.46061837 + 360.98564736629 * d + lng; // local sidereal time
  const H = lst - ra;
  return Math.asin(sin(lat) * sin(dec) + cos(lat) * cos(dec) * cos(H)) / RAD;
}

export const sunAltitude = (t, lat, lng) => altitude(sunEcl(days(t)), days(t), lat, lng);
export function moonAltitude(t, lat, lng) {
  const d = days(t), m = moonEcl(d);
  return altitude(m, d, lat, lng);
}

/** The times in [t0, t1) where f(t) crosses `h`, rising or setting, in order. */
function crossings(f, h, t0, t1, step = 600) {
  const out = [];
  let ta = t0, fa = f(ta) - h;
  for (let tb = t0 + step; ta < t1; tb += step) {
    const fb = f(tb) - h;
    if (fa === 0 || fa * fb < 0) {
      let lo = ta, hi = tb, flo = fa;
      for (let i = 0; i < 20; i++) { // to well under a second
        const mid = (lo + hi) / 2, fm = f(mid) - h;
        if (flo * fm <= 0) hi = mid; else { lo = mid; flo = fm; }
      }
      const t = Math.round((lo + hi) / 2);
      if (t >= t0 && t < t1) out.push({ t, rise: fb > fa });
    }
    ta = tb; fa = fb;
  }
  return out;
}

/** The sun's standard altitudes: rise and set (centre 50′ below the horizon: refraction and the
 *  upper limb), and the civil, nautical and astronomical twilights. */
export const SUN_H = { rise: -0.833, civil: -6, nautical: -12, astro: -18 };

/** Sun for the local day [t0, t1) at lat/lng: rise, set, the twilights and day length.
 *  A missing time is null; `always` is "up" or "down" when the sun neither rises nor sets. */
export function sunDay(t0, t1, lat, lng) {
  const f = (t) => sunAltitude(t, lat, lng);
  const pair = (h) => {
    const c = crossings(f, h, t0, t1);
    return { rise: c.find((x) => x.rise)?.t ?? null, set: c.find((x) => !x.rise)?.t ?? null };
  };
  const r = pair(SUN_H.rise);
  let up = 0; // seconds of daylight, rise to set within the day
  for (let t = t0; t < t1; t += 300) if (f(t + 150) > SUN_H.rise) up += 300;
  const noon = f((t0 + t1) / 2);
  return {
    rise: r.rise, set: r.set,
    civil: pair(SUN_H.civil), nautical: pair(SUN_H.nautical),
    dayLength: Math.min(up, t1 - t0),
    always: r.rise == null && r.set == null ? (noon > SUN_H.rise ? "up" : "down") : null,
  };
}

/** Moon for the local day [t0, t1): rise and set times (either may be missing, or both,
 *  and the set can come before the rise). */
export function moonDay(t0, t1, lat, lng) {
  // the moon's centre at the horizon, allowing for refraction, semi-diameter and its large
  // parallax: h0 = 0.7275 π − 0°34′ (Meeus 15.1), π from the distance at midday
  const r = moonEcl(days((t0 + t1) / 2)).r;
  const h0 = 0.7275 * (Math.asin(6378.14 / r) / RAD) - 0.5667;
  const c = crossings((t) => moonAltitude(t, lat, lng), h0, t0, t1);
  return {
    rise: c.find((x) => x.rise)?.t ?? null,
    set: c.find((x) => !x.rise)?.t ?? null,
    always: c.length ? null : (moonAltitude((t0 + t1) / 2, lat, lng) > h0 ? "up" : "down"),
  };
}

/** Moon's elongation from the sun along the ecliptic: 0 new, 90 first quarter, 180 full, 270 last quarter. */
export function moonElongation(t) {
  const d = days(t);
  return norm(moonEcl(d).lon - sunEcl(d).lon);
}

/** Moon's phase at time t: the fraction lit (0–1), waxing or not, and the phase name. */
export function moonPhase(t) {
  const d = days(t), m = moonEcl(d), s = sunEcl(d);
  const e = norm(m.lon - s.lon);
  const psi = Math.acos(cos(m.lat) * cos(m.lon - s.lon)); // radians, true elongation
  const i = Math.atan2(s.r * Math.sin(psi), m.r - s.r * Math.cos(psi)); // phase angle
  const lit = (1 + Math.cos(i)) / 2;
  return { lit, waxing: e < 180, elongation: e, name: phaseName(e) };
}
function phaseName(e) {
  if (e < 6 || e >= 354) return "New moon";
  if (e < 84) return "Waxing crescent";
  if (e < 96) return "First quarter";
  if (e < 174) return "Waxing gibbous";
  if (e < 186) return "Full moon";
  if (e < 264) return "Waning gibbous";
  if (e < 276) return "Last quarter";
  return "Waning crescent";
}

export const PHASES = [
  { e: 0, name: "New moon" }, { e: 90, name: "First quarter" },
  { e: 180, name: "Full moon" }, { e: 270, name: "Last quarter" },
];

/** The principal phases (new, first quarter, full, last quarter) between t0 and t1, in order. */
export function principalPhases(t0, t1) {
  const out = [];
  for (const p of PHASES) {
    // elongation minus the phase's angle, wrapped to ±180: crosses 0 upward once a lunation
    const f = (t) => ((moonElongation(t) - p.e + 540) % 360) - 180;
    for (const c of crossings(f, 0, t0, t1, 6 * 3600)) {
      // skip the wrap from +180 to −180 (half a lunation away from the phase)
      if (c.rise && Math.abs(f(c.t)) < 1) out.push({ t: c.t, name: p.name, e: p.e });
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

/** Moon's age, days since the last new moon before t. */
export function moonAge(t) {
  const prev = principalPhases(t - 31 * 86400, t).filter((p) => p.e === 0).at(-1);
  return prev ? (t - prev.t) / 86400 : null;
}

/** A small moon disc as SVG markup, lit as seen from the given hemisphere: in the south the
 *  waxing moon is lit on the left. */
export function moonSvg(phase, south, size = 22) {
  const R = size / 2 - 1, c = size / 2;
  // the terminator is an ellipse with semi-axis |cos i|·R; build the lit area from the right-lit (north, waxing) case
  const k = phase.lit, x = R * Math.abs(1 - 2 * k);
  const litRight = phase.waxing !== south; // north waxing: right; south waxing: left
  const s = litRight ? 1 : 0; // sweep of the outer limb
  // outer limb half circle on the lit side, then back along the terminator
  const inner = k < 0.5 ? 1 - s : s;
  const d = `M${c},${c - R}A${R},${R} 0 0 ${s} ${c},${c + R}A${x.toFixed(2)},${R} 0 0 ${inner} ${c},${c - R}Z`;
  return `<svg class="moon-disc" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" role="img" aria-label="${phase.name}, ${Math.round(k * 100)}% lit">`
    + `<circle cx="${c}" cy="${c}" r="${R}" class="dark"/><path d="${d}" class="lit"/><circle cx="${c}" cy="${c}" r="${R}" class="rim"/></svg>`;
}
