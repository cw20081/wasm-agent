# 本機 LLM（wasm）介面

agent 呼叫 wasm 跑的 LLM，走既有連線代理 scheme，不新增 host 介面：
plugin 宣告 `proxySchemes: llm:// -> http://`，handler 在 frame 內用
wllama（llama.cpp 的 WebAssembly 綁定）回答改寫後的 HTTP 請求。
範例與實測數字見 [examples/local-llm](../../examples/local-llm/README.md)。

```mermaid
flowchart LR
    A["agent / provider / System 1<br/>llm://local/v1 或 llm://local/systemone"] --> R{"host 路由表<br/>scheme → plugin"}
    R --> AU["授權：llm://local + 承載 plugin<br/>陌生跳卡、過濾詞審核"]
    AU -->|"改寫 http://local/...<br/>method/body/signal 原樣"| P["local-llm plugin<br/>wllama wasm + GGUF<br/>下載/快取/載入自理"]
    P -->|"SSE 串流 / JSON<br/>host pull 背壓"| A
```

## 介面對照

| 消費者 | 填法 | plugin 端 |
| --- | --- | --- |
| LLM provider | Base URL `llm://local/v1` | `createChatCompletion`，`stream:true` 回 SSE |
| System 1 | endpoint `llm://local/systemone` | decision GGUF 走原生 `createSystemOne`；instruct GGUF 走 json_schema 約束生成 |
| 其他 plugin / guest | `fetch('llm://local/v1/chat/completions')` | 同上 |
| Embedding | `POST llm://local/v1/embeddings` | `createEmbedding`（模型需 embeddings 模式載入） |

wllama v4 介面要點：OpenAI 形狀 `createChatCompletion` /
`createCompletion` / `createEmbedding` / `createRerank`、原生
`createSystemOne({state, questions})`（choice/score/noul +
probabilities/confidence，僅 decision 模型）、`response_format`
json_schema 與 GBNF grammar 約束、`abortSignal` 取消、串流 async
iterator、OPFS 快取與多連線下載、超過 4 GB 模型多 wasm instance
分片、CPU+WebGPU 混合（`n_gpu_layers`）。

## 缺口與邊界

- 背景分頁關閉不能跑（proxy scheme 前景限定，排程明確拒絕）。
- OPFS 小配額寫不下大模型；handler 用 fetch + blob 載入繞過，
  每次啟動重下載，或配額足夠時改 `loadModelFromUrl`。
- instruct 模型合成的 probabilities 未校準；路由信心要靠
  decision GGUF 的原生輸出，失敗 fallback System 2 既有機制不變。
- provider profile 的 API key 會經過 plugin，授權卡明講；
  本機模型建議不填 key。
- 模型品質與 prefill 速度決定它能當 System 1 還是只能分類；
  135M 實測介面全通但 decision 答錯一題，1–3B 才有實用品質。
