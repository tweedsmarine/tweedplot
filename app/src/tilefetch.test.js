import test from "node:test";
import assert from "node:assert/strict";
import { setupTileFetch, tileUrl, PROTOCOL } from "./tilefetch.js";

function harness(fetchImpl) {
  let loader = null;
  const calls = [];
  const runs = [];
  setupTileFetch({ addProtocol: (name, fn) => { assert.equal(name, PROTOCOL); loader = fn; } }, {
    invokeFn: (cmd, args) => { calls.push([cmd, args]); return Promise.resolve(0); },
    fetchFn: fetchImpl,
    later: (f) => runs.push(f),
  });
  return { load: (url, ac) => loader({ url }, ac), calls, flush: () => runs.splice(0).forEach((f) => f()) };
}

test("a tile comes back as its bytes, an error status as an error", async () => {
  const h = harness(async (url) => (url.includes("/5/") ? { ok: false, status: 500, statusText: "x" } : { ok: true, arrayBuffer: async () => new Uint8Array([1, 2]).buffer }));
  const r = await h.load(tileUrl("http://chart.localhost/3/1/2.pbf?s=a"), new AbortController());
  assert.deepEqual([...new Uint8Array(r.data)], [1, 2]);
  await assert.rejects(h.load(tileUrl("http://chart.localhost/5/1/2.pbf"), new AbortController()), (e) => e.status === 500);
  h.flush();
  assert.equal(h.calls.length, 0, "nothing given up, nothing cancelled");
});

test("tiles given up are cancelled in one call, by path", async () => {
  const pending = [];
  const h = harness((url, { signal }) => new Promise((ok, no) => { pending.push(ok); signal.addEventListener("abort", () => no(new DOMException("aborted", "AbortError"))); }));
  const a = new AbortController(), b = new AbortController(), c = new AbortController();
  const pa = h.load(tileUrl("http://chart.localhost/12/4024/2559.pbf?s=x"), a);
  const pb = h.load(tileUrl("http://chart.localhost/pbathy/12/1/2.png?s=x&r=3"), b);
  const pc = h.load(tileUrl("http://chart.localhost/12/4024/2560.pbf?s=x"), c);
  a.abort(); b.abort();
  await assert.rejects(pa);
  await assert.rejects(pb);
  h.flush();
  assert.deepEqual(h.calls, [["tiles_cancel", { paths: ["/12/4024/2559.pbf", "/pbathy/12/1/2.png"] }]]);
  pending[2]({ ok: true, arrayBuffer: async () => new ArrayBuffer(0) });
  await pc;
  c.abort(); // after it came: nothing to cancel
  h.flush();
  assert.equal(h.calls.length, 1);
});
