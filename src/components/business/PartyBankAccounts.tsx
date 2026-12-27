import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { useSession } from "@/store/session";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Choose } from "@/components/business/Choose";

const query = (partyId: number) => ({
  queryKey: ["party-bank-accounts", partyId],
  queryFn: () => api.partyBankAccounts(partyId),
});

export function PartyBankAccounts({ partyId }: { partyId: number }) {
  const master = useSession(s => s.session?.actor.role === "station_master");
  const accounts = useQuery(query(partyId));
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [bank, setBank] = useState("");
  const [holder, setHolder] = useState("");
  const [number, setNumber] = useState("");
  function reset() {
    setEditing(false);
    setBank("");
    setHolder("");
    setNumber("");
  }
  const change = useMutation({
    mutationFn: (id: number | null) => id == null
      ? api.addPartyBankAccount({ party_id: partyId, bank_name: bank.trim(), holder: holder.trim(), account_no: number })
      : api.disablePartyBankAccount(partyId, id),
    onSuccess: async () => {
      reset();
      await qc.invalidateQueries({ queryKey: query(partyId).queryKey });
    },
  });
  return <div className="space-y-3 text-sm">
    <p className="text-xs text-muted-foreground">默认账户在「编辑档案」中维护。其他账户由站长新增或停用。</p>
    {accounts.isPending && <p>正在读取收款账户…</p>}
    {accounts.isError && <p className="text-destructive">读取失败，请刷新重试</p>}
    {accounts.data?.length === 0 && <p>未登记收款账户</p>}
    {accounts.data?.map(a => <div key={a.id} className="flex items-center justify-between gap-2 border-t pt-2">
      <div className="min-w-0 break-words">
        <div>{a.bank_name || "开户行未登记"} · 尾号 {a.tail}</div>
        <div className="text-xs text-muted-foreground">{a.holder} · 账户 #{a.id}</div>
      </div>
      {a.is_default ? <span className="text-xs text-muted-foreground">默认</span> : master &&
        <Button type="button" size="sm" variant="outline" disabled={change.isPending || editing}
          onClick={() => { if (window.confirm("停用尾号 " + a.tail + " 的收款账户？历史流水将保留。")) change.mutate(a.id); }}>停用</Button>}
    </div>)}
    {master && (editing ? <div className="space-y-2">
      <Input aria-label="开户银行" placeholder="开户银行及支行" value={bank} onChange={e => setBank(e.target.value)} />
      <Input aria-label="收款户名" placeholder="收款户名" value={holder} onChange={e => setHolder(e.target.value)} />
      <Input aria-label="收款账号" placeholder="银行账号（4 至 40 位数字）" autoComplete="off" inputMode="numeric" value={number}
        onChange={e => setNumber(e.target.value.replace(/\s/g, ""))} />
      <div className="flex gap-2">
        <Button type="button" size="sm" disabled={change.isPending || !bank.trim() || !holder.trim() || !/^\d{4,40}$/.test(number)}
          onClick={() => change.mutate(null)}>保存收款账户</Button>
        <Button type="button" size="sm" variant="outline" disabled={change.isPending} onClick={reset}>取消</Button>
      </div>
    </div> : <Button type="button" size="sm" variant="outline" disabled={change.isPending} onClick={() => { change.reset(); setEditing(true); }}>新增收款账户</Button>)}
    {change.isError && <p className="text-destructive">{change.error.message}</p>}
  </div>;
}

export function usePayeeAccount(partyId: number | null | undefined, method: string, required = false) {
  const enabled = !!partyId && method === "bank";
  const q = useQuery({ ...query(partyId ?? 0), enabled });
  const [choice, setChoice] = useState<{ party: number; id: number | null } | null>(null);
  const rows = q.data ?? [];
  // 首次展示后固定 ID，后台刷新不能悄悄换到新卡。
  const initial = rows.find(a => a.is_default)?.id ?? (rows.length === 1 ? rows[0].id : null);
  useEffect(() => {
    if (!enabled || !partyId) setChoice(null);
    else if (q.isSuccess && choice?.party !== partyId) setChoice({ party: partyId, id: initial });
  }, [enabled, partyId, q.isSuccess, initial, choice?.party]);
  const selected = choice?.party === partyId && choice ? choice.id : initial;
  const current = enabled ? rows.find(a => a.id === selected) : undefined;
  const stale = selected != null && !current;
  const invalid = enabled && (q.isPending || q.isError || stale || (required && !current));
  const picker = !enabled ? null : <label className="flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">
    对方收款账户
    {q.isPending ? "正在读取…" : q.isError ? <button type="button" className="text-destructive" onClick={() => void q.refetch()}>读取失败，点击重试</button> :
      <Choose aria-label="对方收款账户"
        value={stale ? "stale" : current ? String(current.id) : ""}
        onChange={v => setChoice({ party: partyId!, id: v ? Number(v) : null })}
        invalid={stale || (required && !current)}
        options={[
          ...(stale ? [{ value: "stale", label: "原账户已不可用", disabled: true }] : []),
          ...(!required || !current ? [{ value: "", label: required ? "请选择组织收款账户" : "不登记收款账号", disabled: required }] : []),
          ...rows.map(a => ({ value: String(a.id), label: `${a.bank_name || "银行"} · 尾号 ${a.tail} · ${a.holder} #${a.id}${a.is_default ? "（默认）" : ""}` })),
        ]}
      />}
    {stale && <span className="text-destructive">原账户已变更，请重新选择</span>}
    {q.isSuccess && !rows.length && <span>暂无账户，请在农户单位档案中维护。</span>}
  </label>;
  return { id: current?.id ?? null, tail: current?.tail, invalid, picker, reset: () => setChoice(null) };
}
