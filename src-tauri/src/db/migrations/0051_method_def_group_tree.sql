-- ============================================================================
-- 0051_method_def_group_tree.sql —— 自定义支付方式支持多级分组（级联点选）
--
-- 背景：付款人只认字、不打字；一县数百个代收主体、一个乡镇常辖两三村。把
--   「付款方式」做成用户自建的分组树——怎么分组，结算/付款时就怎么逐级点。
-- 最小、可停、不动历史资金链：
--   · 加自引用 parent_id（NULL＝顶层）；kind 值域加 'group'（纯分组节点，
--     不可选为付款方式、不带 through_party_id）。代收/直付叶子语义不变（§9.36）。
--   · 结算/流水引用的永远是叶子稳定 code（agency 行）；重划分组只动 parent_id，
--     历史单据零影响。code 建后不可变、被引用叶子禁改 through_party_id 由
--     payment_methods.rs 的 referenced() 闸守（本迁移不改这些逻辑）。
--   · 按站点可选用：不建 group 的站点，结构与行为与 0048 完全一致。
-- 本表被 party / settlement / payment_record 的 FK 引用 → 走表重建，故登记进
--   FK_OFF_MIGRATIONS（执行器事务外关外键）；code 原样保留，post_checks 无悬挂。
-- ============================================================================

CREATE TEMP TABLE pmd_saved AS SELECT * FROM payment_method_def;
CREATE TEMP TABLE pmd_seq  AS SELECT seq FROM sqlite_sequence WHERE name='payment_method_def';

-- 表体重建。三条约束：
--   ① agency 叶子必须绑代收主体（direct/group 不强制）；② group 是纯分组节点，
--   不得带 through_party_id；③ 内置 6 种都是 direct 直付渠道，分组节点必为用户建
--   （is_system=0）。注意：枚举值域只在下面 `kind IN (...)` 一处出现，勿在此之外
--   再写 `kind IN (...)`——schema_contract 靠这一处解析 kind 值域。
DROP TABLE payment_method_def;
CREATE TABLE payment_method_def (
  id                 INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  code               TEXT NOT NULL UNIQUE,
  name               TEXT NOT NULL,
  kind               TEXT NOT NULL CHECK (kind IN ('direct','agency','group')),
  through_party_id   INTEGER REFERENCES party(id),
  parent_id          INTEGER REFERENCES payment_method_def(id),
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
  CHECK (kind <> 'agency' OR through_party_id IS NOT NULL),
  CHECK (kind <> 'group' OR through_party_id IS NULL),
  CHECK (is_system = 0 OR kind = 'direct')
);

-- 历史行原样搬回：一条不重新编号、code 不变、parent_id 一律 NULL（顶层）
INSERT INTO payment_method_def
  (id,code,name,kind,through_party_id,parent_id,legacy_bank_account_name,legacy_bank_name,legacy_bank_account_enc,
   tone,is_system,is_active,sort,remark,created_at,created_by,updated_at)
SELECT id,code,name,kind,through_party_id,NULL,legacy_bank_account_name,legacy_bank_name,legacy_bank_account_enc,
   tone,is_system,is_active,sort,remark,created_at,created_by,updated_at
FROM pmd_saved;

UPDATE sqlite_sequence SET seq=max(seq,coalesce((SELECT seq FROM pmd_seq),0))
WHERE name='payment_method_def';

CREATE INDEX idx_pmd_kind   ON payment_method_def(kind, is_active, sort);
CREATE INDEX idx_pmd_parent ON payment_method_def(parent_id) WHERE parent_id IS NOT NULL;

DROP TABLE pmd_saved;
DROP TABLE pmd_seq;
