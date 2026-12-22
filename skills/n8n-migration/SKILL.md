---
name: n8n-migration
description: Help an n8n user move a workflow to wasm-agent — map nodes to recipes, schedules and tools, convert the export, and state what cannot move.
---

Use this skill when the user comes from n8n, pastes or uploads an n8n workflow export, or asks how a workflow/node/trigger translates. The full mapping table lives in the wiki page `docs/wiki/n8n-migration.md`; the converter is `tools/n8n-import.py`.

1. Ask for the exported workflow JSON (n8n: workflow menu → Download) or read it from the workspace with `read_file`. Never ask the user to paste credentials; exports reference credential names only, and values are never imported.
2. Convert it: each node becomes a numbered recipe step. Schedule/manual triggers, Code/Set/Filter/Merge and file nodes map directly; HTTP Request, IF/Switch, loops and RSS map partially (the agent does them differently — stranger origins pause for the authorization card, branches are evaluated on real data). Webhook/event triggers and service connectors (Slack, Gmail, …) do not map: say so plainly and offer the alternatives (poll on a schedule, browser controller on the service's website, HTTP API with a Vault secret, or keep that step on n8n).
3. Write the result as a recipe under `.goose/recipes/` via `goose_settings_write` (read first, keep `content` as `previous`), using only `title`, `description`, `prompt`, `instructions`, `parameters`. Deterministic transforms go through `run_javascript` with explicit JSON input; verify outputs before reporting.
4. If the workflow was scheduled, recreate the timing with `manage_schedule` (future `start_at`, `repeat_minutes`); tell the user it runs on the browser's next wake with the tab closed, not on a server clock. Creating a schedule asks for approval.
5. Secrets the workflow used must be re-entered by the user into the Vault; never put them in the recipe, workspace files, or URLs.
6. Run the converted recipe once with the user watching, compare against the n8n execution output, and fix divergences before scheduling it. State the ceilings: no inbound webhook, no server-side always-on execution, no built-in service connectors, execution history is the conversation/schedule record rather than n8n's executions list.
