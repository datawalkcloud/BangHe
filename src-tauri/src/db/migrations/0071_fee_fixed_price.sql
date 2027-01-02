-- ============================================================================
-- 0071_fee_fixed_price.sql —— 登记费用支持「一口价」：一车不论重量，固定总价
--
-- 业务口径：按重量计费的费用项目（元/吨）在登记这一单时，授权人可以直接约定
-- 本单总价（一口价），与最终重量无关；结算时金额即该总价，不再按重量重算。
--
-- 落地方式：fee_record 增加 calc_mode 一列，作为「这一行金额怎么算」的记录级快照：
--   weight  按重量：金额 = 锁定单价(分/吨) × 计重重量（存量默认档）
--   fixed   一口价：金额 = rate_fen（此处 rate_fen 语义即本单总价，分），
--           不需要计重依据与重量
-- 两个既有口径统一收敛到 calc_mode：
--   1) 项目级「元/车次」（fee_item.calc_unit='trip'）本质就是每车固定总价，
--      其记录一律 calc_mode='fixed'。这同时修复一个存量断路：0070 的落定 CHECK
--      要求金额>0 的行必须带 weight_basis 与正重量，而按车次行结算落库时两者皆空，
--      真走结算会被约束拦下——本脚本放宽后按车次/一口价都能正常落定。
--   2) 登记时的记录级一口价走 rate_source='override'＋必填原因（与授权改单价同一
--      道权限闸门 fee.rate_override），不改 rate_source 值域。
--
-- 为什么必须重建表：calc_mode 要进 CHECK 的落定口径，SQLite 不能 ALTER 约束。
-- fee_payment_detail.fee_record_id 外键指向本表，故本脚本必须列在
-- migrate.rs 的 FK_OFF_MIGRATIONS 中（见 0070 的头注）。
-- ============================================================================

-- 1) 新表：在 0070 形状上增加 calc_mode，落定 CHECK 按计费口径分支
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
    calc_mode          TEXT NOT NULL DEFAULT 'weight' CHECK (calc_mode IN ('weight', 'fixed')),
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

    -- 免收必须带免收标记；免收标记只允许出现在免收/作废行（与 0070 同）
    CHECK (status <> 'exempt' OR is_exempt = 1),
    CHECK (is_exempt = 0 OR status IN ('exempt', 'voided')),
    -- 金额落定的行（结算重算后）对象与单价齐备；按重量档还须有计重依据与正重量，
    -- 一口价/按车次档金额与重量无关，不要求计重字段
    CHECK (status <> 'recorded' OR amount_fen = 0
        OR (provider_id IS NOT NULL AND payer IN ('station', 'counterparty') AND rate_fen > 0
            AND (calc_mode = 'fixed'
                 OR (weight_basis IS NOT NULL AND weight_01kg > 0)))),
    -- 一口价行不挂计重依据：重量与它的金额无关，留着只会误导台账与票面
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

-- 2) 整表搬运（显式列名），calc_mode 先落默认档 weight，下一步按项目校正
INSERT INTO fee_record_new (id, station_id, doc_kind, doc_id, doc_no, business_date, status,
       fee_item_id, fee_item_name, is_exempt, provider_id, provider_name, variety_id, variety_name,
       payer, calc_mode, weight_basis, weight_01kg, rate_id, rate_source, rate_fen, override_reason,
       amount_fen, deduction_fen, operator_id, version, created_at, updated_at, remark)
SELECT id, station_id, doc_kind, doc_id, doc_no, business_date, status,
       fee_item_id, fee_item_name, is_exempt, provider_id, provider_name, variety_id, variety_name,
       payer, 'weight', weight_basis, weight_01kg, rate_id, rate_source, rate_fen, override_reason,
       amount_fen, deduction_fen, operator_id, version, created_at, updated_at, remark
FROM fee_record;

-- 3) 元/车次项目的存量记录改标一口价档（车次价即每车总价）
UPDATE fee_record_new SET calc_mode = 'fixed'
WHERE fee_item_id IN (SELECT id FROM fee_item WHERE calc_unit = 'trip');

-- 4) 旧表连同索引一起退场
DROP INDEX IF EXISTS uk_fee_record_doc_item;
DROP INDEX IF EXISTS idx_fee_record_status_date;
DROP INDEX IF EXISTS idx_fee_record_provider_date;
DROP INDEX IF EXISTS idx_fee_record_doc;
DROP TABLE fee_record;

-- 5) 改名接管
ALTER TABLE fee_record_new RENAME TO fee_record;

-- 6) 重建索引（与 0064/0070 同集合）
CREATE UNIQUE INDEX uk_fee_record_doc_item
ON fee_record(doc_kind, doc_id, fee_item_id);

CREATE INDEX idx_fee_record_status_date
ON fee_record(station_id, status, business_date);

CREATE INDEX idx_fee_record_provider_date
ON fee_record(station_id, provider_id, business_date);

CREATE INDEX idx_fee_record_doc
ON fee_record(doc_kind, doc_id);
