// 重開 wrangler（同一個 --persist-to）之後再檢查：DO 是從 SQLite 讀回來的，不是記憶體裡的那份。
//   STATE_FILE＝ws.test.mjs 寫下的檔。D14 的「重啟之後」那一半，也順便量第一次 hello（冷啟動＋讀列＋解析）的往返時間。
import { readFileSync } from "node:fs";
import { Client, call, check, finish } from "./lib.mjs";
import { TEXT } from "../src/core.js";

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

// 已部署的家庭就地升級（ws.test.mjs 把 devices 表改回沒有 role 的樣子）：重開後 constructor 補上 role 欄，舊裝置都是家長裝置
if (saved.legacy) {
  const lg = saved.legacy;
  const L = new Client(lg.familyId);
  const wl = await L.hello(lg);
  check("舊表升級：重開後舊裝置 hello → welcome、role parent", wl && wl.t === "welcome" && wl.role === "parent", JSON.stringify(wl).slice(0, 200));
  const schema = await L.hook({ t: "test:devicesSchema" });
  check("舊表升級：devices 表補上 role 欄（DEFAULT 'parent'）", schema && /role TEXT NOT NULL DEFAULT 'parent'/.test(schema.sql || ""), JSON.stringify(schema));
  L.close();
  const list = await call("GET", `/v1/families/${lg.familyId}/devices`, { token: lg.token });
  check("舊表升級：裝置清單兩台舊裝置都是 role parent", list.status === 200 && list.data.devices.length === 2 && list.data.devices.every((d) => d.role === "parent"), JSON.stringify(list.data));
  const pairP = await call("POST", "/v1/pair", { token: lg.second.token, body: { familyId: lg.familyId } });
  check("舊表升級：舊裝置（第二台）照樣要得到家長配對碼", pairP.status === 201 && pairP.data.role === "parent", JSON.stringify(pairP.data));
  const pairC = await call("POST", "/v1/pair", { token: lg.token, body: { familyId: lg.familyId, role: "child" } });
  const kid = await call("POST", "/v1/pair/claim", { body: { code: pairC.data.code, label: "升級後的孩子平板" } });
  const K = new Client(lg.familyId);
  const wk = await K.hello({ deviceId: kid.data.deviceId, token: kid.data.token });
  const ack = await K.op("addTransaction", { profileId: wk && wk.ledger ? wk.ledger.profiles[0].id : "x", kind: "allowance", amount: 10, operationId: "legacy-kid-try" });
  check("舊表升級：升級後的家庭加得進孩子裝置（welcome role child）、記零用錢被擋", kid.status === 200 && kid.data.role === "child" && wk && wk.role === "child" && ack && ack.ok === false && ack.error === TEXT.childDevice, `${kid.status} ${wk && wk.role} ${JSON.stringify(ack)}`);
  K.close();
}
finish();
