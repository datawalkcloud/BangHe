-- ============================================================================
-- 0067_bag_type.sql — 出库按袋计量：袋型字典（固定单袋重量）+ 出库单袋型快照
--
-- 现场出库除了过磅称重，还常按固定规格的袋子发：吨袋（一袋一吨）、25kg 小袋，
-- 一次出库 n 袋。袋子规格是可维护的基础档案（名称 + 固定单袋重量，启停用），
-- 出库单在「按件/按袋」计量档里选袋型、填袋数，净重 = 袋数 × 单袋重量——
-- 仍然折进 `outbound_order.net_weight_01kg` 并走同一条库存账，账不分叉。
--
-- `bag_type` 种子只给两个最常见规格（吨袋 1000kg、25kg小袋 25kg），站长可在
-- 「基础档案 › 袋型」里改重量、加新规格或停用；名字与重量都是用户自定义的。
--
-- 出库单只加两列、不碰 0066 的 `sale_mode` CHECK：
--   · `bag_type_id`  引用所选袋型；服务端按它取固定单袋重量，写进已有的
--                    `piece_weight_01kg`（因此旧版按件单/新袋型单在库存账上同构）。
--                    不设 ON DELETE SET NULL：删有引用的袋型由服务层拦下并提示改用停用。
--   · `bag_type_name` 保存当时的袋型名快照（改名/停用不动历史票面与审计），
--                    与 `agency_payee_name` 的留痕口径同源。
--
-- 一件/一袋的数量仍落 `piece_count`，单价口径仍落 `price_fen_per_piece`（元/件或元/袋）
-- 或 `price_fen_per_ton`（元/吨，按折出的净重计）——销售单二者互斥、登记出库两者皆空。
-- ============================================================================

CREATE TABLE IF NOT EXISTS bag_type (
  id          INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  name        TEXT    NOT NULL,                       -- 袋型名（吨袋 / 25kg小袋…），全局唯一
  weight_01kg INTEGER NOT NULL CHECK (weight_01kg > 0), -- 单袋固定重量（0.1kg）：25kg 落 250，1 吨落 10000
  remark      TEXT,                                   -- 备注（选填）
  sort_order  INTEGER NOT NULL DEFAULT 0,             -- 展示顺序
  is_active   INTEGER NOT NULL DEFAULT 1,             -- 停用只挡住出库表单下拉，不删历史
  created_at  TEXT    NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uk_bag_type_name ON bag_type(name);
CREATE INDEX        IF NOT EXISTS idx_bag_type_sort ON bag_type(sort_order, name);

INSERT INTO bag_type (name, weight_01kg, remark, sort_order, is_active, created_at) VALUES
  ('吨袋', 10000, '约 1 吨/袋，实际重量可在「基础档案 › 袋型」里改', 1, 1, strftime('%Y-%m-%dT%H:%M:%f','now','localtime') || '+08:00'),
  ('25kg小袋', 250, '25kg/袋', 2, 1, strftime('%Y-%m-%dT%H:%M:%f','now','localtime') || '+08:00');

ALTER TABLE outbound_order ADD COLUMN bag_type_id   INTEGER REFERENCES bag_type(id);
ALTER TABLE outbound_order ADD COLUMN bag_type_name TEXT;
