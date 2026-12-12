// 小小理財島雲端記帳（Cloudflare Worker ＋ D1 ＋ 每個家庭一個 Durable Object）。
// 設計：notes/cloud-ledger/design.md 第 4 節。帳本與裝置在 DO（src/ledger-do.js）；
// 這支 Worker 只做路由、CORS／Origin、D1 的配對碼與速率限制，**一律不解析帳本那種大本文**（Workers Free 每個請求 10 ms CPU）。
// 配對碼、速率限制、IPv6 /64、過期即刪的程式照 sync 分支 sync-worker/src/index.js（已驗收）複製改寫。
//
// API（全部 JSON；錯誤一律回 { error: "<代碼>", message: "<可以直接顯示的中文>" }，不回 stack）：
//   POST   /v1/families             X-Open-Code  { ledger, label }   → 201 { familyId, deviceId, token, rev: 1 }
//          （開通碼放標頭、值是 encodeURIComponent(開通碼)；Worker 不讀本文，所以不能放本文裡）
//   POST   /v1/pair                 Bearer       { familyId, role? } → 201 { code, expiresAt, ttlSeconds, role }
//          （role：'parent'（沒給就是）｜'child'；只有家長裝置能要配對碼）
//   POST   /v1/pair/claim                        { code, label }     → 200 { familyId, deviceId, token, role }
//   DELETE /v1/devices/self         Bearer       { familyId }        → 200 { revoked: true }
//   DELETE /v1/families/:id         Bearer                           → 200 { deleted: true }
//   GET    /v1/families/:id/devices Bearer                           → 200 { devices: [{ deviceId, label, createdAt, lastSeenDay, self, role }] }
//   DELETE /v1/families/:id/devices/:deviceId  Bearer                → 200 { revoked: true }
//   GET    /v1/families/:id/ws      （WebSocket 升級；驗證走第一則 hello 訊息）
// 孩子裝置（role＝'child'）打配對碼、裝置清單、移除裝置、撤銷自己、刪除家庭一律 403 child_device。

import { FamilyLedger } from "./ledger-do.js";
import { MAX_BODY_BYTES, TEXT, dayOf, secondsToTaipeiMidnight } from "./core.js";
import { DEVICE_ID, FAMILY_ID, HttpError, TOKEN, pairRole, readJson, randomHex, roleOf, sha256Hex, timingSafeEqualHex } from "./http.js";

export { FamilyLedger };

const SMALL_BODY_BYTES = 4096;
const PAIR_TTL_MS = 10 * 60 * 1000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const CLAIM_LIMIT_PER_HOUR = 20;           // 每個 IP（IPv6 以 /64 為單位）
const CLAIM_GLOBAL_PER_HOUR = 300;
const CREATE_LIMIT_PER_HOUR = 20;
const CREATE_GLOBAL_PER_DAY = 200;         // 開啟的「嘗試」次數（含失敗），UTC 日
// 家庭名額（作者自家使用階段的設定，README「家庭名額」；之後開放分享再調）：真的建成的家庭累計最多 50 個（刪掉的不退回名額）、
// 每天（台北日期）最多 20 個。記在 D1 family_quota；開啟失敗（DO 沒回 201）就退回這次佔的名額
const FAMILY_TOTAL_LIMIT = 50;
const FAMILY_DAY_LIMIT = 20;
const QUOTA_FULL = "雲端記帳名額已滿，請聯絡作者";
// 開通碼（design.md 4.8、9.1 R9）：開家庭一定要帶。正式環境是 Worker secret OPEN_CODE_HASH（SHA-256 的 64 位十六進位，不存明文）；
// 沒設（或格式不對）一律 503「雲端記帳還沒開放」。ALLOW_LOCAL="1" 而且沒設 secret 時，才用下面這組公開的測試碼（只給本機測試）。
// 開通碼錯了算一次失敗：每 IP（IPv6 /64）每小時 5 次、全域每小時 30 次，到了就 429（連對的碼也 429，不然限次數擋不住猜）
const OPEN_CODE_HEADER = "X-Open-Code";
const OPEN_FAIL_PER_HOUR = 5;
const OPEN_FAIL_GLOBAL_PER_HOUR = 30;
const LOCAL_TEST_OPEN_CODE_HASH = "0df8019810b1f7fa349cc5392c8dfad9a19c4c3de2ae385fb8dfbfb3756ed79e";   // SHA-256("island-local-test")
const PAIR_PER_FAMILY_PER_HOUR = 20;

// 正式只放新網域（design.md 9.4 Q1）。本機（http://127.0.0.1、http://localhost）只在 ALLOW_LOCAL="1" 時放行；wrangler.toml 不設這個變數
const ALLOWED_ORIGINS = new Set(["https://island.sanbaofang.com"]);
const LOCAL_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost)(:\d{1,5})?$/;
const localAllowed = (env) => Boolean(env && env.ALLOW_LOCAL === "1");
const originOk = (origin, env) => ALLOWED_ORIGINS.has(origin) || (localAllowed(env) && LOCAL_ORIGIN.test(origin));

const MESSAGES = {
  bad_request: "送出的資料格式不對",
  bad_ledger: "帳本內容不正確",
  unauthorized: "雲端不認得這台裝置了（可能已經被移除），請用配對碼重新加入",
  family_not_found: "雲端找不到這個家庭的記帳資料（可能已經被刪除）",
  family_exists: "這個家庭已經在雲端了",
  device_not_found: "找不到這台裝置（可能已經被移除）",
  too_large: "帳本太大（多半是照片），雲端記帳存不進去",
  pair_invalid: "配對碼不對、已經用過或過期了",
  rate_limited: "試太多次了，請一小時後再試",
  service_busy: "雲端記帳服務現在太忙，請稍後再試",
  forbidden_origin: "這個網站不能使用雲端記帳",
  websocket_required: "這裡要用 WebSocket 連線",
  not_found: "找不到這個功能",
  method_not_allowed: "不支援這個操作",
  server_error: "雲端暫時出了問題，請稍後再試",
  delete_failed: "雲端資料這次沒有刪掉，請稍後再試一次",
  cloud_closed: "雲端記帳還沒開放",
  open_code_invalid: "開通碼不對，請向作者確認",
  family_busy: "雲端正在處理，請稍後再試",
  child_device: TEXT.childDevice,
};

const RPC_STATUS = { unauthorized: 401, family_not_found: 404, device_not_found: 404, family_busy: 503, child_device: 403 };

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  const headers = { Vary: "Origin" };
  if (origin && originOk(origin, env)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Methods"] = "GET, POST, DELETE, OPTIONS";
    headers["Access-Control-Allow-Headers"] = `Authorization, Content-Type, ${OPEN_CODE_HEADER}`;
    headers["Access-Control-Max-Age"] = "86400";
  }
  return headers;
}

function originAllowed(request, env) {
  const origin = request.headers.get("Origin");
  /* 沒有 Origin 的（curl、伺服器對伺服器）不是瀏覽器，CORS 管不到它，照樣服務；有 Origin 就要在白名單裡。WebSocket 升級也走這一條 */
  return !origin || originOk(origin, env);
}

function json(request, env, status, body) {
  const headers = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...corsHeaders(request, env) };
  if ((status === 429 || status === 503) && body && Number.isInteger(body.retryAfter)) headers["Retry-After"] = String(body.retryAfter);
  return new Response(JSON.stringify(body), { status, headers });
}

function errorResponse(request, env, status, code, extra) {
  return json(request, env, status, { error: code, message: MESSAGES[code] || MESSAGES.server_error, ...(extra || {}) });
}

function bearer(request) {
  const header = request.headers.get("Authorization") || "";
  const match = /^Bearer ([0-9a-f]{64})$/.exec(header);
  if (!match || !TOKEN.test(match[1])) throw new HttpError(401, "unauthorized");
  return match[1];
}

function familyStub(env, familyId) {
  if (!FAMILY_ID.test(familyId || "")) throw new HttpError(400, "bad_request");
  return env.LEDGER.get(env.LEDGER.idFromName(familyId));
}

function rpcResult(out) {
  if (out && out.ok) return out;
  const code = (out && out.code) || "server_error";
  throw new HttpError(RPC_STATUS[code] || 500, code, code === "family_busy" ? { retryAfter: 5 } : null);
}

/* 速率限制的計數單位：IPv4 一個位址一份；IPv6 以 /64 為一份。::ffff:a.b.c.d 當 IPv4 算；認不得的格式退回整個字串（照 sync 分支） */
export function ipBucket(raw) {
  let ip = String(raw || "").trim().toLowerCase().replace(/%.*$/, "");
  if (!ip) return "local";
  if (!ip.includes(":")) return ip;
  const dotted = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (dotted) {
    const parts = dotted.slice(1).map(Number);
    if (parts.some((n) => n > 255)) return ip;
    ip = `${ip.slice(0, dotted.index)}${((parts[0] << 8) | parts[1]).toString(16)}:${((parts[2] << 8) | parts[3]).toString(16)}`;
  }
  const halves = ip.split("::");
  if (halves.length > 2) return ip;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (halves.length === 2 && fill < 1)) return ip;
  const groups = [...head, ...Array(fill).fill("0"), ...tail];
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return ip;
  const n = groups.map((group) => parseInt(group, 16));
  if (n.slice(0, 5).every((x) => x === 0) && n[5] === 0xffff) return `${n[6] >> 8}.${n[6] & 255}.${n[7] >> 8}.${n[7] & 255}`;
  return `${n.slice(0, 4).map((x) => x.toString(16)).join(":")}::/64`;
}

function clientIp(request) {
  return ipBucket(request.headers.get("CF-Connecting-IP") || "local");
}

/* 固定窗：同一個 key 在同一個窗內第 limit+1 次起回 429（附 retryAfter）；每列記自己的窗何時結束，清理只看它。
   到了上限就不再寫：DO UPDATE 帶 WHERE（同一個窗而且已經到 limit 時不更新），沒有更新就沒有 RETURNING 的那一列＝擋下。
   同一個敘述判斷加計數，同時來的請求也不會超過 limit；被擋下的請求對 D1 不寫任何一列（連清理也不做） */
async function rateLimit(env, key, limit, windowMs = HOUR_MS, code = "rate_limited") {
  const now = Date.now();
  const window = Math.floor(now / windowMs);
  const expiresAt = (window + 1) * windowMs;
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits (key, window, count, expires_at) VALUES (?1, ?2, 1, ?3)
     ON CONFLICT(key) DO UPDATE SET count = CASE WHEN rate_limits.window = ?2 THEN rate_limits.count + 1 ELSE 1 END, window = ?2, expires_at = ?3
       WHERE rate_limits.window <> ?2 OR rate_limits.count < ?4
     RETURNING count`,
  ).bind(key, window, expiresAt, limit).first();
  if (!row) throw new HttpError(429, code, { retryAfter: Math.max(1, Math.ceil((expiresAt - now) / 1000)) });
  await env.DB.prepare("DELETE FROM rate_limits WHERE expires_at <= ?").bind(now).run();
}

/* 全域計數先唯讀看一眼（批 4 驗收必修）：同一個窗已經到 limit 就直接 429，什麼都不寫。
   不先看的話，全域滿了以後每個請求還是會先寫每 IP 那一列（開通碼那條還會再退回一次），被擋的請求也一直在寫 D1。
   只讀、不保證：看完到真的加之間別的請求可能把它加滿，那時照 rateLimit 本身的判斷擋（每 IP 那一次不退回，算這個 IP 試過一次） */
async function rejectIfFull(env, key, limit, windowMs = HOUR_MS, code = "rate_limited") {
  const now = Date.now();
  const window = Math.floor(now / windowMs);
  const row = await env.DB.prepare("SELECT count FROM rate_limits WHERE key = ? AND window = ?").bind(key, window).first();
  if (row && row.count >= limit) throw new HttpError(429, code, { retryAfter: Math.max(1, Math.ceil(((window + 1) * windowMs - now) / 1000)) });
}

/* 退回 rateLimit 這個窗剛加的一次（開通碼對了，不算失敗）。窗已經換了就不動 */
async function giveBackRate(env, keys, windowMs = HOUR_MS) {
  const window = Math.floor(Date.now() / windowMs);
  for (const key of keys) {
    try { await env.DB.prepare("UPDATE rate_limits SET count = count - 1 WHERE key = ? AND window = ? AND count > 0").bind(key, window).run(); }
    catch (error) { console.error("cloud-worker rate give back", key, error && error.message ? error.message : String(error)); }
  }
}

/* 正式的開通碼雜湊：secret OPEN_CODE_HASH（64 位十六進位，大小寫都收）；沒設＋ALLOW_LOCAL="1" 用本機測試碼；其他一律 null（不開放） */
function openCodeHash(env) {
  const raw = env && typeof env.OPEN_CODE_HASH === "string" ? env.OPEN_CODE_HASH.trim().toLowerCase() : "";
  if (raw) {
    if (/^[0-9a-f]{64}$/.test(raw)) return raw;
    console.error("cloud-worker OPEN_CODE_HASH 格式不對（要 SHA-256 的 64 位十六進位，不是開通碼本身）");
    return null;
  }
  return localAllowed(env) ? LOCAL_TEST_OPEN_CODE_HASH : null;
}

/* 標頭的值是 encodeURIComponent(開通碼)（瀏覽器的標頭只能放 ASCII，開通碼可以是中文）；解不開或空的當成錯的 */
function submittedOpenCode(request) {
  const raw = request.headers.get(OPEN_CODE_HEADER);
  if (!raw || raw.length > 1024) return null;
  try {
    const code = decodeURIComponent(raw);
    return code ? code : null;
  } catch (error) {
    return null;
  }
}

/* 開通碼：全域已經滿了就直接 429、一列都不寫；再佔一次「失敗」的額度（每 IP、全域；到了就 429，不比對），再比 SHA-256（定時比較）；對了就把佔的額度退回。
   先佔再比：同時打進來的一大批請求也只有前 5 個（每 IP）／30 個（全域）會被比對 */
async function checkOpenCode(env, request) {
  const expected = openCodeHash(env);
  if (!expected) throw new HttpError(503, "cloud_closed");
  const ipKey = `open:${clientIp(request)}`;
  await rejectIfFull(env, "open:global", OPEN_FAIL_GLOBAL_PER_HOUR, HOUR_MS, "service_busy");
  await rateLimit(env, ipKey, OPEN_FAIL_PER_HOUR);
  await rateLimit(env, "open:global", OPEN_FAIL_GLOBAL_PER_HOUR, HOUR_MS, "service_busy");
  const code = submittedOpenCode(request);
  const ok = code !== null && timingSafeEqualHex(await sha256Hex(code), expected);
  if (!ok) throw new HttpError(403, "open_code_invalid");
  await giveBackRate(env, [ipKey, "open:global"]);
}

function randomCode() {
  /* 拒絕取樣：0..999999 均勻 */
  const buffer = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buffer);
    if (buffer[0] < 4_294_000_000) return String(buffer[0] % 1_000_000).padStart(6, "0");
  }
}

/* 佔一個名額：count 還沒到 limit 才 +1（同一個敘述，兩個請求同時來也不會超過）；到了就不動、回 false */
async function takeQuota(env, key, limit) {
  const row = await env.DB.prepare(
    `INSERT INTO family_quota (key, count) VALUES (?1, 1)
     ON CONFLICT(key) DO UPDATE SET count = family_quota.count + 1 WHERE family_quota.count < ?2
     RETURNING count`,
  ).bind(key, limit).first();
  return Boolean(row);
}

async function giveBackQuota(env, keys) {
  for (const key of keys) {
    try { await env.DB.prepare("UPDATE family_quota SET count = count - 1 WHERE key = ? AND count > 0").bind(key).run(); }
    catch (error) { console.error("cloud-worker quota give back", key, error && error.message ? error.message : String(error)); }
  }
}

/* 家庭名額：先累計、再今天（台北日期）。超過回 429 service_busy「雲端記帳名額已滿」；每天的那個附 retryAfter（到台北午夜） */
async function reserveFamilySlot(env) {
  const now = Date.now();
  const dayKey = `day:${dayOf(new Date(now).toISOString())}`;
  if (!(await takeQuota(env, "total", FAMILY_TOTAL_LIMIT))) throw new HttpError(429, "service_busy", { message: QUOTA_FULL });
  if (!(await takeQuota(env, dayKey, FAMILY_DAY_LIMIT))) {
    await giveBackQuota(env, ["total"]);
    throw new HttpError(429, "service_busy", { message: QUOTA_FULL, retryAfter: secondsToTaipeiMidnight(now) });
  }
  /* 前幾天的計數用不到了，順手刪掉 */
  await env.DB.prepare("DELETE FROM family_quota WHERE key LIKE 'day:%' AND key < ?").bind(dayKey).run();
  return ["total", dayKey];
}

// 開啟雲端記帳：先驗開通碼（錯的不碰建家庭的次數與名額），本文（帳本）原封不動串流給新家庭的 DO，Worker 不解析
async function createFamily(env, request) {
  await checkOpenCode(env, request);
  await rateLimit(env, `create:${clientIp(request)}`, CREATE_LIMIT_PER_HOUR);
  await rateLimit(env, "create:global", CREATE_GLOBAL_PER_DAY, DAY_MS, "service_busy");
  const lengthHeader = request.headers.get("Content-Length");
  if (lengthHeader !== null && Number(lengthHeader) > MAX_BODY_BYTES) throw new HttpError(413, "too_large");
  const slots = await reserveFamilySlot(env);
  let created = false;
  try {
    const familyId = randomHex(16);
    const headers = { "Content-Type": "application/json", "X-Family-Id": familyId };
    if (localAllowed(env) && request.headers.get("X-Test-Now")) headers["X-Test-Now"] = request.headers.get("X-Test-Now");
    if (lengthHeader !== null) headers["Content-Length"] = lengthHeader;
    const res = await familyStub(env, familyId).fetch("https://family/init", { method: "POST", headers, body: request.body });
    const out = await res.json().catch(() => ({ error: "server_error" }));
    if (res.status !== 201) {
      const code = out.error || "server_error";
      return json(request, env, res.status, { error: code, message: out.message || MESSAGES[code] || MESSAGES.server_error });
    }
    created = true;
    return json(request, env, 201, out);
  } finally {
    /* 沒建成（帳本不對、太大、DO 出錯）：退回這次佔的名額 */
    if (!created) await giveBackQuota(env, slots);
  }
}

// 已加入的裝置要一組配對碼。familyId 在本文裡，所以要先讀本文（上限 4 KB）才知道去哪個 DO 驗 token。
// role＝新的那台要用什麼角色加入（沒給＝parent：上一版 app 不帶這個欄位）；只有家長裝置能要碼
async function createPairing(env, request) {
  const token = bearer(request);
  const body = await readJson(request, SMALL_BODY_BYTES);
  const familyId = body.familyId;
  if (!FAMILY_ID.test(familyId || "")) throw new HttpError(400, "bad_request");
  const auth = rpcResult(await familyStub(env, familyId).authDevice(token));
  /* 孩子裝置：在看 role、算次數之前擋（帶什麼 role 都是 403），不會用掉這一家每小時 20 次的額度 */
  if (auth.role === "child") throw new HttpError(403, "child_device");
  const role = pairRole(body.role);
  /* 每個家庭每小時 20 次（驗過 token 才算：外人亂打不會用掉這一家的次數）；每要一次碼 D1 就刪一組、寫一組 */
  await rateLimit(env, `pair:${familyId}`, PAIR_PER_FAMILY_PER_HOUR);
  const now = Date.now();
  /* 同一個家庭同時只留一組碼：舊的那組作廢；順手清掉所有過期的 */
  await env.DB.prepare("DELETE FROM pairings WHERE family_id = ? OR expires_at <= ?").bind(familyId, now).run();
  const expiresAt = now + PAIR_TTL_MS;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const code = randomCode();
    const result = await env.DB.prepare(
      "INSERT INTO pairings (code, family_id, expires_at, role) VALUES (?, ?, ?, ?) ON CONFLICT(code) DO NOTHING",
    ).bind(code, familyId, expiresAt, role).run();
    if (result.meta && result.meta.changes === 1) return json(request, env, 201, { code, expiresAt: new Date(expiresAt).toISOString(), ttlSeconds: PAIR_TTL_MS / 1000, role });
  }
  throw new HttpError(500, "server_error");
}

// 新裝置用配對碼加入：全域已經滿了就直接 429、一列都不寫；先算次數再看碼（猜錯也算一次）；碼用一次就刪；拿到這台自己的 token
async function claimPairing(env, request) {
  await rejectIfFull(env, "claim:global", CLAIM_GLOBAL_PER_HOUR, HOUR_MS, "service_busy");
  await rateLimit(env, `claim:${clientIp(request)}`, CLAIM_LIMIT_PER_HOUR);
  await rateLimit(env, "claim:global", CLAIM_GLOBAL_PER_HOUR, HOUR_MS, "service_busy");
  const body = await readJson(request, SMALL_BODY_BYTES);
  const code = String(body.code || "");
  if (!/^\d{6}$/.test(code)) throw new HttpError(404, "pair_invalid");
  /* 先查碼、問 DO 是不是刪除中（design.md 5.4）：刪除中回 503，碼不動（刪除失敗之後那組碼還能用） */
  const found = await env.DB.prepare("SELECT family_id FROM pairings WHERE code = ? AND expires_at > ?").bind(code, Date.now()).first();
  if (!found) throw new HttpError(404, "pair_invalid");
  const stub = familyStub(env, found.family_id);
  if ((await stub.familyPhase()) === "deleting") throw new HttpError(503, "family_busy", { retryAfter: 5 });
  /* 單次使用：同一個敘述裡刪除並取回，兩台同時領只有一台拿得到 */
  const row = await env.DB.prepare("DELETE FROM pairings WHERE code = ? AND expires_at > ? RETURNING family_id, expires_at, role").bind(code, Date.now()).first();
  if (!row) throw new HttpError(404, "pair_invalid");
  const role = roleOf(row.role);
  const added = await familyStub(env, row.family_id).addDevice(body.label, role);
  if (added && added.code === "family_busy") {
    /* 剛好在上面兩步之間開始刪：把碼放回去（連同角色）再回 503 */
    await env.DB.prepare("INSERT INTO pairings (code, family_id, expires_at, role) VALUES (?, ?, ?, ?) ON CONFLICT(code) DO NOTHING").bind(code, row.family_id, row.expires_at, role).run();
  }
  /* 已刪除（family_not_found）：這組碼已經用掉了，要重新要一組 */
  const out = rpcResult(added);
  return json(request, env, 200, { familyId: row.family_id, deviceId: out.deviceId, token: out.token, role: roleOf(out.role) });
}

async function revokeSelf(env, request) {
  const token = bearer(request);
  const body = await readJson(request, SMALL_BODY_BYTES);
  rpcResult(await familyStub(env, body.familyId).revokeSelf(token));
  return json(request, env, 200, { revoked: true });
}

async function deleteFamily(env, request, familyId) {
  const token = bearer(request);
  rpcResult(await familyStub(env, familyId).deleteFamily(token));
  /* 家庭已經刪掉了（DO 那邊成功）：D1 的配對碼刪不掉只記 log、照樣回 200——留下的碼最多 10 分鐘就過期，
     而且領的時候 DO 會回 family_not_found；回 500 反而讓家長以為沒刪掉、再按一次 */
  try { await env.DB.prepare("DELETE FROM pairings WHERE family_id = ?").bind(familyId).run(); }
  catch (error) { console.error("cloud-worker delete pairings", error && error.message ? error.message : String(error)); }
  return json(request, env, 200, { deleted: true });
}

async function listDevices(env, request, familyId) {
  const token = bearer(request);
  const out = rpcResult(await familyStub(env, familyId).listDevices(token));
  return json(request, env, 200, { devices: out.devices });
}

async function revokeDevice(env, request, familyId, deviceId) {
  const token = bearer(request);
  if (!DEVICE_ID.test(deviceId)) throw new HttpError(404, "device_not_found");
  rpcResult(await familyStub(env, familyId).revokeDevice(token, deviceId));
  return json(request, env, 200, { revoked: true });
}

function openSocket(env, request, familyId) {
  if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") throw new HttpError(426, "websocket_required");
  const stub = familyStub(env, familyId);
  return stub.fetch(new Request("https://family/ws", { headers: request.headers }));
}

async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method.toUpperCase();
  if (path === "/v1/families") {
    if (method === "POST") return createFamily(env, request);
    throw new HttpError(405, "method_not_allowed");
  }
  const family = /^\/v1\/families\/([^/]+)$/.exec(path);
  if (family) {
    if (method === "DELETE") return deleteFamily(env, request, family[1]);
    throw new HttpError(405, "method_not_allowed");
  }
  const ws = /^\/v1\/families\/([^/]+)\/ws$/.exec(path);
  if (ws) {
    if (method === "GET") return openSocket(env, request, ws[1]);
    throw new HttpError(405, "method_not_allowed");
  }
  const devices = /^\/v1\/families\/([^/]+)\/devices$/.exec(path);
  if (devices) {
    if (method === "GET") return listDevices(env, request, devices[1]);
    throw new HttpError(405, "method_not_allowed");
  }
  const device = /^\/v1\/families\/([^/]+)\/devices\/([^/]+)$/.exec(path);
  if (device) {
    if (method === "DELETE") return revokeDevice(env, request, device[1], device[2]);
    throw new HttpError(405, "method_not_allowed");
  }
  if (path === "/v1/devices/self") {
    if (method === "DELETE") return revokeSelf(env, request);
    throw new HttpError(405, "method_not_allowed");
  }
  if (path === "/v1/pair/claim") {
    if (method === "POST") return claimPairing(env, request);
    throw new HttpError(405, "method_not_allowed");
  }
  if (path === "/v1/pair") {
    if (method === "POST") return createPairing(env, request);
    throw new HttpError(405, "method_not_allowed");
  }
  throw new HttpError(404, "not_found");
}

export default {
  async fetch(request, env) {
    if (!originAllowed(request, env)) return errorResponse(request, env, 403, "forbidden_origin");
    /* 任何請求都順手刪掉過期的配對紀錄（過期即刪） */
    try { await env.DB.prepare("DELETE FROM pairings WHERE expires_at <= ?").bind(Date.now()).run(); }
    catch (error) { console.error("cloud-worker purge", error && error.message ? error.message : String(error)); }
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    try {
      return await route(request, env);
    } catch (error) {
      if (error instanceof HttpError) return errorResponse(request, env, error.status, error.code, error.extra);
      console.error("cloud-worker error", error && error.stack ? error.stack : String(error));
      return errorResponse(request, env, 500, "server_error");
    }
  },
};
