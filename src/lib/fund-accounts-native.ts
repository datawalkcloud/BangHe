/**
 * 企业资金账户的原生通道（03 §9.39；`src-tauri/src/fund_accounts.rs`）。
 *
 * 与 mock 同名同形：列表只回尾号，完整账号只在站长显式「查看完整账号」时按 id 取回（留审计）。
 * 付款时后端按 `payer_account_id` 校验并写户快照，前端不传名称/尾号。
 */
import { runningInTauri } from "@/lib/native";
import { api as mock } from "@/mock/api";
import type { FundAccount, FundAccountSaveInput } from "@/lib/constants";

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    throw new Error(typeof e === "string" ? e : e instanceof Error ? e.message : `${cmd} 调用失败`);
  }
}

export const fundAccountsApi = {
  partyBankAccounts: (partyId: number): ReturnType<typeof mock.partyBankAccounts> =>
    runningInTauri() ? call("party_bank_list", { partyId }) : mock.partyBankAccounts(partyId),
  addPartyBankAccount: (input: Parameters<typeof mock.addPartyBankAccount>[0]): Promise<void> =>
    runningInTauri() ? call("party_bank_add", { input }) : mock.addPartyBankAccount(input),
  disablePartyBankAccount: (partyId: number, id: number): Promise<void> =>
    runningInTauri() ? call("party_bank_disable", { partyId, id }) : mock.disablePartyBankAccount(partyId, id),
  fundAccounts: (): Promise<FundAccount[]> =>
    runningInTauri() ? call("fund_account_list") : mock.fundAccounts(),

  saveFundAccount: (input: FundAccountSaveInput): Promise<FundAccount> =>
    runningInTauri() ? call("fund_account_save", { input }) : mock.saveFundAccount(input),

  setFundAccountActive: (id: number, active: boolean): Promise<FundAccount> =>
    runningInTauri() ? call("fund_account_set_active", { id, active }) : mock.setFundAccountActive(id, active),

  setFundAccountDefault: (id: number): Promise<FundAccount> =>
    runningInTauri() ? call("fund_account_set_default", { id }) : mock.setFundAccountDefault(id),

  deleteFundAccount: (id: number): Promise<string> =>
    runningInTauri() ? call("fund_account_delete", { id }) : mock.deleteFundAccount(id),

  revealFundAccount: (id: number): Promise<string> =>
    runningInTauri() ? call("fund_account_reveal", { id }) : mock.revealFundAccount(id),
};
