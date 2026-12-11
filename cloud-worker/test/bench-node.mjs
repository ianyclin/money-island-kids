// D15 CPU 量測（Node）：用 DO 同一支 computeOp，加上 node:sqlite 模擬「讀那一列、交易寫回」。
// 量的是 process.cpuUsage()（user＋system），不是牆鐘時間。
//   REAL=<真實備份路徑，可省略> N=<次數，預設 30> node test/bench-node.mjs
// 每一輪＝「喚醒後第一個 op」：讀列 → JSON.parse → computeOp（structuredClone＋applyOp＋拿掉裝置欄位＋JSON.stringify）→ 交易寫回。
// 另外量「醒著的 op」（帳本已在記憶體：只有 computeOp＋寫回）與 hello 的獎勵檢查（planMonthlySavingsRewards）。
import { DatabaseSync } from "node:sqlite";
import { computeOp, prepareInitialLedger } from "../src/core.js";
import { planMonthlySavingsRewards } from "../../docs/js/state.js";
import { taipeiMonth } from "../../docs/js/util.js";
import { benchLedgers, fmt, stats } from "./bench-ledgers.mjs";

const N = Number(process.env.N || 30);
const cpuMs = (start) => { const d = process.cpuUsage(start); return (d.user + d.system) / 1000; };
let ids = 0;
const ctx = () => ({ now: new Date().toISOString(), newId: () => `bench-${(ids += 1).toString().padStart(8, "0")}` });

console.log(`node ${process.version}，每種帳本 ${N} 次`);
for (const { name, ledger } of benchLedgers()) {
  const prepared = prepareInitialLedger(ledger);
  if (!prepared.ok) { console.log(`${name}：開啟就被拒（${prepared.message}）`); continue; }
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE ledger (id INTEGER PRIMARY KEY, rev INTEGER, json TEXT, updated_at TEXT); CREATE TABLE ops (op_id TEXT PRIMARY KEY, rev INTEGER, device_id TEXT, type TEXT, ok INTEGER, result TEXT, error TEXT, at INTEGER)");
  db.prepare("INSERT INTO ledger VALUES (1, 1, ?, ?)").run(prepared.text, new Date().toISOString());
  const pid = prepared.ledger.profiles[0].id;
  const load = []; const apply = []; const write = []; const cold = []; const warm = []; const plan = [];
  let current = null;
  for (let i = 0; i < N + 3; i += 1) {
    const c0 = process.cpuUsage();
    const row = db.prepare("SELECT rev, json FROM ledger WHERE id = 1").get();
    const parsed = JSON.parse(row.json);
    const tLoad = cpuMs(c0);
    const c1 = process.cpuUsage();
    const out = computeOp(parsed, { type: "addTransaction", input: { profileId: pid, kind: "allowance", amount: 10, operationId: `bench-op-${i}-${Date.now()}` } }, ctx());
    const tApply = cpuMs(c1);
    const c2 = process.cpuUsage();
    db.exec("BEGIN");
    db.prepare("UPDATE ledger SET rev = ?, json = ?, updated_at = ? WHERE id = 1").run(row.rev + 1, out.text, new Date().toISOString());
    db.prepare("INSERT INTO ops VALUES (?, ?, ?, ?, 1, NULL, NULL, ?)").run(`op-${i}-${Date.now()}`, row.rev + 1, "dev", "addTransaction", Date.now());
    db.exec("COMMIT");
    const tWrite = cpuMs(c2);
    current = out.ledger;
    // 醒著的 op：帳本已在記憶體
    const c3 = process.cpuUsage();
    const out2 = computeOp(current, { type: "addTransaction", input: { profileId: pid, kind: "allowance", amount: 10, operationId: `bench-warm-${i}-${Date.now()}` } }, ctx());
    db.exec("BEGIN");
    db.prepare("UPDATE ledger SET rev = ?, json = ?, updated_at = ? WHERE id = 1").run(row.rev + 2, out2.text, new Date().toISOString());
    db.exec("COMMIT");
    const tWarm = cpuMs(c3);
    const c4 = process.cpuUsage();
    planMonthlySavingsRewards(out2.ledger, taipeiMonth());
    const tPlan = cpuMs(c4);
    if (i < 3) continue;   // 前 3 輪暖機（JIT）不算
    load.push(tLoad); apply.push(tApply); write.push(tWrite); cold.push(tLoad + tApply + tWrite); warm.push(tWarm); plan.push(tPlan);
  }
  console.log(`\n${name}：帳本 ${Buffer.byteLength(prepared.text)} bytes，紀錄 ${prepared.ledger.activities.length} 筆，${prepared.ledger.profiles.length} 位`);
  console.log(`  讀列＋解析         ${fmt(stats(load))}`);
  console.log(`  computeOp          ${fmt(stats(apply))}`);
  console.log(`  交易寫回           ${fmt(stats(write))}`);
  console.log(`  喚醒後一個 op 合計  ${fmt(stats(cold))}`);
  console.log(`  醒著的一個 op      ${fmt(stats(warm))}`);
  console.log(`  hello 的獎勵檢查    ${fmt(stats(plan))}`);
  db.close();
}
