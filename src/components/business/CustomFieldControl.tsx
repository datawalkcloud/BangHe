/**
 * 自定义字段的表单控件（03 §9.31）—— 各对象表单共用一份。
 *
 * 从 `PartyFormDialog` 里抽出来，是因为农户建档与品种编辑两处都要渲同一批栏，
 * 而「哪种 data_type 用哪种控件、空候选怎么退化、说明文案放哪」这套判据绝不能长两份：
 * 一旦分叉，就会出现"农户那边日期能选、品种那边变成手打然后被后端拒"这类只在半边生效的 bug。
 *
 * 值一律是字符串——数字与日期也按文本提交，形状校验在 `masters.rs::normalize_field_value`
 * 兜底，界面上只做"填得进去"的引导，不重复实现一套解析。
 */
import type { ReactNode } from "react";
import type { CustomField } from "@/mock/types";
import { Choose } from "@/components/business/Choose";
import { CreatableChoose } from "@/components/business/CreatableChoose";
import { DatePicker } from "@/components/ui/date-picker";
import { Input } from "@/components/ui/input";
import { digitKeys, KeypadInput } from "@/components/ui/keypad";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

export function CustomFieldControl({
  field,
  value,
  onChange,
}: {
  field: CustomField;
  value: string;
  onChange: (v: string) => void;
}) {
  const label = field.unit ? `${field.label}（${field.unit}）` : field.label;
  const isMissing = field.required === 1 && value.trim() === "";
  const head = (
    <span className="text-xs text-muted-foreground">
      {label}
      {field.required === 1 && <span className="ml-0.5 text-destructive">*</span>}
    </span>
  );
  /**
   * 说明文案（0044 的 `description`）。放在控件下面而不是 title 属性里：
   * 悬停才看得到的提示，操作员在窗口上不会去悬停；而写死在框里又会挤掉占位示例。
   * 空说明就整段不渲，不留一行空白。
   */
  const hint = field.description?.trim() ? (
    <span className="text-[11px] leading-snug text-muted-foreground">{field.description}</span>
  ) : null;
  const errHint = isMissing ? (
    <span className="text-xs text-destructive">此项为必填</span>
  ) : null;

  /*
   * 控件本体。`wrap` 决定外层用 Label 还是 div：单行文本与多行文本用 Label，
   * 点标题就能聚焦到输入框；而下拉/日期/数字这几样自己管焦点，套进 Label 会让
   * 点标题把下拉展开又立刻收起（与各表单里「身份类型」那几格同一处理）。
   * 统一在这里出，六个分支就不会出现「有的分支漏了提示」那种分叉。
   */
  const box = (control: ReactNode, wrap: "label" | "div") => {
    const cls = "flex flex-col gap-1 text-xs text-muted-foreground";
    const inner = [head, control, errHint, hint];
    return wrap === "label" ? <Label className={cls}>{inner}</Label> : <div className={cls}>{inner}</div>;
  };

  switch (field.data_type) {
    case "textarea":
      return box(<Textarea rows={2} value={value} onChange={(e) => onChange(e.target.value)} aria-invalid={isMissing || undefined} className="text-sm" />, "label");
    case "number":
      return box(
        <KeypadInput
          aria-label={label}
          aria-invalid={isMissing || undefined}
          value={value}
          onChangeValue={onChange}
          keys={digitKeys({ decimalPoint: true })}
          columns={6}
          maxLength={16}
          toggleLabel="数字"
          inputMode="decimal"
          autoComplete="off"
          placeholder={field.unit ?? "数字"}
          inputClassName="tnum text-sm"
        />,
        "div",
      );
    case "date":
      return box(<DatePicker value={value} onChange={onChange} aria-label={label} aria-invalid={isMissing || undefined} placeholder="选择日期" />, "div");
    case "bool":
      return box(
        <Choose
          aria-label={label}
          aria-invalid={isMissing || undefined}
          value={value === "1" ? "1" : value === "0" ? "0" : ""}
          onChange={onChange}
          options={[
            { value: "", label: "未填" },
            { value: "1", label: "是" },
            { value: "0", label: "否" },
          ]}
        />,
        "div",
      );
    case "select":
      // 候选为空时退化成可自造项：站长建字段往往先只起个名，给一个空死的下拉这格就填不进去
      return box(
        <CreatableChoose
          aria-label={label}
          aria-invalid={isMissing || undefined}
          value={value}
          onChange={onChange}
          options={field.dict_values}
          placeholder={field.dict_values.length === 0 ? "填写，可留空" : "从清单里选，也可现填"}
        />,
        "div",
      );
    default:
      return box(<Input value={value} onChange={(e) => onChange(e.target.value)} aria-invalid={isMissing || undefined} className="text-sm" />, "label");
  }
}

/**
 * 一组自定义字段的表单态：`field_id → 那格文本`。
 *
 * 只装**当前可见**的字段（`useVisibleFields` 筛出来的）。切换范围（农户换身份、品种换分类）时
 * 已填的值留在对象里不删——否则手滑点错一下类型，整屏填过的东西就没了；后端也只按可见集动，
 * 不可见的格原样保留（03 §9.32）。
 */
export type CustomFieldValues = Record<number, string>;

/** 把值行铺成表单态 */
export const fieldValuesOf = (values: readonly { field_id: number; value_text: string }[]): CustomFieldValues =>
  Object.fromEntries(values.map((v) => [v.field_id, v.value_text]));

/** 按可见字段集交回提交数组：一格一项，空串照交（＝清空那一格） */
export const submitFieldValues = (fields: readonly CustomField[], values: CustomFieldValues) =>
  fields.map((f) => ({ field_id: f.id, value_text: (values[f.id] ?? "").trim() }));

/** 可见字段里没填的必填项，供表单就地标红与灰住保存按钮 */
export const missingRequiredFields = (fields: readonly CustomField[], values: CustomFieldValues): CustomField[] =>
  fields.filter((f) => f.required === 1 && (values[f.id] ?? "").trim() === "");

/** 一个字段都没有时整块不出现——首次用的粮站不该看见一块空壳 */
export function CustomFieldBlock({
  fields,
  values,
  onChange,
  title = "自定义字段",
}: {
  fields: readonly CustomField[];
  values: CustomFieldValues;
  onChange: (next: CustomFieldValues) => void;
  title?: string;
}) {
  if (fields.length === 0) return null;
  return (
    <>
      <div className="sm:col-span-2 flex flex-wrap items-baseline justify-between gap-2 border-t pt-1">
        <span className="text-xs font-medium">{title}</span>
      </div>
      {fields.map((f) => (
        <CustomFieldControl key={f.id} field={f} value={values[f.id] ?? ""} onChange={(v) => onChange({ ...values, [f.id]: v })} />
      ))}
    </>
  );
}
