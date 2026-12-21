// node tests/verdict.mjs  — checks the verdict rules on hand-made cases and on every machine × use case × limit in the data.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { taskLocal, taskApi, calibrate, calibrationSpread } from "../assets/engine.js";
import { decide, localRange } from "../assets/verdict.js";

// ---------- hand-made cases ----------
const spread = { n: 6, lo: 0.5, med: 2, hi: 10 };
const loc = (totalS, cost, streaming = false) => ({ ok: true, streaming, totalS, prefillS: 0, decodeS: totalS, cost });
const api = (cost, totalS = 5) => ({ ok: true, cost, totalS });
const row = (id, open, s, a, l = open ? { ok: false } : null) => ({ m: { id, open, s }, api: a, loc: l });
const run = (rows, o = {}) => decide(rows, { score: m => m.s, tie: 4, limitS: 300, spread, ...o });
const F = row("F", false, 50, api(1));

let d = run([F, row("A", true, 47, api(0.1), loc(60, 0.01)), row("B", true, 60, api(0.2), loc(9000, 0.5))]);
assert.equal(d.kind, "local"); assert.equal(d.local.m.id, "A"); assert.equal(d.slower.m.id, "B"); assert.equal(d.hosted.m.id, "A");
assert.equal(d.money.verdict, "saves");

d = run([F, row("A", true, 46, api(0.1), loc(60, 0.01))]); assert.equal(d.kind, "local", "a gap equal to tie still counts as equal");
d = run([F, row("A", true, 45.9, api(0.1), loc(60, 0.01))]); assert.equal(d.kind, "cloud");
d = run([F, row("A", true, 47, api(0.1), loc(301, 0.01))]); assert.equal(d.kind, "slow"); assert.equal(d.nearest.m.id, "A"); assert.equal(d.hosted.m.id, "A");
d = run([F, row("A", true, 47, api(0.1))]); assert.equal(d.kind, "norun"); assert.equal(d.nearest, null);
d = run([row("F", false, 50, api(1, 900)), row("A", true, 47, api(0.1, 900), loc(301, 0.01))]); assert.equal(d.kind, "nothing", "the limit applies to APIs too");
d = run([row("F", false, 50, api(1, null))]); assert.equal(d.frontier, null, "no speed data: cannot be shown to meet the limit");
d = run([row("F", false, 50, api(1, null))], { limitS: Infinity }); assert.equal(d.frontier.m.id, "F", "no limit: speed does not matter");
d = run([F, row("A", true, 47, api(0.1, null), loc(60, 0.01))]); assert.equal(d.hosted.m.id, "A", "the local pick is always shown next to its hosted version");
d = run([F, row("U", true, null, api(0.1), loc(10, 0.01))]); assert.equal(d.local, null, "models without a score are ignored");
// streamed: hosted price inside the electricity range → no claim; the likely time decides about the limit
d = run([F, row("A", true, 47, api(0.02), loc(200, 0.01, true))]); assert.equal(d.local.m.id, "A"); assert.equal(d.money.verdict, "unclear");
d = run([F, row("A", true, 47, api(0.001), loc(200, 0.01, true))]); assert.equal(d.money.verdict, "costs");
// a different, cheaper API with at least the local score
d = run([F, row("A", true, 47, api(0.1), loc(60, 0.01)), row("C", true, 48, api(0.05))]); assert.equal(d.cheaper.m.id, "C");

const r = localRange({ ...loc(100, 1, true), prefillS: 20, decodeS: 80 }, spread);
assert.deepEqual([r.lo, r.likely, r.hi], [40, 100, 420]);

// ---------- every combination in the data ----------
const J = p => JSON.parse(readFileSync(new URL(`../data/${p}`, import.meta.url)));
const models = J("models.json").models, allHw = J("hardware.json").hardware, vref = J("models.json")._meta.verbosity.reference_k;
for (const m of models) m.verbosity = m.output_tokens_k ? m.output_tokens_k / vref : null;
const ssd = calibrationSpread(calibrate(J("calibration.json").points, Object.fromEntries(allHw.map(h => [h.id, h]))), true);
assert.ok(ssd.lo <= ssd.med && ssd.med <= ssd.hi);
const mean = (a, b) => a == null || b == null ? null : (a + b) / 2;
const cases = [
  [m => m.bench?.gdppdf, 5, { steps: 1, inputTokens: 7000, toolTokens: 0, outputTokens: 270, reasoningTokens: 1500 }],
  [m => mean(m.bench?.frontiercode, m.bench?.terminalbench), 4, { steps: 40, inputTokens: 15000, toolTokens: 2500, outputTokens: 300, reasoningTokens: 1000 }],
  [m => m.bench?.automationbench, 4, { steps: 25, inputTokens: 20000, toolTokens: 3000, outputTokens: 200, reasoningTokens: 1200 }],
  [m => m.bench?.omniscience, 2, { steps: 1, inputTokens: 500, toolTokens: 0, outputTokens: 300, reasoningTokens: 500 }],
  [m => m.aa_index, 2, { steps: 1, inputTokens: 3000, toolTokens: 0, outputTokens: 500, reasoningTokens: 1000 }]
];
const kinds = {}; let n = 0;
for (const hw of allHw.filter(h => !h.calibration_only)) for (const mode of ["streaming", "fit"]) for (const [score, tie, s] of cases) {
  const scen = { ...s, pricePerKWh: 0.28, kvReuse: true, promptCache: true };
  const rows = models.map(m => ({ m, api: taskApi(m, scen), loc: m.open ? taskLocal(m, hw, scen, { mode, ssdSlowdown: ssd.med }) : null }));
  let before = -Infinity;
  for (const limitS of [60, 300, 900, 3600, 28800, 86400, Infinity]) {
    const v = decide(rows, { score, tie, limitS, spread: ssd }); n++; kinds[v.kind] = (kinds[v.kind] ?? 0) + 1;
    if (v.local) {
      assert.ok(v.local.t.likely <= limitS && v.local.t.lo <= v.local.t.likely && v.local.t.likely <= v.local.t.hi);
      assert.ok(v.local.s >= before, "a longer wait never gives a worse local model"); before = v.local.s;
      assert.ok(!v.slower || (v.slower.s > v.local.s && v.slower.t.likely > limitS));
    }
    if (limitS === Infinity) assert.equal(v.slower, null);
    if (v.cheaper) assert.ok(v.cheaper.s >= (v.local ?? v.hosted).s && v.cheaper.api.cost < (v.hosted?.api.cost ?? Infinity));
  }
}
console.log(`ok: ${n} combinations`, kinds);
