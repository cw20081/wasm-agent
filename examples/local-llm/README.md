# Local LLM (wllama)

## 形狀宣告（非標準形狀例外）

本範例**不是**標準形狀（manifest + README + manifest 旁 SHA-256 釘選
archive）：目錄裡是 `index.html`、`app.js` 與三份 manifest，沒有
archive。manifest 以相對 URL 引用同目錄的 `index.html`／`app.js`，
並以**絕對 URL** 引用外部資產——wllama 固定版本走 jsDelivr、GGUF
模型走 Hugging Face——全部以 SHA-256 釘選，安裝時 host 下載並驗證，
不符拒絕安裝。三份 manifest 共用同一插件 ID `local_llm`、版本
**1.1.1**，差別只在內建模型資產；對外工具只有一個：`js_status`
（查模型載入狀態）。聊天／決策不是工具，走下方 scheme handler。

## 安裝

設定 → 擴充功能 → WASM Plugin，貼其中一份 manifest URL 安裝
（換模型 = 用另一份 URL 更新，同 ID 取代目前套件）：

```text
https://raw.githubusercontent.com/cw20081/wasm-agent/main/examples/local-llm/manifest.json
https://raw.githubusercontent.com/cw20081/wasm-agent/main/examples/local-llm/manifest-qwen2.5-1.5b.json
https://raw.githubusercontent.com/cw20081/wasm-agent/main/examples/local-llm/manifest-decision.json
```

agent 呼叫 wasm 跑的 LLM，不需要新接口。
安裝後先在設定 → 擴充功能 → Local LLM 區塊新增內部協定綁定
`llm -> http`（獨立設定，不在啟動 JSON 裡，manifest 不建議）；
broker 看到
非 http 請求比對設定，把 `llm://local/v1/...` 換成 `http://local/v1/...`
交給 plugin 的
`wasmAgentProxy.onFetch` handler；handler 不連網路，直接用 frame 內的
wllama（llama.cpp 編成的 WebAssembly，GGUF 模型）生成回應。全部 HTTP
消費者都能走：

- LLM provider Base URL 填 `llm://local/v1`：OpenAI chat 形狀，串流 SSE。
- System 1 profile Base URL 填 `llm://local/systemone`：decision 形狀
  `{state, questions}` → `{answers}`。
- 其他 plugin / guest：`fetch('llm://local/v1/chat/completions')`。
- `GET llm://local/v1/models`：回目前內建模型。
- `POST llm://local/v1/embeddings`：目前以聊天/決策模式載入，回 501
  白話說明未啟用（embeddings 需另外以 embeddings 模式載入）。

目的地授權以 `llm://local` + 承載 plugin + method 為單位，陌生目的地
跳卡照舊（過濾詞只適用瀏覽器控制，不審此路徑）；provider 流量帶的 API key 會經過 plugin，授權卡
會明講——本機模型不需 key，建議該 profile 不填 key。

## 模型選擇

模型是 manifest 裡 SHA-256 釘選的 `workspaceAssets`：安裝時 host 串流
下載到 OPFS（就是快取，重啟不重下載）並驗證雜湊，不符拒絕安裝。
不在 frame 內下載——plugin network broker 回應上限 16 MiB 且 redirect
fail-closed，GGUF 根本抓不下來（舊版 handler 的實際缺口，已修）。
換模型 = 安裝對應 manifest 變體（同 plugin id，取代目前套件）；
plugin 頁面列出全部選項、體積與下載時間估計，選了非內建模型時請求會
回 503 白話說明要裝哪份 manifest，不會靜默用錯模型。

| manifest | 模型 | 體積 | 下載估計 | 用途 |
| --- | --- | --- | --- | --- |
| `manifest.json`（預設） | SmolLM2-135M-Instruct Q4_K_M | 101 MiB | 約 17 秒（50 Mbps）～85 秒（10 Mbps） | 一般聊天模型；System 1 模擬、非原生 |
| `manifest-qwen2.5-1.5b.json` | Qwen2.5-1.5B-Instruct Q4_K_M | 940 MiB | 約 2.6～13.1 分鐘 | 一般聊天模型；System 1 模擬、非原生 |
| `manifest-decision.json` | Laya Q8_0（decision） | 429 MiB | 約 72 秒～6.0 分鐘 | 原生 `createSystemOne`，不能聊天 |

`n_ctx` 明寫（SmolLM2/Laya 4096、Qwen2.5-1.5B 16384；wllama 預設 1024，
任何真 agent prompt 都會爆，agent 系統提示加工具定義即超過 4096）；
`n_parallel=1` 讓 chat/decision 在同一 context 序列化；decision 模型
另外 `n_batch=n_ubatch=n_ctx`，整段 prompt 一個 batch 讀完。
儲存配額不足時安裝直接白話報錯（需要多少、清空間或換小模型），
不靜默失敗；小配額環境（例如 tmpfs profile 約 50 MiB）裝不了任何
模型，這是瀏覽器配額，不是 plugin 能繞的。

## System 1 兩條路

1. **Decision GGUF**（Laya 等）：wllama v4 原生
   `createSystemOne({state, questions})`，回 choice/score/noul 與
   probabilities/confidence。這是正路。
2. **一般 instruct GGUF**：handler 每題一次
   `response_format: json_schema` 約束生成（逐題問比一次多題準，
   135M 實測兩題全對）；probabilities 是由選中標籤合成的名目值（1/0）、未校準；
   回應明標 `simulated:true, native:false` 且 confidence 為 0，
   只適合粗路由，信心門檻不可靠它。SmolLM2 與 Qwen2.5 都是這條，
   不是原生 decision 模型；三顆裡只有 Laya 是原生 System 1。

## 實測（2026-12-24，真 UI E2E，Firefox、CPU、無 WebGPU）

- 安裝 `manifest.json`：claim 授權卡、模型資產串流下載 + SHA 驗證、
  OPFS 快取；plugin 頁面載入模型 <10 秒，串流 chat 逐字輸出，
  取消生成即時停止，決策測試 blue/banana 兩題全對。
- 消費者全通：provider `llm://local/v1` 主 UI 聊天、System 1 設定
  測試 `llm://local/systemone`、其他 plugin fetch、guest-net fetch、
  MCP endpoint 走自訂 scheme、redirect 映射回 scheme 逐跳重授權、
  未註冊 scheme fail-closed 白話錯誤。
- 135M 解碼約 45 tok/s（2026-12-23 standalone 實測）；品質僅供介面
  驗證，實用要 Qwen2.5-1.5B 或 decision 模型。
- 另外兩個 manifest 也同日真 UI 驗證：`manifest-qwen2.5-1.5b.json`
  安裝（940 MiB 資產串流 + SHA 驗證）、載入、串流 chat、取消、
  決策兩題全對；`manifest-decision.json`（Laya Q8_0）安裝、載入、
  原生 `createSystemOne` 兩題全對且機率為模型真值
  （blue 0.969、banana 0.935）。
- E2E 的模型/wllama 資產由本機 mirror 供應（與釘選 SHA 相同的
  bytes），不證明 Hugging Face/jsDelivr 的下載速度或可用性。
- WebGPU 未驗（headless Firefox Linux 無 `navigator.gpu`，wllama
  明確 log 後走 CPU）；真 tailnet 未驗；背景（分頁關閉）proxy/LLM
  不能跑，排程明確拒絕——本機模型定位是前景加速。

## 來源與限制

- 來源與授權逐項：
  - `index.html`、`app.js`、三份 manifest：本 repo 撰寫，Apache-2.0
    （repo 根目錄 `LICENSE`）；未改上游程式碼。
  - wllama 4.1.0（ngxson/wllama，`wllama/index.js` +
    `wllama/wllama.wasm`，jsDelivr 固定版本 URL）：MIT；其內含的
    llama.cpp／ggml 亦為 MIT。資產不含授權檔，再散布時須保留其
    MIT 通知。
  - SmolLM2-135M-Instruct Q4_K_M（bartowski GGUF 轉檔，原模型
    HuggingFaceTB/SmolLM2-135M-Instruct）：Apache-2.0。
  - Qwen2.5-1.5B-Instruct Q4_K_M（bartowski GGUF 轉檔，原模型
    Qwen/Qwen2.5-1.5B-Instruct）：Apache-2.0（此尺寸為 Apache-2.0，
    非 Qwen 其他尺寸的限制授權）。
  - Laya Q8_0（ggml-org/Laya-GGUF 轉檔，原模型
    convaiinnovations/laya）：Apache-2.0。
- 模型 URL 風險：三顆模型的 URL 都指向 Hugging Face 的
  `resolve/main/`，**不是 commit 釘選**，上游隨時可換檔、改名、
  設 gated 或下架。SHA-256 釘選保證完整性——內容被換掉時安裝會
  因雜湊不符被拒絕，不會靜默裝到別的模型——但不保證可用性：
  上游一變，安裝就失敗，要等本 repo 更新 manifest 的 URL／SHA
  才能裝。wllama 資產是 jsDelivr 固定版本 URL（`@wllama/wllama@4.1.0`），
  風險較低，但同樣依賴 jsDelivr 與 npm 套件持續存在。安裝需要
  能連到 `huggingface.co` 與 `cdn.jsdelivr.net`；離線或被牆的環境
  裝不了（已安裝的模型在 OPFS 快取，不受影響）。
- 工作區套件上限 2 GiB（資產串流寫 OPFS，不整包進記憶體）；
  companion artifact 路由仍有其上限，大模型請直連下載安裝。
- 記憶體牆：單 tab 約 3–4 GB；長 prompt prefill 是死穴，
  System 1 的 state 要短。
- 串流取消經 host `signal` 傳到 wllama `abortSignal`；生成中途的
  背壓由 host pull 逐塊讀取 SSE body。
- 錯誤全部分類白話（配額、完整性、context 爆、記憶體、模型不符、
  非 decision 模型等），回 OpenAI 形狀 `{error:{message,type,code}}`。
