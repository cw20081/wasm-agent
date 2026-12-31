# Workspace diagnostics / 工作區除錯模式

Settings → Application → **Debug mode** controls workspace diagnostics. Select Trace, Debug, Info, Warn or Error as the minimum level; capture is off by default and disabling it preserves existing logs.

The logger writes UTF-8 JSON Lines in `.wasm-agent-debug/events-0.jsonl` through `events-3.jsonl`, each bounded to 64 KiB. Rotation is serialized with Web Locks; storage errors report a warning without breaking the agent. Queue overflow prioritizes more severe events and reports dropped records. Workspace readers can read these ordinary files; they are not a tamper-resistant audit trail.

Rows use fixed component, status, operation and reason values, locally generated correlation/span IDs, anonymous session/job aliases, and elapsed time. Raw prompts, reasoning, provider messages, tool arguments/results, files, URLs, audio and credentials are not captured. The conversation activity drawer is separate from diagnostics.

Chrome/Firefox Extension and Userscript report allowlisted stages on the existing authorized foreground bridge. Standalone background/offline work without an authorized workspace binding is not silently imported into another workspace. The installed Firefox candidate and the actual userscript bundle with a simulated userscript-manager API are tested separately.

The Designer distinguishes an output-budget failure from a missing APP.md, missing include, invalid manifest or unreadable workspace. It reports verified validation outcomes using fixed diagnostic reasons and never accepts incomplete files as a launchable revision. Existing valid preview and partial working files are retained. The model's structured Task Plan is distinct from file creation and requires explicit verification with evidence; failure interrupts in-flight objectives while preserving verified and pending states.
