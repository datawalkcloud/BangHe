import { FilterChoose } from "@/components/business/FilterChoose";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { KeypadInput, digitKeys } from "@/components/ui/keypad";
import { useBankTree } from "@/hooks/useLookups";
import type { BankRow } from "@/lib/party-bank-edit";

/** 单行开户行编辑：总行/支行两级级联；字典认不中（老档案手录值）时回落自由文本 */
export function BankNameField({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (v: string) => void;
  disabled: boolean;
}) {
  const { tree: bankTree, findBank } = useBankTree();
  const trimmed = value.trim();
  const pick = findBank(trimmed || null);
  const manual = trimmed !== "" && pick == null;
  if (bankTree.length === 0 || manual) {
    return (
      <div className="flex items-center gap-2">
        <Input
          value={value}
          disabled={disabled}
          placeholder="总行或网点名称"
          onChange={(e) => onChange(e.target.value)}
          className="text-sm"
        />
        {manual && bankTree.length > 0 && (
          <Button type="button" variant="outline" size="xs" className="shrink-0" disabled={disabled} onClick={() => onChange("")}>
            改用下拉
          </Button>
        )}
      </div>
    );
  }
  const headNode = pick ? bankTree.find((n) => n.head.name === pick.head) : undefined;
  return (
    <div className="flex flex-col gap-1.5">
      <FilterChoose
        aria-label="开户银行总行"
        value={pick?.head ?? ""}
        disabled={disabled}
        placeholder="搜索并选择总行"
        emptyText="没有匹配的总行，请到「基础档案 › 开户银行」维护"
        onChange={(v) => onChange(v)}
        options={bankTree.map((n) => n.head.name)}
      />
      {headNode && headNode.children.length > 0 && (
        <FilterChoose
          aria-label="开户银行支行"
          value={pick?.child ?? ""}
          disabled={disabled}
          placeholder="搜索支行（留空即按总行）"
          emptyText="该总行下暂无网点，留空即按总行"
          onChange={(v) => onChange(v || headNode.head.name)}
          options={headNode.children.map((c) => c.name)}
        />
      )}
    </div>
  );
}

export function BankRowsEditor({
  rows,
  onChange,
  partyName,
  disabled,
}: {
  rows: BankRow[];
  onChange: (rows: BankRow[]) => void;
  partyName: string;
  disabled: boolean;
}) {
  const patchRow = (index: number, patch: Partial<BankRow>) =>
    onChange(rows.map((r, i) => (i === index ? { ...r, ...patch } : r)));

  const setDefault = (index: number) =>
    onChange(rows.map((r, i) => ({ ...r, is_default: i === index })));

  const addRow = () =>
    onChange([
      ...rows,
      { id: null, bank_name: "", holder: "", account_no: "", is_default: rows.length === 0, tail: "" },
    ]);

  const removeRow = (index: number) => {
    const next = rows.filter((_, i) => i !== index);
    if (rows[index].is_default && next.length > 0 && !next.some((r) => r.is_default)) {
      next[0] = { ...next[0], is_default: true };
    }
    onChange(next);
  };

  return (
    <div className="col-span-full flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>收款账户 · 保存档案后生效</span>
        {!disabled && (
          <Button type="button" variant="outline" size="xs" onClick={addRow}>
            新增银行账户
          </Button>
        )}
      </div>
      {rows.some(row => row.id != null) && (
        <p className="text-xs text-muted-foreground">已有账号只显示尾号。换卡请填写完整新账号，留空保留原号。</p>
      )}
      {rows.length === 0 ? (
        <div className="rounded-md border border-dashed px-3 py-4 text-center text-xs text-muted-foreground">
          暂无银行账户
        </div>
      ) : (
        rows.map((row, index) => (
          <div key={row.id ?? `new-${index}`} className="flex flex-col gap-2 rounded-md border p-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <span>账户 {index + 1}{row.tail && " · 尾号 " + row.tail}</span>
                {row.is_default && (
                  <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[11px] text-primary">默认账户</span>
                )}
              </div>
              {!disabled && (
                <div className="flex items-center gap-1.5">
                  {!row.is_default && (
                    <Button type="button" variant="outline" size="xs" onClick={() => setDefault(index)}>
                      设为默认
                    </Button>
                  )}
                  <Button type="button" variant="ghost" size="xs" className="text-destructive" onClick={() => removeRow(index)}>
                    {row.id != null ? "停用" : "移除"}
                  </Button>
                </div>
              )}
            </div>
            <div className="grid gap-2 sm:grid-cols-3">
              <div className="flex flex-col gap-1 text-xs text-muted-foreground">
                <span>开户行（总行、支行）</span>
                <BankNameField value={row.bank_name} disabled={disabled} onChange={(v) => patchRow(index, { bank_name: v })} />
              </div>
              <div className="flex flex-col gap-1 text-xs text-muted-foreground">
                <span>银行户名</span>
                <Input
                  value={row.holder}
                  disabled={disabled}
                  placeholder={partyName || "默认使用档案名称"}
                  onChange={(e) => patchRow(index, { holder: e.target.value })}
                  className="text-sm"
                />
              </div>
              <div className="flex flex-col gap-1 text-xs text-muted-foreground">
                <span>银行账号</span>
                <KeypadInput
                  aria-label="银行账号"
                  value={row.account_no}
                  disabled={disabled}
                  placeholder={row.id != null && row.tail ? `尾号 ${row.tail}，留空保留` : "银行账号"}
                  onChangeValue={(v) => patchRow(index, { account_no: v.replace(/[^\d]/g, "") })}
                  keys={digitKeys()}
                  columns={6}
                  maxLength={40}
                  toggleLabel="数字"
                  inputMode="numeric"
                  autoComplete="off"
                  inputClassName="tnum text-sm"
                />
              </div>
            </div>
          </div>
        ))
      )}
    </div>
  );
}
