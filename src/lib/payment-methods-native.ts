import { invoke } from "@tauri-apps/api/core";
import type { MethodKind, PaymentMethodDef } from "./constants";

/** 保存入参：与 Rust `payment_methods::MethodSaveInput` 对齐，缺省字段即「不改」 */
export interface PaymentMethodSaveInput {
  id?: number;
  code?: string;
  name?: string;
  kind?: MethodKind;
  through_party_id?: number | null;
  /** 归入的分组；0=顶层，>0=移入该分组，省略=不改 */
  parent_id?: number | null;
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
