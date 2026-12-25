# 從 n8n 遷移

給用過 n8n 的人：概念怎麼對應、workflow 怎麼搬、什麼搬不了。
結論先講：定時跑、抓資料、算一算、寫檔案、操作網頁這類 workflow
搬得過來而且不用架 server；靠 webhook 被叫醒、或靠內建服務連接器
（Slack/Gmail 等）的，搬不過來或要換做法——wasm-agent 是純靜態、
無後端，瀏覽器關掉就不執行。

## 用語對照

| n8n | wasm-agent | 差別 |
| --- | --- | --- |
| Workflow | Recipe（`.goose/recipes/*.yaml`）+ 技能 | 不是節點圖，是給 agent 的步驟說明；分支由 agent 看真資料決定 |
| Node | 工具呼叫（`run_javascript`、檔案、瀏覽器控制、plugin 工具） | 確定性計算走 `run_javascript`，判斷留給模型 |
| Manual Trigger | 直接跑 recipe | 相同 |
| Schedule Trigger / Cron | `manage_schedule`（`start_at` + `repeat_minutes`） | 瀏覽器下次喚醒時跑，分頁可關、瀏覽器要開著；不是 server 時鐘 |
| Webhook Trigger | 無 | 沒有外部監聽端點（天花板）；改定時輪詢，或留 n8n/relay |
| Event Trigger（Gmail 新信等） | 無 | 同上；可定時用瀏覽器控制檢查 |
| HTTP Request | agent 網路工具 / 瀏覽器控制 | 陌生網域先跳授權卡（Auto 也跳）；過濾詞只適用瀏覽器控制操作，不適用 HTTP 請求 |
| Code / Function | `run_javascript` / recipe JavaScript 區塊 | JSON 進出；沙盒無網路/檔案系統，I/O 經 `tools.*` 走一般授權 |
| IF / Switch / Filter / Merge | recipe JavaScript 區塊的 `if`/`for` + `tools.*` | 條件片段後執行已綁定工具，見 [Recipe](recipes.md)；prompt recipe 仍由 agent 評估 |
| Split In Batches | 同一回合逐筆處理 | 大批量受回合/工具預算限制 |
| Wait | 回合內短等 / 排程 recipe | 長等不是睡著的 workflow，是下一個排程 |
| Credentials | Vault（Passkey 加密） | 匯入不帶值，要自己重新輸入；不進 recipe/檔案/URL |
| Executions | 對話紀錄 + 排程紀錄 | 沒有 n8n 那種執行清單與重跑介面 |
| Community nodes / 自架節點 | WASM plugin（manifest 安裝） | plugin 必須是 WASM；技能能做的先用技能 |
| Error workflow | 排程 `needs_attention` + 對話回報 | 失敗浮出來給人看，不靜默 |

## 搬移步驟

1. n8n 裡下載 workflow JSON（workflow 選單 → Download）。
2. 轉換：`python3 tools/n8n-import.py workflow.json` 產 recipe YAML
   與對照報告——每個 node 標 direct / partial / unsupported，
   不支援的寫明原因，沒有靜默丟棄，credential 只報名稱不帶值。
   或直接把 JSON 給 agent，用 `n8n-migration` 技能處理。
3. 看報告：unsupported 的步驟先決定替代做法（輪詢、瀏覽器控制
   操作該服務網站、用 Vault 密鑰打 HTTP API、或該步留 n8n）。
4. 密鑰重新輸入 Vault；recipe 存進 `.goose/recipes/`。
5. 先手動跑一次，跟 n8n 的 execution 輸出對照，修好差異再排程。

## 搬不了的（誠實清單）

- **Webhook / 事件觸發**：無後端就沒有接收端點，這是架構天花板，
  不是待開發功能。
- **內建服務連接器**：沒有 Slack/Gmail/Notion 等 connector；
  替代是瀏覽器控制操作其網站（登入是你的、授權卡照跳）或打
  HTTP API。
- **Always-on**：瀏覽器全關不執行；喚醒是 best-effort，
  不保證整點。
- **精確重播/執行歷史**：沒有 executions 清單可逐筆重跑。

## 上手難度

n8n 用戶要學的新概念只有三個：recipe 是步驟說明不是接線圖、
授權卡（陌生網域、以及瀏覽器控制命中過濾詞時由你放行）、排程是瀏覽器喚醒
不是 server。其餘——定時、抓資料、轉換、寫檔、操作網頁——
心智模型可以直接沿用。
