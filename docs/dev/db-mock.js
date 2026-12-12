// 自我測試專用的 db.js 替身。selftest.html 用 importmap 把 ../js/db.js 指到這裡，
// 所以 store.js 匯入的 save 就是這一支；db.js 完成後不影響正式頁面。

export const KEY = "money-island.v1";
export const calls = [];
export const snapshots = [];          // takeSnapshot 收到的每一份：{ reason, raw, preRestore }

// 批 1 自我測試用的開關：模擬「localStorage 寫不進去」「IndexedDB 快照寫不進去」「帳本讀不出來」
// stale：模擬「另一個分頁剛存過」（save 回 STALE_SAVE）；reloadWith：那時候 load() 讀回來的帳本
export const control = { failSave: false, failSnapshot: false, failDeleteSnapshots: false, broken: false, keepBroken: true, preserved: 0, stale: false, reloadWith: null, loads: 0, ledgerKey: false };
let lastError = "";
export const STALE_SAVE = "stale";

export function load() {
  control.loads += 1;
  return control.reloadWith ? JSON.parse(JSON.stringify(control.reloadWith)) : null;
}

export function markBroken() {}

export function save(state, reason) {
  if (control.stale) return STALE_SAVE;
  calls.push({ reason, at: new Date().toISOString(), size: JSON.stringify(state).length });
  state.latestBackup = { id: "selftest-backup", reason, createdAt: new Date().toISOString(), copyStatus: "ready" };
  if (control.failSave) {
    lastError = "存不進去（測試）";
    state.backupHealth = { status: "failed", message: lastError };
    return false;
  }
  lastError = "";
  state.backupHealth = { status: "ready" };
  return true;
}

export function saveError() {
  return lastError;
}

export function saveErrorHint() {
  return "請先到家長區下載備份";
}

export const INVALID_LEDGER_CLOUD_TEXT = "帳本有地方不對，暫停上傳；請先下載原始內容";
export const SNAPSHOT_READ_ERROR = "快照讀不出來（這台裝置的瀏覽器資料庫有問題），請改用備份檔";
export const BROKEN_COPIES_READ_ERROR = "這台裝置留存的原始內容讀不出來（瀏覽器資料庫有問題）";
export async function listBrokenCopies() { return []; }
export const LEGACY_BROKEN_LABEL = "舊版留在這台裝置";
export const LOST_WRITE_ERROR = "另一個畫面同時改了帳本，剛剛那一筆沒有存進去，請再做一次";
export async function listLegacyBrokenLeft() { return []; }
export function removeLegacyBroken() { return false; }
export function isRestorable() { return true; }

export const PRE_CLOUD = "pre-cloud";
export async function takeSnapshot(state, reason, options = {}) {
  const raw = typeof options.raw === "string" ? options.raw : JSON.stringify(state);
  await Promise.resolve();
  if (control.failSnapshot) return false;
  // ts、kind 跟真的 db.js 同一個形狀（v35：deleteSnapshots 的條件看它們）
  lastSnapTs = Math.max(Date.now(), lastSnapTs + 1);
  snapshots.push({ ts: options.ts ?? lastSnapTs, kind: options.preCloud ? PRE_CLOUD : options.preRestore ? "pre-restore" : undefined,
    reason, raw, preRestore: Boolean(options.preRestore), preCloud: Boolean(options.preCloud) });
  return true;
}
let lastSnapTs = 0;

// v35：跟 db.js 一樣，刪掉符合 test 的快照、回刪了幾份。control.failDeleteSnapshots＝true 時丟錯
export async function deleteSnapshots(test) {
  await Promise.resolve();
  if (control.failDeleteSnapshots) throw new Error("快照刪不掉（測試）");
  const keep = snapshots.filter((rec) => !test(rec));
  const dropped = snapshots.length - keep.length;
  snapshots.splice(0, snapshots.length, ...keep);
  return dropped;
}

export function hasBrokenLedger() {
  return control.broken;
}

// v18：localStorage 有沒有帳本鍵（不管讀不讀得出來）。預設沒有；測「帳本鍵在、讀不出來」時把 ledgerKey 設成 true
export function hasState() {
  return control.ledgerKey;
}

export async function ensureBrokenPreserved() {
  control.preserved += 1;
  await Promise.resolve();
  return control.keepBroken;
}

export function setCloudBridge() {}

export function reset() {
  calls.length = 0;
  snapshots.length = 0;
  Object.assign(control, { failSave: false, failSnapshot: false, failDeleteSnapshots: false, broken: false, keepBroken: true, preserved: 0, stale: false, reloadWith: null, loads: 0, ledgerKey: false });
  lastError = "";
}

export function reasons() {
  return calls.map((call) => call.reason);
}

export function lastReason() {
  return calls.length ? calls[calls.length - 1].reason : "";
}
