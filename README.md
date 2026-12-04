# wasm-agent

[繁體中文](README.zh-TW.md)

A browser-based AI workspace built on [Goose](https://github.com/aaif-goose/goose). The React app runs the **Goose GDK 0.1.0-alpha.13** agent loop in a separate Rust WebAssembly worker. The version refers to the pre-release SDK. The project carries a WASM compatibility patch for the matching `goose-context-management` crate. The app can be hosted as static files.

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

1. Open [localhost:8080](http://localhost:8080). Create a vault and save the recovery key. HTTPS or localhost is required for passkeys.
2. Open **Settings → Models**. Add an API provider and select its connection method. For ChatGPT plan sign-in or cross-origin proxying, set up a compatible [extension](extension/) or [userscript](userscript/) first.
3. Create a **Local** chat and type `/` to browse commands. Use the upper-right panel to edit workspace files or open an installed Web UI plugin. Install plugins in **Settings → Extensions → WASM Plugin**. Add remote endpoints in **Settings → Agent → ACP Servers**.

Local data is scoped to the browser origin. Keep using the same URL to open an existing vault. Back up the data before changing deployment origin.

## Specification and deployment

- [System specification](docs/SPEC.md)
- [WASM plugin formats, installation and security](docs/wasm-agent-plugin-host.md)
- [Static deployment, remote ACP and background execution](docs/deploy/README.md)
- [Backlog](docs/TODO.md)

## License

Project-authored code and documentation use [Apache-2.0](LICENSE), which permits commercial use and aligns with the [upstream Goose license](https://github.com/aaif-goose/goose/blob/main/LICENSE). Third-party materials retain their own terms. See [NOTICE](NOTICE).

Publishing source with a noncommercial restriction is a source-available licensing choice. The [Open Source Definition](https://opensource.org/osd) requires allowing use in business. A restriction on project-owned code would require a different license and the relevant rights. Existing grants for Goose and other upstream material would continue to apply.
