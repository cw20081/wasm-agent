# wasm-agent

[English](README.md)

在瀏覽器執行 [Goose](https://github.com/aaif-goose/goose) 的本機優先 AI 工作區。網站可部署為靜態檔案，由瀏覽器連接模型供應商及選用的遠端服務。

## 架構

```text
React 介面 → browser-client WASM ＋ Broker ↔ agent-worker WASM（Goose）
                          │
                          ├─ Vault（WebAuthn PRF 或復原金鑰）
                          ├─ 工作區檔案（OPFS 或已授權目錄）
                          ├─ 模型（直連、擴充功能或 userscript）
                          └─ 遠端代理（ACP）及工具（MCP／WASM 插件）
```

- **介面與 Agent。** React 提供對話、設定與 CodeMirror 編輯器。瀏覽器端 Client 透過 ACP v1 與獨立的 Rust WASM Worker 通訊。Worker 執行 Goose 對話迴圈，再呼叫瀏覽器宿主處理儲存、憑證、網路及工具。GPUI 編輯器可另外建置。
- **Goose 整合。** Rust workspace 固定使用 crates.io 的 Goose GDK **0.1.0-alpha.13**，沿用 Goose SDK 的 Agent 迴圈，並為同版的 `goose-context-management` 套用本機 WASM 相容性修補。原生 Goose 等遠端 ACP 伺服器各自執行，使用各自的版本及對話儲存。
- **瀏覽器執行。** Broker 處理模型請求。擴充功能及 userscript 可依能力提供網路代理與網頁控制。符合條件的本機工作可依 Provider 連線方式由網站 Service Worker 或擴充功能背景環境執行。瀏覽器限制詳見部署指南。

## Passkey 與加密 Vault

1. 建立 Vault 時，瀏覽器產生隨機的 256 位元資料金鑰和獨立的復原金鑰。相容的 Passkey 透過 WebAuthn PRF 在本機運算。兩種解鎖方式各自以 HKDF-SHA-256 派生包裝金鑰，都可解開同一把資料金鑰。瀏覽器或驗證器無法使用 PRF 時，可以建立僅用復原金鑰的 Vault。
2. Broker 在瀏覽器本機解鎖 Vault，將解開的資料金鑰保存在記憶體，按用途派生金鑰並使用 XChaCha20-Poly1305 驗證加密。localStorage 的 Vault 紀錄存放已包裝的金鑰、加密設定和解鎖中繼資料。本機對話日誌及索引加密存放在 OPFS。
3. Vault 保護本機對話、已儲存的記憶、Provider 與 ChatGPT OAuth 憑證、ACP 和 MCP 連線設定及密碼庫。一般工作區檔案、靜態快取與遠端服務資料各有儲存邊界。背景佇列使用獨立的瀏覽器加密金鑰。模型或遠端工具需要的資料會在使用時解密並送往該服務。

Passkey 需要 HTTPS 或 localhost。請在瀏覽器外妥善保存復原金鑰，並在清除瀏覽器資料或變更網站來源前匯出加密備份。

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

Trunk 建置時會把固定版本的第三方原始碼準備到 `vendor/`，並套用版控中的修補檔。若直接用 Cargo 建置或測試，請先執行 `sh tools/setup-vendor.sh`。準備依賴需要 `curl`、`tar`、`patch` 及 GNU coreutils。

1. 開啟 [localhost:8080](http://localhost:8080)，建立 Vault 並妥善保存復原金鑰。Passkey 需要 HTTPS 或 localhost。
2. 到 **設定 → 模型** 新增 API Provider 並選擇連線方式。若使用 ChatGPT 訂閱登入或跨來源代理，先設定相容的[擴充功能](extension/)或 [userscript](userscript/)。
3. 新增 **Local** 對話，輸入 `/` 查看支援指令。從右上角開啟面板，可編輯工作區檔案或開啟已安裝的 Web UI 插件。安裝入口在 **設定 → 擴充功能 → WASM Plugin**。要連遠端，到 **設定 → 代理 → ACP 伺服器** 新增端點。

## 規格與部署

- [系統規格](docs/SPEC.md)
- [WASM 插件格式、安裝與安全](docs/wasm-agent-plugin-host.md)
- [unkernel 安裝與 MITM、Tailscale DERP、Headscale 設定](examples/unkernel-workspace/README.md)
- [靜態部署、遠端 ACP 與背景執行](docs/deploy/README.md)
- [待辦](docs/TODO.md)

## 授權

本專案採用 [Apache License 2.0](LICENSE)（SPDX：`Apache-2.0`）。第三方授權聲明見 [NOTICE](NOTICE)。
