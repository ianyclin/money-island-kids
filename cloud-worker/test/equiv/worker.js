// D8：在 workerd 裡跑 cases.mjs（wrangler dev -c test/equiv/wrangler.toml），回傳 cases 的輸出字串。
import * as L from "../../../docs/js/ledger-ops.js";
import * as U from "../../../docs/js/util.js";
import { runCases } from "./cases.mjs";
import base from "./base.json";

export default {
  fetch() {
    return new Response(runCases(L, U, JSON.stringify(base)), { headers: { "Content-Type": "application/json; charset=utf-8" } });
  },
};
