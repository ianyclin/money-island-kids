// 雲端記帳 DO 的 WebSocket 測試（design.md 7.1 的 D1–D12、D14，加上撤銷、心跳、裝置欄位）。
// 要用 dev 設定跑（wrangler dev --var ALLOW_LOCAL:1）：測試時鐘 testNow 只在 ALLOW_LOCAL=1 時有效。一鍵跑法見 test/run.sh。
//   BASE=http://127.0.0.1:<埠> PERSIST=<資料夾> STATE_FILE=<檔> node test/ws.test.mjs
// STATE_FILE：寫下「已刪除的家庭」與「還在的家庭」，給 restart.test.mjs 在重開 wrangler 之後檢查。
import { writeFileSync } from "node:fs";
import http from "node:http";
import {
  BASE, Client, PERSIST, call, check, d1Rows, finish, inflateLedger, newFamily, nextMonthStart, opId, randomHex, sleep, testLedger,
} from "./lib.mjs";
import { taipeiDate } from "../../docs/js/util.js";
import { stripDeviceFields } from "../../docs/js/ledger-ops.js";
import { DEVICE_META_FIELDS } from "../src/core.js";

const DEVICE_KEYS = ["latestBackup", "backupHealth"];
const hasDeviceFields = (ledger) => DEVICE_KEYS.some((k) => k in ledger) || DEVICE_META_FIELDS.some((k) => ledger.meta && k in ledger.meta);

async function pairDevice(fam, label = "第二台") {
  const pair = await call("POST", "/v1/pair", { token: fam.token, body: { familyId: fam.familyId } });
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
  await A.op("addTransaction", { profileId: P2, kind: "allowance", amount: 1000, operationId: "d2-allow-2" });
}

// ---------- D3 opId 冪等：「重送會多記一筆」的那幾種，同一個 opId 送 3 次 ----------
{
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
  check("D6 已連上的那台收到一則 by＝system 的 state，opId 是 system:rewards:<月>:<rev>", systemStates.length === 1 && systemStates[0].opId === `system:rewards:${next.month}:${h1.rev}`, JSON.stringify(systemStates.map((s) => s.opId)));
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
  // 2 MB：成功，兩條連線都收到一則約 2 MB 的 state
  const two = inflateLedger(base, { activities: 1800, noteChars: 800 });   // 約 1.96 MB
  const twoAck = await S.op("replaceLedger", { ledger: two, reason: "測試 2 MB" });
  const s2msg = S2.log.slice().reverse().find((e) => e.data && e.data.t === "state");
  check("量測 4：replaceLedger 約 2 MB 成功，另一條連線收到一則完整的 state", twoAck && twoAck.ok && s2msg && s2msg.data.rev === twoAck.rev && s2msg.data.ledger.activities.length === base.activities.length + 1800,
    `ack ${JSON.stringify(twoAck).slice(0, 200)} size ${s2msg && s2msg.raw.length}`);
  console.log(`INFO 量測 4：一則 state 訊息 ${s2msg ? Buffer.byteLength(s2msg.raw) : 0} bytes`);
  // 接近 6 MiB 上限（約 5.98 MB）：DO〈Limits〉寫一列 8 MB 存得下；但本機 workerd 的 SQLite 一個字串約 2,200,000 bytes 就回 SQLITE_TOOBIG。
  // 兩種結果都接受，但不准是 retryable（不然用戶端會一直重送），而且重送要回同一個結果
  const near = inflateLedger(base, { activities: 5500, noteChars: 800 });
  const nearId = opId("d9near");
  const nearAck = await S.op("replaceLedger", { ledger: near }, nearId);
  const nearAgain = await S.op("replaceLedger", { ledger: near }, nearId);
  console.log(`INFO D9 約 5.98 MB 的帳本：${nearAck && nearAck.ok ? "存進去了" : `被拒：${nearAck && nearAck.error}`}`);
  check("D9 約 5.98 MB：存得進去，或回「帳本太大」且不是 retryable；重送回同一個結果",
    nearAck && (nearAck.ok || (nearAck.error === "帳本太大（多半是照片），雲端記帳存不進去" && !nearAck.retryable)) && JSON.stringify({ ...nearAgain, timing: undefined }) === JSON.stringify({ ...nearAck, timing: undefined }),
    `${JSON.stringify(nearAck).slice(0, 200)} | ${JSON.stringify(nearAgain).slice(0, 200)}`);
  const revBefore = nearAck.rev;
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
  // 超過：訊息本身就超過上限（不解析，照 opId 記失敗）
  const huge = inflateLedger(base, { activities: 7600, noteChars: 900 });
  const hugeId = opId("d9huge");
  const hugeAck = await S.op("replaceLedger", { ledger: huge }, hugeId);
  check("D9 6 MB 以上的 replaceLedger（訊息超過上限）：中文拒絕、rev 不變", hugeAck && hugeAck.ok === false && hugeAck.error === "帳本太大（多半是照片），雲端記帳存不進去" && hugeAck.rev === revBefore, JSON.stringify(hugeAck));
  const hugeAgain = await S.op("replaceLedger", { ledger: huge }, hugeId);
  check("D9 太大的那則重送：回同一句", hugeAgain && JSON.stringify(hugeAgain) === JSON.stringify(hugeAck));
  // 超過：訊息字數沒超過，但中文備註換成 UTF-8 之後超過 6 MB
  bigNote = "字";
  const wide = inflateLedger(base, { activities: 2200, noteChars: 1000, noteChar: "字" });
  const wideAck = await S.op("replaceLedger", { ledger: wide });
  check("D9 帳本 UTF-8 超過 6 MB（中文多）：中文拒絕、rev 不變", wideAck && wideAck.ok === false && wideAck.error === "帳本太大（多半是照片），雲端記帳存不進去" && wideAck.rev === revBefore, JSON.stringify(wideAck));
  const small = await S.op("replaceLedger", { ledger: base });
  check("D9 換回小帳本照常", small && small.ok && small.rev === revBefore + 1);
  S.close(); S2.close();
}

// ---------- D10 驗證：replaceLedger 缺欄位、頭像 ----------
{
  const bad = await A.op("replaceLedger", { ledger: { profiles: [] } });
  check("D10 缺欄位的 replaceLedger：回 normalize 的中文錯誤", bad && bad.ok === false && bad.error === "備份檔內容不正確：家庭資料格式錯誤", JSON.stringify(bad));
  const avatarCases = [
    ["https 網址", "https://evil.example/track.png", false],
    ["http 網址", "http://evil.example/a.png", false],
    ["gif data URL", "data:image/gif;base64,R0lGODlhAQABAAAAACw=", false],
    ["超過 200,000 字的照片", "data:image/jpeg;base64," + "A".repeat(200001), false],
    ["超過 4 MB 的照片", "data:image/jpeg;base64," + "A".repeat(4 * 1024 * 1024 + 10), false],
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
  const from = A.log.length;
  A.send({ t: "op", opId: "system:rewards:2030-01:99", type: "addTransaction", input: {} });
  const sys = await A.wait((m) => m && m.t === "ack" && m.opId === "system:rewards:2030-01:99", { from });
  check("D11 裝置送 system: 開頭的 opId：拒絕", sys && sys.ok === false);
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
    live: { familyId: fam.familyId, deviceId: fam.deviceId, token: fam.token, rev: A.lastLedger().rev, ledger: A.lastLedger().raw.replace(/^.*?"ledger":/, "").slice(0, -1) } }));
}
A.close(); B.close();
finish();
