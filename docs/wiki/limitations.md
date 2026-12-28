# 限制

平台限制、功能邊界與未驗證事項。文件其他地方若與本頁衝突，以本頁
與 code 為準。

## 平台限制

- 網頁控制只掃描頂層文件和開放式 Shadow DOM。每次掃描至多 6,000 個元素，回傳至多 65 個節點。若空間不足，優先保留互動元件。真人按鍵、按下指標或輸入前會使舊快照失效。如要持續停止新操作，請用[擴充套件的暫停控制](companions.md#暫停與恢復網頁控制)。

- **瀏覽器完全關閉時不執行任何背景工作**；喚醒時機由瀏覽器決定，
  best-effort。分頁關閉但瀏覽器開著才是背景執行的定義。
- **Userscript 沒有背景環境**：無 tier A custodian／ticket／密封 secret／
  alarms、無背景插件 host、無系統通知、無 OAuth callback 自動攔截、無
  tabs 列舉、無視窗尺寸／焦點／無痕保證、無自我完整性
  （`integrity: null`）。主要前景功能與 extension 對齊，但不是全部
  （https-only、callback 手動貼、轉址事後偵測；安全保證不對齊，
  見下），網頁控制目標限 https。
- **Popup 封鎖的 companion 差異**：封鎖只作用在 agent 控制中的分頁，
  使用者自己開的分頁（含同網站）不受影響，放手後立即解除。Extension
  把主世界 `window.open` 守衛注入受控分頁，並關閉受控分頁開出的子
  分頁；守衛注入前（頁面載入當下 inline script）或頁面程式移除守衛
  後開出的 popup，子分頁會被關閉，但其初始請求可能已送出。Userscript
  靠目標文件內的守衛（連結／表單 target 攔截與 `window.open` 覆寫）；
  管理器把 script 放在隔離 realm 且頁面 CSP 擋下注入時，頁面 JS 的
  `window.open` 可能仍開啟 popup，該頁不受 agent 控制。
- **Safari 轉址只能事後偵測**：Userscripts 管理器忽略 `redirect: error`
  與 `anonymous`，轉址請求已送出才偵測得到並拒絕結果；extension 事前拒絕。
- **Firefox 正式版需 AMO 簽章封包**：安裝 release 的
  `wasm-agent-companion-<version>-signed.xpi`（CI 以 unlisted channel
  簽章）；未簽章 `.xpi` 只能暫時載入或在 ESR／Developer／Nightly
  關閉簽章要求時安裝。AMO 拒絕同版重傳，重新簽章需 bump 版本。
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
- 自動允許仍會詢問陌生網域、記憶變更、排程建立／移除（列出不跳）、插件安裝或更新、插件 `github_issue` 建立，以及已啟用 standing rule 標記 `ask` 的操作——陌生網域不是唯一例外；`knowledge_write` 在自動允許下不跳卡。companion 過濾詞（只適用瀏覽器控制操作）命中一律跳審核卡，即使自動允許也不例外；MCP 和已安裝插件工具仍可能直接執行。陌生卡可選「僅本次（不記住）」或「允許並記住」；瀏覽
  與 agent 連線兩份清單分開、分別撤銷才完全切斷；撤銷於下一次
  呼叫生效，已發行背景 ticket 執行時與目前清單取交集、撤銷即
  擋；撤銷背景同步失敗時設定頁明示未確認。prompt injection
  風險自負。已知網域 redirect 的第一個 GET 在陌生卡前已送出，
  閘門擋落地後的讀取與互動。預設模式是智慧審核（修改前詢問），
  模式依對話保存。非自動允許時外部呼叫先核准，「本次對話一律
  允許」適用一般本機工具與已安裝插件自有工具（綁 plugin
  revision、卡列全部工具、epoch 記憶），host 管理／MCP／
  委派／排程／設定／記憶／指令類路徑逐次。`manage_schedule` 排程
  預設窄（不授予工具、工作區、記憶、瀏覽或插件權限，模型任務只
  保留供應商連線，純提醒不需模型）；未完成回合經內部
  `background_job` 接續預設寬（全部背景工具、整個工作區讀寫、記憶
  讀寫，仍無瀏覽／插件 grant）。遠端 Goose backend 的
  permission 由遠端決定，本機自動允許管不到。
- 插件：Component async／resource、WASI Preview 2、WASIX、通用串流／
  backpressure 未完成；任意套件不保證相容。PhotoCraft／DeckCraft 關閉
  面板結束 session、偏好不持久化、指令無進度／取消；跨來源大套件下載
  經 companion 有 128 MiB 路由上限，userscript 整包進記憶體可能 OOM，
  大套件請同源提供。
- Guest 網路：MITM 路徑上傳 ≤1 MiB、回應 ≤128 MiB；憑證釘選、HTTP/3、
  任意 TCP 不支援。guest CA 每次掛載重新產生。Tailscale 使用 DERP 中繼，
  exit node 與 DNS 取決於部署設定。
- MCP OAuth 探索與自動換票未支援；進階 Recipe、Open Plugins、A2UI 不支援。
- [同步](connections.md)僅涵蓋沙盒、對話及部分設定，需手動啟動；每個工作區只能使用一個同步服務，更換前先移除原有連線。S3 相容端點需支援條件寫入與 CORS。
- 編輯器限 2 MiB 純文字；GPUI 是獨立選用建置，不是主介面。

## 平台相容性

- iPad Safari 支援屬實驗性。分頁開啟、頁面快取和背景喚醒可能影響操作。
- Passkey 解鎖需要瀏覽器與驗證器支援 WebAuthn PRF。

## 安全邊界

- 不把憑證快照放進背景佇列；不靜默刪除到期排程；不靜默丟棄背景
  MCP／插件請求（一律明確拒絕 + audit）。
- Hash 只證明完整性，不等於來源可信；網路授權不等於防火牆；
  runtime identity 不等於防偽。
