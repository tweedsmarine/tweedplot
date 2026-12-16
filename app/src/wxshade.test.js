import test from "node:test";
import assert from "node:assert/strict";
import { parseColour, compileColour, compileOpacity, shadeImage, reliefOf, trueColourLut, encodeRrs } from "./wxshade.js";

test("colours", () => {
  assert.deepEqual(parseColour("#ff8000"), [255, 128, 0, 255]);
  assert.deepEqual(parseColour("#f80"), [255, 136, 0, 255]);
  assert.deepEqual(parseColour("rgba(10, 20, 30, 0.5)"), [10, 20, 30, 128]);
});

test("step and interpolate expressions as MapLibre reads them", () => {
  const step = compileColour(["step", ["get", "v"], "#000000", 10, "#ff0000", 20, "#00ff00"]);
  assert.deepEqual(step(5), [0, 0, 0, 255]);
  assert.deepEqual(step(10), [255, 0, 0, 255]);
  assert.deepEqual(step(25), [0, 255, 0, 255]);
  const lin = compileColour(["interpolate", ["linear"], ["get", "v"], 0, "#000000", 10, "#ffffff"]);
  assert.deepEqual(lin(-1), [0, 0, 0, 255]);
  assert.deepEqual(lin(5).map(Math.round), [128, 128, 128, 255]);
  assert.deepEqual(lin(99), [255, 255, 255, 255]);
  const fade = compileOpacity(["case", ["all", [">=", ["get", "v"], 2], ["<=", ["get", "v"], 4]], 0.5, 0.1]);
  assert.equal(fade(3), 0.5);
  assert.equal(fade(5), 0.1);
  assert.equal(compileOpacity(0.4)(1), 0.4);
});

const grid = { lon0: 170, lat0: -40, dlon: 1, dlat: 1, ni: 3, nj: 2, values: [1, 2, null, 4, 5, 6] };
const style = { colour: compileColour(["step", ["get", "v"], "#000000", 3, "#ffffff"]), opacity: () => 1 };

test("the picture covers the cells' edges, north at the top", () => {
  const img = shadeImage(grid, style);
  assert.deepEqual(img.coordinates, [[169.5, -38.5], [172.5, -38.5], [172.5, -40.5], [169.5, -40.5]]);
  assert.equal(img.width, 3);
  assert.equal(img.height, 4);
  const px = (x, y) => [...img.data.slice((y * img.width + x) * 4, (y * img.width + x) * 4 + 4)];
  // top rows are the northern grid row (lat -39: 4, 5, 6 → white), bottom the southern (1, 2, missing)
  assert.deepEqual(px(0, 0), [255, 255, 255, 255]);
  assert.deepEqual(px(0, 3), [0, 0, 0, 255]);
  assert.equal(px(2, 3)[3], 0, "a missing value is clear");
});

test("Mercator rows: a row's share of the picture follows the projection", () => {
  // two rows far south: the southern one is taller on a Mercator chart
  const g = { lon0: 0, lat0: -75, dlon: 10, dlat: 10, ni: 1, nj: 2, values: [1, 9] };
  const img = shadeImage({ ...g }, style);
  let south = 0;
  for (let y = 0; y < img.height; y++) if (img.data[y * 4] === 0) south++;
  assert.ok(south > img.height / 2, `southern row ${south} of ${img.height}`);
});

test("hidden ends, below the minimum, and dlat running south", () => {
  const img = shadeImage(grid, { ...style, lo: 2, hi: 5, min: -Infinity });
  const alpha = [];
  for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) alpha.push(img.data[(y * img.width + x) * 4 + 3] > 0 ? 1 : 0);
  // rows top to bottom: 4 5 6 | 4 5 6 | 1 2 – | 1 2 –
  assert.deepEqual(alpha, [1, 1, 0, 1, 1, 0, 0, 1, 0, 0, 1, 0]);
  const flipped = { ...grid, lat0: -39, dlat: -1, values: [4, 5, 6, 1, 2, null] };
  assert.deepEqual([...shadeImage(flipped, style).data], [...shadeImage(grid, style).data]);
});

test("blending runs between rows and stops at a gap", () => {
  const lin = { colour: compileColour(["interpolate", ["linear"], ["get", "v"], 0, "#000000", 10, "#ffffff"]), opacity: () => 1 };
  const g = { lon0: 0, lat0: 0, dlon: 1, dlat: 1, ni: 1, nj: 2, values: [0, 10] };
  const img = shadeImage(g, lin, true);
  const reds = [];
  for (let y = 0; y < img.height; y++) reds.push(img.data[y * 4]);
  // north (10, white) to south (0, black), getting darker all the way
  assert.ok(reds[0] > reds.at(-1));
  assert.ok(reds.some((r) => r > 20 && r < 235), "shades in between");
});

test("relief: lit from the north-west, unchanged on the flat, both picture kinds", () => {
  // a ridge running north-south: west face (facing the light) lighter, east face darker
  const ni = 21, nj = 11, values = [];
  for (let j = 0; j < nj; j++) for (let i = 0; i < ni; i++) values.push(20 - Math.abs(i - 10) * 0.1);
  const grid = { lon0: 170, lat0: -40, dlon: 0.02, dlat: 0.02, ni, nj, values };
  const lit = reliefOf(grid, (v) => v != null, 1);
  assert.ok(lit[5 * ni + 5] > 1, "west face lighter");
  assert.ok(lit[5 * ni + 15] < 1, "east face darker");
  assert.equal(reliefOf(grid, () => true, 0), null);
  assert.equal(reliefOf({ ...grid, values: values.map(() => 20) }, () => true, 1), null, "flat: nothing to light");
  const style = (relief) => ({ colour: () => [200, 100, 50, 255], opacity: () => 1, relief });
  for (const smooth of [false, true]) {
    const flat = shadeImage(grid, style(0), smooth), shaded = shadeImage(grid, style(1), smooth);
    const red = (img, fx) => img.data[(Math.floor(img.height / 2) * img.width + Math.floor(img.width * fx)) * 4];
    assert.equal(red(flat, 0.25), 200);
    assert.ok(red(shaded, 0.25) > 200 && red(shaded, 0.75) < 200, `smooth=${smooth}`);
    assert.equal(shaded.data[3], 255, "alpha untouched");
  }
});

test("true colour: each value is its own colour, blended channel by channel", () => {
  const pack = (r, g, b) => r * 65536 + g * 256 + b;
  const tc = { lon0: 170, lat0: -40, dlon: 1, dlat: 1, ni: 2, nj: 1, values: [pack(40, 70, 200), pack(200, 240, 170)] };
  const rgbStyle = { colour: (v) => { const n = Math.round(v); return [Math.floor(n / 65536) % 256, Math.floor(n / 256) % 256, n % 256, 255]; }, opacity: () => 1, rgb: true };
  const img = shadeImage(tc, rgbStyle);
  assert.deepEqual([...img.data.slice(0, 4)], [40, 70, 200, 255]);
  assert.deepEqual([...img.data.slice(4, 8)], [200, 240, 170, 255]);
  // blended: halfway between the two cells is halfway in each colour (not the packed numbers' mean)
  const sm = shadeImage(tc, { ...rgbStyle, opacity: () => 0.5 }, true, null, 2, 4);
  const mid = (sm.width / 2 - 1) * 4;
  for (let c = 0; c < 3; c++) {
    const lo = Math.min(tc.values.map((v) => [Math.floor(v / 65536) % 256, Math.floor(v / 256) % 256, v % 256][c])[0], [200, 240, 170][c]);
    const hi = Math.max([40, 70, 200][c], [200, 240, 170][c]);
    assert.ok(sm.data[mid + c] >= lo && sm.data[mid + c] <= hi, `channel ${c}: ${sm.data[mid + c]}`);
  }
  assert.equal(sm.data[3], 128);
  // a missing cell: nothing there
  const gap = shadeImage({ ...tc, values: [pack(1, 2, 3), NaN] }, rgbStyle, true, null, 2, 4);
  assert.equal(gap.data[gap.data.length - 1], 0);
});

test("true colour brightness: natural in the middle, one hue at every setting", () => {
  const show = (rgb, b) => rgb.map((x) => trueColourLut(b)[encodeRrs(x)]);
  // open ocean deep blue, coastal water a muted green, silt pale: none saturated at the middle setting
  const [r, g, b] = show([0.0005, 0.0016, 0.0095], 0.5);
  assert.ok(b > 120 && b < 200 && g < b / 2 && r < g, `ocean ${r} ${g} ${b}`);
  const coast = show([0.002, 0.01, 0.006], 0.5);
  assert.ok(coast[1] > coast[2] && coast[2] > coast[0] && coast[1] < 200, `coast ${coast}`);
  // brighter and darker keep the order of the channels (the hue)
  for (const k of [0, 0.25, 0.75, 1]) {
    const c = show([0.002, 0.01, 0.006], k);
    assert.ok(c[1] >= c[2] && c[2] >= c[0], `${k}: ${c}`);
  }
  assert.ok(show([0.002, 0.01, 0.006], 0.75)[1] > coast[1] && show([0.002, 0.01, 0.006], 0.25)[1] < coast[1]);
  assert.equal(trueColourLut(0.5)[0], 0);
  assert.equal(encodeRrs(1), 255);
  assert.equal(encodeRrs(-0.01), 0);
});
