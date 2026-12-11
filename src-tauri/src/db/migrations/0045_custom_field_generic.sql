-- ============================================================================
-- 0045_custom_field_generic.sql —— 自定义字段泛化成「按对象分」的一张字典
--
-- 0043/0044 那两张表叫 `party_field`，表名、外键、`party_types` 这一列全都专属农户单位。
-- 现场要的是「左侧按对象分，每个对象都能加自己的栏」（照云效「项目 / 工作项」那层结构），
-- 所以字段字典必须带上**是哪个对象**这一维，否则每接一个对象就要再抄一张表、
-- 再抄一遍 CRUD / 校验 / 小票绑定 / 导出拼列——判据会长成 N 份，早晚分叉。
--
-- 两列替掉原来 party 专属的东西：
--   · `entity` —— 对象码，取**表名**（`party` / `warehouse` / `storage_slot` / `variety` /
--     `weigh_order`…）。与 `weigh_record.doc_kind`、`print_log.doc_type` 同一套说法：
--     值就是表名，不再发明第二套别名。本轮只有 `party` 真接通，其余对象在界面上灰显。
--   · `scope_values` —— 替掉 `party_types`。它说的是"这个对象内部，这一栏出现在哪些子集上"：
--     对 `party` 是 §9.6 的五类身份，对单据将来可以是方向/状态之类，含义由该对象自己解释。
--     空数组 = 不限子集。仍是 JSON 文本列、不加 CHECK（同 0043 对 `party_types` 的取舍）。
--
-- **id 原样搬过去，一条都不重新编号**。这是这次迁移最要紧的一条：小票模板里存的是
-- `cf:<字段id>` 绑定（05 §9.1），重新编号等于把所有已发布模板的绑定悄悄指到别的字段上——
-- 用户看不出票变了，但数字对不上人。`INSERT ... SELECT id, ...` 保号，
-- `custom_field_value.field_id` 同样原样搬。
--
-- `entity_id` 是**多态列**，建不了外键（一个整数可能指 party.id、也可能指 warehouse.id）。
-- 这是泛化的代价，必须显式补回来：
--   · 写值时服务层校验 `entity` 与字段定义的 `entity` 一致（`custom_fields.rs`），
--     否则一张仓房的值能挂到农户身上。
--   · 删字段定义时**手工删值**（原来的 `ON DELETE CASCADE` 没了）。漏掉这一步会留下
--     没人认领的孤儿行——`custom_field.delete` 的审计里照旧记受影响条数。
--   · 硬删业务行时同理。本轮只有 `party`，而 `party_delete` 是软删（§9.6 `deleted_at`），
--     值行留着是给恢复用的；将来接 `storage_slot`（`delete_slot` 是物理删）必须一并清。
--
-- 旧表搬完就 DROP：留着会有两份字段字典，界面上用哪份、审计记哪张表，全是分叉点。
-- 先删子表 `party_field_value` 再删父表 `party_field`，顺序反了外键会拦。
-- ============================================================================

CREATE TABLE IF NOT EXISTS custom_field (
  id            INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  entity        TEXT    NOT NULL,                 -- 对象码 = 表名：party / warehouse / storage_slot / variety …
  label         TEXT    NOT NULL,                 -- 字段名（所属村集体经济组织…），进表单/详情/表头/票面
  data_type     TEXT    NOT NULL CHECK (data_type IN
                    ('text','textarea','number','date','select','bool')),
  unit          TEXT,                             -- 数字单位后缀（亩 / 公斤…），仅展示，不参与存储换算
  dict_values   TEXT,                             -- data_type='select' 的候选，JSON 字符串数组；其它类型忽略
  scope_values  TEXT    NOT NULL,                 -- 该对象内部的子集清单，JSON 字符串数组；空 = 不限
  required      INTEGER NOT NULL DEFAULT 0,       -- 建档必填：只在档案表单拦，不进磅单闸门
  sort_order    INTEGER NOT NULL DEFAULT 0,       -- 表单与详情页的字段顺序
  is_active     INTEGER NOT NULL DEFAULT 1,       -- 停用＝表单不出现，已填的值原样保留并可展示/导出
  created_at    TEXT    NOT NULL,
  created_by    INTEGER REFERENCES user_account(id), -- 建档人，NULL＝0044 之前建的那批，作者不详
  description   TEXT                              -- 这栏该填什么；建档表单那一格的提示吃它
);

-- 同一对象里不许重名（两张同名字段在表单里根本分不开）；跨对象可以重名
-- （仓房的「备注」与农户的「备注」是两回事）。走部分唯一索引，停用的旧名不挡新建。
CREATE UNIQUE INDEX IF NOT EXISTS uk_custom_field_label ON custom_field (entity, label) WHERE is_active = 1;
CREATE INDEX IF NOT EXISTS idx_custom_field_entity ON custom_field (entity, is_active, sort_order, id);

-- 一个对象行的一栏值。`entity` 冗余存一份：读某一行的全部字段值时不必先 join 字段定义
-- （建档表单、详情、列表、CSV 都是这个形状），代价由服务层的一致性校验兜住。
CREATE TABLE IF NOT EXISTS custom_field_value (
  entity     TEXT    NOT NULL,
  entity_id  INTEGER NOT NULL,
  field_id   INTEGER NOT NULL REFERENCES custom_field(id),
  value_text TEXT    NOT NULL,
  updated_at TEXT    NOT NULL,
  PRIMARY KEY (entity, entity_id, field_id)
);

-- 「按字段反查对象」与「整表取某字段的值去拼 CSV / 铺列表列」都从 field_id 进。
CREATE INDEX IF NOT EXISTS idx_custom_field_value_field ON custom_field_value (field_id, value_text);

-- 搬数据：id 逐条原样保留（见头注那条绑定契约）
INSERT INTO custom_field (id, entity, label, data_type, unit, dict_values, scope_values, required, sort_order,
                          is_active, created_at, created_by, description)
SELECT id, 'party', label, data_type, unit, dict_values, party_types, required, sort_order,
       is_active, created_at, created_by, description
  FROM party_field;

INSERT INTO custom_field_value (entity, entity_id, field_id, value_text, updated_at)
SELECT 'party', party_id, field_id, value_text, updated_at
  FROM party_field_value;

DROP TABLE IF EXISTS party_field_value;
DROP TABLE IF EXISTS party_field;
