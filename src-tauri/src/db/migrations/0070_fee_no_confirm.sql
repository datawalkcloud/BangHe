-- ============================================================================
-- 0070_fee_no_confirm.sql —— 人工费用登记即生效：取消「待确认 → 确认」流程
--
-- 业务口径变化：费用登记（建单勾选 / 工作台登记）后即为本站认可的正式费用，
-- 不再存在「待确认」状态，也不需要任何人再点一次确认。结算（入库）/ 完成出库
-- 只是按最终净重/结算重**重算金额**，不再翻转状态。
--
-- 状态值域由 (pending, confirmed, exempt, voided) 收敛为 (recorded, exempt, voided)：
--   recorded  已登记（未结算时金额为 0，结算重算后金额落定）
--   exempt    免收（is_exempt=1，无对象、无价、金额为 0）
--   voided    随单据作废
-- 存量映射：pending/confirmed → recorded；pending 且 is_exempt=1 → exempt。
-- confirmed_by / confirmed_at 两列随确认流程一并删除（没有确认事件可记了）。
--
-- 为什么必须重建表：status 的 CHECK 值域与两条表级 CHECK 都烧在 DDL 里，
-- SQLite 不能 ALTER 约束。走「建新表→搬数据→删旧表→改名→重建索引」。
-- fee_payment_detail.fee_record_id 外键指向本表，故本脚本必须列在
-- migrate.rs 的 FK_OFF_MIGRATIONS 中（见 0024/0063 的头注）。
-- ============================================================================

-- 1) 新表：去掉 confirmed_by/confirmed_at，状态值域与表级 CHECK 按新口径重写
CREATE TABLE fee_record_new (
    id                 INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    station_id         INTEGER NOT NULL REFERENCES station(id),
    doc_kind           TEXT NOT NULL CHECK (doc_kind IN ('inbound', 'outbound')),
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
    weight_basis       TEXT CHECK (weight_basis IS NULL OR weight_basis IN ('net', 'settlement')),
    weight_01kg        INTEGER CHECK (weight_01kg IS NULL OR weight_01kg > 0),
    rate_id            INTEGER REFERENCES fee_rate(id),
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

    -- 免收必须带免收标记；免收标记只允许出现在免收/作废行（登记行不设中间态）
    CHECK (status <> 'exempt' OR is_exempt = 1),
    CHECK (is_exempt = 0 OR status IN ('exempt', 'voided')),
    -- 金额落定的行（结算重算后）对象、计重依据、正重量、正价齐备；
    -- 未结算行金额为 0，等待结算按最终重量重算，不再有单独的「待确认」标记
    CHECK (status <> 'recorded' OR amount_fen = 0
        OR (provider_id IS NOT NULL AND payer IN ('station', 'counterparty')
            AND weight_basis IS NOT NULL AND weight_01kg > 0 AND rate_fen > 0)),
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

-- 2) 整表搬运（显式列名），旧状态按新值域映射
INSERT INTO fee_record_new (id, station_id, doc_kind, doc_id, doc_no, business_date, status,
       fee_item_id, fee_item_name, is_exempt, provider_id, provider_name, variety_id, variety_name,
       payer, weight_basis, weight_01kg, rate_id, rate_source, rate_fen, override_reason,
       amount_fen, deduction_fen, operator_id, version, created_at, updated_at, remark)
SELECT id, station_id, doc_kind, doc_id, doc_no, business_date,
       CASE WHEN status IN ('pending', 'confirmed') AND is_exempt = 1 THEN 'exempt'
            WHEN status IN ('pending', 'confirmed') THEN 'recorded'
            ELSE status END,
       fee_item_id, fee_item_name, is_exempt, provider_id, provider_name, variety_id, variety_name,
       payer, weight_basis, weight_01kg, rate_id, rate_source, rate_fen, override_reason,
       amount_fen, deduction_fen, operator_id, version, created_at, updated_at, remark
FROM fee_record;

-- 3) 旧表连同索引一起退场
DROP INDEX IF EXISTS uk_fee_record_doc_item;
DROP INDEX IF EXISTS idx_fee_record_status_date;
DROP INDEX IF EXISTS idx_fee_record_provider_date;
DROP INDEX IF EXISTS idx_fee_record_doc;
DROP TABLE fee_record;

-- 4) 改名接管
ALTER TABLE fee_record_new RENAME TO fee_record;

-- 5) 重建索引（与 0064 同集合）
CREATE UNIQUE INDEX uk_fee_record_doc_item
ON fee_record(doc_kind, doc_id, fee_item_id);

CREATE INDEX idx_fee_record_status_date
ON fee_record(station_id, status, business_date);

CREATE INDEX idx_fee_record_provider_date
ON fee_record(station_id, provider_id, business_date);

CREATE INDEX idx_fee_record_doc
ON fee_record(doc_kind, doc_id);
