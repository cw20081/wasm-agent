# 部署與資產

## Release 資產

每次 push `main`，workflow 建置並發布一個預發行版本
（`v0.1.0-build.<編號>`），含以下資產：

| 資產 | 是什麼 | 誰需要 |
| --- | --- | --- |
| `wasm-agent.zip` | 靜態網站（allowlist 打包，只有 web 需要的檔案；不含 extension／userscript／examples／tools） | 自架 app 的人：解壓後以靜態主機提供（HTTPS 或 localhost） |
| `wasm-agent-companion-<version>-signed.xpi` | Firefox extension 封包，AMO 簽章版（`pages.yml` 以 `web-ext sign --channel=unlisted` 簽章後上傳同一 release；擴充套件未升版或缺少 AMO secrets 時不產生）。封包以 `web-ext build` 產出，與 AMO 簽章同一機制，簽章版判 native | Firefox 使用者：正式版常駐安裝用此檔 |
| `wasm-agent-companion-<version>.xpi` | Firefox extension 封包（未簽章） | 暫時載入（about:debugging，重啟失效），或 ESR／Developer／Nightly 關閉簽章要求時安裝 |
| `wasm-agent-companion-chrome-<version>.zip` | Chrome extension 封包（manifest 在 zip 根目錄） | Chrome 使用者：解壓後開發者模式 Load unpacked，或上傳 Chrome Web Store |
| `wasm-agent-<version>.user.js` | Userscript bundle | Safari／iPad 或不能裝 extension 的環境：在 userscript 管理器安裝 |

不自架：建議使用 <https://wasm-agent.pages.dev/>，再依需要加裝
companion。此部署提供專屬 origin，並設定 COOP/COEP/CORP 跨來源隔離
標頭（`Cross-Origin-Opener-Policy: same-origin`、
`Cross-Origin-Embedder-Policy: require-corp`、
`Cross-Origin-Resource-Policy: same-origin`），WASM 多執行緒與
`SharedArrayBuffer` 所需的 cross-origin isolation 才能啟用。
GitHub Pages <https://cw20081.github.io/wasm-agent/>（push `main`
自動部署）為同一份建置的備援部署，有兩項限制：一、所有
`cw20081.github.io` 專案共用同一 origin，同源頁面可呼叫已授權該
origin 的 companion 橋樑；二、GitHub Pages 不支援自訂回應標頭，
無法設定 COOP/COEP，cross-origin isolation 不可用，部分 WASM 功能
會降級或無法啟用。長期使用與存放金鑰請用 `pages.dev`，或自架專屬
子網域並設定上述標頭，見[安全模型](security.md)。Companion 預設
兩者不同：extension 只允許本機開發 origin，使用 Pages 版需先把
`https://cw20081.github.io` 加入其允許清單；userscript 另預授權該
Pages origin，開箱可用（代價見[Companion 對照](companions.md)）。
App 與 companion 要同版：驗證清單在 app 內，舊
app 會把新 companion 判為 unknown，新 app 會把舊 companion 判為 outdated
並降級敏感能力。

靜態 zip 是根目錄相對路徑建置；部署到子路徑（如 `/wasm-agent/`）需以
對應 `--public-url` 重新建置，或用 Pages 部署的產物。範例插件不在
release 資產內——它們以 repo 固定路徑的 manifest URL 安裝，見
[Plugin 標準](plugins.md)。

## 自架靜態站

```sh
cd app
npm ci
trunk build --release --public-url /local/wasm-agent/ --dist ./dist
# 將 app/dist/ 發布到對應路徑，HTTPS（本機 localhost 可供開發）
```

- `.wasm` 需以 `application/wasm` 提供。
- 需要 SharedArrayBuffer 的多執行緒插件要求跨來源隔離，入口文件回應加：
  `Cross-Origin-Opener-Policy: same-origin`、
  `Cross-Origin-Embedder-Policy: require-corp`、
  `Cross-Origin-Resource-Policy: same-origin`；載入後檢查
  `crossOriginIsolated === true`。GitHub Pages 不能自訂回應標頭，需要時
  在自有網域前的反向代理／CDN 設定。
- CSP 候選規則可用 `tools/generate-csp.py` 依實際連線網域產生；它允許
  WASM 編譯與 inline style，不是最嚴格 CSP。`pwa/js-sandbox.html`、
  `editor.html`、`plugin-frame.html` 各有自己的標頭需求，不要全站套同一組。
- 每次 build 生成 `version.json` 與文件內 build ID，需連同完整 dist 一起
  部署；「清除靜態快取」與「完整清除本機資料」是不同操作，後者刪 Vault
  與 session，清除前先備份。

nginx／Cloudflare Pages／GitHub Pages 設定、遠端 ACP（含 stdio gateway）、
背景設定步驟：[部署深規格](../deploy/README.md)。

### Cloudflare Pages

自架也可以部署到 Cloudflare Pages：把 `app/dist/` 發布到 Pages 專案，
用 `_headers` 設定跨來源隔離標頭（GitHub Pages 做不到這點，見上）——
範例見[部署深規格的 Cloudflare Pages 節](../deploy/README.md#cloudflare-pages)。
用自有網域（專屬 origin）而不是共用的 `*.pages.dev` 子網域長期使用；
companion 兩者都未預授權 Cloudflare Pages 的 origin，需把確切 origin
加入允許清單（見[Companion 對照](companions.md)）。背景 executor 由
ticket grant 決定（browser／plugin grant 或 extension proxy 走 tier A，
其餘走網站 Service Worker），與部署在哪個靜態主機、Provider 連線
方式無關，見[背景執行](background.md)。

## 本機開發

```sh
rustup target add wasm32-unknown-unknown --toolchain stable
cargo install wasm-bindgen-cli --version 0.2.130 --locked
cargo install trunk --locked   # CI 釘選 0.22.1
cd app && npm ci && trunk serve   # http://localhost:8080
```

Trunk 建置會準備釘選的第三方原始碼到 `vendor/` 並套用 patch；直接跑
Cargo 建置／測試前先 `sh tools/setup-vendor.sh`（需 `curl`、`tar`、
`patch`、GNU coreutils）。從原始碼安裝 extension 前先
`sh tools/build-extension.sh` 產生 WASM 資產；userscript bundle 以
`python3 tools/build-userscript.py --check` 驗證與原始碼一致。

## Companion release 流程（維護者）

1. Bump extension `manifest.json` 與 userscript `@version`。
2. `python3 tools/build-companion-manifest.py --package-dir <release-dir>`
   產出釘選清單（app 內建 allowlist、extension identity、userscript
   buildHash）與確定性封包（Firefox `.xpi`、Chrome zip）；`--check`
   驗證產出未過期。
3. Release 說明公告 `.xpi`、Chrome zip、`wasm-agent.user.js` 的
   SHA-256 + 大小；app 與 companion 同版發布。
4. Firefox：`pages.yml` 的簽章 job 僅在擴充套件升版時執行，以 `web-ext sign --channel=unlisted`
   簽章 `.xpi`，產出 `wasm-agent-companion-<version>-signed.xpi` 上傳
   同一 release（需設定 AMO secrets；未設定時 release 僅含未簽章
   `.xpi`）。封包由產生器以 `web-ext build` 產出，與 AMO 簽章同一
   打包機制，manifest 以 AMO 形態出貨、釘選清單取自該產物，簽章後
   出貨檔案與釘選 byte-identical，逐檔比對判 native；整檔 hash 改變
   屬正常。AMO 拒絕
   同版重傳，重新簽章需 bump 版本。
5. Chrome：unpacked 安裝的 extension ID 隨路徑而變、無法釘選；
   以 zip hash 公告 + 驗證器為準。
6. Userscript `@downloadURL`／`@updateURL` 釘官方 repo raw HTTPS，push 後
   管理器可自動更新。

驗證分級的定位見[安全模型](security.md#companion-驗證)。
