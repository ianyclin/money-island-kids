// D15 量測（wrangler dev 本機）：對一支用 --var ALLOW_LOCAL:1 開著的 wrangler dev 量。
//   BASE=http://127.0.0.1:<埠> REAL=<真實備份路徑，可省略> N=<次數，預設 20> node test/bench-wrangler.mjs
// 每一輪：送 test:evict（DO 丟掉記憶體裡的帳本，模擬休眠喚醒後要重新讀列、解析），接著送一個 op、等 ack。
//   - 往返：用戶端從送出 op 到收到 ack 的牆鐘時間（含本機網路、廣播 state 給自己那一份帳本、ack）
//   - ack.timing：DO 裡 performance.now() 的分段（workerd 為了防旁路攻擊，計時器可能只在 I/O 時前進；量出 0 就是這個原因）
// 這不是 CPU 時間：workerd 本機沒有辦法量 CPU。正式環境的 CPU 要部署後看 Workers Logs 的 invocation log（Workers〈Limits〉）。
import { Client, call } from "./lib.mjs";
import { benchLedgers, fmt, stats } from "./bench-ledgers.mjs";

const N = Number(process.env.N || 20);
for (const { name, ledger } of benchLedgers()) {
  const created = await call("POST", "/v1/families", { body: { ledger, label: "量測" } });
  if (created.status !== 201) { console.log(`${name}：開啟失敗 ${created.status} ${created.data && created.data.message}`); continue; }
  const fam = created.data;
  const c = new Client(fam.familyId);
  const w = await c.hello(fam);
  const pid = w.ledger.profiles[0].id;
  const rows = { cold: [], warm: [], load: [], apply: [], write: [], broadcast: [] };
  for (let i = 0; i < N + 2; i += 1) {
    const from = c.log.length;
    c.send({ t: "test:evict" });
    await c.wait((m) => m && m.t === "test:evicted", { from });
    const t0 = performance.now();
    const ack = await c.op("addTransaction", { profileId: pid, kind: "allowance", amount: 10, operationId: `bw-${i}-${Date.now()}` });
    const rtt = performance.now() - t0;
    const t1 = performance.now();
    await c.op("addTransaction", { profileId: pid, kind: "allowance", amount: 10, operationId: `bw-warm-${i}-${Date.now()}` });
    const rttWarm = performance.now() - t1;
    if (i < 2 || !ack || !ack.ok) continue;
    rows.cold.push(rtt); rows.warm.push(rttWarm);
    if (ack.timing) { rows.load.push(ack.timing.loadMs); rows.apply.push(ack.timing.applyMs); rows.write.push(ack.timing.writeMs); rows.broadcast.push(ack.timing.broadcastMs); }
  }
  c.close();
  console.log(`\n${name}：帳本約 ${Buffer.byteLength(JSON.stringify(w.ledger))} bytes`);
  console.log(`  往返：丟掉快取後一個 op  ${fmt(stats(rows.cold))}`);
  console.log(`  往返：醒著的一個 op      ${fmt(stats(rows.warm))}`);
  if (rows.load.length) {
    console.log(`  DO performance.now：讀列＋解析 ${fmt(stats(rows.load))}`);
    console.log(`  DO performance.now：computeOp  ${fmt(stats(rows.apply))}`);
    console.log(`  DO performance.now：寫入       ${fmt(stats(rows.write))}`);
    console.log(`  DO performance.now：廣播       ${fmt(stats(rows.broadcast))}`);
  }
  await call("DELETE", `/v1/families/${fam.familyId}`, { token: fam.token });
}
