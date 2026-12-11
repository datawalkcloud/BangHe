-- ============================================================================
-- 0043_party_field.sql —— 往来单位档案的「自定义字段」字典 + 档案值
--
-- 现场要求：农户档案要能加自己的字段（所属村集体经济组织、主要农作物、种植面积…），
-- 而且这些字段本身要能在数据字典里维护，不是我们替全国粮站预先定义好的。
--
-- 与既有三张软字典（`quick_option` §9.27 / `variety_grade` §9.29 / `variety_category` §9.30）
-- 的**同与不同**：
--   · 同：`is_active` 只挡住表单不出现，绝不改动历史；写入走站长岗 `setting.write` 并留审计。
--   · 不同：那三张的业务列是自由 TEXT、把字典项文本**直接写进业务行**，所以字典行怎么删都不动历史。
--     自定义字段的值必须挂在具体档案上（一字段一值、要能改能筛），所以这里**确实需要**一张值表，
--     并且值表按 `field_id` 引用字段定义——删字段定义会牵连到值，见下面删除口径。
--
-- 刻意**不做**的两件事：
--   1. 不给字段另设英文 `key`。三张软字典都靠 `name`/`label` 文本本身认人（§9.29/§9.30），
--      多一个键只会让站长建档时凭空多填一格；档案值认的是 `field_id`，改名不影响已存的值。
--   2. 不把字典候选再拆一张表。`dict_values` 内联一列 JSON 数组，与 `grain_variety.enabled_indicators_json`
--      同一写法（§9.8）。等真出现「字典项要带排序/停用/备注」再拆，现在拆是提前付复杂度。
--
-- 值一律存进 `value_text` 一列（数字、日期也存文本）：读的时候按 `data_type` 现格式化，
-- 省掉「number 列存 real 还是整数倍」的归一逻辑，也让字段类型改动不必重建列。
-- 这是**档案**表，不是台账：档案值可以被就地改写，不存在历史快照语义。
--
-- 删除口径：删字段定义**级联删掉所有档案上的该值**（`ON DELETE CASCADE`），理由是不留无人认领的孤儿行；
-- 「想保留已填数据」的正确做法是「停用」（`is_active=0`：表单里不再出现，详情页与 CSV 照旧展示）。
-- 服务层因此也允许物理删，并在删除前数一遍受影响档案数写进审计，让站长看得见自己抹了什么。
--
-- 无种子：首装是空表，站长在「基础档案 › 档案自定义字段」自己加。
-- ============================================================================

CREATE TABLE IF NOT EXISTS party_field (
  id           INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  label        TEXT    NOT NULL,                 -- 字段名（所属村集体经济组织…），进表单/详情/CSV 表头
  data_type    TEXT    NOT NULL CHECK (data_type IN
                 ('text','textarea','number','date','select','bool')),
  unit         TEXT,                             -- 数字单位后缀（亩 / 公斤…），仅展示，不参与存储换算
  dict_values  TEXT,                             -- data_type='select' 的候选，JSON 字符串数组；其它类型忽略
  party_types  TEXT    NOT NULL,                 -- 挂在哪些身份上，JSON 字符串数组（§9.6 五类里的一项或多项）
  required     INTEGER NOT NULL DEFAULT 0,       -- 建档必填：只在档案表单拦，不进磅单闸门
  sort_order   INTEGER NOT NULL DEFAULT 0,       -- 表单与详情页的字段顺序
  is_active    INTEGER NOT NULL DEFAULT 1,       -- 停用＝表单不出现，已填的值原样保留并可展示/导出
  created_at   TEXT    NOT NULL
);

-- 字段名在启用行内不许重复：两张同名字段在表单里根本分不开。
-- 走部分唯一索引（同 §9.6 `idx_party_fp` 的写法），停用的旧名不挡新建。
CREATE UNIQUE INDEX IF NOT EXISTS uk_party_field_label ON party_field (label) WHERE is_active = 1;
CREATE INDEX IF NOT EXISTS idx_party_field_sort ON party_field (is_active, sort_order, id);

-- 一张档案的一个字段一行值。主键即「同档同字段唯一」，写入走 UPSERT。
CREATE TABLE IF NOT EXISTS party_field_value (
  party_id   INTEGER NOT NULL REFERENCES party(id) ON DELETE CASCADE,
  field_id   INTEGER NOT NULL REFERENCES party_field(id) ON DELETE CASCADE,
  value_text TEXT    NOT NULL,
  updated_at TEXT    NOT NULL,
  PRIMARY KEY (party_id, field_id)
);

-- 「按字段值反查档案」与「整表取某字段的值去拼 CSV」都从 field_id 进；
-- 档案侧的读取走主键前缀 party_id，不必再建第二条索引。
CREATE INDEX IF NOT EXISTS idx_party_field_value_field ON party_field_value (field_id, value_text);
