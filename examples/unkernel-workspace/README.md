# unkernel 終端機與選配 GUI

這是前景插件。Guest HTTP 不帶瀏覽器 Cookie，無法接手已登入分頁。互動網站請搭配 Browser Controller。關閉瀏覽器後 Linux 也會停止。詳見[工具執行架構](../../docs/wiki/architecture.md)。

| 用途 | 匯入的 manifest | 預設啟動 |
| --- | --- | --- |
| 使用 Linux 圖形程式 | [manifest.gui.json](manifest.gui.json) | Debian，800 × 600，前景插件 |
| 下載開發套件、呼叫公開 HTTP／HTTPS API | [manifest.json](manifest.json) | Debian，1 CPU，1024 MiB，MITM |
| iPad 或低記憶體裝置先試 base shell | [manifest.base.json](manifest.base.json) | Base shell，1 CPU，512 MiB，MITM + curl |
| 連 tailnet 或透過 Exit Node 出網（iPad／Base shell） | [manifest.tailscale-base.json](manifest.tailscale-base.json) | 僅 Base shell，不下載 distro 與多核心 kernel |
| 連 tailnet 或透過 Exit Node 出網（可選 distro） | [manifest.tailscale.json](manifest.tailscale.json) | 預設 Base shell，512 MiB；可改 Debian 或 Alpine |
| 只下載指定鏡像的套件 | [manifest.guest-http.json](manifest.guest-http.json) | Debian，1 CPU，512 MiB，HTTP GET／HEAD |

在 wasm-agent 解鎖後，進入「設定 → 擴充功能 → WASM Plugin」，匯入上表的單一 JSON 檔，或將該檔的 Raw URL 貼到 manifest 網址欄安裝。安裝器會下載並驗證 JSON 宣告的資產。安裝完成後，可在同一插件的「啟動設定」編輯 JSON，儲存後從右側面板開啟終端機。切換網路模式請選上表的 manifest，每次掛載使用一種網路模式。

一般 MITM 和 base shell MITM 清單共用插件 ID `unkernel_terminal`。切換時使用既有項目的更新功能，並在「啟動設定」載入新版預設值再儲存，避免沿用舊的 distro 或網路設定。Tailscale 清單有自己的 ID，可另行安裝。

來源：unkernel SDK 來自 [pithings/unkernel](https://github.com/pithings/unkernel) 的 `v0.3.0-261130-3ef745b` release；各 manifest 以 SHA-256 釘選其 archive 與本目錄的 `terminal.html`、`guest-tls/` 資產。

## GUI 操作

匯入 `manifest.gui.json` 並開啟 `unkernel_gui`。在終端啟動支援 /dev/fb0 的程式，顯示啟用後點畫面取得焦點。鍵盤與滑鼠由 [gui.js](gui.js) 送到 guest 的 evdev。Agent 可用 `canvas_snapshot`、`canvas_click`、`canvas_drag`、`canvas_scroll`、`canvas_type`，每步重新讀畫面確認。文字輸入前先點客體畫面，避免把鍵盤事件送到終端。視覺操作需要可處理影像的模型。畫面可能含敏感資訊，請先確認模型目的地。

這份 Debian 未預裝圖形桌面、Firefox 或 Chromium。若要在客體內瀏覽網頁，需自行提供圖形工作階段和瀏覽器。網路沿用下節的規則，HTTP 代理不會帶入外層分頁的登入狀態。從專案根目錄執行 `node tools/build-unkernel-gui.cjs` 重新產生插件，附加 `--check` 可核對版本。一般終端安裝不會啟動 GUI。

## MITM，不需 Tailscale

1. 安裝並啟用與應用程式配套的 native companion：wasm-agent extension（現行 0.7.12）或 userscript（現行 1.5.8；Safari 轉址只能事後偵測拒絕）。companion 預設只允許本機開發 origin；GitHub Pages（`https://cw20081.github.io`）或自架部署需把網站 origin 加入允許清單（不要加路徑），儲存後重新整理應用頁。此範例的 guest DNS、HTTP 和 HTTPS 走 companion 的 guest-http，成功日誌會顯示 `via extension`（userscript 路徑同樣經 broker 授權）。
2. 安裝一般版或 base shell 版，保留其預設啟動設定。一般版的 `distro` 可用 `debian`、`alpine` 或 `none`。要使用附有 curl 的 base shell，請匯入 **base shell 專用清單**，其中包含 curl 資產及其啟動設定。
3. 開啟終端機，按需核准插件使用的網域。DNS 走 `https://dns.google`，外站依目的 origin 個別授權。啟動時會自動把本次掛載的公開 CA 放進 guest。等終端顯示 `[ca-provision] ... exit=0` 後測試。

```sh
curl -fsS --max-time 20 https://httpbingo.org/get
curl -fsS --max-time 20 -X POST --data-binary 'hello from unkernel' https://httpbingo.org/anything
```

guest 的 TCP 443 TLS 由插件終止，HTTP 請求經宿主 broker 與 extension 送出，外站憑證由瀏覽器驗證。使用 guest 系統憑證庫的客戶端可沿用已裝好的 CA。若客戶端使用自己的憑證庫，需依該客戶端的方式加入 CA。Base shell 請用隨清單安裝的 `curl` 做驗證。

此路徑支援標準 HTTP 請求方法及請求內容。瀏覽器 Fetch 禁止 CONNECT、TRACE、TRACK，上傳上限 1 MiB，單次回應上限 128 MiB。Broker 會阻擋 HTTP 轉址，請使用最終網址並核准該來源。例如使用 `curl -fsS --max-time 20 https://www.google.com/`。HTTP/3、憑證釘選與非 HTTP 協定不適用。只需下載指定官方鏡像時，也可使用 `manifest.guest-http.json` 的 `packageHttpRoutes`，該模式只接受 guest HTTP GET／HEAD。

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
