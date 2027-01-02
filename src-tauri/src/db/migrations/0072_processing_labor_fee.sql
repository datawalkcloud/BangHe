-- ============================================================================
-- 0072_processing_labor_fee.sql —— 加工流程接入「人工费用」，并支持同一项目多种价格档
--
-- 业务口径：加工单按**投入净重**给工人计人工费；同一费用项目可以有多档单价
-- （例如当前 18 元/吨与 22 元/吨两档，实际名称与档数由站长自行维护，程序里不写死
-- 「国产/进口」这类业务分类）。每条投料行指定一个价格档（fee_rate.id），完工过账时
-- 按「费用项目 × 价格档」分组汇总投入重量、分别取价、分别生成/落定费用记录，
-- 因此一张混投多种价格的加工单会出多条费用记录，统一进人工费用台账与付款。
--
-- 三处 CHECK 值域扩展（SQLite 不能 ALTER 约束，逐表重建并整表搬数据）：
--   1) fee_item.doc_scope  增加 'processing'；
--   2) fee_rate.doc_kind   增加 'processing'，并增加 tier_code / tier_name 两列，
--      部分唯一索引加入 tier_code：同一项目、同一方向/品种/对象可并存多个价格档；
--   3) fee_record.doc_kind 增加 'processing'，并增加 rate_key 列（本单价格档快照），
--      唯一索引从 (doc_kind, doc_id, fee_item_id) 扩到含 rate_key：
--      入库/出库仍为 ''（一单一项一条，与旧行为逐字一致），加工按档各出一条。
--
-- 种子数据（仅新站初始化；老站不覆盖用户已改过的项目与费率）：预置「加工人工费」
-- 项目（默认 18 元/吨）与两档示例费率（18 / 22 元/吨），站长可改名、改价、增删档位。
-- 本脚本重建 fee_record，fee_payment_detail.fee_record_id 外键指向它，故必须列在
-- migrate.rs 的 FK_OFF_MIGRATIONS 中（见 0070/0071 头注）。
-- ============================================================================

-- 1) fee_item：doc_scope 值域扩展
CREATE TABLE fee_item_new (
    id                  INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    station_id          INTEGER NOT NULL REFERENCES station(id),
    code                TEXT NOT NULL,
    name                TEXT NOT NULL,
    doc_scope           TEXT NOT NULL CHECK (doc_scope IN ('inbound', 'outbound', 'both', 'processing')),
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
SELECT id, station_id, code, name, doc_scope, calc_unit, default_rate_fen,
       default_payer, required_on_create, required_on_confirm, allow_exempt, enabled, sort_order,
       remark, created_at, updated_at FROM fee_item;
DROP INDEX IF EXISTS uk_fee_item_code;
DROP INDEX IF EXISTS idx_fee_item_list;
DROP TABLE fee_item;
ALTER TABLE fee_item_new RENAME TO fee_item;
CREATE UNIQUE INDEX uk_fee_item_code ON fee_item(station_id, code);
CREATE INDEX idx_fee_item_list ON fee_item(station_id, enabled, sort_order, id);

-- 2) fee_rate：doc_kind 值域扩展 + 价格档编码/名称
CREATE TABLE fee_rate_new (
    id                INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    station_id        INTEGER NOT NULL REFERENCES station(id),
    fee_item_id       INTEGER NOT NULL REFERENCES fee_item(id),
    doc_kind          TEXT NOT NULL DEFAULT '' CHECK (doc_kind IN ('', 'inbound', 'outbound', 'processing')),
    variety_id        INTEGER REFERENCES grain_variety(id),
    provider_id       INTEGER REFERENCES fee_provider(id),
    tier_code         TEXT NOT NULL DEFAULT '',
    tier_name         TEXT NOT NULL DEFAULT '',
    rate_fen          INTEGER NOT NULL CHECK (rate_fen > 0),
    weight_basis      TEXT CHECK (weight_basis IS NULL OR weight_basis IN ('net', 'settlement')),
    enabled           INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    remark            TEXT,
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL
);
INSERT INTO fee_rate_new (id, station_id, fee_item_id, doc_kind, variety_id, provider_id,
       tier_code, tier_name, rate_fen, weight_basis, enabled, remark, created_at, updated_at)
SELECT id, station_id, fee_item_id, doc_kind, variety_id, provider_id,
       '', '', rate_fen, weight_basis, enabled, remark, created_at, updated_at FROM fee_rate;
DROP INDEX IF EXISTS uk_fee_rate_rule;
DROP INDEX IF EXISTS idx_fee_rate_lookup;
DROP TABLE fee_rate;
ALTER TABLE fee_rate_new RENAME TO fee_rate;
CREATE UNIQUE INDEX uk_fee_rate_rule
ON fee_rate(station_id, fee_item_id, doc_kind, IFNULL(variety_id, 0), IFNULL(provider_id, 0), tier_code)
WHERE enabled = 1;
CREATE INDEX idx_fee_rate_lookup
ON fee_rate(station_id, enabled, fee_item_id, doc_kind, variety_id, provider_id);

-- 3) fee_record：doc_kind 值域扩展 + rate_key（一单同项多档）
CREATE TABLE fee_record_new (
    id                 INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    station_id         INTEGER NOT NULL REFERENCES station(id),
    doc_kind           TEXT NOT NULL CHECK (doc_kind IN ('inbound', 'outbound', 'processing')),
    doc_id             INTEGER NOT NULL,
    doc_no             TEXT NOT NULL,
    business_date      TEXT NOT NULL,
    status             TEXT NOT NULL CHECK (status IN ('recorded', 'exempt', 'voided')),
    fee_item_id        INTEGER NOT NULL REFERENCES fee_item(id),
    fee_item_name      TEXT NOT NULL,
    is_exempt          INTEGER NOT NULL DEFAULT 0 CHECK (is_exempt IN (0, 1)),
    provider_id        INTEGER REFERENCES fee_provider(id),
    provider_name      TEXT,
    variety_id         INTEGER REFERENCES grain_variety(id),
    variety_name       TEXT,
    payer              TEXT CHECK (payer IS NULL OR payer IN ('station', 'counterparty')),
    calc_mode          TEXT NOT NULL DEFAULT 'weight' CHECK (calc_mode IN ('weight', 'fixed')),
    weight_basis       TEXT CHECK (weight_basis IS NULL OR weight_basis IN ('net', 'settlement')),
    weight_01kg        INTEGER CHECK (weight_01kg IS NULL OR weight_01kg > 0),
    rate_id            INTEGER REFERENCES fee_rate(id),
    rate_key           TEXT NOT NULL DEFAULT '',
    rate_source        TEXT CHECK (rate_source IS NULL OR rate_source IN
                       ('override', 'provider_rate', 'general_rate', 'item_default')),
    rate_fen           INTEGER CHECK (rate_fen IS NULL OR rate_fen > 0),
    override_reason    TEXT,
    amount_fen         INTEGER NOT NULL DEFAULT 0 CHECK (amount_fen >= 0),
    deduction_fen      INTEGER NOT NULL DEFAULT 0 CHECK (deduction_fen >= 0),
    operator_id        INTEGER NOT NULL REFERENCES user_account(id),
    version            INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at         TEXT NOT NULL,
    updated_at         TEXT NOT NULL,
    remark             TEXT,

    CHECK (status <> 'exempt' OR is_exempt = 1),
    CHECK (is_exempt = 0 OR status IN ('exempt', 'voided')),
    CHECK (status <> 'recorded' OR amount_fen = 0
        OR (provider_id IS NOT NULL AND payer IN ('station', 'counterparty') AND rate_fen > 0
            AND (calc_mode = 'fixed'
                 OR (weight_basis IS NOT NULL AND weight_01kg > 0)))),
    CHECK (calc_mode <> 'fixed' OR weight_basis IS NULL),
    CHECK (status <> 'exempt' OR (
        provider_id IS NULL
        AND rate_fen IS NULL
        AND amount_fen = 0
        AND deduction_fen = 0
    )),
    CHECK (deduction_fen <= amount_fen),
    CHECK (payer IS NULL OR payer <> 'counterparty' OR deduction_fen = amount_fen),
    CHECK (payer IS NULL OR payer <> 'station' OR deduction_fen = 0),
    CHECK (rate_source IS NULL OR rate_source <> 'override' OR override_reason IS NOT NULL)
);
INSERT INTO fee_record_new (id, station_id, doc_kind, doc_id, doc_no, business_date, status,
       fee_item_id, fee_item_name, is_exempt, provider_id, provider_name, variety_id, variety_name,
       payer, calc_mode, weight_basis, weight_01kg, rate_id, rate_key, rate_source, rate_fen,
       override_reason, amount_fen, deduction_fen, operator_id, version, created_at, updated_at, remark)
SELECT id, station_id, doc_kind, doc_id, doc_no, business_date, status,
       fee_item_id, fee_item_name, is_exempt, provider_id, provider_name, variety_id, variety_name,
       payer, calc_mode, weight_basis, weight_01kg, rate_id, '', rate_source, rate_fen,
       override_reason, amount_fen, deduction_fen, operator_id, version, created_at, updated_at, remark
FROM fee_record;
DROP INDEX IF EXISTS uk_fee_record_doc_item;
DROP INDEX IF EXISTS idx_fee_record_status_date;
DROP INDEX IF EXISTS idx_fee_record_provider_date;
DROP INDEX IF EXISTS idx_fee_record_doc;
DROP TABLE fee_record;
ALTER TABLE fee_record_new RENAME TO fee_record;
CREATE UNIQUE INDEX uk_fee_record_doc_item
ON fee_record(doc_kind, doc_id, fee_item_id, rate_key);
CREATE INDEX idx_fee_record_status_date
ON fee_record(station_id, status, business_date);
CREATE INDEX idx_fee_record_provider_date
ON fee_record(station_id, provider_id, business_date);
CREATE INDEX idx_fee_record_doc
ON fee_record(doc_kind, doc_id);

-- 4) 加工投入行指定人工费价格档（空＝按品种/默认价自动匹配）
ALTER TABLE processing_input ADD COLUMN fee_rate_id INTEGER REFERENCES fee_rate(id);
CREATE INDEX IF NOT EXISTS idx_proc_input_rate ON processing_input(fee_rate_id) WHERE fee_rate_id IS NOT NULL;

-- 5) 每站预置「加工人工费」项目与两档示例价格（老站若已有同编码项目则保持原样）
INSERT OR IGNORE INTO fee_item (station_id, code, name, doc_scope, calc_unit, default_rate_fen,
       default_payer, required_on_create, required_on_confirm, allow_exempt, enabled, sort_order,
       remark, created_at, updated_at)
SELECT s.id, 'processing_labor', '加工人工费', 'processing', 'ton_net', 1800,
       'station', 0, 0, 1, 1, 1,
       '按投入净重计费；可在费率规则中增删多个价格档',
       strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00',
       strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00'
  FROM station s;

INSERT OR IGNORE INTO fee_rate (station_id, fee_item_id, doc_kind, variety_id, provider_id,
       tier_code, tier_name, rate_fen, weight_basis, enabled, remark, created_at, updated_at)
SELECT fi.station_id, fi.id, 'processing', NULL, NULL,
       'tier_18', '18元/吨档', 1800, 'net', 1, '默认价格档，可改名、改价或停用',
       strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00',
       strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00'
  FROM fee_item fi WHERE fi.code = 'processing_labor';

INSERT OR IGNORE INTO fee_rate (station_id, fee_item_id, doc_kind, variety_id, provider_id,
       tier_code, tier_name, rate_fen, weight_basis, enabled, remark, created_at, updated_at)
SELECT fi.station_id, fi.id, 'processing', NULL, NULL,
       'tier_22', '22元/吨档', 2200, 'net', 1, '另一档价格示例，可改名、改价、增删档位',
       strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00',
       strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00'
  FROM fee_item fi WHERE fi.code = 'processing_labor';
