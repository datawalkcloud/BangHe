/**
 * 常驻小表的读取 hook。
 *
 * 商品 / 仓房 / 货位 / 员工 / 站点参数这几张表几乎不变，却又被每个页面用到。
 * 统一在这里出，页面就不必各自 queryKey 拼写，也不会有人绕过 lib/api 去 import mock。
 */
import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { visibleCustomFields } from "@/lib/custom-fields";
import type { CustomFieldEntity } from "@/mock/types";
import type { PartyType, QuickOptionKind } from "@/lib/constants";
import { PAYMENT_METHOD } from "@/lib/constants";

export function useStaff() {
  return useQuery({ queryKey: ["staff"], queryFn: () => api.staff(), staleTime: 300_000 });
}

/** id → 姓名，署名栏与"经手人"列都用它 */
export function useStaffNames(): (id: number | null | undefined) => string {
  const { data = [] } = useStaff();
  const map = new Map(data.map((u) => [u.id, u.display_name]));
  return (id) => (id == null ? "—" : (map.get(id) ?? `#${id}`));
}

export function useVarieties() {
  return useQuery({ queryKey: ["varieties"], queryFn: () => api.varieties(), staleTime: 300_000 });
}

export function useWarehouses() {
  return useQuery({ queryKey: ["warehouses"], queryFn: () => api.warehouses(), staleTime: 300_000 });
}

export function useSlots() {
  return useQuery({ queryKey: ["slots"], queryFn: () => api.slots(), staleTime: 300_000 });
}

export function usePrices() {
  return useQuery({ queryKey: ["prices"], queryFn: () => api.prices(), staleTime: 60_000 });
}

export function useSettings() {
  return useQuery({ queryKey: ["settings"], queryFn: () => api.settings(), staleTime: 300_000 });
}

/** 站点参数取值：布尔与数值在这里收敛一次，页面不写 Number(...) */
export function useSetting(key: string): { raw: string | undefined; num: number; bool: boolean } {
  const { data = [] } = useSettings();
  const raw = data.find((s) => s.key === key)?.value;
  return {
    raw,
    num: raw == null ? 0 : Number(raw) || 0,
    bool: raw === "true" || raw === "1",
  };
}

export function useStation() {
  return useQuery({ queryKey: ["station"], queryFn: () => api.station(), staleTime: Infinity });
}

/* ------------------------------------------------------ 常用语快捷选项 */

/** 整表缓存（含停用行）；后台维护页与六个下拉共用同一份缓存，改完失效一次全体刷新 */
export function useAllQuickOptions() {
  return useQuery({ queryKey: ["quick-options"], queryFn: () => api.quickOptions(), staleTime: 300_000 });
}

/**
 * 某个分类当前可用的下拉候选（已启用、按 sort_order）。
 *
 * 落库是自由文本，这里只是给 ComboBox 备选；取不到（首帧未加载完）就回空数组，
 * 文本框照旧能打字，不做前端常量兜底——站长把某类删空就该真的没有候选。
 */
export function useQuickOptions(kind: QuickOptionKind) {
  const { data = [], ...rest } = useAllQuickOptions();
  const options = useMemo(
    () =>
      data
        .filter((r) => r.kind === kind && r.is_active === 1)
        .sort((a, b) => a.sort_order - b.sort_order)
        .map((r) => ({ label: r.label, value: r.value })),
    [data, kind],
  );
  return { options, ...rest };
}

/* ------------------------------------------------------ 支付方式注册表（§9.36） */
/** 整表（含停用行与内置行，管理页要看得到；下拉侧按 kind + is_active 过滤） */
export function usePaymentMethods() {
  return useQuery({ queryKey: ["payment-methods"], queryFn: () => api.paymentMethods(), staleTime: 300_000 });
}

/** code → 显示名（注册表为准，取不到回退内置兜底，再取不到回原码） */
export function usePaymentMethodLabel(): (code: string | null | undefined) => string {
  const { data } = usePaymentMethods();
  return useMemo(() => {
    const labels = new Map(data?.map(m => [m.code, m.name]));
    return (code: string | null | undefined) => code ? labels.get(code) ?? PAYMENT_METHOD[code] ?? code : "—";
  }, [data]);
}

/**
 * 结算/付款的可选渠道：启用中的直付方式，剔除核销码。
 * PayForm / SettleForm / BatchPayDialog / OrgPayDialog 都从这里取——别再各写一份渠道清单。
 * 「这户的钱交给谁」由代发签约回答（`settlement.payee_choice`，见「往来结算 › 代发组织」），
 * 不再借用代收方式当主体，所以这一份只有渠道、没有主体。
 */
export function useSettlementMethods() {
  const { data } = usePaymentMethods();
  return useMemo(() => (data ?? [])
    .filter(m => m.kind === "direct" && m.is_active === 1 && m.code !== "credit_writeoff")
    .sort((a, b) => a.sort - b.sort)
    .map(m => ({ value: m.code, label: m.name })), [data]);
}

/**
 * 台账/流水「按付款方式筛选」的候选：直付 + 存量代收，**含已停用行**。
 * 与上面那颗刻意不同：筛选要捞得到历史单据，而那些票的归集码
 * （`settlement.agency_method_code ?? main_method`）很可能指向早已停用的方式。
 */
export function useMethodFilterOptions() {
  const { data } = usePaymentMethods();
  return useMemo(() => (data ?? [])
    .filter(m => m.kind !== "group")
    .sort((a, b) => a.sort - b.sort)
    .map(m => ({ value: m.code, label: m.kind === "agency" ? `${m.name}（代收付）` : m.name })), [data]);
}

/** 存量代收方式（农户档案那个只读兼容的「默认代收方式」格用）：含停用行，否则历史值显示不出来 */
export function useAgencyMethodOptions() {
  const { data = [], ...rest } = usePaymentMethods();
  const options = useMemo(
    () =>
      data
        .filter((m) => m.kind === "agency")
        .sort((a, b) => a.sort - b.sort)
        .map((m) => ({ value: m.code, label: m.name, payee: m.through_party_name, disabled: m.is_active !== 1 })),
    [data],
  );
  return { options, ...rest };
}

/* ------------------------------------------------------ 企业资金账户（§9.39，0056） */
/** 整表（含停用行）：维护页要看得到停用行，付款/结算下拉按 enabled + method_code 过滤 */
export function useFundAccounts() {
  return useQuery({ queryKey: ["fund-accounts"], queryFn: () => api.fundAccounts(), staleTime: 300_000 });
}

/* ------------------------------------------------------ 开户银行字典（§9.33） */
/** 银行整表（含停用行与网点行，维护页要看得到；下拉侧按 is_active 过滤） */
export function useBanks() {
  return useQuery({ queryKey: ["banks"], queryFn: () => api.banks(), staleTime: 300_000 });
}

/**
 * 开户行两级级联候选（启用行）：总行 + 各自下属网点。
 * 返回按总行分组的树；`findBank` 把档案里存的 `bank_name` 文本反解回（总行, 网点）——
 * 认不中（老档案手录的行外值）返回 null，表单侧回落成手录框。
 */
export function useBankTree() {
  const { data = [], ...rest } = useBanks();
  const tree = useMemo(() => {
    const heads = data
      .filter((b) => b.parent_id == null && b.is_active === 1)
      .sort((a, b) => a.sort_order - b.sort_order);
    return heads.map((head) => ({
      head,
      children: data
        .filter((b) => b.parent_id === head.id && b.is_active === 1)
        .sort((a, b) => a.sort_order - b.sort_order),
    }));
  }, [data]);
  const findBank = useMemo(() => {
    return (name: string | null | undefined): { head: string; child: string | null } | null => {
      if (!name) return null;
      for (const { head, children } of tree) {
        if (head.name === name) return { head: head.name, child: null };
        const hit = children.find((c) => c.name === name);
        if (hit) return { head: head.name, child: hit.name };
      }
      return null;
    };
  }, [tree]);
  return { tree, findBank, ...rest };
}

/* ------------------------------------------------------ 商品分类字典（§9.30） */
/** 两级分类的父级整表（软删行不出现）；分类下拉、档案分区、报表分组共用同一份缓存 */
export function useVarietyCategories() {
  return useQuery({ queryKey: ["variety-categories"], queryFn: () => api.varietyCategories(), staleTime: 300_000 });
}

/** 分类下拉候选（启用、按 sort_order）；商品「类别」CreatableChoose 吃这份名字 */
export function useCategoryOptions() {
  const { data = [], ...rest } = useVarietyCategories();
  const names = useMemo(
    () =>
      data
        .filter((c) => c.is_active === 1)
        .sort((a, b) => a.sort_order - b.sort_order)
        .map((c) => c.name),
    [data],
  );
  return { names, ...rest };
}

/* ------------------------------------------------------ 商品等级字典（§9.29） */

/** 某商品的等级整表（含停用行，档案维护页要看得到；下拉按 is_active 过滤） */
/* ------------------------------------------------------ 袋型字典（§9.52，迁移 0067）*/

/** 袋型整表（含停用行，档案维护页要看得到；出库表单下拉按 is_active 过滤） */
export function useBagTypes() {
  return useQuery({ queryKey: ["bag-types"], queryFn: () => api.bagTypes(), staleTime: 300_000 });
}

export function useVarietyGrades(varietyId: number | null | undefined) {
  return useQuery({
    queryKey: ["variety-grades", varietyId],
    queryFn: () => api.varietyGrades(varietyId as number),
    enabled: varietyId != null,
    staleTime: 300_000,
  });
}

/** 全部商品的等级整表（含停用行）：磅单中心「等级」筛选在未选商品时列跨商品候选 */
export function useAllVarietyGrades() {
  return useQuery({ queryKey: ["variety-grades-all"], queryFn: () => api.varietyGradesAll(), staleTime: 300_000 });
}

/**
 * 某商品当前可选的下拉候选（启用、按 sort_order）。等级自 0039 起按商品各定一套，
 * 所有等级下拉都改吃这个，不再用从前写死的全局 `GRADES`。取不到（商品未选 / 首帧未
 * 加载完）就回空数组——没商品就没有等级字典，下拉空着等选好商品。
 */
export function useGradesForVariety(varietyId: number | null | undefined) {
  const { data = [], ...rest } = useVarietyGrades(varietyId);
  const options = useMemo(
    () =>
      data
        .filter((g) => g.is_active === 1)
        .sort((a, b) => a.sort_order - b.sort_order)
        .map((g) => ({ label: g.name, value: g.name })),
    [data],
  );
  return { options, names: options.map((o) => o.value), ...rest };
}

/* ------------------------------------------ 自定义字段字典（§9.31 / §9.32） */

/**
 * 某对象字段字典的查询定义。单独抽出来是为了 `ensureQueryData` 也能用同一份 ——
 * 出票那一刻必须拿到字典（`cf:<id>` 那一行的名字按 id 现取），手快的人点开详情页就按补打时，
 * 靠 React 的渲染时序保证不了。两处共用这一份定义，缓存键与取数函数都不会分叉。
 *
 * 缓存键带上 `entity`（0045 泛化）：不同对象的字典是两份数据，共用一个键会让切到
 * 仓房时读到农户那份。
 */
export const customFieldsQueryOptions = (entity: CustomFieldEntity) => ({
  queryKey: ["custom-fields", entity],
  queryFn: () => api.customFields(entity),
  staleTime: 300_000,
});

/** 字段定义整表（含停用行）：维护页要看得到停用的，表单侧按范围 + is_active 过滤 */
export function useCustomFields(entity: CustomFieldEntity) {
  return useQuery(customFieldsQueryOptions(entity));
}

/** 可加字段的对象清单（含灰显的）——维护页左侧那列由它出，不在前端写死第二份 */
export function useCustomFieldEntities() {
  return useQuery({ queryKey: ["custom-field-entities"], queryFn: () => api.customFieldEntities(), staleTime: Infinity });
}

/** 列表侧的批量字段值：铺列与按值筛选共用这一份缓存，对象行保存后一起失效重取 */
export function useCustomFieldValueRows(entity: CustomFieldEntity) {
  return useQuery({ queryKey: ["custom-field-values", entity], queryFn: () => api.customFieldValueRows(entity), staleTime: 300_000 });
}

/**
 * 某个对象行当前该渲哪些自定义字段（启用 + 适用于该范围，按 sort_order）。
 * 判据本身在 `lib/custom-fields`，这里只负责接缓存——建档表单、商品表单、详情、列表、CSV、
 * 小票都走那一份，不另写一遍。
 *
 * `scope` 对 `party` 是身份、对 `grain_variety` 是商品分类；该对象没有子集维度时传 null。
 */
export function useVisibleFields(entity: CustomFieldEntity, scope: string | null | undefined) {
  const { data = [], ...rest } = useCustomFields(entity);
  const fields = useMemo(() => visibleCustomFields(data, entity, scope), [data, entity, scope]);
  return { fields, ...rest };
}

/* ------------------------------------------ 人工费用项目字典（0064） */

/**
 * 费用项目整表（含停用项）。与费用维护页同一个缓存键（`["fees","items","all"]`），
 * 编辑器字段面板与出票时的项目名标签都读它——模板里存的是 `fee:<id>:...`，
 * 项目名出票时按 id 现取，改名后旧模板跟着新名走。
 */
export const feeItemsQueryOptions = () => ({
  queryKey: ["fees", "items", "all"],
  queryFn: () => api.feeItemList(),
  staleTime: 300_000,
});

/** 费用项目整表（含停用项）：打印模板的字段目录与票面标签共用 */
export function useFeeItems() {
  return useQuery(feeItemsQueryOptions());
}

/** 农户档案的便捷包装：少写一处字面量，也少一处把 entity 传错的机会 */
export function useVisibleCustomFields(partyType: PartyType | null | undefined) {
  return useVisibleFields("party", partyType);
}
