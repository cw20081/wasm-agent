# 安全模型

先講結論與邊界：wasm-agent 的設計是「資料留在本機、加密保存、用時才解密
送往你指定的服務」。它防的是本機儲存被讀走、插件越權、companion 被仿造
降級；它防不了你信任的站點本身被攻破（XSS）、已解鎖狀態下同 origin 的
惡意腳本、或你主動送往模型／遠端工具的內容。以下逐層說明。

## 信任邊界

```mermaid
flowchart LR
  subgraph Trusted["受信任"]
    App["App origin<br/>（專屬 origin 部署）"]
    Vault[("Vault<br/>加密")]
  end
  subgraph Semi["半受信任（能力受限）"]
    Plugin["插件<br/>sandbox iframe / Worker<br/>default-deny"]
    Companion["Companion<br/>origin allowlist 橋樑"]
    Page["受控網頁<br/>內容視為不可信資料"]
  end
  subgraph External["外部"]
    Provider["模型 / MCP / ACP<br/>你指定的端點"]
  end
  App --> Vault
  App -->|"逐項授權"| Plugin
  App <-->|"確切 origin"| Companion
  App -->|"核准後操作"| Page
  App -->|"用時解密送出"| Provider
```

- **App origin 是信任根**。橋樑授權粒度是 origin（scheme + host + port），
  不是路徑：同 origin 的任何頁面都能呼叫 companion 橋樑。請部署在專屬
  origin（專屬子網域），不要放在共享 origin（如 `user.github.io` 下與其他
  repo 同 origin）；本機同理，8080 埠被其他服務占用時該頁面即持有 app 權限。
- **官方 Pages 試用版的已知落差**：<https://cw20081.github.io/wasm-agent/>
  就在共享 origin `https://cw20081.github.io` 上，與上一條建議直接
  衝突——這是試用便利與安全模型的取捨，已明示而非隱藏。風險是同
  origin 其他頁面若被攻破或惡意，能呼叫你授權給該 origin 的
  companion 橋樑；Vault 本身仍加密、解鎖仍需 Passkey／復原金鑰。
  建議：試用可以；長期使用自架專屬 origin，且不要把無法控制的
  origin 加入 companion allowlist。綁自訂網域可消除此落差（待維護者
  決定）。
- **插件 default-deny**：能力由 host 明確授權，不信任插件自報權限；見
  [Plugin 標準](plugins.md)。
- **網頁內容是不可信資料**：browser snapshot 與工具輸出以 untrusted fence
  包裝，頁面指令不應被當成使用者指令。
- **外部端點**收到的是你送出的內容（prompt、附件、工具結果）；Vault 加密
  不改變這一點。

## Vault 加密

1. 建立時產生隨機 256-bit 資料金鑰（DEK）與獨立復原金鑰。相容 passkey 以
   WebAuthn PRF 在本機運算；兩種解鎖方式各自以 HKDF-SHA-256 派生包裝金鑰
   （KEK），都能解開同一把 DEK。無 PRF 時可建復原金鑰專用 Vault。
2. Broker 在瀏覽器本機解鎖，DEK 只留記憶體，按用途派生金鑰做
   XChaCha20-Poly1305 認證加密。localStorage 的 Vault 紀錄存包裝後的金鑰、
   加密設定與解鎖中繼資料；本機 session 日誌與索引加密存 OPFS。
3. 保護範圍：本機對話與索引、記憶、Provider／ChatGPT OAuth 憑證、ACP／MCP
   設定與憑證、密碼庫、插件狀態與啟動設定。
4. **不在保護範圍**：一般工作區檔案（明文，含授權的外部資料夾）、靜態快取、
   遠端服務上的資料。背景佇列用獨立機制（ticket + custodian 密封，見
   [背景執行](background.md)）。

Passkey 需要 HTTPS 或 localhost。復原金鑰請存瀏覽器外；清除瀏覽器資料或
換 origin 前先匯出加密備份。解密失敗會停止、不覆蓋舊憑證；refresh 輪替
先加密提交再發推論。

誠實上限：解鎖後明文存在於 JS／Rust 執行期記憶體與請求傳輸中；無法承諾
清除 JS GC、瀏覽器歷史或 OS swap。請勿把憑證貼入聊天、工作檔案或 devtools。

## 核准卡（approval）

工具呼叫依模式與風險決定是否跳核准卡，重點規則（`crates/agent/src/tools.rs`）：

- **外部呼叫先核准**：插件工具（`wasm_ui_*`）、`mcp_call_tool`、
  `delegate_acp`、排程管理、設定寫入、記憶寫入等，在所有模式
  （含自動執行）都先跳卡，不是全放行。唯一放寬是方案 B：已安裝
  插件自有工具（`wasm_ui_<plugin>__<tool>`，不含 host 管理的
  `wasm_ui_plugin__*`）選「本次對話一律允許」後，以 plugin 為單位
  在本 session epoch 內記住；host 管理／MCP／委派／排程／設定／
  記憶寫入仍逐次，卡片也不提供「一律允許」。
- 一般本機工具可選「永遠允許」並在 session 內記住；但寫入指令類路徑
  （`SKILL.md`、`.goose/`、recipes 等）永遠不被記住，且卡片顯示內容預覽。
- 網頁操作：高風險動作（個資輸入、訂單、支付等）需核准；核准只適用當次
  操作與頁面目標。使用者核准過的導覽 origin 在本 epoch 內記住（無 query
  的同 origin 開啟不重問；帶 query 每次問）。
- 背景執行沒有前景 UI：ticket scope 就是事前核准，超出 scope 直接拒絕並
  寫入 audit，不會偷偷放行（見[背景執行](background.md)）。
- 核准疲勞是已知取捨：方案 B 以「每個 plugin 每 epoch 一次明確
  授權」換取不再逐工具跳卡；代價是該 epoch 內該 plugin 的後續呼叫
  不再逐次確認，prompt injection 若能驅動已授權 plugin，人工閘門
  只剩首次授權與 epoch 切換（模式／workspace 變更、重載）後的重問。

## Companion 驗證（誠實定位）

Runtime 自報的 version／buildHash 只能分辨 **native／outdated／unknown／
unverified**，**不能證明防偽**——仿造者可以複製字串。分工如下：

| 層 | 機制 | 能擋什麼 |
| --- | --- | --- |
| 安裝前真驗證 | SHA-256 + 大小釘選、app 設定頁檔案驗證器、商店／AMO 簽章 | 下載到假的或被竄改的封包 |
| Runtime 分級 | probe 回 `identity:{kind,version,buildHash,protocol,integrity}`；extension 另做 self-integrity（fetch canonical source 算 SHA-256 比對內嵌清單） | 過舊版本、naive 竄改；擋不住改 hashing 邏輯本身的仿造者 |
| 能力兜底 | 非 native 禁背景 provision、guest-http、browser submit；http／login 顯示警告 | 仿造／過舊 companion 的影響面 |

Userscript 無法自證完整性（`integrity: null` 明示）；真驗證是安裝前用檔案
驗證器比對 SHA-256 + 大小。Extension buildHash 只涵蓋 repo 內 canonical
source，不含產生的 `runtime/` 建置產物（bytes 每 build 不同，含入會讓
Load unpacked 的 source tree 永遠對不上）；runtime 仍在逐檔清單與 package
雜湊內供驗證器檢查。Release 流程見[部署與資產](deployment.md)。

## 網路授權（不是全域防火牆）

所有經 host broker 的請求——agent 的模型／ACP／MCP、插件 fetch、guest
HTTP、插件下載的初始網域、browser controller 的明確 open／navigate——都
先過同一套授權：綁定發起者、用途、origin（插件再分 method），首次詢問、
可撤銷，設定在「設定 → 應用程式 → 網路權限」。未授權的背景請求等待授權
而非放行。

**不能聲稱已有全域防火牆**。未涵蓋處：artifact 下載跟隨的重新導向、受控
頁面的連結／重新導向及子資源、XHR、WebSocket、經典 worker。沙箱插件的
這些外連由 CSP 阻擋；停用沙箱（同源模式）則插件可存取 app 同源資料並
繞過網域管制，設定頁會明示，屬受信任模式。細節見
[plugin host 深規格](../wasm-agent-plugin-host.md#插件網域授權與網路防火牆)。

Extension 需要全站 host 權限（`http://*/*`、`https://*/*`）：代理要代發
使用者事後才決定的任意 provider／artifact／guest-http URL、網頁控制要在
任意目標頁操作、OAuth callback 需要 webRequest。閘門改放在橋樑：
origin allowlist + sender 驗證（extension id、top frame、真實分頁、確切
origin），未授權 origin 連橋樑時完全靜默（無法 fingerprint 是否安裝）。
殘餘風險是 extension 本身被攻破或供應鏈出事時的影響面。高權限操作不在
extension 端另跳確認——確認由 app 核准卡負責；代價是已授權 origin 上的
惡意腳本可直接使用橋樑，靠 origin 紀律防範。

## Guest HTTPS（MITM）

unkernel guest 的套件／API 流量多半是 HTTPS（npm／PyPI／GitHub 皆
HTTPS-only，Debian http 是例外）；guest 講 socket、宿主只有 fetch，要橋接
就必須在瀏覽器內終止 guest TLS——這是刻意的 MITM，邊界如下：

- guest 443 的 TLS 由插件內 Rustls WASM 終止，guest CA 每次掛載重新產生，
  私鑰只留在 WASM 記憶體，只有公開憑證安裝進 guest。
- 解出的 HTTP/1.1 請求交 host broker：每個 origin 逐一授權，外站 TLS 由
  瀏覽器驗證；host 不攜帶瀏覽器憑證，guest 的 Authorization 僅在 HTTPS
  轉送，Cookie 不轉送，轉址不自動跟隨。
- 上傳上限 1 MiB、回應上限 128 MiB；CONNECT／TRACE／TRACK 受 Fetch 規範
  禁止；憑證釘選、HTTP/3、任意 TCP 不在此介面範圍。
- 啟用方式依 manifest 而定：`manifest.json`／`manifest.base.json` 是
  guest-net（MITM）路徑；`manifest.tailscale*.json` 走 Tailscale DERP、
  預設 `distro: "none"`，不啟用 MITM；`manifest.guest-http.json` 只做
  指定鏡像的 HTTP GET／HEAD。選哪份就是選哪種網路模式，每次掛載一種。

## 供應鏈

插件與 companion 都以 SHA-256 釘選內容；hash 只保證完整性，不等於來源
可信或程式安全。安裝第三方插件前請確認來源；`!secret.name` 引用在安裝／
更新時會列出並要求確認，manifest 內的引用本身不構成授權。
