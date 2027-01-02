-- ============================================================================
-- 0073_fee_scope_multi.sql —— 费用项目「适用单据」升级为「适用流程」多选
--
-- 业务口径：一个费用项目可同时支持多个流程（进货、出货、加工任意组合），
-- 例如「装车费」同时适用出库单与加工单。原 doc_scope 是单值枚举
-- （inbound / outbound / both / processing），组合会组合爆炸、表达不了
-- 「入库+加工」这类搭配，故改为**规范化的逗号分隔集合**：
--   · 成员固定顺序 inbound,outbound,processing，去重、无空格；
--   · 非空子集共 7 个合法值，逐字写进 CHECK（与 ENUM_SPECS 三处同源）；
--   · 存量映射：'both' → 'inbound,outbound'，其余原样。
-- 服务层 scope_has 按集合成员判定；item_save 负责把提交值规范化后再落库。
--
-- 重建 fee_item：fee_rate.fee_item_id / fee_record.fee_item_id 外键指向本表，
-- 故本脚本必须列在 migrate.rs 的 FK_OFF_MIGRATIONS 中（见 0070–0072 头注）。
-- ============================================================================

CREATE TABLE fee_item_new (
    id                  INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    station_id          INTEGER NOT NULL REFERENCES station(id),
    code                TEXT NOT NULL,
    name                TEXT NOT NULL,
    -- 适用流程集合（规范化 CSV）：成员固定顺序、非空；7 个合法组合逐字枚举
    doc_scope           TEXT NOT NULL CHECK (doc_scope IN
                        ('inbound', 'outbound', 'processing',
                         'inbound,outbound', 'inbound,processing',
                         'outbound,processing', 'inbound,outbound,processing')),
    calc_unit           TEXT NOT NULL CHECK (calc_unit IN ('ton_net', 'ton_settlement', 'trip')),
    default_rate_fen    INTEGER CHECK (default_rate_fen IS NULL OR default_rate_fen > 0),
    default_payer       TEXT NOT NULL DEFAULT 'station' CHECK (default_payer IN ('station', 'counterparty')),
    required_on_create  INTEGER NOT NULL DEFAULT 0 CHECK (required_on_create IN (0, 1)),
    required_on_confirm INTEGER NOT NULL DEFAULT 1 CHECK (required_on_confirm IN (0, 1)),
    allow_exempt        INTEGER NOT NULL DEFAULT 1 CHECK (allow_exempt IN (0, 1)),
    enabled             INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    sort_order          INTEGER NOT NULL DEFAULT 0,
    remark              TEXT,
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL,
    CHECK (length(trim(code)) > 0),
    CHECK (length(trim(name)) > 0)
);

INSERT INTO fee_item_new (id, station_id, code, name, doc_scope, calc_unit, default_rate_fen,
       default_payer, required_on_create, required_on_confirm, allow_exempt, enabled, sort_order,
       remark, created_at, updated_at)
SELECT id, station_id, code, name,
       CASE doc_scope WHEN 'both' THEN 'inbound,outbound' ELSE doc_scope END,
       calc_unit, default_rate_fen,
       default_payer, required_on_create, required_on_confirm, allow_exempt, enabled, sort_order,
       remark, created_at, updated_at
FROM fee_item;

DROP INDEX IF EXISTS uk_fee_item_code;
DROP INDEX IF EXISTS idx_fee_item_list;
DROP TABLE fee_item;
ALTER TABLE fee_item_new RENAME TO fee_item;
CREATE UNIQUE INDEX uk_fee_item_code ON fee_item(station_id, code);
CREATE INDEX idx_fee_item_list ON fee_item(station_id, enabled, sort_order, id);
