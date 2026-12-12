// 雲端記帳 DO 的 WebSocket 測試（design.md 7.1 的 D1–D12、D14，加上撤銷、心跳、裝置欄位）。
// 要用 dev 設定跑（wrangler dev --var ALLOW_LOCAL:1）：測試時鐘 testNow 只在 ALLOW_LOCAL=1 時有效。一鍵跑法見 test/run.sh。
//   BASE=http://127.0.0.1:<埠> PERSIST=<資料夾> STATE_FILE=<檔> node test/ws.test.mjs
// STATE_FILE：寫下「已刪除的家庭」與「還在的家庭」，給 restart.test.mjs 在重開 wrangler 之後檢查。
import { writeFileSync } from "node:fs";
import http from "node:http";
import {
  BASE, Client, PERSIST, TOO_FAST, call, check, d1Rows, finish, fitLedger, inflateLedger, initialBytes, newFamily, nextMonthStart, opId, randomHex, resetQuota, sleep, storedBytes, testLedger,
} from "./lib.mjs";
import { taipeiDate } from "../../docs/js/util.js";
import { stripDeviceFields } from "../../docs/js/ledger-ops.js";
import { planMonthlySavingsRewards, rewardOperationId } from "../../docs/js/state.js";
import { DEVICE_META_FIELDS, MAX_BODY_BYTES, MAX_LEDGER_BYTES, TEXT, computeOp } from "../src/core.js";

// 每台每分鐘 60 個 op（DO 記憶體滑動窗）：裝置 A 在前面各段送很多 op，每段開頭用本機掛鉤清掉它的紀錄，免得撞到上限而跟這段要測的東西混在一起
const resetRate = (client) => client.hook({ t: "test:opRate", fill: 0, ageMs: 0 });
// 測試會建很多個家庭（每天 20 個名額）：各段前歸零
const freshQuota = () => { if (PERSIST) resetQuota(); };

const DEVICE_KEYS = ["latestBackup", "backupHealth"];
const hasDeviceFields = (ledger) => DEVICE_KEYS.some((k) => k in ledger) || DEVICE_META_FIELDS.some((k) => ledger.meta && k in ledger.meta);

async function pairDevice(fam, label = "第二台", role) {
  const pair = await call("POST", "/v1/pair", { token: fam.token, body: { familyId: fam.familyId, ...(role ? { role } : {}) } });
  const claim = await call("POST", "/v1/pair/claim", { body: { code: pair.data.code, label } });
  return { familyId: fam.familyId, deviceId: claim.data.deviceId, token: claim.data.token, status: claim.status };
}

// ---------- 裝置欄位清單跟 ledger-ops.js 同一份 ----------
{
  const sample = testLedger();
  sample.meta.rev = 3; sample.meta.lastFileBackupAt = "2025-01-01T00:00:00.000Z"; sample.latestBackup = { id: "x" };
  const theirs = stripDeviceFields(sample);
  const ours = structuredClone(sample);
  for (const k of DEVICE_META_FIELDS) delete ours.meta[k];
  delete ours.latestBackup; delete ours.backupHealth;
  check("裝置欄位清單：core.js 就地刪除跟 ledger-ops.js stripDeviceFields 結果相同", JSON.stringify(ours) === JSON.stringify(theirs));
}

// ---------- D1 建家庭、hello 驗證 ----------
const fam = await newFamily();
check("D1 建家庭：201、rev 1、有 familyId／deviceId／token", fam.res.status === 201 && fam.rev === 1 && /^[0-9a-f]{32}$/.test(fam.familyId) && /^[0-9a-f]{32}$/.test(fam.deviceId) && /^[0-9a-f]{64}$/.test(fam.token), JSON.stringify(fam.res.data));
const A = new Client(fam.familyId);
const welcome = await A.hello(fam);
check("D1 對的 token：收到 welcome、rev 1、帶整份帳本", welcome && welcome.t === "welcome" && welcome.rev === 1 && welcome.proto === 1 && welcome.ledger && welcome.ledger.profiles.length === 2, JSON.stringify(welcome).slice(0, 200));
check("D1 雲端帳本不帶裝置本機欄位", welcome && welcome.ledger && !hasDeviceFields(welcome.ledger), JSON.stringify(welcome && welcome.ledger && welcome.ledger.meta));
const P1 = welcome.ledger.profiles[0].id;
const P2 = welcome.ledger.profiles[1].id;
{
  const bad = new Client(fam.familyId);
  const reply = await bad.hello({ token: randomHex(32), deviceId: fam.deviceId });
  const closed = await bad.waitClose();
  check("D1 錯的 token：fatal auth、連線被關（4401）、沒有帳本", reply && reply.t === "fatal" && reply.code === "auth" && closed && closed.code === 4401 && !bad.log.some((e) => e.data && e.data.ledger), JSON.stringify(reply));
  const wrongDevice = new Client(fam.familyId);
  const reply2 = await wrongDevice.hello({ token: fam.token, deviceId: randomHex(16) });
  check("D1 token 對、deviceId 不對：fatal auth", reply2 && reply2.t === "fatal" && reply2.code === "auth");
  const notHello = new Client(fam.familyId);
  await notHello.opened;
  notHello.send({ t: "op", opId: opId(), type: "addTransaction", input: {} });
  const closed3 = await notHello.waitClose();
  check("D1 第一則不是 hello：直接關（4400），沒有任何回覆", closed3 && closed3.code === 4400 && notHello.log.length === 0, JSON.stringify(closed3));
  const unknown = new Client(randomHex(16));
  const reply4 = await unknown.hello({ token: randomHex(32), deviceId: randomHex(16) });
  check("D1 沒有這個家庭：fatal gone", reply4 && reply4.t === "fatal" && reply4.code === "gone", JSON.stringify(reply4));
}

// ---------- D2 op 套用與 ack；兩條連線都收到 state、state 在 ack 前 ----------
const dev2 = await pairDevice(fam);
check("配對：第二台拿到自己的 deviceId 與 token", dev2.status === 200 && dev2.deviceId !== fam.deviceId && /^[0-9a-f]{64}$/.test(dev2.token));
const B = new Client(fam.familyId);
const welcomeB = await B.hello(dev2);
check("D2 第二台 hello：welcome rev 1", welcomeB && welcomeB.t === "welcome" && welcomeB.rev === 1);
{
  const fromA = A.log.length;
  const fromB = B.log.length;
  const ack = await A.op("addTransaction", { profileId: P1, kind: "allowance", amount: 1000, operationId: "d2-allow-1" }, "d2-op-0001");
  await B.wait((m) => m && m.t === "state" && m.rev === 2, { from: fromB });
  const aTypes = A.log.slice(fromA).map((e) => e.data.t);
  check("D2 ack ok、rev 2", ack && ack.ok === true && ack.rev === 2, JSON.stringify(ack));
  check("D2 送出的那台：先收到 state 再收到 ack", aTypes.join(",") === "state,ack", aTypes.join(","));
  const stateB = B.states(fromB)[0];
  check("D2 另一台也收到 state rev 2、by＝送出那台的 deviceId、ledger 裡多一筆", stateB && stateB.rev === 2 && stateB.by === fam.deviceId && stateB.opId === "d2-op-0001"
    && stateB.ledger.activities.some((a) => a.operationId === "d2-allow-1"), JSON.stringify(stateB && { rev: stateB.rev, by: stateB.by }));
  check("D2 廣播的帳本也不帶裝置本機欄位（finalize 寫回的 meta.updatedAt 已拿掉）", stateB && !hasDeviceFields(stateB.ledger), JSON.stringify(stateB && stateB.ledger.meta));
  check("D2 一般 op 的 state 沒有 replaced 欄位（只有換整份帳本才有）", stateB && !("replaced" in stateB), JSON.stringify(stateB && Object.keys(stateB)));
  await A.op("addTransaction", { profileId: P2, kind: "allowance", amount: 1000, operationId: "d2-allow-2" });
}

// ---------- D3 opId 冪等：「重送會多記一筆」的那幾種，同一個 opId 送 3 次 ----------
{
  await resetRate(A);
  // 先準備持股、買入、收成
  await A.op("addInvestmentPurchase", { profileId: P1, symbol: "0050", name: "元大台灣 50", category: "ETF", units: 10, totalCost: 100, purchaseDate: "2025-02-01", operationId: "d3-buy-0001" });
  await A.op("addInvestmentPurchase", { profileId: P1, symbol: "00646", name: "元大 S&P500", category: "ETF", units: 5, totalCost: 200, purchaseDate: "2025-02-02", operationId: "d3-buy-0002" });
  let led = A.lastLedger().ledger;
  const holding = led.holdings.find((h) => h.symbol === "0050");
  const purchase = led.purchases.find((p) => p.symbol === "00646");
  await A.op("updateHoldingMarketValue", { holdingId: holding.id, marketValue: 30000 });
  const harvestAck = await A.op("recordAnnualHarvest", { profileId: P1, holdingId: holding.id, soldUnits: 1, netProceeds: 100, saleDate: "2024-02-05" });
  check("D3 前置：建一筆過年收成", harvestAck && harvestAck.ok, JSON.stringify(harvestAck));
  led = A.lastLedger().ledger;
  const harvest = led.harvests[0];
  const cases = [
    ["#9 addProfile", "addProfile", { name: "阿丙" }, (l) => l.profiles.length],
    ["#11 專案 create", "updateFamilyProject", { action: "create", title: "洗碗一週", description: "每天洗碗", reward: 60 }, (l) => l.projects.length],
    ["#14 correctInvestmentPurchase", "correctInvestmentPurchase", { purchaseId: purchase.id, units: 4, totalCost: 190, purchaseDate: "", note: "修正" }, (l) => l.activities.length],
    ["#15 updateHoldingMarketValue", "updateHoldingMarketValue", { holdingId: holding.id, marketValue: 150 }, (l) => l.activities.length],
    ["#19 correctAnnualHarvest", "correctAnnualHarvest", { harvestId: harvest && harvest.id, soldUnits: 1, netProceeds: 12, saleDate: "", note: "修正收成" }, (l) => l.activities.length],
    ["#20 夢想罐 create", "updateDreamJar", { profileId: P1, action: "create", title: "新夢想", kind: "short", targetAmount: 100 }, (l) => l.dreamJars.length],
    ["#2 addTransaction 沒帶 operationId", "addTransaction", { profileId: P1, kind: "allowance", amount: 10 }, (l) => l.activities.length],
  ];
  for (const [label, type, input, count] of cases) {
    const before = A.lastLedger();
    const id = opId("d3");
    const acks = [];
    for (let i = 0; i < 3; i += 1) acks.push(await A.op(type, input, id));
    const after = A.lastLedger();
    check(`D3 ${label}：同一個 opId 送 3 次，帳本只動一次（rev +1、數量 +1）`, after.rev === before.rev + 1 && count(after.ledger) === count(before.ledger) + 1,
      `rev ${before.rev}→${after.rev} count ${count(before.ledger)}→${count(after.ledger)} ${JSON.stringify(acks[0])}`);
    check(`D3 ${label}：3 次 ack 逐字相同（同一個 rev 與 result）`, acks.every((a) => a && a.ok === true && JSON.stringify({ ...a, timing: undefined }) === JSON.stringify({ ...acks[0], timing: undefined })), acks.map((a) => JSON.stringify(a)).join(" | "));
  }
}

// ---------- D4 失敗也冪等 ----------
{
  const id = opId("d4spend");
  const first = await A.op("addTransaction", { profileId: P2, kind: "spend", amount: 999999 }, id);
  check("D4 第一次：可花零用錢不夠喔", first && first.ok === false && first.error === "可花零用錢不夠喔", JSON.stringify(first));
  await A.op("addTransaction", { profileId: P2, kind: "allowance", amount: 100000, operationId: "d4-allow-big" });
  await A.op("addTransaction", { profileId: P2, kind: "allowance", amount: 100000, operationId: "d4-allow-big2" });
  const again = await A.op("addTransaction", { profileId: P2, kind: "spend", amount: 999999 }, id);
  check("D4 帳本變了、同一個 opId 重送：照樣回第一次那句（不重新判斷）", again && again.ok === false && again.error === "可花零用錢不夠喔" && again.rev === first.rev, JSON.stringify(again));
  const fresh = await A.op("addTransaction", { profileId: P2, kind: "spend", amount: 1000 }, opId("d4spend-new"));
  check("D4 換新的 opId 才重新判斷（這次夠了）", fresh && fresh.ok === true, JSON.stringify(fresh));

  // 設計稿的例子：「這個月的爸媽獎勵已經領過了」。帳本裡有一筆舊式（沒有 reward: 操作碼）的本月獎勵
  const ledger = testLedger();
  ledger.activities.push({ id: "legacy-reward-1", profileId: ledger.profiles[0].id, kind: "reward", label: "爸媽存錢獎勵", amount: 0, spendDelta: 0, bankDelta: 0, marketDelta: 0,
    note: "", entryDate: taipeiDate(), source: "parent", operationId: null, createdAt: new Date().toISOString() });
  const famR = await newFamily(ledger);
  const C = new Client(famR.familyId);
  const w = await C.hello(famR);
  const rid = opId("d4reward");
  const r1 = await C.op("addTransaction", { profileId: w.ledger.profiles[0].id, kind: "reward" }, rid);
  const r2 = await C.op("addTransaction", { profileId: w.ledger.profiles[0].id, kind: "reward" }, rid);
  check("D4 獎勵已經領過：第一次與重送都回「這個月的爸媽獎勵已經領過了」", r1 && r2 && r1.ok === false && r1.error === "這個月的爸媽獎勵已經領過了" && JSON.stringify(r1) === JSON.stringify(r2), `${JSON.stringify(r1)} ${JSON.stringify(r2)}`);
  C.close();
}

// ---------- D5 照收到的順序：兩條連線同時各送 10 筆（不等 ack） ----------
{
  await resetRate(A);
  const fromA = A.log.length;
  const fromB = B.log.length;
  const startRev = A.lastLedger().rev;
  const ids = [];
  const acks = [];
  for (let i = 0; i < 10; i += 1) {
    const ia = `d5-a-${String(i).padStart(2, "0")}-${Date.now().toString(36)}`;
    const ib = `d5-b-${String(i).padStart(2, "0")}-${Date.now().toString(36)}`;
    ids.push(ia, ib);
    acks.push(A.op("addTransaction", { profileId: P1, kind: "allowance", amount: 100 + i, operationId: `amt-a-${i}-${Date.now()}` }, ia));
    acks.push(B.op("addTransaction", { profileId: P2, kind: "allowance", amount: 200 + i, operationId: `amt-b-${i}-${Date.now()}` }, ib));
  }
  const results = await Promise.all(acks);
  await Promise.all([A.wait((m) => m && m.t === "state" && m.rev === startRev + 20, { from: fromA }), B.wait((m) => m && m.t === "state" && m.rev === startRev + 20, { from: fromB })]);
  const revs = results.map((a) => a && a.rev).sort((x, y) => x - y);
  check("D5 20 個 ack 都 ok，rev 剛好是連續的 +1…+20", results.every((a) => a && a.ok) && revs.every((r, i) => r === startRev + 1 + i), revs.join(","));
  const sa = A.states(fromA).map((s) => s.rev);
  const sb = B.states(fromB).map((s) => s.rev);
  check("D5 兩條連線各收到 20 則 state，rev 由小到大、一則不漏", sa.length === 20 && sb.length === 20 && sa.every((r, i) => r === startRev + 1 + i) && sb.every((r, i) => r === startRev + 1 + i), `${sa.join(",")} | ${sb.join(",")}`);
  const orderA = A.states(fromA).map((s) => s.opId).join(",");
  const orderB = B.states(fromB).map((s) => s.opId).join(",");
  check("D5 兩條連線看到的 op 順序一模一樣", orderA === orderB);
  check("D5 兩條連線最後的帳本逐字相同", A.lastLedger().raw.replace(/^.*"ledger":/, "") === B.lastLedger().raw.replace(/^.*"ledger":/, ""));
  const acksOrder = results.map((a) => a.rev);
  check("D5 每個 ack 都在它自己的 state 之後到（同一條連線上）", ids.every((id) => {
    const client = id.startsWith("d5-a") ? A : B;
    const si = client.log.findIndex((e) => e.data && e.data.t === "state" && e.data.opId === id);
    const ai = client.log.findIndex((e) => e.data && e.data.t === "ack" && e.data.opId === id);
    return si >= 0 && ai > si;
  }), acksOrder.join(","));
}

// ---------- D7 Asia/Taipei：UTC 12/31 16:30＝台北 1/1 ----------
{
  const T = new Client(fam.familyId);
  await T.hello(fam, { testNow: "2026-12-31T16:30:00.000Z" });
  const ack = await T.op("addTransaction", { profileId: P1, kind: "allowance", amount: 5, operationId: "d7-allow-0001" });
  const entry = T.lastLedger().ledger.activities.find((a) => a.operationId === "d7-allow-0001");
  check("D7 testNow 2026-12-31T16:30:00Z：沒填日期的紀錄 entryDate＝2027-01-01（workerd 的 Intl Asia/Taipei）", ack && ack.ok && entry && entry.entryDate === "2027-01-01", JSON.stringify(entry && entry.entryDate));
  T.close();
}

// ---------- D6 跨月獎勵不重複：下個月，兩條連線同時 hello ----------
{
  const famM = await newFamily();
  const M0 = new Client(famM.familyId);
  const w0 = await M0.hello(famM);
  const [k1, k2] = w0.ledger.profiles.map((p) => p.id);
  await M0.op("addTransaction", { profileId: k1, kind: "allowance", amount: 1000, operationId: "d6-allow-1" });
  await M0.op("addTransaction", { profileId: k2, kind: "allowance", amount: 500, operationId: "d6-allow-2" });
  const devM = await pairDevice(famM, "第二台");
  const next = nextMonthStart();
  const from0 = M0.log.length;
  const M1 = new Client(famM.familyId);
  const M2 = new Client(famM.familyId);
  await Promise.all([M1.opened, M2.opened]);
  const [h1, h2] = await Promise.all([M1.hello(famM, { testNow: next.iso }), M2.hello(devM, { testNow: next.iso })]);
  const rewardsIn = (ledger) => ledger.activities.filter((a) => a.kind === "reward" && String(a.operationId).endsWith(`:${next.month}`));
  const latest = h1.rev > h2.rev ? h1 : h2;
  const rewards = rewardsIn(latest.ledger);
  check("D6 兩條連線同時 hello（下個月）：每位小朋友剛好一筆獎勵", rewards.length === 2 && new Set(rewards.map((r) => r.profileId)).size === 2, JSON.stringify(rewards.map((r) => [r.profileId.slice(0, 6), r.amount])));
  check("D6 兩個 welcome 都是同一個 rev（獎勵只算一次、自成一個 rev）", h1.rev === h2.rev && h1.rev === w0.rev + 3, `${h1.rev} ${h2.rev} base ${w0.rev}`);
  await M0.wait((m) => m && m.t === "state" && m.by === "system", { from: from0, timeout: 3000 });
  const systemStates = M0.states(from0).filter((s) => s.by === "system");
  check("D6 已連上的那台收到一則 by＝system 的 state，opId 是 system:rewards:<月>:<rev>、沒有 replaced", systemStates.length === 1 && systemStates[0].opId === `system:rewards:${next.month}:${h1.rev}` && !("replaced" in systemStates[0]), JSON.stringify(systemStates.map((s) => s.opId)));
  const ack = await M2.op("addTransaction", { profileId: k1, kind: "allowance", amount: 10, operationId: "d6-after-1" });
  check("D6 接著再送一個 op：不會再發", ack && ack.ok && rewardsIn(M2.lastLedger().ledger).length === 2 && ack.rev === h1.rev + 1, JSON.stringify(ack));
  for (const c of [M0, M1, M2]) c.close();
}

// ---------- D9 大小上限；量測 4：一則 2 MB 的推送 ----------
let bigNote = "";
{
  const famS = await newFamily();
  const S = new Client(famS.familyId);
  const S2 = new Client(famS.familyId);
  const devS = await pairDevice(famS);
  const ws0 = await S.hello(famS);
  await S2.hello(devS);
  const base = ws0.ledger;
  // 約 1.4 MB：成功，兩條連線都收到一則約 1.4 MB 的 state
  const two = inflateLedger(base, { activities: 1300, noteChars: 800 });   // 約 1.4 MB
  const twoAck = await S.op("replaceLedger", { ledger: two, reason: "測試 1.4 MB" });
  const s2msg = S2.log.slice().reverse().find((e) => e.data && e.data.t === "state");
  check("量測 4：replaceLedger 約 1.4 MB 成功，另一條連線收到一則完整的 state", twoAck && twoAck.ok && s2msg && s2msg.data.rev === twoAck.rev && s2msg.data.ledger.activities.length === base.activities.length + 1300,
    `ack ${JSON.stringify(twoAck).slice(0, 200)} size ${s2msg && s2msg.raw.length}`);
  check("replaceLedger 的 state 帶 replaced:true（用戶端不必看 reason 的中文），而且 ledger 仍在最後",
    s2msg && s2msg.data.replaced === true && s2msg.raw.includes('"replaced":true,"ledger":{'), s2msg ? s2msg.raw.slice(0, 160) : "沒有 state");
  console.log(`INFO 量測 4：一則 state 訊息 ${s2msg ? Buffer.byteLength(s2msg.raw) : 0} bytes`);
  // 上限 1,500,000 bytes（core.js MAX_LEDGER_BYTES）。帳本先在 Node 用同一段程式（replaceLedger → 拿掉裝置欄位 → JSON）精算到剛好的 bytes。
  // 剛好 1,500,000：要存得進去
  const near = fitLedger(base, 1_500_000, (ledger) => storedBytes(base, ledger));
  const nearId = opId("d9near");
  const nearAck = await S.op("replaceLedger", { ledger: near }, nearId);
  const nearAgain = await S.op("replaceLedger", { ledger: near }, nearId);
  const nearState = S.log.slice().reverse().find((e) => e.data && e.data.t === "state");
  const nearBytes = nearState ? Buffer.byteLength(nearState.raw.replace(/^.*?"ledger":/, "").slice(0, -1)) : 0;
  console.log(`INFO D9 1.5 MB：Node 精算 ${storedBytes(base, near)} bytes，DO 廣播的帳本 ${nearBytes} bytes → ${nearAck && nearAck.ok ? "存進去了" : `被拒：${nearAck && nearAck.error}`}`);
  check("D9 剛好 1,500,000 bytes 的帳本：存得進去（ack ok、廣播的帳本就是 1,500,000 bytes）；同一個 opId 重送回同一個 ack",
    nearAck && nearAck.ok === true && nearBytes === 1_500_000 && JSON.stringify({ ...nearAgain, timing: undefined }) === JSON.stringify({ ...nearAck, timing: undefined }),
    `${JSON.stringify(nearAck).slice(0, 200)} | ${nearBytes}`);
  {
    // 確定是從 SQLite 讀回來的那一份（丟掉記憶體裡的帳本，再要整份）
    let from = S.log.length;
    S.send({ t: "test:evict" });
    await S.wait((m) => m && m.t === "test:evicted", { from });
    from = S.log.length;
    S.send({ t: "resync" });
    await S.wait((m) => m && m.t === "welcome", { from });
    const reread = S.log.slice(from).find((e) => e.data && e.data.t === "welcome");
    check("D9 1.5 MB：丟掉記憶體後從 SQLite 讀回來，跟廣播的那一份逐字相同",
      reread && nearState && reread.data.rev === nearAck.rev && reread.raw.replace(/^.*?"ledger":/, "") === nearState.raw.replace(/^.*?"ledger":/, ""));
  }
  const revBefore = nearAck.rev;
  // 超過上限 1 byte、1,530,000 bytes（訊息本身都沒超過，由 computeOp 量 UTF-8 擋下）
  for (const target of [1_500_001, 1_530_000]) {
    const over = fitLedger(base, target, (ledger) => storedBytes(base, ledger));
    const overId = opId("d9over");
    const message = JSON.stringify({ t: "op", opId: overId, type: "replaceLedger", input: { ledger: over } });
    const overAck = await S.op("replaceLedger", { ledger: over }, overId);
    const overAgain = await S.op("replaceLedger", { ledger: over }, overId);
    console.log(`INFO D9 ${target} bytes：訊息 ${message.length} 字（${message.length > MAX_BODY_BYTES ? "超過訊息上限，不解析" : "沒超過訊息上限，由 computeOp 擋"}）→ ${overAck && overAck.ok ? "存進去了" : `被拒：${overAck && overAck.error}`}`);
    check(`D9 ${target.toLocaleString("en-US")} bytes 的 replaceLedger 訊息沒超過訊息上限（真的是 computeOp 擋的）`, message.length <= MAX_BODY_BYTES, String(message.length));
    check(`D9 ${target.toLocaleString("en-US")} bytes 的帳本：回「帳本太大」、不是 retryable、rev 不變；重送回同一句`,
      overAck && overAck.ok === false && overAck.error === "帳本太大（多半是照片），雲端記帳存不進去" && !overAck.retryable && overAck.rev === revBefore
        && JSON.stringify(overAgain) === JSON.stringify(overAck), `${JSON.stringify(overAck)} | ${JSON.stringify(overAgain)}`);
  }
  // 開啟雲端記帳（HTTP）那一條也一樣：剛好 1,500,000 收、1,500,001 與 1,530,000 回 413
  for (const [target, status] of [[1_500_000, 201], [1_500_001, 413], [1_530_000, 413]]) {
    const ledger = fitLedger(testLedger(), target, initialBytes);
    const res = await call("POST", "/v1/families", { body: { ledger, label: "大小" } });
    console.log(`INFO D9 開啟 ${initialBytes(ledger)} bytes（本文 ${Buffer.byteLength(JSON.stringify({ ledger, label: "大小" }))} bytes）→ ${res.status} ${res.data && res.data.error ? res.data.error : ""}`);
    check(`D9 開啟雲端記帳時上傳 ${target.toLocaleString("en-US")} bytes 的帳本 → ${status}${status === 413 ? " too_large、中文" : ""}`,
      res.status === status && (status === 201 || (res.data.error === "too_large" && res.data.message === "帳本太大（多半是照片），雲端記帳存不進去")), `${res.status} ${JSON.stringify(res.data).slice(0, 160)}`);
    if (status === 201) await call("DELETE", `/v1/families/${res.data.familyId}`, { token: res.data.token });
  }
  // 量測 4（續）：DO 送出一則 N bytes 的訊息（只有 ALLOW_LOCAL 的測試掛鉤），看本機的送出端有沒有上限
  for (const bytes of [2 * 1024 * 1024, 8 * 1024 * 1024, 33 * 1024 * 1024]) {
    const from = S.log.length;
    S.send({ t: "test:blob", bytes });
    const got = await S.wait((m) => m && m.t === "test:blob", { from, timeout: 20000 });
    const entry = S.log.slice(from).find((e) => e.data && e.data.t === "test:blob");
    console.log(`INFO 量測 4：DO 送出一則 ${bytes} bytes 的訊息 → ${got ? `收到 ${Buffer.byteLength(entry.raw)} bytes` : `沒收到（連線 ${JSON.stringify(S.closed)}）`}`);
    if (!got) break;
  }
  check("量測 4：DO 送出 2 MiB 的一則訊息，用戶端完整收到", S.log.some((e) => e.data && e.data.t === "test:blob" && Buffer.byteLength(e.raw) >= 2 * 1024 * 1024));
  // 超過：訊息本身就超過上限（約 1.7 MB；不解析，照 opId 記失敗）
  const huge = inflateLedger(base, { activities: 1900, noteChars: 900 });
  const hugeId = opId("d9huge");
  const hugeAck = await S.op("replaceLedger", { ledger: huge }, hugeId);
  check("D9 訊息超過上限（1,500,000＋65,536）的 replaceLedger：中文拒絕、rev 不變",
    JSON.stringify({ t: "op", opId: hugeId, type: "replaceLedger", input: { ledger: huge } }).length > MAX_BODY_BYTES
      && hugeAck && hugeAck.ok === false && hugeAck.error === "帳本太大（多半是照片），雲端記帳存不進去" && hugeAck.rev === revBefore, JSON.stringify(hugeAck));
  const hugeAgain = await S.op("replaceLedger", { ledger: huge }, hugeId);
  check("D9 太大的那則重送：回同一句", hugeAgain && JSON.stringify(hugeAgain) === JSON.stringify(hugeAck));
  // 超過：訊息字數沒超過，但中文備註換成 UTF-8 之後超過 1.5 MB（550 筆 × 1000 個「字」≈ 55 萬字、1.65 MB）
  bigNote = "字";
  const wide = inflateLedger(base, { activities: 550, noteChars: 1000, noteChar: "字" });
  const wideMessage = JSON.stringify({ t: "op", opId: "x".repeat(20), type: "replaceLedger", input: { ledger: wide } });
  const wideAck = await S.op("replaceLedger", { ledger: wide });
  check("D9 帳本 UTF-8 超過 1.5 MB（中文多，訊息字數沒超過）：中文拒絕、rev 不變",
    wideMessage.length <= MAX_BODY_BYTES && Buffer.byteLength(wideMessage) > MAX_LEDGER_BYTES
      && wideAck && wideAck.ok === false && wideAck.error === "帳本太大（多半是照片），雲端記帳存不進去" && wideAck.rev === revBefore, `${wideMessage.length} ${JSON.stringify(wideAck)}`);
  const small = await S.op("replaceLedger", { ledger: base });
  check("D9 換回小帳本照常", small && small.ok && small.rev === revBefore + 1);
  S.close(); S2.close();
}

// ---------- D10 驗證：replaceLedger 缺欄位、頭像 ----------
{
  await resetRate(A);
  const bad = await A.op("replaceLedger", { ledger: { profiles: [] } });
  check("D10 缺欄位的 replaceLedger：回 normalize 的中文錯誤", bad && bad.ok === false && bad.error === "備份檔內容不正確：家庭資料格式錯誤", JSON.stringify(bad));
  const avatarCases = [
    ["https 網址", "https://evil.example/track.png", false],
    ["http 網址", "http://evil.example/a.png", false],
    ["gif data URL", "data:image/gif;base64,R0lGODlhAQABAAAAACw=", false],
    ["超過 200,000 字的照片", "data:image/jpeg;base64," + "A".repeat(200001), false],
    ["超過 1 MB 的照片（訊息本身沒超過上限）", "data:image/jpeg;base64," + "A".repeat(1024 * 1024 + 10), false],
    ["一般文字", "小明", false],
    ["小 JPEG", "data:image/jpeg;base64," + "A".repeat(1000), true],
    ["表情符號", "🐳", true],
  ];
  for (const [label, avatar, ok] of avatarCases) {
    const ack = await A.op("updateProfile", { profileId: P1, name: "阿甲", avatar });
    check(`D10 updateProfile 頭像「${label}」${ok ? "收" : "拒"}`, ack && ack.ok === ok && (ok || ack.error.startsWith("孩子頭像只能是")), JSON.stringify(ack).slice(0, 160));
  }
  const led = structuredClone(A.lastLedger().ledger);
  led.profiles[0].avatar = "https://evil.example/x.png";
  const rep = await A.op("replaceLedger", { ledger: led });
  check("D10 replaceLedger 裡有 https 頭像：拒", rep && rep.ok === false && rep.error.startsWith("孩子頭像只能是"), JSON.stringify(rep).slice(0, 160));
  const badInit = await call("POST", "/v1/families", { body: { ledger: led } });
  check("D10 開啟時上傳的帳本有 https 頭像：400 bad_ledger", badInit.status === 400 && badInit.data.error === "bad_ledger" && badInit.data.message.startsWith("孩子頭像只能是"), JSON.stringify(badInit.data));
  const badShape = await call("POST", "/v1/families", { body: { ledger: { profiles: [] } } });
  check("D10 開啟時上傳的帳本缺欄位：400、normalize 的中文", badShape.status === 400 && badShape.data.message === "備份檔內容不正確：家庭資料格式錯誤", JSON.stringify(badShape.data));
  const typeErr = await A.op("applyQuotes", { profileId: P1, quotes: "不是陣列", unavailableSymbols: [] });
  check("D10 輸入形狀壞掉（程式丟 TypeError）：固定回「送出的資料格式不對」、不給 retryable", typeErr && typeErr.ok === false && typeErr.error === "送出的資料格式不對" && !typeErr.retryable, JSON.stringify(typeErr));
}

// ---------- D11 版本 ----------
{
  const old = new Client(fam.familyId);
  const r = await old.hello(fam, { proto: 0 });
  const closed = await old.waitClose();
  check("D11 proto 0：fatal upgrade_required（中文）、關閉碼 4426", r && r.t === "fatal" && r.code === "upgrade_required" && /新版本/.test(r.message) && closed && closed.code === 4426, JSON.stringify(r));
  const none = new Client(fam.familyId);
  await none.opened;
  none.send({ t: "hello", token: fam.token, deviceId: fam.deviceId });
  const r2 = await none.wait((m) => m && m.t === "fatal");
  check("D11 沒帶 proto：當成舊版，upgrade_required", r2 && r2.code === "upgrade_required");
  const weird = await A.op("nope", {});
  check("D11 不認得的 type：中文錯誤", weird && weird.ok === false && weird.error === "這台的 app 版本太舊或太新，請重新整理後再試", JSON.stringify(weird));
  const reward = await A.op("monthlyRewards", { month: "2030-01" });
  check("D11 裝置送 monthlyRewards（可以指定月份）：一律拒絕", reward && reward.ok === false && reward.error === "每月存錢獎勵由雲端自動發放", JSON.stringify(reward));
  // input 是合法的（換成一般的 opId 會成功）：被拒只能是因為 opId 以 system: 開頭
  const from = A.log.length;
  const revBefore = A.lastLedger().rev;
  const legal = { profileId: P1, kind: "allowance", amount: 7, operationId: "d11-system-allow" };
  A.send({ t: "op", opId: "system:rewards:2030-01:99", type: "addTransaction", input: legal });
  const sys = await A.wait((m) => m && m.t === "ack" && m.opId === "system:rewards:2030-01:99", { from });
  check("D11 裝置送 system: 開頭的 opId（input 合法）：拒絕、回「送出的資料格式不對」、沒有 state、帳本沒有那一筆",
    sys && sys.ok === false && sys.error === TEXT.badInput && A.states(from).length === 0 && A.lastLedger().rev === revBefore
      && !A.lastLedger().ledger.activities.some((a) => a.operationId === "d11-system-allow"), JSON.stringify(sys));
  const control = await A.op("addTransaction", legal);
  check("D11 對照：同一個 input 換成一般的 opId 就成功", control && control.ok === true && control.rev === revBefore + 1, JSON.stringify(control));
}

// ---------- 心跳 ----------
{
  const from = A.log.length;
  A.send("ping");
  await A.wait((m) => m === "pong", { from, timeout: 3000 });
  check("心跳 ping → pong（自動回應）", A.log.slice(from).some((e) => e.raw === "pong"));
}

// ---------- resync、since ----------
{
  const from = A.log.length;
  A.send({ t: "resync" });
  const r = await A.wait((m) => m && m.t === "welcome", { from });
  check("resync：回整份帳本", r && r.ledger && r.rev === A.lastLedger().rev);
  const S = new Client(fam.familyId);
  const same = await S.hello(fam, { since: r.rev });
  check("hello since＝目前 rev：welcome 不帶帳本", same && same.t === "welcome" && !("ledger" in same) && same.rev === r.rev, JSON.stringify(same).slice(0, 120));
  S.close();
}

// ---------- 撤銷 token 立刻斷線（Q7） ----------
{
  const devX = await pairDevice(fam, "要移除的");
  const X = new Client(fam.familyId);
  const wx = await X.hello(devX);
  const list = await call("GET", `/v1/families/${fam.familyId}/devices`, { token: fam.token });
  check("裝置清單：列出三台、自己標 self、沒有 token", list.status === 200 && list.data.devices.length === 3 && list.data.devices.filter((d) => d.self).length === 1 && !JSON.stringify(list.data).includes(fam.token), JSON.stringify(list.data).slice(0, 300));
  const t0 = Date.now();
  const del = await call("DELETE", `/v1/families/${fam.familyId}/devices/${devX.deviceId}`, { token: fam.token });
  const fatal = await X.wait((m) => m && m.t === "fatal", { timeout: 3000 });
  const closed = await X.waitClose(3000);
  check("撤銷：200，被移除的那台立刻收到 fatal auth 並被關（4401）", wx && wx.t === "welcome" && del.status === 200 && fatal && fatal.code === "auth" && closed && closed.code === 4401, `${del.status} ${JSON.stringify(fatal)} ${JSON.stringify(closed)} ${Date.now() - t0}ms`);
  const X2 = new Client(fam.familyId);
  const again = await X2.hello(devX);
  check("撤銷：之後用同一把 token hello → fatal auth", again && again.code === "auth");
  const apiAgain = await call("POST", "/v1/pair", { token: devX.token, body: { familyId: fam.familyId } });
  check("撤銷：同一把 token 打 HTTP API → 401", apiAgain.status === 401);
  const list2 = await call("GET", `/v1/families/${fam.familyId}/devices`, { token: fam.token });
  check("撤銷：清單剩兩台", list2.data.devices.length === 2);
  const missing = await call("DELETE", `/v1/families/${fam.familyId}/devices/${randomHex(16)}`, { token: fam.token });
  check("撤銷不存在的裝置：404 device_not_found", missing.status === 404 && missing.data.error === "device_not_found");
  // 撤銷自己（停止雲端記帳）
  const devY = await pairDevice(fam, "停止的");
  const Y = new Client(fam.familyId);
  await Y.hello(devY);
  const self = await call("DELETE", "/v1/devices/self", { token: devY.token, body: { familyId: fam.familyId } });
  const yClosed = await Y.waitClose(3000);
  check("撤銷自己：200、自己的連線被關", self.status === 200 && yClosed && yClosed.code === 4401, `${self.status} ${JSON.stringify(yClosed)}`);
  const other = await A.op("addTransaction", { profileId: P1, kind: "allowance", amount: 1, operationId: "after-revoke-1" });
  check("撤銷別台不影響其他連線", other && other.ok);
}

// ---------- D12 重連風暴 ----------
{
  const famR = await newFamily();
  const replies = [];
  for (let i = 0; i < 21; i += 1) {
    const c = new Client(famR.familyId);
    replies.push(await c.hello(famR));
    c.close();
  }
  check("D12 同一台一分鐘 hello 20 次都 welcome，第 21 次 fatal too_frequent", replies.slice(0, 20).every((r) => r && r.t === "welcome") && replies[20] && replies[20].code === "too_frequent",
    replies.map((r) => (r ? r.t === "welcome" ? "w" : r.code : "null")).join(","));
  const devR = await pairDevice(famR);
  const other = new Client(famR.familyId);
  const r = await other.hello(devR);
  check("D12 別台不受影響", r && r.t === "welcome");
  other.close();
}

// 本機測試掛鉤（ALLOW_LOCAL=1）：test:stats 回 DO 解析帳本幾次（parses）、每月獎勵真的算了幾次（rewardChecks）、記憶體裡有沒有帳本（cached）
async function statsOf(client) {
  const from = client.log.length;
  client.send({ t: "test:stats" });
  return client.wait((m) => m && m.t === "test:stats", { from, timeout: 5000 });
}
async function evict(client) {
  const from = client.log.length;
  client.send({ t: "test:evict" });
  return client.wait((m) => m && m.t === "test:evicted", { from, timeout: 5000 });
}

// ---------- 未驗證的 hello 不可觸發帳本的讀列＋解析（先只查 devices 表驗 token） ----------
{
  const famH = await newFamily(inflateLedger(testLedger(), { activities: 300, noteChars: 200 }));
  const H = new Client(famH.familyId);
  await H.hello(famH);
  await evict(H);
  const s0 = await statsOf(H);
  const replies = [];
  for (const who of [{ token: randomHex(32), deviceId: famH.deviceId }, { token: famH.token, deviceId: randomHex(16) }, { token: "not-a-token", deviceId: famH.deviceId }]) {
    const c = new Client(famH.familyId);
    replies.push(await c.hello(who));
    c.close();
  }
  const s1 = await statsOf(H);
  check("未驗證的 hello（錯 token、token 對但 deviceId 錯、token 格式不對）：都 fatal auth",
    replies.every((r) => r && r.t === "fatal" && r.code === "auth"), JSON.stringify(replies));
  check("未驗證的 hello：DO 沒有讀帳本（parses 不變、記憶體裡還是沒有帳本）",
    s0 && s1 && s0.cached === false && s1.cached === false && s1.parses === s0.parses, `${JSON.stringify(s0)} → ${JSON.stringify(s1)}`);
  const ok = new Client(famH.familyId);
  const w = await ok.hello(famH);
  const s2 = await statsOf(H);
  check("驗過的 hello 才讀帳本：welcome、parses 剛好 +1", w && w.t === "welcome" && w.ledger && s2 && s2.cached === true && s2.parses === s1.parses + 1, `${JSON.stringify(s1)} → ${JSON.stringify(s2)}`);
  // HTTP API 的驗證（authDevice）也一樣：錯的 token、對的 token 都只查 devices 表，不讀帳本
  await evict(H);
  const s3 = await statsOf(H);
  const apiWrong = await call("GET", `/v1/families/${famH.familyId}/devices`, { token: randomHex(32) });
  const pairWrong = await call("POST", "/v1/pair", { token: randomHex(32), body: { familyId: famH.familyId } });
  const apiRight = await call("GET", `/v1/families/${famH.familyId}/devices`, { token: famH.token });
  const pairRight = await call("POST", "/v1/pair", { token: famH.token, body: { familyId: famH.familyId } });
  const s4 = await statsOf(H);
  check("HTTP API 的 token 驗證（裝置清單、要配對碼；錯的 401、對的 200／201）：DO 沒有讀帳本（parses 不變、記憶體裡還是沒有帳本）",
    apiWrong.status === 401 && pairWrong.status === 401 && apiRight.status === 200 && pairRight.status === 201
      && s3 && s4 && s3.cached === false && s4.cached === false && s4.parses === s3.parses, `${apiWrong.status} ${pairWrong.status} ${apiRight.status} ${pairRight.status} ${JSON.stringify(s3)} → ${JSON.stringify(s4)}`);
  ok.close(); H.close();
}

// ---------- 每月獎勵發不出去（帳本加上獎勵超過上限）：記下本月試過了，之後的 op 不重算；下一次 hello 再試 ----------
{
  const famW = await newFamily();
  const W = new Client(famW.familyId);
  const w0 = await W.hello(famW);
  const [k1, k2] = w0.ledger.profiles.map((p) => p.id);
  await W.op("addTransaction", { profileId: k1, kind: "allowance", amount: 1000, operationId: "rw-allow-1" });
  await W.op("addTransaction", { profileId: k2, kind: "allowance", amount: 1000, operationId: "rw-allow-2" });
  const current = W.lastLedger().ledger;
  // 帳本本身離上限只差 100 bytes；下個月兩位小朋友各一筆獎勵（各約 300 多 bytes）就會超過
  const nearCap = fitLedger(current, MAX_LEDGER_BYTES - 100, (ledger) => storedBytes(current, ledger));
  const put = await W.op("replaceLedger", { ledger: nearCap, reason: "撐到上限邊" });
  const next = nextMonthStart();
  const stored = W.lastLedger().ledger;
  const preview = computeOp(stored, { type: "monthlyRewards", input: {} }, { now: next.iso, newId: () => "preview" }, { system: true });
  check("獎勵失敗 前置：帳本離上限 100 bytes 存進去了；Node 先算過，下個月的獎勵會讓它超過上限",
    put && put.ok && Buffer.byteLength(JSON.stringify(stored)) === MAX_LEDGER_BYTES - 100 && preview.ok === false && preview.error === "帳本太大（多半是照片），雲端記帳存不進去",
    `${JSON.stringify(put).slice(0, 120)} ${Buffer.byteLength(JSON.stringify(stored))} ${JSON.stringify(preview).slice(0, 120)}`);
  W.close();
  const R1 = new Client(famW.familyId);
  const h1 = await R1.hello(famW, { testNow: next.iso });
  const c1 = await statsOf(R1);
  const failing = [];
  for (let i = 0; i < 3; i += 1) failing.push(await R1.op("addTransaction", { profileId: k1, kind: "spend", amount: 999999 }));
  const c2 = await statsOf(R1);
  check("獎勵失敗：下個月的 hello 照樣 welcome、帳本沒有多出獎勵", h1 && h1.t === "welcome" && !h1.ledger.activities.some((a) => a.kind === "reward"), JSON.stringify(h1).slice(0, 160));
  check("獎勵失敗：之後 3 個 op 都照常處理，每月獎勵沒有再算（rewardChecks 不變）",
    failing.every((a) => a && a.ok === false && a.error === "可花零用錢不夠喔") && c1 && c2 && c2.rewardChecks === c1.rewardChecks, `${JSON.stringify(c1)} → ${JSON.stringify(c2)}`);
  const R2 = new Client(famW.familyId);
  await R2.hello(famW, { testNow: next.iso });
  const c3 = await statsOf(R1);
  check("獎勵失敗：下一次 hello 再試一次（rewardChecks 剛好 +1），也沒有發出 by＝system 的 state",
    c3 && c3.rewardChecks === c2.rewardChecks + 1 && !R1.states().some((s) => s.by === "system") && !R2.states().some((s) => s.by === "system"), `${JSON.stringify(c2)} → ${JSON.stringify(c3)}`);
  R1.close(); R2.close();
  await call("DELETE", `/v1/families/${famW.familyId}`, { token: famW.token });
}

// ---------- 刪除到一半（deleting 已設、deleteAll 還沒做完）有 op 進來：一律拒絕，不寫進已刪除的家庭 ----------
// test:deleteDelay 讓 DO 在 deleteAll 之前多等 2 秒（只有 ALLOW_LOCAL=1）。原本開著的連線要等 deleteAll 成功之後才收到 fatal gone；
// 這段期間新開的連線送 hello＋op（不等 welcome），要拿到 gone，op 不能成功、也不能有 state。
let famX = null;
freshQuota();
{
  famX = await newFamily();
  const devX2 = await pairDevice(famX);
  const X = new Client(famX.familyId);
  await X.hello(famX);
  let from = X.log.length;
  X.send({ t: "test:deleteDelay", ms: 2000 });
  const armed = await X.wait((m) => m && m.t === "test:deleteDelay", { from, timeout: 5000 });
  const t0 = Date.now();
  const deleting = call("DELETE", `/v1/families/${famX.familyId}`, { token: famX.token });
  let goneAt = -1;
  const goneP = X.wait((m) => m && m.t === "fatal", { timeout: 6000 }).then((m) => { goneAt = Date.now() - t0; return m; });
  await sleep(300);   // 刪除已經開始（deleting＝true）、deleteAll 還沒做
  const late = new Client(famX.familyId);
  await late.opened;
  const lateOp = opId("del-late");
  late.send({ t: "hello", proto: 1, build: "test", token: devX2.token, deviceId: devX2.deviceId });
  late.send({ t: "op", opId: lateOp, type: "addTransaction", input: { profileId: famX.ledger.profiles[0].id, kind: "allowance", amount: 1, operationId: "del-late-allow" } });
  const sentAt = Date.now() - t0;
  await sleep(300);   // op 若被處理，ack／state 會在這段時間內到
  const del = await deleting;
  const took = Date.now() - t0;
  const gone = await goneP;
  const lateClosed = await late.waitClose(12000);
  check("刪除到一半 前置：延遲有設上、新連線的 hello＋op 在 deleteAll 之前就送出",
    armed && armed.ms === 2000 && sentAt < 1500 && took >= 2000, `armed ${JSON.stringify(armed)} sentAt ${sentAt}ms took ${took}ms`);
  check("刪除：原本開著的連線在 deleteAll 成功之後才收到 fatal gone（不是一開始就送）",
    gone && gone.code === "gone" && goneAt >= 2000, `gone ${JSON.stringify(gone)} at ${goneAt}ms took ${took}ms`);
  check("刪除到一半（刪除中）：新連線的 hello 被關、關閉碼 4503（不是 fatal：沒有 fatal 訊息），op 沒有 ok 的 ack、沒有 state",
    lateClosed && lateClosed.code === 4503 && !late.log.some((e) => e.data && (e.data.t === "fatal" || e.data.t === "state" || (e.data.t === "ack" && e.data.ok))),
    `${JSON.stringify(lateClosed)} | ${late.log.map((e) => e.raw.slice(0, 80)).join(" / ")}`);
  check("刪除到一半：刪除照樣 200", del.status === 200 && del.data.deleted === true, JSON.stringify(del.data));
  const after = new Client(famX.familyId);
  const r = await after.hello(devX2);
  check("刪除到一半：刪完之後 hello → fatal gone", r && r.t === "fatal" && r.code === "gone", JSON.stringify(r));
}

// ---------- D1（續）連上 10 秒沒 hello，下一次事件時被關 ----------
{
  const famI = await newFamily();
  const idle = new Client(famI.familyId);
  await idle.opened;
  await sleep(10_600);
  const poke = new Client(famI.familyId);
  await poke.hello(famI);
  // 伺服器當下就送出關閉框（用戶端 readyState 立刻變 CLOSING）；本機 workerd 要約 10 秒才把 TCP 收掉、close 事件才到
  const closing = await (async () => { for (let i = 0; i < 30 && idle.ws.readyState === 1; i += 1) await sleep(100); return idle.ws.readyState; })();
  const closed = await idle.waitClose(15000);
  check("D1 閒置那條在 3 秒內進入 CLOSING（伺服器已送出關閉）", closing >= 2, String(closing));
  check("D1 連上超過 10 秒沒 hello：下一次事件（別條連線的 hello）時被關（4408）", closed && closed.code === 4408, JSON.stringify(closed));
  poke.close();
}

// ---------- F2 op 速率：每台每分鐘 60、每小時 600；每家每天 3,000 ----------
freshQuota();
{
  const famQ = await newFamily();
  const Q = new Client(famQ.familyId);
  const wq = await Q.hello(famQ);
  const [k1] = wq.ledger.profiles.map((p) => p.id);
  const acks = [];
  for (let i = 0; i < 60; i += 1) acks.push(await Q.op("addTransaction", { profileId: k1, kind: "allowance", amount: 1, operationId: `rate-op-${i}` }));
  const revAt60 = Q.lastLedger().rev;
  const blockedId = opId("rate61");
  const blockedInput = { profileId: k1, kind: "allowance", amount: 1, operationId: "rate-op-60" };
  const from = Q.log.length;
  const blocked = await Q.op("addTransaction", blockedInput, blockedId);
  check("F2 同一台一分鐘內 60 個 op 都 ok；第 61 個回 retryable、retryAfter 1–60 秒、「記得太快了，請稍後再試」、帶 opId",
    acks.every((a) => a && a.ok) && blocked && blocked.ok === false && blocked.retryable === true && blocked.error === TOO_FAST && blocked.opId === blockedId
      && Number.isInteger(blocked.retryAfter) && blocked.retryAfter >= 1 && blocked.retryAfter <= 60, `${acks.filter((a) => a && a.ok).length} ${JSON.stringify(blocked)}`);
  check("F2 被擋的那個：沒有 state、帳本沒動", Q.states(from).length === 0 && Q.lastLedger().rev === revAt60);
  const devQ = await pairDevice(famQ);
  const Q2 = new Client(famQ.familyId);
  await Q2.hello(devQ);
  const other = await Q2.op("addTransaction", { profileId: k1, kind: "allowance", amount: 1, operationId: "rate-other" });
  check("F2 同一個家庭的別台不受影響（每台自己算）", other && other.ok === true && other.rev === revAt60 + 1, JSON.stringify(other));
  console.log(`INFO F2 等 ${blocked.retryAfter} 秒（retryAfter）看會不會恢復`);
  await sleep(blocked.retryAfter * 1000 + 500);
  const again = await Q.op("addTransaction", blockedInput, blockedId);
  check("F2 等 retryAfter 秒之後恢復：同一個 opId 重送這次套用（被擋的那次沒記進 ops、沒算進去重）",
    again && again.ok === true && again.rev === revAt60 + 2 && Q.lastLedger().ledger.activities.some((a) => a.operationId === "rate-op-60"), JSON.stringify(again));
  // 每小時 600：用掛鉤把這台的紀錄換成 600 筆「30 分鐘以前」（這一分鐘內是 0 筆）
  await Q.hook({ t: "test:opRate", fill: 600, ageMs: 30 * 60_000 });
  const hour = await Q.op("addTransaction", { profileId: k1, kind: "allowance", amount: 1, operationId: "rate-hour" });
  check("F2 一小時內已經 600 個（都在 30 分鐘前）：擋、retryAfter 約 1,800 秒", hour && hour.ok === false && hour.retryable === true && hour.error === TOO_FAST
    && hour.retryAfter >= 1795 && hour.retryAfter <= 1800, JSON.stringify(hour));
  await Q.hook({ t: "test:opRate", fill: 599, ageMs: 30 * 60_000 });
  const hour600 = await Q.op("addTransaction", { profileId: k1, kind: "allowance", amount: 1, operationId: "rate-hour" });
  check("F2 一小時內 599 個：第 600 個照常", hour600 && hour600.ok === true, JSON.stringify(hour600));
  await resetRate(Q);

  // 每天 3,000（台北日期；計數存在 meta.ops_day，跟 op 同一個交易寫）
  await Q.hook({ t: "test:opsToday", n: 2999 });
  const d3000 = await Q.op("addTransaction", { profileId: k1, kind: "allowance", amount: 1, operationId: "daily-3000" });
  const dailyId = opId("daily3001");
  const dailyInput = { profileId: k1, kind: "allowance", amount: 1, operationId: "daily-3001" };
  const d3001 = await Q.op("addTransaction", dailyInput, dailyId);
  const expectWait = Math.ceil(((Math.floor((Date.now() + 8 * 3_600_000) / 86_400_000) + 1) * 86_400_000 - 8 * 3_600_000 - Date.now()) / 1000);
  check("F2 每天：今天第 3,000 個照常、第 3,001 個 retryable「記得太快了」、retryAfter＝到台北午夜的秒數",
    d3000 && d3000.ok === true && d3001 && d3001.ok === false && d3001.retryable === true && d3001.error === TOO_FAST && Math.abs(d3001.retryAfter - expectWait) <= 5,
    `${JSON.stringify(d3000)} ${JSON.stringify(d3001)} expect ${expectWait}`);
  const strip = (a) => JSON.stringify({ ...a, timing: undefined });
  const replayed = await Q.op("addTransaction", {}, acks[0].opId);
  check("F2 每天：超過上限時，以前記過的 opId 重送照樣回原本的 ack（重送不算）", replayed && strip(replayed) === strip(acks[0]), `${strip(replayed)} vs ${strip(acks[0])}`);
  await evict(Q);
  const st = await statsOf(Q);
  check("F2 每天：今天的 op 數真的存進 meta（丟掉記憶體後讀回 3,000）", st && st.opsToday === 3000, JSON.stringify(st));
  const t = new Date(Date.now() + 8 * 3_600_000);
  const tomorrow = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() + 1, 1, 0, 0)).toISOString();   // 台北明天 09:00
  const QT = new Client(famQ.familyId);
  await QT.hello(famQ, { testNow: tomorrow });
  const nextDay = await QT.op("addTransaction", dailyInput, dailyId);
  check("F2 每天：到了隔天（台北日期），同一個 opId 重送就套用（被擋的那次沒記進 ops）",
    nextDay && nextDay.ok === true && QT.lastLedger().ledger.activities.some((a) => a.operationId === "daily-3001"), JSON.stringify(nextDay));
  for (const c of [Q, Q2, QT]) c.close();
}

// ---------- F3 層數：開啟的本文、op 訊息超過 64 層 → 「帳本格式不對」 ----------
{
  const nest = (n) => JSON.parse("[".repeat(n) + "]".repeat(n));
  const famE = await newFamily();
  const E = new Client(famE.familyId);
  const we = await E.hello(famE);
  const k1 = we.ledger.profiles[0].id;
  // op 訊息 {t, opId, type, input:{…, pad}} 的層數＝2＋pad 的層數
  const ok64 = await E.op("addTransaction", { profileId: k1, kind: "allowance", amount: 3, operationId: "deep-op-64", pad: nest(62) });
  check("F3 op 訊息剛好 64 層：照常處理", ok64 && ok64.ok === true, JSON.stringify(ok64));
  const id65 = opId("deep65");
  const input65 = { profileId: k1, kind: "allowance", amount: 3, operationId: "deep-op-65", pad: nest(63) };
  const revBefore = E.lastLedger().rev;
  const bad65 = await E.op("addTransaction", input65, id65);
  const bad65again = await E.op("addTransaction", input65, id65);
  check("F3 op 訊息 65 層：回「帳本格式不對」、不是 retryable、rev 不變；重送回同一句",
    bad65 && bad65.ok === false && bad65.error === "帳本格式不對" && !bad65.retryable && bad65.rev === revBefore && JSON.stringify(bad65again) === JSON.stringify(bad65)
      && !E.lastLedger().ledger.activities.some((a) => a.operationId === "deep-op-65"), `${JSON.stringify(bad65)} | ${JSON.stringify(bad65again)}`);
  const open = (pad) => call("POST", "/v1/families", { rawBody: JSON.stringify({ ledger: testLedger(), label: "深", pad }), headers: { "Content-Type": "application/json" } });
  const o64 = await open(nest(63));   // 本文層數＝1＋63
  const o65 = await open(nest(64));
  check("F3 開啟的本文剛好 64 層：201", o64.status === 201, `${o64.status} ${JSON.stringify(o64.data).slice(0, 120)}`);
  check("F3 開啟的本文 65 層：400 bad_ledger「帳本格式不對」", o65.status === 400 && o65.data.error === "bad_ledger" && o65.data.message === "帳本格式不對", `${o65.status} ${JSON.stringify(o65.data)}`);
  if (o64.status === 201) await call("DELETE", `/v1/families/${o64.data.familyId}`, { token: o64.data.token });
  E.close();
}

// ---------- F4 __proto__：記憶體帳本與存檔文字算出的每月獎勵要一樣 ----------
// replaceLedger 的帳本最上層帶 "__proto__":{"deletedRewardOperationIds":[下個月兩位的獎勵碼]}。沒剝掉的話，ledger-ops.js 的 Object.assign 會把它設成記憶體帳本的原型：
// 記憶體那份「看起來」兩位都領過了，存檔的文字卻沒有這個欄位。下個月的 hello 用記憶體那份算獎勵，跟用存檔文字算的比
{
  const famP = await newFamily();
  const P = new Client(famP.familyId);
  const wp = await P.hello(famP);
  const kids = wp.ledger.profiles.map((p) => p.id);
  for (const [i, k] of kids.entries()) await P.op("addTransaction", { profileId: k, kind: "allowance", amount: 1000, operationId: `proto-allow-${i}` });
  const next = nextMonthStart();
  const hidden = kids.map((k) => rewardOperationId(k, next.month));
  const marked = structuredClone(P.lastLedger().ledger);
  marked.zzTopMarker = 1;
  marked.profiles[0].zzKidMarker = 1;
  const ledgerText = JSON.stringify(marked)
    .replace('"zzTopMarker":1', `"__proto__":{"deletedRewardOperationIds":${JSON.stringify(hidden)}}`)
    .replace('"zzKidMarker":1', '"constructor":{"x":1},"prototype":2');
  const id = opId("proto");
  const from = P.log.length;
  P.send(`{"t":"op","opId":"${id}","type":"replaceLedger","input":{"ledger":${ledgerText}}}`);
  const ack = await P.wait((m) => m && m.t === "ack" && m.opId === id, { from });
  const stateEntry = P.log.slice(from).find((e) => e.data && e.data.t === "state" && e.data.opId === id);
  const storedText = stateEntry ? stateEntry.raw.replace(/^.*?"ledger":/, "").slice(0, -1) : "";
  const expected = storedText ? planMonthlySavingsRewards(JSON.parse(storedText), next.month).map((p) => p.operationId).sort() : [];
  check("F4 replaceLedger 帶 __proto__／constructor／prototype：ack ok，廣播（＝存檔）的帳本裡沒有這三個鍵；用它算下個月兩位都有獎勵",
    ack && ack.ok === true && storedText && !/"__proto__"|"constructor"|"prototype"/.test(storedText) && expected.length === kids.length, `${JSON.stringify(ack)} ${expected.length}`);
  P.close();
  const P2 = new Client(famP.familyId);
  const h = await P2.hello(famP, { testNow: next.iso });
  const got = h && h.ledger ? h.ledger.activities.filter((a) => a.kind === "reward" && String(a.operationId).endsWith(`:${next.month}`)).map((a) => a.operationId).sort() : [];
  check("F4 記憶體帳本算出的每月獎勵（下個月的 hello 發的）＝用存檔文字算的", JSON.stringify(got) === JSON.stringify(expected), `${JSON.stringify(got)} vs ${JSON.stringify(expected)}`);
  P2.close();
}

// ---------- F6 m1 commit 失敗：記憶體帳本不前進、回 retryable、存檔也退回 ----------
{
  const famC = await newFamily();
  const C = new Client(famC.familyId);
  const wc = await C.hello(famC);
  const k1 = wc.ledger.profiles[0].id;
  await C.op("addTransaction", { profileId: k1, kind: "allowance", amount: 10, operationId: "cf-op-0001" });
  const rev0 = C.lastLedger().rev;
  const s0 = await statsOf(C);
  const armed = await C.hook({ t: "test:failCommit" });
  const from = C.log.length;
  const failId = opId("cf");
  const failInput = { profileId: k1, kind: "allowance", amount: 5, operationId: "cf-op-0002" };
  const failed = await C.op("addTransaction", failInput, failId);
  check("F6 m1 commit 丟錯：回 retryable「雲端暫時存不進去，請稍後再試」、rev 不變、沒有 state",
    armed && failed && failed.ok === false && failed.retryable === true && failed.error === TEXT.retry && failed.rev === rev0 && C.states(from).length === 0, JSON.stringify(failed));
  const s1 = await statsOf(C);
  let f = C.log.length;
  C.send({ t: "resync" });
  const mem = await C.wait((m) => m && m.t === "welcome", { from: f });
  check("F6 m1 記憶體帳本沒前進：resync 仍是 rev0、沒有那一筆；今天的 op 數沒加",
    mem && mem.rev === rev0 && !mem.ledger.activities.some((a) => a.operationId === "cf-op-0002") && s1 && s0 && s1.opsToday === s0.opsToday, `${mem && mem.rev} ${JSON.stringify(s0)} ${JSON.stringify(s1)}`);
  await evict(C);
  f = C.log.length;
  C.send({ t: "resync" });
  const disk = await C.wait((m) => m && m.t === "welcome", { from: f });
  const s2 = await statsOf(C);
  check("F6 m1 存檔也退回了：丟掉記憶體後從 SQLite 讀回仍是 rev0、沒有那一筆；meta 的 op 數也沒加",
    disk && disk.rev === rev0 && !disk.ledger.activities.some((a) => a.operationId === "cf-op-0002") && s2 && s2.opsToday === s0.opsToday, `${disk && disk.rev} ${JSON.stringify(s2)}`);
  const retry = await C.op("addTransaction", failInput, failId);
  check("F6 m1 同一個 opId 再送：這次套用（失敗那次沒記進 ops）", retry && retry.ok === true && retry.rev === rev0 + 1, JSON.stringify(retry));
  C.close();
}

// ---------- F6 m3 撤銷後，同一條連線上已經排隊的 op 不被套用 ----------
// test:revokeMe（只有 ALLOW_LOCAL=1）在 X 自己的連線上呼叫跟 HTTP 撤銷同一支 revokeNow；後面 5 個 op 跟它在同一個 tick 送出，DO 處理撤銷時它們已經在排隊
{
  const famV = await newFamily();
  const devV = await pairDevice(famV);
  const V = new Client(famV.familyId);
  const wv = await V.hello(famV);
  const X = new Client(famV.familyId);
  await X.hello(devV);
  const k1 = wv.ledger.profiles[0].id;
  const fromV = V.log.length;
  const fromX = X.log.length;
  X.send({ t: "test:revokeMe" });
  for (let i = 0; i < 5; i += 1) X.send({ t: "op", opId: `rv-${i}-${Date.now().toString(36)}`, type: "addTransaction", input: { profileId: k1, kind: "allowance", amount: 1, operationId: `rv-allow-${i}` } });
  const fatal = await X.wait((m) => m && m.t === "fatal", { from: fromX, timeout: 3000 });
  await sleep(800);
  const f = V.log.length;
  V.send({ t: "resync" });
  const r = await V.wait((m) => m && m.t === "welcome", { from: f });
  const applied = r && r.ledger ? r.ledger.activities.filter((a) => String(a.operationId).startsWith("rv-allow-")).length : -1;
  console.log(`INFO m3：撤銷之後 X 那條連線收到 ${X.log.slice(fromX).map((e) => (e.data && e.data.t) || e.raw.slice(0, 20)).join(",")}`);
  check("F6 m3 撤銷後同一條連線已排隊的 5 個 op：一個都沒套用（另一台的帳本沒有、沒有 state、X 沒拿到 ok 的 ack）",
    fatal && fatal.code === "auth" && applied === 0 && V.states(fromV).length === 0 && !X.log.slice(fromX).some((e) => e.data && e.data.t === "ack" && e.data.ok),
    `fatal ${JSON.stringify(fatal)} applied ${applied}`);
  V.close();
}

// ---------- N1 只送錯誤 op（帳本一直沒改）：ops 照樣會清掉 30 天以前的 ----------
// 以前清 ops 只在「有改到帳本」的交易裡做：一直送失敗的 op 就一直累積。現在兩條路都清；ops 的時間與清的基準都用這條連線的時鐘（testNow）
{
  const famN = await newFamily();
  const N = new Client(famN.familyId);
  const wn = await N.hello(famN);
  const k1 = wn.ledger.profiles[0].id;
  const oldId = opId("prune-old");
  const first = await N.op("addTransaction", { profileId: k1, kind: "spend", amount: 999999 }, oldId);
  const replay = await N.op("addTransaction", { profileId: k1, kind: "allowance", amount: 1, operationId: "prune-allow" }, oldId);
  check("N1 前置：錯誤 op 記進 ops，同一個 opId 換成合法的 input 重送仍回那句錯", first && first.ok === false && replay && JSON.stringify(replay) === JSON.stringify(first), `${JSON.stringify(first)} ${JSON.stringify(replay)}`);
  N.close();
  const later = new Date(Date.now() + 31 * 86_400_000).toISOString();
  const L = new Client(famN.familyId);
  await L.hello(famN, { testNow: later });
  const trigger = await L.op("addTransaction", { profileId: k1, kind: "spend", amount: 999999 });
  const after = await L.op("addTransaction", { profileId: k1, kind: "allowance", amount: 1, operationId: "prune-allow" }, oldId);
  check("N1 31 天後再送一個錯誤 op（帳本沒改）→ 30 天前的那一列被清掉：同一個 opId 重送這次真的套用",
    trigger && trigger.ok === false && after && after.ok === true && L.lastLedger().ledger.activities.some((a) => a.operationId === "prune-allow"), `${JSON.stringify(trigger)} ${JSON.stringify(after)}`);
  const big = await L.op("applyQuotes", { profileId: k1, quotes: [], unavailableSymbols: Array(51).fill("0050") });
  check("N1 applyQuotes 的 unavailableSymbols 51 個 → 「送出的資料格式不對」、不是 retryable", big && big.ok === false && big.error === TEXT.badInput && !big.retryable, JSON.stringify(big));
  L.close();
}

// ---------- F7 deleteAll 失敗：不送 gone、回 500 中文；家庭照常 ----------
freshQuota();
{
  const famF = await newFamily();
  const devF = await pairDevice(famF);
  const F1 = new Client(famF.familyId);
  const wf = await F1.hello(famF);
  const F2 = new Client(famF.familyId);
  await F2.hello(devF);
  const pair = await call("POST", "/v1/pair", { token: famF.token, body: { familyId: famF.familyId } });
  const armed = await F1.hook({ t: "test:failDelete" });
  const delayed = await F1.hook({ t: "test:deleteDelay", ms: 2000 });   // 刪除中的窗口拉長 2 秒，最後 deleteAll 失敗
  const from1 = F1.log.length;
  const from2 = F2.log.length;
  const deleting = call("DELETE", `/v1/families/${famF.familyId}`, { token: famF.token });
  await sleep(300);
  // 刪除中（N4）：已連線的 op → retryable、不記 ops；新的 hello → 4503（非 fatal）；配對碼不燒；要驗 token 的 HTTP → 503
  const busyId = opId("busy");
  const busyInput = { profileId: wf.ledger.profiles[0].id, kind: "allowance", amount: 3, operationId: "fd-busy-0001" };
  const busy = await F1.op("addTransaction", busyInput, busyId);
  const H = new Client(famF.familyId);
  const helloDuring = H.hello(devF);
  const claimBusy = await call("POST", "/v1/pair/claim", { body: { code: pair.data.code, label: "刪除中" } });
  const listBusy = await call("GET", `/v1/families/${famF.familyId}/devices`, { token: famF.token });
  const del = await deleting;
  await helloDuring;
  const hClosed = await H.waitClose(12000);
  check("N4 刪除中：已連線送 op → { ok:false, retryable:true, retryAfter:5, 「雲端正在處理，請稍後再試」 }、沒有 rev、沒有 state",
    delayed && busy && busy.ok === false && busy.retryable === true && busy.retryAfter === 5 && busy.error === "雲端正在處理，請稍後再試" && !("rev" in busy)
      && F1.states(from1).length === 0, JSON.stringify(busy));
  check("N4 刪除中：新連線的 hello 被關、關閉碼 4503、沒有 fatal 訊息", hClosed && hClosed.code === 4503 && !H.log.some((e) => e.data && e.data.t === "fatal"),
    `${JSON.stringify(hClosed)} ${H.log.map((e) => e.raw.slice(0, 80)).join(" / ")}`);
  check("N4 刪除中：用配對碼加入 → 503 family_busy、附 retryAfter 5 與 Retry-After；裝置清單 → 503",
    claimBusy.status === 503 && claimBusy.data.error === "family_busy" && claimBusy.data.retryAfter === 5 && claimBusy.headers.get("retry-after") === "5" && listBusy.status === 503,
    `${claimBusy.status} ${JSON.stringify(claimBusy.data)} ${listBusy.status}`);
  check("F7 deleteAll 失敗：500 delete_failed、中文訊息、不帶 stack",
    armed && del.status === 500 && del.data.error === "delete_failed" && /[一-鿿]/.test(del.data.message) && !/stack|Error:/.test(del.text), `${del.status} ${del.text}`);
  check("F7 deleteAll 失敗：兩條連線都沒收到 fatal gone、都還開著",
    ![...F1.log.slice(from1), ...F2.log.slice(from2)].some((e) => e.data && e.data.t === "fatal") && !F1.closed && !F2.closed);
  const after = await F1.op("addTransaction", { profileId: wf.ledger.profiles[0].id, kind: "allowance", amount: 2, operationId: "fd-after" });
  const claim = await call("POST", "/v1/pair/claim", { body: { code: pair.data.code, label: "刪除失敗後" } });
  check("F7 deleteAll 失敗：家庭照常可以記帳、D1 的配對碼還在（刪除中那次沒燒掉，現在領得到）", after && after.ok === true && claim.status === 200, `${JSON.stringify(after)} ${claim.status}`);
  const busyAgain = await F1.op("addTransaction", busyInput, busyId);
  const H2 = new Client(famF.familyId);
  const h2 = await H2.hello(devF);
  check("N4 刪除失敗之後：刪除中被擋的那個 opId 重送這次套用（當時沒記 ops）、新的 hello 照常 welcome",
    busyAgain && busyAgain.ok === true && h2 && h2.t === "welcome" && h2.ledger.activities.some((a) => a.operationId === "fd-busy-0001"), `${JSON.stringify(busyAgain)} ${h2 && h2.t}`);
  H2.close();
  const del2 = await call("DELETE", `/v1/families/${famF.familyId}`, { token: famF.token });
  const g1 = await F1.wait((m) => m && m.t === "fatal", { from: from1, timeout: 3000 });
  const g2 = await F2.wait((m) => m && m.t === "fatal", { from: from2, timeout: 3000 });
  check("F7 再刪一次：200、兩條連線都收到 fatal gone", del2.status === 200 && g1 && g1.code === "gone" && g2 && g2.code === "gone", `${del2.status} ${JSON.stringify(g1)} ${JSON.stringify(g2)}`);
}

// ---------- Origin ----------
function rawUpgrade(path, origin) {
  return new Promise((resolve) => {
    const url = new URL(BASE + path);
    const req = http.request({ host: url.hostname, port: url.port, path: url.pathname, headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": Buffer.from(randomHex(8)).toString("base64"), ...(origin ? { Origin: origin } : {}) } });
    req.on("upgrade", (res, socket) => { socket.destroy(); resolve(res.statusCode); });
    req.on("response", (res) => { res.resume(); resolve(res.statusCode); });
    req.on("error", () => resolve(-1));
    req.end();
  });
}
check("Origin：白名單以外的網站開 WebSocket → 403", (await rawUpgrade(`/v1/families/${fam.familyId}/ws`, "https://evil.example")) === 403);
check("Origin：本機（ALLOW_LOCAL=1）開 WebSocket → 101", (await rawUpgrade(`/v1/families/${fam.familyId}/ws`, "http://127.0.0.1:5173")) === 101);
check("Origin：正式網域開 WebSocket → 101", (await rawUpgrade(`/v1/families/${fam.familyId}/ws`, "https://island.sanbaofang.com")) === 101);
check("Origin：ianyclin.github.io 不在白名單 → 403", (await rawUpgrade(`/v1/families/${fam.familyId}/ws`, "https://ianyclin.github.io")) === 403);

// ---------- 孩子裝置：op 白名單每一項准／不准、不准的記進 ops（重送回同一句）、帳本不動；家長照舊 ----------
freshQuota();
{
  const famC = await newFamily(testLedger(["阿甲", "阿乙", "阿丙"]));
  const P = new Client(famC.familyId);
  const wP = await P.hello(famC);
  const kidDev = await pairDevice(famC, "孩子的平板", "child");
  const K = new Client(famC.familyId);
  const wK = await K.hello(kidDev);
  check("孩子裝置：配對、hello → welcome role child（家長的 welcome role parent）", wK && wK.t === "welcome" && wK.role === "child" && wP && wP.role === "parent", `${wK && wK.role} / ${wP && wP.role}`);
  const kidA = wK.ledger.profiles[0].id;
  await P.op("addTransaction", { profileId: kidA, kind: "allowance", amount: 1000, operationId: "child-seed-allow" });
  const CHILD = TEXT.childDevice;
  const revNow = () => P.lastLedger().rev;
  const allowed = async (label, type, input) => {
    const before = revNow();
    const fromP = P.log.length;
    const ack = await K.op(type, input);
    const seen = await P.wait((m) => m && m.t === "state" && m.rev === before + 1, { from: fromP, timeout: 3000 });
    check(`孩子裝置准：${label}`, ack && ack.ok === true && ack.rev === before + 1 && seen && seen.by === kidDev.deviceId, `${JSON.stringify(ack)} 家長收到 ${seen ? `rev ${seen.rev} by ${seen.by === kidDev.deviceId ? "孩子的平板" : seen.by}` : "沒有"}`);
    return ack;
  };
  const deniedIds = [];
  const denied = async (label, type, input) => {
    const before = revNow();
    const id = opId("child-no");
    const ack = await K.op(type, input, id);
    await sleep(30);
    check(`孩子裝置不准：${label} → ack ok:false「這台是孩子裝置，…」、帳本不動`, ack && ack.ok === false && ack.error === CHILD && !ack.retryable && revNow() === before && ack.rev === before, JSON.stringify(ack));
    deniedIds.push([id, type, input, ack]);
    return ack;
  };
  // 准的六項（照 docs/js/child-device.js）
  await allowed("存錢申請（updateSavingsTransfer request）", "updateSavingsTransfer", { action: "request", profileId: kidA, amount: 30, operationId: "child-save-1" });
  await allowed("認領家庭專案（updateFamilyProject claim）", "updateFamilyProject", { action: "claim", projectId: "project-toys", profileId: kidA });
  await allowed("回報專案完成（updateFamilyProject submit）", "updateFamilyProject", { action: "submit", projectId: "project-toys", profileId: kidA });
  await allowed("建立夢想（updateDreamJar create）", "updateDreamJar", { action: "create", profileId: kidA, title: "腳踏車", kind: "short", targetAmount: 500 });
  await allowed("選樹種（updateGardenSpecies）", "updateGardenSpecies", { profileId: kidA, gardenSpecies: "pine" });
  // 月份依測試時鐘算上個月（K 的 hello 沒帶 testNow，雲端用伺服器時間；跟這支 Node 同一台機器、同一個台北日期）
  const prevMonth = (() => { const [y, m] = taipeiDate().slice(0, 7).split("-").map(Number); const i = y * 12 + m - 2; return `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`; })();
  await allowed(`寫每月回顧（saveMonthlyReflection，上個月 ${prevMonth}）`, "saveMonthlyReflection", { profileId: kidA, month: prevMonth, proudText: "有存錢", changeText: "", planText: "" });
  const led = P.lastLedger().ledger;
  const transferId = led.savingsTransfers[0].id;
  const dreamId = led.dreamJars[0].id;
  const activityId = led.activities[0].id;
  // 不准的：每個 OP_TYPES（monthlyRewards 另外一條）與每個要操作碼的 action。input 都是家長送得進去的形狀
  await denied("記零用錢（addTransaction allowance）", "addTransaction", { profileId: kidA, kind: "allowance", amount: 100, operationId: "child-try-allow" });
  await denied("記花費（addTransaction spend）", "addTransaction", { profileId: kidA, kind: "spend", amount: 10, label: "糖果", operationId: "child-try-spend" });
  await denied("記獎勵（addTransaction reward）", "addTransaction", { profileId: kidA, kind: "reward", amount: 10, operationId: "child-try-reward" });
  await denied("核准存錢申請（approve）", "updateSavingsTransfer", { action: "approve", transferId });
  await denied("不核准存錢申請（reject）", "updateSavingsTransfer", { action: "reject", transferId });
  await denied("發布專案（create）", "updateFamilyProject", { action: "create", title: "洗碗一週", description: "每天晚餐後洗碗", reward: 50 });
  await denied("修改專案（update）", "updateFamilyProject", { action: "update", projectId: "project-snacks", title: "規劃點心", description: "列出想買的點心", reward: 40 });
  await denied("確認專案完成（approve）", "updateFamilyProject", { action: "approve", projectId: "project-toys" });
  await denied("編輯夢想（update）", "updateDreamJar", { action: "update", profileId: kidA, dreamId, title: "新腳踏車", kind: "short", targetAmount: 600 });
  await denied("開始夢想（activate）", "updateDreamJar", { action: "activate", profileId: kidA, dreamId });
  await denied("完成夢想（complete）", "updateDreamJar", { action: "complete", profileId: kidA, dreamId });
  await denied("刪除夢想（delete）", "updateDreamJar", { action: "delete", profileId: kidA, dreamId });
  await denied("改已完成夢想的紀錄（update-completed）", "updateDreamJar", { action: "update-completed", profileId: kidA, dreamId, title: "腳踏車", kind: "short", targetAmount: 500, completedAmount: 500, createdAt: "2026-01-01T00:00:00Z", completedAt: "2026-02-01T00:00:00Z" });
  await denied("不認得的 action", "updateFamilyProject", { action: "takeover", projectId: "project-snacks", profileId: kidA });
  await denied("設定撲滿餘額", "setPiggyBankBalance", { profileId: kidA, balance: 9999 });
  await denied("改紀錄", "updateActivityRecord", { action: "delete", activityId });
  await denied("改預先儲蓄比例", "updateSavingsRate", { savingsRate: 10 });
  await denied("改孩子資料", "updateProfile", { profileId: kidA, name: "阿丁" });
  await denied("新增孩子", "addProfile", { name: "阿戊" });
  await denied("移除孩子", "removeProfile", { profileId: kidA });
  await denied("投資買入", "addInvestmentPurchase", { profileId: kidA, symbol: "0050", name: "元大台灣 50", category: "ETF", units: 1, totalCost: 100, operationId: "child-try-buy" });
  await denied("作廢買入", "voidInvestmentPurchase", { purchaseId: "x" });
  await denied("修正買入", "correctInvestmentPurchase", { purchaseId: "x", units: 1, totalCost: 1 });
  await denied("改市值", "updateHoldingMarketValue", { holdingId: "x", marketValue: 1 });
  await denied("行情寫入（applyQuotes）", "applyQuotes", { holdingIds: [], quotes: [], unavailableSymbols: [] });
  await denied("過年收成", "recordAnnualHarvest", { profileId: kidA, holdingId: "x", soldUnits: 1, netProceeds: 1 });
  await denied("作廢收成", "voidAnnualHarvest", { harvestId: "x" });
  await denied("修正收成", "correctAnnualHarvest", { harvestId: "x", soldUnits: 1, netProceeds: 1 });
  await denied("常用投資標的", "updateInvestmentPreset", { action: "create", symbol: "006208", name: "富邦台50", category: "ETF" });
  await denied("換整份帳本（replaceLedger）", "replaceLedger", { ledger: led, reason: "孩子想換" });
  const rewards = await K.op("monthlyRewards", {});
  check("孩子裝置送 monthlyRewards：照舊回「每月存錢獎勵由雲端自動發放」（裝置一律不准，跟角色無關）", rewards && rewards.ok === false && rewards.error === TEXT.rewardsBySystem, JSON.stringify(rewards));
  // 重送：同一個 opId 回存起來的同一句（記進 ops 了，不重算）
  const replays = [];
  for (const [id, type, input, first] of deniedIds.slice(0, 5)) replays.push(JSON.stringify(await K.op(type, input, id)) === JSON.stringify(first));
  check("孩子裝置不准的 op 重送：回存起來的同一則 ack（逐字相同）", replays.every(Boolean), replays.join(","));
  {
    // ops 表在 DO 的 SQLite 裡，Node 讀不到；改用「家長拿同一個 opId 送」驗它真的記住了：家長送出也只會拿到孩子那次存下的結果
    const [firstId, firstType, firstInput, firstAck] = deniedIds[0];
    const parentReplay = await P.op(firstType, firstInput, firstId);
    check("孩子裝置不准的 op 記進 ops：家長用同一個 opId 送也回那一句（不會被當成新的一筆套用）", parentReplay && JSON.stringify(parentReplay) === JSON.stringify(firstAck), JSON.stringify(parentReplay));
  }
  {
    // 2026-12 孩子裝置驗收：被白名單擋下的 op 不算進這個家庭每天 3,000 個；准的照算
    await resetRate(K); await resetRate(P);   // 前面已經送了很多個：清掉每分鐘的紀錄，免得撞到 60 個
    const s0 = await K.hook({ t: "test:stats" });
    for (let i = 0; i < 3; i += 1) await denied(`額度：記零用錢第 ${i + 1} 次`, "addTransaction", { profileId: kidA, kind: "allowance", amount: 5, operationId: `child-quota-${i}` });
    const s1 = await K.hook({ t: "test:stats" });
    await allowed("額度：選樹種（准的照算）", "updateGardenSpecies", { profileId: kidA, gardenSpecies: "cherry" });
    const s2 = await K.hook({ t: "test:stats" });
    await K.hook({ t: "test:evict" });   // 丟掉記憶體副本，改從 meta 讀回：擋下的那幾個也沒有寫進 meta
    const s3 = await K.hook({ t: "test:stats" });
    check("孩子裝置被擋的 op 不佔全家每日額度（擋 3 個 +0、准 1 個 +1、從 meta 讀回也一樣）",
      s0 && s1 && s2 && s3 && s1.opsToday === s0.opsToday && s2.opsToday === s0.opsToday + 1 && s3.opsToday === s2.opsToday, JSON.stringify([s0, s1, s2, s3].map((s) => s && s.opsToday)));
    // 全家今天剛好 3,000：孩子被擋的 op 先收到「太快」（每日檢查在白名單之前，這個順序沒改）
    await K.hook({ t: "test:opsToday", n: 3000 });
    const full = await K.op("addTransaction", { profileId: kidA, kind: "allowance", amount: 5, operationId: "child-quota-full" });
    check("全家今天滿 3,000：孩子裝置的 op 回「太快」（retryable、不記 ops）", full && full.ok === false && full.retryable === true && full.error === TOO_FAST, JSON.stringify(full));
    await K.hook({ t: "test:opsToday", n: s3 ? s3.opsToday : 0 });
  }
  {
    // 2026-12 孩子裝置驗收：回顧的月份只收 01–12、本月往前 24 個月到本月（家長、孩子裝置一樣）
    const nowMonth = taipeiDate().slice(0, 7);
    const shift = (month, n) => { const i = Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1 + n; return `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`; };
    const bad = [`${nowMonth.slice(0, 4)}-13`, `${nowMonth.slice(0, 4)}-00`, shift(nowMonth, -25), shift(nowMonth, 1)];
    for (const [name, client] of [["孩子裝置", K], ["家長裝置", P]]) {
      await sleep(100);   // 上一輪 K 的那一筆廣播到 P 的時間
      const before = revNow();
      const acks = [];
      for (const month of bad) acks.push(await client.op("saveMonthlyReflection", { profileId: kidA, month, proudText: "月份不對" }));
      check(`${name}寫回顧：13 月、00 月、25 個月前、下個月都回「回顧的月份不對」、帳本不動`,
        acks.every((a) => a && a.ok === false && a.error === "回顧的月份不對") && revNow() === before, `${bad.join(",")} → ${acks.map((a) => JSON.stringify(a)).join(" | ")}`);
      const edge = await client.op("saveMonthlyReflection", { profileId: kidA, month: shift(nowMonth, -24), proudText: `${name}兩年前` });
      check(`${name}寫回顧：剛好 24 個月前收`, edge && edge.ok === true, JSON.stringify(edge));
    }
    // 2026-12 孩子裝置驗收：create 不讀 dreamId（孩子裝置拿進行中長期夢想的 id 夾帶也建不出第二個）
    const longMade = await K.op("updateDreamJar", { action: "create", profileId: kidA, title: "長期存錢", kind: "long", targetAmount: 3000 });
    const longId = K.lastLedger().ledger.dreamJars.find((d) => d.title === "長期存錢" && d.status === "active");   // 同一條連線上 state 一定在 ack 之前
    const before = K.lastLedger().rev;
    const sneaky = await K.op("updateDreamJar", { action: "create", profileId: kidA, title: "第二個長期", kind: "long", targetAmount: 3000, dreamId: longId && longId.id });
    check("孩子裝置 create 夾帶進行中長期夢想的 dreamId：照樣回「長期夢想同時只能有一個…」、帳本不動",
      longMade && longMade.ok === true && Boolean(longId) && sneaky && sneaky.ok === false && sneaky.error === "長期夢想同時只能有一個；請先完成或編輯目前的長期夢想" && sneaky.rev === before && K.lastLedger().rev === before, JSON.stringify(sneaky));
    await sleep(100);   // 讓 P 收齊，後面「家長照舊」用 P 的帳本
  }
  // 家長照舊：同樣的 input 家長送得進去
  const pTx = await P.op("addTransaction", { profileId: kidA, kind: "allowance", amount: 100, operationId: "child-parent-allow" });
  const pApprove = await P.op("updateSavingsTransfer", { action: "approve", transferId });
  const pProject = await P.op("updateFamilyProject", { action: "approve", projectId: "project-toys" });
  check("家長照舊：記零用錢、核准存錢申請、確認專案完成都套用", [pTx, pApprove, pProject].every((a) => a && a.ok === true), [pTx, pApprove, pProject].map((a) => JSON.stringify(a)).join(" | "));
  const lastK = K.lastLedger();
  check("家長核准之後：孩子裝置也收到新帳本（存錢申請已核准、rev 跟家長的一樣）", lastK && lastK.rev === P.lastLedger().rev && lastK.ledger.savingsTransfers[0].status === "approved", `${lastK && lastK.rev} / ${P.lastLedger().rev}`);
  {
    // v35：fatal auth／gone 附上那台裝置的角色（用戶端據此決定怎麼離開；v30 領走孩子碼、role 沒寫回的那台也走孩子裝置的路）
    const fromK = K.log.length;
    const rmK = await call("DELETE", `/v1/families/${famC.familyId}/devices/${kidDev.deviceId}`, { token: famC.token });
    const fK = await K.wait((m) => m && m.t === "fatal", { from: fromK, timeout: 3000 });
    check("v35 家長移除孩子裝置：開著的連線收到 fatal auth 帶 role child", rmK.status === 200 && fK && fK.code === "auth" && fK.role === "child", JSON.stringify(fK));
    const K2 = new Client(famC.familyId);
    const again = await K2.hello(kidDev);
    check("v35 被移除的孩子裝置再 hello：fatal auth 帶 role child（token 對得上這台，只是被撤銷了）", again && again.t === "fatal" && again.code === "auth" && again.role === "child", JSON.stringify(again));
    K2.close();
    const stranger = new Client(famC.familyId);
    const wrong = await stranger.hello({ deviceId: kidDev.deviceId, token: randomHex(32) });
    check("v35 token 對不上的 hello：fatal auth 不附 role", wrong && wrong.t === "fatal" && wrong.code === "auth" && !("role" in wrong), JSON.stringify(wrong));
    stranger.close();
    const parent2 = await pairDevice(famC, "第二台家長");
    const P2 = new Client(famC.familyId);
    await P2.hello(parent2);
    const kid2 = await pairDevice(famC, "第二台孩子平板", "child");
    const K3 = new Client(famC.familyId);
    await K3.hello(kid2);
    const fromP2 = P2.log.length;
    await call("DELETE", `/v1/families/${famC.familyId}/devices/${parent2.deviceId}`, { token: famC.token });
    const fP2 = await P2.wait((m) => m && m.t === "fatal", { from: fromP2, timeout: 3000 });
    check("v35 家長移除另一台家長裝置：fatal auth 帶 role parent", fP2 && fP2.code === "auth" && fP2.role === "parent", JSON.stringify(fP2));
    const fromK3 = K3.log.length;
    const fromP = P.log.length;
    const del = await call("DELETE", `/v1/families/${famC.familyId}`, { token: famC.token });
    const gK3 = await K3.wait((m) => m && m.t === "fatal", { from: fromK3, timeout: 3000 });
    const gP = await P.wait((m) => m && m.t === "fatal", { from: fromP, timeout: 3000 });
    check("v35 刪除家庭：開著的孩子裝置收到 gone 帶 role child、家長的帶 role parent", del.status === 200 && gK3 && gK3.code === "gone" && gK3.role === "child" && gP && gP.code === "gone" && gP.role === "parent",
      `${JSON.stringify(gK3)} ${JSON.stringify(gP)}`);
    const late = new Client(famC.familyId);
    const lateHello = await late.hello(kid2);
    check("v35 刪除之後才 hello：fatal gone 不附 role（表已經不在，查不到這台）", lateHello && lateHello.t === "fatal" && lateHello.code === "gone" && !("role" in lateHello), JSON.stringify(lateHello));
    late.close(); P2.close(); K3.close();
  }
  P.close(); K.close();
}

// ---------- 已部署的家庭就地升級：devices 表改回沒有 role 的樣子，重開 wrangler 之後 restart.test.mjs 檢查 ----------
freshQuota();
const famLegacy = await newFamily();
const legacyB = await pairDevice(famLegacy, "舊的第二台");
{
  const L = new Client(famLegacy.familyId);
  await L.hello(famLegacy);
  const back = await L.hook({ t: "test:legacyDevices" });
  check("舊表模擬：devices 表重建成沒有 role 欄的樣子（restart.test.mjs 重開後檢查就地升級）",
    back && typeof back.sql === "string" && back.sql.includes("revoked_at") && !/\brole\b/.test(back.sql), JSON.stringify(back));
  L.close();
}

// ---------- 2026-12 升級保險：devices 表沒有 role 欄、ALTER 又失敗（test:upgradeDevices failAlter）時，家長照常、孩子碼加不進來 ----------
freshQuota();
{
  const famNR = await newFamily(testLedger(["阿甲"]), { label: "升級失敗的第一台" });
  const secondNR = await pairDevice(famNR, "升級失敗的第二台");
  const N = new Client(famNR.familyId);
  await N.hello(famNR);
  const back = await N.hook({ t: "test:legacyDevices" });
  const up = await N.hook({ t: "test:upgradeDevices", failAlter: true });
  check("升級保險：表改回沒有 role 欄、模擬 ALTER 失敗 → noRoleColumn true、表還是沒有 role 欄",
    back && !/\brole\b/.test(back.sql || "") && up && up.noRoleColumn === true && !/\brole\b/.test(up.sql || ""), JSON.stringify(up));
  N.close();
  // 家長照常：hello（role parent）、記帳、裝置清單（兩台都是 parent）、要家長碼、領家長碼
  const N2 = new Client(famNR.familyId);
  const w2 = await N2.hello(secondNR);
  const tx = await N2.op("addTransaction", { profileId: w2 && w2.ledger ? w2.ledger.profiles[0].id : "x", kind: "allowance", amount: 100, operationId: "noRole-allow-1" });
  check("升級保險：舊裝置 hello → welcome role parent、記零用錢照常", w2 && w2.t === "welcome" && w2.role === "parent" && tx && tx.ok === true, `${JSON.stringify(w2).slice(0, 120)} ${JSON.stringify(tx)}`);
  const list0 = await call("GET", `/v1/families/${famNR.familyId}/devices`, { token: famNR.token });
  check("升級保險：裝置清單照常、兩台都是 role parent", list0.status === 200 && list0.data.devices.length === 2 && list0.data.devices.every((d) => d.role === "parent"), JSON.stringify(list0.data));
  const third = await pairDevice(famNR, "升級失敗後加入的家長");
  const N3 = new Client(famNR.familyId);
  const w3 = await N3.hello(third);
  check("升級保險：家長碼照常領得到、新裝置 hello → role parent", third.status === 200 && w3 && w3.t === "welcome" && w3.role === "parent", `${third.status} ${w3 && w3.role}`);
  // 孩子碼：雲端發得出碼（D1 有 role），但 DO 不把它當家長裝置加進來
  const kidTry = await pairDevice(famNR, "升級失敗時的孩子平板", "child");
  const list1 = await call("GET", `/v1/families/${famNR.familyId}/devices`, { token: famNR.token });
  check("升級保險：沒有 role 欄時領孩子碼失敗（500，不會變成家長裝置）、裝置清單沒有多一台",
    kidTry.status === 500 && !kidTry.token && list1.status === 200 && list1.data.devices.length === 3 && !list1.data.devices.some((d) => d.label === "升級失敗時的孩子平板"), `${kidTry.status} ${list1.data.devices.map((d) => d.label).join("、")}`);
  const revokeOld = await call("DELETE", `/v1/families/${famNR.familyId}/devices/${third.deviceId}`, { token: famNR.token });
  check("升級保險：家長移除裝置照常", revokeOld.status === 200, String(revokeOld.status));
  N2.close(); N3.close();
}

// ---------- D14 刪除（同一個 instance） ----------
const famD = await newFamily();
{
  const D1c = new Client(famD.familyId);
  const devD = await pairDevice(famD);
  const D2c = new Client(famD.familyId);
  await D1c.hello(famD);
  await D2c.hello(devD);
  const pair = await call("POST", "/v1/pair", { token: famD.token, body: { familyId: famD.familyId } });
  check("D14 刪除前：這個家庭有一組配對碼", pair.status === 201);
  const del = await call("DELETE", `/v1/families/${famD.familyId}`, { token: famD.token });
  const g1 = await D1c.wait((m) => m && m.t === "fatal", { timeout: 3000 });
  const g2 = await D2c.wait((m) => m && m.t === "fatal", { timeout: 3000 });
  check("D14 刪除：200，開著的兩條連線都收到 fatal gone", del.status === 200 && g1 && g1.code === "gone" && g2 && g2.code === "gone", `${del.status} ${JSON.stringify(g1)} ${JSON.stringify(g2)}`);
  const after = new Client(famD.familyId);
  const r = await after.hello(famD);
  check("D14 刪除後（同一個 instance）hello → fatal gone（不是 SQL 錯誤）", r && r.t === "fatal" && r.code === "gone", JSON.stringify(r));
  const claim = await call("POST", "/v1/pair/claim", { body: { code: pair.data.code } });
  check("D14 刪除後：它的配對碼領不到", claim.status === 404);
  if (PERSIST) check("D14 刪除後：D1 裡這個家庭的配對碼不見", d1Rows(`SELECT count(*) AS n FROM pairings WHERE family_id = '${famD.familyId}'`)[0].n === 0);
  const again = await call("DELETE", `/v1/families/${famD.familyId}`, { token: famD.token });
  check("D14 再刪一次：404 family_not_found", again.status === 404 && again.data.error === "family_not_found", JSON.stringify(again.data));
  const pairAfter = await call("POST", "/v1/pair", { token: famD.token, body: { familyId: famD.familyId } });
  check("D14 刪除後要配對碼：404", pairAfter.status === 404);
}

if (process.env.STATE_FILE) {
  writeFileSync(process.env.STATE_FILE, JSON.stringify({ deleted: { familyId: famD.familyId, deviceId: famD.deviceId, token: famD.token },
    deletedMidway: { familyId: famX.familyId, deviceId: famX.deviceId, token: famX.token },
    legacy: { familyId: famLegacy.familyId, deviceId: famLegacy.deviceId, token: famLegacy.token, second: { deviceId: legacyB.deviceId, token: legacyB.token } },
    live: { familyId: fam.familyId, deviceId: fam.deviceId, token: fam.token, rev: A.lastLedger().rev, ledger: A.lastLedger().raw.replace(/^.*?"ledger":/, "").slice(0, -1) } }));
}
A.close(); B.close();
finish();
