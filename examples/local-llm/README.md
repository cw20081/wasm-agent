# Local LLM (wllama connection-proxy example)

agent 呼叫 wasm 跑的 LLM，不需要新接口：沿用連線代理 scheme。
本 plugin 在 manifest 宣告 `proxySchemes: llm:// -> http://`，host 把
`llm://local/v1/...` 改寫成 `http://local/v1/...` 交給 plugin 的
`wasmAgentProxy.onFetch` handler；handler 不連網路，直接用 frame 內的
wllama（llama.cpp 編成的 WebAssembly，GGUF 模型）生成回應。全部 HTTP
消費者都能走：

- LLM provider Base URL 填 `llm://local/v1`：OpenAI chat 形狀，串流 SSE。
- System 1 endpoint 填 `llm://local/systemone`：decision 形狀
  `{state, questions}` → `{answers}`。
- 其他 plugin / guest：`fetch('llm://local/v1/chat/completions')`。
- `POST llm://local/v1/embeddings`：需以 embeddings 模式載入的模型。

模型下載、快取、載入全是 plugin 自己的事（同代理 plugin 的登入/隧道）：
`app.js` 的 `MODEL` 設定 GGUF URL 與預期 SHA-256，下載經 host network
broker（陌生網域授權卡照舊），雜湊不符拒絕載入。目的地授權以
`llm://local` + 承載 plugin 為單位，陌生目的地跳卡、過濾詞審核照舊；
provider 流量帶的 API key 會經過 plugin，授權卡會明講——本機模型不需
key，建議該 profile 不填 key。

## System 1 兩條路

1. **Decision GGUF**（LFM3-D1 / CLEF 家族）：wllama v4 原生
   `createSystemOne({state, questions})`，回 choice/score/noul 與
   probabilities/confidence，一次 prompt 答多題。這是正路。
2. **一般 instruct GGUF**：handler 以 `response_format: json_schema`
   約束一次 chat 生成，格式保證正確；probabilities 是由選中標籤合成的
   名目值、未校準，只適合粗路由，信心門檻不可靠它。

## 實測（2026-12-23，headless Firefox、CPU、2 threads、無 WebGPU）

SmolLM2-135M-Instruct Q4_K_M（105,454,432 bytes，下載 32 秒）：

- 載入（fetch 本機 + loadModel）：5.2 秒；cross-origin isolated 成立
  （多執行緒需要，wasm-agent 本來就有 COOP/COEP）。
- 串流 chat：首字 660 ms，解碼約 45 tok/s。
- json_schema decision：747 ms，格式正確，但 135M 答錯一題
  （fruit 選 apple）——介面通、品質要 1–3B 或 decision 模型。
- `createSystemOne` 對非 decision 模型明確拒絕：
  `This model is not a decision model`，不假裝能答。
- OPFS 快取在小配額環境（headless profile 約 50 MB）寫入 105 MB 模型
  會 `QuotaExceededError`；`useCache:false` 仍寫。handler 因此用
  fetch + `loadModel([blob])` 繞過，代價是每次啟動重下載；配額足夠的
  環境可改回 `loadModelFromUrl` 吃 OPFS 快取。

## 來源與限制

- 上游：wllama 4.1.0（ngxson/wllama，llama.cpp wasm 綁定），資產以
  SHA-256 釘選 jsDelivr 固定版本 URL；模型 bartowski GGUF 轉檔，
  SmolLM2 為 HuggingFaceTB、Apache-2.0。本 repo 變更只有 `app.js`
  handler 與 manifest，未改上游。
- 背景（分頁關閉）不能用：同其他 proxy scheme，排程明確拒絕；
  extension service worker 無可靠 WebGPU，本機模型定位是前景加速。
- WebGPU：wllama 支援 CPU+WebGPU 混合與 `n_gpu_layers`，本次 headless
  Firefox Linux 無 `navigator.gpu`，未驗；桌面 Chrome 應更快。
- 記憶體牆：單 tab 約 3–4 GB，實務上限 7–8B q4；長 prompt prefill
  是死穴，System 1 的 state 要短。
- 串流取消經 host `signal` 傳到 wllama `abortSignal`；生成中途的
  背壓由 host pull 逐塊讀取 SSE body。
