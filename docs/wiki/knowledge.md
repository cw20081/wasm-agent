# 編譯知識（compiled knowledge）

知識層記的是**事實與決策**（附來源、驗證狀態、生命週期），與偏好記憶
（你喜歡什麼）、recipe / standing rules（怎麼做、自動執行）是互補的三層。
概念重寫自 GoogleCloudPlatform/knowledge-compiler（Apache-2.0）的
OKF 筆記、多欄位 BM25、1-hop 關係圖擴展、重複守衛與三態更正；
Python CLI 與 Cloud Run MCP 不搬，格式與演算法以 Rust 重寫。

## 儲存與邊界

- 筆記存進與偏好記憶**同一加密庫**，不落地明文 vault，不降級安全。
- 知識寫入永遠不改偏好、recipe 或 standing rules；查知識不觸發檔案操作。
- 未核准的復盤知識草稿不是事實，不會被搜尋或載入對話。

## 筆記形狀

`id / title / content / kind（entity|concept|pattern|synthesis|decision|fact）/
aliases / tags / sources / verified / status（active|stable|deprecated|
retracted|historical）/ superseded_by / relations（supersedes|contradicts|
corroborates|extends|complements）/ effective_from / stale_after`。

## 驗證與來源

來源是引用參考，並不證明內容已查證。Agent 的 put / correct / merge
或接受復盤草稿均不能自行把筆記標成 verified；修改筆記後必須重新審查。
設定 → 代理 → 記憶 → 檢視完整知識筆記，可自行檢查完整內容及來源，
再將該版本標記為使用者已驗證（至少有一個非空來源），或取消標記。
審閱時若版本已變更，必須重新載入檢查。此功能不是自動來源驗真。
舊版 verified 標記未區分模型聲稱與本人驗證，升級後一律視為未驗證；
保留原筆記與來源，不刪除資料，可重新驗證。

## 怎麼用

- `knowledge_search`（唯讀）：`search` 多欄位 BM25（title 3.0、aliases 2.5、
  tags 2.0、headings 1.5、body 1.0；k1=1.5、b=0.75）加 1-hop 關係擴展，
  deprecated 降權且替代筆記被推廣，矛盾/取代以 alerts 標示；
  `index` 是封頂標題目錄（漸進揭露，不含內文）；`get` 取單篇。
  範圍外查詢會棄答（查詢詞多數不在知識庫時回空），不硬湊。
- `knowledge_write`（需授權；自動允許模式下不跳卡）：`put` 有重複守衛——近似筆記先提議合併、
  不直接寫入，`force=true` 才建立；`correct` 三態更正（權威筆記更新、
  舊版保留 deprecated 並以 superseded_by 連結、活的重述變成連結、
  historical/source 紀錄不動，`status=retracted` 為撤回）；
  `merge` 把來源筆記 deprecated 併入目標（別名/來源/關係合併，不刪除）；
  `forget` 刪除。
- 一般對話：相關筆記自動載入 context（最多 3 篇、合計封頂 1600
  bytes——以位元組計、不是字數，超限的筆記整篇不載入；每行附狀態
  （含 verified／unverified）與來源，過期筆記標示
  `STALE: re-verify before use`，deprecated／retracted 等降級狀態
  不載入），無關對話零載入；說「不要查知識」可停用本回合。
  載入的是參考資料，不授權任何工具。
- 復盤：`/optimize` 復盤同時產 recipe 草稿與知識草稿，進同一待審佇列
  （設定 → 代理 → 記憶 → 待審候選，標示「知識草稿」），核准才進知識層。
- 設定 → 代理 → 記憶可看全部知識筆記（狀態、驗證、來源）。

## 驗證

迴歸測試用 knowledge-compiler 自己的 starter vault 與 benchmark
（36 檢索案 + 16 重複案，`crates/agent/tests/knowledge_benchmark.rs`）
量測舊扁平搜尋與知識層的前後成效；另有 20 個真實工作流新案例
（`knowledge_fresh.rs`）。
