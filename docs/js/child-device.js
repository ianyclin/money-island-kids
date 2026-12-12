// 小小理財島：孩子裝置（孩子共用的平板）能做的帳本動作。雲端（cloud-worker/src/core.js）與這台的 wrapper（store.js、cloud.js）共用這一份。
//
// 怎麼來的：ledger-ops.js needsParentPin 列出「現在不用家長操作碼」的全部動作，再扣掉 addTransaction（記零用錢、記花費），
// 以及雖然不用操作碼、但只有家長裝置能做的三個：applyQuotes（行情寫入）、replaceLedger（換整份帳本）、monthlyRewards（只有雲端自己發）。
// 寫成明確的「動作＋action」清單，不寫成 !needsParentPin：之後 ledger-ops.js 多一個不用操作碼的動作，孩子裝置也不會自動多一項。
// 不認得的 action 一律不准。
//
// 這支不 import 任何東西（Worker 也要打包它）。

export const CHILD_DEVICE_TEXT = "這台是孩子裝置，這件事要請爸媽在他們的裝置上做";

// 動作 → 准的 action；null＝這個動作沒有 action，整個都准
export const CHILD_ALLOWED = Object.freeze({
  updateSavingsTransfer: Object.freeze(["request"]),          // 我想多存一點到爸媽銀行（申請）；核准、不核准要操作碼
  updateFamilyProject: Object.freeze(["claim", "submit"]),    // 認領家庭專案、回報完成；發布、修改、確認要操作碼
  updateDreamJar: Object.freeze(["create"]),                  // 建立夢想；編輯、開始、完成、刪除、改已完成的紀錄都要操作碼
  updateGardenSpecies: null,                                  // 選樹種
  saveMonthlyReflection: null,                                // 寫每月回顧
});

export function childMayRun(type, input) {
  if (typeof type !== "string" || !Object.prototype.hasOwnProperty.call(CHILD_ALLOWED, type)) return false;
  const actions = CHILD_ALLOWED[type];
  if (actions === null) return true;
  const action = input && typeof input === "object" ? input.action : undefined;
  return typeof action === "string" && actions.includes(action);
}
