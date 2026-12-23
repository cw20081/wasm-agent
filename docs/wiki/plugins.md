# Plugin 標準

「插件」在 wasm-agent 指 **WASM 插件**（含 Web UI workspace package）。
能用 skill／recipe 達成的事不寫插件；需要新能力時才用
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

例外形狀：unkernel 與 tailscale 範例的 manifest 另引用釘選 commit
的絕對 URL 資產與上游 release 資產（同樣 SHA-256 釘選）；unkernel 目錄還
含 `terminal.html` 與 `guest-tls/` 原始碼，tailscale 目錄含 `bridge/`
建置原始碼與面板檔案。這些範例可安裝，但新範例應採用上述標準形狀。

## 連線代理 scheme（proxySchemes）

Plugin 可以宣告自己承載一個自訂 URL scheme，讓所有 HTTP 消費者——agent、
provider／MCP endpoint、其他 plugin 的 `fetch`、guest network——都能用
這個 scheme 連線，連線方式（登入、隧道、名稱解析）全由 plugin 自己處理，
host 不需要知道。Manifest（workspace + javascript bridge + `headless:true`）：

```json
"proxySchemes": [{"scheme": "tail", "targetScheme": "https"}]
```

Plugin 在 frame 內註冊一個 handler，收到改寫後的一般 HTTP 請求、回傳
`Response`（可串流，host 以 pull 背壓逐塊讀取，取消會傳到 handler 的
`signal`）：

```js
wasmAgentProxy.onFetch(async ({method, url, headers, body, signal}) => {
  // url 已是 https://nas.internal/api；怎麼連過去是 plugin 的事
  return myTunnelFetch(url, {method, headers, body, signal});
});
```

之後 `tail://nas.internal/api` 就能用在 provider Base URL、MCP endpoint、
plugin 的 `fetch('tail://...')` 與 guest 的 HTTP 請求。規則：

- `http/https/ws/wss/file/data/blob/javascript` 等保留 scheme 不能宣告，
  正常流量不會被劫持；`targetScheme` 只能是 `http` 或 `https`。
- 安裝／更新新增 scheme 時跳確認卡列出宣告；同 scheme 被兩個 plugin
  宣告時由使用者選承載者（設定 → 網路權限可切換），不默默搶。
- 目的地授權以 scheme+host+承載 plugin+method 為單位：陌生目的地跳卡、
  記住、可撤銷；換承載 plugin 要重問。帶憑證（API key／授權標頭）的
  請求另有 scope，卡上明講憑證會經過 plugin。
- 未註冊的 scheme 明確報錯，**絕不降級成 https 直連**（內部主機名不會
  洩漏到公開 DNS）。Redirect 由 host 跟隨並逐跳重新路由與授權；
  Location 寫成 target scheme 形狀時映射回 proxy scheme，不變成公開直連。
  Provider／MCP 流量不跟隨 redirect，與直連路徑一致。
- 代理 plugin 不能把自己的 scheme 路由給自己（防遞迴）。
- 背景（分頁關閉）不能用：代理需要 plugin frame 掛在 app 分頁，排程時
  明確回 `BG_NEEDS_ATTENTION`／foreground-only，不假裝能跑。

範例：[Proxy Echo](../../examples/proxy-echo/README.md)（最小形狀）、
Tailscale Bridge 宣告 `tail:// -> https://`，節點服務需提供 TLS。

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
  CPU／RAM quota。工作區套件上限 2 GiB／4096 檔（釘選資產串流寫入
  OPFS 並驗證 SHA-256，不整包進記憶體；配額不足白話報錯）；跨來源
  artifact 下載 host 上限 512 MiB，companion artifact 路由上限
  128 MiB（userscript 整包進記憶體，大套件請直連下載或用 extension）。
- 背景執行支援與拒絕清單見[背景執行](background.md)。

## 範例

| 範例 | 是什麼 | 備註 |
| --- | --- | --- |
| [PhotoCraft](../../examples/photocraft/README.md) 0.24.6 | Photoshop 風格編輯器原介面 + agent 工具，同一文件 | 16 工具上限；file exchange 插件，背景排程拒絕 |
| [DeckCraft](../../examples/deckcraft/README.md) 0.20.0 | 簡報編輯器原介面 + agent 工具，同一文件 | 同上 |
| [unkernel terminal](../../examples/unkernel-workspace/README.md) | 瀏覽器內 Linux VM（Alpine／Debian／base shell） | 五份 manifest 對應 MITM／guest-http／Tailscale 網路模式，見[安全模型](security.md#guest-httpsmitm) |
| [Tailscale Bridge](../../examples/tailscale/README.md) | 瀏覽器內 Tailscale 節點（DERP 中繼） | HTTP／TCP／WebSocket 工具 + 內網網頁面板；插件 ID 保留 `tailscale_webrtc` 是相容性考量，不代表用 WebRTC |
| [Proxy Echo](../../examples/proxy-echo/README.md) | 連線代理 scheme 最小範例（`echo://`） | handler 形狀參考，轉送受 plugin network broker 上限約束 |
| [Local LLM](../../examples/local-llm/README.md) | wasm 本機 LLM（wllama）承載 `llm://`，provider/System 1/其他 plugin 全走代理 scheme | 前景限定；模型為釘選資產，安裝時串流下載 + SHA 驗證，OPFS 快取；三份 manifest 變體選模型 |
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
   目錄）。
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
