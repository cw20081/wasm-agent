---
name: goose-settings
description: Inspect and update local and remote Goose settings, including skills, recipes, hooks, and HTTP MCP.
---

Use `goose_settings_read` without a path to list workspace settings. Read the target file before editing and keep its `content` value as `previous`. For a new file use null as `previous`.

Use `goose_settings_write` to submit the proposed replacement. Each write asks the user for approval. If the file changed, read it again before preparing a new proposal. New skills always go to `.agents/skills/<name>/SKILL.md` (`.goose/skills/` is read as a legacy location only); recipes go to `.goose/recipes/<name>.yaml`. Repo example recipes are not seeded into the workspace — copy one in with `goose_settings_write` before running or scheduling it.

The workspace tools cover workspace files. Provider credentials, permission policies, and remote connection setup are managed in the app settings.

To remove a workspace setting, read it first and call `goose_settings_write` with
`delete: true` and the previous content. For local Streamable HTTP MCP servers,
use `goose_settings_mcp_read`, then pass that complete list as `previous` to
`goose_settings_mcp_write`. Include the complete proposed list as `servers`.
Each change asks for approval. Keep credentials out of workspace files and URLs.

With the workspace's durable-update hook enabled, use `propose_memory` for a
lasting preference explicitly stated by the user or a reusable workflow from
the current task. The user reviews, accepts, dismisses, or undoes it in Memory
settings.

For a connected Goose server, `goose_remote_settings` can manage its recipe
library, project skill sources, and existing session extensions. Use
`kind: "connection", action: "read"` to obtain the last opened remote session
ID and choose it only if the user intended that session. Use the relevant
`list` operation before editing. Review scanner warnings in the UI.

Use `kind: "workspace", action: "read"` for a remote agent's HTTP MCP
configuration. If the agent supports HTTP MCP, use `action: "mcp"` and provide
the previous and proposed lists as `params.previous` and `params.mcp`. The
updated list is used when opening or loading a remote session.
