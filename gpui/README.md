# GPUI 獨立建置

GPUI 原始碼保留於 `../app/src`，使用固定的 Zed commit。此目錄承載獨立 Cargo workspace，以免主站 Trunk 自動將 GPUI 注入 React 頁面。右側面板使用 CodeMirror 與 WIT Component，沒有載入這個 GPUI UI。

```sh
cd gpui
CARGO_TARGET_DIR=../app/target cargo check --locked --target wasm32-unknown-unknown
```

從專案根目錄執行 `sh tools/setup-vendor.sh --gpui`，下載固定版的 `wasm_thread` 並套用 CSP 修補。建置需安裝本目錄 `rust-toolchain.toml` 所列的 nightly 與 rust-src。
