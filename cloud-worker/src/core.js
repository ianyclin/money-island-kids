// 小小理財島雲端記帳：DO 裡「算一個 op」的純函式部分（notes/cloud-ledger/design.md 4.5 第 3–6 步）。
// 不碰 SQLite、不碰 WebSocket，所以 DO 與 Node 量測腳本（test/bench-node.mjs）跑的是同一段程式。
// 算錢只用 docs/js/ledger-ops.js 的 applyOp（跟瀏覽器同一份）；這裡只加「雲端不能信任裝置」的額外檢查。

import { applyOp, OP_TYPES } from "../../docs/js/ledger-ops.js";
import { normalize } from "../../docs/js/state.js";
import { taipeiDate, taipeiMonth } from "../../docs/js/util.js";

export const PROTO = 1;                       // 這一版伺服器說的協定版本
export const MIN_PROTO = 1;                   // 比這個舊的 app 一律 fatal upgrade_required（design.md 4.7）
export const MAX_LEDGER_BYTES = 6_000_000;   // 帳本一列的上限（UTF-8 bytes；DO〈Limits〉一列 8 MB，留餘裕；design.md 4.2）。wrangler 4.172.1 本機實測 5.9 MB 存得進
export const MAX_BODY_BYTES = MAX_LEDGER_BYTES + 64 * 1024;   // 開啟時的 HTTP 本文、一則 WebSocket 訊息：帳本再加外殼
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
};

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

// DO 專用的額外檢查（design.md 4.5 第 3 步）：回錯誤訊息或 null
export function extraCheck(type, input) {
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
//   { ok: true, changed: false, result, reason }             沒改到（只記 ops）
//   { ok: true, changed: true, ledger, text, result, reason } 有改到：ledger 已拿掉裝置欄位，text 是它的 JSON（存檔與廣播共用）
// 存檔以前的非業務錯誤（程式錯）照樣丟出，由 DO 回 retryable。
// options.system＝true 時才准 monthlyRewards（DO 自己發獎勵）。
export function computeOp(ledger, op, ctx, options = {}) {
  const type = op.type;
  if (type === "monthlyRewards" && !options.system) return { ok: false, error: TEXT.rewardsBySystem };
  if (typeof type !== "string" || (!DEVICE_OP_TYPES.has(type) && !(options.system && type === "monthlyRewards"))) {
    return { ok: false, error: TEXT.badType };
  }
  const input = op.input === undefined ? {} : op.input;
  if (!isPlainObject(input)) return { ok: false, error: TEXT.badInput };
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
  if (!out.changed) return { ok: true, changed: false, result: out.result ?? null, reason: out.reason ?? null };
  stripDeviceFieldsInPlace(out.state);   // finalize 會寫回 meta.updatedAt（ledger-ops.js:98）；雲端帳本不帶裝置欄位
  const text = JSON.stringify(out.state);
  if (utf8Over(text, MAX_LEDGER_BYTES)) return { ok: false, error: TEXT.tooLarge };
  return { ok: true, changed: true, ledger: out.state, text, result: out.result ?? null, reason: out.reason ?? null };
}

// 開啟雲端記帳時上傳的那一份（design.md 4.8 POST /v1/families）：normalize、頭像、拿掉裝置欄位、大小
export function prepareInitialLedger(raw) {
  let ledger;
  try {
    ledger = normalize(raw);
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
