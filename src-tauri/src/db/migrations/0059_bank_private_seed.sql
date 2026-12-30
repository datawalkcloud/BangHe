-- ============================================================================
-- 0059_bank_private_seed.sql —— 开户银行字典补种「民营银行 → 浙江网商银行股份有限公司」
--
-- 客户要求：总行类别里增加「民营银行」，并把 浙江网商银行股份有限公司 作为其内置网点；
-- 其余银行/网点由用户在「基础档案 › 开户银行」自行维护（bank 表本就是可增删改停用字典）。
--
-- 0046 已应用过，脚本校验和冻结、一字不能改，补种子只能新开脚本。幂等：
--   · 已有同名总行（站长此前自建过「民营银行」）就不再插入，保留其原排序/启停状态；
--   · 网点挂在现存的「民营银行」总行下；该总行下已有同名网点也不重复插。
-- ============================================================================

INSERT INTO bank (parent_id, name, sort_order, is_active, created_at)
SELECT NULL, '民营银行', 230, 1, strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00'
WHERE NOT EXISTS (
  SELECT 1 FROM bank WHERE parent_id IS NULL AND name = '民营银行'
);

INSERT INTO bank (parent_id, name, sort_order, is_active, created_at)
SELECT h.id, '浙江网商银行股份有限公司', 10, 1, strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00'
FROM bank h
WHERE h.parent_id IS NULL
  AND h.name = '民营银行'
  AND NOT EXISTS (
    SELECT 1 FROM bank c WHERE c.parent_id = h.id AND c.name = '浙江网商银行股份有限公司'
  );
