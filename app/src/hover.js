// The pointer cursor over things that can be clicked on the chart. MapLibre's own per-layer
// mouseenter/mouseleave each ran a queryRenderedFeatures on every mouse move: with about fifty of
// them registered, moving the mouse over a busy chart did fifty searches. Here one search, at most
// once a frame, over every layer registered.

const regs = []; // { layers, cursor, when }
let installed = false, current = null, queued = false, lastPoint = null;

/**
 * Show `cursor` over the features of `layers` while `when()` holds (checked as the cursor goes onto
 * them, and again as it leaves, as the per-layer handlers did). The first registered wins where
 * several are under the cursor at once... in practice the one drawn on top.
 */
export function hoverCursor(map, layers, cursor = "pointer", when = () => true) {
  regs.push({ layers: new Set([].concat(layers)), cursor, when });
  if (installed) return;
  installed = true;
  const canvas = map.getCanvas();
  map.on("mousemove", (e) => {
    lastPoint = e.point;
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; check(map, canvas); });
  });
  canvas.addEventListener("mouseleave", () => { lastPoint = null; set(canvas, null); });
}

function check(map, canvas) {
  if (!lastPoint) return;
  const ids = [];
  for (const r of regs) for (const id of r.layers) if (map.getLayer(id)) ids.push(id);
  let hit = null;
  if (ids.length) {
    // features come top first: the registration of the topmost one
    for (const f of map.queryRenderedFeatures(lastPoint, { layers: ids })) {
      hit = regs.find((r) => r.layers.has(f.layer.id));
      if (hit) break;
    }
  }
  set(canvas, hit);
}

function set(canvas, hit) {
  if (hit === current) return;
  if (current && current.when()) canvas.style.cursor = "";
  if (hit && hit.when()) canvas.style.cursor = hit.cursor;
  current = hit;
}
