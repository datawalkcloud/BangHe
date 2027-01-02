-- 0069_print_custom_papers.sql —— 自定义纸型登记表（激光 / 喷墨 / 241 针式队列机可登记的尺寸纸）
--
-- 纸的 id 自带几何（custom:<宽>x<高>，mm），几何不在这里；这一项只存「id → 名称」，给设备中心
-- 纸型下拉、打印模板纸张标签页与预览说明用的叫法。json 数组：[{"id":"custom:210x140","name":"收购磅单二联"}]。
-- 新键只 INSERT OR IGNORE，老库升级后是一张空表，现场要自定义纸再去登记。

INSERT OR IGNORE INTO app_setting (key, value_json, value_type, description, updated_at) VALUES
  ('print_custom_papers', '[]', 'json', '自定义纸型登记表：[{id:"custom:宽x高", name}]，激光/喷墨/针式队列机可登记', strftime('%Y-%m-%dT%H:%M:%f','now','localtime') || '+08:00');
