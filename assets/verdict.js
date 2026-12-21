// Which option wins for one run: a local model, the same model from a host, or the best frontier API.
// Pure functions, no DOM: used by app.js and tests/verdict.mjs.
//
// A "row" is { m, api, loc }: a model with its taskApi and taskLocal results (engine.js).

// Time and electricity of a local run as a range. When experts stream from the SSD, the engine's speed is off by
// a wide margin against independent colibri measurements; `spread` holds those predicted/measured ratios (lo, med, hi).
// taskLocal already applied the median (ssdSlowdown), so loc.totalS is the likely time and the ends are lo/med and hi/med
// of it. The ratios were measured on generation, so only generation is scaled. Models that fit in memory keep the point
// estimate: there is one independent measurement (1.17×), too few for a range.
export function localRange(loc, spread) {
  if (!loc.streaming || !spread) return { uncertain: false, lo: loc.totalS, likely: loc.totalS, hi: loc.totalS, costLo: loc.cost, costHi: loc.cost };
  const at = r => loc.prefillS + loc.decodeS * r / spread.med, costAt = s => loc.cost * s / loc.totalS;
  const lo = at(spread.lo), hi = at(spread.hi);
  return { uncertain: true, lo, likely: loc.totalS, hi, costLo: costAt(lo), costHi: costAt(hi) };
}

const round1 = v => Math.round(v * 10) / 10;

// opts: score(m) → quality or null; tie = score difference the benchmark cannot resolve;
//       limitS = longest acceptable wait in seconds; spread = see localRange
// Returns { kind, local, slower, nearest, hosted, frontier, cheaper, gap, money }:
//   kind      "local"    a local model in time matches the best frontier score within `tie`
//             "cloud"    a local model finishes in time but scores lower
//             "slow"     open models run here, none within the limit
//             "norun"    no scored open model runs here
//             "nothing"  neither local nor frontier finishes within the limit
//   local     best-scoring local model that finishes in time (streamed models: by the likely time, not the best case)
//   slower    better-scoring local model that needs longer than the limit
//   nearest   fastest local model, when none is in time
//   hosted    the local model from a host; without a local pick, the best open-weight model from a host
//   cheaper   cheapest API scoring at least as high as `hosted`, when that is another model
export function decide(rows, { score, tie, limitS, spread }) {
  const scored = rows.map(r => ({ ...r, s: score(r.m) })).filter(r => r.s != null);
  const best = (a, b) => b.s - a.s;
  const locals = scored.filter(r => r.loc?.ok).map(r => ({ ...r, t: localRange(r.loc, spread) }));
  const inTime = locals.filter(r => r.t.likely <= limitS), late = locals.filter(r => r.t.likely > limitS);
  const local = inTime.sort((a, b) => best(a, b) || a.t.likely - b.t.likely)[0] ?? null;
  const slower = local ? late.filter(r => r.s > local.s).sort((a, b) => best(a, b) || a.t.likely - b.t.likely)[0] ?? null : null;
  const nearest = local ? null : [...locals].sort((a, b) => a.t.likely - b.t.likely)[0] ?? null;

  // with a limit set, a model without a published speed cannot be shown to meet it, so it is not proposed
  const apis = scored.filter(r => r.api?.ok && (r.api.totalS ?? Infinity) <= limitS);
  const cheapest = (a, b) => a.api.cost - b.api.cost;
  const frontier = apis.filter(r => !r.m.open).sort((a, b) => best(a, b) || cheapest(a, b))[0] ?? null;
  const hosted = local ? (local.api?.ok ? local : null) : apis.filter(r => r.m.open).sort((a, b) => best(a, b) || cheapest(a, b))[0] ?? null;
  const floor = local?.s ?? hosted?.s;
  const top = floor == null ? null : apis.filter(r => r.s >= floor).sort((a, b) => cheapest(a, b) || best(a, b))[0];
  const cheaper = top && top.m !== hosted?.m && (!hosted || top.api.cost < hosted.api.cost) ? top : null;

  const gap = local && frontier ? round1(frontier.s - local.s) : null;
  const kind = local ? (gap == null || gap <= tie ? "local" : "cloud")
    : !frontier && !hosted ? "nothing" : locals.length ? "slow" : "norun";

  // electricity against the hosted price of the same model, per run; "unclear" when the range spans the hosted price
  let money = null;
  if (local && hosted) {
    const h = hosted.api.cost;
    money = { save: h - local.loc.cost, verdict: h > local.t.costHi ? "saves" : h < local.t.costLo ? "costs" : local.t.uncertain ? "unclear" : "same" };
  }
  return { kind, local, slower, nearest, hosted, frontier, cheaper, gap, money };
}
