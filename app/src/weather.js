// Weather panel: GRIB files, time slider, wind barbs and speed shading,
// and a table comparing every loaded run at the cursor.
import { createFlow, fieldFromDirSpeed } from "./flow.js";
import { onSettled } from "./settle.js";
import { createShadeLayer, trueColourLut, trueColourWhite, encodeRrs } from "./wxshade.js";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

// Wind speed shading (knots).
// Palette sampled every 2 kn so light-air differences show too.
export const PALETTE = [
  [0, "#e8f4ff"], [2, "#c4e2ff"], [4, "#9fd0f7"], [6, "#79bdec"], [8, "#5ab9cf"], [10, "#5cc6a3"],
  [12, "#7fd27a"], [14, "#b3dc5c"], [16, "#e2e04f"], [18, "#f7cd45"], [20, "#f7aa3b"], [22, "#f38536"],
  [25, "#e85c3a"], [28, "#d6404f"], [32, "#b8357a"], [36, "#9334a3"], [40, "#6c2fae"], [50, "#45247f"],
];

// Other quantities: value stops and colours.
const WAVES = [[0, "#eef6fb"], [0.5, "#cfe6f5"], [1, "#a6d2ec"], [1.5, "#7fbde0"], [2, "#5aa8d3"], [3, "#5cc6a3"], [4, "#b3dc5c"],
  [5, "#f7cd45"], [6, "#f38536"], [8, "#d6404f"], [10, "#9334a3"], [14, "#45247f"]];
const PERIOD = [[0, "#eef6fb"], [4, "#cfe6f5"], [6, "#a6d2ec"], [8, "#7fbde0"], [10, "#5cc6a3"], [12, "#b3dc5c"], [14, "#f7cd45"],
  [16, "#f38536"], [18, "#d6404f"], [22, "#9334a3"]];
const RAIN = [[0.1, "#d7ecf7"], [0.5, "#a6d2ec"], [1, "#6fb3dc"], [2, "#3f8fcf"], [4, "#5cc6a3"], [8, "#f7cd45"], [16, "#f38536"],
  [32, "#d6404f"], [64, "#9334a3"]];
const CAPE = [[100, "#f4f0c0"], [250, "#f7e08a"], [500, "#f7cd45"], [1000, "#f7aa3b"], [1500, "#f38536"], [2000, "#e85c3a"],
  [3000, "#d6404f"], [4000, "#9334a3"]];
const PRESS = [[960, "#45247f"], [980, "#6c2fae"], [995, "#5aa8d3"], [1005, "#a6d2ec"], [1013, "#eef6fb"], [1020, "#f7e08a"],
  [1030, "#f7aa3b"], [1040, "#d6404f"]];

const TEMP = [[-10, "#45247f"], [-5, "#6c2fae"], [0, "#3f8fcf"], [5, "#79bdec"], [10, "#a6d2ec"], [15, "#b3dc5c"], [20, "#f7cd45"],
  [25, "#f38536"], [30, "#d6404f"], [35, "#9334a3"]];

// Agreement between GRIBs: green = the forecasts agree, red = they don't.
const AGREE_KN = [[0, "#1a9850"], [1, "#66bd63"], [2, "#a6d96a"], [3, "#d9ef8b"], [4, "#fee08b"], [6, "#fdae61"], [8, "#f46d43"],
  [10, "#d73027"], [15, "#a50026"]];
const AGREE_DEG = [[0, "#1a9850"], [5, "#66bd63"], [10, "#a6d96a"], [15, "#d9ef8b"], [20, "#fee08b"], [30, "#fdae61"], [45, "#f46d43"],
  [60, "#d73027"], [90, "#a50026"]];
const AGREE_HPA = [[0, "#1a9850"], [0.5, "#66bd63"], [1, "#a6d96a"], [1.5, "#d9ef8b"], [2, "#fee08b"], [3, "#fdae61"], [4, "#f46d43"],
  [6, "#d73027"], [8, "#a50026"]];
// newest run minus oldest: blue = lighter now, red = windier now
const TREND = [[-10, "#2166ac"], [-6, "#4393c3"], [-3, "#92c5de"], [-1, "#d1e5f0"], [1, "#f7f7f7"], [3, "#fddbc7"], [6, "#f4a582"],
  [10, "#d6604d"], [15, "#b2182b"]];

// Verification: a forecast's error against a later run's hour 0.
const VERR_SPD = [[-12, "#2166ac"], [-8, "#4393c3"], [-4, "#92c5de"], [-1.5, "#d1e5f0"], [1.5, "#f7f7f7"], [4, "#fddbc7"], [8, "#f4a582"],
  [12, "#d6604d"], [16, "#b2182b"]];
// signed direction error: blue = backed, red = veered (degrees, clockwise positive)
const VERR_DIR = [[-60, "#2166ac"], [-30, "#4393c3"], [-15, "#92c5de"], [-5, "#d1e5f0"], [5, "#f7f7f7"], [15, "#fddbc7"], [30, "#f4a582"],
  [60, "#d6604d"], [90, "#b2182b"]];

// Ocean: sea temperature and salinity (`auto`) are shown through a filter the
// skipper sets with three pointers under the colour bar: a low and a high limit
// (nothing shown outside them) and a target, which sits at the middle of the
// colours with its own bold contour. The colours follow the filter, never the zoom.
// These scales are only the starting point before a file is loaded.
const SST = [[8, "#30123b"], [10, "#4145ab"], [12, "#4675ed"], [14, "#39a2fc"], [16, "#1bcfd4"], [18, "#24eca6"], [20, "#61fc6c"],
  [22, "#a4fc3b"], [24, "#d1e834"], [26, "#f3c63a"], [28, "#fe9b2d"], [30, "#f36315"]];
const SSS = [[33.5, "#30123b"], [34, "#4145ab"], [34.3, "#39a2fc"], [34.6, "#1bcfd4"], [34.9, "#61fc6c"], [35.2, "#d1e834"], [35.5, "#fe9b2d"], [36, "#f36315"]];
// metres above the geoid: blue low, red high (eddies and ridges of the ocean surface)
// estimated error of a sea temperature analysis (°C): green where it is sure, red where it is filling in
const SST_ERR = [[0, "#1a9850"], [0.2, "#91cf60"], [0.4, "#fee08b"], [0.6, "#fc8d59"], [1, "#d73027"]];
const SSH = [[-1, "#2166ac"], [-0.6, "#4393c3"], [-0.3, "#92c5de"], [-0.1, "#d1e5f0"], [0.1, "#f7f7f7"], [0.3, "#fddbc7"], [0.6, "#f4a582"],
  [1, "#d6604d"], [1.4, "#b2182b"]];
// log10 of mg/m³: 0.03 … 10
const CHL = [[-1.5, "#30123b"], [-1.2, "#4145ab"], [-1, "#4675ed"], [-0.7, "#39a2fc"], [-0.5, "#1bcfd4"], [-0.3, "#24eca6"], [0, "#61fc6c"],
  [0.3, "#d1e834"], [0.5, "#fe9b2d"], [0.7, "#f36315"], [1, "#a51301"]];
/** A chlorophyll value for people: two figures. */
export const fmtChl = (v) => (v >= 10 ? v.toFixed(0) : v >= 1 ? v.toFixed(1) : v >= 0.1 ? v.toFixed(2) : v.toFixed(3));
// water clarity: log10 of the light depth, m (0.5 … 60)
const CLARITY = [[-0.3, "#a51301"], [0, "#f36315"], [0.3, "#f3c63a"], [0.6, "#a4fc3b"], [0.9, "#24eca6"], [1.2, "#39a2fc"],
  [1.5, "#4145ab"], [1.8, "#30123b"]];
/** The true colour layer's key: what the colours usually mean, from typical reflectance (Rrs red, green,
 *  blue, sr-1) of each kind of water, drawn at the brightness set (the picture is the sea's own colour). */
const TRUE_COLOUR_WATERS = [["Clear ocean", [0.0005, 0.0016, 0.0095]], ["Plankton", [0.0015, 0.006, 0.004]], ["Silt, runoff", [0.012, 0.018, 0.008]]];
export function trueColourKey(bright = 0.5) {
  const lut = trueColourLut(bright);
  return TRUE_COLOUR_WATERS.map(([name, rgb]) => [name, `rgb(${rgb.map((x) => lut[encodeRrs(x)]).join(",")})`]);
}
/** How bright the true colour is drawn (0–1, see trueColourLut): the middle to begin with. */
export const TRUE_COLOUR_BRIGHT = 0.5;
/** A true colour value (red·65536 + green·256 + blue) as [r, g, b, 255]. */
export const unpackRgb = (v) => { const n = Math.round(v); return [Math.floor(n / 65536) % 256, Math.floor(n / 256) % 256, n % 256, 255]; };
const CHL_LEVELS = [0.02, 0.03, 0.05, 0.07, 0.1, 0.15, 0.2, 0.3, 0.5, 0.7, 1, 1.5, 2, 3, 5, 7, 10, 15, 20, 30, 50];
// mixed layer depth, m: shallow (warm, stratified) light, deep (mixed) dark
const MLD = [[5, "#ffffcc"], [10, "#c7e9b4"], [20, "#7fcdbb"], [40, "#41b6c4"], [70, "#1d91c0"], [100, "#225ea8"], [200, "#0c2c84"]];
// log10 of phytoplankton (mmol C/m³) and of primary production (mg C/m³/day)
const PHYC = [[-1, "#30123b"], [-0.7, "#4675ed"], [-0.4, "#1bcfd4"], [-0.1, "#61fc6c"], [0.2, "#d1e834"], [0.5, "#fe9b2d"], [0.8, "#a51301"]];
const NPPV = [[-0.5, "#30123b"], [0, "#4675ed"], [0.5, "#1bcfd4"], [1, "#61fc6c"], [1.5, "#d1e834"], [2, "#fe9b2d"], [2.5, "#a51301"]];
// dissolved oxygen, mmol/m³ (cold water holds more); pH (lower = more acidic)
// front lines (FTLE, per day): pale where the water is barely drawn together, dark on the lines
const FTLE = [[0.03, "#f1ecec"], [0.08, "#e6c0ac"], [0.12, "#dc957a"], [0.18, "#cf694c"], [0.25, "#bc3d2c"], [0.35, "#931d25"], [0.5, "#3c0912"]];
// zooplankton, log10 mmol C/m³ (about 0.03 to 3)
const ZOOC = [[-1.5, "#30123b"], [-1.1, "#4675ed"], [-0.7, "#1bcfd4"], [-0.3, "#61fc6c"], [0, "#d1e834"], [0.3, "#fe9b2d"], [0.5, "#a51301"]];
// sea temperature against the long-term average, °C: blue colder, red warmer, white about normal
const SSTA = [[-3, "#181c43"], [-2, "#1d5fbf"], [-1, "#76a8c9"], [-0.25, "#f1ecec"], [0.25, "#f1ecec"], [1, "#d98c75"], [2, "#b02b2c"], [3, "#3c0912"]];
/** Marine heatwave categories (Hobday et al. 2018, the colours NOAA Coral Reef Watch uses):
 *  1 moderate, 2 strong, 3 severe, 4 extreme, 5 beyond extreme; 0 (none) is left clear. */
export const MHW_CATS = [[1, "#ffe066", "Moderate"], [2, "#ff9a3c", "Strong"], [3, "#e0331e", "Severe"], [4, "#8b0e17", "Extreme"], [5, "#3d0218", "Beyond extreme"]];
const MHW = MHW_CATS.map(([v, c]) => [v, c]);
const O2 = [[180, "#a50026"], [200, "#f46d43"], [220, "#fee090"], [240, "#e0f3f8"], [260, "#74add1"], [300, "#313695"]];
const PH = [[7.9, "#a50026"], [7.95, "#f46d43"], [8.0, "#fee090"], [8.05, "#e0f3f8"], [8.1, "#74add1"], [8.15, "#313695"]];
// below the surface (Copernicus depth stack): the thermocline and shear depth (m, shallow light,
// deep dark), how strong the thermocline is (°C per 10 m) and the shear (knots per 10 m)
const LAYER_DEPTH = [[10, "#ffffcc"], [25, "#c7e9b4"], [50, "#7fcdbb"], [75, "#41b6c4"], [100, "#1d91c0"], [150, "#225ea8"], [200, "#253494"], [300, "#081d58"]];
const THERMO_S = [[0, "#f7f7f7"], [0.1, "#fee391"], [0.25, "#fec44f"], [0.5, "#fe9929"], [1, "#ec7014"], [2, "#cc4c02"], [3, "#8c2d04"]];
const SHEAR = [[0, "#f7f7f7"], [0.05, "#d4b9da"], [0.1, "#c994c7"], [0.2, "#df65b0"], [0.4, "#e7298a"], [0.7, "#ce1256"], [1, "#91003f"]];
const CUR = [[0, "#f7fbff"], [0.25, "#c6dbef"], [0.5, "#9ecae1"], [0.75, "#6baed6"], [1, "#4292c6"], [1.5, "#2171b5"], [2, "#08519c"], [3, "#08306b"]];
// the colours an auto range is spread over ("turbo": dark blue, cyan, green, yellow, red)
const TURBO = ["#30123b", "#4145ab", "#4675ed", "#39a2fc", "#1bcfd4", "#24eca6", "#61fc6c", "#a4fc3b", "#d1e834", "#f3c63a", "#fe9b2d", "#f36315", "#d93806", "#a51301"];

/** The colours for a sea filter: lo..target over the cool half of TURBO, target..hi over the warm half.
 * With a highlight band the whole palette runs over the band (target in it, if there is one), and
 * below and above the band take the first and last colours, for the most detail where it matters. */
export function seaScale(f) {
  const band = filterBand(f);
  if (band) {
    const tg = Number.isFinite(f.tg) && f.tg > band[0] && f.tg < band[1] ? f.tg : null;
    return seaScale({ lo: band[0], hi: band[1], tg });
  }
  const half = TURBO.length / 2;
  const lo = f.lo, hi = f.hi > f.lo ? f.hi : f.lo + 1e-3;
  const out = [];
  // no target: the whole palette runs evenly from lo to hi
  if (!Number.isFinite(f.tg)) return TURBO.map((c, i) => [lo + ((hi - lo) * i) / (TURBO.length - 1), c]);
  const margin = (hi - lo) * 1e-6;
  const tg = Math.min(Math.max(f.tg, lo + margin), hi - margin);
  for (let i = 0; i < half; i++) out.push([lo + ((tg - lo) * i) / half, TURBO[i]]);
  for (let i = 0; i < half; i++) out.push([tg + ((hi - tg) * i) / (half - 1), TURBO[half + i]]);
  return out;
}

// ---------- Sea colours ("fishing" styles) ----------------------------------------------
// Rainbow maps (turbo, jet) show edges and plateaus that are not in the data, and a narrow band
// of water ends up all one green. The fishing styles use one sequential ramp whose lightness
// steps evenly (Thyng et al. 2016, cmocean), in steps at the contour interval so each zone is
// one flat colour with its labelled isotherm as the edge, as fishing charts draw it.
// Warm: pale yellow (cooler) to deep red (warmer), as offshore fishermen read a temperature chart.
export const WARM = ["#f7ec6a", "#fbd752", "#fdc043", "#fca63a", "#f98a32", "#f06d2c", "#e05127", "#c93a24", "#a82422", "#7f1420"];
// Thermal: after cmocean "thermal" (navy, purple, red-orange, yellow), for wide ranges.
export const THERMAL = ["#042333", "#15346a", "#3c3d97", "#62479e", "#865297", "#a95e8c", "#cc6a7a", "#ea7c5e", "#fb9b42", "#f9c33a", "#e8fa5b"];
// Outside a highlight band: blue-grey below it (colder), warm grey above it (warmer); darker
// further from the band, so the water's shape still shows without competing with the band.
const BELOW_BAND = ["#7f8f9b", "#a7b4bd", "#cdd6dc"];
const ABOVE_BAND = ["#cbbdb8", "#a3918c", "#7a6763"];
// Tailored colours for the other sea layers, after the cmocean set (one palette per kind of ocean
// variable), each running pale to dark or dark to pale so "more" always reads one way:
export const HALINE = ["#2a186c", "#14439c", "#206e8b", "#3c9387", "#5ab978", "#aad85c", "#fdef9a"]; // salinity, pH
export const ALGAE = ["#d7f9d0", "#a2d595", "#64b463", "#129450", "#126e45", "#1a482f", "#122414"]; // chlorophyll, phytoplankton
export const MATTER = ["#fdedb0", "#f9b47e", "#ef7a64", "#d04c69", "#a02d73", "#6b1d6b", "#2f0f3d"]; // primary production
export const DEEP = ["#fdfecc", "#b2e3a6", "#68c2a3", "#4b98a3", "#3f6fa0", "#40497e", "#281a2c"]; // depths: deeper darker
export const AMP = ["#f1ecec", "#e6c0ac", "#dc957a", "#cf694c", "#bc3d2c", "#931d25", "#3c0912"]; // strengths, errors
export const BALANCE = ["#181c43", "#1d5fbf", "#76a8c9", "#f1ecec", "#d98c75", "#b02b2c", "#3c0912"]; // sea surface height, about 0
export const SPEED = ["#fffdcd", "#d7d67e", "#9cbd3f", "#5aa22b", "#22812f", "#0e5d2f", "#11371c"]; // current speed
export const DENSE = ["#e6f1f1", "#a5cfdc", "#7aa8d8", "#7b7dcd", "#7a53a8", "#5f2f7c", "#360e24"]; // dissolved oxygen
// water clarity (light depth): murky brown where shallow light, clear blue where it goes deep
export const CLEARPAL = ["#8c6d3f", "#b8995c", "#d8c98f", "#b6d4ae", "#78b9c6", "#3a8bbd", "#1f5a99", "#142f66"];
export const ICEPAL = ["#040613", "#232758", "#355899", "#3f88b7", "#6bb9cb", "#b8e3e5", "#eafdfd"]; // sea ice: more ice whiter
/** Each palette's name in the Colours list, and the contour colour that shows on it. */
const PAL_INFO = new Map([
  [WARM, { name: "Warm", line: "#ffffff" }], [THERMAL, { name: "Thermal", line: "#ffffff" }],
  [HALINE, { name: "Haline", line: "#ffffff" }], [ALGAE, { name: "Algae", line: "#1d2a33" }],
  [MATTER, { name: "Matter", line: "#1d2a33" }], [DEEP, { name: "Deep", line: "#1d2a33" }],
  [AMP, { name: "Amp", line: "#1d2a33" }], [BALANCE, { name: "Balance", line: "#1d2a33" }],
  [SPEED, { name: "Speed", line: "#1d2a33" }], [DENSE, { name: "Dense", line: "#1d2a33" }], [ICEPAL, { name: "Ice", line: "#1d2a33" }],
  [CLEARPAL, { name: "Clarity", line: "#1d2a33" }],
]);
/** Which palette each sea layer is tailored with. */
export const TAILORED = { sst: WARM, subt: WARM, skin: WARM, sss: HALINE, subs: HALINE, ph: HALINE, chl: ALGAE, phyc: ALGAE,
  nppv: MATTER, o2: DENSE, zooc: MATTER, bottomt: WARM, mld: DEEP, thermo_depth: DEEP, shear_depth: DEEP, thermo_str: AMP, shear_str: AMP, sst_err: AMP,
  ssh: BALANCE, ssta: BALANCE, fronts: AMP, current: SPEED, subcur: SPEED, ice: ICEPAL, clarity: CLEARPAL };
/** The colour styles, chosen per sea layer: its tailored palette in steps (at the contour interval,
 *  or at the tidy values on a log scale) or smooth, Thermal (temperature only), or the rainbow as before. */
export const SEA_STYLES = {
  tailored: { step: true }, "tailored-smooth": { step: false }, thermal: { step: true, thermal: true }, rainbow: { rainbow: true },
};
/** Names from before the styles were per layer. */
const STYLE_ALIAS = { warm: "tailored", "warm-smooth": "tailored-smooth" };
export const seaStyleKey = (k) => (SEA_STYLES[STYLE_ALIAS[k] ?? k] ? STYLE_ALIAS[k] ?? k : "tailored");
export const SEA_STYLE_DEFAULT = "tailored";
/** The tidy values the log layers are contoured at, as steps (log10). */
const LOG_EDGES = [0.02, 0.03, 0.05, 0.07, 0.1, 0.15, 0.2, 0.3, 0.5, 0.7, 1, 1.5, 2, 3, 5, 7, 10, 15, 20, 30, 50].map(Math.log10);

/** The choices of colour style for a layer, with their labels (none for a layer without a tailored palette). */
export function seaStyleChoices(layer) {
  const pal = layer?.ocean ? layer.pal : null;
  if (!pal) return [];
  const name = PAL_INFO.get(pal)?.name ?? "Tailored", steps = !!layer.auto && !!layer.contour;
  const out = steps ? [{ key: "tailored", label: `${name}, in steps` }, { key: "tailored-smooth", label: `${name}, smooth` }] : [{ key: "tailored", label: name }];
  if (pal === WARM) out.push({ key: "thermal", label: "Thermal, in steps" });
  out.push({ key: "rainbow", label: "Rainbow (as before)" });
  return out;
}

/** A ramp of colours spread evenly over a..b: [[value, colour] …]. */
const rampOver = (a, b, cols) => cols.map((c, i) => [a + ((b - a) * i) / (cols.length - 1), c]);

/**
 * Fishing colours for a sea filter: the palette over the highlight band (or over the whole
 * filter without one), blue-grey below the band and warm grey above it. Stops strictly ascending.
 */
export function fishingScale(f, palette = WARM, quant = null) {
  const lo = f.lo, hi = f.hi > f.lo ? f.hi : f.lo + 1e-3;
  const band = filterBand(f);
  // the palette's positions: even over the range, or (equalised) where `quant` puts them
  const ramp = (a, b) => (quant?.length === palette.length && quant[0] >= a - 1e-9 && quant.at(-1) <= b + 1e-9
    ? quant.map((v, i) => [v, palette[i]]) : rampOver(a, b, palette));
  if (!band) return ramp(lo, hi);
  const [blo, bhi] = band;
  const eps = Math.max((Math.max(hi, bhi) - Math.min(lo, blo)) * 1e-6, 1e-9);
  const out = [];
  if (blo - eps > lo) out.push(...rampOver(lo, blo - eps, BELOW_BAND));
  out.push(...ramp(blo, bhi));
  if (bhi + eps < hi) out.push(...rampOver(bhi + eps, hi, ABOVE_BAND));
  return out;
}

/**
 * Equalised colour positions: `n` values from a to b at even shares of the `values` that lie between
 * them (so each colour of an n-colour palette covers about as much of the water in view). Strictly
 * rising; null with too few values to go by.
 */
export function equalStops(values, a, b, n) {
  if (!(b > a) || !(n >= 2) || !values) return null;
  const v = [];
  for (const x of values) if (x != null && Number.isFinite(x) && x >= a && x <= b) v.push(x);
  if (v.length < 4 * n) return null;
  v.sort((x, y) => x - y);
  const out = [a];
  for (let k = 1; k < n - 1; k++) out.push(v[Math.round((k / (n - 1)) * (v.length - 1))]);
  out.push(b);
  const eps = (b - a) * 1e-4;
  for (let k = 1; k < n; k++) if (out[k] <= out[k - 1]) out[k] = out[k - 1] + eps;
  // pushed past b by ties at the top: spread the last few back below it
  for (let k = n - 1; k > 0; k--) { const top = k === n - 1 ? b : out[k + 1] - eps; if (out[k] > top) out[k] = top; }
  return out;
}

/**
 * A smooth scale cut into flat steps every `step` (on whole multiples of it), with any `extra`
 * edges (the band's ends) kept as edges too; each step takes the colour at its middle.
 * Returns { expression, stops } as filterColourStyle does, or null when it would be over
 * `max` steps (the caller then shades smoothly).
 */
export function steppedStyle(scale, step, extra = [], max = 160) {
  const lo = scale[0][0], hi = scale.at(-1)[0];
  if (!(hi > lo) || (step > 0 && (hi - lo) / step > max)) return null;
  const tol = (step > 0 ? step : hi - lo) * 1e-6;
  const edges = [];
  if (step > 0) for (let k = Math.floor(lo / step + 1e-9) + 1; k * step < hi - tol; k++) edges.push(+(k * step).toFixed(9));
  for (const e of extra) if (Number.isFinite(e) && e > lo + tol && e < hi - tol) edges.push(e);
  edges.sort((a, b) => a - b);
  if (!edges.length && !(step > 0)) return null;
  if (edges.length > max) return null;
  const cuts = [lo, ...edges.filter((e, i) => i === 0 || e - edges[i - 1] > tol), hi];
  const colours = cuts.slice(1).map((c, i) => paletteAt((cuts[i] + c) / 2, scale));
  const expression = ["step", ["get", "v"], colours[0]];
  const stops = [[lo, colours[0]]];
  for (let i = 1; i < cuts.length - 1; i++) {
    expression.push(cuts[i], colours[i]);
    stops.push([cuts[i], colours[i - 1]], [cuts[i], colours[i]]);
  }
  stops.push([hi, colours.at(-1)]);
  return { expression, stops };
}

/** The isotherm interval that gets a heavier line: the tidy value at least four contour steps
 *  apart (0.1 → 0.5, 0.2 → 1, 0.25 → 1, 0.5 → 2, 1 → 5). */
export function majorStep(step) {
  for (const m of [0.05, 0.1, 0.2, 0.25, 0.5, 1, 2, 5, 10, 20, 50, 100]) if (m >= step * 4 - 1e-9) return m;
  return step * 5;
}
/** Whether v is a whole multiple of m (within rounding). */
export const onMultiple = (v, m) => m > 0 && Math.abs(v / m - Math.round(v / m)) < 1e-6;

/**
 * Isotherm features (lines and label points, `hpa` = the value) marked for the fishing styles:
 * `major` (a heavier line every majorStep), `lab` (labelled along the line: every line when
 * there are at most `few` values, else the major ones) and `t`, the label text with `unit`.
 */
export function isothermProps(features, step, unit = "", few = 12) {
  const major = majorStep(step);
  const values = new Set(features.filter((x) => x.geometry.type === "LineString").map((x) => x.properties.hpa));
  const all = values.size <= few;
  return features.map((x) => {
    const v = x.properties.hpa, m = onMultiple(v, major) ? 1 : 0;
    return { ...x, properties: { ...x.properties, major: m, lab: all || m ? 1 : 0, t: `${v}${unit}` } };
  });
}

/** Decimals to label a contour interval with (0.25 → 2, 0.5 → 1, 2 → 0). */
export const stepDecimals = (step) => (String(+step.toFixed(6)).split(".")[1] ?? "").length;

/** Values in view of a grid (as grib_grid sends it): [min, max], or null. */
function viewRange(g) {
  let lo = Infinity, hi = -Infinity;
  for (const v of g?.values ?? []) if (v != null && Number.isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; }
  return lo <= hi ? [lo, hi] : null;
}

/**
 * The contour interval: the one chosen, else about ten lines over the highlight band if there is
 * one, else over the values in view (not the whole file: a 1° step over 15–23 °C leaves a view of
 * 18–19.5 °C with one line). Never more than about 60 lines in view.
 */
export function contourStepFor(filter, grid, chosen) {
  const r = viewRange(grid) ?? [filter.lo, filter.hi];
  const band = filterBand(filter);
  const [lo, hi] = band ?? [Math.max(r[0], filter.lo), Math.min(r[1], filter.hi)];
  let step = Number(chosen) > 0 ? Number(chosen) : niceStep(lo, hi > lo ? hi : lo + 1, 10, 0.01);
  const span = Math.max(r[1] - r[0], 0);
  if (span / step > 60) step = niceStep(r[0], r[1], 60, 0.01);
  return step;
}

/** A tidy contour interval giving about `n` lines over lo..hi. */
function niceStep(lo, hi, n = 8, min = 0.05) {
  const raw = Math.max((hi - lo) / n, min);
  const p = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 5, 10].map((m) => m * p).find((s) => s >= raw);
}

// sea ice, per cent: the WMO colours ice charts use (blue open water with some ice, green very open,
// yellow open, orange close, red very close and compact); under 1 % is left clear
const ICE = [[1, "#96c8ff"], [10, "#8cff9f"], [40, "#ffff00"], [70, "#ff7d07"], [90, "#ff0000"], [100, "#b40000"]];
/** What can be shaded: the GRIB parameters it needs, unit, colour scale, and values below `min` left clear.
 * `compare`: a display of how much the loaded GRIBs disagree (grib::compare), not of one GRIB. */
export const LAYERS = {
  wind: { label: "Wind speed", unit: "kn", params: ["WindU", "WindSpeed"], scale: PALETTE, knots: true },
  gust: { label: "Gusts", unit: "kn", params: ["Gust"], scale: PALETTE, knots: true },
  waves: { label: "Wave height (Hs)", unit: "m", params: ["WaveHeight"], scale: WAVES },
  swell: { label: "Swell height", unit: "m", params: ["SwellHeight"], scale: WAVES },
  period: { label: "Wave period", unit: "s", params: ["WavePeriod"], scale: PERIOD },
  rain: { label: "Rain", unit: "mm/h", params: ["Rain"], scale: RAIN, min: 0.1 },
  cape: { label: "CAPE (squalls)", unit: "J/kg", params: ["Cape"], scale: CAPE, min: 100 },
  mslp: { label: "Pressure", unit: "hPa", params: ["Mslp"], scale: PRESS },
  temp: { label: "Air temperature", unit: "°C", params: ["AirTemp"], scale: TEMP },
  // ocean layers come from whichever loaded file has them, under the shown GRIB's wind barbs
  sst: { label: "Sea temperature", unit: "°C", params: ["SeaTemp"], scale: SST, auto: true, contour: true, ocean: true },
  sss: { label: "Salinity", unit: "PSU", params: ["Salinity"], scale: SSS, auto: true, contour: true, ocean: true },
  // at a depth: the one in the file, or the one chosen under the key when the file has a depth stack
  subt: { label: "Sea temperature at depth", unit: "°C", params: ["SubTemp"], scale: SST, auto: true, contour: true, ocean: true, depth: true },
  subs: { label: "Salinity at depth", unit: "PSU", params: ["SubSalinity"], scale: SSS, auto: true, contour: true, ocean: true, depth: true },
  subcur: { label: "Current at depth", unit: "kn", params: ["SubCurrentU"], scale: CUR, ocean: true, depth: true },
  // worked out from a depth stack (three or more depths)
  thermo_depth: { label: "Thermocline depth", unit: "m", params: ["SubTemp"], scale: LAYER_DEPTH, auto: true, contour: true, ocean: true, stack: true },
  thermo_str: { label: "Thermocline strength", unit: "°C/10 m", params: ["SubTemp"], scale: THERMO_S, auto: true, contour: true, ocean: true, stack: true },
  shear_depth: { label: "Shear depth", unit: "m", params: ["SubCurrentU"], scale: LAYER_DEPTH, auto: true, contour: true, ocean: true, stack: true },
  shear_str: { label: "Shear strength", unit: "kn/10 m", params: ["SubCurrentU"], scale: SHEAR, auto: true, contour: true, ocean: true, stack: true },
  // the estimated error of a sea temperature analysis (Geo-Polar Blended): where it is sure, where it fills in
  sst_err: { label: "Sea temperature error (analysis)", unit: "°C", params: ["SeaTempError"], scale: SST_ERR, auto: true, ocean: true },
  skin: { label: "Sea temperature, satellite hourly (Himawari)", unit: "°C", params: ["SkinTemp"], scale: SST, auto: true, contour: true, ocean: true },
  // chlorophyll is shaded, filtered and contoured on a log scale (the grid comes as log10 mg/m³)
  chl: { label: "Chlorophyll-a", unit: "mg/m³", params: ["Chlorophyll"], scale: CHL, auto: true, contour: true, ocean: true, log: true },
  // from the 300 m reflectance (Sentinel-3): how deep daylight reaches (1/Kd490, log10 m like chlorophyll),
  // and the sea's own colour (each value three colours packed in one; no filter, contours or relief)
  clarity: { label: "Water clarity (light depth)", unit: "m", params: ["Kd490"], scale: CLARITY, auto: true, contour: true, ocean: true, log: true },
  colour: { label: "True colour", unit: "", params: ["RrsRed"], scale: [], ocean: true, rgb: true },
  // Copernicus Marine models: the mixed layer, and the biology behind the chlorophyll
  mld: { label: "Mixed layer depth", unit: "m", params: ["MixedLayer"], scale: MLD, auto: true, contour: true, ocean: true },
  phyc: { label: "Phytoplankton", unit: "mmol/m³", params: ["Phytoplankton"], scale: PHYC, auto: true, contour: true, ocean: true, log: true },
  nppv: { label: "Primary production", unit: "mg C/m³/day", params: ["PrimaryProduction"], scale: NPPV, auto: true, contour: true, ocean: true, log: true },
  o2: { label: "Dissolved oxygen", unit: "mmol/m³", params: ["Oxygen"], scale: O2, auto: true, contour: true, ocean: true },
  ph: { label: "pH", unit: "", params: ["Ph"], scale: PH, auto: true, contour: true, ocean: true },
  zooc: { label: "Zooplankton", unit: "mmol C/m³", params: ["Zooplankton"], scale: ZOOC, auto: true, contour: true, ocean: true, log: true },
  // the daily sea-floor temperature (Copernicus): for trawl species on the bottom
  bottomt: { label: "Seabed temperature", unit: "°C", params: ["SeabedTemp"], scale: SST, auto: true, contour: true, ocean: true },
  // NOAA Coral Reef Watch, 5 km daily (free): against the long-term average, and the heatwave category
  ssta: { label: "Sea temperature anomaly", unit: "°C", params: ["SstAnomaly"], scale: SSTA, contour: true, ocean: true },
  // front lines worked out from the currents (backward FTLE, per day): strong lines dark
  fronts: { label: "Front lines (currents)", unit: "/day", params: ["Ftle"], scale: FTLE, auto: true, ocean: true, min: 0.03 },
  mhw: { label: "Marine heatwave", unit: "", params: ["Heatwave"], scale: MHW, min: 1, ocean: true, cat: MHW_CATS },
  current: { label: "Current", unit: "kn", params: ["CurrentU"], scale: CUR, ocean: true },
  ssh: { label: "Sea surface height", unit: "m", params: ["SeaLevel"], scale: SSH, ocean: true },
  ice: { label: "Sea ice concentration", unit: "%", params: ["SeaIce"], scale: ICE, min: 1, ocean: true },
  agree_vec: { label: "Wind disagreement (vector)", unit: "kn", params: ["WindU", "WindSpeed"], scale: AGREE_KN, compare: "vector",
    help: "RMS distance of each GRIB's wind from their mean wind: speed and direction together." },
  agree_spd: { label: "Wind speed spread", unit: "kn", params: ["WindU", "WindSpeed"], scale: AGREE_KN, compare: "speed",
    help: "Highest minus lowest wind speed (P90 − P10 with seven or more GRIBs)." },
  agree_dir: { label: "Wind direction spread", unit: "°", params: ["WindU", "WindSpeed"], scale: AGREE_DEG, compare: "direction",
    help: "Spread of wind direction about the mean direction; blank where the mean wind is under 6 kn." },
  agree_mslp: { label: "Pressure spread", unit: "hPa", params: ["Mslp"], scale: AGREE_HPA, compare: "pressure",
    help: "Highest minus lowest MSL pressure (P90 − P10 with seven or more GRIBs)." },
  agree_trend: { label: "Run trend (newest − oldest)", unit: "kn", params: ["WindU", "WindSpeed"], scale: TREND, compare: "trend",
    help: "Wind speed of the newest run minus the oldest: red = the newer run is windier." },
  verr_vec: { label: "Forecast error (vector)", unit: "kn", params: ["WindU", "WindSpeed"], scale: AGREE_KN, verify: "vector",
    help: "Vector difference between the forecast and the later run's hour 0." },
  verr_spd: { label: "Forecast speed error", unit: "kn", params: ["WindU", "WindSpeed"], scale: VERR_SPD, verify: "speed",
    help: "Forecast speed minus the hour-0 speed: red = the forecast was too windy." },
  verr_dir: { label: "Forecast direction error", unit: "°", params: ["WindU", "WindSpeed"], scale: VERR_DIR, verify: "direction",
    help: "Forecast direction minus the hour-0 direction: red = forecast veered (clockwise), blue = backed. Blank under 6 kn." },
};

/** Layers the low / target / high filter works on: anything shaded from one GRIB (not the agreement or error displays). */
export const filterable = (l) => !!l && !l.compare && !l.verify && !l.rgb && !l.cat;

function seaQuantum(lo, hi) {
  const r = Math.max(hi - lo, 0.01);
  return 10 ** Math.floor(Math.log10(r / 20));
}

/** The full grid range at this time, and the filter to use with it. */
export function filterRangeForGrid(grid, filter) {
  let [min, max] = grid.range ?? [];
  if (!Number.isFinite(min) || !Number.isFinite(max)) {
    const values = (grid.values ?? []).filter(Number.isFinite);
    if (!values.length) return null;
    min = values.reduce((a, v) => Math.min(a, v), Infinity);
    max = values.reduce((a, v) => Math.max(a, v), -Infinity);
  }
  const q = seaQuantum(min, max);
  const lo = +(Math.floor(min / q) * q).toFixed(6);
  let hi = +(Math.ceil(max / q) * q).toFixed(6);
  if (hi <= lo) hi = +(lo + q).toFixed(6);
  const keep = filter && (filter.set || Number.isFinite(filter.tg) || (filter.lo === lo && filter.hi === hi));
  return { min: lo, max: hi, filter: keep ? filter : { lo, hi, tg: null } };
}

/** Fit a filter track around the selected range, with room to widen it again. */
export function seaTrackRange(filter, full, previous = null, edge = null) {
  const span = Math.max(filter.hi - filter.lo, 1e-6);
  const quantum = 10 ** Math.floor(Math.log10(Math.max(span, 0.01) / 20));
  let min = Math.floor((filter.lo - span * 0.25) / quantum) * quantum;
  let max = Math.ceil((filter.hi + span * 0.25) / quantum) * quantum;
  if (previous && edge === "lo") min = Math.min(min, filter.lo - (previous.max - previous.min) * 0.6);
  if (previous && edge === "hi") max = Math.max(max, filter.hi + (previous.max - previous.min) * 0.6);
  return {
    min: +Math.max(Math.min(full.min, filter.lo), min).toFixed(6),
    max: +Math.min(Math.max(full.max, filter.hi), max).toFixed(6),
  };
}

export function dataTimeStatus(summary, params, time, allowPastAnalysis = false) {
  const times = (summary?.params ?? []).filter((p) => params.includes(p.param)).flatMap((p) => p.times ?? []).filter(Number.isFinite);
  if (!times.length || !Number.isFinite(time)) return { state: "missing" };
  const first = Math.min(...times), last = Math.max(...times);
  if (time >= first && time <= last) return { state: "valid" };
  const analysis = /VIIRS|MUR SST|ACSPO|Geo-Polar|Himawari|sea ice|Copernicus chlorophyll|Copernicus ocean colour|Coral Reef Watch|heatwave/i.test(`${summary?.model ?? ""} ${summary?.name ?? ""}`);
  return time > last && analysis && allowPastAnalysis ? { state: "past", time: last } : { state: "missing" };
}

const SEA_POINT_PARAMS = {
  sst: "SeaTemp", sst_err: "SeaTempError", skin: "SkinTemp", sss: "Salinity", subt: "SubTemp",
  subs: "SubSalinity", subcur: "SubCurrentU", chl: "Chlorophyll", clarity: "Kd490", ssh: "SeaLevel", cur: "CurrentU", ice: "SeaIce",
  mld: "MixedLayer", phyc: "Phytoplankton", nppv: "PrimaryProduction", o2: "Oxygen", ph: "Ph",
  zooc: "Zooplankton", bottomt: "SeabedTemp", ssta: "SstAnomaly", mhw: "Heatwave", fronts: "Ftle",
};

export function applyPointTimePolicy(row, summary, time, allowPastAnalysis) {
  const result = { ...row, past: {} };
  for (const [key, param] of Object.entries(SEA_POINT_PARAMS)) {
    if (result[key] == null) continue;
    const status = dataTimeStatus(summary, [param], time, allowPastAnalysis);
    if (status.state === "missing") result[key] = null;
    else if (status.state === "past") result.past[key] = status.time;
  }
  return result;
}

/**
 * Sea temperature fronts: the cells of a temperature grid where it changes faster than
 * `min` °C per km (the larger of the two directions), each with its gradient `g`.
 */
export function fronts(gs, min = 0.02) {
  const { ni, nj, values: v } = gs;
  const out = [];
  const at = (i, j) => v[j * ni + i];
  for (let j = 1; j + 1 < nj; j++) {
    const lat = gs.lat0 + j * gs.dlat;
    const kmx = 111.32 * Math.cos((lat * Math.PI) / 180) * gs.dlon * 2, kmy = 111.32 * gs.dlat * 2;
    for (let i = 1; i + 1 < ni; i++) {
      const [a, b, c, d] = [at(i + 1, j), at(i - 1, j), at(i, j + 1), at(i, j - 1)];
      if (a == null || b == null || c == null || d == null) continue;
      const g = Math.hypot((a - b) / kmx, (c - d) / kmy);
      if (!(g >= min)) continue;
      const lon = gs.lon0 + i * gs.dlon, hx = gs.dlon / 2, hy = gs.dlat / 2;
      out.push({ type: "Feature", properties: { g },
        geometry: { type: "Polygon", coordinates: [[[lon - hx, lat - hy], [lon + hx, lat - hy], [lon + hx, lat + hy], [lon - hx, lat + hy], [lon - hx, lat - hy]]] } });
    }
  }
  return out;
}

/** The chlorophyll cut: layers it applies to, and the depth (m) inside which the reading is hidden. */
export const CHL_CUT_LAYERS = new Set(["chl", "clarity"]);
export const CHL_CUT_DEPTH = 50;

/** Temperature-break sensitivity: [weak, strong] gradient in °C per km (hysteresis, as Canny). A
 *  break line is traced through points of at least the weak gradient that join one of the strong. */
export const BREAK_SENS = { strong: [0.04, 0.08], normal: [0.02, 0.04], sensitive: [0.01, 0.02] };

/**
 * Temperature breaks (fronts) as lines, after Belkin & O'Reilly (2009) and Canny: a 3×3 median
 * (takes out single-cell noise but keeps the edge), the Sobel gradient per km, thinning to the
 * crest of the gradient across the front, hysteresis between `lo` and `hi` (°C/km), then the crest
 * points traced into lines, those shorter than `minKm` dropped. Each line: { g: mean gradient,
 * gmax, km }. `gs`: { lon0, lat0, dlon, dlat, ni, nj, values }.
 */
export function frontLines(gs, lo = 0.02, hi = 0.04, minKm = 5) {
  const { ni, nj, values, lon0, lat0, dlon, dlat } = gs ?? {};
  if (!(ni >= 5 && nj >= 5) || !values?.length) return [];
  const N = ni * nj, ok = (x) => x != null && Number.isFinite(x);
  // 1. median of each 3×3 (a point that is missing stays missing; needs five of nine)
  const m = new Float64Array(N).fill(NaN), win = [];
  for (let j = 0; j < nj; j++) for (let i = 0; i < ni; i++) {
    if (!ok(values[j * ni + i])) continue;
    win.length = 0;
    for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) {
      const ii = i + a, jj = j + b;
      if (ii >= 0 && ii < ni && jj >= 0 && jj < nj && ok(values[jj * ni + ii])) win.push(values[jj * ni + ii]);
    }
    if (win.length < 5) continue;
    win.sort((x, y) => x - y);
    m[j * ni + i] = win.length % 2 ? win[win.length >> 1] : (win[win.length / 2 - 1] + win[win.length / 2]) / 2;
  }
  // 2. Sobel gradient, °C per km
  const G = new Float64Array(N).fill(NaN), dir = new Uint8Array(N);
  const kmy = 111.32 * Math.abs(dlat);
  for (let j = 1; j + 1 < nj; j++) {
    const kmx = 111.32 * Math.max(0.05, Math.cos(((lat0 + j * dlat) * Math.PI) / 180)) * Math.abs(dlon);
    for (let i = 1; i + 1 < ni; i++) {
      const at = (a, b) => m[(j + b) * ni + i + a];
      const p = [at(-1, -1), at(0, -1), at(1, -1), at(-1, 0), at(1, 0), at(-1, 1), at(0, 1), at(1, 1)];
      if (p.some((x) => x !== x)) continue;
      const gx = (p[2] + 2 * p[4] + p[7] - p[0] - 2 * p[3] - p[5]) / (8 * kmx);
      const gy = (p[5] + 2 * p[6] + p[7] - p[0] - 2 * p[1] - p[2]) / (8 * kmy);
      const g = Math.hypot(gx, gy), k = j * ni + i;
      G[k] = g;
      // the gradient's direction on the grid (cells, not km), in four: 0 across i, 1 diagonal, 2 across j, 3 the other diagonal
      let ang = (Math.atan2(gy * kmy, gx * kmx) * 180) / Math.PI;
      if (ang < 0) ang += 180;
      dir[k] = ang < 22.5 || ang >= 157.5 ? 0 : ang < 67.5 ? 1 : ang < 112.5 ? 2 : 3;
    }
  }
  return crestLines(G, dir, gs, lo, hi, minKm);
}

/** Steps 3 to 6 of frontLines, for any strength `G` with the direction `dir` (0–3) across the line
 *  at each point: thin to the crest, keep crests joined to a strong one, trace them into lines. */
function crestLines(G, dir, gs, lo, hi, minKm, cls = null) {
  const { ni, nj, lon0, lat0, dlon, dlat } = gs;
  const N = ni * nj;
  // 3. the crest: a point at least as strong as both its neighbours across the front
  const OFF = [[1, 0], [1, 1], [0, 1], [-1, 1]];
  const crest = new Uint8Array(N);
  for (let j = 1; j + 1 < nj; j++) for (let i = 1; i + 1 < ni; i++) {
    const k = j * ni + i, g = G[k];
    if (!(g >= lo) || dir[k] > 3) continue;
    const [a, b] = OFF[dir[k]];
    const g1 = G[(j + b) * ni + i + a], g2 = G[(j - b) * ni + i - a];
    // (beside a missing gradient, at an edge or by land, there is no telling: not a crest)
    if (g >= g1 && g > g2) crest[k] = 1;
  }
  // 4. keep the crest points joined to a strong one
  const keep = new Uint8Array(N), stack = [];
  for (let k = 0; k < N; k++) if (crest[k] && G[k] >= hi && !keep[k]) {
    keep[k] = 1; stack.push(k);
    while (stack.length) {
      const c = stack.pop(), ci = c % ni, cj = (c - ci) / ni;
      for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) {
        const ii = ci + a, jj = cj + b, q = jj * ni + ii;
        if (ii >= 0 && ii < ni && jj >= 0 && jj < nj && crest[q] && !keep[q]) { keep[q] = 1; stack.push(q); }
      }
    }
  }
  // 5. trace: from the ends of each run first, then whatever is left (rings)
  const nbrs = (c) => {
    const ci = c % ni, cj = (c - ci) / ni, out = [];
    // the four straight neighbours before the diagonals, so a line doesn't cut its own corners
    for (const [a, b] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]]) {
      const ii = ci + a, jj = cj + b;
      if (ii >= 0 && ii < ni && jj >= 0 && jj < nj && keep[jj * ni + ii]) out.push(jj * ni + ii);
    }
    return out;
  };
  const used = new Uint8Array(N), lines = [];
  const walk = (start) => {
    const path = [start];
    used[start] = 1;
    for (let c = start; ;) {
      const next = nbrs(c).find((q) => !used[q]);
      if (next == null) break;
      used[next] = 1; path.push(next); c = next;
    }
    return path;
  };
  for (let k = 0; k < N; k++) if (keep[k] && !used[k] && nbrs(k).length <= 1) lines.push(walk(k));
  for (let k = 0; k < N; k++) if (keep[k] && !used[k]) lines.push(walk(k));
  // 6. to features: smoothed a little, short ones dropped
  const pos = (c) => { const ci = c % ni, cj = (c - ci) / ni; return [lon0 + ci * dlon, lat0 + cj * dlat]; };
  const km = (p, q) => Math.hypot((q[0] - p[0]) * 111.32 * Math.cos((p[1] * Math.PI) / 180), (q[1] - p[1]) * 111.32);
  const out = [];
  for (const path of lines) {
    if (path.length < 2) continue;
    // the grid's stair steps smoothed out (1-2-1, three times; the ends stay put)
    let pts = path.map(pos);
    for (let pass = 0; pass < 3; pass++) {
      const raw = pts;
      pts = raw.map((p, n) => (n === 0 || n === raw.length - 1 ? p
        : [(raw[n - 1][0] + 2 * p[0] + raw[n + 1][0]) / 4, (raw[n - 1][1] + 2 * p[1] + raw[n + 1][1]) / 4]));
    }
    let len = 0;
    for (let n = 1; n < pts.length; n++) len += km(pts[n - 1], pts[n]);
    if (len < minKm) continue;
    const gs2 = path.map((c) => G[c]);
    const feature = (a, b) => {
      const g = gs2.slice(a, b + 1);
      let l = 0;
      for (let n = a + 1; n <= b; n++) l += km(pts[n - 1], pts[n]);
      const props = { g: +(g.reduce((x, y) => x + y, 0) / g.length).toFixed(4), gmax: +Math.max(...g).toFixed(4), km: +l.toFixed(1) };
      if (cls) props.cls = cls(props.g);
      return { type: "Feature", properties: props, geometry: { type: "LineString", coordinates: pts.slice(a, b + 1) } };
    };
    if (!cls) { out.push(feature(0, pts.length - 1)); continue; }
    // split where the strength class changes, so the drawn width follows the line (and matches the
    // read-out there); runs shorter than three points join the one before, so it doesn't flicker
    const c = gs2.map(cls);
    const runs = [];
    for (let n = 0; n < c.length; n++) {
      if (runs.length && runs.at(-1).k === c[n]) runs.at(-1).b = n;
      else runs.push({ k: c[n], a: n, b: n });
    }
    const merged = [];
    for (const r of runs) {
      if (merged.length && r.b - r.a + 1 < 3) merged.at(-1).b = r.b;
      else if (merged.length && merged.at(-1).k === r.k) merged.at(-1).b = r.b;
      else merged.push({ ...r });
    }
    if (merged.length > 1 && merged[0].b - merged[0].a + 1 < 3) { merged[1].a = merged[0].a; merged.shift(); }
    // each run shares its end point with the next, so the line stays joined
    merged.forEach((r, i) => out.push(feature(r.a, i + 1 < merged.length ? merged[i + 1].a : r.b)));
  }
  return out;
}

/** A front line's strength as a class for drawing: 1 weak, 2 moderate, 3 strong (as ftleStrength). */
export function ftleClass(v) {
  return v >= 0.3 ? 3 : v >= 0.15 ? 2 : 1;
}

/**
 * Front lines from the currents (the FTLE layer, "fronts") as lines: the crests of the field, where it
 * is higher than on either side across the line (the direction it curves down most steeply, from its
 * second derivatives), at least `lo` per day and joined to a point of at least `hi`; shorter than
 * `minKm` dropped. Each line is split where its strength class changes: { g: mean value, gmax, km,
 * cls: 1 weak, 2 moderate, 3 strong }.
 */
export function ridgeLines(gs, lo = 0.12, hi = 0.2, minKm = 8) {
  const { ni, nj, values } = gs ?? {};
  if (!(ni >= 5 && nj >= 5) || !values?.length) return [];
  const N = ni * nj, ok = (x) => x != null && Number.isFinite(x);
  // a light 3×3 mean (the values are noisy from cell to cell)
  const m = new Float64Array(N).fill(NaN);
  for (let j = 0; j < nj; j++) for (let i = 0; i < ni; i++) {
    if (!ok(values[j * ni + i])) continue;
    let sum = 0, n = 0;
    for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) {
      const ii = i + a, jj = j + b;
      if (ii >= 0 && ii < ni && jj >= 0 && jj < nj && ok(values[jj * ni + ii])) { sum += values[jj * ni + ii]; n++; }
    }
    m[j * ni + i] = sum / n;
  }
  // every point keeps its value (the crest test compares with it); 255: not a candidate
  const G = Float64Array.from(m), dir = new Uint8Array(N).fill(255);
  for (let j = 1; j + 1 < nj; j++) for (let i = 1; i + 1 < ni; i++) {
    const k = j * ni + i, c = m[k];
    const l = m[k - 1], r = m[k + 1], d = m[k - ni], u = m[k + ni];
    const dl = m[k - ni - 1], dr = m[k - ni + 1], ul = m[k + ni - 1], ur = m[k + ni + 1];
    if ([c, l, r, d, u, dl, dr, ul, ur].some((x) => x !== x)) continue;
    // the Hessian on the grid (cells): the line runs along the eigenvector of the larger eigenvalue,
    // and across it along the smaller (most negative: the field falls away fastest)
    const hxx = l - 2 * c + r, hyy = d - 2 * c + u, hxy = (ur - ul - dr + dl) / 4;
    const tr = hxx + hyy, disc = Math.sqrt(Math.max(0, ((hxx - hyy) / 2) ** 2 + hxy * hxy));
    if (tr / 2 - disc >= 0) continue; // not curving down across: not a crest
    let ang = (0.5 * Math.atan2(2 * hxy, hxx - hyy) * 180) / Math.PI + 90;
    ang = ((ang % 180) + 180) % 180;
    dir[k] = ang < 22.5 || ang >= 157.5 ? 0 : ang < 67.5 ? 1 : ang < 112.5 ? 2 : 3;
  }
  return crestLines(G, dir, gs, lo, hi, minKm, ftleClass);
}

/**
 * Eddies (from a file with the eddy grids, Param "Eddy") as map features at time `t`:
 * `grid` the day's grid nearest `t` (0 outside, +n warm core, −n cold core), `tracks` from
 * grib_eddy_tracks ([{ id, sign, days: [[t, lon, lat, radius km]] }]). Returns { outlines, tracks,
 * labels }: each eddy's outline, the line its centre has followed up to `t`, and a label at its
 * centre ("Warm core, 6 days"). `since`: the file's first day (a track that starts there may be older).
 */
export function eddyFeatures(grid, tracks, t, since = null) {
  const outlines = [], trackLines = [], labels = [];
  const half = 12 * 3600;
  if (grid?.values?.length) {
    const { ni, nj, values } = grid;
    // each number's box, then its outline from a 0/1 grid of that box (a ring round its cells)
    const box = new Map();
    for (let k = 0; k < values.length; k++) {
      const v = values[k];
      if (v == null || !Number.isFinite(v) || Math.abs(v) < 0.5) continue;
      const id = Math.round(v), i = k % ni, j = (k - i) / ni;
      const b = box.get(id) ?? box.set(id, [i, j, i, j]).get(id);
      b[0] = Math.min(b[0], i); b[1] = Math.min(b[1], j); b[2] = Math.max(b[2], i); b[3] = Math.max(b[3], j);
    }
    for (const [id, [i0, j0, i1, j1]] of box) {
      const a0 = Math.max(0, i0 - 1), b0 = Math.max(0, j0 - 1), a1 = Math.min(ni - 1, i1 + 1), b1 = Math.min(nj - 1, j1 + 1);
      const w = a1 - a0 + 1, h = b1 - b0 + 1, sub = new Array(w * h);
      for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) sub[j * w + i] = Math.round(values[(b0 + j) * ni + a0 + i] ?? 0) === id ? 1 : 0;
      const g = { ni: w, nj: h, values: sub, lon0: grid.lon0 + a0 * grid.dlon, lat0: grid.lat0 + b0 * grid.dlat, dlon: grid.dlon, dlat: grid.dlat };
      for (const f of isobars(g, 0, [0.5])) if (f.geometry.type === "LineString") {
        outlines.push({ type: "Feature", properties: { id: Math.abs(id), sign: Math.sign(id) }, geometry: f.geometry });
      }
    }
  }
  for (const tr of tracks ?? []) {
    const days = tr.days.filter((d) => d[0] <= t + half);
    if (!days.length) continue;
    if (days.length >= 2) trackLines.push({ type: "Feature", properties: { id: tr.id, sign: tr.sign }, geometry: { type: "LineString", coordinates: days.map((d) => [d[1], d[2]]) } });
    const now = days.at(-1);
    if (Math.abs(now[0] - t) > half) continue; // gone by this time
    const n = Math.round((now[0] - days[0][0]) / 86400) + 1;
    const older = since != null && days[0][0] <= since + half;
    labels.push({ type: "Feature", properties: { id: tr.id, sign: tr.sign, r: now[3],
      text: `${tr.sign > 0 ? "Warm" : "Cold"} core, ${older ? `${n}+` : n} day${n === 1 && !older ? "" : "s"}` },
    geometry: { type: "Point", coordinates: [now[1], now[2]] } });
  }
  return { outlines, tracks: trackLines, labels };
}

/**
 * Lines that have held: the parts of today's lines (`today`, features from ridgeLines or
 * frontLines) that also had a line within `tolKm` on each of the earlier days (`past`, one array of
 * line features a day). Water moves, so a line a few km off counts. The earlier days' lines are
 * drawn onto `grid` (today's: lon0, lat0, dlon, dlat, ni, nj), widened by the tolerance, and today's
 * line kept where every day has one; stretches shorter than `minKm` dropped. Each feature keeps
 * today's properties, plus `days` (today and the earlier days).
 */
export function heldLines(today, past, grid, tolKm = 6, minKm = 8) {
  const { ni, nj, lon0, lat0, dlon, dlat } = grid ?? {};
  if (!(ni >= 2 && nj >= 2) || !today?.length || !past?.length) return [];
  const N = ni * nj, count = new Uint8Array(N);
  const midLat = lat0 + (nj * dlat) / 2;
  const cellKm = Math.min(Math.abs(dlat) * 111.32, Math.abs(dlon) * 111.32 * Math.max(0.05, Math.cos((midLat * Math.PI) / 180)));
  const r = Math.max(1, Math.round(tolKm / Math.max(cellKm, 1e-6)));
  const cell = ([lon, lat]) => {
    const i = Math.round((lon - lon0) / dlon), j = Math.round((lat - lat0) / dlat);
    return i >= 0 && i < ni && j >= 0 && j < nj ? [i, j] : null;
  };
  for (const lines of past) {
    const on = new Uint8Array(N);
    for (const f of lines ?? []) {
      const c = f.geometry?.coordinates ?? [];
      for (let n = 0; n < c.length; n++) {
        // the segment to the next point in steps of half a cell
        const a = c[n], b = c[n + 1] ?? a;
        const steps = Math.max(1, Math.ceil(Math.max(Math.abs((b[0] - a[0]) / dlon), Math.abs((b[1] - a[1]) / dlat)) * 2));
        for (let s = 0; s <= steps; s++) {
          const q = cell([a[0] + ((b[0] - a[0]) * s) / steps, a[1] + ((b[1] - a[1]) * s) / steps]);
          if (q) on[q[1] * ni + q[0]] = 1;
        }
      }
    }
    // widened by r cells, in a circle (a square would reach 1.4 times as far at its corners)
    const wide = new Uint8Array(N);
    const reach = Array.from({ length: 2 * r + 1 }, (_, k) => Math.floor(Math.sqrt(r * r - (k - r) ** 2)));
    for (let j = 0; j < nj; j++) for (let i = 0; i < ni; i++) {
      if (!on[j * ni + i]) continue;
      for (let b = Math.max(0, j - r); b <= Math.min(nj - 1, j + r); b++) {
        const w = reach[b - j + r];
        wide.fill(1, b * ni + Math.max(0, i - w), b * ni + Math.min(ni - 1, i + w) + 1);
      }
    }
    for (let k = 0; k < N; k++) count[k] += wide[k];
  }
  const need = past.length;
  const km = (p, q) => Math.hypot((q[0] - p[0]) * 111.32 * Math.cos((p[1] * Math.PI) / 180), (q[1] - p[1]) * 111.32);
  const out = [];
  for (const f of today) {
    const c = f.geometry?.coordinates ?? [];
    let run = [];
    const flush = () => {
      let len = 0;
      for (let n = 1; n < run.length; n++) len += km(run[n - 1], run[n]);
      if (run.length >= 2 && len >= minKm) out.push({ type: "Feature", properties: { ...f.properties, days: need + 1, km: +len.toFixed(1) }, geometry: { type: "LineString", coordinates: run } });
      run = [];
    };
    for (const p of c) {
      const q = cell(p);
      if (q && count[q[1] * ni + q[0]] >= need) run.push(p); else flush();
    }
    flush();
  }
  return out;
}

/** The days a grib summary has a parameter on, nearest each of the `n - 1` days before `t` (within
 *  12 hours); null if any is missing (a line can't be said to have held without them). */
export function pastDayTimes(summary, param, t, n) {
  const times = (summary?.params ?? []).filter((p) => p.param === param).flatMap((p) => p.times ?? []).filter(Number.isFinite);
  const out = [];
  for (let k = 1; k < n; k++) {
    const want = t - k * 86400;
    let best = null;
    for (const x of times) if (Math.abs(x - want) <= 12 * 3600 && (best == null || Math.abs(x - want) < Math.abs(best - want))) best = x;
    if (best == null) return null;
    out.push(best);
  }
  return out;
}

/** Days the water is followed back for the front lines (gribdl's `fronts_days:N`). */
export const FRONTS_DAYS = [3, 5, 10];
/** The parameters to send: the front lines carry how far back the water is followed. */
export function withFrontsDays(model, params, days) {
  const p = (params ?? []).filter((x) => !String(x).startsWith("fronts_days:"));
  return model === "cmems_phy" && p.includes("fronts") ? [...p, `fronts_days:${FRONTS_DAYS.includes(days) ? days : 5}`] : p;
}

/**
 * Lines with the parts over land taken out: `land` is a grid from chart_land_grid ({ lon0, lat0, dlon,
 * dlat, ni, nj, land: "0101…" rows south to north }). A line is cut where a point, or the middle of
 * the step to the next, is on land; pieces of one point are dropped. Properties are kept.
 */
export function cutOnLand(features, land) {
  if (!land?.land || !(land.ni > 0 && land.nj > 0)) return features;
  const { lon0, lat0, dlon, dlat, ni, nj } = land, cells = land.land;
  const onLand = (p) => {
    let x = (p[0] - lon0) / dlon;
    // a line east of 180° against a grid west of it (or the other way)
    if (x < 0 || x >= ni) x = (p[0] + (p[0] < lon0 ? 360 : -360) - lon0) / dlon;
    const i = Math.floor(x), j = Math.floor((p[1] - lat0) / dlat);
    return i >= 0 && i < ni && j >= 0 && j < nj && cells.charCodeAt(j * ni + i) === 49;
  };
  const out = [];
  for (const f of features) {
    const c = f.geometry?.coordinates ?? [];
    let run = [];
    const flush = () => { if (run.length >= 2) out.push({ ...f, geometry: { type: "LineString", coordinates: run } }); run = []; };
    for (let n = 0; n < c.length; n++) {
      if (onLand(c[n])) { flush(); continue; }
      if (run.length) {
        const a = run.at(-1), mid = [(a[0] + c[n][0]) / 2, (a[1] + c[n][1]) / 2];
        if (onLand(mid)) flush();
      }
      run.push(c[n]);
    }
    flush();
  }
  return out;
}

/** The weakest lines that count when marking lines that held, whatever the Sensitivity: front lines
 *  from moderate up (0.15 a day), temperature breaks from Normal up. */
export const HELD_RIDGE_SENS = [0.15, 0.2];

/** How long a line must have held to be marked: off (0) or days, today included. */
export const HELD_DAYS = [0, 2, 3, 4, 5, 7];

/** Front-line (currents) strength in words, for read-outs: the FTLE per day. */
export function ftleStrength(v) {
  if (typeof v !== "number" || !(v >= 0)) return null;
  return v >= 0.3 ? "strong" : v >= 0.15 ? "moderate" : v >= 0.08 ? "weak" : "none";
}

/** Front-line widths on the chart, px: weak, moderate, strong. */
export const RIDGE_WIDTHS = [1.2, 2.8, 5];

/** Front-line (currents) sensitivity: [weak, strong] per day, as BREAK_SENS. */
export const RIDGE_SENS = { strong: [0.2, 0.3], normal: [0.12, 0.2], sensitive: [0.07, 0.12] };

for (const [k, pal] of Object.entries(TAILORED)) if (LAYERS[k]) LAYERS[k].pal = pal;

// Display settings (per viewer)
const WX_DEFAULTS = { density: 5, size: 1.0, shading: "2", opacity: 0.45,
  // the shading as a picture (shadeCells: the older grid of polygons, for comparing); shadeBlend: smooth between grid points
  shadeCells: false, shadeBlend: false, land: "land", layer: "wind", arrows: true, waveArrows: true, currArrows: true, currFlow: false, isobars: false,
  // isobar interval (hPa), and whether to widen it when zoomed out
  isoStep: 4, isoAuto: true,
  // contours over sea temperature and salinity (fronts)
  isotherms: true,
  // contour interval for the ocean layers: "auto" (about ten lines over the band, else over what is in
  // view) or a number in the layer's unit
  contourStep: "auto",
  // sea colours (SEA_STYLES), the sea layers' own shading strength (weather keeps `opacity`),
  // and the chart's depth contours drawn over a shaded sea layer (200 m, the shelf break, heavier)
  seaStyle: SEA_STYLE_DEFAULT, seaStyleBy: {}, seaOpacity: 0.9, depthLines: true,
  // chlorophyll hidden where the chart's depth areas are shallower than 50 m: closer in, the seabed
  // and river water colour the satellite reading
  chlCut: true,
  // sea layers: blended between grid points (weather keeps shadeBlend), relief shading 0–1 (lit from the
  // NW), colours spread so each covers about as much of the water in view, temperature-break sensitivity
  seaBlend: true, seaRelief: 0.5, seaEqualise: false, breakSens: "normal",
  // how bright the true colour is drawn (0–1)
  tcBright: TRUE_COLOUR_BRIGHT,
  // relief on the weather layers (pressure reads as hills and hollows)
  wxRelief: 0.3,
  // per sea layer: { lo, tg, hi } (see seaScale)
  seaFilter: {},
  // loaded GRIBs left out of the agreement displays
  cmpOff: [],
  // finer loaded GRIBs drawn over the shown one where they cover (a detailed small area over a big
  // coarse one); the coarser file fills in round them
  layered: true,
  // which loaded GRIB feeds each layer or overlay when the choice is not the shown one: { key: path }
  src: {},
  // highlight sea temperature fronts (where the temperature changes fastest)
  breaks: false,
  // front lines from the currents (the crests of the "fronts" layer), over whatever is shaded
  ridges: false,
  // lines that held: mark the front lines and breaks found on each of the last N days (0: off)
  heldDays: 4,
  // eddy outlines, their tracks and labels (from a file with eddies)
  eddies: false,
  // the depth (m) shown for the layers at depth when a file has a depth stack
  depth: 50,
  // all weather layers hidden from the chart (the toolbar button)
  hidden: false };
const DENSITY_POINTS = [80, 150, 300, 500, 900, 1400, 2200, 3500, 6000, 1e9];
const WX_VIEWS = "racenav.wx.views";
/** Weather is drawn in Planning and Environment unless hidden there; in Navigation only once it has been switched on there. */
export const weatherVisibleInView = (view, hidden, shownInNav = false) => (view === "nav" ? shownInNav === true : !hidden);
/** Whether a layer is coloured and limited by its filter: the ocean layers always, the weather layers once theirs has been set. */
export const filterInUse = (layer, filter) => !!filter && filterable(layer) && (!!layer.auto || !!filter.set);
/** Which ends of a filter hide values: only the ends that were set (an older filter without the marks: both). */
export const filterBounds = (filter) => ({ lo: filter.loSet ?? !!filter.set, hi: filter.hiSet ?? !!filter.set });
/** How much of the shading's opacity is kept outside the highlight band. */
export const BAND_FADE = 1; // outside the band at full strength (Chris, 22 Nov): its colours do the work
/** The band of a filter, [from, to], or null when none is set. */
export const filterBand = (filter) => (filter && Number.isFinite(filter.blo) && Number.isFinite(filter.bhi) && filter.bhi > filter.blo ? [filter.blo, filter.bhi] : null);
/** Where a new band starts: the middle half of the shown range. */
export const bandDefault = (filter) => { const w = filter.hi - filter.lo; return [+(filter.lo + w * 0.25).toFixed(6), +(filter.lo + w * 0.75).toFixed(6)]; };
/** fill-opacity for the shading: inside the band, and outside it faded by BAND_FADE (1: not faded). */
export function bandOpacity(filter, opacity) {
  const band = filterBand(filter);
  if (!band || BAND_FADE >= 1) return opacity;
  return ["case", ["all", [">=", ["get", "v"], band[0]], ["<=", ["get", "v"], band[1]]], opacity, +(opacity * BAND_FADE).toFixed(3)];
}
function loadWx() {
  try { return { ...WX_DEFAULTS, ...JSON.parse(localStorage.getItem("racenav.wx") || "{}") }; } catch { return { ...WX_DEFAULTS }; }
}
function loadWxViews() {
  try {
    const saved = JSON.parse(localStorage.getItem(WX_VIEWS) || "{}");
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) throw new Error("Invalid weather view settings");
    return saved;
  } catch (error) {
    console.error("Could not read weather settings by view:", error);
    return {};
  }
}

/** Colour of a value on a scale (linear between stops); the wind palette by default. */
function paletteAt(kn, scale = PALETTE) {
  if (kn <= scale[0][0]) return scale[0][1];
  for (let i = 1; i < scale.length; i++) {
    const [k1, c1] = scale[i - 1], [k2, c2] = scale[i];
    if (kn <= k2) {
      const f = Math.max(0, (kn - k1) / (k2 - k1));
      const a = [1, 3, 5].map((o) => parseInt(c1.slice(o, o + 2), 16));
      const b = [1, 3, 5].map((o) => parseInt(c2.slice(o, o + 2), 16));
      return "#" + a.map((v, j) => Math.round(v + (b[j] - v) * f).toString(16).padStart(2, "0")).join("");
    }
  }
  return scale.at(-1)[1];
}

/** fill-color expression: smooth, or bands (of `mode` knots for wind; between the scale's stops otherwise). */
function shadingExpression(mode, layer = LAYERS.wind) {
  const scale = layer.scale;
  if (mode === "smooth") return ["interpolate", ["linear"], ["get", "v"], ...scale.flat()];
  if (layer.knots) {
    const step = Number(mode);
    const expr = ["step", ["get", "v"], paletteAt(step / 2)];
    for (let k = step; k <= 50; k += step) expr.push(k, paletteAt(k + step / 2));
    return expr;
  }
  const expr = ["step", ["get", "v"], scale[0][1]];
  for (let i = 1; i < scale.length; i++) expr.push(scale[i][0], paletteAt((scale[i][0] + (scale[i + 1]?.[0] ?? scale[i][0] * 1.2)) / 2, scale));
  return expr;
}

/** Matching chart colours and colour-bar stops for a filtered layer. `sea` (a fishing style for
 *  a sea layer, see seaStyleFor): { palette, step } — its ramp, in flat steps of `step` if given. */
/** A heatwave category in words: "No heatwave", "Heatwave: strong (category 2)". */
export function mhwText(c) {
  const k = Math.round(c);
  const cat = MHW_CATS.find(([v]) => v === k);
  return cat ? `Heatwave: ${cat[2].toLowerCase()} (category ${k})` : "No heatwave";
}

/** When a reading in a "newest clear reading" picture was seen (epoch s), short: "today",
 *  "yesterday", else the day and how many days ago ("12 Dec, 2 d ago"). */
export function seenWhen(t, now = Date.now() / 1000) {
  const day = (x) => Math.floor((x + new Date(x * 1000).getTimezoneOffset() * -60) / 86400);
  const d = day(now) - day(t);
  if (d <= 0) return "today";
  if (d === 1) return "yesterday";
  return `${new Date(t * 1000).toLocaleDateString(undefined, { day: "numeric", month: "short" })}, ${d} d ago`;
}

export function filterColourStyle(layer, filter, mode, sea = null) {
  if (sea?.palette && layer.ocean) {
    const scale = fishingScale(filter, sea.palette, sea.quant ?? null);
    const band = filterBand(filter) ?? [];
    const stepped = sea.step > 0 ? steppedStyle(scale, sea.step, band) : sea.edges ? steppedStyle(scale, 0, [...sea.edges, ...band]) : null;
    return stepped ?? { expression: ["interpolate", ["linear"], ["get", "v"], ...scale.flat()], stops: scale };
  }
  const scale = seaScale(filter);
  if (mode === "smooth" || layer.auto) {
    return { expression: ["interpolate", ["linear"], ["get", "v"], ...scale.flat()], stops: scale };
  }
  const lo = scale[0][0], hi = scale.at(-1)[0];
  const boundaries = [];
  if (layer.knots) {
    const step = Number(mode);
    for (let k = Math.floor(lo / step) + 1; k * step < hi; k++) boundaries.push(k * step);
    if (Number.isFinite(filter.tg) && filter.tg > lo && filter.tg < hi) boundaries.push(filter.tg);
    boundaries.sort((a, b) => a - b);
  } else {
    boundaries.push(...scale.slice(1, -1).map(([v]) => v));
  }
  const edges = [lo, ...new Set(boundaries), hi];
  const colours = edges.slice(1).map((edge, i) => paletteAt((edges[i] + edge) / 2, scale));
  const expression = ["step", ["get", "v"], colours[0]];
  const stops = [[lo, colours[0]]];
  for (let i = 1; i < edges.length - 1; i++) {
    expression.push(edges[i], colours[i]);
    stops.push([edges[i], colours[i - 1]], [edges[i], colours[i]]);
  }
  stops.push([hi, colours.at(-1)]);
  return { expression, stops };
}

/**
 * The colour style for a layer, as filterColourStyle takes it, or null (rainbow, or not a sea layer
 * with a tailored palette): { palette, line (the contours' colour on it), step (flat colours every
 * contour interval), edges (log layers: flat colours between the tidy contour values) }.
 */
export function seaStyleFor(layer, style, step) {
  const s = SEA_STYLES[seaStyleKey(style)];
  if (!layer?.ocean || !layer.pal || s.rainbow) return null;
  const palette = s.thermal && layer.pal === WARM ? THERMAL : layer.pal;
  const steps = s.step && !!layer.auto && !!layer.contour;
  return { palette, line: PAL_INFO.get(palette)?.line ?? "#ffffff",
    step: steps && !layer.log && step > 0 ? step : null, edges: steps && layer.log ? LOG_EDGES : null };
}

/** A layer with its fixed scale recoloured in a palette (the same values, the palette spread over
 *  them in order): for the sea layers without a range of their own (current, sea surface height, ice). */
export function recoloured(layer, palette) {
  const n = layer.scale.length, ramp = rampOver(0, 1, palette);
  return { ...layer, scale: layer.scale.map(([v], i) => [v, paletteAt(n > 1 ? i / (n - 1) : 0, ramp)]) };
}

/** The outer time span of all parameters in a loaded GRIB, not a guarantee of every field. */
export function forecastSpan(summary) {
  const times = (summary?.params ?? []).flatMap((p) => p.times ?? []).filter(Number.isFinite);
  return times.length ? [Math.min(...times), Math.max(...times)] : null;
}

/** Preserve exact forecast times even when different files use different time grids. */
export function sliderStepForTime(time, start, step) {
  return (time - start) % step === 0 ? step : "any";
}

export function weatherSelectionSummary({ visible, sources, layerInfo, layerOptions, overlayOptions, view = "" }) {
  // in Navigation weather is off until switched on there, whatever the other views show
  if (!visible) return view === "nav" ? "Weather is off in Navigation" : "Chart weather hidden";
  if (!sources.length) return "No GRIB loaded";
  const available = layerOptions.some((o) => o.key === layerInfo.key);
  const shading = layerInfo.off ? "No shading" : `${layerInfo.layer.label}${available ? "" : " (no data)"}`;
  const active = overlayOptions.filter((o) => o.on).map((o) => o.label);
  return `Selected: ${[shading, ...active].join(", ")}`;
}

/**
 * `layers.landTop`: first land fill layer (shading goes under it for "land on top");
 * `layers.coastTop`: first coastline layer (shading goes under it for "coastline on top");
 * `layers.top`: barbs go under this one.
 */
export function setupWeather(map, layers) {
  const beforeTop = layers.top;
  const shadingBefore = () => {
    // the online base map's land stands in for the bundled land, so the shading goes under it
    if (map.getLayer("osm") && map.getLayoutProperty("osm", "visibility") === "visible") return "osm";
    return wx.land === "coast" ? layers.coastTop : layers.landTop;
  };
  const $ = (id) => document.getElementById(id);
  const loaded = new Map(); // path -> summary
  const eddyTracks = new Map(); // path -> its eddy tracks (grib_eddy_tracks), asked once per load
  let display = null; // path shown on the chart
  let times = [];
  let timeStep = 3600;
  let t = 0;
  let playing = null;
  let cursor = null; // [lon, lat]
  let weatherView = ["nav", "plan", "env"].includes(document.documentElement.dataset.view) ? document.documentElement.dataset.view : "nav";
  // Environment: show the latest past analysis (satellite sea temperature and the like) when the chart time is
  // later than it. On to begin with in the Fishing use, where those layers are the point; the tick is remembered.
  const pastDefault = () => wx.pastAnalysis ?? document.documentElement.dataset.use === "fish";
  let allowPastAnalysis = false;
  // a GRIB call that failed while drawing: said in the panel, not swallowed (the chart would just be blank)
  let drawError = null;
  const failed = (e) => { drawError = String(e?.message ?? e); console.error("GRIB call failed:", e); return null; };
  function showDrawError() {
    const el = $("side-wx-error");
    if (!el) return;
    el.hidden = !drawError;
    el.textContent = drawError ? `Weather could not be drawn: ${drawError}` : "";
  }
  const savedViews = loadWxViews();
  const wx = { ...loadWx(), ...structuredClone(savedViews[weatherView] ?? {}) };
  const viewStates = new Map();
  const timeListeners = [];
  const loadedListeners = [];
  const changeListeners = [];
  const changed = () => { for (const fn of changeListeners) fn(); };
  const pointListeners = [];
  // a forecast chosen in the Verify dock: { t, path, name, lead } (enables the forecast error layers)
  let verifyTarget = null;

  map.addSource("wx-cells", { type: "geojson", data: fc([]) });
  map.addSource("wx-barbs", { type: "geojson", data: fc([]) });
  let seaStep = null; // the contour interval in view (the fishing styles' colour steps)
  // whether a sea layer's shading is drawn now (set by draw): the depth contours and the 50 m cut go with it
  let seaShaded = false;
  const setSeaShaded = (on) => {
    if (on === seaShaded) return;
    seaShaded = on;
    styleSeaLines(weatherVisibleInView(weatherView, wx.hidden, wx.navShow));
  };
  /** Sea layers have their own shading strength (strong, so the colours read true); weather keeps `opacity`. */
  const seaShown = () => !!(LAYERS[wx.layer] ?? LAYERS.wind).ocean;
  const opacityNow = () => (seaShown() ? wx.seaOpacity ?? WX_DEFAULTS.seaOpacity : wx.opacity);
  /** The fishing style for the shown layer (null: rainbow, or not a sea layer it applies to). */
  /** The colour style chosen for a sea layer (each keeps its own; the older single choice is the default). */
  const styleOf = (key = wx.layer) => seaStyleKey(wx.seaStyleBy?.[key] ?? wx.seaStyle);
  /** The shown layer as it is coloured: a sea layer without a range of its own has its fixed scale in its tailored palette. */
  const shownLayer = (lay = LAYERS[wx.layer] ?? LAYERS.wind) => {
    const o = seaStyleFor(lay, styleOf(), null);
    return o && !lay.auto ? recoloured(lay, o.palette) : lay;
  };
  /** Relief strength for the shown layer: sea layers and weather layers each have their own; none on the comparisons. */
  const reliefNow = (lay = LAYERS[wx.layer] ?? LAYERS.wind) => (lay.compare || lay.verify ? 0
    : lay.ocean ? wx.seaRelief ?? WX_DEFAULTS.seaRelief : wx.wxRelief ?? WX_DEFAULTS.wxRelief);
  const seaOpts = (lay = LAYERS[wx.layer] ?? LAYERS.wind) => {
    const o = seaStyleFor(lay, styleOf(), seaStep);
    return o && wx.seaEqualise && seaQuant ? { ...o, quant: seaQuant } : o;
  };
  /** Blending between grid points: sea layers have their own (on to begin with: fine satellite grids
   *  read as water, and the colour steps follow the contours), weather keeps shadeBlend. */
  const blendNow = () => (seaShown() ? wx.seaBlend ?? WX_DEFAULTS.seaBlend : !!wx.shadeBlend);
  let seaQuant = null; // equalised colours: the values in view at even shares of the water (see equalStops)
  let shadeImgBlend = null;
  let shadeImg = null; // the shading picture (made below, after the cells layer it goes under)
  const moveShading = () => {
    map.moveLayer("wx-cells", shadingBefore());
    const pics = shadeImg?.ids() ?? [];
    for (const id of pics) if (map.getLayer(id)) map.moveLayer(id, "wx-cells");
    if (map.getLayer("wx-backdrop")) map.moveLayer("wx-backdrop", pics.length ? pics[0] : "wx-cells");
    // depth contours straight over the shading, still under the land
    for (const id of ["wx-shallow", "wx-depcnt", "wx-depcnt-lbl"]) if (map.getLayer(id)) map.moveLayer(id, shadingBefore());
  };
  map.addLayer({
    id: "wx-cells", type: "fill", source: "wx-cells",
    paint: { "fill-color": shadingExpression(wx.shading === "off" ? "2" : wx.shading, LAYERS[wx.layer] ?? LAYERS.wind), "fill-opacity": wx.opacity, "fill-antialias": false },
    layout: { visibility: weatherVisibleInView(weatherView, wx.hidden, wx.navShow) && wx.shading !== "off" ? "visible" : "none" },
  }, shadingBefore());
  // Environment: a plain backdrop straight under the shading, so depth tints and bathymetry do not show
  // through it and shift its colours. Only while a layer is shaded there; the coast, marks and everything
  // drawn above the shading stay.
  map.addLayer({ id: "wx-backdrop", type: "background", paint: { "background-color": "#e3e9ed" }, layout: { visibility: "none" } }, "wx-cells");
  // the shading as one picture (wxshade.js), between the backdrop and the older polygon cells
  shadeImg = createShadeLayer(map, "wx-shade", "wx-cells", { smooth: blendNow(), visible: false });
  shadeImgBlend = blendNow();
  let cellsDrawn = false; // the polygon source holds something (emptied once when the picture takes over)
  window.addEventListener("webmap-changed", () => moveShading());
  // isobars and wave-direction arrows
  map.addSource("wx-isobars", { type: "geojson", data: fc([]) });
  map.addSource("wx-wavedir", { type: "geojson", data: fc([]) });
  map.addLayer({ id: "wx-isobars", type: "line", source: "wx-isobars",
    paint: { "line-color": "#3d4f5c", "line-width": ["case", ["==", ["%", ["get", "hpa"], 8], 0], 1.6, 0.9], "line-opacity": 0.85 } }, beforeTop);
  map.addLayer({ id: "wx-isobar-labels", type: "symbol", source: "wx-isobars", filter: ["==", ["geometry-type"], "Point"],
    layout: { "icon-image": ["concat", "lbl:", ["to-string", ["get", "hpa"]]], "icon-allow-overlap": false, "icon-size": 0.85 } }, beforeTop);
  // isotherms (and salinity contours) over the ocean layers: fronts show as bunched lines
  map.addSource("wx-isotherms", { type: "geojson", data: fc([]) });
  map.addLayer({ id: "wx-isotherms", type: "line", source: "wx-isotherms",
    paint: { "line-color": "#1d2a33", "line-width": ["case", ["==", ["get", "target"], 1], 2.6, 0.8], "line-opacity": ["case", ["==", ["get", "target"], 1], 0.95, 0.65] } }, beforeTop);
  map.addLayer({ id: "wx-isotherm-labels", type: "symbol", source: "wx-isotherms", filter: ["==", ["geometry-type"], "Point"],
    layout: { "icon-image": ["concat", "lbl:", ["to-string", ["get", "hpa"]]], "icon-allow-overlap": false, "icon-size": 0.75 } }, beforeTop);
  // fishing styles: the labels along each line (repeated, kept upright), on every line when there
  // are few, else on the heavier lines and the target
  map.addLayer({ id: "wx-isotherm-along", type: "symbol", source: "wx-isotherms",
    filter: ["all", ["==", ["geometry-type"], "LineString"], ["==", ["get", "lab"], 1]],
    layout: { visibility: "none", "symbol-placement": "line", "symbol-spacing": 280, "icon-rotation-alignment": "viewport",
              "icon-image": ["concat", "lbl:", ["get", "t"]], "icon-allow-overlap": false, "icon-padding": 2, "icon-size": 0.72 } }, beforeTop);
  // the chart's depth contours over a shaded sea layer (they are otherwise under the shading):
  // where a front meets the shelf break or a canyon is where fish gather
  const hasChart = !!map.getSource("chart");
  if (hasChart) {
    // chlorophyll cut inside 50 m: the chart's depth areas whose deeper limit is 50 m or less, in the
    // grey of "no reading", over the shading and under the depth contours and land
    map.addLayer({ id: "wx-shallow", type: "fill", source: "chart", "source-layer": "depare", layout: { visibility: "none" },
      // only depth areas that chart a depth: never the chart's land, unsurveyed areas, lakes or gaps,
      // which carry no depth (a missing one read as 0 m would grey the whole sea)
      filter: ["all", ["has", "drval1"], ["!", ["has", "land"]], ["!", ["has", "uns"]], ["!", ["has", "lake"]], ["!", ["has", "gap"]],
        ["<=", ["to-number", ["coalesce", ["get", "drval2"], ["+", ["to-number", ["get", "drval1"], 0], 0.01]], 0], CHL_CUT_DEPTH]],
      paint: { "fill-color": "#b9c1c7", "fill-antialias": false } });
    const deep = ["coalesce", ["to-number", ["get", "valdco"]], -1];
    map.addLayer({ id: "wx-depcnt", type: "line", source: "chart", "source-layer": "depcnt", layout: { visibility: "none" },
      paint: { "line-color": "#22313b",
        "line-width": ["case", ["==", deep, 200], 1.6, ["in", deep, ["literal", [500, 1000, 2000]]], 1.0, 0.55],
        "line-opacity": ["case", ["==", deep, 200], 0.9, ["in", deep, ["literal", [500, 1000, 2000]]], 0.7, 0.45] } });
    map.addLayer({ id: "wx-depcnt-lbl", type: "symbol", source: "chart", "source-layer": "depcnt",
      filter: ["in", ["coalesce", ["to-number", ["get", "valdco"]], -1], ["literal", [50, 100, 200, 500, 1000, 2000]]],
      layout: { visibility: "none", "symbol-placement": "line", "symbol-spacing": 360, "icon-rotation-alignment": "viewport",
                "icon-image": ["concat", "cl:", ["to-string", ["get", "valdco"]]], "icon-allow-overlap": false, "icon-padding": 2 } });
    moveShading();
  }
  if (!map.hasImage("wave-arrow")) map.addImage("wave-arrow", waveArrow(), { pixelRatio: 2 });
  // temperature breaks as lines (frontLines), wider for a sharper break, on a dark casing
  map.addSource("wx-breaks", { type: "geojson", data: fc([]) });
  const breakWidth = ["interpolate", ["linear"], ["get", "g"], 0.01, 1.2, 0.05, 2.2, 0.15, 3.6];
  map.addLayer({ id: "wx-breaks-case", type: "line", source: "wx-breaks", layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#0b1a26", "line-opacity": 0.55, "line-width": ["+", breakWidth, 2] } }, beforeTop);
  map.addLayer({ id: "wx-breaks", type: "line", source: "wx-breaks", layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#00d8ff", "line-width": breakWidth } }, beforeTop);
  // front lines from the currents (ridgeLines on the FTLE): dark purple on a white casing, wider for a stronger line
  map.addSource("wx-ridges", { type: "geojson", data: fc([]) });
  // three clear widths, one per strength (weak, moderate, strong: as the read-out says), weak a little faint
  const ridgeWidth = ["match", ["get", "cls"], 3, RIDGE_WIDTHS[2], 2, RIDGE_WIDTHS[1], RIDGE_WIDTHS[0]];
  const ridgeOpacity = ["match", ["get", "cls"], 1, 0.7, 1];
  map.addLayer({ id: "wx-ridges-case", type: "line", source: "wx-ridges", layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#ffffff", "line-opacity": ["*", 0.7, ridgeOpacity], "line-width": ["+", ridgeWidth, 2] } }, beforeTop);
  map.addLayer({ id: "wx-ridges", type: "line", source: "wx-ridges", layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#3b0a57", "line-opacity": ridgeOpacity, "line-width": ridgeWidth } }, beforeTop);
  // lines that held over the last days: magenta (from the currents) and black (temperature), on a white casing
  map.addSource("wx-held", { type: "geojson", data: fc([]) });
  // front lines keep their strength's width (a touch wider than unheld); breaks a fixed width
  const heldWidth = ["case", ["==", ["get", "kind"], "break"], 3.8, ["+", ridgeWidth, 0.8]];
  map.addLayer({ id: "wx-held-case", type: "line", source: "wx-held", layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#ffffff", "line-opacity": 0.85, "line-width": ["+", heldWidth, 3] } }, beforeTop);
  map.addLayer({ id: "wx-held", type: "line", source: "wx-held", layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": ["case", ["==", ["get", "kind"], "break"], "#111111", "#e000e0"], "line-width": heldWidth } }, beforeTop);
  // eddies: outlines (red warm core, blue cold core) on a white edge, their tracks dashed, a label at the centre
  map.addSource("wx-eddies", { type: "geojson", data: fc([]) });
  map.addSource("wx-eddy-tracks", { type: "geojson", data: fc([]) });
  map.addSource("wx-eddy-labels", { type: "geojson", data: fc([]) });
  const eddyColour = ["case", [">", ["get", "sign"], 0], "#c0392b", "#1f5fa8"];
  map.addLayer({ id: "wx-eddies-case", type: "line", source: "wx-eddies", layout: { "line-join": "round" },
    paint: { "line-color": "#ffffff", "line-opacity": 0.75, "line-width": 4 } }, beforeTop);
  map.addLayer({ id: "wx-eddies", type: "line", source: "wx-eddies", layout: { "line-join": "round" },
    paint: { "line-color": eddyColour, "line-width": 2 } }, beforeTop);
  map.addLayer({ id: "wx-eddy-tracks", type: "line", source: "wx-eddy-tracks", layout: { "line-join": "round", "line-cap": "round" },
    paint: { "line-color": eddyColour, "line-width": 1.5, "line-opacity": 0.8, "line-dasharray": [2, 2] } }, beforeTop);
  map.addLayer({ id: "wx-eddy-labels", type: "symbol", source: "wx-eddy-labels",
    // drawn as label pictures ("lbl:…", see library.js labelImage): the map has no font glyphs offline
    layout: { "icon-image": ["concat", "lbl:", ["get", "text"]], "icon-allow-overlap": false, "icon-size": 0.72, "icon-offset": [0, -22] } }, beforeTop);
  // animated current flow: particles on a canvas over the chart (flow.js)
  const flow = createFlow(map);
  map.addSource("wx-currdir", { type: "geojson", data: fc([]) });
  if (!map.hasImage("current-arrow")) map.addImage("current-arrow", waveArrow("#1e7bff"), { pixelRatio: 2 });
  map.addLayer({ id: "wx-currdir", type: "symbol", source: "wx-currdir",
    layout: { "icon-image": "current-arrow", "icon-rotate": ["get", "dir"], "icon-rotation-alignment": "map",
              "icon-allow-overlap": true, "icon-ignore-placement": true, "icon-size": ["*", wx.size, ["get", "s"]] } }, beforeTop);
  map.addLayer({ id: "wx-wavedir", type: "symbol", source: "wx-wavedir",
    layout: { "icon-image": "wave-arrow", "icon-rotate": ["get", "dir"], "icon-rotation-alignment": "map",
              "icon-allow-overlap": true, "icon-ignore-placement": true, "icon-size": wx.size } }, beforeTop);
  map.addLayer({
    id: "wx-barbs", type: "symbol", source: "wx-barbs",
    layout: {
      "icon-image": ["get", "icon"], "icon-rotate": ["get", "twd"], "icon-rotation-alignment": "map",
      "icon-anchor": "bottom", "icon-allow-overlap": true, "icon-ignore-placement": true, "icon-size": wx.size,
    },
  }, beforeTop);

  // ---------- files ----------------------------------------------------------
  const fileSelect = $("wx-files"), fileButton = $("wx-load");
  let loadingPath = null;
  let unloadingPath = null;
  function fileMessage(text) {
    $("wx-where").textContent = text;
  }
  function syncFileSelection() {
    fileButton.disabled = !!loadingPath || !!unloadingPath || !fileSelect.value;
    for (const button of $("wx-loaded").querySelectorAll(".wx-unload")) button.disabled = !!loadingPath || !!unloadingPath;
  }
  fileSelect.addEventListener("change", syncFileSelection);
  fileButton.disabled = true;
  async function refreshFiles(report = false) {
    let files;
    try {
      files = await invoke("grib_files");
    } catch (e) {
      const message = `Could not list GRIB files: ${e}`;
      alertLine(message);
      fileMessage(message);
      return;
    }
    const selected = fileSelect.value;
    fileSelect.innerHTML = "";
    if (!files.length) fileSelect.append(new Option("No GRIB files found", ""));
    for (const f of files) {
      const mb = f.size ? `${(f.size / 1e6).toFixed(f.size < 1e7 ? 1 : 0)} MB` : "";
      const fetched = f.mtime ? `fetched ${fmtLocal(f.mtime)}` : "";
      const desc = f.info ? f.info.label : f.file;
      const opt = new Option(`${f.loaded ? "✓ " : ""}${desc} · ${fetched} · ${mb}`, f.path);
      opt.title = `${f.file}\n${f.dir}`;
      fileSelect.append(opt);
    }
    if (files.some((f) => f.path === selected)) fileSelect.value = selected;
    syncFileSelection();
    if (report && !loadingPath) fileMessage(files.length ? `Found ${files.length} GRIB ${files.length === 1 ? "file" : "files"}.` : "No GRIB files found in the GRIB folders.");
  }

  // Loading progress (the Rust side reports while it reads and decodes).
  const prog = $("wx-progress");
  function showProgress(pc, stage) {
    prog.hidden = false;
    prog.querySelector(".bar").style.width = `${pc}%`;
    prog.querySelector("span").textContent = `${stage === "reading" ? "Reading" : stage === "indexing" ? "Indexing" : "Decoding"} … ${pc} %`;
    fileMessage(`${prog.querySelector("span").textContent} · ${loadingPath}`);
  }
  listen("grib-progress", ({ payload }) => { if (payload.path === loadingPath) showProgress(payload.percent, payload.stage); }).catch(() => {});

  async function load(path) {
    if (!path || loadingPath || unloadingPath) {
      const message = loadingPath || unloadingPath ? "A GRIB operation is already in progress." : "Select a GRIB file to load.";
      alertLine(message);
      fileMessage(message);
      throw new Error(message);
    }
    loadingPath = path;
    syncFileSelection();
    $("wx-load").textContent = "…";
    showProgress(0, "reading");
    const t0 = performance.now();
    try {
      const s = await invoke("grib_load", { path });
      loaded.set(path, s);
      eddyTracks.delete(path);
      if (!display) display = path;
      // an ocean file: show it (sea temperature first) under whatever weather is shown
      const ps = paramsOf(s);
      const oceanKey = ["skin", "sst", "chl", "subt", "sss", "current", "ice", "mld", "phyc", "mhw", "ssta", "bottomt"].find((k) => ps.has(LAYERS[k].params[0]));
      if (oceanKey && !LAYERS[wx.layer]?.ocean) {
        wx.layer = oceanKey;
        if (wx.shading === "off") wx.shading = "smooth";
        saveWx();
        applyLayer();
      }
      renderLoaded();
      setTimes();
      const message = `Loaded ${s.name} in ${((performance.now() - t0) / 1000).toFixed(1)} s`;
      alertLine(message);
      fileMessage(message);
      await refreshFiles();
    } catch (e) {
      const message = `Could not read GRIB: ${e}`;
      alertLine(message);
      fileMessage(message);
      throw e;
    } finally {
      loadingPath = null;
      prog.hidden = true;
      $("wx-load").textContent = "Load";
      syncFileSelection();
    }
  }

  function alertLine(msg) {
    $("wx-where").textContent = msg;
  }

  function renderLoaded() {
    const box = $("wx-loaded");
    box.innerHTML = "";
    if (loaded.size) {
      // what the two columns of buttons are for
      const head = document.createElement("div");
      head.className = "run run-head";
      head.innerHTML = `<span>Show</span><span class="grow"></span><span${loaded.size < 2 ? " hidden" : ""}>Compare</span><span class="pad"></span>`;
      box.append(head);
    }
    for (const [path, s] of loaded) {
      const row = document.createElement("div");
      row.className = "run";
      const wind = s.params.find((p) => p.param === "WindU") ?? s.params.find((p) => p.times?.length);
      const span = wind ? `${fmt(wind.times[0], true)} → ${fmt(wind.times.at(-1), true)}` : "no data";
      row.innerHTML = `<input type="radio" name="wx-show" title="Show this GRIB on the chart"><label></label>` +
        `<input type="checkbox" class="cmp" title="Include in the agreement displays (Layer › Agreement of the loaded GRIBs)"><button class="wx-unload" title="Unload">×</button>`;
      const [radio, label, cmp, x] = row.children;
      radio.setAttribute("aria-label", `Show ${s.name}`);
      cmp.setAttribute("aria-label", `Include ${s.name} in agreement displays`);
      x.setAttribute("aria-label", `Unload ${s.name}`);
      cmp.hidden = loaded.size < 2;
      cmp.checked = !wx.cmpOff.includes(path);
      cmp.onchange = () => {
        wx.cmpOff = cmp.checked ? wx.cmpOff.filter((p) => p !== path) : [...wx.cmpOff, path];
        saveWx();
        renderLayers();
        draw();
        changed();
      };
      radio.checked = path === display;
      label.textContent = s.name;
      // the times it covers under the name: what tells two runs apart
      const covers = document.createElement("small");
      covers.textContent = span;
      label.append(covers);
      label.title = `${path}\n${span}`;
      radio.onchange = () => showGrib(path);
      label.onclick = () => showGrib(path);
      x.disabled = !!loadingPath || !!unloadingPath;
      x.onclick = () => unload(path);
      box.append(row);
    }
    // a wind GRIB and a wave GRIB of the same run: offer to put them in one file
    const has = (s, p) => s.params.some((x) => x.param === p);
    const winds = [...loaded].filter(([, s]) => has(s, "WindU") && !has(s, "WaveHeight"));
    const waves = [...loaded].filter(([, s]) => has(s, "WaveHeight") && !has(s, "WindU"));
    for (const [wp, ws] of winds) {
      const match = waves.find(([, vs]) => vs.ref_time === ws.ref_time);
      if (!match) continue;
      const [vp, vs] = match;
      const row = document.createElement("div");
      row.className = "wx-combine";
      row.innerHTML = `<span></span><button title="Write one file with the wind and the waves, load it and unload the two">Combine</button>`;
      row.firstChild.textContent = `${ws.name} and ${vs.name}: same run, wind and waves. Put them in one file?`;
      row.lastChild.onclick = () => combine(wp, vp);
      box.append(row);
    }
    syncMirrors();
    for (const fn of loadedListeners) fn();
  }

  async function unload(path, { quiet = false } = {}) {
    if (!loaded.has(path) || loadingPath || unloadingPath) {
      const message = loadingPath || unloadingPath ? "A GRIB operation is already in progress." : "Select a loaded GRIB to unload.";
      alertLine(message);
      fileMessage(message);
      return;
    }
    unloadingPath = path;
    syncFileSelection();
    const name = loaded.get(path).name;
    try {
      await invoke("grib_unload", { path });
      loaded.delete(path);
      const wasShown = display === path;
      if (wasShown) display = loaded.keys().next().value ?? null;
      renderLoaded();
      setTimes();
      if (wasShown) changed();
      if (!quiet) {
        const message = `Unloaded ${name}. The file remains on disk.`;
        alertLine(message);
        fileMessage(message);
      }
      await refreshFiles();
    } catch (e) {
      const message = `Could not unload GRIB: ${e}`;
      alertLine(message);
      fileMessage(message);
    } finally {
      unloadingPath = null;
      syncFileSelection();
    }
  }

  /** Combine a loaded wind GRIB and wave GRIB of the same run into one file, and load that instead. */
  async function combine(a, b) {
    try {
      alertLine("Combining wind and waves…");
      const path = await invoke("grib_combine", { a, b });
      await load(path);
      for (const p of [a, b]) { await invoke("grib_unload", { path: p }); loaded.delete(p); if (display === p) display = null; }
      renderLoaded();
      showGrib(path);
      await refreshFiles();
      alertLine(`Wind and waves are now in one file: ${path.split(/[\\/]/).pop()} (the two original files are kept).`);
    } catch (e) {
      alertLine(`Could not combine: ${e}`);
    }
  }

  /** Show this loaded GRIB on the chart (the time is kept when it is inside the new GRIB). */
  function showGrib(path) {
    if (!loaded.has(path)) return;
    display = path;
    // "Show" means this file: layers and overlays it has stop coming from another file chosen for them
    // earlier (an ocean layer kept its own file, so a second Copernicus area marked shown stayed hidden)
    let dropped = false;
    for (const key of Object.keys(wx.src)) {
      const src = wx.src[key];
      if (!src || src === path) continue;
      const l = LAYERS[key] ?? (key === "breaks" ? LAYERS.sst : null);
      const has = l ? hasLayer(path, l) : (OVERLAY_PARAMS[key] ?? []).some((n) => hasIn(path, n));
      if (has) { delete wx.src[key]; dropped = true; }
    }
    if (dropped) saveWx();
    for (const r of $("wx-loaded").querySelectorAll("input[type=radio]")) r.checked = false;
    const i = [...loaded.keys()].indexOf(path);
    const radio = $("wx-loaded").querySelectorAll("input[type=radio]")[i];
    if (radio) radio.checked = true;
    setTimes();
    syncMirrors();
    changed();
  }

  // ---------- time -------------------------------------------------------------
  const paramsOf = (s) => new Set(s.params.map((p) => (typeof p.param === "string" ? p.param : "")));
  /** The depths a loaded GRIB has a parameter at (empty if not at depths). */
  const depthsIn = (path, name) => loaded.get(path)?.params.find((p) => p.param === name)?.depths ?? [];
  /** A loaded GRIB has what a layer needs (a layer worked out from a depth stack needs three or more depths). */
  const hasLayer = (path, l) => !!path && loaded.has(path) && paramsOf(loaded.get(path)).has(l.params[0]) && (!l.stack || depthsIn(path, l.params[0]).length >= 3);
  /** Loaded GRIBs ticked for the agreement displays. */
  /** Two loaded GRIBs from the same model and run (areas of one download): only these are laid on top of each other. */
  const sameModelRun = (a, b) => !!a && !!b && !!a.model && a.model === b.model && a.ref_time === b.ref_time;
  const comparePaths = () => [...loaded.keys()].filter((p) => !wx.cmpOff.includes(p));
  /** Layers the shown GRIB has data for; agreement layers when two or more ticked GRIBs have the data. */
  function available(path = display) {
    const s = path && loaded.get(path);
    if (!s) return [];
    const has = paramsOf(s);
    const cmp = comparePaths().map((p) => paramsOf(loaded.get(p)));
    return Object.keys(LAYERS).filter((k) => {
      const l = LAYERS[k];
      if (l.compare) return cmp.filter((h) => l.params.some((p) => h.has(p))).length >= 2;
      if (l.verify) return !!verifyTarget && loaded.has(verifyTarget.path);
      if (l.ocean) return !!oceanPath(l);
      return l.params.some((p) => has.has(p));
    });
  }
  const hasIn = (path, name) => !!loaded.get(path)?.params.some((p) => p.param === name);
  const hasParam = (name) => hasIn(display, name);
  /** The GRIB feeding an overlay or layer: the one chosen for it in the Weather panel if still loaded, else the shown one. */
  const OVERLAY_PARAMS = { arrows: ["WindU", "WindSpeed"], waveArrows: ["WaveDir"], isobars: ["Mslp"] };
  // an overlay is drawn from the file chosen for it, else the shown GRIB, else any loaded file that has its data
  function srcOf(name) {
    if (wx.src[name] && loaded.has(wx.src[name])) return wx.src[name];
    const want = OVERLAY_PARAMS[name];
    if (!want) return display;
    const has = (p) => want.some((n) => hasIn(p, n));
    return has(display) ? display : [...loaded.keys()].reverse().find(has) ?? display;
  }
  const keyOf = (l) => Object.keys(LAYERS).find((k) => LAYERS[k] === l);
  /** The file an ocean layer comes from: the one chosen, else the shown GRIB if it has it, else the newest loaded one that does. */
  function oceanPath(l) {
    const has = (p) => hasLayer(p, l);
    if (has(wx.src[keyOf(l)])) return wx.src[keyOf(l)];
    if (has(display)) return display;
    return [...loaded.keys()].reverse().find(has) ?? null;
  }
  /** The file a shaded layer is read from. */
  const shadePath = (l) => (l.ocean ? oceanPath(l) ?? display : display);
  function renderLayers() {
    const av = available();
    if (av.length && !av.includes(wx.layer)) { wx.layer = av[0]; saveWx(); applyLayer(); }
    for (const sel of [...mirrors].filter((m) => m.isConnected).map((m) => m.querySelector(".layer"))) {
      if (!sel) continue;
      sel.innerHTML = "";
      const group = document.createElement("optgroup");
      group.label = "Agreement of the loaded GRIBs";
      const vgroup = document.createElement("optgroup");
      vgroup.label = verifyTarget ? `Verify ${verifyTarget.name} (+${Math.round(verifyTarget.lead)} h)` : "Verify: choose a forecast in the Verify dock";
      for (const [k, l] of Object.entries(LAYERS)) {
        const o = new Option(l.label, k);
        o.disabled = !av.includes(k);
        if (l.help) o.title = l.help;
        (l.compare ? group : l.verify ? vgroup : sel).append(o);
      }
      sel.append(group);
      sel.append(vgroup);
      sel.append(new Option("No shading", "none"));
      sel.value = wx.shading === "off" ? "none" : wx.layer;
    }
  }
  /** First and last time any parameter of a GRIB has data. */
  function spanOf(path) {
    return forecastSpan(loaded.get(path));
  }
  function syncPanel() {
    const span = display && spanOf(display);
    const coverage = $("side-wx-coverage");
    const outside = span && (t < span[0] || t > span[1]);
    coverage.textContent = span ? `${loaded.get(display)?.name ?? "Shown GRIB"}: ${fmt(span[0], true)} → ${fmt(span[1], true)}${outside ? " · Chart time outside this range" : ""}` : "No times for the shown GRIB.";
    coverage.classList.toggle("warn", !!outside);
    const slider = $("side-wx-time");
    slider.value = t;
    slider.disabled = !times.length;
    $("side-wx-when").textContent = times.length ? fmt(t) : "—";
    $("side-wx-source").textContent = display ? `Shown GRIB: ${loaded.get(display)?.name ?? display}` : "No GRIB loaded";
    // the summary of the folded "Loaded GRIBs": how many, and a warning colour when chart time is outside the shown one
    const gsum = document.querySelector("#side-wx-gribs .sp-wx-gribs-sum");
    if (gsum) gsum.textContent = loaded.size ? `· ${loaded.size}${display ? ` · ${loaded.get(display)?.name ?? ""}` : ""}` : "· none";
    document.getElementById("side-wx-gribs")?.classList.toggle("warn", !!outside);
    for (const id of ["side", "work"]) document.getElementById(id)?.classList.toggle("no-grib", !loaded.size); // nothing to step through, time or compare
    $("side-wx-start").disabled = !span;
    $("side-wx-end").disabled = !span;
    $("side-wx-now").disabled = !times.length;
    for (const id of ["side-wx-prev", "side-wx-play", "side-wx-next"]) $(id).disabled = !times.length;
    const play = $("side-wx-play");
    const playLabel = playing ? "Pause chart time" : "Play chart time";
    play.title = playLabel;
    play.setAttribute("aria-label", playLabel);
    play.querySelector("path").setAttribute("d", playing ? "M8 5v14M16 5v14" : "M7 5 19 12 7 19z");
    syncFileSelection();
  }
  function setTimes() {
    // the slider covers every loaded GRIB; what each has at the slider time is shown as it is found there
    const all = new Set();
    let step = Infinity;
    for (const s of loaded.values()) {
      for (const p of s.params) {
        const ts = p.times ?? [];
        for (const v of ts) all.add(v);
        for (let i = 1; i < ts.length; i++) step = Math.min(step, ts[i] - ts[i - 1]);
      }
    }
    times = [...all].sort((a, b) => a - b);
    renderLayers();
    const slider = $("side-wx-time");
    if (!times.length) {
      slider.min = slider.max = 0;
      t = 0;
      if (playing) {
        clearInterval(playing);
        playing = null;
      }
      draw();
      return;
    }
    if (!Number.isFinite(step)) step = 3600;
    slider.min = times[0];
    slider.max = times.at(-1);
    timeStep = Math.max(900, Math.min(step, 3600));
    if (t < times[0] || t > times.at(-1)) {
      const now = Math.floor(Date.now() / 1000);
      t = now >= times[0] && now <= times.at(-1) ? now - (now % 3600) : times[0];
    }
    slider.value = t;
    draw();
  }

  function setT(v) {
    if (!times.length) return;
    $("side-wx-time-status").textContent = "";
    const s = $("side-wx-time");
    // whole seconds: with its step at "any" the slider gives fractions, which the GRIB commands (whole seconds) refuse
    t = Math.round(Math.min(Number(s.max), Math.max(Number(s.min), v)));
    s.value = t;
    draw();
  }
  const stepBy = (n) => {
    $("side-wx-time-status").textContent = "";
    const s = $("side-wx-time");
    t = Math.round(Math.min(Number(s.max), Math.max(Number(s.min), t + n * timeStep)));
    s.value = t;
    draw();
  };
  function togglePlay() {
    if (playing) { clearInterval(playing); playing = null; }
    else {
      playing = setInterval(() => {
        const s = $("side-wx-time");
        if (t >= Number(s.max)) { t = Number(s.min) - timeStep; }
        stepBy(1);
      }, 700);
    }
    syncMirrors();
  }
  $("side-wx-time").oninput = (e) => setT(Number(e.target.value));
  $("side-wx-prev").onclick = () => stepBy(-1);
  $("side-wx-next").onclick = () => stepBy(1);
  $("side-wx-play").onclick = togglePlay;
  $("side-wx-start").onclick = () => { const span = spanOf(display); if (span) setT(span[0]); };
  $("side-wx-end").onclick = () => { const span = spanOf(display); if (span) setT(span[1]); };
  $("side-wx-now").onclick = () => {
    const now = Math.floor(Date.now() / 1000);
    if (!times.length || now < times[0] || now > times.at(-1)) {
      $("side-wx-time-status").textContent = "Now is outside the loaded GRIBs' time range.";
      return;
    }
    setT(now);
  };

  // ---------- copies of the GRIB choice and time slider elsewhere (e.g. the compare dock) ----------
  // Each copy drives the same state as the data panel.
  const mirrors = new Set();
  function mountControls(el, { compact = false, bare = false } = {}) {
    el.classList.add("wx-mini");
    if (compact) el.dataset.compact = "1";
    el.innerHTML = (compact || bare ? "" : `<div class="chips"></div>`) +
      `<div class="wx-row time">` + (compact ? `<select class="gsel" title="The GRIB shown on the chart"></select>` : "") +
      `<button data-act="prev" title="Back one step">◀</button><button data-act="play" title="Play / pause">▶</button>` +
      `<button data-act="next" title="Forward one step">▶|</button><button data-act="now" title="Set the time to now">Now</button>` +
      (bare ? "" : `<select class="layer" title="What the shading shows"></select>`) +
      `<input type="range" class="grow"><span class="when">—</span></div>`;
    el.querySelector(".gsel")?.addEventListener("change", (e) => showGrib(e.target.value));
    const sl = el.querySelector("input[type=range]");
    sl.oninput = () => setT(Number(sl.value));
    el.querySelector('[data-act="prev"]').onclick = () => stepBy(-1);
    el.querySelector('[data-act="next"]').onclick = () => stepBy(1);
    el.querySelector('[data-act="play"]').onclick = togglePlay;
    el.querySelector('[data-act="now"]').onclick = () => $("side-wx-now").click();
    const lsel = el.querySelector(".layer");
    if (lsel) lsel.onchange = (e) => setLayer(e.target.value);
    mirrors.add(el);
    syncMirror(el, true);
    renderLayers();
  }
  function syncMirror(el, chips) {
    const gsel = el.querySelector(".gsel");
    if (chips && gsel) {
      gsel.innerHTML = "";
      if (!loaded.size) gsel.append(new Option("No GRIB loaded", ""));
      for (const [path, s] of loaded) gsel.append(new Option(s.name, path));
      gsel.value = display ?? "";
    } else if (chips) {
      const box = el.querySelector(".chips");
      if (!box) { /* bare: no chooser */ } else {
      box.innerHTML = "";
      if (!loaded.size) box.innerHTML = `<span class="wx-note">No GRIB loaded: load one in the Weather panel.</span>`;
      for (const [path, s] of loaded) {
        const lab = document.createElement("label");
        lab.className = `chip${path === display ? " on" : ""}`;
        lab.title = `Show ${s.name} on the chart`;
        lab.innerHTML = `<input type="checkbox"><span></span>`;
        lab.querySelector("input").checked = path === display;
        lab.querySelector("span").textContent = s.name;
        lab.querySelector("input").onchange = (e) => { if (e.target.checked) showGrib(path); else e.target.checked = true; };
        box.append(lab);
      }
      }
    }
    const main = $("side-wx-time"), sl = el.querySelector("input[type=range]");
    sl.min = main.min; sl.max = main.max; sl.step = main.step; sl.value = t;
    sl.disabled = !times.length;
    el.querySelector(".when").textContent = times.length ? (el.dataset.compact ? fmt(t, true) : fmt(t)) : "—";
    el.querySelector('[data-act="play"]').textContent = playing ? "❚❚" : "▶";
  }
  function syncMirrors(timeOnly) {
    syncPanel();
    for (const el of mirrors) {
      if (!el.isConnected) { mirrors.delete(el); continue; }
      syncMirror(el, !timeOnly);
    }
  }

  // ---------- drawing --------------------------------------------------------------
  let pending = false;
  let drawVersion = 0;
  let heldNote = {}; // why lines that held could not be marked, by kind ("ridge", "break")
  const heldCache = new Map(); // earlier days' lines, by kind, file, time, view and sensitivity
  // the charts' land for the view (chart_land_grid), the last few views kept
  const landCache = new Map();
  function landGrid(bbox) {
    const key = bbox.map((x) => x.toFixed(3)).join();
    if (!landCache.has(key)) {
      landCache.set(key, invoke("chart_land_grid", { bbox, maxCells: 250000 }).catch(() => null));
      while (landCache.size > 4) landCache.delete(landCache.keys().next().value);
    }
    return landCache.get(key);
  }
  // The grids are asked for over the view and half as much again on every side (PAD), with
  // the point counts scaled to match, so the view's detail is the same. A pan that stays inside
  // that area at about the same zoom draws nothing new: the shading picture, contours and arrows
  // are already in place on the chart. Before, every small pan fetched and drew it all again.
  const PAD = 0.5;
  const AREA = (1 + 2 * PAD) ** 2;
  let fetched = null; // { bbox, z } of the last grids asked for
  let mustFetch = true; // something other than a move asked for a draw
  // `moved`: drawn again because the chart moved, not the time: the time listeners aren't told
  async function draw(moved = false) {
    if (moved !== true) mustFetch = true;
    const slider = $("side-wx-time");
    slider.step = times.length ? sliderStepForTime(t, Number(slider.min), timeStep) : timeStep;
    slider.value = t;
    syncMirrors(true);
    if (moved !== true) for (const fn of timeListeners) fn(t);
    updatePoint();
    if (pending) return;
    pending = true;
    requestAnimationFrame(async () => {
      pending = false;
      const vb = map.getBounds(), vz = map.getZoom();
      const view = [vb.getWest(), vb.getSouth(), vb.getEast(), vb.getNorth()];
      if (!mustFetch && fetched && view[0] >= fetched.bbox[0] && view[2] <= fetched.bbox[2] && view[1] >= fetched.bbox[1] && view[3] <= fetched.bbox[3]
        && Math.abs(vz - fetched.z) < 0.6) return;
      mustFetch = false;
      const version = ++drawVersion;
      if (!display || !times.length || !weatherVisibleInView(weatherView, wx.hidden, wx.navShow)) {
        fetched = null;
        map.getSource("wx-cells").setData(fc([]));
        cellsDrawn = false;
        shadeImg.show(null);
        setSeaShaded(false);
        map.getSource("wx-barbs").setData(fc([]));
        map.getSource("wx-wavedir").setData(fc([]));
        map.getSource("wx-currdir").setData(fc([]));
        flow.setField(null);
        map.getSource("wx-breaks").setData(fc([]));
        map.getSource("wx-ridges").setData(fc([]));
        map.getSource("wx-held").setData(fc([]));
        for (const id of ["wx-eddies", "wx-eddy-tracks", "wx-eddy-labels"]) map.getSource(id).setData(fc([]));
        map.getSource("wx-isobars").setData(fc([]));
        map.getSource("wx-isotherms").setData(fc([]));
        showCompareNote({}, null);
        return;
      }
      const dx = (view[2] - view[0]) * PAD, dy = (view[3] - view[1]) * PAD;
      const bbox = [view[0] - dx, Math.max(-85, view[1] - dy), view[2] + dx, Math.min(85, view[3] + dy)];
      fetched = { bbox, z: vz };
      const layer = LAYERS[wx.layer] ?? LAYERS.wind;
      const timeAllowed = (path, params) => weatherView !== "env" ||
        dataTimeStatus(loaded.get(path), params, t, allowPastAnalysis).state !== "missing";
      const arrowPts = Math.round(DENSITY_POINTS[wx.density - 1] * AREA);
      const shade = wx.shading !== "off";
      // Barbs and wave arrows at the chosen density; shading at full GRIB resolution (up to 40 000 cells
      // as a picture, 20 000 as polygon cells).
      const shadePts = wx.shadeCells ? 20000 * AREA : Math.min(120000, 40000 * AREA);
      const curPath = wx.currArrows ? oceanPath(LAYERS.current) : null;
      const curPts = Math.max(40, arrowPts / 2);
      const flowPath = wx.currFlow ? oceanPath(LAYERS.current) : null;
      const pBarbs = srcOf("arrows"), pWaves = srcOf("waveArrows"), pIso = srcOf("isobars");
      const bsrc = loaded.has(wx.src.breaks) ? wx.src.breaks : null;
      const breakKey = wx.breaks ? ["sst", "skin"].find((k) => (bsrc ? hasIn(bsrc, LAYERS[k].params[0]) : oceanPath(LAYERS[k]))) : null;
      const breakPath = breakKey ? bsrc ?? oceanPath(LAYERS[breakKey]) : null;
      const eddyFiles = [...loaded].filter(([, s]) => paramsOf(s).has("Eddy")).map(([p]) => p);
      const eddyPath = wx.eddies ? (eddyFiles.includes(wx.src.eddies) ? wx.src.eddies : eddyFiles.at(-1) ?? null) : null;
      const ridgePath = wx.ridges ? (loaded.has(wx.src.ridges) && hasIn(wx.src.ridges, "Ftle") ? wx.src.ridges : oceanPath(LAYERS.fronts)) : null;
      drawError = null;
      // land from the charts, to cut front lines and breaks where the coarse sea data runs over it
      const landP = (ridgePath || breakPath) ? landGrid(bbox) : Promise.resolve(null);
      // the other loaded files, for laying finer ones on top and coarser ones round (the backend keeps those of another resolution)
      const over = (base) => (wx.layered !== false && base ? [...loaded.keys()].filter((p) => p !== base) : null);
      const [g, gs, gw, gp, [gcd, gcs], gb, [gfd, gfs], gr, [ge, te]] = await Promise.all([
        wx.arrows && (hasIn(pBarbs, "WindU") || hasIn(pBarbs, "WindSpeed")) ? invoke("grib_wind_grid", { path: pBarbs, t, bbox, maxPoints: arrowPts, over: over(pBarbs) }).catch(failed) : null,
        !shade ? null : layer.verify
          ? (verifyTarget ? invoke("grib_verify_grid", { paths: [], t: verifyTarget.t, at: t, forecast: verifyTarget.path, kind: layer.verify, bbox, maxPoints: shadePts })
            .catch((e) => ({ error: String(e) })) : { error: "Choose a forecast to verify in the Verify dock." })
          : layer.compare
          ? invoke("grib_compare", { paths: comparePaths(), metric: layer.compare, t, bbox, maxPoints: shadePts }).catch((e) => ({ error: String(e) }))
          : timeAllowed(shadePath(layer), layer.params)
          ? invoke("grib_grid", { path: shadePath(layer), layer: wx.layer, t, bbox, maxPoints: shadePts, depth: layer.depth ? wx.depth : null, over: over(shadePath(layer)) }).catch(failed) : null,
        wx.waveArrows && hasIn(pWaves, "WaveDir") ? invoke("grib_grid", { path: pWaves, layer: "wavedir", t, bbox, maxPoints: Math.max(40, arrowPts / 2), over: over(pWaves) }).catch(failed) : null,
        wx.isobars && hasIn(pIso, "Mslp") ? invoke("grib_grid", { path: pIso, layer: "mslp", t, bbox, maxPoints: 20000 * AREA, over: over(pIso) }).catch(failed) : null,
        curPath && timeAllowed(curPath, ["CurrentU"])
          ? Promise.all(["currentdir", "current"].map((layer) => invoke("grib_grid", { path: curPath, layer, t, bbox, maxPoints: curPts, over: over(curPath) }).catch(failed)))
          : [null, null],
        breakPath && timeAllowed(breakPath, LAYERS[breakKey].params) ? invoke("grib_grid", { path: breakPath, layer: breakKey, t, bbox, maxPoints: shadePts, over: over(breakPath) }).catch(failed) : null,
        // the flow at the file's own resolution in view (up to 6 000 points)
        flowPath && timeAllowed(flowPath, ["CurrentU"])
          ? Promise.all(["currentdir", "current"].map((layer) => invoke("grib_grid", { path: flowPath, layer, t, bbox, maxPoints: 6000 * AREA, over: over(flowPath) }).catch(failed)))
          : [null, null],
        ridgePath && timeAllowed(ridgePath, ["Ftle"]) ? invoke("grib_grid", { path: ridgePath, layer: "fronts", t, bbox, maxPoints: shadePts, over: over(ridgePath) }).catch(failed) : null,
        // the eddy numbers at full resolution (no thinning blends them away), and the tracks (once per file)
        eddyPath ? Promise.all([
          invoke("grib_grid", { path: eddyPath, layer: "eddies", t, bbox, maxPoints: 400000, over: null }).catch(failed),
          eddyTracks.get(eddyPath) ?? invoke("grib_eddy_tracks", { path: eddyPath }).then((x) => { eddyTracks.set(eddyPath, x); return x; }).catch(() => []),
        ]) : [null, null],
      ]);
      if (version !== drawVersion) return;
      showDrawError();
      drawLegend(); // the key and the filter bar follow what was just drawn (a newly loaded GRIB too)
      drawDepth();
      const cells = [], barbs = [], waves = [], currents = [];
      if (g) {
        for (let j = 0; j < g.nj; j++) {
          for (let i = 0; i < g.ni; i++) {
            const k = j * g.ni + i;
            const tws = g.tws[k], twd = g.twd[k];
            if (tws == null) continue;
            const lon = g.lon0 + i * g.dlon, lat = g.lat0 + j * g.dlat;
            barbs.push({ type: "Feature", properties: { tws, twd, icon: barbId(tws, lat) },
              geometry: { type: "Point", coordinates: [lon, lat] } });
          }
        }
      }
      showCompareNote(layer, gs);
      // ocean layers: colours from the skipper's filter (not the view); contours within it
      let contours = [];
      if (filterable(layer) && gs && !gs.error) {
        updateSeaRange(wx.layer, shadePath(layer), gs);
        const f = wx.seaFilter[wx.layer];
        // a layer without the sea colours: only the target's own line, once the filter has been set
        if (!layer.auto && f?.set && f.tg != null) {
          contours.push(...isobars(gs, 0, [f.tg]).map((x) => ({ ...x, properties: { hpa: +f.tg.toFixed(2), target: 1 } })));
        }
      }
      if (layer.auto && gs && !gs.error) {
        const f = wx.seaFilter[wx.layer];
        // the contour interval, which is also the size of the colour steps in the fishing styles
        const step = f && layer.contour && !layer.log ? contourStepFor(f, gs, wx.contourStep) : null;
        // equalised colours: where the palette's colours sit, from the water in view
        const sty = seaStyleFor(layer, styleOf(), step);
        const range = f ? filterBand(f) ?? [f.lo, f.hi] : null;
        const q = wx.seaEqualise && sty && range ? equalStops(gs.values, range[0], range[1], sty.palette.length) : null;
        const qKey = (x) => (x ? x.map((v) => v.toFixed(3)).join() : "");
        if (step !== seaStep || qKey(q) !== qKey(seaQuant)) { seaStep = step; seaQuant = q; styleShade(); drawLegend(); }
        if (f && layer.contour && wx.isotherms && layer.log) {
          // chlorophyll: lines at tidy values, labelled in mg/m³
          const lv = CHL_LEVELS.filter((x) => Math.log10(x) >= f.lo - 1e-9 && Math.log10(x) <= f.hi + 1e-9);
          const pick = lv.length > 9 ? lv.filter((_, i) => i % 2 === 0) : lv;
          for (const x of pick) contours.push(...isobars(gs, 0, [Math.log10(x)]).map((c) => ({ ...c, properties: { hpa: fmtChl(x), major: [0.1, 1, 10].includes(x) ? 1 : 0, lab: 1, t: fmtChl(x) } })));
          if (f.tg != null) contours.push(...isobars(gs, 0, [f.tg]).map((c) => ({ ...c, properties: { hpa: fmtChl(10 ** f.tg), target: 1, major: 1, lab: 1, t: fmtChl(10 ** f.tg) } })));
        } else if (f && layer.contour && wx.isotherms) {
          const dp = stepDecimals(step);
          contours = isobars(gs, step)
            .map((x) => ({ ...x, properties: { hpa: +(Math.round(x.properties.hpa / step) * step).toFixed(dp) } }))
            .filter((x) => x.properties.hpa >= f.lo - 1e-9 && x.properties.hpa <= f.hi + 1e-9);
          contours = isothermProps(contours, step, layer.unit === "°C" ? "°" : "");
          // the target's own line
          if (f.tg != null) {
            const tv = +f.tg.toFixed(dp + 1), t = `${tv}${layer.unit === "°C" ? "°" : ""}`;
            contours.push(...isobars(gs, 0, [f.tg]).map((x) => ({ ...x, properties: { hpa: tv, target: 1, major: 1, lab: 1, t } })));
          }
        }
      }
      map.getSource("wx-isotherms").setData(fc(contours));
      shadeImg.show(shade && !wx.shadeCells && gs && !gs.error ? gs : null);
      setSeaShaded(!!(shade && gs && !gs.error && LAYERS[wx.layer]?.ocean));
      if (gs && !gs.error && wx.shadeCells) {
        const hx = gs.dlon / 2, hy = gs.dlat / 2, min = layer.min ?? -Infinity;
        for (let j = 0; j < gs.nj; j++) {
          for (let i = 0; i < gs.ni; i++) {
            const v = gs.values[j * gs.ni + i];
            if (v == null || v < min) continue;
            const lon = gs.lon0 + i * gs.dlon, lat = gs.lat0 + j * gs.dlat;
            cells.push({ type: "Feature", properties: { v },
              geometry: { type: "Polygon", coordinates: [[[lon - hx, lat - hy], [lon + hx, lat - hy], [lon + hx, lat + hy], [lon - hx, lat + hy], [lon - hx, lat - hy]]] } });
          }
        }
      }
      if (gw) {
        for (let j = 0; j < gw.nj; j++) {
          for (let i = 0; i < gw.ni; i++) {
            const d = gw.values[j * gw.ni + i];
            if (d == null) continue;
            // arrows point the way the waves travel (direction is where they come from)
            waves.push({ type: "Feature", properties: { dir: (d + 180) % 360 }, geometry: { type: "Point", coordinates: [gw.lon0 + i * gw.dlon, gw.lat0 + j * gw.dlat] } });
          }
        }
      }
      if (gcd && gcs) {
        for (let j = 0; j < gcd.nj; j++) {
          for (let i = 0; i < gcd.ni; i++) {
            const d = gcd.values[j * gcd.ni + i], kn = gcs.values[j * gcs.ni + i];
            if (d == null || kn == null || kn < 0.05) continue;
            // longer arrows for stronger current (0.5 at slack, 1.6 at 3 kn and over)
            currents.push({ type: "Feature", properties: { dir: d, s: 0.5 + Math.min(kn, 3) / 3 * 1.1 },
              geometry: { type: "Point", coordinates: [gcd.lon0 + i * gcd.dlon, gcd.lat0 + j * gcd.dlat] } });
          }
        }
      }
      map.getSource("wx-currdir").setData(fc(currents));
      flow.setField(gfd && gfs && !gfd.error && !gfs.error ? fieldFromDirSpeed(gfd, gfs) : null);
      const breakSens = BREAK_SENS[wx.breakSens] ?? BREAK_SENS.normal, ridgeSens = RIDGE_SENS[wx.breakSens] ?? RIDGE_SENS.normal;
      const land = await landP;
      if (version !== drawVersion) return;
      const cut = (fs) => cutOnLand(fs, land);
      const breakLines = gb && !gb.error ? cut(frontLines(gb, ...breakSens)) : [];
      const ridgeLinesNow = gr && !gr.error ? cut(ridgeLines(gr, ...ridgeSens)) : [];
      // lines that held count from moderate (front lines) and Normal (breaks) up, whatever the Sensitivity
      const atLeast = (a, b) => [Math.max(a[0], b[0]), Math.max(a[1], b[1])];
      const heldRidgeSens = atLeast(ridgeSens, HELD_RIDGE_SENS), heldBreakSens = atLeast(breakSens, BREAK_SENS.normal);
      map.getSource("wx-breaks").setData(fc(breakLines));
      map.getSource("wx-ridges").setData(fc(ridgeLinesNow));
      // lines that held: the same lines on each of the days before (the file must have them)
      {
        const n = wx.heldDays | 0;
        const want = [];
        const ridgeHeldNow = ridgeLinesNow.filter((f) => f.properties.cls >= 2);
        const breakHeldNow = heldBreakSens[0] === breakSens[0] && heldBreakSens[1] === breakSens[1] ? breakLines : breakLines.length ? cut(frontLines(gb, ...heldBreakSens)) : [];
        if (n >= 2 && ridgeHeldNow.length) want.push({ kind: "ridge", path: ridgePath, param: "Ftle", layer: "fronts", grid: gr, lines: ridgeHeldNow, fn: (g) => cut(ridgeLines(g, ...heldRidgeSens)) });
        if (n >= 2 && breakHeldNow.length) want.push({ kind: "break", path: breakPath, param: LAYERS[breakKey].params[0], layer: breakKey, grid: gb, lines: breakHeldNow, fn: (g) => cut(frontLines(g, ...heldBreakSens)) });
        const held = [];
        heldNote = {};
        for (const w of want) {
          const times = pastDayTimes(loaded.get(w.path), w.param, t, n);
          if (!times) { heldNote[w.kind] = `needs ${n} days in the file`; continue; }
          // each earlier day's lines are kept for the same view, file and sensitivity (a redraw at the same time doesn't redo them)
          const keyOf = (tk) => `${w.kind}|${w.path}|${tk}|${bbox.map((x) => x.toFixed(3))}|${shadePts}|${w.kind === "ridge" ? heldRidgeSens : heldBreakSens}|${land ? "cut" : ""}`;
          const lines = await Promise.all(times.map(async (tk) => {
            const k = keyOf(tk);
            if (heldCache.has(k)) return heldCache.get(k);
            const g2 = await invoke("grib_grid", { path: w.path, layer: w.layer, t: tk, bbox, maxPoints: shadePts, over: over(w.path) }).catch(failed);
            if (!g2 || g2.error) return null;
            const ls = w.fn(g2);
            heldCache.set(k, ls);
            while (heldCache.size > 24) heldCache.delete(heldCache.keys().next().value);
            return ls;
          }));
          if (version !== drawVersion) return;
          if (lines.some((x) => !x)) { heldNote[w.kind] = "earlier days could not be read"; continue; }
          // a front line comes in stretches of one strength: short held stretches are kept (3 km)
          for (const f of heldLines(w.lines, lines, w.grid, 6, w.kind === "ridge" ? 3 : 8)) held.push({ ...f, properties: { ...f.properties, kind: w.kind } });
        }
        map.getSource("wx-held").setData(fc(held));
      }
      {
        const since = eddyPath ? forecastSpan(loaded.get(eddyPath))?.[0] ?? null : null;
        const ef = eddyPath ? eddyFeatures(ge && !ge.error ? ge : null, te ?? [], t, since) : { outlines: [], tracks: [], labels: [] };
        map.getSource("wx-eddies").setData(fc(ef.outlines));
        map.getSource("wx-eddy-tracks").setData(fc(ef.tracks));
        map.getSource("wx-eddy-labels").setData(fc(ef.labels));
      }
      // the polygon cells only when they are what's drawn (emptied once when the picture takes over)
      if (cells.length || cellsDrawn) { map.getSource("wx-cells").setData(fc(cells)); cellsDrawn = cells.length > 0; }
      map.getSource("wx-barbs").setData(fc(barbs));
      map.getSource("wx-wavedir").setData(fc(waves));
      map.getSource("wx-isobars").setData(fc(gp ? isobars(gp, isobarStep()) : []));
    });
  }
  // following the boat moves the chart on every fix: the weather is fetched again at most every 10 s then
  onSettled(map, () => draw(true), 10000);

  /** Under the legend: which GRIBs an agreement display compares (or why it can't). */
  function showCompareNote(layer, r) {
    const el = $("wx-cmp-note");
    if (!(layer.compare || layer.verify) || wx.shading === "off") { el.hidden = true; return; }
    el.hidden = false;
    if (!r || r.error) { el.textContent = r?.error ?? "Nothing to compare here."; return; }
    if (layer.verify) {
      const vals = r.values.filter((v) => v != null);
      const ref = r.used.slice(0, -1).map((u) => u.name).join(", ");
      const mean = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
      const at = t === verifyTarget.t ? `against hour 0 of ${ref}, ${fmt(verifyTarget.t)}` : `against the later run (${ref}) at ${fmt(t)}; hour 0 is ${fmt(verifyTarget.t)}`;
      el.textContent = `${layer.help} ${verifyTarget.name} at +${Math.round(verifyTarget.lead)} h ${at}.` +
        (mean != null ? ` In view: mean ${mean.toFixed(1)} ${layer.unit}.` : "");
      return;
    }
    const vals = r.values.filter((v) => v != null);
    const mean = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
    const runs = [...r.used].sort((a, b) => a.run - b.run);
    const names = runs.map((u) => `${u.name.replace(/ \d+ \w+ \d+Z$/, "")} ${fmtRun(u.run)}`);
    el.textContent = `${layer.help} Comparing ${r.used.length}: ${names.join(", ")}.` +
      (r.members ? ` Every one is an ensemble, so each of the ${r.layers} members counts as a layer.` : "") +
      (mean != null ? ` In view: mean ${mean.toFixed(1)} ${layer.unit}, max ${Math.max(...vals).toFixed(1)} ${layer.unit}.` : "") +
      (layer.compare === "trend" ? ` Newest ${names.at(-1)} − oldest ${names[0]}.` : "");
  }
  const fmtRun = (t) => {
    const d = new Date(t * 1000);
    return `${d.getUTCDate()} ${d.toLocaleString("en-NZ", { month: "short", timeZone: "UTC" })} ${String(d.getUTCHours()).padStart(2, "0")}Z`;
  };

  // ---------- comparison table --------------------------------------------------------
  const SEA_KEYS = ["sst", "sst_err", "skin", "sss", "subt", "subs", "subcur", "cur", "depth", "chl", "clarity", "ssh", "ice", "mld", "phyc", "nppv", "o2", "ph", "zooc", "bottomt", "ssta", "mhw", "fronts"];
  /** The sea values of one file at the cursor, as short labelled pieces. */
  function seaParts(r) {
    const out = [];
    if (r.sst != null) out.push(`Sea ${r.sst.toFixed(1)} °C${r.sst_err != null ? ` ±${r.sst_err.toFixed(2)}` : ""}`);
    if (r.skin != null) out.push(`Satellite ${r.skin.toFixed(1)} °C`);
    if (r.sss != null) out.push(`Salinity ${r.sss.toFixed(2)}`);
    if (r.subt != null) out.push(`${r.depth ?? "?"} m ${r.subt.toFixed(1)} °C`);
    if (r.subs != null) out.push(`${r.depth ?? "?"} m salinity ${r.subs.toFixed(2)}`);
    if (r.subcur) out.push(`${r.depth ?? "?"} m current ${r.subcur.kn.toFixed(1)} kn ${String(r.subcur.set).padStart(3, "0")}°`);
    if (r.cur) out.push(`Current ${r.cur.kn.toFixed(1)} kn ${String(r.cur.set).padStart(3, "0")}°`);
    if (r.chl != null) out.push(`Chl-a ${fmtChl(r.chl)} mg/m³${r.chl_when != null ? ` (seen ${seenWhen(r.chl_when)})` : ""}`);
    if (r.clarity != null) out.push(`Clarity ${fmtChl(r.clarity)} m${r.colour_when != null ? ` (seen ${seenWhen(r.colour_when)})` : ""}`);
    if (r.ssh != null) out.push(`Sea height ${r.ssh >= 0 ? "+" : ""}${r.ssh.toFixed(2)} m`);
    if (r.ice != null) out.push(`Ice ${Math.round(r.ice)} %`);
    if (r.mld != null) out.push(`Mixed layer ${Math.round(r.mld)} m`);
    if (r.phyc != null) out.push(`Phytoplankton ${fmtChl(r.phyc)} mmol/m³`);
    if (r.nppv != null) out.push(`Production ${fmtChl(r.nppv)} mg C/m³/d`);
    if (r.o2 != null) out.push(`Oxygen ${Math.round(r.o2)} mmol/m³`);
    if (r.ph != null) out.push(`pH ${r.ph.toFixed(3)}`);
    if (r.zooc != null) out.push(`Zooplankton ${fmtChl(r.zooc)} mmol C/m³`);
    if (r.bottomt != null) out.push(`Seabed ${r.bottomt.toFixed(1)} °C`);
    if (r.ssta != null) out.push(`${r.ssta >= 0 ? "+" : ""}${r.ssta.toFixed(1)} °C on normal`);
    if (r.mhw != null) out.push(mhwText(r.mhw));
    if (r.fronts != null) out.push(`Front line ${ftleStrength(r.fronts)} (${r.fronts.toFixed(2)}/day)`);
    return out;
  }
  /** The values at a place and time from every loaded GRIB: { shown, rows }. `shown`: the shown
   *  GRIB's values, with anything it lacks borrowed from the other loaded files (`src`: key → the
   *  file a borrowed value came from); `rows`: each file's own values (a file only gives values for
   *  times it covers, so only what exists at that time). */
  async function queryPoint(at, tt = t) {
    if (!at || !loaded.size || !times.length) return { shown: null, rows: [] };
    const result = await invoke("grib_point", { lat: at[1], lon: at[0], t: tt, depth: wx.depth }).catch(() => []) || [];
    const rows = result.filter((r) => loaded.has(r.path)).map((r) =>
      weatherView === "env" ? applyPointTimePolicy(r, loaded.get(r.path), tt, allowPastAnalysis) : r);
    let shown = rows.find((r) => r.path === display) ?? null;
    if (shown) {
      const extra = {};
      const src = {};
      const past = { ...shown.past };
      // finer areas of the same model and run over the shown one (when layered) give their values
      // first, finest first; another model or run never overrides the GRIB shown, as on the chart
      const res = (p) => Math.min(...(loaded.get(p)?.params ?? []).map((q) => Math.min(Math.abs(q.dlon), Math.abs(q.dlat))).filter((d) => d > 0), Infinity);
      const sameRun = (p) => sameModelRun(loaded.get(p), loaded.get(display));
      const finer = wx.layered === false ? [] : rows.filter((r) => r.path !== display && sameRun(r.path) && res(r.path) < 0.9 * res(display)).sort((a, b) => res(a.path) - res(b.path));
      for (const k of ["tws", "twd", "gust", "mslp", "wave", "period", "wavedir", "temp", "rain", ...SEA_KEYS]) {
        const over = finer.find((r) => r[k] != null);
        if (over) {
          extra[k] = over[k]; src[k] = loaded.get(over.path)?.name ?? over.name ?? "another file";
          if (over.past?.[k] != null) past[k] = over.past[k];
          continue;
        }
        if (shown[k] != null) continue;
        const from = rows.find((r) => r[k] != null);
        if (from) {
          extra[k] = from[k]; src[k] = loaded.get(from.path)?.name ?? from.name ?? "another file";
          if (from.past?.[k] != null) past[k] = from.past[k];
        }
      }
      shown = { ...shown, ...extra, src, past };
    }
    for (const r of rows) r.fileName = loaded.get(r.path)?.name ?? r.name;
    return { shown, rows };
  }
  let pointTimer = null;
  function updatePoint() {
    if (pointTimer) return;
    pointTimer = setTimeout(async () => {
      pointTimer = null;
      const body = document.querySelector("#wx-point tbody");
      if (!cursor || !loaded.size || !times.length) {
        body.innerHTML = "";
        $("wx-sea-point").innerHTML = "";
        for (const fn of pointListeners) fn(null, cursor);
        return;
      }
      const at = cursor, tt = t, shownPath = display, requestedView = weatherView, requestedPast = allowPastAnalysis;
      const q = await queryPoint(at, tt);
      // a changed time, file or view makes the answer wrong: ask again. A cursor that has moved on
      // doesn't: show the values where they were asked for (the read-out names the place) and ask
      // again for where the cursor is now, so the values follow a moving mouse instead of waiting
      // for it to stop.
      if (tt !== t || shownPath !== display || requestedView !== weatherView || requestedPast !== allowPastAnalysis) { updatePoint(); return; }
      if (at !== cursor) updatePoint();
      const { rows } = q;
      const shown = q.shown && { ...q.shown, t: tt, name: loaded.get(display)?.name ?? q.shown.name };
      for (const fn of pointListeners) fn(shown, at, rows);
      body.innerHTML = "";
      const seaBox = $("wx-sea-point");
      seaBox.innerHTML = "";
      for (const r of rows) {
        const weather = ["tws", "gust", "mslp", "wave", "temp", "rain"].some((k) => r[k] != null);
        const sea = seaParts(r);
        // weather in the table; the sea on its own lines under it (an ocean file has no weather)
        if (weather || !sea.length) {
          const tr = document.createElement("tr");
          const cells = [r.name, n(r.tws, 1), r.twd == null ? "—" : String(r.twd).padStart(3, "0") + "°", n(r.gust, 0), n(r.mslp, 0),
            r.wave == null ? "—" : `${n(r.wave, 1)}${r.period != null ? ` / ${r.period}s` : ""}`];
          for (const c of cells) { const td = document.createElement("td"); td.textContent = c; tr.append(td); }
          if (r.path === display) tr.style.fontWeight = "600";
          body.append(tr);
        }
        if (sea.length) {
          const d = document.createElement("div");
          d.className = `row${r.path === display ? " shown" : ""}`;
          const src = document.createElement("span");
          src.className = "src";
          const pastTimes = [...new Set(Object.values(r.past ?? {}))];
          src.textContent = `${r.name}${pastTimes.length ? ` · past analysis ${pastTimes.map((v) => fmt(v)).join(", ")}` : ""}`;
          const vals = document.createElement("span");
          vals.className = "vals";
          for (const s of sea) { const x = document.createElement("span"); x.textContent = s; vals.append(x); }
          d.append(src, vals);
          seaBox.append(d);
        }
      }
    }, 50);
  }
  map.on("mousemove", (e) => { cursor = [e.lngLat.lng, e.lngLat.lat]; updatePoint(); });
  map.on("click", (e) => { cursor = [e.lngLat.lng, e.lngLat.lat]; updatePoint(); }); // touch: a tap is the cursor

  // load() has already reported any error.
  $("wx-load").onclick = () => { load($("wx-files").value).catch(() => {}); };
  // finer GRIBs over the shown one (a small detailed area with a big coarse one)
  const layeredBox = $("wx-layered");
  if (layeredBox) {
    layeredBox.checked = wx.layered !== false;
    layeredBox.onchange = () => { wx.layered = layeredBox.checked; saveWx(); draw(); changed(); };
  }
  $("wx-refresh").onclick = () => refreshFiles(true);

  // ---------- display settings ----------------------------------------------------------
  const saveWx = () => {
    try {
      const saved = loadWxViews();
      saved[weatherView] = structuredClone(wx);
      localStorage.setItem(WX_VIEWS, JSON.stringify(saved));
      if (weatherView === "nav") localStorage.setItem("racenav.wx", JSON.stringify(wx));
    } catch (error) { console.error("Could not save weather settings by view:", error); }
  };
  $("env-use-past").onchange = (event) => {
    allowPastAnalysis = event.target.checked;
    wx.pastAnalysis = allowPastAnalysis;
    saveWx();
    draw();
    changed();
  };
  const dens = $("wx-density"), size = $("wx-size"), shade = $("wx-shading"), opac = $("wx-opacity");
  dens.value = wx.density; size.value = wx.size; shade.value = wx.shading; opac.value = opacityNow();
  const showVals = () => {
    $("wx-density-v").textContent = wx.density === 10 ? "every point" : String(wx.density);
    $("wx-size-v").textContent = `${Math.round(wx.size * 100)} %`;
    $("wx-opacity-v").textContent = `${Math.round(opacityNow() * 100)} %`;
  };
  showVals();
  dens.oninput = () => { wx.density = Number(dens.value); showVals(); saveWx(); draw(); };
  size.oninput = () => { wx.size = Number(size.value); showVals(); saveWx(); map.setLayoutProperty("wx-barbs", "icon-size", wx.size); map.setLayoutProperty("wx-currdir", "icon-size", ["*", wx.size, ["get", "s"]]); };
  opac.oninput = () => { if (seaShown()) wx.seaOpacity = Number(opac.value); else wx.opacity = Number(opac.value); showVals(); saveWx(); map.setPaintProperty("wx-cells", "fill-opacity", cellOpacity()); styleShade(); };
  const blendBox = $("wx-blend"), cellBox = $("wx-cellmode");
  if (blendBox) {
    blendBox.checked = blendNow();
    blendBox.onchange = () => {
      if (seaShown()) wx.seaBlend = blendBox.checked; else wx.shadeBlend = blendBox.checked;
      saveWx(); shadeImgBlend = blendNow(); shadeImg.setSmooth(shadeImgBlend);
    };
  }
  if (cellBox) { cellBox.checked = !!wx.shadeCells; cellBox.onchange = () => { wx.shadeCells = cellBox.checked; saveWx(); applyLayer(); draw(); }; }
  const landSel = $("wx-land");
  landSel.value = wx.land;
  landSel.onchange = () => { wx.land = landSel.value; saveWx(); moveShading(); };
  // ---------- sea filter: low, band, target, high ----------------------------------------
  /** Cell opacity: the shading opacity, faded outside the highlight band when one is set. */
  /** The shading's fill-color expression: the filter's colours, or the layer's own scale. */
  function shadeColour(lay, sf) {
    // true colour: the three channels unpacked from the value and brightened as trueColourLut does
    // (for the older polygon cells): 255·min(1, (c/255)^1.2 · (0.15/white)^0.6)
    // heatwave categories: one flat colour each, none blended between (0 is left clear by `min`)
    if (lay.cat) return ["step", ["get", "v"], "#ffffff", ...lay.cat.flatMap(([v, c]) => [v - 0.5, c])];
    if (lay.rgb) {
      const b = Math.max(0, Math.min(1, Number(wx.tcBright ?? TRUE_COLOUR_BRIGHT)));
      const k = 255 * (0.15 / trueColourWhite(b)) ** 0.6;
      const ch = (e) => ["min", 255, ["*", k, ["^", ["/", e, 255], 1.2]]];
      return ["rgb", ch(["%", ["floor", ["/", ["get", "v"], 65536]], 256]), ch(["%", ["floor", ["/", ["get", "v"], 256]], 256]), ch(["%", ["get", "v"], 256])];
    }
    return sf ? filterColourStyle(lay, sf, wx.shading, seaOpts(lay)).expression : shadingExpression(lay.auto ? "smooth" : wx.shading, shownLayer(lay));
  }
  /** The picture's colours, fade and hidden ends: the same as the polygon cells'. */
  function styleShade() {
    if (wx.shading === "off") return;
    const lay = LAYERS[wx.layer] ?? LAYERS.wind;
    const sf = filterInUse(lay, wx.seaFilter[wx.layer]) ? wx.seaFilter[wx.layer] : null;
    const b = sf ? filterBounds(sf) : {};
    const colour = shadeColour(lay, sf);
    shadeImg.setStyle({ colour, opacity: cellOpacity(), lo: b.lo ? sf.lo : null, hi: b.hi ? sf.hi : null, min: lay.min ?? -Infinity,
      relief: lay.rgb ? 0 : reliefNow(lay), rgb: !!lay.rgb, bright: wx.tcBright ?? TRUE_COLOUR_BRIGHT });
    if (shadeImgBlend !== blendNow()) { shadeImgBlend = blendNow(); shadeImg.setSmooth(shadeImgBlend); }
    map.setPaintProperty("wx-cells", "fill-color", colour); // the older cells too (their steps follow the contour interval)
  }
  function cellOpacity() {
    const lay = LAYERS[wx.layer] ?? LAYERS.wind, f = wx.seaFilter[wx.layer];
    return bandOpacity(filterInUse(lay, f) ? f : null, opacityNow());
  }
  // The full grid range at the current chart time, independent of the map bounds.
  const seaRange = {};
  function updateSeaRange(key, path, grid) {
    const old = seaRange[key], previous = wx.seaFilter[key];
    const next = filterRangeForGrid(grid, previous);
    if (!next) return;
    const changedRange = !old || old.path !== path || old.min !== next.min || old.max !== next.max;
    if (!changedRange && previous === next.filter) return;
    seaRange[key] = { path, min: next.min, max: next.max, tracks: next.filter === previous ? old?.tracks : undefined };
    wx.seaFilter[key] = next.filter;
    // an automatic range is not saved: it is worked out again at every time step
    applyLayer();
  }
  const roundTo = (v, q) => Math.round(v / q) * q;
  function filterTrack() {
    const r = seaRange[wx.layer], f = wx.seaFilter[wx.layer];
    if (!r || !f) return null;
    r.tracks ??= {};
    let track = r.tracks[weatherView];
    if (!track || f.lo < track.min || f.hi > track.max) {
      track = f.set ? seaTrackRange(f, r) : { min: r.min, max: r.max };
      r.tracks[weatherView] = track;
    }
    return track;
  }
  function refitFilterTrack(edge = null) {
    const r = seaRange[wx.layer], f = wx.seaFilter[wx.layer], previous = filterTrack();
    if (r && f) r.tracks[weatherView] = seaTrackRange(f, r, previous, edge);
  }

  /** Filter widgets under the colour bar. */
  const filterBoxes = [];
  function drawSeaFilter(layer) {
    for (const { el: box, all } of filterBoxes) {
      if (!box.isConnected) continue;
      const f = wx.seaFilter[wx.layer], r = filterTrack();
      box.hidden = !((layer.auto || (all && filterable(layer))) && f && r && wx.shading !== "off");
      if (box.hidden) continue;
      const span = Math.max(r.max - r.min, 1e-6);
      const pc = (v) => `${Math.min(100, Math.max(0, ((v - r.min) / span) * 100))}%`;
      const grad = box.querySelector(".grad");
      grad.style.left = pc(f.lo);
      grad.style.width = `calc(${pc(f.hi)} - ${pc(f.lo)})`;
      const w = f.hi - f.lo;
      const stops = filterInUse(layer, f) ? filterColourStyle(layer, f, wx.shading, seaOpts(layer)).stops : fixedStops(shownLayer(layer), f.lo, f.hi);
      grad.style.background = `linear-gradient(to right, ${stops.map(([v, c]) => `${c} ${((v - f.lo) / w) * 100}%`).join(", ")})`;
      grad.classList.add("data-ramp"); // dimmed with the chart at dusk and night (style.css)
      for (const k of ["lo", "hi"]) box.querySelector(`.h.${k}`).style.left = pc(f[k]);
      const th = box.querySelector(".h.tg");
      th.style.left = pc(f.tg ?? (f.lo + f.hi) / 2);
      th.classList.toggle("off", f.tg == null);
      // the highlight band: its two pointers above the track, and the track dimmed outside it
      const band = filterBand(f);
      const [bl, bh] = band ?? bandDefault(f);
      for (const [k, v] of [["blo", bl], ["bhi", bh]]) {
        const h = box.querySelector(`.h.${k}`);
        h.style.left = pc(v);
        h.classList.toggle("off", !band);
      }
      const dl = box.querySelector(".dim.l"), dr = box.querySelector(".dim.r");
      dl.hidden = dr.hidden = !band || BAND_FADE >= 1;
      if (band) {
        dl.style.left = pc(f.lo); dl.style.width = `calc(${pc(bl)} - ${pc(f.lo)})`;
        dr.style.left = pc(bh); dr.style.width = `calc(${pc(f.hi)} - ${pc(bh)})`;
      }
      const q = seaQuantum(r.min, r.max);
      const dp = Math.max(0, -Math.round(Math.log10(q)));
      const fmtv = (v) => (layer.log ? fmtChl(10 ** v) : `${v.toFixed(dp)}${layer.unit === "°C" ? "°" : ""}`);
      box.querySelector(".v.lo").textContent = fmtv(f.lo);
      box.querySelector(".v.tg").textContent = f.tg == null ? "" : `target ${fmtv(f.tg)}`;
      box.querySelector(".v.blo").textContent = band ? `band ${fmtv(bl)}` : "no band";
      box.querySelector(".v.bhi").textContent = band ? `–${fmtv(bh)}` : "";
      box.querySelector(".v.hi").textContent = fmtv(f.hi);
      box.querySelector(".v.min").textContent = fmtv(r.min);
      box.querySelector(".v.max").textContent = fmtv(r.max);
      // the ends of the track only when they say something the limits do not
      box.querySelector(".v.min").style.visibility = fmtv(r.min) === fmtv(f.lo) ? "hidden" : "";
      box.querySelector(".v.max").style.visibility = fmtv(r.max) === fmtv(f.hi) ? "hidden" : "";
      // a set limit that leaves nothing to show at this time: say so, the chart would just be blank
      const raw = seaRange[wx.layer], ends = filterBounds(f);
      const nothing = !!raw && filterInUse(layer, f) && ((ends.hi && f.hi < raw.min) || (ends.lo && f.lo > raw.max));
      let none = box.querySelector(".none");
      if (!none) { none = document.createElement("div"); none.className = "wx-note none"; box.append(none); }
      none.hidden = !nothing;
      if (nothing) none.textContent = `Nothing ${ends.lo && ends.hi ? `between ${fmtv(f.lo)} and ${fmtv(f.hi)}` : ends.lo ? `above ${fmtv(f.lo)}` : `below ${fmtv(f.hi)}`} at this time: the data runs from ${fmtv(raw.min)} to ${fmtv(raw.max)}. Press Fit to show it all.`;
      box.querySelector("[data-filter-clear]").disabled = f.tg == null && !band;
      box.dataset.unit = layer.unit;
      box.title = `${layer.label} (${layer.unit}): the pointers under the bar set the lowest and highest shown and the target (bold contour); the two above it set a band that takes the whole colour scale (below it the first colour, above it the last). Drag a pointer, or click a number to type it. Fit: back to the full range at chart time.`;
    }
  }
  /** Make a filter widget work: drag the pointers, click the numbers to type them, Fit. */
  function wireFilter(box) {
    const track = box.querySelector(".track");
    let drag = null;
    track.addEventListener("pointerdown", (e) => {
      const f = wx.seaFilter[wx.layer], r = filterTrack();
      if (!f || !r) return;
      const rect = track.getBoundingClientRect();
      const v = r.min + ((e.clientX - rect.left) / rect.width) * (r.max - r.min);
      // the pointer clicked, else the nearest one (the target, then the band, win a tie);
      // with no target or band set, only that pointer itself can start one
      const band = filterBand(f);
      const at = { lo: f.lo, hi: f.hi, tg: f.tg, blo: band?.[0], bhi: band?.[1] };
      const k = e.target.classList.contains("h") ? [...e.target.classList].find((c) => ["lo", "blo", "tg", "bhi", "hi"].includes(c))
        : [...(f.tg == null ? [] : ["tg"]), ...(band ? ["blo", "bhi"] : []), "lo", "hi"].reduce((a, b) => (Math.abs(at[b] - v) < Math.abs(at[a] - v) ? b : a));
      drag = { k, rect };
      track.setPointerCapture(e.pointerId);
      move(e);
    });
    const set = (k, v, typed = false) => {
      const f = wx.seaFilter[wx.layer], trackRange = filterTrack(), full = seaRange[wx.layer];
      const q = seaQuantum(trackRange.min, trackRange.max);
      const r = typed ? full : trackRange;
      v = Math.min(r.max, Math.max(r.min, roundTo(v, q)));
      if (!f.set) { f.loSet = false; f.hiSet = false; }
      if (k === "lo") f.loSet = true; else if (k === "hi") f.hiSet = true;
      // a band pointer picked up with no band yet starts one at its faint place
      if ((k === "blo" || k === "bhi") && !filterBand(f)) [f.blo, f.bhi] = bandDefault(f);
      const band = filterBand(f);
      if (k === "lo") f.lo = Math.min(v, f.tg == null ? f.hi - q : f.tg - q, band ? band[0] : Infinity);
      else if (k === "hi") f.hi = Math.max(v, f.tg == null ? f.lo + q : f.tg + q, band ? band[1] : -Infinity);
      else if (k === "blo") f.blo = Math.min(Math.max(v, f.lo), f.bhi - q);
      else if (k === "bhi") f.bhi = Math.max(Math.min(v, f.hi), f.blo + q);
      else f.tg = Math.min(Math.max(v, f.lo + q), f.hi - q);
      f.lo = +f.lo.toFixed(6); f.hi = +f.hi.toFixed(6);
      if (f.tg != null) {
        f.tg = Math.min(Math.max(f.tg, f.lo), f.hi);
        f.tg = +f.tg.toFixed(6);
      }
      if (filterBand(f)) {
        f.blo = +Math.min(Math.max(f.blo, f.lo), f.hi).toFixed(6);
        f.bhi = +Math.min(Math.max(f.bhi, f.blo), f.hi).toFixed(6);
      }
      f.set = true;
      applyLayer();
    };
    const move = (e) => {
      if (!drag) return;
      const r = filterTrack();
      set(drag.k, r.min + ((e.clientX - drag.rect.left) / drag.rect.width) * (r.max - r.min));
    };
    track.addEventListener("pointermove", move);
    const finishDrag = () => {
      if (!drag) return;
      const f = wx.seaFilter[wx.layer], r = filterTrack();
      const edge = drag.k === "lo" && f.lo <= r.min ? "lo" : drag.k === "hi" && f.hi >= r.max ? "hi" : null;
      drag = null;
      refitFilterTrack(edge);
      saveWx(); applyLayer(); draw();
    };
    track.addEventListener("pointerup", finishDrag);
    track.addEventListener("pointercancel", finishDrag);
    // double-click the target pointer to clear the target, a band pointer to clear the band
    // (the track captures the pointer, so the event arrives at the track)
    track.addEventListener("dblclick", (e) => {
      const f = wx.seaFilter[wx.layer];
      if (!f) return;
      const near = (k) => { const h = box.querySelector(`.h.${k}`).getBoundingClientRect(); return Math.abs(e.clientX - (h.left + h.width / 2)) <= Math.max(14, h.width); };
      const band = filterBand(f);
      if (band && (near("blo") || near("bhi"))) { delete f.blo; delete f.bhi; }
      else if (f.tg != null && near("tg")) f.tg = null;
      else return;
      saveWx(); applyLayer(); draw();
    });
    // typing a value: click the number, Enter to set (a chlorophyll value is typed in mg/m³)
    for (const k of ["lo", "blo", "bhi", "tg", "hi"]) {
      const span = box.querySelector(`.v.${k}`);
      span.style.cursor = "text";
      span.addEventListener("click", () => {
        const f = wx.seaFilter[wx.layer], layer = LAYERS[wx.layer];
        if (!f || !layer || span.querySelector("input")) return;
        const input = document.createElement("input");
        input.type = "number";
        input.step = "any";
        input.setAttribute("aria-label", `${{ lo: "Low", blo: "Band from", bhi: "Band to", tg: "Target", hi: "High" }[k]} ${layer.label} (${layer.unit}). Press Enter to apply`);
        const band = filterBand(f) ?? bandDefault(f);
        const cur = k === "blo" ? band[0] : k === "bhi" ? band[1] : f[k] ?? (f.lo + f.hi) / 2;
        input.value = String(+(layer.log ? 10 ** cur : cur).toPrecision(4));
        input.style.width = "64px";
        span.textContent = "";
        span.append(input);
        input.focus();
        input.select();
        let finished = false;
        const done = (ok) => {
          if (finished) return;
          finished = true;
          const x = parseFloat(input.value);
          if (ok && Number.isFinite(x) && !(layer.log && x <= 0)) {
            set(k, layer.log ? Math.log10(x) : x, true);
            refitFilterTrack();
            saveWx(); applyLayer(); draw();
          } else drawSeaFilter(layer);
        };
        input.onkeydown = (e) => { if (e.key === "Enter") done(true); else if (e.key === "Escape") done(false); e.stopPropagation(); };
        input.onblur = () => done(true);
      });
      box.querySelector(`[data-filter-edit="${k}"]`).onclick = () => span.click();
    }
    box.querySelector("[data-filter-clear]").onclick = () => {
      const f = wx.seaFilter[wx.layer];
      if (!f || (f.tg == null && !filterBand(f))) return;
      f.tg = null;
      delete f.blo; delete f.bhi;
      saveWx(); applyLayer(); draw();
    };
    box.querySelector(".fit").onclick = () => {
      const r = seaRange[wx.layer];
      if (!r) return;
      wx.seaFilter[wx.layer] = { lo: r.min, hi: r.max, tg: null };
      if (r.tracks) r.tracks[weatherView] = { min: r.min, max: r.max };
      saveWx(); applyLayer(); draw();
    };
  }
  /** A filter widget for the Weather panel, working for every shaded layer. */
  function mountFilter(el) {
    el.className = "seafilter";
    el.innerHTML = `
      <div class="track"><div class="grad"></div><div class="dim l"></div><div class="dim r"></div><span class="h lo"></span><span class="h blo"></span><span class="h tg"></span><span class="h bhi"></span><span class="h hi"></span></div>
      <div class="vals"><span class="v min"></span><span class="v lo"></span><span class="v mid"><span class="v blo"></span><span class="v bhi"></span><span class="v tg"></span></span><span class="v hi"></span><span class="v max"></span><button class="fit" title="Back to the full range at chart time: no band, no target">Fit</button></div>
      <div class="filter-actions">
      <button type="button" data-filter-edit="lo" title="Type the lowest shown" aria-label="Type the lowest shown"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 20h16"/></svg></button>
      <button type="button" data-filter-edit="blo" title="Type where the highlighted band starts" aria-label="Type where the highlighted band starts"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 4v16M8 12h12m-4-4 4 4-4 4"/></svg></button>
      <button type="button" data-filter-edit="bhi" title="Type where the highlighted band ends" aria-label="Type where the highlighted band ends"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16 4v16M16 12H4m4-4-4 4 4 4"/></svg></button>
      <button type="button" data-filter-edit="hi" title="Type the highest shown" aria-label="Type the highest shown"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21V9m-5 5 5-5 5 5M4 4h16"/></svg></button>
      <button type="button" data-filter-edit="tg" title="Type the target (bold contour)" aria-label="Type the target"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="7"/><path d="M12 2v5m0 10v5M2 12h5m10 0h5"/><circle cx="12" cy="12" r="2"/></svg></button>
      <button type="button" data-filter-clear title="Clear the band and the target" aria-label="Clear the band and the target"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="7"/><path d="M12 2v5m0 10v5M2 12h5m10 0h5M4 4l16 16"/></svg></button></div>`;
    wireFilter(el);
    filterBoxes.push({ el, all: true });
    drawLegend();
  }
  /** Isotherms as the colour style wants them: white lines, heavier every majorStep, labelled along
   *  the line (fishing styles); dark thin lines with one label each (rainbow, and layers the styles
   *  don't apply to). The chart's depth contours over a shaded sea layer. */
  function styleSeaLines(visible) {
    const lay = LAYERS[wx.layer] ?? LAYERS.wind;
    const fishing = !!seaOpts(lay);
    const tgt = ["==", ["get", "target"], 1], maj = ["==", ["get", "major"], 1];
    if (fishing) {
      const ink = seaOpts(lay).line, dark = ink !== "#ffffff";
      // the target stands out from the other lines: dark on white lines, deep red on dark ones
      map.setPaintProperty("wx-isotherms", "line-color", ["case", tgt, dark ? "#8b0a1a" : "#13202a", ink]);
      map.setPaintProperty("wx-isotherms", "line-width", ["case", tgt, 2.6, maj, 1.5, 0.75]);
      map.setPaintProperty("wx-isotherms", "line-opacity", ["case", tgt, 0.95, maj, 0.95, 0.75]);
    } else {
      map.setPaintProperty("wx-isotherms", "line-color", "#1d2a33");
      map.setPaintProperty("wx-isotherms", "line-width", ["case", tgt, 2.6, 0.8]);
      map.setPaintProperty("wx-isotherms", "line-opacity", ["case", tgt, 0.95, 0.65]);
    }
    // breaks: cyan stands out on the warm and thermal colours, magenta on the rainbow
    map.setPaintProperty("wx-breaks", "line-color", fishing ? "#00d8ff" : "#d81b60");
    map.setLayoutProperty("wx-isotherm-labels", "visibility", visible && !fishing ? "visible" : "none");
    map.setLayoutProperty("wx-isotherm-along", "visibility", visible && fishing ? "visible" : "none");
    // only while a sea layer is actually drawn at this time: not before the first draw, nor where the
    // file has nothing for the chart time (they'd stand on their own over the chart)
    const depth = visible && seaShaded && !!wx.depthLines && !!lay.ocean && wx.shading !== "off";
    for (const id of ["wx-depcnt", "wx-depcnt-lbl"]) if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", depth ? "visible" : "none");
    const cut = visible && seaShaded && wx.chlCut !== false && CHL_CUT_LAYERS.has(wx.layer) && wx.shading !== "off";
    if (map.getLayer("wx-shallow")) map.setLayoutProperty("wx-shallow", "visibility", cut ? "visible" : "none");
  }
  function applyLayer() {
    const visible = weatherVisibleInView(weatherView, wx.hidden, wx.navShow);
    for (const id of ["wx-barbs", "wx-wavedir", "wx-currdir", "wx-breaks", "wx-breaks-case", "wx-ridges", "wx-ridges-case", "wx-held", "wx-held-case", "wx-eddies", "wx-eddies-case", "wx-eddy-tracks", "wx-eddy-labels", "wx-isobars", "wx-isobar-labels", "wx-isotherms", "wx-isotherm-labels"]) {
      map.setLayoutProperty(id, "visibility", visible ? "visible" : "none");
    }
    map.setLayoutProperty("wx-cells", "visibility", visible && wx.shading !== "off" && wx.shadeCells ? "visible" : "none");
    shadeImg.setVisible(visible && wx.shading !== "off" && !wx.shadeCells);
    map.setLayoutProperty("wx-backdrop", "visibility", visible && wx.shading !== "off" && weatherView === "env" && display ? "visible" : "none");
    const lay = LAYERS[wx.layer] ?? LAYERS.wind;
    const sf = filterInUse(lay, wx.seaFilter[wx.layer]) ? wx.seaFilter[wx.layer] : null;
    // only the ends that were set hide anything: beyond an end left alone the last colour carries on
    const limits = [];
    if (sf && filterBounds(sf).lo) limits.push([">=", ["get", "v"], sf.lo]);
    if (sf && filterBounds(sf).hi) limits.push(["<=", ["get", "v"], sf.hi]);
    map.setFilter("wx-cells", limits.length ? ["all", ...limits] : null);
    map.setPaintProperty("wx-cells", "fill-opacity", cellOpacity());
    if (wx.shading !== "off") map.setPaintProperty("wx-cells", "fill-color", shadeColour(lay, sf));
    styleShade();
    styleSeaLines(visible);
    // the strength slider follows the layer: sea layers have their own
    const op = $("wx-opacity"), opv = $("wx-opacity-v");
    if (op) op.value = opacityNow();
    if (opv) opv.textContent = `${Math.round(opacityNow() * 100)} %`;
    const bb = $("wx-blend");
    if (bb) bb.checked = blendNow();
    $("wx-shading-label").textContent = `${(LAYERS[wx.layer] ?? LAYERS.wind).label} shading`;
    drawLegend();
    changed();
  }
  shade.onchange = () => {
    if (shade.value === "off") wx.shading = "off";
    else wx.shading = shade.value;
    saveWx();
    applyLayer();
    renderLayers();
    draw();
  };
  function setLayer(v) {
    if (v === "none") { wx.shading = "off"; }
    else { wx.layer = v; if (wx.shading === "off") wx.shading = "smooth"; }
    shade.value = wx.shading;
    saveWx();
    applyLayer();
    setTimes();
  }
  /** The isobar interval for this zoom: the chosen one, ×2 below zoom 4 and ×4 below 2.5 when Auto is on. */
  function isobarStep() {
    const base = Number(wx.isoStep) || 4;
    if (!wx.isoAuto) return base;
    const z = map.getZoom();
    return z < 2.5 ? base * 4 : z < 4 ? base * 2 : base;
  }
  $("wx-isostep").value = String(wx.isoStep);
  $("wx-isostep").onchange = (e) => { wx.isoStep = Number(e.target.value); saveWx(); draw(); };
  for (const [id, key] of [["wx-isoauto", "isoAuto"]]) {
    $(id).checked = !!wx[key];
    $(id).onchange = (e) => { wx[key] = e.target.checked; saveWx(); draw(); changed(); };
  }
  // el -> { always }: a legend marked `always` is the key beside the chart time, shown whenever weather is drawn
  /** A layer's fixed scale between two values, as the chart draws it: in bands when the shading is banded. */
  function fixedStops(layer, lo, hi) {
    const step = Number(wx.shading);
    if (!layer.knots || !(step > 0)) {
      return [[lo, paletteAt(lo, layer.scale)], ...layer.scale.filter(([v]) => v > lo && v < hi), [hi, paletteAt(hi, layer.scale)]];
    }
    const out = [];
    for (let a = Math.floor(lo / step) * step; a < hi; a += step) {
      const c = paletteAt(a + step / 2);
      out.push([Math.max(lo, a), c], [Math.min(hi, a + step), c]);
    }
    return out;
  }
  /** Round numbers to label a scale from lo to hi: about `n` of them. */
  function ticks(lo, hi, n = 5) {
    const raw = (hi - lo) / n;
    if (!(raw > 0)) return [];
    const p = 10 ** Math.floor(Math.log10(raw)), m = raw / p;
    const step = (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * p;
    const out = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(+v.toFixed(6));
    return out;
  }
  const legends = new Map();
  /** Dark text on pale colours, white on dark ones (the key's numbers sit on the colours). */
  const inkFor = (c) => {
    const h = /^#([0-9a-f]{6})$/i.exec(c), q = /rgba?\((\d+)[ ,]+(\d+)[ ,]+(\d+)/.exec(c);
    const [r, g, b] = h ? [0, 2, 4].map((i) => parseInt(h[1].slice(i, i + 2), 16)) : q ? [q[1], q[2], q[3]].map(Number) : [255, 255, 255];
    return 0.299 * r + 0.587 * g + 0.114 * b < 120 ? "#fff" : "#1d2a33";
  };
  function swatches(el, layer) {
    if (layer.knots) {
      const step = wx.shading === "smooth" ? 5 : Math.max(Number(wx.shading), wx.shading === "1" ? 2 : Number(wx.shading));
      for (let k = 0; k <= 40; k += step) {
        const sw = document.createElement("span");
        sw.style.background = paletteAt(wx.shading === "smooth" ? k : k + Number(wx.shading) / 2);
        sw.style.color = inkFor(sw.style.background);
        sw.title = `${k} kn`;
        sw.textContent = k % 10 === 0 ? k : "";
        el.append(sw);
      }
    } else if (layer.cat) {
      // heatwave categories: named swatches
      for (const [, c, name] of layer.cat) {
        const sw = document.createElement("span");
        sw.style.background = c;
        sw.style.color = inkFor(c);
        sw.title = name;
        sw.textContent = name;
        el.append(sw);
      }
    } else if (layer.rgb) {
      for (const [name, c] of trueColourKey(wx.tcBright ?? TRUE_COLOUR_BRIGHT)) {
        const sw = document.createElement("span");
        sw.style.background = c;
        sw.style.color = inkFor(c);
        sw.title = name;
        sw.textContent = name;
        el.append(sw);
      }
    } else {
      for (const [v, c] of layer.scale) {
        const sw = document.createElement("span");
        sw.style.background = c;
        sw.style.color = inkFor(c);
        sw.title = `${layer.log ? fmtChl(10 ** v) : v} ${layer.unit}`;
        sw.textContent = layer.log ? fmtChl(10 ** v) : layer.auto ? (Math.abs(v) >= 10 && layer.unit === "°C" ? v.toFixed(v % 1 ? 1 : 0) : String(Number(Number(v).toFixed(Math.abs(v) >= 10 ? 1 : 2)))) : v;
        el.append(sw);
      }
    }
  }
  function drawLegend() {
    const layer = LAYERS[wx.layer] ?? LAYERS.wind;
    drawSeaFilter(layer);
    const boxShown = filterBoxes.some(({ el }) => el.isConnected && !el.hidden);
    const f = filterInUse(layer, wx.seaFilter[wx.layer]) ? wx.seaFilter[wx.layer] : null;
    for (const [el, { always }] of legends) {
      if (!el.isConnected) { if (!always) legends.delete(el); continue; }
      el.innerHTML = "";
      el.hidden = wx.shading === "off" || (always ? !display || !weatherVisibleInView(weatherView, wx.hidden, wx.navShow) : boxShown);
      if (el.hidden) continue;
      el.title = `${layer.label}, ${layer.unit}`;
      if (!always) { swatches(el, shownLayer(layer)); continue; }
      if (layer.rgb || layer.cat) {
        // the sea's own colour, or the heatwave categories: what the colours mean, not a scale
        const cap = document.createElement("div");
        cap.className = "wx-key-title";
        cap.textContent = layer.cat ? `${layer.label} (NOAA Coral Reef Watch)` : `${layer.label} (Sentinel-3)`;
        const bar = document.createElement("div");
        bar.className = "wx-legend";
        swatches(bar, layer);
        el.append(cap, bar);
        continue;
      }
      const cap = document.createElement("div");
      cap.className = "wx-key-title";
      const bnd = filterBand(f);
      // a log layer's band is held as log10: shown in the layer's own units, as under the bar
      const bv = (x) => (layer.log ? fmtChl(10 ** x) : +x.toFixed(2));
      cap.textContent = `${layer.label} (${layer.unit})${bnd ? ` · band ${bv(bnd[0])}–${bv(bnd[1])}` : f?.set ? " · filter set" : ""}`;
      const bar = document.createElement("div");
      bar.className = "wx-legend";
      el.append(cap, bar);
      if (!f) { swatches(bar, shownLayer(layer)); continue; }
      // coloured through the filter: its colours from low to high, with the numbers at the ends
      const w = f.hi - f.lo || 1;
      const { stops } = filterColourStyle(layer, f, wx.shading, seaOpts(layer));
      bar.classList.add("grad");
      bar.style.background = `linear-gradient(to right, ${stops.map(([v, c]) => `${c} ${((v - f.lo) / w) * 100}%`).join(", ")})`;
      bar.classList.add("data-ramp"); // dimmed with the chart at dusk and night (style.css)
      const num = (v) => (layer.log ? fmtChl(10 ** v) : String(+v.toFixed(2)));
      // numbers under it: round values across the scale, and the two ends (an end left alone hides
      // nothing: beyond it the last colour carries on, shown as ≤ or ≥)
      const ends_ = filterBounds(f);
      const row = document.createElement("div");
      row.className = "wx-key-ticks";
      const put = (v, text, cls = "") => { const x = document.createElement("span"); x.textContent = text; x.className = cls; x.style.left = `${((v - f.lo) / w) * 100}%`; row.append(x); };
      put(f.lo, `${ends_.lo || layer.auto ? "" : "≤ "}${num(f.lo)}`, "lo");
      for (const v of layer.log ? [] : ticks(f.lo, f.hi)) if ((v - f.lo) / w > 0.14 && (f.hi - v) / w > 0.14) put(v, num(v));
      put(f.hi, `${ends_.hi || layer.auto ? "" : "≥ "}${num(f.hi)}`, "hi");
      el.append(row);
      if (f.tg != null) { const t = document.createElement("div"); t.className = "wx-key-ends"; t.textContent = `target ${num(f.tg)}`; el.append(t); }
    }
  }
  changeListeners.push(drawLegend);
  loadedListeners.push(drawLegend);

  // the depth shown, for a layer at depth from a file with a depth stack
  const depthBoxes = new Set();
  function drawDepth() {
    const layer = LAYERS[wx.layer];
    const path = layer?.depth ? oceanPath(layer) : null;
    const depths = path ? depthsIn(path, layer.params[0]) : [];
    const near = depths.length ? depths.reduce((b, d) => (Math.abs(d - wx.depth) < Math.abs(b - wx.depth) ? d : b), depths[0]) : null;
    const sig = `${wx.shading}|${depths.join(",")}|${near}`;
    for (const el of depthBoxes) {
      if (!el.isConnected) { depthBoxes.delete(el); continue; }
      el.hidden = wx.shading === "off" || depths.length < 2;
      if (el.dataset.sig === sig) continue;
      el.dataset.sig = sig;
      el.innerHTML = "";
      if (el.hidden) continue;
      const lab = document.createElement("label");
      lab.textContent = "Depth ";
      const sel = document.createElement("select");
      for (const d of depths) sel.append(new Option(`${d < 10 ? d.toFixed(1) : Math.round(d)} m`, String(d)));
      sel.value = String(near);
      sel.title = "The depth shown: the model's levels, closer together near the surface";
      sel.onchange = () => { wx.depth = Number(sel.value); saveWx(); draw(); changed(); };
      const up = document.createElement("button"), down = document.createElement("button");
      up.type = down.type = "button";
      up.textContent = "▲"; up.title = "Shallower";
      down.textContent = "▼"; down.title = "Deeper";
      const step = (k) => { const i = depths.indexOf(near) + k; if (i >= 0 && i < depths.length) { wx.depth = depths[i]; saveWx(); draw(); changed(); } };
      up.onclick = () => step(-1); down.onclick = () => step(1);
      lab.append(sel);
      el.append(lab, up, down);
    }
  }
  changeListeners.push(drawDepth);
  loadedListeners.push(drawDepth);
  applyLayer();
  allowPastAnalysis = pastDefault();
  $("env-use-past").checked = allowPastAnalysis;
  window.addEventListener("racenav-use", () => {
    if (wx.pastAnalysis != null || allowPastAnalysis === pastDefault()) return;
    allowPastAnalysis = pastDefault();
    $("env-use-past").checked = allowPastAnalysis;
    draw(); changed();
  });

  window.addEventListener("racenav-view", (event) => {
    const next = event.detail?.id;
    if (!["nav", "plan", "env"].includes(next) || next === weatherView) return;
    saveWx();
    // the chart time belongs to the window, not to the view
    viewStates.set(weatherView, { settings: structuredClone(wx), display });
    const previous = viewStates.get(next);
    const settings = previous?.settings ?? loadWxViews()[next] ?? wx;
    Object.assign(wx, structuredClone(settings));
    weatherView = next;
    allowPastAnalysis = pastDefault();
    $("env-use-past").checked = allowPastAnalysis;
    if (previous && loaded.has(previous.display)) display = previous.display;
    dens.value = wx.density; size.value = wx.size; shade.value = wx.shading; opac.value = opacityNow();
    wx.shadeBlend = !!wx.shadeBlend; wx.shadeCells = !!wx.shadeCells;
    if (blendBox) blendBox.checked = blendNow();
    if (cellBox) cellBox.checked = wx.shadeCells;
    shadeImgBlend = blendNow(); shadeImg.setSmooth(shadeImgBlend);
    landSel.value = wx.land;
    $("wx-isostep").value = String(wx.isoStep);
    $("wx-isoauto").checked = !!wx.isoAuto;
    showVals();
    map.setLayoutProperty("wx-barbs", "icon-size", wx.size);
    map.setLayoutProperty("wx-currdir", "icon-size", ["*", wx.size, ["get", "s"]]);
    map.setPaintProperty("wx-cells", "fill-opacity", cellOpacity());
    styleShade();
    moveShading();
    applyLayer();
    renderLoaded();
    setTimes();
    saveWx();
    changed();
  });

  refreshFiles();
  invoke("grib_loaded").then((list) => {
    for (const s of list || []) loaded.set(s.file, s);
    if (loaded.size) { display = loaded.keys().next().value; renderLoaded(); setTimes(); }
  }).catch(() => {});

  return {
    setCursor: (lonlat) => { cursor = lonlat; updatePoint(); },
    /** The GRIB shown on the chart and the slider time. */
    current: () => ({ path: display, t, name: display && loaded.get(display)?.name }),
    /** Whether finer loaded GRIBs are drawn (and read) over the shown one. */
    layered: () => wx.layered !== false,
    /** Every loaded GRIB: { path, name, start, end } (wind times). */
    all: () => [...loaded].map(([path, s]) => {
      const w = s.params.find((p) => p.param === "WindU") ?? s.params.find((p) => p.times?.length);
      return { path, name: s.name, start: w?.times[0], end: w?.times.at(-1) };
    }),
    /** Move the slider to a time (clamped to the loaded GRIBs' combined span). */
    setTime: (sec) => {
      const s = $("side-wx-time");
      if (!times.length) return;
      t = Math.round(Math.min(Number(s.max), Math.max(Number(s.min), sec)));
      s.value = t;
      draw();
    },
    onTime: (fn) => { timeListeners.push(fn); },
    /** The shown GRIB's values at the cursor (and slider time) each time they change: fn(row | null, [lon, lat]). */
    onPoint: (fn) => { pointListeners.push(fn); },
    /** The values at a place (the readout's pinned place): { shown, rows } as at the cursor. */
    queryPoint: (at, tt) => queryPoint(at, tt).then((q) => ({ ...q, shown: q.shown && { ...q.shown, t: tt ?? t, name: loaded.get(display)?.name ?? q.shown.name } })),
    /** Whether any loaded file has sea data (sea temperature, salinity, currents, chlorophyll). */
    hasSea: () => [...loaded.values()].some((s) => {
      const ps = paramsOf(s);
      return Object.values(LAYERS).some((l) => l.ocean && ps.has(l.params[0]));
    }),
    /** Called when a GRIB is loaded or unloaded. */
    onLoaded: (fn) => { loadedListeners.push(fn); },
    /** Unload a loaded GRIB (the file stays on disk). */
    unload: (path, opts) => unload(path, opts),
    /** Make a loaded GRIB the shown one. */
    show: (path) => { if (loaded.has(path)) { showGrib(path); changed(); } },
    /** Loaded GRIBs ticked for the agreement displays. */
    comparePaths,
    /** Every loaded GRIB, whether it is in the agreement displays and whether it has wind or pressure to compare: [{ path, name, on, can }]. */
    compareFiles: () => [...loaded].map(([path, s]) => ({ path, name: s.name, on: !wx.cmpOff.includes(path),
      can: ["WindU", "WindSpeed", "Mslp"].some((p) => paramsOf(s).has(p)) })),
    /** Put a loaded GRIB in the agreement displays, or leave it out. */
    setCompare(path, on) {
      wx.cmpOff = on ? wx.cmpOff.filter((p) => p !== path) : [...new Set([...wx.cmpOff, path])];
      saveWx(); renderLoaded(); renderLayers(); draw(); changed();
    },
    /** Shade a forecast's error at a verify time ({ t, path, name, lead, kind }), or null to stop. */
    setVerify(v) {
      verifyTarget = v;
      if (v) {
        const key = { vector: "verr_vec", speed: "verr_spd", direction: "verr_dir" }[v.kind ?? "vector"];
        if (!LAYERS[wx.layer]?.verify || v.kind) { wx.layer = key; if (wx.shading === "off") wx.shading = "smooth"; shade.value = wx.shading; saveWx(); applyLayer(); }
        renderLayers();
        const s = $("side-wx-time");
        if (times.length && v.t >= Number(s.min) && v.t <= Number(s.max)) { t = Math.round(v.t); s.value = t; }
        draw();
      } else {
        if (LAYERS[wx.layer]?.verify) { wx.layer = "wind"; saveWx(); applyLayer(); }
        setTimes();
      }
    },
    verifyTarget: () => verifyTarget,
    /** Put a GRIB chooser and time slider into `el`, working the same state as the Weather drawer. */
    mountControls,
    /** Show or hide every weather layer on the chart (shading, barbs, arrows, isobars, contours); the data stays loaded. */
    setVisible(on) { if (weatherView === "nav") wx.navShow = !!on; else wx.hidden = !on; saveWx(); applyLayer(); draw(); changed(); },
    visible: () => weatherVisibleInView(weatherView, wx.hidden, wx.navShow),
    mountFilter,
    /** A chooser for the depth shown by the layers at depth (shown when the file has a depth stack). */
    mountDepth(el) { el.classList.add("wx-depth"); depthBoxes.add(el); drawDepth(); },
    /** The loaded GRIB with a depth stack (three or more depths) to draw profiles and sections from, or null. */
    stackPath: () => oceanPath(LAYERS.thermo_depth) ?? oceanPath(LAYERS.shear_depth),
    /** The colours of a section of the water (depthstack.js) for "temp" or "sal": the filter of
     *  that kind's layer as shown in the data panel (the one on the chart, else the last one set),
     *  as { colour(v): a colour, or null beyond an end that was set (hidden, as on the chart),
     *  stops, lo, hi, tg, band, layer }; null without one. `range` [min, max]: the section's own
     *  values. A section goes far deeper (and colder) than the surface the filter was set on, so
     *  its ends run out to the section's values (nothing hidden) (the target stays where the colours
     *  change from cool to warm) instead of every deeper value taking the first colour. */
    sectionFilter(kind, range = null) {
      const keys = { temp: ["subt", "sst", "skin"], sal: ["subs", "sss"] }[kind];
      if (!keys) return null;
      const key = keys.includes(wx.layer) ? wx.layer : keys.find((k) => wx.seaFilter[k]?.set);
      const layer = LAYERS[key], f = key ? wx.seaFilter[key] : null;
      if (!layer || !f || !filterInUse(layer, f) || !Number.isFinite(f.lo) || !Number.isFinite(f.hi)) return null;
      const g = { ...f };
      if (range) { g.lo = Math.min(f.lo, range[0]); g.hi = Math.max(f.hi, range[1]); }
      const stops = seaScale(g), ends = range ? { lo: false, hi: false } : filterBounds(f);
      return {
        layer: key, lo: g.lo, hi: g.hi, tg: Number.isFinite(f.tg) ? f.tg : null, band: filterBand(f), stops,
        colour: (v) => ((ends.lo && v < f.lo) || (ends.hi && v > f.hi) ? null : paletteAt(v, stops)),
      };
    },
    /** The ocean layer on the chart, if any ("sst", "subs", ...). */
    layerKey: () => (wx.shading === "off" ? null : wx.layer),
    /** Names of every parameter in the loaded GRIBs. */
    loadedParams: () => new Set([...loaded.values()].flatMap((s) => [...paramsOf(s)])),
    /** A colour-bar legend for the shown layer, kept current. */
    mountLegend(el, { always = false } = {}) { legends.set(el, { always }); drawLegend(); },
    onChange: (fn) => { changeListeners.push(fn); },
    /** The shown layer's definition, key and the slider's range. */
    layerInfo: () => {
      const layer = LAYERS[wx.layer] ?? LAYERS.wind;
      const path = shadePath(layer);
      const [srcMin, srcMax] = spanOf(path) ?? [undefined, undefined];
      const timeStatus = weatherView === "env" && !layer.compare && !layer.verify
        ? dataTimeStatus(loaded.get(path), layer.params, t, allowPastAnalysis) : null;
      return { key: wx.layer, layer, off: wx.shading === "off", min: times[0], max: times.at(-1), srcMin, srcMax, t, filter: wx.seaFilter[wx.layer] ?? null, path, timeStatus };
    },
    /** Loaded GRIBs: { path, name, model, ref }. */
    /** The first and last forecast time of a loaded GRIB (the shown one if none is given): [t0, t1] or null. */
    span: (path = display) => (path && loaded.has(path) ? spanOf(path) : null),
    sources: () => [...loaded].map(([path, s]) => ({ path, name: s.name, model: s.model, ref: s.ref_time, shown: path === display })),
    /** Shadable layers with the files that have them: [{ key, label, unit, paths, path }]. */
    layerOptions() {
      const av = available(); // once, not for every layer
      return Object.entries(LAYERS).filter(([key, l]) => !(l.compare || l.verify) || av.includes(key)).map(([key, l]) => {
        if (l.compare || l.verify) return { key, label: l.label, unit: l.unit, paths: [], path: null, help: l.help, compare: !!l.compare, verify: !!l.verify };
        const paths = [...loaded].filter(([path, s]) => l.params.some((p) => paramsOf(s).has(p)) && (!l.stack || hasLayer(path, l))).map(([p]) => p);
        // the shown GRIB if it has the layer, else the newest loaded one that does
        const path = l.ocean ? oceanPath(l) : paths.includes(display) ? display : paths.at(-1);
        return { key, label: l.label, unit: l.unit, paths, path };
      }).filter((o) => o.paths.length || LAYERS[o.key].compare || LAYERS[o.key].verify);
    },
    /** Overlays with the files that can draw them: [{ key, label, on, paths, path }]. */
    /** Contour interval for the ocean layers: "auto" or a number. */
    contourStep: () => wx.contourStep ?? "auto",
    setContourStep(v) { wx.contourStep = v === "auto" ? "auto" : Number(v) || "auto"; saveWx(); draw(); },
    /** The shown sea layer's colour style, its choices ({ key, label }), and whether there are any. */
    seaStyle: () => styleOf(),
    seaStyles: () => seaStyleChoices(LAYERS[wx.layer]),
    seaStyleApplies: () => wx.shading !== "off" && seaStyleChoices(LAYERS[wx.layer]).length > 0,
    setSeaStyle(v) { wx.seaStyleBy = { ...(wx.seaStyleBy ?? {}), [wx.layer]: seaStyleKey(v) }; saveWx(); applyLayer(); draw(); },
    /** Relief shading of the shown layer, 0–1 (sea and weather layers each keep their own), and whether it applies. */
    relief: () => reliefNow(),
    reliefApplies: () => { const l = LAYERS[wx.layer]; return !!l && wx.shading !== "off" && !l.compare && !l.verify && !l.rgb; },
    setRelief(v) {
      const x = Math.max(0, Math.min(1, Number(v) || 0));
      if (seaShown()) wx.seaRelief = x; else wx.wxRelief = x;
      saveWx(); styleShade();
    },
    /** How bright the true colour is drawn (0–1, the middle natural), and whether it applies. */
    brightness: () => wx.tcBright ?? TRUE_COLOUR_BRIGHT,
    brightnessApplies: () => !!LAYERS[wx.layer]?.rgb && wx.shading !== "off",
    setBrightness(v) {
      const x = Number(v);
      wx.tcBright = Number.isFinite(x) ? Math.max(0, Math.min(1, x)) : TRUE_COLOUR_BRIGHT;
      saveWx(); styleShade(); drawLegend();
    },
    /** Colours spread over the water in view (each about the same share). */
    seaEqualise: () => !!wx.seaEqualise,
    seaEqualiseApplies: () => { const l = LAYERS[wx.layer]; return !!l?.auto && wx.shading !== "off" && !!seaStyleFor(l, styleOf(), null); },
    setSeaEqualise(on) { wx.seaEqualise = !!on; seaQuant = null; saveWx(); styleShade(); drawLegend(); draw(); },
    /** Temperature-break sensitivity (BREAK_SENS key). */
    breakSens: () => (BREAK_SENS[wx.breakSens] ? wx.breakSens : "normal"),
    setBreakSens(v) { wx.breakSens = BREAK_SENS[v] ? v : "normal"; saveWx(); draw(); },
    /** Lines that held: days (today included), 0 off; and why none could be marked, by kind. */
    heldDays: () => (HELD_DAYS.includes(wx.heldDays) ? wx.heldDays : 4),
    setHeldDays(v) { const n = Number(v); wx.heldDays = HELD_DAYS.includes(n) ? n : 4; saveWx(); draw(); },
    heldNote: () => ({ ...heldNote }),
    overlayOptions() {
      const defs = [
        ["arrows", "Wind barbs", ["WindU", "WindSpeed"], "arrows"],
        ["waveArrows", "Wave direction", ["WaveDir"], "waveArrows"],
        ["currArrows", "Current direction", ["CurrentU"], "current"],
        ["currFlow", "Current flow (animated)", ["CurrentU"], "current"],
        ["isobars", "Isobars", ["Mslp"], "isobars"],
        ["breaks", "Temperature breaks", ["SeaTemp", "SkinTemp"], "breaks"],
        ["ridges", "Front lines (from the currents)", ["Ftle"], "ridges"],
        ["eddies", "Eddies (outlines and tracks)", ["Eddy"], "eddies"],
        ["isotherms", "Contours and target line", null, null],
        ["depthLines", "Depth contours (200 m bold)", null, null],
        ["chlCut", `Hide inside ${CHL_CUT_DEPTH} m (seabed and runoff colour the reading)`, null, null],
      ];
      return defs.map(([key, label, params, sk]) => {
        const paths = params ? [...loaded].filter(([, s]) => params.some((p) => paramsOf(s).has(p))).map(([p]) => p) : [...loaded.keys()];
        const path = key === "currArrows" || key === "currFlow" ? oceanPath(LAYERS.current) :
          key === "breaks" ? (loaded.has(wx.src.breaks) ? wx.src.breaks : oceanPath(LAYERS.sst) ?? oceanPath(LAYERS.skin)) :
          key === "ridges" ? (loaded.has(wx.src.ridges) ? wx.src.ridges : oceanPath(LAYERS.fronts)) :
          key === "eddies" ? (loaded.has(wx.src.eddies) ? wx.src.eddies : paths.at(-1) ?? null) :
          sk ? srcOf(sk) : null;
        const timeStatus = weatherView === "env" && params && path
          ? dataTimeStatus(loaded.get(path), params, t, allowPastAnalysis) : null;
        const shown = loaded.size > 0 && wx.shading !== "off";
        const hasData = params ? paths.length > 0
          : key === "depthLines" ? shown && hasChart && !!LAYERS[wx.layer]?.ocean
          : key === "chlCut" ? shown && hasChart && CHL_CUT_LAYERS.has(wx.layer)
          : loaded.size > 0 && !!LAYERS[wx.layer]?.contour;
        return { key, label, on: !!wx[key], paths: params ? paths : [], path, timeStatus, hasData };
      }).filter((o) => o.hasData);
    },
    /** Shade `key` ("none" for no shading) from `path`. */
    pickLayer(key, path) {
      if (key !== "none" && path) {
        if (LAYERS[key]?.ocean) wx.src[key] = path; else showGrib(path);
      }
      setLayer(key);
      draw();
    },
    /** Switch an overlay on or off, and optionally the file it is drawn from. */
    setOverlay(key, on, path) {
      if (on != null) wx[key] = on;
      const sk = { arrows: "arrows", waveArrows: "waveArrows", currArrows: "current", currFlow: "current", isobars: "isobars", breaks: "breaks", ridges: "ridges", eddies: "eddies" }[key];
      if (path && sk) wx.src[sk] = path;
      if (key === "depthLines" || key === "chlCut") applyLayer();
      saveWx(); draw(); changed();
    },
    /** What is shown, as a preset: { layer, src, overlays, filter }. */
    config: () => ({
      layer: wx.shading === "off" ? "none" : wx.layer,
      src: { ...wx.src },
      overlays: Object.fromEntries(["arrows", "waveArrows", "currArrows", "currFlow", "isobars", "isotherms", "breaks", "ridges", "eddies"].map((k) => [k, !!wx[k]])),
      heldDays: wx.heldDays,
      filter: wx.seaFilter[wx.layer]?.set || LAYERS[wx.layer]?.auto ? { ...wx.seaFilter[wx.layer] } : null,
    }),
    /** Show a preset. Returns false when its layer isn't in the loaded files (nothing to show it on). */
    applyConfig(c) {
      Object.assign(wx.src, c.src ?? {});
      for (const [k, v] of Object.entries(c.overlays ?? {})) {
        wx[k] = v;
      }
      if (Number.isFinite(c.depth)) wx.depth = c.depth;
      if (HELD_DAYS.includes(c.heldDays)) wx.heldDays = c.heldDays;
      const ok = !c.layer || c.layer === "none" || available().includes(c.layer);
      if (c.layer && ok) setLayer(c.layer);
      if (c.filter && wx.layer === c.layer) { wx.seaFilter[c.layer] = { ...c.filter }; applyLayer(); }
      saveWx(); draw(); changed();
      return ok;
    },
    /** Resets the shown layer's filter to the file's whole range. */
    resetFilter() { delete wx.seaFilter[wx.layer]; saveWx(); applyLayer(); draw(); },
    showGrib,
    /** Load a GRIB file by path (e.g. one just downloaded), then show it. */
    async load(path) { await load(path); showGrib(path); },
    refreshFiles,
  };
}

/** Barb images are drawn on demand: id "barb:<knots rounded to 5>:<n|s>". */
export function barbImage(id) {
  return id.startsWith("barb:") ? barbIcon(id) : null;
}

function barbId(tws, lat) {
  const k = Math.round(tws / 5) * 5;
  return `barb:${k}:${lat < 0 ? "s" : "n"}`;
}

/** Wind barb pointing up (wind from the north): staff from the station (bottom) to the tip.
 *  Feathers go on the clockwise side in the northern hemisphere, anticlockwise in the southern. */
function barbIcon(id) {
  const [, ks, hem] = id.split(":");
  let k = Number(ks);
  const W = 64, H = 80, cx = W / 2, top = 6, bottom = H - 2;
  const side = hem === "s" ? -1 : 1;
  const c = document.createElement("canvas");
  c.width = W; c.height = H;
  const g = c.getContext("2d");
  const total = k;
  const path = () => {
    let k = total;
    g.beginPath();
    if (k < 3) {
      g.arc(cx, bottom - 8, 6, 0, Math.PI * 2);
      return;
    }
    g.moveTo(cx, bottom);
    g.lineTo(cx, top);
    let y = top;
    const L = 22;
    while (k >= 50) { g.moveTo(cx, y); g.lineTo(cx + side * L, y + 5); g.lineTo(cx, y + 10); y += 13; k -= 50; }
    while (k >= 10) { g.moveTo(cx, y); g.lineTo(cx + side * L, y - 7); y += 8; k -= 10; }
    if (k >= 5) { if (y === top) y += 8; g.moveTo(cx, y); g.lineTo(cx + side * L / 2, y - 4); }
  };
  g.lineCap = "round"; g.lineJoin = "round";
  path(); g.strokeStyle = "rgba(255,255,255,0.9)"; g.lineWidth = 7; g.stroke();
  path(); g.strokeStyle = "#1d2a33"; g.lineWidth = 3; g.stroke();
  // fill pennants
  k = Number(ks);
  let y = top;
  g.fillStyle = "#1d2a33";
  while (k >= 50) { g.beginPath(); g.moveTo(cx, y); g.lineTo(cx + side * 22, y + 5); g.lineTo(cx, y + 10); g.fill(); y += 13; k -= 50; }
  return g.getImageData(0, 0, W, H);
}

/** "12 Oct 16:55" in local time. */
function fmtLocal(sec) {
  return new Date(sec * 1000).toLocaleString("en-NZ", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false });
}

function fc(features) { return { type: "FeatureCollection", features }; }
function n(v, d) { return v == null ? "—" : v.toFixed(d); }

/** Local time plus UTC, e.g. "Tue 13 Oct 09:00 (20:00Z)". */
export function fmt(sec, short = false) {
  const d = new Date(sec * 1000);
  const local = d.toLocaleString("en-NZ", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false });
  if (short) return local;
  const z = d.toISOString().slice(11, 16);
  return `${local} (${z}Z)`;
}

/** Wave arrow: a slim arrow pointing up, drawn once. */
function waveArrow(colour = "#0b3d6b") {
  const w = 18, h = 34, c = document.createElement("canvas");
  c.width = w; c.height = h;
  const g = c.getContext("2d");
  g.strokeStyle = colour; g.fillStyle = colour; g.lineWidth = 2.5; g.lineCap = "round";
  g.beginPath(); g.moveTo(w / 2, h - 3); g.lineTo(w / 2, 10); g.stroke();
  g.beginPath(); g.moveTo(w / 2, 2); g.lineTo(w / 2 + 6, 13); g.lineTo(w / 2 - 6, 13); g.closePath(); g.fill();
  return g.getImageData(0, 0, w, h);
}

/**
 * Isobars every `step` hPa from a pressure grid: marching squares, segments
 * joined into lines, with a label point on each longer line.
 */
export function isobars(gp, step, only = null) {
  const { ni, nj, values: v } = gp;
  const at = (i, j) => v[j * ni + i];
  const pos = (i, j) => [gp.lon0 + i * gp.dlon, gp.lat0 + j * gp.dlat];
  let lo = Infinity, hi = -Infinity;
  for (const x of v) if (x != null) { if (x < lo) lo = x; if (x > hi) hi = x; }
  const out = [];
  const levels = only ?? [];
  if (!only) for (let level = Math.ceil(lo / step) * step; level <= hi; level += step) levels.push(level);
  for (const level of levels) {
    const segs = [];
    for (let j = 0; j + 1 < nj; j++) {
      for (let i = 0; i + 1 < ni; i++) {
        const c = [at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j + 1)];
        if (c.some((x) => x == null)) continue;
        const p = [pos(i, j), pos(i + 1, j), pos(i + 1, j + 1), pos(i, j + 1)];
        const cross = [];
        for (let e = 0; e < 4; e++) {
          const a = c[e], b = c[(e + 1) % 4];
          if ((a < level) !== (b < level)) {
            const f = (level - a) / (b - a), pa = p[e], pb = p[(e + 1) % 4];
            cross.push([pa[0] + (pb[0] - pa[0]) * f, pa[1] + (pb[1] - pa[1]) * f]);
          }
        }
        if (cross.length === 2) segs.push(cross);
        else if (cross.length === 4) { segs.push([cross[0], cross[1]]); segs.push([cross[2], cross[3]]); }
      }
    }
    for (const line of joinSegments(segs)) {
      out.push({ type: "Feature", properties: { hpa: level }, geometry: { type: "LineString", coordinates: line } });
      if (line.length > 12) out.push({ type: "Feature", properties: { hpa: level }, geometry: { type: "Point", coordinates: line[Math.floor(line.length / 2)] } });
    }
  }
  return out;
}

function joinSegments(segs) {
  const key = (p) => `${p[0].toFixed(5)},${p[1].toFixed(5)}`;
  const ends = new Map();
  segs.forEach((s, i) => { for (const p of s) { const k = key(p); (ends.get(k) ?? ends.set(k, []).get(k)).push(i); } });
  const used = new Array(segs.length).fill(false);
  const lines = [];
  for (let i = 0; i < segs.length; i++) {
    if (used[i]) continue;
    used[i] = true;
    const line = [...segs[i]];
    for (const dir of [1, -1]) {
      for (;;) {
        const tip = dir > 0 ? line.at(-1) : line[0];
        const next = (ends.get(key(tip)) ?? []).find((k) => !used[k]);
        if (next === undefined) break;
        used[next] = true;
        const s = segs[next];
        const other = key(s[0]) === key(tip) ? s[1] : s[0];
        if (dir > 0) line.push(other); else line.unshift(other);
      }
    }
    lines.push(line);
  }
  return lines;
}
