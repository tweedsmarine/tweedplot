import test from "node:test";
import assert from "node:assert/strict";
import { installFastImageCanvases } from "./canvasfast.js";

test("image canvases ask to be read; canvases on the page and explicit choices are left alone", () => {
  const seen = [];
  const proto = { getContext(type, options) { seen.push([type, options]); return {}; } };
  installFastImageCanvases(proto);
  installFastImageCanvases(proto); // once only
  const make = (isConnected) => Object.assign(Object.create(proto), { isConnected });
  make(false).getContext("2d");
  make(true).getContext("2d");
  make(false).getContext("2d", { willReadFrequently: false, alpha: false });
  make(false).getContext("webgl2");
  assert.deepEqual(seen, [
    ["2d", { willReadFrequently: true }],
    ["2d", undefined],
    ["2d", { willReadFrequently: false, alpha: false }],
    ["webgl2", undefined],
  ]);
});
