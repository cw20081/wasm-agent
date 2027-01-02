# Stateful WASM plugin isolation: browser regressions

The chat test uses the **real Trunk application**, a fresh local vault, the normal plugin installer, approvals, Rust agent and delegate jobs, and an actual WASM mutable global in each installed iframe. A loopback OpenAI-compatible fixture selects tool calls; it does **not** emulate the counter, infer results, or test LLM quality. No account/key or browser companion is needed.

Build the normal PWA first. Run from the repository root with Node, Playwright and Chromium available:

```sh
(cd app && npm ci && trunk build --release --dist dist-release)
node tools/plugin-owner-browser-e2e.cjs
node tools/plugin-owner-extism-e2e.cjs
```

Set `CHROMIUM_EXECUTABLE` to a Chromium executable if not using Playwright's bundled browser. Set `PLAYWRIGHT_PACKAGE` to a locally installed Playwright module if needed. The Extism test uses the esbuild installed by `npm ci` in `app`.

* **Child scopes:** two real delegates increment the same installed counter twice each. The test reads tool responses, verifies handoffs, and verifies that only the foreground iframe remains after child completion. A nested child and grandchild must also independently return `1, 2`.
* **Foreground compatibility:** the parent returns `1, 2`; two browser button clicks in the visible plugin panel return `3, 4`; a second ordinary chat returns `5, 6`. This intentionally does **not** assert isolation between ordinary chats.
* **Extism:** a separate Chromium integration bundles the real `runBinary` host and worker, then runs a small Extism module using `var_get/var_set`. It checks interleaved state, selective disposal and surviving sibling state. It tests the binary lane directly, not a second chat flow.

`DIST` can point at another full Trunk distribution. `EXPECT=baseline DIST=/path/to/unpatched/dist node tools/plugin-owner-browser-e2e.cjs` reproduces the previous cross-task behavior. For the Extism control, use `EXPECT=baseline SOURCE=/path/to/unpatched/checkout node tools/plugin-owner-extism-e2e.cjs`. `OUTPUT` selects a local evidence directory (by default a fresh OS temp directory); `RECORD=1` additionally captures the unlocked test UI at real time with readable pauses. No video, model, credential, or binary artifact belongs in the source tree.

### Marketing handoff and recovery

Run the following against the same release build with a fresh output directory.

```sh
CAMPAIGN_RECOVERY=1 DIST=app/dist-release OUTPUT=/tmp/campaign-evidence node tools/plugin-owner-browser-e2e.cjs
```

The test replays a short, synthetic Qwen3-0.6B brief. A scripted loopback provider chooses calls and intentionally returns one invalid structured response. The real agent schedules two delegate jobs, requests permission for their writes and retries the invalid response in the original job. A third job reads the approved brief. The test rejects the CRM write in the UI, checks that only the approved file exists, and verifies independent WASM state (ads 1 → 2, CRM 1, reviewer 1).

The approval card identifies a local child with a shortened host-issued session ID. The hint is display-only. It never selects a runtime or grants permission. Debug records correlate each child's plugin calls and permission decisions by an anonymous job ID. Neither the short label nor the raw child ID belongs in the log. This scenario exercises the existing shared workspace and isolated plugin instances. It does not test autonomous model planning, separate filesystems or remote ACP approval attribution.
