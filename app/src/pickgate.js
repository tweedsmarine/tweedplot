// Chart picks with an info box open (light dismiss): a click on the chart's open water, an area or
// a line, while a box is open, only closes the box(es); it does not pick again (on a chart every
// spot has a depth area, so before, every click to close a box opened a new one). A click on
// something you pick on purpose (a light, a buoy or other chart symbol, a target, a mark, a tide
// or weather station, a tidal diamond, an event, a track, the anchor) closes the open box and
// opens that one's, as map apps and chart plotters do. Clicks that place something (a ruler, a
// route mark, a barrier…: modes.js) and drags are left alone.
import { placing } from "./modes.js";
import { anyBoxOpen, closeAllBoxes } from "./infobox.js";
import { pickDecision } from "./pickrule.js";

// the app's own pickable things, by layer id prefix, and the chart's point symbols
const OWN = /^(rt-|lib-|fl-|dl-|boat|tide-|ts-|stn-|ais-|dsc-|alarm-|bar-|trk-|evt-|ovl-|vd-|anc-|sr-)/;
const CHART_POINTS = ["f-points", "f-lights", "f-light-hit", "f-rot", "s52-info"];

/** Whether something picked on purpose is under a map point (`map` queried within a few pixels). */
export function isPickTarget(map, point, pad = 6) {
  const box = [[point.x - pad, point.y - pad], [point.x + pad, point.y + pad]];
  return map.queryRenderedFeatures(box).some((f) => OWN.test(f.layer.id) || CHART_POINTS.includes(f.layer.id));
}

export function setupPickGate(map) {
  const root = map.getContainer();
  let down = null;
  root.addEventListener("pointerdown", (e) => { down = { x: e.clientX, y: e.clientY }; }, true);
  // in the capture phase on the map's own element, before MapLibre (on the canvas container) sees it
  root.addEventListener("click", (e) => {
    if (e.button !== 0 || !e.target.closest?.(".maplibregl-canvas")) return;
    const moved = !!down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4;
    const r = map.getCanvas().getBoundingClientRect();
    const point = { x: e.clientX - r.left, y: e.clientY - r.top };
    const open = anyBoxOpen();
    const d = pickDecision({ open, moved, placing: placing(), onTarget: open && isPickTarget(map, point) });
    if (d === "pass") return;
    closeAllBoxes();
    if (d === "dismiss") { e.stopPropagation(); e.preventDefault(); }
  }, true);
}
