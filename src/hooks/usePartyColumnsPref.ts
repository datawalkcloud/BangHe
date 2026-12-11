/**
 * 「农户与单位」列表的列显隐：自定义字段（03 §9.31）与内置列各存一份个人偏好。
 *
 * 存在 `user_preference`（03 §9.25）而不是 `app_setting`：这是**每个人自己的看表习惯**——
 * 磅员只关心村组、出纳只关心面积，全站一份会互相踩。与工作台布局、侧栏宽度同一条路子，
 * 因此既不套 `setting.write` 岗闸、也不写审计。
 *
 * 默认一列都不显示：档案列表本来已经有十列，站长没主动勾之前不该被凭空撑宽。
 * 存的 id 里若有字段已被删除，读出来直接丢掉（不报错、也不回写）。
 */
import { useMemo } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";

const KEY = "parties.custom-columns";
/** 内置列存的是「被藏起来的列」，默认全显示；与自定义列的「勾了才显示」刚好相反，
 *  因为内置列是这张表的骨架，站长没动过偏好时不该凭空少几列。 */
const BUILTIN_KEY = "parties.hidden-columns";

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

/** 内置列的显隐偏好。存隐藏清单而不是显示清单：新增内置列时不用改老用户偏好，
 *  默认就是「显示」。档案编码、姓名、操作三列是锚，不进这份清单。 */
export function usePartyBuiltinColumnsPref() {
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: ["pref", BUILTIN_KEY], queryFn: () => api.getPref(BUILTIN_KEY), staleTime: Infinity });
  const hidden = useMemo(() => {
    if (!data) return [] as string[];
    try {
      const parsed: unknown = JSON.parse(data);
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
    } catch {
      // 偏好坏了就当作一列都没藏，别让用户进不来页面
      return [] as string[];
    }
  }, [data]);

  const write = useMutation({
    mutationFn: (next: string[]) => api.setPref(BUILTIN_KEY, JSON.stringify(next)),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["pref", BUILTIN_KEY] }),
  });

  return {
    hidden,
    isVisible: (key: string) => !hidden.includes(key),
    toggle: (key: string) => write.mutate(hidden.includes(key) ? hidden.filter((x) => x !== key) : [...hidden, key]),
  };
}
