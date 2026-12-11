# wasm-agent

[繁體中文](README.zh-TW.md)

A local-first AI workspace that runs the [Goose](https://github.com/aaif-goose/goose) agent in the browser. Serve the app as static files. The browser connects to model providers and optional remote services.

## Architecture

```text
React UI → browser-client WASM + broker ↔ agent-worker WASM (Goose)
                       │
                       ├─ Vault (WebAuthn PRF or recovery key)
                       ├─ Workspace files (OPFS or authorized folder)
                       ├─ Models (direct, extension or userscript)
                       └─ Remote agents (ACP) and tools (MCP / WASM plugins)
```

- **UI and agent.** React renders chat, settings, and the CodeMirror editor. The browser client exchanges ACP v1 messages with a separate Rust WASM worker. The worker runs the Goose loop and calls back to the browser host for storage, credentials, networking, and tools. The independent GPUI editor build is optional.
- **Goose integration.** The Rust workspace pins Goose GDK **0.1.0-alpha.13** from crates.io. It uses the Goose SDK agent loop and applies a local WASM compatibility patch to the matching `goose-context-management` crate. Remote ACP servers, including a native Goose server, run separately and have their own versions and session stores.
- **Browser execution.** The broker handles provider requests. Extensions and userscripts can supply supported network and browser-control capabilities. Eligible local work can run through the site's Service Worker or the extension background runtime, depending on the provider transport. See the deployment guide for browser restrictions.

## Passkey and encrypted Vault

1. At setup, the browser generates a random 256-bit Vault data key and a separate recovery key. A compatible passkey evaluates WebAuthn PRF locally. HKDF-SHA-256 derives a key-wrapping key separately from each unlock method, so either method can unlock the same data key. Without PRF support, setup can create a recovery-key-only Vault.
2. The browser broker opens the Vault locally. It holds the unlocked data key in memory and derives purpose-specific keys for authenticated XChaCha20-Poly1305 encryption. The Vault record in localStorage contains wrapped keys, encrypted settings and unlock metadata. Local session logs and indexes are stored encrypted in OPFS.
3. Vault protection covers local conversations, stored memory, saved Provider and ChatGPT OAuth credentials, ACP and MCP connection settings and the credential store. Plain workspace files, static caches and data on remote services have separate storage boundaries. The background queue uses a separate browser-managed encryption key. Data needed by a model or remote tool is decrypted when used and sent to that service.

Use HTTPS or localhost for passkeys. Keep the recovery key outside the browser and export an encrypted backup before clearing browser data or moving to a different origin.

## Features

| Area | What you can do |
| --- | --- |
| Models | Configure provider profiles and stream responses from OpenAI-compatible APIs, Anthropic, Gemini, or supported Goose provider profiles. ChatGPT plan sign-in supports callback and device-code flows through a compatible companion. |
| Chats and tools | Manage local sessions, search history, attach files, use slash commands, and run skills, recipes, sub-agents, and Streamable HTTP MCP tools. |
| Workspace | Browse and edit plain-text files in the CodeMirror panel. Install compatible Core WASM, WASI Preview 1, WIT Component, Extism, and Web UI plugins. |
| Remote agents | Connect to named ACP v1 endpoints, including a compatible Goose server, and delegate tasks from a local session. Available operations depend on the server. |
| Browser and background work | Control web pages through an extension or userscript. Resume eligible local turns and run recipe schedules through a Service Worker or extension background runtime. Browser wake-up determines when jobs run. |
| Data | Unlock the encrypted vault with a WebAuthn PRF passkey or recovery key. Export encrypted backups and restore them into an empty installation. English and Traditional Chinese are available. |

## Quick start

Install Node.js with npm, Rust with the stable toolchain, and the tools below. Run from the repository root.

```sh
rustup target add wasm32-unknown-unknown --toolchain stable
cargo install wasm-bindgen-cli --version 0.2.130 --locked
cargo install trunk --locked
cd app
npm ci
trunk serve
```

The Trunk build prepares the pinned third-party sources under `vendor/` and applies the checked-in patches. For direct Cargo builds or tests, run `sh tools/setup-vendor.sh` first. The setup requires `curl`, `tar`, `patch`, and GNU coreutils.

1. Open [localhost:8080](http://localhost:8080). Create a vault and save the recovery key. HTTPS or localhost is required for passkeys.
2. Open **Settings → Models**. Add an API provider and select its connection method. For ChatGPT plan sign-in or cross-origin proxying, set up a compatible [extension](extension/) or [userscript](userscript/) first.
3. Create a **Local** chat and type `/` to browse commands. Use the upper-right panel to edit workspace files or open an installed Web UI plugin. Install plugins in **Settings → Extensions → WASM Plugin**. Add remote endpoints in **Settings → Agent → ACP Servers**.

## Specification and deployment

- [System specification](docs/SPEC.md)
- [WASM plugin formats, installation and security](docs/wasm-agent-plugin-host.md)
- [unkernel setup with MITM, Tailscale DERP, or Headscale (Traditional Chinese)](examples/unkernel-workspace/README.md)
- [Static deployment, remote ACP and background execution](docs/deploy/README.md)
- [Backlog](docs/TODO.md)

## License

Licensed under the [Apache License 2.0](LICENSE) (SPDX: `Apache-2.0`). See [NOTICE](NOTICE) for third-party attributions.
