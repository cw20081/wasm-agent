---
name: goals-tracker
description: Track goals with progress and due dates in a workspace goals.json file using only built-in file tools.
---

Use this skill whenever the user talks about a goal they want to track, progress on something, or asks what their goals are. There is no goals-tracker plugin: goals live in a plain workspace file, `goals.json`, maintained with the built-in file tools.

1. File format (one JSON object, persisted in the workspace so it survives restarts):
   `{"goals": [{"id": "g-20261211-01", "title": "...", "due": "2026-12-31", "progress": 0, "done": false}]}`
   `id` is a short unique string, `title` is the goal text, `due` is a `YYYY-MM-DD` date or empty, `progress` is 0–100, `done` is true only when progress reaches 100 or the user says it is finished.
2. To record a goal: `read_file` on `goals.json` (if it does not exist yet, start from `{"goals": []}`), append the new goal with `write_file` (whole-file replace) or `str_replace` to insert it, then tell the user the goal id and that it is tracked.
3. To report progress: read the file, change that goal's `progress` with `str_replace` (the old text must occur exactly once), set `done` to true when progress reaches 100, and confirm the new percentage.
4. To finish a goal: set `progress` to 100 and `done` to true. To remove one: delete its object from the array. Always read the file first and confirm the id matches the title the user means; never edit a goal the user did not name.
5. To list goals: `read_file` on `goals.json` and present them with title, due date, progress and done state, sorted by due date (earliest first, no due date last). Use `run_javascript` with the file content as JSON input when the list is long and needs sorting or filtering.
6. Goals are not reminders: if the user wants to be reminded at a time, use `manage_schedule` with `notify_only: true` and a message naming the goal (see the `reminders` skill). Do not confuse the todo list in a chat (`todo_write`) with tracked goals; the chat todo is free-form text for the current task only.
7. Limitation: goals are a workspace file, not a synced service. Another device or a fresh workspace will not see them unless the workspace itself is shared.
