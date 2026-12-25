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
- 區塊可以是函數本體（用 `return` 回值），也可以是整個 IIFE
  （`async function () { ... }()`、`(async () => { ... })()`），
  IIFE 的回值就是結果。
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

邊界：recipe 執行結果是指令回覆，不進對話歷史，模型之後看不到；
工具回傳的圖片不進 JS（只傳文字/JSON）；已執行的工具不回滾。
