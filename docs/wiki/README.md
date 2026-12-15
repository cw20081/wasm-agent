# wasm-agent Wiki

wasm-agent 是跑在瀏覽器裡的 AI 工作區：網站是純靜態檔案，沒有自家後端；
agent（[Goose](https://github.com/aaif-goose/goose) 的 SDK 迴圈）編譯成
WASM 在瀏覽器內執行，資料加密存在本機，瀏覽器直接連模型供應商與選用的
遠端服務。需要跨來源代理、網頁控制或關閉分頁後繼續工作時，再加裝
companion（extension 或 userscript）。

試用部署：<https://cw20081.github.io/wasm-agent/>（GitHub Pages，
共享 origin 試用，正式使用請自架專屬 origin，見
[安全模型](security.md)）。

本 wiki 是文件總覽與入口。深規格仍保留在原文件（見下方對照），wiki 負責
把散落的主張整併成一致的說法；兩邊衝突時以 code 與深規格為準，並請回報。

## 版本快照（本文件撰寫時）

| 元件 | 版本 | 來源 |
| --- | --- | --- |
| App（workspace） | 0.1.0 | `Cargo.toml` `[workspace.package]` |
| Goose GDK | 0.1.0-alpha.13（crates.io 釘選，`goose-context-management` 本機 WASM patch） | `Cargo.toml` |
| Extension companion | 0.7.7 | `extension/manifest.json` |
| Userscript companion | 1.5.1 | `userscript/wasm-agent.user.js` `@version` |
| PhotoCraft 範例插件 | 0.24.6 | `examples/photocraft/manifest.json` |
| DeckCraft 範例插件 | 0.20.0 | `examples/deckcraft/manifest.json` |
| unkernel 範例插件 | 0.3.5 / 0.3.7 / 0.3.8-derp（依 manifest） | `examples/unkernel-workspace/manifest*.json` |
| Tailscale Bridge 範例插件 | 0.1.0-bridge | `examples/tailscale/manifest.json` |

Release 版號形如 `v0.1.0-build.<workflow 編號>`，每次 push `main` 產生一個
預發行版本，附件共四個，見[部署與資產](deployment.md)。

相容組合：**同一個 release 的 app + companion**（app 內建釘選
companion 的 buildHash 與逐檔清單）。新 app + 舊 companion =
`outdated`（敏感能力降級）；舊 app + 新 companion = `unknown`。
三套版號（app 0.1.0／extension 0.7.x／userscript 1.5.x）各自獨立
演進，不需對齊數字，以同 release 為準。目前只有 prerelease、沒有
穩定版 pin；要 pin 請釘特定 `v0.1.0-build.<編號>` 的四個資產整組。

## 目錄

- [架構](architecture.md) — 元件、資料流、執行環境（前景／背景／插件）
- [安全模型](security.md) — 信任邊界、Vault 加密、核准卡、companion 驗證、網路授權、MITM
- [背景執行](background.md) — ticket、custodian、tier A/B/C、背景插件支援與拒絕清單
- [Plugin 標準](plugins.md) — 格式、manifest、安裝形狀、範例、craft adapter
- [Companion 對照](companions.md) — extension vs userscript（1.5.x 的前景對齊與平台天花板）
- [部署與資產](deployment.md) — 四個 release 資產選哪個、靜態部署標頭、Pages、release 流程
- [限制誠實清單](limitations.md) — 做不到／未驗證／刻意不做的事，集中一處

## 文件地圖（舊文件去向）

整併原則：wiki 做總覽與一致性，深規格不搬家、不無聲刪除；每份舊文件保留
原位並在開頭指向 wiki 對應頁。

| 文件 | 定位 | Wiki 對應 |
| --- | --- | --- |
| `README.md` / `README.zh-TW.md` | 入門：是什麼、能做什麼、怎麼開始、資產選哪個 | 本頁 |
| `docs/SPEC.md` | 系統規格（架構、模型／工具、ACP、網頁控制、資料保護） | [架構](architecture.md) |
| `docs/wasm-agent-plugin-host.md` | Plugin host 深規格（ABI、manifest、安全、guest 網路） | [Plugin 標準](plugins.md) |
| `docs/background-tickets.md` | 背景 ticket／custodian 深規格（英文） | [背景執行](background.md) |
| `docs/deploy/README.md` | 部署深規格（標頭、CSP、ACP、背景驗收、release 流程） | [部署與資產](deployment.md) |
| `docs/TODO.md` | 待辦／未開發清單 | [限制誠實清單](limitations.md) |
| `extension/README.md` | Extension 安裝與權限說明 | [Companion 對照](companions.md) |
| `userscript/README.md` | Userscript 安裝與平台落差 | [Companion 對照](companions.md) |
| `examples/*/README.md` | 各範例插件的來源、變更、安裝、限制 | [Plugin 標準](plugins.md) |
| `tools/mcp-adapter/README.md` | 通用 MCP adapter（開發工具，非插件） | [Plugin 標準](plugins.md) |
| `skills/*/SKILL.md` | 內建 skill（agent 指令，隨 app 出貨） | — |
| `gpui/README.md` | GPUI 獨立編輯器建置（選用，非主介面） | [架構](architecture.md) |
| `AGENTS.md` | 工作區 agent 指令（給 agent 看，非使用者文件） | — |
| `vendor/` 內文件 | 第三方原始碼文件，不在本 wiki 範圍 | — |

為什麼是 `docs/wiki/` 多頁而不是單一 `WIKI.md`：安全、背景、插件三塊各有
深規格文件對應，多頁讓每頁能獨立連結與維護，也避免單檔長到沒人讀完；
入口就是本頁。
