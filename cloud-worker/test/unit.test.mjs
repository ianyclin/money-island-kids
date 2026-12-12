// core.js 的單元測試（Node 直接跑，不用 wrangler）：node test/unit.test.mjs
import { check, finish, fitLedger, initialBytes, storedBytes, testLedger } from "./lib.mjs";
import {
  DEVICE_OP_TYPES, JsonTooDeep, MAX_JSON_DEPTH, MAX_LEDGER_BYTES, MAX_RESULT_BYTES, OP_LIMITS, TEXT, avatarOk, capResult, computeOp, opRateCheck, prepareInitialLedger, safeJsonParse,
  secondsToTaipeiMidnight, stripDeviceFieldsInPlace, utf8Over, childMayRun,
} from "../src/core.js";
import { OP_TYPES, needsParentPin, stripDeviceFields } from "../../docs/js/ledger-ops.js";
import { planMonthlySavingsRewards, rewardOperationId } from "../../docs/js/state.js";

const ctx = () => { let n = 0; return { now: "2025-03-14T01:02:03.004Z", newId: () => `unit-id-${String((n += 1)).padStart(4, "0")}` }; };
const BACKUP = { id: "bk-1", reason: "測試", createdAt: "2025-01-01T00:00:00.000Z" };

// 頭像
for (const [value, ok] of [["🐯", true], ["🙂", true], ["👨‍👩‍👧", true], ["data:image/jpeg;base64,AAAA", true], ["data:image/webp;base64,AAAA", true],
  ["data:image/gif;base64,AAAA", false], ["data:image/jpeg;base64,AA AA", false], ["https://x.example/a.png", false], ["/api/profile-photo?profileId=1", false],
  ["小", false], ["A", false], ["", false], [null, false], ["🐯<script>", false], ["data:image/png;base64," + "A".repeat(199978), true],
  ["data:image/png;base64," + "A".repeat(199979), false]]) {
  check(`avatarOk(${String(value).slice(0, 30)}${value && value.length > 30 ? `…(${value.length})` : ""}) = ${ok}`, avatarOk(value) === ok);
}

// 裝置可以送的 op
check("裝置可以送的 op＝OP_TYPES 去掉 monthlyRewards", [...DEVICE_OP_TYPES].sort().join() === OP_TYPES.filter((t) => t !== "monthlyRewards").sort().join());

// 裝置欄位
{
  const l = testLedger();
  l.meta.rev = 9; l.meta.lastFileBackupAt = "2025-01-01T00:00:00.000Z"; l.latestBackup = BACKUP; l.backupHealth = { status: "ok" };
  check("stripDeviceFieldsInPlace 跟 ledger-ops.js stripDeviceFields 結果相同", JSON.stringify(stripDeviceFieldsInPlace(structuredClone(l))) === JSON.stringify(stripDeviceFields(l)));
}

// computeOp
{
  const l = stripDeviceFieldsInPlace(testLedger());
  const pid = l.profiles[0].id;
  const okOut = computeOp(l, { type: "addTransaction", input: { profileId: pid, kind: "allowance", amount: 100, operationId: "unit-allow-1" } }, ctx());
  check("computeOp 成功：changed、text＝ledger 的 JSON、不帶 meta.updatedAt", okOut.ok && okOut.changed && okOut.text === JSON.stringify(okOut.ledger) && !("updatedAt" in okOut.ledger.meta));
  check("computeOp 不動傳進去的帳本", l.activities.length + 1 === okOut.ledger.activities.length);
  const same = computeOp(okOut.ledger, { type: "addTransaction", input: { profileId: pid, kind: "allowance", amount: 100, operationId: "unit-allow-1" } }, ctx());
  check("computeOp 沒改到：changed false", same.ok && same.changed === false);
  const biz = computeOp(l, { type: "addTransaction", input: { profileId: pid, kind: "spend", amount: 999 } }, ctx());
  check("computeOp 業務錯誤：原文中文", biz.ok === false && biz.error === "可花零用錢不夠喔");
  const typeErr = computeOp(l, { type: "applyQuotes", input: { profileId: pid, quotes: 5 } }, ctx());
  check("computeOp TypeError：固定「送出的資料格式不對」", typeErr.ok === false && typeErr.error === TEXT.badInput, JSON.stringify(typeErr));
  check("computeOp 裝置送 monthlyRewards：拒", computeOp(l, { type: "monthlyRewards", input: { month: "2030-01" } }, ctx()).error === TEXT.rewardsBySystem);
  check("computeOp system 可以發 monthlyRewards", computeOp(l, { type: "monthlyRewards", input: {} }, ctx(), { system: true }).ok === true);
  check("computeOp 不認得的 type", computeOp(l, { type: "nope" }, ctx()).error === TEXT.badType);
  check("computeOp input 不是物件", computeOp(l, { type: "addTransaction", input: [1] }, ctx()).error === TEXT.badInput);
  const rep = computeOp(l, { type: "replaceLedger", input: { ledger: { ...testLedger(), latestBackup: BACKUP } } }, ctx());
  check("computeOp replaceLedger：成功且不帶裝置欄位", rep.ok && rep.changed && !("latestBackup" in rep.ledger) && !("selectedProfileId" in rep.ledger.meta) && !("updatedAt" in rep.ledger.meta));
}

// 大小
check("utf8Over：ASCII 剛好上限不算超過", utf8Over("a".repeat(100), 100) === false && utf8Over("a".repeat(101), 100) === true);
check("utf8Over：中文一字 3 bytes", utf8Over("字".repeat(34), 100) === true && utf8Over("字".repeat(33), 100) === false);
check("帳本上限是 1,500,000 bytes", MAX_LEDGER_BYTES === 1_500_000);
{
  // 上限邊上：剛好 1,500,000 bytes 收、多 1 byte 拒（帳本先在 Node 精算到剛好的大小）
  const base = stripDeviceFieldsInPlace(testLedger());
  const measure = (ledger) => storedBytes(base, ledger);
  const at = computeOp(base, { type: "replaceLedger", input: { ledger: fitLedger(base, 1_500_000, measure) } }, ctx());
  const over = computeOp(base, { type: "replaceLedger", input: { ledger: fitLedger(base, 1_500_001, measure) } }, ctx());
  check("computeOp：帳本剛好 1,500,000 bytes 收、1,500,001 bytes 回帳本太大",
    at.ok && Buffer.byteLength(at.text) === 1_500_000 && over.ok === false && over.error === TEXT.tooLarge, `${at.ok && Buffer.byteLength(at.text)} ${JSON.stringify(over).slice(0, 80)}`);
  const initAt = prepareInitialLedger(fitLedger(testLedger(), 1_500_000, initialBytes));
  const initOver = prepareInitialLedger(fitLedger(testLedger(), 1_500_001, initialBytes));
  check("prepareInitialLedger：1,500,000 bytes 收、1,500,001 bytes 回 413 too_large",
    initAt.ok && Buffer.byteLength(initAt.text) === 1_500_000 && initOver.ok === false && initOver.status === 413 && initOver.code === "too_large");
}

// 解析不信任的 JSON：層數、__proto__／constructor／prototype
{
  const nest = (n) => "[".repeat(n) + "]".repeat(n);
  check(`safeJsonParse：${MAX_JSON_DEPTH} 層收`, MAX_JSON_DEPTH === 64 && Array.isArray(safeJsonParse(nest(64))));
  const thrown = (fn) => { try { fn(); return null; } catch (error) { return error; } };
  check("safeJsonParse：65 層丟 JsonTooDeep", thrown(() => safeJsonParse(nest(65))) instanceof JsonTooDeep);
  check("safeJsonParse：物件包陣列混著算，65 層也丟", thrown(() => safeJsonParse(`${'{"a":['.repeat(32)}{"b":1}${"]}".repeat(32)}`)) instanceof JsonTooDeep
    && thrown(() => safeJsonParse(`${'{"a":['.repeat(32)}1${"]}".repeat(32)}`)) === null);
  check("safeJsonParse：深到 20 萬層也是 JsonTooDeep（不是別的錯）", thrown(() => safeJsonParse(nest(200_000))) instanceof JsonTooDeep);
  check("safeJsonParse：壞掉的 JSON 照樣丟 SyntaxError", thrown(() => safeJsonParse("{oops")) instanceof SyntaxError);
  const stripped = safeJsonParse('{"a":{"__proto__":{"x":1},"constructor":{"y":2},"prototype":3,"b":[{"__proto__":null,"c":1}]}}');
  check("safeJsonParse：每一層的 __proto__、constructor、prototype 都丟掉，其他照留",
    JSON.stringify(stripped) === '{"a":{"b":[{"c":1}]}}' && Object.getOwnPropertyNames(stripped.a).join() === "b" && Object.getPrototypeOf(stripped.a) === Object.prototype);
}

// __proto__ 經過 replaceLedger 的 Object.assign：記憶體帳本與存檔文字算出的每月獎勵要一樣（F4）
{
  let l = stripDeviceFieldsInPlace(testLedger());
  const ids = ctx();   // 同一個 ctx：兩筆紀錄的 id 不能重複（replaceLedger 的 normalize 會擋）
  for (const [i, p] of l.profiles.entries()) {
    l = computeOp(l, { type: "addTransaction", input: { profileId: p.id, kind: "allowance", amount: 1000, operationId: `unit-proto-${i}` } }, ids).ledger;
  }
  const month = "2025-04";
  const hidden = l.profiles.map((p) => rewardOperationId(p.id, month));
  const text = JSON.stringify({ ledger: l }).replace('{"ledger":{', `{"ledger":{"__proto__":{"deletedRewardOperationIds":${JSON.stringify(hidden)}},`);
  const plans = (input) => {
    const out = computeOp(l, { type: "replaceLedger", input }, ctx());
    return { memory: planMonthlySavingsRewards(out.ledger, month).map((p) => p.operationId).join(), stored: planMonthlySavingsRewards(JSON.parse(out.text), month).map((p) => p.operationId).join() };
  };
  const safe = plans(safeJsonParse(text));
  const naive = plans(JSON.parse(text));
  check("__proto__：用 safeJsonParse 進來的 replaceLedger，記憶體帳本與存檔文字算出的獎勵計畫相同（兩位都發）",
    safe.memory === safe.stored && safe.stored === hidden.join(), JSON.stringify(safe));
  check("__proto__ 對照：用一般 JSON.parse 進來就會不一致（記憶體那份繼承到刪除清單，一筆都不發）——證明上面那條測得到",
    naive.memory === "" && naive.stored === hidden.join(), JSON.stringify(naive));
}

// op 的速率（滑動窗）
{
  check("速率上限：每分鐘 60、每小時 600、每天 3,000", OP_LIMITS.perMinute === 60 && OP_LIMITS.perHour === 600 && OP_LIMITS.perDay === 3000);
  let times = [];
  const t0 = 10_000_000;
  const results = [];
  for (let i = 0; i < 61; i += 1) { const out = opRateCheck(times, t0 + i * 100); times = out.times; results.push(out); }
  check("每分鐘：60 個放行、第 61 個擋、retryAfter＝等最舊那個滿 60 秒（54 秒）",
    results.slice(0, 60).every((r) => r.ok) && !results[60].ok && results[60].retryAfter === 54 && times.length === 60, `${results[60].retryAfter} ${times.length}`);
  check("每分鐘：被擋的不記（之後到點就放行）", opRateCheck(times, t0 + 60_000).ok === true && opRateCheck(times, t0 + 59_999).ok === false);
  const hourly = Array.from({ length: 600 }, (_, i) => t0 + i * 5000);   // 50 分鐘內 600 個、最後一分鐘只有 12 個
  const h = opRateCheck(hourly, t0 + 600 * 5000);
  check("每小時：600 個之後擋、retryAfter＝等最舊那個滿一小時（600 秒）", h.ok === false && h.retryAfter === 600, JSON.stringify({ ok: h.ok, retryAfter: h.retryAfter }));
  check("每小時：滿一小時的那個掉出去就放行", opRateCheck(hourly, t0 + 3_600_000).ok === true);
  check("到台北午夜的秒數：台北 23:59:59 → 1、台北 00:00:00 → 86400",
    secondsToTaipeiMidnight(Date.parse("2026-12-31T15:59:59Z")) === 1 && secondsToTaipeiMidnight(Date.parse("2026-12-31T16:00:00Z")) === 86400);
}

// applyQuotes 的 symbols／unavailableSymbols（照 state.js:619-620：每個 1–12 字；陣列最多 50 個）
{
  const l = stripDeviceFieldsInPlace(testLedger());
  const pid = l.profiles[0].id;
  const quotes = (n, symbol = (i) => `S${i}`) => Array.from({ length: n }, (_, i) => ({ symbol: symbol(i), price: 10, asOf: "2025-03-13", source: "t" }));
  const run = (input) => computeOp(l, { type: "applyQuotes", input: { profileId: pid, ...input } }, ctx());
  check("applyQuotes：50 個 quotes＋50 個 unavailableSymbols（12 字）照常", run({ quotes: quotes(50), unavailableSymbols: Array(50).fill("字".repeat(12)) }).ok === true);
  for (const [label, input] of [
    ["unavailableSymbols 51 個", { quotes: [], unavailableSymbols: Array(51).fill("A") }],
    ["unavailableSymbols 有 13 字的", { unavailableSymbols: ["A".repeat(13)] }],
    ["unavailableSymbols 有空字串", { unavailableSymbols: [""] }],
    ["unavailableSymbols 有數字", { unavailableSymbols: [50] }],
    ["unavailableSymbols 不是陣列", { unavailableSymbols: "0050" }],
    ["quotes 51 個", { quotes: quotes(51) }],
    ["quotes 的 symbol 13 字", { quotes: quotes(1, () => "A".repeat(13)) }],
    ["quotes 的 symbol 不是字串", { quotes: quotes(1, () => 50) }],
    ["quotes 有一個不是物件", { quotes: [null] }],
  ]) {
    const out = run(input);
    check(`applyQuotes：${label} → 「送出的資料格式不對」`, out.ok === false && out.error === TEXT.badInput, JSON.stringify(out).slice(0, 120));
  }
}

// 寫進 ops 的 result 超過 4 KB 存成摘要（ack 與重送用同一份）
{
  check("result 上限 4,096 bytes", MAX_RESULT_BYTES === 4096);
  const small = { source: "TWSE", fetchedAt: "2025-03-14T01:02:03.004Z", updatedSymbols: ["0050"], unavailableSymbols: [] };
  check("capResult：小的原樣回（同一個物件）", capResult(small) === small && capResult(null) === null && capResult(undefined) === null);
  const big = { source: "TWSE", fetchedAt: "2025-03-14T01:02:03.004Z", updatedSymbols: Array.from({ length: 400 }, (_, i) => `S${i}`), unavailableSymbols: Array(300).fill("字".repeat(12)) };
  const capped = capResult(big);
  check("capResult：超過 4 KB → { truncated:true, 純量欄位照留, 陣列換成筆數 }、本身 ≤ 4 KB",
    JSON.stringify(capped) === JSON.stringify({ truncated: true, source: "TWSE", fetchedAt: big.fetchedAt, updatedSymbolsCount: 400, unavailableSymbolsCount: 300 })
      && Buffer.byteLength(JSON.stringify(capped)) <= MAX_RESULT_BYTES, JSON.stringify(capped));
  const huge = Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`k${i}`, "x".repeat(100)]));
  check("capResult：摘要本身還是超過 4 KB → 只剩 { truncated:true }", JSON.stringify(capResult(huge)) === '{"truncated":true}');
  check("capResult：不是物件的大 result（例如很長的陣列）→ { truncated:true }", JSON.stringify(capResult(Array(2000).fill("ab"))) === '{"truncated":true}');
}

// prepareInitialLedger
{
  const raw = testLedger();
  raw.latestBackup = BACKUP;
  const p = prepareInitialLedger(raw);
  check("開啟：normalize 後拿掉裝置欄位", p.ok && !("latestBackup" in p.ledger) && !("backupHealth" in p.ledger) && !("selectedProfileId" in p.ledger.meta) && p.text === JSON.stringify(p.ledger));
  const bad = prepareInitialLedger({ profiles: [] });
  check("開啟：缺欄位回 normalize 的中文", !bad.ok && bad.status === 400 && bad.message === "備份檔內容不正確：家庭資料格式錯誤");
  const av = testLedger(); av.profiles[0].avatar = "https://x.example/a.png";
  check("開啟：頭像不合格 400", prepareInitialLedger(av).message === TEXT.avatar);
  const src = testLedger();
  const before = JSON.stringify(src);
  const cloned = prepareInitialLedger(src);
  check("開啟：先 structuredClone 再 normalize——結果跟傳進來的物件不共用（family、meta），傳進來的那份沒被改",
    cloned.ok && cloned.ledger.family !== src.family && cloned.ledger.meta !== src.meta && JSON.stringify(src) === before);
}

// ---------- 孩子裝置的白名單（docs/js/child-device.js；core.js 轉出去） ----------
{
  // 每個動作已知的 action（照 ledger-ops.js 各 handler 的 input.action 分支）；沒有 action 的動作用 [undefined]。每個動作再多試一個不認得的 action
  const ACTIONS = {
    updateSavingsTransfer: ["request", "approve", "reject"],
    updateFamilyProject: ["create", "update", "claim", "submit", "approve"],
    updateDreamJar: ["update-completed", "create", "update", "complete", "activate", "delete"],
    updateInvestmentPreset: ["create", "update", "delete"],
  };
  const ALLOWED = new Set(["updateSavingsTransfer:request", "updateFamilyProject:claim", "updateFamilyProject:submit", "updateDreamJar:create",
    "updateGardenSpecies:", "saveMonthlyReflection:"]);
  // 不用操作碼、但孩子裝置照樣不准的（規格明列）
  const NO_PIN_BUT_PARENT_ONLY = new Set(["addTransaction:", "applyQuotes:", "replaceLedger:", "monthlyRewards:"]);
  const table = [];
  const wrong = [];
  for (const type of OP_TYPES) {
    for (const action of [...(ACTIONS[type] || [undefined]), "不認得的動作"]) {
      const input = action === undefined ? {} : { action };
      const key = `${type}:${action ?? ""}`;
      const may = childMayRun(type, input);
      const pin = needsParentPin(type, input);
      table.push(`${key}=${may ? "准" : "不准"}${pin ? "（要操作碼）" : ""}`);
      // 有 action 的動作：不認得的一律不准。沒有 action 的（選樹種、每月回顧）handler 不看 input.action，帶什麼都一樣
      if (action === "不認得的動作") { if (may && ACTIONS[type]) wrong.push(`${key} 不認得的 action 竟然准`); continue; }
      if (may !== ALLOWED.has(key)) wrong.push(`${key} 預期 ${ALLOWED.has(key) ? "准" : "不准"}`);
      if (may && pin) wrong.push(`${key} 准了要操作碼的動作`);
      if (!may && !pin && !NO_PIN_BUT_PARENT_ONLY.has(key)) wrong.push(`${key} 不用操作碼卻不准（白名單漏了）`);
    }
  }
  console.log(`INFO 孩子裝置白名單：${table.join("、")}`);
  check("孩子裝置白名單：OP_TYPES 每個動作與 action 都照表（准的都不用操作碼；不用操作碼卻不准的只有記帳、行情、換整份、每月獎勵；不認得的 action 一律不准）", wrong.length === 0, wrong.join("；"));
  check("孩子裝置白名單：addTransaction 不論 kind 都不准（零用錢、花費、獎勵）", ["allowance", "spend", "reward"].every((kind) => !childMayRun("addTransaction", { kind })));
  check("孩子裝置白名單：type 不是字串、input 不是物件、原型上的名字都不准",
    !childMayRun(undefined, {}) && !childMayRun(null, {}) && !childMayRun("updateDreamJar", null) && !childMayRun("updateDreamJar", "create") && !childMayRun("toString", {}) && !childMayRun("__proto__", {}));

  const l = stripDeviceFieldsInPlace(testLedger());
  const pid = l.profiles[0].id;
  l.profiles[0].spendingBalance = 500;
  const allowIn = { profileId: pid, kind: "allowance", amount: 100, operationId: "unit-child-allow" };
  const childTx = computeOp(l, { type: "addTransaction", input: allowIn }, ctx(), { role: "child" });
  check("computeOp 孩子裝置記零用錢：業務錯誤「這台是孩子裝置，…」，帳本不動", !childTx.ok && childTx.error === TEXT.childDevice && TEXT.childDevice === "這台是孩子裝置，這件事要請爸媽在他們的裝置上做" && l.activities.length === 0, JSON.stringify(childTx));
  const parentTx = computeOp(l, { type: "addTransaction", input: allowIn }, ctx(), { role: "parent" });
  const noRole = computeOp(l, { type: "addTransaction", input: allowIn }, ctx());
  check("computeOp 家長裝置（role parent 或沒給）：照舊記得進去、結果逐字相同", parentTx.ok && parentTx.changed && noRole.ok && parentTx.text === noRole.text);
  const childSave = computeOp(l, { type: "updateSavingsTransfer", input: { action: "request", profileId: pid, amount: 50, operationId: "unit-child-save" } }, ctx(), { role: "child" });
  const parentSave = computeOp(l, { type: "updateSavingsTransfer", input: { action: "request", profileId: pid, amount: 50, operationId: "unit-child-save" } }, ctx(), { role: "parent" });
  check("computeOp 孩子裝置存錢申請：照常、跟家長裝置送的結果逐字相同", childSave.ok && childSave.changed && childSave.text === parentSave.text);
  const transferId = childSave.ledger.savingsTransfers[0].id;
  const childApprove = computeOp(childSave.ledger, { type: "updateSavingsTransfer", input: { action: "approve", transferId } }, ctx(), { role: "child" });
  check("computeOp 孩子裝置核准存錢申請：不准", !childApprove.ok && childApprove.error === TEXT.childDevice);
  const childBadType = computeOp(l, { type: "不存在的動作", input: {} }, ctx(), { role: "child" });
  check("computeOp 孩子裝置送不認得的 type：照舊回「版本太舊或太新」（先驗 type）", !childBadType.ok && childBadType.error === TEXT.badType);
  const childBadInput = computeOp(l, { type: "updateGardenSpecies", input: [] }, ctx(), { role: "child" });
  check("computeOp 孩子裝置 input 不是物件：照舊回「格式不對」", !childBadInput.ok && childBadInput.error === TEXT.badInput);
}
finish();
