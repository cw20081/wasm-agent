# WASM Agent — Universal Plugin Host

> 總覽見 [Wiki：Plugin 標準](wiki/plugins.md)；本文件是 plugin host 深規格（ABI、manifest、安全模型、相容性邊界、guest 網路模式）。

## 1. 目標與限制

在瀏覽器內直接安裝、執行、更新及卸載既有 WASM / Web Plugin，最大化套件相容性並維持安全隔離。

- Zero-build：安裝時不需重新編譯 Agent 或 Plugin；允許瀏覽器原生 WASM 編譯與實例化。
- WASM-first：優先使用純 WASM，透過固定 Rust Runtime Adapter 呼叫。
- 禁止 Agent 生成或載入新的 Host JS Adapter、`eval`、`new Function`；僅允許宣告式設定。
- 需要 JS Glue、DOM 或 UI 的套件，一律在隔離 iframe 執行原始程式碼。
- Default-deny：所有系統能力由 Host 明確授權，不信任 Plugin 自行宣告的權限。
- 純瀏覽器執行；不依賴 Server-side Plugin Runtime。

## 2. 架構

```text
Rust WASM Agent
└── Plugin Host
    ├── Package Manager       # 下載、驗證、安裝、更新、卸載
    ├── Registry / Dispatcher # 介面探索、型別驗證、呼叫路由
    ├── Capability Broker     # 權限、資源、事件、取消
    └── Fixed Runtime Adapters
        ├── Component → Canonical ABI → WASM Worker
        ├── Core WASM → ABI Mapping → WASM Worker
        ├── WASI Preview 1 → Command Runtime → Worker
        └── HTML / JS → MessagePort → Isolated iframe
```

## 3. 統一介面

| 層級 | 選型 |
|---|---|
| 型別與介面 | WIT；非 Component 由 Manifest 提供映射 |
| 本地呼叫 | Canonical ABI / Core WASM ABI |
| 跨隔離環境 | 固定 RPC Dispatcher + MessagePort |
| 型別化遠端 RPC | wRPC（雙端相容時採用，不作為必要依賴） |
| Agent Tool Discovery | JSON Schema + 語意描述 |
| 套件管理 | JSON Manifest + OPFS / IndexedDB |

Agent 可用 `wasm_ui_plugin__catalog`、`wasm_ui_plugin__inspect`、`wasm_ui_plugin__install` 及 `wasm_ui_plugin__update` 管理套件，已安裝工具依 manifest 動態列出。IPC 包含請求 ID、型別驗證、錯誤及取消。通用串流、事件訂閱及 backpressure 尚未提供。WIT 描述介面。一般 Core WASM 須由 manifest 宣告 ABI。

## 4. Manifest 與 ABI Mapping

v1 用於二進位套件，允許 `core`、`component`、`wasi` 和 `extism`。v2 用於 Web UI。清單 ID 使用小寫英文字母起頭，可含數字或底線，最長 24 字元，不得含連續兩個底線。映射僅允許預定義操作。完整欄位與範例見下方的各 runtime 說明。

## 5. 安裝與生命週期

1. 下載既有 Binary / Package 與依賴，固定版本並驗證完整性；來源可信度另行檢查。
2. 解析格式、Imports / Exports、WIT 或既有套件文件，選擇固定 Runtime Adapter。
3. 建立並驗證 Manifest、ABI Mapping、Tool Schema；未知介面不得猜測後直接執行。
4. 由 Host Policy 核發最小權限，建立隔離環境並進行相容性測試。
5. 註冊介面，按需啟動；更新須重新驗證內容、介面與權限。
6. 停止／卸載時終止 Worker 或移除 iframe、關閉通道、撤銷 Handles、清理資源。

## 6. 安全模型

- **純 WASM：** 每個 Plugin 使用獨立 Instance、Memory、Worker；Imports 採 allowlist，不暴露任意 JS、DOM、Agent Storage 或 Secrets。
- **WASI Preview 1：** 使用獨立 VFS、限定 preopen directories、環境變數與網路；禁止預設掛載 Agent OPFS。驗證 Runtime 無額外未授權 Host 能力。
- **HTML / JS：** 預設 `sandbox="allow-scripts"`；需要儲存、SAB 或多執行緒的套件使用獨立 Plugin Origin，搭配 COOP / COEP、Permissions Policy 與必要的 CORS / CORP。維持預設隔離時，不同時授予 `allow-scripts` 與 `allow-same-origin`。受信任的工作區插件可由使用者明確停用隔離。
- **IPC：** 以 `postMessage` 初始化並轉移專屬 MessagePort；驗證來源 Window、Origin（opaque origin 例外）、session nonce、訊息 Schema 與 capability token。Opaque iframe 必須以來源 Window、nonce 與專屬 Port 綁定身分。
- **網路：** CSP 限制所有必要的資源與連線來源，敏感操作經 Capability Broker；iframe sandbox / CSP 並非完整網路防火牆，不授予敏感資料給具有任意外連能力的 Plugin。
- **資源：** 限制 WASM Memory、併發、傳輸量與執行時間；逾時終止 Worker。瀏覽器無通用的嚴格 CPU / RAM quota，限制能力依 Runtime 而異。
- **供應鏈：** 固定依賴版本、驗證 Hash／可用的簽章；Hash 僅保證完整性，不等於來源可信或程式安全。

## 7. 相容性邊界

- 任意 WASM / HTML 套件不一定有可識別的 ABI、語意或 RPC Bridge；不承諾所有套件皆可自動操作。
- 任意 HTML 套件可隔離顯示，但程式化呼叫必須已有相容 Bridge 或 Host 預先提供的固定 Adapter；新增未知 Adapter 需正式更新 Host，不得在安裝時生成程式碼。
- unkernel 及多執行緒套件須確認 JSPI、SharedArrayBuffer、Cross-Origin Isolation 與 iframe 部署條件。
- 實際支援範圍以本文件的相容性表及宿主的安裝驗證為準。

## 8. 目前實作與驗收範圍

本節定義目前可安裝的能力範圍。Agent 的 `wasm-plugin` skill 依此檢查任意可讀取的 HTTP／HTTPS 連結或工作區檔案，並以清單及實際呼叫驗證相容性。

| 項目 | 目前支援 |
|---|---|
| Core WASM | v1 宣告式 `wasm-core` 純量及 `pointer-length` UTF-8 profile。瀏覽器直接編譯，固定 Worker Adapter 驗證 SHA-256、匯入與實際匯出簽名。可透過 Goose 呼叫，無須開啟面板。 |
| WASM Component | 固定 Rust Adapter 在 Worker 讀取匯出簽名，透過 Canonical ABI 呼叫。支援整數、`bool`、`char`、`f32`、`f64`、`string`、巢狀 list／record／tuple／option／result／variant、enum、最多 32 個 flags，以及無回傳值函式。64 位整數使用十進位 JSON 字串。 |
| WASI Preview 1 | v1 `wasi-command` profile，固定版本 browser_wasi_shim。接受 argv、stdin 及隔離唯讀輸入檔，回傳 exitCode、stdout、stderr。每次呼叫使用新的 Worker。 |
| Extism | 內建固定 Extism host ABI 子集，支援無外部能力的文字輸入和輸出；匯入超出允許清單或匯出簽名不相容時拒絕安裝。每次呼叫獨立 Worker，記憶體區塊合計上限 1 MiB。 |
| Web UI / WIT | 延用 v2 Web Package 橋接及內建 CodeMirror 編輯器。第三方是 opaque sandbox iframe，專屬 MessagePort 綁定 frame。新橋接版本增加 nonce，老 v2 套件仍使用 frame 和 port 配對。v2 的遠端資源由發布者託管，尚未鎖定整組資源的內容。 |
| 套件生命週期 | Core 二進位存入 App 的 OPFS，登錄在原有 Registry。更新重驗新內容後切換版本並回收舊檔。停用和卸載會撤銷呼叫及 UI，取消／逾時終止 Core Worker。 |
| 尚未完成 | 跨呼叫的 Component resource、async、WASI Preview 2、WASIX、遠端直接掛載的 Web Package 依賴完整性、通用事件與串流／backpressure。wRPC 僅在雙端相容時採用。 |

WASIX 目前一律拒絕安裝，不會把 Preview 1 冒充 WASIX。經檢查官方 `@wasmer/sdk` 0.19.1，其瀏覽器 wasm-bindgen glue 包含 `new Function` 與以 Blob 產生的執行碼；即使 SDK 可以從本機 bytes 載入，仍需先提供固定且不啟用這些動態程式碼入口的 adapter，並驗證隔離與生命週期，才能符合本專案規範。

`wasm-core` 僅開放純量 `s32`、`f32`、`f64`，不開放線性記憶體。`pointer-length` 允許一個帶最大頁數的 wasm32 記憶體。兩種 Core profile 均不開放 imports、table 或 start。Component 拒絕外部 Component imports 和 start 函式，並檢查內含模組的記憶體宣告。兩者每次呼叫使用新的 Worker 和 Instance。Worker 有時限，沒有瀏覽器級的硬性 RAM quota。

`pointer-length` 需要 manifest 的 `interface` 指定 `profile`、`export`、`alloc`、`free` 與 `description`，可選 `memory`（預設 `memory`）。固定簽名為 `alloc(i32)->i32`、`free(i32,i32)` 與工具函式 `(i32,i32)->i64`；輸入是 UTF-8 bytes，回傳 i64 低 32 位為輸出位址、高 32 位為長度。輸出須是獨立且不與輸入重疊的配置，由 host 呼叫 free 釋放兩者。單次輸入和輸出各限 1 MiB，輸出必須是有效 UTF-8；這不是任意 pointer ABI 或二進位檔案交換的通用支援。

Component 使用 `wasm_component_layer 0.1.18`、`js_wasm_runtime_layer 0.4.0`、`wasm_runtime_layer 0.4.2`。將瀏覽器後端升為 0.7.0 會因 Runtime API 變動而無法編譯，建置以獨立 lockfile 固定相容組合。現有 v2 WIT Web Package 保留發布時產生的 JS glue。

### HTML／JS／WASM Glue

現有 Web 套件可將頁面中的 JavaScript API 宣告為 Agent 工具。以 `node tools/prepare-javascript-plugin.mjs WEB_DIRECTORY CONFIG.json` 準備一份 Web 發行檔副本，將整份輸出部署至與 Agent 不同的靜態來源，再使用 WASM Plugin 設定匯入輸出的 `wasm-agent-plugin.json`。靜態主機須允許跨來源載入 bridge 的 ES modules、JSON 和 WASM，並以 `application/wasm` 回傳 WASM。準備工具會複製固定 bridge、加入載入標籤並從設定輸出 JSON。

固定 JavaScript bridge 也支援以 `{ "kind": "text", "selector": "#term", "arguments": [] }` 宣告讀取該頁面元素的文字；同名工具必須在 manifest 提供字串輸出 schema。這適合讀取 terminal 顯示內容，實際可讀內容取決於上游頁面是否將輸出呈現在 DOM。這項能力不會自動安裝工作區的 Web 套件。

`CONFIG.json` 提供 `id`、`name`、`version`、`methods` 和 `tools`。每個 `tools` 項目有 `name`、`description`、`inputSchema`、`outputSchema`。名稱以 `js_` 開頭，並對應一筆 `methods`。例如 `"js_query": {"path":["queryPanel","execute"],"arguments":["sql"]}` 會把工具的 `sql` 屬性傳給隔離頁的 `queryPanel.execute(sql)`。方法可回傳 JSON 或 Promise，host 會依 schema 檢查輸入和輸出。

安裝時 host 會先用隔離 iframe 完成握手，並檢查宣告的工具名稱與 bridge 已解析的方法完全一致。呼叫經專屬 MessagePort 與 WIT Component 轉送，JavaScript 執行限於套件 iframe，存取範圍受現有 sandbox 限制。只存在於 ES module 私有作用域的方法需要上游主動公開。要求以自身網頁來源直接啟動 Web Worker 的原版 SQL.js GUI 仍受不透明 iframe 來源限制。

WASI Preview 1 僅載入使用允許清單的命令。二進位必須匯出 `_start: func()` 和一個 wasm32 memory。若模組沒有宣告最大頁數，host 會在每次執行時複製二進位並為該執行副本加入設定的記憶體上限；儲存的原檔及 SHA-256 不變。`files` 參數可提供最多 16 個文字檔，每個最多 64 KiB、合計最多 256 KiB，僅透過每次呼叫獨立的唯讀 `/input` preopen 存取；可寫入的 `/output` 同樣限定 16 個檔案、單檔 64 KiB、總計 256 KiB，結果以 Base64 傳回。這些目錄都不掛載 Agent 工作區。環境變數及網路均未授權。stdout／stderr 各最多 8 KiB，超過則終止呼叫。WASIX SDK 的 VFS、執行緒與網路配置仍須另行驗證。Web Package 的 iframe URL 初始內容雜湊無法綁定後續載入的依賴，需要鎖定並驗證整組資源才能保證套件完整性。

### Core WASM 清單範例

```json
{
  "manifestVersion": 1,
  "id": "example_math",
  "name": "Example Math",
  "version": "1.0.0",
  "runtime": {"type": "core", "entry": "math.wasm"},
  "interface": {
    "profile": "wasm-core",
    "export": "add",
    "description": "Add two signed 32-bit integers.",
    "params": [{"name": "a", "type": "s32"}, {"name": "b", "type": "s32"}],
    "result": "s32"
  },
  "integrity": {"sha256": "<替換為 64 字元小寫十六進位 SHA-256>"},
  "permissions": {"filesystem": [], "network": [], "gpu": false},
  "limits": {"timeoutMs": 10000, "concurrency": 1}
}
```

在設定的 WASM Plugin 區塊同時選取 JSON 和 `math.wasm`。若由 Agent 安裝工作區裡的清單，兩個檔案放在同一資料夾。也可以用部署好的 HTTPS 清單網址，清單與相對路徑的二進位需在同一個來源並允許 CORS。工具名是 `wasm_ui_example_math__add`。用 `wasm_ui_plugin__describe` 查已安裝介面，用 `wasm_ui_plugin__stop` 停用或 `wasm_ui_plugin__uninstall` 移除。

WASI 命令沿用相同安裝流程。清單的 `runtime.type` 改用 `wasi`，`interface` 改用 `{"profile":"wasi-command","description":"Describe the command."}`。預設工具名後綴為 `__run`，參數為選填的 `argv`（字串陣列）及 `stdin`（字串）。記憶體預設上限 64 MiB，可在 `limits.memoryMiB` 宣告 1 至 256 MiB。

Extism 清單使用 `runtime.type: "extism"` 及 `interface: {"profile":"extism","export":"echo","description":"Echo text."}`。匯出須為 `() -> i32`，工具輸入為 `{ "input": "..." }`、輸出為 UTF-8 字串。只支援 `extism:host/env` 中的記憶體與輸入輸出基本函式；WASI、網路、設定及其他 host imports 不在此 profile 中，安裝時會被拒絕。這是 Extism ABI 的受限子集，不代表所有 Extism 套件都相容。

Component 清單的 `runtime.type` 改用 `component`，把 `interface.profile` 換成 `"type":"wit","discovery":"binary"`，保留 `export`、`description`、`params`、`result`。匯出在介面之下時加上 `interfaceId`，其值可從 `wasm_ui_plugin__inspect` 的 `witFunctions` 取得。參數名稱由清單定義，順序及型別必須對應二進位簽名。預設宣告的記憶體上限為 64 MiB。

複合型別沿用探索結果作為清單描述。例如 `{"list":"u32"}` 對應 JSON 陣列，`{"record":{"x":"u32","y":"s32"}}` 對應有兩個必要欄位的物件，`{"tuple":["u32","s32"]}` 對應有兩個固定位置的陣列。位元組陣列保留 `"list<u8>"`。無回傳值以 `"result":"void"` 宣告，工具回傳 JSON `null`。安裝時用實際 WIT 簽名比對這些描述。

`{"option":"u32"}` 接受 `{"some":42}` 或 `{"none":null}`。`{"result":{"ok":"u32","err":"string"}}` 接受單一 `ok` 或 `err` 屬性。`{"variant":[["empty",null],["number","s32"]]}` 接受單一 case 名稱及其值，無 payload 的 case 用 `null`。Enum 使用 case 名稱字串，flags 使用不重複的啟用名稱陣列。Descriptor 的 enum、flags 及 variant 名稱順序須與實際 WIT 簽名一致。

### 工作區 Web 套件

將既有檔案與 manifest 放入專用工作區目錄，再輸入 `/workspace/套件目錄/manifest.json`。單獨匯入 JSON 時，下載資源須使用絕對網址。可用 `workspaceAssets` 宣告路徑、URL 或小型 Base64 資源（每一筆都必須附 SHA-256，字串簡寫形式不再接受），並用 `workspaceResources` 將上游絕對網址映射至套件內檔案。宿主驗證安裝內容，重新掛載時比對完整性。解除安裝會清除程式下載的副本，並撤銷該插件的網路/剪貼簿授權、刪除密碼庫中的插件狀態、啟動設定與密碼授權，同 id 的後續插件不會繼承。工作區套件最多 512 MiB、4096 個檔案。較大的套件仍受瀏覽器記憶體、儲存空間和下載代理的個別限制。

Agent 可用 `wasm_ui_plugin__inspect` 掃描工作區套件的靜態相依，用 `wasm_ui_plugin__catalog` 查詢已安裝插件。靜態檢查無法證明執行期動態依賴可用。跨來源下載優先經可用的 extension／userscript broker。部署的 CSP 及 iframe 標頭見 [部署指南](deploy/README.md#csp-與外部連線)。

### Workspace Web 插件啟動錯誤

JavaScript bridge 的 workspace manifest 可選擇宣告 `workspaceStartupError` CSS selector。當宣告的元素出現時，host 將其文字作為啟動錯誤回傳，不再只等待操作逾時。獨立示例清單可宣告上游的 `#boot-error:not([hidden])`；只有上游應用實際呈現錯誤時才能取得原因，沒有呈現錯誤時仍會回報逾時。安裝驗證失敗不會將插件註冊為可用。

JavaScript 方法可宣告 `append`，在單一字串參數後加上固定字串。unkernel 五份 manifest 的 `js_execute` 用此功能在指令後送出換行（Enter），Agent 在互動終端機執行指令應使用 `js_execute`（不需自帶換行），或用 `js_exec` 在獨立 shell 取得 stdout/stderr/exit status；`js_write` 維持原始輸入、不會按 Enter，沒有結尾換行的指令只會停在提示行不執行，僅供 Ctrl+C、回答提示等原始輸入。`js_read` 是畫面文字，不是完整終端輸出或退出狀態；輸入成功也不代表命令完成。更新已安裝的工作區插件時可呼叫 `wasm_ui_plugin__update`，提供插件 id 與新 manifest 來源；宿主重新核驗現有檔案和宣告的 SHA-256，驗證成功後更新 manifest 和註冊資訊，不需重新下載資源。重新掛載會使運行中的記憶體狀態重置。設定中的已下載套件也能透過更新按鈕選取新 manifest。



### 套件邊界

宿主不得依插件名稱或來源匯入、打包或調用插件專屬程式碼，也不得提供專用安裝捷徑。上游 Web 套件及設定可作為獨立範例或驗收資料；通用固定橋接、Manifest 與能力機制只能依宣告和介面運作。Manifest、Web Bridge 與 localStorage 匯入包裝是本專案自訂協定，不是 WIT、WASI、Extism 或 Component Model 標準；不宣稱任意二進位或網頁皆可相容。


終端機範例匯入 [manifest.json](../examples/unkernel-workspace/manifest.json)。它下載固定 release 的官方 SDK、SMP 核心、Alpine／Debian 映像，以及固定版的 xterm.js 與 FitAddon。所有下載均驗證 SHA-256。套件入口可在 `examples/unkernel-workspace/terminal.html` 檢閱。工作區 JavaScript 套件可宣告 `headless: true`。Agent 呼叫時不會展開側欄。手動從右側面板選擇插件時，顯示的是同一個 iframe 及執行個體。

`workspaceLaunchDefaults` 可宣告 JSON 預設值。使用者能在「設定 → WASM Plugin」逐一編輯啟動參數。密碼庫保存原始設定，插件啟動時只解析使用者已明確授權給該插件的 `!secret.name`（manifest 或匯入檔案中的引用本身不構成授權；安裝/更新/匯入/儲存啟動設定時會列出引用並要求確認，取消則不授權且引用在掛載時 fail-closed），並在隔離框內透過 `globalThis.wasmAgentLaunchConfig` 提供合併後的設定。儲存會重新掛載該插件並重置執行期狀態。終端機範例使用上游 SDK 的參數名稱，例如 `cpus`、`memoryMiB`、`disks`、`distro`、`jit`、`worker` 和 `cmdline`。多核心需要跨來源隔離與瀏覽器支援。磁碟可使用 `{"kind":"data","template":"bundled","mode":"snapshot","size":33554432}` 加入暫存資料碟。隔離執行環境目前供離線套件資源使用，瀏覽器持久磁碟、遠端磁碟及網路功能須有對應能力才可使用。

Opaque sandbox 沒有原生 IndexedDB 權限，因此沙箱內使用 IndexedDB 的持久資料磁碟或快照仍會失敗；現有的加密 localStorage 橋接不包含 IndexedDB。使用者可依插件停用沙箱以直接存取同源 IndexedDB，但這會失去同源隔離；若需要同時隔離及持久儲存，仍需有權限控管的通用儲存橋接並驗證完整磁碟生命週期。CSP 封鎖第三方注入程式或外部連線的訊息，應分別判斷來源與實際功能影響；現有 HTTP broker 不代表沙箱插件可使用任意網路。

套件內資源支援 `HEAD` 與單一位元組範圍的 `GET`，可以供唯讀映像依範圍讀取。範例 manifest 已列出固定版本的 Alpine 和 Debian 映像下載與 SHA-256；兩個映像會在安裝時完整下載，不是按需下載。Chromium 測試已在插件內實際啟動兩個映像並執行 shell 命令。這不表示任意未列入套件的遠端 URL 已支援，也不代表 IndexedDB 資料磁碟已可用。待完成：通用受權遠端 Range 代理、插件隔離的持久儲存橋接，以及重開後資料保留測試。

### 插件網域授權與網路防火牆

所有受宿主管理的網路請求，不論最終由瀏覽器直連、extension 或 userscript 發送，均須先經過同一套 broker 授權。授權應綁定發起者、用途、協定、主機與連接埠，支援單次及可撤銷的持續授權；未授權時先暫停並詢問，背景執行無法詢問時應等待授權而非放行。重新導向的每一個目標均需重新檢查，避免以受信任網址跳轉到未授權主機。記錄目的地與結果，但不得記錄金鑰、URL 查詢中的憑證或請求內容。

插件與 worker 的 `fetch`、XHR、WebSocket、EventSource，以及圖片、媒體、表單、導航等旁路必須有瀏覽器可強制執行的限制；單純覆寫 JavaScript API 不是防火牆。同源且可執行腳本的插件可以存取父頁，不能保證它的所有網路均經過 broker。若允許這類插件直接用同源 IndexedDB，應明確顯示它屬於受信任模式，不能聲稱網域防火牆具有強制性。要同時提供持久儲存與隔離，需使用受限儲存橋接或具獨立 origin 的插件執行環境。目前工作區 Web 插件的主執行緒及使用固定 bootstrap 的 module worker，其跨網域 GET／POST／HEAD 會經主程式 broker：GET／POST 首次依插件、origin 與 method 詢問並保存授權（GET 與 POST 分開授權），可在插件設定撤銷；不記錄 URL 路徑、查詢或內容。POST 僅支援文字 body（上限 1 MiB），GET／POST 只轉發 allowlist 內的標頭（`authorization`、`content-type`、`accept`、`x-api-key`、`x-goog-api-key`、`anthropic-version`、`anthropic-dangerous-direct-browser-access`）；HEAD 不帶自訂標頭，可使用已授權的 HTTP origin，或本次掛載已授權的對應 WebSocket origin，未授權的 HEAD 直接拒絕，避免並行探測彈出多個視窗；其餘方法仍拒絕。支援 guest HTTP 的 native companion（extension 或 userscript 1.5.0+）會保留 HEAD 的真實狀態和允許的回應標頭，未連上相容 companion 時由頁面依 CORS 規則直連。GET／POST 的直連和 extension provider route 均禁止重新導向，extension provider 路徑目前只回傳成功狀態與內容，沒有原始 HTTP 標頭。Agent 模型直連及 extension／userscript provider 橋接、MCP、ACP 和 browser controller 的明確 open／navigate 目的地，會使用另一份 agent 白名單；plugin 下載的初始網域也受控。設定 → 應用程式 → 網路權限可新增、撤銷 agent 網域並查看、撤銷各插件授權。直接背景工作從同源 IndexedDB 讀取 agent 白名單；extension 背景工作以 app scope 存放同步後的白名單，無法取得授權時拒絕請求。仍有未涵蓋／事後授權處：下載跟隨的重新導向（artifact 路由——轉址請求已送出，final origin 在 bytes 使用前才授權，拒絕丟棄下載並立即中止、不換 transport 重下載再問）、受控頁面的連結／重新導向及子資源、XHR、WebSocket、經典 worker；不能聲稱已有全域防火牆。授權模式補充：自動允許不跳授權卡（含插件 secret／clipboard 直接授權並記錄、sandbox-off 於碼變更更新時恢復），唯一例外是陌生網域（瀏覽與 agent 連線分開清單、可選僅本次或記住）；本節的逐 origin 詢問在自動允許下只剩陌生 origin 這一問。（userscript 1.5.0 起插件網路與 guest HTTP 走同一 broker 授權，不再是未涵蓋處；但 Safari 轉址只能事後偵測。）沙箱內這些未支援的直接外連由 CSP 阻擋，停用沙箱則不能保證。

每個工作區 Web plugin 個別提供沙箱開關，預設啟用並在設定下方解釋兩種狀態。啟用時維持 opaque origin 及 CSP，限制插件直接對外連線，原生 IndexedDB 不可用；停用時允許同源 IndexedDB 並明示插件可存取應用同源資料與繞過宿主網域管制。切換後重新掛載；更新若來源/完整性變更且沙箱為關閉或插件持有密碼授權，會要求重新確認，取消則恢復沙箱/撤銷密碼授權。選項只由使用者控制，不由 manifest 決定。遠端非工作區 iframe 與二進位插件不套用這個同源選項。

Guest-net（`workspaceGuestNetwork`）的每個請求以實際 method 授權（GET/HEAD 共用唯讀 scope，其餘 method 逐一授權），授權對話框顯示 method，loopback/私有位址會額外警告且 guest 寫入 method 一律拒絕。剪貼簿讀取需逐插件同意並記錄授權（可在插件設定撤銷），寫入維持 user activation 與長度限制。插件框 bootstrap 會移除 CSP 管不到的外連 API（`RTCPeerConnection`、`WebTransport`、`EventSource`、`BroadcastChannel`、`SharedWorker`、`navigator.sendBeacon`；宣告原生網路的插件保留 RTC）；CSP `navigate-to` 已廢棄且 Firefox 不支援，宿主改以 load 事件偵測框自我導航並終止該框。安裝/更新時若 manifest 含 `!secret.` 引用，會在執行套件程式碼前列出插件名、密碼名與宣告權限並要求確認才寫入授權；插件設定清單亦常駐顯示權限摘要與已授權密碼。

JavaScript 工作區插件宣告 `workspaceFileExchange: true` 後，可在側欄傳入或下載檔案。Agent 可用 `wasm_ui_plugin__send_file` 和 `wasm_ui_plugin__receive_file`，提供 `id`、工作區路徑 `path` 及插件端檔名 `name`。`/workspace/example.txt` 和 `example.txt` 指向同一檔案，可直接傳入 `file_info` 回傳的相對路徑。舊版以 `/workspace/example.txt` 寫入的檔案可能仍位於子目錄，這類檔案可用 `workspace/example.txt` 傳送。固定 bridge 使用 `js_file_put({name,offset,data,eof})` 傳入分段檔案，使用 `js_file_get({name,offset})` 讀取分段回傳 `{data,eof}`。`offset` 以位元組計，`data` 使用 Base64，每段至多 12 KiB，每檔至多 16 MiB。插件只能讀取使用者或 agent 透過此介面傳入的檔案。終端機範例的交換目錄為 `/mnt/exchange`。

通用下載 manifest 可宣告 `workspaceArchives`，每筆提供 `url`、`format`（`zip`、`tar.gz`、`gzip`）、`sha256`，選填 `stripPrefix` 和 `files` 過濾檔案；單一 gzip 要指定輸出 `path`。宿主經現有 broker 下載，先驗證封存檔雜湊，再限制解壓容量及路徑並寫入隔離工作區。archive 與 `workspaceAssets` 可搭配；gzip 保留壓縮格式的程式可直接以一般資產下載。封存檔本身不保證含有可執行的 UI 或相容介面，仍需完成啟動握手。

### Guest 的兩種網路模式

安裝步驟、啟動 JSON、Headscale 與 Exit Node 的設定見 [unkernel 範例 README](../examples/unkernel-workspace/README.md)。宿主管理的 guest HTTP（含 HTTPS MITM 和套件鏡像）需要 native companion 的 `guest-http` 能力：extension 0.7.6，或 userscript 1.5.0 起（無 extension 時 app 改用 native userscript；轉址在 Safari 只能事後偵測拒絕，extension 則事前拒絕）。companion 無法連線、未允許應用來源或缺少該能力時會回報錯誤。

- **Tailscale DERP** 使用 `examples/unkernel-workspace/manifest.tailscale.json`。unkernel 使用固定 SDK 自帶的 DERP client，控制面與 DERP WebSocket origin 需經授權；exit node 必須在 tailnet 核准。實測結果見下方驗收紀錄，不以先前 WebRTC 測試替代。
- **Guest 套件下載** 使用 `examples/unkernel-workspace/manifest.guest-http.json`。範例預設啟動單核心 Debian，透過上游 SDK 的 `fetchRoutes` 將指定 hostname 的 guest HTTP GET／HEAD 送到 `packageHttpRoutes` 設定的 upstream origin。預設列出 Debian 和 Alpine 官方套件鏡像，使用 HTTPS 上游。guest 的套件來源須設定為 `http://`，並維持 apt 或 apk 的簽章驗證。Extension 0.7.5 起使用獨立 HTTP 路由，保留上游的狀態碼、Range 及快取驗證標頭；userscript 1.5.0 起提供同一 guest-http 合約。需要支援 guest HTTP 的 native companion。安裝時的工具驗證在離線 frame 進行，掛載後首次請求每一個 origin 時才詢問授權。每個回應上限 128 MiB，可同時執行 8 個請求。上游轉址會中止，鏡像應設定為可直接取得內容的 origin。
- **Guest HTTPS** 使用 `examples/unkernel-workspace/manifest.json`，預設啟動 Debian。需可用的 native companion（extension 或 userscript 1.5.0+）和核准 DNS、目標站的 origin。插件內的 Rustls WASM 終止 guest 在 443 的 TLS，再將 HTTP/1.1 請求交給宿主 broker。broker 透過瀏覽器驗證外站 TLS，並對每個 origin 檢查授權。guest CA 每次掛載重新產生，私鑰留在 WASM 記憶體，只有公開憑證安裝到 guest。host 不攜帶瀏覽器憑證，guest 的 Authorization 僅在 HTTPS 轉送，Cookie 不轉送。支援 Fetch 可發出的 method，CONNECT、TRACE、TRACK 受 Fetch 規範禁止。上傳上限 1 MiB，回應上限 128 MiB。跨站重新導向不會自動跟隨，憑證釘選、HTTP/3 與任意 TCP 不在此介面範圍。
- **Base shell 安裝** 使用 `examples/unkernel-workspace/manifest.base.json`。此清單不下載 Alpine 或 Debian 映像，預設單核心及 512 MiB 記憶體，並使用與一般清單相同的插件 ID。Base shell 啟動時將短期 MITM CA 寫入憑證庫，並安裝經 SHA-256 驗證的靜態 aarch64 curl；使用 curl 存取 HTTPS。BusyBox wget 的內建 TLS 不驗證憑證。要使用 Alpine 或 Debian，需安裝一般清單，並在啟動設定選擇對應 distro。iPad 的實際記憶體限制與安裝結果仍需在裝置上驗證。
- **驗收狀態（2026-12-08）：** 真實 Chromium、extension 與 Debian guest 已驗證指定路由的 apt 安裝及 curl GET，也驗證 frame 經 extension 傳送 POST body；上游 `fetchRoutes` 本身只支援 GET／HEAD，guest 送 POST 會回 405，不能把 broker 的 POST 能力當成 guest 的 POST 能力。Node 啟動器因無法連至 nodejs.org 而失敗。Tailscale WASM 以本機測試控制伺服器與支援 WebSocket 的測試 DERP 註冊成功，Debian guest 的 curl 實際連通另一個 userspace Tailscale 節點上的 HTTP 服務。exit node 的預設路由已出現在 guest，但 `getent hosts google.com` 失敗；指定 IP 的 Google HTTPS 也在 10 秒內連線逾時，同 IP 由主機直連成功。這些結果不證明一般 exit node 部署均失敗，但此測試尚未通過，不能宣稱 exit node 外網或 DNS 已可用。測試使用本機自簽 DERP 憑證及僅用於測試的瀏覽器憑證例外，不代表生產環境應停用憑證驗證。
- **DERP 端到端驗證（2026-12-10）：** 本機隔離 Headscale 0.27.1 內建 DERP、官方 Tailscale 1.88.4 userspace 節點和 Chromium extension；官方 tsconnect WASM 插件從 host 安裝後透過 DERP 使用 MagicDNS 完整名稱請求原生對端 HTTP 200，重新掛載後 Tailscale IP 不變。unkernel 原生 SDK 在 Debian guest 完成 WireGuard 握手，經同一個原生 exit node 通過內網 HTTP、Google DNS／HTTPS GET 與 httpbingo HTTPS POST。測試使用本機自簽 TLS 與瀏覽器測試用例外，未涵蓋手機或使用者部署環境；獨立 tsconnect 插件沒有 exit node 設定。
- **待完成：Tailscale 網頁瀏覽。** 參考既有 `line_bot/web/pkg/tunnel-{sw,fetch,websocket}.js` 和 Tailscale fork 的 `cmd/tsconnect/wasm/wasm_js.go`：WASM 提供帶 method、headers、binary body 的 HTTP 及雙向 TCP；Service Worker 經 MessagePort 轉送請求，網頁 WebSocket 使用 TCP bridge。現有官方套件的 GET 文字介面不足以承載此功能。以官方上游為基礎補齊通用介面，保留加密狀態儲存和 MagicDNS，不可依賴 line_bot server 或硬編碼單一服務。
- **Bridge 進度（2026-12-10）：** `examples/tailscale/bridge` 以固定上游版本建構 HTTP 與 TCP WASM。Chromium 經 extension、plugin host、隔離 Headscale DERP 和 MagicDNS，驗證 HTTP／HTTPS 二進位 POST、HTTP 回應分段、TCP、憑證驗證的 TLS TCP 和重新掛載保留節點位址；測試使用本機測試 CA 及自簽控制面憑證例外。agent-wire 訊息上限為 32 MiB，HTTP 上傳仍受單筆 RPC 限制；尚未接入網站瀏覽、WebSocket 與正式發佈網址。
- **瀏覽隔離要求。** 既有參考程式將內部網站置於應用程式同源、移除網站 CSP 並傳送頁面 cookie，不能直接用於 wasm-agent。實作必須隔離受控網站與應用程式的憑證和儲存，明確處理跨來源、redirect、cookie、HTTPS 與 WebSocket；不可宣稱任意網站均可用，直到真實瀏覽器測試通過。驗收至少涵蓋兩個 MagicDNS 服務、靜態資源、登入 cookie、POST、WebSocket、重整與節點身分保存，並測試跨站與應用程式資料隔離。
- **WebSocket** 由 `workspaceNativeNetwork: true` 和啟動設定的 `nativeNetworkOrigins` 共同選擇。僅允許列出的完整 `ws://` 或 `wss://` origin，掛載前逐一詢問，並在 plugin 程式執行前套用 CSP。完成撤銷後需重新掛載才能更新該 frame 的 CSP。這項限制管的是 WebSocket 端點，Tailscale 的 peer 和 exit node 路由仍由 tailnet ACL 與網路設定決定。
- **一般 terminal** 使用 `examples/unkernel-workspace/manifest.json`，從指定的上游 release 安裝，保留 Alpine、Debian 與 base shell 啟動選項。此清單不依賴本機 testcontrol 或密碼庫項目。
