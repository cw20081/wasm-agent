# unkernel 終端機與 GUI

這是前景插件。Guest HTTP 不帶瀏覽器 Cookie，無法接手已登入分頁。互動網站請搭配 Browser Controller。關閉瀏覽器後 Linux 也會停止。詳見[工具執行架構](../../docs/wiki/architecture.md)。

| 用途 | 匯入的 manifest | 預設啟動 |
| --- | --- | --- |
| 下載開發套件、呼叫公開 HTTP／HTTPS API | [manifest.json](manifest.json) | Debian，1 CPU，1024 MiB，MITM |
| iPad 或低記憶體裝置先試 base shell | [manifest.base.json](manifest.base.json) | Base shell，1 CPU，512 MiB，MITM + curl |
| 連 tailnet 或透過 Exit Node 出網（iPad／Base shell） | [manifest.tailscale-base.json](manifest.tailscale-base.json) | 僅 Base shell，不下載 distro 與多核心 kernel |
| 連 tailnet 或透過 Exit Node 出網（可選 distro） | [manifest.tailscale.json](manifest.tailscale.json) | 預設 Base shell，512 MiB；可改 Debian 或 Alpine |
| GUI 與一般 HTTP／HTTPS，支援套件鏡像 | [manifest.guest-http.json](manifest.guest-http.json) | Debian，1 CPU，2048 MiB，MITM |

在 wasm-agent 解鎖後，進入「設定 → 擴充功能 → WASM Plugin」，匯入上表的單一 JSON 檔，或將該檔的 Raw URL 貼到 manifest 網址欄安裝。安裝器會下載並驗證 JSON 宣告的資產。安裝完成後，可在同一插件的「啟動設定」編輯 JSON，儲存後從右側面板開啟終端機。切換網路模式請選上表的 manifest，每次掛載使用一種網路模式。

插件 ID：一般 MITM 和 base shell MITM 清單共用 `unkernel_terminal`，切換時使用既有項目的更新功能，並在「啟動設定」載入新版預設值再儲存，避免沿用舊的 distro 或網路設定。Guest HTTP 清單有**獨立 ID** `unkernel_guest_http`，可與 `unkernel_terminal` 並存安裝、互不取代。兩份 Tailscale 清單共用自己的 ID `unkernel_tailscale_dev`，切換時更新既有項目。

## 形狀宣告（例外）、五份清單差異、來源與授權

本範例是標準形狀的**例外**：沒有單一 manifest + manifest 旁
archive，而是五份 manifest，資產大量使用**絕對 URL**（上游
release、npm registry、本 repo 釘選 commit `73bdc36` 的 raw URL）
與 manifest 內嵌 base64，全部 SHA-256 釘選；目錄還含原始碼與
面板檔案（`terminal.html`、`gui.js`、`jobs.js`、`workspace.js`、
`guest-tls/`、`source-manifest.json`）。新範例不要比照。

五份清單版本、ID 與差異（工具面相同，見下）：

| manifest | ID | 版本 | unkernel archive | terminal | guest-tls | 其他差異 |
| --- | --- | --- | --- | --- | --- | --- |
| `manifest.json` | `unkernel_terminal` | 0.3.6 | 本 repo A1-patched（見下） | 純終端版內嵌 | 有 | 內嵌 WebRTC 版 `client.mjs` + 絕對 URL 的 `wasm_exec.js`／`main-webrtc.wasm`；Alpine+Debian 映像；預設 Debian 1024 MiB；無 GUI |
| `manifest.base.json` | `unkernel_terminal` | 0.3.6 | 本 repo A1-patched | 純終端版內嵌 | 有 | 同上 WebRTC client；無 distro 映像，改附 static-curl 資產；預設 base shell 512 MiB；無 GUI |
| `manifest.guest-http.json` | `unkernel_guest_http`（獨立） | 0.4.0 | **上游原版** release（未含 A1 patch） | GUI 版內嵌 | 有 | `client.mjs` 取自上游 archive；Alpine+Debian；預設 Debian 2048 MiB + 800×600 GUI；`upgradeHttpHosts` 鏡像升級 |
| `manifest.tailscale.json` | `unkernel_tailscale_dev` | 0.4.0-derp | 本 repo A1-patched | GUI 版內嵌 | **無** | `client.mjs` 取自 A1 archive（上游 DERP client）；Alpine+Debian；預設 base shell 512 MiB + GUI；native network + vault |
| `manifest.tailscale-base.json` | `unkernel_tailscale_dev` | 0.4.0-derp | 本 repo A1-patched | GUI 版內嵌 | **無** | 同上，但無 distro 映像、無 smp kernel，只支援 base shell 單核心 |

- **A1 patch 揭露**：本目錄的 `unkernel.tgz`（SHA-256
  `0bed07a52f4dfed38b05e1df039bd90ed8daacc4a2070ce33c0e3fde1eb5e502`）
  不是上游原檔，而是上游 `v0.3.0-261130-3ef745b` release 的
  `unkernel.tgz`（SHA-256
  `5c1c7de2663a6ef5a66ac527c8e5eb6cbc2b815f0f5d8d08a0f6275dab77ee90`）
  加上 A1 patch：只改 `dist/_chunks/core.mjs`，加入 `serveDns()`
  DNS-over-TCP server，讓 guest 的 10.0.2.3 DNS forwarder 聽
  TCP 53（上游只聽 UDP，`dig +tcp` 會被 RST）；檔案清單與其他
  內容與上游相同。四份清單（`manifest.json`、`.base`、
  `.tailscale`、`.tailscale-base`）以絕對 URL 引用本 repo 釘選
  commit `73bdc36` 的這份 patched archive；
  `manifest.guest-http.json` 引用上游原版，**沒有 A1 patch**，
  其 guest DNS over TCP（`dig +tcp`）不保證可用。
- **terminal 差異**：五份清單的 `terminal.html` 都是 manifest
  內嵌 base64，不是安裝時讀本目錄檔案。`manifest.json`／
  `.base` 內嵌純終端版，與本目錄 `terminal.html` 相同
  （SHA-256 `9aad8f6e…`）；`.guest-http`／`.tailscale`／
  `.tailscale-base` 內嵌 GUI 版（SHA-256 `672c529f…`），由
  `tools/build-unkernel-gui.cjs` 在 `terminal.html` 上注入
  `gui.mjs` 掛載（`attachGuestDisplay`）產生，另內嵌 `gui.mjs`
  （源自 `gui.js`）並宣告 canvas。五份都另內嵌 `jobs.mjs`／
  `workspace.mjs`（源自 `jobs.js`／`workspace.js`）。
- **guest-tls 差異**：只有走 guest-net／MITM 的三份
  （`manifest.json`、`.base`、`.guest-http`）引用
  `guest-tls/` 資產（絕對 URL 釘選 commit `73bdc36`，SHA-256
  釘選 `guest-tls.mjs` 與 `pkg-web/` 二檔）；兩份 Tailscale
  清單不含 guest-tls，guest 網路走 Tailscale client 本身。
- **版本與工具**：五份清單工具面相同，共 **15 個工具**：
  `js_exec`、`js_execute`、`js_write`、`js_read`、`js_file_put`、
  `js_file_get`、`js_start`、`js_job`、`js_jobs`、`js_job_output`、
  `js_job_export`、`js_workspace_has`、`js_workspace_restore`、
  `js_workspace_snapshot`、`js_workspace_apply`。版本見上表
  （0.3.6／0.4.0／0.4.0-derp，依清單）。
- **資產來源逐項**（全部 SHA-256 釘選，絕對 URL 為例外形狀）：
  - `unkernel.tgz`：上游 [pithings/unkernel](https://github.com/pithings/unkernel)
    `v0.3.0-261130-3ef745b` release；四份清單用本 repo A1-patched
    版（上），guest-http 用上游原版。只取 `dist/web.mjs`、
    `dist/_chunks/core.mjs`、`dist/unkernel.wasm`（及部分清單的
    `dist/_chunks/client.mjs`）。
  - `dist/unkernel-smp.wasm.gz`、Alpine／Debian `*.erofs`：
    同上游 release（tailscale-base 不含 smp 與 distro）。
  - `dist/_chunks/client.mjs`（`manifest.json`／`.base` 內嵌版）：
    本 repo 的 WebRTC Tailscale client 替代實作，搭配絕對 URL
    釘選的 `dist/_chunks/wasm_exec.js`（Go runtime）與
    `dist/_chunks/main-webrtc.wasm`（Tailscale fork 編譯）；
    這兩個檔案不在目前目錄樹裡，只存在於釘選 commit `73bdc36`
    的 raw URL。其餘三份的 `client.mjs` 取自各自 archive 的
    上游 DERP client。
  - xterm 5.5.0（`lib/xterm.js`、`css/xterm.css`）與
    @xterm/addon-fit 0.10.0：npm registry 固定版本 tarball。
  - `tools/curl-aarch64`（僅 `.base`）：moparisthebest/static-curl
    v8.11.0 release。
  - `terminal.html`、`gui.js`、`jobs.js`、`workspace.js`、
    `guest-tls/`：本 repo 撰寫（guest-tls 見其 README）。
  - `source-manifest.json`：早期來源清單（unkernel.dev 資產），
    五份安裝清單都不引用它，不是安裝入口。
- **授權逐項**：unkernel 套件為 **MIT + GPL** 混合——其
  `package.json` 宣告 `MIT AND GPL-2.0-only`，archive 內
  `THIRD-PARTY.md` 說明 unkernel 自身程式碼 GPL-2.0-or-later、
  SDK 與頁面 MIT（`LICENSE` 為 GPLv2 全文、`LICENSE-MIT` 為
  MIT）；kernel bundle 內含 Linux 7.3（GPL-2.0）與 BusyBox
  1.37.0（GPL-2.0），Alpine／Debian 映像內套件各依其授權
  （Debian 見 guest 內 `/usr/share/doc/*/copyright`）。xterm 與
  addon-fit 為 MIT；static-curl 依 curl 授權（MIT 式）及其靜態
  連結函式庫授權；`main-webrtc.wasm` 的 Tailscale 上游為
  BSD-3-Clause、Go runtime 為 BSD-3-Clause；本 repo 的
  terminal／gui／jobs／workspace 為 Apache-2.0，`guest-tls`
  crate 宣告 MIT OR Apache-2.0（其 rustls／ring／rcgen 等依賴
  各依其授權）。再散布時須同時滿足 MIT 與 GPL 條款並保留通知。

## 在 Linux 執行工作區任務

聊天介面與 Linux 的檔案系統各自獨立。以處理 `sales.csv` 為例，先用 `wasm_ui_plugin__send_file` 指定插件 ID、工作區路徑與檔名。Linux 從 `/mnt/exchange/sales.csv` 讀取，將結果寫到 `/mnt/exchange/totals.csv`，再用 `wasm_ui_plugin__receive_file` 存回工作區的新檔案。每個交換檔案上限為 16 MiB。關閉插件前請取回需要保留的產物。

`js_exec` 會在新的 shell 執行一次命令，跨次操作請使用絕對路徑。檢查 `exitCode`、`stderr` 及實際產物，尤其是多行命令中較早失敗的步驟。互動程序用 `js_execute` 送出指令，再用 `js_read` 讀取結果。

離線時先用 `uname -m`、`command -v` 和 `readlink -f` 檢查工具及架構。此 Debian 映像的 `node`、`npm` 等指令可能指向 `/usr/lib/kw/shim`，首次執行會嘗試下載執行環境。若不能連網，請使用已安裝的工具或經核准、符合客體架構的離線套件。需要驗證特定執行環境時，應以該環境實際跑過測試為準。

## 準備開發環境

五種清單都支援由客體自己的套件管理器、下載工具或安裝腳本建立環境。可用的軟體取決於客體架構、發行版、磁碟與記憶體。選擇 Debian 時，先用 `df -h / /tmp` 檢查空間。大型編譯可在啟動前調整 `memoryMiB`。卸載後工作與客體內的變更會消失。

短命令用 `js_exec`（30 秒、24,000 bytes 緩衝）。安裝、編譯或大量輸出改用下列流程。

1. 呼叫 `js_start`，例如 `{"command":"sudo -n apt-get -o Acquire::Retries=2 update && apt-cache policy rustc","stdin":""}`。取得 id 代表已排入執行。
2. 用 `js_job` 傳入 `{"id":"上一步的 id","action":"poll"}`，直到狀態結束。每次最多等待三秒。安裝和建置等長命令可改用 `"action":"wait"`，最長等 45 秒，提前完成就立即回傳。若對話中遺失 id，使用 `js_jobs` 列出同一掛載內的工作狀態及結束碼。清單不含命令、輸入與日誌。確認 `state` 為 `exited` 且 `exitCode` 為 0，再執行功能測試與檢查產物。套件網址出現 404 時先更新索引，校驗不符時停止並核對來源。查詢不會重新執行命令。
3. 要停止時以相同 id 傳入 `"action":"cancel"`，訊號送給 shell。獨立啟動的服務需另外停止。每次掛載最多四個工作同時執行，保留最近 16 筆含執行中工作。stdout、stderr 各保留末 8,000 字元，`truncated` 表示曾截斷。完整日誌請導向客體檔案。

Guest HTTP 升級時若仍有非空的 `packageHttpRoutes`，會沿用指定鏡像模式。要開啟一般 HTTPS，請載入新版啟動預設值並確認網路授權。預設 `upgradeHttpHosts` 會將 Debian 與 Alpine 官方鏡像的 HTTP GET／HEAD 轉成同主機 HTTPS，再由 broker 核准。設成空陣列可停用。Tailscale 使用客體自身網路。

Debian 內的 Docker 啟動腳本首次使用時會透過 APT 安裝引擎。Registry、認證服務與圖層下載可能使用不同網域。需分別授權，跨站轉址及單次回應限制仍適用。擴充套件可處理 HTTPS Registry v2 的 SHA-256 blob 讀取轉址，最多四跳，每跳需另有來源授權。轉址不會傳遞原站 Authorization，禁止私有位址。若瀏覽器無法辨識轉址目標，請使用組織核准的直接鏡像。下例使用公開鏡像，透過 `js_start` 執行，預期輸出包含 `Hello from Docker!`。

```sh
set -e
docker version
docker pull mirror.gcr.io/library/hello-world
docker run --rm --network none mirror.gcr.io/library/hello-world
```

`--network none` 只隔離容器執行階段的網路。拉取映像由客體內的 Docker daemon 連網。企業部署應自行選定可信來源與映像摘要。若套件安裝失敗，先確認客體的 APT 索引、儲存空間與來源授權。

## 跨工作階段交接

### 交換專案檔案

`wasm_ui_plugin__stage_workspace` 把指定檔案放入新的客體目錄，並回傳各檔案的基準雜湊。將同一組目錄與基準交給 `wasm_ui_plugin__push_workspace` 或 `wasm_ui_plugin__pull_workspace`。兩邊都修改過的檔案會回報衝突並保留兩份內容。刪除檔案時回報 `guest-deleted` 或 `local-deleted`，由使用者決定如何處理另一端的副本。新檔案使用空字串作為基準。成功傳輸後，使用結果中的雜湊作為下一輪基準。

每批最多交換 32 個明確選取的相對路徑。每批 32 MiB，每檔 16 MiB。客體的符號連結與特殊檔案無法直接拉回。傳輸期間先暫停會修改同一批檔案的工作。

### 保存建置與依賴快取

在客體依專案需求安裝、下載或建置，再把要重用的檔案放進已建立的專案目錄。用 `wasm_ui_plugin__save_project_cache` 指定插件、專案名稱、客體目錄和相對路徑。快取留在該瀏覽器的 OPFS，插件維持隔離。重新載入後用 `wasm_ui_plugin__restore_project_cache` 還原到新的 Linux 目錄，依專案需求設定工具路徑或執行權限並驗證產物。專案名稱可包含英數字、底線與連字號。清除網站資料會移除快取。系統套件和程序要依專案流程重建。

快取檔案寫入滿 30 天後須重新取得或建置，再存入快取。只要還原批次有檔案缺失或到期，該批次就會失敗。到期不會自動刪除檔案。

### 保存工作產物

重載前在客體內把需要保存的程式、進度檔和測試資料打包到 `/mnt/exchange`，再用 `receive_file` 存到工作區。Git 專案可用 `git bundle create /mnt/exchange/project.bundle --all` 保留已提交的歷史。未提交的變更和未追蹤檔案要另外保存。重新開啟後用 `send_file` 送回新客體，解包或從 bundle 複製，再跑測試並核對版本。每個交換檔案上限 16 MiB。工作 id 和執行中的程序只在原掛載有效。

## GUI 操作

Guest HTTP、Tailscale 與 Tailscale Base 均內建 800 × 600 畫面。升級後若保留舊啟動設定，請加入 `"display": {"width":800,"height":600}`。首次呼叫畫面工具會展開同一台 Linux 的面板。在終端啟動支援 /dev/fb0 的程式，顯示啟用後點畫面取得焦點。鍵盤與滑鼠由 [gui.js](gui.js) 送到 guest 的 evdev。Agent 可用 `canvas_snapshot`、`canvas_click`、`canvas_drag`、`canvas_scroll`、`canvas_type`，每步重新讀畫面確認。文字輸入前先點客體畫面，避免把鍵盤事件送到終端。視覺操作需要可處理影像的模型。畫面可能含敏感資訊，請先確認模型目的地。

這份 Debian 未預裝圖形桌面、Firefox 或 Chromium。若要在客體內瀏覽網頁，需自行提供圖形工作階段和瀏覽器。網路沿用下節的規則，HTTP 代理不會帶入外層分頁的登入狀態。從專案根目錄執行 `node tools/build-unkernel-gui.cjs` 重新產生插件，附加 `--check` 可核對版本。`manifest.json` 和 `manifest.base.json` 保持純終端模式。

## MITM，不需 Tailscale

1. 安裝並啟用與應用程式配套的 native companion：wasm-agent extension（現行 0.7.18）或 支援 Guest HTTP 的 userscript（現行 1.5.11，支援條件見[配套元件](../../docs/wiki/companions.md)）。companion 預設只允許本機開發 origin；GitHub Pages（`https://cw20081.github.io`）或自架部署需把網站 origin 加入允許清單（不要加路徑），儲存後重新整理應用頁。此範例的 guest DNS、HTTP 和 HTTPS 走 companion 的 guest-http，成功日誌會顯示 `via extension`（userscript 路徑同樣經 broker 授權）。
2. 安裝一般版、Guest HTTP 或 base shell 版，保留其預設啟動設定。一般版的 `distro` 可用 `debian`、`alpine` 或 `none`。要使用附有 curl 的 base shell，請匯入 **base shell 專用清單**，其中包含 curl 資產及其啟動設定。
3. 開啟終端機，按需核准插件使用的網域。DNS 走 `https://dns.google`，外站依目的 origin 個別授權。啟動時會自動把本次掛載的公開 CA 放進 guest。等終端顯示 `[ca-provision] ... exit=0` 後測試。

```sh
curl -fsS --max-time 20 https://httpbingo.org/get
curl -fsS --max-time 20 -X POST --data-binary 'hello from unkernel' https://httpbingo.org/anything
```

guest 的 TCP 443 TLS 由插件終止，HTTP 請求經宿主 broker 與 extension 送出，外站憑證由瀏覽器驗證。使用 guest 系統憑證庫的客戶端可沿用已裝好的 CA。若客戶端使用自己的憑證庫，請指定客體的系統 CA 檔。以 Debian 的 npm 為例，遇到 `SELF_SIGNED_CERT_IN_CHAIN` 可用 `npm install --cafile=/etc/ssl/certs/ca-certificates.crt <套件名稱>`，保留 TLS 憑證驗證。Base shell 請用隨清單安裝的 `curl` 做驗證。

此路徑支援標準 HTTP 請求方法及請求內容。瀏覽器 Fetch 禁止 CONNECT、TRACE、TRACK，上傳上限 1 MiB，單次回應上限 128 MiB。除上述 Registry blob 讀取外，Broker 會阻擋 HTTP 轉址，請使用最終網址並核准該來源。例如使用 `curl -fsS --max-time 20 https://www.google.com/`。HTTP/3、憑證釘選與非 HTTP 協定不適用。只需下載指定官方鏡像時，也可使用 `manifest.guest-http.json` 的 `packageHttpRoutes`，該模式只接受 guest HTTP GET／HEAD。

## Tailscale DERP，連內部服務

插件使用固定版本 unkernel SDK 的原生 Tailscale client，透過 DERP WebSocket 中繼 WireGuard 封包；對端及 exit node 可使用原版 Tailscale。內網、DNS 與出口需分別實際驗證。

安裝 `manifest.tailscale.json` 或較小的 `manifest.tailscale-base.json` 就包含 unkernel 所需的 Tailscale client。兩份清單共用插件 ID，切換時請更新既有插件。Base shell 版只支援 `distro: "none"` 和單核心。它在 guest 啟動時建立自己的 tailnet 節點，連線設定來自這個插件的 `net.tailscale` 和 `nativeNetworkOrigins`。[獨立 Tailscale Bridge](../tailscale/README.md) 用於瀏覽器和 Agent 工具，兩者各自管理節點身分與啟動設定。

```json
{
  "cpus": 1,
  "memoryMiB": 512,
  "disks": [],
  "jit": true,
  "distro": "none",
  "net": {
    "kind": "net",
    "backend": { "kind": "wisp", "servers": [] },
    "tailscale": {
      "controlURL": "https://controlplane.tailscale.com",
      "hostname": "unkernel-guest",
      "ephemeral": true,
      "guestAddress": true
    }
  },
  "nativeNetworkOrigins": [
    "wss://controlplane.tailscale.com",
    "wss://derp.example.net"
  ]
}
```

- `nativeNetworkOrigins` 填完整 WebSocket origin，含非預設連接埠。不要附 `/derp`、其他路徑或萬用字元。只列控制面可能可以登入，資料通道還需要實際的 DERP origin。儲存、重新掛載並核准瀏覽器提示的連線。
- 自動登入時，在「設定 → 密碼庫」存入該 tailnet 的註冊金鑰，然後在 `net.tailscale` 增加 `"authKey": "!secret.tailscale-authkey"`。若需要跨重新掛載保留節點身分，將 `ephemeral` 設為 `false` 並保留相同的控制面網址和節點名稱。
- `net.backend` 的 `servers: []` 代表沒有 Wisp 出口。未選擇 Exit Node 時，只有 tailnet／核准的內網路由會走 Tailscale；公網連線會嘗試空的 Wisp backend 並顯示 `wisp server unavailable`。選取已核准的 Exit Node 後，公網與 DNS 才走出口。
- 看到 `[tailscale] running` 和 guest 的 Tailscale IP 後，先測試已授權且正在監聽的內部服務。若要用 `curl` 診斷，Tailscale 清單請改用 `"distro": "debian"`。

```sh
ip addr show tailscale0
ip route
curl -fsS --max-time 15 http://100.100.20.10:8080/health
```

已顯示 `running` 卻連不到 peer 時，先用瀏覽器開發者工具查看 Network → WS，確認實際選到的 DERP hostname、CSP 授權及 WebSocket 握手，再確認 tailnet ACL 和服務監聽位址。用 Tailscale IP 先驗證可縮小問題範圍，成功後再用 MagicDNS 名稱測試。

### 改用 Headscale

1. 將 `net.tailscale.controlURL` 改成瀏覽器可達、具可信 TLS 憑證的 Headscale 網址，例如 `https://headscale.example.net`。將 `nativeNetworkOrigins` 的控制面項目換成 `wss://headscale.example.net`。
2. 直接沿用 Headscale 的登入或 pre-auth key 註冊方式。Headscale 常見設定是先在伺服器執行 `headscale preauthkeys create --user <USER>`，再將回傳值放入密碼庫。對端的原版 `tailscaled` 也必須加入同一個 Headscale 控制面。金鑰依控制面分開管理。[Headscale 註冊方式](https://docs.headscale.org/usage/getting-started/)
3. 若使用 Headscale 內建 DERP，確認 DERP map 公布的 endpoint 可從瀏覽器以 WebSocket 連上。控制面與 DERP 共用 origin 時，在 `nativeNetworkOrigins` 填一次即可。若是不同主機或連接埠，將 DERP origin 另列進去。反向代理需轉送 Tailscale 的 WebSocket Upgrade，並依 DERP 設定開放 STUN。此方案使用 DERP 中繼。[Headscale 反向代理設定](https://docs.headscale.org/ref/integration/reverse-proxy/)

#### 只有 `http://IP:port` 的 Headscale

- **控制通道**使用 Headscale 同一個 IP 和埠下的 `/ts2021`。瀏覽器版要求接受 WebSocket GET Upgrade。Headscale 0.29.1 有回 405 的已知回歸，修正在 0.29.2 釋出。請在 DevTools 的 Network → WS 檢查 `/ts2021` 是否回 `101 Switching Protocols`。[Headscale 0.29.2 版本說明](https://github.com/juanfont/headscale/releases/tag/v0.29.2)
- **DERP** 是另一個通道。`tailscale debug derp-map` 顯示 `HostName` 和選填的 `DERPPort`，省略連接埠時使用 443。瀏覽器 client 依這些欄位建立 DERP WebSocket，例如 `derp1h.tailscale.com` 對應 `wss://derp1h.tailscale.com/derp`。在 `nativeNetworkOrigins` 只填實際連到的 origin（範例為 `wss://derp1h.tailscale.com`），可從 Network → WS 確認。使用公開 DERP 時，Headscale 可維持既有 DERP 設定。只有要啟用 Headscale 自帶的 DERP 才需要依其文件設定 HTTPS `server_url`。[DERP map 欄位](https://github.com/tailscale/tailscale/blob/main/tailcfg/derpmap.go#L1135-L1248) · [Headscale DERP 文件](https://headscale.net/stable/ref/derp/)
- **從 GitHub Pages 直接連 LAN IP** 時，現行設定有兩個限制。用 extension 時，插件用來讀控制面 HTTP 的 `provider` 路由只允許回環位址使用明文 HTTP，像 `http://192.168.1.10:8080` 會被拒絕。控制 WebSocket 由 plugin iframe 直接建立。新版 Chromium 可在授權後允許安全頁面的 `ws://` 私有 IP 連線，但目前的隔離 iframe 未委派 Local Network Access 權限。填入 `ws://192.168.1.10:8080` 只會調整插件的 CSP，無法解除上述限制。[Chromium Local Network Access](https://developer.chrome.com/docs/modern-web-guidance/guides/security/local-network-access)

#### 公有雲 VM 只有公網 IP

GitHub Pages 使用 HTTPS。對公網 IP 的 `http://`、`ws://` 連線受混合內容限制，現行 extension 也會拒絕 Headscale `/key` 的公網明文 HTTP。插件的 origin 白名單無法解除這些限制。可保留 IP 部署，在 VM 的 TCP 443 提供帶有公網 IP SAN 的受信任 TLS 憑證。Let's Encrypt 支援公網 IP 憑證，使用 Certbot 的 `shortlived` profile，並安排自動續期及服務 reload 或 restart。[瀏覽器混合內容規則](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Mixed_content) · [Certbot IP 憑證](https://letsencrypt.org/2026/03/11/shorter-certs-certbot/)

以下 `203.0.113.10` 請換成 VM 的固定公網 IP。若由 Headscale v0.29.8 直接提供 TLS，合併這四行到現有設定，並開放雲端防火牆的 TCP 443。Headscale 服務帳號需有權讀取憑證與私鑰，非 root 服務也需要綁定 443 的權限。若已有 Nginx 在 443，讓 Nginx 載入憑證並把 `/key` 和 `/ts2021` 轉發到原 upstream，保留 HTTP/1.1 Upgrade。此時只需改 Headscale 的 `server_url`，沿用原本的內部 HTTP `listen_addr`。[Headscale v0.29.8 設定範例](https://github.com/juanfont/headscale/blob/v0.29.8/config-example.yaml) · [Headscale 反向代理設定](https://docs.headscale.org/ref/integration/reverse-proxy/)

**443 已有服務時**：使用可信 TLS 網域的反向代理提供控制面與 DERP，並保留 WebSocket Upgrade。

```yaml
server_url: https://203.0.113.10
listen_addr: 0.0.0.0:443
tls_cert_path: /etc/headscale/tls/fullchain.pem
tls_key_path: /etc/headscale/tls/privkey.pem
```

在 wasm-agent 啟用 extension，匯入 [Tailscale 清單](manifest.tailscale.json) 後貼入以下啟動設定。先把 Headscale 的 pre-auth key 存入密碼庫 `tailscale-authkey`。公開 DERP 使用原有的 map。範例的 `derp1h.tailscale.com` 是一個支援 WSS 的 relay，依 DevTools → Network → WS 顯示的實際 DERP 主機增列 origin。

```json
{
  "cpus": 1,
  "memoryMiB": 512,
  "disks": [],
  "jit": true,
  "distro": "none",
  "net": {
    "kind": "net",
    "backend": { "kind": "wisp", "servers": [] },
    "tailscale": {
      "controlURL": "https://203.0.113.10",
      "hostname": "unkernel-guest",
      "authKey": "!secret.tailscale-authkey",
      "ephemeral": true,
      "guestAddress": true
    }
  },
  "nativeNetworkOrigins": [
    "wss://203.0.113.10",
    "wss://derp1h.tailscale.com"
  ]
}
```

先確認 `curl -fsS 'https://203.0.113.10/key?v=100'` 可驗證憑證並取得控制面公鑰。重新掛載插件、核准 Headscale 的連線後，在 Network → WS 確認 `wss://203.0.113.10/ts2021` 回 `101`。若對端原版 `tailscaled` 仍指向已停用的舊 HTTP 位址，請用原本的 `--socket` 切到新的 HTTPS `--login-server`。沿用同一個 Headscale 資料庫和既有的 Exit Node 核准設定。

### 讓 guest 經 Exit Node 出網

1. 選一台同 tailnet 的裝置當出口。以 Linux 為例，啟用 IP forwarding，執行 `sudo tailscale set --advertise-exit-node`。原版 Tailscale 能提供 Exit Node 功能，瀏覽器到該節點經 DERP 中繼。[Tailscale Exit Node 設定](https://tailscale.com/docs/features/exit-nodes/configure?tab=linux)
2. 在控制面核准出口與存取政策。Tailscale 官方控制面從 Machines → Edit route settings 核准，若自訂 ACL 或 grants，需允許 guest 使用 `autogroup:internet` 或目標公網範圍。Headscale 核准該節點的 `0.0.0.0/0` 和 `::/0`，管理命令依服務端版本使用對應文件。[Headscale Exit Node 設定](https://docs.headscale.org/ref/exit-node/)
3. 開啟 unkernel 右側面板，在終端機上方的 **Exit Node** 下拉選取已核准的出口。狀態顯示「已連接出口」後才開始外網測試。選擇會保存在此插件的加密儲存空間；也可在啟動設定的 `net.tailscale.exitNode` 指定 Tailscale IP 或節點名稱。此插件與獨立 Tailscale plugin 是不同節點，出口選擇不共用。
4. 在 Debian guest 執行 `ip route`、`getent hosts example.com`、`curl -fsS --max-time 20 https://api.ipify.org`。比對最後一個指令回傳的 IP 與 Exit Node 的對外 IP。看到 `running` 或 guest 出現預設路由，只代表註冊或路由設定已生效。以節點的實際出口 IP、DNS 和 HTTPS 結果判斷是否成功。
