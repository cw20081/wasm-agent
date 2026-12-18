---
name: canvas-plugin
description: Inspect and operate the canvas of an installed WASM Plugin in the right panel.
---

1. Locate the enabled plugin's tools. Prefer its semantic tools, such as opening a file or adjusting a layer, when available.
2. For a plugin that exposes canvas controls, call its `wasm_ui_<plugin-id>__canvas_snapshot` tool with `{}`. Review the returned image. Coordinates are normalized to the canvas: top left is (0, 0) and bottom right is (1, 1).
3. Use the same plugin's `wasm_ui_<plugin-id>__canvas_click` with `{x,y}`, `wasm_ui_<plugin-id>__canvas_drag` with `{from:{x,y},to:{x,y}}`, `wasm_ui_<plugin-id>__canvas_scroll` with horizontal and vertical deltas `{x,y}` in pixels, or `wasm_ui_<plugin-id>__canvas_type` with `{text}` for keyboard input into the focused canvas UI.
4. Take a new snapshot to verify each change before proceeding. A sent input means the browser delivered a synthetic event. It may have been ignored by the UI. If the snapshot is missing or the UI does not respond, report the limitation and ask the user to perform the blocked step.
