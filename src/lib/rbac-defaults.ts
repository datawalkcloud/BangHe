/**
 * RBAC 出厂默认权限矩阵 + 权限目录（前端镜像）。
 *
 * 真相两份必须同源：
 *  - 后端：`src-tauri/src/rbac.rs` 的 `PERMISSION_CATALOG` + 迁移
 *    `0058_rbac_defaults.sql` 的默认授权（桌面端实际执行按库里的 `role_permission`）；
 *  - 前端：本文件（浏览器预览 mock、演示登录、加载失败兜底）。
 *
 * 新增权限点：这里加 `PERMISSIONS` 键与 `PERMISSION_LABELS` 中文名 + 后端 `rbac.rs` 目录
 * + 新迁移补种默认授权；`tests/schema_contract.rs` 等契约测试会盯着键名漂移。
 */
import type { Role } from "@/lib/constants";

/** 与 Rust `domain::enums::Role::VALUES` 同序 */
export const ROLE_KEYS: Role[] = [
  "station_master",
  "registrar",
  "weigher",
  "inspector",
  "keeper",
  "cashier",
  "viewer",
];

/** 出厂默认授权（仅作演示/兜底；桌面端以库里 role_permission 为准） */
export const PERMISSIONS: Record<string, Role[]> = {
  "order.create": ["station_master", "registrar", "weigher"],
  "order.void": ["station_master", "registrar", "weigher"],
  "order.delete": ["station_master"],
  "order.reverse": ["station_master"],
  "order.destination": ["station_master", "keeper"],
  "order.grade": ["station_master", "inspector", "cashier"],
  "order.variety": ["station_master", "registrar", "weigher", "inspector", "cashier"],
  "order.post_settle": ["station_master"],
  "tare.override": ["station_master"],
  "price.edit": ["station_master"],
  "price.override": ["station_master", "weigher"],
  "qc.save": ["station_master", "inspector", "weigher"],
  "weigh.capture": ["station_master", "weigher"],
  "weigh.manual": ["station_master", "weigher"],
  "settle.create": ["station_master", "cashier"],
  "settle.credit": ["station_master", "cashier", "weigher"],
  "settle.revoke": ["station_master"],
  "pay.record": ["station_master", "cashier"],
  "outbound.create": ["station_master", "keeper", "registrar", "weigher"],
  "outbound.void": ["station_master", "keeper"],
  "outbound.reverse": ["station_master", "keeper"],
  "stock.transfer.create": ["station_master", "keeper"],
  "stock.transfer.reverse": ["station_master"],
  "stock.count.create": ["station_master", "keeper"],
  "stock.count.reverse": ["station_master"],
  "stock.loss.create": ["station_master", "keeper"],
  "stock.loss.reverse": ["station_master"],
  "processing.manage": ["station_master", "keeper", "weigher"],
  "processing.reverse": ["station_master"],
  "print": ["station_master", "registrar", "weigher", "inspector", "keeper", "cashier"],
  "reprint": ["station_master"],
  "setting.write": ["station_master"],
  "data.export": ["station_master", "cashier", "viewer", "keeper"],
  "disburse.org": ["station_master"],
  "disburse.contract": ["station_master", "registrar"],
  "disburse.designate": ["station_master", "cashier"],
  "backup.manage": ["station_master", "cashier"],
  "backup.restore": ["station_master"],
  "device.manage": ["station_master"],
  "card.manage": ["station_master", "registrar", "weigher", "keeper"],
  "card.admin": ["station_master"],
  "party.bank": ["station_master"],
  "fee.manage": ["station_master"],
  "fee.assign": ["station_master", "weigher"],
  "fee.rate_override": ["station_master"],
  "fee.view": ["station_master", "cashier"],
  "fee.pay": ["station_master", "cashier"],
  "fee.revoke": ["station_master"],
};

/** 权限点中文名（与 Rust `PERMISSION_CATALOG` 逐字一致） */
export const PERMISSION_LABELS: Record<string, string> = {
  "order.create": "制单与登记",
  "order.void": "作废磅单",
  "order.delete": "物理删除磅单",
  "order.reverse": "红冲",
  "order.destination": "登记入仓去向",
  "order.grade": "调整等级",
  "order.variety": "调整品种",
  "order.post_settle": "结算后改单",
  "tare.override": "皮重越差放行",
  "price.edit": "维护价目表",
  "price.override": "改单价",
  "qc.save": "录入化验",
  "weigh.capture": "称重捕获",
  "weigh.manual": "称重手录",
  "settle.create": "结算与当场付款",
  "settle.credit": "挂账结算",
  "settle.revoke": "撤销结算单",
  "pay.record": "登记付款",
  "outbound.create": "销售单与登记出库单维护",
  "outbound.void": "作废销售单与登记出库单",
  "outbound.reverse": "红冲销售单与登记出库单",
  "stock.transfer.create": "库存调拨",
  "stock.transfer.reverse": "红冲库存调拨",
  "stock.count.create": "库存盘点",
  "stock.count.reverse": "红冲库存盘点",
  "stock.loss.create": "登记损耗",
  "stock.loss.reverse": "红冲损耗记录",
  "processing.manage": "加工单制单、完工与作废",
  "processing.reverse": "红冲加工单",
  "print": "打印",
  "reprint": "补打",
  "setting.write": "系统设置与基础档案",
  "data.export": "数据导出",
  "disburse.org": "代发资格管理",
  "disburse.contract": "代发签约管理",
  "disburse.designate": "指定代发收款方",
  "backup.manage": "备份管理",
  "backup.restore": "恢复备份",
  "device.manage": "设备管理",
  "card.manage": "流转卡登记与发卡",
  "card.admin": "流转卡注销与删除",
  "party.bank": "维护收款账户",
  "fee.manage": "卸货配置、工人与单价管理",
  "fee.assign": "磅单选卸货人与承担方",
  "fee.rate_override": "授权改本单卸货吨价",
  "fee.view": "卸货台账与付款记录查询打印",
  "fee.pay": "登记卸货工费付款",
  "fee.revoke": "撤销卸货工费付款",
};

export interface RbacPermissionMeta {
  key: string;
  label: string;
}

export interface RbacMatrix {
  permissions: RbacPermissionMeta[];
  /** 岗位 → 已授予权限点（含全部内置岗位） */
  grants: Record<string, string[]>;
}

/** 某岗位的出厂默认权限点 */
export function defaultPermissionsOf(role: Role): string[] {
  return Object.entries(PERMISSIONS)
    .filter(([, roles]) => roles.includes(role))
    .map(([key]) => key);
}

/** 完整的出厂默认矩阵（深拷贝，可安全修改） */
export function defaultGrants(): Record<string, string[]> {
  return Object.fromEntries(ROLE_KEYS.map((r) => [r, defaultPermissionsOf(r)]));
}

export function permissionCatalog(): RbacPermissionMeta[] {
  return Object.keys(PERMISSIONS).map((key) => ({ key, label: PERMISSION_LABELS[key] ?? key }));
}
