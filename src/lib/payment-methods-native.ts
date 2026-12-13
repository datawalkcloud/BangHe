import { invoke } from "@tauri-apps/api/core";
import type { MethodKind, PaymentMethodDef } from "./constants";

/** 保存入参：与 Rust `payment_methods::MethodSaveInput` 对齐，缺省字段即「不改」 */
export interface PaymentMethodSaveInput {
  id?: number;
  code?: string;
  name?: string;
  kind?: MethodKind;
  through_party_id?: number | null;
  bank_account_name?: string;
  bank_name?: string;
  /** 明文账号；空＝不改（更新）／新增 agency 时必填 */
  account?: string;
  tone?: string;
  sort?: number;
  remark?: string;
}

export const paymentMethodsApi = {
  paymentMethods: () => invoke<PaymentMethodDef[]>("payment_method_list"),
  savePaymentMethod: (input: PaymentMethodSaveInput) => invoke<PaymentMethodDef>("payment_method_save", { input }),
  setPaymentMethodActive: (id: number, active: boolean) => invoke<PaymentMethodDef>("payment_method_set_active", { id, active }),
  deletePaymentMethod: (id: number) => invoke<string>("payment_method_delete", { id }),
};
