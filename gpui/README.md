# GPUI 獨立建置

GPUI 原始碼保留於 `../app/src`，使用固定的 Zed commit。此目錄承載獨立 Cargo workspace，以免主站 Trunk 自動將 GPUI 注入 React 頁面。右側面板使用 CodeMirror 與 WIT Component，沒有載入這個 GPUI UI。

```sh
cd gpui
CARGO_TARGET_DIR=../app/target cargo check --locked --target wasm32-unknown-unknown
```

需安裝本目錄 `rust-toolchain.toml` 所列的 nightly 與 rust-src。`vendor/wasm_thread` 已依上游固定 commit 及既有構建產物重建 CSP 調整；目前僅重新驗證 WASM 編譯，獨立 GPUI 執行時及 CSP 行為需要另行驗證。這個目錄不會自動註冊到面板或主站。
