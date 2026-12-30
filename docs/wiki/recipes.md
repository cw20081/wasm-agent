# Recipe 與程式化步驟

Recipe 是 `.goose/recipes/*.yaml`：`title`、`description`、`instructions`、
`prompt`、`parameters`。沒有 JavaScript 區塊時，它是給模型的步驟說明，
分支由模型看真資料決定；排程（`manage_schedule`）跑的也是這種。

## JavaScript 區塊：直接執行，不經模型

`instructions` 或 `prompt` 裡放一個 ` ```javascript ` 區塊，前景呼叫
（`/recipe` 指令或 workspace shortcut）就直接用 `run_javascript` 執行，
不開模型回合，結果回在對話裡。參數以 JSON 物件傳入 `input`；
程式用 `tools.<name>(args)` 呼叫真工具，條件片段後執行工具就是普通
`if` / `for`：

```yaml
title: Invoice check
description: Overdue invoices become a reminder draft
prompt: |-
  ```javascript
  const raw = await tools.read_file({ path: input.input_file });
  const invoices = JSON.parse(String(raw).replace(/^\s*\d+\t/gm, ''));
  const overdue = invoices.filter(i => i.status === 'overdue');
  if (overdue.length === 0) return { status: 'all-clear', overdue: 0 };
  await tools.write_file({ path: input.output_file, content: '...' });
  return { status: 'drafted', overdue: overdue.length };
  ```
parameters:
  - key: input_file
    input_type: string
    requirement: optional
    default: invoices.json
    description: Input file
```

完整範例：`.goose/recipes/invoice-check.yaml`。

形狀規則：

- 只能有一個 JavaScript 區塊；多個、未關閉、空區塊直接報錯，不猜。
- 區塊可以是函數本體（用 `return` 回值），也可以是整個函數表達式/
  IIFE（`async () => { ... }`、`async function () { ... }()`、
  `(async () => { ... })()`）；未呼叫的函數會被呼叫，其回值就是結果，
  不會靜默成功卻什麼都沒做。fence 大小寫與 info string 不敏感。
- `read_file` 回傳帶行號的文字（與模型看到的相同）；要解析 JSON
  先去掉行號，如範例。工具結果是 JSON 文字時，`tools.*` 回傳解析後
  的值；否則回傳文字。
- 參數不做文字代入進程式碼，一律走 `input`，避免參數內容變成程式碼。

## 授權與上限

`tools.*` 每次呼叫都回到一般工具派發：核准卡、陌生網域卡、
browser controller 過濾詞審核（只在 browser controller，不審
response body、不審 proxy 目的地）、審計紀錄，跟模型呼叫同一條路。
使用者拒絕的呼叫在同一次執行內不准重試（直接回錯誤，不再跳卡）。

沙盒本身仍無網路、檔案系統、imports；I/O 只能經 `tools.*`。
`run_javascript` 不能呼叫自己。每次執行上限：程式碼 64 KiB、
`input` 64 KiB、工具呼叫 64 次、單次工具參數 64 KiB、輸出
65,536 位元組；計算閒置 10 秒逾時（等工具/核准卡不計），整體
180 秒上限。取消（停止回合或關閉開關）會中止沙盒；已執行的工具
不回滾——這不是交易。

`run_javascript` 預設關閉（設定 → 擴充功能）；關閉時含 JavaScript
區塊的 recipe 明確報錯，不會退化成模型照文字猜步驟。背景排程沒有
`run_javascript`，含 JavaScript 區塊的 recipe 在建立排程時就被拒絕，
明講前景限定。

模型在一般對話裡呼叫 `run_javascript` 時，程式同樣能用
`tools.*`；差別只在程式是模型當場寫的，還是 recipe 裡先寫好的。

執行收尾：指令與結果（成功或失敗原因）會寫入對話歷史，留在對話區、
重載後仍在，模型之後也看得到；不是輸入框上方的暫存提示。失敗時
原因以白話寫在對話裡，輸入框按 ↑ 可叫回指令修正重送。

邊界：工具回傳的圖片不進 JS（只傳文字/JSON）；已執行的工具不回滾。

## 自動優化建立：從過去對話產生待審草稿

對話回合結束後只做便宜標記（工具序列、成功/被修正，不含參數與
結果）；同一工具序列累積到門檻，或手動輸入 `/optimize`，就復盤
過去 session：切 episode（使用者意圖 + 工具呼叫步驟 + 結果），
以確定性相似度歸類：意圖詞彙（含中英同義詞正規化，例如帳單到期與
發票逾期、CV 與履歷）相容、工具序列大致同序、且共用核心異動工具，
才合併成同一流程；多一次探索性讀取、記帳步驟、換副檔名或換說法都
是變體。工具形狀相同但意圖不同的工作（例如發票逾期與客戶摘要、
依 JD 改履歷與依 JD 出面試題）不合併；意圖只弱相符時還需要共用
路徑成分（例如同一目錄或同一測試檔），避免只因共用一個詞就誤合併。連續讀
不同檔案是不同步驟，不會被摺疊掉。同一流程成功至少
3 次、且成功率至少三分之二，才產生 recipe 草稿到
`.goose/optimize/drafts/`（YAML + JavaScript 區塊 + 證據 JSON）；
未達門檻只留觀察，不產一堆草稿。

草稿待審才生效：設定 → 流程配方 → 自動優化待審區攤開證據
（次數、session、來源意圖、綁定工具、約束、雜湊），或
`/optimize list`；核准啟用（按鈕或 `/optimize enable <草稿名>`）
才複製到 `.goose/recipes/` 並釘選 SHA-256，之後內容被改會拒絕
執行。產生的程式只能呼叫挖掘到的綁定工具（檔案類工具），每次
呼叫仍走一般授權派發；約束只能縮小權限，不能放大。

防線：步驟證據只來自使用者訊息與已派發的工具呼叫，工具回傳/
網頁內容永遠不解析成步驟；憑證樣式的值不寫入草稿、證據或標記，
改成必填參數。參數預設值取觀察到的最常見值；每次都不同的值（例如
報告內容、每月檔名）不釘死舊值，改成必填參數。啟用前應在待審區
確認；資料流（例如把讀到的內容加工後寫出）不會自動推斷，草稿
是可審核的骨架，不是保證等價的重寫。

## 已啟用規則在一般對話自動生效

啟用後不必記得打 `/recipe`。每回合依使用者訊息與規則來源意圖、
檔案名的確定性相關性判斷（產生的標題/說明樣板文字不算）：

- 無關對話：不載入任何規則摘要，零額外 token。
- 相關（分數 ≥ 3）：最多 3 條規則摘要進 context（每條 ≤ 280 字，
  合計估算 ≤ 約 450 token），模型先遵照已定義流程，不另創做法。
- 高信心（分數 ≥ 6 且無衝突）：系統在模型回合前自動執行 recipe 的
  JavaScript 程式化步驟，結果交模型回覆；每次工具呼叫仍走一般
  授權派發（核准卡、陌生網域、browser controller 過濾詞審核）。
  兩條規則同時高信心且分數接近時不自動執行，模型先向使用者確認。
  明確否定（不要/停用）、詢問規則或狀態（是什麼/寫好了嗎）、或指定了
  與規則預設不同的檔案時，即使詞彙高度符合也不自動執行，改由模型
  依摘要回覆。自動執行中途失敗時，前段步驟可能已生效，系統會提示
  先檢查輸出再決定，不整段重跑。
- 派發口強制約束（只能縮小權限）：相關回合刪除/覆寫規則輸入檔
  （含 `export_document` 與 `/workspace/...`、`./` 等路徑別名）直接
  拒絕不跳卡；寫到流程外目的地，即使 Auto 也跳審核卡。無關回合
  不套用約束。約束涵蓋的相關規則比摘要上限多，第 4 條以後仍保護
  其輸入檔。
- 過期/停用：內容被改（雜湊不符）或 recipe 檔被刪/改名，規則自動
  失效不載入；`enabled.json` 損壞時本回合不套用規則並在對話中明講，
  不靜默失效；`/optimize disable <規則名>` 或設定頁停用後不再自動遵照，
  檔案保留但不生效。

邊界：相關性是確定性詞彙比對，不是語意理解；換完全不同的說法可能
只進摘要不自動執行，或完全不觸發。此時仍可手動 `/recipe`。

## settings：指定 provider 與模型

Recipe 可用 Goose 形狀的 `settings` 指定這一回合用哪個 provider 與
模型（跨 provider 混用）：

```yaml
settings:
  goose_provider: anthropic
  goose_model: claude-sonnet-4-5
  temperature: 0.2
  max_turns: 7
```

- `goose_provider` 先比對已儲存 profile 的名稱，再比對 provider 種類
  （`anthropic`、`openai`、`gemini` 等）。找不到或同時符合多個
  profile 時直接報錯並點名，絕不默默改用目前 provider；請先新增該
  provider profile，或在 recipe 寫 profile 名稱消除歧義。
- 只寫 `goose_model` 表示同 provider 換模型。
- `temperature`（0–2）與 `max_turns`（1–200，模型呼叫次數上限）只
  套用這一回合，不改儲存的預設值。
- 優先順序：recipe `settings` > 任務類型路由 > 目前 provider。
- 含 JavaScript 區塊的 recipe 不開模型回合，`settings` 只做格式
  驗證，不影響執行。
- 訂閱登入（ChatGPT plan）profile 只能在它本身是目前 provider 時
  使用；路由到非目前的訂閱 profile 會報錯，不會改用其他 provider。

## 任務類型模型路由

設定 → 模型 → System 1 設定並啟用後，下方顯示**模型候選清單**；不存在第二個路由開關，也沒有固定高／低／文字／影音的模型槽位。每個候選是唯一的 Provider profile + Model ID，宣告工具、圖片、音訊、結構化輸出、推理等能力及選填 context。品質是使用者自評的一般／程式／推理相對評等（1 基礎、3 一般、4–5 複雜），成本及延遲是 1 低、5 高；未知品質不合格，未知成本／延遲排最後。它們不是公開模型排行榜或實測效能。

System 1 choice API 只判斷任務領域、最低品質（1、3、4）、優先目標（均衡、速度、成本、品質）及必要能力；不讓模型自行發明 Provider 或 Model ID。Broker 先過濾工具呼叫、所需能力、品質門檻與估計 context 不符合者。複雜任務品質優先，其他任務依決策目標在合格候選做確定性排序：均衡以成本+延遲為先，成本以成本為先，速度以延遲為先，品質以任務領域品質為先；同分依清單順序。決策低信心、錯誤或無合格模型時維持目前模型。最多 3.5 秒，選項機率 ≥0.85 且領先第二名 ≥0.20。App 附件目前仍以工作區路徑提供，非直接原生視覺／音訊輸入。

若選定模型尚未輸出或派送工具即失敗，且設定和排名快照未變，可改用同需求排名下一個候選一次；不存在單獨的固定備援槽。配方明確指定的 provider/model 仍優先而獨立於 System 1。既有固定槽位的 Provider／Model／能力會合併至候選清單，品質評等不臆測；需補宣告才能自動選用。停用 System 1 只隱藏候選、停用路由，不刪資料。
