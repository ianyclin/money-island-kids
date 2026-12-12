// 小小理財島 PWA：全部業務規則，從 db/money-store.ts 移植。
// 每支函式開頭標明對應的原始碼行號。錯誤訊息與活動紀錄文案一字不改。
//
// 單機版的三個結構差異：
//   1. 原本靠 SQL 唯一索引做的冪等（operation_id）改成「先查 state 再寫」。
//   2. 原本的 activity_changes 覆蓋層改成直接改 activities；刪除就移除該筆。
//   3. 原本的 profile_preferences.garden_species 改存在 profile 上。
//   withFamilyMutationLock 不需要（單執行緒）；writeBackup 換成 commit() → db.save()。

import { nowIso, uuid } from "./util.js";
import { sortAll } from "./state.js";
import { assertParentPin } from "./pin.js";
import { fetchTwseClosingQuotes, isTwseSymbol } from "./quotes.js";
import { STALE_SAVE, ensureBrokenPreserved, hasBrokenLedger, load, markBroken, save, saveError, saveErrorHint, takeSnapshot } from "./db.js";
import { finalize, needsParentPin, runOp } from "./ledger-ops.js";
import * as cloud from "./cloud.js";
import { CHILD_DEVICE_TEXT, childMayRun } from "./child-device.js";

// 雲端記帳批 3（design.md R1 對策 a）：雲端模式下這台不准直接改帳本——commit／setState／replaceState 一律丟錯，
// 只有 hydrate（收到雲端帳本）能換。漏接到雲端的寫入路會「大聲失敗」，不會默默記在本機、下一次推送又被蓋回去。
// 停止雲端記帳（cloud.js stopCloud）先在記憶體切回本機模式才呼叫 setState，不需要後門。
// 不匯出：store 的匯出清單由 selftest 的 OP_TYPES 對帳鎖住（新增匯出會紅）
const CLOUD_LOCAL_WRITE_ERROR = "雲端記帳開著時，這台不能直接改帳本；請重新整理後再試";
function assertLocalWrite() {
  if (cloud.isOn()) throw new Error(CLOUD_LOCAL_WRITE_ERROR);
}

// ---------- 單例狀態與提交 ----------

let state = null;
const listeners = new Set();

export function getState() {
  return state;
}

function requireState() {
  if (!state) throw new Error("帳本尚未載入");
  return state;
}

function ensureMeta(next) {
  if (!next.meta) {
    next.meta = {
      createdAt: nowIso(),
      updatedAt: nowIso(),
      selectedProfileId: next.profiles[0]?.id ?? "",
      installHintDismissed: false,
    };
  }
  return next;
}

// 開機用：把 db.load() 讀回來的帳本放進 store，但不回寫。
export function hydrate(next) {
  state = next ? sortAll(ensureMeta(next)) : null;
  notify();
  return state;
}

// 還原備份用：換掉整份帳本並立刻存檔。
// 會換掉帳本的入口一律先 await prepareReplace()（或直接用 replaceState）。
export function setState(next, reason = "還原備份") {
  assertLocalWrite();
  state = sortAll(ensureMeta(next));
  return commit(reason);
}

// 換掉整份帳本之前（還原備份檔、雲端拿回、還原本機快照、讀不出來時另建）：
// 有帳本就先把它存成一份「還原前」快照，確定寫進 IndexedDB 才放行；
// 帳本讀不出來的話，先把那份原始內容留存。任何一步失敗就丟錯，呼叫端必須中止、什麼都不換。
export async function prepareReplace() {
  if (state) {
    let saved = false;
    try { saved = await takeSnapshot(state, "還原前", { preRestore: true }); } catch (error) { saved = false; }
    if (!saved) throw new Error("沒辦法先把目前的帳本另存一份快照，為了安全已經停止，帳本沒有被換掉；請先到家長區下載一份備份再試");
    return;
  }
  // 批 1 驗收 #3：讀不出來的原始內容改存 IndexedDB；留存失敗、家長也還沒下載走，就不准換
  if (hasBrokenLedger() && !(await ensureBrokenPreserved())) {
    throw new Error(BROKEN_NOT_PRESERVED);
  }
}

export const BROKEN_NOT_PRESERVED = "沒辦法先把讀不出來的那份帳本另外留存，為了安全已經停止；請先在「暫時讀不到家庭帳本」那一頁按「下載讀不出來的原始內容」存一份，再換帳本";

export async function replaceState(next, reason) {
  assertLocalWrite();
  await prepareReplace();
  return setState(next, reason);
}

// 雲端記帳批 3：cloud.js 是葉子模組（不 import store），收到雲端帳本、停止雲端記帳、換整份帳本時用這四支
cloud.bindStore({ hydrate, getState, setState, prepareReplace });

export function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notify() {
  for (const listener of [...listeners]) listener(state);
}

// db.save 回 false＝localStorage 沒寫進去：記憶體裡的帳本已經改了（畫面照樣顯示，快照與雲端也還會排程），
// 但關掉 app 就沒了。所以照樣通知重繪（頁首會出現常駐標記），再丟錯讓呼叫端走失敗那條路，不准說「記好了」。
// 批 1 驗收 #2：expected＝呼叫端改的那一份帳本。等操作碼驗證（或其他 await）的期間，另一個分頁存檔、
// 還原備份都會把 store 換成新的物件；這時呼叫端改的是舊物件，若照樣存「現在那份」，改動會默默不見，
// 卻回報成功。所以傳進來的不是目前那份就丟錯、什麼都不存。
export const STALE_LEDGER_ERROR = "另一個畫面剛改過帳本，這次沒有存，請再做一次";

function reloadAfterStale() {
  try {
    hydrate(load());
  } catch (error) {
    markBroken(error && error.message ? error.message : "內容不是帳本");
    hydrate(null);
  }
}
export function commit(reason, expected) {
  assertLocalWrite();
  if (expected !== undefined && expected !== state) throw new Error(STALE_LEDGER_ERROR);
  const next = requireState();
  finalize(next, nowIso());     // 重算持股彙總、meta.updatedAt、排序（ledger-ops.js）
  const saved = save(next, reason);
  if (saved === STALE_SAVE) {
    // 驗收 B2：另一個分頁剛存過帳本，這一份沒有寫進去：丟掉這個分頁記憶體裡的改動、重讀現在那一份，明確報錯
    reloadAfterStale();
    throw new Error(STALE_LEDGER_ERROR);
  }
  notify();
  if (saved === false) {
    throw new Error(`${saveError() || "存不進去"}。剛剛的改動還在畫面上，但還沒存進這台裝置，關掉 app 就會不見；${saveErrorHint() || "請先到家長區下載備份"}`);
  }
  return next;
}

// ---------- 業務函式的外層（雲端記帳批 1：規則搬到 ledger-ops.js 的 runOp） ----------
// 本機模式刻意「就地修改」現在那份帳本（design.md 2.2）：commit 的 expected、refreshTwseClosingPrices 的 live 比對、
// parent.js runParentAction 的 landed() 都靠「物件還是同一個」判斷；改到一半丟錯的行為也跟以前一樣。
// 傳給 runOp 的 input 先拿掉 parentPin（操作碼只在這台驗，不進帳本動作）。

function withoutPin(input) {
  const { parentPin, ...rest } = input;
  return rest;
}

// 同步：從取帳本到 commit 中間沒有 await。帳本還沒載入（null）時照樣交給 runOp，
// 由 handler 在原本呼叫 requireState() 的那一刻丟「帳本尚未載入」，驗證順序跟以前一樣。
// 雲端模式（批 3，design.md 2.2 的 wrapper）：送 op 給雲端、等 ack，回傳 promise，成功時回伺服器的 result
// （ack 到的時候帳本已經由推送換成新的；只有 refreshTwseClosingPrices 的呼叫端用回傳值，它走 applyQuotes 那條路）。
// 業務錯誤是伺服器的中文原文包成的 Error，原樣往上丟。狀態不是 ready 時 cloud.send 直接丟「沒有網路，暫時不能記帳」。
// 所以 updateGardenSpecies／saveMonthlyReflection 在本機模式仍是同步函式，雲端模式改回 promise（UI 呼叫端本來就 await）。
function runLocal(type, input) {
  if (cloud.isOn()) return cloud.send(type, withoutPin(input));
  const next = state;
  const out = runOp(next, { type, input: withoutPin(input) }, { now: nowIso(), newId: uuid });
  if (!out.changed) return next;
  return commit(out.reason, next);
}

// 孩子裝置（雲端記帳的孩子共用平板）：白名單以外的動作在驗操作碼之前就丟雲端那一句、不送出（cloud.send 也會再擋一次）
function assertChildMay(type, input) {
  if (cloud.isChildDevice() && !childMayRun(type, input)) throw new Error(CHILD_DEVICE_TEXT);
}

// 批 1 驗收 #2：操作碼驗證（await）一律放在取帳本之前；之後到 commit 都是同步的，改的一定是「現在那份」
// 下面的外層一律 `export function X(input) { return run("X", input); }`、不加 async：再包一層 async 會讓呼叫端多等 2 個 microtask
// （跟 main 不一樣）；run 本身是 async，丟錯照樣變成 rejection。
async function run(type, input) {
  assertChildMay(type, input);
  if (needsParentPin(type, input)) await assertParentPin(input.parentPin);
  return runLocal(type, input);
}

// ---------- 每月存錢獎勵 ----------

// money-store.ts ensureMonthlySavingsRewards L1498–1568
// v22：忘記打開 app 的月份也補發（最多往回 12 個月），規則與金額算法見 state.js planMonthlySavingsRewards。
// options.month 只給 selftest 換「現在是哪個月」；app 一律不傳。
// 從取帳本到 commit 之間不能有 await：同一份帳本一路改完、一次存；另一個分頁先存過的話 commit 會丟錯、不會重複發。
// 規則在 ledger-ops.js 的 monthlyRewards op；這裡把 changed 換回原本的 true／false。
// 雲端模式（design.md 3.1）：每月獎勵由雲端在 hello 與每個 op 之前發，這台一律不跑、什麼都不改。
export async function ensureMonthlySavingsRewards(options = {}) {
  if (cloud.isOn()) return false;
  const next = state;
  const out = runOp(next, { type: "monthlyRewards", input: { month: options.month } }, { now: nowIso(), newId: uuid });
  if (!out.changed) return false;
  commit(out.reason, next);
  return true;
}

// ---------- 記帳 ----------

// money-store.ts addTransaction L1733–1811
export function addTransaction(input) {
  return run("addTransaction", input);
}

// money-store.ts setPiggyBankBalance L1813–1845
export function setPiggyBankBalance(input) {
  return run("setPiggyBankBalance", input);
}

// money-store.ts updateActivityRecord L2747–2824
// 單機版：編輯直接改 activities 的那一筆，刪除直接移除該筆（原本是 activity_changes 覆蓋層）。
export function updateActivityRecord(input) {
  return run("updateActivityRecord", input);
}

// ---------- 設定 ----------

// money-store.ts updateSavingsRate L1570–1586
export function updateSavingsRate(input) {
  return run("updateSavingsRate", input);
}

// money-store.ts updateSavingsTransfer L1588–1682
export function updateSavingsTransfer(input) {
  return run("updateSavingsTransfer", input);
}

// money-store.ts updateGardenSpecies L1684–1698（gardenSpecies 改存在 profile 上）
// 本機模式維持同步函式（不是 async）：selftest 與舊呼叫端同步呼叫、同步接錯。批 3 雲端模式才會改回傳 promise。
export function updateGardenSpecies(input) {
  return runLocal("updateGardenSpecies", input);
}

// money-store.ts updateProfile L1700–1731（單機版沒有找回家庭，refreshRecoveryLookupHash 拿掉）
export function updateProfile(input) {
  return run("updateProfile", input);
}

// 單機版新增：加入一位小朋友（上限 5 位）。名字驗證沿用 updateProfile L1710 的文案。
export function addProfile(input) {
  return run("addProfile", input);
}

// 單機版新增：移除一位小朋友；只允許完全沒有留下任何資料的孩子，避免備份出現孤兒參照。
export function removeProfile(input) {
  return run("removeProfile", input);
}

// ---------- 家庭小專案 ----------

// money-store.ts updateFamilyProject L1847–1964
export function updateFamilyProject(input) {
  return run("updateFamilyProject", input);
}

// ---------- 投資買入 ----------

// money-store.ts addInvestmentPurchase L1966–2067
export function addInvestmentPurchase(input) {
  return run("addInvestmentPurchase", input);
}

// money-store.ts voidInvestmentPurchase L2094–2139
export function voidInvestmentPurchase(input) {
  return run("voidInvestmentPurchase", input);
}

// money-store.ts correctInvestmentPurchase L2141–2199
export function correctInvestmentPurchase(input) {
  return run("correctInvestmentPurchase", input);
}

// ---------- 市值與行情 ----------

// money-store.ts updateHoldingMarketValue L2392–2432
export function updateHoldingMarketValue(input) {
  return run("updateHoldingMarketValue", input);
}

// money-store.ts refreshTwseClosingPrices L2434–2506
// 契約第 5 節：回傳 { updatedSymbols, unavailableSymbols, fetchedAt, source }。
// 雲端記帳批 1：拆成兩段。這裡（外層）驗操作碼、算有哪些代號、等網路抓行情、回來比對帳本有沒有換家庭；
// 寫入那一半是 ledger-ops.js 的 applyQuotes op（帶出發前那批持股的 id，照原本的順序對回現在的帳本）。
// 雲端模式（design.md 3.2）：照樣由這台抓行情；寫入改成送 applyQuotes op。先在副本上試算一次，
// 沒有任何一檔會更新就不送（回試算的 result），有才送、回伺服器的 result。
export async function refreshTwseClosingPrices(input = {}) {
  assertChildMay("applyQuotes", input);       // 孩子裝置：不抓、不送（行情寫入只有家長裝置能做）
  if (needsParentPin("refreshTwseClosingPrices", input)) await assertParentPin(input.parentPin);
  if (cloud.isOn()) cloud.assertReady();     // 沒連上就不必去抓
  const next = requireState();
  const holdings = next.holdings.filter((holding) => !input.profileId || holding.profileId === input.profileId);
  const supportedSymbols = [...new Set(holdings.map((holding) => holding.symbol).filter(isTwseSymbol))];
  if (supportedSymbols.length === 0) throw new Error("目前沒有可由臺灣證券交易所更新的上市標的");

  const quoteRows = await fetchTwseClosingQuotes(supportedSymbols);
  const quotes = new Map(quoteRows.map((quote) => [quote.symbol, quote]));
  const available = supportedSymbols.filter((symbol) => quotes.has(symbol));
  const unavailableSymbols = supportedSymbols.filter((symbol) => !quotes.has(symbol));
  if (available.length === 0) throw new Error("臺灣證券交易所目前沒有回傳這些標的的最新收盤價，仍可由家長手動輸入市值");

  // 批 1：上面那一段在等網路，等的期間帳本可能被換掉（還原備份、雲端拿回、另一個分頁存了新版）。
  // 回來後重新取帳本：換成別的家庭就整批放棄；同一份帳本（只是重讀過）就用持股 id 對回現在的持股，對不到的略過，
  // 絕不把行情寫進出發前那個舊物件、也不寫進一份不相干的新帳本。
  const live = state;
  if (!live || live.family?.id !== next.family?.id) {
    throw new Error("讀取收盤價的途中帳本換過了，這次的收盤價沒有寫入，請再更新一次");
  }

  const quoteInput = {
    profileId: input.profileId,
    holdingIds: holdings.map((holding) => holding.id),
    quotes: quoteRows.map(({ symbol, price, asOf, source }) => ({ symbol, price, asOf, source })),
    unavailableSymbols,
  };
  if (cloud.isOn()) {
    const trial = runOp(structuredClone(live), { type: "applyQuotes", input: quoteInput }, { now: nowIso(), newId: uuid });
    if (!trial.changed) return trial.result;
    return cloud.send("applyQuotes", quoteInput);
  }
  // 就地寫進現在那份（live）。沒有任何一檔更新時 changed:false，但 quoteRefresh 已經寫在 live 上，照原本只通知重繪。
  const out = runOp(live, { type: "applyQuotes", input: quoteInput }, { now: nowIso(), newId: uuid });
  if (out.changed) commit(out.reason, live);
  else notify();
  return out.result;
}

// ---------- 過年收成 ----------

// money-store.ts recordAnnualHarvest L2508–2599
export function recordAnnualHarvest(input) {
  return run("recordAnnualHarvest", input);
}

// money-store.ts voidAnnualHarvest L2623–2659
export function voidAnnualHarvest(input) {
  return run("voidAnnualHarvest", input);
}

// money-store.ts correctAnnualHarvest L2661–2745
export function correctAnnualHarvest(input) {
  return run("correctAnnualHarvest", input);
}

// ---------- 夢想罐 ----------

// money-store.ts updateDreamJar L2201–2355
export function updateDreamJar(input) {
  return run("updateDreamJar", input);
}

// ---------- 每月回顧 ----------

// money-store.ts saveMonthlyReflection L2357–2390
// 本機模式維持同步函式（不是 async），理由同 updateGardenSpecies。
export function saveMonthlyReflection(input) {
  return runLocal("saveMonthlyReflection", input);
}

// ---------- 常用投資標的 ----------

// money-store.ts updateInvestmentPreset L2826–2874
// 刪除是把 active 設成 false（原本 active = 0），仍留在 state 裡；derive() 只回傳 active 的。
export function updateInvestmentPreset(input) {
  return run("updateInvestmentPreset", input);
}

// ---------- 所有紀錄分頁 ----------

// money-store.ts getActivitiesPage L1348–1396
export function getActivitiesPage(input) {
  const next = requireState();
  const profile = next.profiles.find((item) => item.id === input.profileId);
  if (!profile) throw new Error("找不到這位小朋友");
  const kind = String(input.kind ?? "").trim();
  const query = String(input.query ?? "").trim().toLocaleLowerCase("zh-TW");
  const mine = next.activities.filter((activity) => activity.profileId === profile.id);
  const filtered = mine.filter((activity) => {
    if (kind && kind !== "all" && activity.kind !== kind) return false;
    if (!query) return true;
    return `${activity.label} ${activity.note} ${activity.entryDate}`.toLocaleLowerCase("zh-TW").includes(query);
  });
  const limit = Math.max(10, Math.min(100, Math.round(Number(input.limit ?? 40))));
  const offset = Math.max(0, Math.round(Number(input.offset ?? 0)));
  const activities = filtered.slice(offset, offset + limit);
  const total = filtered.length;
  const nextOffset = offset + activities.length < total ? offset + activities.length : null;
  const kinds = [...new Set(mine.map((activity) => activity.kind))].sort();
  return { activities, total, nextOffset, kinds };
}
