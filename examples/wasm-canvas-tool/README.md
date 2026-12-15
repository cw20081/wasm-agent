# Canvas Math（最小範例，形狀參考）

最小的 canvas 工具範例：一個工具 `sum(a, b)`、一個 view
（`index.html` + `view.js`），agent 呼叫工具與使用者在畫面上操作
走同一份文件。

## 來源與變更

本目錄是本 repo 內的手寫最小範例（無上游來源、無本機變更紀錄
需求），用來示範 v2 workspace package 的 manifest + view 形狀：
`manifest.json` 宣告 `id`／`name`／`version`／`view`／`tools`
（inputSchema）／`componentWorld`／`canvas: true`。

## 誠實邊界：這不是標準可安裝形狀

`examples/` 的標準形狀是 manifest.json + README + SHA-256 釘選
archive 放在 manifest 旁（見
[Plugin 標準](../../docs/wiki/plugins.md)）。本範例只有 manifest 與
view 原始碼，`view.js` 引用的 host 模組（`wasm-tool-view.js`、
`canvas-plugin.js`、component 資產）不在本目錄內，**不能**直接貼
manifest URL 安裝；它保留在 examples 是供讀形狀，不是安裝入口。
要裝可用的範例請用 PhotoCraft／DeckCraft／unkernel（app 設定 →
擴充功能 → WASM Plugin 有一鍵填入清單）。寫自己的插件請從標準
形狀開始，步驟見 wiki 的「15 分鐘寫第一個插件」。
