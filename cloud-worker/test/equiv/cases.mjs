// D8 跨執行環境等價（design.md 2.4 第 4 項）：同一份基底（base.json）、同一份固定的 ctx，跑每一種 op 的 applyOp，
// 把結果串成一個字串。Node、workerd（wrangler dev）、Chrome 各跑一次，三個字串要逐字相同。
// 這支只吃傳進來的模組（L＝ledger-ops.js、U＝util.js），自己不 import 任何東西，三個環境載入方式不同也能共用。
// 輸入照 docs/dev/selftest.js「雲端批 1」那一段的 cases（:2845–2884）。

export function runCases(L, U, baseText) {
  const FIX_NOW = "2025-03-14T01:02:03.004Z";
  const counter = (prefix) => { let n = 0; return () => `${prefix}-${String(++n).padStart(5, "0")}`; };
  const makeCtx = (now = FIX_NOW) => ({ now, newId: counter("op") });
  const fresh = () => JSON.parse(baseText);
  const base = fresh();
  const A = base.profiles[0].id;
  const B = base.profiles[1].id;
  const h0050 = base.holdings.find((item) => item.symbol === "0050");
  const h00646 = base.holdings.find((item) => item.symbol === "00646");
  const dreamActive = base.dreamJars.find((item) => item.title === "短期夢想一");
  const dreamQueued = base.dreamJars.find((item) => item.title === "短期夢想二");
  // selftest 是在 claim 之前抓的 projects[0]／[1]；排序後索引會變，這裡照狀態找同一個
  const project0 = base.projects.find((item) => item.status === "open");
  const project1 = base.projects.find((item) => item.status === "waiting");
  const harvest2024 = base.harvests[0];
  const purchase00646 = base.purchases.find((item) => item.symbol === "00646");
  const xferB = base.savingsTransfers.find((item) => item.operationId === "eq-xfer-b1");
  const allowanceB = base.activities.find((item) => item.operationId === "eq-allow-b1");
  const completedLong = base.dreamJars.find((item) => item.title === "長期夢想");
  const preset0 = base.investmentPresets[0];
  const bigLedger = fresh();
  bigLedger.meta.selectedProfileId = B;
  bigLedger.latestBackup = { id: "bk-1", reason: "測試", createdAt: "2025-01-01T00:00:00.000Z" };
  bigLedger.savingsRate = 40;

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
    // 業務錯誤與沒有改動
    ["addTransaction", { profileId: B, kind: "spend", amount: 999999 }],
    ["updateFamilyProject", { action: "approve", projectId: project0.id }],
    ["addTransaction", { profileId: A, kind: "allowance", amount: 5000, operationId: "eq-allow-a1" }],
    ["nope", {}],
  ];
  const results = [];
  const record = (label, fn) => {
    try {
      const out = fn();
      results.push({ label, changed: out.changed, reason: out.reason ?? null, result: out.result ?? null, state: out.state });
    } catch (error) {
      results.push({ label, error: String(error && error.message) });
    }
  };
  for (const [type, input] of cases) record(type, () => L.applyOp(fresh(), { type, input }, makeCtx()));
  // removeProfile：先加一位沒有紀錄的孩子再移除
  record("removeProfile", () => {
    const fixture = fresh();
    L.runOp(fixture, { type: "addProfile", input: { name: "暫時的" } }, { now: "2025-02-10T03:00:00.000Z", newId: counter("tmp") });
    return L.applyOp(fixture, { type: "removeProfile", input: { profileId: fixture.profiles.find((item) => item.name === "暫時的").id } }, makeCtx());
  });
  // 台北時間：UTC 2026-12-31 16:30＝台北 2027-01-01
  record("reward@2026-12-31T16:30Z", () => L.applyOp(fresh(), { type: "addTransaction", input: { profileId: A, kind: "reward" } }, makeCtx("2026-12-31T16:30:00.000Z")));
  record("monthly@2026-12-31T16:30Z", () => L.applyOp(fresh(), { type: "monthlyRewards", input: {} }, makeCtx("2026-12-31T16:30:00.000Z")));
  const probe = new Date("2026-12-31T16:30:00Z");
  return JSON.stringify({
    taipeiDate: U.taipeiDate(probe),
    taipeiMonth: U.taipeiMonth(probe),
    taipeiDateBefore: U.taipeiDate(new Date("2026-12-31T15:59:59Z")),
    money: U.money(1234567),
    signedMoney: U.signedMoney(-98765),
    results,
  });
}
