// The Instruments view in OpenBridge's dress: the compass is OpenBridge's own instrument
// (obc-compass: heading up, heading and COG markers, the true wind from where it blows, the bearing
// to the next mark as the setpoint marker when navigating); the other
// tiles keep TweedPlot's drawings in OpenBridge's colours and type (style.css). The tiles, their
// layout and what they show are TweedPlot's (insttiles.js, instruments.js).

import "@oicl/openbridge-webcomponents/dist/navigation-instruments/compass/compass.js";
import { ITEMS } from "./instruments.js";
import { makeTurnRate } from "./turnrate.js";

const twdOf = (c) => c.v.twd ?? ((c.v.heading ?? c.v.cog) != null && c.v.twa != null ? ((c.v.heading ?? c.v.cog) + c.v.twa + 360) % 360 : null);

// Rate of turn for the compass's ring of dots (they turn with the boat, faster the faster it turns):
// the sensor's, or worked out from the heading (turnrate.js), one estimator per compass.
const turnRates = new WeakMap(); // host -> estimator
function rateOfTurn(host, ctx) {
  let tr = turnRates.get(host);
  if (!tr) { tr = makeTurnRate(); turnRates.set(host, tr); }
  return tr(ctx?.v ?? {}, ctx?.now ?? Date.now()).rot;
}

export function setupOpenBridgeInstruments() {
  const compass = ITEMS.COMPASS;
  if (!compass) return;
  compass.render = (host, val, ctx) => {
    let el = host.querySelector(":scope > obc-compass");
    if (!el) {
      host.innerHTML = "";
      host._html = null;
      el = document.createElement("obc-compass");
      el.direction = "headingUp";
      el.showLabels = true;
      host.append(el);
    }
    const hdg = val?.hdg ?? val?.cog;
    el.state = hdg == null ? "off" : "active";
    if (hdg == null) return;
    el.heading = hdg;
    el.courseOverGround = val.cog ?? hdg;
    const twd = ctx ? twdOf(ctx) : null;
    el.windFromDirection = twd;
    el.currentWindSpeedKnots = ctx?.v?.tws ?? null;
    el.rateOfTurnDegreesPerMinute = rateOfTurn(host, ctx);
    // the bearing to the next mark of the navigated route, as the ring's setpoint marker (only when
    // navigating: a planned route isn't a course to steer)
    const btw = ctx?.navigating && Number.isFinite(ctx?.wp?.btw) ? ctx.wp.btw : null;
    el.headingSetpoint = btw;
    el.title = btw == null ? "" : `Marker on the ring: bearing to ${ctx.nav?.next?.name || "the next mark"} ${Math.round(btw)}°T`;
  };
}
