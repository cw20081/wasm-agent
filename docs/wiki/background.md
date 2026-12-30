# 背景執行

**背景執行**指 wasm-agent 分頁關閉、瀏覽器還開著時，工作繼續執行
（排程 recipe、未完成回合接續、提醒、插件工具、網頁控制）。瀏覽器完全
關閉時什麼都不跑；喚醒時機（alarm／periodic sync）由瀏覽器決定，best-effort，
晚到的排程在下一次可用喚醒執行一次、然後跳到下一個未來時段。

## Ticket 與 custodian

背景工作不把 provider 憑證放進 job 佇列，而是交換成簽章 ticket；
佇列拆成 custodian（金鑰、憑證、audit）與 executor（同一份 agent 組裝，
受 ticket 約束）。

```mermaid
flowchart LR
  App["App（Vault 已解鎖）"] -->|"簽 ticket（HMAC，Vault blob key）"| Ticket
  App -->|"provision 憑證 bundle<br/>僅 companion native 時"| Custodian
  Ticket --> Queue["Job row v2<br/>ticket + wrapped per-job key<br/>+ sealed payload"]
  Custodian["Custodian DB（獨立）<br/>KEK + verify-only MAC key<br/>密封憑證 + audit chain"] -->|"執行時解封"| Executor
  Queue --> Executor["Executor<br/>BackgroundHost + TicketApprover<br/>ScopedFs + checkpoint"]
  Executor -->|"yield / result / audit"| Queue
```

- **Ticket**：`{v:2, ticketId, providerRef{profileId, credentialEpoch}, tier,
  scope{tools, writePaths, readPaths, origins, browserOrigins, browserActions,
  plugins, memory}, budget{maxTurns, maxWallMs, maxRuns, perRunDeadlineMs},
  expiresAt, revokeEpoch, mac}`，HMAC-SHA256 over canonical JSON。MAC key
  在 Vault blob；custodian 只持有不可匯出的 verify-only CryptoKey。
  Payload 另密封 ticket 的 hash，row 被竄改在執行時偵測。
- **Provider 變更即失效**：`credentialEpoch` 是憑證相關欄位的 hash；換
  provider／金鑰後舊 ticket 明確失敗（`BG_PROVIDER_CHANGED`／
  `needs_attention`），排程保留不刪除。週期 ticket 90 天到期，到期前一週
  顯示 `renewalDue`，之後 `needs_attention`——永不靜默刪除。
- **子 ticket**（背景執行內 `manage_schedule`）：由 custodian 核發，
  scope ⊆ 父、expiry ≤ 父、budget 從父剩餘額度扣除。只能收窄，不能放大。
- **Job row v2**：lease（heartbeat）、KEK-wrapped per-job key、sealed
  payload、checkpoint／result 參照、≤512 字摘要（secret job 無摘要）。
  結果整體密封、64 KiB 分塊、分页讀取，沒有 16K 截斷。Segment 到期 =
  `yielded`：checkpoint 密封後在 budget 內重新排隊。寫入以
  (ticketId, content hash) 冪等。
- **舊版 job 列**：含憑證快照的舊列失效（payload／key 清除，保留可見的
  `expired` 紀錄）；提醒轉成無 provider 的 ticket（`tools=[]`）。備份匯出
  只帶 ticket metadata（匯入後需重新授權）與提醒文字，不含憑證 payload。
- **Audit**：custodian DB 內 append-only hash-chained log（ticket
  核發／撤銷、run start／yield／complete／blocked、被拒工具、origin
  連線／拒絕、憑證 provision／輪替、子 ticket、用量），`audit-list`／
  `audit-verify` 可讀。

## Tier A / B / C

| Tier | 位置 | 鎖定時執行 | 靜態 secret |
| --- | --- | --- | --- |
| A extension | extension origin | 可，在 ticket scope 內 | 憑證以 custodian KEK 密封；頁面腳本讀不到 extension DB |
| B PWA | app origin Service Worker | 提醒 + 無 secret 工作 | 不落地；provision 只在記憶體 |
| C unlock-required | app origin Service Worker | 排隊等解鎖 + provision | 只有 ticket + sealed payload，永無快照、永不靜默刪除 |

敏感 provision 只在 companion 分級為 native 時進行（userscript 的分級依其自報 identity，見[安全模型](security.md#companion-驗證)）；extension 仍在每個
請求驗證 sender origin／scope。排程若宣告 browser／plugin grant，即使
provider 設直連也走 extension runtime——provider 連線設定與背景 executor
互相獨立。

## 背景插件支援範圍

插件**可以**在 tier A 分頁關閉時執行：ticket scope 明列
`plugins:["pluginId:tool"]` grant，解鎖的 app 把 hash 驗證過的 bundle
provision 到 custodian（僅 native companion、KEK 密封），executor 的插件
工具經 custodian 回呼，逐次重查 scope 並寫 audit。

| 插件型態 | 背景執行 |
| --- | --- |
| 二進位（core／WASI／Extism／component） | 同前景的沙箱 binary-plugin worker，bundle 上限 8 MiB |
| View（remote view／canvas、workspace-manifest） | extension 隱藏頁 host（Firefox event page；Chrome MV3 offscreen document），opaque-origin 沙箱 frame，同一 component protocol；workspace 檔案上限 24 MiB，執行期 state 密封回 custodian、下次 provision／讀結果時交還 app |
| 需要 guest network、native network／WebSocket origin、file exchange 的套件 | **排程時明確拒絕**並給理由 |
| sandbox-off 同源套件、內建編輯器 | **排程時明確拒絕** |
| MCP host | 背景 executor 不可用：拒絕 + audit `needs_attention`，不靜默丟棄 |

瀏覽器 Service Worker 在 Chromium 無法 mount view 或啟動可中斷的插件
worker，所以 tier B/C 沒有背景插件 host；userscript 也沒有（見
[Companion 對照](companions.md)）。

## 背景網頁控制與工作區

- Tier A 的 `browser_open`／`browser_snapshot`／`browser_action` 經
  custodian 轉到 ticket 擁有的 popup 分頁。`browserOrigins` 與
  `browserActions` 都是明確 allowlist（空 `browserActions` 拒絕所有
  action），custodian 與受控頁重查；轉址到 allowlist 外的頁面不能讀、
  不能操作；敏感動作需要前景核准 UI。目的地不明的 click（頁面 JS
  可能導轉任意處）與 back 在背景一律拒絕——不能驗證落地就不執行。
- 排程怎麼建：自然語言交代 agent 即可；先在設定 → 代理開背景執行
  （提醒另開通知），結果在設定 → 代理 → 背景工作看。預設 scope 分
  兩個入口、不要混為一談：`manage_schedule` 建立的排程預設**窄**
  ——未指定的工具／工作區讀寫填空、記憶 `none`，不預設授予瀏覽動作或插件；模型的網路來源預設為供應商。
  配方內 HTTP(S) 網址經網路與瀏覽授權後，來源另加入票券，純提醒不需模型。未完成回合經
  內部 `background_job` 接續預設**寬**——全部背景工具、整個工作區
  讀寫、記憶讀寫，仍無瀏覽／插件 grant。建立或移除排程在自動允許
  下也會跳卡要求確認（列出不跳）。
  scope origin 在簽 ticket 前正規化，卡、授權清單、ticket 三者
  同一寫法；陌生 scope origin 在建立時跳陌生卡（僅本次則背景
  執行時封鎖），建立失敗會撤回本次新記住的授權。
- Tier A 工作區：app 把 `readPaths` 下檔案快照進 ticket payload（有界），
  結果的 `workspaceWrites` 在讀結果時一次性套用到 OPFS。FSA 掛載的外部
  資料夾 Service Worker 摸不到；tier B 用 OPFS。

## 平台限制

- 瀏覽器完全關閉：不執行。Alarm／periodic sync 只在瀏覽器存活時喚醒。
- Service Worker 可能在 segment 中途被殺；lease 到期 + checkpoint 接續把
  損失界定在一個 segment。
- ChatGPT refresh 輪替在 tier A executor 進行並重新密封；前景同時 refresh
  仍可能競態。
- 通知：extension 用 notifications API；直連／PWA 用網站通知權限；
  userscript 無系統通知。
- Chrome MV3 offscreen 路徑已接線；驗證狀態見[限制](limitations.md)。

## 排程錯誤碼（可修正 vs 安全驗證）

使用者可修正的驗證錯誤有明確碼與原因，模型與人都能據此修正；
安全／完整性驗證維持 `BG_INVALID` 不洩漏細節。

| 碼 | 意義 | 修法 |
| --- | --- | --- |
| `BG_SCHEDULE_PAST` | `start_at` 已過 | 改未來時間（注意時區） |
| `BG_SCHEDULE_INVALID_START_AT` | 格式錯或缺時區 | ISO 8601 含時區，如 `2026-12-16T09:00:00+08:00` |
| `BG_SCHEDULE_INVALID_REPEAT` | `repeat_minutes` 超界 | 整數 1–525600 |
| `BG_SCHEDULE_TOO_FAR` | 超過一年 | 一年內 |
| `BG_SCHEDULE_INVALID_ID` | id 格式錯 | 1–64 字元英數、`_`、`-` |
| `BG_DISABLED` | 背景執行未開啟 | 設定 → 代理開「允許本機背景執行」 |
| `BG_PROVIDER_CHANGED` | provider／金鑰已變更，舊 ticket 失效 | 重新授權排程（排程保留不刪除） |
| `BG_INVALID_TASK`／`BG_UNKNOWN_ACTION` | 任務文字或 action 不合法 | 依訊息修正 |

深規格：[background-tickets.md](../background-tickets.md)；部署與設定步驟見
[部署文件](../deploy/README.md#本機-agent-背景工作)。
