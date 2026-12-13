-- 0050 收窄 print_log.doc_type 值域：撤下随代收付批次一并废弃的两种票种。
-- 0049 删了批次表、Rust domain::enums::PrintDocType 也去掉了 agency_payment /
-- agency_payment_detail 两个变体；doc_type 的 CHECK 必须跟着收窄，否则
-- scripts/receipt-code/check.ts 的 N3「库里除预留 internal_flow 外每个 doc_type 都得是
-- 真实场景」判红，且枚举三处同源（schema_contract）也会与 Rust 值域对不上。
--
-- print_log 是叶子日志表（无任何入向外键指向它），走 SQLite 标准表重建：
-- 建新表（收紧 CHECK）→ 整表搬行（保 id 不重编号，历史留痕原样）→ 删旧表 → 改名 → 补回索引。
CREATE TABLE print_log_new (
  id            INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  doc_type      TEXT    NOT NULL CHECK (doc_type IN
                    ('weigh_order','quality_report','settlement_voucher','payment_receipt','outbound_order','outbound_voucher','internal_flow','ledger','daily_report')),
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
DROP TABLE print_log;
ALTER TABLE print_log_new RENAME TO print_log;
CREATE INDEX IF NOT EXISTS idx_print_doc  ON print_log(doc_type, doc_id);
CREATE INDEX IF NOT EXISTS idx_print_date ON print_log(printed_at);
