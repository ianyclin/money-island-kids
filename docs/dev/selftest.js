// 小小理財島 PWA：引擎層自我測試（不用任何測試框架）。
// 跑法：用任何靜態伺服器把 docs/ 當根打開 dev/selftest.html。
// db.js 由 importmap 換成 db-mock.js，所以測試不會真的寫進 localStorage 的帳本。

import { KIND_NAMES, bankBalanceBefore, coerceLedger, derive, freshState, normalize, planMonthlySavingsRewards, rewardStartMonth, shiftMonth } from "../js/state.js";
import * as pin from "../js/pin.js";
import * as store from "../js/store.js";
import * as ledgerOps from "../js/ledger-ops.js";
import * as backup from "../js/backup.js";
import * as gist from "../js/gist.js";
import * as common from "../js/ui/common.js";
import { parseStockDayAvg } from "../js/quotes.js";
import { taipeiDate, entryScrollPlan, ENTRY_SCROLL_KEY } from "../js/util.js";
import * as db from "./db-mock.js";
import { BUILD, buildDecision, reloadIfShellIsOld, resetBuildGuardForTest } from "../js/build.js";
import { createFakeSocketFactory, installFakeFetch, installStorageFakes, jsonResponse } from "./fakes.js";
import * as cloud from "../js/cloud.js";

const PARENT_PIN = "2468";
const WRONG_PIN = "1357";
const CORE_KEYS = ["family", "profiles", "activities", "projects", "holdings", "purchases",
  "investmentPresets", "dreamJars", "reflections", "harvests", "savingsTransfers", "savingsRate"];

function core(state) {
  return JSON.stringify(Object.fromEntries(CORE_KEYS.map((key) => [key, state[key]])));
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

export async function runSelfTest(report) {
  // v18：這一頁直接呼叫頁面模組的 render／mount，沒有經過 app.js 開機；先把殼的版本設成同一版，
  // 不然跨版守衛（build.js）會把測試頁當成「舊殼載到新頁面」整頁重新整理
  globalThis.__APP_BUILD = BUILD;
  let pass = 0;
  let fail = 0;
  const ok = (label) => { pass += 1; report(true, label); };
  const bad = (label, detail) => { fail += 1; report(false, `${label} —— ${detail}`); };
  const assert = (label, condition, detail = "條件不成立") => (condition ? ok(label) : bad(label, detail));
  const assertEqual = (label, actual, expected) => assert(
    label,
    JSON.stringify(actual) === JSON.stringify(expected),
    `預期 ${JSON.stringify(expected)}，實際 ${JSON.stringify(actual)}`,
  );
  const assertThrows = async (label, expected, run) => {
    try {
      await run();
      bad(label, `沒有丟出錯誤（預期「${expected}」）`);
    } catch (error) {
      assertEqual(label, error instanceof Error ? error.message : String(error), expected);
    }
  };

  // 批 1：整輪測試換上假的 localStorage／IndexedDB，跑完換回來——這一頁跟正式 app 同網域，
  // 不能動到家裡真正的帳本、快照、雲端設定與操作碼。
  const fakes = installStorageFakes();
  // 每一段批 1 測試各自包起來：某一支函式還不存在（修之前）只會讓那一段失敗，不會中斷後面全部
  const section = async (name, run) => {
    try { await run(); } catch (error) { bad(`${name}：測試中斷`, error && error.stack ? error.stack : String(error)); }
  };
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  try {
    // ---------- 0. 乾淨的起點 ----------
    globalThis.localStorage.removeItem("money-island.v1.security");
    pin.lock();
    db.reset();

    // ---------- 1. 建立帳本 ----------
    const fresh = freshState({ familyName: "測試家庭", kidNames: ["小明", "小美"], savingsRate: 30 });
    store.hydrate(fresh);
    await pin.setup(PARENT_PIN);
    const state = () => store.getState();
    const kid = () => state().profiles.find((profile) => profile.name === "小明");
    const sister = () => state().profiles.find((profile) => profile.name === "小美");
    assertEqual("建立帳本：兩位小朋友", state().profiles.map((profile) => profile.name), ["小明", "小美"]);
    assertEqual("建立帳本：預設兩個小專案", state().projects.map((project) => project.title), ["整理一箱舊玩具", "規劃家庭點心採買"]);
    assertEqual("建立帳本：常用標的 00646 與 0050", state().investmentPresets.map((preset) => preset.symbol), ["00646", "0050"]);
    assertEqual("建立帳本：預先儲蓄比例 30%", state().savingsRate, 30);
    assertEqual("建立帳本：操作碼已設定", pin.status(), "unlocked");
    await assertThrows("建立帳本：家庭名稱太短會擋下", "請輸入家庭名稱", () => freshState({ familyName: "家", kidNames: ["小明"] }));
    await assertThrows("建立帳本：比例必須是 5 的倍數", "預先儲蓄比例請以 5% 為單位，設定在 0% 到 100% 之間",
      () => freshState({ familyName: "測試家庭", kidNames: ["小明"], savingsRate: 33 }));

    // ---------- 2. 記零用錢：30% 拆分與 note 文案 ----------
    await store.addTransaction({ profileId: kid().id, kind: "allowance", amount: 100, operationId: "selftest-allowance-1" });
    assertEqual("零用錢：撲滿 70 元", kid().spendingBalance, 70);
    assertEqual("零用錢：爸媽銀行 30 元", kid().bankBalance, 30);
    const allowanceActivity = state().activities.find((activity) => activity.operationId === "selftest-allowance-1");
    assertEqual("零用錢：預設名稱", allowanceActivity.label, "收到零用錢");
    assertEqual("零用錢：備註文案", allowanceActivity.note, "先存 30 元，留下 70 元自己安排");
    assertEqual("零用錢：提交理由", db.lastReason(), "小明：收到零用錢");
    await store.addTransaction({ profileId: kid().id, kind: "allowance", amount: 100, operationId: "selftest-allowance-1" });
    assertEqual("零用錢：同一個 operationId 只會記一次", kid().spendingBalance, 70);
    await assertThrows("零用錢：金額 0 會被擋下", "請輸入正確的零用錢金額",
      () => store.addTransaction({ profileId: kid().id, kind: "allowance", amount: 0, operationId: "selftest-allowance-x" }));

    // ---------- 3. 花費超額 ----------
    await assertThrows("花費：超過撲滿餘額", "可花零用錢不夠喔",
      () => store.addTransaction({ profileId: kid().id, kind: "spend", amount: 1000, operationId: "selftest-spend-over" }));
    await store.addTransaction({ profileId: kid().id, kind: "spend", amount: 20, operationId: "selftest-spend-1" });
    assertEqual("花費：撲滿剩 50 元", kid().spendingBalance, 50);

    // ---------- 4. 申請多存 ----------
    await store.updateSavingsTransfer({ action: "request", profileId: kid().id, amount: 40, operationId: "selftest-transfer-1" });
    const transfer = () => state().savingsTransfers.find((item) => item.operationId === "selftest-transfer-1");
    assertEqual("多存：申請等待中", transfer().status, "pending");
    assertEqual("多存：預設備註", transfer().note, "我想多存一點給未來");
    await assertThrows("多存：扣掉等待確認後不夠", "撲滿扣掉等待確認的金額後不夠喔",
      () => store.updateSavingsTransfer({ action: "request", profileId: kid().id, amount: 40, operationId: "selftest-transfer-2" }));

    // ---------- 5. 家長核准 ----------
    await assertThrows("家長操作碼：輸入錯誤", "家長操作碼不正確",
      () => store.updateSavingsTransfer({ action: "approve", transferId: transfer().id, parentPin: WRONG_PIN }));
    await store.updateSavingsTransfer({ action: "approve", transferId: transfer().id, parentPin: PARENT_PIN });
    assertEqual("多存核准：撲滿 10 元", kid().spendingBalance, 10);
    assertEqual("多存核准：爸媽銀行 70 元", kid().bankBalance, 70);
    assertEqual("多存核准：狀態 approved", transfer().status, "approved");
    const transferActivity = state().activities.find((activity) => activity.id === transfer().activityId);
    assertEqual("多存核准：紀錄名稱", transferActivity.label, "自主多存到爸媽銀行");
    assertEqual("多存核准：紀錄拆分", [transferActivity.spendDelta, transferActivity.bankDelta], [-40, 40]);
    await assertThrows("多存核准：同一筆不能再處理", "這筆申請已經處理過了",
      () => store.updateSavingsTransfer({ action: "reject", transferId: transfer().id, parentPin: PARENT_PIN }));

    // ---------- 6. 小專案四步狀態機 ----------
    await assertThrows("小專案：報酬超出範圍", "小專案報酬請設定在 10 到 500 元之間",
      () => store.updateFamilyProject({ action: "create", title: "洗碗一週", description: "每天晚餐後洗碗盤並擦乾。", reward: 900, parentPin: PARENT_PIN }));
    await store.updateFamilyProject({ action: "create", title: "洗碗一週", description: "每天晚餐後洗碗盤並擦乾。", reward: 100, parentPin: PARENT_PIN });
    const project = () => state().projects.find((item) => item.title === "洗碗一週");
    assertEqual("小專案：建立後 open", project().status, "open");
    await store.updateFamilyProject({ action: "claim", projectId: project().id, profileId: kid().id });
    assertEqual("小專案：接下後 claimed", project().status, "claimed");
    await assertThrows("小專案：別人不能送出", "目前不能送出這個小專案",
      () => store.updateFamilyProject({ action: "submit", projectId: project().id, profileId: sister().id }));
    await store.updateFamilyProject({ action: "submit", projectId: project().id, profileId: kid().id });
    assertEqual("小專案：送出後 waiting", project().status, "waiting");
    await store.updateFamilyProject({ action: "approve", projectId: project().id, parentPin: PARENT_PIN });
    assertEqual("小專案：核准後 completed", project().status, "completed");
    assertEqual("小專案：撲滿 80 元", kid().spendingBalance, 80);
    assertEqual("小專案：爸媽銀行 100 元", kid().bankBalance, 100);
    const projectActivity = state().activities.find((activity) => activity.kind === "project");
    assertEqual("小專案：紀錄備註", projectActivity.note, "家長確認後發放；依 30% 比例先存 30 元，自己安排 70 元");

    // ---------- 7. 夢想罐 create / queued / activate / complete ----------
    await store.updateDreamJar({ action: "create", profileId: kid().id, title: "買樂高", kind: "short", targetAmount: 500 });
    await store.updateDreamJar({ action: "create", profileId: kid().id, title: "買球鞋", kind: "short", targetAmount: 800 });
    await store.updateDreamJar({ action: "create", profileId: kid().id, title: "買腳踏車", kind: "long", targetAmount: 5000 });
    const dream = (title) => state().dreamJars.find((item) => item.title === title);
    assertEqual("夢想罐：第一個短期是 active", dream("買樂高").status, "active");
    assertEqual("夢想罐：第二個短期進待辦", dream("買球鞋").status, "queued");
    assertEqual("夢想罐：長期是 active", dream("買腳踏車").status, "active");
    await assertThrows("夢想罐：長期只能有一個", "長期夢想同時只能有一個；請先完成或編輯目前的長期夢想",
      () => store.updateDreamJar({ action: "create", profileId: kid().id, title: "買電腦", kind: "long", targetAmount: 20000 }));
    // 2026-12 孩子裝置驗收：create 不讀 dreamId（帶進行中那一個的 id 也排除不掉它）
    await assertThrows("夢想罐：create 帶進行中長期夢想的 dreamId 照樣擋下", "長期夢想同時只能有一個；請先完成或編輯目前的長期夢想",
      () => store.updateDreamJar({ action: "create", profileId: kid().id, title: "買電腦", kind: "long", targetAmount: 20000, dreamId: dream("買腳踏車").id }));
    {
      const out = ledgerOps.applyOp(clone(state()), { type: "updateDreamJar", input: { action: "create", profileId: kid().id, title: "買跳繩", kind: "short", targetAmount: 100, dreamId: dream("買樂高").id } },
        { now: "2026-12-12T03:00:00.000Z", newId: () => "dream-with-id" });
      const made = out.state.dreamJars.find((item) => item.id === "dream-with-id");
      assertEqual("夢想罐：create 帶進行中短期夢想的 dreamId 照樣排進待辦（不會變成兩個進行中）",
        [made && made.status, out.state.dreamJars.filter((item) => item.profileId === kid().id && item.kind === "short" && item.status === "active").length], ["queued", 1]);
    }
    await assertThrows("夢想罐：名稱太短", "請寫出清楚的夢想名稱",
      () => store.updateDreamJar({ action: "create", profileId: kid().id, title: "球", kind: "short", targetAmount: 500 }));
    await assertThrows("夢想罐：目標金額太小", "夢想目標請設定在 50 到 1,000 萬元之間",
      () => store.updateDreamJar({ action: "create", profileId: kid().id, title: "小貼紙", kind: "short", targetAmount: 10 }));
    await assertThrows("夢想罐：還有進行中的短期就不能開始下一個", "請先完成目前的短期夢想，再開始下一個",
      () => store.updateDreamJar({ action: "activate", profileId: kid().id, dreamId: dream("買球鞋").id, parentPin: PARENT_PIN }));
    await store.updateDreamJar({ action: "complete", profileId: kid().id, dreamId: dream("買樂高").id, completedAmount: 500, parentPin: PARENT_PIN });
    assertEqual("夢想罐：完成後 completed", dream("買樂高").status, "completed");
    assertEqual("夢想罐：完成金額", dream("買樂高").completedAmount, 500);
    await assertThrows("夢想罐：已完成不能再編輯", "已完成的夢想會保留原始紀錄，不能再編輯",
      () => store.updateDreamJar({ action: "update", profileId: kid().id, dreamId: dream("買樂高").id, title: "買樂高城堡", kind: "short", targetAmount: 600, parentPin: PARENT_PIN }));
    await store.updateDreamJar({ action: "activate", profileId: kid().id, dreamId: dream("買球鞋").id, parentPin: PARENT_PIN });
    assertEqual("夢想罐：待辦轉成 active", dream("買球鞋").status, "active");

    // ---------- 8. 買入扣爸媽銀行 ----------
    await store.addTransaction({ profileId: kid().id, kind: "allowance", amount: 10000, operationId: "selftest-allowance-2" });
    assertEqual("零用錢：爸媽銀行累積到 3100 元", kid().bankBalance, 3100);
    await assertThrows("買入：超過爸媽銀行餘額", "爸媽銀行的餘額不足以記錄這筆買入",
      () => store.addInvestmentPurchase({
        profileId: kid().id, symbol: "0050", name: "元大台灣 50", category: "ETF",
        units: 10, totalCost: 999999, operationId: "selftest-buy-over", parentPin: PARENT_PIN,
      }));
    await store.addInvestmentPurchase({
      profileId: kid().id, symbol: "0050", name: "元大台灣 50", category: "ETF",
      units: 10, totalCost: 3000, operationId: "selftest-buy-1", parentPin: PARENT_PIN,
    });
    const holding = (symbol) => state().holdings.find((item) => item.profileId === kid().id && item.symbol === symbol);
    assertEqual("買入：爸媽銀行扣到 100 元", kid().bankBalance, 100);
    assertEqual("買入：持股 10 股／成本 3000", [holding("0050").units, holding("0050").costBasis], [10, 3000]);
    assertEqual("買入：帳面市值 3000", kid().marketValue, 3000);
    const buyActivity = state().activities.find((activity) => activity.kind === "stock-buy");
    assertEqual("買入：紀錄名稱", buyActivity.label, "爸媽協助買進 0050");
    assertEqual("買入：紀錄備註", buyActivity.note, "元大台灣 50 · 10 股；真實券商完成後記錄");

    // ---------- 9. 手動市值 ----------
    await assertThrows("市值：超出範圍", "請輸入正確的市值",
      () => store.updateHoldingMarketValue({ holdingId: holding("0050").id, marketValue: -1, parentPin: PARENT_PIN }));
    await store.updateHoldingMarketValue({ holdingId: holding("0050").id, marketValue: 4000, parentPin: PARENT_PIN });
    assertEqual("市值：持股更新為 4000", holding("0050").marketValue, 4000);
    assertEqual("市值：孩子總市值 4000", kid().marketValue, 4000);
    assertEqual("市值：報價來源標記為家長手動輸入", holding("0050").quoteSource, "家長手動輸入");

    // ---------- 10. 收成上限 5% 與一年一次 ----------
    const year = Number(new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Taipei" }).slice(0, 4));
    await assertThrows("收成：超過 5% 上限", "今年最多可以收成 200 元",
      () => store.recordAnnualHarvest({
        profileId: kid().id, holdingId: holding("0050").id, soldUnits: 0.5, netProceeds: 201, parentPin: PARENT_PIN,
      }));
    await store.recordAnnualHarvest({
      profileId: kid().id, holdingId: holding("0050").id, soldUnits: 0.5, netProceeds: 200,
      destinationDreamId: dream("買球鞋").id, parentPin: PARENT_PIN,
    });
    assertEqual("收成：撲滿加 200 元", kid().spendingBalance, 7280);
    assertEqual("收成：持股剩 9.5 股", holding("0050").units, 9.5);
    assertEqual("收成：扣除成本 150 元", holding("0050").costBasis, 2850);
    assertEqual("收成：扣除市值 200 元", holding("0050").marketValue, 3800);
    const harvestActivity = state().activities.find((activity) => activity.kind === "harvest");
    assertEqual("收成：紀錄備註", harvestActivity.note, "已放進撲滿；短期夢想罐「買球鞋」的進度會自動更新；相對收成前帳面市值增加 0 元");
    await assertThrows("收成：一年只能一次", `${year} 年的過年收成已經使用過了`,
      () => store.recordAnnualHarvest({
        profileId: kid().id, holdingId: holding("0050").id, soldUnits: 0.1, netProceeds: 10, parentPin: PARENT_PIN,
      }));

    // ---------- 11. 撤銷買入 ----------
    await store.addInvestmentPurchase({
      profileId: kid().id, symbol: "00646", name: "元大 S&P 500", category: "ETF",
      units: 1, totalCost: 100, operationId: "selftest-buy-2", parentPin: PARENT_PIN,
    });
    assertEqual("撤銷前：爸媽銀行歸零", kid().bankBalance, 0);
    assertEqual("撤銷前：兩檔持股", state().holdings.length, 2);
    const firstPurchase = () => state().purchases.find((item) => item.symbol === "0050");
    const secondPurchase = () => state().purchases.find((item) => item.symbol === "00646");
    await assertThrows("撤銷買入：後面已有收成就擋下", "這筆買入之後已有賣出紀錄；請先撤銷後續收成，才能安全修正",
      () => store.voidInvestmentPurchase({ purchaseId: firstPurchase().id, parentPin: PARENT_PIN }));
    await store.voidInvestmentPurchase({ purchaseId: secondPurchase().id, parentPin: PARENT_PIN });
    assertEqual("撤銷買入：爸媽銀行退回 100 元", kid().bankBalance, 100);
    assertEqual("撤銷買入：持股整筆移除", state().holdings.length, 1);
    assertEqual("撤銷買入：帳面市值回到 3800", kid().marketValue, 3800);
    const voidActivity = state().activities.find((activity) => activity.kind === "stock-buy-void");
    assertEqual("撤銷買入：紀錄備註", voidActivity.note, "撤銷 1 股；爸媽銀行退回 100 元");

    // ---------- 12. 回顧 ----------
    const month = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Taipei" }).slice(0, 7);
    store.saveMonthlyReflection({ profileId: kid().id, month, proudText: "有忍住不亂買", changeText: "想少喝一次飲料", planText: "先存再花" });
    assertEqual("回顧：存下一筆", state().reflections.length, 1);
    store.saveMonthlyReflection({ profileId: kid().id, month, proudText: "改寫過的內容", changeText: "", planText: "" });
    assertEqual("回顧：同月份會覆蓋不會多一筆", state().reflections.length, 1);
    assertEqual("回顧：內容已更新", state().reflections[0].proudText, "改寫過的內容");
    await assertThrows("回顧：月份格式錯誤", "月份格式不正確",
      () => store.saveMonthlyReflection({ profileId: kid().id, month: "2026/01" }));
    // 2026-12 孩子裝置驗收：只收 01–12 月、本月往前 24 個月到本月（本月由 ctx 算）
    await assertThrows("回顧：13 月擋下", "回顧的月份不對", () => store.saveMonthlyReflection({ profileId: kid().id, month: "2026-13" }));
    await assertThrows("回顧：00 月擋下", "回顧的月份不對", () => store.saveMonthlyReflection({ profileId: kid().id, month: "2026-00" }));
    await assertThrows("回顧：比本月往前 24 個月更舊擋下", "回顧的月份不對",
      () => store.saveMonthlyReflection({ profileId: kid().id, month: shiftMonth(ledgerOps.reflectionMonthFloor(month), -1) }));
    await assertThrows("回顧：下個月擋下", "回顧的月份不對", () => store.saveMonthlyReflection({ profileId: kid().id, month: shiftMonth(month, 1) }));
    assertEqual("回顧：擋下的都沒有寫進帳本", state().reflections.length, 1);
    {
      const fixed = { now: "2026-12-12T03:00:00.000Z", newId: (() => { let n = 0; return () => `rm-${++n}`; })() };
      const tryMonth = (value) => { try { ledgerOps.applyOp(clone(state()), { type: "saveMonthlyReflection", input: { profileId: kid().id, month: value } }, fixed); return "ok"; } catch (e) { return e.message; } };
      assertEqual("回顧（固定 ctx 2026-12）：2024-12 收、2024-11 擋、2026-12 收、2027-01 擋、2026-13 擋",
        ["2024-12", "2024-11", "2026-12", "2027-01", "2026-13"].map(tryMonth), ["ok", "回顧的月份不對", "ok", "回顧的月份不對", "回顧的月份不對"]);
      // 範圍看 ctx 的月份，不看這台的時鐘：ctx 在 2025-01 時，2026-12 是未來
      assertEqual("回顧：範圍跟著 ctx（ctx 2025-01 時 2023-01 收、2022-12 擋、2025-02 擋）",
        ["2023-01", "2022-12", "2025-02"].map((value) => { try { ledgerOps.applyOp(clone(state()), { type: "saveMonthlyReflection", input: { profileId: kid().id, month: value } }, { ...fixed, now: "2025-01-15T03:00:00.000Z" }); return "ok"; } catch (e) { return e.message; } }),
        ["ok", "回顧的月份不對", "回顧的月份不對"]);
      // 帳本裡已經有範圍外的回顧（舊資料）：照樣讀得進來（normalize 不擋），只擋新寫入
      const legacy = clone(state());
      legacy.reflections.push({ id: "legacy-old", profileId: kid().id, month: "2019-03", proudText: "很久以前", changeText: "", planText: "", createdAt: "2019-03-31T00:00:00.000Z", updatedAt: "2019-03-31T00:00:00.000Z" });
      let loaded = null;
      try { loaded = normalize(clone(legacy)); } catch (e) { loaded = null; }
      assert("回顧：帳本裡已有範圍外的回顧，照樣讀得進來、內容保留", Boolean(loaded) && loaded.reflections.some((item) => item.id === "legacy-old" && item.proudText === "很久以前"));
      // v35：同一位孩子、同月份已經有回顧時，範圍外也能編輯；別的孩子同月份、或同一位孩子別的範圍外月份照樣拒絕
      const editOld = (profileId, value) => { try { const out = ledgerOps.applyOp(clone(legacy), { type: "saveMonthlyReflection", input: { profileId, month: value, proudText: "改寫" } }, fixed); return out.state.reflections.filter((item) => item.month === value).map((item) => `${item.id === "legacy-old" ? "舊那筆" : "新的"}:${item.proudText}`).join(); } catch (e) { return e.message; } };
      assertEqual("回顧（v35）：範圍外的既有回顧可以編輯（改的是那一筆、不多一筆）；同一位孩子別的範圍外月份、別的孩子同月份照樣拒絕",
        [editOld(kid().id, "2019-03"), editOld(kid().id, "2019-04"), editOld(sister().id, "2019-03")], ["舊那筆:改寫", "回顧的月份不對", "回顧的月份不對"]);
    }

    // ---------- 13. 紀錄編輯與刪除保護 ----------
    await store.updateActivityRecord({
      action: "edit", activityId: allowanceActivity.id, label: "四月零用錢",
      note: "阿嬤給的", entryDate: "2026-04-05", parentPin: PARENT_PIN,
    });
    const editedActivity = state().activities.find((activity) => activity.id === allowanceActivity.id);
    assertEqual("紀錄編輯：名稱已改", editedActivity.label, "四月零用錢");
    assertEqual("紀錄編輯：日期已改", editedActivity.entryDate, "2026-04-05");
    await assertThrows("紀錄刪除：連結帳務的紀錄不給刪", "這筆紀錄連結其他帳務，請到對應的家長功能調整，避免餘額或持股失真",
      () => store.updateActivityRecord({ action: "delete", activityId: buyActivity.id, parentPin: PARENT_PIN }));

    // ---------- 14. 每月存錢獎勵 ----------
    assertEqual("每月獎勵：第一次會發放", await store.ensureMonthlySavingsRewards(), true);
    // v22：第 13 段把 30 元那筆零用錢改到 2026-04-05，所以 4 月以後忘記開 app 的月份會補發（金額跟著執行月份變）；
    // 本月照原規則＝(目前 100 元＋本次補發)×10%
    const kidRewards = state().activities.filter((activity) => activity.profileId === kid().id && activity.kind === "reward");
    const thisMonthReward = kidRewards.find((activity) => activity.operationId === `reward:${kid().id}:${month}`);
    const backfillSum = kidRewards.filter((activity) => activity !== thisMonthReward).reduce((sum, activity) => sum + activity.amount, 0);
    assertEqual("每月獎勵：本月＝(100＋補發)×10%", thisMonthReward.amount, Math.min(100, Math.floor((100 + backfillSum) * 0.1)));
    assertEqual("每月獎勵：爸媽銀行 100＋補發＋本月", kid().bankBalance, 100 + backfillSum + thisMonthReward.amount);
    // 不靠上面算式的對照：4 月 1 號前沒錢不補；5 月起 1 號前都有 30 元以上，每個月都要補，最多往回到本月前 11 個月
    const expectedBackfill = [];
    for (let m = shiftMonth(month, -11) > "2026-05" ? shiftMonth(month, -11) : "2026-05"; m < month; m = shiftMonth(m, 1)) expectedBackfill.push(m);
    assertEqual("每月獎勵：補發的月份剛好是 5 月（或本月前 11 個月）到上個月",
      kidRewards.filter((activity) => activity !== thisMonthReward).map((activity) => activity.operationId.split(":")[2]).sort(), expectedBackfill);
    assertEqual("每月獎勵：同一個月不會再發", await store.ensureMonthlySavingsRewards(), false);
    await assertThrows("每月獎勵：爸媽銀行不足 10 元", "爸媽銀行累積到 10 元後就能得到獎勵",
      () => store.addTransaction({ profileId: sister().id, kind: "reward", parentPin: PARENT_PIN }));

    // ---------- 15. 其他規則 ----------
    await assertThrows("花園：不支援的樹種", "找不到這個樹種或花種",
      () => store.updateGardenSpecies({ profileId: kid().id, gardenSpecies: "cactus" }));
    store.updateGardenSpecies({ profileId: kid().id, gardenSpecies: "daisy" });
    assertEqual("花園：樹種存在 profile 上", kid().gardenSpecies, "daisy");
    await assertThrows("比例：必須是 5 的倍數", "預先儲蓄比例請以 5% 為單位，設定在 0% 到 100% 之間",
      () => store.updateSavingsRate({ savingsRate: 33, parentPin: PARENT_PIN }));
    await assertThrows("小朋友：留下紀錄的不能移除", "這位小朋友已經有紀錄，不能移除",
      () => store.removeProfile({ profileId: kid().id, parentPin: PARENT_PIN }));
    assertEqual("紀錄類型名稱表", [KIND_NAMES.allowance, KIND_NAMES["savings-transfer"], KIND_NAMES.harvest], ["零用錢", "自主存錢", "過年收成"]);

    // ---------- 16. derive 與分頁 ----------
    const view = derive(state());
    const viewKid = view.profiles.find((profile) => profile.name === "小明");
    assertEqual("derive：本月已領獎勵", viewKid.rewardClaimedThisMonth, true);
    assertEqual("derive：短期夢想餘額等於撲滿", viewKid.shortDreamBalance, kid().spendingBalance);
    assertEqual("derive：存給未來的本金", viewKid.futurePrincipal, 2900);
    assertEqual("derive：不會寫回 state", kid().futurePrincipal, undefined);
    const page = store.getActivitiesPage({ profileId: kid().id, kind: "allowance", offset: 0, limit: 40 });
    assertEqual("分頁：零用錢兩筆", page.total, 2);
    assertEqual("分頁：沒有下一頁", page.nextOffset, null);
    const search = store.getActivitiesPage({ profileId: kid().id, query: "樂高", kind: "all" });
    assertEqual("分頁：關鍵字搜尋", search.activities.map((activity) => activity.label), ["完成夢想：買樂高"]);

    // ---------- 17. 匯出後 normalize 能通過 ----------
    const envelope = backup.exportEnvelope(state());
    assertEqual("匯出：信封格式", [envelope.format, envelope.version], ["money-island-backup", 1]);
    const normalized = normalize(envelope);
    assertEqual("匯出：normalize 通過且內容相同", core(normalized), core(state()));
    assert("匯出：裸 state 也能 normalize", Boolean(normalize(clone(state()))));
    const summary = backup.inspect(envelope);
    assertEqual("檢查：摘要筆數", [summary.counts.profiles, summary.counts.holdings, summary.portable], [2, 1, false]);

    // ---------- 18. normalize 反例 ----------
    const duplicated = clone(envelope);
    duplicated.state.profiles.push(clone(duplicated.state.profiles[0]));
    await assertThrows("反例：重複的孩子 ID", "備份檔內容不正確：孩子 ID重複", () => normalize(duplicated));
    const orphan = clone(envelope);
    orphan.state.activities[0].profileId = "not-a-real-profile";
    await assertThrows("反例：孤兒 profileId", "備份檔內容不正確：紀錄連到不存在的孩子", () => normalize(orphan));
    const badRate = clone(envelope);
    badRate.state.savingsRate = 33;
    await assertThrows("反例：比例不是 5 的倍數", "備份檔內容不正確：預先儲蓄比例必須以 5% 為單位", () => normalize(badRate));
    const badFormat = clone(envelope);
    badFormat.format = "something-else";
    await assertThrows("反例：不支援的備份格式", "備份檔版本不支援，請使用網站下載的 JSON 檔案", () => normalize(badFormat));
    const badDate = clone(envelope);
    badDate.state.activities[0].entryDate = "2026-02-30";
    await assertThrows("反例：不存在的日期", "備份檔內容不正確：紀錄日期不是有效日期", () => normalize(badDate));
    const orphanHolding = clone(envelope);
    orphanHolding.state.holdings[0].profileId = "not-a-real-profile";
    await assertThrows("反例：持股連到不存在的孩子", "備份檔內容不正確：持股連到不存在的孩子", () => normalize(orphanHolding));

    // ---------- 19. 可攜備份匯出後再還原回來相等 ----------
    const before = core(state());
    const portable = backup.exportPortableEnvelope(state());
    assertEqual("可攜備份：格式", [portable.format, portable.photos.length], ["money-island-portable-backup", 0]);
    const portableSummary = backup.inspect(portable);
    assertEqual("可攜備份：inspect 認得出來", [portableSummary.portable, portableSummary.photoCount], [true, 0]);
    await backup.restore(portable);
    assertEqual("可攜備份：還原後與匯出前相等", core(state()), before);
    assertEqual("可攜備份：還原會留下提交理由", db.lastReason(), "已由上傳檔案還原");

    // 舊站格式：頭像是 /api/profile-photo 但沒有對應照片 → 用 🙂
    const legacy = clone(portable);
    legacy.state.profiles[0].avatar = "/api/profile-photo?profileId=old&v=1";
    await assertThrows("可攜備份：缺照片內容會被擋下",
      `備份檔內容不正確：${legacy.state.profiles[0].name}缺少照片內容`, () => backup.inspect(legacy));
    const legacyStandard = clone(envelope);
    legacyStandard.state.profiles[0].avatar = "/api/profile-photo?profileId=old&v=1";
    await backup.restore(legacyStandard);
    assertEqual("舊站頭像：沒有照片就換成 🙂", state().profiles[0].avatar, "🙂");

    // ================= 批 1 資料安全（2026-10-05）=================
    // 每一條都是「修之前會失敗、修之後通過」。用到的假資料庫／假網路在 dev/fakes.js。
    // month（台北時間的本月）沿用第 12 段宣告的那一個
    const previousMonth = (() => {
      const [y, m] = month.split("-").map(Number);
      return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
    })();
    const twoKids = () => freshState({ familyName: "批一測試家", kidNames: ["阿甲", "阿乙"], savingsRate: 30 });
    const kidNamed = (name) => store.getState().profiles.find((profile) => profile.name === name);
    const validEnvelope = clone(envelope);

    // ---------- B1-2. 換帳本前一定先存「還原前」快照 ----------
    await section("B1-2 還原前快照", async () => {
      db.reset();
      store.hydrate(normalize(clone(validEnvelope)));
      await store.addTransaction({ profileId: kid().id, kind: "allowance", amount: 100, operationId: "selftest-b1-just-recorded" });
      await store.replaceState(normalize(clone(validEnvelope)), "測試還原");
      const preRestore = db.snapshots.filter((item) => item.preRestore);
      assertEqual("還原前快照：換帳本前存了一份", preRestore.length, 1);
      assert("還原前快照：剛記的那一筆在快照裡", preRestore[0] && preRestore[0].raw.includes("selftest-b1-just-recorded"));
      assertEqual("還原前快照：理由是「還原前」", preRestore[0] && preRestore[0].reason, "還原前");
      assert("還原前快照：之後才換成新的帳本", !store.getState().activities.some((item) => item.operationId === "selftest-b1-just-recorded"));

      await store.addTransaction({ profileId: kid().id, kind: "allowance", amount: 100, operationId: "selftest-b1-keep-me" });
      const beforeFailed = core(store.getState());
      db.control.failSnapshot = true;
      await assertThrows("還原前快照：存不進去就中止還原",
        "沒辦法先把目前的帳本另存一份快照，為了安全已經停止，帳本沒有被換掉；請先到家長區下載一份備份再試",
        () => store.replaceState(normalize(clone(validEnvelope)), "不該發生的還原"));
      assertEqual("還原前快照：中止後帳本一字未動", core(store.getState()), beforeFailed);
      await assertThrows("還原前快照：上傳備份檔還原也一樣中止",
        "沒辦法先把目前的帳本另存一份快照，為了安全已經停止，帳本沒有被換掉；請先到家長區下載一份備份再試",
        () => backup.restore(clone(validEnvelope)));
      assertEqual("還原前快照：備份檔還原中止後帳本一字未動", core(store.getState()), beforeFailed);
      db.control.failSnapshot = false;

      store.hydrate(null);
      db.control.broken = true;
      db.control.keepBroken = false;
      await assertThrows("讀不出來的帳本：留存不了就不另建",
        store.BROKEN_NOT_PRESERVED,
        () => store.replaceState(twoKids(), "建立新帳本"));
      assertEqual("讀不出來的帳本：沒留存就維持原狀", store.getState(), null);
      db.control.keepBroken = true;
      await store.replaceState(twoKids(), "建立新帳本");
      assert("讀不出來的帳本：另建前先留存原始內容", db.control.preserved >= 2 && Boolean(store.getState()));
      db.reset();
    });

    // ---------- B1-3. 存檔失敗要回報，不准說記好了 ----------
    await section("B1-3 存檔失敗", async () => {
      db.reset();
      store.hydrate(twoKids());
      let notified = 0;
      const unsubscribe = store.subscribe(() => { notified += 1; });
      db.control.failSave = true;
      await assertThrows("存檔失敗：commit 丟錯，不會走成功那條路",
        "存不進去（測試）。剛剛的改動還在畫面上，但還沒存進這台裝置，關掉 app 就會不見；請先到家長區下載備份",
        () => store.addTransaction({ profileId: kidNamed("阿甲").id, kind: "allowance", amount: 100, operationId: "selftest-b1-save-fail" }));
      assert("存檔失敗：照樣通知重繪（頁首標記才會出現）", notified > 0);
      unsubscribe();
      db.reset();
    });

    // ---------- 真的 db.js（用假 localStorage／IndexedDB） ----------
    const realDb = await import("../js/db.js?real");
    await realDb.listSnapshots();      // 先把假資料庫開起來快取住：之後 db.js 自己排的快照也只會寫進假的

    await section("B1-3 頁首常駐標記", async () => {
      const shellOf = () => String(common.appShell({ page: "home", title: "首頁", ctx: { profiles: [], profile: null }, body: "" }));
      fakes.storage.quota = 200;
      assertEqual("真 db：容量滿了 save 回報失敗", realDb.save(clone(validEnvelope.state), "測試"), false);
      assert("真 db：記得失敗原因", realDb.saveError().length > 0);
      assertEqual("提示：存檔失敗時成功訊息改成錯誤", common.savedStatus(validEnvelope.state, "零用錢已經記在帳本裡").tone, "error");
      assert("頁首：存檔失敗時有常駐標記", shellOf().includes("save-error-flag"));
      // 2026-12 孩子裝置驗收：孩子裝置的標記不畫「去備份」（指去家長區，孩子裝置進不去）；家長裝置照舊
      common.setChildDeviceProvider(() => true);
      const kidShell = shellOf();
      common.setChildDeviceProvider(null);
      const parentShell = shellOf();
      assertEqual("頁首（孩子裝置）：有常駐標記、沒有「去備份」與家長區連結；家長裝置照舊有「去備份」",
        [kidShell.includes("save-error-flag"), kidShell.includes("去備份"), (/<p class="save-error-flag"[^]*?<\/p>/.exec(kidShell) || [""])[0].includes("#/parent"), parentShell.includes("去備份")], [true, false, false, true]);
      fakes.storage.quota = Infinity;
      assertEqual("真 db：容量回來就存得進去", realDb.save(clone(validEnvelope.state), "測試"), true);
      assertEqual("頁首：存成功後標記消失", shellOf().includes("save-error-flag"), false);
      assertEqual("提示：存成功後照常說記好了", common.savedStatus(validEnvelope.state, "零用錢已經記在帳本裡").tone, "success");
    });

    await section("B1-7 讀不出來的帳本", async () => {
      fakes.storage.setItem("money-island.v1", "{壞掉的 JSON");
      assertEqual("真 db：壞 JSON 讀不出來", realDb.load(), null);
      assert("真 db：記得帳本讀不出來", realDb.hasBrokenLedger());
      realDb.load();
      realDb.load();
      assertEqual("真 db（驗收 #3）：原始內容留存成功", await realDb.ensureBrokenPreserved(), true);
      const brokenCopies = () => fakes.idb.dump("money_island_broken", "ledgers").sort((a, b) => a.ts - b.ts).map((record) => record.raw);
      assertEqual("真 db（驗收 #3）：開三次也只留一份原始內容（存在 IndexedDB）", brokenCopies(), ["{壞掉的 JSON"]);
      assertEqual("真 db（驗收 #3）：不再佔 localStorage", fakes.storage.keys().filter((key) => key.startsWith("money-island.v1.broken")), []);
      assertEqual("真 db（驗收 #3）：出路畫面看得到已留存", realDb.brokenCopyStatus(), "preserved");
      for (const raw of ["{第二份壞掉", "{第三份壞掉", "{第四份壞掉"]) {
        fakes.storage.setItem("money-island.v1", raw);
        realDb.load();
        await realDb.ensureBrokenPreserved();
      }
      assertEqual("真 db（驗收 #6）：後來壞掉的不會蓋掉先前那份，最多留最近 3 份", brokenCopies(), ["{第二份壞掉", "{第三份壞掉", "{第四份壞掉"]);
      fakes.idb.control.failOpen = true;
      fakes.storage.setItem("money-island.v1", "{留存不了的那一份");
      realDb.load();
      assertEqual("真 db（驗收 #3）：IndexedDB 也不行就回報沒有安全副本", await realDb.ensureBrokenPreserved(), false);
      assertEqual("真 db（驗收 #3）：出路畫面據此要求先下載", realDb.brokenCopyStatus(), "failed");
      realDb.markBrokenDownloaded(realDb.brokenRaw());
      assertEqual("真 db（驗收 #3）：家長下載走之後才准換帳本", await realDb.ensureBrokenPreserved(), true);
      fakes.idb.control.failOpen = false;
      const missing = clone(validEnvelope.state);
      delete missing.activities;
      fakes.storage.setItem("money-island.v1", JSON.stringify(missing));
      assertEqual("真 db：合法 JSON 缺陣列也當成讀不出來", realDb.load(), null);
      assert("真 db：缺陣列有說原因", realDb.loadError().includes("activities"));
      const loose = clone(validEnvelope.state);
      loose.savingsRate = 33;
      fakes.storage.setItem("money-island.v1", JSON.stringify(loose));
      const opened = realDb.load();
      assert("真 db：規則不過但結構完整的帳本照常打開（不比修之前嚴）", Boolean(opened) && !realDb.hasBrokenLedger());
      assertEqual("開機讀帳本：coerceLedger 通過時回傳整理過的帳本", coerceLedger(clone(validEnvelope.state)).meta.selectedProfileId, validEnvelope.state.profiles[0].id);
      fakes.storage.removeItem("money-island.v1");
    });

    await section("B1-2 快照清理與寫入", async () => {
      for (let index = 0; index < 4; index += 1) {
        assertEqual(`還原前快照 ${index + 1}：寫入成功`, await realDb.takeSnapshot(validEnvelope.state, "還原前", { preRestore: true }), true);
      }
      for (let index = 0; index < 22; index += 1) await realDb.takeSnapshot(validEnvelope.state, "測試");
      const left = fakes.idb.dump("money_island", "snapshots");
      const preLeft = left.filter((record) => record.kind === "pre-restore");
      assertEqual("快照清理：固定保留最近 3 份「還原前」", preLeft.length, 3);
      assert("快照清理：一般快照照樣留最近 20 份", left.length - preLeft.length >= 20);
      await Promise.all([realDb.takeSnapshot(validEnvelope.state, "同時一"), realDb.takeSnapshot(validEnvelope.state, "同時二")]);
      const reasons = fakes.idb.dump("money_island", "snapshots").map((record) => record.reason);
      assert("快照：同一毫秒存兩份不會互蓋", reasons.includes("同時一") && reasons.includes("同時二"));
      fakes.idb.control.failWrites = true;
      assertEqual("快照：寫不進去要回報失敗", await realDb.takeSnapshot(validEnvelope.state, "測試"), false);
      fakes.idb.control.failWrites = false;
      await assertThrows("快照（#8）：找不到那一份就丟錯，不說已還原", "找不到這份快照，可能已經被清掉了", () => realDb.restoreSnapshot(1));
      const newest = (await realDb.listSnapshots())[0];
      assertEqual("快照：讀得回來", (await realDb.restoreSnapshot(newest.ts)).family.id, validEnvelope.state.family.id);
    });

    await section("B1-4 另一個分頁改了帳本", async () => {
      let changes = 0;
      realDb.watchExternalChanges(() => { changes += 1; });
      window.dispatchEvent(new StorageEvent("storage", { key: "money-island.v1" }));
      window.dispatchEvent(new StorageEvent("storage", { key: "money-island-profile" }));
      window.dispatchEvent(new StorageEvent("storage", { key: null }));
      assertEqual("分頁：只有帳本那把鑰匙（或整個清空）才重讀", changes, 2);
    });

    // ---------- B1-1、B1-15、B1-2. 雲端 ----------
    const GIST_KEY = "money-island.v1.gist";
    const connectGist = (extra = {}) => {
      fakes.storage.setItem(GIST_KEY, JSON.stringify({ token: "selftest-token", gistId: "selftest-gist", lastSyncAt: null, lastError: null, remoteStamp: "2026-01-01T00:00:00Z", ...extra }));
      gist.loadGist();
    };
    await section("B1-1 壞帳本不上傳", async () => {
      connectGist();
      const net = installFakeFetch((url, options) => (String(options.method || "GET").toUpperCase() === "PATCH"
        ? jsonResponse(200, { id: "selftest-gist", updated_at: "2026-01-02T00:00:00Z" })
        : jsonResponse(200, { id: "selftest-gist", updated_at: "2026-01-01T00:00:00Z", files: {} })));
      try {
        store.hydrate(null);
        assertEqual("雲端：帳本讀不出來（null）不上傳", await gist.syncCloud(), false);
        const bad = clone(validEnvelope.state);
        bad.savingsRate = 33;
        store.hydrate(bad);
        assertEqual("雲端：還原不回來的帳本不上傳", await gist.syncCloud(), false);
        assertEqual("雲端：完全沒有 PATCH／POST", net.calls.filter((call) => call.method !== "GET").length, 0);
        assertEqual("雲端（驗收 #5）：驗證不過時狀態寫「暫停上傳」，不寫稍後重試", common.backupStatusText({ latestBackup: null }), "等待第一次儲存 · 雲端暫停上傳");
        assert("雲端（驗收 #5）：家長區面板寫出原因與下一步", gist.renderGistPanel().includes("帳本有地方不對，暫停上傳；請先下載原始內容"));
        assertEqual("雲端（驗收 #5）：記帳後的提示也一樣", common.savedStatus({}, "記好了").message, "記好了；帳本有地方不對，暫停上傳；請先下載原始內容");
        store.hydrate(normalize(clone(validEnvelope)));
        assertEqual("雲端：好帳本照常上傳", await gist.syncCloud(), true);
        assertEqual("雲端：好帳本真的送出 PATCH", net.calls.filter((call) => call.method === "PATCH").length, 1);
      } finally {
        net.restore();
        gist.disconnect();
      }
    });

    await section("B1-15 連線時不蓋掉本機的夢想", async () => {
      const cloudState = normalize(clone(validEnvelope));
      const cloudFile = { "money-island-backup.json": { content: JSON.stringify(cloudState) } };
      const net = installFakeFetch((url) => {
        if (url.includes("/gists?per_page")) return jsonResponse(200, [{ id: "cloud-gist", files: cloudFile }]);
        if (url.endsWith("/gists/cloud-gist")) return jsonResponse(200, { id: "cloud-gist", updated_at: "2026-01-03T00:00:00Z", files: cloudFile });
        return jsonResponse(404, {});
      });
      try {
        db.reset();
        store.hydrate(twoKids());
        await store.updateDreamJar({ action: "create", profileId: kidNamed("阿甲").id, title: "存錢買書", kind: "short", targetAmount: 300 });
        const withDream = await gist.connect("selftest-token");
        assertEqual("雲端連線：本機只有夢想、沒有紀錄，也要讓家長選", withDream.mode, "conflict");
        assertEqual("雲端連線：本機的夢想還在", store.getState().dreamJars.length, 1);

        db.control.failSnapshot = true;
        assertEqual("雲端拍板：還原前快照存不進去就不換", await gist.adoptCloud(), false);
        assertEqual("雲端拍板：沒換掉本機", store.getState().dreamJars.length, 1);
        db.control.failSnapshot = false;
        assertEqual("雲端拍板：快照存好才改用雲端", await gist.adoptCloud(), true);
        assertEqual("雲端拍板：換之前存了還原前快照", db.snapshots.filter((item) => item.preRestore).length, 1);
        assertEqual("雲端拍板：已換成雲端那份", store.getState().family.id, cloudState.family.id);

        const armedPull = await gist.pullFromCloud();
        assert("雲端拿回：第一按只讀不換", Boolean(armedPull && armedPull.armed));
        store.hydrate(twoKids());
        const localFamily = store.getState().family.id;
        const tooSoon = await gist.pullFromCloud();
        assert("雲端拿回（驗收 #4）：600ms 內的第二按當成連點，不換", Boolean(tooSoon && tooSoon.tooSoon) && store.getState().family.id === localFamily);
        assertEqual("雲端拿回（驗收 #4）：連點之後仍在等第二按", gist.armState("pull"), "warming");
        await wait(650);
        assertEqual("雲端拿回（驗收 #10）：600ms 後才進入「再按一次」", gist.armState("pull"), "armed");
        db.control.failSnapshot = true;
        const failedPull = await gist.pullFromCloud();
        assert("雲端拿回：還原前快照存不進去就取消", Boolean(failedPull && failedPull.error));
        assertEqual("雲端拿回：取消後本機沒被換掉", store.getState().family.id, localFamily);
        db.control.failSnapshot = false;
        gist.disconnect();

        store.hydrate(twoKids());
        await store.updateDreamJar({ action: "create", profileId: kidNamed("阿甲").id, title: "存錢買書", kind: "short", targetAmount: 300 });
        await gist.connect("selftest-token");
        db.control.failSave = true;
        assertEqual("雲端拍板：改用雲端後存不進去要回報失敗", await gist.adoptCloud(), false);
        assertEqual("雲端拍板：存不進去就凍結上傳，不拿舊資料蓋雲端", gist.cloudInfo().pending, true);
        db.control.failSave = false;
        gist.disconnect();

        db.reset();
        store.hydrate(twoKids());
        const blank = await gist.connect("selftest-token");
        assertEqual("雲端連線：真的空白才直接拿回", blank.mode, "pulled");
        assertEqual("雲端連線：直接拿回前也存了還原前快照", db.snapshots.filter((item) => item.preRestore).length, 1);
      } finally {
        net.restore();
        gist.disconnect();
      }
    });

    // ---------- B1-10. 危險按鈕與確認框 ----------
    await section("B1-10 刪除雲端備份要真的按兩次", async () => {
      store.hydrate(normalize(clone(validEnvelope)));
      connectGist();
      const net = installFakeFetch((url, options) => (String(options.method || "GET").toUpperCase() === "DELETE"
        ? jsonResponse(204) : jsonResponse(200, {})));
      const panel = document.createElement("div");
      panel.setAttribute("data-gist-root", "");
      document.body.append(panel);
      try {
        panel.innerHTML = gist.renderGistPanel();
        gist.mountGistPanel(panel);
        const deleteButton = () => panel.querySelector('[data-gist="delete"]');
        deleteButton().click();
        deleteButton().click();
        await wait(30);
        assertEqual("刪除雲端備份：連點兩下不會執行", net.calls.filter((call) => call.method === "DELETE").length, 0);
        assertEqual("兩段確認（驗收 #10）：武裝後 600ms 內寫「稍等…」而且不能按", [deleteButton().textContent, deleteButton().disabled], ["稍等…", true]);
        panel.innerHTML = gist.renderGistPanel();      // 模擬家長區整頁重繪
        assertEqual("兩段確認（驗收 #10）：稍等期間重繪也一樣", [deleteButton().textContent, deleteButton().disabled], ["稍等…", true]);
        await wait(650);
        assertEqual("兩段確認（驗收 #10）：600ms 後才變「再按一次」並恢復可按", [deleteButton().textContent, deleteButton().disabled], ["再按一次：真的刪除雲端備份", false]);
        panel.innerHTML = gist.renderGistPanel();      // 模擬家長區整頁重繪
        assertEqual("刪除雲端備份：重繪後仍看得到「再按一次」", deleteButton().textContent, "再按一次：真的刪除雲端備份");
        deleteButton().click();
        await wait(50);
        assertEqual("刪除雲端備份：看到提示再按才刪", net.calls.filter((call) => call.method === "DELETE").length, 1);
      } finally {
        panel.remove();
        net.restore();
        gist.disconnect();
      }
    });

    await section("B1-10 確認框不會被背景重繪關掉", async () => {
      const modalRoot = document.createElement("div");
      modalRoot.id = "modal-root";
      document.body.append(modalRoot);
      try {
        const answer = common.confirmDialog("測試用的確認框");
        common.closeModal("rerender");
        assert("確認框：背景重繪後還開著", common.isModalOpen());
        const okButton = modalRoot.querySelector("[data-confirm-ok]");
        await wait(common.CONFIRM_WARMUP_MS + 50);     // 驗收 C1：確定鈕先停用 600ms
        if (okButton) okButton.click(); else common.closeModal();
        assertEqual("確認框：重繪後按確定仍算確定", await answer, true);
      } finally {
        common.closeModal();
        modalRoot.remove();
      }
    });

    // ---------- B1-5. 已完成夢想改成長期 ----------
    await section("B1-5 夢想改類型與匯出前驗證", async () => {
      db.reset();
      store.hydrate(twoKids());
      const owner = () => kidNamed("阿甲");
      await store.addTransaction({ profileId: owner().id, kind: "allowance", amount: 10000, operationId: "selftest-b1-dream-allowance" });
      await store.addInvestmentPurchase({ profileId: owner().id, symbol: "0050", name: "元大台灣 50", category: "ETF", units: 10, totalCost: 3000, operationId: "selftest-b1-dream-buy", parentPin: PARENT_PIN });
      await store.updateDreamJar({ action: "create", profileId: owner().id, title: "買故事書", kind: "short", targetAmount: 200 });
      const jar = () => store.getState().dreamJars.find((item) => item.title === "買故事書");
      const holdingId = store.getState().holdings[0].id;
      await store.recordAnnualHarvest({ profileId: owner().id, holdingId, soldUnits: 0.5, netProceeds: 100, saleDate: taipeiDate(), destinationDreamId: jar().id, parentPin: PARENT_PIN });
      await store.updateDreamJar({ action: "complete", profileId: owner().id, dreamId: jar().id, completedAmount: 200, parentPin: PARENT_PIN });
      await store.updateDreamJar({
        action: "update-completed", profileId: owner().id, dreamId: jar().id, title: "買故事書", kind: "long",
        targetAmount: 200, completedAmount: 200, createdAt: jar().createdAt, completedAt: jar().completedAt, parentPin: PARENT_PIN,
      });
      assertEqual("夢想改長期：指向它的收成目的地已清掉", store.getState().harvests[0].destinationDreamId, null);
      assert("夢想改長期：帳本照樣還原得回來", Boolean(normalize(clone(store.getState()))));
      assert("夢想改長期：照樣匯出得了", Boolean(backup.exportEnvelope(store.getState())));
      const broken = clone(store.getState());
      broken.harvests[0].destinationDreamId = broken.dreamJars[0].id;
      let exportError = "";
      try { backup.exportEnvelope(broken); } catch (error) { exportError = error.message; }
      assert("匯出前驗證：對不起來的帳本先不匯出", exportError.startsWith("這份帳本有資料對不起來，匯出的檔案會還原不回來"), `實際：${exportError || "沒有擋下"}`);
      let portableError = "";
      try { backup.exportPortableEnvelope(broken); } catch (error) { portableError = error.message; }
      assert("匯出前驗證：完整可攜備份也一樣", portableError.startsWith("這份帳本有資料對不起來"), `實際：${portableError || "沒有擋下"}`);
    });

    // ---------- B1-6. 行情回來時帳本已經換了 ----------
    await section("B1-6 行情途中換帳本", async () => {
      db.reset();
      store.hydrate(twoKids());
      const buyer = kidNamed("阿甲");
      await store.addTransaction({ profileId: buyer.id, kind: "allowance", amount: 10000, operationId: "selftest-b1-quote-allowance" });
      await store.addInvestmentPurchase({ profileId: buyer.id, symbol: "0050", name: "元大台灣 50", category: "ETF", units: 10, totalCost: 1000, operationId: "selftest-b1-quote-buy", parentPin: PARENT_PIN });
      const familyA = clone(store.getState());
      const otherFamily = twoKids();
      let swapTo = otherFamily;
      const payload = { stat: "OK", title: "115年10月 0050 元大台灣50 日收盤價及月平均收盤價", fields: ["日期", "收盤價"], data: [["115/10/01", "120.00"], ["月平均收盤價", "120.00"]] };
      const net = installFakeFetch(() => {
        if (swapTo) { store.hydrate(swapTo); swapTo = null; }
        return jsonResponse(200, payload);
      });
      try {
        await assertThrows("行情：途中換成別的帳本就整批放棄", "讀取收盤價的途中帳本換過了，這次的收盤價沒有寫入，請再更新一次",
          () => store.refreshTwseClosingPrices({ mode: "auto" }));
        assertEqual("行情：新帳本沒有被寫進孤兒市值紀錄", store.getState().activities.filter((item) => item.kind === "market-update").length, 0);

        store.hydrate(clone(familyA));
        swapTo = clone(familyA);       // 同一份帳本被另一個分頁重讀過（不同物件）
        await store.refreshTwseClosingPrices({ mode: "auto" });
        const liveHolding = store.getState().holdings[0];
        assertEqual("行情：同一份帳本重讀過，寫進現在那一份", [liveHolding.quotePrice, liveHolding.marketValue], [120, 1200]);
        assertEqual("行情：市值紀錄在現在那一份裡", store.getState().activities.filter((item) => item.kind === "market-update").length, 1);
      } finally {
        net.restore();
      }
    });

    // ---------- B1-9. 證交所欄位 ----------
    await section("B1-9 證交所欄位對位", async () => {
      const base = { stat: "OK", title: "115年10月 0050 元大台灣50 日收盤價及月平均收盤價" };
      assertEqual("行情欄位：照順序取收盤價", parseStockDayAvg({ ...base, fields: ["日期", "收盤價"], data: [["115/10/01", "112.90"]] }, "0050").price, 112.9);
      assertEqual("行情欄位：欄位對調也取對", parseStockDayAvg({ ...base, fields: ["收盤價", "日期"], data: [["112.90", "115/10/01"]] }, "0050").price, 112.9);
      assertEqual("行情欄位：多了成交量也不會拿去當價格",
        parseStockDayAvg({ ...base, fields: ["日期", "成交股數", "收盤價"], data: [["115/10/01", "12,345,678", "112.90"]] }, "0050").price, 112.9);
      await assertThrows("行情欄位：找不到收盤價這一欄就不寫入", "證交所行情格式不正確",
        () => parseStockDayAvg({ ...base, fields: ["日期", "成交股數"], data: [["115/10/01", "12,345,678"]] }, "0050"));
      assertEqual("行情欄位：價格離譜（超過 10 萬元）不採用",
        parseStockDayAvg({ ...base, fields: ["日期", "收盤價"], data: [["115/10/01", "12,345,678"]] }, "0050"), null);
    });

    // ---------- B1-13. Number.isFinite 防護 ----------
    await section("B1-13 數字防護", async () => {
      db.reset();
      store.hydrate(twoKids());
      const someone = () => kidNamed("阿甲");
      await assertThrows("防護：零用錢不是數字", "請輸入正確的零用錢金額",
        () => store.addTransaction({ profileId: someone().id, kind: "allowance", amount: "abc", operationId: "selftest-b1-nan-1" }));
      await assertThrows("防護：花費不是數字", "可花零用錢不夠喔",
        () => store.addTransaction({ profileId: someone().id, kind: "spend", amount: Number.NaN, operationId: "selftest-b1-nan-2" }));
      await assertThrows("防護：多存不是數字", "請輸入想多存的金額",
        () => store.updateSavingsTransfer({ action: "request", profileId: someone().id, amount: "abc", operationId: "selftest-b1-nan-3" }));
      await assertThrows("防護：小專案報酬不是數字", "小專案報酬請設定在 10 到 500 元之間",
        () => store.updateFamilyProject({ action: "create", title: "掃地一週", description: "每天晚餐後掃客廳。", reward: "abc", parentPin: PARENT_PIN }));
      await assertThrows("防護：夢想目標不是數字", "夢想目標請設定在 50 到 1,000 萬元之間",
        () => store.updateDreamJar({ action: "create", profileId: someone().id, title: "買球拍", kind: "short", targetAmount: "abc" }));
      assertEqual("防護：擋下之後餘額不是 NaN", [someone().spendingBalance, someone().bankBalance], [0, 0]);
      assertEqual("防護：擋下之後沒有多出紀錄", store.getState().activities.length + store.getState().savingsTransfers.length, 0);
    });

    // ---------- B1-14. 每月獎勵邊界 ----------
    await section("B1-14 每月獎勵", async () => {
      db.reset();
      store.hydrate(twoKids());
      const first = () => kidNamed("阿甲");
      const second = () => kidNamed("阿乙");
      await store.addTransaction({ profileId: first().id, kind: "allowance", amount: 1000, operationId: "selftest-b1-reward-a" });
      await store.addTransaction({ profileId: second().id, kind: "allowance", amount: 1000, operationId: "selftest-b1-reward-b" });
      // 上個月的獎勵被家長把日期改到這個月：這個月的獎勵照樣要發
      store.getState().activities.push({
        id: "selftest-b1-old-reward", profileId: first().id, kind: "reward", label: "爸媽存錢獎勵", amount: 10,
        spendDelta: 0, bankDelta: 0, marketDelta: 0, note: "", entryDate: `${previousMonth}-01`, source: "system",
        operationId: `reward:${first().id}:${previousMonth}`, createdAt: new Date().toISOString(),
      });
      await store.updateActivityRecord({ action: "edit", activityId: "selftest-b1-old-reward", label: "爸媽存錢獎勵", note: "", entryDate: taipeiDate(), parentPin: PARENT_PIN });
      // 家長手動發的獎勵刪掉了：這個月不會再自動補發
      await store.addTransaction({ profileId: second().id, kind: "reward", parentPin: PARENT_PIN });
      const manual = store.getState().activities.find((item) => item.profileId === second().id && item.kind === "reward");
      await store.updateActivityRecord({ action: "delete", activityId: manual.id, parentPin: PARENT_PIN });
      await store.ensureMonthlySavingsRewards();
      const rewardsOf = (profile) => store.getState().activities.filter((item) => item.profileId === profile.id && item.kind === "reward" && item.operationId === `reward:${profile.id}:${month}`);
      assertEqual("每月獎勵：別月獎勵改到這個月，這個月照樣發", rewardsOf(first()).length, 1);
      assertEqual("每月獎勵：刪掉的獎勵不會自動補發", rewardsOf(second()).length, 0);
      assertEqual("每月獎勵：刪掉後畫面仍算本月已領", derive(store.getState()).profiles.find((item) => item.id === second().id).rewardClaimedThisMonth, true);
      assert("每月獎勵：刪掉的紀錄留在備份裡", (normalize(clone(store.getState())).deletedRewardOperationIds || []).includes(`reward:${second().id}:${month}`));
      await assertThrows("每月獎勵：刪掉後家長也不能再手動領一次", "這個月的爸媽獎勵已經領過了",
        () => store.addTransaction({ profileId: second().id, kind: "reward", parentPin: PARENT_PIN }));
      db.reset();
    });

    // ---------- v22 每月存錢獎勵補發（作者拍板：每個月要有一次，忘記打開 app 的月份自動補發）----------
    await section("v22 每月獎勵補發", async () => {
      const NOW = "2026-12";
      // 一位小朋友的乾淨帳本；setup 用 add() 放紀錄，最後把爸媽銀行設成全部 bankDelta 的和（帳對得起來）
      const scenario = (setup) => {
        db.reset();
        const next = freshState({ familyName: "補發測試家", kidNames: ["補補"], savingsRate: 30 });
        const profile = next.profiles[0];
        let seq = 0;
        const add = (entryDate, bankDelta, extra = {}) => {
          seq += 1;
          next.activities.push({
            id: `selftest-v22-${seq}`, profileId: profile.id, kind: "allowance", label: "測試", amount: Math.abs(bankDelta),
            spendDelta: 0, bankDelta, marketDelta: 0, note: "", entryDate, source: "app",
            operationId: `selftest-v22-op-${seq}`, createdAt: `${entryDate}T04:00:00.000Z`, ...extra,
          });
        };
        const reward = (month, amount, extra = {}) => add(`${month}-01`, amount, { kind: "reward", label: "爸媽存錢獎勵", source: "system", operationId: `reward:${profile.id}:${month}`, ...extra });
        setup({ next, profile, add, reward });
        profile.bankBalance = next.activities.filter((item) => item.profileId === profile.id).reduce((sum, item) => sum + item.bankDelta, 0);
        store.hydrate(next);
        return profile.id;
      };
      const kidOf = (id) => store.getState().profiles.find((profile) => profile.id === id);
      const rewardsOf = (id) => store.getState().activities
        .filter((item) => item.profileId === id && item.kind === "reward")
        .sort((a, b) => (a.entryDate < b.entryDate ? -1 : 1))
        .map((item) => `${item.entryDate.slice(0, 7)}=${item.amount}`);

      // 純函式
      assertEqual("v22：shiftMonth 跨年", [shiftMonth("2026-12", -11), shiftMonth("2026-01", -1), shiftMonth("2025-12", 1)], ["2026-01", "2025-12", "2026-01"]);

      // 1. 9 月有、10、11 沒有、12 有：補 10、11；11 月的金額含 10 月補發；12 月已發的不改
      let id = scenario(({ add, reward }) => {
        add("2026-08-10", 500);
        reward("2026-09", 50, { source: "app" }); // 家長手動發的，操作碼同格式，算已發
        add("2026-10-15", 200);
        reward("2026-12", 60);
      });
      const gap = store.getState();
      assertEqual("v22：10 月 1 號前餘額＝810−200−60", bankBalanceBefore(gap, id, "2026-10-01"), 550);
      assertEqual("v22：11 月 1 號前餘額（還沒補 10 月）", bankBalanceBefore(gap, id, "2026-11-01"), 750);
      assertEqual("v22：11 月 1 號前餘額含本次較早月份的補發", bankBalanceBefore(gap, id, "2026-11-01", [{ entryDate: "2026-10-01", bankDelta: 55 }]), 805);
      assertEqual("v22：本次補發日期不早於該月 1 號的不算", bankBalanceBefore(gap, id, "2026-11-01", [{ entryDate: "2026-11-01", bankDelta: 55 }]), 750);
      assertEqual("v22：中間缺兩個月只補那兩個月", planMonthlySavingsRewards(gap, NOW).map((plan) => `${plan.month}=${plan.amount}`), ["2026-10=55", "2026-11=80"]);
      assertEqual("v22：ensure 回 true", await store.ensureMonthlySavingsRewards({ month: NOW }), true);
      assertEqual("v22：中間兩個月補上、8 月（建立月）1 號前沒錢不補、12 月維持 60", rewardsOf(id), ["2026-09=50", "2026-10=55", "2026-11=80", "2026-12=60"]);
      assertEqual("v22：爸媽銀行 810＋55＋80", kidOf(id).bankBalance, 945);
      const backfilled = store.getState().activities.find((item) => item.operationId === `reward:${id}:2026-10`);
      assertEqual("v22：補發紀錄的欄位", [backfilled.kind, backfilled.label, backfilled.entryDate, backfilled.source, backfilled.bankDelta, backfilled.spendDelta],
        ["reward", "爸媽存錢獎勵", "2026-10-01", "system", 55, 0]);
      assertEqual("v22：補發的備註", backfilled.note, "10 月忘記打開帳本時沒發到，這次補發；這是爸媽鼓勵好習慣的加碼，不是市場保證報酬");
      assertEqual("v22：存檔理由寫補了幾個月", store.getState().latestBackup.reason, "補發 2 個月的每月存錢獎勵");
      // 連跑兩次：第二次什麼都不動
      const afterFirst = core(store.getState());
      const savesBefore = db.calls.length;
      assertEqual("v22：第二次回 false", await store.ensureMonthlySavingsRewards({ month: NOW }), false);
      assertEqual("v22：第二次帳本一字不變", core(store.getState()), afterFirst);
      assertEqual("v22：第二次沒有存檔", db.calls.length, savesBefore);

      // 2. 建立月份（profile.createdAt）之前不補，即使更早就有紀錄
      id = scenario(({ profile, add }) => {
        profile.createdAt = "2026-10-20T02:00:00.000Z";
        add("2026-05-03", 200);
        add("2026-10-20", 300);
      });
      await store.ensureMonthlySavingsRewards({ month: NOW });
      assertEqual("v22：從建立月份 10 月起算（10 月 1 號前 200→20、11 月 520→52、本月 572→57）", rewardsOf(id), ["2026-10=20", "2026-11=52", "2026-12=57"]);
      // 沒有 createdAt：用最早一筆紀錄的月份
      id = scenario(({ add }) => { add("2026-10-20", 300); });
      assertEqual("v22：沒有 createdAt 用最早紀錄的月份", rewardStartMonth(store.getState(), kidOf(id)), "2026-10");
      await store.ensureMonthlySavingsRewards({ month: NOW });
      assertEqual("v22：最早紀錄 10 月：10 月 1 號前沒錢不補、11 月 30、本月 33", rewardsOf(id), ["2026-11=30", "2026-12=33"]);
      // 沒有任何紀錄：只看本月
      id = scenario(() => {});
      assertEqual("v22：沒有紀錄、沒有 createdAt → null", rewardStartMonth(store.getState(), kidOf(id)), null);

      // 3. 超過 12 個月只補 12 個月（含本月），每月上限 100
      id = scenario(({ add }) => { add("2024-01-05", 1000); });
      const longGap = planMonthlySavingsRewards(store.getState(), NOW);
      assertEqual("v22：最多補 12 個月（2026-01 到 2026-12）", [longGap.length, longGap[0].month, longGap[11].month], [12, "2026-01", "2026-12"]);
      await store.ensureMonthlySavingsRewards({ month: NOW });
      assert("v22：每個月上限 100", rewardsOf(id).every((item) => item.endsWith("=100")), JSON.stringify(rewardsOf(id)));
      assertEqual("v22：爸媽銀行 1000＋1200", kidOf(id).bankBalance, 2200);

      // 4. 家長刪過的月份不補
      id = scenario(({ next, profile, add }) => {
        add("2026-09-05", 400);
        next.deletedRewardOperationIds = [`reward:${profile.id}:2026-10`];
      });
      await store.ensureMonthlySavingsRewards({ month: NOW });
      assertEqual("v22：刪過的 10 月不補（9 月 1 號前沒錢、11 月 40、本月 44）", rewardsOf(id), ["2026-11=40", "2026-12=44"]);

      // 5. 餘額 < 10 的月份不補，之後月份餘額夠才補
      id = scenario(({ add }) => {
        add("2026-08-03", 5);
        add("2026-10-10", 100);
      });
      await store.ensureMonthlySavingsRewards({ month: NOW });
      assertEqual("v22：9、10 月 1 號前只有 5 元不補；11 月 105→10、本月 115→11", rewardsOf(id), ["2026-11=10", "2026-12=11"]);

      // 6. 舊匯入的獎勵（沒有 reward: 操作碼）照日期算已發
      id = scenario(({ add }) => {
        add("2026-10-01", 300);
        add("2026-11-05", 30, { kind: "reward", label: "爸媽存錢獎勵", source: "google-sheet", operationId: null });
      });
      await store.ensureMonthlySavingsRewards({ month: NOW });
      assertEqual("v22：舊匯入的 11 月獎勵算已發；10 月 1 號前沒錢；本月 330→33", rewardsOf(id), ["2026-11=30", "2026-12=33"]);

      // 7. 本月沒發＋上個月沒發：兩筆都發，本月金額含上個月的補發；本月的備註維持原文
      id = scenario(({ add }) => { add("2026-10-20", 600); });
      await store.ensureMonthlySavingsRewards({ month: NOW });
      assertEqual("v22：11 月 600→60、本月 (600＋60)→66（不含補發會是 60）", rewardsOf(id), ["2026-11=60", "2026-12=66"]);
      const current = store.getState().activities.find((item) => item.operationId === `reward:${id}:2026-12`);
      assertEqual("v22：本月那筆備註維持原文", current.note, "每月第一次開啟帳本時自動發放；這是爸媽鼓勵好習慣的加碼，不是市場保證報酬");
      assertEqual("v22：本月那筆日期 12-01", current.entryDate, "2026-12-01");

      // 8. 只有本月：存檔理由維持原本那句
      id = scenario(({ add }) => { add("2026-12-03", 100); });
      await store.ensureMonthlySavingsRewards({ month: NOW });
      assertEqual("v22：只有本月時照原規則（目前餘額 100→10）", rewardsOf(id), ["2026-12=10"]);
      assertEqual("v22：只有本月時存檔理由不變", store.getState().latestBackup.reason, "2026-12 每月存錢獎勵自動發放");
      db.reset();
    });

    // ---------- 批 5. 換頁關彈窗、危險確認框、深連結、月份箭頭 ----------
    await section("B5-5 換頁時彈窗不會自己彈回", async () => {
      const modalRoot = document.createElement("div");
      modalRoot.id = "modal-root";
      document.body.append(modalRoot);
      try {
        const lock = common.createLockModal({ getPinStatus: () => "locked", onUnlocked() {}, parentHref: "#/parent" });
        lock.open();
        assert("鎖彈窗：打開了", common.isModalOpen());
        common.closeModal("rerender");
        lock.mountCheck();
        assert("鎖彈窗：同一頁重繪後照樣補開", common.isModalOpen());
        common.closeModal("navigate");
        lock.mountCheck();
        assert("鎖彈窗：換頁關掉後回原頁不會自己彈回", !common.isModalOpen());
        const answer = common.confirmDialog("測試用的危險確認框", { danger: true, confirmLabel: "刪除這筆紀錄" });
        const okButton = modalRoot.querySelector("[data-confirm-ok]");
        assert("危險確認框：確認鈕是紅色、寫出具體動詞", Boolean(okButton && okButton.classList.contains("btn-danger") && okButton.textContent === "刪除這筆紀錄"));
        assert("危險確認框：確認鈕不預設聚焦", Boolean(okButton && !okButton.hasAttribute("autofocus") && document.activeElement !== okButton));
        common.closeModal("navigate");
        assertEqual("確認框：開著時換頁等於取消", await answer, false);
      } finally {
        common.closeModal();
        modalRoot.remove();
      }
    });

    await section("B5-6 深連結第二次也帶得到、解鎖後回原處", async () => {
      const investments = await import("../js/ui/parent-investments.js");
      const parentPage = await import("../js/ui/parent.js");
      const purchaseLink = "#/parent/investments?open=purchase";
      investments.forgetDeepLinkIfLeft("#/parent");
      assert("深連結：第一次帶到區塊", investments.shouldApplyDeepLink(purchaseLink));
      assert("深連結：同一頁重繪不會一直捲回去", !investments.shouldApplyDeepLink(purchaseLink));
      investments.forgetDeepLinkIfLeft(purchaseLink);
      assert("深連結：還在投資頁就不重設", !investments.shouldApplyDeepLink(purchaseLink));
      investments.forgetDeepLinkIfLeft("#/parent");
      assert("深連結：離開再點同一個連結，第二次也帶到區塊", investments.shouldApplyDeepLink(purchaseLink));
      investments.forgetDeepLinkIfLeft("#/parent");
      assertEqual("解鎖後回原處：記收成", parentPage.returnTargetOf(`#/parent?return=${encodeURIComponent("#/parent/investments?open=harvest")}`), "#/parent/investments?open=harvest");
      assertEqual("解鎖後回原處：投資頁本身", parentPage.returnTargetOf(`#/parent?return=${encodeURIComponent("#/parent/investments")}`), "#/parent/investments");
      assertEqual("解鎖後回原處：別的網址一律不理", parentPage.returnTargetOf(`#/parent?return=${encodeURIComponent("https://example.com/#/parent/investments")}`), "");
      assertEqual("解鎖後回原處：沒帶就留在家長區", parentPage.returnTargetOf("#/parent"), "");
    });

    await section("B5-10 每月回顧月份箭頭", async () => {
      const growth = await import("../js/ui/growth.js");
      store.hydrate(twoKids());
      const view = derive(store.getState());
      const markup = String(growth.render({
        state: store.getState(), view, profile: view.profiles[0], profiles: view.profiles,
        unlocked: false, pinStatus: "locked", navigate() {}, refresh() {}, chooseProfile() {},
      }));
      const doc = new DOMParser().parseFromString(markup, "text/html");
      const [left, right] = doc.querySelectorAll(".review-month > button");
      assertEqual("月份箭頭：左「‹」＝較早、右「›」＝較新",
        [left && left.textContent, left && left.dataset.action, right && right.textContent, right && right.dataset.action],
        ["‹", "month-older", "›", "month-newer"]);
      assertEqual("月份箭頭：停在這個月時只有「較新」不能按", [left && left.disabled, right && right.disabled], [false, true]);
      db.reset();
    });

    // ================= 批 1 驗收後修正（2026-10-05）=================
    const hashStr = (text) => { let h2 = 5381; for (let i = 0; i < text.length; i++) h2 = ((h2 << 5) + h2 + text.charCodeAt(i)) >>> 0; return text.length + "." + h2.toString(36); };

    await section("驗收 #1 帳本讀不出來後換帳本，不准自動覆蓋雲端", async () => {
      const cloudBody = JSON.stringify(normalize(clone(validEnvelope)), null, 1);
      const runScenario = async (freeze) => {
        db.reset();
        // 雲端版本戳等於本機記的那一個，而且雲端那份就是這台以前傳上去的（指紋相符）
        connectGist({ remoteStamp: "2026-01-01T00:00:00Z", lastSyncAt: "2026-01-01T00:00:00Z", lastPush: hashStr(cloudBody), pendingPush: null });
        const net = installFakeFetch((url, options) => (String(options.method || "GET").toUpperCase() === "PATCH"
          ? jsonResponse(200, { id: "selftest-gist", updated_at: "2026-01-09T00:00:00Z" })
          : jsonResponse(200, { id: "selftest-gist", updated_at: "2026-01-01T00:00:00Z", files: { "money-island-backup.json": { content: cloudBody } } })));
        try {
          store.hydrate(null);
          db.control.broken = true;
          if (freeze) gist.freezeForLedgerSwap();
          await store.replaceState(twoKids(), "建立新帳本");
          db.control.broken = false;
          await gist.syncCloud();
          return { writes: net.calls.filter((call) => call.method === "PATCH" || call.method === "POST").length, info: gist.cloudInfo() };
        } finally {
          net.restore();
          gist.disconnect();
        }
      };
      const unfrozen = await runScenario(false);
      assertEqual("對照組：換帳本前沒凍結的話，下一次同步就把新帳本蓋到雲端", unfrozen.writes, 1);
      const frozen = await runScenario(true);
      assertEqual("讀不出來後另外建立：下一次同步 0 次 PATCH／POST", frozen.writes, 0);
      assertEqual("讀不出來後另外建立：出「要用哪一份」拍板卡", frozen.info.card, "decide");
      assertEqual("讀不出來後另外建立：上傳凍結（落地的待決旗標）", frozen.info.pending, true);
      db.reset();
    });

    await section("驗收 #2 等操作碼的期間帳本被換掉", async () => {
      db.reset();
      store.hydrate(twoKids());
      const owner = () => kidNamed("阿甲");
      await store.addTransaction({ profileId: owner().id, kind: "allowance", amount: 1000, operationId: "selftest-fix2-allowance" });
      await store.updateDreamJar({ action: "create", profileId: owner().id, title: "買拼圖", kind: "short", targetAmount: 300 });
      const jarId = store.getState().dreamJars.find((dream) => dream.title === "買拼圖").id;
      await store.updateSavingsTransfer({ action: "request", profileId: owner().id, amount: 100, operationId: "selftest-fix2-transfer" });
      const transferId = store.getState().savingsTransfers.find((item) => item.operationId === "selftest-fix2-transfer").id;
      // 呼叫之後、驗操作碼的那一下，另一個分頁存了檔：store 換成新的物件（內容一樣）
      const swapDuring = async (label, run, check) => {
        const pending = run();
        store.hydrate(clone(store.getState()));
        await pending;
        assert(label, check(store.getState()));
      };
      await swapDuring("小專案：發布的專案寫進現在那份帳本，沒有丟掉",
        () => store.updateFamilyProject({ action: "create", title: "擦窗戶", description: "把客廳窗戶擦乾淨。", reward: 50, parentPin: PARENT_PIN }),
        (current) => current.projects.some((project) => project.title === "擦窗戶"));
      await swapDuring("家長發獎勵：獎勵寫進現在那份帳本",
        () => store.addTransaction({ profileId: owner().id, kind: "reward", parentPin: PARENT_PIN }),
        (current) => current.activities.some((activity) => activity.kind === "reward" && activity.profileId === owner().id));
      await swapDuring("夢想罐改名：改動寫進現在那份帳本",
        () => store.updateDreamJar({ action: "update", profileId: owner().id, dreamId: jarId, title: "買大拼圖", kind: "short", targetAmount: 300, parentPin: PARENT_PIN }),
        (current) => current.dreamJars.some((dream) => dream.title === "買大拼圖"));
      await swapDuring("自主存錢核准：改動寫進現在那份帳本",
        () => store.updateSavingsTransfer({ action: "approve", transferId, parentPin: PARENT_PIN }),
        (current) => current.savingsTransfers.find((item) => item.id === transferId).status === "approved");
      const stale = store.getState();
      store.hydrate(clone(stale));
      const savesBefore = db.calls.length;
      await assertThrows("commit 防線：傳入的不是目前那份就丟錯", "另一個畫面剛改過帳本，這次沒有存，請再做一次", () => store.commit("不該存", stale));
      assertEqual("commit 防線：丟錯時什麼都沒存", db.calls.length, savesBefore);
      db.reset();
    });

    await section("驗收 #5 驗證不過的帳本", async () => {
      const ghost = clone(validEnvelope.state);
      ghost.harvests[0].destinationDreamId = "selftest-ghost-dream";
      let strict = "";
      try { normalize(clone(ghost)); } catch (error) { strict = error.message; }
      assertEqual("前提：收成指向不存在的夢想，完整驗證不過", strict, "備份檔內容不正確：收成目的夢想關聯錯誤");
      const repaired = coerceLedger(clone(ghost));
      assertEqual("開機自動修：指向不存在的夢想 → 清空收成目的地", repaired.harvests[0].destinationDreamId, null);
      assert("開機自動修：修完就是一份完整驗證得過的帳本", Boolean(normalize(clone(repaired))));
      assertEqual("開機自動修：金額一個都沒動", repaired.profiles.map((profile) => [profile.spendingBalance, profile.bankBalance]), ghost.profiles.map((profile) => [profile.spendingBalance, profile.bankBalance]));
      const longDream = clone(validEnvelope.state);
      const target = longDream.dreamJars.find((dream) => dream.id === longDream.harvests[0].destinationDreamId);
      target.kind = "long";
      target.status = "queued";
      const untouched = coerceLedger(clone(longDream));
      assertEqual("其他驗證失敗不自動修（指向存在、但是長期的夢想）", untouched.harvests[0].destinationDreamId, target.id);
      let exportError = "";
      try { backup.exportEnvelope(untouched); } catch (error) { exportError = error.message; }
      assert("匯出被擋時改指向「下載原始內容」", exportError.includes("下載原始內容") && exportError.includes("不是正式備份"), `實際：${exportError}`);
      fakes.storage.quota = 200;
      realDb.save(clone(untouched), "測試");
      assert("存檔失敗（驗證不過的帳本）：提示改指向下載原始內容，不叫人去下載正式備份",
        common.savedStatus(untouched, "記好了").message.includes("下載原始內容") && !common.savedStatus(untouched, "記好了").message.includes("下載備份"));
      realDb.save(clone(validEnvelope.state), "測試");
      assert("存檔失敗（正常的帳本）：照舊叫人去下載備份", common.savedStatus(validEnvelope.state, "記好了").message.includes("請先到家長區下載備份"));
      fakes.storage.quota = Infinity;
      assertEqual("容量回來就存得進去", realDb.save(clone(validEnvelope.state), "測試"), true);
    });

    await section("驗收 #7 不認得的欄位不丟", async () => {
      const future = clone(validEnvelope.state);
      future.meta.selftestFutureFlag = "留著";
      future.selftestFutureTop = { nested: [1, 2, 3] };
      const once = normalize(clone(future));
      assertEqual("normalize：meta 不認得的欄位留著", once.meta.selftestFutureFlag, "留著");
      assertEqual("normalize：最上層不認得的欄位留著", once.selftestFutureTop, { nested: [1, 2, 3] });
      assertEqual("normalize：已知欄位照樣覆蓋（選中的孩子不存在就換成第一位）",
        normalize(Object.assign(clone(future), { meta: { ...future.meta, selectedProfileId: "nobody" } })).meta.selectedProfileId, future.profiles[0].id);
      fakes.storage.setItem("money-island.v1", JSON.stringify(future));
      const loaded = realDb.load();
      realDb.save(loaded, "測試");
      const reloaded = realDb.load();
      assertEqual("load → save → load：meta 不認得的欄位仍在", reloaded && reloaded.meta.selftestFutureFlag, "留著");
      assertEqual("load → save → load：最上層不認得的欄位仍在", reloaded && reloaded.selftestFutureTop, { nested: [1, 2, 3] });
      const restoredBack = normalize(backup.exportEnvelope(reloaded));
      assertEqual("匯出 → 還原：不認得的欄位仍在", restoredBack.meta.selftestFutureFlag, "留著");
      fakes.storage.removeItem("money-island.v1");
    });

    await section("驗收 #8 快照讀不出來和沒有快照分開講", async () => {
      fakes.idb.control.failReads = true;
      await assertThrows("快照讀不出來：丟錯，不再回「沒有快照」", "快照讀不出來（這台裝置的瀏覽器資料庫有問題），請改用備份檔", () => realDb.listSnapshots());
      fakes.idb.control.failReads = false;
      assert("讀得到時照常回清單", Array.isArray(await realDb.listSnapshots()));
    });

    // ================= 批 2（2026-10-05）=================
    const waitFor = async (check, ms = 4000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) { if (check()) return true; await wait(20); }
      return false;
    };

    await section("批 2 A 第一次使用頁：雲端設定還在時，建立／還原不准自動覆蓋雲端", async () => {
      const setup = await import("../js/ui/setup.js");
      const cloudBody = JSON.stringify(normalize(clone(validEnvelope)), null, 1);
      const STAMP = "2026-01-01T00:00:00Z";
      const host = document.createElement("div");
      document.body.append(host);
      const ctx = { refresh() { host.innerHTML = String(setup.render()); } };
      setup.mount(host, ctx);
      const hashBefore = location.hash;
      const otherFile = backup.exportEnvelope(normalize(clone(freshState({ familyName: "批二還原家", kidNames: ["阿丁"], savingsRate: 30 }))));
      const run = async (how) => {
        db.reset();
        connectGist({ remoteStamp: STAMP, lastSyncAt: STAMP, lastPush: hashStr(cloudBody), pendingPush: null });
        const net = installFakeFetch((url, options) => (String(options.method || "GET").toUpperCase() === "PATCH"
          ? jsonResponse(200, { id: "selftest-gist", updated_at: "2026-01-09T00:00:00Z" })
          : jsonResponse(200, { id: "selftest-gist", updated_at: STAMP, files: { "money-island-backup.json": { content: cloudBody } } })));
        try {
          store.hydrate(null);
          setup.presetMode(how === "restore" ? "restore" : "create");
          ctx.refresh();
          const shown = { cloudTab: Boolean(host.querySelector('[data-mode="cloud"]')), note: (host.querySelector("[data-setup-cloud-note]") || {}).textContent || "" };
          let done = false;
          if (how === "control") {
            await store.replaceState(twoKids(), "建立新帳本");      // b75c09a 的第一次使用頁：直接換上，沒有凍結
            done = true;
          } else if (how === "create") {
            const form = host.querySelector('form[data-form="create"]');
            form.elements.familyName.value = "批二測試家";
            form.querySelector('input[name="kid"]').value = "阿丙";
            form.elements.createPin.value = PARENT_PIN;
            form.elements.createPinAgain.value = PARENT_PIN;
            form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
            done = await waitFor(() => Boolean(store.getState()) && store.getState().family.name === "批二測試家");
          } else {
            const input = host.querySelector("[data-backup-file]");
            const transfer = new DataTransfer();
            transfer.items.add(new File([JSON.stringify(otherFile)], "selftest.json", { type: "application/json" }));
            input.files = transfer.files;
            input.dispatchEvent(new Event("change", { bubbles: true }));
            await waitFor(() => Boolean(host.querySelector('form[data-form="restore"]')));
            // v18：有操作碼、沒有帳本鍵時還原表單也要設一組（取代舊的）；用同一組數字，後面的段落照常解得開
            const restoreForm = host.querySelector('form[data-form="restore"]');
            if (restoreForm.elements.restorePin) {
              restoreForm.elements.restorePin.value = PARENT_PIN;
              restoreForm.elements.restorePinAgain.value = PARENT_PIN;
            }
            restoreForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
            done = await waitFor(() => Boolean(store.getState()) && store.getState().family.name === "批二還原家");
          }
          await gist.syncCloud();
          return { done, shown, writes: net.calls.filter((call) => call.method === "PATCH" || call.method === "POST").length, info: gist.cloudInfo(), text: host.textContent };
        } finally {
          net.restore();
          gist.disconnect();
        }
      };
      try {
        const control = await run("control");
        assertEqual("對照組：第一次使用頁換上新帳本前沒凍結，下一次同步就蓋掉雲端", control.writes, 1);
        const created = await run("create");
        assert("第一次使用頁：建立新帳本有建好", created.done, created.text.slice(0, 200));
        assertEqual("第一次使用頁：雲端設定還在時多一條「從雲端拿回」", created.shown.cloudTab, true);
        assertEqual("第一次使用頁：建立鈕旁的小字", created.shown.note, "這台裝置之前接過雲端備份；建立新帳本不會動到雲端那份，之後會問你要用哪一份");
        assertEqual("建立新帳本之後：下一次同步 0 次 PATCH／POST", created.writes, 0);
        assertEqual("建立新帳本之後：出「要用哪一份」拍板卡", created.info.card, "decide");
        const restored = await run("restore");
        assert("第一次使用頁：從備份檔還原有還原", restored.done, restored.text.slice(0, 200));
        assertEqual("從備份檔還原之後：下一次同步 0 次 PATCH／POST", restored.writes, 0);
        assertEqual("從備份檔還原之後：出「要用哪一份」拍板卡", restored.info.card, "decide");

        store.hydrate(null);
        setup.presetMode("create");
        ctx.refresh();
        assertEqual("沒有雲端設定：不出「從雲端拿回」也不出小字", [Boolean(host.querySelector('[data-mode="cloud"]')), Boolean(host.querySelector("[data-setup-cloud-note]"))], [false, false]);

        // 第三條路：從雲端拿回（沿用 gist.pullFromCloud 的兩段式）
        db.reset();
        connectGist({ remoteStamp: STAMP, lastSyncAt: STAMP });
        const net = installFakeFetch(() => jsonResponse(200, { id: "selftest-gist", updated_at: STAMP, files: { "money-island-backup.json": { content: cloudBody } } }));
        try {
          store.hydrate(null);
          ctx.refresh();
          host.querySelector('[data-mode="cloud"]').click();
          const pullButton = () => host.querySelector("[data-setup-cloud]");
          assert("從雲端拿回：切過去有一顆拿回鈕", Boolean(pullButton()));
          pullButton().click();
          await waitFor(() => gist.armState("pull") !== "idle");
          assertEqual("從雲端拿回：第一按只讀不換", store.getState(), null);
          assert("從雲端拿回：第一按後講出雲端有幾筆", host.textContent.includes(`雲端那份有 ${validEnvelope.state.activities.length} 筆紀錄`), host.textContent.slice(0, 300));
          await wait(650);
          ctx.refresh();
          pullButton().click();
          assert("從雲端拿回：第二按換成雲端那份", await waitFor(() => Boolean(store.getState()) && store.getState().family.id === validEnvelope.state.family.id));
          assertEqual("從雲端拿回：沒有任何上傳", net.calls.filter((call) => call.method !== "GET").length, 0);
        } finally {
          net.restore();
          gist.disconnect();
        }
      } finally {
        host.remove();
        if (location.hash !== hashBefore) history.replaceState(null, "", location.pathname + location.search + hashBefore);
        db.reset();
      }
    });

    await section("v16 第一次使用頁：操作碼欄位不給鑰匙圈當密碼、出錯不清空已輸入的值", async () => {
      const setup = await import("../js/ui/setup.js");
      const host = document.createElement("div");
      document.body.append(host);
      const ctx = { refresh() { host.innerHTML = String(setup.render()); } };
      setup.mount(host, ctx);
      const hashBefore = location.hash;
      const SECURITY = "money-island.v1.security";
      const securityBefore = globalThis.localStorage.getItem(SECURITY);
      const unlockedBefore = pin.isUnlocked();
      const stateBefore = store.getState();
      const form = (kind = "create") => host.querySelector(`form[data-form="${kind}"]`);
      const typeInto = (input, value) => { input.value = value; input.dispatchEvent(new Event("input", { bubbles: true })); };
      const submit = (kind = "create") => form(kind).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      const values = () => {
        const f = form();
        return [f.elements.familyName.value, ...Array.from(f.querySelectorAll('input[name="kid"]')).map((input) => input.value), f.elements.savingsRate.value, f.elements.createPin.value, f.elements.createPinAgain.value];
      };
      const errorText = () => { const node = host.querySelector("[data-setup-error] .form-error"); return node ? node.textContent.trim() : ""; };
      const hintText = () => { const node = host.querySelector("[data-setup-error-hint]"); return node ? node.textContent.trim() : ""; };
      try {
        // 這一段開頭：這台裝置已經有操作碼（第 1 段設的 PARENT_PIN），帳本讀不出來
        // v18：帳本鍵還在（出路畫面另建的情況）才維持要舊碼；完全沒有帳本鍵的情況改由下面「v18 忘記舊操作碼」那一段測
        db.reset();
        db.control.ledgerKey = true;
        store.hydrate(null);
        setup.presetMode("create");
        ctx.refresh();
        assert("v16：這台裝置已經有操作碼（測試前提）", pin.status() !== "setup", pin.status());

        // 一、操作碼欄位的屬性：不是 password、不是 new-password，遮字靠 CSS
        const pinInputs = Array.from(form().querySelectorAll('input[name="createPin"], input[name="createPinAgain"]'));
        assertEqual("v16：建立表單有兩個操作碼欄", pinInputs.length, 2);
        assertEqual("v16：操作碼欄位的屬性（type／inputmode／autocomplete／autocorrect／autocapitalize／spellcheck／遮字掛勾）",
          pinInputs.map((input) => [input.getAttribute("type"), input.getAttribute("inputmode"), input.getAttribute("autocomplete"), input.getAttribute("autocorrect"), input.getAttribute("autocapitalize"), input.getAttribute("spellcheck"), input.hasAttribute("data-pin-input")]),
          [["text", "numeric", "off", "off", "off", "false", true], ["text", "numeric", "off", "off", "off", "false", true]]);
        assertEqual("v16：建立表單裡沒有任何 type=password／autocomplete=new-password 的欄位", form().querySelectorAll('input[type="password"], [autocomplete="new-password"]').length, 0);
        assertEqual("v16：建立表單關掉瀏覽器原生驗證（錯誤一律走自己的提示）", form().hasAttribute("novalidate"), true);
        // 原始碼層級：家長區解鎖、變更操作碼、情境解鎖彈窗都用同一份屬性
        const sources = {};
        for (const file of ["../js/ui/setup.js", "../js/ui/common.js", "../js/ui/parent.js", "../js/gist.js"]) {
          sources[file] = await (await fetch(new URL(file, import.meta.url), { cache: "no-store" })).text();
        }
        assertEqual("v16：setup／common／parent 原始碼沒有 type=\"password\"",
          ["../js/ui/setup.js", "../js/ui/common.js", "../js/ui/parent.js"].filter((file) => sources[file].includes('type="password"')), []);
        assertEqual("v16：四個檔都沒有 autocomplete=\"new-password\"", Object.keys(sources).filter((file) => sources[file].includes("new-password")), []);
        // v18：parent.js 改掛 PIN_ATTRS（common.PIN_INPUT_ATTRS 讀不到時的備援，見下一條）
        assertEqual("v16：操作碼欄位都掛共用屬性（解鎖彈窗 1、家長區解鎖 1、變更操作碼 1、第一次使用 2）",
          [(sources["../js/ui/common.js"].match(/id="lock-modal-pin" \$\{PIN_INPUT_ATTRS\}/g) || []).length,
            (sources["../js/ui/parent.js"].match(/\$\{PIN_ATTRS\}/g) || []).length,
            (sources["../js/ui/setup.js"].match(/\$\{PIN_INPUT_ATTRS\}/g) || []).length],
          [1, 2, 2]);
        assert("v16：GitHub 金鑰欄維持 autocomplete=\"off\"（不是 new-password）", /data-gist-token autocomplete="off"/.test(sources["../js/gist.js"]));

        // 二、打字之後背景重繪（另一分頁 storage 事件、雲端同步都走整頁重繪）：值還在
        const f0 = form();
        typeInto(f0.elements.familyName, "防清空測試家");
        const kids0 = Array.from(f0.querySelectorAll('input[name="kid"]'));
        typeInto(kids0[0], "小甲");
        typeInto(kids0[1], "小乙");
        typeInto(f0.elements.savingsRate, "20");
        typeInto(f0.elements.createPin, "24");
        ctx.refresh();
        assertEqual("v16：打到一半背景重繪，家庭名稱、孩子、比例、打到一半的操作碼都還在", values(), ["防清空測試家", "小甲", "小乙", "", "20", "24", ""]);

        // 三、模擬鑰匙圈自動填入英數密碼（只改 value、不發 input 事件）後按建立
        form().elements.createPin.value = "Xk3p-9Qwe-r2Tz";
        form().elements.createPinAgain.value = "Xk3p-9Qwe-r2Tz";
        submit();
        await waitFor(() => Boolean(errorText()));
        assertEqual("v16：自動填入英數密碼：帳本沒建", store.getState(), null);
        assertEqual("v16：自動填入英數密碼：錯誤說得出是數字以外的字", errorText(), "家長操作碼只能用 4 到 8 位數字；如果手機自動填入了一串密碼，請清掉後自己打數字");
        assertEqual("v16：自動填入英數密碼：重繪後全部欄位值都還在（含自動填入的兩欄）", values(), ["防清空測試家", "小甲", "小乙", "", "20", "Xk3p-9Qwe-r2Tz", "Xk3p-9Qwe-r2Tz"]);
        const errorNode = host.querySelector("[data-setup-error]");
        assertEqual("v16：錯誤在建立表單裡、送出鈕下面，role=alert", [Boolean(errorNode && errorNode.closest('form[data-form="create"]')), Boolean(errorNode && errorNode.previousElementSibling && errorNode.previousElementSibling.classList.contains("form-actions")), errorNode ? errorNode.getAttribute("role") : ""], [true, true, "alert"]);
        assertEqual("v16：錯誤只畫一次", host.querySelectorAll(".form-error").length, 1);
        const button = form().querySelector(".form-actions button");
        assertEqual("v16：出錯後送出鈕恢復可按", [button.disabled, button.textContent.trim()], [false, "建立帳本"]);

        // 四、驗證錯誤（家庭名稱太短）不先畫成忙碌，值也還在
        typeInto(form().elements.familyName, "家");
        let busyPainted = false;
        const observer = new MutationObserver(() => { if (host.textContent.includes("建立中…")) busyPainted = true; });
        observer.observe(host, { subtree: true, childList: true, characterData: true });
        submit();
        await waitFor(() => errorText() === "請輸入家庭名稱");
        observer.disconnect();
        assertEqual("v16：家庭名稱太短：錯誤", errorText(), "請輸入家庭名稱");
        assertEqual("v16：驗證錯誤沒有先畫成「建立中…」", busyPainted, false);
        assertEqual("v16：家庭名稱太短：其他欄位都還在", values().slice(1), ["小甲", "小乙", "", "20", "Xk3p-9Qwe-r2Tz", "Xk3p-9Qwe-r2Tz"]);
        typeInto(form().elements.familyName, "防清空測試家");

        // 五、這台裝置已經有操作碼，卻打了新的一組
        typeInto(form().elements.createPin, "9999");
        typeInto(form().elements.createPinAgain, "9999");
        submit();
        await waitFor(() => errorText() === setup.EXISTING_PIN_TEXT);
        assertEqual("v16：已有操作碼時打新的一組：錯誤字樣", errorText(), "這台裝置之前設定過家長操作碼，請輸入原本那組。");
        assertEqual("v16：已有操作碼時打新的一組：第二行提示（v18：帳本鍵在、讀不出來時不指向走不通的「從備份還原」）", hintText(), "這台裝置原本就有一份帳本和家長操作碼，請輸入原本那組。");
        assert("v18：讀不出來時的提示不再提「從備份還原」", !hintText().includes("從備份還原") && !setup.EXISTING_PIN_HINT.includes("從備份還原"));
        assertEqual("v16：已有操作碼時打新的一組：帳本沒建、欄位都還在", [store.getState(), values()], [null, ["防清空測試家", "小甲", "小乙", "", "20", "9999", "9999"]]);

        // 六、手打原本那組數字：建立成功，草稿清空
        typeInto(form().elements.createPin, PARENT_PIN);
        typeInto(form().elements.createPinAgain, PARENT_PIN);
        submit();
        const created = await waitFor(() => Boolean(store.getState()) && store.getState().family.name === "防清空測試家");
        assert("v16：手打正確的操作碼後建立成功", created, errorText());
        assertEqual("v16：建立成功的帳本：孩子與比例照表單", created ? [store.getState().profiles.map((profile) => profile.name), store.getState().savingsRate] : null, [["小甲", "小乙"], 20]);
        store.hydrate(null);
        setup.presetMode("create");
        ctx.refresh();
        assertEqual("v16：建立成功後草稿清空（比例回到預設 30）", values(), ["", "", "", "", "30", "", ""]);

        // 七、還原表單（沒有操作碼的裝置才有操作碼欄）：兩次不一樣時錯誤在還原鈕下、值還在
        globalThis.localStorage.removeItem(SECURITY);
        pin.lock();
        setup.presetMode("restore");
        ctx.refresh();
        const file = backup.exportEnvelope(normalize(clone(freshState({ familyName: "v16還原家", kidNames: ["阿戊"], savingsRate: 30 }))));
        const fileInput = host.querySelector("[data-backup-file]");
        const transfer = new DataTransfer();
        transfer.items.add(new File([JSON.stringify(file)], "selftest.json", { type: "application/json" }));
        fileInput.files = transfer.files;
        fileInput.dispatchEvent(new Event("change", { bubbles: true }));
        await waitFor(() => Boolean(form("restore")));
        const restorePins = Array.from(form("restore").querySelectorAll('input[name="restorePin"], input[name="restorePinAgain"]'));
        assertEqual("v16：還原表單的操作碼欄也不是 password", restorePins.map((input) => [input.getAttribute("type"), input.getAttribute("autocomplete")]), [["text", "off"], ["text", "off"]]);
        typeInto(form("restore").elements.restorePin, "1234");
        form("restore").elements.restorePinAgain.value = "1243";   // 自動填入：不發 input 事件
        submit("restore");
        await waitFor(() => errorText() === "兩次輸入的家長操作碼不一樣");
        assertEqual("v16：還原兩次不一樣：錯誤", errorText(), "兩次輸入的家長操作碼不一樣");
        assertEqual("v16：還原兩次不一樣：兩欄的值都還在、帳本沒換", [form("restore").elements.restorePin.value, form("restore").elements.restorePinAgain.value, store.getState()], ["1234", "1243", null]);
        const restoreError = host.querySelector("[data-setup-error]");
        assertEqual("v16：還原的錯誤在還原表單裡、還原鈕下面", [Boolean(restoreError && restoreError.closest('form[data-form="restore"]')), Boolean(restoreError && restoreError.previousElementSibling && restoreError.previousElementSibling.classList.contains("form-actions"))], [true, true]);
        ctx.refresh();
        assertEqual("v16：還原表單背景重繪後值還在", [form("restore").elements.restorePin.value, form("restore").elements.restorePinAgain.value], ["1234", "1243"]);
      } finally {
        // 還原進這一段之前的樣子：操作碼紀錄（含輸錯次數）、解鎖狀態、帳本
        if (securityBefore === null) globalThis.localStorage.removeItem(SECURITY); else globalThis.localStorage.setItem(SECURITY, securityBefore);
        pin.lock();
        if (unlockedBefore) await pin.assert(PARENT_PIN);
        setup.presetMode("create");
        host.remove();
        if (location.hash !== hashBefore) history.replaceState(null, "", location.pathname + location.search + hashBefore);
        store.hydrate(stateBefore);
        db.reset();
      }
    });

    // ================= v18（驗收 45bce23）=================
    await section("v18 第一次使用頁：比例欄空白、忘記舊操作碼、操作碼草稿、解鎖彈窗讀現值", async () => {
      const setup = await import("../js/ui/setup.js");
      const host = document.createElement("div");
      document.body.append(host);
      const ctx = { refresh() { host.innerHTML = String(setup.render()); } };
      setup.mount(host, ctx);
      const hashBefore = location.hash;
      const SECURITY = "money-island.v1.security";
      const securityBefore = globalThis.localStorage.getItem(SECURITY);
      const unlockedBefore = pin.isUnlocked();
      const stateBefore = store.getState();
      const form = (kind = "create") => host.querySelector(`form[data-form="${kind}"]`);
      const typeInto = (input, value) => { input.value = value; input.dispatchEvent(new Event("input", { bubbles: true })); };
      const submit = (kind = "create") => form(kind).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      const errorText = () => { const node = host.querySelector("[data-setup-error] .form-error"); return node ? node.textContent.trim() : ""; };
      const fillCreate = (name, rate, code) => {
        typeInto(form().elements.familyName, name);
        typeInto(form().querySelector('input[name="kid"]'), "小丁");
        typeInto(form().elements.savingsRate, rate);
        typeInto(form().elements.createPin, code);
        typeInto(form().elements.createPinAgain, code);
      };
      const freshSecurity = async (code, extra = {}) => {
        globalThis.localStorage.removeItem(SECURITY);
        pin.lock();
        await pin.setup(code);
        pin.lock();
        const record = JSON.parse(globalThis.localStorage.getItem(SECURITY));
        globalThis.localStorage.setItem(SECURITY, JSON.stringify({ ...record, ...extra }));
        return globalThis.localStorage.getItem(SECURITY);
      };
      const LOCKED = { failedAttempts: 3, lockedUntil: new Date(Date.now() + 10 * 60000).toISOString() };
      try {
        // 一、預先儲蓄比例欄空白：擋下來，不准變成 0%
        db.reset();
        globalThis.localStorage.removeItem(SECURITY);
        pin.lock();
        store.hydrate(null);
        setup.presetMode("create");
        ctx.refresh();
        fillCreate("比例測試家", "", "8642");
        submit();
        await waitFor(() => Boolean(errorText()));
        assertEqual("v18：比例欄空白：錯誤字樣", errorText(), "請輸入預先儲蓄比例（0% 到 100%，以 5% 為單位）");
        assertEqual("v18：比例欄空白：帳本沒建、操作碼沒設", [store.getState(), pin.status()], [null, "setup"]);
        typeInto(form().elements.savingsRate, "   ");
        submit();
        await wait(50);
        assertEqual("v18：比例欄只有空白：一樣擋下", [errorText(), store.getState()], ["請輸入預先儲蓄比例（0% 到 100%，以 5% 為單位）", null]);
        assertEqual("v18：比例欄空白出錯後其他欄位都還在", [form().elements.familyName.value, form().elements.createPin.value], ["比例測試家", "8642"]);
        typeInto(form().elements.savingsRate, "0");
        submit();
        assert("v18：比例 0 還是可以（是家長自己填的 0）", await waitFor(() => Boolean(store.getState()) && store.getState().family.name === "比例測試家"), errorText());
        assertEqual("v18：比例 0 的帳本：savingsRate 是 0", store.getState() ? store.getState().savingsRate : null, 0);

        // 二、有操作碼（而且輸錯到上鎖）、完全沒有帳本鍵：建立新帳本直接用新的一組取代，不驗舊碼、不計錯誤次數
        const oldRecord = await freshSecurity(PARENT_PIN, LOCKED);
        db.reset();
        store.hydrate(null);
        setup.presetMode("create");
        ctx.refresh();
        const replaceNote = () => { const node = form() && form().querySelector("[data-setup-pin-replace]"); return node ? node.textContent.trim() : ""; };
        assertEqual("v18：沒有帳本鍵：建立表單講清楚這次輸入的會成為新的操作碼", replaceNote(), "這台裝置以前設過家長操作碼，但沒有帳本，這次輸入的會成為新的操作碼。");
        assert("v18：沒有帳本鍵：不出「請輸入原本那一組」", !host.textContent.includes("請輸入原本那一組"));
        fillCreate("取代測試家", "30", "8642");
        submit();
        const replaced = await waitFor(() => Boolean(store.getState()) && store.getState().family.name === "取代測試家");
        assert("v18：沒有帳本鍵：舊碼上鎖中也建得起來", replaced, errorText());
        const newRecord = JSON.parse(globalThis.localStorage.getItem(SECURITY) || "null");
        assert("v18：沒有帳本鍵：操作碼紀錄換掉了（鹽與雜湊都不同）", Boolean(newRecord) && newRecord.salt !== JSON.parse(oldRecord).salt && newRecord.hash !== JSON.parse(oldRecord).hash);
        assertEqual("v18：沒有帳本鍵：新紀錄錯誤次數 0、沒上鎖", newRecord ? [newRecord.failedAttempts, newRecord.lockedUntil] : null, [0, null]);
        pin.lock();
        let newWorks = true;
        try { await pin.assert("8642"); } catch (e) { newWorks = false; }
        assert("v18：沒有帳本鍵：建好之後用新的那一組解得開", newWorks);

        // 三、同樣的情況走「從備份還原」：還原表單也出操作碼欄與說明，還原成功後取代舊的
        await freshSecurity(PARENT_PIN, LOCKED);
        db.reset();
        store.hydrate(null);
        setup.presetMode("restore");
        ctx.refresh();
        const restoreFile = backup.exportEnvelope(normalize(clone(freshState({ familyName: "v18還原家", kidNames: ["阿己"], savingsRate: 30 }))));
        const pickFile = async () => {
          const fileInput = host.querySelector("[data-backup-file]");
          const transfer = new DataTransfer();
          transfer.items.add(new File([JSON.stringify(restoreFile)], "selftest.json", { type: "application/json" }));
          fileInput.files = transfer.files;
          fileInput.dispatchEvent(new Event("change", { bubbles: true }));
          await waitFor(() => Boolean(form("restore")));
        };
        await pickFile();
        assertEqual("v18：沒有帳本鍵：還原表單有說明與兩個操作碼欄",
          [((form("restore").querySelector("[data-setup-pin-replace]") || {}).textContent || "").trim(), Boolean(form("restore").elements.restorePin), Boolean(form("restore").elements.restorePinAgain)],
          ["這台裝置以前設過家長操作碼，但沒有帳本，這次輸入的會成為新的操作碼。", true, true]);
        typeInto(form("restore").elements.restorePin, "7531");
        typeInto(form("restore").elements.restorePinAgain, "7531");
        submit("restore");
        const restoredOk = await waitFor(() => Boolean(store.getState()) && store.getState().family.name === "v18還原家");
        assert("v18：沒有帳本鍵：還原成功", restoredOk, errorText());
        pin.lock();
        let restoreWorks = true;
        try { await pin.assert("7531"); } catch (e) { restoreWorks = false; }
        assert("v18：沒有帳本鍵：還原之後用新的那一組解得開", restoreWorks);

        // 四、帳本鍵在但讀不出來（出路畫面另建／還原）：維持要舊碼，還原表單不出操作碼欄、操作碼紀錄不動
        const keptRecord = await freshSecurity(PARENT_PIN);
        db.reset();
        db.control.ledgerKey = true;
        store.hydrate(null);
        setup.presetMode("create");
        ctx.refresh();
        assert("v18：帳本鍵在：建立表單仍說「請輸入原本那一組」、不出取代說明", host.textContent.includes("請輸入原本那一組") && !replaceNote());
        fillCreate("讀不出來另建家", "30", "9753");
        submit();
        await waitFor(() => errorText() === setup.EXISTING_PIN_TEXT);
        assertEqual("v18：帳本鍵在：打新的一組照樣擋下", [errorText(), store.getState()], [setup.EXISTING_PIN_TEXT, null]);
        setup.presetMode("restore");
        ctx.refresh();
        await pickFile();
        assertEqual("v18：帳本鍵在：還原表單沒有操作碼欄", Boolean(form("restore").elements.restorePin), false);
        submit("restore");
        await waitFor(() => Boolean(store.getState()) && store.getState().family.name === "v18還原家");
        const keptAfter = JSON.parse(globalThis.localStorage.getItem(SECURITY) || "null");
        assertEqual("v18：帳本鍵在：還原後操作碼紀錄的鹽與雜湊沒換", keptAfter ? [keptAfter.salt, keptAfter.hash] : null, [JSON.parse(keptRecord).salt, JSON.parse(keptRecord).hash]);

        // 五、操作碼草稿：presetMode 換路進來時清掉操作碼，其他欄位留著
        db.reset();
        store.hydrate(null);
        setup.presetMode("create");
        ctx.refresh();
        typeInto(form().elements.familyName, "草稿測試家");
        typeInto(form().elements.createPin, "1111");
        typeInto(form().elements.createPinAgain, "1111");
        setup.presetMode("create");
        ctx.refresh();
        assertEqual("v18：presetMode 之後操作碼草稿清空、家庭名稱留著", [form().elements.familyName.value, form().elements.createPin.value, form().elements.createPinAgain.value], ["草稿測試家", "", ""]);

        // 六、從雲端拿回成功之後也清掉操作碼草稿
        const cloudBody = JSON.stringify(normalize(clone(validEnvelope)), null, 1);
        const STAMP = "2026-01-01T00:00:00Z";
        connectGist({ remoteStamp: STAMP, lastSyncAt: STAMP });
        const net = installFakeFetch(() => jsonResponse(200, { id: "selftest-gist", updated_at: STAMP, files: { "money-island-backup.json": { content: cloudBody } } }));
        try {
          ctx.refresh();
          typeInto(form().elements.createPin, "2222");
          typeInto(form().elements.createPinAgain, "2222");
          host.querySelector('[data-mode="cloud"]').click();
          host.querySelector("[data-setup-cloud]").click();
          await waitFor(() => gist.armState("pull") !== "idle");
          await wait(650);
          ctx.refresh();
          host.querySelector("[data-setup-cloud]").click();
          const pulled = await waitFor(() => Boolean(store.getState()) && store.getState().family.id === validEnvelope.state.family.id);
          assert("v18：從雲端拿回成功（測試前提）", pulled);
          store.hydrate(null);
          ctx.refresh();
          host.querySelector('[data-mode="create"]').click();
          assertEqual("v18：從雲端拿回成功後操作碼草稿清空、家庭名稱留著", [form().elements.familyName.value, form().elements.createPin.value, form().elements.createPinAgain.value], ["草稿測試家", "", ""]);
        } finally {
          net.restore();
          gist.disconnect();
        }

        // 七、解鎖彈窗：自動填入只改 value、不發 input 事件，送出照樣讀得到
        await freshSecurity(PARENT_PIN);
        const modalRoot = document.createElement("div");
        modalRoot.id = "modal-root";
        document.body.append(modalRoot);
        let unlockedCalls = 0;
        try {
          const lock = common.createLockModal({ getPinStatus: () => pin.status(), onUnlocked() { unlockedCalls += 1; common.closeModal(); } });
          lock.open();
          const field = () => modalRoot.querySelector("#lock-modal-pin");
          const sendLock = () => modalRoot.querySelector("[data-lock-form]").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
          field().value = "Ab12-cd34";            // 自動填入英數：原樣交給 pin.assert 擋，不濾成數字、不計錯誤次數
          sendLock();
          await waitFor(() => Boolean(modalRoot.querySelector(".form-error")));
          const afterBad = JSON.parse(globalThis.localStorage.getItem(SECURITY));
          assertEqual("v18：解鎖彈窗自動填入英數：沒解鎖、不計錯誤次數", [pin.isUnlocked(), unlockedCalls, afterBad.failedAttempts], [false, 0, 0]);
          field().value = PARENT_PIN;              // 自動填入：不發 input 事件
          sendLock();
          await waitFor(() => unlockedCalls > 0);
          assertEqual("v18：解鎖彈窗：沒有 input 事件也用欄位現值解鎖", [unlockedCalls, pin.isUnlocked()], [1, true]);
        } finally {
          common.closeModal();
          modalRoot.remove();
        }
      } finally {
        if (securityBefore === null) globalThis.localStorage.removeItem(SECURITY); else globalThis.localStorage.setItem(SECURITY, securityBefore);
        pin.lock();
        if (unlockedBefore) await pin.assert(PARENT_PIN);
        setup.presetMode("create");
        host.remove();
        if (location.hash !== hashBefore) history.replaceState(null, "", location.pathname + location.search + hashBefore);
        store.hydrate(stateBefore);
        db.reset();
      }
    });

    await section("v18 新舊版混用與開機失敗的掛勾（原始碼層級；實際行為由瀏覽器端到端驗）", async () => {
      const read = async (file) => (await fetch(new URL(file, import.meta.url), { cache: "no-store" })).text();
      const [parentSrc, appSrc, indexSrc, swSrc] = await Promise.all(["../js/ui/parent.js", "../js/app.js", "../index.html", "../sw.js"].map(read));
      const fallback = /const PIN_ATTRS = common\.PIN_INPUT_ATTRS\s*\|\|\s*raw\('([^']*)'\)/.exec(parentSrc);
      assert("v18：parent.js 讀不到 common.PIN_INPUT_ATTRS 時有備援", Boolean(fallback));
      const fallbackAttrs = fallback ? fallback[1] : "";
      const sharedAttrs = String(common.PIN_INPUT_ATTRS);
      assert("v18：備援字串包含共用屬性的每一項", sharedAttrs.split(" ").every((part) => fallbackAttrs.includes(part)), fallbackAttrs);
      assert("v18：備援字串帶 inline 遮字（舊版 app.css 沒有 [data-pin-input] 規則）", fallbackAttrs.includes('style="-webkit-text-security:disc"'));
      assert("v18：parent.js 不再直接插 common.PIN_INPUT_ATTRS", !/\$\{common\.PIN_INPUT_ATTRS\}/.test(parentSrc));
      assert("v18：app.js 聽 controllerchange、只認開機時就被控制的分頁", /addEventListener\("controllerchange"/.test(appSrc) && /if \(bootControlled\) newVersionTookOver = true/.test(appSrc));
      assert("v18：app.js 換路由／載新模組前整頁重新整理", /if \(newVersionTookOver && \(navigated \|\| !loadedRoutes\.has\(route\.id\)\) && !isModalOpen\(\)\) \{\s*location\.reload\(\);/.test(appSrc));
      assert("v18：app.js 頁面模組載入 15 秒逾時", /withTimeout\(route\.load\(\), ROUTE_LOAD_TIMEOUT_MS/.test(appSrc) && /ROUTE_LOAD_TIMEOUT_MS = 15000/.test(appSrc));
      assert("v18：app.js boot 開頭設 __appBooted", /async function boot\(\) \{[\s\S]{0,200}window\.__appBooted = true;/.test(appSrc));
      assert("v18：index.html 的 module script 有 onerror", /<script type="module" src="\.\/js\/app\.js" onerror="[^"]*__bootFailed/.test(indexSrc));
      assert("v18：index.html 的保險計時器 15 秒、在 module script 之前", /setTimeout\(function \(\) \{ if \(!window\.__appBooted\) window\.__bootFailed\(\); \}, 15000\)/.test(indexSrc) && indexSrc.indexOf("window.__bootFailed = function") < indexSrc.indexOf('<script type="module"'));
      assert("v18：重試卡文案與按鈕", indexSrc.includes("小小理財島沒有載完整，可能是網路不穩。帳本還在這台裝置裡，不會不見。") && /data-boot-reload style="min-width:44px;min-height:44px/.test(indexSrc));
      assertEqual("v45：sw.js 版本", (/const VERSION = '([^']+)'/.exec(swSrc) || [])[1], "v45");
      assertEqual("v45：build.js 的 BUILD 跟 sw.js 同一版", BUILD, "v45");
      assert("v33：sw.js 的 CORE 有 reminders.js", swSrc.includes("'./js/reminders.js'"));
      assert("v40：sw.js 的 CORE 有 icons.js（common.js 靜態匯入它，漏了離線開不起來）", swSrc.includes("'./js/ui/icons.js'"));
      assert("v42：sw.js 的 CORE 有 garden.js（home.js 靜態匯入它，漏了離線開不起來）", swSrc.includes("'./js/ui/garden.js'"));
    });

    await section("v18 跨版守衛（build.js）：舊殼載到新頁面整頁重新整理一次、不會無限迴圈", async () => {
      const read = async (file) => (await fetch(new URL(file, import.meta.url), { cache: "no-store" })).text();
      const swSrc = await read("../sw.js");
      const appSrc = await read("../js/app.js");
      assertEqual("v18：build.js 的 BUILD 等於 sw.js 的 VERSION", BUILD, (/const VERSION = '([^']+)'/.exec(swSrc) || [])[1]);
      assert("v18：build.js 在 sw.js 的 CORE 裡", /const CORE = \[[\s\S]*'\.\/js\/build\.js'[\s\S]*\];/.test(swSrc));
      assert("v18：app.js 靜態載入 build.js、開機時設 window.__APP_BUILD", /^import \{ BUILD \} from "\.\/build\.js";/m.test(appSrc) && /window\.__APP_BUILD = BUILD;/.test(appSrc));
      // app.js 的 route.load 載入的每一支都要掛守衛（render、mount 第一行）
      const lazy = Array.from(appSrc.matchAll(/load: \(\) => import\("\.\/ui\/([\w-]+\.js)"\)/g)).map((match) => match[1]);
      assertEqual("v18：延遲載入的頁面模組清單", lazy, ["home.js", "growth.js", "history.js", "more.js", "parent.js", "parent-investments.js"]);
      for (const file of lazy) {
        const src = await read(`../js/ui/${file}`);
        assert(`v18：${file} 從 build.js 匯入守衛`, /^import \{ reloadIfShellIsOld \} from "\.\.\/build\.js";/m.test(src));
        assert(`v18：${file} 的 render 第一行就是守衛`, /export function render\(ctx\) \{\s*if \(reloadIfShellIsOld\(\)\) return "";/.test(src));
        assert(`v18：${file} 的 mount 第一行就是守衛`, /export function mount\(root, ctx\) \{\s*if \(reloadIfShellIsOld\(\)\) return;/.test(src));
      }
      const buildSrc = await read("../js/build.js");
      assert("v18：build.js 不匯入任何模組（舊殼的 common.js 沒有新匯出）", !/^\s*import\s/m.test(buildSrc));

      assertEqual("v18：判斷——同一版", buildDecision("v18", "v18", null), "same");
      assertEqual("v18：判斷——舊殼（v14 沒設版本）第一次", buildDecision(undefined, "v18", null), "reload");
      assertEqual("v18：判斷——已經為這一版整理過一次仍不符：照常畫", buildDecision(undefined, "v18", "v18"), "draw");
      assertEqual("v18：判斷——整理過的是更舊的一版：這一版還要再整理一次", buildDecision("v18", "v19", "v18"), "reload");

      const fakeStorage = () => { const map = new Map(); return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => { map.set(k, String(v)); }, map }; };
      const shellBefore = globalThis.__APP_BUILD;
      try {
        let reloads = 0;
        const storage = fakeStorage();
        globalThis.__APP_BUILD = BUILD;
        assertEqual("v18：同一版：不整理", [reloadIfShellIsOld({ storage, reload: () => { reloads += 1; } }), reloads, storage.map.size], [false, 0, 0]);
        delete globalThis.__APP_BUILD;   // v14 的殼沒有設
        assertEqual("v18：舊殼第一次：整理一次並記下", [reloadIfShellIsOld({ storage, reload: () => { reloads += 1; } }), reloads, storage.getItem("money-island.build-reloaded")], [true, 1, BUILD]);
        assertEqual("v18：已經在整理：render 之後的 mount 也收手、不再叫第二次", [reloadIfShellIsOld({ storage, reload: () => { reloads += 1; } }), reloads], [true, 1]);
        resetBuildGuardForTest();        // 模擬整理完的下一頁（sessionStorage 還在）
        assertEqual("v18：整理過一次仍不符：照常畫、不再整理（防無限迴圈）", [reloadIfShellIsOld({ storage, reload: () => { reloads += 1; } }), reloads], [false, 1]);
        const broken = { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); } };
        assertEqual("v18：sessionStorage 不能用：不整理（記不下就不冒迴圈的險）", [reloadIfShellIsOld({ storage: broken, reload: () => { reloads += 1; } }), reloads], [false, 1]);
        const readOnly = { getItem: () => null, setItem() {} };
        assertEqual("v18：sessionStorage 寫了讀不回來：不整理", [reloadIfShellIsOld({ storage: readOnly, reload: () => { reloads += 1; } }), reloads], [false, 1]);
      } finally {
        resetBuildGuardForTest();
        globalThis.__APP_BUILD = shellBefore === undefined ? BUILD : shellBefore;
      }
    });

    await section("批 2 B 舊版 localStorage 的 .broken 搬進 IndexedDB", async () => {
      const LEGACY = "money-island.v1.broken";
      const copies = () => fakes.idb.dump("money_island_broken", "ledgers").map((record) => record.raw);
      assertEqual("沒有舊版留存：什麼都不做", await realDb.migrateLegacyBroken(), "none");
      fakes.storage.setItem(LEGACY, "{舊版壞掉的帳本");
      assertEqual("舊版留存：搬進去", await realDb.migrateLegacyBroken(), "moved");
      assert("舊版留存：IndexedDB 裡有那一份", copies().includes("{舊版壞掉的帳本"));
      assertEqual("舊版留存：存進去之後才移除 localStorage 那把鑰匙", fakes.storage.getItem(LEGACY), null);
      const countAfter = copies().length;
      fakes.storage.setItem(LEGACY, "{舊版壞掉的帳本");
      assertEqual("舊版留存：同一份內容再搬一次", await realDb.migrateLegacyBroken(), "moved");
      assertEqual("舊版留存：相同內容不重存", copies().length, countAfter);
      assert("舊版留存：最多三份", copies().length <= 3);

      fakes.storage.setItem(LEGACY, "{存不進去的舊版帳本");
      fakes.idb.control.failOpen = true;
      assertEqual("資料庫打不開：不搬", await realDb.migrateLegacyBroken(), "kept");
      assertEqual("資料庫打不開：localStorage 那把鑰匙原封不動", fakes.storage.getItem(LEGACY), "{存不進去的舊版帳本");
      fakes.idb.control.failOpen = false;
      fakes.idb.control.failWrites = true;
      assertEqual("寫不進去：不搬", await realDb.migrateLegacyBroken(), "kept");
      assertEqual("寫不進去：localStorage 那把鑰匙原封不動", fakes.storage.getItem(LEGACY), "{存不進去的舊版帳本");
      fakes.idb.control.failWrites = false;
      assertEqual("下次開機資料庫好了：照樣搬", await realDb.migrateLegacyBroken(), "moved");
      assertEqual("下次開機資料庫好了：鑰匙才移除", fakes.storage.getItem(LEGACY), null);

      // 開機時兩邊同時寫（這次讀不出來的那份＋舊版搬家）：排隊寫，不會在同一毫秒互相蓋掉
      fakes.storage.setItem("money-island.v1", "{同時壞掉的這一份");
      fakes.storage.setItem(LEGACY, "{同時搬家的舊版");
      realDb.load();
      await Promise.all([realDb.ensureBrokenPreserved(), realDb.migrateLegacyBroken()]);
      assert("同時寫：兩份都在", copies().includes("{同時壞掉的這一份") && copies().includes("{同時搬家的舊版"), JSON.stringify(copies()));
      fakes.storage.removeItem("money-island.v1");
      realDb.load();
    });

    await section("批 2 C 家長區列出留存的原始內容", async () => {
      const listed = await realDb.listBrokenCopies();
      assert("清單：讀得到留存（由新到舊）", listed.length > 0 && listed.every((record, index) => index === 0 || listed[index - 1].ts > record.ts));
      assert("清單：每份都帶原始內容可以下載", listed.every((record) => typeof record.raw === "string"));
      fakes.idb.control.failOpen = true;
      await assertThrows("清單：資料庫打不開就丟錯，不回「沒有」", realDb.BROKEN_COPIES_READ_ERROR, () => realDb.listBrokenCopies());
      fakes.idb.control.failOpen = false;
      fakes.idb.control.failReads = true;
      await assertThrows("清單：讀到一半出錯也丟錯", realDb.BROKEN_COPIES_READ_ERROR, () => realDb.listBrokenCopies());
      fakes.idb.control.failReads = false;

      const parentPage = await import("../js/ui/parent.js");
      assertEqual("面板：還沒讀到時不顯示", String(parentPage.brokenCopiesMarkup(null, true)), "");
      assertEqual("面板：沒有留存就不顯示這區", String(parentPage.brokenCopiesMarkup([], true)), "");
      const failed = String(parentPage.brokenCopiesMarkup(false, true));
      assert("面板：讀不出來就講讀不出來，不講沒有", failed.includes("讀不出來") && !failed.includes("沒有"), failed);
      const doc = new DOMParser().parseFromString(String(parentPage.brokenCopiesMarkup(listed, true)), "text/html");
      const buttons = [...doc.querySelectorAll('[data-action="download-broken"]')];
      assertEqual("面板：每份一顆下載", buttons.map((button) => Number(button.dataset.ts)), listed.map((record) => record.ts));
      assert("面板：每份寫出時間與大小", [...doc.querySelectorAll(".parent-row small")].every((small) => /(位元組|KB|MB)$/.test(small.textContent)) && doc.querySelectorAll(".parent-row b").length === listed.length);
      assert("面板：還沒解鎖時下載鈕不能按", [...new DOMParser().parseFromString(String(parentPage.brokenCopiesMarkup(listed, false)), "text/html").querySelectorAll('[data-action="download-broken"]')].every((button) => button.disabled));
    });

    // ================= 批 5 驗收後修正（2026-10-05）=================
    const parentPageModule = await import("../js/ui/parent.js");

    // 把家長區畫進一個暫時的 #app（parent.js 的佔位收尾、more.js 的放開都找 #app）
    const mountPage = (pageModule, extra = {}) => {
      const host = document.createElement("div");
      host.id = "app";
      document.body.append(host);
      const makeCtx = () => {
        const current = store.getState();
        const view = derive(current);
        return { state: current, view, profile: view.profiles[0], profiles: view.profiles, unlocked: true, pinStatus: "unlocked", navigate() {}, chooseProfile() {}, refresh, ...extra };
      };
      function refresh() {
        const ctx = makeCtx();
        host.innerHTML = String(pageModule.render(ctx));
        pageModule.mount(host, ctx);
      }
      refresh();
      return { host, refresh, remove() { host.remove(); } };
    };
    const pendingTransfers = () => store.getState().savingsTransfers.filter((item) => item.status === "pending");
    const seedTransfers = async (count) => {
      db.reset();
      store.hydrate(twoKids());
      await pin.assert(PARENT_PIN);
      const owner = kidNamed("阿甲");
      await store.addTransaction({ profileId: owner.id, kind: "allowance", amount: 1000, operationId: `selftest-b5fix-allowance-${count}` });
      for (let i = 0; i < count; i += 1) {
        await store.updateSavingsTransfer({ action: "request", profileId: owner.id, amount: 10 + i, note: `第 ${i + 1} 筆`, operationId: `selftest-b5fix-transfer-${count}-${i}` });
      }
    };

    await section("批 5 疑問-2 同一筆已經有佔位：之後的確認／不執行一律不理", async () => {
      await seedTransfers(2);
      const page = mountPage(parentPageModule);
      try {
        const firstId = page.host.querySelector('.inbox-list > .inbox-item [data-action="approve-transfer"]').dataset.id;
        const button = () => page.host.querySelector(`[data-action="approve-transfer"][data-id="${firstId}"]`);
        const hold = parentPageModule.holdInboxRow(page.host, button(), "已確認 ✓");
        assertEqual("登記佔位後：這一筆算「已經在處理」", parentPageModule.inboxRowHeld(firstId), true);
        assertEqual("登記佔位後：別筆不受影響", parentPageModule.inboxRowHeld(pendingTransfers().find((item) => item.id !== firstId).id), false);
        button().click();
        page.host.querySelector(`[data-action="reject-transfer"][data-id="${firstId}"]`).click();
        await wait(300);
        assertEqual("有佔位時再按「確認存入」「不執行」：都不理，還是待辦", store.getState().savingsTransfers.find((item) => item.id === firstId).status, "pending");
        hold.cancel();
        assertEqual("撤掉佔位後：不再算處理中", parentPageModule.inboxRowHeld(firstId), false);
        button().click();
        assert("撤掉佔位後按「確認存入」：照常核准", await waitFor(() => store.getState().savingsTransfers.find((item) => item.id === firstId).status === "approved"));
        assertEqual("處理完的那一筆：佔位留著（1 秒內再按也不理）", parentPageModule.inboxRowHeld(firstId), true);
        await wait(1100);
        assertEqual("1 秒後佔位收掉", parentPageModule.inboxRowHeld(firstId), false);
      } finally {
        page.remove();
        db.reset();
      }
    });

    await section("v29 家長區各區順序：預設、存讀、未知放最後、恢復預設、待辦隱藏不影響", async () => {
      const P = parentPageModule;
      const KEY = "money-island.v1.parentOrder";
      const ls = globalThis.localStorage;
      const shownOrder = (host) => [...host.querySelectorAll("[data-parent-blocks] > [data-parent-block]")].map((node) => node.dataset.parentBlock);
      ls.removeItem(KEY);
      try {
        assertEqual("v29 順序鍵名", P.PARENT_ORDER_KEY, KEY);
        assertEqual("v29 預設順序：待辦、投資、專案在最上，其餘照原本相對順序（v33：每月提醒在預先儲蓄比例之後）",
          P.DEFAULT_PARENT_ORDER, ["inbox", "invest", "projects", "backup", "cloud", "rate", "remind", "kids", "data", "guide"]);
        assertEqual("v29 沒存過：讀回預設", P.loadParentOrder(), P.DEFAULT_PARENT_ORDER);
        assertEqual("v29 存了不是陣列的東西：用預設", P.mergeParentOrder({ a: 1 }), P.DEFAULT_PARENT_ORDER);
        ls.setItem(KEY, "{壞掉的 JSON");
        assertEqual("v29 存的內容壞掉：用預設、不丟錯", P.loadParentOrder(), P.DEFAULT_PARENT_ORDER);
        assertEqual("v29 未知名稱略過、重複只算一次、不是字串略過、沒列到的（新區塊）放最後",
          P.mergeParentOrder(["guide", "未來的新區塊", "guide", 3, null, "inbox"]),
          ["guide", "inbox", "invest", "projects", "backup", "cloud", "rate", "remind", "kids", "data"]);
        assertEqual("v29 新區塊（存的清單裡沒有）放最後",
          P.mergeParentOrder(["inbox", "invest", "projects"], ["inbox", "invest", "projects", "newBlock"]),
          ["inbox", "invest", "projects", "newBlock"]);
        const custom = ["guide", "data", "kids", "remind", "rate", "cloud", "backup", "projects", "invest", "inbox"];
        assert("v29 儲存成功", P.saveParentOrder(custom));
        assertEqual("v29 儲存後讀回同一份", P.loadParentOrder(), custom);
        assertEqual("v29 存的就是名稱陣列（不進帳本）", JSON.parse(ls.getItem(KEY)), custom);
        assertEqual("v29 帳本裡沒有順序", JSON.stringify(store.getState() || {}).includes("parentOrder"), false);
        assertEqual("v29 下移：跟下一個看得到的對調", P.moveParentBlock(P.DEFAULT_PARENT_ORDER, "inbox", 1).slice(0, 3), ["invest", "inbox", "projects"]);
        assertEqual("v29 上移第一個：不動", P.moveParentBlock(P.DEFAULT_PARENT_ORDER, "inbox", -1), P.DEFAULT_PARENT_ORDER);
        assertEqual("v29 待辦看不到時：投資上移不跟待辦換（不動），待辦位置也不變",
          P.moveParentBlock(P.DEFAULT_PARENT_ORDER, "invest", -1, P.DEFAULT_PARENT_ORDER.filter((name) => name !== "inbox")), P.DEFAULT_PARENT_ORDER);
        assertEqual("v29 待辦看不到時：專案上移跟投資換，待辦仍在第一",
          P.moveParentBlock(P.DEFAULT_PARENT_ORDER, "projects", -1, P.DEFAULT_PARENT_ORDER.filter((name) => name !== "inbox")).slice(0, 3), ["inbox", "projects", "invest"]);
        assert("v29 恢復預設：清掉存的", P.resetParentOrder() && ls.getItem(KEY) === null);
        assertEqual("v29 恢復預設後讀回預設", P.loadParentOrder(), P.DEFAULT_PARENT_ORDER);

        // 畫面：照存的順序畫；沒有待辦時待辦不畫、其他順序不變
        await seedTransfers(1);
        let page = mountPage(P);
        try {
          assertEqual("v29 畫面：預設順序", shownOrder(page.host), P.DEFAULT_PARENT_ORDER);
          assertEqual("v29 畫面：平常沒有上移／下移", page.host.querySelectorAll('[data-action="order-up"], [data-action="order-down"]').length, 0);
          assert("v29 畫面：最上方有「調整順序」", Boolean(page.host.querySelector('[data-parent-order-bar] [data-action="order-edit"]')));
          page.host.querySelector('[data-action="order-edit"]').click();
          assert("v29 按「調整順序」：每一區都有上移、下移", await waitFor(() => page.host.querySelectorAll('[data-action="order-up"]').length === 10 && page.host.querySelectorAll('[data-action="order-down"]').length === 10));
          assert("v29 調整中：第一區上移、最後一區下移不能按",
            page.host.querySelector('[data-parent-block="inbox"] [data-action="order-up"]').disabled
            && page.host.querySelector('[data-parent-block="guide"] [data-action="order-down"]').disabled
            && !page.host.querySelector('[data-parent-block="inbox"] [data-action="order-down"]').disabled);
          page.host.querySelector('[data-parent-block="projects"] [data-action="order-up"]').click();
          assertEqual("v29 專案上移：畫面上換到投資前面", shownOrder(page.host).slice(0, 3), ["inbox", "projects", "invest"]);
          assertEqual("v29 專案上移：存進這台裝置", JSON.parse(ls.getItem(KEY)).slice(0, 3), ["inbox", "projects", "invest"]);
          page.host.querySelector('[data-parent-block="guide"] [data-action="order-up"]').click();
          page.refresh();
          assertEqual("v29 重繪後照存的順序", shownOrder(page.host), ["inbox", "projects", "invest", "backup", "cloud", "rate", "remind", "kids", "guide", "data"]);
          page.host.querySelector('[data-action="order-reset"]').click();
          assert("v29 恢復預設順序：畫面回到預設", await waitFor(() => JSON.stringify(shownOrder(page.host)) === JSON.stringify(P.DEFAULT_PARENT_ORDER)));
          assertEqual("v29 恢復預設順序：存的清掉", ls.getItem(KEY), null);
          page.host.querySelector('[data-action="order-done"]').click();
          assert("v29 按「完成」：上移／下移收起", await waitFor(() => !page.host.querySelector('[data-action="order-up"]')));
        } finally {
          page.remove();
        }
        P.saveParentOrder(["kids", "inbox", "invest"]);
        await seedTransfers(0);
        page = mountPage(P);
        try {
          assertEqual("v29 沒有待辦：待辦不畫，其他照存的順序、沒列到的放最後",
            shownOrder(page.host), ["kids", "invest", "projects", "backup", "cloud", "rate", "remind", "data", "guide"]);
          assertEqual("v29 沒有待辦：存的順序不被改掉（待辦仍排第二）", JSON.parse(ls.getItem(KEY)), ["kids", "inbox", "invest", "projects", "backup", "cloud", "rate", "remind", "data", "guide"]);
        } finally {
          page.remove();
        }
      } finally {
        ls.removeItem(KEY);
        db.reset();
      }
    });

    await section("v29 每月回顧：支出那格顯示負數、0 元不加負號", async () => {
      const growthModule = await import("../js/ui/growth.js");
      await seedTransfers(0);   // 阿甲：零用錢 1000，還沒有支出
      let page = mountPage(growthModule);
      const spendTile = () => page.host.querySelector('[data-tab-panel="review"] [data-stat="spend"] .stat-value');
      try {
        assertEqual("v29 沒有支出：顯示 $0、不加負號", spendTile().textContent.trim().replace(/\s/g, ""), "$0");
        assert("v29 沒有支出：不是負數顏色", !spendTile().classList.contains("is-negative"));
      } finally {
        page.remove();
      }
      await store.addTransaction({ profileId: kidNamed("阿甲").id, kind: "spend", amount: 300, operationId: "selftest-v29-spend-300" });
      page = mountPage(growthModule);
      try {
        assertEqual("v29 支出 300：顯示 -$300", spendTile().textContent.trim().replace(/\s/g, ""), "-$300");
        assert("v29 支出 300：用負數顏色（跟全部的錢變化同一個 is-negative）", spendTile().classList.contains("is-negative"));
        assert("v29 每月回顧標題：分段、不在詞中間斷（「我存給未來」是同一段）",
          [...page.host.querySelectorAll('[data-tab-panel="review"] .stat-chunk')].some((chunk) => chunk.textContent === "我存給未來"));
        assert("v29 「?」在「全部的錢變化」同一段裡",
          Boolean([...page.host.querySelectorAll('[data-tab-panel="review"] .stat-chunk')].find((chunk) => chunk.textContent.startsWith("全部的錢變化") && chunk.querySelector(".info-tip"))));
      } finally {
        page.remove();
        db.reset();
      }
    });

    await section("v29 待辦：沒有待辦時整張卡片不顯示，有待辦照常顯示", async () => {
      await seedTransfers(0);
      let page = mountPage(parentPageModule);
      try {
        assertEqual("v29 沒有待辦：沒有待辦卡片", page.host.querySelectorAll(".parent-card-inbox").length, 0);
        assert("v29 沒有待辦：也沒有「這個月都核對過了」空卡", !page.host.textContent.includes("這個月都核對過了"));
        assert("v29 沒有待辦：其他卡片照常（投資入口還在）", Boolean(page.host.querySelector(".parent-card-invest")));
      } finally {
        page.remove();
      }
      await seedTransfers(1);
      page = mountPage(parentPageModule);
      try {
        assertEqual("v29 有一筆待辦：待辦卡片在", page.host.querySelectorAll(".parent-card-inbox").length, 1);
        const id = pendingTransfers()[0].id;
        page.host.querySelector(`[data-action="approve-transfer"][data-id="${id}"]`).click();
        assert("v29 核准最後一筆：帳本裡已核准", await waitFor(() => store.getState().savingsTransfers.find((item) => item.id === id).status === "approved"));
        await wait(50);
        page.refresh();   // app 裡 commit 後會整頁重繪；這裡手動重繪一次
        assert("v29 核准最後一筆：1 秒內卡片還在、原位是佔位列", Boolean(page.host.querySelector(`.parent-card-inbox [data-inbox-ghost="${id}"]`)));
        await wait(1100);
        assertEqual("v29 佔位收掉後：整張待辦卡片拿掉", page.host.querySelectorAll(".parent-card-inbox").length, 0);
        page.refresh();
        assertEqual("v29 重繪後：還是沒有待辦卡片", page.host.querySelectorAll(".parent-card-inbox").length, 0);
      } finally {
        page.remove();
        db.reset();
      }
    });

    // ================= v30（2026-12-12 作者在 iPhone 上點名）=================
    await section("v30 姓名切換列：首頁、成長、紀錄同一個元件；鎖頭併在同一列；超過三位可滑", async () => {
      const homeModule = await import("../js/ui/home.js");
      const growthModule = await import("../js/ui/growth.js");
      const historyModule = await import("../js/ui/history.js");
      await seedTransfers(0);
      const shapes = [];
      for (const [name, mod] of [["首頁", homeModule], ["成長", growthModule], ["紀錄", historyModule]]) {
        const page = mountPage(mod);
        try {
          const head = page.host.querySelector(".page-head");
          const bars = page.host.querySelectorAll("[data-kid-switcher]");
          const bar = bars[0];
          const buttons = bar ? [...bar.querySelectorAll(":scope > .kid-btn[data-choose-profile]")] : [];
          assertEqual(`v30 ${name}：頁首只有一列姓名切換、每位孩子一顆`, [bars.length, Boolean(bar && head && head.contains(bar)), buttons.length], [1, true, store.getState().profiles.length]);
          assertEqual(`v30 ${name}：選中的是目前的孩子（aria-pressed）`, buttons.filter((button) => button.getAttribute("aria-pressed") === "true").map((button) => button.dataset.chooseProfile), [derive(store.getState()).profiles[0].id]);
          assertEqual(`v30 ${name}：看得到的頁面標題拿掉了`, page.host.querySelectorAll(".page-title").length, 0);
          const lock = head ? head.querySelector(".lock-btn") : null;
          assertEqual(`v30 ${name}：鎖頭${name === "首頁" ? "沒有加" : "在姓名列同一列、最右邊"}`,
            name === "首頁" ? Boolean(lock) : Boolean(lock && lock.closest(".page-head-right") && head.lastElementChild === lock.closest(".page-head-right") && lock.closest(".page-head-right").previousElementSibling === bar),
            name !== "首頁");
          assertEqual(`v30 ${name}：本文裡沒有第二組孩子切換`, page.host.querySelectorAll(".page-body [data-choose-profile]").length, 0);
          shapes.push([bar && bar.className, buttons.map((button) => [button.className.replace(" is-active", ""), [...button.children].map((child) => child.className)])]);
          if (name === "紀錄") {
            const counts = buttons.map((button) => (button.querySelector(".kid-text > small") || {}).textContent);
            assertEqual("v39 紀錄：按鈕上不再顯示「N 筆」", counts, buttons.map(() => undefined));
            assertEqual("v30 紀錄：「某某的紀錄」只留給螢幕閱讀器", (head.querySelector("h1.sr-only") || {}).textContent, `${kidNamed("阿甲").name}的紀錄`);
          }
        } finally {
          page.remove();
        }
      }
      assert("v30 三頁的姓名列是同一個元件（同樣的 class 與按鈕結構）", shapes.length === 3 && shapes.every((shape) => JSON.stringify(shape) === JSON.stringify(shapes[0])), JSON.stringify(shapes));
      const five = Array.from({ length: 5 }, (_, index) => ({ id: `kid-${index}`, name: `孩子${index + 1}`, avatar: "🙂", accent: "#5aae9b" }));
      const many = new DOMParser().parseFromString(String(common.kidSwitcher(five, "kid-2")), "text/html").querySelector("[data-kid-switcher]");
      const few = new DOMParser().parseFromString(String(common.kidSwitcher(five.slice(0, 3), "kid-0")), "text/html").querySelector("[data-kid-switcher]");
      assertEqual("v30 五位：標成可滑（data-many）、五顆；三位：不標", [many.hasAttribute("data-many"), many.querySelectorAll(".kid-btn").length, few.hasAttribute("data-many")], [true, 5, false]);
      const css = await (await fetch(new URL("../app.css", import.meta.url), { cache: "no-store" })).text();
      assert("v30 app.css：姓名列可以橫向捲動、三位以內等寬（flex: 1 1 0）、超過三位每顆最小寬度",
        /\.kid-switcher \{[^}]*overflow-x: auto;/.test(css) && /\.kid-btn \{[^}]*flex: 1 1 0;/.test(css) && /\.kid-switcher\[data-many\] \.kid-btn \{ flex: 1 0 min\(calc\(\(100% - 24px\) \/ 3\.3\), 160px\); \}/.test(css));
      assert("v30 app.js 畫完會把選中的孩子捲進姓名列看得到的範圍", typeof common.syncKidSwitcher === "function"
        && /syncKidSwitcher\(\);/.test(await (await fetch(new URL("../js/app.js", import.meta.url), { cache: "no-store" })).text()));
      db.reset();
    });

    await section("v30 首頁錢包兩層、多檔副標、投資卡片、記零用錢彈窗用語", async () => {
      const homeModule = await import("../js/ui/home.js");
      const growthModule = await import("../js/ui/growth.js");
      const { money } = await import("../js/util.js");
      await seedTransfers(0);   // 阿甲：零用錢 1000（30% → 爸媽銀行 300）
      const owner = kidNamed("阿甲");
      await store.addTransaction({ profileId: owner.id, kind: "allowance", amount: 9000, operationId: "selftest-v30-allowance" });
      const viewOf = () => derive(store.getState()).profiles.find((item) => item.id === owner.id);

      // 沒有持股
      let page = mountPage(homeModule);
      try {
        const etf = page.host.querySelector("[data-wallet-etf] .wallet-caption");
        assertEqual("v30 沒有持股：ETF 那一行照舊只有理念句", etf && etf.textContent, "長期投資，會漲也會跌");
        assertEqual("v30 留給未來＝爸媽銀行＋ETF 市值（沒有持股）", page.host.querySelector("[data-future-total]").textContent.trim(), money(viewOf().bankBalance + viewOf().marketValue));
        const bank = page.host.querySelector("[data-wallet-bank]");
        assert("v30 爸媽銀行在「留給未來」底下、標「累積」、副標開頭「投資前的累積；」",
          Boolean(bank && bank.closest("[data-future-group]")) && bank.querySelector(".wallet-tag").textContent === "累積" && bank.querySelector(".wallet-caption").textContent.startsWith("投資前的累積；有存錢獎勵；"));
        const caption = bank.querySelector(".wallet-caption");
        assert("v30 爸媽銀行副標整句都在不換行的片段裡（只在片段之間換行，不會斷在詞中間）",
          [...caption.childNodes].every((node) => node.nodeType === 1 && node.classList.contains("cap-chunk")) && caption.querySelectorAll(".cap-chunk").length === 4,
          caption.innerHTML);
        assertEqual("v30 ETF 小森林在「留給未來」底下、標「投資」", [Boolean(page.host.querySelector("[data-wallet-etf]").closest("[data-future-group]")), page.host.querySelector("[data-wallet-etf] .wallet-tag").textContent], [true, "投資"]);
      } finally {
        page.remove();
      }
      page = mountPage(growthModule);
      try {
        assertEqual("v30 投資卡片沒有持股：一句說明、門檻跟首頁同一個數字", (page.host.querySelector("[data-invest-empty]") || {}).textContent, `還沒有投資。爸媽銀行存到 ${money(common.PLANT_THRESHOLD)} 後，可以請爸媽協助種樹。`);
      } finally {
        page.remove();
      }

      // 一檔
      await store.addInvestmentPurchase({ profileId: owner.id, symbol: "0050", name: "元大台灣 50", category: "ETF", units: 10, totalCost: 1000, operationId: "selftest-v30-buy-1", parentPin: PARENT_PIN });
      const holdingOf = (symbol) => store.getState().holdings.find((item) => item.profileId === owner.id && item.symbol === symbol);
      await store.updateHoldingMarketValue({ holdingId: holdingOf("0050").id, marketValue: 1300, parentPin: PARENT_PIN });
      page = mountPage(homeModule);
      try {
        assertEqual("v30 一檔：副標照舊（代號 · 股數 · 報酬率）", page.host.querySelector("[data-wallet-etf] .wallet-caption").textContent, "0050 · 10 股 · +30.0%\n長期投資，會漲也會跌");
      } finally {
        page.remove();
      }

      // 兩檔
      await store.addInvestmentPurchase({ profileId: owner.id, symbol: "00646", name: "元大 S&P 500", category: "ETF", units: 2, totalCost: 500, operationId: "selftest-v30-buy-2", parentPin: PARENT_PIN });
      await store.updateHoldingMarketValue({ holdingId: holdingOf("00646").id, marketValue: 450, parentPin: PARENT_PIN });
      const kid = viewOf();
      assertEqual("v30 前提：總市值 1750、總成本 1500", [kid.marketValue, kid.stockCost], [1750, 1500]);
      page = mountPage(homeModule);
      try {
        assertEqual("v30 兩檔：副標「N 檔 · 整體 +x.x%」＋理念句", page.host.querySelector("[data-wallet-etf] .wallet-caption").textContent, "2 檔 · 整體 +16.7%\n長期投資，會漲也會跌");
        assertEqual("v30 留給未來＝爸媽銀行＋ETF 市值（兩檔）", page.host.querySelector("[data-future-total]").textContent.trim(), money(kid.bankBalance + kid.marketValue));
        assertEqual("v30 留給未來的數字（爸媽銀行 1500＋市值 1750）", [kid.bankBalance, page.host.querySelector("[data-future-total]").textContent.trim()], [1500, money(3250)]);
      } finally {
        page.remove();
      }
      page = mountPage(growthModule);
      try {
        const rows = [...page.host.querySelectorAll("[data-invest-card] [data-invest-row]")];
        const total = page.host.querySelector("[data-invest-card] [data-invest-total]");
        assertEqual("v30 投資卡片：每一檔一列、最上面一行合計", [rows.length, Boolean(total), total && total.parentElement.firstElementChild === total], [2, true, true]);
        assertEqual("v30 投資卡片：合計市值與整體報酬率（跟首頁同一組數字）",
          [total.querySelector("[data-invest-value]").textContent, total.querySelector("[data-invest-rate]").textContent, total.querySelector("small").textContent],
          [money(1750), "+16.7%", `2 檔 · 成本 ${money(1500)}`]);
        assertEqual("v30 投資卡片：各列的市值加起來等於合計", rows.reduce((sum, row) => sum + Number(row.querySelector("[data-invest-value]").textContent.replace(/[^\d]/g, "")), 0), 1750);
        const bySymbol = Object.fromEntries(rows.map((row) => [row.querySelector(".invest-symbol").textContent, row]));
        assertEqual("v30 投資卡片：代號、名稱、股數、成本、報酬率與漲跌顏色",
          [bySymbol["0050"].querySelector("b").textContent, bySymbol["0050"].querySelector("small").textContent, bySymbol["0050"].querySelector("[data-invest-rate]").textContent, bySymbol["0050"].querySelector("[data-invest-rate]").className,
            bySymbol["00646"].querySelector("[data-invest-rate]").textContent, bySymbol["00646"].querySelector("[data-invest-rate]").className],
          ["0050 元大台灣 50", `10 股 · 成本 ${money(1000)}`, "+30.0%", "is-up", "-10.0%", "is-down"]);
        assertEqual("v30 投資卡片：唯讀（沒有按鈕、沒有 data-writes）", page.host.querySelectorAll("[data-invest-card] button, [data-invest-card] [data-writes]").length, 0);
      } finally {
        page.remove();
      }
      assertEqual("v30 整體報酬率：成本 0 時不顯示百分比", [common.returnRateText(500, 0), common.returnRateText(1750, 1500), common.returnRateText(900, 1000)], ["", "+16.7%", "-10.0%"]);

      // 記零用錢彈窗：「先存」改成「留給未來」
      const modalRoot = document.createElement("div");
      modalRoot.id = "modal-root";
      document.body.append(modalRoot);
      page = mountPage(homeModule);
      try {
        page.host.querySelector('[data-action="open-allowance"]').click();
        const labels = [...modalRoot.querySelectorAll(".preview-split > span")].map((span) => span.textContent.replace(/\s+/g, " ").trim());
        assertEqual("v30 記零用錢彈窗：「留給未來 30%」「自己安排 70%」", labels, [`${money(0)}留給未來 30%`, `${money(0)}自己安排 70%`]);
        assert("v30 記零用錢彈窗：沒有「先存」", !modalRoot.textContent.includes("先存"));
      } finally {
        common.closeModal();
        page.remove();
        modalRoot.remove();
        db.reset();
      }
    });

    await section("v30 總資產圖：圓點跟折線用同一個座標換算", async () => {
      const growthModule = await import("../js/ui/growth.js");
      await seedTransfers(0);
      const owner = kidNamed("阿甲");
      for (const [index, amount] of [200, 800, 1500, 3000].entries()) {
        await store.addTransaction({ profileId: owner.id, kind: "allowance", amount, operationId: `selftest-v30-chart-${index}` });
      }
      // 把紀錄攤到不同月份（只在畫面用的副本上改，不動帳本），折線才有好幾個點
      const current = clone(store.getState());
      const mine = current.activities.filter((item) => item.profileId === owner.id);
      mine.forEach((item, index) => { item.entryDate = `2025-${String(1 + (index % 12)).padStart(2, "0")}-15`; });
      const view = derive(current);
      const markup = String(growthModule.render({ state: current, view, profile: view.profiles.find((item) => item.id === owner.id), profiles: view.profiles, unlocked: false, pinStatus: "locked", navigate() {}, refresh() {}, chooseProfile() {} }));
      const doc = new DOMParser().parseFromString(markup, "text/html");
      const svg = doc.querySelector(".line-chart-stage svg");
      const viewH = Number(svg.getAttribute("viewBox").split(/\s+/)[3]);
      const vertices = doc.querySelector(".line-chart-stage polyline").getAttribute("points").trim().split(/\s+/).map((pair) => pair.split(",").map(Number));
      const dots = [...doc.querySelectorAll(".line-chart-stage .chart-point")].map((dot) => [parseFloat(dot.style.left), parseFloat(dot.style.top)]);
      assert("v30 前提：折線有好幾個點、每個點一顆圓點", vertices.length >= 4 && vertices.length === dots.length, `${vertices.length}／${dots.length}`);
      // CSS 解析 style 時只留 6 位有效數字：容差 0.001 個百分點（156px 高的舞台上約 0.002px）
      const off = dots.map(([left, top], index) => Math.max(Math.abs(left - vertices[index][0]), Math.abs(top - vertices[index][1] / viewH * 100)));
      assert("v30 圓點的 left／top（%）等於折線頂點的 x／(y ÷ viewBox 高)（差 < 0.001 個百分點）", off.every((value) => value < 0.001), JSON.stringify({ dots, vertices, viewH }));
      assert("v30 這個測試抓得到舊寫法（top: y%）：至少一點差超過 1 個百分點",
        vertices.some(([, y]) => Math.abs(y - y / viewH * 100) > 1));
      db.reset();
    });

    await section("v30 頂端色塊：雲端狀態那一行在固定色塊裡、不在捲動內容裡", async () => {
      try {
        common.setCloudLedgerProvider(() => ({ key: "ready", text: "雲端記帳 · 已連線", held: false, offline: false, tone: "success" }));
        const doc = new DOMParser().parseFromString(String(common.appShell({ page: "home", title: "測試", ctx: {} })), "text/html");
        const bar = doc.querySelector("[data-top-bar]");
        assertEqual("v30 雲端模式：狀態行在 .top-bar（.app 的第一個子元素）裡、.page 裡沒有",
          [Boolean(bar && bar.querySelector("[data-cloud-status]")), bar && bar.classList.contains("has-status"), bar && bar.parentElement.firstElementChild === bar, doc.querySelectorAll(".page [data-cloud-status]").length],
          [true, true, true, 0]);
        common.setCloudLedgerProvider(null);
        const local = new DOMParser().parseFromString(String(common.appShell({ page: "home", title: "測試", ctx: {} })), "text/html").querySelector("[data-top-bar]");
        assertEqual("v30 本機模式：只有上層（色塊是空的、沒有 has-status）", [Boolean(local), local && local.children.length, local && local.classList.contains("has-status")], [true, 0, false]);
      } finally {
        common.setCloudLedgerProvider(null);
      }
      const css = await (await fetch(new URL("../app.css", import.meta.url), { cache: "no-store" })).text();
      assert("v30 app.css：.page、.filters、.month-head、scroll-padding、安裝提示都讓出 --top-bar-h；不再用 .app::before",
        /\.page \{ min-width: 0; padding-top: var\(--top-bar-h\); \}/.test(css) && /scroll-padding-top: var\(--top-bar-h\);/.test(css)
        && /\.filters \{[^}]*top: var\(--top-bar-h\);/.test(css) && /\.month-head \{ top: var\(--top-bar-h\); \}/.test(css)
        && /#install-hint \{ padding: calc\(6px \+ var\(--top-bar-h\)\)/.test(css) && !/\.app::before/.test(css.replace(/\/\*[\s\S]*?\*\//g, "")));
    });

    // ================= v32（2026-12-12 作者點名）=================
    await section("v32 頂端色塊右邊顯示目前的孩子：六頁都有、切換後跟著換、本機模式也有、第一次使用頁沒有", async () => {
      const pages = [
        ["首頁", await import("../js/ui/home.js")], ["成長", await import("../js/ui/growth.js")], ["紀錄", await import("../js/ui/history.js")],
        ["更多", await import("../js/ui/more.js")], ["家長區", parentPageModule], ["投資", await import("../js/ui/parent-investments.js")],
      ];
      await seedTransfers(0);
      const view = derive(store.getState());
      const [kidA, kidB] = view.profiles;
      const ctxFor = (profile) => ({ state: store.getState(), view, profile, profiles: view.profiles, unlocked: true, pinStatus: "unlocked", navigate() {}, chooseProfile() {}, refresh() {} });
      // 畫一頁（只 render，不 mount），回傳頂端色塊那一行的樣子
      const topOf = (mod, profile) => {
        const doc = new DOMParser().parseFromString(String(mod.render(ctxFor(profile))), "text/html");
        const bar = doc.querySelector("[data-top-bar]");
        const row = bar && bar.firstElementChild;
        const kids = doc.querySelectorAll("[data-top-kid]");
        const kid = kids[0];
        return {
          bar: Boolean(bar), hasRow: Boolean(bar && bar.classList.contains("has-row")), hasStatus: Boolean(bar && bar.classList.contains("has-status")),
          kidCount: kids.length, inBar: Boolean(kid && bar && bar.contains(kid)), last: Boolean(kid && row && row.lastElementChild === kid),
          name: kid ? (kid.querySelector(".top-kid-name") || {}).textContent : null, label: kid ? kid.getAttribute("aria-label") : null,
          avatar: kid ? (kid.querySelector(".kid-avatar") || {}).textContent : null, type: kid ? kid.getAttribute("type") : null,
          choose: Boolean(kid && kid.hasAttribute("data-choose-profile")),
          status: row ? (row.querySelector("[data-cloud-status]") || {}).textContent || "" : "", update: Boolean(row && row.querySelector("[data-cloud-update]")),
        };
      };
      // v33：頂端沒有姓名列的頁面（更多、家長區、投資）改成「到首頁切換」
      const NO_KID_ROW = new Set(["更多", "家長區", "投資"]);
      const expectKid = (profile, cloudText, pageName = "首頁") => ({
        bar: true, hasRow: true, hasStatus: Boolean(cloudText), kidCount: 1, inBar: true, last: true,
        name: profile.name, label: NO_KID_ROW.has(pageName) ? `目前是 ${profile.name}，按一下到首頁切換` : `目前是 ${profile.name}，按一下回到上面切換`,
        avatar: profile.avatar, type: "button", choose: false,
        status: cloudText || "", update: Boolean(cloudText),
      });
      try {
        // 雲端已連線
        common.setCloudLedgerProvider(() => ({ key: "ready", text: "雲端記帳 · 已連線", held: false, offline: false, tone: "success" }));
        for (const [name, mod] of pages) {
          assertEqual(`v32 雲端模式 ${name}：狀態那一行的最後一個是目前的孩子（頭像＋名字、aria-label、不是切換鈕）`, topOf(mod, kidA), expectKid(kidA, "雲端記帳 · 已連線", name));
          assertEqual(`v32 雲端模式 ${name}：切換到另一位孩子後，色塊上換成那一位`, topOf(mod, kidB), expectKid(kidB, "雲端記帳 · 已連線", name));
        }
        // 孩子裝置：左邊是「雲端記帳 · 孩子裝置」，右邊同樣是目前的孩子
        common.setCloudLedgerProvider(() => ({ key: "ready", text: "雲端記帳 · 孩子裝置", held: false, offline: false, tone: "success" }));
        assertEqual("v32 孩子裝置首頁：左邊「雲端記帳 · 孩子裝置」、右邊目前的孩子", topOf(pages[0][1], kidB), expectKid(kidB, "雲端記帳 · 孩子裝置"));
        // 本機模式：也有這一行（has-row、沒有 has-status），裡面只有孩子，沒有雲端狀態與「更新」鈕
        common.setCloudLedgerProvider(null);
        for (const [name, mod] of pages) {
          assertEqual(`v32 本機模式 ${name}：色塊有這一行、右邊是目前的孩子、沒有雲端狀態`, topOf(mod, kidA), expectKid(kidA, "", name));
          assertEqual(`v32 本機模式 ${name}：切換後換成另一位`, topOf(mod, kidB).name, kidB.name);
        }
      } finally {
        common.setCloudLedgerProvider(null);
      }
      // 名字裡有 HTML 字元照樣跳脫（名字、aria-label）
      const odd = { ...kidA, name: "<b>阿&甲</b>" };
      const oddKid = new DOMParser().parseFromString(String(common.appShell({ page: "home", title: "", ctx: { profile: odd, profiles: [odd] } })), "text/html").querySelector("[data-top-kid]");
      assertEqual("v32 名字有 < & 時照原字顯示、不變成標記", [oddKid && oddKid.querySelector(".top-kid-name").textContent, oddKid && oddKid.querySelectorAll("b").length, oddKid && oddKid.getAttribute("aria-label")],
        ["<b>阿&甲</b>", 0, "目前是 <b>阿&甲</b>，按一下回到上面切換"]);
      // 第一次使用頁：沒有色塊、沒有孩子
      const setupModule = await import("../js/ui/setup.js");
      const setupDoc = new DOMParser().parseFromString(String(setupModule.render()), "text/html");
      assertEqual("v32 第一次使用頁：沒有頂端色塊、沒有目前的孩子", [setupDoc.querySelectorAll("[data-top-bar]").length, setupDoc.querySelectorAll("[data-top-kid]").length], [0, 0]);
      // app.js 接點擊：捲回頁面頂端；app.css：靠右、寬度上限、名字省略號、命中區、本機模式那一行的預設高度
      const appSrc = await (await fetch(new URL("../js/app.js", import.meta.url), { cache: "no-store" })).text();
      assert("v32／v33 app.js：點 [data-top-kid]：\"home\" 前往首頁，其他捲回頁面頂端",
        /const kid = target instanceof Element \? target\.closest\("\[data-top-kid\]"\) : null;\s*if \(!kid\) return;\s*if \(kid\.getAttribute\("data-top-kid"\) === "home"\) \{ navigate\("#\/"\); return; \}\s*window\.scrollTo\(0, 0\);/.test(appSrc));
      const css = await (await fetch(new URL("../app.css", import.meta.url), { cache: "no-store" })).text();
      assert("v32 app.css：孩子靠右（margin-left: auto）、寬度上限 45%、停在右上、名字省略號、::before 補命中區、has-row 預設一行 44",
        /\.top-kid \{[^}]*max-width: 45%;[^}]*margin-left: auto;[^}]*align-self: flex-start;/.test(css)
        && /\.top-kid-name \{[^}]*text-overflow: ellipsis;[^}]*white-space: nowrap;/.test(css)
        && /\.top-kid::before \{ content: ""; position: absolute; inset: -4px 0; \}/.test(css)
        && /:root:has\(\.top-bar\.has-row\) \{ --top-bar-h: calc\(env\(safe-area-inset-top, 0px\) \+ 44px\); \}/.test(css));
      db.reset();
    });

    // ================= v33 每月提醒（2026-12-12 作者點名）=================
    await section("v33 每月提醒：純函式（N 號前後、只列沒發的、全發了、孩子裝置、心得看上個月、跨年、還沒開始用、台北時間）", async () => {
      const R = await import("../js/reminders.js");
      const tp = (day, time = "12:00") => new Date(`${day}T${time}:00+08:00`);   // 台北時間的某一刻
      const act = (profileId, entryDate, kind = "allowance") => ({ id: `${profileId}-${entryDate}-${kind}`, profileId, entryDate, kind });
      const ledger = ({ activities = [], reflections = [] } = {}) => ({ profiles: [{ id: "a", name: "展諒" }, { id: "b", name: "小米" }], activities, reflections });
      const kinds = (list) => list.map((item) => item.kind);
      const opts = (today, extra = {}) => ({ today, reminderDay: 5, selectedProfileId: "a", isChildDevice: false, ...extra });
      const started = [act("a", "2026-11-10", "welcome"), act("b", "2026-11-10", "welcome")];

      assertEqual("v33 純函式：N 號前（4 號）不提醒", R.monthlyReminders(ledger({ activities: started }), opts(tp("2026-12-04"))), []);
      const onDay = R.monthlyReminders(ledger({ activities: started }), opts(tp("2026-12-05")));
      assertEqual("v33 純函式：N 號當天起提醒（零用錢列兩位、接著是目前孩子的心得）", onDay.map((item) => item.text), ["這個月的零用錢還沒發：展諒、小米", "展諒上個月的心得還沒寫"]);
      assertEqual("v33 純函式：零用錢提醒帶孩子 id（點了切到第一位）", onDay[0].profileIds, ["a", "b"]);
      assertEqual("v33 純函式：N 號之後（20 號）照樣提醒", kinds(R.monthlyReminders(ledger({ activities: started }), opts(tp("2026-12-20")))), ["allowance", "reflection"]);
      assertEqual("v33 純函式：台北時間 12/5 00:30（UTC 還是 12/4）就提醒", kinds(R.monthlyReminders(ledger({ activities: started }), opts(new Date("2026-12-04T16:30:00Z")))), ["allowance", "reflection"]);
      assertEqual("v33 純函式：台北時間 12/4 23:59（UTC 15:59）還不提醒", R.monthlyReminders(ledger({ activities: started }), opts(new Date("2026-12-04T15:59:00Z"))), []);
      assertEqual("v33 純函式：提醒日 1 號＝1 號就提醒", kinds(R.monthlyReminders(ledger({ activities: started }), opts(tp("2026-12-01"), { reminderDay: 1 }))), ["allowance", "reflection"]);
      assertEqual("v33 純函式：提醒日 28 號、27 號不提醒", R.monthlyReminders(ledger({ activities: started }), opts(tp("2026-12-27"), { reminderDay: 28 })), []);
      assertEqual("v33 純函式：提醒日是壞值（0、29、\"abc\"、沒給）一律當 5 號",
        [0, 29, "abc", undefined].map((bad) => [R.monthlyReminders(ledger({ activities: started }), opts(tp("2026-12-04"), { reminderDay: bad })).length, R.monthlyReminders(ledger({ activities: started }), opts(tp("2026-12-05"), { reminderDay: bad })).length]),
        [[0, 2], [0, 2], [0, 2], [0, 2]]);

      // 零用錢：只列本月沒有 allowance 的孩子
      const aPaid = ledger({ activities: [...started, act("a", "2026-12-01")] });
      const onlyB = R.monthlyReminders(aPaid, opts(tp("2026-12-05")));
      assertEqual("v33 純函式：展諒本月發了 → 只列小米", [onlyB[0].text, onlyB[0].profileIds], ["這個月的零用錢還沒發：小米", ["b"]]);
      assertEqual("v33 純函式：上個月發的、本月的獎勵／專案不算本月的零用錢",
        R.monthlyReminders(ledger({ activities: [...started, act("a", "2026-11-30"), act("a", "2026-12-01", "reward"), act("a", "2026-12-02", "project")] }), opts(tp("2026-12-05")))[0].profileIds, ["a", "b"]);
      assertEqual("v33 純函式：全部都發了 → 沒有零用錢提醒",
        kinds(R.monthlyReminders(ledger({ activities: [...started, act("a", "2026-12-01"), act("b", "2026-12-03")] }), opts(tp("2026-12-05")))), ["reflection"]);
      assertEqual("v33 純函式：本月第 1 天就發了（台北 12/1 的紀錄）也算本月",
        R.monthlyReminders(ledger({ activities: [...started, act("a", "2026-12-01"), act("b", "2026-12-01")] }), opts(tp("2026-12-05"))).some((item) => item.kind === "allowance"), false);

      // 孩子裝置：沒有零用錢提醒，有心得提醒
      assertEqual("v33 純函式：孩子裝置沒有零用錢提醒、有心得提醒", R.monthlyReminders(ledger({ activities: started }), opts(tp("2026-12-05"), { isChildDevice: true })).map((item) => item.text), ["展諒上個月的心得還沒寫"]);

      // 心得：看「目前選中的孩子」的「上個月」
      const reflect = (profileId, month) => ({ id: `r-${profileId}-${month}`, profileId, month, proudText: "", changeText: "", planText: "", updatedAt: "2026-12-01T00:00:00.000Z" });
      assertEqual("v33 純函式：上個月（11 月）寫過 → 沒有心得提醒", kinds(R.monthlyReminders(ledger({ activities: started, reflections: [reflect("a", "2026-11")] }), opts(tp("2026-12-05")))), ["allowance"]);
      assertEqual("v33 純函式：只寫過 10 月、本月（12 月）→ 照樣提醒 11 月", R.monthlyReminders(ledger({ activities: started, reflections: [reflect("a", "2026-10"), reflect("a", "2026-12")] }), opts(tp("2026-12-05")))[1].month, "2026-11");
      assertEqual("v33 純函式：別的孩子寫了 11 月不算", kinds(R.monthlyReminders(ledger({ activities: started, reflections: [reflect("b", "2026-11")] }), opts(tp("2026-12-05")))), ["allowance", "reflection"]);
      assertEqual("v33 純函式：選中小米 → 提醒小米的心得", R.monthlyReminders(ledger({ activities: started }), opts(tp("2026-12-05"), { selectedProfileId: "b" }))[1].text, "小米上個月的心得還沒寫");
      assertEqual("v33 純函式：選中的孩子不存在 → 沒有心得提醒", kinds(R.monthlyReminders(ledger({ activities: started }), opts(tp("2026-12-05"), { selectedProfileId: "zz" }))), ["allowance"]);
      // 跨年：1 月看去年 12 月
      const janLedger = ledger({ activities: [act("a", "2026-12-20", "welcome")] });
      const jan = R.monthlyReminders(janLedger, opts(tp("2027-01-05")));
      assertEqual("v33 純函式：跨年——2027 年 1 月看 2026-12", jan.find((item) => item.kind === "reflection").month, "2026-12");
      assertEqual("v33 純函式：跨年——2026-12 寫過就不提醒", R.monthlyReminders({ ...janLedger, reflections: [reflect("a", "2026-12")] }, opts(tp("2027-01-05"))).some((item) => item.kind === "reflection"), false);
      assertEqual("v33 純函式：跨年——台北 1/5 00:10（UTC 還是 1/4）就提醒", kinds(R.monthlyReminders(janLedger, opts(new Date("2027-01-04T16:10:00Z")))), ["allowance", "reflection"]);
      // 上個月還沒開始用：上個月（含）以前一筆紀錄都沒有
      assertEqual("v33 純函式：本月才開始用（最早一筆在 12 月）→ 沒有心得提醒", kinds(R.monthlyReminders(ledger({ activities: [act("a", "2026-12-02", "welcome")] }), opts(tp("2026-12-05")))), ["allowance"]);
      assertEqual("v33 純函式：上個月 30 號才開始用 → 提醒", kinds(R.monthlyReminders(ledger({ activities: [act("a", "2026-11-30", "welcome")] }), opts(tp("2026-12-05")))), ["allowance", "reflection"]);
      assertEqual("v33 純函式：更早以前用過、上個月沒紀錄 → 照樣提醒", kinds(R.monthlyReminders(ledger({ activities: [act("a", "2026-08-01", "welcome")] }), opts(tp("2026-12-05")))), ["allowance", "reflection"]);
      assertEqual("v33 純函式：沒有帳本、沒有孩子 → 空陣列", [R.monthlyReminders(null, opts(tp("2026-12-05"))), R.monthlyReminders({ profiles: [] }, opts(tp("2026-12-05")))], [[], []]);
      assertEqual("v33 心得網址", R.reflectionHref("2026-11"), "#/growth?review=2026-11");
    });

    await section("v33 每月提醒：提醒日設定存讀、壞值退回 5、只存在這台裝置", async () => {
      const R = await import("../js/reminders.js");
      const ls = globalThis.localStorage;
      const before = ls.getItem(R.REMINDER_DAY_KEY);
      try {
        assertEqual("v33 設定鍵名與預設", [R.REMINDER_DAY_KEY, R.DEFAULT_REMINDER_DAY], ["money-island.v1.reminderDay", 5]);
        assertEqual("v33 正規化：1、28、\"7\"、\" 9 \" 收；0、29、7.5、\"7.5\"、\"\"、null、\"abc\"、-3、{} 一律 5",
          [1, 28, "7", " 9 ", 0, 29, 7.5, "7.5", "", null, "abc", -3, {}].map(R.normalizeReminderDay), [1, 28, 7, 9, 5, 5, 5, 5, 5, 5, 5, 5, 5]);
        ls.removeItem(R.REMINDER_DAY_KEY);
        assertEqual("v33 沒存過：讀回 5", R.loadReminderDay(), 5);
        assert("v33 存 12：成功", R.saveReminderDay(12));
        assertEqual("v33 存 12：讀回 12、存的字是 \"12\"", [R.loadReminderDay(), ls.getItem(R.REMINDER_DAY_KEY)], [12, "12"]);
        R.saveReminderDay("99");
        assertEqual("v33 存壞值：存成 5", [R.loadReminderDay(), ls.getItem(R.REMINDER_DAY_KEY)], [5, "5"]);
        ls.setItem(R.REMINDER_DAY_KEY, "{壞掉");
        assertEqual("v33 存的內容壞掉：讀回 5、不丟錯", R.loadReminderDay(), 5);
        const broken = { getItem() { throw new Error("不給讀"); }, setItem() { throw new Error("不給寫"); } };
        assertEqual("v33 storage 讀寫都丟錯：讀回 5、存回 false", [R.loadReminderDay(broken), R.saveReminderDay(9, broken)], [5, false]);
        assertEqual("v33 帳本裡沒有提醒日", JSON.stringify(store.getState() || {}).includes("reminderDay"), false);
      } finally {
        if (before === null) ls.removeItem(R.REMINDER_DAY_KEY); else ls.setItem(R.REMINDER_DAY_KEY, before);
      }
    });

    await section("v33 每月提醒：首頁（只列沒發的、全發了不顯示、心得連結、排在備份前、不推動按鈕、點了開對的彈窗）", async () => {
      const R = await import("../js/reminders.js");
      const home = await import("../js/ui/home.js");
      const ls = globalThis.localStorage;
      const modalRoot = document.createElement("div");
      modalRoot.id = "modal-root";
      document.body.append(modalRoot);
      const thisMonth = taipeiDate().slice(0, 7);
      const lastMonth = shiftMonth(thisMonth, -1);
      const reminders = (host) => [...host.querySelectorAll("[data-month-reminder]")].map((node) => `${node.dataset.monthReminder}:${node.textContent.replace(/[›📝\s]/gu, "")}`);
      // 阿甲上個月就開始用了：複製他的一筆紀錄、日期放上個月 15 號（本月的紀錄不動，本月發沒發照舊）
      const startLastMonth = () => {
        const next = clone(store.getState());
        const source = next.activities.find((item) => item.profileId === kidNamed("阿甲").id);
        if (!source) throw new Error("阿甲還沒有紀錄可以複製");
        next.activities.push({ ...source, id: `selftest-v33-last-month-${next.activities.length}`, operationId: `selftest-v33-last-month-${next.activities.length}`, entryDate: `${lastMonth}-15` });
        store.hydrate(next);
      };
      ls.setItem(R.REMINDER_DAY_KEY, "1");   // 1 號＝今天一定已經到了（不靠今天幾號）
      try {
        db.reset();
        store.hydrate(twoKids());
        await pin.assert(PARENT_PIN);
        await store.addTransaction({ profileId: kidNamed("阿甲").id, kind: "allowance", amount: 100, operationId: "selftest-v33-allow-a" });
        let page = mountPage(home);
        try {
          assertEqual("v33 首頁：阿甲發了、阿乙沒發 → 只列阿乙；兩位都本月才開始用 → 沒有心得提醒", reminders(page.host), ["allowance:這個月的零用錢還沒發：阿乙"]);
          const bar = page.host.querySelector('[data-month-reminder="allowance"]');
          const body = page.host.querySelector(".page-body");
          assert("v33 首頁：零用錢提醒是 button、不帶 data-writes、不是「記一筆零用錢」鈕", Boolean(bar) && bar.tagName === "BUTTON" && bar.type === "button" && !bar.hasAttribute("data-writes") && bar.dataset.action === "remind-allowance");
          assert("v33 首頁：提醒在 .page-body 最下方那一區（.grid-2-home 之後）", Boolean(bar) && bar.parentElement === body && (body.querySelector(".grid-2-home").compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING) > 0);
        } finally { page.remove(); }

        // 全部發了 → 不顯示
        await store.addTransaction({ profileId: kidNamed("阿乙").id, kind: "allowance", amount: 100, operationId: "selftest-v33-allow-b" });
        page = mountPage(home);
        try { assertEqual("v33 首頁：全部都發了 → 沒有零用錢提醒", reminders(page.host), []); } finally { page.remove(); }

        // 提醒日還沒到（今天之後的日子；月底那幾天 28 號也可能已經到了，那就只驗設定讀得到）
        const today = Number(taipeiDate().slice(8, 10));
        if (today < 28) {
          ls.setItem(R.REMINDER_DAY_KEY, "28");
          startLastMonth();
          page = mountPage(home);
          try { assertEqual("v33 首頁：提醒日（28 號）還沒到 → 什麼都不顯示", reminders(page.host), []); } finally { page.remove(); }
          ls.setItem(R.REMINDER_DAY_KEY, "1");
        }

        // 心得：阿甲上個月就開始用、上個月沒有回顧 → 提醒；連結到成長頁每月回顧的上個月
        startLastMonth();
        page = mountPage(home);
        try {
          assertEqual("v33 首頁：阿甲上個月的心得還沒寫", reminders(page.host), ["reflection:阿甲上個月的心得還沒寫"]);
          const link = page.host.querySelector('[data-month-reminder="reflection"]');
          assertEqual("v33 首頁：心得提醒是連結、到成長頁每月回顧的上個月", [link && link.tagName, link && link.getAttribute("href")], ["A", `#/growth?review=${lastMonth}`]);
        } finally { page.remove(); }
        await store.saveMonthlyReflection({ profileId: kidNamed("阿甲").id, month: lastMonth, proudText: "存了錢", changeText: "", planText: "" });
        page = mountPage(home);
        try { assertEqual("v33 首頁：寫了上個月的回顧 → 心得提醒消失", reminders(page.host), []); } finally { page.remove(); }

        // 三則同時：備份（還沒備份過、紀錄夠多）＋零用錢＋心得；備份那一行照舊是整頁最後一個
        db.reset();
        store.hydrate(twoKids());
        await pin.assert(PARENT_PIN);
        for (let i = 0; i < 12; i += 1) await store.addTransaction({ profileId: kidNamed("阿甲").id, kind: "allowance", amount: 10, operationId: `selftest-v33-many-${i}` });
        startLastMonth();
        page = mountPage(home);
        try {
          const body = page.host.querySelector(".page-body");
          const tail = [...body.children].slice(-3).map((node) => node.dataset.monthReminder || (node.hasAttribute("data-backup-reminder") ? "backup" : node.className));
          assertEqual("v33 首頁：三則同一區、順序是零用錢、心得、備份（備份照舊是最後一個）", tail, ["allowance", "reflection", "backup"]);
          // 座標：拿掉提醒前後，上面每顆按鈕與卡片的位置一樣（這裡沒有 app.css；真的樣式在截圖腳本另外量）
          const targets = ['[data-action="open-allowance"]', '[data-action="open-spend"]', '[data-action="open-save-more"]', ".island-card", ".recent"];
          const rects = () => targets.map((selector) => { const node = page.host.querySelector(selector); if (!node) return null; const box = node.getBoundingClientRect(); return [Math.round(box.left), Math.round(box.top), Math.round(box.width), Math.round(box.height)]; });
          const withReminders = rects();
          page.host.querySelectorAll("[data-month-reminder], [data-backup-reminder]").forEach((node) => node.remove());
          assertEqual("v33 首頁：提醒出現與否，上面的按鈕與卡片座標不變", rects(), withReminders);
          assert("v33 首頁：量到的五個目標都在", withReminders.every(Boolean), JSON.stringify(withReminders));
        } finally { page.remove(); }

        // 點零用錢提醒：第一位沒發的就是目前這位（阿乙沒發、阿甲發了 → 換一下：讓阿甲沒發）
        db.reset();
        store.hydrate(twoKids());
        await pin.assert(PARENT_PIN);
        await store.addTransaction({ profileId: kidNamed("阿乙").id, kind: "allowance", amount: 100, operationId: "selftest-v33-click-b" });
        page = mountPage(home);
        try {
          page.host.querySelector('[data-month-reminder="allowance"]').click();
          const title = modalRoot.querySelector("#money-dialog-title");
          assertEqual("v33 點零用錢提醒（第一位沒發的就是目前的孩子）：直接打開阿甲的「收到多少零用錢？」",
            [common.isModalOpen(), title && title.textContent, (modalRoot.querySelector(".kicker") || {}).textContent], [true, "收到多少零用錢？", "阿甲的紀錄"]);
        } finally { common.closeModal(); page.remove(); }

        // 點零用錢提醒：第一位沒發的不是目前這位 → 先切孩子，切換的重繪補開彈窗
        db.reset();
        store.hydrate(twoKids());
        await pin.assert(PARENT_PIN);
        await store.addTransaction({ profileId: kidNamed("阿甲").id, kind: "allowance", amount: 100, operationId: "selftest-v33-click-a" });
        const chosen = [];
        page = mountPage(home, { chooseProfile(id) { chosen.push(id); } });
        try {
          page.host.querySelector('[data-month-reminder="allowance"]').click();
          assertEqual("v33 點零用錢提醒（第一位沒發的是阿乙）：切到阿乙、切換前不開彈窗", [chosen, common.isModalOpen()], [[kidNamed("阿乙").id], false]);
          // 照 app.js chooseProfile → render 的樣子重畫一次（選中阿乙）
          const view = derive(store.getState());
          const ctx = { state: store.getState(), view, profile: view.profiles.find((item) => item.name === "阿乙"), profiles: view.profiles, unlocked: true, pinStatus: "unlocked", navigate() {}, chooseProfile() {}, refresh() {} };
          common.closeModal("rerender");
          page.host.innerHTML = String(home.render(ctx));
          home.mount(page.host, ctx);
          const title = modalRoot.querySelector("#money-dialog-title");
          assertEqual("v33 切到阿乙後：打開阿乙的「收到多少零用錢？」", [common.isModalOpen(), title && title.textContent, (modalRoot.querySelector(".kicker") || {}).textContent], [true, "收到多少零用錢？", "阿乙的紀錄"]);
        } finally { common.closeModal(); page.remove(); }
      } finally {
        ls.removeItem(R.REMINDER_DAY_KEY);
        modalRoot.remove();
        db.reset();
      }
    });

    await section("v33 每月提醒：心得提醒點下去到成長頁每月回顧的上個月（同一網址只套一次）", async () => {
      const growth = await import("../js/ui/growth.js");
      const original = location.href;
      const thisMonth = taipeiDate().slice(0, 7);
      const lastMonth = shiftMonth(thisMonth, -1);
      // v35：月份依今天算（不寫死）；範圍外（25 個月前、下個月）也不算
      const yearAgo = shiftMonth(thisMonth, -12);
      assertEqual("v33／v35 reviewLinkMonth：讀 ?review=、不是 YYYY-MM 不算、不在本月往前 24 個月到本月也不算",
        [`#/growth?review=${lastMonth}`, `#/growth?review=${thisMonth.slice(0, 4)}-13`, "#/growth?review=abc", "#/growth", "", `#/growth?x=1&review=${yearAgo}`,
          `#/growth?review=${shiftMonth(thisMonth, -24)}`, `#/growth?review=${shiftMonth(thisMonth, -25)}`, `#/growth?review=${shiftMonth(thisMonth, 1)}`].map(growth.reviewLinkMonth),
        [lastMonth, "", "", "", "", yearAgo, shiftMonth(thisMonth, -24), "", ""]);
      {
        // v35：每月回顧的月份選單只列本月往前 24 個月到本月（活動、既有回顧在範圍外的月份不列）
        const s = twoKids();
        const pid = s.profiles[0].id;
        const inOld = shiftMonth(thisMonth, -20), tooOld = shiftMonth(thisMonth, -30), future = shiftMonth(thisMonth, 2);
        s.activities.push(...[inOld, tooOld, future].map((m, i) => ({ id: `v35-act-${i}`, profileId: pid, kind: "spend", label: "測試", amount: 10, spendDelta: -10, bankDelta: 0, marketDelta: 0, note: "", entryDate: `${m}-15`, source: "app", operationId: null, createdAt: `${m}-15T00:00:00.000Z` })));
        s.reflections.push({ id: "v35-old-ref", profileId: pid, month: shiftMonth(thisMonth, -40), proudText: "很久以前", changeText: "", planText: "", createdAt: "2020-01-01T00:00:00.000Z", updatedAt: "2020-01-01T00:00:00.000Z" });
        store.hydrate(s);
        const view = derive(store.getState());
        const markup = String(growth.render({ state: store.getState(), view, profile: view.profiles.find((p) => p.id === pid), profiles: view.profiles, unlocked: false, pinStatus: "locked", navigate() {}, refresh() {}, chooseProfile() {} }));
        const options = [...new DOMParser().parseFromString(markup, "text/html").querySelectorAll("[data-review-month] option")].map((o) => o.value);
        assertEqual("v36 回顧月份選單：有近 12 個月、20 個月前（有活動）與 40 個月前（已寫過的舊回顧），沒有 30 個月前、下下個月（只有活動）",
          [options.includes(thisMonth), options.includes(shiftMonth(thisMonth, -11)), options.includes(inOld), options.includes(tooOld), options.includes(future), options.includes(shiftMonth(thisMonth, -40)), options.length],
          [true, true, true, false, false, true, 14]);
        db.reset();
      }
      db.reset();
      store.hydrate(twoKids());
      await pin.assert(PARENT_PIN);
      const state = () => ({
        tab: [...document.querySelectorAll("#app .growth-tabs [aria-pressed]")].filter((node) => node.getAttribute("aria-pressed") === "true").map((node) => node.dataset.tab).join(),
        reviewShown: Boolean(document.querySelector('#app [data-tab-panel="review"]:not([hidden])')),
        month: (document.querySelector("#app [data-review-month]") || {}).value,
      });
      let page = null;
      try {
        history.replaceState(history.state, "", `#/growth?review=${lastMonth}`);
        page = mountPage(growth);
        assertEqual("v33 成長頁 ?review=上個月：每月回顧分頁、月份是上個月", state(), { tab: "review", reviewShown: true, month: lastMonth });
        page.host.querySelector('[data-action="dream-tab"][data-tab="assets"]').click();
        page.refresh();
        assertEqual("v33 同一個網址重繪：不再把分頁拉回每月回顧", state().tab, "assets");
      } finally {
        if (page) page.remove();
        history.replaceState(history.state, "", original);
        // 收尾：成長頁回到預設（資產分頁、本月），後面的測試不受影響
        const reset = mountPage(growth);
        try {
          reset.host.querySelector('[data-action="dream-tab"][data-tab="assets"]').click();
          const select = reset.host.querySelector("[data-review-month]");
          if (select) { select.value = thisMonth; select.dispatchEvent(new Event("change", { bubbles: true })); }
        } finally { reset.remove(); }
        db.reset();
      }
    });

    await section("v33 每月提醒：家長區卡片（在預先儲蓄比例之後、1–28 號、選了就存這台、不寫帳本、不帶 data-writes）", async () => {
      const R = await import("../js/reminders.js");
      const ls = globalThis.localStorage;
      ls.removeItem("money-island.v1.parentOrder");
      ls.setItem(R.REMINDER_DAY_KEY, "{壞掉");
      await seedTransfers(0);
      const page = mountPage(parentPageModule);
      try {
        const order = [...page.host.querySelectorAll("[data-parent-blocks] > [data-parent-block]")].map((node) => node.dataset.parentBlock);
        assertEqual("v33 家長區：每月提醒緊接在預先儲蓄比例之後", order[order.indexOf("rate") + 1], "remind");
        const card = page.host.querySelector('[data-parent-block="remind"] [data-reminder-card]');
        assert("v33 家長區：卡片標題與說明一行", Boolean(card) && card.querySelector(".card-title").textContent === "每月提醒"
          && card.textContent.includes("每月這一天起，打開 app 會提醒發零用錢和寫上個月的心得。這個設定只存在這台裝置。"));
        const select = card && card.querySelector("select[data-reminder-day]");
        assertEqual("v33 家長區：下拉 1–28 號、存的是壞值時選 5 號",
          [select && select.options.length, select && select.options[0].value, select && select.options[27].value, select && select.value], [28, "1", "28", "5"]);
        assert("v33 家長區：下拉有 label、不帶 data-writes、不在 data-writes 表單裡", Boolean(select) && Boolean(page.host.querySelector('label[for="parent-reminder-day"]'))
          && !select.closest("[data-writes]") && !select.matches(common.WRITES_SELECTOR));
        const ledgerBefore = JSON.stringify(store.getState());
        const reasonBefore = db.lastReason();
        select.value = "12";
        select.dispatchEvent(new Event("change", { bubbles: true }));
        assertEqual("v33 家長區：選 12 號 → 存進這台（\"12\"）、帳本一字不動、沒有提交", [ls.getItem(R.REMINDER_DAY_KEY), JSON.stringify(store.getState()) === ledgerBefore, db.lastReason() === reasonBefore], ["12", true, true]);
        page.refresh();
        assertEqual("v33 家長區：重繪後選的是 12 號", page.host.querySelector("select[data-reminder-day]").value, "12");
      } finally {
        page.remove();
        ls.removeItem(R.REMINDER_DAY_KEY);
        db.reset();
      }
    });

    await section("v33 頂端的孩子：有姓名列的三頁捲回頂端、其他三頁到首頁", async () => {
      await seedTransfers(0);
      const view = derive(store.getState());
      const kidA = view.profiles[0];
      const ctx = { state: store.getState(), view, profile: kidA, profiles: view.profiles, unlocked: true, pinStatus: "unlocked", navigate() {}, chooseProfile() {}, refresh() {} };
      const pages = [
        ["首頁", await import("../js/ui/home.js")], ["成長", await import("../js/ui/growth.js")], ["紀錄", await import("../js/ui/history.js")],
        ["更多", await import("../js/ui/more.js")], ["家長區", parentPageModule], ["投資", await import("../js/ui/parent-investments.js")],
      ];
      const seen = pages.map(([name, mod]) => {
        const doc = new DOMParser().parseFromString(String(mod.render(ctx)), "text/html");
        const kid = doc.querySelector("[data-top-kid]");
        return `${name}:${kid && kid.getAttribute("data-top-kid")}:${Boolean(doc.querySelector("[data-kid-switcher]"))}`;
      });
      assertEqual("v33 頂端的孩子：首頁、成長、紀錄（有姓名列）＝top；更多、家長區、投資（沒有）＝home", seen,
        ["首頁:top:true", "成長:top:true", "紀錄:top:true", "更多:home:false", "家長區:home:false", "投資:home:false"]);
      const css = await (await fetch(new URL("../css/home.css", import.meta.url), { cache: "no-store" })).text();
      assert("v33 home.css：零用錢提醒（button）補滿寬、字型跟連結一樣", /\.month-reminder \{[^}]*width: 100%;[^}]*font: inherit;/.test(css));
      db.reset();
    });

    await section("批 5 高-2 存檔失敗時：帳本裡已經不是待辦就當成功、佔位留著", async () => {
      await seedTransfers(2);
      const page = mountPage(parentPageModule);
      try {
        const firstButton = page.host.querySelector('.inbox-list > .inbox-item [data-action="approve-transfer"]');
        const firstId = firstButton.dataset.id;
        db.control.failSave = true;
        firstButton.click();
        assert("存檔失敗：記憶體裡這筆已經核准", await waitFor(() => store.getState().savingsTransfers.find((item) => item.id === firstId).status === "approved"));
        await wait(50);
        page.refresh();
        assertEqual("存檔失敗但已不是待辦：佔位留著，不撤", parentPageModule.inboxRowHeld(firstId), true);
        assert("存檔失敗但已不是待辦：畫面上原位是佔位列", Boolean(page.host.querySelector(`.inbox-list > [data-inbox-ghost="${firstId}"]:first-child`)));
        assertEqual("存檔失敗：另一筆還是待辦（只核准 1 筆）", pendingTransfers().length, 1);
        db.control.failSave = false;

        // 對照：丟錯而且帳本裡還是待辦（例如操作碼不對）→ 佔位撤掉、可以再按
        const secondId = pendingTransfers()[0].id;
        pin.lock();
        page.refresh();
        page.host.querySelector(`[data-action="approve-transfer"][data-id="${secondId}"]`).click();
        await wait(400);
        assertEqual("丟錯而且還是待辦：佔位撤掉", parentPageModule.inboxRowHeld(secondId), false);
        assertEqual("丟錯而且還是待辦：那一筆還在", pendingTransfers().map((item) => item.id), [secondId]);
        await pin.assert(PARENT_PIN);
      } finally {
        db.control.failSave = false;
        page.remove();
        db.reset();
      }
    });

    await section("批 5 中-2 佔位用錨點放回原位", async () => {
      const live = (...ids) => ids.map((id) => ({ id, markup: id }));
      const ghost = (id, after, seq, index = 0) => ({ id, after, seq, index, title: id, label: "✓", height: 0, until: Infinity });
      const place = (rows, ghosts, retired) => parentPageModule.placeInboxGhosts(rows, ghosts, (item) => `g${item.id}`, retired).map((row) => row.markup);
      assertEqual("第 1、2 筆先後處理：照原本順序", place(live("C", "D"), [ghost("A", "", 1), ghost("B", "", 2)]), ["gA", "gB", "C", "D"]);
      assertEqual("第 1 筆佔位收掉後再處理當時第 2 列：不跟前一個佔位換位", place(live("D", "E"), [ghost("B", "", 2), ghost("C", "", 3)], new Map([["A", ""]])), ["gB", "gC", "D", "E"]);
      assertEqual("錨點本身也是佔位（先處理後面、再處理前面）", place(live("A", "D"), [ghost("C", "B", 1), ghost("B", "A", 2)]), ["A", "gB", "gC", "D"]);
      assertEqual("錨點的佔位已經收掉：順著它的錨點往前找", place(live("A", "D"), [ghost("C", "B", 1)], new Map([["B", "A"]])), ["A", "gC", "D"]);
      assertEqual("同一個錨點後面的佔位照登記順序", place(live("A", "E"), [ghost("B", "A", 1), ghost("D", "C", 2), ghost("C", "A", 3)]), ["A", "gB", "gC", "gD", "E"]);
      assertEqual("錨點那一列沒做成（還是真實待辦）：插在它後面", place(live("A", "B", "D"), [ghost("C", "B", 1)]), ["A", "B", "gC", "D"]);
    });

    await section("批 5 低-1 關彈窗後只吞同一點附近的點擊、鍵盤關不吞", async () => {
      const modalRoot = document.createElement("div");
      modalRoot.id = "modal-root";
      document.body.append(modalRoot);
      try {
        window.dispatchEvent(new PointerEvent("pointerdown", { clientX: 100, clientY: 100 }));
        common.openModal("<p>測試</p>");
        common.closeModal();
        assertEqual("指標關閉：同一點的點擊被吞", common.tapGuardSwallows(100, 100), true);
        assertEqual("指標關閉：28px 內也吞", common.tapGuardSwallows(120, 120), true);
        assertEqual("指標關閉：遠處（100px）照常", common.tapGuardSwallows(100, 200), false);
        assertEqual("指標關閉：400ms 後照常", common.tapGuardSwallows(100, 100, Date.now() + 450), false);
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
        common.openModal("<p>測試</p>");
        common.closeModal();
        assertEqual("鍵盤關閉：不吞", common.tapGuardSwallows(100, 100), false);
      } finally {
        common.closeModal();
        modalRoot.remove();
      }
    });

    await section("批 5 中-1 專案清單：任一顆按下後整份停用", async () => {
      const morePage = await import("../js/ui/more.js");
      db.reset();
      store.hydrate(twoKids());
      const owner = kidNamed("阿甲");
      const [z, y] = store.getState().projects.map((project) => project.id);
      await store.updateFamilyProject({ action: "claim", projectId: z, profileId: owner.id });
      const page = mountPage(morePage);
      try {
        const claimY = page.host.querySelector(`[data-action="claim-project"][data-id="${y}"]`);
        assert("前提：Y 可以認領、Z 有「我完成了」", Boolean(claimY && page.host.querySelector(`[data-action="submit-project"][data-id="${z}"]`)));
        claimY.click();
        const submitZ = page.host.querySelector(`[data-action="submit-project"][data-id="${z}"]`);
        assert("按下 Y 之後：Z 的「我完成了」也停用", Boolean(submitZ && submitZ.disabled));
        submitZ.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        await wait(300);
        assertEqual("第二下落到 Z：Z 不會變成等待家長確認", store.getState().projects.find((project) => project.id === z).status, "claimed");
        assertEqual("Y 有接下", store.getState().projects.find((project) => project.id === y).status, "claimed");
        page.refresh();
        assert("重繪後停用期還沒過：整份清單的按鈕都停用", [...page.host.querySelectorAll('[data-action="submit-project"], [data-action="claim-project"]')].every((button) => button.disabled));
        await wait(900);
        assert("800ms 後放開", [...page.host.querySelectorAll('[data-action="submit-project"], [data-action="claim-project"]')].every((button) => !button.disabled));
      } finally {
        page.remove();
        db.reset();
      }
    });

    await section("批 5 附加 換帳本凍結時 gistId 是空的：先找既有備份，不新建", async () => {
      const otherBody = JSON.stringify(normalize(clone(validEnvelope)), null, 1);
      const run = async ({ freeze, listing }) => {
        db.reset();
        connectGist({ gistId: null, remoteStamp: null, lastPush: null, pendingPush: null });
        const net = installFakeFetch((url, options) => {
          const method = String(options.method || "GET").toUpperCase();
          if (method === "POST") return jsonResponse(201, { id: "selftest-new-gist", updated_at: "2026-01-09T00:00:00Z" });
          if (method === "PATCH") return jsonResponse(200, { id: "selftest-orphan", updated_at: "2026-01-09T00:00:00Z" });
          if (url.includes("/gists?")) return listing === "fail" ? jsonResponse(500, {}) : jsonResponse(200, listing === "none" ? [] : [{ id: "selftest-orphan", description: "小小理財島備份（自動同步）", files: { "money-island-backup.json": {} } }]);
          return jsonResponse(200, { id: "selftest-orphan", updated_at: "2026-01-01T00:00:00Z", files: { "money-island-backup.json": { content: otherBody } } });
        });
        try {
          store.hydrate(twoKids());
          if (freeze) gist.freezeForLedgerSwap();
          await gist.syncCloud();
          const saved = JSON.parse(fakes.storage.getItem(GIST_KEY) || "null") || {};
          return { writes: net.calls.filter((call) => call.method === "PATCH" || call.method === "POST").length, searched: net.calls.some((call) => call.url.includes("/gists?")), info: gist.cloudInfo(), saved };
        } finally {
          net.restore();
          gist.disconnect();
        }
      };
      const found = await run({ freeze: true, listing: "hit" });
      assertEqual("凍結後同步：先列出帳號裡的 gist 找本 app 的備份", found.searched, true);
      assertEqual("找到既有那份：0 次 PATCH／POST（不新建）", found.writes, 0);
      assertEqual("找到既有那份：掛回去", found.info.gistId, "selftest-orphan");
      assertEqual("找到既有那份：出「要用哪一份」拍板卡", found.info.card, "decide");
      const offline = await run({ freeze: true, listing: "fail" });
      assertEqual("搜尋連不上：這趟不新建", offline.writes, 0);
      assertEqual("搜尋連不上：「曾嘗試建立」的記號留著，下次再找", offline.saved.swapSearch, true);
      const none = await run({ freeze: true, listing: "none" });
      assertEqual("確定沒有既有備份：才新建一份", none.writes, 1);
      assertEqual("確定沒有：記號清掉", Boolean(none.saved.swapSearch), false);
      db.reset();
    });

    await section("批 5 附加 舊版 .broken.<時間> 也搬進 IndexedDB", async () => {
      const copies = () => fakes.idb.dump("money_island_broken", "ledgers");
      const newest = Math.max(0, ...copies().map((record) => record.ts));
      const keys = [1, 2, 3, 4].map((step) => `money-island.v1.broken.${newest + step * 1000}`);
      keys.forEach((key, index) => fakes.storage.setItem(key, `{舊版第 ${index + 1} 份`));
      fakes.storage.setItem("money-island.v1.broken.1000", "{很舊的那一份");
      const result = await realDb.migrateLegacyBroken();
      assertEqual("有搬不進去的：回報 kept", result, "kept");
      const raws = copies().map((record) => record.raw);
      assertEqual("三份上限：留最新的三份", [...raws].sort(), ["{舊版第 2 份", "{舊版第 3 份", "{舊版第 4 份"]);
      assertEqual("搬進去的鑰匙才刪", keys.map((key) => fakes.storage.getItem(key) !== null), [true, false, false, false]);
      assertEqual("搬不進去（比現有三份都舊）的鑰匙不刪", fakes.storage.getItem("money-island.v1.broken.1000"), "{很舊的那一份");
      assertEqual("留存的時間是當初留下的時間", copies().map((record) => record.ts).sort(), [newest + 2000, newest + 3000, newest + 4000]);
      fakes.storage.removeItem(keys[0]);
      fakes.storage.removeItem("money-island.v1.broken.1000");
      assertEqual("清乾淨後：沒有要搬的", await realDb.migrateLegacyBroken(), "none");
    });

    // ================= 三位驗收員複驗後修正（2026-10-07，SW v13）=================
    // 操作碼驗證「慢 1.2 秒而且失敗」：把 PBKDF2 換成會等 1.2 秒再丟錯的替身（只在這幾段測試期間）
    const slowFailingPin = () => {
      const subtle = globalThis.crypto.subtle;
      subtle.deriveBits = async () => { await wait(1200); throw new Error("操作碼驗證失敗（測試）"); };
      return () => { delete subtle.deriveBits; };
    };
    const seedHoldings = async () => {
      db.reset();
      store.hydrate(twoKids());
      await pin.assert(PARENT_PIN);
      const owner = kidNamed("阿甲");
      await store.addTransaction({ profileId: owner.id, kind: "allowance", amount: 10000, operationId: "selftest-v13-allowance" });
      await store.addInvestmentPurchase({ profileId: owner.id, symbol: "0050", name: "元大台灣 50", category: "ETF", units: 2, totalCost: 300, operationId: "selftest-v13-buy-1", parentPin: PARENT_PIN });
      await store.addInvestmentPurchase({ profileId: owner.id, symbol: "00646", name: "元大S&P500", category: "ETF", units: 3, totalCost: 200, operationId: "selftest-v13-buy-2", parentPin: PARENT_PIN });
      return owner;
    };
    const typeInto = (input, value) => { input.value = value; input.dispatchEvent(new Event("input", { bubbles: true })); };
    const marketUpdates = () => store.getState().activities.filter((item) => item.kind === "market-update").length;

    await section("v13 A1 持股「記錄今日市值」：欄位空白不寫入、停用期過了仍停用", async () => {
      const investments = await import("../js/ui/parent-investments.js");
      assertEqual("能不能按：空白、只有空格、不是數字都不行；數字可以",
        ["", "   ", "abc", "Infinity", "600", " 700 "].map((value) => investments.marketValueReady(value)), [false, false, false, false, true, true]);
      await seedHoldings();
      const page = mountPage(investments);
      try {
        const holdings = store.getState().holdings.map((item) => item.id);
        const input = (id) => page.host.querySelector(`[data-draft="market-${id}"]`);
        const button = (id) => page.host.querySelector(`[data-action="update-market-value"][data-id="${id}"]`);
        const [first, second] = holdings;
        assertEqual("前提：欄位空白時兩顆都停用", [button(first).disabled, button(second).disabled], [true, true]);
        typeInto(input(first), "600");
        typeInto(input(second), "700");
        assertEqual("填了數字：兩顆都可以按", [button(first).disabled, button(second).disabled], [false, false]);
        const before = marketUpdates();
        button(first).click();
        assert("按下第一顆：第二顆跟著停用（整排停用）", button(second).disabled);
        typeInto(input(second), "");
        assert("停用期間清空第二顆的欄位：還是停用（不會因為打字被放開）", button(second).disabled);
        await waitFor(() => marketUpdates() === before + 1, 3000);
        await wait(900);
        assertEqual("停用期過了：欄位空白的那一顆仍停用", button(second).disabled, true);
        button(second).disabled = false;
        button(second).click();
        await wait(300);
        assertEqual("強制把空白那一顆變成可按再按：不寫入", marketUpdates(), before + 1);
        typeInto(input(second), "   ");
        assertEqual("只有空格：按鈕停用", button(second).disabled, true);
      } finally {
        page.remove();
        db.reset();
      }
    });

    await section("v13 A2 整排停用＋處理中：操作碼驗證慢而且失敗時，按鈕最後恢復正確狀態", async () => {
      // 共用 helper 本身
      const host = document.createElement("div");
      host.id = "selftest-hold";
      host.innerHTML = '<button type="button">一</button><button type="button">二</button>';
      document.body.append(host);
      try {
        const [one, two] = host.querySelectorAll("button");
        common.holdList("#selftest-hold button", 200);
        assertEqual("整排停用：兩顆都停用", [one.disabled, two.disabled], [true, true]);
        assertEqual("處理中記原狀態：被整排停用的記成「可按」", common.busyBaseline(one), false);
        common.markBusy(one);
        await wait(260);
        assertEqual("停用期到了：處理中的那顆不放開、另一顆放開", [one.disabled, two.disabled], [true, false]);
        common.settleAfterBusy(one, false);
        assertEqual("處理完（失敗）：恢復可按", one.disabled, false);
        common.holdList("#selftest-hold button", 200, { recheck: (element) => element !== two });
        common.markBusy(one);
        common.settleAfterBusy(one, false);
        assertEqual("停用期還沒過就處理完：維持停用，等停用期", one.disabled, true);
        await wait(260);
        assertEqual("停用期過了：照 recheck 放開（不能按的那顆維持停用）", [one.disabled, two.disabled], [false, true]);
      } finally {
        host.remove();
      }

      // 持股頁
      const investments = await import("../js/ui/parent-investments.js");
      await seedHoldings();
      let page = mountPage(investments);
      let restorePin = null;
      try {
        const [first, second] = store.getState().holdings.map((item) => item.id);
        const button = (id) => page.host.querySelector(`[data-action="update-market-value"][data-id="${id}"]`);
        typeInto(page.host.querySelector(`[data-draft="market-${first}"]`), "600");
        typeInto(page.host.querySelector(`[data-draft="market-${second}"]`), "700");
        const before = marketUpdates();
        restorePin = slowFailingPin();
        button(first).click();
        await wait(950);
        assertEqual("持股頁：停用期過了但還在驗操作碼——按下的那顆仍不能按，另一顆放開", [button(first).disabled, button(second).disabled], [true, false]);
        button(first).click();
        assert("持股頁：處理中再按一次不會開始第二趟（按鈕還寫「更新中…」）", button(first).textContent.includes("更新中"));
        await waitFor(() => !button(first).textContent.includes("更新中"), 2500);
        assertEqual("持股頁：驗證失敗後兩顆都恢復可按", [button(first).disabled, button(second).disabled], [false, false]);
        assertEqual("持股頁：沒有寫入", marketUpdates(), before);
      } finally {
        if (restorePin) restorePin();
        page.remove();
      }

      // 夢想頁
      const growth = await import("../js/ui/growth.js");
      await pin.assert(PARENT_PIN);
      const owner = kidNamed("阿甲");
      await store.updateDreamJar({ action: "create", profileId: owner.id, title: "買拼圖", kind: "short", targetAmount: 300 });
      await store.updateDreamJar({ action: "create", profileId: owner.id, title: "買球鞋", kind: "short", targetAmount: 900 });
      await store.updateDreamJar({ action: "create", profileId: owner.id, title: "買畫筆", kind: "short", targetAmount: 200 });
      const activeJar = store.getState().dreamJars.find((dream) => dream.status === "active");
      await store.updateDreamJar({ action: "complete", profileId: owner.id, dreamId: activeJar.id, completedAmount: 300, parentPin: PARENT_PIN });
      page = mountPage(growth);
      restorePin = null;
      try {
        const activates = () => [...page.host.querySelectorAll('[data-action="activate-dream"]')];
        assert("前提：有兩顆「開始這個夢想」可以按", activates().length === 2 && activates().every((item) => !item.disabled));
        const [target, other] = activates();
        restorePin = slowFailingPin();
        target.click();
        await wait(950);
        assertEqual("夢想頁：停用期過了但還在驗操作碼——按下的那顆仍不能按，另一顆放開", [target.disabled, other.disabled], [true, false]);
        await waitFor(() => !target.textContent.includes("開始中"), 2500);
        assertEqual("夢想頁：驗證失敗後恢復可按", [target.disabled, other.disabled], [false, false]);
        assertEqual("夢想頁：沒有開始任何夢想", store.getState().dreamJars.filter((dream) => dream.status === "active").length, 0);
      } finally {
        if (restorePin) restorePin();
        page.remove();
        db.reset();
      }
    });

    await section("v13 C1／C2 確認框：確定鈕先停用 600ms、彈窗換彈窗保留吞點擊、完成夢想的確認框", async () => {
      const modalRoot = document.createElement("div");
      modalRoot.id = "modal-root";
      document.body.append(modalRoot);
      try {
        let settled = null;
        const answer = common.confirmDialog("測試", { danger: true, confirmLabel: "刪除這筆紀錄" });
        answer.then((value) => { settled = value; });
        const okButton = modalRoot.querySelector("[data-confirm-ok]");
        assertEqual("確認框：剛打開時確定鈕停用", okButton.disabled, true);
        okButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        await wait(20);
        assertEqual("確認框：停用期間的點擊（含冒泡上來的）不算確定", settled, null);
        await wait(common.CONFIRM_WARMUP_MS);
        assertEqual("確認框：600ms 後可以按", okButton.disabled, false);
        okButton.click();
        assertEqual("確認框：600ms 後按確定才算確定", await answer, true);

        window.dispatchEvent(new PointerEvent("pointerdown", { clientX: 200, clientY: 300 }));
        common.openModal("<p>選單</p>");
        const swapped = common.confirmDialog("換上來的確認框");
        assertEqual("彈窗換彈窗：關掉選單那一下的吞點擊留著", common.tapGuardSwallows(200, 300), true);
        common.closeModal();
        assertEqual("彈窗換彈窗：取消照舊回答「取消」", await swapped, false);
        common.closeModal();
        common.openModal("<p>新的</p>");
        assertEqual("原本沒有彈窗才打開的：吞點擊清掉", common.tapGuardSwallows(200, 300), false);
        common.closeModal();

        const growth = await import("../js/ui/growth.js");
        db.reset();
        store.hydrate(twoKids());
        await pin.assert(PARENT_PIN);
        await store.updateDreamJar({ action: "create", profileId: kidNamed("阿甲").id, title: "買故事書", kind: "short", targetAmount: 200 });
        const page = mountPage(growth);
        try {
          page.host.querySelector('[data-action="complete-dream"]').click();
          await wait(20);
          const ok = modalRoot.querySelector("[data-confirm-ok]");
          assertEqual("完成夢想：確定鈕寫具體動詞", ok && ok.textContent, "完成這個夢想");
          assert("完成夢想：不用紅色", Boolean(ok) && !ok.classList.contains("btn-danger"));
          assert("完成夢想：焦點在取消", document.activeElement === modalRoot.querySelector("[data-confirm-cancel]"));
          assert("完成夢想：多一行「完成後就不能再改回進行中。」", modalRoot.textContent.includes("完成後就不能再改回進行中。"));
          assertEqual("完成夢想：確定鈕同樣先停用", ok && ok.disabled, true);
          modalRoot.querySelector("[data-confirm-cancel]").click();
          await wait(20);
          assertEqual("完成夢想：取消就不完成", store.getState().dreamJars[0].status, "active");
        } finally {
          page.remove();
        }
      } finally {
        common.closeModal();
        modalRoot.remove();
        db.reset();
      }
    });

    await section("v13 B1 多分頁雲端設定一致", async () => {
      const otherCloud = JSON.stringify(normalize(clone(validEnvelope)), null, 1);
      const STAMP = "2026-01-01T00:00:00Z";
      const serve = (onGet) => installFakeFetch((url, options) => {
        const method = String(options.method || "GET").toUpperCase();
        if (method === "PATCH" || method === "POST") return jsonResponse(200, { id: "selftest-gist", updated_at: "2026-01-09T00:00:00Z" });
        if (onGet) onGet();
        return jsonResponse(200, { id: "selftest-gist", updated_at: STAMP, files: { "money-island-backup.json": { content: otherCloud } } });
      });
      const writes = (net) => net.calls.filter((call) => call.method === "PATCH" || call.method === "POST").length;
      db.reset();
      store.hydrate(twoKids());
      // 對照組：沒有別的分頁動過，版本戳一樣就上傳
      connectGist({ remoteStamp: STAMP });
      let net = serve();
      try {
        assertEqual("對照組：雲端版本戳跟記的一樣就上傳", await gist.syncCloud(), true);
        assertEqual("對照組：送出 1 次", writes(net), 1);
      } finally { net.restore(); gist.disconnect(); }

      // 別的分頁換了帳本、凍結了雲端（指紋清掉）：這個分頁記憶體裡還是舊設定
      connectGist({ remoteStamp: STAMP });
      fakes.storage.setItem(GIST_KEY, JSON.stringify({ token: "selftest-token", gistId: "selftest-gist", lastSyncAt: null, lastError: null, remoteStamp: null, lastPush: null, pendingPush: null, swapSearch: true }));
      net = serve();
      try {
        await gist.syncCloud();
        assertEqual("別的分頁凍結過：0 次 PATCH／POST", writes(net), 0);
        assertEqual("別的分頁凍結過：改用 localStorage 那一份、出「要用哪一份」卡", gist.cloudInfo().card, "decide");
        assert("等家長決定時：儲存狀態寫「等你決定要用哪一份」", common.backupStatusText({ latestBackup: null }).includes("等你決定要用哪一份"));
      } finally { net.restore(); gist.disconnect(); }

      // 上傳途中別的分頁中斷連線：放棄這一趟、不把金鑰寫回
      connectGist({ remoteStamp: STAMP });
      net = serve(() => fakes.storage.removeItem(GIST_KEY));
      try {
        await gist.syncCloud();
        assertEqual("途中被別的分頁中斷：0 次 PATCH／POST", writes(net), 0);
        assertEqual("途中被別的分頁中斷：不把金鑰寫回", fakes.storage.getItem(GIST_KEY), null);
        assertEqual("途中被別的分頁中斷：這個分頁也算中斷了", gist.cloudOn(), false);
      } finally { net.restore(); gist.disconnect(); }

      // 別的分頁中斷之後，這個分頁的任何存檔都不會把舊設定寫回
      connectGist({ remoteStamp: STAMP });
      fakes.storage.removeItem(GIST_KEY);
      net = serve();
      try {
        gist.freezeForLedgerSwap();
        await gist.syncCloud();
        assertEqual("別的分頁中斷後換帳本凍結：不寫回金鑰", fakes.storage.getItem(GIST_KEY), null);
        assertEqual("別的分頁中斷後：0 次 PATCH／POST", writes(net), 0);
      } finally { net.restore(); gist.disconnect(); }
      db.reset();
    });

    await section("v13 B3／B4 換帳本凍結：記號一律設、404 走「備份不見了」、清掉帳本壞了的錯誤", async () => {
      const run = async ({ freeze, remoteStamp, lastError }) => {
        db.reset();
        connectGist({ remoteStamp, lastError: lastError || null, lastPush: null, pendingPush: null });
        const net = installFakeFetch((url, options) => {
          const method = String(options.method || "GET").toUpperCase();
          if (method === "POST") return jsonResponse(201, { id: "selftest-new-gist", updated_at: "2026-01-09T00:00:00Z" });
          if (url.includes("/gists?")) return jsonResponse(200, []);
          return jsonResponse(404, {});
        });
        try {
          store.hydrate(twoKids());
          if (freeze) gist.freezeForLedgerSwap();
          const afterFreeze = JSON.parse(fakes.storage.getItem(GIST_KEY) || "null") || {};
          await gist.syncCloud();
          return { writes: net.calls.filter((call) => call.method === "PATCH" || call.method === "POST").length, info: gist.cloudInfo(), afterFreeze, status: common.backupStatusText({ latestBackup: null }) };
        } finally {
          net.restore();
          gist.disconnect();
        }
      };
      const control = await run({ freeze: false, remoteStamp: "2026-01-01T00:00:00Z" });
      assertEqual("對照組（沒換帳本、同步過）：404 → 0 次 POST", control.writes, 0);
      assertEqual("對照組：出「備份不見了」卡", control.info.card, "gone");
      assertEqual("v14：「備份不見了」卡掛著時，儲存狀態跟雲端面板講同一句", control.status, "等待第一次儲存 · 雲端那份備份不見了，自動上傳暫停");
      const swapped = await run({ freeze: true, remoteStamp: "2026-01-01T00:00:00Z", lastError: "這台裝置的帳本讀不出來或資料對不起來，先暫停上傳，以免蓋掉雲端那份備份" });
      assertEqual("換帳本凍結（gistId 有值）：記號照樣設", swapped.afterFreeze.swapSearch, true);
      assertEqual("換帳本凍結：清掉「帳本壞了、暫停上傳」的錯誤", swapped.afterFreeze.lastError, null);
      assertEqual("換帳本凍結後遇到 404：0 次 POST（不自動新建）", swapped.writes, 0);
      assertEqual("換帳本凍結後遇到 404：出「備份不見了」卡（跟對照組一樣）", swapped.info.card, "gone");
      assertEqual("v14：換帳本凍結後「備份不見了」：儲存狀態也講同一句", swapped.status, "等待第一次儲存 · 雲端那份備份不見了，自動上傳暫停");
      // 其他 failed（例如網路失敗、沒有卡）：維持「雲端待同步」
      connectGist({ lastError: "網路斷了（selftest）" });
      try {
        assertEqual("v14 對照：一般同步失敗沒有卡", gist.cloudInfo().card, "");
        assertEqual("v14 對照：一般同步失敗的儲存狀態維持「雲端待同步」", common.backupStatusText({ latestBackup: null }), "等待第一次儲存 · 雲端待同步");
      } finally { gist.disconnect(); }
      db.reset();
    });

    await section("v13 B2 帳本修訂號：另一個分頁剛存過就不寫、被蓋掉要報錯", async () => {
      const KEY = "money-island.v1";
      const ledger = (rev, label) => {
        const value = clone(validEnvelope.state);
        value.meta.rev = rev;
        value.selftestLabel = label;
        return value;
      };
      // 舊帳本沒有 rev：視為 0，存一次變 1
      const legacy = clone(validEnvelope.state);
      delete legacy.meta.rev;
      fakes.storage.setItem(KEY, JSON.stringify(legacy));
      const loaded = realDb.load();
      assertEqual("舊帳本沒有 rev：視為 0", realDb.ledgerRev(), 0);
      assertEqual("存檔：照常寫進去", realDb.save(loaded, "測試"), true);
      assertEqual("存檔：rev 變 1", JSON.parse(fakes.storage.getItem(KEY)).meta.rev, 1);
      // 另一個分頁剛存過（localStorage 現在那一份不是這個分頁上次讀到／寫入的）
      fakes.storage.setItem(KEY, JSON.stringify(ledger(2, "另一個分頁")));
      const otherRaw = fakes.storage.getItem(KEY);
      assertEqual("另一個分頁剛存過：這次不寫", realDb.save(clone(loaded), "測試"), realDb.STALE_SAVE);
      assertEqual("另一個分頁剛存過：localStorage 原封不動", fakes.storage.getItem(KEY), otherRaw);
      // 重讀之後再存就可以；換整份帳本（備份檔裡的 rev 比較小）也不會被自己擋掉
      realDb.load();
      assertEqual("重讀之後：可以存", realDb.save(ledger(1, "備份檔"), "測試還原"), true);
      assertEqual("換整份帳本：rev 接著這個分頁知道的往上加", JSON.parse(fakes.storage.getItem(KEY)).meta.rev, 3);
      // 同一瞬間兩邊都過了檢查、後寫的蓋掉這個分頁那一份：收到 storage 事件時報錯
      let lastInfo = null;
      realDb.watchExternalChanges((event, info) => { lastInfo = info; });
      fakes.storage.setItem(KEY, JSON.stringify(ledger(3, "同時寫的另一份")));
      window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
      assertEqual("同一瞬間被蓋掉（rev 一樣、內容不同）：報錯", lastInfo && lastInfo.lostWrite, true);
      realDb.load();
      realDb.save(ledger(3, "我的"), "測試");
      fakes.storage.setItem(KEY, JSON.stringify(ledger(5, "從我的接著改的")));
      window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
      assertEqual("從我的那一份接著改（rev 比較大）：不報錯", lastInfo && lastInfo.lostWrite, false);
      fakes.storage.removeItem(KEY);
      realDb.load();

      // store：另一個分頁剛存過 → 丟 STALE_LEDGER_ERROR、重讀帳本，這一筆不留在畫面上
      db.reset();
      store.hydrate(twoKids());
      const fresh = clone(store.getState());
      db.control.stale = true;
      db.control.reloadWith = fresh;
      await assertThrows("store：另一個分頁剛存過就丟錯", store.STALE_LEDGER_ERROR,
        () => store.addTransaction({ profileId: kidNamed("阿甲").id, kind: "allowance", amount: 100, operationId: "selftest-v13-stale" }));
      assertEqual("store：重讀了帳本", db.control.loads, 1);
      assertEqual("store：這一筆不在（輸的一方明確報錯，不是假裝存好）", store.getState().activities.some((item) => item.operationId === "selftest-v13-stale"), false);
      db.reset();
    });

    await section("v13 B5 舊版 .broken.* 搬不進去的也列出來、可下載、下載後可刪", async () => {
      const keys = ["money-island.v1.broken.1000", "money-island.v1.broken.2000"];
      keys.forEach((key, index) => fakes.storage.setItem(key, `{舊版留在這台裝置第 ${index + 1} 份`));
      fakes.storage.setItem("money-island.v1.brokenish", "不是留存");
      const left = await realDb.listLegacyBrokenLeft();
      assertEqual("列出：還留在 localStorage 的舊版留存", left.map((item) => item.key).sort(), keys);
      assert("列出：每份帶原始內容與時間", left.every((item) => typeof item.raw === "string" && item.at > 0));
      const parentPage = await import("../js/ui/parent.js");
      const doc = new DOMParser().parseFromString(String(parentPage.brokenCopiesMarkup([], true, left)), "text/html");
      assertEqual("面板：沒有新存法的留存也照樣顯示這區", doc.querySelectorAll('[data-action="download-legacy-broken"]').length, 2);
      assert("面板：標「舊版留在這台裝置」", doc.body.textContent.includes("舊版留在這台裝置"));
      assertEqual("面板：還沒下載就沒有刪除鈕", doc.querySelectorAll('[data-action="delete-legacy-broken"]').length, 0);
      assertEqual("刪除：鑰匙名稱不是留存格式就不動", realDb.removeLegacyBroken("money-island.v1.brokenish"), false);
      assertEqual("刪除：不是留存的鑰匙還在", fakes.storage.getItem("money-island.v1.brokenish"), "不是留存");
      assertEqual("刪除：只刪那一把", realDb.removeLegacyBroken(keys[0]), true);
      assertEqual("刪除：那一把不見了、另一把還在", [fakes.storage.getItem(keys[0]), fakes.storage.getItem(keys[1])], [null, "{舊版留在這台裝置第 2 份"]);
      fakes.storage.removeItem(keys[1]);
      fakes.storage.removeItem("money-island.v1.brokenish");
    });

    await section("v14 出路畫面一律回頂端、不記捲動", async () => {
      const visited = { moneyIslandEntry: true, [ENTRY_SCROLL_KEY]: 1500 };
      assertEqual("對照：上一頁回到有記號的紀錄，恢復 1500", entryScrollPlan(visited, true), { top: 1500, track: true });
      assertEqual("對照：點連結進新頁回頂端", entryScrollPlan(visited, false), { top: 0, track: true });
      assertEqual("出路畫面：同一筆有記號、位置 1500，照樣回頂端而且不記捲動", entryScrollPlan(visited, true, true), { top: 0, track: false });
      assertEqual("出路畫面：沒有記號也回頂端、不記捲動", entryScrollPlan({}, false, true), { top: 0, track: false });
    });

    await section("v14 確認框：點到停用中的確定鈕，焦點回到「取消」", async () => {
      const modalRoot = document.createElement("div");
      modalRoot.id = "modal-root";
      document.body.append(modalRoot);
      try {
        for (const danger of [true, false]) {
          const label = danger ? "危險確認框" : "一般確認框";
          const answer = common.confirmDialog("測試焦點", danger ? { danger: true, confirmLabel: "刪除這筆紀錄" } : {});
          const dialog = modalRoot.querySelector(".modal");
          const okButton = modalRoot.querySelector("[data-confirm-ok]");
          const cancelButton = modalRoot.querySelector("[data-confirm-cancel]");
          assertEqual(`${label}：剛打開時確定鈕停用`, okButton.disabled, true);
          // 模擬瀏覽器點停用按鈕的結果：pointerdown 之後焦點移走（危險確認框掉到 body、一般確認框停在對話框本身）
          okButton.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
          if (danger) document.activeElement.blur(); else dialog.focus();
          await wait(20);
          assert(`${label}：焦點沒有掉到 body`, document.activeElement !== document.body);
          assert(`${label}：焦點回到「取消」`, Boolean(cancelButton) && document.activeElement === cancelButton);
          // 停用期間焦點直接被移走（沒有點確定鈕）也交回取消
          cancelButton.blur();
          await wait(20);
          assert(`${label}：停用期間焦點掉到 body 也交回「取消」`, document.activeElement === cancelButton);
          common.closeModal();
          assertEqual(`${label}：關掉照舊回答「取消」`, await answer, false);
        }
      } finally {
        common.closeModal();
        modalRoot.remove();
      }
    });

    // ================= 稽核批 3 備份可靠性（2026-11-08）=================
    await section("批 3 備份到手機：分享完成或下載才記時間，取消不記", async () => {
      const nav = globalThis.navigator;
      const ownShare = Object.getOwnPropertyDescriptor(nav, "share");
      const ownCanShare = Object.getOwnPropertyDescriptor(nav, "canShare");
      const ownClipboard = Object.getOwnPropertyDescriptor(nav, "clipboard");
      const originalClick = HTMLAnchorElement.prototype.click;
      let shared = [];
      let clicks = 0;
      let mode = "abort";            // "abort"｜"ok"｜"noshare"｜"broken"
      let clipboardText = "";
      Object.defineProperty(nav, "canShare", { configurable: true, value: () => mode === "abort" || mode === "ok" || mode === "notallowed" });
      Object.defineProperty(nav, "share", { configurable: true, value: async (data) => {
        if (mode === "abort") throw new DOMException("使用者取消（測試）", "AbortError");
        if (mode === "notallowed") throw new DOMException("沒有使用者手勢（測試）", "NotAllowedError");
        shared.push(await data.files[0].text());
      } });
      Object.defineProperty(nav, "clipboard", { configurable: true, value: { writeText: async (text) => { clipboardText = text; } } });
      // 下載路線：不真的下載（這一頁可能在家長自己的瀏覽器裡跑）；"broken" 模擬連下載都做不了
      HTMLAnchorElement.prototype.click = function fakeClick() {
        if (mode === "broken") throw new Error("下載做不了（測試）");
        clicks += 1;
      };
      try {
        db.reset();
        store.hydrate(twoKids());
        const before = () => store.getState().meta.lastFileBackupAt;
        assertEqual("批 3：一開始沒有備份時間", before(), undefined);

        mode = "abort";
        let outcome = await backup.backupToDevice(store.getState());
        assertEqual("批 3：分享表按取消 → 回 cancelled", outcome.result, "cancelled");
        assertEqual("批 3：取消不算備份完成", outcome.done, false);
        assertEqual("批 3：取消不記時間", before(), undefined);
        assertEqual("批 3：取消不存檔", db.reasons().includes("記錄備份時間"), false);
        assertEqual("批 3：取消的那句話", backup.BACKUP_NOT_DONE_TEXT, "這次沒有存，備份還沒完成");

        mode = "ok";
        outcome = await backup.backupToDevice(store.getState());
        assertEqual("批 3：分享完成 → 回 share", outcome.result, "share");
        assertEqual("批 3：分享完成才記時間（記匯出那一刻）", before(), outcome.at);
        assertEqual("批 3：記時間走一次存檔", db.lastReason(), "記錄備份時間");
        const file = JSON.parse(shared[0]);
        assertEqual("批 3：分享出去的是完整可攜備份", file.format, "money-island-portable-backup");
        assertEqual("批 3：檔案裡的 meta.lastFileBackupAt＝這一份自己的匯出時間", file.state.meta.lastFileBackupAt, file.exportedAt);

        mode = "noshare";
        store.getState().meta.lastFileBackupAt = "2026-01-01T00:00:00.000Z";
        outcome = await backup.backupToDevice(store.getState(), { ios: false });
        assertEqual("批 3：不能分享 → 下載", outcome.result, "download");
        assertEqual("批 3：下載有觸發", clicks, 1);
        assertEqual("批 3：桌機／Android 下載觸發直接記時間（不用確認）", [outcome.needsConfirm, before()], [false, outcome.at]);

        // iOS：分享丟 NotAllowedError 退到下載 → 先不記，等家長按「有，存好了」
        mode = "notallowed";
        let saves = db.calls.length;
        store.getState().meta.lastFileBackupAt = "2026-01-01T00:00:00.000Z";
        outcome = await backup.backupToDevice(store.getState(), { ios: true });
        assertEqual("批 3 iOS：NotAllowedError 退到下載", outcome.result, "download");
        assertEqual("批 3 iOS：退到下載要先問家長", outcome.needsConfirm, true);
        assertEqual("批 3 iOS：還沒確認不算完成", outcome.done, false);
        assertEqual("批 3 iOS：還沒確認不記時間、不存檔", [before(), db.calls.length], ["2026-01-01T00:00:00.000Z", saves]);
        assertEqual("批 3 iOS：確認列的問題", backup.BACKUP_CONFIRM_QUESTION, "檔案有存進『檔案』app 嗎？");
        assertEqual("批 3 iOS：按「沒有」的那句話", backup.BACKUP_CONFIRM_NO_TEXT, "這次沒有存，請再按一次『備份到手機』");
        backup.recordFileBackup(outcome.at);   // 家長按「有，存好了」
        assertEqual("批 3 iOS：按「有，存好了」才記時間（匯出那一刻）", before(), outcome.at);
        // iOS 不能分享、直接下載也一樣要確認
        mode = "noshare";
        outcome = await backup.backupToDevice(store.getState(), { ios: true });
        assertEqual("批 3 iOS：直接下載也要確認", [outcome.result, outcome.needsConfirm], ["download", true]);
        // iOS 分享完成照樣直接記
        mode = "ok";
        outcome = await backup.backupToDevice(store.getState(), { ios: true });
        assertEqual("批 3 iOS：分享完成不用確認、直接記", [outcome.result, outcome.needsConfirm, before()], ["share", false, outcome.at]);

        mode = "broken";
        const stamp = before();
        outcome = await backup.backupToDevice(store.getState());
        assertEqual("批 3：分享、下載都不行 → 剪貼簿", outcome.result, "clipboard");
        assert("批 3：剪貼簿真的拿到內容", clipboardText.includes("money-island-portable-backup"));
        assertEqual("批 3：剪貼簿不算備份、不記時間", before(), stamp);

        // 匯出 → 還原：meta.lastFileBackupAt 留著
        await backup.restore(JSON.parse(JSON.stringify(file)));
        assertEqual("批 3：完整可攜備份還原後 meta.lastFileBackupAt 保留", store.getState().meta.lastFileBackupAt, file.exportedAt);
        store.getState().meta.lastFileBackupAt = "2026-02-03T04:05:06.000Z";
        const plain = backup.exportEnvelope(store.getState());
        await backup.restore(JSON.parse(JSON.stringify(plain)));
        assertEqual("批 3：帳本備份匯出 → 還原也保留", store.getState().meta.lastFileBackupAt, "2026-02-03T04:05:06.000Z");
      } finally {
        HTMLAnchorElement.prototype.click = originalClick;
        for (const [key, own] of [["share", ownShare], ["canShare", ownCanShare], ["clipboard", ownClipboard]]) {
          if (own) Object.defineProperty(nav, key, own); else delete nav[key];
        }
        db.reset();
      }
    });

    await section("批 3 上次備份與「該備份了」提醒", async () => {
      const status = await import("../js/backup-status.js");
      const now = new Date("2026-11-08T04:00:00Z");          // 台北 11/8 中午
      const day = (taipeiDay, hour = "12:00") => new Date(`${taipeiDay}T${hour}:00+08:00`).toISOString();
      const ledger = (count, lastFileBackupAt, newest) => ({
        activities: Array.from({ length: count }, (_, index) => ({ createdAt: index === 0 && newest ? newest : day("2026-10-01") })),
        meta: lastFileBackupAt ? { lastFileBackupAt } : {},
      });
      assertEqual("提醒：沒備份過、2 筆紀錄 → 不提醒", status.backupReminder(ledger(2), null, now), null);
      assertEqual("提醒：沒備份過、3 筆紀錄 → 提醒", status.backupReminder(ledger(3), null, now), { days: null, text: "該備份了（還沒備份過）" });
      assertEqual("提醒：8 天前備份、之後有新紀錄 → 提醒",
        status.backupReminder(ledger(1, day("2026-10-31"), day("2026-11-02")), null, now), { days: 8, text: "該備份了（上次 8 天前）" });
      assertEqual("提醒：8 天前備份、之後沒有新紀錄 → 不提醒", status.backupReminder(ledger(5, day("2026-10-31")), null, now), null);
      assertEqual("提醒：剛好 7 天前備份、有新紀錄 → 不提醒（超過 7 天才提醒）",
        status.backupReminder(ledger(1, day("2026-11-01"), day("2026-11-05")), null, now), null);
      assertEqual("提醒：3 天前備份 → 不提醒", status.backupReminder(ledger(9, day("2026-11-05"), day("2026-11-06")), null, now), null);
      assertEqual("提醒：備份檔很舊但 GitHub 昨天同步過 → 不提醒",
        status.backupReminder(ledger(1, day("2026-09-01"), day("2026-11-02")), day("2026-11-07"), now), null);
      assertEqual("提醒：GitHub 同步 10 天前、之後有新紀錄 → 提醒且天數取兩者較新",
        status.backupReminder(ledger(1, day("2026-09-01"), day("2026-11-02")), day("2026-10-29"), now), { days: 10, text: "該備份了（上次 10 天前）" });
      assertEqual("上次備份：取較新的那一種並註明（GitHub）", status.lastBackupOf(ledger(0, day("2026-09-01")), day("2026-11-07")).kind, "cloud");
      assertEqual("上次備份：取較新的那一種並註明（存到手機）", status.lastBackupOf(ledger(0, day("2026-11-07")), day("2026-09-01")).kind, "file");
      assertEqual("上次備份：兩種都沒有", status.lastBackupOf(ledger(0), null), null);
      assertEqual("上次備份文字：從沒備份過", status.lastBackupText(null, now), "還沒備份過");
      assertEqual("上次備份文字：今天（台北凌晨也算今天）", status.lastBackupText({ at: day("2026-11-08", "00:30"), kind: "file" }, now), "今天");
      assertEqual("上次備份文字：昨天深夜＝1 天前", status.lastBackupText({ at: day("2026-11-07", "23:50"), kind: "file" }, now), "1 天前");
      assertEqual("提醒列的連結：到家長區、解鎖後回備份卡片", status.BACKUP_REMINDER_HREF, `#/parent?return=${encodeURIComponent("#/parent?open=backup")}`);
      const parentPage = await import("../js/ui/parent.js");
      assertEqual("家長區認得備份卡片這個回程目標", parentPage.returnTargetOf(status.BACKUP_REMINDER_HREF), "#/parent?open=backup");
    });

    await section("批 3 Safari 分頁、長期保存、私密瀏覽的判斷", async () => {
      const status = await import("../js/backup-status.js");
      const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1";
      const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15";
      const ANDROID = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36";
      assertEqual("獨立模式：navigator.standalone＝true", status.isStandaloneEnv({ standalone: true }), true);
      assertEqual("獨立模式：display-mode standalone", status.isStandaloneEnv({ standalone: undefined, displayModeStandalone: true }), true);
      assertEqual("獨立模式：兩個都不成立", status.isStandaloneEnv({ standalone: false, displayModeStandalone: false }), false);
      assertEqual("分頁警告：iPhone 的 Safari 分頁 → 顯示", status.needsTabWarning({ userAgent: IPHONE, platform: "iPhone", maxTouchPoints: 5, standalone: false }), true);
      assertEqual("分頁警告：iPhone 主畫面 app → 不顯示", status.needsTabWarning({ userAgent: IPHONE, platform: "iPhone", maxTouchPoints: 5, standalone: true }), false);
      assertEqual("分頁警告：iPad（桌面版 UA）分頁 → 顯示", status.needsTabWarning({ userAgent: MAC, platform: "MacIntel", maxTouchPoints: 5, standalone: false }), true);
      assertEqual("分頁警告：桌機 Safari → 不顯示", status.needsTabWarning({ userAgent: MAC, platform: "MacIntel", maxTouchPoints: 0, standalone: undefined }), false);
      assertEqual("分頁警告：Android（分頁與 app 共用資料）→ 不顯示", status.needsTabWarning({ userAgent: ANDROID, platform: "Linux armv8l", maxTouchPoints: 5 }), false);
      assertEqual("長期保存：答應了", status.persistText("granted"), "這台裝置已允許長期保存");
      assertEqual("長期保存：沒答應", status.persistText("denied"), "瀏覽器沒有答應長期保存，更要記得備份");
      assertEqual("長期保存：瀏覽器不支援也照「沒答應」講", status.persistText("unsupported"), "瀏覽器沒有答應長期保存，更要記得備份");
      assertEqual("長期保存：還在問就先不寫", status.persistText(null), "");
      assertEqual("私密瀏覽：localStorage 寫不進去", status.looksPrivate({ localStorageOk: false, indexedDbOk: true, quota: 5e9 }), true);
      assertEqual("私密瀏覽：IndexedDB 寫不進去", status.looksPrivate({ localStorageOk: true, indexedDbOk: false, quota: 5e9 }), true);
      assertEqual("私密瀏覽：配額只有 100 MB", status.looksPrivate({ localStorageOk: true, indexedDbOk: true, quota: 100 * 1024 * 1024 }), true);
      assertEqual("私密瀏覽：一般模式（幾 GB）", status.looksPrivate({ localStorageOk: true, indexedDbOk: true, quota: 5e9 }), false);
      assertEqual("私密瀏覽：量不到配額不誤報", status.looksPrivate({ localStorageOk: true, indexedDbOk: true, quota: null }), false);
    });

    await section("批 3 GitHub 金鑰失效與連不上：講中文、不說稍後重試", async () => {
      const TOKEN = "GitHub 金鑰失效，請重新貼一組";
      const OFFLINE = "連不上 GitHub，晚點會再試";
      const STAMP = "2026-01-01T00:00:00Z";
      db.reset();
      store.hydrate(twoKids());
      for (const [label, status, method] of [["預檢 GET 回 401", 401, "GET"], ["預檢 GET 回 403", 403, "GET"], ["PATCH 回 401", 401, "PATCH"]]) {
        connectGist({ remoteStamp: STAMP, lastSyncAt: "2026-01-01T00:00:00Z" });
        const net = installFakeFetch((url, options) => {
          const m = String(options.method || "GET").toUpperCase();
          if (m === method) return jsonResponse(status, { message: "Bad credentials" });
          return jsonResponse(200, { id: "selftest-gist", updated_at: STAMP, files: {} });
        });
        try {
          assertEqual(`金鑰失效（${label}）：同步失敗`, await gist.syncCloud(), false);
          assertEqual(`金鑰失效（${label}）：錯誤訊息`, gist.cloudInfo().lastError, TOKEN);
          const panel = gist.renderGistPanel();
          assert(`金鑰失效（${label}）：面板直接寫那一句`, panel.includes(TOKEN));
          assert(`金鑰失效（${label}）：面板不寫「GitHub 回應 ${status}」`, !panel.includes(`GitHub 回應 ${status}`));
          assert(`金鑰失效（${label}）：面板有地方貼新金鑰`, panel.includes('data-gist="replace-token"') && panel.includes("data-gist-token"));
          const line = common.backupStatusText({ latestBackup: null });
          assertEqual(`金鑰失效（${label}）：常駐狀態`, line, `等待第一次儲存 · ${TOKEN}`);
          assertEqual(`金鑰失效（${label}）：記帳後的提示`, common.savedStatus({}, "記好了").message, `記好了；${TOKEN}`);
          assertEqual(`金鑰失效（${label}）：摺疊區標題`, gist.cloudTitleStatus(), TOKEN);
        } finally { net.restore(); }
      }
      // 403 但其實是流量限制：不准說金鑰失效
      const RATE = "GitHub 暫時限制次數，晚點會再試";
      const limited = [
        ["標頭 x-ratelimit-remaining＝0", () => new Response(JSON.stringify({ message: "Forbidden" }), { status: 403, headers: { "content-type": "application/json", "x-ratelimit-remaining": "0" } })],
        ["訊息寫 rate limit", () => new Response(JSON.stringify({ message: "API rate limit exceeded for user ID 1." }), { status: 403, headers: { "content-type": "application/json", "x-ratelimit-remaining": "12" } })],
      ];
      for (const [label, respond] of limited) {
        connectGist({ remoteStamp: STAMP, lastSyncAt: "2026-01-01T00:00:00Z" });
        const rateNet = installFakeFetch(() => respond());
        try {
          assertEqual(`流量限制（${label}）：同步失敗`, await gist.syncCloud(), false);
          assertEqual(`流量限制（${label}）：講限制次數`, gist.cloudInfo().lastError, RATE);
          assert(`流量限制（${label}）：面板不說金鑰失效`, !gist.renderGistPanel().includes(TOKEN) && gist.renderGistPanel().includes(RATE));
          assert(`流量限制（${label}）：常駐狀態不說金鑰失效`, !common.backupStatusText({ latestBackup: null }).includes(TOKEN));
          assert(`流量限制（${label}）：摺疊區標題不說金鑰失效`, gist.cloudTitleStatus() !== TOKEN);
        } finally { rateNet.restore(); }
      }
      // 對照：403 沒有流量限制的跡象 → 金鑰失效（上面迴圈的 403 Bad credentials 也是這條）
      connectGist({ remoteStamp: STAMP, lastSyncAt: "2026-01-01T00:00:00Z" });
      const plainNet = installFakeFetch(() => new Response(JSON.stringify({ message: "Resource not accessible by personal access token" }), { status: 403, headers: { "content-type": "application/json", "x-ratelimit-remaining": "4999" } }));
      try {
        await gist.syncCloud();
        assertEqual("對照：403 而且還有額度 → 金鑰失效", gist.cloudInfo().lastError, TOKEN);
      } finally { plainNet.restore(); }
      // 換上新金鑰：雲端那份與指紋照舊，照一般規則同步
      const auths = [];
      let net = installFakeFetch((url, options) => {
        auths.push(options.headers && options.headers.Authorization);
        return String(options.method || "GET").toUpperCase() === "PATCH"
          ? jsonResponse(200, { id: "selftest-gist", updated_at: "2026-01-02T00:00:00Z" })
          : jsonResponse(200, { id: "selftest-gist", updated_at: STAMP, files: {} });
      });
      try {
        assertEqual("換新金鑰：同步成功", (await gist.replaceToken("selftest-new-token")).ok, true);
        assertEqual("換新金鑰：錯誤清掉", gist.cloudInfo().lastError, null);
        assertEqual("換新金鑰：每一支請求都用新金鑰", auths.length > 0 && auths.every((value) => value === "Bearer selftest-new-token"), true);
        assertEqual("換新金鑰：雲端那份沒換", gist.cloudInfo().gistId, "selftest-gist");
      } finally { net.restore(); gist.disconnect(); }

      for (const message of ["Failed to fetch", "Load failed"]) {
        connectGist({ remoteStamp: STAMP });
        net = installFakeFetch(() => { throw new TypeError(message); });
        try {
          assertEqual(`連不上（${message}）：同步失敗`, await gist.syncCloud(), false);
          assertEqual(`連不上（${message}）：錯誤訊息換成中文`, gist.cloudInfo().lastError, OFFLINE);
          const panel = gist.renderGistPanel();
          assert(`連不上（${message}）：面板不外露英文`, !panel.includes(message) && panel.includes(OFFLINE));
          assert(`連不上（${message}）：常駐狀態不外露英文`, !common.backupStatusText({ latestBackup: null }).includes(message));
        } finally { net.restore(); gist.disconnect(); }
      }
      // 標頭回來之後才斷線：TypeError 在讀內容時才丟（不經過 fetch 那一層）
      connectGist({ remoteStamp: STAMP });
      net = installFakeFetch(() => ({ ok: true, status: 200, json: async () => { throw new TypeError("network error"); } }));
      try {
        assertEqual("讀內容時斷線（network error）：同步失敗", await gist.syncCloud(), false);
        assertEqual("讀內容時斷線（network error）：錯誤訊息換成中文", gist.cloudInfo().lastError, OFFLINE);
        assert("讀內容時斷線（network error）：面板不外露英文", !gist.renderGistPanel().includes("network error"));
      } finally { net.restore(); gist.disconnect(); }
      // 舊版留在 localStorage 的英文錯誤：顯示前也換掉
      connectGist({ remoteStamp: STAMP, lastError: "Failed to fetch" });
      try {
        assertEqual("舊版存的 Failed to fetch：讀出來就換成中文", gist.cloudInfo().lastError, OFFLINE);
        assert("舊版存的 Failed to fetch：面板不外露", !gist.renderGistPanel().includes("Failed to fetch"));
      } finally { gist.disconnect(); }
      connectGist({ remoteStamp: STAMP, lastError: "GitHub 回應 401" });
      try {
        assertEqual("舊版存的「GitHub 回應 401」：讀出來就換成金鑰失效", gist.cloudInfo().lastError, TOKEN);
      } finally { gist.disconnect(); }
      // 只差「上次存備份到手機的時間」的兩份帳本：紀錄一樣，不准跳「要用哪一份」
      const cloudCopy = clone(store.getState());
      cloudCopy.meta.lastFileBackupAt = "2026-03-04T05:06:07.000Z";
      store.getState().meta.lastFileBackupAt = "2026-10-10T10:10:10.000Z";
      connectGist({ remoteStamp: null, pending: true });
      net = installFakeFetch(() => jsonResponse(200, { id: "selftest-gist", updated_at: STAMP, files: { "money-island-backup.json": { content: JSON.stringify(cloudCopy) } } }));
      try {
        assertEqual("只差備份時間：比對結果是「一模一樣」", (await gist.compareCloud()).mode, "same");
        assertEqual("只差備份時間：不出拍板卡", gist.cloudInfo().card, "");
      } finally { net.restore(); gist.disconnect(); }
      db.reset();
    });

    // ================= v19 批 3 驗收（87bb298 的發現）=================
    const backupStatusModule = await import("../js/backup-status.js");
    const homePageModule = await import("../js/ui/home.js");

    await section("v19 B 常駐狀態跟著現在的雲端狀態（走真的 db.save）", async () => {
      const TOKEN = "GitHub 金鑰失效，請重新貼一組";
      const OFFLINE = "連不上 GitHub，晚點會再試";
      const STAMP = "2026-01-01T00:00:00Z";
      const okFetch = () => installFakeFetch((url, options) => (String(options.method || "GET").toUpperCase() === "PATCH"
        ? jsonResponse(200, { id: "selftest-gist", updated_at: "2026-01-02T00:00:00Z" })
        : jsonResponse(200, { id: "selftest-gist", updated_at: STAMP, files: {} })));
      db.reset();
      store.hydrate(twoKids());
      // 真的 db.js 沒有人掛雲端橋（gist.js 掛到的是替身）：掛上 gist 的真判斷；排程換成空的，測試中不真的排同步
      realDb.setCloudBridge({ status: gist.bridgeStatusForTest, schedule() {} });
      fakes.storage.removeItem(realDb.KEY);
      try {
        // 1. 金鑰失效時存檔：帳本裡記下 failed
        connectGist({ remoteStamp: STAMP, lastSyncAt: "2026-01-01T00:00:00Z" });
        let net = installFakeFetch(() => jsonResponse(401, { message: "Bad credentials" }));
        try { await gist.syncCloud(); } finally { net.restore(); }
        const ledger = clone(store.getState());
        assertEqual("v19 B：金鑰失效時真的 db.save 存得進去", realDb.save(ledger, "記一筆（測試）"), true);
        assertEqual("v19 B：存下的 backupHealth 是雲端造成的 failed", [ledger.backupHealth.status, ledger.backupHealth.message.includes(TOKEN)], ["failed", true]);
        assert("v19 B：當下常駐狀態寫金鑰失效", common.backupStatusText(ledger).includes(TOKEN), common.backupStatusText(ledger));
        assertEqual("v19 B：當下膠囊是紅的", common.backupHealthFailed(ledger), true);
        // 2. 換上新金鑰並同步成功：同一份帳本（backupHealth 還是舊的 failed）改講現在的狀態
        net = okFetch();
        try { assertEqual("v19 B：換新金鑰同步成功", (await gist.replaceToken("selftest-new-token")).ok, true); } finally { net.restore(); }
        const afterSwap = common.backupStatusText(ledger);
        assertEqual("v19 B：帳本裡的 backupHealth 沒被改寫（不另外存檔）", ledger.backupHealth.status, "failed");
        assert("v19 B：換新金鑰後常駐狀態不再寫金鑰失效、寫雲端已同步", !afterSwap.includes(TOKEN) && afterSwap.endsWith("雲端已同步"), afterSwap);
        assertEqual("v19 B：換新金鑰後膠囊不是紅的", common.backupHealthFailed(ledger), false);
        assert("v19 B：四處一致——面板寫上次同步", gist.renderGistPanel().includes("上次同步") && !gist.renderGistPanel().includes(TOKEN));
        assert("v19 B：四處一致——摺疊區標題", gist.cloudTitleStatus().startsWith("已連線，上次同步"), gist.cloudTitleStatus());
        assertEqual("v19 B：四處一致——記帳提示", common.savedStatus(ledger, "記好了"), { message: "記好了", tone: "success" });
        // 3. 重開 app：從 localStorage 讀回當時存的那一份
        const reopened = JSON.parse(fakes.storage.getItem(realDb.KEY));
        assertEqual("v19 B：重開 app——帳本裡存的還是當時的 failed", reopened.backupHealth.status, "failed");
        assert("v19 B：重開 app——常駐狀態看現在的雲端", common.backupStatusText(reopened).endsWith("雲端已同步"), common.backupStatusText(reopened));
        // 4. 錯誤類型改變：金鑰失效 → 連不上
        connectGist({ remoteStamp: STAMP, lastSyncAt: "2026-01-01T00:00:00Z" });
        net = installFakeFetch(() => jsonResponse(403, { message: "Bad credentials" }));
        try { await gist.syncCloud(); } finally { net.restore(); }
        const ledger2 = clone(store.getState());
        realDb.save(ledger2, "記一筆（測試）");
        assert("v19 B：錯誤改變前——常駐狀態寫金鑰失效", common.backupStatusText(ledger2).includes(TOKEN));
        net = installFakeFetch(() => { throw new TypeError("Failed to fetch"); });
        try { await gist.syncCloud(); } finally { net.restore(); }
        const changed = common.backupStatusText(ledger2);
        assert("v19 B：改成連不上——常駐狀態不再寫金鑰失效、寫雲端待同步", !changed.includes(TOKEN) && changed.endsWith("雲端待同步"), changed);
        assertEqual("v19 B：改成連不上——膠囊仍是紅的（雲端失敗）", common.backupHealthFailed(ledger2), true);
        assert("v19 B：改成連不上——面板", gist.renderGistPanel().includes(OFFLINE) && !gist.renderGistPanel().includes(TOKEN));
        assertEqual("v19 B：改成連不上——摺疊區標題", gist.cloudTitleStatus(), "已連線，上次同步失敗");
        assertEqual("v19 B：改成連不上——記帳提示", common.savedStatus(ledger2, "記好了").message, "記好了；雲端備份稍後重試");
        // 5. 備份不見了：存檔當下寫的是「稍後重試」，常駐狀態要講不見了（v14 那句）
        connectGist({ remoteStamp: STAMP, lastSyncAt: "2026-01-01T00:00:00Z" });
        net = installFakeFetch((url) => (url.includes("/gists?") ? jsonResponse(200, []) : jsonResponse(404, { message: "Not Found" })));
        try { await gist.syncCloud(); } finally { net.restore(); }
        assertEqual("v19 B：雲端那份不見了——卡片", gist.cloudInfo().card, "gone");
        const ledger3 = clone(store.getState());
        realDb.save(ledger3, "記一筆（測試）");
        assert("v19 B：不見了——常駐狀態講不見了，不講稍後重試", common.backupStatusText(ledger3).includes("雲端那份備份不見了") && !common.backupStatusText(ledger3).includes("稍後重試"), common.backupStatusText(ledger3));
        // 6. 本機存檔失敗：照舊用帳本裡那句（優先於雲端）
        fakes.storage.quota = 10;
        const ledger4 = clone(store.getState());
        assertEqual("v19 B：容量滿了 save 失敗", realDb.save(ledger4, "記一筆（測試）"), false);
        assertEqual("v19 B：本機存檔失敗——常駐狀態用帳本裡那句", common.backupStatusText(ledger4), ledger4.backupHealth.message);
        assert("v19 B：本機存檔失敗——那句講存不進去", ledger4.backupHealth.message.includes("存不進去"), ledger4.backupHealth.message);
        assertEqual("v19 B：本機存檔失敗——膠囊是紅的", common.backupHealthFailed(ledger4), true);
        fakes.storage.quota = Infinity;
        fakes.storage.removeItem(realDb.KEY);
        assertEqual("v19 B：容量回來再存一次（清掉存檔錯誤，後面的測試才不受影響）", realDb.save(clone(store.getState()), "記一筆（測試）"), true);
        assertEqual("v19 B：存檔錯誤清掉了", common.saveErrorText(), "");
      } finally {
        fakes.storage.quota = Infinity;
        realDb.setCloudBridge(null);
        gist.disconnect();
        db.reset();
      }
    });

    await section("v19 C 雲端不正常時不採用 GitHub 的同步時間", async () => {
      const status = backupStatusModule;
      const T = "2026-11-08T03:00:00.000Z";
      const base = { on: true, lastSyncAt: T, pending: false, card: "", swapSearch: false, swapAt: null };
      assertEqual("v19 C：雲端正常 → 採用", status.cloudBackupTime(base), T);
      assertEqual("v19 C：沒開雲端 → 不採用", status.cloudBackupTime({ ...base, on: false }), null);
      assertEqual("v19 C：凍結（pending）→ 不採用", status.cloudBackupTime({ ...base, pending: true }), null);
      assertEqual("v19 C：等家長決定（decide 卡）→ 不採用", status.cloudBackupTime({ ...base, card: "decide" }), null);
      assertEqual("v19 C：備份不見了（gone 卡）→ 不採用", status.cloudBackupTime({ ...base, card: "gone" }), null);
      assertEqual("v19 C：換帳本後還沒上傳（swapSearch）→ 不採用", status.cloudBackupTime({ ...base, swapSearch: true }), null);
      assertEqual("v19 C：同步時間早於換帳本那一刻 → 不採用", status.cloudBackupTime({ ...base, swapAt: "2026-11-08T04:00:00.000Z" }), null);
      assertEqual("v19 C：換帳本之後成功上傳過 → 採用", status.cloudBackupTime({ ...base, swapAt: "2026-11-08T02:00:00.000Z" }), T);
      assertEqual("v19 C：一般同步錯誤照算（那次同步確實發生過）", status.cloudBackupTime({ ...base, lastError: "連不上 GitHub，晚點會再試" }), T);

      const STAMP = "2026-01-01T00:00:00Z";
      const DAY = 86400000;
      // 已同步 → 家長區還原 38 天前的備份檔 → 記 3 筆
      db.reset();
      store.hydrate(twoKids());
      await pin.assert(PARENT_PIN);
      const today = new Date().toISOString();
      connectGist({ remoteStamp: STAMP, lastSyncAt: today });
      assertEqual("v19 C：已同步——採用今天的同步時間", status.cloudBackupTime(gist.cloudInfo()), today);
      const old = clone(backup.exportEnvelope(store.getState()));
      const oldAt = new Date(Date.now() - 38 * DAY).toISOString();
      old.exportedAt = oldAt;
      if (old.state.meta) delete old.state.meta.lastFileBackupAt;
      gist.freezeForLedgerSwap();          // 家長區「還原」的順序：先凍結、再還原
      assert("v19 C：換帳本凍結記下時間", Boolean(gist.cloudInfo().swapAt));
      await backup.restore(old);
      assertEqual("v19 小項 4：檔案沒有 lastFileBackupAt → 用檔案的匯出時間補上", store.getState().meta.lastFileBackupAt, oldAt);
      const owner = store.getState().profiles[0];
      for (let i = 0; i < 3; i += 1) {
        await store.addTransaction({ profileId: owner.id, kind: "allowance", amount: 100, operationId: `selftest-v19-c-${i}` });
      }
      assertEqual("v19 C：還原後——不採用還原前的同步時間", status.cloudBackupTime(gist.cloudInfo()), null);
      const info = status.lastBackupOf(store.getState(), status.cloudBackupTime(gist.cloudInfo()));
      assertEqual("v19 C：還原後——上次備份是那份檔案（存到手機）", [info && info.kind, info && info.at], ["file", oldAt]);
      assertEqual("v19 C：還原後記 3 筆——首頁提醒", status.backupReminder(store.getState(), status.cloudBackupTime(gist.cloudInfo())), { days: 38, text: "該備份了（上次 38 天前）" });
      let page = mountPage(parentPageModule);
      try {
        const last = page.host.querySelector("[data-backup-last]");
        const kind = page.host.querySelector("[data-backup-kind]");
        assertEqual("v19 C：家長區卡片——38 天前（存到手機），不寫今天（GitHub）", [last && last.textContent, kind && kind.textContent], ["38 天前", "（存到手機）"]);
        // 主線追加：還原後、自動同步前（swapSearch），狀態膠囊不可寫「已同步」
        const chip = page.host.querySelector(".parent-device-panel .backup-status");
        assert("v19 C 追加：還原後自動同步前——膠囊不寫已同步、寫雲端待同步", Boolean(chip) && !chip.textContent.includes("已同步") && chip.textContent.trim().endsWith("雲端待同步"), chip ? chip.textContent.trim() : "沒有膠囊");
        assertEqual("v19 C 追加：還原後自動同步前——膠囊不是紅的", Boolean(chip) && chip.classList.contains("is-failed"), false);
        assertEqual("v19 C 追加：還原後自動同步前——記帳提示不加雲端後綴", common.savedStatus(store.getState(), "記好了"), { message: "記好了", tone: "success" });
      } finally { page.remove(); }
      // 主線追加：真的 db.save 在 swapSearch 期間存下的是 pending（copyStatus 跟著變）
      realDb.setCloudBridge({ status: gist.bridgeStatusForTest, schedule() {} });
      fakes.storage.removeItem(realDb.KEY);
      try {
        const swappedLedger = clone(store.getState());
        assertEqual("v19 C 追加：swapSearch 期間真的 db.save 存得進去", realDb.save(swappedLedger, "記一筆（測試）"), true);
        assertEqual("v19 C 追加：swapSearch 期間 copyStatus 與 backupHealth 是 pending", [swappedLedger.latestBackup.copyStatus, swappedLedger.backupHealth.status], ["pending", "pending"]);
        assert("v19 C 追加：swapSearch 期間常駐狀態寫雲端待同步", common.backupStatusText(swappedLedger).endsWith("雲端待同步"), common.backupStatusText(swappedLedger));
      } finally { realDb.setCloudBridge(null); }
      page = mountPage(homePageModule);
      try {
        const bar = page.host.querySelector("[data-backup-reminder]");
        assert("v19 C：首頁有提醒", Boolean(bar) && bar.textContent.includes("該備份了（上次 38 天前）"));
        const body = page.host.querySelector(".page-body");
        assert("v19 A：提醒列是首頁最底的那一個（在所有按鈕與卡片之後）", Boolean(body) && body.lastElementChild === bar && body.querySelector(".grid-2-home").compareDocumentPosition(bar) === Node.DOCUMENT_POSITION_FOLLOWING);
      } finally { page.remove(); }
      // 之後自動同步發現雲端那份不一樣 → 拍板卡：一樣不採用
      const cloudCopy = clone(store.getState());
      cloudCopy.activities = [];
      let net = installFakeFetch(() => jsonResponse(200, { id: "selftest-gist", updated_at: "2026-02-02T00:00:00Z", files: { "money-island-backup.json": { content: JSON.stringify(cloudCopy) } } }));
      try { await gist.syncCloud(); } finally { net.restore(); }
      assertEqual("v19 C：等家長決定——卡片", gist.cloudInfo().card, "decide");
      assertEqual("v19 C：等家長決定——不採用", status.cloudBackupTime(gist.cloudInfo()), null);
      gist.disconnect();

      // 換成別的帳號的金鑰 → 「不見了」：一樣不採用
      store.hydrate(twoKids());
      connectGist({ remoteStamp: STAMP, lastSyncAt: today, lastError: "GitHub 金鑰失效，請重新貼一組" });
      net = installFakeFetch((url) => (url.includes("/gists?") ? jsonResponse(200, []) : jsonResponse(404, { message: "Not Found" })));
      try { await gist.replaceToken("selftest-other-account"); } finally { net.restore(); }
      assertEqual("v19 C：別帳號金鑰——卡片是不見了", gist.cloudInfo().card, "gone");
      assertEqual("v19 C：別帳號金鑰——不採用雲端時間", status.cloudBackupTime(gist.cloudInfo()), null);
      assertEqual("v19 C：別帳號金鑰——卡片寫還沒備份過", status.lastBackupText(status.lastBackupOf(store.getState(), status.cloudBackupTime(gist.cloudInfo()))), "還沒備份過");
      page = mountPage(parentPageModule);
      try {
        const last = page.host.querySelector("[data-backup-last]");
        assertEqual("v19 C：別帳號金鑰——家長區卡片", last && last.textContent, "還沒備份過");
      } finally { page.remove(); gist.disconnect(); db.reset(); }
    });

    await section("v19 小項 1：429 講限制次數", async () => {
      connectGist({ remoteStamp: "2026-01-01T00:00:00Z", lastSyncAt: "2026-01-01T00:00:00Z" });
      const net = installFakeFetch(() => jsonResponse(429, { message: "Too Many Requests" }));
      try {
        assertEqual("429：同步失敗", await gist.syncCloud(), false);
        assertEqual("429：講限制次數", gist.cloudInfo().lastError, "GitHub 暫時限制次數，晚點會再試");
        assert("429：不講「GitHub 回應 429」", !gist.renderGistPanel().includes("GitHub 回應 429"));
      } finally { net.restore(); gist.disconnect(); }
      connectGist({ remoteStamp: "2026-01-01T00:00:00Z", lastError: "GitHub 回應 429" });
      try {
        assertEqual("429：舊版存的「GitHub 回應 429」讀出來就換成限制次數", gist.cloudInfo().lastError, "GitHub 暫時限制次數，晚點會再試");
        assert("429：舊版存的那句面板不外露", !gist.renderGistPanel().includes("GitHub 回應 429"));
      } finally { gist.disconnect(); }
    });

    await section("v19 小項 2、3、6：備份到手機的結果那一行", async () => {
      const nav = globalThis.navigator;
      const ownShare = Object.getOwnPropertyDescriptor(nav, "share");
      const ownCanShare = Object.getOwnPropertyDescriptor(nav, "canShare");
      const ownClipboard = Object.getOwnPropertyDescriptor(nav, "clipboard");
      const originalClick = HTMLAnchorElement.prototype.click;
      let mode = "ok";              // "ok"＝分享完成｜"fail"＝分享不行、下載不行、剪貼簿也被拒
      Object.defineProperty(nav, "canShare", { configurable: true, value: () => mode === "ok" });
      Object.defineProperty(nav, "share", { configurable: true, value: async () => {} });
      Object.defineProperty(nav, "clipboard", { configurable: true, value: { writeText: async () => { throw new DOMException("Write permission denied.", "NotAllowedError"); } } });
      HTMLAnchorElement.prototype.click = function fakeClick() { throw new Error("下載做不了（測試）"); };
      db.reset();
      store.hydrate(twoKids());
      await pin.assert(PARENT_PIN);
      const page = mountPage(parentPageModule);
      try {
        const press = () => page.host.querySelector('[data-action="backup-to-phone"]').click();
        const note = () => page.host.querySelector("[data-backup-note]");
        mode = "ok";
        press();
        assert("小項 2：分享完成 → 備份好了", await waitFor(() => note() && note().textContent === "備份好了"));
        mode = "fail";
        press();
        assertEqual("小項 2：一按下去就清掉上一次的結果", note(), null);
        const cardError = () => page.host.querySelector('p.form-error[data-error-scope="backup-card"]');
        assert("小項 2：剪貼簿也不行 → 錯誤寫中文", await waitFor(() => cardError() && cardError().textContent === backup.BACKUP_SAVE_FAILED_TEXT), cardError() ? cardError().textContent : "沒有錯誤");
        assert("小項 2：錯誤路徑重繪後沒有殘留的「備份好了」", !note() && !page.host.textContent.includes("denied"));
        assertEqual("小項 2：那一句", backup.BACKUP_SAVE_FAILED_TEXT, "沒辦法存成檔案，也沒辦法複製，這次沒有備份");
        await assertThrows("小項 2：沒有剪貼簿也一樣講中文", backup.BACKUP_SAVE_FAILED_TEXT, async () => {
          Object.defineProperty(nav, "clipboard", { configurable: true, value: undefined });
          await backup.backupToDevice(store.getState(), { ios: false });
        });
        // 小項 3：記時間那次存檔失敗
        mode = "ok";
        db.control.failSave = true;
        press();
        assert("小項 3：記時間失敗的那一句", await waitFor(() => note() && note().textContent === backup.BACKUP_TIME_NOT_RECORDED_TEXT), note() ? note().textContent : "沒有結果那一行");
        assert("小項 3：不套存檔錯誤原文", !note().textContent.includes("存不進去（測試）"));
        db.control.failSave = false;
        assertEqual("小項 3：那一句", backup.BACKUP_TIME_NOT_RECORDED_TEXT, "備份檔存好了，但這台裝置沒記下備份時間（可能容量滿了）。備份檔本身沒問題。");
        // 小項 6：recordFileBackup 回 false（沒有帳本可記）
        const snapshot = clone(store.getState());
        store.hydrate(null);
        assertEqual("小項 6：沒有帳本時 recordFileBackup 回 false", backup.recordFileBackup("2026-11-08T00:00:00.000Z"), false);
        const outcome = await backup.backupToDevice(snapshot, { ios: false });
        assertEqual("小項 6：回 false 不算記好（帶記時間失敗那一句）", outcome.recordError && outcome.recordError.message, backup.BACKUP_TIME_NOT_RECORDED_TEXT);
        store.hydrate(snapshot);
      } finally {
        page.remove();
        HTMLAnchorElement.prototype.click = originalClick;
        for (const [key, own] of [["share", ownShare], ["canShare", ownCanShare], ["clipboard", ownClipboard]]) {
          if (own) Object.defineProperty(nav, key, own); else delete nav[key];
        }
        db.reset();
      }
    });

    // ---------- 雲端記帳批 1：ledger-ops.js 純函式化（notes/cloud-ledger/design.md 2.4、7.2）----------
    // 固定的 ctx（now 是 2025 年、newId 是遞增計數器），兩條路算同一份 fixture：
    //   (a) runOp 就地改一份副本再 finalize；(b) applyOp（雲端用的「副本上做、成功才算數」）。
    // 兩條路之間等幾毫秒、各用新的計數器，再檢查新寫進去的內容沒有真實的今天、本月或 UUID——
    // handler 只要偷用 nowIso()／taipeiDate()／taipeiMonth()／uuid() 就會紅（突變檢查見交件）。
    await section("雲端批 1 ledger-ops：每種 op 的等價、ctx 時間、OP_TYPES 對帳", async () => {
      const L = ledgerOps;
      const FIX_NOW = "2025-03-14T01:02:03.004Z";      // 台北 2025-03-14 09:02
      const counter = (prefix) => { let n = 0; return () => `${prefix}-${String(++n).padStart(5, "0")}`; };
      const makeCtx = (now = FIX_NOW) => ({ now, newId: counter("op") });
      const realDay = taipeiDate();
      const realMonth = realDay.slice(0, 7);
      const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const strings = (value, out = new Set()) => {
        if (typeof value === "string") out.add(value);
        else if (value && typeof value === "object") for (const item of Object.values(value)) strings(item, out);
        return out;
      };

      // 基底帳本：全部用 runOp＋finalize 以固定 ctx 建出來
      const base = freshState({ familyName: "等價測試家", kidNames: ["阿甲", "阿乙"], savingsRate: 30 });
      const build = { now: "2025-02-10T03:00:00.000Z", newId: counter("base") };
      // 基底本身也是 handler 建出來的：先記下 freshState 的字串與每一步的輸入，建完後檢查基底沒有混進真實的今天／本月／UUID
      // （不然被污染的基底會讓下面每一組的「新寫入」比對把那些字串當成原本就有）
      const freshStrings = strings(base);
      const stepInputs = new Set();
      const step = (type, input) => {
        strings(input, stepInputs);
        const out = L.runOp(base, { type, input }, build);
        if (out.changed) L.finalize(base, build.now);
        return out;
      };
      const A = base.profiles[0].id;
      const B = base.profiles[1].id;
      step("addTransaction", { profileId: A, kind: "allowance", amount: 5000, operationId: "eq-allow-a1" });
      step("addTransaction", { profileId: B, kind: "allowance", amount: 3000, operationId: "eq-allow-b1" });
      step("addInvestmentPurchase", { profileId: A, symbol: "0050", name: "元大台灣 50", category: "ETF", units: 10, totalCost: 1000, purchaseDate: "2025-02-01", operationId: "eq-buy-a1" });
      step("addInvestmentPurchase", { profileId: A, symbol: "00646", name: "元大 S&P500", category: "ETF", units: 5, totalCost: 200, purchaseDate: "2025-02-02", operationId: "eq-buy-a2" });
      const h0050 = base.holdings.find((item) => item.symbol === "0050");
      const h00646 = base.holdings.find((item) => item.symbol === "00646");
      step("updateHoldingMarketValue", { holdingId: h0050.id, marketValue: 30000 });
      step("updateDreamJar", { profileId: A, action: "create", title: "短期夢想一", kind: "short", targetAmount: 300 });
      step("updateDreamJar", { profileId: A, action: "create", title: "短期夢想二", kind: "short", targetAmount: 400 });
      step("updateDreamJar", { profileId: B, action: "create", title: "長期夢想", kind: "long", targetAmount: 9000 });
      const dreamActive = base.dreamJars.find((item) => item.title === "短期夢想一");
      const dreamQueued = base.dreamJars.find((item) => item.title === "短期夢想二");
      step("recordAnnualHarvest", { profileId: A, holdingId: h0050.id, soldUnits: 1, netProceeds: 100, saleDate: "2024-02-05", destinationDreamId: dreamActive.id });
      step("updateSavingsTransfer", { action: "request", profileId: B, amount: 50, operationId: "eq-xfer-b1" });
      step("updateSavingsTransfer", { action: "request", profileId: A, amount: 30, operationId: "eq-xfer-a1" });
      const xferA = base.savingsTransfers.find((item) => item.operationId === "eq-xfer-a1");
      step("updateSavingsTransfer", { action: "approve", transferId: xferA.id });
      const project0 = base.projects[0];
      const project1 = base.projects[1];
      step("updateFamilyProject", { action: "claim", projectId: project1.id, profileId: B });
      step("updateFamilyProject", { action: "submit", projectId: project1.id, profileId: B });
      step("updateDreamJar", { profileId: B, action: "complete", dreamId: base.dreamJars.find((item) => item.title === "長期夢想").id });
      step("saveMonthlyReflection", { profileId: A, month: "2025-02", proudText: "有存錢", changeText: "", planText: "" });
      const harvest2024 = base.harvests[0];
      const purchase00646 = base.purchases.find((item) => item.symbol === "00646");
      const xferB = base.savingsTransfers.find((item) => item.operationId === "eq-xfer-b1");
      const allowanceB = base.activities.find((item) => item.operationId === "eq-allow-b1");
      const completedLong = base.dreamJars.find((item) => item.title === "長期夢想");
      const preset0 = base.investmentPresets[0];
      const bigLedger = clone(base);
      bigLedger.meta.selectedProfileId = B;
      bigLedger.latestBackup = { id: "bk-1", reason: "測試", createdAt: "2025-01-01T00:00:00.000Z" };
      bigLedger.savingsRate = 40;
      assertEqual("雲端批 1：基底帳本建好（兩位、持股兩檔、收成一筆、夢想三個）",
        [base.profiles.length, base.holdings.length, base.harvests.length, base.dreamJars.length], [2, 2, 1, 3]);
      assertEqual("雲端批 1 ctx：建基底的每一步也沒有寫進真實的今天／本月／UUID",
        [...strings(base)].filter((text) => !freshStrings.has(text) && !stepInputs.has(text)
          && (text.includes(realDay) || text.includes(realMonth) || UUID_SHAPE.test(text))), []);

      const cases = [
        ["monthlyRewards", {}],
        ["addTransaction", { profileId: A, kind: "allowance", amount: 120, operationId: "eq-case-allow" }],
        ["addTransaction", { profileId: B, kind: "spend", amount: 20 }],
        ["addTransaction", { profileId: A, kind: "reward" }],
        ["setPiggyBankBalance", { profileId: B, balance: 1234 }],
        ["updateActivityRecord", { activityId: allowanceB.id, action: "edit", label: "改過的零用錢", note: "備註", entryDate: "2025-02-09" }],
        ["updateActivityRecord", { activityId: allowanceB.id, action: "delete" }],
        ["updateSavingsRate", { savingsRate: 45 }],
        ["updateSavingsTransfer", { action: "request", profileId: A, amount: 10 }],
        ["updateSavingsTransfer", { action: "approve", transferId: xferB.id }],
        ["updateSavingsTransfer", { action: "reject", transferId: xferB.id }],
        ["updateGardenSpecies", { profileId: A, gardenSpecies: "daisy" }],
        ["updateProfile", { profileId: B, name: "新名字", avatar: "🐳" }],
        ["addProfile", { name: "阿丙" }],
        ["removeProfile", { profileId: null }],          // 下面換成剛加的那位
        ["updateFamilyProject", { action: "create", title: "洗碗一週", description: "每天晚餐後洗碗", reward: 60 }],
        ["updateFamilyProject", { action: "update", projectId: project0.id, title: "整理舊玩具", description: "整理一箱舊玩具", reward: 70 }],
        ["updateFamilyProject", { action: "claim", projectId: project0.id, profileId: A }],
        ["updateFamilyProject", { action: "approve", projectId: project1.id }],
        ["addInvestmentPurchase", { profileId: A, symbol: "006208", name: "富邦台 50", units: 3, totalCost: 90 }],
        ["voidInvestmentPurchase", { purchaseId: purchase00646.id }],
        ["correctInvestmentPurchase", { purchaseId: purchase00646.id, units: 6, totalCost: 210, purchaseDate: "", note: "修正" }],
        ["updateHoldingMarketValue", { holdingId: h00646.id, marketValue: 260 }],
        ["applyQuotes", { profileId: A, quotes: [{ symbol: "0050", price: 3100, asOf: "2025-03-13", source: "測試來源" }, { symbol: "00646", price: 45.5, asOf: "2025-03-13", source: "測試來源" }], unavailableSymbols: ["9999"] }],
        ["applyQuotes", { holdingIds: [h00646.id], quotes: [{ symbol: "00646", price: 41, asOf: "2025-03-12", source: "測試來源" }], unavailableSymbols: [] }],
        ["recordAnnualHarvest", { profileId: A, holdingId: h0050.id, soldUnits: 0.5, netProceeds: 200, destinationDreamId: dreamActive.id }],
        ["voidAnnualHarvest", { harvestId: harvest2024.id }],
        ["correctAnnualHarvest", { harvestId: harvest2024.id, soldUnits: 0.8, netProceeds: 90, saleDate: "", note: "修正收成" }],
        ["updateDreamJar", { profileId: A, action: "create", title: "第三個夢想", kind: "short", targetAmount: 100 }],
        ["updateDreamJar", { profileId: A, action: "update", dreamId: dreamActive.id, title: "改名的夢想", kind: "short", targetAmount: 350 }],
        ["updateDreamJar", { profileId: A, action: "complete", dreamId: dreamActive.id }],
        ["updateDreamJar", { profileId: B, action: "update-completed", dreamId: completedLong.id, title: "長期夢想", kind: "short", targetAmount: 9000, completedAmount: 10, createdAt: "2025-01-01T00:00:00.000Z", completedAt: "2025-02-01T00:00:00.000Z" }],
        ["updateDreamJar", { profileId: A, action: "delete", dreamId: dreamQueued.id }],
        ["saveMonthlyReflection", { profileId: B, proudText: "沒有亂買", changeText: "少喝飲料", planText: "先存再花" }],
        ["updateInvestmentPreset", { action: "create", symbol: "00878", name: "國泰永續高股息", category: "ETF", sortOrder: 5 }],
        ["updateInvestmentPreset", { action: "update", presetId: preset0.id, symbol: preset0.symbol, name: "改過的名稱", category: "股票", sortOrder: 7 }],
        ["updateInvestmentPreset", { action: "delete", presetId: preset0.id }],
        ["replaceLedger", { ledger: bigLedger, reason: "測試換整份" }],
      ];
      const covered = new Set();
      for (const [type, rawInput] of cases) {
        // 每一組都從同一份基底開始；removeProfile 先在副本上加一位沒有紀錄的孩子再移除他
        const fixture = clone(base);
        let input = rawInput;
        if (type === "removeProfile") {
          L.runOp(fixture, { type: "addProfile", input: { name: "暫時的" } }, { now: build.now, newId: counter("tmp") });
          input = { profileId: fixture.profiles.find((item) => item.name === "暫時的").id };
        }
        const label = `${type}${rawInput.action ? `／${rawInput.action}` : rawInput.kind ? `／${rawInput.kind}` : ""}`;
        const ctxA = makeCtx();
        const draft = structuredClone(fixture);
        const outA = L.runOp(draft, { type, input }, ctxA);
        if (outA.changed) L.finalize(draft, ctxA.now);
        await wait(3);
        const frozen = JSON.stringify(fixture);
        const outB = L.applyOp(fixture, { type, input }, makeCtx());
        covered.add(type);
        assert(`雲端批 1 等價 ${label}：這組 fixture 真的有改帳本`, outA.changed === true && outB.changed === true, `changed ${outA.changed}／${outB.changed}`);
        assertEqual(`雲端批 1 等價 ${label}：runOp＋finalize 與 applyOp 的帳本逐字相同`, JSON.stringify(outB.state), JSON.stringify(draft));
        assertEqual(`雲端批 1 等價 ${label}：core 與 meta 相同`, [core(outB.state), JSON.stringify(outB.state.meta)], [core(draft), JSON.stringify(draft.meta)]);
        assertEqual(`雲端批 1 等價 ${label}：reason／result 相同`, [outB.reason, outB.result ?? null], [outA.reason, outA.result ?? null]);
        assertEqual(`雲端批 1 等價 ${label}：applyOp 不動傳進去的那份`, JSON.stringify(fixture), frozen);
        assertEqual(`雲端批 1 ctx ${label}：meta.updatedAt＝ctx.now`, outB.state.meta.updatedAt, FIX_NOW);
        const before = strings(fixture);
        const inputStrings = strings(input);
        const leaked = [...strings(outB.state)].filter((text) => !before.has(text) && !inputStrings.has(text)
          && (text.includes(realDay) || text.includes(realMonth) || UUID_SHAPE.test(text)));
        assertEqual(`雲端批 1 ctx ${label}：新寫入的內容沒有真實的今天／本月／UUID`, leaked, []);
      }
      assertEqual("雲端批 1：每一種 op 都有等價 fixture", [...covered].sort(), [...L.OP_TYPES].sort());

      // changed:false 的分支：applyOp 回原本那一份（同一個物件），什麼都不動
      {
        const fixture = clone(base);
        const frozen = JSON.stringify(fixture);
        const same = [
          ["addTransaction", { profileId: A, kind: "allowance", amount: 5000, operationId: "eq-allow-a1" }],
          ["setPiggyBankBalance", { profileId: A, balance: fixture.profiles.find((item) => item.id === A).spendingBalance }],
          ["updateSavingsTransfer", { action: "approve", transferId: xferA.id }],
          ["updateSavingsTransfer", { action: "request", profileId: B, amount: 50, operationId: "eq-xfer-b1" }],
          ["addInvestmentPurchase", { profileId: A, symbol: "0050", name: "元大台灣 50", units: 10, totalCost: 1000, operationId: "eq-buy-a1" }],
          ["applyQuotes", { profileId: A, quotes: [], unavailableSymbols: [] }],
        ];
        for (const [type, input] of same) {
          const out = L.applyOp(fixture, { type, input }, makeCtx());
          assert(`雲端批 1 沒有改動 ${type}${input.action ? `／${input.action}` : ""}：changed=false、回原本那份`, out.changed === false && out.state === fixture);
        }
        assertEqual("雲端批 1 沒有改動：原本那份一字不變", JSON.stringify(fixture), frozen);
        const monthlyAgain = clone(base);
        const once = L.applyOp(monthlyAgain, { type: "monthlyRewards", input: {} }, makeCtx());
        const twice = L.applyOp(once.state, { type: "monthlyRewards", input: {} }, makeCtx());
        assert("雲端批 1 沒有改動 monthlyRewards：同一個月第二次 changed=false", once.changed === true && twice.changed === false && twice.state === once.state);
      }

      // 業務錯誤：applyOp 丟原本的中文訊息，傳進去的那份不動
      {
        const fixture = clone(base);
        const frozen = JSON.stringify(fixture);
        await assertThrows("雲端批 1 錯誤原樣丟：花太多", "可花零用錢不夠喔",
          () => L.applyOp(fixture, { type: "addTransaction", input: { profileId: B, kind: "spend", amount: 999999 } }, makeCtx()));
        await assertThrows("雲端批 1 錯誤原樣丟：專案還沒等待確認", "這個小專案還沒有等待確認",
          () => L.applyOp(fixture, { type: "updateFamilyProject", input: { action: "approve", projectId: project0.id } }, makeCtx()));
        await assertThrows("雲端批 1 錯誤原樣丟：帳本沒載入", "帳本尚未載入",
          () => L.runOp(null, { type: "addProfile", input: { name: "阿丁" } }, makeCtx()));
        await assertThrows("雲端批 1 帳本沒載入時先驗輸入（順序跟以前一樣）", "預先儲蓄比例請以 5% 為單位，設定在 0% 到 100% 之間",
          () => L.runOp(null, { type: "updateSavingsRate", input: { savingsRate: 3 } }, makeCtx()));
        await assertThrows("雲端批 1 不認得的 op 丟錯", "不認得的帳本動作：nope",
          () => L.runOp(fixture, { type: "nope", input: {} }, makeCtx()));
        assertEqual("雲端批 1 丟錯時傳進去的那份不動", JSON.stringify(fixture), frozen);
      }

      // ctx 的時間：台北日期由 ctx.now 決定（UTC 12/31 16:30＝台北 1/1）
      {
        const fixture = clone(base);
        const ctx = makeCtx("2026-12-31T16:30:00.000Z");
        const out = L.applyOp(fixture, { type: "addTransaction", input: { profileId: A, kind: "reward" } }, ctx);
        const reward = out.state.activities.find((item) => item.kind === "reward" && item.createdAt === ctx.now);
        assertEqual("雲端批 1 ctx：獎勵的日期與月份看 ctx.now 的台北時間", [reward?.entryDate, reward?.operationId], ["2027-01-01", `reward:${A}:2027-01`]);
        const monthly = L.applyOp(clone(base), { type: "monthlyRewards", input: {} }, makeCtx("2026-12-31T16:30:00.000Z"));
        assert("雲端批 1 ctx：每月獎勵的「本月」看 ctx.now（2027-01）",
          monthly.changed && monthly.state.activities.some((item) => item.operationId === `reward:${A}:2027-01`), monthly.reason);
        const ids = [];
        const counted = { now: FIX_NOW, newId: () => { const id = `ctxid-${String(ids.length + 1).padStart(4, "0")}`; ids.push(id); return id; } };
        const bought = L.applyOp(clone(base), { type: "addInvestmentPurchase", input: { profileId: B, symbol: "2330", name: "台積電", category: "股票", units: 1, totalCost: 900 } }, counted);
        const purchase = bought.state.purchases.find((item) => item.symbol === "2330");
        assertEqual("雲端批 1 ctx：新 id 依序來自 ctx.newId（操作碼、持股、買入、紀錄）",
          [purchase?.operationId, purchase?.holdingId, purchase?.id, bought.state.activities.find((item) => item.label === "爸媽協助買進 2330")?.id], ["ctxid-0001", "ctxid-0002", "ctxid-0003", "ctxid-0004"]);
      }

      // stripDeviceFields 與 replaceLedger
      {
        const stripped = L.stripDeviceFields(bigLedger);
        assertEqual("雲端批 1 stripDeviceFields：拿掉這台裝置的欄位",
          [stripped.latestBackup, stripped.backupHealth, ...["selectedProfileId", "installHintDismissed", "updatedAt", "rev", "lastFileBackupAt"].map((key) => stripped.meta[key])],
          [undefined, undefined, undefined, undefined, undefined, undefined, undefined]);
        assertEqual("雲端批 1 stripDeviceFields：其他欄位與傳進去那份都不動", [stripped.meta.createdAt, core(stripped), bigLedger.meta.selectedProfileId], [bigLedger.meta.createdAt, core(bigLedger), B]);
        const replaced = L.applyOp(clone(base), { type: "replaceLedger", input: { ledger: bigLedger } }, makeCtx());
        assertEqual("雲端批 1 replaceLedger：換成那一份、裝置欄位不帶過來", [replaced.state.savingsRate, replaced.state.latestBackup, replaced.state.meta.selectedProfileId, replaced.reason], [40, undefined, undefined, "換整份帳本"]);
        await assertThrows("雲端批 1 replaceLedger：不是帳本就丟備份驗證的錯", "備份檔內容不正確：家庭資料格式錯誤",
          () => L.applyOp(clone(base), { type: "replaceLedger", input: { ledger: { profiles: [] } } }, makeCtx()));
      }

      // 操作碼規則（design.md 1.2 表的 PIN 欄）
      assertEqual("雲端批 1 needsParentPin：要操作碼的",
        [["setPiggyBankBalance", {}], ["updateActivityRecord", {}], ["updateSavingsRate", {}], ["updateProfile", {}], ["addProfile", {}], ["removeProfile", {}],
          ["addInvestmentPurchase", {}], ["voidInvestmentPurchase", {}], ["correctInvestmentPurchase", {}], ["updateHoldingMarketValue", {}],
          ["recordAnnualHarvest", {}], ["voidAnnualHarvest", {}], ["correctAnnualHarvest", {}], ["updateInvestmentPreset", {}],
          ["addTransaction", { kind: "reward" }], ["updateSavingsTransfer", { action: "approve" }], ["updateSavingsTransfer", { action: "reject" }],
          ["updateFamilyProject", { action: "create" }], ["updateFamilyProject", { action: "update" }], ["updateFamilyProject", { action: "approve" }],
          ["refreshTwseClosingPrices", { mode: "parent" }],
          ...["update-completed", "update", "complete", "activate", "delete"].map((action) => ["updateDreamJar", { action }])]
          .filter(([type, input]) => !L.needsParentPin(type, input)).map(([type, input]) => `${type}/${input.kind || input.action || input.mode || ""}`), []);
      assertEqual("雲端批 1 needsParentPin：不用操作碼的",
        [["monthlyRewards", {}], ["applyQuotes", {}], ["updateGardenSpecies", {}], ["saveMonthlyReflection", {}], ["replaceLedger", {}],
          ["addTransaction", { kind: "allowance" }], ["addTransaction", { kind: "spend" }], ["updateSavingsTransfer", { action: "request" }],
          ["updateFamilyProject", { action: "claim" }], ["updateFamilyProject", { action: "submit" }], ["updateDreamJar", { action: "create" }],
          ["refreshTwseClosingPrices", { mode: "auto" }]]
          .filter(([type, input]) => L.needsParentPin(type, input)).map(([type, input]) => `${type}/${input.kind || input.action || input.mode || ""}`), []);

      // OP_TYPES 對帳：store 匯出的業務函式（改名的兩支換成 op 名）＝OP_TYPES 去掉只有雲端用的 replaceLedger。
      // 以後 store 新增任何匯出（不在下面的非業務清單、也沒有對應的 op），這條就會紅。
      const RENAMED = { ensureMonthlySavingsRewards: "monthlyRewards", refreshTwseClosingPrices: "applyQuotes" };
      const NOT_BUSINESS = ["getState", "hydrate", "setState", "prepareReplace", "replaceState", "subscribe", "commit", "getActivitiesPage",
        "BROKEN_NOT_PRESERVED", "STALE_LEDGER_ERROR"];
      const fromStore = Object.keys(store).filter((key) => !NOT_BUSINESS.includes(key)).map((key) => RENAMED[key] ?? key).sort();
      assertEqual("雲端批 1 OP_TYPES 對帳：store 的 22 支業務函式一一對到 op", fromStore, L.OP_TYPES.filter((type) => type !== "replaceLedger").sort());
      assertEqual("雲端批 1 OP_TYPES：23 種、不重複", [L.OP_TYPES.length, new Set(L.OP_TYPES).size], [23, 23]);

      // 本機模式：這兩支仍然是同步函式（回傳值不是 promise）
      store.hydrate(clone(base));
      const gardenOut = store.updateGardenSpecies({ profileId: A, gardenSpecies: "pine" });
      const reflectionOut = store.saveMonthlyReflection({ profileId: A, month: "2025-03", proudText: "x", changeText: "", planText: "" });
      assert("雲端批 1：updateGardenSpecies、saveMonthlyReflection 本機仍是同步（回傳帳本、不是 promise）",
        gardenOut === store.getState() && reflectionOut === store.getState() && typeof gardenOut.then !== "function");
      db.reset();
    });

    // ---------- 雲端批 1 驗收次要項：store 外層的操作碼、驗證順序、行情途中新增的持股、沒有更新時不存檔 ----------
    await section("雲端批 1 驗收 M1／M2／M3／M11", async () => {
      const SECURITY = "money-island.v1.security";
      // 操作碼從乾淨的設定開始（前面的段落鎖過、換過）；結束時留著「已設定、已鎖」，第 20 段照原本的流程接著測
      globalThis.localStorage.removeItem(SECURITY);
      pin.lock();
      await pin.setup(PARENT_PIN);
      db.reset();
      store.hydrate(twoKids());
      const kidA = () => kidNamed("阿甲");
      const kidB = () => kidNamed("阿乙");
      await store.addTransaction({ profileId: kidA().id, kind: "allowance", amount: 10000, operationId: "selftest-m-allow-a" });
      await store.addTransaction({ profileId: kidB().id, kind: "allowance", amount: 10000, operationId: "selftest-m-allow-b" });

      // M1：操作碼鎖著、沒帶操作碼時，store 這一層就擋下發獎勵（爸媽銀行已經夠 10 元，放行的話會真的發）
      pin.lock();
      const rewardsBefore = store.getState().activities.filter((item) => item.kind === "reward").length;
      const savesBefore = db.calls.length;
      await assertThrows("M1 操作碼鎖著：addTransaction 發獎勵被擋（操作碼的原文）", "請輸入家長操作碼",
        () => store.addTransaction({ profileId: kidA().id, kind: "reward" }));
      assertEqual("M1 被擋下：沒有多一筆獎勵、沒有存檔",
        [store.getState().activities.filter((item) => item.kind === "reward").length, db.calls.length], [rewardsBefore, savesBefore]);
      await assertThrows("M1 操作碼錯：照樣擋", "家長操作碼不正確",
        () => store.addTransaction({ profileId: kidA().id, kind: "reward", parentPin: WRONG_PIN }));
      await store.addTransaction({ profileId: kidA().id, kind: "reward", parentPin: PARENT_PIN });
      assertEqual("M1 帶對的操作碼：才發得出去", store.getState().activities.filter((item) => item.kind === "reward").length, rewardsBefore + 1);

      // M2：帳本還沒載入（null）時，先丟輸入錯誤，輸入對了才丟「帳本尚未載入」（驗證順序跟 main 一樣）
      const kept = store.getState();
      store.hydrate(null);
      try {
        await assertThrows("M2 帳本 null、名字空白：updateProfile 先丟名字的錯", "名字請輸入 1 到 12 個字",
          () => store.updateProfile({ profileId: "nobody", name: " ", parentPin: PARENT_PIN }));
        await assertThrows("M2 帳本 null、名字對：updateProfile 才丟帳本尚未載入", "帳本尚未載入",
          () => store.updateProfile({ profileId: "nobody", name: "小明", parentPin: PARENT_PIN }));
        const syncError = (run) => { try { run(); return "沒有丟錯"; } catch (error) { return error.message; } };
        assertEqual("M2 帳本 null：updateGardenSpecies 同步地先丟樹種的錯、樹種對才丟帳本尚未載入",
          [syncError(() => store.updateGardenSpecies({ profileId: "nobody", gardenSpecies: "不存在的樹" })),
            syncError(() => store.updateGardenSpecies({ profileId: "nobody", gardenSpecies: "pine" }))],
          ["找不到這個樹種或花種", "帳本尚未載入"]);
      } finally {
        store.hydrate(kept);
      }

      // M3：抓行情的途中，另一位孩子新增了同代號的持股：這次的報價只寫進出發前那幾筆（holdingIds），不寫進新的那筆
      await store.addInvestmentPurchase({ profileId: kidA().id, symbol: "0050", name: "元大台灣 50", category: "ETF", units: 10, totalCost: 1000, operationId: "selftest-m3-buy-a", parentPin: PARENT_PIN });
      const payload = { stat: "OK", title: "115年10月 0050 元大台灣50 日收盤價及月平均收盤價", fields: ["日期", "收盤價"], data: [["115/10/01", "120.00"], ["月平均收盤價", "120.00"]] };
      let buyDuringFetch = true;
      let net = installFakeFetch(async () => {
        if (buyDuringFetch) {
          buyDuringFetch = false;
          await store.addInvestmentPurchase({ profileId: kidB().id, symbol: "0050", name: "元大台灣 50", category: "ETF", units: 5, totalCost: 500, operationId: "selftest-m3-buy-b", parentPin: PARENT_PIN });
        }
        return jsonResponse(200, payload);
      });
      try {
        const out = await store.refreshTwseClosingPrices({ mode: "auto" });
        const holdingA = store.getState().holdings.find((item) => item.profileId === kidA().id && item.symbol === "0050");
        const holdingB = store.getState().holdings.find((item) => item.profileId === kidB().id && item.symbol === "0050");
        assert("M3 前置：途中真的多了阿乙的 0050", Boolean(holdingB) && !buyDuringFetch);
        assertEqual("M3 出發前就有的持股：寫進報價", [out.updatedSymbols, holdingA?.quotePrice, holdingA?.marketValue], [["0050"], 120, 1200]);
        assertEqual("M3 途中新增的同代號持股：沒有被寫進報價、也沒有市值紀錄",
          [holdingB?.quotePrice ?? null, holdingB?.quoteAsOf ?? null, holdingB?.marketValue,
            store.getState().activities.filter((item) => item.kind === "market-update" && item.profileId === kidB().id).length],
          [null, null, 500, 0]);
      } finally {
        net.restore();
      }

      // M11：行情回來了但沒有任何一檔要更新（同一天、同價格）：只通知重繪，不存檔
      net = installFakeFetch(() => jsonResponse(200, payload));
      let notified = 0;
      const unsubscribe = store.subscribe(() => { notified += 1; });
      try {
        const before = store.getState();
        const saves = db.calls.length;
        const out = await store.refreshTwseClosingPrices({ mode: "auto", profileId: kidA().id });
        assertEqual("M11 沒有更新：回傳沒有更新的代號", out.updatedSymbols, []);
        assertEqual("M11 沒有更新：沒有存檔、只通知一次重繪、帳本還是同一份", [db.calls.length - saves, notified, store.getState() === before], [0, 1, true]);
      } finally {
        unsubscribe();
        net.restore();
      }
      pin.lock();
      db.reset();
    });

    // ---------- 雲端記帳批 3：用戶端（design.md 7.2；FakeSocket 扮演伺服器，算錢用同一份 ledger-ops.applyOp） ----------
    await section("雲端批 3 用戶端", async () => {
      const SECURITY = "money-island.v1.security";
      globalThis.localStorage.removeItem(SECURITY);
      pin.lock();
      await pin.setup(PARENT_PIN);
      db.reset();
      const ls = globalThis.localStorage;
      const FAMILY = "f0".repeat(16);
      const DEVICE = "d0".repeat(16);
      const OTHER = "e0".repeat(16);
      const DEVICE_WORDS = ["selectedProfileId", "installHintDismissed", "lastFileBackupAt", "latestBackup", "backupHealth"];
      const waitFor = async (check, ms = 3000) => {
        const start = Date.now();
        while (Date.now() - start < ms) { if (check()) return true; await wait(5); }
        return false;
      };
      // 等一個寫入的結果，最多 ms 毫秒：程式改壞時（例如送出去卻沒人回 ack）要變成一條 FAIL，不能讓整頁卡住
      const within = (promise, label, ms = 3000) => Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(`卡住超過 ${ms} ms：${label}`)), ms)),
      ]);

      // 本機先做出一份有持股的帳本，當成「雲端那一份」
      store.hydrate(twoKids());
      await store.addTransaction({ profileId: kidNamed("阿甲").id, kind: "allowance", amount: 10000, operationId: "selftest-c3-allow" });
      await store.addInvestmentPurchase({ profileId: kidNamed("阿甲").id, symbol: "0050", name: "元大台灣 50", category: "ETF", units: 10, totalCost: 1000, operationId: "selftest-c3-buy", parentPin: PARENT_PIN });
      const kidAId = kidNamed("阿甲").id;
      const kidBId = kidNamed("阿乙").id;
      const server = { rev: 7, ledger: ledgerOps.stripDeviceFields(clone(store.getState())), results: new Map() };
      // 假伺服器：同一個 opId 回存起來的結果；新的照 applyOp 算、先送 state 再送 ack（照 README「一個 op 怎麼處理」）
      const answer = (sock, op, by = DEVICE) => {
        if (server.results.has(op.opId)) { sock.receive(server.results.get(op.opId)); return; }
        let ack;
        try {
          const out = ledgerOps.applyOp(server.ledger, { type: op.type, input: op.input }, { now: new Date().toISOString(), newId: () => crypto.randomUUID() });
          if (out.changed) {
            server.rev += 1;
            server.ledger = ledgerOps.stripDeviceFields(out.state);
            sock.receive({ t: "state", rev: server.rev, opId: op.opId, by, reason: out.reason, ledger: server.ledger });
          }
          ack = { t: "ack", opId: op.opId, ok: true, rev: server.rev, result: out.result ?? null };
        } catch (error) {
          ack = { t: "ack", opId: op.opId, ok: false, rev: server.rev, error: error.message };
        }
        server.results.set(op.opId, ack);
        sock.receive(ack);
      };
      let fake = null;
      let reloads = 0;
      let http = [];
      const start = ({ cache = true, env: extraEnv = {} } = {}) => {   // env：開機（第一條連線）之前就要生效的設定，例如 helloTimeoutMs
        cloud._resetForTest();
        fake = createFakeSocketFactory();
        reloads = 0;
        http = [];
        cloud.configure({
          createSocket: fake.create, reload: () => { reloads += 1; }, backoffMs: [5], jitter: 0, offlineDelayMs: 30, ackTimeoutMs: 300,
          snapshotDelayMs: 60000, savedFlashMs: 5, localHost: () => false,
          fetch: async (url, init) => { http.push({ url, method: init.method, body: init.body, headers: init.headers }); return jsonResponse(200, { revoked: true }); },
          ...extraEnv,
        });
        ls.setItem(cloud.CLOUD_KEY, JSON.stringify({ familyId: FAMILY, deviceId: DEVICE, token: "a1".repeat(32), base: "http://cloud.test" }));
        if (cache) ls.setItem(cloud.CACHE_KEY, JSON.stringify({ familyId: FAMILY, rev: server.rev, ledger: server.ledger }));
        else ls.removeItem(cloud.CACHE_KEY);
        return cloud.boot();
      };
      const welcome = (withLedger = false) => {
        const sock = fake.last();
        sock.open();
        sock.receive({ t: "welcome", rev: server.rev, proto: 1, serverNow: new Date().toISOString(), ...(withLedger ? { ledger: server.ledger } : {}) });
        return sock;
      };
      // 送出一個寫入、等它真的上線、照假伺服器回應；回傳 { result, op }
      const roundTrip = async (sock, run, by) => {
        const before = sock.ops().length;
        const promise = run();
        const sent = await waitFor(() => sock.ops().length > before);
        if (!sent) { promise.catch(() => {}); throw new Error("op 沒有送出"); }
        const op = sock.ops()[before];
        answer(sock, op, by);
        return { result: await within(promise, op.type), op };
      };
      const coreOf = () => core(store.getState());

      try {
        // ---- 開機：有 cloud 鑰匙＝雲端模式，先用快取顯示，hello 帶 since；本機帳本鑰匙不讀 ----
        ls.setItem("money-island.v1", "本機帳本原文（雲端模式期間不准動）");
        const loadsBefore = db.control.loads;
        assertEqual("雲端批 3 開機：有 cloud 鑰匙就是雲端模式", [start(), cloud.isOn()], [true, true]);
        assertEqual("雲端批 3 開機：先用快取顯示（core 跟雲端那份相同）、沒有讀本機帳本", [coreOf() === core(server.ledger), db.control.loads], [true, loadsBefore]);
        let sock = fake.last();
        sock.open();
        const hello = sock.messages()[0];
        assertEqual("雲端批 3 hello：proto 1、build、token、deviceId、since＝快取的 rev",
          [hello.t, hello.proto, hello.build, hello.token, hello.deviceId, hello.since, "testNow" in hello], ["hello", 1, BUILD, "a1".repeat(32), DEVICE, 7, false]);
        assertEqual("雲端批 3 hello 送出後還沒 welcome：狀態是連線中、寫入鈕要停用", [cloud.statusInfo().key, cloud.statusInfo().held], ["connecting", true]);

        // ---- 7.2：狀態不是 ready 時，任何寫入函式都丟「沒有網路，暫時不能記帳」，帳本與 KEY 都不變 ----
        const offlineCore = coreOf();
        const savesOffline = db.calls.length;
        const writes = [
          ["addTransaction", { profileId: kidAId, kind: "allowance", amount: 50, operationId: "selftest-c3-off-1" }],
          ["addTransaction", { profileId: kidAId, kind: "reward", parentPin: PARENT_PIN }],
          ["setPiggyBankBalance", { profileId: kidAId, balance: 1, parentPin: PARENT_PIN }],
          ["updateSavingsRate", { savingsRate: 40, parentPin: PARENT_PIN }],
          ["updateSavingsTransfer", { action: "request", profileId: kidAId, amount: 10, operationId: "selftest-c3-off-2" }],
          ["updateGardenSpecies", { profileId: kidAId, gardenSpecies: "pine" }],
          ["updateProfile", { profileId: kidAId, name: "阿丙", parentPin: PARENT_PIN }],
          ["addProfile", { name: "阿丁", parentPin: PARENT_PIN }],
          ["updateFamilyProject", { action: "create", title: "洗碗一週", description: "每天晚餐後洗碗盤並擦乾。", reward: 100, parentPin: PARENT_PIN }],
          ["addInvestmentPurchase", { profileId: kidAId, symbol: "0050", name: "元大台灣 50", category: "ETF", units: 1, totalCost: 100, operationId: "selftest-c3-off-3", parentPin: PARENT_PIN }],
          ["updateDreamJar", { profileId: kidAId, action: "create", title: "一本書", kind: "short", targetAmount: 300 }],
          ["saveMonthlyReflection", { profileId: kidAId, month: "2026-11", proudText: "有存", changeText: "", planText: "" }],
          ["updateInvestmentPreset", { action: "create", symbol: "006208", name: "富邦台50", category: "ETF", sortOrder: 3, parentPin: PARENT_PIN }],
          ["refreshTwseClosingPrices", { mode: "auto" }],
        ];
        const offlineErrors = [];
        for (const [name, input] of writes) {
          try { await within(Promise.resolve().then(() => store[name](input)), name, 500); offlineErrors.push(`${name}:沒有丟錯`); } catch (error) { offlineErrors.push(error.message === cloud.OFFLINE_TEXT ? "ok" : `${name}:${error.message}`); }
        }
        assertEqual("雲端批 3 沒連上：14 種寫入都丟「沒有網路，暫時不能記帳」", offlineErrors, writes.map(() => "ok"));
        assertEqual("雲端批 3 沒連上：帳本沒變、沒有存檔、本機帳本鑰匙原封不動、一個 op 都沒送",
          [coreOf() === offlineCore, db.calls.length - savesOffline, ls.getItem("money-island.v1"), sock.ops().length], [true, 0, "本機帳本原文（雲端模式期間不准動）", 0]);

        // ---- welcome 之後才算連上；applyCloudHold 停用與放開 ----
        common.setCloudLedgerProvider(() => cloud.statusInfo());
        const host = document.createElement("div");
        host.innerHTML = `<button data-writes id="w1">記一筆</button><button data-writes id="w2" disabled>本來就停用</button>
          <form data-writes><button id="w3">送出</button><button type="button" id="w4">取消</button></form><button id="w5">不寫帳本</button>
          <p data-cloud-offline-note hidden>沒有網路，暫時不能記帳</p>`;
        const held = () => ["w1", "w2", "w3", "w4", "w5"].map((id) => host.querySelector(`#${id}`).disabled);
        common.applyCloudHold(host);
        assertEqual("雲端批 3 applyCloudHold 沒連上：data-writes 與表單的送出鈕停用，取消鈕與一般鈕不動", held(), [true, true, true, false, false]);
        assertEqual("雲端批 3 applyCloudHold：只標自己停用的", ["w1", "w2", "w3"].map((id) => Boolean(host.querySelector(`#${id}`).dataset.cloudHeld)), [true, false, true]);
        welcome();
        common.applyCloudHold(host);
        assertEqual("雲端批 3 welcome 之後：放開自己停用的，本來就停用的維持停用", held(), [false, true, false, false, false]);
        assertEqual("雲端批 3 welcome 之後：狀態 ready", [cloud.statusInfo().key, cloud.statusInfo().held], ["ready", false]);

        // ---- 7.2：送出時 input 不含 parentPin；op 訊息以 {"t":"op","opId":" 開頭；PIN 錯的時候根本不送 ----
        const piggy = await roundTrip(sock, () => store.setPiggyBankBalance({ profileId: kidAId, balance: 123, note: "校正", parentPin: PARENT_PIN }));
        const piggyText = sock.sent.find((text) => text.includes(piggy.op.opId));
        assert("雲端批 3 op 訊息以 {\"t\":\"op\",\"opId\":\" 開頭", piggyText.startsWith(`{"t":"op","opId":"${piggy.op.opId}"`), piggyText.slice(0, 60));
        assertEqual("雲端批 3 送出的 input 不含 parentPin", [piggy.op.type, "parentPin" in piggy.op.input, piggy.op.input.balance], ["setPiggyBankBalance", false, 123]);
        assertEqual("雲端批 3 成功：回伺服器 ack 的 result（這個 op 沒有 result＝null）、ack 到的時候撲滿已經是雲端算的 123", [piggy.result, kidNamed("阿甲").spendingBalance], [null, 123]);
        const sentBeforeWrongPin = sock.sent.length;
        await assertThrows("雲端批 3 操作碼錯：照樣在這台擋下", "家長操作碼不正確",
          () => store.setPiggyBankBalance({ profileId: kidAId, balance: 5, parentPin: WRONG_PIN }));
        assertEqual("雲端批 3 操作碼錯：根本不送", sock.sent.length, sentBeforeWrongPin);
        await pin.assert(PARENT_PIN);    // 把錯誤次數歸零（第 20 段從 0 開始數）

        // ---- 業務錯誤：伺服器的中文原文原樣丟出 ----
        await assertThrows("雲端批 3 業務錯誤：伺服器的訊息原樣丟出", "可花零用錢不夠喔",
          async () => (await roundTrip(sock, () => store.addTransaction({ profileId: kidAId, kind: "spend", amount: 999999, operationId: "selftest-c3-over" }).catch((error) => { throw error; }))).result);

        // ---- 7.2：裝置本機欄位不會出現在送出的任何 op 裡；收到推送後這台的 selectedProfileId 不會被改掉 ----
        cloud.setDeviceField("selectedProfileId", kidBId);
        const otherLedger = clone(server.ledger);
        server.rev += 1;
        otherLedger.meta = { ...(otherLedger.meta || {}), selectedProfileId: kidAId };
        server.ledger = otherLedger;
        sock.receive({ t: "state", rev: server.rev, opId: "other-op-1", by: OTHER, reason: "別台", ledger: otherLedger });
        assertEqual("雲端批 3 收到別台推送：這台的 selectedProfileId 還是自己選的", store.getState().meta.selectedProfileId, kidBId);
        assertEqual("雲端批 3 收到推送：快取寫成新的 rev、快取裡沒有裝置欄位以外的東西被改", JSON.parse(ls.getItem(cloud.CACHE_KEY)).rev, server.rev);
        const withDeviceFields = clone(store.getState());
        withDeviceFields.meta.installHintDismissed = true;
        withDeviceFields.meta.lastFileBackupAt = "2026-12-01T00:00:00.000Z";
        withDeviceFields.latestBackup = { id: "x", reason: "x", createdAt: "2026-12-01T00:00:00.000Z", copyStatus: "ready" };
        withDeviceFields.backupHealth = { status: "ready" };
        const preRestoreBefore = db.snapshots.filter((item) => item.preRestore).length;
        await roundTrip(sock, () => cloud.replaceLedger(withDeviceFields, "已由上傳檔案還原"));
        assertEqual("雲端批 3 換整份帳本：先在這台存一份「還原前」快照", db.snapshots.filter((item) => item.preRestore).length, preRestoreBefore + 1);
        const leaked = sock.ops().filter((op) => DEVICE_WORDS.some((word) => JSON.stringify(op.input).includes(`"${word}"`)));
        assertEqual("雲端批 3 送出的每一個 op（含 replaceLedger 的整份帳本）都沒有裝置本機欄位", leaked.map((op) => op.type), []);

        // ---- 7.2：收到 rev 比較小的 state，不覆寫快取、不換帳本 ----
        const cacheText = ls.getItem(cloud.CACHE_KEY);
        const coreNow = coreOf();
        const stale = clone(server.ledger);
        stale.savingsRate = 95;
        sock.receive({ t: "state", rev: server.rev - 1, opId: "stale-op", by: OTHER, reason: "舊的", ledger: stale });
        assertEqual("雲端批 3 rev 比較小的推送：快取與帳本都不變", [ls.getItem(cloud.CACHE_KEY) === cacheText, coreOf() === coreNow], [true, true]);

        // ---- 批 4：只看伺服器的 replaced 旗標，不看 reason 的中文：reason 寫「已由上傳檔案還原」但沒有旗標＝一般推送，不存「還原前」 ----
        const preRestoreBeforeWords = db.snapshots.filter((item) => item.preRestore).length;
        const wordsOnly = clone(server.ledger);
        wordsOnly.savingsRate = 41;
        server.rev += 1;
        server.ledger = wordsOnly;
        sock.receive({ t: "state", rev: server.rev, opId: "other-words-only", by: OTHER, reason: "已由上傳檔案還原", ledger: wordsOnly });
        await wait(5);
        assertEqual("雲端批 4 推送的 reason 是換帳本的中文、但沒有 replaced 旗標：不存「還原前」、帳本照換",
          [db.snapshots.filter((item) => item.preRestore).length - preRestoreBeforeWords, store.getState().savingsRate], [0, 41]);

        // ---- 別台換了整份帳本（state 帶 replaced:true）：這台立刻把手上那份存成「還原前」（一般推送的快照有 4 秒防抖，換之前那份可能從來沒存到） ----
        const preRestoreBeforeOther = db.snapshots.filter((item) => item.preRestore).length;
        const replaced = clone(server.ledger);
        replaced.savingsRate = 45;
        server.rev += 1;
        server.ledger = replaced;
        const beforeReplaceRaw = JSON.stringify(store.getState());
        sock.receive({ t: "state", rev: server.rev, opId: "other-replace", by: OTHER, reason: "隨便一句（不靠這句判斷）", replaced: true, ledger: replaced });
        await wait(5);
        const otherPreRestore = db.snapshots.filter((item) => item.preRestore);
        assertEqual("雲端批 3／4 別台換整份帳本（replaced:true，reason 是任意字）：這台立刻存一份「還原前」，內容是換之前那份、帳本換成新的",
          [otherPreRestore.length - preRestoreBeforeOther, otherPreRestore[otherPreRestore.length - 1].raw === beforeReplaceRaw, store.getState().savingsRate], [1, true, 45]);
        sock.receive({ t: "state", rev: server.rev + 0, opId: "other-replace", by: OTHER, reason: "已由上傳檔案還原", replaced: true, ledger: replaced });
        await wait(5);
        assertEqual("雲端批 3 同一個換整份的推送再來一次（rev 沒有比較大）：不再多存", db.snapshots.filter((item) => item.preRestore).length - preRestoreBeforeOther, 1);

        // ---- 7.2：斷線重連後，outbox 用原來的 opId 重送（伺服器已經套用過的回存起來的結果，不重複） ----
        const sentBefore = sock.ops().length;
        const pending = store.addTransaction({ profileId: kidAId, kind: "allowance", amount: 30, operationId: "selftest-c3-resend" });
        await waitFor(() => sock.ops().length > sentBefore);
        const firstTry = sock.ops()[sentBefore];
        answer(sock, firstTry);                 // 伺服器套用了…
        const revAfterApply = server.rev;
        // …但這條連線在 ack 到之前就斷了：用新的一條重連、補送。用一個還沒回 ack 的 op 測（先把上面那筆回掉）
        await pending;
        const sentBefore2 = sock.ops().length;
        const pending2 = store.addTransaction({ profileId: kidAId, kind: "allowance", amount: 40, operationId: "selftest-c3-resend-2" });
        await waitFor(() => sock.ops().length > sentBefore2);
        const lost = sock.ops()[sentBefore2];
        // 伺服器套用了，但 state 與 ack 都沒送到（連線斷了）
        const applied = ledgerOps.applyOp(server.ledger, { type: lost.type, input: lost.input }, { now: new Date().toISOString(), newId: () => crypto.randomUUID() });
        server.rev += 1;
        server.ledger = ledgerOps.stripDeviceFields(applied.state);
        server.results.set(lost.opId, { t: "ack", opId: lost.opId, ok: true, rev: server.rev, result: null });
        const socketsBefore = fake.sockets.length;
        sock.serverClose(1006);
        assertEqual("雲端批 3 斷線：狀態改成連線中、寫入停用", [cloud.statusInfo().key, cloud.statusInfo().held], ["connecting", true]);
        await waitFor(() => fake.sockets.length > socketsBefore);
        sock = fake.last();
        sock.open();
        assertEqual("雲端批 3 重連的 hello 帶手上的 rev（比雲端舊）", sock.messages()[0].since, revAfterApply);
        sock.receive({ t: "welcome", rev: server.rev, proto: 1, serverNow: new Date().toISOString(), ledger: server.ledger });
        await waitFor(() => sock.ops().length > 0);
        assertEqual("雲端批 3 重連後補送：同一個 opId", sock.ops().map((op) => op.opId), [lost.opId]);
        answer(sock, sock.ops()[0]);
        await within(pending2, "重連後補送");
        const allowances = store.getState().activities.filter((item) => item.operationId === "selftest-c3-resend-2").length;
        assertEqual("雲端批 3 重送不重複：雲端只有一筆、這台畫面也只有一筆", [allowances, server.ledger.activities.filter((item) => item.operationId === "selftest-c3-resend-2").length], [1, 1]);

        // ---- retryable＋retryAfter（太快、刪除中）：等一下用同一個 opId 再送 ----
        const tooFast = store.addTransaction({ profileId: kidAId, kind: "allowance", amount: 11, operationId: "selftest-c3-fast" });
        await waitFor(() => sock.ops().length > 1);
        const fastOp = sock.ops()[1];
        sock.receive({ t: "ack", opId: fastOp.opId, ok: false, retryable: true, retryAfter: 0.05, error: "記得太快了，請稍後再試" });
        assertEqual("雲端批 3 太快：還在送出中、寫入停用", [cloud.statusInfo().key, cloud.statusInfo().held], ["sending", true]);
        await waitFor(() => sock.ops().length > 2);
        assertEqual("雲端批 3 太快：等 retryAfter 秒後用同一個 opId 再送", sock.ops()[2].opId, fastOp.opId);
        sock.receive({ t: "ack", opId: fastOp.opId, ok: false, retryable: true, retryAfter: 0.05, error: "雲端正在處理，請稍後再試" });
        await waitFor(() => sock.ops().length > 3);
        assertEqual("雲端批 3 刪除中那一句：同一條路，再送一次同一個 opId", sock.ops()[3].opId, fastOp.opId);
        answer(sock, sock.ops()[3]);
        await within(tooFast, "太快之後再送");
        assertEqual("雲端批 3 太快之後：只記了一筆", server.ledger.activities.filter((item) => item.operationId === "selftest-c3-fast").length, 1);

        // ---- 15 秒（這裡 0.3 秒）沒有 ack：改寫「正在重試」、主動斷線重連、補送同一個 opId ----
        const silentBefore = sock.ops().length;
        const silent = store.addTransaction({ profileId: kidAId, kind: "allowance", amount: 12, operationId: "selftest-c3-silent" });
        await waitFor(() => sock.ops().length > silentBefore);
        const silentOp = sock.ops()[silentBefore];
        const socketsBeforeSilent = fake.sockets.length;
        await waitFor(() => fake.sockets.length > socketsBeforeSilent, 2000);
        assertEqual("雲端批 3 沒有 ack：狀態寫「還沒收到雲端回應，正在重試」、開了新連線", [cloud.statusInfo().key, fake.sockets.length > socketsBeforeSilent], ["waiting", true]);
        sock = welcome(true);
        await waitFor(() => sock.ops().length > 0);
        assertEqual("雲端批 3 沒有 ack：重連後補送同一個 opId", sock.ops()[0].opId, silentOp.opId);
        answer(sock, sock.ops()[0]);
        await within(silent, "沒有 ack 之後重送");

        // ---- 7.2：雲端模式下每月獎勵與 store.commit 不會被呼叫 ----
        const opsBeforeRewards = sock.ops().length;
        const savesBeforeRewards = db.calls.length;
        const coreBeforeRewards = coreOf();
        assertEqual("雲端批 3 每月獎勵：這台不跑（回 false、帳本不變、沒存檔、沒送 op）",
          [await store.ensureMonthlySavingsRewards({ month: "2099-01" }), coreOf() === coreBeforeRewards, db.calls.length - savesBeforeRewards, sock.ops().length - opsBeforeRewards], [false, true, 0, 0]);
        const syncThrow = (run) => { try { run(); return "沒有丟錯"; } catch (error) { return error.message; } };
        assertEqual("雲端批 3 R1 (a)：commit、setState 一律丟錯", [syncThrow(() => store.commit("測試")), syncThrow(() => store.setState(clone(store.getState()), "測試"))],
          ["雲端記帳開著時，這台不能直接改帳本；請重新整理後再試", "雲端記帳開著時，這台不能直接改帳本；請重新整理後再試"]);
        await assertThrows("雲端批 3 R1 (a)：replaceState 也丟錯（setup 建立新帳本、出路畫面還原快照這兩條路因此走不到）", "雲端記帳開著時，這台不能直接改帳本；請重新整理後再試",
          () => store.replaceState(clone(store.getState()), "測試"));
        assertEqual("雲端批 3 R1 (a)：丟錯之後帳本沒變、沒存檔", [coreOf() === coreBeforeRewards, db.calls.length - savesBeforeRewards], [true, 0]);
        const read = async (file) => (await fetch(new URL(file, import.meta.url), { cache: "no-store" })).text();
        const appSrc = await read("../js/app.js");
        const parentSrc = await read("../js/ui/parent.js");
        assert("雲端批 3 app.js：每月獎勵在雲端模式第一行就回", /async function runMonthlyRewards\(\) \{\s*if \(cloud\.isOn\(\)\) return;/.test(appSrc));
        assert("雲端批 3 app.js：雲端模式不理本機帳本鑰匙的事件（不走 reloadFromOtherTab）", /function reloadFromOtherTab\(event, info = \{\}\) \{[\s\S]{0,300}if \(cloud\.isOn\(\)\) return;/.test(appSrc));
        assert("雲端批 3 app.js：開機有 cloud 鑰匙就不讀本機帳本", /if \(!cloudMode\) hydrateFromStorage\(\);/.test(appSrc));
        assert("雲端批 3 app.js：關安裝提示在雲端模式只寫裝置欄位", /cloud\.setDeviceField\("installHintDismissed", true\)/.test(appSrc));
        assert("雲端批 3 parent.js：還原本機快照在雲端模式送 replaceLedger", /if \(cloud\.isOn\(\)\) await cloud\.replaceLedger\(restored, "還原本機快照"\);/.test(parentSrc));

        // ---- 7.2：六個換整份帳本的入口：備份檔還原送 replaceLedger；Gist 三條路在雲端模式下停用 ----
        const envelope = backup.exportEnvelope(store.getState());
        envelope.state.savingsRate = 50;
        const restoreRun = await roundTrip(sock, () => backup.restore(envelope));
        assertEqual("雲端批 3 從備份檔還原：送的是 replaceLedger，雲端與這台都換成新的", [restoreRun.op.type, server.ledger.savingsRate, store.getState().savingsRate], ["replaceLedger", 50, 50]);
        ls.setItem("money-island.v1.gist", JSON.stringify({ token: "ghp_selftest", gistId: "g1" }));
        gist.loadGist();
        assertEqual("雲端批 3 Gist 暫停：有金鑰也當成沒開（不上傳、不拿回、不改用），面板只留說明",
          [gist.cloudOn(), gist.pausedByCloudLedger(), gist.renderGistPanel().includes("data-gist-paused"), gist.freezeForLedgerSwap()], [false, true, true, false]);
        assertEqual("雲端批 3 Gist 暫停：pullFromCloud／adoptCloud 換帳本那一步一樣會被 setState 擋（大聲失敗）", syncThrow(() => store.setState(clone(store.getState()), "從雲端拿回備份")), "雲端記帳開著時，這台不能直接改帳本；請重新整理後再試");
        ls.removeItem("money-island.v1.gist");
        gist.loadGist();

        // ---- 備份時間、選孩子：只寫裝置欄位 ----
        const opsBeforeStamp = sock.ops().length;
        assertEqual("雲端批 3 recordFileBackup：只寫這台的裝置欄位，不送 op、不 commit",
          [backup.recordFileBackup("2026-12-11T01:02:03.000Z"), JSON.parse(ls.getItem(cloud.DEVICE_KEY)).lastFileBackupAt, sock.ops().length - opsBeforeStamp, store.getState().meta.lastFileBackupAt],
          [true, "2026-12-11T01:02:03.000Z", 0, "2026-12-11T01:02:03.000Z"]);

        // ---- 7.2：updateGardenSpecies／saveMonthlyReflection 雲端模式回 promise（本機模式仍同步，見「雲端批 1」那段） ----
        const gardenCall = store.updateGardenSpecies({ profileId: kidAId, gardenSpecies: "pine" });
        assert("雲端批 3 updateGardenSpecies：雲端模式回 promise", gardenCall && typeof gardenCall.then === "function");
        await waitFor(() => sock.ops().some((op) => op.type === "updateGardenSpecies"));
        answer(sock, sock.ops().find((op) => op.type === "updateGardenSpecies"));
        await within(gardenCall, "updateGardenSpecies");

        // ---- 7.2：applyQuotes 送出的就是抓到的那幾列；沒有任何一檔更新時不送 ----
        const quotePayload = { stat: "OK", title: "115年10月 0050 元大台灣50 日收盤價及月平均收盤價", fields: ["日期", "收盤價"], data: [["115/10/01", "130.00"], ["月平均收盤價", "130.00"]] };
        const net = installFakeFetch(() => jsonResponse(200, quotePayload));
        try {
          const quoted = await roundTrip(sock, () => store.refreshTwseClosingPrices({ mode: "auto" }));
          assertEqual("雲端批 3 行情：送 applyQuotes，quotes 就是抓到的那一列，回伺服器的 result",
            [quoted.op.type, quoted.op.input.quotes.map((row) => [row.symbol, row.price]), quoted.result.updatedSymbols], ["applyQuotes", [["0050", 130]], ["0050"]]);
          const opsBeforeSame = sock.ops().length;
          const same = await within(store.refreshTwseClosingPrices({ mode: "auto" }), "行情沒有更新時", 1000).catch((error) => ({ updatedSymbols: [error.message] }));
          assertEqual("雲端批 3 行情：同一天同價格（沒有任何一檔更新）不送、回試算的結果", [sock.ops().length - opsBeforeSame, same.updatedSymbols], [0, []]);
        } finally {
          net.restore();
        }

        // ---- 7.2：另一個分頁改了 money-island.v1.cloud：這一頁重新整理；本機帳本鑰匙的事件不理 ----
        const reloadsBefore = reloads;
        dispatchEvent(new StorageEvent("storage", { key: "money-island.v1" }));
        assertEqual("雲端批 3 別的分頁改本機帳本鑰匙：不重新整理", reloads, reloadsBefore);
        dispatchEvent(new StorageEvent("storage", { key: cloud.CLOUD_KEY }));
        assertEqual("雲端批 3 別的分頁改了 cloud 鑰匙：這一頁整頁重新整理", reloads, reloadsBefore + 1);

        // ---- 7.2：停止雲端記帳（5.3） ----
        const keyRaw = "{\"開雲端前\":\"這台原本的帳本原文\"}";
        ls.setItem("money-island.v1", keyRaw);
        const lastCloudCore = coreOf();
        // 第 2 步快照失敗：什麼都不換，cloud 還在
        db.control.failSnapshot = true;
        await assertThrows("雲端批 3 停止：快照存不進去就整個停", cloud.STOP_SNAPSHOT_FAILED, () => cloud.stopCloud());
        db.control.failSnapshot = false;
        assertEqual("雲端批 3 停止（快照失敗）：還是雲端模式、cloud 鑰匙還在、帳本沒換",
          [cloud.isOn(), Boolean(ls.getItem(cloud.CLOUD_KEY)), coreOf() === lastCloudCore, reloads - reloadsBefore], [true, true, true, 1]);
        // 第 4 步存不進去：回到雲端模式、重新連線
        db.control.failSave = true;
        const socketsBeforeFail = fake.sockets.length;
        await assertThrows("雲端批 3 停止：第 4 步存不進去就丟存檔的錯", "存不進去（測試）。剛剛的改動還在畫面上，但還沒存進這台裝置，關掉 app 就會不見；請先到家長區下載備份",
          () => cloud.stopCloud());
        db.control.failSave = false;
        assertEqual("雲端批 3 停止（第 4 步失敗）：回到雲端模式、cloud 鑰匙還在、重新連線",
          [cloud.isOn(), Boolean(ls.getItem(cloud.CLOUD_KEY)), fake.sockets.length > socketsBeforeFail], [true, true, true]);
        sock = welcome(true);
        // 第 4、5 步之間當掉：下次開機還是雲端模式
        cloud.hooks.crashAfterStep4 = true;
        await assertThrows("雲端批 3 停止：模擬第 4、5 步之間當掉", "（測試）第 4、5 步之間當掉", () => cloud.stopCloud());
        assertEqual("雲端批 3 第 4、5 步之間當掉：cloud 鑰匙還在、下次開機還是雲端模式", [Boolean(ls.getItem(cloud.CLOUD_KEY)), start()], [true, true]);
        sock = welcome(true);
        // 成功
        db.reset();
        const savedBeforeStop = coreOf();
        assertEqual("雲端批 3 停止：成功", await cloud.stopCloud(), true);
        const preCloud = db.snapshots.filter((item) => item.preCloud);
        assertEqual("雲端批 3 停止成功：pre-cloud 快照的內容等於停止前本機帳本鑰匙的原文", preCloud.map((item) => item.raw), [keyRaw]);
        assertEqual("雲端批 3 停止成功：用最後收到的雲端帳本 setState（理由「停止雲端記帳」）、回本機模式、三把雲端鑰匙都刪了、整頁重新整理",
          [db.lastReason(), coreOf() === savedBeforeStop, cloud.isOn(), ls.getItem(cloud.CLOUD_KEY), ls.getItem(cloud.DEVICE_KEY), ls.getItem(cloud.CACHE_KEY), reloads > 0],
          ["停止雲端記帳", true, false, null, null, null, true]);
        assertEqual("雲端批 3 停止成功：盡力撤銷自己（DELETE /v1/devices/self 帶 token）",
          http.filter((call) => call.method === "DELETE" && call.url === "http://cloud.test/v1/devices/self").map((call) => [call.headers.Authorization, JSON.parse(call.body).familyId]),
          [[`Bearer ${"a1".repeat(32)}`, FAMILY]]);
        assertEqual("雲端批 3 停止之後：寫入照本機規則（不送 op、存檔）", [cloud.isOn(), (await store.updateSavingsRate({ savingsRate: 30, parentPin: PARENT_PIN })) === store.getState(), db.lastReason()], [false, true, "預先儲蓄比例調整為 30%"]);
        const reloadsLocal = reloads;
        dispatchEvent(new StorageEvent("storage", { key: null }));
        assertEqual("雲端批 3 本機模式：別的分頁把 localStorage 整個清掉（key＝null）不整頁重新整理（照 main 走 reloadFromOtherTab）", reloads, reloadsLocal);
        dispatchEvent(new StorageEvent("storage", { key: cloud.CLOUD_KEY }));
        assertEqual("雲端批 3 本機模式：別的分頁開啟或加入了雲端記帳（cloud 鑰匙）→ 整頁重新整理", reloads, reloadsLocal + 1);

        // ---- fatal gone／auth：自動改回本機（不用操作碼）；upgrade_required：不重連、寫入丟更新的話 ----
        for (const code of ["gone", "auth"]) {
          start();
          sock = welcome(true);
          db.reset();
          sock.receive({ t: "fatal", code, message: "x" });
          await waitFor(() => !cloud.isOn());
          assertEqual(`雲端批 3 fatal ${code}：自動改回本機、鑰匙刪掉、帳本留著（存成本機帳本）、不撤銷自己`,
            [cloud.isOn(), ls.getItem(cloud.CLOUD_KEY), db.lastReason(), http.filter((call) => call.method === "DELETE").length], [false, null, "停止雲端記帳", 0]);
        }
        start();
        sock = welcome(true);
        const socketsBeforeUpgrade = fake.sockets.length;
        sock.receive({ t: "fatal", code: "upgrade_required", message: "x" });
        await wait(40);
        await assertThrows("雲端批 3 fatal upgrade_required：寫入丟「app 有新版本，請按更新再記帳」", "app 有新版本，請按更新再記帳",
          () => store.addTransaction({ profileId: kidAId, kind: "allowance", amount: 5, operationId: "selftest-c3-upgrade" }));
        assertEqual("雲端批 3 fatal upgrade_required：不重連、狀態列寫要更新", [fake.sockets.length, cloud.statusInfo().key], [socketsBeforeUpgrade, "upgrade_required"]);
        {
          const shellUpgrade = String(common.appShell({ page: "home", title: "測試", ctx: {} }));
          const bar = /<button[^>]*data-cloud-update[^>]*>/.exec(shellUpgrade);
          assertEqual("雲端批 4 upgrade_required：statusInfo.update、狀態列附一顆沒隱藏的「更新」鈕（在 data-cloud-status 外面，換字不會洗掉它）",
            [cloud.statusInfo().update, Boolean(bar), bar ? / hidden/.test(bar[0]) : null, /data-cloud-status[^>]*>[^<]*<\/p><button/.test(shellUpgrade)], [true, true, false, true]);
        }

        // ---- 剛用配對碼加入（沒有快取）：先空著，welcome 帶整份帳本來；hello 不帶 since ----
        start({ cache: false });
        assertEqual("雲端批 3 沒有快取：帳本先是空的", store.getState(), null);
        fake.last().open();
        assertEqual("雲端批 3 沒有快取：hello 不帶 since", "since" in fake.last().messages()[0], false);
        welcome(true);
        assertEqual("雲端批 3 沒有快取：welcome 帶來整份帳本", coreOf(), core(server.ledger));

        // ======== 批 4 ========
        // ---- 心跳：前景每 heartbeatMs 送一次 "ping"；有 pong 就留著，5 秒（這裡縮成 40 ms）沒 pong 就斷線重連；背景不送 ----
        {
          let visible = true;
          start();
          cloud.configure({ heartbeatMs: 25, pingTimeoutMs: 80, isVisible: () => visible });
          const hb = welcome(true);
          const pings = (socket) => socket.sent.filter((text) => text === "ping").length;
          const pinged = await waitFor(() => pings(hb) >= 1, 500);
          hb.receive("pong");
          await wait(30);
          assertEqual("雲端批 4 心跳：連上後前景會送 ping；回了 pong 就不斷線", [pinged, fake.sockets.length, cloud._stateForTest().hasSocket, cloud.statusInfo().key], [true, 1, true, "ready"]);
          // 之後不回 pong：80 ms 後主動斷線、開新的一條
          const socketsBefore = fake.sockets.length;
          const redialed = await waitFor(() => fake.sockets.length > socketsBefore, 1500);
          assertEqual("雲端批 4 心跳：ping 沒回（Wi‑Fi 連著卻上不了網）→ 主動斷線（4000）、開新連線，狀態不再是已連線",
            [redialed, hb.closeCode, cloud.statusInfo().key !== "ready"], [true, 4000, true]);
          // 背景：連上之後不送 ping
          visible = false;
          const bg = fake.last();
          bg.open();
          bg.receive({ t: "welcome", rev: server.rev, proto: 1, serverNow: new Date().toISOString() });
          await wait(120);
          assertEqual("雲端批 4 心跳：背景（document.hidden）時不送 ping、連線照留", [pings(bg), cloud._stateForTest().hasSocket, cloud.statusInfo().key], [0, true, "ready"]);
          visible = true;
          const fg = await waitFor(() => pings(bg) >= 1, 500);
          assertEqual("雲端批 4 心跳：回到前景後照常送", fg, true);
          bg.receive("pong");
        }

        // ---- 最後一次連上雲端的時間（備份提醒用）：連著＝現在；斷線後＝收到 welcome 那一刻（存在另一把鑰匙，不碰 cloud 鑰匙）；停止時刪掉 ----
        {
          start();
          const seenSock = welcome(true);
          const seenAt = ls.getItem(cloud.SEEN_KEY);
          const nowIso = cloud.lastConnectedAt();
          seenSock.serverClose(1006);
          await wait(5);
          assertEqual("雲端批 4 lastConnectedAt：welcome 時記下、斷線後回記下的那一刻、cloud 鑰匙沒被改寫",
            [Boolean(seenAt) && Math.abs(Date.parse(seenAt) - Date.now()) < 5000, Math.abs(Date.parse(nowIso) - Date.now()) < 5000, cloud.lastConnectedAt(), JSON.parse(ls.getItem(cloud.CLOUD_KEY)).familyId],
            [true, true, seenAt, FAMILY]);
          const now = new Date("2026-12-20T04:00:00Z");
          const backupStatusModuleForCloud = await import("../js/backup-status.js");
          assertEqual("雲端批 4 cloudRecentlyConnected：今天、7 天前算最近；8 天前、沒有紀錄不算",
            [backupStatusModuleForCloud.cloudRecentlyConnected("2026-12-20T01:00:00Z", now), backupStatusModuleForCloud.cloudRecentlyConnected("2026-12-13T01:00:00Z", now),
              backupStatusModuleForCloud.cloudRecentlyConnected("2026-12-12T01:00:00Z", now), backupStatusModuleForCloud.cloudRecentlyConnected(null, now)], [true, true, false, false]);
          {
            const q = (at, acts = 1) => backupStatusModuleForCloud.cloudBackupReminder({ activities: Array.from({ length: acts }, () => ({})), meta: { lastFileBackupAt: at } }, now);
            assertEqual("v45 雲端每三個月提醒手動備份：沒紀錄不提醒、沒備份過提醒、89 天不提醒、90 天提醒並寫天數",
              [q(null, 0), Boolean(q(null)), q("2026-09-22T01:00:00Z"), (q("2026-09-21T01:00:00Z") || {}).text],
              [null, true, null, "該手動備份了（上次 90 天前）"]);
          }
          start();
          welcome(true);
          await cloud.stopCloud({ auto: true });
          assertEqual("雲端批 4 停止雲端記帳：最後連線時間那把鑰匙一起刪", [ls.getItem(cloud.SEEN_KEY), cloud.lastConnectedAt()], [null, null]);
        }

        // ---- 異常：雲端說已刪除、自動改回本機時快照存不進去 → stuck（家長區給「改回本機帳本」），那句話不自相矛盾 ----
        {
          start();
          const stuckSock = welcome(true);
          ls.setItem("money-island.v1", "{\"開雲端前\":\"原文\"}");
          db.control.failSnapshot = true;
          stuckSock.receive({ t: "fatal", code: "gone", message: "x" });
          await waitFor(() => Boolean(cloud.statusInfo() && cloud.statusInfo().stuck), 1000);
          db.control.failSnapshot = false;
          const stuckInfo = cloud.statusInfo();
          assertEqual("雲端批 4 stuck：還是雲端模式、statusInfo.stuck、文字講「已經被刪除；這台還沒改回本機帳本」，不講「這台改回只存在這台裝置的帳本」",
            [cloud.isOn(), Boolean(stuckInfo && stuckInfo.stuck), stuckInfo && stuckInfo.text.startsWith("雲端記帳已經被刪除；這台還沒改回本機帳本："), stuckInfo && stuckInfo.text.includes("這台改回只存在")],
            [true, true, true, false]);
          await cloud.stopCloud({ auto: true });
          assertEqual("雲端批 4 stuck 之後按「改回本機帳本」（快照存得進去了）：改回本機", cloud.isOn(), false);
        }

        // ---- 儲存狀態文字（家長區「資料與備份」的膠囊）：雲端模式跟頁首那一行同一個狀態 ----
        {
          const texts = ["ready", "saved", "sending", "connecting", "offline", "waiting"].map((key) => common.cloudBackupStatusText({ key, text: "x", tone: "success" }));
          assertEqual("雲端批 4 cloudBackupStatusText：已連線／剛存好「已存到雲端」、送出中、連線中、離線「沒有網路，只能看」、重試中",
            texts, ["已存到雲端", "已存到雲端", "送出中…", "正在連上雲端…", "沒有網路，只能看", "還沒收到雲端回應，正在重試"]);
          start();
          common.setCloudLedgerProvider(() => cloud.statusInfo());
          const connectingText = common.backupStatusText(store.getState());
          welcome(true);
          assertEqual("雲端批 4 backupStatusText 雲端模式：沒連上時「正在連上雲端…」、連上後「已存到雲端」、不是紅膠囊",
            [connectingText, common.backupStatusText(store.getState()), common.backupHealthFailed(store.getState())], ["正在連上雲端…", "已存到雲端", false]);
          fake.last().receive({ t: "fatal", code: "upgrade_required", message: "x" });
          await wait(5);
          assertEqual("雲端批 4 backupStatusText 雲端模式：版本太舊照頁首那句、紅膠囊", [common.backupStatusText(store.getState()), common.backupHealthFailed(store.getState())], ["app 有新版本，請按更新再記帳", true]);
          common.setCloudLedgerProvider(null);
          assertEqual("雲端批 4 本機模式（沒掛雲端狀態）：不算雲端記帳、儲存狀態照舊（不是「已存到雲端」）",
            [common.isCloudLedger(), common.backupStatusText(store.getState()) === "已存到雲端"], [false, false]);
        }

        // ---- applyCloudHold 的空窗：endBusy／settleAfterBusy 還原、彈窗開啟、錯誤提示之後，不可寫時要再停用 ----
        {
          let held = true;
          common.setCloudLedgerProvider(() => ({ key: held ? "offline" : "ready", text: "", held, offline: held, tone: held ? "waiting" : "success" }));
          const page = document.createElement("div");
          page.innerHTML = `<button data-writes id="b4-busy">記一筆</button><button id="b4-plain">不寫帳本</button>`;
          document.body.append(page);
          const busyButton = page.querySelector("#b4-busy");
          busyButton.disabled = true;
          common.markBusy(busyButton);
          common.settleAfterBusy(busyButton, false);     // 頁面還原成「按下前可按」
          assertEqual("雲端批 4 settleAfterBusy 之後：雲端不可寫，data-writes 那顆再停用並標 cloudHeld；一般鈕不動",
            [busyButton.disabled, busyButton.dataset.cloudHeld, page.querySelector("#b4-plain").disabled], [true, "1", false]);
          busyButton.disabled = false;
          delete busyButton.dataset.cloudHeld;
          common.showStatus("測試的錯誤", "error");
          await Promise.resolve();
          await Promise.resolve();
          assertEqual("雲端批 4 錯誤提示之後（catch 把按鈕還原了）：這一輪跑完再停用", busyButton.disabled, true);
          const modalRoot = document.createElement("div");
          modalRoot.id = "modal-root";
          document.body.append(modalRoot);
          try {
            const dialog = common.openModal(`<form data-writes><button id="b4-modal-submit">送出</button><button type="button" id="b4-modal-cancel">取消</button></form><button data-writes id="b4-modal-write">記</button>`);
            assertEqual("雲端批 4 openModal：彈窗裡的 data-writes 與表單送出鈕一開就停用，取消鈕不動",
              [dialog.querySelector("#b4-modal-submit").disabled, dialog.querySelector("#b4-modal-write").disabled, dialog.querySelector("#b4-modal-cancel").disabled], [true, true, false]);
            common.closeModal();
            held = false;
            const dialog2 = common.openModal(`<button data-writes id="b4-modal-write2">記</button>`);
            assertEqual("雲端批 4 openModal：可寫時照常可按", dialog2.querySelector("#b4-modal-write2").disabled, false);
            common.closeModal();
            // 本機模式：完全不碰（provider 沒回東西）
            common.setCloudLedgerProvider(null);
            busyButton.disabled = true;
            common.markBusy(busyButton);
            common.settleAfterBusy(busyButton, false);
            assertEqual("雲端批 4 本機模式：settleAfterBusy 照舊還原成可按", busyButton.disabled, false);
          } finally {
            common.closeModal();
            modalRoot.remove();
            page.remove();
          }
        }

        // ======== 部署前驗收（v26） ========
        // ---- F1：握手卡在黑洞（TCP 接了、資料丟了、不關）：開連線 8 秒（這裡 60 ms）還沒 welcome 就丟掉、照退讓重連 ----
        {
          start({ env: { helloTimeoutMs: 60 } });
          const stuck = fake.last();                       // 連 onopen 都沒有（101 回不來）
          const redialed = await waitFor(() => fake.sockets.length > 1, 1500);
          assertEqual("F1 握手逾時：開了連線 60 ms（正式 8 秒）沒有 welcome → 主動斷線（4000）並重連", [redialed, stuck.closeCode], [true, 4000]);
          const opened = fake.last();
          opened.open();                                   // 101 回來了、hello 也送了，welcome 不來
          const redialed2 = await waitFor(() => fake.sockets.length > 2, 1500);
          assertEqual("F1 握手逾時：hello 送出後 welcome 不來也一樣", [redialed2, opened.closeCode], [true, 4000]);
          const good = fake.last();
          good.open();
          good.receive({ t: "welcome", rev: server.rev, proto: 1, serverNow: new Date().toISOString() });
          await wait(150);
          assertEqual("F1 收到 welcome 之後，逾時不會把它斷掉", [good.closeCode, fake.sockets.length, cloud.statusInfo().key], [null, 3, "ready"]);
        }
        // ---- F1：online 事件、回到前景時，手上那條還沒驗證（握手卡住）就直接丟掉、立刻開新的（不等退讓、不等 8 秒） ----
        {
          start({ env: { helloTimeoutMs: 60000, backoffMs: [60000] } });
          const first = fake.last();
          dispatchEvent(new Event("online"));
          assertEqual("F1 online 事件：未驗證的連線 → 立刻丟掉（4000）、立刻開新的一條", [first.closeCode, fake.sockets.length], [4000, 2]);
          const second = fake.last();
          second.open();
          document.dispatchEvent(new Event("visibilitychange"));
          assertEqual("F1 回到前景（visibilitychange、document.hidden＝false）：未驗證的連線一樣丟掉重開", [document.hidden, second.closeCode, fake.sockets.length], [false, 4000, 3]);
          const third = fake.last();
          third.open();
          third.receive({ t: "welcome", rev: server.rev, proto: 1, serverNow: new Date().toISOString() });
          dispatchEvent(new Event("online"));
          assertEqual("F1 已經連上（welcome 過）時的 online 事件：不動那條連線", [third.closeCode, fake.sockets.length, cloud.statusInfo().key], [null, 3, "ready"]);
        }
        // ---- F2：雲端停用期間頁面自己把送出鈕停用（金額改 0）：不留 data-cloud-held，恢復連線時不打開；頁面要可按的照舊恢復時打開 ----
        {
          let heldF2 = true;
          common.setCloudLedgerProvider(() => ({ key: heldF2 ? "offline" : "ready", text: "", held: heldF2, offline: heldF2, tone: heldF2 ? "waiting" : "success" }));
          const box = document.createElement("div");
          box.innerHTML = `<form data-writes><button id="f2-submit">送出</button></form>`;
          const submit = box.querySelector("#f2-submit");
          common.setPageDisabled(submit, false);      // 金額 50：頁面要可按
          common.reapplyCloudHold(box);
          const whileHeld = [submit.disabled, submit.dataset.cloudHeld ?? null];
          common.setPageDisabled(submit, true);       // 離線時金額改 0
          common.reapplyCloudHold(box);
          const afterZero = [submit.disabled, submit.dataset.cloudHeld ?? null];
          heldF2 = false;
          common.applyCloudHold(box);                 // 恢復連線（app.js 狀態一變就對整份文件套一次）
          assertEqual("F2 雲端停用中頁面要可按 → 雲端停用並標記；金額改 0 → 頁面自己停用、不留標記；恢復連線 → 維持停用",
            [whileHeld, afterZero, submit.disabled], [[true, "1"], [true, null], true]);
          heldF2 = true;
          common.applyCloudHold(box);
          common.setPageDisabled(submit, false);      // 離線時金額從 0 改回 50
          common.reapplyCloudHold(box);
          heldF2 = false;
          common.applyCloudHold(box);
          assertEqual("F2 離線時改成可送的金額 → 恢復連線後打開", [submit.disabled, submit.dataset.cloudHeld ?? null], [false, null]);
          common.setCloudLedgerProvider(null);
        }
        // ---- F5：有一筆在送出中時「停止雲端記帳」停用、旁邊寫「還有一筆正在送出，等它完成再停止」；送完恢復 ----
        {
          start();
          const cloudCard = await import("../js/ui/cloud-card.js");
          cloud.onStatus(cloudCard.onCloudStatus);     // start() 清掉了所有狀態監聽，掛回卡片那一支
          const f5Sock = welcome(true);
          const holder = document.createElement("div");
          holder.innerHTML = String(cloudCard.parentCardMarkup());
          document.body.append(holder);
          try {
            const stopBtn = () => holder.querySelector('[data-cloud="stop"]');
            const note = () => holder.querySelector("[data-cloud-stop-pending]");
            const idle = [stopBtn().disabled, note().hidden, cloud.hasPending()];
            const before = f5Sock.ops().length;
            const pendingF5 = store.addTransaction({ profileId: kidAId, kind: "allowance", amount: 13, operationId: "selftest-f5" });
            await waitFor(() => f5Sock.ops().length > before);
            const sending = [stopBtn().disabled, note().hidden, note().textContent, cloud.hasPending()];
            const redrawn = document.createElement("div");
            redrawn.innerHTML = String(cloudCard.parentCardMarkup());      // 送出中整頁重繪：一畫出來就是停用
            const redrawnState = [redrawn.querySelector('[data-cloud="stop"]').disabled, redrawn.querySelector("[data-cloud-stop-pending]").hidden];
            answer(f5Sock, f5Sock.ops()[before]);
            await within(pendingF5, "F5 送完");
            const done = [stopBtn().disabled, note().hidden, cloud.hasPending()];
            assertEqual("F5 停止鈕：平常可按、那句藏著；送出中停用並寫那句（重繪也一樣）；送完恢復",
              [idle, sending, redrawnState, done],
              [[false, true, false], [true, false, "還有一筆正在送出，等它完成再停止", true], [true, false], [false, true, false]]);
          } finally {
            holder.remove();
          }
        }
        // ---- F7：雲端說已刪除、自動改回本機時快照一直存不進去（IndexedDB 壞了）：下載備份檔之後才給「不存快照，直接改回本機」；
        //      按下去照 5.3 的順序改回，只略過存 pre-cloud 快照那一步 ----
        {
          start();
          const f7Sock = welcome(true);
          ls.setItem("money-island.v1", "{\"開雲端前\":\"F7 原文\"}");
          db.reset();
          db.control.failSnapshot = true;
          try {
            f7Sock.receive({ t: "fatal", code: "gone", message: "x" });
            await waitFor(() => Boolean(cloud.statusInfo() && cloud.statusInfo().stuck), 1000);
            const cloudCard = await import("../js/ui/cloud-card.js");
            const offered = () => [cloud.forceRevertOffered(), String(cloudCard.parentCardMarkup()).includes('data-cloud="force-revert"')];
            const beforeBackup = offered();
            await assertThrows("F7 還沒下載備份檔：不准不存快照直接改回", "要先下載一份備份檔，才能不存快照直接改回本機", () => cloud.stopCloud({ auto: true, skipSnapshot: true }));
            await assertThrows("F7 一般的「改回本機帳本」照樣因為快照存不進去失敗", cloud.STOP_SNAPSHOT_FAILED, () => cloud.stopCloud({ auto: true }));
            backup.recordFileBackup(new Date().toISOString());
            const afterBackup = offered();
            const lastCore = coreOf();
            const snapsBefore = db.snapshots.length;
            try { sessionStorage.removeItem("money-island.cloud.notice"); } catch (e) {}
            const done = await cloud.stopCloud({ auto: true, skipSnapshot: true, notice: cloud.FORCE_REVERT_NOTICE });
            assertEqual("F7 下載備份檔之後才出現那顆鈕；按下去快照照樣存不進去也改回本機（cloud 鑰匙刪了、用最後收到的雲端帳本 setState、沒有多存快照、講不存快照的那句）",
              [beforeBackup, afterBackup, done, cloud.isOn(), ls.getItem(cloud.CLOUD_KEY), db.lastReason(), coreOf() === lastCore, db.snapshots.length - snapsBefore, cloud.takeNotice()],
              [[false, false], [true, true], true, false, null, "停止雲端記帳", true, 0, cloud.FORCE_REVERT_NOTICE]);
          } finally {
            db.control.failSnapshot = false;
          }
        }
        // ---- F8：自己按「刪除雲端資料」，雲端的 fatal gone 比 HTTP 回應先到：重新整理後講自己的那句；別台刪的照舊講「可能是另一台裝置按的」 ----
        {
          start();
          const f8Sock = welcome(true);
          db.reset();
          cloud.configure({
            fetch: async (url, init) => {
              http.push({ url, method: init.method, body: init.body, headers: init.headers });
              if (init.method === "DELETE" && /\/v1\/families\/[^/]+$/.test(url)) { f8Sock.receive({ t: "fatal", code: "gone", message: "x" }); await wait(30); }
              return jsonResponse(200, { deleted: true });
            },
          });
          try { sessionStorage.removeItem("money-island.cloud.notice"); } catch (e) {}
          await cloud.deleteCloud();
          await waitFor(() => !cloud.isOn(), 1000);
          const mine = cloud.takeNotice();
          start();
          const otherSock = welcome(true);
          db.reset();
          otherSock.receive({ t: "fatal", code: "gone", message: "x" });
          await waitFor(() => !cloud.isOn(), 1000);
          assertEqual("F8 自己按刪除（gone 先到）講自己的那句；別台按的講「可能是另一台裝置按的」", [mine, cloud.takeNotice()], [cloud.DELETED_NOTICE, cloud.GONE_NOTICE]);
        }
      } finally {
        cloud._resetForTest();
        cloud.configure({ reload: () => {} });
        common.setCloudLedgerProvider(null);
        for (const key of [cloud.CLOUD_KEY, cloud.CACHE_KEY, cloud.DEVICE_KEY, "money-island.v1"]) ls.removeItem(key);
        pin.lock();
        db.reset();
      }
    });

    // ================= v31 孩子裝置（2026-12-12 作者拍板）=================
    await section("v31 孩子裝置：畫面、家長區說明頁、wrapper 擋下、角色以 welcome 為準、配對碼角色、加入不設操作碼", async () => {
      const ls = globalThis.localStorage;
      const SECURITY = "money-island.v1.security";
      const cloudCard = await import("../js/ui/cloud-card.js");
      const childDevice = await import("../js/child-device.js");
      const homeModule = await import("../js/ui/home.js");
      const growthModule = await import("../js/ui/growth.js");
      const historyModule = await import("../js/ui/history.js");
      const moreModule = await import("../js/ui/more.js");
      const CHILD = childDevice.CHILD_DEVICE_TEXT;
      const FAMILY = "c1".repeat(16);
      const DEVICE = "c2".repeat(16);
      const waitFor = async (check, ms = 3000) => {
        const started = Date.now();
        while (Date.now() - started < ms) { if (check()) return true; await wait(5); }
        return false;
      };
      ls.removeItem(SECURITY);
      pin.lock();
      await pin.setup(PARENT_PIN);
      db.reset();
      // 三個孩子；阿甲有錢、一個進行中＋一個排隊的短期夢想、接了一個專案、有紀錄（編輯／刪除鈕在家長裝置解鎖時會出現）
      store.hydrate(freshState({ familyName: "孩子裝置測試家", kidNames: ["阿甲", "阿乙", "阿丙"], savingsRate: 30 }));
      const kA = kidNamed("阿甲").id;
      await store.addTransaction({ profileId: kA, kind: "allowance", amount: 1000, operationId: "selftest-child-allow" });
      await store.updateDreamJar({ profileId: kA, action: "create", title: "腳踏車", kind: "short", targetAmount: 500 });
      await store.updateDreamJar({ profileId: kA, action: "create", title: "樂高", kind: "short", targetAmount: 300 });
      await store.updateFamilyProject({ action: "claim", projectId: "project-toys", profileId: kA });
      const serverLedger = ledgerOps.stripDeviceFields(clone(store.getState()));
      let fake = null;
      let reloads = 0;
      let http = [];
      const defaultFetch = async (url, init) => { http.push({ url, method: init.method, body: init.body }); return jsonResponse(200, {}); };
      const start = (conf, fetchImpl = defaultFetch) => {
        cloud._resetForTest();
        fake = createFakeSocketFactory();
        reloads = 0;
        http = [];
        cloud.configure({ createSocket: fake.create, reload: () => { reloads += 1; }, backoffMs: [5], jitter: 0, offlineDelayMs: 30, ackTimeoutMs: 300,
          snapshotDelayMs: 60000, savedFlashMs: 5, localHost: () => false, fetch: fetchImpl });
        ls.setItem(cloud.CLOUD_KEY, JSON.stringify({ familyId: FAMILY, deviceId: DEVICE, token: "c3".repeat(32), base: "http://cloud.test", ...conf }));
        ls.setItem(cloud.CACHE_KEY, JSON.stringify({ familyId: FAMILY, rev: 3, ledger: serverLedger }));
        return cloud.boot();
      };
      const welcome = (extra = {}) => {
        const sock = fake.last();
        sock.open();
        sock.receive({ t: "welcome", rev: 3, proto: 1, serverNow: new Date().toISOString(), ...extra });
        return sock;
      };
      const storedRole = () => (JSON.parse(ls.getItem(cloud.CLOUD_KEY) || "{}").role ?? null);
      // 孩子裝置上不該出現的：家長區入口（連結、鎖頭）、操作碼欄、記零用錢／花費、紀錄的編輯刪除、夢想的編輯開始完成刪除
      const FORBIDDEN = ['a[href^="#/parent"]', '[data-action="open-lock"]', ".lock-btn", "[data-pin-input]", '[data-action="open-allowance"]', '[data-action="open-spend"]',
        '[data-action="edit"]', '[data-action="delete"]', '[data-action="row-menu"]', '[data-action="edit-dream"]', '[data-action="complete-dream"]',
        '[data-action="delete-dream"]', '[data-action="activate-dream"]', '[data-action="edit-completed"]'];
      const forbiddenIn = (host) => FORBIDDEN.filter((selector) => host.querySelector(selector));
      const pages = [["首頁", homeModule], ["成長", growthModule], ["紀錄", historyModule], ["更多", moreModule]];
      try {
        // ---- 對照組：家長裝置（cloud 鑰匙沒有 role）各頁看得到入口、鎖頭、記一筆（證明下面的檢查抓得到） ----
        start({});
        welcome({ role: "parent" });
        common.setCloudLedgerProvider(() => cloud.statusInfo());
        const parentSeen = [];
        for (const [name, mod] of pages) {
          const page = mountPage(mod);
          try { parentSeen.push(`${name}:${forbiddenIn(page.host).length > 0}`); } finally { page.remove(); }
        }
        assertEqual("v31 對照：家長裝置（雲端、ctx 已解鎖）四頁都找得到孩子裝置不該有的東西", parentSeen, ["首頁:true", "成長:true", "紀錄:true", "更多:true"]);
        assertEqual("v31 家長裝置：已連線的狀態行照舊「雲端記帳 · 已連線」", [cloud.isChildDevice(), cloud.statusInfo().text], [false, "雲端記帳 · 已連線"]);

        // ---- 孩子裝置：cloud 鑰匙 role child ----
        start({ role: "child" });
        const sock = welcome({ role: "child" });
        assertEqual("v31 孩子裝置：isChildDevice、已連線的狀態行「雲端記帳 · 孩子裝置」", [cloud.isChildDevice(), cloud.statusInfo().text], [true, "雲端記帳 · 孩子裝置"]);
        const childSeen = [];
        const kept = [];
        for (const [name, mod] of pages) {
          const page = mountPage(mod);   // mountPage 的 ctx 是「已解鎖」：孩子裝置照樣要當成上鎖
          try {
            const found = forbiddenIn(page.host);
            childSeen.push(`${name}:${found.join("|") || "無"}`);
            if (name === "首頁") kept.push(`存錢申請:${Boolean(page.host.querySelector('[data-action="open-save-more"]'))}`, `樹種:${Boolean(page.host.querySelector("[data-garden]"))}`);
            if (name === "成長") kept.push(`新增夢想:${Boolean(page.host.querySelector('[data-action="new-dream"]'))}`, `回顧:${Boolean(page.host.querySelector("form.review-form"))}`);
            if (name === "更多") kept.push(`認領專案:${Boolean(page.host.querySelector('[data-action="claim-project"]'))}`, `回報完成:${Boolean(page.host.querySelector('[data-action="submit-project"]'))}`);
            if (name === "首頁" || name === "成長" || name === "紀錄") kept.push(`${name}姓名列三位:${page.host.querySelectorAll("[data-kid-switcher] [data-choose-profile]").length === 3}`);
          } finally { page.remove(); }
        }
        assertEqual("v31 孩子裝置四頁：沒有家長區入口、鎖頭、操作碼欄、記零用錢／花費、紀錄編輯刪除、夢想編輯開始完成刪除", childSeen, ["首頁:無", "成長:無", "紀錄:無", "更多:無"]);
        assertEqual("v31 孩子裝置四頁：能做的照常在（存錢申請、選樹種、新增夢想、每月回顧、認領與回報專案、三位孩子的姓名列）", kept,
          ["存錢申請:true", "樹種:true", "首頁姓名列三位:true", "新增夢想:true", "回顧:true", "成長姓名列三位:true", "紀錄姓名列三位:true", "認領專案:true", "回報完成:true"]);

        // ---- 家長區路由：說明頁（沒有操作碼欄、不能設定並解鎖） ----
        {
          const page = mountPage(cloudCard.childParentPage);
          try {
            const text = page.host.textContent.replace(/\s+/g, "");
            assertEqual("v31 孩子裝置的家長區說明頁：說明那一句、沒有操作碼欄、沒有表單、沒有「設定並解鎖」、沒有雲端卡片（沒卡住時）",
              [text.includes(cloudCard.CHILD_PARENT_TEXT.replace(/\s+/g, "")), page.host.querySelectorAll("[data-pin-input], form").length, text.includes("設定並解鎖"), Boolean(page.host.querySelector("[data-cloud-root]"))],
              [true, 0, false, false]);
            assertEqual("v31 說明頁那一句", cloudCard.CHILD_PARENT_TEXT, "這台是孩子裝置。記帳、核准、設定要在爸媽的裝置上做。");
          } finally { page.remove(); }
          const appSrc = await (await fetch(new URL("../js/app.js", import.meta.url), { cache: "no-store" })).text();
          assert("v31 app.js：孩子裝置打 #/parent、#/parent/investments 換成說明頁，不載入家長區模組",
            /const PARENT_ROUTES = new Set\(\["#\/parent", "#\/parent\/investments"\]\);/.test(appSrc) && /let mod = cloud\.isChildDevice\(\) && PARENT_ROUTES\.has\(hash\) \? CHILD_PARENT_PAGE : route\.module;/.test(appSrc));
          assert("v31 app.js：孩子裝置不跑自動行情", /async function refreshAutomaticMarketQuotes\(\) \{[\s\S]{0,120}if \(cloud\.isChildDevice\(\)\) return;/.test(appSrc));
        }

        // ---- wrapper 第二道防線：不准的直接丟同一句、不送出（操作碼對、已解鎖也一樣，不會先問操作碼） ----
        await pin.assert(PARENT_PIN);
        const opsBefore = sock.ops().length;
        const blocked = [
          ["記零用錢", () => store.addTransaction({ profileId: kA, kind: "allowance", amount: 10, operationId: "selftest-child-x1" })],
          ["記花費", () => store.addTransaction({ profileId: kA, kind: "spend", amount: 10, label: "糖果", operationId: "selftest-child-x2" })],
          ["核准存錢申請（帶對的操作碼）", () => store.updateSavingsTransfer({ action: "approve", transferId: "x", parentPin: PARENT_PIN })],
          ["發布專案", () => store.updateFamilyProject({ action: "create", title: "洗碗一週", description: "每天晚餐後洗碗盤", reward: 50, parentPin: PARENT_PIN })],
          ["刪除夢想", () => store.updateDreamJar({ profileId: kA, action: "delete", dreamId: "x", parentPin: PARENT_PIN })],
          ["完成夢想", () => store.updateDreamJar({ profileId: kA, action: "complete", dreamId: "x", parentPin: PARENT_PIN })],
          ["改預先儲蓄比例", () => store.updateSavingsRate({ savingsRate: 10, parentPin: PARENT_PIN })],
          ["更新行情（自動）", () => store.refreshTwseClosingPrices({ mode: "auto" })],
          ["換整份帳本", () => cloud.replaceLedger(clone(store.getState()), "孩子想換")],
          ["直接 cloud.send applyQuotes", () => cloud.send("applyQuotes", { holdingIds: [], quotes: [], unavailableSymbols: [] })],
          ["停止雲端記帳（不是自動）", () => cloud.stopCloud()],
        ];
        const outcomes = [];
        for (const [name, run] of blocked) {
          try { await Promise.resolve().then(run); outcomes.push(`${name}:沒有丟錯`); } catch (error) { outcomes.push(error && error.message === CHILD ? "ok" : `${name}:${error && error.message}`); }
        }
        assertEqual("v31 wrapper：孩子裝置呼叫不准的 store／cloud 函式一律丟「這台是孩子裝置，…」", outcomes, blocked.map(() => "ok"));
        assertEqual("v31 wrapper：上面那些一個 op 都沒送出、雲端記帳還開著", [sock.ops().length - opsBefore, cloud.isOn(), cloud.isChildDevice()], [0, true, true]);
        const allowedRun = store.updateSavingsTransfer({ action: "request", profileId: kA, amount: 20, operationId: "selftest-child-save" });
        const sentOk = await waitFor(() => sock.ops().length === opsBefore + 1);
        const sentOp = sock.ops()[opsBefore];
        if (sentOp) sock.receive({ t: "ack", opId: sentOp.opId, ok: true, rev: 3, result: null });
        await allowedRun.catch(() => {});
        assertEqual("v31 wrapper：准的（存錢申請）照常送出", [sentOk, sentOp && sentOp.type, sentOp && sentOp.input.action], [true, "updateSavingsTransfer", "request"]);
        pin.lock();

        // ---- 角色以 welcome 為準 ----
        start({});
        welcome({ role: "child" });
        assertEqual("v31 角色：cloud 鑰匙沒有 role、welcome 說 child → 變成孩子裝置、寫回 cloud 鑰匙", [cloud.isChildDevice(), storedRole()], [true, "child"]);
        start({ role: "child" });
        welcome({});
        assertEqual("v31 角色：welcome 沒帶 role（上一版雲端）→ 保留原本記的 child", [cloud.isChildDevice(), storedRole()], [true, "child"]);
        start({});
        const confBefore = ls.getItem(cloud.CLOUD_KEY);
        welcome({ role: "parent" });
        assertEqual("v31 角色：家長裝置 welcome role parent → cloud 鑰匙一字不動（不寫，別的分頁不會被迫重新整理）", [cloud.isChildDevice(), ls.getItem(cloud.CLOUD_KEY) === confBefore], [false, true]);

        // ---- 配對碼先選角色；新 app 碰到上一版雲端要孩子碼：不交出碼 ----
        start({}, async (url, init) => {
          http.push({ url, method: init.method, body: init.body });
          const body = JSON.parse(init.body || "{}");
          return jsonResponse(201, { code: "246810", expiresAt: new Date(Date.now() + 600000).toISOString(), ttlSeconds: 600, role: body.role || "parent" });
        });
        welcome({ role: "parent" });
        const childCode = await cloud.createPairCode({ role: "child" });
        const parentCode = await cloud.createPairCode();
        assertEqual("v31 配對碼：要孩子碼送 role child、拿到 role child；不給角色＝家長碼",
          [JSON.parse(http[0].body).role, childCode.role, JSON.parse(http[1].body).role, parentCode.role], ["child", "child", "parent", "parent"]);
        cloud.configure({ fetch: async () => jsonResponse(201, { code: "135790", expiresAt: new Date(Date.now() + 600000).toISOString(), ttlSeconds: 600 }) });
        await assertThrows("v31 配對碼：上一版雲端（回應沒有 role）要孩子碼 → 不交出那組碼、講「雲端服務還沒更新」", cloud.CHILD_PAIR_UNSUPPORTED, () => cloud.createPairCode({ role: "child" }));
        assertEqual("v31 配對碼：上一版雲端要家長碼照舊", (await cloud.createPairCode()).code, "135790");
        const card = new DOMParser().parseFromString(String(cloudCard.parentCardMarkup()), "text/html");
        const pairButtons = [...card.querySelectorAll('[data-cloud="pair"]')];
        assertEqual("v31 家長裝置的雲端卡片：「讓另一台加入」先選角色（兩顆，家長裝置在前、孩子裝置的說明照作者文案）",
          [pairButtons.map((button) => button.dataset.role), pairButtons[1] && pairButtons[1].textContent.replace(/\s+/g, "")], [["parent", "child"], "孩子裝置孩子共用的平板：能看、能送出申請，不能記帳"]);

        // ---- 第一次使用頁「用配對碼加入」：孩子碼不設操作碼、直接加入；家長碼才出第二步設操作碼 ----
        // 每次用一個新的 setup.js 模組實例（網址帶查詢字串）：加入成功後正式環境會整頁重新整理，模組裡的 busy、第二步的登記資料不會留到下一次
        let joinRuns = 0;
        const joinRun = async (claimRole, pinValue) => {
          joinRuns += 1;
          const setupModule = await import(`../js/ui/setup.js?v31join=${joinRuns}`);
          cloud._resetForTest();
          ls.removeItem(cloud.CLOUD_KEY);
          ls.removeItem(cloud.CACHE_KEY);
          ls.removeItem(cloud.DEVICE_KEY);
          ls.removeItem(SECURITY);
          pin.lock();
          reloads = 0;
          cloud.configure({ reload: () => { reloads += 1; }, localHost: () => false,
            fetch: async () => jsonResponse(200, { familyId: FAMILY, deviceId: DEVICE, token: "c4".repeat(32), ...(claimRole ? { role: claimRole } : {}) }) });
          const host = document.createElement("div");
          document.body.append(host);
          const ctx = { refresh() { host.innerHTML = String(setupModule.render()); } };
          ctx.refresh();
          setupModule.mount(host, ctx);
          const seenPin = [];
          try {
            host.querySelector('[data-mode="join"]').click();
            seenPin.push(host.querySelectorAll("[data-pin-input]").length);
            host.querySelector('input[name="joinCode"]').value = "123456";
            host.querySelector('form[data-form="join"]').dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
            await waitFor(() => reloads > 0 || host.querySelector("[data-setup-join-pin]"));
            seenPin.push(host.querySelectorAll("[data-pin-input]").length);
            const step2 = Boolean(host.querySelector("[data-setup-join-pin]"));
            const before = { reloads, conf: ls.getItem(cloud.CLOUD_KEY) };
            if (step2 && pinValue) {
              host.querySelector('input[name="joinPin"]').value = pinValue;
              host.querySelector('input[name="joinPinAgain"]').value = pinValue;
              host.querySelector('form[data-form="join-pin"]').dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
              await waitFor(() => reloads > 0);
            }
            return { seenPin, step2, before, reloads, role: storedRole(), pinSet: pin.isConfigured(), notice: cloud.takeNotice() };
          } finally {
            host.remove();
          }
        };
        const kidJoin = await joinRun("child");
        assertEqual("v31 加入（孩子碼）：表單沒有操作碼欄、送出後沒有第二步、直接寫 cloud 鑰匙（role child）並重新整理、這台沒有設操作碼",
          [kidJoin.seenPin, kidJoin.step2, kidJoin.reloads, kidJoin.role, kidJoin.pinSet], [[0, 0], false, 1, "child", false]);
        const parentJoin = await joinRun("parent", "8642");
        assertEqual("v31 加入（家長碼）：送出配對碼後才出第二步「設一組家長操作碼」（兩個操作碼欄），設好之前不寫 cloud 鑰匙",
          [parentJoin.seenPin, parentJoin.step2, parentJoin.before.reloads, parentJoin.before.conf], [[0, 2], true, 0, null]);
        assertEqual("v31 加入（家長碼）：設好操作碼才寫 cloud 鑰匙（role parent）並重新整理", [parentJoin.reloads, parentJoin.role, parentJoin.pinSet], [1, "parent", true]);
        const oldJoin = await joinRun(null, "9753");
        assertEqual("v31 加入（上一版雲端，claim 不回 role）：當家長裝置，照樣先設操作碼", [oldJoin.step2, oldJoin.role, oldJoin.pinSet], [true, "parent", true]);

        // ---- 2026-12 孩子裝置驗收：第二步（家長碼、要設操作碼）按「取消」→ DELETE /v1/devices/self 撤銷剛領到的這台、回第一步並說明 ----
        {
          joinRuns += 1;
          const setupModule = await import(`../js/ui/setup.js?v31join=${joinRuns}`);
          cloud._resetForTest();
          for (const key of [cloud.CLOUD_KEY, cloud.CACHE_KEY, cloud.DEVICE_KEY, SECURITY]) ls.removeItem(key);
          pin.lock();
          reloads = 0;
          const calls = [];
          let failDelete = true;
          cloud.configure({ reload: () => { reloads += 1; }, localHost: () => false, fetch: async (url, init) => {
            calls.push({ url, method: init.method, auth: init.headers.Authorization, body: init.body });
            if (init.method === "DELETE") return failDelete ? jsonResponse(503, { error: "server_error", message: "雲端暫時出了問題，請稍後再試" }) : jsonResponse(200, { revoked: true });
            return jsonResponse(200, { familyId: FAMILY, deviceId: DEVICE, token: "c5".repeat(32), role: "parent" });
          } });
          const host = document.createElement("div");
          document.body.append(host);
          const ctx = { refresh() { host.innerHTML = String(setupModule.render()); } };
          ctx.refresh();
          setupModule.mount(host, ctx);
          try {
            host.querySelector('[data-mode="join"]').click();
            host.querySelector('input[name="joinCode"]').value = "123456";
            host.querySelector('form[data-form="join"]').dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
            await waitFor(() => host.querySelector("[data-setup-join-pin]"));
            const cancelBtn = host.querySelector("[data-setup-join-cancel]");
            assertEqual("取消加入：第二步有「取消」鈕（type=button，不會送出表單）", [Boolean(cancelBtn), cancelBtn && cancelBtn.type, cancelBtn && cancelBtn.textContent.trim()], [true, "button", "取消"]);
            // 撤銷失敗（雲端出錯）：留在第二步、講錯誤、沒寫 cloud 鑰匙
            cancelBtn.click();
            await waitFor(() => host.querySelector("[data-setup-error]"));
            assertEqual("取消加入：撤銷失敗時留在第二步、講錯誤、沒寫 cloud 鑰匙",
              [Boolean(host.querySelector("[data-setup-join-pin]")), (host.querySelector("[data-setup-error] .form-error") || {}).textContent, ls.getItem(cloud.CLOUD_KEY)], [true, "雲端暫時出了問題，請稍後再試", null]);
            failDelete = false;
            host.querySelector("[data-setup-join-cancel]").click();
            await waitFor(() => host.querySelector("[data-setup-join-cancelled]"));
            const del = calls.filter((c) => c.method === "DELETE");
            assertEqual("取消加入：打 DELETE /v1/devices/self（帶剛領到的 token 與 familyId），回第一步、說明「已取消，這組配對碼已經用掉…」、配對碼欄清空",
              [del.length, del[1] && del[1].url, del[1] && del[1].auth, del[1] && JSON.parse(del[1].body).familyId, Boolean(host.querySelector('form[data-form="join"]')), Boolean(host.querySelector("[data-setup-join-pin]")),
                host.querySelector("[data-setup-join-cancelled]").textContent.trim(), host.querySelector('input[name="joinCode"]').value],
              [2, calls[0].url.replace(/\/v1\/pair\/claim$/, "/v1/devices/self"), `Bearer ${"c5".repeat(32)}`, FAMILY, true, false, setupModule.JOIN_CANCELLED_TEXT, ""]);
            assertEqual("取消加入：那句文案", setupModule.JOIN_CANCELLED_TEXT, "已取消，這組配對碼已經用掉，要再加入請重新產生");
            assertEqual("取消加入：沒寫 cloud 鑰匙、沒重新整理、沒設操作碼", [ls.getItem(cloud.CLOUD_KEY), reloads, pin.isConfigured()], [null, 0, false]);
            // 雲端已經不認這台（401）：也算取消好了
            calls.length = 0;
            cloud.configure({ fetch: async (url, init) => { calls.push({ method: init.method }); return init.method === "DELETE" ? jsonResponse(401, { error: "unauthorized", message: "x" }) : jsonResponse(200, { familyId: FAMILY, deviceId: DEVICE, token: "c6".repeat(32), role: "parent" }); } });
            host.querySelector('input[name="joinCode"]').value = "654321";
            host.querySelector('form[data-form="join"]').dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
            await waitFor(() => host.querySelector("[data-setup-join-pin]"));
            assertEqual("取消加入：再送一次配對碼時，上一次的「已取消」說明收起來", Boolean(host.querySelector("[data-setup-join-cancelled]")), false);
            host.querySelector("[data-setup-join-cancel]").click();
            await waitFor(() => host.querySelector("[data-setup-join-cancelled]"));
            assertEqual("取消加入：雲端回 401（已經不認這台）也回第一步", [calls.map((c) => c.method).join(","), Boolean(host.querySelector('form[data-form="join"]'))], ["POST,DELETE", true]);
          } finally {
            host.remove();
          }
        }

        // ---- 2026-12 孩子裝置驗收：孩子裝置被移除（fatal auth）或家庭被刪除（fatal gone）→ 不把雲端帳本留成本機帳本 ----
        {
          const LOCAL = "money-island.v1";
          // opts.conf：cloud 鑰匙多帶的欄位（預設 role child）；opts.welcome：先收 welcome 的 role（null＝還沒收到 welcome 就被 fatal）；
          // opts.fatal：fatal 訊息多帶的欄位（v35 雲端附 role）；opts.seed：先放進快照的 [{ reason, ts, preCloud }]
          const leave = async (code, localRaw, opts = {}) => {
            if (localRaw === null) ls.removeItem(LOCAL); else ls.setItem(LOCAL, localRaw);
            try { sessionStorage.removeItem("money-island.cloud.notice"); } catch (e) {}
            db.reset();
            for (const s of opts.seed || []) await db.takeSnapshot({}, s.reason, { ts: s.ts, preCloud: s.preCloud });
            start(opts.conf || { role: "child" });
            ls.setItem(cloud.DEVICE_KEY, JSON.stringify({ selectedProfileId: kA }));
            ls.setItem(cloud.SEEN_KEY, new Date().toISOString());
            let sockL;
            if (opts.welcome === null) { sockL = fake.last(); sockL.open(); } else sockL = welcome({ role: opts.welcome || "child" });
            const seeded = (opts.seed || []).map((s) => s.reason);
            sockL.receive({ t: "fatal", code, message: "x", ...(opts.fatal || {}) });
            await waitFor(() => reloads > 0, 1000);
            await wait(20);
            return { reloads, on: cloud.isOn(), stuck: Boolean(cloud.statusInfo() && cloud.statusInfo().stuck),
              keys: [cloud.CLOUD_KEY, cloud.CACHE_KEY, cloud.DEVICE_KEY, cloud.SEEN_KEY].map((key) => ls.getItem(key)),
              local: ls.getItem(LOCAL), snaps: db.snapshots.filter((s) => !seeded.includes(s.reason)).length, left: db.snapshots.filter((s) => seeded.includes(s.reason)).map((s) => s.reason),
              saves: db.calls.length, notice: cloud.takeNotice() };
          };
          const removed = await leave("auth", null);
          assertEqual("孩子裝置被家長移除（加入前沒有本機帳本）：回本機模式、四把雲端鑰匙都清掉、本機帳本鑰匙沒寫（重新整理後是第一次使用頁）、不存快照、不卡住",
            [removed.reloads, removed.on, removed.stuck, removed.keys, removed.local, removed.snaps, removed.saves], [1, false, false, [null, null, null, null], null, 0, 0]);
          assertEqual("孩子裝置被移除：重新整理後講一次「這台已經從雲端記帳移除。要再加入，請爸媽給新的配對碼。」", removed.notice, "這台已經從雲端記帳移除。要再加入，請爸媽給新的配對碼。");
          const gone = await leave("gone", null);
          assertEqual("孩子裝置收到 gone（家庭被刪除）：同樣清鑰匙、不寫本機帳本、講同一句", [gone.on, gone.keys, gone.local, gone.saves, gone.notice], [false, [null, null, null, null], null, 0, cloud.CHILD_REMOVED_NOTICE]);
          const own = JSON.stringify({ ...freshState({ familyName: "平板自己的家", kidNames: ["自己的孩子"], savingsRate: 20 }) });
          const kept = await leave("auth", own);
          assertEqual("孩子裝置加入前有自己的本機帳本：被移除後本機帳本鑰匙一字不改（還原的是那一份，不是雲端那份）",
            [kept.on, kept.keys, kept.local === own, kept.saves, kept.snaps], [false, [null, null, null, null], true, 0, 0]);

          // ---- v35：離開時清掉雲端帳本產生的快照（pre-cloud 不清）；有 joinedAt 只清加入之後的，沒有就清全部 pre-cloud 以外的 ----
          const joinedAt = new Date(Date.now() - 3600000).toISOString();
          const seed = [{ reason: "加入前自己的", ts: Date.now() - 7200000 }, { reason: "雲端帳本（加入後）", ts: Date.now() - 60000 },
            { reason: "還原前（加入後）", ts: Date.now() - 30000 }, { reason: "停止雲端記帳前（pre-cloud）", ts: Date.now() - 9000000, preCloud: true }];
          const withJoin = await leave("auth", null, { conf: { role: "child", joinedAt }, seed });
          assertEqual("v35 孩子裝置離開（cloud 鑰匙有 joinedAt）：只清加入之後的快照，加入前自己的與 pre-cloud 留著",
            [withJoin.left.sort(), withJoin.reloads, withJoin.on], [["停止雲端記帳前（pre-cloud）", "加入前自己的"].sort(), 1, false]);
          const legacyJoin = await leave("gone", null, { seed });
          assertEqual("v35 孩子裝置離開（v35 以前加入、沒有 joinedAt，分不出來）：清全部 pre-cloud 以外的", legacyJoin.left, ["停止雲端記帳前（pre-cloud）"]);
          db.reset();
          const brokenDb = await (async () => {
            try { sessionStorage.removeItem("money-island.cloud.notice"); } catch (e) {}
            start({ role: "child" });
            const sockB = welcome({ role: "child" });
            db.control.failDeleteSnapshots = true;
            sockB.receive({ t: "fatal", code: "auth", message: "x" });
            await waitFor(() => reloads > 0, 1000);
            db.control.failDeleteSnapshots = false;
            return [reloads, cloud.isOn(), ls.getItem(cloud.CLOUD_KEY), cloud.takeNotice()];
          })();
          assertEqual("v35 孩子裝置離開時快照刪不掉：照樣離開（重新整理、清 cloud 鑰匙、講那句），不卡住", brokenDb, [1, false, null, cloud.CHILD_REMOVED_NOTICE]);

          // ---- v35：孩子裝置不排快照（收到推送、別台換整份帳本都不存）；家長裝置照舊 ----
          const snapRun = async (role) => {
            db.reset();
            start({ role });
            cloud.configure({ snapshotDelayMs: 10 });
            const sockS = welcome({ role });
            const next = clone(serverLedger);
            sockS.receive({ t: "state", rev: 4, opId: "v35-snap-1", by: "c9".repeat(16), reason: "別台記了一筆", ledger: next });
            sockS.receive({ t: "state", rev: 5, opId: "v35-snap-2", by: "c9".repeat(16), reason: "換整份", replaced: true, ledger: next });
            await wait(80);
            return db.snapshots.map((s) => (s.preRestore ? "還原前" : "一般")).sort();
          };
          assertEqual("v35 快照：孩子裝置收到推送與別台換整份帳本，一份都不存；家長裝置照舊存（還原前＋一般）",
            [await snapRun("child"), await snapRun("parent")], [[], ["一般", "還原前"]]);

          // ---- v35：v30 領走孩子碼、cloud 鑰匙沒有 role（還沒收到 welcome 就被移除）：以 fatal 帶的 role 為準 ----
          const viaFatal = await leave("auth", null, { conf: {}, welcome: null, fatal: { role: "child" } });
          assertEqual("v35 cloud 鑰匙沒有 role、還沒 welcome 就收到 fatal auth（role child）：走孩子裝置的路（不寫本機帳本、講那句）",
            [viaFatal.on, viaFatal.keys, viaFatal.local, viaFatal.saves, viaFatal.notice], [false, [null, null, null, null], null, 0, cloud.CHILD_REMOVED_NOTICE]);
          const noRole = await leave("auth", null, { conf: {}, welcome: null });
          assertEqual("對照：cloud 鑰匙沒有 role、fatal 也沒帶 role：照家長裝置的路（把最後收到的雲端帳本存成本機帳本）",
            [noRole.on, noRole.saves > 0, noRole.notice === cloud.CHILD_REMOVED_NOTICE], [false, true, false]);
          const parentByFatal = await leave("auth", null, { conf: { role: "child" }, welcome: null, fatal: { role: "parent" } });
          assertEqual("v35 cloud 鑰匙記 child、fatal 帶 role parent：以 fatal 為準走家長裝置的路", [parentByFatal.saves > 0, parentByFatal.notice === cloud.CHILD_REMOVED_NOTICE], [true, false]);
          db.reset();
          ls.removeItem(LOCAL);
        }
      } finally {
        cloud._resetForTest();
        cloud.configure({ reload: () => {} });
        common.setCloudLedgerProvider(null);
        for (const key of [cloud.CLOUD_KEY, cloud.CACHE_KEY, cloud.DEVICE_KEY, "money-island.v1"]) ls.removeItem(key);
        try { sessionStorage.removeItem("money-island.cloud.notice"); } catch (e) {}
        ls.removeItem(SECURITY);
        pin.lock();
        await pin.setup(PARENT_PIN);
        pin.lock();
        db.reset();
      }
    });

    await section("雲端批 3：pre-cloud 快照固定留最近 3 份（真的 db.js）", async () => {
      const realDb = await import("../js/db.js?real");
      const base = freshState({ familyName: "快照測試家", kidNames: ["小明"], savingsRate: 30 });
      assertEqual("雲端批 3 pre-cloud：存得進去", await realDb.takeSnapshot(base, "停止雲端記帳前，這台原本的帳本", { preCloud: true, raw: "pre-cloud 原文" }), true);
      for (let i = 0; i < 25; i += 1) await realDb.takeSnapshot(base, `一般快照 ${i}`);
      const list = await realDb.listSnapshots();
      const kept = list.filter((item) => item.kind === realDb.PRE_CLOUD);
      assertEqual("雲端批 3 pre-cloud：之後再存 25 份一般快照，它還在、原文一字不改", kept.map((item) => item.raw), ["pre-cloud 原文"]);
      assertEqual("雲端批 3 pre-cloud：一般快照照樣只留最近 20 份", list.filter((item) => !item.kind).length, 20);
    });

    // ---------- 20. 操作碼鎖定（放最後，會把操作碼鎖住 15 分鐘）----------
    pin.lock();
    assertEqual("操作碼：鎖上後狀態", pin.status(), "locked");
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await assertThrows(`操作碼：第 ${attempt + 1} 次輸錯`, "家長操作碼不正確", () => pin.assert(WRONG_PIN));
    }
    await assertThrows("操作碼：第 5 次輸錯就鎖 15 分鐘", "嘗試次數過多，請 15 分鐘後再試", () => pin.assert(WRONG_PIN));
    await assertThrows("操作碼：鎖定期間連正確的也擋", "嘗試次數過多，請 15 分鐘後再試", () => pin.assert(PARENT_PIN));
    globalThis.localStorage.removeItem("money-island.v1.security");
    pin.lock();
    assertEqual("操作碼：清乾淨後回到未設定", pin.status(), "setup");
    await assertThrows("操作碼：沒設定就要求先設定", "請先設定家長操作碼", () => pin.assert(PARENT_PIN));
  } catch (error) {
    fail += 1;
    report(false, `測試中斷：${error && error.stack ? error.stack : error}`);
  } finally {
    try { gist.disconnect(); } catch (error) {}   // 一定要在換回真的 localStorage 之前斷線，才不會動到真的雲端設定
    fakes.restore();
  }

  report(fail === 0, `PASS ${pass} / FAIL ${fail}`, true);
  return { pass, fail };
}
