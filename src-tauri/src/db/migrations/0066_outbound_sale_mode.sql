-- ============================================================================
-- 0066_outbound_sale_mode.sql —— 销售出库的「按件」计价模式
--
-- 粮出仓只有一条账：`stock_movement` 按 0.1kg 扣。但销售现场有两种数钱方式：
--   · `weight` 称重（现状，全部存量行）：过磅取净重，货款 = 净重 × 元/吨；
--   · `piece`  按件（本迁移新增）：一箱一筐装好的农产品不逐件上磅，
--     货款 = 件数 × 元/件，净重 = 件数 × 每件折算重量。
--
-- 设计上的关键一刀：**库存账不分叉**。按件单在单面上把「件数 × 每件折算重量」
-- 折算出的净重照写进 `net_weight_01kg`（来源仍标 manual——这个数是人报的，
-- 不是秤给的），于是完成出库、库存扣减、超库存警示、人工费用（元/吨档）、
-- 红冲对称流水，全部沿用既有那一条路径，一行都不用改。单据自己的
-- `piece_count / price_fen_per_piece / piece_weight_01kg` 三列负责把「按件」
-- 的原始口径留在票面上，报表与流水里看到的净重与货款仍与库存账对得上。
--
-- 三列一律可空、不加 CHECK：值域由服务层判（与 grade 同一套纪律）——
-- 按件单三列必填且为正、公斤单价必须为空；称重单三列恒空。改动草稿可以在
-- 两种模式之间来回切，服务层按当次提交的模式整体校验，不留半截残值。
--
-- `sale_mode` 建表即带 NOT NULL DEFAULT 'weight'：存量行与登记出库（record，
-- 永不计价）一律落在称重档，升级零回填。
-- ============================================================================

ALTER TABLE outbound_order ADD COLUMN sale_mode            TEXT NOT NULL DEFAULT 'weight' CHECK (sale_mode IN ('weight','piece'));
ALTER TABLE outbound_order ADD COLUMN piece_count          INTEGER;   -- 按件销售：件数（件），称重档恒 NULL
ALTER TABLE outbound_order ADD COLUMN price_fen_per_piece  INTEGER;   -- 按件销售：单价（分/件），称重档恒 NULL
ALTER TABLE outbound_order ADD COLUMN piece_weight_01kg    INTEGER;   -- 按件销售：每件折算净重（0.1kg），库存按它折吨扣账
