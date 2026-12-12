// 雲端記帳兩台端對端（design.md 7.3）：兩個 headless Chrome 使用者資料夾當兩台裝置（A：390×844 iPhone UA；B：1280×800），
// 連同一支本機 wrangler dev（ALLOW_LOCAL=1）。只用假資料（端對端測試家、小明、小美）。
// 由 run.sh 呼叫：DOCS＝docs 伺服器網址、WORKER＝wrangler 網址、OUT＝工作資料夾（Chrome 資料夾、截圖、結果都放這裡）。
// 每一條印 PASS／FAIL；最後一行 `e2e pass=<n> fail=<n>`；有 FAIL exit 1。
import { mkdirSync, writeFileSync } from "node:fs";
import { launchChrome, IPHONE_UA, sleep } from "./cdp.mjs";
import { startBlackhole } from "./blackhole.mjs";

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
let chromeD = null;    // F1：經過黑洞代理的第三台
let chromeQ = null;    // 行情：本機模式的對照組
let chromeP = null;    // v31 孩子裝置：家長
let chromeK = null;    // v31 孩子裝置：孩子共用的平板
let proxy = null;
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
  // 對照組（2026-12 孩子裝置驗收）：家長裝置（iPhone UA）的 iOS 安裝提示照舊有「偶爾還是要備份喔」
  const parentHint = await A.eval(`(() => { const el = document.getElementById("install-hint"); return el ? { hidden: el.hidden, text: el.innerText } : null; })()`);
  check("家長裝置的 iOS 安裝提示：照舊有「偶爾還是要備份喔」", Boolean(parentHint) && !parentHint.hidden && parentHint.text.includes("偶爾還是要備份喔"), JSON.stringify(parentHint));

  // ---------- A 記一筆 ----------
  await addTx(A, 0, 55, "e2e-a-first");
  check("A 記一筆：A 自己的畫面有這一筆", await hasOp(A, "e2e-a-first"));

  // ---------- 讓另一台加入：A 拿配對碼 ----------
  await unlockParent(A, PIN_A);
  await click(A, '[data-cloud="pair"]');
  await A.waitFor(`document.querySelector("[data-cloud-pair-code] b")`, 10000);
  const code = await A.eval(`document.querySelector("[data-cloud-pair-code] b").textContent.trim()`);
  check("配對碼：6 位數字", /^\d{6}$/.test(code), code);
  let lastPairCode = code;    // 下一次拿配對碼要等到跟這組不一樣（F1 的第三台也會拿一組）
  await shotOf(A, "[data-cloud-pair-code]", "2-A-pair-code.png");

  // ---------- B：全新裝置，第一次使用頁「用配對碼加入」，當場設操作碼 ----------
  await B.goto(`${DOCS}/`);
  await B.eval(`localStorage.setItem("money-island.v1.cloud.base", ${js(WORKER)})`);
  await B.waitFor(`document.querySelector('[data-mode="join"]')`, 10000);
  await click(B, '[data-mode="join"]');
  await B.waitFor(`document.querySelector('form[data-form="join"]')`, 5000);
  const joinHead = await B.eval(`(document.querySelector(".setup-card .setup-title") || {}).textContent + "｜" + (document.querySelector(".setup-card .setup-copy") || {}).textContent`);
  check("F8 第一次使用頁「用配對碼加入」上方講雲端（不講「存在這支手機或平板上」）", joinHead.includes("家裡每台記同一本") && joinHead.includes("都存在雲端") && !joinHead.includes("存在這支手機或平板上"), joinHead);
  await fill(B, 'input[name="joinCode"]', code);
  await fill(B, 'input[name="joinLabel"]', "B 的電腦");
  await shotOf(B, ".setup-card", "3-B-join-form.png");
  // v31：先送配對碼（才知道是家長裝置還是孩子裝置）；家長碼才出第二步設操作碼
  await click(B, 'form[data-form="join"] .form-actions button');
  await B.waitFor(`document.querySelector('form[data-form="join-pin"]')`, 10000);
  await fill(B, 'input[name="joinPin"]', PIN_B);
  await fill(B, 'input[name="joinPinAgain"]', PIN_B);
  await shotOf(B, ".setup-card", "3b-B-join-pin.png");
  await markDoc(B);
  await click(B, 'form[data-form="join-pin"] .form-actions button');
  await waitNewDoc(B);
  await waitReady(B);
  check("B 加入：雲端模式、已連線", /已連線/.test(await statusText(B)), await statusText(B));
  check("B 加入：操作碼設好了（9.4 Q6）", (await B.eval(`(async () => { const pin = ${mod("pin")}; return pin.status(); })()`)) !== "setup");
  check("B 加入：看得到 A 先前記的那一筆", await hasOp(B, "e2e-a-first"));
  check("B 加入：兩台的雲端快取逐字相同", (await cacheText(A)) === (await cacheText(B)));
  await A.eval(`location.hash = "#/growth"`);
  await A.waitFor(`document.querySelector(".review-notice")`, 8000);
  const growthNote = await A.eval(`document.querySelector(".review-notice").textContent.trim()`);
  await unlockParent(A, PIN_A);
  const guideStep1 = await A.eval(`(() => { const g = document.querySelector(".parent-guide"); const a = g && [...g.querySelectorAll("article")].find((el) => el.querySelector("h4") && el.querySelector("h4").textContent === "建立家庭"); return a ? a.querySelector("p").textContent : ""; })()`);
  check("F8 雲端模式的文案：成長頁回顧小字講「存到雲端」、家長區指南第 1 步不叫人去開雲端備份",
    growthNote === "夢想與回顧都會存到雲端" && guideStep1.includes("已存到雲端") && !guideStep1.includes("開啟雲端備份"), `${growthNote}｜${guideStep1}`);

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

  // ---------- F2：離線時頁面自己把送出鈕停用（金額改 0），恢復連線後維持停用（零用錢、存錢申請、家長區買入） ----------
  // 每一處：連線時填可送的金額 → 斷網（等雲端把鈕停用並標記）→ 金額改 0 → 恢復網路、等已連線 → 送出鈕還是停用
  const heldSubmit = (selector) => `(() => { const b = document.querySelector(${js(selector)}); return Boolean(b && b.disabled && b.dataset.cloudHeld === "1"); })()`;
  const zeroRound = async (label, { open, selector, amountSel, good, zero, after }) => {
    await open();
    await fill(B, amountSel, good);
    const enabledFirst = await B.eval(`(() => { const b = document.querySelector(${js(selector)}); return Boolean(b && !b.disabled); })()`);
    await B.offline(true);
    const heldOk = await B.waitFor(heldSubmit(selector), 6000).then(() => true, () => false);
    await fill(B, amountSel, zero);
    await B.offline(false);
    const readyOk = await waitReady(B).then(() => true, () => false);
    await sleep(300);
    const stillDisabled = await B.eval(`(() => { const b = document.querySelector(${js(selector)}); return b ? b.disabled : "找不到鈕"; })()`);
    check(`F2 ${label}：離線時金額改 0，恢復連線後送出鈕維持停用`, enabledFirst && heldOk && readyOk && stillDisabled === true,
      `一開始可按 ${enabledFirst}；離線時被雲端停用 ${heldOk}；恢復 ${readyOk}；恢復後停用 ${stillDisabled}`);
    if (after) await after();
  };
  const closeModalB = async () => { await click(B, "#modal-root [data-modal-close]"); await sleep(200); };
  await zeroRound("零用錢", {
    open: async () => { await B.eval(`location.hash = "#/"`); await B.waitFor(`document.querySelector('[data-action="open-allowance"]:not([disabled])')`, 5000); await click(B, '[data-action="open-allowance"]'); await B.waitFor(`document.querySelector("#money-amount")`, 5000); },
    selector: "#modal-root [data-submit]", amountSel: "#money-amount", good: "50", zero: "0", after: closeModalB,
  });
  await zeroRound("存錢申請（我想多存一點）", {
    open: async () => { await B.waitFor(`document.querySelector('[data-action="open-save-more"]:not([disabled])')`, 5000); await click(B, '[data-action="open-save-more"]'); await B.waitFor(`document.querySelector("#save-more-amount")`, 5000); },
    selector: "#modal-root [data-submit]", amountSel: "#save-more-amount", good: "10", zero: "0", after: closeModalB,
  });
  await unlockParent(B, PIN_B);
  await zeroRound("家長區買入", {
    open: async () => {
      await B.eval(`location.hash = "#/parent/investments"`);
      await B.waitFor(`document.querySelector('form[data-form="purchase"]')`, 8000);
      await fill(B, '[data-draft="purchase-symbol"]', "0050");
      await fill(B, '[data-draft="purchase-name"]', "元大台灣50");
      await fill(B, '[data-draft="purchase-units"]', "1");
      await B.eval(`(() => { const el = document.querySelector('[data-draft="purchase-confirm"]'); el.checked = true; el.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
    },
    selector: "[data-purchase-submit]", amountSel: '[data-draft="purchase-total-cost"]', good: "50", zero: "0",
    after: async () => { await fill(B, '[data-draft="purchase-units"]', ""); await B.eval(`(() => { const el = document.querySelector('[data-draft="purchase-confirm"]'); el.checked = false; el.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`); },
  });

  // ---------- F3／F4：離線時紀錄頁的刪除鈕（列上與「⋯」選單裡）、家長區本機快照清單的「還原」鈕都停用 ----------
  // 前置：清單裡要有快照才有「還原」鈕可驗。先記下 B 這時有幾份，再替 B 存一份（雲端模式收到新帳本 4 秒防抖才排快照，這時不一定有）
  const snapsBeforeF4 = await snapshots(B);
  facts.snapshotsBeforeF4 = Array.isArray(snapsBeforeF4) ? snapsBeforeF4.length : snapsBeforeF4;
  await B.eval(`(async () => { const db = ${mod("db")}; const st = ${mod("store")}; return db.takeSnapshot(st.getState(), "端對端 F4 前置"); })()`);
  await B.offline(true);
  await B.waitFor(`(() => { const el = document.querySelector("[data-cloud-status]"); return el && !/已連線|已存到雲端/.test(el.textContent); })()`, 6000);
  await B.eval(`location.hash = "#/history"`);
  await B.waitFor(`document.querySelectorAll('#app [data-action="delete"]').length > 0`, 8000);
  const historyDeletes = await B.eval(`[...document.querySelectorAll('#app [data-action="delete"]')].map((b) => b.disabled)`);
  await click(B, '#app [data-action="row-menu"]');
  await B.waitFor(`document.querySelector("#modal-root [data-menu-delete]")`, 5000);
  const menuDelete = await B.eval(`document.querySelector("#modal-root [data-menu-delete]").disabled`);
  await closeModalB();
  check("F3 離線：紀錄頁每一顆刪除鈕都停用（列上的與「⋯」選單裡的）", historyDeletes.length > 0 && historyDeletes.every(Boolean) && menuDelete === true,
    `列上 ${historyDeletes.length} 顆、停用 ${historyDeletes.filter(Boolean).length} 顆；選單裡 ${menuDelete}`);
  await B.eval(`location.hash = "#/parent"`);
  await B.waitFor(`document.querySelector("[data-snapshot-list]")`, 8000);
  await B.eval(`(() => { const d = document.querySelector("[data-snapshot-list]").closest("details"); if (d && !d.open) d.open = true; return true; })()`);   // 打開抽屜（toggle 事件）才會去 IndexedDB 讀清單
  const snapReady = await B.waitFor(`document.querySelectorAll('[data-action="restore-snapshot"]').length > 0`, 8000).then(() => true, () => false);
  const snapButtons = await B.eval(`[...document.querySelectorAll('[data-action="restore-snapshot"]')].map((b) => b.disabled)`);
  check("F4 離線：家長區本機快照清單（讀完才插進去的）每一顆「還原」都停用", snapReady && snapButtons.length > 0 && snapButtons.every(Boolean),
    `${snapButtons.length} 顆、停用 ${snapButtons.filter(Boolean).length} 顆（前置之前 B 有 ${facts.snapshotsBeforeF4} 份快照）；清單「${(await B.eval(`(document.querySelector("[data-snapshot-list]") || {}).textContent || ""`)).trim().slice(0, 80)}」`);
  await B.offline(false);
  await waitReady(B);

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

  // ---------- F1：黑洞（Wi‑Fi 連著卻上不了網：TCP 接受、資料丟掉、連線不關，navigator.onLine 照樣 true） ----------
  // 第三台 D 經過 blackhole.mjs 的代理連雲端（加入前就把雲端位址指向代理）。online／visibilitychange 事件是這裡用 dispatchEvent 發的（瀏覽器在這種情況自己不會發 online）
  {
    const workerUrl = new URL(WORKER);
    proxy = await startBlackhole({ port: port(), target: { host: workerUrl.hostname, port: Number(workerUrl.port) } });
    chromeD = await launchChrome({ port: port(), userDataDir: `${OUT}/chrome-d` });
    const D = await chromeD.newPage({ width: 390, height: 844, mobile: true, userAgent: IPHONE_UA });
    await unlockParent(A, PIN_A);
    await click(A, '[data-cloud="pair"]');
    await A.waitFor(`document.querySelector("[data-cloud-pair-code] b") && document.querySelector("[data-cloud-pair-code] b").textContent.trim() !== ${js(lastPairCode)}`, 10000);
    const codeD = await A.eval(`document.querySelector("[data-cloud-pair-code] b").textContent.trim()`);
    lastPairCode = codeD;
    await D.goto(`${DOCS}/`);
    await D.eval(`localStorage.setItem("money-island.v1.cloud.base", ${js(proxy.url)})`);
    await D.waitFor(`document.querySelector('[data-mode="join"]')`, 10000);
    await click(D, '[data-mode="join"]');
    await D.waitFor(`document.querySelector('form[data-form="join"]')`, 5000);
    await fill(D, 'input[name="joinCode"]', codeD);
    await fill(D, 'input[name="joinLabel"]', "D 的手機（黑洞測試）");
    await click(D, 'form[data-form="join"] .form-actions button');   // v31：先送配對碼，家長碼才出第二步設操作碼
    await D.waitFor(`document.querySelector('form[data-form="join-pin"]')`, 10000);
    await fill(D, 'input[name="joinPin"]', "8642");
    await fill(D, 'input[name="joinPinAgain"]', "8642");
    await markDoc(D);
    await click(D, 'form[data-form="join-pin"] .form-actions button');
    await waitNewDoc(D);
    await waitReady(D);
    const confD = await D.eval(`JSON.parse(localStorage.getItem("money-island.v1.cloud"))`);
    check("F1 前置：D 經過代理加入（雲端位址是代理）、已連線", confD.base === proxy.url && /已連線/.test(await statusText(D)), `${confD.base}；${await statusText(D)}`);
    const dReady = async () => D.eval(`(() => { const el = document.querySelector("[data-cloud-status]"); return Boolean(el && /已連線|已存到雲端/.test(el.textContent)); })()`);

    // ---- 1. 送出中被黑洞卡住：op 到得了雲端（A 看得到）、ack 回不來；握手卡住 8 秒後換新的一條；恢復後不靠任何事件自己回來，同一個 opId 重送、雲端只有 1 筆 ----
    const framesBefore1 = D.framesSent.length;
    proxy.mode = "blackhole";
    await D.eval(`(async () => { const st = ${mod("store")};
      window.__bh1 = st.addTransaction({ profileId: st.getState().profiles[0].id, kind: "allowance", amount: 37, operationId: "e2e-bh-1" }).then(() => "ok", (e) => "丟錯：" + e.message);
      return true; })()`);
    const appliedMs = await waitOp(A, "e2e-bh-1", 5000);
    check("F1 黑洞：D 送出的 op 到得了雲端（A 看得到）、D 這邊 navigator.onLine 還是 true、狀態不是已連線",
      appliedMs < 5000 && (await D.eval("navigator.onLine")) === true && !(await dReady()), `A ${appliedMs} ms 看到；D 狀態「${await statusText(D)}」`);
    const socketsAt1 = D.sockets;
    // 15 秒沒 ack → 斷線、退讓後開新的一條（卡在黑洞）→ 8 秒沒 welcome → 丟掉、退讓後再開一條
    const t1 = Date.now();
    while (D.sockets < socketsAt1 + 2 && Date.now() - t1 < 45000) await sleep(200);
    const times = D.socketTimes.slice(socketsAt1);
    const gap = times.length >= 2 ? times[1] - times[0] : Infinity;
    check("F1 黑洞：握手卡住的那條 8 秒後被丟掉、照退讓開了新的一條（不會永遠卡著）", gap >= 8000 && gap < 12000,
      `新連線 ${times.length} 條；第一條到第二條隔 ${gap} ms（8 秒握手逾時＋退讓 2–2.5 秒）；代理接了 ${proxy.hung} 條掛著的連線`);
    proxy.mode = "pass";
    const restoredAt = Date.now();
    let back1 = Infinity;
    while (Date.now() - restoredAt < 25000) { if (await dReady()) { back1 = Date.now() - restoredAt; break; } await sleep(100); }
    const bh1 = await D.eval("Promise.race([window.__bh1, new Promise((r) => setTimeout(() => r('還在等'), 5000))])");
    const bh1Ids = D.framesSent.slice(framesBefore1).filter((text) => text.startsWith('{"t":"op"') && text.includes('"e2e-bh-1"')).map((text) => /"opId":"([^"]+)"/.exec(text)[1]);
    const countBh1 = async (page) => (await state(page)).activities.filter((a) => a.operationId === "e2e-bh-1").length;
    check("F1 黑洞恢復（沒有 online／前景事件，只靠握手逾時＋退讓）：D 自己連回來、那一筆顯示成功", bh1 === "ok" && back1 < 25000, `恢復後 ${back1} ms 連回；結果 ${bh1}`);
    check("F1 黑洞恢復：同一個 opId 送了兩次（原本＋恢復後重送）、雲端只有 1 筆（A、D 都是 1）",
      bh1Ids.length === 2 && bh1Ids[0] === bh1Ids[1] && (await countBh1(A)) === 1 && (await countBh1(D)) === 1, `${bh1Ids.join(" / ")}；A ${await countBh1(A)}、D ${await countBh1(D)}`);
    facts.blackhole = { appliedMs, socketGapMs: gap, recoverNoEventMs: back1 };

    // ---- 2、3. 回到前景時連線已死（送 ping、5 秒沒 pong → 重開一條卡在黑洞）；恢復後發 online／visibilitychange，3 秒內可以記帳 ----
    for (const [name, fire] of [["online 事件", `dispatchEvent(new Event("online"))`], ["回到前景（visibilitychange）", `document.dispatchEvent(new Event("visibilitychange"))`]]) {
      proxy.mode = "blackhole";
      const before = D.sockets;
      await D.eval(`document.dispatchEvent(new Event("visibilitychange")), true`);    // 已連線時：送 ping，等不到 pong
      const t0 = Date.now();
      while (D.sockets <= before && Date.now() - t0 < 12000) await sleep(100);
      await sleep(500);
      const stuckText = await statusText(D);
      const stuckOk = D.sockets > before && !(await dReady());
      proxy.mode = "pass";
      const at = Date.now();
      await D.eval(`${fire}, true`);
      let ms = Infinity;
      while (Date.now() - at < 10000) { if (await dReady()) { ms = Date.now() - at; break; } await sleep(50); }
      const id = `e2e-bh-${name === "online 事件" ? 2 : 3}`;
      const wrote = await D.eval(`(async () => { const st = ${mod("store")}; try { await st.addTransaction({ profileId: st.getState().profiles[0].id, kind: "allowance", amount: 38, operationId: ${js(id)} }); return "ok"; } catch (e) { return e.message; } })()`);
      check(`F1 黑洞恢復後發${name}：3 秒內恢復可以記帳`, stuckOk && ms < 3000 && wrote === "ok" && (await waitOp(A, id)) < 2000,
        `卡住時「${stuckText}」；發事件後 ${ms} ms 連上；記一筆：${wrote}`);
      facts.blackhole[name] = ms;
    }

    // D 停止雲端記帳（撤銷自己），後面的裝置清單照舊只有 A、B
    await markDoc(D);
    await D.eval(`(async () => { const cloud = ${mod("cloud")}; cloud.stopCloud().catch(() => {}); return true; })()`);
    await waitNewDoc(D);
    check("F1 收尾：D 停止雲端記帳", (await D.eval(`localStorage.getItem("money-island.v1.cloud")`)) === null);
    await chromeD.close();
    chromeD = null;
  }

  // ---------- 行情更新的雲端路徑（store 先在副本上試算，有變才送 applyQuotes）：攔證交所回假行情 ----------
  // 兩台雲端模式按「更新行情」：A 按（有變、送 op）、B 再按（抓了行情但沒有一檔會變、不送 op）；
  // 同一份帳本、同一組假行情在本機模式（第四台 Q）按一次，持股、孩子、新增的市值紀錄逐欄相同（只排除跟「現在」有關的欄位）
  {
    const taipeiNow = new Date(Date.now() + 8 * 3600_000);
    const rocYear = taipeiNow.getUTCFullYear() - 1911;
    const rocDate = `${rocYear}/${String(taipeiNow.getUTCMonth() + 1).padStart(2, "0")}/${String(taipeiNow.getUTCDate()).padStart(2, "0")}`;
    const PRICES = { "0050": "151.35", "2330": "1,085.00" };
    const hits = new Map();
    const fakeTwse = async (page) => {
      hits.set(page, 0);
      page.conn.listeners.add((msg) => {
        if (msg.sessionId !== page.sessionId || msg.method !== "Fetch.requestPaused") return;
        const symbol = new URL(msg.params.request.url).searchParams.get("stockNo") || "";
        hits.set(page, hits.get(page) + 1);
        const price = PRICES[symbol];
        const body = price
          ? { stat: "OK", title: `${rocYear}年 ${symbol} 測試標的 日收盤價及月平均收盤價`, fields: ["日期", "收盤價"], data: [[rocDate, price], ["月平均收盤價", price]] }
          : { stat: "很抱歉，沒有符合條件的資料!" };
        page.send("Fetch.fulfillRequest", {
          requestId: msg.params.requestId, responseCode: 200,
          responseHeaders: [{ name: "content-type", value: "application/json; charset=utf-8" }, { name: "access-control-allow-origin", value: "*" }],
          body: Buffer.from(JSON.stringify(body)).toString("base64"),
        }).catch(() => {});
      });
      await page.send("Fetch.enable", { patterns: [{ urlPattern: "*twse.com.tw*", requestStage: "Request" }] });
    };
    // 自動行情（連上雲端、開 app 時）的 30 分鐘旗標先設好：不讓它搶在按鈕前面把行情寫進去
    const blockAutoQuotes = (page, familyId) => page.eval(`localStorage.setItem(${js(`money-island-auto-quote:${familyId}`)}, String(Date.now())), true`);
    await fakeTwse(A);
    await fakeTwse(B);
    const familyIdQ = (await state(A)).family.id;
    await blockAutoQuotes(A, familyIdQ);
    await blockAutoQuotes(B, familyIdQ);
    const kid0 = (await state(A)).profiles[0].id;
    for (const [symbol, name, units, totalCost] of [["0050", "元大台灣50", 1, 100], ["2330", "台積電", 0.1, 90]]) {
      await A.eval(`(async () => { const st = ${mod("store")}; await st.addInvestmentPurchase({ profileId: ${js(kid0)}, symbol: ${js(symbol)}, name: ${js(name)}, category: "股票",
        units: ${units}, totalCost: ${totalCost}, operationId: ${js(`e2e-q-buy-${symbol}`)}, parentPin: ${js(PIN_A)} }); return true; })()`);
    }
    await B.waitFor(`JSON.parse(localStorage.getItem("money-island.v1.cloudcache")).ledger.holdings.length >= 2`, 5000);
    const ledgerBefore = await state(A);
    const pressRefresh = async (page, pin) => {
      await page.eval(`(async () => { const cloud = ${mod("cloud")}; if (cloud.isOn()) cloud.setDeviceField("selectedProfileId", ${js(kid0)}, { notify: true }); return true; })()`);
      await unlockParent(page, pin);
      await page.eval(`location.hash = "#/parent/investments"`);
      await page.waitFor(`document.querySelector('[data-action="refresh-quotes"]:not([disabled])')`, 8000);
      const hitsBefore = hits.get(page);
      const framesBefore = page.framesSent.length;
      await click(page, '[data-action="refresh-quotes"]');
      const t0 = Date.now();
      while (hits.get(page) - hitsBefore < 2 && Date.now() - t0 < 15000) await sleep(50);   // 兩檔都去抓了
      await page.waitFor(`document.querySelector('[data-action="refresh-quotes"]') && !document.querySelector('[data-action="refresh-quotes"]').disabled`, 15000);
      await sleep(400);
      return { fetched: hits.get(page) - hitsBefore, quoteOps: page.framesSent.slice(framesBefore).filter((text) => text.includes('"type":"applyQuotes"')).length };
    };
    const pressA = await pressRefresh(A, PIN_A);
    await B.waitFor(`JSON.parse(localStorage.getItem("money-island.v1.cloudcache")).ledger.holdings.every((h) => h.quoteAsOf)`, 5000).catch(() => {});
    const pressB = await pressRefresh(B, PIN_B);
    // 本機模式對照：同一份帳本放進第四台的本機帳本鑰匙、同一組假行情、按同一顆鈕
    chromeQ = await launchChrome({ port: port(), userDataDir: `${OUT}/chrome-q` });
    const Q = await chromeQ.newPage({ width: 1280, height: 800 });
    await fakeTwse(Q);
    await Q.goto(`${DOCS}/`);
    const localLedger = { ...ledgerBefore, meta: { ...(ledgerBefore.meta || {}), selectedProfileId: kid0 } };
    await Q.eval(`(async () => { localStorage.setItem("money-island.v1", ${js(JSON.stringify(localLedger))}); const pin = ${mod("pin")}; await pin.setup("9753"); return true; })()`);
    await blockAutoQuotes(Q, familyIdQ);
    await Q.goto(`${DOCS}/?boot=2#/`);
    await Q.waitFor(`document.querySelector(".page-body")`, 10000);
    const pressQ = await pressRefresh(Q, "9753");
    const TIME_FIELDS = ["updatedAt", "priceUpdatedAt", "createdAt", "fetchedAt", "lastSyncedAt", "id"];   // 都是寫入當下的時間或新產生的 id
    const strip = (value) => JSON.parse(JSON.stringify(value, (key, v) => (TIME_FIELDS.includes(key) ? undefined : v)));
    const beforeIds = new Set(ledgerBefore.activities.map((a) => a.id));
    const view = (s) => ({
      holdings: strip(s.holdings),
      profiles: strip(s.profiles),
      newActivities: strip(s.activities.filter((a) => !beforeIds.has(a.id)).sort((x, y) => String(x.label).localeCompare(String(y.label)))),
      quoteRefresh: strip(s.quoteRefresh || null),
    });
    const vA = view(await state(A));
    const vB = view(await state(B));
    const vQ = view(await state(Q));
    facts.quotes = { pressA, pressB, pressQ, cloud: vA, local: vQ };
    const diffKeys = Object.keys(vQ).filter((key) => JSON.stringify(vA[key]) !== JSON.stringify(vQ[key]));
    check("行情（雲端）：A 按「更新行情」抓了兩檔、送一個 applyQuotes，兩檔都寫進行情與市值",
      pressA.fetched >= 2 && pressA.quoteOps === 1 && vA.holdings.length === 2 && vA.holdings.every((h) => h.quoteAsOf && h.quotePrice > 0) && vA.newActivities.length === 2,
      `抓 ${pressA.fetched} 次、送 ${pressA.quoteOps} 個 op；${vA.holdings.map((h) => `${h.symbol}:${h.quotePrice}→${h.marketValue}`).join("、")}`);
    check("行情（雲端）：B 再按一次有去抓（攔到請求），但沒有一檔會變：不送 op", pressB.fetched >= 2 && pressB.quoteOps === 0, `抓 ${pressB.fetched} 次、送 ${pressB.quoteOps} 個 op`);
    check("行情：A、B（雲端）與 Q（本機模式，同一份帳本、同一組假行情）的持股、孩子、新增的市值紀錄、quoteRefresh 逐欄相同（排除 updatedAt、priceUpdatedAt、createdAt、fetchedAt、lastSyncedAt、id）",
      diffKeys.length === 0 && JSON.stringify(vA) === JSON.stringify(vB) && pressQ.fetched >= 2,
      diffKeys.length ? `不同：${diffKeys.join("、")}` : `${vQ.holdings.length} 檔持股、${vQ.profiles.length} 位孩子、${vQ.newActivities.length} 筆市值紀錄`);
    await chromeQ.close();
    chromeQ = null;
  }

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
  const toastB7 = await B.eval(`(document.querySelector("#toast-root") || {}).textContent || ""`);
  const modalB7 = await B.eval(`Boolean(document.querySelector("#modal-root .modal"))`);
  check("F6 別台換了整份帳本：這台（沒開彈窗）也顯示「另一台裝置換了整份帳本…在家長區『本機快照』找得到」",
    !modalB7 && toastB7.includes("另一台裝置換了整份帳本（例如還原備份）。換之前的版本已存成快照，在家長區『本機快照』找得到。"), toastB7.trim());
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
  await A.waitFor(`document.querySelector("[data-cloud-pair-code] b") && document.querySelector("[data-cloud-pair-code] b").textContent.trim() !== ${js(lastPairCode)}`, 10000);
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
  const toastDelete = await B.eval(`(document.querySelector("#toast-root") || {}).textContent || ""`);
  check("F8 自己按刪除的 B 重開後講自己的那句（不講「可能是另一台裝置按的」）",
    toastDelete.includes("雲端資料已經刪除，這台改回只存在這台裝置的帳本") && !toastDelete.includes("可能是另一台裝置按的"), toastDelete.trim());
  check("刪除雲端資料：B 回本機模式、帳本內容保留",(await B.eval(`localStorage.getItem("money-island.v1.cloud")`)) === null && afterDelete.activities.length === beforeDelete.activities.length);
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
  await C.eval(`location.hash = "#/growth"`);
  await C.waitFor(`document.querySelector(".review-notice")`, 8000);
  const cGrowthNote = await C.eval(`document.querySelector(".review-notice").textContent.trim()`);
  check("F8 本機模式的文案照舊：成長頁回顧小字「夢想與回顧都會自動備份」", cGrowthNote === "夢想與回顧都會自動備份", cGrowthNote);
  await unlockParent(C, "2468");
  const cGuide = await C.eval(`(() => { const g = document.querySelector(".parent-guide"); const a = g && [...g.querySelectorAll("article")].find((el) => el.querySelector("h4") && el.querySelector("h4").textContent === "建立家庭"); return a ? a.querySelector("p").textContent : ""; })()`);
  check("F8 本機模式的文案照舊：家長區指南第 1 步", cGuide === "設定家長操作碼與孩子名字，並在「資料與備份」開啟雲端備份。", cGuide);
  const cHasCard =await C.eval(`Boolean(document.querySelector('[data-cloud="open"]'))`);
  check("本機模式：主要路由都畫得出來、沒有 JS 錯誤", routeIssues.length === 0 && C.errors.length === 0, `${routeIssues.join(",")} ${C.errors.slice(0, 2).join(" | ")}`);
  check("本機模式：沒開過任何 WebSocket、沒有雲端狀態列、沒有雲端鑰匙、家長區有「開啟雲端記帳」",
    C.sockets === 0 && !(await C.eval(`Boolean(document.querySelector("[data-cloud-status]"))`)) && (await C.eval(`Object.keys(localStorage).filter((k) => k.includes("cloud")).length`)) === 0 && cHasCard);
  check("本機模式：記帳照常（存進本機帳本鑰匙）", (await C.eval(`JSON.parse(localStorage.getItem("money-island.v1")).activities.some((a) => a.operationId === "e2e-local-1")`)));

  // ---------- v31 孩子裝置：獨立的家庭（三個孩子）。P＝家長（1280×800），K＝孩子共用的平板（390×844） ----------
  // P 開雲端 → 拿「孩子裝置」配對碼 → K 加入（沒有設操作碼畫面）→ K 看得到三個孩子、切換 → K 送存錢申請，P 的待辦 2 秒內出現、核准，
  // K 看到餘額變化 → K 從 console 強行送 addTransaction（繞過這台的防線、自己開一條 WebSocket）被雲端拒絕 → K 打 #/parent 看到說明 → P 移除 K，K 改回本機
  const CHILD_TEXT = "這台是孩子裝置，這件事要請爸媽在他們的裝置上做";
  const PIN_P = "1593";
  chromeP = await launchChrome({ port: port(), userDataDir: `${OUT}/chrome-kid-parent` });
  chromeK = await launchChrome({ port: port(), userDataDir: `${OUT}/chrome-kid-tablet` });
  const P = await chromeP.newPage({ width: 1280, height: 800 });
  const K = await chromeK.newPage({ width: 390, height: 844, mobile: true, userAgent: IPHONE_UA, deviceScaleFactor: 2 });
  // 同一個畫面 390 與 1280 各截一張（截完換回原本的大小）
  const shotBoth = async (page, selector, name, original) => {
    for (const [width, height, mobile, scale] of [[390, 844, true, 2], [1280, 800, false, 1]]) {
      await page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: scale, mobile });
      await sleep(300);
      await shotOf(page, selector, `${name}-${width}.png`);
    }
    await page.send("Emulation.setDeviceMetricsOverride", original);
    await sleep(200);
  };
  const P_SIZE = { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false };
  const K_SIZE = { width: 390, height: 844, deviceScaleFactor: 2, mobile: true };
  const kidStatus = async () => statusText(K);
  await P.goto(`${DOCS}/`);
  await P.eval(`(async () => {
    localStorage.setItem("money-island.v1.cloud.base", ${js(WORKER)});
    const s = ${mod("state")};
    localStorage.setItem("money-island.v1", JSON.stringify(s.freshState({ familyName: "孩子裝置測試家", kidNames: ["小安", "小晴", "小宇"], savingsRate: 30 })));
    const pin = ${mod("pin")};
    await pin.setup(${js(PIN_P)});
    return true;
  })()`);
  await P.goto(`${DOCS}/?boot=2#/`);
  await P.waitFor(`document.querySelector(".page-body")`, 10000);
  await addTx(P, 0, 500, "e2e-kid-seed-0");
  await unlockParent(P, PIN_P);
  await fill(P, '[data-cloud-draft="openCode"]', OPEN_CODE);
  await fill(P, '[data-cloud-draft="label"]', "爸爸的電腦");
  await markDoc(P);
  await click(P, '[data-cloud="open"]');
  await confirm(P);
  await waitNewDoc(P);
  await waitReady(P);
  await unlockParent(P, PIN_P);
  await shotBoth(P, "[data-cloud-pair-section]", "k1-parent-pair-roles", P_SIZE);
  const roleButtons = await P.eval(`[...document.querySelectorAll('[data-cloud="pair"]')].map((b) => b.dataset.role + "：" + b.textContent.replace(/\\s+/g, ""))`);
  check("孩子裝置：家長的「讓另一台加入」先選角色（家長裝置、孩子裝置兩顆）", roleButtons.length === 2 && roleButtons[0].startsWith("parent：家長裝置") && roleButtons[1] === "child：孩子裝置孩子共用的平板：能看、能送出申請，不能記帳", roleButtons.join(" | "));
  await click(P, '[data-cloud="pair"][data-role="child"]');
  await P.waitFor(`document.querySelector("[data-cloud-pair-code] b")`, 10000);
  const kidCode = await P.eval(`document.querySelector("[data-cloud-pair-code] b").textContent.trim()`);
  const kidCodeRole = await P.eval(`document.querySelector("[data-cloud-pair-code]").dataset.cloudPairRole + "｜" + document.querySelector("[data-cloud-pair-code]").textContent.replace(/\\s+/g, "")`);
  check("孩子裝置：拿到孩子裝置的配對碼（6 位數，標「孩子裝置的配對碼」）", /^\d{6}$/.test(kidCode) && kidCodeRole.startsWith("child｜孩子裝置的配對碼"), `${kidCode} ${kidCodeRole}`);
  await shotBoth(P, "[data-cloud-pair-section]", "k2-parent-child-code", P_SIZE);

  await K.goto(`${DOCS}/`);
  await K.eval(`localStorage.setItem("money-island.v1.cloud.base", ${js(WORKER)})`);
  await K.waitFor(`document.querySelector('[data-mode="join"]')`, 10000);
  await click(K, '[data-mode="join"]');
  await K.waitFor(`document.querySelector('form[data-form="join"]')`, 5000);
  const joinFormPins = await K.eval(`document.querySelectorAll("[data-pin-input]").length`);
  await fill(K, 'input[name="joinCode"]', kidCode);
  await fill(K, 'input[name="joinLabel"]', "孩子的平板");
  await markDoc(K);
  await click(K, 'form[data-form="join"] .form-actions button');
  // 重新整理之前（還是同一份文件）有沒有出現過「設操作碼」那一步
  await K.waitFor(`!window.__e2eMark || document.querySelector('form[data-form="join-pin"]')`, 15000);
  const sawPinStep = await K.eval(`Boolean(window.__e2eMark && document.querySelector('form[data-form="join-pin"]'))`);
  await waitNewDoc(K);
  await K.waitFor(`(() => { const el = document.querySelector("[data-cloud-status]"); return el && el.textContent.includes("孩子裝置"); })()`, 15000);
  const confK = await K.eval(`JSON.parse(localStorage.getItem("money-island.v1.cloud"))`);
  const kidPin = await K.eval(`(async () => { const pin = ${mod("pin")}; return pin.status(); })()`);
  check("孩子裝置加入：表單沒有操作碼欄、送出後沒有設操作碼那一步、這台沒有設操作碼、cloud 鑰匙 role child",
    joinFormPins === 0 && !sawPinStep && kidPin === "setup" && confK && confK.role === "child", `操作碼欄 ${joinFormPins}、第二步 ${sawPinStep}、pin ${kidPin}、role ${confK && confK.role}`);
  check("孩子裝置：頂端狀態行「雲端記帳 · 孩子裝置」", (await kidStatus()) === "雲端記帳 · 孩子裝置", await kidStatus());
  const kidHome = await K.eval(`({ allowance: Boolean(document.querySelector('[data-action="open-allowance"]')), spend: Boolean(document.querySelector('[data-action="open-spend"]')),
    saveMore: Boolean(document.querySelector('[data-action="open-save-more"]')), parentLinks: document.querySelectorAll('a[href^="#/parent"], .lock-btn, [data-pin-input]').length,
    kids: [...document.querySelectorAll("[data-kid-switcher] [data-choose-profile]")].map((b) => b.textContent.trim()) })`);
  check("孩子裝置首頁：沒有「記一筆零用錢」「記一筆花費」、有「我想多存一點到爸媽銀行」、沒有家長區入口與操作碼欄",
    !kidHome.allowance && !kidHome.spend && kidHome.saveMore && kidHome.parentLinks === 0, JSON.stringify(kidHome));
  // 2026-12 孩子裝置驗收：iOS 安裝提示（K 是 iPhone UA、不是主畫面 app）照樣顯示，但不講「偶爾還是要備份喔」（innerText 看得到的字）
  const kidHint = await K.eval(`(() => { const el = document.getElementById("install-hint"); return el ? { hidden: el.hidden, text: el.innerText } : null; })()`);
  check("孩子裝置的 iOS 安裝提示：顯示、講加入主畫面，但沒有「備份」", Boolean(kidHint) && !kidHint.hidden && kidHint.text.includes("加入主畫面") && !kidHint.text.includes("備份"), JSON.stringify(kidHint));
  const kidNames = await K.eval(`(async () => { const st = ${mod("store")}; return st.getState().profiles.map((p) => p.name); })()`);
  check("孩子裝置：看得到三個孩子（姓名列三顆）", kidNames.length === 3 && kidHome.kids.length === 3 && kidNames.every((name) => kidHome.kids.some((text) => text.includes(name))), `${kidNames.join("、")}｜${kidHome.kids.join("、")}`);
  const switched = [];
  for (const index of [1, 2, 0]) {
    await K.eval(`document.querySelectorAll("[data-kid-switcher] [data-choose-profile]")[${index}].click(), true`);
    await sleep(300);
    switched.push(await K.eval(`(() => { const b = document.querySelector('[data-kid-switcher] [aria-pressed="true"]'); return b ? b.textContent.trim() : ""; })()`));
  }
  check("孩子裝置：姓名按鈕切換正常（第二位、第三位、回第一位）", kidNames.every((name, i) => switched[[2, 0, 1][i]].includes(name)), switched.join(" → "));
  await shotBoth(K, ".page-body", "k3-kid-home", K_SIZE);

  // 存錢申請：K 用畫面送，P 的待辦 2 秒內出現、核准，K 看到餘額變化
  await unlockParent(P, PIN_P);
  const kidBefore = (await state(K)).profiles[0];
  await click(K, '[data-action="open-save-more"]');
  await K.waitFor(`document.querySelector("#save-more-amount")`, 5000);
  await fill(K, "#save-more-amount", "50");
  await K.waitFor(`document.querySelector("#modal-root [data-submit]:not([disabled])")`, 5000);
  const requestAt = Date.now();
  await click(K, "#modal-root [data-submit]");
  await P.waitFor(`document.querySelector('[data-action="approve-transfer"]')`, 5000);
  const inboxMs = Date.now() - requestAt;
  check("孩子裝置送存錢申請：家長的待辦 2 秒內出現", inboxMs < 2000, `${inboxMs} ms`);
  await click(P, '[data-action="approve-transfer"]');
  await K.waitFor(`(() => { const c = JSON.parse(localStorage.getItem("money-island.v1.cloudcache") || "null"); const t = c && c.ledger.savingsTransfers[0]; return t && t.status === "approved"; })()`, 5000);
  const kidAfter = (await state(K)).profiles[0];
  check("家長核准後：孩子裝置看到餘額變化（撲滿 −50、爸媽銀行 +50）", kidAfter.spendingBalance === kidBefore.spendingBalance - 50 && kidAfter.bankBalance === kidBefore.bankBalance + 50,
    `撲滿 ${kidBefore.spendingBalance}→${kidAfter.spendingBalance}、爸媽銀行 ${kidBefore.bankBalance}→${kidAfter.bankBalance}`);

  // 強行送 addTransaction：先走這台的 store（第二道防線擋下、沒送出），再自己開一條 WebSocket 繞過（雲端擋下）
  const kidFramesBefore = K.framesSent.length;
  const viaStore = await K.eval(`(async () => { const st = ${mod("store")}; try { await st.addTransaction({ profileId: st.getState().profiles[0].id, kind: "allowance", amount: 999, operationId: "e2e-kid-force-store" }); return "沒有丟錯"; } catch (e) { return e.message; } })()`);
  check("孩子裝置從 console 呼叫 store.addTransaction：這台直接丟那一句、沒有送出", viaStore === CHILD_TEXT && !K.framesSent.slice(kidFramesBefore).some((f) => f.includes("e2e-kid-force-store")), viaStore);
  const forced = await K.eval(`(async () => {
    const conf = JSON.parse(localStorage.getItem("money-island.v1.cloud"));
    const st = ${mod("store")};
    const ws = new WebSocket(conf.base.replace(/^http/, "ws") + "/v1/families/" + conf.familyId + "/ws");
    const inbox = [];
    const next = (pred) => new Promise((resolve) => { const t = setInterval(() => { const m = inbox.find(pred); if (m) { clearInterval(t); resolve(m); } }, 20); setTimeout(() => { clearInterval(t); resolve(null); }, 8000); });
    ws.onmessage = (e) => { try { inbox.push(JSON.parse(e.data)); } catch (x) {} };
    await new Promise((resolve) => { ws.onopen = resolve; });
    ws.send(JSON.stringify({ t: "hello", proto: 1, build: "console", token: conf.token, deviceId: conf.deviceId }));
    const welcome = await next((m) => m.t === "welcome");
    ws.send(JSON.stringify({ t: "op", opId: "e2e-kid-force-ws-0001", type: "addTransaction", input: { profileId: st.getState().profiles[0].id, kind: "allowance", amount: 999, operationId: "e2e-kid-force-ws" } }));
    const ack = await next((m) => m.t === "ack");
    ws.close();
    return { welcomeRole: welcome && welcome.role, ack };
  })()`);
  await sleep(300);
  const forcedLanded = (await hasOp(P, "e2e-kid-force-ws")) || (await hasOp(K, "e2e-kid-force-ws"));
  check("孩子裝置繞過這台的防線、自己開 WebSocket 送 addTransaction：真的送出了、雲端回 ok:false「這台是孩子裝置，…」、兩台帳本都沒有這一筆",
    K.framesSent.some((f) => f.includes("e2e-kid-force-ws-0001")) && forced.welcomeRole === "child" && forced.ack && forced.ack.ok === false && forced.ack.error === CHILD_TEXT && !forcedLanded, JSON.stringify(forced));
  // 被拒絕的提示：沒有正常的畫面路徑會碰到（按鈕都不顯示），這裡把雲端回的那句用 showStatus 顯示出來截圖
  await K.eval(`(async () => { const common = ${mod("ui/common")}; common.showStatus(${js(forced.ack ? forced.ack.error : "")}, "error", { ms: 20000 }); return true; })()`);
  await shotBoth(K, "body", "k5-kid-rejected-toast", K_SIZE);

  // #/parent、#/parent/investments：說明卡，沒有操作碼欄、不能設定並解鎖
  const notices = [];
  for (const route of ["#/parent", "#/parent/investments"]) {
    await K.eval(`location.hash = ${js(route)}`);
    await K.waitFor(`document.querySelector("[data-child-device-notice]")`, 5000);
    notices.push(await K.eval(`({ text: document.querySelector("[data-child-device-notice] p").textContent.trim(), pins: document.querySelectorAll("[data-pin-input]").length,
      unlock: document.body.textContent.includes("設定並解鎖"), forms: document.querySelectorAll(".page-body form").length })`));
  }
  check("孩子裝置打 #/parent、#/parent/investments：說明「這台是孩子裝置。記帳、核准、設定要在爸媽的裝置上做。」、沒有操作碼欄、沒有「設定並解鎖」",
    notices.every((n) => n.text === "這台是孩子裝置。記帳、核准、設定要在爸媽的裝置上做。" && n.pins === 0 && !n.unlock && n.forms === 0), JSON.stringify(notices));
  await K.eval(`location.hash = "#/parent"`);
  await K.waitFor(`document.querySelector("[data-child-device-notice]")`, 5000);
  await shotBoth(K, "body", "k4-kid-parent-notice", K_SIZE);
  await K.eval(`location.hash = "#/"`);
  await K.waitFor(`document.querySelector(".page-body")`, 5000);

  // P 移除 K：K 改回本機
  await unlockParent(P, PIN_P);
  await click(P, '[data-cloud="devices"]');
  await P.waitFor(`document.querySelector("[data-cloud-devices]")`, 5000);
  const kidRow = await P.eval(`(() => { const row = document.querySelector('[data-cloud-device="${confK.deviceId}"]'); return row ? row.textContent.replace(/\\s+/g, " ").trim() : ""; })()`);
  check("家長的裝置清單：孩子的平板標「孩子裝置」、這台標「家長裝置」", kidRow.includes("孩子的平板") && kidRow.includes("孩子裝置")
    && (await P.eval(`(document.querySelector('[data-cloud-device-role="parent"]') || {}).textContent || ""`)).includes("家長裝置"), kidRow);
  // v35：孩子裝置收了這麼多次推送，IndexedDB 一份快照都沒有；再放兩份（模擬舊版留下的雲端帳本快照＋一份 pre-cloud），移除後只剩 pre-cloud
  await sleep(4500);   // 一般推送的快照有 4 秒防抖：等過防抖時間再數
  const kidSnapsBefore = await snapshots(K);
  await K.eval(`(async () => { const db = ${mod("db")}; await db.takeSnapshot({}, "e2e 舊版雲端帳本快照"); await db.takeSnapshot({}, "e2e pre-cloud", { preCloud: true }); return true; })()`);
  check("v35 孩子裝置：收到推送也不存快照（IndexedDB 沒有任何一份）", Array.isArray(kidSnapsBefore) && kidSnapsBefore.length === 0, JSON.stringify(kidSnapsBefore).slice(0, 200));
  await markDoc(K);
  await click(P, `[data-cloud="remove"][data-device-id="${confK.deviceId}"]`);
  await confirm(P);
  await waitNewDoc(K, 10000);
  await K.waitFor(`document.querySelector(".setup-card")`, 10000);
  // 2026-12 孩子裝置驗收：孩子裝置被移除後不把雲端帳本留成本機帳本——清掉雲端鑰匙、回第一次使用頁、講一次那句
  const kidLocal = await K.eval(`({ hash: location.hash, setup: Boolean(document.querySelector(".setup-card")), status: Boolean(document.querySelector("[data-cloud-status]")),
    keys: ["money-island.v1", "money-island.v1.cloud", "money-island.v1.cloudcache", "money-island.v1.cloud.device", "money-island.v1.cloud.seen"].map((k) => localStorage.getItem(k)),
    toast: (document.querySelector("#toast-root") || {}).textContent || "" })`);
  check("家長移除孩子裝置：K 回第一次使用頁、localStorage 沒有帳本（本機帳本與四把雲端鑰匙都沒有）、沒有雲端狀態行、講「這台已經從雲端記帳移除。要再加入，請爸媽給新的配對碼。」",
    kidLocal.hash === "#/setup" && kidLocal.setup && !kidLocal.status && kidLocal.keys.every((v) => v === null) && kidLocal.toast.includes("這台已經從雲端記帳移除。要再加入，請爸媽給新的配對碼。"), JSON.stringify(kidLocal));
  await shotBoth(K, "body", "k6-kid-removed-setup", K_SIZE);
  const kidSnapsAfter = await snapshots(K);
  check("v35 孩子裝置被移除：加入後的快照（雲端帳本）清掉了，pre-cloud 留著（真的 IndexedDB）",
    Array.isArray(kidSnapsAfter) && kidSnapsAfter.length === 1 && kidSnapsAfter[0].reason === "e2e pre-cloud" && kidSnapsAfter[0].kind === "pre-cloud", JSON.stringify(kidSnapsAfter).slice(0, 200));

  // 2026-12 孩子裝置驗收：裝置清單上「從沒上線過」的裝置標「還沒完成加入」（領了配對碼、沒有連上：直接關頁造成的孤兒）
  const pairParentCode = async () => {
    const before = await P.eval(`(document.querySelector("[data-cloud-pair-code] b") || {}).textContent || ""`);
    await click(P, '[data-cloud="pair"][data-role="parent"]');
    await P.waitFor(`(() => { const b = document.querySelector("[data-cloud-pair-code] b"); return b && b.textContent.trim() !== ${js(before.trim())}; })()`, 10000);
    return P.eval(`document.querySelector("[data-cloud-pair-code] b").textContent.trim()`);
  };
  await unlockParent(P, PIN_P);
  const orphanCode = await pairParentCode();
  const orphan = await (await fetch(`${WORKER}/v1/pair/claim`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: orphanCode, label: "關頁的手機" }) })).json();
  await click(P, '[data-cloud="devices"]');
  await P.waitFor(`document.querySelector('[data-cloud-device="${orphan.deviceId}"]')`, 5000);
  const orphanRow = await P.eval(`(() => { const rows = [...document.querySelectorAll("[data-cloud-device]")]; return rows.map((r) => ({ id: r.dataset.cloudDevice, text: r.textContent.replace(/\\s+/g, " ").trim(), pending: Boolean(r.querySelector("[data-cloud-device-pending]")) })); })()`);
  const orphanInfo = orphanRow.find((r) => r.id === orphan.deviceId);
  const selfInfo = orphanRow.find((r) => r.text.includes("（這台）"));
  check("裝置清單：領了配對碼卻從沒連上的那台標「還沒完成加入」，上線過的（這台）不標",
    Boolean(orphanInfo) && orphanInfo.pending && orphanInfo.text.includes("還沒完成加入") && Boolean(selfInfo) && !selfInfo.pending && !selfInfo.text.includes("還沒完成加入"), JSON.stringify(orphanRow));
  await shotBoth(P, "[data-cloud-devices]", "k7-parent-pending-device", P_SIZE);

  // 2026-12 孩子裝置驗收：第一次使用頁用家長碼加入，第二步（設操作碼）按「取消」→ 雲端撤銷那一台、回第一步並說明；裝置清單沒有那一台
  const cancelCode = await pairParentCode();
  await click(K, '[data-mode="join"]');
  await K.waitFor(`document.querySelector('form[data-form="join"]')`, 5000);
  await fill(K, 'input[name="joinCode"]', cancelCode);
  await fill(K, 'input[name="joinLabel"]', "取消測試平板");
  await click(K, 'form[data-form="join"] .form-actions button');
  await K.waitFor(`document.querySelector("[data-setup-join-cancel]")`, 10000);
  await shotBoth(K, ".setup-card", "k8-join-step2-cancel", K_SIZE);
  await click(K, "[data-setup-join-cancel]");
  await K.waitFor(`document.querySelector("[data-setup-join-cancelled]")`, 10000);
  const cancelled = await K.eval(`({ note: document.querySelector("[data-setup-join-cancelled]").textContent.trim(), step1: Boolean(document.querySelector('form[data-form="join"]')),
    step2: Boolean(document.querySelector("[data-setup-join-pin]")), cloud: localStorage.getItem("money-island.v1.cloud") })`);
  check("取消第二步：回第一步、說明「已取消，這組配對碼已經用掉，要再加入請重新產生」、沒有寫 cloud 鑰匙",
    cancelled.note === "已取消，這組配對碼已經用掉，要再加入請重新產生" && cancelled.step1 && !cancelled.step2 && cancelled.cloud === null, JSON.stringify(cancelled));
  await shotBoth(K, ".setup-card", "k9-join-cancelled", K_SIZE);
  await click(P, '[data-cloud="devices"]');
  await P.waitFor(`document.querySelector("[data-cloud-devices]")`, 5000);
  await sleep(300);
  const afterCancel = await P.eval(`[...document.querySelectorAll("[data-cloud-device]")].map((r) => r.textContent.replace(/\\s+/g, " ").trim())`);
  const reuse = await (await fetch(`${WORKER}/v1/pair/claim`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: cancelCode, label: "再用一次" }) })).json();
  check("取消第二步：家長的裝置清單沒有那一台（雲端已撤銷），那組配對碼也不能再用",
    afterCancel.length > 0 && !afterCancel.some((t) => t.includes("取消測試平板")) && reuse.error === "pair_invalid", `${afterCancel.join(" | ")}；再領：${JSON.stringify(reuse)}`);
  check("孩子裝置這一段：P、K 頁面沒有未接住的 JS 錯誤", P.errors.length === 0 && K.errors.length === 0, [...P.errors, ...K.errors].slice(0, 3).join(" | "));
} catch (error) {
  check("端對端跑不完", false, error && error.stack ? error.stack : String(error));
} finally {
  writeFileSync(`${OUT}/e2e-facts.json`, JSON.stringify(facts, null, 2));
  await chromeA.close();
  await chromeB.close();
  if (chromeC) await chromeC.close();
  if (chromeD) await chromeD.close();
  if (chromeQ) await chromeQ.close();
  if (chromeP) await chromeP.close();
  if (chromeK) await chromeK.close();
  if (proxy) await proxy.close();
}
console.log(`e2e pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);
