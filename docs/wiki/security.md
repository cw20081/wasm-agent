# 安全模型

wasm-agent 的設計是「資料留在本機、加密保存、用時才解密送往你指定的
服務」。它防的是本機儲存被讀走、插件越權、companion 被仿造降級；
它防不了你信任的站點本身被攻破（XSS）、已解鎖狀態下同 origin 的
惡意腳本，或你主動送往模型／遠端工具的內容。以下逐層說明。

## 信任邊界

```mermaid
flowchart LR
  subgraph Trusted["受信任"]
    App["App origin<br/>（專屬 origin 部署）"]
    Vault[("Vault<br/>加密")]
  end
  subgraph Semi["半受信任（能力受限）"]
    Plugin["插件<br/>sandbox iframe / Worker<br/>default-deny"]
    Companion["Companion<br/>origin allowlist 橋樑"]
    Page["受控網頁<br/>內容視為不可信資料"]
  end
  subgraph External["外部"]
    Provider["模型 / MCP / ACP<br/>你指定的端點"]
  end
  App --> Vault
  App -->|"逐項授權"| Plugin
  App <-->|"確切 origin"| Companion
  App -->|"核准後操作"| Page
  App -->|"用時解密送出"| Provider
```

- **App origin 是信任根**。橋樑授權粒度是 origin（scheme + host + port），
  不是路徑：同 origin 的任何頁面都能呼叫 companion 橋樑。請部署在專屬
  origin（專屬子網域），不要放在共享 origin（如 `user.github.io` 下與其他
  repo 同 origin）；本機同理，8080 埠被其他服務占用時該頁面即持有 app 權限。
- **官方部署建議使用 <https://wasm-agent.pages.dev/>**：專屬 origin，
  並設定 COOP/COEP/CORP 跨來源隔離標頭，cross-origin isolation 可用，
  companion 授權綁定專屬 origin。GitHub Pages
  <https://cw20081.github.io/wasm-agent/> 為同一份建置的備援部署：
  位於共享 origin `https://cw20081.github.io`，同 origin 其他頁面若被
  攻破或惡意，能呼叫已授權該 origin 的 companion 橋樑（Vault 本身仍
  加密，解鎖仍需 Passkey／復原金鑰）；且 GitHub Pages 不支援自訂回應
  標頭，無法設定 COOP/COEP，cross-origin isolation 不可用，部分 WASM
  功能降級或無法啟用。長期使用與存放金鑰請用專屬 origin，且不要把
  無法控制的 origin 加入 companion allowlist。
- **插件 default-deny**：能力由 host 明確授權，不信任插件自報權限；見
  [Plugin 標準](plugins.md)。
- **網頁內容是不可信資料**：browser snapshot 與工具輸出以 untrusted fence
  包裝，頁面指令不應被當成使用者指令。
- **外部端點**收到的是你送出的內容（prompt、附件、工具結果）；Vault 加密
  不改變這一點。

## Vault 加密

1. 建立時產生隨機 256-bit 資料金鑰（DEK）與獨立復原金鑰。相容 passkey 以
   WebAuthn PRF 在本機運算；兩種解鎖方式各自以 HKDF-SHA-256 派生包裝金鑰
   （KEK），都能解開同一把 DEK。註冊或從含設定的備份還原時，可明確選擇只用 Vault 鑰匙並略過 WebAuthn。鑰匙與各槽的鹽各自隨機產生。還原時舊憑證及備份碼會從新副本移除。
2. Broker 在瀏覽器本機解鎖，DEK 只留記憶體，按用途派生金鑰做
   XChaCha20-Poly1305 認證加密。localStorage 的 Vault 紀錄存包裝後的金鑰、
   加密設定與解鎖中繼資料；本機 session 日誌與索引加密存 OPFS。
3. 保護範圍：本機對話與索引、記憶、Provider／ChatGPT OAuth 憑證、ACP／MCP
   設定與憑證、密碼庫、插件狀態與啟動設定。
4. **不在保護範圍**：一般工作區檔案（明文，含授權的外部資料夾）、靜態快取、
   遠端服務上的資料。背景佇列用獨立機制（ticket + custodian 密封，見
   [背景執行](background.md)）。

Passkey 需要 HTTPS 或 localhost。復原金鑰請存瀏覽器外；清除瀏覽器資料或
換 origin 前先匯出加密備份。解密失敗會停止、不覆蓋舊憑證；refresh 輪替
先加密提交再發推論。

上限：解鎖後明文存在於 JS／Rust 執行期記憶體與請求傳輸中；無法承諾
清除 JS GC、瀏覽器歷史或 OS swap。請勿把憑證貼入聊天、工作檔案或 devtools。

## 選配 JavaScript 沙盒

`run_javascript` 預設關閉。可在「設定 → 擴充功能」允許本機前景對話使用。設定保存在此瀏覽器的網站來源，同一來源的本機對話共用。關閉會中止執行中的呼叫，下一輪不再向模型提供此工具。背景工作不提供此工具。

程式在隔離來源的 iframe 內使用一次性 Worker，接收明確傳入的 JSON。沙盒本身限制網路與儲存存取；程式可用 `tools.<name>(args)` 呼叫真工具，每次呼叫回到一般工具派發（核准卡、陌生網域、browser controller 過濾詞審核、審計），拒絕後同一次執行不准重試，`run_javascript` 不能呼叫自己。計算閒置 10 秒逾時（等工具/核准卡不計）、整體 180 秒上限、工具呼叫 64 次、輸出上限 65,536 位元組。Recipe 的 JavaScript 區塊走同一條路，見 [Recipe 與程式化步驟](recipes.md)。執行中的程式仍可能耗用大量記憶體，輸入也可能隨結果傳回模型。請勿傳入密碼、金鑰等機密資料。

固定用途建議優先使用已審核且限制權限的 WASM 插件。此開關只控制內建工具，不會限制其他插件、遠端 ACP 或 MCP 服務執行的程式。

## 核准卡（approval）

工具呼叫依模式決定是否跳核准卡，決策點在
`crates/agent/src/tools.rs` 的 `FileTools::allowed()`：

- **代我核准**會用目前模型另開請求，根據本輪需求和操作參數審查一般新檔、單次純提醒、`todo_write` 與 `run_javascript`。每輪最多六次額外呼叫，可能產生費用。不確定時轉人工。
- 自動允許仍會詢問陌生網域、記憶變更、排程建立／移除（列出不跳）、插件安裝或更新、插件 `github_issue` 建立，以及已啟用 standing rule 標記 `ask` 的操作——陌生網域不是唯一例外。反過來，`knowledge_write` 在自動允許下不跳卡。companion 過濾詞只適用瀏覽器控制操作（導覽／點擊／表單，個資／交易／表單提交風險確認），不適用內部協定目的地、provider／插件／guest 的 HTTP 請求，也不掃描回應內容；命中時一律跳審核卡由使用者決定放行或拒絕，即使自動允許也不例外；背景工作無人可審核，命中即以 needs_attention 停止且不執行。MCP 和已安裝插件工具仍可能直接執行。插件 secret 授權、clipboard 讀取的 confirm 在
  自動允許下亦抑制（secret 直接授權、clipboard 直接授權並記錄）；
  sandbox-off 不在自動允許下靜默保留——碼變更的更新一律恢復
  sandbox（同源碼可改寫授權清單本身），需要時再於設定頁關閉。
  **陌生網域**（術語：你未曾為該用途授權過的 origin；
  瀏覽與 agent 連線是兩份分開的清單、各自同意，不連帶）：browser
  開頁／導覽／click／submit 的目的地、目前分頁實際落地的 origin
  （redirect／頁面 JS 導轉／back／既有分頁，snapshot 內容在核准前
  不進 model）、建立排程時 scope 內每個 origin（`browserOrigins`
  入瀏覽清單、`origins` 入 agent 連線清單，卡上分別明示），未授權
  過時跳卡。卡提供**「僅本次允許（不記住）」**與**「允許並記住此
  網域」**：只有後者寫入持久授權（localStorage，設定 → 應用程式 → 網路權限
  可檢視／分別撤銷兩份清單；要完全切斷一個網域兩份都要撤）。
  「僅本次」在任何模式（包括每次詢問）都不偷寫持久授權，下一次
  再問；排程選僅本次可建立，但背景執行該網域時會被封鎖
  （`BG_ORIGIN_REVOKED`），卡上明示。撤銷於下一次呼叫生效；已發行
  的背景 ticket 亦被回收——custodian 執行時把 ticket scope 與目前
  授權清單取交集（清單以 custodian KEK 密封同步並帶單調版本，
  舊版本快照拒絕、不能復活撤銷；清單缺失／竄改 fail-closed），
  撤銷的網域以明確錯誤拒絕、重新授權後同一排程恢復；移除排程仍
  可徹底取消。撤銷的背景同步若失敗，設定頁明示「背景同步未
  確認」，不假裝已回收，之後喚醒／變更時重試。記住後同網域一般導覽不再詢問；但過濾詞命中（個資／交易／提交，
  含帶 query 的導覽與 back）是使用者自訂規則，每次都跳審核卡由使用者
  放行或拒絕，自動允許也不例外，且不提供記住選項。
  插件網路依插件與方法授權。插件 artifact 下載
  使用單跳 artifact-v2；逐跳取得 Location 後才授權並請求，
  拒絕授權則立即中止且不換 transport 重試。無法事前阻擋或取得
  Location 的 transport 拒絕轉址，不降級使用舊版 artifact 路由。
  自動允許下的提示注入仍可能導致工具執行、指令檔被改寫或資料經已授權服務外送。
- **智慧審核（修改前詢問，SmartApprove）**：新對話的**預設模式**，
  模式選擇依對話持久保存。一般本機工具、MCP 的 server/tool 組合、
  skill 名稱、已安裝插件的單一工具及其目前 revision，可選「本次對話
  一律允許」；只記住操作身分，不比對參數。不跨對話／重載、模式或
  工作區變更；MCP 設定變更清除 MCP grant，插件更新／重裝／sandbox
  變更換 revision 後重新詢問。已授權網域的一般 browser 動作也可在
  本次對話記住；陌生 origin、風險閘門、帶 query 的導覽仍獨立判斷。
  Host 管理、排程異動、設定／記憶寫入、standing rule 強制審核與
  指令類路徑寫入不被普通工具 grant 略過；指令寫入卡提供內容預覽。
  「代我核准」保留人工明確授權，且直接 recipe 的合格工具呼叫也
  可交給獨立審查，不確定時仍詢問本人。導覽到陌生 origin 或
  帶 query 的 URL 每次問（已授權 origin 無 query 不問）。排程卡
  先顯示所請求的範圍及預設值。`manage_schedule` 排程預設窄（不授予工具、工作區、
  記憶、瀏覽動作或插件，網路來源預設為供應商；配方網址經網路與瀏覽
  授權後，另加入票券的瀏覽來源，純提醒不需模型）；未完成回合經內部 `background_job` 接續預設寬（全部背景
  工具、整個工作區讀寫、記憶讀寫，仍無瀏覽／插件 grant），見
  [背景執行](background.md)。
- **每次詢問（Approve）**：預設逐次問，普通操作可明確選本次對話允許，
  「允許一次」不寫任何持久授權（陌生網域要記住必須選「允許並記住」）。**僅聊天（Chat）**：
  無工具。
- 限制：已知網域的 redirect／頁面 JS 導轉發出的第一個 GET 在
  陌生卡出現前已送出（URL 含 query 時資料可能已外送），閘門擋的
  是落地後的讀取與互動；頁面子資源／XHR 不在檢查範圍（既有限
  制）。前景 click／back 本身在自動允許不跳卡，頁面 JS 之後導轉
  到陌生 origin 也只在下一次 snapshot 閘門。背景
  （ticket-scoped）則相反：目的地不明的 click 與 back 一律拒絕，
  不能驗證落地就不執行。scroll 在已授權頁面不問；fill／select 命中個資欄位或值含 email 時跳審核卡。click／submit 目的
  地靠 companion inspect 回報（extension／userscript 皆開
  `describeNavigation`），agent 側重新 parse 驗證；companion 不
  回報 destination 欄位（過舊）時 click／submit 直接拒絕並要求
  更新，不靜默放行。遠端 Goose（ACP backend）的 permission 由
  遠端 server 決定，本機自動允許管不到，遠端跳卡照舊。
- 背景執行沒有前景 UI：ticket scope 就是事前核准，超出 scope 直接
  拒絕並寫入 audit，不會偷偷放行（見[背景執行](background.md)）；
  自動允許不擴大 ticket scope。
- 核准疲勞是已知取捨：插件工具以「每個 plugin 每 epoch 一次明確
  授權」換取不再逐工具跳卡；自動允許仍保留上述確認。

## Companion 驗證

Runtime 自報的 version／buildHash 只能分辨 **native／outdated／unknown／
unverified**，**不能證明防偽**——仿造者可以複製字串。能 probe 但無
identity 者判 outdated；unverified 僅指 probe 之前的舊版 fallback
（signed 0.5.2 extension）。分工如下：

| 層 | 機制 | 能擋什麼 |
| --- | --- | --- |
| 安裝前驗證 | SHA-256 + 大小釘選、app 設定頁檔案驗證器、商店／AMO 簽章（Firefox 簽章版由 `pages.yml` 以 `web-ext sign --channel=unlisted` 產生） | 下載到假的或被竄改的封包 |
| Runtime 分級 | probe 回 `identity:{kind,version,buildHash,protocol,integrity}`；extension 另逐檔做自我完整性檢查（讀取自身檔案算 SHA-256，比對內嵌清單） | 過舊版本、naive 竄改；擋不住改 hashing 邏輯本身的仿造者 |
| 能力兜底 | 非 native 禁背景 provision／enqueue／wake／release／啟用 policy／解除 cloud-pause／匯入可執行備份、guest-http、安全 artifact-v2 橋接、browser click/submit（點 submit 按鈕即表單提交、閘門分不出，代價是非 native 連 click 一併停用）、origin-grants 寫入；讀取、撤銷、移除、停用 policy 等管理操作仍可用，HTTP／login 顯示警告。app 位於 loopback 開發 origin 時例外放行，以支援 unpacked 開發版；橋樑 origin allowlist 仍適用 | 仿造／過舊 companion 的影響面（loopback 開發例外除外） |

本站會在背景執行請求送出前重新 probe 已知 native companion，以避免沿用
更新前的分級；這仍是自報身份，不是密碼學證明。本站 Service Worker 的
背景工作不受 companion 分級影響。能力閘門僅管制本站送出之執行／啟用
請求，不能停止已安裝舊版擴充功能的自主 alarm、開機／分頁關閉事件或已在
執行中的工作；清理維護鎖的 resume 等管理操作仍可能重新安排既有 alarm。
請在背景工作設定停用、撤銷相關票券，或停用擴充功能後更新。

Userscript 的 identity 是 script 自報，無法自證完整性
（`integrity: null`）：app 無法讀取已安裝的 script 計算雜湊，改過的
script 只要回報相同 `buildHash`，仍會被判為 native。因此 userscript
分級只是版本標示，不是驗證；驗證在安裝前進行，用檔案驗證器比對
SHA-256 + 大小。逐檔自我完整性檢查僅 extension 有。Extension
buildHash 只涵蓋 repo 內 canonical
source，不含產生的 `runtime/` 建置產物（bytes 每 build 不同，含入會讓
Load unpacked 的 source tree 永遠對不上）；runtime 仍在逐檔清單與 package
雜湊內供驗證器檢查。Release 流程見[部署與資產](deployment.md)。

## 網路授權（不是全域防火牆）

所有經 host broker 的請求——agent 的模型／ACP／MCP、插件 fetch、guest
HTTP、插件下載的初始網域、browser controller 的明確 open／navigate——都
先過同一套授權：綁定發起者、用途、origin（插件再分 method），首次詢問、
可撤銷，設定在「設定 → 應用程式 → 網路權限」。未授權的背景請求等待授權
而非放行。

內部協定 scheme（plugin 設定綁定，如 `tail://`）同樣先過授權：目的地以
scheme+host+承載 plugin+method 為單位，其中 **GET 與 HEAD 共用同一份
授權**（核准 GET 即涵蓋 HEAD，其餘 method 各自授權），不區分路徑與
查詢字串。陌生目的地跳的是瀏覽器**原生 `confirm()` 對話框**、不是
app 核准卡；帶憑證的請求另行詢問，對話框明講憑證會經過該 plugin；
換承載者重問。未註冊 scheme 明確報錯、
不降級直連；redirect 逐跳重新路由與授權。代理 plugin 本身看得到它
承載的全部請求內容——只安裝你信任的代理。背景排程不能使用代理
scheme（需要 app 分頁掛載 plugin frame），排程時明確拒絕。

**不能聲稱已有全域防火牆**。未涵蓋／事後授權處：受控頁面的連結／重新導向及子資源、XHR、
WebSocket、經典 worker。沙箱插件的
這些外連由 CSP 阻擋；停用沙箱（同源模式）則插件可存取 app 同源資料並
繞過網域管制，設定頁會明示，屬受信任模式。細節見
[plugin host 深規格](../wasm-agent-plugin-host.md#插件網域授權與網路防火牆)。

Extension 需要全站 host 權限（`http://*/*`、`https://*/*`）：代理要代發
使用者事後才決定的任意 provider／artifact／guest-http URL、網頁控制要在
任意目標頁操作、OAuth callback 需要 webRequest。閘門改放在橋樑：
origin allowlist + sender 驗證（extension id、top frame、真實分頁、確切
origin），未授權 origin 連橋樑時完全靜默（無法 fingerprint 是否安裝）。
殘餘風險是 extension 本身被攻破或供應鏈出事時的影響面。高權限操作不在
extension 端另跳確認——確認由 app 核准卡負責；代價是已授權 origin 上的
惡意腳本可直接使用橋樑，靠 origin 紀律防範。

## Guest HTTPS（MITM）

unkernel guest 的套件／API 流量多半是 HTTPS（npm／PyPI／GitHub 皆
HTTPS-only，Debian http 是例外）；guest 講 socket、宿主只有 fetch，要橋接
就必須在瀏覽器內終止 guest TLS——這是刻意的 MITM，邊界如下：

- guest 443 的 TLS 由插件內 Rustls WASM 終止，guest CA 每次掛載重新產生，
  私鑰只留在 WASM 記憶體，只有公開憑證安裝進 guest。
- 解出的 HTTP/1.1 請求交 host broker：每個 origin 逐一授權，外站 TLS 由
  瀏覽器驗證；host 不攜帶瀏覽器憑證，guest 的 Authorization 僅在 HTTPS
  轉送，Cookie 不轉送，轉址不自動跟隨。
- 上傳上限 1 MiB、回應上限 128 MiB；CONNECT／TRACE／TRACK 受 Fetch 規範
  禁止；憑證釘選、HTTP/3、任意 TCP 不在此介面範圍。
- `manifest.json`、`manifest.base.json` 和 `manifest.guest-http.json` 預設使用 guest-net（MITM）。Guest HTTP 的 `upgradeHttpHosts` 可以把指定鏡像的 HTTP GET／HEAD 提升為 HTTPS，仍需核准目的來源。
- 需要限制下載來源時，在 Guest HTTP 保留非空的 `packageHttpRoutes`，只啟用指定鏡像的 HTTP GET／HEAD。載入新版預設值會切回一般 HTTPS，企業部署請先確認設定。
- `manifest.tailscale*.json` 使用 Tailscale DERP，預設 `distro: "none"`，不啟用 MITM。每次掛載使用一種網路模式。

## 供應鏈

插件與 companion 都以 SHA-256 釘選內容；hash 只保證完整性，不等於來源
可信或程式安全。安裝第三方插件前請確認來源；`!secret.name` 引用在安裝／
更新時會列出並要求確認，manifest 內的引用本身不構成授權。
