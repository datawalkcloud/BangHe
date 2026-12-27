CREATE TABLE party_bank_account (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    party_id INTEGER NOT NULL REFERENCES party(id),
    bank_name TEXT NOT NULL,
    holder TEXT NOT NULL,
    tail TEXT NOT NULL,
    account_no_enc BLOB,
    is_default INTEGER NOT NULL CHECK(is_default IN (0,1)),
    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
    CHECK ((is_default=1 AND account_no_enc IS NULL) OR
           (is_default=0 AND account_no_enc IS NOT NULL))
);
CREATE UNIQUE INDEX uk_party_bank_default ON party_bank_account(party_id)
    WHERE enabled=1 AND is_default=1;
CREATE INDEX idx_party_bank_active ON party_bank_account(party_id,enabled);

-- 默认账号仍由原档案维护，不复制明文。档案换卡时更换行 ID，拒绝旧屏提交。
INSERT INTO party_bank_account(party_id,bank_name,holder,tail,is_default)
SELECT id,trim(coalesce(bank_name,'')),coalesce(nullif(trim(bank_account_name),''),name),
       substr(trim(CAST(bank_account_enc AS TEXT)),-4),1
FROM party WHERE length(trim(CAST(bank_account_enc AS TEXT)))>0;

CREATE TRIGGER party_bank_changed AFTER UPDATE OF bank_name,bank_account_name,bank_account_enc,name ON party
WHEN trim(coalesce(NEW.bank_name,'')) IS NOT trim(coalesce(OLD.bank_name,''))
  OR trim(coalesce(NEW.bank_account_name,'')) IS NOT trim(coalesce(OLD.bank_account_name,''))
  OR trim(CAST(NEW.bank_account_enc AS TEXT)) IS NOT trim(CAST(OLD.bank_account_enc AS TEXT))
  OR NEW.name IS NOT OLD.name
BEGIN
    UPDATE party_bank_account SET enabled=0 WHERE party_id=NEW.id AND is_default=1 AND enabled=1;
    INSERT INTO party_bank_account(party_id,bank_name,holder,tail,is_default)
    SELECT NEW.id,trim(coalesce(NEW.bank_name,'')),coalesce(nullif(trim(NEW.bank_account_name),''),NEW.name),
           substr(trim(CAST(NEW.bank_account_enc AS TEXT)),-4),1
    WHERE length(trim(CAST(NEW.bank_account_enc AS TEXT)))>0;
END;

ALTER TABLE payment_record ADD COLUMN payee_account_id INTEGER REFERENCES party_bank_account(id);
ALTER TABLE payment_record ADD COLUMN payee_bank_name TEXT;
ALTER TABLE payment_record ADD COLUMN payee_holder_name TEXT;
ALTER TABLE payment_record ADD COLUMN payee_account_tail TEXT;
