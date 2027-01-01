/**
 * 基础档案的原生通道（02 §7 M6、03 §9.2 / §9.4 / §9.8–§9.10）。
 *
 * 单开一份而不是改 `src/mock/api.ts`，因为这层只负责三件事：
 *  1. **桌面端发 `master_*` 命令，浏览器预览回落 mock**——演示不断线，
 *     与 `lib/auth.ts` 的 `channel === "demo"` 是同一条纪律。
 *  2. **把 invoke reject 出来的字符串包成 Error**。Rust 侧业务失败回的是人话短句
 *     （"品种编码「YM」已存在"），而页面一律写 `onError: (e: Error) => e.message`；
 *     不包这一层，提示就成了"保存失败：undefined"，等于把原因吞了。
 *  3. 入参原样透传：Rust 的 `*Input` 结构与 mock 的 `saveXxx` 签名逐字段同名，
 *     多出来的字段（如 `operator_id`）由 serde 忽略——操作人以会话为准，不信前端。
 *
 * 字段命名保持 snake_case 与 `src/mock/types.ts` 一致（05 §8：页面零改动）。
 * `settings` / `saveSetting` 也在本模块：库里只有键、值、类型、说明四列，
 * 「分几组、标签怎么写、单位是什么」这层界面信息在 `lib/settings-catalog.ts`，
 * 读回来由它拼成页面的 `AppSetting`。写入的打印门禁仍留在前端——Rust 不知道真机
 * 测没测过，只收一句 `verify_note` 进审计。
 */
import { runningInTauri } from "@/lib/native";
import { mergeSettings, type SettingRow } from "@/lib/settings-catalog";
import type { PrintVerify } from "@/lib/print-guard";
import { api as mock } from "@/mock/api";
import type {
  AppSetting,
  GrainVariety,
  CustomField,
  CustomFieldEntity,
  CustomFieldValueRow,
  PriceList,
  QuickOption,
  StorageSlot,
  Station,
  UserAccount,
  BagType,
  VarietyCategory,
  Bank,
  VarietyGrade,
  Warehouse,
} from "@/mock/types";

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    throw new Error(typeof e === "string" ? e : e instanceof Error ? e.message : `${cmd} 调用失败`);
  }
}

/** 桌面端走真库，浏览器走 mock：两边返回同一份字段，页面察觉不到差别 */
function route<T>(cmd: string, demo: () => Promise<T>, args?: Record<string, unknown>) {
  return (): Promise<T> => (runningInTauri() ? call<T>(cmd, args) : demo());
}

/** 写入同理，但要带上前端传来的 input；返回值是后端**重新读出的那一行**，
 *  不是把入参回显——这样 id、created_at 这类后端生成的字段才是真的。 */
function routeSave<T, I>(cmd: string, demo: (input: I) => Promise<T>) {
  return (input: I): Promise<T> => (runningInTauri() ? call<T>(cmd, { input }) : demo(input));
}

export type VarietyInput = Parameters<typeof mock.saveVariety>[0];
export type DeleteVarietyInput = { id: number; operator_id: number };
/** 仓房 / 货位删除入参：与 `DeleteVarietyInput` 同形，`operator_id` 桌面端忽略、以会话为准 */
export type DeleteWarehouseInput = { id: number; operator_id: number };
export type DeleteSlotInput = { id: number; operator_id: number };
export type PriceInput = Parameters<typeof mock.savePrice>[0];
export type StaffInput = Parameters<typeof mock.saveStaff>[0];
/** 仓房/货位的写入接口 mock 层从来没有（那个分区一直标着"只读"），签名按 Rust 的 Input 定 */
export type WarehouseInput = {
  id?: number | null;
  code: string;
  name: string;
  /** 线上值受 Rust 侧 `WarehouseKind::VALUES` 约束，不在白名单里直接报错 */
  kind: string;
  /** null = 容量尚未核定（落 NULL）；0 是一条明确的"不允许存粮" */
  capacity_ton: number | null;
  is_active: 0 | 1;
  operator_id: number;
};
export type SlotInput = {
  id?: number | null;
  warehouse_id: number;
  code: string;
  label: string;
  is_active: 0 | 1;
  operator_id: number;
};

export type QuickOptionInput = Parameters<typeof mock.saveQuickOption>[0];
export type DeleteQuickOptionInput = { id: number; operator_id: number };

export type VarietyGradeInput = Parameters<typeof mock.saveVarietyGrade>[0];
export type DeleteVarietyGradeInput = { id: number; operator_id: number };

export type VarietyCategoryInput = Parameters<typeof mock.saveVarietyCategory>[0];
export type DeleteVarietyCategoryInput = { id: number; operator_id: number };
/** 袋型字典（§9.52，迁移 0067）入参与删除入参，签名跟着 mock 走，页面零改动 */
export type BagTypeInput = Parameters<typeof mock.saveBagType>[0];
export type DeleteBagTypeInput = { id: number; operator_id: number };
/** 开户银行字典（§9.33，两级级联）入参，与 Rust `BankInput` / `DeleteBankInput` 逐字段同名 */
export type BankInput = Parameters<typeof mock.saveBank>[0];
export type DeleteBankInput = { id: number; operator_id: number };

/** 档案自定义字段字典（§9.31）：写入入参与删除入参，签名跟着 mock 走，页面零改动 */
export type CustomFieldInput = Parameters<typeof mock.saveCustomField>[0];
export type DeleteCustomFieldInput = { id: number; operator_id: number };

export const mastersApi = {
  station: route<Station>("master_station", () => mock.station()),
  staff: route<UserAccount[]>("master_staff", () => mock.staff()),
  varieties: route<GrainVariety[]>("master_varieties", () => mock.varieties()),
  warehouses: route<Warehouse[]>("master_warehouses", () => mock.warehouses()),
  slots: route<StorageSlot[]>("master_slots", () => mock.slots()),
  prices: route<PriceList[]>("master_prices", () => mock.prices()),
  /** 常用语快捷选项整表读（含停用行），字段用侧的下拉在前端按 kind + is_active 过滤 */
  quickOptions: route<QuickOption[]>("master_quick_options", () => mock.quickOptions()),
  /** 库里只有键值，界面看到的是目录拼出来的行：浏览器预览照旧读 mock 那一份 */
  settings: (): Promise<AppSetting[]> =>
    runningInTauri() ? call<SettingRow[]>("master_settings").then(mergeSettings) : mock.settings(),

  saveVariety: routeSave<GrainVariety, VarietyInput>("master_save_variety", (i) => mock.saveVariety(i)),
  deleteVariety: routeSave<GrainVariety, DeleteVarietyInput>("master_delete_variety", (i) => mock.deleteVariety(i.id, i.operator_id)),
  savePrice: routeSave<PriceList, PriceInput>("master_save_price", (i) => mock.savePrice(i)),
  saveStaff: routeSave<UserAccount, StaffInput>("master_save_staff", (i) => mock.saveStaff(i)),

  saveQuickOption: routeSave<QuickOption, QuickOptionInput>("master_save_quick_option", (i) =>
    mock.saveQuickOption(i),
  ),
  deleteQuickOption: routeSave<QuickOption, DeleteQuickOptionInput>("master_delete_quick_option", (i) =>
    mock.deleteQuickOption(i),
  ),

  /** 品种等级字典（§9.29）：读某品种的等级；写走 input，返回后端重读的那一行 */
  varietyGrades: (varietyId: number): Promise<VarietyGrade[]> =>
    // Tauri v2 命令顶层入参按 camelCase 映射到 Rust 的 snake_case 参数（variety_id）；
    // 这里必须发 varietyId，写成 variety_id 后端取不到参数、invoke 直接失败 → 等级恒空。
    runningInTauri() ? call<VarietyGrade[]>("master_variety_grades", { varietyId }) : mock.varietyGrades(varietyId),
  /** 全部品种的等级整表（磅单中心「等级」筛选在未选品种时列跨品种候选；含停用行，下拉按 is_active 过滤） */
  varietyGradesAll: route<VarietyGrade[]>("master_variety_grades_all", () => mock.varietyGradesAll()),
  saveVarietyGrade: routeSave<VarietyGrade, VarietyGradeInput>("master_save_variety_grade", (i) =>
    mock.saveVarietyGrade(i),
  ),
  deleteVarietyGrade: routeSave<VarietyGrade, DeleteVarietyGradeInput>("master_delete_variety_grade", (i) =>
    mock.deleteVarietyGrade(i),
  ),

  /** 品种分类字典（§9.30）：两级分类父级；读整表，写走 input，返回后端重读的那一行 */
  varietyCategories: route<VarietyCategory[]>("master_variety_categories", () => mock.varietyCategories()),
  saveVarietyCategory: routeSave<VarietyCategory, VarietyCategoryInput>("master_save_variety_category", (i) =>
    mock.saveVarietyCategory(i),
  ),
  deleteVarietyCategory: routeSave<VarietyCategory, DeleteVarietyCategoryInput>("master_delete_variety_category", (i) =>
    mock.deleteVarietyCategory(i),
  ),

  /** 开户银行字典（§9.33，迁移 0046）：总行/网点两级级联整表；写走 input，返回后端重读的那一行 */
  /** 袋型字典（§9.52，迁移 0067）：出库按袋计量的固定规格袋子；写入走 input，返回后端重读的那一行 */
  bagTypes: route<BagType[]>("master_bag_types", () => mock.bagTypes()),
  saveBagType: routeSave<BagType, BagTypeInput>("master_save_bag_type", (i) => mock.saveBagType(i)),
  deleteBagType: routeSave<BagType, DeleteBagTypeInput>("master_delete_bag_type", (i) => mock.deleteBagType(i)),

  banks: route<Bank[]>("master_banks", () => mock.banks()),
  saveBank: routeSave<Bank, BankInput>("master_save_bank", (i) => mock.saveBank(i)),
  deleteBank: routeSave<Bank, DeleteBankInput>("master_delete_bank", (i) => mock.deleteBank(i)),

  /**
   * 自定义字段字典（§9.31 / §9.32，0045 泛化成按对象分）：整表读含停用行，
   * 表单侧按范围 + is_active 过滤。`customFieldValueRows` 是列表侧的批量值
   * （铺列、按值筛选都从这一份来），一次读全表。
   *
   * 都带 `entity`，所以不能用无参的 `route()`：Tauri v2 命令顶层入参按 camelCase 映射到
   * Rust 的 snake_case 参数，这里必须发 `input: { entity }`，写成裸 `entity` 后端取不到。
   */
  customFields: (entity: CustomFieldEntity): Promise<CustomField[]> =>
    runningInTauri() ? call<CustomField[]>("master_custom_fields", { input: { entity } }) : mock.customFields(entity),
  customFieldEntities: route<Awaited<ReturnType<typeof mock.customFieldEntities>>>("master_custom_field_entities", () =>
    mock.customFieldEntities(),
  ),
  customFieldValueRows: (entity: CustomFieldEntity): Promise<CustomFieldValueRow[]> =>
    runningInTauri()
      ? call<CustomFieldValueRow[]>("master_custom_field_value_rows", { input: { entity } })
      : mock.customFieldValueRows(entity),
  saveCustomField: routeSave<CustomField, CustomFieldInput>("master_save_custom_field", (i) => mock.saveCustomField(i)),
  deleteCustomField: routeSave<CustomField, DeleteCustomFieldInput>("master_delete_custom_field", (i) =>
    mock.deleteCustomField(i),
  ),

  saveWarehouse: (input: WarehouseInput) =>
    runningInTauri()
      ? call<Warehouse>("master_save_warehouse", { input })
      : Promise.reject(new Error("浏览器预览不落库：仓房与货位的维护请在桌面端做")),
  saveSlot: (input: SlotInput) =>
    runningInTauri()
      ? call<StorageSlot>("master_save_slot", { input })
      : Promise.reject(new Error("浏览器预览不落库：仓房与货位的维护请在桌面端做")),
  /** 仓房软删、货位硬删，均先过引用闸门；浏览器预览与 saveWarehouse 一样不落库 */
  deleteWarehouse: (input: DeleteWarehouseInput) =>
    runningInTauri()
      ? call<Warehouse>("master_delete_warehouse", { input })
      : Promise.reject(new Error("浏览器预览不落库：仓房与货位的删除请在桌面端做")),
  deleteSlot: (input: DeleteSlotInput) =>
    runningInTauri()
      ? call<StorageSlot>("master_delete_slot", { input })
      : Promise.reject(new Error("浏览器预览不落库：仓房与货位的删除请在桌面端做")),

  /** 签名与 `mock.saveSetting` 逐字一致，页面察觉不到差别：`operator_id` 桌面端忽略，以会话为准 */
  saveSetting: async (
    key: string,
    value: string,
    operator_id: number,
    verify: PrintVerify | null = null,
  ): Promise<AppSetting[]> => {
    if (!runningInTauri()) return mock.saveSetting(key, value, operator_id, verify);
    // 门禁在发命令之前：测不过就不该有那次写入，而不是写完了再告诉用户回滚
    if (verify && verify.mode === "device" && !verify.ok) {
      throw new Error(`联机测试未通过，参数未保存：${verify.message}`);
    }
    const rows = await call<SettingRow[]>("master_save_setting", {
      input: { key, value, verify_note: verify?.mode === "none" ? "未经真机验证" : null },
    });
    return mergeSettings(rows);
  },
};
