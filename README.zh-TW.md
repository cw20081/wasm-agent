# wasm-agent

[English](README.md) · [Wiki](docs/wiki/README.md)

跑在瀏覽器裡的本機優先 AI 工作區。網站是純靜態檔案——中間沒有
wasm-agent 伺服器。Agent（[Goose](https://github.com/aaif-goose/goose)
SDK 迴圈，編譯成 WASM）在頁面內執行，資料加密存在你的裝置上，瀏覽器
直接連你設定的模型供應商與服務。選用的 companion（extension 或
userscript）補上跨來源代理、網頁控制，以及關閉分頁後繼續工作的能力。

使用地端模型時，請分別核對推論端點、插件與網路目的地。已登入的網站可用 Browser Controller，獨立工作環境可用 [Linux GUI 插件](examples/unkernel-workspace/README.md)。設定 → 擴充功能中的 `run_javascript` 預設關閉，建議優先用已審核的 WASM 插件。請遵守網站規範，遇到驗證就停止並接手。

展開輸入區用量指標或到**設定 → 模型 → 供應商預算**。按「更新預算」查詢目前連線的 [OpenRouter 金鑰上限與帳戶餘額](https://openrouter.ai/docs/api_reference/limits) 或 [DeepSeek 分幣別餘額](https://api-docs.deepseek.com/api/get-user-balance/)。帳戶餘額需要相應權限。直連 [LiteLLM](https://docs.litellm.ai/docs/proxy/key_budgets) 時，若閘道公開兩個費用標頭，會自動顯示上次回報的金鑰預算。詳見[帳務資料範圍](docs/wiki/connections.md#模型供應商預算)。

輸入區顯示對話大小估算與自動精簡門檻。展開指標或輸入 `/context` 可查看上下文上限及供應商最近一次回報的 token 用量。本機模型伺服器等自訂部署可在供應商設定指定上下文上限。用 `/context 70` 可把目前對話的自動精簡門檻設為 70%，仍會保留模型輸出空間。`/compact` 立即精簡，`/pin` 固定最近一則使用者訊息原文。也可以用 `/pin [編號]` 固定較早的使用者訊息，或用 `/unpin [編號]` 取消。`/checkpoint` 顯示目前的工作計畫、待辦與最近的工具紀錄，查詢時不會再次執行工具或呼叫模型。

## 能做什麼

| 項目 | 說明 |
| --- | --- |
| 與模型對話 | OpenAI 相容 API、Anthropic、Gemini、Goose provider profile，或 ChatGPT 訂閱登入（經 companion 的 OAuth callback／裝置碼）。串流、附件、斜線指令、歷史搜尋。 |
| 語音 | 設定 → LLM Provider 分別選擇 STT、TTS，預設為瀏覽器 API，也可設定相容的遠端語音服務或已安裝的語音插件，例如本機辨識 [TinyASR](examples/tinyasr/README.md)。對話與執行中的 App 共用設定。 |
| 給它工具 | Skill、recipe、子代理、Streamable HTTP MCP 工具、`run_javascript` 沙盒、經你審核的長期記憶。 |
| 工作區 | OPFS 或授權資料夾的檔案，在內建 CodeMirror 面板編輯。 |
| 安裝 WASM 插件 | Core WASM、WASI Preview 1、WIT Component、Extism、Web UI 套件——含 Linux VM（[unkernel](examples/unkernel-workspace/README.md)）、Tailscale 節點，以及 PhotoCraft／DeckCraft 原介面 + agent 工具操作同一文件。 |
| 連遠端 agent | 具名 ACP v1 端點（含原生 Goose server）；在本機對話以 `@伺服器 任務` 明確派工。 |
| 操作網頁 | 經 extension 或 userscript 開啟／快照／操作頁面，核准卡依模式而定；擴充套件支援全域暫停及恢復。詳見[工具執行架構](docs/wiki/architecture.md)。 |
| 背景工作 | 排程 recipe、提醒、未完成回合接續，分頁關閉（瀏覽器還開著）時執行，受簽章 ticket 約束。 |
| 資料自己管 | 加密 Vault 以 WebAuthn PRF passkey 或復原金鑰解鎖；加密備份匯出／還原。介面英文／正體中文：瀏覽器語系為 zh-TW 時預設正體中文，其他預設英文；已儲存的介面語言優先。 |

主要限制：瀏覽器完全關閉時什麼都不跑；userscript 沒有背景環境、系統
通知與 OAuth callback 自動攔截；Firefox 正式版需安裝 AMO 簽章的
extension 封包。完整清單見[限制](docs/wiki/limitations.md)。

## 自動化測試（CI）

目標為 `main` 的 PR 會由 GitHub Actions 執行 Rust 原生測試、JS/Python 測試、語系檢查與實際 WASM/PWA 瀏覽器回歸測試。瀏覽器測試使用本機模擬供應商、虛擬音訊與 companion 測試環境，不會耗用 LLM 訂閱或付費 API 額度。各情境的記錄與截圖保留七天；測試失敗將阻止工作流程的發版及部署工作。PR 本身不會發版或部署 Pages。真實模型品質、實體麥克風、商店簽章安裝、外部服務整合仍需另外測試。CI 也安裝實際 Firefox ESR 候選擴充套件；Userscript 測試則使用 GM-XHR 模擬介面。若要禁止合併測試失敗的 PR，應在 main 的 ruleset 將 `Rust native regression tests` 和 `WASM build and browser regression tests` 設為必要檢查；工作流程的部署門檻不會自動阻止合併。

## 開始使用

建議使用 <https://wasm-agent.pages.dev/>。此部署提供專屬 origin，並
設定 COOP/COEP/CORP 跨來源隔離標頭
（`Cross-Origin-Opener-Policy: same-origin`、
`Cross-Origin-Embedder-Policy: require-corp`、
`Cross-Origin-Resource-Policy: same-origin`），WASM 多執行緒與
`SharedArrayBuffer` 所需的 cross-origin isolation 才能啟用；
companion 授權同樣綁定專屬 origin。

GitHub Pages（<https://cw20081.github.io/wasm-agent/>）為同一份建置的
備援部署，有兩項限制：一、所有 `cw20081.github.io` 專案共用同一
origin，同源頁面可呼叫已授權該 origin 的 companion 橋樑；二、GitHub
Pages 不支援自訂回應標頭，無法設定 COOP/COEP，cross-origin
isolation 不可用，部分 WASM 功能會降級或無法啟用。長期使用與存放
金鑰請用 `pages.dev`，或自架專屬子網域並設定上述標頭，見
[安全模型](docs/wiki/security.md)。

第一次開啟的實際順序：

1. **要用 ChatGPT 訂閱的話，先裝好並配對 companion**（下節）：
   ChatGPT 訂閱登入經 companion 進行，先填表單會走進死路。API key
   使用者可直接開始。按「建立新 Vault」→ 先出現 **Provider 設定
   表單**（這是建立流程的一部分，不是走錯）。表單上方二選一：
   「我有 ChatGPT 訂閱」或「我有 API key」。API key 只需要兩樣：
   **key 與 model id**，表單其他欄位都有可用預設。沒有訂閱也沒有
   key 就還不能聊天——本 app 沒有內建 demo 模型；API 用量由供應商
   依用量收費，ChatGPT 訂閱不含 API 額度。取得 key 的連結就在
   表單裡。
2. 儲存後顯示**復原金鑰（只顯示一次）**：存進密碼管理器或寫在紙上、
   放在瀏覽器外。遺失且沒有 Passkey 時 Vault 資料無法復原。確認後
   本次自動解鎖，不用再貼回去。建立時可勾選「只使用 Vault 鑰匙」，完全略過 WebAuthn。程式會產生隨機的 256 位元 Vault 鑰匙（即復原金鑰）及獨立隨機鹽。重開後請先核對網址，再用 Vault 鑰匙解鎖。可於設定中另加 Passkey。沒有 Passkey 時，每次解鎖都要輸入 Vault 鑰匙。
3. 第一句問確定性的，例如「只回覆這句：wasm-agent works」——原句
   回來就代表 provider、key、model 都通（天氣需要本 app 預設沒有的
   網路查詢）。直連受 provider 的 CORS
   政策約束；ChatGPT 訂閱登入或跨來源代理請先裝 companion（下節）。

Vault 綁定**這個 origin + 這個瀏覽器**：換瀏覽器、換網址（連
`localhost` 與 `127.0.0.1` 都算不同）都是新的空 Vault。清除瀏覽器
資料或換 origin 前，先到**設定 → 應用程式**匯出加密備份；備份金鑰
與復原金鑰都要另外保存。匯入含設定的備份可綁定新裝置的 Passkey，或只建立新的 Vault 鑰匙。
選擇 Passkey 後若綁定失敗或取消，匯入會中止且不寫入資料。
兩種方式成功時都會完成解離，備份碼與原裝置 Passkey 不再能解鎖此副本，並會發出新的
復原金鑰。此規則之前匯入、仍可用備份碼解鎖的副本，可在
**設定 → 驗證**一鍵完成解離。

### 連線與加密同步

在 **設定 → 應用程式 → 連線與同步** 可連接 GitHub，或手動同步沙盒、對話和偏好至私有 S3 相容儲存。每部裝置保留自己的 Vault，請分別配置儲存憑證並另存同步鑰匙。沙盒內含隱藏檔，模型 API 設定需另選移轉並保管移轉碼。每個工作區只能使用一個同步服務，更換服務前請先移除原有連線。Drive 為實驗功能。詳見[連線、加入裝置與復原](docs/wiki/connections.md)。

### Passkey 條件與換機

- 使用 HTTPS 或 `localhost`。瀏覽器、作業系統與所選的密碼管理器或安全金鑰必須一起支援 WebAuthn PRF，並能以 PIN、生物辨識等方式完成使用者驗證。能用 Passkey 登入一般網站，不代表能產生 Vault 解密所需的 PRF 結果。
- 雲端密碼管理器可同步憑證，Vault 資料仍留在原瀏覽器。要用同步的憑證解鎖，必須有對應的 Vault、相同的網站網域與已綁定憑證，且能取得相同的 PRF 結果。若新憑證也會同步，其他裝置可能取得它。需要限制在單一裝置時，請選用不會同步且支援 PRF 的驗證器。
- **換機前**，匯出時勾選「Provider 與 Goose 設定」，另存備份復原金鑰。在新裝置用空白的瀏覽器設定檔開啟應用程式，匯入備份檔、輸入備份復原金鑰並選擇新的解鎖方式。無須舊裝置在場。保存新 Vault 鑰匙，重新載入並用新鑰匙或 Passkey 解鎖，確認資料完整後再清除舊裝置。
- 沒有 PRF 時，匯入含設定的備份可選擇只使用 Vault 鑰匙。程式會為還原的副本產生新鑰匙。未含設定的備份保留原解鎖方式，須保留原 Vault 復原金鑰或可用的原 Passkey。重新綁定不會使原備份檔失效，請將備份檔和備份復原金鑰分開保管。

**Release 資產選哪個？** 每次 push `main` 發布一個預發行版本，含四個
資產。擴充套件升版且 AMO 簽章成功時另附簽章版 Firefox 封包。

| 資產 | 適合誰 |
| --- | --- |
| `wasm-agent.zip` | 自架靜態站：解壓後以 HTTPS 或 localhost 提供。 |
| `wasm-agent-companion-<version>-signed.xpi` | Firefox：AMO 簽章版（CI 以 unlisted channel 簽章），正式版可常駐安裝。未簽章的 `wasm-agent-companion-<version>.xpi` 只能暫時載入，或在 ESR／Developer／Nightly 關閉簽章要求時安裝。 |
| `wasm-agent-companion-chrome-<version>.zip` | Chrome／Edge：解壓後開發者模式 Load unpacked。 |

| `wasm-agent-<version>.user.js` | Safari／iPad 或不能裝 extension：在 userscript 管理器安裝（桌面 [Tampermonkey](https://www.tampermonkey.net/)／[Violentmonkey](https://violentmonkey.github.io/)；iPad／iPhone Safari 用 [Userscripts app](https://apps.apple.com/us/app/userscripts/id1463298887)，實驗性、未實機驗證）。主要前景功能與 extension 對齊（不是全部：網頁控制限 https、OAuth callback 需手動貼回、轉址只能在請求送出後偵測）；背景執行做不到（平台限制）。 |

App 與 companion 請同版：app 釘選 companion 雜湊，版本不符會降級敏感
能力而不是靜默失敗。詳見[部署與資產](docs/wiki/deployment.md)、
[Companion 對照](docs/wiki/companions.md)。

**Companion 配對**：兩種 companion 預設不同。**Extension** 預設只允許
本機開發 origin `http://localhost:8080`、`http://127.0.0.1:8080`
（localhost-only）。**Userscript** 除了這兩個，**另預授權官方 Pages
origin `https://cw20081.github.io`**，所以 Pages 版配 userscript 不用
做這一步——代價是該共享 origin 上任何頁面都能使用橋樑（見上方共享
origin 警告）。HTTPS 本身不是授權，否則任何網站都能用你的憑證呼叫
companion。因此 extension 配 Pages 版、以及任一 companion 配自架 app
（含 Cloudflare Pages，其 origin 兩者都未預授權）時，需把確切
**origin**（scheme + host + port，不含路徑；Pages 版是
`https://cw20081.github.io`，不要加 `/wasm-agent/`）加入允許清單：

- Extension：點工具列的 extension 圖示，在清單加入 origin、儲存，
  重新整理 app 頁。Chrome 安裝：`chrome://extensions` 開啟右上
  「開發人員模式」→「載入未封裝項目」選解壓後的資料夾。
- Userscript：用管理器選單指令「wasm-agent: set app origins」設定；
  管理器無選單時（iPad／iPhone Safari），在 app 網址後加
  `#wasm-agent-userscript-config`，於 prompt 輸入 origin。不要手改腳本
  檔案：安裝前以設定頁檔案驗證器核對官方檔；app 無法偵測安裝後的
  修改，見安全段。

一般未允許網站不能使用橋樑。只加入你控制的 origin：
該 origin 上任何頁面都能使用代理。

**從原始碼跑：**

```sh
rustup target add wasm32-unknown-unknown --toolchain stable
cargo install wasm-bindgen-cli --version 0.2.130 --locked
cargo install trunk --locked
cd app && npm ci && trunk serve   # http://localhost:8080
```

Passkey 需要 HTTPS 或 localhost。建立 Vault（順序同上）、建 **Local**
對話、輸入 `/` 看指令。插件在**設定 → 擴充功能 → WASM Plugin**
安裝：畫面有範例清單可一鍵填入，或自己貼 manifest URL，例如
`https://raw.githubusercontent.com/cw20081/wasm-agent/main/examples/photocraft/manifest.json`
（PhotoCraft，約 32 MB；關閉面板結束 session、偏好不保存）。
安裝前會跳確認並列出插件宣告（工具、網路／secret／剪貼簿能力）——
代理提出的安裝或更新在自動允許模式下也要確認。遠端
端點在**設定 → 代理 → ACP 伺服器**。乾淨機器從原始碼跑還需要
Node.js、Rust stable 與 vendor 準備，見
[部署與資產](docs/wiki/deployment.md#本機開發)。

## 用 @ 派工給 ACP

在本機對話輸入 `@reviewer 檢查驗收條件`，名稱含空格時用 `@"QA Team" 檢查報告`。每次建立獨立的遠端對話，結果帶回原對話。只接受文字與路徑引用，遠端必須自己能存取檔案。

**瀏覽器中的 agent 整理交接內容，摘要由目前對話設定的模型產生。** 使用本機模型時才在本機推論。若選雲端模型，摘要所需的前文會傳給該供應商。有歷史時先摘要，失敗就停止派工。無歷史時直接送出任務。

目標 ACP 會收到任務、摘要、首則與最近一則使用者訊息及用 `/pin` 固定的使用者原文，另附計畫和產物引用。請先確認這些內容可提供給對方，原文中的機密不會自動遮蔽。詳見[交接流程](docs/wiki/architecture.md#派工給-acp)。

## 企業模擬案例

repo 附一個跨部門的完整案例：煞車助力器供應商導入與 PPAP 放行，
九個部門、六道 gate。部門意見由子代理與 ACP 端點提出，但裁決由
確定性的 recipe JavaScript gatekeeper 做——模型只投票與說明，不
計算 gate、不捏造數字；意見無效、缺失或有條件時一律擋下最終核准
（硬 gate 勝過投票，設計目標是零誤放行）。案例資料是合成的，ACP
harness 端點是迴圈回同一個本機 LLM、不是真的 ERP／QMS／LIMS，
本機小模型也還不是可靠的部門主管。見
[tools/enterprise-sim/README.md](tools/enterprise-sim/README.md) 與
`enterprise-supplier-release` 技能。

## 對話顯示：指令與 JSON 收合

長程式碼／JSON 區塊（超過 12 行或 800 字元）預設收合，只留一行
標示行數的摘要，點一下展開原文，複製功能仍在。系統產生的指令
封套（`/recipe …`、`/skill …`）顯示為白話卡片（流程名稱），原始
指令與 JSON 參數收合在「原始指令與參數」後面。每則回覆上方的工具
與思考紀錄同樣可收合。收合只是顯示層：完整文字仍存在加密對話裡。

## 架構

```mermaid
flowchart TB
  UI["React 介面"] --> Client["browser-client WASM<br/>Vault / 工作區 / 網路"]
  Client <-->|"ACP v1 + host RPC"| Worker["agent-worker WASM<br/>Goose 迴圈 (GDK 0.1.0-alpha.13)"]
  Client --> Vault[("Vault：加密<br/>localStorage + OPFS")]
  Client --> Plugin["WASM / Web UI 插件<br/>Worker / sandbox iframe"]
  Client <-->|"origin allowlist"| Ext["Extension 0.7.25<br/>代理 / 網頁控制 / tier A 背景"]
  Client <-->|"GM 信箱"| US["Userscript 1.5.14<br/>代理 / 網頁控制 / guest-http"]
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
- **排程怎麼用、預設 scope 風險。** 直接用自然語言說（「每個平日
  早上 9 點整理我的筆記」），agent 會建排程；先到**設定 → 代理**
  開背景執行（提醒另開通知），否則建立失敗 `BG_DISABLED`。結果與
  排程狀態在**設定 → 代理 → 背景工作**看；提醒只是通知。兩個入口的
  預設不同、不要混為一談：用 `manage_schedule` 建立的排程預設**窄**
  ——不授予工具、工作區讀寫、記憶、瀏覽動作或插件，模型保留供應商連線。
  代入參數後的配方若含 HTTP(S) 網址，系統會檢查網路與瀏覽授權，
  把來源加入票券的瀏覽範圍，這可能改由擴充功能執行；純提醒不需模型。未完成回合經內部
  `background_job` 路徑接續時預設**寬**——全部背景工具、整個工作區
  讀寫、記憶讀寫，但仍無瀏覽或插件 grant。排程卡先顯示所請求的範圍與預設值，之後才檢查配方網址；建立或移除排程即使在自動允許下也要確認（列出不用）。
- **插件就是 WASM 插件。** Default-deny 能力、opaque sandbox iframe 或
  隔離 Worker、SHA-256 釘選 manifest。`examples/` 只放可直接安裝的
  manifest + README + 釘選 archive（例外——unkernel、tailscale、
  local-llm 與 canvas 形狀參考——見[插件 wiki](docs/wiki/plugins.md)）。

## 安全模型摘要

- **Vault。** 隨機 256-bit 資料金鑰，由 WebAuthn PRF passkey 或復原
  金鑰經 HKDF-SHA-256 派生的金鑰包裝；對話、憑證、設定、記憶以
  per-purpose XChaCha20-Poly1305 加密。一般工作區檔案刻意明文；送往
  模型或遠端工具的資料在使用時解密並送往該服務。
- **核准卡。** 模式（與 UI 名稱一致）：**智慧審核（修改前詢問）**
  ——新對話的預設，選擇會依對話記住——**每次詢問**、**僅聊天**、
  **代我核准**、**自動允許**。**代我核准**會用目前模型另開請求，根據本輪需求和操作參數審查一般新檔、單次純提醒、`todo_write` 與 `run_javascript`。每輪最多六次額外呼叫，可能產生費用。不確定時轉人工。自動允許仍會詢問陌生網域、記憶變更、排程異動、插件安裝或更新、插件 `github_issue` 建立、browser-controller 過濾詞命中，以及已啟用 standing rule 標記 `ask` 的操作——不是只有陌生網域這個例外。反過來，`knowledge_write` 在自動允許下**不跳卡**。已授權網域上的高風險瀏覽操作、MCP 和已安裝插件工具仍可能直接執行。陌生卡提供**「僅本次允許
  （不記住）」**與**「允許並記住此網域」**，只有後者寫入持久
  授權；瀏覽與 agent 連線是兩份分開的清單、各自同意（要完全切斷
  一個網域，兩份都要在設定 → 應用程式 → 網路權限分別撤銷）。撤銷亦會擋下已
  排程背景工作存取該網域，重新授權後恢復；撤銷的背景同步若無法
  確認，設定頁會明示、不假裝成功。自動允許仍有提示注入風險。非自動允許時，「本次對話
  一律允許」以操作身分而非參數為單位，僅在本次 session epoch 有效：
  一般本機工具、skill 名稱、MCP server/tool、已安裝插件的單一工具
  及目前 revision、已授權網域的一般瀏覽動作。陌生網域、高風險瀏覽、
  帶 query 的導覽、standing rule 強制審核、host 管理、排程異動、
  設定／記憶變更與指令類路徑寫入仍獨立核准。模式或工作區變更會
  清除授權，MCP 設定變更與插件更新也會使相關授權失效。「代我核准」
  尊重明確的本次對話允許，也接管直接執行 recipe 內符合條件的工具。
- **Companion 驗證。** Runtime identity 只能分辨 native／outdated／
  unknown／unverified，不能證明防偽。Extension 另逐檔檢查自身檔案
  與內嵌雜湊清單是否相符（自我完整性檢查）。Userscript 沒有對應
  機制：其 identity（含 `buildHash`）由 script 自行回報，app 無法
  讀取已安裝的 script 計算雜湊——改過的 script 只要回報相同
  `buildHash`，仍會被判為 native。因此 userscript identity 只是
  版本標示，不是驗證；驗證在安裝前進行（SHA-256 + 大小釘選、
  app 內檔案驗證器、商店／AMO 簽章）。除 app 本身位於 loopback
  開發 origin（`localhost`、`127.0.0.1`、`[::1]`）外，非 native
  companion 被禁背景 provision、guest HTTP 與 browser click/submit
  （點 submit 按鈕就是表單提交，閘門分不出與一般 click 的差別，
  非 native 因此連 click 一併停用，更新後恢復）。
- **網路授權不是防火牆。** 經 broker 的請求（模型、MCP／ACP、插件
  fetch、guest HTTP）過逐 origin、可撤銷的授權。Artifact 下載會
  跟隨轉址：轉址請求在 final origin 授權前**已送出**，授權是事後
  的——在 bytes 被使用前確認，拒絕會丟棄下載（但收不回已送出的
  請求）。受控頁面子資源、XHR／WebSocket、經典 worker 未涵蓋；
  沙箱插件由 CSP containment（圍堵），sandbox-off 是受信任模式。
  前景 click／back 後頁面 JS 再導轉到別處 也一樣：只在下一次
  snapshot 閘門落地 origin，自動允許不為 click 本身跳卡。
- **信任邊界。** App origin 是信任根：部署在專屬 origin，不要共享
  origin。官方 Pages 試用版是共享 origin（見開始使用警告）；
  正式使用請自架專屬 origin。Guest HTTPS 路徑刻意在插件內終止 guest TLS（每次掛載的 CA、
  私鑰不出 WASM 記憶體），因為講 socket 的 guest 無法直接用只有 fetch
  的宿主；每個 origin 仍需你的授權。

完整模型：[安全模型](docs/wiki/security.md) ·
[背景執行](docs/wiki/background.md) ·
[Plugin 標準](docs/wiki/plugins.md)

## 術語表

| 詞 | 說明 |
| --- | --- |
| Vault | 加密金庫：對話、金鑰、設定加密存在這台裝置的瀏覽器裡，Passkey 或復原金鑰解鎖 |
| origin | 網址的「門牌」：scheme + host + port（如 `https://cw20081.github.io`），不含路徑。Vault 與 companion 授權都以它為單位 |
| provider／API key | 模型供應商與你向它買用量的鑰匙；ChatGPT 訂閱是另一條登入路徑，不含 API 額度 |
| companion | 選用的瀏覽器 extension 或 userscript，補跨來源代理、網頁控制、關分頁背景 |
| CORS | 瀏覽器擋網頁直連其他網站的規則；直連被擋時改走 companion 代理 |
| MCP | 讓 agent 呼叫外部工具伺服器的標準協定（Streamable HTTP） |
| ACP | 連遠端 agent 的標準協定；委派任務給另一台 agent 執行 |
| OPFS | 瀏覽器給本站的私有檔案空間；工作區檔案與加密 session 存在這裡 |
| tier A／B／C | 背景執行位置：A = extension 背景（鎖定也能跑）；B = 本站背景（提醒／無 secret）；C = 本站排隊等解鎖 |
| ticket／custodian | 背景工作拿簽章「票」而非你的金鑰；金鑰密封在 custodian（保管庫），佇列裡沒有憑證快照 |
| manifest | 插件的說明檔（JSON）：宣告工具、資產與 SHA-256，貼它的 URL 就能安裝 |
| 陌生網域 | 你未曾為該用途授權過的 origin（scheme + host + port）；瀏覽與 agent 連線分開算，自動允許仍會詢問 |

## 疑難排解

| 症狀 | 先查 |
| --- | --- |
| Companion「未偵測到」 | 多半是 origin 未加入允許清單（見配對步驟）；未允許時 companion 靜默，與沒裝無法區分 |
| Companion「未知（unknown）」／完整性失敗 | 常見原因：只複製部分檔案。以完整 release 封包**覆蓋**整個 extension 資料夾（同一路徑、**不要先刪資料夾或 `runtime/`**），再重新載入 extension 與 app。設定頁檔案驗證器會列出不符的檔案 |
| Companion「過舊（outdated）」 | 更新到與 app 同版的 companion 後重新整理；舊版敏感能力（背景、guest HTTP、browser click/submit）會被降級，loopback 開發 origin 除外。能 probe 但無 identity 者判 outdated；`unverified` 僅指 probe 之前的舊版 fallback |
| Firefox 裝不了 `.xpi` | Firefox 正式版常駐安裝需 AMO 簽章封包：安裝該擴充套件版本首次發布時的 `wasm-agent-companion-<version>-signed.xpi`。Firefox 封包以 `web-ext build` 產出，與 AMO 簽章同一打包機制，簽章版驗證判 native。未簽章 `.xpi` 只能暫時載入（重啟失效），或在 ESR／Developer／Nightly 關閉簽章要求時安裝 |
| 第一問網路／CORS 錯誤 | 直連被 provider 擋：裝 companion 並把連線方式改 Extension／Userscript；401 是 key 錯誤或無額度 |
| 排程錯誤碼 | `BG_SCHEDULE_PAST` 時間已過（改未來時間）；`BG_SCHEDULE_INVALID_START_AT` 格式需含時區（如 `2026-12-16T09:00:00+08:00`）；`BG_SCHEDULE_INVALID_REPEAT` 間隔 1–525600 分鐘；`BG_SCHEDULE_TOO_FAR` 超過一年；`BG_DISABLED` 先到設定→代理開背景執行；`BG_PROVIDER_CHANGED` provider 已變更，重新授權排程 |
| 提醒沒響 | 瀏覽器完全關閉時不執行；背景開關與通知開關都要開，喚醒時間由瀏覽器決定 |
| 換瀏覽器／清快取後 Vault 不見 | Vault 綁 origin + 瀏覽器；先匯出加密備份再搬。靜態快取清除不刪 Vault，「完整清除本機資料」才刪 |
| Passkey 不能用 | 需要 HTTPS 或 localhost；裝置不支援 PRF 時用僅復原金鑰 Vault |

版本權威來源：`extension/manifest.json`、userscript `@version` 與
`Cargo.toml`；相容組合見 [Wiki 版本表](docs/wiki/README.md)。

## 文件

- [Wiki](docs/wiki/README.md) — 架構、安全、背景、插件、companion、
  部署、限制
- [系統規格](docs/SPEC.md) ·
  [Plugin host 規格](docs/wasm-agent-plugin-host.md) ·
  [背景 ticket](docs/background-tickets.md) ·
  [部署指南](docs/deploy/README.md)

## 授權

[GNU Affero General Public License v3.0](LICENSE)（AGPL-3.0-only）。第三方元件保留其原始授權，聲明與細節見 [NOTICE](NOTICE)。
