/**
 * 支付方式注册表的原生通道（§9.36；`src-tauri/src/payment_methods.rs`）。
 * 浏览器预览走 mock 同名方法，页面不因没有原生通道而失去渠道下拉。
 */
import { runningInTauri } from "@/lib/native";
import { api as mock } from "@/mock/api";
import type { MethodKind, PaymentMethodDef } from "./constants";

/** 保存入参：与 Rust `payment_methods::MethodSaveInput` 对齐，缺省字段即「不改」 */
export interface PaymentMethodSaveInput {
  id?: number;
  code?: string;
  name?: string;
  kind?: MethodKind;
  through_party_id?: number | null;
  tone?: string;
  sort?: number;
  remark?: string;
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    throw new Error(typeof e === "string" ? e : e instanceof Error ? e.message : `${cmd} 调用失败`);
  }
}

export const paymentMethodsApi = {
  paymentMethods: (): Promise<PaymentMethodDef[]> =>
    runningInTauri() ? call("payment_method_list") : mock.paymentMethods(),
  savePaymentMethod: (input: PaymentMethodSaveInput): Promise<PaymentMethodDef> =>
    runningInTauri() ? call("payment_method_save", { input }) : mock.savePaymentMethod(input),
  setPaymentMethodActive: (id: number, active: boolean): Promise<PaymentMethodDef> =>
    runningInTauri() ? call("payment_method_set_active", { id, active }) : mock.setPaymentMethodActive(id, active),
  deletePaymentMethod: (id: number): Promise<string> =>
    runningInTauri() ? call("payment_method_delete", { id }) : mock.deletePaymentMethod(id),
};
