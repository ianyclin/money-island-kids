# 小小理財島雲端記帳（Cloudflare Worker ＋ D1 ＋ Durable Object）

開了雲端記帳的家庭，帳本只存在一個 Durable Object（下稱 DO）裡。裝置按「記一筆」時送出一個動作（op），DO 照收到的順序，用跟瀏覽器**同一份**
`docs/js/ledger-ops.js` 的 `applyOp` 算錢、存進 SQLite，再用 WebSocket 把新帳本推給每一台開著的裝置。設計：`notes/cloud-ledger/design.md`（這裡是批 2：伺服器）。

這是公開倉庫：`wrangler.toml` 不放帳號 ID 與金鑰；`database_id` 是佔位字串。

## 檔案

| 檔 | 做什麼 |
|---|---|
| `src/index.js` | Worker：路由、CORS／Origin、D1 的配對碼與速率限制。**不解析帳本那種大本文**（開啟時原封不動串流給 DO） |
| `src/ledger-do.js` | `FamilyLedger`：每個家庭一個 DO（`idFromName(familyId)`，SQLite 後端，WebSocket Hibernation） |
| `src/core.js` | 「算一個 op」的純函式部分（額外檢查、`applyOp`、拿掉裝置欄位、大小）。DO 與 Node 量測共用 |
| `src/http.js` | 讀本文上限、亂數、SHA-256 |
| `schema.sql` | D1：`pairings`（含 `role`）、`rate_limits`（從 sync 分支沿用，拿掉 `families` 表）、`family_quota`（家庭名額） |
| `migrations/0001_pairings_role.sql` | D1 升級（2026-12，孩子裝置）：給這一版以前建好的 D1 補 `pairings.role`。只能套一次，見「部署」 |
| `test/` | 本機測試與量測（見下面） |

### 共用 `docs/js` 的程式

`src/core.js`、`src/ledger-do.js` 直接 `import "../../docs/js/ledger-ops.js"`（它再帶 `state.js`、`util.js`、`quotes.js`）；
孩子裝置的白名單在 `docs/js/child-device.js`（`core.js` 轉出 `childMayRun`，app 的 wrapper 用同一份）。
2026-12-11 用 `npx --yes wrangler@4.172.1 deploy --dry-run --outdir <資料夾>`（只打包、不上傳）驗過：wrangler 4.172.1 的打包（esbuild）**可以**引用專案資料夾外的相對路徑，
打包結果 136.06 KiB（gzip 30.53 KiB），含 `planMonthlySavingsRewards` 與 `Asia/Taipei`。所以**不需要建置前複製步驟**（先前 4.92.0 也驗過，133 KiB）。
`docs/js` 的程式改了，Worker 也要重新部署才會用到新版（兩邊算錢的程式要同一版；部署順序見下面）。

## 架構

```
瀏覽器 ──HTTPS──▶ Worker（src/index.js）
                    ├─ D1：pairings、rate_limits
                    └─ DO「FamilyLedger」：idFromName(familyId)，一個家庭一個
瀏覽器 ──WSS（Hibernation）──▶ 同一個 DO（升級請求經 Worker 轉過去）
```

DO 的四張表（`src/ledger-do.js` 的 `SCHEMA`）：`ledger`（一列 JSON＋rev）、`ops`（每個 opId 的結果，含失敗；留 30 天）、`devices`（每台一把 token 的 SHA-256、撤銷時間）、`meta`（family_id、created_at、reward_checked_month、ops_pruned_day、ops_day＝`"<台北日期>:<今天記進 ops 的 op 數>"`）。
表只在「建家庭」那條路建立；讀的路查不到表一律當成沒有這個家庭，所以亂猜的 familyId 不會在 DO 留下儲存。

## HTTP API

全部 JSON。錯誤一律回 `{ "error": "<代碼>", "message": "<可以直接顯示的中文>" }`，不回 stack。token＝64 位 hex（每台裝置一把，伺服器產生，DO 只存 SHA-256）；familyId、deviceId＝32 位 hex。

| 方法與路徑 | 授權 | 本文 | 成功 | 失敗 |
|---|---|---|---|---|
| `POST /v1/families` | **開通碼**：標頭 `X-Open-Code: encodeURIComponent(開通碼)`（見「開通碼」）；之後每 IP 每小時 20、全域每天 200 次嘗試；家庭名額累計 50、每天 20，見「家庭名額」 | `{ ledger, label }`（上限 1,500,000＋65,536 bytes、64 層；Worker 不解析，DO 用 `normalize` 驗） | 201 `{ familyId, deviceId, token, rev: 1 }` | 503 `cloud_closed`「雲端記帳還沒開放」（沒設 secret）、403 `open_code_invalid`「開通碼不對，請向作者確認」、400 `bad_request`／`bad_ledger`（訊息是 normalize 的中文、頭像規則，或超過 64 層的「帳本格式不對」）、413 `too_large`、429（開通碼錯太多次是 `rate_limited`；`service_busy` 的訊息：嘗試太多或全域開通碼失敗太多是「雲端記帳服務現在太忙」，名額滿了是「雲端記帳名額已滿，請聯絡作者」） |
| `POST /v1/pair` | Bearer，**家長裝置**（每家每小時 20 次） | `{ familyId, role? }`（4 KB）。`role`：`"parent"`（沒給就是）｜`"child"`，其他 400 | 201 `{ code, expiresAt, ttlSeconds: 600, role }`（同一家舊碼作廢） | 400、401、403 `child_device`、404 `family_not_found`、413、429 `rate_limited`、503 `family_busy` |
| `POST /v1/pair/claim` | 無（每 IP 每小時 20、全域每小時 300） | `{ code, label }`（4 KB） | 200 `{ familyId, deviceId, token, role }`（role＝那組碼記的角色）；碼同時刪除 | 404 `pair_invalid`、404 `family_not_found`、429 |
| `DELETE /v1/devices/self` | Bearer，**家長裝置** | `{ familyId }` | 200 `{ revoked: true }`；自己的連線被關 | 401、403 `child_device`、404 |
| `DELETE /v1/families/:id` | Bearer，**家長裝置** | — | 200 `{ deleted: true }`；先 `deleteAll()`，成功了所有連線才收到 `fatal gone`，D1 裡這家的配對碼刪掉（刪不掉只記 log、照樣 200：碼最多 10 分鐘過期，領的時候 DO 也會回 `family_not_found`） | 401、403 `child_device`、404、500 `delete_failed`（`deleteAll` 失敗：不送 gone、配對碼不刪、家庭照常）、503 `family_busy`（已經在刪了） |
| `GET /v1/families/:id/devices` | Bearer，**家長裝置** | — | 200 `{ devices: [{ deviceId, label, createdAt, lastSeenDay, self, role }] }`（不含已撤銷） | 401、403 `child_device`、404 |
| `DELETE /v1/families/:id/devices/:deviceId` | Bearer，**家長裝置** | — | 200 `{ revoked: true }`；那台的連線立刻收到 `fatal auth` 並被關 | 401、403 `child_device`、404 `device_not_found` |
| `GET /v1/families/:id/ws` | 第一則訊息 `hello` | — | 101 | 403 `forbidden_origin`、426 `websocket_required` |

- **開通碼**（批 2 複驗後加：原本任何人不用驗證就能開家庭，再用自己家庭的 token 灌額度；現在開家庭一定要開通碼）：
  - 開通碼由作者自己決定、自己保管；要分享給別的家長時，給他們開通碼。Worker 只存它的 SHA-256（secret `OPEN_CODE_HASH`，64 位十六進位），不存明文。
  - **沒設 secret（或設的不是 64 位十六進位，例如誤把開通碼本身貼進去）一律拒絕開家庭**：503「雲端記帳還沒開放」。
  - 用戶端把開通碼放在標頭 `X-Open-Code`，值是 `encodeURIComponent(開通碼)`（瀏覽器的標頭只能放 ASCII；開通碼可以是中文）。Worker 解回原字、算 UTF-8 的 SHA-256，跟 secret 做定時比較。不做任何正規化（前後空白、全形半形、Unicode 組合字都照原樣算），用戶端要的話自己先 trim。
  - 開通碼錯（含沒帶、解不開）回 403；每 IP（IPv6 以 /64）每小時 5 次、全域每小時 30 次失敗，到了回 429（每 IP 的是 `rate_limited`，全域的是 `service_busy`），**這時連對的碼也 429**（不然限次數擋不住猜）。
    作法是先佔一次失敗額度再比對，對了才退回：同時打進來的一大批請求也只有前 5／30 個會被比對。錯的不寫帳本、不佔家庭名額、不算建家庭的次數。
  - 代價：有人一小時內故意錯 30 次，這一小時內誰都開不了新家庭（已經開好的家庭照常）。
  - 本機測試：`ALLOW_LOCAL="1"` 而且沒設 secret 時，用 `src/index.js` 裡公開的測試碼 `island-local-test`；`test/run.sh` 的正式設定用 `--var OPEN_CODE_HASH:<雜湊>` 另設一組中文碼，並另開一支沒設 secret 的驗 503。
- 速率限制到了上限就不再寫 D1：`rateLimit` 用一個 `INSERT … ON CONFLICT DO UPDATE … WHERE count < 上限 RETURNING`，被擋下的請求不寫任何一列（連清理過期列也不做）。
  開通碼與 `claim` 的**全域**上限另外在任何寫入之前先唯讀查一次（`SELECT count FROM rate_limits WHERE key=? AND window=?`）：滿了直接 429，連每 IP 那一列都不碰。
  查完到真的加之間被別人加滿的話，照 `rateLimit` 本身擋下，這個 IP 那一次照算（不退回）。
- 配對碼、速率限制、IPv6 以 /64 為一份、`::ffff:a.b.c.d` 當 IPv4、過期即刪（任何請求都順手刪過期的）照 sync 分支已驗收的程式。
- `POST /v1/pair` 的 familyId 在本文裡，要先讀本文（上限 4 KB）才知道去哪個 DO 驗 token；做不到 sync 分支 v25 的「先驗授權再讀本文」。
- `claim` 先在 D1 查碼、問 DO 這個家庭是不是**刪除中**（是的話 503 `family_busy`，碼不動），再用 `DELETE … RETURNING` 取回 family_id（單次使用）、叫 DO 加裝置；
  剛好在兩步之間開始刪的，把碼放回去再回 503。DO 那邊是**已刪除**（404 `family_not_found`），這組碼就用掉了。
- 家庭刪除中（`DELETE /v1/families/:id` 的 `deleteAll` 還沒有結果）：要驗 token 的幾支（要配對碼、裝置清單、移除裝置、撤銷自己、刪除）一律 503 `family_busy`「雲端正在處理，請稍後再試」，附 `retryAfter: 5` 與 `Retry-After`。
- `POST /v1/pair` 每個家庭每小時 20 次（驗過 token 之後才算，外人亂打不會用掉這一家的次數），超過 429 `rate_limited`。
- 家庭名額（**作者自家使用階段的設定；之後開放分享再調** `src/index.js` 的 `FAMILY_TOTAL_LIMIT`、`FAMILY_DAY_LIMIT`）：
  真的建成的家庭**累計最多 50 個**、**每天（台北日期）最多 20 個**，記在 D1 `family_quota`（`total`、`day:<日期>` 兩種列）。
  開啟時先佔名額（`count < 上限` 才 +1，同一個敘述，同時來的請求也不會超過），DO 沒回 201（帳本不對、太大、出錯）就退回。**刪掉的家庭不退回名額**：
  退回的話，拿得到 token 的人可以「建、刪、再建」繞過累計上限；要放寬就直接改上限或改 D1 那一列。
  超過回 429 `service_busy`、訊息「雲端記帳名額已滿，請聯絡作者」；每天的那個附 `retryAfter`（到台北午夜的秒數），累計的沒有（等也沒用）。
  已經部署過的 D1 再套一次 `schema.sql` 就會補上這張表。
- CORS 與 WebSocket 的 Origin 都只放 `https://island.sanbaofang.com`；`http://127.0.0.1:*`、`http://localhost:*` 只在 `ALLOW_LOCAL="1"` 時放行（`wrangler.toml` 不設，正式部署不放行）。
  沒有 Origin 標頭的請求（不是瀏覽器）照樣服務，跟 sync 分支一樣；有 Origin 就要在白名單裡。

## WebSocket 訊息

**裝置 → DO**

| 訊息 | 說明 |
|---|---|
| `{ t:"hello", proto:1, build, token, deviceId, since? }` | 第一則一定要是它（4 KB 以內），不然直接關（4400）。`since` 等於目前 rev 時 welcome 不帶帳本 |
| `{ t:"op", opId, type, input }` | `opId`：`[0-9A-Za-z._:-]{8,120}`，不能以 `system:` 開頭。`type`＝`OP_TYPES` 去掉 `monthlyRewards`。`input` 不含 parentPin。**`t` 與 `opId` 要放最前面**（訊息太大或超過 64 層時 DO 不往下解析，只從開頭取 opId）。每台每分鐘 60、每小時 600 個（重送也算），每家每天 3,000 個（見下面「太快」那一列） |
| `{ t:"resync" }` | 要整份帳本（回 welcome） |
| `"ping"` | 心跳；執行環境直接回 `"pong"`，不叫醒 DO |

**DO → 裝置**

| 訊息 | 說明 |
|---|---|
| `{ t:"welcome", rev, proto, serverNow, role, ledger? }` | hello 通過後。`role`＝這台是 `"parent"` 還是 `"child"`（用戶端以它為準）。帳本不帶裝置本機欄位 |
| `{ t:"state", rev, opId, by, reason, replaced?, ledger }` | 帳本變了就廣播給**所有**已驗證的連線（含送出的那台）。`by`＝deviceId 或 `system`（每月獎勵，opId＝`system:rewards:<月>:<rev>`）。`replaced: true` 只出現在換整份帳本（`replaceLedger` op）那一版，用戶端靠它（不看 `reason` 的中文）先把手上那份存成「還原前」快照 |
| `{ t:"ack", opId, ok:true, rev, result }` | 同一條連線上一定在自己的 `state` 之後 |
| `{ t:"ack", opId, ok:false, rev, error }` | 業務錯誤（中文原文）。記在 `ops`，同一個 opId 重送回同一句 |
| `{ t:"ack", opId, ok:false, rev, error:"雲端暫時存不進去，請稍後再試", retryable:true }` | 非業務錯誤（存檔失敗、程式錯），不記 `ops`；用同一個 opId 再送 |
| `{ t:"ack", opId, ok:false, retryable:true, retryAfter:<秒>, error:"記得太快了，請稍後再試" }` | 太快：這台一分鐘內已經 60 個、一小時內已經 600 個，或這個家庭今天（台北日期）已經記了 3,000 個。不記 `ops`、不算進去重，**沒有 rev**；等 `retryAfter` 秒再用同一個 opId 送（每天的那個是到台北午夜的秒數）。已經記過的 opId 重送不受每天的上限影響 |
| `{ t:"ack", opId, ok:false, retryable:true, retryAfter:5, error:"雲端正在處理，請稍後再試" }` | 家庭**刪除中**（`deleteAll` 還沒有結果）。不記 `ops`、沒有 rev；等 5 秒用同一個 opId 再送 |
| `{ t:"fatal", code, message, role? }` 後關閉（`role` 見「孩子裝置」，v35） | `upgrade_required`（4426）、`auth`（4401）、`gone`（4404，家庭**已刪除**）、`too_frequent`（4429） |

其他關閉碼：第一則不是 hello 4400；連上 10 秒沒 hello，下一個事件時關 4408；訊息太大又取不到 opId 1009；
**家庭刪除中 4503**（hello、或已驗證連線送 op 以外的訊息；不是 fatal，用戶端照一般斷線退讓後重連）。

### 一個 op 怎麼處理（`onOp`，從頭到 ack 全部同步，中間沒有 await）

0. 這台裝置的速率（記憶體滑動窗：一分鐘 60、一小時 600；只記放行的，被擋的不記）：超過回「太快」的 ack。
1. 查 `ops` 有沒有這個 opId：有就原樣回當時的 ack（rev 用當時的）。沒有的話，這個家庭今天的 op 數到 3,000 了也回「太快」。
2. 跨月檢查：台北月份跟 `reward_checked_month` 不同才算每月獎勵；有發就自成一個 rev、廣播。發不出去（例如加上獎勵超過帳本上限、存不進去）就在記憶體記下「這個月試過了」，之後的 op 不再重算、不再記錯誤；下一次 hello 再試。
3. 額外檢查：type 不認得、裝置送 `monthlyRewards`、input 不是物件、**孩子裝置送了白名單以外的 op**（「這台是孩子裝置，這件事要請爸媽在他們的裝置上做」，見「孩子裝置」）、頭像不合格 → 業務錯誤。
4. `applyOp(帳本, op, { now, newId: crypto.randomUUID })`；`runOp` 丟的 `Error` 是業務錯誤（原文）；`TypeError` 之類代表輸入形狀壞了，記成「送出的資料格式不對」（不給 retryable，免得一直重送）。
5. 業務錯誤：記 `ops`（ok=0），回 ack，帳本與 rev 不動。
6. 沒改到：只記 `ops`。有改到：拿掉裝置本機欄位（`finalize` 會寫回 `meta.updatedAt`）、`JSON.stringify` 一次、檢查大小，`transactionSync` 裡寫帳本＋rev+1＋記 `ops`，再換記憶體。
   第 5、6 步（與訊息太大、太深那條路）記 `ops` 時，今天的 op 數（`meta.ops_day`）跟那一列在同一個交易裡寫，也在同一個交易裡順手清 30 天前的 ops（每天最多一次；時間用這條連線的時鐘）；交易失敗，記憶體的帳本與計數都不前進。
   `result` 超過 4 KB 存成摘要 `{ truncated:true, 純量欄位, <陣列>Count }`，ack 與重送都回這一份（`core.js` 的 `capResult`）。
   `applyQuotes` 另驗 `quotes[].symbol`、`unavailableSymbols`：陣列最多 50 個、每個 1–12 字（照 `state.js:619-620`），不合就是「送出的資料格式不對」。
7. 廣播 `state`，最後回 `ack`。

hello：驗 proto → 家庭在不在（`gone`，只查表在不在）→ token 的 SHA-256（唯一的 await）→ 裝置與撤銷（`auth`，只查 `devices` 表）→ 每台每分鐘 20 次（`too_frequent`）→ **這時才讀帳本**（讀列＋解析）→ **每次 hello 都檢查每月獎勵**（跟本機「開 app、回前景就檢查」一樣）→ welcome。
沒驗過的 hello（亂猜的 token、別台的 deviceId）不會讓 DO 解析帳本。HTTP API 的 token 驗證（`authDevice`：要配對碼、裝置清單、撤銷、刪除）也一樣只查表在不在與 `devices` 表，
對的 token 也不讀帳本（這幾支本來就用不到帳本）。

開啟的本文、hello、op 訊息一律用 `core.js` 的 `safeJsonParse` 解析：超過 64 層丟掉（開啟回 400「帳本格式不對」；op 照開頭的 opId 記成業務錯誤「帳本格式不對」），
每一層的 `__proto__`、`constructor`、`prototype` 鍵都丟掉（不然 `ledger-ops.js` replaceLedger 的 `Object.assign` 會把 `__proto__` 當成設原型，記憶體裡的帳本跟存檔的文字算出不一樣的每月獎勵）。
開啟時的帳本跟 op 走同一條路：先 `structuredClone` 再 `normalize`。
每月獎勵不設 alarm；由 DO 用伺服器時間（台北月份）算，裝置送 `monthlyRewards` 一律拒絕。

## 孩子裝置（2026-12-12 作者拍板）

孩子們共用一台平板。孩子裝置**不綁特定孩子**（三個孩子都看得到，用上方姓名按鈕切換），能看、能送出申請，不能記帳。**由雲端把關**，不只是 app 把按鈕藏起來：

- 角色記在 DO 的 `devices.role`（`'parent'` 預設｜`'child'`）。角色出現以前加入的每一台都是家長裝置：舊家庭的 DO 開機時（constructor 的 `upgradeDevicesTable`）
  先用 `PRAGMA table_info(devices)` 看有沒有 `role` 欄（2026-12 wrangler 4.172.1 本機實測 DO 的 SQLite 可以用），沒有才
  `ALTER TABLE devices ADD COLUMN role TEXT NOT NULL DEFAULT 'parent'`；還沒建家庭的 DO（亂猜的 familyId）先看表在不在，什麼都不建。
  - 升級保險（2026-12）：ALTER 失敗而且確定還是沒有 `role` 欄時，記 log、設 `noRoleColumn`：`deviceByHash`、`listDevicesFor` 改用不含 `role` 的查詢、一律當家長裝置
    （沒有 `role` 欄就不可能有孩子裝置）；`addDevice` 照常加家長碼的裝置（不寫 `role`），**孩子碼不加**（回 500 `server_error`，不然會變成家長權限）。
    本機測試：`test:legacyDevices` 再 `test:upgradeDevices { failAlter:true }`（只在 `ALLOW_LOCAL=1`）。
- 角色由配對碼決定：家長裝置 `POST /v1/pair { role:"child" }` 拿一組孩子碼，D1 `pairings.role` 記著，`claim` 時照它加裝置。沒帶 role（上一版 app）＝家長碼。
- 孩子裝置打 `POST /v1/pair`、`GET …/devices`、`DELETE …/devices/:id`、`DELETE /v1/devices/self`、`DELETE /v1/families/:id` 一律 403 `child_device`，訊息同一句。
  要配對碼那支在算「每家每小時 20 次」之前擋（孩子裝置不會用掉家長的次數）。孩子裝置不能自己離開：要家長在家長裝置把它移除。
  它收到 `fatal auth`（被移除）或 `fatal gone`（家庭被刪除）時（2026-12 起，`docs/js/cloud.js` 的 `leaveAsChild`）：**不把雲端帳本留成本機帳本**——
  只清這台的雲端鑰匙（cloud、cloud.device、cloudcache、cloud.seen），本機帳本鑰匙不寫；加入前沒有自己的帳本就回第一次使用頁，有的話那一份原封不動（不是雲端那份）；
  講一次「這台已經從雲端記帳移除。要再加入，請爸媽給新的配對碼。」。不存快照、不寫帳本，所以孩子裝置不會卡住（stuck）。家長裝置照原本的流程改回本機。
  - v35：孩子裝置不排 IndexedDB 快照；離開時刪掉 pre-cloud 以外、加入（cloud 鑰匙的 `joinedAt`）之後的快照，沒有 `joinedAt`（v35 以前加入）就刪全部 pre-cloud 以外的。刪不掉也照樣離開。
  - v35：`fatal` 的 `auth`／`gone` 附 `role`（這條連線已驗證、或 hello 的 token 對得上這台只是被撤銷了）；用戶端以它為準，所以 v30 領走孩子碼、role 從沒寫回就被移除的那台也走孩子裝置的路。
    家庭已刪除之後才來的 hello（表已經不在）查不到角色，不附。
- op：hello 時把角色記在連線上，`computeOp(…, { role })` 在 type、input 形狀驗過之後、其他額外檢查之前看白名單。白名單以外的回業務錯誤
  「這台是孩子裝置，這件事要請爸媽在他們的裝置上做」：記進 `ops`，重送回同一句，帳本不動。
  這種被擋下的 op **不算進全家每天 3,000 個**（2026-12；`computeOp` 回 `childBlocked:true`），仍算進那台自己的每分鐘 60／每小時 600。
  全家今天已經 3,000 個時，孩子裝置的 op 照樣先收到「太快」（每天的檢查在白名單之前）。
- 第一次使用頁用家長碼加入、第二步（設操作碼）按「取消」：用剛領到的 token 打 `DELETE /v1/devices/self` 撤銷那一台（2026-12）。直接關頁就撤銷不到：
  家長的裝置清單對「從沒上線過」（`lastSeenDay` 是空的）的裝置標「還沒完成加入」，由家長移除。

白名單（`docs/js/child-device.js` 的 `childMayRun`；寫成明確的「動作＋action」清單，不寫成「不用操作碼的都准」：之後多一個不用操作碼的動作，孩子裝置不會自動多一項；有 action 的動作，不認得的 action 一律不准）：

| op | action | 孩子裝置 | 依據 |
|---|---|---|---|
| `updateSavingsTransfer` | `request` | 准 | 不用操作碼（我想多存一點到爸媽銀行） |
| `updateSavingsTransfer` | `approve`、`reject` | 不准 | 要操作碼 |
| `updateFamilyProject` | `claim`、`submit` | 准 | 不用操作碼（認領、回報完成） |
| `updateFamilyProject` | `create`、`update`、`approve` | 不准 | 要操作碼 |
| `updateDreamJar` | `create` | 准 | 不用操作碼（建立夢想） |
| `updateDreamJar` | `update`、`activate`、`complete`、`delete`、`update-completed` | 不准 | 要操作碼（`ledger-ops.js` needsParentPin） |
| `updateGardenSpecies` | — | 准 | 不用操作碼（選樹種） |
| `saveMonthlyReflection` | — | 准 | 不用操作碼（每月回顧） |
| `addTransaction` | 全部（零用錢、花費、獎勵） | 不准 | 作者定：記帳只在家長裝置（零用錢、花費本來不用操作碼，也不准） |
| `applyQuotes` | — | 不准 | 作者定：行情寫入只在家長裝置（本來不用操作碼） |
| `replaceLedger` | — | 不准 | 作者定：換整份帳本只在家長裝置（本來不用操作碼） |
| `monthlyRewards` | — | 不准 | 只有雲端自己發（任何裝置送都回「每月存錢獎勵由雲端自動發放」） |
| `setPiggyBankBalance`、`updateActivityRecord`、`updateSavingsRate`、`updateProfile`、`addProfile`、`removeProfile`、`addInvestmentPurchase`、`voidInvestmentPurchase`、`correctInvestmentPurchase`、`updateHoldingMarketValue`、`recordAnnualHarvest`、`voidAnnualHarvest`、`correctAnnualHarvest`、`updateInvestmentPreset` | 全部 | 不准 | 要操作碼 |

`test/unit.test.mjs` 把 `OP_TYPES` 每個動作、每個 action 跟這張表與 `needsParentPin` 對帳（准的都不用操作碼；不用操作碼卻不准的只有記帳、行情、換整份、每月獎勵）。

## 大小上限

- 程式的上限：帳本 **1,500,000 bytes**（UTF-8，`src/core.js` 的 `MAX_LEDGER_BYTES`；開啟、op、replaceLedger、每月獎勵共用）、一則訊息／開啟的本文 1,500,000＋65,536。超過回「帳本太大（多半是照片），雲端記帳存不進去」（op 是業務錯誤、記進 `ops`、不給 retryable；開啟時 413 `too_large`）。
  為什麼是 1.5 MB：作者的真實帳本約 35 KB；頭像上限 200,000 字 × 5 位約 1 MB，再留一點給紀錄。這個數字同時決定一個家庭最多佔多少儲存、每則廣播最大多大（design.md 9.1 R9）。
- DO〈Limits〉（dateModified 2026-11-13）的 SQL 表：「Maximum string, `BLOB` or table row size | 8 MB」。1,500,000 離它很遠。
- wrangler 4.172.1（workerd 1.20261207.1）本機實測（`test/ws.test.mjs` D9，帳本先在 Node 用同一段程式精算到剛好的 bytes）：剛好 1,500,000 bytes 的帳本存得進去，丟掉記憶體後從 SQLite 讀回來逐字相同；
  1,500,001 與 1,530,000 bytes 回「帳本太大」（這兩個的訊息都沒超過訊息上限，是 `computeOp` 量 UTF-8 擋的）；開啟時上傳 1,500,000 收、1,500,001 與 1,530,000 回 413。單元測試另驗 1,500,000 收、1,500,001 拒。
  上限還是 6,000,000 的時候也實測過 5,900,000 bytes 存得進去。正式環境沒驗（要部署才知道）。
- 舊版對照：wrangler 4.92.0 帶的 workerd 1.20260515.1 本機一個字串約 2,199,975 bytes 就丟 `SQLITE_TOOBIG`，跟文件不一致；所以 wrangler 改釘 4.172.1。
  DO 仍把 `SQLITE_TOOBIG` 當成同一句業務錯誤（帳本太大）：記進 `ops`、不給 retryable；開啟時回 413。
- 頭像：表情符號（16 個 UTF-16 單位以內、不含 ASCII），或 `data:image/(jpeg|png|webp);base64,…` 且 200,000 字以內（跟 `state.js` normalize 的上限一致）。`https://` 之類一律拒絕：畫面會把它當 `<img src>` 載入。檢查在 `updateProfile`、`replaceLedger` 的每一位、開啟時的帳本三處。

## 量測（2026-12-11，作者的 Mac）

### CPU（D15；design.md 9.2 Q5）

**結論：**
- 真實家庭帳本約 35 KB（作者 12-09 備份 34,678 bytes），一個 op 約 0.8 ms（Node 量的 CPU，含喚醒後讀列＋解析）。
- 合成的 2 MB 帳本，一個 op 約 21 ms。
- Free 方案 DO 的 CPU 上限，Cloudflare 文件自相矛盾（10 ms 還是 30 秒，原文見下面），沒辦法事先確定。
- 所以先用 Free 方案部署，部署後看 Workers Logs（invocation log 有每次呼叫的 CPU time）；**若出現 CPU 超限再升 Paid**。照下表，帳本要長到約 1 MB（平均 9.10 ms、最大 12.35 ms）才會碰到 10 ms 那一檔。

Node（`test/bench-node.mjs`，`process.cpuUsage()`，30 次，前 3 次暖機不算）：

| 帳本 | 喚醒後一個 op（讀列＋解析＋computeOp＋寫回） | 醒著的一個 op | hello 的獎勵檢查 |
|---|---|---|---|
| 作者 12-09 真實備份（34,678 bytes、93 筆） | 平均 0.80 ms／最大 1.46 | 平均 0.53／最大 1.02 | 0.10／0.18 |
| 合成約 1 MB（1,071,216 bytes、2,100 筆、5 張 60 KB 頭像） | 平均 9.10 ms／最大 12.35 | 6.01／7.05 | 4.04／5.08 |
| 合成約 2 MB（2,135,516 bytes、5,000 筆、5 張 60 KB 頭像） | 平均 21.01 ms／最大 47.01 | 15.67／38.74 | 9.76／16.01 |

wrangler dev 本機（`test/bench-wrangler.mjs`，20 次；`test:evict` 丟掉記憶體帳本模擬喚醒；DO 內 `performance.now()` 實測以 1 ms 為單位會前進。這張表是改釘 4.172.1 之前用 wrangler 4.92.0 量的，沒有重量）：

| 帳本 | DO 內：讀列＋解析 | computeOp | 寫入 | 廣播 | 用戶端往返（丟快取後）|
|---|---|---|---|---|---|
| 真實備份 | 0.05／最大 1 ms | 0.65／1 | 0.20／1 | 0.05／1 | 平均 2.04／最大 2.42 ms |
| 合成約 1 MB | 2.60／3 | 5.55／6 | 1.95／3 | 1.70／3 | 26.44／33.08 |
| 合成約 2 MB | 6.00／8 | 16.35／29 | 4.50／8 | 3.75／7 | 61.84／174.86 |

這些是本機近似值。workerd 本機沒有辦法量真正的 CPU 時間；真正休眠喚醒（建 isolate、跑 constructor）也沒有量到。正式環境的數字：Workers〈Limits〉（2026-11-25）寫
「Workers Logs — CPU time and wall time appear in the invocation log」，部署後去那裡看。

CPU 上限的原文（三段說法不一致，沒查證到 Free 方案的 DO 到底是哪一個；所以照上面的結論：部署後看 Workers Logs，出現 CPU 超限再升 Paid）：
- DO〈Limits〉表：「CPU per request | 30 seconds (default) / configurable to 5 minutes of active CPU time」；註 4：「Each incoming HTTP request or WebSocket *message* resets the remaining available CPU time to 30 seconds.」
- 同一頁 FAQ：「Durable Objects are Worker scripts, and have the same per invocation CPU limits as any Workers do.」
- Workers〈Limits〉：「CPU time per HTTP request | 10 ms | 5 min (default: 30 seconds)」（Free 是 10 ms）。

### DO 送出的 WebSocket 訊息大小

- DO〈Limits〉（2026-11-13）表：「WebSocket message size | 32 MiB (only for received messages)」。
- Workers〈WebSockets〉（runtime API，2026-11-18）：「WebSocket messages received by a Worker have a size limit of 32 MiB (33,554,432 bytes). If a larger message is sent, the WebSocket will be automatically closed with a `1009` "Message is too large" response.」
- 兩頁都只寫**收到**的上限，**送出的上限文件沒寫**。
- 本機實測（`test/ws.test.mjs`）：一則 1,956,430 bytes 的 `state`（2 MB 帳本；帳本上限改成 1.5 MB 之後，測試改用約 1.4 MB）兩條連線都完整收到；`test:blob` 掛鉤送 2 MiB、8 MiB、33 MiB（34,603,008 bytes）一則，用戶端都完整收到。正式環境沒驗。

### 跨執行環境（D8）與 Asia/Taipei

`bash test/equiv/run.sh`：同一份 `test/equiv/base.json`、固定 ctx，44 組（OP_TYPES 23 種每種至少一組有改到帳本，另有業務錯誤 3 組、台北時間 2 組）在 Node 26.13.1、workerd（wrangler 4.172.1／workerd 1.20261207.1；改釘之前用 4.92.0 也跑過，結果相同）、Google Chrome 158 headless 各跑一次，
三個結果 365,634 bytes、sha256 `a022ad5a…f0f8e` 逐字相同；workerd 裡 `taipeiDate(2026-12-31T16:30:00Z)`＝`2027-01-01`。DO 測試 D7 也用 testNow 驗了同一件事。

## 刪除之後還救不救得回來（Time Travel／PITR）

- **DO**：DO〈SQLite-backed Durable Object Storage〉（2026-12-08）PITR 一節：「the following point-in-time-recovery (PITR) API methods are available to restore a Durable Object's embedded SQLite database to any point in time in the past 30 days.」、
  「The PITR API is not supported in local development because a durable log of data changes is not stored locally.」；`deleteAll` 一節：「`deleteAll()` removes the entire contents of a Durable Object's private SQLite database, including both SQL data and key-value data.」、「`deleteAll()` operations are atomic (all or nothing).」
  - **`deleteAll()` 之後 PITR 還能不能退回刪除前，文件沒寫（未查證）**；本機不支援 PITR，也沒辦法試。
  - 文件寫的 PITR 是 DO 程式裡呼叫的 API（`ctx.storage.getBookmarkForTime`、`onNextSessionRestoreBookmark`），要救就得部署一段會呼叫它的程式；儀表板有沒有入口，文件沒寫。
  - 所以「刪除雲端資料」的說明照 design.md 9.2 Q8 的建議文案，不能說「雲端上已經完全沒有了」。
- **D1**：D1〈Time Travel and backups〉（2026-12-08）：「You can restore a database to any minute within the last 7 days on the Workers Free plan or 30 days on the Workers Paid plan.」、「You do not need to enable Time Travel. It is always on.」、
  「Restoring a database to a specific point-in-time is a *destructive* operation, and overwrites the database in place.」這裡的 D1 只有配對碼（碼對應到哪個 familyId）與速率計數，**沒有帳本、沒有 token**；刪掉的配對紀錄 Free 方案 7 天內還能被還原出來，但只拿到 familyId，沒有 token 進不了 DO。

## 部署（批 5，作者做）

需要 Node 22 以上。**wrangler 固定 4.172.1**（README、`schema.sql`、`test/` 都用這一版）。

```bash
cd cloud-worker
npx --yes wrangler@4.172.1 login
npx --yes wrangler@4.172.1 d1 create money-island-cloud      # 印出 database_id，貼進 wrangler.toml（不想公開就只改在本機）
npx --yes wrangler@4.172.1 d1 execute money-island-cloud --remote --file=./schema.sql
# wrangler.toml 把 routes 那一段的註解拿掉（雲端位址 island-cloud.sanbaofang.com，見下面「雲端位址」），然後：
npx --yes wrangler@4.172.1 deploy                             # 不要加 --var ALLOW_LOCAL:1
# 開通碼（沒做這一步之前，開家庭一律回「雲端記帳還沒開放」）：先算雜湊，再把印出來的 64 位十六進位貼進去。
# 下面這三行是一段：開通碼用 read -s 讀（打字時不顯示），不會留在 shell 的歷史紀錄；bash、zsh 都能用
printf '開通碼（輸入時不會顯示）：'; read -rs CODE; echo
printf %s "$CODE" | shasum -a 256 | cut -c1-64
unset CODE
npx wrangler@4.172.1 secret put OPEN_CODE_HASH               # 問值的時候貼上雜湊，不是開通碼本身
```

- 開通碼由作者自己決定、自己保管，不要寫進倉庫或 `wrangler.toml`；分享給別的家長時，給他們開通碼。要換開通碼就重算雜湊、再 `secret put` 一次（已經開好的家庭不受影響）。
- **開通碼建議 10 個字以上**，不要用生日、電話、門牌這類別人猜得到的；可以是一句中文。雲端只擋「一小時試幾次」（每 IP 5 次、全域 30 次），擋不住慢慢猜，所以碼本身要難猜。
- 不要把開通碼直接寫在指令裡（例如 `printf %s '開通碼' | shasum`）：整行會留在 `~/.zsh_history`／`~/.bash_history`。上面用 `read -s` 讀進變數、算完 `unset`，歷史紀錄裡只有那三行指令。
- `printf %s` 不會在後面多一個換行（`echo` 會，算出來的雜湊就對不上）。`read` 會去掉前後空白，跟 app 送出前的 trim 一樣。終端機要是 UTF-8（macOS 預設就是）。

- 第一次部署會套 `[[migrations]] tag="v1" new_sqlite_classes=["FamilyLedger"]`。之後改 DO 的類別名稱或刪類別要加新的 migration。
- 部署順序一律**先 Worker、再 PWA**；Worker 要能接受上一版 app 的 proto（`src/core.js` 的 `MIN_PROTO`）。
- **這個服務只往前修、不回滾。**若一定要回滾 Worker：先在家長裝置移除所有孩子裝置，並刪掉 D1 裡 role='child' 的配對碼，否則孩子裝置會拿到家長權限。
  （刪配對碼：`npx --yes wrangler@4.172.1 d1 execute money-island-cloud --remote --command "DELETE FROM pairings WHERE role = 'child'"`）
- 部署後檢查：用家長裝置打開家長區「雲端記帳」→「列出已加入的裝置」，每一台的角色（家長裝置／孩子裝置）都對、清單讀得出來。

### 升級到孩子裝置那一版（2026-12，SW v31）：先 D1、再 Worker、最後 app

這一版以前建好的 D1，`pairings` 沒有 `role` 欄。新版 Worker 寫入與領取配對碼都會用到它，所以**D1 要在 Worker 之前升級**
（反過來的話，從 Worker 部署好到 D1 升級之間，每一次要配對碼、領配對碼都會失敗）。舊版 Worker 不寫這一欄，`DEFAULT 'parent'` 會補上，所以先升 D1 對正在跑的舊版沒有影響。
DO 裡的 `devices.role` 不用手動升：新版 Worker 部署後每個家庭的 DO 開機時自己補。

```bash
cd cloud-worker
npx --yes wrangler@4.172.1 d1 execute money-island-cloud --remote --file=./migrations/0001_pairings_role.sql   # 只能套一次；第二次會失敗「duplicate column name: role」（不會改到東西）
npx --yes wrangler@4.172.1 d1 execute money-island-cloud --remote --command "SELECT sql FROM sqlite_master WHERE name = 'pairings'"   # 看到 role TEXT NOT NULL DEFAULT 'parent'
npx --yes wrangler@4.172.1 deploy                                                                      # Worker（不要加 --var ALLOW_LOCAL:1）
cd ../site-worker && npx --yes wrangler@4.172.1 deploy                                                 # app（docs/，SW v31）
```

- 新 Worker 對上一版 app（v30，不知道角色）：要配對碼不帶 `role`＝家長碼；claim、welcome、裝置清單多一個 `role` 欄位，v30 不看；op 的白名單只對 `role='child'` 的裝置生效，
  而孩子碼只有新版 app 要得到。所以 v30 的家長裝置行為完全不變。孩子碼要是被還沒更新的 v30 平板領走：那台的畫面照家長裝置畫（記一筆、家長區都看得到），
  但雲端照樣只准白名單、家長的 API 照樣 403；更新到 v31 後，welcome 帶的 `role:"child"` 會把它改成孩子裝置的畫面。
- 新 app 對上一版 Worker（萬一 app 先上線）：welcome、claim 沒有 `role` 一律當家長裝置（那一版只有家長裝置）；要孩子碼時上一版 Worker 會悄悄發一組**家長碼**，
  app 看回應沒有 `role:"child"` 就不把碼交出去，改講「雲端服務還沒更新，暫時不能加入孩子裝置」（那組碼 10 分鐘後自己過期）。

### 雲端位址

- 定案：`https://island-cloud.sanbaofang.com`（app 在 `https://island.sanbaofang.com`；`docs/js/cloud.js` 的 `DEFAULT_BASE` 是同一個）。
- `wrangler.toml` 的 `routes` 先留註解（本機測試 `wrangler dev --local` 用不到）；部署前拿掉註解，`custom_domain = true` 會讓 Cloudflare 自動建 DNS 與憑證。
- 前提：`sanbaofang.com` 這個網域（zone）要在同一個 Cloudflare 帳號裡；`island-cloud` 這個子網域不能已經有別的 DNS 紀錄。
- 這是 API 的位址，跟 CORS 白名單無關：白名單放的是 app 的網址 `https://island.sanbaofang.com`（`src/index.js` 的 `ALLOWED_ORIGINS`），不用改。

## 本機測試（不用登入）

```bash
cd cloud-worker
bash test/run.sh [工作資料夾]          # 單元＋正式設定 API＋沒設開通碼的正式設定＋dev 設定 DO＋重啟檢查；最後一行 unit=0 prod=0 closed=0 dev=0 ws=0 restart=0 就是全過
bash test/equiv/run.sh [工作資料夾]    # D8：Node／workerd／Chrome 逐字相同（需要 Google Chrome，別的位置用 CHROME=<路徑>）
node test/unit.test.mjs                # 只跑單元（不用 wrangler）
```

- `run.sh` 的埠在 30000–39999 隨機挑；每次用新的工作資料夾（速率限制的額度會被測試用掉；家庭名額由測試用 `wrangler d1 execute` 在各段前歸零）；跑完把 wrangler 與 workerd 整棵行程樹關掉。
  `ws.test.mjs` 有一段真的等 `retryAfter` 秒（約 1 分鐘）看每分鐘的 op 上限會不會恢復。
- 測試時鐘：只在 `ALLOW_LOCAL=1` 時，hello 的 `testNow`（之後這條連線的 op 都用它）與開啟時的 `X-Test-Now` 標頭才算數；正式設定有一條測試確認帶了也沒用。
- 只在 `ALLOW_LOCAL=1` 時才有的測試掛鉤：`{t:"test:evict"}`（丟掉記憶體帳本）、`{t:"test:blob", bytes}`（送一則大訊息）、ack 的 `timing`、
  `{t:"test:stats"}`（回 DO 解析帳本幾次、每月獎勵算了幾次、記憶體裡有沒有帳本、今天的 op 數）、`{t:"test:deleteDelay", ms}`（下一次刪除家庭時在 `deleteAll` 之前多等 ms，測「刪到一半有 op 進來」）、
  `{t:"test:opRate", fill, ageMs}`（把這台的 op 時間紀錄換成 fill 筆「ageMs 以前」）、`{t:"test:opsToday", n}`（把今天的 op 數設成 n）、`{t:"test:failCommit"}`（下一次 commit 在交易裡寫完才丟錯）、
  `{t:"test:failDelete"}`（下一次刪除家庭時 `deleteAll` 丟錯）、`{t:"test:revokeMe"}`（撤銷這條連線的裝置，跟 HTTP 撤銷同一支 `revokeNow`）。`test:evict` 也會丟掉今天 op 數的記憶體副本（改從 meta 讀回）。
  `{t:"test:legacyDevices"}`（把 devices 表改回沒有 role 欄）、`{t:"test:upgradeDevices", failAlter}`（在這個 instance 重跑開機的就地升級；failAlter＝ALTER 那一步丟錯）、`{t:"test:devicesSchema"}`。
  正式設定（`run.sh` 的 prod）有測試確認這些送了都不生效。

量測（D15）：

```bash
node test/bench-node.mjs                                       # Node；REAL=<備份檔> 可加一份真實備份（只讀）
# 先開一支 dev：npx --yes wrangler@4.172.1 d1 execute money-island-cloud --local --persist-to <資料夾> --file=./schema.sql
#              npx --yes wrangler@4.172.1 dev --local --persist-to <資料夾> --port <埠> --inspector-port <埠> --var ALLOW_LOCAL:1
BASE=http://127.0.0.1:<埠> node test/bench-wrangler.mjs        # REAL=<備份檔> 同上
```

用真實備份量過之後，那個 `--persist-to` 資料夾裡就有真實帳本：量完整個刪掉，不要放進倉庫。

## 用戶端（批 3）的本機測試：selftest＋兩台端對端

```bash
cd cloud-worker
bash test/e2e/run.sh [工作資料夾]      # 最後一行 selftest=0 e2e=0 就是全過
```

- `run.sh` 每次用新的工作資料夾：先 `wrangler d1 execute --local --persist-to` 套 `schema.sql`，起 `wrangler dev --local --var ALLOW_LOCAL:1`（開通碼用上面的本機測試碼 `island-local-test`），
  再起 docs 的靜態伺服器（`test/e2e/server.py`，只綁 127.0.0.1、`request_queue_size=128`、一律 no-store）。埠在 40000–49999 隨機挑。跑完把 wrangler／workerd 整棵行程樹與伺服器收掉；Chrome 由腳本自己關。
- `test/e2e/selftest.mjs`：headless Chrome（`Emulation.setFocusEmulationEnabled`）跑 `docs/dev/selftest.html`，印 `PASS n / FAIL n` 與每一條 FAIL。
- `test/e2e/e2e.mjs`：兩個 Chrome 使用者資料夾當兩台（A：390×844 iPhone UA；B：1280×800），只用假資料（端對端測試家、小明、小美）。依序：
  A 開啟（家長區輸入開通碼）→ A 記一筆 → A 拿配對碼 → B 在第一次使用頁用配對碼加入並當場設操作碼 → 一邊記另一邊多久看到 → 兩台同時各記 10 筆（雲端 rev +20、兩台快取逐字相同、紀錄頁文字相同）→
  B 斷網（`Network.emulateNetworkConditions`）記帳鈕停用與那一行字、console 寫入丟「沒有網路」→ 恢復後補齊 → B 送出後馬上斷線（用戶端的本機測試開關 `money-island.v1.cloud.dropAfterSend`）、重連用同一個 opId 補送、雲端只多一個專案 →
  新月份（hello 帶 `testNow`，用戶端的本機測試開關 `money-island.v1.cloud.testNow`）兩台同時重新整理、獎勵只發一次 → A 還原備份檔（replaceLedger）兩台都換 → A 移除 B、B 立刻回本機 →
  B 從家長區再加入 → A 停止、回本機且資料還在、pre-cloud 快照等於開雲端前的原文 → B 刪除雲端資料 → 另一台沒開雲端記帳的裝置走一遍主要路由（沒開過 WebSocket、沒有 JS 錯誤）。
  截圖放在 `<工作資料夾>/shots/`。
- 用戶端的本機測試開關（`money-island.v1.cloud.base`、`.testNow`、`.dropAfterSend`）只在網址是 localhost／127.0.0.1 時才看；正式網域一律忽略（`docs/js/cloud.js` 的 `localHost()`）。

## 限制（要知道的事）

- 帳本一列的上限見上面「大小上限」：程式定 1,500,000 bytes；正式環境的 SQLite 是不是照文件 8 MB，要部署後才知道（1.5 MB 離它很遠）。
- hello 的頻率計數（每台每分鐘 20 次）只在記憶體，DO 休眠後歸零；被擋下的 hello 本身也算一次請求，只能減緩重連迴圈，不能根治（design.md 9.1 R5）。
- op 的速率（每台每分鐘 60、每小時 600）也只在記憶體，DO 休眠後歸零；被擋下的 op 本身也算一次請求。每家每天 3,000 個存在 `meta.ops_day`，休眠不會歸零。
- 心跳 `"ping"` 由執行環境自動回 `"pong"`、不叫醒 DO；**它算不算進 Cloudflare 的請求數（帳單與 Free 方案每天的額度），未查證**（DO〈Pricing〉註 3 只說不計 duration；沒讀到講請求數的原文）。
- 連上 10 秒沒 hello 的連線要等到「下一個事件」才被關（不用 setTimeout，DO 才能休眠）；本機 workerd 送出關閉框後約 10 秒用戶端才收到 close 事件。
- `ops` 只留 30 天：超過 30 天才重送同一個 opId 會被當成新的 op（用戶端的 outbox 只放記憶體，實際不會發生）。
- 解析效能沒改（批 2 複驗 N5，作者自家使用階段先不做）：`safeJsonParse` 的 reviver 對每個節點都記層數，一則塞滿小陣列的 1.5 MB 訊息會比一般 JSON.parse 慢很多；每台 op 的速率檢查也還在解析之後，所以被擋的訊息照樣先被解析。只有已配對的裝置送得進來。
- 開啟到一半失敗留下的孤兒 DO 沒有人有 token，第一版不清理；被拿來攻擊（一直開新家庭）的門由開通碼關上，家庭名額（累計 50、每天 20）是第二道（design.md 9.1 R9）。
  拿到開通碼的家長（或開通碼外流）仍然可以開到名額滿為止；外流了就換開通碼。
