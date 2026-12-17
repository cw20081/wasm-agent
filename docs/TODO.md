# 待辦

現行行為見 [系統規格](SPEC.md)、[WASM Plugin 規格](wasm-agent-plugin-host.md)
和 [Wiki](wiki/README.md)（含[限制清單](wiki/limitations.md)）。本文件只列
尚未完成的工作。

- 儲存同步：新增 AWS S3／Cloudflare R2 等 S3 相容目的地、SigV4 簽章、
  加密多裝置合併、衝突處理與復原。
- Vault 與瀏覽器：驗證更多實體 Passkey／PRF、行動裝置檔案授權、跨分頁
  互斥、損毀與備份復原。評估將 Vault metadata 從 localStorage 遷至
  OPFS，以及獨立的 broker 信任邊界。
- Goose：SDK 升版時驗證原生、Worker 與背景環境，並追蹤本機 patch。
  補齊進階 Recipe（sub-recipes、response schema、settings／retry）、
  Open Plugins 相容性與宣告式 hook。補 MCP OAuth 及尚未提供的雙向能力。
- ACP：以實際第三方 adapter 驗證授權、取消與重連。補遠端
  workspace／hook／memory 管理及跨端工作檔交接。跨 client lease 尚未提供。
- 背景：補不用前景頁面即可使用的受限工作區和瀏覽器工具能力。擴充
  Chrome／Firefox 關頁與通知驗證。
- WASM Plugin：Component async／resource、WASI Preview 2、WASIX、串流與
  背壓、受限持久儲存與大檔交換、遠端依賴完整性、module worker 依賴圖、
  Range 代理和可強制執行的網路政策。wRPC 依相容對端驗證。
- Tailscale 網頁瀏覽：以官方上游為基礎補齊帶 method、headers、binary
  body 的 HTTP 與雙向 TCP 介面，經 Service Worker 轉送並以 TCP bridge
  承載 WebSocket；受控網站須與應用程式的憑證和儲存隔離。現有官方套件的
  GET 文字介面不足以承載此功能。
- Companion 發佈：評估上架 Chrome Web Store 取得固定 extension ID；
  固定 ID 定案後再評估 `externally_connectable`（Firefox 不支援網站
  externally_connectable，需雙軌維護）。
- UI：完成 A2UI 與 ACP 對話接線前，先核對套件安全性與互動驗證。補瀏覽器
  與行動相容矩陣。
