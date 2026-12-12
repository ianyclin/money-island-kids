// 小小理財島雲端記帳：DO 裡「算一個 op」的純函式部分（notes/cloud-ledger/design.md 4.5 第 3–6 步）。
// 不碰 SQLite、不碰 WebSocket，所以 DO 與 Node 量測腳本（test/bench-node.mjs）跑的是同一段程式。
// 算錢只用 docs/js/ledger-ops.js 的 applyOp（跟瀏覽器同一份）；這裡只加「雲端不能信任裝置」的額外檢查。

import { applyOp, OP_TYPES } from "../../docs/js/ledger-ops.js";
import { normalize } from "../../docs/js/state.js";
import { taipeiDate, taipeiMonth } from "../../docs/js/util.js";
import { CHILD_DEVICE_TEXT, childMayRun } from "../../docs/js/child-device.js";

// 孩子裝置（devices.role＝'child'）能送的 op：白名單在 docs/js/child-device.js（用戶端的 wrapper 用同一份），這裡只是轉出去
export { childMayRun };

export const PROTO = 1;                       // 這一版伺服器說的協定版本
export const MIN_PROTO = 1;                   // 比這個舊的 app 一律 fatal upgrade_required（design.md 4.7）
// 帳本一列的上限（UTF-8 bytes；開啟、op、replaceLedger、每月獎勵共用）。作者真實帳本約 35 KB；頭像上限 200,000 字 × 5 位約 1 MB，
// 再留一點給紀錄。DO〈Limits〉一列 8 MB，這裡收得比它緊很多：一個家庭能佔的儲存與每則廣播的大小都由這個數字決定（design.md 4.2、9.1 R9）
export const MAX_LEDGER_BYTES = 1_500_000;
export const MAX_BODY_BYTES = MAX_LEDGER_BYTES + 64 * 1024;   // 開啟時的 HTTP 本文、一則 WebSocket 訊息：帳本再加外殼
export const MAX_JSON_DEPTH = 64;            // 開啟的本文、hello、op 訊息的巢狀層數上限（safeJsonParse）
// 每台裝置送 op 的速率（DO 記憶體裡的滑動窗；休眠後歸零），與每個家庭每天（台北日期）記進 ops 的 op 數（存在 meta.ops_day）
export const OP_LIMITS = { perMinute: 60, perHour: 600, perDay: 3000 };
export const MAX_DATA_URL_CHARS = 200000;    // 跟 state.js validateBackupEnvelope 的照片頭像上限一致（:408–409）
export const OP_ID = /^[0-9A-Za-z._:-]{8,120}$/;   // 跟 ledger-ops.js normalizeOperationId 同一個形狀

// 裝置可以送的 op：monthlyRewards 只有 DO 自己觸發（design.md 3.1），裝置送來一律拒絕
export const DEVICE_OP_TYPES = new Set(OP_TYPES.filter((type) => type !== "monthlyRewards"));

export const TEXT = {
  tooLarge: "帳本太大（多半是照片），雲端記帳存不進去",
  badType: "這台的 app 版本太舊或太新，請重新整理後再試",
  rewardsBySystem: "每月存錢獎勵由雲端自動發放",
  badInput: "送出的資料格式不對",
  avatar: "孩子頭像只能是表情符號，或 JPEG、PNG、WebP 照片（200,000 字以內）",
  retry: "雲端暫時存不進去，請稍後再試",
  badShape: "帳本格式不對",
  tooFast: "記得太快了，請稍後再試",
  busy: "雲端正在處理，請稍後再試",   // 家庭刪除中（design.md 5.4）；index.js MESSAGES.family_busy 同一句
  childDevice: CHILD_DEVICE_TEXT,     // 孩子裝置送了白名單以外的 op、打了家長才能用的 HTTP API；index.js MESSAGES.child_device 引用這一句
};

// ---------- 解析不信任的 JSON（開啟的本文、hello、op 訊息） ----------
// reviver 由內往外呼叫：每個物件的層數＝1＋子節點最大的層數，用 WeakMap 記，超過 MAX_JSON_DEPTH 就丟 JsonTooDeep。
// 同時丟掉 __proto__、constructor、prototype 這三種鍵：JSON.parse 會把 "__proto__" 建成自有屬性，之後經過展開／structuredClone 還留著，
// 到 ledger-ops.js replaceLedger 的 Object.assign 就變成「設原型」——記憶體裡的帳本會繼承到 JSON.stringify 寫不出來的欄位
// （例如 deletedRewardOperationIds：記憶體算的每月獎勵跟存檔那一份算的不一樣）。ledger-ops.js 不改，由入口保證。
export class JsonTooDeep extends Error {}
const DROP_KEYS = new Set(["__proto__", "constructor", "prototype"]);
export function safeJsonParse(text, maxDepth = MAX_JSON_DEPTH) {
  const depth = new WeakMap();
  try {
    return JSON.parse(text, function reviver(key, value) {
      if (DROP_KEYS.has(key)) return undefined;
      if (value && typeof value === "object") {
        let inner = 0;
        for (const child of Object.values(value)) {
          if (child && typeof child === "object") inner = Math.max(inner, depth.get(child) || 0);
        }
        if (inner + 1 > maxDepth) throw new JsonTooDeep("too deep");
        depth.set(value, inner + 1);
      }
      return value;
    });
  } catch (error) {
    if (error instanceof RangeError) throw new JsonTooDeep("too deep");   // 深到連 reviver 的遞迴都爆了
    throw error;
  }
}

// ---------- op 的速率 ----------
// times：這台裝置放行過的 op 時間（毫秒，由舊到新；被擋的不記）。回 { ok, retryAfter（秒）, times（只留一小時內的；ok 時已加上這一次） }
export function opRateCheck(times, nowMs, limits = OP_LIMITS) {
  const kept = times.filter((at) => nowMs - at < 3_600_000);
  const minute = kept.filter((at) => nowMs - at < 60_000);
  const wait = (oldest, windowMs) => Math.max(1, Math.ceil((oldest + windowMs - nowMs) / 1000));
  if (minute.length >= limits.perMinute) return { ok: false, retryAfter: wait(minute[minute.length - limits.perMinute], 60_000), times: kept };
  if (kept.length >= limits.perHour) return { ok: false, retryAfter: wait(kept[kept.length - limits.perHour], 3_600_000), times: kept };
  kept.push(nowMs);
  return { ok: true, retryAfter: 0, times: kept };
}

// 到下一個台北午夜還有幾秒（台北沒有日光節約，固定 UTC+8）
export function secondsToTaipeiMidnight(nowMs) {
  const DAY = 86_400_000;
  const OFFSET = 8 * 3_600_000;
  const next = (Math.floor((nowMs + OFFSET) / DAY) + 1) * DAY - OFFSET;
  return Math.max(1, Math.ceil((next - nowMs) / 1000));
}

export const monthOf = (now) => taipeiMonth(new Date(now));
export const dayOf = (now) => taipeiDate(new Date(now));

// 裝置本機欄位（design.md 2.5；清單跟 ledger-ops.js stripDeviceFields 同一份，test/ws.test.mjs 有對帳）。
// DO 在自己的副本上直接刪，不再整份 structuredClone 一次。
export const DEVICE_META_FIELDS = ["selectedProfileId", "installHintDismissed", "updatedAt", "rev", "lastFileBackupAt"];
export function stripDeviceFieldsInPlace(ledger) {
  if (ledger && typeof ledger === "object") {
    if (ledger.meta && typeof ledger.meta === "object") {
      for (const key of DEVICE_META_FIELDS) delete ledger.meta[key];
    }
    delete ledger.latestBackup;
    delete ledger.backupHealth;
  }
  return ledger;
}

// 頭像：表情符號，或 data:image/(jpeg|png|webp);base64,…（長度跟 normalize 一樣最多 200,000 字）。
// 其他一律不收：https:// 會被畫面當成 <img src> 載入（ui/common.js profileAvatar），等於讓別的裝置替孩子的平板連外。
const DATA_URL = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
export function avatarOk(value) {
  if (typeof value !== "string" || !value) return false;
  if (value.startsWith("data:")) return value.length <= MAX_DATA_URL_CHARS && DATA_URL.test(value);
  return value.length <= 16 && !/[\x00-\x7f]/.test(value) && /\p{Extended_Pictographic}/u.test(value);
}

function profilesOf(ledger) {
  if (!ledger || typeof ledger !== "object") return null;
  const source = "format" in ledger && ledger.state && typeof ledger.state === "object" ? ledger.state : ledger;
  return Array.isArray(source.profiles) ? source.profiles : null;
}

// 字串的 UTF-8 bytes 是否超過上限。每個 UTF-16 單位最多 3 bytes：短的字串不用真的編碼
export function utf8Over(text, limit) {
  if (text.length > limit) return true;
  if (text.length * 3 <= limit) return false;
  return new TextEncoder().encode(text).byteLength > limit;
}

const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

// applyQuotes 的標的清單（照 state.js:619-620 quoteRefresh 的檢查：每個 1–12 字）；最多 50 個。
// unavailableSymbols 會原樣寫進帳本的 quoteRefresh 與 result（ops 表），不擋的話一則 op 就能塞進幾百 KB
export const MAX_QUOTE_SYMBOLS = 50;
const symbolOk = (value) => typeof value === "string" && value.length >= 1 && value.length <= 12;
function symbolListOk(list, pick) {
  if (list === undefined || list === null) return true;   // ledger-ops.js 用 ?? []
  return Array.isArray(list) && list.length <= MAX_QUOTE_SYMBOLS && list.every((item) => symbolOk(pick(item)));
}

// 寫進 ops 的 result 上限（UTF-8 bytes）。超過就存摘要：{ truncated:true, 純量欄位照留（字串 200 字以內）, 陣列換成 <名字>Count }；
// 摘要還是太大（或 result 不是物件）就只留 { truncated:true }。ack 與重送都回這一份（computeOp 就換掉）
export const MAX_RESULT_BYTES = 4096;
export function capResult(result) {
  if (result === undefined || result === null) return null;
  if (!utf8Over(JSON.stringify(result), MAX_RESULT_BYTES)) return result;
  const summary = { truncated: true };
  if (isPlainObject(result)) {
    for (const [key, value] of Object.entries(result)) {
      if (typeof value === "number" || typeof value === "boolean" || value === null) summary[key] = value;
      else if (typeof value === "string" && value.length <= 200) summary[key] = value;
      else if (Array.isArray(value)) summary[`${key}Count`] = value.length;
    }
  }
  return utf8Over(JSON.stringify(summary), MAX_RESULT_BYTES) ? { truncated: true } : summary;
}

// DO 專用的額外檢查（design.md 4.5 第 3 步）：回錯誤訊息或 null
export function extraCheck(type, input) {
  if (type === "applyQuotes") {
    if (!symbolListOk(input.quotes, (quote) => (quote && typeof quote === "object" ? quote.symbol : undefined))) return TEXT.badInput;
    if (!symbolListOk(input.unavailableSymbols, (symbol) => symbol)) return TEXT.badInput;
  }
  if (type === "updateProfile") {
    if (input.avatar !== undefined && input.avatar !== null && input.avatar !== "" && !avatarOk(input.avatar)) return TEXT.avatar;
  }
  if (type === "replaceLedger") {
    if (!isPlainObject(input.ledger)) return null;   // 交給 normalize 丟它自己的中文錯誤
    const profiles = profilesOf(input.ledger);
    if (profiles && profiles.some((profile) => profile && typeof profile === "object" && !avatarOk(profile.avatar))) return TEXT.avatar;
  }
  return null;
}

// 算一個 op。回：
//   { ok: false, error }                                     業務錯誤（要記進 ops，重送回同一句）
//   { ok: false, error, childBlocked: true }                 孩子裝置送了白名單以外的 op（同上，但不算進每天的額度）
//   { ok: true, changed: false, result, reason }             沒改到（只記 ops）
//   { ok: true, changed: true, ledger, text, result, reason } 有改到：ledger 已拿掉裝置欄位，text 是它的 JSON（存檔與廣播共用）
// 存檔以前的非業務錯誤（程式錯）照樣丟出，由 DO 回 retryable。
// options.system＝true 時才准 monthlyRewards（DO 自己發獎勵）。
// options.role＝送出那台裝置的角色（'parent'｜'child'；沒給＝parent）：孩子裝置只准 childMayRun 的白名單，其他一律業務錯誤（記進 ops，重送回同一句）。
export function computeOp(ledger, op, ctx, options = {}) {
  const type = op.type;
  if (type === "monthlyRewards" && !options.system) return { ok: false, error: TEXT.rewardsBySystem };
  if (typeof type !== "string" || (!DEVICE_OP_TYPES.has(type) && !(options.system && type === "monthlyRewards"))) {
    return { ok: false, error: TEXT.badType };
  }
  const input = op.input === undefined ? {} : op.input;
  if (!isPlainObject(input)) return { ok: false, error: TEXT.badInput };
  // childBlocked：DO 照樣記進 ops（重送回同一句），但不算進這個家庭每天 3,000 個的額度（2026-12 孩子裝置驗收）
  if (options.role === "child" && !childMayRun(type, input)) return { ok: false, error: TEXT.childDevice, childBlocked: true };
  const extra = extraCheck(type, input);
  if (extra) return { ok: false, error: extra };
  let out;
  try {
    out = applyOp(ledger, { type, input }, ctx);
  } catch (error) {
    // runOp 的業務錯誤都是 new Error("中文")；TypeError 之類代表輸入的形狀不對（例如 quotes 不是陣列），
    // 記成固定的一句、不給 retryable，不然用戶端會拿同一個 opId 一直重送
    if (error && error.constructor === Error) return { ok: false, error: String(error.message) };
    console.error("cloud-worker op input", type, error && error.stack ? error.stack : String(error));
    return { ok: false, error: TEXT.badInput };
  }
  const result = capResult(out.result);   // ack 與 ops 存的是同一份（超過 4 KB 的是摘要）
  if (!out.changed) return { ok: true, changed: false, result, reason: out.reason ?? null };
  stripDeviceFieldsInPlace(out.state);   // finalize 會寫回 meta.updatedAt（ledger-ops.js:98）；雲端帳本不帶裝置欄位
  const text = JSON.stringify(out.state);
  if (utf8Over(text, MAX_LEDGER_BYTES)) return { ok: false, error: TEXT.tooLarge };
  return { ok: true, changed: true, ledger: out.state, text, result, reason: out.reason ?? null };
}

// 開啟雲端記帳時上傳的那一份（design.md 4.8 POST /v1/families）：normalize、頭像、拿掉裝置欄位、大小。
// 跟 op 走同一條路：先 structuredClone 再 normalize（normalize 是淺展開，family 之類會跟傳進來的物件共用）
export function prepareInitialLedger(raw) {
  let ledger;
  try {
    ledger = normalize(structuredClone(raw));
  } catch (error) {
    if (error && error.constructor === Error) return { ok: false, status: 400, code: "bad_ledger", message: String(error.message) };
    return { ok: false, status: 400, code: "bad_request", message: TEXT.badInput };
  }
  if (ledger.profiles.some((profile) => !avatarOk(profile.avatar))) return { ok: false, status: 400, code: "bad_ledger", message: TEXT.avatar };
  stripDeviceFieldsInPlace(ledger);
  const text = JSON.stringify(ledger);
  if (utf8Over(text, MAX_LEDGER_BYTES)) return { ok: false, status: 413, code: "too_large", message: TEXT.tooLarge };
  return { ok: true, ledger, text };
}
