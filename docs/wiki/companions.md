# Companion 對照：Extension vs Userscript

Companion 是瀏覽器端的選用放大器：跨來源 HTTP 代理（繞 CORS）、ChatGPT
OAuth 登入、artifact 下載、guest-http（unkernel／插件網路橋）、ACP／MCP HTTP 代理、網頁控制。
不用 companion 也能用：直連 provider（受 CORS 約束）+ PWA 背景 tier。

現行版本：**Extension 0.7.25**、**Userscript 1.5.14**。Userscript 的
**主要前景功能**與 extension 對齊，但不是全部：網頁控制 https-only、
OAuth callback 手動貼、無既有分頁列舉；安全保證亦不對齊（轉址只能
事後偵測、無自我完整性檢查，見下表）。其餘落差為平台限制。
iPad Safari 實機尚未驗證，該路徑屬實驗性。

## 暫停與恢復網頁控制

網站可能辨識自動操作。請遵守網站條款與頻率限制。控制器在讀取及操作頁面時，若辨識到人機驗證提示，會拒絕操作並使快照失效。偵測範圍有限，遇到其他驗證或拒絕存取時也請停止自動操作，由使用者接手。

點擴充套件圖示，在「網頁控制」按「暫停控制」。這會阻擋此擴充套件所有前景與背景工作的新開頁、快照與動作。設定保存在本機。按「恢復控制」後必須重新讀取頁面，舊操作不能重送。已經送出的動作無法撤回，暫停不會停止模型、HTTP、其他插件或 Userscript。工作可能已中斷，請檢查結果後再決定是否繼續。

## 對照表

| 能力 | Extension 0.7.25 | Userscript 1.5.14 |
| --- | --- | --- |
| Provider／OAuth HTTP 代理 | fetch，轉址事前拒絕（`redirect: error`） | GM XHR；Safari 忽略 redirect／anonymous，只能事後以 final URL 偵測拒絕（轉址請求已送出） |
| ChatGPT OAuth 登入 | webRequest 攔 loopback callback 自動完成；裝置碼 | 手動貼 callback；裝置碼 |
| Artifact 插件下載 | 128 MiB 路由上限，串流；artifact-v2 手動轉址逐跳事前授權（看不到 Location 時拒絕） | 僅 Tampermonkey 4.19.6180 以上；128 MiB，整包進記憶體；逐跳事前授權，未確認支援手動轉址的管理器只可使用 CORS 直連。 |
| ACP／MCP HTTP 代理（`agent-rpc`） | 有，GET／POST／DELETE、session headers 傳遞、轉址事前拒絕 | 有，同合約；Safari 轉址只能事後以 final URL 偵測拒絕 |
| guest-http | HTTPS Registry v2 SHA-256 blob 讀取可逐跳授權，其他轉址拒絕。native 才允許（app 位於 loopback 開發 origin 時，非 native 亦放行） | 僅 Tampermonkey 4.19.6180 以上啟用；Safari Userscripts 與未確認的管理器不支援，避免轉址請求先送出。 |
| 網頁控制 open／snapshot／action | tabs／windows API，popup 900×720，http + https 目標，可讀既有分頁，無痕（權限） | `window.open` popup，**https only**，GM 信箱配對；無 tabs 列舉、無視窗尺寸／焦點保證、無痕僅部分管理器且 Safari 明示不支援 |
| 背景執行（分頁關閉） | tier A custodian、HMAC ticket、alarms、offscreen／event page | 無；降級走 app 分頁／PWA tier（分頁需保持開啟） |
| 背景插件 host | headless／view／canvas／workspace-manifest 在隱藏頁 | 無（前景插件在 app 頁跑） |
| 系統通知 | notifications API | 無 |
| Secret 密封 | extension origin custodian、ticket scope／budget | Vault 加密存 app；傳輸時 token 明文經管理器記憶體 |
| Companion 驗證 | 逐檔自我完整性檢查（自身檔案雜湊比對內嵌清單）；分級 native／outdated／unknown／unverified | identity（含 `buildHash`）由 script 自報，`integrity: null`；app 無法讀取已安裝 script 計算雜湊，改過的 script 回報相同 `buildHash` 仍判 native——分級不是驗證，安裝前以檔案驗證器核對 |
| App origin 設定 | 點工具列圖示開 options 頁 | 管理器選單指令；無選單時用 `#wasm-agent-userscript-config` prompt |
| 儲存 | storage.local／session、IndexedDB | GM storage（配對信箱、origin 設定） |

## 怎麼選

- **桌面 Chrome／Firefox，能裝 extension**：選 extension。背景執行、通知、
  OAuth 自動 callback、http 網頁控制目標都只有它有。
  - Chrome：release 的 Chrome zip 解壓後 Load unpacked，或上架 CWS 後安裝。
  - Firefox：安裝該擴充套件升版時發布的 AMO 簽章版
    `wasm-agent-companion-<version>-signed.xpi`（正式版可常駐安裝；
    封包以 `web-ext build` 產出，與 AMO 簽章同一機制，簽章版判 native）；
    未簽章 `.xpi` 只能暫時載入，或在 ESR／Developer／Nightly 關閉
    簽章要求時安裝。見[部署與資產](deployment.md)。
- **iPad／iPhone Safari、或不能裝 extension 的環境**：選 userscript。
  先裝管理器：桌面 Tampermonkey／Violentmonkey；iPad／iPhone Safari
  用 [Userscripts app](https://apps.apple.com/us/app/userscripts/id1463298887)
  （另裝的第三方 app；實機未驗證，實驗性）。主要前景功能齊全；背景工作
  需保持 app 分頁開啟，或改用直連 + PWA tier。ChatGPT callback 需
  手動貼回 loopback 網址，或用裝置碼。
- 兩者可同時安裝：app 依能力探測與設定選擇；guest HTTP／插件網路在無
  extension 時自動改用 native userscript。

## 共同規則

- 橋樑只接受 allowlist 內的確切 app origin，兩者預設不同：
  **extension 只預授權本機** `http://localhost:8080`、
  `http://127.0.0.1:8080`（localhost-only）；**userscript 另預授權
  官方 Pages origin `https://cw20081.github.io`**，Pages 版配
  userscript 開箱可用，代價是該共享 origin 上任何頁面都能使用橋樑。
  HTTPS 本身不是授權；extension 配 Pages 版、以及任一 companion 配
  自架部署（含 Cloudflare Pages，兩者都未預授權其 origin）都要明確
  加入確切 origin（extension：點工具列圖示開設定頁；userscript：
  選單指令，無選單時用 `#wasm-agent-userscript-config` prompt）。
  一般未允許網站不能使用橋樑。只加入你控制的 origin——同 origin
  頁面程式碼能呼叫代理。
- `unknown`／完整性失敗的修復：以完整 release 封包覆蓋整個
  extension 資料夾（同一路徑、勿只複製部分檔案、勿先刪 `runtime/`），
  再重新載入 extension 與 app；userscript 重新安裝完整官方檔。
- 非 native companion（outdated／unknown／unverified）被禁背景 provision、
  guest-http、browser click/submit（點 submit 按鈕即提交、閘門分不出
  與一般 click，代價是連 click 停用）、origin-grants 寫入；更新後
  重新整理 app 與受控頁。例外：app 本身位於 loopback 開發 origin
  （`localhost`、`127.0.0.1`、`[::1]`）時，上述敏感能力不因非 native
  而停用，以支援 unpacked 開發版 companion；橋樑 origin allowlist 仍適用。
  分級定義：能 probe 但無 identity 者判 outdated；unverified 僅指
  probe 之前的舊版 fallback（signed 0.5.2 extension）。
- 安裝前用 app 設定頁檔案驗證器比對 SHA-256 + 大小；runtime 分級不能
  證明防偽，userscript 分級更僅依 script 自報 identity（見
  [安全模型](security.md#companion-驗證)）。

安裝步驟：[extension README](../../extension/README.md)、
[userscript README](../../userscript/README.md)。


### 同一份工作區除錯記錄

開啟應用設定中的除錯模式後，前景 bridge 的失敗或連線狀態依層級寫入目前工作區。
只有選 **Trace** 才在原有已授權請求的專用埠上要求 companion 回報內部步驟，例如
`http-dispatch` / `http-response`、`browser-dispatch` 或 `identity-check`。`http-dispatch` 表示已進入傳輸處理，不代表遠端一定收到請求；
`http-response` 表示傳輸層已交回可用的回應。瀏覽器操作另可記錄
`browser-target-opened`、`browser-target-ready` 與 `browser-target-timeout`，
分辨視窗已開啟、目標有回應，或等不到目標。
這些事件共用該次請求的匿名識別碼；不收集網頁內容、URL、參數、金鑰、音訊或錯誤原文。
關閉除錯或切換工作區不會讓舊請求寫入新工作區。頁面不在時獨立觸發的 alarm、
其他分頁的操作與斷線前未送出的事件不回填：沒有可驗證的工作區綁定就不記錄。
