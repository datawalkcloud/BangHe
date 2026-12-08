-- ============================================================================
-- 0039_variety_grade.sql —— 等级从写死枚举改为「每个品种各自一套」的可维护字典
--
-- 原先「一等/二等/三等/四等/等外」写死在前端 constants.ts::GRADES 与后端
-- orders.rs::GRADES 两处，且两边一致性没有任何测试钉住（grade 不在 ENUM_SPECS）。
-- 现场问题：红枣要按「通货 / 混枣 / 特级」分级，油料、非粮品类各有各的叫法，
-- 写死的收粮 5 档根本套不上。本表把等级收进「按品种归属」的字典，站长在
-- 「基础档案 › 品种」里就地增删改，系统因此可扩展到收粮以外的品类。
--
-- 完全对齐既有软字典 quick_option（0015）的口径：
--   · 业务表（price_list / weigh_order / qc_report / outbound_order / stock_movement）
--     的 grade 列**照旧是自由 TEXT、不加 CHECK、不引用本表行 id**——历史单据存的是
--     那串文本本身，删字典行不动历史，取价与台账也永不因字典改动而断链。
--   · 本表只提供「某品种当前可选哪些等级 + 展示顺序」，值域校验在应用层按 variety_id 做。
--   · 无软删除四件套：删除即物理删（is_active 只挡住下拉不出现，留作「停用但不删」的中间态）。
--
-- 复合唯一 (variety_id, name) 用具名索引表达（不用内联 UNIQUE），与 §9 具名索引契约一致。
-- ============================================================================

CREATE TABLE IF NOT EXISTS variety_grade (
  id         INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  variety_id INTEGER NOT NULL REFERENCES grain_variety(id),  -- 归属品种；等级按品种各定一套
  name       TEXT    NOT NULL,                               -- 等级名（一等 / 通货 / 混枣…），落库就是这串文本
  sort_order INTEGER NOT NULL DEFAULT 0,                     -- 品种内展示顺序（报表图例、下拉都按它排）
  is_active  INTEGER NOT NULL DEFAULT 1,                     -- 停用只挡住下拉不出现，不动历史
  created_at TEXT    NOT NULL
);

-- 同一品种内等级名唯一；跨品种可重名（小麦的「一等」与红枣的「一等」各行其道）。
CREATE UNIQUE INDEX IF NOT EXISTS uk_variety_grade ON variety_grade (variety_id, name);
-- 取某品种的等级集合（下拉、校验、报表）都按 (variety_id, sort_order) 走。
CREATE INDEX IF NOT EXISTS idx_variety_grade_variety ON variety_grade (variety_id, sort_order);
