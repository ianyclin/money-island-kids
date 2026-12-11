// D15 量測用的帳本：真實備份（路徑由 REAL 環境變數給，只讀、不進倉庫）＋兩份合成帳本（約 1 MB、約 2 MB）。
// 合成照 design.md 7.1 D15：5 位小朋友各一張約 60 KB 的照片頭像，加幾千筆紀錄。
import { readFileSync } from "node:fs";
import { inflateLedger, testLedger } from "./lib.mjs";

export function benchLedgers() {
  const list = [];
  if (process.env.REAL) {
    const raw = JSON.parse(readFileSync(process.env.REAL, "utf8"));
    // 可攜備份是信封（format＝money-island-portable-backup），帳本在 state；名字一律不印
    list.push({ name: "真實備份（2026-12-09）", ledger: raw.state && raw.format ? raw.state : raw });
  }
  const five = testLedger(["阿甲", "阿乙", "阿丙", "阿丁", "阿戊"]);
  list.push({ name: "合成約 1 MB", ledger: inflateLedger(five, { activities: 2100, noteChars: 80, avatarChars: 60000 }) });
  list.push({ name: "合成約 2 MB", ledger: inflateLedger(five, { activities: 5000, noteChars: 80, avatarChars: 60000 }) });
  return list;
}

export function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  return { mean, max: sorted[sorted.length - 1], p50: sorted[Math.floor(sorted.length / 2)] };
}

export const fmt = (s) => `平均 ${s.mean.toFixed(2)} ms／中位 ${s.p50.toFixed(2)}／最大 ${s.max.toFixed(2)}`;
