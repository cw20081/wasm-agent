# TinyASR 離線語音轉文字

**同一個 TinyASR WASM 引擎，由啟動 JSON 選模型，不必為每個模型另作 manifest。** 未安裝或未選取時聊天與 App 仍使用瀏覽器語音。TinyASR 只提供 STT，不是 TTS、錄音機或發音評分器。

1. 在「設定 → 擴充功能 → WASM Plugin」安裝 [manifest.json](./manifest.json) 的 raw HTTPS URL，例如 `https://raw.githubusercontent.com/cw20081/wasm-agent/<commit>/examples/tinyasr/manifest.json`。只含固定版引擎與 Silero VAD（約 2.7 MiB），不會自動抓取聲學模型。
2. 將相容權重放入工作區，在外掛啟動設定填入路徑並核准確切的檔案。例如：
   ```json
   {"modelPath":"/workspace/models/自選模型.tzf.gz"}
   ```
   一次安裝也能依語言選不同權重：
   ```json
   {
     "languageModels": {
       "en": "/workspace/models/multilingual.tzf.gz",
       "zh": "/workspace/models/mandarin.tzf"
     },
     "vadPath": "silero_vad.onnx.gz"
   }
   ```
   先找確切語系，再找中文書寫系統（例如 `zh-Hant`）、基礎語言，最後才用 `modelPath`。這是檔案選擇，不是語言辨識；語言是否可用由引擎和實際權重決定。
3. 在「設定 → 模型 → 語音供應商」將 STT 改成 WASM Plugin 並選 `js_transcribe` 和語言，例如 `zh-TW`。TTS 獨立設定。聊天及支援語音的 App 共用；宿主傳入 mono PCM16、16 kHz WAV，外掛不會自行開啟麥克風或取得金鑰。

聲學模型須為此版 TinyASR 的 `.tzf` 或 `.tzf.gz`；VAD 為相容的 Silero `.onnx` 或 `.onnx.gz`。此外掛為避免記憶體耗盡，限制模型 192 MiB、VAD 16 MiB（輸入及解壓後均適用）；這不是宿主工作區的檔案上限。只接受套件內的相對路徑或經宿主核准的 `/workspace/...` 檔案快照，不接受遠端 URL，不會開放整個資料夾。

需要一鍵取得已驗證的示範模型時，原來的 [manifest-en.json](./manifest-en.json)（英西義葡，含引擎約 33.4 MiB）及 [manifest-zh.json](./manifest-zh.json)（中文簡繁，約 38.2 MiB）仍可安裝。這兩者只是帶預設權重的捷徑，共用同一引擎、相同外掛 ID，不是必要的模型登錄表。兩份 manifest 內有固定權重的來源與 SHA-256；自備模型須另行確認格式、來源及授權。

## 為什麼是 v2 Web/WASM package？

[上游固定版本](https://github.com/dkaraush/tinyasr/tree/c2e03f26442ab2e4b9e14c3919a85eede2f86d84) 的單執行緒 WASM 有 `env.now` 匯入，辨識需要模型記憶體、16 kHz PCM、session/file API；並非 v1 `pointer-length` 的單一 UTF-8 函式。這裡沒有開放額外 WASM imports 或擴大全站插件權限。v2 專屬 opaque iframe 裡的固定 JS adapter 把已驗證資產交給單執行緒 Web Worker + WASM；聲學推論確實由原版 WASM 執行。無需 SharedArrayBuffer、跨源隔離、多執行緒、GPU 或 API 帳號。

`wasm_ui_tinyasr__js_transcribe({ audioBase64, mimeType: "audio/wav", language: "zh-TW" })` 回傳 `{text, language, words:[{text,start,end}]}`（時間單位秒）。輸入上限 20 秒、16 kHz mono signed PCM16；過長、不支援的語言/格式一律回報失敗。中文字可含逐字時間，不代表音素或發音品質分數。首次呼叫須解壓載入模型。同一個外掛實例每次只載入一組模型／VAD：重複使用相同模型可保溫，切到其他語言對應的權重時會先釋放舊模型，閒置 60 秒銷毀 worker。模型路徑的選擇不是多模型平行推論。不保證所有裝置效能；安裝檔大小不等於 RAM。

## 來源、授權及重新驗證

- TinyASR Rust runtime 與語言模型（包括這裡引用的 INT4 模型）：[固定版 README](https://github.com/dkaraush/tinyasr/blob/c2e03f26442ab2e4b9e14c3919a85eede2f86d84/README.md)、[授權](https://github.com/dkaraush/tinyasr/blob/c2e03f26442ab2e4b9e14c3919a85eede2f86d84/LICENSE) 均為 Apache-2.0；另見 [Telegram 模型卡](https://huggingface.co/TelegramMessenger/TinyASR)、[作者確認](https://github.com/dkaraush/tinyasr/issues/80)。沒有引用舊版 crates.io 套件、修改引擎或提交模型二進位。保留 `LICENSE-TinyASR.txt`。
- VAD 為上游發行檔中的 Silero VAD，保留 [Silero Team 的 MIT 通知](https://github.com/snakers4/silero-vad/blob/446da2ad95fc90d67a3b12e12ea3f5410b9b3ec4/LICENSE) 於 `LICENSE-Silero.txt`。訓練資料與傳入的錄音不因模型授權而重新授權。
- 預設不執行示範程式碼或遠端 glue。引擎、套件隨附模型、VAD、顯示頁/adapter、授權檔的 SHA-256 都列在對應 manifest，安裝時核對；自行選入的工作區權重不在 manifest 完整性檢查內。WASM/模型 URL 固定至上游完整 SHA。套件資料由既有宿主管理，不為此功能建立另外一套快取或秘密儲存庫。
- 重跑整合測試：專案需已建立 browser-ui WIT bridge（`sh tools/build-ui.sh`）、Node/Playwright、Chromium 及含 flite 的 ffmpeg。從兩個示範 manifest 的固定 URL 取得四個資產，留在本機測試目錄（不進 git）。執行：

  ```sh
  TINYASR_ASSETS=/path/to/pinned/assets TINYASR_BOTH=1 \
  CHROMIUM_EXECUTABLE=/path/to/chromium node examples/tinyasr/smoke.cjs
  ```

  測試以同 bytes、同 SHA 的本機鏡像驗證 OPFS 安裝、正式 manifest 驗證、WIT bridge、沙箱下的 worker 與英文逐字轉錄；不需任何服務金鑰。這是插件整合測試，不是各手機、不同口音、真麥克風或上游下載可用性基準。


可選的真人普通話回歸測試使用 [FunASR 官方 quick start](https://github.com/modelscope/FunASR) 的 [公開示範樣音](https://isv-data.oss-cn-hangzhou.aliyuncs.com/ics/MaaS/ASR/test_audio/asr_example_zh.wav)，**不**隨本套件散布。將 `TINYASR_MANDARIN_SAMPLE` 指向本地檔案且設 `TINYASR_BOTH=1` 即可測試；腳本核對 SHA-256 後才使用。它驗證這個 5.55 秒樣本的繁體詞彙及語言標記，並非整體正確率評測。插件以固定 schema 傳出時間，不會把上游每字的內部排版欄位混入結果。

單引擎測試：`node --test examples/tinyasr/model-params.test.cjs`；將上述四個模型／引擎資產及真人樣音放入同一目錄後以 `TINYASR_ASSETS=/path/to/assets node examples/tinyasr/engine-smoke.cjs` 驗證任意檔名、gzip／raw 權重並執行中英文辨識。雙模型的 Chromium 整合測試以宿主的確切檔案授權 API 準備已選檔案，不代表手動操作了設定頁。

完整設定頁 E2E（需完整 Trunk 發行目錄）：`DIST=app/dist-release TINYASR_ASSETS=/path/to/assets OUTPUT=/tmp/tinyasr-ui node examples/tinyasr/settings-e2e.cjs`。此測試只預放測試權重，從正式設定頁安裝引擎、先拒絕後同意讀取單一檔案、指定 STT，再以瀏覽器測試麥克風錄入英文語音；截圖顯示實際路徑、供應商及結果，不是錄到使用者本人。
