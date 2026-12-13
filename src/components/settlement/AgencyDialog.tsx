import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { actorId } from "@/store/session";
import { open as chooseFile, save } from "@tauri-apps/plugin-dialog";
import { LandmarkIcon } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { agencyStatus, type AgencyDetail, type AgencyList, type AgencyCandidate } from "@/lib/agency";
import { money, rmbUpper } from "@/lib/format";
import { runningInTauri } from "@/lib/native";
import { useSession } from "@/store/session";
import { AgencyPanel } from "./AgencyPanel";

async function exportBook(d: AgencyDetail) {
  const h = d.head;
  const file = [h.payee_name, "货款代付清单", h.agency_no, (h.total_fen / 100).toFixed(2) + "元"]
    .join("_")
    .replace(/[\\/:*?"<>|]/g, "_");
  const path = await save({ defaultPath: file + ".xlsx", filters: [{ name: "Excel 工作簿", extensions: ["xlsx"] }] });
  if (!path) return;
  const { agencyExcel } = await import("@/lib/agency-excel");
  // 完整账号只在用户已选定保存位置后读取，不放入 React 状态或查询缓存。
  const full = await api.agencyDetail(h.id, true);
  const bytes = Array.from(new Uint8Array(await agencyExcel(full)));
  await api.agencySave(h.id, path, bytes);
  toast.success("已保存付款汇总、农户发放清册和磅单明细");
}

async function printBatch({ head: h, items }: AgencyDetail, detail: boolean) {
  const frame = document.createElement("iframe");
  frame.style.cssText = "position:fixed;left:-10000px;width:1000px;height:800px";
  document.body.appendChild(frame);
  try {
    const doc = frame.contentDocument!;
    const style = doc.createElement("style");
    style.textContent =
      "@page{size:A4 landscape;margin:15mm}body{font:14px sans-serif}h2{text-align:center}table{width:100%;border-collapse:collapse}th,td{padding:6px;border:1px solid #444}tr{break-inside:avoid}td:last-child{text-align:right}";
    doc.head.appendChild(style);
    function line(tag: string, text: string) {
      const el = doc.createElement(tag);
      el.textContent = text;
      doc.body.appendChild(el);
    }
    line("h2", detail ? "货款代付明细清单" : "代收付汇总单");
    line("p", [h.agency_no, h.payee_name, agencyStatus[h.status], h.paid_at.slice(0, 10), h.trade_no].join("　"));
    line("p", ["收款户名", h.bank_account_name, h.bank_name, h.account].join("　"));
    if (detail) {
      const table = doc.createElement("table");
      doc.body.appendChild(table);
      const header = table.createTHead().insertRow();
      ["农户", "结算单号", "交粮日期", "磅单号", "品种", "重量(kg)", "单价(元/吨)", "货款(元)", "本单代付(元)"].forEach(
        (t) => (header.insertCell().textContent = t),
      );
      const body = table.createTBody();
      for (const i of items)
        for (const [n, o] of i.orders.entries()) {
          const row = body.insertRow();
          [
            i.party_name,
            i.settle_no,
            o.business_date,
            o.order_no,
            o.variety,
            String(o.weight / 10),
            (o.price / 100).toFixed(2),
            (o.goods / 100).toFixed(2),
            n === 0 ? (i.amount_fen / 100).toFixed(2) : "同上单",
          ].forEach((t) => (row.insertCell().textContent = t));
        }
    }
    line(
      "p",
      h.farmer_count +
        " 户　" +
        h.settlement_count +
        " 张结算单　" +
        h.order_count +
        " 张磅单　合计 " +
        money(h.total_fen) +
        "　" +
        rmbUpper(h.total_fen),
    );
    line("p", "制单人：____________　　　复核人：____________　　　代收主体签收：____________");
    frame.contentWindow!.print();
    await api.logPrint({
      doc_type: detail ? "agency_payment_detail" : "agency_payment",
      doc_no: h.agency_no, paper: "A4", printer_name: "系统打印预览", channel: "preview",
      is_reprint: false, operator_id: actorId(),
    });
  } finally {
    window.setTimeout(() => frame.remove(), 1000);
  }
}

const actions = { pay: "登记汇款", cancel: "作废代付单", reverse: "全额冲销" } as const;
type Action = keyof typeof actions;

export function AgencyDialog() {
  const canPay = useSession((s) => s.can("pay.record"));
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [pool, setPool] = useState<AgencyList>();
  const [busy, setBusy] = useState(false);
  const [detail, setDetail] = useState<AgencyDetail>();
  const [action, setAction] = useState<Action>();
  const [value, setValue] = useState("");
  const [image, setImage] = useState("");
  if (!runningInTauri() || !canPay) return null;
  const h = detail?.head;
  async function run(job: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    try {
      await job();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  function reload() {
    setDetail(undefined);
    setAction(undefined);
    setValue("");
    setImage("");
    setPool(undefined);
    void run(async () => setPool(await api.agencyList()));
  }
  function update(d: AgencyDetail) {
    setDetail(d);
    setAction(undefined);
    setValue("");
    void client.invalidateQueries();
  }
  function create(rows: AgencyCandidate[]) {
    void run(async () => {
      const lines: [number, number][] = rows.map((i) => [i.settlement_id, i.amount_fen]);
      update(await api.agencyCreate(rows[0].method_code, lines));
      toast.success("已生成代收付批次，所选结算单已锁定");
    });
  }
  function submit() {
    if (!h || !action) return;
    void run(async () => {
      update(await api.agencyChange(h.id, action, value));
      toast.success(action === "pay" ? "已登记代付，关联结算单已核销" : "已释放结算单，可重新归集");
    });
  }
  async function receipt() {
    if (!h) return;
    const path = h.has_receipt
      ? null
      : await chooseFile({
          multiple: false,
          filters: [{ name: "银行回单图片", extensions: ["png", "jpg", "jpeg", "bmp"] }],
        });
    if (!path && !h.has_receipt) return;
    const result = await api.agencyReceipt(h.id, path);
    setImage(result.dataUrl);
    if (path) setDetail(await api.agencyDetail(h.id));
  }
  return (
    <>
      <Button
        size="sm"
        variant="outline"
        onClick={() => {
          setOpen(true);
          reload();
        }}
      >
        <LandmarkIcon />
        代收付批次
      </Button>
      <Dialog
        open={open}
        onOpenChange={(v) => {
          if (!busy) {
            setOpen(v);
            if (!v) {
              setImage("");
              setDetail(undefined);
              setPool(undefined);
            }
          }
        }}
      >
        <DialogContent className="max-h-[90vh] max-w-[min(980px,95vw)] gap-4 overflow-y-auto">
          <DialogHeader>
            <DialogTitle>代收付批次{h && " · " + h.agency_no}</DialogTitle>
          </DialogHeader>
          {detail && h ? (
            <>
              <div className="flex items-start justify-between gap-4 rounded-lg bg-muted/60 p-4">
                <div className="space-y-1">
                  <strong>
                    {h.payee_name}　·　{agencyStatus[h.status]}
                  </strong>
                  <p className="text-xs">
                    收款户名　{h.bank_account_name}　{h.bank_name}　{h.account}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {h.farmer_count} 户　{h.settlement_count} 张结算单　{h.order_count} 张磅单
                  </p>
                  {h.trade_no && (
                    <p>
                      银行流水　{h.trade_no}　{h.paid_at.slice(0, 10)}
                    </p>
                  )}
                  {h.cancel_reason && <p>原因　{h.cancel_reason}</p>}
                </div>
                <div className="text-right">
                  <strong className="text-xl tabular-nums">{money(h.total_fen)}</strong>
                  <p className="text-xs">{rmbUpper(h.total_fen)}</p>
                </div>
              </div>
              <div className="max-h-[37vh] overflow-auto rounded-md border">
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 bg-muted">
                    <tr>
                      {["农户", "结算单号", "磅单号", "开户行 / 账号", "代付金额"].map((t) => (
                        <th key={t} className="p-2 last:text-right">
                          {t}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {detail.items.map((i) => (
                      <tr key={i.settlement_id} className="border-t">
                        <td className="p-2">{i.party_name}</td>
                        <td className="p-2">{i.settle_no}</td>
                        <td className="p-2">
                          {i.orders.map((o) => (
                            <div key={o.order_no}>
                              {o.order_no} · {o.variety} {o.weight / 10} kg
                            </div>
                          ))}
                        </td>
                        <td className="p-2">
                          {i.bank_name} {i.account}
                        </td>
                        <td className="p-2 text-right tabular-nums">{money(i.amount_fen)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {image && (
                <button onClick={() => setImage("")}>
                  <img className="mx-auto max-h-80" src={image} alt="银行回单，点击收起" />
                </button>
              )}
              {action ? (
                <div className="space-y-2 rounded-md border p-3">
                  <p className="font-medium">
                    {actions[action]} · {money(h.total_fen)}
                  </p>
                  <p className="text-xs">
                    {action === "pay"
                      ? "请核对实际转账金额和收款账户。确认后整批核销，系统不会发起银行转账。"
                      : action === "reverse"
                        ? "仅在整笔款已退回后冲销。将恢复全部结算单的未付余额。"
                        : "作废后将释放本批所有结算单。"}
                  </p>
                  <div className="flex gap-2">
                    <Input
                      value={value}
                      onChange={(e) => setValue(e.target.value)}
                      placeholder={action === "pay" ? "填写银行流水号" : "填写原因"}
                    />
                    <Button
                      variant="outline"
                      disabled={busy}
                      onClick={() => {
                        setValue("");
                        setAction(undefined);
                      }}
                    >
                      返回
                    </Button>
                    <Button disabled={busy || !value.trim()} onClick={submit}>
                      确认{actions[action]}
                    </Button>
                  </div>
                </div>
              ) : (
                <fieldset disabled={busy} className="flex flex-wrap items-center gap-2">
                  <Button variant="ghost" size="sm" onClick={reload}>
                    返回列表
                  </Button>
                  <div className="flex-1" />
                  {(h.has_receipt || h.status === "paid") && (
                    <Button size="sm" variant="outline" onClick={() => run(receipt)}>
                      {h.has_receipt ? "查看回单" : "上传回单"}
                    </Button>
                  )}
                  <Button size="sm" variant="outline" onClick={() => run(() => printBatch(detail, false))}>
                    打印汇总
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => run(() => printBatch(detail, true))}>
                    打印明细
                  </Button>
                  {["pending", "paid"].includes(h.status) && (
                    <Button size="sm" variant="outline" onClick={() => run(() => exportBook(detail))}>
                      导出 Excel（含完整账号）
                    </Button>
                  )}
                  {h.status === "paid" && (
                    <Button size="sm" variant="outline" onClick={() => setAction("reverse")}>
                      冲销
                    </Button>
                  )}
                  {h.status === "pending" && (
                    <>
                      <Button size="sm" variant="outline" onClick={() => setAction("cancel")}>
                        作废
                      </Button>
                      <Button size="sm" onClick={() => setAction("pay")}>
                        登记汇款
                      </Button>
                    </>
                  )}
                </fieldset>
              )}
            </>
          ) : pool ? (
            <AgencyPanel
              data={pool}
              busy={busy}
              onCreate={create}
              onOpen={(id) =>
                run(async () => setDetail(await api.agencyDetail(id)))
              }
            />
          ) : busy ? (
            <p>正在读取代付清单…</p>
          ) : (
            <Button onClick={reload}>重新加载</Button>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
