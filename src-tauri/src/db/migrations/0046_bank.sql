-- ============================================================================
-- 0046_bank.sql —— 「开户行」从自由文本升级成可维护的银行级联字典
--
-- 现场建议（农户档案）：开户行做成下拉选择，银行信息分级联维护。
-- 级联就两级：总行（中国农业银行）→ 支行网点（中国农业银行西华县支行）。
-- 更深一级（分理处）对付款与迎检没有意义，不做。
--
-- 做法（与品种分类 variety_category 同一套软字典纪律）：
--   · `bank` 是候选字典：`parent_id IS NULL` 是总行，非空是其下属网点；
--   · 档案归属哪家行，仍写回 `party.bank_name`（自由 TEXT，存选中那一行的名字本身）——
--     业务表存文本、不引用字典行 id，删字典行不动历史，付款导出与票面永不因字典改动断链；
--   · 种子灌全国主要银行总行（大型商业/股份制/政策性/农商农信），网点名单地差异大，
--     由站长在「基础档案 › 开户银行」里往对应总行下添加。
--
-- 老数据兼容：bank_name 里已经手录过的值照常显示与保存（下拉认不中时回落成手录框），
-- 不做回填——谁的开户行在本地字典里没有对应行，是常态而不是脏数据。
-- ============================================================================

CREATE TABLE IF NOT EXISTS bank (
  id         INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  parent_id  INTEGER,                           -- NULL＝总行；非空＝该总行下的网点（只此两级）
  name       TEXT    NOT NULL,                  -- 落库即这串文本（网点填全称，如「中国农业银行西华县支行」）
  sort_order INTEGER NOT NULL DEFAULT 0,        -- 同级内展示顺序（下拉按它排）
  is_active  INTEGER NOT NULL DEFAULT 1,        -- 停用只挡住下拉不出现，不动历史
  created_at TEXT    NOT NULL,
  FOREIGN KEY (parent_id) REFERENCES bank (id) ON DELETE CASCADE
);

-- 同级不重名。SQLite 的唯一索引不挡 NULL，总行层（parent_id IS NULL）的重名由
-- Rust 侧 save_bank 用 COALESCE 条件兜住，这里只把网点层钉死。
CREATE UNIQUE INDEX IF NOT EXISTS uk_bank_child ON bank (parent_id, name) WHERE parent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_bank_parent ON bank (parent_id, sort_order, name);

-- ---------------------------------------------------------------- 总行种子
-- 按「收粮站最常遇到」排序：农发行/农信/邮储/农行是售粮结算四大主力，放最前。
INSERT INTO bank (parent_id, name, sort_order, is_active, created_at)
VALUES
  (NULL, '中国农业发展银行',       10,  1, strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00'),
  (NULL, '农村信用社/农村商业银行', 20,  1, strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00'),
  (NULL, '中国邮政储蓄银行',       30,  1, strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00'),
  (NULL, '中国农业银行',           40,  1, strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00'),
  (NULL, '中国工商银行',           50,  1, strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00'),
  (NULL, '中国建设银行',           60,  1, strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00'),
  (NULL, '中国银行',               70,  1, strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00'),
  (NULL, '交通银行',               80,  1, strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00'),
  (NULL, '招商银行',               90,  1, strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00'),
  (NULL, '中信银行',              100,  1, strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00'),
  (NULL, '兴业银行',              110,  1, strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00'),
  (NULL, '浦发银行',              120,  1, strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00'),
  (NULL, '民生银行',              130,  1, strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00'),
  (NULL, '光大银行',              140,  1, strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00'),
  (NULL, '华夏银行',              150,  1, strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00'),
  (NULL, '平安银行',              160,  1, strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00'),
  (NULL, '广发银行',              170,  1, strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00'),
  (NULL, '恒丰银行',              180,  1, strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00'),
  (NULL, '浙商银行',              190,  1, strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00'),
  (NULL, '渤海银行',              200,  1, strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00'),
  (NULL, '城市商业银行',          210,  1, strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00'),
  (NULL, '村镇银行',              220,  1, strftime('%Y-%m-%dT%H:%M:%f', 'now', 'localtime') || '+08:00');
