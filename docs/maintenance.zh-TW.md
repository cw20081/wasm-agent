# 全專案程式碼審查

本輪檢查開發工作樹，含前一輪 ACP 功能。第一輪結構掃描涵蓋 294 份原始碼、測試、範例與產生檔，共 66,844 行。另解析 TOML、JSON、Web Manifest、YAML，檢查技能與配方、補丁格式和 WIT 建置。沒有把下載的 vendor、套件快取、建置目錄、字型或二進位檔當成手寫原始碼。

全量掃描用於找出重複實作、長函式與語法異常。人工審查集中在下表的資料流和模組邊界，未逐行人工核對全部檔案。Tree-sitter 對 html-app.jsx 的部分 JSX 報錯，另以 ESLint 和 esbuild 解析及瀏覽器測試交叉確認。數量含嵌入 JavaScript 的 plugin-worker-bootstrap.txt。

## 審查結果

| 區域 | 檔案數 | 判斷和處置 |
| --- | ---: | --- |
| app | 69 | 外掛路由重建後可能重用訊息編號，舊埠回覆會誤入新請求。將回覆綁定原路由，汰換時關閉舊埠並結束等待。逾時後讀完的 POST 不再送出。背景設定輪詢改成等前次完成後再排程，寫入時撤銷舊讀取的更新權。取消與逾期分開顯示。 |
| crates | 81 | 檔案操作只依賴 Fs 和參數。從 FileTools 分離九個操作，保留集中授權和工具名稱分派。背景任務重用 MemoryStore，沿用原 checkpoint 的 sessionLog 欄位。broker 的文字和二進位讀取共用查找及容量檢查，保留嚴格解碼。ACP 標頭組裝改成同步函式，借用在網路等待前結束。 |
| components | 3 | 兩個獨立 Cargo 工作區以 WASM 目標檢查。元件轉譯和執行期有不同的發版依賴，保留分離。 |
| examples | 13 | guest-tls 有獨立鎖檔，但 Cargo 將它視為根工作區成員而拒絕建置。補上獨立工作區宣告後以鎖檔通過 WASM Clippy。Tailscale 的 Go 橋接碼依附外部 tsconnect，僅做結構檢查和本地傳輸測試。 |
| extension | 27 | 在暫存副本產生配套 runtime 和身分資料，執行連線、權限、重試與套件完整性測試。產生的識別檔由打包流程維護，避免手動同步。 |
| userscript | 3 | provider-source.js 是含目錄與共用 DOM 驅動插槽的模板。檢查產生檔一致性，並以瀏覽器模擬管理器測試 ACP 和 MCP 路由。 |
| tools | 98 | 移除技能檢查器的機器專屬路徑，區分欄位、狀態與工具名稱。編輯器測試依當前頁籤操作，等候儲存狀態變更再讀 OPFS，同時驗證 CRLF 與寫入內容。 |

## 第二輪跨模組檢查

- 解鎖時，網站授權快照即使是空陣列也會觸發常數重新賦值錯誤。pwa.js 現在一次組裝 provision，兩個背景提供者共用。pwa-provision.test.cjs 驗證清空授權和帶入授權。
- ToolPanel 的清單參數遮蔽登錄表查詢函式，瀏覽器重現寫入失敗。現在每次寫入都核對已安裝的 ID 和版本。workspace-plugin-browser-smoke.cjs 在 SQLite 沙箱中驗證關閉重開可還原，移除後的舊寫入不生效。此測試使用記憶體模擬保管庫。
- agent-wire 原先分別保存取消控制和方法名稱。取消後立刻重用 ID，舊任務清理時會移除新任務。Inflight 將兩者一起保存，清理時檢查原任務的取消狀態。單元測試涵蓋重複、取消、重用、正常完成和斷線。
- broker 的拖放事件改由 DropListener 從註冊第一個事件起持有。後續註冊失敗也會卸除已經成功的監聽器。以 WASM 編譯檢查，未注入 DOM 註冊失敗。

## 保留的架構與驗證界線

- **背景佇列**。app/pwa/job-queue.js 的 createJobQueue 同時管理票證、儲存、排程和稽核。它們共享 IndexedDB 交易與持有者狀態。同一個管理介面負責顯示、取消與重試。沒有第二個消費端需要單獨使用排程狀態，保留集中管理。
- **工具執行**。crates/agent/src/tools.rs 仍集中處理模型工具、權限及執行事件。授權與稽核順序必須一致，保留單一入口。agent-wire 的請求配對和 llm 的串流解析有不同的生命週期，保留獨立實作。
- **React**。HtmlApp 仍承擔多個設定面板和對話協調。五個模組的 19 項 Hooks 依賴提醒已清除。設定請求使用穩定回呼，外掛依 ID、版本與啟動環境重建，避免每次重讀清單就重啟 iframe。
- **平台差異**。原生與 WASM 共用的 Arc 型別有部分 Clippy 提醒。改成 Rc 會影響原生多執行緒介面。GPUI 的一般輸入與 IME 組字流程有重複，但游標和標記範圍的語意不同，保留原流程。
- **發版**。沒有執行 GPUI nightly 完整編譯、Tailscale 上游整合、Firefox 正式簽章或真實供應商登入。模擬模型無法驗證真實模型會逐字遵循技能。

## 驗證依據

- 根工作區 cargo test --locked --offline 通過 262 項。Rust 原生和 WASM Clippy 有提醒，未將警告視為通過零警告門檻。
- 在暫存副本重建 companion 後，extension/tests 與 tools/tests 的 Node 測試通過 134 項、跳過 1 項。缺少歷史簽章 0.7.4 XPI。封存檔測試預設讀取專案內的 unkernel.tgz。
- Chromium 通過 ACP 設定與六個模擬端點、外掛網頁閘道、背景設定延遲回覆、Pages 子路徑安裝、CodeMirror、備份還原。ACP 測試啟用 SDK v1 結構驗證。
- Ruff 的 F、B、PLE、ShellCheck、技能與配方、雙語 UI、userscript 產生檔一致性、CSP 和 Goose 工作區檔案測試均通過。
