-- ============================================================================
-- 0058_rbac_defaults.sql —— 启用 RBAC：灌入岗位权限矩阵出厂默认授权
-- 来源：docs/design/03 §9.5 role_permission（0001 建表，一直空表）。
--
-- 出厂默认与改版前的硬编码角色名单一致（`src/store/session.ts` 的 PERMISSIONS +
-- 后端各命令角色常量），另含本次新增的四个权限点：
--   order.post_settle / card.manage / card.admin / party.bank
-- 之后站长可在「系统与审计 → 员工与岗位 → 岗位权限矩阵」里自由勾选，
-- 程序升级新增权限点时再开新迁移补种，不覆盖用户已改过的行（INSERT OR IGNORE）。
-- ============================================================================

-- 站长：全量权限
INSERT OR IGNORE INTO role_permission (role, permission, granted) VALUES
  ('station_master', 'order.create', 1),
  ('station_master', 'order.void', 1),
  ('station_master', 'order.delete', 1),
  ('station_master', 'order.reverse', 1),
  ('station_master', 'order.destination', 1),
  ('station_master', 'order.grade', 1),
  ('station_master', 'order.variety', 1),
  ('station_master', 'order.post_settle', 1),
  ('station_master', 'tare.override', 1),
  ('station_master', 'price.edit', 1),
  ('station_master', 'price.override', 1),
  ('station_master', 'qc.save', 1),
  ('station_master', 'weigh.capture', 1),
  ('station_master', 'weigh.manual', 1),
  ('station_master', 'settle.create', 1),
  ('station_master', 'settle.credit', 1),
  ('station_master', 'settle.revoke', 1),
  ('station_master', 'pay.record', 1),
  ('station_master', 'outbound.create', 1),
  ('station_master', 'outbound.void', 1),
  ('station_master', 'outbound.reverse', 1),
  ('station_master', 'print', 1),
  ('station_master', 'reprint', 1),
  ('station_master', 'setting.write', 1),
  ('station_master', 'data.export', 1),
  ('station_master', 'disburse.org', 1),
  ('station_master', 'disburse.contract', 1),
  ('station_master', 'disburse.designate', 1),
  ('station_master', 'backup.manage', 1),
  ('station_master', 'backup.restore', 1),
  ('station_master', 'device.manage', 1),
  ('station_master', 'card.manage', 1),
  ('station_master', 'card.admin', 1),
  ('station_master', 'party.bank', 1);

-- 登记员
INSERT OR IGNORE INTO role_permission (role, permission, granted) VALUES
  ('registrar', 'order.create', 1),
  ('registrar', 'order.void', 1),
  ('registrar', 'order.variety', 1),
  ('registrar', 'outbound.create', 1),
  ('registrar', 'print', 1),
  ('registrar', 'disburse.contract', 1),
  ('registrar', 'card.manage', 1);

-- 磅员（含 2026-12 起兼做化验录入 qc.save）
INSERT OR IGNORE INTO role_permission (role, permission, granted) VALUES
  ('weigher', 'order.create', 1),
  ('weigher', 'order.void', 1),
  ('weigher', 'order.variety', 1),
  ('weigher', 'qc.save', 1),
  ('weigher', 'weigh.capture', 1),
  ('weigher', 'weigh.manual', 1),
  ('weigher', 'price.override', 1),
  ('weigher', 'settle.credit', 1),
  ('weigher', 'outbound.create', 1),
  ('weigher', 'print', 1),
  ('weigher', 'card.manage', 1);

-- 化验员（质检）
INSERT OR IGNORE INTO role_permission (role, permission, granted) VALUES
  ('inspector', 'order.grade', 1),
  ('inspector', 'order.variety', 1),
  ('inspector', 'qc.save', 1),
  ('inspector', 'print', 1);

-- 值仓
INSERT OR IGNORE INTO role_permission (role, permission, granted) VALUES
  ('keeper', 'order.destination', 1),
  ('keeper', 'data.export', 1),
  ('keeper', 'outbound.create', 1),
  ('keeper', 'outbound.void', 1),
  ('keeper', 'outbound.reverse', 1),
  ('keeper', 'print', 1),
  ('keeper', 'card.manage', 1);

-- 出纳
INSERT OR IGNORE INTO role_permission (role, permission, granted) VALUES
  ('cashier', 'order.grade', 1),
  ('cashier', 'order.variety', 1),
  ('cashier', 'data.export', 1),
  ('cashier', 'settle.create', 1),
  ('cashier', 'settle.credit', 1),
  ('cashier', 'pay.record', 1),
  ('cashier', 'print', 1),
  ('cashier', 'disburse.designate', 1),
  ('cashier', 'backup.manage', 1);

-- 查询/只读岗
INSERT OR IGNORE INTO role_permission (role, permission, granted) VALUES
  ('viewer', 'data.export', 1);
