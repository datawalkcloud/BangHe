-- ============================================================================
-- 0060_unload.sql —— 卸货管理（按吨计工人卸货费）
--
-- 来源：docs/design/briefs/卸货管理-开发设计与验收.md §5
-- 五张新表 + weigh_order 一列 + 卸货权限默认授权：
--   1) unload_worker          工人/班组档案
--   2) unload_rate            卸货单价（按品种、方式、可选工人）
--   3) unload_record          每车作业（一磅单一条，pending/confirmed/self/voided）
--   4) unload_payment         工费付款单（UL 前缀，request_id 幂等）
--   5) unload_payment_detail  付款核销明细（逐车分配与余额快照）
--   6) weigh_order.unload_deduction_fen（合计扣款中属于农户代扣的部分）
--   7) role_permission 补种 6 个 unload.* 权限点（INSERT OR IGNORE，不覆盖自定义矩阵）
--
-- 口径：金额/单价为分，重量为 0.1kg 整数；业务历史外键一律禁止级联删除；
-- 历史磅单新增列默认为 0，不补作业、不拆旧扣款。
-- ============================================================================

CREATE TABLE unload_worker (
    id                       INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    station_id               INTEGER NOT NULL REFERENCES station(id),
    code                     TEXT NOT NULL,
    name                     TEXT NOT NULL,
    worker_type              TEXT NOT NULL CHECK (worker_type IN ('person', 'team')),
    contact_name             TEXT,
    phone                    TEXT,
    enabled                  INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    remark                   TEXT,
    created_at               TEXT NOT NULL,
    updated_at               TEXT NOT NULL,

    CHECK (length(trim(code)) > 0),
    CHECK (length(trim(name)) > 0)
);

CREATE UNIQUE INDEX uk_unload_worker_code
ON unload_worker(station_id, code);

CREATE INDEX idx_unload_worker_list
ON unload_worker(station_id, enabled, name);

CREATE TABLE unload_rate (
    id                INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    station_id        INTEGER NOT NULL REFERENCES station(id),
    variety_id        INTEGER NOT NULL REFERENCES grain_variety(id),
    worker_id         INTEGER REFERENCES unload_worker(id),
    unload_type       TEXT NOT NULL CHECK (unload_type IN ('manual', 'machine')),
    rate_fen_per_ton  INTEGER NOT NULL CHECK (rate_fen_per_ton > 0),
    weight_basis      TEXT NOT NULL CHECK (weight_basis IN ('net', 'settlement')),
    enabled           INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    remark            TEXT,
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL
);

-- 两个部分唯一索引：仅启用规则参与唯一性，通用价与工人专属价各自独立
CREATE UNIQUE INDEX uk_unload_rate_general
ON unload_rate(station_id, variety_id, unload_type)
WHERE enabled = 1 AND worker_id IS NULL;

CREATE UNIQUE INDEX uk_unload_rate_worker
ON unload_rate(station_id, variety_id, unload_type, worker_id)
WHERE enabled = 1 AND worker_id IS NOT NULL;

CREATE INDEX idx_unload_rate_lookup
ON unload_rate(station_id, enabled, variety_id, unload_type, worker_id);

CREATE TABLE unload_record (
    id                 INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    station_id         INTEGER NOT NULL REFERENCES station(id),
    order_id           INTEGER NOT NULL UNIQUE REFERENCES weigh_order(id),
    business_date      TEXT NOT NULL,
    status             TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'self', 'voided')),
    unload_type        TEXT NOT NULL CHECK (unload_type IN ('unset', 'manual', 'machine', 'self')),
    worker_id          INTEGER REFERENCES unload_worker(id),
    worker_name        TEXT,
    variety_id         INTEGER REFERENCES grain_variety(id),
    variety_name       TEXT,
    bearer             TEXT CHECK (bearer IS NULL OR bearer IN ('station', 'farmer', 'self')),
    weight_basis       TEXT CHECK (weight_basis IS NULL OR weight_basis IN ('net', 'settlement')),
    weight_01kg        INTEGER CHECK (weight_01kg IS NULL OR weight_01kg > 0),
    rate_id            INTEGER REFERENCES unload_rate(id),
    rate_source        TEXT CHECK (rate_source IS NULL OR rate_source IN
                       ('worker_rate', 'variety_rate', 'station_default', 'override')),
    rate_fen_per_ton   INTEGER CHECK (rate_fen_per_ton IS NULL OR rate_fen_per_ton > 0),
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

    -- pending 不存预估为应付；选自理后保持 pending 直到粮款结算才转 self
    CHECK (status <> 'pending' OR (amount_fen = 0 AND deduction_fen = 0)),
    CHECK (status <> 'confirmed' OR (
        worker_id IS NOT NULL
        AND variety_id IS NOT NULL
        AND unload_type IN ('manual', 'machine')
        AND bearer IN ('station', 'farmer')
        AND weight_basis IS NOT NULL
        AND weight_01kg > 0
        AND rate_fen_per_ton > 0
        AND amount_fen > 0
        AND confirmed_by IS NOT NULL
        AND confirmed_at IS NOT NULL
    )),
    CHECK (status <> 'self' OR (
        unload_type = 'self'
        AND bearer = 'self'
        AND worker_id IS NULL
        AND rate_fen_per_ton IS NULL
        AND amount_fen = 0
        AND deduction_fen = 0
    )),
    CHECK (deduction_fen <= amount_fen),
    CHECK (status <> 'confirmed' OR bearer <> 'farmer' OR deduction_fen = amount_fen),
    CHECK (status <> 'confirmed' OR bearer <> 'station' OR deduction_fen = 0),
    CHECK (rate_source IS NULL OR rate_source <> 'override' OR override_reason IS NOT NULL)
);

CREATE INDEX idx_unload_record_status_date
ON unload_record(station_id, status, business_date);

CREATE INDEX idx_unload_record_worker_date
ON unload_record(station_id, worker_id, business_date);

CREATE TABLE unload_payment (
    id                  INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    station_id          INTEGER NOT NULL REFERENCES station(id),
    pay_no              TEXT NOT NULL UNIQUE,
    request_id          TEXT NOT NULL,
    request_payload     TEXT NOT NULL,
    worker_id           INTEGER NOT NULL REFERENCES unload_worker(id),
    worker_name         TEXT NOT NULL,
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

CREATE UNIQUE INDEX uk_unload_payment_request
ON unload_payment(station_id, request_id);

CREATE INDEX idx_unload_payment_worker_date
ON unload_payment(station_id, worker_id, paid_at);

CREATE INDEX idx_unload_payment_account_date
ON unload_payment(payer_account_id, paid_at);

CREATE TABLE unload_payment_detail (
    id                 INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    payment_id         INTEGER NOT NULL REFERENCES unload_payment(id),
    unload_record_id   INTEGER NOT NULL REFERENCES unload_record(id),
    amount_fen         INTEGER NOT NULL CHECK (amount_fen > 0),
    balance_after_fen  INTEGER NOT NULL CHECK (balance_after_fen >= 0),
    created_at         TEXT NOT NULL
);

CREATE UNIQUE INDEX uk_unload_payment_detail
ON unload_payment_detail(payment_id, unload_record_id);

CREATE INDEX idx_unload_pay_detail_record
ON unload_payment_detail(unload_record_id, payment_id);

-- 合计扣款里由农户承担的部分；原有 deduction_fee_fen 始终是合计，历史单为 0
ALTER TABLE weigh_order
ADD COLUMN unload_deduction_fen INTEGER NOT NULL DEFAULT 0
CHECK (unload_deduction_fen >= 0 AND unload_deduction_fen <= deduction_fee_fen);

-- 卸货管理权限点（与 rbac.rs::PERMISSION_CATALOG、src/lib/rbac-defaults.ts 同源）
INSERT OR IGNORE INTO role_permission (role, permission, granted) VALUES
  ('station_master', 'unload.manage', 1),
  ('station_master', 'unload.assign', 1),
  ('station_master', 'unload.rate_override', 1),
  ('station_master', 'unload.view', 1),
  ('station_master', 'unload.pay', 1),
  ('station_master', 'unload.revoke', 1),
  ('weigher', 'unload.assign', 1),
  ('cashier', 'unload.view', 1),
  ('cashier', 'unload.pay', 1);
