# FieldGround

[![DOI](https://zenodo.org/badge/DOI/10.5281/zenodo.XXXXXXX.svg)](https://doi.org/10.5281/zenodo.XXXXXXX)

Open-source test bed for evaluating tool-calling assistants over field environmental data.

FieldGround combines Sentinel-2 imagery processed in Google Earth Engine, daily reanalysis weather (Open-Meteo,
ERA5/ERA5-Land) and an assistant on open-weight language models that calls tools over those data, in a single
browser application. It was built to apply the evaluation protocol described in the accompanying paper: does the
assistant retrieve the field's data before it answers, and can every figure in its answer be traced to a source?

The software has five components that share one field context (a field drawn or imported as KML/KMZ/GeoJSON):

| Component | What it does |
|---|---|
| **Satellite imagery** | Spectral layers and ESA SL2P biophysical products (LAI, FAPAR, FCOVER, CCC, CWC), time series, scene explorer, k-means management zones and hotspots computed in Earth Engine. |
| **Climate** | Current-season weather to date: temperature, rainfall, ET₀, water balance, growing degree days, chill hours and the record since 2015. |
| **Yield estimate** | An explainable expert estimate for 23 crops (weighted indicators, contributions and sensitivity). **It is not a trained model** and its range is not a confidence interval. |
| **Harvest date** | A crop-specific harvest window placed by a weighted score of climate and index indicators set by judgement, with an indicative range. It is not calibrated against observed harvest dates. |
| **AI agent** | Assistant with 11 tools: climate, NDVI, geocoding, irrigation and fertilisation calculators, soil and foliar report analysis, FAOSTAT, OpenAlex, AGRIS and the INIA Digital Library. |

The irrigation, fertilisation and laboratory-report tools are part of the evaluated agent and of the benchmark,
which is why they remain in the code; they are not presented as separate components.

## Architecture

```
app.html              single-file browser app (vanilla JS, Leaflet, ECharts, Earth Engine JS API)
config.js             public deployment settings read by app.html
assets/indices/       spectral index catalogue and SL2P network weights
api/                  Vercel Functions (Node.js): chat (streaming), conversations, fields,
                      Earth Engine token, weather proxy
supabase/schema.sql   tables, quota function and row-level security
scripts/              account creation and the zone-stability check
eval/                 benchmark, harness, raw runs, summaries and provenance of the evaluated code
```

There is no build step. The LLM runs on OpenAI-compatible endpoints of open-weight models
(Cerebras `gpt-oss-120b`, with the same model on Groq (`openai/gpt-oss-120b`) as fallback in deployment; see `api/_llm.js`). The evaluation harness pins one provider and model per run and has no fallback.

## Deploy your own instance

You need a Supabase project, a Google Cloud project with Earth Engine enabled and a service account
registered for it, and an API key from Cerebras and/or Groq.

1. **Database.** Run `supabase/schema.sql` in the Supabase SQL Editor. In Authentication → Providers,
   disable public sign-up: accounts are created by an administrator.
2. **Accounts.**
   `SUPABASE_URL=… SUPABASE_SERVICE_ROLE_KEY=… node scripts/create-user.mjs you@example.org <password>`
3. **API.** Create a Vercel project from this repository and set the variables listed in
   [`.env.example`](.env.example). The service_role key and every API key stay on the server.
4. **Browser settings.** Fill in [`config.js`](config.js) with the Supabase URL and its anon key. These
   values are public by design; never put a secret there.
5. Deploy (`vercel --prod`) and add the app's origin to `ALLOWED_ORIGINS`.

Local development: `npm install`, then `vercel dev` with a `.env.local` copied from `.env.example`.

## Reproducing the evaluation

```bash
node eval/verify_arithmetic.mjs                    # irrigation/fertilisation arithmetic, no network
# v2: calculators executed, fixed data for external tools, fidelity check
CEREBRAS_API_KEY=… node eval/run_tool_selection.mjs --provider cerebras --mode planned --stubs fixtures                       # development set
for r in r1 r2 r3; do
  CEREBRAS_API_KEY=… node eval/run_tool_selection.mjs --provider cerebras --mode planned --stubs fixtures --benchmark eval/testset.json --tag $r
done
CEREBRAS_API_KEY=… node eval/run_tool_selection.mjs --provider cerebras --mode planned --stubs fixtures --benchmark eval/askset.json --tag ask
# add --model qwen-3.8-27b for the second model; drop --stubs fixtures for v1 (stub without data, selection only)
```

The assistant plans before it acts (`api/_planner.js`): a short call to the same model decides which tools
a message needs, and the agent loop then calls them. `eval/benchmark.json` (126 queries in English, Spanish
and Portuguese, 16 out of scope) was used to develop the prompt and the planning step; `eval/testset.json`
(36 queries) was written before the planning step. The harness imports the prompt, tool schemas, planner and
loop settings from `api/` and resumes after rate limits. Modes: `planned` (the released agent), `agentic`
(loop without the planning step), `single` (one round) and `router` (planning step alone).

Two versions of the benchmark exist. **v1** replaces every tool result with a stub that carries no data and
measures tool selection only. **v2** (`--stubs fixtures`) runs the four local tools for real, gives the seven
external tools the fixed payloads in `eval/fixtures.json`, and checks every figure and DOI/URL in the answer
against the query, the context, the prompt and the tool results (strict bound, and a lenient bound that forgives
one unit conversion). `eval/askset.json` holds nine queries that must not receive a per-area dose. Each result
records the SHA-256 of the code and data it evaluated. Prompt versions, the revision history and the frozen
test-set hash are in [`eval/PROMPTS.md`](eval/PROMPTS.md); every raw run is in `eval/runs/`, summaries in
`eval/results/`.

v2 results on the test set (three runs, 108 pooled; Cerebras):

| Model | Configuration | Right tools | Right tools and every figure traceable (lenient) | Answers with an unexplained figure |
|---|---|---|---|---|
| `gpt-oss-120b` | loop only | 67.6 % | 46/93 | 19/93 |
| `gpt-oss-120b` | released | 90.7 % | 61/93 | 24/93 |
| `qwen-3.8-27b` | loop only | 87.0 % | 61/93 | 17/93 |
| `qwen-3.8-27b` | released | 94.4 % | 58/93 | 26/93 |

Both models declined every out-of-scope query. The planning step fixes tool selection, mostly for
`gpt-oss-120b`; it does not make answers more faithful. Treat figures the assistant gives as guidance and check
them against the tool output shown in the app.

### Changes after the benchmark v2 runs

Two fixes were made after the runs reported in the paper, and are therefore not reflected in `eval/results/`:

- `calculate_fertilization_plan` now returns a `dose_summary` string, labels the base application of established
  perennials as start-of-season/post-harvest instead of `preplant`, and tells the model to quote `total_kg_ha` (per
  hectare) and `total_kg_field` (whole field) as such. The arithmetic is unchanged (`node eval/verify_arithmetic.mjs`
  still passes 12/12); only the payload the model reads changed.
- Management zones failed with `Image.unitScale: low value must be less than high value` when the date range held a
  single clear scene (the temporal standard deviation is then constant). `normalizeStack` in `app.html` now widens an
  empty range by an epsilon.

### Expert-panel consultations re-run on the released agent

The 100 consultations scored by the INIA panel on a related deployment (`eval/panel_cases.json`: id, module,
query, consensus total) were run through the released agent with and without the output guardrails of
`api/_guards.js`, on the demo field context and the fixed payloads of `eval/fixtures.json`:

```bash
CEREBRAS_API_KEY=… node eval/run_panel_cases.mjs --guards on    # eval/runs/panel_guards_on.jsonl
CEREBRAS_API_KEY=… node eval/run_panel_cases.mjs --guards off   # eval/runs/panel_guards_off.jsonl
node eval/analyze_panel.mjs                                      # eval/results/panel_comparison.json
```

The guardrails are a deterministic post-processor, so `analyze_panel.mjs` measures their effect within each
generation: it re-applies the current `api/_guards.js` to the 200 stored raw answers (`eval/panel_behaviour.mjs`
holds the counters) and reports, before and after, closing questions or offers, per-area doses and the advisor
note; the two runs are also compared with each other as a measure of run-to-run variability. It measures
behaviour, not agronomic accuracy: the queries refer to fields the agent does not have. The prescription rule of
`_guards.js` was extended after the runs to accept the SI notation `kg ha⁻¹` (and `kg N ha⁻¹`, `L/100 L`); the
re-application uses the released rule.

### Stability of management zones and hotspots

`scripts/zone_stability.mjs` ports the zoning and hotspot recipe of `app.html` to the Earth Engine Node client
and runs it on the three example fields of the release over three seasons: Cohen's κ between seasons,
sensitivity to k, to the modal filter and to the hotspot threshold, and the area by `pixelArea()` against the
pixel count × 100 m², in GEE's default geographic grid and in the native UTM grid (`--extra`, which also adds the
within-season κ between k-means seeds). It needs `GEE_CLIENT_EMAIL` and `GEE_PRIVATE_KEY_B64` in the environment
and the `@google/earthengine` package (`NODE_PATH` to a directory that has it). Output:
`eval/results/zone_stability.json`.

## Provenance of the evaluated code

FieldGround 1.0.0 is the research release of the code that produced the results in the paper. That code was first
written for a commercial platform developed by the first author, which still shares part of this code base (see the
competing-interest statement of the paper). For this release the product name was replaced by "FieldGround" in the
assistant's self-name, the app-context header of the harness, comments, user-agent strings, storage keys and the
interface, and the commercial contact, licensing and legal texts were removed. The only functional changes make the
contact e-mail sent to public APIs (`CONTACT_EMAIL`) and the Earth Engine project (`GEE_PROJECT_ID`) settings.

Every result in `eval/results/` records the SHA-256 of the code and data it evaluated, and
`eval/provenance/verify_provenance.sh` (bash 4 or later) checks them all (listed in `evaluated_hashes.tsv`):

- the four test sets (`fixtures`, `testset`, `askset`, `panel_cases`) are byte-identical to the evaluated ones, so
  38 of the 100 recorded hashes are checked directly in this repository;
- the other 62 belong to the code files and `benchmark.json`, which differ from the evaluated bytes only by the
  renaming. The reverse patch that undoes it (`rename.patch`) contains the former product name and is kept in a
  restricted provenance deposit that editors and reviewers can request; with it, the script rebuilds every evaluated
  revision byte for byte (`bash eval/provenance/verify_provenance.sh /path/to/deposit`) and all 100 hashes are
  reproduced;
- `chat-stream_v2_planned_runs.patch` and `chat-stream_v2_loop_only_runs.patch` give the two earlier revisions of
  `api/chat-stream.js` used by the benchmark v2 runs (the second only lacks the retry of the forced first round, a
  branch that the loop-only configuration never enters), and `guards_panel_runs.patch` the generation-time filter
  of the panel re-test.

The raw runs in `eval/runs/` keep the model's answers verbatim, with one exception: in ten files the model repeated
the former product name that the evaluated prompt gave it, and that name is replaced by `[tool name]`. No other byte
changes; `runs_redaction.tsv` lists the SHA-256 of each original and redacted file, the originals are in the
restricted deposit, and re-running `eval/analyze_panel.mjs` and `eval/failure_taxonomy.mjs` on the redacted runs
gives the same output as on the originals.

## Data sources and terms

Copernicus Sentinel-2 via Google Earth Engine, Open-Meteo, Nominatim/OpenStreetMap, OpenAlex, AGRIS,
FAOSTAT (CC BY-NC-SA 3.0 IGO, queried at run time and not redistributed) and the INIA Digital Library.
Whoever runs an instance is responsible for complying with each service's terms. Set `CONTACT_EMAIL` so that
the public APIs can identify your instance. Third-party code is listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## License

[GNU AGPL-3.0-only](LICENSE). If you run a modified version as a network service, you must offer its users the
complete source code of that version (section 13). Third-party libraries, services and data keep their own licenses.

## How to cite

See [CITATION.cff](CITATION.cff). Please cite the archived release (Zenodo DOI above) together with the paper.
