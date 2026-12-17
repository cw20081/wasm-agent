# GPUI 獨立建置

GPUI 入口原始碼位於 `../app/src`，依賴固定於指定的 Zed commit。本目錄是
獨立的 Cargo workspace，使主站的 Trunk 建置不載入 GPUI；主介面為 React，
右側內建編輯器使用 CodeMirror 6，兩者均不依賴此建置。

```sh
cd gpui
CARGO_TARGET_DIR=../app/target cargo check --locked --target wasm32-unknown-unknown
```

建置前在專案根目錄執行 `sh tools/setup-vendor.sh --gpui`，取得固定版的
`wasm_thread` 並套用 CSP 修補；工具鏈依本目錄 `rust-toolchain.toml`
（nightly 與 rust-src）。
