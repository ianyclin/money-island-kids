-- 小小理財島雲端記帳：D1 資料表（只放跨家庭的東西：配對碼、速率限制）。
-- 帳本、裝置、op 紀錄都在每個家庭自己的 Durable Object 裡（src/ledger-do.js 的 SCHEMA）。
-- 從 sync 分支 sync-worker/schema.sql 沿用，拿掉 families 表（帳本不在 D1）與配對的密文欄位（這裡沒有端對端加密）。
-- 套用：npx --yes wrangler@4.172.1 d1 execute money-island-cloud --remote --file=./schema.sql

-- 配對碼：6 位數、10 分鐘、用一次就刪；同一個家庭同時只留一組。任何請求進來都順手刪掉過期的。
-- role：用這組碼加入的那台是 'parent'（家長裝置）還是 'child'（孩子共用的平板）。
-- 2026-12 加的欄位：已經部署過的資料庫再套一次這個檔不會補（CREATE TABLE IF NOT EXISTS），要另外套 migrations/0001_pairings_role.sql（只能套一次）
CREATE TABLE IF NOT EXISTS pairings (
  code TEXT PRIMARY KEY,
  family_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  role TEXT NOT NULL DEFAULT 'parent'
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

-- 家庭名額（src/index.js reserveFamilySlot）：key＝"total"（真的建成的家庭累計數，刪掉的不退回）或 "day:<台北日期>"（那一天建成的數）。
-- 開啟失敗會退回；前幾天的 day: 列在下一次開啟時順手刪掉。已經部署過的資料庫再套一次這個檔就會補上這張表（都是 IF NOT EXISTS）。
CREATE TABLE IF NOT EXISTS family_quota (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL
);
