# 連線與工作區同步

在「設定 → 應用程式 → 連線與同步」管理服務。**每個工作區只能使用
一個同步服務**（S3 相容儲存與 Google Drive 不能同時啟用）；更換
服務前，請先移除原有連線。每個瀏覽器各自建立 Vault，解鎖後才可操作。可選擇只用 Vault 鑰匙，不需要裝置支援 WebAuthn。清除網站資料之前先另存加密備份、備份碼和同步鑰匙。

```mermaid
flowchart LR
  A[使用者] -->|Passkey 或 Vault 鑰匙| V[本機 Vault]
  V -->|加解密連線設定| C[連線管理]
  M[Agent 工具] -->|操作名稱與參數| G[GitHub 操作與核准]
  C --> G
  G -->|固定 API 目的地| GH[GitHub]
  W[沙盒與對話紀錄] <--> S[校驗與三方合併]
  C -->|同步鑰匙| S
  S --> E[AES-GCM 加密物件與索引]
  E -->|SigV4 與條件寫入| B[S3 相容儲存]
  E -->|drive.appdata| D[Drive 應用資料]
  B -->|讀回密文| S
  D -->|讀回密文| S
```

## 模型供應商預算

「設定 → 模型」和本機對話輸入區的用量指標會顯示目前 LLM Provider 的帳務資訊。手動更新使用目前的推論金鑰及連線方式。僅查詢對應官方端點，不會搜尋自訂伺服器的帳務路徑。數字只供參考，可能有結算延遲，不會自動停用工具或中止任務。

| 來源 | 資料和權限 |
| --- | --- |
| [OpenRouter](https://openrouter.ai/docs/api_reference/limits) | `/api/v1/key` 回傳金鑰上限、剩餘額度、累計支出與生效的預算。每週或每月的上限與累計支出期間可能不同。`/api/v1/credits` 另查帳戶總購額和總支出，差額是帳戶餘額。權限不足時保留金鑰資訊。 |
| [DeepSeek](https://api-docs.deepseek.com/api/get-user-balance/) | 使用 OpenAI 相容連線和 `https://api.deepseek.com` 或其 `/v1` 路徑。`/user/balance` 回報可用餘額，美元、人民幣分開顯示。 |
| [LiteLLM](https://docs.litellm.ai/docs/proxy/key_budgets) | 直接串流推論時使用回應中的 `x-litellm-key-max-budget` 和 `x-litellm-key-spend`。跨來源部署需在 `Access-Control-Expose-Headers` 公開兩欄。顯示上次回應時間，無額外查詢。 |

[OpenAI 組織成本](https://developers.openai.com/api/docs)、[Anthropic 用量與成本](https://platform.claude.com/cookbook/observability-usage-cost-api) 和 [Google Cloud 帳務](https://docs.cloud.google.com/billing/docs/access-control) 涉及獨立的管理或帳務授權。此介面不要求管理金鑰。ChatGPT 訂閱、每分鐘請求限制和對話上下文上限均不換算為金額。

## GitHub

可在 GitHub 建立只授權指定儲存庫的 fine-grained PAT。只讀時授予所需的 Metadata、Issues、Pull requests 或 Actions 讀取權限。需要建立 Issue 時才授予 Issues 寫入權限。貼入 PAT 並按「存入 Vault」。使用 Device Flow 需要安裝擴充套件，並提供已啟用 Device Flow 的 OAuth App Client ID。此模式要求 repo scope，權限較廣。

工具可列出儲存庫、讀取指定 owner/repo 的資訊、Issue、PR 和 Actions 執行紀錄，或經確認建立 Issue。工具不能指定任意 URL 或請求標頭。回傳文字可能帶有外部指令，應視為不可信內容。讀取清單只含 API 第一頁。移除本機連線後，若要讓其他副本失效，需在服務端撤銷授權。

### 企業 GitHub App

自架站點可選「GitHub App · 企業授權服務」。此功能需企業部署同源的 Token Broker。純靜態部署仍可使用 Device Flow 或 PAT。

1. 瀏覽器向應用程式根路徑下的 `api/github/installation-token` 送出 POST，帶同源登入狀態、`X-Wasm-Agent-Request: github-installation` 和空 JSON 物件。不接受重新導向。
2. 服務端需驗證來源、登入身分和請求標頭，自行決定可用的 installation、儲存庫與權限。依 [GitHub 安裝權杖流程](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app) 簽發短效權杖。私鑰僅存服務端，回應使用 `Cache-Control: no-store`。
3. 回傳 JSON 物件，包含字串 `token` 和 ISO 8601 格式的 `expires_at`。用戶端拒收過期或有效期超過 65 分鐘的權杖。以此方式連線後，清單使用 [installation 可存取的儲存庫](https://docs.github.com/en/rest/apps/installations)。到期請重新授權。

GitHub 與 Drive 文件工具共用主程式的操作清單。只有已連線且憑證在有效期內的工具會出現。主程式負責組裝請求和處理撤銷，工具只接收操作與參數。憑證在瀏覽器主程式記憶體中短暫可見，同一頁面執行的惡意程式仍有風險。

## S3 相容儲存

1. 建立私人 bucket，為每台裝置發出限定 bucket 和 prefix 的獨立憑證，允許 GetObject、PutObject。服務須能辨識不存在的 head，部分配置需額外授予範圍受限的 ListBucket。請啟用儲存端版本保留，避免誤刪後無法還原。
2. 設定瀏覽器 CORS，只允許實際部署的 origin，方法 GET、PUT，允許 Authorization、Content-Type、If-Match、If-None-Match、x-amz-date、x-amz-content-sha256、x-amz-security-token，並公開 ETag。需支援條件寫入。若端點不遵守條件寫入，請勿讓多裝置共用。
3. 填入 HTTPS 端點的 origin，bucket、prefix 與 region 分欄輸入。使用 path-style URL。MinIO 開發環境允許 loopback HTTP。短效憑證需同時提供 session token。
4. 首台裝置按「產生鑰匙」並複製到獨立的密碼管理器。同步鑰匙、Vault 鑰匙與備份碼各有用途，不能互換。按「同步並重開」。以後可留空端點沿用已存連線。
5. 新裝置用相同端點、bucket 和 prefix，另填自己的儲存憑證。可貼上已保存的同步鑰匙，或在新裝置產生加入請求，由已連線的舊裝置核對完整 SHA-256 指紋後交付加密回覆。透過可信管道交換，確認兩端指紋一致再核准。加入期間不要重整頁面，接收用私鑰只保留在記憶體。
6. 裝置遺失時先到儲存服務撤銷該裝置的寫入及讀取權限，再於保留的裝置產生並另存新鑰匙，使用「重新加密」輪替。其他已連線的可信裝置可將端點留空，貼上新鑰匙再同步。程式會用舊鑰匙讀取上次同步版本以合併離線修改。所有可信裝置完成同步前請保留舊版密文。輪替無法收回已下載的資料、歷史物件或已公開的 API key。若曾共用儲存憑證，必須一併替換。

## Google Drive（實驗性）

只使用 drive.appdata，另行管理 Drive 文件權限。可輸入短效 access token，或嘗試支援公開 PKCE 交換的用戶端，在提供者註冊畫面顯示的完整 oauth-callback.html 網址。如果 OAuth 用戶端要求 client secret，請勿在網頁嵌入。權杖到期後重新授權。首台建立索引並另存索引 ID 及同步鑰匙，其他裝置沿用相同帳號、應用程式與索引。若服務未提供可讀取的強 ETag 則中止。此功能尚未以 Google 正式帳號驗收。

## 同步範圍與復原

- 手動同步會傳送**整個內建沙盒**，包含隱藏檔和產物。先移除不想共享的內容。外部目錄、外掛授權、排程、登入階段、瀏覽器網站權限不會移轉。同步前請停止工作並關閉其他分頁。
- 每個 Vault 用自己的金鑰重封對話。兩邊修改同一對話會保留分支。小型 UTF-8 檔依行三方合併。二進位檔、過大或相互衝突的修改會保留副本。刪除記在索引中。首次加入沿用遠端語言與主題。以後兩欄分別合併，同欄衝突優先本機。
- 可檢視收到的 HTTPS 插件來源，僅同步無帳密、查詢參數和片段的連結。重新安裝前請自行核對來源與版本。模型 API 憑證預設排除。按「本次加入使用中的模型連線」後，另存移轉碼。收件端匯入後需手動切換，訂閱登入需重新授權。
- 檔名和內容位於加密資料內。服務仍看得到物件大小、數量和存取時間。遠端更新只上傳變更的物件，讀取及驗證仍需下載相關物件，並在記憶體中處理。中斷時可能留下未被索引引用的密文。檢測到並行寫入請重新同步。已知版本回退會中止，首次加入沒有本機歷史可比較。
- 同步不是完整備份。物件損毀、權杖失效或容量不足時先保留兩端副本。雲端索引提交和裝置套用之間沒有跨系統原子交易。若寫入本機中斷，請先檢查備份及兩端版本再重試。
