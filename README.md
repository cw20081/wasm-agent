# wasm-agent

[繁體中文](README.zh-TW.md) · [Wiki](docs/wiki/README.md)

A local-first AI workspace that runs in your browser. The site is pure
static files — there is no wasm-agent server in the middle. The agent
([Goose](https://github.com/aaif-goose/goose) SDK loop, compiled to WASM)
runs in the page, your data is encrypted on your device, and the browser
talks directly to the model providers and services you configure. An
optional companion (browser extension or userscript) adds cross-origin
proxying, web-page control, and work that continues after you close the tab.

For self-hosted models, configure your own endpoint and review plugin and network destinations separately. Use Browser Controller for signed-in tabs or the [optional Linux GUI](examples/unkernel-workspace/README.md) for a separate guest. Under Settings → Extensions, `run_javascript` is off by default. Prefer reviewed WASM plugins. Respect site terms and stop at verification prompts.

For the active provider, expand the usage indicator or open **Settings → Models → Provider budget**. Select **Refresh budget** for [OpenRouter key limits and account credits](https://openrouter.ai/docs/api_reference/limits) or [DeepSeek balances](https://api-docs.deepseek.com/api/get-user-balance/). Account credits require sufficient permissions. Direct [LiteLLM](https://docs.litellm.ai/docs/proxy/key_budgets) connections display the last reported key budget when the gateway exposes both cost headers. See [billing API scope](docs/wiki/connections.md#模型供應商預算).

The composer shows the estimated conversation size and automatic compaction threshold. Expand the indicator or use `/context` to see the context limit and the provider's latest reported token usage. In provider settings, set the context limit for custom deployments such as a local model server. Enter `/context 70` to set the conversation's automatic compaction threshold to 70%, subject to reserved output space. Use `/compact` to summarize now and `/pin` to retain the latest user message verbatim. Pass a user message number to `/pin` or `/unpin` to manage earlier messages. `/checkpoint` shows the saved task plan, to-do list, and recent tool receipts without sending another model request.

## What you can do

| Area | What it means |
| --- | --- |
| Chat with models | OpenAI-compatible APIs, Anthropic, Gemini, Goose provider profiles, or ChatGPT plan sign-in (OAuth callback / device code via a companion). Streaming, attachments, slash commands, history search. |
| Speech | Independent speech recognition (STT) and synthesis (TTS) routes in Settings → LLM Provider. Browser APIs remain the default; select a compatible remote audio endpoint or an installed speech plugin such as [TinyASR](examples/tinyasr/README.md) for local transcription. Chat and running Apps use the same settings. |
| Give it tools | Skills, recipes, sub-agents, Streamable HTTP MCP tools, a `run_javascript` sandbox, long-term memory you approve. |
| Workspace | Files in OPFS or an authorized folder, edited in the built-in CodeMirror panel. |
| Install WASM plugins | Core WASM, WASI Preview 1, WIT Component, Extism, and Web UI packages — including a Linux VM ([unkernel](examples/unkernel-workspace/README.md)), a Tailscale node, and the PhotoCraft / DeckCraft editors with their original interfaces plus agent tools on the same document. |
| Connect remote agents | Named ACP v1 endpoints (including a native Goose server); dispatch explicitly with `@server task` in local chat. |
| Control web pages | Open / snapshot / act on pages through the extension or userscript, see the [tool execution architecture](docs/wiki/architecture.md) (Chinese). |
| Background work | Scheduled recipes, reminders, and resumed turns that run with the tab closed (browser still open), bounded by signed tickets. |
| Own your data | Encrypted vault unlocked by a WebAuthn PRF passkey or a recovery key; encrypted backup export / restore. English and Traditional Chinese UI: Taiwan browser locale (zh-TW) defaults to Traditional Chinese; all other locales default to English. Saved UI language takes precedence. |

Honest limits up front: nothing runs while the browser is fully closed;
the userscript has no background environment, notifications, or automatic
OAuth callback capture; release Firefox requires the AMO-signed extension
package. See the [limitations page](docs/wiki/limitations.md) for the
complete list.

## Continuous integration

Pull requests targeting `main` run native Rust, JS/Python, i18n and actual
WASM/PWA browser regression tests in GitHub Actions. Browser tests use local
scripted providers, fake media and companion API fixtures; no paid LLM key
or subscription is required. Per-scenario logs and screenshots are retained
as an Actions artifact for seven days. A failed test blocks the workflow's
release and deployment jobs; PR runs never publish releases or deploy Pages.
Live model quality, physical microphone, signed-store installation and external
service integration remain separate opt-in tests. CI also installs the actual
candidate Firefox ESR extension; the userscript lane uses a GM-XHR shim.
To prevent merging a failing PR, configure the repository's main branch ruleset
with required checks `Rust native regression tests` and `WASM build and browser regression tests`;
workflow deployment gating alone does not enforce a merge requirement.

## Get started

Use <https://wasm-agent.pages.dev/>. This deployment runs on a
dedicated origin and serves the COOP/COEP/CORP cross-origin isolation
headers (`Cross-Origin-Opener-Policy: same-origin`,
`Cross-Origin-Embedder-Policy: require-corp`,
`Cross-Origin-Resource-Policy: same-origin`), which WASM multithreading
and `SharedArrayBuffer` require; companion authorization is likewise
bound to the dedicated origin.

GitHub Pages (<https://cw20081.github.io/wasm-agent/>) is a fallback
deployment of the same build, with two limitations: every
`cw20081.github.io` project shares one origin, so same-origin pages can
call the companion bridge authorized for that origin; and GitHub Pages
does not support custom response headers, so COOP/COEP cannot be set,
cross-origin isolation is unavailable, and some WASM functionality is
degraded or disabled. For long-term use and stored keys, use
`pages.dev` or self-host on a dedicated subdomain with the headers
above (see the [security model](docs/wiki/security.md)).

First-run order, as it actually happens:

1. **If you will use a ChatGPT subscription, install and pair a
   companion first** (next section): ChatGPT plan sign-in goes through
   the companion, so doing it after the provider form dead-ends. API-key
   users can start directly. **Create vault** opens the **provider
   form** first (it is part of setup, not a wrong turn). Pick "I have a
   ChatGPT subscription" or "I have an API key" at the top. For an API
   key you only need two things: **the key and a model id** (the form's
   other fields have working defaults). With neither, you cannot chat
   yet — there is no built-in demo model; API usage is billed by the
   provider per use, and a ChatGPT subscription does not include API
   credit. Get-a-key links are in the form.
2. Saving shows the **recovery key (once only)**: store it in a password
   manager or on paper, outside the browser. Lose it with no passkey and
   the vault data is unrecoverable. Confirming unlocks this session
   automatically. Choose **Use only a Vault key** to skip WebAuthn. The app generates a random 256-bit Vault key (the recovery key) and an independent random salt. Verify the origin before entering your key on subsequent visits. Add a passkey later in Settings. Use the Vault key at every unlock if you have no passkey.
3. Ask something deterministic first, e.g. "Reply with exactly:
   wasm-agent works" — if that exact text comes back, provider, key and
   model are all wired correctly (weather needs web access this app
   does not have by default). Direct connections are
   subject to the provider's CORS policy; for ChatGPT plan sign-in or
   cross-origin proxying, install a companion first (next section).

The vault is bound to **this origin + this browser**: another browser or
address (even `localhost` vs `127.0.0.1`) is a new empty vault. Before
clearing browser data or moving origins, export an encrypted backup in
**Settings → App**; keep the backup key and recovery key separately.
For a backup that includes settings, choose a new passkey or a new Vault
key alone. Failed or cancelled passkey enrollment aborts the import
without writing data. Both successful options decouple
the copy — the backup key and the original device's passkey stop
unlocking it, and a fresh recovery key is issued. Copies imported before
this rule that still accept the backup key can finish decoupling in
**Settings → Authentication** with one click.

### Connections and encrypted sync

Under **Settings → App → Connections and sync**, configure GitHub or manually sync sandbox files, conversations and preferences to a private S3-compatible bucket. Each device keeps a separate Vault. Save the sync key outside the browser and use separate storage credentials per device. All sandbox files, including hidden files, are included. API profile transfer is opt-in and requires a separate code. Each workspace can use only one sync service at a time; remove the existing connection before switching services. Drive support is experimental. See [setup, enrollment and recovery](docs/wiki/connections.md).

### Passkey requirements and moving devices

- Use HTTPS or `localhost`. Your browser, OS and chosen password manager or security key must support WebAuthn PRF together and verify you with a PIN, biometrics or equivalent. Ordinary passkey sign-in alone does not establish PRF support.
- Password managers can sync credentials. The vault stays in the browser. Unlocking with a synced credential requires the matching vault, the same site domain, the enrolled credential and the same PRF result. A newly enrolled credential may also sync to other devices. For device-only access, choose a non-syncing PRF-capable authenticator.
- **Before moving**, select **Provider and Goose settings** in the export and save the backup key separately. In an empty browser profile on the destination, import the archive, enter its backup key and select the new unlock method. The source device need not be present. Save the new recovery key, reload, unlock with the new key or passkey and check your data before erasing the original.
- Without PRF, choose the Vault key option when restoring a backup that includes settings. This issues a new key for the restored copy. Exports without settings retain the original unlock methods. Keep the original vault recovery key or a usable original passkey. Rebinding leaves the original archive usable with its backup key, so store them separately.

**Which release asset?** Each push to `main` publishes a prerelease with
four assets. An extension version increase adds a signed Firefox package
when AMO signing succeeds.

| Asset | Pick it if |
| --- | --- |
| `wasm-agent.zip` | You self-host the static site (serve the unzipped folder over HTTPS or localhost). |
| `wasm-agent-companion-<version>-signed.xpi` | You use Firefox: the AMO-signed package (signed unlisted in CI) for permanent install on release Firefox. The unsigned `wasm-agent-companion-<version>.xpi` installs only temporarily, or on ESR/Developer/Nightly with signature enforcement disabled. |
| `wasm-agent-companion-chrome-<version>.zip` | You use Chrome/Edge: unzip, then Developer mode → Load unpacked. |

| `wasm-agent-<version>.user.js` | You are on Safari/iPad or cannot install extensions: install in a userscript manager ([Tampermonkey](https://www.tampermonkey.net/) / [Violentmonkey](https://violentmonkey.github.io/) on desktop; the [Userscripts app](https://apps.apple.com/us/app/userscripts/id1463298887) on iPad/iPhone Safari — experimental, not yet verified on a real device). Main foreground features match the extension (not all: https-only page control, manual OAuth callback paste, redirect detection only after the request was sent); background execution does not (platform limit). |

Keep app and companion on the same release: the app pins companion hashes,
and a version mismatch downgrades sensitive capabilities instead of failing
silently. Details: [deployment](docs/wiki/deployment.md),
[companion comparison](docs/wiki/companions.md).

**Pairing the companion:** the two companions differ here. The
**extension** allows only the local dev origins
`http://localhost:8080` / `http://127.0.0.1:8080` by default
(localhost-only). The **userscript** allows those two **plus
pre-authorizes the official Pages origin `https://cw20081.github.io`**,
so Pages + userscript works without this step — at the price that any
page on that shared origin can use the bridge (see the shared-origin
warning above). HTTPS alone is not authorization (any website could
otherwise use the companion with your credentials), so for the
extension on the Pages build, and for either companion on a self-hosted
app (including Cloudflare Pages, whose origin is pre-authorized by
neither), add its exact **origin** (scheme + host + port, no path; for
Pages that is `https://cw20081.github.io`, without `/wasm-agent/`) to
the companion's allowlist:

- Extension: click its toolbar icon, add the origin, save, reload the
  app. Chrome install: `chrome://extensions` → enable Developer mode
  (top right) → Load unpacked → pick the unzipped folder.
- Userscript: use the manager menu command "wasm-agent: set app
  origins"; where the manager has no menu (iPad/iPhone Safari), open the
  app URL with `#wasm-agent-userscript-config` appended and enter the
  origin in the prompt. Do not hand-edit the script file: verify the
  official file before installing (Settings file verifier), and note that
  the app cannot detect later edits — see Security.

Ordinary unallowed websites get no bridge access. Only allow origins you
control: every page on an allowed origin can use the proxy.

**Run from source:**

```sh
rustup target add wasm32-unknown-unknown --toolchain stable
cargo install wasm-bindgen-cli --version 0.2.130 --locked
cargo install trunk --locked
cd app && npm ci && trunk serve   # http://localhost:8080
```

Passkeys need HTTPS or localhost. Create a vault (order above), create a
**Local** chat, and type `/` for commands. Plugins install in
**Settings → Extensions → WASM Plugin**: the screen lists examples you
can fill in with one tap, or paste a manifest URL such as
`https://raw.githubusercontent.com/cw20081/wasm-agent/main/examples/photocraft/manifest.json`
(PhotoCraft, ~32 MB; closing its panel ends the session and preferences
are not saved). Installing asks for confirmation first and lists what
the plugin declares (tools, network/secret/clipboard capabilities) —
agent-initiated installs and updates require confirmation even in Auto-allow. Remote endpoints live in **Settings → Agent → ACP
Servers**. A clean machine also needs Node.js, Rust stable and the
vendor preparation; see [deployment](docs/wiki/deployment.md).

## Dispatch with @

In a local chat, enter `@reviewer Check the acceptance criteria` or `@"QA Team" Review the report`. Each dispatch creates a fresh remote ACP session and returns its reply to the original chat. Use text and paths only. The remote agent needs its own access to referenced files.

**The browser agent assembles the handoff. The current chat model generates the summary.** Inference runs locally only if you configured a local model. A hosted model receives the history needed for summarization. Dispatch stops if summarization fails and skips summarization when there is no history.

The target receives the task, summary, first and latest prior user messages and messages pinned with `/pin` verbatim, plus plan and artifact references. Check these before dispatch. Secrets in verbatim text are not automatically redacted.

## Enterprise simulation case

A worked multi-department case ships with the repo: a brake-booster
supplier introduction and PPAP release across nine departments and six
gates. Department verdicts come from sub-agents and ACP endpoints, but
the decision is made by a deterministic recipe-JavaScript gatekeeper —
models vote and explain, they never compute gates or invent numbers,
and an invalid, missing or conditional verdict blocks final approval
(hard gates beat votes; zero false approvals is the design target).
Case data is synthetic, the ACP harness endpoints loop back to the same
local LLM rather than a real ERP/QMS/LIMS, and small local models are
not yet reliable department managers. See
[tools/enterprise-sim/README.md](tools/enterprise-sim/README.md) and the
`enterprise-supplier-release` skill.

## Conversation display: collapsed commands and JSON

Long code/JSON blocks (over 12 lines or 800 characters) collapse by
default behind a one-line summary with the line count; one tap expands
the raw block, and copy stays available. Generated command envelopes
(`/recipe …`, `/skill …`) render as a plain-language card naming the
workflow, with the raw command and JSON parameters collapsed behind
"raw command and parameters". Tool and thinking records sit above each
response, also collapsible. Collapsing is display-only: the full text
stays in the encrypted conversation.

## Architecture

```mermaid
flowchart TB
  UI["React UI"] --> Client["browser-client WASM<br/>Vault / workspace / networking"]
  Client <-->|"ACP v1 + host RPC"| Worker["agent-worker WASM<br/>Goose loop (GDK 0.1.0-alpha.13)"]
  Client --> Vault[("Vault: encrypted<br/>localStorage + OPFS")]
  Client --> Plugin["WASM / Web UI plugins<br/>Worker / sandbox iframe"]
  Client <-->|"origin allowlist"| Ext["Extension 0.7.25<br/>proxy / page control / tier-A background"]
  Client <-->|"GM mailbox"| US["Userscript 1.5.14<br/>proxy / page control / guest-http"]
  Client --> Provider["Model providers / MCP / ACP<br/>direct, CORS-bound"]
  Ext --> Provider
  US --> Provider
```

- **Static and serverless.** Trunk builds the app to static files; the
  Rust workspace pins Goose GDK **0.1.0-alpha.13** from crates.io with a
  local WASM patch to `goose-context-management`. Remote ACP servers run
  separately with their own versions and session stores.
- **Background = tab closed, browser open.** Jobs run in the app Service
  Worker (tiers B/C) or the extension runtime (tier A) under HMAC-signed
  capability tickets — scope, budget, expiry, revocation epoch; child
  tickets only narrow. Credentials are sealed in the extension custodian,
  never snapshotted into the queue. Plugins and page control run in tier A
  within ticket scope; guest-network / file-exchange / sandbox-off packages
  are refused at schedule time with a reason.
- **Schedules: how, and the default-scope risk.** Just ask in natural
  language ("every weekday at 9, summarize my notes") — the agent
  creates the schedule; first enable background execution (and
  notifications for reminders) in **Settings → Agent**, or creation
  fails with `BG_DISABLED`. Results and schedule state are in
  **Settings → Agent → Background jobs**; a reminder is a notification
  only. The two entry points default differently, so do not conflate
  them: a schedule you create with `manage_schedule` defaults
  **narrow** — no tools, workspace read/write, memory, browser actions
  or plugins by default. Model jobs retain provider connectivity.
  HTTP(S) origins found in the rendered recipe are separately checked
  against network and browsing grants before entering browser scope;
  this can select the extension executor. A pure reminder needs no model.
  A resumed turn re-queued through the internal `background_job` path
  defaults **wide** — all background tools, whole-workspace read/write
  and memory read/write, still with no browser or plugin grants. The
  schedule card shows requested scope and defaults, before recipe URL checks, and creating or
  removing a schedule requires confirmation even in Auto-allow
  (listing does not).
- **Plugins are WASM plugins.** Default-deny capabilities, opaque sandbox
  iframes or isolated workers, SHA-256-pinned manifests. `examples/` holds
  only directly installable manifest + README + pinned archive
  (exceptions — unkernel, tailscale, local-llm, and the canvas
  reference shape — are named in the [plugin wiki](docs/wiki/plugins.md)).

## Security summary

- **Vault.** Random 256-bit data key wrapped by HKDF-SHA-256 keys derived
  from a WebAuthn PRF passkey or a recovery key; per-purpose
  XChaCha20-Poly1305 encryption for conversations, credentials, settings,
  and memory. Workspace files are plaintext by design; data sent to a
  model or remote tool is decrypted at use time and sent to that service.
- **Approval cards.** Modes (names as in the UI): **Smart review
  (ask before changes)** — the default for a new chat; the choice is
  remembered per conversation — **Ask every time**, **Chat only**,
  **Review for me** and **Auto-allow**. Review for me uses up to six extra requests to the current model per turn to review new files, one-time reminders, `todo_write` and `run_javascript`. These calls may incur charges. Auto-allow still asks about unfamiliar origins, memory changes, schedule changes, plugin installs or updates, plugin `github_issue` creation, browser-controller risk-filter hits, and anything an enabled standing rule marks `ask`. It is not the case that unfamiliar origins are the only exception. Conversely, `knowledge_write` does **not** raise a card in Auto-allow. Risky browser actions on approved origins and installed plugin tools may run directly. Use **Pause control** in the extension to suspend its page controls across tabs. Resuming requires a fresh snapshot. The stranger card offers **"allow only this time (do not
  remember)"** and **"allow and remember this domain"**; only the
  latter writes a persistent grant, and browsing vs agent-network are
  separate lists with separate consents (revoke each list separately
  in Settings → App → Network permissions to cut a domain off fully).
  Revocation also blocks already-scheduled background tickets from
  that domain until it is authorized again; if the background sync of
  a revocation cannot be confirmed, settings says so instead of
  pretending. Prompt injection remains a risk in Auto-allow.
  Outside Auto, "always allow in this chat" remembers the operation,
  not its arguments, for the active session epoch: ordinary local tools,
  skill names, MCP server/tool pairs, individual installed plugin tools
  at their current revision, and normal browser actions on approved
  origins. New origins, high-risk browser actions, query-bearing URLs,
  mandatory standing-rule checks, host management, schedule changes,
  settings/memory changes and instruction-path writes retain their
  independent approval gates. Changing mode or workspace clears session
  grants; reconfiguring MCP invalidates its grants, and a plugin update
  requires a fresh grant. Review for me respects explicit session
  grants and also reviews eligible tool calls inside direct recipes.
- **Companion verification.** Runtime identity only separates
  native / outdated / unknown / unverified — it cannot prove authenticity.
  The extension additionally checks its own files one by one against an
  embedded hash list (self-integrity). The userscript has no equivalent:
  its identity, including `buildHash`, is self-reported by the script, and
  the app cannot read the installed script to hash it — a modified script
  that reports the same `buildHash` is still classified native. Treat
  userscript identity as a version label, not verification; verify the
  file before installing (SHA-256 + size pinning, the in-app file
  verifier, store/AMO signatures). Except when the app itself runs on a
  loopback development origin (`localhost`, `127.0.0.1`, or `[::1]`),
  non-native companions are denied background provisioning, guest HTTP,
  and browser click/submit (a
  click on a submit button is a submission the gate cannot tell apart
  from a plain click, so non-native companions lose click until
  updated).
- **Network authorization is not a firewall.** Brokered requests (models,
  MCP/ACP, plugin fetch, guest HTTP) pass per-origin, revocable grants.
  Artifact downloads follow redirects: the redirect request is already
  sent before the final origin is authorized — authorization happens
  after the fact, before the bytes are used, and denying discards the
  download (it does not un-send the request). Controlled-page
  subresources, XHR/WebSocket, and classic workers are not covered;
  sandboxed plugins are contained by CSP, sandbox-off is a trusted
  mode. A foreground click/back whose page JS then navigates elsewhere
  is likewise only gated at the next snapshot (the landing origin);
  Auto-allow shows no card for the click itself.
- **Trust boundary.** The app origin is the trust root: deploy on a
  dedicated origin, not a shared one. The official Pages trial is a
  shared origin (see the warning under Get started); self-host a
  dedicated origin for real use. The guest-HTTPS path deliberately
  terminates guest TLS inside the plugin (per-mount CA, private key never
  leaves WASM memory) because socket-speaking guests cannot otherwise use
  a fetch-only host; every origin still needs your grant.

Full model: [security](docs/wiki/security.md) ·
[background execution](docs/wiki/background.md) ·
[plugin standard](docs/wiki/plugins.md)

## Glossary

| Term | Meaning |
| --- | --- |
| Vault | Encrypted store for chats, keys and settings in this browser on this device; unlocked by passkey or recovery key |
| Origin | The address "doorplate": scheme + host + port (e.g. `https://cw20081.github.io`), no path. Vaults and companion grants are per origin |
| Provider / API key | The model vendor and the key you buy usage with; a ChatGPT subscription is a separate sign-in path with no API credit |
| Companion | Optional extension/userscript adding cross-origin proxying, page control, tab-closed background work |
| CORS | The browser rule blocking pages from calling other sites directly; use the companion proxy when direct is blocked |
| MCP | Standard protocol for calling external tool servers (Streamable HTTP) |
| ACP | Standard protocol for delegating to a remote agent |
| OPFS | The browser's private file space for this site; workspace files and encrypted sessions live there |
| Tier A/B/C | Where background jobs run: A = extension background (runs locked); B = this site's background (reminders / no secrets); C = this site, queued until unlock |
| Ticket / custodian | Background jobs carry a signed ticket, not your key; credentials stay sealed in the custodian, never snapshotted into the queue |
| Manifest | A plugin's JSON description (tools, assets, SHA-256); paste its URL to install |
| Stranger domain | An origin (scheme + host + port) you have not authorized before for that purpose (browsing vs agent network are separate); Auto-allow still asks about these origins |

## Troubleshooting

| Symptom | Check first |
| --- | --- |
| Companion "Not detected" | Usually the origin is not allowlisted (see pairing); an unallowed origin gets silence, indistinguishable from not installed |
| Companion "Unknown" / integrity failed | Often only some files were copied. **Overwrite** the whole extension folder with the complete release package at the same path — **do not delete the folder or `runtime/` first** — then reload the extension and the app. The Settings file verifier lists mismatched files |
| Companion "Outdated" | Update to the companion matching the app release and reload; sensitive capabilities (background, guest HTTP, browser click/submit) are downgraded meanwhile, except on a loopback development origin. A probe-capable companion with no identity is outdated; `unverified` is only the pre-probe legacy fallback |
| Firefox refuses the `.xpi` | Release Firefox requires an AMO-signed package for permanent install: install `wasm-agent-companion-<version>-signed.xpi` from the release that introduced that extension version. The Firefox package is built with `web-ext build`, the same mechanism AMO signing uses, so the signed package verifies as native. The unsigned `.xpi` loads only temporarily (gone after restart) or on ESR/Developer/Nightly with signature enforcement disabled |
| First question fails with network/CORS | Direct connection blocked by the provider: install a companion and switch Connection to Extension/Userscript. 401 means a wrong key or no credit |
| Schedule error codes | `BG_SCHEDULE_PAST` pick a future time; `BG_SCHEDULE_INVALID_START_AT` needs a timezone (e.g. `2026-12-16T09:00:00+08:00`); `BG_SCHEDULE_INVALID_REPEAT` 1–525600 minutes; `BG_SCHEDULE_TOO_FAR` over one year; `BG_DISABLED` enable background execution in Settings → Agent first; `BG_PROVIDER_CHANGED` re-authorize after a provider change |
| Reminder never fired | Nothing runs while the browser is fully closed; both the background and notification switches must be on, and wake timing is the browser's |
| Vault gone after switching browser / clearing data | Vaults are per origin + browser; export an encrypted backup before moving. Clearing the static cache keeps the vault; "Reset all local app data" deletes it |
| Passkey unavailable | Needs HTTPS or localhost; choose **Use only a Vault key** if PRF is unavailable |

Authoritative version sources: `extension/manifest.json`, the userscript
`@version`, and `Cargo.toml`. Compatible combinations are in the
[wiki version table](docs/wiki/README.md).

## Documentation

- [Wiki](docs/wiki/README.md) — architecture, security, background,
  plugins, companions, deployment, limitations
- [System specification](docs/SPEC.md) ·
  [Plugin host specification](docs/wasm-agent-plugin-host.md) ·
  [Background tickets](docs/background-tickets.md) ·
  [Deployment guide](docs/deploy/README.md)

## License

[GNU Affero General Public License v3.0](LICENSE) (AGPL-3.0-only). Third-party components retain their original licenses; attributions and details are in [NOTICE](NOTICE).
