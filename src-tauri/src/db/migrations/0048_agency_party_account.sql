-- 代收方式只关联档案。旧方式独有的账户保留供核对，不覆盖档案，也不用于新批次。
-- 迁移器在事务外关闭外键，保持其他表对 payment_method_def(code) 的引用。
CREATE TEMP TABLE pmd_saved AS SELECT * FROM payment_method_def;
CREATE TEMP TABLE pmd_seq AS SELECT seq FROM sqlite_sequence WHERE name='payment_method_def';
DROP TABLE payment_method_def;
CREATE TABLE payment_method_def (
  id                 INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  code               TEXT NOT NULL UNIQUE,
  name               TEXT NOT NULL,
  kind               TEXT NOT NULL CHECK (kind IN ('direct','agency')),
  through_party_id   INTEGER REFERENCES party(id),
  legacy_bank_account_name TEXT,
  legacy_bank_name TEXT,
  legacy_bank_account_enc BLOB,
  tone               TEXT CHECK (tone IN ('success','info','warning','danger','neutral')),
  is_system          INTEGER NOT NULL DEFAULT 0 CHECK (is_system IN (0,1)),
  is_active          INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  sort               INTEGER NOT NULL DEFAULT 0,
  remark             TEXT,
  created_at         TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  created_by         INTEGER NOT NULL REFERENCES user_account(id),
  updated_at         TEXT,
  CHECK (kind = 'direct' OR through_party_id IS NOT NULL)
);
INSERT INTO payment_method_def
SELECT id,code,name,kind,through_party_id,bank_account_name,bank_name,bank_account_enc,
       tone,is_system,is_active,sort,remark,created_at,created_by,updated_at FROM pmd_saved;
UPDATE sqlite_sequence SET seq=max(seq,coalesce((SELECT seq FROM pmd_seq),0))
WHERE name='payment_method_def';
CREATE INDEX idx_pmd_kind ON payment_method_def(kind, is_active, sort);
DROP TABLE pmd_saved;
DROP TABLE pmd_seq;
