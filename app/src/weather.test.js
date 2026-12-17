import test from "node:test";
import assert from "node:assert/strict";
import { seaScale, seaTrackRange, filterRangeForGrid, filterColourStyle, fronts, filterable, forecastSpan, sliderStepForTime, weatherSelectionSummary, weatherVisibleInView, filterInUse, filterBounds, dataTimeStatus, applyPointTimePolicy, LAYERS, filterBand, bandDefault, bandOpacity, BAND_FADE, contourStepFor, stepDecimals, fishingScale, steppedStyle, seaStyleFor, majorStep, isothermProps, WARM, THERMAL, SEA_STYLES, frontLines, equalStops, BREAK_SENS, seaStyleChoices, recoloured, seaStyleKey, HALINE, ALGAE, BALANCE, SPEED, seenWhen, CHL_CUT_LAYERS, CHL_CUT_DEPTH, unpackRgb, TAILORED, CLEARPAL, trueColourKey, mhwText, ridgeLines, eddyFeatures, heldLines, pastDayTimes, ftleStrength, withFrontsDays, HELD_DAYS, ftleClass, cutOnLand } from "./weather.js";

test("automatic filter follows the complete grid at each time without losing extremes", () => {
  const earlier = filterRangeForGrid({ range: [0, 22], values: [0, 20] }, null);
  assert.deepEqual(earlier.filter, { lo: 0, hi: 22, tg: null });
  const later = filterRangeForGrid({ range: [0, 23.2], values: [0, 22] }, earlier.filter);
  assert.ok(later.filter.hi >= 23.2);
  assert.equal(later.filter.lo, 0);
  assert.strictEqual(filterRangeForGrid({ range: [0, 23.2] }, later.filter).filter, later.filter);
  const fallback = filterRangeForGrid({ values: [null, 3, 5, NaN] }, null);
  assert.ok(fallback.min <= 3 && fallback.max >= 5);
  assert.equal(filterRangeForGrid({ values: [null, NaN] }, null), null);
});

test("manual limits and target remain fixed when the forecast range changes", () => {
  const manual = { lo: 10, hi: 22, tg: 18, set: true };
  const next = filterRangeForGrid({ range: [0, 30] }, manual);
  assert.strictEqual(next.filter, manual);
  assert.ok(next.max >= 30);
  const log = filterRangeForGrid({ range: [-3.02, 0.78] }, null);
  assert.ok(log.filter.lo <= -3.02 && log.filter.hi >= 0.78);
  const constant = filterRangeForGrid({ range: [5, 5] }, null);
  assert.ok(constant.filter.lo <= 5 && constant.filter.hi > 5);
});

test("weather is off in Navigation until switched on there, whatever the other views show", () => {
  assert.equal(weatherVisibleInView("nav", false), false);
  assert.equal(weatherVisibleInView("nav", false, true), true);
  assert.equal(weatherVisibleInView("nav", true, true), true);
  for (const view of ["plan", "env"]) {
    assert.equal(weatherVisibleInView(view, false), true);
    assert.equal(weatherVisibleInView(view, true), false);
    assert.equal(weatherVisibleInView(view, true, true), false);
  }
});

test("weather layers keep their fixed scale until a filter is set; only the ends that were set hide values", () => {
  const auto = { lo: 4, hi: 29, tg: null };
  assert.equal(filterInUse(LAYERS.wind, auto), false);
  assert.equal(filterInUse(LAYERS.mslp, auto), false);
  assert.equal(filterInUse(LAYERS.sst, auto), true);
  assert.equal(filterInUse(LAYERS.agree_vec, auto), false);
  assert.equal(filterInUse(LAYERS.wind, null), false);
  const low = { lo: 16, hi: 29, tg: null, set: true, loSet: true, hiSet: false };
  assert.equal(filterInUse(LAYERS.wind, low), true);
  assert.deepEqual(filterBounds(low), { lo: true, hi: false });
  assert.deepEqual(filterBounds({ lo: 10, hi: 20, tg: 15, set: true, loSet: false, hiSet: false }), { lo: false, hi: false });
  // a filter saved before the ends were marked hides at both, as it did
  assert.deepEqual(filterBounds({ lo: 10, hi: 20, set: true }), { lo: true, hi: true });
  assert.deepEqual(filterBounds(auto), { lo: false, hi: false });
});

test("filter track fits the selected range and leaves room to widen at the edges", () => {
  const full = { min: 0, max: 30 };
  const f = { lo: 10, hi: 20, tg: 15 };
  const track = seaTrackRange(f, full);
  assert.ok(track.min < 10 && track.max > 20);
  assert.ok(track.max - track.min < full.max - full.min);
  const narrowed = seaTrackRange({ lo: 14, hi: 16, tg: 15 }, full);
  assert.ok(narrowed.max - narrowed.min < track.max - track.min);
  const widened = seaTrackRange({ lo: narrowed.min, hi: 16 }, full, narrowed, "lo");
  assert.ok(widened.min < narrowed.min);
  const widenedHigh = seaTrackRange({ lo: 14, hi: narrowed.max }, full, narrowed, "hi");
  assert.ok(widenedHigh.max > narrowed.max);
  assert.equal(seaTrackRange({ lo: 0, hi: 30 }, full).min, 0);
  assert.equal(seaTrackRange({ lo: 0, hi: 30 }, full).max, 30);
  const logTrack = seaTrackRange({ lo: -1, hi: 0 }, { min: -3, max: 2 });
  assert.ok(logTrack.min < -1 && logTrack.max > 0);
});

test("past analyses require opt-in and forecast fields never hold outside their own times", () => {
  const analysis = { model: "VIIRS", params: [{ param: "Chlorophyll", times: [100, 200] }] };
  assert.equal(dataTimeStatus(analysis, ["Chlorophyll"], 150).state, "valid");
  assert.equal(dataTimeStatus(analysis, ["Chlorophyll"], 201).state, "missing");
  assert.deepEqual(dataTimeStatus(analysis, ["Chlorophyll"], 201, true), { state: "past", time: 200 });
  assert.equal(dataTimeStatus(analysis, ["Chlorophyll"], 99, true).state, "missing");
  const forecast = { model: "HYCOM", params: [{ param: "SeaTemp", times: [100, 200] }] };
  assert.equal(dataTimeStatus(forecast, ["SeaTemp"], 201, true).state, "missing");
  assert.equal(dataTimeStatus(forecast, ["Salinity"], 150, true).state, "missing");
  assert.equal(applyPointTimePolicy({ chl: 2 }, analysis, 201, false).chl, null);
  assert.deepEqual(applyPointTimePolicy({ chl: 2 }, analysis, 201, true).past, { chl: 200 });
});

test("weather summary distinguishes hidden, unavailable and selected chart layers", () => {
  const state = {
    visible: true, sources: [], layerInfo: { key: "wind", layer: { label: "Wind" }, off: false },
    layerOptions: [{ key: "wind" }], overlayOptions: [{ label: "Isobars", on: true }, { label: "Wave direction", on: false }],
  };
  assert.equal(weatherSelectionSummary(state), "No GRIB loaded");
  state.sources = [{ path: "test" }];
  assert.equal(weatherSelectionSummary(state), "Selected: Wind, Isobars");
  state.layerOptions = [];
  assert.equal(weatherSelectionSummary(state), "Selected: Wind (no data), Isobars");
  state.layerInfo.off = true;
  assert.equal(weatherSelectionSummary(state), "Selected: No shading, Isobars");
  state.visible = false;
  assert.equal(weatherSelectionSummary(state), "Chart weather hidden");
  assert.equal(weatherSelectionSummary({ ...state, view: "nav" }), "Weather is off in Navigation");
});

test("GRIB coverage uses the outer span of available parameter times", () => {
  assert.equal(forecastSpan(null), null);
  assert.equal(forecastSpan({ params: [{ times: [] }] }), null);
  assert.deepEqual(forecastSpan({ params: [{ times: [200, 300] }, { times: [100, 400] }] }), [100, 400]);
  assert.deepEqual(forecastSpan({ params: [{ times: [200] }, { times: [null, 100, 400] }] }), [100, 400]);
});

test("the time slider preserves forecast times on different time grids", () => {
  assert.equal(sliderStepForTime(1700007200, 1700000000, 3600), 3600);
  assert.equal(sliderStepForTime(1700100000, 1700000000, 3600), "any");
  assert.equal(sliderStepForTime(1700107200, 1700000000, 3600), "any");
});

test("sea scale without a target runs evenly from low to high", () => {
  const s = seaScale({ lo: 10, hi: 20, tg: null });
  assert.equal(s[0][0], 10);
  assert.equal(s.at(-1)[0], 20);
  const steps = s.slice(1).map(([v], i) => v - s[i][0]);
  for (const d of steps) assert.ok(Math.abs(d - steps[0]) < 1e-9);
});

test("sea scale with a target puts the middle colour at the target", () => {
  const s = seaScale({ lo: 10, hi: 20, tg: 18 });
  const half = s.length / 2;
  assert.equal(s[0][0], 10);
  assert.ok(Math.abs(s[half][0] - 18) < 1e-9);
  for (let i = 1; i < s.length; i++) assert.ok(s[i][0] > s[i - 1][0], "rising");
});

test("filtered ocean and weather colours fit the limits and put the same middle colour at the target", () => {
  for (const layer of [LAYERS.sst, LAYERS.wind, LAYERS.ssh, LAYERS.chl]) {
    const filter = layer.log ? { lo: -2, hi: 1, tg: -0.5 } : { lo: 10, hi: 20, tg: 18 };
    const { expression, stops } = filterColourStyle(layer, filter, "smooth");
    assert.equal(stops[0][0], filter.lo);
    assert.equal(stops.at(-1)[0], filter.hi);
    assert.equal(stops.find(([value]) => value === filter.tg)[1], "#a4fc3b");
    assert.deepEqual(expression.slice(3), stops.flat(), "chart and bar use identical stops");
    const cleared = filterColourStyle(layer, { ...filter, tg: null }, "smooth").stops;
    assert.equal(cleared[0][0], filter.lo);
    assert.equal(cleared.at(-1)[0], filter.hi);
  }
  const narrow = seaScale({ lo: 1, hi: 1.0001, tg: 1.00008 });
  assert.equal(narrow.at(-1)[0], 1.0001);
  assert.equal(narrow[narrow.length / 2][0], 1.00008);
});

test("banded filtered colours use the same boundaries on the chart and colour bar", () => {
  for (const layer of [LAYERS.wind, LAYERS.ssh]) {
    const filter = { lo: 10, hi: 20, tg: 17.3 };
    const { expression, stops } = filterColourStyle(layer, filter, "2");
    assert.equal(expression[0], "step");
    assert.deepEqual(stops[0], [filter.lo, expression[2]]);
    assert.equal(stops.at(-1)[0], filter.hi);
    const boundaries = [];
    for (let i = 3; i < expression.length; i += 2) {
      boundaries.push(expression[i]);
      assert.deepEqual(stops.filter(([value]) => value === expression[i]).at(-1), [expression[i], expression[i + 1]]);
    }
    assert.ok(boundaries.includes(filter.tg), "target is a band boundary");
    if (layer.knots) assert.ok(boundaries.includes(12) && boundaries.includes(14), "wind band spacing remains in knots");
  }
});

test("fronts: only where the temperature changes fast enough", () => {
  // 5 x 5 grid at 0.1°: flat at 15 °C in the west, 18 °C in the east (a front down the middle)
  const ni = 5, nj = 5;
  const values = [];
  for (let j = 0; j < nj; j++) for (let i = 0; i < ni; i++) values.push(i < 2 ? 15 : 18);
  const gs = { ni, nj, lon0: 170, lat0: -40, dlon: 0.1, dlat: 0.1, values };
  const f = fronts(gs);
  assert.ok(f.length > 0);
  // every cell found is next to the step (columns 1 and 2), none in the flat parts
  for (const c of f) {
    const lon = c.geometry.coordinates[0][0][0] + 0.05;
    assert.ok(Math.abs(lon - 170.1) < 1e-6 || Math.abs(lon - 170.2) < 1e-6, String(lon));
    assert.ok(c.properties.g >= 0.02);
  }
  // a flat field has none, and missing values (land, cloud) are never taken as 0 °C
  assert.equal(fronts({ ...gs, values: values.map(() => 15) }).length, 0);
  assert.equal(fronts({ ...gs, values: values.map((v) => (v === 15 ? null : v)) }).length, 0);
});

test("the filter is for single-file layers, not the agreement or error displays", () => {
  assert.ok(filterable(LAYERS.sst));
  assert.ok(filterable(LAYERS.wind));
  assert.ok(!filterable(LAYERS.agree_vec));
  assert.ok(!filterable(undefined));
});

test("a highlight band: limits, defaults and opacity", () => {
  assert.equal(filterBand({ lo: 14, hi: 26 }), null);
  assert.equal(filterBand({ lo: 14, hi: 26, blo: 20, bhi: 20 }), null);
  assert.deepEqual(filterBand({ lo: 14, hi: 26, blo: 19, bhi: 23 }), [19, 23]);
  assert.deepEqual(bandDefault({ lo: 14, hi: 26 }), [17, 23]);
  // no band: the plain opacity
  assert.equal(bandOpacity({ lo: 14, hi: 26 }, 0.7), 0.7);
  assert.equal(bandOpacity(null, 0.7), 0.7);
  // outside the band at full strength now (BAND_FADE 1): its end colours set it apart
  assert.equal(BAND_FADE, 1);
  assert.equal(bandOpacity({ lo: 14, hi: 26, blo: 19, bhi: 23 }, 0.8), 0.8);
  // a band survives the automatic range: a set filter is kept when the data's range moves
  const kept = filterRangeForGrid({ range: [15, 27] }, { lo: 14, hi: 26, tg: null, blo: 19, bhi: 23, set: true });
  assert.deepEqual(filterBand(kept.filter), [19, 23]);
});

test("with a band the whole palette runs over the band, the ends taking the end colours", () => {
  const f = { lo: 14, hi: 26, tg: null, blo: 19, bhi: 23, set: true };
  const s = seaScale(f);
  assert.equal(s[0][0], 19);
  assert.equal(s.at(-1)[0], 23);
  // a target inside the band is the middle of the palette; one outside it is left out of the colours
  const withTarget = seaScale({ ...f, tg: 21.5 });
  assert.ok(withTarget.some(([v]) => Math.abs(v - 21.5) < 1e-9));
  assert.deepEqual(seaScale({ ...f, tg: 25 }), s);
  // stepped shading: below the band is the first colour, above it the last
  const { expression } = filterColourStyle({ auto: false }, f, "2");
  assert.equal(expression[0], "step");
  assert.ok(expression[3] >= 19 && expression.at(-2) <= 23);
});

test("contour interval follows the view, the band, or the choice", () => {
  const grid = (lo, hi) => ({ values: [lo, (lo + hi) / 2, hi, null] });
  const f = { lo: 15.1, hi: 22.7, tg: null };
  // the whole file spans 15–23 °C but the view only 18–19.5: lines every 0.1 or 0.2, not 1
  assert.ok(contourStepFor(f, grid(18, 19.5), "auto") <= 0.2);
  // with a band, about ten lines over the band
  assert.equal(contourStepFor({ ...f, blo: 19, bhi: 23 }, grid(15, 23), "auto"), 0.5);
  // a fixed choice is kept, unless it would draw a forest of lines
  assert.equal(contourStepFor(f, grid(18, 19.5), "0.25"), 0.25);
  assert.ok(contourStepFor(f, grid(5, 25), 0.1) > 0.1);
  assert.equal(stepDecimals(0.25), 2);
  assert.equal(stepDecimals(0.5), 1);
  assert.equal(stepDecimals(2), 0);
});

test("fishing colours: the palette over the band, grey outside it, stops rising", () => {
  const f = { lo: 17.9, hi: 21.7, tg: 20.3, blo: 19.1, bhi: 21.3 };
  const s = fishingScale(f, WARM);
  for (let i = 1; i < s.length; i++) assert.ok(s[i][0] > s[i - 1][0], "rising");
  assert.equal(s[0][0], 17.9);
  assert.equal(s.at(-1)[0], 21.7);
  const inBand = s.filter(([v]) => v >= 19.1 && v <= 21.3).map(([, c]) => c);
  assert.deepEqual(inBand, WARM, "the whole warm ramp runs over the band");
  assert.ok(!WARM.includes(s[0][1]) && !WARM.includes(s.at(-1)[1]), "outside the band is grey");
  // no band: the palette over the filter, no grey
  assert.deepEqual(fishingScale({ lo: 10, hi: 20, tg: 15 }, THERMAL).map(([, c]) => c), THERMAL);
  // a band reaching the ends of the filter: nothing grey
  assert.deepEqual(fishingScale({ lo: 10, hi: 20, blo: 10, bhi: 20 }, WARM).map(([, c]) => c), WARM);
});

test("stepped colours: flat between whole multiples of the step, band ends kept as edges", () => {
  const f = { lo: 17.9, hi: 21.7, blo: 19.1, bhi: 21.3 };
  const { expression, stops } = steppedStyle(fishingScale(f, WARM), 0.5, [19.1, 21.3]);
  assert.equal(expression[0], "step");
  const edges = [];
  for (let i = 3; i < expression.length; i += 2) edges.push(expression[i]);
  assert.deepEqual(edges, [18, 18.5, 19, 19.1, 19.5, 20, 20.5, 21, 21.3, 21.5]);
  assert.deepEqual(stops[0], [17.9, expression[2]]);
  assert.equal(stops.at(-1)[0], 21.7);
  // each step one colour, different from its neighbours
  const cols = [expression[2], ...edges.map((_, i) => expression[4 + 2 * i])];
  for (let i = 1; i < cols.length; i++) assert.notEqual(cols[i], cols[i - 1]);
  // too many steps: none (shade smoothly instead)
  assert.equal(steppedStyle([[0, "#000000"], [100, "#ffffff"]], 0.1), null);
});

test("the fishing style goes through filterColourStyle for sea layers only", () => {
  const f = { lo: 18, hi: 22, tg: 20, blo: 19, bhi: 21 };
  const sea = seaStyleFor(LAYERS.sst, "warm", 0.25);
  assert.deepEqual(sea, { palette: WARM, line: "#ffffff", step: 0.25, edges: null }, "the old name still works");
  const { expression } = filterColourStyle(LAYERS.sst, f, "smooth", sea);
  assert.equal(expression[0], "step");
  assert.equal(filterColourStyle(LAYERS.sst, f, "smooth", seaStyleFor(LAYERS.sst, "warm-smooth", 0.25)).expression[0], "interpolate");
  assert.equal(seaStyleFor(LAYERS.sst, "rainbow", 0.25), null, "rainbow: as before");
  assert.equal(seaStyleFor(LAYERS.wind, "tailored", 0.25), null, "weather layers keep their fixed scales");
  assert.equal(seaStyleFor(LAYERS.sss, "tailored", 0.1).palette, HALINE, "salinity has its own");
  assert.equal(seaStyleFor(LAYERS.sss, "thermal", 0.1).palette, HALINE, "thermal is for temperature only");
  assert.equal(seaStyleFor(LAYERS.sst, "thermal", 0.1).palette, THERMAL);
  assert.equal(seaStyleFor(LAYERS.sst, "nonsense", 0.5).palette, WARM, "unknown: the default");
  assert.equal(seaStyleKey("warm-smooth"), "tailored-smooth");
  for (const k of Object.keys(SEA_STYLES)) assert.ok(SEA_STYLES[k]);
});

test("isotherms: heavier every few steps, labelled on every line when few", () => {
  assert.equal(majorStep(0.1), 0.5);
  assert.equal(majorStep(0.2), 1);
  assert.equal(majorStep(0.25), 1);
  assert.equal(majorStep(0.5), 2);
  const line = (v) => ({ type: "Feature", properties: { hpa: v }, geometry: { type: "LineString", coordinates: [[0, 0], [1, 1]] } });
  const few = isothermProps([19.5, 20, 20.5].map(line), 0.5, "°");
  assert.deepEqual(few.map((x) => [x.properties.major, x.properties.lab, x.properties.t]), [[0, 1, "19.5°"], [1, 1, "20°"], [0, 1, "20.5°"]]);
  const vals = Array.from({ length: 21 }, (_, i) => +(19 + i * 0.1).toFixed(1));
  const many = isothermProps(vals.map(line), 0.1);
  assert.deepEqual(many.filter((x) => x.properties.lab).map((x) => x.properties.hpa), [19, 19.5, 20, 20.5, 21]);
});

// a curved front: 1.5 °C over a few km, on a gentle slope with a little noise
function frontGrid(noise = 0.03) {
  const ni = 120, nj = 80, values = [];
  for (let j = 0; j < nj; j++) for (let i = 0; i < ni; i++) {
    const xf = 50 + 15 * Math.sin(j / 12);
    values.push(19 + 1.5 / (1 + Math.exp(-(i - xf) / 1.2)) + noise * Math.sin(i * 7.1 + j * 3.3) + 0.002 * i);
  }
  return { ni, nj, values, lon0: 173, lat0: -35, dlon: 0.01, dlat: 0.01 };
}

test("temperature breaks: one thin line along a front, none on a gentle slope", () => {
  const g = frontGrid();
  const lines = frontLines(g, ...BREAK_SENS.normal);
  assert.equal(lines.length, 1);
  const [f] = lines;
  assert.equal(f.geometry.type, "LineString");
  assert.ok(f.properties.km > 70, "runs the length of the front");
  assert.ok(f.properties.g > 0.1 && f.properties.gmax >= f.properties.g);
  // it sits on the front: each point within a cell or two of where the front is
  for (const [lon, lat] of f.geometry.coordinates) {
    const i = (lon - 173) / 0.01, j = (lat + 35) / 0.01;
    assert.ok(Math.abs(i - (50 + 15 * Math.sin(j / 12))) < 2.5, `at ${i.toFixed(1)}, ${j.toFixed(1)}`);
  }
  // only the slope: nothing
  const flat = { ...g, values: g.values.map((_, k) => 19 + 0.002 * (k % 120)) };
  assert.equal(frontLines(flat, ...BREAK_SENS.sensitive).length, 0);
  // missing points don't break it
  const holes = { ...g, values: g.values.map((v, k) => (k % 97 === 0 ? null : v)) };
  assert.ok(frontLines(holes).length >= 1);
  assert.deepEqual(frontLines({ ni: 3, nj: 3, values: [1, 2, 3, 4, 5, 6, 7, 8, 9], lon0: 0, lat0: 0, dlon: 1, dlat: 1 }), []);
});

test("equalised colours: even shares of the water, rising, ends kept", () => {
  const vals = [...Array(900)].map((_, k) => 19 + (k < 800 ? (k / 800) * 0.4 : 0.4 + ((k - 800) / 100) * 1.6));
  const q = equalStops(vals, 19, 21, 5);
  assert.equal(q[0], 19);
  assert.equal(q.at(-1), 21);
  for (let k = 1; k < q.length; k++) assert.ok(q[k] > q[k - 1]);
  assert.ok(q[1] < 19.2 && q[2] < 19.3 && q[3] < 19.4, "most colours go where most of the water is");
  assert.equal(equalStops([19, 20], 19, 21, 5), null, "too few values");
  const tied = equalStops(Array(100).fill(21), 19, 21, 5);
  for (let k = 1; k < tied.length; k++) assert.ok(tied[k] > tied[k - 1] && tied[k] <= 21);
  const sc = fishingScale({ lo: 18, hi: 22, blo: 19, bhi: 21 }, WARM, equalStops(vals, 19, 21, WARM.length));
  for (let k = 1; k < sc.length; k++) assert.ok(sc[k][0] > sc[k - 1][0], "scale still rising");
});

test("tailored colours: each sea layer its own palette, steps on the log layers' tidy values", () => {
  assert.deepEqual(seaStyleChoices(LAYERS.sst).map((c) => c.key), ["tailored", "tailored-smooth", "thermal", "rainbow"]);
  assert.equal(seaStyleChoices(LAYERS.sst)[0].label, "Warm, in steps");
  assert.deepEqual(seaStyleChoices(LAYERS.chl).map((c) => c.key), ["tailored", "tailored-smooth", "rainbow"]);
  assert.deepEqual(seaStyleChoices(LAYERS.ssh).map((c) => c.key), ["tailored", "rainbow"], "no steps without contours");
  assert.deepEqual(seaStyleChoices(LAYERS.wind), []);
  for (const k of Object.keys(LAYERS)) if (LAYERS[k].ocean && LAYERS[k].scale && !LAYERS[k].rgb && !LAYERS[k].cat) assert.ok(LAYERS[k].pal, `${k} has a palette`);
  // chlorophyll: flat between 0.1, 0.15, 0.2, 0.3 … mg/m³ (log10)
  const chl = seaStyleFor(LAYERS.chl, "tailored", null);
  assert.equal(chl.palette, ALGAE);
  const f = { lo: -1.2, hi: 0.3 };
  const { expression } = filterColourStyle(LAYERS.chl, f, "smooth", chl);
  assert.equal(expression[0], "step");
  const edges = [];
  for (let i = 3; i < expression.length; i += 2) edges.push(+(10 ** expression[i]).toFixed(3));
  assert.deepEqual(edges, [0.07, 0.1, 0.15, 0.2, 0.3, 0.5, 0.7, 1, 1.5]);
  assert.equal(filterColourStyle(LAYERS.chl, f, "smooth", seaStyleFor(LAYERS.chl, "tailored-smooth", null)).expression[0], "interpolate");
  // sea surface height keeps its values, recoloured: white at zero, blue below, red above
  const ssh = recoloured(LAYERS.ssh, BALANCE);
  assert.deepEqual(ssh.scale.map(([v]) => v), LAYERS.ssh.scale.map(([v]) => v));
  assert.equal(ssh.scale[0][1], BALANCE[0]);
  assert.equal(ssh.scale.at(-1)[1], BALANCE.at(-1));
  assert.equal(recoloured(LAYERS.current, SPEED).scale[0][1], SPEED[0]);
});

test("marine heatwave categories: flat colours, none left clear, in words; not filtered", () => {
  const l = LAYERS.mhw;
  assert.equal(l.min, 1);
  assert.equal(filterable(l), false);
  assert.deepEqual(l.cat.map(([v]) => v), [1, 2, 3, 4, 5]);
  assert.equal(mhwText(0), "No heatwave");
  assert.equal(mhwText(2), "Heatwave: strong (category 2)");
  assert.equal(mhwText(4.2), "Heatwave: extreme (category 4)");
  // new sea layers: the anomaly diverges about zero, seabed temperature warm like the sea temperature
  assert.equal(TAILORED.ssta, BALANCE);
  assert.equal(TAILORED.bottomt, WARM);
  assert.ok(LAYERS.zooc.log && LAYERS.bottomt.auto);
});

test("front lines from the currents: one line along a ridge, none on a flat field", () => {
  const ni = 60, nj = 50, values = [];
  for (let j = 0; j < nj; j++) for (let i = 0; i < ni; i++) { const d = (i - j - 5) / Math.SQRT2; values.push(0.05 + 0.3 * Math.exp(-(d * d) / 4)); }
  const gs = { ni, nj, values, lon0: 170, lat0: -42, dlon: 0.04, dlat: 0.04 };
  const r = ridgeLines(gs);
  assert.equal(r.length, 1);
  assert.ok(r[0].properties.km > 200, `${r[0].properties.km}`);
  // it runs along the diagonal: each point about 5 cells east of the line i = j
  for (const [lon, lat] of r[0].geometry.coordinates.slice(3, -3)) {
    const i = (lon - 170) / 0.04, j = (lat + 42) / 0.04;
    assert.ok(Math.abs(i - j - 5) < 1.5, `${i} ${j}`);
  }
  assert.equal(ridgeLines({ ...gs, values: values.map(() => 0.3) }).length, 0);
  // too weak for the strong setting
  assert.equal(ridgeLines({ ...gs, values: values.map((v) => v * 0.5) }, 0.2, 0.3).length, 0);
});

test("eddies: an outline round each numbered patch, tracks up to the time, labels where an eddy is that day", () => {
  const ni = 20, nj = 20, values = new Array(ni * nj).fill(0);
  for (let j = 4; j < 9; j++) for (let i = 4; i < 9; i++) values[j * ni + i] = 3; // warm core eddy 3
  for (let j = 12; j < 16; j++) for (let i = 12; i < 16; i++) values[j * ni + i] = -7; // cold core eddy 7
  const grid = { ni, nj, values, lon0: 170, lat0: -42, dlon: 0.1, dlat: 0.1 };
  const day = 86400, t = 10 * day;
  const tracks = [
    { id: 3, sign: 1, days: [[7 * day, 170.4, -41.4, 30], [8 * day, 170.5, -41.4, 30], [9 * day, 170.55, -41.4, 30], [10 * day, 170.6, -41.4, 30], [11 * day, 170.7, -41.4, 30]] },
    { id: 7, sign: -1, days: [[10 * day, 171.35, -40.65, 25]] },
    { id: 9, sign: 1, days: [[5 * day, 171, -41, 20], [6 * day, 171.1, -41, 20]] },
  ];
  const f = eddyFeatures(grid, tracks, t, 5 * day);
  assert.equal(f.outlines.length, 2);
  assert.deepEqual(f.outlines.map((o) => o.properties.sign).sort(), [-1, 1]);
  // a closed ring round the warm one, inside the grid cells 3.5–8.5
  const warm = f.outlines.find((o) => o.properties.sign === 1).geometry.coordinates;
  assert.deepEqual(warm[0], warm.at(-1));
  for (const [lon] of warm) assert.ok(lon > 170.34 && lon < 170.86, `${lon}`);
  // tracks: eddy 3 up to day 10 (four points), eddy 9 is gone but its track stays
  const t3 = f.tracks.find((x) => x.properties.id === 3);
  assert.equal(t3.geometry.coordinates.length, 4);
  assert.ok(f.tracks.some((x) => x.properties.id === 9));
  // labels: only the eddies there that day; eddy 3 seen for 4 days
  assert.deepEqual(f.labels.map((l) => l.properties.text).sort(), ["Cold core, 1 day", "Warm core, 4 days"]);
  // a track starting on the file's first day may be older than the file
  assert.equal(eddyFeatures(grid, tracks, t, 7 * day).labels.find((l) => l.properties.id === 3).properties.text, "Warm core, 4+ days");
});

test("when a chlorophyll reading was seen, in words", () => {
  const now = Date.UTC(2026, 11, 14, 3, 0) / 1000; // 14 Dec 16:00 in NZ
  assert.equal(seenWhen(now - 3600, now), "today");
  assert.equal(seenWhen(now - 26 * 3600, now), "yesterday");
  assert.match(seenWhen(now - 3 * 86400, now), /11 Dec|Dec 11/);
  assert.match(seenWhen(now - 3 * 86400, now), /3 d ago$/);
  assert.ok(CHL_CUT_LAYERS.has("chl") && !CHL_CUT_LAYERS.has("sst"));
  assert.equal(CHL_CUT_DEPTH, 50);
});

test("water clarity and true colour", () => {
  // clarity: a log layer with its own palette, hidden inside 50 m like chlorophyll
  assert.ok(LAYERS.clarity.log && LAYERS.clarity.ocean && LAYERS.clarity.params[0] === "Kd490");
  assert.equal(TAILORED.clarity, CLEARPAL);
  assert.ok(CHL_CUT_LAYERS.has("clarity") && !CHL_CUT_LAYERS.has("colour"));
  assert.deepEqual(seaStyleChoices(LAYERS.clarity).map((c) => c.key), ["tailored", "tailored-smooth", "rainbow"]);
  // true colour: no filter, no palettes to choose
  assert.ok(!filterable(LAYERS.colour));
  assert.deepEqual(seaStyleChoices(LAYERS.colour), []);
  assert.deepEqual(unpackRgb(40 * 65536 + 70 * 256 + 200), [40, 70, 200, 255]);
  assert.deepEqual(unpackRgb(0), [0, 0, 0, 255]);
  // the key follows the brightness
  const key = trueColourKey(0.5);
  assert.deepEqual(key.map((k) => k[0]), ["Clear ocean", "Plankton", "Silt, runoff"]);
  assert.notEqual(trueColourKey(0.9)[0][1], key[0][1]);
});

test("lines that held: kept where every earlier day had a line close by", () => {
  const grid = { lon0: 170, lat0: -42, dlon: 0.02, dlat: 0.02, ni: 101, nj: 101 };
  const line = (lat, lon0 = 170.2, lon1 = 171.6) => ({ type: "Feature", properties: { g: 0.3 }, geometry: { type: "LineString", coordinates: Array.from({ length: 50 }, (_, n) => [lon0 + ((lon1 - lon0) * n) / 49, lat]) } });
  const today = [line(-41.0)];
  // yesterday 2 km north of today's line (held), the day before only over the western half
  const held = heldLines(today, [[line(-40.982)], [line(-41.0, 170.2, 170.9)]], grid);
  assert.equal(held.length, 1);
  const c = held[0].geometry.coordinates;
  assert.ok(c[0][0] < 170.3 && c.at(-1)[0] < 171.0 && c.at(-1)[0] > 170.8, JSON.stringify([c[0], c.at(-1)]));
  assert.equal(held[0].properties.days, 3);
  assert.equal(held[0].properties.g, 0.3);
  // a day with the line 30 km away: nothing held
  assert.equal(heldLines(today, [[line(-40.73)]], grid).length, 0);
  // a day with no lines at all: nothing held
  assert.equal(heldLines(today, [[]], grid).length, 0);
  assert.deepEqual(heldLines([], [[line(-41)]], grid), []);
});

test("lines that held: the earlier days must all be in the file", () => {
  const day = 86400, t = 20 * day;
  const s = { params: [{ param: "Ftle", times: [17 * day, 18 * day, 19 * day, 20 * day, 21 * day] }, { param: "SeaTemp", times: [20 * day] }] };
  assert.deepEqual(pastDayTimes(s, "Ftle", t, 4), [19 * day, 18 * day, 17 * day]);
  assert.equal(pastDayTimes(s, "Ftle", t, 5), null);
  assert.equal(pastDayTimes(s, "SeaTemp", t, 2), null);
  // daily means stamped at noon still match a chart time at midnight
  assert.deepEqual(pastDayTimes({ params: [{ param: "Ftle", times: [19 * day + 43200] }] }, "Ftle", t, 2), [19 * day + 43200]);
  assert.ok(HELD_DAYS.includes(4) && HELD_DAYS.includes(0));
});

test("front-line strength in words and the days followed back", () => {
  assert.equal(ftleStrength(0.05), "none");
  assert.equal(ftleStrength(0.1), "weak");
  assert.equal(ftleStrength(0.2), "moderate");
  assert.equal(ftleStrength(0.35), "strong");
  assert.equal(ftleStrength(null), null);
  assert.deepEqual(withFrontsDays("cmems_phy", ["sst", "fronts"], 3), ["sst", "fronts", "fronts_days:3"]);
  assert.deepEqual(withFrontsDays("cmems_phy", ["sst", "fronts", "fronts_days:3"], 7), ["sst", "fronts", "fronts_days:5"]);
  assert.deepEqual(withFrontsDays("cmems_phy", ["sst"], 3), ["sst"]);
  assert.deepEqual(withFrontsDays("mur_sst", ["sst"], 3), ["sst"]);
});

test("front lines are split where their strength changes", () => {
  // a straight ridge along a row, weak in the west, strong in the east
  const ni = 60, nj = 21, values = [];
  for (let j = 0; j < nj; j++) for (let i = 0; i < ni; i++) {
    const peak = i < 30 ? 0.13 : 0.4;
    values.push(Math.max(0, peak - 0.03 * Math.abs(j - 10)));
  }
  const gs = { lon0: 170, lat0: -42, dlon: 0.04, dlat: 0.04, ni, nj, values };
  const lines = ridgeLines(gs, 0.07, 0.12);
  const classes = new Set(lines.map((f) => f.properties.cls));
  assert.ok(classes.has(1) && classes.has(3), JSON.stringify(lines.map((f) => [f.properties.cls, f.properties.g])));
  // the stretches join: each one starts where the one before it ended
  // (the step in this field makes a second line across it, so count the joins rather than demand them all)
  let joins = 0;
  for (let n = 1; n < lines.length; n++) if (String(lines[n].geometry.coordinates[0]) === String(lines[n - 1].geometry.coordinates.at(-1))) joins++;
  assert.ok(joins >= lines.length - 2, `${joins} joins in ${lines.length} stretches`);
  // and each is one class, its mean inside that class's range (strong ones well above weak)
  assert.ok(lines.filter((f) => f.properties.cls === 3).every((f) => f.properties.g >= 0.3));
  assert.equal(ftleClass(0.1), 1);
  assert.equal(ftleClass(0.2), 2);
  assert.equal(ftleClass(0.3), 3);
});

test("front lines are cut where they cross land", () => {
  // a 10 × 4 grid of 0.1° cells, land in columns 4 and 5
  const row = "0000110000";
  const land = { lon0: 170, lat0: -42, dlon: 0.1, dlat: 0.1, ni: 10, nj: 4, land: row.repeat(4) };
  const line = { type: "Feature", properties: { cls: 2 }, geometry: { type: "LineString", coordinates: Array.from({ length: 11 }, (_, k) => [170.02 + k * 0.096, -41.85]) } };
  const out = cutOnLand([line], land);
  assert.equal(out.length, 2);
  assert.ok(out.every((f) => f.properties.cls === 2));
  assert.ok(out[0].geometry.coordinates.at(-1)[0] < 170.4 && out[1].geometry.coordinates[0][0] >= 170.6, JSON.stringify(out.map((f) => f.geometry.coordinates)));
  // no grid (no charts): unchanged
  assert.deepEqual(cutOnLand([line], null), [line]);
  // a line east of 180° against a grid given west of it
  const east = { lon0: 179.5, lat0: -42, dlon: 0.1, dlat: 0.1, ni: 10, nj: 4, land: "0000011111".repeat(4) };
  const across = { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: [[179.55, -41.85], [179.65, -41.85], [-179.95, -41.85], [-179.85, -41.85]] } };
  assert.deepEqual(cutOnLand([across], east)[0].geometry.coordinates, [[179.55, -41.85], [179.65, -41.85]]);
});
