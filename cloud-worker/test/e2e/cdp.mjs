// 端對端與 selftest 共用的 Chrome DevTools Protocol 小工具（Node 22 以上內建 WebSocket，不需要套件）。
//   const browser = await launchChrome({ port, userDataDir, chrome })
//   const page = await browser.newPage({ width, height, mobile, userAgent })
//   await page.goto(url); await page.eval("1+1"); await page.screenshot(file)
// 下載一律拒絕（Browser.setDownloadBehavior deny）；Emulation.setFocusEmulationEnabled 讓 headless 的焦點行為跟有視窗時一樣。
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

class Connection {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
    this.ready = new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = reject;
    });
    this.ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} ${msg.error.data || ""}`));
        else resolve(msg.result);
        return;
      }
      for (const fn of this.listeners) fn(msg);
    };
  }
  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
    });
  }
  close() { try { this.ws.close(); } catch (e) {} }
}

class Page {
  constructor(conn, sessionId, targetId) {
    this.conn = conn;
    this.sessionId = sessionId;
    this.targetId = targetId;
    this.errors = [];
    this.console = [];
    this.framesSent = [];      // 這個分頁送出的 WebSocket 原文（E4 看同一個 opId 送了幾次）
    this.sockets = 0;          // 這個分頁開過幾條 WebSocket（E10：沒開雲端記帳時要是 0）
    this.socketTimes = [];     // 每條 WebSocket 開的時間（F1：握手卡住幾秒後換新的一條）
    conn.listeners.add((msg) => {
      if (msg.sessionId !== sessionId) return;
      if (msg.method === "Network.webSocketFrameSent") this.framesSent.push(String(msg.params.response.payloadData || "").slice(0, 300));
      if (msg.method === "Network.webSocketCreated") { this.sockets += 1; this.socketTimes.push(Date.now()); }
      if (msg.method === "Runtime.exceptionThrown") {
        const d = msg.params.exceptionDetails;
        this.errors.push((d.exception && d.exception.description) || d.text);
      }
      if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
        this.console.push(msg.params.args.map((a) => a.value ?? a.description ?? "").join(" "));
      }
    });
  }
  send(method, params) { return this.conn.send(method, params, this.sessionId); }
  async eval(expression, { awaitPromise = true } = {}) {
    const out = await this.send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true });
    if (out.exceptionDetails) {
      const d = out.exceptionDetails;
      throw new Error(`eval 失敗：${(d.exception && d.exception.description) || d.text}`);
    }
    return out.result.value;
  }
  async goto(url) {
    await this.send("Page.navigate", { url });
    await this.waitFor("document.readyState === 'complete'", 20000);
  }
  async waitFor(expression, timeoutMs = 10000, intervalMs = 50) {
    const start = Date.now();
    let last;
    while (Date.now() - start < timeoutMs) {
      try { last = await this.eval(`Boolean(${expression})`); if (last) return Date.now() - start; } catch (e) { last = e.message; }
      await sleep(intervalMs);
    }
    throw new Error(`等不到：${expression}（最後：${last}）`);
  }
  async screenshot(file) {
    const out = await this.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    writeFileSync(file, Buffer.from(out.data, "base64"));
  }
  async offline(flag) {
    await this.send("Network.emulateNetworkConditions", { offline: flag, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  }
}

export async function launchChrome({ port, userDataDir, chrome = CHROME, extraArgs = [] }) {
  const child = spawn(chrome, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
    "--disable-component-update", "--disable-sync", "--metrics-recording-only", "--password-store=basic", "--use-mock-keychain",
    `--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1", `--user-data-dir=${userDataDir}`, ...extraArgs, "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });
  child.stderr.on("data", () => {});
  let info = null;
  for (let i = 0; i < 100 && !info; i += 1) {
    try { info = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); } catch (e) { await sleep(100); }
  }
  if (!info) { child.kill(); throw new Error("Chrome 沒有起來"); }
  const conn = new Connection(info.webSocketDebuggerUrl);
  await conn.ready;
  await conn.send("Browser.setDownloadBehavior", { behavior: "deny" });
  return {
    child,
    conn,
    async newPage({ width = 1280, height = 800, mobile = false, userAgent, deviceScaleFactor = 1 } = {}) {
      const { targetId } = await conn.send("Target.createTarget", { url: "about:blank" });
      const { sessionId } = await conn.send("Target.attachToTarget", { targetId, flatten: true });
      const page = new Page(conn, sessionId, targetId);
      await page.send("Page.enable");
      await page.send("Runtime.enable");
      await page.send("Network.enable");
      await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
      await page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor, mobile });
      if (userAgent) await page.send("Emulation.setUserAgentOverride", { userAgent });
      return page;
    },
    async close() {
      try { await conn.send("Browser.close"); } catch (e) {}
      conn.close();
      await sleep(300);
      try { child.kill(); } catch (e) {}
    },
  };
}

export const IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
export { sleep };
