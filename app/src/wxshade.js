// Weather and ocean shading as one picture: each grid value coloured into a pixel, the rows laid
// out in Mercator so each cell sits where it belongs at any zoom, shown with one image source.
// Before this every cell was a GeoJSON polygon (up to 20 000 of them), cut into vector tiles again
// on every draw. The colours, the fade outside a filter band and the band's hidden ends are the same
// MapLibre expressions the polygons used (weather.js builds them), worked out here per value.
//
// "Blend between grid points" (off by default): values interpolated between rows here and the
// picture drawn with linear resampling, so the shading runs smoothly instead of in cells.

const MAX_LAT = 85.0511;

/** True colour: each channel of a packed value (see grib_cmd.rs `true_colour`) is 255·√(π·Rrs / 0.15).
 *  The display colour from it: π·Rrs over a white point set by `bright` (0–1): white at 17 % of daylight
 *  (dark, for a bright bloom or silt) down to 2.75 % (light, for faint plumes and clear water), 6.8 % in
 *  the middle (what the first real scenes, Tasman Bay in December 2026, read best at); lifted by power 0.6
 *  so dark open ocean still shows its blue. The same on all three channels, so the hue is the water's.
 *  A table from the packed channel (0–255) to the display one. */
export function trueColourLut(bright = 0.5) {
  const b = Number.isFinite(Number(bright)) ? Math.max(0, Math.min(1, Number(bright))) : 0.5;
  const white = trueColourWhite(b);
  const lut = new Uint8ClampedArray(256);
  for (let c = 0; c < 256; c++) lut[c] = Math.round(255 * Math.min(1, (((c / 255) ** 2 * 0.15) / white) ** 0.6));
  return lut;
}
/** The white point (π·Rrs shown as full brightness) for a brightness 0–1. */
export const trueColourWhite = (b) => 0.167 * 0.165 ** b;
/** A reflectance (Rrs, sr-1) as a packed channel, as grib_cmd.rs packs it. */
export const encodeRrs = (x) => Math.round(Math.sqrt(Math.max(0, Math.min(1, (Math.PI * x) / 0.15))) * 255);

/** "#rgb", "#rrggbb", "#rrggbbaa", "rgb(…)", "rgba(…)" → [r, g, b, a 0–255]. */
export function parseColour(c) {
  if (Array.isArray(c)) return c;
  const s = String(c).trim();
  if (s[0] === "#") {
    const h = s.length === 4 ? [...s.slice(1)].map((x) => x + x).join("") : s.slice(1);
    const n = (i) => parseInt(h.slice(i, i + 2), 16);
    return [n(0), n(2), n(4), h.length >= 8 ? n(6) : 255];
  }
  const m = /^rgba?\(([^)]+)\)$/i.exec(s);
  if (m) {
    const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
    return [p[0], p[1], p[2], p.length > 3 ? Math.round((p[3] <= 1 ? p[3] : p[3] / 255) * 255) : 255];
  }
  return [0, 0, 0, 0];
}

const isGetV = (e) => Array.isArray(e) && e[0] === "get" && e[1] === "v";

/** A fill-color expression of the value ("step" or "interpolate" linear on ["get", "v"], or a
 *  plain colour) as a function of the value: [r, g, b, a]. */
export function compileColour(expr) {
  if (!Array.isArray(expr)) { const c = parseColour(expr); return () => c; }
  if (expr[0] === "step" && isGetV(expr[1])) {
    const first = parseColour(expr[2]);
    const at = [], cols = [];
    for (let i = 3; i + 1 < expr.length; i += 2) { at.push(Number(expr[i])); cols.push(parseColour(expr[i + 1])); }
    return (v) => {
      let c = first;
      for (let i = 0; i < at.length && v >= at[i]; i++) c = cols[i];
      return c;
    };
  }
  if (expr[0] === "interpolate" && isGetV(expr[2])) {
    const at = [], cols = [];
    for (let i = 3; i + 1 < expr.length; i += 2) { at.push(Number(expr[i])); cols.push(parseColour(expr[i + 1])); }
    return (v) => {
      if (v <= at[0]) return cols[0];
      for (let i = 1; i < at.length; i++) {
        if (v <= at[i]) {
          const f = (v - at[i - 1]) / (at[i] - at[i - 1] || 1), a = cols[i - 1], b = cols[i];
          return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f, a[3] + (b[3] - a[3]) * f];
        }
      }
      return cols.at(-1);
    };
  }
  return () => [0, 0, 0, 0];
}

/** A fill-opacity: a number, or weather.js's band fade
 *  ["case", ["all", [">=", v, lo], ["<=", v, hi]], inside, outside]. */
export function compileOpacity(expr) {
  if (typeof expr === "number") return () => expr;
  if (Array.isArray(expr) && expr[0] === "case" && Array.isArray(expr[1]) && expr[1][0] === "all") {
    const tests = expr[1].slice(1).map(([op, , x]) => [op, Number(x)]);
    const inside = Number(expr[2]), outside = Number(expr[3]);
    return (v) => (tests.every(([op, x]) => (op === ">=" ? v >= x : op === "<=" ? v <= x : op === ">" ? v > x : v < x)) ? inside : outside);
  }
  return () => 1;
}

const mercY = (lat) => Math.log(Math.tan(Math.PI / 4 + (Math.max(-MAX_LAT, Math.min(MAX_LAT, lat)) * Math.PI) / 360));
const latOfY = (y) => (Math.atan(Math.exp(y)) * 360) / Math.PI - 90;

/** The parts of [west, east] (degrees, any frame) inside -180…180, each with the turn (a multiple of
 *  360) that brought it there: an image source can't cross 180° (MapLibre refuses its corners). */
export function dateLineParts(west, east) {
  const out = [];
  for (const turn of [-720, -360, 0, 360, 720]) {
    const a = Math.max(-180, west + turn), b = Math.min(180, east + turn);
    if (b - a > 1e-9) out.push({ west: a, east: b, turn });
  }
  return out;
}

/**
 * Relief shading of a grid as if its values were ground, lit from the north-west: a factor per grid
 * point (1 = unchanged, below 1 darker on slopes facing away from the light, above 1 lighter on those
 * facing it), NaN where the value isn't shown. Slopes are taken per km and scaled by a typical slope
 * in the grid (the 85th percentile), so the effect is the same for a calm sea and a sharp front;
 * `strength` 0–1. Null when there is nothing to light.
 */
export function reliefOf(grid, shown, strength) {
  const { lat0, dlon, dlat, ni, nj, values } = grid;
  if (!(strength > 0) || ni < 3 || nj < 3) return null;
  const v = (i, j) => { const x = values[j * ni + i]; return shown(x) ? x : NaN; };
  const dot = new Float32Array(ni * nj).fill(NaN);
  const ns = Math.sign(dlat) || 1, kmy = 111.32 * Math.abs(dlat) * 2;
  const mags = [];
  for (let j = 0; j < nj; j++) {
    const kmx = 111.32 * Math.max(0.05, Math.cos(((lat0 + j * dlat) * Math.PI) / 180)) * Math.abs(dlon) * 2;
    for (let i = 0; i < ni; i++) {
      const c = v(i, j);
      if (c !== c) continue;
      // one-sided at the edges and beside missing points
      let e = i + 1 < ni ? v(i + 1, j) : NaN, w = i > 0 ? v(i - 1, j) : NaN;
      let n = j + ns >= 0 && j + ns < nj ? v(i, j + ns) : NaN, sth = j - ns >= 0 && j - ns < nj ? v(i, j - ns) : NaN;
      const gx = (e === e ? e : c) - (w === w ? w : c), gy = (n === n ? n : c) - (sth === sth ? sth : c);
      const fx = (e === e) + (w === w) || 1, fy = (n === n) + (sth === sth) || 1;
      // light from the NW: brighter where the value rises to the east or falls to the north
      const d = ((gx / ((kmx * fx) / 2)) - (gy / ((kmy * fy) / 2))) / Math.SQRT2;
      dot[j * ni + i] = d;
      mags.push(Math.abs(d));
    }
  }
  if (!mags.length) return null;
  mags.sort((a, b) => a - b);
  const scale = mags[Math.floor(mags.length * 0.85)];
  if (!(scale > 0)) return null;
  for (let k = 0; k < dot.length; k++) {
    const d = dot[k];
    if (d !== d) continue;
    const s = Math.max(-2, Math.min(2, d / scale)) / 2; // -1…1
    dot[k] = 1 + strength * (s < 0 ? 0.32 : 0.22) * s;
  }
  return dot;
}

/**
 * The pictures of a grid ({ lon0, lat0, dlon, dlat, ni, nj, values }, values row by row from lat0;
 * dlat either sign): one, or two where it crosses 180°. `style`: { colour(v), opacity(v), lo, hi
 * (values outside hidden, either may be null), min (below it hidden), relief (0–1, see reliefOf), rgb (each value is a colour,
 * red·65536 + green·256 + blue: blended channel by channel) }; `smooth`: interpolate between
 * rows; `rows`: the pictures' height (see shadeImage). Each: { width, height, data: Uint8ClampedArray RGBA, coordinates: [[w, n], [e, n], [e, s], [w, s]] }.
 */
export function shadeImages(grid, style, smooth = false, rows = 0, cols = 0) {
  const { lon0, dlon, ni } = grid ?? {};
  if (!(ni > 0) || !dlon) return [];
  const west = lon0 - dlon / 2, east = lon0 + (ni - 0.5) * dlon;
  const span = Math.abs(east - west);
  return dateLineParts(Math.min(west, east), Math.max(west, east))
    .map((p) => shadeImage(grid, style, smooth, p, rows, (cols * (p.east - p.west)) / span))
    .filter(Boolean);
}

/** One picture of a grid (see shadeImages), of the part `part` ({ west, east, turn }: the
 *  longitudes drawn, in -180…180, and the turn from the grid's frame) or the whole grid. `rows`:
 *  its height, at least two per grid row; about its height on the screen in pixels keeps the cell
 *  edges where they belong to a pixel (the rows are even in the picture, the grid's in latitude).
 *  `cols`: its width when blending (about half its width on the screen): blended across as well. */
export function shadeImage(grid, style, smooth = false, part = null, rows = 0, cols = 0) {
  const { lon0, lat0, dlon, dlat, ni, nj, values } = grid ?? {};
  if (!(ni > 0 && nj > 0) || !values?.length || !dlon || !dlat) return null;
  const gw = lon0 - dlon / 2, ge = lon0 + (ni - 0.5) * dlon;
  const west = part ? part.west : Math.min(gw, ge), east = part ? part.east : Math.max(gw, ge), turn = part?.turn ?? 0;
  const latA = lat0 - dlat / 2, latB = lat0 + (nj - 0.5) * dlat;
  const north = Math.min(MAX_LAT, Math.max(latA, latB)), south = Math.max(-MAX_LAT, Math.min(latA, latB));
  if (!(north > south) || !(east > west)) return null;
  const cells = (east - west) / Math.abs(dlon); // grid columns in this part
  // Columns: in cells, one per grid column for the whole grid, two for a part cut at 180° (the cut
  // cell edges then land within a quarter of a cell); blended, as many as asked (two per grid column
  // at least). Rows: as asked, at least two per grid row (the Mercator spacing comes out right).
  const whole = !part || (Math.abs(west - (Math.min(gw, ge) + turn)) < 1e-9 && Math.abs(east - (Math.max(gw, ge) + turn)) < 1e-9);
  const width = Math.max(1, Math.min(4096, Math.round(smooth ? Math.max(cols || 0, cells * 2) : whole ? ni : cells * 2)));
  const height = Math.max(2, Math.min(4096, Math.round(Math.max(rows || 0, nj * 2))));
  // the fractional grid column of each picture column (column centres at whole numbers)
  const xf = new Float64Array(width);
  for (let x = 0; x < width; x++) xf[x] = (west + ((x + 0.5) * (east - west)) / width - turn - lon0) / dlon;
  const data = new Uint8ClampedArray(width * height * 4);
  const px = new Uint32Array(data.buffer); // a pixel as one number (RGBA in memory order)
  const yN = mercY(north), yS = mercY(south);
  const { colour, opacity, lo = null, hi = null, min = -Infinity, relief = 0 } = style;
  const shown = (v) => v != null && Number.isFinite(v) && v >= min && (lo == null || v >= lo) && (hi == null || v <= hi);
  const lit = relief > 0 ? reliefOf(grid, shown, relief) : null;
  const pack = (v, f = 1) => {
    const c = colour(v), a = Math.round(opacity(v) * c[3]);
    data[0] = c[0] * f; data[1] = c[1] * f; data[2] = c[2] * f; data[3] = a; // packed through the first pixel (set last)
    return px[0];
  };
  const clampI = (i) => Math.max(0, Math.min(ni - 1, i));
  const rowOf = (r) => (latOfY(yN - ((r + 0.5) * (yN - yS)) / height) - lat0) / dlat; // fractional grid row
  if (!smooth) {
    // each cell's colour once, then copied to its pixels
    const cell = new Uint32Array(ni * nj);
    for (let k = 0; k < cell.length; k++) cell[k] = shown(values[k]) ? pack(values[k], lit && lit[k] === lit[k] ? lit[k] : 1) : 0;
    const col = new Int32Array(width);
    for (let x = 0; x < width; x++) col[x] = clampI(Math.round(xf[x]));
    for (let r = 0; r < height; r++) {
      const j = Math.round(rowOf(r)), o = r * width;
      if (j < 0 || j >= nj) { px.fill(0, o, o + width); continue; }
      for (let x = 0; x < width; x++) px[o + x] = cell[j * ni + col[x]];
    }
    return { width, height, data, coordinates: [[west, north], [east, north], [east, south], [west, south]] };
  }
  if (style.rgb) return blendRgb(grid, style, shown, width, height, xf, rowOf, clampI, [[west, north], [east, north], [east, south], [west, south]]);
  // blended: every pixel its own value, coloured from a table across the values shown (4096 steps:
  // a band edge lands within 1/4096 of the range of where the expression puts it)
  let vMin = Infinity, vMax = -Infinity;
  const vals = new Float32Array(values.length); // NaN where nothing is shown
  for (let k = 0; k < values.length; k++) {
    const v = values[k];
    if (shown(v)) { vals[k] = v; if (v < vMin) vMin = v; if (v > vMax) vMax = v; } else vals[k] = NaN;
  }
  if (!(vMax >= vMin)) return null;
  const N = 4096, span = vMax - vMin || 1, lut = new Uint32Array(N + 1);
  for (let k = 0; k <= N; k++) lut[k] = pack(vMin + (k / N) * span);
  px[0] = 0;
  // with relief: the table's colours one channel at a time, to be lit pixel by pixel
  const lutC = lit ? new Uint8ClampedArray(lut.buffer.slice(0)) : null;
  // between two values f of the way: both there, the blend; by a gap (land, an edge, a hidden value)
  // the nearer one that is there
  const mix = (a, b, f) => {
    const okA = a === a, okB = b === b; // not NaN
    return okA && okB ? a + (b - a) * f : okA && (f < 0.5 || !okB) ? a : b;
  };
  for (let r = 0; r < height; r++) {
    const jf = rowOf(r), o = r * width;
    const j0 = Math.max(0, Math.min(nj - 1, Math.floor(jf))), j1 = Math.min(nj - 1, j0 + 1);
    const fy = Math.max(0, Math.min(1, jf - j0));
    for (let x = 0; x < width; x++) {
      const i0 = clampI(Math.floor(xf[x])), i1 = clampI(i0 + 1), fx = Math.max(0, Math.min(1, xf[x] - i0));
      const top = mix(vals[j0 * ni + i0], vals[j0 * ni + i1], fx);
      const bot = mix(vals[j1 * ni + i0], vals[j1 * ni + i1], fx);
      const v = mix(top, bot, fy);
      if (v !== v) { px[o + x] = 0; continue; }
      const k = Math.round(((v - vMin) / span) * N);
      if (!lit) { px[o + x] = lut[k]; continue; }
      const l = (a, b, f) => (a === a ? (b === b ? a + (b - a) * f : a) : b === b ? b : 1);
      const f = l(l(lit[j0 * ni + i0], lit[j0 * ni + i1], fx), l(lit[j1 * ni + i0], lit[j1 * ni + i1], fx), fy);
      const q = (o + x) * 4, c = k * 4;
      data[q] = lutC[c] * f; data[q + 1] = lutC[c + 1] * f; data[q + 2] = lutC[c + 2] * f; data[q + 3] = lutC[c + 3];
    }
  }
  return { width, height, data, coordinates: [[west, north], [east, north], [east, south], [west, south]] };
}

/** A true colour grid blended: each colour channel interpolated on its own between grid points (the
 *  values are packed colours, which can't be interpolated as numbers); by a gap, the nearer cell. */
function blendRgb(grid, style, shown, width, height, xf, rowOf, clampI, coordinates) {
  const { ni, nj, values } = grid;
  const ch = [0, 1, 2].map(() => new Float32Array(values.length).fill(NaN));
  for (let k = 0; k < values.length; k++) {
    const v = values[k];
    if (!shown(v)) continue;
    const n = Math.round(v);
    ch[0][k] = Math.floor(n / 65536) % 256; ch[1][k] = Math.floor(n / 256) % 256; ch[2][k] = n % 256;
  }
  const alpha = Math.round(Math.max(0, Math.min(1, style.opacity(0))) * 255);
  const lut = style.rgbLut ?? null; // packed channel → display
  const data = new Uint8ClampedArray(width * height * 4);
  const mix = (a, b, f) => {
    const okA = a === a, okB = b === b;
    return okA && okB ? a + (b - a) * f : okA && (f < 0.5 || !okB) ? a : b;
  };
  for (let r = 0; r < height; r++) {
    const jf = rowOf(r);
    const j0 = Math.max(0, Math.min(nj - 1, Math.floor(jf))), j1 = Math.min(nj - 1, j0 + 1);
    const fy = Math.max(0, Math.min(1, jf - j0));
    if (jf < -0.5 || jf > nj - 0.5) continue;
    for (let x = 0; x < width; x++) {
      const i0 = clampI(Math.floor(xf[x])), i1 = clampI(i0 + 1), fx = Math.max(0, Math.min(1, xf[x] - i0));
      const q = (r * width + x) * 4;
      for (let c = 0; c < 3; c++) {
        const a = ch[c];
        const v = mix(mix(a[j0 * ni + i0], a[j0 * ni + i1], fx), mix(a[j1 * ni + i0], a[j1 * ni + i1], fx), fy);
        if (v !== v) { data[q + 3] = 0; break; }
        data[q + c] = lut ? lut[Math.round(v)] : v;
        if (c === 2) data[q + 3] = alpha;
      }
    }
  }
  return { width, height, data, coordinates };
}

const CLEAR = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const CLEAR_AT = [[0, 1], [1, 1], [1, 0], [0, 0]];

/**
 * The shading layer: two image sources and raster layers (`id`, and `id`-2 for the part beyond 180°),
 * added before `before`. show(grid | null) draws a grid with the style set by
 * setStyle({ colour, opacity, lo, hi, min, relief }) (expressions as for a fill layer); setSmooth(on) blends
 * between grid points; ids() the layers, for moving them.
 */
export function createShadeLayer(map, id, before, { smooth = false, visible = true } = {}) {
  const ids = [id, `${id}-2`];
  const parts = ids.map((pid) => {
    map.addSource(pid, { type: "image", url: CLEAR, coordinates: CLEAR_AT });
    map.addLayer({ id: pid, type: "raster", source: pid,
      paint: { "raster-fade-duration": 0, "raster-resampling": smooth ? "linear" : "nearest" },
      layout: { visibility: visible ? "visible" : "none" } }, before);
    const canvas = document.createElement("canvas");
    return { id: pid, canvas, g: canvas.getContext("2d"), url: null, empty: true };
  });
  let grid = null, style = { colour: () => [0, 0, 0, 0], opacity: () => 1 }, blend = smooth, version = 0;

  function put(part, img, v) {
    const src = map.getSource(part.id);
    if (!src) return;
    if (!img) {
      if (!part.empty) { part.empty = true; src.updateImage({ url: CLEAR, coordinates: CLEAR_AT }); }
      return;
    }
    const { canvas, g } = part;
    if (canvas.width !== img.width || canvas.height !== img.height) { canvas.width = img.width; canvas.height = img.height; }
    g.putImageData(new ImageData(img.data, img.width, img.height), 0, 0);
    canvas.toBlob((blob) => {
      if (!blob || v !== version) return; // a newer picture is on its way
      const old = part.url;
      part.url = URL.createObjectURL(blob);
      part.empty = false;
      map.getSource(part.id)?.updateImage({ url: part.url, coordinates: img.coordinates });
      // the source has read the old one once it has loaded the new one
      if (old) setTimeout(() => URL.revokeObjectURL(old), 2000);
    }, "image/png");
  }
  /** The grid's height on the screen (CSS pixels), for the pictures' rows. */
  /** The grid's size on the screen (CSS pixels): [width, height]. */
  function screenSize() {
    const { lat0, dlat, nj, lon0, dlon, ni } = grid;
    const lat = (l) => Math.max(-MAX_LAT, Math.min(MAX_LAT, l));
    const mid = lat(lat0 + ((nj - 1) * dlat) / 2);
    const n = map.project([0, lat(lat0 - dlat / 2)]), s2 = map.project([0, lat(lat0 + (nj - 0.5) * dlat)]);
    const w = Math.abs(map.project([0, mid]).x - map.project([Math.min(360, Math.abs(ni * dlon)), mid]).x);
    const h = Math.abs(n.y - s2.y);
    return [Number.isFinite(w) ? w : 0, Number.isFinite(h) ? h : 0];
  }
  function render() {
    const v = ++version;
    // rows a pixel high (the cell edges right to a pixel); blended, about two pixels each way
    // (the picture is drawn with linear resampling, which smooths the rest)
    const [w, h] = grid ? screenSize() : [0, 0];
    const imgs = grid ? shadeImages(grid, style, blend, blend ? h / 2 : h, blend ? w / 2 : 0) : [];
    parts.forEach((p, i) => put(p, imgs[i] ?? null, v));
  }
  return {
    show(g2) { grid = g2; render(); },
    setStyle(st) {
      // true colour: the value is the colour, through the brightness table (see trueColourLut)
      const lut = st.rgb ? trueColourLut(st.bright) : null;
      const colour = st.rgb ? (v) => { const n = Math.round(v); return [lut[Math.floor(n / 65536) % 256], lut[Math.floor(n / 256) % 256], lut[n % 256], 255]; } : compileColour(st.colour);
      style = { colour, opacity: compileOpacity(st.opacity), lo: st.lo ?? null, hi: st.hi ?? null, min: st.min ?? -Infinity, relief: st.relief ?? 0, rgb: !!st.rgb, rgbLut: lut };
      if (grid) render();
    },
    setSmooth(on) {
      blend = !!on;
      for (const pid of ids) map.setPaintProperty(pid, "raster-resampling", blend ? "linear" : "nearest");
      if (grid) render();
    },
    setVisible(on) { for (const pid of ids) map.setLayoutProperty(pid, "visibility", on ? "visible" : "none"); },
    ids: () => ids,
  };
}
