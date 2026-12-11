// 端對端用的 TCP 黑洞代理（雲端記帳 F1）：瀏覽器 → 這裡 → 本機 wrangler。
//   pass       照常轉送（兩個方向）
//   blackhole  模擬「Wi‑Fi 連著卻上不了網」：navigator.onLine 照樣是 true、瀏覽器不會收到 close。
//              新連線：照樣接受 TCP，但什麼都不轉（不連上游、收到的資料丟掉、不關連線）——WebSocket 握手永遠等不到 101。
//              既有連線：瀏覽器送上去的照樣轉給上游（op 到得了雲端、雲端會套用），上游回來的全部丟掉（ack、state 回不來）。
// 一條連線只要丟過任何一個位元組就永遠黑下去（之後恢復也不再轉：中間缺了一段，WebSocket 的框已經對不上了），而且不主動關。
// 恢復（pass）之後只有新的連線會通。
// 用法：const proxy = await startBlackhole({ port, target: { host, port } }); proxy.mode = "blackhole"; …; await proxy.close();
import net from "node:net";

export async function startBlackhole({ port, target }) {
  const conns = new Set();
  const proxy = {
    mode: "pass",
    accepted: 0,        // 接受過幾條 TCP 連線
    hung: 0,            // 其中幾條是在黑洞時接的（一直掛著）
    dropped: 0,         // 丟掉的位元組數
    url: `http://127.0.0.1:${port}`,
    async close() {
      for (const item of conns) { try { item.client.destroy(); } catch (e) {} try { if (item.upstream) item.upstream.destroy(); } catch (e) {} }
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
  const server = net.createServer((client) => {
    proxy.accepted += 1;
    const item = { client, upstream: null, dark: false };
    conns.add(item);
    client.on("error", () => {});
    client.on("close", () => { conns.delete(item); if (item.upstream) item.upstream.destroy(); });
    if (proxy.mode === "blackhole") {
      // 接受、不轉、不關
      proxy.hung += 1;
      item.dark = true;
      client.on("data", (chunk) => { proxy.dropped += chunk.length; });
      return;
    }
    const upstream = net.connect(target.port, target.host);
    item.upstream = upstream;
    upstream.on("error", () => {});
    client.on("data", (chunk) => {
      // 瀏覽器 → 上游：黑洞時照樣轉（雲端收得到 op），但這條連線之後回來的都丟
      if (proxy.mode === "blackhole") item.dark = true;
      upstream.write(chunk);
    });
    upstream.on("data", (chunk) => {
      if (proxy.mode === "blackhole") item.dark = true;
      if (item.dark) { proxy.dropped += chunk.length; return; }
      client.write(chunk);
    });
    client.on("end", () => { try { upstream.end(); } catch (e) {} });
    upstream.on("end", () => { if (!item.dark) { try { client.end(); } catch (e) {} } });
    upstream.on("close", () => { if (!item.dark) { try { client.destroy(); } catch (e) {} } });
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
  return proxy;
}
