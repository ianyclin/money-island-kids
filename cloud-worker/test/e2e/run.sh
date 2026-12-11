#!/bin/bash
# 雲端記帳批 3 的本機測試：selftest（docs/dev/selftest.html）＋兩台端對端（design.md 7.3）。不需要登入 Cloudflare。
#   1. 新的工作資料夾：wrangler 本機 D1／DO（--persist-to）、Chrome 使用者資料夾、截圖、記錄
#   2. 套 schema.sql，起 wrangler dev（--var ALLOW_LOCAL:1；開通碼用 src/index.js 的本機測試碼 island-local-test）
#   3. 起 docs 的靜態伺服器（server.py，request_queue_size=128）
#   4. 跑 selftest.mjs、e2e.mjs
#   5. 收掉 wrangler（含 workerd 整棵行程樹）、伺服器；Chrome 由腳本自己關
# 用法：bash test/e2e/run.sh [工作資料夾]   需要 Google Chrome（別的位置用 CHROME=<路徑>）、Python 3、Node 22 以上。
# 埠在 40000–49999 隨機挑（PORT_BASE=20000 就改成 20000–29999）。最後一行 `selftest=<exit> e2e=<exit>`，兩個都是 0 就是全過。
set -u
WRANGLER="wrangler@4.172.1"
HERE="$(cd "$(dirname "$0")" && pwd)"
WORKER_DIR="$(cd "$HERE/../.." && pwd)"
DOCS_DIR="$(cd "$WORKER_DIR/../docs" && pwd)"
WORK="${1:-$(mktemp -d)}"
mkdir -p "$WORK"
export WRANGLER_SEND_METRICS=false WRANGLER_LOG_PATH="$WORK/wrangler.log"

kill_tree() { local pid="$1" child; for child in $(pgrep -P "$pid" 2>/dev/null); do kill_tree "$child"; done; kill "$pid" 2>/dev/null; }
DEV=""; SRV=""
cleanup() { [ -n "$DEV" ] && { kill_tree "$DEV"; wait "$DEV" 2>/dev/null; }; [ -n "$SRV" ] && { kill "$SRV" 2>/dev/null; wait "$SRV" 2>/dev/null; }; }
trap cleanup EXIT

PERSIST="$WORK/wrangler-state"; mkdir -p "$PERSIST"
(cd "$WORKER_DIR" && npx --yes "$WRANGLER" d1 execute money-island-cloud --local --persist-to "$PERSIST" --file=./schema.sql > "$WORK/schema.txt" 2>&1) \
  || { echo "schema failed"; tail -20 "$WORK/schema.txt"; exit 3; }

PORT_BASE="${PORT_BASE:-40000}"; export PORT_BASE   # 埠段起點（預設 40000：wrangler +0–4999、inspector +5000–7499、docs +7500–9999；Chrome、代理由 node 在 +0–9999 挑）
WPORT=$((PORT_BASE + RANDOM % 5000)); IPORT=$((PORT_BASE + 5000 + RANDOM % 2500)); SPORT=$((PORT_BASE + 7500 + RANDOM % 2500))
(cd "$WORKER_DIR" && exec npx --yes "$WRANGLER" dev --local --persist-to "$PERSIST" --port "$WPORT" --inspector-port "$IPORT" --ip 127.0.0.1 --var ALLOW_LOCAL:1) > "$WORK/dev.txt" 2>&1 &
DEV=$!
python3 "$HERE/server.py" "$SPORT" "$DOCS_DIR" > "$WORK/server.txt" 2>&1 &
SRV=$!
for _ in $(seq 1 120); do curl -s -o /dev/null "http://127.0.0.1:$WPORT/v1/nothing" && break; sleep 0.5; done
curl -s -o /dev/null "http://127.0.0.1:$WPORT/v1/nothing" || { echo "wrangler dev 沒有起來"; tail -20 "$WORK/dev.txt"; exit 4; }
curl -s -o /dev/null "http://127.0.0.1:$SPORT/index.html" || { echo "docs 伺服器沒有起來"; exit 4; }

node "$HERE/selftest.mjs" "http://127.0.0.1:$SPORT" "$WORK/chrome-selftest" > "$WORK/selftest.txt" 2>&1; EC1=$?
cat "$WORK/selftest.txt"
DOCS="http://127.0.0.1:$SPORT" WORKER="http://127.0.0.1:$WPORT" OUT="$WORK" node "$HERE/e2e.mjs" > "$WORK/e2e.txt" 2>&1; EC2=$?
cat "$WORK/e2e.txt"
echo "work=$WORK selftest=$EC1 e2e=$EC2"
[ $EC1 -eq 0 ] && [ $EC2 -eq 0 ]
