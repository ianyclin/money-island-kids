#!/bin/bash
# D8 跨執行環境等價：同一份 base.json＋固定 ctx，在 Node、workerd（wrangler dev）、Chrome（headless）各跑一次 cases.mjs，三個結果要逐字相同，
# 而且 taipeiDate(2026-12-31T16:30:00Z) 要是 2027-01-01。
# 用法：bash test/equiv/run.sh [工作資料夾]   需要 Google Chrome（別的位置用 CHROME=<路徑>）。埠在 30000–39999 隨機挑（PORT_BASE=20000 就改成 20000–29999）。
set -u
PORT_BASE="${PORT_BASE:-30000}"
WRANGLER="wrangler@4.172.1"
HERE="$(cd "$(dirname "$0")" && pwd)"
WORK="${1:-$(mktemp -d)}"
mkdir -p "$WORK"
CHROME="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
export WRANGLER_SEND_METRICS=false WRANGLER_LOG_PATH="$WORK/wrangler.log"

kill_tree() { local pid="$1" child; for child in $(pgrep -P "$pid" 2>/dev/null); do kill_tree "$child"; done; kill "$pid" 2>/dev/null; }

node "$HERE/tool.mjs" node "$WORK/node.json" || exit 2

PORT=$((PORT_BASE + RANDOM % 5000)); IPORT=$((PORT_BASE + 5000 + RANDOM % 4999))
(cd "$HERE" && exec npx --yes "$WRANGLER" dev --local -c wrangler.toml --persist-to "$WORK/wrangler-state" --port "$PORT" --inspector-port "$IPORT" --ip 127.0.0.1) > "$WORK/dev.txt" 2>&1 &
DEV=$!
for _ in $(seq 1 120); do curl -s -o /dev/null "http://127.0.0.1:$PORT/" && break; sleep 0.5; done
curl -s -o "$WORK/workerd.json" "http://127.0.0.1:$PORT/"
kill_tree "$DEV"; wait "$DEV" 2>/dev/null

SPORT=$((PORT_BASE + RANDOM % 9999))
node "$HERE/tool.mjs" serve "$SPORT" &
SRV=$!
sleep 1
"$CHROME" --headless=new --disable-gpu --no-first-run --no-default-browser-check --user-data-dir="$WORK/chrome-profile" \
  --virtual-time-budget=15000 --dump-dom "http://127.0.0.1:$SPORT/cloud-worker/test/equiv/equiv.html" > "$WORK/chrome-dom.html" 2> "$WORK/chrome-stderr.txt"
kill "$SRV" 2>/dev/null; wait "$SRV" 2>/dev/null
"$CHROME" --version > "$WORK/chrome-version.txt" 2>/dev/null
node "$HERE/tool.mjs" chrome "$WORK/chrome-dom.html" "$WORK/chrome.json" || exit 2

echo "node $(node --version)；wrangler $(cd "$HERE" && npx --yes "$WRANGLER" --version 2>/dev/null | tail -1)（workerd 1.20261207.1）；$(cat "$WORK/chrome-version.txt")"
node "$HERE/tool.mjs" compare "$WORK/node.json" "$WORK/workerd.json" "$WORK/chrome.json"
