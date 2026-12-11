// 雲端記帳兩台端對端（design.md 7.3）：兩個 headless Chrome 使用者資料夾當兩台裝置（A：390×844 iPhone UA；B：1280×800），
// 連同一支本機 wrangler dev（ALLOW_LOCAL=1）。只用假資料（端對端測試家、小明、小美）。
// 由 run.sh 呼叫：DOCS＝docs 伺服器網址、WORKER＝wrangler 網址、OUT＝工作資料夾（Chrome 資料夾、截圖、結果都放這裡）。
// 每一條印 PASS／FAIL；最後一行 `e2e pass=<n> fail=<n>`；有 FAIL exit 1。
import { mkdirSync, writeFileSync } from "node:fs";
import { launchChrome, IPHONE_UA, sleep } from "./cdp.mjs";

const DOCS = process.env.DOCS;
const WORKER = process.env.WORKER;
const OUT = process.env.OUT;
const OPEN_CODE = process.env.OPEN_CODE || "island-local-test";   // src/index.js 的本機測試碼（ALLOW_LOCAL=1 而且沒設 secret 時）
const PIN_A = "2468";
const PIN_B = "1357";
const SHOTS = `${OUT}/shots`;
mkdirSync(SHOTS, { recursive: true });

let pass = 0;
let fail = 0;
const facts = {};
function check(name, ok, detail = "") {
  if (ok) pass += 1; else fail += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` —— ${detail}` : ""}`);
}
const PORT_BASE = Number(process.env.PORT_BASE) || 40000;   // run.sh 傳進來；預設 40000–49999
const port = () => PORT_BASE + Math.floor(Math.random() * 10000);
const js = (value) => JSON.stringify(value);

// ---------- 分頁裡的小工具 ----------
const mod = (name) => `await import(${js(`${DOCS}/js/${name}.js`)})`;
async function state(page) {
  return page.eval(`(async () => { const st = ${mod("store")}; return st.getState(); })()`);
}
async function cacheText(page) {
  return page.eval(`(() => { const c = JSON.parse(localStorage.getItem("money-island.v1.cloudcache") || "null"); return c ? JSON.stringify({ rev: c.rev, ledger: c.ledger }) : null; })()`);
}
async function cacheRev(page) {
  return page.eval(`(() => { const c = JSON.parse(localStorage.getItem("money-island.v1.cloudcache") || "null"); return c ? c.rev : -1; })()`);
}
async function statusText(page) {
  return page.eval(`(document.querySelector("[data-cloud-status]") || {}).textContent || ""`);
}
async function waitReady(page, ms = 15000) {
  return page.waitFor(`(() => { const el = document.querySelector("[data-cloud-status]"); return el && /已連線|已存到雲端/.test(el.textContent); })()`, ms);
}
async function addTx(page, profileIndex, amount, operationId) {
  return page.eval(`(async () => {
    const st = ${mod("store")};
    const p = st.getState().profiles[${profileIndex}];
    await st.addTransaction({ profileId: p.id, kind: "allowance", amount: ${amount}, operationId: ${js(operationId)} });
    return true;
  })()`);
}
async function hasOp(page, operationId) {
  return page.eval(`(async () => { const st = ${mod("store")}; const s = st.getState(); return Boolean(s && s.activities.some((a) => a.operationId === ${js(operationId)})); })()`);
}
async function fill(page, selector, value) {
  return page.eval(`(() => { const el = document.querySelector(${js(selector)}); if (!el) return false; el.value = ${js(value)};
    el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
}
async function click(page, selector) {
  return page.eval(`(() => { const el = document.querySelector(${js(selector)}); if (!el) return false; el.scrollIntoView({ block: "center" }); el.click(); return true; })()`);
}
async function confirm(page) {
  await page.waitFor(`document.querySelector("[data-confirm-ok]:not([disabled])")`, 5000);
  await click(page, "[data-confirm-ok]");
}
async function markDoc(page) { await page.eval("window.__e2eMark = 1"); }
async function waitNewDoc(page, ms = 15000) { await page.waitFor("!window.__e2eMark && document.readyState === 'complete'", ms); }
async function unlockParent(page, code) {
  await page.eval(`location.hash = "#/parent"`);
  await page.waitFor(`document.querySelector("#parent-pin") || document.querySelector("[data-cloud-root]")`, 10000);
  const locked = await page.eval(`Boolean(document.querySelector("#parent-pin"))`);
  if (locked) {
    await fill(page, "#parent-pin", code);
    await click(page, 'form[data-form="pin"] button');
  }
  await page.waitFor(`document.querySelector("[data-cloud-root]")`, 10000);
}
async function shotOf(page, selector, file) {
  await page.eval(`(() => { const el = document.querySelector(${js(selector)}); if (el) el.scrollIntoView({ block: "start" }); window.scrollBy(0, -8); })()`);
  await sleep(250);
  await page.screenshot(`${SHOTS}/${file}`);
}
async function snapshots(page) {
  return page.eval(`(async () => { const db = ${mod("db")}; try { return (await db.listSnapshots()).map((r) => ({ kind: r.kind || "", reason: r.reason, raw: r.raw })); } catch (e) { return String(e.message); } })()`);
}
function percentile(list, p) {
  const sorted = [...list].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}
async function waitOp(page, operationId, ms = 5000) {
  const start = Date.now();
  while (Date.now() - start < ms) { if (await hasOp(page, operationId)) return Date.now() - start; await sleep(20); }
  return Infinity;
}

const chromeA = await launchChrome({ port: port(), userDataDir: `${OUT}/chrome-a` });
const chromeB = await launchChrome({ port: port(), userDataDir: `${OUT}/chrome-b` });
let chromeC = null;
try {
  const A = await chromeA.newPage({ width: 390, height: 844, mobile: true, userAgent: IPHONE_UA, deviceScaleFactor: 2 });
  const B = await chromeB.newPage({ width: 1280, height: 800 });

  // ---------- A：本機帳本（假資料）＋操作碼，兩位孩子各先有一點錢 ----------
  await A.goto(`${DOCS}/`);
  await A.eval(`(async () => {
    localStorage.setItem("money-island.v1.cloud.base", ${js(WORKER)});
    const s = ${mod("state")};
    localStorage.setItem("money-island.v1", JSON.stringify(s.freshState({ familyName: "端對端測試家", kidNames: ["小明", "小美"], savingsRate: 30 })));
    const pin = ${mod("pin")};
    await pin.setup(${js(PIN_A)});
    return true;
  })()`);
  await A.goto(`${DOCS}/?boot=2#/`);
  await A.waitFor(`document.querySelector(".page-body")`, 10000);
  await addTx(A, 0, 1000, "e2e-seed-0");
  await addTx(A, 1, 500, "e2e-seed-1");
  const keyBeforeOpen = await A.eval(`localStorage.getItem("money-island.v1")`);
  check("前置：A 是本機模式（沒有 cloud 鑰匙、沒有開 WebSocket）", (await A.eval(`localStorage.getItem("money-island.v1.cloud")`)) === null && A.sockets === 0);

  // ---------- A 開啟雲端記帳（家長區） ----------
  await unlockParent(A, PIN_A);
  await fill(A, '[data-cloud-draft="openCode"]', OPEN_CODE);
  await fill(A, '[data-cloud-draft="label"]', "A 的 iPhone");
  await shotOf(A, "[data-cloud-root]", "1-A-open-card.png");
  await markDoc(A);
  await click(A, '[data-cloud="open"]');
  await confirm(A);
  await waitNewDoc(A);
  await waitReady(A);
  const confA = await A.eval(`JSON.parse(localStorage.getItem("money-island.v1.cloud"))`);
  check("A 開啟：cloud 鑰匙寫好、狀態列「雲端記帳 · 已連線」", Boolean(confA && confA.familyId && confA.token) && /已連線/.test(await statusText(A)), await statusText(A));
  check("A 開啟：本機帳本鑰匙原封不動（開雲端前那一份）", (await A.eval(`localStorage.getItem("money-island.v1")`)) === keyBeforeOpen);
  const snapsA0 = await snapshots(A);
  check("A 開啟：先存了一份 pre-cloud 快照（理由「開啟雲端記帳前」）", Array.isArray(snapsA0) && snapsA0.some((r) => r.kind === "pre-cloud" && r.reason === "開啟雲端記帳前"));

  // ---------- A 記一筆 ----------
  await addTx(A, 0, 55, "e2e-a-first");
  check("A 記一筆：A 自己的畫面有這一筆", await hasOp(A, "e2e-a-first"));

  // ---------- 讓另一台加入：A 拿配對碼 ----------
  await unlockParent(A, PIN_A);
  await click(A, '[data-cloud="pair"]');
  await A.waitFor(`document.querySelector("[data-cloud-pair-code] b")`, 10000);
  const code = await A.eval(`document.querySelector("[data-cloud-pair-code] b").textContent.trim()`);
  check("配對碼：6 位數字", /^\d{6}$/.test(code), code);
  await shotOf(A, "[data-cloud-pair-code]", "2-A-pair-code.png");

  // ---------- B：全新裝置，第一次使用頁「用配對碼加入」，當場設操作碼 ----------
  await B.goto(`${DOCS}/`);
  await B.eval(`localStorage.setItem("money-island.v1.cloud.base", ${js(WORKER)})`);
  await B.waitFor(`document.querySelector('[data-mode="join"]')`, 10000);
  await click(B, '[data-mode="join"]');
  await B.waitFor(`document.querySelector('form[data-form="join"]')`, 5000);
  await fill(B, 'input[name="joinCode"]', code);
  await fill(B, 'input[name="joinLabel"]', "B 的電腦");
  await fill(B, 'input[name="joinPin"]', PIN_B);
  await fill(B, 'input[name="joinPinAgain"]', PIN_B);
  await shotOf(B, ".setup-card", "3-B-join-form.png");
  await markDoc(B);
  await click(B, 'form[data-form="join"] .form-actions button');
  await waitNewDoc(B);
  await waitReady(B);
  check("B 加入：雲端模式、已連線", /已連線/.test(await statusText(B)), await statusText(B));
  check("B 加入：操作碼設好了（9.4 Q6）", (await B.eval(`(async () => { const pin = ${mod("pin")}; return pin.status(); })()`)) !== "setup");
  check("B 加入：看得到 A 先前記的那一筆", await hasOp(B, "e2e-a-first"));
  check("B 加入：兩台的雲端快取逐字相同", (await cacheText(A)) === (await cacheText(B)));

  // ---------- 一邊記、另一邊多久看到（A→B 五筆、B→A 五筆） ----------
  const latencies = [];
  const timed = async (from, to, profileIndex, amount, id) => {
    const t0 = Date.now();                      // 從送出那一方開始呼叫寫入算起（含 CDP 往返），到另一台的帳本裡有這一筆
    await addTx(from, profileIndex, amount, id);
    const seen = await waitOp(to, id);
    return seen === Infinity ? Infinity : Date.now() - t0;
  };
  for (let i = 0; i < 5; i += 1) {
    latencies.push(await timed(A, B, 0, 61 + i, `e2e-ab-${i}`));
    latencies.push(await timed(B, A, 1, 71 + i, `e2e-ba-${i}`));
  }
  facts.latencyMs = latencies;
  check("另一台看到：10 筆都在 2 秒內出現", latencies.every((ms) => ms < 2000), `毫秒（從送出那一方呼叫寫入起，到另一台帳本裡有這一筆）：${latencies.join(", ")}；p95 ${percentile(latencies, 95)}；最大 ${Math.max(...latencies)}`);

  // ---------- 兩台同時各記 10 筆 ----------
  const revBefore = await cacheRev(A);
  const seq = async (page, profileIndex, base, tag) => { for (let i = 0; i < 10; i += 1) await addTx(page, profileIndex, base + i, `e2e-c-${tag}-${i}`); };
  await Promise.all([seq(A, 0, 101, "A"), seq(B, 1, 201, "B")]);
  await A.waitFor(`(() => { const c = JSON.parse(localStorage.getItem("money-island.v1.cloudcache")); return c.rev >= ${revBefore + 20}; })()`, 10000);
  await B.waitFor(`(() => { const c = JSON.parse(localStorage.getItem("money-island.v1.cloudcache")); return c.rev >= ${revBefore + 20}; })()`, 10000);
  const sA = await state(A);
  const sB = await state(B);
  const countC = (s) => s.activities.filter((a) => /^e2e-c-/.test(a.operationId || "")).length;
  check("同時各記 10 筆：雲端 rev 剛好 +20、兩台都有 20 筆", (await cacheRev(A)) === revBefore + 20 && countC(sA) === 20 && countC(sB) === 20, `rev ${revBefore}→${await cacheRev(A)}`);
  check("同時各記 10 筆：兩台的雲端快取（帳本）逐字相同", (await cacheText(A)) === (await cacheText(B)));
  const actsOf = (s) => JSON.stringify(s.activities.map((a) => [a.id, a.operationId, a.amount, a.entryDate]));
  check("同時各記 10 筆：兩台紀錄順序完全一致", actsOf(sA) === actsOf(sB));
  // 兩台都先鎖上家長操作碼（解鎖的那台每一筆會多一顆「⋯」編輯鈕），再比紀錄頁
  for (const page of [A, B]) await page.eval(`(async () => { const pin = ${mod("pin")}; pin.lock(); location.hash = "#/more"; await new Promise((r) => setTimeout(r, 200)); location.hash = "#/history"; return true; })()`);
  await sleep(600);
  const historyText = async (page) => page.eval(`(document.querySelector(".page-body") || {}).innerText || ""`);
  const hA = await historyText(A);
  const hB = await historyText(B);
  facts.historyA = hA;
  facts.historyB = hB;
  check("同時各記 10 筆：紀錄頁的文字兩台逐字相同（手機與電腦版面不同，比 .page-body 的文字）", hA === hB && hA.length > 0, hA === hB ? `${hA.length} 字` : `A ${hA.length} 字／B ${hB.length} 字`);

  // ---------- E3：B 斷網 ----------
  await B.eval(`location.hash = "#/"`);
  await B.waitFor(`document.querySelector('[data-action="open-allowance"]')`, 5000);
  const offAt = Date.now();
  await B.offline(true);
  const heldMs = await B.waitFor(`(() => { const btns = [...document.querySelectorAll("#app button[data-writes]")];
    const note = document.querySelector("#app [data-cloud-offline-note]");
    return btns.length > 0 && btns.every((b) => b.disabled) && note && !note.hidden; })()`, 6000).catch(() => Infinity);
  check("斷網：3 秒內 B 的記帳按鈕全部停用、「記一筆」下方出現「沒有網路，暫時不能記帳」", heldMs < 3000, `${Date.now() - offAt} ms；狀態列「${await statusText(B)}」`);
  await B.screenshot(`${SHOTS}/4-B-offline-home.png`);
  const offlineError = await B.eval(`(async () => { const st = ${mod("store")}; try { await st.addTransaction({ profileId: st.getState().profiles[0].id, kind: "allowance", amount: 9, operationId: "e2e-offline" }); return "沒有丟錯"; } catch (e) { return e.message; } })()`);
  check("斷網：從 console 呼叫 store.addTransaction 丟「沒有網路，暫時不能記帳」", offlineError === "沒有網路，暫時不能記帳", offlineError);
  await addTx(A, 0, 88, "e2e-while-b-offline");
  check("斷網：A 照樣記帳", await hasOp(A, "e2e-while-b-offline"));
  await B.offline(false);
  const backMs = await waitOp(B, "e2e-while-b-offline", 15000);
  await waitReady(B);
  check("恢復網路：B 自動補齊、兩台雲端快取逐字相同、B 可以記", backMs < 15000 && (await cacheText(A)) === (await cacheText(B)) && !(await hasOp(B, "e2e-offline")), `補齊花 ${backMs} ms`);
  await addTx(B, 1, 99, "e2e-after-online");
  check("恢復網路：B 記得進去、A 看得到", (await waitOp(A, "e2e-after-online")) < 2000);

  // ---------- E4：送出之後馬上斷線，重連用同一個 opId 重送，不重複 ----------
  const framesBefore = B.framesSent.length;
  const e4FramesNow = () => B.framesSent.slice(framesBefore).filter((text) => text.startsWith('{"t":"op"') && text.includes("端對端重送測試"));
  await B.eval(`localStorage.setItem("money-island.v1.cloud.dropAfterSend", "1")`);
  // 不等它回來：先開始送，再看 A 什麼時候出現這個專案
  await B.eval(`(async () => { const st = ${mod("store")};
    window.__e4 = st.updateFamilyProject({ action: "create", title: "端對端重送測試", description: "送出後馬上斷線的那一筆，只能出現一次。", reward: 50, parentPin: ${js(PIN_B)} })
      .then(() => st.getState().projects.filter((p) => p.title === "端對端重送測試").length, (e) => "丟錯：" + e.message);
    return true; })()`);
  const appliedMs = await A.waitFor(`JSON.parse(localStorage.getItem("money-island.v1.cloudcache")).ledger.projects.some((p) => p.title === "端對端重送測試")`, 5000).catch(() => Infinity);
  const framesWhenApplied = e4FramesNow().length;   // 雲端已經套用（A 收到推送）的那一刻，B 只送過第一次：證明第一則有到雲端，補送是「重送」不是「第一次套用」
  const e4 = await B.eval("window.__e4");
  const e4Ids = e4FramesNow().map((text) => /"opId":"([^"]+)"/.exec(text)[1]);
  await sleep(300);
  const projectsA = (await state(A)).projects.filter((p) => p.title === "端對端重送測試").length;
  check("送出後斷線：雲端在 B 補送之前就套用了第一則（A 已經看到專案時 B 只送過 1 次）", appliedMs !== Infinity && framesWhenApplied === 1, `A 看到時 B 送了 ${framesWhenApplied} 次`);
  check("送出後斷線：同一個 opId 送了兩次（原本＋重連後補送）", e4Ids.length === 2 && e4Ids[0] === e4Ids[1], e4Ids.join(" / "));
  check("送出後斷線：雲端只多一個專案（建專案本身重送會多一個，這裡靠 opId 擋），B 畫面顯示成功", e4 === 1 && projectsA === 1, `B ${e4}、A ${projectsA}`);

  // ---------- E5：新月份兩台同時連線，每月獎勵只發一次 ----------
  const now = new Date(Date.now() + 8 * 3600_000);
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 2, 0, 0));
  const nextMonth = `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, "0")}`;
  for (const page of [A, B]) await page.eval(`localStorage.setItem("money-island.v1.cloud.testNow", ${js(next.toISOString())})`);
  await Promise.all([markDoc(A), markDoc(B)]);
  await Promise.all([A.eval("location.reload()"), B.eval("location.reload()")]);
  await Promise.all([waitNewDoc(A), waitNewDoc(B)]);
  await Promise.all([waitReady(A), waitReady(B)]);
  await sleep(500);
  const rewardsOf = (s) => s.activities.filter((a) => String(a.operationId || "").startsWith("reward:") && String(a.operationId).endsWith(`:${nextMonth}`)).map((a) => a.operationId);
  const rA = rewardsOf(await state(A));
  const rB = rewardsOf(await state(B));
  const perKid = (await state(A)).profiles.map((p) => rA.filter((id) => id === `reward:${p.id}:${nextMonth}`).length);
  check(`新月份（${nextMonth}）兩台同時重新整理：每位小朋友剛好一筆獎勵、兩台一致`, perKid.every((n) => n === 1) && JSON.stringify(rA) === JSON.stringify(rB) && (await cacheText(A)) === (await cacheText(B)), `每位：${perKid.join(",")}`);
  for (const page of [A, B]) await page.eval(`localStorage.removeItem("money-island.v1.cloud.testNow")`);

  // ---------- E7：A 還原備份檔（replaceLedger），兩台都換 ----------
  const restoreOut = await A.eval(`(async () => {
    const st = ${mod("store")}; const backup = ${mod("backup")};
    const env = backup.exportEnvelope(st.getState());
    env.state.family.name = "還原後的家"; env.family.name = "還原後的家"; env.state.savingsRate = 40;
    await backup.restore(env);
    return [st.getState().family.name, st.getState().savingsRate];
  })()`);
  await B.waitFor(`JSON.parse(localStorage.getItem("money-island.v1.cloudcache")).ledger.family.name === "還原後的家"`, 5000).catch(() => {});
  const sB7 = await state(B);
  check("還原備份：A 換了、B 跟著換成新帳本", restoreOut[0] === "還原後的家" && sB7.family.name === "還原後的家" && sB7.savingsRate === 40 && (await cacheText(A)) === (await cacheText(B)));
  await sleep(4500);   // 收到新帳本 4 秒後才排快照
  const snapsA = await snapshots(A);
  const snapsB = await snapshots(B);
  check("還原備份：A 的 IndexedDB 有一份「還原前」快照（舊的家庭名稱）", Array.isArray(snapsA) && snapsA.some((r) => r.kind === "pre-restore" && r.raw.includes("端對端測試家")));
  check("還原備份：B 的 IndexedDB 也有一份「還原前」快照（舊的家庭名稱），收到新帳本 4 秒後也排了新的那份",
    Array.isArray(snapsB) && snapsB.some((r) => r.kind === "pre-restore" && r.raw.includes("端對端測試家")) && snapsB.some((r) => r.raw.includes("還原後的家")),
    Array.isArray(snapsB) ? snapsB.slice(0, 4).map((r) => `${r.kind || "一般"}:${r.reason}`).join(" | ") : String(snapsB));

  // ---------- 移除 B：B 立刻斷線、回本機模式 ----------
  const confB1 = await B.eval(`JSON.parse(localStorage.getItem("money-island.v1.cloud"))`);
  await unlockParent(A, PIN_A);
  await click(A, '[data-cloud="devices"]');
  await A.waitFor(`document.querySelector("[data-cloud-devices]")`, 5000);
  const listed = await A.eval(`[...document.querySelectorAll("[data-cloud-device]")].map((row) => row.textContent.replace(/\\s+/g, " ").trim())`);
  check("裝置清單：列出 A（這台）與 B", listed.length === 2 && listed.some((t) => t.includes("A 的 iPhone（這台）")) && listed.some((t) => t.includes("B 的電腦")), listed.join(" | "));
  await markDoc(B);
  const removeAt = Date.now();
  await click(A, `[data-cloud="remove"][data-device-id="${confB1.deviceId}"]`);
  await confirm(A);
  await waitNewDoc(B, 10000);
  await B.waitFor(`document.querySelector(".page-body")`, 10000);
  const removedMs = Date.now() - removeAt;
  const sBlocal = await state(B);
  check("移除 B：B 立刻斷線並回本機模式（cloud 鑰匙刪了、帳本留著是最後收到的那份）",
    (await B.eval(`localStorage.getItem("money-island.v1.cloud")`)) === null && sBlocal.family.name === "還原後的家" && (await B.eval(`Boolean(localStorage.getItem("money-island.v1"))`)) && !(await B.eval(`Boolean(document.querySelector("[data-cloud-status]"))`)),
    `從按下確認到 B 重新整理完 ${removedMs} ms`);
  const helloRemoved = await fetch(`${WORKER}/v1/families/${confB1.familyId}/devices`, { headers: { Authorization: `Bearer ${confB1.token}`, Origin: DOCS } });
  check("移除 B：B 的舊 token 雲端不認了（401）", helloRemoved.status === 401, String(helloRemoved.status));

  // ---------- B 再加入（從家長區、這台已經有帳本），好讓 A 停止之後還有一台能刪除 ----------
  await unlockParent(A, PIN_A);
  await click(A, '[data-cloud="pair"]');
  await A.waitFor(`document.querySelector("[data-cloud-pair-code] b") && document.querySelector("[data-cloud-pair-code] b").textContent.trim() !== ${js(code)}`, 10000);
  const code2 = await A.eval(`document.querySelector("[data-cloud-pair-code] b").textContent.trim()`);
  await unlockParent(B, PIN_B);
  await fill(B, '[data-cloud-draft="code"]', code2);
  await fill(B, '[data-cloud-draft="joinLabel"]', "B 的電腦（第二次）");
  await markDoc(B);
  await click(B, '[data-cloud="join"]');
  await confirm(B);
  await waitNewDoc(B);
  await waitReady(B);
  check("B 從家長區再加入：雲端模式、兩台一致", (await cacheText(A)) === (await cacheText(B)));

  // ---------- A 停止雲端記帳：回本機模式、資料還在 ----------
  const beforeStop = await state(A);
  await unlockParent(A, PIN_A);
  await markDoc(A);
  await click(A, '[data-cloud="stop"]');
  await confirm(A);
  await waitNewDoc(A);
  await A.waitFor(`document.querySelector(".page-body")`, 10000);
  const afterStop = await state(A);
  const keyAfterStop = await A.eval(`localStorage.getItem("money-island.v1")`);
  check("A 停止：回本機模式（三把雲端鑰匙都刪了、沒有狀態列）",
    (await A.eval(`["money-island.v1.cloud", "money-island.v1.cloudcache", "money-island.v1.cloud.device"].every((k) => localStorage.getItem(k) === null)`)) && !(await A.eval(`Boolean(document.querySelector("[data-cloud-status]"))`)));
  check("A 停止：資料還在（紀錄筆數、家庭名稱跟停止前一樣），本機帳本鑰匙是那一份",
    afterStop.activities.length === beforeStop.activities.length && afterStop.family.name === "還原後的家" && JSON.parse(keyAfterStop).activities.length === beforeStop.activities.length);
  const snapsAStop = await snapshots(A);
  check("A 停止：開雲端前那份本機帳本原文存成 pre-cloud 快照（一字不改）", Array.isArray(snapsAStop) && snapsAStop.some((r) => r.kind === "pre-cloud" && r.raw === keyBeforeOpen));
  await addTx(A, 0, 7, "e2e-a-local-after-stop");
  check("A 停止之後：本機記帳照常、B 看不到（B 還在雲端）", (await hasOp(A, "e2e-a-local-after-stop")) && !(await hasOp(B, "e2e-a-local-after-stop")));

  // ---------- B 刪除雲端資料 ----------
  const confB2 = await B.eval(`JSON.parse(localStorage.getItem("money-island.v1.cloud"))`);
  const beforeDelete = await state(B);
  await unlockParent(B, PIN_B);
  await markDoc(B);
  await click(B, '[data-cloud="delete"]');
  await confirm(B);
  await B.waitFor(`document.querySelectorAll("[data-confirm-ok]").length > 0 && document.querySelector("[data-confirm-ok]").textContent.includes("刪除雲端資料")`, 5000);
  await confirm(B);
  await waitNewDoc(B);
  await B.waitFor(`document.querySelector(".page-body")`, 10000);
  const afterDelete = await state(B);
  check("刪除雲端資料：B 回本機模式、帳本內容保留", (await B.eval(`localStorage.getItem("money-island.v1.cloud")`)) === null && afterDelete.activities.length === beforeDelete.activities.length);
  const gone = await fetch(`${WORKER}/v1/families/${confB2.familyId}/devices`, { headers: { Authorization: `Bearer ${confB2.token}`, Origin: DOCS } });
  check("刪除雲端資料：雲端那一家已經沒了（404 family_not_found）", gone.status === 404 && (await gone.json()).error === "family_not_found", String(gone.status));

  facts.errorsA = A.errors;
  facts.errorsB = B.errors;
  check("整趟 A、B 頁面沒有未接住的 JS 錯誤", A.errors.length === 0 && B.errors.length === 0, [...A.errors, ...B.errors].slice(0, 3).join(" | "));

  // ---------- E10：沒開雲端記帳的裝置：主要路由無 JS 錯誤、雲端程式不連線 ----------
  chromeC = await launchChrome({ port: port(), userDataDir: `${OUT}/chrome-c` });
  const C = await chromeC.newPage({ width: 390, height: 844, mobile: true, userAgent: IPHONE_UA });
  await C.goto(`${DOCS}/`);
  await C.eval(`(async () => { const s = ${mod("state")}; localStorage.setItem("money-island.v1", JSON.stringify(s.freshState({ familyName: "本機測試家", kidNames: ["小華"], savingsRate: 30 }))); const pin = ${mod("pin")}; await pin.setup("2468"); return true; })()`);
  await C.goto(`${DOCS}/?boot=2#/`);
  await C.waitFor(`document.querySelector(".page-body")`, 10000);
  await addTx(C, 0, 100, "e2e-local-1");
  const routes = ["#/", "#/growth", "#/history", "#/more", "#/parent", "#/parent/investments"];
  const routeIssues = [];
  for (const route of routes) {
    await C.eval(`location.hash = ${js(route)}`);
    await sleep(500);
    const ok = await C.eval(`Boolean(document.querySelector(".page-body") || document.querySelector(".parent-lock-card")) && !document.querySelector(".money-state-gate")`);
    if (!ok) routeIssues.push(route);
  }
  await unlockParent(C, "2468");
  const cHasCard = await C.eval(`Boolean(document.querySelector('[data-cloud="open"]'))`);
  check("本機模式：主要路由都畫得出來、沒有 JS 錯誤", routeIssues.length === 0 && C.errors.length === 0, `${routeIssues.join(",")} ${C.errors.slice(0, 2).join(" | ")}`);
  check("本機模式：沒開過任何 WebSocket、沒有雲端狀態列、沒有雲端鑰匙、家長區有「開啟雲端記帳」",
    C.sockets === 0 && !(await C.eval(`Boolean(document.querySelector("[data-cloud-status]"))`)) && (await C.eval(`Object.keys(localStorage).filter((k) => k.includes("cloud")).length`)) === 0 && cHasCard);
  check("本機模式：記帳照常（存進本機帳本鑰匙）", (await C.eval(`JSON.parse(localStorage.getItem("money-island.v1")).activities.some((a) => a.operationId === "e2e-local-1")`)));
} catch (error) {
  check("端對端跑不完", false, error && error.stack ? error.stack : String(error));
} finally {
  writeFileSync(`${OUT}/e2e-facts.json`, JSON.stringify(facts, null, 2));
  await chromeA.close();
  await chromeB.close();
  if (chromeC) await chromeC.close();
}
console.log(`e2e pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);
