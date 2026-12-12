// 雲端記帳 Worker 的 HTTP API 測試（design.md 7.1 D13：配對與速率限制，照 sync 分支 sync-worker/test/api.test.mjs 改成拿到 token）。
//   MODE=prod（正式設定，沒有 ALLOW_LOCAL）：全部 API；本機 origin 要被擋；hello 帶 testNow 要被忽略
//   MODE=dev（--var ALLOW_LOCAL:1）：只驗本機 origin 放行
// PERSIST 有給的話會用 wrangler d1 execute 改資料庫（配對碼改成過期、灌速率計數）。速率限制放最後：每次用新的資料夾。
import {
  Client, LOCAL_TEST_OPEN_CODE, OPEN_CODE, PERSIST, QUOTA_FULL, call, check, d1, d1Rows, DAY_MS, finish, newFamily, nextMonthStart, quotaOf, randomHex, resetQuota, setCounter, setQuota, testLedger, todayKey,
} from "./lib.mjs";

const counterOf = (key) => { const rows = d1Rows(`SELECT count FROM rate_limits WHERE key = '${key}'`); return rows.length ? rows[0].count : 0; };
// counterOf 對「沒有這一列」也回 0；要證明一列都沒寫，看列數
const rowsOf = (key) => d1Rows(`SELECT count(*) AS n FROM rate_limits WHERE key = '${key}'`)[0].n;
const rateRows = () => d1Rows("SELECT count(*) AS n FROM rate_limits")[0].n;

const MODE = ["dev", "closed"].includes(process.env.MODE) ? process.env.MODE : "prod";

if (MODE === "closed") {
  // 正式設定、沒設 secret OPEN_CODE_HASH：開家庭一律 503「雲端記帳還沒開放」（不管帶什麼碼），也不寫任何計數、名額
  const withCode = await call("POST", "/v1/families", { body: { ledger: testLedger() } });
  const localCode = await call("POST", "/v1/families", { body: { ledger: testLedger() }, openCode: LOCAL_TEST_OPEN_CODE });
  const none = await call("POST", "/v1/families", { body: { ledger: testLedger() }, openCode: null });
  check("沒設 OPEN_CODE_HASH：開家庭（帶碼、帶本機測試碼、不帶）都 503 cloud_closed「雲端記帳還沒開放」",
    [withCode, localCode, none].every((r) => r.status === 503 && r.data.error === "cloud_closed" && r.data.message === "雲端記帳還沒開放"),
    [withCode, localCode, none].map((r) => `${r.status} ${JSON.stringify(r.data)}`).join(" | "));
  if (PERSIST) check("沒設 OPEN_CODE_HASH：D1 沒有任何速率計數、名額", d1Rows("SELECT count(*) AS n FROM rate_limits")[0].n === 0 && d1Rows("SELECT count(*) AS n FROM family_quota")[0].n === 0);
  finish();
}

if (MODE === "dev") {
  const devFam = await newFamily();
  check("dev 模式（ALLOW_LOCAL=1、沒設 secret）：本機測試碼開得了家庭", devFam.res.status === 201, JSON.stringify(devFam.res.data));
  const devWrong = await newFamily(testLedger(), { openCode: "不是這組" });
  check("dev 模式：別的碼 → 403 open_code_invalid", devWrong.res.status === 403 && devWrong.res.data.error === "open_code_invalid", JSON.stringify(devWrong.res.data));
  for (const origin of ["http://127.0.0.1:44567", "http://localhost:5173"]) {
    const pre = await call("OPTIONS", "/v1/families", { origin, headers: { "Access-Control-Request-Method": "POST" } });
    check(`dev 模式 CORS 預檢 ${origin} → 204 並回原 origin`, pre.status === 204 && pre.headers.get("access-control-allow-origin") === origin, `${pre.status}`);
  }
  const err = await call("DELETE", `/v1/families/${randomHex(16)}`, { origin: "http://127.0.0.1:40001", token: randomHex(32) });
  check("dev 模式：錯誤回應也帶本機 ACAO", err.status === 404 && err.headers.get("access-control-allow-origin") === "http://127.0.0.1:40001", `${err.status}`);
  const httpsLocal = await call("OPTIONS", "/v1/families", { origin: "https://localhost:3000", headers: { "Access-Control-Request-Method": "POST" } });
  check("dev 模式：https://localhost 仍然不放（只開 http 本機）", httpsLocal.status === 403);
  const evil = await call("OPTIONS", "/v1/families", { origin: "https://evil.example", headers: { "Access-Control-Request-Method": "POST" } });
  check("dev 模式：白名單以外照樣 403", evil.status === 403);
  finish();
}

// ---------- CORS（正式設定） ----------
{
  const pre = await call("OPTIONS", "/v1/families", { origin: "https://island.sanbaofang.com", headers: { "Access-Control-Request-Method": "POST" } });
  check("CORS 預檢：正式網域 → 204、回原 origin、方法含 DELETE", pre.status === 204 && pre.headers.get("access-control-allow-origin") === "https://island.sanbaofang.com"
    && /DELETE/.test(pre.headers.get("access-control-allow-methods") || ""), `${pre.status}`);
  for (const origin of ["http://127.0.0.1:44567", "http://localhost:5173", "https://ianyclin.github.io", "https://evil.example"]) {
    const res = await call("OPTIONS", "/v1/families", { origin, headers: { "Access-Control-Request-Method": "POST" } });
    check(`CORS 正式設定：${origin} → 403`, res.status === 403 && res.data.error === "forbidden_origin");
  }
  const localWs = new Client(randomHex(16), { origin: "http://127.0.0.1:44567" });
  check("正式設定：本機 origin 開 WebSocket 被擋（連不上）", (await localWs.opened) === false);
}

// ---------- 建立 ----------
const fam = await newFamily();
check("建立家庭：201、rev 1、token 64 位 hex", fam.res.status === 201 && fam.rev === 1 && /^[0-9a-f]{64}$/.test(fam.token), JSON.stringify(fam.res.data));
const notJson = await call("POST", "/v1/families", { rawBody: "{oops", headers: { "Content-Type": "application/json" } });
check("建立家庭：本文不是 JSON → 400 bad_request、中文", notJson.status === 400 && notJson.data.error === "bad_request" && /[一-鿿]/.test(notJson.data.message), JSON.stringify(notJson.data));
const tooBig = await call("POST", "/v1/families", { rawBody: JSON.stringify({ ledger: testLedger(), pad: "x".repeat(1_500_000 + 70 * 1024) }), headers: { "Content-Type": "application/json" } });
check("建立家庭：本文超過上限 → 413 too_large", tooBig.status === 413 && tooBig.data.error === "too_large", `${tooBig.status} ${tooBig.text.slice(0, 120)}`);
const noStack = (r) => typeof r.text === "string" && !/\bat \w|stack|Error:/.test(r.text);
check("錯誤回應不帶 stack", noStack(notJson) && noStack(tooBig));

// ---------- 開通碼（正式設定：secret OPEN_CODE_HASH＝run.sh 用 shasum 算的那一組） ----------
{
  if (PERSIST) resetQuota();
  const open = (openCode, ip, headers = {}) => call("POST", "/v1/families", { body: { ledger: testLedger() }, openCode, ip, headers });
  const noCode = await open(null, "203.0.113.200");
  const wrong = await open("錯的碼", "203.0.113.201");
  const localInProd = await open(LOCAL_TEST_OPEN_CODE, "203.0.113.202");
  const garbled = await open(undefined, "203.0.113.203", { "X-Open-Code": "%E4%ZZ" });
  const raw = await open(undefined, "203.0.113.204", { "X-Open-Code": "abc" });
  check("開通碼：沒帶、錯的、本機測試碼（正式設定不收）、解不開的、不是這組 → 都 403 open_code_invalid、中文",
    [noCode, wrong, localInProd, garbled, raw].every((r) => r.status === 403 && r.data.error === "open_code_invalid" && r.data.message === "開通碼不對，請向作者確認"),
    [noCode, wrong, localInProd, garbled, raw].map((r) => `${r.status} ${r.data && r.data.error}`).join(","));
  check("開通碼：對的碼（中文，encodeURIComponent 過）→ 201（上面的 fam 就是）", fam.res.status === 201 && /[一-鿿]/.test(OPEN_CODE));
  const pre = await call("OPTIONS", "/v1/families", { origin: "https://island.sanbaofang.com", headers: { "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "x-open-code" } });
  check("開通碼：CORS 預檢允許 X-Open-Code 標頭", /X-Open-Code/i.test(pre.headers.get("access-control-allow-headers") || ""));
  if (PERSIST) {
    check("開通碼錯：不佔名額（total 只有上面那幾個對的）、不碰建家庭的次數", quotaOf("total") === 0 && counterOf("create:203.0.113.201") === 0, `${quotaOf("total")} ${counterOf("create:203.0.113.201")}`);
    const ip = "203.0.113.210";
    const rights = [];
    for (let i = 0; i < 3; i += 1) rights.push((await open(undefined, ip)).status);
    check("開通碼：對的不算失敗（同一個 IP 開 3 次都 201，失敗計數仍是 0）", rights.every((s) => s === 201) && counterOf(`open:${ip}`) === 0, `${rights} ${counterOf(`open:${ip}`)}`);
    const fails = [];
    for (let i = 0; i < 5; i += 1) fails.push((await open(`錯-${i}`, ip)).status);
    const sixth = await open(undefined, ip);
    const seventh = await open("又錯", ip);
    check("開通碼：同一個 IP 錯 5 次都 403；第 6 次就算碼對也 429 rate_limited、附 retryAfter 與 Retry-After；第 7 次照樣 429",
      fails.every((s) => s === 403) && sixth.status === 429 && sixth.data.error === "rate_limited" && Number.isInteger(sixth.data.retryAfter)
        && sixth.headers.get("retry-after") === String(sixth.data.retryAfter) && seventh.status === 429, `${fails} ${sixth.status} ${seventh.status}`);
    check("開通碼：超過之後不再寫計數（D1 那一列停在 5）", counterOf(`open:${ip}`) === 5, String(counterOf(`open:${ip}`)));
    const v6 = [];
    for (let i = 0; i < 5; i += 1) v6.push((await open(`錯-${i}`, `2001:db8:77:1::${i + 1}`)).status);
    const v6sixth = await open(undefined, "2001:db8:77:1:ffff::9");
    check("開通碼：IPv6 同一段 /64 換位址錯 5 次，第 6 次 429", v6.every((s) => s === 403) && v6sixth.status === 429, `${v6} ${v6sixth.status}`);
    check("開通碼：別的 IP 帶對的碼照樣 201", (await open(undefined, "203.0.113.211")).status === 201);
    setCounter("open:global", 29);
    const g30 = await open("全域第 30 次", "203.0.113.212");
    const g31 = await open(undefined, "203.0.113.213");
    check("開通碼全域：第 30 次失敗照樣 403；之後就算碼對也 429 service_busy「太忙」；計數停在 30；被擋的那個 IP 一列都沒寫",
      g30.status === 403 && g31.status === 429 && g31.data.error === "service_busy" && counterOf("open:global") === 30 && rowsOf("open:203.0.113.213") === 0,
      `${g30.status} ${g31.status} ${counterOf("open:global")} ${rowsOf("open:203.0.113.213")}`);
    // 批 4 驗收必修：全域滿了先唯讀查、直接 429。以前每 IP 那一列會先寫再退回（計數在 0／1 之間來回，每次被擋都寫兩次 D1）
    setCounter("open:global", 30);
    const rowsBefore = rateRows();
    const blocked = [];
    for (let i = 0; i < 6; i += 1) blocked.push(await open(i % 2 ? undefined : `全域滿-${i}`, "203.0.113.215"));
    check("開通碼全域滿了：同一個 IP 連打 6 次（對的、錯的碼）都 429 service_busy、附 retryAfter；open:<ip> 那一列不存在、rate_limits 總列數不變、全域停在 30",
      blocked.every((r) => r.status === 429 && r.data.error === "service_busy" && Number.isInteger(r.data.retryAfter)) && rowsOf("open:203.0.113.215") === 0
        && rateRows() === rowsBefore && counterOf("open:global") === 30,
      `${blocked.map((r) => r.status)} rows ${rowsOf("open:203.0.113.215")} total ${rowsBefore}→${rateRows()} global ${counterOf("open:global")}`);
    setCounter("open:global", 0);
    check("開通碼全域：額度回來後照常", (await open(undefined, "203.0.113.214")).status === 201);
    resetQuota();
  } else {
    console.log("SKIP 開通碼速率（沒給 PERSIST）");
  }
}

// ---------- 授權 ----------
{
  const noAuth = await call("POST", "/v1/pair", { body: { familyId: fam.familyId } });
  check("要配對碼：沒帶授權 → 401", noAuth.status === 401 && noAuth.data.error === "unauthorized");
  const wrong = await call("POST", "/v1/pair", { token: randomHex(32), body: { familyId: fam.familyId } });
  check("要配對碼：token 不對 → 401", wrong.status === 401);
  const missing = await call("POST", "/v1/pair", { token: randomHex(32), body: { familyId: randomHex(16) } });
  check("要配對碼：家庭不存在 → 404 family_not_found", missing.status === 404 && missing.data.error === "family_not_found");
  const badId = await call("POST", "/v1/pair", { token: fam.token, body: { familyId: "xyz" } });
  check("要配對碼：familyId 格式不對 → 400", badId.status === 400);
  const bigBody = await call("POST", "/v1/pair", { token: fam.token, rawBody: JSON.stringify({ familyId: fam.familyId, pad: "x".repeat(5000) }), headers: { "Content-Type": "application/json" } });
  check("要配對碼：本文超過 4 KB → 413", bigBody.status === 413);
  const other = await newFamily();
  const cross = await call("POST", "/v1/pair", { token: fam.token, body: { familyId: other.familyId } });
  check("要配對碼：token 是這一家、本文寫別家 → 401", cross.status === 401);
}

// ---------- 配對（D13） ----------
const pair1 = await call("POST", "/v1/pair", { token: fam.token, body: { familyId: fam.familyId } });
check("要配對碼 → 201、6 位數、10 分鐘", pair1.status === 201 && /^\d{6}$/.test(pair1.data.code) && pair1.data.ttlSeconds === 600
  && Math.abs(new Date(pair1.data.expiresAt).getTime() - Date.now() - 600_000) < 30_000, JSON.stringify(pair1.data));
const claimed = await call("POST", "/v1/pair/claim", { body: { code: pair1.data.code, label: "平板" } });
check("領取 → 200，拿到 familyId 與這台自己的 deviceId、token", claimed.status === 200 && claimed.data.familyId === fam.familyId && /^[0-9a-f]{32}$/.test(claimed.data.deviceId)
  && /^[0-9a-f]{64}$/.test(claimed.data.token) && claimed.data.token !== fam.token, JSON.stringify(claimed.data));
const again = await call("POST", "/v1/pair/claim", { body: { code: pair1.data.code } });
check("同一組碼第二次領 → 404 pair_invalid（單次使用）", again.status === 404 && again.data.error === "pair_invalid");
const badCode = await call("POST", "/v1/pair/claim", { body: { code: "12ab" } });
check("碼的格式不對 → 404 同一句", badCode.status === 404 && badCode.data.error === "pair_invalid");
{
  const c = new Client(fam.familyId);
  const w = await c.hello({ deviceId: claimed.data.deviceId, token: claimed.data.token });
  check("領到的 token 可以 hello", w && w.t === "welcome");
  c.close();
  const list = await call("GET", `/v1/families/${fam.familyId}/devices`, { token: claimed.data.token });
  check("裝置清單帶 label", list.status === 200 && list.data.devices.some((d) => d.label === "平板" && d.self) && list.data.devices.some((d) => d.label === "第一台" && !d.self), JSON.stringify(list.data));
}
{
  const pairA = await call("POST", "/v1/pair", { token: fam.token, body: { familyId: fam.familyId } });
  const pairB = await call("POST", "/v1/pair", { token: fam.token, body: { familyId: fam.familyId } });
  const oldOne = await call("POST", "/v1/pair/claim", { body: { code: pairA.data.code } });
  check("再要一組新的碼，舊的那組就領不到", pairB.status === 201 && (pairA.data.code === pairB.data.code || oldOne.status === 404), `${oldOne.status}`);
  const pairR = await call("POST", "/v1/pair", { token: fam.token, body: { familyId: fam.familyId } });
  const race = await Promise.all([1, 2, 3].map(() => call("POST", "/v1/pair/claim", { body: { code: pairR.data.code } })));
  check("同時三台領同一組碼：剛好一台拿到", race.filter((r) => r.status === 200).length === 1, race.map((r) => r.status).join(","));
}
if (PERSIST) {
  const pairE = await call("POST", "/v1/pair", { token: fam.token, body: { familyId: fam.familyId } });
  d1(`UPDATE pairings SET expires_at = ${Date.now() - 1000} WHERE code = '${pairE.data.code}'`);
  const expired = await call("POST", "/v1/pair/claim", { body: { code: pairE.data.code } });
  check("過期的碼 → 404 pair_invalid", expired.status === 404 && expired.data.error === "pair_invalid");
  const pairX = await call("POST", "/v1/pair", { token: fam.token, body: { familyId: fam.familyId } });
  d1(`UPDATE pairings SET expires_at = ${Date.now() - 1000} WHERE code = '${pairX.data.code}'`);
  check("過期清除：先確定那一列還在", d1Rows(`SELECT count(*) AS n FROM pairings WHERE code = '${pairX.data.code}'`)[0].n === 1);
  await call("GET", "/v1/nothing");
  check("過期清除：任何一個請求之後那一列就被刪掉", d1Rows(`SELECT count(*) AS n FROM pairings WHERE code = '${pairX.data.code}'`)[0].n === 0);
} else {
  console.log("SKIP 過期（沒給 PERSIST）");
}

// ---------- 孩子裝置：配對碼帶 role、孩子裝置打家長的 API 一律 403、家長照舊 ----------
{
  const CHILD_TEXT = "這台是孩子裝置，這件事要請爸媽在他們的裝置上做";
  const famK = await newFamily();
  const pairNoRole = await call("POST", "/v1/pair", { token: famK.token, body: { familyId: famK.familyId } });
  check("孩子裝置：要配對碼沒帶 role（上一版 app）→ 201、role parent", pairNoRole.status === 201 && pairNoRole.data.role === "parent", JSON.stringify(pairNoRole.data));
  const claimNoRole = await call("POST", "/v1/pair/claim", { body: { code: pairNoRole.data.code, label: "爸爸的手機" } });
  check("孩子裝置：沒帶 role 的碼領到的是家長裝置（claim 回 role parent）", claimNoRole.status === 200 && claimNoRole.data.role === "parent", JSON.stringify(claimNoRole.data));
  const badRoles = [];
  for (const role of ["admin", "", 1, true, ["child"], { role: "child" }]) badRoles.push((await call("POST", "/v1/pair", { token: famK.token, body: { familyId: famK.familyId, role } })).status);
  check("孩子裝置：role 不是 parent／child → 400 bad_request（不悄悄當成家長碼）", badRoles.every((s) => s === 400), badRoles.join(","));
  const pairChild = await call("POST", "/v1/pair", { token: famK.token, body: { familyId: famK.familyId, role: "child" } });
  check("孩子裝置：要孩子裝置的配對碼 → 201、role child", pairChild.status === 201 && pairChild.data.role === "child" && /^\d{6}$/.test(pairChild.data.code), JSON.stringify(pairChild.data));
  if (PERSIST) check("孩子裝置：D1 的配對碼那一列記 role child", d1Rows(`SELECT role FROM pairings WHERE code = '${pairChild.data.code}'`).map((r) => r.role).join() === "child");
  const kid = await call("POST", "/v1/pair/claim", { body: { code: pairChild.data.code, label: "孩子的平板" } });
  check("孩子裝置：領取 → 200、role child、拿到自己的 deviceId 與 token", kid.status === 200 && kid.data.role === "child" && kid.data.familyId === famK.familyId && /^[0-9a-f]{64}$/.test(kid.data.token), JSON.stringify(kid.data));
  const listP = await call("GET", `/v1/families/${famK.familyId}/devices`, { token: famK.token });
  const roleOfLabel = (label) => ((listP.data.devices || []).find((d) => d.label === label) || {}).role;
  check("孩子裝置：家長的裝置清單每一台都帶 role（第一台 parent、用沒帶 role 的碼加入的 parent、孩子的平板 child）",
    listP.status === 200 && roleOfLabel("第一台") === "parent" && roleOfLabel("爸爸的手機") === "parent" && roleOfLabel("孩子的平板") === "child", JSON.stringify(listP.data));
  const forbidden = (res) => res.status === 403 && res.data.error === "child_device" && res.data.message === CHILD_TEXT;
  const kPair = await call("POST", "/v1/pair", { token: kid.data.token, body: { familyId: famK.familyId } });
  const kPairChild = await call("POST", "/v1/pair", { token: kid.data.token, body: { familyId: famK.familyId, role: "child" } });
  const kPairBad = await call("POST", "/v1/pair", { token: kid.data.token, body: { familyId: famK.familyId, role: "admin" } });
  check("孩子裝置要配對碼（家長碼、孩子碼、壞的 role）→ 一律 403 child_device「這台是孩子裝置，…」", forbidden(kPair) && forbidden(kPairChild) && forbidden(kPairBad), `${kPair.status} ${kPairBad.status} ${JSON.stringify(kPair.data)}`);
  if (PERSIST) check("孩子裝置要配對碼：不算進這一家每小時 20 次（家長要了 2 次、role 不對的 400 也不算）", counterOf(`pair:${famK.familyId}`) === 2, String(counterOf(`pair:${famK.familyId}`)));
  const kList = await call("GET", `/v1/families/${famK.familyId}/devices`, { token: kid.data.token });
  check("孩子裝置看裝置清單 → 403 同一句", forbidden(kList), `${kList.status} ${JSON.stringify(kList.data)}`);
  const kRemove = await call("DELETE", `/v1/families/${famK.familyId}/devices/${famK.deviceId}`, { token: kid.data.token });
  check("孩子裝置移除別台 → 403 同一句", forbidden(kRemove), `${kRemove.status} ${JSON.stringify(kRemove.data)}`);
  const kSelf = await call("DELETE", "/v1/devices/self", { token: kid.data.token, body: { familyId: famK.familyId } });
  check("孩子裝置撤銷自己（DELETE /v1/devices/self）→ 403 同一句", forbidden(kSelf), `${kSelf.status} ${JSON.stringify(kSelf.data)}`);
  const kDel = await call("DELETE", `/v1/families/${famK.familyId}`, { token: kid.data.token });
  check("孩子裝置刪除家庭 → 403 同一句", forbidden(kDel), `${kDel.status} ${JSON.stringify(kDel.data)}`);
  const listAfter = await call("GET", `/v1/families/${famK.familyId}/devices`, { token: famK.token });
  check("上面那幾次都沒有動到東西：家庭還在、三台都還在（孩子的平板也沒被撤銷）", listAfter.status === 200 && listAfter.data.devices.length === 3, JSON.stringify(listAfter.data));
  {
    const ck = new Client(famK.familyId);
    const wk = await ck.hello({ deviceId: kid.data.deviceId, token: kid.data.token });
    const cp = new Client(famK.familyId);
    const wp = await cp.hello(famK);
    check("hello：孩子裝置的 welcome 帶 role child、家長的帶 role parent", wk && wk.t === "welcome" && wk.role === "child" && wp && wp.t === "welcome" && wp.role === "parent", `${wk && wk.role} / ${wp && wp.role}`);
    ck.close();
    cp.close();
  }
  const removeKid = await call("DELETE", `/v1/families/${famK.familyId}/devices/${kid.data.deviceId}`, { token: famK.token });
  const kidAfter = await call("GET", `/v1/families/${famK.familyId}/devices`, { token: kid.data.token });
  check("家長移除孩子裝置 → 200；之後孩子裝置的 token 401（不是 403）", removeKid.status === 200 && kidAfter.status === 401, `${removeKid.status} ${kidAfter.status}`);
  const pAgain = await call("POST", "/v1/pair", { token: famK.token, body: { familyId: famK.familyId, role: "parent" } });
  check("家長照舊：明寫 role parent 也要得到碼（201、role parent）", pAgain.status === 201 && pAgain.data.role === "parent", JSON.stringify(pAgain.data));
}

// ---------- 正式設定：testNow 一律忽略 ----------
{
  const famT = await newFamily();
  const c = new Client(famT.familyId);
  const w0 = await c.hello(famT);
  const [k1] = w0.ledger.profiles.map((p) => p.id);
  await c.op("addTransaction", { profileId: k1, kind: "allowance", amount: 1000, operationId: "prod-allow-1" });
  c.close();
  const next = nextMonthStart();
  const t = new Client(famT.familyId);
  const w = await t.hello(famT, { testNow: next.iso });
  check("正式設定：hello 帶 testNow（下個月）被忽略——serverNow 是現在、沒有發下個月的獎勵",
    w && w.t === "welcome" && Math.abs(new Date(w.serverNow).getTime() - Date.now()) < 60_000 && !w.ledger.activities.some((a) => String(a.operationId).endsWith(`:${next.month}`)),
    JSON.stringify({ serverNow: w && w.serverNow }));
  const ack = await t.op("addTransaction", { profileId: k1, kind: "allowance", amount: 5, operationId: "prod-allow-2" });
  check("正式設定：ack 不帶本機量測用的 timing", ack && ack.ok && !("timing" in ack));
  t.send({ t: "test:evict" });
  const ack2 = await t.op("addTransaction", { profileId: k1, kind: "allowance", amount: 5, operationId: "prod-allow-3" });
  check("正式設定：test:evict 不理（沒有回 test:evicted）", ack2 && ack2.ok && !t.log.some((e) => e.data && e.data.t === "test:evicted"));
  // 其他只有 ALLOW_LOCAL=1 才有的掛鉤：送了也不回、不生效。每一則後面接一個 op，等到它的 ack 就表示前一則已經處理過了
  t.send({ t: "test:blob", bytes: 1024 * 1024 });
  const ack3 = await t.op("addTransaction", { profileId: k1, kind: "allowance", amount: 5, operationId: "prod-allow-4" });
  check("正式設定：test:blob 不理（沒有送出大訊息）", ack3 && ack3.ok && !t.log.some((e) => e.data && e.data.t === "test:blob") && t.log.every((e) => e.raw.length < 200_000),
    String(Math.max(...t.log.map((e) => e.raw.length))));
  t.send({ t: "test:stats" });
  const ack4 = await t.op("addTransaction", { profileId: k1, kind: "allowance", amount: 5, operationId: "prod-allow-5" });
  check("正式設定：test:stats 不理（沒有回 test:stats）", ack4 && ack4.ok && !t.log.some((e) => e.data && e.data.t === "test:stats"));
  t.send({ t: "test:opRate", fill: 1000, ageMs: 0 });
  t.send({ t: "test:opsToday", n: 999999 });
  t.send({ t: "test:failCommit" });
  t.send({ t: "test:revokeMe" });
  t.send({ t: "test:legacyDevices" });
  t.send({ t: "test:upgradeDevices", failAlter: true });
  t.send({ t: "test:devicesSchema" });
  const ack6 = await t.op("addTransaction", { profileId: k1, kind: "allowance", amount: 5, operationId: "prod-allow-7" });
  check("正式設定：test:opRate、test:opsToday、test:failCommit、test:revokeMe、test:legacyDevices、test:upgradeDevices、test:devicesSchema 不理（沒有回、沒被撤銷，下一個 op 照常存進去）",
    ack6 && ack6.ok === true && !t.closed && !t.log.some((e) => e.data && (e.data.t === "fatal" || ["test:opRate", "test:opsToday", "test:failCommit", "test:legacyDevices", "test:upgradeDevices", "test:devicesSchema"].includes(e.data.t))), JSON.stringify(ack6));
  const listT = await call("GET", `/v1/families/${famT.familyId}/devices`, { token: famT.token });
  check("正式設定：送過 test:legacyDevices 之後裝置清單照常、還帶 role（表沒有被改）", listT.status === 200 && listT.data.devices.every((d) => d.role === "parent"), JSON.stringify(listT.data));
  t.send({ t: "test:failDelete" });
  t.send({ t: "test:deleteDelay", ms: 5000 });
  const ack5 = await t.op("addTransaction", { profileId: k1, kind: "allowance", amount: 5, operationId: "prod-allow-6" });
  const t0 = Date.now();
  const delT = await call("DELETE", `/v1/families/${famT.familyId}`, { token: famT.token });
  const took = Date.now() - t0;
  check("正式設定：test:deleteDelay、test:failDelete 不理（沒有回、刪除沒有多等 5 秒、也沒有失敗）", ack5 && ack5.ok
    && !t.log.some((e) => e.data && ["test:deleteDelay", "test:failDelete"].includes(e.data.t)) && delT.status === 200 && took < 3000, `${delT.status} ${took}ms`);
  t.close();
  const testNowHeader = await call("POST", "/v1/families", { body: { ledger: testLedger() }, headers: { "X-Test-Now": "2030-01-01T00:00:00.000Z" } });
  check("正式設定：建家庭帶 X-Test-Now 照常建立（標頭被忽略）", testNowHeader.status === 201);
}

// ---------- 刪除 ----------
{
  const famD = await newFamily();
  const pair = await call("POST", "/v1/pair", { token: famD.token, body: { familyId: famD.familyId } });
  const wrong = await call("DELETE", `/v1/families/${famD.familyId}`, { token: randomHex(32) });
  check("刪除：token 不對 → 401", wrong.status === 401);
  const del = await call("DELETE", `/v1/families/${famD.familyId}`, { token: famD.token });
  check("刪除：200 deleted", del.status === 200 && del.data.deleted === true);
  const claimGone = await call("POST", "/v1/pair/claim", { body: { code: pair.data.code } });
  check("刪除家庭時它的配對碼一起刪", claimGone.status === 404);
}

// ---------- 路由 ----------
{
  const nf = await call("GET", "/v1/nothing");
  check("沒有的路徑 → 404 not_found、中文", nf.status === 404 && nf.data.error === "not_found" && /[一-鿿]/.test(nf.data.message));
  const notWs = await call("GET", `/v1/families/${fam.familyId}/ws`);
  check("ws 路徑沒有 Upgrade → 426", notWs.status === 426);
  const m = await call("PUT", "/v1/families");
  check("不支援的方法 → 405", m.status === 405);
}

// ---------- 速率限制（放最後） ----------
const ip = "203.0.113.77";
const statuses = [];
for (let i = 0; i < 21; i += 1) statuses.push((await call("POST", "/v1/pair/claim", { ip, body: { code: "000000" } })).status);
check("同一個 IP 一小時領 20 次之後第 21 次 → 429", statuses.slice(0, 20).every((s) => s === 404) && statuses[20] === 429, statuses.join(","));
const limited = await call("POST", "/v1/pair/claim", { ip, body: { code: "000000" } });
check("429 回中文 rate_limited、附 retryAfter 與 Retry-After", limited.status === 429 && limited.data.error === "rate_limited" && /[一-鿿]/.test(limited.data.message)
  && Number.isInteger(limited.data.retryAfter) && limited.headers.get("retry-after") === String(limited.data.retryAfter));
if (PERSIST) check("超過之後不再寫計數：21、22 次都被擋，D1 那一列停在 20（不是 22）", counterOf(`claim:${ip}`) === 20, String(counterOf(`claim:${ip}`)));
check("別的 IP 不受影響", (await call("POST", "/v1/pair/claim", { ip: "203.0.113.78", body: { code: "000000" } })).status === 404);
{
  const pairL = await call("POST", "/v1/pair", { token: fam.token, body: { familyId: fam.familyId } });
  check("超過次數後，正確的碼也 429（碼沒被消耗）", (await call("POST", "/v1/pair/claim", { ip, body: { code: pairL.data.code } })).status === 429);
  check("……換個 IP 還領得到", (await call("POST", "/v1/pair/claim", { ip: "203.0.113.79", body: { code: pairL.data.code } })).status === 200);
}
{
  // 要配對碼：每家每小時 20 次；token 錯的不算（驗過 token 才計數）
  const famP = await newFamily();
  const wrongs = [];
  for (let i = 0; i < 5; i += 1) wrongs.push((await call("POST", "/v1/pair", { token: randomHex(32), body: { familyId: famP.familyId } })).status);
  const pairs = [];
  for (let i = 0; i < 22; i += 1) pairs.push((await call("POST", "/v1/pair", { token: famP.token, body: { familyId: famP.familyId } })).status);
  check("要配對碼每家每小時 20 次：token 錯的 5 次不算；對的 20 次 201、第 21、22 次 429", wrongs.every((s) => s === 401) && pairs.slice(0, 20).every((s) => s === 201)
    && pairs[20] === 429 && pairs[21] === 429, `${wrongs} | ${pairs}`);
  if (PERSIST) check("要配對碼：超過之後不再寫計數（停在 20）", counterOf(`pair:${famP.familyId}`) === 20, String(counterOf(`pair:${famP.familyId}`)));
  check("要配對碼：別的家庭不受影響", (await call("POST", "/v1/pair", { token: fam.token, body: { familyId: fam.familyId } })).status === 201);
}
if (PERSIST) resetQuota();   // 下面一口氣建 20 個：先把今天的家庭名額歸零
const createStatuses = [];
for (let i = 0; i < 21; i += 1) createStatuses.push((await call("POST", "/v1/families", { ip: "203.0.113.90", body: { ledger: testLedger() } })).status);
check("建立家庭同一個 IP 一小時 20 次，第 21 次 → 429", createStatuses.slice(0, 20).every((s) => s === 201) && createStatuses[20] === 429, createStatuses.join(","));

const v6 = [];
for (let i = 0; i < 20; i += 1) v6.push((await call("POST", "/v1/pair/claim", { ip: `2001:db8:abcd:12::${(i + 1).toString(16)}`, body: { code: "000000" } })).status);
check("IPv6：同一段 /64 裡 20 個不同位址各領一次，都還沒到上限", v6.every((s) => s === 404), v6.join(","));
const v6same = await call("POST", "/v1/pair/claim", { ip: "2001:0DB8:ABCD:0012:ffff:1:2:3", body: { code: "000000" } });
check("IPv6：同一段 /64 換寫法 → 第 21 次 429", v6same.status === 429, `${v6same.status}`);
check("IPv6：隔壁那段 /64 不受影響", (await call("POST", "/v1/pair/claim", { ip: "2001:db8:abcd:13::1", body: { code: "000000" } })).status === 404);
const mapped = [];
for (let i = 0; i < 20; i += 1) mapped.push((await call("POST", "/v1/pair/claim", { ip: "::ffff:192.0.2.9", body: { code: "000000" } })).status);
const plain4 = await call("POST", "/v1/pair/claim", { ip: "192.0.2.9", body: { code: "000000" } });
check("IPv4 對應位址跟 IPv4 算同一份", mapped.every((s) => s === 404) && plain4.status === 429, `${plain4.status}`);

if (PERSIST) {
  setCounter("claim:global", 299);
  const g300 = await call("POST", "/v1/pair/claim", { body: { code: "000000" } });
  const g301 = await call("POST", "/v1/pair/claim", { body: { code: "000000" } });
  check("claim 全域：第 300 次照常、第 301 次 429 service_busy、訊息仍是「太忙」那句（不是家庭名額那句）", g300.status === 404 && g301.status === 429 && g301.data.error === "service_busy"
    && g301.data.message === "雲端記帳服務現在太忙，請稍後再試", `${g300.status} ${g301.status} ${g301.data && g301.data.message}`);
  // 批 4 驗收必修：全域滿了先唯讀查、直接 429，換多少個 IP 都一列不寫
  const claimRowsBefore = rateRows();
  const spread = [];
  for (let i = 1; i <= 30; i += 1) spread.push(await call("POST", "/v1/pair/claim", { ip: `198.18.4.${i}`, body: { code: "000000" } }));
  const spreadRows = d1Rows("SELECT count(*) AS n FROM rate_limits WHERE key LIKE 'claim:198.18.4.%'")[0].n;
  check("claim 全域滿了：換 30 個 IP 各打一次都 429 service_busy；這 30 個 IP 一列都沒寫、rate_limits 總列數不變、全域停在 300",
    spread.every((r) => r.status === 429 && r.data.error === "service_busy") && spreadRows === 0 && rateRows() === claimRowsBefore && counterOf("claim:global") === 300,
    `${[...new Set(spread.map((r) => r.status))]} rows ${spreadRows} total ${claimRowsBefore}→${rateRows()} global ${counterOf("claim:global")}`);
  const pairG = await call("POST", "/v1/pair", { token: fam.token, body: { familyId: fam.familyId } });
  check("claim 全域擋下時正確的碼也 429", (await call("POST", "/v1/pair/claim", { body: { code: pairG.data.code } })).status === 429);
  setCounter("claim:global", 0);
  check("……額度回來後那組碼還領得到", (await call("POST", "/v1/pair/claim", { body: { code: pairG.data.code } })).status === 200);
  resetQuota();
  setCounter("create:global", 199, DAY_MS);
  await call("GET", "/v1/nothing");
  const c200 = await newFamily();
  const c201 = await newFamily();
  check("建家庭全域（嘗試次數）：第 200 次照常、第 201 次 429 service_busy「太忙」、retryAfter ≤ 86400", c200.res.status === 201 && c201.res.status === 429 && c201.res.data.error === "service_busy"
    && c201.res.data.message === "雲端記帳服務現在太忙，請稍後再試" && c201.res.data.retryAfter > 0 && c201.res.data.retryAfter <= 86400, `${c200.res.status} ${c201.res.status}`);
  setCounter("create:global", 0, DAY_MS);

  // ---------- 家庭名額：累計 50、每天 20（台北日期） ----------
  resetQuota();
  setQuota(todayKey(), 19);
  const d20 = await newFamily();
  const d21 = await newFamily();
  check("家庭名額：今天第 20 個照常、第 21 個 429 service_busy「雲端記帳名額已滿，請聯絡作者」、retryAfter 到台北午夜（≤ 86400，也有 Retry-After）",
    d20.res.status === 201 && d21.res.status === 429 && d21.res.data.error === "service_busy" && d21.res.data.message === QUOTA_FULL
      && d21.res.data.retryAfter > 0 && d21.res.data.retryAfter <= 86400 && d21.res.headers.get("retry-after") === String(d21.res.data.retryAfter),
    `${d20.res.status} ${d21.res.status} ${JSON.stringify(d21.res.data)}`);
  check("家庭名額：今天的擋下時，累計那一格退回（total＝1、今天＝20）", quotaOf("total") === 1 && quotaOf(todayKey()) === 20, `${quotaOf("total")} ${quotaOf(todayKey())}`);
  resetQuota();
  setQuota("total", 49);
  const badOpen = await call("POST", "/v1/families", { body: { ledger: { profiles: [] } } });
  check("家庭名額：開啟失敗（帳本不對，400）退回名額——total 仍是 49、今天仍是 0", badOpen.status === 400 && quotaOf("total") === 49 && quotaOf(todayKey()) === 0,
    `${badOpen.status} ${quotaOf("total")} ${quotaOf(todayKey())}`);
  const t50 = await newFamily();
  const t51 = await newFamily();
  check("家庭名額：累計第 50 個照常、第 51 個 429 service_busy「名額已滿」、沒有 retryAfter",
    t50.res.status === 201 && t51.res.status === 429 && t51.res.data.error === "service_busy" && t51.res.data.message === QUOTA_FULL && !("retryAfter" in t51.res.data)
      && t51.res.headers.get("retry-after") === null, `${t50.res.status} ${t51.res.status} ${JSON.stringify(t51.res.data)}`);
  const delQ = await call("DELETE", `/v1/families/${t50.familyId}`, { token: t50.token });
  const afterDel = await newFamily();
  check("家庭名額：刪掉的家庭不退回名額（刪了之後 total 仍是 50，再開一個照樣 429）", delQ.status === 200 && quotaOf("total") === 50 && afterDel.res.status === 429,
    `${delQ.status} ${quotaOf("total")} ${afterDel.res.status}`);
  resetQuota();
  setQuota("day:2020-01-01", 5);
  const cleanup = await newFamily();
  check("家庭名額：前幾天的 day: 計數在下一次開啟時刪掉", cleanup.res.status === 201 && quotaOf("day:2020-01-01") === 0 && quotaOf("total") === 1 && quotaOf(todayKey()) === 1);
} else {
  console.log("SKIP 全域上限（沒給 PERSIST）");
}

finish();
