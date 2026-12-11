// 重開 wrangler（同一個 --persist-to）之後再檢查：DO 是從 SQLite 讀回來的，不是記憶體裡的那份。
//   STATE_FILE＝ws.test.mjs 寫下的檔。D14 的「重啟之後」那一半，也順便量第一次 hello（冷啟動＋讀列＋解析）的往返時間。
import { readFileSync } from "node:fs";
import { Client, check, finish } from "./lib.mjs";

const saved = JSON.parse(readFileSync(process.env.STATE_FILE, "utf8"));

const t0 = performance.now();
const live = new Client(saved.live.familyId);
const w = await live.hello(saved.live);
const coldMs = performance.now() - t0;
check("重啟後：還在的家庭 hello → welcome，rev 跟重啟前一樣", w && w.t === "welcome" && w.rev === saved.live.rev, JSON.stringify(w).slice(0, 160));
const raw = live.log.find((e) => e.data && e.data.t === "welcome").raw;
check("重啟後：帳本跟重啟前最後收到的逐字相同（從 SQLite 讀回）", raw.replace(/^.*?"ledger":/, "").slice(0, -1) === saved.live.ledger);
console.log(`INFO 重啟後第一次 hello 往返 ${coldMs.toFixed(1)} ms（含 workerd 建 DO、讀列、解析、獎勵檢查）`);
live.close();

const gone = new Client(saved.deleted.familyId);
const r = await gone.hello(saved.deleted);
check("D14 重啟後：已刪除的家庭 hello → fatal gone", r && r.t === "fatal" && r.code === "gone", JSON.stringify(r));
if (saved.deletedMidway) {
  const midway = new Client(saved.deletedMidway.familyId);
  const m = await midway.hello(saved.deletedMidway);
  check("重啟後：刪除到一半有 op 進來的那個家庭 → 仍然 fatal gone（SQLite 裡沒有被寫回東西）", m && m.t === "fatal" && m.code === "gone", JSON.stringify(m));
}
finish();
