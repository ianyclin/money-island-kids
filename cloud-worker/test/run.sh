#!/bin/bash
# 雲端記帳 Worker 的本機測試，一鍵跑完（不需要 Cloudflare 帳號、不需要 wrangler login）：
#   1. 單元：node test/unit.test.mjs（core.js 的頭像規則、錯誤分類、裝置欄位）
#   2. prod：正式設定（沒有 ALLOW_LOCAL、--var OPEN_CODE_HASH 設一組中文開通碼）跑 HTTP API 全部（開通碼、配對、速率限制、CORS），並驗 testNow 被忽略、本機 origin 被擋
#   2b. closed：正式設定、沒設 OPEN_CODE_HASH：開家庭一律 503「雲端記帳還沒開放」
#   3. dev：--var ALLOW_LOCAL:1 跑 WebSocket／DO 測試（D1–D12、D14、撤銷…）與本機 origin 放行
#   4. restart：同一個資料夾重開 wrangler，驗帳本從 SQLite 讀回、已刪的家庭仍然 gone
# 用法：bash test/run.sh [工作資料夾]   （工作資料夾放本機 D1／DO 與記錄檔，每次用新的；沒給就 mktemp）
# wrangler 版本固定 4.172.1。埠在 30000–39999 隨機挑（PORT_BASE=20000 就改成 20000–29999）。
set -u
PORT_BASE="${PORT_BASE:-30000}"
WRANGLER="wrangler@4.172.1"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
WORK="${1:-$(mktemp -d)}"
mkdir -p "$WORK"
export WRANGLER_SEND_METRICS=false WRANGLER_LOG_PATH="$WORK/wrangler.log"

kill_tree() {   # wrangler dev 底下還有 workerd：整棵樹一起收掉
  local pid="$1" child
  for child in $(pgrep -P "$pid" 2>/dev/null); do kill_tree "$child"; done
  kill "$pid" 2>/dev/null
}

# 開通碼：prod 用這一組（含中文，順便驗 encodeURIComponent 與 README 那行 shasum），雜湊照 README 的指令算、用 --var 當 secret 傳進去。
# dev（ALLOW_LOCAL=1）不設，走 index.js 的本機測試碼；closed 是正式設定又沒設 secret，開家庭要 503
PROD_OPEN_CODE='測試開通碼-prod'
OPEN_CODE_HASH="$(printf %s "$PROD_OPEN_CODE" | shasum -a 256 | cut -c1-64)"

DEV=""
start_dev() {   # $1 = 模式（prod／dev／closed） $2 = persist 資料夾；設 PORT、DEV
  local mode="$1" persist="$2" iport extra=()
  PORT=$((PORT_BASE + RANDOM % 5000)); iport=$((PORT_BASE + 5000 + RANDOM % 4999))
  [ "$mode" = "dev" ] && extra=(--var ALLOW_LOCAL:1)
  [ "$mode" = "prod" ] && extra=(--var "OPEN_CODE_HASH:$OPEN_CODE_HASH")
  (cd "$HERE" && exec npx --yes "$WRANGLER" dev --local --persist-to "$persist" --port "$PORT" --inspector-port "$iport" --ip 127.0.0.1 ${extra[@]+"${extra[@]}"}) >> "$WORK/dev-$mode.txt" 2>&1 &
  DEV=$!
  for _ in $(seq 1 120); do
    curl -s -o /dev/null "http://127.0.0.1:$PORT/v1/nothing" && return 0
    sleep 0.5
  done
  echo "wrangler dev 沒有起來（$mode）"; tail -20 "$WORK/dev-$mode.txt"; return 1
}
stop_dev() { [ -n "$DEV" ] && { kill_tree "$DEV"; wait "$DEV" 2>/dev/null; DEV=""; }; }
trap stop_dev EXIT

schema() {   # $1 = persist 資料夾
  (cd "$HERE" && npx --yes "$WRANGLER" d1 execute money-island-cloud --local --persist-to "$1" --file=./schema.sql > "$WORK/schema.txt" 2>&1) \
    || { echo "schema failed"; cat "$WORK/schema.txt"; return 3; }
}

node "$HERE/test/unit.test.mjs" > "$WORK/unit.txt" 2>&1; EC0=$?
tail -1 "$WORK/unit.txt"; echo "unit exit=$EC0"

P1="$WORK/prod"; mkdir -p "$P1"; schema "$P1" || exit 3
start_dev prod "$P1" || exit 4
BASE="http://127.0.0.1:$PORT" PERSIST="$P1" MODE=prod OPEN_CODE="$PROD_OPEN_CODE" node "$HERE/test/api.test.mjs" > "$WORK/api-prod.txt" 2>&1; EC1=$?
stop_dev
tail -1 "$WORK/api-prod.txt"; echo "api prod exit=$EC1"

P0="$WORK/closed"; mkdir -p "$P0"; schema "$P0" || exit 3
start_dev closed "$P0" || exit 4
BASE="http://127.0.0.1:$PORT" PERSIST="$P0" MODE=closed OPEN_CODE="$PROD_OPEN_CODE" node "$HERE/test/api.test.mjs" > "$WORK/api-closed.txt" 2>&1; EC5=$?
stop_dev
tail -1 "$WORK/api-closed.txt"; echo "api closed exit=$EC5"

P2="$WORK/dev"; mkdir -p "$P2"; schema "$P2" || exit 3
start_dev dev "$P2" || exit 4
BASE="http://127.0.0.1:$PORT" PERSIST="$P2" MODE=dev node "$HERE/test/api.test.mjs" > "$WORK/api-dev.txt" 2>&1; EC2=$?
tail -1 "$WORK/api-dev.txt"; echo "api dev exit=$EC2"
BASE="http://127.0.0.1:$PORT" PERSIST="$P2" STATE_FILE="$WORK/state.json" node "$HERE/test/ws.test.mjs" > "$WORK/ws.txt" 2>&1; EC3=$?
tail -1 "$WORK/ws.txt"; echo "ws exit=$EC3"
stop_dev

start_dev dev "$P2" || exit 4
BASE="http://127.0.0.1:$PORT" STATE_FILE="$WORK/state.json" node "$HERE/test/restart.test.mjs" > "$WORK/restart.txt" 2>&1; EC4=$?
stop_dev
tail -1 "$WORK/restart.txt"; echo "restart exit=$EC4"

grep -h "^FAIL" "$WORK"/unit.txt "$WORK"/api-*.txt "$WORK"/ws.txt "$WORK"/restart.txt
echo "work=$WORK unit=$EC0 prod=$EC1 closed=$EC5 dev=$EC2 ws=$EC3 restart=$EC4"
[ $EC0 -eq 0 ] && [ $EC1 -eq 0 ] && [ $EC5 -eq 0 ] && [ $EC2 -eq 0 ] && [ $EC3 -eq 0 ] && [ $EC4 -eq 0 ]
