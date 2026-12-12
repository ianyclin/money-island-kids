// 小小理財島 PWA：雲端記帳的用戶端（notes/cloud-ledger/design.md 第 2.3、2.5、3、4、5 節；批 3）。
//
// 開了雲端記帳的家庭，帳本只存在雲端（cloud-worker 的 Durable Object）。這台裝置按「記一筆」時送一個 op，
// 雲端算完把整份新帳本推回來（state），再回 ack；這台只負責顯示。沒開雲端記帳時，這支模組什麼都不做。
//
// 結構（批 3 的取捨）：
//   - 這支是「葉子」：不 import store.js（store.js 會 import 這支）。store 在載入時用 bindStore() 把 hydrate／getState／
//     setState／prepareReplace 交過來；畫面那一層（app.js）在開機時呼叫 boot()。
//   - 載入時什麼都不做（不讀 localStorage、不掛監聽、不開連線）：模式旗標只有 boot() 會改。
//     selftest 先載入模組、後換上假的 localStorage，所以原本 1067 條本機測試不會誤走雲端。
//   - WebSocket、fetch、重新整理、計時都可以用 configure() 換掉（selftest 的 FakeSocket）。
//
// localStorage 的四把鑰匙（design.md 5.0）：
//   money-island.v1             本機帳本。雲端模式下不讀也不寫，原封不動留著（開雲端前那一份）
//   money-island.v1.cloud       { familyId, deviceId, token, base, role? }：「雲端記帳開著」的唯一判斷。
//                               role：'child'＝孩子裝置（孩子共用的平板）；沒有或 'parent'＝家長裝置。加入時由 claim 寫，之後以 welcome 帶的為準
//   money-island.v1.cloudcache  { familyId, rev, ledger }：最後收到的雲端帳本（不含裝置本機欄位），只在 rev 比較大時覆寫
//   money-island.v1.cloud.device  裝置本機欄位（selectedProfileId、installHintDismissed、lastFileBackupAt）

import { BUILD } from "./build.js";
import { KEY, PRE_CLOUD, deleteSnapshots, takeSnapshot } from "./db.js";
import { stripDeviceFields } from "./ledger-ops.js";
import { coerceLedger, normalize } from "./state.js";
import { CHILD_DEVICE_TEXT, childMayRun } from "./child-device.js";

export const CLOUD_KEY = `${KEY}.cloud`;
export const CACHE_KEY = `${KEY}.cloudcache`;
export const DEVICE_KEY = `${KEY}.cloud.device`;
// 只在 localhost／127.0.0.1 有效的開發用覆寫（正式網域一律忽略）
export const BASE_OVERRIDE_KEY = `${KEY}.cloud.base`;
export const TEST_NOW_KEY = `${KEY}.cloud.testNow`;          // 端對端 E5：hello 帶 testNow（伺服器只在 ALLOW_LOCAL=1 時採用）
export const DROP_AFTER_SEND_KEY = `${KEY}.cloud.dropAfterSend`;   // 端對端 E4：送出下一個 op 之後立刻斷線（用一次就刪）
// 批 4：最後一次連上雲端（收到 welcome）的時間（ISO）。備份提醒在雲端模式下看它：7 天內連上過就不催。
// 不放進 cloud 鑰匙：那一把一寫，別的分頁就會整頁重新整理（storage 事件）
export const SEEN_KEY = `${KEY}.cloud.seen`;
const NOTICE_KEY = "money-island.cloud.notice";               // sessionStorage：重新整理之後要講的那一句

// 雲端位址（批 4 定案）：跟 cloud-worker/wrangler.toml 的 routes、README「雲端位址」同一個
export const DEFAULT_BASE = "https://island-cloud.sanbaofang.com";
export const PROTO = 1;

export const OFFLINE_TEXT = "沒有網路，暫時不能記帳";
const TEXT = {
  ready: "雲端記帳 · 已連線",
  readyChild: "雲端記帳 · 孩子裝置",
  sending: "送出中…",
  saved: "已存到雲端",
  connecting: "正在連上雲端…",
  waiting: "還沒收到雲端回應，正在重試",
  upgrade_required: "app 有新版本，請按更新再記帳",
  auth: "雲端不認得這台裝置了（可能已經被移除），請用配對碼重新加入",
  gone: "雲端記帳已經被刪除，這台改回只存在這台裝置的帳本",
  too_frequent: "連線太頻繁，10 分鐘後再試",
  network: "連不上雲端，請確認網路後再試",
  server: "雲端暫時出了問題，請稍後再試",
  stopped: "雲端記帳已經停止",
  storeMissing: "帳本尚未載入",
};
const STUCK_PREFIX = { gone: "雲端記帳已經被刪除", auth: "這台裝置已經被移出雲端記帳" };
export const GONE_NOTICE ="雲端記帳已經被刪除（可能是另一台裝置按的），這台改回只存在這台裝置的帳本";
export const AUTH_NOTICE = "這台裝置已經被移出雲端記帳（可能是另一台裝置按的），改回只存在這台裝置的帳本；要再加入請用配對碼";
// F8：自己按「刪除雲端資料」的那台（雲端的 fatal gone 可能比 HTTP 回應先到，不能講「可能是另一台裝置按的」）
export const DELETED_NOTICE = "雲端資料已經刪除，這台改回只存在這台裝置的帳本";
// F6：別台換了整份帳本（state 帶 replaced:true）時，這台不論有沒有彈窗都講這句（app.js 顯示久一點）
export const REPLACED_NOTICE = "另一台裝置換了整份帳本（例如還原備份）。換之前的版本已存成快照，在家長區『本機快照』找得到。";
// F7：改回本機帳本時不存快照（IndexedDB 壞了、快照一直存不進去；家長已經先下載了備份檔）
export const FORCE_REVERT_NOTICE = "已經改回本機帳本（這次沒有另存快照）";
export const STOP_SNAPSHOT_FAILED = "沒辦法先把這台原本的帳本另存一份快照，為了安全已經停止，什麼都沒有換；請先到家長區下載一份備份再試";
export const OPEN_SNAPSHOT_FAILED = "沒辦法先把目前的帳本另存一份快照，為了安全已經停止，雲端記帳沒有開啟；請先到家長區下載一份備份再試";

// ---------- 可以換掉的相依（selftest） ----------
const DEFAULT_ENV = {
  createSocket: (url) => new WebSocket(url),
  fetch: (...args) => globalThis.fetch(...args),
  reload: () => location.reload(),
  backoffMs: [1000, 2000, 4000, 8000, 16000, 30000],   // design.md 4.7：1、2、4、8、16、30 秒，上限 30 秒
  jitter: 0.25,
  random: () => Math.random(),
  ackTimeoutMs: 15000,          // 連線開著但 15 秒沒有 ack：改寫「還沒收到雲端回應，正在重試」、主動斷線重連
  helloTimeoutMs: 8000,         // F1：開了連線 8 秒還沒收到 welcome（黑洞：TCP 接了、資料丟了、也不關），丟掉照退讓重連
  offlineDelayMs: 3000,         // 斷線超過 3 秒才切成「沒有網路」
  tooFrequentMs: 10 * 60 * 1000,
  retryDefaultMs: 5000,
  pingTimeoutMs: 5000,          // 回到前景時送 "ping"，5 秒沒有 "pong" 就當連線已經死掉
  heartbeatMs: 60000,           // 批 4：前景時每 60 秒也送一次 "ping"（Wi‑Fi 連著卻上不了網時，瀏覽器不會發 close）
  isVisible: () => { try { return typeof document === "undefined" || !document.hidden; } catch (e) { return true; } },
  savedFlashMs: 3000,
  snapshotDelayMs: 4000,        // 收到新帳本照樣排 IndexedDB 快照（4 秒防抖，跟 db.js 一樣）
  localHost: () => { try { return /^(localhost|127\.0\.0\.1)$/.test(location.hostname); } catch (e) { return false; } },
};
let env = { ...DEFAULT_ENV };
export function configure(overrides = {}) { env = { ...env, ...overrides }; }

// ---------- store 交過來的四支 ----------
let bound = { hydrate: null, getState: () => null, setState: null, prepareReplace: null };
export function bindStore(fns) { bound = { ...bound, ...fns }; }

// ---------- 執行期狀態 ----------
let mode = "local";            // "local" | "cloud"
let conf = null;               // { familyId, deviceId, token, base }
let ws = null;
let authed = false;            // 收到 welcome 之後
let rev = 0;                   // 這個分頁手上的帳本是雲端的第幾版
let receivedAt = 0;            // 最後收到雲端帳本的時間（離線時說「畫面是 HH:MM 的帳本」）
let fatal = "";                // upgrade_required／auth／gone／too_frequent
let stopError = "";            // gone／auth 自動改回本機失敗的原因（維持唯讀，家長區給「改回本機帳本」）
let stopErrorAt = 0;           // F7：自動改回本機失敗的那一刻（之後下載的備份檔才算數）
let selfDeleting = false;      // F8：這台正在送「刪除雲端資料」
let offlineShown = false;
let slow = false;              // 15 秒沒收到 ack，正在重連重送
let attempt = 0;
let lastAckAt = 0;
let inflight = null;           // 正在送的那一個 op：{ opId, type, text, resolve, reject, sent }
const queue = [];              // 還沒送的（一個分頁一次只送一個）
let reconnectTimer = 0, offlineTimer = 0, ackTimer = 0, retryTimer = 0, pingTimer = 0, savedTimer = 0, snapTimer = 0, heartbeatTimer = 0, helloTimer = 0;
let stopping = null;
let listenersInstalled = false;
const statusListeners = new Set();
let onRemoteUpdate = null;
export const hooks = { crashAfterStep4: false };   // selftest：模擬停止流程在第 4、5 步之間當掉

export function isOn() { return mode === "cloud"; }
// 孩子裝置（孩子共用的平板）：能看、能送出申請，不能記帳、不能進家長區。雲端照角色把關，這裡只決定畫面與第二道防線
export function isChildDevice() { return mode === "cloud" && Boolean(conf) && conf.role === "child"; }
const roleOf = (value) => (value === "child" ? "child" : "parent");
export function config() { return conf ? { ...conf } : null; }
export function currentRev() { return rev; }
// 最後一次連上雲端的時間（ISO）；現在連著就是現在。沒開雲端記帳或從沒連上過回 null
export function lastConnectedAt() {
  if (mode !== "cloud") return null;
  if (authed) return new Date().toISOString();
  try { const value = store().getItem(SEEN_KEY); return value && Number.isFinite(Date.parse(value)) ? value : null; } catch (e) { return null; }
}
export function onStatus(fn) { statusListeners.add(fn); return () => statusListeners.delete(fn); }
function emit() {
  for (const fn of [...statusListeners]) { try { fn(statusInfo()); } catch (e) {} }
}

// ---------- localStorage 小工具 ----------
function store() { return globalThis.localStorage; }
function readJson(key) {
  try { const raw = store().getItem(key); return raw ? JSON.parse(raw) : null; } catch (e) { return null; }
}
function writeJson(key, value) {
  try { store().setItem(key, JSON.stringify(value)); return true; } catch (e) { return false; }
}
function remove(key) { try { store().removeItem(key); } catch (e) {} }

export function readConf() {
  const value = readJson(CLOUD_KEY);
  if (!value || typeof value !== "object") return null;
  if (![value.familyId, value.deviceId, value.token].every((item) => typeof item === "string" && item)) return null;
  return value;
}

// 開發用的雲端位址：只在 localhost／127.0.0.1 才看 localStorage 的覆寫
export function baseUrl() {
  if (env.localHost()) {
    try {
      const override = store().getItem(BASE_OVERRIDE_KEY);
      if (override && /^https?:\/\/[^/]+$/.test(override)) return override;
    } catch (e) {}
  }
  return DEFAULT_BASE;
}

// ---------- 裝置本機欄位（design.md 2.5） ----------
const DEVICE_FIELDS = ["selectedProfileId", "installHintDismissed", "lastFileBackupAt"];
export function deviceFields() {
  const value = readJson(DEVICE_KEY);
  return value && typeof value === "object" ? value : {};
}
function deviceFieldsOf(state) {
  const out = {};
  const meta = state && state.meta ? state.meta : {};
  for (const key of DEVICE_FIELDS) if (meta[key] !== undefined) out[key] = meta[key];
  return out;
}
// chooseProfile、關安裝提示、recordFileBackup 在雲端模式只改這一份，不送 op、不 commit
export function setDeviceField(key, value, options = {}) {
  if (!DEVICE_FIELDS.includes(key)) throw new Error(`不是裝置本機欄位：${key}`);
  const next = { ...deviceFields(), [key]: value };
  const ok = writeJson(DEVICE_KEY, next);
  const current = bound.getState();
  if (current) {
    if (!current.meta) current.meta = {};
    current.meta[key] = value;
    if (options.notify && bound.hydrate) bound.hydrate(current);
  }
  return ok;
}
// 雲端帳本疊上這台自己的裝置欄位，才交給 store.hydrate（hydrate 會就地排序，所以給一份新的）
function withDevice(ledger) {
  const copy = structuredClone(ledger);
  if (!copy.meta || typeof copy.meta !== "object") copy.meta = {};
  const mine = deviceFields();
  for (const key of DEVICE_FIELDS) if (mine[key] !== undefined) copy.meta[key] = mine[key];
  return copy;
}

// ---------- 快取 ----------
function cachedRev() {
  const cache = readJson(CACHE_KEY);
  return cache && conf && cache.familyId === conf.familyId && Number.isInteger(cache.rev) ? cache.rev : -1;
}
// 只在收到的 rev 比較大時覆寫（同一台開兩個分頁，兩邊都會寫；舊的不能蓋掉新的）
function writeCache(nextRev, ledger) {
  if (nextRev <= cachedRev()) return false;
  return writeJson(CACHE_KEY, { familyId: conf.familyId, rev: nextRev, ledger });
}

// v35：孩子裝置不排快照（全家帳本不留在孩子共用的平板上；排了之後才變成孩子裝置的，到時也不寫）
function scheduleSnapshot(state, reason) {
  clearTimeout(snapTimer);
  if (isChildDevice()) return;
  snapTimer = setTimeout(() => { if (!isChildDevice()) takeSnapshot(state, reason).catch(() => {}); }, env.snapshotDelayMs);
}

// 收到雲端帳本（welcome 或 state）。rev 沒有比較大就不理：不覆寫快取、不重繪
function applyLedger(nextRev, ledger, reason) {
  if (!Number.isInteger(nextRev) || !ledger || typeof ledger !== "object") return false;
  if (nextRev <= rev && bound.getState()) return false;
  rev = nextRev;
  receivedAt = Date.now();
  writeCache(nextRev, ledger);
  const merged = withDevice(ledger);
  if (bound.hydrate) bound.hydrate(merged);
  scheduleSnapshot(merged, reason || "雲端帳本");
  return true;
}

// ---------- 開機（app.js） ----------
// 有 cloud 鑰匙：雲端模式，先用快取顯示，接著連線。沒有：本機模式，順手清掉停止到一半留下的快取與裝置欄位（5.0）
export function boot(options = {}) {
  onRemoteUpdate = typeof options.onRemoteUpdate === "function" ? options.onRemoteUpdate : null;
  installListeners();
  const found = readConf();
  if (!found) {
    mode = "local";
    conf = null;
    if (readJson(CLOUD_KEY) === null) { remove(CACHE_KEY); remove(DEVICE_KEY); remove(SEEN_KEY); }
    return false;
  }
  mode = "cloud";
  conf = found;
  rev = 0;
  let shown = false;
  const cache = readJson(CACHE_KEY);
  if (cache && cache.familyId === conf.familyId && cache.ledger && typeof cache.ledger === "object") {
    let ledger = null;
    try { ledger = coerceLedger(structuredClone(cache.ledger)); } catch (e) { ledger = null; }
    if (ledger) {
      rev = Number.isInteger(cache.rev) && cache.rev > 0 ? cache.rev : 0;   // 第 0 版＝剛開啟、還沒跟雲端對過：hello 不帶 since
      receivedAt = Date.now();
      if (bound.hydrate) bound.hydrate(withDevice(ledger));
      shown = true;
    }
  }
  // 沒有快取（剛用配對碼加入）：畫面先空著，等 welcome 帶整份帳本來
  if (!shown && bound.hydrate) bound.hydrate(null);
  connect();
  return true;
}

function installListeners() {
  if (listenersInstalled || typeof addEventListener !== "function") return;
  listenersInstalled = true;
  // 另一個分頁切換了模式（開啟、加入、停止、刪除）：整頁重新整理（5.0）。key＝null 是整個 localStorage 被清掉
  // 本機模式只理 cloud 鑰匙（別的分頁開啟或加入了）；整個被清掉（key＝null）在本機模式照 main 走 reloadFromOtherTab，不整頁重新整理
  addEventListener("storage", (event) => {
    if (event.key !== CLOUD_KEY && event.key !== null) return;
    if (event.key === null && mode !== "cloud") return;
    try { if (event.storageArea && event.storageArea !== store()) return; } catch (e) {}
    env.reload();
  });
  addEventListener("online", () => { if (mode === "cloud") reconnectNow(); });
  addEventListener("offline", () => {
    if (mode !== "cloud") return;
    offlineShown = true;      // 系統已經說沒網路：不必等 3 秒
    dropSocket();
    emit();
  });
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.hidden || mode !== "cloud") return;
      if (!ws || !authed) { reconnectNow(); return; }   // F1：沒連線或握手還沒過，都立刻重開
      checkAlive();
    });
  }
}

// ---------- 連線 ----------
function wsUrl() {
  const base = (conf && conf.base) || baseUrl();
  return `${base.replace(/^http/, "ws")}/v1/families/${encodeURIComponent(conf.familyId)}/ws`;
}

function helloMessage() {
  const hello = { t: "hello", proto: PROTO, build: BUILD, token: conf.token, deviceId: conf.deviceId };
  if (rev > 0) hello.since = rev;
  if (env.localHost()) {
    try { const testNow = store().getItem(TEST_NOW_KEY); if (testNow) hello.testNow = testNow; } catch (e) {}
  }
  return hello;
}

export function connect() {
  if (mode !== "cloud" || ws || fatal || stopping) return;
  clearTimeout(reconnectTimer);
  let socket;
  try { socket = env.createSocket(wsUrl()); } catch (error) { onDisconnected(); return; }
  ws = socket;
  authed = false;
  socket.onopen = () => {
    if (ws !== socket) return;
    try { socket.send(JSON.stringify(helloMessage())); } catch (e) {}
  };
  socket.onmessage = (event) => {
    if (ws !== socket) return;
    onMessage(typeof event.data === "string" ? event.data : "");
  };
  socket.onclose = () => {
    if (ws !== socket) return;
    ws = null;
    onDisconnected();
  };
  socket.onerror = () => {};    // 接著一定有 close
  // F1：從開連線算起（不是 onopen：黑洞時 101 永遠不會回來，onopen 不會發生）。到時還沒 welcome 就丟掉，照退讓重連
  clearTimeout(helloTimer);
  helloTimer = setTimeout(() => { helloTimer = 0; if (ws === socket && !authed) dropSocket(4000); }, env.helloTimeoutMs);
  if (!offlineShown) startOfflineTimer();
  emit();
}

function startOfflineTimer() {
  clearTimeout(offlineTimer);
  offlineTimer = setTimeout(() => { if (!authed && mode === "cloud") { offlineShown = true; emit(); } }, env.offlineDelayMs);
}

// 主動斷線（15 秒沒 ack、ping 沒回、系統說離線）：先把 ws 拿掉，舊連線之後的 close 事件就不會再進來，這裡直接走斷線那條路
function dropSocket(code = 1000) {
  const socket = ws;
  ws = null;
  if (socket) { try { socket.close(code); } catch (e) {} }
  onDisconnected();
}

function onDisconnected() {
  authed = false;
  clearTimeout(helloTimer);
  clearTimeout(ackTimer);
  stopPing();
  clearTimeout(heartbeatTimer);
  clearTimeout(retryTimer);
  if (inflight) inflight.sent = false;
  if (mode !== "cloud" || fatal || stopping) { emit(); return; }
  if (!offlineShown) startOfflineTimer();
  scheduleReconnect();
  emit();
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  const steps = env.backoffMs;
  const base = steps[Math.min(attempt, steps.length - 1)];
  attempt += 1;
  const delay = Math.round(base * (1 + env.jitter * env.random()));
  reconnectTimer = setTimeout(() => { reconnectTimer = 0; connect(); }, delay);
}

// online、回到前景：不等退讓，立刻重連。
// F1：手上有一條連線但還沒驗證（握手卡在黑洞裡，瀏覽器不會發 close）也不能直接回：丟掉它再開新的
function reconnectNow() {
  if (mode !== "cloud" || fatal || stopping) return;
  if (ws && authed) return;
  if (ws) dropSocket(4000);
  clearTimeout(reconnectTimer);
  attempt = 0;
  connect();
}

// 回到前景時連線可能已經死了（iOS 背景會斷），瀏覽器卻還沒發 close：送 "ping"，伺服器的執行環境會直接回 "pong"
// 批 4：已經有一個 ping 在等 pong 就不再送、也不重設計時（心跳與回到前景都會叫這支；重設的話等不到逾時就永遠不會斷）
function checkAlive() {
  const socket = ws;
  if (pingTimer) return;
  try { socket.send("ping"); } catch (e) { dropSocket(4000); return; }
  pingTimer = setTimeout(() => { pingTimer = 0; if (ws === socket) dropSocket(4000); }, env.pingTimeoutMs);
}
function stopPing() { clearTimeout(pingTimer); pingTimer = 0; }

// 批 4 心跳：連上之後每 heartbeatMs 送一次 "ping"（5 秒沒 "pong" 就主動斷線重連，狀態才不會一直寫「已連線」）。
// 背景（document.hidden）時不送：iOS 背景本來就會斷，回到前景由 visibilitychange 立刻檢查一次
function scheduleHeartbeat() {
  clearTimeout(heartbeatTimer);
  heartbeatTimer = setTimeout(() => {
    heartbeatTimer = 0;
    if (mode !== "cloud" || !authed || !ws) return;
    if (env.isVisible()) checkAlive();
    scheduleHeartbeat();
  }, env.heartbeatMs);
}

// ---------- 收訊息（協定對照：README「WebSocket 訊息」） ----------
function onMessage(text) {
  if (text === "pong") { stopPing(); return; }
  let msg;
  try { msg = JSON.parse(text); } catch (e) { return; }
  if (!msg || typeof msg !== "object") return;
  if (msg.t === "welcome") return onWelcome(msg);
  if (msg.t === "state") return onState(msg);
  if (msg.t === "ack") return onAck(msg);
  if (msg.t === "fatal") return onFatal(msg);
}

function onWelcome(msg) {
  authed = true;
  clearTimeout(helloTimer);
  attempt = 0;
  offlineShown = false;
  clearTimeout(offlineTimer);
  try { store().setItem(SEEN_KEY, new Date().toISOString()); } catch (e) {}
  scheduleHeartbeat();
  // 角色以 welcome 為準（舊版雲端不帶 role：保留原本記的）。只在真的不一樣時才寫 cloud 鑰匙——那一把一寫，別的分頁就會整頁重新整理；
  // 家長裝置的 cloud 鑰匙沒有 role 欄位＝parent，不算不一樣
  let roleChanged = false;
  if ((msg.role === "parent" || msg.role === "child") && conf && roleOf(conf.role) !== msg.role) {
    conf = { ...conf, role: msg.role };
    writeJson(CLOUD_KEY, conf);
    roleChanged = true;
  }
  const applied = msg.ledger ? applyLedger(msg.rev, msg.ledger, "雲端帳本") : false;
  if (!msg.ledger && Number.isInteger(msg.rev) && msg.rev !== rev) sendRaw(JSON.stringify({ t: "resync" }));   // 照理不會：since 對不上卻沒帶帳本
  // 角色變了、帳本卻沒換（since 對上了）：照樣通知畫面整頁重繪（記一筆、家長區入口跟著角色出現或消失）
  if (roleChanged && !applied && bound.hydrate && bound.getState()) bound.hydrate(bound.getState());
  emit();
  pump();
}

// 別台送的推送：換帳本「之前」先問畫面（彈窗還開著嗎），換完再呼叫它回傳的函式（hydrate 會觸發重繪、先把彈窗關掉再補開）
// 別台換了整份帳本（design.md 5.5「每台各自留著換之前的那份」）：一般推送的快照有 4 秒防抖，推送一直來的話換之前那份
// 可能從來沒寫進 IndexedDB，所以這裡立刻把手上這份存成「還原前」（送出的那台已經由 store.prepareReplace 存過）。
// 批 4：看伺服器在 replaceLedger 那一版 state 帶的 replaced:true，不看 reason 的中文字（reason 是送出那台給的，改一個字就認不得）
function onState(msg) {
  const fromOther = conf && msg.by !== conf.deviceId;
  const current = bound.getState();
  if (fromOther && current && msg.replaced === true && Number.isInteger(msg.rev) && msg.rev > rev && !isChildDevice()) {   // v35：孩子裝置不存快照
    takeSnapshot(current, "還原前（另一台換了整份帳本）", { preRestore: true }).catch(() => {});
  }
  let after = null;
  if (fromOther && onRemoteUpdate) { try { after = onRemoteUpdate(msg); } catch (e) { after = null; } }
  const changed = applyLedger(msg.rev, msg.ledger, msg.reason);
  if (changed && typeof after === "function") { try { after(); } catch (e) {} }
}

function onAck(msg) {
  if (!inflight || msg.opId !== inflight.opId) return;
  clearTimeout(ackTimer);
  const op = inflight;
  if (msg.ok) {
    // 同一條連線上 state 一定在 ack 之前；萬一 rev 比手上的新（漏了推送），要一份整的
    if (Number.isInteger(msg.rev) && msg.rev > rev) sendRaw(JSON.stringify({ t: "resync" }));
    lastAckAt = Date.now();
    clearTimeout(savedTimer);
    savedTimer = setTimeout(emit, env.savedFlashMs + 10);
    finish(op, null, msg.result === undefined ? null : msg.result);
    return;
  }
  if (msg.retryable && Number.isFinite(msg.retryAfter)) {
    // 太快（每分鐘 60／每小時 600／每家每天 3,000）或家庭刪除中：等 retryAfter 秒，再用同一個 opId 送；這段時間照「送出中」
    op.sent = false;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => { if (inflight === op && authed) sendInflight(); }, Math.max(0, msg.retryAfter) * 1000);
    emit();
    return;
  }
  // 業務錯誤（原文中文）與「雲端暫時存不進去」（retryable 沒有 retryAfter：伺服器沒有記下這個 opId，家長再按一次就是新的一筆，不會重複）
  finish(op, new Error(typeof msg.error === "string" && msg.error ? msg.error : TEXT.server));
}

function onFatal(msg) {
  const code = String(msg.code || "");
  fatal = code || "auth";
  authed = false;
  clearTimeout(reconnectTimer);
  clearTimeout(helloTimer);
  clearTimeout(ackTimer);
  clearTimeout(heartbeatTimer);
  stopPing();
  const socket = ws;
  ws = null;
  if (socket) { try { socket.close(1000); } catch (e) {} }
  if (code === "too_frequent") {
    rejectAll(new Error(TEXT.too_frequent));
    reconnectTimer = setTimeout(() => { fatal = ""; attempt = 0; emit(); connect(); }, env.tooFrequentMs);
    emit();
    return;
  }
  if (code === "gone" || code === "auth") {
    // v35：雲端在 fatal 裡附了這台的角色（撤銷時還查得到的話）就以它為準——v30 領走孩子碼、role 從沒寫回 cloud 鑰匙就被移除的那台，
    // 才會走孩子裝置的離開流程。只改記憶體（接著就要清 cloud 鑰匙了）；沒附就照 cloud 鑰匙記的（最後一次 welcome 已經寫回去）
    if (conf && (msg.role === "child" || msg.role === "parent")) conf = { ...conf, role: msg.role };
    // F8：刪除是這台自己按的（HTTP 還沒回來、雲端的 gone 先到）就講自己的那句
    // 孩子裝置（被移除或家庭被刪除）：不改回本機帳本，講 CHILD_REMOVED_NOTICE（leaveAsChild）
    const notice = isChildDevice() ? CHILD_REMOVED_NOTICE : code === "gone" ? (selfDeleting ? DELETED_NOTICE : GONE_NOTICE) : AUTH_NOTICE;
    rejectAll(new Error(notice));
    emit();
    // design.md 5.4 第 3 步：自動試一次停止流程（不用操作碼：雲端已經不認這台了，沒有東西可以保護）
    void stopCloud({ auto: true, notice }).catch((error) => {
      stopError = error && error.message ? error.message : String(error);
      stopErrorAt = Date.now();
      emit();
    });
    return;
  }
  rejectAll(new Error(TEXT[code] || TEXT.upgrade_required));
  emit();
}

// ---------- 送 op ----------
function sendRaw(text) {
  if (!ws) return false;
  try { ws.send(text); return true; } catch (e) { return false; }
}

function sendInflight() {
  const op = inflight;
  if (!op || !authed || !ws) return;
  if (!sendRaw(op.text)) return;
  op.sent = true;
  clearTimeout(ackTimer);
  ackTimer = setTimeout(() => {
    if (inflight !== op) return;
    slow = true;
    emit();
    dropSocket(4000);          // 主動斷線重連；welcome 之後用原來的 opId 補送
  }, env.ackTimeoutMs);
  // 端對端 E4：送出之後立刻斷線（op 已經在線上，雲端照樣會套用；重連後同一個 opId 重送要拿到存起來的結果）
  if (env.localHost()) {
    let drop = null;
    try { drop = store().getItem(DROP_AFTER_SEND_KEY); } catch (e) {}
    if (drop) { remove(DROP_AFTER_SEND_KEY); dropSocket(4000); }
  }
  emit();
}

function pump() {
  if (!authed || !ws) return;
  if (inflight) { if (!inflight.sent) sendInflight(); return; }
  const next = queue.shift();
  if (!next) { emit(); return; }
  inflight = next;
  sendInflight();
}

function finish(op, error, result) {
  if (inflight === op) inflight = null;
  slow = false;
  clearTimeout(retryTimer);
  if (error) op.reject(error); else op.resolve(result);
  emit();
  pump();
}

function rejectAll(error) {
  const all = [inflight, ...queue.splice(0)].filter(Boolean);
  inflight = null;
  slow = false;
  for (const op of all) { try { op.reject(error); } catch (e) {} }
}

// 寫入之前的最後一道防線（design.md 6.1）：狀態不是 ready 一律丟，不會記在本機
export function assertReady() {
  if (mode !== "cloud") return;
  if (stopError || fatal) throw new Error(TEXT[fatal] || OFFLINE_TEXT);
  if (!authed) throw new Error(OFFLINE_TEXT);
}

// op 訊息一定以 {"t":"op","opId":"…" 開頭（伺服器在訊息太大或太深時只從開頭取 opId，README「WebSocket 訊息」）
export function opMessage(opId, type, input) {
  return JSON.stringify({ t: "op", opId, type, input });
}

function newOpId() {
  return globalThis.crypto && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

// 送一個 op，等 ack。成功回伺服器的 result；業務錯誤包成 new Error(中文原文) 丟出（現有的 catch 全部照用）。
// 一個分頁一次只送一個：前一個還沒回來時排隊（畫面在送出中會把其他寫入按鈕也停用，實際上不太會排）
// 孩子裝置（第二道防線）：白名單以外的一律不送，直接丟雲端那一句（雲端本來就會擋，這裡是不讓它出門）
export function send(type, input = {}) {
  if (isChildDevice() && !childMayRun(type, input)) return Promise.reject(new Error(CHILD_DEVICE_TEXT));
  try { assertReady(); } catch (error) { return Promise.reject(error); }
  return new Promise((resolve, reject) => {
    const opId = newOpId();
    queue.push({ opId, type, text: opMessage(opId, type, input), resolve, reject, sent: false });
    pump();
  });
}

// 換整份帳本（還原備份檔、還原本機快照）：design.md 5.5。先在這台存一份「還原前」快照（store.prepareReplace），再送 replaceLedger
export async function replaceLedger(next, reason) {
  if (isChildDevice()) throw new Error(CHILD_DEVICE_TEXT);   // 換之前的快照也不存：孩子裝置根本不准換
  assertReady();
  if (bound.prepareReplace) await bound.prepareReplace();
  const ledger = stripDeviceFields(next);
  return send("replaceLedger", { ledger, reason });
}

// ---------- 畫面用的狀態（design.md 6.3） ----------
function clock(ms) {
  try {
    return new Intl.DateTimeFormat("zh-TW", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Taipei" }).format(new Date(ms));
  } catch (e) { return ""; }
}

// { key, text, held（[data-writes] 要不要停用）, offline（要不要顯示「沒有網路，暫時不能記帳」那一行）, tone,
//   stuck（批 4：雲端不能用了、自動改回本機也沒成功——家長區給「改回本機帳本」）, update（批 4：狀態列附「更新」鈕） }
export function statusInfo() {
  if (mode !== "cloud") return null;
  // 批 4：TEXT.gone 那句說「這台改回只存在這台裝置的帳本」，接「還沒改回」會自相矛盾；改回沒成功時只講雲端那邊發生了什麼
  if (stopError) return { key: fatal || "stop", text: `${STUCK_PREFIX[fatal] || TEXT[fatal] || ""}${STUCK_PREFIX[fatal] || TEXT[fatal] ? "；" : ""}這台還沒改回本機帳本：${stopError}`, held: true, offline: false, tone: "error", stuck: true };
  if (fatal) return { key: fatal, text: TEXT[fatal] || TEXT.upgrade_required, held: true, offline: false, tone: "error", update: fatal === "upgrade_required" || !TEXT[fatal] };
  if (!authed) {
    if (slow) return { key: "waiting", text: TEXT.waiting, held: true, offline: false, tone: "waiting" };
    if (offlineShown) {
      const at = receivedAt ? `（畫面是 ${clock(receivedAt)} 的帳本）` : "";
      return { key: "offline", text: `${OFFLINE_TEXT}${at}`, held: true, offline: true, tone: "waiting" };
    }
    return { key: "connecting", text: TEXT.connecting, held: true, offline: false, tone: "waiting" };
  }
  if (inflight || queue.length) return { key: slow ? "waiting" : "sending", text: slow ? TEXT.waiting : TEXT.sending, held: true, offline: false, tone: "waiting" };
  if (lastAckAt && Date.now() - lastAckAt < env.savedFlashMs) return { key: "saved", text: TEXT.saved, held: false, offline: false, tone: "success" };
  return { key: "ready", text: isChildDevice() ? TEXT.readyChild : TEXT.ready, held: false, offline: false, tone: "success" };
}

export function hasLedger() { return rev > 0 && Boolean(bound.getState()); }
// F5：還有 op 在送出中或排隊（雲端可能已經記了、ack 還沒回來）。家長區的「停止雲端記帳」要等它完成。
// 不看 statusInfo 的 key：沒網路時 key 是 offline，但送出中的那一筆還在
export function hasPending() { return mode === "cloud" && (Boolean(inflight) || queue.length > 0); }

// ---------- HTTP（開啟、配對、加入、裝置清單、移除、刪除） ----------
async function http(method, path, { body, token, headers = {}, base } = {}) {
  const url = `${base || (conf && conf.base) || baseUrl()}${path}`;
  const init = { method, headers: { ...headers } };
  if (body !== undefined) { init.headers["Content-Type"] = "application/json"; init.body = JSON.stringify(body); }
  if (token) init.headers.Authorization = `Bearer ${token}`;
  let res;
  try { res = await env.fetch(url, init); } catch (error) { throw new Error(TEXT.network); }
  let data = null;
  try { data = await res.json(); } catch (e) { data = null; }
  if (!res.ok) {
    const error = new Error((data && typeof data.message === "string" && data.message) || TEXT.server);
    error.code = data && data.error;
    error.status = res.status;
    throw error;
  }
  return data || {};
}

function setNotice(text) { try { sessionStorage.setItem(NOTICE_KEY, text); } catch (e) {} }
// 重新整理之後 app.js 拿這句吐司（開啟、加入、停止、被刪除）
export function takeNotice() {
  try { const text = sessionStorage.getItem(NOTICE_KEY); if (text) sessionStorage.removeItem(NOTICE_KEY); return text || ""; } catch (e) { return ""; }
}

function cleanLabel(label) { return String(label || "").trim().slice(0, 40); }

// 5.1 開啟雲端記帳：快照（pre-cloud）→ POST /v1/families（開通碼放標頭）→ 依序寫 cloud.device、cloudcache、最後才寫 cloud（切換點）→ 重新整理
export async function openCloud({ openCode, label } = {}) {
  if (mode === "cloud") throw new Error("這台已經開著雲端記帳了");
  const state = bound.getState();
  if (!state) throw new Error(TEXT.storeMissing);
  const code = String(openCode || "").trim();
  if (!code) throw new Error("請輸入開通碼");
  const saved = await takeSnapshot(state, "開啟雲端記帳前", { preCloud: true }).catch(() => false);
  if (!saved) throw new Error(OPEN_SNAPSHOT_FAILED);
  const ledger = stripDeviceFields(normalize(structuredClone(state)));
  const base = baseUrl();
  const out = await http("POST", "/v1/families", { base, body: { ledger, label: cleanLabel(label) }, headers: { "X-Open-Code": encodeURIComponent(code) } });
  if (!out.familyId || !out.deviceId || !out.token) throw new Error(TEXT.server);
  writeJson(DEVICE_KEY, deviceFieldsOf(state));
  // 快取先記成第 0 版：重新整理後 hello 不帶 since，伺服器回整份第 1 版（正規化過的那一份），兩邊逐字相同
  writeJson(CACHE_KEY, { familyId: out.familyId, rev: 0, ledger });
  if (!writeJson(CLOUD_KEY, { familyId: out.familyId, deviceId: out.deviceId, token: out.token, base })) {
    throw new Error("這台裝置存不進雲端設定（可能容量滿了），雲端記帳沒有開啟");
  }
  setNotice("雲端記帳已經開啟；其他裝置用配對碼加入");
  env.reload();
  return out;
}

// 5.2 已開啟的那台要一組配對碼（6 位數、10 分鐘）。role＝新的那台用什麼角色加入：'parent'（家長裝置）｜'child'（孩子裝置）。
// 雲端還是上一版（不認得 role，回應不帶 role）時，要孩子碼會拿到一組「家長碼」：這種情況不把碼交出去，改講一句（碼 10 分鐘後自己過期）
export const CHILD_PAIR_UNSUPPORTED = "雲端服務還沒更新，暫時不能加入孩子裝置；請稍後再試";
export async function createPairCode({ role = "parent" } = {}) {
  if (mode !== "cloud" || !conf) throw new Error("這台還沒開雲端記帳");
  const wanted = roleOf(role);
  const out = await http("POST", "/v1/pair", { token: conf.token, body: { familyId: conf.familyId, role: wanted } });
  if (wanted === "child" && out.role !== "child") throw new Error(CHILD_PAIR_UNSUPPORTED);
  return { ...out, role: wanted };
}

// 5.2 新的那台用配對碼加入，分兩步（第一次使用頁要先知道角色，才決定要不要先設家長操作碼）：
//   claimCode   送出配對碼、拿到這台的 token 與角色；什麼都不寫（碼已經用掉了，這台在雲端已經登記）
//   finishJoin  寫 cloud.device、清快取、最後寫 cloud 鑰匙（切換點，連同角色）→ 重新整理
// 這台原本的帳本（KEY）不動，停止時才搬進 pre-cloud 快照（5.3 第 2 步）。
// 雲端是上一版（claim 不回 role）：當成家長裝置（那一版只有家長裝置）
export async function claimCode({ code, label } = {}) {
  if (mode === "cloud") throw new Error("這台已經開著雲端記帳了");
  const digits = String(code || "").replace(/\s+/g, "");
  if (!/^\d{6}$/.test(digits)) throw new Error("配對碼是 6 位數字");
  const base = baseUrl();
  const out = await http("POST", "/v1/pair/claim", { base, body: { code: digits, label: cleanLabel(label) } });
  if (!out.familyId || !out.deviceId || !out.token) throw new Error(TEXT.server);
  return { familyId: out.familyId, deviceId: out.deviceId, token: out.token, base, role: roleOf(out.role) };
}

export function finishJoin(claimed) {
  if (mode === "cloud") throw new Error("這台已經開著雲端記帳了");
  if (!claimed || !claimed.familyId || !claimed.deviceId || !claimed.token) throw new Error(TEXT.server);
  writeJson(DEVICE_KEY, deviceFieldsOf(bound.getState()));
  remove(CACHE_KEY);
  // joinedAt（v35）：孩子裝置離開時只清這個時間之後的快照（leaveAsChild）
  const next = { familyId: claimed.familyId, deviceId: claimed.deviceId, token: claimed.token, base: claimed.base || baseUrl(), role: roleOf(claimed.role), joinedAt: new Date().toISOString() };
  if (!writeJson(CLOUD_KEY, next)) {
    throw new Error("這台裝置存不進雲端設定（可能容量滿了），沒有加入");
  }
  setNotice("已經加入家人的雲端帳本");
  env.reload();
  return claimed;
}

// 2026-12 孩子裝置驗收：第一次使用頁第二步（家長碼、要設操作碼）按「取消」：把剛領到的這台在雲端撤銷（token 還在記憶體，cloud 鑰匙還沒寫）。
// 雲端回 401（已經不認這台，例如家長先移除了）或 404（家庭已經刪了）也算取消好了；其他錯誤（沒網路、雲端出錯）丟出去，由畫面講、讓家長再按一次
export async function cancelClaim(claimed) {
  if (!claimed || !claimed.familyId || !claimed.token) return true;
  try {
    await http("DELETE", "/v1/devices/self", { base: claimed.base || baseUrl(), token: claimed.token, body: { familyId: claimed.familyId } });
  } catch (error) {
    if (error && (error.status === 401 || error.status === 404)) return true;
    throw error;
  }
  return true;
}

// 家長區「用配對碼加入」：這台已經有操作碼，不分兩步
export async function joinWithCode({ code, label } = {}) {
  return finishJoin(await claimCode({ code, label }));
}

export async function listDevices() {
  if (mode !== "cloud" || !conf) throw new Error("這台還沒開雲端記帳");
  const out = await http("GET", `/v1/families/${encodeURIComponent(conf.familyId)}/devices`, { token: conf.token });
  return Array.isArray(out.devices) ? out.devices : [];
}

// 9.4 Q7：移除某一台（那台立刻收到 fatal auth、自己改回本機）
export async function removeDevice(deviceId) {
  if (mode !== "cloud" || !conf) throw new Error("這台還沒開雲端記帳");
  return http("DELETE", `/v1/families/${encodeURIComponent(conf.familyId)}/devices/${encodeURIComponent(deviceId)}`, { token: conf.token });
}

// 5.4 刪除雲端資料。成功後雲端也會對每條連線送 fatal gone；這台不等它，直接走自動停止（stopCloud 重複呼叫只跑一次）
export async function deleteCloud() {
  if (mode !== "cloud" || !conf) throw new Error("這台還沒開雲端記帳");
  selfDeleting = true;          // F8：雲端的 fatal gone 可能比 HTTP 回應先到（onFatal 看這個旗標選那句話）
  try {
    await http("DELETE", `/v1/families/${encodeURIComponent(conf.familyId)}`, { token: conf.token });
  } catch (error) {
    selfDeleting = false;
    throw error;
  }
  fatal = "gone";
  return stopCloud({ auto: true, notice: DELETED_NOTICE });
}

// 5.3 停止雲端記帳（只有這一台）。順序不能換：
//   2. 先把 KEY 的原文（開雲端前那一份，雲端模式期間沒動過）存成 pre-cloud 快照；存不進去整個停，什麼都不換
//   3. 在記憶體裡切回本機模式、關連線（cloud 鑰匙這時還沒刪）
//   4. 最後收到的雲端帳本（已疊上裝置欄位）用 store.setState 寫進 KEY；存不進去就改回雲端模式、重新連線、丟錯
//   5. 依序刪 cloud（切換點）、cloud.device、cloudcache；盡力撤銷自己（auto＝雲端已經不認這台了，不用撤）
// 中途當掉：見 design.md 5.3 的表（第 4 步寫完、第 5 步之前當掉，下次開機還是雲端模式，KEY 已經是雲端帳本）
export function stopCloud(options = {}) {
  if (stopping) return stopping;
  // 孩子裝置不能自己離開（雲端也不准它撤銷自己）：要家長在家長裝置把它移除；移除後雲端送 fatal auth，走 auto 這條改回本機
  if (isChildDevice() && !options.auto) return Promise.reject(new Error(CHILD_DEVICE_TEXT));
  // F7：「不存快照，直接改回本機」只在卡住（自動改回本機時快照存不進去）而且家長之後下載過備份檔時才准
  if (options.skipSnapshot && !forceRevertOffered()) return Promise.reject(new Error("要先下載一份備份檔，才能不存快照直接改回本機"));
  stopping = runStop(options).finally(() => { stopping = null; });
  return stopping;
}

// F7：卡住的原因是快照存不進去（多半是瀏覽器的 IndexedDB 壞了），而且卡住之後家長下載過備份檔（裝置欄位 lastFileBackupAt）
export function forceRevertOffered() {
  if (mode !== "cloud" || stopError !== STOP_SNAPSHOT_FAILED || !stopErrorAt) return false;
  const at = Date.parse(deviceFields().lastFileBackupAt || "");
  return Number.isFinite(at) && at >= stopErrorAt;
}

async function runStop({ auto = false, notice, skipSnapshot = false } = {}) {
  if (mode !== "cloud") return false;
  if (isChildDevice()) return leaveAsChild();
  let raw = null;
  try { raw = store().getItem(KEY); } catch (e) { raw = null; }
  if (raw !== null && !skipSnapshot) {   // F7：skipSnapshot＝只略過這一步（第 2 步），其餘照 5.3 的順序
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch (e) { parsed = null; }
    const saved = await takeSnapshot(parsed, "停止雲端記帳前，這台原本的帳本", { preCloud: true, raw }).catch(() => false);
    if (!saved) throw new Error(STOP_SNAPSHOT_FAILED);
  }
  const keepConf = conf;
  const current = bound.getState();
  mode = "local";
  clearTimeout(reconnectTimer);
  clearTimeout(offlineTimer);
  clearTimeout(retryTimer);
  clearTimeout(helloTimer);
  const socket = ws;
  ws = null;
  authed = false;
  if (socket) { try { socket.close(1000); } catch (e) {} }
  clearTimeout(heartbeatTimer);
  stopPing();
  rejectAll(new Error(TEXT.stopped));
  if (current) {
    try {
      bound.setState(withDevice(stripDeviceFields(current)), "停止雲端記帳");
    } catch (error) {
      mode = "cloud";
      conf = keepConf;
      stopping = null;      // 已經不在停止中了（connect 會擋停止中的重連）
      if (!auto) { fatal = ""; attempt = 0; connect(); }
      emit();
      throw error;
    }
  }
  if (hooks.crashAfterStep4) throw new Error("（測試）第 4、5 步之間當掉");
  remove(CLOUD_KEY);
  remove(DEVICE_KEY);
  remove(CACHE_KEY);
  remove(SEEN_KEY);
  if (!auto && keepConf) {
    try { await http("DELETE", "/v1/devices/self", { base: keepConf.base, token: keepConf.token, body: { familyId: keepConf.familyId } }); } catch (e) { /* 失敗也無妨 */ }
  }
  conf = null;
  stopError = "";
  stopErrorAt = 0;
  setNotice(notice || "這台已經停止雲端記帳，改回只存在這台裝置的帳本；其他裝置照常用雲端記帳");
  emit();
  env.reload();
  return true;
}

// 2026-12 孩子裝置驗收：孩子裝置被家長移除（fatal auth）或家庭被刪除（fatal gone）時，不把雲端帳本留成這台的本機帳本。
// 只清這台的雲端鑰匙（cloud、cloud.device、cloudcache、cloud.seen），本機帳本鑰匙（KEY）一個字都不寫：
//   - 加入前這台沒有自己的帳本（KEY 不存在）：重新整理後回第一次使用頁；
//   - 加入前這台有自己的帳本：KEY 在雲端模式期間沒動過（finishJoin 不寫它），重新整理後就是那一份（不是雲端那份）。
// 不存快照、不呼叫 store.setState，沒有會失敗的步驟，所以孩子裝置不會卡在「需要處理」（stuck）。家長裝置照原本的 runStop
export const CHILD_REMOVED_NOTICE = "這台已經從雲端記帳移除。要再加入，請爸媽給新的配對碼。";
// v35：也清掉這台由雲端帳本產生的快照（舊版孩子裝置收到推送就排一份）：pre-cloud 以外、加入（cloud 鑰匙的 joinedAt）之後的；
// 分不出來（v35 以前加入，沒有 joinedAt）就清全部 pre-cloud 以外的。刪不掉（資料庫壞了）或超過 3 秒也照樣離開，不卡住
const CHILD_SNAPSHOT_DELETE_MS = 3000;
async function leaveAsChild() {
  const joinedAtMs = conf ? Date.parse(conf.joinedAt || "") : NaN;
  mode = "local";
  for (const timer of [reconnectTimer, offlineTimer, retryTimer, helloTimer, ackTimer, heartbeatTimer, snapTimer, savedTimer]) clearTimeout(timer);
  const socket = ws;
  ws = null;
  authed = false;
  if (socket) { try { socket.close(1000); } catch (e) {} }
  stopPing();
  rejectAll(new Error(TEXT.stopped));
  remove(CLOUD_KEY);
  remove(DEVICE_KEY);
  remove(CACHE_KEY);
  remove(SEEN_KEY);
  conf = null;
  stopError = "";
  stopErrorAt = 0;
  emit();
  const fromCloud = (rec) => rec.kind !== PRE_CLOUD && (!Number.isFinite(joinedAtMs) || Number(rec.ts) >= joinedAtMs);
  try {
    await Promise.race([deleteSnapshots(fromCloud), new Promise((resolve) => setTimeout(resolve, CHILD_SNAPSHOT_DELETE_MS))]);
  } catch (e) { /* 刪不掉也照樣離開 */ }
  setNotice(CHILD_REMOVED_NOTICE);
  env.reload();
  return true;
}

// ---------- selftest ----------
export function _resetForTest() {
  for (const timer of [reconnectTimer, offlineTimer, ackTimer, retryTimer, pingTimer, savedTimer, snapTimer, heartbeatTimer, helloTimer]) clearTimeout(timer);
  pingTimer = 0;
  if (ws) { try { ws.onclose = null; ws.close(); } catch (e) {} }
  mode = "local"; conf = null; ws = null; authed = false; rev = 0; receivedAt = 0; fatal = ""; stopError = ""; stopErrorAt = 0; selfDeleting = false;
  offlineShown = false; slow = false; attempt = 0; lastAckAt = 0; inflight = null; queue.length = 0; stopping = null;
  hooks.crashAfterStep4 = false;
  onRemoteUpdate = null;
  statusListeners.clear();
  env = { ...DEFAULT_ENV };
}
export function _stateForTest() {
  return { mode, authed, rev, fatal, stopError, offlineShown, attempt, inflight: inflight ? { opId: inflight.opId, type: inflight.type, sent: inflight.sent } : null, queued: queue.length, hasSocket: Boolean(ws) };
}
