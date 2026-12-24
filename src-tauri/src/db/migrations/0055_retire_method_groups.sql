-- ============================================================================
-- 0055_retire_method_groups.sql —— 支付方式「分组树」退场
--
-- 背景：0051 加 parent_id / kind='group' 的唯一动机写在它自己的头注释里——"一县数百个代收
--   主体、付款人只认字不打字，怎么分组就怎么逐级点"。0052/0053 把"这户的钱交给谁"搬进
--   `disbursement_org` + `party_disbursement_contract` + `settlement.payee_choice` 之后，
--   代收叶子在结算、补付、批量付款三处都已选不到（`allowAgency` 全为 false），级联里只剩
--   内置直付渠道。分组没有了可分的东西，「新增分组」与拖拽归组成了纯摆设。
--
-- 只清数据、不动表结构：`payment_method_def` 被 `party.default_agency_method_code` 与
--   `settlement.agency_method_code` 外键指向，重建它得关外键；而 `parent_id` 列与 kind 值域里的
--   'group' 留在库里不挡任何读写——代码侧已不再产生这两个值（payment_methods.rs 的 save 直接拒）。
--   历史单据引用的一直是叶子的稳定 code，与 parent_id 无关，故本迁移对资金链零改写。
--
-- 两条顺序与一处保险：
--   ① 先把所有子节点（含子分组）提到顶层，再删分组行，否则自引用 parent_id 会留下悬挂；
--   ② 分组行正常永不被引用（它不可选为付款方式），但**万一**有脏行指着它，FK 会让整段迁移回滚、
--      把库永久卡在 0054——开机白屏那种。所以 DELETE 带 NOT EXISTS 保险：真被引用的分组留下，
--      界面侧（PaymentMethodsPage）也按 kind<>'group' 过滤，残留行不会露出来。
--   ③ 存量代收行**原样保留**：流水与旧凭证还靠它反查当初的代收主体（disbursement.rs 的待核对
--      名单），要不要停用由人在「支付方式」页决定，迁移不替用户做这个决定。
-- ============================================================================

UPDATE payment_method_def SET parent_id = NULL WHERE parent_id IS NOT NULL;

DELETE FROM payment_method_def
 WHERE kind = 'group'
   AND NOT EXISTS (SELECT 1 FROM party p          WHERE p.default_agency_method_code = payment_method_def.code)
   AND NOT EXISTS (SELECT 1 FROM settlement s     WHERE s.main_method = payment_method_def.code
                                                OR s.agency_method_code = payment_method_def.code)
   AND NOT EXISTS (SELECT 1 FROM payment_record r WHERE r.method = payment_method_def.code)
   AND NOT EXISTS (SELECT 1 FROM weigh_order o    WHERE o.payment_method = payment_method_def.code);
