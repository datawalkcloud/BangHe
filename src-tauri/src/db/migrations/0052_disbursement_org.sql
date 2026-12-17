-- ============================================================================
-- 0052_disbursement_org.sql ——「农户签约与粮款代发」的两张地基表
--
-- 设计依据：docs/design/briefs/农户签约与粮款代发-产品规划.md（首期）＋ 03 §9.37/§9.38。
--
-- 要解决的问题：旧口径里"钱交给谁"和"这笔钱走哪个支付方式"是同一件事——代收主体被建成
--   `payment_method_def`（kind='agency'）的一行叶子，一个村集体＝一种支付方式。村里签了
--   三百户、每县几十个村集体时，方式树被塞满，而且**没有任何地方记录"这户到底和谁签了约、
--   签的哪一期"**：粮站付给村的钱、村发给户的钱、还欠谁多少，三件事挤在一列 agency_method_code 上。
--
-- 本迁移把"主体"与"关系"从"支付方式"里拆出来：
--   · `disbursement_org`：一个 party 的**代发资格**（一行＝一个有资格承接代发的组织）。
--     资格与"它是什么单位"（party.party_type）是两回事，账户三件套继续留在 party 档案里，
--     不复制第二份户名/开户行/账号（§9.6）。
--   · `party_disbursement_contract`：农户与组织之间的**一次签约**（含生效/到期日、协议编号、
--     终止信息与经办）。有效期重叠由 `disbursement.rs::save_contract` 拒绝（SQLite 表达不了
--     区间不重叠，故不建唯一索引，见 §9.38 注）；换签保留旧行、解约只写终止三列，**永不删行**——
--     "这张单当时凭什么算给他代发的"必须翻得回来。
--
-- 刻意**不建**的东西（规划文档 §交付顺序 明确留到后续）：
--   · 组织内部账 / 组织登录：首期只有粮站登记付款。
--   · 发放回执表：回执登记或导入下一轮再评估，现在建表＝拿空表占位，
--     且会把"未核实"这一诚实状态提前压成"已确认"。
--   · 代收批次实体：0049 已撤，规划文档 §对现有实现的调整 再次确认「沿用
--     payment_record.batch_no 与逐票分摊，不恢复批次表」。
--
-- 存量升级（只做**无损**的那一步）：把旧代收方式绑定的主体启用成组织，好让"待核对名单"
--   有地方落；**不据旧默认代收码自动生成任何签约记录**——旧默认值、同名文本、历史收款
--   记录都不能证明签过约（规划文档 §存量升级），签约只能由人在页面上确认。
-- ============================================================================

-- ------------------------------------------------------------ 9.37 代发组织资格
CREATE TABLE IF NOT EXISTS disbursement_org (
  id         INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  party_id   INTEGER NOT NULL UNIQUE REFERENCES party(id),  -- 与农户单位共用一份档案，账户不复制
  township   TEXT,                                        -- 乡镇（列表按它分组；与支付方式分组互不相干）
  village    TEXT,                                        -- 村
  status     TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  remark     TEXT,
  created_at TEXT NOT NULL,
  created_by INTEGER NOT NULL REFERENCES user_account(id),
  updated_at TEXT,
  updated_by INTEGER REFERENCES user_account(id)
);
CREATE INDEX IF NOT EXISTS idx_dis_org_region ON disbursement_org(status, township, village);

-- ------------------------------------------------------------ 9.38 农户代发签约
CREATE TABLE IF NOT EXISTS party_disbursement_contract (
  id              INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  farmer_party_id INTEGER NOT NULL REFERENCES party(id),
  org_party_id    INTEGER NOT NULL REFERENCES party(id),
  effective_date  TEXT NOT NULL,                          -- 粮站本地日期，含当日
  expiry_date     TEXT,                                   -- 含当日；NULL＝长期
  agreement_no    TEXT,
  status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','terminated')),
  terminated_at   TEXT,                                   -- 解约/换签时刻（不是"到期"——到期由日期算出来）
  terminated_by   INTEGER REFERENCES user_account(id),
  terminate_reason TEXT,
  remark          TEXT,
  created_at      TEXT NOT NULL,
  created_by      INTEGER NOT NULL REFERENCES user_account(id),
  updated_at      TEXT,
  updated_by      INTEGER REFERENCES user_account(id),
  -- 到期日不得早于生效日：否则这一行永远是"未生效即过期"的空档，界面上却显示成已签
  CHECK (expiry_date IS NULL OR expiry_date >= effective_date),
  -- 终止三件套要么一起有、要么一起无：只写原因不写时间，履历上就成了"不知谁停的"
  CHECK ((terminated_at IS NULL) = (terminated_by IS NULL)),
  CHECK (status = 'active' OR terminated_at IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_pdc_farmer ON party_disbursement_contract(farmer_party_id, effective_date);
CREATE INDEX IF NOT EXISTS idx_pdc_org    ON party_disbursement_contract(org_party_id, status);

-- ---------------------------------------- 存量：旧代收主体启用为组织（待人工核对签约）
-- 只启用资格、不造签约。旧方式行本身保留（历史流水的 method 码还指着它，§9.36），
-- 停用/删除一律照旧走 payment_methods.rs 的引用闸。
INSERT INTO disbursement_org (party_id, township, village, status, remark, created_at, created_by)
SELECT DISTINCT m.through_party_id, NULL, NULL, 'active',
       '由旧「代收方式」自动启用，尚未核对签约依据',
       strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00',
       (SELECT id FROM user_account ORDER BY id LIMIT 1)
  FROM payment_method_def m
  JOIN party p ON p.id = m.through_party_id
 WHERE m.kind = 'agency'
   AND m.through_party_id IS NOT NULL
   AND p.deleted_at IS NULL
   AND NOT EXISTS (SELECT 1 FROM disbursement_org d WHERE d.party_id = m.through_party_id);
