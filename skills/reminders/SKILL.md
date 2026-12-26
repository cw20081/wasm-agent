---
name: reminders
description: Set one-off or recurring reminders with manage_schedule notify_only, and schedule recipe runs for repeated work.
---

Use this skill whenever the user asks to be reminded at a time, or wants something done regularly. Two different mechanisms — do not mix them up.

## A. Lightweight reminder (notification only, no agent turn)

Call `manage_schedule` with `action: "create"`, a stable `id`, a future RFC3339 `start_at` with timezone, `notify_only: true` and a `message`. At the due time the browser fires a notification carrying exactly that message. No provider snapshot is taken, no model turn runs, and the agent runtime is never loaded — so the message must already contain everything the user needs (for example `"提醒：檢查 goals.json 裡快到期的目標"`). `repeat_minutes` makes it recurring (1–525600, i.e. 60 s–365 d); the browser delivers it on its next available wake, so a late wake fires once and then jumps to the next future slot. Use `action: "list"` to inspect and `action: "remove"` with the `id` to cancel. Creating or removing a schedule asks the user for approval. If creation fails with `BG_DISABLED`, background work is switched off: ask the user to enable background execution in Settings, then retry — do not claim the reminder exists until `list` shows it.

## B. Scheduled recipe run (the agent does work at the time)

1. Write the work as a recipe file under `.goose/recipes/` (for example `.goose/recipes/daily-goals-review.yaml`). A recipe may only use `title`, `description`, `prompt`, `instructions` and `parameters` (key / input_type / requirement / description / default). `sub_recipes`, `response`, `retry` and `settings` are rejected — they are not wired to any runner — and `extensions` may only name `developer-web`, `todo`, `memory`, `chatrecall` or `skills` with no tool restriction.
2. Call `manage_schedule` with `action: "create"`, a stable `id`, the workspace recipe path, a future RFC3339 `start_at` with timezone, and optional `repeat_minutes` and `parameters`. The schedule stores the recipe as validated at creation time; editing the recipe file afterwards does NOT change an existing schedule — remove and re-create it.
3. Scope the background ticket as narrowly as the work allows and show it in the approval: `scope.tools`, `writePaths`/`readPaths`, `origins`, `memory`. Background browser-controller work additionally needs exact `browserOrigins` and `browserActions` (for example `["scroll","click"]`; an empty action list denies every action, and `submit` should only be granted when the user explicitly asked for that submission). Background WASM plugin work needs explicit `scope.plugins` entries such as `"bgcalc:add"` and the matching tool name returned by the installed plugin in `scope.tools`. Headless binary plugins (core/WASI/Extism/component) and view/workspace-manifest plugins can run tab-closed in the extension custodian; packages needing guest network, native network/WebSocket origins, or file exchange, sandbox-off packages, and the built-in editor are refused at schedule time with a stated reason, and MCP-host work is unavailable in background (`needs_attention`). Plugin background execution requires the verified-native extension companion; without it, creation fails instead of silently downgrading.
4. Tell the user the schedule id, the first run time and the repeat interval, and that the run happens on the browser's next available wake. A recipe run needs the provider and an agent turn, unlike a notify-only reminder.

## C. Stop points

- A reminder cannot carry attachments, links that open themselves, or a task the agent should do — it is only a notification. If the user wants work done, use mechanism B.
- Do not promise exact-to-the-minute delivery: wake timing is best-effort and a late wake fires once, then skips to the next slot.
