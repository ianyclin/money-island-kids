// core.js 的單元測試（Node 直接跑，不用 wrangler）：node test/unit.test.mjs
import { check, finish, fitLedger, initialBytes, storedBytes, testLedger } from "./lib.mjs";
import {
  DEVICE_OP_TYPES, MAX_LEDGER_BYTES, TEXT, avatarOk, computeOp, prepareInitialLedger, stripDeviceFieldsInPlace, utf8Over,
} from "../src/core.js";
import { OP_TYPES, stripDeviceFields } from "../../docs/js/ledger-ops.js";

const ctx = () => { let n = 0; return { now: "2025-03-14T01:02:03.004Z", newId: () => `unit-id-${String((n += 1)).padStart(4, "0")}` }; };
const BACKUP = { id: "bk-1", reason: "測試", createdAt: "2025-01-01T00:00:00.000Z" };

// 頭像
for (const [value, ok] of [["🐯", true], ["🙂", true], ["👨‍👩‍👧", true], ["data:image/jpeg;base64,AAAA", true], ["data:image/webp;base64,AAAA", true],
  ["data:image/gif;base64,AAAA", false], ["data:image/jpeg;base64,AA AA", false], ["https://x.example/a.png", false], ["/api/profile-photo?profileId=1", false],
  ["小", false], ["A", false], ["", false], [null, false], ["🐯<script>", false], ["data:image/png;base64," + "A".repeat(199978), true],
  ["data:image/png;base64," + "A".repeat(199979), false]]) {
  check(`avatarOk(${String(value).slice(0, 30)}${value && value.length > 30 ? `…(${value.length})` : ""}) = ${ok}`, avatarOk(value) === ok);
}

// 裝置可以送的 op
check("裝置可以送的 op＝OP_TYPES 去掉 monthlyRewards", [...DEVICE_OP_TYPES].sort().join() === OP_TYPES.filter((t) => t !== "monthlyRewards").sort().join());

// 裝置欄位
{
  const l = testLedger();
  l.meta.rev = 9; l.meta.lastFileBackupAt = "2025-01-01T00:00:00.000Z"; l.latestBackup = BACKUP; l.backupHealth = { status: "ok" };
  check("stripDeviceFieldsInPlace 跟 ledger-ops.js stripDeviceFields 結果相同", JSON.stringify(stripDeviceFieldsInPlace(structuredClone(l))) === JSON.stringify(stripDeviceFields(l)));
}

// computeOp
{
  const l = stripDeviceFieldsInPlace(testLedger());
  const pid = l.profiles[0].id;
  const okOut = computeOp(l, { type: "addTransaction", input: { profileId: pid, kind: "allowance", amount: 100, operationId: "unit-allow-1" } }, ctx());
  check("computeOp 成功：changed、text＝ledger 的 JSON、不帶 meta.updatedAt", okOut.ok && okOut.changed && okOut.text === JSON.stringify(okOut.ledger) && !("updatedAt" in okOut.ledger.meta));
  check("computeOp 不動傳進去的帳本", l.activities.length + 1 === okOut.ledger.activities.length);
  const same = computeOp(okOut.ledger, { type: "addTransaction", input: { profileId: pid, kind: "allowance", amount: 100, operationId: "unit-allow-1" } }, ctx());
  check("computeOp 沒改到：changed false", same.ok && same.changed === false);
  const biz = computeOp(l, { type: "addTransaction", input: { profileId: pid, kind: "spend", amount: 999 } }, ctx());
  check("computeOp 業務錯誤：原文中文", biz.ok === false && biz.error === "可花零用錢不夠喔");
  const typeErr = computeOp(l, { type: "applyQuotes", input: { profileId: pid, quotes: 5 } }, ctx());
  check("computeOp TypeError：固定「送出的資料格式不對」", typeErr.ok === false && typeErr.error === TEXT.badInput, JSON.stringify(typeErr));
  check("computeOp 裝置送 monthlyRewards：拒", computeOp(l, { type: "monthlyRewards", input: { month: "2030-01" } }, ctx()).error === TEXT.rewardsBySystem);
  check("computeOp system 可以發 monthlyRewards", computeOp(l, { type: "monthlyRewards", input: {} }, ctx(), { system: true }).ok === true);
  check("computeOp 不認得的 type", computeOp(l, { type: "nope" }, ctx()).error === TEXT.badType);
  check("computeOp input 不是物件", computeOp(l, { type: "addTransaction", input: [1] }, ctx()).error === TEXT.badInput);
  const rep = computeOp(l, { type: "replaceLedger", input: { ledger: { ...testLedger(), latestBackup: BACKUP } } }, ctx());
  check("computeOp replaceLedger：成功且不帶裝置欄位", rep.ok && rep.changed && !("latestBackup" in rep.ledger) && !("selectedProfileId" in rep.ledger.meta) && !("updatedAt" in rep.ledger.meta));
}

// 大小
check("utf8Over：ASCII 剛好上限不算超過", utf8Over("a".repeat(100), 100) === false && utf8Over("a".repeat(101), 100) === true);
check("utf8Over：中文一字 3 bytes", utf8Over("字".repeat(34), 100) === true && utf8Over("字".repeat(33), 100) === false);
check("帳本上限是 6,000,000 bytes", MAX_LEDGER_BYTES === 6_000_000);
{
  // 上限邊上：剛好 6,000,000 bytes 收、多 1 byte 拒（帳本先在 Node 精算到剛好的大小）
  const base = stripDeviceFieldsInPlace(testLedger());
  const measure = (ledger) => storedBytes(base, ledger);
  const at = computeOp(base, { type: "replaceLedger", input: { ledger: fitLedger(base, 6_000_000, measure) } }, ctx());
  const over = computeOp(base, { type: "replaceLedger", input: { ledger: fitLedger(base, 6_000_001, measure) } }, ctx());
  check("computeOp：帳本剛好 6,000,000 bytes 收、6,000,001 bytes 回帳本太大",
    at.ok && Buffer.byteLength(at.text) === 6_000_000 && over.ok === false && over.error === TEXT.tooLarge, `${at.ok && Buffer.byteLength(at.text)} ${JSON.stringify(over).slice(0, 80)}`);
  const initAt = prepareInitialLedger(fitLedger(testLedger(), 6_000_000, initialBytes));
  const initOver = prepareInitialLedger(fitLedger(testLedger(), 6_000_001, initialBytes));
  check("prepareInitialLedger：6,000,000 bytes 收、6,000,001 bytes 回 413 too_large",
    initAt.ok && Buffer.byteLength(initAt.text) === 6_000_000 && initOver.ok === false && initOver.status === 413 && initOver.code === "too_large");
}

// prepareInitialLedger
{
  const raw = testLedger();
  raw.latestBackup = BACKUP;
  const p = prepareInitialLedger(raw);
  check("開啟：normalize 後拿掉裝置欄位", p.ok && !("latestBackup" in p.ledger) && !("backupHealth" in p.ledger) && !("selectedProfileId" in p.ledger.meta) && p.text === JSON.stringify(p.ledger));
  const bad = prepareInitialLedger({ profiles: [] });
  check("開啟：缺欄位回 normalize 的中文", !bad.ok && bad.status === 400 && bad.message === "備份檔內容不正確：家庭資料格式錯誤");
  const av = testLedger(); av.profiles[0].avatar = "https://x.example/a.png";
  check("開啟：頭像不合格 400", prepareInitialLedger(av).message === TEXT.avatar);
}
finish();
