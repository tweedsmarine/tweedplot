// The man-overboard symbol: a person in the water, arms raised, the waves at the chest. One drawing
// for the MOB button (an inline SVG in the button's colour) and the MOB position on the chart
// (a picture: red on a yellow disc ringed in red, as the MOB alert colours).

// 24 × 24 units
const HEAD = { cx: 12, cy: 6.2, r: 2.6 };
const BODY = "M5 3.5 L8.6 10.6 L15.4 10.6 L19 3.5 M12 10.6 V14.2";
const WAVES = "M2 15.5 q2.5 -2.2 5 0 t5 0 t5 0 t5 0 M2 20 q2.5 -2.2 5 0 t5 0 t5 0 t5 0";

/** The symbol as SVG markup, stroked and filled in the current colour. */
export const MOB_SVG =
  `<svg class="mob-ic" viewBox="0 0 24 24" aria-hidden="true"><circle cx="${HEAD.cx}" cy="${HEAD.cy}" r="${HEAD.r}" fill="currentColor" stroke="none"/>` +
  `<path d="${BODY}" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>` +
  `<path d="${WAVES}" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>`;

/** The chart's MOB symbol as image data for map.addImage (pixelRatio 2): `px` CSS pixels across. */
export function mobChartImage(px = 30) {
  const s = px * 2;
  const c = document.createElement("canvas");
  c.width = c.height = s;
  const g = c.getContext("2d");
  const r = s / 2;
  g.beginPath();
  g.arc(r, r, r - 3, 0, 2 * Math.PI);
  g.fillStyle = "#ffcc00";
  g.fill();
  g.lineWidth = 5;
  g.strokeStyle = "#d00000";
  g.stroke();
  // the person, in the inner part of the disc
  const k = (s * 0.62) / 24;
  g.save();
  g.translate(r - 12 * k, r - 11.5 * k);
  g.scale(k, k);
  g.fillStyle = g.strokeStyle = "#b00000";
  g.beginPath();
  g.arc(HEAD.cx, HEAD.cy, HEAD.r, 0, 2 * Math.PI);
  g.fill();
  g.lineCap = "round";
  g.lineJoin = "round";
  g.lineWidth = 2.4;
  g.stroke(new Path2D(BODY));
  g.lineWidth = 2;
  g.stroke(new Path2D(WAVES));
  g.restore();
  return g.getImageData(0, 0, s, s);
}
