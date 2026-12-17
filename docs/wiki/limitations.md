# 限制

平台限制、功能邊界與未驗證事項。文件其他地方若與本頁衝突，以本頁
與 code 為準。

## 平台限制

- **瀏覽器完全關閉時不執行任何背景工作**；喚醒時機由瀏覽器決定，
  best-effort。分頁關閉但瀏覽器開著才是背景執行的定義。
- **Userscript 沒有背景環境**：無 tier A custodian／ticket／密封 secret／
  alarms、無背景插件 host、無系統通知、無 OAuth callback 自動攔截、無
  tabs 列舉、無視窗尺寸／焦點／無痕保證、無自我完整性
  （`integrity: null`）。主要前景功能與 extension 對齊，但不是全部
  （https-only、callback 手動貼、轉址事後偵測；安全保證不對齊，
  見下），網頁控制目標限 https。
- **Safari 轉址只能事後偵測**：Userscripts 管理器忽略 `redirect: error`
  與 `anonymous`，轉址請求已送出才偵測得到並拒絕結果；extension 事前拒絕。
- **Firefox 正式版需 AMO 簽章封包**：安裝 release 的
  `wasm-agent-companion-<version>-signed.xpi`（CI 以 unlisted channel
  簽章）；未簽章 `.xpi` 只能暫時載入或在 ESR／Developer／Nightly
  關閉簽章要求時安裝。AMO 拒絕同版重傳，重新簽章需 bump 版本。
  **已知問題：**目前 AMO 重新打包（包含重新序列化 `manifest.json`）
  會使此版 app 將簽章版判 unknown 並降級敏感能力；打包對齊完成前，
  簽章版不保證判 native。
- **GitHub Pages 不能自訂回應標頭**：需要跨來源隔離（SharedArrayBuffer
  多執行緒插件）時要自架或在前面加反向代理／CDN。
- Service Worker 可能中途被殺；lease + checkpoint 把損失界定在一個
  segment，不是零損失。

## 功能邊界

- 背景插件拒絕清單：guest network、native network／WebSocket、file
  exchange、sandbox-off 同源、內建編輯器、超上限 bundle（binary 8 MiB、
  workspace 24 MiB）——排程時明確拒絕。MCP host 背景不可用
  （`needs_attention`）。
- 網路授權不是全域防火牆：artifact 轉址請求已送出、final origin
  事後授權（bytes 使用前，拒絕丟棄）；受控頁面子資源、XHR、
  WebSocket、經典 worker 未涵蓋；沙箱停用 = 受信任模式。前景
  click／back 後頁面 JS 導轉只在下一次 snapshot 閘門落地 origin，
  自動允許不為 click 跳卡；背景目的地不明的 click／back 一律拒絕。
- Companion runtime 分級不能證明防偽；驗證在安裝前進行（hash／
  簽章／驗證器）。Userscript identity（含 `buildHash`）由 script
  自報，app 無法讀取已安裝 script 計算雜湊：改過的 script 回報
  相同 `buildHash` 仍判 native。逐檔自我完整性檢查僅 extension 有。
- 核准卡：自動允許不跳任何授權卡（插件／MCP／排程／host 管理／
  設定／記憶／委派／指令檔寫入／高風險 browser 動作全放行，
  secret／clipboard 直接授權並記錄；sandbox-off 於碼變更更新時
  自動恢復），唯一例外是陌生網域（含分頁實際落地 origin、排程
  scope origin 與保留的插件／agent 網路 stranger confirm，同一
  例外）。陌生卡可選「僅本次（不記住）」或「允許並記住」；瀏覽
  與 agent 連線兩份清單分開、分別撤銷才完全切斷；撤銷於下一次
  呼叫生效，已發行背景 ticket 執行時與目前清單取交集、撤銷即
  擋；撤銷背景同步失敗時設定頁明示未確認。prompt injection
  風險自負。已知網域 redirect 的第一個 GET 在陌生卡前已送出，
  閘門擋落地後的讀取與互動。預設模式是智慧審核（修改前詢問），
  模式依對話保存。非自動允許時外部呼叫先核准，「本次對話一律
  允許」適用一般本機工具與已安裝插件自有工具（綁 plugin
  revision、卡列全部工具、epoch 記憶），host 管理／MCP／
  委派／排程／設定／記憶／指令類路徑逐次。排程預設 scope 很寬
  （全部背景工具、整個工作區、記憶 readwrite），卡顯示展開後
  effective scope；自動允許無卡。遠端 Goose backend 的
  permission 由遠端決定，本機自動允許管不到。
- 插件：Component async／resource、WASI Preview 2、WASIX、通用串流／
  backpressure 未完成；任意套件不保證相容。PhotoCraft／DeckCraft 關閉
  面板結束 session、偏好不持久化、指令無進度／取消；跨來源大套件下載
  經 companion 有 128 MiB 路由上限，userscript 整包進記憶體可能 OOM，
  大套件請同源提供。
- Guest 網路：MITM 路徑上傳 ≤1 MiB、回應 ≤128 MiB；憑證釘選、HTTP/3、
  任意 TCP 不支援；guest CA 每次掛載重新產生（還原路徑在出貨建置未完整
  驗證）。Tailscale 路徑是 DERP 中繼，不是 WebRTC 直連；exit node／DNS
  需在你的部署實測，文件中的驗證是本機隔離環境結果。
- MCP OAuth 探索與自動換票未支援；進階 Recipe、Open Plugins、A2UI、
  儲存同步（S3／R2）未開發。見 [TODO](../TODO.md)。
- 編輯器限 2 MiB 純文字；GPUI 是獨立選用建置，不是主介面。

## 未驗證／待實機確認

- iPad Safari 實機尚未驗證：Safari 特有行為（BFCache、window.open
  分頁、event page 喚醒延遲、back／snapshot 延遲）未經實機確認，
  iPad 路徑標示為實驗性。
- Chrome MV3 offscreen 背景插件 host 已接線，尚未完整 E2E 驗證。
- 更多實體 Passkey／PRF、行動裝置檔案授權、跨分頁互斥、損毀與備份
  復原矩陣未完整驗證（見 TODO）。

## 刻意不做

- 不在 examples 放開發工具冒充可安裝範例；不為單一插件寫 host 專屬
  程式碼。
- 不把憑證快照放進背景佇列；不靜默刪除到期排程；不靜默丟棄背景
  MCP／插件請求（一律明確拒絕 + audit）。
- Hash 只證明完整性，不等於來源可信；網路授權不等於防火牆；
  runtime identity 不等於防偽。
