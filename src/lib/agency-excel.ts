import ExcelJS from "exceljs";
import { agencyStatus, type AgencyDetail } from "./agency";

const THIN = { style: "thin" as const, color: { argb: "FF999999" } };
const BORDER = { top: THIN, left: THIN, bottom: THIN, right: THIN };
const GRAY = { type: "pattern" as const, pattern: "solid" as const, fgColor: { argb: "FFEFEFEF" } };
const yuan = (fen: number) => fen / 100;

export async function agencyExcel({ head, items }: AgencyDetail): Promise<ExcelJS.Buffer> {
  const wb = new ExcelJS.Workbook();
  const status = agencyStatus[head.status];

  const newSheet = (title: string, widths: number[]) => {
    const ws = wb.addWorksheet(title, {
      views: [{ showGridLines: false }],
      pageSetup: { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
    });
    ws.columns = widths.map((width) => ({ width }));
    ws.mergeCells(1, 1, 1, widths.length);
    const t = ws.getCell(1, 1);
    t.value = title;
    t.font = { size: 15, bold: true };
    t.alignment = { horizontal: "center", vertical: "middle" };
    ws.getRow(1).height = 26;
    ws.mergeCells(2, 1, 2, widths.length);
    const s = ws.getCell(2, 1);
    s.value = `代付批次：${head.agency_no}　　代收主体：${head.payee_name}　　状态：${status}`;
    s.font = { size: 10, color: { argb: "FF666666" } };
    s.alignment = { horizontal: "center" };
    return ws;
  };

  const headerRow = (ws: ExcelJS.Worksheet, texts: string[]) => {
    const row = ws.getRow(3);
    texts.forEach((v, i) => {
      const c = row.getCell(i + 1);
      c.value = v;
      c.fill = GRAY;
      c.alignment = { horizontal: "center", vertical: "middle" };
    });
    row.font = { bold: true };
    row.height = 20;
  };

  const box = (ws: ExcelJS.Worksheet, cols: number, from: number) => {
    for (let i = from; i <= ws.rowCount; i++) {
      const row = ws.getRow(i);
      for (let j = 1; j <= cols; j++) row.getCell(j).border = BORDER;
    }
  };

  const summary = newSheet("付款汇总单", [14, 20, 14, 20, 14, 22]);
  const fields: Array<[string, string, boolean]> = [
    ["名称", head.bank_account_name, false],
    ["单号", head.agency_no, true],
    ["银行资料", `${head.bank_name}　账号 ${head.account}`, true],
    ["付款日期", head.paid_at.slice(0, 10) || "未付款", false],
    ["流水号", head.trade_no || "—", true],
    ["金额（元）", yuan(head.total_fen).toFixed(2), false],
    ["统计", `农户 ${head.farmer_count} 人 · 结算单 ${head.settlement_count} 张 · 磅单 ${head.order_count} 张`, false],
    ["状态", status, false],
  ];
  fields.forEach(([k, v, isText], i) => {
    const r = 4 + i;
    const kc = summary.getRow(r).getCell(1);
    kc.value = k;
    kc.font = { bold: true };
    kc.fill = GRAY;
    summary.mergeCells(r, 2, r, 6);
    const vc = summary.getRow(r).getCell(2);
    vc.value = k === "金额（元）" ? Number(v) : v;
    if (k === "金额（元）") vc.numFmt = "0.00";
    if (isText) vc.numFmt = "@";
  });
  summary.mergeCells(13, 1, 13, 6);
  const sign = summary.getRow(13);
  sign.getCell(1).value =
    "制单：＿＿＿＿　财务复核：＿＿＿＿　村方签收：＿＿＿＿　领款人签字：＿＿＿＿　日期：＿＿＿＿";
  sign.height = 30;
  box(summary, 6, 4);

  const roster = newSheet("农户发放清册", [6, 12, 14, 24, 24, 10, 14]);
  headerRow(roster, ["序号", "姓名", "户名", "开户银行", "账号", "磅单数", "金额（元）"]);
  const farmers = new Map<
    number,
    { name: string; acct: string; bank: string; no: string; orders: number; fen: number }
  >();
  for (const it of items) {
    const f = farmers.get(it.party_id) ?? {
      name: it.party_name,
      acct: it.bank_account_name,
      bank: it.bank_name,
      no: it.account,
      orders: 0,
      fen: 0,
    };
    f.orders += it.orders.length;
    f.fen += it.amount_fen;
    farmers.set(it.party_id, f);
  }
  let seq = 1;
  let rosterOrders = 0;
  let rosterFen = 0;
  for (const f of farmers.values()) {
    const row = roster.getRow(3 + seq);
    row.values = [seq, f.name, f.acct, f.bank, f.no, f.orders, yuan(f.fen)];
    row.getCell(5).numFmt = "@";
    row.getCell(7).numFmt = "0.00";
    rosterOrders += f.orders;
    rosterFen += f.fen;
    seq++;
  }
  const rTotal = roster.getRow(3 + seq);
  rTotal.values = ["", "合计", "", "", "", rosterOrders, yuan(rosterFen)];
  rTotal.font = { bold: true };
  rTotal.getCell(7).numFmt = "0.00";
  rTotal.fill = GRAY;
  box(roster, 7, 3);

  const detail = newSheet("磅单结算明细", [14, 14, 24, 24, 12, 14, 16, 16, 16, 16]);
  headerRow(detail, [
    "日期",
    "姓名",
    "结算单号",
    "磅单号",
    "品种",
    "重量(kg)",
    "单价(元/吨)",
    "货款(元)",
    "结算扣减(元)",
    "实付分配(元)",
  ]);
  let r = 4;
  let goodsFen = 0;
  let cutFen = 0;
  for (const it of items) {
    const rows = it.orders.map((o) => ({ o, name: it.party_name, settle: it.settle_no, cut: 0 }));
    let rest = it.orders.reduce((s, o) => s + o.goods, 0) - it.amount_fen;
    for (let i = rows.length - 1; i >= 0 && rest > 0; i--) {
      const c = Math.min(rest, rows[i].o.goods);
      rows[i].cut = c;
      rest -= c;
    }
    for (const x of rows) {
      goodsFen += x.o.goods;
      cutFen += x.cut;
      const row = detail.getRow(r++);
      row.values = [
        x.o.business_date,
        x.name,
        x.settle,
        x.o.order_no,
        x.o.variety,
        x.o.weight / 10,
        x.o.price / 100,
        yuan(x.o.goods),
        yuan(x.cut),
        yuan(x.o.goods - x.cut),
      ];
      row.getCell(3).numFmt = "@";
      row.getCell(4).numFmt = "@";
      row.getCell(6).numFmt = "0.0";
      row.getCell(7).numFmt = "0.00";
      [8, 9, 10].forEach((c) => {
        row.getCell(c).numFmt = "0.00";
      });
    }
  }
  const dTotal = detail.getRow(r);
  dTotal.values = ["", "合计", "", "", "", "", "", yuan(goodsFen), yuan(cutFen), yuan(goodsFen - cutFen)];
  dTotal.font = { bold: true };
  [8, 9, 10].forEach((c) => {
    dTotal.getCell(c).numFmt = "0.00";
  });
  dTotal.fill = GRAY;
  box(detail, 10, 3);

  if (
    rosterFen !== head.total_fen ||
    goodsFen - cutFen !== head.total_fen ||
    rosterOrders !== head.order_count ||
    farmers.size !== head.farmer_count
  )
    throw new Error("付款总额、农户或磅单明细不一致，已停止导出");
  return wb.xlsx.writeBuffer();
}
