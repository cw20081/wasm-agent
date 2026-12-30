# TinyASR 離線語音轉文字

這是**按需安裝**的 wasm-agent v2 工作區外掛。使用者自己安裝才下載引擎和模型；未安裝、未選取時，聊天與 App 繼續使用原有的瀏覽器語音功能。它提供 STT，不提供 TTS、錄音機、聲紋辨識或發音評分。

1. 在「設定 → 擴充功能 → WASM Plugin」匯入本目錄其中一個 manifest 的 **raw HTTPS URL**。測試 PR 時請選該 PR 的 commit，而非 main。例如將 `<commit>` 換成完整提交 SHA：
   `https://raw.githubusercontent.com/cw20081/wasm-agent/<commit>/examples/tinyasr/manifest-zh.json`。
2. 到「設定 → LLM Provider」將 STT 切到已啟用的 WASM Plugin，選取 TinyASR 的 `js_transcribe`，填入該語言包支援的辨識語言（例如 `zh-TW` 或 `en-US`）；App 也可在單次請求指定語言。TTS 獨立選擇，可維持瀏覽器。
3. 在對話或支援語音的 App 按錄音並完成錄製。宿主負責取得同意並送出 mono PCM16、16 kHz WAV；外掛只接收這次提供的音訊，不存檔、不取用麥克風，也不接收金鑰。

| 安裝清單 | 語言 | 安裝下載約（含引擎及 VAD） |
| --- | --- | --- |
| `manifest-zh.json` | 中文繁體／簡體；zh-TW → zh-Hant | 38.2 MiB |
| `manifest-en.json` | 英、西、義、葡 | 33.4 MiB |
| `manifest.json` | 以上兩包 | 68.9 MiB |

三者是同一外掛的不同模型配置，不要平行安裝。換版本後請確認 STT 設定指向新版本。上游支援的其他語言並未在本範例提供。每次只使用一種明確選定的語言；不自動猜語言、不將失敗的音訊改送雲端。完成安裝後，runtime 只讀取已驗證的本地資產；安裝或更新仍需要連線及足夠的瀏覽器儲存配額。可以自行託管同一套檔案，保留 SHA-256。

## 為什麼是 v2 Web/WASM package？

[上游固定版本](https://github.com/dkaraush/tinyasr/tree/c2e03f26442ab2e4b9e14c3919a85eede2f86d84) 的單執行緒 WASM 有 `env.now` 匯入，辨識需要模型記憶體、16 kHz PCM、session/file API；並非 v1 `pointer-length` 的單一 UTF-8 函式。這裡沒有開放額外 WASM imports 或擴大全站插件權限。v2 專屬 opaque iframe 裡的固定 JS adapter 把已驗證資產交給單執行緒 Web Worker + WASM；聲學推論確實由原版 WASM 執行。無需 SharedArrayBuffer、跨源隔離、多執行緒、GPU 或 API 帳號。

`wasm_ui_tinyasr__js_transcribe({ audioBase64, mimeType: "audio/wav", language: "zh-TW" })` 回傳 `{text, language, words:[{text,start,end}]}`（時間單位秒）。輸入上限 20 秒、16 kHz mono signed PCM16；過長、不支援的語言/格式一律回報失敗。中文字可含逐字時間，不代表音素或發音品質分數。首次呼叫須解壓載入模型；同一次工作階段重複呼叫可共用 worker 及單一模型，閒置 60 秒釋放。不保證所有裝置效能；安裝檔大小不等於 RAM。

## 來源、授權及重新驗證

- TinyASR Rust runtime 與語言模型（包括這裡引用的 INT4 模型）：[固定版 README](https://github.com/dkaraush/tinyasr/blob/c2e03f26442ab2e4b9e14c3919a85eede2f86d84/README.md)、[授權](https://github.com/dkaraush/tinyasr/blob/c2e03f26442ab2e4b9e14c3919a85eede2f86d84/LICENSE) 均為 Apache-2.0；另見 [Telegram 模型卡](https://huggingface.co/TelegramMessenger/TinyASR)、[作者確認](https://github.com/dkaraush/tinyasr/issues/80)。沒有引用舊版 crates.io 套件、修改引擎或提交模型二進位。保留 `LICENSE-TinyASR.txt`。
- VAD 為上游發行檔中的 Silero VAD，保留 [Silero Team 的 MIT 通知](https://github.com/snakers4/silero-vad/blob/446da2ad95fc90d67a3b12e12ea3f5410b9b3ec4/LICENSE) 於 `LICENSE-Silero.txt`。訓練資料與傳入的錄音不因模型授權而重新授權。
- 預設不執行示範程式碼或遠端 glue。引擎、各模型包、VAD、顯示頁/adapter、授權檔的 SHA-256 都列在 manifest，安裝時核對。WASM/模型 URL 固定至上游完整 SHA。套件資料由既有宿主管理，不為此功能建立另外一套快取或秘密儲存庫。
- 重跑整合測試：專案需已建立 browser-ui WIT bridge（`sh tools/build-ui.sh`）、Node/Playwright、Chromium 及含 flite 的 ffmpeg。從 manifest 的固定 URL 取得四個資產，留在本機測試目錄（不進 git）。執行：

  ```sh
  TINYASR_ASSETS=/path/to/pinned/assets TINYASR_BOTH=1 \
  CHROMIUM_EXECUTABLE=/path/to/chromium node examples/tinyasr/smoke.cjs
  ```

  測試以同 bytes、同 SHA 的本機鏡像驗證 OPFS 安裝、正式 manifest 驗證、WIT bridge、沙箱下的 worker 與英文逐字轉錄；不需任何服務金鑰。這是插件整合測試，不是各手機、不同口音、真麥克風或上游下載可用性基準。


可選的真人普通話回歸測試使用 [FunASR 官方 quick start](https://github.com/modelscope/FunASR) 的 [公開示範樣音](https://isv-data.oss-cn-hangzhou.aliyuncs.com/ics/MaaS/ASR/test_audio/asr_example_zh.wav)，**不**隨本套件散布。將 `TINYASR_MANDARIN_SAMPLE` 指向本地檔案且設 `TINYASR_BOTH=1` 即可測試；腳本核對 SHA-256 後才使用。它驗證這個 5.55 秒樣本的繁體詞彙及語言標記，並非整體正確率評測。插件以固定 schema 傳出時間，不會把上游每字的內部排版欄位混入結果。
