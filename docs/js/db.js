// 小小理財島 PWA：本機儲存。
// 三層備份：localStorage（主）→ IndexedDB 快照（誤刪救命索）→ GitHub Gist（換手機）。
// 快照與雲端的排程從 ../stamps/index.html 1037–1082、1363–1418 行搬過來，註解保留。

import { taipeiDate, uuid, nowIso } from "./util.js";
import { coerceLedger, normalize } from "./state.js";
import { showStatus, setSaveErrorProvider, CLOUD_TOKEN_TEXT } from "./ui/common.js";

export const KEY = "money-island.v1";

/* 雲端那一層由 gist.js 自己掛進來（gist.js 會 import store.js，store.js 會 import db.js；
   db.js 反過來 import gist.js 就成了循環相依）。沒掛就是沒開雲端備份。 */
let cloudBridge = null;
export function setCloudBridge(bridge) { cloudBridge = bridge; }
function cloudStatus() {
  try { return cloudBridge && cloudBridge.status ? cloudBridge.status() : null; } catch (e) { return null; }
}
function scheduleCloudSync() {
  try { if (cloudBridge && cloudBridge.schedule) cloudBridge.schedule(); } catch (e) {}
}

/* 存不進去是最嚴重的狀況：畫面上數字都在、其實一關 app 就沒了。
   所以除了跳一次提示，state.backupHealth 也留一個常駐標記（頂端的儲存狀態會一直寫著），
   不會被下一個 toast 蓋掉。 */
let lastSaveError = "";
export function saveError() { return lastSaveError; }

/* 批 1 驗收 #5：存不進去時叫家長去「下載備份」——但帳本畫得出來、驗證卻不過時，正式備份會被匯出前驗證擋下，
   那是死路。這種帳本改指向家長區的「下載原始內容」。 */
const HINT_BACKUP = "請先到家長區下載備份";
const HINT_RAW = "請先到家長區「資料與備份」下載原始內容（帳本有地方不對，正式備份下載不了）";
let lastSaveHint = HINT_BACKUP;
export function saveErrorHint() { return lastSaveHint; }
export function isRestorable(state) {
  try { normalize(JSON.parse(JSON.stringify(state))); return true; } catch (e) { return false; }
}
export const INVALID_LEDGER_CLOUD_TEXT = "帳本有地方不對，暫停上傳；請先下載原始內容";

const SIZE_WARN_BYTES = 3.5 * 1024 * 1024;
let sizeWarned = false;

export function hasState() {
  try { return localStorage.getItem(KEY) !== null; } catch (e) { return false; }
}

/* 上一次 load() 讀不出來的原因；app.js 的「讀不出來」畫面拿來顯示，store.js 換帳本前靠它決定要不要先留存原始內容 */
let loadProblem = "";
export function loadError() { return loadProblem; }

/* ───────── 驗收 B2：帳本修訂號（meta.rev） ─────────
   每次存檔 +1。存檔前先看 localStorage 現在那一份：跟這個分頁上次讀到／寫入的不一樣，就是另一個分頁剛存過，
   這次不寫（回 STALE_SAVE，store.commit 會丟 STALE_LEDGER_ERROR 並重讀帳本）。比的是整份內容而不只是 rev：
   兩個分頁在同一瞬間都從 rev N 存成 N+1 時，rev 一樣、內容不一樣，只比 rev 會把對方那一筆默默蓋掉。
   rev 用來分辨「蓋掉我的那一份是不是從我的那一份接著改的」：同一瞬間兩邊都通過檢查、後寫的蓋掉先寫的時，
   先寫的那個分頁收到 storage 事件會發現現在那一份的 rev 沒有比自己寫的大＝自己那一筆沒了，明確報錯（LOST_WRITE_ERROR）。
   舊帳本沒有 rev 視為 0。換整份帳本（匯入、還原、雲端拿回、另外建立）一樣走 save，rev 一律接著這個分頁知道的往上加，
   不沿用備份檔裡的 rev，所以不會被自己擋掉。 */
export const STALE_SAVE = "stale";
export const LOST_WRITE_ERROR = "另一個畫面同時改了帳本，剛剛那一筆沒有存進去，請再做一次";
let knownRaw;            // 這個分頁上次讀到／寫入的原文；undefined＝還沒讀過（不檢查），null＝讀到的時候沒有帳本
let knownRev = 0;
let lastWritten = null;  // { raw, rev }：這個分頁最近一次寫進去的那一份（收到 storage 事件時用來判斷有沒有被蓋掉）

function revOf(parsed) {
  const value = Number(parsed && typeof parsed === "object" && parsed.meta && typeof parsed.meta === "object" ? parsed.meta.rev : 0);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}
function revOfRaw(raw) {
  try { return revOf(JSON.parse(raw)); } catch (e) { return 0; }
}
export function ledgerRev() { return knownRev; }

function staleLedger() {
  if (knownRaw === undefined) return false;
  let current = null;
  try { current = localStorage.getItem(KEY); } catch (e) { return false; }
  /* 現在沒有帳本（被整個清掉）：沒有東西會被蓋掉，照常寫 */
  return current !== null && current !== knownRaw;
}

/* 收到另一個分頁的 storage 事件時呼叫：這個分頁最近寫進去的那一份，是不是被一份「不是從它接著改」的內容蓋掉了 */
function lostLastWrite() {
  const mine = lastWritten;
  if (!mine) return false;
  let current = null;
  try { current = localStorage.getItem(KEY); } catch (e) { return false; }
  if (current === mine.raw) return false;      // 我寫的那一份還在
  lastWritten = null;
  if (current === null) return false;          // 整個被清掉，不是這一筆被蓋
  return revOfRaw(current) <= mine.rev;
}

export function load() {
  loadProblem = "";
  let raw = null;
  try { raw = localStorage.getItem(KEY); } catch (e) {}
  knownRaw = raw;
  knownRev = raw ? revOfRaw(raw) : 0;
  if (!raw) return null;
  try {
    return coerceLedger(JSON.parse(raw));
  } catch (e) {
    /* 讀不懂就先把原始內容另存一份再退回空白，
       不然之後的第一次 save() 會把使用者幾個月的紀錄直接蓋掉。
       這時候不吐司：開機畫面本身就是「讀不出來」的說明與出路。 */
    markBroken(e instanceof SyntaxError ? "內容不是完整的帳本格式"
      : e && e.message ? String(e.message).replace(/^備份檔內容不正確：/, "") : "內容不是帳本");
    return null;
  }
}

/* 開機時 load() 過了、但放進 store 才炸（例如欄位型別怪到排序都排不動）：一樣當成讀不出來 */
export function markBroken(message) {
  loadProblem = String(message || "內容不是帳本");
  void ensureBrokenPreserved();
}

export function hasBrokenLedger() { return Boolean(loadProblem) && hasState(); }

/* 讀不出來的那份原始內容（字串）；出路畫面的「下載讀不出來的原始內容」拿這個 */
export function brokenRaw() {
  try { return localStorage.getItem(KEY); } catch (e) { return null; }
}

/* ───────── 讀不出來的原始內容另外留存（批 1 驗收 #3、#6） ─────────
   以前另存在 localStorage 的 .broken（舊資料開機時由 migrateLegacyBroken 搬過來）：容量滿的時候（往往正是帳本壞掉的時候）存不進去，出路畫面就整個卡住；
   而且只有一格，第二次壞掉的 B 會蓋掉第一次的 A。
   改存 IndexedDB 的獨立資料庫（不動快照那一個，不必升版本、既有快照不會受影響），最多留最近 3 份。
   IndexedDB 也不行時，出路畫面一律給「下載讀不出來的原始內容」；留存成功或家長已下載，才准換帳本。 */
const BROKEN_DB = "money_island_broken", BROKEN_STORE = "ledgers";
const KEEP_BROKEN = 3;
let preservedRaw = null;          // 確定寫進 IndexedDB 的那一份原始內容
let downloadedRaw = null;         // 家長已經下載走的那一份
let preserveFailedRaw = null;     // 試過、但留存失敗的那一份（出路畫面據此要求先下載）
let preserving = null;            // { raw, promise }：同一份不重複寫

function openBrokenDB() {
  return new Promise(resolve => {
    try {
      const q = indexedDB.open(BROKEN_DB, 1);
      q.onupgradeneeded = () => {
        const db = q.result;
        if (!db.objectStoreNames.contains(BROKEN_STORE)) db.createObjectStore(BROKEN_STORE, { keyPath: "ts" });
      };
      q.onsuccess = () => resolve(q.result);
      q.onerror = () => resolve(null);
      q.onblocked = () => resolve(null);
      setTimeout(() => resolve(null), 3000);
    } catch (e) { resolve(null); }
  });
}

function readBrokenCopies(db) {
  return new Promise(res => {
    try {
      const out = [];
      const cur = db.transaction(BROKEN_STORE).objectStore(BROKEN_STORE).openCursor(null, "prev");
      cur.onsuccess = () => { const c = cur.result; if (!c) return res(out); out.push(c.value); c.continue(); };
      cur.onerror = () => res(null);
    } catch (e) { res(null); }
  });
}

/* 寫入一律排隊：開機時「舊版 .broken 搬家」跟「這次讀不出來的留存」可能同時寫，
   兩邊各自讀完清單、在同一毫秒算出同一個 ts，後寫的會把先寫的蓋掉 */
let brokenWrites = Promise.resolve();
function writeBrokenCopy(raw, reason, at) {
  const run = () => writeBrokenCopyNow(raw, reason, at);
  const result = brokenWrites.then(run, run);
  brokenWrites = result.catch(() => false);
  return result;
}

/* at：這份原始內容當初留下的時間（舊版 .broken.<時間> 搬家時用）；沒給就是現在。
   三份上限一律「保留最新的」：這一份比現有三份都舊的話不寫（回 false，呼叫端照「搬不進去」處理、不刪來源） */
async function writeBrokenCopyNow(raw, reason, at) {
  const db = await openBrokenDB();
  if (!db) return false;
  const existing = await readBrokenCopies(db);
  if (existing && existing.some(r => r.raw === raw)) {                     /* 同一份已經留過了（每次開 app 不會多一份） */
    try { db.close(); } catch (e) {}
    return true;
  }
  let ts;
  if (Number.isFinite(at) && at > 0) {
    ts = Math.floor(at);
    const taken = new Set((existing || []).map(r => r.ts));
    while (taken.has(ts)) ts += 1;
  } else {
    ts = Math.max(Date.now(), ...(existing || []).map(r => r.ts + 1));
  }
  const ranked = [...(existing || []).map(r => r.ts), ts].sort((a, b) => b - a);
  if (ranked.indexOf(ts) >= KEEP_BROKEN) {                                  /* 比現有三份都舊：留不進去 */
    try { db.close(); } catch (e) {}
    return false;
  }
  const drop = ranked.slice(KEEP_BROKEN);                                   /* 加上這一份後只留最近 3 份 */
  return new Promise(res => {
    try {
      const tx = db.transaction(BROKEN_STORE, "readwrite");
      const os = tx.objectStore(BROKEN_STORE);
      os.put({ ts, raw, reason: reason === undefined ? (loadProblem || "") : reason, size: raw.length });
      drop.forEach(key => os.delete(key));
      const done = (ok) => { try { db.close(); } catch (e) {} res(ok); };
      tx.oncomplete = () => done(true); tx.onerror = () => done(false); tx.onabort = () => done(false);
    } catch (e) { try { db.close(); } catch (e2) {} res(false); }
  });
}

/* 回傳 true＝現在 localStorage 裡那份讀不出來的原始內容已經安全了（留存在 IndexedDB，或家長下載走了），
   或根本沒有東西要留；false＝還沒有安全的副本，不准換帳本。 */
export async function ensureBrokenPreserved() {
  const raw = brokenRaw();
  if (raw === null) return true;
  if (raw === preservedRaw || raw === downloadedRaw) return true;
  if (!preserving || preserving.raw !== raw) {
    const promise = writeBrokenCopy(raw).catch(() => false).then(ok => {
      if (ok) { preservedRaw = raw; if (preserveFailedRaw === raw) preserveFailedRaw = null; }
      else preserveFailedRaw = raw;
      if (preserving && preserving.raw === raw) preserving = null;
      return ok;
    });
    preserving = { raw, promise };
  }
  if (await preserving.promise) return true;
  return downloadedRaw === raw;      /* 留存失敗，但等待的期間家長已經下載走了 */
}

/* 出路畫面用："none"（沒有要留的）／"preserved"／"downloaded"／"failed"（要先下載）／"pending"（還在寫） */
export function brokenCopyStatus() {
  const raw = brokenRaw();
  if (raw === null) return "none";
  if (raw === preservedRaw) return "preserved";
  if (raw === downloadedRaw) return "downloaded";
  if (raw === preserveFailedRaw) return "failed";
  return "pending";
}

/* 家長按了「下載讀不出來的原始內容」而且沒有取消：這一份也算有安全的副本了 */
export function markBrokenDownloaded(raw) {
  if (typeof raw === "string") downloadedRaw = raw;
}

/* 批 2 B：v8 把讀不出來的原始內容留在 localStorage 的 money-island.v1.broken（只有一格、還佔容量）。
   開機時搬進上面那個 IndexedDB（同一套存法：三份上限、相同內容不重存）；
   寫完再讀回來確認真的在裡面，才移除 localStorage 那把鑰匙。任何一步不行就原封不動留著，下次開機再試。
   回傳 "none"（沒有要搬的）／"moved"／"kept"（這次沒搬成，鑰匙還在） */
const LEGACY_BROKEN_KEY = KEY + ".broken";
const LEGACY_BROKEN_REASON = "舊版留在這台裝置的讀不出來的帳本";
let legacyMigration = null;
export function migrateLegacyBroken() {
  legacyMigration = runLegacyMigration();
  return legacyMigration;
}

/* 批 5 驗收附加：更早的版本每開一次 app 就多一份 money-island.v1.broken.<時間>，也一起搬。
   照留下的時間由新到舊寫（帶著原本的時間），三份上限時留最新的：後寫的比較舊，只會被擋、不會把先搬好的擠掉；
   搬不進去（寫不進去、讀回來沒有、比現有三份都舊）的鑰匙不刪。 */
function legacyBrokenKeys() {
  const found = [];
  const prefix = LEGACY_BROKEN_KEY + ".";
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (key === LEGACY_BROKEN_KEY) found.push({ key, at: 0 });
    else if (key && key.startsWith(prefix)) {
      const at = Number(key.slice(prefix.length));
      found.push({ key, at: Number.isFinite(at) && at > 0 ? at : 0 });
    }
  }
  /* 時間由新到舊；沒有時間的（單格的 .broken、後綴不是數字的）當成最新、照現在的時間寫，排最前面 */
  return found.sort((a, b) => (b.at || Infinity) - (a.at || Infinity) || (a.key < b.key ? -1 : 1));
}

async function moveLegacyBroken({ key, at }) {
  let raw = null;
  try { raw = localStorage.getItem(key); } catch (e) { return "kept"; }
  if (raw === null) return "none";
  let written = false;
  try { written = await writeBrokenCopy(raw, LEGACY_BROKEN_REASON, at || undefined); } catch (e) { written = false; }
  if (!written) return "kept";
  let copies = null;
  try { copies = await readAllBrokenCopies(); } catch (e) { copies = null; }
  if (!copies || !copies.some(record => record.raw === raw)) return "kept";
  try {
    if (localStorage.getItem(key) === raw) localStorage.removeItem(key);
  } catch (e) { return "kept"; }
  return "moved";
}

async function runLegacyMigration() {
  let keys;
  try { keys = legacyBrokenKeys(); } catch (e) { return "kept"; }
  if (!keys.length) return "none";
  const results = [];
  for (const entry of keys) results.push(await moveLegacyBroken(entry));
  if (results.includes("kept")) return "kept";
  return results.includes("moved") ? "moved" : "none";
}

async function readAllBrokenCopies() {
  const db = await openBrokenDB();
  if (!db) return null;
  const list = await readBrokenCopies(db);
  try { db.close(); } catch (e) {}
  return list;
}

/* 批 2 C：家長區列出留存的原始內容（由新到舊）。
   讀不到（資料庫打不開、讀到一半出錯）就丟錯：畫面要講「讀不出來」，不能講成「沒有」。
   開機的搬家還在跑的話先等它，清單才不會少了剛搬進來的那一份。 */
export const BROKEN_COPIES_READ_ERROR = "這台裝置留存的原始內容讀不出來（瀏覽器資料庫有問題）";
export async function listBrokenCopies() {
  if (legacyMigration) { try { await legacyMigration; } catch (e) {} }
  const list = await readAllBrokenCopies();
  if (!list) throw new Error(BROKEN_COPIES_READ_ERROR);
  return list
    .filter(record => record && typeof record.raw === "string")
    .map(record => ({ ts: record.ts, raw: record.raw, reason: record.reason || "" }));
}

/* 另一個分頁（或另一個視窗）改了帳本：瀏覽器只會對「其他」分頁發 storage 事件。
   key 是 null 表示整個 localStorage 被清掉，也要重讀。 */
const lostByEvent = new WeakMap();   // 同一個事件有好幾個監聽者時只判斷一次（判斷會清掉 lastWritten）
export function watchExternalChanges(onChange) {
  addEventListener("storage", (event) => {
    if (event.key !== KEY && event.key !== null) return;
    try { if (event.storageArea && event.storageArea !== localStorage) return; } catch (e) {}
    if (!lostByEvent.has(event)) lostByEvent.set(event, lostLastWrite());
    onChange(event, { lostWrite: lostByEvent.get(event) });   // 驗收 B2
  });
}

/* 驗收 B5：舊版 .broken.* 超過三份上限（或這次沒搬成）還留在 localStorage 的，家長區也列出來、可以下載；
   下載後可以刪掉那一把鑰匙。開機的搬家還在跑的話先等它，清單才不會列出正要搬走的那幾份。 */
export const LEGACY_BROKEN_LABEL = "舊版留在這台裝置";
export async function listLegacyBrokenLeft() {
  if (legacyMigration) { try { await legacyMigration; } catch (e) {} }
  let keys = [];
  try { keys = legacyBrokenKeys(); } catch (e) { return []; }
  const out = [];
  for (const { key, at } of keys) {
    let raw = null;
    try { raw = localStorage.getItem(key); } catch (e) { raw = null; }
    if (typeof raw === "string") out.push({ key, at, raw });
  }
  return out;
}

/* 只刪那一把鑰匙；鑰匙名稱不是舊版留存的格式就不動 */
export function removeLegacyBroken(key) {
  const name = String(key || "");
  if (name !== LEGACY_BROKEN_KEY && !name.startsWith(LEGACY_BROKEN_KEY + ".")) return false;
  try {
    localStorage.removeItem(name);
    return localStorage.getItem(name) === null;
  } catch (e) { return false; }
}

export function estimateSize(state) {
  try { return JSON.stringify(state).length; } catch (e) { return 0; }
}

export function save(state, reason) {
  /* 驗收 B2：另一個分頁剛存過（localStorage 現在那一份不是這個分頁上次讀到／寫入的）：不寫、也不排快照與雲端 */
  if (staleLedger()) return STALE_SAVE;
  /* 快照與雲端不依賴 localStorage，一定要排在 try 外面：
     容量滿的那一刻，正是最需要備份還活著的一刻 */
  scheduleSnapshot(state, reason);
  scheduleCloudSync();

  const cloud = cloudStatus();
  const stamp = nowIso();
  // copyStatus 反映的是「雲端那一份的狀態」：沒開雲端就是這台裝置存好了 = ready。
  const copyStatus = !cloud ? "ready" : cloud === "synced" ? "ready" : (cloud === "failed" || cloud === "invalid" || cloud === "token") ? "failed" : "pending";
  state.latestBackup = { id: uuid(), reason: reason || "資料異動", createdAt: stamp, copyStatus };
  /* 批 3 驗收 B：這裡寫的雲端那幾種 failed 只是存檔當下的快照；畫面（common.backupStatusText／backupHealthFailed）
     只在本機存檔失敗時採用 backupHealth，雲端那一段一律看現在的雲端狀態 */
  state.backupHealth = cloud === "invalid"
    ? { status: "failed", message: INVALID_LEDGER_CLOUD_TEXT }
    : cloud === "token"
    ? { status: "failed", message: `帳本已儲存在這台裝置；${CLOUD_TOKEN_TEXT}` }
    : copyStatus === "failed"
    ? { status: "failed", message: "帳本已儲存在這台裝置，雲端備份稍後重試" }
    : copyStatus === "pending"
      ? { status: "pending" }
      : { status: "ready" };
  if (state.meta) state.meta.updatedAt = stamp;
  const rev = knownRev + 1;
  if (state.meta) state.meta.rev = rev;

  let json = "";
  try {
    json = JSON.stringify(state);
  } catch (e) {
    lastSaveError = "帳本內容無法序列化";
    state.backupHealth = { status: "failed", message: lastSaveError };
    showStatus("這一筆存不進去（帳本內容有問題），請先到家長區下載備份", "error", { ms: 8000 });
    return false;
  }

  if (json.length > SIZE_WARN_BYTES && !sizeWarned) {
    sizeWarned = true;
    showStatus("帳本已經很大了（超過 3.5 MB），請到家長區下載一份備份，並考慮清掉太舊的照片", "waiting", { ms: 8000 });
  }

  try {
    localStorage.setItem(KEY, json);
    knownRaw = json;
    knownRev = rev;
    lastWritten = { raw: json, rev };
    lastSaveError = "";
    lastSaveHint = HINT_BACKUP;
    loadProblem = "";        /* 已經換成一份讀得懂的帳本了 */
    return true;
  } catch (e) {
    lastSaveError = "存不進去（可能容量滿了或在私密瀏覽）";
    const restorable = isRestorable(state);
    lastSaveHint = restorable ? HINT_BACKUP : HINT_RAW;
    state.backupHealth = { status: "failed", message: lastSaveError + (restorable ? "，請先到家長區「資料與備份」下載備份" : "，" + HINT_RAW) };
    showStatus("存不進去（可能容量滿了或在私密瀏覽），" + lastSaveHint, "error", {
      ms: 8000,
      action: "去備份",
      onAction: () => { location.hash = "#/parent"; },
    });
    return false;
  }
}

/* ───────── 自動快照 ─────────
   每次改動後把整份資料另外存一份到 IndexedDB，保留最近 20 份與每天最後一份（60 天）。
   這是「誤刪、誤扣、資料毀損」的救命索 —— 但它跟主資料在同一支手機上，
   手機掉了或把 app 刪掉一樣會沒有，所以家長區還是會催你偶爾匯出一份。 */
const DB_NAME = "money_island", STORE = "snapshots";
let dbPromise = null;
function openDB() {
  if (dbPromise) return dbPromise;
  let settledNull = false;
  dbPromise = new Promise(resolve => {
    try {
      const q = indexedDB.open(DB_NAME, 1);
      q.onupgradeneeded = () => {
        const db = q.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "ts" });
      };
      q.onsuccess = () => resolve(q.result);
      q.onerror = () => resolve(null);
      setTimeout(() => resolve(null), 3000);
    } catch (e) { resolve(null); }
  }).then(db => {
    /* 開失敗（含逾時）不要把 null 永久快取住：下一次呼叫再試一次 */
    if (!db && !settledNull) { settledNull = true; dbPromise = null; }
    return db;
  });
  return dbPromise;
}

let snapTimer = 0;
function scheduleSnapshot(state, reason) {
  clearTimeout(snapTimer);
  /* 節流：連改五筆只會在最後存一份，不會每按一下就寫一次資料庫 */
  snapTimer = setTimeout(() => { takeSnapshot(state, reason).catch(() => {}); }, 4000);
}

/* 「還原前」快照：換掉整份帳本（還原備份檔、雲端拿回、還原本機快照）之前先存的那一份。
   清理時固定留最近 3 份，不會被一般快照擠掉。 */
export const PRE_RESTORE = "pre-restore";
const KEEP_PRE_RESTORE = 3;
/* 雲端記帳批 3（design.md 5.3）：開啟雲端記帳前、停止雲端記帳前「這台原本的帳本」。
   雲端模式下每收到一次推送就排一次快照，很快會把它擠出「最近 20 份／最近 3 份還原前／60 天每天一份」，所以另外固定留最近 3 份 */
export const PRE_CLOUD = "pre-cloud";
const KEEP_PRE_CLOUD = 3;
let lastSnapTs = 0;

/* 回傳 true 只代表「這一份確定寫進 IndexedDB 了」（交易 complete）；開不了資料庫、寫入失敗都回 false。
   內容在呼叫當下就先序列化：等資料庫打開的那幾毫秒裡帳本若被換掉，存的仍是呼叫當時那一份。
   options.raw：直接存這段原文（停止雲端記帳時存 localStorage 帳本鍵的原文，一字不改）；state 只拿來算家庭名稱與筆數。
   options.preCloud：種類記成 pre-cloud（固定留最近 3 份） */
export async function takeSnapshot(state, reason, options = {}) {
  const raw = typeof options.raw === "string" ? options.raw : JSON.stringify(state);
  state = state && typeof state === "object" ? state : {};
  const db = await openDB();
  if (!db) return false;
  /* ts 是主鍵：同一毫秒存兩份會互相蓋掉，所以保證遞增 */
  const now = Math.max(Date.now(), lastSnapTs + 1);
  lastSnapTs = now;
  const rec = {
    ts: now,
    day: taipeiDate(),
    raw,
    reason: reason || "",
    familyName: state.family && state.family.name ? state.family.name : "",
    profiles: (state.profiles || []).length,
    activities: (state.activities || []).length,
  };
  if (options.preRestore) rec.kind = PRE_RESTORE;
  if (options.preCloud) rec.kind = PRE_CLOUD;
  const written = await new Promise(res => {
    try {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).put(rec);
      tx.oncomplete = () => res(true); tx.onerror = () => res(false); tx.onabort = () => res(false);
    } catch (e) { res(false); }
  });
  if (!written) return false;
  try { await pruneSnapshots(db); } catch (e) {}
  return true;
}

// 由新到舊；每一筆是 { ts, day, raw, familyName, profiles, activities }
// 批 1 驗收 #8：讀不到（資料庫打不開、讀到一半出錯）就丟錯，不再回空陣列——
// 畫面要能分辨「沒有快照」和「快照讀不出來」，後者要叫家長改用備份檔。
export const SNAPSHOT_READ_ERROR = "快照讀不出來（這台裝置的瀏覽器資料庫有問題），請改用備份檔";
export async function listSnapshots() {
  const db = await openDB();
  if (!db) throw new Error(SNAPSHOT_READ_ERROR);
  return new Promise((res, rej) => {
    try {
      const out = [];
      const cur = db.transaction(STORE).objectStore(STORE).openCursor(null, "prev");
      cur.onsuccess = () => { const c = cur.result; if (!c) return res(out); out.push(c.value); c.continue(); };
      cur.onerror = () => rej(new Error(SNAPSHOT_READ_ERROR));
    } catch (e) { rej(new Error(SNAPSHOT_READ_ERROR)); }
  });
}

// 只把那一份快照的內容讀出來還原成物件；要不要採用由呼叫端（家長區）決定。
// 讀不到就丟錯，呼叫端才不會在什麼都沒換的情況下說「已還原」。
export async function restoreSnapshot(ts) {
  const db = await openDB();
  if (!db) throw new Error("這台裝置現在讀不到本機快照，請稍後再試");
  const rec = await new Promise(res => {
    try {
      const q = db.transaction(STORE).objectStore(STORE).get(Number(ts));
      q.onsuccess = () => res(q.result || null);
      q.onerror = () => res(null);
    } catch (e) { res(null); }
  });
  if (!rec || !rec.raw) throw new Error("找不到這份快照，可能已經被清掉了");
  try { return coerceLedger(JSON.parse(rec.raw)); } catch (e) { throw new Error("這份快照讀不出來"); }
}

// v35：刪掉符合 test(紀錄) 的快照（孩子裝置離開雲端時清掉雲端帳本產生的那些）。回刪了幾份；資料庫打不開、交易失敗都丟錯
export async function deleteSnapshots(test) {
  const db = await openDB();
  if (!db) throw new Error(SNAPSHOT_READ_ERROR);
  const drop = (await listSnapshots()).filter((rec) => test(rec)).map((rec) => rec.ts);
  if (!drop.length) return 0;
  await new Promise((res, rej) => {
    try {
      const tx = db.transaction(STORE, "readwrite");
      const os = tx.objectStore(STORE);
      drop.forEach((ts) => os.delete(ts));
      tx.oncomplete = () => res(); tx.onerror = () => rej(new Error("快照刪不掉")); tx.onabort = () => rej(new Error("快照刪不掉"));
    } catch (e) { rej(e); }
  });
  return drop.length;
}

async function pruneSnapshots(db) {
  const all = await listSnapshots();
  if (all.length <= 20) return;
  const keep = new Set(all.slice(0, 20).map(r => r.ts));      /* 最近 20 份一定留著 */
  all.filter(r => r.kind === PRE_RESTORE).slice(0, KEEP_PRE_RESTORE).forEach(r => keep.add(r.ts));   /* 最近 3 份「還原前」也一定留著 */
  all.filter(r => r.kind === PRE_CLOUD).slice(0, KEEP_PRE_CLOUD).forEach(r => keep.add(r.ts));       /* 雲端記帳批 3：最近 3 份 pre-cloud 也一定留著 */
  const seenDay = new Set(); const cutoff = Date.now() - 60 * 864e5;
  for (const r of all) {
    if (keep.has(r.ts)) { seenDay.add(r.day); continue; }
    if (r.ts >= cutoff && !seenDay.has(r.day)) { seenDay.add(r.day); keep.add(r.ts); }   /* 每天再留最新的一份 */
  }
  const drop = all.filter(r => !keep.has(r.ts)).map(r => r.ts);
  if (!drop.length) return;
  await new Promise(res => {
    try {
      const tx = db.transaction(STORE, "readwrite");
      const os = tx.objectStore(STORE);
      drop.forEach(ts => os.delete(ts));
      tx.oncomplete = res; tx.onerror = res; tx.onabort = res;
    } catch (e) { res(); }
  });
}

/* 頁首常駐的「還沒存好」標記（common.appShell）讀這個；common 不能反過來 import db */
setSaveErrorProvider(saveError, saveErrorHint);
