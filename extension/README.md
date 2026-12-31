# wasm-agent companion extension

Chrome／Edge（121+）及 Firefox（140+）共用的 MV3 extension，現行版本
**0.7.25**。它為 wasm-agent 提供 provider HTTP 代理（繞過 CORS）、ChatGPT
訂閱登入、瀏覽器分頁控制、插件資源下載（`artifact` 路由）、guest HTTP，
以及關閉 app 分頁後仍可執行的背景工作（custodian 與 ticket 見
[背景工作規格](../docs/background-tickets.md)）。執行環境由套件自帶；
從原始碼安裝前，在 repo 根目錄執行 `sh tools/build-extension.sh` 產生
WASM 資產。

## 暫停與恢復網頁控制

點擴充套件圖示，在「網頁控制」按「暫停控制」。這會阻擋此擴充套件所有前景與背景工作的新開頁、快照與動作。設定保存在本機。按「恢復控制」後必須重新讀取頁面，舊操作不能重送。已經送出的動作無法撤回，暫停不會停止模型、HTTP、其他插件或 Userscript。工作可能已中斷，請檢查結果後再決定是否繼續。

## Popup 封鎖

Agent 控制中的分頁不得開啟 popup／新分頁：agent 不控制該頁，popup
網址可把資料送到陌生網域而不經授權卡。封鎖只作用在受控分頁本身：
主世界守衛只注入受控分頁，攔 `window.open` 與連結／表單的新視窗
target（已知目的地的連結／表單改回原頁執行），受控分頁開出的子分頁
會被關閉。使用者自己開的分頁（包含同網站的其他分頁）不受影響，
agent 放手後受控分頁立即恢復可開新視窗，不需重新整理。原頁導轉與
重新導向不受影響，落地 origin 照既有規則閘門。

## 版本流程

**只要改了 extension 任何出貨檔案，就必須 bump `manifest.json`
版本**（AMO 拒絕同版重傳，舊版使用者也不會收到更新），並重新產生
companion pins（`python3 tools/build-companion-manifest.py`，需在
`extension/runtime/` 存在時執行）後跑 extension 測試。改 userscript
出貨檔案同理 bump `@version` 並重建 bundle。

## Provider 設定

Provider 設定可明確選「Broker 直連」或「Extension 代理（CORS 時使用）」；
既有設定保留直連，不會自動切換。代理模式由 extension 執行 OAuth 固定
路由及 broker 建立的一般 provider HTTP；broker 仍建立請求、驗證身分、
處理 refresh、加密保存憑證。前景的 token 在傳輸期間暫存在 extension
記憶體；已授權的背景工作在 extension IndexedDB 加密保存所需憑證。

Release 附未簽章的 `wasm-agent-companion-<version>.xpi`（供暫時載入）；
擴充套件升版且 repository 設定 AMO secrets 時，CI 另以 `web-ext sign --channel=unlisted`
簽章並附上 `wasm-agent-companion-<version>-signed.xpi`，供正式版 Firefox
常駐安裝（封包以 `web-ext build` 產出，與 AMO 簽章同一機制，
簽章版判 native；見
[部署文件](../docs/deploy/README.md#companion-原生驗證與-release-流程)）。
AMO 拒絕同一版本重複簽章，重新簽章必須先更新版本；不要把舊版套件改名
冒充新版。無法安裝 extension 時，可改用 userscript（現行 1.5.14，前景
功能大致對齊但非全部，見 [userscript README](../userscript/README.md)
與 [Wiki：Companion 對照](../docs/wiki/companions.md)）。

## 使用

Extension 設定頁「分頁控制」區的「啟用瀏覽器操作風險確認」核取方塊
可開關，並可編輯個人資料偵測字詞、交易偵測字詞、交易按鈕精確偵測
字詞及搜尋偵測字詞的正規表示式。按「還原預設」後需按「儲存」；關閉風險確認
不會關閉網域授權及其他存取限制。

1. Chrome：在 `chrome://extensions` 開啟開發人員模式，載入未封裝的
   `extension/` 目錄。更新後按「↻」重新載入，再重新整理 app，新的
   content script 才會載入。
2. Extension ID 可填 `auto`；也可填 Chrome 顯示的 32 字元識別碼。
3. 在 `app/` 執行 `trunk serve`，以 `http://localhost:8080` 開啟 app
   （Passkey RP ID 需要網域名稱）。已有 vault 請沿用原本 origin；
   localhost 與 127.0.0.1 的儲存空間互相獨立。
4. 新 vault 選「ChatGPT 訂閱方案」，Extension ID 填 `auto`，模型先填
   `auto`。若直連失敗，選「Extension 代理」，先儲存 Provider、重新
   解鎖，再查模型或聊天。建立 Passkey／保管復原金鑰後，首次傳送會
   開啟 ChatGPT 授權頁。
5. 已有 vault 可用聊天頁「設定 → 模型供應商」切換 provider；填新 ID，儲存後
   重新解鎖。不改 provider 時 ID／API key 留白會保留原值；切換種類
   必須提供新值。
6. 在 ChatGPT provider 設定中按「載入模型清單」（首次會先開啟 ChatGPT
   授權頁），從可捲動清單點選模型，再選推理強度並按「儲存」。`auto` 依帳號清單順序取
   第一個可顯示模型。推理強度「預設」不傳 effort，其他選項傳
   `reasoning.effort`；可用強度依模型而異，伺服器不支援時會報錯，
   不暗中改設定。
7. 授權撤銷或 refresh 失效時，按「清除 ChatGPT 登入」後再登入。這只
   清除本機 credentials，伺服器端授權仍需從 ChatGPT 管理。

## Firefox 載入

正式版 Firefox 使用 AMO 簽章版 `.xpi` 常駐安裝；封包以
`web-ext build` 產出，與 AMO 簽章同一打包機制，簽章版判 native。
從原始碼或未簽章套件
測試時：

1. Firefox 開啟 `about:debugging#/runtime/this-firefox`。
2. 按「載入暫存附加元件」，選 `extension/manifest.json`。Firefox 使用
   同目錄、同一份程式。
3. 如詢問網站存取權，允許 localhost、auth.openai.com、api.openai.com
   的宣告權限。
4. 以 Firefox 開 `http://localhost:8080`。Chrome 的 vault 不會自動出現在
   Firefox；首次使用需建立 Firefox 的 vault。PRF 不支援時依既有流程
   保管復原金鑰。
5. 選 ChatGPT 訂閱方案，Extension ID 填 `auto` 或 `wasm-agent@local`，
   選 Extension 代理。
6. 加密儲存後授權，進 Provider 設定查模型。更改 transport 後先儲存並
   重新解鎖。

暫存附加元件在 Firefox 重啟後需要重新載入；未簽章套件的常駐安裝僅限
ESR／Developer／Nightly 等允許停用簽章檢查的版本。

判 `unknown`／完整性失敗時，多半是只複製了部分檔案。以完整 release
封包**覆蓋**整個 extension 資料夾（保持同一載入路徑，**不要先刪資料夾
或 `runtime/`**），再重新載入 extension 與 app；app 設定頁的檔案驗證器
會列出不符的檔案。

## 橋樑授權與權限

橋樑授權以**確切 origin（scheme + host + port）**為單位，不以 host 為
單位。預設只允許本機 `http://localhost:8080`、`http://127.0.0.1:8080`。
注意與 userscript 預設不同：userscript 預設另外包含官方 Pages
`https://cw20081.github.io`，extension 預設不含。HTTPS 本身不是授權，
loopback 的其他埠（例如本機其他 dev server）一律不授權。app 在其他
loopback 埠或 HTTPS 網域（含官方 Pages）時，點
extension 圖示開設定頁，在清單加入 app 的完整 origin（例如
`http://localhost:3000` 或 `https://agent.example.com`），儲存後重新
整理 app。每個 origin 一行，含非預設埠；清單存在 extension storage，
只有網站來源，沒有憑證。HTTP 只接受 loopback（localhost／127.0.0.1／
[::1]），清單中的非 loopback HTTP origin 永遠不授權。未授權 origin 連
橋樑時 extension 完全靜默（不回 `connected`、不回錯誤），與未安裝
extension 無法區分，網站無法藉此偵測使用者是否安裝 companion。

**共享 origin 部署風險**：授權粒度是 origin，不是路徑。同 origin 上的
任何頁面都能呼叫橋樑（HTTP 代理、分頁控制、login、背景工作）。把 app
部署在共享 origin（例如 `user.github.io` 下與其他 repo 頁面同 origin、
或多人共用的網域路徑）等於把橋樑授權給該 origin 上的所有頁面；請部署
在專屬 origin（專屬子網域），且切勿把無法控制的 origin 加入清單。本機
同理：8080 埠若被其他本機服務占用並被開啟，該頁面即持有 app 權限。

Extension 需要全站 host 權限（`host_permissions: http://*/*,
https://*/*`，content script 全站注入）：HTTP 代理要代發使用者事後才
決定的任意 provider／artifact／guest-http URL（繞 CORS 是其功能本身），
分頁控制要在任意目標頁 snapshot／action，OAuth callback 監聽需要
webRequest。收窄為 optional 權限或逐站申請會在每次換 provider／開新站
時打斷流程，且 Firefox 的 optional host 權限授權流程會中斷能力探測，
故保留全站權限，改以 origin allowlist 與 sender 驗證（extension id、
top frame、真實分頁、確切 origin）作為橋樑閘門：content script 在非
app origin 上對連線嘗試完全靜默、不建立 runtime.Port，background 在
送出 `connected` 前再驗一次 origin。殘餘風險是 extension 本身被攻破或
供應鏈出事時的影響面，以及目標頁 content script（browser-target）常駐
全站——它只回應 background 的訊息並驗 sender id／owner／origin，頁面
本身無法呼叫它。高權限操作（browser／login／background-job／http 代理）
不在 extension 端另跳確認：確認由 app 的核准卡負責（自動允許模式下僅
陌生網域詢問），extension 端再跳一層會打斷背景工作與既有自動化流程，
且原生 confirm 無法顯示操作脈絡；代價是已授權 origin 上的惡意腳本
（XSS、共享 origin、同埠其他服務）可直接使用橋樑，靠上述 origin 紀律
防範。通訊為 page MessageChannel → content script → runtime.Port；不
依賴 Firefox 不支援的網站 `externally_connectable`。不要同時啟用多個
同名 extension 並使用 auto。

## 持久化與明文邊界

| 資料 | 落地位置 | 格式 |
|---|---|---|
| provider 設定／模型／API key 或 extension routing ID | 現有 localStorage VaultFile | vault 加密 blob |
| ChatGPT access／refresh／ID token、client ID、scope、subject、expiry | OPFS `wasm-agent/providers/chatgpt-plan/credential.enc` | XChaCha20-Poly1305 + credential AAD |
| 穩定 host ID | OPFS `wasm-agent/providers/chatgpt-plan/host.enc` | 同 vault 加密 + 獨立 host AAD |
| 對話與工具訊息 | 原有 OPFS session event log | 加密 segment |
| extension 儲存 | browser.storage.local、session storage、IndexedDB | 來源清單、分頁綁定，及由不可匯出金鑰保護的背景工作／憑證／結果 |

此承諾涵蓋應用程式控制的 provider／對話持久化。瀏覽器 OAuth 導頁、
OpenAI 的登入 cookies、HTTP Headers 與 JS／Rust 執行期記憶體仍會有暫時
明文；無法承諾清除 JS GC、瀏覽器歷史或 OS swap。既有 OPFS／FSA 工作
目錄檔案不是 provider credential store，其明文檔案行為不變。請勿將
credentials 貼入聊天、工作檔案或 devtools。

解密失敗會停止，不覆蓋舊 credential。refresh 輪替先加密提交，再發
推論；同 origin 多分頁由 Web Locks 串行化。若伺服器已輪替 refresh
token 而本地寫入失敗，需要重新登入，不能把可能失效的舊 token 當成
成功保存。

ChatGPT OAuth 請求固定送往官方 auth／API host；一般 API 請求送往設定的
provider endpoint，均使用 `credentials: omit`、`cache: no-store`。不
記錄 OAuth code、callback URL、token 或回應 body。Responses 強制
`store:false`／`stream:true`；stream 失敗、incomplete、未 completed
EOF 都傳回錯誤。

## 多組設定與 API key

每組 provider profile 的 config／key 與名稱保存在加密 vault index；非
default profile 的 OAuth credential／host 放在
`wasm-agent/providers/<id>/chatgpt-plan/`，AAD 也含 id。default 保留
原位置，遷移不會要求原帳號重新登入。

所有一般 API provider 可選擇 extension proxy，包含自訂 HTTPS Base URL
與 loopback HTTP。請求格式和授權標頭由 broker 建立，前景代理僅暫用 API
key／token，並拒絕 redirect 和 cookies。429／5xx 會回傳結構化
status／Retry-After 給 broker，由 broker 在開始串流前決定重試；串流
中斷不自動重送。

裝置碼授權的 token、模型清單與推論使用 companion 固定路由。Callback
登入仍依 provider 設定選擇直連或代理。分頁操作見
[網頁控制](../docs/SPEC.md#網頁控制)。

## 原生驗證與自我完整性

能力探測（`probe`）回報
`identity:{kind,version,buildHash,protocol:1,integrity}`。background 會
逐檔 fetch canonical source 檔案（`runtime.getURL`）計算 SHA-256，與
建置時內嵌的 `companion-identity.js` 清單比對；任一不符
`integrity=false`，app 顯示 unknown 並降級（禁止 background provision、
guest-http、browser click/submit、origin-grants 寫入；app 位於 loopback
開發 origin 時例外放行）。

誠實上限：逐檔自我完整性擋得住檔案被竄改或複製不完整，擋不住改動
hashing 邏輯本身或複製 identity 字串的仿造者。真正的驗證在安裝前：
AMO 簽章（Firefox）、app 設定頁檔案驗證器的 SHA-256 + 大小逐檔比對。
buildHash 只涵蓋 repo 內 canonical source 檔案，不含產生的 `runtime/`
建置產物（`agent_runtime.js`／`.wasm` 每 build bytes 不同；含入會讓
部署版 app 釘選的 hash 與 source tree 直接 Load unpacked 的 extension
永遠對不上）；runtime 檔案仍列在 app manifest 逐檔清單與 package
雜湊，供安裝前驗證器檢查 release 封包每一 byte。能 probe 但無 identity
的舊版 extension 顯示 outdated；unverified 僅指 probe 之前的舊版
fallback。非 native 降級敏感能力，loopback 開發 origin 例外。Release 流程見
[部署文件](../docs/deploy/README.md#companion-原生驗證與-release-流程)。

## 檢查

`node --test extension/tests/*.test.js`，並執行 root workspace tests 與
app wasm check／build。ChatGPT 帳號授權及 refresh 流程需以實際登入
帳號驗證。
