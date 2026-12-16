# wasm-agent 規格

> 入門與總覽見 [Wiki](wiki/README.md)；本文件是系統規格（執行架構、模型／工具／工作區、遠端 ACP、網頁控制、背景與資料保護）。

## 執行架構

- 靜態 Web App。React 是登入、對話與設定的主介面。browser-client WASM 負責 Vault、工作區、遠端連線與瀏覽器能力，獨立 agent Worker 執行 Goose 對話迴圈。兩者以 ACP v1／JSON-RPC 及私有 host RPC 通訊。
- Goose GDK 固定使用 crates.io 的 `goose-agent`、`goose-sdk-types`、`goose-provider-types` **0.1.0-alpha.13**。同版 `goose-context-management` 使用本機 WASM patch。此版號是 SDK 預發行版號。外部 Goose CLI 與遠端 ACP Agent 維護各自的版本。
- React 提供英文與正體中文。介面文字使用穩定 ASCII 訊息 ID。以 `python3 tools/check-ui-i18n.py` 驗證。GPUI 保留獨立入口，右側內建編輯器使用 CodeMirror 6。

## 模型、工具與工作區

- Provider profiles 可儲存預設組合並切換模型及支援的推理強度。支援 OpenAI 相容 Chat Completions／Responses、Anthropic、Gemini、Goose provider 目錄，以及 ChatGPT 訂閱登入（OAuth callback／裝置碼，依 companion 能力）。直連受瀏覽器 CORS 約束。Extension／Userscript 由能力探測決定是否可用，憑證透過 Vault 管理。
- Local 會話支援串流、工具審核、停止、歷史搜尋、上下文壓縮、獨立子任務及 lead／worker 模型路由。輸入 `/` 查看當前執行環境的指令。可匯入工作區技能、Recipe、宣告式 hook、plugin skills、指引和記憶。原生 Goose 的 shell extensions、完整 Open Plugins 與所有 Recipe 選項不在本機相容範圍內。
- 本機 MCP 支援 Streamable HTTP tools 與文字 prompts。設定採 ACP HTTP server 物件形狀，例如 `[{"type":"http","name":"example","url":"https://example.com/mcp","headers":[{"name":"Authorization","value":"Bearer !secret.mcp_token"}]}]`。具名密碼於使用時解析。遠端 MCP 由受信任的 ACP 主機取用其標頭值。MCP OAuth 探索與自動換票尚未支援。
- `run_javascript` 在暫時隔離 Worker 內接收並回傳 JSON，限制時間與輸入輸出，不授予網路或工作區。長期記憶建議可保存明示偏好與可重用流程並由使用者審核。
- 預設工作區在 OPFS。可匯入檔案，並於支援時授權外部目錄。右側編輯器限 2 MiB 純文字，支援 UTF-8／UTF-8 BOM／帶 BOM 的 UTF-16，保留換行及編碼，並檢查外部編輯衝突。可用 `wasm_ui_text_editor__open` 開啟檔案。
- 外掛的 ABI、manifest、安裝及權限另見 [WASM Plugin 規格](wasm-agent-plugin-host.md)。A2UI 尚未接入正式對話流程。

## 遠端 ACP

- 本機和遠端對話可共存。設定內可儲存多個具名端點，側欄選擇要瀏覽的 ACP 伺服器，並依握手能力顯示功能。 `delegate_acp` 使用同一份端點清單，逐次審核，每次委派建立獨立 session。
- 支援 ACP v1 JSON／POST SSE 及 Goose 相容 GET SSE。原生 Goose 使用原帳號及資料目錄即可讀取既有 session。載入採用遠端 session 的 cwd，歷史與列表按需載入。跨端接續不代表工作區、附件、工具或程序狀態同步。
- 裝置端與遠端的檔案授權各自獨立。附件、ACP client 檔案操作與實際寫入遠端工作區是不同能力。部署方式與端點條件見 [部署指南](deploy/README.md#通用遠端-acp)。

## 網頁控制

- 本機透過 `browser-tab` skill 與 BrowserAutomation v1。工具包括 `browser_open`、`browser_capabilities`、`browser_snapshot`、`browser_action`。私有 `_wasm_agent/browser` 接收 `{transport, op, request}`。操作使用快照的 tab／frame／document binding，文件變更後要重取快照。可讀頁面與視窗預覽，可用節點或座標操作。
- Browser Controller 的 Extension／Userscript 選項獨立於 Provider。目標屬於本機會話，後續操作重用同一目標，控制時有藍色外框。回合結束或取消會嘗試關閉 agent 建立的目標。前景、背景及無痕依瀏覽器權限與管理器能力，行動裝置可退回分頁。
- 普通瀏覽操作依對話權限模式進行（預設智慧審核，模式依對話保存）。個資輸入、訂單與支付等高風險操作在非自動允許模式需審核；**自動允許不跳授權卡，唯一例外是陌生網域**（未曾為該用途授權的 origin；瀏覽與 agent 連線分開清單，卡可選僅本次或記住，保留的網路 stranger confirm 同屬此例外）。核准只適用目前的操作與頁面目標。

## 背景工作與資料保護

- 開啟背景工作後，Agent 可安排單次或固定間隔 Recipe。排程每次執行建立獨立本機 session，保留原始 prompt 與結果。完成或失敗的通知可回到該 session。合格的未完成本機文字回合以保存的上下文重新執行，結果寫回原 session。子代理屬於父回合。
- Provider 直連使用網站 Service Worker。Extension 使用自身背景環境及同一份 Agent WASM，與 App 的 OPFS 分屬不同 origin。Userscript 需保留頁面。瀏覽器喚醒時間、互動審核與瀏覽器控制等限制見 [部署指南](deploy/README.md#本機-agent-背景工作)。
- Passkey 的 WebAuthn PRF 或復原金鑰可解包 Vault 資料金鑰。Vault 保護本機對話及索引、Provider／OAuth／ACP／MCP 憑證與設定、密碼庫和記憶。一般工作區檔、快取與遠端資料有各自的儲存邊界。背景佇列使用獨立的瀏覽器 AES-GCM 金鑰。解鎖及發送請求時仍會處理明文，應信任目前站點與已安裝的 companion。
- 加密備份可分別選本機對話、設定與工作區資料。還原從登入頁進行，需要空白環境與備份金鑰。版本檢查、清除靜態快取和清除整份本機資料為不同操作。
- 「應用程式 → 網路權限」管理瀏覽網域、Agent 連線網域（兩份分開、分別撤銷）與插件各自的授權；撤銷背景同步未確認時設定頁明示。只涵蓋經 broker 的路徑，包含 Agent 的模型、ACP、MCP 及明確的頁面導覽。插件的預設 sandbox、CSP 及導向／子資源缺口依 [WASM Plugin 規格](wasm-agent-plugin-host.md#插件網域授權與網路防火牆)。
