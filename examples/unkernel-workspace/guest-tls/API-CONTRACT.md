# Guest TLS 終止模組 API 合約（guest-tls）

狀態：**FINAL v1.1**，2026-12-06，v1.0 的修正版（見 §9）。v1.0 的工廠形狀、
方法簽名、FeedResult 形狀全部保留；v1.1 只修正三處 v1.0 的錯誤／遺漏，
並把 `initGuestTls` 放寬為可接受外部傳入的 WASM bytes（向下相容）。

實作：`src/lib.rs`（Rust：rustls 0.23.46 `ServerConnection`＋`ResolvesServerCert`，
rcgen 0.14 簽 leaf，ring crypto provider），經 wasm-bindgen 產出
`pkg-web/`（瀏覽器，`--target web`）與 `pkg-nodejs/`（Node 測試，`--target nodejs`）。

## 0. 模組形狀（JS 側看到的）

接線程式（`probe/terminal-probe.html` 的 443 分支）只用這一層：

```js
import { initGuestTls, createTlsTerminator } from '<path>/guest-tls.mjs';
await initGuestTls();                    // 頁面載入時一次：fetch + 實例化 .wasm
// 框架內（opaque frame，import.meta.url 是 blob: URL，glue 無法相對路徑
// fetch guest_tls_bg.wasm）：先以 package-resource 方式取回 wasm bytes，
// 再傳入：await initGuestTls(new Uint8Array(await wasmResp.arrayBuffer()));
const tls = createTlsTerminator();       // 每頁一個 terminator（一個 CA）
tls.setCa(certPem, keyPem);              // 或：const pem = tls.createCa();
const id = tls.newConnection();          // 每個 guest TCP 連線一個 id
const r = tls.feed(id, guestBytes);      // -> { tlsOut, plaintext, state, sni, error }
const enc = tls.sendPlaintext(id, httpResponseBytes); // -> Uint8Array（加密後）
const bye = tls.close(id);               // -> Uint8Array（close_notify，可能為空）
tls.destroy(id);                         // 釋放連線
```

Swap 程序（取代 probe 內嵌的 stub）：見 `guest-tls.mjs` 檔頭註解。重點：
`createTlsTerminator()` 是同步工廠，但呼叫前必須先 `await initGuestTls()`，
否則明確 throw（WASM 尚未實例化，無法建 `GuestTls`）。esbuild 打包時把
`pkg-web/guest_tls_bg.wasm` 放在 bundle 旁邊（glue 會相對路徑 fetch 它），
或用 `--loader:.wasm=file`。

## 1. `createTlsTerminator()` 回傳物件

| 成員 | 說明 |
|---|---|
| `engine: string` | 固定 `'rustls'`；接線程式用它寫 log，不做行為分支 |
| `isStub: boolean` | 固定 `false`（stub 為 `true`，見 §7） |
| `caSet: boolean`（getter） | 是否已安裝 CA（`createCa()` 或 `setCa()` 成功後為 true） |
| `createCa(): string` | **新增（暫定版無）**。在 WASM 內產生全新 MITM CA（ECDSA P-256，效期 10 年），回傳 CA 憑證 PEM。私鑰不出 WASM（除 `caKeyPem()` 供 OPFS 持久化外）。已有 CA 時 throw |
| `caPem(): string \| null` | **新增**。當前 CA 憑證 PEM（供 host 佈建進 guest trust store）；未安裝 CA 時回 null |
| `caKeyPem(): string \| null` | **新增**。當前 CA 私鑰 PEM（PKCS#8）。Host 存 OPFS；**絕不進 guest、不上網**；未安裝 CA 時回 null |
| `setAllowlist(hosts: string[]): void` | **新增**。限制可服務的 SNI；空陣列＝不限制（預設）。立即對之後的握手生效 |
| `setCa(certPem: string, keyPem: string): void` | 安裝既有 CA。`certPem` 須含 `BEGIN CERTIFICATE` 否則 throw；**`keyPem` 必填**（Plan A：leaf 在 WASM 內簽，必須有 key；缺 key 時明確 throw，見 §5）。已有 CA 時 throw |
| `newConnection(): number` | 建一個 `ServerConnection`，回傳連線 id。同時 TLS 終端連線上限 32（§5.6）；超過時 throw `Error('too many TLS sessions')` |
| `feed(id, bytes: Uint8Array): FeedResult` | 餵 guest 來的加密 bytes。**永不因 guest bytes 不合法而 throw**（未知 id 除外，見 §2）；握手／解密失敗時回 `state:'error'`＋`error` 字串，fatal alert bytes（若有）在 `tlsOut`，接線程式務必先 flush `tlsOut` 再關連線 |
| `sendPlaintext(id, bytes: Uint8Array): Uint8Array` | 把 broker 回來的明文 HTTP response 加密；任意長度皆可（模組內以 16 KiB 切片＋逐片 drain，見 §6）。連線未 open／未知 id／writer 已關時回空 `Uint8Array(0)`，不 throw |
| `close(id): Uint8Array` | 送 `close_notify`，回傳要寫回 guest 的加密 bytes（可能為空）；呼叫後連線即關閉並釋放（等同 stub 語意）；未知 id 時回空，不 throw |
| `destroy(id): void` | 立即釋放連線（guest 中途斷線時呼叫）；未知 id 時不 throw |

### 底層（wasm-bindgen class，僅供模組內部／測試使用）

`pkg-web/guest_tls.js` 另匯出 `GuestTls` class（`new GuestTls()`，
`create_ca()`／`set_ca()`／`ca_pem()`／`ca_key_pem()`／`set_allowlist()`／
`new_connection()`／`feed()`／`send_plaintext()`／`close()`／`free_connection()`／
`connection_count()`／`leaf_cache_size()`／`version()`）。接線程式不應直接用
這一層——snake_case 命名、`FeedResult` 欄位（`tls_out`／`plaintext`／`state`／
`sni`／`error`）、以及「error 用 `error` 欄位表示、state 保持 `closed`」的語意
都由 `guest-tls.mjs` 轉譯成上表的合約形狀。直接用 class 層時注意：`close()` 不釋放
連線，須再呼叫 `free_connection()`；`feed()` 的 `error` 非 null 時 state 為
`'closed'`（不是 `'error'`）。

## 2. `FeedResult`

```js
{
  tlsOut: Uint8Array,    // 要寫回 guest 的 TLS bytes（ServerHello／憑證／alert 等）；無則空陣列
  plaintext: Uint8Array, // 解密出的明文（HTTP 請求 bytes）；握手未完成時為空
  state: 'handshaking' | 'open' | 'closed' | 'error',
  sni: string | null,    // ClientHello 的 SNI（解析到才有）；直連 IP 無 SNI 時為 null
  error: string | null,  // state==='error' 時的錯誤說明；其餘為 null
}
```

狀態機（與暫定版一致，語意收緊）：

- `'handshaking'`：握手進行中。`plaintext` 為空；`tlsOut` 有 ServerHello 等待回傳。
- `'open'`：握手完成。接線程式此時才 `ev.onConnect()`。`plaintext` 可能在同
  一次 `feed` 回傳中與握手完成一起出現（ClientHello＋HTTP request 同一批 bytes 時）。
- `'closed'`：guest 送了 `close_notify`（乾淨半關），或我方已 `close()`。`error` 為 null。
  接線程式收到 `'closed'` 時不再餵 bytes；見 §4 的 race 說明。
- `'error'`：握手／解密失敗（SNI 不在 allow-list、client 不接受 leaf、版本不合、
  壞 record 等）。`error` 有說明字串；`tlsOut` **可能**帶 fatal alert bytes（有就
  flush，沒有也沒關係——某些解析失敗 rustls 不產生 alert，例如
  `InvalidMessage(HandshakePayloadTooLarge)` 時 `tlsOut` 為空，直接關 socket 即可）。
  `feed()` 本身不 throw（未知 id 時除外：adapter 回 `state:'error'`＋
  `error:'feed: unknown connection <id>'`，同樣不 throw）。

## 3. 接線程式（`terminal-probe.html` 443 分支）對模組的期望

與暫定版一致（以下為定案確認）：

1. **SNI 不由接線程式 parse**：`feed` 回傳的 `sni` 就是憑證選擇的依據；
   SNI 不在 allow-list 內時模組直接讓握手失敗（defense in depth，broker
   層 `isAllowed` 仍是第二道）。
2. **onConnect 時機（v1.1 修正，v1.0 有誤）**：`ev.onConnect()` 在 guest TCP
   連線建立時**立即**回報（`tlsConnect` 內 `queueMicrotask(() => ev.onConnect())`，
   與 port-80 分支相同），**不是**等到 TLS 握手完成。`state === 'open'` 只
   決定 log／明文開始處理的時機。原因（run 7 實證）：guest 的 TCP 堆疊要先
   收到 SYN-ACK（即 `onConnect` 觸發的）才會送出 ClientHello；等握手完成才
   `onConnect` 是死結——stub 時代 guest 從未送出任何 ClientHello，
   `curl https` 走滿 20 s timeout（exit 28），且 frame 沒有任何 `tls … refused`
   log 行。TLS-TERMINATION-RESEARCH.md §5.2 的「早報無害但語意不對」是錯的：
   `onConnect` 的語意本來就是「TCP 已建立」，TLS 握手是在已建立的 TCP 之上
   進行的，兩者不是同一層。握手失敗時：先 flush `tlsOut`（fatal alert），
   再 `ev.onClose(err)`——此時 TCP 已建立，guest 收到 alert 後會快速失敗，
   不再走滿 timeout。
3. **明文 HTTP parse 沿用現有 `startFetch`**：`plaintext` 累積到 `\r\n\r\n`
   後走同一解析，URL 一律 `https://…`；非 HTTP 明文時 `ev.onClose(new Error('not HTTP after TLS termination'))`。
4. **回應不再 chunked 重編碼**：整段 HTTP response 明文（status line＋headers＋body）
   一次餵 `sendPlaintext`，由模組分片加密；加密產物經既有 `outQueue`＋`pause()/resume()` 背壓機制寫回 guest。
   （接線程式目前是 per-chunk 呼叫 `sendPlaintext` 的串流寫法，也完全支援——
   每次呼叫各自獨立加密回傳。）
5. **關閉順序**：回應送完 → `close()` 送 `close_notify` → flush（等 `drain`）→
   `ev.onEnd()`＋`ev.onClose(null)`；guest half-close（`conn.end()`）同樣先等
   broker 回應送完再 `close_notify`。絕不在 `closed` 回呼裡直接 destroy
   底層 socket（原型踩過的坑：20 MB 會被截斷）。
6. **錯誤對照**（接線程式據此寫 log，不 crash 其他連線）：
   - SNI 不在 allow-list／client 不接受 leaf／版本不合 → `state:'error'`，
     `ev.onClose(err)`，log 記 SNI＋錯誤。
   - guest `destroy()` → `tls.destroy(id)`＋取消進行中的 broker fetch。
   - broker fetch 失敗（上游 4xx/5xx）→ **不**翻譯成 TLS alert；把上游真實
     status/body 當 HTTP 回應加密回去；只有「連不上 broker」才 `ev.onClose`。
   - 明文解析失敗 → `ev.onClose(new Error('not HTTP after TLS termination'))`。

## 4. 接線程式注意事項（實作期踩到的坑）

1. **close_notify race**：guest 的 `close_notify` 經常在**我方已 `close()`＋釋放連線之後**
   才抵達（TLS 半關競態）。此時再 `feed` 該 id 會得到 `state:'error'`（unknown connection）。
   這是預期行為，不是錯誤：接線程式在 `finished`／`closed` 後不應再 `feed`；
   若仍收到 bytes，直接丟棄，不要 log 成錯誤。Node 測試 server（`tests-node/server.mjs`）
   以 `freed` 旗標處理此競態。
1b. **guest 先送 `close_notify`（v1.1 新增）**：`feed` 回 `state:'closed'` 表示
   guest 已半關（不再送資料）。這是乾淨關閉，不是錯誤：接線程式應取消進行中的
   broker fetch（`sendPlaintext` 在此狀態下已無法加密——lib.rs 視 writer 為已關，
   回空）、`destroy(id)` 釋放連線、`ev.onClose(null)` 乾淨收尾，不要 log 成錯誤。
   注意：此時回應已無法送達 guest（writer 已關），不要再嘗試 `finishTls()`。
2. **先 flush `tlsOut` 再關**：`feed` 回傳 `error` 時 `tlsOut` 可能帶 fatal alert；
   先把 `tlsOut` 寫回 guest 再 `ev.onClose`。`tlsOut` 為空時直接關。
3. **不要對 `feed` 的 `plaintext` 用 `read_to_end` 語意**：握手未完成時
   `plaintext` 為空是正常現象，不是錯誤（模組內部已正確處理 WouldBlock）。
4. **`sendPlaintext` 是同步加密**：20 MB 明文一次呼叫約 200 ms（瀏覽器內 ChaCha
   實測 ~98 MiB/s 加密吞吐）；回傳的 `Uint8Array` 同樣是 20 MB 級——接線程式
   應沿用既有 `outQueue`＋`pause()/resume()` 背壓，不要直接灌 `ev.onData`。
5. **沒有 session resumption**（v1）：每次 full handshake；握手延遲見 §6。
6. **沒有 ALPN**：server 不選 ALPN，client（curl 等）會 fallback 到 HTTP/1.1；
   接線程式的 HTTP/1.1 解析與此一致。
7. **非 HTTP 的 TLS**（443 上不是 HTTPS）：終端解密後 `startFetch` parse 失敗時
   `ev.onClose(new Error('not HTTP after TLS termination'))`，不靜默丟棄。

## 5. 憑證

- **CA**：每份 browser profile 一個，ECDSA P-256，效期 10 年，CN=`guest-tls MITM CA`。
  產生方式二選一（見 §0）：
  - (a) 模組內產生：`createCa()`，私鑰在 WASM 內產生、永不離開瀏覽器；
    `caKeyPem()` 供 host 存 OPFS，之後 `setCa(certPem, keyPem)` 還原。
  - (b) Host 提供：host 把 cert＋key PEM 交給 frame，`setCa(certPem, keyPem)`。
  - **probe 目前的 preload 只傳 cert（`setCa(r.pem)`）在實品下會明確 throw**
    （缺 key）；落地時必須改成 (a) 或 (b)——`guestNet.ca()` 需回傳 key，或
    preload 改呼叫 `createCa()` 再把 PEM 交給 host 佈建。私鑰絕不進 guest。
- **Leaf**：per-SNI 動態簽發（`ResolvesServerCert`），SAN＝SNI 主機名，效期 7 天，
  ECDSA P-256，chain 為 `[leaf, CA]`。記憶體 Map 快取（`leaf_cache_size()` 可查）；
  過期自動重簽。**v1 沒有 OPFS/IndexedDB leaf 持久化**——頁面重載後重簽，
  每次約 30 ms（瀏覽器實測），allow-list 主機不在開機時預簽（同樣理由：夠便宜）。
- **無 SNI fallback leaf**：`CN=localhost`＋SAN `dns:localhost, ip:127.0.0.1`
  （原型已驗證的形狀）。
- **Allow-list**：`setAllowlist(hosts)`；SNI 不在清單內時 resolver 回 `None`，
  rustls 以 fatal alert（`access_denied`）中斷握手，`feed` 回 `state:'error'`。
  空清單＝不限制（預設；測試用）。broker 層 allow-list 仍是第二道防線。
- **測試 CA 注意**：`tests-node/ca.pem`／`ca-key.pem` 是 Node 測試產生的開發測試 CA，
  絕不可隨正式品出貨；瀏覽器每次 `createCa()` 產生的 CA 也是 per-profile，不進 repo。

## 6. TLS 能力與效能（實測，見 `logs/`）

- TLS 1.2＋1.3（rustls＋ring）；拒絕 TLS 1.0/1.1（Debian 13 curl 預設亦拒絕）。
- Cipher suite 順序由 server 強制（`ignore_client_order = true`）：ChaCha20-Poly1305
  優先，其次 AES-128-GCM，再 AES-256-GCM。原因：WASM 沒有 AES-NI，軟體 ChaCha
  比軟體 AES-GCM 快約 4 倍；guest（OpenSSL／curl）都支援 ChaCha。
  實測 curl 協商 `TLSv1.3 / TLS_CHACHA20_POLY1305_SHA256 / X25519`。
- 效能（Node v24，同一台沙箱 VM，curl 對 127.0.0.1）：
  - 握手：冷連線（首次 SNI，含 leaf 簽發）43–51 ms；warm（leaf 已快取）12–15 ms。
    瀏覽器內（headless Chrome，CDP 實測）：`init()` 39–53 ms、`create_ca()` 29–46 ms、
    首次 `feed`（含簽 leaf）37 ms、快取後 `feed` 6.5 ms → **leaf 簽發約 30 ms**。
  - 傳輸：5 MB 87 ms（57 MiB/s）；**20 MB 232–260 ms（76–86 MiB/s，穩態三次
    76／85／84 MiB/s）**；加密吞吐 ~98 MiB/s。對照：純 JS node-forge 原型
    20 MB 約 9.5 MiB/s → **約 9 倍**。
  - 若只留 AES-GCM（`ignore_client_order` 關閉前實測）：20 MB 約 900 ms（21 MiB/s）。
- 體積：`guest_tls_bg.wasm` 1,231,007 bytes（wasm-bindgen 後）；`pkg-web/guest_tls.js` 26 KB。
- 已知限制：無 session resumption；無 OCSP；leaf 快取不跨頁面重載；`feed` 單次
  呼叫吃完整個 `Uint8Array`（NetStack 回呼的 chunk 大小即 feed 粒度，模組內部
  `read_tls` 可處理任意切分）。

## 7. Stub 的語意（`stub.mjs`，JS 整合一路提供，已驗證）

- 與實品**同一工廠形狀**（`createTlsTerminator()`，camelCase 方法，`engine:'stub'`，
  `isStub:true`）。`feed()`：盡力從 ClientHello 抽 SNI（純解析，不驗證），然後一律回
  `state:'error'`，`error:'TLS-STUB: rustls engine not delivered yet — handshake refused cleanly'`，
  `tlsOut` 為空（stub 沒有加密引擎，發不出 alert；接線程式直接 `ev.onClose`）。
- `setCa(certPem, _keyPem)` 只驗證 PEM 格式、不簽發；`sendPlaintext`／`close` 回空；
  `newConnection` 仍計數、上限 32（超過 throw `'too many TLS sessions'`）。
- 用途：證明 443 接線不破壞現有 HTTP/DNS/apt 路徑，以及 443 收到真實
  ClientHello 時能乾淨失敗、不 hang、不 crash。**stub 下 `curl https` 預期失敗**，
  換上實品後同一接線應成功。驗證：`node` 餵真實 ClientHello 測得
  `state=error sni=example.com`（見 `logs/`）。
- **Stub 與實品的差異總表**：

  | 維度 | stub（`stub.mjs`） | 實品（`guest-tls.mjs`＋WASM） |
  |---|---|---|
  | `engine`／`isStub` | `'stub'`／`true` | `'rustls'`／`false` |
  | CA | `setCa` 只驗格式，不產生／不存 key；無 `createCa`／`caPem`／`caKeyPem` | `createCa()` 在 WASM 內產生真 CA；`setCa` 需 cert＋key；`caPem()`／`caKeyPem()` 可取 |
  | `feed` | 一律 `state:'error'`，`tlsOut` 空 | 真握手：`handshaking`／`open`／`closed`／`error`，`tlsOut` 帶 ServerHello／alert |
  | `sendPlaintext` | 一律空 | 真加密（ChaCha，~98 MiB/s） |
  | `close` | 回空、刪連線 | 回 `close_notify` bytes、刪連線 |
  | SNI | 純 parse 抽出，僅供 log | rustls 握手內讀取，決定 leaf 簽發與 allow-list |

## 8. 檔案清單

| 檔案 | 說明 |
|---|---|
| `API-CONTRACT.md`（本文件） | 合約定案 v1.0 |
| `src/lib.rs` | Rust 實作（唯一真相來源） |
| `Cargo.toml`／`Cargo.lock` | 依賴釘版：rustls `=0.23.46`、ring 0.17、rcgen 0.14、wasm-bindgen 0.2 |
| `build.sh` | 建置：cargo＋wasm-bindgen，產 `pkg-nodejs/` 與 `pkg-web/` |
| `pkg-web/` | 瀏覽器用 glue（`guest_tls.js`＋`guest_tls_bg.wasm`） |
| `pkg-nodejs/` | Node 測試用 glue |
| `guest-tls.mjs` | 適配層：wasm-bindgen class → 合約工廠形狀 |
| `stub.mjs` | JS stub（同形狀，握手乾淨失敗） |
| `browser-test.html`／`adapter-test.html` | 瀏覽器測試頁（WASM 直連／adapter 形狀） |
| `tests-node/` | Node 測試：`server.mjs`（TCP＋WASM 終端）、`run-tests.sh`、`capture-hello.mjs`、`browser-cdp.mjs`（CDP 驅動 headless Chrome） |
| `logs/` | 建置＋測試 log（`build.log`、`summary-node.log`、`browser-test.log`、`adapter-test.log`、`server-node.log` 等） |
| `tests-node/ca.pem`／`ca-key.pem` | **開發測試 CA（勿出貨）**，每次測試重產生 |

## 9. 變更紀錄

- v1.1（2026-12-06，整合驗收員）：修正三處。(1) §3.2 `onConnect` 時機：改為
  guest TCP 連線建立時立即回報，不再等 TLS `open`——v1.0 的寫法造成死結
  （run 7 實證：guest 從未送出 ClientHello，curl https 走滿 20 s timeout exit 28；
  見 `logs/70-guestnet-mitmdriver-httpsstub.txt`，全程無任何 `tls … refused` log 行）。
  (2) `initGuestTls(wasmInput?)`：新增可選參數，可傳入 WASM bytes（`Uint8Array`／
  `ArrayBuffer`／`Response`／`WebAssembly.Module`，即 wasm-bindgen `init` 接受的
  `InitInput`）；不傳時行為與 v1.0 相同（glue 相對路徑 fetch）。框架內必須傳 bytes，
  因為 import.meta.url 是 blob: URL，glue 無法相對路徑 fetch `guest_tls_bg.wasm`。
  (3) §4 新增 1b：guest 先送 `close_notify` 時的乾淨收尾（取消 fetch、destroy、
  `ev.onClose(null)`，不 log 成錯誤）。
  (4) `setAllowlist` 在 CA 安裝前呼叫時不再靜默丟棄：lib.rs 新增
  `pending_allowlist`，`install_ca` 建 resolver 時套用（run 8 實證：舊版在
  `createCa()` 之前 `setAllowlist` 等於沒設，`example.org` 的握手照樣 open，
  只靠 broker 層擋下；修後 SNI 不在清單內直接 fatal alert）。
- v1.0（2026-12-06，rustls 實作員）：定案。相對暫定版的變更：(1) 新增
  `initGuestTls()`（WASM 實例化必須是非同步前置步驟）；(2) 新增 `createCa()`／
  `caPem()`／`caKeyPem()`／`setAllowlist()`（暫定版只有 `setCa`）；(3) `setCa`
  的 `keyPem` 從選填改為必填（Plan A 定案）；(4) `close()` 後連線即釋放
  （與 stub 語意一致；底層 `close()`＋`free_connection()` 由 adapter 合併呼叫）；
  (5) `feed` 的 error 語意：底層 `error` 欄位＋`closed` state 由 adapter
  轉譯為合約的 `'error'` state；(6) `sendPlaintext` 任意長度（模組內 16 KiB
  切片＋drain，暫定版未規定）；(7) leaf 快取 v1 僅記憶體（暫定版寫的 OPFS
  兩層快取延後，見 §5）；(8) 密碼套件順序 server 強制 ChaCha 優先（見 §6）。
