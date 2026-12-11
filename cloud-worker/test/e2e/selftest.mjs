// 跑 docs/dev/selftest.html（headless Chrome，焦點模擬開著），印 PASS／FAIL 總數與每一條 FAIL。
// 用法：node selftest.mjs <docs 伺服器的網址，例如 http://127.0.0.1:4xxxx> <Chrome 使用者資料夾> [Chrome 除錯埠]
// 全過 exit 0；有 FAIL 或跑不完 exit 1。
import { launchChrome } from "./cdp.mjs";

const [base, userDataDir, portArg] = process.argv.slice(2);
const port = Number(portArg) || (Number(process.env.PORT_BASE) || 40000) + Math.floor(Math.random() * 10000);
const browser = await launchChrome({ port, userDataDir });
let code = 1;
try {
  const page = await browser.newPage({ width: 1280, height: 800 });
  await page.goto(`${base}/dev/selftest.html`);
  await page.waitFor("/^(PASS|FAIL)：/.test(document.title)", 240000, 200);
  const out = await page.eval(`(() => {
    const items = [...document.querySelectorAll("#results li")];
    return { title: document.title, summary: (items.find((li) => li.classList.contains("summary")) || {}).textContent || "",
      fails: items.filter((li) => li.classList.contains("fail") && !li.classList.contains("summary")).map((li) => li.textContent) };
  })()`);
  console.log(out.summary);
  for (const line of out.fails) console.log(`FAIL ${line}`);
  if (page.errors.length) console.log(`頁面錯誤 ${page.errors.length}：${page.errors.slice(0, 5).join(" | ")}`);
  code = out.title.startsWith("PASS") ? 0 : 1;
} catch (error) {
  console.log(`跑不完：${error.message}`);
} finally {
  await browser.close();
}
process.exit(code);
