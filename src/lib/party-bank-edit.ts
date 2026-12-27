/** 已有行不下发完整卡号。account_no 留空时，后端按原 ID 读取。 */
export interface BankRow {
  id: number | null;
  bank_name: string;
  holder: string;
  account_no: string;
  is_default: boolean;
  tail: string;
}

export interface BankEdit {
  expected_ids: number[];
  rows: BankRow[];
}

export function bankEditError(rows: BankRow[]): string {
  const seen = new Set<string>();
  for (const [i, row] of rows.entries()) {
    const prefix = "账户 " + (i + 1);
    if (row.id == null && !row.bank_name.trim()) return prefix + " 请选择开户行";
    if (row.id != null && !row.account_no) continue;
    if (!/^\d{4,40}$/.test(row.account_no)) return prefix + " 请填写 4 至 40 位银行账号";
    if (seen.has(row.account_no)) return prefix + " 与其他账户的账号重复";
    seen.add(row.account_no);
  }
  return "";
}
