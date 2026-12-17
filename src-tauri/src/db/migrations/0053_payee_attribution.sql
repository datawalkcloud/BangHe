-- ============================================================================
-- 0053_payee_attribution.sql —— 把"这笔钱付给谁"从支付方式里剥出来，落到单据与流水上
--
-- 设计依据：docs/design/briefs/农户签约与粮款代发-产品规划.md §对现有实现的调整。
--
-- 结算单侧加三列（§9.16）：售粮人 `party_id` 永远不变（"这一车是谁的粮"是事实），
--   另存**收款选择** `payee_choice`、**拟收款方** `payee_party_id`、**依据哪份签约** `contract_id`。
--   三档必须能区分开：`unset`＝付款时再定（进待付但不算任何组织的待付）、
--   `self`＝本单付本人（不解除签约）、`org`＝由该组织代发（只进待付清单，不记支出）。
--
-- 流水侧加两列（§9.18）：`method` 从此写**实际渠道**（bank/cash/…），不再借用
--   kind='agency' 那批伪方式码；"钱进了谁的账户"由 `payee_party_id` + 已有的
--   `payee_name`/`account_enc` 快照回答，`payee_purpose` 分清本人直付与代付粮款。
--   于是"粮站已付按实际收款方与付款时间汇总"不再需要拿方式名去猜主体。
--
-- 全部新列**只加不删、可空**（除带 DEFAULT 的 payee_choice），旧库升级后：
--   · 已付款流水、原方式码、凭证名称与金额一字不动（规划文档 §存量升级）；
--   · 下面的回填只是**还原当初那笔账的收款主体**——判据取当时那条方式行绑定的
--     `through_party_id`（被引用后禁改，见 payment_methods.rs 的 referenced 闸），
--     **不拿当前签约反推历史**，`contract_id` 一律留 NULL；
--   · 回填后 `payee_choice='org' AND contract_id IS NULL` 就是"已指定组织但缺签约依据"
--     的复核名单，由 `disbursement.rs::review_list` 现算，不额外造状态列。
--
-- 加列不重建表：新列的 REFERENCES 默认值恒为 NULL，满足事务内 FK 开启时的 ALTER 约束，
--   因此不必登记进 FK_OFF_MIGRATIONS（重跑一遍全量迁移即可复现）。
-- ============================================================================

-- ------------------------------------------------------------- 结算单：收款选择
ALTER TABLE settlement ADD COLUMN payee_choice TEXT NOT NULL DEFAULT 'unset'
  CHECK (payee_choice IN ('unset','self','org'));
ALTER TABLE settlement ADD COLUMN payee_party_id INTEGER REFERENCES party(id);
ALTER TABLE settlement ADD COLUMN contract_id INTEGER REFERENCES party_disbursement_contract(id);

-- ------------------------------------------------------------- 流水：实际收款方
ALTER TABLE payment_record ADD COLUMN payee_party_id INTEGER REFERENCES party(id);
ALTER TABLE payment_record ADD COLUMN payee_purpose TEXT
  CHECK (payee_purpose IN ('self','agency'));

-- ------------------------------------------------------------ 回填：结算单归属
-- 先一律按"收款方＝售粮人本人"铺开，再把旧代收方式能解析出主体的那批改判成组织。
-- 顺序不能反：第二条依赖第一条件没写过的行仍为 NULL 才不对（这里用 agency_method_code 判定，
-- 与 payee_party_id 无关，反了会把解析不出主体的旧代收票误判成"付给本人"）。
UPDATE settlement
   SET payee_party_id = party_id,
       payee_choice   = 'self'
 WHERE agency_method_code IS NULL;

UPDATE settlement
   SET payee_party_id = (SELECT m.through_party_id FROM payment_method_def m
                          WHERE m.code = settlement.agency_method_code AND m.kind = 'agency'),
       payee_choice   = 'org'
 WHERE agency_method_code IS NOT NULL
   AND EXISTS (SELECT 1 FROM payment_method_def m
                WHERE m.code = settlement.agency_method_code AND m.kind = 'agency'
                  AND m.through_party_id IS NOT NULL);

-- 解析不出代收主体的极少数旧单（方式行被删/绑空）不进上面两条，于是保持加列时的 DEFAULT
-- 'unset' 且 payee_party_id 为 NULL——正是"付款那一刻重新确认收款方"，宁可不给推荐，
-- 不可猜错主体。`agency_method_code` 原样留着供展示（规划文档 §对现有实现的调整 末行）。

-- ------------------------------------------------------------ 回填：流水收款方
-- ① 方式码本身就是代收（kind='agency'）→ 该代收主体是实际收款方。
UPDATE payment_record
   SET payee_purpose  = 'agency',
       payee_party_id = (SELECT m.through_party_id FROM payment_method_def m
                          WHERE m.code = payment_record.method AND m.kind = 'agency')
 WHERE EXISTS (SELECT 1 FROM payment_method_def m
                WHERE m.code = payment_record.method AND m.kind = 'agency'
                  AND m.through_party_id IS NOT NULL);

-- ② 方式码是直付渠道、但那张结算单归在代收方式下（旧"选代收即登记付款"那批的兄弟路径）
--    → 收款主体取结算单归属的代收主体。
UPDATE payment_record
   SET payee_purpose  = 'agency',
       payee_party_id = (SELECT m.through_party_id FROM settlement s
                          JOIN payment_method_def m ON m.code = s.agency_method_code
                         WHERE s.id = payment_record.settlement_id AND m.kind = 'agency')
 WHERE payee_party_id IS NULL
   AND EXISTS (SELECT 1 FROM settlement s
                JOIN payment_method_def m ON m.code = s.agency_method_code
               WHERE s.id = payment_record.settlement_id AND m.kind = 'agency'
                 AND m.through_party_id IS NOT NULL);

-- ③ 其余（现金/本人转账/挂账核销，以及解析不出代收主体的历史行）→ 收款方＝售粮人。
--    解析不出主体的行留 NULL 而不是硬塞本人：那种票"钱到底给了谁"库里没证据，
--    界面按 §对现有实现的调整 的口径显示「历史代收，渠道未记录」。
UPDATE payment_record
   SET payee_purpose  = 'self',
       payee_party_id = COALESCE(
           (SELECT s.party_id FROM settlement s WHERE s.id = payment_record.settlement_id),
           (SELECT o.party_id FROM weigh_order o WHERE o.id = payment_record.order_id))
 WHERE payee_party_id IS NULL;

-- ------------------------------------------------------------------- 检索索引
-- 组织待付清单：按收款主体取未清单据（只覆盖新口径的 org 行，旧代收票仍按方式码筛）
CREATE INDEX IF NOT EXISTS idx_settle_payee ON settlement(payee_party_id, payment_status) WHERE payee_choice = 'org';
-- 组织已付汇总 / 分户清单反查原汇总单
CREATE INDEX IF NOT EXISTS idx_pay_payee    ON payment_record(payee_party_id, paid_at);
