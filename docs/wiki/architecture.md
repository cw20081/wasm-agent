# 架構

## 一句話

純靜態網站 + 瀏覽器內 WASM agent + 本機加密 Vault；companion（extension／
userscript）是選用的能力放大器，不是後端。沒有 wasm-agent 伺服器在中間
轉發你的對話或金鑰——瀏覽器直接連你設定的模型供應商、MCP、ACP 端點。

## 元件圖

```mermaid
flowchart TB
  subgraph Browser["瀏覽器"]
    UI["React UI<br/>對話 / 設定 / CodeMirror 編輯器"]
    Client["browser-client WASM<br/>Vault / 工作區 / 遠端連線 / 瀏覽器能力"]
    Worker["agent-worker WASM<br/>Goose 對話迴圈 (GDK 0.1.0-alpha.13)"]
    Vault[("Vault<br/>localStorage 加密紀錄 + OPFS 加密 session")]
    WS[("工作區檔案<br/>OPFS 或授權資料夾（明文）")]
    SW["App Service Worker<br/>PWA 背景 (tier B/C)"]
    Plugin["WASM / Web UI 插件<br/>Worker 或 opaque sandbox iframe"]
    UI --> Client
    Client <-->|"ACP v1 / JSON-RPC + 私有 host RPC"| Worker
    Client --> Vault
    Client --> WS
    Client --> Plugin
    SW -.-> Worker
  end
  subgraph Companion["Companion（選用）"]
    Ext["Extension 0.7.10<br/>代理 / 網頁控制 / 背景 custodian (tier A)"]
    US["Userscript 1.5.3<br/>代理 / 網頁控制 / guest-http（前景）"]
  end
  Client <-->|"origin allowlist 橋樑"| Ext
  Client <-->|"GM 信箱 / XHR"| US
  Client -->|"直連（受 CORS 約束）"| Provider["模型供應商<br/>OpenAI 相容 / Anthropic / Gemini / ChatGPT 訂閱"]
  Ext --> Provider
  US --> Provider
  Client --> MCP["MCP 伺服器（Streamable HTTP）"]
  Client --> ACP["遠端 ACP v1 端點<br/>（含原生 Goose server）"]
```

## 執行環境

| 環境 | 跑什麼 | 何時 |
| --- | --- | --- |
| App 分頁 | React UI、browser-client、agent-worker、前景插件 | 分頁開啟時 |
| App Service Worker | 同一份 agent WASM（tier B/C 背景） | 分頁關閉、瀏覽器還開著；喚醒時機由瀏覽器決定 |
| Extension 背景 | 同一份 agent WASM + custodian + 背景插件 host（tier A） | 分頁關閉、瀏覽器還開著 |
| 插件 Worker / iframe | 二進位插件（獨立 Worker）／Web UI 插件（opaque sandbox iframe） | 前景或 tier A 背景（見[背景執行](background.md)） |
| 受控分頁 | browser controller 目標頁（藍色外框） | agent 操作網頁時 |

瀏覽器完全關閉時什麼都不跑——這是平台事實，不是設定問題。背景細節見
[背景執行](background.md)。

## 功能範疇

- **模型**：多組 provider profile，OpenAI 相容 Chat Completions／Responses、
  Anthropic、Gemini、Goose provider 目錄、ChatGPT 訂閱登入（OAuth callback／
  裝置碼，依 companion 能力）。連線方式：直連（CORS 約束）、extension 代理、
  userscript 代理。
- **對話與工具**：本機 session、歷史搜尋、附件、斜線指令、skill、recipe、
  子代理（lead／worker 模型路由）、`run_javascript` 隔離沙盒、長期記憶
  （使用者審核後保存）。
- **工作區**：OPFS 預設工作區，可授權外部資料夾；右側 CodeMirror 編輯器
  （2 MiB 純文字上限，保留編碼與換行，檢查外部衝突）。
- **插件**：Core WASM、WASI Preview 1、WIT Component、Extism、Web UI
  （v2 workspace package）。見 [Plugin 標準](plugins.md)。
- **遠端 agent**：具名 ACP v1 端點（含原生 Goose），本機與遠端 session 共存；
  `delegate_acp` 委派是否需核准依核准模式而定（自動允許不跳卡，見
  [安全模型](security.md)）。跨端接續不代表工作區／附件／程序狀態同步。
- **MCP**：本機 Streamable HTTP tools 與文字 prompts；具名密碼 `!secret.name`
  使用時解析。MCP OAuth 探索與自動換票尚未支援。
- **網頁控制**：`browser_open`／`browser_snapshot`／`browser_action`，經
  extension 或 userscript；快照綁定 tab／frame／document，文件變更要重取。
- **背景工作**：recipe 排程（單次／固定間隔）、未完成回合接續、提醒、通知。
  見[背景執行](background.md)。
- **資料**：Passkey（WebAuthn PRF）或復原金鑰解鎖 Vault；加密備份匯出／
  在空白環境還原；介面英文／正體中文。

不在範圍／未完成：原生 Goose 的 shell extensions、完整 Open Plugins、
進階 Recipe（sub-recipes、response schema、settings／retry）、A2UI 接線、
儲存同步（S3／R2）。完整清單見[限制](limitations.md) 與
[TODO](../TODO.md)。

## 原始碼地圖

| 路徑 | 內容 |
| --- | --- |
| `app/` | React UI、Trunk 建置、PWA、插件 host 前端邏輯（`src-web/`） |
| `crates/` | Rust workspace：`vault`、`llm`、`broker`、`agent`、`agent-wire`、`agent-worker`、`browser-client`、`ui-i18n` |
| `components/` | plugin-runtime、ui-plugin（WIT） |
| `extension/` | Extension companion（MV3，Chrome／Firefox 共用） |
| `userscript/` | Userscript companion 原始碼與 bundle |
| `examples/` | 可直接安裝的範例插件（manifest + README + SHA-256 釘選 archive） |
| `skills/` | 內建 skill |
| `tools/` | 建置、打包、E2E／smoke、mcp-adapter 等開發工具 |
| `gpui/` | GPUI 獨立編輯器（選用；主介面是 React + CodeMirror，沒有載入 GPUI） |
| `vendor/`、`patches/` | 釘選的第三方原始碼與本機 patch（建置時準備） |

深規格：[SPEC.md](../SPEC.md)。
