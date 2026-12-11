---
name: goals-tracker
description: Track goals with progress and due dates using the Goals Tracker plugin.
---

Use this skill whenever the user talks about a goal they want to track, progress on something, or asks what their goals are.

1. Make sure the `goals_tracker` plugin is installed (`wasm_ui_plugin__catalog`; install from `/workspace/examples/goals-tracker/manifest.json` if it is missing). Goals are stored in the plugin's Vault-backed storage, not in the chat transcript.
2. To record a goal, call `wasm_ui_goals_tracker__js_add_goal` with the title and, when the user gives one, a due date. Keep the returned id and tell the user the goal is tracked.
3. To report progress, call `wasm_ui_goals_tracker__js_set_progress` with the goal id and a percent (0–100). Reaching 100 marks it done.
4. To finish a goal, call `wasm_ui_goals_tracker__js_complete_goal`. To remove one, call `wasm_ui_goals_tracker__js_delete_goal`.
5. To list goals, call `wasm_ui_goals_tracker__js_list_goals` and present them with title, due date, progress and done state.
6. Goals are not reminders: if the user wants to be reminded at a time, use `manage_schedule` with `notify_only: true` and a message naming the goal. Do not confuse the todo list in a chat (`todo_write`) with tracked goals; the chat todo is free-form text for the current task only.
