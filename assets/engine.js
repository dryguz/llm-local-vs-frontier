// Estimation engine. Pure functions, no DOM — runs in the browser and in Node (tests/calibrate.mjs).
//
// Mechanism (decode): generating one token reads every *active* weight once, so
//   time/token ≈ Σ_tiers bytes_read_from_tier / (bandwidth_tier × efficiency) + fixed overhead.
// Tiers: VRAM → RAM → SSD (SSD only in "streaming" mode, colibri-style).
// MoE: dense part (attention, shared experts, embeddings) is read every token and is placed first
// in the fastest tier. Routed experts form a pool; a learned hot-set cache means the fraction c of the
// pool held in fast tiers serves more than c of the accesses: hit(c) = 1 − (1 − c)^skew.
// skew = 1 → uniform access (plain mmap); skew > 1 → hot experts (calibrated on colibri GLM-5.2 data).
// The hot-expert cache is colibri's: models colibri does not run (model.colibri === false) get skew = 1.
//
// Prefill: compute-bound: 2 × active params × prompt tokens / effective FLOPS; in streaming mode each
// prompt chunk touches (nearly) every expert, so the SSD-resident part of the pool is read once per chunk.
//
// Long contexts (model.ctx, from the model's config.json): every decoded token also reads the whole KV cache
// (kv_kb per context token), and every prompt token attends to all earlier tokens (attn_kflop per context
// token). The KV cache is placed after the dense part and before the expert pool, fastest tier first.
//
// Agent runs: a use case with S steps sends the initial context at step 1; every later step appends the
// previous step's output (answer + reasoning) and a tool result, and sends the whole context again.
//   API: the repeated prefix is billed at the cache-read price, new tokens at the cache-write price.
//   Local: the engine keeps its KV cache between steps (llama.cpp cache_prompt), so a step only processes
//   the new tool result; without reuse it processes the whole context again.
//
// Correction: with experts on SSD the decode estimate is usually too fast. taskLocal's opts.ssdSlowdown multiplies the
// generation time of streamed models; the page passes the median predicted/measured ratio (calibrationSpread).

export const DEFAULTS = {
  bytesPerParam: 0.56,      // ~Q4_K_M / int4 group-scaled (≈4.5 bit)
  // achieved / peak memory bandwidth during decode, by machine class.
  // gpu/unified: 0.6 (common rule of thumb); cpu: 0.35, set from colibri CPU measurements (2026-12-04).
  memEff: { cpu: 0.35, unified: 0.6, gpu: 0.6 },
  ssdEff: 0.8,              // achieved / peak sequential SSD read (large preads)
  denseFracOfActive: 0.3,   // MoE: share of active params that are dense/shared (read every token)
  skew: 7.1,                // expert hot-set skew (fitted to colibri GLM-5.2 on Ryzen AI Max+ 395, CPU only; see tests/calibrate.mjs)
  overheadMs: { cpu: 5, unified: 5, gpu: 4 },
  prefillChunk: 2048,       // tokens per prefill chunk in streaming mode
  mode: "streaming"         // "fit" = must fit in RAM/VRAM, "streaming" = colibri-style SSD tier
};

export function estimateLocal(model, hw, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  if (model.total_b == null || model.active_b == null) return { ok: false, reason: "no parameter data" };

  const GB = 1e9;
  const bpp = o.bytesPerParam;
  const totalBytes = model.total_b * GB * bpp;
  const activeBytes = model.active_b * GB * bpp;
  const isDense = model.dense || model.total_b === model.active_b;
  const denseActive = isDense ? activeBytes : activeBytes * o.denseFracOfActive;
  const expertPerToken = activeBytes - denseActive;
  const pool = totalBytes - denseActive;               // routed-expert pool (0 for dense)

  const tiers = hw.tiers.map(t => ({ ...t, capB: (t.cap_gb ?? 0) * GB }));
  if (opts.ramOverrideGb != null) tiers[tiers.length - 1].capB = opts.ramOverrideGb * GB;
  const memCap = tiers.reduce((s, t) => s + t.capB, 0);

  const kvBytes = o.reserveBytes ?? 0;                 // KV cache at the longest context of the run
  if (o.mode === "fit" && totalBytes + kvBytes > memCap)
    return { ok: false, reason: kvBytes ? `does not fit with its KV cache (${fmtGB(totalBytes)} + ${fmtGB(kvBytes)} > ${fmtGB(memCap)})`
                                        : `does not fit (${fmtGB(totalBytes)} > ${fmtGB(memCap)})`, totalBytes, kvBytes };
  if (denseActive + kvBytes > memCap)
    return { ok: false, reason: kvBytes ? "dense part and KV cache do not fit in memory" : "dense part does not fit in memory", totalBytes, kvBytes };

  // place dense part, then KV cache, then expert pool, fastest tier first
  const effOf = t => typeof o.memEff === "number" ? o.memEff : (o.memEff[t.name === "RAM" && hw.class === "gpu" ? "cpu" : hw.class] ?? 0.6);
  let remainingDense = denseActive, remainingKv = kvBytes, remainingPool = pool, kvSecPerByte = 0;
  const place = tiers.map(t => {
    let free = t.capB;
    const d = Math.min(remainingDense, free); remainingDense -= d; free -= d;
    const k = Math.min(remainingKv, free); remainingKv -= k; free -= k;
    const p = Math.min(remainingPool, free); remainingPool -= p;
    if (kvBytes > 0) kvSecPerByte += (k / kvBytes) / (t.bw_gbs * GB * effOf(t));
    return { tier: t, dense: d, pool: p };
  });
  // with no KV cache to place, reads of a (small) cache go at the fastest tier's speed
  if (kvBytes === 0) kvSecPerByte = 1 / (tiers[0].bw_gbs * GB * effOf(tiers[0]));
  const ssdPool = remainingPool;                       // what is left lives on SSD
  const streaming = ssdPool > 1;

  // access fraction of expert reads served by each tier (cumulative hot-set model)
  const hotCache = !isDense && !o.cold && model.colibri !== false;
  const skew = hotCache ? o.skew : 1;
  const hit = c => (pool <= 0 ? 1 : 1 - Math.pow(1 - Math.min(1, c), skew));
  let cum = 0, prevHit = 0, t = 0;
  const breakdown = [];
  for (const p of place) {
    cum += p.pool;
    const h = hit(pool > 0 ? cum / pool : 1);
    const expertBytes = expertPerToken * (h - prevHit);
    prevHit = h;
    const denseBytes = denseActive * (p.dense / denseActive || 0);
    const bytes = expertBytes + denseBytes;
    const sec = bytes / (p.tier.bw_gbs * GB * effOf(p.tier));
    t += sec;
    breakdown.push({ tier: p.tier.name, bytes, sec });
  }
  if (streaming) {
    const bytes = expertPerToken * (1 - prevHit);
    const sec = bytes / (hw.ssd_gbs * GB * o.ssdEff);
    t += sec;
    breakdown.push({ tier: "SSD", bytes, sec });
  }
  t += (o.overheadMs[hw.class] ?? 5) / 1000;
  const decodeTps = 1 / t;

  return {
    ok: true, streaming, hotCache, decodeTps, secPerToken: t, breakdown, totalBytes, kvBytes, kvSecPerByte,
    ssdBytes: ssdPool, memCap,
    // n new prompt tokens processed after `past` tokens already in the KV cache
    prefill: (n, past = 0) => prefillSeconds(model, hw, o, n, past, ssdPool)
  };
}

function prefillSeconds(model, hw, o, n, past, ssdPool) {
  const attn = (model.ctx?.attn_kflop ?? 0) * 1e3;     // FLOPs per new token per context token
  const flops = 2 * model.active_b * 1e9 * n + attn * n * (past + n / 2);
  const compute = flops / (hw.tflops * 1e12);
  const chunks = Math.ceil(n / o.prefillChunk);
  const stream = ssdPool > 1 ? (chunks * ssdPool) / (hw.ssd_gbs * 1e9 * o.ssdEff) : 0;
  return compute + stream;
}

// Token counts for one run of a use case on a given model.
// - input, tool and answer tokens are fixed by the task text, so only the tokenizer multiplier applies;
// - reasoning tokens scale with the model's measured verbosity (AA output tokens per task / reference).
//   AA counts tokens in each model's own tokenizer, so the tokenizer multiplier is NOT applied again here.
// A run has `steps` model calls. Step k sends ctx_k = c0 + (k−1)·g tokens, g = tool result + previous output.
//   input  = Σ ctx_k = S·c0 + g·S(S−1)/2   (grows with the square of the number of steps)
//   fresh  = c0 + (S−1)·g                  (tokens sent for the first time: cache writes)
//   cached = input − fresh                 (prefix already sent at the previous step: cache reads)
export function taskTokens(model, scen) {
  const m = model.token_multiplier ?? 1;
  const v = scen.useVerbosity === false ? 1 : (model.verbosity ?? 1);
  const steps = Math.max(1, Math.round(scen.steps ?? 1));
  const c0 = scen.inputTokens * m, tool = steps > 1 ? (scen.toolTokens ?? 0) * m : 0;
  const answer = scen.outputTokens * m, reasoning = scen.reasoningTokens * v;   // per step
  const perStep = answer + reasoning, g = tool + perStep;
  const input = steps * c0 + g * steps * (steps - 1) / 2;
  const fresh = c0 + (steps - 1) * g;
  return { steps, c0, tool, answer, reasoning, perStep, growth: g, verbosity: v,
           input, fresh, cached: input - fresh, output: steps * perStep, finalCtx: fresh + perStep };
}

export function taskLocal(model, hw, scen, opts = {}) {
  const t = taskTokens(model, scen);
  const kvPerTok = (model.ctx?.kv_kb ?? 0) * 1e3;
  const e = estimateLocal(model, hw, { ...opts, reserveBytes: kvPerTok * t.finalCtx });
  if (!e.ok) return { ...e, tokens: t };
  // prompt processing: step 1 the initial context; later steps only the tool result if the KV cache is kept
  const reuse = scen.kvReuse !== false;
  let prefillS = 0;
  for (let k = 1; k <= t.steps; k++) {
    const ctx = t.c0 + (k - 1) * t.growth;
    prefillS += k === 1 || !reuse ? e.prefill(ctx, 0) : e.prefill(t.tool, ctx - t.tool);
  }
  // generation: weights per token + the KV cache read at the current context length
  // Σ over steps of Σ_{i=1..perStep} (ctx_k + i) = perStep·Σ ctx_k + S·perStep(perStep+1)/2
  const ctxTokens = t.perStep * t.input + t.steps * t.perStep * (t.perStep + 1) / 2;
  const weightS = t.output * e.secPerToken, kvS = ctxTokens * kvPerTok * e.kvSecPerByte;
  const slow = e.streaming ? opts.ssdSlowdown ?? 1 : 1;
  const decodeS = (weightS + kvS) * slow;
  const totalS = prefillS + decodeS;
  const kWh = (hw.power_w * totalS) / 3600 / 1000;
  const cost = kWh * scen.pricePerKWh;   // in the currency of pricePerKWh
  return { ...e, decodeTps: e.decodeTps / slow, prefillS, decodeS, kvS: kvS * slow, totalS, kWh, cost, tokens: t,
           avgTps: t.output / decodeS, ctxUnknown: model.ctx?.kv_kb == null };
}

export function taskApi(model, scen) {
  if (model.price_in == null || model.price_out == null) return { ok: false, reason: "no API price" };
  const t = taskTokens(model, scen);
  const caching = t.steps > 1 && scen.promptCache !== false;
  const pRead = caching ? (model.price_cache_read ?? model.price_in) : model.price_in;
  const pWrite = caching ? model.price_in * (model.cache_write_mult ?? 1) : model.price_in;
  const inUsd = (t.fresh * pWrite + t.cached * pRead) / 1e6, outUsd = t.output * model.price_out / 1e6;
  const usd = inUsd + outUsd;
  // generation only, at AA's measured output speed; no network latency, queueing or tool time
  const totalS = model.api_tps ? t.output / model.api_tps : null;
  return { ok: true, usd, cost: usd * (scen.fx ?? 1), inUsd, outUsd, totalS, inTok: t.input, outTok: t.output,
           cachedTok: caching ? t.cached : 0, noCachePrice: caching && model.price_cache_read == null, tokens: t };
}

// Predictions for the measured points of data/calibration.json. ratio = predicted / measured tok/s (above 1: too optimistic).
export function calibrate(points, hwById) {
  return points.map(p => {
    if (!p.hw_id || p.active_b == null) return { p, e: null, ratio: null };
    const e = estimateLocal({ total_b: p.total_b, active_b: p.active_b }, hwById[p.hw_id], { ramOverrideGb: p.ram_override_gb, cold: p.cold });
    return { p, e, ratio: e.decodeTps / ((p.measured_lo + p.measured_hi) / 2) };
  });
}
// lowest, median and highest ratio of the points not used for fitting, for models in memory or streamed from SSD
export function calibrationSpread(cal, streaming) {
  const s = cal.filter(c => c.e && !c.p.fitted && c.e.streaming === streaming).map(c => c.ratio).sort((a, b) => a - b);
  if (!s.length) return null;
  const k = s.length >> 1;
  return { n: s.length, lo: s[0], med: s.length % 2 ? s[k] : (s[k - 1] + s[k]) / 2, hi: s[s.length - 1] };
}

export function fmtGB(b) { return `${(b / 1e9).toFixed(b < 10e9 ? 1 : 0)} GB`; }
