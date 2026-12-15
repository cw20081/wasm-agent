# Companion 對照：Extension vs Userscript

Companion 是瀏覽器端的選用放大器：跨來源 HTTP 代理（繞 CORS）、ChatGPT
OAuth 登入、artifact 下載、guest-http（unkernel／插件網路橋）、網頁控制。
不用 companion 也能用：直連 provider（受 CORS 約束）+ PWA 背景 tier。

現行版本：**Extension 0.7.6**、**Userscript 1.5.0**。Userscript 1.5.0 補齊
guest-http 並修復 Safari Userscripts app 的導轉配對，前景能力與 extension
對齊；剩下的落差是平台天花板，不是未實作。

## 對照表

| 能力 | Extension 0.7.6 | Userscript 1.5.0 |
| --- | --- | --- |
| Provider／OAuth HTTP 代理 | fetch，轉址事前拒絕（`redirect: error`） | GM XHR；Safari 忽略 redirect／anonymous，只能事後以 final URL 偵測拒絕（轉址請求已送出） |
| ChatGPT OAuth 登入 | webRequest 攔 loopback callback 自動完成；裝置碼 | 手動貼 callback；裝置碼 |
| Artifact 插件下載 | 128 MiB 路由上限，串流 | 128 MiB，整包進記憶體（管理器 arraybuffer 轉輸，記憶體放大） |
| guest-http | 有，native 才允許 | 有（1.5.0 起），同合約：任意 method、header allowlist、≤1 MiB body、轉址拒絕、chunk pull；app 在無 extension 時改用 native userscript |
| 網頁控制 open／snapshot／action | tabs／windows API，popup 900×720，http + https 目標，可讀既有分頁，無痕（權限） | `window.open` popup，**https only**，GM 信箱配對；無 tabs 列舉、無視窗尺寸／焦點保證、無痕僅部分管理器且 Safari 明示不支援 |
| 背景執行（分頁關閉） | tier A custodian、HMAC ticket、alarms、offscreen／event page | 無；誠實降級走 app 分頁／PWA tier（分頁需保持開啟） |
| 背景插件 host | headless／view／canvas／workspace-manifest 在隱藏頁 | 無（前景插件在 app 頁跑） |
| 系統通知 | notifications API | 無 |
| Secret 密封 | extension origin custodian、ticket scope／budget | Vault 加密存 app；傳輸時 token 明文經管理器記憶體 |
| Companion 驗證 | SHA-256 + size、自完整性檢查、native／outdated／unknown／unverified | identity 自報、`integrity: null`、檔案驗證器 |
| App origin 設定 | options 頁 storage | 選單指令；無選單管理器（Safari Userscripts）用 app URL + `#wasm-agent-userscript-config` |
| 儲存 | storage.local／session、IndexedDB | GM storage（配對信箱、origin 設定） |

## 怎麼選

- **桌面 Chrome／Firefox，能裝 extension**：選 extension。背景執行、通知、
  OAuth 自動 callback、http 網頁控制目標都只有它有。
  - Chrome：release 的 Chrome zip 解壓後 Load unpacked，或上架 CWS 後安裝。
  - Firefox：release `.xpi` 未經 AMO 簽章，正式版無法直接安裝；需 AMO
    簽章版，或 ESR／Developer／Nightly 暫時載入。見[部署與資產](deployment.md)。
- **iPad／iPhone Safari、或不能裝 extension 的環境**：選 userscript
  （Safari 用 Userscripts app）。前景能力齊全；背景工作需保持 app 分頁
  開啟，或改用直連 + PWA tier。
- 兩者可同時安裝：app 依能力探測與設定選擇；guest HTTP／插件網路在無
  extension 時自動改用 native userscript。

## 共同紀律

- 橋樑只接受 allowlist 內的確切 app origin（預設
  `http://localhost:8080`、`http://127.0.0.1:8080`）；部署到其他網址要
  明確加入。只加入你控制的 origin——同 origin 頁面程式碼能呼叫代理。
- 非 native companion（outdated／unknown／unverified）被禁背景 provision、
  guest-http、browser submit；更新後重新整理 app 與受控頁。
- 安裝前用 app 設定頁檔案驗證器比對 SHA-256 + 大小；runtime 分級不能
  證明防偽（見[安全模型](security.md#companion-驗證誠實定位)）。

安裝步驟：[extension README](../../extension/README.md)、
[userscript README](../../userscript/README.md)。
