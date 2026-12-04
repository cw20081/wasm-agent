# ChatGPT-plan provider extension

Chrome/Edge（121+）及 Firefox（140+）共用的 MV3 extension。此目錄取代 `tools/chatgpt-plan-spike`。
執行環境由套件自帶。從原始碼安裝前，在 repo 根目錄執行 `sh tools/build-extension.sh` 產生 WASM 資產。

Provider 設定可明確選「Broker 直連」或「Extension 代理（CORS 時使用）」。舊設定保留直連，
不會自動切換。代理模式由 extension 執行 OAuth 固定路由及 broker 建立的一般 provider HTTP；broker 仍建立請求、驗證身分、處理 refresh、加密保存憑證。
前景的 Token 在傳輸期間暫存在 extension 記憶體。已授權的背景工作會在 extension IndexedDB 加密保存工作所需憑證。

0.6.0 起提供 `probe` 能力握手。新版 App 也會用 0.5.2 支援的 capabilities 偵測前景代理和 Browser Controller。更新 extension 後請重新整理 App。
插件二進位資源代理需要包含 `artifact` 路由的 companion，專案內已簽章的 Firefox 0.7.1 不包含此功能。現行原始碼版本 0.7.4 支援該路由；Firefox 正式版與 Android 安裝一般需要相容的已簽章套件，不能把舊版套件重新命名成新版使用。若尚未取得簽章，可使用已安裝並啟用的新版 userscript；實際裝置仍需驗證腳本管理器的跨來源下載能力。
完整測試步驟與 Userscript 差異見 [靜態部署與背景工作驗收](../docs/deploy/README.md#靜態部署與背景工作驗收)。

## 使用

1. Chrome：在 `chrome://extensions` 開啟開發人員模式，載入未封裝的 `extension/` 目錄。
   已安裝者按「↻」，再重新整理 app，新的 content script 才會載入。
2. Extension ID 可填 `auto`；也可填 Chrome 顯示的 32 字元識別碼。
3. 在 `app/` 執行 `trunk serve`，以 `http://localhost:8080` 開啟 app（Passkey RP ID 需要網域名稱）。
   已有 vault 請沿用原本 origin；localhost 與 127.0.0.1 的儲存空間互相獨立。
4. 新 vault 選「ChatGPT 訂閱方案」，Extension ID 填 `auto`，模型先填 `auto`。
   若直連失敗，選「Extension 代理」，先儲存 Provider、重新解鎖，再查模型或聊天。
   建立 Passkey / 保管復原金鑰後，首次傳送會開啟 ChatGPT 授權頁。
5. 已有 vault 可用聊天頁「設定 → 模型」切換 provider；填新 ID，儲存後重新解鎖。
   不改 provider 時 ID / API key 留白會保留原值；切換種類必須提供新值。
6. 在 ChatGPT provider 設定中按「登入 ChatGPT 並取得模型清單」，從可捲動清單點選
   模型，再選推理強度並按「儲存」。`auto` 依帳號清單順序取第一個
   可顯示模型。推理強度「預設」不傳 effort，其他選項傳 `reasoning.effort`；可用
   強度依模型而異，伺服器不支援時會報錯，不暗中改設定。舊設定預設為不傳 effort。
7. 授權撤銷或 refresh 失效時，按「清除 ChatGPT 登入」後再登入。這只清除本機
   credentials，伺服器端授權仍需從 ChatGPT 管理。

## Firefox 載入

1. Firefox 開啟 `about:debugging#/runtime/this-firefox`。
2. 按「載入暫存附加元件」，選 `extension/manifest.json`。Firefox 使用同目錄、同一份程式。
3. 如詢問網站存取權，允許 localhost、auth.openai.com、api.openai.com 的宣告權限。
4. 以 Firefox 開 `http://localhost:8080`。Chrome 的 vault 不會自動出現在 Firefox；
   首次使用需建立 Firefox 的 vault。PRF 不支援時依既有流程保管復原金鑰。
5. 選 ChatGPT 訂閱方案，Extension ID 填 `auto` 或 `wasm-agent@local`，選 Extension 代理。
6. 加密儲存後授權，進 Provider 設定查模型。更改 transport 後先儲存並重新解鎖。

暫存附加元件在 Firefox 重啟後需要重新載入；正式發佈還需要 Mozilla 簽章。
ChatGPT 帳號授權及 refresh 需以登入帳號測試。

localhost / 127.0.0.1 的 HTTP origin 允許任意埠。部署到其他 HTTPS 網域時，按 extension
圖示，在清單加入 app 的完整 origin（例如 `https://agent.example.com`），儲存後重新整理 app。
每個 origin 一行，含非預設埠；此清單存在 extension storage，只有網站來源，沒有憑證。
Extension 需要讀取網站及跨網域存取權限，只有清單中的 HTTPS app 或 loopback 可以呼叫代理。
通訊為 page MessageChannel → content script → runtime.Port；不依賴
Firefox 不支援的網站 `externally_connectable`。不要同時啟用多個同名 extension 並使用 auto。

## 持久化與明文邊界

| 資料 | 落地位置 | 格式 |
|---|---|---|
| provider 設定 / 模型 / API key 或 extension routing ID | 現有 localStorage VaultFile | vault 加密 blob |
| ChatGPT access / refresh / ID token、client ID、scope、subject、expiry | OPFS `wasm-agent/providers/chatgpt-plan/credential.enc` | XChaCha20-Poly1305 + credential AAD |
| 穩定 host ID | OPFS `wasm-agent/providers/chatgpt-plan/host.enc` | 同 vault 加密 + 獨立 host AAD |
| 對話與工具訊息 | 原有 OPFS session event log | 加密 segment |
| extension 儲存 | browser.storage.local、session storage、IndexedDB | 來源清單、分頁綁定，及由不可匯出金鑰保護的背景工作／憑證／結果 |

此承諾涵蓋應用程式控制的 provider/對話持久化。瀏覽器 OAuth 導頁、OpenAI 的登入
cookies、HTTP Headers 與 JS/Rust 執行期記憶體仍會有暫時明文；無法承諾清除 JS GC、
瀏覽器歷史或 OS swap。既有 OPFS/FSA 工作目錄檔案不是 provider credential store，
其明文檔案行為本次沒有改變。請勿將 credentials 貼入聊天、工作檔案或 devtools。

解密失敗會停止，不覆蓋舊 credential。refresh 輪替先加密提交，再發推論；同 origin
多分頁由 Web Locks 串行化。若伺服器已輪替 refresh token 而本地寫入失敗，需要重新
登入，不能把可能失效的舊 token 當成成功保存。

ChatGPT OAuth 請求固定送往官方 auth/API host；一般 API 請求送往設定的 provider endpoint，均使用 `credentials: omit`、`cache: no-store`。
不記錄 OAuth code、callback URL、token 或回應 body。Responses 強制 `store:false` /
`stream:true`；stream 失敗、incomplete、未 completed EOF 都傳回錯誤。

## 多組設定與 API key（0.4.0）

更新後重載 extension，再重新整理 app。每組 provider profile 的 config／key 與名稱都保存在加密 vault index；非 default profile 的 OAuth credential／host 改放 `wasm-agent/providers/<id>/chatgpt-plan/`，AAD 也含 id。default 保留舊位置，自動遷移不會要求原帳號重新登入。

所有一般 API provider 可選擇 extension proxy，包含自訂 HTTPS Base URL 與 loopback HTTP。請求格式和授權標頭由 broker 建立，前景代理僅暫用 API key／token，並拒絕 redirect 和 cookies。429／5xx 會回傳結構化 status／Retry-After 給 broker，由 broker 在開始串流前決定重試；串流中斷不自動重送。

## 檢查

`node --test extension/tests/*.test.js`，並執行 root workspace tests、app wasm check/build。
帳號 E2E：首次授權 → 模型清單 → 聊天 → 工具一回合 → 重整解鎖續聊 → 到期 refresh →
兩個分頁同時讀取 → 清除登入再授權。整合版與 refresh 仍需瀏覽器帳號實測。

分頁操作請見 [分頁控制與畫面回傳](../docs/SPEC.md#網頁控制)。

裝置碼授權的 token、模型清單與推論使用 companion 固定路由。Callback 登入仍依 provider 設定選擇直連或代理。
