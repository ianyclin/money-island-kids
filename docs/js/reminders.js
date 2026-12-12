// 小小理財島 PWA：每月提醒（v33，作者點名）。
//
// 每月 N 號起（N 預設 5，家長區可調 1–28），打開 app 在首頁最下方（跟「該備份了」同一區）提醒：
//   1. 零用錢：本月（entryDate 在本月）還沒有任何 kind 為 allowance 紀錄的孩子，列名字。只在家長裝置；孩子裝置不提醒。
//   2. 心得：目前選中的孩子「上個月」沒有每月回顧（state.reflections 裡沒有 profileId 相符、month＝上個月的那一筆）。
//      家長裝置與孩子裝置都提醒；孩子上個月以前（含上個月）一筆紀錄都沒有＝上個月還沒開始用，不提醒。
// 月份與日期一律照台北時間（util.taipeiDate）。
//
// 提醒日只存在這台裝置（localStorage），雲端模式也一樣：不送 op、不進帳本。壞值（不是 1–28 的整數）一律退回 5。

import { taipeiDate } from "./util.js";
import { shiftMonth } from "./state.js";

export const REMINDER_DAY_KEY = "money-island.v1.reminderDay";
export const DEFAULT_REMINDER_DAY = 5;
export const REMINDER_DAY_MIN = 1;
export const REMINDER_DAY_MAX = 28;

// 任何值 → 1–28 的整數；數字或只有數字的字串才收，其他（小數、超出範圍、空字串、null、亂碼）一律 5
export function normalizeReminderDay(value) {
  let number = NaN;
  if (typeof value === "number") number = value;
  else if (typeof value === "string" && /^\s*\d+\s*$/.test(value)) number = Number(value);
  if (!Number.isInteger(number) || number < REMINDER_DAY_MIN || number > REMINDER_DAY_MAX) return DEFAULT_REMINDER_DAY;
  return number;
}

function storageOf(storage) {
  if (storage) return storage;
  try { return globalThis.localStorage || null; } catch (e) { return null; }
}

// 每次都現讀（不在載入時快取）：另一個分頁改了，這邊下一次畫就是新的
export function loadReminderDay(storage) {
  const store = storageOf(storage);
  if (!store) return DEFAULT_REMINDER_DAY;
  try { return normalizeReminderDay(store.getItem(REMINDER_DAY_KEY)); } catch (e) { return DEFAULT_REMINDER_DAY; }
}

// 存進去的一定是正規化過的值；存不進去回 false
export function saveReminderDay(value, storage) {
  const store = storageOf(storage);
  if (!store) return false;
  try {
    store.setItem(REMINDER_DAY_KEY, String(normalizeReminderDay(value)));
    return true;
  } catch (e) {
    return false;
  }
}

// 心得提醒點下去的網址：成長頁「每月回顧」分頁、月份切到 month（growth.js 的 reviewLinkMonth 讀）
export function reflectionHref(month) {
  return `#/growth?review=${month}`;
}

function monthOfEntry(activity) {
  return String((activity && activity.entryDate) || "").slice(0, 7);
}

// 回傳要顯示的提醒（照顯示順序；沒有就是空陣列）：
//   { kind: "allowance", profileIds: [...], names: [...], text }
//   { kind: "reflection", profileId, name, month, text }
// today：Date（預設現在）；reminderDay：沒給就用預設 5（壞值也退回 5）
export function monthlyReminders(state, { today = new Date(), reminderDay, selectedProfileId, isChildDevice = false } = {}) {
  if (!state || !Array.isArray(state.profiles) || !state.profiles.length) return [];
  const date = taipeiDate(today instanceof Date ? today : new Date(today));
  const day = Number(date.slice(8, 10));
  if (day < normalizeReminderDay(reminderDay)) return [];
  const thisMonth = date.slice(0, 7);
  const lastMonth = shiftMonth(thisMonth, -1);
  const activities = Array.isArray(state.activities) ? state.activities : [];
  const reflections = Array.isArray(state.reflections) ? state.reflections : [];
  const out = [];

  if (!isChildDevice) {
    const paid = new Set();
    for (const activity of activities) {
      if (activity.kind === "allowance" && monthOfEntry(activity) === thisMonth) paid.add(activity.profileId);
    }
    const unpaid = state.profiles.filter((profile) => !paid.has(profile.id));
    if (unpaid.length) {
      const names = unpaid.map((profile) => String(profile.name || ""));
      out.push({ kind: "allowance", profileIds: unpaid.map((profile) => profile.id), names, text: `這個月的零用錢還沒發：${names.join("、")}` });
    }
  }

  const profile = state.profiles.find((item) => item.id === selectedProfileId);
  if (profile) {
    const started = activities.some((activity) => activity.profileId === profile.id && /^\d{4}-\d{2}$/.test(monthOfEntry(activity)) && monthOfEntry(activity) <= lastMonth);
    const written = reflections.some((item) => item.profileId === profile.id && item.month === lastMonth);
    if (started && !written) {
      const name = String(profile.name || "");
      out.push({ kind: "reflection", profileId: profile.id, name, month: lastMonth, text: `${name}上個月的心得還沒寫` });
    }
  }
  return out;
}
