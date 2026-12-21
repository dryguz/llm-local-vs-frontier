# Local or cloud?

**🔗 Live page: https://dryguz.github.io/llm-local-vs-frontier/**

A static dashboard (GitHub Pages) comparing open-weight and frontier LLMs along four dimensions:

1. **Quality**: Artificial Analysis Intelligence Index v5.1, plus task-specific views built from its component evaluations: Coding (FrontierCode-AA 2.0 + Terminal-Bench 4.1), Agentic workflows (AutomationBench-AA 1.5), Long documents (GDP.pdf v1.1) and Knowledge reliability without sources (AA-Omniscience net score).
2. **Hardware**: whether a model fits in RAM/VRAM, or can run with experts streamed from SSD (colibri-style).
3. **Time**: estimated generation and prompt-processing speed, including the slowdown from a growing KV cache, turned into the time one task takes.
4. **Cost**: local electricity vs API tokens with prompt-cache pricing (Anthropic, OpenAI, Google, hosted open-weight models), in USD, EUR or PLN.

A **use case** selector (daily brief, long document, coding, agentic workflow, quick question, general use) sets both the token profile and the most relevant quality metric. The coding and agentic use cases are agent runs of 40 and 25 model calls whose context grows at every step; the others are one call.

The page opens with a **verdict** for the chosen machine, use case and longest acceptable wait: the best local model that finishes in time, next to the same model from a host and the best frontier model, each with quality, time and cost.

## Run locally

```bash
python3 -m http.server 8000   # then open http://localhost:8000
node tests/calibrate.mjs      # compare the engine with colibri measurements
node tests/calibrate.mjs 8    # same, with a different skew parameter
node tests/verdict.mjs        # check the verdict rules
```

GitHub Pages: Settings → Pages → Deploy from a branch → `main` / root.

## Visit statistics

Page views are counted with [GoatCounter](https://www.goatcounter.com/) (no cookies, no personal data): https://llm-local-vs-frontier.goatcounter.com

## Layout

| File | Contents |
|---|---|
| `data/models.json` | models: AA index, per-benchmark scores, total/active params, API and cache prices, API output speed, AA tokens, cost and time per task, attention layout (`ctx`: KV-cache bytes and attention FLOPs per context token), colibri support |
| `data/hardware.json` | machines: memory tiers (capacity, bandwidth), SSD, FLOPS, power draw |
| `data/calibration.json` | decode tok/s measurements from the colibri README |
| `data/harness.json` | AA Coding Agent Index for the same model across coding-agent harnesses |
| `assets/engine.js` | estimation engine (pure functions, also runs in Node) |
| `assets/verdict.js` | verdict rules: which local, hosted and frontier options are compared (pure functions) |
| `assets/app.js` | UI |

All data files can be edited without touching JavaScript. Each one carries its sources and the date it was read in `_meta`.

## How the estimates work

- **Generation** (established mechanism): time/token ≈ Σ bytes of active weights read from each memory tier / (bandwidth × efficiency) + overhead. Efficiency is 0.6 for GPU and unified memory and 0.35 for CPU RAM (set from colibri CPU measurements).
- **MoE + SSD streaming** (speculative): the dense part goes to the fastest memory, experts form a pool. A hot-expert cache holding fraction c of the pool serves `1-(1-c)^skew` of the accesses; skew = 7.1 is fitted to a single measurement (GLM-5.2 on Ryzen AI Max+ 395, CPU only). The cache is colibri's, so models colibri does not run get skew = 1 (plain paging), marked ⇅* in the table. This estimate is usually too fast, so the page multiplies the generation time of streamed models by the median predicted/measured ratio of the independent calibration points (`calibrationSpread`, currently 2.2×).
- **Long contexts** (established mechanism, sizes from each model's `config.json`): every generated token also reads the whole KV cache, and every prompt token attends to all earlier ones. Only full-attention layers grow with context; sliding-window, linear-attention and Mamba layers keep a fixed state. The KV cache at the longest context must fit in memory and takes fast memory from the expert pool. Sparse attention (DSA) is counted as dense, an upper bound; DeepSeek V4.1 Flash and ERNIE 5.5 use compressed attention that cannot be read from their configs, so their long-context cost is left out.
- **Prompt processing** (speculative): (2 × active params + attention FLOPs per context token × context) × tokens / effective FLOPS; in SSD mode the SSD-resident pool is also read once per 2048-token prompt chunk.
- **Agent runs** (established mechanism, estimated sizes): step k sends the initial context plus (k−1) × (tool result + previous output), so input tokens grow with the square of the number of steps. API: the prefix already sent is billed at the cache-read price, new tokens at the cache-write price (1.25 × input for Anthropic and OpenAI, otherwise the input price). Local: llama.cpp's server reuses the KV cache of the previous request (`cache_prompt`, on by default), so a step processes only the new tool output. The Method tab shows Artificial Analysis's measured cost, cache-read share and time per Intelligence Index task for comparison.
- **Verbosity**: reasoning tokens are scaled per model by AA's measured output tokens per Intelligence Index task, relative to the median (≈120k). Can be switched off under More settings.
- **Claude tokenizer**: Anthropic says the tokenizer used since Claude Opus 4.7 produces ~1.0–1.35× as many tokens as its earlier one, depending on content; input and answer tokens of Claude models are multiplied by the midpoint, 1.15.
- **Hosted time**: output tokens / AA's measured output speed, the formula AA uses for its own time per task. Network latency, queueing and tool time are left out.
- **Verdict**: the local pick is the best-scoring model whose likely time is within the longest wait. Scores count as equal within about one standard error of a single score (5 points for GDP.pdf, 4 for coding and agentic workflows, 2 for the index and Omniscience): a rule of thumb.
- **Electricity**: power × time × price per kWh. Hardware amortization is not included.
- **Currency**: everything is computed in USD (API list prices) and converted with ECB reference rates (Frankfurter), with NBP as fallback. Default electricity price: Poland 2026 G11 average, 1.04 PLN/kWh.

## Known limitations (v0.x)

- Speed when experts stream from SSD is uncertain: the engine predicts 0.66× to ~10× the speed colibri measured on independent points (Method & data tab, calibration table). Only one independent point covers a model that fits entirely in memory.
- Agent-run profiles (steps, tool output per step) are estimates, and every repeated prefix is assumed to hit the API cache. AA measured 88–99% of input tokens billed as cache reads for most providers, but only 63–74% for two hosted open-weight models, where the page understates the API cost.
- FLOPS and power draw in `hardware.json` are estimates; replace them with measurements (`llama-bench`, a wall meter).
- Quality scores are published scores for AA's setup. Local quantization, sampling settings, chat templates and harness choice can lower them; none of this is modelled. On coding, AA measured a 28–35% drop between the best and worst harness for the same model.
- No AA benchmark measures faithfulness to provided sources directly; GDP.pdf is used as the closest proxy for summarising tasks.
- Per-benchmark values are read from the model data embedded in AA's pages and must be updated by hand.
- No hardware amortization, multi-GPU or batch pricing.

## To do

- [x] Multi-step agent runs: steps, context growth, prompt-cache pricing, local KV-cache reuse, long-context prefill and decode.
- [ ] Use AA's measured cache-hit share per model instead of assuming every repeated prefix hits.
- [ ] Hardware amortization (price / years of use) as an optional cost component.
- [ ] Import your own measurements (`llama-bench` JSON).
- [ ] Automated data refresh (GitHub Action) where a source offers an API.
- [ ] Harness comparison for more open-weight models once AA publishes them.
