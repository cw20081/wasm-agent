---
name: automation
description: Turn a repeated task into a deterministic program with run_javascript and a recipe, and add new skills or recipes through goose_settings_write.
---

Use this skill whenever the user asks to automate a task, turn a workflow into a program, or make the agent do the same job on its own later. The rule from the workspace instructions applies: deterministic, programmable work (calculations, data transformation, validation, sorting, comparing structured results) goes through executable JavaScript, verified before it is reported. Model reasoning is for interpretation and decisions, not for arithmetic.

1. Split the task in two: the deterministic part and the judgement part. The deterministic part becomes a `run_javascript` call with explicit JSON input and a JSON-serializable return — no network, no filesystem, no browser tabs, no Node APIs, no imports inside the code. The judgement part stays in the conversation.
2. For data that lives in files, read it first with `read_file`, pass it as the `input` of `run_javascript`, verify the returned result, then write the result back with `write_file` or `str_replace`. Never paste a computed result into the chat without checking the tool output.
3. To make the workflow repeatable, write it as a recipe under `.goose/recipes/` (see the `reminders` skill for the allowed recipe fields — only `title`, `description`, `prompt`, `instructions`, `parameters`; `sub_recipes`, `response`, `retry` and `settings` are rejected). Example: `.goose/recipes/deterministic-report.yaml` reads a workspace JSON file, transforms it with `run_javascript`, and writes a Markdown report. Schedule it with `manage_schedule`, or run it on demand.
4. To add a new skill or recipe to the workspace, use `goose_settings_write`: read the target settings file first with `goose_settings_read`, keep its `content` as `previous` (null for a new file), and submit the replacement. Each write asks the user for approval. Keep credentials out of workspace files and URLs. A new skill must have frontmatter whose `name` matches its directory name, a `description`, and numbered steps that name real tools.
5. Limitations — state them when they matter:
   - There is no shell, no cron outside `manage_schedule`, and no way to export a recipe as a standalone program. A recipe only runs inside this agent, on the browser's next available wake.
   - `run_javascript` cannot reach the network or the filesystem; anything it needs must be passed in as `input`.
   - A scheduled recipe run needs the provider and an agent turn; only `notify_only` reminders run without one.
