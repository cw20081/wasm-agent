# Tailscale DERP 連線測試插件

## 安裝 Tailscale Bridge

在更新後的 wasm-agent 開啟「設定 → 擴充功能 → WASM Plugin」，貼上 [GitHub Raw 的 manifest 網址](https://raw.githubusercontent.com/cw20081/wasm-agent/refs/heads/feature/guest-net-mitm/examples/tailscale/manifest.json)，按「安裝」。宿主會從同一 GitHub 目錄下載右側面板、WebSocket 程式和包含 WASM 與 Go runtime 的 `tailscale-bridge.tgz`，並核對 SHA-256。若從同一個網址裝過舊版，可直接按「更新」。

安裝後在插件的「啟動設定」填入控制面、驗證方式與 DERP origin，再開啟右側面板。下方有自架 Headscale 的設定範例。

## WSL 本機安裝測試

在 WSL 的專案根目錄另開一個終端機，啟動只提供 `examples/` 檔案的本機伺服器。

```sh
node tools/serve-plugin-examples.cjs
```

保持伺服器執行，在 Windows 瀏覽器開啟本機 wasm-agent（例如 `http://localhost:8080`），進入「設定 → 擴充功能 → WASM Plugin」，將下列網址貼入安裝欄位。若出現網路授權，允許 `http://localhost:8765`。

```text
http://localhost:8765/examples/tailscale/manifest.json
```

安裝器會從 WSL 工作目錄讀取 manifest 與同目錄的相對路徑資源。修改 `tailscale.html` 或 `tailscale-websocket.js` 後，在專案根目錄重新計算 manifest 的雜湊，再用同一個網址更新插件。

```sh
node examples/tailscale/bridge/package.cjs --refresh
```

若修改 Go bridge，先依下方步驟重新編譯及打包 WASM。其他範例亦可使用 `http://localhost:8765/examples/` 加上其 manifest 路徑。manifest 宣告的外部網址仍會從該外部來源下載。可用 `PLUGIN_EXAMPLES_PORT=8766 node tools/serve-plugin-examples.cjs` 更換埠號。按 Ctrl+C 結束伺服器。

## 重新打包

`bridge/` 以固定的 Tailscale 上游 commit `a3215f1f9d3afd4a35973e4df12dc5fca87a3056` 編譯額外的 HTTP 與 TCP WASM 介面。編譯與打包範例：

```sh
git clone https://github.com/tailscale/tailscale.git /tmp/wasm-agent-tailscale-src
git -C /tmp/wasm-agent-tailscale-src checkout a3215f1f9d3afd4a35973e4df12dc5fca87a3056
node examples/tailscale/bridge/build.cjs /tmp/wasm-agent-tailscale-src /tmp/tailscale-bridge.wasm
cd /tmp/wasm-agent-tailscale-src
go env GOROOT
```

使用上一個指令輸出的 GOROOT，回到 wasm-agent 目錄後執行。

```sh
node examples/tailscale/bridge/package.cjs /tmp/tailscale-bridge.wasm /path/to/GOROOT/lib/wasm/wasm_exec.js
```

`wasm_exec.js` 必須來自實際編譯使用的 Go toolchain。打包會重建同目錄的 TGZ 並更新 manifest 的檔案雜湊。發布時將這兩個檔案和面板程式一起放在同一個 GitHub ref 下。

`js_ts_request` 提供一般 HTTP／HTTPS；`js_ts_http_open`、`js_ts_http_read`、`js_ts_http_close` 提供分段下載。`js_ts_tcp_open` 的 `tls` 選項可啟用憑證驗證，搭配 TCP 讀寫與關閉工具使用。建置時預設把 `/etc/ssl/certs/ca-certificates.crt` 作為受信任的 CA 憑證庫；可透過 `TS_CA_BUNDLE` 指定另一份 PEM 檔，應只使用可信任的 CA。

已透過隔離 Headscale／DERP 驗證 MagicDNS、HTTP／HTTPS 二進位 POST、HTTP 回應分段、TCP、TLS TCP 與節點身分保存。單次 RPC 仍受 agent-wire 訊息大小限制。大量回應應使用分段讀取。HTTP 上傳目前仍是單筆 RPC。

Bridge 提供 `js_ts_ws_open`、`js_ts_ws_send`、`js_ts_ws_read` 和 `js_ts_ws_close`。WebSocket 已透過隔離 Headscale、DERP 和原生 Tailscale 節點驗證握手與雙向訊息。右側面板也提供內網網頁。

如要在 Linux 終端內使用 Tailscale 或 Exit Node，請用 [unkernel 的 Tailscale manifest 與設定指南](../unkernel-workspace/README.md)。這個獨立範例提供瀏覽器內的 Tailscale 節點狀態、登入和 HTTP 請求工具。

預設使用 Tailscale 官方控制面。若要改用 Headscale，在插件的「啟動設定」填入以下欄位，再開啟右側面板。

```json
{
  "controlURL": "https://headscale.example.net",
  "hostname": "wasm-agent-ts",
  "authKey": "!secret.tailscale-authkey",
  "nativeNetworkOrigins": [
    "wss://headscale.example.net",
    "wss://derp.example.net"
  ]
}
```

把兩個 origin 換成實際的控制面和 DERP endpoint，若兩者共用 origin 只列一次。使用 Tailscale 官方控制面時，將 `controlURL` 換成 `https://controlplane.tailscale.com` 並同步調整 WebSocket origin。使用互動登入時省略 `authKey`。詳見 [Headscale 與 DERP 設定](../unkernel-workspace/README.md#改用-headscale)。

## 公網 IP、無網域的 Headscale

從 HTTPS 版 wasm-agent 開啟這個插件時，Headscale 的公網入口須提供可信的 IP SAN 憑證。Headscale 可繼續跑在原本的 HTTP 埠，由現有的 443 反向代理處理 TLS，將 `/key` 與 `/ts2021` 轉到 Headscale，保留 WebSocket Upgrade。使用 pre-auth key 時，登入流程可直接透過這兩個入口完成。將 Headscale 的 `server_url` 指向 `https://公網IP`，保留原有的 HTTP `listen_addr` 和公開 DERP map。[公網 IP 憑證](https://letsencrypt.org/2026/03/11/shorter-certs-certbot/) · [Headscale 反向代理設定](https://docs.headscale.org/ref/integration/reverse-proxy/)

把 `203.0.113.10` 換成 VM 的固定公網 IP。在密碼庫存入 Headscale pre-auth key，名稱用 `tailscale-authkey`。啟用 extension，核准插件的 Headscale 連線後，使用以下啟動設定。`derp1h.tailscale.com` 是示例，依 DevTools → Network → WS 顯示的實際 relay 主機加到白名單。

```json
{
  "controlURL": "https://203.0.113.10",
  "hostname": "wasm-agent-ts",
  "authKey": "!secret.tailscale-authkey",
  "nativeNetworkOrigins": [
    "wss://203.0.113.10",
    "wss://derp1h.tailscale.com"
  ]
}
```

官方 tsconnect 套件的自訂埠支援必須在目標部署實測；若控制面透過 HTTPS 公開，請確認憑證與 WebSocket 升級皆正常。

## 驗證 tailnet 資料連線

面板顯示 `Running` 且列出 peers 時，Headscale 已完成註冊並下發網路資訊。選一個已知可用的 tailnet HTTP 服務，用 Tailscale IP 搭配實際服務埠測試，例如 `http://100.64.0.8:8123`。可從插件面板或 `js_ts_fetch` 發出同一個測試，並用 `js_ts_status` 查看瀏覽器節點的 Tailscale IP。

1. 從已加入同一 Headscale 的原生節點先測 `curl --max-time 10 http://100.64.0.8:8123/`。如果原生節點也連不到，檢查目標服務的監聽位址、防火牆，以及 Headscale 是否允許該來源連到目標 TCP 8123。
2. 原生節點可連後，從目標服務所在的 Tailscale 節點執行 `tailscale ping --c=3 <瀏覽器節點的 Tailscale IP>`。若 daemon 使用非預設 socket，在 `ping` 前加 `--socket=/var/run/tailscale/hs.sock`。結果中的 `via DERP(...)` 顯示當下使用的中繼區域。[Tailscale 連線類型與測試](https://tailscale.com/docs/reference/connection-types)
3. 從瀏覽器開發者工具檢查插件 iframe 的 Console 和 Network → WS。`/ts2021` 是控制通道。若 `/derp` 的 WebSocket 被 CSP 阻擋，將錯誤中實際出現的 `wss://主機[:埠]` 加入 `nativeNetworkOrigins`，儲存後重新掛載插件。`tailscale debug derp-map` 可用來將區域代號對到主機。上面的 `derp1h.tailscale.com` 只適用於 client 實際連該台 relay 時。

### 用同一台 Headscale 驗證 DERP

檢查 DERP map 的 `HostName`。若目前發布的是 IP，而 TLS 憑證和插件白名單使用網域，請將 Headscale 的 `server_url` 設為 `https://你的公開網域`。內建 DERP 會由該設定產生 `HostName`。若使用自訂 DERP map，請將該節點的 `hostname` 改成同一個網域。可保留 `ipv4` 欄位供原生客戶端選路。[Headscale v0.29.8 的 DERP map 產生方式](https://github.com/juanfont/headscale/blob/v0.29.8/hscontrol/derp/server/derp_server.go#L68-L120)

若 Headscale 已啟用內建 DERP、`server_url` 是公開 TLS 網址，讓 443 的入口將 `/derp` 和 `/derp/probe` 一併轉給 Headscale。WebSocket 請求帶子協定 `derp`，成功時回 `101`。Headscale 的主機已在 `nativeNetworkOrigins` 時，同一 origin 的 `/derp` 也已獲准。要用同一個中繼排除公開 DERP 選擇問題，可在驗證期間保留 `derp.server.enabled: true` 與 `automatically_add_embedded_derp_region: true`，暫設 `derp.urls: []` 並確認 `derp.paths` 無其他中繼。這會變更整個 tailnet 的 DERP map，且只留自建 relay 時會失去備援。重新載入設定後，先從原生節點執行 `tailscale debug derp-map` 確認自建主機已下發，再重掛插件並檢查 `/derp` 的握手與尾網 HTTP 請求。若 `/derp` 已回 `101` 但 TCP 仍逾時，還須核對節點 online 狀態及 Headscale 對瀏覽器節點到目標服務埠的存取規則。[Headscale DERP 設定](https://headscale.net/stable/ref/derp/)

此獨立插件的 `js_ts_fetch` 用來測試 tailnet 內的服務。可以輸入 MagicDNS 完整網域與連接埠，例如 `http://device.example.com:8123/`；也可點選節點名稱帶入網址，再補上服務埠。MagicDNS 必須由控制面啟用，名稱則以節點清單為準。本地 Headscale 測試已驗證完整名稱可用。

面板提供 Exit Node 欄位，填入已核准節點的 Tailscale IP 後按「套用 Exit Node」。也可在插件啟動設定加入 `"exitNode": "100.x.x.x"`。已用 Chromium、extension、隔離 Headscale 和原生 userspace Exit Node 驗證 Google 的 DNS 與 HTTPS，並經 DERP 與原生節點交換 WebSocket 訊息。測試控制面使用自簽憑證及僅供測試的瀏覽器憑證例外。

### 傳輸與驗證

本插件從固定版本的 Tailscale tsconnect 原始碼建置，使用 DERP。登入、內網 HTTP、DNS 和 exit node 是不同測試。

### 保留瀏覽器節點身分

用新的 `manifest.json` 更新現有插件。1.105.194-derp.1 起會將 WASM 的狀態儲存介面接到 wasm-agent 的加密插件 Vault，並依控制面 URL 分開保存。換 `hostname` 只會改名稱。前一版只使用記憶體，升級後可能需要完成一次新註冊，先前產生的節點無法自動合併。如果 Headscale 已回收短期節點，瀏覽器保留的金鑰也無法讓已刪除的節點復原。更新面板檔案時需重新執行打包腳本，同步更新 manifest 中的 SHA-256。

### 網頁瀏覽限制

開啟插件設定並關閉此插件的「隔離」後，確保 wasm-agent 的 Service Worker 已註冊並重新載入頁面。連線狀態為 `Running` 時，在「內網網頁」輸入含連接埠的 Tailscale IP 或 MagicDNS 網址，按「開啟網頁」。頁面會顯示在右側面板，HTTP 請求和 WebSocket 透過該 Tailscale 節點。

關閉隔離會讓載入的網站與 wasm-agent 同源，網站能存取主程式的同源資料；只應開啟信任的服務。隔離模式下無法使用此網頁代理。代理的 cookie 在目前的 Service Worker 工作階段內保存。跨來源重新導向、第三方資源及網站自帶 Service Worker 尚未支援；不要將測試頁的成功視為所有網站皆相容。

已用安裝後的 plugin、Headscale、原生 Tailscale 節點與 Chromium 測試 iframe 載入、外部腳本、按鈕觸發 HTTP、HttpOnly cookie 和網頁內 WebSocket。尚未以實際 Home Assistant 完整登入流程驗證。

插件 ID 保留 `tailscale_webrtc` 以維持既有安裝與加密儲存的相容性；這個 ID 不代表使用 WebRTC。
