# Proxy Echo (connection-proxy example)

最小的連線代理 plugin 範例：manifest 宣告 `proxySchemes: echo:// -> http://`，
host 把 `echo://backend.internal:8080/api` 改寫成 `http://backend.internal:8080/api`
交給 plugin 的 `wasmAgentProxy.onFetch` handler；handler 把 `*.internal`
主機名對映到 `127.0.0.1` 後以 `fetch` 轉送（host broker 會另外逐 origin 授權）。

這是介面形狀示範，不是隧道實作：真正的代理（例如 Tailscale）由 plugin
自己處理登入、隧道與名稱解析，host 只負責路由、目的地授權與串流。

來源：本 repo 原創範例，無上游。限制：handler 轉送受 plugin network
broker 的 method/header 上限（GET/HEAD/POST、header allowlist）約束；
需要任意 method/header 或回傳 3xx redirect 的代理應使用自己的傳輸（如 Tailscale bridge）；broker 對 redirect 一律 fail-closed。
