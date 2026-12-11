# Goals Tracker plugin

A workspace Web UI plugin that stores goals with progress and due dates.
This is the goal/tracking layer the agent core does not have: the plugin
owns the structured model (id, title, due, progress, done) and persists
it in Vault-backed plugin storage, so goals survive reloads and restarts.

## What it does

| Tool | What it does |
|---|---|
| `js_add_goal` | Add a goal (title + optional due date), returns its id |
| `js_list_goals` | List all goals with progress and done flag |
| `js_set_progress` | Set progress 0–100; 100 marks the goal done |
| `js_complete_goal` | Mark a goal done |
| `js_delete_goal` | Delete a goal |

## Install

1. Copy this folder into the agent workspace, e.g.
   `/workspace/examples/goals-tracker/`.
2. Settings → Extensions → WASM Plugin → install
   `/workspace/examples/goals-tracker/manifest.json`.
3. Load the `goals-tracker` skill (or just ask the agent to track a goal).

## Storage

The plugin declares `"workspaceStorage": "vault"`, so the host hands it
an encrypted per-plugin storage state and the frame's `localStorage` is
backed by it. Goals live under the `goals-tracker-v1` key. No workspace
file is involved, and the data never leaves the browser unencrypted.
Open the plugin from the right-hand panel to see the goal list.
