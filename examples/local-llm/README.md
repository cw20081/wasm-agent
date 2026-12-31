# Local LLM：一份 plugin，多個工作區 GGUF

安裝 `examples/local-llm/manifest.json`（2.0.0）。安裝器驗證同一份 wllama 4.1.0 JS/WASM 的 SHA-256，不下載權重。模型不需另寫 plugin 或 manifest。引擎是瀏覽器內的 llama.cpp/WASM。實測在無 GPU 的 Chromium 執行；實際支援哪些架構、量化型別或硬體加速，取決於此引擎版本與瀏覽器。載入不相容權重會回報錯誤，不會改用其他模型或雲端。

1. 將有權使用的單檔 GGUF 放入選定的本機工作區資料夾（例如資料夾內的 `models/chat.gguf` 對應 `/workspace/models/chat.gguf`），或使用已存於瀏覽器工作區的檔案。大型 GGUF 不要當作一般對話附件上傳。
2. 設定 → 擴充功能 → local_llm 啟動參數，儲存模型清單並單獨授權讀取選取的工作區檔案。預設清單為空。此檔案授權限目前解鎖的工作區：鎖定 Vault、重開頁面或切換工作區後，需在這裡再次儲存並確認；既有設定不會自行授權。例：
   ```json
   {
     "models": [
       {"id":"chat-fast","modelPath":"/workspace/models/chat.gguf","mode":"chat","nCtx":4096,"nParallel":2},
       {"id":"route","modelPath":"/workspace/models/decision.gguf","mode":"decision"}
     ],
     "maxResidentModels":2,
     "idleSeconds":60
   }
   ```
3. 在 plugin 設定綁定內部 scheme（例如 `llm` → `http`）。Provider 使用 `llm://local/v1` + 精確 model ID；System 1 使用 `llm://local/systemone` + 其 ID。面板的測試選單不影響其他呼叫者。設定中「私有推論伺服器」的模型探索按鈕目前不適用於內部 scheme，請直接填入設定的 ID。從舊版 1.x 升級：模型檔不會自動搬到工作區；匯入自己的權重，配置與舊 provider 同名的 ID，即可保留 provider 設定。

| mode | 支援端點 |
| --- | --- |
| chat（預設） | /v1/chat/completions；也可回答 System 1，採結構化生成，標明 simulated 非原生機率 |
| decision | /systemone、/v1/systemone：原生 createSystemOne，需要相容 decision 權重 |
| embedding | /v1/embeddings：實際 createEmbedding，需要相容 embedding 權重；支援文字與文字陣列；可依模型指定 pooling：unspecified（預設）、mean、cls 或 last |

`GET /v1/models` 回傳設定而不載入引擎。推論必須指定 `model`。模型名稱不決定用途，請求中不能指定路徑。首次使用時直接傳入唯讀 File 快照並驗證 GGUF 檔頭，**不走通用 16 MiB 二進位交換 API**。檔頭不是內容完整性證明；相容性最後仍以實際 llama.cpp 載入及推論為準。

**呼叫範圍**：直接的 sub-agent plugin 工具依工作範圍隔離；`llm://` 是另外選定的共用推論服務。兩個 sub-agent 呼叫同一個服務的同一個 model，同一份模型權重可被重用，不代表共用對話工作區。每個請求自帶完整 messages、獨立 request ID 和取消訊號，不把 agent 的可變狀態寫進共用 JS 全域。

**並行與記憶體**：同一執行範圍內，不同 model ID 各有 Wllama instance、Worker、context 與工作佇列。相同模型的 `nParallel` 表示同一組權重可同時處理的推論 slots，與模型數無關。參數也接受 wllama 原名 `n_parallel`、`n_ctx`、`n_threads`、`pooling_type`；若同時填寫互相矛盾的名稱會拒絕載入。聊天範圍 1–8，decision 和 embedding 限 1。預設 `nCtx:4096` 為總 context，聊天使用獨立的 sequence cache，並行時每個 slot 可用量較少；`nThreads:1`，可設定 1–8（多執行緒須瀏覽器環境支援）。不以 JS 保管共用的對話歷史。取消串流只影響該次請求；原生 decision 不支援即時中止，會等完成才釋放 slot、丟棄結果。

`maxResidentModels`（1–8）包含載入及釋放中的引擎。全忙則排隊，不強制中斷，最多等待 64 次呼叫。閒置 `idleSeconds`（1–3600）釋放。這是**每個執行範圍**的上限，不是瀏覽器整體 RAM 配額；另一個獨立 plugin runtime 若自行載入同個模型，仍可能再占用一份記憶體。另需為權重、KV cache、WASM heap 保留空間。

單元測試：`node --test tools/tests/local-llm*.test.mjs`。真實瀏覽器推論：參見 `tools/tests/local-llm-real-browser.py`（自行準備測試權重與釘選引擎；不自動抓外部模型）。完整發行版 UI、授權與 proxy 請求：`tools/tests/local-llm-host-e2e.py`。

引擎授權：`LICENSE-wllama.txt`（MIT，Xuan Son NGUYEN）。使用者選擇的模型各有獨立授權。
