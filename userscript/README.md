# wasm-agent userscript

現行版本 **1.5.7**，為無法安裝 extension 的環境（尤其 iPad／iPhone
Safari）提供 provider／OAuth 代理、插件資源下載（`artifact` 路由）、
guest HTTP 與瀏覽器控制。與 extension 的完整對照見
[Wiki：Companion 對照](../docs/wiki/companions.md)。

## 安裝與設定

1. 先裝 userscript 管理器：桌面用
   [Tampermonkey](https://www.tampermonkey.net/) 或
   [Violentmonkey](https://violentmonkey.github.io/)；iPad／iPhone Safari
   用 [Userscripts app](https://apps.apple.com/us/app/userscripts/id1463298887)
   （第三方 app；iPad 實機尚未驗證，此路徑為實驗性）。再在管理器安裝
   `wasm-agent.user.js`。預設接受 `https://cw20081.github.io`、本機 `http://localhost:8080` 與
   `http://127.0.0.1:8080`；部署到其他網址時，用選單指令「wasm-agent: set app
   origins」設定完整的可信任 HTTPS origin（含必要的 port）；管理器無
   選單時，在 app 網址後加 `#wasm-agent-userscript-config` 於 prompt
   輸入。HTTPS 本身不是授權，否則任何網站都能用你的憑證呼叫代理。
   已儲存的自訂清單會覆蓋預設清單，請自行加入上述 Pages origin。設定存於 GM 儲存：安裝前以設定頁檔案驗證器核對
   官方檔，app 無法偵測安裝後的修改（見 Wiki 安全模型）。管理器需
   允許腳本在該網站執行以及對供應商網域的跨來源請求。
2. 重新整理 wasm-agent，進入 provider 設定，選擇 **Userscript**；一般
   API provider 輸入 API key，ChatGPT-plan 可選 OAuth callback 或裝置碼。
   儲存並重新解鎖。
3. 首次查詢模型或傳送訊息會啟動授權。callback 流程開啟授權頁後，將
   loopback 錯誤頁網址列的完整網址貼回 app 的 callback 欄位；裝置碼
   流程則在授權頁輸入畫面顯示的代碼。
4. 已登入的 ChatGPT 憑證會繼續使用。要換成另一種登入方式，先在設定中
   清除 ChatGPT 登入，再儲存設定、重新解鎖及登入。

更新腳本後請重新整理 app 與被控制的網站，app 會自動偵測並顯示可用的
Userscript 選項。舊版腳本可能缺少 `artifact`／`guest-http` 路由或
identity，app 會顯示 outdated 並降級敏感能力；請更新至現行版。

OAuth／API 代理不使用 GM 儲存；access token 和 refresh token 由 WASM
broker 以 vault 金鑰加密後保存。登入與請求期間，腳本管理器及瀏覽器
記憶體仍會暫時處理明文。管理器需支援
`GM_xmlhttpRequest`／`GM.xmlHttpRequest`、`onprogress` 與取消。
`redirect: 'error'` 與 `anonymous` 是盡力而為：Safari 的 Userscripts
會忽略這兩個選項並跟隨轉址，腳本只能在事後以 final URL 偵測並拒絕
結果（轉址請求本身已送出）；extension 則在跟隨前拒絕。不同管理器的
實際支援情況必須在目標裝置驗證。只有信任的 origin 應加入白名單，同源
頁面程式碼能呼叫此代理。實機使用前請確認管理器遵守 redirect 選項，
否則有將請求資料送到轉址目的地的風險。

Guest HTTP（例如 unkernel 網路代理）只在能確認支援拒絕轉址的
Tampermonkey 4.19.6180 以上版本啟用；Safari Userscripts 和其他未確認的
管理器會回報不支援，請改用 extension。一般 provider、OAuth 和下載路徑
仍受上段所述管理器轉址限制影響。

直連選項讓推論 HTTP 由 broker 直接送出；ChatGPT 授權仍需要 extension
提供登入互動。使用 userscript 進行授權與代理時，請選 Userscript。

## 瀏覽器控制

分頁操作見 [網頁控制](../docs/SPEC.md#網頁控制)；此功能另外使用加密的
GM 信箱，目標限 HTTPS（extension 另允許 HTTP）。

一般模式會要求瀏覽器建立 900×720 的彈出視窗；若被封鎖，請在瀏覽器
允許此 app 的彈出視窗，再重試。每個 session 重用同一個視窗，目標連線
後立即顯示藍色外框。背景選項會嘗試把焦點還給 app；焦點及行動裝置
是否使用真正的小視窗由瀏覽器決定。

無痕選項透過 `GM_openInTab({incognito:true, active:...})` 要求無痕
**分頁**，不保證是小視窗。管理器必須支援該選項，且需允許其在無痕視窗
執行；部分管理器可能忽略選項或隔離 GM 儲存而無法配對。Safari
Userscripts 與 AdGuard 管理器直接回報不支援無痕（偵測依
`GM_info.scriptHandler`），避免把一般頁誤當成無痕頁；未知管理器仍需
自行確認視窗確實為無痕模式，不支援時請使用有無痕權限的 extension。

### 配對與重新導向

目標跨主機重新導向時可使用配對票證，前提是目標符合 targetOrigins
限制（預設不限，僅 HTTPS）、保留 URL fragment，且 userscript 能在目的
頁執行並讀取相同的 GM 儲存。targetOrigins 可用選單指令或
`#wasm-agent-userscript-config` 設定。Safari 的 Userscripts 管理器使用
較長的配對等待時間與其 window.open 流程。

## 原生驗證

`@downloadURL`／`@updateURL` 指向官方 repo 的 raw HTTPS，管理器可自動
更新。能力探測回報
`identity:{kind,version,buildHash,protocol:1,integrity:null}`。

**identity 是腳本自報的，userscript 無法自我證明完整性**（`integrity`
明示 null）：改過的 script 只要保留 version／buildHash 常數，仍會被
app 判為 native，app 無法分辨。因此不要編輯腳本檔案，origin 設定一律
走 GM 儲存（見上）。真正的驗證在安裝前：於 app 設定頁用檔案驗證器
比對 SHA-256 + 大小（比對時遮罩 origin 預設行，並明示檔案內含自訂
origin），並確認來源為官方 repo。無 identity 的舊版顯示 outdated 並
降級敏感能力。Release 流程見
[部署文件](../docs/deploy/README.md#companion-原生驗證與-release-流程)。

若要關閉瀏覽器操作風險確認，可自行將腳本中的 `browserRiskEnabled`
設為 `false`；此修改會使檔案與官方完整性雜湊不同。關閉後仍需遵守網域授權。

## 與 extension 的平台落差

Userscript 沒有 extension 的背景執行環境，以下能力在平台上做不到，app
會誠實降級而不是假裝支援：tab 關閉後背景執行（tier A custodian、HMAC
ticket、密封 secret、alarms 喚醒）、背景插件 host（headless／view／
canvas 插件在隱藏頁執行）、系統通知、OAuth callback 自動攔截（需手動
貼 callback 或用裝置碼）、列舉既有分頁、真正的無痕視窗保證、自我
完整性驗證（`integrity:null`）。主要前景功能（provider／OAuth 代理、
artifact 下載、guest HTTP、瀏覽器控制 open／snapshot／action）與
extension 對齊，但轉址只能事後偵測、callback 需手動貼、瀏覽器控制
目標限 HTTPS。背景工作在 userscript 環境走 app 分頁／PWA tier，分頁
需保持開啟。

## 開發

來源檔為 `provider-source.js`、`browser-pairing.js`、`locales/*.json`，
`wasm-agent.user.js` 為建置產物；
`python3 tools/build-userscript.py --check` 驗證 bundle 與來源一致。

## WebKit 與平板回歸測試

1.5.6 修正 Userscripts 使用 `responseURL` 時，ACP 與 MCP 誤報轉址的問題。若進度事件只帶傳輸量，代理會等到可核對網址後再傳送內容。請搭配同一次建置的 app，讓內建的驗證清單能辨識新腳本。

在專案根目錄執行以下測試。完整應用程式測試需要先建置 app，並備妥 Rust 相依套件、Playwright、AJV 8 及 ACP SDK 2.15。

```sh
(cd app && trunk build --public-url ./)
export WEBKIT_BROWSER=/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser
xvfb-run -a node tools/tests/userscript-webkit.cjs
ACP_SCHEMA=1 xvfb-run -a -s '-screen 0 1024x768x24' node tools/acp-settings-browser-smoke.cjs
unset WEBKIT_BROWSER
IPAD=1 ACP_SCHEMA=1 node tools/acp-settings-browser-smoke.cjs
IPAD=1 ACP_SCHEMA=1 ACP_MATRIX=1 node tools/acp-settings-browser-smoke.cjs
```

WebKitGTK 使用正式腳本搭配模擬的 GM API，涵蓋網址核對、串流、首次啟動時的金鑰輸入及遠端對話。IPAD 模式在 Chromium 啟用觸控，測試點選代理、送出與授權。兩者都無法驗證 Safari 擴充功能的實際注入、網站權限、分頁暫停或 iPadOS 軟體鍵盤。

### Browser Controller 多輪測試

1.5.7 調整 Safari Userscripts 的分頁讀寫等待時間。管理器剛喚醒時，若只等兩秒就退回 sessionStorage，第一頁仍能操作，但網頁自行跨站導覽後讀不到上一個來源的配對資料。現在 GM.getTab 和 GM.saveTab 各有八秒完成時間。若管理器缺少這些 API、持續無回應或不允許目標站點，跨站操作仍可能失敗。

```sh
WEBKIT_BROWSER=/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser xvfb-run -a node tools/userscript-parity-e2e.cjs
FIREFOX=/path/to/firefox-esr node tools/userscript-parity-e2e.cjs
MODE=config FIREFOX=/path/to/firefox-esr node tools/userscript-parity-e2e.cjs
```

兩種測試都在同一個 app 分頁執行三次開啟與結束，每次切換兩個 turn，檢查輸入值、過期快照、前一個 turn 延遲結束、JavaScript 跨站導覽、帶配對資料的導覽、分頁重用、取消後重試和 session 隔離。WebKitGTK 以本機測試伺服器模擬 GM 儲存，Firefox ESR 用測試擴充功能在隔離環境注入腳本，依瀏覽器分頁 ID 管理資料。兩者均使用臨時測試憑證和迴圈位址，未載入 iPadOS 的 Userscripts 擴充功能。
