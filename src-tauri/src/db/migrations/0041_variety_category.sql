-- ============================================================================
-- 0041_variety_category.sql —— 把「类别」从写死预设升级成可维护的分类字典
--
-- 现场建议（「大果」）：品种应该能进行多级分类，多品种的情况下统计汇总方便。
-- 例：苹果 → 富士 / 元帅 / 国光。两级即可。
--
-- 做法（与等级字典 variety_grade 同一套软字典范式）：
--   · `variety_category` 是「类别」这一级的**可维护候选字典**（站长在「基础档案 › 品种分类」增删改停用）；
--   · 品种归属哪一类，仍写回 `grain_variety.category`（自由 TEXT，存类别名本身）——
--     与 `grade` 完全同构：业务表存文本、不引用字典行 id，删字典行不动历史、票面永不因字典改动断链；
--   · 报表按 `category` 文本 roll-up（多品种先看类别合计）。
--
-- 刻意**不新增 parent_id 外键**：那样会与既有 `category` 并存成两个分类概念（重复轮子）。
-- 类别就是上级，品种就是叶子，两级靠 category 分组即成立。
--
-- 票面「货物类别」那一格（orders.rs 读 v.category）一字不动，已打过的票面输出不变。
--
-- 存量兼容：把现有 `grain_variety.category` 的去重非空值灌成字典行（主粮/杂粮/油料/其它…），
--   这样升级后「品种分类」页与品种「类别」下拉一上来就有内容，与从前票面所见一致。
-- ============================================================================

CREATE TABLE IF NOT EXISTS variety_category (
  id         INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  name       TEXT    NOT NULL,                  -- 类别名（主粮 / 苹果…），落库即这串文本
  sort_order INTEGER NOT NULL DEFAULT 0,        -- 类别展示顺序（下拉、报表 roll-up 都按它排）
  is_active  INTEGER NOT NULL DEFAULT 1,        -- 停用只挡住下拉不出现，不动历史
  created_at TEXT    NOT NULL
);

-- 类别名全局唯一（与 grade「同品种内唯一」不同：类别是跨品种共用的一级）。
CREATE UNIQUE INDEX IF NOT EXISTS uk_variety_category ON variety_category (name);
-- 取类别集合（下拉、报表分组）按 (sort_order, name) 走。
CREATE INDEX IF NOT EXISTS idx_variety_category_sort ON variety_category (sort_order, name);

-- 用现有品种 category 的去重非空值回填字典，向后兼容：升级后老品种的类别与从前完全一样。
INSERT INTO variety_category (name, sort_order, is_active, created_at)
SELECT x.name,
       ROW_NUMBER() OVER (ORDER BY x.name) * 10,
       1,
       strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00'
FROM (SELECT DISTINCT category AS name FROM grain_variety WHERE deleted_at IS NULL AND category IS NOT NULL AND category <> '') x;
