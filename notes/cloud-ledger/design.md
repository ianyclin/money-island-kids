# 雲端記帳（Durable Object）設計稿

- 日期：2026-12-11；基準：main＝5642ef8（SW v22，selftest 760）
- 狀態：只有設計，沒改任何程式、沒部署
- 參考：分支 sync＝9352e8c 的 `sync-worker/`（配對碼、速率限制、CORS、wrangler 固定 4.92.0）。只讀不切分支（`git show sync:路徑`）
- 外部文件：2026-12-11 讀過 Cloudflare 官方文件原文（`.../index.md` 版本），數字都從下列頁面抄，引用處標頁名：
  - DO〈Limits〉（dateModified 2026-11-13）
  - DO〈Pricing〉（2026-11-13）
  - Workers〈Limits〉（2026-11-25）
  - DO〈SQLite storage API〉（2026-12-08）
  - DO〈WebSockets best practices〉（2026-11-18）

---

## 0. 一句話

開了雲端記帳的家庭，帳本只存在一個 Durable Object（下稱 DO）裡。裝置按「記一筆」時送出一個「動作」（op）。DO 照收到的順序，用跟瀏覽器**同一份** `applyOp` 算錢，存進 SQLite，再用 WebSocket 把新帳本推給每一台開著的裝置。沒開雲端記帳的家庭，程式走的路跟現在一模一樣。

---

## 1. 改帳本的全集地圖

### 1.1 怎麼窮舉的（指令照抄，可重跑）

```
# store.js 全部頂層函式
grep -n "^export\|^async function\|^function" docs/js/store.js
# 誰 import store
grep -rn "store.js" --include='*.js' docs/js | grep import
# store 的每一個呼叫點（排除只讀的 getState/subscribe）
grep -rn "store\.[a-zA-Z]*(" --include='*.js' docs/js | grep -v "store\.getState()\|store\.subscribe("
# store 以外直接寫帳本欄位（依欄位名）
grep -rn "selectedProfileId\s*=[^=]\|installHintDismissed\s*=[^=]\|latestBackup\s*=[^=]\|backupHealth\s*=[^=]\|quoteRefresh\s*=[^=]\|\.meta\.[a-zA-Z]*\s*=[^=]\|store\.commit\|[^.]commit(" --include='*.js' docs/js
# store 以外直接寫帳本物件（依形狀：x.y = / += / -= / push / splice / sort）
grep -rnE "(ctx\.(state|profile)|state|profile|current|source|next)\.[A-Za-z]+(\.[A-Za-z]+)*\s*(=[^=>]|\+=|-=)|\.(push|splice|sort)\(" \
  --include='*.js' docs/js/ui docs/js/app.js docs/js/gist.js docs/js/backup.js
# 共用核心能不能搬進 Worker：util.js、state.js 有沒有碰瀏覽器
grep -nE "window|document|localStorage|sessionStorage|location|history\.|navigator|matchMedia|addEventListener" docs/js/util.js docs/js/state.js
```

形狀那次掃描的結果逐筆看過。`ui/history.js`、`ui/parent.js:337–361`、`ui/common.js:745/759`、`ui/parent-investments.js:80`、`gist.js:442` 都是對 `filter/map` 出來的新陣列做 push 或 sort，沒有改到帳本本體。`ui/growth.js:554` 的「先樂觀更新頁面暫存」改的是模組內的草稿變數（`noticeText`、`draftTitle`…），也不是帳本。真正會寫帳本的，全部列在 1.2 到 1.5。

共用核心：`util.js` 只有 `reduceMotion`（:166）在函式裡碰到 `matchMedia`。模組最上層只有 `new Intl.NumberFormat("zh-TW")` 與常數。`state.js` 只 import `util.js`。所以這兩支可以原封不動 import 進 Worker；`Intl` 的 `Asia/Taipei` 在 workerd 裡能不能用，批 1 要實測（見 7.1）。`store.js` **不能**直接搬：它 import 了 `pin.js`（localStorage、crypto.subtle）、`quotes.js`（fetch）、`db.js`（localStorage、IndexedDB，又帶進 `ui/common.js` 與 DOM）。

### 1.2 store.js 的 22 支業務函式（會改帳本）

共同點如下，表裡不再重複：

- 全部經過 `commit()`（:133）。commit 會做三件事：`recomputeHoldingTotals`、`meta.updatedAt = nowIso()`、`sortAll`。接著呼叫 `db.save()`，save 會寫 localStorage、排 IndexedDB 快照、排 Gist、寫 `latestBackup`／`backupHealth`／`meta.rev`。
- 新紀錄的 id 都是 `uuid()`（util.js:133，`crypto.randomUUID`）。`addActivity`（:167）每次加一筆就消耗一個。
- 「PIN」＝`await assertParentPin(input.parentPin)`（pin.js:103）。`parentPin` 傳空字串或不傳時，改用這台裝置已解鎖的操作碼。驗證都放在 `requireState()` **之前**，所以 await 之後到 commit 之間全是同步程式（批 1 驗收 #2 的規則）。
- 「時間」欄列出函式**本身**讀的時間：`nowIso()`＝`new Date().toISOString()`；`taipeiDate()`／`taipeiMonth()`＝現在時間換成台北日期／月份。commit 另外一律寫 `meta.updatedAt`。
- 「重送會怎樣」：同一份 input 套第二次的結果。這一欄決定協定層**一定要**有 opId 去重（見 4.2）。

| # | 函式（store.js:行） | 主要輸入 | PIN | 時間 | 業務層去重 | 重送會怎樣 | 呼叫點 |
|---|---|---|---|---|---|---|---|
| 1 | `ensureMonthlySavingsRewards`:205 | `options.month`（只給 selftest） | 無 | `taipeiMonth()` 決定本月；`nowIso()`；entryDate＝該月 1 號 | 有：`reward:<pid>:<月>`，另看 `deletedRewardOperationIds`（state.js:196） | 不會重發 | app.js:700（開機）、:563（回到前景） |
| 2 | `addTransaction`:243 | `profileId, kind(allowance/spend/reward), amount, label, note, operationId` | 只有 kind=reward 要 | `taipeiMonth()`（獎勵的操作碼與「領過了」判斷）、`taipeiDate()`、`nowIso()` | 有：`activities.operationId`；沒給就 `uuid()` 補一個（:162）；獎勵固定是 `reward:<pid>:<月>` | 帶同一個 operationId 時不重複；沒帶就會重複記 | ui/home.js:472（帶 `transactionOperationId`） |
| 3 | `setPiggyBankBalance`:304 | `profileId, balance, note` | 要 | `nowIso()`、`taipeiDate()` | 無，但設的是絕對值 | 第二次差額是 0，什麼都不做（天然冪等） | ui/parent.js:904、:1248 |
| 4 | `updateActivityRecord`:332 | `activityId, action(edit/delete), label, note, entryDate` | 要 | `nowIso()`（連動的自主存錢申請） | 無 | edit 冪等；delete 第二次丟「找不到這筆紀錄」 | ui/history.js:375（`parentPin: ""`） |
| 5 | `updateSavingsRate`:393 | `savingsRate` | 要 | 無 | 無 | 冪等 | ui/parent.js:1227 |
| 6 | `updateSavingsTransfer`:404 | request：`profileId, amount, note, operationId`；approve／reject：`transferId` | request 不用，其餘要 | `nowIso()`；approve 加 `taipeiDate()` | request 看 `savingsTransfers.operationId`；approve／reject 看狀態（已核准再核准直接回） | request 帶 operationId 不重複；approve／reject 冪等 | ui/home.js:576（request）、ui/parent.js:1353（approve／reject；傳了 `operationId: uuid()`，但函式不用） |
| 7 | `updateGardenSpecies`:479（**同步函式**，不是 async） | `profileId, gardenSpecies` | 無 | 無 | 無 | 冪等 | ui/home.js:607 |
| 8 | `updateProfile`:487 | `profileId, name, avatar` | 要 | `nowIso()` | 無 | 冪等。**`avatar` 沒驗證大小與格式**（:494） | ui/parent.js:1234 |
| 9 | `addProfile`:508 | `name` | 要 | `nowIso()` | 無 | **多一位小朋友** | ui/parent.js:1263 |
| 10 | `removeProfile`:536 | `profileId` | 要 | 無 | 無 | 丟「找不到這位小朋友」。另外會改 `meta.selectedProfileId`（:551，裝置本機的事，見 1.4） | ui/parent.js:1336 |
| 11 | `updateFamilyProject`:558 | create／update：`title, description, reward`；claim／submit：`projectId, profileId`；approve：`projectId` | create／update／approve 要；claim／submit 不用 | `nowIso()`；approve 加 `taipeiDate()` | 無 | create **多一個專案**；claim 丟「已經有人接了」；approve 丟「還沒有等待確認」 | ui/parent.js:1272、:1390；ui/more.js:137 |
| 12 | `addInvestmentPurchase`:656 | `profileId, symbol, name, category, units, totalCost, purchaseDate, note, operationId` | 要 | `nowIso()`；沒給 purchaseDate 用 `taipeiDate()` | 有：`purchases.operationId` | 帶 operationId 不重複 | ui/parent-investments.js:636（帶 `ui.purchaseOperationId`） |
| 13 | `voidInvestmentPurchase`:759 | `purchaseId` | 要 | `nowIso()`、`taipeiDate()` | 無 | 丟「找不到這筆買入紀錄」 | ui/parent-investments.js:814 |
| 14 | `correctInvestmentPurchase`:802 | `purchaseId, units, totalCost, purchaseDate, note` | 要 | `nowIso()` | 無 | **多一筆 0 元的「修正」紀錄**；有行情價時市值可能再被重算一次 | ui/parent-investments.js:656 |
| 15 | `updateHoldingMarketValue`:860 | `holdingId, marketValue` | 要 | `nowIso()`、`taipeiDate()` | 無 | **多一筆 0 元的「更新市值」紀錄** | ui/parent-investments.js:771 |
| 16 | `refreshTwseClosingPrices`:895 | `mode(auto/parent), profileId` | mode≠auto 要 | `nowIso()`；**中間 `await fetchTwseClosingQuotes`**（網路），回來才寫 | 天然：asOf、價格、市值都一樣就跳過（:926） | 不重複 | app.js:550（auto）；ui/parent-investments.js:779（**唯一用到回傳值的呼叫點**：`{updatedSymbols, unavailableSymbols, fetchedAt, source}`） |
| 17 | `recordAnnualHarvest`:966 | `profileId, holdingId, soldUnits, netProceeds, saleDate, destinationDreamId, note` | 要 | `nowIso()`；沒給 saleDate 用 `taipeiDate()` | 一年一次（:977） | 丟「X 年的過年收成已經使用過了」 | ui/parent-investments.js:671 |
| 18 | `voidAnnualHarvest`:1057 | `harvestId` | 要 | `nowIso()`、`taipeiDate()` | 無 | 丟「找不到這筆過年收成」 | ui/parent-investments.js:844 |
| 19 | `correctAnnualHarvest`:1090 | `harvestId, soldUnits, netProceeds, saleDate, destinationDreamId, note` | 要 | `nowIso()` | 無 | **多一筆 0 元的「修正」紀錄** | ui/parent-investments.js:689 |
| 20 | `updateDreamJar`:1181 | `profileId, action, dreamId, title, kind, targetAmount, completedAmount, createdAt, completedAt` | create 不用；update-completed／update／complete／activate／delete 要 | `nowIso()`；complete 加 `taipeiDate()`；`Date.parse(input…)`（只看輸入，與現在無關） | 無 | create **多一個夢想罐**；complete／activate 丟錯；delete 丟「找不到這個夢想罐」 | ui/growth.js:569 |
| 21 | `saveMonthlyReflection`:1310（**同步函式**） | `profileId, month, proudText, changeText, planText` | 無 | 沒給 month 用 `taipeiMonth()`；`nowIso()` | 同一人同一月覆寫 | 冪等 | ui/growth.js:644 |
| 22 | `updateInvestmentPreset`:1343 | `action(create/update/delete), presetId, symbol, name, category, sortOrder` | 要 | `nowIso()` | create 以 symbol 覆寫 | 冪等 | ui/parent-investments.js:619、:758（刪除沒帶 parentPin，用已解鎖的操作碼） |

只讀、不用改：`getActivitiesPage`（:1405，ui/history.js:91）、`getState`（:29）、`subscribe`（:87）。

小結：

- 有業務層去重的只有 #1、#2、#6 request、#12，加上天然冪等的 #3、#5、#7、#8、#16、#21、#22。
- 重送會**多記一筆**的有 #9、#11 create、#14、#15、#19、#20 create。#2 沒帶 operationId 時也會。
- 重送會**丟錯**的有 #4 delete、#10、#11 claim／approve、#13、#17、#18、#20 complete／delete。畫面會說「失敗」，但其實第一次已經成功了。
- 所以雲端模式**不能靠業務層去重**。每一個 op 都要有協定層的 opId，伺服器記住「這個 opId 的結果」，重送就原樣回結果，連失敗訊息也照回（4.2）。

### 1.3 store.js 的基礎設施（換整份或存檔）

| 函式（store.js:行） | 做什麼 | 碰到的瀏覽器 API |
|---|---|---|
| `hydrate`:51 | 放進記憶體、通知重繪，不存檔 | 無（`ensureMeta` 會讀 `nowIso()`） |
| `setState`:59 | 換整份，再 commit | 經 commit 接到 db.save |
| `prepareReplace`:67 | 換整份之前先存「還原前」快照（IndexedDB），存不進去就丟錯 | IndexedDB（`db.takeSnapshot`、`ensureBrokenPreserved`） |
| `replaceState`:82 | `prepareReplace` 加 `setState` | 同上 |
| `commit`:133 | 見 1.2 共同點；`expected` 不是現在那份就丟 `STALE_LEDGER_ERROR`；`db.save` 回 `STALE_SAVE` 就重讀 | localStorage（經 db.save） |
| `reloadAfterStale`:125 | 另一個分頁存過時重讀 | localStorage |

### 1.4 store 以外、直接寫帳本物件的地方（都是「這台裝置的事」）

| 位置 | 寫什麼 | 有沒有 commit |
|---|---|---|
| app.js:66–68 `chooseProfile` | `meta.selectedProfileId`（另寫 localStorage `PROFILE_STORAGE_KEY`） | 沒有（刻意不存檔） |
| app.js:623–625 安裝提示 | `meta.installHintDismissed = true` | `store.commit("關閉安裝提示")` |
| backup.js:341–347 `recordFileBackup` | `meta.lastFileBackupAt` | `commit("記錄備份時間")`（ui/parent.js:1462、backup.js:382） |
| db.js:375–389 `save` | `latestBackup`、`backupHealth`、`meta.updatedAt`、`meta.rev` | 這就是存檔本身 |
| store.js:551 `removeProfile` | `meta.selectedProfileId` | 跟著業務 commit |
| store.js:957 `refreshTwseClosingPrices` | `quoteRefresh`（這次更新行情的結果） | 有更新才 commit，否則只 notify |

gist.js:144–147 `sameState` 已經有一份「裝置本機欄位」清單，判斷兩份帳本「全等」時會先把這些拿掉：`meta.selectedProfileId`、`meta.installHintDismissed`、`meta.updatedAt`、`meta.rev`、`meta.lastFileBackupAt`、`latestBackup`、`backupHealth`。設計沿用這份清單（2.5）。

### 1.5 換整份帳本的入口

| 位置 | 情境 | 走哪支 |
|---|---|---|
| ui/setup.js:332 | 第一次使用、建立新帳本 | `store.replaceState(next, "建立新帳本")` |
| backup.js:250 `restore`（ui/setup.js:412、ui/parent.js:1563 呼叫） | 從備份檔還原 | `replaceState(state, "已由上傳檔案還原")` |
| app.js:504、ui/parent.js:1585 | 還原本機快照（出路畫面、家長區） | `store.replaceState(restored, "還原本機快照")` |
| gist.js:536–540 | 連 Gist 時採用雲端那份 | `prepareReplace` 加 `setState(cloud, "從雲端備份還原")` |
| gist.js:574–585 `adoptCloud` | 衝突時改用 Gist 那份 | `setState(next, "改用雲端備份")` |
| gist.js:698–711 `pullFromCloud` | 從 Gist 拿回 | `setState(next, "從雲端拿回備份")` |

---

## 2. 純函式化：一份 `applyOp`，瀏覽器和 DO 都跑

### 2.1 新模組 `docs/js/ledger-ops.js`

- 這支只准 import `util.js`（`calculateProportionalReduction`、`roundUnits`、`splitBySavingsRate`、`taipeiDate`、`taipeiMonth`）、`state.js`（`GARDEN_SPECIES`、`MAX_PROFILES`、`planMonthlySavingsRewards`、`rewardClaimedIn`、`sortAll`、`normalize`），以及 `quotes.js` 的常數 `TWSE_QUOTE_SOURCE`（quotes.js 的 fetch 只在函式裡，最上層是乾淨的）。
- **不准** import `store.js`、`pin.js`、`db.js`、`ui/*`。
- 這支模組碰不到 store 的單例 `state`。所以「handler 不小心讀到全域帳本」這種錯，在結構上不可能發生。如果放在 store.js 裡，本機模式傳的就是同一個物件，測不出來。

```js
// ctx：{ now: "2026-12-11T03:04:05.678Z", newId: () => string }
// 由 ctx.now 推出：day = taipeiDate(new Date(ctx.now))、month = taipeiMonth(new Date(ctx.now))
export const OP_TYPES = [...];                       // 全部 op 名稱；selftest 拿它跟 store 的匯出對帳
export function needsParentPin(type, input) {...}     // 1.2 表的 PIN 欄，本機與雲端共用同一份規則
export function runOp(draft, op, ctx) {...}           // 就地改 draft；回 { changed, reason, result }；錯誤原樣丟（中文訊息一字不改）
export function finalize(draft, now) {...}            // commit 裡那三步搬過來：recomputeHoldingTotals、meta.updatedAt = now、sortAll
export function applyOp(state, op, ctx) {             // 雲端用：在副本上做，成功才算數
  const draft = structuredClone(state);
  const out = runOp(draft, op, ctx);
  if (out.changed) finalize(draft, ctx.now);
  return { state: out.changed ? draft : state, ...out };
}
export function stripDeviceFields(ledger) {...}      // 見 2.5
```

op 名稱跟 store 的函式名一一對應，另外加三個：

- `monthlyRewards`：從 ensureMonthlySavingsRewards 抽出來。
- `applyQuotes`：從 refreshTwseClosingPrices 抽出「寫入」那一半。
- `replaceLedger`：只有雲端用，換整份。

### 2.2 每支函式怎麼改（機械規則加例外）

機械規則，每一支都一樣：

1. handler 的形狀改成 `(draft, input, ctx)`。`requireState()` 換成 `draft`，`findProfile(id)` 換成 `findProfile(draft, id)`，`addActivity(fields)` 換成 `addActivity(draft, ctx, fields)`。
2. 讀時間與產生 id 的地方換成 ctx：`nowIso()` 換 `ctx.now`，`taipeiDate()` 換 `day(ctx)`，`taipeiMonth()` 換 `month(ctx)`，`uuid()` 換 `ctx.newId()`，`normalizeOperationId` 補的那個 id 也一樣。
3. `await assertParentPin(...)` 整段移到外層 wrapper，判斷要不要驗改用 `needsParentPin`。op 的 input 先拿掉 `parentPin` 才送進 runOp，不上雲端。
4. `return commit(reason, …)` 改成 `return { changed: true, reason }`。原本不 commit 就 return 的分支改成 `{ changed: false }`，例如重複的 operationId、撲滿差額 0、已核准又核准。
5. 驗證與丟錯的**順序**不動。錯誤字串不動。

store.js 留下來的 wrapper（本機模式）：

```js
async function run(type, input = {}) {
  if (needsParentPin(type, input)) await assertParentPin(input.parentPin);   // 跟現在一樣：先驗再取帳本
  if (cloud.isOn()) return cloud.send(type, withoutPin(input));             // 雲端模式：送 op、等回應（第 4 節）
  const next = requireState();
  const out = runOp(next, { type, input: withoutPin(input) }, { now: nowIso(), newId: uuid });   // 就地改，跟現在一樣
  if (!out.changed) return next;
  return commit(out.reason, next);    // commit 內部改成呼叫 finalize(next, nowIso())
}
export const addTransaction = (input) => run("addTransaction", input);
```

本機模式**刻意繼續就地修改**。現在的 `commit(reason, expected)`（:134）、`refreshTwseClosingPrices` 的 `live` 比對（:911）、`runParentAction` 的 `landed()`，全都靠「物件還是同一個」來判斷。改成在副本上算再換上去，這些判斷都要重寫。就地修改時，「改到一半才丟錯」的行為也跟現在一樣。DO 那邊用 `applyOp`（副本），因為 DO 醒著時帳本會留在記憶體、跨好幾則訊息，改到一半的帳本不能留下來。

例外與風險（由高到低）：

| 函式 | 要特別處理的地方 | 風險 |
|---|---|---|
| #16 `refreshTwseClosingPrices` | 拆成兩段。外層（瀏覽器）：驗 PIN（mode≠auto）、算有哪些代號、`await fetchTwseClosingQuotes`、回來後比對帳本有沒有換家庭（照現在 :911–914）。內層是 op `applyQuotes`，input＝`{ profileId, quotes:[{symbol, price, asOf, source}], unavailableSymbols }`，照 :915–957 寫入，result＝現在那四個欄位。沒有任何一檔更新時是 `changed:false`，但本機模式仍要照現在寫 `quoteRefresh` 再 `notify()`；因為就地修改，runOp 照寫就跟現在一樣 | 高：唯一中間有 await 的函式，也是唯一有人用回傳值的（ui/parent-investments.js:779） |
| #1 `ensureMonthlySavingsRewards` | 變成 op `monthlyRewards`，input `{ month? }`（只給 selftest），沒給就用 `month(ctx)`。回傳值 `true/false` 改由 wrapper 從 `changed` 換回來。現在 :204 的「中間不能有 await」規則，在 runOp 裡本來就成立 | 中：補發規則複雜，但 `planMonthlySavingsRewards` 本來就是純函式，不用改 |
| #2 `addTransaction` 的獎勵 | 「本月」改看 `month(ctx)`。雲端模式下是伺服器的台北月份，不是手機時鐘 | 中：月底跨月那幾秒，手機上的 derive 跟伺服器可能說不同月份（9.1 R4） |
| #10 `removeProfile` | :551 會改 `meta.selectedProfileId`，這是裝置本機的欄位。runOp 照留（本機模式行為不變）；DO 的帳本沒有這個欄位，條件不成立就不會動。畫面選哪個孩子本來就先看 localStorage `money-island-profile`（app.js:44–54），找不到會退回第一位 | 低 |
| #8 `updateProfile` | `avatar` 現在不驗證。DO 不能信任裝置送來的內容，要加檢查：emoji 或 `data:image/(jpeg|png|webp);base64,` 且 ≤ 4 MB（沿用 `MAX_PORTABLE_PHOTO_BYTES`）。**這會改本機行為**，所以只在 DO 的 wrapper 檢查，runOp 不動 | 低 |
| #7 `updateGardenSpecies`、#21 `saveMonthlyReflection`（現在是同步函式） | **本機模式要維持同步**：selftest 直接同步呼叫，沒有 await，呼叫完馬上檢查帳本，同步丟錯也用同步的方式接（`grep -n "updateGardenSpecies(\|saveMonthlyReflection(" docs/dev/selftest.js` → :236、:238、:242、:275、:276）。所以這兩支另外用一個同步的 `runSync(type, input)`，它不驗 PIN，因為這兩支本來就不需要。雲端模式下回傳 `cloud.send(...)` 的 promise。UI 的呼叫端 ui/home.js:607、ui/growth.js:644 本來就有 `await`，兩種回傳都接得住 | 中：同一支函式依模式回傳同步值或 promise，要在函式旁邊寫清楚註解 |
| 其餘 15 支 | 只套機械規則 | 低，但數量多，是漏改的主要來源，要靠 2.4 的等價測試抓 |

`commit()` 本身的改法：把 :136–138 換成 `finalize(next, nowIso())`。`meta.updatedAt` 仍然在 commit 這一刻取新的時間，跟現在一樣。`db.save` 不動。

### 2.3 留在外層的副作用

| 副作用 | 本機模式 | 雲端模式 |
|---|---|---|
| 家長操作碼（pin.js） | wrapper 先驗，跟現在一樣 | 一樣在這台先驗，驗過才送 op；雲端不知道操作碼 |
| 存檔（db.save：localStorage、快照、Gist、latestBackup／backupHealth／rev） | commit 照舊 | 收到雲端新帳本時寫**另一把鑰匙**的快取（5.1），照樣排 IndexedDB 快照；不寫 `KEY` |
| 吐司、錯誤顯示 | 呼叫端照舊（wrapper 丟出的 Error 原樣往上） | 一樣。伺服器回的中文訊息包成 `new Error(message)` 丟出，現有的 catch 全部照用 |
| 行情抓取（fetch 證交所） | wrapper | wrapper 抓，送 `applyQuotes` op |
| 每月獎勵的觸發 | app.js 開機與回到前景 | DO 自己觸發（第 3 節）；裝置不跑 |
| 時間與 id | `nowIso()`、`uuid()` | DO 的 `new Date().toISOString()`、`crypto.randomUUID()` |

### 2.4 怎麼保證本機模式行為不變

1. **原本 760 條 selftest 一條都不改，全部要過。** 它們呼叫的是 store 的匯出函式，wrapper 換了內部實作，外面看起來一樣。
2. **等價測試（新增）**：每一種 op 至少一組 fixture，用同一份固定的 ctx（`now` 固定，`newId` 用遞增計數器）跑兩條路：
   - (a) `runOp` 就地改一份副本，再 `finalize`
   - (b) `applyOp`

   比較 `core()`（selftest 已有的 `CORE_KEYS`）加 meta。要一模一樣。
3. **對帳測試（新增）**：`OP_TYPES` 減去三個新 op，要等於 store.js 匯出的業務函式清單。多一支、少一支都會紅，防止以後新增函式時漏掉雲端那條路。
4. **跨執行環境（新增，批 2）**：同一組 fixture 與 ctx，在 workerd（wrangler dev）裡跑 `applyOp`，`JSON.stringify` 的結果要跟瀏覽器裡跑的逐字相同。這同時驗證了 `Intl` 的 `Asia/Taipei`：固定時刻 `2026-12-31T16:30:00Z` 的 `taipeiDate` 要是 `2027-01-01`。
5. 突變檢查：故意把某支 handler 的 `ctx.now` 改回 `nowIso()`，或 `ctx.newId` 改回 `uuid()`，(2) 要紅。

### 2.5 裝置本機欄位（不上雲端）

清單沿用 gist.js:146–147：`meta.selectedProfileId`、`meta.installHintDismissed`、`meta.updatedAt`、`meta.rev`、`meta.lastFileBackupAt`、`latestBackup`、`backupHealth`。

- 雲端帳本裡沒有這些欄位。`stripDeviceFields` 在兩個地方用：上傳（開啟時）和 `replaceLedger`。DO 收到時也再拿掉一次。
- 裝置收到雲端帳本後，把這台自己的值疊回去，才交給 `store.hydrate`。
- 這些值另存在 `money-island.v1.cloud.device`。
- `chooseProfile`、關掉安裝提示、`recordFileBackup` 在雲端模式下**只改本機那一份**，不送 op。這三處要改成呼叫 `cloud.setDeviceField(...)`，不呼叫 `store.commit`。
- `quoteRefresh` 不算裝置本機的欄位。它是帳本的一部分（normalize 會保留、備份會帶），由 `applyQuotes` op 寫。目前畫面沒有地方顯示它（`grep quoteRefresh` 只出現在 state.js 與 store.js），所以沒有更新到任何一檔時不必送 op。

---

## 3. 時間相依的系統動作（雲端模式下由誰觸發）

### 3.1 每月存錢獎勵

- **觸發的人是 DO，不是裝置。** 觸發時機有兩個：
  - (a) 每次有裝置通過驗證連上（hello，第 4 節）。開 app、回到前景、斷線重連都會經過這裡。
  - (b) 每次套用裝置送來的 op **之前**，先比 `月份(現在) !== meta.rewardCheckedMonth`。只有跨月後的第一個事件會真的去算，平常只是比一個字串。
- 算法照抄 `monthlyRewards` op（也就是現在的 `planMonthlySavingsRewards`），ctx.now 是伺服器時間。所以「本月」是台北時間，跟手機時鐘、手機時區都無關。
- **不會重複的理由**：
  - DO 單執行緒，而且「讀帳本 → runOp → `transactionSync` 寫進 SQLite → 換記憶體裡的帳本」整段是同步程式，中間沒有 await（`sql.exec` 是同步的）。兩台同時連上，兩個 hello 一定一前一後處理，後面那次 `plans` 一定是空的。
  - 就算哪天中間不小心加了 await，獎勵的 operationId `reward:<pid>:<月>` 仍然會擋第二次。
- 發了就廣播，跟一般 op 一樣。`opId` 記成 `system:rewards:<月>:<rev>`，op 紀錄裡看得到是系統發的。
- **不設 alarm 的理由**：
  - 現在的語意是「每月第一次開啟帳本時發」。沒人開，就留到下次開時補發（v22 規則）。上面 (a)、(b) 兩個時機已經涵蓋「有人開」。
  - alarm 每設一次要算一列寫入加一次請求（DO〈Pricing〉註 3：`setAlarm()` 算一列寫入）。
  - 而且 alarm 會讓獎勵在半夜沒人開的時候發。本月那一筆的金額是用「現在」的餘額算的（state.js:260–262），發放時間不同，金額可能跟現行規則不一樣。
- 裝置端在雲端模式下**不能**跑 `runMonthlyRewards`（app.js:563、:700）。wrapper 也會擋：雲端模式只接受送 op，裝置本機不可能自己發獎勵。

### 3.2 行情更新

- 還是由**裝置**抓。證交所 rwd 端點有 `access-control-allow-origin: *`（quotes.js 開頭的註解），節流也照 app.js:523–556：每台裝置每個家庭 30 分鐘最多一次，旗標存 localStorage。抓到後送 `applyQuotes` op。
- 兩台同時抓、同時送：第二個 op 會遇到「asOf、價格、市值都一樣就跳過」（store.js:924–928），`changed:false`，不寫、不廣播。舊的行情（asOf 比帳本裡的早）也會被 :924 擋掉，不會蓋掉新的。
- 不讓 DO 自己去抓，理由有兩個：
  - (1) DO 等 fetch 的那段時間，其他 op 可以插進來，等於把 :908–917 那個「等網路時帳本被換掉」的問題搬到伺服器上。
  - (2) 證交所會不會擋資料中心的 IP，沒查證。
- 「家長按更新」（ui/parent-investments.js:779）照樣拿得到 result：DO 回應 `applyQuotes` 時帶 result，wrapper 原樣回傳。

### 3.3 「本月」「今天」的其他用法

| 地方 | 雲端模式用誰的時間 |
|---|---|
| `addTransaction` 手動獎勵的月份與「已經領過了」 | 伺服器（ctx） |
| 沒填日期時的 `purchaseDate`、`saleDate`、activity 的 `entryDate` | 伺服器（ctx） |
| `saveMonthlyReflection` 沒給 month | 伺服器（ctx）；ui/growth.js:644 一律有傳，實際上用不到 |
| 畫面的 `derive()`：`rewardClaimedThisMonth`（state.js:279） | 這台裝置的時鐘。只影響顯示，不寫帳本 |
| 自動行情的 30 分鐘節流 | 這台裝置的時鐘 |

---

## 4. 協定

### 4.1 架構

```
瀏覽器 ──HTTPS──▶ Worker（cloud-worker/，Free 方案）
                    ├─ D1：pairings、rate_limits（從 sync 分支沿用，拿掉 families 表的 blob 欄）
                    └─ DO「FamilyLedger」：idFromName(familyId)，一個家庭一個，SQLite 後端
瀏覽器 ──WSS（Hibernation）────────────▶ 同一個 DO（升級請求經 Worker 轉過去，之後的訊息直接到 DO）
```

- **wrangler.toml**：`[[durable_objects.bindings]] name="LEDGER" class_name="FamilyLedger"`，加 `[[migrations]] tag="v1" new_sqlite_classes=["FamilyLedger"]`。wrangler 固定 4.92.0，跟 sync 分支同一版。
- **D1 留下來的理由**：配對碼與速率限制是跨家庭的，要一個全域的地方放。sync 分支的這兩段程式（`rateLimit`、`ipBucket`、`randomCode`、配對過期清理）跟它的測試已經驗收過，直接沿用。改成單一的全域 DO 也可以，但那些程式要重寫。
- **CORS 與 Origin**：HTTP 照 sync 分支的 `corsHeaders`。WebSocket 不受 CORS 管，Worker 收到升級請求時要**自己**檢查 `Origin` 標頭是否在白名單（`ALLOWED_ORIGINS`；本機 origin 只在 `ALLOW_LOCAL=1` 時放行）。

### 4.2 DO 裡的資料表

```sql
CREATE TABLE ledger  (id INTEGER PRIMARY KEY CHECK (id = 1), rev INTEGER NOT NULL, json TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE ops     (op_id TEXT PRIMARY KEY, rev INTEGER NOT NULL, device_id TEXT, type TEXT NOT NULL,
                      ok INTEGER NOT NULL, result TEXT, error TEXT, at INTEGER NOT NULL);
CREATE INDEX ops_at ON ops (at);
CREATE TABLE devices (device_id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, label TEXT,
                      created_at TEXT NOT NULL, last_seen_day TEXT, revoked_at TEXT);
CREATE TABLE meta    (k TEXT PRIMARY KEY, v TEXT NOT NULL);   -- family_id、created_at、reward_checked_month
```

- **帳本存成一列 JSON。** DO〈Limits〉：SQL 的字串或一列最大 8 MB。本機在 3.5 MB 時就會先警告（db.js:39），localStorage 本身也只有約 5 MB。DO 自己設上限 1,500,000 bytes（批 2 驗收後從 6 MB 降下來，理由見 9.1 R9），超過回「帳本太大（多半是照片），雲端記帳存不進去」。
- **每個 op 寫幾列：推算約 4–5 列**（批 2 複驗改正；原本寫「約 3 列」漏了兩列）。沒有在本機量列數，是照資料表與下面兩段文件推的：
  - 有改到帳本：ledger 那一列 1（`id INTEGER PRIMARY KEY` 就是 rowid，沒有另外的索引）＋ ops 一列 1 ＋ ops 的主鍵索引 1（`op_id TEXT PRIMARY KEY` 不是 rowid，SQLite 會另建 `sqlite_autoindex_ops_1`）＋ `ops_at` 索引 1 ＋ `meta.ops_day` 那一列 1（只改 `v`，不動主鍵）＝ **5 列**。
  - 沒改到帳本、業務錯誤：少了 ledger 那一列＝ **4 列**。
  - 每天第一個 op 另外多 `meta.ops_pruned_day` 1 列，加上清掉的舊 ops：**刪除也算寫入**，每清一列 op 是 3 列（表＋兩個索引）。所以一個 op 從寫進去到 30 天後被清掉，前後合計約 7–8 列。
  - 依據：DO〈Pricing〉（2026-12-11 讀）列寫入的註 1「Rows read and rows written included limits and rates match D1 pricing」、註 4「Deletes are counted as rows written.」；
    D1〈Pricing〉第 6 點「Indexes will add an additional written row when writes include the indexed column, as there are two rows written: one to the table itself, and one to the index.」
  - Free 方案每天 100,000 列寫入（整個帳號合計）：只算寫進去約 2 萬–2.5 萬個 op；連 30 天後的清除一起算，長期平均約 1.25 萬–1.4 萬個 op／天。
- **`ops` 定期清掉 30 天以前的**：順手在記 ops 的交易裡做（有改到帳本、沒改到、業務錯誤三條路都會跑；批 2 複驗前只有改到帳本那條路會清），每天最多一次。DO〈Limits〉FAQ 寫 Free 方案每個物件 1 GB。
  寫進 ops 的 `result` 超過 4 KB 存成摘要 `{ truncated:true, 純量欄位, <陣列>Count }`（ack 與重送都回這一份）；目前只有 `applyQuotes` 有 result，加上它的 symbols 驗證（每個 1–12 字、最多 50 個）之後實際不會超過約 2.7 KB，摘要是保險。
  一列 ops 的大小推算：opId ≤ 120 字、type ≤ 60 字、result ≤ 4 KB（一般 op 是 null）、error 一句中文，加上兩個索引各存一份 op_id／at；一般 op 約 0.2–0.4 KB，最大約 4.5 KB（沒有量）。
- **`devices.last_seen_day` 一天最多寫一次**，不要每次連線都寫。

### 4.3 裝置憑證：每台裝置一把，由伺服器產生

- 開啟（5.1）與配對（5.2）時，DO 用 `crypto.getRandomValues` 產生 32 bytes 的 token，回給那一台。DO 只存 SHA-256。
- 為什麼不全家共用一把：
  - (a) 手機掉了可以只撤銷那一台（9.2 Q7）。
  - (b) 伺服器知道每一個 op 是哪台送的，op 紀錄看得到。
- sync 分支是裝置自己產生 familyId 和授權碼，因為它要做端對端加密。這裡沒有加密，由伺服器產生比較單純。
- 裝置存在 localStorage `money-island.v1.cloud`：`{ familyId, deviceId, token, base }`。

### 4.4 WebSocket 訊息

連線：`wss://<host>/v1/families/<familyId>/ws`。

**驗證用第一則訊息，不用網址參數。** 瀏覽器的 WebSocket 不能帶 Authorization 標頭；token 放在網址裡，會留在 Cloudflare 的請求紀錄。DO 用 `ctx.acceptWebSocket(server)`（Hibernation），連線狀態放 `serializeAttachment({ deviceId, authed })`。DO〈WebSockets〉：附件最大 16,384 bytes，休眠後還在。

DO 收到沒通過驗證的連線送來的第一則訊息時，如果不是正確的 hello，立刻關掉。另外每次處理事件時，順手關掉「連上超過 10 秒還沒 hello」的連線。不用 setTimeout，因為 setTimeout 會讓 DO 不能休眠。

**裝置 → DO**

```jsonc
{ "t": "hello", "proto": 1, "build": "v23", "token": "<hex>", "deviceId": "<id>", "since": 41 }
{ "t": "op", "opId": "<裝置產生的 uuid>", "type": "addTransaction", "input": { ... 不含 parentPin ... } }
{ "t": "resync" }                // 畫面懷疑自己的帳本不對時，要整份重送
"ping"                            // 心跳：setWebSocketAutoResponse("ping","pong")，不會叫醒 DO、不計費（DO〈Pricing〉註 3）
```

**DO → 裝置**

```jsonc
{ "t": "welcome", "rev": 42, "proto": 1, "serverNow": "...", "ledger": { ... } }   // since 等於 rev 時不帶 ledger
{ "t": "state", "rev": 43, "opId": "...", "by": "<deviceId 或 system>", "reason": "小明：收到零用錢", "ledger": { ... } }
{ "t": "ack", "opId": "...", "ok": true,  "rev": 43, "result": { ... } }
{ "t": "ack", "opId": "...", "ok": false, "rev": 42, "error": "這個月的爸媽獎勵已經領過了" }
{ "t": "ack", "opId": "...", "ok": false, "retryable": true, "retryAfter": 37, "error": "記得太快了，請稍後再試" }   // 太快（見下），沒有 rev
{ "t": "fatal", "code": "upgrade_required" | "auth" | "gone" | "too_frequent", "message": "<中文>" }
{ "t": "ack", "opId": "...", "ok": false, "retryable": true, "retryAfter": 5, "error": "雲端正在處理，請稍後再試" }   // 家庭刪除中（5.4），不記 ops，沒有 rev
// 關閉碼 4503（不是 fatal，前面沒有 fatal 訊息）：家庭刪除中（5.4）。用戶端照一般斷線退讓、重連
```

**op 的速率（批 2 驗收補）**：DO 依裝置限速，記憶體滑動窗，每分鐘 60 個、每小時 600 個（重送也算；只記放行的，被擋的不記；休眠後歸零）。
另外在 meta 記每個家庭每天（台北日期）記進 `ops` 的 op 數（`ops_day`，跟 op 同一個交易寫，不多一次交易，但每個 op 多寫 1 列；4.2「每個 op 寫幾列」），每天 3,000 個。
超過一律回上面那則「太快」的 ack：**不記進 ops、不算進去重**，`retryAfter` 是秒數（每天的那個是到台北午夜）。已經記過的 opId 重送照樣回原本的結果，不受每天的上限影響。
用戶端（批 3）收到它：等 `retryAfter` 秒，再用**同一個 opId** 重送（4.7）。

**解析**：hello、op 訊息（與開啟的本文）超過 64 層一律不往下處理，op 照開頭的 opId 記成業務錯誤「帳本格式不對」；每一層的 `__proto__`、`constructor`、`prototype` 鍵都丟掉。

### 4.5 DO 怎麼處理一個 op（照收到的順序）

`webSocketMessage` 裡，從第 1 步到第 6 步**全部是同步程式**：

1. 查 `ops` 有沒有這個 opId。有的話，用存起來的結果回 `ack`（rev 用當時的 rev），結束。**這是重送冪等的唯一依據**，涵蓋 1.2 表裡所有「重送會多記一筆或會丟錯」的 op。
2. 跨月檢查（3.1 (b)）。需要發獎勵就先發，寫入並廣播，自成一個 rev。
3. type 不在 `OP_TYPES` 裡時回 `ack ok:false`：「這台的 app 版本太舊或太新，請重新整理後再試」。input 依 type 做 DO 專用的額外檢查（2.2 的 avatar；`replaceLedger` 要過 `normalize` 加大小上限）。
4. `applyOp(this.ledger, op, { now: new Date().toISOString(), newId: () => crypto.randomUUID() })`。
5. 業務錯誤（runOp 丟出的 Error）：寫一列 `ops`（ok=0，error＝原訊息），回 `ack ok:false`。帳本不動、rev 不變。重送同一個 opId 會得到同一句話。
6. 成功時：
   - 有改動：`JSON.stringify` 後檢查大小，接著 `ctx.storage.transactionSync(() => { 更新 ledger、rev+1；寫 ops })`，再把記憶體裡的帳本換成新的。
   - `changed:false`：只寫 ops，rev 不變，不廣播。
7. 廣播 `state` 給所有通過驗證的連線，包括送出的那台；最後才回 `ack` 給送出的那台。同一條連線上訊息照順序到，所以裝置收到 `ack` 時，帳本已經是新的。

**非業務錯誤**（例如 `SQLITE_FULL`、程式錯）不寫 ops，回 `ack ok:false, error:"雲端暫時存不進去，請稍後再試"`，附 `retryable:true`。裝置可以用同一個 opId 再送。

**休眠喚醒**：constructor 什麼都不讀。第一次需要帳本時，才用同步的 `sql.exec` 讀那一列、`JSON.parse` 一次，之後就留在記憶體裡。

### 4.6 推送整份，還是只推差異

**第一版推整份帳本**，理由如下：

- 最簡單，也最不會錯。
- 裝置不需要跟伺服器算出一模一樣的結果，伺服器算完就是答案，舊版 app 也只是負責顯示。
- DO〈Pricing〉註 2：送出的 WebSocket 訊息不收費。DO〈Limits〉只寫了**收到**的訊息上限 32 MiB，送出的上限沒寫，**未查證**；批 2 用 6 MB 的帳本實測一次。

代價：每記一筆，每台開著的裝置都要收一份完整帳本。帳本 500 KB、3 台開著時，伺服器送出 1.5 MB，每台手機收 500 KB。

**之後可以做差異版（另一批，量過才做）**：廣播 `{ op, ctx: { now, ids:[...] }, rev, hash }`，裝置用同一份 `applyOp` 重播，算出的 hash 對不上就送 `resync`。前提是兩邊程式要同一版，所以 hello 要帶 build，不同版的裝置一律收整份。

### 4.7 斷線、重連、補齊、重送

- **裝置一次只送一個 op**（每個分頁一個佇列）。畫面在送出中會把其他寫入按鈕也停用（6.1），實際上不會排隊。
- **送出前**，op 放進記憶體裡的 `outbox`，記著 opId。
- **斷線**：
  - 重連的等待時間依序是 1、2、4、8、16、30 秒，上限 30 秒，加上亂數抖動。
  - 收到 `online` 事件或回到前景時，立刻重連。
  - 連上後送 `hello`（`since`＝快取的 rev），等 `welcome`。`since` 比雲端舊時會拿到整份帳本；一樣時什麼都不帶。
- **補送**：`welcome` 之後，把 `outbox` 裡的 op 用**原來的 opId** 再送一次。伺服器已經套用過的，回存起來的結果（4.5 第 1 步）；還沒套用的，現在套用。兩種都不會重複。
- **outbox 只放記憶體，不寫進 localStorage**：
  - 按下去之後，在收到回應前就關掉 app，那一筆只有兩種結果：雲端已經記了（下次打開就看得到），或者沒有記到（下次打開就看不到）。
  - 不會發生「隔天打開，昨天那一筆才突然被補送進去」。使用者以為沒記到，很可能已經重記一次，到時就重複了。
- **太快**：收到 `retryable:true` 而且帶 `retryAfter` 的 ack（4.4「op 的速率」），等 `retryAfter` 秒再用原來的 opId 送；這段時間 op 留在 outbox，畫面照「送出中」。
  家庭刪除中的那句「雲端正在處理，請稍後再試」（5.4）也是這個形狀，照同一條路做。
- **關閉碼 4503**（家庭刪除中，5.4）：不是 fatal，照一般斷線退讓、重連；刪除成功之後重連的 hello 會拿到 `fatal gone`，刪除失敗就照常 welcome。
- **一直沒有回應**：連線還開著但 15 秒沒有 `ack` 時，畫面改寫「還沒收到雲端回應，正在重試」，然後主動斷線重連，走上面的補送。
  - 不設「放棄」：只要這一頁還開著，就一直等到有確定的答案。
- **版本**：`hello.proto` 比伺服器接受的最低版本舊時，回 `fatal upgrade_required`：「app 有新版本，請按更新再記帳」，畫面出現更新按鈕。部署順序一律先部署 Worker（要相容上一版 proto），再推 PWA。
- **連線太頻繁**：DO 記每台裝置每分鐘的 hello 次數，超過 20 次回 `fatal too_frequent`，裝置 10 分鐘內不再重連。這是為了防重連迴圈的 bug 一天就把 10 萬次請求額度用完（9.1 R5）。

### 4.8 HTTP API（只剩開啟、配對、刪除這幾支）

| 方法與路徑 | 授權 | 本文 | 成功 |
|---|---|---|---|
| `POST /v1/families` | **開通碼**（批 2 複驗後加）：標頭 `X-Open-Code`＝`encodeURIComponent(開通碼)`，Worker 比對 SHA-256 跟 secret `OPEN_CODE_HASH`（定時比較）；沒設 secret 一律 503「雲端記帳還沒開放」；錯了 403，每 IP 每小時 5 次、全域每小時 30 次失敗後 429（連對的碼也 429）。過了開通碼才算建家庭的速率（每 IP 每小時 20、全域每天 200）與家庭名額（累計 50、每天 20，見 9.1 R9） | `{ ledger, label }`（Worker 不解析，串流轉給 DO；DO 用 `normalize` 驗證、拿掉裝置本機欄位、≤ 1.5 MB） | 201 `{ familyId, deviceId, token, rev: 1 }` |
| `POST /v1/pair` | Bearer（裝置 token；Worker 轉給 DO 驗） | `{ familyId }` | 201 `{ code, expiresAt }`（6 位數、10 分鐘、同一家庭的舊碼作廢；沿用 sync） |
| `POST /v1/pair/claim` | 無（速率限制：每 IP 每小時 20、全域每小時 300，沿用 sync） | `{ code, label }` | 200 `{ familyId, deviceId, token }`；配對碼同時刪除 |
| `DELETE /v1/devices/self` | Bearer | `{ familyId }` | 200（撤銷自己，停止雲端記帳時用） |
| `DELETE /v1/families/:id` | Bearer | — | 200（5.4） |
| `GET /v1/families/:id/devices`、`DELETE /v1/families/:id/devices/:deviceId` | Bearer | — | 裝置清單與移除（看 9.2 Q7 拍板，第一版可以不做） |

錯誤格式照 sync：`{ error: "<代碼>", message: "<中文>" }`。

**Worker 一律不解析大本文**。Workers〈Limits〉：Free 方案每個 HTTP 請求 CPU 10 ms，所以帳本只在 DO 裡解析。DO 的 CPU 上限有兩種說法：

- DO〈Limits〉的表寫「預設 30 秒」，註 4 也寫每則訊息重設成 30 秒。
- 同一頁 FAQ 寫「跟 Workers 的每次呼叫 CPU 上限相同」。
- Workers〈Limits〉寫 Free 方案是 10 ms。

**這三段原文互相矛盾，沒查證到 Free 方案的 DO 到底是哪一個。** 設計照最緊的 10 ms 去想：喚醒才解析、醒著時帳本留在記憶體、每個 op 只做一次 `structuredClone` 加一次 `JSON.stringify`。批 2 用大帳本量一次（7.1），部署後再看儀表板的 CPU 時間（9.2 Q5）。

---

## 5. 開啟、加入、停止、刪除、還原

### 5.0 裝置上的四把鑰匙（localStorage）

| 鑰匙 | 內容 | 本機模式 | 雲端模式 |
|---|---|---|---|
| `money-island.v1`（`KEY`） | 本機帳本 | 主帳本 | **不讀也不寫**，原封不動留著（開雲端前那一份） |
| `money-island.v1.cloud` | `{ familyId, deviceId, token, base }` | 沒有 | 有：就是「雲端記帳開著」的唯一判斷 |
| `money-island.v1.cloudcache` | `{ familyId, rev, ledger }` 最後收到的雲端帳本（不含裝置本機欄位） | 沒有 | 開機先用它顯示；只在收到的 rev **比較大**時才覆寫 |
| `money-island.v1.cloud.device` | 裝置本機欄位（2.5） | 沒有 | 有 |

快取**不能跟 `KEY` 共用**。同一台裝置開兩個分頁時，兩個分頁都會收到推送、都會寫快取。如果寫的是 `KEY`，db.js 的 `staleLedger`／`STALE_SAVE`／`LOST_WRITE_ERROR`（db.js:50–90）會把正常的推送當成「另一個分頁蓋掉了我」，一直誤報。`watchExternalChanges`（db.js:324）只看 `KEY`，所以另一個分頁寫快取不會觸發「另一個分頁更新了帳本」那條路；雲端模式下，每個分頁各自從自己的 WebSocket 拿新帳本。

**另一個分頁切換了模式**（開啟、加入、停止、刪除）：

- 每個分頁都監聽 `money-island.v1.cloud` 這把鑰匙的 storage 事件，一有變動就整頁重新整理（`location.reload()`）。gist.js 的 `adoptOtherTabGist`（gist.js:36）是同一種先例：別的分頁改了設定，就以別的分頁為準。
- 不這樣做的話，分頁 A 停止雲端記帳並寫入 `KEY` 時，分頁 B 會收到 `KEY` 的 storage 事件，走 `reloadFromOtherTab` 讀本機帳本，但 B 的 WebSocket 還開著、還以為自己在雲端模式，變成一半本機、一半雲端。
- 所以雲端模式下，`watchExternalChanges` 收到的 `KEY` 事件一律不理；模式切換只靠 `cloud` 鑰匙的事件觸發重新整理。
- 重新整理會關掉開著的彈窗、丟掉打到一半的字。模式切換很少發生，這個代價可以接受；跟「兩邊各記各的」比起來，這是比較小的傷害。

開機（app.js `boot`）：

- 有 `money-island.v1.cloud`：讀快取，hydrate，接著連線。
- 沒有：走現在的路，一行都不變。另外順手刪掉殘留的 `cloudcache`、`cloud.device`（5.3 停止到一半當掉時會留下），刪掉也不影響本機帳本。

### 5.1 開啟雲端記帳（家長區，要家長操作碼、要有網路）

1. 確認框，白話寫出四件事：
   - 帳本會放到雲端，雲端看得到內容，才能幫你算錢。
   - 沒網路時只能看、不能記。
   - 其他裝置用配對碼加入。
   - 每台裝置的家長操作碼各自設定。
2. 先存一份 IndexedDB 快照，種類 `pre-cloud`（5.3 說明為什麼要另立種類），理由寫「開啟雲端記帳前」；存不進去就停。
3. `POST /v1/families`，本文是 `stripDeviceFields(normalize(目前帳本))`。
4. 成功後依序寫 `cloud.device`（把目前的 selectedProfileId 等搬過去）、`cloudcache`（rev 1）、最後才寫 `cloud`。
   - 寫 `cloud` 那一步就是切換點。前面任何一步失敗，這台都還是本機模式，雲端那個 DO 變成沒有人知道 token 的孤兒，無害（9.1 R9）。
5. 連 WebSocket。畫面切到雲端模式。

### 5.2 另一台用配對碼加入

1. 已開啟的那台在家長區按「讓另一台加入」（要操作碼、要有網路），`POST /v1/pair` 取得 6 位數碼，畫面顯示 10 分鐘倒數。
2. 新的那台有兩個入口：
   - 家長區的「加入家人的雲端帳本」。
   - 第一次使用頁（setup.js）新增的「加入家人的雲端帳本」。
3. 輸入配對碼之後：
   - **這台已經有帳本**時，確認框寫「這台會改用雲端那一份帳本；這台原本的帳本會另外存成一份快照，之後可以在家長區『還原本機快照』找到」。`KEY` 不動，整段雲端模式期間都留在原處；停止時才搬進受保護的快照（5.3 第 2 步）。
   - **這台還沒設家長操作碼**時，加入前要先設定（9.2 Q6）。
4. `POST /v1/pair/claim`，拿到 token，寫 `cloud`，連線，`welcome` 帶整份帳本，寫快取。

### 5.3 停止雲端記帳（只有這一台；要操作碼）

1. 確認框：「這台會改回只存在這台裝置的帳本，用的是這台最後收到的雲端帳本（HH:MM）；其他裝置照常用雲端記帳。」離線時多一句：「現在沒有網路，可能不是最新的」。
2. **先保住開雲端前的舊帳本。** 直接讀 `KEY` 的原文，雲端模式期間沒動過它。
   - 不能用 `prepareReplace`：它快照的是記憶體裡的 `state`（store.js:68–70），雲端模式下那是雲端帳本，不是舊帳本。
   - 用 `takeSnapshot` 存成新的種類 `pre-cloud`，理由寫「停止雲端記帳前，這台原本的帳本」。存不進去就整個停，什麼都不換。
   - `KEY` 是空的（例如加入時是全新裝置）就跳過這一步。
   - 快照為什麼要另立種類：`pruneSnapshots`（db.js:534）只保證留住最近 20 份、最近 3 份「還原前」、60 天內每天最新的一份。雲端模式下每收到一次推送就排一次快照（4 秒防抖，db.js:458–462），開雲端前那份很快就會被擠出這三種保護。所以 `pre-cloud` 另外保護，固定留最近 3 份，改法跟 `KEEP_PRE_RESTORE` 一樣。
3. **在記憶體裡切回本機模式**：
   - 關掉 WebSocket，`cloud.js` 的模式旗標改成「本機」。
   - 這一步過後，R1 (a) 的防線就不再擋 `store.setState`。
   - `cloud` 鑰匙這時**還沒刪**。
4. **把快取帳本加上裝置本機欄位，用 `store.setState(…, "停止雲端記帳")` 寫進 `KEY`。**
   - 用 `setState`，不是 `replaceState`，因為第 2 步已經做了該做的快照。
   - 這個分頁在雲端模式下沒有讀過 `KEY`，`knownRaw` 是 undefined，`staleLedger` 不會擋（db.js:73–80）。
   - 存不進去（回 false）：把模式旗標改回雲端、重新連線，顯示錯誤，結束。`cloud` 鑰匙還在，下次開機照樣是雲端模式。
5. **依序刪掉鑰匙**：先 `cloud`（這一步就是切換點），再 `cloud.device`，最後 `cloudcache`。接著盡力送 `DELETE /v1/devices/self`，失敗也無妨。
6. 9.2 Q3：要不要改成「讓家長選留哪一份」。

中途當掉的話，下次開機會是：

| 當在 | 下次開機 | 對不對 |
|---|---|---|
| 第 2 步之前或之中 | 有 `cloud`：雲端模式，快取照用 | 對，什麼都沒換 |
| 第 4 步寫完、第 5 步刪 `cloud` 之前 | 有 `cloud`：雲端模式。`KEY` 已經是雲端帳本，舊帳本在 `pre-cloud` 快照裡 | 對。再按一次停止，第 2 步會把 `KEY`（現在是雲端帳本）也存一份，無害 |
| 刪了 `cloud`、還沒刪快取 | 沒有 `cloud`：本機模式，讀 `KEY`（＝停止那一刻的雲端帳本）；開機時順手清掉殘留的快取（5.0） | 對 |

**順序不能反過來。** 如果先刪 `cloud` 才寫 `KEY`，兩步之間當掉，下次開機會用開雲端前的舊帳本，而且把它當成現在的帳本，這段時間雲端記的全部看不到。

### 5.4 刪除雲端資料（要操作碼、要有網路、要確認兩次）

1. `DELETE /v1/families/:id`。
2. DO 先 `ctx.storage.deleteAll()`，成功了才對所有連線送 `fatal gone`（批 2 驗收改：原本先送 gone，deleteAll 失敗時裝置會以為雲端已經沒了）。
   `deleteAll()` 失敗：不送 gone，回 500（中文「雲端資料這次沒有刪掉，請稍後再試一次」），家庭照常。成功後 Worker 刪掉 D1 裡這個家庭的配對碼。
   **「刪除中」與「已刪除」是兩個狀態**（批 2 複驗改：原本刪的期間一律回 gone，要是 deleteAll 接著失敗，那些裝置已經拿到 gone、自己改回本機了，家庭卻還在）：
   - 刪除中（`deleteAll` 還沒有結果）：還沒驗證的連線送 hello → 直接關閉，關閉碼 **4503**（不是 fatal：用戶端照一般斷線退讓後重連）；
     已驗證的連線送 op → `{ t:"ack", opId, ok:false, retryable:true, retryAfter:5, error:"雲端正在處理，請稍後再試" }`，**不記 ops**（之後用同一個 opId 重送）；
     其他訊息（resync 之類）→ 關閉 4503。HTTP 要驗 token 的那幾支（要配對碼、裝置清單、移除裝置、撤銷自己、再按一次刪除）→ 503 `family_busy`（同一句、附 `retryAfter: 5`）。
     用配對碼加入：Worker 先問 DO 家庭是不是刪除中，是的話回 503、**不刪 D1 那組配對碼**（刪除失敗之後那組碼還能用）；確認不是才刪碼、加裝置（剛好在兩步之間開始刪的，把碼放回去再回 503）。
   - 已刪除（`deleteAll` 成功之後）：hello 一律 `fatal gone`（4404），HTTP 404 `family_not_found`。
3. 每一台收到 `gone`（或之後連線時 hello 被回 `gone`）的裝置：
   - 先改成唯讀，狀態列寫 gone。
   - 自動試一次 5.3 的第 2 到 5 步，不用操作碼，因為雲端已經沒了，沒有東西可以保護。
   - 成功：保留最後收到的那一份，顯示「雲端記帳已經被刪除（可能是另一台裝置按的），這台改回只存在這台裝置的帳本」。
   - 失敗（例如第 2 步的快照存不進去）：維持唯讀，家長區出現「改回本機帳本」按鈕與錯誤原因，讓家長先下載備份再按。不會在沒保住舊帳本的情況下硬換。
4. **要寫進說明的事**：DO〈SQLite storage API〉寫，SQLite 型的 DO 可以把整個資料庫還原到過去 30 天內的任何時間點（PITR）。`deleteAll()` 之後 PITR 還能不能救回來，文件沒有寫，**未查證**。所以畫面不能說「雲端上已經完全沒有了」（9.2 Q8）。

### 5.5 雲端模式下「換整份帳本」的意義

會換整份帳本的入口有六個（1.5）。雲端模式下一律改成送 `replaceLedger` op，DO 驗證過就變成新的 rev，廣播給所有裝置：

- 確認框多一句：「這會換掉**所有裝置**上的帳本」。
- 送出前照現在的規則，先在這台存一份「還原前」快照（`prepareReplace` 的精神），存不進去就停。
- DO 的處理：`normalize`（錯誤訊息照現在的備份驗證文案）、`stripDeviceFields`、檢查 ≤ 6 MB、同步寫入、rev+1、廣播。
- 舊的那份不另外存在 DO 裡。每台裝置收到新帳本時都會照常排 IndexedDB 快照（2.3），所以每台各自留著「換之前」的那份。

各入口怎麼處理：

| 入口 | 雲端模式 |
|---|---|
| 從備份檔還原（backup.restore） | `replaceLedger` |
| 還原本機快照（家長區） | `replaceLedger` |
| 第一次使用頁「建立新帳本」 | 走不到（已經有帳本） |
| 出路畫面（快取讀不出來） | 不給「另外建立」與快照那幾條路，改成「從雲端重新拿」：連上就有；沒網路時寫「連上網路後會從雲端拿回」 |
| Gist 的採用、改用、拿回（gist.js:540／585／711） | 看 9.2 Q2；建議第一版雲端模式下停用 Gist |

---

## 6. 畫面

### 6.1 寫入按鈕停用（沿用 `holdList`／`applyListHolds` 的作法）

- **標記**：1.2 表「呼叫點」欄的每一個入口（按鈕或表單送出鈕）加 `data-writes`。這是機械工作，清單就是 1.2 那一欄，可以 grep 對帳。
- **套用**：在 ui/common.js 新增 `applyCloudHold(root)`。app.js 每次重繪完，在 `applyListHolds(next)` 旁邊（app.js:263）呼叫一次。狀態不是 `ready` 時，把 `[data-writes]` 全部停用，並標上 `data-cloud-held`。放開時只放開自己停用的，規則跟 `releaseListHold` 一樣。狀態一變就對整份文件再套一次。
- **送出中**：被按的那顆照現在的 `startBusy`／`markBusy` 改字（各頁原本就有，例如「送出中…」）。其他 `[data-writes]` 也停用，因為一個分頁一次只送一個 op。送出中如果有推送進來而重繪，被按那顆的「送出中…」字樣會因為節點換掉而消失，但仍然停用；頁首狀態列會寫「送出中…」，不會有空窗。
- **最後一道防線**：雲端模式的 wrapper 在狀態不是 `ready` 時直接丟 `Error("沒有網路，暫時不能記帳")`。就算哪顆按鈕漏標了，也只會顯示這句，不會把東西記在本機。
- **離線時的文字**：
  - 頁首狀態列常駐一行。
  - 首頁「記一筆」面板與家長區待辦的主要按鈕下方各加一行「沒有網路，暫時不能記帳」。
  - 其他按鈕只停用，不加字，避免整頁都是同一句。
  - 規格未定，這是我選的；理由是規格要求「記帳按鈕停用並寫…」，最常按的就是這兩處。
- **延遲顯示**：斷線超過 3 秒才切成「沒有網路」。iOS 回到前景時 WebSocket 一定要重連，不延遲的話每次切回來都會閃一下。這 3 秒內按鈕照樣停用，狀態列寫「正在連上雲端…」。

### 6.2 即時更新時，開著的彈窗與輸入

- 走現在的路：快取更新、`store.hydrate`、`notify`、app.js `refresh`、`render`。同一頁重繪時：
  - `closeModal("rerender")` 會保留「該開」的旗標，`mount()` 會再補開。
  - `rememberModalFocus`／`restoreModalFocus`（app.js:281–301）會還原焦點與游標。
  - 各頁模組自己留著的草稿變數（例如 ui/growth.js 的 `draftTitle`）不受影響。
- 推送是**別台**送的（`by` 不是自己的 deviceId），而且當下有彈窗開著時，照 `reloadFromOtherTab`（app.js:670–676）的寫法說一聲：「另一台裝置更新了帳本，畫面已重新整理」。
- 推送是自己的 op 造成的，不另外提示，由原本的成功訊息負責。
- 開著的彈窗指著的東西被別台刪掉了（例如正在編輯的紀錄）：送出時伺服器會回「找不到這筆紀錄」，照現有錯誤顯示。不另外做偵測。

### 6.3 狀態列文案（頁首儲存狀態那一格；`common.savedStatus`／`backupStatusText` 加雲端分支）

| 狀態 | 文案 |
|---|---|
| ready | 雲端記帳 · 已連線 |
| sending | 送出中… |
| 剛收到自己的 ack | 已存到雲端（取代本機模式的「剛剛已自動備份」） |
| connecting | 正在連上雲端… |
| offline | 沒有網路，暫時不能記帳（畫面是 HH:MM 的帳本） |
| 等很久 | 還沒收到雲端回應，正在重試 |
| upgrade_required | app 有新版本，請按更新再記帳［更新］ |
| auth | 雲端不認得這台裝置了（可能已經被移除），請用配對碼重新加入 |
| gone | 雲端記帳已經被刪除，這台改回只存在這台裝置的帳本 |
| too_frequent | 連線太頻繁，10 分鐘後再試 |

---

## 7. 測試計畫

### 7.1 DO 本機測試（`npx --yes wrangler@4.92.0 dev --var ALLOW_LOCAL:1`，不必登入）

- **跑法**：Node 的 `node:test` 腳本，用 Node 22 內建的 `WebSocket` 連 `ws://127.0.0.1:<埠>`。照 sync 分支 `sync-worker/test/run-api.sh` 的模式，自己起 wrangler、自己收掉。
- **測試用時鐘**：只在 `ALLOW_LOCAL=1` 時，DO 接受 `X-Test-Now` 標頭（HTTP）或 hello 的 `testNow` 欄位，用來把 ctx.now 換成指定的時間。正式環境一律忽略。另外要有一條測試確認「沒開 ALLOW_LOCAL 時帶 testNow 也沒用」。

| # | 測什麼 | 通過條件 |
|---|---|---|
| D1 | 建家庭、hello 驗證 | 對的 token 收到 welcome，rev 1；錯的 token 被關、帳本不出現；連上 10 秒沒 hello 的，下一次事件時被關 |
| D2 | op 套用與 ack | `addTransaction` 的 ack 帶 rev 2；兩條連線都收到 `state`，順序是 state 在前、ack 在後 |
| D3 | opId 冪等 | 同一個 opId 送 3 次，activities 只多 1 筆，3 次 ack 都是同一個 rev 與 result；用 #9、#11 create、#14、#15、#19、#20 create 各試一次（1.2 表裡「重送會多記一筆」的那幾種） |
| D4 | 失敗也冪等 | 第一次回「這個月的爸媽獎勵已經領過了」，同一個 opId 重送回同一句話；換新的 opId 才會重新判斷 |
| D5 | 照收到的順序 | 兩條連線交錯各送 10 筆，rev 2..21 連續；兩條連線最後收到的帳本逐字相同 |
| D6 | 跨月獎勵不重複 | testNow 設成下個月，兩條連線同時 hello：每位小朋友剛好一筆；接著再送一個 op，也不會再發 |
| D7 | Asia/Taipei | testNow＝`2026-12-31T16:30:00Z` 時，沒填日期的紀錄 entryDate 是 `2027-01-01` |
| D8 | 跨執行環境一致 | 2.4 第 4 項：同一組 fixture，workerd 跑出的 JSON 跟瀏覽器跑出的逐字相同 |
| D9 | 大小上限 | 6 MB 以上的 `replaceLedger` 被拒，訊息是中文；帳本不變 |
| D10 | 驗證 | 不合格的 `replaceLedger`（缺欄位）回 normalize 的中文錯誤；超過 4 MB 或格式不對的 avatar 被拒 |
| D11 | 版本 | proto 太舊收到 `fatal upgrade_required`；不認得的 type 回中文錯誤 |
| D12 | 重連風暴 | 同一台裝置一分鐘內 hello 21 次，收到 `fatal too_frequent` |
| D13 | 配對 | 沿用 sync 分支的配對與速率限制測試（每 IP 20、全域 300、10 分鐘、用一次就刪），改成拿到 token |
| D14 | 刪除 | 刪除後，開著的連線收到 `gone`；之後的 hello 也回 `gone`；D1 裡這個家庭的配對碼不見 |
| D15 | 大帳本量測 | 合成帳本：5 張約 60 KB 的頭像，加 5,000 筆紀錄（約 2 MB）。量「喚醒、解析、套用一個 op、序列化、寫入」的時間 |

D15 的量法要注意：workerd 裡沒辦法可靠地量 CPU，所以這次在 Node 裡量同一段程式當作近似值。Workers〈Limits〉寫，正式環境每次呼叫的 CPU 時間會出現在 Workers Logs 的 invocation log，部署後去那裡看真正的數字。

### 7.2 selftest 新增（`docs/dev/selftest.html`，原本 760 條不動）

- 2.4 列的四組：等價測試、`OP_TYPES` 對帳、ctx 時間、突變檢查。
- 雲端用戶端：`dev/fakes.js` 加一個 `FakeSocket`，`cloud.js` 對它測：
  - 狀態不是 ready 時，任何寫入函式都丟「沒有網路，暫時不能記帳」，帳本與 `KEY` 都不變。
  - 送出時 input 不含 `parentPin`；PIN 錯的時候根本不送。
  - 斷線重連後，outbox 用**原來的 opId** 重送。
  - 收到 rev 比較小的 `state`，不覆寫快取。
  - 裝置本機欄位不會出現在送出的任何 op 裡；收到推送後，這台的 `selectedProfileId` 不會被改掉。
  - 雲端模式下，app.js 的每月獎勵與 `store.commit` 不會被呼叫。測法是換掉 store 的匯出函式，看有沒有被叫到。
  - 停止雲端記帳（5.3）：
    - 第 2 步的快照失敗時什麼都不換，`cloud` 還在。
    - 第 4 步存不進去時回到雲端模式。
    - 在第 4、5 步之間模擬當掉，下次開機還是雲端模式。
    - 成功後，`pre-cloud` 快照的內容等於停止前 `KEY` 的原文；之後再存 25 份一般快照，它也不會被 `pruneSnapshots` 清掉。
  - 另一個分頁改了 `money-island.v1.cloud`：這一頁會重新整理（測法：替換 `location.reload`，看有沒有被呼叫）。雲端模式下收到 `KEY` 的 storage 事件，不會走 `reloadFromOtherTab`。
  - `updateGardenSpecies`、`saveMonthlyReflection` 在本機模式下仍然是同步的：回傳值不是 promise。
  - `applyQuotes` 送出的內容就是抓到的那幾列；沒有任何一檔更新時不送。
  - 六個換整份帳本的入口在雲端模式下都送 `replaceLedger`，或者被停用（照 Q2 拍板的結果）。
- 每一條新測試都要做過一次「把對應的那行拿掉，它會紅」，照 sync 分支 v25 的作法，結果寫進交件。

### 7.3 兩台端對端（Chrome DevTools Protocol，照 sync 分支 `test/e2e/` 的架構）

兩個 Chrome 使用者資料夾當作兩台裝置（localStorage 各自獨立），連同一個本機 wrangler。

| # | 情境 | 通過條件 |
|---|---|---|
| E1 | A 開啟，B 用配對碼加入 | B 的畫面跟 A 一樣（比 `store.getState()` 的 `core()` 雜湊，也比首頁的餘額文字） |
| E2 | 兩台**同時**各記 10 筆零用錢（金額各不相同，方便辨認） | 雲端 20 筆，rev +20；A、B 的紀錄頁順序完全一致；兩台的 `core()` 雜湊相同；每一筆在另一台出現的時間 < 2 秒（記錄 p95） |
| E3 | B 斷網（`Network.emulateNetworkConditions offline`） | 3 秒內 B 的 `[data-writes]` 全部停用，「記一筆」下方出現「沒有網路，暫時不能記帳」；從 console 直接呼叫 `store.addTransaction` 會丟這句；A 繼續記帳；B 恢復網路後自動補齊，雜湊跟 A 相同 |
| E4 | 重送不重複 | 用測試掛鉤讓 DO 套用完、送出 ack 之前就把那條連線斷掉；B 重連後用同一個 opId 重送；雲端只有 1 筆，B 的畫面顯示成功 |
| E5 | 新月份兩台同時連線 | testNow 設成下個月，A、B 同時重新整理；每位小朋友剛好一筆獎勵，兩台畫面一致 |
| E6 | 開著彈窗時收到推送 | B 開著「校正撲滿」並打了一半的字，A 記一筆；B 的彈窗還開著、字還在、游標位置不變，出現「另一台裝置更新了帳本」 |
| E7 | 還原備份 | A 從備份檔還原；B 跟著換成新帳本；A 和 B 的 IndexedDB 裡都有一份「還原前」快照 |
| E8 | 停止與刪除 | B 停止：B 的 `KEY` 是最後收到的帳本，A 不受影響。A 刪除雲端資料：A 回到本機模式，帳本內容保留 |
| E9 | 舊版用戶端 | 用 proto 0 連線，收到更新提示，按鈕停用 |
| E10 | 沒開雲端的家庭 | 用現有的 v22 端對端流程跑一次，行為跟 main 相同（雲端程式完全不被載入或呼叫） |

### 7.4 真機（作者，部署後）

- iPhone 主畫面 app：切到背景 1 分鐘再回來，3 秒內恢復可以記帳；狀態列不會閃「沒有網路」。
- 飛航模式：按鈕停用、有那句話；關掉飛航模式後自動恢復。
- 手機和電腦同時開著：一邊記帳，另一邊 2 秒內看到。

---

## 8. 工作分批（風險高的先做）

| 批 | 範圍 | 可以獨立驗收的東西 | 風險 |
|---|---|---|---|
| **1 純函式化** | 新增 `docs/js/ledger-ops.js`；`store.js` 22 支改成 wrapper 呼叫 `runOp`；`commit` 改用 `finalize`。完全不碰雲端。升 `sw.js` VERSION | selftest 760 條全過，加上 2.4 的新測試；`git diff` 確認錯誤字串沒有被改（用 grep 比對 store.js 前後的 `new Error("` 清單） | **最高**：每一個現有使用者都會走到這批改過的算錢程式。所以先做、獨立上線、先讓 judge 驗 |
| **2 伺服器** | 新資料夾 `cloud-worker/`：Worker、`FamilyLedger` DO、D1 schema（從 sync 分支沿用配對與速率限制）。用 import 的方式共用 `docs/js/ledger-ops.js`、`state.js`、`util.js`（wrangler 用 esbuild 打包，可以引用專案外的相對路徑；這點要在批 2 第一步驗證） | 7.1 全部，包括 D15 的量測數字 | 高：ack 與廣播的順序、冪等、喚醒後的狀態 |
| **3 雲端用戶端** | `docs/js/cloud.js`：設定、WebSocket、outbox、快取、裝置本機欄位；store wrapper 的雲端分支；app.js 開機與獎勵、行情的分流；`cloud` 鑰匙的跨分頁重新整理；停止流程（5.3）的程式，畫面入口留到批 4；db.js 新增 `pre-cloud` 快照種類與它的保留規則。這批不做家長區的入口，只能用 dev 旗標開啟 | 7.2 全部；E10（沒開雲端時跟 main 相同） | 高：斷線與重送、快取覆寫 |
| **4 畫面** | 家長區的開啟、讓另一台加入、加入、停止、刪除；第一次使用頁的加入入口；`data-writes` 標記與 `applyCloudHold`；狀態列；離線那句話；彈窗提示；六個換整份帳本的入口；Gist（照 Q2）。升 `sw.js` VERSION | 7.3 的 E1–E9；截圖交件 | 中：機械性的標記容易漏，靠 wrapper 的最後防線擋 |
| **5 上線** | 作者做 `wrangler login`、建 D1、`deploy`（先 Worker 再 PWA）；真機 7.4；judge 對抗性驗證整套 | 7.4 | 中 |
| 6（選做） | 差異推送（4.6）、裝置清單與移除（如果 Q7 選第一版不做） | 量過頻寬與 CPU 再決定 | — |

批 1 的成果不管雲端做不做，都可以單獨合進 main。之後如果決定不做雲端記帳，批 1 也不會白費：時間與 id 從此可以注入，測試比較好寫。

---

## 9. 設計風險、反例與拍板題

### 9.1 風險與反例

- **R1「規則對、漏一條路」：有一個寫入入口沒有接到雲端。**
  - 反例：雲端模式下，app.js:625 關掉安裝提示時還是呼叫 `store.commit`；或者 Gist「從雲端拿回」還是走 `setState`。結果這台的帳本在本機被改了，下一次推送一來又被蓋回去。家長看到的是「我剛剛還原的備份不見了」。
  - 對策：
    - (a) 雲端模式下 `store.commit`、`setState`、`replaceState` 一律丟錯，只有 `hydrate` 可以用。這樣漏接的路會「大聲失敗」，不會默默分岔。唯一的例外是 5.3 的停止流程：它先在記憶體裡切回本機模式（第 3 步），才呼叫 `setState`，所以不需要開後門。
    - (b) 2.4 的 `OP_TYPES` 對帳。
    - (c) 7.2 的六個換整份帳本入口逐一測。
- **R2 送出後還沒收到回應就關掉 app，家長不知道到底有沒有記到。**
  - 反例：小孩在電梯裡按了「記一筆」，馬上關掉 app。
  - 設計上的回答：下次打開時，畫面就是雲端的真實狀態，有就是有、沒有就是沒有。不會發生事後才補送（4.7 outbox 只放記憶體）。代價是那一筆可能要重記。可以接受，但說明文件要寫。
- **R3 共用網域 `ianyclin.github.io`。**
  - sync 分支 README 已經寫過：同一個網域底下的任何一頁都讀得到這個 app 的 localStorage。以前外洩的是加密過的資料，**現在 token 可以直接讀寫明文帳本**，包括孩子的名字、照片、餘額，而且可以替家長記帳。風險比 sync 版大。
  - 反例：作者在同一個網域放了一個載入第三方腳本的實驗頁。那支腳本就拿得到 token。
  - 見 Q1。
- **R4 時鐘不同。**
  - 「本月」由伺服器決定，畫面上「這個月領過了沒」看的卻是手機時鐘（state.js:279）。手機時間不準，或剛好在月底午夜前後，畫面可能顯示「還沒領」，按下去伺服器回「已經領過了」。只影響顯示，伺服器的訊息原樣顯示，可以接受。
- **R5 額度是整個帳號一起用的。**
  - Free 方案的 DO 每天 10 萬次請求、10 萬列寫入（DO〈Pricing〉）；Workers 本身也是每天 10 萬次請求（Workers〈Limits〉）。這是作者整個 Cloudflare 帳號所有專案合計，不是每個家庭各有一份。重設時間是 UTC 0 點，也就是台北早上 8 點。
  - 反例：某台裝置有重連迴圈的 bug，每秒重連一次，一天就是 86,400 次，一台就能把所有家庭當天的額度用完。
  - 對策：4.7 的退讓上限 30 秒，加上 DO 的 `too_frequent`。但被擋下來的 hello 本身也已經算了一次請求，所以這只能減緩，不能根治。
- **R6 CPU 上限不確定。** 見 4.8，文件原文互相矛盾。如果 Free 方案的 DO 真的是每則訊息 10 ms，2 MB 帳本的喚醒解析加上 op 很可能超過，那一則就會失敗。對策是批 2 的 D15 量測，再加上 Q5。
- **R7 帳本太大。**
  - 備份檔裡的照片最大可以到 4 MB 一張（state.js:12）。還原一份含大照片的備份時，`replaceLedger` 可能超過上限（1.5 MB；批 2 驗收後從 6 MB 降下來）被拒；本機模式卻能還原。這是兩種模式的差異。
  - 對策：還原時沿用 backup.js 已經有的 `compressPhotoToDataUrl` 先壓縮。真的還是太大，就顯示中文訊息。
- **R8 舊版 app 被 Service Worker 快取住。** 靠 hello 的 proto 檢查擋下來。部署順序固定先 Worker 再 PWA。
- **R9 開啟到一半失敗，雲端留下孤兒 DO。** 沒有人有它的 token，所以無害，只佔一點儲存空間（Free 方案 5 GB）。第一版不清理。
  - **被拿來攻擊時並不無害**（批 2 驗收補）：開啟雲端記帳不需要帳號，有人寫個迴圈一直開新家庭，每個都塞到帳本上限，孤兒（或有 token 但沒人用的）家庭就會一直累積，吃掉整個帳號的儲存與每天的寫入額度（R5）。
    每 IP 每小時 20 個擋不住換 IP 的人。
  - 對策：靠全域上限擋。帳本上限降到 1,500,000 bytes（作者真實帳本約 35 KB；頭像上限 200,000 字 × 5 位約 1 MB），加上 D1 的家庭名額：真的建成的家庭累計最多 50 個（刪掉的不退回）、
    每天（台北日期）最多 20 個，超過回 `service_busy`「雲端記帳名額已滿，請聯絡作者」。這是作者自家使用階段的設定，之後開放分享再調（cloud-worker/README.md「家庭名額」）。
  - **批 2 複驗：根因是「任何人不用驗證就能開家庭」**，開了就有自己家庭的 token，可以用 op 灌寫入額度與儲存；名額只是把損害封頂，門還開著。
    改成**開家庭要開通碼**（4.8）：作者自己決定、自己保管，分享給別的家長時給開通碼；Worker 只存 SHA-256（secret），沒設就不開放。
    名額（累計 50、每天 20）留著當第二道防線（開通碼外流時的上限）。重算後的攻擊面見下面的表。
  - **重算後的攻擊面（每天最多能用掉多少；列數照 4.2 推算，沒有量）**：

    | 攻擊者 | 開家庭 | DO 寫入（整個帳號每天 100,000 列） | 儲存 | D1 寫入 | 請求數 |
    |---|---|---|---|---|---|
    | 沒有開通碼、也沒有配對裝置 | **不能**（錯 5 次／IP、全域 30 次／小時後一律 429，同時打進來也只比對得到這麼多） | **0**：亂猜的 familyId 不建表；hello、HTTP 只查表在不在 | **0** | 開通碼失敗全域每天最多 720 次，每次約 6 列（每 IP 與全域兩列計數，各含主鍵與 `expires_at` 索引）≈ 4,300 列；猜配對碼全域每小時 300 次 ≈ 7,200 次 × 約 6 列 ≈ 4.3 萬列。到了上限之後的請求**一列都不寫**：全域那一列先唯讀查（`SELECT count … WHERE key=? AND window=?`），滿了直接 429，不碰每 IP 那一列（批 4 驗收前不是這樣：全域滿了以後每個請求仍會先寫每 IP 那一列，開通碼那條再退回，每次被擋寫兩次；`test/api.test.mjs` 現在驗列數不變）；每 IP 到了上限的那一列也不再寫（`rateLimit` 帶 WHERE 的 upsert） | **不設限**：每個 429／403／gone 本身就是一次 Worker（或 DO）請求，只能靠 Cloudflare 層的規則擋（R5） |
    | 有一台已配對裝置（只能動它所在的那一家） | **不能**（沒有開通碼） | 這一家每天最多 3,000 個 op × 4–5 列 ≈ 1.5 萬列，30 天後清掉時再約 9,000 列；長期約 2.4 萬列／天（帳號額度的四分之一） | 帳本 ≤ 1.5 MB；ops 30 天 × 3,000 ＝ 最多 9 萬列：一般 op 約 0.2–0.4 KB → 約 18–36 MB，最壞（每列都是 4 KB 的 result）約 400 MB（實際 result 最大約 2.7 KB → 約 250 MB）；devices 表每配對一台多一列（約 0.2 KB，不會自動清） | 要配對碼每家每小時 20 次 × 約 11 列 ≈ 5,300 列；領碼受每 IP 每小時 20、全域 300 次限制 | hello 每台每分鐘 20 次、op 每台每分鐘 60／每小時 600 次（被擋的也算一次 DO 請求；只在記憶體，休眠後歸零） |

    已配對裝置本來就能讀寫那一家的帳本、能刪掉那一家（設計上信任已配對的裝置，R10）；它碰不到別的家庭。
    名額是第二道：開通碼外流時，最多再多 50 個家庭（每天 20 個），每個家庭都是上表第二列的量。
- **R10 家長操作碼只在各台裝置本機。**
  - 反例：孩子的平板被配對進來，但那台平板還沒設操作碼，孩子自己設一組，就能核准自己的存錢申請。
  - 對策：Q6，加入時就要求設定。這是作者已經接受的「雲端信任已配對的裝置」的延伸，這裡只是把它講明白。
- **R11 雲端沒有「上一版」可以退回。** DO 只存目前那一份。誤按「還原備份」之後，靠每台裝置各自的 IndexedDB 快照救回；或者由作者用 PITR（30 天）把整個 DO 退回去，但這會連同之後的紀錄一起退掉。

### 9.2 要主線或作者拍板的題目

**Q1（作者）上線前要不要把 app 搬到自己的網域（例如 island.sanbaofang.com）？**

- 白話：現在的網址跟作者其他網頁共用同一個「家」，那些網頁拿得到這個 app 的雲端鑰匙。以前同步版只會被拿走加密過的資料；雲端記帳的鑰匙可以直接看、直接改帳本。
- (a) 不搬：最省事。但只要那個網域下任何一頁出問題，所有開了雲端記帳的家庭的帳本都可能被讀走或被改。
- (b) 搬：要設網域與 GitHub Pages 的自訂網域。**舊網址那台裝置上的本機帳本不會自己跟過去**（localStorage 綁網域），要靠備份檔，或者先在舊網址開雲端記帳、再在新網址用配對碼加入，等於把雲端記帳當成搬家工具。
- 建議：(b)，而且雲端記帳只在新網域提供。Worker 的白名單只放新網域。

**Q2（作者）開著雲端記帳時，GitHub Gist 雲端備份怎麼辦？**

- (a) 照常跑：多一份放在 Cloudflare 以外的備份。但 Gist 的「衝突、改用雲端那份、拿回」三種卡片會跟雲端記帳搶著換帳本，兩套「雲端」很難跟家長說清楚。
- (b) 雲端記帳開著時，Gist 整個暫停（自動上傳與拿回都停），只留「下載備份檔」。
- (c) 只留自動上傳，停掉拿回與改用。
- 建議：第一版選 (b)，最不會出錯。之後真的需要 Cloudflare 以外的備份，再評估 (c)。

**Q3（作者）停止雲端記帳時，這台留哪一份？**

- (a) 這台最後收到的雲端帳本：最接近大家最近記的。
- (b) 開雲端記帳前這台原本的帳本：那是很久以前的了。
- (c) 讓家長選。
- 建議：(a)。另外那一份會存成快照，家長區的「還原本機快照」找得到，不用多一個選擇畫面。

**Q4（主線）第一版推整份帳本，還是只推差異？**

- 整份：簡單、不會不一致；每記一筆，每台開著的裝置都要收一份完整帳本（數百 KB）。
- 差異：省流量；要兩邊程式同一版、要 hash 檢查與補救路徑，多一批工作。
- 建議：整份。批 2 量過大小，再決定要不要做批 6。

**Q5（作者）用 Free 方案，還是升 Workers Paid（每月 5 美元）？**

- Free：不用錢。但所有家庭共用每天 10 萬次請求與 10 萬列寫入（R5）；DO 的 CPU 上限文件說法矛盾，可能只有 10 ms（R6）。
- Paid：上限高很多，也有明確的 30 秒 CPU。
- 建議：先用 Free 做完批 2 的量測。如果 2 MB 帳本的一次 op 在 Node 裡就超過 5 ms，或部署後 Workers Logs 看到超時，就升 Paid。上線前拍板。

**Q6（作者）裝置加入雲端記帳時，如果這台還沒設家長操作碼，要不要強制當場設定？**

- 要：配對時家長本人在場，順手設好，孩子拿到平板也不能自己設。
- 不要：流程少一步，但會出現 R10 的反例。
- 建議：要。

**Q7（作者）第一版要不要能「移除某一台裝置」（例如手機掉了）？**

- 要：家長區列出已加入的裝置，可以移除；被移除的那台馬上斷線，看不到也改不了帳本。批 4 大約多一張卡片、兩支 API。
- 不要：手機掉了只能「刪除雲端資料」再重新開啟、重新配對所有裝置。
- 建議：要。撿到手機的人可以看到、也可以改孩子的帳本，這比同步版嚴重。

**Q8（作者）「刪除雲端資料」的說明要怎麼寫？**

- 事實：其他裝置馬上看不到。Cloudflare 的時間點還原功能保留 30 天的歷史，刪除之後還救不救得回來，文件沒有寫（未查證）。
- 建議文案：「刪除後，所有裝置都不能再用雲端記帳；Cloudflare 的系統可能還會保留最多 30 天的紀錄，之後才真的消失。」

### 9.3 規格沒寫、這份設計自己選的地方（主線可以推翻）

1. 驗證走 WebSocket 的第一則訊息，不用網址參數或 subprotocol：token 不會留在請求紀錄。
2. 每台裝置一把由伺服器產生的 token，不是全家共用一把：可以撤銷、op 紀錄看得到是哪一台。
3. 配對碼與速率限制留在 D1，帳本與裝置清單放 DO：沿用 sync 分支已驗收的程式。
4. 每月獎勵不設 alarm，改在 hello 與每個 op 之前檢查：語意跟現在的「打開才發」一致，也省寫入。
5. 行情由裝置抓、用 `applyQuotes` op 寫入：避免 DO 等網路時讓其他 op 插進來。
6. outbox 只放記憶體：不會在事後才補送。
7. 快取用另一把鑰匙：避免多分頁誤報。
8. 每個分頁一次只送一個 op。
9. 新的 Worker 放在新資料夾 `cloud-worker/`，不沿用 `sync-worker/` 這個名字：避免跟已放棄的設計混在一起。
10. 離線那句話只加在首頁「記一筆」與家長區待辦，其他按鈕只停用。


### 9.4 主線決定（2026-12-11）

- Q1：搬到 island.sanbaofang.com（Cloudflare Pages 接 GitHub），雲端記帳只在新網域提供，Worker 白名單只放新網域與本機開發。搬家流程：舊網址先開雲端記帳，新網址用配對碼加入（雲端記帳兼搬家工具）；舊網址保留到確認搬完。
- Q2：(b) 雲端記帳開著時 Gist 整個暫停，只留「下載備份檔」。
- Q3：(a) 留最後收到的雲端帳本；開雲端前的舊帳本存成受保護的 pre-cloud 快照。
- Q4：整份推送；批 2 量測後再評估差異推送。
- Q5：先用 Free；批 2 量測 2 MB 帳本一次 op 的 CPU 時間，超標再請作者決定是否升 Paid（每月 5 美元，作者拍板）。
- Q6：要，加入時沒有家長操作碼就當場設。
- Q7：要，第一版就做「移除某一台裝置」。
- Q8：照建議文案。
- 9.3 的十項選擇全部採用。
- 批 2 複驗（2026-12-11）：開家庭要開通碼（4.8、9.1 R9）。開通碼由作者決定與保管，Worker 只存 SHA-256（secret `OPEN_CODE_HASH`），沒設 secret 一律不開放；家庭名額保留當第二道防線。
