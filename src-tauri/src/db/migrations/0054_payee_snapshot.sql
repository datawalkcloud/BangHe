-- ============================================================================
-- 0054_payee_snapshot.sql —— 把「登记付款那一刻核对到的收款账户」与「制单时推荐的代发组织」钉成快照
--
-- 设计依据：docs/design/briefs/农户签约与粮款代发-产品规划.md §业务规则；本轮复审 audit_24/36/44、audit_16。
--
-- 两张快照，各守一个不变量，都不动钱：
--  1) `settlement.payee_account_name`：售粮人归属到某**代发组织**时，把当时组织档案的
--     户名快照进来（账号快照沿用既有 `settlement.payee_account_enc`）。付款时拿组织档案现值与之比对，
--     只要户名或账号有任何改动（哪怕尾号没变、或只改了户名）→ 拦下重确认，杜绝「核对时是 A 卡/甲户名、
--     实际打款到 B 卡/乙户名」（audit_24 改卡、probe_36 同号换卡、probe_44 改户名）。
--  2) `weigh_order.recommended_org_party_id`：制单时把该户**当时生效**的代发组织落一行快照。结算选「由该组织代发」
--     却没带前端核对值时，以此快照为准判定向、并识别制单→结算之间的换签漂移，不再拿结算当下的新协议静默改判
--     （audit_16：制单显示甲村、中途换签乙村，未复核不得自动归乙村）。
--
-- 全部新列只加不删、可空、DEFAULT NULL；旧库升级后行为不变（缺快照即不比对 / 不据此判定）。
-- 加列不重建表：REFERENCES 默认值恒为 NULL，满足事务内 FK 开启时的 ALTER 约束。
-- ============================================================================

ALTER TABLE settlement  ADD COLUMN payee_account_name TEXT;
ALTER TABLE weigh_order ADD COLUMN recommended_org_party_id INTEGER REFERENCES party(id);
