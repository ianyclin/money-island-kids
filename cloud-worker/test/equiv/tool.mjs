// D8 的 Node 端工具：
//   node test/equiv/tool.mjs node <輸出檔>                 在 Node 跑 cases，寫出結果
//   node test/equiv/tool.mjs serve <埠>                    開一支只綁 127.0.0.1 的靜態伺服器（根目錄＝倉庫根），給 Chrome 讀 equiv.html
//   node test/equiv/tool.mjs chrome <dump-dom 檔> <輸出檔>  從 Chrome 的 --dump-dom 取出結果
//   node test/equiv/tool.mjs compare <檔>...               比對逐字相同，印每個的 sha256 與 bytes
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, createReadStream, existsSync, statSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../../..");
const [mode, ...args] = process.argv.slice(2);

if (mode === "node") {
  const L = await import("../../../docs/js/ledger-ops.js");
  const U = await import("../../../docs/js/util.js");
  const { runCases } = await import("./cases.mjs");
  const text = JSON.stringify(JSON.parse(readFileSync(path.join(HERE, "base.json"), "utf8")));
  writeFileSync(args[0], runCases(L, U, text));
} else if (mode === "serve") {
  const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".json": "application/json; charset=utf-8" };
  http.createServer((req, res) => {
    const file = path.resolve(REPO, `.${decodeURIComponent(new URL(req.url, "http://x").pathname)}`);
    if (!file.startsWith(REPO + path.sep) || !existsSync(file) || !statSync(file).isFile()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "Content-Type": types[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-store" });
    createReadStream(file).pipe(res);
  }).listen(Number(args[0]), "127.0.0.1");
} else if (mode === "chrome") {
  const html = readFileSync(args[0], "utf8");
  const match = /<pre id="out">([0-9a-f]{64}) (\d+)\n([A-Za-z0-9+/=]+)<\/pre>/.exec(html);
  if (!match) { console.error("chrome 沒有跑出結果：", html.slice(0, 500)); process.exit(2); }
  const bytes = Buffer.from(match[3], "base64");
  if (bytes.length !== Number(match[2]) || createHash("sha256").update(bytes).digest("hex") !== match[1]) { console.error("chrome 結果自我檢查不符"); process.exit(2); }
  writeFileSync(args[1], bytes);
} else if (mode === "compare") {
  const texts = args.map((file) => readFileSync(file));
  for (let i = 0; i < args.length; i += 1) console.log(`${createHash("sha256").update(texts[i]).digest("hex")} ${texts[i].length} ${path.basename(args[i])}`);
  const same = texts.every((t) => t.equals(texts[0]));
  const parsed = JSON.parse(texts[0].toString("utf8"));
  console.log(`taipeiDate(2026-12-31T16:30Z)=${parsed.taipeiDate} taipeiMonth=${parsed.taipeiMonth} 前一刻=${parsed.taipeiDateBefore} money=${parsed.money} signedMoney=${parsed.signedMoney} 組數=${parsed.results.length} 錯誤組=${parsed.results.filter((r) => r.error).length}`);
  console.log(same ? "SAME 逐字相同" : "DIFF 不同");
  process.exit(same && parsed.taipeiDate === "2027-01-01" ? 0 : 1);
} else {
  console.error("用法見檔頭");
  process.exit(2);
}
