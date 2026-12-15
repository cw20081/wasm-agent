# Plugin 標準

「插件」在 wasm-agent 指 **WASM 插件**（含 Web UI workspace package），不是
JS-bridge 假插件。能用 skill／recipe 達成的事不寫插件；需要新能力時才用
插件擴充，且 host 不依插件名稱寫專屬程式碼——通用固定橋接、manifest 與
能力機制只依宣告和介面運作。

## 支援格式

| 格式 | Manifest | 說明 |
| --- | --- | --- |
| Core WASM | v1 `core` | 宣告式 `wasm-core` 純量或 `pointer-length` UTF-8 profile；固定 Worker adapter 驗 SHA-256、imports 與實際 export 簽名 |
| WASM Component | v1 `component` | WIT 型別（整數、bool、char、浮點、string、巢狀 list／record／tuple／option／result／variant、enum、flags）；64 位整數以十進位 JSON 字串跨界 |
| WASI Preview 1 | v1 `wasi` | `wasi-command` profile；argv／stdin／隔離唯讀 `/input`、可寫 `/output`；不掛載 agent 工作區、無網路、無環境變數授權 |
| Extism | v1 `extism` | 內建 host ABI 受限子集（記憶體與文字 I/O）；超出 allowlist 的 imports 安裝時拒絕，不代表所有 Extism 套件相容 |
| Web UI | v2 workspace package | 原始 HTML／JS／WASM 在 opaque sandbox iframe 執行，宣告的 JS 方法成為 agent 工具；可宣告 canvas 操作、file exchange、guest network、native network 等能力 |

未完成：Component async／resource、WASI Preview 2、WASIX（一律拒絕安裝，
不把 Preview 1 冒充 WASIX）、通用串流／事件／backpressure。任意 WASM／HTML
套件不保證有可識別 ABI——不承諾全部自動相容。細節與 manifest 範例見
[plugin host 深規格](../wasm-agent-plugin-host.md)。

## 標準安裝形狀

`examples/` 只放可直接安裝的標準形狀：

```text
examples/<app>/
  manifest.json                  # 工具宣告 + 資產清單（SHA-256 釘選）
  <app>-plugin-<version>.tar.gz  # archive 放在 manifest 旁，URL 相對 manifest 目錄
  README.md                      # 來源、授權、每一處本機變更、限制
```

安裝：設定 → 擴充功能 → WASM Plugin，貼 manifest URL（repo 固定路徑，
如 `https://raw.githubusercontent.com/cw20081/wasm-agent/main/examples/photocraft/manifest.json`）。
Host 下載 manifest、相對解析 archive、驗 SHA-256 後安裝。不需要
GitHub release 上傳步驟。開發工具（adapter 原始碼、build script、測試）
放 `tools/`，不冒充範例。

例外形狀（歷史）：unkernel 與 tailscale 範例的 manifest 另引用釘選 commit
的絕對 URL 資產與上游 release 資產（同樣 SHA-256 釘選）；unkernel 目錄還
含 `terminal.html` 與 `guest-tls/` 原始碼，tailscale 目錄含 `bridge/`
建置原始碼與面板檔案。這些是可安裝的，但不是新範例應複製的形狀。

## 安全與生命週期

- 每個插件獨立 Instance／Memory／Worker 或 opaque iframe；imports
  allowlist；不暴露任意 JS、DOM、agent storage 或 secret。
- HTML／JS 預設 `sandbox="allow-scripts"`（opaque origin），不同時授予
  `allow-same-origin`；使用者可逐插件停用沙箱換取同源 IndexedDB，但那是
  受信任模式（見[安全模型](security.md)）。
- 網路、剪貼簿、密碼（`!secret.name`）、guest network、native network
  都逐插件授權、可撤銷；安裝／更新時列出高權限宣告要求確認。
- 更新重驗新內容、介面與權限後才切換；卸載撤銷呼叫與 UI、清除下載副本、
  網路／剪貼簿授權、密碼庫中的插件狀態與密碼授權，同 id 後續插件不繼承。
- 資源上限依 runtime 而異（逾時終止 Worker 等）；瀏覽器無通用硬性
  CPU／RAM quota。工作區套件上限 512 MiB／4096 檔；跨來源 artifact 下載
  host 上限 512 MiB，companion artifact 路由上限 128 MiB（userscript 整包
  進記憶體，大套件請同源提供或用 extension）。
- 背景執行支援與拒絕清單見[背景執行](background.md)。

## 範例

| 範例 | 是什麼 | 備註 |
| --- | --- | --- |
| [PhotoCraft](../../examples/photocraft/README.md) 0.24.6 | Photoshop 風格編輯器原介面 + agent 工具，同一文件 | 16 工具上限；file exchange 插件，背景排程拒絕 |
| [DeckCraft](../../examples/deckcraft/README.md) 0.20.0 | 簡報編輯器原介面 + agent 工具，同一文件 | 同上 |
| [unkernel terminal](../../examples/unkernel-workspace/README.md) | 瀏覽器內 Linux VM（Alpine／Debian／base shell） | 五份 manifest 對應 MITM／guest-http／Tailscale 網路模式，見[安全模型](security.md#guest-httpsmitm) |
| [Tailscale Bridge](../../examples/tailscale/README.md) | 瀏覽器內 Tailscale 節點（DERP 中繼） | HTTP／TCP／WebSocket 工具 + 內網網頁面板；插件 ID 保留 `tailscale_webrtc` 是相容性考量，不代表用 WebRTC |
| [Canvas Math](../../examples/wasm-canvas-tool/README.md) | 最小 canvas 工具範例 | manifest + view 形狀參考（非標準可安裝形狀，見其 README） |

PhotoCraft／DeckCraft 的共同模式是 **craft adapter**：上游 app 在 wasm 內
暴露 MCP 工具面，通用 adapter（`tools/mcp-adapter/`）從模組自己的
`tools/list` 生成具名 `js_*` 工具、manifest 與 dispatch——不手寫鏡像
schema，漂移即建置失敗。新 app 通常只需一份小 config（`autoSpec`）；
PhotoCraft 釘選 explicit spec 凍結 16 工具面。面板是原編輯器介面，agent
工具操作同一 session：agent 改動即時出現在編輯器，手動改動下一回 inspect
看得到。限制：關閉面板結束 session（匯出檔案是持久化路徑）、偏好不持久化、
指令跑完才回（無進度／取消）。

## 15 分鐘寫第一個插件（最小路徑）

先看懂形狀，再寫自己的：

1. 讀 [Canvas Math README](../../examples/wasm-canvas-tool/README.md)
   與其 `manifest.json`：一個工具（`sum`）、一個 view、canvas 宣告。
   這是形狀參考，不是可直接安裝的標準封包。
2. 複製標準形狀：`examples/<你的插件>/manifest.json` + README +
   SHA-256 釘選的 archive 放在 manifest 旁（資產 URL 相對 manifest
   目錄）。新範例不要抄 unkernel／tailscale 的例外形狀。
3. 本機先試：把 manifest + 檔案放工作區專用目錄，在
   設定 → 擴充功能 → WASM Plugin 貼 `/workspace/<目錄>/manifest.json`
   安裝；或部署到靜態來源後貼 HTTPS manifest URL。
4. 驗證：`wasm_ui_plugin__inspect`／`catalog`／`describe` 查介面，
   再實際呼叫一次文件記載的操作；靜態檢查不證明執行期可用。
5. 宣告最小能力：default-deny，網路／剪貼簿／secret 都要逐項授權；
   需要 guest network／file exchange／sandbox-off 的插件不能背景
   排程（排程時明確拒絕）。

## 自己做插件（深規格入口）

1. 二進位插件：依[深規格](../wasm-agent-plugin-host.md)的 v1 manifest 宣告
   profile 與介面，附 SHA-256，設定頁同時選 JSON 與 `.wasm`，或用 HTTPS
   manifest URL（同源、CORS）。
2. Web UI 插件：檔案 + v2 manifest 放工作區專用目錄，匯入
   `/workspace/<目錄>/manifest.json`；或部署到靜態來源後以 URL 匯入。
   既有網頁的 JS API 可用 `tools/prepare-javascript-plugin.mjs` 準備。
3. MCP wasm app：用 `tools/mcp-adapter/` 生成標準形狀，見其
   [README](../../tools/mcp-adapter/README.md)。
4. 驗證：`wasm_ui_plugin__inspect`／`catalog`／`describe` 查介面，實際呼叫
   一次文件記載的操作；靜態檢查不能證明執行期動態依賴可用。
