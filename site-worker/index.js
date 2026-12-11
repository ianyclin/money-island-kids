// 小小理財島 app 網站：只把「目錄」網址（結尾是 /）對到該目錄的 index.html，其餘照靜態檔原樣回。
// 搭配 wrangler.toml 的 html_handling = "none"：/index.html 與 / 都直接回 200，不轉址
// （sw.js 把 ./ 與 ./index.html 都放進離線快取；快取到轉址的話，iOS Safari 會拒絕開頁）。
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.endsWith("/")) {
      url.pathname += "index.html";
      return env.ASSETS.fetch(new Request(url, request));
    }
    return env.ASSETS.fetch(request);
  },
};
