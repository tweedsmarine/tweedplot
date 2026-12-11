import { test } from "node:test";
import assert from "node:assert/strict";
import { libKinds, onLibChange } from "./libchange.js";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("kinds from the event, null for anything", () => {
  assert.equal(libKinds({ payload: null }), null);
  assert.deepEqual([...libKinds({ payload: { kinds: ["marks"] } })], ["marks"]);
});

test("runs only for wanted kinds, gathered, once", async () => {
  const runs = [];
  const h = onLibChange(["tracks", "barriers"], 5, (k) => runs.push(k && [...k].sort()));
  h({ payload: { kinds: ["marks"] } });
  await wait(15);
  assert.deepEqual(runs, []);
  h({ payload: { kinds: ["tracks"] } });
  h({ payload: { kinds: ["barriers", "marks"] } });
  await wait(15);
  assert.deepEqual(runs, [["barriers", "tracks"]]);
  h({ payload: { kinds: ["tracks"] } });
  h({ payload: null });
  await wait(15);
  assert.deepEqual(runs, [["barriers", "tracks"], null]);
});
