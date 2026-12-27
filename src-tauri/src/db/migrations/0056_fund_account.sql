-- ============================================================================
-- 0056_fund_account.sql —— 企业资金账户（付款账户）与付款流水快照
--
-- 现状：payment_record 已记「怎么付的」(method)、「付到哪里」(payee_* / account_enc /
--   trade_no)，但没有回答「从哪里付的」。粮食收购企业有多个银行账户，对账要按账户
--   核对；付款时必须明确资金从哪个账户支出，历史单据还要保留当时的账户快照。
-- 本次只加表/加列/加索引，不动任何既有列与数据：
--   1) 新增 `fund_account`：企业自有资金账户档案（银行转账/现金/微信/支付宝等，按
--      method_code 关联 `payment_method_def`；银行账户要求账户性质、开户行、户名、
--      加密存储的完整账号与四位尾号；每种支付方式最多一个启用中的默认账户）。
--   2) 扩展 `payment_record`：5 个可空列（id + 4 个快照），历史流水保持 NULL，界面
--      显示「未登记」；新增账户可按 (payer_account_id, paid_at) 查付款明细。
-- 完整账号 `account_no_enc` 以 AES-256-GCM 密文落库（密钥在 AppDataDir 的
--   fund_account.key，首次保存账户时生成），不收进备份、不经任何读接口回传。
-- 本设计按「一个本地账套一个核算主体」；将来多公司核算再补公司归属列。
-- ============================================================================

CREATE TABLE fund_account (
    id                INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    code              TEXT NOT NULL UNIQUE,
    name              TEXT NOT NULL,

    method_code       TEXT NOT NULL
                      REFERENCES payment_method_def(code),

    bank_account_type TEXT
                      CHECK (bank_account_type IN (
                          'basic',
                          'general',
                          'special',
                          'temporary',
                          'other'
                      )),

    bank_name         TEXT,
    account_name      TEXT,
    account_no_enc    BLOB,
    account_tail      TEXT,

    is_default        INTEGER NOT NULL DEFAULT 0
                      CHECK (is_default IN (0, 1)),

    enabled           INTEGER NOT NULL DEFAULT 1
                      CHECK (enabled IN (0, 1)),

    sort_order        INTEGER NOT NULL DEFAULT 0,
    remark            TEXT,

    created_at        TEXT NOT NULL,
    created_by        INTEGER NOT NULL REFERENCES user_account(id),
    updated_at        TEXT,
    updated_by        INTEGER REFERENCES user_account(id),

    CHECK (length(trim(code)) > 0),
    CHECK (length(trim(name)) > 0),

    CHECK (is_default = 0 OR enabled = 1),

    CHECK (
        method_code <> 'bank'
        OR (
            bank_account_type IS NOT NULL
            AND length(trim(coalesce(bank_name, ''))) > 0
            AND length(trim(coalesce(account_name, ''))) > 0
            AND account_no_enc IS NOT NULL
            AND length(account_no_enc) > 0
            AND account_tail IS NOT NULL
            AND account_tail GLOB '[0-9][0-9][0-9][0-9]'
        )
    ),

    CHECK (
        method_code = 'bank'
        OR bank_account_type IS NULL
    )
);

-- 每种支付方式最多一个默认账户（只对启用行生效；停用时把 is_default 清零）
CREATE UNIQUE INDEX uk_fund_account_default
ON fund_account(method_code)
WHERE is_default = 1 AND enabled = 1;

-- 按支付方式查询可用账户（付款弹窗与维护页共用）
CREATE INDEX idx_fund_account_method
ON fund_account(method_code, enabled, sort_order);

ALTER TABLE payment_record
ADD COLUMN payer_account_id INTEGER
REFERENCES fund_account(id);

ALTER TABLE payment_record
ADD COLUMN payer_account_name TEXT;

ALTER TABLE payment_record
ADD COLUMN payer_bank_name TEXT;

ALTER TABLE payment_record
ADD COLUMN payer_holder_name TEXT;

ALTER TABLE payment_record
ADD COLUMN payer_account_tail TEXT;

CREATE INDEX idx_pay_payer_account
ON payment_record(payer_account_id, paid_at);
