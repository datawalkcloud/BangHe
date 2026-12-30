-- ============================================================================
-- 0064_fee_unify.sql —— 通用「人工费用」统一模型（卸货费 / 拉货司机费 / …）
--
-- 把原「卸货管理」抽象为费用项目驱动的通用引擎，入库单与出库单共用：
--   1) fee_item           费用项目（名称、适用单据、计费单位、默认价、默认承担方、必填/免收策略）
--   2) fee_provider       收款对象（个人 / 班组 / 公司；承接原 unload_worker）
--   3) fee_rate           费率规则（费用项目 × 单据方向 × 品种 × 收款对象；承接原 unload_rate）
--   4) fee_record         单笔费用记录（doc_kind + doc_id + fee_item_id 唯一；承接原 unload_record）
--   5) fee_payment        付款单（承接原 unload_payment，收款对象改为 provider）
--   6) fee_payment_detail 付款核销明细（承接原 unload_payment_detail）
--   7) weigh_order.unload_deduction_fen → fee_deduction_fen
--   8) 权限 unload.* → fee.*（默认授权随角色迁移，不丢自定义之外的存量矩阵）
--
-- 迁移前的老表在数据搬运完成后删除；全部在本事务内完成，任何一步失败整笔回滚。
-- ============================================================================

CREATE TABLE fee_item (
    id                  INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    station_id          INTEGER NOT NULL REFERENCES station(id),
    code                TEXT NOT NULL,
    name                TEXT NOT NULL,
    doc_scope           TEXT NOT NULL CHECK (doc_scope IN ('inbound', 'outbound', 'both')),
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

CREATE UNIQUE INDEX uk_fee_item_code ON fee_item(station_id, code);
CREATE INDEX idx_fee_item_list ON fee_item(station_id, enabled, sort_order, id);

CREATE TABLE fee_provider (
    id                  INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    station_id          INTEGER NOT NULL REFERENCES station(id),
    code                TEXT NOT NULL,
    name                TEXT NOT NULL,
    provider_type       TEXT NOT NULL CHECK (provider_type IN ('person', 'team', 'company')),
    contact_name        TEXT,
    phone               TEXT,
    enabled             INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    remark              TEXT,
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL,
    CHECK (length(trim(code)) > 0),
    CHECK (length(trim(name)) > 0)
);

CREATE UNIQUE INDEX uk_fee_provider_code ON fee_provider(station_id, code);
CREATE INDEX idx_fee_provider_list ON fee_provider(station_id, enabled, name);

CREATE TABLE fee_rate (
    id                INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    station_id        INTEGER NOT NULL REFERENCES station(id),
    fee_item_id       INTEGER NOT NULL REFERENCES fee_item(id),
    doc_kind          TEXT NOT NULL DEFAULT '' CHECK (doc_kind IN ('', 'inbound', 'outbound')),
    variety_id        INTEGER REFERENCES grain_variety(id),
    provider_id       INTEGER REFERENCES fee_provider(id),
    rate_fen          INTEGER NOT NULL CHECK (rate_fen > 0),
    weight_basis      TEXT CHECK (weight_basis IS NULL OR weight_basis IN ('net', 'settlement')),
    enabled           INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    remark            TEXT,
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL
);

-- 同一费用项目 + 方向 + 品种（空=全部品种）+ 适用对象（空=通用价）只允许一条启用规则
CREATE UNIQUE INDEX uk_fee_rate_rule
ON fee_rate(station_id, fee_item_id, doc_kind, IFNULL(variety_id, 0), IFNULL(provider_id, 0))
WHERE enabled = 1;

CREATE INDEX idx_fee_rate_lookup
ON fee_rate(station_id, enabled, fee_item_id, doc_kind, variety_id, provider_id);

CREATE TABLE fee_record (
    id                 INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    station_id         INTEGER NOT NULL REFERENCES station(id),
    doc_kind           TEXT NOT NULL CHECK (doc_kind IN ('inbound', 'outbound')),
    doc_id             INTEGER NOT NULL,
    doc_no             TEXT NOT NULL,
    business_date      TEXT NOT NULL,
    status             TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'exempt', 'voided')),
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
    confirmed_by       INTEGER REFERENCES user_account(id),
    confirmed_at       TEXT,
    version            INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
    created_at         TEXT NOT NULL,
    updated_at         TEXT NOT NULL,
    remark             TEXT,

    CHECK (status <> 'pending' OR (amount_fen = 0 AND deduction_fen = 0)),
    CHECK (status <> 'confirmed' OR (
        provider_id IS NOT NULL
        AND payer IN ('station', 'counterparty')
        AND weight_basis IS NOT NULL
        AND weight_01kg > 0
        AND rate_fen > 0
        AND amount_fen > 0
        AND confirmed_by IS NOT NULL
        AND confirmed_at IS NOT NULL
    )),
    CHECK (status <> 'exempt' OR (
        is_exempt = 1
        AND provider_id IS NULL
        AND rate_fen IS NULL
        AND amount_fen = 0
        AND deduction_fen = 0
    )),
    CHECK (deduction_fen <= amount_fen),
    CHECK (status <> 'confirmed' OR payer <> 'counterparty' OR deduction_fen = amount_fen),
    CHECK (status <> 'confirmed' OR payer <> 'station' OR deduction_fen = 0),
    CHECK (rate_source IS NULL OR rate_source <> 'override' OR override_reason IS NOT NULL)
);

CREATE UNIQUE INDEX uk_fee_record_doc_item
ON fee_record(doc_kind, doc_id, fee_item_id);

CREATE INDEX idx_fee_record_status_date
ON fee_record(station_id, status, business_date);

CREATE INDEX idx_fee_record_provider_date
ON fee_record(station_id, provider_id, business_date);

CREATE INDEX idx_fee_record_doc
ON fee_record(doc_kind, doc_id);

CREATE TABLE fee_payment (
    id                  INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    station_id          INTEGER NOT NULL REFERENCES station(id),
    pay_no              TEXT NOT NULL UNIQUE,
    request_id          TEXT NOT NULL,
    request_payload     TEXT NOT NULL,
    provider_id         INTEGER NOT NULL REFERENCES fee_provider(id),
    provider_name       TEXT NOT NULL,
    amount_fen          INTEGER NOT NULL CHECK (amount_fen > 0),
    method              TEXT NOT NULL REFERENCES payment_method_def(code),
    payer_account_id    INTEGER REFERENCES fund_account(id),
    trade_no            TEXT,
    payer_account_name  TEXT,
    payer_bank_name     TEXT,
    payer_holder_name   TEXT,
    payer_account_tail  TEXT,
    paid_at             TEXT NOT NULL,
    operator_id         INTEGER NOT NULL REFERENCES user_account(id),
    remark              TEXT,
    status              TEXT NOT NULL DEFAULT 'normal' CHECK (status IN ('normal', 'revoked')),
    revoked_at          TEXT,
    revoked_by          INTEGER REFERENCES user_account(id),
    revoke_reason       TEXT,
    created_at          TEXT NOT NULL,

    CHECK (status <> 'revoked' OR (
        revoked_at IS NOT NULL
        AND revoked_by IS NOT NULL
        AND length(trim(coalesce(revoke_reason, ''))) > 0
    ))
);

CREATE UNIQUE INDEX uk_fee_payment_request
ON fee_payment(station_id, request_id);

CREATE INDEX idx_fee_payment_provider_date
ON fee_payment(station_id, provider_id, paid_at);

CREATE INDEX idx_fee_payment_account_date
ON fee_payment(payer_account_id, paid_at);

CREATE TABLE fee_payment_detail (
    id                 INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    payment_id         INTEGER NOT NULL REFERENCES fee_payment(id),
    fee_record_id      INTEGER NOT NULL REFERENCES fee_record(id),
    amount_fen         INTEGER NOT NULL CHECK (amount_fen > 0),
    balance_after_fen  INTEGER NOT NULL CHECK (balance_after_fen >= 0),
    created_at         TEXT NOT NULL
);

CREATE UNIQUE INDEX uk_fee_payment_detail
ON fee_payment_detail(payment_id, fee_record_id);

CREATE INDEX idx_fee_pay_detail_record
ON fee_payment_detail(fee_record_id, payment_id);

-- ------------------------------------------------------------------ 数据迁移
-- 1) 预置「卸货费」费用项目：站点配置来自原 app_setting 的 unload.<sid>.config
INSERT INTO fee_item (station_id, code, name, doc_scope, calc_unit, default_rate_fen, default_payer,
       required_on_create, required_on_confirm, allow_exempt, enabled, sort_order, remark, created_at, updated_at)
SELECT s.id,
       'unload',
       '卸货费',
       'inbound',
       CASE WHEN json_valid(a.value_json)
                 AND COALESCE(json_extract(a.value_json, '$.weight_basis'), 'net') = 'settlement'
            THEN 'ton_settlement' ELSE 'ton_net' END,
       CASE WHEN json_valid(a.value_json)
            THEN CAST(NULLIF(json_extract(a.value_json, '$.default_rate_fen_per_ton'), 'null') AS INTEGER) END,
       CASE WHEN json_valid(a.value_json)
                 AND json_extract(a.value_json, '$.default_bearer') = 'farmer'
            THEN 'counterparty' ELSE 'station' END,
       CASE WHEN json_valid(a.value_json) AND json_extract(a.value_json, '$.worker_required') = 1
            THEN 1 ELSE 0 END,
       1,
       1,
       CASE WHEN json_valid(a.value_json) AND json_extract(a.value_json, '$.enabled') = 1
            THEN 1 ELSE 0 END,
       0,
       '由原卸货管理迁移',
       COALESCE(a.updated_at, strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00'),
       COALESCE(a.updated_at, strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00')
FROM station s
LEFT JOIN app_setting a ON a.key = 'unload.' || s.id || '.config';

-- 2) 收款对象：原 unload_worker 保留 id
INSERT INTO fee_provider (id, station_id, code, name, provider_type, contact_name, phone, enabled, remark, created_at, updated_at)
SELECT id, station_id, code, name, worker_type, contact_name, phone, enabled, remark, created_at, updated_at
FROM unload_worker;

-- 3) 费率规则：挂到各站「卸货费」项目，方向固定入库
INSERT INTO fee_rate (id, station_id, fee_item_id, doc_kind, variety_id, provider_id, rate_fen, weight_basis,
       enabled, remark, created_at, updated_at)
SELECT r.id, r.station_id, fi.id, 'inbound', r.variety_id, r.worker_id, r.rate_fen_per_ton, r.weight_basis,
       r.enabled, r.remark, r.created_at, r.updated_at
FROM unload_rate r
JOIN fee_item fi ON fi.station_id = r.station_id AND fi.code = 'unload';

-- 4) 费用记录：一磅单一条 → 入库 + 卸货费 一条（保留 id，付款明细外键不变）
INSERT INTO fee_record (id, station_id, doc_kind, doc_id, doc_no, business_date, status,
       fee_item_id, fee_item_name, is_exempt, provider_id, provider_name, variety_id, variety_name,
       payer, weight_basis, weight_01kg, rate_id, rate_source, rate_fen, override_reason,
       amount_fen, deduction_fen, operator_id, confirmed_by, confirmed_at, version, created_at, updated_at, remark)
SELECT ur.id, ur.station_id, 'inbound', ur.order_id, o.order_no, ur.business_date,
       CASE ur.status WHEN 'self' THEN 'exempt' ELSE ur.status END,
       fi.id, fi.name,
       CASE WHEN ur.unload_type = 'self' THEN 1 ELSE 0 END,
       ur.worker_id, ur.worker_name, ur.variety_id, ur.variety_name,
       CASE ur.bearer WHEN 'farmer' THEN 'counterparty' WHEN 'station' THEN 'station' ELSE NULL END,
       ur.weight_basis, ur.weight_01kg, ur.rate_id,
       CASE ur.rate_source WHEN 'worker_rate' THEN 'provider_rate'
                           WHEN 'variety_rate' THEN 'general_rate'
                           WHEN 'station_default' THEN 'item_default'
                           ELSE ur.rate_source END,
       ur.rate_fen_per_ton, ur.override_reason,
       ur.amount_fen, ur.deduction_fen, ur.operator_id, ur.confirmed_by, ur.confirmed_at,
       ur.version, ur.created_at, ur.updated_at, ur.remark
FROM unload_record ur
JOIN weigh_order o ON o.id = ur.order_id
JOIN fee_item fi ON fi.station_id = ur.station_id AND fi.code = 'unload';

-- 5) 付款单与核销明细
INSERT INTO fee_payment (id, station_id, pay_no, request_id, request_payload, provider_id, provider_name,
       amount_fen, method, payer_account_id, trade_no, payer_account_name, payer_bank_name,
       payer_holder_name, payer_account_tail, paid_at, operator_id, remark, status,
       revoked_at, revoked_by, revoke_reason, created_at)
SELECT id, station_id, pay_no, request_id, request_payload, worker_id, worker_name,
       amount_fen, method, payer_account_id, trade_no, payer_account_name, payer_bank_name,
       payer_holder_name, payer_account_tail, paid_at, operator_id, remark, status,
       revoked_at, revoked_by, revoke_reason, created_at
FROM unload_payment;

INSERT INTO fee_payment_detail (id, payment_id, fee_record_id, amount_fen, balance_after_fen, created_at)
SELECT id, payment_id, unload_record_id, amount_fen, balance_after_fen, created_at
FROM unload_payment_detail;

-- 6) 磅单扣款列泛化
ALTER TABLE weigh_order RENAME COLUMN unload_deduction_fen TO fee_deduction_fen;

-- 7) 权限点 unload.* → fee.*（保留现有矩阵的自定义，再删旧点）
INSERT OR IGNORE INTO role_permission (role, permission, granted)
SELECT role, replace(permission, 'unload.', 'fee.'), granted
FROM role_permission WHERE permission LIKE 'unload.%';
DELETE FROM role_permission WHERE permission LIKE 'unload.%';

-- 8) 旧表退场（先拆子表再拆父表）
DROP TABLE unload_payment_detail;
DROP TABLE unload_payment;
DROP TABLE unload_record;
DROP TABLE unload_rate;
DROP TABLE unload_worker;
