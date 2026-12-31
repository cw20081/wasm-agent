# wasm-agent 規格

> 入門與總覽見 [Wiki](wiki/README.md)；本文件是系統規格（執行架構、模型／工具／工作區、遠端 ACP、網頁控制、背景與資料保護）。

## 執行架構

- 靜態 Web App。React 是登入、對話與設定的主介面。browser-client WASM 負責 Vault、工作區、遠端連線與瀏覽器能力，獨立 agent Worker 執行 Goose 對話迴圈。兩者以 ACP v1／JSON-RPC 及私有 host RPC 通訊。
- Goose GDK 固定使用 crates.io 的 `goose-agent`、`goose-sdk-types`、`goose-provider-types` **0.1.0-alpha.13**。同版 `goose-context-management` 使用本機 WASM patch。外部 Goose CLI 與遠端 ACP Agent 維護各自的版本。
- React 提供英文與正體中文。介面文字使用穩定 ASCII 訊息 ID。以 `python3 tools/check-ui-i18n.py` 驗證。GPUI 保留獨立入口，右側內建編輯器使用 CodeMirror 6。

## 模型、工具與工作區

- Provider profiles 可儲存預設組合並切換模型及支援的推理強度。支援 OpenAI 相容 Chat Completions／Responses、Anthropic、Gemini、Goose provider 目錄，以及 ChatGPT 訂閱登入（OAuth callback／裝置碼，依 companion 能力）。直連受瀏覽器 CORS 約束。Extension／Userscript 由能力探測決定是否可用，憑證透過 Vault 管理。
- Local 會話支援串流、工具審核、停止、歷史搜尋、上下文壓縮、獨立子任務及 lead／worker 模型路由。輸入 `/` 查看當前執行環境的指令。可匯入工作區技能、Recipe、宣告式 hook、plugin skills、指引和記憶。原生 Goose 的 shell extensions、完整 Open Plugins 與所有 Recipe 選項不在本機相容範圍內。
- 本機 MCP 支援 Streamable HTTP tools 與文字 prompts。設定採 ACP HTTP server 物件形狀，例如 `[{"type":"http","name":"example","url":"https://example.com/mcp","headers":[{"name":"Authorization","value":"Bearer !secret.mcp_token"}]}]`。具名密碼於使用時解析。在「擴充功能 → MCP → Local」可選已儲存的伺服器並切換連線。各本機 MCP 及 ACP 設定可選 `connection` 為 `direct`、`extension` 或 `userscript`，舊設定預設直連。ACP／MCP 代理需要 Extension 0.7.8 或 Userscript 1.4.1 以上。代理使用 broker 的網域授權及 HTTP 串流，傳遞 ACP/MCP session headers。ACP 對話與 `@` 派工使用該伺服器的連線設定。遠端 MCP 由受信任的 ACP 主機取用其標頭值。MCP OAuth 探索與自動換票尚未支援。
- `run_javascript` 預設關閉，僅限明確啟用的本機前景對話。在暫時隔離 Worker 內接收並回傳 JSON，限制時間與輸入輸出；沙盒本身不授予網路或工作區，程式經 `tools.*` 呼叫真工具時每次回到一般授權派發。Recipe 的 JavaScript 區塊前景直接執行、不經模型，背景排程拒絕。長期記憶建議可保存明示偏好與可重用流程並由使用者審核。
- 預設工作區在 OPFS。可匯入檔案，並於支援時授權外部目錄。右側編輯器限 2 MiB 純文字，支援 UTF-8／UTF-8 BOM／帶 BOM 的 UTF-16，保留換行及編碼，並檢查外部編輯衝突。可用 `wasm_ui_text_editor__open` 開啟檔案。
- 外掛的 ABI、manifest、安裝及權限另見 [WASM Plugin 規格](wasm-agent-plugin-host.md)。A2UI 尚未接入正式對話流程。

### System 1 與 System 2

「設定 → 模型」可直接編輯任一已儲存的 Provider。System 1 可在選定 Provider 後另填模型 ID，留空時沿用該 Provider 的模型。相容性測試與實際決策使用相同的模型設定。

在「設定 → 模型」管理兩者。**System 2 必須設定**，沿用現有的 Goose Provider profiles，包含 ChatGPT 訂閱方案。**System 1 預設停用**。先新增決策模型 provider 設定檔，再於 System 1 勾選啟用並選擇該設定檔。連線方式和加密憑證沿用選定的 provider。Cloudflare 可選「Cloudflare Workers AI · System 1」，將 Base URL 的 `ACCOUNT_ID` 換成帳戶 ID，模型預設為 `@cf/cloudflare/clef-2`，API key 填 Workers AI token。Base URL 的 `/ai/v1` 與 `/ai/run` 皆會轉為 Workers AI 決策端點。也可填提供相同決策 API 的其他服務網址。支援 SystemOne choice API 的模型可透過「測試 System 1 相容性」送出兩個簡單問題，檢查選項、機率及答案。測試通過代表測試請求的格式與結果符合要求，實際任務的品質仍取決於模型。一般 SystemOne 服務的 Base URL 填完整端點，例如 `https://example.com/v1/systemone`。服務回傳格式不符時回退 System 2。新增 Cloudflare System 1 設定檔時保留目前的 LLM Provider。

本機一般對話、`/recipe` 和配方快捷指令共用路由。配方通過 Goose 驗證、展開參數後才開始決策。候選取自 Goose 當輪的工具目錄，涵蓋內建工具、已啟用的 WASM Plugin、Browser Controller、技能、ACP 派工及探索到的 MCP 工具。入口並行探索已設定的 MCP 伺服器，合併各來源可用工具。MCP 工具目錄快取 60 秒。候選不依字面相似度截斷，找不到適合的操作時交由一般模型。

- **模型選擇。** System 1 設定並啟用後，展開使用者的 Provider profile + 確切 Model ID 候選清單，無第二開關或固定模型分階。System 1 判斷任務需求、最低品質、優先成本／速度／品質；Broker 先以工具呼叫、所需能力、相對品質與 context 容量篩選，再以候選宣告的品質、相對成本與延遲做確定性排序，同分依使用者順序。備援為同需求下一個合格候選且只在輸出或工具前、設定未變的失敗情況使用。未啟用、不可靠決策或無合格候選時保留目前模型。能力與評等是模型綁定的使用者宣告，非實測；配方明確指定模型仍優先。影音附件為工作區路徑，非原生視覺／音訊輸入。
- **入口快路徑。** 各來源可用工具依名稱和描述排序後一起提供給決策模型。每題最多 254 個工具加一個棄權選項，超過時分組選擇，再以各組入選工具決選。System 1 可以選擇明確必要的下一步。唯讀工具可使用通過 schema 驗證的預設空物件，工作區查詢也可帶入使用者提供的路徑。任何工具均可用 `call <工具名稱> {完整 JSON 參數}` 明示要執行的操作，例如 `call wasm_ui_fixture_math__add {"a":19,"b":22}`（安裝相應工具後）。缺少參數、驗證失敗或操作效果不明確時，System 2 接續處理。Goose 執行獲選工具，沿用原權限、插件與 MCP 審核及網域授權。工具排序使用設定名稱、工具中繼資料及請求文字。MCP 結果由 System 2 使用同一回合已取得的工具回應整理。可以直接呈現的本機工具文字以引用區塊顯示。
- **迴圈內路由。** System 2 可呼叫 `system_one_choose_tool`，用 `tools` 縮小到具名工具，也可用 `server` 探索單一 MCP 伺服器。System 2 可提供 `arguments`，以工具名稱對應已解析的參數物件。參數在本機驗證，原始請求中明示的有效參數優先。System 1 選擇工具後，Goose 經同一權限流程執行，結果回到主迴圈。System 2 用標準 MCP 列表取得單頁完整工具目錄時，會自動以發現的可執行唯讀操作嘗試新決策，沿用當輪去重與預算。無法驗證的候選只回傳建議。決策服務接收本輪輸入及候選名稱與描述。System 2 提供的參數、工具輸出、歷史與 Vault 憑證都留在原流程。
- **限制與記錄。** 每回合最多四次路由決策，分組決策的每個模型請求最多 3.5 秒。相同問題只發送一次，選項機率須至少 0.85 且領先第二名至少 0.20。遭拒絕的呼叫及 System 1 已派送且可能改變狀態的相同操作，同回合會阻擋重送。路由與工具執行顯示於「工具與思考紀錄」，並存入加密對話。輸入框上方預設顯示本回合，先前回合可展開查看。純指令和規劃模式沿用原流程。這個決策 profile 的適用範圍是本機前景的對話與配方。

助理回覆會顯示 `System 1`、`System 2` 或 `System 1 → System 2`，標記保存於加密對話紀錄。這個快速路徑不會自動從整個工作區挑選配方；無可用工具的回合、背景票券與遠端 ACP 維持各自原有的推論流程。

### 任務計畫與派工

- 本機主代理用 `task_plan` 建立結構化計畫，每項包含 ID、目標、驗收條件、相依項目和執行方式。對話輸入框上方顯示進度，可展開看結果、證據及子 session。
- 本機 `research` 項目是可並行的唯讀工作區調查。每次可派出最多兩個相依條件已滿足的項目，再由 Goose 管理子代理、結果回傳和取消。子代理使用獨立加密 session，並受父層權限與唯讀限制約束。
- `lead` 項目由主代理依序執行。使用者可用 `@伺服器 任務` 將任務與目前計畫送到指定 ACP 伺服器。遠端 session ID 顯示於本機對話的回覆。背景授權仍由原有票券範圍決定。
- 子代理回報成功後，項目先進入「待驗收」。主代理記錄驗收證據後才能標記完成，解鎖相依項目。失敗和取消各自保存狀態。重新開啟 session 時，當時未結束的工作標記為取消，由使用者後續請 Agent 明確重試。取消不會重放已執行的外部操作。

## 遠端 ACP

- 本機和遠端對話可共存。設定內可儲存多個具名端點，側欄選擇要瀏覽的 ACP 伺服器，並依握手能力顯示功能。`@` 派工使用同一份端點清單，每次建立獨立 session，會傳送摘要、固定原文、工作計畫與產物路徑引用。
- 支援 ACP v1 JSON／POST SSE 及 Goose 相容 GET SSE。原生 Goose 使用原帳號及資料目錄即可讀取既有 session。載入採用遠端 session 的 cwd，歷史與列表按需載入。跨端接續不代表工作區、附件、工具或程序狀態同步。
- 裝置端與遠端的檔案授權各自獨立。附件、ACP client 檔案操作與實際寫入遠端工作區是不同能力。部署方式與端點條件見 [部署指南](deploy/README.md#通用遠端-acp)。
- 能力邊界：遠端 ACP 只取得對話文字。僅由使用者輸入的 `@` 派工有 32 KiB 的交接上限。本機不向遠端宣告檔案或終端能力（`fs.readTextFile`／`writeTextFile`／`terminal` 皆為 false，委派不宣告任何 client capability），遠端回呼 `fs/*`、私有 host RPC（工作區列表／刪除、storage、plugin 呼叫）一律回 Method not found；`session/new` 不傳入本機 MCP 伺服器。因此遠端 agent 不能讀寫本機工作區、不能操作本機 plugin／瀏覽器／記憶／技能，也拿不到 Vault 密碼；它只能用自己主機上的工具與其 cwd 工作區。遠端 session 的 `session/request_permission` 會跳本機授權卡；委派路徑一律回 cancelled，不代為核准。

## 網頁控制

- 本機透過 `browser-tab` skill 與 BrowserAutomation v1。工具包括 `browser_open`、`browser_capabilities`、`browser_snapshot`、`browser_action`。私有 `_wasm_agent/browser` 接收 `{transport, op, request}`。操作使用快照的 tab／frame／document binding，文件變更後要重取快照。可讀頁面與視窗預覽，可用節點或座標操作。
- Browser Controller 的 Extension／Userscript 選項獨立於 Provider。目標屬於本機會話，後續操作重用同一目標，控制時有藍色外框。回合結束或取消會嘗試關閉 agent 建立的目標。前景、背景及無痕依瀏覽器權限與管理器能力，行動裝置可退回分頁。
- 普通瀏覽操作依對話權限模式進行（預設智慧審核，模式依對話保存）。個資輸入、訂單與支付等過濾詞命中的高風險操作一律需審核，**自動允許也不例外**（過濾詞是使用者自訂規則）；自動允許其餘不跳授權卡，但例外不只陌生網域：陌生網域（未曾為該用途授權的 origin；瀏覽與 agent 連線分開清單，卡可選僅本次或記住，保留的網路 stranger confirm 同屬此例外）、記憶變更（`remember`／`forget`）、排程建立／移除（列出不跳）、插件安裝／更新與插件 `github_issue` 建立、已啟用 standing rule 標記 `ask` 的操作，都仍跳卡；`knowledge_write` 在自動允許下不跳卡。核准只適用目前的操作與頁面目標。受控頁面不得開啟 popup／新分頁（agent 不控制該頁，popup 網址可繞過陌生網域授權外送資料）：`window.open`、連結與表單的 `target=_blank` 一律封鎖或改回原頁；原頁導轉與重新導向照既有規則，落地 origin 於下一次 snapshot 閘門。

## 背景工作與資料保護

- 開啟背景工作後，Agent 可安排單次或固定間隔 Recipe。排程每次執行建立獨立本機 session，保留原始 prompt 與結果。完成或失敗的通知可回到該 session。合格的未完成本機文字回合以保存的上下文重新執行，結果寫回原 session。子代理屬於父回合。
- 背景 executor 由 ticket 的 grant 決定，不由 Provider 連線方式決定：scope 宣告 browser／plugin grant（`browserOrigins`／`browserActions`／`plugins` 非空）或 Provider 走 extension proxy 時走 tier A（Extension 自身背景環境及同一份 Agent WASM，與 App 的 OPFS 分屬不同 origin），否則走網站 Service Worker（tier B/C），即使 Provider 設直連也一樣。Userscript 需保留頁面。預設 scope 分兩個入口：`manage_schedule` 建立的排程預設窄（未指定的工具／工作區讀寫填空、記憶 `none`，網路來源預設為 Provider；配方內 HTTP(S) 網址經網路與瀏覽授權後，另加入票券的瀏覽來源）；未完成回合經內部 `background_job` 接續預設寬（全部背景工具、整個工作區讀寫、記憶讀寫，仍無瀏覽／插件 grant）。瀏覽器喚醒時間、互動審核與瀏覽器控制等限制見 [部署指南](deploy/README.md#本機-agent-背景工作)。
- Passkey 的 WebAuthn PRF 或復原金鑰可解包 Vault 資料金鑰。Vault 保護本機對話及索引、Provider／OAuth／ACP／MCP 憑證與設定、密碼庫和記憶。一般工作區檔、快取與遠端資料有各自的儲存邊界。背景佇列使用獨立的瀏覽器 AES-GCM 金鑰。解鎖及發送請求時仍會處理明文，應信任目前站點與已安裝的 companion。
- 使用 `localhost`、`127.0.0.1` 或 `[::1]` 開發時，companion 的版本狀態仍如實顯示，但不因版本未驗證而阻擋背景工作、guest HTTP 或 browser submit。相關功能仍須由 companion 提供，背景工作須支援對應協定版本。
- 加密備份可分別選本機對話、設定與工作區資料。還原從登入頁進行，需要空白環境與備份金鑰。版本檢查、清除靜態快取和清除整份本機資料為不同操作。
- 「應用程式 → 網路權限」管理瀏覽網域、Agent 連線網域（兩份分開、分別撤銷）與插件各自的授權；撤銷背景同步未確認時設定頁明示。只涵蓋經 broker 的路徑，包含 Agent 的模型、ACP、MCP 及明確的頁面導覽。插件的預設 sandbox、CSP 及導向／子資源缺口依 [WASM Plugin 規格](wasm-agent-plugin-host.md#插件網域授權與網路防火牆)。
- App 試跑及固定版本執行畫面提供單一沙箱開關（預設開啟）。啟用時，由同源但無應用腳本的外層 iframe 施加 frame-src none，內層 opaque iframe 仍以嚴格 CSP 與 scripts-only sandbox 執行；這可在請求送出前阻擋 HTTP(S) 自行導航（meta refresh、JS、連結），本機 about:blank 轉換不會被當作網路外連。關閉須由使用者明確確認同源信任，重新掛載 iframe 並移除應用沙箱 CSP 及逐項能力阻擋；原生瀏覽器 API 依瀏覽器權限、CORS 與宿主 CSP 運作。此模式可存取主頁、本站儲存與憑證，不保證宿主網域防火牆。授權僅屬目前固定版本的執行紀錄，新建、分支及匯入預設開啟；設計器即時預覽及 App 產生的輸出頁維持隔離。宣告的 Recipe／Skill 動作與狀態保存仍用原本橋接與來源驗證。
- App 試跑與固定版本執行內建 `window.wasmAgentVoice`，不需要宣告 Recipe。語音辨識及朗讀沿用設定 → LLM Provider 的選擇；畫面列出目前供應商，錄音一定要使用者在宿主按下開始。朗讀可允許一次，或在相同固定版本、App 對話與供應商設定下暫時允許後續文字自動朗讀，隨時可撤銷，重整或鎖定後不保留。App 只收到逐字稿或播放完成通知，不能從此介面取得錄音、金鑰或指定目的地。切換 App／沙箱或取消會終止目前操作；不改變 iframe 本身的權限。設計器行內預覽、輸出頁與聊天卡的普通預覽不提供此 API。
