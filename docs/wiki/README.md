# wasm-agent Wiki

[連線、加密同步與裝置復原](connections.md)

wasm-agent 是跑在瀏覽器裡的 AI 工作區：網站是純靜態檔案，沒有自家後端；
agent（[Goose](https://github.com/aaif-goose/goose) 的 SDK 迴圈）編譯成
WASM 在瀏覽器內執行，資料加密存在本機，瀏覽器直接連模型供應商與選用的
遠端服務。需要跨來源代理、網頁控制或關閉分頁後繼續工作時，再加裝
companion（extension 或 userscript）。

部署：建議使用 <https://wasm-agent.pages.dev/>（專屬 origin，含
COOP/COEP/CORP 跨來源隔離標頭）；GitHub Pages
<https://cw20081.github.io/wasm-agent/> 為備援部署，共用 origin 且
無法自訂回應標頭，cross-origin isolation 不可用，見
[安全模型](security.md)。

本 wiki 為文件總覽與入口；詳細規格見下方對照的原文件。文件與 code
不一致時，以 code 為準。

## 版本

| 元件 | 版本 | 來源 |
| --- | --- | --- |
| App（workspace） | 0.1.0 | `Cargo.toml` `[workspace.package]` |
| Goose GDK | 0.1.0-alpha.13（crates.io 釘選，`goose-context-management` 本機 WASM patch） | `Cargo.toml` |
| Extension companion | 0.7.25 | `extension/manifest.json` |
| Userscript companion | 1.5.14 | `userscript/wasm-agent.user.js` `@version` |
| PhotoCraft 範例插件 | 0.24.6 | `examples/photocraft/manifest.json` |
| DeckCraft 範例插件 | 0.20.0 | `examples/deckcraft/manifest.json` |
| unkernel 範例插件 | 0.3.6（一般／base）/ 0.4.0（guest-http）/ 0.4.0-derp（tailscale／tailscale-base）（依 manifest） | `examples/unkernel-workspace/manifest*.json` |
| Tailscale Bridge 範例插件 | 0.1.0-bridge | `examples/tailscale/manifest.json` |

Release 版號形如 `v0.1.0-build.<workflow 編號>`，每次 push `main` 產生一個
預發行版本，含四個資產；設定 AMO 簽章時另附簽章版 Firefox 封包，
見[部署與資產](deployment.md)。

相容組合：**同一個 release 的 app + companion**（app 內建釘選
companion 的 buildHash 與逐檔清單）。新 app + 舊 companion =
`outdated`（敏感能力降級）；舊 app + 新 companion = `unknown`。
三套版號（app 0.1.0／extension 0.7.x／userscript 1.5.x）各自獨立
演進，不需對齊數字，以同 release 為準。目前僅發布 prerelease，
沒有穩定版；固定版本時請整組使用同一 `v0.1.0-build.<編號>`
release 的資產。

## 目錄

- [架構](architecture.md) — 元件、資料流、執行環境（前景／背景／插件）
- [安全模型](security.md) — 信任邊界、Vault 加密、核准卡、companion 驗證、網路授權、MITM
- [背景執行](background.md) — ticket、custodian、tier A/B/C、背景插件支援與拒絕清單
- [Recipe 與程式化步驟](recipes.md) — prompt recipe、JavaScript 區塊直接執行、tools.* 授權
- [編譯知識](knowledge.md) — 附來源/驗證/取代鏈的知識層、BM25+關係圖、重複守衛、三態更正
- [Plugin 標準](plugins.md) — 格式、manifest、安裝形狀、範例、craft adapter
- [Companion 對照](companions.md) — extension 與 userscript 的能力對照與平台限制
- [部署與資產](deployment.md) — release 資產、靜態部署標頭、Pages、release 流程
- [連線與工作區同步](connections.md) — GitHub／S3／Drive 連線、加密同步（單一服務）、裝置復原、供應商預算
- [本機 LLM](local-llm.md) — wllama 本機模型、`llm://` scheme、System 1 形狀
- [n8n 遷移](n8n-migration.md) — n8n workflow 概念對照與遷移步驟
- [限制](limitations.md) — 平台限制、功能邊界與未驗證事項

## 相關文件

| 文件 | 定位 | Wiki 對應 |
| --- | --- | --- |
| `README.md` / `README.zh-TW.md` | 入門：是什麼、能做什麼、怎麼開始、資產選哪個 | 本頁 |
| `docs/SPEC.md` | 系統規格（架構、模型／工具、ACP、網頁控制、資料保護） | [架構](architecture.md) |
| `docs/wasm-agent-plugin-host.md` | Plugin host 深規格（ABI、manifest、安全、guest 網路） | [Plugin 標準](plugins.md) |
| `docs/background-tickets.md` | 背景 ticket／custodian 深規格（英文） | [背景執行](background.md) |
| `docs/deploy/README.md` | 部署深規格（標頭、CSP、ACP、背景設定、release 流程） | [部署與資產](deployment.md) |
| `extension/README.md` | Extension 安裝與權限說明 | [Companion 對照](companions.md) |
| `userscript/README.md` | Userscript 安裝與平台落差 | [Companion 對照](companions.md) |
| `examples/*/README.md` | 各範例插件的來源、變更、安裝、限制 | [Plugin 標準](plugins.md) |
| `tools/mcp-adapter/README.md` | 通用 MCP adapter（開發工具，非插件） | [Plugin 標準](plugins.md) |
| `skills/*/SKILL.md` | 內建 skill（agent 指令，隨 app 出貨） | — |
| `gpui/README.md` | GPUI 獨立編輯器建置（選用，非主介面） | [架構](architecture.md) |
| `AGENTS.md` | 工作區 agent 指令（給 agent 看，非使用者文件） | — |
| `vendor/` 內文件 | 第三方原始碼文件，不在本 wiki 範圍 | — |

- [Voice provider settings: browser, endpoint, or installed plugin](../voice-providers.md)
