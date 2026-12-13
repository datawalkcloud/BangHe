-- 0047 支付方式注册表 + 代收（重写版）。设计见 docs/design/03 §9.34~§9.36。
-- 思路：支付方式不再写死成枚举，而是数据驱动的注册表 payment_method_def。
--   kind='direct'  内置（现金/银行转账/微信/支付宝/一卡通/挂账核销），is_system=1，不可删改名；
--   kind='agency'  用户自定义「代收」方式，一行＝一个代收渠道/主体（如某村集体），
--                    through_party_id 指向任意 active party，粮站要几个代收方就加几行。
-- 关联一律用稳定 code（字符串），历史 cash/bank… 值零改写，向后兼容。
-- party 重建同时把 village_collective 补进 party_type 值域（代收主体可单独归类）。
-- 由迁移器 foreign_keys=OFF 执行（重建 party/payment_record/print_log，见 FK_OFF_MIGRATIONS）。

-- 0) 依赖 party 的视图先退场，末尾原样建回
DROP VIEW v_payable;
DROP VIEW v_open_order;

-- 1) 注册表：支付方式的唯一权威
CREATE TABLE payment_method_def (
  id                 INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  code               TEXT    NOT NULL UNIQUE,          -- 存进 payment_record.method / settlement.main_method / weigh_order.payment_method 等
  name               TEXT    NOT NULL,                 -- 显示名；自定义方式可改
  kind               TEXT    NOT NULL CHECK (kind IN ('direct','agency')),
  through_party_id   INTEGER REFERENCES party(id),     -- agency 必填：代收主体（任意 party，类型不再受限）
  bank_account_name  TEXT,                             -- agency 收款抬头（建批快照来源）
  bank_name          TEXT,
  bank_account_enc   BLOB,                             -- agency 收款账号密文，沿用档案存储格式
  tone               TEXT    CHECK (tone IN ('success','info','warning','danger','neutral')),
  is_system          INTEGER NOT NULL DEFAULT 0 CHECK (is_system IN (0,1)),  -- 1=内置，不可删/改名
  is_active          INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  sort               INTEGER NOT NULL DEFAULT 0,
  remark             TEXT,
  created_at         TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  created_by         INTEGER NOT NULL REFERENCES user_account(id),
  updated_at         TEXT,
  CHECK (kind = 'direct'
         OR (through_party_id IS NOT NULL
             AND trim(bank_name) <> ''
             AND bank_account_enc IS NOT NULL))
);
CREATE INDEX idx_pmd_kind ON payment_method_def(kind, is_active, sort);

-- 2) 播种内置 6 种（tone 取自原 payments.rs::CHANNELS，配色从此进库不再硬编码）
INSERT INTO payment_method_def (code,name,kind,is_system,is_active,sort,tone,created_at,created_by) VALUES
  ('cash',           '现金',          'direct',1,1,10,'success', datetime('now','localtime'), 1),
  ('bank',           '银行转账',      'direct',1,1,20,'info',    datetime('now','localtime'), 1),
  ('wechat',         '微信',          'direct',1,1,30,'info',    datetime('now','localtime'), 1),
  ('alipay',         '支付宝',        'direct',1,1,40,'warning', datetime('now','localtime'), 1),
  ('transfer',       '社保卡/一卡通',  'direct',1,1,50,'info',    datetime('now','localtime'), 1),
  ('credit_writeoff','挂账核销',      'direct',1,1,60,'neutral', datetime('now','localtime'), 1);

-- 3) party 重建：party_type 补 village_collective；加 bank_account_name + default_agency_method_code
--    （取代上一版草案的 payment_route/village_party_id，不再有把代收绑死村集体的 CHECK）
CREATE TABLE party_new (
  id                    INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  uid                   TEXT    UNIQUE,
  code                  TEXT    UNIQUE,
  name                  TEXT    NOT NULL,
  party_type            TEXT    NOT NULL CHECK (party_type IN
                          ('farmer','large_grower','broker','cooperative','company','village_collective')),
  id_card_no_enc        BLOB,
  id_card_no_fp         TEXT,
  id_card_verified      INTEGER NOT NULL DEFAULT 0,
  phone_enc             BLOB,
  address               TEXT,
  photo_attachment_id   INTEGER REFERENCES attachment(id),
  bank_name             TEXT,
  bank_account_enc      BLOB,
  tax_no                TEXT,
  credit_limit_fen      INTEGER NOT NULL DEFAULT 0,
  default_warehouse_id  INTEGER REFERENCES warehouse(id),
  default_vehicle_no    TEXT,
  last_tare_01kg        INTEGER,
  remark                TEXT,
  status                TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_at            TEXT    NOT NULL,
  created_by            INTEGER NOT NULL REFERENCES user_account(id),
  updated_at            TEXT,
  updated_by            INTEGER REFERENCES user_account(id),
  deleted_at            TEXT,
  bank_account_name     TEXT,
  default_agency_method_code TEXT REFERENCES payment_method_def(code)
);
INSERT INTO party_new (id,uid,code,name,party_type,id_card_no_enc,id_card_no_fp,id_card_verified,phone_enc,address,
  photo_attachment_id,bank_name,bank_account_enc,tax_no,credit_limit_fen,default_warehouse_id,default_vehicle_no,
  last_tare_01kg,remark,status,created_at,created_by,updated_at,updated_by,deleted_at)
SELECT id,uid,code,name,party_type,id_card_no_enc,id_card_no_fp,id_card_verified,phone_enc,address,
  photo_attachment_id,bank_name,bank_account_enc,tax_no,credit_limit_fen,default_warehouse_id,default_vehicle_no,
  last_tare_01kg,remark,status,created_at,created_by,updated_at,updated_by,deleted_at
FROM party;
DROP TABLE party;
ALTER TABLE party_new RENAME TO party;
CREATE INDEX idx_party_name ON party(name);
CREATE INDEX idx_party_type ON party(party_type, status);
CREATE INDEX idx_party_default_method ON party(default_agency_method_code);
DROP INDEX IF EXISTS idx_party_fp;
CREATE UNIQUE INDEX IF NOT EXISTS idx_party_fp
    ON party(id_card_no_fp) WHERE id_card_no_fp IS NOT NULL AND deleted_at IS NULL;
DROP INDEX IF EXISTS uk_party_phone;
CREATE UNIQUE INDEX IF NOT EXISTS uk_party_phone
    ON party(phone_enc) WHERE phone_enc IS NOT NULL AND deleted_at IS NULL;

-- 4) settlement：本单归属的代收方式（仅加列，不重建）
ALTER TABLE settlement ADD COLUMN agency_method_code TEXT REFERENCES payment_method_def(code);
CREATE INDEX idx_settle_agency_method ON settlement(agency_method_code, payment_status);

-- 5) payment_record：method 去闭集 CHECK，改外键到注册表。整表重建（保 id/pay_no 审计流水原样）。
DROP INDEX IF EXISTS idx_pay_method;
DROP INDEX IF EXISTS idx_pay_date;
DROP INDEX IF EXISTS idx_pay_settle;
CREATE TABLE payment_record_new (
  id            INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  pay_no        TEXT    NOT NULL UNIQUE,
  settlement_id INTEGER REFERENCES settlement(id),
  order_id      INTEGER REFERENCES weigh_order(id),      -- 支持不合并时按单直接付款
  amount_fen    INTEGER NOT NULL CHECK (amount_fen > 0),
  method        TEXT    NOT NULL REFERENCES payment_method_def(code),  -- 原闭集值域约束已去掉，接受任意注册码
  trade_no      TEXT,
  payee_name    TEXT,
  account_enc   BLOB,
  paid_at       TEXT    NOT NULL,
  operator_id   INTEGER NOT NULL REFERENCES user_account(id),
  voucher_no    TEXT,
  reversed      INTEGER NOT NULL DEFAULT 0,
  remark        TEXT,
  created_at    TEXT    NOT NULL,
  created_by    INTEGER NOT NULL REFERENCES user_account(id),
  batch_no      TEXT,
  CHECK (settlement_id IS NOT NULL OR order_id IS NOT NULL)
);
INSERT INTO payment_record_new (id,pay_no,settlement_id,order_id,amount_fen,method,trade_no,payee_name,
  account_enc,paid_at,operator_id,voucher_no,reversed,remark,created_at,created_by,batch_no)
SELECT id,pay_no,settlement_id,order_id,amount_fen,method,trade_no,payee_name,
  account_enc,paid_at,operator_id,voucher_no,reversed,remark,created_at,created_by,batch_no
FROM payment_record;
DROP TABLE payment_record;
ALTER TABLE payment_record_new RENAME TO payment_record;
CREATE INDEX idx_pay_settle ON payment_record(settlement_id);
CREATE INDEX idx_pay_date   ON payment_record(paid_at);
CREATE INDEX idx_pay_method ON payment_record(method, paid_at);

-- 6) print_log：doc_type CHECK 补入代付两类单据，整表重建（审计流水保 id 不换号）
CREATE TABLE print_log_new (
  id            INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  doc_type      TEXT    NOT NULL CHECK (doc_type IN
                    ('weigh_order','quality_report','settlement_voucher','payment_receipt','outbound_order','outbound_voucher','agency_payment','agency_payment_detail','internal_flow','ledger','daily_report')),
  doc_id        INTEGER NOT NULL,
  doc_no        TEXT    NOT NULL,
  copies        INTEGER NOT NULL DEFAULT 1,
  paper         TEXT    NOT NULL,
  printer_name  TEXT    NOT NULL,
  channel       TEXT    NOT NULL CHECK (channel IN ('preview','pdf_silent','raw')),
  is_reprint    INTEGER NOT NULL DEFAULT 0,
  authorized_by INTEGER REFERENCES user_account(id),
  result        TEXT    NOT NULL CHECK (result IN ('success','failed')),
  error_msg     TEXT,
  rendered_json TEXT,
  printed_at    TEXT    NOT NULL,
  operator_id   INTEGER NOT NULL
);
INSERT INTO print_log_new (id, doc_type, doc_id, doc_no, copies, paper, printer_name, channel,
       is_reprint, authorized_by, result, error_msg, rendered_json, printed_at, operator_id)
SELECT id, doc_type, doc_id, doc_no, copies, paper, printer_name, channel,
       is_reprint, authorized_by, result, error_msg, rendered_json, printed_at, operator_id
FROM print_log;
DROP INDEX IF EXISTS idx_print_doc;
DROP INDEX IF EXISTS idx_print_date;
DROP TABLE print_log;
ALTER TABLE print_log_new RENAME TO print_log;
CREATE INDEX IF NOT EXISTS idx_print_doc  ON print_log(doc_type, doc_id);
CREATE INDEX IF NOT EXISTS idx_print_date ON print_log(printed_at);

-- 7) 代收批次主表：按「代收方式」归集（method_code 取代 village_party_id，payee_name 取代 village_name）
CREATE TABLE agency_payment (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  agency_no             TEXT    NOT NULL UNIQUE,
  station_id            INTEGER NOT NULL REFERENCES station(id),
  method_code           TEXT    NOT NULL REFERENCES payment_method_def(code),  -- kind='agency'
  payee_name            TEXT    NOT NULL,                 -- 代收主体名快照
  bank_account_name     TEXT    NOT NULL,
  bank_name             TEXT    NOT NULL,
  bank_account_enc      BLOB    NOT NULL,                 -- 收款账号快照
  total_fen             INTEGER NOT NULL CHECK(total_fen>0),
  farmer_count          INTEGER NOT NULL CHECK(farmer_count>0),
  settlement_count      INTEGER NOT NULL CHECK(settlement_count>0),
  order_count           INTEGER NOT NULL CHECK(order_count>0),
  status                TEXT    NOT NULL DEFAULT 'pending'
                          CHECK (status IN ('pending','paid','cancelled','reversed')),
  trade_no              TEXT,
  paid_at               TEXT,
  paid_by               INTEGER REFERENCES user_account(id),
  receipt_attachment_id INTEGER REFERENCES attachment(id),
  remark                TEXT,
  created_at            TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  created_by            INTEGER NOT NULL REFERENCES user_account(id),
  cancelled_at          TEXT,
  cancelled_by          INTEGER REFERENCES user_account(id),
  cancel_reason         TEXT
);
CREATE INDEX idx_agency_payment_method  ON agency_payment(method_code, status);
CREATE INDEX idx_agency_payment_station ON agency_payment(station_id, status);

-- 8) 代收批次明细：一行一个结算单
CREATE TABLE agency_payment_item (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  agency_payment_id INTEGER NOT NULL REFERENCES agency_payment(id),
  settlement_id     INTEGER NOT NULL REFERENCES settlement(id),
  settle_no         TEXT    NOT NULL,
  party_id          INTEGER NOT NULL REFERENCES party(id),        -- 农户
  party_name        TEXT    NOT NULL,
  bank_account_name TEXT    NOT NULL,
  bank_name         TEXT    NOT NULL,
  bank_account_enc  BLOB    NOT NULL,
  amount_fen        INTEGER NOT NULL CHECK(amount_fen>0),
  payment_record_id INTEGER UNIQUE REFERENCES payment_record(id),
  is_active         INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  seq               INTEGER NOT NULL,
  created_at        TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  orders_json       TEXT    NOT NULL
);
CREATE UNIQUE INDEX idx_api_active_settlement ON agency_payment_item(settlement_id) WHERE is_active = 1;
CREATE UNIQUE INDEX idx_api_batch_seq         ON agency_payment_item(agency_payment_id, seq);
CREATE UNIQUE INDEX uk_agency_trade           ON agency_payment(station_id, trade_no) WHERE status='paid';

-- 9) 视图原样建回（定义与迁移 0017 一致，不引用被删/改列）
CREATE VIEW v_open_order AS
SELECT o.*, p.name AS party_name, v.name AS variety_name,
       CAST((julianday('now') - julianday(COALESCE(o.tare_at, o.gross_at, o.registered_at))) * 24 * 60 AS INTEGER) AS stuck_minutes
FROM weigh_order o
JOIN party p ON p.id = o.party_id
LEFT JOIN grain_variety v ON v.id = o.variety_id
WHERE o.status NOT IN ('archived','voided','reversed','rejected');
CREATE VIEW v_payable AS
SELECT s.id, s.settle_no, s.party_id, p.name, s.payable_fen, s.paid_fen,
       s.payable_fen - s.paid_fen AS unpaid_fen, s.settled_at,
       CAST((julianday('now') - julianday(s.settled_at)) * 24 AS INTEGER) AS unpaid_hours
FROM settlement s JOIN party p ON p.id = s.party_id
WHERE s.status = 'normal' AND s.payment_status <> 'paid';
