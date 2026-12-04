import test from "node:test";
import assert from "node:assert/strict";

test("one search per frame sets and clears the cursor", async () => {
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  const { hoverCursor } = await import("./hover.js");
  let under = []; // layer ids under the cursor, top first
  let searches = 0;
  const canvas = { style: { cursor: "" }, addEventListener() {} };
  const handlers = [];
  const map = {
    getCanvas: () => canvas,
    getLayer: (id) => id !== "gone",
    on: (t, fn) => { if (t === "mousemove") handlers.push(fn); },
    queryRenderedFeatures: (pt, { layers }) => { searches++; return under.filter((id) => layers.includes(id)).map((id) => ({ layer: { id } })); },
  };
  let dragging = false;
  hoverCursor(map, ["marks", "gone"], "pointer", () => !dragging);
  hoverCursor(map, "anchor", "grab");
  const move = async () => { for (let i = 0; i < 5; i++) handlers.forEach((h) => h({ point: { x: 1, y: 1 } })); await new Promise((r) => setTimeout(r, 5)); };

  await move();
  assert.equal(searches, 1, "five moves in a frame: one search");
  assert.equal(canvas.style.cursor, "");
  under = ["marks"]; await move();
  assert.equal(canvas.style.cursor, "pointer");
  under = ["anchor", "marks"]; await move();
  assert.equal(canvas.style.cursor, "grab", "the one on top");
  under = []; await move();
  assert.equal(canvas.style.cursor, "");
  dragging = true; canvas.style.cursor = "grabbing";
  under = ["marks"]; await move();
  under = []; await move();
  assert.equal(canvas.style.cursor, "grabbing", "left alone while dragging");
});
