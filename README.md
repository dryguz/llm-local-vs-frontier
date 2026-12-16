# Local or cloud?

**🔗 Live page: https://dryguz.github.io/llm-local-vs-frontier/**

A static dashboard (GitHub Pages) comparing open-weight and frontier LLMs along four dimensions:

1. **Quality**: Artificial Analysis Intelligence Index v5.0.2, plus task-specific views built from its component evaluations: Coding (FrontierCode-AA 2.0 + Terminal-Bench 4.1), Agentic workflows (AutomationBench-AA), Long documents (GDP.pdf) and Knowledge reliability without sources (AA-Omniscience net score).
2. **Hardware**: whether a model fits in RAM/VRAM, or can run with experts streamed from SSD (colibri-style).
3. **Time**: estimated generation and prompt-processing speed, turned into the time one task takes.
4. **Cost**: local electricity vs API tokens (Anthropic, OpenAI, hosted open-weight models), in USD, EUR or PLN.

A **use case** selector (daily brief, long document, coding, agentic workflow, quick question, general use) sets both the token profile and the most relevant quality metric. Every profile is one model call; for the coding and agentic use cases that is only one step of an agent run, and the page says so.

## Run locally

```bash
python3 -m http.server 8000   # then open http://localhost:8000
node tests/calibrate.mjs      # compare the engine with colibri measurements
node tests/calibrate.mjs 8    # same, with a different skew parameter
```

GitHub Pages: Settings → Pages → Deploy from a branch → `main` / root.

## Visit statistics

Page views are counted with [GoatCounter](https://www.goatcounter.com/) (no cookies, no personal data): https://llm-local-vs-frontier.goatcounter.com

## Layout

| File | Contents |
|---|---|
| `data/models.json` | models: AA index, per-benchmark scores, total/active params, API prices, AA tokens per task, colibri support |
| `data/hardware.json` | machines: memory tiers (capacity, bandwidth), SSD, FLOPS, power draw |
| `data/calibration.json` | decode tok/s measurements from the colibri README |
| `data/harness.json` | AA Coding Agent Index for the same model across coding-agent harnesses |
| `assets/engine.js` | estimation engine (pure functions, also runs in Node) |
| `assets/app.js` | UI |

All data files can be edited without touching JavaScript. Each one carries its sources and the date it was read in `_meta`.

## How the estimates work

- **Generation** (established mechanism): time/token ≈ Σ bytes of active weights read from each memory tier / (bandwidth × efficiency) + overhead. Efficiency is 0.6 for GPU and unified memory and 0.35 for CPU RAM (set from colibri CPU measurements).
- **MoE + SSD streaming** (speculative): the dense part goes to the fastest memory, experts form a pool. A hot-expert cache holding fraction c of the pool serves `1-(1-c)^skew` of the accesses; skew = 7.1 is fitted to a single measurement (GLM-5.2 on Ryzen AI Max+ 395, CPU only). The cache is colibri's, so models colibri does not run get skew = 1 (plain paging), marked ⇅* in the table.
- **Prompt processing** (speculative): 2 × active params × tokens / effective FLOPS; in SSD mode the SSD-resident pool is also read once per 2048-token prompt chunk.
- **Verbosity**: reasoning tokens are scaled per model by AA's measured output tokens per Intelligence Index task, relative to the median (≈105k). Can be switched off under More settings.
- **Claude tokenizer**: Anthropic says the tokenizer used since Claude Opus 4.7 produces ~1.0–1.35× as many tokens as its earlier one, depending on content; input and answer tokens of Claude models are multiplied by the midpoint, 1.15.
- **Electricity**: power × time × price per kWh. Hardware amortization is not included.
- **Currency**: everything is computed in USD (API list prices) and converted with ECB reference rates (Frankfurter), with NBP as fallback. Default electricity price: Poland 2026 G11 average, 1.04 PLN/kWh.

## Known limitations (v0.x)

- Speed when experts stream from SSD is uncertain: independent colibri measurements range from 0.66× to ~10× of the prediction (Method & data tab, calibration table). Only one independent point covers a model that fits entirely in memory.
- Agent runs are not modelled: each use case is one model call, while AA measures millions of input tokens per agentic task (mostly cache hits). Costs and times for the coding and agentic use cases cover one step only.
- FLOPS and power draw in `hardware.json` are estimates; replace them with measurements (`llama-bench`, a wall meter).
- Quality scores are published scores for AA's setup. Local quantization, sampling settings, chat templates and harness choice can lower them; none of this is modelled. On coding, AA measured a 28–35% drop between the best and worst harness for the same model.
- No AA benchmark measures faithfulness to provided sources directly; GDP.pdf is used as the closest proxy for summarising tasks.
- Per-benchmark values are read from the model data embedded in AA's pages and must be updated by hand.
- No hardware amortization, multi-GPU, prompt caching or batch pricing.

## To do

- [ ] Multi-step agent runs: steps, context growth, prompt-cache pricing, local KV-cache reuse.
- [ ] Google Gemini models among the frontier APIs.
- [ ] Hardware amortization (price / years of use) as an optional cost component.
- [ ] Import your own measurements (`llama-bench` JSON).
- [ ] Automated data refresh (GitHub Action) where a source offers an API.
- [ ] Harness comparison for more open-weight models once AA publishes them.
