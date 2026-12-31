# Enterprise simulation: supplier APQP/PPAP release

Case `NS-EBB-2407`: an automotive electronic brake booster controller,
480,000 units/year, three candidate suppliers, six gates (supplier
selection, design freeze, process readiness, PPAP, launch readiness,
production release). The cheapest supplier must lose: C fails quality and
certification, A fails peak capacity, B wins and passes PPAP only on the
second round (round 1 safety Ppk 1.42 and MSA %GRR 12.4% are conditional).

## Roles

| Layer | Who | Decides |
|---|---|---|
| Gatekeeper | `enterprise-supplier-release` recipe JavaScript | Capacity, PPM, audit, TCO, Ppk, MSA, launch blockers, final state |
| Lead agent | Main conversation model | Coordination, conflict summary, release explanation |
| Departments | `delegate` sub-agents | Procurement, manufacturing, supplier quality, supply chain verdicts |
| Enterprise systems | ACP `@erp-finance`, `@qms-audit`, `@lims-lab` | Budget, QMS/CAPA, lab evidence verdicts |
| Human | Launch board | Conditional release and major waivers only |

Models judge and explain; they never compute gates or invent numbers.
Verdicts are short JSON with evidence IDs from `case.json`; unknown IDs or
numbers absent from the case invalidate a verdict. Hard gates beat votes.

## Run

1. Install `examples/local-llm/manifest.json`, import a compatible Qwen2.5-1.5B GGUF
   into the workspace, configure and grant its file to the `qwen2.5-1.5b` chat profile,
   set the provider base URL to `llm://local/v1` and model `qwen2.5-1.5b`.
   All inference in the simulation is local; do not fall back to a cloud
   provider silently.
2. Enable `run_javascript` (Settings → Extensions).
3. Attach `case.json` (as `enterprise-case.json`) and copy the repo
   example recipe into the workspace at
   `.goose/recipes/enterprise-supplier-release.yaml` first (example
   recipes are not seeded into the workspace; use
   `goose_settings_write`, approval-gated). Delegate the four
   department verdicts with the delegate tool's explicit structured
   contract (`output_format: "json"` plus an `output_schema` requiring
   `role`, `vote` enum and `evidence_ids` — wording in the task alone
   does not enable validation). Dispatch the three ACP departments with
   the explicit structured flag: `@erp-finance [structured] <task>`.
   Collect every raw reply into `enterprise/verdicts.json` as
   `[{"role": "...", "reply": "<raw reply>"}]`, then run the recipe with
   parameters `{"case_file":"uploads/enterprise-case.json","verdicts_file":"enterprise/verdicts.json"}`.
   The gatekeeper validates each verdict on this real path; invalid,
   missing, conditional, reject or insufficient_data verdicts block
   final approval. Running without `verdicts_file` is gates-only and
   the result says `verdicts_checked: false`.
4. Gatekeeper variant sweep (no model):
   `node tools/enterprise-sim/variants.test.mjs` — 25 mutated cases,
   hard gates must never false-approve.
5. Variant check: change round-2 safety Ppk to 1.66 and re-run the recipe
   with JSON parameters `{"case_file":"uploads/enterprise-case-variant.json"}`; the gate must return
   `BLOCKED` with `PPK_SAFETY_LOW` (boundary values are not rounded up).

Expected mainline: supplier B selected, PPAP round 1 `CONDITIONAL`,
round 2 `APPROVED`, final decision `APPROVED`, report in
`enterprise/report.md`, machine result in `enterprise/gatekeeper.json`.

## Boundaries

Case data is synthetic but shaped like a real APQP/PPAP package. A 1.5B
local model is only trusted with short role packets and fixed verdict
JSON; long-document reading and arithmetic stay with the gatekeeper.
ACP departments are independent endpoints: in production they are real
enterprise systems, and their replies remain untrusted data until checked
against evidence IDs.

## Local-model improvements (measured gaps, snapshot 2026-12-28)

Numbers in this section and the verification run below are a dated
snapshot of that day's run, not current measurements — re-measure
before quoting them as today's state.

- Tool definitions: the local-LLM plugin compacts the agent tool
  catalogue before inference (prose shortened, safety sentences kept
  verbatim, schema annotations dropped; names/required/enums kept)
  and, when it still exceeds ~35% of the model context, progressively
  discloses core + mentioned tools only. Undisclosed tools are named
  to the model with a `NEED_TOOL: <name>` supply channel that re-runs
  the turn once with that tool loaded. Real 35-tool catalogue
  (re-measured 2026-12-28, replacing an inflated synthetic estimate):
  ~4,331 → ~3,147 estimated tokens full; 4,096-context disclosure
  9 tools / ~666 tokens. Reproduce with
  `cargo run -q -p agent --example tool_catalog > /tmp/tool-catalog.json`
  then `TOOL_CATALOG_JSON=/tmp/tool-catalog.json node tools/tests/local-llm-compact.test.mjs`.
- Delegate verdicts: the explicit `output_format`/`output_schema`
  tool arguments (never prompt wording) enable validation; invalid
  child replies get one correction retry naming the violation, then
  return `structured_output_invalid` — never prose dressed as a vote.
- ACP verdicts: the explicit `[structured]` flag skips
  handoff-summary generation (the summary was echoed back instead of
  an answer, and dominated per-department latency on a local model).
  Replies are validated by the gatekeeper recipe via `verdicts_file`
  on the real path — placeholder enums, summaries, unknown evidence
  IDs and wrong roles block approval as `insufficient_data`.
  `verdict.mjs` remains the same check as a unit-test helper.
- Forced tool choice: an explicitly named tool is forced only in an
  imperative call context with no negation ("do not call delegate"
  never forces delegate). The 1024-token generation cap applies only
  to structured/forced replies, not open-ended reports.
- Model routing: SmolLM2-135M only for short verdict packets and the
  gatekeeper; Qwen2.5-1.5B for delegate/lead turns. **No default
  profiles are created for you**: save both local profiles first
  (Settings → Models), then assign low-tier → 135M profile and
  high-tier → Qwen profile in task-type routing; until then every
  turn uses the active provider and the turn banner shows which
  profile/model actually ran — verify it before trusting a run.
  CPU threads are already sized to hardwareConcurrency (cap 8);
  WebGPU is unavailable in headless Firefox on this machine
  (`navigator.gpu` absent), so CPU prefill remains the bottleneck —
  compaction is the lever.

## Verification run (2026-12-28, SmolLM2-135M, real UI, local only)

Full-flow recording with the structured contracts above: install plugin,
bind `llm://`, load model, provider `llm://local/v1`, four delegate
departments with `output_format`/`output_schema`, three ACP departments
with `[structured]`, gatekeeper recipe with `verdicts_file` containing
the seven raw replies, Ppk 1.66 variant, negation guard, NEED_TOOL
probe and an open-ended long report. Fixture/cloud chat calls: 0.

- Delegate verdicts: procurement and supply-chain returned valid
  approve JSON; manufacturing and supplier-quality turns ended without
  a usable reply (~193 s each). Structured validation did not invent
  votes for them.
- ACP verdicts: all three departments answered in 13–21 s but echoed
  the task instead of voting. `[structured]` removed the summary
  round-trip; it cannot make a 135M model follow the contract.
- Gatekeeper with `verdicts_file`: `verdicts_checked: true`, supplier B
  selected, final `BLOCKED` with `VERDICT_INVALID` for manufacturing,
  supplier-quality, erp-finance, qms-audit and lims-lab. No false
  approval. The Ppk 1.66 variant also stayed `BLOCKED`
  (`PPK_SAFETY_LOW`).
- Negation guard: "Do not call delegate…" added no tool record.
- Long report: 1,658 completion tokens, `finish_reason: stop` — the
  conditional 1024 cap did not truncate open-ended generation.
- NEED_TOOL supply: the 135M model echoed the probe prompt instead of
  emitting `NEED_TOOL: glob`, so the supply re-run was not triggered
  in the UI run; the mechanism is covered by
  `tools/tests/local-llm-compact.test.mjs` (undisclosed-tool supply,
  negation guard, conditional cap, real-catalogue compaction).
- Regression (as of 2026-12-28): cargo workspace 406 passed, node tool
  tests 26/26, UI i18n catalog 1371 entries OK, variants 22/22,
  verdict-path 7/7, verdict unit cases 8/8, trunk release build OK.
  The variant/verdict suites have since grown (see step 4); these
  counts are the snapshot, not the current suite size.
