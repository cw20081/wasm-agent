# wasm-agent userscript

1. 在 userscript 管理器安裝 `wasm-agent.user.js`。預設只接受 `http://localhost:8080` 與 `http://127.0.0.1:8080`；部署到其他網址時，用腳本選單指令「wasm-agent: set app origins」設定完整的可信任 HTTPS origin（含必要的 port）；設定存 GM 儲存，不要編輯檔案（官方檔內容固定，才能 hash 驗證）。管理器需允許腳本在該網站執行以及對供應商網域的跨來源請求。
   插件資源下載需要支援 `artifact` 路由的版本（目前為 1.4.0）；舊版可能能登入和推論，但不支援二進位插件下載。更新後請重新整理 app。
2. 重新整理 wasm-agent，進入 provider 設定，選擇 **Userscript**；一般 API provider 輸入 API key，ChatGPT-plan 可選 OAuth callback 或裝置碼。儲存並重新解鎖。
3. 首次查詢模型或傳送訊息會啟動授權。callback 流程開啟授權頁後，將 loopback 錯誤頁網址列的完整網址貼回 app 的 callback 欄位；裝置碼流程則在授權頁輸入畫面顯示的代碼。
4. 已登入的 ChatGPT 憑證會繼續使用。要換成另一種登入方式，先在設定中清除 ChatGPT 登入，再儲存設定、重新解鎖及登入。

OAuth/API 代理不使用 GM 儲存；access token 和 refresh token 由 WASM broker 以 vault 金鑰加密後保存。登入與請求期間，腳本管理器及瀏覽器記憶體仍會暫時處理明文。管理器需支援 `GM_xmlhttpRequest`、`onprogress`、取消，以及不跟隨轉址的 `redirect: 'error'`；不同管理器的實際支援情況必須在目標裝置驗證。只有信任的 origin 應加入白名單，同源頁面程式碼能呼叫此代理。實機使用前請確認管理器遵守 redirect 選項，否則有將請求資料送到轉址目的地的風險。

直連選項讓推論 HTTP 由 broker 直接送出；ChatGPT 授權仍需要 extension 提供登入互動。使用 userscript 進行授權與代理時，請選 Userscript。

分頁操作請見 [分頁控制與畫面回傳](../docs/SPEC.md#網頁控制)。此功能另外使用加密的 GM 信箱。

瀏覽器控制一般模式會要求瀏覽器建立 900×720 的彈出視窗；若被封鎖，請在瀏覽器允許此 app 的彈出視窗，再重試。分頁控制的每個 session 會重用同一個視窗，目標連線後立即顯示藍色外框。背景選項會嘗試把焦點還給 app；焦點及行動裝置是否使用真正的小視窗由瀏覽器決定。

無痕選項透過腳本管理器的 `GM_openInTab({incognito:true, active:...})` 要求無痕**分頁**，不保證是小視窗。管理器必須支援該選項，且需允許其在無痕視窗執行；部分管理器可能忽略選項或隔離 GM 儲存而無法配對。執行前請自行確認視窗確實為無痕模式；如果不支援，請使用有無痕權限的 extension。

重新安裝建置後的 `wasm-agent.user.js`，並重新整理 app 與被控制的網站。來源檔已重建回 repo（`provider-source.js`、`browser-pairing.js`、`locales/*.json`）；`python3 tools/build-userscript.py --check` 驗證 bundle 與來源一致。

### 配對與重複視窗

目前預設允許 HTTPS 目標跨主機重新導向時使用配對票證。目標需符合 targetOrigins 的限制，並保留 URL fragment，且 userscript 必須能在目的頁執行並讀取相同的 GM 儲存。若只允許相同主機及其 www 形式，可將腳本開頭的 allowCrossHostRedirects 設為 false。

Safari 的 Userscripts 管理器使用較長的配對等待時間，並使用已測試的 window.open 流程。一般小視窗的焦點及行動裝置顯示方式由瀏覽器決定。Safari Userscripts 的無痕選項會回報不支援。更新腳本後請重新整理 app 和受控網頁，應用程式會自動偵測並顯示可用的 Userscript 選項。

在管理器回報為 AdGuard 的情況下，無痕選項目前直接回報不支援，避免把一般頁誤當成無痕頁；請在 Browser controller 選擇 Userscript 時關閉無痕，再測試一般小視窗。這個偵測需要管理器提供 `GM_info.scriptHandler`；未知管理器仍需自行確認其無痕行為。

## 原生驗證（1.4.0 起）

`@downloadURL`/`@updateURL` 已釘官方 repo raw HTTPS（push 後才生效），管理器
可自動更新。Probe 回 `identity:{kind,version,buildHash,protocol:1,integrity:null}`
——userscript 無法自證完整性，`integrity` 明示 null；真驗證是安裝前在 app
設定頁用檔案驗證器比對 SHA-256 + 大小。舊版手改過 allowedOrigins/
targetOrigins 的檔案，驗證器會遮罩該行比對並明示自訂 origin（過渡期）；
新版請改用選單指令設定 origin。1.3.4 以前無 identity，app 顯示 outdated
並降級敏感能力。Release 流程見 [部署文件](../docs/deploy/README.md#companion-原生驗證與-release-流程)。
