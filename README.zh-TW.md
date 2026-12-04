# wasm-agent

[English](README.md)

基於 [Goose](https://github.com/aaif-goose/goose) 的瀏覽器 AI 工作區。React 主介面搭配獨立的 Rust WebAssembly Worker，執行 **Goose GDK 0.1.0-alpha.13** 對話迴圈。此版號是 SDK 預發行版。專案對同版 `goose-context-management` 套用 WASM 相容性 patch。應用程式可部署在靜態主機。

## 功能

| 項目 | 使用方式 |
| --- | --- |
| 模型 | 設定多組 Provider，使用 OpenAI 相容 API、Anthropic、Gemini 或支援的 Goose Provider 串流回覆。ChatGPT 訂閱可透過相容的擴充功能或 userscript，以 callback 或裝置碼登入。 |
| 對話與工具 | 管理本機對話、搜尋紀錄、附加檔案，使用斜線指令、Skill、Recipe、子代理與 Streamable HTTP MCP 工具。 |
| 工作區 | 在右側 CodeMirror 面板瀏覽及編輯純文字檔。可安裝符合規格的 Core WASM、WASI Preview 1、WIT Component、Extism 及 Web UI 插件。 |
| 遠端代理 | 連接具名 ACP v1 端點，包括相容的 Goose 伺服器，也可從本機對話委派任務。可用操作依伺服器而定。 |
| 網頁與背景工作 | 透過擴充功能或 userscript 操作網頁。透過 Service Worker 或擴充功能背景環境接續符合條件的本機回合及執行 Recipe 排程。執行時間取決於瀏覽器何時喚醒。 |
| 資料 | 用支援 WebAuthn PRF 的 Passkey 或復原金鑰解鎖加密 Vault。可匯出加密備份，並在空白環境還原。介面支援正體中文、英文。 |

## 快速開始

安裝含 npm 的 Node.js、Rust stable 工具鏈及下列工具。從專案根目錄執行。

```sh
rustup target add wasm32-unknown-unknown --toolchain stable
cargo install wasm-bindgen-cli --version 0.2.130 --locked
cargo install trunk --locked
cd app
npm ci
trunk serve
```

1. 開啟 [localhost:8080](http://localhost:8080)，建立 Vault 並妥善保存復原金鑰。Passkey 需要 HTTPS 或 localhost。
2. 到 **設定 → 模型** 新增 API Provider 並選擇連線方式。若使用 ChatGPT 訂閱登入或跨來源代理，先設定相容的[擴充功能](extension/)或 [userscript](userscript/)。
3. 新增 **Local** 對話，輸入 `/` 查看支援指令。從右上角開啟面板，可編輯工作區檔案或開啟已安裝的 Web UI 插件。安裝入口在 **設定 → 擴充功能 → WASM Plugin**。要連遠端，到 **設定 → 代理 → ACP 伺服器** 新增端點。

本機資料綁定瀏覽器的來源。請用相同的網址開啟既有 Vault，變更部署來源前先備份。

## 規格與部署

- [系統規格](docs/SPEC.md)
- [WASM 插件格式、安裝與安全](docs/wasm-agent-plugin-host.md)
- [靜態部署、遠端 ACP 與背景執行](docs/deploy/README.md)
- [待辦](docs/TODO.md)

## 授權

專案自有程式碼與文件採用 [Apache-2.0](LICENSE)，允許商業使用，與 [Goose 上游授權](https://github.com/aaif-goose/goose/blob/main/LICENSE)一致。第三方材料沿用原有授權。詳見 [NOTICE](NOTICE)。

可以公開原始碼並限制商用，這屬於 source-available 授權。[開源定義](https://opensource.org/osd)要求允許商業用途。若要限制自有程式碼的商用，需要另選授權並具備相應的權利。Goose 等上游元件原有的授權仍然有效。
