# wasm-agent

[English](README.md) · [Wiki](docs/wiki/README.md)

跑在瀏覽器裡的本機優先 AI 工作區。網站是純靜態檔案——中間沒有
wasm-agent 伺服器。Agent（[Goose](https://github.com/aaif-goose/goose)
SDK 迴圈，編譯成 WASM）在頁面內執行，資料加密存在你的裝置上，瀏覽器
直接連你設定的模型供應商與服務。選用的 companion（extension 或
userscript）補上跨來源代理、網頁控制，以及關閉分頁後繼續工作的能力。

## 能做什麼

| 項目 | 說明 |
| --- | --- |
| 與模型對話 | OpenAI 相容 API、Anthropic、Gemini、Goose provider profile，或 ChatGPT 訂閱登入（經 companion 的 OAuth callback／裝置碼）。串流、附件、斜線指令、歷史搜尋。 |
| 給它工具 | Skill、recipe、子代理、Streamable HTTP MCP 工具、`run_javascript` 沙盒、經你審核的長期記憶。 |
| 工作區 | OPFS 或授權資料夾的檔案，在內建 CodeMirror 面板編輯。 |
| 安裝 WASM 插件 | Core WASM、WASI Preview 1、WIT Component、Extism、Web UI 套件——含 Linux VM（[unkernel](examples/unkernel-workspace/README.md)）、Tailscale 節點，以及 PhotoCraft／DeckCraft 原介面 + agent 工具操作同一文件。 |
| 連遠端 agent | 具名 ACP v1 端點（含原生 Goose server）；委派逐次核准。 |
| 操作網頁 | 經 extension 或 userscript 開啟／快照／操作頁面，高風險動作跳核准卡。 |
| 背景工作 | 排程 recipe、提醒、未完成回合接續，分頁關閉（瀏覽器還開著）時執行，受簽章 ticket 約束。 |
| 資料自己管 | 加密 Vault 以 WebAuthn PRF passkey 或復原金鑰解鎖；加密備份匯出／還原。介面英文／正體中文。 |

先講限制：瀏覽器完全關閉時什麼都不跑；userscript 沒有背景環境、系統
通知與 OAuth callback 自動攔截；Firefox 正式版不能安裝未簽章的
extension 封包。完整清單在[限制誠實清單](docs/wiki/limitations.md)——
相信任何摘要之前先讀它，包括這份 README。

## 開始使用

**只想試用**：開啟 GitHub Pages 部署（由 `main` 發布），建立 Vault、
保存復原金鑰，到**設定 → 模型**新增 provider。直連受 provider 的 CORS
政策約束；ChatGPT 訂閱登入或跨來源代理請先裝 companion。

**Release 資產選哪個？** 每次 push `main` 發布一個預發行版本，四個
互相獨立的資產：

| 資產 | 適合誰 |
| --- | --- |
| `wasm-agent.zip` | 自架靜態站：解壓後以 HTTPS 或 localhost 提供。 |
| `wasm-agent-companion-<version>.xpi` | Firefox。未簽章：正式版常駐安裝需 AMO 簽章版；此檔可暫時載入，或在 ESR／Developer／Nightly 安裝。 |
| `wasm-agent-companion-chrome-<version>.zip` | Chrome／Edge：解壓後開發者模式 Load unpacked。 |
| `wasm-agent-<version>.user.js` | Safari／iPad 或不能裝 extension：在 userscript 管理器安裝。前景能力與 extension 對齊；背景執行做不到（平台限制）。 |

App 與 companion 請同版：app 釘選 companion 雜湊，版本不符會降級敏感
能力而不是靜默失敗。詳見[部署與資產](docs/wiki/deployment.md)、
[Companion 對照](docs/wiki/companions.md)。

**從原始碼跑：**

```sh
rustup target add wasm32-unknown-unknown --toolchain stable
cargo install wasm-bindgen-cli --version 0.2.130 --locked
cargo install trunk --locked
cd app && npm ci && trunk serve   # http://localhost:8080
```

Passkey 需要 HTTPS 或 localhost。建立 Vault、復原金鑰存瀏覽器外、
**設定 → 模型**新增模型、建 **Local** 對話、輸入 `/` 看指令。插件在
**設定 → 擴充功能 → WASM Plugin** 安裝（貼 manifest URL，如
[範例](docs/wiki/plugins.md)）；遠端端點在**設定 → 代理 → ACP 伺服器**。

## 架構

```mermaid
flowchart TB
  UI["React 介面"] --> Client["browser-client WASM<br/>Vault / 工作區 / 網路"]
  Client <-->|"ACP v1 + host RPC"| Worker["agent-worker WASM<br/>Goose 迴圈 (GDK 0.1.0-alpha.13)"]
  Client --> Vault[("Vault：加密<br/>localStorage + OPFS")]
  Client --> Plugin["WASM / Web UI 插件<br/>Worker / sandbox iframe"]
  Client <-->|"origin allowlist"| Ext["Extension 0.7.6<br/>代理 / 網頁控制 / tier A 背景"]
  Client <-->|"GM 信箱"| US["Userscript 1.5.0<br/>代理 / 網頁控制 / guest-http"]
  Client --> Provider["模型 / MCP / ACP<br/>直連，受 CORS 約束"]
  Ext --> Provider
  US --> Provider
```

- **靜態、無後端。** Trunk 把 app 建置為靜態檔案；Rust workspace 釘選
  crates.io 的 Goose GDK **0.1.0-alpha.13**，`goose-context-management`
  套本機 WASM patch。遠端 ACP 伺服器各自執行、各自版本與 session 儲存。
- **背景 = 分頁關閉、瀏覽器開著。** 工作在 app Service Worker（tier
  B/C）或 extension runtime（tier A）執行，受 HMAC 簽章 capability
  ticket 約束——scope、budget、expiry、revoke epoch；子 ticket 只能
  收窄。憑證密封在 extension custodian，永不以快照進佇列。插件與網頁
  控制在 tier A 的 ticket scope 內執行；需要 guest network、file
  exchange 或 sandbox-off 的套件在排程時明確拒絕並給理由。
- **插件就是 WASM 插件。** Default-deny 能力、opaque sandbox iframe 或
  隔離 Worker、SHA-256 釘選 manifest。`examples/` 只放可直接安裝的
  manifest + README + 釘選 archive。

## 安全一頁看懂

- **Vault。** 隨機 256-bit 資料金鑰，由 WebAuthn PRF passkey 或復原
  金鑰經 HKDF-SHA-256 派生的金鑰包裝；對話、憑證、設定、記憶以
  per-purpose XChaCha20-Poly1305 加密。一般工作區檔案刻意明文；送往
  模型或遠端工具的資料在使用時解密並送往該服務。
- **核准卡。** 外部呼叫（插件工具、MCP、委派、排程、設定寫入）逐次
  詢問；「永遠允許」只適用一般本機工具，指令類路徑寫入永遠逐次。
- **Companion 驗證，誠實版。** Runtime identity 只能分辨 native／
  outdated／unknown／unverified，不能證明防偽。真驗證在安裝前：
  SHA-256 + 大小釘選、app 內檔案驗證器、商店／AMO 簽章。非 native
  companion 被禁背景 provision、guest HTTP 與 browser submit。
- **網路授權不是防火牆。** 經 broker 的請求（模型、MCP／ACP、插件
  fetch、guest HTTP）過逐 origin、可撤銷的授權。Artifact 轉址、受控
  頁面子資源、XHR／WebSocket、經典 worker 未涵蓋；沙箱插件由 CSP
   containment（圍堵），sandbox-off 是受信任模式。
- **信任邊界。** App origin 是信任根：部署在專屬 origin，不要共享
  origin。Guest HTTPS 路徑刻意在插件內終止 guest TLS（每次掛載的 CA、
  私鑰不出 WASM 記憶體），因為講 socket 的 guest 無法直接用只有 fetch
  的宿主；每個 origin 仍需你的授權。

完整模型：[安全模型](docs/wiki/security.md) ·
[背景執行](docs/wiki/background.md) ·
[Plugin 標準](docs/wiki/plugins.md)

## 文件

- [Wiki](docs/wiki/README.md) — 架構、安全、背景、插件、companion、
  部署、限制
- [系統規格](docs/SPEC.md) ·
  [Plugin host 規格](docs/wasm-agent-plugin-host.md) ·
  [背景 ticket](docs/background-tickets.md) ·
  [部署指南](docs/deploy/README.md) ·
  [待辦](docs/TODO.md)

## 授權

[Apache License 2.0](LICENSE)（SPDX：`Apache-2.0`）。第三方聲明見
[NOTICE](NOTICE)；範例插件的上游授權見各自 README。
