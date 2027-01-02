# wasm-agent userscript

現行版本 **1.5.14**，為無法安裝 extension 的環境（尤其 iPad／iPhone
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

Safari 上的 Userscripts 若提供 `GM.openInTab`，會依照設定開啟前景或背景
分頁。其他管理器預設要求瀏覽器開啟彈出視窗。若瀏覽器封鎖彈窗，需要
允許 app 的彈出視窗。每個 session 重用目標分頁，並在配對成功後顯示藍色外框。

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
以及共用的 DOM driver `../extension/browser-page.js`（建置時併入
bundle，改它等於改 userscript 出貨內容，須 bump `@version` 並重建）；
`wasm-agent.user.js` 為建置產物；
`python3 tools/build-userscript.py --check` 驗證 bundle 與來源一致。

## Safari 相容性

ACP、MCP 串流會先透過 `responseURL` 或 `finalUrl` 核對目的地。配對時，系統為 `GM.getTab` 和 `GM.saveTab` 各保留八秒。若管理器缺少分頁儲存 API、未回應或缺少目標網站權限，跨站後可能需要重新配對。

### 在實際 iPad 上跑控制器驗收

以下指令產生三份靜態網頁，可放到你控制的三個不同 HTTPS origin 的根目錄。請把範例網址換成實際網址。

```sh
node tools/userscript-parity-e2e.cjs --export-device /tmp/ipad-fixture \
  https://app-test.example.org https://target-a.example.org https://target-b.example.org
```

依序將 `app`、`target-a`、`target-b` 目錄發佈到對應的 origin。在 iPad 啟用 App Store 的 Userscripts，安裝與本次建置相同的 `wasm-agent.user.js`，並允許擴充功能在這三個網站執行。加上 `#wasm-agent-userscript-config` 開啟驗收頁，將驗收頁的 origin 加到 app origins。若已限制 target origins，請加入兩個測試目標。重新開啟驗收頁並點「開始三輪測試」。

頁面會核對 Userscript 版本、配對結果、跨站後的目標內容、表單與返回、選單、捲動、過期快照、取消與鎖定後重新配對。第一輪會提示切到其他 App 再返回，以及手動關閉目標分頁。完成或遇到錯誤後可下載 JSON 結果，報告留在裝置上。這項測試直接走 Userscripts 的訊息橋接，正式 app 中由模型發出工具呼叫的流程仍需另外驗收。
