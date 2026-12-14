# 靜態部署與隔離標頭

先在 `app/` 執行 `trunk build --release --public-url /local/wasm-agent/ --dist ./dist`，再將 `app/dist/` 發布到對應路徑。公開 URL 要與實際掛載路徑一致，並使用 HTTPS（本機 localhost 可供開發）。以支援 WebAssembly 的 MIME type 提供 `.wasm`。

部分 WASM plugin 需要跨來源隔離。在入口文件的 HTTP 回應加入：

```http
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
Cross-Origin-Resource-Policy: same-origin
```

載入後在 Console 檢查 `crossOriginIsolated` 為 `true`，並檢查所有 JS、WASM、字型與 Worker 都成功載入。跨來源資源需滿足 CORS 或 CORP；COOP 也會影響 popup 的 opener。這些標頭不會替 provider 或遠端 Goose 解決 CORS。

## nginx

在 HTTPS `server` 中針對實際目錄設定，例如：

```nginx
location /local/wasm-agent/ {
    alias /srv/www/wasm-agent/;
    index index.html;
    add_header Cross-Origin-Opener-Policy "same-origin" always;
    add_header Cross-Origin-Embedder-Policy "require-corp" always;
    add_header Cross-Origin-Resource-Policy "same-origin" always;
    add_header X-Content-Type-Options "nosniff" always;
}
```

確認主機已在 `mime.types` 將 `.wasm` 設為 `application/wasm`。`alias` 路徑必須指向已發布的 dist，並配合環境的其他標頭設定。使用現有 Goose `/acp` 時，可參考 [nginx-acp.conf](nginx-acp.conf) 關閉 SSE 緩衝。

## Cloudflare Pages

把下列 `_headers` 放進發布目錄，路徑換成實際的 public URL：

```text
/local/wasm-agent/*
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: require-corp
  Cross-Origin-Resource-Policy: same-origin
  X-Content-Type-Options: nosniff
```

Pages 的 `_headers` 套用於靜態資產；如果由 Pages Functions 或 Worker 回傳頁面，需在該回應自行設定。參見 [Cloudflare Pages 文件](https://developers.cloudflare.com/pages/configuration/headers/)。

## GitHub Pages

1. 在 GitHub repository 的 **Settings → Pages → Build and deployment**，將 Source 設為 **GitHub Actions**。
2. 將 `.github/workflows/pages.yml` 合併並推送到 `main`。每次推送 `main` 時，Actions 會安裝依賴、以 Trunk release 建置，再發布 `app/dist`。也可從 Actions 頁面手動執行 workflow。
3. 在 Actions 的部署紀錄開啟 Pages 網址。工作流程會依 Pages 設定自動帶入路徑，例如 `/wasm-agent/`。建置失敗時可在 Actions 的 build job 查看日誌。

推送至 `main` 且建置成功後，工作流程也會建立 Git tag 與 GitHub 預發行版本。版本基準取自根目錄 `Cargo.toml` 的 `[workspace.package] version`，再加上 workflow 執行編號，例如 `v0.1.0-build.12`。每次推送都會產生新版本；重跑同一次 workflow 會更新相同 Release 的附件。手動執行 workflow 只建置及部署 Pages，不會發版。Release 使用 GitHub 自動產生的變更紀錄，附件 `wasm-agent-pages.zip` 是依目前 GitHub Pages 路徑建置的靜態網站；部署到其他路徑需要重新以對應的 `--public-url` 建置。

Release job 使用內建 `GITHUB_TOKEN` 的 `contents: write` 權限，不需要另建個人存取權杖；若 repository 的 Actions 政策或 tag 保護規則禁止寫入，必須調整相關設定。此功能須先將 workflow 合併至 `main` 才會在 GitHub 生效；沒有設定 GitHub Pages 的 repository 須先完成上方的 Pages 設定。

GitHub Pages 不能由 repository 設定自訂回應標頭。需要跨來源隔離時，請在自有網域前的反向代理或 CDN 設定上述三個標頭，並對入口文件、Worker 與 plugin frame 的回應檢查標頭。直接使用 Pages 時請在 Console 檢查 `crossOriginIsolated`。若為 `false`，需要 SharedArrayBuffer 的多執行緒 plugin 無法使用。

GitHub 公開 repository 使用標準 GitHub-hosted runner 的 Actions 執行時間免費，並受 GitHub Pages 與 Actions 的使用限制約束。其他 repository 可依帳號方案產生費用，請確認 [GitHub Actions 計費](https://docs.github.com/en/billing/concepts/product-billing/github-actions)。

## CSP 與外部連線

建置後可根據實際允許的連線網域產生候選 CSP：

```sh
python3 tools/generate-csp.py app/dist/index.html \
  --connect https://api.openai.com \
  --connect https://goose.example
```

可重複 `--connect` 加入直接連線的 provider、MCP、ACP origin；必須是完整 origin，不能包含路徑或萬用字元。將輸出設為 HTTP `Content-Security-Policy` 回應標頭，或先以 `Content-Security-Policy-Report-Only` 驗證。工具對建置產出的 inline script 計算 hash；每次變更 index 後應重新產生。候選規則允許 WASM 編譯並允許 inline style 以支援現有 UI，因此不是最嚴格的 CSP。Extension 或 userscript 自己發出的請求另受各自權限限制。

CSP 是 HTTP 回應標頭，無法由執行中的網頁動態放寬。更換 provider 或 server 網域時，必須同步更新部署端 `connect-src`。啟用前請以瀏覽器驗證登入、推論、遠端 session、Worker 和更新；不同 provider 的授權／網路需求與目標裝置仍需實測。

## 通用遠端 ACP

若使用原生 Goose，以平常的 Goose 帳號和資料目錄啟動 `goose serve`。設定驗證密鑰及允許的 Web App origin，並對外提供 HTTPS。原帳號的資料目錄會提供既有對話，容器需掛載相同資料。

ACP 伺服器設定可連接支援 ACP v1 的 HTTP 端點。輸入端點、遠端的絕對工作目錄與憑證。憑證欄位輸入完整的 `Bearer <token>` 會使用 Authorization，其他值沿用 Goose 的 X-Secret-Key。若代理不公告 session/list 或 loadSession，先從 ACP 區塊開新對話。

端點可以直接以 POST 回傳 JSON-RPC JSON，或以 POST 的 SSE 傳送事件及對應的 JSON-RPC 回覆。使用 Goose 相容的連線 SSE 時，初始化回應須包含 Acp-Connection-Id，跨來源也需將其列在 CORS exposed headers。跨來源端點須允許應用程式 origin 與實際使用的請求標頭。

ACP v1 的標準傳輸是 stdio。僅提供 stdio 的代理需要由主機上的橋接程式啟動並轉送 ACP 訊息，瀏覽器只連到橋接的 HTTP 端點。ACP 版本、認證和各 CLI adapter 必須個別驗證。參見 [ACP 傳輸規格](https://agentclientprotocol.com/protocol/v1/transports)。

只提供 stdio 的代理可使用 `node tools/acp-stdio-gateway.mjs /absolute/path/to/acp-adapter [args…]`。在部署環境設定 `ACP_GATEWAY_ORIGIN`（Web App 的完整 origin）、`ACP_GATEWAY_TOKEN`（隨機長憑證）與選用的 `ACP_GATEWAY_PORT`（預設 3285）。閘道只監聽主機 loopback，遠端使用時從 HTTPS 反向代理轉發 `/acp`，保留 Origin、Authorization，並關閉 SSE 緩衝。應用的 ACP 伺服器設定填寫這個 HTTPS 端點與 `Bearer <token>`。請為各代理使用它公開支援的 ACP adapter，並在代理所在主機完成登入。每個連線有自己的子程序，子程序的主機工作目錄與權限由部署者設定。

在 **設定 → 代理 → ACP 伺服器** 儲存多個具名端點。側欄 ACP 下拉選單選擇對話清單的來源。由本機代理呼叫 `list_acp_servers` 可查看名稱，再用 `delegate_acp` 傳入 `{"server":"伺服器名稱","task":"委派內容"}`。委派逐次審核，核准後只傳任務文字並建立獨立對話。若未設定絕對工作目錄，會從端點宣告可列出的既有對話取得，沒有可用路徑時會提示設定。遠端提出額外權限要求時，瀏覽器會拒絕，遠端程序仍依主機的使用者、沙盒及工具政策運作。

常用 adapter 可在 ACP Registry 查找。Claude Code 使用 Claude Agent ACP，Codex 使用 Codex ACP，Google Antigravity 使用該 Registry 提供的發行檔。安裝在閘道所在的主機，將 adapter 的絕對路徑或其執行指令和參數傳給閘道。HTTP 端點若支援匿名連線，可留空憑證。切換到新端點不會沿用舊端點的憑證。參見 [ACP Registry 協定矩陣](https://github.com/agentclientprotocol/registry/blob/main/.protocol-matrix/latest.md)、[Claude Agent ACP](https://github.com/agentclientprotocol/claude-agent-acp) 與 [Codex ACP](https://github.com/agentclientprotocol/codex-acp)。

## 本機 Agent 背景工作

在 **設定 → 代理 → 背景工作** 開啟本機背景執行。設定頁可查看執行狀態與結果。關閉開關會暫停排程並丟棄待接續、待執行的工作。已開始的背景回合可執行到期限。

- **排程**。在一般本機對話請 Agent 建立、列出或移除排程。例「請把 `.goose/recipes/daily-report.yaml` 從明天上午九點開始，每隔一天執行，時區台北」。Agent 用 `manage_schedule` 讀取 Recipe、驗證參數並建立排程，寫入前會請求批准。支援單次或固定分鐘間隔。晚到的喚醒只執行一次，然後跳到下一個未來時段。保留的是建立時驗證並渲染的 Recipe，修改 Recipe 後需重建排程。相較於 [Goose 排程](https://goose-docs.ai/docs/guides/goose-cli-commands/)，瀏覽器版目前採開始時間與固定間隔。
- **關閉分頁**。本機文字回合在開始時保存一份加密的接續資料。Service Worker 確認原頁面已離開後會在可用喚醒時接續。重新開原對話後會將回覆寫入原 Session。已完成或手動停止的回合會撤銷接續。模型從已保存的文字上下文重新推論。在前景執行中的工具、附件與審核流程需要原頁面。
- **結果與通知**。排程的每次執行各有一個本機對話，首次開啟時從佇列匯入。未完成對話的結果回到原對話。通知可導向該對話，Vault 鎖定時先顯示解鎖頁。詳見[背景工作定義](../SPEC.md#背景工作與資料保護)。

App 只需部署 Trunk 靜態產物。背景工作的執行位置由 Provider 連線方式決定：

- **直連**由網站的 classic Service Worker 載入 Goose WASM 和 broker，向允許 App origin 的 API 發送請求。可讀同源的沙盒工作區。
- **Extension**在主頁開啟時，透過既有頁面與擴充功能通訊提交任務。Chromium 的 extension Service Worker 或 Firefox 的非持久背景腳本，從擴充功能套件載入同一份 Goose WASM，透過瀏覽器 alarm 執行排程。完成後重新開啟 App 即可取得加密保存的結果。執行期間沒有 App 分頁。網站的 OPFS 屬於另一個 origin，Extension 工作使用已渲染的 Recipe、任務與交接的文字上下文。
- **Userscript**使用管理器注入頁面的 GM 網路 API，適用於開啟 App 時的推論。關閉唯一頁面後，請選擇直連或 Extension 執行背景工作。

網站背景資料與 Extension 背景資料分別保存在各自的 IndexedDB。任務、選定的 API 憑證與結果以 AES-GCM 加密，金鑰為不可匯出的瀏覽器 CryptoKey。背景工作獲得的是本次工作所需的憑證。ChatGPT Extension 背景只交接 access token，refresh token 仍由 App 的加密 Vault 和 Web Lock 管理。使用 ChatGPT 訂閱可接續對話或安排 token 有效期間內的單次任務。一般 API key 支援週期排程。

晚到的排程在下一次可用的瀏覽器喚醒執行。Chromium 和 Firefox 的 Extension 使用 alarm，直連依瀏覽器的 [Background Sync](https://wicg.github.io/background-sync/spec/) 與 [Periodic Background Sync](https://wicg.github.io/periodic-background-sync/) 支援程度。瀏覽器結束時暫停，啟動後處理已到期工作。

## JavaScript 沙盒的回應標頭

`pwa/js-sandbox.html` 需要嵌入 App 的 opaque-origin iframe，且已有自己的嚴格 CSP。若站台套用上一節產出的 CSP 或 X-Frame-Options 到所有資源，請對該 HTML 路徑另作設定。允許 App 的 origin 嵌入這一頁，並讓頁面內建的 CSP 管理 script hash、隔離 Worker 編譯與網路限制。不要對其他頁面放寬 CSP。此方式不需要額外跨來源資源。

### 靜態部署與背景工作驗收

在 repo 根目錄建置擴充功能，再以 `trunk serve` 或任何靜態主機提供 App。

```sh
sh tools/build-extension.sh
cd app
trunk serve
```

如果已完成 App 的 release build，可用 `REUSE_AGENT_RUNTIME=1 sh tools/build-extension.sh` 將相同的 WASM 放入擴充功能套件。Chrome／Edge 載入 `extension/`，Firefox 從 `about:debugging#/runtime/this-firefox` 暫時載入 `extension/manifest.json`。允許 App 來源後重新整理。舊版擴充功能可繼續用於前景；舊版背景 Extension 排程需要重建。

1. 啟用 **設定 → 代理 → 背景工作**，使用支援 CORS 的 Provider 選直連，或使用啟用網站存取權的新版 Extension。
2. 請 Agent 建立排程，或在本機文字回合進行中關閉唯一的 App 分頁。重新開啟 App 後檢查背景工作與原 Session。
3. 啟用「背景工作結束時發送通知」。直連使用網站通知權限，Extension 使用擴充功能的通知權限。通知只回報成功或失敗。點擊可打開 App。
4. 驗證程式 `node tools/extension-background-smoke.cjs` 會確認靜態站台、零 App 分頁推論、排程、加密存放與通知。可設定 `BACKGROUND_DIST=app/dist`、`PLAYWRIGHT_PACKAGE` 和 `CHROMIUM_EXECUTABLE`。Firefox 可設定 `FIREFOX_EXECUTABLE` 與 `GECKODRIVER`。

### 文字編輯器與資料維護

React 是唯一登入／Agent 介面；`editor.html` 內使用 CodeMirror 文字編輯器。若站台全域設定 `frame-ancestors 'none'`／`X-Frame-Options: DENY`，請對 `editor.html` 改為 `frame-ancestors 'self'`／`X-Frame-Options: SAMEORIGIN`，其餘 CSP 保持不變；如 plugin 需要 SharedArrayBuffer，保留 COOP/COEP。見 [工作區規格](../SPEC.md#模型工具與工作區)。

每次 Trunk build 會生成 `version.json` 及文件內的 build ID；兩者需連同完整 dist 一起部署。設定 → 一般 →「檢查版本」直接讀取伺服器版本，不從 Service Worker 快取取值。「清除靜態快取並重新載入」會 unregister 此路徑的 Service Worker、清除 App shell 快取，重新載入後會註冊最新版本；Vault 與 session 不刪除。

「完整清除本機資料」另會刪除此來源的 WASM Agent Vault、Passkey 綁定、本機對話、設定、OPFS 沙盒及背景任務。清除前請備份並關閉其他 App 分頁，等待背景工作完成。授權的外部資料夾和遠端資料不刪除，裝置或密碼管理器中的 Passkey 需自行移除。不要只手動刪 localStorage；session 與檔案還存在 IndexedDB／OPFS，會留下無法解密的孤立資料。

工作區 WASM Plugin 使用建置輸出的 `plugin-frame.html`。若主機全站套用主頁 CSP 或 `X-Frame-Options: DENY`，為這一個靜態檔覆寫回應標頭。保留 COEP，允許同站嵌入（`frame-ancestors 'self'`、`X-Frame-Options: SAMEORIGIN`），讓文件內建的 CSP 管理套件所需的 Blob、import map 和 WASM。主頁保留原有 CSP，無需加入 `blob:` 至主頁 `script-src`。只從 WASM Agent 的隔離 iframe 掛載套件。

## Companion 原生驗證與 release 流程

Companion（extension / userscript）的驗證分四層，誠實定位：runtime 自報的
version/buildHash 只能分辨原生（native）/過舊（outdated）/未知（unknown）/
未驗證（unverified，pre-probe 的 0.5.2 相容路徑），**不能證明防偽**——仿造者
可以複製字串。真驗證在安裝前：SHA-256 + 大小釘選、商店簽章、app 設定頁的
檔案驗證器。MD5 不用（碰撞已實用化），用 SHA-256，成本相同。

1. **發布完整性清單**：`python3 tools/build-companion-manifest.py` 產出
   `app/js/companion-manifest.js`（app 內建 allowlist，信任根；extension 與
   userscript 各一份 `{version, protocol, package:{file,size,sha256},
   files:[{path,size,sha256}]}`，extension 逐檔含 runtime WASM）、
   `extension/companion-identity.js` 與 userscript 的 `companionBuildHash`
   常數。buildHash 是 canonical 檔案清單（`path:size:sha256`，排除
   identity/manifest 產出本身避免循環；userscript 遮罩內嵌 hash 值）的
   SHA-256。extension 的 buildHash 只涵蓋 repo 內 canonical source 檔案，
   不含產生的 `runtime/` 建置產物（bytes 每 build 不同；含入會讓 CI 部署版
   app 釘選的 hash 與 source tree Load unpacked 的 extension 永遠對不上而
   判 unknown）；runtime 仍在逐檔清單與 package 雜湊內供驗證器檢查。
   `--check` 驗證產出未過期；`--package-dir DIR` 另外寫出清單釘選的
   確定性 extension 套件：canonical shared zip、Firefox `.xpi`（同 bytes），
   以及 Chrome zip（manifest 只留 `background.service_worker`，移除 Firefox
   的 `background.scripts` 與 `browser_specific_settings`，並有自己的
   buildHash/逐檔清單 variant，buildHash 同樣只涵蓋 source 檔案、僅
   manifest.json 換成 Chrome 形狀）。
2. **Runtime 分辨分級**：probe 回 `identity:{kind,version,buildHash,
   protocol:1,integrity}`；extension 另做 self-integrity（fetch canonical source 檔案算
   SHA-256 比對內嵌清單，擋 naive 竄改，擋不住改 hashing 邏輯本身的仿造者）。
   app 以 `extensionStatus`/`userscriptStatus` 顯示分級與更新指引。
3. **檔案驗證器**：設定 → 擴充功能 → Companion 驗證，拖入 `.xpi`/`.zip`/
   `.user.js`，本機 SubtleCrypto 算 SHA-256 + 大小比對內建清單（extension
   逐檔比對封包內容，忽略 `META-INF/` 簽章檔；userscript 過渡期遮罩手改的
   allowedOrigins/targetOrigins 行並明示自訂 origin）。
4. **能力分級兜底**：非 native 禁 background-job provision、guest-http、
   browser submit；http/login 顯示警告橫幅。legacy 無 identity 標
   unverified 降級不直接拒絕。

每次 release 必做：

- bump extension `manifest.json` 與 userscript `@version`，跑
  `build-companion-manifest.py --package-dir <release-dir>`，把產出的
  Firefox `.xpi`、Chrome zip 與 `wasm-agent.user.js` 的 **SHA-256 + 大小**
  公告在 release
  說明；app 與 companion 同版發布（清單在 app 內，舊 app 會把新 companion
  判為 unknown）。
- Firefox：`.xpi` 送 AMO **重新簽章**（簽章後 xpi 的整檔 hash 會變，驗證器改以
  逐檔比對為準；Firefox 本身驗簽章，竄改一 byte 即拒裝）。不要把舊簽章
  套件改名冒充新版。
- Chrome：release 另附 `wasm-agent-companion-chrome-<version>.zip`
  （manifest.json 在 zip 根目錄），可上傳 Chrome Web Store，或解壓後在
  `chrome://extensions` 開發者模式 Load unpacked。評估上架 CWS 取得
  **固定 extension ID**（目前 unpacked ID 隨路徑變，無法釘選）；上架前以
  Chrome zip hash 公告 + 驗證器為準。
- 中期評估（不在本輪硬上）：`externally_connectable` 可讓 app 直接以固定 ID
  連 extension、免 content script 橋樑，但 Firefox 不支援網站
  externally_connectable，需雙軌維護；等 CWS 固定 ID 定案後再評估。
- userscript `@downloadURL`/`@updateURL` 已釘官方 repo raw HTTPS，push 後才
  生效；origin 設定改走 GM 儲存（選單指令），官方檔內容固定可驗證。

### GitHub Actions 自動 AMO 簽章（unlisted）

`pages.yml` 在 push main 的 release 流程中，於打包後多跑一步
`web-ext sign --channel=unlisted`，把打包好的 Firefox `.xpi` 送 AMO
簽章，簽好的檔案以 `wasm-agent-companion-<version>-signed.xpi` 附在
GitHub Release，release 版 Firefox 可直接安裝。`unlisted` 是自架分發
channel：不在 AMO 公開上架，只取得 Mozilla 簽章，安裝與自架更新都走
自己的 release 頁面。

啟用方式（一次性）：

1. 登入 AMO Developer Hub → **Manage API Keys**
   （https://addons.mozilla.org/developers/addon/api/key/），產生一組
   JWT issuer 與 JWT secret。
2. 在 GitHub repo **Settings → Secrets and variables → Actions →
   New repository secret** 新增兩個 secret：
   - `AMO_JWT_ISSUER`：JWT issuer（web-ext `--api-key`）
   - `AMO_JWT_SECRET`：JWT secret（web-ext `--api-secret`）
3. 之後每次 push main，workflow 自動簽章。金鑰只存在 GitHub Actions
   secrets，不進 repo、不印在 log。

注意：

- Secrets 未設定時簽章步驟跳過並發 warning，release 照常產出未簽章
  `.xpi`，不會整包失敗。
- AMO 的版本號永久消耗：同一個 extension 版本只能簽一次。每次 push
  main 都會跑 release，但只有 bump 過 extension `manifest.json` 版本的
  那次能簽成功；重簽同版本會被 AMO 拒絕，workflow 只發 warning 並
  照常出未簽章版。要拿新的簽章版，先 bump 版本再 push。
- 簽的是打包產出的 `.xpi` 內容（含 companion identity），不是
  `extension/` 原始目錄，確保簽章包與 app 釘選清單同一包。
