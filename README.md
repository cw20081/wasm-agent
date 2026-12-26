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

## What you can do

| Area | What it means |
| --- | --- |
| Chat with models | OpenAI-compatible APIs, Anthropic, Gemini, Goose provider profiles, or ChatGPT plan sign-in (OAuth callback / device code via a companion). Streaming, attachments, slash commands, history search. |
| Give it tools | Skills, recipes, sub-agents, Streamable HTTP MCP tools, a `run_javascript` sandbox, long-term memory you approve. |
| Workspace | Files in OPFS or an authorized folder, edited in the built-in CodeMirror panel. |
| Install WASM plugins | Core WASM, WASI Preview 1, WIT Component, Extism, and Web UI packages — including a Linux VM ([unkernel](examples/unkernel-workspace/README.md)), a Tailscale node, and the PhotoCraft / DeckCraft editors with their original interfaces plus agent tools on the same document. |
| Connect remote agents | Named ACP v1 endpoints (including a native Goose server); delegate tasks (approval depends on mode; see Security). |
| Control web pages | Open / snapshot / act on pages through the extension or userscript, see the [tool execution architecture](docs/wiki/architecture.md) (Chinese). |
| Background work | Scheduled recipes, reminders, and resumed turns that run with the tab closed (browser still open), bounded by signed tickets. |
| Own your data | Encrypted vault unlocked by a WebAuthn PRF passkey or a recovery key; encrypted backup export / restore. English and Traditional Chinese UI. |

Honest limits up front: nothing runs while the browser is fully closed;
the userscript has no background environment, notifications, or automatic
OAuth callback capture; release Firefox requires the AMO-signed extension
package. See the [limitations page](docs/wiki/limitations.md) for the
complete list.

## Get started

**Just try it:** open the GitHub Pages deployment at
<https://cw20081.github.io/wasm-agent/> (published from `main`).

> ⚠️ The Pages build is a **shared-origin trial**: every repo page under
> `cw20081.github.io` shares one origin, which contradicts the
> dedicated-origin advice in the [security model](docs/wiki/security.md)
> (same-origin page code can call the bridge you authorized for the
> companion). Fine for trying; self-host on a dedicated subdomain for
> long-term keys and conversations.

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
   automatically. Devices without passkey PRF get a recovery-key-only
   vault (type the key at every unlock).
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
Importing a backup that includes settings requires binding the new
device's passkey: if binding fails or is cancelled the import aborts and
nothing is written (there is no skip option). A successful bind decouples
the copy — the backup key and the original device's passkey stop
unlocking it, and a fresh recovery key is issued. Copies imported before
this rule that still accept the backup key can finish decoupling in
**Settings → Authentication** with one click.

### Passkey requirements and moving devices

- Use HTTPS or `localhost`. Your browser, OS and chosen password manager or security key must support WebAuthn PRF together and verify you with a PIN, biometrics or equivalent. Ordinary passkey sign-in alone does not establish PRF support.
- Password managers can sync credentials. The vault stays in the browser. Unlocking with a synced credential requires the matching vault, the same site domain, the enrolled credential and the same PRF result. A newly enrolled credential may also sync to other devices. For device-only access, choose a non-syncing PRF-capable authenticator.
- **Before moving**, select **Provider and Goose settings** in the export and save the backup key separately. In an empty browser profile on the destination, import the archive, enter its backup key and create a new passkey. The source device need not be present. Save the new recovery key, reload, unlock with the new passkey and check your data before erasing the original.
- Without PRF you can create a recovery-only vault but cannot complete this rebind. Exports without settings retain the original unlock methods. Keep the original vault recovery key or a usable original passkey. Rebinding leaves the original archive usable with its backup key, so store them separately.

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

**Pairing the companion:** only the local dev origins
`http://localhost:8080` / `http://127.0.0.1:8080` are allowed by default.
HTTPS alone is not authorization (any website could otherwise use the
companion with your credentials), so for the official Pages build or a
self-hosted app, add its exact **origin** (scheme + host + port, no path;
for Pages that is `https://cw20081.github.io`, without `/wasm-agent/`)
to the companion's allowlist:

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

Start chats from the Local or ACP section of the sidebar. To delegate a task from a local chat, type `@` at the start of a message, pick a configured server (or filter by prefix and press Tab), then enter the task. For example, `@"Claude Code" Review the preceding code block`. Only a leading mention enables one delegation to that server. The local model summarizes relevant history and selects earlier messages by unique quotations. The app sends the summary, the latest visible exchange, the full text of selected messages and the original task to a new remote session. With no history it sends only the task. Missing or ambiguous quotations and payloads over 8,192 UTF-8 bytes stop delivery.

For stdio agents, use the [ACP gateway](tools/acp-stdio-gateway.mjs) and sign in on the agent host first. The gateway bearer token only authorizes gateway access. The web client does not handle the external agent's OAuth callbacks.

## Architecture

```mermaid
flowchart TB
  UI["React UI"] --> Client["browser-client WASM<br/>Vault / workspace / networking"]
  Client <-->|"ACP v1 + host RPC"| Worker["agent-worker WASM<br/>Goose loop (GDK 0.1.0-alpha.13)"]
  Client --> Vault[("Vault: encrypted<br/>localStorage + OPFS")]
  Client --> Plugin["WASM / Web UI plugins<br/>Worker / sandbox iframe"]
  Client <-->|"origin allowlist"| Ext["Extension 0.7.15<br/>proxy / page control / tier-A background"]
  Client <-->|"GM mailbox"| US["Userscript 1.5.9<br/>proxy / page control / guest-http"]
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
  only. Tickets default to no tools, files, memory, browser or plugin permissions. Model jobs retain provider connectivity. Schedule changes require confirmation even in Auto-allow.
- **Plugins are WASM plugins.** Default-deny capabilities, opaque sandbox
  iframes or isolated workers, SHA-256-pinned manifests. `examples/` holds
  only directly installable manifest + README + pinned archive
  (exceptions — unkernel, tailscale, and the canvas reference shape —
  are named in the [plugin wiki](docs/wiki/plugins.md)).

## Security summary

- **Vault.** Random 256-bit data key wrapped by HKDF-SHA-256 keys derived
  from a WebAuthn PRF passkey or a recovery key; per-purpose
  XChaCha20-Poly1305 encryption for conversations, credentials, settings,
  and memory. Workspace files are plaintext by design; data sent to a
  model or remote tool is decrypted at use time and sent to that service.
- **Approval cards.** Modes (names as in the UI): **Smart review
  (ask before changes)** — the default for a new chat; the choice is
  remembered per conversation — **Ask every time**, **Chat only**,
  **Review for me** and **Auto-allow**. Review for me uses up to six extra requests to the current model per turn to review new files and one-time reminders. These calls may incur charges. Auto-allow still asks about unfamiliar origins, memory changes, schedule changes and plugin installs or updates. Risky browser actions on approved origins and installed plugin tools may run directly. Use **Pause control** in the extension to suspend its page controls across tabs. Resuming requires a fresh snapshot. The stranger card offers **"allow only this time (do not
  remember)"** and **"allow and remember this domain"**; only the
  latter writes a persistent grant, and browsing vs agent-network are
  separate lists with separate consents (revoke each list separately
  in Settings → App → Network permissions to cut a domain off fully).
  Revocation also blocks already-scheduled background tickets from
  that domain until it is authorized again; if the background sync of
  a revocation cannot be confirmed, settings says so instead of
  pretending. Prompt injection remains a risk in Auto-allow.
  Outside Auto, "always allow in this chat" covers ordinary local
  tools and, per plugin at its current revision, an installed
  plugin's own tools (the card lists them all) for the session epoch;
  host management, MCP, delegation, schedules, settings/memory
  writes, browser actions, and instruction-path writes ask every
  time.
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
| Passkey unavailable | Needs HTTPS or localhost; without PRF support you get a recovery-key-only vault |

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

[Apache License 2.0](LICENSE) (SPDX: `Apache-2.0`). Based on
[Goose](https://github.com/aaif-goose/goose) (GDK 0.1.0-alpha.13, with
local WASM patches under `patches/`). See [NOTICE](NOTICE) for other
third-party attributions; example plugins carry their upstream sources
and licences in their READMEs.
