/** 通用人工费用原生通道：命令与 src-tauri/src/fees.rs 对应；演示模式回落 feeMock。 */
import { runningInTauri } from "@/lib/native";
import { feeMock } from "@/mock/fee-mock";
import type {
  FeeAssignInput, FeeDocRef, FeeDocView, FeeItem, FeeItemFilters, FeeItemSaveInput,
  FeePayInput, FeePayPreview, FeePayPreviewInput, FeePaymentDetailView, FeePaymentFilters,
  FeePaymentPage, FeePreviewInput, FeeProvider, FeeProviderFilters, FeeProviderSaveInput,
  FeeProviderSummaryRow, FeeRate, FeeRateFilters, FeeRateSaveInput, FeeRecordFilters,
  FeeRecordPage,
} from "@/lib/fee-types";

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    throw new Error(typeof e === "string" ? e : e instanceof Error ? e.message : `${cmd} 调用失败`);
  }
}

export const feeApi = {
  feeItemList: (filters: FeeItemFilters = {}): Promise<FeeItem[]> =>
    runningInTauri() ? call("fee_item_list", { filters }) : feeMock.feeItemList(filters),
  feeItemSave: (input: FeeItemSaveInput): Promise<FeeItem> =>
    runningInTauri() ? call("fee_item_save", { input }) : feeMock.feeItemSave(input),
  feeProviderList: (filters: FeeProviderFilters = {}): Promise<FeeProvider[]> =>
    runningInTauri() ? call("fee_provider_list", { filters }) : feeMock.feeProviderList(filters),
  feeProviderSave: (input: FeeProviderSaveInput): Promise<FeeProvider> =>
    runningInTauri() ? call("fee_provider_save", { input }) : feeMock.feeProviderSave(input),
  feeRateList: (filters: FeeRateFilters = {}): Promise<FeeRate[]> =>
    runningInTauri() ? call("fee_rate_list", { filters }) : feeMock.feeRateList(filters),
  feeRateSave: (input: FeeRateSaveInput): Promise<FeeRate> =>
    runningInTauri() ? call("fee_rate_save", { input }) : feeMock.feeRateSave(input),
  feeDocGet: (input: FeeDocRef): Promise<FeeDocView | null> =>
    runningInTauri() ? call("fee_doc_get", { input }) : feeMock.feeDocGet(input),
  feeAssign: (input: FeeAssignInput): Promise<FeeDocView> =>
    runningInTauri() ? call("fee_assign", { input }) : feeMock.feeAssign(input),
  feePreview: (input: FeePreviewInput): Promise<FeeDocView> =>
    runningInTauri() ? call("fee_preview", { input }) : feeMock.feePreview(input),
  feeRecordList: (filters: FeeRecordFilters = {}): Promise<FeeRecordPage> =>
    runningInTauri() ? call("fee_record_list", { filters }) : feeMock.feeRecordList(filters),
  feeProviderSummary: (filters: FeeRecordFilters = {}): Promise<FeeProviderSummaryRow[]> =>
    runningInTauri() ? call("fee_provider_summary", { filters }) : feeMock.feeProviderSummary(filters),
  feePayPreview: (input: FeePayPreviewInput): Promise<FeePayPreview> =>
    runningInTauri() ? call("fee_pay_preview", { input }) : feeMock.feePayPreview(input),
  feePay: (input: FeePayInput): Promise<FeePaymentDetailView> =>
    runningInTauri() ? call("fee_pay", { input }) : feeMock.feePay(input),
  feePaymentList: (filters: FeePaymentFilters = {}): Promise<FeePaymentPage> =>
    runningInTauri() ? call("fee_payment_list", { filters }) : feeMock.feePaymentList(filters),
  feePaymentGet: (paymentId: number): Promise<FeePaymentDetailView | null> =>
    runningInTauri() ? call("fee_payment_get", { paymentId }) : feeMock.feePaymentGet(paymentId),
  feePaymentRevoke: (paymentId: number, reason: string): Promise<FeePaymentDetailView> =>
    runningInTauri() ? call("fee_payment_revoke", { paymentId, reason }) : feeMock.feePaymentRevoke(paymentId, reason),
};
