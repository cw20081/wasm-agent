# wasm-agent

[繁體中文](README.zh-TW.md) · [Wiki](docs/wiki/README.md)

A local-first AI workspace that runs in your browser. The site is pure
static files — there is no wasm-agent server in the middle. The agent
([Goose](https://github.com/aaif-goose/goose) SDK loop, compiled to WASM)
runs in the page, your data is encrypted on your device, and the browser
talks directly to the model providers and services you configure. An
optional companion (browser extension or userscript) adds cross-origin
proxying, web-page control, and work that continues after you close the tab.

## What you can do

| Area | What it means |
| --- | --- |
| Chat with models | OpenAI-compatible APIs, Anthropic, Gemini, Goose provider profiles, or ChatGPT plan sign-in (OAuth callback / device code via a companion). Streaming, attachments, slash commands, history search. |
| Give it tools | Skills, recipes, sub-agents, Streamable HTTP MCP tools, a `run_javascript` sandbox, long-term memory you approve. |
| Workspace | Files in OPFS or an authorized folder, edited in the built-in CodeMirror panel. |
| Install WASM plugins | Core WASM, WASI Preview 1, WIT Component, Extism, and Web UI packages — including a Linux VM ([unkernel](examples/unkernel-workspace/README.md)), a Tailscale node, and the PhotoCraft / DeckCraft editors with their original interfaces plus agent tools on the same document. |
| Connect remote agents | Named ACP v1 endpoints (including a native Goose server); delegate tasks with per-call approval. |
| Control web pages | Open / snapshot / act on pages through the extension or userscript, with approval cards for risky actions. |
| Background work | Scheduled recipes, reminders, and resumed turns that run with the tab closed (browser still open), bounded by signed tickets. |
| Own your data | Encrypted vault unlocked by a WebAuthn PRF passkey or a recovery key; encrypted backup export / restore. English and Traditional Chinese UI. |

Honest limits up front: nothing runs while the browser is fully closed;
the userscript has no background environment, notifications, or automatic
OAuth callback capture; Firefox release builds cannot install the unsigned
extension package. The full list is in the
[limitations page](docs/wiki/limitations.md) — read it before trusting
any summary, including this one.

## Get started

**Just try it:** open the GitHub Pages deployment (published from `main`),
create a vault, save the recovery key, then **Settings → Models** to add a
provider. Direct connections are subject to the provider's CORS policy;
for ChatGPT plan sign-in or cross-origin proxying, install a companion
first.

**Which release asset?** Each push to `main` publishes a prerelease with
four independent assets:

| Asset | Pick it if |
| --- | --- |
| `wasm-agent.zip` | You self-host the static site (serve the unzipped folder over HTTPS or localhost). |
| `wasm-agent-companion-<version>.xpi` | You use Firefox. Unsigned: release Firefox needs an AMO-signed build for permanent install; this file installs temporarily or on ESR/Developer/Nightly. |
| `wasm-agent-companion-chrome-<version>.zip` | You use Chrome/Edge: unzip, then Developer mode → Load unpacked. |
| `wasm-agent-<version>.user.js` | You are on Safari/iPad or cannot install extensions: install in a userscript manager. Foreground features match the extension; background execution does not (platform limit). |

Keep app and companion on the same release: the app pins companion hashes,
and a version mismatch downgrades sensitive capabilities instead of failing
silently. Details: [deployment](docs/wiki/deployment.md),
[companion comparison](docs/wiki/companions.md).

**Run from source:**

```sh
rustup target add wasm32-unknown-unknown --toolchain stable
cargo install wasm-bindgen-cli --version 0.2.130 --locked
cargo install trunk --locked
cd app && npm ci && trunk serve   # http://localhost:8080
```

Passkeys need HTTPS or localhost. Create a vault, keep the recovery key
outside the browser, add a model in **Settings → Models**, create a
**Local** chat, and type `/` for commands. Plugins install in
**Settings → Extensions → WASM Plugin** (paste a manifest URL, e.g. an
[example](docs/wiki/plugins.md)); remote endpoints in
**Settings → Agent → ACP Servers**.

## Architecture

```mermaid
flowchart TB
  UI["React UI"] --> Client["browser-client WASM<br/>Vault / workspace / networking"]
  Client <-->|"ACP v1 + host RPC"| Worker["agent-worker WASM<br/>Goose loop (GDK 0.1.0-alpha.13)"]
  Client --> Vault[("Vault: encrypted<br/>localStorage + OPFS")]
  Client --> Plugin["WASM / Web UI plugins<br/>Worker / sandbox iframe"]
  Client <-->|"origin allowlist"| Ext["Extension 0.7.6<br/>proxy / page control / tier-A background"]
  Client <-->|"GM mailbox"| US["Userscript 1.5.0<br/>proxy / page control / guest-http"]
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
- **Plugins are WASM plugins.** Default-deny capabilities, opaque sandbox
  iframes or isolated workers, SHA-256-pinned manifests. `examples/` holds
  only directly installable manifest + README + pinned archive.

## Security in one page

- **Vault.** Random 256-bit data key wrapped by HKDF-SHA-256 keys derived
  from a WebAuthn PRF passkey or a recovery key; per-purpose
  XChaCha20-Poly1305 encryption for conversations, credentials, settings,
  and memory. Workspace files are plaintext by design; data sent to a
  model or remote tool is decrypted at use time and sent to that service.
- **Approval cards.** External calls (plugin tools, MCP, delegation,
  schedules, settings writes) ask every time; "allow always" only covers
  ordinary local tools, never instruction-path writes.
- **Companion verification, honestly.** Runtime identity only separates
  native / outdated / unknown / unverified — it cannot prove authenticity.
  Real verification is before install: SHA-256 + size pinning, the in-app
  file verifier, store/AMO signatures. Non-native companions are denied
  background provisioning, guest HTTP, and browser submit.
- **Network authorization is not a firewall.** Brokered requests (models,
  MCP/ACP, plugin fetch, guest HTTP) pass per-origin, revocable grants.
  Artifact redirects, controlled-page subresources, XHR/WebSocket, and
  classic workers are not covered; sandboxed plugins are contained by CSP,
  sandbox-off is a trusted mode.
- **Trust boundary.** The app origin is the trust root: deploy on a
  dedicated origin, not a shared one. The guest-HTTPS path deliberately
  terminates guest TLS inside the plugin (per-mount CA, private key never
  leaves WASM memory) because socket-speaking guests cannot otherwise use
  a fetch-only host; every origin still needs your grant.

Full model: [security](docs/wiki/security.md) ·
[background execution](docs/wiki/background.md) ·
[plugin standard](docs/wiki/plugins.md)

## Documentation

- [Wiki](docs/wiki/README.md) — architecture, security, background,
  plugins, companions, deployment, limitations
- [System specification](docs/SPEC.md) ·
  [Plugin host specification](docs/wasm-agent-plugin-host.md) ·
  [Background tickets](docs/background-tickets.md) ·
  [Deployment guide](docs/deploy/README.md) ·
  [Backlog](docs/TODO.md)

## License

[Apache License 2.0](LICENSE) (SPDX: `Apache-2.0`). See [NOTICE](NOTICE)
for third-party attributions; example plugins carry their upstream
licences in their READMEs.
