-- ============================================================================
-- 0040_seed_variety_grades.sql —— 给升级前已存在的品种灌入原写死的 5 档等级
--
-- 0039 建表后，若字典为空，老品种的等级下拉会空、校验会全拒——现网直接瘫。
-- 这里按 0001 起就写死在代码里的那 5 档（constants.ts::GRADES / orders.rs::GRADES
-- 逐字一致），给每个「未删除」品种各灌一份，向后兼容：升级后老品种的等级与从前
-- 完全一样，站长再按需增删（红枣加「通货 / 混枣」等）。新建品种由后端
-- `save_variety` 走同一份默认模板自动补齐，不靠本脚本。
--
-- 用 CROSS JOIN 一份常量表 × 现有品种，幂等性交给迁移校验和（本脚本只跑一次）。
-- ============================================================================

INSERT INTO variety_grade (variety_id, name, sort_order, is_active, created_at)
SELECT v.id, x.name, x.ord, 1,
       strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00'
FROM grain_variety v
CROSS JOIN (
  SELECT '一等' AS name, 1 AS ord UNION ALL
  SELECT '二等', 2 UNION ALL
  SELECT '三等', 3 UNION ALL
  SELECT '四等', 4 UNION ALL
  SELECT '等外', 5
) x
WHERE v.deleted_at IS NULL;
