import { taskLocal, taskApi, taskTokens, calibrate, calibrationSpread, DEFAULTS } from "./engine.js?v=1.0";
import { decide } from "./verdict.js?v=1.0";

// A use case = token profile (drives time & cost) + the quality metric that matters for it.
// Token profiles are estimates. 5000 words ≈ 6.7k tokens (≈1.33 tokens/word in English).
// steps > 1: an agent run. Step 1 sends inputTokens; every later step appends the previous step's output
// (answer + reasoning per step) and a tool result (toolTokens) and sends the whole context again.
// limitS: default "longest wait" in seconds; a value of the #limit select.
const USECASES = {
  brief:   { label: "Daily brief: 20 sites → 200 words", metric: "longdoc", steps: 1,
             inputTokens: 7000, toolTokens: 0, outputTokens: 270, reasoningTokens: 1500, limitS: 300 },
  doc:     { label: "Analyse a 50-page document", metric: "longdoc", steps: 1,
             inputTokens: 33000, toolTokens: 0, outputTokens: 800, reasoningTokens: 2000, limitS: 900 },
  coding:  { label: "Coding agent run (40 steps)", metric: "coding", steps: 40,
             inputTokens: 15000, toolTokens: 2500, outputTokens: 300, reasoningTokens: 1000, limitS: 3600 },
  agent:   { label: "Agentic workflow run (25 steps)", metric: "agentic", steps: 25,
             inputTokens: 20000, toolTokens: 3000, outputTokens: 200, reasoningTokens: 1200, limitS: 3600 },
  qa:      { label: "Quick question from model knowledge", metric: "reliability", steps: 1,
             inputTokens: 500, toolTokens: 0, outputTokens: 300, reasoningTokens: 500, limitS: 60 },
  general: { label: "General use (overall index)", metric: "overall", steps: 1,
             inputTokens: 3000, toolTokens: 0, outputTokens: 500, reasoningTokens: 1000, limitS: 300 }
};
// Units of 1 USD. Fallback only — replaced by live ECB (Frankfurter) or NBP rates when reachable.
const FALLBACK_FX = { USD: 1, EUR: 0.87, PLN: 3.70 };
// Default electricity price: Poland, G11 tariff, 2026 average incl. distribution (rankomat.pl / interia.pl).
const DEFAULT_KWH = { value: 1.04, cur: "PLN" };

const avg = (...xs) => xs.some(x => x == null) ? null : xs.reduce((a, b) => a + b, 0) / xs.length;
// on: how a sentence names the metric. tie: score difference the benchmark cannot resolve, about one standard error of a
// single score: 100 tasks near 50% → 5 points (GDP.pdf), 100 tasks near 80% → 4 (AutomationBench), mean of 132 and 66 tasks → 4
// (coding), 3000 questions → 2 (Omniscience), weighted mix of 9 evaluations → about 2 (index). Task counts: AA methodology.
const METRICS = {
  overall:     { label: "Overall intelligence", short: "AA index", axis: "AA Intelligence Index v5.1", on: "overall", tie: 2, get: m => m.aa_index,
                 note: "Weighted mix of 9 evaluations: knowledge work, coding, science, general knowledge." },
  coding:      { label: "Coding", short: "Coding", axis: "Coding score (%)", on: "on coding", tie: 4, get: m => avg(m.bench?.frontiercode, m.bench?.terminalbench),
                 note: "Mean of FrontierCode-AA 2.0 (merge-worthy changes in real repos) and Terminal-Bench 4.1 (agentic terminal work)." },
  agentic:     { label: "Agentic workflows", short: "Agentic", axis: "AutomationBench-AA 1.5 (%)", on: "on agentic workflows", tie: 4, get: m => m.bench?.automationbench,
                 note: "AutomationBench-AA 1.5: share of objectives completed in simulated SaaS workflows using REST API tools; a task that triggers a guardrail violation scores zero." },
  longdoc:     { label: "Long documents", short: "Long docs", axis: "GDP.pdf v1.1 all-pass rate (%)", on: "on long documents", tie: 5, get: m => m.bench?.gdppdf,
                 note: "GDP.pdf v1.1: free-form answers grounded in long real-world PDFs, graded by an agentic rubric judge; a task counts only if every criterion passes. Closest available proxy for summarising sources — no AA benchmark measures faithfulness to provided text directly." },
  reliability: { label: "Knowledge reliability (no sources)", short: "Knowledge", axis: "AA-Omniscience net score", on: "on knowledge without sources", tie: 2, get: m => m.bench?.omniscience,
                 note: "AA-Omniscience net score: closed-book factual questions, correct minus hallucinated answers (−100…100); abstaining beats guessing. Measures what the model knows by itself, not faithfulness to documents you provide." }
};
const KIND = {
  frontier: { label: "Frontier via API", color: "var(--s-frontier)" },
  openapi:  { label: "Open-weight via API (hosted)", color: "var(--s-openapi)" },
  local:    { label: "Open-weight local (electricity)", color: "var(--s-local)" }
};
// legend marker: same shape and colour as the chart point
const swatch = k => k === "local"
  ? `<svg class="sw" width="12" height="12" aria-hidden="true"><path d="M6,0 L12,11 L0,11 Z" fill="${KIND[k].color}"/></svg>`
  : `<span class="dot" style="background:${KIND[k].color}${k === "openapi" ? ";border-radius:2px" : ""}"></span>`;
const shortName = m => m.name.replace(/ \(.*\)/, "");

const $ = id => document.getElementById(id);
const [modelsJ, hwJ, calJ, harnessJ] = await Promise.all(
  ["models", "hardware", "calibration", "harness"].map(f => fetch(`data/${f}.json`, { cache: "no-cache" }).then(r => r.json())));
const models = modelsJ.models, hardware = hwJ.hardware;
// verbosity factor: AA output tokens per task relative to the reference (median of AA's chart)
const VREF = modelsJ._meta.verbosity?.reference_k;
for (const m of models) m.verbosity = m.output_tokens_k && VREF ? m.output_tokens_k / VREF : null;
// how far the engine is from independent colibri measurements
const CAL = calibrate(calJ.points, Object.fromEntries(hardware.map(h => [h.id, h])));
const SPREAD = { mem: calibrationSpread(CAL, false), ssd: calibrationSpread(CAL, true) };

// ---------- state ----------
let fx = { ...FALLBACK_FX }, fxNote = "fallback rates";
let kwhUSD = DEFAULT_KWH.value / fx[DEFAULT_KWH.cur];       // electricity price kept internally in USD
const cur = () => $("cur").value;
const metric = () => METRICS[$("metric").value];

// ---------- controls ----------
$("asof").textContent = modelsJ._meta.quality_checked;
for (const h of hardware.filter(h => !h.calibration_only)) $("hw").add(new Option(h.name, h.id));
for (const [k, m] of Object.entries(METRICS)) $("metric").add(new Option(m.label, k));
for (const [k, u] of Object.entries(USECASES)) $("usecase").add(new Option(u.label, k));
$("usecase").add(new Option("Custom (set under More settings)", "custom"));
$("hw").value = "ryzen-ai-max-128";
applyUseCase("brief");
$("runs").value = 30;
syncPower(); syncKwh();

loadFx().then(render);

async function loadFx() {
  const tries = [
    async () => { const j = await (await fetch("https://api.frankfurter.dev/v1/latest?base=USD&symbols=EUR,PLN")).json();
                  return { r: { USD: 1, ...j.rates }, note: `ECB reference rates, ${j.date}` }; },
    async () => { const j = await (await fetch("https://api.frankfurter.app/latest?from=USD&to=EUR,PLN")).json();
                  return { r: { USD: 1, ...j.rates }, note: `ECB reference rates, ${j.date}` }; },
    async () => { const g = c => fetch(`https://api.nbp.pl/api/exchangerates/rates/a/${c}/?format=json`).then(r => r.json());
                  const [u, e] = await Promise.all([g("usd"), g("eur")]);
                  return { r: { USD: 1, PLN: u.rates[0].mid, EUR: u.rates[0].mid / e.rates[0].mid }, note: `NBP mid rates, ${u.rates[0].effectiveDate}` }; }
  ];
  for (const t of tries) {
    try { const { r, note } = await t(); if (r.EUR && r.PLN) { fx = r; fxNote = note; kwhUSD = DEFAULT_KWH.value / fx[DEFAULT_KWH.cur]; syncKwh(); return; } }
    catch { /* try next source */ }
  }
}

function applyUseCase(k) {
  const u = USECASES[k]; if (!u) return;
  $("inTok").value = u.inputTokens; $("outTok").value = u.outputTokens; $("reasonTok").value = u.reasoningTokens;
  $("steps").value = u.steps; $("toolTok").value = u.toolTokens;
  $("metric").value = u.metric; $("limit").value = u.limitS;
}
// editing tokens or metric by hand turns the use case into "Custom"
const toCustom = () => { $("usecase").value = "custom"; render(); };
function syncPower() { $("power").value = hardware.find(h => h.id === $("hw").value).power_w; }
function syncKwh() {
  const v = kwhUSD * fx[cur()];
  $("kwh").value = v.toFixed(v < 1 ? 3 : 2);
  $("kwhLabel").textContent = `Electricity [${cur()}/kWh]`;
}
$("usecase").onchange = e => { applyUseCase(e.target.value); render(); };
for (const id of ["inTok", "outTok", "reasonTok", "steps", "toolTok", "metric"]) $(id).oninput = toCustom;
$("hw").onchange = () => { syncPower(); render(); };
$("cur").onchange = () => { syncKwh(); render(); };
$("kwh").oninput = () => { kwhUSD = +$("kwh").value / fx[cur()]; render(); };
for (const id of ["mode", "limit", "power", "runs", "onlyRunnable", "verbosity", "kvReuse", "promptCache"]) $(id).oninput = render;

// tabs (hash-routed so links and the back button work)
function showTab() {
  const t = location.hash === "#method" ? "method" : "dashboard";
  document.querySelectorAll(".tabs a").forEach(a => a.setAttribute("aria-selected", a.dataset.tab === t));
  $("tab-dashboard").hidden = t !== "dashboard"; $("tab-method").hidden = t !== "method";
}
window.addEventListener("hashchange", showTab); showTab();

$("moreBtn").onclick = () => {
  const open = $("more").hidden; $("more").hidden = !open; $("moreBtn").setAttribute("aria-expanded", open);
};

function state() {
  const hw = { ...hardware.find(h => h.id === $("hw").value), power_w: +$("power").value };
  return {
    hw, mode: $("mode").value, runs: +$("runs").value, limitS: +$("limit").value,
    // all costs computed in USD, converted only for display
    scen: { inputTokens: +$("inTok").value, outputTokens: +$("outTok").value, reasoningTokens: +$("reasonTok").value,
            steps: Math.max(1, Math.round(+$("steps").value || 1)), toolTokens: +$("toolTok").value,
            kvReuse: $("kvReuse").checked, promptCache: $("promptCache").checked,
            pricePerKWh: kwhUSD, fx: 1, useVerbosity: $("verbosity").checked }
  };
}

// ---------- formatting ----------
function money(usd) {
  if (usd == null || !isFinite(usd)) return "—";
  const x = usd * fx[cur()];
  const d = x === 0 ? 0 : x < 0.01 ? 4 : x < 10 ? 2 : 0;
  return new Intl.NumberFormat("en", { style: "currency", currency: cur(), minimumFractionDigits: d, maximumFractionDigits: d }).format(x);
}
const dur = s => s == null ? "—" : s < 60 ? `${s.toFixed(0)} s` : s < 3600 ? `${(s / 60).toFixed(1)} min` : s < 172800 ? `${(s / 3600).toFixed(1)} h` : `${(s / 86400).toFixed(1)} days`;
const tps = v => v >= 10 ? v.toFixed(0) : v >= 1 ? v.toFixed(1) : v.toFixed(2);
// for sentences and the comparison: no more digits than the estimate deserves
const UNITS = [[86400, "days"], [3600, "h"], [60, "min"], [1, "s"]];
const unitOf = s => UNITS.find(([u]) => s >= u * (u === 86400 ? 2 : 1)) ?? UNITS[3];
const inUnit = (s, u) => { const x = s / u; return x >= 10 || u === 1 ? `${Math.max(1, Math.round(x))}` : `${+x.toFixed(1)}`; };
const about = s => { const [u, n] = unitOf(s); return `${inUnit(s, u)} ${n}`; };
const range = (lo, hi) => { const [b, bn] = unitOf(hi), [a, an] = lo >= b / 2 ? [b, bn] : unitOf(lo);
  return a === b ? `${inUnit(lo, a)}–${inUnit(hi, a)} ${an}` : `${inUnit(lo, a)} ${an} – ${inUnit(hi, b)} ${bn}`; };
// monthly and longer sums: below one cent there is nothing to compare
const sum = usd => usd * fx[cur()] < 0.01 ? `under ${money(0.01 / fx[cur()])}` : money(usd);
const q = v => v == null ? "—" : Number.isInteger(v) ? `${v}` : v.toFixed(1);

// ---------- compute rows ----------
function rows(st) {
  return models.map(m => {
    const loc = m.open ? taskLocal(m, st.hw, st.scen, { mode: st.mode, ssdSlowdown: SPREAD.ssd?.med }) : null;
    return { m, api: taskApi(m, st.scen), loc, late: loc?.ok ? loc.totalS > st.limitS : false };
  });
}

// ---------- verdict ----------
function verdict(st, D) {
  const M = metric(), { local: L, hosted: H, frontier: F, slower, nearest, cheaper } = D;
  const within = isFinite(st.limitS) ? ` within ${$("limit").selectedOptions[0].text.replace(/ \(.*\)/, "")}` : "";
  const time = r => `about ${about(r.t.likely)}` + (r.t.uncertain ? ` (anywhere from ${range(r.t.lo, r.t.hi).replace("–", " to ").replace(/ {2,}/g, " ")})` : "");
  const name = r => `<b>${shortName(r.m)}</b>`;
  const head = {
    local: "Local can handle this.",
    cloud: "Cloud, if quality matters.",
    slow: `Cloud: this machine is too slow.`,
    norun: "Cloud: no scored open model runs on this machine.",
    nothing: `Nothing finishes${within}.`
  }[D.kind];

  const p = [], more = [];
  if (L) p.push(`The best model this machine can run${within} is ${name(L)}: it scores ${q(L.s)} ${M.on} in ${time(L)}.`);
  if (L && F) p.push(`${name(F)}, the best frontier model, scores ${q(F.s)}` +
    (Math.abs(D.gap) <= M.tie ? ", a gap too small for this benchmark to tell them apart." : D.gap < 0 ? ", which is lower." : "."));
  if (!L && nearest) p.push(`${D.kind === "nothing" ? "Neither a local nor a hosted model meets this limit" : `No scored open model finishes${within} here`}. Even the fastest on this machine, ${name(nearest)}, takes ${time(nearest)} and scores ${q(nearest.s)}.`);
  if (!L && F) p.push(`${name(F)}, the best frontier model, scores ${q(F.s)} for ${money(F.api.cost)} a run.`);
  if (D.money) {
    const month = Math.abs(D.money.save) * st.runs;
    more.push(D.money.verdict !== "unclear" && month * 36 < 1 ? "On price it makes no difference: the electricity costs about as much as a host charges for the same model."
      : D.money.verdict === "saves" ? `Running it here instead of paying a host for the same model saves ${sum(month)} a month after electricity. That is ${sum(month * 36)} over three years, to set against the price of the machine.`
      : D.money.verdict === "costs" ? `A host sells the same model for ${sum(month)} a month less than the electricity costs here, before counting the price of the machine.`
      : D.money.verdict === "unclear" ? "Whether that beats a host's price for the same model is too uncertain to call."
      : "A host charges the same for this model as the electricity costs here.");
  }
  if (slower) more.push(`If you can wait longer, ${name(slower)} scores ${q(slower.s)} here in ${time(slower)}.`);

  // comparison: rows are the criteria, so each one reads across the options
  const cols = [
    { kind: "local", title: "On this machine", r: L, s: L?.s, t: L?.t.likely, cost: L?.loc.cost, none: D.kind === "norun" ? "Nothing runs" : `Nothing${within}`,
      timeNote: L?.t.uncertain ? range(L.t.lo, L.t.hi) : "",
      costNote: L?.t.uncertain ? `${money(L.t.costLo)}–${money(L.t.costHi)}` : "electricity",
      monthNote: L ? `${about(L.loc.totalS * st.runs)} of machine time` : "" },
    { kind: "openapi", title: L ? "Same model, hosted" : "Best open model, hosted", r: H, s: H?.s, t: H?.api.totalS, cost: H?.api.cost, none: L ? "No hosted price" : `None${within}` },
    { kind: "frontier", title: "Best frontier model", r: F, s: F?.s, t: F?.api.totalS, cost: F?.api.cost, none: `None${within}` }
  ];
  const have = cols.filter(c => c.r), top = Math.max(...have.map(c => c.s)), fast = Math.min(...have.map(c => c.t ?? Infinity)), low = Math.min(...have.map(c => c.cost));
  const cell = (c, v, note, win) => c.r ? `<td${win ? ' class="win"' : ""}><span>${v}</span>${note ? `<small>${note}</small>` : ""}</td>` : `<td class="na">—</td>`;
  const row = (label, f) => `<tr><th scope="row">${label}</th>${cols.map(f).join("")}</tr>`;
  $("verdict").innerHTML = `<h2 class="answer" aria-live="polite">${head}</h2><div class="why"><p>${p.join(" ")}</p>${more.length ? `<p>${more.join(" ")}</p>` : ""}</div>
    <table class="cmp"><thead><tr><td></td>${cols.map(c => `<th scope="col"><span class="opt">${swatch(c.kind)}${c.title}</span>${c.r ? `<b>${shortName(c.r.m)}</b>` : `<span class="none">${c.none}</span>`}</th>`).join("")}</tr></thead><tbody>
    ${row(`Quality<small>${M.short}</small>`, c => cell(c, q(c.s), "", top - c.s <= M.tie))}
    ${row("Time per run", c => cell(c, c.t == null ? "—" : about(c.t), c.t == null ? "no speed data" : c.timeNote, c.t != null && c.t === fast))}
    ${row("Cost per run", c => cell(c, money(c.cost), c.costNote, c.cost === low))}
    ${row(`Cost per month<small>${st.runs} run${st.runs === 1 ? "" : "s"}</small>`, c => cell(c, sum(c.cost * st.runs), c.monthNote, c.cost === low))}
    </tbody></table>
    ${cheaper ? `<p class="hint">Cheapest API scoring at least ${q(L?.s ?? H.s)}: ${shortName(cheaper.m)}${cheaper.m.open ? " (hosted)" : ""}, ${q(cheaper.s)}, ${money(cheaper.api.cost)} a run.</p>` : ""}
    <p class="hint">Reasons to run locally that have no price here: your data stays on your machine, it works offline, and no provider can change or withdraw the model.</p>
    <p class="hint">Bold marks the best option in each row; scores within ${M.tie} points count as equal. ${L?.t.uncertain ? "Local time and cost come with a range because the model streams from the SSD, where speed estimates are least certain. " : ""}The local score is the published one: 4-bit weights or a poor setup can lower it (<a href="#method">why</a>). Hosted time leaves out network latency and queueing.</p>`;
}

// ---------- table ----------
let sortKey = "q", sortDir = -1;
function table(st, R) {
  const M = metric(), overall = $("metric").value === "overall";
  const cols = [["Model", "name"], ["AA index", "aa"]];
  if (!overall) cols.push([M.short, "q"]);
  cols.push(["Weights", "type"], ["Verbosity", "verb"], ["Params (active)", "params"], ["Q4 size", "size"], ["Local tok/s (avg)", "tps"],
    ["Local time", "time"], ["Power/run", "cl"], ["API/run", "ca"], ["API/month", "cam"], ["Power/month", "clm"]);
  if (overall && sortKey === "q") sortKey = "aa";
  let data = R.map(({ m, api, loc, late }) => ({
    m, api, loc, late,
    name: m.name, verb: m.verbosity ?? -1, aa: m.aa_index ?? -999, q: M.get(m) ?? -999, type: m.open ? "open" : "frontier",
    params: m.total_b ?? 0, size: loc?.totalBytes ?? 0,
    tps: loc?.ok ? loc.avgTps : -1, time: loc?.ok ? loc.totalS : Infinity,
    cl: loc?.ok ? loc.cost : Infinity, ca: api.ok ? api.cost : Infinity,
    cam: api.ok ? api.cost * st.runs : Infinity, clm: loc?.ok ? loc.cost * st.runs : Infinity
  }));
  if ($("onlyRunnable").checked) data = data.filter(d => d.loc?.ok);
  data.sort((a, b) => (a[sortKey] > b[sortKey] ? 1 : a[sortKey] < b[sortKey] ? -1 : 0) * sortDir);
  const head = `<thead><tr>${cols.map(([l, k]) => `<th data-k="${k}">${l}${k === sortKey ? (sortDir > 0 ? " ▲" : " ▼") : ""}</th>`).join("")}</tr></thead>`;
  const body = data.map(d => {
    const k = d.m.open ? "openapi" : "frontier";
    const locCells = !d.m.open ? `<td class="na" colspan="4">closed weights</td>`
      : d.loc.ok ? `<td title="${tps(d.loc.decodeTps)} tok/s at short context">${tps(d.loc.avgTps)}${d.loc.streaming ? (d.loc.hotCache ? " ⇅" : " ⇅*") : ""}${d.loc.ctxUnknown ? " †" : ""}</td><td${d.late ? ' class="na"' : ""}>${dur(d.loc.totalS)}</td><td>${money(d.loc.cost)}</td>`
      : `<td class="bad" colspan="3">${d.loc.reason}</td>`;
    const sizeCell = d.m.open ? `<td>${d.loc?.totalBytes ? (d.loc.totalBytes / 1e9).toFixed(0) + " GB" : "—"}</td>` : "";
    return `<tr>
      <td><span class="dot" style="background:${KIND[k].color}"></span>${d.m.name}</td>
      <td>${q(d.m.aa_index)}</td>${overall ? "" : `<td><b>${q(M.get(d.m))}</b></td>`}<td>${d.m.open ? "open" : "closed"}</td><td>${d.m.verbosity ? "×" + d.m.verbosity.toFixed(1) : "—"}</td>
      <td>${d.m.total_b ? `${d.m.total_b}B (${d.m.active_b}B)` : "—"}</td>
      ${sizeCell}${locCells}
      <td>${d.api.ok ? money(d.api.cost) + (d.api.noCachePrice ? " ‡" : "") : "—"}</td>
      <td>${d.api.ok ? money(d.api.cost * st.runs) : "—"}</td>
      <td>${d.loc?.ok ? money(d.loc.cost * st.runs) : "—"}</td></tr>`;
  }).join("");
  $("tbl").innerHTML = head + `<tbody>${body}</tbody>`;
  $("tbl").querySelectorAll("th").forEach(th => th.onclick = () => {
    const k = th.dataset.k; sortDir = k === sortKey ? -sortDir : (k === "name" ? 1 : -1); sortKey = k; render();
  });
}

// ---------- chart ----------
function chart(st, R, D) {
  const M = metric();
  $("metricNote").textContent = M.note;
  $("metricName").textContent = `Quality: ${M.label}`;
  const pts = [];
  for (const { m, api, loc, late } of R) {
    const y = M.get(m);
    if (y == null) continue;
    if (api.ok) pts.push({ kind: m.open ? "openapi" : "frontier", x: api.cost * fx[cur()], usd: api.cost, y, m, api });
    if (loc?.ok) pts.push({ kind: "local", x: loc.cost * fx[cur()], usd: loc.cost, y, m, loc, late });
  }
  const W = 1000, ml = 52, mr = 170, mt = 16, mb = 44;
  // grow the chart so the right-hand labels keep ~12.5 units each instead of overlapping
  const H = Math.max(420, Math.ceil(mt + mb + 6 + 12.5 * Math.max(0, pts.length - 1)));
  const xs = pts.map(p => p.x), ys = pts.map(p => p.y);
  const lx0 = Math.floor(Math.log10(Math.min(...xs))), lx1 = Math.ceil(Math.log10(Math.max(...xs)));
  const y0 = Math.min(0, Math.floor(Math.min(...ys) / 10) * 10), y1 = Math.ceil(Math.max(...ys) / 10) * 10;
  const X = v => ml + (Math.log10(v) - lx0) / (lx1 - lx0) * (W - ml - mr);
  const Y = v => mt + (1 - (v - y0) / (y1 - y0)) * (H - mt - mb);
  const fmtAxis = v => new Intl.NumberFormat("en", { style: "currency", currency: cur(), maximumFractionDigits: 4 }).format(v);
  let g = "";
  for (let v = y0; v <= y1; v += 10) g += `<line class="gridline" x1="${ml}" x2="${W - mr}" y1="${Y(v)}" y2="${Y(v)}"/><text x="${ml - 8}" y="${Y(v) + 4}" text-anchor="end">${v}</text>`;
  for (let e = lx0; e <= lx1; e++) {
    const v = 10 ** e;
    g += `<line class="gridline" x1="${X(v)}" x2="${X(v)}" y1="${mt}" y2="${H - mb}"/><text x="${X(v)}" y="${H - mb + 16}" text-anchor="middle">${fmtAxis(v)}</text>`;
  }
  g += `<text x="${(ml + W - mr) / 2}" y="${H - 6}" text-anchor="middle">cost of one run (log)</text>`;
  g += `<text x="12" y="${(mt + H - mb) / 2}" transform="rotate(-90 12 ${(mt + H - mb) / 2})" text-anchor="middle">${M.axis}</text>`;

  // labels on the right edge with collision nudging, leader lines to points
  const labeled = [...pts].sort((a, b) => Y(a.y) - Y(b.y));
  const top = mt + 4, bottom = H - mb - 2;
  const gap = Math.min(13, (bottom - top) / Math.max(1, labeled.length - 1));
  const lab = labeled.map(p => ({ p, ly: Math.min(bottom, Math.max(top, Y(p.y))) }));
  for (let i = 1; i < lab.length; i++) lab[i].ly = Math.max(lab[i].ly, lab[i - 1].ly + gap);          // push down
  if (lab.length) lab[lab.length - 1].ly = Math.min(lab[lab.length - 1].ly, bottom);
  for (let i = lab.length - 2; i >= 0; i--) lab[i].ly = Math.min(lab[i].ly, lab[i + 1].ly - gap);      // pull back up

  // faded points at the back, the compared ones on top
  const picked = p => ({ local: D.local, openapi: D.hosted, frontier: D.frontier })[p.kind]?.m === p.m;
  const depth = p => picked(p) ? 2 : p.late ? 0 : 1;
  let marks = "";
  pts.map((p, i) => [p, i]).sort(([a], [b]) => depth(a) - depth(b)).forEach(([p, i]) => {
    const cx = X(p.x), cy = Y(p.y), c = KIND[p.kind].color;
    const shape = p.kind === "frontier" ? `<circle class="mark" cx="${cx}" cy="${cy}" r="6" fill="${c}"/>`
      : p.kind === "openapi" ? `<rect class="mark" x="${cx - 5.5}" y="${cy - 5.5}" width="11" height="11" rx="2" fill="${c}"/>`
      : `<path class="mark" d="M${cx},${cy - 7} L${cx + 7},${cy + 5} L${cx - 7},${cy + 5} Z" fill="${c}"/>`;
    marks += `<g data-i="${i}">${picked(p) ? `<circle class="pick" cx="${cx}" cy="${cy}" r="11"/>` : ""}<g${p.late ? ' class="late"' : ""}>${shape}</g><circle cx="${cx}" cy="${cy}" r="14" fill="transparent"/></g>`;
  });
  let labels = "";
  for (const { p, ly } of lab) {
    labels += `<line x1="${X(p.x) + 8}" y1="${Y(p.y)}" x2="${W - mr + 6}" y2="${ly}" stroke="var(--grid)"/>` +
      `<text class="lbl${p.late ? " late" : ""}" x="${W - mr + 10}" y="${ly + 4}">${shortName(p.m)}${p.kind === "local" ? " ▲" : p.kind === "openapi" ? " ■" : ""}</text>`;
  }
  $("chart").innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Chart of ${M.label} versus cost">${g}<line class="axis" x1="${ml}" x2="${W - mr}" y1="${Y(0)}" y2="${Y(0)}"/>${labels}${marks}</svg>`;

  const tip = $("tip");
  $("chart").querySelectorAll("g[data-i]").forEach(el => {
    el.onmousemove = ev => {
      const p = pts[+el.dataset.i];
      const tk = (p.loc ?? p.api).tokens;
      const kTok = v => v >= 1e6 ? `${(v / 1e6).toFixed(2)}M` : v >= 1e4 ? `${Math.round(v / 1e3)}k` : `${Math.round(v)}`;
      const extra = p.kind === "local"
        ? `${tps(p.loc.avgTps)} tok/s average (${tps(p.loc.decodeTps)} at short context) · time ${dur(p.loc.totalS)} (prompt ${dur(p.loc.prefillS)}, generation ${dur(p.loc.decodeS)})` +
          `<br>${p.loc.kWh.toFixed(3)} kWh${p.loc.streaming ? (p.loc.hotCache ? " · streaming from SSD (colibri hot-expert cache)" : " · streaming from SSD without a hot-expert cache (colibri does not run this model)") : ""}` +
          (p.loc.ctxUnknown ? `<br>attention cost of long contexts not modelled (${p.m.ctx?.basis ?? "no config data"})` : `<br>KV cache ${(p.loc.kvBytes / 1e9).toFixed(1)} GB at ${kTok(tk.finalCtx)} tokens of context`)
        : `${p.api.totalS == null ? "no speed data" : `time ${dur(p.api.totalS)} at ${p.m.api_tps.toFixed(0)} tok/s`}<br>${kTok(p.api.inTok)} input tok${p.api.cachedTok ? ` (${(100 * p.api.cachedTok / p.api.inTok).toFixed(0)}% at the cache-read price)` : ""}, ${kTok(p.api.outTok)} output tok` +
          `<br>input ${money(p.api.inUsd)} · output ${money(p.api.outUsd)}${p.api.noCachePrice ? "<br>no cache price known: input billed at the full price" : ""}`;
      const verb = p.m.verbosity ? `reasoning ×${p.m.verbosity.toFixed(2)} (AA verbosity)` : "verbosity unknown (×1)";
      tip.innerHTML = `<b>${p.m.name}</b><br>${KIND[p.kind].label}<br>${M.short} ${q(p.y)} · ${money(p.usd)} / run · ${money(p.usd * st.runs)} / month<br>${extra}<br>${tk.steps > 1 ? `${tk.steps} steps · ` : ""}${Math.round(tk.reasoning)} reasoning tok${tk.steps > 1 ? " per step" : ""} · ${verb}`;
      tip.hidden = false; tip.style.left = ev.clientX + 14 + "px"; tip.style.top = ev.clientY + 14 + "px";
    };
    el.onmouseleave = () => { tip.hidden = true; };
  });
  $("legend").innerHTML = Object.keys(KIND).map(k => `<span>${swatch(k)}${KIND[k].label}</span>`).join("") +
    `<span><svg class="sw" width="16" height="16" aria-hidden="true"><circle class="pick" cx="8" cy="8" r="7"/></svg>compared above</span>` + (pts.some(p => p.late) ? `<span class="late">faded: slower than your longest wait</span>` : "");
}

// ---------- calibration ----------
function calibration() {
  const FIT = { skew: "used to fit skew", cpu_efficiency: "used to set CPU efficiency" };
  const rowsH = CAL.map(({ p, e, ratio }) => {
    const meas = p.measured_lo === p.measured_hi ? `${p.measured_lo}` : `${p.measured_lo}–${p.measured_hi}`;
    if (!e) return `<tr><td class="l">${p.label}</td><td>${meas}</td><td class="na">—</td><td class="na">—</td><td class="l na">${p.hw_note}</td></tr>`;
    const cls = ratio > 2 || ratio < 0.5 ? "bad" : "";
    const note = [FIT[p.fitted], p.hw_note].filter(Boolean).join("; ");
    return `<tr><td class="l">${p.label}</td><td>${meas}</td><td>${tps(e.decodeTps)}</td><td class="${cls}">${ratio.toFixed(2)}×</td><td class="l">${note}</td></tr>`;
  }).join("");
  const span = s => !s ? "none" : s.n === 1 ? `1 point, ${s.lo.toFixed(2)}×` : `${s.n} points, ${s.lo.toFixed(2)}× to ${s.hi.toFixed(2)}× (median ${s.med.toFixed(2)}×)`;
  $("cal").innerHTML = `<caption style="caption-side:bottom;text-align:left;color:var(--ink2);padding-top:8px">Independent points only (fitted points excluded). Whole model in memory: ${span(SPREAD.mem)}. Experts streamed from SSD: ${span(SPREAD.ssd)}. Above 1× the engine is too optimistic. Parameters: Q4 ≈ ${DEFAULTS.bytesPerParam} B/param, memory efficiency GPU/unified ${DEFAULTS.memEff.gpu}, CPU ${DEFAULTS.memEff.cpu}, SSD ${DEFAULTS.ssdEff}, skew ${DEFAULTS.skew}.</caption><thead><tr><th class="l">Configuration</th><th>Measured tok/s</th><th>Model tok/s</th><th>Model / measured</th><th class="l">Notes</th></tr></thead><tbody>${rowsH}</tbody>`;
}

// ---------- best open vs best frontier, per metric (method tab) ----------
function gapByMetric() {
  const parts = Object.values(METRICS).map(M => {
    const best = open => Math.max(...models.filter(m => m.open === open).map(M.get).filter(v => v != null));
    return `${M.label} ${q(best(true))} vs ${q(best(false))}`;
  });
  $("gapByMetric").textContent = `Best open-weight vs best frontier score in the current data: ${parts.join(" · ")}.`;
}

// ---------- agent runs: what one run means, and AA's measured reference ----------
// share of input tokens AA billed at the cache-read price, from its cost split and the listed prices
function aaCacheShare(m) {
  const a = m.aa_task; if (!a || !m.price_cache_read) return null;
  const read = a.cache_read_usd / m.price_cache_read, write = a.cache_write_usd / (m.price_in * (m.cache_write_mult ?? 1)), unc = a.uncached_usd / m.price_in;
  return read / (read + write + unc);
}
function scopeNote(st) {
  const t = taskTokens({}, st.scen);
  $("scopeNote").hidden = t.steps < 2;
  if (t.steps < 2) return;
  const mt = v => `${(v / 1e6).toFixed(1)}M`, kt = v => `${Math.round(v / 1e3)}k`;
  const xs = models.map(m => m.input_tokens_per_task_m).filter(v => v != null), sh = models.map(aaCacheShare).filter(v => v != null);
  $("scopeNote").textContent = `One run = ${t.steps} model calls. The context grows from ${kt(t.c0)} to ${kt(t.finalCtx)} tokens, so the API bills ${mt(t.input)} input tokens per run` +
    `${st.scen.promptCache ? `, ${(100 * t.cached / t.input).toFixed(0)}% of them at the cache-read price` : " at the full price (prompt caching off)"}` +
    ` (shown for a model of median verbosity; verbose models write more per step). Locally, ${st.scen.kvReuse ? "each step processes only the new tool output, because the engine keeps its KV cache" : "every step processes the whole context again (KV-cache reuse off)"}, and generation slows as the cache grows. ` +
    `For comparison, Artificial Analysis measured ${Math.min(...xs)}–${Math.max(...xs)}M input tokens per Intelligence Index task, ${Math.floor(100 * Math.min(...sh))}–${Math.round(100 * Math.max(...sh))}% of them billed as cache reads (Method & data tab).`;
}
function aaTasks() {
  const rowsH = models.filter(m => m.aa_task).sort((a, b) => b.aa_task.usd - a.aa_task.usd).map(m => {
    const sh = aaCacheShare(m), a = m.aa_task, inCost = a.cache_read_usd + a.cache_write_usd + a.uncached_usd;
    return `<tr><td class="l"><span class="dot" style="background:${KIND[m.open ? "openapi" : "frontier"].color}"></span>${m.name}</td><td>${m.input_tokens_per_task_m ?? "—"}M</td><td>${sh == null ? "—" : (100 * sh).toFixed(1) + "%"}</td><td>${money(a.usd)}</td><td>${(100 * inCost / a.usd).toFixed(0)}%</td><td>${a.minutes == null ? "—" : a.minutes.toFixed(1)}</td></tr>`;
  }).join("");
  $("aaTasks").innerHTML = `<thead><tr><th class="l">Model</th><th>Input tokens / task</th><th>Billed as cache reads</th><th>Cost / task</th><th>Input share of cost</th><th>Minutes / task</th></tr></thead><tbody>${rowsH}</tbody>`;
}

// ---------- harness comparison (one horizontal bar chart per model, single series → no legend) ----------
function harness() {
  $("harness").innerHTML = harnessJ.models.map(m => {
    const rows = Object.entries(m.scores).sort((a, b) => b[1] - a[1]);
    const max = Math.max(...harnessJ.models.flatMap(x => Object.values(x.scores)));
    const W = 460, rowH = 22, ml = 130, mr = 36, H = rows.length * rowH + 8;
    const X = v => ml + v / max * (W - ml - mr);
    const lo = rows[rows.length - 1][1], hi = rows[0][1];
    const bars = rows.map(([h, v], i) => {
      const y = 4 + i * rowH;
      return `<g><text x="${ml - 8}" y="${y + 14}" text-anchor="end">${h}</text>
        <rect x="${ml}" y="${y + 3}" width="${X(v) - ml}" height="${rowH - 8}" rx="3" fill="${m.open ? "var(--s-openapi)" : "var(--s-frontier)"}"><title>${h}: ${v}</title></rect>
        <text class="lbl" x="${X(v) + 6}" y="${y + 14}">${v}</text></g>`;
    }).join("");
    return `<figure><figcaption><b>${m.name}</b> · ${m.open ? "open weights" : "closed"} · best ${hi}, worst ${lo} (−${Math.round((1 - lo / hi) * 100)}%)</figcaption>
      <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Coding Agent Index of ${m.name} by harness">${bars}</svg></figure>`;
  }).join("");
}

function sources() {
  const s = [
    ["Artificial Analysis — leaderboard (Intelligence Index v5.1)", "https://artificialanalysis.ai/leaderboards/models"],
    ["Artificial Analysis — open weights models", "https://artificialanalysis.ai/models/open-source"],
    ["AA — FrontierCode-AA 2.0", "https://artificialanalysis.ai/evaluations/frontiercode-2-0"],
    ["AA — Terminal-Bench 4.1", "https://artificialanalysis.ai/evaluations/terminalbench-4-1"],
    ["AA — AutomationBench-AA 1.5", "https://artificialanalysis.ai/evaluations/automationbench-aa"],
    ["AA — GDP.pdf v1.1", "https://artificialanalysis.ai/evaluations/gdp-pdf"],
    ["AA — AA-Omniscience v1.1", "https://artificialanalysis.ai/evaluations/omniscience"],
    ["AA — output tokens per Intelligence Index task (verbosity)", "https://artificialanalysis.ai/evaluations/artificial-analysis-intelligence-index"],
    ["AA — Coding Agent Index, harness comparisons", "https://artificialanalysis.ai/agents/coding-agents"],
    ["AA — Intelligence benchmarking methodology (sampling, harnesses, cache-hit accounting)", "https://artificialanalysis.ai/methodology/intelligence-benchmarking"],
    ["AA — cost, cache-hit price, output speed and time per Intelligence Index task (model pages)", "https://artificialanalysis.ai/models/claude-fable-5-2"],
    ["Hugging Face — model configs (attention layout, KV-cache size per token)", "https://huggingface.co/models"],
    ["OpenRouter — cache read/write prices (API models endpoint)", "https://openrouter.ai/api/v1/models"],
    ["llama.cpp server — cache_prompt (KV-cache reuse between requests)", "https://github.com/ggml-org/llama.cpp/tree/master/tools/server"],
    ["Epoch AI — open-weight models trail the closed frontier by ~4 months (Data Insight, 29 May 2026)", "https://epoch.ai/topics/open-models"],
    ["How far behind is open-source AI? (gap in months)", "https://yaroslavvb.github.io/artificial-analysis-oss-lag/"],
    ["colibri — README and measurements", "https://github.com/JustVugg/colibri"],
    ["llmhardware.io — tok/s ceiling formula, bandwidths", "https://llmhardware.io/guides/llm-tokens-per-second"],
    ["Anthropic — API pricing", "https://platform.claude.com/en/docs/about-claude/pricing"],
    ["OpenAI — API pricing", "https://developers.openai.com/api/docs/pricing"],
    ["Google — Gemini API pricing (Gemini prices here are AA's first-party listing, which matches OpenRouter)", "https://ai.google.dev/gemini-api/docs/pricing"],
    ["OpenRouter — open-weight model prices, Gemini price check", "https://openrouter.ai/"],
    ["Default electricity price: Poland 2026, G11 tariff, avg ~1.04 PLN/kWh gross", "https://rankomat.pl/nieruchomosci/ceny-pradu"],
    ["Exchange rates: Frankfurter (ECB reference rates), NBP fallback", "https://frankfurter.dev/"],
    ["LocalScore — measured results on hardware", "https://localscore.ai"]
  ];
  $("sources").innerHTML = s.map(([t, u]) => `<li><a href="${u}">${t}</a></li>`).join("");
}

function render() {
  $("fxHint").textContent = `1 USD = ${fx.EUR.toFixed(3)} EUR = ${fx.PLN.toFixed(3)} PLN (${fxNote}). Default electricity: Poland avg.`;
  const st = state(); const R = rows(st);
  const D = decide(R, { score: metric().get, tie: metric().tie, limitS: st.limitS, spread: SPREAD.ssd });
  verdict(st, D); table(st, R); chart(st, R, D); scopeNote(st); aaTasks();
}
calibration(); gapByMetric(); harness(); sources(); render();
