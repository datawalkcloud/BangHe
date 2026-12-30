-- ============================================================================
-- 0061_stock_transfer.sql —— 库存调拨（docs/design/briefs/库存调拨-开发设计与验收）
--
-- 一张单调一个品种、从一个仓房等量转到另一个仓房，确认即生效。记账走 stock_movement
-- 的两条既有方向（`stock.rs` 的 MOVE_WH 口径：out 扣 from、in 加 to），**一张单两行**：
-- 单写一条 transfer 方向会漏记调入量（设计稿 §3.1 已点名），所以不新开 kind。
--
--   · 原始两行：out 记 from_warehouse_id、in 记 to_warehouse_id，另一端留空，
--     transfer_id 都指向本单，数量均存正整数，符号由方向决定；
--   · 红冲两行：逐行指回同仓、相反方向的原流水（reversal_of_id），业务日期取
--     实际红冲当天，原业务日期与原始流水原样保留，永不删改；
--   · 原始行与红冲行用 (transfer_id, kind) 部分唯一索引按 reversal_of_id 是否
--     为空分开逼住（与 0021 的 uk_move_in_order 同一手法）。
--
-- move_no 仍留空：人类可读的号在 stock_transfer.transfer_no 上，靠 transfer_id 反查。
-- ============================================================================

CREATE TABLE IF NOT EXISTS stock_transfer (
  id                 INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  transfer_no        TEXT    NOT NULL UNIQUE,
  -- 幂等键：弹窗第一次提交生成、超时重试沿用；同号同内容取回原结果，改内容即拒绝
  request_id         TEXT    NOT NULL UNIQUE,
  business_date      TEXT    NOT NULL,
  from_warehouse_id  INTEGER NOT NULL REFERENCES warehouse(id),
  to_warehouse_id    INTEGER NOT NULL REFERENCES warehouse(id),
  variety_id         INTEGER NOT NULL REFERENCES grain_variety(id),
  weight_01kg        INTEGER NOT NULL CHECK (weight_01kg > 0),
  status             TEXT    NOT NULL DEFAULT 'done' CHECK (status IN ('done','reversed')),
  remark             TEXT,
  operator_id        INTEGER NOT NULL REFERENCES user_account(id),
  operated_at        TEXT    NOT NULL,
  -- 红冲留痕：红冲原因必填，红冲人/时间由服务端按会话记
  reverse_request_id TEXT    UNIQUE,
  reverse_reason     TEXT,
  reversed_by        INTEGER REFERENCES user_account(id),
  reversed_at        TEXT,
  CHECK (from_warehouse_id <> to_warehouse_id)
);

CREATE INDEX IF NOT EXISTS idx_transfer_business ON stock_transfer(business_date);
CREATE INDEX IF NOT EXISTS idx_transfer_from     ON stock_transfer(from_warehouse_id, business_date);
CREATE INDEX IF NOT EXISTS idx_transfer_to       ON stock_transfer(to_warehouse_id, business_date);
CREATE INDEX IF NOT EXISTS idx_transfer_variety  ON stock_transfer(variety_id, business_date);

-- 流水指回调拨单；历史行保持空
ALTER TABLE stock_movement ADD COLUMN transfer_id INTEGER REFERENCES stock_transfer(id);
CREATE INDEX IF NOT EXISTS idx_move_transfer ON stock_movement(transfer_id) WHERE transfer_id IS NOT NULL;

-- 一张调拨单的原始两行与红冲两行各只有一对：按 reversal_of_id 是否为空分家
CREATE UNIQUE INDEX IF NOT EXISTS uk_move_transfer_orig
  ON stock_movement(transfer_id, kind) WHERE transfer_id IS NOT NULL AND reversal_of_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uk_move_transfer_rev
  ON stock_movement(transfer_id, kind) WHERE transfer_id IS NOT NULL AND reversal_of_id IS NOT NULL;

-- 权限出厂默认（INSERT OR IGNORE：不覆盖用户已改过的矩阵行）
INSERT OR IGNORE INTO role_permission (role, permission, granted) VALUES
  ('station_master', 'stock.transfer.create', 1),
  ('station_master', 'stock.transfer.reverse', 1),
  ('keeper', 'stock.transfer.create', 1);
