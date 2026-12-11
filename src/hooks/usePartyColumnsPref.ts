/**
 * 「农户与单位」列表要显示哪几列自定义字段（03 §9.31）。
 *
 * 存在 `user_preference`（03 §9.25）而不是 `app_setting`：这是**每个人自己的看表习惯**——
 * 磅员只关心村组、出纳只关心面积，全站一份会互相踩。与工作台布局、侧栏宽度同一条路子，
 * 因此既不套 `setting.write` 岗闸、也不写审计。
 *
 * 默认一列都不显示：档案列表本来已经有十列，站长没主动勾之前不该被凭空撑宽。
 * 存的 id 里若有字段已被删除，读出来直接丢掉（不报错、也不回写）。
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";

const KEY = "parties.custom-columns";

export function usePartyColumnsPref() {
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: ["pref", KEY], queryFn: () => api.getPref(KEY), staleTime: Infinity });
  const shown = (() => {
    if (!data) return [] as number[];
    try {
      const parsed: unknown = JSON.parse(data);
      return Array.isArray(parsed) ? parsed.filter((x): x is number => typeof x === "number") : [];
    } catch {
      // 偏好读坏了不该把整页挡下来，回落到默认（不显示自定义列）
      return [] as number[];
    }
  })();

  const write = useMutation({
    mutationFn: (next: number[]) => api.setPref(KEY, JSON.stringify(next)),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["pref", KEY] }),
  });

  return {
    shown,
    /** 勾/去勾一列；`write` 的入参是改完的整份清单 */
    toggle: (fieldId: number) => write.mutate(shown.includes(fieldId) ? shown.filter((x) => x !== fieldId) : [...shown, fieldId]),
  };
}
