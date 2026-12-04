// The rudder instrument's ends and arcs from the boat's rudder (Settings › Vessel › Rudder).
//
// OpenBridge's rudder is symmetric (±maxAngle), so its ends are the larger hard stop. On each side
// the autopilot's soft limit to the hard stop is a caution arc; on a side whose stop is short of
// the scale's end, the part past the stop (where the rudder can't go) is a plain advice arc.
// OpenBridge draws an advice arc only when it spans more than about 5.5°, so a soft limit 5° inside
// its stop shows as the tick marks at the two angles; rudderZone then marks the figures under the
// instrument. Angles + to starboard, as the rudder angle itself.

/** { max, advices: [{ minAngle, maxAngle, type, hinted }] } for limits
 *  { stopPort, stopStbd, softPort, softStbd } (degrees each side, any may be null). */
export function rudderScale(lim = {}) {
  const ok = (v) => Number.isFinite(v) && v > 0;
  const stopP = ok(lim.stopPort) ? lim.stopPort : ok(lim.stopStbd) ? lim.stopStbd : null;
  const stopS = ok(lim.stopStbd) ? lim.stopStbd : stopP;
  if (stopP == null) return { max: 45, advices: [] }; // nothing set: ±45°, most rudders inside it
  const max = Math.max(stopP, stopS);
  const advices = [];
  const soft = (v, stop) => (ok(v) && v < stop ? v : null);
  const sp = soft(lim.softPort, stopP), ss = soft(lim.softStbd, stopS);
  if (sp != null) advices.push({ minAngle: -stopP, maxAngle: -sp, type: "caution", hinted: true });
  if (ss != null) advices.push({ minAngle: ss, maxAngle: stopS, type: "caution", hinted: true });
  if (stopP < max - 0.5) advices.push({ minAngle: -max, maxAngle: -stopP, type: "advice", hinted: false });
  if (stopS < max - 0.5) advices.push({ minAngle: stopS, maxAngle: max, type: "advice", hinted: false });
  return { max, advices };
}

/** Where angle `a` (+ starboard) stands against the limits: "stop" (at or past the hard stop on its
 *  side), "soft" (past the autopilot's soft limit) or "" (inside). */
export function rudderZone(a, lim = {}) {
  if (!Number.isFinite(a)) return "";
  const ok = (v) => Number.isFinite(v) && v > 0;
  const stopP = ok(lim.stopPort) ? lim.stopPort : ok(lim.stopStbd) ? lim.stopStbd : null;
  const stopS = ok(lim.stopStbd) ? lim.stopStbd : stopP;
  const stop = a < 0 ? stopP : stopS, soft = a < 0 ? lim.softPort : lim.softStbd;
  if (stop != null && Math.abs(a) >= stop - 0.5) return "stop";
  if (ok(soft) && Math.abs(a) > soft) return "soft";
  return "";
}
