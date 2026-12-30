# Canvas Math（最小形狀參考，位於 tools/）

最小的 canvas 工具範例：一個工具 `sum(a, b)`、一個 view
（`index.html` + `view.js`）。agent 呼叫 `sum` 與使用者在表單輸入
後按 Add，都呼叫同一個 wasm component 計算，並把結果畫到同一張
canvas／同一行 output——共用的是計算與結果顯示，沒有文件模型，
不是「同一份文件」那種編輯器共編。

## 來源與變更

本目錄是本 repo 內的手寫最小範例（無上游來源），用來示範
v2 workspace package 的 manifest + view 形狀：
`manifest.json` 宣告 `id`／`name`／`version`／`view`／`tools`
（inputSchema）／`componentWorld`／`canvas: true`。
它原在 `examples/` 下，因非標準可安裝形狀已移到
`tools/canvas-tool-example/`；`tools/build-canvas-tool-example.sh`
組裝測試 fixture 時從此目錄取檔。

## 安裝方式

本範例是形狀參考，不是可直接安裝的插件：`examples/` 的標準形狀是
manifest.json + README + SHA-256 釘選 archive 放在 manifest 旁（見
[Plugin 標準](../../docs/wiki/plugins.md)），而本目錄只有 manifest 與
view 原始碼，`view.js` 引用的 host 模組（`wasm-tool-view.js`、
`canvas-plugin.js`、component 資產）不在本目錄內，不能直接貼
manifest URL 安裝。可直接安裝的範例在 `examples/`：PhotoCraft／
DeckCraft／unkernel／Tailscale Bridge／Local LLM（其中
PhotoCraft／DeckCraft／unkernel 在 app 設定 → 擴充功能 →
WASM Plugin 有一鍵填入清單；Tailscale 與 Local LLM 貼各自
README 的 manifest URL）。
寫自己的插件請從標準形狀開始，步驟見 wiki 的
「15 分鐘寫第一個插件」。
