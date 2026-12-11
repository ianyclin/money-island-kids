-- 小小理財島雲端記帳：D1 資料表（只放跨家庭的東西：配對碼、速率限制）。
-- 帳本、裝置、op 紀錄都在每個家庭自己的 Durable Object 裡（src/ledger-do.js 的 SCHEMA）。
-- 從 sync 分支 sync-worker/schema.sql 沿用，拿掉 families 表（帳本不在 D1）與配對的密文欄位（這裡沒有端對端加密）。
-- 套用：npx --yes wrangler@4.172.1 d1 execute money-island-cloud --remote --file=./schema.sql

-- 配對碼：6 位數、10 分鐘、用一次就刪；同一個家庭同時只留一組。任何請求進來都順手刪掉過期的。
CREATE TABLE IF NOT EXISTS pairings (
  code TEXT PRIMARY KEY,
  family_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pairings_family ON pairings (family_id);
CREATE INDEX IF NOT EXISTS pairings_expires ON pairings (expires_at);

-- 速率限制計數：key 例如 "claim:<IP 或 IPv6 /64>"、"claim:global"、"create:<IP>"、"create:global"。
-- window＝第幾個窗（Date.now() / 窗長 取整），expires_at＝這個窗結束的時間（毫秒），清理只看它。
CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  window INTEGER NOT NULL,
  count INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS rate_limits_expires ON rate_limits (expires_at);
