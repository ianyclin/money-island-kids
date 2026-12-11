// 產生 D8 的基底帳本 base.json（全是假資料）。步驟照 docs/dev/selftest.js「雲端批 1」建基底那段（:2792–2838）。
// freshState 的 id 是亂數，所以 base.json 產一次就 commit；三個執行環境都讀同一份檔，跟它怎麼產的無關。
//   node test/equiv/make-base.mjs > test/equiv/base.json
import * as L from "../../../docs/js/ledger-ops.js";
import { freshState } from "../../../docs/js/state.js";

const counter = (prefix) => { let n = 0; return () => `${prefix}-${String(++n).padStart(5, "0")}`; };
const base = freshState({ familyName: "等價測試家", kidNames: ["阿甲", "阿乙"], savingsRate: 30 });
const build = { now: "2025-02-10T03:00:00.000Z", newId: counter("base") };
const step = (type, input) => {
  const out = L.runOp(base, { type, input }, build);
  if (out.changed) L.finalize(base, build.now);
};
const A = base.profiles[0].id;
const B = base.profiles[1].id;
step("addTransaction", { profileId: A, kind: "allowance", amount: 5000, operationId: "eq-allow-a1" });
step("addTransaction", { profileId: B, kind: "allowance", amount: 3000, operationId: "eq-allow-b1" });
step("addInvestmentPurchase", { profileId: A, symbol: "0050", name: "元大台灣 50", category: "ETF", units: 10, totalCost: 1000, purchaseDate: "2025-02-01", operationId: "eq-buy-a1" });
step("addInvestmentPurchase", { profileId: A, symbol: "00646", name: "元大 S&P500", category: "ETF", units: 5, totalCost: 200, purchaseDate: "2025-02-02", operationId: "eq-buy-a2" });
const h0050 = base.holdings.find((item) => item.symbol === "0050");
step("updateHoldingMarketValue", { holdingId: h0050.id, marketValue: 30000 });
step("updateDreamJar", { profileId: A, action: "create", title: "短期夢想一", kind: "short", targetAmount: 300 });
step("updateDreamJar", { profileId: A, action: "create", title: "短期夢想二", kind: "short", targetAmount: 400 });
step("updateDreamJar", { profileId: B, action: "create", title: "長期夢想", kind: "long", targetAmount: 9000 });
const dreamActive = base.dreamJars.find((item) => item.title === "短期夢想一");
step("recordAnnualHarvest", { profileId: A, holdingId: h0050.id, soldUnits: 1, netProceeds: 100, saleDate: "2024-02-05", destinationDreamId: dreamActive.id });
step("updateSavingsTransfer", { action: "request", profileId: B, amount: 50, operationId: "eq-xfer-b1" });
step("updateSavingsTransfer", { action: "request", profileId: A, amount: 30, operationId: "eq-xfer-a1" });
const xferA = base.savingsTransfers.find((item) => item.operationId === "eq-xfer-a1");
step("updateSavingsTransfer", { action: "approve", transferId: xferA.id });
const project1 = base.projects[1];
step("updateFamilyProject", { action: "claim", projectId: project1.id, profileId: B });
step("updateFamilyProject", { action: "submit", projectId: project1.id, profileId: B });
step("updateDreamJar", { profileId: B, action: "complete", dreamId: base.dreamJars.find((item) => item.title === "長期夢想").id });
step("saveMonthlyReflection", { profileId: A, month: "2025-02", proudText: "有存錢", changeText: "", planText: "" });
process.stdout.write(`${JSON.stringify(base, null, 1)}\n`);
