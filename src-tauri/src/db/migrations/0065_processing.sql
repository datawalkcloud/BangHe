-- ============================================================================
-- 0065_processing.sql —— 加工业务（原料进仓 → 加工转换 → 成品/副产品入仓）
-- （docs/design/briefs/加工业务-开发设计与验收 §3）
--
-- 三张新表：processing_order（主表，四态状态机与 outbound_order 同族）+
-- processing_input（投入明细）+ processing_output（产出明细）。
-- 原料/成品/副产品一律复用 `grain_variety` 与 `warehouse`，不造第二套档案——
-- 加工产出的成品油、米糠等无需任何适配即可在销售出库选仓过磅计价、在库存台账看结存。
--
-- 记账只写 stock_movement 的 in/out 两个真方向（§2.3，与 0061/0062 同一纪律）：
--   完工过账：每条投入一条 out（从领料仓扣），每条产出条一条 in（入成品/副产品仓）；
--   红冲：逐条补方向相反的流水，reversal_of_id 指回原行，原行永不删改。
-- 业务语义靠 processing_id 反查，不扩展 kind 值域。
--
-- 首版不做 BOM 与成本分摊：投入/产出表的可空成本列只是预留位，界面与命令都不写它；
-- 重复录入靠「照此单再开」（前端复制历史明细）解决，不改表结构。
-- ============================================================================

CREATE TABLE IF NOT EXISTS processing_order (
  id                INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  processing_no     TEXT    NOT NULL UNIQUE,
  -- 过账幂等键：完工请求首次提交生成、超时重试沿用；同键已完工直接取回原详情。
  -- 草稿期为空（SQLite UNIQUE 允许多个 NULL），红冲另用 reverse_request_id。
  request_id        TEXT    UNIQUE,
  business_date     TEXT    NOT NULL,
  batch_no          TEXT,                              -- 生产批号（选填，预留批次追溯）
  workshop          TEXT,                              -- 车间/班组（选填）
  status            TEXT    NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','done','voided','reversed')),
  total_input_01kg  INTEGER NOT NULL DEFAULT 0,        -- 投入总重（0.1kg），服务端重算
  total_output_01kg INTEGER NOT NULL DEFAULT 0,        -- 产出总重（0.1kg），服务端重算
  loss_01kg         INTEGER NOT NULL DEFAULT 0,        -- 加工损耗 = 投入 − 产出
  processing_fee_fen INTEGER,                           -- 加工费用（分，选填预留）
  stock_warning     TEXT,                              -- 超库存领料警示（只警示不拦，与出库同口径）
  remark            TEXT,
  operator_id       INTEGER NOT NULL REFERENCES user_account(id),  -- 制单人（服务端取会话）
  created_at        TEXT    NOT NULL,
  updated_at        TEXT,
  confirmed_by      INTEGER REFERENCES user_account(id),           -- 完工过账人
  confirmed_at      TEXT,                              -- 完工过账时间
  void_reason       TEXT,
  voided_by         INTEGER REFERENCES user_account(id),
  voided_at         TEXT,
  reverse_request_id TEXT   UNIQUE,                    -- 红冲幂等键
  reverse_reason    TEXT,
  reversed_by       INTEGER REFERENCES user_account(id),
  reversed_at       TEXT
);

CREATE INDEX IF NOT EXISTS idx_processing_business ON processing_order(business_date);
CREATE INDEX IF NOT EXISTS idx_processing_status   ON processing_order(status, business_date);

CREATE TABLE IF NOT EXISTS processing_input (
  id                   INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  processing_id        INTEGER NOT NULL REFERENCES processing_order(id) ON DELETE CASCADE,
  warehouse_id         INTEGER NOT NULL REFERENCES warehouse(id),      -- 领料仓房
  variety_id           INTEGER NOT NULL REFERENCES grain_variety(id),  -- 原料品种
  grade                TEXT,
  weight_01kg          INTEGER NOT NULL CHECK (weight_01kg > 0),       -- 投入重量（0.1kg）
  -- 成本两列首版只预留不写入口（§2.2）：将来接移动加权平均成本核算无需改表
  unit_cost_fen_per_ton INTEGER CHECK (unit_cost_fen_per_ton IS NULL OR unit_cost_fen_per_ton >= 0),
  cost_fen             INTEGER CHECK (cost_fen IS NULL OR cost_fen >= 0),
  sort_order           INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_proc_input_order ON processing_input(processing_id, sort_order);

CREATE TABLE IF NOT EXISTS processing_output (
  id                   INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  processing_id        INTEGER NOT NULL REFERENCES processing_order(id) ON DELETE CASCADE,
  warehouse_id         INTEGER NOT NULL REFERENCES warehouse(id),      -- 成品/副产品入库仓房
  variety_id           INTEGER NOT NULL REFERENCES grain_variety(id),  -- 产出品种
  grade                TEXT,
  output_role          TEXT    NOT NULL DEFAULT 'main' CHECK (output_role IN ('main','byproduct')),
  weight_01kg          INTEGER NOT NULL CHECK (weight_01kg > 0),       -- 产出重量（0.1kg）
  yield_001pct         INTEGER NOT NULL DEFAULT 0,  -- 实际出成率（万分比 = weight/total_input×10000），服务端重算
  unit_cost_fen_per_ton INTEGER CHECK (unit_cost_fen_per_ton IS NULL OR unit_cost_fen_per_ton >= 0),
  cost_fen             INTEGER CHECK (cost_fen IS NULL OR cost_fen >= 0),
  sort_order           INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_proc_output_order ON processing_output(processing_id, sort_order);

-- 流水指回加工单；历史行保持空。禁止与磅单、销售、调拨、盘点、损耗、期初来源混挂
-- （与 0062 的 count_id/loss_id 同一纪律：一个单据只关联一种业务来源）。
-- 本列引用的既有列都已存在，ALTER 即校验 CHECK 不会再踩「后加列不存在」的坑（0062 头注）。
-- 刻意不建 uk_move_processing_* 一单一行式唯一索引：一张加工单天然多条投入/产出流水。
ALTER TABLE stock_movement ADD COLUMN processing_id INTEGER REFERENCES processing_order(id)
  CHECK (processing_id IS NULL OR (
    order_id IS NULL AND outbound_id IS NULL AND transfer_id IS NULL
    AND count_id IS NULL AND loss_id IS NULL AND is_opening = 0
  ));
CREATE INDEX IF NOT EXISTS idx_move_processing ON stock_movement(processing_id) WHERE processing_id IS NOT NULL;

-- 权限出厂默认（INSERT OR IGNORE：不覆盖用户已改过的矩阵行）。
-- 制单/完工/作废与出库同岗位族（站长、保管员、磅员）；红冲只给站长。
INSERT OR IGNORE INTO role_permission (role, permission, granted) VALUES
  ('station_master', 'processing.manage', 1),
  ('station_master', 'processing.reverse', 1),
  ('keeper', 'processing.manage', 1),
  ('weigher', 'processing.manage', 1);
