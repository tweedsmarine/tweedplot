import test from "node:test";
import assert from "node:assert/strict";
import { setupPerfWatch } from "./perfwatch.js";

test("summaries of images made and the settle time after a move", (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const on = {}, logs = [];
  let clock = 0;
  const map = { on: (e, f) => { on[e] = f; }, getZoom: () => 8.24 };
  const w = setupPerfWatch(map, { invokeFn: (_, a) => { logs.push(a.text); return Promise.resolve(); }, now: () => clock });
  const resolve = w.timeImages((id) => { clock += id.startsWith("sec") ? 5 : 1; });
  on.movestart({});
  resolve("sec|abc"); resolve("sec|def"); resolve("sh:1.2");
  on.sourcedata({ sourceId: "chart", tile: { state: "loaded" } });
  clock = 400;
  on.moveend({});
  clock = 1500;
  on.idle();
  t.mock.timers.tick(1000);
  assert.match(logs[0], /settled 1100 ms after the move ended \(moving 400 ms; zoom 8.2\)/);
  assert.match(logs[1], /tiles loaded: chart 1/);
  assert.match(logs[1], /images made: sec 2 in 10 ms, sh 1 in 1 ms/);
  t.mock.timers.tick(1000);
  assert.equal(logs.length, 2, "nothing to say, nothing said");
  on.sourcedata({ sourceId: "chart", tile: { state: "loaded" } });
  t.mock.timers.tick(1000);
  assert.equal(logs.length, 2, "tiles loaded alone aren't worth a line");
});
