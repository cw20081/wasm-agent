# guest-tls — 瀏覽器內終止 guest TLS 的 rustls WASM 模組

rustls TLS 1.2/1.3 **server** 編成 WASM，在瀏覽器裡作為 TLS server 終止
guest 的 port 443 連線：讀 ClientHello 的 SNI、回一張自己 CA 簽的 leaf、
解密 HTTP 請求、把 broker 回應加密回去。本目錄是 unkernel 範例的一部分：
manifest 以 SHA-256 釘選 `guest-tls.mjs` 與 `pkg-web/`，`terminal.html`
在 guest-net 路徑載入它。API 合約見 `API-CONTRACT.md`。

## 快速開始

```bash
./build.sh            # cargo build + wasm-bindgen -> pkg-web/（及 pkg-nodejs/，不進 repo）
```

## 檔案

- `API-CONTRACT.md` — API 合約 v1.1
- `guest-tls.mjs` — 適配層：wasm-bindgen class → 合約的 `createTlsTerminator()` 形狀
- `src/lib.rs` — Rust 實作（rustls `ServerConnection`＋`ResolvesServerCert`，rcgen 簽 leaf）
- `pkg-web/` — 瀏覽器用（`guest_tls.js`＋`guest_tls_bg.wasm`），manifest 釘選此二檔
- `build.sh`／`Cargo.toml`／`Cargo.lock` — 建置

## 建置需求

- rustc/cargo，含 `wasm32-unknown-unknown` target
- wasm-bindgen-cli 0.2.130（與 `Cargo.lock` 的 wasm-bindgen 版本一致）
- 能 target wasm32 的 clang（ring 含 C 程式碼；clang 18 已驗證）
- rustls 釘 `=0.23.46`（見 `Cargo.toml`）

建置注意事項（細節見 `src/lib.rs` 與 `Cargo.toml` 註解）：

- `rustls-pki-types` 須開 `web` feature，否則 wasm 上 `UnixTime::now()` 不存在
- `std::time::SystemTime::now()` 在 wasm32-unknown-unknown 會 panic，改用 `web-time`
- rustls 0.23 沒有公開的 `peer_closed()`，以 `Reader::read()` 回 `Ok(0)` 判斷
  close_notify；`read_to_end` 不能用（無明文時回 WouldBlock）
- `send_plaintext` 單次 `write_all` 超過 64 KiB 會 `WriteZero`，內部以 16 KiB 切片＋drain
- rustls 預設照 client 的 cipher 順序選，須設 `ignore_client_order = true`
  才能強制 ChaCha 優先（WASM 無 AES-NI，軟體 ChaCha 較快）

## 已知限制

- 無 session resumption（每次 full handshake）
- 無 ALPN（server 不選，client fallback HTTP/1.1）
- Leaf 快取僅記憶體，不跨頁面重載（重簽約 30 ms）
- guest CA 每次掛載重新產生，私鑰只留在 WASM 記憶體；guest 只取得
  CA 憑證。
