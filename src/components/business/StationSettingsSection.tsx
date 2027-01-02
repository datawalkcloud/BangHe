/**
 * 「系统设置 › 站点参数」（03 §9.3 / 05 §3）。
 *
 * 原来挂在「基础档案」下，2026-12-14 并入系统设置：这一页改的是**站点行为**（制单必须绑卡、
 * 结算能否挂账、抓拍留存几天……），一改就影响正在进行的过磅作业，与登录权限、审计、备份属同一
 * 类；「基础档案」那几页改的才是业务数据本身。键的定义与标签在 `lib/settings-catalog.ts`，
 * 前端不再抄第二份清单。
 *
 * 只给站长（`setting.write`）：没权限时整页收成一句说明，不做一堆灰掉的输入框让人挨个点。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useSearch } from "@tanstack/react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/lib/api";
import type { AppSetting } from "@/mock/types";
import { SETTINGS_GROUP } from "@/lib/settings-catalog";
import { needsPrintVerify, verifyReceiptPrinter, type PrintVerify } from "@/lib/print-guard";
import { useCustomPapers } from "@/lib/custom-papers";
import { useSettings, useWarehouses } from "@/hooks/useLookups";
import { actorId, useSession } from "@/store/session";
import { Choose } from "@/components/business/Choose";
import { CallOut, SectionBar } from "@/components/business/layout";
import { CustomPapersDialog } from "@/components/print/CustomPapersDialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { digitKeys, KeypadInput } from "@/components/ui/keypad";

export function StationSettingsSection() {
  const { data: rows = [] } = useSettings();
  const can = useSession((s) => s.can);
  const queryClient = useQueryClient();
  const editable = can("setting.write");

  const groups = useMemo(() => {
    const map = new Map<AppSetting["group"], AppSetting[]>();
    for (const s of rows) map.set(s.group, [...(map.get(s.group) ?? []), s]);
    return Array.from(map.entries());
  }, [rows]);

  const save = useMutation<{ rows: unknown; verify: PrintVerify | null }, Error, { key: string; value: string }>({
    mutationFn: async (v) => {
      // 只有"会把单据打到热敏机"的选项需要验一次，改联数这种不必拿设备状态卡用户
      const verify = needsPrintVerify(v.key, v.value) ? await verifyReceiptPrinter() : null;
      const rows = await api.saveSetting(v.key, v.value, actorId(), verify);
      return { rows, verify };
    },
    onSuccess: ({ verify }, v) => {
      void queryClient.invalidateQueries({ queryKey: ["settings"] });
      void queryClient.invalidateQueries({ queryKey: ["audits"] });
      if (verify?.mode === "none") {
        toast.warning(`${v.key} 已保存，但${verify.message}`);
      } else if (verify) {
        toast.success(`${v.key} 已保存（联机测试通过：${verify.message}）`);
      }
    },
    // 门禁拒绝时必须把原因原样递到眼前，只说"保存失败"会让人以为软件坏了
    onError: (e: Error) => toast.error(e.message),
  });

  // 全局检索带 ?focus=<key> 跳进来：参数行渲染出来后滚动到它、短暂高亮一下，
  // 让人在一屏屏参数里一眼看到自己搜的那颗。rows 异步到位，故依赖它重跑一次。
  const { focus } = useSearch({ from: "/system/$section" });
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!focus || rows.length === 0) return;
    const el = rootRef.current?.querySelector<HTMLElement>(`[data-setting="${CSS.escape(focus)}"]`);
    if (!el) return;
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    el.dataset.flash = "1";
    const t = setTimeout(() => delete el.dataset.flash, 2000);
    return () => clearTimeout(t);
  }, [focus, rows]);

  if (!editable) {
    return (
      <CallOut tone="neutral" title="站点参数只读">
        需要站长岗位才能改参数，改动会立刻影响正在进行的过磅作业。
      </CallOut>
    );
  }

  return (
    <div ref={rootRef} className="flex flex-col gap-4">
      <SectionBar note="日对账对不上时，先回这里核对参数有没有被改过。" />
      {groups.map(([group, items]) => (
        <Card key={group} size="sm" className="gap-0 p-0">
          <CardHeader className="items-center px-3 py-2">
            <CardTitle className="text-sm font-semibold">{SETTINGS_GROUP[group]}</CardTitle>
            <CardAction>
              <span className="text-xs text-muted-foreground">{items.length} 项</span>
            </CardAction>
          </CardHeader>
          <CardContent className="p-0">
          <ul className="divide-y">
            {items.map((s) => (
              <SettingRow key={s.key} s={s} onSave={(v) => save.mutate({ key: s.key, value: v })} busy={save.isPending} />
            ))}
          </ul>
          </CardContent>
        </Card>
      ))}
    </div>
  );
}

function SettingRow({ s, onSave, busy }: { s: AppSetting; onSave: (value: string) => void; busy: boolean }) {
  const [draft, setDraft] = useState(s.value);
  const dirty = draft !== s.value;

  return (
    <li
      data-setting={s.key}
      className="flex flex-wrap items-center gap-3 px-3 py-2.5 transition-colors duration-300 data-[flash=1]:bg-primary/10 data-[flash=1]:ring-1 data-[flash=1]:ring-primary/40"
    >
      <div className="min-w-[14rem] flex-1">
        <p className="text-sm">{s.label}</p>
        <p className="tnum text-[11px] text-muted-foreground">{s.key}</p>
        {s.hint && <p className="text-xs text-muted-foreground">{s.hint}</p>}
      </div>
      <div className="flex items-center gap-2">
        {s.kind === "custom_papers" ? (
          <CustomPapersRow />
        ) : s.kind === "bool" ? (
          <Switch
            checked={draft === "true" || draft === "1"}
            disabled={busy}
            aria-label={s.label}
            onCheckedChange={(v) => {
              const next = v === true ? "true" : "false";
              setDraft(next);
              onSave(next);
            }}
          />
        ) : s.kind === "warehouse" ? (
          <WarehouseSettingChoose label={s.label} value={draft} busy={busy} onPick={(v) => { setDraft(v); onSave(v); }} />
        ) : s.kind === "select" && s.options ? (
          <Choose
            aria-label={s.label}
            className="w-44"
            value={draft}
            disabled={busy}
            onChange={(v) => {
              setDraft(v);
              onSave(v);
            }}
            options={s.options.map((o) => ({ value: o.value, label: o.label }))}
          />
        ) : s.kind === "number" ? (
          <KeypadInput
            aria-label={s.label}
            value={draft}
            onChangeValue={setDraft}
            keys={digitKeys()}
            columns={6}
            maxLength={8}
            toggleLabel="数字"
            disabled={busy}
            inputMode="numeric"
            className="w-56"
            inputClassName="tnum h-8 text-sm"
          />
        ) : (
          <Input
            value={draft}
            disabled={busy}
            aria-label={s.label}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && dirty) onSave(draft);
            }}
            className="tnum h-8 w-44 text-sm"
          />
        )}
        {dirty && (
          <Button size="xs" onClick={() => onSave(draft)} disabled={busy}>
            保存
          </Button>
        )}
      </div>
    </li>
  );
}

/**
 * 「自定义纸型」的参数行：值是一张登记表（json），参数页只报「几项、都叫什么」，
 * 增删改名走弹窗（`components/print/CustomPapersDialog`）。按 kind="custom_papers" 现取现列，
 * 与仓房下拉同一个理由：候选是数据不是话术。
 */
function CustomPapersRow() {
  const { papers } = useCustomPapers();
  const [open, setOpen] = useState(false);
  return (
    <div className="flex items-center gap-2">
      <span className="text-xs text-muted-foreground">
        {papers.length === 0 ? "尚未登记" : `${papers.length} 项：${papers.map((p) => p.name).join("、")}`}
      </span>
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        管理…
      </Button>
      <CustomPapersDialog open={open} onOpenChange={setOpen} />
    </div>
  );
}

/**
 * 「制单默认仓房」的下拉（迁移 0018）。
 *
 * 目录里其它 select 的候选是写死的话术，这一项的候选是仓房档案本身——站长在
 * 「基础档案 › 仓房与货位」里增删改，这里就得跟着变，所以按 kind="warehouse" 现取现列。
 * 库里存的 id 若已停用/删除，补一条写破原因的占位项：下拉静默吞掉真值、显示回
 * 「不预设」，会让人以为参数被谁改了。
 */
function WarehouseSettingChoose({
  label,
  value,
  busy,
  onPick,
}: {
  label: string;
  value: string;
  busy: boolean;
  onPick: (v: string) => void;
}) {
  const { data: warehouses = [] } = useWarehouses();
  const options = warehouses
    .filter((w) => w.is_active !== 0)
    .map((w) => ({ value: String(w.id), label: w.name }));
  if (value && !options.some((o) => o.value === value)) {
    options.unshift({ value, label: `仓房 #${value}（已停用或删除）` });
  }
  return (
    <Choose
      aria-label={label}
      className="w-44"
      value={value}
      disabled={busy}
      onChange={onPick}
      options={[{ value: "", label: "不预设（制单时再选）" }, ...options]}
    />
  );
}
