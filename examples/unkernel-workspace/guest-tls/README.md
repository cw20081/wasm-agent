# guest-tls — 瀏覽器內終止 guest TLS 的 rustls WASM 模組

rustls TLS 1.2/1.3 **server** 編成 WASM，在瀏覽器裡扮 TLS server 終止 guest
的 port 443 連線：讀 ClientHello 的 SNI、回一張自己 CA 簽的 leaf、解密 HTTP
請求、把 broker 回應加密回去。沒有手刻 TLS，沒有 node-forge（已證偽：只會
TLS 1.0/1.1）。設計依據：`../TLS-TERMINATION-RESEARCH.md` §4–§5。

## 快速開始

```bash
./build.sh            # cargo build + wasm-bindgen -> pkg-nodejs/ + pkg-web/
cd tests-node && ./run-tests.sh   # Node 端完整驗證（curl + 5/20MB + 錯 CA + allowlist + CA 還原）
```

## 檔案

- `API-CONTRACT.md` — API 合約定案 v1.0（JS 整合一路的交接介面，勿擅改）
- `guest-tls.mjs` — 適配層：wasm-bindgen class → 合約的 `createTlsTerminator()` 形狀
- `stub.mjs` — JS stub（同形狀，握手乾淨失敗，供接線先行）
- `src/lib.rs` — Rust 實作（rustls `ServerConnection`＋`ResolvesServerCert`，rcgen 簽 leaf）
- `pkg-web/` — 瀏覽器用（`guest_tls.js`＋`guest_tls_bg.wasm` 1.23 MB）
- `pkg-nodejs/` — Node 測試用
- `browser-test.html`／`adapter-test.html` — 瀏覽器測試頁（CDP 驅動，見下）
- `tests-node/` — Node 測試 harness
- `logs/` — 建置＋測試 log

## 工具鏈（已驗證）

- rustc/cargo 1.100.1（`~/.cargo/bin`），`wasm32-unknown-unknown` target 已裝
- wasm-bindgen-cli 0.2.130
- **clang 18.1.3**（2026-12-06 本機 `apt-get install clang` 裝的；ring 含 C 程式碼，
  需要能 target wasm32 的 clang。注意：apt 預設 proxy 設定缺認證會 hang，
  須用帶認證的 egress proxy＋`Acquire::Languages=none`＋只用 `ubuntu.list`；
  另 `/etc/apt/sources.list` 本身被鎖死，改寫 `sources.list.d/ubuntu.list`）
- crates.io 直通（經沙箱 egress）；rustls 釘 `=0.23.46`

建置期踩到的坑（已修，見 `src/lib.rs` 註解）：
- `rustls-pki-types` 須開 `web` feature，否則 wasm 上 `UnixTime::now()` 不存在
- `std::time::SystemTime::now()` 在 wasm32-unknown-unknown 會 panic，改用 `web-time`
- rustls 0.23 沒有公開的 `peer_closed()`，以 `Reader::read()` 回 `Ok(0)` 判斷
  close_notify；`read_to_end` 不能用（無明文時回 WouldBlock）
- `send_plaintext` 單次 `write_all` 超過 64 KiB 會 `WriteZero`，內部以 16 KiB 切片＋drain
- rustls 預設照 client 的 cipher 順序選（curl 會選 AES-GCM），須設
  `ignore_client_order = true` 才能強制 ChaCha 優先

## 驗證結果（2026-12-06，log 在 `logs/`）

Node 端（`tests-node/run-tests.sh`，`logs/summary-node.log`）7/7 PASS：

| # | 測試 | 結果 |
|---|---|---|
| T1 | SNI curl `https://example.com:8443/` | PASS，TLSv1.3／`TLS_CHACHA20_POLY1305_SHA256`，CN=example.com，100 ms |
| T2 | 無 SNI 直連 `https://127.0.0.1:8443/` | PASS（localhost fallback leaf） |
| T3 | 5 MB | PASS，完整，87 ms（57 MiB/s） |
| T4 | 20 MB | PASS，完整，232 ms（86 MiB/s）；穩態三次 76／85／84 MiB/s |
| T5 | 錯 CA | PASS，正確失敗（curl 60） |
| T6 | allowlist | PASS：`blocked.example.com` 握手失敗（alert access denied），`example.com` 仍通 |
| T7 | CA 還原 `set_ca` | PASS，同一 CA PEM 繼續被信任 |

瀏覽器端（headless Chrome for Testing，CDP 驅動，`logs/browser-test.log`／`logs/adapter-test.log`）：
`init()` 39–53 ms、`create_ca()` 29–46 ms、首次 `feed`（含簽 leaf）37 ms、
快取後 `feed` 6.5 ms（leaf 簽發約 30 ms）；真實 ClientHello 餵入得
`state=handshaking sni=example.com`；adapter 形狀（`createTlsTerminator`、
32 上限、close／destroy、setCa 缺 key 報錯）全過；錯 record 乾淨失敗。

效能對照：純 JS node-forge 原型 20 MB 約 9.5 MiB/s → **本模組 76–86 MiB/s（約 9 倍）**；
若只用 AES-GCM 則約 21 MiB/s（ChaCha 優先是關鍵）。

## 已知限制

- 無 session resumption（每次 full handshake）
- 無 ALPN（server 不選，client fallback HTTP/1.1）
- Leaf 快取僅記憶體，不跨頁面重載（重簽約 30 ms）
- `tests-node/ca.pem`／`ca-key.pem` 是開發測試 CA，絕不可隨正式品出貨
- 原型測試 CA（`../tls-prototype/ca-cert.pem`）同樣僅供開發測試

## 不動的東西

- 不 commit、不 push、不提 upstream issue/PR
- 沒動 `~/workspace/wasm-agent/` 的正式檔案（產出全在 `wasm-agent-integration/mitm/guest-tls/`）
