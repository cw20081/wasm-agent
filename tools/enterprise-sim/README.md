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

1. Install `examples/local-llm/manifest-qwen2.5-1.5b.json`, load the model,
   set the provider base URL to `llm://local/v1` and model `qwen2.5-1.5b`.
   All inference in the simulation is local; do not fall back to a cloud
   provider silently.
2. Enable `run_javascript` (Settings → Extensions).
3. Attach `case.json` (as `enterprise-case.json`) and
   `.goose/recipes/enterprise-supplier-release.yaml`, ask the lead agent to
   delegate the four department verdicts, then dispatch the three ACP
   departments, then run `/recipe uploads/enterprise-supplier-release.yaml`.
4. Gatekeeper variant sweep (no model):
   `node tools/enterprise-sim/variants.test.mjs` — 22 mutated cases,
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
