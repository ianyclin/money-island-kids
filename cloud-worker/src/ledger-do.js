// 小小理財島雲端記帳：每個家庭一個 Durable Object（SQLite 後端，WebSocket Hibernation）。
// 設計：notes/cloud-ledger/design.md 第 3、4 節。重點：
//   - 帳本存成一列 JSON；op 照收到的順序處理，「查 opId → 跨月獎勵 → applyOp → 同一交易寫入 → 換記憶體 → 廣播 state → 回 ack」
//     全段同步（中間沒有 await），兩條連線同時送也一定一前一後。
//   - 驗證走 WebSocket 的第一則訊息（hello），只有算 token 的 SHA-256 那一步是 await；之後整段同步。
//   - 每月獎勵在 hello 與每個 op 之前檢查（台北月份），不設 alarm。
//   - 不建資料表就不留儲存：只有「建家庭」那條路建表；讀的路查不到表一律當成「沒有這個家庭」（亂猜的 familyId 不會在 DO 留東西）。

import { DurableObject } from "cloudflare:workers";
import {
  JsonTooDeep,
  MAX_BODY_BYTES,
  MIN_PROTO,
  OP_ID,
  OP_LIMITS,
  PROTO,
  TEXT,
  computeOp,
  dayOf,
  monthOf,
  opRateCheck,
  prepareInitialLedger,
  safeJsonParse,
  secondsToTaipeiMidnight,
} from "./core.js";
import { DEVICE_ID, HttpError, TOKEN, cleanLabel, randomHex, readJson, roleOf, sha256Hex } from "./http.js";
import { planMonthlySavingsRewards } from "../../docs/js/state.js";

// devices.role：'parent'｜'child'（孩子裝置，2026-12 加）。新家庭建表時就有這一欄；
// 之前建的家庭沒有，開機時 upgradeDevicesTable() 就地補上（DEFAULT 'parent'：已經加入的每一台都是家長裝置）
const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS ledger (id INTEGER PRIMARY KEY CHECK (id = 1), rev INTEGER NOT NULL, json TEXT NOT NULL, updated_at TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS ops (op_id TEXT PRIMARY KEY, rev INTEGER NOT NULL, device_id TEXT, type TEXT NOT NULL, ok INTEGER NOT NULL, result TEXT, error TEXT, at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS ops_at ON ops (at)",
  "CREATE TABLE IF NOT EXISTS devices (device_id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, label TEXT, created_at TEXT NOT NULL, last_seen_day TEXT, revoked_at TEXT, role TEXT NOT NULL DEFAULT 'parent')",
  "CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
];
const ADD_ROLE_COLUMN = "ALTER TABLE devices ADD COLUMN role TEXT NOT NULL DEFAULT 'parent'";
// 角色出現以前的 devices 表（只給本機測試 test:legacyDevices 把表改回這個樣子，模擬已經部署的家庭）
const LEGACY_DEVICES = "CREATE TABLE devices_legacy (device_id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, label TEXT, created_at TEXT NOT NULL, last_seen_day TEXT, revoked_at TEXT)";

const AUTH_TIMEOUT_MS = 10_000;        // 連上 10 秒還沒 hello 的，下一次事件時關掉（不用 setTimeout，才能休眠）
const HELLO_WINDOW_MS = 60_000;
const HELLO_LIMIT = 20;                // 每台裝置每分鐘最多 20 次 hello（design.md 4.7；計數只在記憶體，休眠後歸零）
const OPS_KEEP_MS = 30 * 86_400_000;   // ops 留 30 天，每天最多清一次
const MAX_HELLO_CHARS = 4096;

// fatal 的關閉碼（4000–4999 是應用程式自訂範圍）
// busy（4503）不是 fatal：家庭刪除中，用戶端照一般斷線退讓後重連
const CLOSE = { upgrade_required: 4426, auth: 4401, gone: 4404, too_frequent: 4429, protocol: 4400, timeout: 4408, too_big: 1009, busy: 4503 };
const BUSY_RETRY_SECONDS = 5;
const OP_PREFIX = /^\{"t":"op","opId":"([0-9A-Za-z._:-]{8,120})"/;
const FATAL_TEXT = {
  upgrade_required: "app 有新版本，請按更新再記帳",
  auth: "雲端不認得這台裝置了（可能已經被移除），請用配對碼重新加入",
  gone: "雲端記帳已經被刪除，這台改回只存在這台裝置的帳本",
  too_frequent: "連線太頻繁，10 分鐘後再試",
};

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const newId = () => crypto.randomUUID();
// SQLite 說「字串或一列太大」：同一份帳本再送幾次都一樣，當成業務錯誤（帳本太大）記住，不給 retryable。
// 帳本上限（core.js MAX_LEDGER_BYTES＝1,500,000）比 DO〈Limits〉的 8 MB 小，照理碰不到；舊版 workerd（wrangler 4.92.0 帶的 1.20260515.1）
// 本機一個字串約 2,200,000 bytes 就會這樣，所以留著這道防線（README「大小上限」）。
const isTooBig = (error) => Boolean(error && /SQLITE_TOOBIG/.test(String(error.message || error)));

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });
}

export class FamilyLedger extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.cache = null;            // { rev, ledger, text }：第一次需要時才讀（休眠喚醒後 constructor 什麼都不讀）
    this.rewardMonth = undefined; // meta.reward_checked_month 的記憶體副本
    this.helloLog = new Map();    // deviceId → [時間, …]
    this.opLog = new Map();       // deviceId → [放行的 op 時間, …]（一小時內；core.js opRateCheck）
    this.opDay = undefined;       // meta.ops_day 的記憶體副本 { day, n }（null＝還沒有）；交易成功後才換
    this.revoked = new Set();     // 這次醒著期間撤銷過的 deviceId（撤銷當下已經把連線關掉；這是多一道保險）
    // 刪除的兩個狀態（design.md 5.4）：deleting＝刪除中（deleteAll 還沒有結果，hello 回 4503、op 回 retryable、HTTP 回 503）；
    // deleted＝已刪除（deleteAll 成功，一律當成沒有這個家庭：gone／404）。deleteAll 失敗就兩個都是 false，家庭照常
    this.deleting = false;
    this.deleted = false;
    // 本機測試才讀得到（test:stats）：整份帳本 JSON.parse 幾次、每月獎勵真的算了幾次。計數本身很便宜，正式環境照樣數、不送出
    this.parses = 0;
    this.rewardChecks = 0;
    this.testDeleteDelayMs = 0;   // 只在 ALLOW_LOCAL=1 時由 test:deleteDelay 設：刪除時在 deleteAll 之前多等這麼久（測「刪到一半有 op 進來」）
    this.testFailCommit = false;  // 只在 ALLOW_LOCAL=1 時由 test:failCommit 設：下一次 commit 在交易裡、寫完之後丟錯（測 rollback）
    this.testFailDelete = false;  // 只在 ALLOW_LOCAL=1 時由 test:failDelete 設：下一次刪除家庭時 deleteAll 那一步丟錯
    // 心跳 "ping" 由執行環境直接回 "pong"：不叫醒 DO、不計費（DO〈Pricing〉註 3）
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    this.upgradeDevicesTable();
  }

  // 開機時：已經有家庭的 DO，devices 表沒有 role 就補上（舊家庭就地升級）。先用 PRAGMA table_info 看有沒有這一欄，沒有才 ALTER。
  // 先看表在不在：還沒建家庭（或亂猜的 familyId）的 DO 什麼都不建、不寫。只查 sqlite_master 與表結構，不讀帳本。
  // ALTER 失敗（而且查得到真的還是沒有 role 欄）：記 log、設 noRoleColumn，之後 deviceByHash／listDevicesFor 改用不含 role 的查詢、
  // 一律當 parent（沒有 role 欄就不可能有孩子裝置）；addDevice 不加孩子裝置。failAlter＝只給本機測試（test:upgradeDevices）模擬 ALTER 失敗
  upgradeDevicesTable(failAlter = false) {
    this.noRoleColumn = false;
    try {
      if (!this.hasTables()) return;
      if (this.devicesHasRole()) return;
      if (failAlter) throw new Error("test: ALTER TABLE devices failed");
      this.sql.exec(ADD_ROLE_COLUMN);
    } catch (error) {
      console.error("cloud-worker devices role column", String((error && error.message) || error));
      try { this.noRoleColumn = !this.devicesHasRole(); } catch (inner) { /* 連表結構都查不到：維持 false，帶 role 的查詢自己會出錯（不會把孩子裝置當家長） */ }
    }
  }

  // devices 表有沒有 role 欄：PRAGMA table_info（2026-12 wrangler 4.172.1 本機實測 DO 的 SQLite 可以用；正式環境沒驗）。
  // PRAGMA 丟錯時改看 sqlite_master 裡建表的 SQL（hasTables 也是查它），不讓「查不到」擋掉後面的 ALTER
  devicesHasRole() {
    try {
      return this.sql.exec("PRAGMA table_info(devices)").toArray().some((row) => row.name === "role");
    } catch (error) {
      const rows = this.sql.exec("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'devices'").toArray();
      return rows.length > 0 && /\brole\b/.test(String(rows[0].sql || ""));
    }
  }

  testMode() {
    return this.env && this.env.ALLOW_LOCAL === "1";
  }

  // ---------- 儲存 ----------

  hasTables() {
    return this.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ledger'").toArray().length > 0;
  }

  // 這個家庭在不在：只看表在不在（建家庭時表與帳本那一列在同一個交易裡寫），不讀、不解析帳本
  familyExists() {
    if (this.deleting || this.deleted) return false;
    return Boolean(this.cache) || this.hasTables();
  }

  load() {
    if (this.deleting || this.deleted) return null;
    if (this.cache) return this.cache;
    if (!this.hasTables()) return null;
    const rows = this.sql.exec("SELECT rev, json FROM ledger WHERE id = 1").toArray();
    if (!rows.length) return null;
    this.parses += 1;
    this.cache = { rev: rows[0].rev, text: rows[0].json, ledger: JSON.parse(rows[0].json) };
    return this.cache;
  }

  getMeta(key) {
    const rows = this.sql.exec("SELECT v FROM meta WHERE k = ?", key).toArray();
    return rows.length ? rows[0].v : null;
  }

  setMeta(key, value) {
    this.sql.exec("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", key, value);
  }

  deviceByHash(hash) {
    if (this.deleting || this.deleted || !this.hasTables()) return null;
    const rows = this.noRoleColumn   // 升級失敗、沒有 role 欄：role 欄位不讀（undefined → roleOf＝parent）
      ? this.sql.exec("SELECT device_id, label, created_at, last_seen_day, revoked_at FROM devices WHERE token_hash = ?", hash).toArray()
      : this.sql.exec("SELECT device_id, label, created_at, last_seen_day, revoked_at, role FROM devices WHERE token_hash = ?", hash).toArray();
    return rows.length ? rows[0] : null;
  }

  // 清 30 天前的 ops（每天最多一次，UTC 日期）。nowMs＝這次 op 的時間（正式環境就是伺服器時間；本機測試是 testNow）
  pruneOps(nowMs) {
    const today = new Date(nowMs).toISOString().slice(0, 10);
    if (this.getMeta("ops_pruned_day") === today) return;
    this.sql.exec("DELETE FROM ops WHERE at < ?", nowMs - OPS_KEEP_MS);
    this.setMeta("ops_pruned_day", today);
  }

  recordOp(opId, rev, deviceId, type, ok, result, error, at = Date.now()) {
    this.sql.exec(
      "INSERT INTO ops (op_id, rev, device_id, type, ok, result, error, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      opId, rev, deviceId, String(type ?? "").slice(0, 60), ok ? 1 : 0,
      result === undefined || result === null ? null : JSON.stringify(result), error ?? null, at,
    );
  }

  // 有改到帳本：同一個交易寫帳本、rev+1、記 ops（清舊 ops 在 recordDeviceOp，裝置 op 的兩條路都會跑）
  commit(rev, text, nowIso, opRow, extra) {
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("UPDATE ledger SET rev = ?, json = ?, updated_at = ? WHERE id = 1", rev, text, nowIso);
      this.recordOp(...opRow);
      if (extra) extra();
      if (this.testMode() && this.testFailCommit) {
        this.testFailCommit = false;
        throw new Error("test: commit failed");   // 寫完才丟：整個交易要退回
      }
    });
  }

  // 這個家庭今天（台北日期）記進 ops 的裝置 op 數（meta.ops_day＝"YYYY-MM-DD:n"，只有一列）
  opsToday(day) {
    if (this.opDay === undefined) {
      const match = /^(\d{4}-\d{2}-\d{2}):(\d+)$/.exec(this.getMeta("ops_day") || "");
      this.opDay = match ? { day: match[1], n: Number(match[2]) } : null;
    }
    return this.opDay && this.opDay.day === day ? this.opDay.n : 0;
  }

  // 裝置的 op 要記進 ops 時：ops 那一列（有改到帳本時連同帳本，走 commit）跟今天的 op 數在同一個交易；交易成功才換記憶體的計數。
  // 兩條路（有改到帳本、沒改到或業務錯誤）都在同一個交易裡順手清 30 天前的 ops：只送失敗 op 的裝置也不會讓 ops 一直累積。
  // now＝這個 op 的時間（ISO 字串，nowFor）：ops 的 at 與清的基準都用它
  // count＝false：照樣記進 ops，但不算進今天的 op 數（孩子裝置被白名單擋下的 op；仍算進那台自己的每分鐘／每小時速率）
  recordDeviceOp(day, opRow, ledgerWrite = null, now = new Date().toISOString(), count = true) {
    const nowMs = Date.parse(now);
    const next = { day, n: this.opsToday(day) + (count ? 1 : 0) };
    const row = [...opRow, nowMs];
    const bump = () => { if (count) this.setMeta("ops_day", `${day}:${next.n}`); this.pruneOps(nowMs); };
    if (ledgerWrite) {
      this.commit(ledgerWrite.rev, ledgerWrite.text, ledgerWrite.now, row, bump);
    } else {
      this.ctx.storage.transactionSync(() => { this.recordOp(...row); bump(); });
    }
    this.opDay = next;
  }

  // 每台裝置的 op 速率（每分鐘、每小時，記憶體滑動窗），與每個家庭每天的 op 數。被擋的回 { retryAfter }，不記進 ops、不算進去重
  opRateLimited(deviceId) {
    const out = opRateCheck(this.opLog.get(deviceId) || [], Date.now());
    this.opLog.set(deviceId, out.times);
    return out.ok ? null : { retryAfter: out.retryAfter };
  }

  dailyLimited(now) {
    if (this.opsToday(dayOf(now)) < OP_LIMITS.perDay) return null;
    return { retryAfter: secondsToTaipeiMidnight(new Date(now).getTime()) };
  }

  sendTooFast(ws, opId, limited) {
    return this.sendQuietly(ws, JSON.stringify({ t: "ack", opId, ok: false, retryable: true, retryAfter: limited.retryAfter, error: TEXT.tooFast }));
  }

  // ---------- 時間 ----------

  // 只在 ALLOW_LOCAL=1（本機測試）時，hello 帶的 testNow 才算數；正式環境一律用伺服器時間
  nowFor(att) {
    if (this.testMode() && att && typeof att.testNow === "string") return att.testNow;
    return new Date().toISOString();
  }

  // ---------- HTTP（由 Worker 轉進來） ----------

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/ws") return this.upgrade(request);
    if (url.pathname === "/init" && request.method === "POST") {
      try {
        return await this.init(request);
      } catch (error) {
        if (error instanceof HttpError) return jsonResponse(error.status, { error: error.code, ...(error.extra || {}) });
        throw error;
      }
    }
    return jsonResponse(404, { error: "not_found" });
  }

  // 開啟雲端記帳：建表、存帳本（rev 1）、發第一台裝置的 token
  async init(request) {
    const familyId = request.headers.get("X-Family-Id") || "";
    const body = await readJson(request, MAX_BODY_BYTES, (text) => {
      try {
        return safeJsonParse(text);
      } catch (error) {
        if (error instanceof JsonTooDeep) throw new HttpError(400, "bad_ledger", { message: TEXT.badShape });
        throw error;
      }
    });
    const prepared = prepareInitialLedger(body.ledger);
    if (!prepared.ok) return jsonResponse(prepared.status, { error: prepared.code, message: prepared.message });
    const label = cleanLabel(body.label);
    const deviceId = randomHex(16);
    const token = randomHex(32);
    const tokenHash = await sha256Hex(token);
    let now = new Date().toISOString();
    const testNow = request.headers.get("X-Test-Now");
    if (this.testMode() && testNow && ISO_TIME.test(testNow)) now = testNow;
    // await 之後整段同步
    if (this.load()) return jsonResponse(409, { error: "family_exists" });
    try {
      this.ctx.storage.transactionSync(() => {
        for (const statement of SCHEMA) this.sql.exec(statement);
        this.sql.exec("INSERT INTO ledger (id, rev, json, updated_at) VALUES (1, 1, ?, ?)", prepared.text, now);
        this.setMeta("family_id", familyId);
        this.setMeta("created_at", now);
        this.sql.exec("INSERT INTO devices (device_id, token_hash, label, created_at, role) VALUES (?, ?, ?, ?, 'parent')", deviceId, tokenHash, label, now);
      });
    } catch (error) {
      if (isTooBig(error)) return jsonResponse(413, { error: "too_large", message: TEXT.tooLarge });
      throw error;
    }
    this.deleting = false;
    this.deleted = false;
    this.noRoleColumn = false;   // 新建的 devices 表本來就有 role 欄
    this.cache = { rev: 1, text: prepared.text, ledger: prepared.ledger };
    this.rewardMonth = null;
    return jsonResponse(201, { familyId, deviceId, token, rev: 1 });
  }

  upgrade(request) {
    if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") return jsonResponse(426, { error: "websocket_required" });
    this.sweep(null);
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ authed: false, openedAt: Date.now() });
    return new Response(null, { status: 101, webSocket: client });
  }

  // ---------- WebSocket ----------

  // 關掉「連上超過 10 秒還沒 hello」的連線（每個事件順手做；不用 setTimeout）
  sweep(except) {
    const now = Date.now();
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except) continue;
      const att = ws.deserializeAttachment();
      if (!att || (!att.authed && now - att.openedAt > AUTH_TIMEOUT_MS)) this.closeQuietly(ws, CLOSE.timeout, "hello timeout");
    }
  }

  closeQuietly(ws, code, reason) {
    try { ws.close(code, reason); } catch (error) { /* 已經關了 */ }
  }

  sendQuietly(ws, text) {
    try { ws.send(text); return true; } catch (error) { return false; }
  }

  // v35：auth／gone 附上這台裝置的角色（role），用戶端以它為準決定怎麼離開（孩子裝置不把雲端帳本留成本機帳本）。
  // role 沒給時看這條連線的 attachment（已驗證的連線才有）；hello 還沒驗過、又查不到這台裝置的就不附
  fatal(ws, code, role) {
    let deviceRole = role;
    if (deviceRole === undefined && (code === "auth" || code === "gone")) {
      try { const att = ws.deserializeAttachment(); if (att && att.authed) deviceRole = roleOf(att.role); } catch (error) { /* 已經關了 */ }
    }
    this.sendQuietly(ws, JSON.stringify({ t: "fatal", code, message: FATAL_TEXT[code], ...(deviceRole ? { role: deviceRole } : {}) }));
    this.closeQuietly(ws, CLOSE[code], code);
  }

  broadcast(text) {
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment();
      if (att && att.authed) this.sendQuietly(ws, text);
    }
  }

  // replaced＝這一版是換整份帳本（replaceLedger op）換來的：用戶端靠它（不靠 reason 的中文字）決定要不要先存「還原前」快照。
  // 只有 true 時才寫這個欄位；ledger 一定放最後
  stateMessage(rev, opId, by, reason, text, replaced = false) {
    return `{"t":"state","rev":${rev},"opId":${JSON.stringify(opId)},"by":${JSON.stringify(by)},"reason":${JSON.stringify(reason ?? "")},${replaced ? '"replaced":true,' : ""}"ledger":${text}}`;
  }

  async webSocketMessage(ws, message) {
    this.sweep(ws);
    let att = ws.deserializeAttachment() || { authed: false, openedAt: 0 };
    if (typeof message !== "string") return this.closeQuietly(ws, CLOSE.protocol, "text only");
    if (!att.authed) {
      if (Date.now() - att.openedAt > AUTH_TIMEOUT_MS) return this.closeQuietly(ws, CLOSE.timeout, "hello timeout");
      return this.onHello(ws, att, message);
    }
    if (this.revoked.has(att.deviceId)) return this.fatal(ws, "auth");
    if (this.deleting) return this.onBusy(ws, message);
    if (message.length > MAX_BODY_BYTES) return this.onTooBig(ws, att, message);
    let msg;
    try {
      msg = safeJsonParse(message);
    } catch (error) {
      // 層數太深：跟「太大」一樣不往下解析，照開頭的 opId 記成一筆業務錯誤（重送回同一句）；取不到 opId 就不理（跟壞掉的 JSON 一樣）
      if (error instanceof JsonTooDeep) return this.onTooBig(ws, att, message, TEXT.badShape);
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (msg.t === "op") return this.onOp(ws, att, msg);
    if (msg.t === "resync") return this.sendWelcome(ws, att, null);
    if (msg.t === "test:evict" && this.testMode()) {
      // 本機量測用：丟掉記憶體裡的帳本，模擬休眠喚醒後第一次要重新讀列、解析
      this.cache = null;
      this.rewardMonth = undefined;
      this.opDay = undefined;   // 今天的 op 數也改從 meta 讀回（驗它真的跟 op 一起存進去了）
      return this.sendQuietly(ws, JSON.stringify({ t: "test:evicted" }));
    }
    if (msg.t === "test:stats" && this.testMode()) {
      // 本機測試用：未驗證的 hello 有沒有讀帳本、每月獎勵算了幾次、今天（這條連線的時鐘）記了幾個 op
      return this.sendQuietly(ws, JSON.stringify({ t: "test:stats", parses: this.parses, rewardChecks: this.rewardChecks, cached: Boolean(this.cache),
        opsToday: this.familyExists() ? this.opsToday(dayOf(this.nowFor(att))) : null }));
    }
    if (msg.t === "test:deleteDelay" && this.testMode() && Number.isInteger(msg.ms) && msg.ms >= 0 && msg.ms <= 10_000) {
      // 本機測試用：下一次刪除家庭時，在 deleteAll 之前多等 ms（表還在、deleting 已經是 true 的那一段拉長）
      this.testDeleteDelayMs = msg.ms;
      return this.sendQuietly(ws, JSON.stringify({ t: "test:deleteDelay", ms: msg.ms }));
    }
    if (msg.t === "test:opRate" && this.testMode() && Number.isInteger(msg.fill) && msg.fill >= 0 && msg.fill <= 1000 && Number.isInteger(msg.ageMs) && msg.ageMs >= 0) {
      // 本機測試用：把這台裝置的 op 時間記錄換成 fill 筆「ageMs 毫秒以前」（fill＝0 就是清空）
      this.opLog.set(att.deviceId, Array(msg.fill).fill(Date.now() - msg.ageMs));
      return this.sendQuietly(ws, JSON.stringify({ t: "test:opRate", fill: msg.fill }));
    }
    if (msg.t === "test:opsToday" && this.testMode() && Number.isInteger(msg.n) && msg.n >= 0) {
      // 本機測試用：把這個家庭今天（這條連線的時鐘，台北日期）的 op 數設成 n
      const day = dayOf(this.nowFor(att));
      this.setMeta("ops_day", `${day}:${msg.n}`);
      this.opDay = { day, n: msg.n };
      return this.sendQuietly(ws, JSON.stringify({ t: "test:opsToday", day, n: msg.n }));
    }
    if (msg.t === "test:failCommit" && this.testMode()) {
      this.testFailCommit = true;
      return this.sendQuietly(ws, JSON.stringify({ t: "test:failCommit" }));
    }
    if (msg.t === "test:revokeMe" && this.testMode()) {
      // 本機測試用：撤銷這條連線的裝置（跟 HTTP 撤銷同一支 revokeNow），測「撤銷後同一條連線已經排隊的 op 不被套用」
      return this.revokeNow(att.deviceId);
    }
    if (msg.t === "test:failDelete" && this.testMode()) {
      this.testFailDelete = true;
      return this.sendQuietly(ws, JSON.stringify({ t: "test:failDelete" }));
    }
    if (msg.t === "test:legacyDevices" && this.testMode()) {
      // 本機測試用：把 devices 表重建成角色出現以前的樣子（沒有 role 欄；建新表、搬資料、改名，不靠 DROP COLUMN），
      // 模擬已經部署的家庭。之後重開 wrangler，constructor 的 upgradeDevicesTable() 要把它補回來（restart.test.mjs）。
      // 這個 instance 之後讀 devices 會出錯，只能拿一個用完就不再用的家庭來做
      this.ctx.storage.transactionSync(() => {
        this.sql.exec(LEGACY_DEVICES);
        this.sql.exec("INSERT INTO devices_legacy SELECT device_id, token_hash, label, created_at, last_seen_day, revoked_at FROM devices");
        this.sql.exec("DROP TABLE devices");
        this.sql.exec("ALTER TABLE devices_legacy RENAME TO devices");
      });
      const rows = this.sql.exec("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'devices'").toArray();
      return this.sendQuietly(ws, JSON.stringify({ t: "test:legacyDevices", sql: rows.length ? rows[0].sql : null }));
    }
    if (msg.t === "test:upgradeDevices" && this.testMode()) {
      // 本機測試用：在這個 instance 重跑一次開機的就地升級；failAlter＝true 時 ALTER 那一步丟錯（模擬升級失敗）。
      // 先用 test:legacyDevices 把表改回沒有 role 的樣子，才走得到 ALTER
      this.upgradeDevicesTable(msg.failAlter === true);
      const rows = this.sql.exec("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'devices'").toArray();
      return this.sendQuietly(ws, JSON.stringify({ t: "test:upgradeDevices", noRoleColumn: this.noRoleColumn, sql: rows.length ? rows[0].sql : null }));
    }
    if (msg.t === "test:devicesSchema" && this.testMode()) {
      const rows = this.sql.exec("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'devices'").toArray();
      return this.sendQuietly(ws, JSON.stringify({ t: "test:devicesSchema", sql: rows.length ? rows[0].sql : null }));
    }
    if (msg.t === "test:blob" && this.testMode() && Number.isInteger(msg.bytes) && msg.bytes > 0 && msg.bytes <= 64 * 1024 * 1024) {
      // 本機量測用：送出一則約 msg.bytes 大的訊息，看送出端有沒有上限（design.md 4.6 未查證項）
      try {
        ws.send(`{"t":"test:blob","pad":"${"x".repeat(Math.max(0, msg.bytes - 26))}"}`);
      } catch (error) {
        console.error("cloud-worker test:blob send failed", msg.bytes, error && error.message);
      }
      return;
    }
  }

  // 家庭刪除中（design.md 5.4）：已驗證連線的 op（從開頭取 opId，不解析）回 retryable、不記 ops；其他訊息直接關 4503（非 fatal）
  onBusy(ws, message) {
    const match = OP_PREFIX.exec(message.slice(0, 200));
    if (!match || match[1].startsWith("system:")) return this.closeQuietly(ws, CLOSE.busy, "deleting");
    return this.sendQuietly(ws, JSON.stringify({ t: "ack", opId: match[1], ok: false, retryable: true, retryAfter: BUSY_RETRY_SECONDS, error: TEXT.busy }));
  }

  async onHello(ws, att, message) {
    if (message.length > MAX_HELLO_CHARS) return this.closeQuietly(ws, CLOSE.protocol, "hello too big");
    let msg;
    try { msg = safeJsonParse(message); } catch (error) { msg = null; }
    if (!msg || typeof msg !== "object" || msg.t !== "hello") return this.closeQuietly(ws, CLOSE.protocol, "hello first");
    if (!Number.isInteger(msg.proto) || msg.proto < MIN_PROTO) return this.fatal(ws, "upgrade_required");
    // 刪除中：還不知道刪不刪得掉，不能回 gone（用戶端收到 gone 會改回本機）；關 4503，用戶端退讓後重連
    if (this.deleting) return this.closeQuietly(ws, CLOSE.busy, "deleting");
    // 家庭在不在只查表、不讀帳本：token 驗過之前不准觸發整份帳本的讀列＋解析（亂送 hello 不能讓 DO 解析幾 MB 的 JSON）
    if (!this.familyExists()) return this.fatal(ws, "gone");
    if (typeof msg.token !== "string" || !TOKEN.test(msg.token) || typeof msg.deviceId !== "string" || !DEVICE_ID.test(msg.deviceId)) {
      return this.fatal(ws, "auth");
    }
    const hash = await sha256Hex(msg.token);
    // ---- 這一行以後整段同步 ----
    if (this.deleting) return this.closeQuietly(ws, CLOSE.busy, "deleting");
    if (!this.familyExists()) return this.fatal(ws, "gone");
    const device = this.deviceByHash(hash);   // 只查 devices 表
    // v35：token 對得上這台（只是被撤銷了）才附它的角色；對不上的不附
    if (!device || device.device_id !== msg.deviceId || device.revoked_at || this.revoked.has(device.device_id)) {
      return this.fatal(ws, "auth", device && device.device_id === msg.deviceId ? roleOf(device.role) : undefined);
    }
    const nowMs = Date.now();
    const recent = (this.helloLog.get(device.device_id) || []).filter((at) => nowMs - at < HELLO_WINDOW_MS);
    recent.push(nowMs);
    this.helloLog.set(device.device_id, recent);
    if (recent.length > HELLO_LIMIT) return this.fatal(ws, "too_frequent");
    // 驗過了才讀帳本
    if (!this.load()) return this.fatal(ws, "gone");

    // role 記在連線上：op 的白名單（computeOp）與 welcome 都看它。角色出現以前連上的 attachment 沒有這個欄位＝parent（roleOf）
    const next = { authed: true, openedAt: att.openedAt, deviceId: device.device_id, proto: msg.proto, role: roleOf(device.role) };
    if (this.testMode() && typeof msg.testNow === "string" && ISO_TIME.test(msg.testNow)) next.testNow = msg.testNow;
    const now = this.nowFor(next);
    const today = dayOf(new Date().toISOString());
    if (device.last_seen_day !== today) {
      try { this.sql.exec("UPDATE devices SET last_seen_day = ? WHERE device_id = ?", today, device.device_id); } catch (error) { /* 只是紀錄 */ }
    }
    // 跨月獎勵（3.1 (a)）：在這條連線標成已驗證之前發，發了就廣播給其他已連上的；這條等一下的 welcome 已經是新的
    this.maybeRewards(now, true);
    ws.serializeAttachment(next);
    this.sendWelcome(ws, next, Number.isInteger(msg.since) ? msg.since : null);
  }

  sendWelcome(ws, att, since) {
    const cache = this.load();
    if (!cache) return this.fatal(ws, "gone");
    // role：這台是家長裝置還是孩子裝置（用戶端以 welcome 帶的為準）；ledger 一定放最後
    const head = `{"t":"welcome","rev":${cache.rev},"proto":${PROTO},"serverNow":${JSON.stringify(this.nowFor(att))},"role":${JSON.stringify(roleOf(att.role))}`;
    this.sendQuietly(ws, since === cache.rev ? `${head}}` : `${head},"ledger":${cache.text}}`);
  }

  // 每月存錢獎勵（design.md 3.1）。整段同步。
  //   hello（force）：每次都算——跟本機「開 app、回到前景就檢查」一樣（月初餘額還不到 10 元、月中才存到的，下次打開就發）。
  //   op 之前：月份跟上次檢查的不同才算，平常只比一個字串。
  //   發不出去（帳本加上獎勵超過上限、存不進去、程式錯）：只在記憶體記下「這個月試過了」，之後的 op 不再每次重算、重記錯誤；
  //   下一次 hello（force）再試一次。不寫 meta：休眠喚醒後第一個 op 會再試一次，跟 hello 一樣只多算一次。
  maybeRewards(now, force = false) {
    const month = monthOf(now);
    if (this.rewardMonth === undefined) this.rewardMonth = this.getMeta("reward_checked_month");
    if (!force && this.rewardMonth === month) return;
    const cache = this.load();
    if (!cache) return;
    this.rewardChecks += 1;
    let out;
    try {
      // 先用純函式看有沒有要發的：沒有就不必整份 structuredClone（每次 hello 都會走到這裡）。
      // ledger-ops.js 的 monthlyRewards 在 plans 為空時本來就回 changed:false，結果一樣
      out = planMonthlySavingsRewards(cache.ledger, month).length === 0
        ? { ok: true, changed: false }
        : computeOp(cache.ledger, { type: "monthlyRewards", input: {} }, { now, newId }, { system: true });
    } catch (error) {
      console.error("cloud-worker rewards", error && error.stack ? error.stack : String(error));
      this.rewardMonth = month;
      return;
    }
    if (!out.ok) {
      console.error("cloud-worker rewards rejected", out.error);
      this.rewardMonth = month;
      return;
    }
    try {
      if (!out.changed) {
        if (this.rewardMonth !== month) this.setMeta("reward_checked_month", month);
        this.rewardMonth = month;
        return;
      }
      const rev = cache.rev + 1;
      const opId = `system:rewards:${month}:${rev}`;
      this.commit(rev, out.text, now, [opId, rev, "system", "monthlyRewards", true, out.result, null], () => this.setMeta("reward_checked_month", month));
      this.cache = { rev, ledger: out.ledger, text: out.text };
      this.rewardMonth = month;
      this.broadcast(this.stateMessage(rev, opId, "system", out.reason, out.text));
    } catch (error) {
      // 存不進去（例如 SQLITE_TOOBIG）：帳本的記憶體副本不換；這個月記成試過了，下一次 hello 再試
      console.error("cloud-worker rewards commit", error && error.stack ? error.stack : String(error));
      this.rewardMonth = month;
    }
  }

  replay(ws, opId) {
    const rows = this.sql.exec("SELECT rev, ok, result, error FROM ops WHERE op_id = ?", opId).toArray();
    if (!rows.length) return false;
    const row = rows[0];
    const ack = row.ok
      ? { t: "ack", opId, ok: true, rev: row.rev, result: row.result === null ? null : JSON.parse(row.result) }
      : { t: "ack", opId, ok: false, rev: row.rev, error: row.error };
    this.sendQuietly(ws, JSON.stringify(ack));
    return true;
  }

  // 一個 op（design.md 4.5）。從這裡到回 ack 全部同步。
  onOp(ws, att, msg) {
    const opId = msg.opId;
    if (typeof opId !== "string" || !OP_ID.test(opId) || opId.startsWith("system:")) {
      return this.sendQuietly(ws, JSON.stringify({ t: "ack", opId: typeof opId === "string" ? opId.slice(0, 120) : null, ok: false, error: TEXT.badInput }));
    }
    // 0. 這台裝置的速率（每分鐘 60、每小時 600；重送也算一次）：被擋的不記進 ops、不算進去重
    const fast = this.opRateLimited(att.deviceId);
    if (fast) return this.sendTooFast(ws, opId, fast);
    const timing = this.testMode() ? { t0: performance.now(), d0: Date.now() } : null;
    // 1. 重送：回存起來的結果（含失敗）
    if (!this.load()) return this.fatal(ws, "gone");
    if (timing) timing.t1 = performance.now();
    if (this.replay(ws, opId)) return;
    const now = this.nowFor(att);
    const day = dayOf(now);
    // 1b. 這個家庭今天的 op 數（每天 3,000；重送不算，上面已經回了）
    const daily = this.dailyLimited(now);
    if (daily) return this.sendTooFast(ws, opId, daily);
    // 2. 跨月獎勵
    this.maybeRewards(now);
    const cache = this.load();
    if (!cache) return this.fatal(ws, "gone");
    // 3–4. 額外檢查與 applyOp
    let out;
    try {
      out = computeOp(cache.ledger, { type: msg.type, input: msg.input }, { now, newId }, { role: roleOf(att.role) });
    } catch (error) {
      console.error("cloud-worker op", error && error.stack ? error.stack : String(error));
      return this.sendQuietly(ws, JSON.stringify({ t: "ack", opId, ok: false, rev: cache.rev, error: TEXT.retry, retryable: true }));
    }
    if (timing) timing.t2 = performance.now();
    const type = typeof msg.type === "string" ? msg.type : "";
    try {
      if (!out.ok) {
        // 5. 業務錯誤：記住這句話，帳本不動（孩子裝置被白名單擋下的不算進這個家庭今天的 op 數）
        this.recordDeviceOp(day, [opId, cache.rev, att.deviceId, type, false, null, out.error], null, now, !out.childBlocked);
        return this.sendQuietly(ws, JSON.stringify({ t: "ack", opId, ok: false, rev: cache.rev, error: out.error }));
      }
      if (!out.changed) {
        this.recordDeviceOp(day, [opId, cache.rev, att.deviceId, type, true, out.result, null], null, now);
        return this.sendQuietly(ws, JSON.stringify({ t: "ack", opId, ok: true, rev: cache.rev, result: out.result }));
      }
      // 6. 有改到：同一個交易寫入（帳本、ops、今天的 op 數），再換記憶體
      const rev = cache.rev + 1;
      this.recordDeviceOp(day, [opId, rev, att.deviceId, type, true, out.result, null], { rev, text: out.text, now }, now);
      this.cache = { rev, ledger: out.ledger, text: out.text };
      if (timing) timing.t3 = performance.now();
      // 7. 先廣播（含送出的那台），最後才 ack
      this.broadcast(this.stateMessage(rev, opId, att.deviceId, out.reason, out.text, type === "replaceLedger"));
      const ack = { t: "ack", opId, ok: true, rev, result: out.result };
      if (timing) {
        ack.timing = { loadMs: timing.t1 - timing.t0, applyMs: timing.t2 - timing.t1, writeMs: timing.t3 - timing.t2, broadcastMs: performance.now() - timing.t3, wallMs: Date.now() - timing.d0 };
      }
      return this.sendQuietly(ws, JSON.stringify(ack));
    } catch (error) {
      if (isTooBig(error)) {
        try { this.recordDeviceOp(day, [opId, cache.rev, att.deviceId, type, false, null, TEXT.tooLarge], null, now); } catch (inner) { /* 記不進去也照回 */ }
        return this.sendQuietly(ws, JSON.stringify({ t: "ack", opId, ok: false, rev: cache.rev, error: TEXT.tooLarge }));
      }
      // 非業務錯誤（SQLITE_FULL、程式錯）：不記 ops，同一個 opId 可以再送
      console.error("cloud-worker commit", error && error.stack ? error.stack : String(error));
      return this.sendQuietly(ws, JSON.stringify({ t: "ack", opId, ok: false, rev: cache.rev, error: TEXT.retry, retryable: true }));
    }
  }

  // 訊息太大（或層數太深，errorText＝帳本格式不對）：不解析。opId 照用戶端固定的開頭 {"t":"op","opId":"…" 取出來，照樣記成一筆失敗（重送回同一句）。
  // 取不到 opId：太大的關掉連線（1009），太深的不理。速率與每日上限跟一般的 op 一樣算
  onTooBig(ws, att, message, errorText = TEXT.tooLarge) {
    const match = OP_PREFIX.exec(message.slice(0, 200));
    if (!match || match[1].startsWith("system:")) {
      return errorText === TEXT.tooLarge ? this.closeQuietly(ws, CLOSE.too_big, "message too big") : undefined;
    }
    const opId = match[1];
    const fast = this.opRateLimited(att.deviceId);
    if (fast) return this.sendTooFast(ws, opId, fast);
    const cache = this.load();
    if (!cache) return this.fatal(ws, "gone");
    if (this.replay(ws, opId)) return;
    const now = this.nowFor(att);
    const daily = this.dailyLimited(now);
    if (daily) return this.sendTooFast(ws, opId, daily);
    try { this.recordDeviceOp(dayOf(now), [opId, cache.rev, att.deviceId, "?", false, null, errorText], null, now); } catch (error) { /* 記不進去也照回 */ }
    this.sendQuietly(ws, JSON.stringify({ t: "ack", opId, ok: false, rev: cache.rev, error: errorText }));
  }

  async webSocketClose(ws, code, reason) {
    // Workers〈WebSockets〉：休眠型連線收到 Close 框要在這裡回 close()（已經關過送出端的除外）；1006 沒有 Close 框可回
    if (code === 1006) return;
    this.closeQuietly(ws, code === 1005 ? 1000 : code, reason);
  }

  async webSocketError(ws) {
    this.closeQuietly(ws, 1011, "error");
  }

  // ---------- RPC（Worker 的 HTTP API 用） ----------

  // 只查表在不在與 devices 表，不讀、不解析帳本（跟 hello 一樣：token 驗過之前不准觸發整份帳本的讀列＋解析）
  // 刪除中回 family_busy（Worker 回 503），已刪除回 family_not_found（404）
  async authDevice(token) {
    if (this.deleting) return { ok: false, code: "family_busy" };
    if (!this.familyExists()) return { ok: false, code: "family_not_found" };
    const hash = await sha256Hex(token);
    if (this.deleting) return { ok: false, code: "family_busy" };
    if (!this.familyExists()) return { ok: false, code: "family_not_found" };
    const device = this.deviceByHash(hash);
    if (!device || device.revoked_at) return { ok: false, code: "unauthorized" };
    return { ok: true, deviceId: device.device_id, role: roleOf(device.role) };
  }

  // 家長才能用的 HTTP API（裝置清單、移除裝置、撤銷自己、刪除家庭；配對碼由 Worker 自己看 role）：孩子裝置一律 child_device（Worker 回 403）
  async authParent(token) {
    const auth = await this.authDevice(token);
    if (auth.ok && auth.role === "child") return { ok: false, code: "child_device" };
    return auth;
  }

  // 用配對碼加入之前，Worker 先問這個（design.md 5.4）：刪除中就不刪 D1 的配對碼。只查表在不在，不讀帳本
  familyPhase() {
    if (this.deleting) return "deleting";
    return this.familyExists() ? "live" : "gone";
  }

  // 配對成功：多一台裝置（刪除中回 family_busy，Worker 把配對碼放回去）。role＝配對碼記的角色（沒給＝parent）
  async addDevice(label, role) {
    if (this.deleting) return { ok: false, code: "family_busy" };
    if (!this.load()) return { ok: false, code: "family_not_found" };
    const deviceId = randomHex(16);
    const token = randomHex(32);
    const tokenHash = await sha256Hex(token);
    if (this.deleting) return { ok: false, code: "family_busy" };
    if (!this.load()) return { ok: false, code: "family_not_found" };
    const deviceRole = roleOf(role);
    if (this.noRoleColumn) {
      // 升級失敗、沒有 role 欄：孩子碼不能照家長裝置加進去（會變成家長權限），回 server_error（Worker 回 500）；家長碼照常加、不寫 role
      if (deviceRole === "child") return { ok: false, code: "server_error" };
      this.sql.exec("INSERT INTO devices (device_id, token_hash, label, created_at) VALUES (?, ?, ?, ?)", deviceId, tokenHash, cleanLabel(label), new Date().toISOString());
      return { ok: true, deviceId, token, role: "parent" };
    }
    this.sql.exec("INSERT INTO devices (device_id, token_hash, label, created_at, role) VALUES (?, ?, ?, ?, ?)", deviceId, tokenHash, cleanLabel(label), new Date().toISOString(), deviceRole);
    return { ok: true, deviceId, token, role: deviceRole };
  }

  listDevicesFor(selfId) {
    const sql = this.noRoleColumn
      ? "SELECT device_id, label, created_at, last_seen_day FROM devices WHERE revoked_at IS NULL ORDER BY created_at, device_id"
      : "SELECT device_id, label, created_at, last_seen_day, role FROM devices WHERE revoked_at IS NULL ORDER BY created_at, device_id";
    return this.sql.exec(sql).toArray()
      .map((row) => ({ deviceId: row.device_id, label: row.label || "", createdAt: row.created_at, lastSeenDay: row.last_seen_day, self: row.device_id === selfId, role: roleOf(row.role) }));
  }

  async listDevices(token) {
    const auth = await this.authParent(token);
    if (!auth.ok) return auth;
    return { ok: true, devices: this.listDevicesFor(auth.deviceId) };
  }

  revokeNow(deviceId) {
    this.sql.exec("UPDATE devices SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL", new Date().toISOString(), deviceId);
    this.revoked.add(deviceId);
    this.helloLog.delete(deviceId);
    this.opLog.delete(deviceId);
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment();
      if (att && att.deviceId === deviceId) this.fatal(ws, "auth");
    }
  }

  // 移除某一台（9.2 Q7）：那台的連線立刻收到 fatal auth 並關掉
  async revokeDevice(token, deviceId) {
    const auth = await this.authParent(token);
    if (!auth.ok) return auth;
    const rows = this.sql.exec("SELECT revoked_at FROM devices WHERE device_id = ?", String(deviceId)).toArray();
    if (!rows.length || rows[0].revoked_at) return { ok: false, code: "device_not_found" };
    this.revokeNow(deviceId);
    return { ok: true };
  }

  // 停止雲端記帳的那一台撤銷自己（design.md 5.3 第 5 步）。孩子裝置不行：離開要家長在家長裝置把它移除
  async revokeSelf(token) {
    const auth = await this.authParent(token);
    if (!auth.ok) return auth;
    this.revokeNow(auth.deviceId);
    return { ok: true };
  }

  // 刪除雲端資料（design.md 5.4）：先 deleteAll，成功了才標成已刪除（deleted）、對所有連線送 gone。
  // 刪的期間 deleting＝true（刪除中）：hello 關 4503、op 回 retryable 不記 ops、HTTP 503——還不知道刪不刪得掉，不能先回 gone。
  // deleteAll 失敗：deleting 改回 false、不送 gone、回 delete_failed（Worker 回 500），家庭照常
  async deleteFamily(token) {
    const auth = await this.authParent(token);
    if (!auth.ok) return auth;
    this.deleting = true;
    this.cache = null;
    this.rewardMonth = undefined;
    try {
      if (this.testMode() && this.testDeleteDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.testDeleteDelayMs));
      if (this.testMode() && this.testFailDelete) {
        this.testFailDelete = false;
        throw new Error("test: deleteAll failed");
      }
      await this.ctx.storage.deleteAll();
    } catch (error) {
      console.error("cloud-worker deleteAll", error && error.stack ? error.stack : String(error));
      this.deleting = false;
      return { ok: false, code: "delete_failed" };
    }
    // 已刪除：這個 instance 之後一律當成沒有這個家庭（表也已經不在了，兩道一起擋）
    this.deleted = true;
    this.deleting = false;
    for (const ws of this.ctx.getWebSockets()) this.fatal(ws, "gone");
    this.revoked.clear();
    this.helloLog.clear();
    this.opLog.clear();
    this.opDay = undefined;
    return { ok: true };
  }
}
