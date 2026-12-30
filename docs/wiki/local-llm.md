# 本機 LLM（wasm）介面

agent 呼叫 wasm 跑的 LLM，走既有連線代理 scheme，不新增 host 介面：
使用者在 plugin 的獨立設定新增綁定 `llm -> http`（manifest 不建議，
不在啟動 JSON 裡），broker 比對設定、換成 http 後交給 handler，handler 在 frame 內用
wllama（llama.cpp 的 WebAssembly 綁定）回答改寫後的 HTTP 請求。
範例、模型表與實測數字見
[examples/local-llm](../../examples/local-llm/README.md)。

```mermaid
flowchart LR
    A["agent / provider / System 1<br/>llm://local/v1 或 llm://local/systemone"] --> R{"host 路由表<br/>scheme → plugin"}
    R --> AU["授權：llm://local + 承載 plugin + method<br/>陌生目的地跳卡"]
    AU -->|"改寫 http://local/...<br/>method/body/signal 原樣"| P["local-llm plugin<br/>wllama wasm + GGUF<br/>模型為釘選資產，OPFS 快取"]
    P -->|"SSE 串流 / JSON<br/>host pull 背壓"| A
```

## 介面對照

| 消費者 | 填法 | plugin 端 |
| --- | --- | --- |
| LLM provider | Base URL `llm://local/v1` | `createChatCompletion`，`stream:true` 回 SSE |
| System 1 | profile Base URL `llm://local/systemone` | decision GGUF 走原生 `createSystemOne`；instruct GGUF 逐題 json_schema 約束生成 |
| 其他 plugin / guest | `fetch('llm://local/v1/chat/completions')` | 同上 |
| 模型清單 | `GET llm://local/v1/models` | 目前內建模型 |
| Embedding | `POST llm://local/v1/embeddings` | 未啟用，回 501 白話說明 |

模型不是 frame 內下載的：plugin network broker 回應上限 16 MiB 且
redirect fail-closed，GGUF 抓不下來。模型是 manifest 裡 SHA-256
釘選的 `workspaceAssets`，安裝器串流寫入 OPFS（即快取）並驗證雜湊；
工作區套件上限因此放寬到 2 GiB（串流寫入、不整包進記憶體，配額
不足白話報錯）。換模型安裝對應 manifest 變體：預設 SmolLM2-135M
（101 MiB）、Qwen2.5-1.5B-Instruct（940 MiB）、Laya decision
（429 MiB），體積與下載時間估計在 plugin 頁面與 README 明標。
`n_ctx` 逐模型明寫：SmolLM2／Laya 4096、Qwen2.5-1.5B 16384，
不用 wllama 預設 1024。

wllama v4 介面要點：OpenAI 形狀 `createChatCompletion`、原生
`createSystemOne({state, questions})`（choice/score/noul +
probabilities/confidence，僅 decision 模型）、`response_format`
json_schema 約束、`abortSignal` 取消、串流 async iterator。推論
**CPU-only**：不設 `n_gpu_layers`、不走 WebGPU（介面上明標 CPU），
速度以 CPU prefill 為準。

## 缺口與邊界

- 背景分頁關閉不能跑（proxy scheme 前景限定，排程明確拒絕）。
- CPU-only 是刻意選擇、不是 fallback：WebGPU 未啟用也未驗證，
  不要假設有 GPU 加速。真 tailnet 未驗（`tail://` 形狀以 echo
  範例驗證）。
- instruct 模型合成的 probabilities 未校準；路由信心要靠
  decision GGUF 的原生輸出，失敗 fallback System 2 既有機制不變。
- provider profile 的 API key 會經過 plugin，授權卡明講；
  本機模型建議不填 key。
- 模型品質與 prefill 速度決定它能當 System 1 還是只能分類；
  135M 實測介面全通、決策兩題全對，但品質僅供驗證，1–3B 或
  decision 模型才有實用品質。
- 錯誤全部分類白話（配額、完整性、context、記憶體、模型不符），
  不靜默、不只丟代碼。
