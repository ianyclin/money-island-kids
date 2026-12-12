-- 小小理財島雲端記帳：D1 升級（2026-12，孩子裝置）。配對碼多記一欄「用這組碼加入的那台是什麼角色」。
-- 只給「這一版以前就建好的」D1 用；照現在的 schema.sql 新建的資料庫已經有這一欄，不要套。
-- 只能套一次：第二次會失敗「duplicate column name: role」（失敗不會改到任何東西，照樣可以放心）。
-- 要在部署新版 Worker 之前套（README「部署」）：新版 Worker 寫入與讀出配對碼都會用到 role；
-- 舊版 Worker 不寫這一欄，DEFAULT 'parent' 會補上，所以先套這個檔對正在跑的舊版沒有影響。
--   npx --yes wrangler@4.172.1 d1 execute money-island-cloud --remote --file=./migrations/0001_pairings_role.sql
ALTER TABLE pairings ADD COLUMN role TEXT NOT NULL DEFAULT 'parent';
