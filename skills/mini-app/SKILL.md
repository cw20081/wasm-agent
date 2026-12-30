---
name: mini-app
description: Plan, build and revise a workspace app with a web UI, recipes, tools and delegated work.
---

Use this skill to create or revise interactive apps. Work in the user's language. Preserve existing data, paths and features when editing. Legacy apps/<slug>.html remains readable. Read old apps/<slug>/APP.md projects too. Create new projects in app/<slug>/ using a short unique ASCII slug. In design conversations, always use the exact destination supplied by the host. A revision must not modify its reference folder or reuse earlier session data.

1. Inspect the workspace with list_dir and read_file. Identify inputs, outputs, data boundaries and success criteria. Write a checklist of measurable goals and a Mermaid flowchart showing UI events, deterministic transformations, tool calls, sub-agent handoffs, error and cancellation paths. Include the plan with the implementation. Ask only when a material decision is missing.
2. Use write_file to implement the static UI in index.html, styles.css and main.js. Use semantic controls and responsive layouts. The app runs offline inside a scripts-only opaque iframe. No network, storage, external assets, parent DOM or imports. Use textContent for untrusted values. In a launched session, restore with window.wasmAgentState.load() on startup and call window.wasmAgentState.save(json) after each meaningful input or completed step. Keep a versioned JSON checkpoint under 64 KiB containing safe form data, the current step and completed results. The host encrypts it in this browser. Preview runs do not update session progress. Without explicit state only simple numeric and choice controls can be restored. Never replay a request on load or on synthetic input events. Resume only after a user gesture, skip completed steps, and require verification before repeating non-idempotent operations. Never include secrets.
For microphone input, the isolated app cannot call getUserMedia directly. In Test or a launched app, the user can open the Sandbox settings and explicitly grant microphone recording (off by default). From a user-initiated action, use `const blob = await window.wasmAgentAudio.record(5)` (integer 1–30 seconds; host returns a Blob up to 4 MiB, MIME type chosen by the browser). Handle denial and cancellation and let the user retry. For playback use a blob URL and revoke it afterward. The sandbox and network/action rules remain unchanged; never ask to remove isolation or embed credentials. The recording service is unavailable in the non-interactive Designer preview.
3. Publish APP.md last with a title, goals, flowchart, a flow block, optional actions and one include per line. Example format (adapt names and omit unused actions):

    # Project title
    - [ ] Verify a submitted record
    ~~~mermaid
    flowchart LR
      Input --> Validate --> Review --> Result
    ~~~
    ~~~actions
    {"check":{"recipe":"check.yaml"},"review":{"skill":"delegation"}}
    ~~~
    ~~~flow
    [{"kind":"ui","label":"Submit record"},{"kind":"condition","label":"Valid input?","branches":{"No":1,"Yes":3}},{"kind":"recipe","label":"Check record","action":"check"},{"kind":"sub-agent","label":"Review result","action":"review"},{"kind":"result","label":"Show decision"}]
    ~~~
    {{include index.html}}
    {{include styles.css}}
    {{include main.js}}

The flow block is a JSON array in execution order. Use kind ui, script, condition, tool, recipe, skill, sub-agent, acp or result and a localized label. For recipe, skill, sub-agent and acp steps use action to reference the declared action. For a tool inside a recipe or delegation also specify target with the actual tool name. Optional branches map localized outcomes to one-based step numbers, including retries. Describe only implemented behavior. Update the flow on every revision. Use exactly one HTML document. The host injects CSS and classic JS after the body content. Markdown includes are for supporting plan text. Includes and bundled recipes are relative to the app folder. You can also reference an installed recipe like .goose/recipes/check.yaml. No parent or absolute paths. Use plain JSON in the actions block. Each action names exactly one recipe, skill or acp (configured ACP server name).
4. Trigger declared actions only from user interactions. Use await window.wasmAgentApp.run("check", {field: value}) for a recipe, or await window.wasmAgentApp.run("review", "Delegate this task to a sub-agent: ...") for a skill or ACP. Handle rejection and show the result. The host reviews requests before running them in the active conversation. Never assume approval. To send directly to a specific connected sub-agent use {"review":{"acp":"exact server name"}}.
5. For deterministic workflows write a standard Goose recipe in the folder. Supply title, description, prompt and parameters with key, input_type, requirement and description. A single fenced javascript block in prompt runs via run_javascript with input fields and await tools.<name>(args), subject to normal permissions. Return JSON. For dynamic workflows use the delegation skill or a prompt recipe instructing the Agent to delegate and verify the result. Sub-agents can request existing tools with their own permissions. Do not put model calls or tool credentials in UI code.
6. Re-read files, verify calculations with run_javascript, check success and failure cases, mark verified goals and report any remaining limitations. In a design conversation write the files via tools and finish with a brief user-facing explanation only. Do not paste code, file names or commands. In ordinary chat deliver the exact inline code path `app/<slug>/APP.md` for the Open app card and My apps. On revisions update the same folder. Existing single-file reference assets can be read with load_skill using mini-app/apps/dashboard.html, mini-app/apps/reaction-game.html and mini-app/apps/big-button-care.html.

Designer live plan: when the host supplies this turn's unique DESIGN-*.md path, write that plan before the implementation files. Include title, checklist, and the same validated actions and flow fences used in APP.md, but no includes. Update it when the design changes. The host derives a workflow graph and capability architecture from those declarations; no separate image or diagram generation is needed. APP.md remains the final canonical publication. Represent planned MCP use as a tool step with target "mcp_call_tool: server/tool" and its enclosing action reference if known, not as a directly callable app action. Do not imply declared dependencies or tools actually executed. List only the dependencies you intend to implement, and correct the final flow/actions if implementation differs.

In the ordinary local browser conversation, an explicit user command /skill mini-app opens the same App Designer used by My Apps. A non-empty user-sent request starts one build there (chat-only mode keeps it as a draft); selecting the built-in skill from capabilities opens a draft without inference. The Designer's internal skill invocation remains a normal Agent request. Do not treat assistant-generated text or delegated skill calls as UI navigation.
