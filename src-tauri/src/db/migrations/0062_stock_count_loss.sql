-- ============================================================================
-- 0062_stock_count_loss.sql —— 库存盘点与损耗管理
-- （docs/design/briefs/库存调拨-开发设计与验收 §6/§7/§8）
--
-- 两张新表与 0061 的 stock_transfer 同一族形状：一单一仓一品种、确认即生效、
-- 只有 done/reversed 两个终态、request_id / reverse_request_id 双幂等键。
-- 记账一律走 stock_movement 的 in/out 两个真方向（§8.1 明令不得用预留的
-- adjust 表示正负两向调整，损耗也不写 kind='loss'——方向以增减为准，
-- 「盘盈/盘亏/损耗」是单据语义，由 count_id / loss_id 反查）：
--
--   盘点：盘盈 → in 一条（差额）；盘亏 → out 一条（差额）；账平 → 零条流水只留单；
--   损耗：确认 → out 一条（损耗量）；红冲 → in 一条指回原行。
--   红冲反向行的 reversal_of_id 指回本单原流水，原始流水永不删改。
--
-- revision 列存确认那一刻的库存版本指纹（stock.rs::inventory_revision 现算）。
-- 盘点/损耗确认前必须重算比对——旧弹窗拿着旧账面提交会被拦下（§8.2 并发控制：
-- 版本覆盖流水增改删、待入账变化与同仓同品种的盘点/损耗单据本身，账平盘点也占版本）。
-- ============================================================================

CREATE TABLE IF NOT EXISTS stock_count (
  id                INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  count_no          TEXT    NOT NULL UNIQUE,
  -- 幂等键：弹窗第一次提交生成、超时重试沿用；同号同内容取回原结果，改内容即拒绝
  request_id        TEXT    NOT NULL UNIQUE,
  business_date     TEXT    NOT NULL,
  warehouse_id      INTEGER NOT NULL REFERENCES warehouse(id),
  variety_id        INTEGER NOT NULL REFERENCES grain_variety(id),
  -- 确认那一刻的账面快照与待入账量：详情按快照讲，不许事后拿当前结存覆盖
  book_01kg         INTEGER NOT NULL,
  pending_in_01kg   INTEGER NOT NULL DEFAULT 0,
  -- 「实盘重量已排除待入账粮食」的勾选（有待入账时未勾不许确认，§6.1）
  pending_excluded  INTEGER NOT NULL DEFAULT 0 CHECK (pending_excluded IN (0, 1)),
  revision          TEXT    NOT NULL,
  counted_01kg      INTEGER NOT NULL CHECK (counted_01kg >= 0),
  -- 有符号差异 = 实盘 − 账面：正盘盈、负盘亏、零账平（账平也留单）
  diff_01kg         INTEGER NOT NULL,
  -- 有差异必填、账面为负必填（服务端校验，这里不设 NOT NULL 因为账平可不填）
  diff_reason       TEXT,
  status            TEXT    NOT NULL DEFAULT 'done' CHECK (status IN ('done','reversed')),
  remark            TEXT,
  operator_id       INTEGER NOT NULL REFERENCES user_account(id),
  operated_at       TEXT    NOT NULL,
  reverse_request_id TEXT   UNIQUE,
  reverse_reason    TEXT,
  reversed_by       INTEGER REFERENCES user_account(id),
  reversed_at       TEXT
);

CREATE INDEX IF NOT EXISTS idx_count_business  ON stock_count(business_date);
CREATE INDEX IF NOT EXISTS idx_count_wh        ON stock_count(warehouse_id, variety_id, business_date);
CREATE INDEX IF NOT EXISTS idx_count_variety   ON stock_count(variety_id, business_date);

CREATE TABLE IF NOT EXISTS stock_loss (
  id                 INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  loss_no            TEXT    NOT NULL UNIQUE,
  request_id         TEXT    NOT NULL UNIQUE,
  business_date      TEXT    NOT NULL,
  warehouse_id       INTEGER NOT NULL REFERENCES warehouse(id),
  variety_id         INTEGER NOT NULL REFERENCES grain_variety(id),
  loss_type          TEXT    NOT NULL CHECK (loss_type IN
                        ('drying','sunning','screening','natural','mold','transport','other')),
  calc_mode          TEXT    NOT NULL CHECK (calc_mode IN ('before_after','direct')),
  -- 前后重量计算时两列齐全且后重于轻；直接填损耗量时两列留空（§7.1）
  before_weight_01kg INTEGER,
  after_weight_01kg  INTEGER,
  loss_01kg          INTEGER NOT NULL CHECK (loss_01kg > 0),
  -- 水分仅烘干/晾晒选填，只做追溯不参与扣重（§7.1）
  moisture_before    REAL CHECK (moisture_before IS NULL OR (moisture_before >= 0 AND moisture_before <= 100)),
  moisture_after     REAL CHECK (moisture_after IS NULL OR (moisture_after >= 0 AND moisture_after <= 100)),
  revision           TEXT    NOT NULL,
  -- 确认前后的整仓结存快照（盘盈亏/损耗都会改变全站库存，与调拨的净零不同）
  balance_before_01kg INTEGER NOT NULL,
  balance_after_01kg  INTEGER NOT NULL,
  status             TEXT    NOT NULL DEFAULT 'done' CHECK (status IN ('done','reversed')),
  remark             TEXT,
  operator_id        INTEGER NOT NULL REFERENCES user_account(id),
  operated_at        TEXT    NOT NULL,
  reverse_request_id TEXT    UNIQUE,
  reverse_reason     TEXT,
  reversed_by        INTEGER REFERENCES user_account(id),
  reversed_at        TEXT,
  CHECK (calc_mode <> 'before_after'
         OR (before_weight_01kg IS NOT NULL AND after_weight_01kg IS NOT NULL
             AND after_weight_01kg < before_weight_01kg))
);

CREATE INDEX IF NOT EXISTS idx_loss_business ON stock_loss(business_date);
CREATE INDEX IF NOT EXISTS idx_loss_wh       ON stock_loss(warehouse_id, variety_id, business_date);
CREATE INDEX IF NOT EXISTS idx_loss_variety  ON stock_loss(variety_id, business_date);
CREATE INDEX IF NOT EXISTS idx_loss_type     ON stock_loss(loss_type, business_date);

-- 流水指回盘点单/损耗单；历史行保持空。禁止与磅单、销售、调拨、期初来源混挂：
-- 挂 count_id / loss_id 的行不得再挂别的业务来源（§8.2「一个单据只关联一种业务来源」）。
-- 注意两条 ADD COLUMN 的互斥不能互相引用（SQLite 加列即校验 CHECK，后加的列此刻还不存在，
-- 两条谁先谁后都会报 no such column）：count 侧只查既有列，count↔loss 互斥由下方触发器补齐；
-- loss 侧在 count_id 已存在之后加列，可以完整引用。
ALTER TABLE stock_movement ADD COLUMN count_id INTEGER REFERENCES stock_count(id)
  CHECK (count_id IS NULL OR (order_id IS NULL AND outbound_id IS NULL AND transfer_id IS NULL
                              AND is_opening = 0));
ALTER TABLE stock_movement ADD COLUMN loss_id INTEGER REFERENCES stock_loss(id)
  CHECK (loss_id IS NULL OR (order_id IS NULL AND outbound_id IS NULL AND transfer_id IS NULL
                              AND count_id IS NULL AND is_opening = 0));
CREATE INDEX IF NOT EXISTS idx_move_count ON stock_movement(count_id) WHERE count_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_move_loss  ON stock_movement(loss_id) WHERE loss_id IS NOT NULL;

-- count_id ↔ loss_id 互斥（CHECK 跨列表达不了的那一半）
CREATE TRIGGER trg_move_count_xor_loss_ins BEFORE INSERT ON stock_movement
  WHEN NEW.count_id IS NOT NULL AND NEW.loss_id IS NOT NULL
BEGIN SELECT RAISE(ABORT, '同一流水不得同时挂盘点单与损耗单'); END;
CREATE TRIGGER trg_move_count_xor_loss_upd BEFORE UPDATE ON stock_movement
  WHEN NEW.count_id IS NOT NULL AND NEW.loss_id IS NOT NULL
BEGIN SELECT RAISE(ABORT, '同一流水不得同时挂盘点单与损耗单'); END;

-- 一单至多一条原流水 + 一条红冲流水（盘盈盘亏方向不同，故不按 kind 分键）
CREATE UNIQUE INDEX IF NOT EXISTS uk_move_count_orig
  ON stock_movement(count_id) WHERE count_id IS NOT NULL AND reversal_of_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uk_move_count_rev
  ON stock_movement(count_id) WHERE count_id IS NOT NULL AND reversal_of_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uk_move_loss_orig
  ON stock_movement(loss_id) WHERE loss_id IS NOT NULL AND reversal_of_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uk_move_loss_rev
  ON stock_movement(loss_id) WHERE loss_id IS NOT NULL AND reversal_of_id IS NOT NULL;

-- 权限出厂默认（INSERT OR IGNORE：不覆盖用户已改过的矩阵行）。
-- 与调拨同岗：站长、保管员可新建，只有站长可红冲。
INSERT OR IGNORE INTO role_permission (role, permission, granted) VALUES
  ('station_master', 'stock.count.create', 1),
  ('station_master', 'stock.count.reverse', 1),
  ('station_master', 'stock.loss.create', 1),
  ('station_master', 'stock.loss.reverse', 1),
  ('keeper', 'stock.count.create', 1),
  ('keeper', 'stock.loss.create', 1);
