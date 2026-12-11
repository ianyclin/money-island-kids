// 雲端記帳 Worker 測試共用：HTTP 呼叫、WebSocket 用戶端、測試帳本（全部是當下建的假資料）。
import { execFileSync } from "node:child_process";
import { webcrypto as crypto } from "node:crypto";
import { fileURLToPath } from "node:url";
import { freshState, normalize } from "../../docs/js/state.js";
import { applyOp } from "../../docs/js/ledger-ops.js";
import { taipeiDate } from "../../docs/js/util.js";
import { stripDeviceFieldsInPlace } from "../src/core.js";

export const BASE = process.env.BASE || "http://127.0.0.1:8787";
export const WS_BASE = BASE.replace(/^http/, "ws");
export const PERSIST = process.env.PERSIST || "";
export const WRANGLER = "wrangler@4.172.1";
export const WORKER_DIR = fileURLToPath(new URL("..", import.meta.url));

export const d1 = (sql) => JSON.parse(execFileSync("npx", ["--yes", WRANGLER, "d1", "execute", "money-island-cloud", "--local", "--persist-to", PERSIST, "--json", "--command", sql],
  { cwd: WORKER_DIR, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, WRANGLER_SEND_METRICS: "false" } }));
export const d1Rows = (sql) => { const out = d1(sql); return (Array.isArray(out) ? out[0] : out).results || []; };
export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
export const setCounter = (key, count, windowMs = HOUR_MS) => {
  const window = Math.floor(Date.now() / windowMs);
  d1(`INSERT INTO rate_limits (key, window, count, expires_at) VALUES ('${key}', ${window}, ${count}, ${(window + 1) * windowMs}) ON CONFLICT(key) DO UPDATE SET window = ${window}, count = ${count}, expires_at = ${(window + 1) * windowMs}`);
};

// 家庭名額（D1 family_quota）：測試會建很多個家庭，各段之前歸零；key＝"total" 或 "day:<台北日期>"
export const todayKey = () => `day:${taipeiDate()}`;
export const resetQuota = () => d1("DELETE FROM family_quota");
export const setQuota = (key, count) => d1(`INSERT INTO family_quota (key, count) VALUES ('${key}', ${count}) ON CONFLICT(key) DO UPDATE SET count = ${count}`);
export const quotaOf = (key) => { const rows = d1Rows(`SELECT count FROM family_quota WHERE key = '${key}'`); return rows.length ? rows[0].count : 0; };
export const QUOTA_FULL = "雲端記帳名額已滿，請聯絡作者";
export const TOO_FAST = "記得太快了，請稍後再試";

let pass = 0;
let fail = 0;
export const check = (label, condition, detail = "") => {
  if (condition) { pass += 1; console.log(`PASS ${label}`); }
  else { fail += 1; console.log(`FAIL ${label}${detail ? ` —— ${detail}` : ""}`); }
};
export const finish = () => {
  console.log(`RESULT PASS ${pass} / FAIL ${fail}`);
  process.exit(fail ? 1 : 0);
};

export const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
export const randomHex = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const ipFor = (() => { let n = 0; return () => `198.51.100.${(n += 1) % 250}`; })();
export const opId = (() => { let n = 0; return (tag = "op") => `t-${tag}-${Date.now().toString(36)}-${(n += 1)}`; })();

// 開通碼：run.sh 的 prod 用 --var OPEN_CODE_HASH 設一組（OPEN_CODE 環境變數傳進來）；dev（ALLOW_LOCAL=1、沒設 secret）用 index.js 的本機測試碼
export const OPEN_CODE = process.env.OPEN_CODE || "island-local-test";
export const LOCAL_TEST_OPEN_CODE = "island-local-test";

// POST /v1/families 自動帶開通碼標頭（encodeURIComponent）；openCode: null＝不帶、字串＝帶這一組（測錯碼）
export async function call(method, path, { token, body, origin, ip, headers = {}, rawBody, openCode } = {}) {
  const h = { ...headers };
  if (method === "POST" && path === "/v1/families" && openCode !== null && !("X-Open-Code" in h)) h["X-Open-Code"] = encodeURIComponent(openCode ?? OPEN_CODE);
  if (token) h.Authorization = `Bearer ${token}`;
  if (origin) h.Origin = origin;
  h["CF-Connecting-IP"] = ip || ipFor();
  if (body !== undefined) h["Content-Type"] = "application/json";
  const init = { method, headers: h, body: rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body) };
  let res;
  try {
    res = await fetch(BASE + path, init);
  } catch (error) {
    // 跑 wrangler d1 execute 的那幾秒，閒置的 keep-alive 連線會被 workerd 收掉：重試一次（只限連線被重設或被對方關掉——
    // 後者是 undici 的 UND_ERR_SOCKET「other side closed」，連續兩次 d1 execute 之後在負載高時會碰到）
    if (!(error && error.cause && ["ECONNRESET", "UND_ERR_SOCKET"].includes(error.cause.code))) throw error;
    res = await fetch(BASE + path, init);
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }
  return { status: res.status, data, headers: res.headers, text };
}

// 測試帳本：兩位小朋友。freshState 的 id 是亂數，每次都是新的一份
export function testLedger(names = ["阿甲", "阿乙"]) {
  return freshState({ familyName: "測試家", kidNames: names, savingsRate: 30 });
}

export async function newFamily(ledger = testLedger(), extra = {}) {
  const res = await call("POST", "/v1/families", { body: { ledger, label: extra.label ?? "第一台" }, ip: extra.ip, headers: extra.headers || {}, openCode: extra.openCode });
  return { ...res.data, res, ledger };
}

// WebSocket 用戶端：收到的每一則都留在 log；wait(條件) 等到第一則符合的（從 cursor 之後找）
export class Client {
  constructor(familyId, { origin } = {}) {
    this.familyId = familyId;
    this.log = [];
    this.closed = null;
    this.waiters = [];
    const options = origin ? { headers: { Origin: origin } } : undefined;
    this.ws = new WebSocket(`${WS_BASE}/v1/families/${familyId}/ws`, options);
    this.opened = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve(true));
      this.ws.addEventListener("error", () => resolve(false));
    });
    this.ws.addEventListener("message", (event) => {
      const raw = typeof event.data === "string" ? event.data : String(event.data);
      let data;
      try { data = JSON.parse(raw); } catch (e) { data = raw; }
      this.log.push({ data, raw, at: performance.now() });
      this.flush();
    });
    this.ws.addEventListener("close", (event) => { this.closed = { code: event.code, reason: event.reason }; this.flush(); });
  }
  flush() {
    for (const waiter of [...this.waiters]) {
      const found = this.log.find((entry, index) => index >= waiter.from && waiter.match(entry.data));
      if (found) { this.waiters.splice(this.waiters.indexOf(waiter), 1); waiter.resolve(found.data); }
      else if (this.closed && waiter.untilClose) { this.waiters.splice(this.waiters.indexOf(waiter), 1); waiter.resolve(null); }
    }
  }
  wait(match, { timeout = 15000, from = 0 } = {}) {
    return new Promise((resolve) => {
      const waiter = { match, resolve, from, untilClose: true };
      this.waiters.push(waiter);
      this.flush();
      setTimeout(() => { const i = this.waiters.indexOf(waiter); if (i >= 0) { this.waiters.splice(i, 1); resolve(null); } }, timeout);
    });
  }
  async waitClose(timeout = 15000) {
    const started = Date.now();
    while (!this.closed && Date.now() - started < timeout) await sleep(20);
    return this.closed;
  }
  send(value) { this.ws.send(typeof value === "string" ? value : JSON.stringify(value)); }
  async hello(family, extra = {}) {
    await this.opened;
    const from = this.log.length;
    this.send({ t: "hello", proto: 1, build: "test", token: family.token, deviceId: family.deviceId, ...extra });
    return this.wait((m) => m && (m.t === "welcome" || m.t === "fatal"), { from });
  }
  // 送一個 op，等它的 ack
  async op(type, input, id = opId(type)) {
    const from = this.log.length;
    this.send({ t: "op", opId: id, type, input });
    return this.wait((m) => m && m.t === "ack" && m.opId === id, { from });
  }
  // 本機測試掛鉤（ALLOW_LOCAL=1）：送出、等同一個 t 的回覆
  async hook(message, timeout = 5000) {
    const from = this.log.length;
    this.send(message);
    return this.wait((m) => m && m.t === message.t, { from, timeout });
  }
  states(from = 0) { return this.log.slice(from).map((e) => e.data).filter((m) => m && m.t === "state"); }
  lastLedger() {
    for (let i = this.log.length - 1; i >= 0; i -= 1) {
      const m = this.log[i].data;
      if (m && (m.t === "state" || m.t === "welcome") && m.ledger) return { rev: m.rev, ledger: m.ledger, raw: this.log[i].raw };
    }
    return null;
  }
  close() { try { this.ws.close(); } catch (e) {} }
}

// 合法的小 JPEG data URL（內容是亂數 base64，normalize 只看格式與長度）
export function fakeDataUrl(chars, type = "jpeg") {
  const prefix = `data:image/${type};base64,`;
  const body = Buffer.from(crypto.getRandomValues(new Uint8Array(Math.ceil(((chars - prefix.length) * 3) / 4) + 3))).toString("base64").replace(/=+$/, "");
  return prefix + body.slice(0, chars - prefix.length);
}

// 把帳本撐大：加 n 筆紀錄（每筆備註 noteChars 個字）＋把每位小朋友的頭像換成 avatarChars 字的照片
export function inflateLedger(ledger, { activities = 0, noteChars = 200, noteChar = "x", avatarChars = 0 } = {}) {
  const out = structuredClone(ledger);
  if (avatarChars) for (const profile of out.profiles) profile.avatar = fakeDataUrl(avatarChars);
  const note = noteChar.repeat(noteChars);
  for (let i = 0; i < activities; i += 1) {
    const profile = out.profiles[i % out.profiles.length];
    out.activities.push({
      id: `fill-${i}-${randomHex(4)}`, profileId: profile.id, kind: "spend", label: `測試紀錄 ${i}`, amount: 0,
      spendDelta: 0, bankDelta: 0, marketDelta: 0, note, entryDate: "2025-01-15", source: "test", operationId: null,
      createdAt: "2025-01-15T00:00:00.000Z",
    });
  }
  return out;
}

// 雲端實際會存的 bytes（跟 core.js computeOp 同一段：replaceLedger 的 applyOp → 拿掉裝置欄位 → JSON.stringify）
export function storedBytes(current, ledger) {
  const out = applyOp(current, { type: "replaceLedger", input: { ledger } }, { now: "2026-01-01T00:00:00.000Z", newId: () => "fit" });
  return Buffer.byteLength(JSON.stringify(stripDeviceFieldsInPlace(out.state)));
}
// 開啟雲端記帳時（core.js prepareInitialLedger）會存的 bytes
export function initialBytes(ledger) {
  return Buffer.byteLength(JSON.stringify(stripDeviceFieldsInPlace(normalize(structuredClone(ledger)))));
}

// 把帳本撐到「量起來剛好 target bytes」：先用 inflateLedger 加紀錄（備註 900 個 x）到接近，再調這些紀錄的備註長度（ASCII 一字 1 byte，normalize 上限 1000 字）
export function fitLedger(base, target, measure) {
  const zero = measure(base);
  const each = measure(inflateLedger(base, { activities: 1, noteChars: 900 })) - zero;
  const ledger = inflateLedger(base, { activities: Math.max(1, Math.round((target - zero) / each)), noteChars: 900 });
  const fillers = ledger.activities.filter((activity) => activity.id.startsWith("fill-"));
  for (let round = 0; round < 6; round += 1) {
    let rest = target - measure(ledger);
    if (rest === 0) return ledger;
    for (const activity of fillers) {
      const next = Math.max(0, Math.min(1000, activity.note.length + rest));
      rest -= next - activity.note.length;
      activity.note = "x".repeat(next);
      if (rest === 0) break;
    }
  }
  throw new Error(`fitLedger：撐不到 ${target} bytes（現在 ${measure(ledger)}）`);
}

export function nextMonthStart() {
  // 台北「下個月 1 號 09:00」（UTC 01:00）
  const now = new Date(Date.now() + 8 * HOUR_MS);
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth() + 1;
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  return { iso: `${ny}-${String(nm).padStart(2, "0")}-01T01:00:00.000Z`, month: `${ny}-${String(nm).padStart(2, "0")}` };
}
