-- 0049 砍掉「代收付批次」整套实体，代收退化为结算单上的支付方式。
-- 设计依据：docs/design/03 §9.36 payment_method_def 注册表保留（kind='agency' 仍是
-- 路由的唯一真身），settlement.agency_method_code / payee_name 保留。
-- 原先叠加的批次头 + 明细 + 状态机 + DF 单号 + 银行快照 + 回单 + 冲销属过度设计，
-- 「有清单就行」——待付代收票改在「付款挂账」按支付方式筛选，逐单/按人付款。
--
-- 这两张表只彼此引用（agency_payment_item → agency_payment），settlement /
-- payment_record / party 都不 FK 进它们（payment_record.batch_no 是自由文本，留原样
-- 无害），故直接物理删除即可，无需重建别表、无需 FK_OFF。先删子表再删主表。
DROP TABLE IF EXISTS agency_payment_item;
DROP TABLE IF EXISTS agency_payment;

-- payment_record.method 仍外键到 payment_method_def(code)；代收方式被历史流水/结算
-- 引用时依旧走 payment_methods.rs 的停用闸，与本迁移无关。
