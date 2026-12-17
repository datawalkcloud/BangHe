/**
 * 农户签约与粮款代发的原生通道（03 §9.37/§9.38；briefs/农户签约与粮款代发-产品规划.md）。
 *
 * 后端在 `src-tauri/src/disbursement.rs`（资格 / 签约 / 待付清单 / 分户清单 / 存量核对）
 * 与 `src-tauri/src/settlements.rs`（`org_payment_add` 按组织汇总登记付款）。
 * 浏览器预览走 `src/mock/api.ts` 的同名方法：两边返回**同一份字段**，页面零分支。
 *
 * 三条口径在这里说清楚，免得页面上各写一份：
 *  - 「待付」与「待确认」是两个数：已指定该组织的才进 `designated`（§业务规则 6）；
 *  - 账号只出掩码尾号（`account_tail`），完整账号不经这条读路径出门；
 *  - 一次汇款的收款主体/账户/渠道在**命令层**判死，任一票不过整批回滚（§业务规则 5），
 *    前端的确认框只是把同一份约束讲给人听。
 */
import { runningInTauri } from "@/lib/native";
import { api as mock } from "@/mock/api";
import type {
  BatchPayResult,
  DesignateInput,
  DisbursementContract,
  DisbursementOrg,
  OrgBreakdownRow,
  OrgOption,
  OrgPayInput,
  OrgPaymentBatch,
  OrgPendingResult,
  OrgRegionRow,
  ReconcileResult,
  ReconcileRow,
  Settlement,
} from "@/mock/types";

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    throw new Error(typeof e === "string" ? e : e instanceof Error ? e.message : `${cmd} 调用失败`);
  }
}

/** 命令层的中文短句直接上屏：这些句子是设计的一部分（说清"被谁占到什么时候"），不要改写。 */
type EnableInput = Parameters<typeof mock.disbursementOrgEnable>[0];
type UpdateInput = Parameters<typeof mock.disbursementOrgUpdate>[0];
type StatusInput = Parameters<typeof mock.setDisbursementOrgStatus>[0];
type ContractInput = Parameters<typeof mock.saveContract>[0];
type TerminateInput = Parameters<typeof mock.terminateContract>[0];
type ConfirmInput = Parameters<typeof mock.reconcileConfirm>[0];

export const disbursementApi = {
  /** 组织列表：全称、地区、有效签约户数、待付、期间已付、启停状态 */
  disbursementOrgs: (
    keyword = "",
    township?: string | null,
    village?: string | null,
    status?: string | null,
    dateFrom?: string | null,
    dateTo?: string | null,
  ): Promise<DisbursementOrg[]> =>
    runningInTauri()
      ? call("disbursement_org_list", { keyword, township: township ?? null, village: village ?? null, status: status ?? null, dateFrom: dateFrom ?? null, dateTo: dateTo ?? null })
      : mock.disbursementOrgs(keyword, township, village, status, dateFrom, dateTo),

  disbursementOrgGet: (partyId: number): Promise<DisbursementOrg | null> =>
    runningInTauri() ? call("disbursement_org_get", { partyId }) : mock.disbursementOrgGet(partyId),

  disbursementOrgRegions: (): Promise<OrgRegionRow[]> =>
    runningInTauri() ? call("disbursement_org_regions") : mock.disbursementOrgRegions(),

  /** 启用中的组织简表（建档/付款处"选一家"用） */
  disbursementOrgOptions: (): Promise<OrgOption[]> =>
    runningInTauri() ? call("disbursement_org_options") : mock.disbursementOrgOptions(),

  disbursementOrgContracts: (partyId: number, includeTerminated = false): Promise<DisbursementContract[]> =>
    runningInTauri() ? call("disbursement_org_contracts", { partyId, includeTerminated }) : mock.disbursementOrgContracts(partyId, includeTerminated),

  disbursementOrgPending: (partyId: number): Promise<OrgPendingResult> =>
    runningInTauri() ? call("disbursement_org_pending", { partyId }) : mock.disbursementOrgPending(partyId),

  disbursementOrgBatches: (partyId: number, dateFrom?: string | null, dateTo?: string | null): Promise<OrgPaymentBatch[]> =>
    runningInTauri() ? call("disbursement_org_batches", { partyId, dateFrom: dateFrom ?? null, dateTo: dateTo ?? null }) : mock.disbursementOrgBatches(partyId, dateFrom, dateTo),

  /** 分户清单：按组织 + 汇总单号出具，可打印/导出（不含证号、手机号与完整账号）。
   *  `is_batch`＝true 走汇总额（HZ），false 走单票付款流水号（FK）——两者编号可能同字面，必须分型查询。 */
  disbursementBreakdown: (no: string, isBatch: boolean): Promise<OrgBreakdownRow[]> =>
    runningInTauri() ? call("disbursement_breakdown", { no, isBatch }) : mock.disbursementBreakdown(no, isBatch),

  /** 农户端读同一份签约（含历史） */
  partyContracts: (partyId: number): Promise<DisbursementContract[]> =>
    runningInTauri() ? call("party_contract_list", { partyId }) : mock.partyContracts(partyId),

  partyEffectiveContract: (partyId: number): Promise<DisbursementContract | null> =>
    runningInTauri() ? call("party_effective_contract", { partyId }) : mock.partyEffectiveContract(partyId),

  /** 存量待核对：旧默认代收码 + 在册签约缺失 */
  contractReconcilePending: (): Promise<ReconcileRow[]> =>
    runningInTauri() ? call("contract_reconcile_pending") : mock.contractReconcilePending(),

  /** 已指定组织却缺签约依据的未清单据（复核名单） */
  contractReviewUnbacked: (): Promise<Awaited<ReturnType<typeof mock.disbursementOrgPending>>["designated"]> =>
    runningInTauri() ? call("contract_review_unbacked") : mock.contractReviewUnbacked(),

  disbursementOrgEnable: (input: EnableInput): Promise<DisbursementOrg> =>
    runningInTauri() ? call("disbursement_org_enable", { input }) : mock.disbursementOrgEnable(input),

  disbursementOrgUpdate: (input: UpdateInput): Promise<DisbursementOrg> =>
    runningInTauri() ? call("disbursement_org_update", { input }) : mock.disbursementOrgUpdate(input),

  disbursementOrgStatus: (input: StatusInput): Promise<DisbursementOrg> =>
    runningInTauri() ? call("disbursement_org_status", { input }) : mock.setDisbursementOrgStatus(input),

  saveContract: (input: ContractInput): Promise<DisbursementContract> =>
    runningInTauri() ? call("contract_save", { input }) : mock.saveContract(input),

  terminateContract: (input: TerminateInput): Promise<DisbursementContract> =>
    runningInTauri() ? call("contract_terminate", { input }) : mock.terminateContract(input),

  reconcileConfirm: (input: ConfirmInput): Promise<ReconcileResult> =>
    runningInTauri() ? call("contract_reconcile_confirm", { input }) : mock.reconcileConfirm(input),

  /** 单据上改收款方（未指定单在此指定；已付过款则被命令层锁住） */
  designatePayee: (input: DesignateInput): Promise<Settlement> =>
    runningInTauri() ? call("settlement_designate", { input }) : mock.designatePayee(input),

  /** 按组织汇总登记已付：整批一个事务，任何一票不过即整笔回滚 */
  payOrgBatch: (input: OrgPayInput): Promise<BatchPayResult> =>
    runningInTauri() ? call("org_payment_add", { input }) : mock.payOrgBatch(input),
};
