# 靜態部署與隔離標頭

> 總覽見 [Wiki](../wiki/README.md)；本文件是部署深規格（標頭、CSP、ACP、背景設定、companion release 流程）。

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

推送至 `main` 且建置成功後，工作流程也會建立 Git tag 與 GitHub 預發行版本。版本基準取自根目錄 `Cargo.toml` 的 `[workspace.package] version`，再加上 workflow 執行編號，例如 `v0.1.0-build.12`。每次推送都會產生新版本；重跑同一次 workflow 會更新相同 Release 的附件。手動執行 workflow 只建置及部署 Pages，不會發版。Release 附件由 `tools/package-release.py` 以 allowlist 打包，並驗證靜態 zip 不含 extension／userscript／examples／tools 內容：`wasm-agent.zip`（靜態網站，根目錄相對路徑建置，解壓後以靜態主機提供；部署到子路徑需以對應 `--public-url` 重新建置）、`wasm-agent-companion-<version>.xpi`（Firefox 未簽章套件，供暫時載入）、`wasm-agent-companion-chrome-<version>.zip`（Chrome，manifest 在 zip 根目錄）、`wasm-agent-<userscript-version>.user.js`（userscript）。擴充套件升版且 repository 設定 `AMO_JWT_ISSUER`／`AMO_JWT_SECRET` secrets 時，workflow 另以 `web-ext sign --channel=unlisted` 簽章並上傳 `wasm-agent-companion-<version>-signed.xpi`，供正式版 Firefox 常駐安裝（封包以 `web-ext build` 產出，與 AMO 簽章同一機制，簽章版判 native）；secrets 未設定時 Release 只有未簽章 `.xpi`。各資產的選擇見 [Wiki：部署與資產](../wiki/deployment.md)。

Release job 使用內建 `GITHUB_TOKEN` 的 `contents: write` 權限，不需要另建個人存取權杖；若 repository 的 Actions 政策或 tag 保護規則禁止寫入，必須調整相關設定。沒有設定 GitHub Pages 的 repository 須先完成上方的 Pages 設定。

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

在 **設定 → 代理 → ACP 伺服器** 儲存多個具名端點。側欄 ACP 下拉選單選擇對話清單的來源。在本機對話輸入 `@伺服器名稱 任務`。名稱含空格時使用 `@"伺服器 名稱" 任務`。送出會建立獨立遠端對話，內容包含任務、對話摘要、首則與最近一則使用者請求、固定的原文、目前計畫及最近的工具紀錄。產物以工作區路徑引用，請先在遠端備妥所需檔案。若未設定絕對工作目錄，會從端點宣告可列出的既有對話取得，沒有可用路徑時會提示設定。遠端提出額外權限要求時，瀏覽器會拒絕，遠端程序仍依主機的使用者、沙盒及工具政策運作。

常用 adapter 可在 ACP Registry 查找。Claude Code 使用 Claude Agent ACP，Codex 使用 Codex ACP，Google Antigravity 使用該 Registry 提供的發行檔。安裝在閘道所在的主機，將 adapter 的絕對路徑或其執行指令和參數傳給閘道。HTTP 端點若支援匿名連線，可留空憑證。切換到新端點不會沿用舊端點的憑證。參見 [ACP Registry 協定矩陣](https://github.com/agentclientprotocol/registry/blob/main/.protocol-matrix/latest.md)、[Claude Agent ACP](https://github.com/agentclientprotocol/claude-agent-acp) 與 [Codex ACP](https://github.com/agentclientprotocol/codex-acp)。

## 本機 Agent 背景工作

在 **設定 → 代理 → 背景工作** 開啟本機背景執行。設定頁可查看執行狀態與結果。關閉開關會暫停排程並丟棄待接續、待執行的工作。已開始的背景回合可執行到期限。

- **排程**。在一般本機對話請 Agent 建立、列出或移除排程。例「請把 `.goose/recipes/daily-report.yaml` 從明天上午九點開始，每隔一天執行，時區台北」。Agent 用 `manage_schedule` 讀取 Recipe、驗證參數並建立排程，寫入前會請求批准。支援單次或固定分鐘間隔。晚到的喚醒只執行一次，然後跳到下一個未來時段。保留的是建立時驗證並渲染的 Recipe，修改 Recipe 後需重建排程。相較於 [Goose 排程](https://goose-docs.ai/docs/guides/goose-cli-commands/)，瀏覽器版目前採開始時間與固定間隔。
- **關閉分頁**。本機文字回合在開始時保存一份加密的接續資料。Service Worker 確認原頁面已離開後會在可用喚醒時接續。重新開原對話後會將回覆寫入原 Session。已完成或手動停止的回合會撤銷接續。模型從已保存的文字上下文重新推論。在前景執行中的工具、附件與審核流程需要原頁面。
- **結果與通知**。排程的每次執行各有一個本機對話，首次開啟時從佇列匯入。未完成對話的結果回到原對話。通知可導向該對話，Vault 鎖定時先顯示解鎖頁。詳見[背景工作定義](../SPEC.md#背景工作與資料保護)。

App 只需部署 Trunk 靜態產物。背景工作的執行位置（executor）由 ticket 的 grant 決定，不由 Provider 連線方式決定：scope 宣告 browser／plugin grant（`browserOrigins`／`browserActions`／`plugins` 非空）、或 Provider 走 extension proxy 時，走 tier A（Extension runtime），即使 Provider 設直連也一樣；其餘走網站 Service Worker（tier B/C）。

- **網站 Service Worker（tier B/C）**由 classic Service Worker 載入 Goose WASM 和 broker，向允許 App origin 的 API 發送請求。可讀同源的沙盒工作區。
- **Extension（tier A）**在主頁開啟時，透過既有頁面與擴充功能通訊提交任務。Chromium 的 extension Service Worker 或 Firefox 的非持久背景腳本，從擴充功能套件載入同一份 Goose WASM，透過瀏覽器 alarm 執行排程。完成後重新開啟 App 即可取得加密保存的結果。執行期間沒有 App 分頁。網站的 OPFS 屬於另一個 origin，Extension 工作使用已渲染的 Recipe、任務與交接的文字上下文。
- **Userscript**使用管理器注入頁面的 GM 網路 API，適用於開啟 App 時的推論。關閉唯一頁面後，請選擇直連或 Extension 執行背景工作。

網站背景資料與 Extension 背景資料分別保存在各自的 IndexedDB。現行模型不是把憑證快照放進佇列：App 解鎖時簽發 HMAC ticket（scope／budget／expiry／revokeEpoch，子 ticket 只能收窄），憑證只在 companion 驗證為 native 時 provision 到 custodian 並以其 KEK 密封，executor 執行時才解封；tier A（extension）可鎖定執行、tier B（PWA）只跑提醒與無 secret 工作、tier C 排隊等解鎖，永不靜默刪除。ChatGPT refresh 輪替在 tier A executor 內進行並重新密封回 custodian，下次解鎖 provision 時與 App 憑證檔對帳；前景同時 refresh 仍可能競態。細節見 [background-tickets.md](../background-tickets.md) 與 [Wiki：背景執行](../wiki/background.md)。

晚到的排程在下一次可用的瀏覽器喚醒執行。Chromium 和 Firefox 的 Extension 使用 alarm，直連依瀏覽器的 [Background Sync](https://wicg.github.io/background-sync/spec/) 與 [Periodic Background Sync](https://wicg.github.io/periodic-background-sync/) 支援程度。瀏覽器結束時暫停，啟動後處理已到期工作。

## JavaScript 沙盒的回應標頭

`pwa/js-sandbox.html` 需要嵌入 App 的 opaque-origin iframe，且已有自己的嚴格 CSP。若站台套用上一節產出的 CSP 或 X-Frame-Options 到所有資源，請對該 HTML 路徑另作設定。允許 App 的 origin 嵌入這一頁，並讓頁面內建的 CSP 管理 script hash、隔離 Worker 編譯與網路限制。不要對其他頁面放寬 CSP。此方式不需要額外跨來源資源。

### 靜態部署與背景工作設定

在 repo 根目錄建置擴充功能，再以 `trunk serve` 或任何靜態主機提供 App。

```sh
sh tools/build-extension.sh
cd app
trunk serve
```

如果已完成 App 的 release build，可用 `REUSE_AGENT_RUNTIME=1 sh tools/build-extension.sh` 將相同的 WASM 放入擴充功能套件。Chrome／Edge 載入 `extension/`，Firefox 從 `about:debugging#/runtime/this-firefox` 暫時載入 `extension/manifest.json`。允許 App 來源後重新整理。

1. 啟用 **設定 → 代理 → 背景工作**，使用支援 CORS 的 Provider 選直連，或使用啟用網站存取權的新版 Extension。
2. 請 Agent 建立排程，或在本機文字回合進行中關閉唯一的 App 分頁。重新開啟 App 後檢查背景工作與原 Session。
3. 啟用「背景工作結束時發送通知」。直連使用網站通知權限，Extension 使用擴充功能的通知權限。通知只回報成功或失敗。點擊可打開 App。

### 文字編輯器與資料維護

React 是唯一登入／Agent 介面；`editor.html` 內使用 CodeMirror 文字編輯器。若站台全域設定 `frame-ancestors 'none'`／`X-Frame-Options: DENY`，請對 `editor.html` 改為 `frame-ancestors 'self'`／`X-Frame-Options: SAMEORIGIN`，其餘 CSP 保持不變；如 plugin 需要 SharedArrayBuffer，保留 COOP/COEP。見 [工作區規格](../SPEC.md#模型工具與工作區)。

每次 Trunk build 會生成 `version.json` 及文件內的 build ID；兩者需連同完整 dist 一起部署。設定 → 應用程式 →「檢查版本」直接讀取伺服器版本，不從 Service Worker 快取取值。「清除靜態快取並重新載入」會 unregister 此路徑的 Service Worker、清除 App shell 快取，重新載入後會註冊最新版本；Vault 與 session 不刪除。

「完整清除本機資料」另會刪除此來源的 WASM Agent Vault、Passkey 綁定、本機對話、設定、OPFS 沙盒及背景任務。清除前請備份並關閉其他 App 分頁，等待背景工作完成。授權的外部資料夾和遠端資料不刪除，裝置或密碼管理器中的 Passkey 需自行移除。不要只手動刪 localStorage；session 與檔案還存在 IndexedDB／OPFS，會留下無法解密的孤立資料。

工作區 WASM Plugin 使用建置輸出的 `plugin-frame.html`。若主機全站套用主頁 CSP 或 `X-Frame-Options: DENY`，為這一個靜態檔覆寫回應標頭。保留 COEP，允許同站嵌入（`frame-ancestors 'self'`、`X-Frame-Options: SAMEORIGIN`），讓文件內建的 CSP 管理套件所需的 Blob、import map 和 WASM。主頁保留原有 CSP，無需加入 `blob:` 至主頁 `script-src`。只從 WASM Agent 的隔離 iframe 掛載套件。

## Companion 原生驗證與 release 流程

Companion（extension／userscript）的驗證分四層。runtime 自報的
version／buildHash 只能分辨原生（native）／過舊（outdated）／未知
（unknown）／未驗證（unverified，probe 之前的舊版 fallback；能 probe
但無 identity 者判 outdated），**不能證明
防偽**——仿造者可以複製字串。userscript 沒有自我完整性檢查
（`integrity:null`）：改過的 script 只要保留 version／buildHash 常數，
仍會被判為 native，app 無法分辨。extension 另有逐檔自我完整性檢查（見
下），但同樣擋不住改動檢查邏輯本身的仿造者。真正的驗證在安裝前：
SHA-256 + 大小釘選、商店簽章、app 設定頁的檔案驗證器。雜湊一律使用
SHA-256，不使用 MD5。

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
   extension 套件。Firefox `.xpi`（與 canonical shared zip 同 bytes）用與
   AMO 提交相同的機制產出：stage 出貨檔案樹（`manifest.json` 寫成 AMO
   簽章序列化形態 `JSON.stringify(..., 2)`、無結尾換行，repo 副本同步
   此形態）後跑 `web-ext build`（`web-ext sign` 內部即先跑同一 build 再
   上傳；AMO 重打包 deflate、加 `META-INF/`、重序列化 manifest，其餘
   出貨檔案 bytes 不變），逐檔清單與 package 釘選直接取自該產物，未來
   新增出貨檔案自動跟上，不需逐檔修補。僅 zip container 的 entry
   順序/時間戳正規化以保持未簽章 package 釘選可重現。Chrome zip 為
   確定性 zip（manifest 只留 `background.service_worker`，移除 Firefox
   的 `background.scripts` 與 `browser_specific_settings`，並有自己的
   buildHash/逐檔清單 variant，buildHash 同樣只涵蓋 source 檔案、僅
   manifest.json 換成 Chrome 形狀）。產 Firefox 包需 Node.js + npx
   （web-ext@10，與 CI 簽章 job 同 major；CI 已備 Node）。
2. **Runtime 分辨分級**：probe 回 `identity:{kind,version,buildHash,
   protocol:1,integrity}`；extension 另做 self-integrity（fetch canonical source 檔案算
   SHA-256 比對內嵌清單，擋 naive 竄改，擋不住改 hashing 邏輯本身的仿造者）。
   app 以 `extensionStatus`/`userscriptStatus` 顯示分級與更新指引。
3. **檔案驗證器**：設定 → 擴充功能 → Companion 驗證，拖入 `.xpi`/`.zip`/
   `.user.js`，本機 SubtleCrypto 算 SHA-256 + 大小比對內建清單（extension
   逐檔比對封包內容，忽略 `META-INF/` 簽章檔；userscript 比對時遮罩
   origin 預設行，並明示檔案內含自訂 origin）。
4. **能力分級**：非 native 禁止 background-job provision、guest-http、
   browser click/submit 與 origin-grants 寫入；http／login 顯示警告橫幅。
   能 probe 但無 identity 的舊版標示 outdated；unverified 僅指 probe
   之前的舊版 fallback。例外：app 本身位於 loopback 開發 origin
   （`localhost`、`127.0.0.1`、`[::1]`）時，敏感能力不因非 native
   而停用，以支援 unpacked 開發版 companion；橋樑 origin allowlist 仍適用。

Release 流程：

- 更新 extension `manifest.json` 與 userscript `@version`，執行
  `build-companion-manifest.py --package-dir <release-dir>`，並在 Release
  說明公告 Firefox `.xpi`、Chrome zip 與 userscript 的 **SHA-256 + 大小**。
  app 與 companion 同版發布：完整性清單內建於 app，舊版 app 會將新版
  companion 判為 unknown。
- Firefox：`pages.yml` 的 firefox-sign job 僅在此次推送提高 extension/manifest.json 版號時執行，以 `web-ext sign
  --channel=unlisted` 向 AMO 簽章，憑證取自 repository secrets
  `AMO_JWT_ISSUER`／`AMO_JWT_SECRET`，簽章版以
  `wasm-agent-companion-<version>-signed.xpi` 上傳同一 Release。AMO 拒絕
  同一版本重複簽章，重新簽章必須先 bump extension 版本。流程規則：只要改了 extension 任何出貨檔案，就必須 bump `extension/manifest.json` 版本並重新產生 companion pins；改 userscript 出貨檔案同理 bump `@version` 並重建 bundle。Firefox
  `.xpi` 由產生器以 `web-ext build` 產出，與 AMO 簽章使用同一打包
  機制：manifest 以 AMO 形態出貨，釘選清單取自該產物，簽章後出貨
  檔案與釘選 byte-identical，檔案驗證器逐檔比對（忽略 `META-INF/`）
  判 native。簽章後整檔 hash 改變屬正常。Firefox 本身驗證簽章，
  竄改即拒絕安裝。不要把舊版套件改名冒充新版。
- Chrome：Release 附 `wasm-agent-companion-chrome-<version>.zip`
  （manifest.json 在 zip 根目錄），可上傳 Chrome Web Store，或解壓後在
  `chrome://extensions` 開發者模式 Load unpacked。尚未上架 Chrome Web
  Store，unpacked 的 extension ID 隨載入路徑而變、無法釘選；完整性以
  zip 的 SHA-256 公告與檔案驗證器為準。
- 通訊不使用 `externally_connectable`：Firefox 不支援網站
  externally_connectable，雙瀏覽器共用 content script 橋樑。
- userscript 的 `@downloadURL`／`@updateURL` 指向官方 repo 的 raw HTTPS，
  管理器可自動更新。origin 設定存於 GM 儲存（選單指令或 hash config），
  官方檔案內容固定，可用檔案驗證器比對；app 無法偵測安裝後的修改。
