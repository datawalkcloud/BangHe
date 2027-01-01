-- 0068_product_profiles.sql —— 品种升级为「商品」：商品主档扩展 + 进货/销售可选画像
--
-- 兼容优先（不动老用户数据与老单据）：
--   * 商品主档仍落在 grain_variety（id/variety_id 全部沿用，历史单据与已存打印模板不断）；
--   * 新增 kind / base_unit / purchase_enabled / sale_enabled 四个主档列，存量全部给保守默认值：
--       kind='raw'（原料）、base_unit='kg'、purchase_enabled=1、sale_enabled=1；
--     老站点的进货、销售下拉与现有流程行为完全不变；
--   * 进货画像与销售画像各建一张 1:0..1 扩展表，按 product_id 挂到商品主档；
--     存量品种一律回填：进货画像 qc_required=1（与旧行为一致：要求勾选检测项），
--     销售画像 sale_mode='weight'（旧销售默认按重量，按件/按袋仍由出库单选择）；
--   * grain_variety 上旧的粮食质检/扣包列继续保留并双写，兼容旧备份、旧查询与历史档案。

ALTER TABLE grain_variety ADD COLUMN kind TEXT NOT NULL DEFAULT 'raw' CHECK (kind IN ('raw', 'finished', 'byproduct', 'goods'));
ALTER TABLE grain_variety ADD COLUMN base_unit TEXT NOT NULL DEFAULT 'kg' CHECK (base_unit IN ('kg', 'piece', 'bag'));
ALTER TABLE grain_variety ADD COLUMN purchase_enabled INTEGER NOT NULL DEFAULT 1 CHECK (purchase_enabled IN (0, 1));
ALTER TABLE grain_variety ADD COLUMN sale_enabled INTEGER NOT NULL DEFAULT 1 CHECK (sale_enabled IN (0, 1));

-- 进货画像：只对参与进货/收购的商品生效。粮食质检与扣量字段从主档原样复制，非粮商品可不填。
CREATE TABLE IF NOT EXISTS product_purchase_profile (
  product_id                  INTEGER NOT NULL PRIMARY KEY REFERENCES grain_variety(id) ON DELETE CASCADE,
  qc_required                 INTEGER NOT NULL DEFAULT 1 CHECK (qc_required IN (0, 1)),
  std_moisture_001pct         INTEGER,
  std_impurity_001pct         INTEGER,
  std_unsound_001pct          INTEGER,
  std_bulk_density            INTEGER,
  reject_moisture_001pct      INTEGER,
  enabled_indicators_json     TEXT    NOT NULL DEFAULT '[]',
  default_package_deduct_01kg INTEGER NOT NULL DEFAULT 0,
  default_package_deduct_001pct INTEGER,
  created_at                  TEXT    NOT NULL,
  updated_at                  TEXT
);

-- 销售画像：只对参与销售/出库的商品生效。按重量或按件（按袋）销售、默认袋型与单件重量。
CREATE TABLE IF NOT EXISTS product_sale_profile (
  product_id                INTEGER NOT NULL PRIMARY KEY REFERENCES grain_variety(id) ON DELETE CASCADE,
  sale_mode                 TEXT    NOT NULL DEFAULT 'weight' CHECK (sale_mode IN ('weight', 'piece')),
  default_bag_type_id       INTEGER REFERENCES bag_type(id),
  default_piece_weight_01kg INTEGER CHECK (default_piece_weight_01kg IS NULL OR default_piece_weight_01kg > 0),
  created_at                TEXT    NOT NULL,
  updated_at                TEXT
);

INSERT OR IGNORE INTO product_purchase_profile (
  product_id, qc_required,
  std_moisture_001pct, std_impurity_001pct, std_unsound_001pct,
  std_bulk_density, reject_moisture_001pct,
  enabled_indicators_json, default_package_deduct_01kg, default_package_deduct_001pct,
  created_at, updated_at
)
SELECT id, 1,
       std_moisture_001pct, std_impurity_001pct, std_unsound_001pct,
       std_bulk_density, reject_moisture_001pct,
       COALESCE(NULLIF(enabled_indicators_json, ''), '[]'),
       COALESCE(default_package_deduct_01kg, 0), default_package_deduct_001pct,
       created_at, updated_at
  FROM grain_variety;

INSERT OR IGNORE INTO product_sale_profile (
  product_id, sale_mode, default_bag_type_id, default_piece_weight_01kg, created_at, updated_at
)
SELECT id, 'weight', NULL, NULL, created_at, updated_at
  FROM grain_variety;

CREATE INDEX IF NOT EXISTS idx_product_purchase_enabled ON grain_variety (purchase_enabled, is_active);
CREATE INDEX IF NOT EXISTS idx_product_sale_enabled ON grain_variety (sale_enabled, is_active);
CREATE INDEX IF NOT EXISTS idx_product_sale_bag_type ON product_sale_profile (default_bag_type_id);
