import { useMemo, useState } from "react";
import { agencyStatus } from "@/lib/agency";
import type { AgencyCandidate, AgencyList } from "@/lib/agency";

const yuan = (fen: number) => new Intl.NumberFormat("zh-CN", { style: "currency", currency: "CNY" }).format(fen / 100);

export function AgencyPanel({
  data,
  busy,
  onCreate,
  onOpen,
}: {
  data: AgencyList;
  busy: boolean;
  onCreate: (rows: AgencyCandidate[]) => void;
  onOpen: (id: number) => void;
}) {
  const [tab, setTab] = useState<"pool" | "batch">(data.candidates.length ? "pool" : "batch");
  const [method, setMethod] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [kw, setKw] = useState("");
  const [batchKw, setBatchKw] = useState("");
  const [picked, setPicked] = useState<ReadonlySet<number>>(new Set());

  const reset = (fn: () => void) => {
    fn();
    setPicked(new Set());
  };

  // 按「代收方式」分组（一个方式＝一个代收主体），候选结算单归到各自方式下
  const groups = useMemo(() => {
    const m = new Map<string, { name: string; payee: string; count: number; fen: number }>();
    for (const c of data.candidates) {
      const g = m.get(c.method_code) ?? { name: c.method_name, payee: c.payee_name, count: 0, fen: 0 };
      g.count += 1;
      g.fen += c.amount_fen;
      m.set(c.method_code, g);
    }
    return [...m.entries()].sort((a, b) => b[1].fen - a[1].fen);
  }, [data.candidates]);

  const rows = useMemo(() => {
    const k = kw.trim();
    return data.candidates.filter(
      (c) =>
        c.method_code === (method || groups[0]?.[0]) &&
        (!from || c.business_date >= from) &&
        (!to || c.business_date <= to) &&
        (!k || c.settle_no.includes(k) || c.party_name.includes(k) || c.orders.some((o) => o.order_no.includes(k))),
    );
  }, [data.candidates, method, groups, from, to, kw]);

  const readyRows = rows.filter((r) => r.ready);
  const chosen = readyRows.filter((c) => picked.has(c.settlement_id));
  const chosenFen = chosen.reduce((s, c) => s + c.amount_fen, 0);
  const chosenOrders = chosen.reduce((s, c) => s + c.orders.length, 0);
  const allChecked = readyRows.length > 0 && readyRows.every((r) => picked.has(r.settlement_id));

  const batches = useMemo(() => {
    const k = batchKw.trim();
    return data.batches.filter(
      (b) => !k || b.agency_no.includes(k) || b.payee_name.includes(k) || b.method_code.includes(k) || b.trade_no.includes(k),
    );
  }, [data.batches, batchKw]);

  const inputCls =
    "h-7 rounded border border-border bg-background px-2 text-xs text-foreground outline-none focus:ring-1 focus:ring-primary";

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-1 border-b border-border text-xs">
        {(
          [
            ["pool", "待归集"],
            ["batch", "代付记录"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            onClick={() => reset(() => setTab(id))}
            className={`px-3 py-1.5 ${tab === id ? "border-b-2 border-primary font-semibold text-foreground" : "text-muted-foreground"}`}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === "pool" ? (
        <>
          <p className="text-xs text-muted-foreground">
            按代收方式勾选结算单。生成后锁定金额和收款信息，农户资料缺失请先在「农户单位」补齐。
          </p>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <select
              aria-label="代收方式"
              value={method || groups[0]?.[0] || ""}
              onChange={(e) => reset(() => setMethod(e.target.value))}
              className={inputCls}
            >
              {!groups.length && <option value="">暂无待归集的代收方式</option>}
              {groups.map(([code, g]) => (
                <option key={code} value={code}>
                  {g.name}（{g.payee}｜{g.count}单 {yuan(g.fen)}）
                </option>
              ))}
            </select>
            <input
              aria-label="起始日期"
              type="date"
              value={from}
              onChange={(e) => reset(() => setFrom(e.target.value))}
              className={inputCls}
            />
            <span className="text-muted-foreground">至</span>
            <input aria-label="截止日期" type="date" value={to} onChange={(e) => reset(() => setTo(e.target.value))} className={inputCls} />
            <input
              value={kw}
              onChange={(e) => reset(() => setKw(e.target.value))}
              placeholder="姓名/结算单号/磅单号"
              className={`${inputCls} w-44`}
            />
          </div>

          <div className="max-h-[40vh] overflow-y-auto rounded border border-border">
            <table className="w-full text-xs">
              <thead className="sticky top-0 bg-muted text-muted-foreground">
                <tr>
                  <th className="w-8 px-2 py-1.5 text-left">
                    <input
                      type="checkbox"
                      aria-label="全选当前可代付结算单" checked={allChecked}
                      disabled={busy || readyRows.length === 0}
                      onChange={(e) =>
                        setPicked(e.target.checked ? new Set(readyRows.map((r) => r.settlement_id)) : new Set())
                      }
                    />
                  </th>
                  <th className="px-2 py-1.5 text-left font-medium">结算单号</th>
                  <th className="px-2 py-1.5 text-left font-medium">磅单号</th>
                  <th className="px-2 py-1.5 text-left font-medium">日期</th>
                  <th className="px-2 py-1.5 text-left font-medium">农户</th>
                  <th className="px-2 py-1.5 text-right font-medium">金额</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((c) => (
                  <tr key={c.settlement_id} className="border-t border-border odd:bg-background even:bg-muted/40">
                    <td className="px-2 py-1">
                      <input
                        type="checkbox"
                        disabled={!c.ready || busy}
                        aria-label={"选择结算单" + c.settle_no} checked={picked.has(c.settlement_id)}
                        onChange={(e) =>
                          setPicked((prev) => {
                            const n = new Set(prev);
                            if (e.target.checked) n.add(c.settlement_id);
                            else n.delete(c.settlement_id);
                            return n;
                          })
                        }
                      />
                    </td>
                    <td className="px-2 py-1">
                      {c.settle_no}
                      {!c.ready && (
                        <span className="ml-1 rounded bg-muted px-1 text-[10px] text-muted-foreground">
                          银行资料缺失
                        </span>
                      )}
                    </td>
                    <td
                      className="max-w-40 truncate px-2 py-1 text-muted-foreground"
                      title={c.orders.map((o) => o.order_no).join("、")}
                    >
                      {c.orders.map((o) => o.order_no).join("、") || "-"}
                    </td>
                    <td className="px-2 py-1">{c.business_date}</td>
                    <td className="px-2 py-1">{c.party_name}</td>
                    <td className="px-2 py-1 text-right tabular-nums">{yuan(c.amount_fen)}</td>
                  </tr>
                ))}
                {rows.length === 0 && (
                  <tr>
                    <td colSpan={6} className="px-2 py-6 text-center text-muted-foreground">
                      当前筛选无待归集结算单
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          <div className="flex items-center justify-between text-xs">
            <span className="text-muted-foreground">
              已选 <b className="text-foreground tabular-nums">{new Set(chosen.map((c) => c.party_id)).size}</b> 户 /{" "}
              <b className="text-foreground tabular-nums">{chosenOrders}</b> 单 /{" "}
              <b className="text-foreground tabular-nums">{yuan(chosenFen)}</b>
            </span>
            <button
              disabled={busy || chosen.length === 0}
              onClick={() => onCreate(chosen)}
              className="h-7 rounded bg-primary px-3 font-medium text-primary-foreground disabled:opacity-50"
            >
              {busy ? "处理中…" : "生成代收付批次"}
            </button>
          </div>
        </>
      ) : (
        <>
          <input
            value={batchKw}
            onChange={(e) => setBatchKw(e.target.value)}
            placeholder="批次号/代收主体/流水号"
            className={`${inputCls} w-56 self-start`}
          />
          <div className="max-h-[40vh] overflow-y-auto rounded border border-border">
            <table className="w-full text-xs">
              <thead className="sticky top-0 bg-muted text-muted-foreground">
                <tr>
                  {["创建日期", "批次号", "代收主体", "户数", "结算单 / 磅单", "金额", "状态", ""].map((h, i) => (
                    <th key={i} className={`px-2 py-1.5 text-left font-medium ${h === "金额" ? "text-right" : ""}`}>
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {batches.map((b) => (
                  <tr key={b.id} className="border-t border-border odd:bg-background even:bg-muted/40">
                    <td className="px-2 py-1">{b.created_at.slice(0, 10)}</td>
                    <td className="px-2 py-1">{b.agency_no}</td>
                    <td className="px-2 py-1">{b.payee_name}</td>
                    <td className="px-2 py-1 tabular-nums">{b.farmer_count}</td>
                    <td className="px-2 py-1 tabular-nums">
                      {b.settlement_count}/{b.order_count}
                    </td>
                    <td className="px-2 py-1 text-right tabular-nums">{yuan(b.total_fen)}</td>
                    <td className="px-2 py-1">
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] ${b.status === "paid" ? "bg-primary/15 text-primary" : "bg-muted text-muted-foreground"}`}
                      >
                        {agencyStatus[b.status]}
                      </span>
                    </td>
                    <td className="px-2 py-1 text-right">
                      <button
                        onClick={() => onOpen(b.id)}
                        className="h-6 rounded border border-border px-2 text-foreground hover:bg-muted"
                      >
                        详情
                      </button>
                    </td>
                  </tr>
                ))}
                {batches.length === 0 && (
                  <tr>
                    <td colSpan={8} className="px-2 py-6 text-center text-muted-foreground">
                      暂无代付记录
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
