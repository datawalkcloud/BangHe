-- 0037_dot241_division.sql —— 241 针式连续纸的纸张等分（纵向切纸高度）
--
-- 241 纸按纵向切成整张 279.4mm / 二等分 139.7mm / 三等分 93.1mm，
-- 装哪一种是站点当前纸张的属性（与一次打几份无关）。新增键只 INSERT OR IGNORE：
-- 老库的默认二等分与 PAPER_SPEC.dot241 原来写死的 140mm 等价，升级不改现场值。

INSERT OR IGNORE INTO app_setting (key, value_json, value_type, description, updated_at) VALUES
  ('print_dot241_division', '"half"', 'string', '241 针式连续纸等分：full 整张 / half 二等分 / third 三等分', strftime('%Y-%m-%dT%H:%M:%f','now','localtime') || '+08:00');
